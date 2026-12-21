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
    assert.match(entries.join("\n"), /instruction discovery finished directories=\d+ files=\d+ duration_ms=\d+/u);
    assert.match(entries.join("\n"), /skill discovery count=\d+ duration_ms=\d+/u);
    assert.match(entries.join("\n"), /system prompt built duration_ms=\d+/u);
    assert.doesNotMatch(entries.join("\n"), /private instruction|nested instruction/u);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("instruction discovery does not scan nested directories at startup", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-discovery-cap-"));
  try {
    for (let index = 0; index < 105; index++) {
      const folder = path.join(root, String(index).padStart(3, "0"));
      fs.mkdirSync(folder);
      fs.writeFileSync(path.join(folder, "AGENTS.md"), `rule ${index}`);
    }
    const entries = [];
    const result = buildSystemPrompt(new Workspace(root), undefined, { debug: (line) => entries.push(line) });
    assert.doesNotMatch(result, /rule 0/u);
    const match = /instruction discovery finished directories=(\d+) files=\d+/u.exec(entries.join("\n"));
    assert.ok(match);
    assert.ok(Number(match[1]) < 105);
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

test("newSession skips saving when persist is false and reuses discovered skills", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-setup-skills-"));
  try {
    const dataDir = path.join(root, "data");
    const workspace = path.join(root, "workspace");
    const skillDir = path.join(workspace, ".pocket-harness", "skills", "fast-check");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: fast-check\ndescription: Run fast check\n---\nInstructions.\n",
    );
    let saves = 0;
    const config = { ...loadConfig().config, debug: false, dataDir };
    const core = new HarnessCore(config, { save() { saves += 1; } });

    const deferred = core.newSession(workspace, [], undefined, { persist: false });
    assert.equal(saves, 0);
    assert.ok(deferred.discoveredSkills?.some((skill) => skill.id === "fast-check"));

    const disabled = core.newSession(workspace, [], undefined, {
      persist: false,
      disabledTools: ["skill"],
    });
    assert.deepEqual(disabled.discoveredSkills, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ACP session/new overlaps model catalog grace wait with MCP connection", async () => {
  const http = await import("node:http");
  const { createAcpApp } = await import("../dist/acp.js");

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-overlap-"));
  const dataDir = path.join(root, "data");
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace, { recursive: true });

  let modelsDelayMs = 0;
  let mcpDelayMs = 220;
  let includeLiveModel = false;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.url === "/v1/models") {
        const models = includeLiveModel
          ? [{ id: "fake-model", context_length: 64000 }, { id: "live-only-model", context_length: 64000 }]
          : [{ id: "fake-model", context_length: 64000 }];
        setTimeout(() => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: models }));
        }, modelsDelayMs);
        return;
      }
      if (req.url === "/mcp") {
        if (req.method !== "POST") {
          res.writeHead(405);
          res.end();
          return;
        }
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (body.method === "initialize") {
          setTimeout(() => {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                protocolVersion: "2025-06-18",
                capabilities: { tools: {} },
                serverInfo: { name: "slow-mcp", version: "1.0.0" },
              },
            }));
          }, mcpDelayMs);
          return;
        }
        if (body.method === "tools/list") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [] } }));
          return;
        }
        res.writeHead(202);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const baseConfig = {
    ...loadConfig().config,
    apiStyle: "chat",
    baseUrl: `${baseUrl}/v1`,
    apiKey: "test",
    model: "fake-model",
    availableModels: undefined,
    dataDir,
    debug: false,
  };

  const openClient = () => {
    const toAgent = new TransformStream();
    const toClient = new TransformStream();
    const { app, close } = createAcpApp(baseConfig);
    app.connect({ readable: toAgent.readable, writable: toClient.writable });
    const writer = toAgent.writable.getWriter();
    const reader = toClient.readable.getReader();
    const pending = new Map();
    let nextId = 1;
    let closed = false;
    const pump = (async () => {
      try {
        while (!closed) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value.id !== undefined && value.method === undefined) {
            const entry = pending.get(value.id);
            if (entry !== undefined) {
              pending.delete(value.id);
              if (value.error !== undefined) entry.reject(Object.assign(new Error(value.error.message), value.error));
              else entry.resolve(value.result);
            }
          }
        }
      } catch {
        // Stream closed during teardown.
      }
    })();
    return {
      request(method, params) {
        const id = nextId++;
        return new Promise((resolve, reject) => {
          pending.set(id, { resolve, reject });
          void writer.write({ jsonrpc: "2.0", id, method, params });
        });
      },
      async close() {
        closed = true;
        close();
        await Promise.allSettled([writer.close(), reader.cancel(), pump]);
      },
    };
  };

  // Seed the warm model catalog cache on disk first.
  const seedClient = openClient();
  try {
    await seedClient.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    await seedClient.request("session/new", { cwd: workspace, mcpServers: [] });
  } finally {
    await seedClient.close();
  }

  // Now make /v1/models slower than the 300ms grace window so the grace wait is exercised.
  modelsDelayMs = 1_500;
  const client = openClient();
  try {
    await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const started = performance.now();
    const created = await client.request("session/new", {
      cwd: workspace,
      mcpServers: [{ type: "http", name: "slow-mcp", url: `${baseUrl}/mcp`, headers: [] }],
    });
    const elapsed = performance.now() - started;
    assert.ok(typeof created.sessionId === "string" && created.sessionId.length > 0);
    // Sequential would take >= 520ms (220ms MCP + 300ms catalog grace); overlapping finishes near 300ms.
    assert.ok(elapsed < 460, `expected MCP connect and catalog grace wait to overlap, took ${Math.round(elapsed)}ms`);
  } finally {
    await client.close();
  }

  // If the live catalog finishes after the grace window while MCP is still connecting,
  // session/new must still return the fresh live models rather than stale cached ones.
  modelsDelayMs = 400;
  mcpDelayMs = 600;
  includeLiveModel = true;
  const freshClient = openClient();
  try {
    await freshClient.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    // Serve a new model in the live catalog that wasn't in the seeded disk cache.
    const liveServerResult = await freshClient.request("session/new", {
      cwd: workspace,
      mcpServers: [{ type: "http", name: "slow-mcp", url: `${baseUrl}/mcp`, headers: [] }],
    });
    const modelOpt = liveServerResult.configOptions?.find((opt) => opt.id === "model");
    assert.ok(modelOpt?.options?.some((opt) => opt.value === "live-only-model"));
  } finally {
    await freshClient.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});
