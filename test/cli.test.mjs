import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "dist", "cli.js");

async function readRequestBody(request) {
  let text = "";
  for await (const chunk of request) text += chunk.toString();
  return text.length === 0 ? undefined : JSON.parse(text);
}

function sse(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function lastUserText(body) {
  for (let index = body.messages.length - 1; index >= 0; index--) {
    if (body.messages[index].role === "user") return body.messages[index].content;
  }
  return "";
}

function toolResultAfterLastUser(body) {
  for (let index = body.messages.length - 1; index >= 0; index--) {
    const message = body.messages[index];
    if (message.role === "user") return undefined;
    if (message.role === "tool") return message.content;
  }
  return undefined;
}

async function startFakeModel() {
  const sockets = new Set();
  const server = http.createServer(async (request, response) => {
    const body = await readRequestBody(request);
    const userText = lastUserText(body);
    const toolResult = toolResultAfterLastUser(body);
    response.writeHead(200, { "Content-Type": "text/event-stream" });

    if (userText === "Write cli.txt") {
      if (toolResult === undefined) {
        response.write(
          sse({
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_cli_write",
                      type: "function",
                      function: {
                        name: "write_file",
                        arguments: JSON.stringify({ path: "cli.txt", content: "from cli\n" }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
        );
        response.write(
          sse({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }),
        );
        response.end("data: [DONE]\n\n");
        return;
      }
      response.write(
        sse({
          choices: [{ index: 0, delta: { content: toolResult.startsWith("Error:") ? "Denied gracefully." : "Done from CLI." } }],
        }),
      );
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
      response.end("data: [DONE]\n\n");
      return;
    }

    response.write(sse({ choices: [{ index: 0, delta: { content: "ok" } }] }));
    response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
    response.end("data: [DONE]\n\n");
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function runCli(args, environment) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: ROOT,
      env: { ...process.env, ...environment },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("exit", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

test("CLI one-shot runs tools with --yes, denies without a terminal, and doctor reports config", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-cli-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-cli-data-"));
  const model = await startFakeModel();
  const env = {
    POCKET_HARNESS_BASE_URL: model.baseUrl,
    POCKET_HARNESS_API_KEY: "test-key",
    POCKET_HARNESS_MODEL: "fake-model",
    POCKET_HARNESS_DATA_DIR: dataDir,
    POCKET_HARNESS_DEBUG: "0",
  };
  try {
    const auto = await runCli(
      ["run", "--cwd", workspace, "--yes", "Write", "cli.txt"],
      env,
    );
    assert.equal(auto.code, 0, auto.stderr);
    assert.equal(auto.stdout, "Done from CLI.\n");
    assert.match(auto.stderr, /\[edit\] Write cli\.txt/);
    assert.match(auto.stderr, /\[auto-approved\] Write cli\.txt/);
    assert.equal(fs.readFileSync(path.join(workspace, "cli.txt"), "utf8"), "from cli\n");

    fs.rmSync(path.join(workspace, "cli.txt"));
    const denied = await runCli(
      ["run", "--cwd", workspace, "Write", "cli.txt"],
      env,
    );
    assert.equal(denied.code, 0, denied.stderr);
    assert.equal(denied.stdout, "Denied gracefully.\n");
    assert.match(denied.stderr, /\[denied: non-interactive\] Write cli\.txt/);
    assert.equal(fs.existsSync(path.join(workspace, "cli.txt")), false);

    const doctor = await runCli(["doctor"], env);
    assert.equal(doctor.code, 0, doctor.stderr);
    assert.match(doctor.stdout, /model:\s+fake-model/);
    assert.match(doctor.stdout, /apiKey:\s+set \(8 chars\)/);
    assert.match(doctor.stdout, /default shell:/);
  } finally {
    await model.close();
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
