import test from "node:test";
import assert from "node:assert/strict";
import { McpManager } from "../dist/mcp.js";

const spec = { transport: "acp", name: "remote", serverId: "server-1" };
const tool = { name: "lookup", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } };

test("stateless MCP over ACP discovers tools and completes interactive calls", async () => {
  const calls = [];
  const manager = new McpManager();
  const transport = {
    async request(method, params) {
      calls.push({ method, params });
      assert.equal(method, "mcp/message");
      assert.equal(params.serverId, "server-1");
      assert.equal(params.params._meta["io.modelcontextprotocol/protocolVersion"], "2026-07-28");
      if (params.method === "server/discover") return { result: { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {} } } };
      if (params.method === "tools/list") return { result: { resultType: "complete", tools: [tool] } };
      assert.equal(params.sessionId, "session");
      assert.equal(params.toolCallId, "call-1");
      if (params.method === "tools/call" && !params.params.inputResponses) return { result: {
        resultType: "input_required", requestState: "opaque-state", inputRequests: {
          confirm: { method: "elicitation/create", params: { message: "Choose", mode: "form", requestedSchema: { type: "object", properties: {} } } },
        },
      } };
      assert.equal(params.params.requestState, "opaque-state");
      assert.deepEqual(params.params.inputResponses.confirm, { action: "accept", content: { value: "yes" } });
      return { result: { resultType: "complete", content: [{ type: "text", text: "done" }] } };
    },
    async notify() {},
  };
  try {
    const bindings = await manager.connectSession("session", [spec], process.cwd(), { acpTransport: transport, elicitation: true });
    assert.equal(bindings.length, 1);
    const result = await bindings[0].call({}, new AbortController().signal, async () => ({ action: "accept", content: { value: "yes" } }), { sessionId: "session", toolCallId: "call-1" });
    assert.equal(result.text, "done");
    assert.equal(new Set(calls.map((entry) => entry.params.requestId)).size, calls.length);
    assert.deepEqual(calls.map((entry) => entry.params.method), ["server/discover", "tools/list", "tools/call", "tools/call"]);
  } finally {
    manager.closeAll();
  }
});

test("resource and prompt requests can answer stateless interactive input", async () => {
  const manager = new McpManager();
  const requests = [];
  const bindings = await manager.connectSession("session", [spec], process.cwd(), {
    elicitation: true,
    acpTransport: {
      async request(_method, params) {
        requests.push(params);
        if (params.method === "server/discover") return { result: { supportedVersions: ["2026-07-28"], capabilities: { resources: {}, prompts: {} } } };
        if (!params.params.inputResponses) return { result: { resultType: "input_required", requestState: "state", inputRequests: {
          key: { method: "elicitation/create", params: { message: "Continue?", mode: "form", requestedSchema: { type: "object", properties: {} } } },
        } } };
        assert.deepEqual(params.params.inputResponses.key, { action: "accept" });
        return params.method === "resources/read"
          ? { result: { resultType: "complete", contents: [{ uri: "test://resource", text: "resource text" }] } }
          : { result: { resultType: "complete", messages: [{ role: "user", content: { type: "text", text: "prompt text" } }] } };
      },
      async notify() {},
    },
  });
  const signal = new AbortController().signal;
  const elicit = async () => ({ action: "accept" });
  const scope = { sessionId: "session", toolCallId: "resource-call" };
  try {
    const resource = bindings.find((entry) => entry.modelName === "mcp_read_resource");
    const prompt = bindings.find((entry) => entry.modelName === "mcp_get_prompt");
    assert.match((await resource.call({ uri: "test://resource" }, signal, elicit, scope)).text, /resource text/);
    assert.match((await prompt.call({ name: "example" }, signal, elicit, scope)).text, /prompt text/);
    assert.ok(requests.filter((entry) => entry.method !== "server/discover").every((entry) => entry.sessionId === "session" && entry.toolCallId === "resource-call"));
  } finally { manager.closeAll(); }
});

test("T3's previous MCP bridge is negotiated before sending messages", async () => {
  const calls = [];
  const manager = new McpManager();
  const transport = {
    allowLegacyT3: true,
    async request(method, params) {
      calls.push({ method, params });
      if (method === "mcp/connect") return { connectionId: "legacy-1" };
      if (method === "mcp/disconnect") return {};
      assert.equal(params.connectionId, "legacy-1");
      if (params.method === "initialize") return { capabilities: { tools: {} } };
      if (params.method === "tools/list") return { tools: [tool] };
      return { content: [{ type: "text", text: "legacy done" }] };
    },
    async notify(method, params) { calls.push({ method, params }); },
  };
  const bindings = await manager.connectSession("session", [spec], process.cwd(), { acpTransport: transport });
  assert.equal((await bindings[0].call({}, new AbortController().signal)).text, "legacy done");
  manager.closeAll();
  assert.equal(calls[0].method, "mcp/connect");
  assert.ok(!calls.some((entry) => entry.params.serverId && entry.method === "mcp/message"));
  assert.ok(calls.some((entry) => entry.method === "mcp/disconnect"));
});

test("a T3 client without the old bridge can use stateless MCP", async () => {
  const calls = [];
  const manager = new McpManager();
  const bindings = await manager.connectSession("session", [spec], process.cwd(), {
    acpTransport: {
      allowLegacyT3: true,
      async request(method, params) {
        calls.push(method);
        if (method === "mcp/connect") throw Object.assign(new Error("not found"), { code: -32601 });
        if (params.method === "server/discover") return { result: { supportedVersions: ["2026-07-28"], capabilities: { tools: {} } } };
        if (params.method === "tools/list") return { result: { tools: [tool] } };
        return { result: { content: [{ type: "text", text: "modern done" }] } };
      },
      async notify() {},
    },
  });
  try {
    assert.equal((await bindings[0].call({}, new AbortController().signal)).text, "modern done");
    assert.deepEqual(calls, ["mcp/connect", "mcp/message", "mcp/message", "mcp/message"]);
  } finally { manager.closeAll(); }
});

test("stateless MCP errors do not trigger an additional legacy handshake", async () => {
  const calls = [];
  const failed = [];
  const manager = new McpManager();
  const bindings = await manager.connectSession("session", [spec], process.cwd(), {
    onConnectionFailure: (name) => failed.push(name),
    acpTransport: {
      allowLegacyT3: true,
      async request(method) {
        calls.push(method);
        if (method === "mcp/connect") throw Object.assign(new Error("not found"), { code: -32601 });
        return { error: { code: -32022, message: "Unsupported version" } };
      },
      async notify() {},
    },
  });
  assert.deepEqual(bindings, []);
  assert.deepEqual(failed, ["remote"]);
  assert.deepEqual(calls, ["mcp/connect", "mcp/message"]);
  manager.closeAll();
});

test("cancelling an MCP tool call aborts its ACP request", async () => {
  const manager = new McpManager();
  let callStarted;
  const started = new Promise((resolve) => { callStarted = resolve; });
  const bindings = await manager.connectSession("session", [spec], process.cwd(), {
    acpTransport: {
      async request(_method, params, signal) {
        if (params.method === "server/discover") return { result: { supportedVersions: ["2026-07-28"], capabilities: { tools: {} } } };
        if (params.method === "tools/list") return { result: { tools: [tool] } };
        callStarted();
        return await new Promise((resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
      async notify() {},
    },
  });
  try {
    const controller = new AbortController();
    const pending = bindings[0].call({}, controller.signal);
    await started;
    controller.abort();
    await assert.rejects(pending, (error) => error.name === "AbortError");
  } finally { manager.closeAll(); }
});

test("interactive MCP-over-ACP resource reads use per-round timeout signals", async () => {
  const manager = new McpManager();
  const roundSignals = [];
  let elicitSignal;
  const bindings = await manager.connectSession("session", [spec], process.cwd(), {
    elicitation: true,
    acpTransport: {
      async request(_method, params, signal) {
        if (params.method === "server/discover") return { result: { supportedVersions: ["2026-07-28"], capabilities: { resources: {} } } };
        if (params.method === "resources/read") {
          roundSignals.push(signal);
          if (!params.params.inputResponses) {
            return { result: { resultType: "input_required", requestState: "s1", inputRequests: {
              confirm: { method: "elicitation/create", params: { message: "Allow?", mode: "form", requestedSchema: { type: "object", properties: {} } } },
            } } };
          }
          return { result: { resultType: "complete", contents: [{ uri: "test://r", text: "ok" }] } };
        }
        throw new Error(`Unexpected method: ${params.method}`);
      },
      async notify() {},
    },
  });
  try {
    const resource = bindings.find((entry) => entry.modelName === "mcp_read_resource");
    const result = await resource.call(
      { uri: "test://r" },
      new AbortController().signal,
      async (_req, signal) => {
        elicitSignal = signal;
        return { action: "accept" };
      },
      { sessionId: "session", toolCallId: "rc1" },
    );
    assert.match(result.text, /ok/);
    assert.equal(roundSignals.length, 2);
    assert.notEqual(roundSignals[0], roundSignals[1]);
    assert.notEqual(elicitSignal, roundSignals[0]);
    assert.notEqual(elicitSignal, roundSignals[1]);
  } finally { manager.closeAll(); }
});
