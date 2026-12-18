import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  TOOL_DEFINITIONS,
  ToolInputError,
  describeToolCall,
  detectShell,
  executeTool,
  truncateMiddle,
} from "../dist/tools.js";
import { Workspace, WorkspaceError } from "../dist/workspace.js";

function tempDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `pocket-harness-${name}-`));
}

function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

function makeConfig(dataDir, overrides = {}) {
  return {
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: "",
    model: "test-model",
    reasoningEffort: undefined,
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

function contextFor(workspace, config, signal = new AbortController().signal) {
  return { workspace, config, signal };
}

test("workspace confines paths and follows extra roots and symlinks", () => {
  const root = tempDir("ws");
  const outside = tempDir("outside");
  try {
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(outside, "secret.txt"), "secret");

    const workspace = new Workspace(root);
    assert.equal(workspace.resolve("src/new.ts", "write"), path.join(workspace.cwd, "src", "new.ts"));
    assert.throws(() => workspace.resolve("../" + path.basename(outside) + "/secret.txt"), WorkspaceError);
    assert.throws(() => workspace.resolve("bad\0name"), WorkspaceError);
    assert.throws(() => new Workspace("relative/path"), WorkspaceError);
    assert.throws(() => new Workspace(path.join(root, "missing")), WorkspaceError);

    const withExtra = new Workspace(root, [outside]);
    assert.equal(withExtra.resolve(path.join(outside, "secret.txt")), path.join(fs.realpathSync.native(outside), "secret.txt"));

    const link = path.join(root, "escape");
    try {
      fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      if (!["EPERM", "EACCES", "ENOTSUP"].includes(error.code)) throw error;
    }
    if (fs.existsSync(link)) {
      assert.throws(() => new Workspace(root).resolve("escape/secret.txt", "read"), WorkspaceError);
      assert.throws(() => new Workspace(root).resolve("escape/new.txt", "write"), WorkspaceError);
    }
    const dangling = path.join(root, "dangling.txt");
    try {
      fs.symlinkSync(path.join(outside, "new.txt"), dangling, "file");
    } catch (error) {
      if (!["EPERM", "EACCES", "ENOTSUP"].includes(error.code)) throw error;
    }
    try {
      const stat = fs.lstatSync(dangling);
      if (stat.isSymbolicLink()) {
        assert.throws(() => new Workspace(root).resolve("dangling.txt", "write"), WorkspaceError);
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  } finally {
    removeDir(root);
    removeDir(outside);
  }
});

test("ask_user describes as a permission-free form tool and validates input", () => {
  const root = tempDir("ask");
  try {
    const workspace = new Workspace(root);
    const choicesDescriptor = describeToolCall(
      "ask_user",
      { question: "Pick one", choices: ["a", "b", "a"] },
      workspace,
    );
    assert.equal(choicesDescriptor.kind, "other");
    assert.equal(choicesDescriptor.requiresPermission, false);
    assert.equal(choicesDescriptor.title, "Ask user: Pick one");
    assert.deepEqual(choicesDescriptor.rawInput, {
      question: "Pick one",
      choices: ["a", "b"],
    });
    const freeDescriptor = describeToolCall("ask_user", { question: "What now?" }, workspace);
    assert.equal(freeDescriptor.requiresPermission, false);
    assert.deepEqual(freeDescriptor.rawInput, { question: "What now?" });
    assert.throws(() => describeToolCall("ask_user", {}, workspace), ToolInputError);
    assert.throws(
      () => describeToolCall("ask_user", { question: "   " }, workspace),
      ToolInputError,
    );
    assert.throws(
      () => describeToolCall("ask_user", { question: "Q", choices: "a" }, workspace),
      ToolInputError,
    );
    assert.throws(
      () => describeToolCall("ask_user", { question: "Q", choices: ["a", ""] }, workspace),
      ToolInputError,
    );
    assert.ok(TOOL_DEFINITIONS.some((definition) => definition.function.name === "ask_user"));
  } finally {
    removeDir(root);
  }
});

test("read, write, edit, list, and search tools handle normal and error paths", async () => {
  const root = tempDir("files");
  const dataDir = tempDir("data");
  try {
    const workspace = new Workspace(root);
    const config = makeConfig(dataDir);
    const context = contextFor(workspace, config);

    const writeDescriptor = describeToolCall(
      "write_file",
      { path: "nested/hello.txt", content: "a\nb\nc\n" },
      workspace,
    );
    assert.equal(writeDescriptor.kind, "edit");
    assert.equal(writeDescriptor.requiresPermission, true);
    assert.equal(writeDescriptor.locations?.[0]?.path, path.join(workspace.cwd, "nested", "hello.txt"));
    assert.equal(writeDescriptor.rawInput.path, path.join(workspace.cwd, "nested", "hello.txt"));

    const writeResult = await executeTool(
      "write_file",
      { path: "nested/hello.txt", content: "a\nb\nc\n" },
      context,
    );
    assert.equal(writeResult.isError, false);
    assert.match(writeResult.output, /Wrote \d+ bytes/);
    assert.equal(writeResult.acpContent?.[0]?.type, "diff");
    assert.equal(writeResult.acpContent?.[0]?.oldText, null);
    assert.equal(writeResult.acpContent?.[0]?.newText, "a\nb\nc\n");

    const displayName = path.join("nested", "hello.txt");
    const readResult = await executeTool("read_file", { path: displayName, offset: 2, limit: 2 }, context);
    assert.equal(readResult.isError, false);
    assert.equal(readResult.output.split("\n")[0], `${displayName} (lines 2-3 of 3)`);
    assert.match(readResult.output, /\n2 \| b\n3 \| c$/);
    assert.doesNotMatch(readResult.output, /\n1 \| a/);

    const pastEnd = await executeTool("read_file", { path: displayName, offset: 99 }, context);
    assert.equal(pastEnd.isError, false);
    assert.match(pastEnd.output, /has 3 lines; offset 99 is past the end/);

    fs.writeFileSync(path.join(root, "empty.txt"), "");
    const empty = await executeTool("read_file", { path: "empty.txt" }, context);
    assert.equal(empty.isError, false);
    assert.match(empty.output, /empty file \(0 lines\)/);

    fs.writeFileSync(path.join(root, "binary.bin"), Buffer.from([0, 1, 2, 3]));
    const binary = await executeTool("read_file", { path: "binary.bin" }, context);
    assert.equal(binary.isError, true);
    assert.match(binary.output, /binary file/);

    const dirRead = await executeTool("read_file", { path: "." }, context);
    assert.equal(dirRead.isError, true);
    assert.match(dirRead.output, /is a directory/);

    fs.writeFileSync(path.join(root, "long-line.txt"), `${"x".repeat(60_000)}\nshort\n`);
    const longLine = await executeTool("read_file", { path: "long-line.txt", limit: 1 }, context);
    assert.equal(longLine.isError, false);
    assert.match(longLine.output, /lines 1-1 of 2/);
    assert.match(longLine.output, /line truncated/);
    const secondLine = await executeTool("read_file", { path: "long-line.txt", offset: 2, limit: 1 }, context);
    assert.equal(secondLine.isError, false);
    assert.match(secondLine.output, /lines 2-2 of 2/);
    assert.match(secondLine.output, /\n2 \| short$/);

    const editResult = await executeTool(
      "edit_file",
      { path: displayName, old_string: "b", new_string: "B" },
      context,
    );
    assert.equal(editResult.isError, false);
    assert.match(editResult.output, /Replaced 1 occurrence/);
    assert.equal(fs.readFileSync(path.join(root, "nested", "hello.txt"), "utf8"), "a\nB\nc\n");
    assert.equal(editResult.acpContent?.[0]?.type, "diff");
    assert.equal(editResult.acpContent?.[0]?.oldText, "a\nb\nc\n");
    assert.equal(editResult.acpContent?.[0]?.newText, "a\nB\nc\n");

    fs.writeFileSync(path.join(root, "dup.txt"), "foo\nfoo\nfoo\n");
    const ambiguous = await executeTool(
      "edit_file",
      { path: "dup.txt", old_string: "foo", new_string: "bar" },
      context,
    );
    assert.equal(ambiguous.isError, true);
    assert.match(ambiguous.output, /matched 3 times/);
    const replaceAll = await executeTool(
      "edit_file",
      { path: "dup.txt", old_string: "foo", new_string: "bar", replace_all: true },
      context,
    );
    assert.equal(replaceAll.isError, false);
    assert.match(replaceAll.output, /Replaced 3 occurrences/);
    assert.equal(fs.readFileSync(path.join(root, "dup.txt"), "utf8"), "bar\nbar\nbar\n");

    const missingOld = await executeTool(
      "edit_file",
      { path: "dup.txt", old_string: "nope", new_string: "x" },
      context,
    );
    assert.equal(missingOld.isError, true);
    assert.match(missingOld.output, /not found/);

    const noOp = await executeTool(
      "edit_file",
      { path: "dup.txt", old_string: "bar", new_string: "bar" },
      context,
    );
    assert.equal(noOp.isError, true);
    assert.match(noOp.output, /identical/);

    const escapeWrite = await executeTool(
      "write_file",
      { path: "../outside.txt", content: "nope" },
      context,
    );
    assert.equal(escapeWrite.isError, true);
    assert.match(escapeWrite.output, /outside the workspace roots/);
    assert.throws(
      () => describeToolCall("write_file", { path: "../outside.txt", content: "x" }, workspace),
      WorkspaceError,
    );
    assert.throws(() => describeToolCall("unknown_tool", {}, workspace), ToolInputError);
    assert.throws(() => describeToolCall("read_file", { path: 123 }, workspace), ToolInputError);

    fs.writeFileSync(path.join(root, "a.ts"), "Hello world\nsecond line\n");
    fs.writeFileSync(path.join(root, "b.txt"), "nothing\nhello again\n");
    fs.writeFileSync(path.join(root, ".gitignore"), "node_modules/\n");
    fs.mkdirSync(path.join(root, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(root, "node_modules", "pkg", "x.js"), "hello ignored\n");
    fs.mkdirSync(path.join(root, "sub"), { recursive: true });
    fs.writeFileSync(path.join(root, "sub", "c.ts"), "world only\n");

    const search = await executeTool("search_files", { pattern: "hello" }, context);
    assert.equal(search.isError, false);
    assert.match(search.output, /a\.ts:1: Hello world/);
    assert.match(search.output, /b\.txt:2: hello again/);
    assert.doesNotMatch(search.output, /node_modules/);
    assert.doesNotMatch(search.output, /c\.ts/);

    const exactCase = await executeTool(
      "search_files",
      { pattern: "hello", case_sensitive: true },
      context,
    );
    assert.match(exactCase.output, /b\.txt:2: hello again/);
    assert.doesNotMatch(exactCase.output, /a\.ts/);

    const oneMatch = await executeTool(
      "search_files",
      { pattern: "hello", max_results: 1 },
      context,
    );
    assert.equal(oneMatch.isError, false);
    assert.match(oneMatch.output, /stopped at 1 matches/);

    const invalidRegex = await executeTool("search_files", { pattern: "[" }, context);
    assert.equal(invalidRegex.isError, true);
    assert.match(invalidRegex.output, /Invalid regular expression/);

    const listing = await executeTool("list_dir", { path: "." }, context);
    assert.equal(listing.isError, false);
    const lines = listing.output.split("\n");
    assert.equal(lines[0], "./");
    assert.ok(lines.indexOf("nested/") < lines.indexOf("a.ts"));

    assert.equal(truncateMiddle("abcdefghij", 5).includes("chars omitted"), true);
  } finally {
    removeDir(root);
    removeDir(dataDir);
  }
});

test("shell reports exit status, truncates output, times out, and aborts", async () => {
  const root = tempDir("shell");
  const dataDir = tempDir("data");
  try {
    const workspace = new Workspace(root);
    const config = makeConfig(dataDir);
    const context = contextFor(workspace, config);
    const shell = detectShell();

    const okCommand = shell.kind === "powershell" ? "Write-Output 'hello shell'" : "printf 'hello shell\\n'";
    const ok = await executeTool("shell", { command: okCommand }, context);
    assert.equal(ok.isError, false);
    assert.match(ok.output, /exit code: 0/);
    assert.match(ok.output, /hello shell/);

    const failCommand = shell.kind === "powershell" ? "cmd /c exit 3" : "exit 3";
    const failed = await executeTool("shell", { command: failCommand }, context);
    assert.equal(failed.isError, true);
    assert.match(failed.output, /exit code: 3/);

    const sleepCommand = shell.kind === "powershell" ? "Start-Sleep -Seconds 5" : "sleep 5";
    const started = Date.now();
    const timedOut = await executeTool("shell", { command: sleepCommand, timeout_ms: 1000 }, context);
    assert.equal(timedOut.isError, true);
    assert.match(timedOut.output, /timed out after 1000 ms/);
    assert.ok(Date.now() - started < 4000);

    const controller = new AbortController();
    const abortedPromise = executeTool("shell", { command: sleepCommand, timeout_ms: 5000 }, contextFor(workspace, config, controller.signal));
    setTimeout(() => controller.abort(), 150);
    await assert.rejects(abortedPromise, (error) => error?.name === "AbortError");

    const empty = await executeTool("shell", { command: "" }, context);
    assert.equal(empty.isError, true);
    assert.match(empty.output, /cannot be empty/);
  } finally {
    removeDir(root);
    removeDir(dataDir);
  }
});
