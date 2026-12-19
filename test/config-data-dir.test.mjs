import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

test("JSON dataDir is honored, validated, and overridden by the environment", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-config-data-dir-"));
  try {
    const dist = path.join(root, "dist");
    const home = path.join(root, "home");
    fs.mkdirSync(dist);
    fs.mkdirSync(home);
    const originalDist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist");
    for (const file of ["config.js", "version.js"]) fs.copyFileSync(path.join(originalDist, file), path.join(dist, file));
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ type: "module" }));
    const script = `import { loadConfig } from ${JSON.stringify(pathToFileURL(path.join(dist, "config.js")).href)}; console.log(JSON.stringify(loadConfig()));`;
    const env = { ...process.env, HOME: home, USERPROFILE: home };
    delete env.POCKET_HARNESS_DATA_DIR;
    const run = (override = {}) => {
      const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...env, ...override }, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    fs.writeFileSync(path.join(root, "config.json"), JSON.stringify({ dataDir: "chosen-data" }));
    assert.equal(run().config.dataDir, path.join(home, "chosen-data"));
    assert.equal(run({ POCKET_HARNESS_DATA_DIR: path.join(root, "override") }).config.dataDir, path.join(root, "override"));
    fs.writeFileSync(path.join(root, "config.json"), JSON.stringify({ dataDir: 123 }));
    assert.ok(run().issues.some((issue) => issue.includes("POCKET_HARNESS_DATA_DIR must be a string")));

    const trusted = run({ POCKET_HARNESS_TRUSTED_EXTENSION_DIRS: JSON.stringify([path.join(root, "one"), path.join(root, "two")]) });
    assert.deepEqual(trusted.config.trustedExtensionDirs, [path.join(root, "one"), path.join(root, "two")]);
    const badTrusted = run({ POCKET_HARNESS_TRUSTED_EXTENSION_DIRS: "[not valid json" });
    assert.ok(badTrusted.issues.some((issue) => issue.includes("POCKET_HARNESS_TRUSTED_EXTENSION_DIRS")));
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
