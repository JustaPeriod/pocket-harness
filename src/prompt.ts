import * as fs from "node:fs";
import * as path from "node:path";

import type { ClientSystemPrompt } from "./types.js";
import { detectShell } from "./tools.js";
import type { Workspace } from "./workspace.js";

const MAX_AGENTS_FILE_CHARS = 24_000;

function readAgentsInstructions(cwd: string): string | undefined {
  const candidate = path.join(cwd, "AGENTS.md");
  let stat: fs.Stats;
  try {
    stat = fs.statSync(candidate);
  } catch {
    return undefined;
  }
  if (!stat.isFile()) return undefined;
  try {
    const text = fs.readFileSync(candidate, "utf8").trim();
    if (text.length === 0) return undefined;
    if (text.length <= MAX_AGENTS_FILE_CHARS) return text;
    return `${text.slice(0, MAX_AGENTS_FILE_CHARS)}\n...(AGENTS.md truncated)`;
  } catch {
    return undefined;
  }
}

export function buildSystemPrompt(
  workspace: Workspace,
  clientPrompt?: ClientSystemPrompt,
): string {
  const shell = detectShell();
  const roots = workspace.roots.join(", ");
  const platform = `${process.platform} (${process.arch})`;
  const agentsInstructions = readAgentsInstructions(workspace.cwd);

  const builtInLines = [
    `You are Pocket Harness, a coding agent working in ${workspace.cwd} on ${platform}.`,
    "Finish the user's coding task correctly with focused changes.",
    "",
    "Work style:",
    "- Inspect relevant files before editing. Do not guess about code you can read.",
    "- Use read_file, list_dir, and search_files to inspect files.",
    "- Use edit_file for targeted changes to existing files. Use write_file for new files or complete rewrites.",
    "- Additional tools from connected T3 Code or MCP servers, when present, appear in the same tool list. Use them when they fit the task.",
    `- Use shell to run tests, builds, git, and other commands. The shell is ${shell.label}. Commands start in ${workspace.cwd}. Use non-interactive commands. Pass timeout_ms for slow commands.`,
    `- File tools can only access these workspace roots: ${roots}. Paths are absolute or relative to ${workspace.cwd}.`,
    "- Mutating file calls and shell calls request permission. If permission is denied, do not retry the same action. Adjust your approach or explain what is blocked.",
    "- Use ask_user when a decision or missing detail from the user changes the work. Do not ask for information you can find in the workspace.",
    "- Keep the user's existing work intact. Make the smallest coherent change that solves the task.",
    "- Verify with the most relevant cheap check. Never claim a check passed unless it ran and passed.",
    "- Final answer: state what changed, how it was verified, and anything unresolved. Be concise.",
  ];
  const lines =
    clientPrompt?.mode === "override"
      ? [clientPrompt.text, "", "Workspace:", `Working directory: ${workspace.cwd}`, `Shell: ${shell.label}`, `Workspace roots: ${roots}`]
      : [...builtInLines];

  if (clientPrompt !== undefined && clientPrompt.mode === "append") {
    lines.push("", "Additional instructions from the client:", clientPrompt.text);
  }

  if (agentsInstructions !== undefined) {
    lines.push("", "Repository instructions from AGENTS.md:", agentsInstructions);
  }

  return lines.join("\n");
}
