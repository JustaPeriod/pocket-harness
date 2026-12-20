import type {
  ApiStyle,
  HarnessConfig,
  ReasoningEffort,
  SavedModelCost,
  SavedModelMetadata,
} from "./config.js";
import { REASONING_EFFORTS, parseModelReasoningEffort } from "./config.js";
import { providerRequestHeaders, providerUrl } from "./llm.js";

export interface CatalogModel {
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

const MAX_ADVERTISED_MODELS = 256;
const CATALOG_TIMEOUT_MS = 15_000;
const CATALOG_FAILURE_RETRY_COOLDOWN_MS = 10_000;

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
  private lastFailureAt = 0;
  private retryTimer: NodeJS.Timeout | undefined;
  private disposed = false;
  private updatedListener: ((models: CatalogModel[]) => void) | undefined;

  setUpdatedListener(listener: (models: CatalogModel[]) => void): void {
    this.updatedListener = listener;
  }

  dispose(): void {
    this.disposed = true;
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
  }

  constructor(
    private readonly config: HarnessConfig,
    private readonly log?: (message: string) => void,
    private readonly maxModels = MAX_ADVERTISED_MODELS,
  ) {}

  hasLiveModels(): boolean {
    return this.live;
  }

  private applySavedMetadata(model: CatalogModel): CatalogModel {
    const saved: SavedModelMetadata | undefined = this.config.modelCatalog?.[model.id];
    if (!saved) return model;
    const name = saved.name && saved.name.length > 0 ? saved.name : model.name;
    const contextLength = saved.contextLength ?? model.contextLength;
    const inputLimit = saved.inputLimit ?? model.inputLimit;
    const maxOutputTokens = saved.maxOutputTokens ?? model.maxOutputTokens;
    const reasoning = saved.reasoning ?? model.reasoning;
    const supportedEfforts =
      saved.supportedEfforts ??
      (saved.reasoning === false ? (["off"] as ReasoningEffort[]) : undefined) ??
      model.supportedEfforts;
    const attachment = saved.attachment ?? model.attachment;
    const toolCall = saved.toolCall ?? model.toolCall;
    const structuredOutput = saved.structuredOutput ?? model.structuredOutput;
    const temperature = saved.temperature ?? model.temperature;
    const inputModalities = saved.inputModalities ?? model.inputModalities;
    const outputModalities = saved.outputModalities ?? model.outputModalities;
    const supportsImages =
      saved.supportsImages ??
      model.supportsImages ??
      (inputModalities ? inputModalities.includes("image") : undefined);
    const cost = saved.cost ?? model.cost;
    return {
      id: model.id,
      name,
      ...(contextLength === undefined ? {} : { contextLength }),
      ...(inputLimit === undefined ? {} : { inputLimit }),
      ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
      ...(reasoning === undefined ? {} : { reasoning }),
      ...(supportedEfforts === undefined ? {} : { supportedEfforts }),
      ...(attachment === undefined ? {} : { attachment }),
      ...(toolCall === undefined ? {} : { toolCall }),
      ...(structuredOutput === undefined ? {} : { structuredOutput }),
      ...(temperature === undefined ? {} : { temperature }),
      ...(inputModalities === undefined ? {} : { inputModalities }),
      ...(outputModalities === undefined ? {} : { outputModalities }),
      ...(supportsImages === undefined ? {} : { supportsImages }),
      ...(cost === undefined ? {} : { cost }),
    };
  }

  private fallbackModels(): CatalogModel[] {
    if (this.config.availableModels && this.config.availableModels.length > 0) {
      const ids: string[] = [];
      if (this.config.model.length > 0) ids.push(this.config.model);
      for (const id of this.config.availableModels) {
        if (id.length > 0 && !ids.includes(id)) ids.push(id);
      }
      return ids
        .slice(0, this.maxModels)
        .map((id) => this.applySavedMetadata({ id, name: id }));
    }
    if (this.config.modelCatalog && Object.keys(this.config.modelCatalog).length > 0) {
      const ids: string[] = [];
      if (this.config.model.length > 0) ids.push(this.config.model);
      for (const id of Object.keys(this.config.modelCatalog)) {
        if (id.length > 0 && !ids.includes(id)) ids.push(id);
      }
      return ids
        .slice(0, this.maxModels)
        .map((id) => this.applySavedMetadata({ id, name: id }));
    }
    return this.config.model.length > 0
      ? [this.applySavedMetadata({ id: this.config.model, name: this.config.model })]
      : [];
  }

  private normalizeModels(models: CatalogModel[]): CatalogModel[] {
    const configured = this.config.model;
    if (this.config.availableModels && this.config.availableModels.length > 0) {
      const byId = new Map<string, CatalogModel>();
      for (const model of models) byId.set(model.id, model);
      const allowedIds: string[] = [];
      if (configured.length > 0) allowedIds.push(configured);
      for (const id of this.config.availableModels) {
        if (id.length > 0 && !allowedIds.includes(id)) allowedIds.push(id);
      }
      return allowedIds
        .slice(0, this.maxModels)
        .map((id) => this.applySavedMetadata(byId.get(id) ?? { id, name: id }));
    }
    const ordered = models.map((model) => this.applySavedMetadata(model));
    const configuredIndex = ordered.findIndex((model) => model.id === configured);
    if (configuredIndex > 0) {
      const [match] = ordered.splice(configuredIndex, 1);
      if (match !== undefined) ordered.unshift(match);
    } else if (configuredIndex < 0 && configured.length > 0) {
      ordered.unshift(this.applySavedMetadata({ id: configured, name: configured }));
    }
    return ordered.slice(0, this.maxModels);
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
    }
    if (models.length === 0) {
      const apiLabel = this.config.apiStyle === "responses" ? "responses" : "chat-completions";
      throw new Error(`The endpoint returned no ${apiLabel} models.`);
    }
    return this.normalizeModels(models);
  }

  private startRefresh(): Promise<CatalogModel[]> {
    if (this.pending === undefined) {
      const started = performance.now();
      this.log?.("Performance: model catalog fetch started");
      if (this.retryTimer !== undefined) {
        clearTimeout(this.retryTimer);
        this.retryTimer = undefined;
      }
      this.pending = this.fetchModels()
        .then((models) => {
          this.log?.(`Performance: model catalog fetch finished source=live models=${models.length} duration_ms=${Math.round(performance.now() - started)}`);
          const recovered = !this.live && this.models !== undefined;
          this.models = models;
          this.live = true;
          this.lastFailureAt = 0;
          this.pending = undefined;
          if (recovered && !this.disposed) this.updatedListener?.(models);
          return models;
        })
        .catch((error: unknown) => {
          this.pending = undefined;
          this.lastFailureAt = Date.now();
          const message = error instanceof Error ? error.message : String(error);
          this.log?.(`Could not load the model catalog: ${message}. Using configured or saved models.`);
          this.models = this.fallbackModels();
          this.log?.(`Performance: model catalog fetch finished source=fallback models=${this.models.length} duration_ms=${Math.round(performance.now() - started)}`);
          this.live = false;
          if (!this.disposed && this.updatedListener !== undefined) {
            this.retryTimer = setTimeout(() => {
              this.retryTimer = undefined;
              if (!this.disposed && !this.live) void this.startRefresh();
            }, CATALOG_FAILURE_RETRY_COOLDOWN_MS);
            this.retryTimer.unref?.();
          }
          return this.models;
        });
    }
    return this.pending;
  }

  async ensureLoaded(): Promise<CatalogModel[]> {
    if (this.models !== undefined) {
      if (!this.live && Date.now() - this.lastFailureAt >= CATALOG_FAILURE_RETRY_COOLDOWN_MS) {
        void this.startRefresh();
      }
      return this.models;
    }
    return this.startRefresh();
  }
}
