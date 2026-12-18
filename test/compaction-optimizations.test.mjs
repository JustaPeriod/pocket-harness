import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import { HarnessCore } from "../dist/agent.js";
import { SessionStore } from "../dist/sessionStore.js";

function sse(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

async function readRequestBody(request) {
  let text = "";
  for await (const chunk of request) text += chunk.toString();
  return text.length === 0 ? undefined : JSON.parse(text);
}

function lastUserText(body) {
  for (let index = body.messages.length - 1; index >= 0; index--) {
    const message = body.messages[index];
    if (message.role === "user") {
      return typeof message.content === "string" ? message.content : "";
    }
  }
  return "";
}

function hasToolResultAfterLastUser(body) {
  for (let index = body.messages.length - 1; index >= 0; index--) {
    const message = body.messages[index];
    if (message.role === "user") return false;
    if (message.role === "tool") return true;
  }
  return false;
}

function makeConfig(baseUrl, dataDir, overrides = {}) {
  return {
    baseUrl,
    apiKey: "test-key",
    model: "fake-model",
    reasoningEffort: "off",
    compactionModel: [],
    compactionModels: {},
    modelRoles: {},
    compactionEffort: "inherit",
    modelEfforts: {},
    contextWindow: 65_536,
    autoCompact: true,
    precomputeCompaction: true,
    compactBuffer: undefined,
    keepRecentTokens: undefined,
    summaryMaxTokens: undefined,
    maxSteps: 8,
    maxTokens: undefined,
    temperature: undefined,
    requestTimeoutMs: 5000,
    shellTimeoutMs: 5000,
    dataDir,
    debug: false,
    ...overrides,
  };
}

test("automatic compaction keeps the active request when a tool returns an image", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-image-turn-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-image-turn-data-"));
  const mainCalls = [];
  let summaries = 0;
  const sockets = new Set();
  const server = http.createServer(async (request, response) => {
    const body = await readRequestBody(request);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    if (body.tools === undefined) {
      summaries++;
      response.write(sse({ choices: [{ delta: { content: "OLD SUMMARY" } }] }));
      response.write(sse({ choices: [{ delta: {}, finish_reason: "stop" }] }));
    } else {
      mainCalls.push(body);
      if (mainCalls.length === 1) {
        response.write(sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: "picture-call", type: "function", function: { name: "picture", arguments: "{}" } }] }, finish_reason: "tool_calls" }] }));
        response.write(sse({ choices: [], usage: { prompt_tokens: 22_500, completion_tokens: 1 } }));
      } else {
        response.write(sse({ choices: [{ delta: { content: "done" }, finish_reason: "stop" }] }));
      }
    }
    response.end("data: [DONE]\n\n");
  });
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const config = makeConfig(`http://127.0.0.1:${server.address().port}/v1`, dataDir, {
      contextWindow: 25_000, compactBuffer: 2_000, keepRecentTokens: 0, precomputeCompaction: false,
    });
    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const session = core.newSession(workspace);
    session.messages.push({ role: "user", content: "old request" }, { role: "assistant", content: "old answer" });
    session.mcpTools = [{
      modelName: "picture", mcpName: "picture", serverName: "test", title: "Picture", kind: "read",
      definition: { type: "function", function: { name: "picture", description: "Return an image", parameters: { type: "object" } } },
      call: async () => ({ text: "image returned", isError: false, images: [{ mimeType: "image/png", data: "AAAA" }] }),
    }];
    const host = { emit: async () => {}, requestPermission: async () => "allow" };
    assert.equal(await core.prompt(session, { text: "Keep this exact current request" }, host, new AbortController().signal), "end_turn");
    assert.equal(summaries, 1);
    assert.equal(mainCalls.length, 2);
    assert.ok(mainCalls[1].messages.some((message) => message.role === "user" && message.content === "Keep this exact current request"));
    assert.ok(mainCalls[1].messages.some((message) => message.role === "user" && Array.isArray(message.content) && message.content.some((part) => part.type === "image_url")));
    assert.ok(session.archivedMessages.some((message) => message.content === "old request"));
    assert.ok(!session.archivedMessages.some((message) => message.content === "Keep this exact current request"));
    const saved = new SessionStore(dataDir, { snapshotFsync: false }).load(session.id);
    assert.ok(saved.messages.some((message) => message.origin === "tool"));
    const legacy = saved.messages.find((message) => message.origin === "tool");
    delete legacy.origin;
    const legacyStore = new SessionStore(dataDir, { snapshotFsync: false });
    legacyStore.load(session.id);
    legacyStore.save(saved);
    const restored = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false })).loadSession(session.id);
    assert.ok(restored.messages.some((message) => message.origin === "tool"));
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

async function startPrecomputeModel() {
  const sockets = new Set();
  const mainCalls = [];
  const summarizerCalls = [];
  const server = http.createServer(async (request, response) => {
    const body = await readRequestBody(request);
    if (body.tools === undefined) {
      summarizerCalls.push(body);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(
        sse({ choices: [{ index: 0, delta: { content: "PRECOMPUTED SUMMARY" } }] }),
      );
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
      response.write(
        sse({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 } }),
      );
      response.end("data: [DONE]\n\n");
      return;
    }
    mainCalls.push(body);
    const userText = lastUserText(body);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    if (userText === "Seed") {
      response.write(sse({ choices: [{ index: 0, delta: { content: "Seeded." } }] }));
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
      response.write(
        sse({ choices: [], usage: { prompt_tokens: 1_000, completion_tokens: 5, total_tokens: 1_005 } }),
      );
      response.end("data: [DONE]\n\n");
      return;
    }
    if (!hasToolResultAfterLastUser(body)) {
      response.write(
        sse({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_read_big",
                    type: "function",
                    function: {
                      name: "read_file",
                      arguments: JSON.stringify({ path: "big.txt" }),
                    },
                  },
                ],
              },
            },
          ],
        }),
      );
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }));
      response.write(
        sse({ choices: [], usage: { prompt_tokens: 46_000, completion_tokens: 1, total_tokens: 46_001 } }),
      );
    } else {
      response.write(sse({ choices: [{ index: 0, delta: { content: "Grown done." } }] }));
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
      response.write(
        sse({ choices: [], usage: { prompt_tokens: 46_000, completion_tokens: 2, total_tokens: 46_002 } }),
      );
    }
    response.end("data: [DONE]\n\n");
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    mainCalls,
    summarizerCalls,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test("background summary precompute runs below the threshold and is applied without a second summarizer call", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-precompute-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-precompute-data-"));
  const model = await startPrecomputeModel();
  try {
    fs.writeFileSync(path.join(workspace, "big.txt"), `${"a".repeat(4_000)}\n`);
    const config = makeConfig(model.baseUrl, dataDir, { keepRecentTokens: 0 });
    const core = new HarnessCore(config, new SessionStore(dataDir));
    const session = core.newSession(workspace);
    const events = [];
    const debugMessages = [];
    const host = {
      async emit(event) {
        events.push(event);
      },
      async requestPermission() {
        return "allow";
      },
      debug(message) {
        debugMessages.push(message);
      },
    };
    const signal = new AbortController().signal;

    assert.equal(await core.prompt(session, { text: "Seed" }, host, signal), "end_turn");
    assert.equal(model.summarizerCalls.length, 0);
    assert.equal(events.some((event) => event.type === "compaction_started"), false);

    const growStart = events.length;
    assert.equal(await core.prompt(session, { text: "Grow" }, host, signal), "end_turn");
    const growEvents = events.slice(growStart);
    assert.equal(model.summarizerCalls.length, 1);
    assert.ok(
      debugMessages.some((message) => message.includes("precomputed in the background")),
      `expected a background precompute note; debug: ${debugMessages.join(" | ")}`,
    );
    const compactionStarts = growEvents.filter((event) => event.type === "compaction_started");
    assert.equal(compactionStarts.length, 1);
    assert.equal(growEvents.some((event) => event.type === "compaction_failed"), false);
    const compactionCompleted = growEvents.find((event) => event.type === "compaction_completed");
    assert.equal(compactionCompleted.summary, "PRECOMPUTED SUMMARY");
    assert.equal(session.historySummary, "PRECOMPUTED SUMMARY");
    assert.equal(session.archivedMessages.length, 2);
    const growCalls = model.mainCalls.filter((call) => lastUserText(call) === "Grow");
    assert.equal(growCalls.length, 2);
    const retriedSystem = growCalls.at(-1).messages.find((message) => message.role === "system").content;
    assert.match(retriedSystem, /PRECOMPUTED SUMMARY/);
    const completedToolCall = growEvents.find(
      (event) =>
        event.type === "tool_call_update" &&
        event.toolCallId === "call_read_big" &&
        event.status === "completed",
    );
    assert.ok(completedToolCall);
    assert.ok(growEvents.indexOf(compactionStarts[0]) > growEvents.indexOf(completedToolCall));
  } finally {
    await model.close();
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

async function startHighCompletionModel() {
  const sockets = new Set();
  const mainCalls = [];
  const server = http.createServer(async (request, response) => {
    const body = await readRequestBody(request);
    mainCalls.push(body);
    const userText = lastUserText(body);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(sse({ choices: [{ index: 0, delta: { content: "ok" } }] }));
    response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
    response.write(
      sse({
        choices: [],
        usage: {
          prompt_tokens: userText === "Second" ? 40_000 : 39_000,
          completion_tokens: 40_000,
          total_tokens: userText === "Second" ? 80_000 : 79_000,
        },
      }),
    );
    response.end("data: [DONE]\n\n");
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    mainCalls,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test("session load trims archived messages to the configured retention limit", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-archive-ws-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-archive-limit-"));
  try {
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const id = "ph_retention1";
    const now = new Date().toISOString();
    store.save({
      id,
      cwd: workspace,
      additionalDirectories: [],
      createdAt: now,
      updatedAt: now,
      messages: [],
      archivedMessages: [
        { role: "user", content: "one" },
        { role: "assistant", content: "two" },
        { role: "user", content: "three" },
        { role: "assistant", content: "four" },
        { role: "user", content: "five" },
      ],
      transcript: [],
    });
    const config = makeConfig("http://127.0.0.1:9/v1", dataDir, { archivedMessageLimit: 2 });
    const readerStore = new SessionStore(dataDir, { snapshotFsync: false });
    const core = new HarnessCore(config, readerStore);
    const loaded = core.loadSession(id);
    assert.deepEqual(
      loaded.archivedMessages.map((message) => message.content),
      ["four", "five"],
    );
    const persisted = new SessionStore(dataDir, { snapshotFsync: false }).load(id);
    assert.deepEqual(
      persisted.archivedMessages.map((message) => message.content),
      ["four", "five"],
    );
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("large completion and reasoning totals do not inflate context usage or trigger early compaction", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-usage-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-usage-data-"));
  const model = await startHighCompletionModel();
  try {
    const config = makeConfig(model.baseUrl, dataDir);
    const core = new HarnessCore(config, new SessionStore(dataDir));
    const session = core.newSession(workspace);
    const events = [];
    const host = {
      async emit(event) {
        events.push(event);
      },
      async requestPermission() {
        return "allow";
      },
      debug() {},
    };
    const signal = new AbortController().signal;

    assert.equal(await core.prompt(session, { text: "First" }, host, signal), "end_turn");
    let lastUsage = events.filter((event) => event.type === "usage_update").at(-1);
    assert.ok(lastUsage.used < 49_152);
    assert.ok(lastUsage.used >= 39_000);
    assert.ok(lastUsage.used < 79_000);
    assert.equal(events.some((event) => event.type === "compaction_started"), false);
    assert.equal(session.providerPromptTokens, 39_000);

    assert.equal(await core.prompt(session, { text: "Second" }, host, signal), "end_turn");
    lastUsage = events.filter((event) => event.type === "usage_update").at(-1);
    assert.ok(lastUsage.used < 49_152);
    assert.ok(lastUsage.used >= 40_000);
    assert.ok(lastUsage.used < 80_000);
    assert.equal(events.some((event) => event.type === "compaction_started"), false);
    assert.equal(model.mainCalls.length, 2);
    assert.equal(session.providerPromptTokens, 40_000);
  } finally {
    await model.close();
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
