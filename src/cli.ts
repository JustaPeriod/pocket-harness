#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";
import type * as readline from "node:readline/promises";

import type { AgentSession, HarnessCore } from "./agent.js";
import type { HarnessConfig, LoadedConfig } from "./config.js";
import type { SessionSummary } from "./sessionStore.js";
import type { PromptContent, WireImage } from "./types.js";
import { APP_TITLE, VERSION } from "./version.js";

if (process.platform === "win32") {
  process.env.NoDefaultCurrentDirectoryInExePath = "1";
}

class CliError extends Error {
  override readonly name = "CliError";
}

interface CliOptions {
  command: "acp" | "config" | "doctor" | "run" | "interactive" | "sessions" | "help" | "version";
  cwd: string;
  cwdExplicit: boolean;
  autoApprove: boolean;
  fullAccess: boolean;
  archived: "exclude" | "include" | "only";
  prompt?: string;
  images: string[];
  resume?: string;
  noConfig?: boolean;
  noOpen?: boolean;
  port?: number;
}

const IMAGE_MIME_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
};
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

const USAGE = `${APP_TITLE} ${VERSION}

Usage:
  pocket-harness acp [--full-access]
      Run the ACP stdio server. Point T3 Code's Local ACP command at:
      node <this folder>/dist/cli.js acp

  pocket-harness run [--cwd DIR] [--yes] [--full-access] [--resume ID] [--image FILE]... <prompt...>
      Run one prompt and exit. --yes approves edits and shell commands.
      --full-access also allows file tools outside workspace roots.
      --resume continues a saved session. --image attaches local image files.
      Options come before the prompt; use -- if the prompt starts with a dash.

  pocket-harness [--cwd DIR] [--yes] [--full-access] [--resume ID] [--image FILE]...
      Start a small interactive terminal session.

  pocket-harness sessions [--archived[=exclude|include|only]] [--include-archived]
      List saved sessions with id, update time, token total, title, and cwd.
      Excludes archived sessions by default; --archived shows only archived.

  pocket-harness doctor
      Show model configuration, paths, issues, and shell details.

  pocket-harness config [--no-open] [--port PORT]
      Open a local browser settings page to view and edit configuration.

Interactive commands:
  /help, /clear, /config [--no-open|close], /model, /usage, /image FILE, /images, /clear-images, /resume ID, /sessions [all|archived], /undo, /redo, /branch [title], /tree, /exit

Config:
  POCKET_HARNESS_BASE_URL, POCKET_HARNESS_API_KEY, POCKET_HARNESS_MODEL
  Read from the environment, <harness>/config.json, or ~/.pocket-harness/config.json.
  Pass --no-config (or set POCKET_HARNESS_NO_CONFIG=1) to ignore saved config files.
  Run "pocket-harness config" to edit settings in your browser.
`;

function parseArgs(argv: string[]): CliOptions {
  let cwd = process.cwd();
  let cwdExplicit = false;
  let autoApprove = false;
  let fullAccess = false;
  let archived: CliOptions["archived"] = "exclude";
  let command: CliOptions["command"] | undefined;
  let resume: string | undefined;
  let noConfig = false;
  let noOpen = false;
  let port: number | undefined;
  const promptParts: string[] = [];
  const images: string[] = [];
  let literalPrompt = false;

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    const promptStarted = command === "run" && promptParts.length > 0;
    const bareMetaCommand = command === undefined && promptParts.length === 0;
    if (promptStarted || literalPrompt) {
      promptParts.push(arg);
      continue;
    }
    if (arg === "--" && (command === "run" || command === undefined)) {
      command = "run";
      literalPrompt = true;
      continue;
    }
    if (
      !promptStarted &&
      (arg === "--help" ||
        arg === "-h" ||
        (bareMetaCommand && arg === "help"))
    ) {
      return { command: "help", cwd, cwdExplicit, autoApprove, fullAccess, archived, images, ...(resume ? { resume } : {}) };
    }
    if (
      !promptStarted &&
      (arg === "--version" ||
        arg === "-v" ||
        (bareMetaCommand && arg === "version"))
    ) {
      return { command: "version", cwd, cwdExplicit, autoApprove, fullAccess, archived, images, ...(resume ? { resume } : {}) };
    }
    if (arg === "--yes" || arg === "-y" || arg === "--auto-approve") {
      autoApprove = true;
      continue;
    }
    if (arg === "--full-access") {
      fullAccess = true;
      continue;
    }
    if (arg === "--include-archived") {
      archived = "include";
      continue;
    }
    if (arg === "--archived") {
      const next = argv[index + 1];
      if (next === "exclude" || next === "include" || next === "only") {
        archived = next;
        index += 1;
      } else {
        archived = "only";
      }
      continue;
    }
    if (arg.startsWith("--archived=")) {
      const value = arg.slice("--archived=".length).trim().toLowerCase();
      if (value !== "exclude" && value !== "include" && value !== "only") {
        throw new CliError("--archived must be one of: exclude, include, only.");
      }
      archived = value;
      continue;
    }
    if (arg === "--resume" || arg === "-r") {
      const value = argv[++index];
      if (value === undefined || value.trim().length === 0) {
        throw new CliError("--resume needs a session id.");
      }
      resume = value.trim();
      continue;
    }
    if (arg.startsWith("--resume=")) {
      const value = arg.slice("--resume=".length).trim();
      if (value.length === 0) {
        throw new CliError("--resume needs a session id.");
      }
      resume = value;
      continue;
    }
    if (arg === "--image" || arg === "-i") {
      const value = argv[++index];
      if (value === undefined || value.trim().length === 0) {
        throw new CliError("--image needs a file path.");
      }
      images.push(value.trim());
      continue;
    }
    if (arg.startsWith("--image=")) {
      const value = arg.slice("--image=".length).trim();
      if (value.length === 0) {
        throw new CliError("--image needs a file path.");
      }
      images.push(value);
      continue;
    }
    if (arg === "--cwd" || arg === "-C") {
      const value = argv[++index];
      if (value === undefined) {
        throw new CliError("--cwd needs a directory.");
      }
      cwd = path.resolve(process.cwd(), value);
      cwdExplicit = true;
      continue;
    }
    if (arg.startsWith("--cwd=")) {
      cwd = path.resolve(process.cwd(), arg.slice("--cwd=".length));
      cwdExplicit = true;
      continue;
    }
    if (arg === "--no-config") {
      noConfig = true;
      continue;
    }
    if (arg === "--no-open") {
      noOpen = true;
      continue;
    }
    if (arg === "--port") {
      const value = argv[++index];
      const parsedPort = value === undefined ? Number.NaN : Number(value);
      if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
        throw new CliError("--port needs a port number between 0 and 65535.");
      }
      port = parsedPort;
      continue;
    }
    if (arg.startsWith("--port=")) {
      const parsedPort = Number(arg.slice("--port=".length));
      if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
        throw new CliError("--port needs a port number between 0 and 65535.");
      }
      port = parsedPort;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new CliError(`Unknown option: ${arg}`);
    }
    if (command === undefined) {
      if (arg === "acp" || arg === "doctor" || arg === "run" || arg === "sessions") {
        command = arg;
        continue;
      }
      if (arg === "config" || arg === "settings") {
        command = "config";
        continue;
      }
      command = "run";
      promptParts.push(arg);
      continue;
    }
    if (command === "run") {
      promptParts.push(arg);
    } else {
      throw new CliError(`Unexpected argument: ${arg}`);
    }
  }

  const base = {
    cwd,
    cwdExplicit,
    autoApprove,
    fullAccess,
    archived,
    images,
    ...(resume === undefined ? {} : { resume }),
    ...(noConfig ? { noConfig: true } : {}),
    ...(noOpen ? { noOpen: true } : {}),
    ...(port === undefined ? {} : { port }),
  };
  if (command === undefined) {
    return { command: "interactive", ...base };
  }
  if (command === "run") {
    return { ...base, command, prompt: promptParts.join(" ") };
  }
  return { ...base, command };
}

function readImageAttachment(
  imagePath: string,
  baseDir = process.cwd(),
): { name: string; image: WireImage } {
  const resolved = path.resolve(baseDir, imagePath);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch (error) {
    throw new CliError(
      `Could not read image ${imagePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!stat.isFile()) {
    throw new CliError(`Image path is not a regular file: ${imagePath}`);
  }
  if (stat.size === 0) {
    throw new CliError(`Image file is empty: ${imagePath}`);
  }
  if (stat.size > MAX_IMAGE_BYTES) {
    throw new CliError(
      `Image file ${imagePath} is too large (${stat.size} bytes, limit ${MAX_IMAGE_BYTES}).`,
    );
  }
  let buffer: Buffer;
  try {
    buffer = fs.readFileSync(resolved);
  } catch (error) {
    throw new CliError(
      `Could not read image ${imagePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (buffer.length === 0) {
    throw new CliError(`Image file is empty: ${imagePath}`);
  }
  if (buffer.length > MAX_IMAGE_BYTES) {
    throw new CliError(
      `Image file ${imagePath} is too large (${buffer.length} bytes, limit ${MAX_IMAGE_BYTES}).`,
    );
  }
  const mimeType = IMAGE_MIME_TYPES[path.extname(resolved).toLowerCase()];
  if (mimeType === undefined) {
    throw new CliError(
      `Unsupported image type for ${imagePath}. Supported extensions: .png, .jpg, .jpeg, .gif, .webp, .bmp`,
    );
  }
  return {
    name: imagePath,
    image: { mimeType, data: buffer.toString("base64") },
  };
}

async function assertConfigured(config: HarnessConfig, issues: string[]): Promise<void> {
  const { configIssues } = await import("./config.js");
  const all = configIssues(config, issues);
  if (all.length === 0) return;
  throw new CliError(
    `Pocket Harness is not configured:\n${all.map((issue) => `  - ${issue}`).join("\n")}\nRun "pocket-harness config" or edit ~/.pocket-harness/config.json, then run "pocket-harness doctor".`,
  );
}

async function loadRuntimeModules() {
  const [agentMod, catalogMod, cliHostMod, debugLogMod, extensibilityMod, sessionStoreMod, readlineMod] =
    await Promise.all([
      import("./agent.js"),
      import("./catalog.js"),
      import("./cliHost.js"),
      import("./debugLog.js"),
      import("./extensibility.js"),
      import("./sessionStore.js"),
      import("node:readline/promises"),
    ]);
  return {
    HarnessCore: agentMod.HarnessCore,
    ModelCatalog: catalogMod.ModelCatalog,
    STARTUP_CATALOG_GRACE_MS: catalogMod.STARTUP_CATALOG_GRACE_MS,
    applyModelMetadata: catalogMod.applyModelMetadata,
    CliHost: cliHostMod.CliHost,
    formatTokenCount: cliHostMod.formatTokenCount,
    formatUsageReport: cliHostMod.formatUsageReport,
    writeDebugLog: debugLogMod.writeDebugLog,
    discoverCommands: extensibilityMod.discoverCommands,
    SessionStore: sessionStoreMod.SessionStore,
    readline: readlineMod,
  };
}

type RuntimeModules = Awaited<ReturnType<typeof loadRuntimeModules>>;

function createCore(
  loaded: LoadedConfig,
  runtime: RuntimeModules,
  forceFullAccess = false,
): HarnessCore {
  const catalog = new runtime.ModelCatalog(loaded.config, (message) => {
    if (loaded.config.debug) runtime.writeDebugLog(loaded.config.dataDir, message, "debug");
  });
  return new runtime.HarnessCore(
    loaded.config,
    new runtime.SessionStore(loaded.config.dataDir),
    catalog,
    { forceFullAccess },
  );
}

async function applyCatalogMetadata(
  core: HarnessCore,
  session: AgentSession,
  runtime: RuntimeModules,
): Promise<void> {
  if (core.catalog === undefined || !core.isLiveConfigSession(session)) return;
  const models = await core.catalog.ensureLoaded({ maxWaitMs: runtime.STARTUP_CATALOG_GRACE_MS });
  if (!core.isLiveConfigSession(session)) return;
  runtime.applyModelMetadata(session, session.config ?? core.config, models);
}

function formatSessionLine(
  session: SessionSummary,
  formatTokenCount: (count: number) => string,
): string {
  const title = session.title?.trim() || "(untitled)";
  const label = session.archived === true ? `[archived] ${title}` : title;
  const tokens =
    session.tokenUsage === undefined
      ? "-"
      : `${formatTokenCount(session.tokenUsage.totalTokens)} tokens`;
  return `${session.id}\t${session.updatedAt}\t${tokens}\t${label}\t${session.cwd}\n`;
}

function filterSessions(
  sessions: readonly SessionSummary[],
  archived: CliOptions["archived"],
): SessionSummary[] {
  return sessions.filter((session) => {
    if (session.subagentParentSessionId !== undefined) return false;
    if (archived === "exclude" && session.archived === true) return false;
    if (archived === "only" && session.archived !== true) return false;
    return true;
  });
}

async function runSessions(loaded: LoadedConfig, archived: CliOptions["archived"]): Promise<void> {
  const [{ SessionStore }, { formatTokenCount }] = await Promise.all([
    import("./sessionStore.js"),
    import("./format.js"),
  ]);
  const store = new SessionStore(loaded.config.dataDir);
  const sessions = filterSessions(await store.listAsync(), archived);
  if (sessions.length === 0) {
    process.stdout.write("No saved sessions.\n");
    return;
  }
  process.stdout.write(sessions.map((session) => formatSessionLine(session, formatTokenCount)).join(""));
}

async function loadSessionForCli(
  core: HarnessCore,
  sessionId: string,
  cwd: string,
  cwdExplicit: boolean,
  fullAccess = false,
): Promise<AgentSession> {
  try {
    const session = await core.loadSessionAsync(sessionId, cwdExplicit ? cwd : undefined);
    core.setSessionFullAccess(session, fullAccess);
    return session;
  } catch (error) {
    throw new CliError(
      `Could not resume session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function runOneShot(
  loaded: LoadedConfig,
  options: CliOptions,
): Promise<void> {
  await assertConfigured(loaded.config, loaded.issues);
  const attachments = options.images.map((imagePath) => readImageAttachment(imagePath));
  const prompt = options.prompt ?? "";
  if (prompt.trim().length === 0 && attachments.length === 0) {
    throw new CliError("No prompt given. Try: pocket-harness run \"list the files\"");
  }
  const runtime = await loadRuntimeModules();
  const core = createCore(loaded, runtime, options.fullAccess);
  const session =
    options.resume === undefined
      ? await core.newSession(options.cwd)
      : await loadSessionForCli(core, options.resume, options.cwd, options.cwdExplicit, core.config.fullAccess === true);
  if (core.catalog instanceof runtime.ModelCatalog) {
    core.catalog.setUpdatedListener((models) => {
      if (core.isLiveConfigSession(session)) {
        runtime.applyModelMetadata(session, session.config ?? core.config, models);
      }
    });
  }
  await applyCatalogMetadata(core, session, runtime);
  const host = new runtime.CliHost(session.model, options.autoApprove, {
    ...(process.stdin.isTTY === undefined ? {} : { isTTY: process.stdin.isTTY }),
    debug: loaded.config.sessionsLog,
    dataDir: loaded.config.dataDir,
  });
  const controller = new AbortController();
  const onSigint = () => controller.abort();
  process.once("SIGINT", onSigint);
  const rl = process.stdin.isTTY
    ? runtime.readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true })
    : undefined;
  host.setReadline(rl);
  host.startTurn();
  const content: PromptContent = {
    text: prompt,
    ...(attachments.length === 0
      ? {}
      : { images: attachments.map((attachment) => attachment.image) }),
  };
  try {
    const stopReason = await core.prompt(session, content, host, controller.signal);
    host.endTurn(session.tokenUsage);
    if (stopReason !== "end_turn") {
      process.stderr.write(`[stopped: ${stopReason}]\n`);
    }
    if (stopReason === "cancelled") process.exitCode = 130;
  } catch (error) {
    host.endTurn(session.tokenUsage);
    throw error;
  } finally {
    core.cancelBackgroundWork(session);
    await core.closeConfigUi();
    if (core.catalog instanceof runtime.ModelCatalog) core.catalog.dispose();
    process.removeListener("SIGINT", onSigint);
    rl?.close();
  }
}

async function runInteractive(loaded: LoadedConfig, options: CliOptions): Promise<void> {
  await assertConfigured(loaded.config, loaded.issues);
  const runtime = await loadRuntimeModules();
  const core = createCore(loaded, runtime, options.fullAccess);
  let session: AgentSession =
    options.resume === undefined
      ? await core.newSession(options.cwd)
      : await loadSessionForCli(core, options.resume, options.cwd, options.cwdExplicit, core.config.fullAccess === true);
  if (core.catalog instanceof runtime.ModelCatalog) {
    core.catalog.setUpdatedListener((models) => {
      if (core.isLiveConfigSession(session)) {
        runtime.applyModelMetadata(session, session.config ?? core.config, models);
      }
    });
  }
  await applyCatalogMetadata(core, session, runtime);
  let pendingImages: Array<{ name: string; image: WireImage }> = options.images.map((imagePath) =>
    readImageAttachment(imagePath),
  );
  const host = new runtime.CliHost(session.model, options.autoApprove, {
    ...(process.stdin.isTTY === undefined ? {} : { isTTY: process.stdin.isTTY }),
    debug: loaded.config.sessionsLog,
    dataDir: loaded.config.dataDir,
  });
  let rl!: readline.Interface;
  let activeController: AbortController | undefined;

  const onSigint = () => {
    if (activeController !== undefined) {
      activeController.abort();
      return;
    }
    rl.close();
  };
  const attachReadline = () => {
    rl = runtime.readline.createInterface({
      input: process.stdin,
      output: process.stderr,
      terminal: process.stdin.isTTY,
      historySize: 200,
    });
    rl.on("SIGINT", onSigint);
    host.setReadline(rl, () => {
      const previous = rl;
      attachReadline();
      previous.close();
    });
  };
  attachReadline();

  const printSessions = async (archived: CliOptions["archived"] = "exclude") => {
    const sessions = filterSessions(await core.store.listAsync(), archived);
    if (sessions.length === 0) {
      process.stderr.write("No saved sessions.\n");
      return;
    }
    process.stderr.write(
      sessions.map((entry) => formatSessionLine(entry, runtime.formatTokenCount)).join(""),
    );
  };

  process.stderr.write(
    `${APP_TITLE} ${VERSION} | model: ${session.model} | cwd: ${session.cwd}\n` +
      `${options.resume === undefined ? "Session" : "Resumed session"}: ${session.id}\n` +
      `Type a prompt, or /help. Commands: /help, /clear, /config [--no-open|close], /model, /usage, /image FILE, /images, /clear-images, /resume ID, /sessions [all|archived], /undo, /redo, /branch [title], /tree, /exit.\n`,
  );

  try {
    while (true) {
      let line: string;
      try {
        line = await host.readUserPrompt("› ");
      } catch {
        break;
      }
      const trimmed = line.trim();
      if (trimmed.length === 0 && pendingImages.length === 0) continue;
      if (trimmed === "/exit" || trimmed === "/quit") break;
      if (trimmed === "/help") {
        const customCommands = runtime.discoverCommands(session.workspace.roots);
        process.stderr.write(
          "Commands: /help, /clear (fresh session), /config [--no-open|close] (open local settings page), /model (show model and session), /usage (show token usage), /efficient-mode [on|off|status], /image FILE (queue an image for the next prompt), /images, /clear-images, /resume ID, /sessions [all|archived], /undo, /redo, /branch [title], /tree, /exit\n" +
            (customCommands.length > 0
              ? `Custom commands: ${customCommands.map((command) => `/${command.name}`).join(", ")}\n`
              : "") +
            "Permission prompts accept y/yes. Press Ctrl+C during a turn to cancel it. Question prompts accept a choice or text; leave blank to cancel.\n",
        );
        continue;
      }
      if (trimmed === "/config" || trimmed.startsWith("/config ")) {
        const arg = trimmed.slice("/config".length).trim();
        process.stderr.write(`${await core.handleConfigCommand(arg)}\n`);
        continue;
      }
      if (trimmed === "/undo") {
        process.stderr.write(`${await core.undoSession(session)}\n`);
        continue;
      }
      if (trimmed === "/redo") {
        process.stderr.write(`${await core.redoSession(session)}\n`);
        continue;
      }
      if (trimmed === "/efficient-mode" || trimmed.startsWith("/efficient-mode ")) {
        const arg = trimmed.slice("/efficient-mode".length).trim();
        const outcome = core.handleEfficientModeCommand(session, arg);
        if (outcome.changed) await core.persistSessionAsync(session);
        process.stderr.write(`${outcome.notice}\n`);
        continue;
      }
      if (trimmed === "/branch" || trimmed.startsWith("/branch ")) {
        const title = trimmed.slice("/branch".length).trim();
        const branch = await core.branchSessionAsync(session, title);
        core.cancelBackgroundWork(session);
        await applyCatalogMetadata(core, branch, runtime);
        session = branch;
        pendingImages = [];
        process.stderr.write(
          `Created branch session ${branch.id}${branch.title === undefined ? "" : ` (${branch.title})`}. Switched to the branch.\n`,
        );
        continue;
      }
      if (trimmed === "/tree") {
        const children = session.childSessionIds ?? [];
        process.stderr.write(
          `current: ${session.id}\nparent: ${session.parentSessionId ?? "(none)"}\nchildren: ${children.length === 0 ? "(none)" : children.join(", ")}\n`,
        );
        continue;
      }
      if (trimmed === "/model") {
        process.stderr.write(
          `model: ${session.model}\nreasoning_effort: ${session.reasoningEffort}\nsession: ${session.id}\nbaseUrl: ${(session.config ?? core.config).baseUrl}\n`,
        );
        continue;
      }
      if (trimmed === "/usage") {
        process.stderr.write(
          runtime.formatUsageReport({
            contextUsed: session.contextUsedTokens,
            contextWindow: core.contextWindowSize(session),
            tokenUsage: session.tokenUsage,
          }),
        );
        continue;
      }
      if (trimmed === "/sessions" || trimmed.startsWith("/sessions ")) {
        const arg = trimmed.slice("/sessions".length).trim().toLowerCase();
        if (arg === "all" || arg === "include") await printSessions("include");
        else if (arg === "archived" || arg === "only") await printSessions("only");
        else await printSessions("exclude");
        continue;
      }
      if (trimmed === "/images") {
        if (pendingImages.length === 0) {
          process.stderr.write("No queued images.\n");
        } else {
          process.stderr.write(
            pendingImages
              .map((entry, index) => `${index + 1}. ${entry.name} (${entry.image.mimeType})`)
              .join("\n") + "\n",
          );
        }
        continue;
      }
      if (trimmed === "/clear-images") {
        pendingImages = [];
        process.stderr.write("Cleared queued images.\n");
        continue;
      }
      if (trimmed.startsWith("/image ")) {
        const imagePath = trimmed.slice("/image ".length).trim();
        if (imagePath.length === 0) {
          process.stderr.write("Usage: /image FILE\n");
          continue;
        }
        try {
          const attachment = readImageAttachment(imagePath);
          pendingImages.push(attachment);
          process.stderr.write(`Queued ${attachment.name} (${attachment.image.mimeType}) for the next prompt.\n`);
        } catch (error) {
          process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
        }
        continue;
      }
      if (trimmed.startsWith("/resume ")) {
        const sessionId = trimmed.slice("/resume ".length).trim();
        if (sessionId.length === 0) {
          process.stderr.write("Usage: /resume ID\n");
          continue;
        }
        try {
          const resumed = await loadSessionForCli(core, sessionId, options.cwd, false, core.config.fullAccess === true);
          core.cancelBackgroundWork(session);
          await applyCatalogMetadata(core, resumed, runtime);
          session = resumed;
          process.stderr.write(`Resumed session ${session.id} | model: ${session.model} | cwd: ${session.cwd}\n`);
        } catch (error) {
          process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
        }
        continue;
      }
      if (trimmed === "/clear") {
        const fresh = await core.newSession(session.cwd);
        core.cancelBackgroundWork(session);
        await applyCatalogMetadata(core, fresh, runtime);
        session = fresh;
        pendingImages = [];
        process.stderr.write(`Started a fresh session: ${session.id}\n`);
        continue;
      }

      const controller = new AbortController();
      activeController = controller;
      host.startTurn();
      const content: PromptContent = {
        text: trimmed,
        ...(pendingImages.length === 0
          ? {}
          : { images: pendingImages.map((entry) => entry.image) }),
      };
      pendingImages = [];
      try {
        const sessionCfg = session.config ?? core.config;
        host.setLogging(sessionCfg.sessionsLog, sessionCfg.dataDir);
        const stopReason = await core.prompt(session, content, host, controller.signal);
        host.endTurn(session.tokenUsage);
        if (stopReason !== "end_turn") {
          process.stderr.write(`[stopped: ${stopReason}]\n`);
        }
      } catch (error) {
        host.endTurn(session.tokenUsage);
        process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
      } finally {
        activeController = undefined;
      }
    }
  } finally {
    if (core.catalog instanceof runtime.ModelCatalog) core.catalog.dispose();
    core.cancelBackgroundWork(session);
    await core.closeConfigUi();
    rl.close();
  }
}

async function runEmbeddedNodeScript(
  scriptArg: string | undefined,
  scriptArgs: string[],
): Promise<void> {
  if (!scriptArg || scriptArg.trim().length === 0) {
    process.stderr.write("Error: Missing script path for --run-node-script.\n");
    process.exitCode = 1;
    return;
  }
  const scriptPath = path.resolve(scriptArg);
  if (!fs.existsSync(scriptPath)) {
    process.stderr.write(`Error: Cannot find module '${scriptPath}'\n`);
    process.exitCode = 1;
    return;
  }
  process.argv = [process.execPath, scriptPath, ...scriptArgs];
  const { pathToFileURL } = await import("node:url");
  const scriptUrl = pathToFileURL(scriptPath).href;
  let settled = false;
  const onBeforeExit = (): void => {
    if (!settled && (process.exitCode === undefined || process.exitCode === 0)) {
      process.exitCode = 13;
    }
  };
  process.on("beforeExit", onBeforeExit);
  try {
    await import(scriptUrl);
  } catch (error: unknown) {
    const output = error instanceof Error && error.stack ? error.stack : String(error);
    process.stderr.write(`${output}\n`);
    process.exitCode = process.exitCode && process.exitCode !== 0 ? process.exitCode : 1;
  } finally {
    settled = true;
    process.off("beforeExit", onBeforeExit);
  }
}

async function main(): Promise<void> {
  if (process.argv[2] === "--run-node-script") {
    await runEmbeddedNodeScript(process.argv[3], process.argv.slice(4));
    return;
  }
  const options = parseArgs(process.argv.slice(2));
  if (options.command === "help") {
    process.stdout.write(USAGE);
    return;
  }
  if (options.command === "version") {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  if (options.noConfig) {
    process.env.POCKET_HARNESS_NO_CONFIG = "1";
  }
  if (options.command === "config") {
    const { runConfigUi } = await import("./configUi.js");
    await runConfigUi({
      ...(options.noOpen ? { open: false } : {}),
      ...(options.port === undefined ? {} : { port: options.port }),
    });
    return;
  }

  if (options.command === "doctor") {
    const [{ formatConfigForDoctor, loadConfig }, { detectShell }] = await Promise.all([
      import("./config.js"),
      import("./shell.js"),
    ]);
    const loaded = loadConfig();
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
  if (options.command === "sessions") {
    const { loadConfig } = await import("./config.js");
    await runSessions(loadConfig(), options.archived);
    return;
  }
  if (options.command === "acp") {
    const [{ loadConfig }, { registerRunningAgent }, { writeDebugLog }, { runAcpServer }] =
      await Promise.all([
        import("./config.js"),
        import("./runningAgents.js"),
        import("./debugLog.js"),
        import("./acp.js"),
      ]);
    const registrationStarted = performance.now();
    const release = await registerRunningAgent("acp", options.cwd);
    const registrationMs = Math.round(performance.now() - registrationStarted);
    try {
      const configStarted = performance.now();
      const loaded = loadConfig();
      if (loaded.config.debug) writeDebugLog(loaded.config.dataDir, `Performance: startup mode=acp registration_ms=${registrationMs} config_ms=${Math.round(performance.now() - configStarted)} process_uptime_ms=${Math.round(process.uptime() * 1000)}`, "debug");
      if (options.fullAccess) loaded.config.fullAccess = true;
      await runAcpServer(loaded.config, { forceFullAccess: options.fullAccess });
    } finally {
      release();
    }
    return;
  }
  if (options.command === "run") {
    const [{ loadConfig }, { registerRunningAgent }] = await Promise.all([
      import("./config.js"),
      import("./runningAgents.js"),
    ]);
    const release = await registerRunningAgent("run", options.cwd);
    try {
      const loaded = loadConfig();
      if (options.fullAccess) loaded.config.fullAccess = true;
      await runOneShot(loaded, options);
    } finally {
      release();
    }
    return;
  }
  const [{ loadConfig }, { registerRunningAgent }] = await Promise.all([
    import("./config.js"),
    import("./runningAgents.js"),
  ]);
  const release = await registerRunningAgent("interactive", options.cwd);
  try {
    const loaded = loadConfig();
    if (options.fullAccess) loaded.config.fullAccess = true;
    await runInteractive(loaded, options);
  } finally {
    release();
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Error: ${message}\n`);
  process.exitCode = 1;
});
