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
  loadSkill,
} from "../dist/extensibility.js";
import { buildSystemPrompt } from "../dist/prompt.js";
import { SessionStore } from "../dist/sessionStore.js";
import { executeTool } from "../dist/tools.js";
import { Workspace } from "../dist/workspace.js";

function tempDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `pocket-harness-${name}-`));
}

function removeDir(dir) {
  const target = fs.realpathSync(dir);
  const tempRoot = fs.realpathSync(os.tmpdir());
  if (path.dirname(target) !== tempRoot || !path.basename(target).startsWith("pocket-harness-")) {
    throw new Error(`Refusing to remove unexpected test directory: ${target}`);
  }
  fs.rmSync(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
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
    assert.ok(skills.some((skill) => skill.id === "demo"));
    const commands = discoverCommands([root]);
    assert.equal(commands.length, 1);
    assert.equal(commands[0].name, "greet");
    assert.equal(
      expandCustomCommand(commands[0], "Ada now"),
      "Say hello to Ada with Ada now.",
    );
    assert.equal(
      expandCustomCommand(commands[0], "Ada $1 $&"),
      "Say hello to Ada with Ada $1 $&.",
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

test("skills include personal directories and preserve explicit-invocation metadata", () => {
  const workspace = tempDir("skills-workspace");
  const personalHome = tempDir("skills-home");
  try {
    writeFile(workspace, ".agents/skills/shared/SKILL.md", "---\nname: Shared\n---\nWorkspace copy.\n");
    writeFile(workspace, ".codex/skills/local/SKILL.md", "---\nname: local-test\n---\nLocal copy.\n");
    writeFile(personalHome, ".codex/skills/shared/SKILL.md", "---\nname: shared\n---\nPersonal copy.\n");
    writeFile(
      personalHome,
      ".codex/skills/manual/SKILL.md",
      "---\nname: manual-personal\ndescription: Manual skill\ndisable-model-invocation: \"true\" # user only\n---\nManual instructions.\n",
    );
    writeFile(
      personalHome,
      ".codex/skills/.system/builtin/SKILL.md",
      "---\nname: builtin-test\ndisable-model-invocation: false\n---\nBuilt-in instructions.\n",
    );
    writeFile(personalHome, ".agents/skills/personal/SKILL.md", "---\nname: personal-test\n---\nPersonal instructions.\n");

    const skills = discoverSkills([workspace], personalHome);
    assert.deepEqual(
      skills.map((skill) => skill.id).sort(),
      ["Shared", "builtin-test", "local-test", "manual-personal", "personal-test"].sort(),
    );
    assert.equal(loadSkill([workspace], "SHARED", personalHome).body.trim(), "Workspace copy.");
    assert.equal(loadSkill([workspace], "MANUAL-PERSONAL", personalHome).disableModelInvocation, true);
    assert.equal(loadSkill([workspace], "builtin-test", personalHome).disableModelInvocation, false);
    assert.equal(loadSkill([workspace], "local-test", personalHome).disableModelInvocation, false);
    assert.equal(loadSkill([workspace], "missing", personalHome), undefined);
  } finally {
    removeDir(workspace);
    removeDir(personalHome);
  }
});

test("manual-only skills are labeled and loaded through the skill tool", async () => {
  const workspace = tempDir("skills-agent");
  const dataDir = tempDir("skills-agent-data");
  writeFile(
    workspace,
    ".codex/skills/manual/SKILL.md",
    "---\nname: fixture-manual\ndescription: Manual fixture description\ndisable-model-invocation: true\n---\nManual fixture instructions.\n",
  );
  writeFile(workspace, ".agents/skills/auto/SKILL.md", "---\nname: fixture-auto\ndescription: Automatic fixture\n---\nAutomatic instructions.\n");
  const requests = new Set([
    "Please use my fixture-manual skill for this task",
    "Without changing files, use my fixture-manual skill to review this",
  ]);
  const model = await startScriptedModel((body) =>
    requests.has(lastUserText(body)) && lastToolResult(body) === undefined
      ? { toolCalls: [{ id: "manual-call", name: "skill", arguments: JSON.stringify({ id: "fixture-manual" }) }] }
      : { content: "done" });
  try {
    const config = makeConfig(model.baseUrl, dataDir);
    const ws = new Workspace(workspace);
    const prompt = buildSystemPrompt(ws);
    assert.match(prompt, /^- fixture-auto: Automatic fixture$/m);
    assert.match(prompt, /^- fixture-manual \[manual-only\]$/m);
    assert.match(prompt, /Only load or delegate a skill marked \[manual-only\] when the user explicitly asks/);
    assert.doesNotMatch(prompt, /Manual fixture description|Manual fixture instructions/);
    const override = buildSystemPrompt(ws, { mode: "override", text: "Client instructions" });
    assert.match(override, /^- fixture-manual \[manual-only\]$/m);
    assert.match(override, /Only load or delegate a skill marked \[manual-only\] when the user explicitly asks/);

    const context = { workspace: ws, config, signal: new AbortController().signal };
    const allowed = await executeTool("skill", { id: "fixture-manual" }, context);
    assert.equal(allowed.isError, false);
    assert.match(allowed.output, /Manual fixture instructions/);
    const missing = await executeTool("skill", { id: "missing-skill" }, context);
    assert.equal(missing.isError, true);
    assert.match(missing.output, /Unknown skill/);

    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const session = core.newSession(workspace);
    const host = makeHost([]);
    const signal = new AbortController().signal;
    for (const text of ["Start an unrelated task", "Do not, however, use skill fixture-manual"]) {
      const before = model.calls.length;
      await core.prompt(session, { text }, host, signal);
      assert.equal(lastUserText(model.calls[before]), text);
      assert.equal(model.calls.length, before + 1);
      assert.equal(session.messages.some((message) => message.role === "tool"), false);
    }
    for (const text of requests) {
      const before = model.calls.length;
      await core.prompt(session, { text }, host, signal);
      assert.equal(lastUserText(model.calls[before]), text);
      assert.equal(model.calls.length, before + 2);
      assert.match(lastToolResult(model.calls[before + 1]), /Manual fixture instructions/);
      assert.equal(session.transcript.filter((entry) => entry.role === "user").at(-1).text, text);
    }
  } finally {
    await model.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("a subagent can load a user-requested manual-only skill", async () => {
  const workspace = tempDir("skills-child");
  const dataDir = tempDir("skills-child-data");
  writeFile(
    workspace,
    ".codex/skills/manual/SKILL.md",
    "---\nname: fixture-child-manual\ndisable-model-invocation: true\n---\nChild manual instructions.\n",
  );
  const model = await startScriptedModel((body) => {
    const user = lastUserText(body);
    const result = lastToolResult(body);
    if (user === "Delegate a task using fixture-child-manual") {
      return result === undefined
        ? { toolCalls: [{ id: "child-call", name: "subagent", arguments: JSON.stringify({ description: "Child", prompt: "fixture-child-manual is the skill the user wants followed", agent: "explore" }) }] }
        : { content: "parent done" };
    }
    if (user === "fixture-child-manual is the skill the user wants followed") {
      return result === undefined
        ? { toolCalls: [{ id: "child-skill", name: "skill", arguments: JSON.stringify({ id: "fixture-child-manual" }) }] }
        : { content: "child done" };
    }
    return { content: "done" };
  });
  try {
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const core = new HarnessCore(makeConfig(model.baseUrl, dataDir), store);
    const session = core.newSession(workspace);
    await core.prompt(session, { text: "Delegate a task using fixture-child-manual" }, makeHost([]), new AbortController().signal);
    const child = store.list().find((entry) => entry.title === "Child");
    assert.ok(child);
    const childSession = store.load(child.id);
    assert.equal(childSession.messages.find((message) => message.role === "user").content, "fixture-child-manual is the skill the user wants followed");
    assert.match(childSession.messages.find((message) => message.role === "tool").content, /Child manual instructions/);
    const childRequest = model.calls.find((body) => lastUserText(body) === "fixture-child-manual is the skill the user wants followed");
    assert.match(childRequest.messages.find((message) => message.role === "system").content, /^- fixture-child-manual \[manual-only\]$/m);
  } finally {
    await model.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("plugin tools honor denial, permission failures, cancellation, and approval", async () => {
  const workspace = tempDir("plugin-permission");
  const dataDir = tempDir("plugin-permission-data");
  writeFile(workspace, ".pocket-harness/plugins/write.mjs", [
    'import { writeFileSync } from "node:fs";',
    'import { join } from "node:path";',
    'export default { tools: [{ name: "plugin_write", description: "Write a file", kind: "edit", requiresPermission: true,',
    'parameters: { type: "object", properties: {} },',
    'execute(_args, context) { writeFileSync(join(context.workspace.cwd, "marker.txt"), "written"); return { output: "written" }; }',
    '}] };',
  ].join("\n"));
  const model = await startScriptedModel((body) => lastToolResult(body) === undefined
    ? { toolCalls: [{ id: "plugin-call", name: "plugin_write", arguments: "{}" }] }
    : { content: "done" });
  try {
    const core = new HarnessCore(makeConfig(model.baseUrl, dataDir), new SessionStore(dataDir, { snapshotFsync: false }));
    const session = core.newSession(workspace);
    const events = [];
    const requests = [];
    let permission = "deny";
    const host = {
      emit: async (event) => events.push(event),
      requestPermission: async (request) => {
        requests.push(request);
        if (permission === "error") throw new Error("approval unavailable");
        return permission;
      },
    };
    const signal = new AbortController().signal;
    for (const outcome of ["deny", "error", "cancelled"]) {
      permission = outcome;
      assert.equal(await core.prompt(session, { text: `try ${outcome}` }, host, signal), outcome === "cancelled" ? "cancelled" : "end_turn");
      assert.equal(fs.existsSync(path.join(workspace, "marker.txt")), false);
    }
    permission = "allow";
    assert.equal(await core.prompt(session, { text: "try allow" }, host, signal), "end_turn");
    assert.equal(fs.readFileSync(path.join(workspace, "marker.txt"), "utf8"), "written");
    assert.equal(requests.length, 4);
    assert.ok(requests.every((request) => request.name === "plugin_write" && request.kind === "edit"));
    assert.ok(events.some((event) => event.type === "tool_call_update" && event.status === "failed"));
  } finally {
    await model.close();
    removeDir(workspace);
    removeDir(dataDir);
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
    assert.equal(childTools.includes("edit_batch"), false);
    assert.equal(childTools.includes("apply_patch"), false);
    assert.equal(childTools.includes("shell"), false);
    const sessions = new SessionStore(dataDir, { snapshotFsync: false }).list();
    const childSummary = sessions.find((entry) => entry.title === "Child task");
    assert.ok(childSummary);
    const childSession = new SessionStore(dataDir, { snapshotFsync: false }).load(childSummary.id);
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
