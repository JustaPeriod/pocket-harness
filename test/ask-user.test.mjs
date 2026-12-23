import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import { HarnessCore } from "../dist/agent.js";
import { CliHost } from "../dist/cliHost.js";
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

async function startFakeModel(toolArgs = { question: "Which branch?" }) {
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
                      arguments: JSON.stringify(toolArgs),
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
    const session = await core.newSession(workspace);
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

async function runAskUserScenario(toolArgs, elicitResponse) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-ask-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-ask-data-"));
  const model = await startFakeModel(toolArgs);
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
    const session = await core.newSession(workspace);
    const elicitRequests = [];
    const host = {
      async emit() {},
      async requestPermission() {
        return "allow";
      },
      async elicit(request) {
        elicitRequests.push(request);
        return elicitResponse;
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
    const followUp = model.calls.at(-1);
    const toolMessage = followUp.messages.filter((message) => message.role === "tool").at(-1);
    return { request: elicitRequests[0], toolOutput: toolMessage.content };
  } finally {
    await model.close();
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

test("ask_user with choices always includes an optional custom-answer companion and accepts custom text", async () => {
  const { request, toolOutput } = await runAskUserScenario(
    { question: "Pick a framework", choices: ["Option 1", "Option 2"] },
    { action: "accept", content: { answer_other: "Custom framework" } },
  );
  assert.equal(request.mode, "form");
  assert.equal(request.message, "Pick a framework");
  assert.equal("required" in request.requestedSchema, false);
  assert.deepEqual(request.requestedSchema.properties.answer, {
    type: "string",
    title: "Answer",
    oneOf: [
      { const: "Option 1", title: "Option 1" },
      { const: "Option 2", title: "Option 2" },
    ],
  });
  assert.equal(request.requestedSchema.properties.answer_other.type, "string");
  assert.equal(toolOutput, "User answered: Custom framework");
});

test("ask_user handles combined, whitespace, and empty answers on choice questions", async () => {
  const override = await runAskUserScenario(
    { question: "Deploy target?", choices: ["staging", "prod"] },
    { action: "accept", content: { answer: "staging", answer_other: "canary" } },
  );
  assert.equal(override.toolOutput, "User answered: canary");

  const blankOther = await runAskUserScenario(
    { question: "Deploy target?", choices: ["staging", "prod"] },
    { action: "accept", content: { answer: "prod", answer_other: "   " } },
  );
  assert.equal(blankOther.toolOutput, "User answered: prod");

  const emptyAccept = await runAskUserScenario(
    { question: "Deploy target?", choices: ["staging", "prod"] },
    { action: "accept", content: {} },
  );
  assert.equal(
    emptyAccept.toolOutput,
    "The user accepted the question but did not provide an answer.",
  );

  const freeText = await runAskUserScenario(
    { question: "Enter a note" },
    { action: "accept", content: { answer: "hello", answer_other: "ignored" } },
  );
  assert.deepEqual(freeText.request.requestedSchema.required, ["answer"]);
  assert.equal("answer_other" in freeText.request.requestedSchema.properties, false);
  assert.equal(freeText.toolOutput, "User answered: hello");
});

test("CliHost folds optional choice and answer_other into one prompt that accepts custom text", async () => {
  const schema = {
    type: "object",
    properties: {
      answer: {
        type: "string",
        title: "Answer",
        oneOf: [
          { const: "Option 1", title: "Option 1" },
          { const: "Option 2", title: "Option 2" },
        ],
      },
      answer_other: {
        type: "string",
        title: "Other",
        description: "Type a custom answer.",
      },
    },
  };

  function makePromptingHost(reply) {
    const host = new CliHost({ debug: false });
    host.isTty = true;
    host.rl = {};
    const prompts = [];
    host.askLine = async (label) => {
      prompts.push(label);
      return reply;
    };
    return { host, prompts };
  }

  const custom = makePromptingHost("My custom answer");
  const customResult = await custom.host.elicit(
    { mode: "form", message: "Question", requestedSchema: schema },
    new AbortController().signal,
  );
  assert.equal(custom.prompts.length, 1);
  assert.deepEqual(customResult, {
    action: "accept",
    content: { answer_other: "My custom answer" },
  });

  const numbered = makePromptingHost("2");
  const numberedResult = await numbered.host.elicit(
    { mode: "form", message: "Question", requestedSchema: schema },
    new AbortController().signal,
  );
  assert.equal(numbered.prompts.length, 1);
  assert.deepEqual(numberedResult, {
    action: "accept",
    content: { answer: "Option 2" },
  });

  const cancelled = makePromptingHost("   ");
  const cancelledResult = await cancelled.host.elicit(
    { mode: "form", message: "Question", requestedSchema: schema },
    new AbortController().signal,
  );
  assert.deepEqual(cancelledResult, { action: "cancel" });

  // A choice list containing an "Other (please specify)" option finishes in one prompt for regular choices,
  // and asks one optional follow-up for details when the "Other" choice itself is selected.
  const withOtherChoiceSchema = {
    type: "object",
    properties: {
      reason: {
        type: "string",
        title: "Reason",
        oneOf: [
          { const: "Bug", title: "Bug" },
          { const: "other", title: "Other (please specify)" },
        ],
      },
      reason_other: {
        type: "string",
        title: "Other details",
      },
    },
  };

  function makeSequenceHost(replies) {
    const host = new CliHost({ debug: false });
    host.isTty = true;
    host.rl = {};
    const prompts = [];
    const queue = [...replies];
    host.askLine = async (label) => {
      prompts.push(label);
      return queue.shift() ?? "";
    };
    return { host, prompts };
  }

  const regularChoice = makeSequenceHost(["1"]);
  const regularResult = await regularChoice.host.elicit(
    { mode: "form", message: "Why?", requestedSchema: withOtherChoiceSchema },
    new AbortController().signal,
  );
  assert.equal(regularChoice.prompts.length, 1);
  assert.deepEqual(regularResult, {
    action: "accept",
    content: { reason: "Bug" },
  });

  const otherWithDetail = makeSequenceHost(["2", "Custom MCP reason"]);
  const otherWithDetailResult = await otherWithDetail.host.elicit(
    { mode: "form", message: "Why?", requestedSchema: withOtherChoiceSchema },
    new AbortController().signal,
  );
  assert.equal(otherWithDetail.prompts.length, 2);
  assert.deepEqual(otherWithDetailResult, {
    action: "accept",
    content: { reason: "other", reason_other: "Custom MCP reason" },
  });

  const otherBlankDetail = makeSequenceHost(["2", "   "]);
  const otherBlankDetailResult = await otherBlankDetail.host.elicit(
    { mode: "form", message: "Why?", requestedSchema: withOtherChoiceSchema },
    new AbortController().signal,
  );
  assert.equal(otherBlankDetail.prompts.length, 2);
  assert.deepEqual(otherBlankDetailResult, {
    action: "accept",
    content: { reason: "other" },
  });
});
