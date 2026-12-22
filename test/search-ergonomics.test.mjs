import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  MAX_ACP_TEXT_CHARS,
  describeToolCall,
  executeTool,
  toolResultForAcp,
} from "../dist/tools.js";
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

function makeContext(root) {
  return {
    workspace: new Workspace(root),
    config: { shellTimeoutMs: 5000, webSearchUrl: "" },
    signal: new AbortController().signal,
  };
}

test("search_files returns 5 context lines by default, merges blocks, clips cleanly, and supports context_lines: 0", async () => {
  const root = tempDir("search-context");
  try {
    const defaultLines = Array.from({ length: 30 }, (_, index) => `row ${index + 1}`);
    defaultLines[14] = "default target";
    writeFile(root, "src/default-ctx.ts", defaultLines.join("\n") + "\n");

    const ctx = makeContext(root);
    const defaultRes = await executeTool("search_files", { pattern: "default target", path: "src/default-ctx.ts" }, ctx);
    assert.equal(defaultRes.isError, false);
    assert.equal(defaultRes.rawOutput.matches, 1);
    assert.equal(defaultRes.rawOutput.contextLines, 5);
    assert.match(defaultRes.output, /default-ctx\.ts-10- row 10/);
    assert.doesNotMatch(defaultRes.output, /default-ctx\.ts-9- row 9/);
    assert.match(defaultRes.output, /default-ctx\.ts:15: default target/);
    assert.match(defaultRes.output, /default-ctx\.ts-20- row 20/);
    assert.doesNotMatch(defaultRes.output, /default-ctx\.ts-21- row 21/);

    writeFile(
      root,
      "src/example.ts",
      [
        "line 1",
        "  indented 2",
        "target A",
        "line 4",
        "line 5",
        "line 6",
        "line 7",
        "target B",
        "line 9",
        "line 10",
        "line 11",
        "line 12",
        "line 13",
        "target C",
        "last line",
      ].join("\n") + "\n",
    );
    writeFile(root, "src/other.ts", "alpha\ntarget D\n");

    const res = await executeTool("search_files", { pattern: "target [ABCD]", context_lines: 2 }, ctx);
    assert.equal(res.isError, false);
    assert.equal(res.rawOutput.matches, 4);
    assert.equal(res.rawOutput.truncated, false);
    assert.equal(res.rawOutput.complete, true);
    assert.deepEqual(res.rawOutput.incompleteReasons, []);

    const expectedPrefix = [
      "src/example.ts-1- line 1",
      "src/example.ts-2-   indented 2",
      "src/example.ts:3: target A",
      "src/example.ts-4- line 4",
      "src/example.ts-5- line 5",
      "src/example.ts-6- line 6",
      "src/example.ts-7- line 7",
      "src/example.ts:8: target B",
      "src/example.ts-9- line 9",
      "src/example.ts-10- line 10",
      "--",
      "src/example.ts-12- line 12",
      "src/example.ts-13- line 13",
      "src/example.ts:14: target C",
      "src/example.ts-15- last line",
      "--",
      "src/other.ts-1- alpha",
      "src/other.ts:2: target D",
    ].join("\n");
    assert.equal(res.output.replace(/\\/g, "/"), expectedPrefix);

    // Compact mode (context_lines: 0) emits match lines only with no separators.
    const compact = await executeTool(
      "search_files",
      { pattern: "target [ABCD]", context_lines: 0 },
      ctx,
    );
    assert.equal(compact.isError, false);
    assert.equal(compact.rawOutput.matches, 4);
    assert.doesNotMatch(compact.output, /^--$/m);
    assert.doesNotMatch(compact.output, /-\d+- /);
    assert.equal(compact.output.split("\n").length, 4);

    // Default max_results is 100.
    const manyLines = Array.from({ length: 105 }, (_, index) => `many-hit-${index + 1}`);
    writeFile(root, "many.txt", manyLines.join("\n") + "\n");
    const defaultLimitRes = await executeTool(
      "search_files",
      { pattern: "many-hit-", path: "many.txt", context_lines: 0 },
      ctx,
    );
    assert.equal(defaultLimitRes.isError, false);
    assert.equal(defaultLimitRes.rawOutput.matches, 100);
    assert.equal(defaultLimitRes.rawOutput.truncated, true);
    assert.match(defaultLimitRes.output, /stopped at 100 matches/);

    // Long lines are clipped visibly with read_file hint while preserving indentation.
    writeFile(root, "long.txt", `    ${"x".repeat(300)} target\n`);
    const clipped = await executeTool("search_files", { pattern: "target", path: "long.txt", context_lines: 0 }, ctx);
    assert.equal(clipped.isError, false);
    assert.match(clipped.output, /^long\.txt:1:     x+\.\.\. \[line clipped; use read_file for full line\]$/);
  } finally {
    removeDir(root);
  }
});

test("search_files labels unselected matches in after-context as context and reports inconclusive probes", async () => {
  const root = tempDir("search-limit-context");
  try {
    writeFile(root, "capped.txt", "before\nmatch one\nmatch two\nafter\n");
    const ctx = makeContext(root);

    const capped = await executeTool(
      "search_files",
      { pattern: "match", path: "capped.txt", max_results: 1, context_lines: 2 },
      ctx,
    );
    assert.equal(capped.isError, false);
    assert.equal(capped.rawOutput.matches, 1);
    assert.equal(capped.rawOutput.truncated, true);
    assert.equal(capped.rawOutput.complete, false);
    assert.deepEqual(capped.rawOutput.incompleteReasons, ["result_limit"]);
    assert.match(capped.output, /capped\.txt-1- before/);
    assert.match(capped.output, /capped\.txt:2: match one/);
    assert.match(capped.output, /capped\.txt-3- match two/);
    assert.match(capped.output, /capped\.txt-4- after/);
    assert.match(capped.output, /stopped at 1 matches/);

    // Probe timeout after max_results is reached reports completeness unknown, not confirmed truncation.
    writeFile(root, "timeout-probe.txt", `MATCH\n${"a".repeat(30)}!\n`);
    const probed = await executeTool(
      "search_files",
      { pattern: "^MATCH$|(a+)+$", path: "timeout-probe.txt", max_results: 1 },
      ctx,
    );
    assert.equal(probed.isError, false);
    assert.equal(probed.rawOutput.matches, 1);
    assert.equal(probed.rawOutput.truncated, false);
    assert.equal(probed.rawOutput.complete, false);
    assert.deepEqual(probed.rawOutput.incompleteReasons, ["probe_inconclusive"]);
    assert.match(probed.output, /timeout-probe\.txt:1: MATCH/);
    assert.match(probed.output, /completeness unknown/);
  } finally {
    removeDir(root);
  }
});

test("search_files supports literal mode, include filter, files output mode, and validates inputs", async () => {
  const root = tempDir("search-options");
  try {
    writeFile(root, ".gitignore", "ignored.ts\n");
    writeFile(root, "src/a.ts", "const x = arr[0].fn(a+b)?$;\nconst y = arr[0].fn(a+b)?$;\n");
    writeFile(root, "src/b.tsx", "const Z = ARR[0].FN(A+B)?$;\n");
    writeFile(root, "src/c.md", "arr[0].fn(a+b)?$\n");
    writeFile(root, "ignored.ts", "arr[0].fn(a+b)?$\n");

    const ctx = makeContext(root);

    // Literal mode matches regex metacharacters verbatim, case-insensitively by default.
    const lit = await executeTool(
      "search_files",
      { pattern: "arr[0].fn(a+b)?$", literal: true, include: "**/*.{ts,tsx}" },
      ctx,
    );
    assert.equal(lit.isError, false);
    assert.equal(lit.rawOutput.matches, 3);
    assert.match(lit.output, /src[\\/]a\.ts:1:/);
    assert.match(lit.output, /src[\\/]b\.tsx:1:/);
    assert.doesNotMatch(lit.output, /c\.md/);
    assert.doesNotMatch(lit.output, /ignored\.ts/);

    // Literal mode with case_sensitive: true.
    const litSensitive = await executeTool(
      "search_files",
      { pattern: "arr[0].fn(a+b)?$", literal: true, case_sensitive: true, include: "**/*.{ts,tsx}" },
      ctx,
    );
    assert.equal(litSensitive.isError, false);
    assert.equal(litSensitive.rawOutput.matches, 2);
    assert.doesNotMatch(litSensitive.output, /b\.tsx/);

    // Explicit file path matches basename against include.
    const nonMatchingInclude = await executeTool(
      "search_files",
      { pattern: "arr", literal: true, path: "src/c.md", include: "*.ts" },
      ctx,
    );
    assert.equal(nonMatchingInclude.isError, false);
    assert.equal(nonMatchingInclude.rawOutput.matches, 0);
    assert.match(nonMatchingInclude.output, /No matches for "arr"/);

    // output_mode: "files" returns one path per file and caps by file count.
    const filesMode = await executeTool(
      "search_files",
      { pattern: "arr[0].fn(a+b)?$", literal: true, output_mode: "files" },
      ctx,
    );
    assert.equal(filesMode.isError, false);
    assert.equal(filesMode.rawOutput.outputMode, "files");
    assert.equal(filesMode.rawOutput.matches, 3);
    assert.equal(filesMode.rawOutput.files.length, 3);
    assert.equal(filesMode.rawOutput.truncated, false);

    const filesCapped = await executeTool(
      "search_files",
      { pattern: "arr[0].fn(a+b)?$", literal: true, output_mode: "files", max_results: 2, context_lines: 0 },
      ctx,
    );
    assert.equal(filesCapped.isError, false);
    assert.equal(filesCapped.rawOutput.matches, 2);
    assert.equal(filesCapped.rawOutput.files.length, 2);
    assert.equal(filesCapped.rawOutput.truncated, true);
    assert.match(filesCapped.output, /stopped at 2 matching files/);

    // Reject nonzero context_lines in files mode, line breaks in pattern, and empty include.
    const badContext = await executeTool(
      "search_files",
      { pattern: "arr", output_mode: "files", context_lines: 1 },
      ctx,
    );
    assert.equal(badContext.isError, true);
    assert.match(badContext.output, /context_lines/);

    const multilineLiteral = await executeTool(
      "search_files",
      { pattern: "a\nb", literal: true },
      ctx,
    );
    assert.equal(multilineLiteral.isError, true);
    assert.match(multilineLiteral.output, /line breaks/);

    const multilineRegex = await executeTool(
      "search_files",
      { pattern: "a\nb" },
      ctx,
    );
    assert.equal(multilineRegex.isError, true);
    assert.match(multilineRegex.output, /line breaks/);

    const emptyInclude = await executeTool(
      "search_files",
      { pattern: "arr", include: "   " },
      ctx,
    );
    assert.equal(emptyInclude.isError, true);
    assert.match(emptyInclude.output, /include/);

    const descriptor = describeToolCall(
      "search_files",
      { pattern: "arr", literal: true, include: "*.ts", output_mode: "files" },
      ctx.workspace,
    );
    assert.equal(descriptor.rawInput.literal, true);
    assert.equal(descriptor.rawInput.include, "*.ts");
    assert.equal(descriptor.rawInput.output_mode, "files");
  } finally {
    removeDir(root);
  }
});

test("search_files reports skipped oversized files on zero matches and keeps binary skips non-incomplete", async () => {
  const root = tempDir("search-skips");
  try {
    writeFile(root, "small.txt", "nothing here\n");
    fs.writeFileSync(path.join(root, "binary.bin"), Buffer.from([0x00, 0x01, 0x02, 0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65]));
    const ctx = makeContext(root);

    // Binary file alone does not mark search incomplete.
    const onlyBinary = await executeTool("search_files", { pattern: "needle" }, ctx);
    assert.equal(onlyBinary.isError, false);
    assert.equal(onlyBinary.rawOutput.matches, 0);
    assert.equal(onlyBinary.rawOutput.complete, true);
    assert.equal(onlyBinary.rawOutput.skipped.binary, 1);
    assert.equal(onlyBinary.rawOutput.skipped.oversized, 0);
    assert.doesNotMatch(onlyBinary.output, /incomplete/);

    // Oversized file marks zero-match search incomplete and reports it in text.
    fs.writeFileSync(path.join(root, "huge.txt"), "needle\n" + "a".repeat(1_050_000));
    const withOversized = await executeTool("search_files", { pattern: "needle" }, ctx);
    assert.equal(withOversized.isError, false);
    assert.equal(withOversized.rawOutput.matches, 0);
    assert.equal(withOversized.rawOutput.truncated, false);
    assert.equal(withOversized.rawOutput.complete, false);
    assert.deepEqual(withOversized.rawOutput.incompleteReasons, ["oversized_files"]);
    assert.equal(withOversized.rawOutput.skipped.oversized, 1);
    assert.match(withOversized.output, /incomplete:.*skipped 1 oversized file/);
  } finally {
    removeDir(root);
  }
});

test("search_files and glob budget complete records within ACP text limit with intact footer", async () => {
  const root = tempDir("search-budget");
  try {
    const longLine = "match " + "z".repeat(240);
    const body = Array.from({ length: 120 }, () => longLine).join("\n") + "\n";
    writeFile(root, "big.txt", body);

    const ctx = makeContext(root);
    const searchRes = await executeTool(
      "search_files",
      { pattern: "match", path: "big.txt", max_results: 120, context_lines: 0 },
      ctx,
    );
    assert.equal(searchRes.isError, false);
    assert.ok(searchRes.output.length <= MAX_ACP_TEXT_CHARS);
    assert.equal(searchRes.rawOutput.truncated, true);
    assert.equal(searchRes.rawOutput.complete, false);
    assert.ok(searchRes.rawOutput.incompleteReasons.includes("output_budget"));
    assert.match(searchRes.output, /\.\.\. \(.*output limit reached.*\)$/);
    const acpSearch = toolResultForAcp(searchRes);
    assert.equal(acpSearch[0].content.text, searchRes.output);

    // Glob output budget test with many long nested paths.
    const deepPrefix = "a".repeat(40) + "/" + "b".repeat(40) + "/" + "c".repeat(40);
    for (let i = 0; i < 220; i++) {
      writeFile(root, `${deepPrefix}/file-${String(i).padStart(4, "0")}.txt`, "x");
    }
    const globRes = await executeTool("glob", { pattern: "**/*.txt", limit: 220 }, ctx);
    assert.equal(globRes.isError, false);
    assert.ok(globRes.output.length <= MAX_ACP_TEXT_CHARS);
    assert.equal(globRes.rawOutput.truncated, true);
    assert.equal(globRes.rawOutput.complete, false);
    assert.ok(globRes.rawOutput.incompleteReasons.includes("output_budget"));
    assert.match(globRes.output, /\.\.\. \(.*output limit reached.*\)$/);
    const emittedFileLines = globRes.output.split("\n").slice(0, -1);
    assert.equal(emittedFileLines.length, globRes.rawOutput.files.length);
    const acpGlob = toolResultForAcp(globRes);
    assert.equal(acpGlob[0].content.text, globRes.output);
  } finally {
    removeDir(root);
  }
});

test("search_files collects all matches across 500-line chunk boundaries in both regex and literal modes", async () => {
  const root = tempDir("search-chunks");
  try {
    const lines = [];
    for (let i = 0; i < 40; i++) lines.push(`hit-first-${i}`);
    for (let i = 0; i < 480; i++) lines.push(`filler-${i}`);
    for (let i = 0; i < 40; i++) lines.push(`hit-second-${i}`);
    writeFile(root, "multi-chunk.txt", lines.join("\n") + "\n");

    const ctx = makeContext(root);
    for (const literal of [false, true]) {
      const res = await executeTool(
        "search_files",
        { pattern: "hit-", path: "multi-chunk.txt", max_results: 80, context_lines: 0, literal },
        ctx,
      );
      assert.equal(res.isError, false);
      assert.equal(res.rawOutput.matches, 80);
      assert.equal(res.rawOutput.truncated, false);
      assert.equal(res.rawOutput.complete, true);
      assert.match(res.output, /hit-first-39/);
      assert.match(res.output, /hit-second-39/);
    }
  } finally {
    removeDir(root);
  }
});

test("unreadable .gitignore skips its directory and marks search_files and glob incomplete", async () => {
  const root = tempDir("unreadable-gitignore");
  try {
    writeFile(root, "ok.txt", "needle\n");
    writeFile(root, "sub/secret.txt", "needle\n");
    // Making .gitignore a directory causes readFile to fail with EISDIR on all platforms.
    fs.mkdirSync(path.join(root, "sub", ".gitignore"), { recursive: true });

    const ctx = makeContext(root);
    const searchRes = await executeTool("search_files", { pattern: "needle" }, ctx);
    assert.equal(searchRes.isError, false);
    assert.match(searchRes.output, /ok\.txt:1: needle/);
    assert.doesNotMatch(searchRes.output, /secret\.txt/);
    assert.equal(searchRes.rawOutput.complete, false);
    assert.ok(searchRes.rawOutput.incompleteReasons.includes("unreadable_entries"));
    assert.equal(searchRes.rawOutput.skipped.unreadable, 1);
    assert.match(searchRes.output, /skipped 1 unreadable entry/);

    const globRes = await executeTool("glob", { pattern: "**/*.txt" }, ctx);
    assert.equal(globRes.isError, false);
    assert.match(globRes.output, /ok\.txt/);
    assert.doesNotMatch(globRes.output, /secret\.txt/);
    assert.equal(globRes.rawOutput.complete, false);
    assert.ok(globRes.rawOutput.incompleteReasons.includes("unreadable_entries"));
    assert.equal(globRes.rawOutput.skipped.unreadable, 1);
    assert.match(globRes.output, /skipped 1 unreadable directory/);
  } finally {
    removeDir(root);
  }
});

test("zero-match search_files bounds long patterns within ACP output limit and keeps footer intact", async () => {
  const root = tempDir("long-nomatch");
  try {
    writeFile(root, "a.txt", "hello\n");
    fs.writeFileSync(path.join(root, "huge.txt"), "x".repeat(1_050_000));
    const ctx = makeContext(root);
    const hugePattern = "q".repeat(30_000);

    const res = await executeTool("search_files", { pattern: hugePattern, literal: true }, ctx);
    assert.equal(res.isError, false);
    assert.equal(res.rawOutput.matches, 0);
    assert.ok(res.output.length <= MAX_ACP_TEXT_CHARS);
    assert.match(res.output, /incomplete:.*skipped 1 oversized file/);
    assert.equal(toolResultForAcp(res)[0].content.text, res.output);
  } finally {
    removeDir(root);
  }
});

test("search_files preserves deterministic order across concurrent prefetch windows and handles anchored linear regexes", async () => {
  const root = tempDir("search-concurrent-order");
  try {
    for (let i = 0; i < 30; i++) {
      const name = `f_${String(i).padStart(2, "0")}.txt`;
      const body = i % 3 === 0 ? `header\nTARGET_${i}\nfooter\n` : `header\nother_${i}\nfooter\n`;
      writeFile(root, name, body);
    }
    const ctx = makeContext(root);
    const anchored = await executeTool(
      "search_files",
      { pattern: "^TARGET_\\d+$", context_lines: 0, output_mode: "files" },
      ctx,
    );
    assert.equal(anchored.isError, false);
    assert.equal(anchored.rawOutput.complete, true);
    assert.deepEqual(
      anchored.rawOutput.files,
      Array.from({ length: 10 }, (_, k) => `f_${String(k * 3).padStart(2, "0")}.txt`),
    );

    const capped = await executeTool(
      "search_files",
      { pattern: "target_", literal: true, max_results: 3, output_mode: "files" },
      ctx,
    );
    assert.equal(capped.isError, false);
    assert.equal(capped.rawOutput.truncated, true);
    assert.deepEqual(capped.rawOutput.files, ["f_00.txt", "f_03.txt", "f_06.txt"]);
  } finally {
    removeDir(root);
  }
});

test("search_files handles Unicode case folding, replacement chars, and does not report unreadable dirs past stop point", async () => {
  const root = tempDir("search-edge-cases");
  try {
    writeFile(root, "kelvin.txt", "temp \u212A value\n");
    fs.writeFileSync(path.join(root, "bad-utf8.txt"), Buffer.from([0x61, 0xff, 0x62, 0x0a]));
    const ctx = makeContext(root);

    const kelvin = await executeTool(
      "search_files",
      { pattern: "k", literal: true, case_sensitive: false, output_mode: "files" },
      ctx,
    );
    assert.equal(kelvin.isError, false);
    assert.deepEqual(kelvin.rawOutput.files, ["kelvin.txt"]);

    const replacement = await executeTool(
      "search_files",
      { pattern: "\uFFFD", literal: true, case_sensitive: true, output_mode: "files" },
      ctx,
    );
    assert.equal(replacement.isError, false);
    assert.deepEqual(replacement.rawOutput.files, ["bad-utf8.txt"]);

    // Early stop on result_limit must not attribute unreadable directories prefetched past the stop point.
    const stopRoot = tempDir("search-stop-unreadable");
    try {
      writeFile(stopRoot, "a.txt", "needle\n");
      writeFile(stopRoot, "b.txt", "needle\n");
      fs.mkdirSync(path.join(stopRoot, "z_dir", ".gitignore"), { recursive: true });
      writeFile(stopRoot, "z_dir/c.txt", "needle\n");
      const stopRes = await executeTool(
        "search_files",
        { pattern: "needle", literal: true, max_results: 1, output_mode: "files" },
        makeContext(stopRoot),
      );
      assert.equal(stopRes.isError, false);
      assert.deepEqual(stopRes.rawOutput.files, ["a.txt"]);
      assert.deepEqual(stopRes.rawOutput.incompleteReasons, ["result_limit"]);
      assert.equal(stopRes.rawOutput.skipped.unreadable, 0);
      assert.equal(stopRes.rawOutput.visitedFiles, 2);
    } finally {
      removeDir(stopRoot);
    }
  } finally {
    removeDir(root);
  }
});

test("search_files distinguishes zero-file include filters, hints on repeated folder prefixes, and reports searched file counts", async () => {
  const root = tempDir("search-empty-diagnostics");
  try {
    writeFile(root, "src/shell.ts", "export const isWin = process.platform === 'win32';\n");
    writeFile(root, "src/nested/deep.ts", "export const deep = true;\n");
    fs.mkdirSync(path.join(root, "empty"), { recursive: true });
    fs.writeFileSync(path.join(root, "src/data.bin"), Buffer.from([0x00, 0x01, 0x02, 0x77, 0x69, 0x6e]));

    const ctx = makeContext(root);

    // Repeating the search folder in include reports 0 matched files and suggests the relative filter.
    const repeated = await executeTool(
      "search_files",
      { pattern: "win32", path: "src", include: "src/*.ts" },
      ctx,
    );
    assert.equal(repeated.isError, false);
    assert.equal(repeated.rawOutput.matches, 0);
    assert.equal(repeated.rawOutput.includedFiles, 0);
    assert.equal(repeated.rawOutput.searchedFiles, 0);
    assert.match(repeated.output, /include "src\/\*\.ts" matched 0 files/);
    assert.match(repeated.output, /include is relative to path; try "\*\.ts"/);

    // Leading ./ in repeated prefix is also caught.
    const dotSlashRepeated = await executeTool(
      "search_files",
      { pattern: "win32", path: "src", include: "./src/**/*.ts" },
      ctx,
    );
    assert.equal(dotSlashRepeated.isError, false);
    assert.match(dotSlashRepeated.output, /include "\.\/src\/\*\*\/\*\.ts" matched 0 files/);
    assert.match(dotSlashRepeated.output, /try "\*\*\/\*\.ts"/);

    // Nested folder repeated in full or by basename.
    const nestedFull = await executeTool(
      "search_files",
      { pattern: "deep", path: "src/nested", include: "src/nested/*.ts" },
      ctx,
    );
    assert.match(nestedFull.output, /matched 0 files/);
    assert.match(nestedFull.output, /try "\*\.ts"/);

    const nestedBase = await executeTool(
      "search_files",
      { pattern: "deep", path: "src/nested", include: "nested/*.ts" },
      ctx,
    );
    assert.match(nestedBase.output, /matched 0 files/);
    assert.match(nestedBase.output, /try "\*\.ts"/);

    // Partial name prefix (src-other vs src) does not trigger a false stripped suggestion.
    const partialPrefix = await executeTool(
      "search_files",
      { pattern: "win32", path: "src", include: "src-other/*.ts" },
      ctx,
    );
    assert.match(partialPrefix.output, /include "src-other\/\*\.ts" matched 0 files/);
    assert.doesNotMatch(partialPrefix.output, /try "/);
    assert.match(partialPrefix.output, /include is relative to src/);

    // Non-matching include at workspace root reports 0 files without a misleading suggestion.
    const rootNoIncludeMatch = await executeTool(
      "search_files",
      { pattern: "win32", include: "*.py" },
      ctx,
    );
    assert.match(rootNoIncludeMatch.output, /include "\*\.py" matched 0 files/);
    assert.doesNotMatch(rootNoIncludeMatch.output, /try "/);

    // Explicit file with a directory path in include notes basename matching.
    const fileWithSlashInclude = await executeTool(
      "search_files",
      { pattern: "win32", path: "src/shell.ts", include: "src/*.ts" },
      ctx,
    );
    assert.equal(fileWithSlashInclude.rawOutput.includedFiles, 0);
    assert.match(fileWithSlashInclude.output, /include "src\/\*\.ts" matched 0 files/);
    assert.match(fileWithSlashInclude.output, /matches its basename/);

    // Normal empty search reports how many files were actually searched.
    const normalMiss = await executeTool(
      "search_files",
      { pattern: "does-not-exist", path: "src" },
      ctx,
    );
    assert.equal(normalMiss.isError, false);
    assert.equal(normalMiss.rawOutput.matches, 0);
    assert.equal(normalMiss.rawOutput.searchedFiles, 2);
    assert.equal(normalMiss.rawOutput.includedFiles, 3);
    assert.match(normalMiss.output, /\(searched 2 files\)/);

    const singleFileMiss = await executeTool(
      "search_files",
      { pattern: "does-not-exist", path: "src/shell.ts" },
      ctx,
    );
    assert.equal(singleFileMiss.rawOutput.searchedFiles, 1);
    assert.match(singleFileMiss.output, /\(searched 1 file\)/);

    // Include matching only a binary file does not falsely say include matched 0 files.
    const binaryOnlyInclude = await executeTool(
      "search_files",
      { pattern: "win", path: "src", include: "*.bin" },
      ctx,
    );
    assert.equal(binaryOnlyInclude.rawOutput.includedFiles, 1);
    assert.equal(binaryOnlyInclude.rawOutput.searchedFiles, 0);
    assert.equal(binaryOnlyInclude.rawOutput.skipped.binary, 1);
    assert.doesNotMatch(binaryOnlyInclude.output, /matched 0 files/);
    assert.match(binaryOnlyInclude.output, /\(searched 0 files\)/);

    // Empty directory without include reports searched 0 files.
    const emptyDirRes = await executeTool(
      "search_files",
      { pattern: "anything", path: "empty" },
      ctx,
    );
    assert.equal(emptyDirRes.rawOutput.searchedFiles, 0);
    assert.match(emptyDirRes.output, /\(searched 0 files\)/);

    // Very long include string is bounded in output.
    const hugeInclude = `${"a".repeat(250)}/*.ts`;
    const hugeRes = await executeTool(
      "search_files",
      { pattern: "anything", path: "src", include: hugeInclude },
      ctx,
    );
    assert.equal(hugeRes.isError, false);
    assert.ok(hugeRes.output.length < 400);
    assert.match(hugeRes.output, /\.\.\." matched 0 files/);
  } finally {
    removeDir(root);
  }
});

test("search_files steps down default context to preserve coverage and honors explicit context_lines", async () => {
  const root = tempDir("search-budget-stepdown");
  try {
    const pad = "x".repeat(70);
    // Create 8 files with 1 match each surrounded by 10 lines -> at ±5 (~11 lines * ~90 chars * 8 = ~8KB),
    // tune slightly larger so ±5 exceeds 8KB while ±2 fits easily.
    for (let i = 0; i < 12; i++) {
      const lines = Array.from({ length: 21 }, (_, idx) => `ctx ${idx + 1} ${pad}`);
      lines[10] = `STEP_MED_${i} ${pad}`;
      writeFile(root, `med/f_${String(i).padStart(2, "0")}.ts`, lines.join("\n") + "\n");
    }
    const ctx = makeContext(root);
    const medRes = await executeTool("search_files", { pattern: "STEP_MED_", path: "med", literal: true }, ctx);
    assert.equal(medRes.isError, false);
    assert.equal(medRes.rawOutput.matches, 12);
    assert.equal(medRes.rawOutput.complete, true);
    assert.equal(medRes.rawOutput.truncated, false);
    assert.ok(medRes.rawOutput.contextLines === 2 || medRes.rawOutput.contextLines === 1, `expected reduced context 2 or 1, got ${medRes.rawOutput.contextLines}`);
    assert.match(medRes.output, /context reduced to \d+ lines? to fit/);
    assert.match(medRes.output, /STEP_MED_0/);
    assert.match(medRes.output, /STEP_MED_11/);

    // Many matches across files: even ±1 exceeds 8KB, so default steps down to 0 and keeps all matches.
    for (let i = 0; i < 40; i++) {
      const lines = Array.from({ length: 15 }, (_, idx) => `wide ${idx + 1} ${pad}`);
      lines[7] = `STEP_WIDE_${i} ${pad}`;
      writeFile(root, `wide/w_${String(i).padStart(2, "0")}.ts`, lines.join("\n") + "\n");
    }
    const wideRes = await executeTool("search_files", { pattern: "STEP_WIDE_", path: "wide", literal: true }, ctx);
    assert.equal(wideRes.isError, false);
    assert.equal(wideRes.rawOutput.matches, 40);
    assert.equal(wideRes.rawOutput.contextLines, 0);
    assert.equal(wideRes.rawOutput.complete, true);
    assert.equal(wideRes.rawOutput.truncated, false);
    assert.match(wideRes.output, /context omitted to fit; re-run with context_lines and a narrower path for context/);
    assert.match(wideRes.output, /STEP_WIDE_0/);
    assert.match(wideRes.output, /STEP_WIDE_39/);

    // Explicit context_lines is honored and truncates at the hard output budget with a lower-context hint.
    const explicitRes = await executeTool(
      "search_files",
      { pattern: "STEP_WIDE_", path: "wide", literal: true, context_lines: 10 },
      ctx,
    );
    assert.equal(explicitRes.isError, false);
    assert.equal(explicitRes.rawOutput.contextLines, 10);
    assert.equal(explicitRes.rawOutput.truncated, true);
    assert.ok(explicitRes.rawOutput.incompleteReasons.includes("output_budget"));
    assert.ok(explicitRes.rawOutput.matches < 40);
    assert.match(explicitRes.output, /lower context_lines/);
  } finally {
    removeDir(root);
  }
});

test("search_files caps matches per file in directory searches without starving later files or single-file searches", async () => {
  const root = tempDir("search-per-file-cap");
  try {
    const denseLines = Array.from({ length: 40 }, (_, i) => `CAP_NEEDLE dense line ${i + 1}`);
    writeFile(root, "a_dense.ts", denseLines.join("\n") + "\n");
    writeFile(root, "b_exact15.ts", Array.from({ length: 15 }, (_, i) => `EXACT_NEEDLE ${i + 1}`).join("\n") + "\n");
    writeFile(root, "c_later.ts", "CAP_NEEDLE later one\nCAP_NEEDLE later two\n");

    const ctx = makeContext(root);

    // Directory search caps a_dense.ts at 15, reports 25 more, and still returns c_later.ts.
    const dirRes = await executeTool("search_files", { pattern: "CAP_NEEDLE", literal: true, context_lines: 0 }, ctx);
    assert.equal(dirRes.isError, false);
    assert.equal(dirRes.rawOutput.matches, 17);
    assert.equal(dirRes.rawOutput.truncated, true);
    assert.equal(dirRes.rawOutput.complete, false);
    assert.deepEqual(dirRes.rawOutput.incompleteReasons, ["per_file_limit"]);
    assert.match(dirRes.output, /\.\.\. 25 more matches in a_dense\.ts; narrow with path, include, or pattern/);
    assert.match(dirRes.output, /c_later\.ts:1: CAP_NEEDLE later one/);
    assert.match(dirRes.output, /c_later\.ts:2: CAP_NEEDLE later two/);
    assert.match(dirRes.output, /capped at 15 matches per file/);

    // Exactly 15 matches in a file during a directory search is complete (not capped).
    const exactRes = await executeTool("search_files", { pattern: "EXACT_NEEDLE", literal: true, context_lines: 0 }, ctx);
    assert.equal(exactRes.isError, false);
    assert.equal(exactRes.rawOutput.matches, 15);
    assert.equal(exactRes.rawOutput.truncated, false);
    assert.equal(exactRes.rawOutput.complete, true);
    assert.deepEqual(exactRes.rawOutput.incompleteReasons, []);
    assert.doesNotMatch(exactRes.output, /more matches/);

    // Single-file search is NOT subject to the per-file directory cap.
    const singleFileRes = await executeTool(
      "search_files",
      { pattern: "CAP_NEEDLE", path: "a_dense.ts", literal: true, context_lines: 0 },
      ctx,
    );
    assert.equal(singleFileRes.isError, false);
    assert.equal(singleFileRes.rawOutput.matches, 40);
    assert.equal(singleFileRes.rawOutput.truncated, false);
    assert.equal(singleFileRes.rawOutput.complete, true);
    assert.deepEqual(singleFileRes.rawOutput.incompleteReasons, []);
  } finally {
    removeDir(root);
  }
});

test("search_files handles per-file probe timeout after confirmed hit, incomplete zero-file traversal, and long empty-search paths", async () => {
  const root = tempDir("search-review-edge-cases");
  try {
    // 16 matches followed by a pathological line in the same chunk must still confirm per_file_limit.
    const trickyLines = [
      ...Array.from({ length: 16 }, () => "MATCH"),
      `${"a".repeat(30)}!`,
    ];
    writeFile(root, "tricky/a.txt", trickyLines.join("\n") + "\n");
    const ctx = makeContext(root);
    const trickyRes = await executeTool(
      "search_files",
      { pattern: "^MATCH$|(a+)+$", path: "tricky", context_lines: 0 },
      ctx,
    );
    assert.equal(trickyRes.isError, false);
    assert.equal(trickyRes.rawOutput.matches, 15);
    assert.equal(trickyRes.rawOutput.truncated, true);
    assert.equal(trickyRes.rawOutput.complete, false);
    assert.ok(trickyRes.rawOutput.incompleteReasons.includes("per_file_limit"));
    assert.ok(trickyRes.rawOutput.incompleteReasons.includes("probe_inconclusive"));
    assert.match(trickyRes.output, /\.\.\. 1\+ more matches in tricky[\\/]a\.txt/);

    // Unreadable directory during include-filtered zero-match search qualifies the diagnosis.
    fs.mkdirSync(path.join(root, "blocked", "sub", ".gitignore"), { recursive: true });
    const blockedRes = await executeTool(
      "search_files",
      { pattern: "needle", path: "blocked", include: "*.ts" },
      ctx,
    );
    assert.equal(blockedRes.isError, false);
    assert.equal(blockedRes.rawOutput.matches, 0);
    assert.equal(blockedRes.rawOutput.complete, false);
    assert.ok(blockedRes.rawOutput.incompleteReasons.includes("unreadable_entries"));
    assert.match(blockedRes.output, /matched 0 checked files/);
    assert.doesNotMatch(blockedRes.output, /matched 0 files\./);

    // Long nested path on empty search is bounded well within MAX_ACP_TEXT_CHARS.
    const segments = Array.from({ length: 10 }, (_, i) => `segment_${i}_${"p".repeat(45)}`);
    const longRel = segments.join("/");
    fs.mkdirSync(path.join(root, ...segments), { recursive: true });
    const longPathRes = await executeTool(
      "search_files",
      { pattern: "needle", path: longRel, include: "*.ts" },
      ctx,
    );
    assert.equal(longPathRes.isError, false);
    assert.ok(longPathRes.output.length <= MAX_ACP_TEXT_CHARS);
    assert.ok(longPathRes.output.length < 1_000, `expected bounded empty response, got ${longPathRes.output.length}`);
    assert.match(longPathRes.output, /matched 0 files/);
  } finally {
    removeDir(root);
  }
});
