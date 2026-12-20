import * as readline from "node:readline/promises";

import { writeDebugLog } from "./debugLog.js";

import type {
  AgentEvent,
  AgentHost,
  ElicitationRequest,
  ElicitationResponse,
  PermissionOutcome,
  PermissionRequest,
} from "./types.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

interface Choice {
  value: string;
  label: string;
}

function extractChoices(property: Record<string, unknown>): Choice[] {
  const choices: Choice[] = [];
  if (Array.isArray(property.oneOf)) {
    for (const entry of property.oneOf) {
      if (!isRecord(entry) || typeof entry.const !== "string") continue;
      const label = typeof entry.title === "string" ? entry.title : entry.const;
      choices.push({ value: entry.const, label });
    }
  }
  if (choices.length > 0) return choices;
  if (Array.isArray(property.enum)) {
    for (const entry of property.enum) {
      if (typeof entry === "string") choices.push({ value: entry, label: entry });
    }
  }
  return choices;
}

export interface CliHostOptions {
  isTTY?: boolean;
  debug?: boolean;
  dataDir?: string;
}

export class CliHost implements AgentHost {
  private lastOutputEndedWithNewline = true;
  private readonly toolTitles = new Map<string, string>();
  private readonly subagentTitles = new Map<string, string>();
  private readonly isTty: boolean;
  private readonly debugEnabled: boolean;
  private readonly dataDir: string | undefined;
  private rl: readline.Interface | undefined;
  private onQuestionAborted: (() => void) | undefined;
  private promptQueue: Promise<void> = Promise.resolve();

  private runSerializedPrompt<T>(task: () => Promise<T>): Promise<T> {
    const result = this.promptQueue.then(task, task);
    this.promptQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  constructor(
    private readonly model: string,
    private readonly autoApprove: boolean,
    options: CliHostOptions = {},
  ) {
    this.isTty = options.isTTY ?? process.stdin.isTTY === true;
    this.debugEnabled = options.debug ?? false;
    this.dataDir = options.dataDir;
  }

  setReadline(rl: readline.Interface | undefined, onQuestionAborted?: () => void): void {
    this.rl = rl;
    this.onQuestionAborted = onQuestionAborted;
  }

  startTurn(): void {
    this.lastOutputEndedWithNewline = true;
    this.toolTitles.clear();
    this.subagentTitles.clear();
  }

  endTurn(): void {
    if (!this.lastOutputEndedWithNewline) {
      process.stdout.write("\n");
      this.lastOutputEndedWithNewline = true;
    }
  }

  private ensureOutputLineClosed(): void {
    if (!this.lastOutputEndedWithNewline) {
      process.stdout.write("\n");
      this.lastOutputEndedWithNewline = true;
    }
  }

  emit(event: AgentEvent): void {
    switch (event.type) {
      case "message_delta":
        process.stdout.write(event.text);
        if (event.text.length > 0) {
          this.lastOutputEndedWithNewline = event.text.endsWith("\n");
        }
        return;
      case "thought_delta":
        return;
      case "tool_call":
        this.ensureOutputLineClosed();
        this.toolTitles.set(event.toolCallId, event.title);
        process.stderr.write(`  [${event.kind}] ${event.title}\n`);
        return;
      case "tool_call_update": {
        if (event.status === "failed") {
          const title = this.toolTitles.get(event.toolCallId) ?? "tool";
          process.stderr.write(`  [failed] ${title}\n`);
          return;
        }
        if (
          event.status === "in_progress" &&
          event.rawOutput !== null &&
          typeof event.rawOutput === "object" &&
          typeof (event.rawOutput as { delta?: unknown }).delta === "string"
        ) {
          process.stderr.write((event.rawOutput as { delta: string }).delta);
        }
        return;
      }
      case "compaction_started":
        this.ensureOutputLineClosed();
        process.stderr.write("  [compact] Compacting context...\n");
        return;
      case "compaction_summary_delta":
        return;
      case "compaction_completed":
        process.stderr.write("  [compact] Context compacted.\n");
        return;
      case "compaction_failed":
        process.stderr.write(`  [compact] Failed: ${event.error}\n`);
        return;
      case "subagent_update": {
        this.ensureOutputLineClosed();
        if (event.title !== undefined) {
          this.subagentTitles.set(event.sessionId, event.title);
        }
        const label = event.title ?? this.subagentTitles.get(event.sessionId) ?? event.sessionId;
        const suffix = event.stopReason === undefined ? "" : ` (${event.stopReason})`;
        process.stderr.write(`  [subagent] ${label}: ${event.state}${suffix}\n`);
        return;
      }
      case "subagent_message":
        return;
      case "subagent_event": {
        if (event.event.type === "tool_call") {
          const label = this.subagentTitles.get(event.sessionId) ?? event.sessionId;
          const prefix = `[subagent: ${label}] `;
          const title = event.event.title.startsWith(prefix)
            ? event.event.title
            : `${prefix}${event.event.title}`;
          this.emit({ ...event.event, title });
          return;
        }
        if (event.event.type === "tool_call_update") {
          this.emit(event.event);
        }
        return;
      }
      case "usage_update":
      case "token_usage":
        return;
      case "plan_update":
        this.ensureOutputLineClosed();
        for (const todo of event.todos) {
          process.stderr.write(
            `  [plan] ${todo.status === "completed" ? "[x]" : todo.status === "in_progress" ? "[>]" : "[ ]"} ${todo.content}\n`,
          );
        }
        return;
    }
  }

  private askLine(promptText: string, signal: AbortSignal): Promise<string> {
    if (signal.aborted) return Promise.resolve("__ABORT__");
    if (!this.isTty || this.rl === undefined) return Promise.resolve("__NO_TERMINAL__");
    return new Promise<string>((resolve) => {
      let settled = false;
      const finish = (value: string) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      };
      const onAbort = () => {
        process.stderr.write("\n");
        this.onQuestionAborted?.();
        finish("__ABORT__");
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.rl!.question(promptText).then(
        (value) => finish(value),
        () => finish("__ABORT__"),
      );
    });
  }

  async requestPermission(
    request: PermissionRequest,
    signal: AbortSignal,
  ): Promise<PermissionOutcome> {
    return await this.runSerializedPrompt(async () => {
      this.ensureOutputLineClosed();
      const explicitApproval =
        request.explicitApproval === true || request.name === "workspace_extensions";
      if (this.autoApprove && !explicitApproval) {
        process.stderr.write(`  [auto-approved] ${request.title}\n`);
        return "allow";
      }
      if (!this.isTty || this.rl === undefined) {
        process.stderr.write(
          explicitApproval
            ? `  [denied: explicit approval required; add folder to trustedExtensionDirs] ${request.title}\n`
            : `  [denied: non-interactive] ${request.title}\n`,
        );
        return "deny";
      }
      if (signal.aborted) return "cancelled";
      const answer = await this.askLine(`Allow ${request.title}? [y/N] `, signal);
      if (answer === "__ABORT__" || answer === "__NO_TERMINAL__" || signal.aborted) return "cancelled";
      const normalized = answer.trim().toLowerCase();
      return normalized === "y" || normalized === "yes" ? "allow" : "deny";
    });
  }

  async elicit(
    request: ElicitationRequest,
    signal: AbortSignal,
  ): Promise<ElicitationResponse> {
    return await this.runSerializedPrompt(async () => this.elicitSerialized(request, signal));
  }

  private async elicitSerialized(
    request: ElicitationRequest,
    signal: AbortSignal,
  ): Promise<ElicitationResponse> {
    if (request.mode === "url") {
      this.ensureOutputLineClosed();
      process.stderr.write("  [question unavailable: URL elicitation is not supported]\n");
      return { action: "decline" };
    }
    if (!this.isTty || this.rl === undefined) {
      return { action: "decline" };
    }
    this.ensureOutputLineClosed();
    process.stderr.write(`${request.message}\n`);
    const schema = isRecord(request.requestedSchema) ? request.requestedSchema : undefined;
    const properties =
      schema !== undefined && isRecord(schema.properties) ? schema.properties : {};
    const keys = Object.keys(properties);
    if (keys.length === 0) return { action: "decline" };
    const answers: Record<string, unknown> = {};

    for (const key of keys) {
      const rawProperty = properties[key];
      const property = isRecord(rawProperty) ? rawProperty : {};
      const label =
        typeof property.title === "string" && property.title.trim().length > 0
          ? property.title
          : key;
      const choices = extractChoices(property);

      if (choices.length > 0) {
        for (let index = 0; index < choices.length; index++) {
          process.stderr.write(`  ${index + 1}) ${choices[index]!.label}\n`);
        }
        let selected: string | undefined;
        for (let attempt = 0; attempt < 3 && selected === undefined; attempt++) {
          const raw = await this.askLine(
            `Choose 1-${choices.length} (blank to cancel): `,
            signal,
          );
          if (raw === "__ABORT__") return { action: "cancel" };
          if (raw === "__NO_TERMINAL__") return { action: "decline" };
          const trimmed = raw.trim();
          if (trimmed.length === 0) return { action: "cancel" };
          if (/^\d+$/u.test(trimmed)) {
            const index = Number.parseInt(trimmed, 10);
            const choice = choices[index - 1];
            if (choice !== undefined) {
              selected = choice.value;
              break;
            }
          }
          const exact = choices.find(
            (choice) => choice.value === trimmed || choice.label === trimmed,
          );
          if (exact !== undefined) {
            selected = exact.value;
            break;
          }
          process.stderr.write("Invalid choice. Try again.\n");
        }
        if (selected === undefined) return { action: "decline" };
        answers[key] = selected;
        continue;
      }

      const type = typeof property.type === "string" ? property.type : "string";
      if (type === "string") {
        let accepted = false;
        for (let attempt = 0; attempt < 3 && !accepted; attempt++) {
          const raw = await this.askLine(`${label} (blank to cancel): `, signal);
          if (raw === "__ABORT__") return { action: "cancel" };
          if (raw === "__NO_TERMINAL__") return { action: "decline" };
          const trimmed = raw.trim();
          if (trimmed.length === 0) return { action: "cancel" };
          answers[key] = trimmed;
          accepted = true;
        }
        if (!accepted) return { action: "decline" };
        continue;
      }

      if (type === "number" || type === "integer") {
        let accepted = false;
        for (let attempt = 0; attempt < 3 && !accepted; attempt++) {
          const raw = await this.askLine(
            `${label} (${type === "integer" ? "integer" : "number"}, blank to cancel): `,
            signal,
          );
          if (raw === "__ABORT__") return { action: "cancel" };
          if (raw === "__NO_TERMINAL__") return { action: "decline" };
          const trimmed = raw.trim();
          if (trimmed.length === 0) return { action: "cancel" };
          const parsed = Number(trimmed);
          if (
            Number.isFinite(parsed) &&
            (type !== "integer" || Number.isInteger(parsed))
          ) {
            answers[key] = parsed;
            accepted = true;
          } else {
            process.stderr.write("Enter a valid number.\n");
          }
        }
        if (!accepted) return { action: "decline" };
        continue;
      }

      if (type === "boolean") {
        const raw = await this.askLine(`${label} [y/N]: `, signal);
        if (raw === "__ABORT__") return { action: "cancel" };
        if (raw === "__NO_TERMINAL__") return { action: "decline" };
        const normalized = raw.trim().toLowerCase();
        answers[key] = normalized === "y" || normalized === "yes" || normalized === "true";
        continue;
      }

      return { action: "decline" };
    }

    if (signal.aborted) return { action: "cancel" };
    return { action: "accept", content: answers };
  }

  debug(message: string): void {
    if (!this.debugEnabled) return;
    if (this.dataDir === undefined) process.stderr.write(`[debug] ${message}\n`);
    else writeDebugLog(this.dataDir, message, "debug");
  }
}
