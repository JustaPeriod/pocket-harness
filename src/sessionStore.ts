import * as NodeCrypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import type { AgentEvent, ClientSystemPrompt, PlanItem, WireImage, WireMessage } from "./types.js";

export interface TranscriptEntry {
  id: string;
  role: "user" | "assistant" | "event";
  text: string;
  images?: WireImage[];
  event?: AgentEvent;
}

export interface CacheUsage {
  cachedPromptTokens?: number;
  cacheCreationTokens?: number;
  promptCacheHitTokens?: number;
  promptCacheMissTokens?: number;
}

export interface StoredCursor {
  id: string;
  messageId: string;
  liveAnchorMessageId?: string;
  endAnchorMessageId?: string;
}

export interface StoredSession {
  id: string;
  cwd: string;
  additionalDirectories: string[];
  createdAt: string;
  updatedAt: string;
  title?: string;
  clientSystemPrompt?: ClientSystemPrompt;
  model?: string;
  reasoningEffort?: string;
  fullAccess?: boolean;
  historySummary?: string;
  contextUsedTokens?: number;
  providerPromptTokens?: number;
  providerPromptMessageCount?: number;
  tokenEstimateRatio?: number;
  lastCacheUsage?: CacheUsage;
  todos?: PlanItem[];
  parentSessionId?: string;
  subagentParentSessionId?: string;
  childSessionIds?: string[];
  cursors?: StoredCursor[];
  providerResponseId?: string;
  providerResponseNextInputIndex?: number;
  messages: WireMessage[];
  archivedMessages?: WireMessage[];
  transcript: TranscriptEntry[];
}

export type SessionSummary = Omit<
  StoredSession,
  "messages" | "archivedMessages" | "transcript"
>;

export interface SessionStoreOptions {
  lockTimeoutMs?: number;
  lockStaleMs?: number;
  journalMaxBytes?: number;
  journalMaxRecords?: number;
  snapshotFsync?: boolean;
}

export class SessionNotFoundError extends Error {
  override readonly name = "SessionNotFoundError";
}

export class SessionConflictError extends Error {
  override readonly name = "SessionConflictError";
}

const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const SNAPSHOT_GENERATION_KEY = "__pocketHarnessGeneration";
const ARRAY_FIELDS = ["messages", "archivedMessages", "transcript"] as const;
type ArrayField = (typeof ARRAY_FIELDS)[number];

const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const DEFAULT_LOCK_STALE_MS = 30_000;
const DEFAULT_JOURNAL_MAX_BYTES = 256 * 1024;
const DEFAULT_JOURNAL_MAX_RECORDS = 200;
const LOCK_POLL_MS = 25;

interface ArrayFingerprints {
  messages: string[];
  archivedMessages: string[];
  transcript: string[];
}

interface JournalArrayPatch {
  append?: unknown[];
  dropFront?: number;
  replace?: unknown[];
}

interface JournalRecord {
  v: 1;
  g?: number;
  meta?: Record<string, unknown>;
  removed?: string[];
  arrays?: Partial<Record<ArrayField, JournalArrayPatch>>;
}

interface SessionCacheEntry {
  meta: Record<string, unknown>;
  fingerprints: ArrayFingerprints;
  signature: string;
  journalRecords: number;
  generation: number;
}

function isValidWireImage(value: unknown): value is WireImage {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { mimeType?: unknown }).mimeType === "string" &&
    typeof (value as { data?: unknown }).data === "string"
  );
}

function isValidTranscriptEntry(value: unknown): value is TranscriptEntry {
  if (value === null || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.id === "string" &&
    (entry.role === "user" || entry.role === "assistant" ||
      (entry.role === "event" && entry.event !== null && typeof entry.event === "object" &&
        typeof (entry.event as { type?: unknown }).type === "string")) &&
    typeof entry.text === "string" &&
    (entry.images === undefined ||
      (Array.isArray(entry.images) && entry.images.every(isValidWireImage)))
  );
}

function parseClientSystemPrompt(value: unknown): ClientSystemPrompt | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (
    (record.mode !== "append" && record.mode !== "override") ||
    typeof record.text !== "string" ||
    record.text.trim().length === 0
  ) {
    return undefined;
  }
  return { mode: record.mode, text: record.text };
}

function parseCacheUsage(value: unknown): CacheUsage | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const result: CacheUsage = {};
  for (const key of ["cachedPromptTokens", "cacheCreationTokens", "promptCacheHitTokens", "promptCacheMissTokens"] as const) {
    const count = record[key];
    if (typeof count === "number" && Number.isFinite(count) && count >= 0) {
      result[key] = count;
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function parseStoredSession(value: unknown): StoredSession {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Session file is not a JSON object.");
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record.id !== "string" ||
    typeof record.cwd !== "string" ||
    typeof record.createdAt !== "string" ||
    typeof record.updatedAt !== "string" ||
    !Array.isArray(record.messages) ||
    !Array.isArray(record.transcript) ||
    !record.transcript.every(isValidTranscriptEntry)
  ) {
    throw new Error("Session file is missing required fields.");
  }
  const additionalDirectories = Array.isArray(record.additionalDirectories)
    ? record.additionalDirectories.filter((entry): entry is string => typeof entry === "string")
    : [];
  return {
    id: record.id,
    cwd: record.cwd,
    additionalDirectories,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(typeof record.title === "string" ? { title: record.title } : {}),
    ...(parseClientSystemPrompt(record.clientSystemPrompt) === undefined
      ? {}
      : { clientSystemPrompt: parseClientSystemPrompt(record.clientSystemPrompt)! }),
    ...(typeof record.model === "string" && record.model.length > 0 ? { model: record.model } : {}),
    ...(typeof record.reasoningEffort === "string"
      ? { reasoningEffort: record.reasoningEffort }
      : {}),
    ...(typeof record.fullAccess === "boolean" ? { fullAccess: record.fullAccess } : {}),
    ...(typeof record.historySummary === "string" && record.historySummary.trim().length > 0
      ? { historySummary: record.historySummary }
      : {}),
    ...(typeof record.contextUsedTokens === "number" &&
    Number.isFinite(record.contextUsedTokens) &&
    record.contextUsedTokens >= 0
      ? { contextUsedTokens: Math.floor(record.contextUsedTokens) }
      : {}),
    ...(typeof record.providerPromptTokens === "number" &&
    Number.isFinite(record.providerPromptTokens) && record.providerPromptTokens >= 0
      ? { providerPromptTokens: record.providerPromptTokens }
      : {}),
    ...(typeof record.providerPromptMessageCount === "number" &&
    Number.isInteger(record.providerPromptMessageCount) && record.providerPromptMessageCount >= 0
      ? { providerPromptMessageCount: record.providerPromptMessageCount }
      : {}),
    ...(typeof record.tokenEstimateRatio === "number" &&
    Number.isFinite(record.tokenEstimateRatio) && record.tokenEstimateRatio > 0
      ? { tokenEstimateRatio: record.tokenEstimateRatio }
      : {}),
    ...(parseCacheUsage(record.lastCacheUsage) === undefined
      ? {}
      : { lastCacheUsage: parseCacheUsage(record.lastCacheUsage)! }),
    ...(Array.isArray(record.todos)
      ? {
          todos: record.todos.filter(
            (entry): entry is PlanItem =>
              entry !== null &&
              typeof entry === "object" &&
              typeof (entry as { content?: unknown }).content === "string" &&
              ["pending", "in_progress", "completed"].includes(
                String((entry as { status?: unknown }).status),
              ) &&
              ["high", "medium", "low"].includes(
                String((entry as { priority?: unknown }).priority),
              ),
          ),
        }
      : {}),
    ...(typeof record.parentSessionId === "string"
      ? { parentSessionId: record.parentSessionId }
      : {}),
    ...(typeof record.subagentParentSessionId === "string"
      ? { subagentParentSessionId: record.subagentParentSessionId }
      : {}),
    ...(Array.isArray(record.childSessionIds)
      ? {
          childSessionIds: record.childSessionIds.filter(
            (entry): entry is string => typeof entry === "string",
          ),
        }
      : {}),
    ...(Array.isArray(record.cursors) ? { cursors: record.cursors.filter((entry): entry is StoredCursor =>
      entry !== null && typeof entry === "object" && typeof entry.id === "string" && typeof entry.messageId === "string" &&
      (entry.liveAnchorMessageId === undefined || typeof entry.liveAnchorMessageId === "string") &&
      (entry.endAnchorMessageId === undefined || typeof entry.endAnchorMessageId === "string")) } : {}),
    ...(typeof record.providerResponseId === "string" &&
    record.providerResponseId.length > 0
      ? { providerResponseId: record.providerResponseId }
      : {}),
    ...(typeof record.providerResponseNextInputIndex === "number" &&
    Number.isInteger(record.providerResponseNextInputIndex) &&
    record.providerResponseNextInputIndex >= 0
      ? { providerResponseNextInputIndex: record.providerResponseNextInputIndex }
      : {}),
    messages: record.messages as WireMessage[],
    ...(Array.isArray(record.archivedMessages)
      ? { archivedMessages: record.archivedMessages as WireMessage[] }
      : {}),
    transcript: record.transcript,
  };
}

function metaFromSession(session: StoredSession): Record<string, unknown> {
  const meta: Record<string, unknown> = {
    id: session.id,
    cwd: session.cwd,
    additionalDirectories: session.additionalDirectories,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  };
  if (session.title !== undefined) meta.title = session.title;
  if (session.clientSystemPrompt !== undefined) meta.clientSystemPrompt = session.clientSystemPrompt;
  if (session.model !== undefined) meta.model = session.model;
  if (session.reasoningEffort !== undefined) meta.reasoningEffort = session.reasoningEffort;
  if (session.fullAccess !== undefined) meta.fullAccess = session.fullAccess;
  if (session.historySummary !== undefined) meta.historySummary = session.historySummary;
  if (session.contextUsedTokens !== undefined) meta.contextUsedTokens = session.contextUsedTokens;
  if (session.providerPromptTokens !== undefined) meta.providerPromptTokens = session.providerPromptTokens;
  if (session.providerPromptMessageCount !== undefined) meta.providerPromptMessageCount = session.providerPromptMessageCount;
  if (session.tokenEstimateRatio !== undefined) meta.tokenEstimateRatio = session.tokenEstimateRatio;
  if (session.lastCacheUsage !== undefined) meta.lastCacheUsage = session.lastCacheUsage;
  if (session.todos !== undefined) meta.todos = session.todos;
  if (session.parentSessionId !== undefined) meta.parentSessionId = session.parentSessionId;
  if (session.subagentParentSessionId !== undefined) meta.subagentParentSessionId = session.subagentParentSessionId;
  if (session.childSessionIds !== undefined) meta.childSessionIds = session.childSessionIds;
  if (session.cursors !== undefined) meta.cursors = session.cursors;
  if (session.providerResponseId !== undefined) meta.providerResponseId = session.providerResponseId;
  if (session.providerResponseNextInputIndex !== undefined) {
    meta.providerResponseNextInputIndex = session.providerResponseNextInputIndex;
  }
  return meta;
}

function summaryFromSession(session: StoredSession): SessionSummary {
  const {
    messages: _messages,
    archivedMessages: _archivedMessages,
    transcript: _transcript,
    ...summary
  } = session;
  return summary;
}

function parseSummaryFile(
  value: unknown,
  expectedId: string,
): { summary: SessionSummary; sourceSignature: string } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Session summary is not a JSON object.");
  }
  const record = value as Record<string, unknown>;
  if (typeof record.sourceSignature !== "string") {
    throw new Error("Session summary is missing its source signature.");
  }
  const parsed = parseStoredSession({
    ...record,
    messages: [],
    transcript: [],
  });
  if (parsed.id !== expectedId) {
    throw new Error("Session summary contains a different session id.");
  }
  return {
    summary: summaryFromSession(parsed),
    sourceSignature: record.sourceSignature,
  };
}

function itemFingerprint(value: unknown): string {
  let serialized: string;
  try {
    serialized = JSON.stringify(value) ?? String(value);
  } catch {
    serialized = String(value);
  }
  return NodeCrypto.createHash("sha256").update(serialized).digest("hex");
}

function fingerprintsFor(_field: ArrayField, items: readonly unknown[]): string[] {
  return items.map(itemFingerprint);
}

function computeFingerprints(session: StoredSession): ArrayFingerprints {
  return {
    messages: fingerprintsFor("messages", session.messages),
    archivedMessages: fingerprintsFor("archivedMessages", session.archivedMessages ?? []),
    transcript: fingerprintsFor("transcript", session.transcript),
  };
}

function commonPrefixSuffix(
  previousFingerprints: readonly string[],
  pattern: readonly string[],
): number {
  const patternLength = pattern.length;
  if (patternLength === 0 || previousFingerprints.length === 0) return 0;
  const prefixTable = new Array<number>(patternLength).fill(0);
  for (let index = 1; index < patternLength; index++) {
    let matched = prefixTable[index - 1]!;
    while (matched > 0 && pattern[index] !== pattern[matched]) {
      matched = prefixTable[matched - 1]!;
    }
    if (pattern[index] === pattern[matched]) matched += 1;
    prefixTable[index] = matched;
  }
  let matched = 0;
  let fullMatchAtEnd = false;
  for (let index = 0; index < previousFingerprints.length; index++) {
    const token = previousFingerprints[index]!;
    while (matched > 0 && pattern[matched] !== token) {
      matched = prefixTable[matched - 1]!;
    }
    if (pattern[matched] === token) matched += 1;
    if (matched === patternLength) {
      if (index === previousFingerprints.length - 1) fullMatchAtEnd = true;
      matched = prefixTable[matched - 1]!;
    }
  }
  return fullMatchAtEnd ? patternLength : matched;
}

function buildArrayPatch(
  previousFingerprints: readonly string[],
  nextItems: readonly unknown[],
  nextFingerprints: readonly string[],
): JournalArrayPatch | undefined {
  const previousLength = previousFingerprints.length;
  const nextLength = nextFingerprints.length;
  if (previousLength === 0 && nextLength === 0) return undefined;
  if (nextLength >= previousLength) {
    let prefixMatches = true;
    for (let index = 0; index < previousLength; index++) {
      if (previousFingerprints[index] !== nextFingerprints[index]) {
        prefixMatches = false;
        break;
      }
    }
    if (prefixMatches) {
      if (nextLength === previousLength) return undefined;
      return { append: nextItems.slice(previousLength).map((item) => item) };
    }
  }
  const remaining = Math.min(
    commonPrefixSuffix(previousFingerprints, nextFingerprints),
    previousLength - 1,
  );
  if (remaining > 0) {
    const patch: JournalArrayPatch = { dropFront: previousLength - remaining };
    if (nextLength > remaining) {
      patch.append = nextItems.slice(remaining).map((item) => item);
    }
    return patch;
  }
  return { replace: nextItems.map((item) => item) };
}

function buildJournalRecord(
  previousMeta: Record<string, unknown>,
  previousFingerprints: ArrayFingerprints,
  nextState: StoredSession,
  nextFingerprints: ArrayFingerprints,
): Omit<JournalRecord, "v"> | undefined {
  const nextMeta = metaFromSession(nextState);
  const meta: Record<string, unknown> = {};
  const removed: string[] = [];
  const metaKeys = new Set([...Object.keys(previousMeta), ...Object.keys(nextMeta)]);
  for (const key of metaKeys) {
    const hasPrevious = Object.hasOwn(previousMeta, key);
    const hasNext = Object.hasOwn(nextMeta, key);
    if (hasNext && (!hasPrevious || previousMeta[key] !== nextMeta[key])) {
      const previousValue = previousMeta[key];
      const nextValue = nextMeta[key];
      let equal = false;
      try {
        equal = JSON.stringify(previousValue) === JSON.stringify(nextValue);
      } catch {
        equal = false;
      }
      if (!equal) meta[key] = nextValue;
    } else if (hasPrevious && !hasNext) {
      removed.push(key);
    }
  }
  const arrays: Partial<Record<ArrayField, JournalArrayPatch>> = {};
  for (const field of ARRAY_FIELDS) {
    const nextItems =
      field === "messages"
        ? nextState.messages
        : field === "transcript"
          ? nextState.transcript
          : (nextState.archivedMessages ?? []);
    const patch = buildArrayPatch(
      previousFingerprints[field],
      nextItems,
      nextFingerprints[field],
    );
    if (patch !== undefined) arrays[field] = patch;
  }
  const result: Omit<JournalRecord, "v"> = {};
  if (Object.keys(meta).length > 0) result.meta = meta;
  if (removed.length > 0) result.removed = removed;
  if (Object.keys(arrays).length > 0) result.arrays = arrays;
  if (result.meta === undefined && result.removed === undefined && result.arrays === undefined) {
    return undefined;
  }
  return result;
}

function applyJournalRecord(state: StoredSession, record: JournalRecord): void {
  const asRecord = state as unknown as Record<string, unknown>;
  if (record.meta !== undefined) {
    for (const [key, value] of Object.entries(record.meta)) {
      asRecord[key] = value;
    }
  }
  if (record.removed !== undefined) {
    for (const key of record.removed) delete asRecord[key];
  }
  if (record.arrays === undefined) return;
  for (const field of ARRAY_FIELDS) {
    const patch = record.arrays[field];
    if (patch === undefined) continue;
    if (patch.replace !== undefined) {
      asRecord[field] = patch.replace.map((item) => item);
      continue;
    }
    let items: unknown[] =
      field === "messages"
        ? [...state.messages]
        : field === "transcript"
          ? [...state.transcript]
          : [...(state.archivedMessages ?? [])];
    if (patch.dropFront !== undefined && patch.dropFront > 0) {
      items = items.slice(patch.dropFront);
    }
    if (patch.append !== undefined) {
      items = [...items, ...patch.append];
    }
    asRecord[field] = items;
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function isLockStale(lockPath: string, staleMs: number): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(lockPath);
  } catch {
    return false;
  }
  const now = Date.now();
  const mtimeAge = now - stat.mtimeMs;
  if (mtimeAge > staleMs) return true;
  let createdAt: number | undefined;
  let pid: number | undefined;
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
      const record = raw as Record<string, unknown>;
      if (typeof record.createdAt === "number" && Number.isFinite(record.createdAt)) {
        createdAt = record.createdAt;
      }
      if (typeof record.pid === "number" && Number.isInteger(record.pid) && record.pid > 0) {
        pid = record.pid;
      }
    }
  } catch {
    return false;
  }
  if (createdAt !== undefined && now - createdAt > staleMs) return true;
  if (pid !== undefined && !isProcessAlive(pid)) return true;
  return false;
}

function acquireLockSync(
  lockPath: string,
  options: { lockTimeoutMs: number; lockStaleMs: number },
): () => void {
  const startedAt = Date.now();
  while (true) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      try {
        fs.writeFileSync(
          fd,
          JSON.stringify({ pid: process.pid, createdAt: Date.now() }),
          "utf8",
        );
      } finally {
        fs.closeSync(fd);
      }
      return () => {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // The lock may already be gone.
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (isLockStale(lockPath, options.lockStaleMs)) {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // Another process may have removed the stale lock.
        }
        continue;
      }
      if (Date.now() - startedAt >= options.lockTimeoutMs) {
        throw new Error(`Timed out waiting for session lock ${lockPath}.`);
      }
      sleepSync(LOCK_POLL_MS);
    }
  }
}

function writeSnapshotAtomic(
  filePath: string,
  session: StoredSession,
  fsync: boolean,
  generation: number,
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now().toString(36)}.tmp`;
  const text = JSON.stringify({ ...session, [SNAPSHOT_GENERATION_KEY]: generation }, null, 2);
  if (fsync) {
    const fd = fs.openSync(tempPath, "w");
    try {
      fs.writeFileSync(fd, text, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } else {
    fs.writeFileSync(tempPath, text, "utf8");
    try {
      fs.renameSync(tempPath, filePath);
    } catch {
      fs.writeFileSync(filePath, text, "utf8");
      try {
        fs.unlinkSync(tempPath);
      } catch {
        // The temp file may already be gone.
      }
    }
    return;
  }
  try {
    fs.renameSync(tempPath, filePath);
  } catch {
    fs.writeFileSync(filePath, text, "utf8");
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // The temp file may already be gone.
    }
  }
}

function appendJournalRecord(journalPath: string, line: string): void {
  try {
    const stat = fs.statSync(journalPath);
    if (stat.size > 0) {
      const fd = fs.openSync(journalPath, "r+");
      try {
        const lastByte = Buffer.alloc(1);
        fs.readSync(fd, lastByte, 0, 1, stat.size - 1);
        if (lastByte[0] !== 0x0a) {
          fs.writeSync(fd, Buffer.from("\n"), 0, 1, stat.size);
        }
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  fs.appendFileSync(journalPath, line, "utf8");
}

export class SessionStore {
  private readonly sessionsDir: string;
  private readonly lockTimeoutMs: number;
  private readonly lockStaleMs: number;
  private readonly journalMaxBytes: number;
  private readonly journalMaxRecords: number;
  private readonly snapshotFsync: boolean;
  private readonly cache = new Map<string, SessionCacheEntry>();

  constructor(dataDir: string, options: SessionStoreOptions = {}) {
    this.sessionsDir = path.join(dataDir, "sessions");
    this.lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
    this.lockStaleMs = options.lockStaleMs ?? DEFAULT_LOCK_STALE_MS;
    this.journalMaxBytes = options.journalMaxBytes ?? DEFAULT_JOURNAL_MAX_BYTES;
    this.journalMaxRecords = options.journalMaxRecords ?? DEFAULT_JOURNAL_MAX_RECORDS;
    this.snapshotFsync = options.snapshotFsync ?? true;
  }

  private snapshotPath(id: string): string {
    return path.join(this.sessionsDir, `${id}.json`);
  }

  private journalPath(id: string): string {
    return path.join(this.sessionsDir, `${id}.jsonl`);
  }

  private summaryPath(id: string): string {
    return path.join(this.sessionsDir, `${id}.json.meta`);
  }

  private lockPath(id: string): string {
    return path.join(this.sessionsDir, `${id}.json.lock`);
  }

  private cursorPath(id: string, cursorId: string): string {
    if (!SESSION_ID_PATTERN.test(id) || !SESSION_ID_PATTERN.test(cursorId)) throw new Error("Invalid session or cursor id.");
    return path.join(this.sessionsDir, `${id}.cursors`, `${cursorId}.json`);
  }

  saveCursor(id: string, cursorId: string, checkpoint: unknown): void {
    const target = this.cursorPath(id, cursorId);
    this.withLock(id, () => {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const temp = `${target}.${NodeCrypto.randomUUID()}.tmp`;
      try {
        fs.writeFileSync(temp, JSON.stringify(checkpoint), { encoding: "utf8", mode: 0o600 });
        fs.renameSync(temp, target);
      } finally {
        try { fs.unlinkSync(temp); } catch { /* Renamed or never created. */ }
      }
    });
  }

  loadCursor(id: string, cursorId: string): unknown {
    return JSON.parse(fs.readFileSync(this.cursorPath(id, cursorId), "utf8")) as unknown;
  }

  deleteCursor(id: string, cursorId: string): void {
    try { fs.unlinkSync(this.cursorPath(id, cursorId)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }

  private writeSummary(id: string, session: StoredSession, sourceSignature: string): void {
    try {
      const target = this.summaryPath(id);
      const tempPath = `${target}.${process.pid}.${NodeCrypto.randomUUID()}.tmp`;
      const text = JSON.stringify(
        { ...summaryFromSession(session), sourceSignature },
        null,
        2,
      );
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(tempPath, text, "utf8");
      try {
        fs.renameSync(tempPath, target);
      } catch {
        fs.writeFileSync(target, text, "utf8");
        try {
          fs.unlinkSync(tempPath);
        } catch {
          // The temp file may already be gone.
        }
      }
    } catch {
      // The summary is an index; listing falls back to the session snapshot if it cannot be written.
    }
  }

  private readSummary(id: string): SessionSummary {
    const signature = this.fileSignature(id);
    try {
      const raw: unknown = JSON.parse(fs.readFileSync(this.summaryPath(id), "utf8"));
      const parsed = parseSummaryFile(raw, id);
      if (parsed.sourceSignature === signature) return parsed.summary;
    } catch {
      // Missing or stale summary; rebuild it from the snapshot and journal below.
    }
    const result = this.readCompositeLocked(id, false);
    const summary = summaryFromSession(result.state);
    this.writeSummary(id, result.state, result.signature);
    return summary;
  }

  private withLock<T>(id: string, fn: () => T): T {
    fs.mkdirSync(this.sessionsDir, { recursive: true });
    const release = acquireLockSync(this.lockPath(id), {
      lockTimeoutMs: this.lockTimeoutMs,
      lockStaleMs: this.lockStaleMs,
    });
    try {
      return fn();
    } finally {
      release();
    }
  }

  private fileSignature(id: string): string {
    const snapshotPath = this.snapshotPath(id);
    const journalPath = this.journalPath(id);
    const snapshotStat = fs.statSync(snapshotPath);
    let journalPart = "missing";
    try {
      const journalStat = fs.statSync(journalPath);
      journalPart = `${journalStat.size}:${journalStat.mtimeMs}`;
    } catch {
      // No journal yet.
    }
    return `${snapshotStat.size}:${snapshotStat.mtimeMs}|${journalPart}`;
  }

  private remember(
    id: string,
    state: StoredSession,
    signature: string,
    fingerprints: ArrayFingerprints,
    journalRecords: number,
    generation: number,
  ): void {
    this.cache.set(id, {
      meta: structuredClone(metaFromSession(state)),
      fingerprints,
      signature,
      journalRecords,
      generation,
    });
  }

  private readCompositeLocked(
    id: string,
    repairJournal = true,
  ): {
    state: StoredSession;
    fingerprints: ArrayFingerprints;
    signature: string;
    journalRecords: number;
    generation: number;
  } {
    const snapshotPath = this.snapshotPath(id);
    let text: string;
    try {
      text = fs.readFileSync(snapshotPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new SessionNotFoundError(`Unknown session: ${id}`);
      }
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new Error(
        `Session ${id} is corrupt: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const rawGeneration =
      parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)[SNAPSHOT_GENERATION_KEY]
        : undefined;
    const generation =
      typeof rawGeneration === "number" && Number.isInteger(rawGeneration) && rawGeneration >= 0
        ? rawGeneration
        : 0;
    let base = parseStoredSession(parsed);
    if (base.id !== id) {
      throw new Error(`Session file ${snapshotPath} contains a different session id.`);
    }
    let journalRecords = 0;
    const journalPath = this.journalPath(id);
    let journalText: string | undefined;
    try {
      journalText = fs.readFileSync(journalPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (journalText !== undefined && journalText.length > 0) {
      const lines = journalText.split(/\r?\n/u);
      const validLines: string[] = [];
      let rewriteJournal = journalText.includes("\r") || !journalText.endsWith("\n");
      for (const line of lines) {
        if (line.trim().length === 0) continue;
        let record: unknown;
        try {
          record = JSON.parse(line);
        } catch {
          // Discard a partial trailing line from an interrupted append.
          rewriteJournal = true;
          break;
        }
        if (
          record === null ||
          typeof record !== "object" ||
          Array.isArray(record) ||
          (record as { v?: unknown }).v !== 1
        ) {
          rewriteJournal = true;
          break;
        }
        const journalRecord = record as JournalRecord;
        const recordGeneration =
          typeof journalRecord.g === "number" &&
          Number.isInteger(journalRecord.g) &&
          journalRecord.g >= 0
            ? journalRecord.g
            : 0;
        if (recordGeneration < generation) {
          // A crash during compaction can leave stale pre-snapshot records behind.
          rewriteJournal = true;
          continue;
        }
        if (recordGeneration > generation) {
          rewriteJournal = true;
          break;
        }
        applyJournalRecord(base, journalRecord);
        journalRecords += 1;
        validLines.push(JSON.stringify(journalRecord));
      }
      if (rewriteJournal && repairJournal) {
        const repaired = validLines.length > 0 ? `${validLines.join("\n")}\n` : "";
        fs.writeFileSync(journalPath, repaired, "utf8");
      }
      base = parseStoredSession(base);
    }
    const state = base;
    return {
      state,
      fingerprints: computeFingerprints(state),
      signature: this.fileSignature(id),
      journalRecords,
      generation,
    };
  }

  load(id: string): StoredSession {
    if (!SESSION_ID_PATTERN.test(id)) {
      throw new SessionNotFoundError(`Unknown session: ${id}`);
    }
    return this.withLock(id, () => {
      const result = this.readCompositeLocked(id);
      this.writeSummary(id, result.state, result.signature);
      this.remember(
        id,
        result.state,
        result.signature,
        result.fingerprints,
        result.journalRecords,
        result.generation,
      );
      return result.state;
    });
  }

  list(): SessionSummary[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.sessionsDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const sessions: SessionSummary[] = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const id = name.slice(0, -5);
      if (!SESSION_ID_PATTERN.test(id)) continue;
      try {
        sessions.push(this.readSummary(id));
      } catch {
        // Skip corrupt or unreadable session files instead of failing the list.
      }
    }
    sessions.sort((left, right) => {
      const updated = right.updatedAt.localeCompare(left.updatedAt);
      if (updated !== 0) return updated;
      return left.id.localeCompare(right.id);
    });
    return sessions;
  }

  deleteSubagentSessions(parentId: string, retainedIds: ReadonlySet<string> = new Set()): void {
    if (!SESSION_ID_PATTERN.test(parentId)) return;
    for (const child of this.list()) {
      if (child.subagentParentSessionId === parentId && !retainedIds.has(child.id)) {
        this.delete(child.id);
      }
    }
  }

  delete(id: string): boolean {
    if (!SESSION_ID_PATTERN.test(id)) return false;
    if (!fs.existsSync(this.sessionsDir)) return false;
    return this.withLock(id, () => {
      let removed = false;
      try {
        fs.unlinkSync(this.snapshotPath(id));
        removed = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      try {
        fs.unlinkSync(this.journalPath(id));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      try {
        fs.unlinkSync(this.summaryPath(id));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      // id was validated above; the directory is confined to this session.
      fs.rmSync(path.join(this.sessionsDir, `${id}.cursors`), { recursive: true, force: true });
      this.cache.delete(id);
      return removed;
    });
  }

  save(session: StoredSession): void {
    if (!SESSION_ID_PATTERN.test(session.id)) {
      throw new Error(`Invalid session id: ${session.id}`);
    }
    const id = session.id;
    this.withLock(id, () => {
      const snapshotPath = this.snapshotPath(id);
      const journalPath = this.journalPath(id);
      const snapshotExists = fs.existsSync(snapshotPath);
      if (!snapshotExists) {
        const generation = 1;
        writeSnapshotAtomic(snapshotPath, session, this.snapshotFsync, generation);
        try {
          fs.unlinkSync(journalPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        const signature = this.fileSignature(id);
        this.writeSummary(id, session, signature);
        this.remember(
          id,
          session,
          signature,
          computeFingerprints(session),
          0,
          generation,
        );
        return;
      }
      let entry = this.cache.get(id);
      if (entry === undefined) {
        const loaded = this.readCompositeLocked(id);
        entry = {
          meta: structuredClone(metaFromSession(loaded.state)),
          fingerprints: loaded.fingerprints,
          signature: loaded.signature,
          journalRecords: loaded.journalRecords,
          generation: loaded.generation,
        };
        this.cache.set(id, entry);
      }
      const currentSignature = this.fileSignature(id);
      if (entry.signature !== currentSignature) {
        throw new SessionConflictError(
          `Session ${id} changed on disk since it was loaded. Reload it before saving again.`,
        );
      }
      const nextFingerprints = computeFingerprints(session);
      const diff = buildJournalRecord(
        entry.meta,
        entry.fingerprints,
        session,
        nextFingerprints,
      );
      if (diff === undefined) {
        this.writeSummary(id, session, currentSignature);
        return;
      }
      const record: JournalRecord = { v: 1, g: entry.generation, ...diff };
      appendJournalRecord(journalPath, `${JSON.stringify(record)}\n`);
      const records = entry.journalRecords + 1;
      let journalStat: fs.Stats | undefined;
      try {
        journalStat = fs.statSync(journalPath);
      } catch {
        journalStat = undefined;
      }
      const shouldCompact =
        records >= this.journalMaxRecords ||
        (journalStat !== undefined && journalStat.size >= this.journalMaxBytes);
      if (shouldCompact) {
        const nextGeneration = entry.generation + 1;
        writeSnapshotAtomic(snapshotPath, session, this.snapshotFsync, nextGeneration);
        try {
          fs.unlinkSync(journalPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        const signature = this.fileSignature(id);
        this.writeSummary(id, session, signature);
        this.remember(
          id,
          session,
          signature,
          nextFingerprints,
          0,
          nextGeneration,
        );
        return;
      }
      const signature = this.fileSignature(id);
      this.writeSummary(id, session, signature);
      this.remember(
        id,
        session,
        signature,
        nextFingerprints,
        records,
        entry.generation,
      );
    });
  }
}
