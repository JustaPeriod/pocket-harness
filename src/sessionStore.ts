import * as fs from "node:fs";
import * as path from "node:path";

import type { WireMessage } from "./types.js";

export interface TranscriptEntry {
  id: string;
  role: "user" | "assistant";
  text: string;
}

export interface StoredSession {
  id: string;
  cwd: string;
  additionalDirectories: string[];
  createdAt: string;
  updatedAt: string;
  title?: string;
  model?: string;
  reasoningEffort?: string;
  historySummary?: string;
  contextUsedTokens?: number;
  messages: WireMessage[];
  archivedMessages?: WireMessage[];
  transcript: TranscriptEntry[];
}

export class SessionNotFoundError extends Error {
  override readonly name = "SessionNotFoundError";
}

const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

function isValidTranscriptEntry(value: unknown): value is TranscriptEntry {
  if (value === null || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.id === "string" &&
    (entry.role === "user" || entry.role === "assistant") &&
    typeof entry.text === "string"
  );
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
    messages: record.messages as WireMessage[],
    ...(Array.isArray(record.archivedMessages)
      ? { archivedMessages: record.archivedMessages as WireMessage[] }
      : {}),
    transcript: record.transcript,
  };
}

export class SessionStore {
  private readonly sessionsDir: string;

  constructor(dataDir: string) {
    this.sessionsDir = path.join(dataDir, "sessions");
  }

  load(id: string): StoredSession {
    if (!SESSION_ID_PATTERN.test(id)) {
      throw new SessionNotFoundError(`Unknown session: ${id}`);
    }
    const filePath = path.join(this.sessionsDir, `${id}.json`);
    let text: string;
    try {
      text = fs.readFileSync(filePath, "utf8");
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
      throw new Error(`Session ${id} is corrupt: ${error instanceof Error ? error.message : String(error)}`);
    }
    const session = parseStoredSession(parsed);
    if (session.id !== id) {
      throw new Error(`Session file ${filePath} contains a different session id.`);
    }
    return session;
  }

  save(session: StoredSession): void {
    if (!SESSION_ID_PATTERN.test(session.id)) {
      throw new Error(`Invalid session id: ${session.id}`);
    }
    fs.mkdirSync(this.sessionsDir, { recursive: true });
    const filePath = path.join(this.sessionsDir, `${session.id}.json`);
    const tempPath = `${filePath}.${process.pid}.tmp`;
    const text = JSON.stringify(session, null, 2);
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
  }
}
