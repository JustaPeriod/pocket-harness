import test from "node:test";
import assert from "node:assert/strict";
import * as http from "node:http";

import { streamChatCompletion, LlmError } from "../dist/llm.js";
import { TOOL_DEFINITIONS } from "../dist/tools.js";

function makeConfig(baseUrl, overrides = {}) {
  return {
    baseUrl,
    apiKey: "sk-test",
    model: "fake-model",
    reasoningEffort: "high",
    maxSteps: 8,
    maxTokens: 123,
    temperature: 0.2,
    requestTimeoutMs: 5000,
    shellTimeoutMs: 5000,
    dataDir: ".",
    debug: false,
    ...overrides,
  };
}

async function withServer(handler, run) {
  const sockets = new Set();
  const server = http.createServer(handler);
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const url = `http://127.0.0.1:${address.port}`;
  try {
    return await run(url);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function readRequestBody(request) {
  let text = "";
  for await (const chunk of request) text += chunk.toString();
  return text.length === 0 ? undefined : JSON.parse(text);
}

function sseChunk(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

test("streams text, reasoning, and fragmented tool calls over SSE", async () => {
  await withServer(
    async (request, response) => {
      const body = await readRequestBody(request);
      assert.equal(request.method, "POST");
      assert.equal(request.url, "/v1/chat/completions");
      assert.equal(request.headers.authorization, "Bearer sk-test");
      assert.equal(body.model, "fake-model");
      assert.equal(body.max_tokens, 123);
      assert.equal(body.temperature, 0.2);
      assert.equal(body.reasoning_effort, "high");
      assert.equal(body.stream, true);
      assert.equal(body.tool_choice, "auto");
      assert.equal(body.tools.length, 1);
      assert.equal(body.messages[0].role, "system");

      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(": keepalive\n\n");
      response.write(
        sseChunk({
          choices: [{ index: 0, delta: { reasoning_content: "think " } }],
        }),
      );
      response.write(
        sseChunk({
          choices: [{ index: 0, delta: { content: "Hel" } }],
        }),
      );
      response.write(
        sseChunk({
          choices: [{ index: 0, delta: { content: "lo" } }],
        }),
      );
      response.write(
        sseChunk({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_1",
                    type: "function",
                    function: { name: "read_file", arguments: '{"pa' },
                  },
                ],
              },
            },
          ],
        }),
      );
      response.write(
        sseChunk({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    function: { arguments: 'th":"a.txt"}' },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        }),
      );
      response.write(
        sseChunk({
          choices: [],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 20,
            total_tokens: 120,
            completion_tokens_details: { reasoning_tokens: 7 },
          },
        }),
      );
      response.end("data: [DONE]\n\n");
    },
    async (baseUrl) => {
      const deltas = [];
      const result = await streamChatCompletion(
        makeConfig(`${baseUrl}/v1`),
        [
          { role: "system", content: "sys" },
          { role: "user", content: "hi" },
        ],
        [TOOL_DEFINITIONS[0]],
        new AbortController().signal,
        (delta) => {
          deltas.push(delta);
        },
      );
      assert.equal(result.content, "Hello");
      assert.equal(result.finishReason, "tool_calls");
      assert.deepEqual(result.toolCalls, [
        { id: "call_1", name: "read_file", arguments: '{"path":"a.txt"}' },
      ]);
      assert.deepEqual(result.usage, {
        promptTokens: 100,
        completionTokens: 20,
        totalTokens: 120,
        reasoningTokens: 7,
      });
      assert.deepEqual(
        deltas.filter((delta) => delta.type === "text").map((delta) => delta.text),
        ["Hel", "lo"],
      );
      assert.deepEqual(
        deltas.filter((delta) => delta.type === "thought").map((delta) => delta.text),
        ["think "],
      );
    },
  );
});

test("chat streams append repeated and overlapping tool-name fragments", async () => {
  await withServer(
    async (request, response) => {
      await readRequestBody(request);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      for (const [index, name] of [[0, "shel"], [1, "t"], [0, "l"], [1, "t"]]) {
        response.write(sseChunk({ choices: [{ delta: { tool_calls: [{ index, id: `call_${index}`, function: { name } }] } }] }));
      }
      response.write(sseChunk({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }));
      response.end("data: [DONE]\n\n");
    },
    async (baseUrl) => {
      const result = await streamChatCompletion(makeConfig(`${baseUrl}/v1`), [{ role: "user", content: "hi" }], [], new AbortController().signal, () => {});
      assert.deepEqual(result.toolCalls.map((call) => call.name), ["shell", "tt"]);
    },
  );
});

test("chat requests omit tool fields when no tools are available", async () => {
  const bodies = [];
  await withServer(
    async (request, response) => {
      const body = await readRequestBody(request);
      bodies.push(body);
      if (Array.isArray(body.tools) && body.tools.length === 0) {
        response.writeHead(400, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: { message: "empty tools rejected" } }));
        return;
      }
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }));
    },
    async (baseUrl) => {
      const config = makeConfig(`${baseUrl}/v1`);
      const messages = [{ role: "user", content: "hi" }];
      await streamChatCompletion(config, messages, [], new AbortController().signal, () => {});
      await streamChatCompletion(config, messages, [TOOL_DEFINITIONS[0]], new AbortController().signal, () => {});
      assert.equal(Object.hasOwn(bodies[0], "tools"), false);
      assert.equal(Object.hasOwn(bodies[0], "tool_choice"), false);
      assert.equal(bodies[1].tools.length, 1);
      assert.equal(bodies[1].tool_choice, "auto");
    },
  );
});

test("handles plain JSON responses when the server ignores streaming", async () => {
  await withServer(
    async (request, response) => {
      const body = await readRequestBody(request);
      assert.equal(body.messages[1].content, "hi");
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: "done",
                reasoning_content: "because",
                tool_calls: [
                  {
                    id: "call_2",
                    type: "function",
                    function: { name: "list_dir", arguments: "{}" },
                  },
                ],
              },
            },
          ],
          usage: {
            prompt_tokens: 10,
            completion_tokens: 5,
            total_tokens: 15,
          },
        }),
      );
    },
    async (baseUrl) => {
      const deltas = [];
      const result = await streamChatCompletion(
        makeConfig(`${baseUrl}/v1`),
        [
          { role: "system", content: "sys" },
          { role: "user", content: "hi" },
        ],
        [],
        new AbortController().signal,
        (delta) => {
          deltas.push(delta);
        },
      );
      assert.equal(result.content, "done");
      assert.equal(result.finishReason, "tool_calls");
      assert.deepEqual(result.toolCalls, [{ id: "call_2", name: "list_dir", arguments: "{}" }]);
      assert.deepEqual(result.usage, {
        promptTokens: 10,
        completionTokens: 5,
        totalTokens: 15,
      });
      assert.deepEqual(deltas, [
        { type: "thought", text: "because" },
        { type: "text", text: "done" },
      ]);
    },
  );
});

test("reports HTTP errors with status and response detail", async () => {
  await withServer(
    async (request, response) => {
      await readRequestBody(request);
      response.writeHead(401, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { message: "bad key" } }));
    },
    async (baseUrl) => {
      await assert.rejects(
        streamChatCompletion(
          makeConfig(`${baseUrl}/v1`),
          [{ role: "user", content: "hi" }],
          [],
          new AbortController().signal,
          () => {},
        ),
        (error) => {
          assert.ok(error instanceof LlmError);
          assert.match(error.message, /HTTP 401/);
          assert.match(error.message, /bad key/);
          return true;
        },
      );
    },
  );
});

test("aborts on caller cancellation and request timeouts", async () => {
  await withServer(
    async (request, response) => {
      await readRequestBody(request);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(
        sseChunk({
          choices: [{ index: 0, delta: { content: "partial" } }],
        }),
      );
    },
    async (baseUrl) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 100);
      await assert.rejects(
        streamChatCompletion(
          makeConfig(`${baseUrl}/v1`),
          [{ role: "user", content: "hi" }],
          [],
          controller.signal,
          () => {},
        ),
        (error) => error?.name === "AbortError",
      );
    },
  );

  await withServer(
    async (request, response) => {
      await readRequestBody(request);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      // Deliberately never finish the stream.
    },
    async (baseUrl) => {
      const started = Date.now();
      await assert.rejects(
        streamChatCompletion(
          makeConfig(`${baseUrl}/v1`, { requestTimeoutMs: 1000 }),
          [{ role: "user", content: "hi" }],
          [],
          new AbortController().signal,
          () => {},
        ),
        (error) => {
          assert.ok(error instanceof LlmError);
          assert.match(error.message, /timed out after 1000 ms/);
          return true;
        },
      );
      assert.ok(Date.now() - started < 4000);
    },
  );
});
