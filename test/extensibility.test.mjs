import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import { HarnessCore } from "../dist/agent.js";
import {
  discoverCommands,
  discoverSkills,
  expandCustomCommand,
} from "../dist/extensibility.js";
import { buildSystemPrompt } from "../dist/prompt.js";
import { SessionStore } from "../dist/sessionStore.js";
import { executeTool } from "../dist/tools.js";
import { Workspace } from "../dist/workspace.js";

function tempDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `pocket-harness-${name}-`));
}

function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

function writeFile(root, relative, content) {
  const filePath = path.join(root, relative);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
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
    autoCompact: false,
    precomputeCompaction: false,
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

function sse(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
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
    if (body.messages[index].role === "user") return messageText(body.messages[index]);
  }
  return "";
}

function lastToolResult(body) {
  for (let index = body.messages.length - 1; index >= 0; index--) {
    const message = body.messages[index];
    if (message.role === "user") return undefined;
    if (message.role === "tool") return typeof message.content === "string" ? message.content : messageText(message);
  }
  return undefined;
}

async function startScriptedModel(handler) {
  const sockets = new Set();
  const calls = [];
  const server = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk.toString();
    const parsed = JSON.parse(body);
    calls.push(parsed);
    const spec = (await handler(parsed)) ?? { content: "ok" };
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    if (Array.isArray(spec.toolCalls) && spec.toolCalls.length > 0) {
      response.write(
        sse({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: spec.toolCalls.map((call, index) => ({
                  index,
                  id: call.id,
                  type: "function",
                  function: { name: call.name, arguments: call.arguments },
                })),
              },
            },
          ],
        }),
      );
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }));
    } else {
      response.write(sse({ choices: [{ index: 0, delta: { content: spec.content ?? "" } }] }));
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
    }
    response.write(
      sse({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 } }),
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

function makeHost(events, options = {}) {
  return {
    async emit(event) {
      events.push(event);
    },
    async requestPermission() {
      return options.permission ?? "allow";
    },
    async elicit() {
      return { action: "decline" };
    },
    debug() {},
  };
}

test("nested AGENTS files, skills, and the skill tool work", async () => {
  const root = tempDir("extensions-files");
  try {
    writeFile(root, "AGENTS.md", "Root instructions rule.");
    writeFile(root, "src/AGENTS.md", "Nested source instructions rule.");
    writeFile(root, "node_modules/AGENTS.md", "Ignored package instructions.");
    writeFile(
      root,
      ".pocket-harness/skills/demo/SKILL.md",
      "---\nname: demo\ndescription: Demo skill instructions\n---\n# Demo\nUse the demo procedure.\n",
    );
    writeFile(root, ".pocket-harness/memory.md", "Should not be injected.");
    writeFile(
      root,
      ".pocket-harness/commands/greet.md",
      "---\ndescription: Greet a person\n---\nSay hello to $1 with $ARGUMENTS.\n",
    );

    const workspace = new Workspace(root);
    const prompt = buildSystemPrompt(workspace);
    assert.match(prompt, /Root instructions rule\./);
    assert.match(prompt, /### src\/AGENTS\.md/);
    assert.match(prompt, /Nested source instructions rule\./);
    assert.doesNotMatch(prompt, /Ignored package instructions/);
    assert.match(prompt, /- demo: Demo skill instructions/);
    assert.doesNotMatch(prompt, /Should not be injected\./);

    const skills = discoverSkills([root]);
    assert.equal(skills.length, 1);
    assert.equal(skills[0].id, "demo");
    const commands = discoverCommands([root]);
    assert.equal(commands.length, 1);
    assert.equal(commands[0].name, "greet");
    assert.equal(
      expandCustomCommand(commands[0], "Ada now"),
      "Say hello to Ada with Ada now.",
    );

    const context = {
      workspace,
      config: makeConfig("http://127.0.0.1:9/v1", root),
      signal: new AbortController().signal,
    };
    const skillResult = await executeTool("skill", { id: "demo" }, context);
    assert.equal(skillResult.isError, false);
    assert.match(skillResult.output, /Use the demo procedure\./);
    const missingSkill = await executeTool("skill", { id: "missing" }, context);
    assert.equal(missingSkill.isError, true);
    assert.match(missingSkill.output, /Unknown skill/);
    const removedMemoryTool = await executeTool("memory_read", {}, context);
    assert.equal(removedMemoryTool.isError, true);
    assert.match(removedMemoryTool.output, /Unknown tool/);
  } finally {
    removeDir(root);
  }
});

test("custom commands, hooks, plugins, and todo updates run through the agent loop", async () => {
  const workspace = tempDir("extensions-agent");
  const dataDir = tempDir("extensions-agent-data");
  writeFile(workspace, "AGENTS.md", "Workspace rules.");
  writeFile(
    workspace,
    ".pocket-harness/commands/greet.md",
    "---\ndescription: Greet a person\n---\nSay hello to $1 with $ARGUMENTS.\n",
  );
  writeFile(
    workspace,
    ".pocket-harness/skills/demo/SKILL.md",
    "---\nname: demo\ndescription: Demo skill instructions\n---\nUse the demo procedure.\n",
  );
  writeFile(
    workspace,
    "hook-before.mjs",
    [
      'import fs from "node:fs";',
      'const input = JSON.parse(fs.readFileSync(0, "utf8"));',
      'if (input.tool_name === "write_file") {',
      '  console.log(JSON.stringify({ decision: "deny", reason: "blocked by test hook" }));',
      "}",
    ].join("\n"),
  );
  writeFile(
    workspace,
    "hook-after.mjs",
    [
      'import fs from "node:fs";',
      'JSON.parse(fs.readFileSync(0, "utf8"));',
      'console.log(JSON.stringify({ output: "after hook note" }));',
    ].join("\n"),
  );
  writeFile(
    workspace,
    "hook-prompt.mjs",
    [
      'import fs from "node:fs";',
      'JSON.parse(fs.readFileSync(0, "utf8"));',
      'console.log("prompt context note");',
    ].join("\n"),
  );
  writeFile(
    workspace,
    ".pocket-harness/hooks.json",
    JSON.stringify([
      { event: "beforeTool", matcher: "write_file", command: "node hook-before.mjs" },
      { event: "afterTool", matcher: "skill", command: "node hook-after.mjs" },
      { event: "userPromptSubmit", command: "node hook-prompt.mjs" },
    ]),
  );
  writeFile(
    workspace,
    ".pocket-harness/plugins/example.mjs",
    [
      "export default {",
      '  name: "example-plugin",',
      "  tools: [{",
      '    name: "plugin_echo",',
      '    title: "Plugin echo",',
      '    description: "Echo text through a plugin tool.",',
      '    parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },',
      '    kind: "read",',
      "    execute(args) { return { output: `plugin:${args.text}` }; },",
      "  }],",
      "  hooks: [{",
      '    event: "beforeTool",',
      '    matcher: "plugin_echo",',
      '    run(payload) { if (payload.tool_input?.text === "blocked") return { decision: "deny", reason: "plugin blocked" }; },',
      "  }],",
      "};",
    ].join("\n"),
  );

  const handler = async (body) => {
    const user = lastUserText(body);
    const toolResult = lastToolResult(body);
    if (user.includes("Say hello to Ada")) {
      return toolResult === undefined ? { content: "Command seen." } : { content: "done" };
    }
    if (user === "Use skill" || user.startsWith("Use skill")) {
      if (toolResult === undefined) {
        return {
          toolCalls: [{ id: "call_skill", name: "skill", arguments: JSON.stringify({ id: "demo" }) }],
        };
      }
      return { content: "Skill applied." };
    }
    if (user.startsWith("Try write")) {
      if (toolResult === undefined) {
        return {
          toolCalls: [
            {
              id: "call_write",
              name: "write_file",
              arguments: JSON.stringify({ path: "blocked.txt", content: "no" }),
            },
          ],
        };
      }
      return { content: "Write blocked." };
    }
    if (user.startsWith("Use plugin")) {
      if (toolResult === undefined) {
        return {
          toolCalls: [
            {
              id: "call_plugin",
              name: "plugin_echo",
              arguments: JSON.stringify({ text: "hello" }),
            },
          ],
        };
      }
      return { content: "Plugin done." };
    }
    if (user.startsWith("Use blocked plugin")) {
      if (toolResult === undefined) {
        return {
          toolCalls: [
            {
              id: "call_plugin_blocked",
              name: "plugin_echo",
              arguments: JSON.stringify({ text: "blocked" }),
            },
          ],
        };
      }
      return { content: "Plugin blocked." };
    }
    if (user.startsWith("Set todos")) {
      if (toolResult === undefined) {
        return {
          toolCalls: [
            {
              id: "call_todos",
              name: "update_todos",
              arguments: JSON.stringify({
                todos: [
                  { content: "Task A", status: "in_progress" },
                  { content: "Task B", status: "pending", priority: "high" },
                ],
              }),
            },
          ],
        };
      }
      return { content: "Todos set." };
    }
    return { content: "ok" };
  };
  const model = await startScriptedModel(handler);
  try {
    const config = makeConfig(model.baseUrl, dataDir);
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const core = new HarnessCore(config, store);
    const session = core.newSession(workspace);
    const events = [];
    const host = makeHost(events);
    const signal = new AbortController().signal;

    assert.equal(await core.prompt(session, { text: "/greet Ada now" }, host, signal), "end_turn");
    const commandCall = model.calls.find((call) => lastUserText(call).includes("Say hello to Ada"));
    assert.ok(commandCall);
    assert.match(lastUserText(commandCall), /prompt context note/);

    assert.equal(await core.prompt(session, { text: "Use skill" }, host, signal), "end_turn");
    const toolMessage = session.messages
      .filter((message) => message.role === "tool")
      .at(-1);
    assert.match(toolMessage.content, /Use the demo procedure\./);
    assert.match(toolMessage.content, /after hook note/);

    assert.equal(await core.prompt(session, { text: "Try write" }, host, signal), "end_turn");
    assert.equal(fs.existsSync(path.join(workspace, "blocked.txt")), false);
    const blockedWrite = session.messages
      .filter((message) => message.role === "tool")
      .at(-1);
    assert.match(blockedWrite.content, /blocked by test hook/);

    assert.equal(await core.prompt(session, { text: "Use plugin" }, host, signal), "end_turn");
    const pluginMessage = session.messages
      .filter((message) => message.role === "tool")
      .at(-1);
    assert.match(pluginMessage.content, /plugin:hello/);
    const pluginCall = model.calls.find(
      (call) => lastUserText(call).startsWith("Use plugin") && Array.isArray(call.tools),
    );
    assert.ok(pluginCall.tools.some((tool) => tool.function.name === "plugin_echo"));

    assert.equal(
      await core.prompt(session, { text: "Use blocked plugin" }, host, signal),
      "end_turn",
    );
    const blockedPlugin = session.messages
      .filter((message) => message.role === "tool")
      .at(-1);
    assert.match(blockedPlugin.content, /plugin blocked/);

    assert.equal(await core.prompt(session, { text: "Set todos" }, host, signal), "end_turn");
    assert.deepEqual(session.todos, [
      { content: "Task A", status: "in_progress", priority: "medium" },
      { content: "Task B", status: "pending", priority: "high" },
    ]);
    const planEvent = events.find((event) => event.type === "plan_update");
    assert.ok(planEvent);
    assert.equal(planEvent.todos.length, 2);
    const reloaded = new SessionStore(dataDir, { snapshotFsync: false }).load(session.id);
    assert.equal(reloaded.todos.length, 2);
  } finally {
    await model.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("native subagents, conversation undo and redo, and session-tree branching work", async () => {
  const workspace = tempDir("extensions-tree");
  const dataDir = tempDir("extensions-tree-data");
  const handler = async (body) => {
    const user = lastUserText(body);
    const toolResult = lastToolResult(body);
    if (user === "Delegate") {
      if (toolResult === undefined) {
        return {
          toolCalls: [
            {
              id: "call_subagent",
              name: "subagent",
              arguments: JSON.stringify({
                description: "Child task",
                prompt: "Do child work",
                agent: "explore",
              }),
            },
          ],
        };
      }
      return { content: toolResult.includes("Child result.") ? "Parent saw child." : "Missing child." };
    }
    if (user === "Do child work") return { content: "Child result." };
    if (user === "First") return { content: "First reply." };
    if (user === "Second") return { content: "Second reply." };
    return { content: "ok" };
  };
  const model = await startScriptedModel(handler);
  try {
    const config = makeConfig(model.baseUrl, dataDir);
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const core = new HarnessCore(config, store);
    const session = core.newSession(workspace);
    const events = [];
    const host = makeHost(events);
    const signal = new AbortController().signal;

    assert.equal(await core.prompt(session, { text: "Delegate" }, host, signal), "end_turn");
    const parentToolMessage = session.messages
      .filter((message) => message.role === "tool")
      .at(-1);
    assert.match(parentToolMessage.content, /Subagent .* finished:/);
    assert.match(parentToolMessage.content, /Child result\./);
    const childCall = model.calls.find((call) => lastUserText(call) === "Do child work");
    assert.ok(childCall);
    const childTools = childCall.tools.map((tool) => tool.function.name);
    assert.equal(childTools.includes("subagent"), false);
    assert.equal(childTools.includes("write_file"), false);
    assert.equal(childTools.includes("edit_file"), false);
    assert.equal(childTools.includes("shell"), false);
    const sessions = new SessionStore(dataDir, { snapshotFsync: false }).list();
    const childSession = sessions.find((entry) => entry.title === "Child task");
    assert.ok(childSession);
    assert.equal(childSession.transcript.at(-1).text, "Child result.");

    const undoSession = core.newSession(workspace);
    assert.equal(await core.prompt(undoSession, { text: "First" }, host, signal), "end_turn");
    assert.equal(await core.prompt(undoSession, { text: "Second" }, host, signal), "end_turn");
    assert.equal(undoSession.transcript.length, 4);
    const eventBeforeUndo = events.length;
    assert.equal(await core.prompt(undoSession, { text: "/undo" }, host, signal), "end_turn");
    assert.equal(undoSession.transcript.length, 2);
    assert.equal(undoSession.transcript[0].text, "First");
    assert.equal(
      events.slice(eventBeforeUndo).some(
        (event) => event.type === "message_delta" && event.text === "Undid the previous turn.",
      ),
      true,
    );
    assert.equal(await core.prompt(undoSession, { text: "/redo" }, host, signal), "end_turn");
    assert.equal(undoSession.transcript.length, 4);
    assert.equal(undoSession.transcript[2].text, "Second");
    assert.equal(
      events.some(
        (event) => event.type === "message_delta" && event.text === "Redid the undone turn.",
      ),
      true,
    );

    const branch = core.branchSession(undoSession, "Named Branch");
    assert.notEqual(branch.id, undoSession.id);
    assert.equal(branch.parentSessionId, undoSession.id);
    assert.equal(branch.title, "Named Branch");
    assert.equal(undoSession.childSessionIds.includes(branch.id), true);
    assert.equal(branch.transcript.length, undoSession.transcript.length);
    const persistedParent = new SessionStore(dataDir, { snapshotFsync: false }).load(undoSession.id);
    assert.ok(persistedParent.childSessionIds.includes(branch.id));
    const persistedBranch = new SessionStore(dataDir, { snapshotFsync: false }).load(branch.id);
    assert.equal(persistedBranch.parentSessionId, undoSession.id);
    assert.equal(persistedBranch.title, "Named Branch");

    const eventBeforeBranch = events.length;
    assert.equal(await core.prompt(undoSession, { text: "/branch Other" }, host, signal), "end_turn");
    const branchNotice = events
      .slice(eventBeforeBranch)
      .find((event) => event.type === "message_delta" && event.text.startsWith("Created branch session"));
    assert.ok(branchNotice);
    assert.equal(undoSession.childSessionIds.length, 2);
  } finally {
    await model.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});
