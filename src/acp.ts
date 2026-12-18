import * as acp from "@agentclientprotocol/sdk";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { Readable, Writable } from "node:stream";
import { pathToFileURL } from "node:url";

import { HarnessCore, HarnessError, type AgentSession } from "./agent.js";
import { ModelCatalog, applyModelMetadata, type CatalogModel } from "./catalog.js";
import {
  REASONING_EFFORTS,
  parseReasoningEffort,
  type HarnessConfig,
  type ReasoningEffort,
} from "./config.js";
import { effectiveContextWindow } from "./context.js";
import { discoverCommands } from "./extensibility.js";
import { LlmError } from "./llm.js";
import { McpManager, type McpRoot, type McpServerSpec } from "./mcp.js";
import { SessionNotFoundError, SessionStore } from "./sessionStore.js";
import type {
  AgentEvent,
  AgentHost,
  ClientSystemPrompt,
  ElicitationRequest,
  ElicitationResponse,
  PermissionOutcome,
  PromptContent,
  ToolContent,
  ToolLocation,
  WireImage,
} from "./types.js";
import { APP_NAME, APP_TITLE, VERSION } from "./version.js";
import { WorkspaceError } from "./workspace.js";

function debugLog(config: HarnessConfig, message: string): void {
  if (!config.debug) return;
  process.stderr.write(`[${APP_NAME}] ${message}\n`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asToolContent(content: ToolContent[]): acp.ToolCallContent[] {
  return content as unknown as acp.ToolCallContent[];
}

function asLocations(locations: ToolLocation[]): acp.ToolCallLocation[] {
  return locations as unknown as acp.ToolCallLocation[];
}

function promptToContent(blocks: acp.ContentBlock[]): PromptContent {
  const parts: string[] = [];
  const images: WireImage[] = [];
  for (const block of blocks) {
    switch (block.type) {
      case "text":
        parts.push(block.text);
        break;
      case "image": {
        if (typeof block.data !== "string" || typeof block.mimeType !== "string") {
          throw acp.RequestError.invalidParams(
            { type: "image" },
            "Image content must include base64 data and a mimeType.",
          );
        }
        images.push({ data: block.data, mimeType: block.mimeType });
        break;
      }
      case "resource_link": {
        const details = [`[Linked resource: ${block.name}]`, `URI: ${block.uri}`];
        if (block.description) details.push(`Description: ${block.description}`);
        if (block.mimeType) details.push(`MIME type: ${block.mimeType}`);
        parts.push(details.join("\n"));
        break;
      }
      case "resource": {
        const resource = block.resource;
        if ("text" in resource && typeof resource.text === "string") {
          parts.push(`[Embedded resource: ${resource.uri}]\n${resource.text}`);
        } else if ("blob" in resource && typeof resource.blob === "string") {
          const mime = resource.mimeType ?? "binary";
          if (mime.startsWith("image/")) {
            images.push({ mimeType: mime, data: resource.blob });
          } else {
            throw acp.RequestError.invalidParams(
              { mimeType: mime },
              `Embedded binary resources of type ${mime} are not supported.`,
            );
          }
        } else {
          parts.push(
            `[Embedded resource: ${String((resource as { uri?: unknown }).uri ?? "unknown")}]`,
          );
        }
        break;
      }
      default: {
        const type = (block as { type?: unknown }).type;
        throw acp.RequestError.invalidParams(
          { type },
          `Unsupported prompt content block type: ${String(type)}`,
        );
      }
    }
  }
  return { text: parts.join("\n\n"), images };
}

function parseClientSystemPrompt(
  raw: acp.SystemPrompt | null | undefined,
): ClientSystemPrompt | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (!isRecord(raw)) {
    throw acp.RequestError.invalidParams(undefined, "systemPrompt must be an object.");
  }
  const mode = raw.mode;
  if (mode !== "append" && mode !== "override") {
    throw acp.RequestError.invalidParams(
      { mode },
      `Unsupported system prompt mode: ${String(mode)}`,
    );
  }
  const content = raw.content;
  if (!Array.isArray(content) || content.length === 0) {
    throw acp.RequestError.invalidParams(
      { mode },
      "systemPrompt.content must be a non-empty array of text blocks.",
    );
  }
  const parts: string[] = [];
  for (const block of content) {
    if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") {
      throw acp.RequestError.invalidParams(
        { mode },
        "systemPrompt.content only supports text blocks.",
      );
    }
    parts.push(block.text);
  }
  const text = parts.join("\n\n").trim();
  if (text.length === 0) {
    throw acp.RequestError.invalidParams(
      { mode },
      "systemPrompt.content cannot be empty.",
    );
  }
  return { mode, text };
}

function optionalStringArray(value: unknown, label: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw acp.RequestError.invalidParams({ [label]: value }, `${label} must be an array of strings.`);
  }
  return value as string[];
}

interface AcpHostOptions {
  supportsCompaction: boolean;
  supportsElicitationForm: boolean;
  supportsElicitationUrl: boolean;
  replay?: boolean;
}

function makeAcpHost(
  client: acp.AgentContext,
  sessionId: string,
  config: HarnessConfig,
  options: AcpHostOptions,
  session?: AgentSession,
): AgentHost {
  const notifyUpdate = async (update: acp.SessionUpdate): Promise<void> => {
    await client.notify("session/update", { sessionId, update, ...(options.replay ? { _meta: { isReplay: true } } : {}) });
  };

  return {
    async emit(event: AgentEvent): Promise<void> {
      if (session !== undefined && !options.replay && event.type !== "usage_update") {
        session.transcript.push({ id: NodeCrypto.randomUUID(), role: "event", text: "", event: structuredClone(event) });
      }
      switch (event.type) {
        case "message_delta":
          await notifyUpdate({
            sessionUpdate: "agent_message_chunk",
            messageId: event.messageId,
            content: { type: "text", text: event.text },
          });
          return;
        case "thought_delta":
          await notifyUpdate({
            sessionUpdate: "agent_thought_chunk",
            messageId: event.messageId,
            content: { type: "text", text: event.text },
          });
          return;
        case "tool_call":
          await notifyUpdate({
            sessionUpdate: "tool_call",
            toolCallId: event.toolCallId,
            title: event.title,
            name: event.name,
            kind: event.kind,
            status: "pending",
            rawInput: event.rawInput,
            ...(event.locations === undefined ? {} : { locations: asLocations(event.locations) }),
          });
          return;
        case "tool_call_update":
          await notifyUpdate({
            sessionUpdate: "tool_call_update",
            toolCallId: event.toolCallId,
            status: event.status,
            ...(event.content === undefined ? {} : { content: asToolContent(event.content) }),
            ...(event.rawOutput === undefined ? {} : { rawOutput: event.rawOutput }),
            ...(event.locations === undefined ? {} : { locations: asLocations(event.locations) }),
          });
          return;
        case "compaction_started":
          if (options.supportsCompaction) {
            await notifyUpdate({
              sessionUpdate: "compaction_update",
              compactionId: event.compactionId,
              status: "in_progress",
            });
          }
          return;
        case "compaction_summary_delta":
          if (options.supportsCompaction) {
            await notifyUpdate({
              sessionUpdate: "compaction_summary_chunk",
              compactionId: event.compactionId,
              content: { type: "text", text: event.text },
            });
          }
          return;
        case "compaction_completed":
          if (options.supportsCompaction) {
            await notifyUpdate({
              sessionUpdate: "compaction_update",
              compactionId: event.compactionId,
              status: "completed",
              summary: [{ type: "text", text: event.summary }],
            });
          }
          return;
        case "compaction_failed":
          if (options.supportsCompaction) {
            await notifyUpdate({
              sessionUpdate: "compaction_update",
              compactionId: event.compactionId,
              status: event.cancelled === true ? "cancelled" : "failed",
              ...(event.cancelled === true ? {} : { error: event.error }),
            });
          }
          return;
        case "usage_update": {
          const cacheMeta: Record<string, unknown> = {};
          if (event.cachedPromptTokens !== undefined) {
            cacheMeta.cachedPromptTokens = event.cachedPromptTokens;
          }
          if (event.cacheCreationTokens !== undefined) {
            cacheMeta.cacheCreationTokens = event.cacheCreationTokens;
          }
          if (event.promptCacheHitTokens !== undefined) {
            cacheMeta.promptCacheHitTokens = event.promptCacheHitTokens;
          }
          if (event.promptCacheMissTokens !== undefined) {
            cacheMeta.promptCacheMissTokens = event.promptCacheMissTokens;
          }
          await notifyUpdate({
            sessionUpdate: "usage_update",
            used: Math.max(0, Math.round(event.used)),
            size: Math.max(1, Math.round(event.size)),
            ...(Object.keys(cacheMeta).length > 0 ? { _meta: { cacheUsage: cacheMeta } } : {}),
          } as acp.SessionUpdate);
          return;
        }
        case "plan_update":
          await notifyUpdate({
            sessionUpdate: "plan",
            entries: event.todos.map((todo) => ({
              content: todo.content,
              status: todo.status,
              priority: todo.priority,
            })) as acp.PlanEntry[],
          });
          return;
      }
    },

    async requestPermission(request, signal): Promise<PermissionOutcome> {
      try {
        const response = await client.request(
          "session/request_permission",
          {
            sessionId,
            toolCall: {
              toolCallId: request.toolCallId,
              title: request.title,
              kind: request.kind,
              status: "pending",
              rawInput: request.rawInput,
              ...(request.locations === undefined
                ? {}
                : { locations: asLocations(request.locations) }),
            },
            options: [
              { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
              { optionId: "reject-once", name: "Reject", kind: "reject_once" },
            ],
          },
          { cancellationSignal: signal, stopWaitingOnCancel: true },
        );
        if (response.outcome.outcome === "cancelled") return "cancelled";
        return response.outcome.optionId === "allow-once" ? "allow" : "deny";
      } catch (error) {
        if (
          signal.aborted ||
          (error instanceof acp.RequestError && error.code === -32800)
        ) {
          return "cancelled";
        }
        throw error;
      }
    },

    async elicit(
      request: ElicitationRequest,
      signal: AbortSignal,
      toolCallId?: string,
    ): Promise<ElicitationResponse> {
      const mode = request.mode === "url" ? "url" : "form";
      try {
        let params: acp.CreateElicitationRequest;
        if (mode === "url") {
          if (!options.supportsElicitationUrl || typeof request.url !== "string") {
            return { action: "decline" };
          }
          params = {
            mode: "url",
            sessionId,
            ...(toolCallId === undefined ? {} : { toolCallId }),
            message: request.message,
            elicitationId: request.elicitationId ?? `elicit_${Date.now().toString(36)}`,
            url: request.url,
          } as acp.CreateElicitationRequest;
        } else {
          if (!options.supportsElicitationForm) {
            return { action: "decline" };
          }
          const requestedSchema = isRecord(request.requestedSchema)
            ? (request.requestedSchema as acp.ElicitationSchema)
            : { type: "object", properties: {} };
          params = {
            mode: "form",
            sessionId,
            ...(toolCallId === undefined ? {} : { toolCallId }),
            message: request.message,
            requestedSchema,
          } as acp.CreateElicitationRequest;
        }
        const response = (await client.request("elicitation/create", params, {
          cancellationSignal: signal,
          stopWaitingOnCancel: true,
        })) as unknown as Record<string, unknown>;
        const action = response.action;
        if (action === "accept") {
          const content = isRecord(response.content)
            ? (response.content as Record<string, unknown>)
            : undefined;
          return { action: "accept", ...(content === undefined ? {} : { content }) };
        }
        if (action === "decline") return { action: "decline" };
        if (action === "cancel") return { action: "cancel" };
        return { action: "cancel" };
      } catch (error) {
        if (
          signal.aborted ||
          (error instanceof acp.RequestError && error.code === -32800)
        ) {
          return { action: "cancel" };
        }
        throw error;
      }
    },

    debug(message: string): void {
      debugLog(config, message);
    },
  };
}

const EFFORT_LABELS: Record<ReasoningEffort, string> = {
  off: "Off",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

function modelSelectOptions(
  models: readonly CatalogModel[],
  currentModel: string,
): acp.SessionConfigSelectOption[] {
  const options: acp.SessionConfigSelectOption[] = models.map((model) => ({
    value: model.id,
    name: model.name,
  }));
  if (currentModel.length > 0 && !options.some((option) => option.value === currentModel)) {
    options.unshift({ value: currentModel, name: currentModel });
  }
  return options;
}

function configOptionsForSession(
  models: readonly CatalogModel[],
  session: AgentSession,
): acp.SessionConfigOption[] {
  const configOptions: acp.SessionConfigOption[] = [];
  const modelOptions = modelSelectOptions(models, session.model);
  if (modelOptions.length > 0 && session.model.length > 0) {
    configOptions.push({
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: session.model,
      options: modelOptions,
    });
  }
  configOptions.push({
    id: "reasoning_effort",
    name: "Reasoning effort",
    category: "thought_level",
    type: "select",
    currentValue: session.reasoningEffort,
    options: REASONING_EFFORTS.map((effort) => ({
      value: effort,
      name: EFFORT_LABELS[effort],
    })),
  });
  configOptions.push({
    id: "access_mode",
    name: "Access mode",
    category: "mode",
    type: "select",
    currentValue: session.fullAccess === true ? "full_access" : "default",
    options: [
      { value: "default", name: "Workspace (ask permission)" },
      { value: "full_access", name: "Full access" },
    ],
  });
  return configOptions;
}

function mcpHeaderEntries(raw: unknown): Array<{ name: string; value: string }> {
  const entries: Array<{ name: string; value: string }> = [];
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (
        entry !== null &&
        typeof entry === "object" &&
        typeof (entry as { name?: unknown }).name === "string" &&
        typeof (entry as { value?: unknown }).value === "string"
      ) {
        const named = entry as { name: string; value: string };
        entries.push({ name: named.name, value: named.value });
      }
    }
  } else if (isRecord(raw)) {
    for (const [name, value] of Object.entries(raw)) {
      if (typeof value === "string") entries.push({ name, value });
    }
  }
  return entries;
}

function mcpServerSpecs(
  rawServers: readonly acp.McpServer[] | null | undefined,
): McpServerSpec[] {
  const servers: McpServerSpec[] = [];
  for (const server of rawServers ?? []) {
    const raw = server as unknown as Record<string, unknown>;
    const name = typeof raw.name === "string" && raw.name.trim().length > 0 ? raw.name.trim() : "mcp";
    const type = raw.type;
    if (type === "http" || type === "sse") {
      if (typeof raw.url !== "string" || raw.url.trim().length === 0) {
        throw acp.RequestError.invalidParams(undefined, `MCP server "${name}" has an invalid ${type} URL.`);
      }
      servers.push({
        transport: type,
        name,
        url: raw.url.trim(),
        headers: mcpHeaderEntries(raw.headers),
      });
      continue;
    }
    if (typeof raw.command === "string" && raw.command.trim().length > 0) {
      const env: Array<{ name: string; value: string }> = [];
      if (Array.isArray(raw.env)) {
        for (const entry of raw.env) {
          if (
            entry !== null &&
            typeof entry === "object" &&
            typeof (entry as { name?: unknown }).name === "string" &&
            typeof (entry as { value?: unknown }).value === "string"
          ) {
            const named = entry as { name: string; value: string };
            env.push({ name: named.name, value: named.value });
          }
        }
      }
      servers.push({
        transport: "stdio",
        name,
        command: raw.command,
        args: Array.isArray(raw.args)
          ? raw.args.filter((argument): argument is string => typeof argument === "string")
          : [],
        env,
      });
      continue;
    }
    throw acp.RequestError.invalidParams(undefined, `MCP server "${name}" has an unsupported configuration.`);
  }
  return servers;
}

const AVAILABLE_COMMANDS: acp.AvailableCommand[] = [
  {
    name: "compact",
    description: "Compact the conversation context into a summary",
  },
  {
    name: "undo",
    description: "Undo the previous conversation turn",
  },
  {
    name: "redo",
    description: "Redo the last undone conversation turn",
  },
  {
    name: "branch",
    description: "Create a branched session copy from this conversation",
  },
];

function availableCommandsForSession(session: AgentSession): acp.AvailableCommand[] {
  const commands = [...AVAILABLE_COMMANDS];
  const reserved = new Set(commands.map((command) => command.name));
  for (const command of discoverCommands(session.workspace.roots)) {
    if (reserved.has(command.name)) continue;
    reserved.add(command.name);
    commands.push({
      name: command.name,
      description: command.description ?? `Run custom command ${command.name}`,
    });
  }
  return commands;
}

async function publishAvailableCommands(
  client: acp.AgentContext,
  session: AgentSession,
): Promise<void> {
  await client.notify("session/update", {
    sessionId: session.id,
    update: {
      sessionUpdate: "available_commands_update",
      availableCommands: availableCommandsForSession(session),
    },
  });
}

function sessionCwdKey(cwd: string): string {
  let resolved = NodePath.resolve(cwd);
  try {
    resolved = NodeFS.realpathSync.native(resolved);
  } catch {
    // Keep the resolved path when the directory does not exist.
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function toInternalError(error: unknown): Error {
  if (error instanceof acp.RequestError) return error;
  if (error instanceof WorkspaceError) {
    return new acp.RequestError(-32602, error.message, { detail: error.message });
  }
  if (error instanceof HarnessError || error instanceof LlmError || error instanceof SessionNotFoundError) {
    return new acp.RequestError(-32603, error.message, { detail: error.message });
  }
  return new acp.RequestError(-32603, errorMessage(error), { detail: errorMessage(error) });
}

const SESSION_LIST_PAGE_SIZE = 50;

export function createAcpApp(config: HarnessConfig): { app: acp.AgentApp; close: () => void } {
  const store = new SessionStore(config.dataDir);
  const catalog = new ModelCatalog(config, (message) => debugLog(config, message));
  const core = new HarnessCore(config, store, catalog);
  const mcpManager = new McpManager((message) => debugLog(config, message));
  void catalog.ensureLoaded();
  const sessions = new Map<string, AgentSession>();
  const activePromptControllers = new Map<string, AbortController>();
  const sessionTransitions = new Set<string>();
  let clientSupportsCompaction = false;
  let clientSupportsElicitationForm = false;
  let clientSupportsElicitationUrl = false;

  const connectMcpForSession = async (
    session: AgentSession,
    rawServers: readonly acp.McpServer[] | null | undefined,
    connectionId = session.id,
  ): Promise<void> => {
    const servers = mcpServerSpecs(rawServers);
    const failedServers: string[] = [];
    const roots: McpRoot[] = session.workspace.roots.map((root) => ({
      uri: pathToFileURL(root).href,
      name: NodePath.basename(root),
    }));
    session.mcpTools = await mcpManager.connectSession(
      connectionId,
      servers,
      session.workspace.cwd,
      {
        elicitation: clientSupportsElicitationForm,
        elicitationUrl: clientSupportsElicitationUrl,
        roots,
        onConnectionFailure: (name) => { failedServers.push(name); },
        sampling: (request, signal) => core.sampleMcp(session, request, signal),
        onToolsChanged: (bindings) => {
          session.mcpTools = bindings;
        },
      },
    );
    if (failedServers.length > 0) {
      mcpManager.closeSession(connectionId);
      throw new acp.RequestError(-32603, `Could not connect MCP server(s): ${failedServers.join(", ")}. Check their configuration and logs.`);
    }
  };

  const ensureNoSessionTransition = (sessionId: string): void => {
    if (sessionTransitions.has(sessionId)) {
      throw new acp.RequestError(-32603, "A session operation is already in progress.", { sessionId });
    }
  };

  const withSessionTransition = async <T>(sessionId: string, action: () => Promise<T>): Promise<T> => {
    ensureNoSessionTransition(sessionId);
    if (activePromptControllers.has(sessionId)) {
      throw new acp.RequestError(-32603, "A prompt is already running for this session.", { sessionId });
    }
    sessionTransitions.add(sessionId);
    try {
      return await action();
    } finally {
      sessionTransitions.delete(sessionId);
    }
  };

  const replaceSession = async (session: AgentSession, servers: readonly acp.McpServer[] | null | undefined): Promise<void> => {
    const stagedId = `staged:${NodeCrypto.randomUUID()}`;
    try {
      await connectMcpForSession(session, servers, stagedId);
      core.persistSession(session);
      mcpManager.replaceSession(stagedId, session.id);
    } catch (error) {
      mcpManager.closeSession(stagedId);
      throw error;
    }
    const existing = sessions.get(session.id);
    if (existing !== undefined) core.cancelBackgroundWork(existing);
    sessions.set(session.id, session);
  };

  const getSession = (sessionId: string): AgentSession => {
    ensureNoSessionTransition(sessionId);
    const existing = sessions.get(sessionId);
    if (existing !== undefined) return existing;
    try {
      const loaded = core.loadSession(sessionId);
      sessions.set(sessionId, loaded);
      return loaded;
    } catch (error) {
      if (error instanceof SessionNotFoundError) {
        throw acp.RequestError.sessionNotFound(sessionId);
      }
      throw toInternalError(error);
    }
  };

  const loadSessionForRequest = (
    sessionId: string,
    cwd: string | undefined,
    additionalDirectories: string[] | undefined,
    clientPrompt: ClientSystemPrompt | undefined,
  ): AgentSession => {
    try {
      return core.loadSession(
        sessionId,
        cwd,
        additionalDirectories ?? [],
        clientPrompt,
        { persist: false },
      );
    } catch (error) {
      if (error instanceof SessionNotFoundError) {
        throw acp.RequestError.sessionNotFound(sessionId);
      }
      if (error instanceof WorkspaceError) {
        throw acp.RequestError.invalidParams(
          { cwd, additionalDirectories },
          error.message,
        );
      }
      throw toInternalError(error);
    }
  };

  const publishSessionUsage = async (
    client: acp.AgentContext,
    session: AgentSession,
  ): Promise<void> => {
    if (session.contextUsedTokens === undefined) return;
    await client.notify("session/update", {
      sessionId: session.id,
      update: {
        sessionUpdate: "usage_update",
        used: Math.max(0, Math.round(session.contextUsedTokens)),
        size: Math.max(
          1,
          Math.round(effectiveContextWindow(config.contextWindow, session.contextWindow)),
        ),
        ...(session.lastCacheUsage === undefined ? {} : { _meta: { cacheUsage: session.lastCacheUsage } }),
      },
    });
  };

  const app = acp
    .agent({ name: APP_NAME })
    .onRequest("initialize", (context) => {
      debugLog(config, "initialize");
      clientSupportsCompaction =
        context.params.clientCapabilities?.session?.compaction !== undefined &&
        context.params.clientCapabilities?.session?.compaction !== null;
      const elicitation = context.params.clientCapabilities?.elicitation;
      clientSupportsElicitationForm =
        elimitForm(elicitation);
      clientSupportsElicitationUrl = elimitUrl(elicitation);
      const agentCapabilities = {
        loadSession: true,
        mcpCapabilities: { http: true, sse: true },
        promptCapabilities: {
          image: true,
          audio: false,
          embeddedContext: true,
        },
        sessionCapabilities: {
          list: {},
          delete: {},
          resume: {},
          close: {},
          title: {},
          fork: {},
          additionalDirectories: {},
          systemPrompt: { mode: { override: {} } },
        },
      } as unknown as acp.AgentCapabilities;
      return {
        protocolVersion: 1,
        agentCapabilities,
        agentInfo: { name: APP_NAME, title: APP_TITLE, version: VERSION },
      };
    })
    .onRequest("session/new", async (context) => {
      const { cwd, additionalDirectories, systemPrompt } = context.params;
      debugLog(config, `session/new cwd=${cwd}`);
      const clientPrompt = parseClientSystemPrompt(systemPrompt);
      const additional = optionalStringArray(additionalDirectories, "additionalDirectories");
      let session: AgentSession;
      try {
        session = core.newSession(cwd, additional ?? [], clientPrompt);
      } catch (error) {
        if (error instanceof WorkspaceError) {
          throw acp.RequestError.invalidParams(
            { cwd, additionalDirectories: additional },
            error.message,
          );
        }
        throw toInternalError(error);
      }
      try {
        await connectMcpForSession(session, context.params.mcpServers);
      } catch (error) {
        store.delete(session.id);
        throw error;
      }
      sessions.set(session.id, session);
      const models = await catalog.ensureLoaded();
      const configOptions = configOptionsForSession(models, session);
      applyModelMetadata(session, config, models);
      core.persistSession(session);
      await publishAvailableCommands(context.client, session);
      return {
        sessionId: session.id,
        configOptions,
      };
    })
    .onRequest("session/load", async (context) => withSessionTransition(context.params.sessionId, async () => {
      const { sessionId, cwd, additionalDirectories, systemPrompt } = context.params;
      debugLog(config, `session/load ${sessionId}`);
      const clientPrompt = parseClientSystemPrompt(systemPrompt);
      const additional = optionalStringArray(additionalDirectories, "additionalDirectories");
      const session = loadSessionForRequest(sessionId, cwd, additional, clientPrompt);
      await replaceSession(session, context.params.mcpServers);
      const models = await catalog.ensureLoaded();
      const configOptions = configOptionsForSession(models, session);
      applyModelMetadata(session, config, models);
      const replayHost = makeAcpHost(context.client, session.id, config, {
        supportsCompaction: clientSupportsCompaction,
        supportsElicitationForm: clientSupportsElicitationForm,
        supportsElicitationUrl: clientSupportsElicitationUrl,
        replay: true,
      });
      const streamedMessageIds = new Set(session.transcript.flatMap((entry) =>
        entry.event?.type === "message_delta" ? [entry.event.messageId] : [],
      ));
      for (const entry of session.transcript) {
        if (entry.role === "event") {
          if (entry.event !== undefined) await replayHost.emit(entry.event);
          continue;
        }
        if (entry.role === "assistant" && streamedMessageIds.has(entry.id)) continue;
        const sessionUpdate = entry.role === "user" ? "user_message_chunk" : "agent_message_chunk";
        if (entry.text.length > 0 || (entry.images ?? []).length === 0) {
          await context.client.notify("session/update", {
            _meta: { isReplay: true },
            sessionId: session.id,
            update: {
              sessionUpdate,
              messageId: entry.id,
              content: { type: "text", text: entry.text },
            },
          });
        }
        for (const image of entry.images ?? []) {
          await context.client.notify("session/update", {
            _meta: { isReplay: true },
            sessionId: session.id,
            update: {
              sessionUpdate,
              messageId: entry.id,
              content: {
                type: "image",
                data: image.data,
                mimeType: image.mimeType,
              },
            },
          });
        }
      }
      await publishAvailableCommands(context.client, session);
      await publishSessionUsage(context.client, session);
      return { configOptions };
    }))
    .onRequest("session/resume", async (context) => withSessionTransition(context.params.sessionId, async () => {
      const { sessionId, cwd, additionalDirectories, systemPrompt } = context.params;
      debugLog(config, `session/resume ${sessionId}`);
      const clientPrompt = parseClientSystemPrompt(systemPrompt);
      const additional = optionalStringArray(additionalDirectories, "additionalDirectories");
      const session = loadSessionForRequest(sessionId, cwd, additional, clientPrompt);
      await replaceSession(session, context.params.mcpServers);
      const models = await catalog.ensureLoaded();
      const configOptions = configOptionsForSession(models, session);
      applyModelMetadata(session, config, models);
      core.persistSession(session);
      await publishAvailableCommands(context.client, session);
      await publishSessionUsage(context.client, session);
      return { configOptions };
    }))
    .onRequest("session/set_config_option", async (context) => {
      const { sessionId, configId, value } = context.params;
      const models = await catalog.ensureLoaded();
      const session = getSession(sessionId);
      if (configId === "model") {
        if (typeof value !== "string" || value.trim().length === 0) {
          throw acp.RequestError.invalidParams(
            { configId, value },
            "Model value must be a non-empty string.",
          );
        }
        const allowed = models.some((model) => model.id === value);
        if (!allowed && value !== session.model) {
          throw acp.RequestError.invalidParams(
            { configId, value, allowedValues: models.map((model) => model.id) },
            `Unknown model: ${value}`,
          );
        }
        core.setSessionModel(session, value);
        applyModelMetadata(session, config, models);
      } else if (configId === "reasoning_effort") {
        if (typeof value !== "string") {
          throw acp.RequestError.invalidParams(
            { configId, value },
            "Reasoning effort must be a string.",
          );
        }
        const effort = parseReasoningEffort(value);
        if (effort === undefined) {
          throw acp.RequestError.invalidParams(
            { configId, value, allowedValues: [...REASONING_EFFORTS] },
            `Unsupported reasoning effort: ${value}`,
          );
        }
        session.reasoningEffort = effort;
      } else if (configId === "access_mode") {
        if (value !== "default" && value !== "full_access") {
          throw acp.RequestError.invalidParams(
            { configId, value, allowedValues: ["default", "full_access"] },
            `Unsupported access mode: ${String(value)}`,
          );
        }
        core.setSessionFullAccess(session, value === "full_access");
      } else {
        throw acp.RequestError.invalidParams(
          { configId },
          `Unknown session config option: ${configId}`,
        );
      }
      debugLog(config, `session/set_config_option ${sessionId} ${configId}=${String(value)}`);
      core.persistSession(session);
      if (configId === "model" && session.contextUsedTokens !== undefined) {
        await context.client.notify("session/update", {
          sessionId,
          update: {
            sessionUpdate: "usage_update",
            used: Math.max(0, Math.round(session.contextUsedTokens)),
            size: Math.max(
              1,
              Math.round(effectiveContextWindow(config.contextWindow, session.contextWindow)),
            ),
          },
        });
      }
      return { configOptions: configOptionsForSession(models, session) };
    })
    .onRequest("session/prompt", async (context) => {
      const { sessionId, prompt } = context.params;
      debugLog(config, `session/prompt ${sessionId} (${prompt.length} block(s))`);
      if (activePromptControllers.has(sessionId)) {
        throw new acp.RequestError(-32603, "A prompt is already running for this session.", {
          sessionId,
        });
      }
      const session = getSession(sessionId);
      const content = promptToContent(prompt);
      const controller = new AbortController();
      const abortFromRequest = () => controller.abort();
      if (context.signal.aborted) {
        controller.abort();
      } else {
        context.signal.addEventListener("abort", abortFromRequest, { once: true });
      }
      activePromptControllers.set(sessionId, controller);
      try {
        const stopReason = await core.prompt(
          session,
          content,
          makeAcpHost(context.client, sessionId, config, {
            supportsCompaction: clientSupportsCompaction,
            supportsElicitationForm: clientSupportsElicitationForm,
            supportsElicitationUrl: clientSupportsElicitationUrl,
          }, session),
          controller.signal,
        );
        return { stopReason };
      } catch (error) {
        if (controller.signal.aborted && !(error instanceof acp.RequestError)) {
          return { stopReason: "cancelled" as const };
        }
        throw toInternalError(error);
      } finally {
        context.signal.removeEventListener("abort", abortFromRequest);
        if (activePromptControllers.get(sessionId) === controller) {
          activePromptControllers.delete(sessionId);
        }
      }
    })
    .onRequest("session/list", (context) => {
      const cwd = context.params.cwd;
      if (cwd !== undefined && cwd !== null && typeof cwd !== "string") {
        throw acp.RequestError.invalidParams({ cwd }, "cwd must be a string.");
      }
      if (typeof cwd === "string" && !NodePath.isAbsolute(cwd)) {
        throw acp.RequestError.invalidParams({ cwd }, "cwd must be an absolute path.");
      }
      let offset = 0;
      const cursor = context.params.cursor;
      if (cursor !== undefined && cursor !== null) {
        if (typeof cursor !== "string" || !/^\d+$/u.test(cursor)) {
          throw acp.RequestError.invalidParams({ cursor }, "Invalid session list cursor.");
        }
        offset = Number(cursor);
      }
      const all = store.list().filter((session) => {
        if (typeof cwd !== "string") return true;
        return sessionCwdKey(session.cwd) === sessionCwdKey(cwd);
      });
      const page = all.slice(offset, offset + SESSION_LIST_PAGE_SIZE);
      const nextOffset = offset + page.length;
      return {
        sessions: page.map((session) => ({
          sessionId: session.id,
          cwd: session.cwd,
          ...(session.additionalDirectories.length > 0
            ? { additionalDirectories: session.additionalDirectories }
            : {}),
          ...(session.title === undefined ? {} : { title: session.title }),
          updatedAt: session.updatedAt,
        })),
        ...(nextOffset < all.length ? { nextCursor: String(nextOffset) } : {}),
      };
    })
    .onRequest("session/delete", (context) => {
      const sessionId = context.params.sessionId;
      ensureNoSessionTransition(sessionId);
      debugLog(config, `session/delete ${sessionId}`);
      const active = sessions.get(sessionId);
      if (active !== undefined) {
        active.deleted = true;
        core.cancelBackgroundWork(active);
      }
      activePromptControllers.get(sessionId)?.abort();
      activePromptControllers.delete(sessionId);
      sessions.delete(sessionId);
      mcpManager.closeSession(sessionId);
      try {
        store.delete(sessionId);
      } catch (error) {
        throw toInternalError(error);
      }
      return {};
    })
    .onRequest("session/close", (context) => {
      const sessionId = context.params.sessionId;
      ensureNoSessionTransition(sessionId);
      debugLog(config, `session/close ${sessionId}`);
      const active = sessions.get(sessionId);
      if (active !== undefined) core.cancelBackgroundWork(active);
      activePromptControllers.get(sessionId)?.abort();
      activePromptControllers.delete(sessionId);
      sessions.delete(sessionId);
      mcpManager.closeSession(sessionId);
      return {};
    })
    .onRequest("session/set_title", async (context) => {
      const sessionId = context.params.sessionId;
      ensureNoSessionTransition(sessionId);
      if (typeof context.params.title !== "string") {
        throw acp.RequestError.invalidParams({ title: context.params.title }, "title must be a string.");
      }
      const normalized = context.params.title.trim().slice(0, 512);
      if (normalized.length === 0) {
        throw acp.RequestError.invalidParams({ title: context.params.title }, "title cannot be empty.");
      }
      const active = sessions.get(sessionId);
      if (active !== undefined) {
        active.title = normalized;
        core.persistSession(active);
        await context.client.notify("session/update", {
          sessionId,
          update: { sessionUpdate: "session_info_update", title: normalized },
        });
        return { title: normalized };
      }
      let stored;
      try {
        stored = store.load(sessionId);
      } catch (error) {
        if (error instanceof SessionNotFoundError) {
          throw acp.RequestError.sessionNotFound(sessionId);
        }
        throw toInternalError(error);
      }
      stored.title = normalized;
      stored.updatedAt = new Date().toISOString();
      store.save(stored);
      return { title: normalized };
    })
    .onNotification("session/cancel", (context) => {
      const sessionId = context.params.sessionId;
      debugLog(config, `session/cancel ${sessionId}`);
      activePromptControllers.get(sessionId)?.abort();
    })
    .onRequest("session/fork", (params: unknown) => params, async (context) => {
      const raw = context.params;
      if (!isRecord(raw)) {
        throw acp.RequestError.invalidParams(undefined, "session/fork params must be an object.");
      }
      const sessionId = raw.sessionId;
      const cwd = raw.cwd;
      if (typeof sessionId !== "string" || typeof cwd !== "string") {
        throw acp.RequestError.invalidParams(raw, "session/fork requires sessionId and cwd.");
      }
      return await withSessionTransition(sessionId, async () => {
      const additional = optionalStringArray(raw.additionalDirectories, "additionalDirectories");
      const clientPrompt = parseClientSystemPrompt(raw.systemPrompt as acp.SystemPrompt | undefined);
      let source = sessions.get(sessionId);
      const sourceIsActive = source !== undefined;
      if (source === undefined) {
        try {
          source = core.loadSession(sessionId, cwd, additional, clientPrompt, { persist: false });
        } catch (error) {
          if (error instanceof SessionNotFoundError) {
            throw acp.RequestError.sessionNotFound(sessionId);
          }
          if (error instanceof WorkspaceError) {
            throw acp.RequestError.invalidParams({ cwd, additionalDirectories: additional }, error.message);
          }
          throw toInternalError(error);
        }
      }
      let forked: AgentSession;
      try {
        forked = core.forkSession(source, cwd, additional, clientPrompt, { linkParent: false });
      } catch (error) {
        if (error instanceof WorkspaceError) {
          throw acp.RequestError.invalidParams({ cwd, additionalDirectories: additional }, error.message);
        }
        throw toInternalError(error);
      }
      try {
        await connectMcpForSession(
          forked,
          Array.isArray(raw.mcpServers) ? (raw.mcpServers as acp.McpServer[]) : [],
        );
        if (sourceIsActive) {
          core.linkFork(source, forked);
        } else {
          const storedParent = store.load(sessionId);
          storedParent.childSessionIds = [...(storedParent.childSessionIds ?? []), forked.id];
          storedParent.updatedAt = new Date().toISOString();
          store.save(storedParent);
        }
      } catch (error) {
        mcpManager.closeSession(forked.id);
        store.delete(forked.id);
        throw error;
      }
      sessions.set(forked.id, forked);
      const models = await catalog.ensureLoaded();
      const configOptions = configOptionsForSession(models, forked);
      applyModelMetadata(forked, config, models);
      core.persistSession(forked);
      await publishAvailableCommands(context.client, forked);
      return { sessionId: forked.id, configOptions };
      });
    });

  return {
    app,
    close: () => {
      for (const controller of activePromptControllers.values()) controller.abort();
      activePromptControllers.clear();
      for (const session of sessions.values()) core.cancelBackgroundWork(session);
      sessions.clear();
      mcpManager.closeAll();
    },
  };
}

function elimitForm(elicitation: unknown): boolean {
  if (!isRecord(elicitation)) return false;
  const form = elicitation.form;
  return form !== undefined && form !== null;
}

function elimitUrl(elicitation: unknown): boolean {
  if (!isRecord(elicitation)) return false;
  const url = elicitation.url;
  return url !== undefined && url !== null;
}

export async function runAcpServer(config: HarnessConfig): Promise<void> {
  const input = Writable.toWeb(process.stdout);
  const output = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;
  const stream = acp.ndJsonStream(input, output);
  const { app, close } = createAcpApp(config);
  const onSignal = () => {
    close();
    process.exit(0);
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  process.once("exit", close);
  const connection = app.connect(stream);
  debugLog(config, `ACP server ready (model=${config.model || "unset"})`);
  try {
    await connection.closed;
  } finally {
    process.removeListener("SIGTERM", onSignal);
    process.removeListener("SIGINT", onSignal);
    close();
  }
}
