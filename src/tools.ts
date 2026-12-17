import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import { abortError, isAbortError, throwIfAborted } from "./abort.js";
import type {
  ToolContext,
  ToolContent,
  ToolDefinition,
  ToolDescriptor,
  ToolKind,
  ToolResult,
} from "./types.js";
import type { Workspace } from "./workspace.js";

const MAX_MODEL_OUTPUT_CHARS = 48_000;
const MAX_ACP_TEXT_CHARS = 24_000;
const MAX_READ_LINES = 1000;
const DEFAULT_READ_LINES = 200;
const MAX_SEARCH_MATCHES = 300;
const DEFAULT_SEARCH_MATCHES = 80;
const MAX_SEARCH_FILE_BYTES = 1_000_000;
const MAX_SEARCH_VISITED_FILES = 5000;
const MAX_DIFF_CHARS = 200_000;
const EXCLUDED_SEARCH_DIRS = new Set([
  ".git",
  "node_modules",
  ".next",
  ".turbo",
  ".cache",
  "coverage",
]);

export class ToolInputError extends Error {
  override readonly name = "ToolInputError";
}

export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "read_file",
      description:
        "Read a text file with 1-based line numbers. Paths are absolute or relative to the workspace cwd.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path." },
          offset: {
            type: "integer",
            minimum: 1,
            description: "First 1-based line to return. Defaults to 1.",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: MAX_READ_LINES,
            description: `Maximum lines to return. Defaults to ${DEFAULT_READ_LINES}.`,
          },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_dir",
      description: "List entries in a workspace directory. Directories end with /.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Directory path. Defaults to the workspace cwd.",
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_files",
      description:
        "Search text files under a workspace path with a regular expression. Returns path, line number, and matched line. Skips common build/cache directories and binary or large files.",
      parameters: {
        type: "object",
        properties: {
          pattern: {
            type: "string",
            description: "Regular expression to search each line for.",
          },
          path: {
            type: "string",
            description: "File or directory to search. Defaults to the workspace cwd.",
          },
          case_sensitive: {
            type: "boolean",
            description: "Match case. Defaults to false.",
          },
          max_results: {
            type: "integer",
            minimum: 1,
            maximum: MAX_SEARCH_MATCHES,
            description: `Maximum matches. Defaults to ${DEFAULT_SEARCH_MATCHES}.`,
          },
        },
        required: ["pattern"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description:
        "Create or overwrite a complete text file. Parent directories are created. Use edit_file for small changes to existing files.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path." },
          content: { type: "string", description: "Complete UTF-8 file contents." },
        },
        required: ["path", "content"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit_file",
      description:
        "Replace exact text in an existing file. old_string must match uniquely unless replace_all is true.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path." },
          old_string: {
            type: "string",
            description: "Exact text to replace, including whitespace.",
          },
          new_string: {
            type: "string",
            description: "Replacement text. Use an empty string to delete.",
          },
          replace_all: {
            type: "boolean",
            description: "Replace every exact occurrence. Defaults to false.",
          },
        },
        required: ["path", "old_string", "new_string"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "shell",
      description:
        "Run a non-interactive command in the workspace cwd. Returns exit code, stdout, and stderr. Long commands should pass timeout_ms.",
      parameters: {
        type: "object",
        properties: {
          command: {
            type: "string",
            description: "Command text for the configured shell.",
          },
          timeout_ms: {
            type: "integer",
            minimum: 1000,
            maximum: 600000,
            description: "Timeout in milliseconds. Defaults to the harness shell timeout.",
          },
        },
        required: ["command"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "ask_user",
      description:
        "Ask the user a question through the client's form UI when a decision or missing detail is needed. Provide optional choices for a fixed selection, or omit choices for free text.",
      parameters: {
        type: "object",
        properties: {
          question: {
            type: "string",
            description: "Question or message to show the user.",
          },
          choices: {
            type: "array",
            items: { type: "string" },
            description: "Optional choices for a single selection. Omit for free text.",
          },
        },
        required: ["question"],
        additionalProperties: false,
      },
    },
  },
];

export interface AskUserArgs {
  question: string;
  choices?: string[];
}

export function parseAskUserArgs(args: Record<string, unknown>): AskUserArgs {
  const question = requiredString(args, "question");
  if (question.trim().length === 0) {
    throw new ToolInputError('Argument "question" cannot be empty.');
  }
  const rawChoices = args.choices;
  let choices: string[] | undefined;
  if (rawChoices !== undefined) {
    if (!Array.isArray(rawChoices)) {
      throw new ToolInputError('Argument "choices" must be an array of non-empty strings.');
    }
    if (rawChoices.length > 50) {
      throw new ToolInputError('Argument "choices" accepts at most 50 entries.');
    }
    const parsed: string[] = [];
    for (const entry of rawChoices) {
      if (typeof entry !== "string" || entry.trim().length === 0) {
        throw new ToolInputError('Argument "choices" must be an array of non-empty strings.');
      }
      const trimmed = entry.trim();
      if (!parsed.includes(trimmed)) parsed.push(trimmed);
    }
    if (parsed.length > 0) choices = parsed;
  }
  return {
    question: question.trim(),
    ...(choices === undefined ? {} : { choices }),
  };
}

interface ShellInfo {
  executable: string;
  argsPrefix: readonly string[];
  kind: "powershell" | "posix";
  label: string;
}

let detectedShell: ShellInfo | undefined;

function fileExists(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function findOnPath(name: string): string | undefined {
  const extensions = process.platform === "win32"
    ? (process.env.PATHEXT?.split(";").filter(Boolean) ?? [".EXE", ".CMD", ".BAT", ".COM"])
    : [""];
  const pathEntries = (process.env.PATH ?? "").split(path.delimiter);
  for (const entry of pathEntries) {
    const directory = entry.trim().replace(/^"(.*)"$/, "$1");
    if (directory.length === 0) continue;
    for (const extension of extensions) {
      const candidate = path.join(directory, name.toLowerCase().endsWith(extension.toLowerCase()) ? name : name + extension);
      if (fileExists(candidate)) return candidate;
    }
  }
  return undefined;
}

export function detectShell(): ShellInfo {
  if (detectedShell !== undefined) return detectedShell;
  if (process.platform === "win32") {
    const executable = findOnPath("pwsh") ?? findOnPath("powershell") ?? "powershell.exe";
    const label = executable.toLowerCase().includes("pwsh") ? "PowerShell 7 (pwsh)" : "Windows PowerShell";
    detectedShell = {
      executable,
      argsPrefix: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"],
      kind: "powershell",
      label,
    };
    return detectedShell;
  }
  const executable = fs.existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh";
  detectedShell = {
    executable,
    argsPrefix: ["-lc"],
    kind: "posix",
    label: path.basename(executable),
  };
  return detectedShell;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = (omitted: number) => `\n... (${omitted} chars omitted) ...\n`;
  const headChars = Math.max(0, Math.floor(maxChars * 0.6));
  const tailChars = Math.max(0, maxChars - headChars);
  const omitted = text.length - headChars - tailChars;
  return `${text.slice(0, headChars)}${marker(omitted)}${tailChars === 0 ? "" : text.slice(-tailChars)}`;
}

function textContent(text: string): ToolContent[] {
  return [{ type: "content", content: { type: "text", text: truncateMiddle(text, MAX_ACP_TEXT_CHARS) } }];
}

function makeDiffContent(filePath: string, oldText: string | null, newText: string): ToolContent[] | undefined {
  const combined = (oldText?.length ?? 0) + newText.length;
  if (combined > MAX_DIFF_CHARS) return undefined;
  return [{ type: "diff", path: filePath, oldText, newText }];
}

function asRecord(value: unknown, label = "arguments"): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ToolInputError(`${label} must be a JSON object.`);
  }
  return value as Record<string, unknown>;
}

function stringArg(
  args: Record<string, unknown>,
  name: string,
  options: { optional?: boolean } = {},
): string | undefined {
  const value = args[name];
  if (value === undefined) {
    if (options.optional) return undefined;
    throw new ToolInputError(`Missing required string argument "${name}".`);
  }
  if (typeof value !== "string") {
    throw new ToolInputError(`Argument "${name}" must be a string.`);
  }
  return value;
}

function requiredString(args: Record<string, unknown>, name: string): string {
  return stringArg(args, name)!;
}

function integerArg(
  args: Record<string, unknown>,
  name: string,
  options: { optional?: boolean; min?: number; max?: number } = {},
): number | undefined {
  const value = args[name];
  if (value === undefined) {
    if (options.optional) return undefined;
    throw new ToolInputError(`Missing required integer argument "${name}".`);
  }
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new ToolInputError(`Argument "${name}" must be an integer.`);
  }
  if (options.min !== undefined && value < options.min) {
    throw new ToolInputError(`Argument "${name}" must be at least ${options.min}.`);
  }
  if (options.max !== undefined && value > options.max) {
    throw new ToolInputError(`Argument "${name}" must be at most ${options.max}.`);
  }
  return value;
}

function booleanArg(args: Record<string, unknown>, name: string): boolean | undefined {
  const value = args[name];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new ToolInputError(`Argument "${name}" must be a boolean.`);
  }
  return value;
}

function parseArguments(raw: string | undefined): Record<string, unknown> {
  if (raw === undefined || raw.trim().length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new ToolInputError(`Arguments are not valid JSON: ${errorMessage(error)}`);
  }
  return asRecord(parsed);
}

function quotedPreview(text: string, maxChars = 80): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length <= maxChars ? oneLine : `${oneLine.slice(0, maxChars - 3)}...`;
}

function locationsFor(filePath: string): { path: string }[] {
  return [{ path: filePath }];
}

export function describeToolCall(
  name: string,
  args: Record<string, unknown>,
  workspace: Workspace,
): ToolDescriptor {
  switch (name) {
    case "read_file": {
      const inputPath = requiredString(args, "path");
      const filePath = workspace.resolve(inputPath, "read");
      const display = workspace.display(filePath);
      return {
        name,
        title: `Read ${display}`,
        kind: "read",
        rawInput: { path: filePath },
        locations: locationsFor(filePath),
        requiresPermission: false,
      };
    }
    case "list_dir": {
      const inputPath = stringArg(args, "path", { optional: true }) ?? ".";
      const dirPath = workspace.resolve(inputPath, "read");
      const display = workspace.display(dirPath);
      return {
        name,
        title: `List ${display}`,
        kind: "search",
        rawInput: { path: dirPath },
        locations: locationsFor(dirPath),
        requiresPermission: false,
      };
    }
    case "search_files": {
      const pattern = requiredString(args, "pattern");
      if (pattern.length === 0) throw new ToolInputError("Argument \"pattern\" cannot be empty.");
      const inputPath = stringArg(args, "path", { optional: true }) ?? ".";
      const searchPath = workspace.resolve(inputPath, "read");
      const display = workspace.display(searchPath);
      return {
        name,
        title: `Search "${quotedPreview(pattern, 48)}" in ${display}`,
        kind: "search",
        rawInput: { pattern, path: searchPath },
        locations: locationsFor(searchPath),
        requiresPermission: false,
      };
    }
    case "write_file": {
      const inputPath = requiredString(args, "path");
      requiredString(args, "content");
      const filePath = workspace.resolve(inputPath, "write");
      const display = workspace.display(filePath);
      return {
        name,
        title: `Write ${display}`,
        kind: "edit",
        rawInput: { path: filePath },
        locations: locationsFor(filePath),
        requiresPermission: true,
      };
    }
    case "edit_file": {
      const inputPath = requiredString(args, "path");
      const oldString = requiredString(args, "old_string");
      requiredString(args, "new_string");
      if (oldString.length === 0) {
        throw new ToolInputError("Argument \"old_string\" cannot be empty.");
      }
      const filePath = workspace.resolve(inputPath, "write");
      const display = workspace.display(filePath);
      return {
        name,
        title: `Edit ${display}`,
        kind: "edit",
        rawInput: { path: filePath },
        locations: locationsFor(filePath),
        requiresPermission: true,
      };
    }
    case "shell": {
      const command = requiredString(args, "command");
      if (command.trim().length === 0) {
        throw new ToolInputError("Argument \"command\" cannot be empty.");
      }
      return {
        name,
        title: `Run ${quotedPreview(command)}`,
        kind: "execute",
        rawInput: { command, ...(args.timeout_ms === undefined ? {} : { timeout_ms: args.timeout_ms }) },
        requiresPermission: true,
      };
    }
    case "ask_user": {
      const input = parseAskUserArgs(args);
      return {
        name,
        title: `Ask user: ${quotedPreview(input.question, 80)}`,
        kind: "other",
        rawInput: {
          question: input.question,
          ...(input.choices === undefined ? {} : { choices: input.choices }),
        },
        requiresPermission: false,
      };
    }
    default:
      throw new ToolInputError(`Unknown tool "${name}". Available tools: ${TOOL_DEFINITIONS.map((tool) => tool.function.name).join(", ")}.`);
  }
}

function readError(message: string): ToolResult {
  return { output: `Error: ${message}`, isError: true, rawOutput: { error: message } };
}

function isBinary(buffer: Buffer): boolean {
  return buffer.includes(0);
}

async function readTextFileIfPresent(filePath: string): Promise<string | null> {
  try {
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile()) return null;
    const buffer = await fs.promises.readFile(filePath);
    if (isBinary(buffer)) return null;
    return buffer.toString("utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function toolReadFile(args: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
  const inputPath = requiredString(args, "path");
  const offset = integerArg(args, "offset", { optional: true, min: 1 }) ?? 1;
  const limit = integerArg(args, "limit", { optional: true, min: 1, max: MAX_READ_LINES }) ?? DEFAULT_READ_LINES;
  const filePath = context.workspace.resolve(inputPath, "read");
  const display = context.workspace.display(filePath);
  throwIfAborted(context.signal);
  const stat = await fs.promises.stat(filePath);
  if (stat.isDirectory()) throw new Error(`${display} is a directory. Use list_dir instead.`);
  const buffer = await fs.promises.readFile(filePath);
  if (isBinary(buffer)) throw new Error(`${display} looks like a binary file.`);
  const text = buffer.toString("utf8");
  const lines = text.length === 0
    ? []
    : text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  if (lines.length === 0) {
    return { output: `${display}: empty file (0 lines)`, isError: false, rawOutput: { path: filePath, lines: 0 } };
  }
  if (offset > lines.length) {
    return {
      output: `${display} has ${lines.length} lines; offset ${offset} is past the end.`,
      isError: false,
      rawOutput: { path: filePath, lines: lines.length },
    };
  }
  const startIndex = offset - 1;
  const endIndex = Math.min(lines.length, startIndex + limit);
  const width = String(endIndex).length;
  const chunks: string[] = [];
  let totalChars = 0;
  let lastShown = startIndex;
  for (let index = startIndex; index < endIndex; index++) {
    const line = `${String(index + 1).padStart(width, " ")} | ${lines[index]}`;
    if (totalChars + line.length + 1 > MAX_MODEL_OUTPUT_CHARS) {
      chunks.push(`... (output limit reached at line ${index})`);
      break;
    }
    chunks.push(line);
    totalChars += line.length + 1;
    lastShown = index + 1;
  }
  const header = `${display} (lines ${offset}-${lastShown} of ${lines.length})`;
  return {
    output: `${header}\n${chunks.join("\n")}`,
    isError: false,
    rawOutput: { path: filePath, lines: lines.length, offset, endLine: lastShown },
  };
}

async function toolListDir(args: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
  const inputPath = stringArg(args, "path", { optional: true }) ?? ".";
  const dirPath = context.workspace.resolve(inputPath, "read");
  const display = context.workspace.display(dirPath);
  throwIfAborted(context.signal);
  const stat = await fs.promises.stat(dirPath);
  if (!stat.isDirectory()) throw new Error(`${display} is not a directory.`);
  const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
  entries.sort((left, right) => {
    if (left.isDirectory() !== right.isDirectory()) return left.isDirectory() ? -1 : 1;
    return left.name.localeCompare(right.name);
  });
  const shown: string[] = [];
  let truncated = false;
  for (const entry of entries) {
    if (shown.length >= 300) {
      truncated = true;
      break;
    }
    const suffix = entry.isDirectory() ? "/" : entry.isSymbolicLink() ? "@" : "";
    shown.push(`${entry.name}${suffix}`);
  }
  const body = shown.length === 0 ? "(empty directory)" : shown.join("\n");
  const footer = truncated ? `\n... (${entries.length - shown.length} more entries)` : "";
  return {
    output: `${display}/\n${body}${footer}`,
    isError: false,
    rawOutput: { path: dirPath, entries: shown.length, total: entries.length },
  };
}

async function toolSearchFiles(args: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
  const pattern = requiredString(args, "pattern");
  if (pattern.length === 0) throw new Error("Argument \"pattern\" cannot be empty.");
  const inputPath = stringArg(args, "path", { optional: true }) ?? ".";
  const caseSensitive = booleanArg(args, "case_sensitive") ?? false;
  const maxResults = integerArg(args, "max_results", {
    optional: true,
    min: 1,
    max: MAX_SEARCH_MATCHES,
  }) ?? DEFAULT_SEARCH_MATCHES;
  let regex: RegExp;
  try {
    regex = new RegExp(pattern, caseSensitive ? "" : "i");
  } catch (error) {
    throw new Error(`Invalid regular expression: ${errorMessage(error)}`);
  }
  const searchPath = context.workspace.resolve(inputPath, "read");
  const displayRoot = context.workspace.display(searchPath);
  const stat = await fs.promises.stat(searchPath);
  const matches: string[] = [];
  let truncated = false;
  let visitedFiles = 0;
  let searchTruncatedByFiles = false;

  const searchOneFile = async (filePath: string): Promise<void> => {
    if (matches.length >= maxResults || truncated) return;
    visitedFiles += 1;
    if (visitedFiles > MAX_SEARCH_VISITED_FILES) {
      searchTruncatedByFiles = true;
      truncated = true;
      return;
    }
    throwIfAborted(context.signal);
    try {
      const fileStat = await fs.promises.stat(filePath);
      if (!fileStat.isFile() || fileStat.size > MAX_SEARCH_FILE_BYTES) return;
      const buffer = await fs.promises.readFile(filePath);
      if (isBinary(buffer)) return;
      const lines = buffer.toString("utf8").replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
      for (let index = 0; index < lines.length; index++) {
        const line = lines[index]!;
        if (!regex.test(line)) continue;
        const trimmed = line.length > 260 ? `${line.slice(0, 257)}...` : line;
        const relative = context.workspace.display(filePath);
        matches.push(`${relative}:${index + 1}: ${trimmed.trimEnd()}`);
        if (matches.length >= maxResults) {
          truncated = true;
          return;
        }
      }
    } catch {
      // Unreadable files are skipped; the requested scope may include transient or protected paths.
    }
  };

  if (stat.isFile()) {
    await searchOneFile(searchPath);
  } else if (stat.isDirectory()) {
    const stack: string[] = [searchPath];
    while (stack.length > 0 && !truncated) {
      throwIfAborted(context.signal);
      const dir = stack.pop()!;
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((left, right) => left.name.localeCompare(right.name));
      for (const entry of entries) {
        if (truncated) break;
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (EXCLUDED_SEARCH_DIRS.has(entry.name)) continue;
          stack.push(fullPath);
        } else if (entry.isFile()) {
          await searchOneFile(fullPath);
        }
      }
    }
  } else {
    throw new Error(`${displayRoot} is neither a file nor a directory.`);
  }

  if (matches.length === 0) {
    return {
      output: `No matches for /${pattern}/ in ${displayRoot}.`,
      isError: false,
      rawOutput: { path: searchPath, matches: 0, truncated },
    };
  }
  const lines = [...matches];
  if (truncated) {
    lines.push(
      searchTruncatedByFiles
        ? `... (stopped after ${MAX_SEARCH_VISITED_FILES} files; pass a narrower path or use shell)`
        : `... (stopped at ${maxResults} matches or output limit)`,
    );
  }
  return {
    output: truncateMiddle(lines.join("\n"), MAX_MODEL_OUTPUT_CHARS),
    isError: false,
    rawOutput: { path: searchPath, matches: matches.length, truncated },
  };
}

async function toolWriteFile(args: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
  const inputPath = requiredString(args, "path");
  const content = requiredString(args, "content");
  const filePath = context.workspace.resolve(inputPath, "write");
  const display = context.workspace.display(filePath);
  throwIfAborted(context.signal);
  const existingStat = await fs.promises.stat(filePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (existingStat?.isDirectory()) throw new Error(`${display} is a directory.`);
  const oldText = existingStat === null ? null : await readTextFileIfPresent(filePath);
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  await fs.promises.writeFile(filePath, content, "utf8");
  const bytes = Buffer.byteLength(content, "utf8");
  const diffContent = makeDiffContent(filePath, oldText, content);
  return {
    output: `Wrote ${bytes} bytes to ${display}.`,
    isError: false,
    rawOutput: { path: filePath, bytes },
    ...(diffContent === undefined ? {} : { acpContent: diffContent }),
  };
}

async function toolEditFile(args: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
  const inputPath = requiredString(args, "path");
  const oldString = requiredString(args, "old_string");
  const newString = requiredString(args, "new_string");
  const replaceAll = booleanArg(args, "replace_all") ?? false;
  if (oldString.length === 0) throw new Error("Argument \"old_string\" cannot be empty.");
  if (oldString === newString) throw new Error("old_string and new_string are identical; nothing to change.");
  const filePath = context.workspace.resolve(inputPath, "write");
  const display = context.workspace.display(filePath);
  throwIfAborted(context.signal);
  const buffer = await fs.promises.readFile(filePath);
  if (isBinary(buffer)) throw new Error(`${display} looks like a binary file.`);
  const oldText = buffer.toString("utf8");
  const positions: number[] = [];
  let fromIndex = 0;
  while (true) {
    const found = oldText.indexOf(oldString, fromIndex);
    if (found < 0) break;
    positions.push(found);
    fromIndex = found + oldString.length;
  }
  if (positions.length === 0) {
    throw new Error(`old_string was not found in ${display}.`);
  }
  if (positions.length > 1 && !replaceAll) {
    throw new Error(
      `old_string matched ${positions.length} times in ${display}. Include more context or set replace_all to true.`,
    );
  }
  let newText: string;
  if (replaceAll) {
    newText = oldText.split(oldString).join(newString);
  } else {
    const at = positions[0]!;
    newText = `${oldText.slice(0, at)}${newString}${oldText.slice(at + oldString.length)}`;
  }
  await fs.promises.writeFile(filePath, newText, "utf8");
  const replacements = replaceAll ? positions.length : 1;
  const diffContent = makeDiffContent(filePath, oldText, newText);
  return {
    output: `Replaced ${replacements} occurrence${replacements === 1 ? "" : "s"} in ${display}.`,
    isError: false,
    rawOutput: { path: filePath, replacements },
    ...(diffContent === undefined ? {} : { acpContent: diffContent }),
  };
}

function wrapPowerShellCommand(command: string): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    "$global:LASTEXITCODE = 0",
    "try {",
    command,
    "} catch {",
    "Write-Error $_",
    "exit 1",
    "}",
    "if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
  ].join("\n");
}

function terminateProcessTree(pid: number | undefined): void {
  if (pid === undefined) return;
  if (process.platform === "win32") {
    spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // The process already exited.
    }
  }
}

async function runShellCommand(
  command: string,
  timeoutMs: number,
  context: ToolContext,
): Promise<{ result: ToolResult; timedOut: boolean }> {
  const shell = detectShell();
  const script = shell.kind === "powershell" ? wrapPowerShellCommand(command) : command;
  const maxStreamChars = 200_000;

  return await new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let stdout = "";
    let stderr = "";
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let spawnError: Error | undefined;
    let abortFallback: NodeJS.Timeout | undefined;

    const child = spawn(shell.executable, [...shell.argsPrefix, script], {
      cwd: context.workspace.cwd,
      env: process.env,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });

    const timer = setTimeout(() => {
      timedOut = true;
      terminateProcessTree(child.pid);
    }, timeoutMs);

    const finish = (result: ToolResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (abortFallback !== undefined) clearTimeout(abortFallback);
      context.signal.removeEventListener("abort", onAbort);
      resolve({ result, timedOut });
    };

    const onAbort = () => {
      aborted = true;
      terminateProcessTree(child.pid);
      abortFallback = setTimeout(() => {
        finish({
          output: "Error: Command cancelled.",
          isError: true,
          rawOutput: { cancelled: true },
        });
      }, 2000);
      abortFallback.unref?.();
    };
    if (context.signal.aborted) {
      onAbort();
      return;
    }
    context.signal.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (stdout.length >= maxStreamChars) {
        stdoutTruncated = true;
        return;
      }
      const text = chunk.toString();
      stdout += text;
      if (stdout.length > maxStreamChars) {
        stdout = stdout.slice(0, maxStreamChars);
        stdoutTruncated = true;
      }
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderr.length >= maxStreamChars) {
        stderrTruncated = true;
        return;
      }
      const text = chunk.toString();
      stderr += text;
      if (stderr.length > maxStreamChars) {
        stderr = stderr.slice(0, maxStreamChars);
        stderrTruncated = true;
      }
    });
    child.on("error", (error) => {
      spawnError = error;
    });
    child.on("close", (code, closeSignal) => {
      if (settled) return;
      const exitCode = code ?? (closeSignal ? 128 : null);
      const stdoutText = truncateMiddle(stdout, 20_000);
      const stderrText = truncateMiddle(stderr, 20_000);
      const lines: string[] = [];
      if (timedOut) {
        lines.push(`Error: Command timed out after ${timeoutMs} ms and was terminated.`);
      } else if (aborted) {
        lines.push("Error: Command cancelled and was terminated.");
      } else if (spawnError !== undefined) {
        lines.push(`Error: Could not start shell: ${spawnError.message}`);
      }
      lines.push(`exit code: ${exitCode === null ? "unknown" : exitCode}`);
      lines.push(`stdout:\n${stdoutText || "(empty)"}${stdoutTruncated ? "\n(stdout truncated)" : ""}`);
      lines.push(`stderr:\n${stderrText || "(empty)"}${stderrTruncated ? "\n(stderr truncated)" : ""}`);
      const output = truncateMiddle(lines.join("\n"), MAX_MODEL_OUTPUT_CHARS);
      const isError = timedOut || aborted || spawnError !== undefined || exitCode !== 0;
      finish({
        output,
        isError,
        rawOutput: {
          exitCode,
          timedOut,
          stdout: truncateMiddle(stdout, 10_000),
          stderr: truncateMiddle(stderr, 10_000),
          ...(spawnError === undefined ? {} : { error: spawnError.message }),
        },
      });
    });
  });
}

async function toolShell(args: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
  const command = requiredString(args, "command");
  if (command.trim().length === 0) throw new Error("Argument \"command\" cannot be empty.");
  const timeoutMs = integerArg(args, "timeout_ms", {
    optional: true,
    min: 1000,
    max: 600_000,
  }) ?? context.config.shellTimeoutMs;
  throwIfAborted(context.signal);
  const { result } = await runShellCommand(command, timeoutMs, context);
  throwIfAborted(context.signal);
  return {
    ...result,
    ...(result.acpContent === undefined ? { acpContent: textContent(result.output) } : {}),
  };
}

export async function executeTool(
  name: string,
  args: Record<string, unknown>,
  context: ToolContext,
): Promise<ToolResult> {
  try {
    throwIfAborted(context.signal);
    switch (name) {
      case "read_file":
        return await toolReadFile(args, context);
      case "list_dir":
        return await toolListDir(args, context);
      case "search_files":
        return await toolSearchFiles(args, context);
      case "write_file":
        return await toolWriteFile(args, context);
      case "edit_file":
        return await toolEditFile(args, context);
      case "shell":
        return await toolShell(args, context);
      case "ask_user":
        throw new ToolInputError("ask_user requires an interactive client host.");
      default:
        throw new ToolInputError(`Unknown tool "${name}".`);
    }
  } catch (error) {
    if (isAbortError(error) || context.signal.aborted) throw abortError();
    return readError(errorMessage(error));
  }
}

export function toolResultForAcp(result: ToolResult): ToolContent[] {
  if (result.acpContent !== undefined) return result.acpContent;
  return textContent(result.output);
}

export function parseToolArguments(raw: string | undefined): Record<string, unknown> {
  return parseArguments(raw);
}

export function toolKindForName(name: string): ToolKind {
  switch (name) {
    case "read_file":
      return "read";
    case "list_dir":
    case "search_files":
      return "search";
    case "write_file":
    case "edit_file":
      return "edit";
    case "shell":
      return "execute";
    case "ask_user":
      return "other";
    default:
      return "other";
  }
}
