import * as NodeCrypto from "node:crypto";

import { abortError, isAbortError } from "./abort.js";
import type { HarnessConfig } from "./config.js";
import type { ToolDefinition, WireMessage, WireToolCall } from "./types.js";

export class LlmError extends Error {
  override readonly name = "LlmError";
  readonly status: number | undefined;
  readonly code: string | undefined;

  constructor(message: string, options: { status?: number; code?: string } = {}) {
    super(message);
    this.status = options.status;
    this.code = options.code;
  }
}

export function isContextOverflowError(error: unknown): boolean {
  if (!(error instanceof LlmError)) return false;
  if (error.status === 413) return true;
  if (
    error.code !== undefined &&
    /context|too_large|too_long|token|payload/i.test(error.code)
  ) {
    return true;
  }
  const text = `${error.code ?? ""} ${error.message}`;
  return /context[_ -]?(?:length|window)|too many tokens|prompt (?:is )?too long|maximum context|exceeds?[^.]*context|request_too_large|input[^.]*too large|token limit|tokens[^.]*exceed|input length/i.test(
    text,
  );
}

export function isOutputLimitError(error: unknown): boolean {
  if (!(error instanceof LlmError)) return false;
  if (isContextOverflowError(error)) return false;
  if (error.status !== undefined && error.status !== 400 && error.status !== 422) {
    return false;
  }
  const text = `${error.code ?? ""} ${error.message}`;
  const mentionsOutput =
    /max_tokens|max_completion_tokens|max_output_tokens|maximum (?:number of )?output tokens?|output token limit|output limit|max output|completion token/i.test(
      text,
    );
  const mentionsBound =
    /<=|less than|at most|maximum|limit|too (?:large|big|high)|exceed|invalid|unsupported|must be|not supported|reduce/i.test(
      text,
    );
  return mentionsOutput && mentionsBound;
}

export function isModelUnavailableError(error: unknown): boolean {
  if (!(error instanceof LlmError)) return false;
  if (error.status !== undefined && ![400, 403, 404, 422].includes(error.status)) {
    return false;
  }
  if (
    error.code !== undefined &&
    /unsupported[_ ]model|model[_ ]not[_ ]found|model[_ ]unavailable|unknown[_ ]model|model[_ ]region[_ ]unavailable|model[_ ]temporarily[_ ]unavailable/i.test(
      error.code,
    )
  ) {
    return true;
  }
  const text = `${error.code ?? ""} ${error.message}`;
  return /\b(?:unsupported|unknown|invalid|unavailable|missing)\s+model\b|\bmodel\b[^.]{0,80}\b(?:not found|not available|not supported|unsupported|does not exist|doesn't exist|not exist|unavailable|not allowed|unknown)\b|no such model|model_region_unavailable|model_temporarily_unavailable|unsupported_model/i.test(
    text,
  );
}

export function extractMaxOutputLimit(error: unknown): number | undefined {
  if (!(error instanceof LlmError)) return undefined;
  const text = error.message;
  const patterns = [
    /(?:max_tokens|max_completion_tokens|max_output_tokens|max output tokens?|maximum (?:number of )?output tokens?|output token limit|output limit)[^0-9]{0,60}(\d[\d,]*)/iu,
    /(?:<=?|at most|maximum of|limit of|max(?:imum)? is|must be at most)[^0-9]{0,30}(\d[\d,]*)\s*(?:output\s+)?tokens?/iu,
    /(\d[\d,]*)\s+(?:is the\s+)?(?:max(?:imum)?|allowed)\s+(?:output\s+)?tokens?/iu,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match === null) continue;
    const limit = Number(match[1]!.replace(/,/gu, ""));
    if (Number.isFinite(limit) && limit > 0 && limit <= 10_000_000) {
      return Math.floor(limit);
    }
  }
  return undefined;
}

export interface LlmToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface LlmUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  reasoningTokens?: number;
}

export interface LlmResult {
  content: string;
  toolCalls: LlmToolCall[];
  finishReason: string | null;
  usage?: LlmUsage;
}

export interface LlmDelta {
  type: "text" | "thought";
  text: string;
}

interface PartialToolCall {
  id: string;
  name: string;
  arguments: string;
}

interface StreamAccumulator {
  content: string;
  calls: Map<number, PartialToolCall>;
  finishReason: string | null;
  usage?: LlmUsage;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as Error & { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message && !error.message.includes(cause.message)) {
      return `${error.message} (${cause.message})`;
    }
    return error.message;
  }
  return String(error);
}

function normalizeTextContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (typeof part === "string") {
        parts.push(part);
      } else if (part !== null && typeof part === "object") {
        const record = part as Record<string, unknown>;
        if (typeof record.text === "string") parts.push(record.text);
        else if (typeof record.content === "string") parts.push(record.content);
      }
    }
    return parts.join("");
  }
  return "";
}

function appendToolName(existing: string, fragment: string): string {
  if (fragment.length === 0) return existing;
  if (existing.length === 0) return fragment;
  if (existing === fragment || existing.endsWith(fragment)) return existing;
  return existing + fragment;
}

function readNumber(record: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  }
  return undefined;
}

function parseUsage(raw: unknown): LlmUsage | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const promptTokens = readNumber(record, "prompt_tokens", "input_tokens");
  const completionTokens = readNumber(record, "completion_tokens", "output_tokens");
  const totalTokens =
    readNumber(record, "total_tokens") ??
    (promptTokens !== undefined && completionTokens !== undefined
      ? promptTokens + completionTokens
      : undefined);
  const completionDetails =
    record.completion_tokens_details !== null &&
    typeof record.completion_tokens_details === "object"
      ? (record.completion_tokens_details as Record<string, unknown>)
      : undefined;
  const outputDetails =
    record.output_tokens_details !== null && typeof record.output_tokens_details === "object"
      ? (record.output_tokens_details as Record<string, unknown>)
      : undefined;
  const reasoningTokens =
    readNumber(record, "reasoning_tokens") ??
    (completionDetails === undefined ? undefined : readNumber(completionDetails, "reasoning_tokens")) ??
    (outputDetails === undefined ? undefined : readNumber(outputDetails, "reasoning_tokens"));
  if (
    promptTokens === undefined &&
    completionTokens === undefined &&
    totalTokens === undefined &&
    reasoningTokens === undefined
  ) {
    return undefined;
  }
  return {
    ...(promptTokens === undefined ? {} : { promptTokens }),
    ...(completionTokens === undefined ? {} : { completionTokens }),
    ...(totalTokens === undefined ? {} : { totalTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
  };
}

async function applyToolCallDeltas(
  accumulator: StreamAccumulator,
  rawToolCalls: unknown,
): Promise<void> {
  if (!Array.isArray(rawToolCalls)) return;
  for (let position = 0; position < rawToolCalls.length; position++) {
    const raw = rawToolCalls[position];
    if (raw === null || typeof raw !== "object") continue;
    const record = raw as Record<string, unknown>;
    const index = typeof record.index === "number" && Number.isInteger(record.index)
      ? record.index
      : position;
    let entry = accumulator.calls.get(index);
    if (entry === undefined) {
      entry = { id: "", name: "", arguments: "" };
      accumulator.calls.set(index, entry);
    }
    if (typeof record.id === "string" && record.id.length > 0) {
      entry.id = record.id;
    }
    const fn = record.function;
    if (fn !== null && typeof fn === "object") {
      const fnRecord = fn as Record<string, unknown>;
      if (typeof fnRecord.name === "string") {
        entry.name = appendToolName(entry.name, fnRecord.name);
      }
      if (typeof fnRecord.arguments === "string") {
        entry.arguments += fnRecord.arguments;
      }
    }
  }
}

async function processStreamPayload(
  payload: unknown,
  accumulator: StreamAccumulator,
  onDelta: (delta: LlmDelta) => void | Promise<void>,
): Promise<void> {
  if (payload === null || typeof payload !== "object") return;
  const record = payload as Record<string, unknown>;
  const usage = parseUsage(record.usage);
  if (usage !== undefined) {
    accumulator.usage = usage;
  }
  if (record.error !== undefined && record.error !== null) {
    const errorRecord = record.error as Record<string, unknown>;
    const message =
      typeof errorRecord.message === "string" ? errorRecord.message : JSON.stringify(record.error);
    const code =
      typeof errorRecord.code === "string"
        ? errorRecord.code
        : typeof errorRecord.type === "string"
          ? errorRecord.type
          : undefined;
    throw new LlmError(`Model stream error: ${message}`, {
      ...(code === undefined ? {} : { code }),
    });
  }
  const choices = record.choices;
  if (!Array.isArray(choices) || choices.length === 0) return;
  const choice = choices[0];
  if (choice === null || typeof choice !== "object") return;
  const choiceRecord = choice as Record<string, unknown>;
  if (typeof choiceRecord.finish_reason === "string") {
    accumulator.finishReason = choiceRecord.finish_reason;
  }
  const delta = choiceRecord.delta;
  if (delta !== null && typeof delta === "object") {
    const deltaRecord = delta as Record<string, unknown>;
    const reasoning =
      typeof deltaRecord.reasoning_content === "string"
        ? deltaRecord.reasoning_content
        : typeof deltaRecord.reasoning === "string"
          ? deltaRecord.reasoning
          : "";
    if (reasoning.length > 0) {
      await onDelta({ type: "thought", text: reasoning });
    }
    const text = normalizeTextContent(deltaRecord.content);
    if (text.length > 0) {
      accumulator.content += text;
      await onDelta({ type: "text", text });
    }
    await applyToolCallDeltas(accumulator, deltaRecord.tool_calls);
    return;
  }
  const message = choiceRecord.message;
  if (message !== null && typeof message === "object") {
    const messageRecord = message as Record<string, unknown>;
    const reasoning =
      typeof messageRecord.reasoning_content === "string"
        ? messageRecord.reasoning_content
        : typeof messageRecord.reasoning === "string"
          ? messageRecord.reasoning
          : "";
    if (reasoning.length > 0) {
      await onDelta({ type: "thought", text: reasoning });
    }
    const text = normalizeTextContent(messageRecord.content);
    if (text.length > 0) {
      accumulator.content += text;
      await onDelta({ type: "text", text });
    }
    await applyToolCallDeltas(accumulator, messageRecord.tool_calls);
  }
}

function finalizeResult(accumulator: StreamAccumulator): LlmResult {
  const ordered = [...accumulator.calls.entries()].sort(([left], [right]) => left - right);
  const toolCalls = ordered.map(([index, call]) => {
    const name = call.name.trim();
    if (name.length === 0) {
      throw new LlmError("Model requested a tool call without a tool name.");
    }
    return {
      id: call.id || `call_${NodeCrypto.randomUUID().slice(0, 8)}_${index}`,
      name,
      arguments: call.arguments,
    };
  });
  return {
    content: accumulator.content,
    toolCalls,
    finishReason: accumulator.finishReason,
    ...(accumulator.usage === undefined ? {} : { usage: accumulator.usage }),
  };
}

function parseJsonPayload(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new LlmError(`Model response was not valid JSON: ${errorMessage(error)}`);
  }
}

export async function streamChatCompletion(
  config: HarnessConfig,
  messages: WireMessage[],
  tools: ToolDefinition[],
  signal: AbortSignal,
  onDelta: (delta: LlmDelta) => void | Promise<void>,
): Promise<LlmResult> {
  const endpoint = `${config.baseUrl.replace(/\/+$/u, "")}/chat/completions`;
  const body: Record<string, unknown> = {
    model: config.model,
    messages,
    tools,
    tool_choice: "auto",
    stream: true,
  };
  if (config.reasoningEffort !== undefined && config.reasoningEffort !== "off") {
    body.reasoning_effort = config.reasoningEffort;
  }
  if (config.maxTokens !== undefined) body.max_tokens = config.maxTokens;
  if (config.temperature !== undefined) body.temperature = config.temperature;

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "text/event-stream, application/json",
  };
  if (config.apiKey.length > 0) {
    headers.Authorization = `Bearer ${config.apiKey}`;
  }

  const timeoutSignal = AbortSignal.timeout(config.requestTimeoutMs);
  const requestSignal = AbortSignal.any([signal, timeoutSignal]);
  const accumulator: StreamAccumulator = { content: "", calls: new Map(), finishReason: null };

  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: requestSignal,
    });

    if (!response.ok) {
      const text = (await response.text()).slice(0, 4000);
      let code: string | undefined;
      try {
        const parsed: unknown = JSON.parse(text);
        if (parsed !== null && typeof parsed === "object") {
          const errorRecord = (parsed as Record<string, unknown>).error;
          if (errorRecord !== null && typeof errorRecord === "object") {
            const record = errorRecord as Record<string, unknown>;
            if (typeof record.code === "string") code = record.code;
            else if (typeof record.type === "string") code = record.type;
          }
        }
      } catch {
        // The error body was not JSON.
      }
      throw new LlmError(
        `Model request failed with HTTP ${response.status}${text.trim().length > 0 ? `: ${text.trim()}` : ""}`,
        { status: response.status, ...(code === undefined ? {} : { code }) },
      );
    }

    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    if (!contentType.includes("text/event-stream")) {
      const text = await response.text();
      const payload = parseJsonPayload(text);
      await processStreamPayload(payload, accumulator, onDelta);
      return finalizeResult(accumulator);
    }

    if (response.body === null) {
      throw new LlmError("Model response had an empty body.");
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let done = false;

    const handleLine = async (rawLine: string): Promise<void> => {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (!line.startsWith("data:")) return;
      const data = line.slice(5).trimStart();
      if (data.length === 0) return;
      if (data === "[DONE]") {
        done = true;
        return;
      }
      let payload: unknown;
      try {
        payload = JSON.parse(data);
      } catch (error) {
        throw new LlmError(`Model stream sent invalid JSON: ${errorMessage(error)}`);
      }
      await processStreamPayload(payload, accumulator, onDelta);
    };

    while (!done) {
      const { value, done: streamDone } = await reader.read();
      if (streamDone) break;
      buffer += decoder.decode(value, { stream: true });
      while (!done) {
        const newlineAt = buffer.indexOf("\n");
        if (newlineAt < 0) break;
        const line = buffer.slice(0, newlineAt);
        buffer = buffer.slice(newlineAt + 1);
        await handleLine(line);
      }
    }
    buffer += decoder.decode();
    if (!done && buffer.trim().length > 0) {
      for (const line of buffer.split(/\r?\n/)) {
        if (line.trim().length > 0) await handleLine(line);
      }
    }
    if (done) {
      try {
        await reader.cancel();
      } catch {
        // The stream may already be closed.
      }
    }
    return finalizeResult(accumulator);
  } catch (error) {
    if (signal.aborted) throw abortError();
    if (timeoutSignal.aborted) {
      throw new LlmError(`Model request timed out after ${config.requestTimeoutMs} ms.`);
    }
    if (error instanceof LlmError) throw error;
    if (isAbortError(error)) throw abortError();
    throw new LlmError(`Model request failed: ${errorMessage(error)}`);
  }
}

export function toolCallsToWire(
  toolCalls: LlmToolCall[],
): WireToolCall[] {
  return toolCalls.map((call) => ({
    id: call.id,
    type: "function",
    function: { name: call.name, arguments: call.arguments },
  }));
}
