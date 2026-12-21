import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { describeToolCall, executeTool } from "../dist/tools.js";
import { Workspace } from "../dist/workspace.js";
import { compilePathGlob, walkGitIgnoredFiles } from "../dist/gitignore.js";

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

test("escaped gitignore characters exclude literal names without excluding similar files", async () => {
  const root = tempDir("gitignore-escaped");
  try {
    writeFile(root, ".gitignore", "foo\\ bar.txt\nliteral\\[x\\].txt\n\\!important.txt\n");
    for (const file of ["foo bar.txt", "foo bbar.txt", "literal[x].txt", "literalx.txt", "!important.txt"]) {
      writeFile(root, file, "needle\n");
    }
    const names = [];
    for await (const entry of walkGitIgnoredFiles(root, { root })) names.push(entry.relativePath);
    assert.ok(names.includes("foo bbar.txt"));
    assert.ok(names.includes("literalx.txt"));
    assert.ok(!names.includes("foo bar.txt"));
    assert.ok(!names.includes("literal[x].txt"));
    assert.ok(!names.includes("!important.txt"));
    const search = await executeTool("search_files", { pattern: "needle" }, {
      workspace: new Workspace(root),
      config: { shellTimeoutMs: 5000, webSearchUrl: "" },
      signal: new AbortController().signal,
    });
    assert.match(search.output, /foo bbar\.txt/);
    assert.doesNotMatch(search.output, /foo bar\.txt/);
  } finally {
    removeDir(root);
  }
});

test("search_files and glob honor root, nested, and git exclude ignore rules", async () => {
  const root = tempDir("gitignore-search");
  try {
    writeFile(root, ".gitignore", "*.log\n!important.log\ngenerated/\nignoreddir/\n");
    writeFile(root, "nested/.gitignore", "*.tmp\n!keep.tmp\n");
    writeFile(root, ".git/info/exclude", "excluded-by-info.ts\n");
    writeFile(root, "keep.ts", "needle keep\n");
    writeFile(root, "skip.log", "needle skip\n");
    writeFile(root, "important.log", "needle important\n");
    writeFile(root, "excluded-by-info.ts", "needle info exclude\n");
    writeFile(root, "generated/out.ts", "needle generated\n");
    writeFile(root, "ignoreddir/pkg/inside.ts", "needle inside ignored\n");
    writeFile(root, "nested/keep.tmp", "needle keep tmp\n");
    writeFile(root, "nested/drop.tmp", "needle drop tmp\n");
    writeFile(root, "nested/deep/file.ts", "needle deep\n");

    const workspace = new Workspace(root);
    const context = {
      workspace,
      config: { shellTimeoutMs: 5000, webSearchUrl: "" },
      signal: new AbortController().signal,
    };

    const search = await executeTool("search_files", { pattern: "needle" }, context);
    assert.equal(search.isError, false);
    assert.match(search.output, /keep\.ts:1: needle keep/);
    assert.match(search.output, /important\.log:1: needle important/);
    assert.match(search.output, /nested[\\/]keep\.tmp:1: needle keep tmp/);
    assert.match(search.output, /nested[\\/]deep[\\/]file\.ts:1: needle deep/);
    assert.doesNotMatch(search.output, /skip\.log/);
    assert.doesNotMatch(search.output, /excluded-by-info\.ts/);
    assert.doesNotMatch(search.output, /generated/);
    assert.doesNotMatch(search.output, /ignoreddir/);
    assert.doesNotMatch(search.output, /drop\.tmp/);

    const nestedSearch = await executeTool(
      "search_files",
      { pattern: "needle", path: "nested" },
      context,
    );
    assert.equal(nestedSearch.isError, false);
    assert.match(nestedSearch.output, /keep\.tmp:1: needle keep tmp/);
    assert.match(nestedSearch.output, /deep[\\/]file\.ts:1: needle deep/);
    assert.doesNotMatch(nestedSearch.output, /drop\.tmp/);

    const allTs = await executeTool("glob", { pattern: "**/*.ts" }, context);
    assert.equal(allTs.isError, false);
    assert.match(allTs.output, /keep\.ts/);
    assert.match(allTs.output, /nested[\\/]deep[\\/]file\.ts/);
    assert.doesNotMatch(allTs.output, /excluded-by-info\.ts/);
    assert.doesNotMatch(allTs.output, /generated[\\/]out\.ts/);
    assert.doesNotMatch(allTs.output, /ignoreddir[\\/]pkg[\\/]inside\.ts/);

    const logs = await executeTool("glob", { pattern: "*.log" }, context);
    assert.equal(logs.isError, false);
    assert.match(logs.output, /important\.log/);
    assert.doesNotMatch(logs.output, /skip\.log/);

    const nestedGlob = await executeTool(
      "glob",
      { pattern: "**/*.{ts,tmp}", path: "nested" },
      context,
    );
    assert.equal(nestedGlob.isError, false);
    assert.match(nestedGlob.output, /keep\.tmp/);
    assert.match(nestedGlob.output, /deep[\\/]file\.ts/);
    assert.doesNotMatch(nestedGlob.output, /drop\.tmp/);

    const limited = await executeTool("glob", { pattern: "**/*", limit: 1 }, context);
    assert.equal(limited.isError, false);
    assert.match(limited.output, /stopped at 1 matches/);
    assert.equal(limited.rawOutput.truncated, true);
    assert.equal(limited.rawOutput.files.length, 1);

    const descriptor = describeToolCall("glob", { pattern: "**/*.ts" }, workspace);
    assert.equal(descriptor.kind, "search");
    assert.equal(descriptor.requiresPermission, false);
    const emptyPattern = await executeTool("glob", { pattern: "" }, context);
    assert.equal(emptyPattern.isError, true);
  } finally {
    removeDir(root);
  }
});

test("compilePathGlob fast paths match standard patterns and reject line breaks or slash crossings", () => {
  const anyTs = compilePathGlob("**/*.ts");
  assert.equal(anyTs.test("a.ts"), true);
  assert.equal(anyTs.test("src/nested/a.ts"), true);
  assert.equal(anyTs.test("src/a.tsx"), false);
  assert.equal(anyTs.test("src\n/a.ts"), false);
  assert.equal(anyTs.test("name\u2028.ts"), true);
  assert.equal(anyTs.test("src/name\u2028.ts"), true);
  assert.equal(anyTs.test("src\u2028/a.ts"), false);

  const scopedTs = compilePathGlob("src/**/*.ts");
  assert.equal(scopedTs.test("src/a.ts"), true);
  assert.equal(scopedTs.test("src/deep/b.ts"), true);
  assert.equal(scopedTs.test("lib/a.ts"), false);
  assert.equal(scopedTs.test("src/deep\n/b.ts"), false);

  const rootLog = compilePathGlob("*.log");
  assert.equal(rootLog.test("app.log"), true);
  assert.equal(rootLog.test("dir/app.log"), false);

  const dirMatch = compilePathGlob("**/node_modules");
  assert.equal(dirMatch.test("node_modules"), true);
  assert.equal(dirMatch.test("pkg/node_modules"), true);
  assert.equal(dirMatch.test("pkg/my_node_modules"), false);
  assert.equal(dirMatch.test("pkg\n/node_modules"), false);

  const basePref = compilePathGlob("**/test_*.ts");
  assert.equal(basePref.test("test_one.ts"), true);
  assert.equal(basePref.test("a/b/test_two.ts"), true);
  assert.equal(basePref.test("a/test_dir/other.ts"), false);
});
