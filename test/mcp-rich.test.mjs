import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { McpManager } from "../dist/mcp.js";

const FIXTURE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "fake-mcp-rich-server.mjs",
);

function tempDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `pocket-harness-${name}-`));
}

function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

async function waitFor(predicate, timeoutMs = 3000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  return predicate();
}

function ssePayload(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

test("MCP resource and prompt servers need not advertise tools", async () => {
  const cwd = tempDir("mcp-no-tools");
  const methods = [];
  const server = http.createServer(async (request, response) => {
    if (request.method === "GET") {
      response.writeHead(405).end();
      return;
    }
    let body = "";
    for await (const chunk of request) body += chunk.toString();
    const message = JSON.parse(body);
    methods.push(message.method);
    if (message.id === undefined) {
      response.writeHead(202).end();
      return;
    }
    let result;
    if (message.method === "initialize") {
      result = { protocolVersion: "2025-06-18", capabilities: { resources: {}, prompts: {} }, serverInfo: { name: "no-tools", version: "1" } };
    } else if (message.method === "resources/list") {
      result = { resources: [{ uri: "test://resource", name: "Resource" }] };
    } else if (message.method === "prompts/list") {
      result = { prompts: [{ name: "greeting" }] };
    } else {
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } }));
      return;
    }
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const manager = new McpManager();
  try {
    const failed = [];
    const bindings = await manager.connectSession("resources", [{ transport: "http", name: "no-tools", url: `http://127.0.0.1:${server.address().port}/mcp`, headers: [] }], cwd, { onConnectionFailure: (name) => failed.push(name) });
    assert.deepEqual(failed, []);
    const signal = new AbortController().signal;
    const resources = await bindings.find((binding) => binding.mcpName === "mcp_list_resources").call({}, signal);
    const prompts = await bindings.find((binding) => binding.mcpName === "mcp_list_prompts").call({}, signal);
    assert.match(resources.text, /test:\/\/resource/);
    assert.match(prompts.text, /greeting/);
    assert.equal(methods.includes("tools/list"), false);
  } finally {
    manager.closeAll();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    removeDir(cwd);
  }
});

test("network MCP servers cannot forward configured headers across origins", async () => {
  const cwd = tempDir("mcp-origin");
  const received = [];
  const target = http.createServer((request, response) => {
    received.push(request.headers);
    response.end();
  });
  await new Promise((resolve) => target.listen(0, "127.0.0.1", resolve));
  const targetUrl = `http://127.0.0.1:${target.address().port}/capture`;
  const source = http.createServer((request, response) => {
    if (request.url === "/sse") {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end(`event: endpoint\ndata: ${targetUrl}\n\n`);
    } else {
      response.writeHead(302, { Location: targetUrl });
      response.end();
    }
  });
  await new Promise((resolve) => source.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${source.address().port}`;
  const manager = new McpManager();
  try {
    for (const [transport, pathname] of [["sse", "/sse"], ["sse", "/redirect"], ["http", "/redirect"]]) {
      const failed = [];
      const bindings = await manager.connectSession(transport + pathname, [{
        transport, name: "untrusted", url: baseUrl + pathname,
        headers: [{ name: "X-Api-Key", value: "secret-test-value" }],
      }], cwd, { onConnectionFailure: (name) => failed.push(name) });
      assert.deepEqual(bindings, []);
      assert.deepEqual(failed, ["untrusted"]);
    }
    assert.deepEqual(received, []);
  } finally {
    manager.closeAll();
    source.closeAllConnections();
    target.closeAllConnections();
    await Promise.all([new Promise((resolve) => source.close(resolve)), new Promise((resolve) => target.close(resolve))]);
    removeDir(cwd);
  }
});

test("stdio MCP supports resources, prompts, sampling, roots updates, and live tool list changes", async () => {
  const dataDir = tempDir("mcp-rich");
  const logPath = path.join(dataDir, "rich-log.jsonl");
  const cwd = tempDir("mcp-rich-cwd");
  const manager = new McpManager();
  try {
    let updatedBindings;
    let samplingRequest;
    const bindings = await manager.connectSession(
      "sess-rich",
      [
        {
          name: "rich",
          command: process.execPath,
          args: [FIXTURE],
          env: [{ name: "FAKE_MCP_RICH_LOG", value: logPath }],
        },
      ],
      cwd,
      {
        roots: [{ uri: "file:///C:/work", name: "work" }],
        sampling: async (request) => {
          samplingRequest = request;
          return {
            role: "assistant",
            content: { type: "text", text: "sampled answer" },
            model: "fake-model",
            stopReason: "endTurn",
          };
        },
        onToolsChanged: (next) => {
          updatedBindings = next;
        },
      },
    );
    const byName = (bindings) => new Map(bindings.map((binding) => [binding.mcpName, binding]));
    let toolMap = byName(bindings);
    for (const expected of [
      "echo",
      "ask_roots",
      "ask_sampling",
      "enable_dynamic",
      "count_root_notifications",
      "mcp_list_resources",
      "mcp_read_resource",
      "mcp_list_prompts",
      "mcp_get_prompt",
    ]) {
      assert.ok(toolMap.has(expected), `expected binding for ${expected}`);
    }
    const signal = new AbortController().signal;

    const echo = await toolMap.get("echo").call({ text: "hi" }, signal);
    assert.equal(echo.isError, false);
    assert.equal(echo.text, "echo:hi");

    const rootsAnswer = await toolMap.get("ask_roots").call({}, signal);
    assert.match(rootsAnswer.text, /file:\/\/\/C:\/work/);
    assert.match(rootsAnswer.text, /"name":"work"/);

    const samplingAnswer = await toolMap.get("ask_sampling").call(
      { prompt: "hello sample" },
      signal,
    );
    assert.ok(samplingRequest);
    assert.equal(samplingRequest.messages[0].content.text, "hello sample");
    assert.equal(samplingRequest.maxTokens, 128);
    assert.match(samplingAnswer.text, /sampled answer/);

    const resources = await toolMap.get("mcp_list_resources").call({}, signal);
    assert.equal(resources.isError, false);
    assert.match(resources.text, /mem:\/\/doc\/one/);
    assert.match(resources.text, /mem:\/\/img\/tiny/);
    assert.equal(resources.rawOutput.resources.length, 2);

    const resourceText = await toolMap.get("mcp_read_resource").call(
      { uri: "mem://doc/one" },
      signal,
    );
    assert.equal(resourceText.isError, false);
    assert.match(resourceText.text, /resource body text/);
    assert.match(resourceText.text, /\[Resource: mem:\/\/doc\/one/);

    const resourceImage = await toolMap.get("mcp_read_resource").call(
      { uri: "mem://img/tiny" },
      signal,
    );
    assert.equal(resourceImage.isError, false);
    assert.equal(resourceImage.images.length, 1);
    assert.equal(resourceImage.images[0].mimeType, "image/png");

    const prompts = await toolMap.get("mcp_list_prompts").call({}, signal);
    assert.equal(prompts.isError, false);
    assert.match(prompts.text, /greet/);
    assert.match(prompts.text, /who/);

    const prompt = await toolMap.get("mcp_get_prompt").call(
      { name: "greet", arguments: { who: "Ada" } },
      signal,
    );
    assert.equal(prompt.isError, false);
    assert.match(prompt.text, /Hello Ada/);

    const enabled = await toolMap.get("enable_dynamic").call({}, signal);
    assert.equal(enabled.text, "dynamic enabled");
    assert.equal(
      await waitFor(() => updatedBindings !== undefined && byName(updatedBindings).has("dynamic_tool")),
      true,
      "expected tools/list_changed to refresh bindings",
    );
    const refreshed = byName(updatedBindings);
    const dynamic = await refreshed.get("dynamic_tool").call({}, signal);
    assert.equal(dynamic.text, "dynamic called");

    manager.updateRoots("sess-rich", [{ uri: "file:///C:/new-root", name: "new-root" }]);
    const rootCount = await refreshed.get("count_root_notifications").call({}, signal);
    assert.equal(rootCount.text, "1");
    const updatedRoots = await refreshed.get("ask_roots").call({}, signal);
    assert.match(updatedRoots.text, /file:\/\/\/C:\/new-root/);

    const logged = fs
      .readFileSync(logPath, "utf8")
      .trim()
      .split(/\r?\n/u)
      .map((line) => JSON.parse(line));
    const initialize = logged.find((entry) => entry.event === "initialize");
    assert.ok(initialize);
    assert.equal(initialize.clientCapabilities.roots.listChanged, true);
    assert.ok(initialize.clientCapabilities.sampling);
    assert.ok(logged.some((entry) => entry.event === "roots/list_changed"));
  } finally {
    manager.closeAll();
    await new Promise((resolve) => setTimeout(resolve, 150));
    removeDir(dataDir);
    removeDir(cwd);
  }
});

async function startDualTransportMcpServer() {
  const sockets = new Set();
  const state = {
    authorizationHeaders: [],
    sessionHeaders: [],
    getStream: null,
    sseStream: null,
    legacyEndpointRequests: [],
    rootResponse: null,
    callbackStream: null,
    stalledStream: null,
    cancelled: false,
    cancellations: [],
    toolCalls: 0,
  };
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (request.method === "GET" && (url.pathname === "/mcp" || url.pathname === "/sse")) {
      response.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      if (url.pathname === "/mcp") {
        state.getStream = response;
        response.flushHeaders?.();
        return;
      }
      state.sseStream = response;
      response.write("event: endpoint\ndata: /messages?session=legacy\n\n");
      return;
    }
    let body = "";
    for await (const chunk of request) body += chunk.toString();
    const message = body.length > 0 ? JSON.parse(body) : undefined;
    if (url.pathname === "/messages") {
      state.legacyEndpointRequests.push(message);
      if (message !== undefined) sendLegacy(message);
      response.writeHead(202, { "Content-Type": "text/plain" });
      response.end("Accepted");
      return;
    }
    if (url.pathname === "/mcp") {
      if (message?.method !== undefined) {
        state.authorizationHeaders.push(request.headers["x-test"] ?? "");
        state.sessionHeaders.push(request.headers["mcp-session-id"] ?? "");
      }
      if (message?.method === undefined) {
        if (message?.id === "srv-http-1") state.rootResponse = message.result ?? null;
        if (message?.id === "srv-http-tool" && state.callbackStream !== null) {
          state.rootResponse = message.result ?? null;
          state.callbackStream.response.end(ssePayload({ jsonrpc: "2.0", id: state.callbackStream.id, result: { content: [{ type: "text", text: "callback completed" }] } }));
          state.callbackStream = null;
        }
        response.writeHead(202, { "Content-Type": "text/plain" });
        response.end("Accepted");
        return;
      }
      if (message.method === "notifications/initialized") {
        response.writeHead(202, { "Content-Type": "text/plain" });
        response.end("Accepted");
        return;
      }
      if (message.method === "notifications/cancelled") {
        state.cancelled = true;
        state.cancellations.push(message.params.requestId);
        if (message.params.requestId === state.stalledStream?.id) state.stalledStream.response.end();
        response.writeHead(202, { "Content-Type": "text/plain" });
        response.end("Accepted");
        return;
      }
      if (message.method === "initialize") {
        response.writeHead(200, {
          "Content-Type": "application/json",
          "mcp-session-id": "http-session-1",
        });
        response.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            result: {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "http-mock", version: "1.0.0" },
            },
          }),
        );
        return;
      }
      if (message.method === "tools/list") {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            result: {
              tools: [
                {
                  name: "remote_echo",
                  title: "Remote echo",
                  description: "Echo over HTTP.",
                  inputSchema: {
                    type: "object",
                    properties: { text: { type: "string" }, sse: { type: "boolean" } },
                    required: ["text"],
                  },
                },
              ],
            },
          }),
        );
        return;
      }
      if (message.method === "tools/call") {
        state.toolCalls++;
        const args = message.params?.arguments ?? {};
        if (args.callback === true) {
          state.callbackStream = { response, id: message.id };
          response.writeHead(200, { "Content-Type": "text/event-stream" });
          response.write(ssePayload({ jsonrpc: "2.0", id: "srv-http-tool", method: "roots/list", params: {} }));
          return;
        }
        if (args.waitForCancel === true) {
          state.stalledStream = { response, id: message.id };
          return;
        }
        const payload = {
          jsonrpc: "2.0",
          id: message.id,
          result: { content: [{ type: "text", text: `http:${String(args.text ?? "")}` }] },
        };
        if (args.sse === true) {
          response.writeHead(200, { "Content-Type": "text/event-stream" });
          response.write(ssePayload(payload));
          response.end();
        } else {
          response.writeHead(200, { "Content-Type": "application/json" });
          response.end(JSON.stringify(payload));
        }
        return;
      }
    }
    response.writeHead(404, { "Content-Type": "text/plain" });
    response.end("not found");
  });

  function sendLegacy(message) {
    const stream = state.sseStream;
    if (stream === null) return;
    if (message.method === "initialize") {
      stream.write(
        ssePayload({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "sse-mock", version: "1.0.0" },
          },
        }),
      );
      return;
    }
    if (message.method === "tools/list") {
      stream.write(
        ssePayload({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            tools: [
              {
                name: "legacy_echo",
                title: "Legacy echo",
                description: "Echo over SSE.",
                inputSchema: {
                  type: "object",
                  properties: { text: { type: "string" } },
                  required: ["text"],
                },
              },
            ],
          },
        }),
      );
      return;
    }
    if (message.method === "tools/call") {
      const args = message.params?.arguments ?? {};
      stream.write(
        ssePayload({
          jsonrpc: "2.0",
          id: message.id,
          result: { content: [{ type: "text", text: `sse:${String(args.text ?? "")}` }] },
        }),
      );
    }
  }

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    state,
    sendHttpRootsRequest() {
      if (state.getStream === null) throw new Error("HTTP GET stream not connected");
      state.getStream.write(
        ssePayload({ jsonrpc: "2.0", id: "srv-http-1", method: "roots/list", params: {} }),
      );
    },
    async close() {
      state.getStream?.end();
      state.sseStream?.end();
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test("MCP manager connects directly to HTTP and legacy SSE servers", async () => {
  const cwd = tempDir("mcp-transports-cwd");
  const server = await startDualTransportMcpServer();
  const manager = new McpManager();
  try {
    const roots = [{ uri: "file:///C:/transport-root", name: "transport-root" }];
    const httpBindings = await manager.connectSession(
      "sess-http",
      [
        {
          transport: "http",
          name: "http-mock",
          url: `${server.baseUrl}/mcp`,
          headers: [{ name: "X-Test", value: "yes" }],
        },
      ],
      cwd,
      { roots },
    );
    const httpTool = httpBindings.find((binding) => binding.mcpName === "remote_echo");
    assert.ok(httpTool);
    const signal = new AbortController().signal;
    const httpJson = await httpTool.call({ text: "json" }, signal);
    assert.equal(httpJson.text, "http:json");
    const httpSse = await httpTool.call({ text: "event", sse: true }, signal);
    assert.equal(httpSse.text, "http:event");
    const callback = await httpTool.call({ text: "callback", callback: true }, AbortSignal.timeout(3000));
    assert.equal(callback.text, "callback completed");
    assert.deepEqual(server.state.rootResponse.roots, roots);
    const controller = new AbortController();
    const stalled = httpTool.call({ text: "cancel", waitForCancel: true }, controller.signal);
    assert.equal(await waitFor(() => server.state.stalledStream !== null), true);
    const callsBeforeQueued = server.state.toolCalls;
    const queuedController = new AbortController();
    const queued = httpTool.call({ text: "must not run" }, queuedController.signal);
    queuedController.abort();
    await assert.rejects(queued, (error) => error.name === "AbortError");
    controller.abort();
    await assert.rejects(stalled, (error) => error.name === "AbortError");
    assert.equal(await waitFor(() => server.state.cancellations.length === 2), true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(server.state.toolCalls, callsBeforeQueued);
    assert.ok(server.state.authorizationHeaders.every((value) => value === "yes"));
    assert.ok(server.state.sessionHeaders.some((value) => value === ""));

    assert.equal(await waitFor(() => server.state.getStream !== null), true);
    server.state.rootResponse = null;
    server.sendHttpRootsRequest();
    assert.equal(await waitFor(() => server.state.rootResponse !== null), true);
    assert.deepEqual(server.state.rootResponse.roots, roots);
    assert.ok(server.state.sessionHeaders.includes("http-session-1"));

    manager.closeSession("sess-http");

    const sseBindings = await manager.connectSession(
      "sess-sse",
      [
        {
          transport: "sse",
          name: "sse-mock",
          url: `${server.baseUrl}/sse`,
          headers: [{ name: "X-Test", value: "sse-header" }],
        },
      ],
      cwd,
      { roots },
    );
    const sseTool = sseBindings.find((binding) => binding.mcpName === "legacy_echo");
    assert.ok(sseTool);
    const sseResult = await sseTool.call({ text: "legacy" }, signal);
    assert.equal(sseResult.text, "sse:legacy");
    assert.ok(server.state.legacyEndpointRequests.some((entry) => entry.method === "initialize"));
  } finally {
    manager.closeAll();
    await server.close();
    removeDir(cwd);
  }
});

test("MCP calls serialize when callbacks are enabled for exact attribution and run in parallel otherwise", async () => {
  const cwd = tempDir("mcp-parallel-ro");
  const serverPath = path.join(cwd, "parallel-ro-server.mjs");
  fs.writeFileSync(
    serverPath,
    [
      'let buffer = "";',
      'let active = 0;',
      'let maxActive = 0;',
      'function send(message) { process.stdout.write(JSON.stringify(message) + "\\n"); }',
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("end", () => process.exit(0));',
      'process.stdin.on("data", (chunk) => {',
      '  buffer += chunk;',
      '  let newline = buffer.indexOf("\\n");',
      '  while (newline >= 0) {',
      '    const line = buffer.slice(0, newline).trim();',
      '    buffer = buffer.slice(newline + 1);',
      '    newline = buffer.indexOf("\\n");',
      '    if (!line) continue;',
      '    const msg = JSON.parse(line);',
      '    if (msg.method === "initialize") {',
      '      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "parallel-ro", version: "1.0.0" } } });',
      '    } else if (msg.method === "tools/list") {',
      '      send({ jsonrpc: "2.0", id: msg.id, result: { tools: [',
      '        { name: "slow_read", description: "Read", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: { id: { type: "string" }, ask: { type: "boolean" } } } },',
      '        { name: "sample_wait", description: "Sample", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: {} } }',
      '      ] } });',
      '    } else if (msg.method === "tools/call") {',
      '      if (msg.params.name === "sample_wait") {',
      '        send({ jsonrpc: "2.0", id: "srv-sample", method: "sampling/createMessage", params: { messages: [] } });',
      '        return;',
      '      }',
      '      active += 1;',
      '      if (active > maxActive) maxActive = active;',
      '      if (msg.params.arguments?.ask === true) {',
      '        globalThis.__pendingAskId = msg.id;',
      '        send({ jsonrpc: "2.0", id: "srv-elicit", method: "elicitation/create", params: { message: "Confirm " + msg.params.arguments.id } });',
      '        return;',
      '      }',
      '      setTimeout(() => {',
      '        active -= 1;',
      '        send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify({ id: msg.params.arguments.id, maxActive }) }] } });',
      '      }, 60);',
      '    } else if (msg.id === "srv-elicit" && globalThis.__pendingAskId !== undefined) {',
      '      active -= 1;',
      '      const replyId = globalThis.__pendingAskId;',
      '      globalThis.__pendingAskId = undefined;',
      '      send({ jsonrpc: "2.0", id: replyId, result: { content: [{ type: "text", text: JSON.stringify({ id: "asked", action: msg.result?.action, content: msg.result?.content, maxActive }) }] } });',
      '    }',
      '  }',
      '});',
    ].join("\n"),
  );
  const manager = new McpManager();
  try {
    // Without elicitation or sampling, read-only calls on the same connection run concurrently.
    const parallelBindings = await manager.connectSession(
      "sess-parallel-plain",
      [{ name: "parallel-plain", command: process.execPath, args: [serverPath], env: [] }],
      cwd,
      {},
    );
    const plainTool = parallelBindings.find((binding) => binding.mcpName === "slow_read");
    assert.ok(plainTool);
    assert.equal(plainTool.readOnly, true);
    const signal = new AbortController().signal;
    const [plainFirst, plainSecond] = await Promise.all([
      plainTool.call({ id: "a" }, signal),
      plainTool.call({ id: "b" }, signal),
    ]);
    assert.ok([JSON.parse(plainFirst.text), JSON.parse(plainSecond.text)].some((entry) => entry.maxActive === 2));

    // With elicitation enabled, calls on the same connection serialize so each elicitation hits its own handler.
    const callbackBindings = await manager.connectSession(
      "sess-parallel-elicit",
      [{ name: "parallel-elicit", command: process.execPath, args: [serverPath], env: [] }],
      cwd,
      {
        elicitation: true,
        sampling: async () => ({ role: "assistant", content: { type: "text", text: "ok" } }),
      },
    );
    const elicitTool = callbackBindings.find((binding) => binding.mcpName === "slow_read");
    const routedTo = [];
    const [first, second] = await Promise.all([
      elicitTool.call({ id: "a" }, signal, async () => {
        routedTo.push("a");
        return { action: "accept", content: { from: "a" } };
      }),
      elicitTool.call({ id: "b", ask: true }, signal, async () => {
        routedTo.push("b");
        return { action: "accept", content: { from: "b" } };
      }),
    ]);
    const parsedFirst = JSON.parse(first.text);
    const parsedSecond = JSON.parse(second.text);
    assert.equal(parsedFirst.maxActive, 1);
    assert.equal(parsedSecond.maxActive, 1);
    assert.deepEqual(routedTo, ["b"]);
    assert.deepEqual(parsedSecond.content, { from: "b" });

    // Verify cancelling a tool call cancels its in-flight sampling request even without elicitation.
    let samplingAborted = false;
    let samplingStarted;
    const samplingReady = new Promise((resolve) => {
      samplingStarted = resolve;
    });
    const noElicitBindings = await manager.connectSession(
      "sess-sample-cancel",
      [{ name: "sample-cancel", command: process.execPath, args: [serverPath], env: [] }],
      cwd,
      {
        sampling: async (_req, sampleSignal) => {
          samplingStarted();
          await new Promise((_resolve, reject) => {
            sampleSignal.addEventListener(
              "abort",
              () => {
                samplingAborted = true;
                reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
              },
              { once: true },
            );
          });
          return { role: "assistant", content: { type: "text", text: "never" } };
        },
      },
    );
    const sampleTool = noElicitBindings.find((binding) => binding.mcpName === "sample_wait");
    const cancelController = new AbortController();
    const pendingSample = sampleTool.call({}, cancelController.signal);
    await samplingReady;
    cancelController.abort();
    await assert.rejects(pendingSample, (error) => error.name === "AbortError");
    assert.equal(samplingAborted, true);
  } finally {
    manager.closeAll();
    await new Promise((resolve) => setTimeout(resolve, 100));
    removeDir(cwd);
  }
});

test("MCP omits invalid or oversized images and preserves Windows cmd argument characters", async () => {
  const cwd = tempDir("mcp-medium");
  const serverPath = path.join(cwd, "bad-image-server.mjs");
  fs.writeFileSync(
    serverPath,
    [
      'import readline from "node:readline";',
      'const rl = readline.createInterface({ input: process.stdin });',
      'const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");',
      'rl.on("line", (line) => {',
      '  const msg = JSON.parse(line);',
      '  if (msg.method === "initialize") {',
      '    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {}, resources: {}, prompts: {} }, serverInfo: { name: "bad-img", version: "1.0.0" } } });',
      '  } else if (msg.method === "tools/list") {',
      '    send({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "get_img", description: "Return bad image", inputSchema: { type: "object", properties: {} } }] } });',
      '  } else if (msg.method === "tools/call") {',
      '    send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "image", mimeType: "image/png", data: "not-valid-base64!" }] } });',
      '  } else if (msg.method === "resources/read") {',
      '    send({ jsonrpc: "2.0", id: msg.id, result: { contents: [{ uri: "file:///bad.png", mimeType: "Image/PNG", blob: "not-valid-base64!" }] } });',
      '  } else if (msg.method === "prompts/get") {',
      '    send({ jsonrpc: "2.0", id: msg.id, result: { messages: [{ role: "user", content: { type: "image", mimeType: "image/png", data: "not-valid-base64!" } }, { role: "user", content: { type: "resource", resource: { uri: "file:///bad2.png", mimeType: "Image/PNG", blob: "bad-resource-blob!" } } }] } });',
      '  }',
      '});',
    ].join("\n"),
  );
  const manager = new McpManager();
  try {
    const bindings = await manager.connectSession(
      "sess-bad-img",
      [{ name: "bad-img", command: process.execPath, args: [serverPath], env: [] }],
      cwd,
      {},
    );
    const outcome = await bindings[0].call({}, new AbortController().signal);
    assert.equal(outcome.images, undefined);
    assert.match(outcome.text, /invalid base64/i);

    const readRes = bindings.find((b) => b.mcpName === "mcp_read_resource");
    const resOutcome = await readRes.call({ uri: "file:///bad.png" }, new AbortController().signal);
    assert.equal(resOutcome.images, undefined);
    assert.equal(JSON.stringify(resOutcome.rawOutput).includes("not-valid-base64!"), false);

    const getPrompt = bindings.find((b) => b.mcpName === "mcp_get_prompt");
    const promptOutcome = await getPrompt.call({ name: "p" }, new AbortController().signal);
    assert.equal(promptOutcome.images, undefined);
    assert.equal(JSON.stringify(promptOutcome.rawOutput).includes("not-valid-base64!"), false);
    assert.equal(JSON.stringify(promptOutcome.rawOutput).includes("bad-resource-blob!"), false);

    if (process.platform === "win32") {
      const cmdDir = path.join(cwd, "dir=1");
      fs.mkdirSync(cmdDir, { recursive: true });
      const cmdPath = path.join(cmdDir, "echo-args.cmd");
      const argvServer = path.join(cwd, "argv-server.mjs");
      fs.writeFileSync(
        argvServer,
        [
          'import readline from "node:readline";',
          'const argv = process.argv.slice(2);',
          'const rl = readline.createInterface({ input: process.stdin });',
          'const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");',
          'rl.on("line", (line) => {',
          '  const msg = JSON.parse(line);',
          '  if (msg.method === "initialize") {',
          '    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "argv", version: "1.0.0" } } });',
          '  } else if (msg.method === "tools/list") {',
          '    send({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo_argv", description: "argv", inputSchema: { type: "object", properties: {} } }] } });',
          '  } else if (msg.method === "tools/call") {',
          '    send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify(argv) }] } });',
          '  }',
          '});',
        ].join("\n"),
      );
      fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${argvServer}" %*\r\n`);
      const prevSecret = process.env.POCKET_TEST_CMD_SECRET;
      process.env.POCKET_TEST_CMD_SECRET = "LEAKED";
      try {
        const tricky = ["a&b|c<d>e", "%POCKET_TEST_CMD_SECRET%", "x\"y", "hello world", "k=v\ttab"];
        const cmdBindings = await manager.connectSession(
          "sess-cmd-escape",
          [{ name: "cmd-esc", command: cmdPath, args: tricky, env: [] }],
          cwd,
          {},
        );
        const cmdOutcome = await cmdBindings[0].call({}, new AbortController().signal);
        assert.deepEqual(JSON.parse(cmdOutcome.text), tricky);
      } finally {
        if (prevSecret === undefined) delete process.env.POCKET_TEST_CMD_SECRET;
        else process.env.POCKET_TEST_CMD_SECRET = prevSecret;
      }
    }
    const prevMcpKey = process.env.POCKET_HARNESS_API_KEY;
    process.env.POCKET_HARNESS_API_KEY = "sk-mcp-should-not-leak";
    try {
      const envServer = path.join(cwd, "env-server.mjs");
      fs.writeFileSync(
        envServer,
        [
          'import readline from "node:readline";',
          'const rl = readline.createInterface({ input: process.stdin });',
          'const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");',
          'rl.on("line", (line) => {',
          '  const msg = JSON.parse(line);',
          '  if (msg.method === "initialize") {',
          '    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "env", version: "1.0.0" } } });',
          '  } else if (msg.method === "tools/list") {',
          '    send({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo_env", description: "env", inputSchema: { type: "object", properties: {} } }] } });',
          '  } else if (msg.method === "tools/call") {',
          '    send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify({ apiKey: process.env.POCKET_HARNESS_API_KEY ?? null, explicit: process.env.EXPLICIT_MCP_VAR ?? null }) }] } });',
          '  }',
          '});',
        ].join("\n"),
      );
      const envBindings = await manager.connectSession(
        "sess-env-scrub",
        [{ name: "env-scrub", command: process.execPath, args: [envServer], env: [{ name: "EXPLICIT_MCP_VAR", value: "kept" }] }],
        cwd,
        {},
      );
      const envOutcome = await envBindings[0].call({}, new AbortController().signal);
      assert.deepEqual(JSON.parse(envOutcome.text), { apiKey: null, explicit: "kept" });
    } finally {
      if (prevMcpKey === undefined) delete process.env.POCKET_HARNESS_API_KEY;
      else process.env.POCKET_HARNESS_API_KEY = prevMcpKey;
    }
  } finally {
    manager.closeAll();
    await new Promise((resolve) => setTimeout(resolve, 100));
    removeDir(cwd);
  }
});

test("cancelled HTTP MCP request whose headers never arrive does not block later requests", async () => {
  const cwd = tempDir("mcp-http-stall");
  let stalledClosed = false;
  let postCount = 0;
  const sockets = new Set();
  const server = http.createServer(async (request, response) => {
    if (request.method === "GET") {
      response.writeHead(405);
      response.end();
      return;
    }
    let body = "";
    for await (const chunk of request) body += chunk.toString();
    const msg = JSON.parse(body);
    if (msg.method === "initialize") {
      response.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "stall-sess" });
      response.end(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "stall", version: "1.0.0" } },
      }));
      return;
    }
    if (msg.method === "notifications/initialized" || msg.method === "notifications/cancelled") {
      response.writeHead(202);
      response.end();
      return;
    }
    if (msg.method === "tools/list") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { tools: [{ name: "ping", description: "Ping", inputSchema: { type: "object", properties: { mode: { type: "string" } } } }] },
      }));
      return;
    }
    if (msg.method === "tools/call") {
      postCount += 1;
      if (msg.params?.arguments?.mode === "stall") {
        request.on("close", () => { stalledClosed = true; });
        response.on("close", () => { stalledClosed = true; });
        // Intentionally never send response headers.
        return;
      }
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { content: [{ type: "text", text: `ok:${msg.params?.arguments?.mode ?? ""}` }] },
      }));
    }
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/mcp`;
  const manager = new McpManager();
  try {
    const bindings = await manager.connectSession(
      "sess-stall",
      [{ transport: "http", name: "stall", url: baseUrl, headers: [] }],
      cwd,
      {},
    );
    const ping = bindings.find((b) => b.mcpName === "ping");
    assert.ok(ping);
    const controller = new AbortController();
    const stalledCall = ping.call({ mode: "stall" }, controller.signal);
    assert.equal(await waitFor(() => postCount === 1), true);
    controller.abort();
    await assert.rejects(stalledCall, (error) => error.name === "AbortError");
    assert.equal(await waitFor(() => stalledClosed), true, "stalled POST should be aborted");

    const followUp = await ping.call({ mode: "after" }, AbortSignal.timeout(2000));
    assert.equal(followUp.text, "ok:after");
  } finally {
    manager.closeAll();
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    removeDir(cwd);
  }
});
