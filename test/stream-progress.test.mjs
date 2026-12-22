import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../dist/config.js";
import { streamChatCompletion } from "../dist/llm.js";

test("tool stream timing is logged before completion without exposing arguments", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-stream-progress-"));
  let release;
  const server = http.createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call", type: "function", function: { name: "search_files", arguments: "secret argument" } }] }, finish_reason: null }] })}\n\n`);
      release = () => response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const config = { ...loadConfig({ noConfig: true }).config, baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "test", apiKeyQueryParam: undefined, extraHeaders: {}, dataDir: dir, debug: false, sessionsLog: true, requestRetries: 0 };
    let settled = false;
    const result = streamChatCompletion(config, [{ role: "user", content: "test" }], [], AbortSignal.timeout(5000), () => {}).finally(() => { settled = true; });
    const logFile = path.join(dir, "sessions.log");
    const deadline = Date.now() + 3000;
    let log = "";
    while (Date.now() < deadline) {
      if (fs.existsSync(logFile)) log = fs.readFileSync(logFile, "utf8");
      if (/kind=tool/u.test(log)) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.match(log, /model stream first event .*kind=data/u);
    assert.match(log, /model stream first event .*kind=tool after_headers_ms=\d+/u);
    assert.doesNotMatch(log, /secret argument/u);
    assert.equal(settled, false);
    release();
    assert.equal((await result).toolCalls.length, 1);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("silent streams report progress before receiving a body", { timeout: 25_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-stream-silent-"));
  let release;
  const server = http.createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.flushHeaders();
      release = () => response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ready" }, finish_reason: null }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const config = { ...loadConfig({ noConfig: true }).config, baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "test", apiKeyQueryParam: undefined, extraHeaders: {}, dataDir: dir, debug: false, sessionsLog: true, requestRetries: 0 };
    let settled = false;
    const result = streamChatCompletion(config, [{ role: "user", content: "test" }], [], AbortSignal.timeout(22_000), () => {}).finally(() => { settled = true; });
    const logFile = path.join(dir, "sessions.log");
    const deadline = Date.now() + 20_000;
    let log = "";
    while (Date.now() < deadline) {
      if (fs.existsSync(logFile)) log = fs.readFileSync(logFile, "utf8");
      if (/model stream progress/u.test(log)) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.match(log, /model stream progress .*chunks=0 bytes=0 events=0 comments=0/u);
    assert.equal(settled, false);
    release();
    assert.equal((await result).content, "ready");
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
