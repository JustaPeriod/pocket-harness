import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import { HarnessCore } from "../dist/agent.js";
import { startConfigUiServer } from "../dist/configUi.js";
import {
  applyEfficientModeToPrompt,
  buildSystemPrompt,
  EFFICIENT_MODE_INSTRUCTION,
} from "../dist/prompt.js";
import { SessionStore } from "../dist/sessionStore.js";
import { Workspace } from "../dist/workspace.js";

function makeTempDir(prefix = "ph-efficient-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    dir,
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeConfig(dataDir, overrides = {}) {
  return {
    baseUrl: "http://127.0.0.1:9999/v1",
    apiKey: "test-key",
    model: "test-model",
    apiStyle: "responses",
    requestRetries: 0,
    requestRetryDelayMs: 0,
    compactionModel: [],
    compactionModels: {},
    modelRoles: {},
    compactionEffort: "inherit",
    contextWindow: 128_000,
    autoCompact: false,
    precomputeCompaction: false,
    compactBuffer: undefined,
    archivedMessageLimit: 200,
    keepRecentTokens: undefined,
    summaryMaxTokens: undefined,
    maxTokens: undefined,
    temperature: undefined,
    requestTimeoutMs: 30_000,
    shellTimeoutMs: 30_000,
    webSearchUrl: "https://html.duckduckgo.com/html/?q={query}",
    dataDir,
    debug: false,
    sessionIdHeaders: [],
    extraHeaders: {},
    extraBody: {},
    apiKeyHeader: "Authorization",
    apiKeyPrefix: "Bearer ",
    includeStreamUsage: false,
    replayReasoningItems: true,
    ...overrides,
  };
}

function makeHost() {
  const texts = [];
  return {
    texts,
    async emit(event) {
      if (event.type === "message_delta") texts.push(event.text);
    },
    async requestPermission() {
      return { outcome: "approved" };
    },
  };
}

test("buildSystemPrompt prepends EFFICIENT_MODE_INSTRUCTION as the first line when enabled", async () => {
  const tmp = makeTempDir();
  try {
    const workspace = new Workspace(tmp.dir);

    const normal = buildSystemPrompt(workspace);
    assert.ok(!normal.includes(EFFICIENT_MODE_INSTRUCTION));

    const efficient = buildSystemPrompt(workspace, undefined, { efficientMode: true });
    assert.equal(efficient.split("\n")[0], EFFICIENT_MODE_INSTRUCTION);

    const overrideEfficient = buildSystemPrompt(
      workspace,
      { mode: "override", text: "Custom client prompt." },
      { efficientMode: true },
    );
    assert.equal(overrideEfficient.split("\n")[0], EFFICIENT_MODE_INSTRUCTION);
    assert.equal(overrideEfficient.split("\n")[1], "Custom client prompt.");
  } finally {
    tmp.cleanup();
  }
});

test("/efficient-mode toggles, sets on/off/status, updates systemPrompt first line, and persists", async () => {
  const tmp = makeTempDir();
  const dataDir = path.join(tmp.dir, "data");
  const cwd = path.join(tmp.dir, "repo");
  fs.mkdirSync(cwd, { recursive: true });
  try {
    const store = new SessionStore(dataDir);
    const core = new HarnessCore(makeConfig(dataDir), store);
    const session = await core.newSession(cwd);
    const host = makeHost();
    const signal = new AbortController().signal;

    assert.equal(session.efficientMode, undefined);
    assert.notEqual(session.systemPrompt.split("\n")[0], EFFICIENT_MODE_INSTRUCTION);

    // Status on inherited session persists transcript changes (e.g. ACP message_delta)
    session.transcript.push({
      id: "evt-status",
      role: "event",
      text: "",
      event: { type: "message_delta", messageId: "msg-status", text: "Efficient mode is currently disabled." },
    });
    await core.prompt(session, { text: "/efficient-mode status" }, host, signal);
    assert.equal(host.texts.at(-1), "Efficient mode is currently disabled.");
    assert.ok((await store.loadAsync(session.id)).transcript.some((entry) => entry.id === "evt-status"));
    assert.equal((await store.loadAsync(session.id)).efficientMode, undefined);

    // Resumed session without explicit override inherits changed global config
    const coreGlobalOn = new HarnessCore(makeConfig(dataDir, { efficientMode: true }), store);
    const inheritedReloaded = await coreGlobalOn.loadSessionAsync(session.id);
    assert.equal(inheritedReloaded.efficientMode, undefined);
    assert.equal(inheritedReloaded.systemPrompt.split("\n")[0], EFFICIENT_MODE_INSTRUCTION);

    // Toggle on (no args) sets explicit session override
    const stop1 = await core.prompt(session, { text: "/efficient-mode" }, host, signal);
    assert.equal(stop1, "end_turn");
    assert.equal(session.efficientMode, true);
    assert.equal(session.systemPrompt.split("\n")[0], EFFICIENT_MODE_INSTRUCTION);
    assert.equal(host.texts.at(-1), "Efficient mode enabled.");

    // Persists explicit override across reload and fork (even when global config is false)
    const reloaded = await core.loadSessionAsync(session.id);
    assert.equal(reloaded.efficientMode, true);
    assert.equal(reloaded.systemPrompt.split("\n")[0], EFFICIENT_MODE_INSTRUCTION);

    const forked = await core.forkSession(session);
    assert.equal(forked.efficientMode, true);
    assert.equal(forked.systemPrompt.split("\n")[0], EFFICIENT_MODE_INSTRUCTION);

    // Child subagent system prompt suffix is preserved when toggling efficient mode
    const child = await core.newSession(cwd, [], undefined, { subagentParentSessionId: session.id });
    const suffix = "\n\nSkills enabled for this session (not yet loaded — load with the skill tool when needed for your task): demo-skill";
    child.systemPrompt += suffix;
    session.activeSubagents = new Set([child]);
    core.setSessionEfficientMode(session, false);
    assert.equal(child.efficientMode, false);
    assert.notEqual(child.systemPrompt.split("\n")[0], EFFICIENT_MODE_INSTRUCTION);
    assert.ok(child.systemPrompt.endsWith(suffix));
    core.setSessionEfficientMode(session, true);
    assert.equal(child.systemPrompt.split("\n")[0], EFFICIENT_MODE_INSTRUCTION);
    assert.ok(child.systemPrompt.endsWith(suffix));
    session.activeSubagents.clear();

    // Status
    await core.prompt(session, { text: "/efficient-mode status" }, host, signal);
    assert.equal(host.texts.at(-1), "Efficient mode is currently enabled.");

    // Explicit off overrides global true on reload
    await core.prompt(session, { text: "/efficient-mode off" }, host, signal);
    assert.equal(session.efficientMode, false);
    assert.notEqual(session.systemPrompt.split("\n")[0], EFFICIENT_MODE_INSTRUCTION);
    assert.equal(host.texts.at(-1), "Efficient mode disabled.");
    const overriddenReloaded = await coreGlobalOn.loadSessionAsync(session.id);
    assert.equal(overriddenReloaded.efficientMode, false);
    assert.notEqual(overriddenReloaded.systemPrompt.split("\n")[0], EFFICIENT_MODE_INSTRUCTION);

    // Explicit on
    await core.prompt(session, { text: "/efficient-mode on" }, host, signal);
    assert.equal(session.efficientMode, true);
    assert.equal(session.systemPrompt.split("\n")[0], EFFICIENT_MODE_INSTRUCTION);
    assert.equal(host.texts.at(-1), "Efficient mode enabled.");

    // Invalid arg
    await core.prompt(session, { text: "/efficient-mode maybe" }, host, signal);
    assert.equal(host.texts.at(-1), "Usage: /efficient-mode [on|off|status]");
    assert.equal(session.efficientMode, true);

    // Client override prompt that already starts with the instruction is not stripped on /efficient-mode off
    const clientPrompt = `${EFFICIENT_MODE_INSTRUCTION}\nClient custom rules.`;
    const customSession = await core.newSession(cwd, [], { mode: "override", text: clientPrompt });
    assert.equal(customSession.systemPrompt.split("\n")[0], EFFICIENT_MODE_INSTRUCTION);
    await core.prompt(customSession, { text: "/efficient-mode off" }, host, signal);
    assert.equal(customSession.systemPrompt.split("\n")[0], EFFICIENT_MODE_INSTRUCTION);
    assert.equal(customSession.systemPrompt.split("\n")[1], "Client custom rules.");
  } finally {
    tmp.cleanup();
  }
});

test("toggling /efficient-mode updates wire instructions on Responses API", async () => {
  const tmp = makeTempDir();
  const dataDir = path.join(tmp.dir, "data");
  const cwd = path.join(tmp.dir, "repo");
  fs.mkdirSync(cwd, { recursive: true });
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "ok" })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: "response.completed", response: { id: `resp_${requests.length}`, output: [] } })}\n\n`);
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    const store = new SessionStore(dataDir);
    const core = new HarnessCore(
      makeConfig(dataDir, { baseUrl: `http://127.0.0.1:${port}/v1`, apiStyle: "responses" }),
      store,
    );
    const session = await core.newSession(cwd);
    const host = makeHost();
    const signal = new AbortController().signal;

    await core.prompt(session, { text: "First turn" }, host, signal);
    assert.notEqual(requests[0].instructions.split("\n")[0], EFFICIENT_MODE_INSTRUCTION);

    await core.prompt(session, { text: "/efficient-mode on" }, host, signal);
    await core.prompt(session, { text: "Second turn" }, host, signal);
    assert.equal(requests[1].instructions.split("\n")[0], EFFICIENT_MODE_INSTRUCTION);

    await core.prompt(session, { text: "/efficient-mode off" }, host, signal);
    await core.prompt(session, { text: "Third turn" }, host, signal);
    assert.notEqual(requests[2].instructions.split("\n")[0], EFFICIENT_MODE_INSTRUCTION);
    assert.equal(
      applyEfficientModeToPrompt(requests[1].instructions, false, true).systemPrompt,
      requests[2].instructions,
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    tmp.cleanup();
  }
});

test("config.efficientMode defaults new sessions and Config UI exposes Global Settings switch", async () => {
  const tmp = makeTempDir();
  const projectDir = path.join(tmp.dir, "project");
  const userDir = path.join(tmp.dir, "user");
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(userDir, { recursive: true });

  const server = await startConfigUiServer({
    projectDir,
    userDir,
    env: {},
  });

  try {
    const htmlRes = await fetch(server.url);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes("Global Settings"), "Expected Global Settings section in Config UI");
    assert.ok(html.includes("Efficient Mode"), "Expected Efficient Mode label in Config UI");
    const scriptMatch = /<script>([\s\S]*?)<\/script>/u.exec(html);
    assert.ok(scriptMatch, "Expected inline script block");
    assert.doesNotThrow(() => new Function(scriptMatch[1]));

    const saveRes = await fetch(`${server.url}api/config`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Pocket-Harness-Token": server.token,
      },
      body: JSON.stringify({
        scope: "personal",
        values: { efficientMode: true },
      }),
    });
    assert.equal(saveRes.status, 200);
    const savedBody = await saveRes.json();
    assert.equal(savedBody.effective.efficientMode, true);

    const savedFile = JSON.parse(fs.readFileSync(path.join(userDir, "config.json"), "utf8"));
    assert.equal(savedFile.efficientMode, true);

    const store = new SessionStore(path.join(tmp.dir, "data"));
    const core = new HarnessCore(makeConfig(path.join(tmp.dir, "data"), { efficientMode: true }), store);
    const session = await core.newSession(projectDir);
    assert.equal(session.efficientMode, undefined);
    assert.equal(session.systemPrompt.split("\n")[0], EFFICIENT_MODE_INSTRUCTION);
  } finally {
    await server.close();
    tmp.cleanup();
  }
});
