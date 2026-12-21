import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

import { MAX_TIMER_DELAY_MS } from "./config.js";
import type { ToolContext, ToolKind } from "./types.js";

const EXTENSION_ROOTS = [
  ".pocket-harness",
  ".agents",
  ".opencode",
  ".claude",
] as const;
const KNOWN_HOOK_EVENTS = new Set([
  "beforeTool",
  "afterTool",
  "userPromptSubmit",
  "sessionStart",
]);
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

export interface CachedSkillFile {
  signature: string;
  skill: SkillInfo;
}

const MAX_SKILL_FILE_CACHE_ENTRIES = 64;

function normalizePathForCompare(target: string): string {
  const resolved = path.resolve(target);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function parseSkillFile(skillPath: string, entryName: string, text: string): SkillInfo | undefined {
  const parsed = parseFrontmatter(text);
  const name = parsed.attributes.name?.trim() || entryName;
  const id = name.replace(/[^A-Za-z0-9_-]/gu, "-");
  if (id.length === 0) return undefined;
  const description =
    parsed.attributes.description?.trim() ||
    parsed.body
      .split(/\r?\n/u)
      .map((line) => line.replace(/^#+\s*/u, "").trim())
      .find((line) => line.length > 0) ||
    `Skill ${name}`;
  return {
    id,
    name,
    description,
    body: parsed.body,
    path: skillPath,
    disableModelInvocation: /^(?:true|"true"|'true')(?:\s+#.*)?$/iu.test(
      parsed.attributes["disable-model-invocation"] ?? "",
    ),
  };
}

function skillDirectoriesForRoots(
  roots: readonly string[],
  personalHome: string = os.homedir(),
): string[] {
  const skillRoots = [...EXTENSION_ROOTS, ".codex"];
  const canonicalHome = canonicalizePath(personalHome);
  const directories: string[] = [];
  for (const [root, allowedRoots] of [
    ...roots.map((root) => [root, path.relative(canonicalHome, canonicalizePath(root)) === "" ? [".pocket-harness"] : skillRoots] as const),
    [personalHome, [".pocket-harness"]] as const,
  ]) {
    for (const extensionRoot of allowedRoots) {
      const baseDir = path.join(root, extensionRoot, "skills");
      directories.push(baseDir);
      if (extensionRoot === ".codex") {
        directories.push(path.join(baseDir, ".system"));
      }
    }
  }
  return directories;
}

export function discoverSkills(
  roots: readonly string[],
  personalHome: string = os.homedir(),
): SkillInfo[] {
  const skills: SkillInfo[] = [];
  const seen = new Set<string>();
  for (const skillsDir of skillDirectoriesForRoots(roots, personalHome)) {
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
      const skill = parseSkillFile(skillPath, entry.name, text);
      if (skill === undefined) continue;
      const normalizedId = skill.id.toLowerCase();
      if (seen.has(normalizedId)) continue;
      seen.add(normalizedId);
      skills.push(skill);
    }
  }
  return skills;
}

/**
 * Resolve specific previously-loaded skill file paths directly without scanning
 * every skill directory. Reuses in-memory parsed content when file metadata is
 * unchanged, while still enforcing workspace/home skill directory scoping and
 * picking up live edits or deletions immediately.
 */
export function loadSkillsByPaths(
  roots: readonly string[],
  skillPaths: readonly string[],
  cache?: Map<string, CachedSkillFile>,
  personalHome: string = os.homedir(),
): Map<string, SkillInfo> {
  const result = new Map<string, SkillInfo>();
  if (skillPaths.length === 0) return result;
  const allowedDirs = new Set(
    skillDirectoriesForRoots(roots, personalHome).map(normalizePathForCompare),
  );
  for (const skillPath of skillPaths) {
    if (result.has(skillPath)) continue;
    if (path.basename(skillPath) !== "SKILL.md") continue;
    const skillDir = path.dirname(skillPath);
    const entryName = path.basename(skillDir);
    if (entryName.length === 0 || SKIP_DIRS.has(entryName)) continue;
    const parentSkillsDir = path.dirname(skillDir);
    if (!allowedDirs.has(normalizePathForCompare(parentSkillsDir))) continue;
    try {
      if (!fs.lstatSync(skillDir).isDirectory()) {
        cache?.delete(skillPath);
        continue;
      }
      const stat = fs.statSync(skillPath, { bigint: true });
      if (!stat.isFile() || stat.size > 512n * 1024n) {
        cache?.delete(skillPath);
        continue;
      }
      const signature = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
      const cached = cache?.get(skillPath);
      if (cached !== undefined && cached.signature === signature) {
        result.set(skillPath, cached.skill);
        continue;
      }
      const text = fs.readFileSync(skillPath, "utf8");
      const skill = parseSkillFile(skillPath, entryName, text);
      if (skill === undefined) {
        cache?.delete(skillPath);
        continue;
      }
      if (cache !== undefined) {
        cache.delete(skillPath);
        cache.set(skillPath, { signature, skill });
        while (cache.size > MAX_SKILL_FILE_CACHE_ENTRIES) {
          cache.delete(cache.keys().next().value!);
        }
      }
      result.set(skillPath, skill);
    } catch {
      cache?.delete(skillPath);
    }
  }
  return result;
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

function parseHookEntry(
  event: string,
  raw: unknown,
  onWarning?: (message: string) => void,
  source?: string,
): HookDefinition | undefined {
  if (!isRecord(raw)) return undefined;
  const entryEvent = typeof raw.event === "string" && raw.event.trim().length > 0 ? raw.event.trim() : event.trim();
  if (entryEvent.length === 0) return undefined;
  if (!KNOWN_HOOK_EVENTS.has(entryEvent)) {
    onWarning?.(`Skipped hook with unknown event "${entryEvent}" in ${source ?? "hooks file"}.`);
    return undefined;
  }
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
      ? Math.min(MAX_TIMER_DELAY_MS, Math.floor(timeoutRaw))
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

function parseHooksDocument(
  raw: unknown,
  onWarning?: (message: string) => void,
  source?: string,
): HookDefinition[] {
  const label = source ?? "hooks file";
  const entries: HookDefinition[] = [];
  if (Array.isArray(raw)) {
    for (const [index, entry] of raw.entries()) {
      const parsed = parseHookEntry("", entry, onWarning, label);
      if (parsed === undefined) {
        if (!isRecord(entry) || typeof entry.event !== "string" || entry.event.trim().length === 0 || KNOWN_HOOK_EVENTS.has(entry.event.trim())) {
          onWarning?.(`Skipped invalid hook #${index + 1} in ${label}: requires event and command.`);
        }
        continue;
      }
      entries.push(parsed);
    }
    return entries;
  }
  if (!isRecord(raw)) {
    onWarning?.(`Skipped invalid hook document in ${label}: expected an array or object.`);
    return entries;
  }
  if (Array.isArray(raw.hooks)) {
    for (const [index, entry] of raw.hooks.entries()) {
      const parsed = parseHookEntry("", entry, onWarning, label);
      if (parsed === undefined) {
        if (!isRecord(entry) || typeof entry.event !== "string" || entry.event.trim().length === 0 || KNOWN_HOOK_EVENTS.has(entry.event.trim())) {
          onWarning?.(`Skipped invalid hook #${index + 1} in ${label}: requires event and command.`);
        }
        continue;
      }
      entries.push(parsed);
    }
    return entries;
  }
  for (const [event, value] of Object.entries(raw)) {
    const trimmedEvent = event.trim();
    const outerKnown = KNOWN_HOOK_EVENTS.has(trimmedEvent);
    if (Array.isArray(value)) {
      if (value.length === 0 && !outerKnown) {
        onWarning?.(`Skipped hook with unknown event "${event}" in ${label}.`);
        continue;
      }
      for (const [index, entry] of value.entries()) {
        const parsed = parseHookEntry(trimmedEvent, entry, onWarning, label);
        if (parsed === undefined) {
          const explicitEvent = isRecord(entry) && typeof entry.event === "string" ? entry.event.trim() : "";
          const hasExplicitEvent = explicitEvent.length > 0;
          if (hasExplicitEvent ? KNOWN_HOOK_EVENTS.has(explicitEvent) : outerKnown) {
            onWarning?.(`Skipped invalid "${hasExplicitEvent ? explicitEvent : trimmedEvent}" hook #${index + 1} in ${label}: requires command.`);
          } else if (!hasExplicitEvent && !outerKnown) {
            onWarning?.(`Skipped invalid hook #${index + 1} under "${event}" in ${label}: requires a valid event and command.`);
          }
          continue;
        }
        entries.push(parsed);
      }
    } else {
      const parsed = parseHookEntry(trimmedEvent, value, onWarning, label);
      if (parsed === undefined) {
        const explicitEvent = isRecord(value) && typeof value.event === "string" ? value.event.trim() : "";
        const hasExplicitEvent = explicitEvent.length > 0;
        if (hasExplicitEvent ? KNOWN_HOOK_EVENTS.has(explicitEvent) : outerKnown) {
          onWarning?.(`Skipped invalid "${hasExplicitEvent ? explicitEvent : trimmedEvent}" hook in ${label}: requires command.`);
        } else if (!hasExplicitEvent && !outerKnown) {
          onWarning?.(`Skipped hook with unknown event "${event}" in ${label}.`);
        }
        continue;
      }
      entries.push(parsed);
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

function canonicalizePath(input: string): string {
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

export function discoverExtensionSources(
  roots: readonly string[],
  onWarning?: (message: string) => void,
): ExtensionSources {
  const hookFiles: string[] = [];
  const pluginFiles: string[] = [];
  const rootsWithExtensions: string[] = [];
  for (const root of roots) {
    const rootHookFiles = findHookFilesForRoot(root).filter((file) => {
      const text = readTextFile(file);
      if (text === undefined) {
        onWarning?.(`Skipped unreadable or oversized hook file: ${file}`);
        return false;
      }
      try {
        const parsed = parseHooksDocument(JSON.parse(text), onWarning, file);
        if (parsed.length === 0) {
          onWarning?.(`Skipped hook file with no valid hook entries: ${file}`);
          return false;
        }
        return true;
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        onWarning?.(`Skipped invalid hook file ${file}: ${detail}`);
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
    .map((entry) => canonicalizePath(entry));
  if (canonicalTrusted.length === 0) return false;
  return roots.every((root) => {
    const canonicalRoot = canonicalizePath(root);
    return canonicalTrusted.some((trusted) => isPathWithinTrustedDir(canonicalRoot, trusted));
  });
}

export function loadHookDefinitionsFromFiles(
  files: readonly string[],
  onWarning?: (message: string) => void,
): HookDefinition[] {
  const hooks: HookDefinition[] = [];
  for (const file of files) {
    const text = readTextFile(file);
    if (text === undefined) {
      onWarning?.(`Skipped unreadable or oversized hook file: ${file}`);
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(text);
      hooks.push(...parseHooksDocument(parsed, undefined, file));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      onWarning?.(`Skipped invalid hook file ${file}: ${detail}`);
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

function normalizePluginHooks(
  pluginName: string,
  raw: unknown,
  filePath?: string,
  onWarning?: (message: string) => void,
): HookDefinition[] {
  const hooks: HookDefinition[] = [];
  const list = Array.isArray(raw) ? raw : undefined;
  if (list !== undefined) {
    for (const [index, entry] of list.entries()) {
      if (!isRecord(entry)) {
        onWarning?.(`Skipped invalid hook #${index + 1} in plugin ${filePath ?? pluginName}: expected an object.`);
        continue;
      }
      const event = typeof entry.event === "string" ? entry.event.trim() : "";
      const run = entry.run ?? entry.handler;
      if (event.length === 0 || typeof run !== "function") {
        onWarning?.(`Skipped invalid hook #${index + 1} in plugin ${filePath ?? pluginName}: requires event and run handler.`);
        continue;
      }
      if (!KNOWN_HOOK_EVENTS.has(event)) {
        onWarning?.(`Skipped hook #${index + 1} with unknown event "${event}" in plugin ${filePath ?? pluginName}.`);
        continue;
      }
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
      const trimmedEvent = event.trim();
      if (!KNOWN_HOOK_EVENTS.has(trimmedEvent)) {
        onWarning?.(`Skipped hook with unknown event "${event}" in plugin ${filePath ?? pluginName}.`);
        continue;
      }
      const entries = Array.isArray(value) ? value : [value];
      for (const entry of entries) {
        if (!isRecord(entry)) {
          onWarning?.(`Skipped invalid "${trimmedEvent}" hook in plugin ${filePath ?? pluginName}: expected an object.`);
          continue;
        }
        const run = entry.run ?? entry.handler;
        if (typeof run !== "function") {
          onWarning?.(`Skipped invalid "${trimmedEvent}" hook in plugin ${filePath ?? pluginName}: missing run handler.`);
          continue;
        }
        hooks.push({
          event: trimmedEvent,
          ...(typeof entry.matcher === "string" ? { matcher: entry.matcher } : {}),
          ...(typeof entry.name === "string" ? { name: entry.name } : {}),
          run: run as HookRun,
        });
      }
    }
  } else if (raw !== undefined) {
    onWarning?.(`Skipped invalid hooks export in plugin ${filePath ?? pluginName}: expected an array or object.`);
  }
  return hooks;
}

export async function loadPluginsFromFiles(
  files: readonly string[],
  onWarning?: (message: string) => void,
): Promise<LoadedPlugins> {
  const names: string[] = [];
  const tools: PluginTool[] = [];
  const hooks: HookDefinition[] = [];
  const seenTools = new Set<string>();
  for (const filePath of files) {
    try {
      const moduleUrl = `${pathToFileURL(filePath).href}?mtime=${fs.statSync(filePath).mtimeMs}`;
      const imported: unknown = await import(moduleUrl);
      const rawModule = isRecord(imported) && "default" in imported ? imported.default : imported;
      if (!isRecord(rawModule)) {
        onWarning?.(`Skipped plugin ${filePath}: default export must be an object.`);
        continue;
      }
      const pluginName =
        typeof rawModule.name === "string" && rawModule.name.trim().length > 0
          ? rawModule.name.trim()
          : path.basename(filePath, path.extname(filePath));
      names.push(pluginName);
      const rawTools = Array.isArray(rawModule.tools) ? rawModule.tools : [];
      if (rawModule.tools !== undefined && !Array.isArray(rawModule.tools)) {
        onWarning?.(`Skipped invalid tools export in plugin ${filePath}: expected an array.`);
      }
      for (const [index, rawTool] of rawTools.entries()) {
        if (!isRecord(rawTool)) {
          onWarning?.(`Skipped invalid tool #${index + 1} in plugin ${filePath}: expected an object.`);
          continue;
        }
        const toolName = typeof rawTool.name === "string" ? rawTool.name.trim() : "";
        if (toolName.length === 0) {
          onWarning?.(`Skipped invalid tool #${index + 1} in plugin ${filePath}: missing name.`);
          continue;
        }
        if (seenTools.has(toolName)) {
          onWarning?.(`Skipped duplicate tool "${toolName}" in plugin ${filePath}.`);
          continue;
        }
        const normalized = normalizePluginTool(toolName, rawTool);
        if (normalized === undefined) {
          onWarning?.(`Skipped invalid tool "${toolName}" in plugin ${filePath}: missing execute function.`);
          continue;
        }
        seenTools.add(normalized.name);
        tools.push(normalized);
      }
      hooks.push(...normalizePluginHooks(pluginName, rawModule.hooks, filePath, onWarning));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      onWarning?.(`Skipped plugin ${filePath}: ${detail}`);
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
