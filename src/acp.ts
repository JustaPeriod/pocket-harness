import * as acp from "@agentclientprotocol/sdk";
import { Readable, Writable } from "node:stream";

import { HarnessCore, HarnessError, type AgentSession } from "./agent.js";
import { ModelCatalog, type CatalogModel } from "./catalog.js";
import {
  REASONING_EFFORTS,
  parseReasoningEffort,
  type HarnessConfig,
  type ReasoningEffort,
} from "./config.js";
import { effectiveContextWindow } from "./context.js";
import { LlmError } from "./llm.js";
import { McpManager, type McpStdioServerSpec } from "./mcp.js";
import { SessionNotFoundError, SessionStore } from "./sessionStore.js";
import type {
  AgentEvent,
  AgentHost,
  PermissionOutcome,
  ToolContent,
  ToolLocation,
} from "./types.js";
import { APP_NAME, APP_TITLE, VERSION } from "./version.js";

function debugLog(config: HarnessConfig, message: string): void {
  if (!config.debug) return;
  process.stderr.write(`[${APP_NAME}] ${message}\n`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function asToolContent(content: ToolContent[]): acp.ToolCallContent[] {
  return content as unknown as acp.ToolCallContent[];
}

function asLocations(locations: ToolLocation[]): acp.ToolCallLocation[] {
  return locations as unknown as acp.ToolCallLocation[];
}

function promptToText(blocks: acp.ContentBlock[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    switch (block.type) {
      case "text":
        parts.push(block.text);
        break;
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
        } else if ("blob" in resource) {
          const mime = resource.mimeType ? ` (${resource.mimeType})` : "";
          parts.push(
            `[Embedded binary resource: ${resource.uri}${mime}] Binary content was not inlined.`,
          );
        } else {
          parts.push(`[Embedded resource: ${String((resource as { uri?: unknown }).uri ?? "unknown")}]`);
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
  return parts.join("\n\n");
}

function makeAcpHost(
  client: acp.AgentContext,
  sessionId: string,
  config: HarnessConfig,
  supportsCompaction: boolean,
): AgentHost {
  const notifyUpdate = async (update: acp.SessionUpdate): Promise<void> => {
    await client.notify("session/update", { sessionId, update });
  };

  return {
    async emit(event: AgentEvent): Promise<void> {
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
          if (supportsCompaction) {
            await notifyUpdate({
              sessionUpdate: "compaction_update",
              compactionId: event.compactionId,
              status: "in_progress",
            });
          }
          return;
        case "compaction_summary_delta":
          if (supportsCompaction) {
            await notifyUpdate({
              sessionUpdate: "compaction_summary_chunk",
              compactionId: event.compactionId,
              content: { type: "text", text: event.text },
            });
          }
          return;
        case "compaction_completed":
          if (supportsCompaction) {
            await notifyUpdate({
              sessionUpdate: "compaction_update",
              compactionId: event.compactionId,
              status: "completed",
              summary: [{ type: "text", text: event.summary }],
            });
          }
          return;
        case "compaction_failed":
          if (supportsCompaction) {
            await notifyUpdate({
              sessionUpdate: "compaction_update",
              compactionId: event.compactionId,
              status: event.cancelled === true ? "cancelled" : "failed",
              ...(event.cancelled === true ? {} : { error: event.error }),
            });
          }
          return;
        case "usage_update":
          await notifyUpdate({
            sessionUpdate: "usage_update",
            used: Math.max(0, Math.round(event.used)),
            size: Math.max(1, Math.round(event.size)),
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

async function configOptionsForSession(
  catalog: ModelCatalog,
  session: AgentSession,
): Promise<acp.SessionConfigOption[]> {
  const models = await catalog.ensureLoaded();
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
  return configOptions;
}

function stdioMcpServers(
  rawServers: readonly acp.McpServer[] | null | undefined,
  log: (message: string) => void,
): McpStdioServerSpec[] {
  const servers: McpStdioServerSpec[] = [];
  for (const server of rawServers ?? []) {
    if ("command" in server && typeof server.command === "string") {
      const env: Array<{ name: string; value: string }> = [];
      if (Array.isArray(server.env)) {
        for (const entry of server.env) {
          if (
            entry !== null &&
            typeof entry === "object" &&
            typeof entry.name === "string" &&
            typeof entry.value === "string"
          ) {
            env.push({ name: entry.name, value: entry.value });
          }
        }
      }
      servers.push({
        name: typeof server.name === "string" ? server.name : "mcp",
        command: server.command,
        args: Array.isArray(server.args)
          ? server.args.filter((argument): argument is string => typeof argument === "string")
          : [],
        env,
      });
    } else {
      const serverName = typeof server.name === "string" ? server.name : "unknown";
      log(`Skipping non-stdio MCP server "${serverName}".`);
    }
  }
  return servers;
}

const AVAILABLE_COMMANDS: acp.AvailableCommand[] = [
  {
    name: "compact",
    description: "Compact the conversation context into a summary",
  },
];

async function publishAvailableCommands(
  client: acp.AgentContext,
  sessionId: string,
): Promise<void> {
  await client.notify("session/update", {
    sessionId,
    update: {
      sessionUpdate: "available_commands_update",
      availableCommands: AVAILABLE_COMMANDS,
    },
  });
}

function applyContextWindow(
  session: AgentSession,
  config: HarnessConfig,
  models: readonly CatalogModel[],
): void {
  const model = models.find((candidate) => candidate.id === session.model);
  const windowSize = config.contextWindow ?? model?.contextLength ?? session.contextWindow;
  if (windowSize !== undefined) {
    session.contextWindow = windowSize;
  }
  session.maxOutputTokens = model?.maxOutputTokens;
}

function toInternalError(error: unknown): Error {
  if (error instanceof acp.RequestError) return error;
  if (error instanceof HarnessError || error instanceof LlmError || error instanceof SessionNotFoundError) {
    return new acp.RequestError(-32603, error.message, { detail: error.message });
  }
  return new acp.RequestError(-32603, errorMessage(error), { detail: errorMessage(error) });
}

export function createAcpApp(config: HarnessConfig): { app: acp.AgentApp; close: () => void } {
  const catalog = new ModelCatalog(config, (message) => debugLog(config, message));
  const core = new HarnessCore(config, new SessionStore(config.dataDir), catalog);
  const mcpManager = new McpManager((message) => debugLog(config, message));
  void catalog.ensureLoaded();
  const sessions = new Map<string, AgentSession>();
  const activePromptControllers = new Map<string, AbortController>();
  let clientSupportsCompaction = false;

  const connectMcpForSession = async (
    session: AgentSession,
    rawServers: readonly acp.McpServer[] | null | undefined,
  ): Promise<void> => {
    const servers = stdioMcpServers(rawServers, (message) => debugLog(config, message));
    session.mcpTools = await mcpManager.connectSession(
      session.id,
      servers,
      session.workspace.cwd,
    );
  };

  const getSession = (sessionId: string): AgentSession => {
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
      throw error;
    }
  };

  const app = acp
    .agent({ name: APP_NAME })
    .onRequest("initialize", (context) => {
      debugLog(config, "initialize");
      clientSupportsCompaction =
        context.params.clientCapabilities?.session?.compaction !== undefined &&
        context.params.clientCapabilities?.session?.compaction !== null;
      return {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: {
            image: false,
            audio: false,
            embeddedContext: true,
          },
        },
        agentInfo: { name: APP_NAME, title: APP_TITLE, version: VERSION },
      };
    })
    .onRequest("session/new", async (context) => {
      const { cwd, additionalDirectories } = context.params;
      debugLog(config, `session/new cwd=${cwd}`);
      const session = core.newSession(cwd, additionalDirectories ?? []);
      sessions.set(session.id, session);
      await connectMcpForSession(session, context.params.mcpServers);
      const configOptions = await configOptionsForSession(catalog, session);
      applyContextWindow(session, config, await catalog.ensureLoaded());
      await publishAvailableCommands(context.client, session.id);
      return {
        sessionId: session.id,
        configOptions,
      };
    })
    .onRequest("session/load", async (context) => {
      const { sessionId, cwd, additionalDirectories } = context.params;
      debugLog(config, `session/load ${sessionId}`);
      let session: AgentSession;
      try {
        session = core.loadSession(sessionId, cwd, additionalDirectories);
      } catch (error) {
        if (error instanceof SessionNotFoundError) {
          throw acp.RequestError.sessionNotFound(sessionId);
        }
        throw toInternalError(error);
      }
      sessions.set(session.id, session);
      await connectMcpForSession(session, context.params.mcpServers);
      const configOptions = await configOptionsForSession(catalog, session);
      applyContextWindow(session, config, await catalog.ensureLoaded());
      for (const entry of session.transcript) {
        await context.client.notify("session/update", {
          _meta: { isReplay: true },
          sessionId: session.id,
          update: {
            sessionUpdate: entry.role === "user" ? "user_message_chunk" : "agent_message_chunk",
            messageId: entry.id,
            content: { type: "text", text: entry.text },
          },
        });
      }
      await publishAvailableCommands(context.client, session.id);
      if (session.contextUsedTokens !== undefined) {
        await context.client.notify("session/update", {
          sessionId: session.id,
          update: {
            sessionUpdate: "usage_update",
            used: Math.max(0, Math.round(session.contextUsedTokens)),
            size: Math.max(
              1,
              Math.round(
                effectiveContextWindow(config.contextWindow, session.contextWindow),
              ),
            ),
          },
        });
      }
      return { configOptions };
    })
    .onRequest("session/set_config_option", async (context) => {
      const { sessionId, configId, value } = context.params;
      const session = getSession(sessionId);
      let models: CatalogModel[] | undefined;
      if (configId === "model") {
        if (typeof value !== "string" || value.trim().length === 0) {
          throw acp.RequestError.invalidParams(
            { configId, value },
            "Model value must be a non-empty string.",
          );
        }
        models = await catalog.ensureLoaded();
        const allowed = models.some((model) => model.id === value);
        if (!allowed && value !== session.model) {
          throw acp.RequestError.invalidParams(
            { configId, value, allowedValues: models.map((model) => model.id) },
            `Unknown model: ${value}`,
          );
        }
        core.setSessionModel(session, value);
        applyContextWindow(session, config, models);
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
      return { configOptions: await configOptionsForSession(catalog, session) };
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
      const text = promptToText(prompt);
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
          { text },
          makeAcpHost(context.client, sessionId, config, clientSupportsCompaction),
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
    .onNotification("session/cancel", (context) => {
      const sessionId = context.params.sessionId;
      debugLog(config, `session/cancel ${sessionId}`);
      activePromptControllers.get(sessionId)?.abort();
    });

  return { app, close: () => mcpManager.closeAll() };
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
