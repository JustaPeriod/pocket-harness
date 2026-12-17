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

function messageText(message) {
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .filter((part) => part !== null && typeof part === "object" && part.type === "text")
      .map((part) => part.text)
      .join("\n");
  }
  return "";
}

function lastUserText(body) {
  for (let index = body.messages.length - 1; index >= 0; index--) {
    const message = body.messages[index];
    if (message.role === "user") return messageText(message);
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

async function startFakeModel() {
  const sockets = new Set();
  const calls = [];
  const server = http.createServer(async (request, response) => {
    const body = await readRequestBody(request);
    calls.push(body);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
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
                    id: "call_ask_unavailable",
                    type: "function",
                    function: {
                      name: "ask_user",
                      arguments: JSON.stringify({ question: "Which branch?" }),
                    },
                  },
                ],
              },
            },
          ],
        }),
      );
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }));
    } else {
      response.write(sse({ choices: [{ index: 0, delta: { content: "Handled unavailable ask." } }] }));
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
    }
    response.write(
      sse({ choices: [], usage: { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55 } }),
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
    calls,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test("ask_user returns an unavailable error for a CLI host without form support and never requests permission", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-ask-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-ask-data-"));
  const model = await startFakeModel();
  try {
    const config = {
      baseUrl: model.baseUrl,
      apiKey: "test-key",
      model: "fake-model",
      reasoningEffort: "off",
      compactionModel: [],
      compactionModels: {},
      modelRoles: {},
      compactionEffort: "inherit",
      modelEfforts: {},
      contextWindow: 65536,
      autoCompact: true,
      precomputeCompaction: false,
      compactBuffer: undefined,
      keepRecentTokens: undefined,
      summaryMaxTokens: undefined,
      maxSteps: 4,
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
    let permissionCalls = 0;
    const host = {
      async emit(event) {
        events.push(event);
      },
      async requestPermission() {
        permissionCalls += 1;
        return "allow";
      },
      debug() {},
    };
    const stop = await core.prompt(
      session,
      { text: "Ask for input" },
      host,
      new AbortController().signal,
    );
    assert.equal(stop, "end_turn");
    assert.equal(permissionCalls, 0);
    const toolCall = events.find((event) => event.type === "tool_call");
    assert.ok(toolCall);
    assert.equal(toolCall.name, "ask_user");
    assert.equal(toolCall.kind, "other");
    const failed = events.find(
      (event) => event.type === "tool_call_update" && event.status === "failed",
    );
    assert.ok(failed);
    assert.match(failed.content[0].content.text, /not available in this client/);
    const followUp = model.calls.at(-1);
    const toolMessage = followUp.messages.filter((message) => message.role === "tool").at(-1);
    assert.equal(toolMessage.tool_call_id, "call_ask_unavailable");
    assert.match(toolMessage.content, /not available in this client/);
  } finally {
    await model.close();
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
