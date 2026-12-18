import * as fs from "node:fs";
import * as path from "node:path";

export interface GitIgnoreWalkOptions {
  root: string;
  maxFiles?: number;
  signal?: AbortSignal;
  state?: { truncated: boolean };
}

export interface WorkspaceFileEntry {
  absolutePath: string;
  relativePath: string;
}

export interface IgnoreRule {
  base: string;
  regex: RegExp;
  dirOnly: boolean;
  negated: boolean;
}

function toPosix(value: string): string {
  return value.split(path.sep).join("/");
}

function escapeRegexCharacter(character: string): string {
  return /[\\^$.*+?()[\]{}|]/u.test(character) ? `\\${character}` : character;
}

function globToRegexFragment(pattern: string): string {
  let output = "";
  let index = 0;
  while (index < pattern.length) {
    const character = pattern[index]!;
    if (character === "\\" && index + 1 < pattern.length) {
      output += escapeRegexCharacter(pattern[index + 1]!);
      index += 2;
      continue;
    }
    if (character === "*") {
      if (pattern[index + 1] === "*") {
        while (pattern[index + 1] === "*") index += 1;
        if (pattern[index + 1] === "/") {
          output += "(?:.*/)?";
          index += 1;
        } else {
          output += ".*";
        }
      } else {
        output += "[^/]*";
      }
      index += 1;
      continue;
    }
    if (character === "?") {
      output += "[^/]";
      index += 1;
      continue;
    }
    if (character === "[") {
      const close = pattern.indexOf("]", index + 1);
      if (close >= 0) {
        let content = pattern.slice(index + 1, close);
        if (content.startsWith("!")) content = `^${content.slice(1)}`;
        content = content.replace(/\\/gu, "\\\\");
        output += `[${content}]`;
        index = close + 1;
        continue;
      }
    }
    output += escapeRegexCharacter(character);
    index += 1;
  }
  return output;
}

export function compilePathGlob(pattern: string): RegExp {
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
    }
    return expanded.slice(0, 100);
  };
  const variants = expand(normalized, 0);
  return new RegExp(`^(?:${variants.map((variant) => globToRegexFragment(variant)).join("|")})$`, "u");
}

function parseIgnoreFile(text: string, base: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const rawLine of text.replace(/\r\n/gu, "\n").split("\n")) {
    if (rawLine.length === 0 || rawLine.startsWith("#")) continue;
    let line = rawLine;
    while (/[ \t]$/u.test(line)) {
      let backslashes = 0;
      for (let index = line.length - 2; index >= 0 && line[index] === "\\"; index--) backslashes++;
      if (backslashes % 2 === 1) break;
      line = line.slice(0, -1);
    }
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
    const body = globToRegexFragment(line);
    let regex: RegExp;
    try {
      regex =
        anchored || hasSlash
          ? new RegExp(`^${body}$`, "u")
          : new RegExp(`^(?:.*/)?${body}$`, "u");
    } catch {
      continue;
    }
    rules.push({ base, regex, dirOnly, negated });
  }
  return rules;
}

async function readIgnoreFile(filePath: string, base: string): Promise<IgnoreRule[]> {
  try {
    const text = await fs.promises.readFile(filePath, "utf8");
    return parseIgnoreFile(text, base);
  } catch {
    return [];
  }
}

async function readRulesForDirectory(directory: string, base: string): Promise<IgnoreRule[]> {
  // .gitignore in the directory has precedence over .git/info/exclude.
  return await readIgnoreFile(path.join(directory, ".gitignore"), base);
}

export function readIgnoreFileSync(filePath: string, base: string): IgnoreRule[] {
  try {
    const text = fs.readFileSync(filePath, "utf8");
    return parseIgnoreFile(text, base);
  } catch {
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
  if (relativeStart.startsWith("..") || path.isAbsolute(relativeStart)) return;
  const stats = await fs.promises.stat(start);
  const startIsDirectory = stats.isDirectory();
  const startDirectory = startIsDirectory ? start : path.dirname(start);
  const relativeStartDirectory = path.relative(root, startDirectory);
  const segments =
    relativeStartDirectory.length === 0 ? [] : relativeStartDirectory.split(path.sep).filter(Boolean);

  let rules: IgnoreRule[] = [
    ...(await readIgnoreFile(path.join(root, ".git", "info", "exclude"), "")),
    ...(await readRulesForDirectory(root, "")),
  ];
  let currentDirectory = root;
  for (const segment of segments) {
    const nextDirectory = path.join(currentDirectory, segment);
    const relativeDirectory =
      currentDirectory === root
        ? segment
        : toPosix(path.relative(root, nextDirectory));
    if (isIgnored(rules, relativeDirectory, true)) return;
    currentDirectory = nextDirectory;
    rules = [...rules, ...(await readRulesForDirectory(currentDirectory, relativeDirectory))];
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
        const childRules = [
          ...activeRules,
          ...(await readRulesForDirectory(fullPath, relativePath)),
        ];
        yield* visit(fullPath, relativePath, childRules);
      } else if (entry.isFile()) {
        if (isIgnored(activeRules, relativePath, false)) continue;
        yielded += 1;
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
    yield { absolutePath: start, relativePath: relativeFile };
  }
}
