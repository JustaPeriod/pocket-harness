import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { buildSystemPrompt } from "../dist/prompt.js";
import {
  TOOL_DEFINITIONS,
  ToolInputError,
  describeToolCall,
  executeTool,
} from "../dist/tools.js";
import { Workspace } from "../dist/workspace.js";

function tempDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `pocket-harness-${name}-`));
}

function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

function git(cwd, args, allowFailure = false) {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (error) {
    if (allowFailure) return error.stdout?.toString() ?? "";
    throw error;
  }
}

function contextFor(workspace) {
  return {
    workspace,
    config: { shellTimeoutMs: 10_000, webSearchUrl: "" },
    signal: new AbortController().signal,
  };
}

test("inspect_git validates inputs and reads revisions, diffs, and merge conflicts", async () => {
  const root = tempDir("inspect-git");
  const nonRepo = tempDir("inspect-git-nonrepo");
  try {
    git(root, ["init", "-b", "main"]);
    git(root, ["config", "user.name", "Test User"]);
    git(root, ["config", "user.email", "test@example.com"]);

    fs.writeFileSync(path.join(root, "app.txt"), "line 1\nshared base\nline 3\nline 4\nline 5\n");
    fs.writeFileSync(path.join(root, "removed.txt"), "old content\n");
    fs.writeFileSync(path.join(root, "blob.bin"), Buffer.from([0x00, 0x01, 0x02, 0xff]));
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "initial"]);

    // Create feature branch with conflicting change
    git(root, ["checkout", "-b", "feature"]);
    fs.writeFileSync(path.join(root, "app.txt"), "line 1\nfeature change\nline 3\nline 4\nline 5\n");
    git(root, ["add", "app.txt"]);
    git(root, ["commit", "-m", "feature edit"]);

    // Back on main: make conflicting edit + delete removed.txt
    git(root, ["checkout", "main"]);
    fs.writeFileSync(path.join(root, "app.txt"), "line 1\nmain change\nline 3\nline 4\nline 5\n");
    fs.rmSync(path.join(root, "removed.txt"));
    git(root, ["add", "-A"]);
    git(root, ["commit", "-m", "main edit"]);

    const workspace = new Workspace(root);
    const context = contextFor(workspace);

    assert.ok(TOOL_DEFINITIONS.some((tool) => tool.function.name === "inspect_git"));

    // Descriptor & validation
    const showDesc = describeToolCall("inspect_git", { action: "show", path: "app.txt", rev: "HEAD" }, workspace);
    assert.equal(showDesc.kind, "read");
    assert.equal(showDesc.requiresPermission, false);
    assert.match(showDesc.title, /Git show app\.txt @ HEAD/);

    assert.throws(
      () => describeToolCall("inspect_git", { action: "show", path: "app.txt", rev: "--output=pwn" }, workspace),
      ToolInputError,
    );
    assert.throws(
      () => describeToolCall("inspect_git", { action: "show", path: "app.txt", rev: "HEAD:other.txt" }, workspace),
      ToolInputError,
    );
    assert.throws(
      () => describeToolCall("inspect_git", { action: "show", rev: "HEAD" }, workspace),
      ToolInputError,
    );
    assert.throws(
      () => describeToolCall("inspect_git", { action: "diff", staged: true, rev_b: "feature" }, workspace),
      ToolInputError,
    );
    assert.throws(
      () => describeToolCall("inspect_git", { action: "conflicts", rev: "HEAD" }, workspace),
      ToolInputError,
    );

    // action: "show" on current branch, feature branch, deleted file, paging, and binary rejection
    const showFeature = await executeTool(
      "inspect_git",
      { action: "show", path: "app.txt", rev: "feature", offset: 2, limit: 2 },
      context,
    );
    assert.equal(showFeature.isError, false, showFeature.output);
    assert.match(showFeature.output, /lines 2-3 of 5/);
    assert.match(showFeature.output, /2 \| feature change/);
    assert.match(showFeature.output, /3 \| line 3/);

    const showDeleted = await executeTool(
      "inspect_git",
      { action: "show", path: "removed.txt", rev: "HEAD~1" },
      context,
    );
    assert.equal(showDeleted.isError, false, showDeleted.output);
    assert.match(showDeleted.output, /1 \| old content/);

    const showBinary = await executeTool(
      "inspect_git",
      { action: "show", path: "blob.bin", rev: "HEAD" },
      context,
    );
    assert.equal(showBinary.isError, true);
    assert.match(showBinary.output, /binary file/);

    // action: "diff" between revisions, stat_only, and staged
    const revDiff = await executeTool(
      "inspect_git",
      { action: "diff", rev: "main", rev_b: "feature", path: "app.txt" },
      context,
    );
    assert.equal(revDiff.isError, false, revDiff.output);
    assert.match(revDiff.output, /-main change/);
    assert.match(revDiff.output, /\+feature change/);

    const statDiff = await executeTool(
      "inspect_git",
      { action: "diff", rev: "main", rev_b: "feature", stat_only: true },
      context,
    );
    assert.equal(statDiff.isError, false, statDiff.output);
    assert.match(statDiff.output, /app\.txt/);
    assert.match(statDiff.output, /removed\.txt/);

    // Literal filenames containing git pathspec metacharacters (e.g. [id].txt) work accurately
    fs.writeFileSync(path.join(root, "[id].txt"), "before\n");
    fs.writeFileSync(path.join(root, "i.txt"), "unrelated\n");
    git(root, ["add", "[id].txt", "i.txt"]);
    git(root, ["commit", "-m", "add bracket filename"]);
    fs.writeFileSync(path.join(root, "[id].txt"), "after\n");
    fs.writeFileSync(path.join(root, "i.txt"), "changed unrelated\n");
    const literalDiff = await executeTool(
      "inspect_git",
      { action: "diff", rev: "HEAD", path: "[id].txt" },
      context,
    );
    assert.equal(literalDiff.isError, false, literalDiff.output);
    assert.match(literalDiff.output, /-before/);
    assert.match(literalDiff.output, /\+after/);
    assert.doesNotMatch(literalDiff.output, /changed unrelated/);
    git(root, ["checkout", "--", "[id].txt", "i.txt"]);

    // Trigger a real merge conflict
    git(root, ["merge", "feature"], true);

    const conflictList = await executeTool("inspect_git", { action: "conflicts" }, context);
    assert.equal(conflictList.isError, false, conflictList.output);
    assert.match(conflictList.output, /Conflicted files \(1\)/);
    assert.match(conflictList.output, /In progress: merge/);
    assert.match(conflictList.output, /- app\.txt/);
    assert.deepEqual(conflictList.rawOutput.files, ["app.txt"]);
    assert.deepEqual(conflictList.rawOutput.inProgress, ["merge"]);

    const conflictHunks = await executeTool(
      "inspect_git",
      { action: "conflicts", path: "app.txt" },
      context,
    );
    assert.equal(conflictHunks.isError, false, conflictHunks.output);
    assert.match(conflictHunks.output, /1 conflict hunk\(s\)/);
    assert.match(conflictHunks.output, /<<<<<<< HEAD/);
    assert.match(conflictHunks.output, /main change/);
    assert.match(conflictHunks.output, /feature change/);
    assert.match(conflictHunks.output, />>>>>>> feature/);

    // Read MERGE_HEAD version during conflict
    const showMergeHead = await executeTool(
      "inspect_git",
      { action: "show", path: "app.txt", rev: "MERGE_HEAD" },
      context,
    );
    assert.equal(showMergeHead.isError, false, showMergeHead.output);
    assert.match(showMergeHead.output, /feature change/);

    // Directory path on action "show" is rejected cleanly
    fs.mkdirSync(path.join(root, "sub"), { recursive: true });
    fs.writeFileSync(path.join(root, "sub", "nested.txt"), "nested\n");
    git(root, ["merge", "--abort"]);
    git(root, ["add", "sub/nested.txt"]);
    git(root, ["commit", "-m", "add subdir"]);
    const showDir = await executeTool(
      "inspect_git",
      { action: "show", path: "sub", rev: "HEAD" },
      context,
    );
    assert.equal(showDir.isError, true);
    assert.match(showDir.output, /is a directory, not a file/);

    // Custom 3-char conflict markers are detected
    fs.writeFileSync(
      path.join(root, "custom-conflict.txt"),
      "top\n<<< ours\na\n===\nb\n>>> theirs\nbottom\n",
    );
    const customConflicts = await executeTool(
      "inspect_git",
      { action: "conflicts", path: "custom-conflict.txt" },
      context,
    );
    assert.equal(customConflicts.isError, false, customConflicts.output);
    assert.match(customConflicts.output, /1 conflict hunk\(s\)/);
    assert.match(customConflicts.output, /<<< ours/);

    // Clean error outside a git repository
    const nonRepoResult = await executeTool(
      "inspect_git",
      { action: "conflicts" },
      contextFor(new Workspace(nonRepo)),
    );
    assert.equal(nonRepoResult.isError, true);
    assert.match(nonRepoResult.output, /not a git repository/i);

    // System prompt mentions inspect_git unless disabled
    assert.match(buildSystemPrompt(workspace), /inspect_git/);
    assert.doesNotMatch(
      buildSystemPrompt(workspace, undefined, { disabledTools: ["inspect_git"] }),
      /inspect_git/,
    );
  } finally {
    removeDir(root);
    removeDir(nonRepo);
  }
});
