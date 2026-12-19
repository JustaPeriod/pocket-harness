import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import type { CompactBuffer } from "./context.js";
import { APP_NAME } from "./version.js";

export const MAX_TIMER_DELAY_MS = 24 * 24 * 60 * 60 * 1000;
export const REASONING_EFFORTS = ["off", "low", "medium", "high", "xhigh", "max"] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];
export type CompactionEffortSetting = "inherit" | ReasoningEffort;

export function parseReasoningEffort(value: unknown): ReasoningEffort | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  return (REASONING_EFFORTS as readonly string[]).includes(normalized)
    ? (normalized as ReasoningEffort)
    : undefined;
}

export function parseModelReasoningEffort(value: unknown): ReasoningEffort | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase().replace(/[_\s]+/gu, "-");
  const aliases: Record<string, ReasoningEffort> = {
    none: "off",
    disabled: "off",
    minimal: "low",
    min: "low",
    "extra-high": "xhigh",
    "x-high": "xhigh",
    xhigh: "xhigh",
    maximum: "max",
  };
  const aliased = aliases[normalized];
  if (aliased !== undefined) return aliased;
  return parseReasoningEffort(normalized);
}

export function parseCompactionEffortSetting(value: unknown): CompactionEffortSetting | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "inherit" || normalized === "inherited") return "inherit";
  return parseModelReasoningEffort(normalized);
}

export type ApiStyle = "chat" | "responses";
export type ChatMaxTokensField = "max_tokens" | "max_completion_tokens";

export function parseApiStyle(value: unknown): ApiStyle | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "chat" || normalized === "chat-completions" || normalized === "chat/completions") {
    return "chat";
  }
  if (normalized === "responses" || normalized === "response") return "responses";
  return undefined;
}

export interface SavedModelCost {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export interface SavedModelMetadata {
  name?: string;
  contextLength?: number;
  inputLimit?: number;
  maxOutputTokens?: number;
  reasoning?: boolean;
  supportedEfforts?: ReasoningEffort[];
  attachment?: boolean;
  toolCall?: boolean;
  structuredOutput?: boolean;
  temperature?: boolean;
  inputModalities?: string[];
  outputModalities?: string[];
  supportsImages?: boolean;
  maxTokensField?: ChatMaxTokensField;
  cost?: SavedModelCost;
}

export interface HarnessConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  availableModels?: string[];
  modelCatalog?: Record<string, SavedModelMetadata>;
  apiStyle: ApiStyle;
  requestRetries: number;
  requestRetryDelayMs: number;
  reasoningEffort: ReasoningEffort | undefined;
  compactionModel: string[];
  compactionModels: Record<string, string[]>;
  modelRoles: Record<string, string[]>;
  compactionEffort: CompactionEffortSetting;
  modelEfforts: Record<string, ReasoningEffort[]>;
  contextWindow: number | undefined;
  autoCompact: boolean;
  precomputeCompaction: boolean;
  compactBuffer: CompactBuffer | undefined;
  archivedMessageLimit: number;
  keepRecentTokens: CompactBuffer | undefined;
  summaryMaxTokens: CompactBuffer | undefined;
  maxSteps?: number;
  maxTokens: number | undefined;
  temperature: number | undefined;
  requestTimeoutMs: number;
  shellTimeoutMs: number;
  webSearchUrl: string;
  allowLocalWebRequests?: boolean;
  dataDir: string;
  trustedExtensionDirs?: string[];
  fullAccess?: boolean;
  debug: boolean;
  sessionId?: string;
  previousResponseId?: string;
  sessionIdHeaders: string[];
  extraHeaders: Record<string, string>;
  extraBody: Record<string, unknown>;
  chatExtraBody: Record<string, unknown>;
  responsesExtraBody: Record<string, unknown>;
  user?: string;
  metadata?: Record<string, unknown>;
  promptCacheKey?: string;
  safetyIdentifier?: string;
  serviceTier?: string;
  providerRouting?: Record<string, unknown>;
  apiKeyHeader: string;
  apiKeyPrefix: string;
  apiKeyQueryParam?: string;
  maxTokensField: ChatMaxTokensField;
  includeStreamUsage: boolean;
  responseStore?: boolean;
  responsesPreviousResponseId?: boolean;
  replayReasoningItems: boolean;
}

export interface LoadedConfig {
  config: HarnessConfig;
  sources: string[];
  issues: string[];
  warnings: string[];
}

const PROJECT_ROOT = fileURLToPath(new URL("..", import.meta.url));
const USER_HOME_DIR = path.join(os.homedir(), ".pocket-harness");

function parseBoolean(value: string): boolean | undefined {
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return undefined;
}

const loadedDotEnvKeys = new Set<string>();

function normalizeDotEnvKey(key: string): string {
  return process.platform === "win32" ? key.toUpperCase() : key;
}

export function buildChildEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (key.toUpperCase().startsWith("POCKET_HARNESS_")) continue;
    if (loadedDotEnvKeys.has(normalizeDotEnvKey(key))) continue;
    result[key] = value;
  }
  return result;
}

function loadDotEnv(filePath: string, loaded: string[]): void {
  if (!fs.existsSync(filePath)) return;
  let text: string;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch {
    return;
  }
  loaded.push(filePath);
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1]!;
    let value = match[2]!.trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    } else {
      const commentAt = value.indexOf(" #");
      if (commentAt >= 0) value = value.slice(0, commentAt).trimEnd();
    }
    if (process.env[key] === undefined) {
      process.env[key] = value;
      loadedDotEnvKeys.add(normalizeDotEnvKey(key));
    }
  }
}

function readJsonObject(filePath: string, loaded: string[], issues: string[]): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return {};
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      issues.push(`${filePath} must contain a JSON object.`);
      return {};
    }
    loaded.push(filePath);
    return parsed as Record<string, unknown>;
  } catch (error) {
    issues.push(`Could not read ${filePath}: ${errorMessage(error)}`);
    return {};
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function envValue(name: string): string | undefined {
  const value = process.env[name];
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function envName(key: string): string {
  return `POCKET_HARNESS_${key.replace(/[A-Z]/g, (letter) => `_${letter}`).toUpperCase()}`;
}

function pickString(
  key: string,
  raw: Record<string, unknown>,
  issues: string[],
): string | undefined {
  const fromEnv = envValue(envName(key));
  if (fromEnv !== undefined) return fromEnv;
  const value = raw[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    issues.push(`${envName(key)} must be a string.`);
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function pickNumber(
  key: string,
  raw: Record<string, unknown>,
  issues: string[],
  options: { integer?: boolean; min?: number; max?: number } = {},
): number | undefined {
  const fromEnv = envValue(envName(key));
  const candidate: unknown = fromEnv !== undefined ? Number(fromEnv) : raw[key];
  if (candidate === undefined) return undefined;
  if (typeof candidate !== "number" || !Number.isFinite(candidate)) {
    issues.push(`${envName(key)} must be a number.`);
    return undefined;
  }
  if (options.integer && !Number.isInteger(candidate)) {
    issues.push(`${envName(key)} must be an integer.`);
    return undefined;
  }
  if (options.min !== undefined && candidate < options.min) {
    issues.push(`${envName(key)} must be at least ${options.min}.`);
    return undefined;
  }
  if (options.max !== undefined && candidate > options.max) {
    issues.push(`${envName(key)} must be at most ${options.max}.`);
    return undefined;
  }
  return candidate;
}

function pickTokenOrPercent(
  key: string,
  raw: Record<string, unknown>,
  issues: string[],
  options: { minTokens: number; minPercent: number },
): CompactBuffer | undefined {
  const eKey = envName(key);
  const fromEnv = envValue(eKey);
  const candidate: unknown = fromEnv !== undefined ? fromEnv : raw[key];
  if (candidate === undefined) return undefined;
  if (typeof candidate === "number") {
    if (Number.isFinite(candidate) && Number.isInteger(candidate) && candidate >= options.minTokens) {
      return candidate;
    }
    issues.push(
      `${eKey} must be a whole token count (>= ${options.minTokens}) or a percentage from ${options.minPercent}% to 99%.`,
    );
    return undefined;
  }
  if (typeof candidate !== "string") {
    issues.push(
      `${eKey} must be a whole token count (>= ${options.minTokens}) or a percentage from ${options.minPercent}% to 99%.`,
    );
    return undefined;
  }
  const trimmed = candidate.trim();
  if (trimmed.length === 0) return undefined;
  if (/^\d+$/u.test(trimmed)) {
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric) && numeric >= options.minTokens) return numeric;
  }
  const percent = /^(\d+(?:\.\d+)?)%$/u.exec(trimmed);
  if (percent !== null) {
    const value = Number(percent[1]);
    if (Number.isFinite(value) && value >= options.minPercent && value < 100) return `${value}%`;
  }
  issues.push(
    `${eKey} must be a whole token count (>= ${options.minTokens}) or a percentage from ${options.minPercent}% to 99%.`,
  );
  return undefined;
}

function pickCompactBuffer(
  raw: Record<string, unknown>,
  issues: string[],
): CompactBuffer | undefined {
  const fromEnv = envValue("POCKET_HARNESS_COMPACT_BUFFER");
  const candidate: unknown = fromEnv !== undefined ? fromEnv : raw.compactBuffer;
  if (candidate === undefined) return undefined;
  if (typeof candidate === "number") {
    if (Number.isFinite(candidate) && candidate >= 0) return candidate;
    issues.push(
      "POCKET_HARNESS_COMPACT_BUFFER must be a non-negative token count or a percentage from 1% to 99%.",
    );
    return undefined;
  }
  if (typeof candidate !== "string") {
    issues.push(
      "POCKET_HARNESS_COMPACT_BUFFER must be a non-negative token count or a percentage from 1% to 99%.",
    );
    return undefined;
  }
  const trimmed = candidate.trim();
  if (trimmed.length === 0) return undefined;
  if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric) && numeric >= 0) return numeric;
  }
  const percent = /^(\d+(?:\.\d+)?)%$/u.exec(trimmed);
  if (percent !== null) {
    const value = Number(percent[1]);
    if (Number.isFinite(value) && value >= 1 && value < 100) return `${value}%`;
  }
  issues.push(
    "POCKET_HARNESS_COMPACT_BUFFER must be a non-negative token count or a percentage from 1% to 99%.",
  );
  return undefined;
}

function parseModelRefList(
  value: unknown,
  label: string,
  issues: string[],
): string[] | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length === 0 ? [] : [trimmed];
  }
  if (Array.isArray(value)) {
    const refs: string[] = [];
    for (const entry of value) {
      if (typeof entry !== "string" || entry.trim().length === 0) {
        issues.push(`${label} entries must be non-empty strings.`);
        continue;
      }
      refs.push(entry.trim());
    }
    return refs;
  }
  issues.push(`${label} must be a model id or an array of model ids.`);
  return undefined;
}

function pickModelRefList(
  key: string,
  raw: Record<string, unknown>,
  issues: string[],
): string[] {
  const fromEnv = envValue(envName(key));
  if (fromEnv !== undefined) {
    const refs = fromEnv
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    if (refs.length > 0) return refs;
  }
  return parseModelRefList(raw[key], envName(key), issues) ?? [];
}

function pickModelRefMap(
  key: string,
  raw: Record<string, unknown>,
  issues: string[],
): Record<string, string[]> {
  const value = raw[key];
  if (value === undefined) return {};
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    issues.push(`${key} must be an object mapping names to model ids or arrays of model ids.`);
    return {};
  }
  const result: Record<string, string[]> = {};
  for (const [name, entry] of Object.entries(value as Record<string, unknown>)) {
    const trimmedName = name.trim();
    if (trimmedName.length === 0) continue;
    const refs = parseModelRefList(entry, `${key}.${name}`, issues);
    if (refs !== undefined && refs.length > 0) result[trimmedName] = refs;
  }
  return result;
}

function pickModelEffortMap(
  raw: Record<string, unknown>,
  issues: string[],
): Record<string, ReasoningEffort[]> {
  const value = raw.modelEfforts;
  if (value === undefined) return {};
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    issues.push("modelEfforts must be an object mapping model ids to arrays of effort levels.");
    return {};
  }
  const result: Record<string, ReasoningEffort[]> = {};
  for (const [modelId, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!Array.isArray(entry)) {
      issues.push(`modelEfforts.${modelId} must be an array of effort levels.`);
      continue;
    }
    const efforts: ReasoningEffort[] = [];
    for (const effortValue of entry) {
      const effort = parseModelReasoningEffort(effortValue);
      if (effort === undefined) {
        issues.push(`modelEfforts.${modelId} contains an unknown effort level: ${String(effortValue)}`);
        continue;
      }
      if (!efforts.includes(effort)) efforts.push(effort);
    }
    if (efforts.length > 0) result[modelId.trim()] = efforts;
  }
  return result;
}

function pickModelCatalog(
  raw: Record<string, unknown>,
  issues: string[],
): Record<string, SavedModelMetadata> | undefined {
  const value = raw.modelCatalog;
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    issues.push("modelCatalog must be an object mapping model ids to metadata objects.");
    return undefined;
  }
  const result: Record<string, SavedModelMetadata> = {};
  for (const [modelId, entry] of Object.entries(value as Record<string, unknown>)) {
    const trimmedId = modelId.trim();
    if (trimmedId.length === 0) continue;
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      issues.push(`modelCatalog.${modelId} must be an object.`);
      continue;
    }
    const rec = entry as Record<string, unknown>;
    const meta: SavedModelMetadata = {};
    if (typeof rec.name === "string" && rec.name.trim().length > 0) {
      meta.name = rec.name.trim();
    }
    if (typeof rec.contextLength === "number" && Number.isFinite(rec.contextLength) && rec.contextLength > 0) {
      meta.contextLength = Math.floor(rec.contextLength);
    }
    if (typeof rec.inputLimit === "number" && Number.isFinite(rec.inputLimit) && rec.inputLimit > 0) {
      meta.inputLimit = Math.floor(rec.inputLimit);
    }
    if (
      typeof rec.maxOutputTokens === "number" &&
      Number.isFinite(rec.maxOutputTokens) &&
      rec.maxOutputTokens > 0
    ) {
      meta.maxOutputTokens = Math.floor(rec.maxOutputTokens);
    }
    if (typeof rec.reasoning === "boolean") {
      meta.reasoning = rec.reasoning;
    }
    if (Array.isArray(rec.supportedEfforts)) {
      const efforts: ReasoningEffort[] = [];
      for (const effortValue of rec.supportedEfforts) {
        const effort = parseModelReasoningEffort(effortValue);
        if (effort !== undefined && !efforts.includes(effort)) efforts.push(effort);
      }
      if (efforts.length > 0) meta.supportedEfforts = efforts;
    }
    if (typeof rec.attachment === "boolean") meta.attachment = rec.attachment;
    if (typeof rec.toolCall === "boolean") meta.toolCall = rec.toolCall;
    if (typeof rec.structuredOutput === "boolean") meta.structuredOutput = rec.structuredOutput;
    if (typeof rec.temperature === "boolean") meta.temperature = rec.temperature;
    if (Array.isArray(rec.inputModalities)) {
      const mods = rec.inputModalities
        .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        .map((v) => v.trim().toLowerCase());
      if (mods.length > 0) meta.inputModalities = mods;
    }
    if (Array.isArray(rec.outputModalities)) {
      const mods = rec.outputModalities
        .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        .map((v) => v.trim().toLowerCase());
      if (mods.length > 0) meta.outputModalities = mods;
    }
    if (typeof rec.supportsImages === "boolean") {
      meta.supportsImages = rec.supportsImages;
    } else if (meta.inputModalities) {
      meta.supportsImages = meta.inputModalities.includes("image");
    }
    if (rec.maxTokensField === "max_tokens" || rec.maxTokensField === "max_completion_tokens") {
      meta.maxTokensField = rec.maxTokensField;
    }
    if (rec.cost !== null && typeof rec.cost === "object" && !Array.isArray(rec.cost)) {
      const c = rec.cost as Record<string, unknown>;
      const cost: SavedModelCost = {};
      if (typeof c.input === "number" && Number.isFinite(c.input) && c.input >= 0) cost.input = c.input;
      if (typeof c.output === "number" && Number.isFinite(c.output) && c.output >= 0) cost.output = c.output;
      if (typeof c.cacheRead === "number" && Number.isFinite(c.cacheRead) && c.cacheRead >= 0) {
        cost.cacheRead = c.cacheRead;
      }
      if (typeof c.cacheWrite === "number" && Number.isFinite(c.cacheWrite) && c.cacheWrite >= 0) {
        cost.cacheWrite = c.cacheWrite;
      }
      if (Object.keys(cost).length > 0) meta.cost = cost;
    }
    if (Object.keys(meta).length > 0) result[trimmedId] = meta;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function pickCompactionEffort(
  raw: Record<string, unknown>,
  issues: string[],
): CompactionEffortSetting {
  const fromEnv = envValue("POCKET_HARNESS_COMPACTION_EFFORT");
  const candidate: unknown = fromEnv !== undefined ? fromEnv : raw.compactionEffort;
  if (candidate === undefined) return "inherit";
  const parsed = parseCompactionEffortSetting(candidate);
  if (parsed !== undefined) return parsed;
  issues.push(
    "POCKET_HARNESS_COMPACTION_EFFORT must be inherit, off, low, medium, high, xhigh, or max.",
  );
  return "inherit";
}

function pickBoolean(
  key: string,
  raw: Record<string, unknown>,
  issues: string[],
): boolean | undefined {  const fromEnv = envValue(envName(key));
  if (fromEnv !== undefined) {
    const parsed = parseBoolean(fromEnv);
    if (parsed === undefined) {
      issues.push(`${envName(key)} must be true/false or 1/0.`);
      return undefined;
    }
    return parsed;
  }
  const value = raw[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    issues.push(`${envName(key)} must be a boolean.`);
    return undefined;
  }
  return value;
}

function pickJsonObject(
  key: string,
  raw: Record<string, unknown>,
  issues: string[],
): Record<string, unknown> | undefined {
  const fromEnv = envValue(envName(key));
  let candidate: unknown;
  if (fromEnv !== undefined) {
    try {
      candidate = JSON.parse(fromEnv);
    } catch (error) {
      issues.push(`${envName(key)} must be a valid JSON object: ${errorMessage(error)}`);
      return undefined;
    }
  } else {
    candidate = raw[key];
  }
  if (candidate === undefined) return undefined;
  if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) {
    issues.push(`${envName(key)} must be a JSON object.`);
    return undefined;
  }
  return candidate as Record<string, unknown>;
}

function pickStringMap(
  key: string,
  raw: Record<string, unknown>,
  issues: string[],
): Record<string, string> {
  const object = pickJsonObject(key, raw, issues);
  if (object === undefined) return {};
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(object)) {
    if (typeof value !== "string") {
      issues.push(`${envName(key)} values must be strings.`);
      continue;
    }
    result[name] = value;
  }
  return result;
}

function pickStringList(
  key: string,
  raw: Record<string, unknown>,
  issues: string[],
  defaultValue: string[],
): string[] {
  const fromEnv = envValue(envName(key));
  if (fromEnv !== undefined) {
    if (fromEnv.startsWith("[")) {
      try {
        const parsed: unknown = JSON.parse(fromEnv);
        if (Array.isArray(parsed) && parsed.every((entry) => typeof entry === "string")) {
          return parsed.map((entry) => entry.trim()).filter((entry) => entry.length > 0);
        }
      } catch {
        // Fall through to report an invalid list value.
      }
      issues.push(`${envName(key)} must be a comma-separated string or JSON array of strings.`);
      return defaultValue;
    }
    return fromEnv
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  }
  const value = raw[key];
  if (value === undefined) return defaultValue;
  if (typeof value === "string") {
    return value
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  }
  if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) {
    return value.map((entry) => entry.trim()).filter((entry) => entry.length > 0);
  }
  issues.push(`${envName(key)} must be a comma-separated string or array of strings.`);
  return defaultValue;
}

function pickRawString(
  key: string,
  raw: Record<string, unknown>,
  issues: string[],
): string | undefined {
  const envRaw = process.env[envName(key)];
  if (envRaw !== undefined) return envRaw;
  const value = raw[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    issues.push(`${envName(key)} must be a string.`);
    return undefined;
  }
  return value;
}

export function shouldUseResponsesChaining(
  config: Pick<HarnessConfig, "apiStyle" | "responseStore" | "responsesPreviousResponseId">,
): boolean {
  if ((config.apiStyle ?? "chat") !== "responses") return false;
  if (config.responsesPreviousResponseId === false) return false;
  if (config.responsesPreviousResponseId === true) return true;
  return config.responseStore !== false;
}

export function loadConfig(): LoadedConfig {
  const sources: string[] = [];
  const issues: string[] = [];
  const warnings: string[] = [];

  loadDotEnv(path.join(PROJECT_ROOT, ".env"), sources);
  loadDotEnv(path.join(USER_HOME_DIR, ".env"), sources);

  const raw: Record<string, unknown> = {
    ...readJsonObject(path.join(USER_HOME_DIR, "config.json"), sources, issues),
    ...readJsonObject(path.join(PROJECT_ROOT, "config.json"), sources, issues),
  };

  const dataDirInput = pickString("dataDir", raw, issues) ?? path.join(os.homedir(), APP_NAME);
  const dataDir = path.isAbsolute(dataDirInput)
    ? dataDirInput
    : path.resolve(os.homedir(), dataDirInput);

  const reasoningRaw = pickString("reasoningEffort", raw, issues);
  const reasoningEffort = parseReasoningEffort(reasoningRaw);
  if (reasoningRaw !== undefined && reasoningEffort === undefined) {
    issues.push(`POCKET_HARNESS_REASONING_EFFORT must be one of ${REASONING_EFFORTS.join(", ")}.`);
  }

  const apiStyleRaw = pickString("apiStyle", raw, issues);
  const apiStyle = apiStyleRaw === undefined ? "chat" : parseApiStyle(apiStyleRaw);
  if (apiStyleRaw !== undefined && apiStyle === undefined) {
    issues.push("POCKET_HARNESS_API_STYLE must be chat or responses.");
  }

  const apiKeyHeader = pickString("apiKeyHeader", raw, issues) ?? "Authorization";
  const apiKeyPrefix =
    pickRawString("apiKeyPrefix", raw, issues) ??
    (apiKeyHeader.toLowerCase() === "authorization" ? "Bearer " : "");
  const maxTokensFieldRaw = pickString("maxTokensField", raw, issues) ?? "max_tokens";
  if (maxTokensFieldRaw !== "max_tokens" && maxTokensFieldRaw !== "max_completion_tokens") {
    issues.push("POCKET_HARNESS_MAX_TOKENS_FIELD must be max_tokens or max_completion_tokens.");
  }
  const maxTokensField: ChatMaxTokensField =
    maxTokensFieldRaw === "max_completion_tokens" ? "max_completion_tokens" : "max_tokens";
  const metadata = pickJsonObject("metadata", raw, issues);
  const providerRouting = pickJsonObject("providerRouting", raw, issues);
  const responseStore = pickBoolean("responseStore", raw, issues);
  const responsesPreviousResponseId = pickBoolean("responsesPreviousResponseId", raw, issues);

  const availableModelsRaw = pickStringList("availableModels", raw, issues, []);
  const modelCatalog = pickModelCatalog(raw, issues);
  const maxSteps = pickNumber("maxSteps", raw, issues, { integer: true, min: 1 });
  const parsed: HarnessConfig = {
    baseUrl: pickString("baseUrl", raw, issues) ?? "",
    apiKey: pickString("apiKey", raw, issues) ?? "",
    model: pickString("model", raw, issues) ?? "",
    ...(availableModelsRaw.length === 0 ? {} : { availableModels: availableModelsRaw }),
    ...(modelCatalog === undefined ? {} : { modelCatalog }),
    apiStyle: apiStyle ?? "chat",
    apiKeyHeader,
    apiKeyPrefix,
    ...(pickString("apiKeyQueryParam", raw, issues) === undefined
      ? {}
      : { apiKeyQueryParam: pickString("apiKeyQueryParam", raw, issues)! }),
    maxTokensField,
    includeStreamUsage: pickBoolean("includeStreamUsage", raw, issues) ?? true,
    ...(responseStore === undefined ? {} : { responseStore }),
    ...(responsesPreviousResponseId === undefined ? {} : { responsesPreviousResponseId }),
    replayReasoningItems: pickBoolean("replayReasoningItems", raw, issues) ?? true,
    sessionIdHeaders: pickStringList("sessionIdHeaders", raw, issues, [
      "CommandCode-Session-Id",
      "x-session-id",
      "x-opencode-session",
    ]),
    extraHeaders: pickStringMap("extraHeaders", raw, issues),
    extraBody: pickJsonObject("extraBody", raw, issues) ?? {},
    chatExtraBody: pickJsonObject("chatExtraBody", raw, issues) ?? {},
    responsesExtraBody: pickJsonObject("responsesExtraBody", raw, issues) ?? {},
    ...(pickString("user", raw, issues) === undefined
      ? {}
      : { user: pickString("user", raw, issues)! }),
    ...(metadata === undefined ? {} : { metadata }),
    ...(pickString("promptCacheKey", raw, issues) === undefined
      ? {}
      : { promptCacheKey: pickString("promptCacheKey", raw, issues)! }),
    ...(pickString("safetyIdentifier", raw, issues) === undefined
      ? {}
      : { safetyIdentifier: pickString("safetyIdentifier", raw, issues)! }),
    ...(pickString("serviceTier", raw, issues) === undefined
      ? {}
      : { serviceTier: pickString("serviceTier", raw, issues)! }),
    ...(providerRouting === undefined ? {} : { providerRouting }),
    requestRetries:
      pickNumber("requestRetries", raw, issues, { integer: true, min: 0, max: 10 }) ?? 3,
    requestRetryDelayMs:
      pickNumber("requestRetryDelayMs", raw, issues, { integer: true, min: 0 }) ?? 500,
    reasoningEffort,
    compactionModel: pickModelRefList("compactionModel", raw, issues),
    compactionModels: pickModelRefMap("compactionModels", raw, issues),
    modelRoles: pickModelRefMap("modelRoles", raw, issues),
    compactionEffort: pickCompactionEffort(raw, issues),
    modelEfforts: pickModelEffortMap(raw, issues),
    contextWindow: pickNumber("contextWindow", raw, issues, { integer: true, min: 256 }),
    autoCompact: pickBoolean("autoCompact", raw, issues) ?? true,
    precomputeCompaction: pickBoolean("precomputeCompaction", raw, issues) ?? true,
    compactBuffer: pickCompactBuffer(raw, issues),
    archivedMessageLimit:
      pickNumber("archivedMessageLimit", raw, issues, {
        integer: true,
        min: 1,
        max: 100_000,
      }) ?? 200,
    keepRecentTokens: pickTokenOrPercent("keepRecentTokens", raw, issues, {
      minTokens: 0,
      minPercent: 0,
    }),
    summaryMaxTokens: pickTokenOrPercent("summaryMaxTokens", raw, issues, {
      minTokens: 1,
      minPercent: 1,
    }),
    ...(maxSteps === undefined ? {} : { maxSteps }),
    maxTokens: pickNumber("maxTokens", raw, issues, { integer: true, min: 1 }),
    temperature: pickNumber("temperature", raw, issues, { min: 0, max: 2 }),
    requestTimeoutMs:
      pickNumber("requestTimeoutMs", raw, issues, { integer: true, min: 1000, max: MAX_TIMER_DELAY_MS }) ?? 180_000,
    shellTimeoutMs:
      pickNumber("shellTimeoutMs", raw, issues, { integer: true, min: 1000, max: MAX_TIMER_DELAY_MS }) ?? 120_000,
    webSearchUrl:
      pickString("webSearchUrl", raw, issues) ?? "https://html.duckduckgo.com/html/?q={query}",
    allowLocalWebRequests: pickBoolean("allowLocalWebRequests", raw, issues) ?? false,
    dataDir,
    trustedExtensionDirs: pickStringList("trustedExtensionDirs", raw, issues, []),
    fullAccess: pickBoolean("fullAccess", raw, issues) ?? false,
    debug: pickBoolean("debug", raw, issues) ?? false,
  };

  if (parsed.baseUrl.length === 0) {
    issues.push("POCKET_HARNESS_BASE_URL is not set.");
  } else {
    try {
      const url = new URL(parsed.baseUrl);
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        issues.push("POCKET_HARNESS_BASE_URL must start with http:// or https://.");
      }
    } catch {
      issues.push("POCKET_HARNESS_BASE_URL is not a valid URL.");
    }
  }
  if (parsed.model.length === 0) {
    issues.push("POCKET_HARNESS_MODEL is not set.");
  }
  if (parsed.apiKey.length === 0 && parsed.baseUrl.length > 0) {
    try {
      const host = new URL(parsed.baseUrl).hostname.toLowerCase();
      const local = host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
      if (!local) warnings.push("POCKET_HARNESS_API_KEY is empty; remote endpoints usually need one.");
    } catch {
      // The URL issue is already reported above.
    }
  }

  return { config: parsed, sources, issues, warnings };
}

export function configIssues(config: HarnessConfig, issues: string[]): string[] {
  const all = [...issues];
  if (config.baseUrl.length === 0 && !all.some((issue) => issue.includes("BASE_URL"))) {
    all.push("POCKET_HARNESS_BASE_URL is not set.");
  }
  if (config.model.length === 0 && !all.some((issue) => issue.includes("_MODEL"))) {
    all.push("POCKET_HARNESS_MODEL is not set.");
  }
  return all;
}

export function formatConfigForDoctor(loaded: LoadedConfig): string {
  const { config } = loaded;
  const lines = [
    `baseUrl:            ${config.baseUrl || "(unset)"}`,
    `model:              ${config.model || "(unset)"}`,
    `availableModels:    ${config.availableModels && config.availableModels.length > 0 ? config.availableModels.join(", ") : "(all provider models)"}`,
    `modelCatalog:       ${config.modelCatalog ? `${Object.keys(config.modelCatalog).length} saved model(s)` : "(none)"}`,
    `apiKey:             ${config.apiKey ? `set (${config.apiKey.length} chars)` : "(unset)"}`,
    `apiStyle:           ${config.apiStyle}`,
    `requestRetries:     ${config.requestRetries}`,
    `requestRetryDelayMs: ${config.requestRetryDelayMs}`,
    `reasoningEffort:    ${config.reasoningEffort ?? "(provider default)"}`,
    `compactionModel:    ${config.compactionModel.length > 0 ? config.compactionModel.join(", ") : "(active session model)"}`,
    `compactionModels:   ${
      Object.keys(config.compactionModels).length > 0
        ? Object.entries(config.compactionModels)
            .map(([source, targets]) => `${source} -> ${targets.join(", ")}`)
            .join("; ")
        : "(none)"
    }`,
    `modelRoles:         ${
      Object.keys(config.modelRoles).length > 0
        ? Object.entries(config.modelRoles)
            .map(([role, targets]) => `${role} -> ${targets.join(", ")}`)
            .join("; ")
        : "(none)"
    }`,
    `compactionEffort:   ${config.compactionEffort}`,
    `modelEfforts:       ${
      Object.keys(config.modelEfforts).length > 0
        ? Object.entries(config.modelEfforts)
            .map(([model, efforts]) => `${model} -> ${efforts.join(", ")}`)
            .join("; ")
        : "(catalog when available)"
    }`,
    `contextWindow:      ${config.contextWindow ?? "(from model catalog when available)"}`,
    `autoCompact:        ${config.autoCompact}`,
    `precomputeCompaction: ${config.precomputeCompaction}`,
    `compactBuffer:      ${config.compactBuffer ?? "(15% of window, at least 16384)"}`,
    `archivedMessageLimit: ${config.archivedMessageLimit}`,
    `keepRecentTokens:   ${config.keepRecentTokens ?? "(1/16 of window, 65536 at 1048576)"}`,
    `summaryMaxTokens:   ${config.summaryMaxTokens ?? "(50% of kept tail, or window/32 if tail is 0)"}`,
    `maxSteps:           ${config.maxSteps ?? "(unlimited)"}`,
    `maxTokens:          ${config.maxTokens ?? "(provider default)"}`,
    `temperature:        ${config.temperature ?? "(provider default)"}`,
    `requestTimeoutMs:   ${config.requestTimeoutMs}`,
    `shellTimeoutMs:     ${config.shellTimeoutMs}`,
    `webSearchUrl:       ${config.webSearchUrl}`,
    `allowLocalWebRequests: ${config.allowLocalWebRequests === true}`,
    `apiKeyHeader:       ${config.apiKeyHeader}`,
    `apiKeyPrefix:       ${JSON.stringify(config.apiKeyPrefix)}`,
    `apiKeyQueryParam:   ${config.apiKeyQueryParam ?? "(unset)"}`,
    `maxTokensField:     ${config.maxTokensField}`,
    `includeStreamUsage: ${config.includeStreamUsage}`,
    `responseStore:      ${config.responseStore === undefined ? "(unset)" : String(config.responseStore)}`,
    `responsesPreviousResponseId: ${config.responsesPreviousResponseId === undefined ? "(automatic)" : String(config.responsesPreviousResponseId)}`,
    `replayReasoningItems: ${config.replayReasoningItems}`,
    `sessionIdHeaders:   ${config.sessionIdHeaders.join(", ") || "(none)"}`,
    `extraHeaders:       ${Object.keys(config.extraHeaders).join(", ") || "(none)"}`,
    `extraBody:          ${Object.keys(config.extraBody).join(", ") || "(none)"}`,
    `chatExtraBody:      ${Object.keys(config.chatExtraBody).join(", ") || "(none)"}`,
    `responsesExtraBody: ${Object.keys(config.responsesExtraBody).join(", ") || "(none)"}`,
    `user:               ${config.user ?? "(unset)"}`,
    `metadata:           ${config.metadata === undefined ? "(unset)" : Object.keys(config.metadata).join(", ") || "(empty object)"}`,
    `promptCacheKey:     ${config.promptCacheKey ?? "(unset)"}`,
    `safetyIdentifier:   ${config.safetyIdentifier ?? "(unset)"}`,
    `serviceTier:        ${config.serviceTier ?? "(unset)"}`,
    `providerRouting:    ${config.providerRouting === undefined ? "(unset)" : Object.keys(config.providerRouting).join(", ") || "(empty object)"}`,
    `dataDir:            ${config.dataDir}`,
    `trustedExtensionDirs: ${config.trustedExtensionDirs?.join(", ") || "(none)"}`,
    `fullAccess:         ${config.fullAccess === true}`,
    `debug:              ${config.debug}`,
    `config sources:     ${loaded.sources.length > 0 ? loaded.sources.join(", ") : "(none)"}`,
  ];
  if (loaded.issues.length > 0) {
    lines.push("", "Issues:");
    for (const issue of loaded.issues) lines.push(`  - ${issue}`);
  }
  if (loaded.warnings.length > 0) {
    lines.push("", "Warnings:");
    for (const warning of loaded.warnings) lines.push(`  - ${warning}`);
  }
  return lines.join("\n");
}

export function projectRoot(): string {
  return PROJECT_ROOT;
}

export function userConfigDir(): string {
  return USER_HOME_DIR;
}
