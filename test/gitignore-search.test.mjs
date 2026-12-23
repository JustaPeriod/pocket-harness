import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { describeToolCall, executeTool } from "../dist/tools.js";
import { Workspace } from "../dist/workspace.js";
import { compilePathGlob, extractGlobDirectoryPrefix, walkGitIgnoredFiles } from "../dist/gitignore.js";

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
    assert.match(search.output, /keep\.ts\n1: needle keep/);
    assert.match(search.output, /important\.log\n1: needle important/);
    assert.match(search.output, /nested[\\/]keep\.tmp\n1: needle keep tmp/);
    assert.match(search.output, /nested[\\/]deep[\\/]file\.ts\n1: needle deep/);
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
    assert.match(nestedSearch.output, /keep\.tmp\n1: needle keep tmp/);
    assert.match(nestedSearch.output, /deep[\\/]file\.ts\n1: needle deep/);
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

test("compilePathGlob fast paths match standard patterns and reject line breaks or slash crossings", async () => {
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

  assert.equal(extractGlobDirectoryPrefix("src/components/**/*.tsx"), "src/components");
  assert.equal(extractGlobDirectoryPrefix("./src/foo*.ts"), "src");
  assert.equal(extractGlobDirectoryPrefix("src/{a,b}/*.ts"), "src");
  assert.equal(extractGlobDirectoryPrefix("**/*.ts"), undefined);
  assert.equal(extractGlobDirectoryPrefix("{src,lib}/**/*.ts"), undefined);
  assert.equal(extractGlobDirectoryPrefix("../src/*.ts"), undefined);
  assert.equal(extractGlobDirectoryPrefix("*.ts"), undefined);
});

test("glob and search_files narrow traversal to literal directory prefixes and preserve order across parallel directory prefetch", async () => {
  const root = tempDir("narrow-and-prefetch");
  try {
    writeFile(root, ".gitignore", "target/ignored.txt\n");
    for (let i = 0; i < 20; i++) {
      writeFile(root, `other/dir_${String(i).padStart(2, "0")}/file.txt`, `needle ${i}\n`);
    }
    writeFile(root, "target/a/one.txt", "needle one\n");
    writeFile(root, "target/b/two.txt", "needle two\n");
    writeFile(root, "target/ignored.txt", "needle ignored\n");

    const workspace = new Workspace(root);
    const context = { workspace, signal: new AbortController().signal };

    const globRes = await executeTool("glob", { pattern: "target/**/*.txt" }, context);
    assert.equal(globRes.isError, false);
    assert.deepEqual(globRes.rawOutput.files, [
      path.join("target", "a", "one.txt"),
      path.join("target", "b", "two.txt"),
    ]);
    // Narrowed walk only visits files under target/, not the 20 files under other/.
    assert.equal(globRes.rawOutput.visitedFiles, 2);

    const searchRes = await executeTool(
      "search_files",
      { pattern: "needle", literal: true, include: "target/**/*.txt", output_mode: "files" },
      context,
    );
    assert.equal(searchRes.isError, false);
    assert.deepEqual(searchRes.rawOutput.files, [
      path.join("target", "a", "one.txt"),
      path.join("target", "b", "two.txt"),
    ]);
    assert.equal(searchRes.rawOutput.visitedFiles, 2);

    const missingRes = await executeTool("glob", { pattern: "nonexistent/**/*.txt" }, context);
    assert.equal(missingRes.isError, false);
    assert.deepEqual(missingRes.rawOutput.files, []);
    assert.equal(missingRes.rawOutput.visitedFiles, 0);

    // Parallel sibling directory prefetch must still yield exact sorted order across 20 sibling dirs.
    const allOther = await executeTool("glob", { pattern: "other/**/*.txt" }, context);
    assert.equal(allOther.isError, false);
    assert.deepEqual(
      allOther.rawOutput.files,
      Array.from({ length: 20 }, (_, i) => path.join("other", `dir_${String(i).padStart(2, "0")}`, "file.txt")),
    );

    // Literal prefixes must never expose .git contents or bypass ignore rules via different casing.
    writeFile(root, ".git/config", "secret-git-config\n");
    writeFile(root, "nested/.git/config", "nested-git-config\n");
    writeFile(root, ".gitignore", "target/ignored.txt\nSECRET/\n");
    writeFile(root, "SECRET/a.txt", "classified\n");

    const gitGlob = await executeTool("glob", { pattern: ".git/**/*" }, context);
    assert.equal(gitGlob.isError, false);
    assert.deepEqual(gitGlob.rawOutput.files, []);

    const nestedGitSearch = await executeTool(
      "search_files",
      { pattern: "nested-git-config", literal: true, include: "nested/.git/**/*", output_mode: "files" },
      context,
    );
    assert.equal(nestedGitSearch.isError, false);
    assert.deepEqual(nestedGitSearch.rawOutput.files, []);

    const caseMismatchGlob = await executeTool("glob", { pattern: "secret/*.txt" }, context);
    assert.equal(caseMismatchGlob.isError, false);
    assert.deepEqual(caseMismatchGlob.rawOutput.files, []);

    const caseMismatchSearch = await executeTool(
      "search_files",
      { pattern: "classified", literal: true, include: "secret/*.txt", output_mode: "files" },
      context,
    );
    assert.equal(caseMismatchSearch.isError, false);
    assert.deepEqual(caseMismatchSearch.rawOutput.files, []);
  } finally {
    removeDir(root);
  }
});

test("search_files and glob explicitly report when a directly named path is ignored by .gitignore", async () => {
  const root = tempDir("gitignore-named-path");
  try {
    writeFile(root, ".gitignore", "*.log\n!keep.log\nnode_modules/\n");
    writeFile(root, "app.log", "secret needle\n");
    writeFile(root, "keep.log", "visible needle\n");
    writeFile(root, "node_modules/pkg/index.js", "dep needle\n");
    writeFile(root, "src/ok.ts", "ok needle\n");

    const workspace = new Workspace(root);
    const context = {
      workspace,
      config: { shellTimeoutMs: 5000, webSearchUrl: "" },
      signal: new AbortController().signal,
    };

    // Ignored file named directly in search_files.
    const ignoredFileSearch = await executeTool(
      "search_files",
      { pattern: "needle", path: "app.log" },
      context,
    );
    assert.equal(ignoredFileSearch.isError, false);
    assert.equal(ignoredFileSearch.rawOutput.complete, false);
    assert.ok(ignoredFileSearch.rawOutput.incompleteReasons.includes("ignored_path"));
    assert.match(ignoredFileSearch.output, /git-ignored and was not searched/i);

    // Ignored directory named directly in search_files.
    const ignoredDirSearch = await executeTool(
      "search_files",
      { pattern: "needle", path: "node_modules" },
      context,
    );
    assert.equal(ignoredDirSearch.isError, false);
    assert.equal(ignoredDirSearch.rawOutput.complete, false);
    assert.ok(ignoredDirSearch.rawOutput.incompleteReasons.includes("ignored_path"));
    assert.match(ignoredDirSearch.output, /git-ignored and was not searched/i);

    // File inside an ignored directory named directly in search_files.
    const nestedIgnoredFile = await executeTool(
      "search_files",
      { pattern: "needle", path: "node_modules/pkg/index.js" },
      context,
    );
    assert.equal(nestedIgnoredFile.isError, false);
    assert.equal(nestedIgnoredFile.rawOutput.complete, false);
    assert.ok(nestedIgnoredFile.rawOutput.incompleteReasons.includes("ignored_path"));
    assert.match(nestedIgnoredFile.output, /git-ignored and was not searched/i);

    // Negated file is NOT ignored and searches normally.
    const negatedSearch = await executeTool(
      "search_files",
      { pattern: "needle", path: "keep.log" },
      context,
    );
    assert.equal(negatedSearch.isError, false);
    assert.equal(negatedSearch.rawOutput.complete, true);
    assert.equal(negatedSearch.rawOutput.matches, 1);

    // Ignored directory named directly in glob.
    const ignoredDirGlob = await executeTool(
      "glob",
      { pattern: "**/*.js", path: "node_modules" },
      context,
    );
    assert.equal(ignoredDirGlob.isError, false);
    assert.equal(ignoredDirGlob.rawOutput.complete, false);
    assert.ok(ignoredDirGlob.rawOutput.incompleteReasons.includes("ignored_path"));
    assert.equal(ignoredDirGlob.rawOutput.skipped.ignoredPaths, 1);
    assert.match(ignoredDirGlob.output, /git-ignored and was not searched/i);

    // Multi-path glob with one ignored path and one searched path reports the skipped ignored path.
    const multiGlob = await executeTool(
      "glob",
      { pattern: "**/*", paths: ["src", "node_modules"] },
      context,
    );
    assert.equal(multiGlob.isError, false);
    assert.equal(multiGlob.rawOutput.complete, false);
    assert.ok(multiGlob.rawOutput.incompleteReasons.includes("ignored_path"));
    assert.equal(multiGlob.rawOutput.skipped.ignoredPaths, 1);
    assert.match(multiGlob.output, /src[\\/]ok\.ts/);
    assert.match(multiGlob.output, /skipped 1 git-ignored path \(node_modules\)/);

    // Narrowed ignored prefix via include/glob pattern still reports ignored_path and names the ignored path.
    const narrowedSearch = await executeTool(
      "search_files",
      { pattern: "needle", include: "node_modules/**" },
      context,
    );
    assert.equal(narrowedSearch.isError, false);
    assert.equal(narrowedSearch.rawOutput.complete, false);
    assert.ok(narrowedSearch.rawOutput.incompleteReasons.includes("ignored_path"));
    assert.match(narrowedSearch.output, /path "node_modules" is git-ignored and was not searched/i);

    const narrowedGlob = await executeTool(
      "glob",
      { pattern: "node_modules/**/*.js" },
      context,
    );
    assert.equal(narrowedGlob.isError, false);
    assert.equal(narrowedGlob.rawOutput.complete, false);
    assert.ok(narrowedGlob.rawOutput.incompleteReasons.includes("ignored_path"));
    assert.match(narrowedGlob.output, /path "node_modules" is git-ignored and was not searched/i);

    // Missing prefix under an ignored ancestor from a non-ignored root still reports ignored_path.
    const missingUnderIgnoredAncestorSearch = await executeTool(
      "search_files",
      { pattern: "needle", include: "node_modules/missing/**" },
      context,
    );
    assert.equal(missingUnderIgnoredAncestorSearch.isError, false);
    assert.equal(missingUnderIgnoredAncestorSearch.rawOutput.complete, false);
    assert.ok(missingUnderIgnoredAncestorSearch.rawOutput.incompleteReasons.includes("ignored_path"));
    assert.match(missingUnderIgnoredAncestorSearch.output, /path "node_modules" is git-ignored/i);

    const missingUnderIgnoredAncestorGlob = await executeTool(
      "glob",
      { pattern: "node_modules/missing/**/*.js" },
      context,
    );
    assert.equal(missingUnderIgnoredAncestorGlob.isError, false);
    assert.equal(missingUnderIgnoredAncestorGlob.rawOutput.complete, false);
    assert.ok(missingUnderIgnoredAncestorGlob.rawOutput.incompleteReasons.includes("ignored_path"));

    // Directory/all glob modes targeting an ignored prefix also report ignored_path.
    const dirsIgnoredGlob = await executeTool(
      "glob",
      { pattern: "node_modules/**", type: "all" },
      context,
    );
    assert.equal(dirsIgnoredGlob.isError, false);
    assert.equal(dirsIgnoredGlob.rawOutput.complete, false);
    assert.ok(dirsIgnoredGlob.rawOutput.incompleteReasons.includes("ignored_path"));

    // Exact ignored file name in glob pattern and search_files include reports ignored_path (including Windows-style separators).
    const exactFileGlob = await executeTool("glob", { pattern: "app.log" }, context);
    assert.equal(exactFileGlob.isError, false);
    assert.equal(exactFileGlob.rawOutput.complete, false);
    assert.ok(exactFileGlob.rawOutput.incompleteReasons.includes("ignored_path"));
    assert.match(exactFileGlob.output, /path "app\.log" is git-ignored/i);

    writeFile(root, "src/ignored.log", "needle\n");
    const exactWinGlob = await executeTool("glob", { pattern: "src\\ignored.log" }, context);
    assert.equal(exactWinGlob.isError, false);
    assert.equal(exactWinGlob.rawOutput.complete, false);
    assert.ok(exactWinGlob.rawOutput.incompleteReasons.includes("ignored_path"));

    const exactFileSearch = await executeTool(
      "search_files",
      { pattern: "needle", include: "app.log" },
      context,
    );
    assert.equal(exactFileSearch.isError, false);
    assert.equal(exactFileSearch.rawOutput.complete, false);
    assert.ok(exactFileSearch.rawOutput.incompleteReasons.includes("ignored_path"));
    assert.match(exactFileSearch.output, /path "app\.log" is git-ignored/i);

    // Multi-root glob in all mode still detects an ignored prefix in a later root after an earlier root matched.
    writeFile(root, ".gitignore", "*.log\n!keep.log\n/node_modules/\n");
    writeFile(root, "src/node_modules/local.js", "ok\n");
    const multiDirsGlob = await executeTool(
      "glob",
      { pattern: "node_modules/**", paths: ["src", "."], type: "all" },
      context,
    );
    assert.equal(multiDirsGlob.isError, false);
    assert.equal(multiDirsGlob.rawOutput.complete, false);
    assert.ok(multiDirsGlob.rawOutput.incompleteReasons.includes("ignored_path"));
    assert.match(multiDirsGlob.output, /skipped 1 git-ignored path \(node_modules\)/);

    // Missing include/glob prefix under an ignored root still reports ignored_path.
    const missingUnderIgnoredSearch = await executeTool(
      "search_files",
      { pattern: "needle", path: "node_modules", include: "missing/*.js" },
      context,
    );
    assert.equal(missingUnderIgnoredSearch.isError, false);
    assert.equal(missingUnderIgnoredSearch.rawOutput.complete, false);
    assert.ok(missingUnderIgnoredSearch.rawOutput.incompleteReasons.includes("ignored_path"));

    const missingUnderIgnoredGlob = await executeTool(
      "glob",
      { pattern: "missing/*.js", path: "node_modules" },
      context,
    );
    assert.equal(missingUnderIgnoredGlob.isError, false);
    assert.equal(missingUnderIgnoredGlob.rawOutput.complete, false);
    assert.ok(missingUnderIgnoredGlob.rawOutput.incompleteReasons.includes("ignored_path"));

    // Ignored descendant with a leading ".." in its directory name (e.g. "..cache") is still classified as ignored.
    writeFile(root, "node_modules/..cache/file.txt", "cached needle\n");
    const dotDotDescendant = await executeTool(
      "search_files",
      { pattern: "needle", path: "node_modules/..cache/file.txt" },
      context,
    );
    assert.equal(dotDotDescendant.isError, false);
    assert.equal(dotDotDescendant.rawOutput.complete, false);
    assert.ok(dotDotDescendant.rawOutput.incompleteReasons.includes("ignored_path"));
  } finally {
    removeDir(root);
  }
});
