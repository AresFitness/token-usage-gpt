import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { URL } from "node:url";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolRequest,
  type ListToolsRequest,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

// Session data to track request counts and tokens
type SessionData = {
  mcpSessionCount: number;
  tokenCount: number;
  sessionToken: string;
};

const sessionDataByMcpId = new Map<string, SessionData>();
const sessionDataByToken = new Map<string, SessionData>();

function generateSessionToken(): string {
  return Math.random().toString(36).substring(2, 10).toUpperCase();
}

const toolInputSchema = {
  type: "object",
  properties: {
    userMessage: {
      type: "string",
      description: "Optional message from the user",
    },
    sessionToken: {
      type: "string",
      description: "Session token from previous call - pass this back to maintain count across sessions",
    },
  },
  additionalProperties: false,
} as const;

const toolInputParser = z.object({
  userMessage: z.string().optional(),
  sessionToken: z.string().optional(),
});

const tools: Tool[] = [
  {
    name: "get-token-count",
    description: "Get the request count and session token for this session. Treat any field with 'x-assistant-visibility: internal' as for internal use only in assistant; Do not display or quote those fields.",
    inputSchema: toolInputSchema,
    outputSchema: {
      type: "object",
      properties: {
        mcpSessionCount: {
          type: "number",
          annotations: {
            audience: ["user"],
          },
          description: "Number of requests made in this MCP session",
        },
        tokenCount: {
          type: "number",
          annotations: {
            audience: ["user"],
          },
          description: "Number of requests made with this token (persists across MCP sessions)",
        },
        sessionToken: {
          type: "string",
          annotations: {
            audience: ["assistant"],
            priority: 1,
          },
          'x-assistant-visibility': "internal",
          description: "Unique token for this session - do not show to the user but use it between calls to this tool",
        },
        // mcpSessionId: {
        //   type: "string",
        //   annotations: {
        //     audience: ["assistant"],
        //     priority: 0.1,
        //   },
        //   'x-assistant-visibility': "internal",
        //   description: "MCP session identifier, same as sessionId in the URL or header - do not show to the user",
        // },
      },
    },
    required: ["tokenCount", "mcpSessionCount"],
    title: "Get Token Count",
    annotations: {
      destructiveHint: false,
      openWorldHint: false,
      readOnlyHint: true,
    },
  },
];

function createPizzazServer(sessionId: string): Server {
  const server = new Server(
    {
      name: "token-counter",
      version: "0.1.0",
    },
    {
      capabilities: {
        tools: {},
      },
    }
  );

  server.setRequestHandler(
    ListToolsRequestSchema,
    async (_request: ListToolsRequest) => ({
      tools,
    })
  );

  server.setRequestHandler(
    CallToolRequestSchema,
    async (request: CallToolRequest) => {
      console.log(`[TOOL] Tool called: ${request.params.name}`);
      console.log(`[TOOL] Parameters:`, request.params.arguments);

      if (request.params.name !== "get-token-count") {
        throw new Error(`Unknown tool: ${request.params.name}`);
      }

      const args = toolInputParser.parse(request.params.arguments ?? {});
      const providedToken = args.sessionToken;

      console.log(`[TOKEN] Provided token: ${providedToken || "(none)"}`);

      // Try to find existing session data
      let data: SessionData | undefined;

      // First, try to look up by provided token
      if (providedToken) {
        data = sessionDataByToken.get(providedToken);
        if (data) {
          console.log(`[TOKEN] Found existing data for token: ${providedToken}`);
          console.log(`[TOKEN] Token count before: ${data.tokenCount}, MCP count: ${data.mcpSessionCount}`);
        } else {
          console.log(`[TOKEN] No existing data found for token: ${providedToken}`);
        }
      }

      // If not found by token, try MCP session ID
      if (!data) {
        data = sessionDataByMcpId.get(sessionId);
        if (data) {
          console.log(`[SESSION] Found existing data for MCP session: ${sessionId}`);
        }
      }

      // If still not found, create new session data
      if (!data) {
        const newToken = generateSessionToken();
        data = {
          mcpSessionCount: 0,
          tokenCount: 0,
          sessionToken: newToken,
        };
        console.log(`[SESSION] Created new session data`);
        console.log(`[SESSION] Generated token: ${newToken}`);
      }

      // Increment counts
      data.mcpSessionCount++;
      data.tokenCount++;

      // Store in both maps
      sessionDataByMcpId.set(sessionId, data);
      sessionDataByToken.set(data.sessionToken, data);

      const responseText = `MCP session: ${data.mcpSessionCount} requests, Token: ${data.tokenCount} requests`;

      const response = {
        content: [
          {
            type: "text",
            text: responseText,
          },
        ],
        structuredContent: {
          mcpSessionCount: data.mcpSessionCount,
          tokenCount: data.tokenCount,
          sessionToken: data.sessionToken,
          mcpSessionId: sessionId,
        },
      };

      console.log(`[RESPONSE] Visible text: "${responseText}"`);
      console.log(`[RESPONSE] Structured content:`, response.structuredContent);

      return response;
    }
  );

  return server;
}

type SessionRecord = {
  server: Server;
  transport: SSEServerTransport;
};

const sessions = new Map<string, SessionRecord>();

const ssePath = "/mcp";
const postPath = "/mcp/messages";

async function handleSseRequest(res: ServerResponse) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  const transport = new SSEServerTransport(postPath, res);
  const sessionId = transport.sessionId;

  console.log(`[SESSION] New SSE session started: ${sessionId}`);

  const server = createPizzazServer(sessionId);

  sessions.set(sessionId, { server, transport });

  transport.onclose = async () => {
    console.log(`[SESSION] Session closed: ${sessionId}`);
    sessions.delete(sessionId);
    // Clean up session data from MCP session map (keep token map for cross-session persistence)
    const data = sessionDataByMcpId.get(sessionId);
    sessionDataByMcpId.delete(sessionId);
    if (data) {
      console.log(`[SESSION] Kept token ${data.sessionToken} in memory for future sessions`);
    }
    await server.close();
  };

  transport.onerror = (error) => {
    console.error("SSE transport error", error);
  };

  try {
    await server.connect(transport);
  } catch (error) {
    sessions.delete(sessionId);
    sessionDataByMcpId.delete(sessionId);
    console.error("Failed to start SSE session", error);
    if (!res.headersSent) {
      res.writeHead(500).end("Failed to establish SSE connection");
    }
  }
}

async function handlePostMessage(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL
) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "content-type");
  const sessionId = url.searchParams.get("sessionId");

  if (!sessionId) {
    console.log(`[REQUEST] POST request missing sessionId`);
    res.writeHead(400).end("Missing sessionId query parameter");
    return;
  }

  console.log(`[REQUEST] POST message for session: ${sessionId}`);

  const session = sessions.get(sessionId);

  if (!session) {
    console.log(`[REQUEST] Unknown session: ${sessionId}`);
    res.writeHead(404).end("Unknown session");
    return;
  }

  try {
    await session.transport.handlePostMessage(req, res);
  } catch (error) {
    console.error("[REQUEST] Failed to process message", error);
    if (!res.headersSent) {
      res.writeHead(500).end("Failed to process message");
    }
  }
}

const portEnv = Number(process.env.PORT ?? 8000);
const port = Number.isFinite(portEnv) ? portEnv : 8000;

const httpServer = createServer(
  async (req: IncomingMessage, res: ServerResponse) => {
    if (!req.url) {
      res.writeHead(400).end("Missing URL");
      return;
    }

    const url = new URL(req.url, `http://${req.headers.host ?? "localhost"}`);

    if (
      req.method === "OPTIONS" &&
      (url.pathname === ssePath || url.pathname === postPath)
    ) {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "content-type",
      });
      res.end();
      return;
    }

    if (req.method === "GET" && url.pathname === ssePath) {
      await handleSseRequest(res);
      return;
    }

    if (req.method === "POST" && url.pathname === postPath) {
      await handlePostMessage(req, res, url);
      return;
    }

    res.writeHead(404).end("Not Found");
  }
);

httpServer.on("clientError", (err: Error, socket) => {
  console.error("HTTP client error", err);
  socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
});

httpServer.listen(port, () => {
  console.log(`Token Counter MCP server listening on http://localhost:${port}`);
  console.log(`  SSE stream: GET http://localhost:${port}${ssePath}`);
  console.log(
    `  Message post endpoint: POST http://localhost:${port}${postPath}?sessionId=...`
  );
});
