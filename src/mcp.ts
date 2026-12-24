import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";

import { abortError } from "./abort.js";
import { buildChildEnv } from "./config.js";
import { isValidAttachmentData } from "./sessionStore.js";
import { isWindowsFullyQualifiedPath, windowsSystem32Path } from "./shell.js";
import { TOOL_DEFINITIONS, truncateMiddle } from "./tools.js";
import type {
  ElicitationRequest,
  ElicitationResponse,
  McpCallOutcome,
  McpToolBinding,
  ToolContent,
  ToolDefinition,
  ToolKind,
  WireImage,
} from "./types.js";
import { APP_NAME, VERSION } from "./version.js";

const MCP_PROTOCOL_VERSION = "2025-06-18";
const HANDSHAKE_TIMEOUT_MS = 30_000;
const MAX_MCP_PAGES = 20;
const MAX_MODEL_TOOL_TEXT = 48_000;
const MAX_ACP_TEXT = 24_000;
const MAX_MCP_IMAGE_BYTES = 20 * 1024 * 1024;
// Leave room for several maximum-sized images while bounding a single message.
const MAX_MCP_MESSAGE_CHARS = 128 * 1024 * 1024;
const MAX_MCP_RAW_OUTPUT_CHARS = 48_000;
const MAX_MCP_ACP_TEXT_CHARS = 48_000;
const MAX_MCP_RESULT_IMAGE_CHARS = Math.ceil((40 * 1024 * 1024) / 3) * 4;
const MAX_MCP_ACP_BLOCKS = 100;

function checkMcpImage(data: string, mimeType: string): string | undefined {
  if (!isValidAttachmentData(data)) {
    return `[image omitted: invalid base64 data (${mimeType})]`;
  }
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  const bytes = Math.max(0, Math.floor((data.length * 3) / 4) - padding);
  if (bytes > MAX_MCP_IMAGE_BYTES) {
    return `[image omitted: ${mimeType} exceeds the ${MAX_MCP_IMAGE_BYTES} byte limit (${bytes} bytes)]`;
  }
  return undefined;
}

export interface McpRoot {
  uri: string;
  name?: string;
}

export interface McpStdioServerSpec {
  transport?: "stdio";
  name: string;
  command: string;
  args: string[];
  env: Array<{ name: string; value: string }>;
}

export interface McpHttpServerSpec {
  transport: "http";
  name: string;
  url: string;
  headers: Array<{ name: string; value: string }>;
}

export interface McpSseServerSpec {
  transport: "sse";
  name: string;
  url: string;
  headers: Array<{ name: string; value: string }>;
}

export interface McpAcpServerSpec {
  transport: "acp";
  name: string;
  serverId: string;
}

export type McpServerSpec = McpStdioServerSpec | McpHttpServerSpec | McpSseServerSpec | McpAcpServerSpec;

export interface McpAcpTransport {
  request(method: string, params: unknown, signal: AbortSignal): Promise<unknown>;
  notify(method: string, params: unknown): Promise<void>;
  /** T3 Code currently implements an earlier, connection-oriented draft. */
  allowLegacyT3?: boolean;
}

type McpRequestScope = { sessionId: string; toolCallId: string };

export interface McpConnectionOptions {
  elicitation?: boolean;
  elicitationUrl?: boolean;
  roots?: readonly McpRoot[];
  sampling?: (request: unknown, signal: AbortSignal, callerSessionId?: string) => Promise<unknown>;
  acpTransport?: McpAcpTransport;
}

export interface McpConnectOptions extends McpConnectionOptions {
  onToolsChanged?: (bindings: McpToolBinding[]) => void;
  onConnectionFailure?: (name: string, index: number, reason: string) => void;
  timeoutMs?: number;
}

interface McpRemoteTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: unknown;
  annotations?: Record<string, unknown>;
}

interface McpRemoteResource {
  uri: string;
  name?: string;
  title?: string;
  description?: string;
  mimeType?: string;
}

interface McpRemotePromptArgument {
  name: string;
  description?: string;
  required?: boolean;
}

interface McpRemotePrompt {
  name: string;
  title?: string;
  description?: string;
  arguments?: McpRemotePromptArgument[];
}

interface PendingMcpRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requestMessageId(message: unknown): number | undefined {
  if (!isRecord(message) || typeof message.method !== "string") return undefined;
  return typeof message.id === "number" ? message.id : undefined;
}

function parseRemoteTool(value: unknown): McpRemoteTool | undefined {
  if (!isRecord(value)) return undefined;
  const name = typeof value.name === "string" ? value.name.trim() : "";
  if (name.length === 0) return undefined;
  return {
    name,
    ...(typeof value.title === "string" && value.title.trim().length > 0
      ? { title: value.title.trim() }
      : {}),
    ...(typeof value.description === "string" ? { description: value.description } : {}),
    ...(value.inputSchema !== undefined ? { inputSchema: value.inputSchema } : {}),
    ...(isRecord(value.annotations) ? { annotations: value.annotations } : {}),
  };
}

function parseRemoteResource(value: unknown): McpRemoteResource | undefined {
  if (!isRecord(value)) return undefined;
  const uri = typeof value.uri === "string" ? value.uri.trim() : "";
  if (uri.length === 0) return undefined;
  return {
    uri,
    ...(typeof value.name === "string" ? { name: value.name } : {}),
    ...(typeof value.title === "string" ? { title: value.title } : {}),
    ...(typeof value.description === "string" ? { description: value.description } : {}),
    ...(typeof value.mimeType === "string" ? { mimeType: value.mimeType } : {}),
  };
}

function parseRemotePrompt(value: unknown): McpRemotePrompt | undefined {
  if (!isRecord(value)) return undefined;
  const name = typeof value.name === "string" ? value.name.trim() : "";
  if (name.length === 0) return undefined;
  const promptArguments: McpRemotePromptArgument[] = [];
  if (Array.isArray(value.arguments)) {
    for (const rawArgument of value.arguments) {
      if (!isRecord(rawArgument) || typeof rawArgument.name !== "string") continue;
      promptArguments.push({
        name: rawArgument.name,
        ...(typeof rawArgument.description === "string"
          ? { description: rawArgument.description }
          : {}),
        ...(typeof rawArgument.required === "boolean" ? { required: rawArgument.required } : {}),
      });
    }
  }
  return {
    name,
    ...(typeof value.title === "string" ? { title: value.title } : {}),
    ...(typeof value.description === "string" ? { description: value.description } : {}),
    ...(promptArguments.length > 0 ? { arguments: promptArguments } : {}),
  };
}

function envLookupCaseInsensitive(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper) return value;
  }
  return undefined;
}

function resolveWindowsExecutable(command: string, env: NodeJS.ProcessEnv = process.env): string {
  if (process.platform !== "win32") return command;
  if (isWindowsFullyQualifiedPath(command) || command.includes("\\") || command.includes("/")) return command;
  const extensions = (envLookupCaseInsensitive(env, "PATHEXT") ?? ".EXE;.CMD;.BAT;.COM")
    .split(";")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const extensionsToTry = path.extname(command).length > 0 ? [""] : extensions;
  for (const directory of (envLookupCaseInsensitive(env, "PATH") ?? "").split(path.delimiter)) {
    const cleanDir = directory.trim().replace(/^"(.*)"$/u, "$1");
    if (cleanDir.length === 0 || !isWindowsFullyQualifiedPath(cleanDir)) continue;
    for (const extension of extensionsToTry) {
      const candidate = path.join(cleanDir, command + extension);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // Try the next candidate.
      }
    }
  }
  throw new Error(`MCP server command "${command}" was not found on PATH.`);
}

const CMD_META_CHARS = /([()[\]%!^"`<>&|;, =*?\t])/gu;

function assertSafeCmdText(value: string, label: string): void {
  if (/[\r\n\0]/u.test(value)) {
    throw new Error(`MCP server ${label} cannot contain line breaks or NUL bytes.`);
  }
}

function escapeCmdCommand(command: string): string {
  assertSafeCmdText(command, "command");
  return command.replace(CMD_META_CHARS, "^$1");
}

function quoteCmdArgument(argument: string): string {
  assertSafeCmdText(argument, "argument");
  let escaped = argument.replace(/(\\*)"/gu, "$1$1\\\"").replace(/(\\+)$/u, "$1$1");
  escaped = `"${escaped}"`;
  // Escape once for the outer cmd.exe /c call and once for the batch file's %* re-parse.
  escaped = escaped.replace(CMD_META_CHARS, "^$1").replace(CMD_META_CHARS, "^$1");
  return escaped;
}

function terminateProcessTree(pid: number | undefined): void {
  if (pid === undefined) return;
  if (process.platform === "win32") {
    spawnSync(windowsSystem32Path("taskkill.exe"), ["/PID", String(pid), "/T", "/F"], {
      env: buildChildEnv(process.env),
      stdio: "ignore",
      windowsHide: true,
    });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // The process already exited.
    }
  }
}

function spawnMcpProcess(
  spec: McpStdioServerSpec,
  cwd: string,
): ChildProcessWithoutNullStreams {
  const environment: NodeJS.ProcessEnv = buildChildEnv(process.env);
  for (const entry of spec.env) {
    if (process.platform === "win32") {
      const upper = entry.name.toUpperCase();
      for (const existingKey of Object.keys(environment)) {
        if (existingKey.toUpperCase() === upper) {
          delete environment[existingKey];
        }
      }
    }
    environment[entry.name] = entry.value;
  }
  const options = {
    cwd,
    env: environment,
    windowsHide: true,
    detached: process.platform !== "win32",
    stdio: ["pipe", "pipe", "pipe"] as ["pipe", "pipe", "pipe"],
  };
  if (process.platform === "win32") {
    const executable = resolveWindowsExecutable(spec.command, environment);
    if (/\.(cmd|bat)$/iu.test(executable)) {
      const commandLine = `"${[escapeCmdCommand(executable), ...spec.args.map(quoteCmdArgument)].join(" ")}"`;
      const comSpec = process.env.ComSpec && isWindowsFullyQualifiedPath(process.env.ComSpec)
        ? process.env.ComSpec
        : windowsSystem32Path("cmd.exe");
      return spawn(comSpec, ["/d", "/s", "/c", commandLine], {
        ...options,
        windowsVerbatimArguments: true,
      });
    }
    return spawn(executable, spec.args, options);
  }
  return spawn(spec.command, spec.args, options);
}

async function readSseEvents(
  response: Response,
  onEvent: (event: string, data: string) => void | Promise<void>,
): Promise<void> {
  if (response.body === null) throw new Error("MCP SSE response had no body.");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let eventName = "";
  let dataLines: string[] = [];
  let dataChars = 0;

  const dispatch = async (): Promise<void> => {
    if (dataLines.length === 0) {
      eventName = "";
      return;
    }
    const data = dataLines.join("\n");
    const name = eventName.length > 0 ? eventName : "message";
    eventName = "";
    dataLines = [];
    dataChars = 0;
    if (data.trim().length === 0) return;
    await onEvent(name, data);
  };

  const handleLine = async (rawLine: string): Promise<void> => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0) {
      await dispatch();
      return;
    }
    if (line.startsWith(":")) return;
    if (line.startsWith("event:")) {
      eventName = line.slice(6).trim();
      return;
    }
    if (line.startsWith("data:")) {
      const data = line.slice(5).trimStart();
      dataChars += data.length + 1;
      if (dataChars > MAX_MCP_MESSAGE_CHARS) {
        throw new Error("MCP SSE event exceeded the maximum message size.");
      }
      dataLines.push(data);
      return;
    }
    // Other SSE fields are ignored.
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = decoder.decode(value, { stream: true });
      buffer += chunk;
      if (buffer.length > MAX_MCP_MESSAGE_CHARS) {
        throw new Error("MCP SSE stream exceeded the maximum buffer size.");
      }
      // Avoid repeatedly flattening and searching a large, unfinished data line.
      if (!chunk.includes("\n")) continue;
      let newlineAt = buffer.indexOf("\n");
      while (newlineAt >= 0) {
        const line = buffer.slice(0, newlineAt);
        buffer = buffer.slice(newlineAt + 1);
        await handleLine(line);
        newlineAt = buffer.indexOf("\n");
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0) {
      for (const line of buffer.split(/\r?\n/u)) await handleLine(line);
    }
    await dispatch();
  } finally {
    try {
      await reader.cancel();
    } catch {
      // The stream may already be closed.
    }
  }
}

async function readBoundedResponseText(response: Response, maxChars = MAX_MCP_MESSAGE_CHARS): Promise<string> {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let chars = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = decoder.decode(value, { stream: true });
      chars += chunk.length;
      if (chars > maxChars) throw new Error("MCP response exceeded the maximum message size.");
      chunks.push(chunk);
    }
    const tail = decoder.decode();
    if (chars + tail.length > maxChars) throw new Error("MCP response exceeded the maximum message size.");
    chunks.push(tail);
    return chunks.join("");
  } finally {
    try { await reader.cancel(); } catch { /* The stream may already be closed. */ }
  }
}

abstract class McpConnectionBase {
  readonly name: string;
  protected readonly log?: (message: string) => void;
  private readonly pending = new Map<number, PendingMcpRequest>();
  private nextId = 1;
  protected exited = false;
  protected readonly closeController = new AbortController();
  protected readonly clientCapabilities: Record<string, unknown>;
  protected serverCapabilities: Record<string, unknown> = {};
  protected roots: McpRoot[];
  protected readonly samplingHandler:
    | ((request: unknown, signal: AbortSignal, callerSessionId?: string) => Promise<unknown>)
    | undefined;
  private toolsChangedListener: (() => void) | undefined;
  protected readonly activeElicitors: Array<{
    handler: (request: ElicitationRequest, signal: AbortSignal) => Promise<ElicitationResponse>;
    signal: AbortSignal;
  }> = [];
  private readonly activeCallSignals: AbortSignal[] = [];
  protected readonly activeCallSessionIds: Array<string | undefined> = [];
  private toolCallQueue: Promise<void> = Promise.resolve();

  constructor(
    name: string,
    log?: (message: string) => void,
    options: McpConnectionOptions = {},
  ) {
    this.name = name;
    this.log = log;
    this.roots = [...(options.roots ?? [])];
    this.samplingHandler = options.sampling;
    const capabilities: Record<string, unknown> = {
      roots: { listChanged: true },
    };
    if (options.elicitation === true || options.elicitationUrl === true) {
      capabilities.elicitation = {
        ...(options.elicitation === true ? { form: {} } : {}),
        ...(options.elicitationUrl === true ? { url: {} } : {}),
      };
    }
    if (options.sampling !== undefined) {
      capabilities.sampling = {};
    }
    this.clientCapabilities = capabilities;
  }

  protected abstract sendJson(message: unknown): void;
  protected abstract closeTransport(): void;

  protected afterInitialized(): void {
    // Subclasses can open persistent transport streams here.
  }

  protected markClosed(reason: Error): void {
    if (this.exited) return;
    this.exited = true;
    this.closeController.abort();
    for (const pending of this.pending.values()) pending.reject(reason);
    this.pending.clear();
  }

  protected onPendingAborted(_id: number): void {
    // Subclasses can abort transport work tied to a removed request.
  }

  protected rejectPending(id: number, reason: Error): void {
    const pending = this.pending.get(id);
    if (pending === undefined) return;
    this.pending.delete(id);
    pending.reject(reason);
  }

  protected hasPendingRequest(id: number): boolean {
    return this.pending.has(id);
  }

  protected handleMessage(message: unknown): void {
    if (!isRecord(message)) return;
    if (typeof message.method === "string") {
      const hasId = message.id !== undefined && message.id !== null;
      if (hasId) {
        if (message.method === "ping") {
          this.respond(message.id, {});
        } else if (message.method === "roots/list") {
          this.respond(message.id, { roots: this.roots });
        } else if (message.method === "elicitation/create") {
          void this.handleElicitationRequest(message.id, message.params);
        } else if (message.method === "sampling/createMessage") {
          void this.handleSamplingRequest(message.id, message.params);
        } else {
          this.respondError(message.id, -32601, `Method not found: ${message.method}`);
        }
      } else if (message.method === "notifications/tools/list_changed") {
        this.notifyToolsChanged();
      }
      return;
    }
    this.handleClientResponse(message);
  }

  private createCallbackSignal(signals: readonly AbortSignal[]): {
    signal: AbortSignal;
    cleanup: () => void;
  } {
    const unique = [...new Set(signals)];
    if (unique.length === 0) {
      return { signal: this.closeController.signal, cleanup: () => {} };
    }
    if (unique.length === 1) {
      return { signal: unique[0]!, cleanup: () => {} };
    }
    const controller = new AbortController();
    const check = () => {
      if (this.closeController.signal.aborted || unique.every((entry) => entry.aborted)) {
        controller.abort();
      }
    };
    check();
    if (controller.signal.aborted) {
      return { signal: controller.signal, cleanup: () => {} };
    }
    this.closeController.signal.addEventListener("abort", check, { once: true });
    for (const entry of unique) {
      entry.addEventListener("abort", check, { once: true });
    }
    return {
      signal: controller.signal,
      cleanup: () => {
        this.closeController.signal.removeEventListener("abort", check);
        for (const entry of unique) {
          entry.removeEventListener("abort", check);
        }
      },
    };
  }

  private async handleElicitationRequest(id: unknown, rawParams: unknown): Promise<void> {
    const params = isRecord(rawParams) ? rawParams : {};
    const request: ElicitationRequest = {
      message: typeof params.message === "string" ? params.message : "The tool needs your input.",
      ...(typeof params.mode === "string" ? { mode: params.mode } : {}),
      ...(params.requestedSchema !== undefined ? { requestedSchema: params.requestedSchema } : {}),
      ...(typeof params.url === "string" ? { url: params.url } : {}),
      ...(typeof params.elicitationId === "string" ? { elicitationId: params.elicitationId } : {}),
    };
    const active = this.activeElicitors.find((entry) => !entry.signal.aborted);
    if (active === undefined) {
      this.respond(id, { action: "decline" });
      return;
    }
    const { signal, cleanup } = this.createCallbackSignal(
      this.activeElicitors.map((entry) => entry.signal),
    );
    try {
      const response = await active.handler(request, signal);
      this.respond(id, {
        action: response.action,
        ...(response.content === undefined ? {} : { content: response.content }),
      });
    } catch (error) {
      if (signal.aborted) {
        this.respond(id, { action: "cancel" });
        return;
      }
      this.respondError(id, -32603, `Elicitation failed: ${errorMessage(error)}`);
    } finally {
      cleanup();
    }
  }

  private async handleSamplingRequest(id: unknown, rawParams: unknown): Promise<void> {
    const handler = this.samplingHandler;
    if (handler === undefined) {
      this.respondError(id, -32601, "Sampling is not supported by this client.");
      return;
    }
    const { signal, cleanup } = this.createCallbackSignal(this.activeCallSignals);
    const callerSessionId = this.activeCallSessionIds.at(-1);
    try {
      const result = await handler(rawParams, signal, callerSessionId);
      if (!isRecord(result)) {
        this.respondError(id, -32603, "Sampling returned an invalid result.");
        return;
      }
      this.respond(id, result);
    } catch (error) {
      if (signal.aborted) {
        this.respondError(id, -32800, "Sampling cancelled.");
        return;
      }
      this.respondError(id, -32603, `Sampling failed: ${errorMessage(error)}`);
    } finally {
      cleanup();
    }
  }

  private handleClientResponse(message: Record<string, unknown>): void {
    if (typeof message.id !== "number") return;
    const pending = this.pending.get(message.id);
    if (pending === undefined) return;
    this.pending.delete(message.id);
    if (message.error !== undefined) {
      const errorRecord = isRecord(message.error) ? message.error : {};
      const detail =
        typeof errorRecord.message === "string"
          ? errorRecord.message
          : JSON.stringify(message.error);
      pending.reject(new Error(`MCP server "${this.name}" error: ${detail}`));
      return;
    }
    pending.resolve(message.result);
  }

  private notify(method: string, params: unknown): void {
    if (this.exited) return;
    try {
      this.sendJson({ jsonrpc: "2.0", method, params });
    } catch {
      // The connection is closing.
    }
  }

  protected respond(id: unknown, result: Record<string, unknown>): void {
    if (this.exited) return;
    try {
      this.sendJson({ jsonrpc: "2.0", id, result });
    } catch {
      // The connection is closing.
    }
  }

  protected respondError(id: unknown, code: number, message: string): void {
    if (this.exited) return;
    try {
      this.sendJson({ jsonrpc: "2.0", id, error: { code, message } });
    } catch {
      // The connection is closing.
    }
  }

  protected request(
    method: string,
    params: unknown,
    options: { timeoutMs?: number; signal?: AbortSignal; scope?: McpRequestScope } = {},
  ): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      if (this.exited) {
        reject(new Error(`MCP server "${this.name}" is closed.`));
        return;
      }
      if (options.signal?.aborted) {
        reject(abortError());
        return;
      }
      let timer: NodeJS.Timeout | undefined;
      let abortListener: (() => void) | undefined;
      const cleanup = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        if (options.signal !== undefined && abortListener !== undefined) {
          options.signal.removeEventListener("abort", abortListener);
        }
      };
      const pending: PendingMcpRequest = {
        resolve: (value) => {
          cleanup();
          resolve(value);
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
      };
      this.pending.set(id, pending);
      if (options.timeoutMs !== undefined) {
        timer = setTimeout(() => {
          if (!this.pending.delete(id)) return;
          this.onPendingAborted(id);
          pending.reject(
            new Error(`MCP server "${this.name}" ${method} timed out after ${options.timeoutMs} ms.`),
          );
        }, options.timeoutMs);
        timer.unref?.();
      }
      if (options.signal !== undefined) {
        abortListener = () => {
          if (!this.pending.delete(id)) return;
          this.onPendingAborted(id);
          this.notify("notifications/cancelled", {
            requestId: id,
            reason: "Cancelled by user",
          });
          pending.reject(abortError());
        };
        options.signal.addEventListener("abort", abortListener, { once: true });
      }
      try {
        this.sendJson({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        if (this.pending.delete(id)) {
          this.onPendingAborted(id);
          pending.reject(error instanceof Error ? error : new Error(String(error)));
        }
      }
    });
  }

  setToolsChangedListener(listener: () => void): void {
    this.toolsChangedListener = listener;
  }

  protected notifyToolsChanged(): void {
    this.toolsChangedListener?.();
  }

  updateRoots(roots: readonly McpRoot[]): void {
    this.roots = [...roots];
    this.notify("notifications/roots/list_changed", {});
  }

  supportsResources(): boolean {
    return Object.hasOwn(this.serverCapabilities, "resources");
  }

  supportsTools(): boolean {
    return Object.hasOwn(this.serverCapabilities, "tools");
  }

  supportsPrompts(): boolean {
    return Object.hasOwn(this.serverCapabilities, "prompts");
  }

  async initialize(timeoutMs = HANDSHAKE_TIMEOUT_MS, signal?: AbortSignal): Promise<void> {
    const result = await this.request(
      "initialize",
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: this.clientCapabilities,
        clientInfo: { name: APP_NAME, version: VERSION },
      },
      { timeoutMs, ...(signal === undefined ? {} : { signal }) },
    );
    this.serverCapabilities =
      isRecord(result) && isRecord(result.capabilities) ? result.capabilities : {};
    this.notify("notifications/initialized", {});
    this.afterInitialized();
  }

  async listTools(signal?: AbortSignal): Promise<McpRemoteTool[]> {
    const tools: McpRemoteTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_MCP_PAGES; page++) {
      const result = await this.request(
        "tools/list",
        cursor === undefined ? {} : { cursor },
        { timeoutMs: HANDSHAKE_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) },
      );
      if (!isRecord(result) || !Array.isArray(result.tools)) {
        throw new Error(`MCP server "${this.name}" returned an invalid tools/list response.`);
      }
      for (const rawTool of result.tools) {
        const parsed = parseRemoteTool(rawTool);
        if (parsed !== undefined) tools.push(parsed);
      }
      if (typeof result.nextCursor !== "string" || result.nextCursor.length === 0) {
        return tools;
      }
      cursor = result.nextCursor;
    }
    return tools;
  }

  async listResources(signal?: AbortSignal, scope?: McpRequestScope): Promise<McpRemoteResource[]> {
    const resources: McpRemoteResource[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_MCP_PAGES; page++) {
      const result = await this.request(
        "resources/list",
        cursor === undefined ? {} : { cursor },
        { timeoutMs: HANDSHAKE_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }), ...(scope === undefined ? {} : { scope }) },
      );
      if (!isRecord(result) || !Array.isArray(result.resources)) {
        throw new Error(`MCP server "${this.name}" returned an invalid resources/list response.`);
      }
      for (const rawResource of result.resources) {
        const parsed = parseRemoteResource(rawResource);
        if (parsed !== undefined) resources.push(parsed);
      }
      if (typeof result.nextCursor !== "string" || result.nextCursor.length === 0) {
        return resources;
      }
      cursor = result.nextCursor;
    }
    return resources;
  }

  async readResource(uri: string, signal?: AbortSignal, scope?: McpRequestScope,
    elicit?: (request: ElicitationRequest, signal: AbortSignal) => Promise<ElicitationResponse>): Promise<unknown> {
    const run = () => this.request(
      "resources/read",
      { uri },
      { timeoutMs: HANDSHAKE_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }), ...(scope === undefined ? {} : { scope }) },
    );
    return signal === undefined ? await run() : await this.runInteractive(signal, elicit, run);
  }

  async listPrompts(signal?: AbortSignal, scope?: McpRequestScope): Promise<McpRemotePrompt[]> {
    const prompts: McpRemotePrompt[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_MCP_PAGES; page++) {
      const result = await this.request(
        "prompts/list",
        cursor === undefined ? {} : { cursor },
        { timeoutMs: HANDSHAKE_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }), ...(scope === undefined ? {} : { scope }) },
      );
      if (!isRecord(result) || !Array.isArray(result.prompts)) {
        throw new Error(`MCP server "${this.name}" returned an invalid prompts/list response.`);
      }
      for (const rawPrompt of result.prompts) {
        const parsed = parseRemotePrompt(rawPrompt);
        if (parsed !== undefined) prompts.push(parsed);
      }
      if (typeof result.nextCursor !== "string" || result.nextCursor.length === 0) {
        return prompts;
      }
      cursor = result.nextCursor;
    }
    return prompts;
  }

  async getPrompt(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    scope?: McpRequestScope,
    elicit?: (request: ElicitationRequest, signal: AbortSignal) => Promise<ElicitationResponse>,
  ): Promise<unknown> {
    const run = () => this.request(
      "prompts/get",
      { name, arguments: args },
      { ...(signal === undefined ? {} : { signal }), ...(scope === undefined ? {} : { scope }) },
    );
    return signal === undefined ? await run() : await this.runInteractive(signal, elicit, run);
  }

  private serializeToolCall<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
    if (signal.aborted) return Promise.reject(abortError());
    const previous = this.toolCallQueue;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.toolCallQueue = previous.then(
      () => gate,
      () => gate,
    );
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const onAbortWhileQueued = () => {
        if (settled) return;
        settled = true;
        release();
        reject(abortError());
      };
      signal.addEventListener("abort", onAbortWhileQueued, { once: true });
      void previous.then(
        () => {
          signal.removeEventListener("abort", onAbortWhileQueued);
          if (settled) return;
          if (signal.aborted) {
            settled = true;
            release();
            reject(abortError());
            return;
          }
          run().then(
            (value) => {
              if (!settled) {
                settled = true;
                resolve(value);
              }
              release();
            },
            (error) => {
              if (!settled) {
                settled = true;
                reject(error);
              }
              release();
            },
          );
        },
        () => {
          signal.removeEventListener("abort", onAbortWhileQueued);
          if (!settled) {
            settled = true;
            reject(abortError());
          }
          release();
        },
      );
    });
  }

  private async runInteractive<T>(
    signal: AbortSignal,
    elicit: ((request: ElicitationRequest, signal: AbortSignal) => Promise<ElicitationResponse>) | undefined,
    run: () => Promise<T>,
    callerSessionId?: string,
  ): Promise<T> {
    const canElicit = this.clientCapabilities.elicitation !== undefined && elicit !== undefined;
    const needsSerialization =
      this.clientCapabilities.elicitation !== undefined ||
      this.samplingHandler !== undefined ||
      elicit !== undefined;
    const execute = async (): Promise<T> => {
      const entry = canElicit ? { handler: elicit, signal } : undefined;
      this.activeCallSignals.push(signal);
      this.activeCallSessionIds.push(callerSessionId);
      if (entry !== undefined) this.activeElicitors.push(entry);
      try {
        return await run();
      } finally {
        const signalIndex = this.activeCallSignals.indexOf(signal);
        if (signalIndex >= 0) this.activeCallSignals.splice(signalIndex, 1);
        this.activeCallSessionIds.pop();
        if (entry !== undefined) {
          const index = this.activeElicitors.indexOf(entry);
          if (index >= 0) this.activeElicitors.splice(index, 1);
        }
      }
    };
    return needsSerialization ? await this.serializeToolCall(signal, execute) : await execute();
  }

  async callTool(
    toolName: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    elicit?: (request: ElicitationRequest, signal: AbortSignal) => Promise<ElicitationResponse>,
    scope?: McpRequestScope,
    callerSessionId?: string,
  ): Promise<McpCallOutcome> {
    return await this.runInteractive(signal, elicit, async () => {
      const result = await this.request("tools/call", { name: toolName, arguments: args },
        { signal, ...(scope === undefined ? {} : { scope }) });
      return boundMcpOutcome(convertMcpCallResult(result, toolName));
    }, callerSessionId ?? scope?.sessionId);
  }

  close(): void {
    if (this.exited) return;
    this.markClosed(new Error(`MCP server "${this.name}" closed.`));
    this.closeTransport();
  }
}

/** ACP's current MCP binding uses independent, stateless MCP requests. */
class McpAcpConnection extends McpConnectionBase {
  private readonly transport: McpAcpTransport;
  private readonly serverId: string;
  private legacyConnectionId: string | undefined;

  constructor(spec: McpAcpServerSpec, log: ((message: string) => void) | undefined, options: McpConnectionOptions) {
    super(spec.name, log, options);
    if (options.acpTransport === undefined) throw new Error("MCP over ACP requires an ACP client connection.");
    this.transport = options.acpTransport;
    this.serverId = spec.serverId;
  }

  protected sendJson(message: unknown): void {
    if (this.legacyConnectionId === undefined || !isRecord(message) || typeof message.method !== "string") return;
    // The older T3 bridge only accepts client notifications; it cannot route MCP responses.
    if (message.id !== undefined) return;
    void this.transport.notify("mcp/message", {
      connectionId: this.legacyConnectionId,
      method: message.method,
      params: message.params,
    }).catch(() => {});
  }

  protected closeTransport(): void {
    this.closeController.abort();
    if (this.legacyConnectionId === undefined) return;
    const connectionId = this.legacyConnectionId;
    this.legacyConnectionId = undefined;
    void this.transport.request("mcp/disconnect", { connectionId }, AbortSignal.timeout(5_000)).catch(() => {});
  }

  override async initialize(timeoutMs = HANDSHAKE_TIMEOUT_MS, signal?: AbortSignal): Promise<void> {
    const signals: AbortSignal[] = [AbortSignal.timeout(timeoutMs), this.closeController.signal];
    if (signal !== undefined) signals.push(signal);
    const combinedSignal = AbortSignal.any(signals);
    if (this.transport.allowLegacyT3) {
      // T3's deployed connection-oriented bridge reports an internal error for
      // the newer envelope, so detect that bridge by trying its connect method.
      let connected: unknown;
      let hasLegacyBridge = true;
      try {
        connected = await this.transport.request("mcp/connect", { serverId: this.serverId }, combinedSignal);
      } catch (error) {
        const code = isRecord(error) ? error.code : undefined;
        if (code !== -32601 && code !== -32602) throw error;
        hasLegacyBridge = false;
      }
      if (hasLegacyBridge) {
        if (!isRecord(connected) || typeof connected.connectionId !== "string") {
          throw new Error(`MCP server "${this.name}" returned an invalid connection ID.`);
        }
        if (this.closeController.signal.aborted || combinedSignal.aborted) {
          void this.transport
            .request("mcp/disconnect", { connectionId: connected.connectionId }, AbortSignal.timeout(5_000))
            .catch(() => {});
          throw abortError();
        }
        this.legacyConnectionId = connected.connectionId;
        // The old bridge cannot forward server-initiated requests back to us.
        delete this.clientCapabilities.roots;
        delete this.clientCapabilities.elicitation;
        delete this.clientCapabilities.sampling;
        await super.initialize(timeoutMs, combinedSignal);
        return;
      }
    }
    const result = await this.request("server/discover", {}, { timeoutMs, signal: combinedSignal });
    if (!isRecord(result) || !Array.isArray(result.supportedVersions) || !result.supportedVersions.includes("2026-07-28")) {
      throw new Error(`MCP server "${this.name}" does not support the required stateless protocol version.`);
    }
    this.serverCapabilities = isRecord(result.capabilities) ? result.capabilities : {};
  }

  protected override async request(
    method: string,
    params: unknown,
    options: { timeoutMs?: number; signal?: AbortSignal; scope?: McpRequestScope } = {},
  ): Promise<unknown> {
    if (this.exited) throw new Error(`MCP server "${this.name}" is closed.`);
    const signals = [this.closeController.signal];
    if (options.signal !== undefined) signals.push(options.signal);
    const baseSignal = AbortSignal.any(signals);
    const roundSignal = (): AbortSignal =>
      options.timeoutMs === undefined
        ? baseSignal
        : AbortSignal.any([baseSignal, AbortSignal.timeout(options.timeoutMs)]);
    if (baseSignal.aborted) throw abortError();
    if (this.legacyConnectionId !== undefined) {
      return await this.transport.request("mcp/message", { connectionId: this.legacyConnectionId, method, params }, roundSignal());
    }
    const originalParams = isRecord(params) ? params : {};
    let continuation: Record<string, unknown> = {};
    for (let round = 0; round < 10; round++) {
      const response = await this.transport.request("mcp/message", {
        serverId: this.serverId,
        requestId: randomUUID(),
        ...(options.scope ?? {}),
        method,
        params: {
          ...originalParams,
          ...continuation,
          _meta: {
            ...(isRecord(originalParams._meta) ? originalParams._meta : {}),
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": this.clientCapabilities,
            "io.modelcontextprotocol/clientInfo": { name: APP_NAME, version: VERSION },
          },
        },
      }, roundSignal());
      if (!isRecord(response) || (!Object.hasOwn(response, "result") && !Object.hasOwn(response, "error"))) {
        throw new Error(`MCP server "${this.name}" returned an invalid ACP outcome.`);
      }
      if (!Object.hasOwn(response, "result")) {
        const error = isRecord(response.error) ? response.error : {};
        throw new Error(`MCP server "${this.name}" error: ${typeof error.message === "string" ? error.message : "Unknown error"}`);
      }
      const result = response.result;
      if (!isRecord(result) || result.resultType !== "input_required") return result;
      if ((result.inputRequests !== undefined && !isRecord(result.inputRequests)) ||
          (result.requestState !== undefined && typeof result.requestState !== "string") ||
          (result.inputRequests === undefined && result.requestState === undefined)) {
        throw new Error(`MCP server "${this.name}" returned invalid input requests.`);
      }
      const inputResponses: Record<string, unknown> = {};
      for (const [id, input] of Object.entries(isRecord(result.inputRequests) ? result.inputRequests : {})) {
        if (!isRecord(input) || typeof input.method !== "string") throw new Error("Invalid MCP input request.");
        const inputParams = isRecord(input.params) ? input.params : {};
        if (input.method === "roots/list") {
          inputResponses[id] = { roots: this.roots };
        } else if (input.method === "sampling/createMessage" && this.samplingHandler !== undefined) {
          inputResponses[id] = await this.samplingHandler(
            inputParams,
            baseSignal,
            this.activeCallSessionIds.at(-1) ?? options.scope?.sessionId,
          );
        } else if (input.method === "elicitation/create") {
          const active = this.activeElicitors.find((entry) => !entry.signal.aborted);
          inputResponses[id] = active === undefined ? { action: "decline" } : await active.handler({
            message: typeof inputParams.message === "string" ? inputParams.message : "The tool needs your input.",
            ...(typeof inputParams.mode === "string" ? { mode: inputParams.mode } : {}),
            ...(inputParams.requestedSchema === undefined ? {} : { requestedSchema: inputParams.requestedSchema }),
            ...(typeof inputParams.url === "string" ? { url: inputParams.url } : {}),
            ...(typeof inputParams.elicitationId === "string" ? { elicitationId: inputParams.elicitationId } : {}),
          }, baseSignal);
        } else {
          throw new Error(`Unsupported MCP input request: ${input.method}`);
        }
      }
      continuation = { inputResponses, ...(result.requestState === undefined ? {} : { requestState: result.requestState }) };
    }
    throw new Error(`MCP server "${this.name}" exceeded the interactive request limit.`);
  }
}

class McpStdioConnection extends McpConnectionBase {
  private readonly child: ChildProcessWithoutNullStreams;
  private buffer = "";
  private stderrTail = "";

  constructor(
    spec: McpStdioServerSpec,
    cwd: string,
    log?: (message: string) => void,
    options: McpConnectionOptions = {},
  ) {
    super(spec.name, log, options);
    this.child = spawnMcpProcess(spec, cwd);
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    const consumeStdout = (text: string): void => {
      this.buffer += text;
      if (this.buffer.length > MAX_MCP_MESSAGE_CHARS) {
        this.log?.(
          `MCP server "${this.name}" stdout buffer exceeded the maximum message size.`,
        );
        this.buffer = "";
        this.close();
        return;
      }
      // Large JSON lines can arrive in many chunks; join and parse them only once.
      if (!text.includes("\n")) return;
      let newlineAt = this.buffer.indexOf("\n");
      while (newlineAt >= 0) {
        const line = this.buffer.slice(0, newlineAt);
        this.buffer = this.buffer.slice(newlineAt + 1);
        const trimmed = line.endsWith("\r") ? line.slice(0, -1) : line;
        if (trimmed.trim().length === 0) {
          newlineAt = this.buffer.indexOf("\n");
          continue;
        }
        let message: unknown;
        try {
          message = JSON.parse(trimmed);
        } catch {
          this.log?.(`MCP server "${this.name}" sent invalid JSON.`);
          newlineAt = this.buffer.indexOf("\n");
          continue;
        }
        this.handleMessage(message);
        newlineAt = this.buffer.indexOf("\n");
      }
    };
    this.child.stdout.on("data", (chunk: Buffer | string) => {
      consumeStdout(typeof chunk === "string" ? chunk : stdoutDecoder.write(chunk));
    });
    this.child.stderr.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : stderrDecoder.write(chunk);
      this.stderrTail = `${this.stderrTail}${text}`.slice(-4000);
    });
    this.child.stdin.on("error", () => {
      // The close or error handler reports the failure through pending requests.
    });
    this.child.stdout.on("error", () => {
      // The close or error handler reports the failure through pending requests.
    });
    this.child.stderr.on("error", () => {
      // The close or error handler reports the failure through pending requests.
    });
    this.child.on("error", (error) => {
      this.markClosed(new Error(`MCP server "${this.name}" failed to start: ${errorMessage(error)}`));
    });
    this.child.on("close", (code, signal) => {
      const stdoutTail = stdoutDecoder.end();
      if (stdoutTail.length > 0) consumeStdout(stdoutTail);
      const stderrTail = stderrDecoder.end();
      if (stderrTail.length > 0) {
        this.stderrTail = `${this.stderrTail}${stderrTail}`.slice(-4000);
      }
      if (this.stderrTail.trim().length > 0) {
        this.log?.(`MCP server "${this.name}" stderr: ${truncateMiddle(this.stderrTail.trim(), 1200)}`);
      }
      this.markClosed(
        new Error(
          `MCP server "${this.name}" exited${code === null ? "" : ` with code ${code}`}${signal === null ? "" : ` (${signal})`}.`,
        ),
      );
    });
  }

  protected sendJson(message: unknown): void {
    if (this.exited) throw new Error(`MCP server "${this.name}" is closed.`);
    this.child.stdin.write(`${JSON.stringify(message)}\n`, "utf8", (error) => {
      if (error !== null && error !== undefined) {
        this.log?.(`MCP server "${this.name}" write failed: ${errorMessage(error)}`);
      }
    });
  }

  protected closeTransport(): void {
    try {
      this.child.stdin.end();
    } catch {
      // The pipe may already be closed.
    }
    terminateProcessTree(this.child.pid);
  }
}

function headersToRecord(headers: readonly { name: string; value: string }[]): Record<string, string> {
  const record: Record<string, string> = {};
  for (const header of headers) {
    if (header.name.trim().length > 0) record[header.name] = header.value;
  }
  return record;
}

class McpHttpConnection extends McpConnectionBase {
  private readonly url: string;
  private readonly configuredHeaders: Record<string, string>;
  private sessionId: string | undefined;
  private sendQueue: Promise<void> = Promise.resolve();
  private readonly requestControllers = new Map<number, AbortController>();

  constructor(
    spec: McpHttpServerSpec,
    log?: (message: string) => void,
    options: McpConnectionOptions = {},
  ) {
    super(spec.name, log, options);
    this.url = spec.url;
    this.configuredHeaders = headersToRecord(spec.headers);
  }

  private buildHeaders(accept: string, includeJson: boolean): Record<string, string> {
    const headers: Record<string, string> = { ...this.configuredHeaders };
    const hasAccept = Object.keys(headers).some((key) => key.toLowerCase() === "accept");
    if (!hasAccept) headers.Accept = accept;
    if (includeJson) headers["Content-Type"] = "application/json";
    if (this.sessionId !== undefined) headers["Mcp-Session-Id"] = this.sessionId;
    return headers;
  }

  private handlePayloadText(text: string): void {
    const trimmed = text.trim();
    if (trimmed.length === 0 || trimmed === "[DONE]") return;
    let payload: unknown;
    try {
      payload = JSON.parse(trimmed);
    } catch {
      this.log?.(`MCP server "${this.name}" sent invalid JSON.`);
      return;
    }
    if (Array.isArray(payload)) {
      for (const entry of payload) this.handleMessage(entry);
    } else {
      this.handleMessage(payload);
    }
  }

  protected override onPendingAborted(id: number): void {
    const controller = this.requestControllers.get(id);
    if (controller !== undefined) {
      this.requestControllers.delete(id);
      controller.abort();
    }
  }

  protected sendJson(message: unknown): void {
    if (this.exited) throw new Error(`MCP server "${this.name}" is closed.`);
    const requestId = requestMessageId(message);
    const requestController = requestId !== undefined ? new AbortController() : undefined;
    if (requestId !== undefined && requestController !== undefined) {
      this.requestControllers.set(requestId, requestController);
    }
    const send = async (): Promise<void> => {
      if (
        this.exited ||
        (requestId !== undefined &&
          (!this.hasPendingRequest(requestId) || requestController?.signal.aborted === true))
      ) {
        if (requestId !== undefined && this.requestControllers.get(requestId) === requestController) {
          this.requestControllers.delete(requestId);
        }
        return;
      }
      try {
        await this.postMessage(message, requestId, requestController);
      } catch (error: unknown) {
        if (requestId !== undefined && this.requestControllers.get(requestId) === requestController) {
          this.requestControllers.delete(requestId);
        }
        this.handlePostFailure(error, requestId, requestController);
      }
    };
    // Replies and cancellations must not wait behind the request they unblock.
    const urgent = isRecord(message) &&
      (message.method === "notifications/cancelled" ||
        (message.method === undefined && message.id !== undefined));
    if (urgent) {
      void send();
      return;
    }
    const task = this.sendQueue.then(send);
    this.sendQueue = task.catch(() => {
      // Keep outbound request headers ordered even if a queued message fails.
    });
  }

  private handlePostFailure(
    error: unknown,
    requestId: number | undefined,
    requestController?: AbortController,
  ): void {
    if (this.closeController.signal.aborted || requestController?.signal.aborted) return;
    const reason = error instanceof Error ? error : new Error(String(error));
    this.log?.(`MCP server "${this.name}" HTTP write failed: ${errorMessage(reason)}`);
    if (requestId !== undefined) this.rejectPending(requestId, reason);
  }

  private async postMessage(
    message: unknown,
    requestId: number | undefined,
    requestController?: AbortController,
  ): Promise<void> {
    const signal =
      requestController !== undefined
        ? AbortSignal.any([this.closeController.signal, requestController.signal])
        : AbortSignal.any([this.closeController.signal, AbortSignal.timeout(HANDSHAKE_TIMEOUT_MS)]);
    const response = await fetch(this.url, {
      method: "POST",
      redirect: "manual",
      headers: this.buildHeaders("application/json, text/event-stream", true),
      body: JSON.stringify(message),
      signal,
    });
    if (!response.ok) {
      const detail = (await readBoundedResponseText(response, 4096).catch(() => "")).slice(0, 500);
      throw new Error(
        `MCP server "${this.name}" returned HTTP ${response.status}${detail.trim().length > 0 ? `: ${detail.trim()}` : ""}`,
      );
    }
    const sessionHeader = response.headers.get("mcp-session-id");
    if (sessionHeader !== null && sessionHeader.length > 0) {
      this.sessionId = sessionHeader;
    }
    // A server can keep an SSE response open while awaiting a client callback.
    // Consume it independently so later POSTs can be sent as soon as headers arrive.
    void this.consumePostResponse(response)
      .catch((error: unknown) => {
        this.handlePostFailure(error, requestId, requestController);
      })
      .finally(() => {
        if (requestId !== undefined && this.requestControllers.get(requestId) === requestController) {
          this.requestControllers.delete(requestId);
        }
      });
  }

  private async consumePostResponse(response: Response): Promise<void> {
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (contentType.includes("text/event-stream")) {
      await readSseEvents(response, (_event, data) => {
        this.handlePayloadText(data);
      });
      return;
    }
    if (response.status === 202 || response.status === 204) {
      await readBoundedResponseText(response);
      return;
    }
    const text = await readBoundedResponseText(response);
    if (contentType.includes("json") || text.trim().startsWith("{") || text.trim().startsWith("[")) {
      this.handlePayloadText(text);
    }
  }

  protected override afterInitialized(): void {
    void this.sendQueue
      .then(async () => {
        let reconnecting = false;
        let failures = 0;
        while (!this.exited) {
          const attemptStarted = Date.now();
          try {
            if (await this.openGetStream(reconnecting) === "unsupported") return;
          } catch (error) {
            if (this.closeController.signal.aborted) return;
            this.log?.(`MCP server "${this.name}" GET stream failed: ${errorMessage(error)}`);
          }
          if (this.closeController.signal.aborted) return;
          reconnecting = true;
          if (Date.now() - attemptStarted >= 10_000) failures = 0;
          const waitMs = Math.min(10_000, 250 * 2 ** Math.min(failures++, 6));
          await delay(waitMs, undefined, { signal: this.closeController.signal, ref: false });
        }
      })
      .catch((error: unknown) => {
        if (this.closeController.signal.aborted) return;
        this.log?.(`MCP server "${this.name}" GET stream failed: ${errorMessage(error)}`);
      });
  }

  private async openGetStream(reconnecting: boolean): Promise<"unsupported" | "ended"> {
    const response = await fetch(this.url, {
      method: "GET",
      redirect: "manual",
      headers: this.buildHeaders("text/event-stream", false),
      signal: this.closeController.signal,
    });
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (response.status === 405 || response.status === 501) {
      await readBoundedResponseText(response, 4096).catch(() => "");
      return "unsupported";
    }
    if (!response.ok || !contentType.includes("text/event-stream")) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`MCP server "${this.name}" GET stream returned HTTP ${response.status} without an event stream.`);
    }
    // Notifications may have been missed while disconnected.
    if (reconnecting) this.notifyToolsChanged();
    await readSseEvents(response, (_event, data) => {
      this.handlePayloadText(data);
    });
    return "ended";
  }

  protected closeTransport(): void {
    this.requestControllers.clear();
    // Aborting closeController stops active fetches.
  }
}

class McpSseConnection extends McpConnectionBase {
  private readonly streamUrl: string;
  private readonly configuredHeaders: Record<string, string>;
  private endpointUrl: string | undefined;
  private readonly endpointReady: Promise<void>;
  private resolveEndpoint: () => void = () => {};
  private rejectEndpoint: (error: Error) => void = () => {};
  private readonly requestControllers = new Map<number, AbortController>();

  constructor(
    spec: McpSseServerSpec,
    log?: (message: string) => void,
    options: McpConnectionOptions = {},
  ) {
    super(spec.name, log, options);
    this.streamUrl = spec.url;
    this.configuredHeaders = headersToRecord(spec.headers);
    this.endpointReady = new Promise<void>((resolve, reject) => {
      this.resolveEndpoint = resolve;
      this.rejectEndpoint = reject;
    });
    this.endpointReady.catch(() => {
      // Errors are reported through pending requests and the connection state.
    });
    void this.openSseStream();
  }

  private buildHeaders(includeJson: boolean): Record<string, string> {
    const headers: Record<string, string> = { ...this.configuredHeaders };
    const hasAccept = Object.keys(headers).some((key) => key.toLowerCase() === "accept");
    if (!hasAccept) headers.Accept = "text/event-stream";
    if (includeJson) headers["Content-Type"] = "application/json";
    return headers;
  }

  private handlePayloadText(text: string): void {
    const trimmed = text.trim();
    if (trimmed.length === 0 || trimmed === "[DONE]") return;
    let payload: unknown;
    try {
      payload = JSON.parse(trimmed);
    } catch {
      this.log?.(`MCP server "${this.name}" sent invalid JSON.`);
      return;
    }
    if (Array.isArray(payload)) {
      for (const entry of payload) this.handleMessage(entry);
    } else {
      this.handleMessage(payload);
    }
  }

  private async openSseStream(): Promise<void> {
    try {
      const response = await fetch(this.streamUrl, {
        method: "GET",
        redirect: "manual",
        headers: this.buildHeaders(false),
        signal: this.closeController.signal,
      });
      if (!response.ok) {
        const detail = (await readBoundedResponseText(response, 4096).catch(() => "")).slice(0, 500);
        throw new Error(
          `MCP server "${this.name}" SSE endpoint returned HTTP ${response.status}${detail.trim().length > 0 ? `: ${detail.trim()}` : ""}`,
        );
      }
      const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
      if (!contentType.includes("text/event-stream")) {
        throw new Error(`MCP server "${this.name}" SSE endpoint did not return text/event-stream.`);
      }
      await readSseEvents(response, (event, data) => {
        if (event === "endpoint") {
          const trimmed = data.trim();
          if (trimmed.length > 0) {
            const endpoint = new URL(trimmed, this.streamUrl);
            if (endpoint.origin !== new URL(this.streamUrl).origin) {
              throw new Error(`MCP server "${this.name}" sent a cross-origin SSE endpoint.`);
            }
            this.endpointUrl = endpoint.toString();
            this.resolveEndpoint();
          }
          return;
        }
        this.handlePayloadText(data);
      });
      if (!this.exited && !this.closeController.signal.aborted) {
        const error = new Error(`MCP server "${this.name}" SSE stream closed.`);
        this.rejectEndpoint(error);
        this.markClosed(error);
      }
    } catch (error) {
      if (this.closeController.signal.aborted) return;
      const reason = error instanceof Error ? error : new Error(String(error));
      this.rejectEndpoint(reason);
      this.markClosed(reason);
    }
  }

  protected override onPendingAborted(id: number): void {
    const controller = this.requestControllers.get(id);
    if (controller !== undefined) {
      this.requestControllers.delete(id);
      controller.abort();
    }
  }

  protected sendJson(message: unknown): void {
    if (this.exited) throw new Error(`MCP server "${this.name}" is closed.`);
    const requestId = requestMessageId(message);
    const controller = requestId === undefined ? undefined : new AbortController();
    if (requestId !== undefined && controller !== undefined) this.requestControllers.set(requestId, controller);
    void (async () => {
      try {
        await this.endpointReady;
        if (controller?.signal.aborted || (requestId !== undefined && !this.hasPendingRequest(requestId))) return;
        if (this.exited || this.endpointUrl === undefined) {
          throw new Error(`MCP server "${this.name}" is closed.`);
        }
        const response = await fetch(this.endpointUrl, {
          method: "POST",
          redirect: "manual",
          headers: this.buildHeaders(true),
          body: JSON.stringify(message),
          signal: controller === undefined
            ? AbortSignal.any([this.closeController.signal, AbortSignal.timeout(HANDSHAKE_TIMEOUT_MS)])
            : AbortSignal.any([this.closeController.signal, controller.signal]),
        });
        if (!response.ok) {
          const detail = (await readBoundedResponseText(response, 4096).catch(() => "")).slice(0, 500);
          throw new Error(
            `MCP server "${this.name}" message endpoint returned HTTP ${response.status}${detail.trim().length > 0 ? `: ${detail.trim()}` : ""}`,
          );
        }
        const text = await readBoundedResponseText(response);
        const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
        if (contentType.includes("json") || text.trim().startsWith("{") || text.trim().startsWith("[")) {
          this.handlePayloadText(text);
        }
      } catch (error) {
        if (this.closeController.signal.aborted || controller?.signal.aborted) return;
        const reason = error instanceof Error ? error : new Error(String(error));
        this.log?.(`MCP server "${this.name}" SSE write failed: ${errorMessage(reason)}`);
        if (requestId !== undefined) this.rejectPending(requestId, reason);
      } finally {
        if (requestId !== undefined && this.requestControllers.get(requestId) === controller) this.requestControllers.delete(requestId);
      }
    })();
  }

  protected closeTransport(): void {
    // Aborting closeController stops the SSE fetch.
    this.requestControllers.clear();
  }
}

function createConnection(
  spec: McpServerSpec,
  cwd: string,
  log: ((message: string) => void) | undefined,
  options: McpConnectionOptions,
): McpConnectionBase {
  if (spec.transport === "acp") return new McpAcpConnection(spec, log, options);
  if (spec.transport === "http") return new McpHttpConnection(spec, log, options);
  if (spec.transport === "sse") return new McpSseConnection(spec, log, options);
  return new McpStdioConnection(spec as McpStdioServerSpec, cwd, log, options);
}

function boundMcpRawOutput(value: unknown): unknown {
  let budget = MAX_MCP_RAW_OUTPUT_CHARS;
  const seen = new WeakSet<object>();
  const visit = (item: unknown, depth: number): unknown => {
    if (budget <= 0 || depth > 20) return "[truncated]";
    if (typeof item === "string") {
      const allowed = Math.max(0, budget);
      budget -= Math.min(item.length, allowed) + 4;
      return item.length > allowed ? `${item.slice(0, Math.max(0, allowed - 15))}...[truncated]` : item;
    }
    if (item === null || typeof item !== "object") { budget -= 16; return item; }
    if (seen.has(item)) return "[circular]";
    seen.add(item);
    if (Array.isArray(item)) {
      const result: unknown[] = [];
      for (const entry of item) {
        if (budget <= 0 || result.length >= 1000) { result.push("[truncated]"); break; }
        budget -= 2;
        result.push(visit(entry, depth + 1));
      }
      seen.delete(item);
      return result;
    }
    const result: Record<string, unknown> = {};
    let count = 0;
    for (const key in item) {
      if (!Object.hasOwn(item, key)) continue;
      if (budget <= 0 || count++ >= 1000 || key.length > budget) { result._truncated = true; break; }
      budget -= key.length + 4;
      Object.defineProperty(result, key, { value: visit((item as Record<string, unknown>)[key], depth + 1), enumerable: true, writable: true, configurable: true });
    }
    seen.delete(item);
    return result;
  };
  const bounded = visit(value, 0);
  const serialized = JSON.stringify(bounded);
  if (serialized === undefined || serialized.length <= MAX_MCP_RAW_OUTPUT_CHARS) return bounded;
  // The preview is itself a JSON string, so quotes, backslashes and control
  // characters can expand again when the result is persisted.
  let low = 0;
  let high = Math.min(serialized.length, MAX_MCP_RAW_OUTPUT_CHARS);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const candidate = { truncated: true, preview: serialized.slice(0, middle) };
    if (JSON.stringify(candidate).length <= MAX_MCP_RAW_OUTPUT_CHARS) low = middle;
    else high = middle - 1;
  }
  return { truncated: true, preview: serialized.slice(0, low) };
}

function boundMcpOutcome(outcome: McpCallOutcome): McpCallOutcome {
  let imageChars = 0;
  let imagesOmitted = false;
  const images = outcome.images?.filter((image) => {
    if (imageChars + image.data.length > MAX_MCP_RESULT_IMAGE_CHARS) { imagesOmitted = true; return false; }
    imageChars += image.data.length;
    return true;
  });
  let acpImageChars = 0;
  let acpTextChars = 0;
  let contentOmitted = false;
  const acpContent: ToolContent[] = [];
  for (const block of outcome.acpContent ?? []) {
    if (acpContent.length >= MAX_MCP_ACP_BLOCKS) { contentOmitted = true; break; }
    if (block.type === "content" && block.content.type === "image") {
      if (acpImageChars + block.content.data.length > MAX_MCP_RESULT_IMAGE_CHARS) { contentOmitted = true; continue; }
      acpImageChars += block.content.data.length;
      acpContent.push(block);
    } else if (block.type === "content" && block.content.type === "text") {
      const remaining = MAX_MCP_ACP_TEXT_CHARS - acpTextChars;
      if (remaining <= 0) { contentOmitted = true; continue; }
      const text = block.content.text.slice(0, remaining);
      if (text.length < block.content.text.length) contentOmitted = true;
      acpTextChars += text.length;
      acpContent.push({ type: "content", content: { type: "text", text } });
    } else {
      // Direct MCP conversion produces content blocks; do not persist unbounded extras.
      contentOmitted = true;
    }
  }
  if (contentOmitted) acpContent.push({ type: "content", content: { type: "text", text: "[Additional MCP content omitted due to result limits.]" } });
  const text = imagesOmitted
    ? truncateMiddle(`${outcome.text}\n[Additional MCP images omitted due to result limits.]`, MAX_MODEL_TOOL_TEXT)
    : outcome.text;
  return {
    ...outcome,
    text,
    ...(outcome.rawOutput === undefined ? {} : { rawOutput: boundMcpRawOutput(outcome.rawOutput) }),
    ...(outcome.acpContent === undefined ? {} : { acpContent }),
    ...(outcome.images === undefined ? {} : { images }),
  };
}

function convertMcpCallResult(rawResult: unknown, toolName: string): McpCallOutcome {
  const result = isRecord(rawResult) ? rawResult : {};
  const content = Array.isArray(result.content) ? result.content : [];
  const textParts: string[] = [];
  const acpContent: ToolContent[] = [];
  const images: WireImage[] = [];

  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === "text" && typeof block.text === "string") {
      textParts.push(block.text);
      acpContent.push({
        type: "content",
        content: { type: "text", text: truncateMiddle(block.text, MAX_ACP_TEXT) },
      });
    } else if (block.type === "image" && typeof block.data === "string") {
      const mimeType = typeof block.mimeType === "string" ? block.mimeType : "image/png";
      const omitted = checkMcpImage(block.data, mimeType);
      if (omitted !== undefined) {
        textParts.push(omitted);
        acpContent.push({ type: "content", content: { type: "text", text: omitted } });
      } else {
        textParts.push(`[image returned: ${mimeType}]`);
        images.push({ mimeType, data: block.data });
        acpContent.push({
          type: "content",
          content: { type: "image", data: block.data, mimeType },
        });
      }
    } else if (block.type === "audio") {
      const mimeType = typeof block.mimeType === "string" ? block.mimeType : "audio";
      textParts.push(`[audio returned: ${mimeType}]`);
    } else if (block.type === "resource" && isRecord(block.resource)) {
      const resource = block.resource;
      const uri = typeof resource.uri === "string" ? resource.uri : "resource";
      if (typeof resource.text === "string") {
        const text = `[Resource: ${uri}]\n${resource.text}`;
        textParts.push(text);
        acpContent.push({
          type: "content",
          content: { type: "text", text: truncateMiddle(text, MAX_ACP_TEXT) },
        });
      } else if (typeof resource.blob === "string") {
        const mimeType = typeof resource.mimeType === "string" ? resource.mimeType : "binary";
        if (mimeType.toLowerCase().startsWith("image/")) {
          const omitted = checkMcpImage(resource.blob, mimeType);
          if (omitted !== undefined) {
            textParts.push(omitted);
            acpContent.push({ type: "content", content: { type: "text", text: omitted } });
          } else {
            textParts.push(`[Image resource: ${uri} (${mimeType})]`);
            images.push({ mimeType, data: resource.blob });
            acpContent.push({ type: "content", content: { type: "image", mimeType, data: resource.blob } });
          }
        } else {
          textParts.push(`[Binary resource: ${uri} (${mimeType})]`);
        }
      }
    } else if (block.type === "resource_link") {
      const uri = typeof block.uri === "string" ? block.uri : "resource";
      const name = typeof block.name === "string" ? block.name : uri;
      textParts.push(`[Resource link: ${name}] ${uri}`);
    }
  }

  if (textParts.length === 0 && result.structuredContent !== undefined) {
    try {
      textParts.push(JSON.stringify(result.structuredContent, null, 2));
    } catch {
      textParts.push(String(result.structuredContent));
    }
  }
  const isError = result.isError === true;
  let text = textParts.join("\n\n").trim();
  if (text.length === 0) {
    text = isError
      ? `Error: ${toolName} failed with no error text.`
      : `${toolName} completed with no text output.`;
  }
  const boundedText = truncateMiddle(text, MAX_MODEL_TOOL_TEXT);
  if (acpContent.length === 0) {
    acpContent.push({
      type: "content",
      content: { type: "text", text: truncateMiddle(boundedText, MAX_ACP_TEXT) },
    });
  }
  return {
    text: boundedText,
    isError,
    rawOutput:
      result.structuredContent !== undefined
        ? result.structuredContent
        : { text: truncateMiddle(boundedText, 10_000) },
    acpContent,
    ...(images.length > 0 ? { images } : {}),
  };
}

function textOutcome(text: string, rawOutput?: unknown, isError = false): McpCallOutcome {
  const bounded = truncateMiddle(text, MAX_MODEL_TOOL_TEXT);
  return boundMcpOutcome({
    text: bounded,
    isError,
    rawOutput: rawOutput ?? { text: truncateMiddle(bounded, 10_000) },
    acpContent: [
      {
        type: "content",
        content: { type: "text", text: truncateMiddle(bounded, MAX_ACP_TEXT) },
      },
    ],
  });
}

function convertResourceReadResult(rawResult: unknown, uri: string): McpCallOutcome {
  const result = isRecord(rawResult) ? rawResult : {};
  const contents = Array.isArray(result.contents) ? result.contents : [];
  const textParts: string[] = [];
  const acpContent: ToolContent[] = [];
  const images: WireImage[] = [];
  const sanitizedContents: unknown[] = [];
  let sanitized = false;
  for (const block of contents) {
    if (!isRecord(block)) {
      sanitizedContents.push(block);
      continue;
    }
    const blockUri = typeof block.uri === "string" ? block.uri : uri;
    const mimeType = typeof block.mimeType === "string" ? block.mimeType : undefined;
    if (typeof block.text === "string") {
      sanitizedContents.push(block);
      const text = `[Resource: ${blockUri}${mimeType === undefined ? "" : ` (${mimeType})`}]\n${block.text}`;
      textParts.push(text);
      acpContent.push({
        type: "content",
        content: { type: "text", text: truncateMiddle(text, MAX_ACP_TEXT) },
      });
    } else if (typeof block.blob === "string") {
      if (mimeType !== undefined && mimeType.toLowerCase().startsWith("image/")) {
        const omitted = checkMcpImage(block.blob, mimeType);
        if (omitted !== undefined) {
          sanitized = true;
          sanitizedContents.push({ uri: blockUri, mimeType, text: omitted });
          textParts.push(omitted);
          acpContent.push({ type: "content", content: { type: "text", text: omitted } });
        } else {
          sanitizedContents.push(block);
          images.push({ mimeType, data: block.blob });
          const note = `[Image resource: ${blockUri} (${mimeType})]`;
          textParts.push(note);
          acpContent.push({
            type: "content",
            content: { type: "image", mimeType, data: block.blob },
          });
        }
      } else {
        sanitizedContents.push(block);
        const label = mimeType ?? "binary";
        textParts.push(`[Binary resource: ${blockUri} (${label}, ${block.blob.length} base64 chars)]`);
      }
    } else {
      sanitizedContents.push(block);
    }
  }
  if (textParts.length === 0) textParts.push(`Resource ${uri} returned no content.`);
  const text = textParts.join("\n\n");
  return {
    text: truncateMiddle(text, MAX_MODEL_TOOL_TEXT),
    isError: false,
    rawOutput: sanitized ? { ...result, contents: sanitizedContents } : result,
    acpContent:
      acpContent.length > 0
        ? acpContent
        : [
            {
              type: "content",
              content: { type: "text", text: truncateMiddle(text, MAX_ACP_TEXT) },
            },
          ],
    ...(images.length > 0 ? { images } : {}),
  };
}

function convertPromptResult(rawResult: unknown, name: string): McpCallOutcome {
  const result = isRecord(rawResult) ? rawResult : {};
  const messages = Array.isArray(result.messages) ? result.messages : [];
  const parts: string[] = [`Prompt ${name}:`];
  const images: WireImage[] = [];
  const sanitizedMessages: unknown[] = [];
  let sanitized = false;
  for (const message of messages) {
    if (!isRecord(message)) {
      sanitizedMessages.push(message);
      continue;
    }
    const role = typeof message.role === "string" ? message.role : "user";
    const content = message.content;
    if (typeof content === "string") {
      sanitizedMessages.push(message);
      parts.push(`${role}:\n${content}`);
      continue;
    }
    if (!isRecord(content)) {
      sanitizedMessages.push(message);
      continue;
    }
    if (content.type === "text" && typeof content.text === "string") {
      sanitizedMessages.push(message);
      parts.push(`${role}:\n${content.text}`);
    } else if (content.type === "image" && typeof content.data === "string") {
      const mimeType = typeof content.mimeType === "string" ? content.mimeType : "image/png";
      const omitted = checkMcpImage(content.data, mimeType);
      if (omitted !== undefined) {
        sanitized = true;
        sanitizedMessages.push({ ...message, content: { type: "text", text: omitted } });
        parts.push(`${role}:\n${omitted}`);
      } else {
        sanitizedMessages.push(message);
        images.push({ mimeType, data: content.data });
        parts.push(`${role}:\n[image: ${mimeType}]`);
      }
    } else if (content.type === "resource" && isRecord(content.resource)) {
      const resource = content.resource;
      const uri = typeof resource.uri === "string" ? resource.uri : "resource";
      if (typeof resource.text === "string") {
        sanitizedMessages.push(message);
        parts.push(`${role}:\n[Resource: ${uri}]\n${resource.text}`);
      } else if (
        typeof resource.blob === "string" &&
        typeof resource.mimeType === "string" &&
        resource.mimeType.toLowerCase().startsWith("image/")
      ) {
        const omitted = checkMcpImage(resource.blob, resource.mimeType);
        if (omitted !== undefined) {
          sanitized = true;
          sanitizedMessages.push({
            ...message,
            content: {
              type: "resource",
              resource: { uri, mimeType: resource.mimeType, text: omitted },
            },
          });
          parts.push(`${role}:\n${omitted}`);
        } else {
          sanitizedMessages.push(message);
          images.push({ mimeType: resource.mimeType, data: resource.blob });
          parts.push(`${role}:\n[image: ${resource.mimeType}]`);
        }
      } else {
        sanitizedMessages.push(message);
      }
    } else {
      sanitizedMessages.push(message);
    }
  }
  const text = parts.join("\n\n");
  return {
    text: truncateMiddle(text, MAX_MODEL_TOOL_TEXT),
    isError: false,
    rawOutput: sanitized ? { ...result, messages: sanitizedMessages } : result,
    acpContent: [
      {
        type: "content",
        content: { type: "text", text: truncateMiddle(text, MAX_ACP_TEXT) },
      },
    ],
    ...(images.length > 0 ? { images } : {}),
  };
}

export function sanitizeToolName(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9_-]/gu, "_");
  return cleaned.length > 0 ? cleaned : "tool";
}

export function limitToolName(name: string): string {
  return name.length <= 64 ? name : name.slice(0, 64);
}

export function uniqueModelToolName(base: string, reserved: ReadonlySet<string>): string {
  let candidate = limitToolName(base);
  let suffix = 2;
  while (reserved.has(candidate)) {
    const tail = `_${suffix++}`;
    candidate = `${limitToolName(base).slice(0, 64 - tail.length)}${tail}`;
  }
  return candidate;
}

function normalizeInputSchema(inputSchema: unknown): Record<string, unknown> {
  if (!isRecord(inputSchema)) {
    return { type: "object", properties: {} };
  }
  const schema: Record<string, unknown> = { ...inputSchema };
  delete schema.$schema;
  if (schema.type !== "object") {
    return { type: "object", properties: {} };
  }
  if (!isRecord(schema.properties)) {
    schema.properties = {};
  }
  return schema;
}

function humanizeToolName(name: string): string {
  const spaced = name.replace(/[_-]+/gu, " ").trim();
  if (spaced.length === 0) return name;
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function inferMcpToolKind(tool: McpRemoteTool): ToolKind {
  const lower = tool.name.toLowerCase();
  if (/search|find/u.test(lower)) return "search";
  if (isRecord(tool.annotations) && tool.annotations.readOnlyHint === true) return "read";
  if (/(^|_)(read|get|status|list|capabilities)(_|$)/u.test(lower)) return "read";
  if (/(^|_)(shell|terminal|exec|command)(_|$)/u.test(lower)) return "execute";
  return "other";
}

interface ConnectionToolSet {
  connection: McpConnectionBase;
  tools: McpRemoteTool[];
}

interface SessionConnectionEntry {
  connection: McpConnectionBase;
  tools: McpRemoteTool[];
}

interface SessionMcpState {
  sessionId: string;
  connections: SessionConnectionEntry[];
  roots: McpRoot[];
  onToolsChanged?: (bindings: McpToolBinding[]) => void;
  rebuildChain: Promise<void>;
}

function buildBindings(
  sets: readonly ConnectionToolSet[],
  initialReserved?: ReadonlySet<string>,
): McpToolBinding[] {
  const reserved = new Set(
    initialReserved ?? TOOL_DEFINITIONS.map((tool) => tool.function.name),
  );
  const bindings: McpToolBinding[] = [];
  for (const { connection, tools } of sets) {
    for (const tool of tools) {
      let baseName = sanitizeToolName(tool.name);
      if (reserved.has(limitToolName(baseName))) {
        baseName = `${sanitizeToolName(connection.name)}__${baseName}`;
      }
      const modelName = uniqueModelToolName(baseName, reserved);
      reserved.add(modelName);
      const description =
        tool.description !== undefined && tool.description.trim().length > 0
          ? tool.description
          : `Tool "${tool.name}" from MCP server "${connection.name}".`;
      const definition: ToolDefinition = {
        type: "function",
        function: {
          name: modelName,
          description,
          parameters: normalizeInputSchema(tool.inputSchema),
        },
      };
      const readOnly = isRecord(tool.annotations) && tool.annotations.readOnlyHint === true;
      bindings.push({
        modelName,
        serverName: connection.name,
        mcpName: tool.name,
        title: tool.title ?? humanizeToolName(tool.name),
        kind: inferMcpToolKind(tool),
        readOnly,
        definition,
        call: (args, signal, elicit, scope, callerSessionId) =>
          connection.callTool(tool.name, args, signal, elicit, scope, callerSessionId),
      });
    }
  }
  return bindings;
}

function requiredStringArg(args: Record<string, unknown>, name: string): string {
  const value = args[name];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Argument "${name}" must be a non-empty string.`);
  }
  return value.trim();
}

function optionalStringArg(args: Record<string, unknown>, name: string): string | undefined {
  const value = args[name];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Argument "${name}" must be a non-empty string.`);
  }
  return value.trim();
}

export class McpManager {
  private readonly sessions = new Map<string, SessionMcpState>();

  constructor(private readonly log?: (message: string) => void) {}

  private selectConnection(
    state: SessionMcpState,
    serverName: string | undefined,
    predicate: (connection: McpConnectionBase) => boolean,
    label: string,
  ): McpConnectionBase {
    if (serverName !== undefined) {
      const entry = state.connections.find((candidate) => candidate.connection.name === serverName);
      if (entry === undefined) throw new Error(`Unknown MCP server: ${serverName}.`);
      if (!predicate(entry.connection)) {
        throw new Error(`MCP server "${serverName}" does not expose ${label}.`);
      }
      return entry.connection;
    }
    const matching = state.connections.filter((entry) => predicate(entry.connection));
    if (matching.length === 0) throw new Error(`No connected MCP server exposes ${label}.`);
    if (matching.length > 1) {
      throw new Error(
        `Multiple MCP servers expose ${label}: ${matching.map((entry) => entry.connection.name).join(", ")}. Pass "server" to choose one.`,
      );
    }
    return matching[0]!.connection;
  }

  private buildSessionBindings(state: SessionMcpState): McpToolBinding[] {
    const resourceServers = state.connections.filter((entry) =>
      entry.connection.supportsResources(),
    );
    const promptServers = state.connections.filter((entry) => entry.connection.supportsPrompts());
    const reserved = new Set(TOOL_DEFINITIONS.map((tool) => tool.function.name));
    if (resourceServers.length > 0) {
      reserved.add("mcp_list_resources");
      reserved.add("mcp_read_resource");
    }
    if (promptServers.length > 0) {
      reserved.add("mcp_list_prompts");
      reserved.add("mcp_get_prompt");
    }
    const serverBindings = buildBindings(state.connections, reserved);
    const synthetic: McpToolBinding[] = [];
    if (resourceServers.length > 0) {
      synthetic.push({
        modelName: "mcp_list_resources",
        serverName: "mcp",
        mcpName: "mcp_list_resources",
        title: "List MCP resources",
        kind: "read",
        readOnly: true,
        definition: {
          type: "function",
          function: {
            name: "mcp_list_resources",
            description:
              "List resources exposed by connected MCP servers. Optionally filter by server name.",
            parameters: {
              type: "object",
              properties: {
                server: {
                  type: "string",
                  description: "Optional MCP server name.",
                },
              },
              additionalProperties: false,
            },
          },
        },
        call: async (args, signal, _elicit, scope) => {
          const serverName = optionalStringArg(args, "server");
          const chosen =
            serverName === undefined
              ? resourceServers.map((entry) => entry.connection)
              : [this.selectConnection(state, serverName, (c) => c.supportsResources(), "resources")];
          const resources: Array<Record<string, unknown>> = [];
          const lines: string[] = [];
          for (const connection of chosen) {
            const listed = await connection.listResources(signal, scope);
            for (const resource of listed) {
              resources.push({ server: connection.name, ...resource });
              const label = resource.title ?? resource.name ?? resource.uri;
              lines.push(
                `[${connection.name}] ${label} (${resource.uri})${resource.mimeType === undefined ? "" : ` ${resource.mimeType}`}${resource.description === undefined ? "" : `\n  ${resource.description}`}`,
              );
            }
          }
          return textOutcome(
            lines.length === 0 ? "No MCP resources available." : lines.join("\n"),
            { resources },
          );
        },
      });
      synthetic.push({
        modelName: "mcp_read_resource",
        serverName: "mcp",
        mcpName: "mcp_read_resource",
        title: "Read MCP resource",
        kind: "read",
        readOnly: true,
        definition: {
          type: "function",
          function: {
            name: "mcp_read_resource",
            description: "Read a resource by URI from a connected MCP server.",
            parameters: {
              type: "object",
              properties: {
                server: { type: "string", description: "Optional MCP server name." },
                uri: { type: "string", description: "Resource URI." },
              },
              required: ["uri"],
              additionalProperties: false,
            },
          },
        },
        call: async (args, signal, elicit, scope) => {
          const uri = requiredStringArg(args, "uri");
          const serverName = optionalStringArg(args, "server");
          const connection = this.selectConnection(
            state,
            serverName,
            (candidate) => candidate.supportsResources(),
            "resources",
          );
          const rawResult = await connection.readResource(uri, signal, scope, elicit);
          return boundMcpOutcome(convertResourceReadResult(rawResult, uri));
        },
      });
    }
    if (promptServers.length > 0) {
      synthetic.push({
        modelName: "mcp_list_prompts",
        serverName: "mcp",
        mcpName: "mcp_list_prompts",
        title: "List MCP prompts",
        kind: "read",
        readOnly: true,
        definition: {
          type: "function",
          function: {
            name: "mcp_list_prompts",
            description:
              "List prompt templates exposed by connected MCP servers. Optionally filter by server name.",
            parameters: {
              type: "object",
              properties: {
                server: { type: "string", description: "Optional MCP server name." },
              },
              additionalProperties: false,
            },
          },
        },
        call: async (args, signal, _elicit, scope) => {
          const serverName = optionalStringArg(args, "server");
          const chosen =
            serverName === undefined
              ? promptServers.map((entry) => entry.connection)
              : [this.selectConnection(state, serverName, (c) => c.supportsPrompts(), "prompts")];
          const prompts: Array<Record<string, unknown>> = [];
          const lines: string[] = [];
          for (const connection of chosen) {
            const listed = await connection.listPrompts(signal, scope);
            for (const prompt of listed) {
              prompts.push({ server: connection.name, ...prompt });
              const argsLabel =
                prompt.arguments === undefined || prompt.arguments.length === 0
                  ? ""
                  : ` (${prompt.arguments.map((arg) => `${arg.name}${arg.required === true ? "!" : "?"}`).join(", ")})`;
              lines.push(
                `[${connection.name}] ${prompt.title ?? prompt.name}${argsLabel}${prompt.description === undefined ? "" : `\n  ${prompt.description}`}`,
              );
            }
          }
          return textOutcome(
            lines.length === 0 ? "No MCP prompts available." : lines.join("\n"),
            { prompts },
          );
        },
      });
      synthetic.push({
        modelName: "mcp_get_prompt",
        serverName: "mcp",
        mcpName: "mcp_get_prompt",
        title: "Get MCP prompt",
        kind: "read",
        readOnly: true,
        definition: {
          type: "function",
          function: {
            name: "mcp_get_prompt",
            description: "Expand a prompt template from a connected MCP server.",
            parameters: {
              type: "object",
              properties: {
                server: { type: "string", description: "Optional MCP server name." },
                name: { type: "string", description: "Prompt name." },
                arguments: {
                  type: "object",
                  description: "Prompt arguments as string values.",
                  additionalProperties: true,
                },
              },
              required: ["name"],
              additionalProperties: false,
            },
          },
        },
        call: async (args, signal, elicit, scope) => {
          const name = requiredStringArg(args, "name");
          const serverName = optionalStringArg(args, "server");
          const rawArguments = args.arguments;
          const promptArguments: Record<string, unknown> =
            rawArguments === undefined
              ? {}
              : isRecord(rawArguments)
                ? rawArguments
                : (() => {
                    throw new Error('Argument "arguments" must be a JSON object.');
                  })();
          const connection = this.selectConnection(
            state,
            serverName,
            (candidate) => candidate.supportsPrompts(),
            "prompts",
          );
          const rawResult = await connection.getPrompt(name, promptArguments, signal, scope, elicit);
          return boundMcpOutcome(convertPromptResult(rawResult, name));
        },
      });
    }
    return [...serverBindings, ...synthetic];
  }

  private async refreshTools(
    state: SessionMcpState,
    entry: SessionConnectionEntry,
  ): Promise<void> {
    if (this.sessions.get(state.sessionId) !== state || !state.connections.includes(entry) || !entry.connection.supportsTools()) return;
    try {
      const tools = await entry.connection.listTools();
      if (this.sessions.get(state.sessionId) !== state || !state.connections.includes(entry)) return;
      entry.tools = tools;
      const bindings = this.buildSessionBindings(state);
      this.log?.(
        `MCP server "${entry.connection.name}" refreshed tools (${tools.length} tool(s)).`,
      );
      state.onToolsChanged?.(bindings);
    } catch (error) {
      this.log?.(
        `Could not refresh MCP tools for "${entry.connection.name}": ${errorMessage(error)}`,
      );
    }
  }

  async connectSession(
    sessionId: string,
    servers: readonly McpServerSpec[],
    cwd: string,
    options: McpConnectOptions = {},
  ): Promise<McpToolBinding[]> {
    this.closeSession(sessionId);
    const entries: Array<{ entry: SessionConnectionEntry; index: number }> = [];
    for (let index = 0; index < servers.length; index++) {
      const spec = servers[index]!;
      try {
        entries.push({ entry: { connection: createConnection(spec, cwd, this.log, options), tools: [] }, index });
      } catch (error) {
        options.onConnectionFailure?.(spec.name, index, errorMessage(error));
        this.log?.(
          `Could not connect MCP server "${spec.name}": ${errorMessage(error)}`,
        );
      }
    }
    const state: SessionMcpState = {
      sessionId,
      connections: entries.map((item) => item.entry),
      roots: [...(options.roots ?? [])],
      ...(options.onToolsChanged === undefined ? {} : { onToolsChanged: options.onToolsChanged }),
      rebuildChain: Promise.resolve(),
    };
    for (const { entry } of entries) {
      entry.connection.setToolsChangedListener(() => {
        state.rebuildChain = state.rebuildChain
          .then(() => this.refreshTools(state, entry))
          .catch(() => {
            // refreshTools logs its own errors.
          });
      });
    }
    const connectTimeoutMs = options.timeoutMs ?? HANDSHAKE_TIMEOUT_MS;
    const results = await Promise.all(
      entries.map(async ({ entry, index }) => {
        const started = performance.now();
        try {
          await entry.connection.initialize(connectTimeoutMs);
          entry.tools = entry.connection.supportsTools() ? await entry.connection.listTools() : [];
          this.log?.(
            `Connected MCP server "${entry.connection.name}" with ${entry.tools.length} tool(s).`,
          );
          this.log?.(`Performance: MCP connection server=${entry.connection.name} session=${sessionId} status=completed duration_ms=${Math.round(performance.now() - started)}`);
          return true;
        } catch (error) {
          entry.connection.close();
          options.onConnectionFailure?.(entry.connection.name, index, errorMessage(error));
          this.log?.(
            `Could not connect MCP server "${entry.connection.name}": ${errorMessage(error)}`,
          );
          this.log?.(`Performance: MCP connection server=${entry.connection.name} session=${sessionId} status=failed duration_ms=${Math.round(performance.now() - started)}`);
          return false;
        }
      }),
    );
    state.connections = entries.filter((_item, i) => results[i] === true).map((item) => item.entry);
    this.sessions.set(sessionId, state);
    return this.buildSessionBindings(state);
  }

  async connectAdditionalServers(
    sessionId: string,
    servers: readonly McpServerSpec[],
    cwd: string,
    options: McpConnectOptions = {},
    signal?: AbortSignal,
  ): Promise<McpToolBinding[] | undefined> {
    const state = this.sessions.get(sessionId);
    if (state === undefined || servers.length === 0) return undefined;
    if (signal?.aborted) return undefined;

    const entries: Array<{ entry: SessionConnectionEntry; index: number; toolsDirty: boolean }> = [];
    for (let index = 0; index < servers.length; index++) {
      const spec = servers[index]!;
      try {
        const entry: SessionConnectionEntry = {
          connection: createConnection(spec, cwd, this.log, options),
          tools: [],
        };
        const record = { entry, index, toolsDirty: false };
        entry.connection.setToolsChangedListener(() => {
          if (!state.connections.includes(entry)) {
            record.toolsDirty = true;
            return;
          }
          state.rebuildChain = state.rebuildChain
            .then(() => this.refreshTools(state, entry))
            .catch(() => {
              // refreshTools logs its own errors.
            });
        });
        entries.push(record);
      } catch (error) {
        options.onConnectionFailure?.(spec.name, index, errorMessage(error));
        this.log?.(
          `Could not connect MCP server "${spec.name}": ${errorMessage(error)}`,
        );
      }
    }
    const addedEntries = new Set(entries.map((item) => item.entry));
    const cleanupAdded = (): void => {
      state.connections = state.connections.filter((existing) => !addedEntries.has(existing));
      for (const { entry } of entries) entry.connection.close();
    };
    if (signal !== undefined) {
      if (signal.aborted) {
        cleanupAdded();
        return undefined;
      }
      signal.addEventListener("abort", cleanupAdded, { once: true });
    }
    const retryTimeoutMs = options.timeoutMs ?? 3_000;
    try {
      await Promise.all(
        entries.map(async (record) => {
          const { entry, index } = record;
          const started = performance.now();
          const attemptSignal = signal === undefined
            ? AbortSignal.timeout(retryTimeoutMs)
            : AbortSignal.any([signal, AbortSignal.timeout(retryTimeoutMs)]);
          try {
            await entry.connection.initialize(retryTimeoutMs, attemptSignal);
            entry.tools = entry.connection.supportsTools() ? await entry.connection.listTools(attemptSignal) : [];
            while (record.toolsDirty && entry.connection.supportsTools()) {
              record.toolsDirty = false;
              entry.tools = await entry.connection.listTools(attemptSignal);
            }
            if (signal?.aborted || this.sessions.get(sessionId) !== state) {
              entry.connection.close();
              return false;
            }
            state.connections.push(entry);
            this.log?.(
              `Connected MCP server "${entry.connection.name}" with ${entry.tools.length} tool(s).`,
            );
            this.log?.(`Performance: MCP reconnect server=${entry.connection.name} session=${sessionId} status=completed duration_ms=${Math.round(performance.now() - started)}`);
            return true;
          } catch (error) {
            entry.connection.close();
            options.onConnectionFailure?.(entry.connection.name, index,
              attemptSignal.aborted ? `Connection timed out after ${retryTimeoutMs} ms.` : errorMessage(error));
            this.log?.(
              `Could not connect MCP server "${entry.connection.name}": ${errorMessage(error)}`,
            );
            this.log?.(`Performance: MCP reconnect server=${entry.connection.name} session=${sessionId} status=failed duration_ms=${Math.round(performance.now() - started)}`);
            return false;
          }
        }),
      );
      if (signal?.aborted || this.sessions.get(sessionId) !== state) {
        cleanupAdded();
        return undefined;
      }
      return this.buildSessionBindings(state);
    } finally {
      signal?.removeEventListener("abort", cleanupAdded);
    }
  }

  replaceSession(stagedId: string, sessionId: string): void {
    const staged = this.sessions.get(stagedId);
    if (staged === undefined) throw new Error("Staged MCP session is missing.");
    this.closeSession(sessionId);
    this.sessions.delete(stagedId);
    staged.sessionId = sessionId;
    this.sessions.set(sessionId, staged);
  }

  updateRoots(sessionId: string, roots: readonly McpRoot[]): void {
    const state = this.sessions.get(sessionId);
    if (state === undefined) return;
    state.roots = [...roots];
    for (const entry of state.connections) {
      entry.connection.updateRoots(roots);
    }
  }

  closeSession(sessionId: string): void {
    const state = this.sessions.get(sessionId);
    if (state === undefined) return;
    this.sessions.delete(sessionId);
    for (const entry of state.connections) entry.connection.close();
  }

  closeAll(): void {
    for (const sessionId of [...this.sessions.keys()]) {
      this.closeSession(sessionId);
    }
  }
}
