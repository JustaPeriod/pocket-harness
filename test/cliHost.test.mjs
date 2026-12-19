import test from "node:test";
import assert from "node:assert/strict";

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
    assert.deepEqual(written, ["[debug] shown\n"]);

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
