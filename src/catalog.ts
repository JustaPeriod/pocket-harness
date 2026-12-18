import type { ApiStyle, HarnessConfig, ReasoningEffort } from "./config.js";
import { REASONING_EFFORTS, parseModelReasoningEffort } from "./config.js";
import { providerRequestHeaders, providerUrl } from "./llm.js";

export interface CatalogModel {
  id: string;
  name: string;
  contextLength?: number;
  maxOutputTokens?: number;
  supportedEfforts?: ReasoningEffort[];
}

const MAX_ADVERTISED_MODELS = 256;
const CATALOG_TIMEOUT_MS = 15_000;

function supportsApi(record: Record<string, unknown>, apiStyle: ApiStyle): boolean {
  const endpoints = record.supported_endpoints;
  if (!Array.isArray(endpoints) || endpoints.length === 0) return true;
  const wanted = apiStyle === "responses" ? "responses" : "chat/completions";
  return endpoints.some((entry) => {
    if (typeof entry !== "string") return false;
    return entry.replace(/^\//u, "").trim().toLowerCase() === wanted;
  });
}

function positiveInteger(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  return Math.floor(value);
}

function extractEffortNames(value: unknown): ReasoningEffort[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const efforts: ReasoningEffort[] = [];
  for (const entry of value) {
    let raw: unknown = entry;
    if (isRecord(entry)) {
      raw = entry.value ?? entry.id ?? entry.effort ?? entry.name ?? entry.level;
    }
    const effort = parseModelReasoningEffort(raw);
    if (effort !== undefined && !efforts.includes(effort)) efforts.push(effort);
  }
  if (efforts.length === 0) return undefined;
  return REASONING_EFFORTS.filter((effort) => efforts.includes(effort));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseSupportedEfforts(record: Record<string, unknown>): ReasoningEffort[] | undefined {
  const containers: Array<Record<string, unknown>> = [record];
  for (const key of ["thinking", "reasoning", "capabilities", "compat", "limits"]) {
    const nested = record[key];
    if (isRecord(nested)) containers.push(nested);
  }
  const keys = [
    "supported_reasoning_efforts",
    "supported_efforts",
    "reasoning_efforts",
    "reasoningEfforts",
    "effort_levels",
    "efforts",
    "supported_effort_levels",
    "thinking_efforts",
    "levels",
  ];
  for (const container of containers) {
    for (const key of keys) {
      const parsed = extractEffortNames(container[key]);
      if (parsed !== undefined) return parsed;
    }
    if (Array.isArray(container)) {
      continue;
    }
  }
  const thinking = record.thinking;
  if (isRecord(thinking)) {
    for (const key of ["efforts", "levels", "supported_efforts"]) {
      const parsed = extractEffortNames(thinking[key]);
      if (parsed !== undefined) return parsed;
    }
  }
  const capabilities = record.capabilities;
  if (isRecord(capabilities) && capabilities.reasoning === false) {
    return ["off"];
  }
  const compat = record.compat;
  if (isRecord(compat) && compat.supportsReasoningEffort === false) {
    return ["off"];
  }
  if (record.reasoning === false || record.supports_reasoning === false) {
    return ["off"];
  }
  return undefined;
}

function parseModel(entry: unknown, apiStyle: ApiStyle = "chat"): CatalogModel | undefined {
  if (typeof entry === "string" && entry.trim().length > 0) {
    return { id: entry.trim(), name: entry.trim() };
  }
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return undefined;
  const record = entry as Record<string, unknown>;
  const id =
    typeof record.id === "string" && record.id.trim().length > 0
      ? record.id.trim()
      : typeof record.model === "string" && record.model.trim().length > 0
        ? record.model.trim()
        : undefined;
  if (id === undefined || !supportsApi(record, apiStyle)) return undefined;
  const name =
    typeof record.name === "string" && record.name.trim().length > 0 ? record.name.trim() : id;
  const rawContext =
    typeof record.context_length === "number"
      ? record.context_length
      : typeof record.context_window === "number"
        ? record.context_window
        : undefined;
  const contextLength =
    rawContext !== undefined && Number.isFinite(rawContext) && rawContext > 0
      ? Math.floor(rawContext)
      : undefined;
  const limits =
    record.limits !== null && typeof record.limits === "object"
      ? (record.limits as Record<string, unknown>)
      : undefined;
  const topProvider =
    record.top_provider !== null && typeof record.top_provider === "object"
      ? (record.top_provider as Record<string, unknown>)
      : undefined;
  const maxOutputTokens =
    positiveInteger(record.max_output_tokens) ??
    positiveInteger(record.max_completion_tokens) ??
    positiveInteger(record.max_tokens) ??
    positiveInteger(record.output_tokens) ??
    positiveInteger(limits?.max_output) ??
    positiveInteger(limits?.output) ??
    positiveInteger(limits?.max_output_tokens) ??
    positiveInteger(topProvider?.max_completion_tokens);
  const supportedEfforts = parseSupportedEfforts(record);
  return {
    id,
    name,
    ...(contextLength === undefined ? {} : { contextLength }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    ...(supportedEfforts === undefined ? {} : { supportedEfforts }),
  };
}

function collectEntries(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload;
  if (payload === null || typeof payload !== "object") return [];
  const record = payload as Record<string, unknown>;
  if (Array.isArray(record.data)) return record.data;
  if (Array.isArray(record.models)) return record.models;
  return [];
}

export interface ModelMetadataTarget {
  model: string;
  contextWindow?: number;
  maxOutputTokens?: number;
}

export function applyModelMetadata(
  target: ModelMetadataTarget,
  config: HarnessConfig,
  models: readonly CatalogModel[],
): void {
  const model = models.find((candidate) => candidate.id === target.model);
  if (config.contextWindow !== undefined) {
    target.contextWindow = config.contextWindow;
  } else if (model?.contextLength !== undefined) {
    target.contextWindow = model.contextLength;
  } else {
    target.contextWindow = undefined;
  }
  target.maxOutputTokens = model?.maxOutputTokens;
}

export interface CatalogLookup {
  ensureLoaded(): Promise<CatalogModel[]>;
  hasLiveModels(): boolean;
}

export class ModelCatalog implements CatalogLookup {
  private models: CatalogModel[] | undefined;
  private pending: Promise<CatalogModel[]> | undefined;
  private live = false;

  constructor(
    private readonly config: HarnessConfig,
    private readonly log?: (message: string) => void,
  ) {}

  hasLiveModels(): boolean {
    return this.live;
  }

  private fallbackModels(): CatalogModel[] {
    return this.config.model.length > 0
      ? [{ id: this.config.model, name: this.config.model }]
      : [];
  }

  private normalizeModels(models: CatalogModel[]): CatalogModel[] {
    const configured = this.config.model;
    const ordered = [...models];
    const configuredIndex = ordered.findIndex((model) => model.id === configured);
    if (configuredIndex > 0) {
      const [match] = ordered.splice(configuredIndex, 1);
      if (match !== undefined) ordered.unshift(match);
    } else if (configuredIndex < 0 && configured.length > 0) {
      ordered.unshift({ id: configured, name: configured });
    }
    return ordered.slice(0, MAX_ADVERTISED_MODELS);
  }

  private async fetchModels(): Promise<CatalogModel[]> {
    const endpoint = providerUrl(
      this.config,
      `${this.config.baseUrl.replace(/\/+$/u, "")}/models`,
    );
    const headers = providerRequestHeaders(this.config, "application/json");
    const response = await fetch(endpoint, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
    });
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 300);
      throw new Error(`HTTP ${response.status}${detail.trim().length > 0 ? `: ${detail.trim()}` : ""}`);
    }
    const payload: unknown = await response.json();
    const models: CatalogModel[] = [];
    const seen = new Set<string>();
    for (const entry of collectEntries(payload)) {
      const model = parseModel(entry, this.config.apiStyle ?? "chat");
      if (model === undefined || seen.has(model.id)) continue;
      seen.add(model.id);
      models.push(model);
      if (models.length >= MAX_ADVERTISED_MODELS) break;
    }
    if (models.length === 0) {
      throw new Error("The endpoint returned no chat-completions models.");
    }
    return this.normalizeModels(models);
  }

  async ensureLoaded(): Promise<CatalogModel[]> {
    if (this.models !== undefined) return this.models;
    if (this.pending === undefined) {
      this.pending = this.fetchModels()
        .then((models) => {
          this.models = models;
          this.live = true;
          this.pending = undefined;
          return models;
        })
        .catch((error: unknown) => {
          this.pending = undefined;
          const message = error instanceof Error ? error.message : String(error);
          this.log?.(`Could not load the model catalog: ${message}. Using the configured model only.`);
          this.models = this.fallbackModels();
          this.live = false;
          return this.models;
        });
    }
    return this.pending;
  }
}
