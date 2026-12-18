import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

import type { ToolContext, ToolKind } from "./types.js";

const EXTENSION_ROOTS = [
  ".pocket-harness",
  ".agents",
  ".opencode",
  ".claude",
] as const;
const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", ".next", "coverage"]);

export interface CustomCommand {
  name: string;
  description?: string;
  template: string;
  path: string;
}

export interface SkillInfo {
  id: string;
  name: string;
  description: string;
  body: string;
  path: string;
  disableModelInvocation: boolean;
}

export interface HookResult {
  decision?: "allow" | "deny";
  reason?: string;
  output?: string;
}

export type HookRun = (
  payload: Record<string, unknown>,
  context: { workspace: ToolContext["workspace"]; signal: AbortSignal },
) => HookResult | string | void | Promise<HookResult | string | void>;

export interface HookDefinition {
  event: string;
  matcher?: string;
  command?: string;
  timeoutMs?: number;
  name?: string;
  run?: HookRun;
}

export interface PluginTool {
  name: string;
  title?: string;
  description: string;
  parameters: Record<string, unknown>;
  kind?: ToolKind;
  requiresPermission?: boolean;
  execute(
    args: Record<string, unknown>,
    context: ToolContext,
  ): { output: string; isError?: boolean; rawOutput?: unknown } | Promise<{ output: string; isError?: boolean; rawOutput?: unknown }>;
}

export interface LoadedPlugins {
  names: string[];
  tools: PluginTool[];
  hooks: HookDefinition[];
}

export interface ExtensionSources {
  hookFiles: string[];
  pluginFiles: string[];
  rootsWithExtensions: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseFrontmatter(text: string): { attributes: Record<string, string>; body: string } {
  const normalized = text.replace(/\r\n/gu, "\n");
  if (!normalized.startsWith("---\n")) return { attributes: {}, body: normalized };
  const end = normalized.indexOf("\n---", 4);
  if (end < 0) return { attributes: {}, body: normalized };
  const header = normalized.slice(4, end);
  const after = normalized.slice(end + 4).replace(/^\n/u, "");
  const attributes: Record<string, string> = {};
  for (const line of header.split("\n")) {
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/u.exec(line.trim());
    if (match === null) continue;
    let value = match[2]!.trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    attributes[match[1]!.toLowerCase()] = value;
  }
  return { attributes, body: after };
}

function readTextFile(filePath: string): string | undefined {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > 512 * 1024) return undefined;
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

function walkFiles(
  root: string,
  options: { maxDepth: number; match: (name: string) => boolean },
): string[] {
  const files: string[] = [];
  const visit = (directory: string, depth: number): void => {
    if (depth > options.maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        visit(fullPath, depth + 1);
      } else if (entry.isFile() && options.match(entry.name)) {
        files.push(fullPath);
      }
    }
  };
  visit(root, 0);
  return files;
}

export function discoverCommands(roots: readonly string[]): CustomCommand[] {
  const commands: CustomCommand[] = [];
  const seen = new Set<string>();
  for (const root of roots) {
    for (const extensionRoot of EXTENSION_ROOTS) {
      const commandDir = path.join(root, extensionRoot, "commands");
      const files = walkFiles(commandDir, {
        maxDepth: 3,
        match: (name) => name.toLowerCase().endsWith(".md"),
      });
      for (const file of files) {
        const relative = path.relative(commandDir, file);
        const name = relative
          .slice(0, -3)
          .split(path.sep)
          .join("-")
          .replace(/[^A-Za-z0-9_-]/gu, "-")
          .replace(/-+/gu, "-")
          .toLowerCase();
        if (name.length === 0 || seen.has(name)) continue;
        const text = readTextFile(file);
        if (text === undefined) continue;
        const parsed = parseFrontmatter(text);
        if (parsed.body.trim().length === 0) continue;
        seen.add(name);
        commands.push({
          name,
          ...(parsed.attributes.description === undefined
            ? {}
            : { description: parsed.attributes.description }),
          template: parsed.body,
          path: file,
        });
      }
    }
  }
  return commands;
}

function splitCommandArguments(raw: string): string[] {
  const args: string[] = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/gu;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(raw)) !== null) {
    args.push(match[1] ?? match[2] ?? match[3] ?? "");
  }
  return args;
}

export function expandCustomCommand(command: CustomCommand, argumentsText: string): string {
  const args = splitCommandArguments(argumentsText);
  const trimmedArguments = argumentsText.trim();
  const expanded = command.template.replace(
    /\$(ARGUMENTS|ARG|\d+)\b/giu,
    (_match, placeholder: string) => {
      const normalized = placeholder.toUpperCase();
      if (normalized === "ARGUMENTS" || normalized === "ARG") return trimmedArguments;
      return args[Number(placeholder) - 1] ?? "";
    },
  );
  if (trimmedArguments.length > 0 && !/\$(?:ARGUMENTS|ARG|\d+)\b/iu.test(command.template)) {
    return `${expanded.trimEnd()}\n\nArguments: ${trimmedArguments}`.trim();
  }
  return expanded.trim();
}

export function discoverSkills(
  roots: readonly string[],
  personalHome: string = os.homedir(),
): SkillInfo[] {
  const skills: SkillInfo[] = [];
  const seen = new Set<string>();
  const skillRoots = [...EXTENSION_ROOTS, ".codex"];
  for (const root of [...roots, personalHome]) {
    for (const extensionRoot of skillRoots) {
      const baseDir = path.join(root, extensionRoot, "skills");
      const directories = extensionRoot === ".codex"
        ? [baseDir, path.join(baseDir, ".system")]
        : [baseDir];
      for (const skillsDir of directories) {
        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(skillsDir, { withFileTypes: true });
        } catch {
          continue;
        }
        entries.sort((left, right) => left.name.localeCompare(right.name));
        for (const entry of entries) {
          if (!entry.isDirectory() || SKIP_DIRS.has(entry.name)) continue;
          const skillPath = path.join(skillsDir, entry.name, "SKILL.md");
          const text = readTextFile(skillPath);
          if (text === undefined) continue;
          const parsed = parseFrontmatter(text);
          const name = parsed.attributes.name?.trim() || entry.name;
          const id = name.replace(/[^A-Za-z0-9_-]/gu, "-");
          const normalizedId = id.toLowerCase();
          if (id.length === 0 || seen.has(normalizedId)) continue;
          const description =
            parsed.attributes.description?.trim() ||
            parsed.body
              .split(/\r?\n/u)
              .map((line) => line.replace(/^#+\s*/u, "").trim())
              .find((line) => line.length > 0) ||
            `Skill ${name}`;
          seen.add(normalizedId);
          skills.push({
            id,
            name,
            description,
            body: parsed.body,
            path: skillPath,
            disableModelInvocation: /^(?:true|"true"|'true')(?:\s+#.*)?$/iu.test(
              parsed.attributes["disable-model-invocation"] ?? "",
            ),
          });
        }
      }
    }
  }
  return skills;
}

export function loadSkill(
  roots: readonly string[],
  id: string,
  personalHome?: string,
): SkillInfo | undefined {
  const normalized = id.trim();
  return discoverSkills(roots, personalHome).find(
    (skill) =>
      skill.id.toLowerCase() === normalized.toLowerCase() ||
      skill.name.toLowerCase() === normalized.toLowerCase(),
  );
}

function parseHookEntry(event: string, raw: unknown): HookDefinition | undefined {
  if (!isRecord(raw)) return undefined;
  const entryEvent = typeof raw.event === "string" && raw.event.trim().length > 0 ? raw.event.trim() : event;
  const command = typeof raw.command === "string" ? raw.command : undefined;
  if (command === undefined || command.trim().length === 0) return undefined;
  const matcher =
    typeof raw.matcher === "string"
      ? raw.matcher
      : typeof raw.tool === "string"
        ? raw.tool
        : undefined;
  const timeoutRaw = raw.timeoutMs ?? raw.timeout_ms ?? raw.timeout;
  const timeoutMs =
    typeof timeoutRaw === "number" && Number.isFinite(timeoutRaw) && timeoutRaw >= 100
      ? Math.floor(timeoutRaw)
      : undefined;
  const name = typeof raw.name === "string" ? raw.name : undefined;
  return {
    event: entryEvent,
    ...(matcher === undefined ? {} : { matcher }),
    command,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(name === undefined ? {} : { name }),
  };
}

function parseHooksDocument(raw: unknown): HookDefinition[] {
  const entries: HookDefinition[] = [];
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      const parsed = parseHookEntry("", entry);
      if (parsed !== undefined) entries.push(parsed);
    }
    return entries;
  }
  if (!isRecord(raw)) return entries;
  if (Array.isArray(raw.hooks)) {
    for (const entry of raw.hooks) {
      const parsed = parseHookEntry("", entry);
      if (parsed !== undefined) entries.push(parsed);
    }
    return entries;
  }
  for (const [event, value] of Object.entries(raw)) {
    if (Array.isArray(value)) {
      for (const entry of value) {
        const parsed = parseHookEntry(event, entry);
        if (parsed !== undefined) entries.push(parsed);
      }
    } else {
      const parsed = parseHookEntry(event, value);
      if (parsed !== undefined) entries.push(parsed);
    }
  }
  return entries;
}

function findHookFilesForRoot(root: string): string[] {
  const files: string[] = [];
  for (const extensionRoot of EXTENSION_ROOTS) {
    const base = path.join(root, extensionRoot);
    const direct = path.join(base, "hooks.json");
    if (fs.existsSync(direct)) files.push(direct);
    const hooksDir = path.join(base, "hooks");
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(hooksDir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (entry.isFile() && entry.name.toLowerCase().endsWith(".json")) {
        files.push(path.join(hooksDir, entry.name));
      }
    }
  }
  return files;
}

function findPluginFilesForRoot(root: string): string[] {
  const files: string[] = [];
  for (const extensionRoot of EXTENSION_ROOTS) {
    const pluginsDir = path.join(root, extensionRoot, "plugins");
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(pluginsDir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (entry.isFile() && /\.(?:mjs|js|cjs)$/iu.test(entry.name)) {
        files.push(path.join(pluginsDir, entry.name));
      }
    }
  }
  return files;
}

function canonicalizeTrustPath(input: string): string {
  const resolved = path.resolve(input);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

function isPathWithinTrustedDir(candidate: string, trustedDir: string): boolean {
  const normalizedCandidate =
    process.platform === "win32" ? candidate.toLowerCase() : candidate;
  const normalizedTrusted =
    process.platform === "win32" ? trustedDir.toLowerCase() : trustedDir;
  const relative = path.relative(normalizedTrusted, normalizedCandidate);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

export function discoverExtensionSources(roots: readonly string[]): ExtensionSources {
  const hookFiles: string[] = [];
  const pluginFiles: string[] = [];
  const rootsWithExtensions: string[] = [];
  for (const root of roots) {
    const rootHookFiles = findHookFilesForRoot(root).filter((file) => {
      const text = readTextFile(file);
      if (text === undefined) return false;
      try {
        return parseHooksDocument(JSON.parse(text)).length > 0;
      } catch {
        return false;
      }
    });
    const rootPluginFiles = findPluginFilesForRoot(root);
    if (rootHookFiles.length > 0 || rootPluginFiles.length > 0) {
      rootsWithExtensions.push(root);
    }
    hookFiles.push(...rootHookFiles);
    pluginFiles.push(...rootPluginFiles);
  }
  return { hookFiles, pluginFiles, rootsWithExtensions };
}

export function isWorkspaceTrustedForExtensions(
  roots: readonly string[],
  trustedDirs: readonly string[] | undefined,
): boolean {
  if (roots.length === 0) return true;
  if (trustedDirs === undefined || trustedDirs.length === 0) return false;
  const canonicalTrusted = trustedDirs
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => canonicalizeTrustPath(entry));
  if (canonicalTrusted.length === 0) return false;
  return roots.every((root) => {
    const canonicalRoot = canonicalizeTrustPath(root);
    return canonicalTrusted.some((trusted) => isPathWithinTrustedDir(canonicalRoot, trusted));
  });
}

export function loadHookDefinitionsFromFiles(files: readonly string[]): HookDefinition[] {
  const hooks: HookDefinition[] = [];
  for (const file of files) {
    const text = readTextFile(file);
    if (text === undefined) continue;
    try {
      const parsed: unknown = JSON.parse(text);
      hooks.push(...parseHooksDocument(parsed));
    } catch {
      // Invalid hook JSON files are skipped.
    }
  }
  return hooks;
}

export function loadHookDefinitions(roots: readonly string[]): HookDefinition[] {
  const files: string[] = [];
  for (const root of roots) {
    files.push(...findHookFilesForRoot(root));
  }
  return loadHookDefinitionsFromFiles(files);
}

function normalizePluginTool(name: string, raw: unknown): PluginTool | undefined {
  if (!isRecord(raw)) return undefined;
  const description = typeof raw.description === "string" ? raw.description : "";
  const parameters = isRecord(raw.parameters)
    ? raw.parameters
    : isRecord(raw.inputSchema)
      ? raw.inputSchema
      : { type: "object", properties: {} };
  if (typeof raw.execute !== "function") return undefined;
  const kind =
    raw.kind === "read" ||
    raw.kind === "edit" ||
    raw.kind === "execute" ||
    raw.kind === "search" ||
    raw.kind === "other"
      ? raw.kind
      : undefined;
  return {
    name: typeof raw.name === "string" && raw.name.trim().length > 0 ? raw.name.trim() : name,
    ...(typeof raw.title === "string" ? { title: raw.title } : {}),
    description,
    parameters,
    ...(kind === undefined ? {} : { kind }),
    ...(typeof raw.requiresPermission === "boolean"
      ? { requiresPermission: raw.requiresPermission }
      : {}),
    execute: raw.execute.bind(raw),
  };
}

function normalizePluginHooks(pluginName: string, raw: unknown): HookDefinition[] {
  const hooks: HookDefinition[] = [];
  const list = Array.isArray(raw) ? raw : undefined;
  if (list !== undefined) {
    for (const entry of list) {
      if (!isRecord(entry)) continue;
      const event = typeof entry.event === "string" ? entry.event.trim() : "";
      const run = entry.run ?? entry.handler;
      if (event.length === 0 || typeof run !== "function") continue;
      hooks.push({
        event,
        ...(typeof entry.matcher === "string" ? { matcher: entry.matcher } : {}),
        name: `${pluginName}${typeof entry.name === "string" ? `:${entry.name}` : ""}`,
        run: run as HookRun,
      });
    }
    return hooks;
  }
  if (isRecord(raw)) {
    for (const [event, value] of Object.entries(raw)) {
      const entries = Array.isArray(value) ? value : [value];
      for (const entry of entries) {
        if (!isRecord(entry)) continue;
        const run = entry.run ?? entry.handler;
        if (typeof run !== "function") continue;
        hooks.push({
          event,
          ...(typeof entry.matcher === "string" ? { matcher: entry.matcher } : {}),
          ...(typeof entry.name === "string" ? { name: entry.name } : {}),
          run: run as HookRun,
        });
      }
    }
  }
  return hooks;
}

export async function loadPluginsFromFiles(files: readonly string[]): Promise<LoadedPlugins> {
  const names: string[] = [];
  const tools: PluginTool[] = [];
  const hooks: HookDefinition[] = [];
  const seenTools = new Set<string>();
  for (const filePath of files) {
    try {
      const moduleUrl = `${pathToFileURL(filePath).href}?mtime=${fs.statSync(filePath).mtimeMs}`;
      const imported: unknown = await import(moduleUrl);
      const rawModule = isRecord(imported) && "default" in imported ? imported.default : imported;
      if (!isRecord(rawModule)) continue;
      const pluginName =
        typeof rawModule.name === "string" && rawModule.name.trim().length > 0
          ? rawModule.name.trim()
          : path.basename(filePath, path.extname(filePath));
      names.push(pluginName);
      const rawTools = Array.isArray(rawModule.tools) ? rawModule.tools : [];
      for (const rawTool of rawTools) {
        if (!isRecord(rawTool)) continue;
        const toolName = typeof rawTool.name === "string" ? rawTool.name.trim() : "";
        if (toolName.length === 0 || seenTools.has(toolName)) continue;
        const normalized = normalizePluginTool(toolName, rawTool);
        if (normalized === undefined) continue;
        seenTools.add(normalized.name);
        tools.push(normalized);
      }
      hooks.push(...normalizePluginHooks(pluginName, rawModule.hooks));
    } catch {
      // Invalid or throwing plugin files are skipped.
    }
  }
  return { names, tools, hooks };
}

export async function loadPlugins(roots: readonly string[]): Promise<LoadedPlugins> {
  const files: string[] = [];
  for (const root of roots) {
    files.push(...findPluginFilesForRoot(root));
  }
  return await loadPluginsFromFiles(files);
}

export function hookMatchesTool(hook: HookDefinition, toolName: string): boolean {
  if (hook.matcher === undefined || hook.matcher.trim().length === 0) return true;
  const matcher = hook.matcher.trim();
  if (matcher === "*") return true;
  if (matcher === toolName) return true;
  try {
    const pattern = new RegExp(`^${matcher.replace(/[.+^${}()|[\]\\]/gu, "\\$&").replace(/\*/gu, ".*")}$`, "u");
    return pattern.test(toolName);
  } catch {
    return false;
  }
}
