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
  type HarnessConfig,
  type ReasoningEffort,
} from "./config.js";
import {
  COMPACTION_SYSTEM_PROMPT,
  PRUNE_MIN_SAVING_TOKENS,
  PRUNE_PROTECT_TOKENS,
  buildCompactionUserMessage,
  collectGroundingFacts,
  compactionThreshold,
  effectiveContextWindow,
  estimateMessageTokens,
  estimateRequestTokens,
  estimateTokens,
  resolveCompactionReserve,
  resolveKeepRecentTokens,
  resolveSummaryMaxTokens,
  selectCompactionTranscript,
  splitCompletedHistory,
  wireContentText,
  withConversationSummary,
} from "./context.js";
import {
  extractMaxOutputLimit,
  isContextOverflowError,
  isModelUnavailableError,
  isOutputLimitError,
  streamChatCompletion,
  toolCallsToWire,
  type LlmResult,
  type LlmToolCall,
} from "./llm.js";
import { buildSystemPrompt } from "./prompt.js";
import { SessionStore, type StoredSession, type TranscriptEntry } from "./sessionStore.js";
import {
  TOOL_DEFINITIONS,
  describeToolCall,
  executeTool,
  parseToolArguments,
  toolKindForName,
  toolResultForAcp,
} from "./tools.js";
import type {
  AgentHost,
  ClientSystemPrompt,
  McpToolBinding,
  PermissionOutcome,
  PromptContent,
  StopReason,
  ToolContent,
  ToolDefinition,
  ToolDescriptor,
  WireContentPart,
  WireImage,
  WireMessage,
} from "./types.js";
import { Workspace } from "./workspace.js";

export class HarnessError extends Error {
  override readonly name = "HarnessError";
}

const MAX_COMPACTION_OUTPUT_RETRIES = 2;
const MIN_COMPACTION_OUTPUT_TOKENS = 64;

export interface AgentSession {
  id: string;
  cwd: string;
  additionalDirectories: string[];
  workspace: Workspace;
  systemPrompt: string;
  createdAt: string;
  updatedAt: string;
  title?: string;
  clientSystemPrompt?: ClientSystemPrompt;
  model: string;
  reasoningEffort: ReasoningEffort;
  contextWindow?: number;
  maxOutputTokens?: number;
  compactionOutputCap?: { model: string; tokens: number };
  historySummary?: string;
  contextUsedTokens?: number;
  providerContextTokens?: number;
  providerContextMessageCount?: number;
  messages: WireMessage[];
  archivedMessages: WireMessage[];
  transcript: TranscriptEntry[];
  mcpTools: McpToolBinding[];
  deleted?: boolean;
}

function newId(prefix: string): string {
  return `${prefix}_${NodeCrypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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

function toStoredSession(session: AgentSession): StoredSession {
  return {
    id: session.id,
    cwd: session.cwd,
    additionalDirectories: session.additionalDirectories,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    ...(session.title === undefined ? {} : { title: session.title }),
    ...(session.clientSystemPrompt === undefined
      ? {}
      : { clientSystemPrompt: session.clientSystemPrompt }),
    model: session.model,
    reasoningEffort: session.reasoningEffort,
    ...(session.historySummary === undefined
      ? {}
      : { historySummary: session.historySummary }),
    ...(session.contextUsedTokens === undefined
      ? {}
      : { contextUsedTokens: session.contextUsedTokens }),
    messages: session.messages,
    ...(session.archivedMessages.length === 0
      ? {}
      : { archivedMessages: session.archivedMessages }),
    transcript: session.transcript,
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

export class HarnessCore {
  constructor(
    readonly config: HarnessConfig,
    readonly store: SessionStore,
    readonly catalog?: CatalogLookup,
  ) {}

  newSession(
    cwd: string,
    additionalDirectories: readonly string[] = [],
    clientSystemPrompt?: ClientSystemPrompt,
  ): AgentSession {
    const workspace = new Workspace(cwd, additionalDirectories);
    const now = new Date().toISOString();
    const session: AgentSession = {
      id: newId("ph"),
      cwd: workspace.cwd,
      additionalDirectories: [...workspace.roots.slice(1)],
      workspace,
      systemPrompt: buildSystemPrompt(workspace, clientSystemPrompt),
      createdAt: now,
      updatedAt: now,
      ...(clientSystemPrompt === undefined ? {} : { clientSystemPrompt }),
      model: this.config.model,
      reasoningEffort: this.config.reasoningEffort ?? "off",
      ...(this.config.contextWindow === undefined
        ? {}
        : { contextWindow: this.config.contextWindow }),
      messages: [],
      archivedMessages: [],
      transcript: [],
      mcpTools: [],
    };
    this.store.save(toStoredSession(session));
    return session;
  }

  loadSession(
    id: string,
    cwd?: string,
    additionalDirectories?: readonly string[],
    clientSystemPrompt?: ClientSystemPrompt,
  ): AgentSession {
    const stored = this.store.load(id);
    const effectiveCwd = cwd ?? stored.cwd;
    const effectiveAdditional =
      additionalDirectories !== undefined
        ? additionalDirectories
        : stored.additionalDirectories;
    const workspace = new Workspace(effectiveCwd, effectiveAdditional);
    const effectiveSystemPrompt = clientSystemPrompt ?? stored.clientSystemPrompt;
    const session: AgentSession = {
      ...stored,
      cwd: workspace.cwd,
      additionalDirectories: [...workspace.roots.slice(1)],
      workspace,
      systemPrompt: buildSystemPrompt(workspace, effectiveSystemPrompt),
      ...(effectiveSystemPrompt === undefined
        ? { clientSystemPrompt: undefined }
        : { clientSystemPrompt: effectiveSystemPrompt }),
      model: stored.model ?? this.config.model,
      reasoningEffort:
        parseReasoningEffort(stored.reasoningEffort) ?? this.config.reasoningEffort ?? "off",
      ...(this.config.contextWindow === undefined
        ? {}
        : { contextWindow: this.config.contextWindow }),
      messages: stored.messages,
      archivedMessages: [...(stored.archivedMessages ?? [])],
      transcript: stored.transcript,
      mcpTools: [],
      deleted: false,
    };
    this.persistSession(session);
    return session;
  }

  forkSession(
    source: AgentSession,
    cwd?: string,
    additionalDirectories?: readonly string[],
    clientSystemPrompt?: ClientSystemPrompt,
  ): AgentSession {
    const now = new Date().toISOString();
    const workspace = new Workspace(
      cwd ?? source.cwd,
      additionalDirectories !== undefined
        ? additionalDirectories
        : source.additionalDirectories,
    );
    const effectiveSystemPrompt = clientSystemPrompt ?? source.clientSystemPrompt;
    const session: AgentSession = {
      id: newId("ph"),
      cwd: workspace.cwd,
      additionalDirectories: [...workspace.roots.slice(1)],
      workspace,
      systemPrompt: buildSystemPrompt(workspace, effectiveSystemPrompt),
      ...(effectiveSystemPrompt === undefined
        ? {}
        : { clientSystemPrompt: effectiveSystemPrompt }),
      createdAt: now,
      updatedAt: now,
      ...(source.title === undefined ? {} : { title: source.title }),
      model: source.model,
      reasoningEffort: source.reasoningEffort,
      ...(source.contextWindow === undefined ? {} : { contextWindow: source.contextWindow }),
      ...(source.maxOutputTokens === undefined
        ? {}
        : { maxOutputTokens: source.maxOutputTokens }),
      ...(source.historySummary === undefined
        ? {}
        : { historySummary: source.historySummary }),
      ...(source.contextUsedTokens === undefined
        ? {}
        : { contextUsedTokens: source.contextUsedTokens }),
      ...(source.providerContextTokens === undefined
        ? {}
        : { providerContextTokens: source.providerContextTokens }),
      ...(source.providerContextMessageCount === undefined
        ? {}
        : { providerContextMessageCount: source.providerContextMessageCount }),
      messages: structuredClone(source.messages),
      archivedMessages: structuredClone(source.archivedMessages),
      transcript: structuredClone(source.transcript),
      mcpTools: [],
      deleted: false,
    };
    this.store.save(toStoredSession(session));
    return session;
  }

  persistSession(session: AgentSession, host?: AgentHost): void {
    if (session.deleted === true) return;
    try {
      session.updatedAt = new Date().toISOString();
      this.store.save(toStoredSession(session));
    } catch (error) {
      host?.debug?.(`Could not save session ${session.id}: ${errorMessage(error)}`);
    }
  }

  setSessionModel(session: AgentSession, model: string): void {
    if (session.model === model) return;
    session.model = model;
    session.compactionOutputCap = undefined;
    session.providerContextTokens = undefined;
    session.providerContextMessageCount = undefined;
  }

  async prompt(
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
    const userText = prompt.text;
    const promptImages = prompt.images ?? [];
    if (userText.trim().length === 0 && promptImages.length === 0) {
      throw new HarnessError("Prompt is empty.");
    }
    if (signal.aborted) {
      return "cancelled";
    }
    const compactCommand =
      promptImages.length === 0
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

    if (session.title === undefined) {
      session.title = titleFromPrompt(userText);
    }
    session.transcript.push(transcriptEntry("user", userText, promptImages));
    session.messages.push({
      role: "user",
      content:
        promptImages.length === 0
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

    let stopReason: StopReason = "end_turn";
    let stepNumber = 0;

    try {
      while (true) {
        if (stepNumber >= this.config.maxSteps) {
          const notice = `Stopped after reaching the configured max steps (${this.config.maxSteps}). Send another message to continue.`;
          const noticeId = newId("msg");
          await host.emit({ type: "message_delta", messageId: noticeId, text: notice });
          session.transcript.push(transcriptEntry("assistant", notice));
          session.messages.push({ role: "assistant", content: notice });
          stopReason = "max_turn_requests";
          break;
        }

        throwIfAborted(signal);
        const requestConfig = this.sessionConfig(session);
        const tools = this.sessionTools(session);
        const stepId = newId("msg");
        const thoughtId = newId("thought");
        let result: LlmResult | undefined;
        let overflowRecoveries = 0;
        while (result === undefined) {
          await this.autoCompactIfNeeded(session, host, signal, requestConfig, tools);
          throwIfAborted(signal);
          const modelMessages: WireMessage[] = [
            {
              role: "system",
              content: withConversationSummary(session.systemPrompt, session.historySummary),
            },
            ...session.messages,
          ];
          try {
            result = await streamChatCompletion(
              requestConfig,
              modelMessages,
              tools,
              signal,
              async (delta) => {
                if (delta.type === "text") {
                  await host.emit({ type: "message_delta", messageId: stepId, text: delta.text });
                } else {
                  await host.emit({ type: "thought_delta", messageId: thoughtId, text: delta.text });
                }
              },
            );
          } catch (error) {
            if (signal.aborted || isAbortError(error)) throw error;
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
        stepNumber += 1;
        throwIfAborted(signal);

        if (result.content.trim().length > 0) {
          session.transcript.push({ id: stepId, role: "assistant", text: result.content });
        }
        const assistantMessage: WireMessage = {
          role: "assistant",
          content: result.content.length > 0 ? result.content : null,
        };
        if (result.toolCalls.length > 0) {
          assistantMessage.tool_calls = toolCallsToWire(result.toolCalls);
        }
        session.messages.push(assistantMessage);
        const providerTotal =
          result.usage?.totalTokens ??
          (result.usage?.promptTokens !== undefined && result.usage?.completionTokens !== undefined
            ? result.usage.promptTokens + result.usage.completionTokens
            : undefined);
        if (providerTotal !== undefined) {
          session.providerContextTokens = providerTotal;
          session.providerContextMessageCount = session.messages.length;
        } else {
          this.clearProviderMeasurement(session);
        }
        const usageTotal =
          providerTotal ??
          estimateRequestTokens(
            session.systemPrompt,
            session.historySummary,
            session.messages,
            tools,
          );
        await this.emitUsage(host, session, usageTotal);

        if (result.toolCalls.length === 0) {
          stopReason = stopReasonForFinish(result.finishReason);
          break;
        }

        const toolCalls = result.toolCalls;
        let cancelledDuringTools = false;
        for (let index = 0; index < toolCalls.length; index++) {
          const call = toolCalls[index]!;
          if (signal.aborted) {
            for (let remaining = index; remaining < toolCalls.length; remaining++) {
              session.messages.push({
                role: "tool",
                tool_call_id: toolCalls[remaining]!.id,
                content: "Error: Cancelled by the user before this tool ran.",
              });
            }
            cancelledDuringTools = true;
            break;
          }
          const pendingImages: WireImage[] = [];
          try {
            const output = await this.runToolCall(session, call, host, signal, pendingImages);
            session.messages.push({
              role: "tool",
              tool_call_id: call.id,
              content: output,
            });
            if (pendingImages.length > 0) {
              const parts: WireContentPart[] = [
                {
                  type: "text",
                  text: `Images returned by tool ${call.name} (${pendingImages.length} image(s)):`,
                },
                ...pendingImages.map((image) => ({
                  type: "image" as const,
                  data: image.data,
                  mimeType: image.mimeType,
                })),
              ];
              session.messages.push({ role: "user", content: parts });
            }
          } catch (error) {
            if (signal.aborted || isAbortError(error)) {
              session.messages.push({
                role: "tool",
                tool_call_id: call.id,
                content: "Error: Cancelled by the user before this tool completed.",
              });
              for (let remaining = index + 1; remaining < toolCalls.length; remaining++) {
                session.messages.push({
                  role: "tool",
                  tool_call_id: toolCalls[remaining]!.id,
                  content: "Error: Cancelled by the user before this tool ran.",
                });
              }
              cancelledDuringTools = true;
              break;
            }
            session.messages.push({
              role: "tool",
              tool_call_id: call.id,
              content: `Error: ${errorMessage(error)}`,
            });
          }
        }
        this.persistSession(session, host);
        if (cancelledDuringTools || signal.aborted) {
          stopReason = "cancelled";
          break;
        }
      }
    } catch (error) {
      if (signal.aborted || isAbortError(error)) {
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
    };
  }

  private sessionTools(session: AgentSession): ToolDefinition[] {
    return [...TOOL_DEFINITIONS, ...session.mcpTools.map((binding) => binding.definition)];
  }

  private effectiveWindow(session: AgentSession): number {
    return effectiveContextWindow(this.config.contextWindow, session.contextWindow);
  }

  private async emitUsage(
    host: AgentHost,
    session: AgentSession,
    usedTokens: number,
  ): Promise<void> {
    const used = Math.max(0, Math.round(usedTokens));
    const size = Math.max(1, Math.round(this.effectiveWindow(session)));
    session.contextUsedTokens = used;
    await host.emit({ type: "usage_update", used, size });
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
    session.providerContextTokens = undefined;
    session.providerContextMessageCount = undefined;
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
    );
  }

  private currentContextTokens(
    session: AgentSession,
    tools: readonly ToolDefinition[],
  ): number {
    const local = this.localContextTokens(session, tools);
    if (
      session.providerContextTokens === undefined ||
      session.providerContextMessageCount === undefined ||
      session.providerContextMessageCount > session.messages.length
    ) {
      return local;
    }
    let extra = 0;
    for (let index = session.providerContextMessageCount; index < session.messages.length; index++) {
      extra += estimateMessageTokens(session.messages[index]!);
    }
    return session.providerContextTokens + extra;
  }

  private archiveMessages(session: AgentSession, messages: readonly WireMessage[]): void {
    for (const message of messages) {
      session.archivedMessages.push({ ...message });
    }
  }

  private async runCompaction(
    session: AgentSession,
    messagesToCompact: readonly WireMessage[],
    host: AgentHost,
    signal: AbortSignal,
    requestConfig: HarnessConfig,
    instructions?: string,
  ): Promise<string> {
    const compactionId = newId("compact");
    await host.emit({ type: "compaction_started", compactionId });
    const policy = this.compactionSettings(session);
    try {
      const catalogModels: CatalogModel[] =
        this.catalog === undefined
          ? []
          : await this.catalog.ensureLoaded();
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
      let lastError: unknown;
      for (const candidate of candidates) {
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
        let attempt = 0;
        while (true) {
          const transcript = selectCompactionTranscript(
            messagesToCompact,
            session.historySummary,
            instructions,
            candidateWindowSize,
            outputLimit,
          );
          host.debug?.(
            `Compacting ${messagesToCompact.length} message(s) with model "${candidate}", effort "${effort}", transcript level "${transcript.level}", and summary budget ${outputLimit} tokens.`,
          );
          let attemptSummary = "";
          try {
            const compactionConfig: HarnessConfig = {
              ...requestConfig,
              model: candidate,
              reasoningEffort: effort,
              maxTokens: outputLimit,
            };
            const result = await streamChatCompletion(
              compactionConfig,
              [
                { role: "system", content: COMPACTION_SYSTEM_PROMPT },
                {
                  role: "user",
                  content: buildCompactionUserMessage({
                    existingSummary: session.historySummary,
                    transcriptText: transcript.text,
                    transcriptLevel: transcript.level,
                    instructions,
                    groundingFacts,
                  }),
                },
              ],
              [],
              signal,
              async (delta) => {
                if (delta.type !== "text") return;
                attemptSummary += delta.text;
                await host.emit({
                  type: "compaction_summary_delta",
                  compactionId,
                  text: delta.text,
                });
              },
            );
            const summary =
              attemptSummary.trim().length > 0 ? attemptSummary.trim() : result.content.trim();
            if (summary.length === 0) {
              throw new Error("The model returned an empty compaction summary.");
            }
            if (attempt > 0) {
              const previousCap =
                session.compactionOutputCap?.model === candidate
                  ? session.compactionOutputCap.tokens
                  : Number.POSITIVE_INFINITY;
              session.compactionOutputCap = {
                model: candidate,
                tokens: Math.min(previousCap, outputLimit),
              };
            }
            await host.emit({ type: "compaction_completed", compactionId, summary });
            return summary;
          } catch (error) {
            if (signal.aborted || isAbortError(error)) throw error;
            if (isModelUnavailableError(error)) {
              lastError = error;
              host.debug?.(
                `Compaction model "${candidate}" is unavailable; trying the next candidate.`,
              );
              break;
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
                host.debug?.(
                  `Compaction summary output limit was rejected; retrying with ${outputLimit} tokens.`,
                );
                continue;
              }
            }
            throw error;
          }
        }
      }
      throw lastError ?? new Error("No compaction model was available.");
    } catch (error) {
      if (signal.aborted || isAbortError(error)) {
        await host.emit({
          type: "compaction_failed",
          compactionId,
          error: "Cancelled",
          cancelled: true,
        });
        throw abortError();
      }
      const message = errorMessage(error);
      await host.emit({ type: "compaction_failed", compactionId, error: message });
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
        estimateRequestTokens(session.systemPrompt, session.historySummary, [], tools),
      );
      this.persistSession(session, host);
      return "end_turn";
    }
    try {
      const split = splitCompletedHistory(session.messages, policy.keepRecentTokens);
      const toSummarize = split.older.length > 0 ? split.older : [...session.messages];
      const kept = split.older.length > 0 ? split.recent : [];
      const summary = await this.runCompaction(
        session,
        toSummarize,
        host,
        signal,
        requestConfig,
        instructions,
      );
      session.historySummary = summary;
      this.archiveMessages(session, toSummarize);
      session.messages = kept;
      this.clearProviderMeasurement(session);
      await this.emitUsage(
        host,
        session,
        this.localContextTokens(session, tools),
      );
      this.persistSession(session, host);
      return "end_turn";
    } catch (error) {
      if (signal.aborted || isAbortError(error)) return "cancelled";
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
    const candidates: WireMessage[] = [];
    let protectedTokens = 0;
    for (let index = session.messages.length - 1; index >= 0; index--) {
      const message = session.messages[index]!;
      if (message.role !== "tool") continue;
      const content = wireContentText(message.content);
      const tokens = estimateTokens(content);
      if (protectedTokens < protectTokens) {
        protectedTokens += tokens;
        continue;
      }
      candidates.push(message);
    }
    candidates.reverse();
    let changed = false;
    for (const message of candidates) {
      const estimate = this.currentContextTokens(session, tools);
      if (estimate <= threshold) break;
      const content = wireContentText(message.content);
      if (
        content.startsWith("[Earlier tool output omitted") ||
        content.startsWith("[Tool output omitted")
      ) {
        continue;
      }
      const tokens = estimateTokens(content);
      const placeholder = `[Earlier tool output omitted to fit context. Original length: ${content.length} chars (~${tokens} tokens).]`;
      const saving = tokens - estimateTokens(placeholder);
      if (saving < minSavings) continue;
      session.archivedMessages.push({ ...message });
      message.content = placeholder;
      this.clearProviderMeasurement(session);
      changed = true;
    }
    return changed;
  }

  private async compactOlderCompletedTurns(
    session: AgentSession,
    keepRecentTokens: number,
    host: AgentHost,
    signal: AbortSignal,
    requestConfig: HarnessConfig,
  ): Promise<boolean> {
    const lastUserIndex = session.messages.findLastIndex((message) => message.role === "user");
    if (lastUserIndex <= 0) return false;
    const completed = session.messages.slice(0, lastUserIndex);
    const { older, recent } = splitCompletedHistory(completed, keepRecentTokens);
    if (older.length === 0) return false;
    const summary = await this.runCompaction(session, older, host, signal, requestConfig);
    session.historySummary = summary;
    this.archiveMessages(session, older);
    session.messages = [...recent, ...session.messages.slice(lastUserIndex)];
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
    if (initialEstimate <= policy.threshold) return;

    let compacted = false;
    try {
      compacted = await this.compactOlderCompletedTurns(
        session,
        policy.keepRecentTokens,
        host,
        signal,
        requestConfig,
      );
    } catch (error) {
      if (signal.aborted || isAbortError(error)) throw abortError();
      host.debug?.(`Automatic compaction failed: ${errorMessage(error)}`);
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
    }
    if (compacted || pruned) {
      this.clearProviderMeasurement(session);
      await this.emitUsage(host, session, this.localContextTokens(session, tools));
      this.persistSession(session, host);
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
    let changed = false;
    try {
      if (
        await this.compactOlderCompletedTurns(
          session,
          policy.keepRecentTokens,
          host,
          signal,
          requestConfig,
        )
      ) {
        changed = true;
      }
    } catch (error) {
      if (signal.aborted || isAbortError(error)) throw abortError();
      host.debug?.(`Overflow compaction pass failed: ${errorMessage(error)}`);
    }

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
      }
    }

    if (!changed || this.localContextTokens(session, tools) > targetTokens) {
      try {
        if (await this.compactOlderCompletedTurns(session, 0, host, signal, requestConfig)) {
          changed = true;
        }
      } catch (error) {
        if (signal.aborted || isAbortError(error)) throw abortError();
        host.debug?.(`Overflow full-tail compaction failed: ${errorMessage(error)}`);
      }
    }

    if (!changed || this.localContextTokens(session, tools) > targetTokens) {
      const lastUserIndex = session.messages.findLastIndex((message) => message.role === "user");
      if (lastUserIndex >= 0 && lastUserIndex < session.messages.length - 1) {
        const tail = session.messages.slice(lastUserIndex + 1);
        try {
          const summary = await this.runCompaction(session, tail, host, signal, requestConfig);
          session.historySummary = summary;
          this.archiveMessages(session, tail);
          session.messages = session.messages.slice(0, lastUserIndex + 1);
          this.clearProviderMeasurement(session);
          changed = true;
        } catch (error) {
          if (signal.aborted || isAbortError(error)) throw abortError();
          host.debug?.(`Overflow current-turn compaction failed: ${errorMessage(error)}`);
        }
      }
    }

    if (changed) {
      this.clearProviderMeasurement(session);
      await this.emitUsage(host, session, this.localContextTokens(session, tools));
      this.persistSession(session, host);
    }
    return changed && this.localContextTokens(session, tools) < policy.windowSize;
  }

  private async runMcpToolCall(
    call: LlmToolCall,
    args: Record<string, unknown>,
    binding: McpToolBinding,
    host: AgentHost,
    signal: AbortSignal,
    pendingImages: WireImage[],
  ): Promise<string> {
    await host.emit({
      type: "tool_call",
      toolCallId: call.id,
      name: binding.mcpName,
      title: binding.title,
      kind: binding.kind,
      rawInput: args,
    });
    await host.emit({
      type: "tool_call_update",
      toolCallId: call.id,
      status: "in_progress",
    });
    try {
      throwIfAborted(signal);
      const elicit =
        host.elicit === undefined
          ? undefined
          : (request: Parameters<NonNullable<AgentHost["elicit"]>>[0], elicitSignal: AbortSignal) =>
              host.elicit!(request, elicitSignal, call.id);
      const outcome = await binding.call(args, signal, elicit);
      throwIfAborted(signal);
      if (outcome.images !== undefined) pendingImages.push(...outcome.images);
      await host.emit({
        type: "tool_call_update",
        toolCallId: call.id,
        status: outcome.isError ? "failed" : "completed",
        content: outcome.acpContent ?? textUpdate(outcome.text),
        rawOutput: outcome.rawOutput ?? { output: outcome.text },
      });
      return outcome.isError && !outcome.text.startsWith("Error:")
        ? `Error: ${outcome.text}`
        : outcome.text;
    } catch (error) {
      if (signal.aborted || isAbortError(error)) {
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

  private async runToolCall(
    session: AgentSession,
    call: LlmToolCall,
    host: AgentHost,
    signal: AbortSignal,
    pendingImages: WireImage[],
  ): Promise<string> {
    const mcpBinding = session.mcpTools.find((binding) => binding.modelName === call.name);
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

    if (mcpBinding !== undefined) {
      return await this.runMcpToolCall(call, args, mcpBinding, host, signal, pendingImages);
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

    if (descriptor.requiresPermission) {
      let outcome: PermissionOutcome;
      try {
        outcome = await host.requestPermission(
          {
            toolCallId: call.id,
            name: descriptor.name,
            title: descriptor.title,
            kind: descriptor.kind,
            rawInput: descriptor.rawInput,
            ...(locations === undefined ? {} : { locations }),
          },
          signal,
        );
      } catch (error) {
        if (signal.aborted || isAbortError(error)) {
          await host.emit({
            type: "tool_call_update",
            toolCallId: call.id,
            status: "failed",
            content: textUpdate("Cancelled."),
          });
          throw abortError();
        }
        const message = `Permission request failed: ${errorMessage(error)}`;
        await host.emit({
          type: "tool_call_update",
          toolCallId: call.id,
          status: "failed",
          content: textUpdate(`Error: ${message}`),
        });
        return `Error: ${message}`;
      }

      if (outcome === "cancelled") {
        await host.emit({
          type: "tool_call_update",
          toolCallId: call.id,
          status: "failed",
          content: textUpdate("Permission request cancelled."),
        });
        throw abortError();
      }
      if (outcome === "deny") {
        await host.emit({
          type: "tool_call_update",
          toolCallId: call.id,
          status: "failed",
          content: textUpdate("Permission denied by the user."),
        });
        return "Error: Permission denied by the user. Do not retry this exact action unless the user changes their mind; choose another approach or explain what is blocked.";
      }
    }

    await host.emit({
      type: "tool_call_update",
      toolCallId: call.id,
      status: "in_progress",
    });

    try {
      throwIfAborted(signal);
      const result = await executeTool(descriptor.name, args, {
        workspace: session.workspace,
        config: this.config,
        signal,
      });
      throwIfAborted(signal);
      const status = result.isError ? "failed" : "completed";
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
      if (signal.aborted || isAbortError(error)) {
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
