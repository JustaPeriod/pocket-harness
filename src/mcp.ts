import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import { abortError } from "./abort.js";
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

export interface McpStdioServerSpec {
  name: string;
  command: string;
  args: string[];
  env: Array<{ name: string; value: string }>;
}

interface McpRemoteTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: unknown;
  annotations?: Record<string, unknown>;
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

function resolveWindowsExecutable(command: string): string {
  if (process.platform !== "win32") return command;
  if (path.isAbsolute(command) || command.includes("\\") || command.includes("/")) return command;
  const extensions = (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
    .split(";")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const extensionsToTry = path.extname(command).length > 0 ? [""] : extensions;
  for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
    const cleanDir = directory.trim().replace(/^"(.*)"$/u, "$1");
    if (cleanDir.length === 0) continue;
    for (const extension of extensionsToTry) {
      const candidate = path.join(cleanDir, command + extension);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // Try the next candidate.
      }
    }
  }
  return command;
}

function quoteCmdArgument(argument: string): string {
  if (argument.length === 0) return '""';
  if (!/[\s"&|<>^%!()]/u.test(argument)) return argument;
  return `"${argument.replace(/"/gu, '""')}"`;
}

function terminateProcessTree(pid: number | undefined): void {
  if (pid === undefined) return;
  if (process.platform === "win32") {
    spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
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
  const environment: NodeJS.ProcessEnv = { ...process.env };
  for (const entry of spec.env) {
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
    const executable = resolveWindowsExecutable(spec.command);
    if (/\.(cmd|bat)$/iu.test(executable)) {
      const commandLine = [executable, ...spec.args].map(quoteCmdArgument).join(" ");
      return spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", commandLine], options);
    }
    return spawn(executable, spec.args, options);
  }
  return spawn(spec.command, spec.args, options);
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

class McpStdioConnection {
  readonly name: string;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly log?: (message: string) => void;
  private readonly pending = new Map<number, PendingMcpRequest>();
  private nextId = 1;
  private buffer = "";
  private stderrTail = "";
  private exited = false;
  private readonly serverCapabilities: Record<string, unknown>;
  private activeElicitor:
    | {
        handler: (request: ElicitationRequest, signal: AbortSignal) => Promise<ElicitationResponse>;
        signal: AbortSignal;
      }
    | undefined;

  constructor(
    spec: McpStdioServerSpec,
    cwd: string,
    log?: (message: string) => void,
    options: { elicitation?: boolean } = {},
  ) {
    this.name = spec.name;
    this.log = log;
    this.serverCapabilities = options.elicitation === true ? { elicitation: { form: {} } } : {};
    this.child = spawnMcpProcess(spec, cwd);
    this.child.stdout.on("data", (chunk: Buffer | string) => {
      this.buffer += chunk.toString();
      let newlineAt = this.buffer.indexOf("\n");
      while (newlineAt >= 0) {
        const line = this.buffer.slice(0, newlineAt);
        this.buffer = this.buffer.slice(newlineAt + 1);
        this.handleLine(line.endsWith("\r") ? line.slice(0, -1) : line);
        newlineAt = this.buffer.indexOf("\n");
      }
    });
    this.child.stderr.on("data", (chunk: Buffer | string) => {
      this.stderrTail = `${this.stderrTail}${chunk.toString()}`.slice(-4000);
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

  private markClosed(reason: Error): void {
    if (this.exited) return;
    this.exited = true;
    for (const pending of this.pending.values()) pending.reject(reason);
    this.pending.clear();
  }

  private writeMessage(message: unknown): void {
    if (this.exited) throw new Error(`MCP server "${this.name}" is closed.`);
    this.child.stdin.write(`${JSON.stringify(message)}\n`, "utf8", (error) => {
      if (error !== null && error !== undefined) {
        this.log?.(`MCP server "${this.name}" write failed: ${errorMessage(error)}`);
      }
    });
  }

  private notify(method: string, params: unknown): void {
    if (this.exited) return;
    try {
      this.writeMessage({ jsonrpc: "2.0", method, params });
    } catch {
      // The connection is closing.
    }
  }

  private respond(id: unknown, result: Record<string, unknown>): void {
    if (this.exited) return;
    try {
      this.writeMessage({ jsonrpc: "2.0", id, result });
    } catch {
      // The connection is closing.
    }
  }

  private respondError(id: unknown, code: number, message: string): void {
    if (this.exited) return;
    try {
      this.writeMessage({ jsonrpc: "2.0", id, error: { code, message } });
    } catch {
      // The connection is closing.
    }
  }

  private handleLine(line: string): void {
    if (line.trim().length === 0) return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      this.log?.(`MCP server "${this.name}" sent invalid JSON.`);
      return;
    }
    if (!isRecord(message)) return;
    if (typeof message.method === "string") {
      if (message.id !== undefined && message.id !== null) {
        if (message.method === "ping") {
          this.respond(message.id, {});
        } else if (message.method === "roots/list") {
          this.respond(message.id, { roots: [] });
        } else if (message.method === "elicitation/create") {
          void this.handleElicitationRequest(message.id, message.params);
        } else {
          this.respondError(message.id, -32601, `Method not found: ${message.method}`);
        }
      }
      return;
    }
    this.handleClientResponse(message);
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
    const active = this.activeElicitor;
    if (active === undefined || active.signal.aborted) {
      this.respond(id, { action: "decline" });
      return;
    }
    try {
      const response = await active.handler(request, active.signal);
      this.respond(id, {
        action: response.action,
        ...(response.content === undefined ? {} : { content: response.content }),
      });
    } catch (error) {
      if (active.signal.aborted) {
        this.respond(id, { action: "cancel" });
        return;
      }
      this.respondError(id, -32603, `Elicitation failed: ${errorMessage(error)}`);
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

  private request(
    method: string,
    params: unknown,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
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
          pending.reject(
            new Error(`MCP server "${this.name}" ${method} timed out after ${options.timeoutMs} ms.`),
          );
        }, options.timeoutMs);
        timer.unref?.();
      }
      if (options.signal !== undefined) {
        abortListener = () => {
          if (!this.pending.delete(id)) return;
          this.notify("notifications/cancelled", {
            requestId: id,
            reason: "Cancelled by user",
          });
          pending.reject(abortError());
        };
        options.signal.addEventListener("abort", abortListener, { once: true });
      }

      try {
        this.writeMessage({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        if (this.pending.delete(id)) {
          pending.reject(error instanceof Error ? error : new Error(String(error)));
        }
      }
    });
  }

  async initializeAndListTools(): Promise<McpRemoteTool[]> {
    await this.request(
      "initialize",
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: this.serverCapabilities,
        clientInfo: { name: APP_NAME, version: VERSION },
      },
      { timeoutMs: HANDSHAKE_TIMEOUT_MS },
    );
    this.notify("notifications/initialized", {});
    const tools: McpRemoteTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_MCP_PAGES; page++) {
      const result = await this.request(
        "tools/list",
        cursor === undefined ? {} : { cursor },
        { timeoutMs: HANDSHAKE_TIMEOUT_MS },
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

  async callTool(
    toolName: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    elicit?: (request: ElicitationRequest, signal: AbortSignal) => Promise<ElicitationResponse>,
  ): Promise<McpCallOutcome> {
    const previousElicitor = this.activeElicitor;
    this.activeElicitor =
      elicit === undefined ? undefined : { handler: elicit, signal };
    try {
      const rawResult = await this.request(
        "tools/call",
        { name: toolName, arguments: args },
        { signal },
      );
      return convertMcpCallResult(rawResult, toolName);
    } finally {
      this.activeElicitor = previousElicitor;
    }
  }

  close(): void {
    if (this.exited) return;
    this.markClosed(new Error(`MCP server "${this.name}" closed.`));
    try {
      this.child.stdin.end();
    } catch {
      // The pipe may already be closed.
    }
    terminateProcessTree(this.child.pid);
  }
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
      textParts.push(`[image returned: ${mimeType}]`);
      images.push({ mimeType, data: block.data });
      acpContent.push({
        type: "content",
        content: { type: "image", data: block.data, mimeType },
      });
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
        textParts.push(`[Binary resource: ${uri} (${mimeType})]`);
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

function sanitizeToolName(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9_-]/gu, "_");
  return cleaned.length > 0 ? cleaned : "tool";
}

function limitToolName(name: string): string {
  return name.length <= 64 ? name : name.slice(0, 64);
}

function uniqueModelToolName(base: string, reserved: ReadonlySet<string>): string {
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

interface ConnectedToolSet {
  connection: McpStdioConnection;
  tools: McpRemoteTool[];
}

function buildBindings(sets: readonly ConnectedToolSet[]): McpToolBinding[] {
  const reserved = new Set(TOOL_DEFINITIONS.map((tool) => tool.function.name));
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
      bindings.push({
        modelName,
        serverName: connection.name,
        mcpName: tool.name,
        title: tool.title ?? humanizeToolName(tool.name),
        kind: inferMcpToolKind(tool),
        definition,
        call: (args, signal, elicit) => connection.callTool(tool.name, args, signal, elicit),
      });
    }
  }
  return bindings;
}

export class McpManager {
  private readonly sessions = new Map<string, McpStdioConnection[]>();

  constructor(private readonly log?: (message: string) => void) {}

  async connectSession(
    sessionId: string,
    servers: readonly McpStdioServerSpec[],
    cwd: string,
    options: { elicitation?: boolean } = {},
  ): Promise<McpToolBinding[]> {
    this.closeSession(sessionId);
    const results = await Promise.all(
      servers.map(async (spec) => {
        let connection: McpStdioConnection | undefined;
        try {
          connection = new McpStdioConnection(spec, cwd, this.log, options);
          const tools = await connection.initializeAndListTools();
          this.log?.(`Connected MCP server "${spec.name}" with ${tools.length} tool(s).`);
          return { connection, tools };
        } catch (error) {
          connection?.close();
          this.log?.(`Could not connect MCP server "${spec.name}": ${errorMessage(error)}`);
          return undefined;
        }
      }),
    );
    const connected: ConnectedToolSet[] = [];
    for (const result of results) {
      if (result !== undefined) connected.push(result);
    }
    this.sessions.set(
      sessionId,
      connected.map((entry) => entry.connection),
    );
    return buildBindings(connected);
  }

  closeSession(sessionId: string): void {
    const connections = this.sessions.get(sessionId);
    if (connections === undefined) return;
    this.sessions.delete(sessionId);
    for (const connection of connections) connection.close();
  }

  closeAll(): void {
    for (const sessionId of [...this.sessions.keys()]) {
      this.closeSession(sessionId);
    }
  }
}
