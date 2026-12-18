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

function messageText(message) {
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .filter((part) => part !== null && typeof part === "object" && part.type === "text")
      .map((part) => part.text)
      .join("\n");
  }
  return "";
}

function lastUserText(body) {
  for (let index = body.messages.length - 1; index >= 0; index--) {
    if (body.messages[index].role === "user") return messageText(body.messages[index]);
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
  const calls = [];
  const server = http.createServer(async (request, response) => {
    const body = await readRequestBody(request);
    calls.push(body);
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

    if (userText === "Remember cli") {
      response.write(sse({ choices: [{ index: 0, delta: { content: "Remembered." } }] }));
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
      response.end("data: [DONE]\n\n");
      return;
    }

    if (userText === "Continue cli") {
      const hasHistory = body.messages.some(
        (message) => message.role === "user" && messageText(message) === "Remember cli",
      );
      response.write(
        sse({
          choices: [
            {
              index: 0,
              delta: { content: hasHistory ? "Resumed with history." : "Missed history." },
            },
          ],
        }),
      );
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
      response.end("data: [DONE]\n\n");
      return;
    }

    if (userText === "Describe cli image") {
      response.write(sse({ choices: [{ index: 0, delta: { content: "Image received." } }] }));
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
      response.end("data: [DONE]\n\n");
      return;
    }

    if (userText === "Ask cli question") {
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
                      id: "call_cli_ask",
                      type: "function",
                      function: {
                        name: "ask_user",
                        arguments: JSON.stringify({ question: "Pick one?" }),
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
      } else {
        response.write(
          sse({
            choices: [
              {
                index: 0,
                delta: {
                  content: toolResult.includes("declined")
                    ? "Question declined."
                    : "Question answered.",
                },
              },
            ],
          }),
        );
        response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
      }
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
    calls,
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

test("CLI lists and resumes sessions, attaches images, and declines questions without a terminal", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-cli2-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-cli2-data-"));
  const model = await startFakeModel();
  const env = {
    POCKET_HARNESS_BASE_URL: model.baseUrl,
    POCKET_HARNESS_API_KEY: "test-key",
    POCKET_HARNESS_MODEL: "fake-model",
    POCKET_HARNESS_DATA_DIR: dataDir,
    POCKET_HARNESS_DEBUG: "0",
  };
  try {
    const seeded = await runCli(["run", "--cwd", workspace, "Remember", "cli"], env);
    assert.equal(seeded.code, 0, seeded.stderr);
    assert.equal(seeded.stdout, "Remembered.\n");

    const listed = await runCli(["sessions"], env);
    assert.equal(listed.code, 0, listed.stderr);
    const line = listed.stdout.trim().split(/\r?\n/u).find((entry) => entry.includes(workspace));
    assert.ok(line, `expected session line for workspace; stdout: ${listed.stdout}`);
    const [sessionId, updatedAt, title, cwd] = line.split("\t");
    assert.match(sessionId, /^ph_[a-z0-9]+$/u);
    assert.ok(updatedAt.length > 0);
    assert.equal(title, "Remember cli");
    assert.equal(cwd, workspace);

    const resumed = await runCli(
      ["run", "--resume", sessionId, "Continue", "cli"],
      env,
    );
    assert.equal(resumed.code, 0, resumed.stderr);
    assert.equal(resumed.stdout, "Resumed with history.\n");
    const resumeCall = model.calls.filter((call) => lastUserText(call) === "Continue cli").at(-1);
    assert.ok(resumeCall);
    assert.ok(
      resumeCall.messages.some(
        (message) => message.role === "assistant" && message.content === "Remembered.",
      ),
    );

    const pngPath = path.join(workspace, "tiny.png");
    const pngData = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
    fs.writeFileSync(pngPath, Buffer.from(pngData, "base64"));
    const image = await runCli(
      ["run", "--cwd", workspace, "Describe", "cli", "image", "--image", pngPath],
      env,
    );
    assert.equal(image.code, 0, image.stderr);
    assert.equal(image.stdout, "Image received.\n");
    const imageCall = model.calls
      .filter((call) => lastUserText(call) === "Describe cli image")
      .at(-1);
    const imageUser = imageCall.messages.filter((message) => message.role === "user").at(-1);
    assert.ok(Array.isArray(imageUser.content));
    assert.ok(
      imageUser.content.some(
        (part) => part.type === "image_url" && part.image_url.url === `data:image/png;base64,${pngData}`,
      ),
    );
    const missingImage = await runCli(
      ["run", "--cwd", workspace, "Describe", "cli", "image", "--image", "missing.png"],
      env,
    );
    assert.equal(missingImage.code, 1);
    assert.match(missingImage.stderr, /Could not read image/);

    const question = await runCli(["run", "--cwd", workspace, "Ask", "cli", "question"], env);
    assert.equal(question.code, 0, question.stderr);
    assert.equal(question.stdout, "Question declined.\n");
    assert.match(question.stderr, /\[other\] Ask user: Pick one\?/);
    const questionCall = model.calls.filter((call) => lastUserText(call) === "Ask cli question").at(-1);
    const questionToolMessage = questionCall.messages
      .filter((message) => message.role === "tool")
      .at(-1);
    assert.match(questionToolMessage.content, /declined/);

    const doctor = await runCli(["doctor"], env);
    assert.equal(doctor.code, 0, doctor.stderr);
    assert.match(doctor.stdout, /archivedMessageLimit:\s+200/);
    assert.match(doctor.stdout, /precomputeCompaction:\s+true/);
  } finally {
    await model.close();
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
