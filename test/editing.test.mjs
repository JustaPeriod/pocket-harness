import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { buildSystemPrompt, formatShellEnvironmentNote } from "../dist/prompt.js";
import { describeToolCall, executeTool, formatEditNotFoundHint, renameWithWindowsRetry } from "../dist/tools.js";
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

function readFile(root, relative) {
  return fs.readFileSync(path.join(root, relative), "utf8");
}

function contextFor(root) {
  return {
    workspace: new Workspace(root),
    config: { shellTimeoutMs: 5000, webSearchUrl: "" },
    signal: new AbortController().signal,
  };
}

test("batch edits and patches preserve existing POSIX file modes", { skip: process.platform === "win32" }, async () => {
  const root = tempDir("edit-modes");
  try {
    writeFile(root, "run.sh", "before\n");
    writeFile(root, "secret.txt", "before\n");
    fs.chmodSync(path.join(root, "run.sh"), 0o751);
    fs.chmodSync(path.join(root, "secret.txt"), 0o600);
    const context = contextFor(root);
    const batch = await executeTool("edit_batch", { edits: [{ path: "run.sh", old_string: "before", new_string: "after" }] }, context);
    assert.equal(batch.isError, false, batch.output);
    assert.equal(fs.statSync(path.join(root, "run.sh")).mode & 0o777, 0o751);
    const patch = ["--- a/secret.txt", "+++ b/secret.txt", "@@ -1 +1 @@", "-before", "+after", ""].join("\n");
    const applied = await executeTool("apply_patch", { patch }, context);
    assert.equal(applied.isError, false, applied.output);
    assert.equal(fs.statSync(path.join(root, "secret.txt")).mode & 0o777, 0o600);
  } finally {
    removeDir(root);
  }
});

test("edit_batch applies multiple edits across files atomically", async () => {
  const root = tempDir("edit-batch");
  try {
    writeFile(root, "a.txt", "alpha\nbeta\ngamma\ndelta\n");
    writeFile(root, "b.txt", "one\ntwo\none\n");
    const context = contextFor(root);

    const descriptor = describeToolCall(
      "edit_batch",
      {
        edits: [
          { path: "a.txt", old_string: "beta", new_string: "BETA" },
          { path: "b.txt", old_string: "two", new_string: "TWO" },
        ],
      },
      context.workspace,
    );
    assert.equal(descriptor.kind, "edit");
    assert.equal(descriptor.requiresPermission, true);
    assert.equal(descriptor.locations.length, 2);

    const applied = await executeTool(
      "edit_batch",
      {
        edits: [
          { path: "a.txt", old_string: "beta", new_string: "BETA" },
          { path: "a.txt", old_string: "gamma", new_string: "GAMMA" },
          { path: "b.txt", old_string: "two", new_string: "TWO" },
          { path: "b.txt", old_string: "one", new_string: "1", replace_all: true },
        ],
      },
      context,
    );
    assert.equal(applied.isError, false);
    assert.match(applied.output, /Applied 5 edit\(s\) across 2 file\(s\)/);
    assert.equal(applied.rawOutput.replacements, 5);
    assert.equal(applied.rawOutput.files.length, 2);
    assert.equal(applied.acpContent.length, 2);
    assert.equal(applied.acpContent[0].type, "diff");
    assert.equal(readFile(root, "a.txt"), "alpha\nBETA\nGAMMA\ndelta\n");
    assert.equal(readFile(root, "b.txt"), "1\nTWO\n1\n");

    const failed = await executeTool(
      "edit_batch",
      {
        edits: [
          { path: "a.txt", old_string: "alpha", new_string: "ALPHA" },
          { path: "b.txt", old_string: "missing", new_string: "x" },
        ],
      },
      context,
    );
    assert.equal(failed.isError, true);
    assert.match(failed.output, /old_string was not found in b\.txt/);
    assert.equal(readFile(root, "a.txt"), "alpha\nBETA\nGAMMA\ndelta\n");
    assert.equal(readFile(root, "b.txt"), "1\nTWO\n1\n");
  } finally {
    removeDir(root);
  }
});

test("apply_patch handles removed -- lines and final-newline markers", async () => {
  const root = tempDir("apply-patch-edges");
  try {
    writeFile(root, "sql.txt", "alpha\n-- note\nomega\n");
    writeFile(root, "add-newline.txt", "plain");
    writeFile(root, "remove-newline.txt", "plain\n");
    const context = contextFor(root);
    const patch = [
      "--- a/sql.txt",
      "+++ b/sql.txt",
      "@@ -1,3 +1,2 @@",
      " alpha",
      "--- note",
      " omega",
      "--- /dev/null",
      "+++ b/no-newline.txt",
      "@@ -0,0 +1 @@",
      "+created",
      "\\ No newline at end of file",
      "--- a/add-newline.txt",
      "+++ b/add-newline.txt",
      "@@ -1 +1 @@",
      "-plain",
      "\\ No newline at end of file",
      "+plain",
      "--- a/remove-newline.txt",
      "+++ b/remove-newline.txt",
      "@@ -1 +1 @@",
      "-plain",
      "+plain",
      "\\ No newline at end of file",
      "",
    ].join("\n");
    const result = await executeTool("apply_patch", { patch }, context);
    assert.equal(result.isError, false, result.output);
    assert.equal(readFile(root, "sql.txt"), "alpha\nomega\n");
    assert.equal(readFile(root, "no-newline.txt"), "created");
    assert.equal(readFile(root, "add-newline.txt"), "plain\n");
    assert.equal(readFile(root, "remove-newline.txt"), "plain");
  } finally {
    removeDir(root);
  }
});

test("apply_patch applies unified diffs, creates, deletes, and preserves CRLF, with atomic validation", async () => {
  const root = tempDir("apply-patch");
  try {
    writeFile(root, "a.txt", "alpha\nbeta\ngamma\ndelta\n");
    writeFile(root, "b.txt", "one\ntwo\n");
    writeFile(root, "delete.txt", "old\n");
    writeFile(root, "crlf.txt", "first\r\nsecond\r\n");

    const patch = [
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1,4 +1,5 @@",
      " alpha",
      "-beta",
      "+BETA",
      " gamma",
      " delta",
      "+epsilon",
      "--- a/b.txt",
      "+++ b/b.txt",
      "@@ -1,2 +1,2 @@",
      " one",
      "-two",
      "+TWO",
      "--- /dev/null",
      "+++ b/new/created.txt",
      "@@ -0,0 +1,2 @@",
      "+line one",
      "+line two",
      "--- a/delete.txt",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-old",
      "--- a/crlf.txt",
      "+++ b/crlf.txt",
      "@@ -1,2 +1,2 @@",
      " first",
      "-second",
      "+SECOND",
      "",
    ].join("\n");

    const context = contextFor(root);
    const descriptor = describeToolCall("apply_patch", { patch }, context.workspace);
    assert.equal(descriptor.kind, "edit");
    assert.equal(descriptor.requiresPermission, true);
    assert.equal(descriptor.locations.length, 5);

    const applied = await executeTool("apply_patch", { patch }, context);
    assert.equal(applied.isError, false);
    assert.match(applied.output, /Applied patch to 5 file\(s\)/);
    assert.equal(readFile(root, "a.txt"), "alpha\nBETA\ngamma\ndelta\nepsilon\n");
    assert.equal(readFile(root, "b.txt"), "one\nTWO\n");
    assert.equal(readFile(root, "new/created.txt"), "line one\nline two\n");
    assert.equal(fs.existsSync(path.join(root, "delete.txt")), false);
    assert.equal(readFile(root, "crlf.txt"), "first\r\nSECOND\r\n");
    assert.ok(applied.acpContent.some((content) => content.type === "diff" && content.newText.includes("epsilon")));
    assert.ok(applied.acpContent.some((content) => content.type === "diff" && content.oldText === null));

    const beforeA = readFile(root, "a.txt");
    const beforeB = readFile(root, "b.txt");
    const badPatch = [
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1,2 +1,2 @@",
      " wrong-context",
      "-BETA",
      "+beta",
      "--- a/b.txt",
      "+++ b/b.txt",
      "@@ -1,2 +1,2 @@",
      " one",
      "-TWO",
      "+two",
      "",
    ].join("\n");
    const mismatch = await executeTool("apply_patch", { patch: badPatch }, context);
    assert.equal(mismatch.isError, true);
    assert.match(mismatch.output, /does not match/);
    assert.equal(readFile(root, "a.txt"), beforeA);
    assert.equal(readFile(root, "b.txt"), beforeB);

    const editsForm = await executeTool(
      "apply_patch",
      { edits: [{ path: "b.txt", old_string: "one", new_string: "ONE" }] },
      context,
    );
    assert.equal(editsForm.isError, false);
    assert.equal(readFile(root, "b.txt"), "ONE\nTWO\n");

    const both = await executeTool(
      "apply_patch",
      { edits: [{ path: "b.txt", old_string: "ONE", new_string: "one" }], patch },
      context,
    );
    assert.equal(both.isError, true);
    assert.match(both.output, /either "patch" or "edits", not both/);
  } finally {
    removeDir(root);
  }
});

test("edit_file and edit_batch report nearest-match hints on near-misses", async () => {
  const root = tempDir("edit-near-miss");
  try {
    writeFile(
      root,
      "WorkLog.tsx",
      [
        "export function WorkLog() {",
        '  return <div className="flex items-center h-6 min-w-8 gap-2">Log</div>;',
        "}",
        "",
      ].join("\n"),
    );
    writeFile(root, "crlf.txt", "line one\r\nline two\r\nline three\r\n");
    const context = contextFor(root);

    // Single-line substring near-miss inside a longer line
    const singleMiss = await executeTool(
      "edit_file",
      {
        path: "WorkLog.tsx",
        old_string: "h-6 min-w-6",
        new_string: "h-7 min-w-7",
      },
      context,
    );
    assert.equal(singleMiss.isError, true);
    assert.match(singleMiss.output, /old_string was not found in WorkLog\.tsx/);
    assert.match(singleMiss.output, /Nearest match at line 2, col 54:/);
    assert.match(singleMiss.output, /expected "h-6 min-w-6", found "h-6 min-w-8"/);

    // Multi-line block near-miss in edit_batch
    const multiMiss = await executeTool(
      "edit_batch",
      {
        edits: [
          {
            path: "WorkLog.tsx",
            old_string: [
              "export function WorkLog() {",
              '  return <div className="flex items-center h-6 min-w-6 gap-2">Log</div>;',
              "}",
            ].join("\n"),
            new_string: "export function WorkLog() { return null; }",
          },
        ],
      },
      context,
    );
    assert.equal(multiMiss.isError, true);
    assert.match(multiMiss.output, /Edit 1 failed: old_string was not found in WorkLog\.tsx/);
    assert.match(multiMiss.output, /Nearest match at line 2, col 54:/);

    // Line-ending mismatch (LF old_string vs CRLF file)
    const crlfMiss = await executeTool(
      "edit_file",
      {
        path: "crlf.txt",
        old_string: "line one\nline two",
        new_string: "line 1\nline 2",
      },
      context,
    );
    assert.equal(crlfMiss.isError, true);
    assert.match(crlfMiss.output, /Nearest match at line 1: line endings differ \(file region uses CRLF, old_string uses LF\)/);

    // Mixed line-ending file reports the matched region's actual line endings
    const mixedHint = formatEditNotFoundHint(
      "header\r\nsection\nalpha\nbeta\n",
      "alpha\r\nbeta",
    );
    assert.ok(mixedHint);
    assert.match(mixedHint, /file region uses LF, old_string uses CRLF/);

    // Both sides mixed CRLF/LF on different lines gives a non-contradictory hint
    const bothMixedHint = formatEditNotFoundHint(
      "alpha\r\nbeta\ngamma\n",
      "alpha\nbeta\r\ngamma",
    );
    assert.ok(bothMixedHint);
    assert.match(bothMixedHint, /both contain mixed CRLF\/LF, but on different lines/);

    // Multiline > 20 lines with shared prefix picks the closer later block
    const sharedPrefix = Array.from({ length: 22 }, (_, i) => `  step(${i});`).join("\n");
    const blockA = `${sharedPrefix}\n  return "wrong_a";\n  return "wrong_b";\n  return "wrong_c";`;
    const blockB = `${sharedPrefix}\n  return "right_a";\n  return "right_b";\n  return "right_c";`;
    const needle = `${sharedPrefix}\n  return "right_a";\n  return "right_b";\n  return "right_X";`;
    const longBlockHint = formatEditNotFoundHint(`${blockA}\n\n${blockB}\n`, needle);
    assert.ok(longBlockHint);
    assert.match(longBlockHint, /found "  return \\"right_c\\";"/);

    // Multiline block where the longest line changed completely is still found
    const changedLongestHint = formatEditNotFoundHint(
      "function demo() {\n  const a = 1;\n  const totallyDifferentVeryLongIdentifierNameHere = true;\n  const b = 2;\n}\n",
      "function demo() {\n  const a = 1;\n  const originalCompletelyUnrelatedLongLineText = false;\n  const b = 2;\n}\n",
    );
    assert.ok(changedLongestHint);
    assert.match(changedLongestHint, /Nearest match at line 3,/);

    // Multiline block at EOF with an extra trailing newline in old_string
    const eofNewlineHint = formatEditNotFoundHint(
      "first\nsecond\nthird",
      "second\nthird\n",
    );
    assert.ok(eofNewlineHint);
    assert.match(eofNewlineHint, /extra trailing newline/);

    // Large 160 KB file stays bounded by the hint time budget
    const longLine = `const payload = "${"a-b-c-".repeat(400)}";`;
    const largeText = Array.from({ length: 70 }, () => longLine).join("\n");
    const started = performance.now();
    formatEditNotFoundHint(largeText, "a-b-c-a-b-c-a-b-c-XXXX");
    const elapsedMs = performance.now() - started;
    assert.ok(elapsedMs < 300, `expected bounded hint time, got ${elapsedMs}ms`);

    // Unrelated text should not produce a bogus nearest-match hint
    const unrelatedHint = formatEditNotFoundHint("alpha\nbeta\ngamma\n", "completely_unrelated_xyz_123");
    assert.equal(unrelatedHint, undefined);
  } finally {
    removeDir(root);
  }
});

test("renameWithWindowsRetry retries transient Windows lock errors and explains persistent locks", async () => {
  // Recovers after transient EBUSY and -4094 UNKNOWN errors
  let attempts = 0;
  await renameWithWindowsRetry("a.tmp", "target.txt", {
    platform: "win32",
    retryDelaysMs: [1, 1, 1],
    renameFn: async () => {
      attempts++;
      if (attempts === 1) {
        const err = new Error("resource busy or locked");
        err.code = "EBUSY";
        throw err;
      }
      if (attempts === 2) {
        const err = new Error("unknown error, rename");
        err.code = "UNKNOWN";
        err.errno = -4094;
        throw err;
      }
    },
  });
  assert.equal(attempts, 3);

  // Persistent lock fails with a clear hint mentioning open/memory-mapped file
  let exhaustedAttempts = 0;
  await assert.rejects(
    () =>
      renameWithWindowsRetry("a.tmp", "locked.txt", {
        platform: "win32",
        retryDelaysMs: [1, 1],
        renameFn: async () => {
          exhaustedAttempts++;
          const err = new Error("operation not permitted");
          err.code = "EPERM";
          throw err;
        },
      }),
    /Failed to replace locked\.txt after 3 attempts \(EPERM: operation not permitted\)\. On Windows this usually means another process .* open or memory-mapped\./,
  );
  assert.equal(exhaustedAttempts, 3);

  // Non-lock errors (e.g. ENOENT) are not retried
  let enoentAttempts = 0;
  await assert.rejects(
    () =>
      renameWithWindowsRetry("missing.tmp", "target.txt", {
        platform: "win32",
        retryDelaysMs: [1, 1],
        renameFn: async () => {
          enoentAttempts++;
          const err = new Error("no such file");
          err.code = "ENOENT";
          throw err;
        },
      }),
    /no such file/,
  );
  assert.equal(enoentAttempts, 1);

  // Non-Windows platforms do not retry
  let posixAttempts = 0;
  await assert.rejects(
    () =>
      renameWithWindowsRetry("a.tmp", "target.txt", {
        platform: "linux",
        retryDelaysMs: [1, 1],
        renameFn: async () => {
          posixAttempts++;
          const err = new Error("permission denied");
          err.code = "EPERM";
          throw err;
        },
      }),
    /permission denied/,
  );
  assert.equal(posixAttempts, 1);

  // Concurrent modification aborts retry instead of overwriting another process's edit
  let concurrentAttempts = 0;
  await assert.rejects(
    () =>
      renameWithWindowsRetry("a.tmp", "target.txt", {
        platform: "win32",
        retryDelaysMs: [1, 1],
        renameFn: async () => {
          concurrentAttempts++;
          const err = new Error("busy");
          err.code = "EBUSY";
          throw err;
        },
        verifyUnchanged: async () => {
          throw new Error("Aborted retry for target.txt: the file was modified by another process while waiting for the lock.");
        },
      }),
    /modified by another process while waiting for the lock/,
  );
  assert.equal(concurrentAttempts, 1);

  // Cancellation during verification aborts before retrying rename
  const abortController = new AbortController();
  let renameAfterCancelAttempts = 0;
  await assert.rejects(
    () =>
      renameWithWindowsRetry("a.tmp", "target.txt", {
        platform: "win32",
        retryDelaysMs: [1, 1],
        signal: abortController.signal,
        renameFn: async () => {
          renameAfterCancelAttempts++;
          const err = new Error("busy");
          err.code = "EBUSY";
          throw err;
        },
        verifyUnchanged: async () => {
          abortController.abort();
        },
      }),
    /abort|cancel/i,
  );
  assert.equal(renameAfterCancelAttempts, 1);
});

test("formatShellEnvironmentNote and buildSystemPrompt surface Windows PowerShell guidance", () => {
  const pwshNote = formatShellEnvironmentNote({
    executable: "pwsh.exe",
    argsPrefix: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"],
    kind: "powershell",
    label: "PowerShell 7 (pwsh)",
  });
  assert.ok(pwshNote);
  assert.match(pwshNote, /PowerShell 7 notes/);
  assert.match(pwshNote, /foreach/);
  assert.match(pwshNote, /grep/);

  const winPsNote = formatShellEnvironmentNote({
    executable: "powershell.exe",
    argsPrefix: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"],
    kind: "powershell",
    label: "Windows PowerShell",
  });
  assert.ok(winPsNote);
  assert.match(winPsNote, /Windows PowerShell notes/);
  assert.match(winPsNote, /no &&\/\|\|/);

  const posixNote = formatShellEnvironmentNote({
    executable: "/bin/bash",
    argsPrefix: ["-lc"],
    kind: "posix",
    label: "bash",
  });
  assert.equal(posixNote, undefined);

  const root = tempDir("prompt-shell-note");
  try {
    const prompt = buildSystemPrompt(new Workspace(root));
    if (process.platform === "win32") {
      assert.match(prompt, /PowerShell .* notes:/);
    }
  } finally {
    removeDir(root);
  }
});
