import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { describeToolCall, executeTool } from "../dist/tools.js";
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
