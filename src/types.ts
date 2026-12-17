import type { HarnessConfig } from "./config.js";
import type { Workspace } from "./workspace.js";

export interface WireToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface WireMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: WireToolCall[];
  tool_call_id?: string;
}

export type ToolKind = "read" | "edit" | "execute" | "search" | "other";

export type ToolContent =
  | {
      type: "content";
      content:
        | { type: "text"; text: string }
        | { type: "image"; data: string; mimeType: string };
    }
  | {
      type: "diff";
      path: string;
      oldText?: string | null;
      newText: string;
    };

export interface ToolLocation {
  path: string;
  line?: number | null;
}

export interface ToolDescriptor {
  name: string;
  title: string;
  kind: ToolKind;
  rawInput: unknown;
  locations?: ToolLocation[];
  requiresPermission: boolean;
}

export interface ToolResult {
  output: string;
  isError: boolean;
  rawOutput?: unknown;
  acpContent?: ToolContent[];
}

export interface ToolContext {
  workspace: Workspace;
  config: HarnessConfig;
  signal: AbortSignal;
}

export type AgentEvent =
  | { type: "message_delta"; messageId: string; text: string }
  | { type: "thought_delta"; messageId: string; text: string }
  | {
      type: "tool_call";
      toolCallId: string;
      name: string;
      title: string;
      kind: ToolKind;
      rawInput: unknown;
      locations?: ToolLocation[];
    }
  | {
      type: "tool_call_update";
      toolCallId: string;
      status: "in_progress" | "completed" | "failed";
      content?: ToolContent[];
      rawOutput?: unknown;
      locations?: ToolLocation[];
    }
  | { type: "compaction_started"; compactionId: string }
  | { type: "compaction_summary_delta"; compactionId: string; text: string }
  | { type: "compaction_completed"; compactionId: string; summary: string }
  | {
      type: "compaction_failed";
      compactionId: string;
      error: string;
      cancelled?: boolean;
    }
  | { type: "usage_update"; used: number; size: number };

export interface PermissionRequest {
  toolCallId: string;
  name: string;
  title: string;
  kind: ToolKind;
  rawInput: unknown;
  locations?: ToolLocation[];
}

export type PermissionOutcome = "allow" | "deny" | "cancelled";

export interface AgentHost {
  emit(event: AgentEvent): void | Promise<void>;
  requestPermission(request: PermissionRequest, signal: AbortSignal): Promise<PermissionOutcome>;
  debug?(message: string): void;
}

export type StopReason = "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled";

export interface PromptContent {
  text: string;
}

export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface McpCallOutcome {
  text: string;
  isError: boolean;
  rawOutput?: unknown;
  acpContent?: ToolContent[];
}

export interface McpToolBinding {
  modelName: string;
  serverName: string;
  mcpName: string;
  title: string;
  kind: ToolKind;
  definition: ToolDefinition;
  call(args: Record<string, unknown>, signal: AbortSignal): Promise<McpCallOutcome>;
}
