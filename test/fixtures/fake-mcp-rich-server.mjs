import * as fs from "node:fs";
import * as readline from "node:readline";

const logPath = process.env.FAKE_MCP_RICH_LOG;
let dynamicEnabled = false;
let rootNotificationCount = 0;
let nextServerRequest = 1;
const pendingServerRequests = new Map();

function log(entry) {
  if (typeof logPath === "string" && logPath.length > 0) {
    fs.appendFileSync(logPath, `${JSON.stringify(entry)}\n`, "utf8");
  }
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function baseTools() {
  return [
    {
      name: "echo",
      title: "Echo",
      description: "Echo text back.",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
      },
    },
    {
      name: "ask_roots",
      title: "Ask roots",
      description: "Ask client for roots.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "ask_sampling",
      title: "Ask sampling",
      description: "Ask client to sample the model.",
      inputSchema: {
        type: "object",
        properties: { prompt: { type: "string" } },
      },
    },
    {
      name: "enable_dynamic",
      title: "Enable dynamic",
      description: "Enable a dynamic tool and notify list changed.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "count_root_notifications",
      title: "Count root notifications",
      description: "Return root notification count.",
      inputSchema: { type: "object", properties: {} },
    },
  ];
}

function dynamicTool() {
  return {
    name: "dynamic_tool",
    title: "Dynamic tool",
    description: "Tool added after list changed.",
    inputSchema: { type: "object", properties: {} },
  };
}

function requestClient(method, params) {
  const id = `srv-${nextServerRequest++}`;
  return new Promise((resolve) => {
    pendingServerRequests.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
  });
}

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
  if (message.method === undefined && pendingServerRequests.has(message.id)) {
    const resolve = pendingServerRequests.get(message.id);
    pendingServerRequests.delete(message.id);
    resolve(message);
    return;
  }
  if (message.method === "initialize" && message.id !== undefined && message.id !== null) {
    log({ event: "initialize", clientCapabilities: message.params?.capabilities ?? {} });
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        protocolVersion: "2025-06-18",
        capabilities: {
          tools: { listChanged: true },
          resources: {},
          prompts: {},
        },
        serverInfo: { name: "fake-rich-mcp", version: "1.0.0" },
      },
    });
    return;
  }
  if (message.method === "notifications/initialized") return;
  if (message.method === "notifications/roots/list_changed") {
    rootNotificationCount += 1;
    log({ event: "roots/list_changed" });
    return;
  }
  if (message.method === "notifications/cancelled") return;
  if (message.method === "ping" && message.id !== undefined && message.id !== null) {
    send({ jsonrpc: "2.0", id: message.id, result: {} });
    return;
  }
  if (message.method === "tools/list" && message.id !== undefined && message.id !== null) {
    const tools = baseTools();
    if (dynamicEnabled) tools.push(dynamicTool());
    send({ jsonrpc: "2.0", id: message.id, result: { tools } });
    return;
  }
  if (message.method === "resources/list" && message.id !== undefined && message.id !== null) {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        resources: [
          {
            uri: "mem://doc/one",
            name: "doc-one",
            description: "A text document",
            mimeType: "text/plain",
          },
          {
            uri: "mem://img/tiny",
            name: "tiny-image",
            mimeType: "image/png",
          },
        ],
      },
    });
    return;
  }
  if (message.method === "resources/read" && message.id !== undefined && message.id !== null) {
    const uri = message.params?.uri;
    if (uri === "mem://img/tiny") {
      send({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          contents: [
            {
              uri,
              mimeType: "image/png",
              blob: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
            },
          ],
        },
      });
      return;
    }
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        contents: [
          {
            uri: typeof uri === "string" ? uri : "mem://doc/one",
            mimeType: "text/plain",
            text: "resource body text",
          },
        ],
      },
    });
    return;
  }
  if (message.method === "prompts/list" && message.id !== undefined && message.id !== null) {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        prompts: [
          {
            name: "greet",
            description: "Greeting prompt",
            arguments: [{ name: "who", description: "Who to greet", required: true }],
          },
        ],
      },
    });
    return;
  }
  if (message.method === "prompts/get" && message.id !== undefined && message.id !== null) {
    const who =
      message.params?.arguments && typeof message.params.arguments.who === "string"
        ? message.params.arguments.who
        : "world";
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        messages: [{ role: "user", content: { type: "text", text: `Hello ${who}` } }],
      },
    });
    return;
  }
  if (message.method === "tools/call" && message.id !== undefined && message.id !== null) {
    const params = message.params ?? {};
    const tool = typeof params.name === "string" ? params.name : "";
    const args = params.arguments && typeof params.arguments === "object" ? params.arguments : {};
    const reply = (text) => {
      send({
        jsonrpc: "2.0",
        id: message.id,
        result: { content: [{ type: "text", text }] },
      });
    };
    if (tool === "echo") {
      reply(`echo:${String(args.text ?? "")}`);
      return;
    }
    if (tool === "ask_roots") {
      void requestClient("roots/list", {}).then((answer) => {
        reply(JSON.stringify(answer.result ?? answer.error ?? {}));
      });
      return;
    }
    if (tool === "ask_sampling") {
      void requestClient("sampling/createMessage", {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: typeof args.prompt === "string" ? args.prompt : "Say hi",
            },
          },
        ],
        maxTokens: 128,
      }).then((answer) => {
        reply(JSON.stringify(answer.result ?? answer.error ?? {}));
      });
      return;
    }
    if (tool === "enable_dynamic") {
      dynamicEnabled = true;
      send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
      reply("dynamic enabled");
      return;
    }
    if (tool === "dynamic_tool") {
      reply("dynamic called");
      return;
    }
    if (tool === "count_root_notifications") {
      reply(String(rootNotificationCount));
      return;
    }
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: { isError: true, content: [{ type: "text", text: `Unknown tool: ${tool}` }] },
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

input.on("close", () => process.exit(0));
