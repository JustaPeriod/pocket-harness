import test from "node:test";
import assert from "node:assert/strict";
import * as readline from "node:readline/promises";
import { PassThrough } from "node:stream";

import { CliHost } from "../dist/cliHost.js";

function fakeReadline(answers) {
  return {
    question: async () => {
      if (answers.length === 0) return new Promise(() => {});
      return answers.shift();
    },
  };
}

test("CLI host asks interactive form questions for choices and free text", async () => {
  const originalWrite = process.stderr.write.bind(process.stderr);
  let stderr = "";
  process.stderr.write = (chunk) => {
    stderr += String(chunk);
    return true;
  };
  try {
    const host = new CliHost("fake-model", false, { isTTY: true });
    const answers = ["2", "  hello  ", ""];
    host.setReadline(fakeReadline(answers));

    const choice = await host.elicit(
      {
        mode: "form",
        message: "Pick a color",
        requestedSchema: {
          type: "object",
          properties: {
            answer: {
              type: "string",
              title: "Answer",
              oneOf: [
                { const: "red", title: "red" },
                { const: "blue", title: "blue" },
              ],
            },
          },
          required: ["answer"],
        },
      },
      new AbortController().signal,
    );
    assert.deepEqual(choice, { action: "accept", content: { answer: "blue" } });
    assert.match(stderr, /Pick a color/);
    assert.match(stderr, /1\) red/);
    assert.match(stderr, /2\) blue/);

    const freeText = await host.elicit(
      {
        mode: "form",
        message: "What is your name?",
        requestedSchema: {
          type: "object",
          properties: { answer: { type: "string", title: "Answer" } },
          required: ["answer"],
        },
      },
      new AbortController().signal,
    );
    assert.deepEqual(freeText, { action: "accept", content: { answer: "hello" } });

    const blank = await host.elicit(
      {
        mode: "form",
        message: "Cancel me?",
        requestedSchema: {
          type: "object",
          properties: { answer: { type: "string", title: "Answer" } },
          required: ["answer"],
        },
      },
      new AbortController().signal,
    );
    assert.deepEqual(blank, { action: "cancel" });
  } finally {
    process.stderr.write = originalWrite;
  }
});

test("CLI host cancels an interactive question on abort and declines without a terminal", async () => {
  const originalWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = () => true;
  try {
    const host = new CliHost("fake-model", false, { isTTY: true });
    host.setReadline(fakeReadline([]));
    const controller = new AbortController();
    const pending = host.elicit(
      {
        mode: "form",
        message: "Waiting",
        requestedSchema: {
          type: "object",
          properties: { answer: { type: "string", title: "Answer" } },
          required: ["answer"],
        },
      },
      controller.signal,
    );
    controller.abort();
    assert.deepEqual(await pending, { action: "cancel" });

    const nonInteractive = new CliHost("fake-model", false, { isTTY: false });
    nonInteractive.setReadline(fakeReadline(["unused"]));
    assert.deepEqual(
      await nonInteractive.elicit(
        {
          mode: "form",
          message: "No terminal",
          requestedSchema: {
            type: "object",
            properties: { answer: { type: "string" } },
            required: ["answer"],
          },
        },
        new AbortController().signal,
      ),
      { action: "decline" },
    );

    const written = [];
    process.stderr.write = (chunk) => {
      written.push(String(chunk));
      return true;
    };
    const quiet = new CliHost("fake-model", false, { isTTY: false });
    quiet.debug("hidden");
    assert.equal(written.length, 0);
    const verbose = new CliHost("fake-model", false, { isTTY: false, debug: true });
    verbose.debug("shown");
    assert.deepEqual(written, ["[session] shown\n"]);

    const subWritten = [];
    process.stderr.write = (chunk) => {
      subWritten.push(String(chunk));
      return true;
    };
    const subHost = new CliHost("fake-model", false, { isTTY: false });
    subHost.emit({ type: "subagent_update", sessionId: "child_1", title: "Worker A", state: "running" });
    subHost.emit({
      type: "subagent_event",
      sessionId: "child_1",
      event: { type: "tool_call", toolCallId: "t1", title: "Read file", name: "read_file", kind: "read", rawInput: {} },
    });
    subHost.emit({ type: "subagent_update", sessionId: "child_1", state: "idle", stopReason: "end_turn" });
    assert.match(subWritten[0], /\[subagent\] Worker A: running/);
    assert.match(subWritten[1], /\[read\] \[subagent: Worker A\] Read file/);
    assert.match(subWritten[2], /\[subagent\] Worker A: idle \(end_turn\)/);
  } finally {
    process.stderr.write = originalWrite;
  }
});

test("CLI host does not auto-approve untrusted workspace extensions even with --yes", async () => {
  const originalWrite = process.stderr.write.bind(process.stderr);
  const stderrLines = [];
  process.stderr.write = (chunk) => {
    stderrLines.push(String(chunk));
    return true;
  };
  try {
    const extRequest = {
      toolCallId: "ext_1",
      name: "workspace_extensions",
      title: "Load workspace 1 plugin in /tmp/repo",
      kind: "execute",
      rawInput: {},
      explicitApproval: true,
    };
    const normalExec = {
      toolCallId: "sh_1",
      name: "shell",
      title: "Run echo hi",
      kind: "execute",
      rawInput: { command: "echo hi" },
    };

    const nonInteractive = new CliHost("fake-model", true, { isTTY: false });
    assert.equal(await nonInteractive.requestPermission(normalExec, new AbortController().signal), "allow");
    assert.equal(await nonInteractive.requestPermission(extRequest, new AbortController().signal), "deny");
    assert.ok(stderrLines.some((line) => line.includes("trustedExtensionDirs")));

    const interactive = new CliHost("fake-model", true, { isTTY: true });
    interactive.setReadline(fakeReadline(["n", "y"]));
    assert.equal(await interactive.requestPermission(extRequest, new AbortController().signal), "deny");
    assert.equal(await interactive.requestPermission(extRequest, new AbortController().signal), "allow");
    assert.equal(await interactive.requestPermission(normalExec, new AbortController().signal), "allow");
  } finally {
    process.stderr.write = originalWrite;
  }
});

test("CLI host preempts idle user prompt for background permission requests and restores typed draft afterward", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const rl = readline.createInterface({ input, output, terminal: true });
  const originalWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = () => true;
  try {
    const host = new CliHost("fake-model", false, { isTTY: true });
    host.setReadline(rl);

    const userPrompt = host.readUserPrompt("› ");
    await new Promise((resolve) => setTimeout(resolve, 10));

    // User types "ac" and moves the cursor between "a" and "c"
    input.write("ac\x1b[D");
    await new Promise((resolve) => setTimeout(resolve, 10));

    const permissionPromise = host.requestPermission(
      {
        toolCallId: "bg_sh_1",
        name: "shell",
        title: "Run echo bg",
        kind: "execute",
        rawInput: { command: "echo bg" },
      },
      new AbortController().signal,
    );
    await new Promise((resolve) => setTimeout(resolve, 10));

    input.write("y\n");
    assert.equal(await permissionPromise, "allow");

    await new Promise((resolve) => setTimeout(resolve, 10));
    input.write("b\n");
    assert.equal(await userPrompt, "abc");

    // Also verify surrogate-pair / emoji characters preserve cursor position
    const emojiPrompt = host.readUserPrompt("› ");
    await new Promise((resolve) => setTimeout(resolve, 10));
    input.write("a😀\x1b[D");
    await new Promise((resolve) => setTimeout(resolve, 10));

    const emojiPermission = host.requestPermission(
      {
        toolCallId: "bg_sh_2",
        name: "shell",
        title: "Run echo emoji",
        kind: "execute",
        rawInput: { command: "echo emoji" },
      },
      new AbortController().signal,
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    input.write("y\n");
    assert.equal(await emojiPermission, "allow");

    await new Promise((resolve) => setTimeout(resolve, 10));
    input.write("b\n");
    assert.equal(await emojiPrompt, "ab😀");
  } finally {
    rl.close();
    process.stderr.write = originalWrite;
  }
});

test("CLI host does not preempt idle user prompt for auto-approved or aborted permission requests", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const rl = readline.createInterface({ input, output, terminal: true });
  const originalWrite = process.stderr.write.bind(process.stderr);
  let stderrWrites = 0;
  process.stderr.write = () => {
    stderrWrites += 1;
    return true;
  };
  try {
    const host = new CliHost("fake-model", true, { isTTY: true });
    host.setReadline(rl);

    const userPrompt = host.readUserPrompt("› ");
    await new Promise((resolve) => setTimeout(resolve, 10));
    input.write("hello ");
    await new Promise((resolve) => setTimeout(resolve, 10));

    const beforeWrites = stderrWrites;
    assert.equal(
      await host.requestPermission(
        {
          toolCallId: "auto_1",
          name: "shell",
          title: "Run echo quiet",
          kind: "execute",
          rawInput: { command: "echo quiet" },
        },
        new AbortController().signal,
      ),
      "allow",
    );
    const aborted = new AbortController();
    aborted.abort();
    assert.equal(
      await host.requestPermission(
        {
          toolCallId: "aborted_1",
          name: "workspace_extensions",
          title: "Load workspace plugin",
          kind: "execute",
          rawInput: {},
          explicitApproval: true,
        },
        aborted.signal,
      ),
      "cancelled",
    );
    assert.equal(stderrWrites, beforeWrites, "auto-approved and aborted checks must not interrupt idle prompt");

    input.write("world\n");
    assert.equal(await userPrompt, "hello world");
  } finally {
    rl.close();
    process.stderr.write = originalWrite;
  }
});

test("CLI host cancels a queued permission request promptly while an earlier prompt is still awaiting input", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const rl = readline.createInterface({ input, output, terminal: true });
  const originalWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = () => true;
  try {
    const host = new CliHost("fake-model", false, { isTTY: true });
    host.setReadline(rl);

    const first = host.requestPermission(
      { toolCallId: "q1", name: "shell", title: "Run first", kind: "execute", rawInput: { command: "first" } },
      new AbortController().signal,
    );
    await new Promise((resolve) => setTimeout(resolve, 10));

    const secondAbort = new AbortController();
    const second = host.requestPermission(
      { toolCallId: "q2", name: "shell", title: "Run second", kind: "execute", rawInput: { command: "second" } },
      secondAbort.signal,
    );
    await new Promise((resolve) => setTimeout(resolve, 10));

    // Abort the queued second request BEFORE answering the first
    secondAbort.abort();
    assert.equal(await second, "cancelled");

    // First prompt is still intact and accepts the user's answer
    input.write("y\n");
    assert.equal(await first, "allow");
  } finally {
    rl.close();
    process.stderr.write = originalWrite;
  }
});
