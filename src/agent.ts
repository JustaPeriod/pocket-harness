import * as NodeCrypto from "node:crypto";

import { abortError, isAbortError, throwIfAborted } from "./abort.js";
import type { CatalogLookup, CatalogModel } from "./catalog.js";
import {
  resolveCompactionCandidates,
  resolveCompactionEffort,
  supportedEffortsForModel,
} from "./compaction.js";
import {
  configIssues,
  parseReasoningEffort,
  shouldUseResponsesChaining,
  type HarnessConfig,
  type ReasoningEffort,
} from "./config.js";
import {
  COMPACTION_SYSTEM_PROMPT,
  DEFAULT_ARCHIVED_MESSAGE_LIMIT,
  PRUNE_MIN_SAVING_TOKENS,
  PRUNE_PROTECT_TOKENS,
  archiveMessagesForStorage,
  buildCompactionUserMessage,
  collectGroundingFacts,
  compactArchivedImagePayloads,
  compactionThreshold,
  countUserTurns,
  effectiveContextWindow,
  estimateMessageTokens,
  estimateRequestTokens,
  estimateTokens,
  formatPostCompactionLiveState,
  resolveCompactionReserve,
  resolveKeepRecentTokens,
  resolvePrecomputeTrigger,
  resolveSummaryMaxTokens,
  selectCompactionTranscript,
  splitCompletedHistory,
  trimArchivedMessages,
  wireContentText,
  withConversationSummary,
  type CompactionMetadata,
  type CompactionSkillSummary,
  type CompactionTrigger,
  type ConversationSummaryContext,
  type LoadedSkillRef,
} from "./context.js";
import {
  discoverCommands,
  discoverExtensionSources,
  discoverSkills,
  expandCustomCommand,
  hookMatchesTool,
  isWorkspaceTrustedForExtensions,
  loadHookDefinitionsFromFiles,
  loadPluginsFromFiles,
  type HookDefinition,
  type HookResult,
  type PluginTool,
} from "./extensibility.js";
import {
  LlmError,
  extractMaxOutputLimit,
  isContextOverflowError,
  isExplicitPreviousResponseIdError,
  isPreviousResponseIdError,
  isModelUnavailableError,
  isOutputLimitError,
  isTrailingSystemRejectionError,
  streamChatCompletion,
  toTokenUsage,
  toolCallsToWire,
  type LlmResult,
  type LlmToolCall,
} from "./llm.js";
import { limitToolName, sanitizeToolName, uniqueModelToolName } from "./mcp.js";
import { writeDebugLog } from "./debugLog.js";
import { buildSystemPrompt } from "./prompt.js";
import { SessionAttachmentLimitError, SessionStore, type CacheUsage, type StoredCursor, type StoredSession, type TranscriptEntry } from "./sessionStore.js";
import {
  MAX_ACP_TEXT_CHARS,
  MAX_MODEL_OUTPUT_CHARS,
  ShellJobManager,
  TOOL_DEFINITIONS,
  describeToolCall,
  executeTool,
  parseAskUserArgs,
  parseToolArguments,
  runHookCommand,
  toolKindForName,
  toolResultForAcp,
  truncateMiddle,
} from "./tools.js";
import type {
  AgentEvent,
  AgentHost,
  ClientSystemPrompt,
  ElicitationRequest,
  McpToolBinding,
  PermissionOutcome,
  PermissionRequest,
  PlanItem,
  PromptContent,
  StopReason,
  ToolContent,
  ToolDefinition,
  ToolDescriptor,
  WireContent,
  WireContentPart,
  WireImage,
  WireMessage,
} from "./types.js";
import { Workspace } from "./workspace.js";

export class HarnessError extends Error {
  override readonly name = "HarnessError";
}

class CancelledWithOutputError extends Error {
  override readonly name = "CancelledWithOutputError";
  constructor(readonly output: string) {
    super("Cancelled");
  }
}

class MediaCompactionError extends Error {
  override readonly name = "MediaCompactionError";
  constructor(error: unknown) {
    super(errorMessage(error), { cause: error });
  }
}

const MAX_COMPACTION_OUTPUT_RETRIES = 2;
const MIN_COMPACTION_OUTPUT_TOKENS = 64;

export interface PrecomputedCompaction {
  messages: WireMessage[];
  fingerprints: string[];
  historySummary: string | undefined;
  summary: string;
}

interface PrecomputeInFlight {
  messages: WireMessage[];
  fingerprints: string[];
  historySummary: string | undefined;
  controller: AbortController;
  promise: Promise<string | undefined>;
  waiters: number;
}

export interface SessionCheckpoint {
  messages: WireMessage[];
  archivedMessages: WireMessage[];
  transcript: TranscriptEntry[];
  historySummary?: string;
  lastCompaction?: CompactionMetadata;
  contextUsedTokens?: number;
  providerPromptTokens?: number;
  providerPromptMessageCount?: number;
  tokenEstimateRatio?: number;
  title?: string;
  todos?: PlanItem[];
  loadedSkills?: LoadedSkillRef[];
}

interface HookOutcome {
  denied: boolean;
  reason?: string;
  output: string;
}

function isPrunedToolOutput(content: string): boolean {
  return (
    content.startsWith("[Earlier tool output omitted") ||
    content.startsWith("[Tool output omitted")
  );
}

export interface AgentSession {
  id: string;
  cwd: string;
  additionalDirectories: string[];
  workspace: Workspace;
  systemPrompt: string;
  instructionPaths?: string[];
  createdAt: string;
  updatedAt: string;
  title?: string;
  archived?: boolean;
  clientSystemPrompt?: ClientSystemPrompt;
  model: string;
  reasoningEffort: ReasoningEffort;
  fullAccess?: boolean;
  contextWindow?: number;
  maxOutputTokens?: number;
  compactionOutputCap?: { model: string; tokens: number };
  historySummary?: string;
  lastCompaction?: CompactionMetadata;
  contextUsedTokens?: number;
  providerPromptTokens?: number;
  providerPromptMessageCount?: number;
  tokenEstimateRatio?: number;
  precomputedCompaction?: PrecomputedCompaction;
  precomputeInFlight?: PrecomputeInFlight;
  messages: WireMessage[];
  archivedMessages: WireMessage[];
  transcript: TranscriptEntry[];
  mcpTools: McpToolBinding[];
  shellJobs: ShellJobManager;
  todos?: PlanItem[];
  loadedSkills?: LoadedSkillRef[];
  parentSessionId?: string;
  subagentParentSessionId?: string;
  childSessionIds?: string[];
  cursors?: StoredCursor[];
  activeSubagents?: Set<AgentSession>;
  disabledTools?: string[];
  undoStack?: SessionCheckpoint[];
  redoStack?: SessionCheckpoint[];
  hooks?: HookDefinition[];
  loadedPluginTools?: PluginTool[];
  pluginTools?: McpToolBinding[];
  extensionsLoaded?: boolean;
  sessionStartRan?: boolean;
  providerResponseState?: {
    responseId: string;
    nextInputIndex: number;
    lastSentLiveState?: string;
  };
  trailingSystemDisabled?: boolean;
  responsesChainingDisabled?: boolean;
  lastCacheUsage?: CacheUsage;
  deleted?: boolean;
}

function beginMediaCompactionTransaction(session: AgentSession, host: AgentHost, options: { publishStarts?: boolean; publishDeltas?: boolean; always?: boolean } = {}): {
  host: AgentHost;
  rollback(error: unknown): Promise<void>;
  publish(): Promise<void>;
} | undefined {
  const hasMedia = session.messages.some((message) =>
    Array.isArray(message.content) && message.content.some((part) => part.type === "audio" || part.type === "file"),
  );
  if (!options.always && !hasMedia) return undefined;
  const original = {
    model: session.model,
    messages: [...session.messages],
    archivedMessages: [...session.archivedMessages],
    historySummary: session.historySummary,
    lastCompaction: session.lastCompaction === undefined ? undefined : { ...session.lastCompaction },
    providerPromptTokens: session.providerPromptTokens,
    providerPromptMessageCount: session.providerPromptMessageCount,
    providerResponseState: session.providerResponseState,
    compactionOutputCap: session.compactionOutputCap,
  };
  const events: AgentEvent[] = [];
  const deliveredStarts = new Set<string>();
  const stagedHost: AgentHost = {
    emit: async (event) => {
      if (event.type === "compaction_started" || event.type === "compaction_summary_delta" || event.type === "compaction_completed" || event.type === "compaction_failed") {
        events.push(event);
        if (event.type === "compaction_started" && options.publishStarts === true) {
          deliveredStarts.add(event.compactionId);
          await host.emit(event);
        } else if (event.type === "compaction_summary_delta" && options.publishDeltas === true && !hasMedia) {
          await host.emit(event);
        }
      } else {
        await host.emit(event);
      }
    },
    requestPermission: (request, signal) => host.requestPermission(request, signal),
    debug: (message) => host.debug?.(message),
  };
  return {
    host: stagedHost,
    async rollback(error) {
      session.messages = original.messages;
      session.archivedMessages = original.archivedMessages;
      session.historySummary = original.historySummary;
      session.lastCompaction = original.lastCompaction;
      if (session.model === original.model) {
        session.providerPromptTokens = original.providerPromptTokens;
        session.providerPromptMessageCount = original.providerPromptMessageCount;
        session.providerResponseState = original.providerResponseState;
        session.compactionOutputCap = original.compactionOutputCap;
      }
      const failed = events.findLast((event) => event.type === "compaction_failed");
      const started = failed?.type === "compaction_failed"
        ? events.find((event) => event.type === "compaction_started" && event.compactionId === failed.compactionId)
        : events.findLast((event) => event.type === "compaction_started");
      if (started?.type === "compaction_started") {
        if (!deliveredStarts.has(started.compactionId)) await host.emit(started);
        await host.emit(failed?.type === "compaction_failed" ? failed : {
          type: "compaction_failed",
          compactionId: started.compactionId,
          error: isAbortError(error) ? "Cancelled" : errorMessage(error),
          ...(isAbortError(error) ? { cancelled: true } : {}),
        });
      }
    },
    async publish() {
      for (const event of events) {
        if (event.type === "compaction_started" && deliveredStarts.has(event.compactionId)) continue;
        if (event.type === "compaction_summary_delta" && options.publishDeltas === true && !hasMedia) continue;
        await host.emit(event);
      }
    },
  };
}

const PARALLEL_READ_BUILTIN_TOOLS = new Set([
  "read_file",
  "list_dir",
  "glob",
  "search_files",
  "web_fetch",
  "web_search",
  "job_list",
  "job_output",
  "skill",
]);
const MAX_PARALLEL_TOOL_CALLS = 8;
const TOOL_IMAGE_QUOTA_OMISSION = "[Some tool images were omitted because the session attachment limit was reached.]";

type ToolBatchKind = "read" | "subagent" | "sequential";

function hasMatchingToolHooks(session: AgentSession, toolName: string): boolean {
  return (session.hooks ?? []).some(
    (hook) =>
      (hook.event === "beforeTool" || hook.event === "afterTool") &&
      hookMatchesTool(hook, toolName),
  );
}

function toolBatchKind(
  session: AgentSession,
  call: LlmToolCall,
  bindings?: readonly McpToolBinding[],
): ToolBatchKind {
  if (hasMatchingToolHooks(session, call.name)) {
    return "sequential";
  }
  if (call.name === "subagent") {
    return "subagent";
  }
  const isBuiltinTool = TOOL_DEFINITIONS.some((tool) => tool.function.name === call.name);
  const binding = isBuiltinTool
    ? undefined
    : (bindings ?? [...session.mcpTools, ...(session.pluginTools ?? [])]).find(
        (entry) => entry.modelName === call.name,
      );
  if (binding !== undefined) {
    return binding.readOnly === true && binding.requiresPermission !== true ? "read" : "sequential";
  }
  return PARALLEL_READ_BUILTIN_TOOLS.has(call.name) ? "read" : "sequential";
}

function fitRawOutputString(text: string): { output: string; truncated: true } {
  let maxChars = MAX_ACP_TEXT_CHARS;
  while (maxChars > 0) {
    const candidate = { output: truncateMiddle(text, maxChars), truncated: true as const };
    const encoded = JSON.stringify(candidate);
    if (encoded.length <= MAX_ACP_TEXT_CHARS) return candidate;
    const excess = encoded.length - MAX_ACP_TEXT_CHARS;
    maxChars = Math.max(0, maxChars - Math.max(64, excess));
  }
  return { output: "", truncated: true };
}

function boundPluginRawOutput(rawOutput: unknown, fallbackText: string): unknown {
  const value = rawOutput === undefined ? { output: fallbackText } : rawOutput;
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) {
      return boundPluginRawOutput({ output: fallbackText }, "");
    }
    if (serialized.length <= MAX_ACP_TEXT_CHARS) return value;
    return fitRawOutputString(serialized);
  } catch {
    return fitRawOutputString(String(value));
  }
}

function newId(prefix: string): string {
  return `${prefix}_${NodeCrypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function emitModelUsage(host: AgentHost, result: LlmResult): Promise<void> {
  const usage = toTokenUsage(result.usage);
  if (usage === undefined) return;
  await host.emit({ type: "token_usage", usage, ...(result.model === undefined ? {} : { model: result.model }) });
}

function transcriptEntry(
  role: "user" | "assistant",
  text: string,
  images?: WireImage[],
): TranscriptEntry {
  return {
    id: newId("msg"),
    role,
    text,
    ...(images !== undefined && images.length > 0 ? { images } : {}),
  };
}

function persistableTranscript(transcript: readonly TranscriptEntry[]): TranscriptEntry[] {
  if (!transcript.some((entry) => entry.event?.type === "compaction_started" || entry.event?.type === "compaction_summary_delta")) {
    return transcript as TranscriptEntry[];
  }
  const terminalIds = new Set<string>();
  for (const entry of transcript) {
    const event = entry.event;
    if (event?.type === "compaction_completed" || event?.type === "compaction_failed") {
      terminalIds.add(event.compactionId);
    }
  }
  const filtered = transcript.filter((entry) =>
    (entry.event?.type !== "compaction_started" && entry.event?.type !== "compaction_summary_delta") ||
    terminalIds.has(entry.event.compactionId),
  );
  return filtered.length === transcript.length ? (transcript as TranscriptEntry[]) : filtered;
}

function toStoredSession(session: AgentSession): StoredSession {
  return {
    id: session.id,
    cwd: session.cwd,
    additionalDirectories: session.additionalDirectories,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    ...(session.title === undefined ? {} : { title: session.title }),
    ...(session.archived === undefined ? {} : { archived: session.archived }),
    ...(session.clientSystemPrompt === undefined
      ? {}
      : { clientSystemPrompt: session.clientSystemPrompt }),
    model: session.model,
    reasoningEffort: session.reasoningEffort,
    ...(session.fullAccess === undefined ? {} : { fullAccess: session.fullAccess }),
    ...(session.historySummary === undefined
      ? {}
      : { historySummary: session.historySummary }),
    ...(session.lastCompaction === undefined
      ? {}
      : { lastCompaction: session.lastCompaction }),
    ...(session.contextUsedTokens === undefined
      ? {}
      : { contextUsedTokens: session.contextUsedTokens }),
    ...(session.providerPromptTokens === undefined ? {} : { providerPromptTokens: session.providerPromptTokens }),
    ...(session.providerPromptMessageCount === undefined ? {} : { providerPromptMessageCount: session.providerPromptMessageCount }),
    ...(session.tokenEstimateRatio === undefined ? {} : { tokenEstimateRatio: session.tokenEstimateRatio }),
    ...(session.lastCacheUsage === undefined ? {} : { lastCacheUsage: session.lastCacheUsage }),
    ...(session.todos === undefined ? {} : { todos: session.todos }),
    ...(session.loadedSkills === undefined ? {} : { loadedSkills: session.loadedSkills }),
    ...(session.parentSessionId === undefined
      ? {}
      : { parentSessionId: session.parentSessionId }),
    ...(session.subagentParentSessionId === undefined ? {} : { subagentParentSessionId: session.subagentParentSessionId }),
    ...(session.childSessionIds === undefined
      ? {}
      : { childSessionIds: session.childSessionIds }),
    ...(session.cursors === undefined ? {} : { cursors: session.cursors }),
    ...(session.providerResponseState === undefined
      ? {}
      : {
          providerResponseId: session.providerResponseState.responseId,
          providerResponseNextInputIndex: session.providerResponseState.nextInputIndex,
        }),
    messages: session.messages,
    ...(session.archivedMessages.length === 0
      ? {}
      : { archivedMessages: session.archivedMessages }),
    transcript: persistableTranscript(session.transcript),
  };
}

function textUpdate(text: string): ToolContent[] {
  return [{ type: "content", content: { type: "text", text } }];
}

function stopReasonForFinish(finishReason: string | null): StopReason {
  if (finishReason === "length") return "max_tokens";
  if (finishReason === "content_filter") return "refusal";
  return "end_turn";
}

function titleFromPrompt(text: string): string | undefined {
  const firstLine = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (firstLine === undefined) return undefined;
  return firstLine.length <= 100 ? firstLine : `${firstLine.slice(0, 97)}...`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function samplingContentToWire(content: unknown): WireContent {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: WireContentPart[] = [];
    for (const part of content) {
      if (!isPlainRecord(part)) continue;
      if (part.type === "text" && typeof part.text === "string") {
        parts.push({ type: "text", text: part.text });
      } else if (
        part.type === "image" &&
        typeof part.data === "string" &&
        typeof part.mimeType === "string"
      ) {
        parts.push({ type: "image", data: part.data, mimeType: part.mimeType });
      }
    }
    return parts.length > 0 ? parts : null;
  }
  if (!isPlainRecord(content)) return null;
  if (content.type === "text" && typeof content.text === "string") return content.text;
  if (
    content.type === "image" &&
    typeof content.data === "string" &&
    typeof content.mimeType === "string"
  ) {
    return [{ type: "image", data: content.data, mimeType: content.mimeType }];
  }
  if (typeof content.text === "string") return content.text;
  return null;
}

function messageFingerprint(message: WireMessage): string {
  return NodeCrypto.createHash("sha256").update(JSON.stringify(message)).digest("hex");
}

function restoreToolImageOrigins(messages: WireMessage[]): WireMessage[] {
  return messages.map((message, index) => {
    if (
      message === null || typeof message !== "object" ||
      message.role !== "user" || message.origin !== undefined ||
      messages[index - 1]?.role !== "tool" || !Array.isArray(message.content)
    ) return message;
    const [first, ...rest] = message.content;
    if (
      first?.type !== "text" ||
      !/^Images returned by tool .+ \(\d+ image\(s\)\):$/u.test(first.text) ||
      !rest.some((part) => part !== null && typeof part === "object" && part.type === "image")
    ) return message;
    return { ...message, origin: "tool" };
  });
}

export class HarnessCore {
  constructor(
    readonly config: HarnessConfig,
    readonly store: SessionStore,
    readonly catalog?: CatalogLookup,
  ) {}

  private performanceLogger(): ((message: string) => void) | undefined {
    return this.config.debug ? (message) => writeDebugLog(this.config.dataDir, message, "debug") : undefined;
  }

  newSession(
    cwd: string,
    additionalDirectories: readonly string[] = [],
    clientSystemPrompt?: ClientSystemPrompt,
    options?: { disabledTools?: readonly string[]; fullAccess?: boolean; subagentParentSessionId?: string },
  ): AgentSession {
    const debug = this.performanceLogger();
    const started = performance.now();
    debug?.(`Performance: session setup started roots=${1 + additionalDirectories.length}`);
    const fullAccess = options?.fullAccess ?? (this.config.fullAccess === true);
    const workspaceStarted = performance.now();
    const workspace = new Workspace(cwd, additionalDirectories, {
      allowOutsideRoots: fullAccess,
    });
    debug?.(`Performance: workspace setup duration_ms=${Math.round(performance.now() - workspaceStarted)}`);
    const now = new Date().toISOString();
    const disabledTools =
      options?.disabledTools !== undefined && options.disabledTools.length > 0
        ? [...options.disabledTools]
        : undefined;
    let instructionPaths: string[] = [];
    const session: AgentSession = {
      id: newId("ph"),
      cwd: workspace.cwd,
      additionalDirectories: [...workspace.roots.slice(1)],
      workspace,
      systemPrompt: buildSystemPrompt(workspace, clientSystemPrompt, {
        ...(disabledTools === undefined ? {} : { disabledTools }),
        fullAccess,
        debug,
        onInstructionPaths: (paths) => {
          instructionPaths = paths;
        },
      }),
      instructionPaths,
      createdAt: now,
      updatedAt: now,
      ...(clientSystemPrompt === undefined ? {} : { clientSystemPrompt }),
      ...(disabledTools === undefined ? {} : { disabledTools }),
      ...(options?.subagentParentSessionId === undefined ? {} : { subagentParentSessionId: options.subagentParentSessionId }),
      model: this.config.model,
      reasoningEffort: this.config.reasoningEffort ?? "off",
      fullAccess,
      ...(this.config.contextWindow === undefined
        ? {}
        : { contextWindow: this.config.contextWindow }),
      messages: [],
      archivedMessages: [],
      transcript: [],
      mcpTools: [],
      shellJobs: new ShellJobManager(),
      todos: [],
      loadedSkills: [],
      childSessionIds: [],
      cursors: [],
      undoStack: [],
      redoStack: [],
      hooks: [],
      pluginTools: [],
      extensionsLoaded: false,
    };
    const saveStarted = performance.now();
    let saveStatus = "failed";
    try {
      this.store.save(toStoredSession(session));
      saveStatus = "completed";
    } finally {
      debug?.(`Performance: initial session save session=${session.id} status=${saveStatus} duration_ms=${Math.round(performance.now() - saveStarted)}`);
    }
    debug?.(`Performance: session setup finished session=${session.id} duration_ms=${Math.round(performance.now() - started)}`);
    return session;
  }

  loadSession(
    id: string,
    cwd?: string,
    additionalDirectories?: readonly string[],
    clientSystemPrompt?: ClientSystemPrompt,
    options?: { persist?: boolean },
  ): AgentSession {
    const stored = this.store.load(id);
    const effectiveCwd = cwd ?? stored.cwd;
    const effectiveAdditional =
      additionalDirectories !== undefined
        ? additionalDirectories
        : stored.additionalDirectories;
    const fullAccess = stored.fullAccess ?? (this.config.fullAccess === true);
    const workspace = new Workspace(effectiveCwd, effectiveAdditional, {
      allowOutsideRoots: fullAccess,
    });
    const effectiveSystemPrompt = clientSystemPrompt ?? stored.clientSystemPrompt;
    const storedArchived = stored.archivedMessages ?? [];
    const archivedMessages = compactArchivedImagePayloads(storedArchived).messages;
    trimArchivedMessages(archivedMessages, this.archivedMessageLimit());
    let instructionPaths: string[] = [];
    const session: AgentSession = {
      ...stored,
      cwd: workspace.cwd,
      additionalDirectories: [...workspace.roots.slice(1)],
      workspace,
      systemPrompt: buildSystemPrompt(workspace, effectiveSystemPrompt, {
        fullAccess,
        debug: this.performanceLogger(),
        onInstructionPaths: (paths) => {
          instructionPaths = paths;
        },
      }),
      instructionPaths,
      ...(effectiveSystemPrompt === undefined
        ? { clientSystemPrompt: undefined }
        : { clientSystemPrompt: effectiveSystemPrompt }),
      model: stored.model ?? this.config.model,
      reasoningEffort:
        parseReasoningEffort(stored.reasoningEffort) ?? this.config.reasoningEffort ?? "off",
      fullAccess,
      ...(this.config.contextWindow === undefined
        ? {}
        : { contextWindow: this.config.contextWindow }),
      messages: restoreToolImageOrigins(stored.messages),
      archivedMessages: [...archivedMessages],
      transcript: stored.transcript,
      mcpTools: [],
      shellJobs: new ShellJobManager(),
      todos: stored.todos ?? [],
      loadedSkills: stored.loadedSkills ?? [],
      childSessionIds: stored.childSessionIds ?? [],
      cursors: stored.cursors ?? [],
      undoStack: [],
      redoStack: [],
      hooks: [],
      pluginTools: [],
      extensionsLoaded: false,
      providerResponseState:
        stored.providerResponseId !== undefined &&
        stored.providerResponseNextInputIndex !== undefined
          ? {
              responseId: stored.providerResponseId,
              nextInputIndex: stored.providerResponseNextInputIndex,
            }
          : undefined,
      deleted: false,
    };
    if (options?.persist !== false) this.persistSession(session);
    return session;
  }

  forkSession(
    source: AgentSession,
    cwd?: string,
    additionalDirectories?: readonly string[],
    clientSystemPrompt?: ClientSystemPrompt,
    options?: { linkParent?: boolean },
  ): AgentSession {
    const now = new Date().toISOString();
    const fullAccess = source.fullAccess === true;
    const workspace = new Workspace(
      cwd ?? source.cwd,
      additionalDirectories !== undefined
        ? additionalDirectories
        : source.additionalDirectories,
      { allowOutsideRoots: fullAccess },
    );
    const effectiveSystemPrompt = clientSystemPrompt ?? source.clientSystemPrompt;
    const forkedArchived = structuredClone(source.archivedMessages);
    trimArchivedMessages(forkedArchived, this.archivedMessageLimit());
    let instructionPaths: string[] = [];
    const session: AgentSession = {
      id: newId("ph"),
      cwd: workspace.cwd,
      additionalDirectories: [...workspace.roots.slice(1)],
      workspace,
      systemPrompt: buildSystemPrompt(workspace, effectiveSystemPrompt, {
        fullAccess,
        debug: this.performanceLogger(),
        onInstructionPaths: (paths) => {
          instructionPaths = paths;
        },
      }),
      instructionPaths,
      ...(effectiveSystemPrompt === undefined
        ? {}
        : { clientSystemPrompt: effectiveSystemPrompt }),
      createdAt: now,
      updatedAt: now,
      ...(source.title === undefined ? {} : { title: source.title }),
      model: source.model,
      reasoningEffort: source.reasoningEffort,
      fullAccess,
      ...(source.contextWindow === undefined ? {} : { contextWindow: source.contextWindow }),
      ...(source.maxOutputTokens === undefined
        ? {}
        : { maxOutputTokens: source.maxOutputTokens }),
      ...(source.historySummary === undefined
        ? {}
        : { historySummary: source.historySummary }),
      ...(source.lastCompaction === undefined
        ? {}
        : { lastCompaction: { ...source.lastCompaction } }),
      ...(source.contextUsedTokens === undefined
        ? {}
        : { contextUsedTokens: source.contextUsedTokens }),
      ...(source.providerPromptTokens === undefined
        ? {}
        : { providerPromptTokens: source.providerPromptTokens }),
      ...(source.providerPromptMessageCount === undefined
        ? {}
        : { providerPromptMessageCount: source.providerPromptMessageCount }),
      ...(source.tokenEstimateRatio === undefined
        ? {}
        : { tokenEstimateRatio: source.tokenEstimateRatio }),
      ...(source.lastCacheUsage === undefined ? {} : { lastCacheUsage: { ...source.lastCacheUsage } }),
      messages: structuredClone(source.messages),
      archivedMessages: forkedArchived,
      // Child session IDs are owned by the original session; do not reparent
      // historical child streams when a conversation is forked.
      transcript: structuredClone(source.transcript.filter((entry) => !entry.event?.type.startsWith("subagent_"))),
      mcpTools: [],
      shellJobs: new ShellJobManager(),
      todos: structuredClone(source.todos ?? []),
      loadedSkills: (source.loadedSkills ?? []).map((skill) => ({ ...skill })),
      parentSessionId: source.id,
      childSessionIds: [],
      cursors: [],
      undoStack: [],
      redoStack: [],
      hooks: [],
      pluginTools: [],
      extensionsLoaded: false,
      deleted: false,
    };
    this.store.save(toStoredSession(session));
    if (options?.linkParent !== false) this.linkFork(source, session);
    return session;
  }

  linkFork(source: AgentSession, forked: AgentSession): void {
    const previous = source.childSessionIds;
    source.childSessionIds = [...(previous ?? []), forked.id];
    try {
      this.persistSession(source);
    } catch (error) {
      source.childSessionIds = previous;
      throw error;
    }
  }

  branchSession(source: AgentSession, title?: string): AgentSession {
    const branch = this.forkSession(source);
    const requested = title?.trim();
    if (requested !== undefined && requested.length > 0) {
      branch.title = requested.length <= 100 ? requested : `${requested.slice(0, 97)}...`;
      this.persistSession(branch);
    }
    return branch;
  }

  persistSession(session: AgentSession, host?: AgentHost): void {
    if (session.deleted === true) return;
    try {
      session.updatedAt = new Date().toISOString();
      this.store.save(toStoredSession(session));
    } catch (error) {
      host?.debug?.(`Could not save session ${session.id}: ${errorMessage(error)}`);
      throw error;
    }
  }

  setSessionModel(session: AgentSession, model: string): void {
    if (session.model === model) return;
    session.model = model;
    session.compactionOutputCap = undefined;
    session.providerPromptTokens = undefined;
    session.providerPromptMessageCount = undefined;
    session.tokenEstimateRatio = undefined;
    session.providerResponseState = undefined;
    session.responsesChainingDisabled = false;
    this.resetPrecompute(session, true);
  }

  setSessionFullAccess(session: AgentSession, fullAccess: boolean): void {
    if (session.fullAccess === fullAccess && session.workspace.allowOutsideRoots === fullAccess) {
      return;
    }
    session.fullAccess = fullAccess;
    session.workspace.allowOutsideRoots = fullAccess;
    session.systemPrompt = buildSystemPrompt(session.workspace, session.clientSystemPrompt, {
      ...(session.disabledTools === undefined ? {} : { disabledTools: session.disabledTools }),
      fullAccess,
      debug: this.performanceLogger(),
      onInstructionPaths: (paths) => {
        session.instructionPaths = paths;
      },
    });
    for (const child of session.activeSubagents ?? []) {
      this.setSessionFullAccess(child, fullAccess);
    }
  }

  async prompt(
    session: AgentSession,
    prompt: PromptContent,
    host: AgentHost,
    signal: AbortSignal,
  ): Promise<StopReason> {
    if (!this.config.debug) return this.runPrompt(session, prompt, host, signal);
    const started = performance.now();
    let outcome: string = "failed";
    host.debug?.(`Performance: prompt started session=${session.id}`);
    try {
      const result = await this.runPrompt(session, prompt, host, signal);
      outcome = result;
      return result;
    } finally {
      host.debug?.(`Performance: prompt finished session=${session.id} status=${outcome} duration_ms=${Math.round(performance.now() - started)}`);
    }
  }

  private async runPrompt(
    session: AgentSession,
    prompt: PromptContent,
    host: AgentHost,
    signal: AbortSignal,
  ): Promise<StopReason> {
    const issues = configIssues(this.config, []);
    if (issues.length > 0) {
      throw new HarnessError(
        `Pocket Harness is not configured. ${issues.join(" ")} Set POCKET_HARNESS_* in .env or ~/.pocket-harness/config.json, then run "pocket-harness doctor".`,
      );
    }
    const originalUserText = prompt.text;
    let userText = originalUserText;
    const promptImages = prompt.images ?? [];
    const hasAttachments = promptImages.length > 0 || (prompt.parts ?? []).some((part) => part.type !== "text");
    if (userText.trim().length === 0 && !hasAttachments) {
      throw new HarnessError("Prompt is empty.");
    }
    const promptCancelled = () => signal.aborted || session.deleted === true;
    if (promptCancelled()) {
      return "cancelled";
    }
    this.store.assertAttachmentCapacity(session.id, session, [
      ...(prompt.parts ?? []),
      ...promptImages.map((image) => ({ type: "image" as const, ...image })),
    ]);
    if (!hasAttachments) {
      const commandText = userText.trim();
      if (commandText === "/undo") {
        const previousCursors = (session.cursors ?? []).map((cursor) => cursor.id);
        const notice = this.undoSession(session);
        await host.cursorsInvalidated?.(previousCursors.filter((id) => !session.cursors?.some((cursor) => cursor.id === id)));
        await host.emit({ type: "message_delta", messageId: newId("msg"), text: notice });
        this.persistSession(session, host);
        return "end_turn";
      }
      if (commandText === "/redo") {
        const previousCursors = (session.cursors ?? []).map((cursor) => cursor.id);
        const notice = this.redoSession(session);
        await host.cursorsInvalidated?.(previousCursors.filter((id) => !session.cursors?.some((cursor) => cursor.id === id)));
        await host.emit({ type: "message_delta", messageId: newId("msg"), text: notice });
        this.persistSession(session, host);
        return "end_turn";
      }
      const branchMatch = /^\/branch(?:\s+([\s\S]*))?$/u.exec(commandText);
      if (branchMatch !== null) {
        const branch = this.branchSession(session, branchMatch[1]?.trim());
        const notice = `Created branch session ${branch.id}${branch.title === undefined ? "" : ` (${branch.title})`}.`;
        await host.emit({ type: "message_delta", messageId: newId("msg"), text: notice });
        this.persistSession(session, host);
        return "end_turn";
      }
    }
    const compactCommand =
      !hasAttachments
        ? /^\/compact(?:\s+([\s\S]*))?$/u.exec(userText.trim())
        : null;
    if (compactCommand !== null) {
      return await this.handleManualCompact(
        session,
        host,
        signal,
        this.sessionConfig(session),
        this.sessionTools(session),
        compactCommand[1]?.trim(),
      );
    }

    try {
      await this.ensureExtensionsLoaded(session, host, signal);
    } catch (error) {
      if (promptCancelled()) return "cancelled";
      throw error;
    }
    if (promptCancelled()) return "cancelled";
    // A command can replace one text block without changing which attachment
    // the surrounding text refers to. Do not flatten multipart prompts.
    const textPartCount = prompt.parts?.filter((part) => part.type === "text").length ?? 0;
    const customCommandMatch = textPartCount > 1
      ? null
      : /^\/([A-Za-z0-9_-]+)(?:\s+([\s\S]*))?$/u.exec(userText.trim());
    if (customCommandMatch !== null) {
      const commandName = customCommandMatch[1]!.toLowerCase();
      const command = discoverCommands(session.workspace.roots).find(
        (entry) => entry.name === commandName,
      );
      if (command !== undefined) {
        userText = expandCustomCommand(command, customCommandMatch[2] ?? "");
      }
    }
    const textBeforeHooks = userText;

    let promptHook: HookOutcome;
    try {
      promptHook = await this.runHooks(
        session,
        "userPromptSubmit",
        { prompt: userText },
        signal,
      );
    } catch (error) {
      if (promptCancelled()) return "cancelled";
      throw error;
    }
    if (promptCancelled()) return "cancelled";
    if (promptHook.denied) {
      const notice = `Prompt blocked by hook: ${promptHook.reason ?? "no reason given"}`;
      await host.emit({ type: "message_delta", messageId: newId("msg"), text: notice });
      this.persistSession(session, host);
      return "end_turn";
    }
    if (promptHook.output.length > 0) {
      userText = `${userText}\n\nAdditional context from hooks:\n${promptHook.output}`;
    }

    const checkpoint = host.cursorCreated === undefined ? undefined : this.makeCheckpoint(session);
    // A cursor anchored after an assistant message must not skip over later
    // tool calls or other visible timeline entities in the same turn.
    let liveAnchorMessageId: string | undefined;
    if (checkpoint !== undefined) {
      for (let index = session.transcript.length - 1; index >= 0; index--) {
        const entry = session.transcript[index]!;
        if (entry.role === "assistant" && entry.text.length > 0) { liveAnchorMessageId = entry.id; break; }
        if (entry.event?.type === "message_delta") { liveAnchorMessageId = entry.event.messageId; break; }
        if (entry.event !== undefined && ["tool_call", "tool_call_update", "thought_delta", "compaction_started", "compaction_completed", "compaction_failed", "subagent_update", "subagent_event", "subagent_message"].includes(entry.event.type)) break;
      }
    }
    this.pushUndoCheckpoint(session);
    if (session.title === undefined) {
      session.title = titleFromPrompt(originalUserText);
    }
    let promptParts = prompt.parts;
    if (promptParts !== undefined) {
      if (textBeforeHooks !== originalUserText) {
        promptParts = promptParts.map((part) => part.type === "text" ? { type: "text", text: textBeforeHooks } : part);
      } else {
        promptParts = [...promptParts];
      }
      if (promptHook.output.length > 0) {
        promptParts.push({ type: "text", text: `Additional context from hooks:\n${promptHook.output}` });
      }
    }
    const userEntry = transcriptEntry("user", userText, promptParts === undefined ? promptImages : undefined);
    if (promptParts !== undefined) userEntry.parts = structuredClone(promptParts);
    session.transcript.push(userEntry);
    session.messages.push({
      role: "user",
      content:
        promptParts !== undefined
          ? structuredClone(promptParts)
          : promptImages.length === 0
          ? userText
          : [
              ...(userText.length > 0 ? [{ type: "text" as const, text: userText }] : []),
              ...promptImages.map((image) => ({
                type: "image" as const,
                data: image.data,
                mimeType: image.mimeType,
              })),
            ],
    });
    if (checkpoint !== undefined && host.cursorCreated !== undefined) {
      const cursor: StoredCursor = {
        id: newId("cur"), messageId: userEntry.id,
        ...(liveAnchorMessageId === undefined ? {} : { liveAnchorMessageId }),
      };
      this.store.saveCursor(session.id, cursor.id, checkpoint);
      const cursors = session.cursors ?? (session.cursors = []);
      cursors.push(cursor);
      const invalidated = cursors.length > 20 ? cursors.splice(0, cursors.length - 20) : [];
      this.persistSession(session, host);
      for (const old of invalidated) {
        try { this.store.deleteCursor(session.id, old.id); }
        catch (error) { host.debug?.(`Could not remove expired cursor ${old.id}: ${errorMessage(error)}`); }
      }
      await host.cursorCreated(cursor, invalidated.map((old) => old.id));
    }

    let stopReason: StopReason = "end_turn";
    let stepNumber = 0;

    try {
      while (true) {
        if (this.config.maxSteps !== undefined && stepNumber >= this.config.maxSteps) {
          const notice = `Stopped after reaching the configured max steps (${this.config.maxSteps}). Send another message to continue.`;
          const noticeId = newId("msg");
          await host.emit({ type: "message_delta", messageId: noticeId, text: notice });
          session.transcript.push({ id: noticeId, role: "assistant", text: notice });
          session.messages.push({ role: "assistant", content: notice });
          stopReason = "max_turn_requests";
          break;
        }

        throwIfAborted(signal);
        const requestConfig = this.sessionConfig(session);
        const stepBindings = this.sessionBindings(session);
        const tools = this.sessionToolsFromBindings(session, stepBindings);
        const stepId = newId("msg");
        const thoughtId = newId("thought");
        let result: LlmResult | undefined;
        let overflowRecoveries = 0;
        let localRequestTokens = 0;
        let chainFallbackUsed = false;
        let trailingSystemFallbackUsed = false;
        let committedLiveState: string | undefined;
        while (result === undefined) {
          const preparationStarted = performance.now();
          await this.autoCompactIfNeeded(session, host, signal, requestConfig, tools);
          if (this.config.debug) host.debug?.(`Performance: context preparation session=${session.id} duration_ms=${Math.round(performance.now() - preparationStarted)}`);
          throwIfAborted(signal);
          localRequestTokens = this.localContextTokens(session, tools);
          const useResponsesChain =
            shouldUseResponsesChaining(requestConfig) &&
            session.responsesChainingDisabled !== true &&
            session.providerResponseState !== undefined;
          const messagesForRequest = useResponsesChain
            ? session.messages.slice(session.providerResponseState!.nextInputIndex)
            : session.messages;
          const modelCallConfig: HarnessConfig = useResponsesChain
            ? {
                ...requestConfig,
                previousResponseId: session.providerResponseState!.responseId,
              }
            : session.responsesChainingDisabled === true
              ? {
                  ...requestConfig,
                  responsesPreviousResponseId: false,
                }
              : requestConfig;
          const summaryCtx = this.summaryContext(session);
          const liveState = formatPostCompactionLiveState(session.historySummary, summaryCtx);
          const previousLiveState = useResponsesChain
            ? session.providerResponseState?.lastSentLiveState
            : undefined;
          const sendTrailingLiveState =
            liveState !== undefined &&
            session.trailingSystemDisabled !== true &&
            (!useResponsesChain || liveState !== previousLiveState);
          const foldLiveStateIntoOpening =
            liveState !== undefined && session.trailingSystemDisabled === true;
          const openingSystem = withConversationSummary(
            session.systemPrompt,
            session.historySummary,
            summaryCtx.compaction,
          );
          const modelMessages: WireMessage[] = [
            {
              role: "system",
              content: foldLiveStateIntoOpening
                ? `${openingSystem}\n\n${liveState}`
                : openingSystem,
            },
            ...messagesForRequest,
            ...(sendTrailingLiveState ? [{ role: "system" as const, content: liveState }] : []),
          ];
          let emittedOutput = false;
          const modelStarted = performance.now();
          let firstDeltaMs: number | undefined;
          if (this.config.debug) host.debug?.(`Performance: model started session=${session.id} step=${stepNumber + 1} model=${requestConfig.model}`);
          try {
            result = await streamChatCompletion(
              modelCallConfig,
              modelMessages,
              tools,
              signal,
              async (delta) => {
                if (delta.text.length > 0 && firstDeltaMs === undefined) firstDeltaMs = Math.round(performance.now() - modelStarted);
                if (delta.text.length > 0) emittedOutput = true;
                if (delta.type === "text") {
                  await host.emit({ type: "message_delta", messageId: stepId, text: delta.text });
                } else {
                  await host.emit({ type: "thought_delta", messageId: thoughtId, text: delta.text });
                }
              },
            );
            committedLiveState =
              sendTrailingLiveState || foldLiveStateIntoOpening ? liveState : previousLiveState;
            if (this.config.debug) host.debug?.(`Performance: model finished session=${session.id} step=${stepNumber + 1} status=completed duration_ms=${Math.round(performance.now() - modelStarted)} first_text_ms=${firstDeltaMs ?? "none"} tool_calls=${result.toolCalls.length}`);
          } catch (error) {
            if (this.config.debug) host.debug?.(`Performance: model finished session=${session.id} step=${stepNumber + 1} status=${signal.aborted ? "cancelled" : "failed"} duration_ms=${Math.round(performance.now() - modelStarted)} first_text_ms=${firstDeltaMs ?? "none"}`);
            if (signal.aborted) throw error;
            if (
              useResponsesChain &&
              !chainFallbackUsed &&
              !emittedOutput &&
              isPreviousResponseIdError(error)
            ) {
              chainFallbackUsed = true;
              const explicitRejection = isExplicitPreviousResponseIdError(error);
              host.debug?.(
                explicitRejection
                  ? `Responses previous_response_id was rejected; retrying with full history: ${errorMessage(error)}`
                  : `Responses request was rejected generically; retrying once with full history without disabling chaining: ${errorMessage(error)}`,
              );
              session.providerResponseState = undefined;
              if (explicitRejection) session.responsesChainingDisabled = true;
              this.persistSession(session, host);
              continue;
            }
            if (
              sendTrailingLiveState &&
              !trailingSystemFallbackUsed &&
              !emittedOutput &&
              isTrailingSystemRejectionError(error)
            ) {
              trailingSystemFallbackUsed = true;
              session.trailingSystemDisabled = true;
              host.debug?.(
                `Provider rejected trailing system message; falling back to opening system prompt for live session state: ${errorMessage(error)}`,
              );
              continue;
            }
            if (overflowRecoveries >= 1 || !isContextOverflowError(error)) throw error;
            overflowRecoveries += 1;
            host.debug?.(
              `Model reported context overflow; forcing compaction and retrying once: ${errorMessage(error)}`,
            );
            this.clearProviderMeasurement(session);
            const policy = this.compactionSettings(session);
            const target = Math.max(256, Math.floor(policy.windowSize * 0.6));
            const reduced = await this.forceReduceContext(
              session,
              host,
              signal,
              requestConfig,
              tools,
              target,
            );
            if (!reduced) throw error;
          }
        }
        await emitModelUsage(host, result);
        stepNumber += 1;
        throwIfAborted(signal);

        const refusalMissingFromContent =
          result.refusal !== undefined &&
          result.refusal.trim().length > 0 &&
          !result.content.includes(result.refusal);
        let assistantText = result.content;
        if (refusalMissingFromContent) {
          const suffix = result.content.length > 0 ? `\n\n${result.refusal}` : result.refusal!;
          assistantText = `${result.content}${suffix}`;
          if (result.refusalEmitted !== true) {
            await host.emit({ type: "message_delta", messageId: stepId, text: suffix });
          }
        }
        if (assistantText.trim().length > 0) {
          session.transcript.push({ id: stepId, role: "assistant", text: assistantText });
        }
        const incompleteToolCalls = result.toolCalls.length > 0 &&
          (result.finishReason === "length" || result.finishReason === "content_filter");
        const assistantMessage: WireMessage = {
          role: "assistant",
          content: assistantText.length > 0
            ? assistantText
            : incompleteToolCalls
              ? "[The model response stopped before its tool calls could be run.]"
              : null,
        };
        if (result.toolCalls.length > 0 && !incompleteToolCalls) {
          assistantMessage.tool_calls = toolCallsToWire(result.toolCalls);
        }
        if (!incompleteToolCalls && this.config.replayReasoningItems !== false && Array.isArray(result.outputItems)) {
          const reasoningItems = result.outputItems.filter(
            (item) => isPlainRecord(item) && item.type === "reasoning",
          );
          if (reasoningItems.length > 0) assistantMessage.reasoning_items = reasoningItems;
        }
        session.messages.push(assistantMessage);
        if ((requestConfig.apiStyle ?? "chat") === "responses") {
          if (
            !incompleteToolCalls &&
            shouldUseResponsesChaining(requestConfig) &&
            session.responsesChainingDisabled !== true &&
            typeof result.responseId === "string" &&
            result.responseId.length > 0
          ) {
            session.providerResponseState = {
              responseId: result.responseId,
              nextInputIndex: session.messages.length,
              ...(committedLiveState === undefined ? {} : { lastSentLiveState: committedLiveState }),
            };
          } else {
            session.providerResponseState = undefined;
          }
        }
        const providerPromptTokens = result.usage?.promptTokens;
        if (providerPromptTokens !== undefined) {
          if (localRequestTokens > 0) {
            const rawRatio = providerPromptTokens / localRequestTokens;
            if (Number.isFinite(rawRatio) && rawRatio > 0) {
              session.tokenEstimateRatio = Math.min(4, Math.max(0.25, rawRatio));
            }
          }
          session.providerPromptTokens = providerPromptTokens;
          session.providerPromptMessageCount = session.messages.length - 1;
        } else {
          session.providerPromptTokens = undefined;
          session.providerPromptMessageCount = undefined;
        }
        const cacheUsage: AgentSession["lastCacheUsage"] | undefined =
          result.usage === undefined
            ? undefined
            : (() => {
                const entry: NonNullable<AgentSession["lastCacheUsage"]> = {};
                if (result.usage!.cachedPromptTokens !== undefined) {
                  entry.cachedPromptTokens = result.usage!.cachedPromptTokens;
                }
                if (result.usage!.cacheCreationTokens !== undefined) {
                  entry.cacheCreationTokens = result.usage!.cacheCreationTokens;
                }
                if (result.usage!.promptCacheHitTokens !== undefined) {
                  entry.promptCacheHitTokens = result.usage!.promptCacheHitTokens;
                }
                if (result.usage!.promptCacheMissTokens !== undefined) {
                  entry.promptCacheMissTokens = result.usage!.promptCacheMissTokens;
                }
                return Object.keys(entry).length > 0 ? entry : undefined;
              })();
        if (this.config.debug && result.usage !== undefined) {
          host.debug?.(`Performance: model usage session=${session.id} step=${stepNumber} prompt_tokens=${result.usage.promptTokens ?? "unknown"} cached_prompt_tokens=${result.usage.cachedPromptTokens ?? "unknown"} completion_tokens=${result.usage.completionTokens ?? "unknown"}`);
        }
        if (cacheUsage !== undefined) {
          session.lastCacheUsage = cacheUsage;
          host.debug?.(
            `Model cache usage: ${JSON.stringify(cacheUsage)}`,
          );
        }
        await this.emitUsage(
          host,
          session,
          this.currentContextTokens(session, tools),
          cacheUsage,
        );
        if (!signal.aborted) {
          this.maybeSchedulePrecompute(session, host, requestConfig, tools);
        }

        if (result.toolCalls.length === 0 || incompleteToolCalls) {
          stopReason = stopReasonForFinish(result.finishReason);
          break;
        }

        const toolCalls = result.toolCalls;
        let cancelledDuringTools = false;
        const returnedImages: Array<{ toolName: string; images: WireImage[] }> = [];
        // Reserve images as parallel calls finish, before any of them can emit
        // or persist their results, so their combined size obeys the quota.
        const reservedToolImages: WireImage[] = [];
        const batches: Array<{ kind: ToolBatchKind; calls: LlmToolCall[] }> = [];
        for (const call of toolCalls) {
          const kind = toolBatchKind(session, call, stepBindings);
          const previous = batches.at(-1);
          if (kind !== "sequential" && previous?.kind === kind) {
            previous.calls.push(call);
          } else {
            batches.push({ kind, calls: [call] });
          }
        }
        const executeOneToolCall = async (
          call: LlmToolCall,
          callSignal: AbortSignal,
        ): Promise<{ output: string; images: WireImage[]; cancelled: boolean }> => {
          if (callSignal.aborted) {
            return {
              output: "Error: Cancelled by the user before this tool ran.",
              images: [],
              cancelled: true,
            };
          }
          const pendingImages: WireImage[] = [];
          const toolStarted = performance.now();
          let toolOutcome = "returned";
          if (this.config.debug) host.debug?.(`Performance: tool started session=${session.id} tool=${call.name} call=${call.id}`);
          try {
            const output = await this.runToolCall(
              session,
              call,
              host,
              callSignal,
              pendingImages,
              reservedToolImages,
              stepBindings,
            );
            return { output, images: pendingImages, cancelled: false };
          } catch (error) {
            toolOutcome = callSignal.aborted || error instanceof CancelledWithOutputError ? "cancelled" : "failed";
            if (error instanceof CancelledWithOutputError) {
              return { output: error.output, images: [], cancelled: true };
            }
            if (callSignal.aborted) {
              return {
                output: "Error: Cancelled by the user before this tool completed.",
                images: [],
                cancelled: true,
              };
            }
            return {
              output: `Error: ${errorMessage(error)}`,
              images: [],
              cancelled: false,
            };
          } finally {
            if (this.config.debug) host.debug?.(`Performance: tool finished session=${session.id} tool=${call.name} call=${call.id} status=${toolOutcome} duration_ms=${Math.round(performance.now() - toolStarted)}`);
          }
        };

        for (let batchIndex = 0; batchIndex < batches.length; batchIndex++) {
          const batch = batches[batchIndex]!;
          if (signal.aborted) {
            for (let remainingBatch = batchIndex; remainingBatch < batches.length; remainingBatch++) {
              for (const skipped of batches[remainingBatch]!.calls) {
                session.messages.push({
                  role: "tool",
                  tool_call_id: skipped.id,
                  content: "Error: Cancelled by the user before this tool ran.",
                });
              }
            }
            cancelledDuringTools = true;
            break;
          }

          let outcomes: Array<{ output: string; images: WireImage[]; cancelled: boolean }>;
          if (batch.kind !== "sequential" && batch.calls.length > 1) {
            outcomes = new Array(batch.calls.length);
            const batchController = new AbortController();
            const onParentAbort = () => batchController.abort();
            if (signal.aborted) {
              batchController.abort();
            } else {
              signal.addEventListener("abort", onParentAbort, { once: true });
            }
            try {
              let nextSlot = 0;
              const workerCount = Math.min(MAX_PARALLEL_TOOL_CALLS, batch.calls.length);
              const workers = Array.from({ length: workerCount }, async () => {
                while (true) {
                  const slot = nextSlot++;
                  if (slot >= batch.calls.length) return;
                  if (batchController.signal.aborted) {
                    outcomes[slot] = {
                      output: "Error: Cancelled by the user before this tool ran.",
                      images: [],
                      cancelled: true,
                    };
                    continue;
                  }
                  const outcome = await executeOneToolCall(
                    batch.calls[slot]!,
                    batchController.signal,
                  );
                  outcomes[slot] = outcome;
                  if (outcome.cancelled) {
                    batchController.abort();
                  }
                }
              });
              await Promise.all(workers);
            } finally {
              signal.removeEventListener("abort", onParentAbort);
            }
          } else {
            outcomes = [await executeOneToolCall(batch.calls[0]!, signal)];
          }

          let batchCancelled = false;
          for (let index = 0; index < batch.calls.length; index++) {
            const call = batch.calls[index]!;
            const outcome = outcomes[index]!;
            session.messages.push({
              role: "tool",
              tool_call_id: call.id,
              content: outcome.output,
            });
            if (outcome.images.length > 0) {
              returnedImages.push({ toolName: call.name, images: outcome.images });
            }
            if (outcome.cancelled) batchCancelled = true;
          }

          if (batchCancelled || signal.aborted) {
            for (let remainingBatch = batchIndex + 1; remainingBatch < batches.length; remainingBatch++) {
              for (const skipped of batches[remainingBatch]!.calls) {
                session.messages.push({
                  role: "tool",
                  tool_call_id: skipped.id,
                  content: "Error: Cancelled by the user before this tool ran.",
                });
              }
            }
            cancelledDuringTools = true;
            break;
          }
        }
        if (returnedImages.length > 0) {
          const allImages = returnedImages.flatMap((entry) => entry.images);
          const names = [...new Set(returnedImages.map((entry) => entry.toolName))].join(", ");
          const parts: WireContentPart[] = [
            {
              type: "text",
              text: `Images returned by tool ${names} (${allImages.length} image(s)):`,
            },
            ...allImages.map((image) => ({
              type: "image" as const,
              data: image.data,
              mimeType: image.mimeType,
            })),
          ];
          session.messages.push({ role: "user", content: parts, origin: "tool" });
        }
        this.persistSession(session, host);
        if (cancelledDuringTools || signal.aborted) {
          stopReason = "cancelled";
          break;
        }
      }
      if (stopReason !== "cancelled" && !signal.aborted) {
        this.maybeSchedulePrecompute(
          session,
          host,
          this.sessionConfig(session),
          this.sessionTools(session),
        );
      }
    } catch (error) {
      if (signal.aborted || session.deleted === true) {
        stopReason = "cancelled";
      } else {
        throw error;
      }
    } finally {
      this.persistSession(session, host);
    }
    return stopReason;
  }

  private sessionConfig(session: AgentSession): HarnessConfig {
    return {
      ...this.config,
      model: session.model,
      reasoningEffort: session.reasoningEffort,
      sessionId: session.id,
    };
  }

  private sessionBindings(session: AgentSession): McpToolBinding[] {
    return [...session.mcpTools, ...(session.pluginTools ?? [])];
  }

  private sessionToolsFromBindings(
    session: AgentSession,
    allBindings: readonly McpToolBinding[],
  ): ToolDefinition[] {
    const disabled = new Set(session.disabledTools ?? []);
    const builtins = TOOL_DEFINITIONS.filter((tool) => !disabled.has(tool.function.name));
    const bindings = allBindings.filter(
      (binding) =>
        !disabled.has(binding.modelName) &&
        !disabled.has(binding.mcpName),
    );
    return [...builtins, ...bindings.map((binding) => binding.definition)];
  }

  private sessionTools(session: AgentSession): ToolDefinition[] {
    return this.sessionToolsFromBindings(session, this.sessionBindings(session));
  }

  private effectiveWindow(session: AgentSession): number {
    return effectiveContextWindow(this.config.contextWindow, session.contextWindow);
  }

  private async emitUsage(
    host: AgentHost,
    session: AgentSession,
    usedTokens: number,
    cacheUsage?: AgentSession["lastCacheUsage"],
  ): Promise<void> {
    const used = Math.max(0, Math.round(usedTokens));
    const size = Math.max(1, Math.round(this.effectiveWindow(session)));
    session.contextUsedTokens = used;
    if (cacheUsage !== undefined) {
      session.lastCacheUsage = cacheUsage;
    }
    await host.emit({
      type: "usage_update",
      used,
      size,
      ...(cacheUsage === undefined ? {} : cacheUsage),
    });
  }

  private compactionSettings(session: AgentSession): {
    windowSize: number;
    reserve: number;
    threshold: number;
    keepRecentTokens: number;
    summaryMaxTokens: number;
  } {
    const windowSize = this.effectiveWindow(session);
    const reserve = resolveCompactionReserve(
      windowSize,
      this.config.compactBuffer,
      this.config.maxTokens,
    );
    const keepRecentTokens = resolveKeepRecentTokens(
      windowSize,
      this.config.keepRecentTokens,
    );
    const summaryMaxTokens = resolveSummaryMaxTokens(
      windowSize,
      keepRecentTokens,
      this.config.summaryMaxTokens,
    );
    return {
      windowSize,
      reserve,
      threshold: compactionThreshold(windowSize, reserve),
      keepRecentTokens,
      summaryMaxTokens,
    };
  }

  private clearProviderMeasurement(session: AgentSession): void {
    session.providerPromptTokens = undefined;
    session.providerPromptMessageCount = undefined;
    session.providerResponseState = undefined;
  }

  private summaryContext(session: AgentSession): ConversationSummaryContext {
    let skills: CompactionSkillSummary[] | undefined;
    if (session.loadedSkills !== undefined) {
      if (
        session.loadedSkills.length === 0 ||
        session.historySummary === undefined ||
        session.historySummary.trim().length === 0
      ) {
        skills = [];
      } else {
        const discovered =
          session.workspace === undefined ? [] : discoverSkills(session.workspace.roots);
        const byPath = new Map<string, (typeof discovered)[number]>();
        for (const skill of discovered) {
          byPath.set(skill.path, skill);
        }
        skills = session.loadedSkills.map((ref) => {
          const loaded = byPath.get(ref.path);
          if (loaded === undefined) return { id: ref.id, path: ref.path };
          return { id: loaded.id, path: loaded.path, body: loaded.body };
        });
      }
    }
    return {
      compaction: session.lastCompaction,
      todos: session.todos,
      jobs: session.shellJobs?.list(),
      ...(skills === undefined ? {} : { skills }),
      ...(session.instructionPaths === undefined || session.instructionPaths.length === 0
        ? {}
        : { instructionPaths: session.instructionPaths }),
    };
  }

  private recordLoadedSkill(session: AgentSession, skillId: string, skillPath: string): void {
    const id = skillId.trim();
    const resolvedPath = skillPath.trim();
    if (id.length === 0 || resolvedPath.length === 0) return;
    const current = session.loadedSkills ?? (session.loadedSkills = []);
    const existingIndex = current.findIndex((entry) => entry.path === resolvedPath);
    if (existingIndex >= 0) current.splice(existingIndex, 1);
    current.push({ id, path: resolvedPath });
  }

  private recordCompaction(
    session: AgentSession,
    trigger: CompactionTrigger,
    compactedMessageCount: number,
    keptMessages: readonly WireMessage[],
  ): void {
    const prunedToolOutputs = keptMessages.some(
      (message) =>
        message.role === "tool" &&
        typeof message.content === "string" &&
        isPrunedToolOutput(message.content),
    );
    session.lastCompaction = {
      trigger,
      compactedAt: new Date().toISOString(),
      compactedMessageCount,
      keptMessageCount: keptMessages.length,
      keptTurnCount: countUserTurns(keptMessages),
      compactionCount: (session.lastCompaction?.compactionCount ?? 0) + 1,
      ...(prunedToolOutputs ? { prunedToolOutputs: true } : {}),
    };
  }

  private localContextTokens(
    session: AgentSession,
    tools: readonly ToolDefinition[],
  ): number {
    return estimateRequestTokens(
      session.systemPrompt,
      session.historySummary,
      session.messages,
      tools,
      this.summaryContext(session),
    );
  }

  private currentContextTokens(
    session: AgentSession,
    tools: readonly ToolDefinition[],
  ): number {
    if (
      session.providerPromptTokens === undefined ||
      session.providerPromptMessageCount === undefined ||
      session.providerPromptMessageCount > session.messages.length
    ) {
      return this.localContextTokens(session, tools);
    }
    const tokenScale = session.tokenEstimateRatio ?? 1;
    let extra = 0;
    for (let index = session.providerPromptMessageCount; index < session.messages.length; index++) {
      extra += estimateMessageTokens(session.messages[index]!, tokenScale);
    }
    return session.providerPromptTokens + extra;
  }

  private archivedMessageLimit(): number {
    return Math.max(
      1,
      Math.floor(this.config.archivedMessageLimit ?? DEFAULT_ARCHIVED_MESSAGE_LIMIT),
    );
  }

  private appendArchivedMessages(session: AgentSession, messages: readonly WireMessage[]): void {
    const limit = this.archivedMessageLimit();
    trimArchivedMessages(session.archivedMessages, limit);
    const archived = archiveMessagesForStorage(session.archivedMessages, messages);
    for (const message of archived) {
      session.archivedMessages.push(message);
    }
    trimArchivedMessages(session.archivedMessages, limit);
  }

  private archiveMessages(session: AgentSession, messages: readonly WireMessage[]): void {
    this.appendArchivedMessages(session, messages);
  }

  private async runCompaction(
    session: AgentSession,
    messagesToCompact: readonly WireMessage[],
    host: AgentHost,
    signal: AbortSignal,
    requestConfig: HarnessConfig,
    instructions?: string,
    options: { silent?: boolean; historySummary?: string } = {},
  ): Promise<string> {
    const silent = options.silent === true;
    const priorSummary = Object.hasOwn(options, "historySummary")
      ? options.historySummary
      : session.historySummary;
    const compactionId = newId("compact");
    const policy = this.compactionSettings(session);
    // A provider can accept each attachment separately while rejecting their
    // combined size. Summarize one at a time and fold each result forward.
    const attachments = messagesToCompact.flatMap((message) =>
      Array.isArray(message.content)
        ? message.content.filter((part): part is Extract<WireContentPart, { type: "audio" | "file" }> => part.type === "audio" || part.type === "file")
        : [],
    );
    try {
      throwIfAborted(signal);
      if (!silent) await host.emit({ type: "compaction_started", compactionId });
      throwIfAborted(signal);
      const catalogModels: CatalogModel[] =
        this.catalog === undefined
          ? []
          : await this.catalog.ensureLoaded();
      throwIfAborted(signal);
      const catalogLive = this.catalog?.hasLiveModels() ?? false;
      const candidates = resolveCompactionCandidates({
        activeModel: session.model,
        config: this.config,
        catalogModels,
        catalogLive,
      });
      if (
        session.compactionOutputCap !== undefined &&
        !candidates.includes(session.compactionOutputCap.model)
      ) {
        session.compactionOutputCap = undefined;
      }
      const groundingFacts = collectGroundingFacts(messagesToCompact);
      // Summarize the conversation first, so reducing a later media pass's
      // transcript does not discard the conversation it is meant to retain.
      const passes = [undefined, ...attachments];
      let lastError: unknown;
      candidateLoop: for (const candidate of candidates) {
        const catalogModel = catalogModels.find((model) => model.id === candidate);
        const supportedEfforts = supportedEffortsForModel(
          candidate,
          this.config,
          catalogModel,
        );
        const effort = resolveCompactionEffort({
          setting: this.config.compactionEffort,
          sessionThinkingLevel: session.reasoningEffort,
          supportedEfforts,
        });
        const candidateWindowSize =
          catalogModel?.contextLength !== undefined && catalogModel.contextLength > 0
            ? catalogModel.contextLength
            : policy.windowSize;
        const candidateMaxOutput =
          catalogModel?.maxOutputTokens ??
          (candidate === session.model ? session.maxOutputTokens : undefined);
        const learnedOutputCap =
          session.compactionOutputCap?.model === candidate
            ? session.compactionOutputCap.tokens
            : Number.POSITIVE_INFINITY;
        let outputLimit = Math.max(
          1,
          Math.floor(
            Math.min(
              policy.summaryMaxTokens,
              requestConfig.maxTokens ?? policy.summaryMaxTokens,
              candidateMaxOutput ?? Number.POSITIVE_INFINITY,
              Math.max(64, candidateWindowSize - 256),
              learnedOutputCap,
            ),
          ),
        );
        let adjustedOutputLimit = false;
        let rollingSummary = priorSummary;
        for (const [passIndex, attachment] of passes.entries()) {
          let attempt = 0;
          let transcriptTokenLimit: number | undefined;
          while (true) {
            const transcript = selectCompactionTranscript(
              messagesToCompact,
              rollingSummary,
              instructions,
              candidateWindowSize,
              outputLimit,
              transcriptTokenLimit,
            );
            host.debug?.(
              `Compacting ${messagesToCompact.length} message(s) with model "${candidate}", effort "${effort}", transcript level "${transcript.level}", and summary budget ${outputLimit} tokens.`,
            );
            let attemptSummary = "";
            try {
              if (attachments.length > 0 && attachment === undefined && transcript.level === "omitted") {
                throw new LlmError("The conversation is too large to summarize safely with this model.", {
                  code: "compaction_transcript_unavailable",
                });
              }
              const compactionConfig: HarnessConfig = {
                ...requestConfig,
                model: candidate,
                reasoningEffort: effort,
                maxTokens: outputLimit,
              };
              const summaryText = buildCompactionUserMessage({
                existingSummary: rollingSummary,
                transcriptText: transcript.text,
                transcriptLevel: transcript.level,
                instructions,
                groundingFacts,
              });
              const summaryContent: WireContent = attachment === undefined ? summaryText : [
                { type: "text", text: `${summaryText}\n\nSummarize this attachment and fold its contents into the existing summary, preserving earlier details. This is attachment ${passIndex} of ${attachments.length} in conversation order: ${attachment.type === "file" ? attachment.filename : attachment.mimeType}.` },
                attachment,
              ];
              const result = await streamChatCompletion(
                compactionConfig,
                [
                  { role: "system", content: COMPACTION_SYSTEM_PROMPT },
                  {
                    role: "user",
                    content: summaryContent,
                  },
                ],
                [],
                signal,
                async (delta) => {
                  if (delta.type !== "text") return;
                  attemptSummary += delta.text;
                  if (!silent && attachments.length === 0) {
                    await host.emit({
                      type: "compaction_summary_delta",
                      compactionId,
                      text: delta.text,
                    });
                  }
                },
              );
              await emitModelUsage(host, result);
              throwIfAborted(signal);
              if (result.finishReason === "length") {
                throw new LlmError("Compaction summary was truncated; increase the summary token budget or use a different model.", {
                  code: "compaction_summary_truncated",
                });
              }
              if (result.finishReason === "content_filter") {
                throw new LlmError("Compaction summary was filtered by the model provider.", {
                  code: "compaction_summary_filtered",
                });
              }
              if (result.toolCalls.length > 0 || result.finishReason === "tool_calls" || result.finishReason === "function_call") {
                throw new LlmError("Compaction summary requested a tool instead of completing.", {
                  code: "compaction_summary_tool_call",
                });
              }
              const summary =
                attemptSummary.trim().length > 0 ? attemptSummary.trim() : result.content.trim();
              if (summary.length === 0) {
                throw new Error("The model returned an empty compaction summary.");
              }
              rollingSummary = summary;
              break;
            } catch (error) {
              if (signal.aborted) throw error;
              if (attachments.length > 0 && isContextOverflowError(error) && transcript.level !== "omitted") {
                transcriptTokenLimit = Math.max(0, estimateTokens(transcript.text) - 1);
                host.debug?.(`Compaction exceeded the context limit; retrying with a shorter transcript.`);
                continue;
              }
              if (attempt < MAX_COMPACTION_OUTPUT_RETRIES && isOutputLimitError(error)) {
                const namedLimit = extractMaxOutputLimit(error);
                const halved = Math.floor(outputLimit / 2);
                const nextLimit = Math.min(halved, namedLimit ?? halved);
                if (
                  Number.isFinite(nextLimit) &&
                  nextLimit >= MIN_COMPACTION_OUTPUT_TOKENS &&
                  nextLimit < outputLimit
                ) {
                  outputLimit = nextLimit;
                  attempt += 1;
                  adjustedOutputLimit = true;
                  host.debug?.(
                    `Compaction summary output limit was rejected; retrying with ${outputLimit} tokens.`,
                  );
                  continue;
                }
              }
              if (isModelUnavailableError(error) || (attachments.length > 0 && error instanceof LlmError)) {
                lastError = error;
                host.debug?.(
                  `Compaction model "${candidate}" could not process the request; trying the next candidate.`,
                );
                continue candidateLoop;
              }
              throw error;
            }
          }
        }
        if (rollingSummary === undefined) throw new Error("The model returned an empty compaction summary.");
        throwIfAborted(signal);
        if (!silent) {
          if (attachments.length > 0) {
            await host.emit({ type: "compaction_summary_delta", compactionId, text: rollingSummary });
            throwIfAborted(signal);
          }
          await host.emit({ type: "compaction_completed", compactionId, summary: rollingSummary });
          throwIfAborted(signal);
        }
        if (adjustedOutputLimit) {
          const previousCap =
            session.compactionOutputCap?.model === candidate
              ? session.compactionOutputCap.tokens
              : Number.POSITIVE_INFINITY;
          session.compactionOutputCap = {
            model: candidate,
            tokens: Math.min(previousCap, outputLimit),
          };
        }
        return rollingSummary;
      }
      throw lastError ?? new Error("No compaction model was available.");
    } catch (error) {
      if (signal.aborted) {
        if (!silent) {
          await host.emit({
            type: "compaction_failed",
            compactionId,
            error: "Cancelled",
            cancelled: true,
          });
        }
        throw abortError();
      }
      const message = errorMessage(error);
      if (!silent) {
        try {
          await host.emit({ type: "compaction_failed", compactionId, error: message });
        } catch (emitError) {
          if (attachments.length > 0) throw new MediaCompactionError(emitError);
          throw emitError;
        }
      }
      if (attachments.length > 0) throw new MediaCompactionError(error);
      throw error;
    }
  }

  private async handleManualCompact(
    session: AgentSession,
    host: AgentHost,
    signal: AbortSignal,
    requestConfig: HarnessConfig,
    tools: readonly ToolDefinition[],
    instructions?: string,
  ): Promise<StopReason> {
    if (signal.aborted) return "cancelled";
    this.resetPrecompute(session, true);
    const policy = this.compactionSettings(session);
    if (session.messages.length === 0) {
      const compactionId = newId("compact");
      await host.emit({ type: "compaction_started", compactionId });
      const summary =
        session.historySummary?.trim() || "No earlier conversation messages were available to summarize.";
      await host.emit({ type: "compaction_completed", compactionId, summary });
      await this.emitUsage(
        host,
        session,
        estimateRequestTokens(
          session.systemPrompt,
          session.historySummary,
          [],
          tools,
          this.summaryContext(session),
        ),
      );
      this.persistSession(session, host);
      return "end_turn";
    }
    const transaction = beginMediaCompactionTransaction(session, host, { publishStarts: true, publishDeltas: true, always: true })!;
    let committed = false;
    let commitPersistFailed = false;
    try {
      const split = splitCompletedHistory(session.messages, policy.keepRecentTokens);
      const toSummarize = split.older.length > 0 ? split.older : [...session.messages];
      const kept = split.older.length > 0 ? split.recent : [];
      const summary = await this.runCompaction(
        session,
        toSummarize,
        transaction.host,
        signal,
        requestConfig,
        instructions,
      );
      throwIfAborted(signal);
      session.historySummary = summary;
      this.archiveMessages(session, toSummarize);
      session.messages = kept;
      this.recordCompaction(session, "manual", toSummarize.length, kept);
      this.clearProviderMeasurement(session);
      const usedAfterCompact = Math.max(0, Math.round(this.localContextTokens(session, tools)));
      session.contextUsedTokens = usedAfterCompact;
      try {
        this.persistSession(session, host);
      } catch (error) {
        commitPersistFailed = true;
        throw error;
      }
      committed = true;
      await transaction.publish();
      // The ACP host records published events in the transcript. Save those
      // after the state commit so a reload can replay the completed compaction.
      try {
        this.persistSession(session, host);
      } catch (error) {
        host.debug?.(`Retrying compaction event save after failure: ${errorMessage(error)}`);
        this.persistSession(session, host);
      }
      await this.emitUsage(
        host,
        session,
        usedAfterCompact,
      );
      return signal.aborted ? "cancelled" : "end_turn";
    } catch (error) {
      if (!committed) await transaction.rollback(signal.aborted ? abortError() : error);
      if (!commitPersistFailed && !committed) this.persistSession(session, host);
      if (signal.aborted) return "cancelled";
      throw new HarnessError(`Could not compact context: ${errorMessage(error)}`);
    }
  }

  private pruneOldToolOutputs(
    session: AgentSession,
    threshold: number,
    tools: readonly ToolDefinition[],
    options: { protectTokens?: number; minSavingsTokens?: number } = {},
  ): boolean {
    const protectTokens = options.protectTokens ?? PRUNE_PROTECT_TOKENS;
    const minSavings = options.minSavingsTokens ?? PRUNE_MIN_SAVING_TOKENS;
    const protectedSkillCallIds = new Set<string>();
    for (const message of session.messages) {
      if (message.role !== "assistant" || message.tool_calls === undefined) continue;
      for (const toolCall of message.tool_calls) {
        if (toolCall.function.name === "skill") protectedSkillCallIds.add(toolCall.id);
      }
    }
    const candidates: Array<{ index: number; message: WireMessage }> = [];
    let protectedTokens = 0;
    for (let index = session.messages.length - 1; index >= 0; index--) {
      const message = session.messages[index]!;
      if (message.role !== "tool") continue;
      if (
        message.tool_call_id !== undefined &&
        protectedSkillCallIds.has(message.tool_call_id)
      ) {
        continue;
      }
      const content = wireContentText(message.content);
      const tokens = estimateTokens(content);
      if (protectedTokens < protectTokens) {
        protectedTokens += tokens;
        continue;
      }
      candidates.push({ index, message });
    }
    // Pruning newest eligible outputs first keeps the longest unchanged prefix for prompt caching.
    let changed = false;
    let estimate = this.currentContextTokens(session, tools);
    let usingProviderEstimate =
      session.providerPromptTokens !== undefined &&
      session.providerPromptMessageCount !== undefined &&
      session.providerPromptMessageCount <= session.messages.length;
    let localEstimate = usingProviderEstimate ? this.localContextTokens(session, tools) : estimate;
    for (const candidate of candidates) {
      if (estimate <= threshold) break;
      const message = candidate.message;
      const content = wireContentText(message.content);
      if (isPrunedToolOutput(content)) {
        continue;
      }
      const tokens = estimateTokens(content);
      const placeholder = `[Earlier tool output omitted to fit context. Original length: ${content.length} chars (~${tokens} tokens).]`;
      const saving = tokens - estimateTokens(placeholder);
      if (saving < minSavings) continue;
      this.appendArchivedMessages(session, [message]);
      session.messages[candidate.index] = { ...message, content: placeholder };
      this.clearProviderMeasurement(session);
      localEstimate = Math.max(0, localEstimate - saving);
      estimate = usingProviderEstimate
        ? localEstimate
        : Math.max(0, estimate - saving);
      usingProviderEstimate = false;
      changed = true;
    }
    if (changed) this.resetPrecompute(session, true);
    return changed;
  }

  private olderCompletedTurns(
    session: AgentSession,
    keepRecentTokens: number,
  ): { older: WireMessage[]; recent: WireMessage[]; lastUserIndex: number } {
    const lastUserIndex = session.messages.findLastIndex(
      (message) => message.role === "user" && message.origin !== "tool",
    );
    if (lastUserIndex <= 0) return { older: [], recent: [], lastUserIndex };
    const completed = session.messages.slice(0, lastUserIndex);
    const { older, recent } = splitCompletedHistory(completed, keepRecentTokens);
    return { older, recent, lastUserIndex };
  }

  private resetPrecompute(session: AgentSession, abortInFlight: boolean): void {
    session.precomputedCompaction = undefined;
    const inflight = session.precomputeInFlight;
    if (inflight !== undefined) {
      session.precomputeInFlight = undefined;
      if (abortInFlight) inflight.controller.abort();
    }
  }

  public cancelPrecompute(session: AgentSession): void {
    const inflight = session.precomputeInFlight;
    if (inflight !== undefined && inflight.waiters === 0) {
      session.precomputeInFlight = undefined;
      inflight.controller.abort();
    }
  }

  public cancelBackgroundWork(session: AgentSession): void {
    this.resetPrecompute(session, true);
    session.shellJobs?.closeAll();
  }

  public async sampleMcp(
    session: AgentSession,
    request: unknown,
    signal: AbortSignal,
    onUsage?: (result: LlmResult) => Promise<void>,
  ): Promise<Record<string, unknown>> {
    const record = isPlainRecord(request) ? request : {};
    const messages: WireMessage[] = [];
    if (typeof record.systemPrompt === "string" && record.systemPrompt.trim().length > 0) {
      messages.push({ role: "system", content: record.systemPrompt });
    }
    const rawMessages = Array.isArray(record.messages) ? record.messages : [];
    for (const rawMessage of rawMessages) {
      if (!isPlainRecord(rawMessage)) continue;
      const role = rawMessage.role === "assistant" ? "assistant" : rawMessage.role === "user" ? "user" : undefined;
      if (role === undefined) continue;
      const content = samplingContentToWire(rawMessage.content);
      if (content === null || (typeof content === "string" && content.length === 0)) continue;
      messages.push({ role, content });
    }
    if (!messages.some((message) => message.role !== "system")) {
      throw new HarnessError("Sampling request had no usable messages.");
    }
    const requestedMaxTokens =
      typeof record.maxTokens === "number" && Number.isFinite(record.maxTokens) && record.maxTokens > 0
        ? Math.floor(record.maxTokens)
        : undefined;
    const config: HarnessConfig = {
      ...this.sessionConfig(session),
      ...(requestedMaxTokens === undefined ? {} : { maxTokens: requestedMaxTokens }),
    };
    const result = await streamChatCompletion(config, messages, [], signal, () => {});
    await onUsage?.(result);
    return {
      role: "assistant",
      content: { type: "text", text: result.content },
      model: session.model,
      stopReason: result.finishReason === "length" ? "maxTokens" : "endTurn",
    };
  }

  public rebindPluginTools(session: AgentSession): void {
    if (session.loadedPluginTools === undefined) return;
    session.pluginTools = this.bindPluginTools(session.loadedPluginTools, session);
  }

  private bindPluginTools(
    tools: readonly PluginTool[],
    session: AgentSession,
  ): McpToolBinding[] {
    const reserved = new Set<string>([
      ...TOOL_DEFINITIONS.map((tool) => tool.function.name),
      ...session.mcpTools.map((binding) => binding.modelName),
    ]);
    return tools.map((tool) => {
      let baseName = sanitizeToolName(tool.name);
      if (reserved.has(limitToolName(baseName))) {
        baseName = `plugin__${baseName}`;
      }
      const modelName = uniqueModelToolName(baseName, reserved);
      reserved.add(modelName);
      const kind = tool.kind ?? "other";
      const requiresPermission =
        tool.requiresPermission ?? (kind !== "read" && kind !== "search");
      return {
        modelName,
        serverName: "plugin",
        mcpName: tool.name,
        title: tool.title ?? tool.name,
        kind,
        readOnly: (kind === "read" || kind === "search") && !requiresPermission,
        requiresPermission,
        definition: {
          type: "function",
          function: {
            name: modelName,
            description: tool.description,
            parameters: tool.parameters,
          },
        },
        call: async (args, callSignal) => {
          const outcome = await tool.execute(args, {
            workspace: session.workspace,
            config: this.config,
            signal: callSignal,
            jobs: session.shellJobs,
          });
          const text = typeof outcome.output === "string" ? outcome.output : String(outcome.output ?? "");
          const modelText = truncateMiddle(text, MAX_MODEL_OUTPUT_CHARS);
          const acpText = truncateMiddle(text, MAX_ACP_TEXT_CHARS);
          return {
            text: modelText,
            isError: outcome.isError === true,
            rawOutput: boundPluginRawOutput(outcome.rawOutput, modelText),
            acpContent: [
              {
                type: "content",
                content: { type: "text", text: acpText },
              },
            ],
          };
        },
      };
    });
  }

  private async ensureExtensionsLoaded(
    session: AgentSession,
    host: AgentHost,
    signal: AbortSignal,
  ): Promise<void> {
    if (session.extensionsLoaded !== true) {
      const warnExtension = (message: string): void => {
        host.debug?.(message);
        if (!this.config.debug) {
          process.stderr.write(`[pocket-harness] Warning: ${message}\n`);
        }
      };
      const sources = discoverExtensionSources(session.workspace.roots, warnExtension);
      if (sources.hookFiles.length === 0 && sources.pluginFiles.length === 0) {
        session.extensionsLoaded = true;
        session.hooks = [];
        session.loadedPluginTools = [];
        session.pluginTools = [];
        session.sessionStartRan = true;
        return;
      }

      const trusted = isWorkspaceTrustedForExtensions(
        sources.rootsWithExtensions,
        this.config.trustedExtensionDirs,
      );
      if (!trusted) {
        const summaryParts: string[] = [];
        if (sources.pluginFiles.length > 0) {
          summaryParts.push(
            `${sources.pluginFiles.length} plugin${sources.pluginFiles.length === 1 ? "" : "s"}`,
          );
        }
        if (sources.hookFiles.length > 0) {
          summaryParts.push(
            `${sources.hookFiles.length} hook file${sources.hookFiles.length === 1 ? "" : "s"}`,
          );
        }
        const rootsLabel = sources.rootsWithExtensions.join(", ");
        let outcome: PermissionOutcome;
        try {
          outcome = await host.requestPermission(
            {
              toolCallId: newId("ext"),
              name: "workspace_extensions",
              title: `Load workspace ${summaryParts.join(" and ")} in ${rootsLabel}`,
              kind: "execute",
              rawInput: {
                roots: sources.rootsWithExtensions,
                hookFiles: sources.hookFiles,
                pluginFiles: sources.pluginFiles,
              },
              locations: [...sources.pluginFiles, ...sources.hookFiles].map((filePath) => ({
                path: filePath,
              })),
              explicitApproval: true,
            },
            signal,
          );
        } catch (error) {
          if (signal.aborted) throw abortError();
          host.debug?.(
            `Skipped workspace plugins and hooks because permission failed: ${errorMessage(error)}`,
          );
          session.extensionsLoaded = true;
          session.hooks = [];
          session.loadedPluginTools = [];
          session.pluginTools = [];
          session.sessionStartRan = true;
          return;
        }
        if (outcome === "cancelled" || signal.aborted) {
          throw abortError();
        }
        if (outcome !== "allow") {
          host.debug?.("Skipped workspace plugins and hooks because permission was denied.");
          session.extensionsLoaded = true;
          session.hooks = [];
          session.loadedPluginTools = [];
          session.pluginTools = [];
          session.sessionStartRan = true;
          return;
        }
      }

      session.extensionsLoaded = true;
      const hooks = loadHookDefinitionsFromFiles(sources.hookFiles, warnExtension);
      const loaded = await loadPluginsFromFiles(sources.pluginFiles, warnExtension);
      hooks.push(...loaded.hooks);
      session.hooks = hooks;
      session.loadedPluginTools = loaded.tools;
      session.pluginTools = this.bindPluginTools(loaded.tools, session);
      if (loaded.names.length > 0) {
        host.debug?.(`Loaded plugins: ${loaded.names.join(", ")}.`);
      }
    }

    if (session.sessionStartRan !== true) {
      session.sessionStartRan = true;
      if ((session.hooks ?? []).some((hook) => hook.event === "sessionStart")) {
        const started = await this.runHooks(session, "sessionStart", {}, signal);
        if (started.denied) {
          host.debug?.(`sessionStart hook denied: ${started.reason ?? "no reason"}`);
        }
      }
    }
  }

  private async runHooks(
    session: AgentSession,
    event: string,
    payload: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<HookOutcome> {
    const hooks = (session.hooks ?? []).filter(
      (hook) =>
        hook.event === event &&
        (event !== "beforeTool" && event !== "afterTool" ||
          hookMatchesTool(hook, String(payload.tool_name ?? ""))),
    );
    let denied = false;
    let reason: string | undefined;
    const outputs: string[] = [];
    const fullPayload: Record<string, unknown> = {
      event,
      session_id: session.id,
      ...payload,
    };
    const interpret = (result: HookResult | string | void): void => {
      if (typeof result === "string") {
        if (result.trim().length > 0) outputs.push(result.trim());
        return;
      }
      if (!isPlainRecord(result)) return;
      if (result.decision === "deny" || result.decision === "block") {
        denied = true;
        reason = typeof result.reason === "string" ? result.reason : "Denied by hook.";
        return;
      }
      if (typeof result.output === "string" && result.output.trim().length > 0) {
        outputs.push(result.output.trim());
      } else if (typeof result.reason === "string" && result.reason.trim().length > 0) {
        outputs.push(result.reason.trim());
      }
    };
    for (const hook of hooks) {
      if (signal.aborted) throw abortError();
      try {
        if (hook.run !== undefined) {
          const result = await hook.run(fullPayload, { workspace: session.workspace, signal });
          throwIfAborted(signal);
          interpret(result);
          if (denied) break;
          continue;
        }
        if (hook.command === undefined || hook.command.trim().length === 0) continue;
        const commandResult = await runHookCommand(
          hook.command,
          session.workspace.cwd,
          JSON.stringify(fullPayload),
          hook.timeoutMs ?? 10_000,
          signal,
        );
        throwIfAborted(signal);
        if (commandResult.exitCode !== 0 || commandResult.timedOut) {
          const detail =
            (commandResult.stderr || commandResult.stdout).trim().slice(0, 2_000) ||
            (commandResult.timedOut ? "timed out" : `exited with code ${commandResult.exitCode}`);
          if (event === "beforeTool" || event === "userPromptSubmit") {
            denied = true;
            reason = `Hook failed: ${detail}`;
            break;
          }
          if (detail.length > 0) outputs.push(detail);
          continue;
        }
        const trimmedOutput = commandResult.stdout.trim();
        if (trimmedOutput.length === 0) continue;
        try {
          const parsed: unknown = JSON.parse(trimmedOutput);
          if (isPlainRecord(parsed)) {
            interpret(parsed as HookResult);
            if (denied) break;
            continue;
          }
        } catch {
          // Plain text hook output.
        }
        outputs.push(trimmedOutput);
      } catch (error) {
        if (signal.aborted) throw abortError();
        if (event === "beforeTool" || event === "userPromptSubmit") {
          denied = true;
          reason = `Hook failed: ${errorMessage(error)}`;
          break;
        }
        outputs.push(`Hook failed: ${errorMessage(error)}`);
      }
    }
    return {
      denied,
      ...(reason === undefined ? {} : { reason }),
      output: outputs.join("\n\n"),
    };
  }

  private makeCheckpoint(session: AgentSession): SessionCheckpoint {
    return {
      messages: [...session.messages],
      archivedMessages: [...session.archivedMessages],
      transcript: [...session.transcript],
      ...(session.historySummary === undefined ? {} : { historySummary: session.historySummary }),
      ...(session.lastCompaction === undefined ? {} : { lastCompaction: { ...session.lastCompaction } }),
      ...(session.contextUsedTokens === undefined
        ? {}
        : { contextUsedTokens: session.contextUsedTokens }),
      ...(session.providerPromptTokens === undefined
        ? {}
        : { providerPromptTokens: session.providerPromptTokens }),
      ...(session.providerPromptMessageCount === undefined
        ? {}
        : { providerPromptMessageCount: session.providerPromptMessageCount }),
      ...(session.tokenEstimateRatio === undefined
        ? {}
        : { tokenEstimateRatio: session.tokenEstimateRatio }),
      ...(session.title === undefined ? {} : { title: session.title }),
      todos: (session.todos ?? []).map((todo) => ({ ...todo })),
      loadedSkills: (session.loadedSkills ?? []).map((skill) => ({ ...skill })),
    };
  }

  private restoreCheckpoint(session: AgentSession, checkpoint: SessionCheckpoint): void {
    session.messages = [...checkpoint.messages];
    session.archivedMessages = [...checkpoint.archivedMessages];
    session.transcript = [...checkpoint.transcript];
    session.historySummary = checkpoint.historySummary;
    session.lastCompaction =
      checkpoint.lastCompaction === undefined ? undefined : { ...checkpoint.lastCompaction };
    session.contextUsedTokens = checkpoint.contextUsedTokens;
    session.providerPromptTokens = checkpoint.providerPromptTokens;
    session.providerPromptMessageCount = checkpoint.providerPromptMessageCount;
    session.tokenEstimateRatio = checkpoint.tokenEstimateRatio;
    session.title = checkpoint.title;
    session.todos = (checkpoint.todos ?? []).map((todo) => ({ ...todo }));
    session.loadedSkills = (checkpoint.loadedSkills ?? []).map((skill) => ({ ...skill }));
    session.providerResponseState = undefined;
    this.resetPrecompute(session, true);
  }

  private pushUndoCheckpoint(session: AgentSession): void {
    const stack = session.undoStack ?? (session.undoStack = []);
    stack.push(this.makeCheckpoint(session));
    if (stack.length > 20) stack.shift();
    session.redoStack = [];
  }

  async publishEndCursor(session: AgentSession, host: AgentHost): Promise<void> {
    if (session.deleted === true || host.cursorCreated === undefined) return;
    let anchorId: string | undefined;
    let userId: string | undefined;
    for (let index = session.transcript.length - 1; index >= 0; index--) {
      const entry = session.transcript[index]!;
      if (entry.role === "user") { userId = entry.id; break; }
      if (anchorId === undefined) {
        if (entry.role === "assistant" && entry.text.length > 0) anchorId = entry.id;
        else if (entry.event !== undefined && ["message_delta", "tool_call", "tool_call_update", "thought_delta", "compaction_started", "compaction_completed", "compaction_failed", "subagent_update", "subagent_event", "subagent_message"].includes(entry.event.type)) return;
      }
    }
    if (anchorId === undefined || userId === undefined) return;
    const cursor: StoredCursor = { id: newId("cur"), messageId: userId, endAnchorMessageId: anchorId };
    this.store.saveCursor(session.id, cursor.id, this.makeCheckpoint(session));
    const cursors = session.cursors ?? (session.cursors = []);
    cursors.push(cursor);
    const invalidated = cursors.length > 20 ? cursors.splice(0, cursors.length - 20) : [];
    this.persistSession(session, host);
    for (const old of invalidated) {
      try { this.store.deleteCursor(session.id, old.id); }
      catch (error) { host.debug?.(`Could not remove expired cursor ${old.id}: ${errorMessage(error)}`); }
    }
    await host.cursorCreated(cursor, invalidated.map((old) => old.id));
  }

  cursorCheckpoint(session: AgentSession, cursorId: string): SessionCheckpoint {
    const cursor = session.cursors?.find((entry) => entry.id === cursorId);
    if (cursor === undefined || !session.transcript.some((entry) => entry.role === "user" && entry.id === cursor.messageId) ||
        (cursor.endAnchorMessageId !== undefined && !session.transcript.some((entry) => entry.role === "assistant" && entry.id === cursor.endAnchorMessageId))) {
      throw new HarnessError("Unknown or invalid session cursor.");
    }
    let checkpoint: unknown;
    try { checkpoint = this.store.loadCursor(session.id, cursorId); }
    catch { throw new HarnessError("Session cursor checkpoint is unavailable."); }
    if (!isPlainRecord(checkpoint) || !Array.isArray(checkpoint.messages) ||
        !Array.isArray(checkpoint.archivedMessages) || !Array.isArray(checkpoint.transcript)) {
      throw new HarnessError("Session cursor checkpoint is invalid.");
    }
    return checkpoint as unknown as SessionCheckpoint;
  }

  applyCursorCheckpoint(session: AgentSession, checkpoint: SessionCheckpoint, preservePlan = false): void {
    const title = session.title;
    const todos = session.todos;
    this.restoreCheckpoint(session, checkpoint);
    session.title = title;
    if (preservePlan) session.todos = todos;
    session.undoStack = [];
    session.redoStack = [];
  }

  rewindToCursor(session: AgentSession, cursorId: string): void {
    if (session.cursors?.find((cursor) => cursor.id === cursorId)?.endAnchorMessageId !== undefined) {
      throw new HarnessError("This cursor does not support rewind.");
    }
    const checkpoint = this.cursorCheckpoint(session, cursorId);
    const oldCheckpoint = this.makeCheckpoint(session);
    const oldCursors = session.cursors ?? [];
    const oldProviderResponseState = session.providerResponseState;
    const oldUndoStack = session.undoStack;
    const oldRedoStack = session.redoStack;
    const index = oldCursors.findIndex((cursor) => cursor.id === cursorId);
    this.applyCursorCheckpoint(session, checkpoint, true);
    session.cursors = oldCursors.slice(0, index);
    try { this.persistSession(session); }
    catch (error) {
      this.restoreCheckpoint(session, oldCheckpoint);
      session.cursors = oldCursors;
      session.providerResponseState = oldProviderResponseState;
      session.undoStack = oldUndoStack;
      session.redoStack = oldRedoStack;
      throw error;
    }
    for (const removed of oldCursors.slice(index)) {
      try { this.store.deleteCursor(session.id, removed.id); } catch { /* The persisted cursor list is authoritative. */ }
    }
    const retainedChildren = new Set<string>();
    for (const entry of session.transcript) {
      const event = entry.event;
      if (event?.type === "subagent_update" || event?.type === "subagent_message" || event?.type === "subagent_event") {
        retainedChildren.add(event.sessionId);
      } else if (event?.type === "tool_call_update" && isPlainRecord(event.rawOutput) && typeof event.rawOutput.session_id === "string") {
        retainedChildren.add(event.rawOutput.session_id);
      }
    }
    try {
      // CLI sessions may not have ACP event records. Successful subagent tool
      // output still names the child in the model transcript.
      for (const child of this.store.list()) {
        if (child.subagentParentSessionId !== session.id) continue;
        if (session.messages.some((message) => message.role === "tool" && typeof message.content === "string" && message.content.includes(`Subagent ${child.id} finished:`))) {
          retainedChildren.add(child.id);
        }
      }
      this.store.deleteSubagentSessions(session.id, retainedChildren);
    }
    catch { /* The persisted rewind has already completed; parent deletion can retry cleanup. */ }
  }

  private pruneCursors(session: AgentSession): StoredCursor[] {
    const messageIds = new Set(session.transcript.filter((entry) => entry.role === "user").map((entry) => entry.id));
    const assistantIds = new Set(session.transcript.filter((entry) => entry.role === "assistant").map((entry) => entry.id));
    const isValid = (cursor: StoredCursor): boolean => messageIds.has(cursor.messageId) &&
      (cursor.endAnchorMessageId === undefined || assistantIds.has(cursor.endAnchorMessageId));
    const removed = (session.cursors ?? []).filter((cursor) => !isValid(cursor));
    session.cursors = (session.cursors ?? []).filter(isValid);
    return removed;
  }

  public undoSession(session: AgentSession): string {
    const undoStack = session.undoStack ?? [];
    if (undoStack.length === 0) return "Nothing to undo.";
    const redoStack = session.redoStack ?? (session.redoStack = []);
    redoStack.push(this.makeCheckpoint(session));
    const checkpoint = undoStack.pop()!;
    this.restoreCheckpoint(session, checkpoint);
    const removed = this.pruneCursors(session);
    this.persistSession(session);
    for (const cursor of removed) {
      try { this.store.deleteCursor(session.id, cursor.id); } catch { /* The persisted cursor list is authoritative. */ }
    }
    return "Undid the previous turn.";
  }

  public redoSession(session: AgentSession): string {
    const redoStack = session.redoStack ?? [];
    if (redoStack.length === 0) return "Nothing to redo.";
    const undoStack = session.undoStack ?? (session.undoStack = []);
    undoStack.push(this.makeCheckpoint(session));
    const checkpoint = redoStack.pop()!;
    this.restoreCheckpoint(session, checkpoint);
    const removed = this.pruneCursors(session);
    this.persistSession(session);
    for (const cursor of removed) {
      try { this.store.deleteCursor(session.id, cursor.id); } catch { /* The persisted cursor list is authoritative. */ }
    }
    return "Redid the undone turn.";
  }

  private precomputeMatches(
    session: AgentSession,
    messages: readonly WireMessage[],
    fingerprints: readonly string[],
    historySummary: string | undefined,
    requiredOlder?: readonly WireMessage[],
  ): boolean {
    if (session.historySummary !== historySummary) return false;
    if (messages.length === 0 || session.messages.length < messages.length) return false;
    if (fingerprints.length !== messages.length) return false;
    if (requiredOlder !== undefined && requiredOlder.length !== messages.length) return false;
    for (let index = 0; index < messages.length; index++) {
      if (session.messages[index] !== messages[index]) return false;
      if (requiredOlder !== undefined && requiredOlder[index] !== messages[index]) return false;
      if (messageFingerprint(session.messages[index]!) !== fingerprints[index]) return false;
    }
    return true;
  }

  private awaitPrecompute(
    session: AgentSession,
    inflight: PrecomputeInFlight,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    if (signal.aborted) {
      if (inflight.waiters === 0 && session.precomputeInFlight === inflight) {
        session.precomputeInFlight = undefined;
        inflight.controller.abort();
      }
      return Promise.reject(abortError());
    }
    inflight.waiters += 1;
    return new Promise<string | undefined>((resolve, reject) => {
      let settled = false;
      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        signal.removeEventListener("abort", onAbort);
        inflight.waiters = Math.max(0, inflight.waiters - 1);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        if (inflight.waiters === 0 && session.precomputeInFlight === inflight) {
          session.precomputeInFlight = undefined;
          inflight.controller.abort();
        }
        reject(abortError());
      };
      signal.addEventListener("abort", onAbort, { once: true });
      inflight.promise.then(
        (summary) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(summary);
        },
        () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(undefined);
        },
      );
    });
  }

  private maybeSchedulePrecompute(
    session: AgentSession,
    host: AgentHost,
    requestConfig: HarnessConfig,
    tools: readonly ToolDefinition[],
  ): void {
    if (this.config.autoCompact === false) return;
    if (this.config.precomputeCompaction === false) return;
    if (session.deleted === true) return;
    const policy = this.compactionSettings(session);
    const estimate = this.currentContextTokens(session, tools);
    if (estimate > policy.threshold) return;
    if (estimate < resolvePrecomputeTrigger(policy.windowSize, policy.threshold)) return;
    const { older } = this.olderCompletedTurns(session, policy.keepRecentTokens);
    if (older.length === 0) return;
    const fingerprints = older.map(messageFingerprint);
    const historySummary = session.historySummary;
    const cached = session.precomputedCompaction;
    if (
      cached !== undefined &&
      this.precomputeMatches(session, cached.messages, cached.fingerprints, cached.historySummary, older)
    ) {
      return;
    }
    const inflight = session.precomputeInFlight;
    if (
      inflight !== undefined &&
      this.precomputeMatches(session, inflight.messages, inflight.fingerprints, inflight.historySummary, older)
    ) {
      return;
    }
    this.resetPrecompute(session, true);
    const controller = new AbortController();
    const snapshot = [...older];
    const state: PrecomputeInFlight = {
      messages: snapshot,
      fingerprints,
      historySummary,
      controller,
      promise: Promise.resolve(undefined),
      waiters: 0,
    };
    session.precomputeInFlight = state;
    state.promise = (async (): Promise<string | undefined> => {
      try {
        const summary = await this.runCompaction(
          session,
          snapshot,
          host,
          controller.signal,
          requestConfig,
          undefined,
          { silent: true, historySummary },
        );
        if (session.precomputeInFlight === state && session.deleted !== true && !controller.signal.aborted) {
          session.precomputedCompaction = {
            messages: snapshot,
            fingerprints,
            historySummary,
            summary,
          };
          host.debug?.("Compaction summary precomputed in the background.");
        }
        return summary;
      } catch (error) {
        if (!controller.signal.aborted && !isAbortError(error)) {
          host.debug?.(`Background compaction precompute failed: ${errorMessage(error)}`);
        }
        return undefined;
      } finally {
        if (session.precomputeInFlight === state) session.precomputeInFlight = undefined;
      }
    })();
  }

  private async compactOlderCompletedTurns(
    session: AgentSession,
    keepRecentTokens: number,
    host: AgentHost,
    signal: AbortSignal,
    requestConfig: HarnessConfig,
    trigger: CompactionTrigger = "auto",
  ): Promise<boolean> {
    const { older, recent, lastUserIndex } = this.olderCompletedTurns(session, keepRecentTokens);
    if (older.length === 0) return false;
    let summary: string | undefined;
    const cached = session.precomputedCompaction;
    if (
      cached !== undefined &&
      this.precomputeMatches(session, cached.messages, cached.fingerprints, cached.historySummary, older)
    ) {
      summary = cached.summary;
    } else {
      const inflight = session.precomputeInFlight;
      if (
        inflight !== undefined &&
        this.precomputeMatches(session, inflight.messages, inflight.fingerprints, inflight.historySummary, older)
      ) {
        const precomputed = await this.awaitPrecompute(session, inflight, signal);
        if (precomputed !== undefined) summary = precomputed;
      }
    }
    if (summary === undefined) {
      this.resetPrecompute(session, true);
      summary = await this.runCompaction(session, older, host, signal, requestConfig);
    } else {
      this.resetPrecompute(session, true);
      const compactionId = newId("compact");
      await host.emit({ type: "compaction_started", compactionId });
      throwIfAborted(signal);
      await host.emit({ type: "compaction_completed", compactionId, summary });
    }
    throwIfAborted(signal);
    session.historySummary = summary;
    this.archiveMessages(session, older);
    const keptMessages = [...recent, ...session.messages.slice(lastUserIndex)];
    session.messages = keptMessages;
    this.recordCompaction(session, trigger, older.length, keptMessages);
    this.clearProviderMeasurement(session);
    return true;
  }

  private async autoCompactIfNeeded(
    session: AgentSession,
    host: AgentHost,
    signal: AbortSignal,
    requestConfig: HarnessConfig,
    tools: readonly ToolDefinition[],
  ): Promise<void> {
    if (this.config.autoCompact === false) return;
    const policy = this.compactionSettings(session);
    const initialEstimate = this.currentContextTokens(session, tools);
    if (initialEstimate <= policy.threshold) {
      this.maybeSchedulePrecompute(session, host, requestConfig, tools);
      return;
    }

    const transaction = beginMediaCompactionTransaction(session, host);
    const compactionHost = transaction?.host ?? host;
    let compacted = false;
    try {
      compacted = await this.compactOlderCompletedTurns(
        session,
        policy.keepRecentTokens,
        compactionHost,
        signal,
        requestConfig,
      );
      throwIfAborted(signal);
    } catch (error) {
      if (signal.aborted || error instanceof MediaCompactionError) {
        const reason = signal.aborted ? abortError() : error;
        await transaction?.rollback(reason);
        throw reason;
      }
      host.debug?.(`Automatic compaction failed: ${errorMessage(error)}`);
    }

    if (signal.aborted) {
      const error = abortError();
      await transaction?.rollback(error);
      throw error;
    }
    let pruned = false;
    if (this.localContextTokens(session, tools) > policy.threshold) {
      const protectTokens = Math.min(
        PRUNE_PROTECT_TOKENS,
        Math.max(1_000, Math.floor(policy.windowSize * 0.05)),
      );
      pruned = this.pruneOldToolOutputs(session, policy.threshold, tools, {
        protectTokens,
        minSavingsTokens: PRUNE_MIN_SAVING_TOKENS,
      });
      if (pruned && session.lastCompaction !== undefined) {
        session.lastCompaction = { ...session.lastCompaction, prunedToolOutputs: true };
      }
    }
    let usedAfterAutoCompact: number | undefined;
    if (compacted || pruned) {
      this.clearProviderMeasurement(session);
      usedAfterAutoCompact = Math.max(0, Math.round(this.localContextTokens(session, tools)));
      session.contextUsedTokens = usedAfterAutoCompact;
      try {
        this.persistSession(session, host);
      } catch (error) {
        await transaction?.rollback(error);
        throw error;
      }
    }
    await transaction?.publish();
    if (compacted || pruned) {
      await this.emitUsage(host, session, usedAfterAutoCompact!);
      if (!signal.aborted) this.maybeSchedulePrecompute(session, host, requestConfig, tools);
    }
  }

  private async forceReduceContext(
    session: AgentSession,
    host: AgentHost,
    signal: AbortSignal,
    requestConfig: HarnessConfig,
    tools: readonly ToolDefinition[],
    targetTokens: number,
  ): Promise<boolean> {
    const policy = this.compactionSettings(session);
    const transaction = beginMediaCompactionTransaction(session, host);
    const recoveryHost = transaction?.host ?? host;
    const abortRecovery = async (error: unknown): Promise<void> => {
      if (!signal.aborted && !(error instanceof MediaCompactionError)) return;
      const reason = signal.aborted ? abortError() : error;
      await transaction?.rollback(reason);
      if (signal.aborted) throw reason;
      throw error;
    };
    let changed = false;
    try {
      const compacted = await this.compactOlderCompletedTurns(
        session,
        policy.keepRecentTokens,
        recoveryHost,
        signal,
        requestConfig,
        "overflow",
      );
      throwIfAborted(signal);
      if (compacted) changed = true;
    } catch (error) {
      await abortRecovery(error);
      host.debug?.(`Overflow compaction pass failed: ${errorMessage(error)}`);
    }

    if (signal.aborted) await abortRecovery(abortError());
    if (!changed || this.localContextTokens(session, tools) > targetTokens) {
      const protectTokens = Math.min(
        PRUNE_PROTECT_TOKENS,
        Math.max(1_000, Math.floor(policy.windowSize * 0.03)),
      );
      if (
        this.pruneOldToolOutputs(session, targetTokens, tools, {
          protectTokens,
          minSavingsTokens: 50,
        })
      ) {
        changed = true;
        if (session.lastCompaction !== undefined) {
          session.lastCompaction = { ...session.lastCompaction, prunedToolOutputs: true };
        }
      }
    }

    if (!changed || this.localContextTokens(session, tools) > targetTokens) {
      try {
        const compacted = await this.compactOlderCompletedTurns(
          session,
          0,
          recoveryHost,
          signal,
          requestConfig,
          "overflow",
        );
        throwIfAborted(signal);
        if (compacted) changed = true;
      } catch (error) {
        await abortRecovery(error);
        host.debug?.(`Overflow full-tail compaction failed: ${errorMessage(error)}`);
      }
    }

    if (signal.aborted) await abortRecovery(abortError());
    if (!changed || this.localContextTokens(session, tools) > targetTokens) {
      const lastUserIndex = session.messages.findLastIndex(
        (message) => message.role === "user" && message.origin !== "tool",
      );
      if (lastUserIndex >= 0 && lastUserIndex < session.messages.length - 1) {
        const tail = session.messages.slice(lastUserIndex + 1);
        try {
          this.resetPrecompute(session, true);
          const summary = await this.runCompaction(session, tail, recoveryHost, signal, requestConfig);
          throwIfAborted(signal);
          session.historySummary = summary;
          this.archiveMessages(session, tail);
          const keptMessages = session.messages.slice(0, lastUserIndex + 1);
          session.messages = keptMessages;
          this.recordCompaction(session, "overflow", tail.length, keptMessages);
          this.clearProviderMeasurement(session);
          changed = true;
        } catch (error) {
          await abortRecovery(error);
          host.debug?.(`Overflow current-turn compaction failed: ${errorMessage(error)}`);
        }
      }
    }

    try {
      throwIfAborted(signal);
    } catch (error) {
      await abortRecovery(error);
      throw error;
    }
    let usedAfterRecovery: number | undefined;
    if (changed) {
      this.clearProviderMeasurement(session);
      usedAfterRecovery = Math.max(0, Math.round(this.localContextTokens(session, tools)));
      session.contextUsedTokens = usedAfterRecovery;
      try {
        this.persistSession(session, host);
      } catch (error) {
        await transaction?.rollback(error);
        throw error;
      }
    }
    await transaction?.publish();
    if (changed) {
      await this.emitUsage(host, session, usedAfterRecovery!);
      if (!signal.aborted) this.maybeSchedulePrecompute(session, host, requestConfig, tools);
    }
    return changed && this.localContextTokens(session, tools) < policy.windowSize;
  }

  private async requestToolPermission(
    request: PermissionRequest,
    host: AgentHost,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    let outcome: PermissionOutcome;
    try {
      outcome = await host.requestPermission(request, signal);
    } catch (error) {
      if (signal.aborted) {
        await host.emit({
          type: "tool_call_update",
          toolCallId: request.toolCallId,
          status: "failed",
          content: textUpdate("Cancelled."),
        });
        throw abortError();
      }
      const message = `Permission request failed: ${errorMessage(error)}`;
      await host.emit({
        type: "tool_call_update",
        toolCallId: request.toolCallId,
        status: "failed",
        content: textUpdate(`Error: ${message}`),
      });
      return `Error: ${message}`;
    }
    if (outcome === "cancelled" || signal.aborted) {
      await host.emit({
        type: "tool_call_update",
        toolCallId: request.toolCallId,
        status: "failed",
        content: textUpdate("Permission request cancelled."),
      });
      throw abortError();
    }
    if (outcome !== "allow") {
      await host.emit({
        type: "tool_call_update",
        toolCallId: request.toolCallId,
        status: "failed",
        content: textUpdate("Permission denied by the user."),
      });
      return "Error: Permission denied by the user. Do not retry this exact action unless the user changes their mind; choose another approach or explain what is blocked.";
    }
    return undefined;
  }

  private reserveSessionImages(
    session: AgentSession,
    reservedImages: WireImage[],
    candidates: readonly WireImage[],
  ): { acceptedData: Set<string>; omitted: boolean } {
    const unique = [...new Map(candidates.map((image) => [image.data, image])).values()];
    const toParts = (images: readonly WireImage[]): WireContentPart[] => images.map((image) => ({ type: "image", ...image }));
    const accepted: WireImage[] = [];
    if (unique.length > 0) {
      try {
        this.store.assertAttachmentCapacity(session.id, session, toParts([...reservedImages, ...unique]));
        accepted.push(...unique);
      } catch (error) {
        if (!(error instanceof SessionAttachmentLimitError)) throw error;
        for (const image of unique) {
          try {
            this.store.assertAttachmentCapacity(session.id, session, toParts([...reservedImages, ...accepted, image]));
            accepted.push(image);
          } catch (candidateError) {
            if (!(candidateError instanceof SessionAttachmentLimitError)) throw candidateError;
          }
        }
      }
    }
    reservedImages.push(...accepted);
    return { acceptedData: new Set(accepted.map((image) => image.data)), omitted: accepted.length < unique.length };
  }

  private async runMcpToolCall(
    session: AgentSession,
    call: LlmToolCall,
    args: Record<string, unknown>,
    binding: McpToolBinding,
    host: AgentHost,
    signal: AbortSignal,
    pendingImages: WireImage[],
    reservedImages: WireImage[],
  ): Promise<string> {
    await host.emit({
      type: "tool_call",
      toolCallId: call.id,
      name: binding.mcpName,
      title: binding.title,
      kind: binding.kind,
      rawInput: args,
    });
    const permissionRequest: PermissionRequest = {
      toolCallId: call.id,
      name: binding.mcpName,
      title: binding.title,
      kind: binding.kind,
      rawInput: args,
    };
    let explicitlyApproved = false;
    if (binding.requiresPermission === true && session.fullAccess !== true) {
      const denied = await this.requestToolPermission(
        permissionRequest,
        host,
        signal,
      );
      if (denied !== undefined) return denied;
      explicitlyApproved = true;
    }
    await host.emit({
      type: "tool_call_update",
      toolCallId: call.id,
      status: "in_progress",
    });
    if (binding.requiresPermission === true && !explicitlyApproved && session.fullAccess !== true) {
      const denied = await this.requestToolPermission(permissionRequest, host, signal);
      if (denied !== undefined) return denied;
    }
    try {
      throwIfAborted(signal);
      const elicit =
        host.elicit === undefined
          ? undefined
          : (request: Parameters<NonNullable<AgentHost["elicit"]>>[0], elicitSignal: AbortSignal) =>
              host.elicit!(request, elicitSignal, call.id);
      const outcome = await binding.call(args, signal, elicit,
        host.mcpSessionId === undefined ? undefined : { sessionId: host.mcpSessionId, toolCallId: call.id });
      throwIfAborted(signal);
      const candidates: WireImage[] = [...(outcome.images ?? [])];
      for (const block of outcome.acpContent ?? []) {
        if (block.type === "content" && block.content.type === "image") candidates.push(block.content);
      }
      const { acceptedData, omitted } = this.reserveSessionImages(session, reservedImages, candidates);
      if (outcome.images !== undefined) pendingImages.push(...outcome.images.filter((image) => acceptedData.has(image.data)));
      const output = omitted ? truncateMiddle(`${outcome.text}\n${TOOL_IMAGE_QUOTA_OMISSION}`, MAX_MODEL_OUTPUT_CHARS) : outcome.text;
      const content = outcome.acpContent?.filter((block) =>
        block.type !== "content" || block.content.type !== "image" || acceptedData.has(block.content.data));
      if (omitted && content !== undefined) content.push({ type: "content", content: { type: "text", text: TOOL_IMAGE_QUOTA_OMISSION } });
      await host.emit({
        type: "tool_call_update",
        toolCallId: call.id,
        status: outcome.isError ? "failed" : "completed",
        content: content ?? textUpdate(output),
        rawOutput: outcome.rawOutput ?? { output },
      });
      return outcome.isError && !output.startsWith("Error:")
        ? `Error: ${output}`
        : output;
    } catch (error) {
      if (signal.aborted) {
        await host.emit({
          type: "tool_call_update",
          toolCallId: call.id,
          status: "failed",
          content: textUpdate("Cancelled."),
        });
        throw abortError();
      }
      const message = errorMessage(error);
      await host.emit({
        type: "tool_call_update",
        toolCallId: call.id,
        status: "failed",
        content: textUpdate(`Error: ${message}`),
      });
      return `Error: ${message}`;
    }
  }

  private async runTodoToolCall(
    session: AgentSession,
    call: LlmToolCall,
    args: Record<string, unknown>,
    host: AgentHost,
  ): Promise<{ output: string; status: "completed" | "failed"; rawOutput?: unknown }> {
    const rawTodos = Array.isArray(args.todos) ? args.todos : [];
    const todos: PlanItem[] = rawTodos.map((entry) => {
      const record = isPlainRecord(entry) ? entry : {};
      const status = record.status === "in_progress" || record.status === "completed" ? record.status : "pending";
      const priority = record.priority === "high" || record.priority === "low" ? record.priority : "medium";
      return {
        content: typeof record.content === "string" ? record.content.trim() : "",
        status,
        priority,
      };
    });
    session.todos = todos;
    await host.emit({
      type: "tool_call_update",
      toolCallId: call.id,
      status: "in_progress",
    });
    await host.emit({ type: "plan_update", todos });
    const output = `Updated todo list with ${todos.length} item(s).`;
    this.persistSession(session, host);
    return { output, status: "completed", rawOutput: { todos } };
  }

  private async runSubagentToolCall(
    session: AgentSession,
    call: LlmToolCall,
    args: Record<string, unknown>,
    host: AgentHost,
    signal: AbortSignal,
    reservedImages: WireImage[],
  ): Promise<{ output: string; status: "completed" | "failed"; rawOutput?: unknown }> {
    const description = typeof args.description === "string" ? args.description.trim() : "";
    const promptText = typeof args.prompt === "string" ? args.prompt.trim() : "";
    await host.emit({
      type: "tool_call_update",
      toolCallId: call.id,
      status: "in_progress",
    });
    let activeChild: AgentSession | undefined;
    let exposedChild: Awaited<ReturnType<NonNullable<AgentHost["startSubagent"]>>> | undefined;
    let childFinished = false;
    try {
      throwIfAborted(signal);
      if (session.deleted === true) throw abortError();
      const childDisabledTools = [
        ...new Set([...(session.disabledTools ?? []), "subagent"]),
      ];
      const child = this.newSession(
        session.cwd,
        session.additionalDirectories,
        session.clientSystemPrompt,
        {
          disabledTools: childDisabledTools,
          fullAccess: session.fullAccess === true,
          subagentParentSessionId: session.id,
        },
      );
      activeChild = child;
      (session.activeSubagents ??= new Set()).add(child);
      child.model = session.model;
      child.reasoningEffort = session.reasoningEffort;
      if (session.contextWindow !== undefined) child.contextWindow = session.contextWindow;
      if (session.maxOutputTokens !== undefined) child.maxOutputTokens = session.maxOutputTokens;
      child.title =
        description.length > 100 ? `${description.slice(0, 97)}...` : description || "Subagent";
      if ((session.loadedSkills ?? []).length > 0 && !childDisabledTools.includes("skill")) {
        const availablePaths = new Set(discoverSkills(child.workspace.roots).map((skill) => skill.path));
        const skillIds = [
          ...new Set(
            session.loadedSkills!
              .filter((skill) => availablePaths.has(skill.path))
              .map((skill) => skill.id),
          ),
        ];
        if (skillIds.length > 0) {
          child.systemPrompt = `${child.systemPrompt}\n\nActive skills in parent session (load with the skill tool if relevant to your task): ${skillIds.join(", ")}`;
        }
      }
      child.mcpTools = [...session.mcpTools];
      child.extensionsLoaded = session.extensionsLoaded;
      if (session.hooks !== undefined) child.hooks = [...session.hooks];
      if (session.loadedPluginTools !== undefined) {
        child.loadedPluginTools = [...session.loadedPluginTools];
        child.pluginTools = this.bindPluginTools(child.loadedPluginTools, child);
      }
      exposedChild = await host.startSubagent?.({ sessionId: child.id, title: child.title, prompt: promptText });
      const subagentLabel = `[subagent: ${child.title}] `;
      const forwardingHost: AgentHost = exposedChild?.host ?? {
        emit: async (event) => {
          if (event.type === "tool_call") {
            const title = event.title.startsWith(subagentLabel)
              ? event.title
              : `${subagentLabel}${event.title}`;
            await host.emit({ ...event, title });
          } else if (event.type === "tool_call_update" || event.type === "token_usage") {
            await host.emit(event);
          }
        },
        requestPermission: (request, permissionSignal) =>
          host.requestPermission(request, permissionSignal),
        ...(host.elicit === undefined
          ? {}
          : {
              elicit: (request, elicitSignal, toolCallId) =>
                host.elicit!(request, elicitSignal, toolCallId),
            }),
        ...(host.debug === undefined ? {} : { debug: (message) => host.debug!(message) }),
      };
      const childHost: AgentHost = {
        ...forwardingHost,
        emit: async (event) => {
          if (event.type !== "tool_call_update" || event.content === undefined) {
            await forwardingHost.emit(event);
            return;
          }
          const candidates = event.content.flatMap((block) =>
            block.type === "content" && block.content.type === "image" ? [block.content] : []);
          const { acceptedData, omitted } = this.reserveSessionImages(session, reservedImages, candidates);
          if (!omitted) {
            await forwardingHost.emit(event);
            return;
          }
          const content = event.content.filter((block) =>
            block.type !== "content" || block.content.type !== "image" || acceptedData.has(block.content.data));
          content.push({ type: "content", content: { type: "text", text: TOOL_IMAGE_QUOTA_OMISSION } });
          await forwardingHost.emit({ ...event, content });
        },
      };
      const stop = await this.prompt(child, { text: promptText }, childHost, signal);
      await exposedChild?.finish(stop);
      childFinished = true;
      if (signal.aborted) throw abortError();
      if (stop === "cancelled") {
        return { output: "Error: Subagent was cancelled.", status: "failed" };
      }
      const lastAssistant = [...child.transcript].reverse().find((entry) => entry.role === "assistant");
      const resultText = lastAssistant?.text.trim() || "(subagent returned no final text)";
      const output = `Subagent ${child.id} finished:\n\n${resultText}`;
      return {
        output,
        status: "completed",
        rawOutput: { session_id: child.id, stop_reason: stop, result: resultText },
      };
    } catch (error) {
      if (exposedChild !== undefined && !childFinished) {
        await exposedChild.finish(signal.aborted ? "cancelled" : "error");
        childFinished = true;
      }
      if (signal.aborted) {
        await host.emit({
          type: "tool_call_update",
          toolCallId: call.id,
          status: "failed",
          content: textUpdate("Cancelled."),
        });
        throw abortError();
      }
      const message = errorMessage(error);
      const output = `Error: Subagent failed: ${message}`;
      return { output, status: "failed" };
    } finally {
      if (activeChild !== undefined) {
        session.activeSubagents?.delete(activeChild);
        this.cancelBackgroundWork(activeChild);
      }
    }
  }

  private async runAskUserToolCall(
    call: LlmToolCall,
    args: Record<string, unknown>,
    host: AgentHost,
    signal: AbortSignal,
  ): Promise<{ output: string; status: "completed" | "failed"; rawOutput?: unknown }> {
    const input = parseAskUserArgs(args);
    const answerSchema =
      input.choices === undefined
        ? { type: "string", title: "Answer" }
        : {
            type: "string",
            title: "Answer",
            oneOf: input.choices.map((choice) => ({ const: choice, title: choice })),
          };
    const request: ElicitationRequest = {
      mode: "form",
      message: input.question,
      requestedSchema: {
        type: "object",
        properties: { answer: answerSchema },
        required: ["answer"],
      },
    };
    await host.emit({
      type: "tool_call_update",
      toolCallId: call.id,
      status: "in_progress",
    });
    if (host.elicit === undefined) {
      const message = "Interactive questions are not available in this client.";
      return { output: `Error: ${message}`, status: "failed" };
    }
    try {
      throwIfAborted(signal);
      const outcome = await host.elicit(request, signal, call.id);
      throwIfAborted(signal);
      if (outcome.action === "accept") {
        const rawAnswer = outcome.content?.answer;
        let output: string;
        if (typeof rawAnswer === "string" && rawAnswer.trim().length > 0) {
          output = `User answered: ${rawAnswer}`;
        } else if (rawAnswer !== undefined && rawAnswer !== null) {
          output = `User answered: ${String(rawAnswer)}`;
        } else {
          output = "The user accepted the question but did not provide an answer.";
        }
        return {
          output,
          status: "completed",
          rawOutput: {
            action: outcome.action,
            ...(outcome.content === undefined ? {} : { content: outcome.content }),
          },
        };
      }
      const declined = outcome.action === "decline";
      const message = declined
        ? "The user declined to answer the question."
        : "The user cancelled the question.";
      const output = `Error: ${message}`;
      return {
        output,
        status: "failed",
        rawOutput: {
          action: outcome.action,
          ...(outcome.content === undefined ? {} : { content: outcome.content }),
        },
      };
    } catch (error) {
      if (signal.aborted) {
        await host.emit({
          type: "tool_call_update",
          toolCallId: call.id,
          status: "failed",
          content: textUpdate("Cancelled."),
        });
        throw abortError();
      }
      const message = errorMessage(error);
      return { output: `Error: ${message}`, status: "failed" };
    }
  }

  private async runToolCall(
    session: AgentSession,
    call: LlmToolCall,
    host: AgentHost,
    signal: AbortSignal,
    pendingImages: WireImage[],
    reservedImages: WireImage[],
    stepBindings?: readonly McpToolBinding[],
  ): Promise<string> {
    const isBuiltinTool = TOOL_DEFINITIONS.some((tool) => tool.function.name === call.name);
    const mcpBinding = isBuiltinTool
      ? undefined
      : (stepBindings ?? this.sessionBindings(session)).find(
          (binding) => binding.modelName === call.name,
        );
    let args: Record<string, unknown>;
    try {
      args = parseToolArguments(call.arguments);
    } catch (error) {
      const message = errorMessage(error);
      const title = `Invalid ${mcpBinding?.title ?? (call.name || "tool")} call`;
      const kind = mcpBinding?.kind ?? toolKindForName(call.name);
      await host.emit({
        type: "tool_call",
        toolCallId: call.id,
        name: mcpBinding?.mcpName ?? call.name,
        title,
        kind,
        rawInput: { arguments: call.arguments.slice(0, 500) },
      });
      await host.emit({
        type: "tool_call_update",
        toolCallId: call.id,
        status: "failed",
        content: textUpdate(`Error: ${message}`),
      });
      return `Error: ${message}`;
    }

    const emitBlockedCall = async (output: string): Promise<string> => {
      await host.emit({
        type: "tool_call",
        toolCallId: call.id,
        name: mcpBinding?.mcpName ?? call.name,
        title: mcpBinding?.title ?? (call.name || "tool"),
        kind: mcpBinding?.kind ?? toolKindForName(call.name),
        rawInput: args,
      });
      await host.emit({
        type: "tool_call_update",
        toolCallId: call.id,
        status: "failed",
        content: textUpdate(output),
      });
      return output;
    };

    if ((session.disabledTools ?? []).includes(call.name)) {
      return await emitBlockedCall(`Error: Tool "${call.name}" is not available in this subagent.`);
    }

    const toolHookPayload = {
      tool_name: call.name,
      tool_input: args,
    };
    const beforeHook = await this.runHooks(session, "beforeTool", toolHookPayload, signal);
    if (beforeHook.denied) {
      return await emitBlockedCall(
        `Error: Blocked by beforeTool hook: ${beforeHook.reason ?? "no reason given"}`,
      );
    }

    if (mcpBinding !== undefined) {
      let output = await this.runMcpToolCall(session, call, args, mcpBinding, host, signal, pendingImages, reservedImages);
      const afterHook = await this.runHooks(
        session,
        "afterTool",
        { ...toolHookPayload, tool_output: output },
        signal,
      );
      const extras = [beforeHook.output, afterHook.output || afterHook.reason || ""]
        .filter((entry) => entry.trim().length > 0)
        .join("\n\n");
      if (extras.length > 0) output = `${output}\n\n${extras}`;
      return output;
    }

    let descriptor: ToolDescriptor;
    try {
      descriptor = describeToolCall(call.name, args, session.workspace);
    } catch (error) {
      const message = errorMessage(error);
      const kind = toolKindForName(call.name);
      const rawInput = { arguments: call.arguments.slice(0, 500) };
      await host.emit({
        type: "tool_call",
        toolCallId: call.id,
        name: call.name,
        title: `Invalid ${call.name || "tool"} call`,
        kind,
        rawInput,
      });
      await host.emit({
        type: "tool_call_update",
        toolCallId: call.id,
        status: "failed",
        content: textUpdate(`Error: ${message}`),
      });
      return `Error: ${message}`;
    }

    const locations = descriptor.locations;
    await host.emit({
      type: "tool_call",
      toolCallId: call.id,
      name: descriptor.name,
      title: descriptor.title,
      kind: descriptor.kind,
      rawInput: descriptor.rawInput,
      ...(locations === undefined ? {} : { locations }),
    });

    if (
      descriptor.name === "ask_user" ||
      descriptor.name === "update_todos" ||
      descriptor.name === "subagent"
    ) {
      const outcome =
        descriptor.name === "ask_user"
          ? await this.runAskUserToolCall(call, args, host, signal)
          : descriptor.name === "update_todos"
            ? await this.runTodoToolCall(session, call, args, host)
            : await this.runSubagentToolCall(session, call, args, host, signal, reservedImages);
      let afterHook: HookOutcome;
      try {
        afterHook = await this.runHooks(
          session,
          "afterTool",
          { tool_name: descriptor.name, tool_input: args, tool_output: outcome.output },
          signal,
        );
      } catch (error) {
        if (signal.aborted) {
          const note = [beforeHook.output, "[afterTool hook cancelled]"]
            .filter((entry) => entry.trim().length > 0)
            .join("\n\n");
          const preservedOutput = `${outcome.output}\n\n${note}`;
          await host.emit({
            type: "tool_call_update",
            toolCallId: call.id,
            status: outcome.status,
            content: textUpdate(preservedOutput),
            ...(outcome.rawOutput === undefined ? {} : { rawOutput: outcome.rawOutput }),
          });
          throw new CancelledWithOutputError(preservedOutput);
        }
        const message = errorMessage(error);
        const note = [beforeHook.output, `[afterTool hook failed: ${message}]`]
          .filter((entry) => entry.trim().length > 0)
          .join("\n\n");
        const preservedOutput = `${outcome.output}\n\n${note}`;
        await host.emit({
          type: "tool_call_update",
          toolCallId: call.id,
          status: outcome.status,
          content: textUpdate(preservedOutput),
          ...(outcome.rawOutput === undefined ? {} : { rawOutput: outcome.rawOutput }),
        });
        return preservedOutput;
      }
      const extras = [beforeHook.output, afterHook.output || afterHook.reason || ""]
        .filter((entry) => entry.trim().length > 0)
        .join("\n\n");
      const finalOutput = extras.length > 0 ? `${outcome.output}\n\n${extras}` : outcome.output;
      await host.emit({
        type: "tool_call_update",
        toolCallId: call.id,
        status: outcome.status,
        content: textUpdate(finalOutput),
        ...(outcome.rawOutput === undefined ? {} : { rawOutput: outcome.rawOutput }),
      });
      return finalOutput;
    }

    const permissionRequest: PermissionRequest = {
      toolCallId: call.id,
      name: descriptor.name,
      title: descriptor.title,
      kind: descriptor.kind,
      rawInput: descriptor.rawInput,
      ...(locations === undefined ? {} : { locations }),
    };
    let explicitlyApproved = false;
    if (descriptor.requiresPermission && session.fullAccess !== true) {
      const denied = await this.requestToolPermission(
        permissionRequest,
        host,
        signal,
      );
      if (denied !== undefined) return denied;
      explicitlyApproved = true;
    }

    await host.emit({
      type: "tool_call_update",
      toolCallId: call.id,
      status: "in_progress",
    });
    if (descriptor.requiresPermission && !explicitlyApproved && session.fullAccess !== true) {
      const denied = await this.requestToolPermission(permissionRequest, host, signal);
      if (denied !== undefined) return denied;
    }

    let pendingOutput: Promise<void> = Promise.resolve();
    try {
      throwIfAborted(signal);
      let result = await executeTool(descriptor.name, args, {
        workspace: session.workspace,
        config: this.config,
        signal,
        jobs: session.shellJobs,
        onOutput: (stream, text) => {
          if (text.length === 0) return;
          pendingOutput = pendingOutput
            .then(() =>
              host.emit({
                type: "tool_call_update",
                toolCallId: call.id,
                status: "in_progress",
                content: textUpdate(text),
                rawOutput: { stream, delta: text },
              }),
            )
            .catch(() => {
              // Streaming progress updates are best effort.
            });
        },
      });
      await pendingOutput;
      throwIfAborted(signal);
      const afterHook = await this.runHooks(
        session,
        "afterTool",
        { tool_name: descriptor.name, tool_input: args, tool_output: result.output },
        signal,
      );
      const extras = [beforeHook.output, afterHook.output || afterHook.reason || ""]
        .filter((entry) => entry.trim().length > 0)
        .join("\n\n");
      if (extras.length > 0) {
        result = {
          ...result,
          output: `${result.output}\n\n${extras}`,
          acpContent:
            result.acpContent === undefined
              ? undefined
              : [...result.acpContent, { type: "content", content: { type: "text", text: extras } }],
        };
      }
      const status = result.isError ? "failed" : "completed";
      if (descriptor.name === "skill" && !result.isError) {
        const raw = result.rawOutput as { id?: unknown; path?: unknown } | undefined;
        if (typeof raw?.id === "string" && typeof raw?.path === "string") {
          this.recordLoadedSkill(session, raw.id, raw.path);
        }
      }
      await host.emit({
        type: "tool_call_update",
        toolCallId: call.id,
        status,
        content: toolResultForAcp(result),
        rawOutput: result.rawOutput ?? { output: result.output },
        ...(locations === undefined ? {} : { locations }),
      });
      return result.output;
    } catch (error) {
      await pendingOutput;
      if (signal.aborted) {
        await host.emit({
          type: "tool_call_update",
          toolCallId: call.id,
          status: "failed",
          content: textUpdate("Cancelled."),
        });
        throw abortError();
      }
      const message = errorMessage(error);
      await host.emit({
        type: "tool_call_update",
        toolCallId: call.id,
        status: "failed",
        content: textUpdate(`Error: ${message}`),
      });
      return `Error: ${message}`;
    }
  }
}
