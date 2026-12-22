import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../dist/config.js";
import { streamChatCompletion } from "../dist/llm.js";

test("request fingerprints identify changed prefixes without logging their contents", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-prefix-"));
  const server = http.createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const config = { ...loadConfig({ noConfig: true }).config, baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "test", apiKeyQueryParam: undefined, extraHeaders: {}, dataDir: dir, debug: false, sessionsLog: true, requestRetries: 0 };
    const original = Array.from({ length: 128 }, (_, i) => ({ role: "user", content: `private-history-${i}` }));
    const tools = [{ type: "function", function: { name: "lookup", description: "private-tool-description", parameters: { type: "object", properties: {} } } }];
    const request = (messages, definitions = tools) => streamChatCompletion(config, messages, definitions, AbortSignal.timeout(5000), () => {});
    await request(original);
    await request([...original, { role: "user", content: "new message" }]);
    const edited = original.map((message, index) => index === 10 ? { ...message, content: "edited history" } : message);
    await request(edited, [{ ...tools[0], function: { ...tools[0].function, description: "changed" } }]);
    const log = fs.readFileSync(path.join(dir, "sessions.log"), "utf8");
    assert.equal(fs.existsSync(path.join(dir, "debug.log")), false);
    const lines = log.split(/\r?\n/u).filter((line) => line.includes("model request fingerprints"));
    assert.equal(lines.length, 3);
    const field = (line, name) => new RegExp(`${name}=([^ ]+)`, "u").exec(line)?.[1];
    const checkpoint = (line, index) => new RegExp(`(?:^|,)${index}:([0-9a-f]+)(?:,|$)`, "u").exec(field(line, "checkpoints"))?.[1];
    assert.ok(checkpoint(lines[0], 128));
    assert.equal(checkpoint(lines[0], 128), checkpoint(lines[1], 128));
    assert.notEqual(checkpoint(lines[0], 128), checkpoint(lines[2], 128));
    assert.equal(field(lines[0], "tools"), field(lines[1], "tools"));
    assert.notEqual(field(lines[0], "tools"), field(lines[2], "tools"));
    assert.doesNotMatch(log, /private-history|private-tool-description|edited history/u);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("responses requests fingerprint instructions separately from input", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-prefix-responses-"));
  const server = http.createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "ok" })}\n\ndata: ${JSON.stringify({ type: "response.completed" })}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const config = { ...loadConfig({ noConfig: true }).config, apiStyle: "responses", baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "test", apiKeyQueryParam: undefined, extraHeaders: {}, dataDir: dir, debug: false, sessionsLog: true, requestRetries: 0 };
    for (const text of ["private instructions", "changed instructions"]) {
      await streamChatCompletion(config, [{ role: "system", content: text }, { role: "user", content: "private question" }], [], AbortSignal.timeout(5000), () => {});
    }
    const log = fs.readFileSync(path.join(dir, "sessions.log"), "utf8");
    assert.equal(fs.existsSync(path.join(dir, "debug.log")), false);
    const lines = log.split(/\r?\n/u).filter((line) => line.includes("model request fingerprints"));
    assert.equal(lines.length, 2);
    const field = (line, name) => new RegExp(`${name}=([^ ]+)`, "u").exec(line)?.[1];
    assert.notEqual(field(lines[0], "instructions"), field(lines[1], "instructions"));
    assert.equal(field(lines[0], "checkpoints"), field(lines[1], "checkpoints"));
    assert.doesNotMatch(log, /private instructions|changed instructions|private question/u);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
