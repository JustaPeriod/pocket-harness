import test from "node:test";
import assert from "node:assert/strict";
import * as http from "node:http";

import { LlmError, streamChatCompletion } from "../dist/llm.js";
import { TOOL_DEFINITIONS } from "../dist/tools.js";

function makeConfig(baseUrl, overrides = {}) {
  return {
    baseUrl,
    apiKey: "sk-test",
    model: "fake-model",
    apiStyle: "chat",
    requestRetries: 0,
    requestRetryDelayMs: 1,
    reasoningEffort: "high",
    compactionModel: [],
    compactionModels: {},
    modelRoles: {},
    compactionEffort: "inherit",
    modelEfforts: {},
    contextWindow: undefined,
    autoCompact: true,
    compactBuffer: undefined,
    keepRecentTokens: undefined,
    summaryMaxTokens: undefined,
    maxSteps: 8,
    maxTokens: undefined,
    temperature: undefined,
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
  const url = `http://127.0.0.1:${server.address().port}`;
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

function sse(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function finish(response) {
  response.write(
    sse({
      choices: [],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
    }),
  );
  response.end("data: [DONE]\n\n");
}

test("responses completion emits final-only or missing text without duplicating deltas", async () => {
  let count = 0;
  await withServer(
    async (request, response) => {
      await readRequestBody(request);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      if (count === 1) response.write(sse({ type: "response.output_text.delta", delta: "Final " }));
      if (count === 2) response.write(sse({ type: "response.output_text.delta", delta: "Final answer" }));
      const type = count === 1 ? "response.incomplete" : "response.completed";
      count++;
      response.end(sse({ type, response: { status: type === "response.incomplete" ? "incomplete" : "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Final answer" }] }] } }));
    },
    async (baseUrl) => {
      for (let index = 0; index < 3; index++) {
        const deltas = [];
        const result = await streamChatCompletion(makeConfig(`${baseUrl}/v1`, { apiStyle: "responses" }), [{ role: "user", content: "hi" }], [], new AbortController().signal, (delta) => deltas.push(delta));
        assert.equal(result.content, "Final answer");
        assert.equal(deltas.map((delta) => delta.text).join(""), "Final answer");
      }
    },
  );
});

test("chat requests map prompt image parts to image_url and retry transient failures", async () => {
  const requests = [];
  let failures = 1;
  await withServer(
    async (request, response) => {
      const body = await readRequestBody(request);
      requests.push(body);
      if (failures > 0) {
        failures -= 1;
        response.writeHead(503, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: { message: "try again" } }));
        return;
      }
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(sse({ choices: [{ index: 0, delta: { content: "seen" } }] }));
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
      finish(response);
    },
    async (baseUrl) => {
      const result = await streamChatCompletion(
        makeConfig(`${baseUrl}/v1`, { requestRetries: 2 }),
        [
          { role: "system", content: "sys" },
          {
            role: "user",
            content: [
              { type: "text", text: "look" },
              { type: "image", mimeType: "image/png", data: "AAAA" },
            ],
          },
        ],
        [TOOL_DEFINITIONS[0]],
        new AbortController().signal,
        () => {},
      );
      assert.equal(result.content, "seen");
      assert.equal(requests.length, 2);
      const user = requests[1].messages[1];
      assert.deepEqual(user.content, [
        { type: "text", text: "look" },
        {
          type: "image_url",
          image_url: { url: "data:image/png;base64,AAAA" },
        },
      ]);
    },
  );
});

test("non transient chat errors and partial stream failures are not retried", async () => {
  let calls = 0;
  await withServer(
    async (request, response) => {
      calls += 1;
      await readRequestBody(request);
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { message: "bad request" } }));
    },
    async (baseUrl) => {
      await assert.rejects(
        streamChatCompletion(
          makeConfig(`${baseUrl}/v1`, { requestRetries: 3 }),
          [{ role: "user", content: "hi" }],
          [],
          new AbortController().signal,
          () => {},
        ),
        (error) => error instanceof LlmError && error.status === 400,
      );
      assert.equal(calls, 1);
    },
  );

  calls = 0;
  await withServer(
    async (request, response) => {
      calls += 1;
      await readRequestBody(request);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(sse({ choices: [{ index: 0, delta: { content: "partial" } }] }));
      setTimeout(() => response.destroy(new Error("connection reset")), 10);
    },
    async (baseUrl) => {
      await assert.rejects(
        streamChatCompletion(
          makeConfig(`${baseUrl}/v1`, { requestRetries: 3 }),
          [{ role: "user", content: "hi" }],
          [],
          new AbortController().signal,
          () => {},
        ),
        (error) => error instanceof LlmError,
      );
      assert.equal(calls, 1);
    },
  );
});

test("responses API maps input, images, tools, reasoning, streams output, and handles tool calls", async () => {
  const bodies = [];
  await withServer(
    async (request, response) => {
      assert.equal(request.url, "/v1/responses");
      const body = await readRequestBody(request);
      bodies.push(body);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      if (bodies.length === 1) {
        response.write(
          sse({
            type: "response.reasoning_summary_text.delta",
            delta: "checking",
          }),
        );
        response.write(
          sse({
            type: "response.output_item.added",
            output_index: 0,
            item: {
              type: "function_call",
              id: "fc_1",
              call_id: "call_abc",
              name: "read_file",
              arguments: "",
            },
          }),
        );
        response.write(
          sse({
            type: "response.function_call_arguments.delta",
            item_id: "fc_1",
            output_index: 0,
            delta: '{"path":"a',
          }),
        );
        response.write(
          sse({
            type: "response.function_call_arguments.delta",
            item_id: "fc_1",
            output_index: 0,
            delta: 'b.txt"}',
          }),
        );
        response.write(
          sse({
            type: "response.output_item.done",
            output_index: 0,
            item: {
              type: "function_call",
              id: "fc_1",
              call_id: "call_abc",
              name: "read_file",
              arguments: '{"path":"ab.txt"}',
            },
          }),
        );
        response.write(
          sse({
            type: "response.completed",
            response: {
              status: "completed",
              output: [
                {
                  type: "function_call",
                  id: "fc_1",
                  call_id: "call_abc",
                  name: "read_file",
                  arguments: '{"path":"ab.txt"}',
                },
              ],
              usage: { input_tokens: 100, output_tokens: 5, total_tokens: 105 },
            },
          }),
        );
        response.write("data: [DONE]\n\n");
        response.end();
        return;
      }
      response.write(sse({ type: "response.output_text.delta", delta: "Final " }));
      response.write(sse({ type: "response.output_text.delta", delta: "answer" }));
      response.write(
        sse({
          type: "response.reasoning_summary_text.delta",
          delta: "thought",
        }),
      );
      response.write(
        sse({
          type: "response.output_item.added",
          output_index: 0,
          item: {
            type: "function_call",
            id: "fc_2",
            call_id: "call_second",
            name: "shell",
            arguments: "",
          },
        }),
      );
      response.write(
        sse({
          type: "response.function_call_arguments.delta",
          item_id: "fc_2",
          output_index: 0,
          delta: '{"command":"echo hi"}',
        }),
      );
      response.write(
        sse({
          type: "response.completed",
          response: {
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "Final answer" }],
              },
              {
                type: "function_call",
                id: "fc_2",
                call_id: "call_second",
                name: "shell",
                arguments: '{"command":"echo hi"}',
              },
            ],
          },
        }),
      );
      response.write("data: [DONE]\n\n");
      response.end();
    },
    async (baseUrl) => {
      const deltas = [];
      const first = await streamChatCompletion(
        makeConfig(`${baseUrl}/v1`, { apiStyle: "responses", maxTokens: 321 }),
        [
          { role: "system", content: "system instructions" },
          {
            role: "user",
            content: [
              { type: "text", text: "inspect" },
              { type: "image", mimeType: "image/jpeg", data: "BBBB" },
            ],
          },
        ],
        [TOOL_DEFINITIONS[0]],
        new AbortController().signal,
        (delta) => deltas.push(delta),
      );
      assert.equal(first.content, "");
      assert.equal(first.finishReason, "tool_calls");
      assert.deepEqual(first.toolCalls, [
        { id: "call_abc", name: "read_file", arguments: '{"path":"ab.txt"}' },
      ]);
      assert.equal(first.usage.totalTokens, 105);
      assert.deepEqual(deltas, [{ type: "thought", text: "checking" }]);

      const body = bodies[0];
      assert.equal(body.model, "fake-model");
      assert.equal(body.instructions, "system instructions");
      assert.equal(body.max_output_tokens, 321);
      assert.equal(body.store, true);
      assert.deepEqual(body.reasoning, { effort: "high", summary: "auto" });
      assert.equal(body.tools.length, 1);
      assert.equal(body.tools[0].type, "function");
      assert.equal(body.tools[0].name, "read_file");
      assert.equal(body.tools[0].strict, false);
      assert.deepEqual(body.input[0], {
        role: "user",
        content: [
          { type: "input_text", text: "inspect" },
          { type: "input_image", image_url: "data:image/jpeg;base64,BBBB" },
        ],
      });

      deltas.length = 0;
      const second = await streamChatCompletion(
        makeConfig(`${baseUrl}/v1`, { apiStyle: "responses" }),
        [
          { role: "system", content: "system instructions" },
          { role: "user", content: "go" },
          {
            role: "assistant",
            content: "calling",
            tool_calls: [
              {
                id: "call_abc",
                type: "function",
                function: { name: "read_file", arguments: '{"path":"ab.txt"}' },
              },
            ],
          },
          { role: "tool", tool_call_id: "call_abc", content: "file text" },
        ],
        [TOOL_DEFINITIONS[0]],
        new AbortController().signal,
        (delta) => deltas.push(delta),
      );
      assert.equal(second.content, "Final answer");
      assert.deepEqual(second.toolCalls, [
        { id: "call_second", name: "shell", arguments: '{"command":"echo hi"}' },
      ]);
      assert.deepEqual(
        deltas.filter((delta) => delta.type === "text").map((delta) => delta.text),
        ["Final ", "answer"],
      );
      assert.deepEqual(
        deltas.filter((delta) => delta.type === "thought").map((delta) => delta.text),
        ["thought"],
      );
      assert.deepEqual(bodies[1].input, [
        { role: "user", content: "go" },
        { role: "assistant", content: "calling" },
        {
          type: "function_call",
          call_id: "call_abc",
          name: "read_file",
          arguments: '{"path":"ab.txt"}',
        },
        { type: "function_call_output", call_id: "call_abc", output: "file text" },
      ]);
    },
  );
});

test("responses API supports non streaming JSON responses and max output completion", async () => {
  await withServer(
    async (request, response) => {
      await readRequestBody(request);
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          id: "resp_1",
          object: "response",
          status: "incomplete",
          incomplete_details: { reason: "max_output_tokens" },
          output: [
            {
              type: "reasoning",
              summary: [{ type: "summary_text", text: "plan" }],
            },
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "partial answer" }],
            },
          ],
        }),
      );
    },
    async (baseUrl) => {
      const deltas = [];
      const result = await streamChatCompletion(
        makeConfig(`${baseUrl}/v1`, { apiStyle: "responses" }),
        [
          { role: "system", content: "sys" },
          { role: "user", content: "hi" },
        ],
        [],
        new AbortController().signal,
        (delta) => deltas.push(delta),
      );
      assert.equal(result.content, "partial answer");
      assert.equal(result.finishReason, "length");
      assert.equal(result.toolCalls.length, 0);
      assert.deepEqual(deltas, [
        { type: "thought", text: "plan" },
        { type: "text", text: "partial answer" },
      ]);
    },
  );
});

test("responses refusals set the finish reason even when partial text was emitted", async () => {
  let count = 0;
  await withServer(
    async (request, response) => {
      await readRequestBody(request);
      if (count++ === 0) {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "partial" }, { type: "refusal", refusal: "cannot complete" }] }] }));
      } else {
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        response.write(sse({ type: "response.output_text.delta", delta: "partial" }));
        response.write(sse({ type: "response.refusal.delta", delta: "cannot complete" }));
        response.end(sse({ type: "response.completed" }));
      }
    },
    async (baseUrl) => {
      for (let index = 0; index < 2; index++) {
        const result = await streamChatCompletion(makeConfig(`${baseUrl}/v1`, { apiStyle: "responses" }), [{ role: "user", content: "hi" }], [], new AbortController().signal, () => {});
        assert.equal(result.content, "partial");
        assert.equal(result.finishReason, "content_filter");
      }
    },
  );
});
