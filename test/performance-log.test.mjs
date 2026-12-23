import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import { HarnessCore } from "../dist/agent.js";
import { loadConfig } from "../dist/config.js";
import { writeSessionsLog } from "../dist/debugLog.js";
import { SessionStore } from "../dist/sessionStore.js";

test("performance logging records model and tool timings without prompt or tool contents", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-perf-"));
  let requests = 0;
  let failNext = false;
  let retryNext = false;
  const server = http.createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      requests++;
      if (failNext) {
        response.writeHead(400, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: { message: "provider rejected request" } }));
        return;
      }
      if (retryNext) {
        retryNext = false;
        response.writeHead(503, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: { message: "retry" } }));
        return;
      }
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.flushHeaders();
      const chunk = requests % 2 === 1
        ? { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "missing-secret-file.txt" }) } }] }, finish_reason: null }] }
        : { choices: [{ index: 0, delta: { content: "answer" }, finish_reason: null }] };
      setTimeout(() => {
        response.write(`data: ${JSON.stringify(chunk)}\n\n`);
        response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: requests % 2 === 1 ? "tool_calls" : "stop" }], usage: { prompt_tokens: 123, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 100 } } })}\n\n`);
        response.end("data: [DONE]\n\n");
      }, 40);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const messages = [];
    const host = { emit: async () => {}, requestPermission: async () => "allow", debug: (message) => { messages.push(message); writeSessionsLog(dir, message, "test"); } };
    const config = { ...loadConfig({ noConfig: true }).config, baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "test", model: "fake", dataDir: dir, debug: false, sessionsLog: true, autoCompact: false, precomputeCompaction: false };
    const core = new HarnessCore(config, new SessionStore(dir));
    const session = await core.newSession(dir);
    assert.equal(await core.prompt(session, { text: "private prompt text" }, host, new AbortController().signal), "end_turn");
    const logs = messages.join("\n");
    assert.match(logs, /Performance: prompt started session=/u);
    assert.match(logs, /Performance: prompt finished .*status=end_turn duration_ms=\d+/u);
    assert.match(logs, /Performance: context preparation .*duration_ms=\d+/u);
    assert.match(logs, /Performance: model finished .*status=completed duration_ms=\d+ first_text_ms=none tool_calls=1/u);
    assert.match(logs, /Performance: model finished .*status=completed duration_ms=\d+ first_text_ms=\d+ tool_calls=0/u);
    assert.match(logs, /Performance: tool finished .*tool=read_file .*status=returned duration_ms=\d+/u);
    assert.doesNotMatch(logs, /Performance: model usage/u);
    assert.doesNotMatch(logs, /private prompt text|missing-secret-file/u);
    const sessionsLog = fs.readFileSync(path.join(dir, "sessions.log"), "utf8");
    assert.match(sessionsLog, /\[TOKENS\] Performance: model request fingerprints session=\S+ model=fake api=\/chat\/completions/u);
    assert.match(sessionsLog, /\[TOKENS\] hit=81\.3% in=123 cached=100 uncached=23 out=4 \| Performance: model usage session=\S+ scope=main model=fake step=1 prompt_tokens=123 cached_prompt_tokens=100 uncached_prompt_tokens=23 cache_hit_pct=81\.3 cache_creation_tokens=unknown completion_tokens=4 reasoning_tokens=unknown total_tokens=127/u);
    assert.match(sessionsLog, /Performance: tool finished .*tool=read_file/u);
    assert.match(sessionsLog, /Performance: model HTTP headers .*status=200 duration_ms=\d+/u);
    const streamMatch = /Performance: model stream .*status=completed duration_ms=(\d+) first_byte_after_headers_ms=(\d+) chunks=(\d+) bytes=(\d+)/u.exec(sessionsLog);
    assert.ok(streamMatch);
    assert.ok(Number(streamMatch[1]) >= 20);
    assert.ok(Number(streamMatch[2]) >= 20);
    assert.ok(Number(streamMatch[3]) > 0 && Number(streamMatch[4]) > 0);
    assert.doesNotMatch(sessionsLog, /private prompt text|missing-secret-file/u);
    assert.equal(fs.existsSync(path.join(dir, "debug.log")), false);

    messages.length = 0;
    await assert.rejects(core.prompt(session, { text: "" }, host, new AbortController().signal), /empty/u);
    assert.match(messages.join("\n"), /prompt finished .*status=failed duration_ms=\d+/u);
    messages.length = 0;
    const aborted = new AbortController();
    aborted.abort();
    assert.equal(await core.prompt(session, { text: "cancel" }, host, aborted.signal), "cancelled");
    assert.match(messages.join("\n"), /prompt finished .*status=cancelled duration_ms=\d+/u);

    messages.length = 0;
    const disabledConfig = { ...config, debug: false, sessionsLog: false };
    const disabledCore = new HarnessCore(disabledConfig, new SessionStore(dir));
    const disabledSession = await disabledCore.newSession(dir);
    assert.equal(await disabledCore.prompt(disabledSession, { text: "private prompt text" }, host, new AbortController().signal), "end_turn");
    assert.doesNotMatch(messages.join("\n"), /Performance:/u);

    messages.length = 0;
    failNext = true;
    await assert.rejects(core.prompt(session, { text: "provider failure" }, host, new AbortController().signal));
    assert.match(messages.join("\n"), /Performance: model finished .*status=failed duration_ms=\d+ first_text_ms=none/u);
    assert.match(messages.join("\n"), /Performance: prompt finished .*status=failed duration_ms=\d+/u);
    assert.match(fs.readFileSync(path.join(dir, "sessions.log"), "utf8"), /Performance: model HTTP headers .*status=400/u);

    failNext = false;
    retryNext = true;
    const retryConfig = { ...config, requestRetries: 1, requestRetryDelayMs: 10 };
    const retryCore = new HarnessCore(retryConfig, new SessionStore(dir));
    const retrySession = await retryCore.newSession(dir);
    assert.equal(await retryCore.prompt(retrySession, { text: "retry" }, host, new AbortController().signal), "end_turn");
    assert.match(fs.readFileSync(path.join(dir, "sessions.log"), "utf8"), /Performance: model retry .*attempt=1 wait_ms=10/u);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
