import * as fs from "node:fs";
import * as path from "node:path";

import type { ClientSystemPrompt, PlanItem, WireImage, WireMessage } from "./types.js";

export interface TranscriptEntry {
  id: string;
  role: "user" | "assistant";
  text: string;
  images?: WireImage[];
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
  historySummary?: string;
  contextUsedTokens?: number;
  todos?: PlanItem[];
  parentSessionId?: string;
  childSessionIds?: string[];
  providerResponseId?: string;
  providerResponseNextInputIndex?: number;
  messages: WireMessage[];
  archivedMessages?: WireMessage[];
  transcript: TranscriptEntry[];
}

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
  meta?: Record<string, unknown>;
  removed?: string[];
  arrays?: Partial<Record<ArrayField, JournalArrayPatch>>;
}

interface SessionCacheEntry {
  state: StoredSession;
  fingerprints: ArrayFingerprints;
  signature: string;
  journalRecords: number;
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
    (entry.role === "user" || entry.role === "assistant") &&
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
    ...(typeof record.historySummary === "string" && record.historySummary.trim().length > 0
      ? { historySummary: record.historySummary }
      : {}),
    ...(typeof record.contextUsedTokens === "number" &&
    Number.isFinite(record.contextUsedTokens) &&
    record.contextUsedTokens >= 0
      ? { contextUsedTokens: Math.floor(record.contextUsedTokens) }
      : {}),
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
    ...(Array.isArray(record.childSessionIds)
      ? {
          childSessionIds: record.childSessionIds.filter(
            (entry): entry is string => typeof entry === "string",
          ),
        }
      : {}),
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

function cloneStoredState(session: StoredSession): StoredSession {
  return {
    ...session,
    additionalDirectories: [...session.additionalDirectories],
    ...(session.clientSystemPrompt === undefined
      ? {}
      : { clientSystemPrompt: { ...session.clientSystemPrompt } }),
    ...(session.todos === undefined ? {} : { todos: session.todos.map((todo) => ({ ...todo })) }),
    ...(session.childSessionIds === undefined
      ? {}
      : { childSessionIds: [...session.childSessionIds] }),
    messages: [...session.messages],
    ...(session.archivedMessages === undefined
      ? {}
      : { archivedMessages: [...session.archivedMessages] }),
    transcript: [...session.transcript],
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
  if (session.historySummary !== undefined) meta.historySummary = session.historySummary;
  if (session.contextUsedTokens !== undefined) meta.contextUsedTokens = session.contextUsedTokens;
  if (session.todos !== undefined) meta.todos = session.todos;
  if (session.parentSessionId !== undefined) meta.parentSessionId = session.parentSessionId;
  if (session.childSessionIds !== undefined) meta.childSessionIds = session.childSessionIds;
  if (session.providerResponseId !== undefined) meta.providerResponseId = session.providerResponseId;
  if (session.providerResponseNextInputIndex !== undefined) {
    meta.providerResponseNextInputIndex = session.providerResponseNextInputIndex;
  }
  return meta;
}

function contentFingerprint(content: unknown): string {
  if (typeof content === "string") return `s${content.length}`;
  if (content === null) return "null";
  if (Array.isArray(content)) {
    const parts = content.map((part) => {
      if (part === null || typeof part !== "object") return "o";
      const record = part as Record<string, unknown>;
      if (record.type === "text" && typeof record.text === "string") return `t${record.text.length}`;
      if (
        record.type === "image" &&
        typeof record.data === "string" &&
        typeof record.mimeType === "string"
      ) {
        return `i${record.data.length}:${record.mimeType}`;
      }
      return "o";
    });
    return `a[${parts.join(",")}]`;
  }
  return "x";
}

function messageFingerprint(value: unknown): string {
  if (value === null || typeof value !== "object") return "invalid";
  const record = value as Record<string, unknown>;
  const role = typeof record.role === "string" ? record.role : "";
  const toolCallId = typeof record.tool_call_id === "string" ? record.tool_call_id : "";
  const calls = Array.isArray(record.tool_calls)
    ? record.tool_calls
        .map((call) => {
          if (call === null || typeof call !== "object") return "o";
          const callRecord = call as Record<string, unknown>;
          const fn = callRecord.function;
          if (fn === null || typeof fn !== "object") return "o";
          const fnRecord = fn as Record<string, unknown>;
          const name = typeof fnRecord.name === "string" ? fnRecord.name : "";
          const args = typeof fnRecord.arguments === "string" ? fnRecord.arguments : "";
          return `${name}:${args.length}`;
        })
        .join(",")
    : "";
  return `${role}:${contentFingerprint(record.content)}:${toolCallId}:${calls}`;
}

function transcriptFingerprint(value: unknown): string {
  if (value === null || typeof value !== "object") return "invalid";
  const record = value as Record<string, unknown>;
  const id = typeof record.id === "string" ? record.id : "";
  const role = typeof record.role === "string" ? record.role : "";
  const text = typeof record.text === "string" ? record.text.length : 0;
  const images = Array.isArray(record.images)
    ? record.images
        .map((image) => {
          if (image === null || typeof image !== "object") return "o";
          const imageRecord = image as Record<string, unknown>;
          const data = typeof imageRecord.data === "string" ? imageRecord.data.length : 0;
          return `${data}:${typeof imageRecord.mimeType === "string" ? imageRecord.mimeType : ""}`;
        })
        .join(",")
    : "";
  return `${id}:${role}:${text}:${images}`;
}

function fingerprintsFor(field: ArrayField, items: readonly unknown[]): string[] {
  if (field === "transcript") return items.map(transcriptFingerprint);
  return items.map(messageFingerprint);
}

function computeFingerprints(session: StoredSession): ArrayFingerprints {
  return {
    messages: fingerprintsFor("messages", session.messages),
    archivedMessages: fingerprintsFor("archivedMessages", session.archivedMessages ?? []),
    transcript: fingerprintsFor("transcript", session.transcript),
  };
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
  for (let drop = 1; drop < previousLength; drop++) {
    const remaining = previousLength - drop;
    if (nextLength < remaining) continue;
    let matches = true;
    for (let index = 0; index < remaining; index++) {
      if (previousFingerprints[drop + index] !== nextFingerprints[index]) {
        matches = false;
        break;
      }
    }
    if (!matches) continue;
    const patch: JournalArrayPatch = { dropFront: drop };
    if (nextLength > remaining) {
      patch.append = nextItems.slice(remaining).map((item) => item);
    }
    return patch;
  }
  return { replace: nextItems.map((item) => item) };
}

function buildJournalRecord(
  previousState: StoredSession,
  previousFingerprints: ArrayFingerprints,
  nextState: StoredSession,
): Omit<JournalRecord, "v"> | undefined {
  const previousMeta = metaFromSession(previousState);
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
    const previousItems =
      field === "messages"
        ? previousState.messages
        : field === "transcript"
          ? previousState.transcript
          : (previousState.archivedMessages ?? []);
    const nextItems =
      field === "messages"
        ? nextState.messages
        : field === "transcript"
          ? nextState.transcript
          : (nextState.archivedMessages ?? []);
    const previousFp = previousFingerprints[field];
    const fpBase = previousItems.length === previousFp.length ? previousFp : fingerprintsFor(field, previousItems);
    const nextFp = fingerprintsFor(field, nextItems);
    const patch = buildArrayPatch(fpBase, nextItems, nextFp);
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
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now().toString(36)}.tmp`;
  const text = JSON.stringify(session, null, 2);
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

  private lockPath(id: string): string {
    return path.join(this.sessionsDir, `${id}.json.lock`);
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
    fingerprints?: ArrayFingerprints,
    journalRecords = 0,
  ): void {
    this.cache.set(id, {
      state: cloneStoredState(state),
      fingerprints: fingerprints ?? computeFingerprints(state),
      signature,
      journalRecords,
    });
  }

  private readCompositeLocked(id: string): {
    state: StoredSession;
    fingerprints: ArrayFingerprints;
    signature: string;
    journalRecords: number;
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
      for (const line of lines) {
        if (line.trim().length === 0) continue;
        let record: unknown;
        try {
          record = JSON.parse(line);
        } catch {
          // Ignore a partial trailing line from an interrupted append.
          break;
        }
        if (
          record === null ||
          typeof record !== "object" ||
          Array.isArray(record) ||
          (record as { v?: unknown }).v !== 1
        ) {
          break;
        }
        applyJournalRecord(base, record as JournalRecord);
        journalRecords += 1;
      }
      base = parseStoredSession(base);
    }
    const state = base;
    return {
      state,
      fingerprints: computeFingerprints(state),
      signature: this.fileSignature(id),
      journalRecords,
    };
  }

  load(id: string): StoredSession {
    if (!SESSION_ID_PATTERN.test(id)) {
      throw new SessionNotFoundError(`Unknown session: ${id}`);
    }
    return this.withLock(id, () => {
      const result = this.readCompositeLocked(id);
      this.remember(id, result.state, result.signature, result.fingerprints, result.journalRecords);
      return result.state;
    });
  }

  list(): StoredSession[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.sessionsDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const sessions: StoredSession[] = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const id = name.slice(0, -5);
      if (!SESSION_ID_PATTERN.test(id)) continue;
      try {
        sessions.push(this.load(id));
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
        writeSnapshotAtomic(snapshotPath, session, this.snapshotFsync);
        try {
          fs.unlinkSync(journalPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        this.remember(id, session, this.fileSignature(id));
        return;
      }
      let entry = this.cache.get(id);
      if (entry === undefined) {
        const loaded = this.readCompositeLocked(id);
        entry = {
          state: cloneStoredState(loaded.state),
          fingerprints: loaded.fingerprints,
          signature: loaded.signature,
          journalRecords: loaded.journalRecords,
        };
        this.cache.set(id, entry);
      }
      const currentSignature = this.fileSignature(id);
      if (entry.signature !== currentSignature) {
        throw new SessionConflictError(
          `Session ${id} changed on disk since it was loaded. Reload it before saving again.`,
        );
      }
      const diff = buildJournalRecord(entry.state, entry.fingerprints, session);
      if (diff === undefined) return;
      const record: JournalRecord = { v: 1, ...diff };
      fs.appendFileSync(journalPath, `${JSON.stringify(record)}\n`, "utf8");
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
        writeSnapshotAtomic(snapshotPath, session, this.snapshotFsync);
        try {
          fs.unlinkSync(journalPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        this.remember(id, session, this.fileSignature(id), undefined, 0);
        return;
      }
      this.remember(id, session, this.fileSignature(id), undefined, records);
    });
  }
}
