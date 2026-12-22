import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { describeToolCall, executeTool, toolKindForName } from "../dist/tools.js";
import { Workspace } from "../dist/workspace.js";

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `pocket-harness-${prefix}-`));
}

function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function makeContext(root, extraConfig = {}) {
  return {
    workspace: new Workspace(root),
    config: {
      allowLocalWebRequests: true,
      shellTimeoutMs: 10_000,
      ...extraConfig,
    },
    signal: new AbortController().signal,
  };
}

test("read_file emits T3-compatible file excerpt for full, partial, empty, past-EOF, outline, and missing files", async () => {
  const root = tempDir("t3-read");
  try {
    const filePath = path.join(root, "sample.ts");
    fs.writeFileSync(filePath, "export function alpha() {\n  return 1;\n}\nexport const beta = 2;\n", "utf8");
    const emptyPath = path.join(root, "empty.ts");
    fs.writeFileSync(emptyPath, "", "utf8");
    const unsupportedPath = path.join(root, "notes.txt");
    fs.writeFileSync(unsupportedPath, "hello\n", "utf8");

    const ctx = makeContext(root);

    const desc = describeToolCall("read_file", { path: "sample.ts", offset: 2, limit: 2 }, ctx.workspace);
    assert.equal(desc.kind, "read");
    assert.deepEqual(desc.rawInput, { path: filePath, offset: 2, limit: 2 });

    const full = await executeTool("read_file", { path: "sample.ts" }, ctx);
    assert.equal(full.isError, false);
    assert.equal(full.rawOutput.type, "text");
    assert.deepEqual(full.rawOutput.file, {
      filePath,
      content: "export function alpha() {\n  return 1;\n}\nexport const beta = 2;",
      startLine: 1,
      numLines: 4,
      totalLines: 4,
    });

    const partial = await executeTool("read_file", { path: "sample.ts", offset: 2, limit: 2 }, ctx);
    assert.equal(partial.isError, false);
    assert.equal(partial.rawOutput.type, "text");
    assert.deepEqual(partial.rawOutput.file, {
      filePath,
      content: "  return 1;\n}",
      startLine: 2,
      numLines: 2,
      totalLines: 4,
    });

    const empty = await executeTool("read_file", { path: "empty.ts" }, ctx);
    assert.equal(empty.isError, false);
    assert.equal(empty.rawOutput.type, "text");
    assert.deepEqual(empty.rawOutput.file, {
      filePath: emptyPath,
      content: "",
      startLine: 1,
      numLines: 0,
      totalLines: 0,
    });

    const pastEof = await executeTool("read_file", { path: "sample.ts", offset: 99 }, ctx);
    assert.equal(pastEof.isError, false);
    assert.equal(pastEof.rawOutput.type, "text");
    assert.equal(pastEof.rawOutput.file, undefined);
    assert.match(pastEof.rawOutput.text, /past the end/);

    const outline = await executeTool("read_file", { path: "sample.ts", outline: true }, ctx);
    assert.equal(outline.isError, false);
    assert.equal(outline.rawOutput.type, "text");
    assert.match(outline.rawOutput.text, /L1: export function alpha/);

    const unsupportedOutline = await executeTool("read_file", { path: "notes.txt", outline: true }, ctx);
    assert.equal(unsupportedOutline.isError, false);
    assert.equal(unsupportedOutline.rawOutput.type, "text");
    assert.match(unsupportedOutline.rawOutput.text, /Outline is not supported/);

    const missing = await executeTool("read_file", { path: "does-not-exist.ts" }, ctx);
    assert.equal(missing.isError, true);
    assert.equal(missing.rawOutput.type, "text");
    assert.match(missing.rawOutput.text, /^Error:/);

    const longLinePath = path.join(root, "longline.ts");
    fs.writeFileSync(longLinePath, `const big = "${"a".repeat(50_000)}";\n`, "utf8");
    const clippedRead = await executeTool("read_file", { path: "longline.ts" }, ctx);
    assert.equal(clippedRead.isError, false);
    assert.equal(clippedRead.rawOutput.type, "text");
    assert.equal(clippedRead.rawOutput.file, undefined);
    assert.match(clippedRead.rawOutput.text, /^<path>.*<\/path>\n<content>\n1\t/);
    assert.match(clippedRead.rawOutput.text, /\n\.\.\. \[showing [^\r\n]+\]\n<\/content>$/);

    let resumed = clippedRead;
    while (resumed.rawOutput.nextCursor) {
      resumed = await executeTool("read_file", { path: "longline.ts", cursor: resumed.rawOutput.nextCursor }, ctx);
      assert.equal(resumed.isError, false);
      assert.equal(resumed.rawOutput.type, "text");
      assert.equal(resumed.rawOutput.file, undefined);
      assert.match(resumed.rawOutput.text, /\n\.\.\. \[showing [^\r\n]*resumed line 1[^\r\n]*\]\n<\/content>$/);
    }
  } finally {
    removeDir(root);
  }
});

test("search_files emits T3 parseGrepOutput-compatible rawOutput.output and bounds huge results", async () => {
  const root = tempDir("t3-search");
  try {
    fs.mkdirSync(path.join(root, "sub dir"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "alpha.ts"),
      [
        "export function wrap() {",
        "  const before = 0;",
        "  const needle = 'first';",
        "  const after = 1;",
        "  const needle2 = 'second';",
        "}",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(root, "sub dir", "with spaces.ts"),
      "const hit = 'needle in spaced file';\n",
      "utf8",
    );

    const ctx = makeContext(root);

    // Content mode: LLM output has context lines, but rawOutput.output stays clean grep format for T3.
    const res = await executeTool("search_files", { pattern: "needle" }, ctx);
    assert.equal(res.isError, false);
    assert.equal(typeof res.rawOutput.output, "string");
    assert.ok(res.rawOutput.output.length <= 8_000);
    const lines = res.rawOutput.output.split("\n");
    for (const line of lines) {
      assert.match(
        line,
        /^(?:File: .+|L\d+: .*|\(.*\))$/,
        `unexpected line in T3 grep output: ${line}`,
      );
    }
    assert.ok(lines.some((line) => line === "File: alpha.ts"));
    assert.ok(lines.some((line) => line.startsWith("L3: ") && line.includes("first")));
    assert.ok(lines.some((line) => line.startsWith("L5: ") && line.includes("second")));
    assert.ok(
      lines.some((line) => line === `File: ${path.join("sub dir", "with spaces.ts")}` || line === "File: sub dir/with spaces.ts"),
    );

    // Files mode
    const filesMode = await executeTool("search_files", { pattern: "needle", output_mode: "files" }, ctx);
    assert.equal(filesMode.isError, false);
    assert.match(filesMode.rawOutput.output, /alpha\.ts/);
    assert.match(filesMode.rawOutput.output, /with spaces\.ts/);

    // No matches
    const empty = await executeTool("search_files", { pattern: "definitely_not_here_xyz" }, ctx);
    assert.equal(empty.isError, false);
    assert.match(empty.rawOutput.output, /No matches/);

    // Huge output stays <= 8,000 chars and keeps first matches + parenthesized note
    const bigLines = Array.from({ length: 80 }, (_, idx) => `const match_${idx} = "${"x".repeat(300)}";`);
    fs.writeFileSync(path.join(root, "huge.ts"), bigLines.join("\n"), "utf8");
    const huge = await executeTool("search_files", { pattern: "match_", path: "huge.ts", max_results: 80 }, ctx);
    assert.equal(huge.isError, false);
    assert.ok(huge.rawOutput.output.length <= 8_000, `expected <= 8000, got ${huge.rawOutput.output.length}`);
    assert.match(huge.rawOutput.output, /^File: huge\.ts\nL1: /);
    assert.match(huge.rawOutput.output, /\(.*more matches omitted\)$/);
  } finally {
    removeDir(root);
  }
});

test("glob and list_dir include bounded rawOutput.output for T3", async () => {
  const root = tempDir("t3-glob-list");
  try {
    fs.mkdirSync(path.join(root, "dirA"), { recursive: true });
    fs.writeFileSync(path.join(root, "dirA", "one.ts"), "1\n", "utf8");
    fs.writeFileSync(path.join(root, "two.ts"), "2\n", "utf8");

    const ctx = makeContext(root);

    const globbed = await executeTool("glob", { pattern: "**/*.ts" }, ctx);
    assert.equal(globbed.isError, false);
    assert.match(globbed.rawOutput.output, /one\.ts/);
    assert.match(globbed.rawOutput.output, /two\.ts/);

    const globEmpty = await executeTool("glob", { pattern: "**/*.rs" }, ctx);
    assert.equal(globEmpty.isError, false);
    assert.match(globEmpty.rawOutput.output, /No files matching/);

    const listed = await executeTool("list_dir", { path: "." }, ctx);
    assert.equal(listed.isError, false);
    assert.match(listed.rawOutput.output, /dirA\//);
    assert.match(listed.rawOutput.output, /two\.ts/);
  } finally {
    removeDir(root);
  }
});

test("web_search and web_fetch emit T3 web search and fetch shapes", async () => {
  const root = tempDir("t3-web");
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/search") {
      res.writeHead(200, { "content-type": "application/json" });
      const q = url.searchParams.get("q") ?? "";
      if (q === "empty" || q.includes("not-a-result.example")) {
        res.end(JSON.stringify({ results: [] }));
        return;
      }
      res.end(
        JSON.stringify({
          results: [
            { title: "Example Docs", url: "https://example.com/docs", content: "Useful reference" },
          ],
        }),
      );
      return;
    }
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("hello fetched world");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const ctx = makeContext(root, { webSearchUrl: `${baseUrl}/search?q={query}` });

    const searchDesc = describeToolCall("web_search", { query: "test query" }, ctx.workspace);
    assert.equal(searchDesc.kind, "search");
    assert.equal(searchDesc.rawInput.variant, undefined);
    assert.equal(searchDesc.rawInput.query, "test query");

    const searchRes = await executeTool("web_search", { query: "test query" }, ctx);
    assert.equal(searchRes.isError, false);
    assert.equal(searchRes.rawOutput.action.type, "search");
    assert.equal(searchRes.rawOutput.action.query, "test query");
    assert.deepEqual(searchRes.rawOutput.action.sources, [{ url: "https://example.com/docs" }]);
    assert.match(searchRes.rawOutput.output, /https:\/\/example\.com\/docs/);

    const emptySearch = await executeTool("web_search", { query: "https://not-a-result.example/foo" }, ctx);
    assert.equal(emptySearch.isError, false);
    assert.equal(emptySearch.rawOutput.action.type, "search");
    assert.deepEqual(emptySearch.rawOutput.action.sources, []);
    assert.equal(emptySearch.rawOutput.output, undefined);

    assert.equal(toolKindForName("web_fetch"), "fetch");
    const fetchDesc = describeToolCall("web_fetch", { url: `${baseUrl}/page` }, ctx.workspace);
    assert.equal(fetchDesc.kind, "fetch");

    const fetchRes = await executeTool("web_fetch", { url: `${baseUrl}/page` }, ctx);
    assert.equal(fetchRes.isError, false);
    assert.match(fetchRes.rawOutput.output, /hello fetched world/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
  }
});

test("inspect_git emits T3-compatible file excerpt for show and text output for diff and conflicts", async () => {
  const root = tempDir("t3-git");
  try {
    execFileSync("git", ["init", "-b", "main"], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: root, stdio: "ignore" });
    const filePath = path.join(root, "app.ts");
    fs.writeFileSync(filePath, "const a = 1;\nconst b = 2;\n", "utf8");
    execFileSync("git", ["add", "app.ts"], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: root, stdio: "ignore" });

    const ctx = makeContext(root);

    const shown = await executeTool("inspect_git", { action: "show", path: "app.ts", rev: "HEAD" }, ctx);
    assert.equal(shown.isError, false);
    assert.equal(shown.rawOutput.type, "text");
    assert.equal(shown.rawOutput.file, undefined);
    assert.equal(
      shown.rawOutput.text,
      `<path>${filePath}</path>\n<content>\n1\tconst a = 1;\n2\tconst b = 2;\n... [showing app.ts @ HEAD, lines 1-2 of 2]\n</content>`,
    );

    const bigFilePath = path.join(root, "big.ts");
    fs.writeFileSync(
      bigFilePath,
      Array.from({ length: 400 }, (_, i) => `const line_${i} = "${"z".repeat(200)}";`).join("\n"),
      "utf8",
    );
    execFileSync("git", ["add", "big.ts"], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "big file"], { cwd: root, stdio: "ignore" });
    const bigShown = await executeTool("inspect_git", { action: "show", path: "big.ts", rev: "HEAD" }, ctx);
    assert.equal(bigShown.isError, false);
    assert.equal(bigShown.rawOutput.type, "text");
    assert.ok(bigShown.rawOutput.text.length <= 32_000, `expected <= 32000, got ${bigShown.rawOutput.text.length}`);
    assert.match(bigShown.rawOutput.text, /big\.ts @ HEAD/);
    assert.match(bigShown.rawOutput.text, /output truncated\]\n<\/content>$/);

    const cleanDiff = await executeTool("inspect_git", { action: "diff" }, ctx);
    assert.equal(cleanDiff.isError, false);
    assert.equal(cleanDiff.rawOutput.type, "text");
    assert.equal(cleanDiff.rawOutput.text, "No differences.");

    fs.writeFileSync(filePath, "const a = 1;\nconst b = 3;\n", "utf8");
    const dirtyDiff = await executeTool("inspect_git", { action: "diff" }, ctx);
    assert.equal(dirtyDiff.isError, false);
    assert.equal(dirtyDiff.rawOutput.type, "text");
    assert.match(dirtyDiff.rawOutput.text, /\+const b = 3;/);

    const fileDiff = await executeTool("inspect_git", { action: "diff", path: "app.ts", rev: "HEAD" }, ctx);
    assert.equal(fileDiff.isError, false);
    assert.equal(fileDiff.rawOutput.type, "text");
    assert.match(fileDiff.rawOutput.text, /^Git diff HEAD \(app\.ts\)\n/);
    assert.match(fileDiff.rawOutput.text, /\+const b = 3;/);

    const conflicts = await executeTool("inspect_git", { action: "conflicts" }, ctx);
    assert.equal(conflicts.isError, false);
    assert.equal(conflicts.rawOutput.type, "text");
    assert.match(conflicts.rawOutput.text, /No conflicted files/);
  } finally {
    removeDir(root);
  }
});
