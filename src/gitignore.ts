import * as fs from "node:fs";
import * as path from "node:path";

export interface GitIgnoreWalkState {
  truncated: boolean;
  visitedFiles?: number;
  unreadableDirs?: number;
}

export interface GitIgnoreWalkOptions {
  root: string;
  maxFiles?: number;
  signal?: AbortSignal;
  state?: GitIgnoreWalkState;
}

export interface WorkspaceFileEntry {
  absolutePath: string;
  relativePath: string;
}

export interface IgnoreRule {
  base: string;
  regex: GlobMatcher;
  dirOnly: boolean;
  negated: boolean;
}

function toPosix(value: string): string {
  return value.split(path.sep).join("/");
}

interface GlobMatcher { test(value: string): boolean }
type GlobToken = { kind: "literal"; value: string } | { kind: "class"; regex: RegExp } |
  { kind: "star" } | { kind: "globstar" } | { kind: "globstarSlash" } | { kind: "any" };
const MAX_GLOB_PATTERN_CHARS = 4096;
const MAX_GLOB_MATCH_WORK = 2_000_000;
class GlobLimitError extends Error {}

function tokenizeGlob(pattern: string): GlobToken[] {
  if (pattern.length > MAX_GLOB_PATTERN_CHARS) throw new GlobLimitError("Glob pattern is too long.");
  const tokens: GlobToken[] = [];
  const characters = Array.from(pattern);
  let index = 0;
  while (index < characters.length) {
    const character = characters[index]!;
    if (character === "\\" && index + 1 < characters.length) {
      tokens.push({ kind: "literal", value: characters[index + 1]! });
      index += 2;
      continue;
    }
    if (character === "*") {
      if (characters[index + 1] === "*") {
        while (characters[index + 1] === "*") index += 1;
        if (characters[index + 1] === "/") {
          tokens.push({ kind: "globstarSlash" });
          index += 1;
        } else {
          tokens.push({ kind: "globstar" });
        }
      } else {
        tokens.push({ kind: "star" });
      }
      index += 1;
      continue;
    }
    if (character === "?") {
      tokens.push({ kind: "any" });
      index += 1;
      continue;
    }
    if (character === "[") {
      const close = characters.indexOf("]", index + 1);
      if (close >= 0) {
        let content = characters.slice(index + 1, close).join("");
        if (content.startsWith("!")) content = `^${content.slice(1)}`;
        content = content.replace(/\\/gu, "\\\\");
        tokens.push({ kind: "class", regex: new RegExp(`^[${content}]$`, "u") });
        index = close + 1;
        continue;
      }
    }
    tokens.push({ kind: "literal", value: character });
    index += 1;
  }
  return tokens;
}

function compileGlobPatterns(patterns: readonly string[]): GlobMatcher {
  const variants = patterns.map(tokenizeGlob);
  return { test(value: string): boolean {
    const chars = Array.from(value);
    const work = variants.reduce((total, tokens) => total + tokens.length * (chars.length + 1), 0);
    if (work > MAX_GLOB_MATCH_WORK) throw new GlobLimitError("Glob pattern is too complex for this path.");
    for (const tokens of variants) {
      let previous = new Uint8Array(chars.length + 1);
      previous[0] = 1;
      for (const token of tokens) {
        const next = new Uint8Array(chars.length + 1);
        if (token.kind === "star" || token.kind === "globstar") {
          next[0] = previous[0]!;
          for (let i = 0; i < chars.length; i++) {
            const matches = token.kind === "star" ? chars[i] !== "/" : !/[\n\r\u2028\u2029]/u.test(chars[i]!);
            next[i + 1] = previous[i + 1]! || (matches && next[i] !== 0) ? 1 : 0;
          }
        } else if (token.kind === "globstarSlash") {
          next.set(previous);
          let active = false;
          for (let i = 0; i < chars.length; i++) {
            active ||= previous[i] !== 0;
            if (/[\n\r\u2028\u2029]/u.test(chars[i]!)) active = false;
            else if (chars[i] === "/" && active) next[i + 1] = 1;
          }
        } else {
          for (let i = 0; i < chars.length; i++) {
            const matches = token.kind === "literal" ? token.value === chars[i] :
              token.kind === "any" ? chars[i] !== "/" : token.regex.test(chars[i]!);
            if (previous[i] !== 0 && matches) next[i + 1] = 1;
          }
        }
        previous = next;
      }
      if (previous[chars.length] !== 0) return true;
    }
    return false;
  } };
}

export function compilePathGlob(pattern: string): GlobMatcher {
  if (pattern.length > MAX_GLOB_PATTERN_CHARS) throw new GlobLimitError("Glob pattern is too long.");
  const normalized = pattern.replace(/\\/gu, "/").replace(/^\.\//u, "");
  const expand = (value: string, depth: number): string[] => {
    if (depth > 4) return [value];
    const open = value.indexOf("{");
    if (open < 0) return [value];
    const close = value.indexOf("}", open + 1);
    if (close < 0) return [value];
    const prefix = value.slice(0, open);
    const content = value.slice(open + 1, close);
    const suffix = value.slice(close + 1);
    const parts: string[] = [];
    let current = "";
    let depthCount = 0;
    for (const character of content) {
      if (character === "{") depthCount += 1;
      if (character === "}") depthCount -= 1;
      if (character === "," && depthCount === 0) {
        parts.push(current);
        current = "";
      } else {
        current += character;
      }
    }
    parts.push(current);
    if (parts.length <= 1) return [value];
    const expanded: string[] = [];
    for (const part of parts) {
      expanded.push(...expand(`${prefix}${part}${suffix}`, depth + 1));
      if (expanded.length >= 100) break;
    }
    return expanded.slice(0, 100);
  };
  const variants = expand(normalized, 0);
  return compileGlobPatterns(variants);
}

function parseIgnoreFile(text: string, base: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const rawLine of text.replace(/\r\n/gu, "\n").split("\n")) {
    if (rawLine.length === 0 || rawLine.startsWith("#")) continue;
    let end = rawLine.length;
    while (end > 0 && (rawLine[end - 1] === " " || rawLine[end - 1] === "\t")) {
      let backslashes = 0;
      for (let index = end - 2; index >= 0 && rawLine[index] === "\\"; index--) backslashes++;
      if (backslashes % 2 === 1) break;
      end--;
    }
    let line = rawLine.slice(0, end);
    if (line.length === 0) continue;
    let negated = false;
    if (line.startsWith("!")) {
      negated = true;
      line = line.slice(1);
    } else if (line.startsWith("\\!") || line.startsWith("\\#")) {
      line = line.slice(1);
    }
    if (line.length === 0) continue;
    let dirOnly = false;
    if (line.endsWith("/")) {
      dirOnly = true;
      line = line.slice(0, -1);
    }
    let anchored = false;
    if (line.startsWith("/")) {
      anchored = true;
      line = line.slice(1);
    }
    if (line.length === 0) continue;
    const hasSlash = line.includes("/");
    let regex: GlobMatcher;
    try {
      regex = compileGlobPatterns([anchored || hasSlash ? line : `**/${line}`]);
    } catch (error) {
      if (error instanceof GlobLimitError) throw error;
      continue;
    }
    rules.push({ base, regex, dirOnly, negated });
  }
  return rules;
}

function isMissingIgnoreFileError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

async function readIgnoreFile(
  filePath: string,
  base: string,
): Promise<{ rules: IgnoreRule[]; unreadable: boolean }> {
  try {
    const text = await fs.promises.readFile(filePath, "utf8");
    return { rules: parseIgnoreFile(text, base), unreadable: false };
  } catch (error) {
    if (error instanceof GlobLimitError) throw error;
    if (isMissingIgnoreFileError(error)) return { rules: [], unreadable: false };
    return { rules: [], unreadable: true };
  }
}

async function readRulesForDirectory(
  directory: string,
  base: string,
): Promise<{ rules: IgnoreRule[]; unreadable: boolean }> {
  // .gitignore in the directory has precedence over .git/info/exclude.
  return await readIgnoreFile(path.join(directory, ".gitignore"), base);
}

export function readIgnoreFileSync(filePath: string, base: string): IgnoreRule[] {
  try {
    const text = fs.readFileSync(filePath, "utf8");
    return parseIgnoreFile(text, base);
  } catch (error) {
    if (error instanceof GlobLimitError) throw error;
    return [];
  }
}

export function readRulesForDirectorySync(directory: string, base: string): IgnoreRule[] {
  // .gitignore in the directory has precedence over .git/info/exclude.
  return readIgnoreFileSync(path.join(directory, ".gitignore"), base);
}

export function isIgnored(rules: readonly IgnoreRule[], relativePath: string, isDirectory: boolean): boolean {
  let ignored = false;
  for (const rule of rules) {
    let scopedPath = relativePath;
    if (rule.base.length > 0) {
      if (!relativePath.startsWith(`${rule.base}/`)) continue;
      scopedPath = relativePath.slice(rule.base.length + 1);
    }
    if (scopedPath.length === 0) continue;
    if (rule.dirOnly && !isDirectory) continue;
    if (rule.regex.test(scopedPath)) {
      ignored = !rule.negated;
    }
  }
  return ignored;
}

export async function* walkGitIgnoredFiles(
  startPath: string,
  options: GitIgnoreWalkOptions,
): AsyncGenerator<WorkspaceFileEntry> {
  const root = path.resolve(options.root);
  const start = path.resolve(startPath);
  const relativeStart = path.relative(root, start);
  if (relativeStart === ".." || relativeStart.startsWith(`..${path.sep}`) || path.isAbsolute(relativeStart)) return;
  const stats = await fs.promises.stat(start);
  const startIsDirectory = stats.isDirectory();
  const startDirectory = startIsDirectory ? start : path.dirname(start);
  const relativeStartDirectory = path.relative(root, startDirectory);
  const segments =
    relativeStartDirectory.length === 0 ? [] : relativeStartDirectory.split(path.sep).filter(Boolean);

  if (options.state !== undefined) {
    options.state.visitedFiles = 0;
    options.state.unreadableDirs = 0;
  }

  const recordUnreadable = (): void => {
    if (options.state !== undefined) {
      options.state.unreadableDirs = (options.state.unreadableDirs ?? 0) + 1;
    }
  };

  const gitExclude = await readIgnoreFile(path.join(root, ".git", "info", "exclude"), "");
  const rootIgnore = await readRulesForDirectory(root, "");
  if (gitExclude.unreadable || rootIgnore.unreadable) {
    recordUnreadable();
    return;
  }

  let rules: IgnoreRule[] = [...gitExclude.rules, ...rootIgnore.rules];
  let currentDirectory = root;
  for (const segment of segments) {
    const nextDirectory = path.join(currentDirectory, segment);
    const relativeDirectory =
      currentDirectory === root
        ? segment
        : toPosix(path.relative(root, nextDirectory));
    if (isIgnored(rules, relativeDirectory, true)) return;
    currentDirectory = nextDirectory;
    const segmentIgnore = await readRulesForDirectory(currentDirectory, relativeDirectory);
    if (segmentIgnore.unreadable) {
      recordUnreadable();
      return;
    }
    rules = [...rules, ...segmentIgnore.rules];
  }

  const maxFiles = options.maxFiles ?? Number.POSITIVE_INFINITY;
  let yielded = 0;
  const signal = options.signal;

  async function* visit(
    directory: string,
    relativeDirectory: string,
    activeRules: readonly IgnoreRule[],
  ): AsyncGenerator<WorkspaceFileEntry> {
    if (signal?.aborted) return;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(directory, { withFileTypes: true });
    } catch {
      recordUnreadable();
      return;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (signal?.aborted) return;
      if (yielded >= maxFiles) {
        if (options.state !== undefined) options.state.truncated = true;
        return;
      }
      const fullPath = path.join(directory, entry.name);
      const relativePath = relativeDirectory.length === 0 ? entry.name : `${relativeDirectory}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name === ".git") continue;
        if (isIgnored(activeRules, relativePath, true)) continue;
        const dirIgnore = await readRulesForDirectory(fullPath, relativePath);
        if (dirIgnore.unreadable) {
          recordUnreadable();
          continue;
        }
        const childRules = [...activeRules, ...dirIgnore.rules];
        yield* visit(fullPath, relativePath, childRules);
      } else if (entry.isFile()) {
        if (isIgnored(activeRules, relativePath, false)) continue;
        yielded += 1;
        if (options.state !== undefined) options.state.visitedFiles = yielded;
        yield { absolutePath: fullPath, relativePath };
      }
    }
  }

  if (startIsDirectory) {
    yield* visit(start, toPosix(path.relative(root, start)), rules);
    return;
  }
  const relativeFile = toPosix(path.relative(root, start));
  if (!isIgnored(rules, relativeFile, false)) {
    if (yielded >= maxFiles) {
      if (options.state !== undefined) options.state.truncated = true;
      return;
    }
    yielded += 1;
    if (options.state !== undefined) options.state.visitedFiles = yielded;
    yield { absolutePath: start, relativePath: relativeFile };
  }
}
