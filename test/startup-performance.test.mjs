import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { HarnessCore } from "../dist/agent.js";
import { loadConfig } from "../dist/config.js";
import { buildSystemPrompt } from "../dist/prompt.js";
import { Workspace } from "../dist/workspace.js";

test("instruction diagnostics count scanned directories without changing the prompt", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-discovery-"));
  try {
    fs.mkdirSync(path.join(root, "a", "nested"), { recursive: true });
    fs.mkdirSync(path.join(root, "ignored"));
    fs.mkdirSync(path.join(root, "node_modules"));
    fs.writeFileSync(path.join(root, ".gitignore"), "ignored/\n");
    fs.writeFileSync(path.join(root, "AGENTS.md"), "private instruction");
    fs.writeFileSync(path.join(root, "a", "AGENTS.md"), "nested instruction");
    const workspace = new Workspace(root);
    const entries = [];
    const debugPrompt = buildSystemPrompt(workspace, undefined, { debug: (line) => entries.push(line) });
    assert.equal(debugPrompt, buildSystemPrompt(workspace));
    assert.match(entries.join("\n"), /instruction discovery started roots=1/u);
    assert.match(entries.join("\n"), /instruction discovery finished directories=3 queued=0 files=2 unreadable=0 capped=false duration_ms=\d+/u);
    assert.match(entries.join("\n"), /skill discovery count=\d+ duration_ms=\d+/u);
    assert.match(entries.join("\n"), /system prompt built duration_ms=\d+/u);
    assert.doesNotMatch(entries.join("\n"), /private instruction|nested instruction/u);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("instruction diagnostics report when the file cap stops the scan", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-discovery-cap-"));
  try {
    for (let index = 0; index < 105; index++) {
      const folder = path.join(root, String(index).padStart(3, "0"));
      fs.mkdirSync(folder);
      fs.writeFileSync(path.join(folder, "AGENTS.md"), `rule ${index}`);
    }
    const entries = [];
    const result = buildSystemPrompt(new Workspace(root), undefined, { debug: (line) => entries.push(line) });
    assert.match(result, /discovery capped at 100 files/u);
    assert.match(entries.join("\n"), /instruction discovery finished directories=102 queued=4 files=100 unreadable=0 capped=true/u);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("session setup reports a failed initial save and keeps the error", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-setup-failure-"));
  try {
    const dataDir = path.join(root, "data");
    const workspace = path.join(root, "workspace");
    fs.mkdirSync(workspace);
    const config = { ...loadConfig().config, debug: true, dataDir };
    const core = new HarnessCore(config, { save() { throw new Error("save failure"); } });
    assert.throws(() => core.newSession(workspace), /save failure/u);
    const log = fs.readFileSync(path.join(dataDir, "debug.log"), "utf8");
    assert.match(log, /session setup started roots=1/u);
    assert.match(log, /workspace setup duration_ms=\d+/u);
    assert.match(log, /initial session save .*status=failed duration_ms=\d+/u);
    assert.doesNotMatch(log, /session setup finished/u);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
