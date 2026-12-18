import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";

import { ModelCatalog, type CatalogModel } from "./catalog.js";
import { streamChatCompletion } from "./llm.js";
import {
  REASONING_EFFORTS,
  parseApiStyle,
  parseCompactionEffortSetting,
  parseModelReasoningEffort,
  parseReasoningEffort,
  projectRoot,
  userConfigDir,
  type ApiStyle,
  type ChatMaxTokensField,
  type CompactionEffortSetting,
  type HarnessConfig,
  type ReasoningEffort,
  type SavedModelCost,
  type SavedModelMetadata,
} from "./config.js";
import { listRunningAgents, runIfNoRunningAgents, type RunningAgentInfo } from "./runningAgents.js";
import { APP_NAME, APP_TITLE, VERSION } from "./version.js";

export type ConfigScope = "personal" | "project";

export interface ConfigUiOptions {
  port?: number;
  open?: boolean;
  projectDir?: string;
  userDir?: string;
  runningAgentsDir?: string;
  env?: NodeJS.ProcessEnv;
  providerCatalogUrl?: string;
  onReady?: (info: { url: string; port: number; token: string }) => void;
}

export interface ConfigUiServer {
  url: string;
  port: number;
  token: string;
  close(): Promise<void>;
  waitUntilClosed(): Promise<void>;
}

type OverrideSource = "env" | "project-dotenv" | "personal-dotenv" | "project-json" | "personal-json" | "default";

interface FieldOverrideInfo {
  source: OverrideSource;
  label: string;
  canClearDotEnv: boolean;
  dotEnvScope?: ConfigScope;
  envKey: string;
}

interface ConfigStateResponse {
  appTitle: string;
  version: string;
  defaultScope: ConfigScope;
  scopes: {
    personal: { path: string; exists: boolean; values: Record<string, unknown> };
    project: { path: string; exists: boolean; values: Record<string, unknown> };
  };
  effective: Record<string, unknown>;
  sources: Record<string, FieldOverrideInfo>;
  issues: string[];
  warnings: string[];
  runningAgents: RunningAgentInfo[];
  defaultDataDir: string;
}

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MODELS_DEV_URL = "https://models.dev/api.json";
const PROVIDER_CATALOG_TIMEOUT_MS = 12_000;

interface SimpleProviderModel {
  id: string;
  name: string;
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
  cost?: SavedModelCost;
}

interface EnrichedCatalogModel extends CatalogModel {
  enrichedFromModelsDev?: boolean;
}

interface SimpleProviderEntry {
  id: string;
  name: string;
  baseUrl: string;
  apiStyle: ApiStyle;
  doc?: string;
  envHint?: string;
  local?: boolean;
  popular?: boolean;
  models: SimpleProviderModel[];
}

interface ProviderCatalogResponse {
  source: "models.dev" | "fallback";
  error?: string;
  providers: SimpleProviderEntry[];
}

const INCOMPATIBLE_NPMS = new Set<string>([
  "@ai-sdk/anthropic",
  "@ai-sdk/google",
  "@ai-sdk/google-vertex",
  "@ai-sdk/amazon-bedrock",
  "@ai-sdk/cohere",
  "@ai-sdk/azure",
]);

const KNOWN_PROVIDER_OVERRIDES: Record<string, { baseUrl: string; apiStyle: ApiStyle }> = {
  openai: { baseUrl: "https://api.openai.com/v1", apiStyle: "responses" },
  groq: { baseUrl: "https://api.groq.com/openai/v1", apiStyle: "chat" },
  xai: { baseUrl: "https://api.x.ai/v1", apiStyle: "chat" },
  mistral: { baseUrl: "https://api.mistral.ai/v1", apiStyle: "chat" },
  togetherai: { baseUrl: "https://api.together.xyz/v1", apiStyle: "chat" },
  "fireworks-ai": { baseUrl: "https://api.fireworks.ai/inference/v1", apiStyle: "chat" },
  cerebras: { baseUrl: "https://api.cerebras.ai/v1", apiStyle: "chat" },
  perplexity: { baseUrl: "https://api.perplexity.ai", apiStyle: "chat" },
};

const POPULAR_PROVIDER_ORDER = [
  "openai",
  "openrouter",
  "deepseek",
  "command-code",
  "groq",
  "xai",
  "mistral",
  "togetherai",
  "fireworks-ai",
  "cerebras",
  "ollama-cloud",
  "ollama-local",
  "lmstudio-local",
];

const BUILTIN_EXTRA_PROVIDERS: SimpleProviderEntry[] = [
  {
    id: "command-code",
    name: "Command Code",
    baseUrl: "https://api.commandcode.ai/provider/v1",
    apiStyle: "chat",
    popular: true,
    models: [],
  },
  {
    id: "ollama-local",
    name: "Ollama (Local)",
    baseUrl: "http://127.0.0.1:11434/v1",
    apiStyle: "chat",
    local: true,
    popular: true,
    models: [],
  },
  {
    id: "lmstudio-local",
    name: "LM Studio (Local)",
    baseUrl: "http://127.0.0.1:1234/v1",
    apiStyle: "chat",
    local: true,
    popular: true,
    models: [],
  },
];

const OFFLINE_FALLBACK_PROVIDERS: SimpleProviderEntry[] = [
  {
    id: "openai",
    name: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    apiStyle: "responses",
    doc: "https://platform.openai.com/docs/models",
    envHint: "OPENAI_API_KEY",
    popular: true,
    models: [],
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    apiStyle: "chat",
    doc: "https://openrouter.ai/models",
    envHint: "OPENROUTER_API_KEY",
    popular: true,
    models: [],
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    apiStyle: "chat",
    doc: "https://api-docs.deepseek.com/",
    envHint: "DEEPSEEK_API_KEY",
    popular: true,
    models: [],
  },
  ...BUILTIN_EXTRA_PROVIDERS,
];

function parseModelsDevCatalog(payload: unknown): SimpleProviderEntry[] {
  if (!isPlainObject(payload)) {
    throw new Error("Provider catalog did not return a JSON object.");
  }
  const byId = new Map<string, SimpleProviderEntry>();

  for (const [key, rawEntry] of Object.entries(payload)) {
    if (!isPlainObject(rawEntry)) continue;
    const id = typeof rawEntry.id === "string" && rawEntry.id.trim().length > 0 ? rawEntry.id.trim() : key;
    const npm = typeof rawEntry.npm === "string" ? rawEntry.npm.trim() : "";
    if (npm.length > 0 && INCOMPATIBLE_NPMS.has(npm)) continue;

    const override = KNOWN_PROVIDER_OVERRIDES[id];
    const rawApi = typeof rawEntry.api === "string" ? rawEntry.api.trim() : "";
    const baseUrl = rawApi.length > 0 ? rawApi : override?.baseUrl ?? "";
    if (baseUrl.length === 0) continue;
    try {
      const parsed = new URL(baseUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
    } catch {
      continue;
    }

    const name = typeof rawEntry.name === "string" && rawEntry.name.trim().length > 0 ? rawEntry.name.trim() : id;
    const doc = typeof rawEntry.doc === "string" && rawEntry.doc.trim().length > 0 ? rawEntry.doc.trim() : undefined;
    const envHint =
      Array.isArray(rawEntry.env) && typeof rawEntry.env[0] === "string" ? rawEntry.env[0].trim() : undefined;
    const apiStyle: ApiStyle = override?.apiStyle ?? "chat";

    const models: SimpleProviderModel[] = [];
    if (isPlainObject(rawEntry.models)) {
      for (const [mKey, rawModel] of Object.entries(rawEntry.models)) {
        if (!isPlainObject(rawModel)) continue;
        const mId = typeof rawModel.id === "string" && rawModel.id.trim().length > 0 ? rawModel.id.trim() : mKey;
        const mName =
          typeof rawModel.name === "string" && rawModel.name.trim().length > 0 ? rawModel.name.trim() : mId;
        const limit = isPlainObject(rawModel.limit) ? rawModel.limit : undefined;
        const contextLength =
          limit && typeof limit.context === "number" && Number.isFinite(limit.context) && limit.context > 0
            ? Math.floor(limit.context)
            : undefined;
        const inputLimit =
          limit && typeof limit.input === "number" && Number.isFinite(limit.input) && limit.input > 0
            ? Math.floor(limit.input)
            : undefined;
        const maxOutputTokens =
          limit && typeof limit.output === "number" && Number.isFinite(limit.output) && limit.output > 0
            ? Math.floor(limit.output)
            : undefined;
        const reasoning = typeof rawModel.reasoning === "boolean" ? rawModel.reasoning : undefined;
        let supportedEfforts: ReasoningEffort[] | undefined;
        if (Array.isArray(rawModel.reasoning_options)) {
          const efforts: ReasoningEffort[] = [];
          for (const opt of rawModel.reasoning_options) {
            if (!isPlainObject(opt) || !Array.isArray(opt.values)) continue;
            for (const v of opt.values) {
              const parsedEffort = parseModelReasoningEffort(v);
              if (parsedEffort !== undefined && !efforts.includes(parsedEffort)) {
                efforts.push(parsedEffort);
              }
            }
          }
          if (efforts.length > 0) {
            supportedEfforts = REASONING_EFFORTS.filter((e) => efforts.includes(e));
          }
        }
        const attachment = typeof rawModel.attachment === "boolean" ? rawModel.attachment : undefined;
        const toolCall = typeof rawModel.tool_call === "boolean" ? rawModel.tool_call : undefined;
        const structuredOutput =
          typeof rawModel.structured_output === "boolean" ? rawModel.structured_output : undefined;
        const temperature = typeof rawModel.temperature === "boolean" ? rawModel.temperature : undefined;
        const modalities = isPlainObject(rawModel.modalities) ? rawModel.modalities : undefined;
        const inputModalities =
          modalities && Array.isArray(modalities.input)
            ? modalities.input
                .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
                .map((v) => v.trim().toLowerCase())
            : undefined;
        const outputModalities =
          modalities && Array.isArray(modalities.output)
            ? modalities.output
                .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
                .map((v) => v.trim().toLowerCase())
            : undefined;
        const supportsImages =
          inputModalities && inputModalities.length > 0
            ? inputModalities.includes("image")
            : undefined;
        let cost: SavedModelCost | undefined;
        if (isPlainObject(rawModel.cost)) {
          const c: SavedModelCost = {};
          if (typeof rawModel.cost.input === "number" && Number.isFinite(rawModel.cost.input) && rawModel.cost.input >= 0) {
            c.input = rawModel.cost.input;
          }
          if (typeof rawModel.cost.output === "number" && Number.isFinite(rawModel.cost.output) && rawModel.cost.output >= 0) {
            c.output = rawModel.cost.output;
          }
          if (
            typeof rawModel.cost.cache_read === "number" &&
            Number.isFinite(rawModel.cost.cache_read) &&
            rawModel.cost.cache_read >= 0
          ) {
            c.cacheRead = rawModel.cost.cache_read;
          }
          if (
            typeof rawModel.cost.cache_write === "number" &&
            Number.isFinite(rawModel.cost.cache_write) &&
            rawModel.cost.cache_write >= 0
          ) {
            c.cacheWrite = rawModel.cost.cache_write;
          }
          if (Object.keys(c).length > 0) cost = c;
        }
        models.push({
          id: mId,
          name: mName,
          ...(contextLength === undefined ? {} : { contextLength }),
          ...(inputLimit === undefined ? {} : { inputLimit }),
          ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
          ...(reasoning === undefined ? {} : { reasoning }),
          ...(supportedEfforts === undefined ? {} : { supportedEfforts }),
          ...(attachment === undefined ? {} : { attachment }),
          ...(toolCall === undefined ? {} : { toolCall }),
          ...(structuredOutput === undefined ? {} : { structuredOutput }),
          ...(temperature === undefined ? {} : { temperature }),
          ...(inputModalities && inputModalities.length > 0 ? { inputModalities } : {}),
          ...(outputModalities && outputModalities.length > 0 ? { outputModalities } : {}),
          ...(supportsImages === undefined ? {} : { supportsImages }),
          ...(cost === undefined ? {} : { cost }),
        });
      }
    }
    models.sort((a, b) => a.id.localeCompare(b.id));

    const host = new URL(baseUrl).hostname.toLowerCase();
    const local = host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
    const popular = POPULAR_PROVIDER_ORDER.includes(id);

    byId.set(id, {
      id,
      name,
      baseUrl,
      apiStyle,
      ...(doc ? { doc } : {}),
      ...(envHint ? { envHint } : {}),
      ...(local ? { local: true } : {}),
      ...(popular ? { popular: true } : {}),
      models,
    });
  }

  for (const extra of BUILTIN_EXTRA_PROVIDERS) {
    if (!byId.has(extra.id)) {
      byId.set(extra.id, extra);
    }
  }

  const providers = [...byId.values()];
  providers.sort((a, b) => {
    const aPop = POPULAR_PROVIDER_ORDER.indexOf(a.id);
    const bPop = POPULAR_PROVIDER_ORDER.indexOf(b.id);
    if (aPop !== -1 && bPop !== -1) return aPop - bPop;
    if (aPop !== -1) return -1;
    if (bPop !== -1) return 1;
    return a.name.localeCompare(b.name);
  });
  return providers;
}

async function fetchProviderCatalog(catalogUrl: string): Promise<ProviderCatalogResponse> {
  try {
    const response = await fetch(catalogUrl, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(PROVIDER_CATALOG_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const payload: unknown = await response.json();
    const providers = parseModelsDevCatalog(payload);
    if (providers.length === 0) {
      throw new Error("No compatible providers found in catalog.");
    }
    return { source: "models.dev", providers };
  } catch (error) {
    return {
      source: "fallback",
      error: `Could not reach models.dev (${error instanceof Error ? error.message : String(error)}). Showing built-in providers.`,
      providers: OFFLINE_FALLBACK_PROVIDERS,
    };
  }
}

function normalizeUrlForMatch(url: string): string {
  return url.trim().replace(/\/+$/u, "").toLowerCase();
}

function enrichModelsWithCatalog(
  models: CatalogModel[],
  catalog: ProviderCatalogResponse | undefined,
  baseUrl: string,
): { models: EnrichedCatalogModel[]; enrichedCount: number } {
  if (!catalog || catalog.providers.length === 0) {
    return { models, enrichedCount: 0 };
  }

  const normalizedBase = normalizeUrlForMatch(baseUrl);
  const matchingProvider = catalog.providers.find(
    (p) => normalizeUrlForMatch(p.baseUrl) === normalizedBase,
  );

  const preferredExact = new Map<string, SimpleProviderModel>();
  const globalExact = new Map<string, SimpleProviderModel>();
  const globalSuffix = new Map<string, SimpleProviderModel>();

  if (matchingProvider) {
    for (const m of matchingProvider.models) {
      preferredExact.set(m.id.toLowerCase(), m);
    }
  }
  for (const p of catalog.providers) {
    for (const m of p.models) {
      const lower = m.id.toLowerCase();
      if (!globalExact.has(lower)) globalExact.set(lower, m);
      const slashIdx = lower.lastIndexOf("/");
      const bare = slashIdx >= 0 ? lower.slice(slashIdx + 1) : lower;
      if (!globalSuffix.has(bare)) globalSuffix.set(bare, m);
    }
  }

  let enrichedCount = 0;
  const enriched: EnrichedCatalogModel[] = models.map((model) => {
    const lower = model.id.toLowerCase();
    const slashIdx = lower.lastIndexOf("/");
    const bare = slashIdx >= 0 ? lower.slice(slashIdx + 1) : lower;
    const match =
      preferredExact.get(lower) ??
      globalExact.get(lower) ??
      preferredExact.get(bare) ??
      globalSuffix.get(bare);

    if (!match) return model;

    let changed = false;
    const next: EnrichedCatalogModel = { ...model };
    if ((!next.name || next.name === next.id) && match.name && match.name !== next.id) {
      next.name = match.name;
      changed = true;
    }
    if (next.contextLength === undefined && match.contextLength !== undefined) {
      next.contextLength = match.contextLength;
      changed = true;
    }
    if (next.inputLimit === undefined && match.inputLimit !== undefined) {
      next.inputLimit = match.inputLimit;
      changed = true;
    }
    if (next.maxOutputTokens === undefined && match.maxOutputTokens !== undefined) {
      next.maxOutputTokens = match.maxOutputTokens;
      changed = true;
    }
    if (next.reasoning === undefined && match.reasoning !== undefined) {
      next.reasoning = match.reasoning;
      changed = true;
    }
    if (next.supportedEfforts === undefined && match.supportedEfforts !== undefined) {
      next.supportedEfforts = match.supportedEfforts;
      changed = true;
    }
    if (next.attachment === undefined && match.attachment !== undefined) {
      next.attachment = match.attachment;
      changed = true;
    }
    if (next.toolCall === undefined && match.toolCall !== undefined) {
      next.toolCall = match.toolCall;
      changed = true;
    }
    if (next.structuredOutput === undefined && match.structuredOutput !== undefined) {
      next.structuredOutput = match.structuredOutput;
      changed = true;
    }
    if (next.temperature === undefined && match.temperature !== undefined) {
      next.temperature = match.temperature;
      changed = true;
    }
    if (next.inputModalities === undefined && match.inputModalities !== undefined) {
      next.inputModalities = match.inputModalities;
      changed = true;
    }
    if (next.outputModalities === undefined && match.outputModalities !== undefined) {
      next.outputModalities = match.outputModalities;
      changed = true;
    }
    if (next.supportsImages === undefined && match.supportsImages !== undefined) {
      next.supportsImages = match.supportsImages;
      changed = true;
    }
    if (next.cost === undefined && match.cost !== undefined) {
      next.cost = match.cost;
      changed = true;
    }
    if (changed) {
      next.enrichedFromModelsDev = true;
      enrichedCount += 1;
    }
    return next;
  });

  return { models: enriched, enrichedCount };
}

const ALL_CONFIG_KEYS = [
  "baseUrl",
  "apiKey",
  "model",
  "availableModels",
  "modelCatalog",
  "apiStyle",
  "reasoningEffort",
  "autoCompact",
  "precomputeCompaction",
  "contextWindow",
  "compactBuffer",
  "keepRecentTokens",
  "summaryMaxTokens",
  "archivedMessageLimit",
  "compactionEffort",
  "compactionModel",
  "compactionModels",
  "modelRoles",
  "modelEfforts",
  "maxSteps",
  "maxTokens",
  "temperature",
  "requestRetries",
  "requestRetryDelayMs",
  "requestTimeoutMs",
  "shellTimeoutMs",
  "webSearchUrl",
  "apiKeyHeader",
  "apiKeyPrefix",
  "apiKeyQueryParam",
  "maxTokensField",
  "includeStreamUsage",
  "responseStore",
  "responsesPreviousResponseId",
  "replayReasoningItems",
  "sessionIdHeaders",
  "user",
  "promptCacheKey",
  "safetyIdentifier",
  "serviceTier",
  "extraHeaders",
  "extraBody",
  "chatExtraBody",
  "responsesExtraBody",
  "metadata",
  "providerRouting",
  "dataDir",
  "trustedExtensionDirs",
  "fullAccess",
  "debug",
] as const;

const KNOWN_KEY_SET = new Set<string>(ALL_CONFIG_KEYS);
const JSON_ONLY_KEYS = new Set<string>(["compactionModels", "modelRoles", "modelEfforts", "modelCatalog"]);
const BOOLEAN_KEYS = new Set<string>([
  "autoCompact",
  "precomputeCompaction",
  "includeStreamUsage",
  "responseStore",
  "responsesPreviousResponseId",
  "replayReasoningItems",
  "fullAccess",
  "debug",
]);

function envKeyFor(key: string): string {
  return `POCKET_HARNESS_${key.replace(/[A-Z]/g, (letter) => `_${letter}`).toUpperCase()}`;
}

function parseDotEnvFile(filePath: string): Record<string, string> {
  if (!fs.existsSync(filePath)) return {};
  let text: string;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch {
    return {};
  }
  const result: Record<string, string> = {};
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
    if (result[key] === undefined) result[key] = value;
  }
  return result;
}

function readJsonFile(filePath: string): { exists: boolean; data: Record<string, unknown>; issue?: string } {
  if (!fs.existsSync(filePath)) return { exists: false, data: {} };
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { exists: true, data: {}, issue: `${filePath} must contain a JSON object.` };
    }
    return { exists: true, data: parsed as Record<string, unknown> };
  } catch (error) {
    return {
      exists: true,
      data: {},
      issue: `Could not read ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function writeFileAtomic(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  let fileMode = 0o600;
  try {
    fileMode = fs.statSync(filePath).mode & 0o777;
  } catch {
    // New file defaults to owner read/write only.
  }
  const tempPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tempPath, content, { encoding: "utf8", mode: fileMode });
    try {
      fs.chmodSync(tempPath, fileMode);
    } catch {
      // Ignore on filesystems that do not support POSIX chmod.
    }
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch {
      // Ignore cleanup failures.
    }
    throw error;
  }
}

function removeDotEnvKey(filePath: string, envKey: string): boolean {
  if (!fs.existsSync(filePath)) return false;
  const text = fs.readFileSync(filePath, "utf8");
  const lineEnding = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  let removed = false;
  const kept = lines.filter((rawLine) => {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) return true;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (match && match[1] === envKey) {
      removed = true;
      return false;
    }
    return true;
  });
  if (!removed) return false;
  writeFileAtomic(filePath, kept.join(lineEnding));
  return true;
}

function parseBoolString(value: string): boolean | undefined {
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function resolveRawKeyValue(
  key: string,
  env: NodeJS.ProcessEnv,
  projectDotEnv: Record<string, string>,
  personalDotEnv: Record<string, string>,
  projectJson: Record<string, unknown>,
  personalJson: Record<string, unknown>,
): { value: unknown; fromEnvString: boolean; info: FieldOverrideInfo } {
  const eKey = envKeyFor(key);
  if (!JSON_ONLY_KEYS.has(key)) {
    const rawEnv = env[eKey];
    if (rawEnv !== undefined) {
      if (key === "apiKeyPrefix" || rawEnv.trim().length > 0) {
        return {
          value: key === "apiKeyPrefix" ? rawEnv : rawEnv.trim(),
          fromEnvString: true,
          info: { source: "env", label: "Environment", canClearDotEnv: false, envKey: eKey },
        };
      }
      // Defined in process env as empty: blocks .env loading, falls through to JSON.
    } else if (projectDotEnv[eKey] !== undefined) {
      const rawProjEnv = projectDotEnv[eKey]!;
      if (key === "apiKeyPrefix" || rawProjEnv.trim().length > 0) {
        return {
          value: key === "apiKeyPrefix" ? rawProjEnv : rawProjEnv.trim(),
          fromEnvString: true,
          info: {
            source: "project-dotenv",
            label: "Project .env",
            canClearDotEnv: true,
            dotEnvScope: "project",
            envKey: eKey,
          },
        };
      }
      // Defined in project .env as empty: blocks personal .env, falls through to JSON.
    } else if (personalDotEnv[eKey] !== undefined) {
      const rawUserEnv = personalDotEnv[eKey]!;
      if (key === "apiKeyPrefix" || rawUserEnv.trim().length > 0) {
        return {
          value: key === "apiKeyPrefix" ? rawUserEnv : rawUserEnv.trim(),
          fromEnvString: true,
          info: {
            source: "personal-dotenv",
            label: "Personal .env",
            canClearDotEnv: true,
            dotEnvScope: "personal",
            envKey: eKey,
          },
        };
      }
    }
  }
  if (projectJson[key] !== undefined) {
    return {
      value: projectJson[key],
      fromEnvString: false,
      info: { source: "project-json", label: "Project settings", canClearDotEnv: false, envKey: eKey },
    };
  }
  if (personalJson[key] !== undefined) {
    return {
      value: personalJson[key],
      fromEnvString: false,
      info: { source: "personal-json", label: "Personal settings", canClearDotEnv: false, envKey: eKey },
    };
  }
  return {
    value: undefined,
    fromEnvString: false,
    info: { source: "default", label: "Default", canClearDotEnv: false, envKey: eKey },
  };
}

function normalizeEffectiveValue(key: string, value: unknown, fromEnvString: boolean): unknown {
  if (!fromEnvString || typeof value !== "string") return value;
  if (BOOLEAN_KEYS.has(key)) {
    const parsed = parseBoolString(value);
    return parsed === undefined ? value : parsed;
  }
  if (key === "apiStyle") {
    return parseApiStyle(value) ?? value;
  }
  if (key === "reasoningEffort") {
    return parseReasoningEffort(value) ?? value;
  }
  if (key === "compactionEffort") {
    return parseCompactionEffortSetting(value) ?? value;
  }
  return value;
}

function validateAndSanitizePatch(
  input: Record<string, unknown>,
): { sanitized: Record<string, unknown>; errors: string[] } {
  const sanitized: Record<string, unknown> = {};
  const errors: string[] = [];

  const checkString = (key: string, allowEmptyRaw = false): void => {
    const value = input[key];
    if (value === undefined || value === null) return;
    if (typeof value !== "string") {
      errors.push(`${key} must be text.`);
      return;
    }
    if (allowEmptyRaw) {
      sanitized[key] = value;
      return;
    }
    const trimmed = value.trim();
    if (trimmed.length > 0) sanitized[key] = trimmed;
  };

  const checkNumber = (
    key: string,
    opts: { integer?: boolean; min?: number; max?: number } = {},
  ): void => {
    const raw = input[key];
    if (raw === undefined || raw === null || raw === "") return;
    const num = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw.trim()) : Number.NaN;
    if (!Number.isFinite(num)) {
      errors.push(`${key} must be a valid number.`);
      return;
    }
    if (opts.integer && !Number.isInteger(num)) {
      errors.push(`${key} must be a whole number.`);
      return;
    }
    if (opts.min !== undefined && num < opts.min) {
      errors.push(`${key} must be at least ${opts.min}.`);
      return;
    }
    if (opts.max !== undefined && num > opts.max) {
      errors.push(`${key} must be at most ${opts.max}.`);
      return;
    }
    sanitized[key] = num;
  };

  const checkBoolean = (key: string): void => {
    const raw = input[key];
    if (raw === undefined || raw === null || raw === "") return;
    if (typeof raw === "boolean") {
      sanitized[key] = raw;
      return;
    }
    if (typeof raw === "string") {
      const parsed = parseBoolString(raw);
      if (parsed !== undefined) {
        sanitized[key] = parsed;
        return;
      }
    }
    errors.push(`${key} must be true or false.`);
  };

  const checkStringList = (key: string): void => {
    const raw = input[key];
    if (raw === undefined || raw === null) return;
    if (typeof raw === "string") {
      const list = raw
        .split(/[,\r\n]+/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      sanitized[key] = list;
      return;
    }
    if (Array.isArray(raw)) {
      if (!raw.every((entry) => typeof entry === "string")) {
        errors.push(`${key} must be a list of text items.`);
        return;
      }
      const list = raw.map((s) => s.trim()).filter((s) => s.length > 0);
      sanitized[key] = list;
      return;
    }
    errors.push(`${key} must be a list of text items.`);
  };

  const checkJsonObject = (key: string, stringValuesOnly = false): void => {
    const raw = input[key];
    if (raw === undefined || raw === null || raw === "") return;
    let parsed: unknown = raw;
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (trimmed.length === 0) return;
      try {
        parsed = JSON.parse(trimmed);
      } catch (error) {
        errors.push(`${key} must be valid JSON: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
    }
    if (!isPlainObject(parsed)) {
      errors.push(`${key} must be a JSON object.`);
      return;
    }
    if (stringValuesOnly) {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v !== "string") {
          errors.push(`${key}.${k} must be a string.`);
          return;
        }
        out[k] = v;
      }
      sanitized[key] = out;
      return;
    }
    sanitized[key] = parsed;
  };

  const checkModelRefMap = (key: string): void => {
    const raw = input[key];
    if (raw === undefined || raw === null || raw === "") return;
    let parsed: unknown = raw;
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (trimmed.length === 0) return;
      try {
        parsed = JSON.parse(trimmed);
      } catch (error) {
        errors.push(`${key} must be valid JSON: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
    }
    if (!isPlainObject(parsed)) {
      errors.push(`${key} must be a JSON object mapping names to model IDs.`);
      return;
    }
    const out: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(parsed)) {
      const name = k.trim();
      if (name.length === 0) continue;
      if (typeof v === "string") {
        const trimmed = v.trim();
        if (trimmed.length > 0) out[name] = [trimmed];
      } else if (Array.isArray(v)) {
        const refs: string[] = [];
        for (const item of v) {
          if (typeof item !== "string" || item.trim().length === 0) {
            errors.push(`${key}.${name} entries must be non-empty model names.`);
            return;
          }
          refs.push(item.trim());
        }
        if (refs.length > 0) out[name] = refs;
      } else {
        errors.push(`${key}.${name} must be a model name or a list of model names.`);
        return;
      }
    }
    sanitized[key] = out;
  };

  const checkModelEfforts = (): void => {
    const raw = input.modelEfforts;
    if (raw === undefined || raw === null || raw === "") return;
    let parsed: unknown = raw;
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (trimmed.length === 0) return;
      try {
        parsed = JSON.parse(trimmed);
      } catch (error) {
        errors.push(`modelEfforts must be valid JSON: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
    }
    if (!isPlainObject(parsed)) {
      errors.push("modelEfforts must be a JSON object mapping model IDs to effort lists.");
      return;
    }
    const out: Record<string, ReasoningEffort[]> = {};
    for (const [modelId, entry] of Object.entries(parsed)) {
      if (!Array.isArray(entry)) {
        errors.push(`modelEfforts.${modelId} must be a list of effort levels.`);
        return;
      }
      const efforts: ReasoningEffort[] = [];
      for (const value of entry) {
        const effort = parseModelReasoningEffort(value);
        if (effort === undefined) {
          errors.push(`modelEfforts.${modelId} has an unknown effort level: ${String(value)}.`);
          return;
        }
        if (!efforts.includes(effort)) efforts.push(effort);
      }
      if (efforts.length > 0) out[modelId.trim()] = efforts;
    }
    sanitized.modelEfforts = out;
  };

  const checkModelCatalog = (): void => {
    const raw = input.modelCatalog;
    if (raw === undefined || raw === null || raw === "") return;
    let parsed: unknown = raw;
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (trimmed.length === 0) return;
      try {
        parsed = JSON.parse(trimmed);
      } catch (error) {
        errors.push(`modelCatalog must be valid JSON: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
    }
    if (!isPlainObject(parsed)) {
      errors.push("modelCatalog must be a JSON object mapping model IDs to metadata objects.");
      return;
    }
    const out: Record<string, SavedModelMetadata> = {};
    for (const [modelId, entry] of Object.entries(parsed)) {
      const trimmedId = modelId.trim();
      if (trimmedId.length === 0) continue;
      if (!isPlainObject(entry)) {
        errors.push(`modelCatalog.${modelId} must be an object.`);
        return;
      }
      const meta: SavedModelMetadata = {};
      if (typeof entry.name === "string" && entry.name.trim().length > 0) {
        meta.name = entry.name.trim();
      }
      if (typeof entry.contextLength === "number" && Number.isFinite(entry.contextLength) && entry.contextLength > 0) {
        meta.contextLength = Math.floor(entry.contextLength);
      }
      if (typeof entry.inputLimit === "number" && Number.isFinite(entry.inputLimit) && entry.inputLimit > 0) {
        meta.inputLimit = Math.floor(entry.inputLimit);
      }
      if (
        typeof entry.maxOutputTokens === "number" &&
        Number.isFinite(entry.maxOutputTokens) &&
        entry.maxOutputTokens > 0
      ) {
        meta.maxOutputTokens = Math.floor(entry.maxOutputTokens);
      }
      if (typeof entry.reasoning === "boolean") {
        meta.reasoning = entry.reasoning;
      }
      if (Array.isArray(entry.supportedEfforts)) {
        const efforts: ReasoningEffort[] = [];
        for (const value of entry.supportedEfforts) {
          const effort = parseModelReasoningEffort(value);
          if (effort !== undefined && !efforts.includes(effort)) efforts.push(effort);
        }
        if (efforts.length > 0) meta.supportedEfforts = efforts;
      }
      if (typeof entry.attachment === "boolean") meta.attachment = entry.attachment;
      if (typeof entry.toolCall === "boolean") meta.toolCall = entry.toolCall;
      if (typeof entry.structuredOutput === "boolean") meta.structuredOutput = entry.structuredOutput;
      if (typeof entry.temperature === "boolean") meta.temperature = entry.temperature;
      if (Array.isArray(entry.inputModalities)) {
        const mods = entry.inputModalities
          .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
          .map((v) => v.trim().toLowerCase());
        if (mods.length > 0) meta.inputModalities = mods;
      }
      if (Array.isArray(entry.outputModalities)) {
        const mods = entry.outputModalities
          .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
          .map((v) => v.trim().toLowerCase());
        if (mods.length > 0) meta.outputModalities = mods;
      }
      if (typeof entry.supportsImages === "boolean") {
        meta.supportsImages = entry.supportsImages;
      } else if (meta.inputModalities) {
        meta.supportsImages = meta.inputModalities.includes("image");
      }
      if (entry.maxTokensField === "max_tokens" || entry.maxTokensField === "max_completion_tokens") {
        meta.maxTokensField = entry.maxTokensField;
      }
      if (isPlainObject(entry.cost)) {
        const cost: SavedModelCost = {};
        if (typeof entry.cost.input === "number" && Number.isFinite(entry.cost.input) && entry.cost.input >= 0) {
          cost.input = entry.cost.input;
        }
        if (typeof entry.cost.output === "number" && Number.isFinite(entry.cost.output) && entry.cost.output >= 0) {
          cost.output = entry.cost.output;
        }
        if (
          typeof entry.cost.cacheRead === "number" &&
          Number.isFinite(entry.cost.cacheRead) &&
          entry.cost.cacheRead >= 0
        ) {
          cost.cacheRead = entry.cost.cacheRead;
        }
        if (
          typeof entry.cost.cacheWrite === "number" &&
          Number.isFinite(entry.cost.cacheWrite) &&
          entry.cost.cacheWrite >= 0
        ) {
          cost.cacheWrite = entry.cost.cacheWrite;
        }
        if (Object.keys(cost).length > 0) meta.cost = cost;
      }
      if (Object.keys(meta).length > 0) out[trimmedId] = meta;
    }
    sanitized.modelCatalog = out;
  };

  // Validate baseUrl
  checkString("baseUrl");
  if (typeof sanitized.baseUrl === "string") {
    try {
      const parsedUrl = new URL(sanitized.baseUrl);
      if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
        errors.push("Provider URL must start with http:// or https://.");
      }
    } catch {
      errors.push("Provider URL is not a valid web address.");
    }
  }

  checkString("apiKey");
  checkString("model");
  checkStringList("availableModels");
  checkModelCatalog();

  // apiStyle
  if (input.apiStyle !== undefined && input.apiStyle !== null && input.apiStyle !== "") {
    const parsed = parseApiStyle(input.apiStyle);
    if (parsed === undefined) {
      errors.push("API style must be chat or responses.");
    } else {
      sanitized.apiStyle = parsed;
    }
  }

  // reasoningEffort
  if (input.reasoningEffort !== undefined && input.reasoningEffort !== null && input.reasoningEffort !== "") {
    const parsed = parseReasoningEffort(input.reasoningEffort);
    if (parsed === undefined) {
      errors.push(`Reasoning effort must be one of: ${REASONING_EFFORTS.join(", ")}.`);
    } else {
      sanitized.reasoningEffort = parsed;
    }
  }

  // compactionEffort
  if (input.compactionEffort !== undefined && input.compactionEffort !== null && input.compactionEffort !== "") {
    const parsed = parseCompactionEffortSetting(input.compactionEffort);
    if (parsed === undefined) {
      errors.push("Compaction effort must be inherit, off, low, medium, high, xhigh, or max.");
    } else {
      sanitized.compactionEffort = parsed;
    }
  }

  // compactBuffer
  if (input.compactBuffer !== undefined && input.compactBuffer !== null && input.compactBuffer !== "") {
    const raw = input.compactBuffer;
    if (typeof raw === "number") {
      if (Number.isFinite(raw) && raw >= 0) {
        sanitized.compactBuffer = raw;
      } else {
        errors.push("Compact buffer must be a non-negative token count or a percentage from 1% to 99%.");
      }
    } else if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (trimmed.length > 0) {
        if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
          sanitized.compactBuffer = Number(trimmed);
        } else {
          const pct = /^(\d+(?:\.\d+)?)%$/u.exec(trimmed);
          if (pct !== null && Number(pct[1]) >= 1 && Number(pct[1]) < 100) {
            sanitized.compactBuffer = `${Number(pct[1])}%`;
          } else {
            errors.push("Compact buffer must be a non-negative token count or a percentage from 1% to 99%.");
          }
        }
      }
    } else {
      errors.push("Compact buffer must be a non-negative token count or a percentage from 1% to 99%.");
    }
  }

  const checkTokenOrPercent = (
    key: string,
    label: string,
    opts: { minTokens: number; minPercent: number },
  ): void => {
    const raw = input[key];
    if (raw === undefined || raw === null || raw === "") return;
    if (typeof raw === "number") {
      if (Number.isFinite(raw) && Number.isInteger(raw) && raw >= opts.minTokens) {
        sanitized[key] = raw;
      } else {
        errors.push(
          `${label} must be a whole token count (>= ${opts.minTokens}) or a percentage from ${opts.minPercent}% to 99%.`,
        );
      }
      return;
    }
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (trimmed.length === 0) return;
      if (/^\d+$/u.test(trimmed)) {
        const numeric = Number(trimmed);
        if (Number.isFinite(numeric) && numeric >= opts.minTokens) {
          sanitized[key] = numeric;
          return;
        }
      }
      const pct = /^(\d+(?:\.\d+)?)%$/u.exec(trimmed);
      if (pct !== null && Number(pct[1]) >= opts.minPercent && Number(pct[1]) < 100) {
        sanitized[key] = `${Number(pct[1])}%`;
        return;
      }
    }
    errors.push(
      `${label} must be a whole token count (>= ${opts.minTokens}) or a percentage from ${opts.minPercent}% to 99%.`,
    );
  };

  checkBoolean("autoCompact");
  checkBoolean("precomputeCompaction");
  checkNumber("contextWindow", { integer: true, min: 256 });
  checkTokenOrPercent("keepRecentTokens", "Keep recent history", { minTokens: 0, minPercent: 0 });
  checkTokenOrPercent("summaryMaxTokens", "Maximum summary size", { minTokens: 1, minPercent: 1 });
  checkNumber("archivedMessageLimit", { integer: true, min: 1, max: 100_000 });
  checkStringList("compactionModel");
  checkModelRefMap("compactionModels");
  checkModelRefMap("modelRoles");
  checkModelEfforts();

  checkNumber("maxSteps", { integer: true, min: 1 });
  checkNumber("maxTokens", { integer: true, min: 1 });
  checkNumber("temperature", { min: 0, max: 2 });
  checkNumber("requestRetries", { integer: true, min: 0, max: 10 });
  checkNumber("requestRetryDelayMs", { integer: true, min: 0 });
  checkNumber("requestTimeoutMs", { integer: true, min: 1000 });
  checkNumber("shellTimeoutMs", { integer: true, min: 1000 });
  checkString("webSearchUrl");

  checkString("apiKeyHeader");
  checkString("apiKeyPrefix", true);
  checkString("apiKeyQueryParam");

  if (input.maxTokensField !== undefined && input.maxTokensField !== null && input.maxTokensField !== "") {
    if (input.maxTokensField === "max_tokens" || input.maxTokensField === "max_completion_tokens") {
      sanitized.maxTokensField = input.maxTokensField;
    } else {
      errors.push("Max tokens field must be max_tokens or max_completion_tokens.");
    }
  }

  checkBoolean("includeStreamUsage");
  checkBoolean("responseStore");
  checkBoolean("responsesPreviousResponseId");
  checkBoolean("replayReasoningItems");
  checkStringList("sessionIdHeaders");

  checkString("user");
  checkString("promptCacheKey");
  checkString("safetyIdentifier");
  checkString("serviceTier");

  checkJsonObject("extraHeaders", true);
  checkJsonObject("extraBody");
  checkJsonObject("chatExtraBody");
  checkJsonObject("responsesExtraBody");
  checkJsonObject("metadata");
  checkJsonObject("providerRouting");

  checkString("dataDir");
  checkStringList("trustedExtensionDirs");
  checkBoolean("fullAccess");
  checkBoolean("debug");

  return { sanitized, errors };
}

async function buildState(
  projectDir: string,
  userDir: string,
  env: NodeJS.ProcessEnv,
  runningAgentsDir: string,
): Promise<ConfigStateResponse> {
  const personalJsonPath = path.join(userDir, "config.json");
  const projectJsonPath = path.join(projectDir, "config.json");
  const personalDotEnvPath = path.join(userDir, ".env");
  const projectDotEnvPath = path.join(projectDir, ".env");

  const personalJsonFile = readJsonFile(personalJsonPath);
  const projectJsonFile = readJsonFile(projectJsonPath);
  const personalDotEnv = parseDotEnvFile(personalDotEnvPath);
  const projectDotEnv = parseDotEnvFile(projectDotEnvPath);

  const issues: string[] = [];
  const warnings: string[] = [];
  if (personalJsonFile.issue) issues.push(personalJsonFile.issue);
  if (projectJsonFile.issue) issues.push(projectJsonFile.issue);

  const effective: Record<string, unknown> = {};
  const sources: Record<string, FieldOverrideInfo> = {};

  for (const key of ALL_CONFIG_KEYS) {
    const resolved = resolveRawKeyValue(
      key,
      env,
      projectDotEnv,
      personalDotEnv,
      projectJsonFile.data,
      personalJsonFile.data,
    );
    sources[key] = resolved.info;
    if (resolved.value !== undefined) {
      effective[key] = normalizeEffectiveValue(key, resolved.value, resolved.fromEnvString);
    }
  }

  // Validate effective essentials for quick status display
  const baseUrl = typeof effective.baseUrl === "string" ? effective.baseUrl.trim() : "";
  const model = typeof effective.model === "string" ? effective.model.trim() : "";
  const apiKey = typeof effective.apiKey === "string" ? effective.apiKey.trim() : "";

  if (baseUrl.length === 0) {
    issues.push("Provider URL is not set.");
  } else {
    try {
      const parsedUrl = new URL(baseUrl);
      if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
        issues.push("Provider URL must start with http:// or https://.");
      } else if (apiKey.length === 0) {
        const host = parsedUrl.hostname.toLowerCase();
        const local = host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
        if (!local) {
          warnings.push("API key is empty; remote providers usually require one.");
        }
      }
    } catch {
      issues.push("Provider URL is not a valid web address.");
    }
  }
  if (model.length === 0) {
    issues.push("Model is not set.");
  }

  const defaultScope: ConfigScope = projectJsonFile.exists && !personalJsonFile.exists ? "project" : "personal";

  return {
    appTitle: APP_TITLE,
    version: VERSION,
    defaultScope,
    scopes: {
      personal: {
        path: personalJsonPath,
        exists: personalJsonFile.exists,
        values: personalJsonFile.data,
      },
      project: {
        path: projectJsonPath,
        exists: projectJsonFile.exists,
        values: projectJsonFile.data,
      },
    },
    effective,
    sources,
    issues,
    warnings,
    runningAgents: await (async () => {
      try {
        return await listRunningAgents(runningAgentsDir);
      } catch (error) {
        issues.push(
          `Could not inspect running agents: ${error instanceof Error ? error.message : String(error)}`,
        );
        return [];
      }
    })(),
    defaultDataDir: path.join(os.homedir(), APP_NAME),
  };
}

function buildTestConfig(draft: Record<string, unknown>): { config?: HarnessConfig; error?: string } {
  const { sanitized, errors } = validateAndSanitizePatch(draft);
  if (errors.length > 0) {
    return { error: errors[0]! };
  }
  const baseUrl = typeof sanitized.baseUrl === "string" ? sanitized.baseUrl : "";
  if (baseUrl.length === 0) {
    return { error: "Enter a Provider URL before testing the connection." };
  }
  const apiKeyHeader = typeof sanitized.apiKeyHeader === "string" ? sanitized.apiKeyHeader : "Authorization";
  const apiKeyPrefix =
    typeof sanitized.apiKeyPrefix === "string"
      ? sanitized.apiKeyPrefix
      : apiKeyHeader.toLowerCase() === "authorization"
        ? "Bearer "
        : "";
  const config: HarnessConfig = {
    baseUrl,
    apiKey: typeof sanitized.apiKey === "string" ? sanitized.apiKey : "",
    model: typeof sanitized.model === "string" ? sanitized.model : "",
    ...(Array.isArray(sanitized.availableModels) && sanitized.availableModels.length > 0
      ? { availableModels: sanitized.availableModels as string[] }
      : {}),
    ...(isPlainObject(sanitized.modelCatalog) && Object.keys(sanitized.modelCatalog).length > 0
      ? { modelCatalog: sanitized.modelCatalog as Record<string, SavedModelMetadata> }
      : {}),
    apiStyle: (sanitized.apiStyle as ApiStyle | undefined) ?? "chat",
    apiKeyHeader,
    apiKeyPrefix,
    ...(typeof sanitized.apiKeyQueryParam === "string"
      ? { apiKeyQueryParam: sanitized.apiKeyQueryParam }
      : {}),
    maxTokensField: (sanitized.maxTokensField as ChatMaxTokensField | undefined) ?? "max_tokens",
    includeStreamUsage: typeof sanitized.includeStreamUsage === "boolean" ? sanitized.includeStreamUsage : true,
    ...(typeof sanitized.responseStore === "boolean" ? { responseStore: sanitized.responseStore } : {}),
    ...(typeof sanitized.responsesPreviousResponseId === "boolean"
      ? { responsesPreviousResponseId: sanitized.responsesPreviousResponseId }
      : {}),
    replayReasoningItems:
      typeof sanitized.replayReasoningItems === "boolean" ? sanitized.replayReasoningItems : true,
    sessionIdHeaders: Array.isArray(sanitized.sessionIdHeaders)
      ? (sanitized.sessionIdHeaders as string[])
      : ["CommandCode-Session-Id", "x-session-id", "x-opencode-session"],
    extraHeaders: isPlainObject(sanitized.extraHeaders)
      ? (sanitized.extraHeaders as Record<string, string>)
      : {},
    extraBody: isPlainObject(sanitized.extraBody) ? sanitized.extraBody : {},
    chatExtraBody: isPlainObject(sanitized.chatExtraBody) ? sanitized.chatExtraBody : {},
    responsesExtraBody: isPlainObject(sanitized.responsesExtraBody) ? sanitized.responsesExtraBody : {},
    ...(typeof sanitized.user === "string" ? { user: sanitized.user } : {}),
    ...(isPlainObject(sanitized.metadata) ? { metadata: sanitized.metadata } : {}),
    ...(typeof sanitized.promptCacheKey === "string" ? { promptCacheKey: sanitized.promptCacheKey } : {}),
    ...(typeof sanitized.safetyIdentifier === "string"
      ? { safetyIdentifier: sanitized.safetyIdentifier }
      : {}),
    ...(typeof sanitized.serviceTier === "string" ? { serviceTier: sanitized.serviceTier } : {}),
    ...(isPlainObject(sanitized.providerRouting) ? { providerRouting: sanitized.providerRouting } : {}),
    requestRetries: typeof sanitized.requestRetries === "number" ? sanitized.requestRetries : 3,
    requestRetryDelayMs: typeof sanitized.requestRetryDelayMs === "number" ? sanitized.requestRetryDelayMs : 500,
    reasoningEffort: sanitized.reasoningEffort as ReasoningEffort | undefined,
    compactionModel: Array.isArray(sanitized.compactionModel) ? (sanitized.compactionModel as string[]) : [],
    compactionModels: isPlainObject(sanitized.compactionModels)
      ? (sanitized.compactionModels as Record<string, string[]>)
      : {},
    modelRoles: isPlainObject(sanitized.modelRoles)
      ? (sanitized.modelRoles as Record<string, string[]>)
      : {},
    compactionEffort: (sanitized.compactionEffort as CompactionEffortSetting | undefined) ?? "inherit",
    modelEfforts: isPlainObject(sanitized.modelEfforts)
      ? (sanitized.modelEfforts as Record<string, ReasoningEffort[]>)
      : {},
    contextWindow: typeof sanitized.contextWindow === "number" ? sanitized.contextWindow : undefined,
    autoCompact: typeof sanitized.autoCompact === "boolean" ? sanitized.autoCompact : true,
    precomputeCompaction:
      typeof sanitized.precomputeCompaction === "boolean" ? sanitized.precomputeCompaction : true,
    compactBuffer: sanitized.compactBuffer as HarnessConfig["compactBuffer"],
    archivedMessageLimit:
      typeof sanitized.archivedMessageLimit === "number" ? sanitized.archivedMessageLimit : 200,
    keepRecentTokens: sanitized.keepRecentTokens as HarnessConfig["keepRecentTokens"],
    summaryMaxTokens: sanitized.summaryMaxTokens as HarnessConfig["summaryMaxTokens"],
    maxTokens: typeof sanitized.maxTokens === "number" ? sanitized.maxTokens : undefined,
    temperature: typeof sanitized.temperature === "number" ? sanitized.temperature : undefined,
    requestTimeoutMs: typeof sanitized.requestTimeoutMs === "number" ? sanitized.requestTimeoutMs : 180_000,
    shellTimeoutMs: typeof sanitized.shellTimeoutMs === "number" ? sanitized.shellTimeoutMs : 120_000,
    webSearchUrl:
      typeof sanitized.webSearchUrl === "string"
        ? sanitized.webSearchUrl
        : "https://html.duckduckgo.com/html/?q={query}",
    dataDir: typeof sanitized.dataDir === "string" ? sanitized.dataDir : path.join(os.homedir(), APP_NAME),
    fullAccess: typeof sanitized.fullAccess === "boolean" ? sanitized.fullAccess : false,
    debug: typeof sanitized.debug === "boolean" ? sanitized.debug : false,
  };
  return { config };
}

async function readJsonBody(request: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error("Request body is too large.");
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (text.length === 0) return {};
  return JSON.parse(text);
}

function sendJson(response: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(body);
}

function isAllowedHost(hostHeader: string | undefined, port: number): boolean {
  if (!hostHeader) return false;
  const normalized = hostHeader.trim().toLowerCase();
  return normalized === `127.0.0.1:${port}` || normalized === `localhost:${port}`;
}

export function openBrowser(url: string): boolean {
  try {
    let child;
    if (process.platform === "win32") {
      child = spawn("cmd.exe", ["/c", "start", "", url], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
    } else if (process.platform === "darwin") {
      child = spawn("open", [url], {
        detached: true,
        stdio: "ignore",
      });
    } else {
      child = spawn("xdg-open", [url], {
        detached: true,
        stdio: "ignore",
      });
    }
    child.on("error", () => {
      // Ignore launcher errors; URL is printed to the terminal.
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function renderHtml(token: string): string {
  const safeToken = JSON.stringify(token);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${APP_TITLE} — Settings</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: #f6f7f9;
    --surface: #ffffff;
    --surface-2: #f0f2f5;
    --border: #d9dee7;
    --text: #161b26;
    --muted: #5c667a;
    --accent: #2563eb;
    --accent-hover: #1d4ed8;
    --accent-soft: rgba(37, 99, 235, 0.1);
    --ok: #15803d;
    --ok-soft: rgba(21, 128, 61, 0.12);
    --warn: #b45309;
    --warn-soft: rgba(180, 83, 9, 0.12);
    --err: #b91c1c;
    --err-soft: rgba(185, 28, 28, 0.12);
    --radius: 10px;
    --shadow: 0 1px 2px rgba(16, 24, 40, 0.05);
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0f1218;
      --surface: #171c26;
      --surface-2: #1f2633;
      --border: #2c3547;
      --text: #eef2f7;
      --muted: #98a4b8;
      --accent: #60a5fa;
      --accent-hover: #3b82f6;
      --accent-soft: rgba(96, 165, 250, 0.14);
      --ok: #4ade80;
      --ok-soft: rgba(74, 222, 128, 0.14);
      --warn: #fbbf24;
      --warn-soft: rgba(251, 191, 36, 0.14);
      --err: #f87171;
      --err-soft: rgba(248, 113, 113, 0.14);
      --shadow: 0 1px 3px rgba(0, 0, 0, 0.3);
    }
  }
  * { box-sizing: border-box; }
  html {
    overflow-y: scroll;
    scrollbar-gutter: stable;
  }
  body {
    margin: 0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
    font-size: 14px;
    line-height: 1.5;
    background: var(--bg);
    color: var(--text);
  }
  .topbar {
    position: sticky;
    top: 0;
    z-index: 20;
    min-height: 58px;
    background: var(--surface);
    border-bottom: 1px solid var(--border);
    padding: 12px 20px;
    display: flex;
    flex-wrap: wrap;
    gap: 12px;
    align-items: center;
    justify-content: space-between;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .brand h1 {
    margin: 0;
    font-size: 16px;
    font-weight: 650;
    letter-spacing: -0.01em;
  }
  .pill {
    font-size: 11px;
    font-weight: 600;
    padding: 2px 8px;
    border-radius: 999px;
    background: var(--surface-2);
    color: var(--muted);
    border: 1px solid var(--border);
  }
  .pill.dirty {
    background: var(--warn-soft);
    color: var(--warn);
    border-color: transparent;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    align-items: center;
  }
  .scope-toggle {
    display: inline-flex;
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 2px;
  }
  .scope-toggle button {
    border: none;
    background: transparent;
    color: var(--muted);
    padding: 5px 10px;
    border-radius: 6px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
  }
  .scope-toggle button.active {
    background: var(--surface);
    color: var(--text);
    box-shadow: var(--shadow);
  }
  button.btn {
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text);
    padding: 7px 13px;
    border-radius: 8px;
    font-size: 13px;
    font-weight: 550;
    cursor: pointer;
    transition: background 0.12s ease, border-color 0.12s ease;
  }
  button.btn:hover:not(:disabled) {
    background: var(--surface-2);
  }
  button.btn.primary {
    background: var(--accent);
    border-color: var(--accent);
    color: #fff;
  }
  button.btn.primary:hover:not(:disabled) {
    background: var(--accent-hover);
    border-color: var(--accent-hover);
  }
  button.btn.ghost {
    border-color: transparent;
    background: transparent;
    color: var(--muted);
  }
  button.btn.ghost:hover:not(:disabled) {
    background: var(--surface-2);
    color: var(--text);
  }
  button.btn:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }
  .layout {
    max-width: 1040px;
    margin: 0 auto;
    padding: 20px;
    display: grid;
    grid-template-columns: 220px minmax(0, 1fr);
    gap: 20px;
    align-items: start;
  }
  @media (max-width: 780px) {
    .layout { grid-template-columns: 1fr; padding: 14px; }
  }
  .sidebar {
    position: sticky;
    top: 72px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  @media (max-width: 780px) {
    .sidebar { position: static; }
  }
  .search-input {
    width: 100%;
    padding: 8px 10px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text);
    font-size: 13px;
    margin-bottom: 4px;
  }
  .nav-btn {
    text-align: left;
    border: 1px solid transparent;
    background: transparent;
    color: var(--muted);
    padding: 9px 12px;
    border-radius: 8px;
    font-size: 13px;
    font-weight: 550;
    cursor: pointer;
    display: flex;
    justify-content: space-between;
    align-items: center;
  }
  .nav-btn:hover { background: var(--surface); color: var(--text); }
  .nav-btn.active {
    background: var(--accent-soft);
    color: var(--accent);
    font-weight: 650;
  }
  .scope-path {
    margin-top: 8px;
    padding: 10px 12px;
    border-radius: 8px;
    background: var(--surface);
    border: 1px solid var(--border);
    font-size: 11.5px;
    color: var(--muted);
    word-break: break-all;
  }
  .scope-path strong {
    display: block;
    color: var(--text);
    margin-bottom: 2px;
  }
  .main {
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  .banner {
    padding: 11px 14px;
    border-radius: var(--radius);
    font-size: 13px;
    display: none;
  }
  .banner.show { display: block; }
  .banner.ok { background: var(--ok-soft); color: var(--ok); }
  .banner.warn { background: var(--warn-soft); color: var(--warn); }
  .banner.err { background: var(--err-soft); color: var(--err); }
  .card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 18px 20px;
    box-shadow: var(--shadow);
  }
  .card-header {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: 12px;
    margin-bottom: 14px;
    padding-bottom: 10px;
    border-bottom: 1px solid var(--border);
  }
  .card-header h2 {
    margin: 0;
    font-size: 15px;
    font-weight: 650;
  }
  .card-header p {
    margin: 2px 0 0;
    font-size: 12.5px;
    color: var(--muted);
  }
  .field-list {
    display: flex;
    flex-direction: column;
    gap: 0;
  }
  .field {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 14px 0;
    border-top: 1px solid var(--border);
  }
  .field:first-child {
    padding-top: 2px;
    border-top: none;
  }
  .field:last-child {
    padding-bottom: 2px;
  }
  .field.hidden { display: none; }
  .field.boolean-field {
    flex-direction: row;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
  }
  .field-head {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .field-top {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
  }
  .field label {
    font-weight: 600;
    font-size: 13.5px;
    color: var(--text);
  }
  .field-badges {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    align-items: center;
  }
  .badge {
    font-size: 11px;
    padding: 1px 7px;
    border-radius: 999px;
    font-weight: 550;
  }
  .badge.override {
    background: var(--warn-soft);
    color: var(--warn);
  }
  .badge.required {
    background: var(--accent-soft);
    color: var(--accent);
  }
  .mini-link {
    border: none;
    background: none;
    color: var(--muted);
    font-size: 12px;
    font-weight: 550;
    cursor: pointer;
    padding: 0 2px;
    text-decoration: none;
  }
  .mini-link:hover {
    color: var(--accent);
    text-decoration: underline;
  }
  .field-help {
    font-size: 12.5px;
    color: var(--muted);
    line-height: 1.45;
  }
  .switch {
    position: relative;
    display: inline-block;
    width: 38px;
    height: 22px;
    flex-shrink: 0;
  }
  .switch input {
    opacity: 0;
    width: 0;
    height: 0;
    position: absolute;
  }
  .switch-slider {
    position: absolute;
    inset: 0;
    border-radius: 999px;
    background: var(--border);
    transition: background 0.15s ease;
    cursor: pointer;
  }
  .switch-slider::before {
    content: "";
    position: absolute;
    width: 16px;
    height: 16px;
    left: 3px;
    top: 3px;
    border-radius: 50%;
    background: #fff;
    transition: transform 0.15s ease;
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.25);
  }
  .switch input:checked + .switch-slider {
    background: var(--accent);
  }
  .switch input:checked + .switch-slider::before {
    transform: translateX(16px);
  }
  .switch input:focus-visible + .switch-slider {
    box-shadow: 0 0 0 3px var(--accent-soft);
  }
  .input-row {
    display: flex;
    gap: 8px;
    align-items: center;
  }
  input[type="text"],
  input[type="search"],
  input[type="password"],
  input[type="number"],
  select,
  textarea {
    width: 100%;
    padding: 8px 10px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--bg);
    color: var(--text);
    font-family: inherit;
    font-size: 13.5px;
  }
  input[type="search"] {
    -webkit-appearance: none;
    appearance: none;
  }
  textarea {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 12.5px;
    min-height: 76px;
    resize: vertical;
  }
  input:focus, select:focus, textarea:focus {
    outline: none;
    border-color: var(--accent);
    box-shadow: 0 0 0 3px var(--accent-soft);
  }
  .toggle-row {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .toggle-row input[type="checkbox"] {
    width: 17px;
    height: 17px;
    accent-color: var(--accent);
    cursor: pointer;
  }
  .test-box {
    margin-top: 10px;
    padding: 12px;
    border-radius: 8px;
    background: var(--surface-2);
    border: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .test-row {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    align-items: center;
    justify-content: space-between;
  }
  .test-status {
    font-size: 12.5px;
    color: var(--muted);
  }
  .test-status.ok { color: var(--ok); }
  .test-status.err { color: var(--err); }
  .setup-note {
    padding: 9px 12px;
    border-radius: 8px;
    background: var(--warn-soft);
    color: var(--warn);
    font-size: 12.5px;
    margin-bottom: 14px;
  }
  .closed-screen {
    max-width: 460px;
    margin: 90px auto;
    text-align: center;
    padding: 28px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    box-shadow: var(--shadow);
  }
  details.sub-panel {
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 10px 12px;
    background: var(--surface-2);
  }
  details.sub-panel > summary {
    cursor: pointer;
    font-weight: 600;
    font-size: 13px;
    color: var(--text);
    user-select: none;
  }
  details.sub-panel[open] > summary {
    margin-bottom: 12px;
  }
  details.card > summary.card-summary {
    list-style: none;
    cursor: pointer;
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: 12px;
    user-select: none;
  }
  details.card > summary.card-summary::-webkit-details-marker { display: none; }
  details.card[open] > summary.card-summary {
    margin-bottom: 14px;
    padding-bottom: 10px;
    border-bottom: 1px solid var(--border);
  }
  details.card > summary.card-summary h2 {
    margin: 0;
    font-size: 15px;
    font-weight: 650;
  }
  details.card > summary.card-summary p {
    margin: 2px 0 0;
    font-size: 12.5px;
    color: var(--muted);
  }
  .chevron {
    font-size: 12px;
    color: var(--muted);
    transition: transform 0.15s ease;
  }
  details.card[open] .chevron {
    transform: rotate(90deg);
  }
  .kv-editor {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .kv-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto minmax(0, 1.3fr) auto;
    gap: 8px;
    align-items: center;
  }
  .kv-row.effort-row {
    grid-template-columns: minmax(140px, 1fr) minmax(0, 1.8fr) auto;
  }
  @media (max-width: 640px) {
    .kv-row, .kv-row.effort-row {
      grid-template-columns: 1fr;
    }
    .kv-arrow { display: none; }
  }
  .kv-arrow {
    color: var(--muted);
    font-size: 13px;
    user-select: none;
  }
  .kv-actions {
    display: flex;
    gap: 10px;
    align-items: center;
    flex-wrap: wrap;
  }
  .kv-empty {
    font-size: 12px;
    color: var(--muted);
  }
  .chip-list {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px;
    border-radius: 999px;
    background: var(--surface-2);
    border: 1px solid var(--border);
    font-size: 12.5px;
    color: var(--text);
  }
  .chip button {
    border: none;
    background: none;
    color: var(--muted);
    cursor: pointer;
    padding: 0;
    font-size: 14px;
    line-height: 1;
  }
  .chip button:hover {
    color: var(--err);
  }
</style>
</head>
<body>
<div id="app">
  <header class="topbar">
    <div class="brand">
      <h1>${APP_TITLE} Settings</h1>
      <span class="pill" id="versionPill">v${VERSION}</span>
      <button type="button" class="btn primary" id="saveBtn" disabled>Save changes</button>
      <span class="pill dirty" id="dirtyPill" style="display:none;">Unsaved changes</span>
    </div>
    <div class="actions">
      <div class="scope-toggle" role="group" aria-label="Save location">
        <button type="button" id="scopePersonal">Personal</button>
        <button type="button" id="scopeProject">Project</button>
      </div>
      <button type="button" class="btn ghost" id="closeBtn">Close helper</button>
    </div>
  </header>

  <div class="layout">
    <aside class="sidebar">
      <input type="search" id="searchInput" class="search-input" placeholder="Filter settings..." aria-label="Filter settings" />
      <button type="button" class="nav-btn active" data-tab="simple">Simple Setup</button>
      <button type="button" class="nav-btn" data-tab="advanced">Advanced Setup</button>
      <button type="button" class="nav-btn" data-tab="provider">Provider Settings</button>
      <button type="button" class="nav-btn" data-tab="protocol">Protocol Settings</button>
      <button type="button" class="nav-btn" data-tab="harness">Harness Settings</button>
      <button type="button" class="nav-btn" data-tab="models">Model Settings</button>
      <div class="scope-path" id="scopePathBox"></div>
    </aside>

    <main class="main">
      <div id="runningBanner" class="banner err" role="alert"></div>
      <div id="statusBanner" class="banner" role="status" aria-live="polite"></div>
      <div id="issuesBanner" class="banner warn"></div>
      <div id="sectionsContainer"></div>
    </main>
  </div>
</div>

<script>
(() => {
  const TOKEN = ${safeToken};

  const ADVANCED_AUTH_FIELDS = [
    {
      key: "apiKeyHeader",
      label: "API Key Header Name",
      type: "combo",
      defaultLabel: "Default (Authorization)",
      options: [
        ["Authorization", "Authorization"],
        ["x-api-key", "x-api-key"],
        ["api-key", "api-key"],
      ],
      placeholder: "Custom header name",
      help: "HTTP header used to send your API key.",
    },
    {
      key: "apiKeyPrefix",
      label: "API Key Prefix",
      type: "combo",
      rawEmpty: true,
      defaultLabel: "Automatic (Bearer for Authorization, empty otherwise)",
      options: [
        ["Bearer ", "Bearer "],
        ["", "None (empty prefix)"],
      ],
      placeholder: "Custom prefix",
      help: "Text placed before your API key in the auth header.",
    },
    { key: "apiKeyQueryParam", label: "API Key Query Parameter", type: "text", placeholder: "Unset", help: "Optional URL query parameter name if your provider expects the key in the URL." },
    { key: "extraHeaders", label: "Extra Request Headers", type: "kv-map", keyPlaceholder: "Header name (e.g. X-Custom-Header)", valPlaceholder: "Header value (supports {sessionId}, {model})", addLabel: "Add header", help: "Additional HTTP headers merged into every request." },
  ];

  const MODEL_GLOBAL_FALLBACK_FIELDS = [
    { key: "contextWindow", label: "Global Context Window Override (tokens)", type: "number", placeholder: "Use per-model or provider value", help: "Only set this if you want to override the context window for every model." },
    { key: "maxTokens", label: "Global Max Output Tokens", type: "number", placeholder: "Use per-model or provider default", help: "Optional cap on output tokens applied to every model." },
    {
      key: "temperature",
      label: "Global Temperature",
      type: "combo",
      valueType: "number",
      defaultLabel: "Provider default",
      options: [
        ["0", "0 (most deterministic)"],
        ["0.2", "0.2 (focused)"],
        ["0.5", "0.5 (balanced)"],
        ["0.7", "0.7 (creative)"],
        ["1", "1.0 (very creative)"],
      ],
      placeholder: "0 to 2 (e.g. 0.3)",
      help: "Sampling temperature applied across models that support it.",
    },
  ];

  const PROVIDER_SECTIONS = [
    {
      id: "provider-auth",
      title: "Authentication, Headers & Routing",
      description: "Custom API key headers, prefixes, session headers, service tier, routing, and extra request fields.",
      defaultOpen: true,
      fields: [
        ...ADVANCED_AUTH_FIELDS,
        {
          key: "sessionIdHeaders",
          label: "Session Affinity Headers",
          type: "tag-list",
          placeholder: "Header name (e.g. x-session-id)",
          addLabel: "Add header",
          defaultItems: ["CommandCode-Session-Id", "x-session-id", "x-opencode-session"],
          emptyLabel: "Disabled (no session headers will be sent).",
          presets: ["CommandCode-Session-Id", "x-session-id", "x-opencode-session"],
          help: "Headers that receive the current session identifier.",
        },
        {
          key: "serviceTier",
          label: "Service Tier",
          type: "combo",
          defaultLabel: "Unset (provider default)",
          options: [
            ["auto", "auto"],
            ["default", "default"],
            ["flex", "flex"],
            ["priority", "priority"],
          ],
          placeholder: "Custom tier",
          help: "Optional provider service tier.",
        },
        { key: "providerRouting", label: "Provider Routing", type: "json-kv", keyPlaceholder: "Option (e.g. order, allow_fallbacks)", valPlaceholder: 'Value (e.g. ["anthropic"] or false)', addLabel: "Add routing option", help: "Optional provider routing options (useful on gateways like OpenRouter)." },
        { key: "extraBody", label: "Extra Request Body", type: "json-kv", keyPlaceholder: "Field name", valPlaceholder: "Value (text, number, true/false, or JSON)", addLabel: "Add field", help: "Extra fields merged into every model request." },
      ],
    },
  ];

  const PROTOCOL_SECTIONS = [
    {
      id: "protocol-streaming",
      title: "Protocol & Streaming",
      description: "Streaming usage stats, Responses API storage, turn chaining, and reasoning replay.",
      defaultOpen: true,
      fields: [
        { key: "includeStreamUsage", label: "Request Streaming Usage Stats", type: "boolean", defaultVal: true, help: "Ask the provider to include token counts during streamed replies." },
        { key: "responseStore", label: "Responses API Server Storage", type: "tribool", help: "Controls whether the provider stores Responses API turns on its side." },
        { key: "responsesPreviousResponseId", label: "Chain Previous Response IDs", type: "tribool", help: "Automatic on Responses API unless server storage is disabled; falls back to full history if unsupported." },
        { key: "replayReasoningItems", label: "Replay Reasoning Items", type: "boolean", defaultVal: true, help: "Include prior reasoning items when replaying full history on Responses API." },
      ],
    },
  ];

  const SECTIONS = [
    {
      id: "compaction",
      title: "Compaction & Context",
      description: "Control how long conversations are summarized and which models handle summaries.",
      defaultOpen: true,
      fields: [
        { key: "autoCompact", label: "Automatic Compaction", type: "boolean", defaultVal: true, help: "Automatically summarize older conversation turns as you approach the context limit." },
        { key: "precomputeCompaction", label: "Precompute Summaries in Background", type: "boolean", defaultVal: true, help: "Quietly prepare a summary just before hitting the limit so compaction feels instant." },
        {
          key: "compactBuffer",
          label: "Compaction Reserve Buffer",
          type: "combo",
          defaultLabel: "Default (15%, at least 16,384 tokens)",
          options: [
            ["10%", "10% of context window"],
            ["15%", "15% of context window"],
            ["20%", "20% of context window"],
            ["25%", "25% of context window"],
            ["16384", "16,384 tokens"],
            ["32768", "32,768 tokens"],
          ],
          placeholder: "e.g. 15% or 24000",
          help: "Free room kept below the window before compacting. Pick a preset or enter a custom token count or percentage.",
        },
        {
          key: "keepRecentTokens",
          label: "Keep Recent History (%)",
          type: "combo",
          defaultLabel: "Default (6.25% of context window)",
          options: [
            ["5%", "5% of context window"],
            ["6.25%", "6.25% of context window (default)"],
            ["10%", "10% of context window"],
            ["15%", "15% of context window"],
            ["20%", "20% of context window"],
            ["25%", "25% of context window"],
          ],
          placeholder: "e.g. 10% (or a token count)",
          help: "Percentage of the context window kept word-for-word beside the summary.",
        },
        {
          key: "summaryMaxTokens",
          label: "Maximum Summary Size (%)",
          type: "combo",
          defaultLabel: "Default (up to half of kept recent history)",
          options: [
            ["1%", "1% of context window"],
            ["2%", "2% of context window"],
            ["3%", "3% of context window"],
            ["5%", "5% of context window"],
            ["10%", "10% of context window"],
          ],
          placeholder: "e.g. 3% (or a token count)",
          help: "Upper limit on summary length as a percentage of the context window (capped at half of kept recent history).",
        },
        {
          key: "archivedMessageLimit",
          label: "Archived Message Limit",
          type: "combo",
          valueType: "number",
          defaultLabel: "Default (200 messages)",
          options: [
            ["100", "100 messages"],
            ["200", "200 messages"],
            ["500", "500 messages"],
            ["1000", "1,000 messages"],
          ],
          placeholder: "1 to 100000",
          help: "Maximum number of older compacted messages kept on disk per session.",
        },
        { key: "compactionEffort", label: "Compaction Reasoning Effort", type: "select", defaultVal: "inherit", options: [["inherit", "Inherit from session (default)"], ["off", "Off"], ["low", "Low"], ["medium", "Medium"], ["high", "High"], ["xhigh", "Extra High"], ["max", "Max"]], help: "Reasoning effort used when summarizing older turns." },
        { key: "compactionModel", label: "Compaction Model Candidates", type: "model-list", placeholder: "model-a, model-b, @compaction", help: "Optional comma-separated models or @roles to use for summarization instead of the active model." },
        { key: "compactionModels", label: "Per-Model Compaction Routing", type: "map-list", keyPlaceholder: "Active model (e.g. gpt-5)", valPlaceholder: "Compaction model(s), comma-separated (e.g. gpt-5-mini, @default)", addLabel: "Add routing rule", help: "Choose which compaction model(s) to use when a specific model is active." },
        { key: "modelRoles", label: "Named Model Roles", type: "map-list", keyPlaceholder: "Role name (e.g. compaction, default)", valPlaceholder: "Model(s), comma-separated", addLabel: "Add role", help: "Create reusable @role shortcuts (like @compaction) for routing." },
      ],
    },
    {
      id: "retries-timeout",
      title: "Retries & Request Timeout",
      description: "Retry attempts, backoff delay, and how long to wait for model responses.",
      defaultOpen: true,
      fields: [
        {
          key: "requestRetries",
          label: "Request Retries",
          type: "select",
          valueType: "number",
          defaultVal: "",
          options: [
            ["", "Default (3 retries)"],
            ["0", "0 (no retries)"],
            ["1", "1 retry"],
            ["2", "2 retries"],
            ["3", "3 retries"],
            ["4", "4 retries"],
            ["5", "5 retries"],
            ["6", "6 retries"],
            ["7", "7 retries"],
            ["8", "8 retries"],
            ["9", "9 retries"],
            ["10", "10 retries"],
          ],
          help: "How many times to retry temporary network or server errors.",
        },
        {
          key: "requestRetryDelayMs",
          label: "Retry Base Delay",
          type: "combo",
          valueType: "number",
          defaultLabel: "Default (500 ms)",
          options: [
            ["250", "250 ms"],
            ["500", "500 ms"],
            ["1000", "1 second (1,000 ms)"],
            ["2000", "2 seconds (2,000 ms)"],
          ],
          placeholder: "Milliseconds",
          help: "Starting wait time before retrying a failed request.",
        },
        {
          key: "requestTimeoutMs",
          label: "Model Request Timeout",
          type: "combo",
          valueType: "number",
          defaultLabel: "Default (3 minutes / 180,000 ms)",
          options: [
            ["30000", "30 seconds (30,000 ms)"],
            ["60000", "1 minute (60,000 ms)"],
            ["120000", "2 minutes (120,000 ms)"],
            ["180000", "3 minutes (180,000 ms)"],
            ["300000", "5 minutes (300,000 ms)"],
            ["600000", "10 minutes (600,000 ms)"],
          ],
          placeholder: "Milliseconds (at least 1000)",
          help: "How long to wait for a single model response before timing out.",
        },
      ],
    },
    {
      id: "tools",
      title: "Tools & Timeouts",
      description: "Local shell timeout and web search settings.",
      defaultOpen: true,
      fields: [
        {
          key: "shellTimeoutMs",
          label: "Shell Command Timeout",
          type: "combo",
          valueType: "number",
          defaultLabel: "Default (2 minutes / 120,000 ms)",
          options: [
            ["30000", "30 seconds (30,000 ms)"],
            ["60000", "1 minute (60,000 ms)"],
            ["120000", "2 minutes (120,000 ms)"],
            ["300000", "5 minutes (300,000 ms)"],
            ["600000", "10 minutes (600,000 ms)"],
          ],
          placeholder: "Milliseconds (at least 1000)",
          help: "Default time limit for running terminal commands.",
        },
        {
          key: "webSearchUrl",
          label: "Web Search URL Template",
          type: "combo",
          defaultLabel: "Default (DuckDuckGo HTML)",
          options: [
            ["https://html.duckduckgo.com/html/?q={query}", "DuckDuckGo HTML"],
            ["https://lite.duckduckgo.com/lite/?q={query}", "DuckDuckGo Lite"],
          ],
          placeholder: "https://example.com/search?q={query}",
          help: "Search address used by the web search tool. {query} is replaced with the search text.",
        },
      ],
    },
    {
      id: "system",
      title: "System & Extensions",
      description: "Where sessions are saved, trusted extension folders, and diagnostic logging.",
      defaultOpen: false,
      fields: [
        { key: "dataDir", label: "Session Data Folder", type: "text", placeholder: "Default home folder", help: "Folder where saved conversations and transcripts are stored." },
        { key: "trustedExtensionDirs", label: "Trusted Extension Folders", type: "tag-list", placeholder: "Folder path (e.g. C:\\Users\\...\\repo)", addLabel: "Add folder", help: "Workspace folders whose plugins and hooks load automatically without asking." },
        { key: "fullAccess", label: "Full Access", type: "boolean", defaultVal: false, help: "Auto-approve edits, shell, and plugin tools and allow file tools outside workspace roots. Untrusted workspace plugins and hooks still require approval." },
        { key: "debug", label: "Debug Logging", type: "boolean", defaultVal: false, help: "Print detailed diagnostic notes while running." },
      ],
    },
  ];

  let serverState = null;
  let activeScope = "personal";
  let activeTab = "simple";
  let searchQuery = "";
  let draft = {};
  let dirty = false;
  let fetchedModels = [];
  let lastTestStatus = null;
  let providerCatalog = null;
  let providerFilter = "";
  let selectedProviderId = "";
  let loadingCatalog = false;
  let advUseModelsDev = true;
  let advModelsDevFilter = "";
  let advModelsDevOverrideId = "";
  let selectedModelSettingsId = "";
  let runningAgents = [];
  const rawJsonFields = new Set();

  const scopePersonalBtn = document.getElementById("scopePersonal");
  const scopeProjectBtn = document.getElementById("scopeProject");
  const saveBtn = document.getElementById("saveBtn");
  const closeBtn = document.getElementById("closeBtn");
  const dirtyPill = document.getElementById("dirtyPill");
  const runningBanner = document.getElementById("runningBanner");
  const statusBanner = document.getElementById("statusBanner");
  const issuesBanner = document.getElementById("issuesBanner");
  const scopePathBox = document.getElementById("scopePathBox");
  const sectionsContainer = document.getElementById("sectionsContainer");
  const searchInput = document.getElementById("searchInput");

  async function api(endpoint, options = {}) {
    const res = await fetch(endpoint, {
      ...options,
      headers: {
        "Content-Type": "application/json",
        "X-Pocket-Harness-Token": TOKEN,
        ...(options.headers || {}),
      },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || ("Request failed (" + res.status + ")"));
    }
    return data;
  }

  function showBanner(kind, message) {
    statusBanner.className = "banner show " + kind;
    statusBanner.textContent = message;
  }

  function clearBanner() {
    statusBanner.className = "banner";
    statusBanner.textContent = "";
  }

  function hasRunningAgents() {
    return Array.isArray(runningAgents) && runningAgents.length > 0;
  }

  function updateRunningAgentsUi() {
    const locked = hasRunningAgents();
    if (locked) {
      const modes = [...new Set(runningAgents.map((a) => (a.mode === "acp" ? "ACP" : a.mode)))].join(", ");
      const countLabel =
        runningAgents.length === 1 ? "1 agent is currently running" : runningAgents.length + " agents are currently running";
      runningBanner.className = "banner show err";
      runningBanner.innerHTML =
        '<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">' +
          '<span><strong>Settings locked:</strong> ' +
            escapeHtml(countLabel + " (" + modes + "). Stop running agents before saving changes.") +
          '</span>' +
          '<button type="button" class="btn" id="recheckAgentsBtn">Recheck</button>' +
        '</div>';
      const recheck = document.getElementById("recheckAgentsBtn");
      if (recheck) recheck.addEventListener("click", refreshRunningAgents);
    } else {
      runningBanner.className = "banner";
      runningBanner.textContent = "";
    }
    saveBtn.disabled = locked || !dirty;
    const onlyBtn = document.getElementById("saveOnlyModelBtn");
    const allBtn = document.getElementById("saveAllModelsBtn");
    if (onlyBtn) onlyBtn.disabled = locked;
    if (allBtn) allBtn.disabled = locked;
    document.querySelectorAll('[data-clear-override="1"]').forEach((btn) => {
      btn.disabled = locked;
    });
  }

  async function refreshRunningAgents() {
    try {
      const res = await api("/api/running-agents");
      runningAgents = res.runningAgents || [];
      updateRunningAgentsUi();
    } catch {
      // Ignore transient poll errors.
    }
  }

  function setDirty(value) {
    dirty = value;
    dirtyPill.style.display = dirty ? "inline-block" : "none";
    saveBtn.disabled = hasRunningAgents() || !dirty;
  }

  function getScopeValues() {
    if (!serverState) return {};
    return serverState.scopes[activeScope].values || {};
  }

  function loadDraftFromScope() {
    draft = structuredClone(getScopeValues());
    setDirty(false);
  }

  function updateScopeChrome() {
    scopePersonalBtn.classList.toggle("active", activeScope === "personal");
    scopeProjectBtn.classList.toggle("active", activeScope === "project");
    if (!serverState) return;
    const info = serverState.scopes[activeScope];
    scopePathBox.innerHTML =
      "<strong>" + (activeScope === "personal" ? "Personal settings" : "Project settings") + "</strong>" +
      escapeHtml(info.path) +
      (info.exists ? "" : " (will be created on save)");

    const notes = [...(serverState.issues || []), ...(serverState.warnings || [])];
    if (notes.length > 0) {
      issuesBanner.className = "banner show " + (serverState.issues.length > 0 ? "warn" : "warn");
      issuesBanner.innerHTML = "<strong>Current status:</strong> " + notes.map(escapeHtml).join(" &bull; ");
    } else {
      issuesBanner.className = "banner";
      issuesBanner.textContent = "";
    }
  }

  function escapeHtml(text) {
    return String(text)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function formatForInput(field, value) {
    if (value === undefined || value === null) return "";
    if (field.type === "json") {
      return typeof value === "string" ? value : JSON.stringify(value, null, 2);
    }
    if (field.type === "list") {
      return Array.isArray(value) ? value.join(", ") : String(value);
    }
    if (field.type === "multiline-list") {
      return Array.isArray(value) ? value.join("\\n") : String(value);
    }
    return String(value);
  }

  function isOverriddenForCurrentScope(key) {
    if (!serverState || !serverState.sources || !serverState.sources[key]) return null;
    const src = serverState.sources[key];
    if (src.source === "env" || src.source === "project-dotenv" || src.source === "personal-dotenv") {
      return src;
    }
    if (activeScope === "personal" && src.source === "project-json") {
      return src;
    }
    return null;
  }

  function normalizeBaseUrl(url) {
    return String(url || "").trim().replace(/\\/+$/, "").toLowerCase();
  }

  function detectProviderFromDraft() {
    if (!providerCatalog || !providerCatalog.providers) return;
    const currentUrl = normalizeBaseUrl(
      draft.baseUrl !== undefined ? draft.baseUrl : getInheritedFallback("baseUrl"),
    );
    if (!currentUrl) return;
    const match = providerCatalog.providers.find(
      (p) => normalizeBaseUrl(p.baseUrl) === currentUrl,
    );
    if (match) selectedProviderId = match.id;
  }

  async function loadProviderCatalog(refresh = false) {
    loadingCatalog = true;
    if (activeTab === "simple") renderSections();
    try {
      providerCatalog = await api("/api/providers" + (refresh ? "?refresh=1" : ""));
      detectProviderFromDraft();
    } catch (err) {
      providerCatalog = {
        source: "fallback",
        error: err.message,
        providers: [],
      };
    } finally {
      loadingCatalog = false;
      if (activeTab === "simple" || activeTab === "advanced") renderSections();
    }
  }

  function formatModelDetails(modelObj) {
    if (!modelObj) return "";
    const parts = [];
    if (modelObj.contextLength) {
      parts.push("Context: " + modelObj.contextLength.toLocaleString() + " tokens");
    }
    if (modelObj.maxOutputTokens) {
      parts.push("Max output: " + modelObj.maxOutputTokens.toLocaleString() + " tokens");
    }
    if (Array.isArray(modelObj.supportedEfforts) && modelObj.supportedEfforts.length > 0) {
      parts.push("Efforts: " + modelObj.supportedEfforts.join(", "));
    } else if (typeof modelObj.reasoning === "boolean") {
      parts.push("Reasoning: " + (modelObj.reasoning ? "Supported" : "No"));
    }
    if (typeof modelObj.supportsImages === "boolean") {
      parts.push("Images: " + (modelObj.supportsImages ? "Yes" : "No"));
    }
    if (typeof modelObj.toolCall === "boolean") {
      parts.push("Tools: " + (modelObj.toolCall ? "Yes" : "No"));
    }
    if (modelObj.enrichedFromModelsDev) {
      parts.push("Details via models.dev");
    }
    return parts.join(" • ");
  }

  function findModelDetails(modelId, candidateModels) {
    if (!modelId) return null;
    const match = (candidateModels || []).find((m) => m.id === modelId);
    if (match) return match;
    if (providerCatalog && providerCatalog.providers) {
      const lower = String(modelId).toLowerCase();
      for (const p of providerCatalog.providers) {
        for (const m of p.models || []) {
          if (m.id.toLowerCase() === lower) return { ...m, enrichedFromModelsDev: true };
        }
      }
    }
    return null;
  }

  function renderSimpleSetup() {
    const card = document.createElement("section");
    card.className = "card";

    const header = document.createElement("div");
    header.className = "card-header";
    const titleWrap = document.createElement("div");
    titleWrap.innerHTML =
      "<h2>Simple Setup</h2>" +
      "<p>Pick a provider from the live models.dev catalog, enter your key, choose a model, and save.</p>";
    const refreshBtn = document.createElement("button");
    refreshBtn.type = "button";
    refreshBtn.className = "btn";
    refreshBtn.textContent = loadingCatalog ? "Loading..." : "Refresh catalog";
    refreshBtn.disabled = loadingCatalog;
    refreshBtn.addEventListener("click", () => loadProviderCatalog(true));
    header.appendChild(titleWrap);
    header.appendChild(refreshBtn);
    card.appendChild(header);

    const setupNote = document.createElement("div");
    setupNote.className = "setup-note";
    setupNote.textContent =
      "Note: Saving from Simple Setup replaces your current provider and model settings in " +
      (activeScope === "personal" ? "Personal" : "Project") +
      " settings (Harness and Protocol settings are kept).";
    card.appendChild(setupNote);

    const providers = (providerCatalog && providerCatalog.providers) || [];
    const selectedProvider = providers.find((p) => p.id === selectedProviderId) || null;

    if (providerCatalog) {
      const infoLine = document.createElement("div");
      infoLine.className = "field-help";
      infoLine.style.marginBottom = "14px";
      if (providerCatalog.source === "models.dev") {
        infoLine.textContent = "Loaded " + providers.length + " OpenAI-compatible providers from models.dev.";
      } else if (providerCatalog.error) {
        infoLine.textContent = providerCatalog.error;
      }
      card.appendChild(infoLine);
    }

    const list = document.createElement("div");
    list.className = "field-list";

    // 1. Provider picker
    const provField = document.createElement("div");
    provField.className = "field";
    const provTop = document.createElement("div");
    provTop.className = "field-top";
    const provLabel = document.createElement("label");
    provLabel.setAttribute("for", "simple-provider-select");
    provLabel.textContent = "1. Provider";
    provTop.appendChild(provLabel);
    provField.appendChild(provTop);

    const provFilterInput = document.createElement("input");
    provFilterInput.type = "search";
    provFilterInput.placeholder = "Filter providers (e.g. OpenAI, OpenRouter, DeepSeek, Groq, Ollama)...";
    provFilterInput.value = providerFilter;
    provFilterInput.style.marginBottom = "4px";
    provFilterInput.addEventListener("input", () => {
      providerFilter = provFilterInput.value;
      const sel = document.getElementById("simple-provider-select");
      if (sel) populateProviderOptions(sel, providers);
    });
    provField.appendChild(provFilterInput);

    const provSelect = document.createElement("select");
    provSelect.id = "simple-provider-select";
    populateProviderOptions(provSelect, providers);
    provSelect.addEventListener("change", () => {
      selectedProviderId = provSelect.value;
      const chosen = providers.find((p) => p.id === selectedProviderId);
      if (chosen) {
        draft.baseUrl = chosen.baseUrl;
        draft.apiStyle = chosen.apiStyle || "chat";
        fetchedModels = [];
        lastTestStatus = null;
        if (chosen.models && chosen.models.length > 0) {
          const hasCurrent = chosen.models.some((m) => m.id === draft.model);
          if (!hasCurrent) draft.model = chosen.models[0].id;
        }
        setDirty(true);
      }
      renderSections();
    });
    provField.appendChild(provSelect);

    const provHelp = document.createElement("div");
    provHelp.className = "field-help";
    if (selectedProvider) {
      provHelp.innerHTML =
        "Address: " + escapeHtml(selectedProvider.baseUrl) +
        (selectedProvider.doc
          ? ' &bull; <a href="' + escapeHtml(selectedProvider.doc) + '" target="_blank" rel="noopener noreferrer" style="color:var(--accent)">Provider docs</a>'
          : "");
    } else if (loadingCatalog) {
      provHelp.textContent = "Loading provider list from models.dev...";
    } else {
      provHelp.textContent = "Choose a provider to automatically fill in its address and available models.";
    }
    provField.appendChild(provHelp);
    list.appendChild(provField);

    // 2. API Key
    const keyField = document.createElement("div");
    keyField.className = "field";
    const keyLabel = document.createElement("label");
    keyLabel.setAttribute("for", "simple-api-key");
    keyLabel.textContent = "2. API Key";
    keyField.appendChild(keyLabel);

    const keyRow = document.createElement("div");
    keyRow.className = "input-row";
    const keyInput = document.createElement("input");
    keyInput.type = "password";
    keyInput.id = "simple-api-key";
    keyInput.autocomplete = "off";
    const inheritedKey = getInheritedFallback("apiKey");
    keyInput.placeholder =
      selectedProvider && selectedProvider.local
        ? "Optional for local providers"
        : inheritedKey
          ? "(set in another layer)"
          : selectedProvider && selectedProvider.envHint
            ? "Paste your " + selectedProvider.envHint
            : "sk-...";
    keyInput.value = draft.apiKey !== undefined ? String(draft.apiKey) : "";
    keyInput.addEventListener("input", () => {
      if (keyInput.value === "") delete draft.apiKey;
      else draft.apiKey = keyInput.value;
      setDirty(true);
    });
    const showKeyBtn = document.createElement("button");
    showKeyBtn.type = "button";
    showKeyBtn.className = "btn";
    showKeyBtn.textContent = "Show";
    showKeyBtn.addEventListener("click", () => {
      const showing = keyInput.type === "text";
      keyInput.type = showing ? "password" : "text";
      showKeyBtn.textContent = showing ? "Show" : "Hide";
    });
    keyRow.appendChild(keyInput);
    keyRow.appendChild(showKeyBtn);
    keyField.appendChild(keyRow);

    const keyHelp = document.createElement("div");
    keyHelp.className = "field-help";
    keyHelp.textContent =
      selectedProvider && selectedProvider.local
        ? "Local servers like Ollama and LM Studio usually do not require an API key."
        : "Saved locally to your chosen settings file.";
    keyField.appendChild(keyHelp);
    list.appendChild(keyField);

    // 3. Model picker
    const modelField = document.createElement("div");
    modelField.className = "field";
    const modelTop = document.createElement("div");
    modelTop.className = "field-top";
    const modelLabel = document.createElement("label");
    modelLabel.setAttribute("for", "simple-model-select");
    modelLabel.textContent = "3. Model";
    const getModelsBtn = document.createElement("button");
    getModelsBtn.type = "button";
    getModelsBtn.className = "btn";
    getModelsBtn.dataset.getModels = "1";
    getModelsBtn.textContent = "Get models";
    getModelsBtn.addEventListener("click", runGetModels);
    modelTop.appendChild(modelLabel);
    modelTop.appendChild(getModelsBtn);
    modelField.appendChild(modelTop);

    const candidateModels =
      fetchedModels.length > 0
        ? fetchedModels
        : selectedProvider && selectedProvider.models
          ? selectedProvider.models
          : [];

    const modelStack = document.createElement("div");
    modelStack.style.display = "flex";
    modelStack.style.flexDirection = "column";
    modelStack.style.gap = "6px";

    const currentModelVal =
      draft.model !== undefined
        ? String(draft.model)
        : getInheritedFallback("model")
          ? String(getInheritedFallback("model"))
          : "";

    const modelDetailsEl = document.createElement("div");
    modelDetailsEl.className = "field-help";
    modelDetailsEl.style.color = "var(--text)";
    const updateSimpleModelDetails = (id) => {
      const info = formatModelDetails(findModelDetails(id, candidateModels));
      modelDetailsEl.textContent = info;
      modelDetailsEl.style.display = info ? "block" : "none";
    };

    const modelCustomInput = document.createElement("input");
    modelCustomInput.type = "text";
    modelCustomInput.placeholder = "Enter a model ID";
    modelCustomInput.value = draft.model !== undefined ? String(draft.model) : "";
    modelCustomInput.addEventListener("input", () => {
      if (modelCustomInput.value.trim() === "") delete draft.model;
      else draft.model = modelCustomInput.value;
      updateSimpleModelDetails(modelCustomInput.value.trim());
      setDirty(true);
    });

    if (candidateModels.length > 0) {
      const CUSTOM = "__custom__";
      const modelSelect = document.createElement("select");
      modelSelect.id = "simple-model-select";
      const blankOpt = document.createElement("option");
      blankOpt.value = "";
      blankOpt.textContent = "Select a model...";
      modelSelect.appendChild(blankOpt);

      const knownIds = new Set();
      for (const m of candidateModels) {
        knownIds.add(m.id);
        const opt = document.createElement("option");
        opt.value = m.id;
        const labelBase = m.name && m.name !== m.id ? m.name + " (" + m.id + ")" : m.id;
        opt.textContent = m.contextLength
          ? labelBase + " — " + m.contextLength.toLocaleString() + " ctx"
          : labelBase;
        modelSelect.appendChild(opt);
      }
      const customOpt = document.createElement("option");
      customOpt.value = CUSTOM;
      customOpt.textContent = "Custom model ID...";
      modelSelect.appendChild(customOpt);

      if (currentModelVal && knownIds.has(currentModelVal)) {
        modelSelect.value = currentModelVal;
        modelCustomInput.style.display = "none";
      } else if (currentModelVal) {
        modelSelect.value = CUSTOM;
        modelCustomInput.style.display = "block";
      } else {
        modelSelect.value = "";
        modelCustomInput.style.display = "none";
      }

      modelSelect.addEventListener("change", () => {
        if (modelSelect.value === "") {
          delete draft.model;
          modelCustomInput.value = "";
          modelCustomInput.style.display = "none";
          updateSimpleModelDetails("");
          setDirty(true);
        } else if (modelSelect.value === CUSTOM) {
          modelCustomInput.style.display = "block";
          modelCustomInput.focus();
          updateSimpleModelDetails(modelCustomInput.value.trim());
        } else {
          draft.model = modelSelect.value;
          modelCustomInput.value = modelSelect.value;
          modelCustomInput.style.display = "none";
          updateSimpleModelDetails(modelSelect.value);
          setDirty(true);
        }
      });
      modelStack.appendChild(modelSelect);
    } else {
      modelCustomInput.id = "simple-model-select";
    }
    modelStack.appendChild(modelCustomInput);
    modelField.appendChild(modelStack);

    updateSimpleModelDetails(currentModelVal);
    modelField.appendChild(modelDetailsEl);

    const modelHelp = document.createElement("div");
    modelHelp.className = "field-help";
    modelHelp.textContent =
      fetchedModels.length > 0
        ? "Showing live models from your provider with details filled in from models.dev."
        : candidateModels.length > 0
          ? "Showing models from models.dev for this provider. Click Get models to fetch live models from your provider."
          : "Type a model ID or click Get models to load available models from your provider.";
    modelField.appendChild(modelHelp);
    list.appendChild(modelField);

    // 4. Reasoning effort
    const effField = document.createElement("div");
    effField.className = "field";
    const effLabel = document.createElement("label");
    effLabel.setAttribute("for", "simple-effort-select");
    effLabel.textContent = "4. Reasoning Effort (optional)";
    effField.appendChild(effLabel);

    const effSelect = document.createElement("select");
    effSelect.id = "simple-effort-select";
    for (const [val, text] of [
      ["", "Provider default"],
      ["off", "Off"],
      ["low", "Low"],
      ["medium", "Medium"],
      ["high", "High"],
      ["xhigh", "Extra High"],
      ["max", "Max"],
    ]) {
      const opt = document.createElement("option");
      opt.value = val;
      opt.textContent = text;
      effSelect.appendChild(opt);
    }
    const effFallback = getInheritedFallback("reasoningEffort");
    effSelect.value =
      draft.reasoningEffort !== undefined
        ? String(draft.reasoningEffort)
        : effFallback !== undefined
          ? String(effFallback)
          : "";
    effSelect.addEventListener("change", () => {
      if (effSelect.value === "") delete draft.reasoningEffort;
      else draft.reasoningEffort = effSelect.value;
      setDirty(true);
    });
    effField.appendChild(effSelect);
    list.appendChild(effField);

    card.appendChild(list);

    // Test + Save bar
    const testBox = document.createElement("div");
    testBox.className = "test-box";
    const statusClass = lastTestStatus ? "test-status " + lastTestStatus.kind : "test-status";
    const statusText = lastTestStatus
      ? lastTestStatus.text
      : "Click Test to verify the selected model responds, then save with only this model or all provider models.";
    testBox.innerHTML =
      '<div class="test-row">' +
        '<span class="' + statusClass + '" id="testStatus">' + escapeHtml(statusText) + '</span>' +
        '<div style="display:flex;gap:8px;flex-wrap:wrap;">' +
          '<button type="button" class="btn" id="testModelBtn">Test</button>' +
          '<button type="button" class="btn primary" id="saveOnlyModelBtn">Save (only selected model)</button>' +
          '<button type="button" class="btn primary" id="saveAllModelsBtn">Save (all models)</button>' +
        '</div>' +
      '</div>';
    card.appendChild(testBox);
    testBox.querySelector("#testModelBtn").addEventListener("click", runModelTest);
    testBox.querySelector("#saveOnlyModelBtn").addEventListener("click", () => saveConfigWithMode("selected"));
    testBox.querySelector("#saveAllModelsBtn").addEventListener("click", () => saveConfigWithMode("all"));

    return card;
  }

  function populateProviderOptions(select, providers) {
    const q = providerFilter.trim().toLowerCase();
    select.innerHTML = "";
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = providers.length > 0 ? "Choose a provider..." : "Loading providers...";
    select.appendChild(placeholder);

    const filtered = providers.filter((p) => {
      if (!q) return true;
      return (p.name + " " + p.id + " " + p.baseUrl).toLowerCase().includes(q);
    });

    const popular = filtered.filter((p) => p.popular);
    const others = filtered.filter((p) => !p.popular);

    const addGroup = (label, items) => {
      if (items.length === 0) return;
      const group = document.createElement("optgroup");
      group.label = label;
      for (const p of items) {
        const opt = document.createElement("option");
        opt.value = p.id;
        opt.textContent = p.models && p.models.length > 0
          ? p.name + " (" + p.models.length + " models)"
          : p.name;
        group.appendChild(opt);
      }
      select.appendChild(group);
    };

    addGroup("Popular", popular);
    addGroup("All Compatible Providers", others);
    select.value = filtered.some((p) => p.id === selectedProviderId) ? selectedProviderId : "";
  }

  function findAllModelsDevEntries() {
    if (!providerCatalog || !providerCatalog.providers) return [];
    const seen = new Set();
    const out = [];
    for (const p of providerCatalog.providers) {
      for (const m of p.models || []) {
        const key = p.id + "::" + m.id;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ key, providerName: p.name, model: m });
      }
    }
    return out;
  }

  function findModelsDevByOverrideKey(overrideKey) {
    if (!overrideKey || !providerCatalog || !providerCatalog.providers) return null;
    const sep = overrideKey.indexOf("::");
    if (sep < 0) return null;
    const pId = overrideKey.slice(0, sep);
    const mId = overrideKey.slice(sep + 2);
    const p = providerCatalog.providers.find((x) => x.id === pId);
    if (!p || !p.models) return null;
    const m = p.models.find((x) => x.id === mId);
    return m ? { ...m, enrichedFromModelsDev: true } : null;
  }

  function resolveAdvancedModelDetails(modelId) {
    if (!modelId) return null;
    if (advUseModelsDev && advModelsDevOverrideId) {
      const overridden = findModelsDevByOverrideKey(advModelsDevOverrideId);
      if (overridden) return { ...overridden, id: modelId };
    }
    const liveMatch = (fetchedModels || []).find((m) => m.id === modelId);
    if (liveMatch) {
      if (!advUseModelsDev && liveMatch.enrichedFromModelsDev) {
        return { id: liveMatch.id, name: liveMatch.id };
      }
      return liveMatch;
    }
    if (!advUseModelsDev) return null;
    return findModelDetails(modelId, []);
  }

  function populateModelsDevOverrideOptions(select) {
    const entries = findAllModelsDevEntries();
    const q = advModelsDevFilter.trim().toLowerCase();
    select.innerHTML = "";
    const autoOpt = document.createElement("option");
    autoOpt.value = "";
    autoOpt.textContent = "Auto-match by model ID";
    select.appendChild(autoOpt);

    let shown = 0;
    for (const entry of entries) {
      const m = entry.model;
      const hay = (entry.providerName + " " + m.id + " " + (m.name || "")).toLowerCase();
      if (q && !hay.includes(q)) continue;
      const opt = document.createElement("option");
      opt.value = entry.key;
      const labelBase = m.name && m.name !== m.id ? m.name + " (" + m.id + ")" : m.id;
      opt.textContent =
        entry.providerName +
        " — " +
        labelBase +
        (m.contextLength ? " (" + m.contextLength.toLocaleString() + " ctx)" : "");
      select.appendChild(opt);
      shown += 1;
      if (shown >= 250) break;
    }
    select.value = advModelsDevOverrideId;
  }

  function renderAdvancedSetup() {
    const card = document.createElement("section");
    card.className = "card";

    const header = document.createElement("div");
    header.className = "card-header";
    header.innerHTML =
      "<div><h2>Advanced Setup</h2>" +
      "<p>Configure any custom OpenAI-compatible provider, auth headers, and custom model—optionally pulling model details from models.dev.</p></div>";
    card.appendChild(header);

    const setupNote = document.createElement("div");
    setupNote.className = "setup-note";
    setupNote.textContent =
      "Note: Saving from Advanced Setup replaces your current provider and model settings in " +
      (activeScope === "personal" ? "Personal" : "Project") +
      " settings (Harness and Protocol settings are kept).";
    card.appendChild(setupNote);

    const list = document.createElement("div");
    list.className = "field-list";

    // 1. Provider URL
    list.appendChild(
      renderField({
        key: "baseUrl",
        label: "1. Provider URL",
        type: "text",
        required: true,
        placeholder: "https://api.example.com/v1",
        help: "Base web address of your custom OpenAI-compatible provider.",
      }),
    );

    // 2. API Key
    list.appendChild(
      renderField({
        key: "apiKey",
        label: "2. API Key",
        type: "password",
        placeholder: "sk-...",
        help: "Access key for your provider. Leave blank for local servers that do not require one.",
      }),
    );

    // 3. API Style
    list.appendChild(
      renderField({
        key: "apiStyle",
        label: "3. API Style",
        type: "select",
        defaultVal: "chat",
        options: [
          ["chat", "Chat Completions (default)"],
          ["responses", "Responses API"],
        ],
        help: "Choose Chat Completions for most providers, or Responses API if supported.",
      }),
    );

    // Custom Auth & Headers collapsible panel
    const authDetails = document.createElement("details");
    authDetails.className = "sub-panel";
    const hasCustomAuth = ADVANCED_AUTH_FIELDS.some((f) => draft[f.key] !== undefined);
    if (hasCustomAuth) authDetails.open = true;
    const authSummary = document.createElement("summary");
    authSummary.textContent = "Custom Auth & Headers (optional)";
    authDetails.appendChild(authSummary);
    const authList = document.createElement("div");
    authList.className = "field-list";
    for (const field of ADVANCED_AUTH_FIELDS) {
      authList.appendChild(renderField(field));
    }
    authDetails.appendChild(authList);
    list.appendChild(authDetails);

    // 4. Model + Get models + custom model + models.dev toggle
    const modelField = document.createElement("div");
    modelField.className = "field";
    const modelTop = document.createElement("div");
    modelTop.className = "field-top";
    const modelLabel = document.createElement("label");
    modelLabel.setAttribute("for", "adv-model-input");
    modelLabel.textContent = "4. Model";
    const getModelsBtn = document.createElement("button");
    getModelsBtn.type = "button";
    getModelsBtn.className = "btn";
    getModelsBtn.dataset.getModels = "1";
    getModelsBtn.textContent = "Get models";
    getModelsBtn.addEventListener("click", runGetModels);
    modelTop.appendChild(modelLabel);
    modelTop.appendChild(getModelsBtn);
    modelField.appendChild(modelTop);

    const modelStack = document.createElement("div");
    modelStack.style.display = "flex";
    modelStack.style.flexDirection = "column";
    modelStack.style.gap = "6px";

    const currentModelVal =
      draft.model !== undefined
        ? String(draft.model)
        : getInheritedFallback("model")
          ? String(getInheritedFallback("model"))
          : "";

    const modelDetailsEl = document.createElement("div");
    modelDetailsEl.className = "field-help";
    modelDetailsEl.style.color = "var(--text)";
    const updateAdvModelDetails = (id) => {
      const info = formatModelDetails(resolveAdvancedModelDetails(id));
      modelDetailsEl.textContent = info;
      modelDetailsEl.style.display = info ? "block" : "none";
    };

    const customInput = document.createElement("input");
    customInput.type = "text";
    customInput.id = "adv-model-input";
    customInput.placeholder = "Enter any custom model ID (e.g. my-provider/deepseek-v4)";
    customInput.value = draft.model !== undefined ? String(draft.model) : "";
    customInput.addEventListener("input", () => {
      if (customInput.value.trim() === "") delete draft.model;
      else draft.model = customInput.value;
      updateAdvModelDetails(customInput.value.trim());
      setDirty(true);
    });

    const advModelChoices = [];
    const seenAdvIds = new Set();
    for (const m of fetchedModels) {
      if (!seenAdvIds.has(m.id)) {
        seenAdvIds.add(m.id);
        advModelChoices.push(m);
      }
    }
    if (draft.modelCatalog && typeof draft.modelCatalog === "object") {
      for (const [id, meta] of Object.entries(draft.modelCatalog)) {
        if (!seenAdvIds.has(id)) {
          seenAdvIds.add(id);
          advModelChoices.push({ id, ...(meta || {}) });
        }
      }
    }

    if (advModelChoices.length > 0) {
      const CUSTOM = "__custom__";
      const modelSelect = document.createElement("select");
      modelSelect.setAttribute("aria-label", "Loaded or saved models");
      const blankOpt = document.createElement("option");
      blankOpt.value = "";
      blankOpt.textContent = "Select a model...";
      modelSelect.appendChild(blankOpt);

      const knownIds = new Set();
      for (const m of advModelChoices) {
        knownIds.add(m.id);
        const opt = document.createElement("option");
        opt.value = m.id;
        const labelBase = m.name && m.name !== m.id ? m.name + " (" + m.id + ")" : m.id;
        opt.textContent = m.contextLength
          ? labelBase + " — " + m.contextLength.toLocaleString() + " ctx"
          : labelBase;
        modelSelect.appendChild(opt);
      }
      const customOpt = document.createElement("option");
      customOpt.value = CUSTOM;
      customOpt.textContent = "Custom model ID...";
      modelSelect.appendChild(customOpt);

      if (currentModelVal && knownIds.has(currentModelVal)) {
        modelSelect.value = currentModelVal;
        customInput.style.display = "none";
      } else {
        modelSelect.value = currentModelVal ? CUSTOM : "";
        customInput.style.display = "block";
      }

      modelSelect.addEventListener("change", () => {
        if (modelSelect.value === "") {
          delete draft.model;
          customInput.value = "";
          customInput.style.display = "block";
          updateAdvModelDetails("");
          setDirty(true);
        } else if (modelSelect.value === CUSTOM) {
          customInput.style.display = "block";
          customInput.focus();
          updateAdvModelDetails(customInput.value.trim());
        } else {
          draft.model = modelSelect.value;
          customInput.value = modelSelect.value;
          customInput.style.display = "none";
          updateAdvModelDetails(modelSelect.value);
          setDirty(true);
        }
      });
      modelStack.appendChild(modelSelect);
    }
    modelStack.appendChild(customInput);
    modelField.appendChild(modelStack);

    // models.dev info toggle + optional model override picker
    const devBox = document.createElement("div");
    devBox.className = "test-box";
    devBox.style.marginTop = "6px";

    const devToggleRow = document.createElement("div");
    devToggleRow.className = "toggle-row";
    const devCheck = document.createElement("input");
    devCheck.type = "checkbox";
    devCheck.id = "adv-use-models-dev";
    devCheck.checked = advUseModelsDev;
    devCheck.addEventListener("change", () => {
      advUseModelsDev = devCheck.checked;
      renderSections();
    });
    const devLabel = document.createElement("label");
    devLabel.setAttribute("for", "adv-use-models-dev");
    devLabel.style.fontWeight = "600";
    devLabel.style.fontSize = "13px";
    devLabel.style.cursor = "pointer";
    devLabel.textContent = "Use model info from models.dev";
    devToggleRow.appendChild(devCheck);
    devToggleRow.appendChild(devLabel);
    devBox.appendChild(devToggleRow);

    if (advUseModelsDev) {
      const devHint = document.createElement("div");
      devHint.className = "field-help";
      devHint.textContent =
        "Automatically grabs context window, output limit, efforts, images, tools, and pricing from models.dev. If your custom model uses a different name, pick the matching models.dev model below:";
      devBox.appendChild(devHint);

      const devFilterInput = document.createElement("input");
      devFilterInput.type = "search";
      devFilterInput.placeholder = "Filter models.dev models to match (e.g. deepseek, gpt-5, qwen)...";
      devFilterInput.value = advModelsDevFilter;
      devFilterInput.addEventListener("input", () => {
        advModelsDevFilter = devFilterInput.value;
        const sel = document.getElementById("adv-models-dev-override");
        if (sel) populateModelsDevOverrideOptions(sel);
      });
      devBox.appendChild(devFilterInput);

      const devSelect = document.createElement("select");
      devSelect.id = "adv-models-dev-override";
      populateModelsDevOverrideOptions(devSelect);
      devSelect.addEventListener("change", () => {
        advModelsDevOverrideId = devSelect.value;
        updateAdvModelDetails(
          draft.model !== undefined ? String(draft.model).trim() : currentModelVal,
        );
      });
      devBox.appendChild(devSelect);
    }

    updateAdvModelDetails(currentModelVal);
    devBox.appendChild(modelDetailsEl);
    modelField.appendChild(devBox);
    list.appendChild(modelField);

    // 5. Reasoning effort
    list.appendChild(
      renderField({
        key: "reasoningEffort",
        label: "5. Reasoning Effort (optional)",
        type: "select",
        defaultVal: "",
        options: [
          ["", "Provider default"],
          ["off", "Off"],
          ["low", "Low"],
          ["medium", "Medium"],
          ["high", "High"],
          ["xhigh", "Extra High"],
          ["max", "Max"],
        ],
        help: "Default thinking effort for reasoning-capable models.",
      }),
    );

    card.appendChild(list);

    // Test + Save bar
    const testBox = document.createElement("div");
    testBox.className = "test-box";
    const statusClass = lastTestStatus ? "test-status " + lastTestStatus.kind : "test-status";
    const statusText = lastTestStatus
      ? lastTestStatus.text
      : "Click Test to verify the selected model responds, then save with only this model or all provider models.";
    testBox.innerHTML =
      '<div class="test-row">' +
        '<span class="' + statusClass + '" id="testStatus">' + escapeHtml(statusText) + '</span>' +
        '<div style="display:flex;gap:8px;flex-wrap:wrap;">' +
          '<button type="button" class="btn" id="testModelBtn">Test</button>' +
          '<button type="button" class="btn primary" id="saveOnlyModelBtn">Save (only selected model)</button>' +
          '<button type="button" class="btn primary" id="saveAllModelsBtn">Save (all models)</button>' +
        '</div>' +
      '</div>';
    card.appendChild(testBox);
    testBox.querySelector("#testModelBtn").addEventListener("click", runModelTest);
    testBox.querySelector("#saveOnlyModelBtn").addEventListener("click", () => saveConfigWithMode("selected"));
    testBox.querySelector("#saveAllModelsBtn").addEventListener("click", () => saveConfigWithMode("all"));

    return card;
  }

  function renderModelSettings() {
    const frag = document.createDocumentFragment();
    const card = document.createElement("section");
    card.className = "card";

    const header = document.createElement("div");
    header.className = "card-header";
    header.innerHTML =
      "<div><h2>Model Settings</h2>" +
      "<p>Edit limits, reasoning efforts, and capabilities for individual models without changing the whole harness.</p></div>";
    card.appendChild(header);

    const savedMap = draft.modelCatalog && typeof draft.modelCatalog === "object" ? draft.modelCatalog : {};
    const activeModelId =
      draft.model !== undefined && String(draft.model).trim().length > 0
        ? String(draft.model).trim()
        : getInheritedFallback("model")
          ? String(getInheritedFallback("model")).trim()
          : "";

    const knownModelIds = [];
    const addUniqueId = (id) => {
      if (id && !knownModelIds.includes(id)) knownModelIds.push(id);
    };
    if (activeModelId) addUniqueId(activeModelId);
    for (const id of Object.keys(savedMap)) addUniqueId(id);
    if (Array.isArray(draft.availableModels)) {
      for (const id of draft.availableModels) addUniqueId(id);
    }

    if (!selectedModelSettingsId || !knownModelIds.includes(selectedModelSettingsId)) {
      selectedModelSettingsId = knownModelIds[0] || "";
    }

    const list = document.createElement("div");
    list.className = "field-list";

    // Model selector + Add model button
    const pickField = document.createElement("div");
    pickField.className = "field";
    const pickLabel = document.createElement("label");
    pickLabel.setAttribute("for", "model-settings-picker");
    pickLabel.textContent = "Select a model to configure";
    pickField.appendChild(pickLabel);

    const pickRow = document.createElement("div");
    pickRow.className = "input-row";
    const picker = document.createElement("select");
    picker.id = "model-settings-picker";
    if (knownModelIds.length === 0) {
      const emptyOpt = document.createElement("option");
      emptyOpt.value = "";
      emptyOpt.textContent = "No models saved yet — add one or use Simple/Advanced Setup";
      picker.appendChild(emptyOpt);
    } else {
      for (const id of knownModelIds) {
        const opt = document.createElement("option");
        opt.value = id;
        const meta = savedMap[id];
        opt.textContent =
          (meta && meta.name && meta.name !== id ? meta.name + " (" + id + ")" : id) +
          (id === activeModelId ? " [active]" : "");
        picker.appendChild(opt);
      }
      picker.value = selectedModelSettingsId;
    }
    picker.addEventListener("change", () => {
      selectedModelSettingsId = picker.value;
      renderSections();
    });

    const addBtn = document.createElement("button");
    addBtn.type = "button";
    addBtn.className = "btn";
    addBtn.style.whiteSpace = "nowrap";
    addBtn.textContent = "Add model";
    addBtn.addEventListener("click", () => {
      const entered = window.prompt("Enter a model ID to configure:");
      if (!entered || !entered.trim()) return;
      const newId = entered.trim();
      if (!draft.modelCatalog || typeof draft.modelCatalog !== "object") draft.modelCatalog = {};
      if (!draft.modelCatalog[newId]) {
        const fromDev = toSavedModelMeta(findModelDetails(newId, fetchedModels));
        draft.modelCatalog[newId] = fromDev || { name: newId };
      }
      selectedModelSettingsId = newId;
      setDirty(true);
      renderSections();
    });

    pickRow.appendChild(picker);
    pickRow.appendChild(addBtn);
    pickField.appendChild(pickRow);
    list.appendChild(pickField);

    if (selectedModelSettingsId) {
      const ensureMeta = () => {
        if (!draft.modelCatalog || typeof draft.modelCatalog !== "object") draft.modelCatalog = {};
        if (!draft.modelCatalog[selectedModelSettingsId]) draft.modelCatalog[selectedModelSettingsId] = {};
        return draft.modelCatalog[selectedModelSettingsId];
      };
      const meta = savedMap[selectedModelSettingsId] || {};

      // Action row: Fill from models.dev / Remove model overrides
      const toolRow = document.createElement("div");
      toolRow.style.display = "flex";
      toolRow.style.gap = "8px";
      toolRow.style.flexWrap = "wrap";

      const fillBtn = document.createElement("button");
      fillBtn.type = "button";
      fillBtn.className = "btn";
      fillBtn.textContent = "Fill details from models.dev";
      fillBtn.addEventListener("click", () => {
        const found = toSavedModelMeta(findModelDetails(selectedModelSettingsId, fetchedModels));
        if (!found) {
          showBanner("warn", "No matching entry found on models.dev for " + selectedModelSettingsId + ".");
          return;
        }
        if (!draft.modelCatalog || typeof draft.modelCatalog !== "object") draft.modelCatalog = {};
        draft.modelCatalog[selectedModelSettingsId] = found;
        setDirty(true);
        renderSections();
        showBanner("ok", "Filled details for " + selectedModelSettingsId + " from models.dev. Click Save changes to persist.");
      });
      toolRow.appendChild(fillBtn);

      if (savedMap[selectedModelSettingsId]) {
        const removeBtn = document.createElement("button");
        removeBtn.type = "button";
        removeBtn.className = "btn ghost";
        removeBtn.textContent = "Remove saved info for this model";
        removeBtn.addEventListener("click", () => {
          if (draft.modelCatalog) delete draft.modelCatalog[selectedModelSettingsId];
          setDirty(true);
          renderSections();
        });
        toolRow.appendChild(removeBtn);
      }
      list.appendChild(toolRow);

      // Display Name
      const addTextRow = (idSuffix, labelText, keyName, placeholderText, isNum) => {
        const f = document.createElement("div");
        f.className = "field";
        const lbl = document.createElement("label");
        lbl.setAttribute("for", "ms-" + idSuffix);
        lbl.textContent = labelText;
        const inp = document.createElement("input");
        inp.type = isNum ? "number" : "text";
        inp.id = "ms-" + idSuffix;
        inp.placeholder = placeholderText;
        inp.value = meta[keyName] !== undefined ? String(meta[keyName]) : "";
        inp.addEventListener("input", () => {
          const target = ensureMeta();
          if (inp.value.trim() === "") {
            delete target[keyName];
          } else if (isNum) {
            const num = Number(inp.value);
            if (Number.isFinite(num) && num > 0) target[keyName] = Math.floor(num);
          } else {
            target[keyName] = inp.value.trim();
          }
          setDirty(true);
        });
        f.appendChild(lbl);
        f.appendChild(inp);
        list.appendChild(f);
      };

      addTextRow("name", "Display Name", "name", selectedModelSettingsId, false);
      addTextRow("ctx", "Context Window (tokens)", "contextLength", "e.g. 200000", true);
      addTextRow("in", "Input Limit (tokens)", "inputLimit", "Optional", true);
      addTextRow("out", "Max Output Tokens", "maxOutputTokens", "e.g. 32768", true);

      // Per-model Chat Token Limit Field
      const mtfField = document.createElement("div");
      mtfField.className = "field";
      const mtfHead = document.createElement("div");
      mtfHead.className = "field-head";
      const mtfLbl = document.createElement("label");
      mtfLbl.setAttribute("for", "ms-max-tokens-field");
      mtfLbl.textContent = "Chat Token Limit Field";
      const mtfHelp = document.createElement("div");
      mtfHelp.className = "field-help";
      mtfHelp.textContent = "Field name used for output token limits on Chat Completions requests for this model.";
      mtfHead.appendChild(mtfLbl);
      mtfHead.appendChild(mtfHelp);
      const mtfSelect = document.createElement("select");
      mtfSelect.id = "ms-max-tokens-field";
      for (const [val, text] of [
        ["", "Default (max_tokens)"],
        ["max_tokens", "max_tokens"],
        ["max_completion_tokens", "max_completion_tokens"],
      ]) {
        const opt = document.createElement("option");
        opt.value = val;
        opt.textContent = text;
        mtfSelect.appendChild(opt);
      }
      mtfSelect.value = meta.maxTokensField || "";
      mtfSelect.addEventListener("change", () => {
        const target = ensureMeta();
        if (mtfSelect.value === "") delete target.maxTokensField;
        else target.maxTokensField = mtfSelect.value;
        setDirty(true);
      });
      mtfField.appendChild(mtfHead);
      mtfField.appendChild(mtfSelect);
      list.appendChild(mtfField);

      // Supported Reasoning Efforts checkboxes
      const effField = document.createElement("div");
      effField.className = "field";
      const effLbl = document.createElement("label");
      effLbl.textContent = "Supported Reasoning Efforts";
      effField.appendChild(effLbl);
      const effWrap = document.createElement("div");
      effWrap.style.display = "flex";
      effWrap.style.flexWrap = "wrap";
      effWrap.style.gap = "12px";
      const currentEfforts = Array.isArray(meta.supportedEfforts) ? meta.supportedEfforts : [];
      for (const level of ["off", "low", "medium", "high", "xhigh", "max"]) {
        const item = document.createElement("label");
        item.className = "toggle-row";
        item.style.fontWeight = "500";
        item.style.cursor = "pointer";
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = currentEfforts.includes(level);
        cb.addEventListener("change", () => {
          const target = ensureMeta();
          const set = new Set(Array.isArray(target.supportedEfforts) ? target.supportedEfforts : []);
          if (cb.checked) set.add(level);
          else set.delete(level);
          const ordered = ["off", "low", "medium", "high", "xhigh", "max"].filter((x) => set.has(x));
          if (ordered.length > 0) target.supportedEfforts = ordered;
          else delete target.supportedEfforts;
          setDirty(true);
        });
        item.appendChild(cb);
        item.appendChild(document.createTextNode(level));
        effWrap.appendChild(item);
      }
      effField.appendChild(effWrap);
      list.appendChild(effField);

      // Capabilities checkboxes
      const capsField = document.createElement("div");
      capsField.className = "field";
      const capsLbl = document.createElement("label");
      capsLbl.textContent = "Capabilities";
      capsField.appendChild(capsLbl);
      const capsWrap = document.createElement("div");
      capsWrap.style.display = "flex";
      capsWrap.style.flexWrap = "wrap";
      capsWrap.style.gap = "14px";
      for (const [k, text] of [
        ["reasoning", "Reasoning"],
        ["supportsImages", "Images"],
        ["attachment", "Attachments"],
        ["toolCall", "Tool Calling"],
        ["structuredOutput", "Structured Output"],
        ["temperature", "Accepts Temperature"],
      ]) {
        const item = document.createElement("label");
        item.className = "toggle-row";
        item.style.fontWeight = "500";
        item.style.cursor = "pointer";
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = meta[k] === true;
        cb.addEventListener("change", () => {
          const target = ensureMeta();
          target[k] = cb.checked;
          if (k === "supportsImages") {
            const mods = new Set(Array.isArray(target.inputModalities) ? target.inputModalities : ["text"]);
            if (cb.checked) mods.add("image");
            else mods.delete("image");
            target.inputModalities = [...mods];
          }
          setDirty(true);
        });
        item.appendChild(cb);
        item.appendChild(document.createTextNode(text));
        capsWrap.appendChild(item);
      }
      capsField.appendChild(capsWrap);
      list.appendChild(capsField);
    }

    card.appendChild(list);
    frag.appendChild(card);

    // Collapsible Global Model Fallbacks
    const fallbackCard = document.createElement("details");
    fallbackCard.className = "card";
    const hasGlobalFallback = MODEL_GLOBAL_FALLBACK_FIELDS.some((f) => draft[f.key] !== undefined);
    if (hasGlobalFallback) fallbackCard.open = true;
    const fbSummary = document.createElement("summary");
    fbSummary.className = "card-summary";
    fbSummary.innerHTML =
      "<div><h2>Global Model Fallbacks</h2><p>Optional overrides that apply to all models when no per-model setting is present.</p></div>" +
      '<span class="chevron">&#9654;</span>';
    fallbackCard.appendChild(fbSummary);
    const fbList = document.createElement("div");
    fbList.className = "field-list";
    for (const field of MODEL_GLOBAL_FALLBACK_FIELDS) {
      fbList.appendChild(renderField(field));
    }
    fallbackCard.appendChild(fbList);
    frag.appendChild(fallbackCard);

    return frag;
  }

  function renderSections() {
    sectionsContainer.innerHTML = "";
    const q = searchQuery.trim().toLowerCase();
    const isSetupTab = !q && (activeTab === "simple" || activeTab === "advanced");
    saveBtn.style.display = isSetupTab ? "none" : "inline-block";

    if (!q && activeTab === "simple") {
      sectionsContainer.appendChild(renderSimpleSetup());
      updateRunningAgentsUi();
      return;
    }
    if (!q && activeTab === "advanced") {
      sectionsContainer.appendChild(renderAdvancedSetup());
      updateRunningAgentsUi();
      return;
    }
    if (!q && activeTab === "models") {
      sectionsContainer.appendChild(renderModelSettings());
      updateRunningAgentsUi();
      return;
    }

    const searchableSections = q
      ? [
          ...PROVIDER_SECTIONS,
          ...PROTOCOL_SECTIONS,
          ...SECTIONS,
          {
            id: "model-fallbacks",
            title: "Model Settings (Global Fallbacks)",
            description: "Global model fallbacks when no per-model setting is set.",
            defaultOpen: true,
            fields: MODEL_GLOBAL_FALLBACK_FIELDS,
          },
        ]
      : activeTab === "provider"
        ? PROVIDER_SECTIONS
        : activeTab === "protocol"
          ? PROTOCOL_SECTIONS
          : SECTIONS;

    for (const section of searchableSections) {
      const matchingFields = section.fields.filter((f) => {
        if (!q) return true;
        const hay = (f.label + " " + f.help + " " + f.key).toLowerCase();
        return hay.includes(q);
      });
      if (matchingFields.length === 0) continue;

      const card = document.createElement("details");
      card.className = "card";
      if (q || section.defaultOpen) card.open = true;

      const summary = document.createElement("summary");
      summary.className = "card-summary";
      summary.innerHTML =
        "<div><h2>" + escapeHtml(section.title) + "</h2><p>" + escapeHtml(section.description) + "</p></div>" +
        '<span class="chevron">&#9654;</span>';
      card.appendChild(summary);

      const list = document.createElement("div");
      list.className = "field-list";

      for (const field of matchingFields) {
        list.appendChild(renderField(field));
      }
      card.appendChild(list);

      sectionsContainer.appendChild(card);
    }

    if (sectionsContainer.children.length === 0) {
      const empty = document.createElement("div");
      empty.className = "card";
      empty.textContent = "No settings match that filter.";
      sectionsContainer.appendChild(empty);
    }
    updateRunningAgentsUi();
  }

  function getInheritedFallback(key) {
    if (!serverState) return undefined;
    const src = serverState.sources && serverState.sources[key];
    if (src && (src.source === "env" || src.source === "project-dotenv" || src.source === "personal-dotenv")) {
      return serverState.effective[key];
    }
    if (activeScope === "personal") {
      const proj = serverState.scopes.project.values || {};
      return proj[key] !== undefined ? proj[key] : undefined;
    }
    const pers = serverState.scopes.personal.values || {};
    return pers[key] !== undefined ? pers[key] : undefined;
  }

  function getKnownModelSuggestions() {
    const ids = new Set();
    if (draft.model) ids.add(String(draft.model));
    if (draft.modelCatalog && typeof draft.modelCatalog === "object") {
      for (const id of Object.keys(draft.modelCatalog)) ids.add(id);
    }
    for (const m of fetchedModels || []) ids.add(m.id);
    const providers = (providerCatalog && providerCatalog.providers) || [];
    const selectedProvider = providers.find((p) => p.id === selectedProviderId);
    if (selectedProvider && Array.isArray(selectedProvider.models)) {
      for (const m of selectedProvider.models) ids.add(m.id);
    }
    return [...ids];
  }

  function parseLooseValue(text) {
    const t = text.trim();
    if (t === "true") return true;
    if (t === "false") return false;
    if (t === "null") return null;
    if (/^-?\\d+(?:\\.\\d+)?$/.test(t)) return Number(t);
    if ((t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]"))) {
      try {
        return JSON.parse(t);
      } catch {
        return text;
      }
    }
    return text;
  }

  function formatLooseValue(val) {
    if (val === undefined || val === null) return "";
    if (typeof val === "string") return val;
    return JSON.stringify(val);
  }

  function renderField(field) {
    const wrap = document.createElement("div");
    wrap.className = "field";

    const top = document.createElement("div");
    top.className = "field-top";

    const label = document.createElement("label");
    label.setAttribute("for", "field-" + field.key);
    label.textContent = field.label;
    top.appendChild(label);

    const badges = document.createElement("div");
    badges.className = "field-badges";
    if (field.required) {
      const req = document.createElement("span");
      req.className = "badge required";
      req.textContent = "Required";
      badges.appendChild(req);
    }
    const override = isOverriddenForCurrentScope(field.key);
    if (override) {
      const ov = document.createElement("span");
      ov.className = "badge override";
      ov.textContent = "Overridden by " + override.label;
      badges.appendChild(ov);
      if (override.canClearDotEnv) {
        const clearBtn = document.createElement("button");
        clearBtn.type = "button";
        clearBtn.className = "mini-link";
        clearBtn.dataset.clearOverride = "1";
        clearBtn.disabled = hasRunningAgents();
        clearBtn.textContent = "Clear override";
        clearBtn.addEventListener("click", async () => {
          try {
            clearBanner();
            serverState = await api("/api/clear-dotenv-override", {
              method: "POST",
              body: JSON.stringify({ scope: override.dotEnvScope, key: field.key }),
            });
            updateScopeChrome();
            renderSections();
            showBanner("ok", "Removed the overriding entry from " + override.label + ".");
          } catch (err) {
            showBanner("err", err.message);
          }
        });
        badges.appendChild(clearBtn);
      }
    }
    if (draft[field.key] !== undefined) {
      const resetBtn = document.createElement("button");
      resetBtn.type = "button";
      resetBtn.className = "mini-link";
      resetBtn.textContent = "Reset";
      resetBtn.addEventListener("click", () => {
        delete draft[field.key];
        setDirty(true);
        renderSections();
      });
      badges.appendChild(resetBtn);
    }
    top.appendChild(badges);

    const head = document.createElement("div");
    head.className = "field-head";
    head.appendChild(top);
    if (field.help) {
      const help = document.createElement("div");
      help.className = "field-help";
      help.textContent = field.help;
      head.appendChild(help);
    }
    wrap.appendChild(head);

    const currentVal = draft[field.key];
    const effectiveFallback = currentVal === undefined ? getInheritedFallback(field.key) : undefined;

    if (field.type === "boolean") {
      wrap.classList.add("boolean-field");
      const sw = document.createElement("label");
      sw.className = "switch";
      const input = document.createElement("input");
      input.type = "checkbox";
      input.id = "field-" + field.key;
      const checked =
        typeof currentVal === "boolean"
          ? currentVal
          : typeof effectiveFallback === "boolean"
            ? effectiveFallback
            : Boolean(field.defaultVal);
      input.checked = checked;
      input.addEventListener("change", () => {
        draft[field.key] = input.checked;
        setDirty(true);
      });
      const slider = document.createElement("span");
      slider.className = "switch-slider";
      sw.appendChild(input);
      sw.appendChild(slider);
      wrap.appendChild(sw);
      return wrap;
    }

    if (field.type === "tribool") {
      const select = document.createElement("select");
      select.id = "field-" + field.key;
      for (const [val, text] of [["", "Automatic / Unset"], ["true", "Enabled (true)"], ["false", "Disabled (false)"]]) {
        const opt = document.createElement("option");
        opt.value = val;
        opt.textContent = text;
        select.appendChild(opt);
      }
      select.value =
        typeof currentVal === "boolean"
          ? String(currentVal)
          : typeof effectiveFallback === "boolean"
            ? String(effectiveFallback)
            : "";
      select.addEventListener("change", () => {
        if (select.value === "") delete draft[field.key];
        else draft[field.key] = select.value === "true";
        setDirty(true);
      });
      wrap.appendChild(select);
    } else if (field.type === "select") {
      const select = document.createElement("select");
      select.id = "field-" + field.key;
      for (const [val, text] of field.options) {
        const opt = document.createElement("option");
        opt.value = val;
        opt.textContent = text;
        select.appendChild(opt);
      }
      select.value =
        currentVal !== undefined
          ? String(currentVal)
          : effectiveFallback !== undefined
            ? String(effectiveFallback)
            : (field.defaultVal ?? "");
      select.addEventListener("change", () => {
        if (select.value === "") delete draft[field.key];
        else draft[field.key] = field.valueType === "number" ? Number(select.value) : select.value;
        setDirty(true);
      });
      wrap.appendChild(select);
    } else if (field.type === "combo") {
      const UNSET = "__unset__";
      const CUSTOM = "__custom__";
      const stack = document.createElement("div");
      stack.style.display = "flex";
      stack.style.flexDirection = "column";
      stack.style.gap = "6px";

      const select = document.createElement("select");
      select.id = "field-" + field.key;
      const defaultOpt = document.createElement("option");
      defaultOpt.value = UNSET;
      defaultOpt.textContent = field.defaultLabel || "Default";
      select.appendChild(defaultOpt);

      const presetValues = new Set();
      for (const [val, text] of field.options) {
        presetValues.add(val);
        const opt = document.createElement("option");
        opt.value = val;
        opt.textContent = text;
        select.appendChild(opt);
      }
      const customOpt = document.createElement("option");
      customOpt.value = CUSTOM;
      customOpt.textContent = "Custom...";
      select.appendChild(customOpt);

      const customInput = document.createElement("input");
      customInput.type = field.valueType === "number" ? "number" : "text";
      customInput.placeholder = field.placeholder || "";

      const effectiveOrCurrent = currentVal !== undefined ? currentVal : effectiveFallback;
      let isCustom = false;
      if (effectiveOrCurrent === undefined) {
        select.value = UNSET;
      } else {
        const strVal = String(effectiveOrCurrent);
        if (presetValues.has(strVal)) {
          select.value = strVal;
        } else {
          select.value = CUSTOM;
          customInput.value = strVal;
          isCustom = true;
        }
      }
      customInput.style.display = isCustom ? "block" : "none";

      select.addEventListener("change", () => {
        if (select.value === UNSET) {
          delete draft[field.key];
          customInput.style.display = "none";
          setDirty(true);
        } else if (select.value === CUSTOM) {
          customInput.style.display = "block";
          customInput.focus();
        } else {
          draft[field.key] = field.valueType === "number" ? Number(select.value) : select.value;
          customInput.style.display = "none";
          setDirty(true);
        }
      });

      customInput.addEventListener("input", () => {
        if (field.rawEmpty) {
          draft[field.key] = customInput.value;
        } else if (customInput.value.trim() === "") {
          delete draft[field.key];
        } else {
          draft[field.key] = field.valueType === "number" ? Number(customInput.value) : customInput.value;
        }
        setDirty(true);
      });

      stack.appendChild(select);
      stack.appendChild(customInput);
      wrap.appendChild(stack);
    } else if (field.type === "password") {
      const row = document.createElement("div");
      row.className = "input-row";
      const input = document.createElement("input");
      input.type = "password";
      input.id = "field-" + field.key;
      input.autocomplete = "off";
      input.placeholder = effectiveFallback ? "(set in another layer)" : (field.placeholder || "");
      input.value = formatForInput(field, currentVal);
      input.addEventListener("input", () => {
        if (input.value === "") delete draft[field.key];
        else draft[field.key] = input.value;
        setDirty(true);
      });
      const toggleBtn = document.createElement("button");
      toggleBtn.type = "button";
      toggleBtn.className = "btn";
      toggleBtn.textContent = "Show";
      toggleBtn.addEventListener("click", () => {
        const showing = input.type === "text";
        input.type = showing ? "password" : "text";
        toggleBtn.textContent = showing ? "Show" : "Hide";
      });
      row.appendChild(input);
      row.appendChild(toggleBtn);
      wrap.appendChild(row);
    } else if (field.type === "model") {
      const stack = document.createElement("div");
      stack.style.display = "flex";
      stack.style.flexDirection = "column";
      stack.style.gap = "6px";

      const detailsEl = document.createElement("div");
      detailsEl.className = "field-help";
      detailsEl.style.color = "var(--text)";
      const updateEssModelDetails = (id) => {
        const info = formatModelDetails(findModelDetails(id, fetchedModels));
        detailsEl.textContent = info;
        detailsEl.style.display = info ? "block" : "none";
      };

      const input = document.createElement("input");
      input.type = "text";
      input.id = "field-" + field.key;
      input.placeholder = effectiveFallback ? String(effectiveFallback) : (field.placeholder || "");
      input.value = formatForInput(field, currentVal);
      input.addEventListener("input", () => {
        if (input.value.trim() === "") delete draft[field.key];
        else draft[field.key] = input.value;
        updateEssModelDetails(input.value.trim());
        setDirty(true);
      });

      const getBtn = document.createElement("button");
      getBtn.type = "button";
      getBtn.className = "btn";
      getBtn.style.whiteSpace = "nowrap";
      getBtn.dataset.getModels = "1";
      getBtn.textContent = "Get models";
      getBtn.addEventListener("click", runGetModels);

      const shownModel = currentVal !== undefined ? String(currentVal) : effectiveFallback ? String(effectiveFallback) : "";

      if (fetchedModels.length > 0) {
        const row = document.createElement("div");
        row.className = "input-row";
        const CUSTOM = "__custom__";
        const select = document.createElement("select");
        select.setAttribute("aria-label", field.label);
        const blankOpt = document.createElement("option");
        blankOpt.value = "";
        blankOpt.textContent = "Select a model...";
        select.appendChild(blankOpt);

        const knownIds = new Set();
        for (const m of fetchedModels) {
          knownIds.add(m.id);
          const opt = document.createElement("option");
          opt.value = m.id;
          const labelBase = m.name && m.name !== m.id ? m.name + " (" + m.id + ")" : m.id;
          opt.textContent = m.contextLength
            ? labelBase + " — " + m.contextLength.toLocaleString() + " ctx"
            : labelBase;
          select.appendChild(opt);
        }
        const customOpt = document.createElement("option");
        customOpt.value = CUSTOM;
        customOpt.textContent = "Custom model ID...";
        select.appendChild(customOpt);

        if (shownModel && knownIds.has(shownModel)) {
          select.value = shownModel;
          input.style.display = "none";
        } else if (shownModel) {
          select.value = CUSTOM;
          input.style.display = "block";
        } else {
          select.value = "";
          input.style.display = "none";
        }

        select.addEventListener("change", () => {
          if (select.value === "") {
            delete draft[field.key];
            input.value = "";
            input.style.display = "none";
            updateEssModelDetails("");
            setDirty(true);
          } else if (select.value === CUSTOM) {
            input.style.display = "block";
            input.focus();
            updateEssModelDetails(input.value.trim());
          } else {
            draft[field.key] = select.value;
            input.value = select.value;
            input.style.display = "none";
            updateEssModelDetails(select.value);
            setDirty(true);
          }
        });
        row.appendChild(select);
        row.appendChild(getBtn);
        stack.appendChild(row);
        stack.appendChild(input);
      } else {
        const row = document.createElement("div");
        row.className = "input-row";
        row.appendChild(input);
        row.appendChild(getBtn);
        stack.appendChild(row);
      }

      updateEssModelDetails(shownModel);
      stack.appendChild(detailsEl);
      wrap.appendChild(stack);
    } else if (field.type === "model-list" || field.type === "tag-list") {
      const stack = document.createElement("div");
      stack.className = "kv-editor";

      const fallbackItems =
        effectiveFallback !== undefined
          ? Array.isArray(effectiveFallback)
            ? effectiveFallback.map((s) => String(s).trim()).filter((s) => s.length > 0)
            : typeof effectiveFallback === "string"
              ? effectiveFallback
                  .split(/[,\\r\\n]+/)
                  .map((s) => s.trim())
                  .filter((s) => s.length > 0)
              : []
          : Array.isArray(field.defaultItems)
            ? [...field.defaultItems]
            : [];

      let items =
        currentVal !== undefined
          ? Array.isArray(currentVal)
            ? currentVal.map((s) => String(s).trim()).filter((s) => s.length > 0)
            : typeof currentVal === "string" && currentVal.trim().length > 0
              ? currentVal
                  .split(/[,\\r\\n]+/)
                  .map((s) => s.trim())
                  .filter((s) => s.length > 0)
              : []
          : [...fallbackItems];

      const chipsHost = document.createElement("div");
      chipsHost.className = "chip-list";

      const commitItems = () => {
        draft[field.key] = [...items];
        setDirty(true);
      };

      const drawChips = () => {
        chipsHost.innerHTML = "";
        if (items.length === 0) {
          if (draft[field.key] !== undefined && field.emptyLabel) {
            chipsHost.style.display = "flex";
            const note = document.createElement("span");
            note.className = "kv-empty";
            note.textContent = field.emptyLabel;
            chipsHost.appendChild(note);
          } else {
            chipsHost.style.display = "none";
          }
          return;
        }
        chipsHost.style.display = "flex";
        items.forEach((item, idx) => {
          const chip = document.createElement("span");
          chip.className = "chip";
          chip.appendChild(document.createTextNode(item));
          const rm = document.createElement("button");
          rm.type = "button";
          rm.setAttribute("aria-label", "Remove " + item);
          rm.textContent = "×";
          rm.addEventListener("click", () => {
            items.splice(idx, 1);
            commitItems();
            drawChips();
          });
          chip.appendChild(rm);
          chipsHost.appendChild(chip);
        });
      };

      drawChips();
      stack.appendChild(chipsHost);

      if (field.type === "model-list") {
        const choices = [];
        const seen = new Set();
        const addChoice = (val, label) => {
          if (!val || seen.has(val)) return;
          seen.add(val);
          choices.push([val, label || val]);
        };
        if (draft.modelRoles && typeof draft.modelRoles === "object") {
          for (const role of Object.keys(draft.modelRoles)) {
            addChoice("@" + role, "@" + role + " (role)");
          }
        }
        for (const id of getKnownModelSuggestions()) {
          addChoice(id, id);
        }

        const row = document.createElement("div");
        row.className = "input-row";
        const picker = document.createElement("select");
        picker.id = "field-" + field.key;
        const promptOpt = document.createElement("option");
        promptOpt.value = "";
        promptOpt.textContent =
          choices.length > 0 ? "Add a model or @role..." : "Select or enter custom model...";
        picker.appendChild(promptOpt);
        for (const [val, lbl] of choices) {
          const opt = document.createElement("option");
          opt.value = val;
          opt.textContent = lbl;
          picker.appendChild(opt);
        }
        const customOpt = document.createElement("option");
        customOpt.value = "__custom__";
        customOpt.textContent = "Custom model or @role...";
        picker.appendChild(customOpt);

        const customRow = document.createElement("div");
        customRow.className = "input-row";
        customRow.style.display = "none";
        const customInp = document.createElement("input");
        customInp.type = "text";
        customInp.placeholder = field.placeholder || "model-id or @role";
        const addCustomBtn = document.createElement("button");
        addCustomBtn.type = "button";
        addCustomBtn.className = "btn";
        addCustomBtn.style.whiteSpace = "nowrap";
        addCustomBtn.textContent = "Add";
        const addFromCustom = () => {
          const val = customInp.value.trim();
          if (!val) return;
          if (!items.includes(val)) {
            items.push(val);
            commitItems();
            drawChips();
          }
          customInp.value = "";
        };
        addCustomBtn.addEventListener("click", addFromCustom);
        customInp.addEventListener("keydown", (e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            addFromCustom();
          }
        });
        customRow.appendChild(customInp);
        customRow.appendChild(addCustomBtn);

        picker.addEventListener("change", () => {
          if (picker.value === "__custom__") {
            customRow.style.display = "flex";
            customInp.focus();
            picker.value = "";
            return;
          }
          if (!picker.value) return;
          if (!items.includes(picker.value)) {
            items.push(picker.value);
            commitItems();
            drawChips();
          }
          picker.value = "";
        });

        row.appendChild(picker);
        stack.appendChild(row);
        stack.appendChild(customRow);
      } else {
        const row = document.createElement("div");
        row.className = "input-row";
        const inp = document.createElement("input");
        inp.type = "text";
        inp.id = "field-" + field.key;
        inp.placeholder = field.placeholder || "Enter value";
        if (Array.isArray(field.presets) && field.presets.length > 0) {
          const dlId = "presets-dl-" + field.key;
          const dl = document.createElement("datalist");
          dl.id = dlId;
          for (const p of field.presets) {
            const opt = document.createElement("option");
            opt.value = p;
            dl.appendChild(opt);
          }
          inp.setAttribute("list", dlId);
          stack.appendChild(dl);
        }
        const addBtn = document.createElement("button");
        addBtn.type = "button";
        addBtn.className = "btn";
        addBtn.style.whiteSpace = "nowrap";
        addBtn.textContent = "+ " + (field.addLabel || "Add");
        const addVal = () => {
          const val = inp.value.trim();
          if (!val) return;
          if (!items.includes(val)) {
            items.push(val);
            commitItems();
            drawChips();
          }
          inp.value = "";
        };
        addBtn.addEventListener("click", addVal);
        inp.addEventListener("keydown", (e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            addVal();
          }
        });
        row.appendChild(inp);
        row.appendChild(addBtn);
        stack.appendChild(row);
      }

      wrap.appendChild(stack);
    } else if (field.type === "map-list" || field.type === "kv-map" || field.type === "json-kv") {
      const editor = document.createElement("div");
      editor.className = "kv-editor";

      let obj = {};
      if (currentVal && typeof currentVal === "object" && !Array.isArray(currentVal)) {
        obj = currentVal;
      } else if (typeof currentVal === "string" && currentVal.trim()) {
        try {
          const parsed = JSON.parse(currentVal);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) obj = parsed;
        } catch {
          rawJsonFields.add(field.key);
        }
      }

      if (field.type === "json-kv" && rawJsonFields.has(field.key)) {
        const ta = document.createElement("textarea");
        ta.id = "field-" + field.key;
        ta.placeholder = "{}";
        ta.value = formatForInput({ type: "json" }, currentVal);
        ta.addEventListener("input", () => {
          if (ta.value.trim() === "") delete draft[field.key];
          else draft[field.key] = ta.value;
          setDirty(true);
        });
        editor.appendChild(ta);
        const toggleRow = document.createElement("div");
        toggleRow.className = "kv-actions";
        const backBtn = document.createElement("button");
        backBtn.type = "button";
        backBtn.className = "mini-link";
        backBtn.textContent = "Switch to visual editor";
        backBtn.addEventListener("click", () => {
          rawJsonFields.delete(field.key);
          renderSections();
        });
        toggleRow.appendChild(backBtn);
        editor.appendChild(toggleRow);
        wrap.appendChild(editor);
      } else {
        const rows = Object.entries(obj).map(([k, v]) => ({
          k,
          v:
            field.type === "map-list"
              ? Array.isArray(v)
                ? v.join(", ")
                : String(v ?? "")
              : field.type === "json-kv"
                ? formatLooseValue(v)
                : String(v ?? ""),
        }));

        const datalistId = field.type === "map-list" ? "models-dl-" + field.key : "";
        if (datalistId) {
          const dl = document.createElement("datalist");
          dl.id = datalistId;
          for (const id of getKnownModelSuggestions()) {
            const opt = document.createElement("option");
            opt.value = id;
            dl.appendChild(opt);
          }
          editor.appendChild(dl);
        }

        const commitRows = () => {
          const next = {};
          for (const r of rows) {
            const k = r.k.trim();
            if (!k) continue;
            if (field.type === "map-list") {
              const parts = r.v
                .split(/[,\\r\\n]+/)
                .map((s) => s.trim())
                .filter((s) => s.length > 0);
              if (parts.length > 0) next[k] = parts;
            } else if (field.type === "json-kv") {
              next[k] = parseLooseValue(r.v);
            } else {
              next[k] = r.v;
            }
          }
          draft[field.key] = next;
          setDirty(true);
        };

        const rowsHost = document.createElement("div");
        rowsHost.className = "kv-editor";

        const drawRows = () => {
          rowsHost.innerHTML = "";
          if (rows.length === 0) {
            rowsHost.style.display = "none";
            return;
          }
          rowsHost.style.display = "flex";
          rows.forEach((rowData, idx) => {
            const rowEl = document.createElement("div");
            rowEl.className = "kv-row";

            const keyInp = document.createElement("input");
            keyInp.type = "text";
            keyInp.placeholder = field.keyPlaceholder || "Key";
            keyInp.value = rowData.k;
            if (datalistId && field.key === "compactionModels") keyInp.setAttribute("list", datalistId);
            keyInp.addEventListener("input", () => {
              rowData.k = keyInp.value;
              commitRows();
            });

            const arrow = document.createElement("span");
            arrow.className = "kv-arrow";
            arrow.textContent = field.type === "map-list" ? "→" : ":";

            const valInp = document.createElement("input");
            valInp.type = "text";
            valInp.placeholder = field.valPlaceholder || "Value";
            valInp.value = rowData.v;
            if (datalistId) valInp.setAttribute("list", datalistId);
            valInp.addEventListener("input", () => {
              rowData.v = valInp.value;
              commitRows();
            });

            const delBtn = document.createElement("button");
            delBtn.type = "button";
            delBtn.className = "btn ghost";
            delBtn.textContent = "Remove";
            delBtn.addEventListener("click", () => {
              rows.splice(idx, 1);
              commitRows();
              drawRows();
            });

            rowEl.appendChild(keyInp);
            rowEl.appendChild(arrow);
            rowEl.appendChild(valInp);
            rowEl.appendChild(delBtn);
            rowsHost.appendChild(rowEl);
          });
        };

        drawRows();
        editor.appendChild(rowsHost);

        const actions = document.createElement("div");
        actions.className = "kv-actions";
        const addBtn = document.createElement("button");
        addBtn.type = "button";
        addBtn.className = "btn";
        addBtn.textContent = "+ " + (field.addLabel || "Add entry");
        addBtn.addEventListener("click", () => {
          rows.push({ k: "", v: "" });
          drawRows();
          const inputs = rowsHost.querySelectorAll('input[type="text"]');
          if (inputs.length >= 2) inputs[inputs.length - 2].focus();
        });
        actions.appendChild(addBtn);

        if (field.type === "json-kv") {
          const rawBtn = document.createElement("button");
          rawBtn.type = "button";
          rawBtn.className = "mini-link";
          rawBtn.textContent = "Edit raw JSON";
          rawBtn.addEventListener("click", () => {
            rawJsonFields.add(field.key);
            renderSections();
          });
          actions.appendChild(rawBtn);
        }

        editor.appendChild(actions);
        wrap.appendChild(editor);
      }
    } else if (field.type === "effort-map") {
      const editor = document.createElement("div");
      editor.className = "kv-editor";
      const obj =
        currentVal && typeof currentVal === "object" && !Array.isArray(currentVal) ? currentVal : {};
      const rows = Object.entries(obj).map(([k, v]) => ({
        k,
        efforts: new Set(Array.isArray(v) ? v : []),
      }));
      const datalistId = "effort-models-dl";
      const dl = document.createElement("datalist");
      dl.id = datalistId;
      for (const id of getKnownModelSuggestions()) {
        const opt = document.createElement("option");
        opt.value = id;
        dl.appendChild(opt);
      }
      editor.appendChild(dl);

      const commitEffortRows = () => {
        const next = {};
        for (const r of rows) {
          const k = r.k.trim();
          if (!k) continue;
          const ordered = ["off", "low", "medium", "high", "xhigh", "max"].filter((lvl) =>
            r.efforts.has(lvl),
          );
          if (ordered.length > 0) next[k] = ordered;
        }
        draft[field.key] = next;
        setDirty(true);
      };

      const rowsHost = document.createElement("div");
      rowsHost.className = "kv-editor";

      const drawEffortRows = () => {
        rowsHost.innerHTML = "";
        if (rows.length === 0) {
          rowsHost.style.display = "none";
          return;
        }
        rowsHost.style.display = "flex";
        rows.forEach((rowData, idx) => {
          const rowEl = document.createElement("div");
          rowEl.className = "kv-row effort-row";

          const keyInp = document.createElement("input");
          keyInp.type = "text";
          keyInp.placeholder = field.keyPlaceholder || "Model ID";
          keyInp.value = rowData.k;
          keyInp.setAttribute("list", datalistId);
          keyInp.addEventListener("input", () => {
            rowData.k = keyInp.value;
            commitEffortRows();
          });

          const checks = document.createElement("div");
          checks.style.display = "flex";
          checks.style.flexWrap = "wrap";
          checks.style.gap = "10px";
          for (const lvl of ["off", "low", "medium", "high", "xhigh", "max"]) {
            const lbl = document.createElement("label");
            lbl.className = "toggle-row";
            lbl.style.fontWeight = "500";
            lbl.style.cursor = "pointer";
            const cb = document.createElement("input");
            cb.type = "checkbox";
            cb.checked = rowData.efforts.has(lvl);
            cb.addEventListener("change", () => {
              if (cb.checked) rowData.efforts.add(lvl);
              else rowData.efforts.delete(lvl);
              commitEffortRows();
            });
            lbl.appendChild(cb);
            lbl.appendChild(document.createTextNode(lvl));
            checks.appendChild(lbl);
          }

          const delBtn = document.createElement("button");
          delBtn.type = "button";
          delBtn.className = "btn ghost";
          delBtn.textContent = "Remove";
          delBtn.addEventListener("click", () => {
            rows.splice(idx, 1);
            commitEffortRows();
            drawEffortRows();
          });

          rowEl.appendChild(keyInp);
          rowEl.appendChild(checks);
          rowEl.appendChild(delBtn);
          rowsHost.appendChild(rowEl);
        });
      };

      drawEffortRows();
      editor.appendChild(rowsHost);

      const addBtn = document.createElement("button");
      addBtn.type = "button";
      addBtn.className = "btn";
      addBtn.style.alignSelf = "flex-start";
      addBtn.textContent = "+ " + (field.addLabel || "Add override");
      addBtn.addEventListener("click", () => {
        rows.push({ k: "", efforts: new Set(["low", "medium", "high"]) });
        drawEffortRows();
      });
      editor.appendChild(addBtn);
      wrap.appendChild(editor);
    } else if (field.type === "json" || field.type === "multiline-list") {
      const ta = document.createElement("textarea");
      ta.id = "field-" + field.key;
      ta.placeholder = field.placeholder || "";
      ta.value = formatForInput(field, currentVal);
      ta.addEventListener("input", () => {
        if (field.type === "multiline-list") {
          draft[field.key] = ta.value
            .split(/[,\\r\\n]+/)
            .map((s) => s.trim())
            .filter((s) => s.length > 0);
        } else if (ta.value.trim() === "") {
          delete draft[field.key];
        } else {
          draft[field.key] = ta.value;
        }
        setDirty(true);
      });
      wrap.appendChild(ta);
    } else {
      const input = document.createElement("input");
      input.type = field.type === "number" ? "number" : "text";
      if (field.step) input.step = field.step;
      input.id = "field-" + field.key;
      const defaultHint =
        field.key === "dataDir" && serverState ? serverState.defaultDataDir : field.placeholder || "";
      input.placeholder = effectiveFallback !== undefined ? String(effectiveFallback) : defaultHint;
      input.value = formatForInput(field, currentVal);
      input.addEventListener("input", () => {
        if (field.type === "raw-text") {
          draft[field.key] = input.value;
        } else if (field.type === "list") {
          draft[field.key] = input.value
            .split(/[,\\r\\n]+/)
            .map((s) => s.trim())
            .filter((s) => s.length > 0);
        } else if (input.value.trim() === "") {
          delete draft[field.key];
        } else {
          draft[field.key] = input.value;
        }
        setDirty(true);
      });
      wrap.appendChild(input);
    }

    return wrap;
  }

  async function runGetModels() {
    const statusEl = document.getElementById("testStatus");
    const getButtons = Array.from(document.querySelectorAll('[data-get-models="1"]'));
    for (const b of getButtons) {
      b.disabled = true;
      b.textContent = "Loading...";
    }
    if (statusEl) {
      statusEl.className = "test-status";
      statusEl.textContent = "Fetching live models from provider...";
    }
    try {
      const res = await api("/api/test-connection", {
        method: "POST",
        body: JSON.stringify({ scope: activeScope, draft }),
      });
      fetchedModels = res.models || [];
      const enrichNote =
        res.enrichedCount > 0
          ? " (" + res.enrichedCount + " enriched with models.dev details)"
          : "";
      lastTestStatus = {
        kind: "ok",
        text:
          "Loaded " +
          fetchedModels.length +
          " live models in " +
          res.latencyMs +
          " ms" +
          enrichNote +
          ".",
      };
      renderSections();
    } catch (err) {
      lastTestStatus = { kind: "err", text: err.message };
      if (statusEl) {
        statusEl.className = "test-status err";
        statusEl.textContent = err.message;
      } else {
        showBanner("err", err.message);
      }
      for (const b of getButtons) {
        b.disabled = false;
        b.textContent = "Get models";
      }
    }
  }

  async function runModelTest() {
    const statusEl = document.getElementById("testStatus");
    const testBtn = document.getElementById("testModelBtn");
    if (testBtn) {
      testBtn.disabled = true;
      testBtn.textContent = "Testing...";
    }
    if (statusEl) {
      statusEl.className = "test-status";
      statusEl.textContent = "Testing selected model...";
    }
    try {
      const res = await api("/api/test-model", {
        method: "POST",
        body: JSON.stringify({ scope: activeScope, draft }),
      });
      const preview = res.replyPreview ? ' ("' + res.replyPreview + '")' : "";
      lastTestStatus = {
        kind: "ok",
        text: "Test passed! " + res.model + " replied in " + res.latencyMs + " ms" + preview + ".",
      };
      if (statusEl) {
        statusEl.className = "test-status ok";
        statusEl.textContent = lastTestStatus.text;
      }
    } catch (err) {
      lastTestStatus = { kind: "err", text: err.message };
      if (statusEl) {
        statusEl.className = "test-status err";
        statusEl.textContent = err.message;
      } else {
        showBanner("err", err.message);
      }
    } finally {
      if (testBtn) {
        testBtn.disabled = false;
        testBtn.textContent = "Test";
      }
    }
  }

  function switchScope(nextScope) {
    if (nextScope === activeScope) return;
    if (dirty && !window.confirm("Switch save location and discard unsaved edits?")) return;
    activeScope = nextScope;
    loadDraftFromScope();
    updateScopeChrome();
    renderSections();
    clearBanner();
  }

  scopePersonalBtn.addEventListener("click", () => switchScope("personal"));
  scopeProjectBtn.addEventListener("click", () => switchScope("project"));

  document.querySelectorAll(".nav-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeTab = btn.dataset.tab;
      searchQuery = "";
      searchInput.value = "";
      document.querySelectorAll(".nav-btn").forEach((b) => b.classList.toggle("active", b === btn));
      renderSections();
    });
  });

  searchInput.addEventListener("input", () => {
    searchQuery = searchInput.value;
    renderSections();
  });

  function toSavedModelMeta(modelObj) {
    if (!modelObj) return null;
    const meta = {};
    if (modelObj.name && modelObj.name !== modelObj.id) meta.name = modelObj.name;
    if (typeof modelObj.contextLength === "number" && modelObj.contextLength > 0) {
      meta.contextLength = Math.floor(modelObj.contextLength);
    }
    if (typeof modelObj.inputLimit === "number" && modelObj.inputLimit > 0) {
      meta.inputLimit = Math.floor(modelObj.inputLimit);
    }
    if (typeof modelObj.maxOutputTokens === "number" && modelObj.maxOutputTokens > 0) {
      meta.maxOutputTokens = Math.floor(modelObj.maxOutputTokens);
    }
    if (typeof modelObj.reasoning === "boolean") {
      meta.reasoning = modelObj.reasoning;
    }
    if (Array.isArray(modelObj.supportedEfforts) && modelObj.supportedEfforts.length > 0) {
      meta.supportedEfforts = modelObj.supportedEfforts;
    }
    if (typeof modelObj.attachment === "boolean") meta.attachment = modelObj.attachment;
    if (typeof modelObj.toolCall === "boolean") meta.toolCall = modelObj.toolCall;
    if (typeof modelObj.structuredOutput === "boolean") meta.structuredOutput = modelObj.structuredOutput;
    if (typeof modelObj.temperature === "boolean") meta.temperature = modelObj.temperature;
    if (Array.isArray(modelObj.inputModalities) && modelObj.inputModalities.length > 0) {
      meta.inputModalities = modelObj.inputModalities;
    }
    if (Array.isArray(modelObj.outputModalities) && modelObj.outputModalities.length > 0) {
      meta.outputModalities = modelObj.outputModalities;
    }
    if (typeof modelObj.supportsImages === "boolean") {
      meta.supportsImages = modelObj.supportsImages;
    }
    if (modelObj.maxTokensField === "max_tokens" || modelObj.maxTokensField === "max_completion_tokens") {
      meta.maxTokensField = modelObj.maxTokensField;
    }
    if (modelObj.cost && typeof modelObj.cost === "object" && Object.keys(modelObj.cost).length > 0) {
      meta.cost = modelObj.cost;
    }
    return Object.keys(meta).length > 0 ? meta : null;
  }

  function getActiveCandidateModels() {
    if (fetchedModels.length > 0) return fetchedModels;
    const providers = (providerCatalog && providerCatalog.providers) || [];
    const selectedProvider = providers.find((p) => p.id === selectedProviderId);
    return selectedProvider && Array.isArray(selectedProvider.models) ? selectedProvider.models : [];
  }

  async function saveConfigWithMode(mode) {
    if (hasRunningAgents()) {
      showBanner("err", "Settings cannot be changed while agents are running. Stop running agents first.");
      return;
    }
    const effectiveModel =
      draft.model !== undefined && String(draft.model).trim().length > 0
        ? String(draft.model).trim()
        : getInheritedFallback("model")
          ? String(getInheritedFallback("model")).trim()
          : "";
    const candidates = getActiveCandidateModels();

    const isAdv = activeTab === "advanced";
    const isSetupOverwrite = mode === "selected" || mode === "all";
    const resolveForSave = (id) =>
      isAdv ? resolveAdvancedModelDetails(id) : findModelDetails(id, candidates);

    let payloadToSave = draft;

    if (isSetupOverwrite) {
      const scopeName = activeScope === "personal" ? "Personal" : "Project";
      const tabName = isAdv ? "Advanced Setup" : "Simple Setup";
      if (
        !window.confirm(
          "Saving from " +
            tabName +
            " will replace your current provider and model settings in " +
            scopeName +
            " settings (Harness and Protocol settings will be kept). Continue?",
        )
      ) {
        return;
      }
      const SETUP_REPLACED_KEYS = new Set([
        "baseUrl",
        "apiKey",
        "apiStyle",
        "model",
        "reasoningEffort",
        "availableModels",
        "modelCatalog",
        "apiKeyHeader",
        "apiKeyPrefix",
        "apiKeyQueryParam",
        "extraHeaders",
        "sessionIdHeaders",
        "serviceTier",
        "providerRouting",
        "extraBody",
      ]);
      const fresh = {};
      // Keep Harness Settings, Protocol Settings, and other non-setup values intact
      for (const [k, v] of Object.entries(draft)) {
        if (!SETUP_REPLACED_KEYS.has(k)) fresh[k] = v;
      }
      const copyIfPresent = (k) => {
        if (draft[k] !== undefined) fresh[k] = draft[k];
      };
      for (const k of ["baseUrl", "apiKey", "apiStyle", "model", "reasoningEffort"]) {
        copyIfPresent(k);
      }
      if (isAdv) {
        for (const f of ADVANCED_AUTH_FIELDS) {
          copyIfPresent(f.key);
        }
      }

      const personalVals =
        activeScope === "project" && serverState && serverState.scopes.personal.values
          ? serverState.scopes.personal.values
          : null;
      const personalHasCatalog =
        personalVals &&
        personalVals.modelCatalog &&
        typeof personalVals.modelCatalog === "object" &&
        Object.keys(personalVals.modelCatalog).length > 0;

      if (mode === "selected") {
        if (!effectiveModel) {
          showBanner("err", "Pick or enter a model before saving only the selected model.");
          return;
        }
        fresh.model = effectiveModel;
        fresh.availableModels = [effectiveModel];
        const info = resolveForSave(effectiveModel);
        const meta = toSavedModelMeta(info);
        if (meta) {
          fresh.modelCatalog = { [effectiveModel]: meta };
        } else if (personalHasCatalog) {
          fresh.modelCatalog = {};
        }
      } else {
        const personalAvail = personalVals ? personalVals.availableModels : undefined;
        const hasPersonalAvail =
          (Array.isArray(personalAvail) && personalAvail.length > 0) ||
          (typeof personalAvail === "string" && personalAvail.trim().length > 0);
        if (hasPersonalAvail) {
          fresh.availableModels = [];
        }
        const catalogMap = {};
        if (!isAdv || advUseModelsDev) {
          for (const m of candidates) {
            const meta = toSavedModelMeta(m);
            if (meta) catalogMap[m.id] = meta;
          }
        }
        if (effectiveModel && (!catalogMap[effectiveModel] || (isAdv && advModelsDevOverrideId))) {
          const meta = toSavedModelMeta(resolveForSave(effectiveModel));
          if (meta) catalogMap[effectiveModel] = meta;
        }
        if (Object.keys(catalogMap).length > 0) {
          fresh.modelCatalog = catalogMap;
        } else if (personalHasCatalog) {
          fresh.modelCatalog = {};
        }
      }
      payloadToSave = fresh;
    }

    saveBtn.disabled = true;
    const onlyBtn = document.getElementById("saveOnlyModelBtn");
    const allBtn = document.getElementById("saveAllModelsBtn");
    if (onlyBtn) onlyBtn.disabled = true;
    if (allBtn) allBtn.disabled = true;
    clearBanner();
    try {
      serverState = await api("/api/config", {
        method: "POST",
        body: JSON.stringify({ scope: activeScope, values: payloadToSave }),
      });
      runningAgents = serverState.runningAgents || [];
      loadDraftFromScope();
      updateScopeChrome();
      renderSections();
      const scopeLabel = activeScope === "personal" ? "Personal" : "Project";
      const modeNote =
        mode === "selected"
          ? " (only selected model: " + effectiveModel + ")"
          : mode === "all"
            ? " (all provider models)"
            : "";
      showBanner("ok", "Saved to " + scopeLabel + " settings" + modeNote + ".");
    } catch (err) {
      showBanner("err", err.message);
      refreshRunningAgents();
    } finally {
      updateRunningAgentsUi();
    }
  }

  saveBtn.addEventListener("click", () => saveConfigWithMode("default"));

  closeBtn.addEventListener("click", async () => {
    if (dirty && !window.confirm("You have unsaved changes. Close the settings helper anyway?")) return;
    try {
      await api("/api/shutdown", { method: "POST", body: "{}" });
    } catch {
      // Server may close before responding.
    }
    document.body.innerHTML =
      '<div class="closed-screen"><h2>Settings helper closed</h2><p style="color:var(--muted)">Your local settings helper has stopped. You can close this browser tab.</p></div>';
  });

  async function init() {
    try {
      serverState = await api("/api/config");
      runningAgents = serverState.runningAgents || [];
      activeScope = serverState.defaultScope || "personal";
      loadDraftFromScope();
      updateScopeChrome();
      renderSections();
      loadProviderCatalog(false);
      window.addEventListener("focus", refreshRunningAgents);
      setInterval(refreshRunningAgents, 3000);
    } catch (err) {
      showBanner("err", "Could not load settings: " + err.message);
    }
  }

  init();
})();
</script>
</body>
</html>`;
}

export async function startConfigUiServer(options: ConfigUiOptions = {}): Promise<ConfigUiServer> {
  const projectDir = options.projectDir ?? projectRoot();
  const userDir = options.userDir ?? userConfigDir();
  const runningAgentsDir = options.runningAgentsDir ?? path.join(userDir, "running");
  const env = options.env ?? process.env;
  const providerCatalogUrl = options.providerCatalogUrl ?? MODELS_DEV_URL;
  const requestedPort = options.port ?? 0;
  const token = crypto.randomBytes(24).toString("hex");
  const html = renderHtml(token);
  let cachedCatalog: ProviderCatalogResponse | undefined;

  let closed = false;
  let resolveClosed: () => void = () => {};
  const closedPromise = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  const sockets = new Set<import("node:net").Socket>();

  const server = http.createServer(async (request, response) => {
    const address = server.address();
    const listeningPort = typeof address === "object" && address !== null ? address.port : requestedPort;

    if (!isAllowedHost(request.headers.host, listeningPort)) {
      sendJson(response, 403, { error: "Forbidden host." });
      return;
    }

    const pathname = (request.url ?? "/").split("?")[0] ?? "/";

    if (request.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
      response.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      response.end(html);
      return;
    }

    if (pathname.startsWith("/api/")) {
      const providedToken = request.headers["x-pocket-harness-token"];
      if (typeof providedToken !== "string" || providedToken !== token) {
        sendJson(response, 403, { error: "Invalid session token." });
        return;
      }

      if (request.method === "GET" && pathname === "/api/config") {
        sendJson(response, 200, await buildState(projectDir, userDir, env, runningAgentsDir));
        return;
      }

      if (request.method === "GET" && pathname === "/api/running-agents") {
        try {
          sendJson(response, 200, { runningAgents: await listRunningAgents(runningAgentsDir) });
        } catch (error) {
          sendJson(response, 503, {
            error: `Could not inspect running agents: ${error instanceof Error ? error.message : String(error)}`,
          });
        }
        return;
      }

      if (request.method === "GET" && pathname === "/api/providers") {
        const refresh = (request.url ?? "").includes("refresh=1");
        if (!cachedCatalog || refresh) {
          cachedCatalog = await fetchProviderCatalog(providerCatalogUrl);
        }
        sendJson(response, 200, cachedCatalog);
        return;
      }

      if (request.method === "POST" && pathname === "/api/config") {
        let body: unknown;
        try {
          body = await readJsonBody(request);
        } catch (error) {
          sendJson(response, 400, { error: error instanceof Error ? error.message : "Invalid JSON." });
          return;
        }
        if (!isPlainObject(body)) {
          sendJson(response, 400, { error: "Request body must be a JSON object." });
          return;
        }
        const scope = body.scope;
        if (scope !== "personal" && scope !== "project") {
          sendJson(response, 400, { error: "Scope must be personal or project." });
          return;
        }
        if (!isPlainObject(body.values)) {
          sendJson(response, 400, { error: "Values must be a JSON object." });
          return;
        }
        const { sanitized, errors } = validateAndSanitizePatch(body.values);
        if (errors.length > 0) {
          sendJson(response, 400, { error: errors.join(" ") });
          return;
        }

        const targetPath = path.join(scope === "personal" ? userDir : projectDir, "config.json");
        try {
          const guarded = await runIfNoRunningAgents(runningAgentsDir, () => {
            const existing = readJsonFile(targetPath);
            if (existing.issue) {
              return { status: 409 as const, error: `Refusing to overwrite malformed settings file: ${existing.issue}` };
            }
            const merged: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(existing.data)) {
              if (!KNOWN_KEY_SET.has(k)) merged[k] = v;
            }
            for (const [k, v] of Object.entries(sanitized)) {
              merged[k] = v;
            }
            writeFileAtomic(targetPath, `${JSON.stringify(merged, null, 2)}\n`);
            return { status: 200 as const };
          });
          if (!guarded.ok) {
            sendJson(response, 409, {
              error: `Settings cannot be changed while ${guarded.runningAgents.length} agent${guarded.runningAgents.length === 1 ? " is" : "s are"} running. Stop running agents first.`,
              runningAgents: guarded.runningAgents,
            });
            return;
          }
          if (guarded.value.status !== 200) {
            sendJson(response, guarded.value.status, { error: guarded.value.error });
            return;
          }
        } catch (error) {
          sendJson(response, 500, {
            error: `Could not save settings: ${error instanceof Error ? error.message : String(error)}`,
          });
          return;
        }

        sendJson(response, 200, await buildState(projectDir, userDir, env, runningAgentsDir));
        return;
      }

      if (request.method === "POST" && pathname === "/api/clear-dotenv-override") {
        let body: unknown;
        try {
          body = await readJsonBody(request);
        } catch (error) {
          sendJson(response, 400, { error: error instanceof Error ? error.message : "Invalid JSON." });
          return;
        }
        if (!isPlainObject(body)) {
          sendJson(response, 400, { error: "Request body must be a JSON object." });
          return;
        }
        const scope = body.scope;
        const key = body.key;
        if ((scope !== "personal" && scope !== "project") || typeof key !== "string" || !KNOWN_KEY_SET.has(key)) {
          sendJson(response, 400, { error: "Invalid override target." });
          return;
        }
        const dotEnvPath = path.join(scope === "personal" ? userDir : projectDir, ".env");
        try {
          const guarded = await runIfNoRunningAgents(runningAgentsDir, () => {
            removeDotEnvKey(dotEnvPath, envKeyFor(key));
          });
          if (!guarded.ok) {
            sendJson(response, 409, {
              error: `Settings cannot be changed while ${guarded.runningAgents.length} agent${guarded.runningAgents.length === 1 ? " is" : "s are"} running. Stop running agents first.`,
              runningAgents: guarded.runningAgents,
            });
            return;
          }
        } catch (error) {
          sendJson(response, 500, {
            error: `Could not update .env: ${error instanceof Error ? error.message : String(error)}`,
          });
          return;
        }
        sendJson(response, 200, await buildState(projectDir, userDir, env, runningAgentsDir));
        return;
      }

      if (request.method === "POST" && (pathname === "/api/test-connection" || pathname === "/api/test-model")) {
        let body: unknown;
        try {
          body = await readJsonBody(request);
        } catch (error) {
          sendJson(response, 400, { error: error instanceof Error ? error.message : "Invalid JSON." });
          return;
        }
        if (!isPlainObject(body)) {
          sendJson(response, 400, { error: "Missing config to test." });
          return;
        }
        let candidateConfig: Record<string, unknown>;
        if ((body.scope === "personal" || body.scope === "project") && isPlainObject(body.draft)) {
          const { sanitized, errors } = validateAndSanitizePatch(body.draft);
          if (errors.length > 0) {
            sendJson(response, 400, { error: errors.join(" ") });
            return;
          }
          const personalJsonFile = readJsonFile(path.join(userDir, "config.json"));
          const projectJsonFile = readJsonFile(path.join(projectDir, "config.json"));
          const personalDotEnv = parseDotEnvFile(path.join(userDir, ".env"));
          const projectDotEnv = parseDotEnvFile(path.join(projectDir, ".env"));
          const effectivePersonal = body.scope === "personal" ? sanitized : personalJsonFile.data;
          const effectiveProject = body.scope === "project" ? sanitized : projectJsonFile.data;
          candidateConfig = {};
          for (const key of ALL_CONFIG_KEYS) {
            const resolved = resolveRawKeyValue(
              key,
              env,
              projectDotEnv,
              personalDotEnv,
              effectiveProject,
              effectivePersonal,
            );
            if (resolved.value !== undefined) {
              candidateConfig[key] = normalizeEffectiveValue(key, resolved.value, resolved.fromEnvString);
            }
          }
        } else if (isPlainObject(body.config)) {
          candidateConfig = body.config;
        } else {
          sendJson(response, 400, { error: "Missing config to test." });
          return;
        }
        const built = buildTestConfig(candidateConfig);
        if (built.error || !built.config) {
          sendJson(response, 400, { error: built.error ?? "Invalid configuration." });
          return;
        }

        if (pathname === "/api/test-model") {
          if (built.config.model.length === 0) {
            sendJson(response, 400, { error: "Select or enter a model before running a test." });
            return;
          }
          const started = Date.now();
          const testConfig: HarnessConfig = {
            ...built.config,
            requestRetries: 0,
            maxTokens: built.config.maxTokens ?? 128,
            requestTimeoutMs: Math.min(built.config.requestTimeoutMs, 30_000),
          };
          try {
            const result = await streamChatCompletion(
              testConfig,
              [{ role: "user", content: "Reply with OK." }],
              [],
              AbortSignal.timeout(30_000),
              () => {},
            );
            const replyPreview = result.content.trim().replace(/\s+/gu, " ").slice(0, 120);
            sendJson(response, 200, {
              ok: true,
              model: testConfig.model,
              latencyMs: Date.now() - started,
              replyPreview,
            });
          } catch (error) {
            sendJson(response, 502, {
              error: error instanceof Error ? error.message : String(error),
            });
          }
          return;
        }

        const started = Date.now();
        let lastError: string | undefined;
        // Always fetch the full live model list for "Get models", ignoring any saved availableModels or old modelCatalog.
        const {
          availableModels: _ignoredAvailableModels,
          modelCatalog: _ignoredModelCatalog,
          ...unrestrictedConfig
        } = built.config;
        const catalog = new ModelCatalog(
          unrestrictedConfig,
          (msg) => {
            lastError = msg;
          },
          2000,
        );
        const models: CatalogModel[] = await catalog.ensureLoaded();
        if (!catalog.hasLiveModels()) {
          sendJson(response, 502, {
            error: lastError ?? "Could not reach the provider's model catalog.",
          });
          return;
        }
        if (!cachedCatalog) {
          cachedCatalog = await fetchProviderCatalog(providerCatalogUrl);
        }
        const enriched = enrichModelsWithCatalog(models, cachedCatalog, built.config.baseUrl);
        sendJson(response, 200, {
          ok: true,
          latencyMs: Date.now() - started,
          models: enriched.models,
          enrichedCount: enriched.enrichedCount,
        });
        return;
      }

      if (request.method === "POST" && pathname === "/api/shutdown") {
        sendJson(response, 200, { ok: true });
        setImmediate(() => {
          void close();
        });
        return;
      }
    }

    sendJson(response, 404, { error: "Not found." });
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      for (const socket of sockets) socket.destroy();
    });
    resolveClosed();
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : requestedPort;
  const url = `http://127.0.0.1:${port}/`;

  options.onReady?.({ url, port, token });

  return {
    url,
    port,
    token,
    close,
    waitUntilClosed: () => closedPromise,
  };
}

export async function runConfigUi(options: ConfigUiOptions = {}): Promise<void> {
  const handle = await startConfigUiServer(options);
  process.stdout.write(`${APP_TITLE} settings helper running at ${handle.url}\n`);
  process.stdout.write("Press Ctrl+C here or click 'Close helper' in the page when finished.\n");

  if (options.open !== false) {
    openBrowser(handle.url);
  }

  const onSignal = (): void => {
    void handle.close();
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    await handle.waitUntilClosed();
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}
