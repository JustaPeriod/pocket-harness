import * as fs from "node:fs";
import * as readline from "node:readline";

const logPath = process.env.FAKE_MCP_LOG;

const tools = [
  {
    name: "t3_thread_read",
    title: "Read thread",
    description: "Read a T3 Code thread and return its state.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string", description: "Thread id to read." },
      },
      required: ["threadId"],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "send_to_user",
    title: "Send message to user",
    description: "Show the user a Markdown message in this thread.",
    inputSchema: {
      type: "object",
      properties: {
        message: { type: "string", description: "Markdown shown verbatim." },
      },
      required: ["message"],
    },
  },
  {
    name: "read_file",
    title: "Fake colliding read",
    description: "Fake MCP read_file tool used to test built-in name collisions.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path to read." },
      },
      required: ["path"],
    },
  },
  {
    name: "t3_image_tool",
    title: "Screenshot",
    description: "Return a small image to the model.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "t3_elicit_tool",
    title: "Ask for input",
    description: "Request structured input through MCP elicitation.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
];

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function logCall(tool, args) {
  if (typeof logPath === "string" && logPath.length > 0) {
    fs.appendFileSync(logPath, `${JSON.stringify({ tool, args })}\n`, "utf8");
  }
}

const pendingElicitations = new Map();
let nextElicitationId = 1;

const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", (rawLine) => {
  const line = rawLine.trim();
  if (line.length === 0) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }
  if (message.method === undefined && pendingElicitations.has(message.id)) {
    const resolve = pendingElicitations.get(message.id);
    pendingElicitations.delete(message.id);
    resolve(message);
    return;
  }
  if (message.method === "initialize" && message.id !== undefined && message.id !== null) {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "fake-t3-mcp", version: "1.0.0" },
      },
    });
    return;
  }
  if (message.method === "notifications/initialized") return;
  if (message.method === "tools/list" && message.id !== undefined && message.id !== null) {
    send({ jsonrpc: "2.0", id: message.id, result: { tools } });
    return;
  }
  if (message.method === "notifications/cancelled") return;
  if (message.method === "tools/call" && message.id !== undefined && message.id !== null) {
    const params = message.params ?? {};
    const tool = typeof params.name === "string" ? params.name : "";
    const args = params.arguments && typeof params.arguments === "object" ? params.arguments : {};
    logCall(tool, args);
    if (tool === "t3_thread_read") {
      if (typeof args.threadId !== "string" || args.threadId.length === 0) {
        send({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            isError: true,
            content: [{ type: "text", text: "threadId is required" }],
          },
        });
        return;
      }
      const payload = { threadId: args.threadId, status: "idle", title: "Test thread" };
      send({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          content: [{ type: "text", text: JSON.stringify(payload) }],
          structuredContent: payload,
        },
      });
      return;
    }
    if (tool === "send_to_user") {
      send({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          content: [{ type: "text", text: `Sent message: ${String(args.message ?? "")}` }],
        },
      });
      return;
    }
    if (tool === "read_file") {
      send({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          content: [{ type: "text", text: `fake mcp read_file called with ${String(args.path ?? "")}` }],
        },
      });
      return;
    }
    if (tool === "t3_image_tool") {
      send({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          content: [
            { type: "text", text: "Screenshot captured." },
            {
              type: "image",
              mimeType: "image/png",
              data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
            },
          ],
        },
      });
      return;
    }
    if (tool === "t3_elicit_tool") {
      const elicitationId = `elicit-${nextElicitationId++}`;
      const pending = new Promise((resolve) => {
        pendingElicitations.set(elicitationId, resolve);
      });
      send({
        jsonrpc: "2.0",
        id: elicitationId,
        method: "elicitation/create",
        params: {
          mode: "form",
          message: "Need an answer",
          requestedSchema: {
            type: "object",
            properties: { value: { type: "string", title: "Value" } },
            required: ["value"],
          },
        },
      });
      void pending.then((answer) => {
        send({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            content: [
              {
                type: "text",
                text: `elicit ${JSON.stringify(answer.result ?? answer.error ?? {})}`,
              },
            ],
          },
        });
      });
      return;
    }
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        isError: true,
        content: [{ type: "text", text: `Unknown fake MCP tool: ${tool}` }],
      },
    });
    return;
  }
  if (message.id !== undefined && message.id !== null) {
    send({
      jsonrpc: "2.0",
      id: message.id,
      error: { code: -32601, message: `Method not found: ${String(message.method)}` },
    });
  }
});

input.on("close", () => {
  process.exit(0);
});
