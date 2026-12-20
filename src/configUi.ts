import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";

import { ModelCatalog, type CatalogModel } from "./catalog.js";
import { renderHtml } from "./configUiPage.js";
import { streamChatCompletion } from "./llm.js";
import {
  MAX_TIMER_DELAY_MS,
  REASONING_EFFORTS,
  buildChildEnv,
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
  checkNumber("requestTimeoutMs", { integer: true, min: 1000, max: MAX_TIMER_DELAY_MS });
  checkNumber("shellTimeoutMs", { integer: true, min: 1000, max: MAX_TIMER_DELAY_MS });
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
        env: buildChildEnv(process.env),
      });
    } else if (process.platform === "darwin") {
      child = spawn("open", [url], {
        detached: true,
        stdio: "ignore",
        env: buildChildEnv(process.env),
      });
    } else {
      child = spawn("xdg-open", [url], {
        detached: true,
        stdio: "ignore",
        env: buildChildEnv(process.env),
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
            if (!msg.startsWith("Performance:")) lastError = msg;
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
