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

test("formatShellEnvironmentNote and buildSystemPrompt surface Windows PowerShell guidance", async () => {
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

test("read_file and edit tools convert Windows-1252 files to UTF-8 without corrupting special characters", async () => {
  const root = tempDir("win1252-convert");
  try {
    // "Größe und Prüfung, Straße, 5 €\r\nlimit = 10\r\n" in Windows-1252:
    // ö=0xF6, ß=0xDF, ü=0xFC, €=0x80
    const win1252Bytes = Buffer.from([
      0x47, 0x72, 0xf6, 0xdf, 0x65, 0x20, 0x75, 0x6e, 0x64, 0x20,
      0x50, 0x72, 0xfc, 0x66, 0x75, 0x6e, 0x67, 0x2c, 0x20,
      0x53, 0x74, 0x72, 0x61, 0xdf, 0x65, 0x2c, 0x20, 0x35, 0x20, 0x80,
      0x0d, 0x0a,
      ...Buffer.from("limit = 10\r\n", "ascii"),
    ]);
    const expectedText = "Größe und Prüfung, Straße, 5 €\r\nlimit = 20\r\n";
    const context = contextFor(root);

    // 1. read_file decodes cleanly and notes the legacy encoding.
    fs.writeFileSync(path.join(root, "edit.ini"), win1252Bytes);
    const readRes = await executeTool("read_file", { path: "edit.ini" }, context);
    assert.equal(readRes.isError, false, readRes.output);
    assert.match(readRes.output, /decoded as windows-1252 \(not UTF-8; editing will convert to UTF-8\)/);
    assert.match(readRes.output, /Größe und Prüfung, Straße, 5 €/);
    assert.equal(readRes.rawOutput.encoding, "windows-1252");

    // 2. edit_file converts to UTF-8 while preserving all special characters and emits ACP conversion notice.
    const editRes = await executeTool(
      "edit_file",
      { path: "edit.ini", old_string: "limit = 10", new_string: "limit = 20" },
      context,
    );
    assert.equal(editRes.isError, false, editRes.output);
    assert.match(editRes.output, /converted from windows-1252 to UTF-8/);
    assert.equal(editRes.rawOutput.convertedFrom, "windows-1252");
    assert.ok(
      editRes.acpContent.some(
        (item) => item.type === "content" && item.content.type === "text" && /Converted edit\.ini from windows-1252 to UTF-8/.test(item.content.text),
      ),
    );
    assert.equal(readFile(root, "edit.ini"), expectedText);

    // 3. edit_batch converts to UTF-8 while preserving all special characters.
    fs.writeFileSync(path.join(root, "batch.ini"), win1252Bytes);
    const batchRes = await executeTool(
      "edit_batch",
      { edits: [{ path: "batch.ini", old_string: "limit = 10", new_string: "limit = 20" }] },
      context,
    );
    assert.equal(batchRes.isError, false, batchRes.output);
    assert.match(batchRes.output, /converted from windows-1252 to UTF-8/);
    assert.equal(batchRes.rawOutput.files[0].convertedFrom, "windows-1252");
    assert.ok(
      batchRes.acpContent.some(
        (item) => item.type === "content" && item.content.type === "text" && /Converted batch\.ini from windows-1252 to UTF-8/.test(item.content.text),
      ),
    );
    assert.equal(readFile(root, "batch.ini"), expectedText);

    // 4. apply_patch converts to UTF-8 while preserving all special characters.
    fs.writeFileSync(path.join(root, "patch.ini"), win1252Bytes);
    const patch = [
      "--- a/patch.ini",
      "+++ b/patch.ini",
      "@@ -1,2 +1,2 @@",
      " Größe und Prüfung, Straße, 5 €",
      "-limit = 10",
      "+limit = 20",
      "",
    ].join("\n");
    const patchRes = await executeTool("apply_patch", { patch }, context);
    assert.equal(patchRes.isError, false, patchRes.output);
    assert.match(patchRes.output, /converted from windows-1252 to UTF-8/);
    assert.equal(patchRes.rawOutput.files[0].convertedFrom, "windows-1252");
    assert.ok(
      patchRes.acpContent.some(
        (item) => item.type === "content" && item.content.type === "text" && /Converted patch\.ini from windows-1252 to UTF-8/.test(item.content.text),
      ),
    );
    assert.equal(readFile(root, "patch.ini"), expectedText);
  } finally {
    removeDir(root);
  }
});

test("read_file and edit tools handle UTF-16 LE/BE, Shift-JIS without 0x81, Windows-1251, and outline mode", async () => {
  const root = tempDir("legacy-encodings");
  try {
    const context = contextFor(root);

    // UTF-16 LE with BOM
    const utf16leContent = "Grüße €\r\nvalue = 1\r\n";
    const utf16leBytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(utf16leContent, "utf16le")]);
    fs.writeFileSync(path.join(root, "utf16le.txt"), utf16leBytes);

    const readUtf16 = await executeTool("read_file", { path: "utf16le.txt" }, context);
    assert.equal(readUtf16.isError, false, readUtf16.output);
    assert.match(readUtf16.output, /decoded as utf-16le \(not UTF-8; editing will convert to UTF-8\)/);
    assert.match(readUtf16.output, /Grüße €/);

    const editUtf16 = await executeTool(
      "edit_file",
      { path: "utf16le.txt", old_string: "value = 1", new_string: "value = 2" },
      context,
    );
    assert.equal(editUtf16.isError, false, editUtf16.output);
    assert.match(editUtf16.output, /converted from utf-16le to UTF-8/);
    assert.equal(readFile(root, "utf16le.txt"), "Grüße €\r\nvalue = 2\r\n");

    // UTF-16 BE with BOM
    const utf16beRaw = Buffer.from("Grüße €\nvalue = 1\n", "utf16le");
    utf16beRaw.swap16();
    const utf16beBytes = Buffer.concat([Buffer.from([0xfe, 0xff]), utf16beRaw]);
    fs.writeFileSync(path.join(root, "utf16be.txt"), utf16beBytes);

    const readUtf16be = await executeTool("read_file", { path: "utf16be.txt" }, context);
    assert.equal(readUtf16be.isError, false, readUtf16be.output);
    assert.match(readUtf16be.output, /decoded as utf-16be/);
    assert.match(readUtf16be.output, /Grüße €/);

    const editUtf16be = await executeTool(
      "edit_file",
      { path: "utf16be.txt", old_string: "value = 1", new_string: "value = 2" },
      context,
    );
    assert.equal(editUtf16be.isError, false, editUtf16be.output);
    assert.match(editUtf16be.output, /converted from utf-16be to UTF-8/);
    assert.equal(readFile(root, "utf16be.txt"), "Grüße €\nvalue = 2\n");

    // Large UTF-16 file respects MAX_MODEL_OUTPUT_CHARS output budget.
    const hugeUtf16 = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from(`${"a".repeat(100_000)}\nsecond\n`, "utf16le"),
    ]);
    fs.writeFileSync(path.join(root, "huge-utf16.txt"), hugeUtf16);
    const readHugeUtf16 = await executeTool("read_file", { path: "huge-utf16.txt" }, context);
    assert.equal(readHugeUtf16.isError, false, readHugeUtf16.output);
    assert.ok(readHugeUtf16.output.length <= 48_000, `expected bounded output, got ${readHugeUtf16.output.length}`);
    assert.equal(readHugeUtf16.rawOutput.linesTruncated, true);

    // Shift-JIS WITHOUT 0x81 bytes: "こんにちは\nlimit = 1\n" (hiragana 0x82 xx)
    const sjisKonnichiwa = Buffer.from([
      0x82, 0xb1, 0x82, 0xf1, 0x82, 0xc9, 0x82, 0xbf, 0x82, 0xcd, 0x0a,
      ...Buffer.from("limit = 1\n", "ascii"),
    ]);
    fs.writeFileSync(path.join(root, "konnichiwa.txt"), sjisKonnichiwa);
    const readKonnichiwa = await executeTool("read_file", { path: "konnichiwa.txt" }, context);
    assert.equal(readKonnichiwa.isError, false, readKonnichiwa.output);
    assert.match(readKonnichiwa.output, /decoded as shift_jis/);
    assert.match(readKonnichiwa.output, /こんにちは/);
    const editKonnichiwa = await executeTool(
      "edit_file",
      { path: "konnichiwa.txt", old_string: "limit = 1", new_string: "limit = 2" },
      context,
    );
    assert.equal(editKonnichiwa.isError, false, editKonnichiwa.output);
    assert.match(editKonnichiwa.output, /converted from shift_jis to UTF-8/);
    assert.equal(readFile(root, "konnichiwa.txt"), "こんにちは\nlimit = 2\n");

    // Shift-JIS katakana WITHOUT 0x81 bytes: "テスト\nlimit = 1\n" (0x83 xx)
    const sjisTesuto = Buffer.from([
      0x83, 0x65, 0x83, 0x58, 0x83, 0x67, 0x0a,
      ...Buffer.from("limit = 1\n", "ascii"),
    ]);
    fs.writeFileSync(path.join(root, "tesuto.txt"), sjisTesuto);
    const editTesuto = await executeTool(
      "edit_file",
      { path: "tesuto.txt", old_string: "limit = 1", new_string: "limit = 2" },
      context,
    );
    assert.equal(editTesuto.isError, false, editTesuto.output);
    assert.match(editTesuto.output, /converted from shift_jis to UTF-8/);
    assert.equal(readFile(root, "tesuto.txt"), "テスト\nlimit = 2\n");

    // Windows-1251 Cyrillic: "Привет мир\nlimit = 1\n"
    const win1251Bytes = Buffer.from([
      0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2, 0x20, 0xec, 0xe8, 0xf0, 0x0a,
      ...Buffer.from("limit = 1\n", "ascii"),
    ]);
    fs.writeFileSync(path.join(root, "ru.txt"), win1251Bytes);
    const editRu = await executeTool(
      "edit_file",
      { path: "ru.txt", old_string: "limit = 1", new_string: "limit = 2" },
      context,
    );
    assert.equal(editRu.isError, false, editRu.output);
    assert.match(editRu.output, /converted from windows-1251 to UTF-8/);
    assert.equal(readFile(root, "ru.txt"), "Привет мир\nlimit = 2\n");

    // Outline mode reports legacy encoding note for Windows-1252 TypeScript file.
    const win1252Ts = Buffer.concat([
      Buffer.from("// Gr", "ascii"),
      Buffer.from([0xf6, 0xdf]),
      Buffer.from("e und Pr", "ascii"),
      Buffer.from([0xfc]),
      Buffer.from("fung, Stra", "ascii"),
      Buffer.from([0xdf]),
      Buffer.from("e, 5 ", "ascii"),
      Buffer.from([0x80]),
      Buffer.from("\nexport function greet(): number { return 1; }\n", "ascii"),
    ]);
    fs.writeFileSync(path.join(root, "legacy.ts"), win1252Ts);
    const outlineRes = await executeTool("read_file", { path: "legacy.ts", outline: true }, context);
    assert.equal(outlineRes.isError, false, outlineRes.output);
    assert.match(outlineRes.output, /decoded as windows-1252/);
    assert.equal(outlineRes.rawOutput.encoding, "windows-1252");
  } finally {
    removeDir(root);
  }
});

test("edit tools refuse NUL-free binaries, malformed UTF-16/UTF-32, and ambiguous non-UTF-8 bytes consistently", async () => {
  const root = tempDir("refuse-unsafe-encodings");
  try {
    const context = contextFor(root);

    // NUL-free binary containing control bytes and an ASCII match is refused as binary.
    const nulFreeBin = Buffer.from([0x01, 0x02, 0x03, 0x04, 0xfe, 0xed, 0xfa, 0xce, 0x0a, ...Buffer.from("limit = 1\n", "ascii")]);
    fs.writeFileSync(path.join(root, "nulfree.bin"), nulFreeBin);
    const editNulFree = await executeTool(
      "edit_file",
      { path: "nulfree.bin", old_string: "limit = 1", new_string: "limit = 2" },
      context,
    );
    assert.equal(editNulFree.isError, true);
    assert.match(editNulFree.output, /looks like a binary file/);
    assert.deepEqual(fs.readFileSync(path.join(root, "nulfree.bin")), nulFreeBin);

    // Mixed UTF-8/Latin-1 bytes ("c3 a9 0a e9 0a"): read_file notes unidentifiable non-UTF-8;
    // edit_file, edit_batch, apply_patch, and outline all refuse without touching disk.
    const mixedBytes = Buffer.from([0xc3, 0xa9, 0x0a, 0xe9, 0x0a, ...Buffer.from("limit = 1\n", "ascii")]);
    fs.writeFileSync(path.join(root, "mixed.ts"), mixedBytes);

    const readMixed = await executeTool("read_file", { path: "mixed.ts" }, context);
    assert.equal(readMixed.isError, false, readMixed.output);
    assert.match(readMixed.output, /contains non-UTF-8 bytes \(encoding could not be identified; editing will be refused\)/);
    assert.equal(readMixed.rawOutput.encoding, "unknown");

    const outlineMixed = await executeTool("read_file", { path: "mixed.ts", outline: true }, context);
    assert.equal(outlineMixed.isError, true);
    assert.match(outlineMixed.output, /not valid UTF-8/);
    assert.doesNotMatch(outlineMixed.output, /binary file|nothing was changed/);

    // Single repeated non-ASCII byte (e.g. "mañana mañana mañana mañana" in Windows-1252)
    // is refused rather than misidentified as ISO-8859-2 ("mańana").
    const repeatedByte = Buffer.from([
      0x6d, 0x61, 0xf1, 0x61, 0x6e, 0x61, 0x20,
      0x6d, 0x61, 0xf1, 0x61, 0x6e, 0x61, 0x20,
      0x6d, 0x61, 0xf1, 0x61, 0x6e, 0x61, 0x20,
      0x6d, 0x61, 0xf1, 0x61, 0x6e, 0x61, 0x0a,
      ...Buffer.from("limit = 1\n", "ascii"),
    ]);
    fs.writeFileSync(path.join(root, "manana.txt"), repeatedByte);
    const editManana = await executeTool(
      "edit_file",
      { path: "manana.txt", old_string: "limit = 1", new_string: "limit = 2" },
      context,
    );
    assert.equal(editManana.isError, true);
    assert.match(editManana.output, /not valid UTF-8/);
    assert.deepEqual(fs.readFileSync(path.join(root, "manana.txt")), repeatedByte);

    // Contrived 2-char Windows-1252 sequence ("ƒe ƒX") is not misclassified as Shift-JIS ("テ ス").
    const twoCharSjisLookalike = Buffer.from([0x83, 0x65, 0x20, 0x83, 0x58, 0x0a, ...Buffer.from("limit = 1\n", "ascii")]);
    fs.writeFileSync(path.join(root, "lookalike.txt"), twoCharSjisLookalike);
    const editLookalike = await executeTool(
      "edit_file",
      { path: "lookalike.txt", old_string: "limit = 1", new_string: "limit = 2" },
      context,
    );
    assert.equal(editLookalike.isError, true);
    assert.deepEqual(fs.readFileSync(path.join(root, "lookalike.txt")), twoCharSjisLookalike);

    const editMixed = await executeTool(
      "edit_file",
      { path: "mixed.ts", old_string: "limit = 1", new_string: "limit = 2" },
      context,
    );
    assert.equal(editMixed.isError, true);
    assert.match(editMixed.output, /not valid UTF-8/);
    assert.deepEqual(fs.readFileSync(path.join(root, "mixed.ts")), mixedBytes);

    const batchMixed = await executeTool(
      "edit_batch",
      { edits: [{ path: "mixed.ts", old_string: "limit = 1", new_string: "limit = 2" }] },
      context,
    );
    assert.equal(batchMixed.isError, true);
    assert.match(batchMixed.output, /not valid UTF-8/);
    assert.deepEqual(fs.readFileSync(path.join(root, "mixed.ts")), mixedBytes);

    const patchMixed = await executeTool(
      "apply_patch",
      { patch: ["--- a/mixed.ts", "+++ b/mixed.ts", "@@ -3 +3 @@", "-limit = 1", "+limit = 2", ""].join("\n") },
      context,
    );
    assert.equal(patchMixed.isError, true);
    assert.match(patchMixed.output, /not valid UTF-8/);
    assert.deepEqual(fs.readFileSync(path.join(root, "mixed.ts")), mixedBytes);

    // Odd-length UTF-16 LE BOM is rejected as binary and left untouched.
    const badUtf16 = Buffer.from([0xff, 0xfe, 0x41]);
    fs.writeFileSync(path.join(root, "bad-utf16.bin"), badUtf16);
    const editBadUtf16 = await executeTool(
      "edit_file",
      { path: "bad-utf16.bin", old_string: "A", new_string: "B" },
      context,
    );
    assert.equal(editBadUtf16.isError, true);
    assert.match(editBadUtf16.output, /looks like a binary file/);
    assert.deepEqual(fs.readFileSync(path.join(root, "bad-utf16.bin")), badUtf16);

    // UTF-16 LE containing embedded NUL code unit (0x00 0x00) is rejected as binary.
    const utf16WithNul = Buffer.from([0xff, 0xfe, 0x41, 0x00, 0x00, 0x00, 0x42, 0x00]);
    fs.writeFileSync(path.join(root, "utf16-nul.bin"), utf16WithNul);
    const editUtf16Nul = await executeTool(
      "edit_file",
      { path: "utf16-nul.bin", old_string: "A", new_string: "B" },
      context,
    );
    assert.equal(editUtf16Nul.isError, true);
    assert.match(editUtf16Nul.output, /looks like a binary file/);
    assert.deepEqual(fs.readFileSync(path.join(root, "utf16-nul.bin")), utf16WithNul);

    // UTF-32 LE BOM (FF FE 00 00) is rejected as binary rather than misclassified as UTF-16 LE.
    const utf32Le = Buffer.from([0xff, 0xfe, 0x00, 0x00, 0x41, 0x00, 0x00, 0x00]);
    fs.writeFileSync(path.join(root, "utf32le.bin"), utf32Le);
    const editUtf32 = await executeTool(
      "edit_file",
      { path: "utf32le.bin", old_string: "A", new_string: "B" },
      context,
    );
    assert.equal(editUtf32.isError, true);
    assert.match(editUtf32.output, /looks like a binary file/);
    assert.deepEqual(fs.readFileSync(path.join(root, "utf32le.bin")), utf32Le);
  } finally {
    removeDir(root);
  }
});

test("edit_file and edit_batch preserve CRLF without doubling CR or blocking explicit CRLF-to-LF edits", async () => {
  const root = tempDir("crlf-multiline");
  try {
    const context = contextFor(root);

    writeFile(root, "win.txt", "alpha\r\nbeta\r\ngamma\r\n");
    const editRes = await executeTool(
      "edit_file",
      { path: "win.txt", old_string: "beta", new_string: "beta1\nbeta2\nbeta3" },
      context,
    );
    assert.equal(editRes.isError, false, editRes.output);
    assert.equal(readFile(root, "win.txt"), "alpha\r\nbeta1\r\nbeta2\r\nbeta3\r\ngamma\r\n");

    // Match starting with \n right after \r must not produce \r\r\n.
    writeFile(root, "boundary.txt", "alpha\r\nbeta\r\ngamma\r\n");
    const boundaryRes = await executeTool(
      "edit_file",
      { path: "boundary.txt", old_string: "\nbeta", new_string: "\nbeta\nextra" },
      context,
    );
    assert.equal(boundaryRes.isError, false, boundaryRes.output);
    assert.equal(readFile(root, "boundary.txt"), "alpha\r\nbeta\r\nextra\r\ngamma\r\n");

    // Explicit CRLF-to-LF edit must actually change the line ending instead of becoming a no-op.
    writeFile(root, "to-lf.txt", "alpha\r\nbeta\r\n");
    const toLfRes = await executeTool(
      "edit_file",
      { path: "to-lf.txt", old_string: "beta\r\n", new_string: "beta\n" },
      context,
    );
    assert.equal(toLfRes.isError, false, toLfRes.output);
    assert.equal(readFile(root, "to-lf.txt"), "alpha\r\nbeta\n");

    writeFile(root, "win-batch.txt", "one\r\ntwo\r\nthree\r\n");
    const batchRes = await executeTool(
      "edit_batch",
      {
        edits: [
          { path: "win-batch.txt", old_string: "two", new_string: "twoA\ntwoB" },
          { path: "win-batch.txt", old_string: "three", new_string: "threeA\nthreeB" },
        ],
      },
      context,
    );
    assert.equal(batchRes.isError, false, batchRes.output);
    assert.equal(readFile(root, "win-batch.txt"), "one\r\ntwoA\r\ntwoB\r\nthreeA\r\nthreeB\r\n");

    // Match ending with \r right before \n must not produce \r\n\n.
    writeFile(root, "trailing-boundary.txt", "alpha\r\nbeta\r\ngamma\r\n");
    const trailingRes = await executeTool(
      "edit_file",
      { path: "trailing-boundary.txt", old_string: "beta\r", new_string: "betaX\n" },
      context,
    );
    assert.equal(trailingRes.isError, false, trailingRes.output);
    assert.equal(readFile(root, "trailing-boundary.txt"), "alpha\r\nbetaX\r\ngamma\r\n");

    // Explicit \r\n insertion in an LF file must not drop the following \n.
    writeFile(root, "lf-explicit-crlf.txt", "hello\nworld\n");
    const lfExplicitRes = await executeTool(
      "edit_file",
      { path: "lf-explicit-crlf.txt", old_string: "hello", new_string: "HELLO\r\n" },
      context,
    );
    assert.equal(lfExplicitRes.isError, false, lfExplicitRes.output);
    assert.equal(readFile(root, "lf-explicit-crlf.txt"), "HELLO\r\n\nworld\n");

    // Batch converting CRLF to LF then inserting a multiline replacement keeps LF.
    writeFile(root, "batch-to-lf.txt", "alpha\r\nbeta\r\n");
    const batchToLfRes = await executeTool(
      "edit_batch",
      {
        edits: [
          { path: "batch-to-lf.txt", old_string: "\r\n", new_string: "\n", replace_all: true },
          { path: "batch-to-lf.txt", old_string: "beta", new_string: "beta1\nbeta2" },
        ],
      },
      context,
    );
    assert.equal(batchToLfRes.isError, false, batchToLfRes.output);
    assert.equal(readFile(root, "batch-to-lf.txt"), "alpha\nbeta1\nbeta2\n");

    // Already-mixed files are not rewritten to CRLF.
    writeFile(root, "mixed.txt", "one\r\ntwo\nthree\r\n");
    const mixedRes = await executeTool(
      "edit_file",
      { path: "mixed.txt", old_string: "two", new_string: "twoA\ntwoB" },
      context,
    );
    assert.equal(mixedRes.isError, false, mixedRes.output);
    assert.equal(readFile(root, "mixed.txt"), "one\r\ntwoA\ntwoB\nthree\r\n");
  } finally {
    removeDir(root);
  }
});

test("apply_patch rejects unsupported operations instead of silently skipping them when mixed with valid edits", async () => {
  const root = tempDir("apply-patch-unsupported");
  try {
    writeFile(root, "valid.txt", "before\n");
    writeFile(root, "old-name.txt", "unchanged\n");
    writeFile(root, "empty-del.txt", "");
    const context = contextFor(root);

    const validEdit = [
      "diff --git a/valid.txt b/valid.txt",
      "index 1111111..2222222 100644",
      "--- a/valid.txt",
      "+++ b/valid.txt",
      "@@ -1 +1 @@",
      "-before",
      "+after",
    ].join("\n");

    const cases = [
      {
        name: "pure rename before valid edit",
        patch: [
          "diff --git a/old-name.txt b/new-name.txt",
          "similarity index 100%",
          "rename from old-name.txt",
          "rename to new-name.txt",
          validEdit,
          "",
        ].join("\n"),
        expect: /renames are not supported/i,
      },
      {
        name: "pure rename after valid edit",
        patch: [
          validEdit,
          "diff --git a/old-name.txt b/new-name.txt",
          "similarity index 100%",
          "rename from old-name.txt",
          "rename to new-name.txt",
          "",
        ].join("\n"),
        expect: /renames are not supported/i,
      },
      {
        name: "new empty file mixed with valid edit",
        patch: [
          validEdit,
          "diff --git a/new-empty.txt b/new-empty.txt",
          "new file mode 100644",
          "index 0000000..e69de29",
          "",
        ].join("\n"),
        expect: /empty file new-empty\.txt/i,
      },
      {
        name: "deleted empty file mixed with valid edit",
        patch: [
          "diff --git a/empty-del.txt b/empty-del.txt",
          "deleted file mode 100644",
          "index e69de29..0000000",
          validEdit,
          "",
        ].join("\n"),
        expect: /delete empty file empty-del\.txt/i,
      },
      {
        name: "binary patch mixed with valid edit",
        patch: [
          validEdit,
          "diff --git a/img.bin b/img.bin",
          "index 1111111..2222222 100644",
          "Binary files a/img.bin and b/img.bin differ",
          "",
        ].join("\n"),
        expect: /binary patches are not supported/i,
      },
      {
        name: "mode-only change mixed with valid edit",
        patch: [
          validEdit,
          "diff --git a/run.sh b/run.sh",
          "old mode 100644",
          "new mode 100755",
          "",
        ].join("\n"),
        expect: /mode changes are not supported/i,
      },
      {
        name: "mode change with content hunk",
        patch: [
          "diff --git a/valid.txt b/valid.txt",
          "old mode 100644",
          "new mode 100755",
          "index 1111111..2222222",
          "--- a/valid.txt",
          "+++ b/valid.txt",
          "@@ -1 +1 @@",
          "-before",
          "+after",
          "",
        ].join("\n"),
        expect: /mode changes are not supported/i,
      },
      {
        name: "new symlink with content hunk",
        patch: [
          "diff --git a/link.txt b/link.txt",
          "new file mode 120000",
          "index 0000000..1111111",
          "--- /dev/null",
          "+++ b/link.txt",
          "@@ -0,0 +1 @@",
          "+valid.txt",
          "\\ No newline at end of file",
          "",
        ].join("\n"),
        expect: /symlinks are not supported/i,
      },
      {
        name: "copy section mixed with valid edit",
        patch: [
          validEdit,
          "diff --git a/valid.txt b/copied.txt",
          "similarity index 100%",
          "copy from valid.txt",
          "copy to copied.txt",
          "",
        ].join("\n"),
        expect: /copies are not supported/i,
      },
      {
        name: "GIT binary patch mixed with valid edit",
        patch: [
          validEdit,
          "diff --git a/bin.dat b/bin.dat",
          "index 1111111..2222222 100644",
          "GIT binary patch",
          "literal 0",
          "HcmV?d00001",
          "",
        ].join("\n"),
        expect: /binary patches are not supported/i,
      },
      {
        name: "new empty file metadata followed by plain edit header",
        patch: [
          "diff --git a/empty.txt b/empty.txt",
          "new file mode 100644",
          "index 0000000..e69de29",
          "--- a/valid.txt",
          "+++ b/valid.txt",
          "@@ -1 +1 @@",
          "-before",
          "+after",
          "",
        ].join("\n"),
        expect: /empty file empty\.txt/i,
      },
      {
        name: "new empty file metadata followed by /dev/null header for a different file",
        patch: [
          "diff --git a/empty.txt b/empty.txt",
          "new file mode 100644",
          "index 0000000..e69de29",
          "--- /dev/null",
          "+++ b/other.txt",
          "@@ -0,0 +1 @@",
          "+hello",
          "",
        ].join("\n"),
        expect: /empty file empty\.txt/i,
      },
      {
        name: "symlink modification via index 120000",
        patch: [
          "diff --git a/valid.txt b/valid.txt",
          "index 1111111..2222222 120000",
          "--- a/valid.txt",
          "+++ b/valid.txt",
          "@@ -1 +1 @@",
          "-before",
          "+after",
          "",
        ].join("\n"),
        expect: /symlinks are not supported/i,
      },
      {
        name: "new executable file mode 100755",
        patch: [
          "diff --git a/run.sh b/run.sh",
          "new file mode 100755",
          "index 0000000..1111111",
          "--- /dev/null",
          "+++ b/run.sh",
          "@@ -0,0 +1 @@",
          "+#!/bin/sh",
          "",
        ].join("\n"),
        expect: /mode 100755 is not supported/i,
      },
      {
        name: "mismatched diff --git vs ---/+++ headers",
        patch: [
          "diff --git a/other.txt b/other.txt",
          "index 1111111..2222222 100644",
          "--- a/valid.txt",
          "+++ b/valid.txt",
          "@@ -1 +1 @@",
          "-before",
          "+after",
          "",
        ].join("\n"),
        expect: /header mismatch/i,
      },
      {
        name: "new file mode on same path with non-/dev/null --- header",
        patch: [
          "diff --git a/valid.txt b/valid.txt",
          "new file mode 100644",
          "index 0000000..2222222",
          "--- a/valid.txt",
          "+++ b/valid.txt",
          "@@ -1 +1 @@",
          "-before",
          "+after",
          "",
        ].join("\n"),
        expect: /header mismatch/i,
      },
    ];

    for (const tc of cases) {
      const res = await executeTool("apply_patch", { patch: tc.patch }, context);
      assert.equal(res.isError, true, `${tc.name} should be rejected`);
      assert.match(res.output, tc.expect, `${tc.name} should name the reason`);
      assert.equal(readFile(root, "valid.txt"), "before\n", `${tc.name} must not apply partial edits`);
    }

    // Valid diff for a file path containing " b/" is accepted.
    writeFile(root, "foo b/bar.txt", "before\n");
    const spacePatch = [
      "diff --git a/foo b/bar.txt b/foo b/bar.txt",
      "index 1111111..2222222 100644",
      "--- a/foo b/bar.txt",
      "+++ b/foo b/bar.txt",
      "@@ -1 +1 @@",
      "-before",
      "+after",
      "",
    ].join("\n");
    const spaceRes = await executeTool("apply_patch", { patch: spacePatch }, context);
    assert.equal(spaceRes.isError, false, spaceRes.output);
    assert.equal(readFile(root, "foo b/bar.txt"), "after\n");
  } finally {
    removeDir(root);
  }
});
