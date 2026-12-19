import * as NodeCrypto from "node:crypto";

import { truncateMiddle } from "./tools.js";
import type {
  ToolDefinition,
  WireContent,
  WireContentPart,
  WireImage,
  WireMessage,
} from "./types.js";

export function wireContentText(content: WireContent): string {
  if (typeof content === "string") return content;
  if (content === null) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (part.type === "text") parts.push(part.text);
    else if (part.type === "image") parts.push(`[image attachment: ${part.mimeType}]`);
    else if (part.type === "audio") parts.push(`[audio attachment: ${part.mimeType}]`);
    else parts.push(`[file attachment: ${part.filename}, ${part.mimeType}]`);
  }
  return parts.join("\n");
}

export function wireContentImages(content: WireContent): WireImage[] {
  if (!Array.isArray(content)) return [];
  return content
    .filter((part): part is Extract<WireContentPart, { type: "image" }> => part.type === "image")
    .map((part) => ({ mimeType: part.mimeType, data: part.data }));
}

export const DEFAULT_CONTEXT_WINDOW = 128_000;
export const DEFAULT_RESERVE_MIN_TOKENS = 16_384;
export const DEFAULT_RESERVE_SHARE = 0.15;
export const DEFAULT_KEEP_SHARE = 1 / 16;
export const PRUNE_PROTECT_TOKENS = 40_000;
export const PRUNE_MIN_SAVING_TOKENS = 200;
export const TRANSCRIPT_CLIP_CHARS = 2_000;
export const PRECOMPUTE_MARGIN_SHARE = 0.05;
export const PRECOMPUTE_MARGIN_MIN_TOKENS = 1_000;
export const MAX_ARCHIVED_IMAGE_CHARS = 64 * 1024;
export const MAX_ARCHIVED_IMAGE_TOTAL_CHARS = 512 * 1024;
export const DEFAULT_ARCHIVED_MESSAGE_LIMIT = 200;

export const COMPACTION_SYSTEM_PROMPT = [
  "You maintain a concise but complete working summary of a coding-agent conversation.",
  "Fold the supplied conversation and grounding facts into the existing summary when one is present.",
  "Preserve the user's goals and constraints, files inspected or changed with paths, key code findings, commands and test results, decisions, errors, and unresolved work.",
  "Keep concrete identifiers, URLs, tool names, and numbers. Do not invent details. Do not call tools.",
  "Return only the updated summary as Markdown with these sections, omitting empty sections:",
  "## Goals and constraints",
  "## Files and workspace",
  "## Changes made",
  "## Commands and verification",
  "## Decisions and findings",
  "## Open work",
].join("\n");

export type CompactBuffer = number | string;

export type CompactionTranscriptLevel =
  | "full"
  | "outputs_clipped"
  | "outputs_removed"
  | "user_only"
  | "omitted";

const TRANSCRIPT_LEVELS: readonly CompactionTranscriptLevel[] = [
  "full",
  "outputs_clipped",
  "outputs_removed",
  "user_only",
  "omitted",
];

export function effectiveContextWindow(
  configContextWindow: number | undefined,
  sessionContextWindow: number | undefined,
): number {
  return configContextWindow ?? sessionContextWindow ?? DEFAULT_CONTEXT_WINDOW;
}

export function resolveCompactionReserve(
  contextWindow: number,
  compactBuffer: CompactBuffer | undefined,
  maxOutputTokens: number | undefined,
): number {
  const outputRoom = Math.max(0, maxOutputTokens ?? 0);
  let reserve: number;
  if (typeof compactBuffer === "number") {
    reserve = Math.max(compactBuffer, outputRoom);
  } else if (typeof compactBuffer === "string") {
    const percent = Number(compactBuffer.replace(/%$/u, ""));
    reserve = Math.max(Math.floor((contextWindow * percent) / 100), outputRoom);
  } else {
    reserve = Math.max(
      Math.floor(contextWindow * DEFAULT_RESERVE_SHARE),
      DEFAULT_RESERVE_MIN_TOKENS,
      outputRoom,
    );
  }
  return Math.min(Math.max(1, reserve), Math.max(1, contextWindow - 1));
}

export function compactionThreshold(contextWindow: number, reserveTokens: number): number {
  return Math.max(1, contextWindow - reserveTokens);
}

export function resolvePrecomputeTrigger(contextWindow: number, threshold: number): number {
  const margin = Math.max(
    PRECOMPUTE_MARGIN_MIN_TOKENS,
    Math.floor(contextWindow * PRECOMPUTE_MARGIN_SHARE),
  );
  return Math.max(1, threshold - margin);
}

export function resolveKeepRecentTokens(
  contextWindow: number,
  configured: CompactBuffer | undefined,
): number {
  let requested: number;
  if (typeof configured === "number") {
    requested = configured;
  } else if (typeof configured === "string") {
    const percent = Number(configured.replace(/%$/u, ""));
    requested = Math.floor((contextWindow * percent) / 100);
  } else {
    requested = Math.floor(contextWindow * DEFAULT_KEEP_SHARE);
  }
  return Math.max(0, Math.min(requested, Math.max(0, contextWindow - 1)));
}

export function resolveSummaryMaxTokens(
  contextWindow: number,
  keepRecentTokens: number,
  configured: CompactBuffer | undefined,
): number {
  const cap =
    keepRecentTokens > 0
      ? Math.max(1, Math.floor(keepRecentTokens / 2))
      : Math.max(1, Math.floor(contextWindow / 32));
  if (configured === undefined) return cap;
  const requested =
    typeof configured === "string"
      ? Math.max(1, Math.floor((contextWindow * Number(configured.replace(/%$/u, ""))) / 100))
      : configured;
  return Math.max(1, Math.min(requested, cap));
}

export function estimateTokens(text: string): number {
  if (text.length === 0) return 0;
  return Math.ceil(text.length / 4);
}

function estimateAttachmentTokens(
  part: Extract<WireContentPart, { type: "image" | "audio" | "file" }>,
  scale: number,
): number {
  if (part.type === "image") return 1_500;
  const decodedBytes = Math.floor((part.data.length * 3) / 4);
  if (part.type === "audio") {
    return Math.ceil(Math.max(1_500, Math.ceil(decodedBytes / 500)) * scale);
  }
  const mime = part.mimeType.split(";", 1)[0]!.trim().toLowerCase();
  const isTextLike =
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime === "application/xml";
  const bytesPerToken = isTextLike ? 4 : 16;
  return Math.ceil(Math.max(1_500, Math.ceil(decodedBytes / bytesPerToken)) * scale);
}

export function estimateMessageTokens(message: WireMessage, tokenScale = 1): number {
  const scale = Number.isFinite(tokenScale) && tokenScale > 0 ? tokenScale : 1;
  let chars = 16;
  let attachmentTokens = 0;
  if (typeof message.content === "string") {
    chars += message.content.length;
  } else if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (part.type === "text") chars += part.text.length;
      else attachmentTokens += estimateAttachmentTokens(part, scale);
    }
  }
  if (message.tool_calls !== undefined) {
    for (const call of message.tool_calls) {
      chars += call.function.name.length + call.function.arguments.length + 24;
    }
  }
  if (message.reasoning_items !== undefined) {
    chars += JSON.stringify(message.reasoning_items).length;
  }
  return Math.ceil((chars / 4) * scale) + attachmentTokens + 4;
}

export function withConversationSummary(
  systemPrompt: string,
  historySummary: string | undefined,
): string {
  const summary = historySummary?.trim();
  if (summary === undefined || summary.length === 0) return systemPrompt;
  return `${systemPrompt}\n\nSummary of earlier conversation (older messages were compacted to save context):\n${summary}`;
}

export function estimateRequestTokens(
  systemPrompt: string,
  historySummary: string | undefined,
  messages: readonly WireMessage[],
  tools: readonly ToolDefinition[],
): number {
  let tokens =
    estimateTokens(withConversationSummary(systemPrompt, historySummary)) +
    estimateTokens(JSON.stringify(tools)) +
    16;
  for (const message of messages) {
    tokens += estimateMessageTokens(message);
  }
  return tokens;
}

function archivedImageMarker(mimeType: string, data: string, kind: "image" | "audio" | "file"): string {
  const bytes = Math.floor((data.length * 3) / 4);
  const digest = NodeCrypto.createHash("sha256").update(data).digest("hex").slice(0, 16);
  return `[Archived ${kind} omitted to bound session file size: ${mimeType}, ${data.length} base64 chars (about ${bytes} bytes), sha256: ${digest}]`;
}

function compactMessageArchivedImages(
  message: WireMessage,
  budget: { remainingChars: number },
  cloneUnchanged: boolean,
): { message: WireMessage; changed: boolean } {
  const content = message.content;
  if (!Array.isArray(content)) {
    return { message: cloneUnchanged ? { ...message } : message, changed: false };
  }
  let changed = false;
  const parts: WireContentPart[] = content.map((part) => {
    if (part.type === "text") return part;
    if (
      part.data.length <= MAX_ARCHIVED_IMAGE_CHARS &&
      part.data.length <= budget.remainingChars
    ) {
      budget.remainingChars -= part.data.length;
      return part;
    }
    changed = true;
    return {
      type: "text" as const,
      text: archivedImageMarker(part.mimeType, part.data, part.type),
    };
  });
  if (!changed && !cloneUnchanged) return { message, changed: false };
  return { message: { ...message, content: parts }, changed };
}

export function archivedImageChars(messages: readonly WireMessage[]): number {
  let total = 0;
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type !== "text") total += part.data.length;
    }
  }
  return total;
}

export function archiveMessagesForStorage(
  existing: readonly WireMessage[],
  incoming: readonly WireMessage[],
): WireMessage[] {
  const budget = {
    remainingChars: Math.max(0, MAX_ARCHIVED_IMAGE_TOTAL_CHARS - archivedImageChars(existing)),
  };
  return incoming.map(
    (message) => compactMessageArchivedImages(message, budget, true).message,
  );
}

export function compactArchivedImagePayloads(
  messages: readonly WireMessage[],
): { messages: WireMessage[]; changed: boolean } {
  const budget = { remainingChars: MAX_ARCHIVED_IMAGE_TOTAL_CHARS };
  let changed = false;
  const compacted = messages.map((message) => {
    const result = compactMessageArchivedImages(message, budget, false);
    if (result.changed) changed = true;
    return result.message;
  });
  return { messages: compacted, changed };
}

export function trimArchivedMessages(messages: WireMessage[], limit: number): boolean {
  const maximum = Math.max(1, Math.floor(limit));
  if (messages.length <= maximum) return false;
  messages.splice(0, messages.length - maximum);
  return true;
}

export function splitCompletedHistory(
  messages: readonly WireMessage[],
  keepRecentTokens: number,
): { older: WireMessage[]; recent: WireMessage[] } {
  if (messages.length === 0) return { older: [], recent: [] };
  const turnStarts: number[] = [];
  for (let index = 0; index < messages.length; index++) {
    if (messages[index]!.role === "user" && messages[index]!.origin !== "tool") turnStarts.push(index);
  }
  if (turnStarts.length === 0 || keepRecentTokens <= 0) {
    return { older: [...messages], recent: [] };
  }
  let recentStart = messages.length;
  let tailTokens = 0;
  for (let turn = turnStarts.length - 1; turn >= 0; turn--) {
    const start = turnStarts[turn]!;
    const end = turn + 1 < turnStarts.length ? turnStarts[turn + 1]! : messages.length;
    let turnTokens = 0;
    for (let index = start; index < end; index++) {
      turnTokens += estimateMessageTokens(messages[index]!);
    }
    if (tailTokens + turnTokens <= keepRecentTokens) {
      tailTokens += turnTokens;
      recentStart = start;
    } else {
      break;
    }
  }
  return {
    older: messages.slice(0, recentStart),
    recent: messages.slice(recentStart),
  };
}

export function serializeTranscriptLevel(
  messages: readonly WireMessage[],
  level: CompactionTranscriptLevel,
): string {
  if (level === "omitted") return "[Earlier conversation omitted from the summary request.]";
  const parts: string[] = [];
  const toolNames = new Map<string, string>();
  for (const message of messages) {
    const textContent = wireContentText(message.content);
    const imageCount = wireContentImages(message.content).length;
    const withImageNote =
      imageCount > 0 ? `${textContent}${textContent.length > 0 ? "\n" : ""}[${imageCount} image attachment(s)]` : textContent;
    if (message.role === "user") {
      const text =
        level === "user_only"
          ? truncateMiddle(withImageNote, TRANSCRIPT_CLIP_CHARS)
          : withImageNote;
      parts.push(`User:\n${text}`);
      continue;
    }
    if (message.role === "assistant") {
      if (level === "user_only") continue;
      const content = textContent.trim();
      const calls: string[] = [];
      for (const call of message.tool_calls ?? []) {
        toolNames.set(call.id, call.function.name);
        const args =
          level === "full"
            ? call.function.arguments
            : truncateMiddle(call.function.arguments, TRANSCRIPT_CLIP_CHARS);
        calls.push(`${call.function.name}(${args})`);
      }
      const sections: string[] = [];
      if (content.length > 0) sections.push(content);
      if (calls.length > 0) sections.push(`[called tools]\n${calls.join("\n")}`);
      if (sections.length > 0) parts.push(`Assistant:\n${sections.join("\n")}`);
      continue;
    }
    if (message.role === "tool") {
      if (level === "user_only") continue;
      const toolName =
        message.tool_call_id === undefined
          ? "unknown"
          : (toolNames.get(message.tool_call_id) ?? message.tool_call_id);
      if (level === "outputs_removed") {
        parts.push(`Tool result (${toolName}): [tool output omitted]`);
        continue;
      }
      const output =
        level === "full"
          ? withImageNote
          : truncateMiddle(withImageNote, TRANSCRIPT_CLIP_CHARS);
      parts.push(`Tool result (${toolName}):\n${output}`);
    }
  }
  return parts.join("\n\n");
}

export function selectCompactionTranscript(
  messages: readonly WireMessage[],
  existingSummary: string | undefined,
  instructions: string | undefined,
  contextWindow: number,
  summaryMaxTokens: number,
  transcriptTokenLimit?: number,
): { text: string; level: CompactionTranscriptLevel } {
  const fixedTokens =
    estimateTokens(COMPACTION_SYSTEM_PROMPT) +
    estimateTokens(existingSummary ?? "") +
    estimateTokens(instructions ?? "") +
    256;
  const budget = Math.min(
    Math.max(64, contextWindow - summaryMaxTokens - fixedTokens),
    transcriptTokenLimit ?? Number.POSITIVE_INFINITY,
  );
  for (const level of TRANSCRIPT_LEVELS) {
    if (level === "omitted") break;
    const text = serializeTranscriptLevel(messages, level);
    if (estimateTokens(text) <= budget) return { text, level };
  }
  return {
    text: "[Earlier conversation omitted because the transcript exceeded the summarizer context budget.]",
    level: "omitted",
  };
}

export function collectGroundingFacts(messages: readonly WireMessage[]): string[] {
  const facts: string[] = [];
  const seen = new Set<string>();
  const add = (fact: string): void => {
    if (facts.length >= 80 || facts.join("\n").length > 10_000) return;
    if (seen.has(fact)) return;
    seen.add(fact);
    facts.push(fact);
  };
  for (const message of messages) {
    if (message.role !== "assistant" || message.tool_calls === undefined) continue;
    for (const call of message.tool_calls) {
      let args: Record<string, unknown> | undefined;
      try {
        const parsed: unknown = JSON.parse(call.function.arguments);
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
          args = parsed as Record<string, unknown>;
        }
      } catch {
        args = undefined;
      }
      if (args === undefined) continue;
      const pathValue =
        typeof args.path === "string"
          ? args.path
          : typeof args.filePath === "string"
            ? args.filePath
            : typeof args.file_path === "string"
              ? args.file_path
              : undefined;
      if (pathValue !== undefined && pathValue.trim().length > 0) {
        add(`${call.function.name}: ${pathValue.trim()}`);
      }
      if (typeof args.command === "string" && args.command.trim().length > 0) {
        const command = args.command.replace(/\s+/gu, " ").trim();
        add(`${call.function.name}: ${truncateMiddle(command, 240)}`);
      }
    }
  }
  return facts;
}

export function buildCompactionUserMessage(input: {
  existingSummary: string | undefined;
  transcriptText: string;
  transcriptLevel: CompactionTranscriptLevel;
  instructions?: string;
  groundingFacts: readonly string[];
}): string {
  const sections: string[] = [];
  const previous = input.existingSummary?.trim();
  if (previous !== undefined && previous.length > 0) {
    sections.push(`Existing summary:\n${previous}`);
  }
  if (input.groundingFacts.length > 0) {
    sections.push(
      `Grounding facts extracted from tool calls (treat as accurate):\n${input.groundingFacts.map((fact) => `- ${fact}`).join("\n")}`,
    );
  }
  sections.push(
    `Conversation transcript (detail level: ${input.transcriptLevel}):\n${input.transcriptText}`,
  );
  const extra = input.instructions?.trim();
  if (extra !== undefined && extra.length > 0) {
    sections.push(`Additional details the user wants preserved:\n${extra}`);
  }
  return sections.join("\n\n");
}
