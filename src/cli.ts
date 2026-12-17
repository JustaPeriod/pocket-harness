#!/usr/bin/env node
import * as path from "node:path";
import * as readline from "node:readline/promises";

import { runAcpServer } from "./acp.js";
import { HarnessCore, HarnessError, type AgentSession } from "./agent.js";
import { ModelCatalog } from "./catalog.js";
import {
  configIssues,
  formatConfigForDoctor,
  loadConfig,
  type HarnessConfig,
  type LoadedConfig,
} from "./config.js";
import { SessionStore } from "./sessionStore.js";
import { detectShell } from "./tools.js";
import type {
  AgentEvent,
  AgentHost,
  PermissionOutcome,
  PermissionRequest,
} from "./types.js";
import { APP_TITLE, VERSION } from "./version.js";

interface CliOptions {
  command: "acp" | "doctor" | "run" | "interactive" | "help" | "version";
  cwd: string;
  autoApprove: boolean;
  prompt?: string;
}

const USAGE = `${APP_TITLE} ${VERSION}

Usage:
  pocket-harness acp
      Run the ACP stdio server. Point T3 Code's Local ACP command at:
      node <this folder>/dist/cli.js acp

  pocket-harness run [--cwd DIR] [--yes] <prompt...>
      Run one prompt and exit. --yes approves edits and shell commands.

  pocket-harness [--cwd DIR] [--yes]
      Start a small interactive terminal session.

  pocket-harness doctor
      Show model configuration, paths, issues, and shell details.

Config:
  POCKET_HARNESS_BASE_URL, POCKET_HARNESS_API_KEY, POCKET_HARNESS_MODEL
  Read from the environment, <harness>/.env, ~/.pocket-harness/.env,
  <harness>/config.json, or ~/.pocket-harness/config.json.
`;

function parseArgs(argv: string[]): CliOptions {
  let cwd = process.cwd();
  let autoApprove = false;
  let command: CliOptions["command"] | undefined;
  const promptParts: string[] = [];

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === "--help" || arg === "-h" || arg === "help") {
      return { command: "help", cwd, autoApprove };
    }
    if (arg === "--version" || arg === "-v" || arg === "version") {
      return { command: "version", cwd, autoApprove };
    }
    if (arg === "--yes" || arg === "-y" || arg === "--auto-approve") {
      autoApprove = true;
      continue;
    }
    if (arg === "--cwd" || arg === "-C") {
      const value = argv[++index];
      if (value === undefined) {
        throw new HarnessError("--cwd needs a directory.");
      }
      cwd = path.resolve(process.cwd(), value);
      continue;
    }
    if (arg.startsWith("--cwd=")) {
      cwd = path.resolve(process.cwd(), arg.slice("--cwd=".length));
      continue;
    }
    if (arg.startsWith("-")) {
      throw new HarnessError(`Unknown option: ${arg}`);
    }
    if (command === undefined) {
      if (arg === "acp" || arg === "doctor" || arg === "run") {
        command = arg;
        continue;
      }
      command = "run";
      promptParts.push(arg);
      continue;
    }
    if (command === "run") {
      promptParts.push(arg);
    } else {
      throw new HarnessError(`Unexpected argument: ${arg}`);
    }
  }

  if (command === undefined) {
    return { command: "interactive", cwd, autoApprove };
  }
  if (command === "run") {
    return { command, cwd, autoApprove, prompt: promptParts.join(" ") };
  }
  return { command, cwd, autoApprove };
}

class CliHost implements AgentHost {
  private lastOutputEndedWithNewline = true;
  private readonly toolTitles = new Map<string, string>();
  private rl: readline.Interface | undefined;

  constructor(
    private readonly model: string,
    private readonly autoApprove: boolean,
  ) {}

  setReadline(rl: readline.Interface | undefined): void {
    this.rl = rl;
  }

  startTurn(): void {
    this.lastOutputEndedWithNewline = true;
    this.toolTitles.clear();
  }

  endTurn(): void {
    if (!this.lastOutputEndedWithNewline) {
      process.stdout.write("\n");
      this.lastOutputEndedWithNewline = true;
    }
  }

  private ensureOutputLineClosed(): void {
    if (!this.lastOutputEndedWithNewline) {
      process.stdout.write("\n");
      this.lastOutputEndedWithNewline = true;
    }
  }

  emit(event: AgentEvent): void {
    switch (event.type) {
      case "message_delta":
        process.stdout.write(event.text);
        if (event.text.length > 0) {
          this.lastOutputEndedWithNewline = event.text.endsWith("\n");
        }
        return;
      case "thought_delta":
        return;
      case "tool_call":
        this.ensureOutputLineClosed();
        this.toolTitles.set(event.toolCallId, event.title);
        process.stderr.write(`  [${event.kind}] ${event.title}\n`);
        return;
      case "tool_call_update":
        if (event.status === "failed") {
          const title = this.toolTitles.get(event.toolCallId) ?? "tool";
          process.stderr.write(`  [failed] ${title}\n`);
        }
        return;
      case "compaction_started":
        this.ensureOutputLineClosed();
        process.stderr.write("  [compact] Compacting context...\n");
        return;
      case "compaction_summary_delta":
        return;
      case "compaction_completed":
        process.stderr.write("  [compact] Context compacted.\n");
        return;
      case "compaction_failed":
        process.stderr.write(`  [compact] Failed: ${event.error}\n`);
        return;
      case "usage_update":
        return;
    }
  }

  async requestPermission(
    request: PermissionRequest,
    signal: AbortSignal,
  ): Promise<PermissionOutcome> {
    this.ensureOutputLineClosed();
    if (this.autoApprove) {
      process.stderr.write(`  [auto-approved] ${request.title}\n`);
      return "allow";
    }
    if (!process.stdin.isTTY || this.rl === undefined) {
      process.stderr.write(`  [denied: non-interactive] ${request.title}\n`);
      return "deny";
    }
    if (signal.aborted) return "cancelled";

    const answer = await new Promise<string>((resolve) => {
      let settled = false;
      const finish = (value: string) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      };
      const onAbort = () => {
        process.stderr.write("\n");
        finish("__ABORT__");
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.rl!.question(`Allow ${request.title}? [y/N] `).then(
        (value) => finish(value),
        () => finish("__ABORT__"),
      );
    });

    if (answer === "__ABORT__" || signal.aborted) return "cancelled";
    const normalized = answer.trim().toLowerCase();
    return normalized === "y" || normalized === "yes" ? "allow" : "deny";
  }

  debug(message: string): void {
    process.stderr.write(`[debug] ${message}\n`);
  }
}

function assertConfigured(config: HarnessConfig, issues: string[]): void {
  const all = configIssues(config, issues);
  if (all.length === 0) return;
  throw new HarnessError(
    `Pocket Harness is not configured:\n${all.map((issue) => `  - ${issue}`).join("\n")}\nSet the POCKET_HARNESS_* values in .env or ~/.pocket-harness/config.json, then run "pocket-harness doctor".`,
  );
}

async function runOneShot(
  loaded: LoadedConfig,
  cwd: string,
  autoApprove: boolean,
  prompt: string,
): Promise<void> {
  assertConfigured(loaded.config, loaded.issues);
  if (prompt.trim().length === 0) {
    throw new HarnessError("No prompt given. Try: pocket-harness run \"list the files\"");
  }
  const catalog = new ModelCatalog(loaded.config, (message) => {
    if (loaded.config.debug) process.stderr.write(`[debug] ${message}\n`);
  });
  const core = new HarnessCore(
    loaded.config,
    new SessionStore(loaded.config.dataDir),
    catalog,
  );
  const session = core.newSession(cwd);
  const host = new CliHost(loaded.config.model, autoApprove);
  const controller = new AbortController();
  const onSigint = () => controller.abort();
  process.once("SIGINT", onSigint);
  const rl = process.stdin.isTTY
    ? readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true })
    : undefined;
  host.setReadline(rl);
  host.startTurn();
  try {
    const stopReason = await core.prompt(session, { text: prompt }, host, controller.signal);
    host.endTurn();
    if (stopReason !== "end_turn") {
      process.stderr.write(`[stopped: ${stopReason}]\n`);
    }
    if (stopReason === "cancelled") process.exitCode = 130;
  } catch (error) {
    host.endTurn();
    throw error;
  } finally {
    process.removeListener("SIGINT", onSigint);
    rl?.close();
  }
}

async function runInteractive(
  loaded: LoadedConfig,
  cwd: string,
  autoApprove: boolean,
): Promise<void> {
  assertConfigured(loaded.config, loaded.issues);
  const catalog = new ModelCatalog(loaded.config, (message) => {
    if (loaded.config.debug) process.stderr.write(`[debug] ${message}\n`);
  });
  const core = new HarnessCore(
    loaded.config,
    new SessionStore(loaded.config.dataDir),
    catalog,
  );
  let session: AgentSession = core.newSession(cwd);
  const host = new CliHost(loaded.config.model, autoApprove);
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stderr,
    terminal: process.stdin.isTTY,
    historySize: 200,
  });
  host.setReadline(rl);
  let activeController: AbortController | undefined;

  rl.on("SIGINT", () => {
    if (activeController !== undefined) {
      activeController.abort();
      return;
    }
    rl.close();
  });

  process.stderr.write(
    `${APP_TITLE} ${VERSION} | model: ${loaded.config.model} | cwd: ${session.cwd}\n` +
      `Type a prompt, or /help, /clear, /exit.\n`,
  );

  try {
    while (true) {
      let line: string;
      try {
        line = await rl.question("› ");
      } catch {
        break;
      }
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      if (trimmed === "/exit" || trimmed === "/quit") break;
      if (trimmed === "/help") {
        process.stderr.write(
          "Commands: /help, /clear (fresh session), /model (show model), /exit\n" +
            "Permission prompts accept y/yes. Press Ctrl+C during a turn to cancel it.\n",
        );
        continue;
      }
      if (trimmed === "/model") {
        process.stderr.write(`model: ${loaded.config.model}\nbaseUrl: ${loaded.config.baseUrl}\n`);
        continue;
      }
      if (trimmed === "/clear") {
        session = core.newSession(session.cwd);
        process.stderr.write("Started a fresh session.\n");
        continue;
      }

      const controller = new AbortController();
      activeController = controller;
      host.startTurn();
      try {
        const stopReason = await core.prompt(session, { text: trimmed }, host, controller.signal);
        host.endTurn();
        if (stopReason !== "end_turn") {
          process.stderr.write(`[stopped: ${stopReason}]\n`);
        }
      } catch (error) {
        host.endTurn();
        process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
      } finally {
        activeController = undefined;
      }
    }
  } finally {
    rl.close();
  }
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (options.command === "help") {
    process.stdout.write(USAGE);
    return;
  }
  if (options.command === "version") {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  const loaded = loadConfig();
  if (options.command === "doctor") {
    const shell = detectShell();
    const lines = [
      `${APP_TITLE} ${VERSION}`,
      `node ${process.version} on ${process.platform} ${process.arch}`,
      `default shell: ${shell.label} (${shell.executable})`,
      formatConfigForDoctor(loaded),
    ];
    process.stdout.write(`${lines.join("\n")}\n`);
    if (loaded.issues.length > 0) process.exitCode = 1;
    return;
  }
  if (options.command === "acp") {
    await runAcpServer(loaded.config);
    return;
  }
  if (options.command === "run") {
    await runOneShot(loaded, options.cwd, options.autoApprove, options.prompt ?? "");
    return;
  }
  await runInteractive(loaded, options.cwd, options.autoApprove);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Error: ${message}\n`);
  process.exitCode = 1;
});
