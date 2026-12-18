import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import { HarnessCore } from "../dist/agent.js";
import { estimateMessageTokens } from "../dist/context.js";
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
    if (body.messages[index].role === "user") return body.messages[index].content;
  }
  return "";
}

async function startFakeModel() {
  const sockets = new Set();
  const calls = [];
  const server = http.createServer(async (request, response) => {
    const body = await readRequestBody(request);
    calls.push(body);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    if (body.tools === undefined) {
      const lastMessage = body.messages.at(-1);
      const input = typeof lastMessage?.content === "string" ? lastMessage.content : "";
      const summary = input.includes("preserve tests")
        ? "SUMMARY preserve tests."
        : "AUTO SUMMARY: First question answered.";
      response.write(sse({ choices: [{ index: 0, delta: { content: summary } }] }));
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
      response.write(
        sse({
          choices: [],
          usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
        }),
      );
      response.end("data: [DONE]\n\n");
      return;
    }
    const userText = lastUserText(body);
    const answer =
      userText === "First question"
        ? `${userText} answer ${"x".repeat(20_000)}`
        : `${userText} answer`;
    response.write(
      sse({
        choices: [{ index: 0, delta: { content: answer } }],
      }),
    );
    response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
    response.write(
      sse({
        choices: [],
        usage: { prompt_tokens: 48_000, completion_tokens: 27_000, total_tokens: 75_000 },
      }),
    );
    response.end("data: [DONE]\n\n");
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    calls,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test("core tracks usage and compacts old turns automatically and on /compact", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-context-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-context-data-"));
  const model = await startFakeModel();
  try {
    const config = {
      baseUrl: model.baseUrl,
      apiKey: "test-key",
      model: "fake-model",
      reasoningEffort: "off",
      contextWindow: 65536,
      autoCompact: true,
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
    };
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

    const firstStop = await core.prompt(session, { text: "First question" }, host, signal);
    assert.equal(firstStop, "end_turn");
    const firstUsage = events
      .filter((event) => event.type === "usage_update")
      .at(-1);
    const firstAnswer = `First question answer ${"x".repeat(20_000)}`;
    const expectedFirstUsage =
      48_000 + estimateMessageTokens({ role: "assistant", content: firstAnswer }, session.tokenEstimateRatio);
    assert.equal(firstUsage.used, expectedFirstUsage);
    assert.ok(firstUsage.used < 75_000, "completion and reasoning tokens should not inflate context usage");
    assert.equal(firstUsage.size, 65536);
    assert.equal(events.some((event) => event.type === "compaction_started"), false);
    assert.equal(session.contextUsedTokens, expectedFirstUsage);
    assert.equal(session.providerPromptTokens, 48_000);
    assert.equal(session.providerPromptMessageCount, 1);

    const secondStop = await core.prompt(session, { text: "Second question" }, host, signal);
    assert.equal(secondStop, "end_turn");
    const compactStarted = events.find((event) => event.type === "compaction_started");
    assert.ok(compactStarted, "expected automatic compaction to start");
    const compactChunks = events
      .filter((event) => event.type === "compaction_summary_delta")
      .map((event) => event.text)
      .join("");
    assert.equal(compactChunks, "AUTO SUMMARY: First question answered.");
    const autoCompleted = events.find((event) => event.type === "compaction_completed");
    assert.equal(autoCompleted.summary, "AUTO SUMMARY: First question answered.");
    const mainCall = model.calls.at(-1);
    assert.ok(mainCall.tools.length > 0);
    assert.match(
      mainCall.messages.find((message) => message.role === "system").content,
      /AUTO SUMMARY: First question answered\./,
    );
    assert.deepEqual(
      mainCall.messages.filter((message) => message.role === "user").map((message) => message.content),
      ["Second question"],
    );
    assert.equal(
      mainCall.messages.some(
        (message) =>
          message.role === "assistant" && message.content === "First question answer",
      ),
      false,
    );
    assert.equal(session.historySummary, "AUTO SUMMARY: First question answered.");
    assert.equal(session.archivedMessages.length, 2);
    assert.equal(session.archivedMessages[0].role, "user");
    assert.equal(session.archivedMessages[1].role, "assistant");

    const compactBefore = events.length;
    const manualStop = await core.prompt(
      session,
      { text: "/compact preserve tests" },
      host,
      signal,
    );
    assert.equal(manualStop, "end_turn");
    const manualEvents = events.slice(compactBefore);
    assert.ok(manualEvents.some((event) => event.type === "compaction_started"));
    const manualCompleted = manualEvents.find((event) => event.type === "compaction_completed");
    assert.equal(manualCompleted.summary, "SUMMARY preserve tests.");
    assert.ok(manualEvents.some((event) => event.type === "usage_update"));
    assert.equal(session.messages.length, 0);
    assert.equal(session.historySummary, "SUMMARY preserve tests.");
    assert.equal(session.archivedMessages.length, 4);
    const reloaded = core.loadSession(session.id);
    assert.equal(reloaded.historySummary, "SUMMARY preserve tests.");
    assert.equal(reloaded.messages.length, 0);
    assert.equal(reloaded.archivedMessages.length, 4);
    const summarizerCall = model.calls.at(-1);
    assert.equal(summarizerCall.tools, undefined);
    assert.match(
      summarizerCall.messages.at(-1).content,
      /Additional details the user wants preserved:\npreserve tests/,
    );
    assert.match(
      summarizerCall.messages.at(-1).content,
      /AUTO SUMMARY: First question answered\./,
    );
    assert.equal(
      model.calls.some(
        (call) =>
          Array.isArray(call.tools) && call.tools.length > 0 &&
          lastUserText(call) === "/compact preserve tests",
      ),
      false,
    );
  } finally {
    await model.close();
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
