import * as path from "node:path";

export const MAX_OUTLINE_SIGNATURE_CHARS = 160;

export type OutlineLanguage =
  | "ts"
  | "js"
  | "python"
  | "go"
  | "rust"
  | "c"
  | "java"
  | "csharp"
  | "shell"
  | "markdown"
  | "json"
  | "yaml"
  | "toml";

export interface OutlineEntry {
  /** 1-based line number */
  line: number;
  /** 1-based inclusive end line of this symbol's scope (equals line for single-line / bodyless declarations) */
  endLine: number;
  kind: string;
  /** Cleaned declaration/heading signature */
  signature: string;
  /** Leading indentation in columns (tabs = 2 spaces) */
  indent: number;
}

export interface OutlineResult {
  supported: boolean;
  language: OutlineLanguage | null;
  entries: OutlineEntry[];
}

const EXTENSION_TO_LANGUAGE: Record<string, OutlineLanguage> = {
  ".ts": "ts",
  ".tsx": "ts",
  ".mts": "ts",
  ".cts": "ts",
  ".js": "js",
  ".jsx": "js",
  ".mjs": "js",
  ".cjs": "js",
  ".py": "python",
  ".pyi": "python",
  ".go": "go",
  ".rs": "rust",
  ".c": "c",
  ".h": "c",
  ".cc": "c",
  ".cpp": "c",
  ".cxx": "c",
  ".hh": "c",
  ".hpp": "c",
  ".hxx": "c",
  ".java": "java",
  ".cs": "csharp",
  ".sh": "shell",
  ".bash": "shell",
  ".zsh": "shell",
  ".md": "markdown",
  ".mdx": "markdown",
  ".markdown": "markdown",
  ".json": "json",
  ".jsonc": "json",
  ".yml": "yaml",
  ".yaml": "yaml",
  ".toml": "toml",
};

const CONTROL_KEYWORDS = new Set([
  "if",
  "else",
  "for",
  "while",
  "do",
  "switch",
  "case",
  "catch",
  "finally",
  "try",
  "return",
  "throw",
  "new",
  "delete",
  "typeof",
  "void",
  "await",
  "yield",
  "with",
  "super",
  "this",
  "sizeof",
]);

const BRACE_LANGUAGES = new Set<OutlineLanguage>([
  "ts",
  "js",
  "go",
  "rust",
  "c",
  "java",
  "csharp",
  "shell",
]);

const REGEX_PREFIX_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "typeof",
  "void",
  "delete",
  "in",
  "of",
  "instanceof",
  "new",
  "yield",
  "await",
  "else",
  "do",
]);

export function languageForFile(fileName: string): OutlineLanguage | null {
  const ext = path.extname(fileName).toLowerCase();
  return EXTENSION_TO_LANGUAGE[ext] ?? null;
}

export function measureIndent(line: string): number {
  let indent = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === " ") {
      indent += 1;
    } else if (ch === "\t") {
      indent += 2;
    } else {
      break;
    }
  }
  return indent;
}

function cleanSignature(raw: string): string {
  let text = raw.trim();
  if (text.endsWith("{")) {
    text = text.slice(0, -1).trimEnd();
  }
  if (text.length <= MAX_OUTLINE_SIGNATURE_CHARS) return text;
  return `${text.slice(0, MAX_OUTLINE_SIGNATURE_CHARS - 3)}...`;
}

interface CommentStripState {
  inBlockComment: boolean;
  inTemplate: boolean;
  inVerbatimString: boolean;
  verbatimInterpolated: boolean;
  verbatimInterpDepth: number;
  parenIsStatementStack: boolean[];
  lastClosedParenWasStatement: boolean;
}

interface StrippedLine {
  /** Code text with comments removed (string contents preserved for signature extraction). */
  code: string;
  /** Code text with comments, string contents, and JS regex literal contents removed (for brace/paren tracking). */
  structural: string;
  inBlockComment: boolean;
  inTemplate: boolean;
  inVerbatimString: boolean;
  verbatimInterpolated: boolean;
  verbatimInterpDepth: number;
  parenIsStatementStack: boolean[];
  lastClosedParenWasStatement: boolean;
}

const STATEMENT_PAREN_KEYWORDS = new Set(["if", "while", "for", "with"]);

function prevWordBefore(line: string, endExclusive: number): string {
  let j = endExclusive - 1;
  while (j >= 0 && (line[j] === " " || line[j] === "\t")) j -= 1;
  if (j < 0 || !/[A-Za-z0-9_$]/.test(line[j]!)) return "";
  let start = j;
  while (start > 0 && /[A-Za-z0-9_$]/.test(line[start - 1]!)) start -= 1;
  return line.slice(start, j + 1);
}

function canStartJsRegex(
  line: string,
  slashIndex: number,
  lastClosedParenWasStatement: boolean,
): boolean {
  let j = slashIndex - 1;
  while (j >= 0 && (line[j] === " " || line[j] === "\t")) j -= 1;
  if (j < 0) return true;
  const prev = line[j]!;
  if (prev === ")") return lastClosedParenWasStatement;
  if ((prev === "+" && line[j - 1] === "+") || (prev === "-" && line[j - 1] === "-")) {
    return false;
  }
  if ("([{,;:=!&|?+-*%^~<>".includes(prev)) return true;
  if (/[A-Za-z0-9_$]/.test(prev)) {
    return REGEX_PREFIX_KEYWORDS.has(prevWordBefore(line, j + 1));
  }
  return false;
}

function stripCCommentsAndStrings(
  line: string,
  state: CommentStripState,
  options: {
    allowTemplate: boolean;
    templateAllowsEscape: boolean;
    allowJsRegex: boolean;
    isRust: boolean;
    isCSharp: boolean;
  },
): StrippedLine {
  const len = line.length;
  let i = 0;
  let inBlock = state.inBlockComment;
  let inTemplate = state.inTemplate;
  let inVerbatim = state.inVerbatimString;
  let verbatimInterpolated = state.verbatimInterpolated;
  let verbatimInterpDepth = state.verbatimInterpDepth;

  const codeParts: string[] = [];
  const structParts: string[] = [];
  let codeSegStart = inBlock ? -1 : 0;
  let structSegStart = inBlock || inTemplate || inVerbatim ? -1 : 0;
  let modifiedCode = inBlock;
  let modifiedStruct = inBlock || inTemplate || inVerbatim;

  // O(N) guards for JS regex-literal scanning and statement-condition parens (`if (...) /re/`).
  let noMoreRegex = false;
  let noClosingBracket = false;
  const parenIsStatementStack = state.parenIsStatementStack;
  let lastClosedParenWasStatement = state.lastClosedParenWasStatement;

  const flushCode = (end: number): void => {
    if (codeSegStart >= 0 && end > codeSegStart) {
      codeParts.push(line.slice(codeSegStart, end));
    }
    codeSegStart = -1;
  };
  const flushStruct = (end: number): void => {
    if (structSegStart >= 0 && end > structSegStart) {
      structParts.push(line.slice(structSegStart, end));
    }
    structSegStart = -1;
  };

  while (i < len) {
    const ch = line[i]!;
    const next = line[i + 1];

    if (inBlock) {
      if (ch === "*" && next === "/") {
        inBlock = false;
        i += 2;
        codeSegStart = i;
        structSegStart = i;
      } else {
        i += 1;
      }
      continue;
    }

    if (inTemplate) {
      if (options.templateAllowsEscape && ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "`") {
        inTemplate = false;
        structParts.push("`");
        i += 1;
        structSegStart = i;
        continue;
      }
      i += 1;
      continue;
    }

    if (inVerbatim) {
      if (verbatimInterpolated && verbatimInterpDepth > 0) {
        if (ch === '"' || ch === "'") {
          const quote = ch;
          let s = i + 1;
          while (s < len) {
            if (line[s] === "\\") {
              s += 2;
              continue;
            }
            if (line[s] === quote) {
              s += 1;
              break;
            }
            s += 1;
          }
          i = s;
          continue;
        }
        if (ch === "{") {
          verbatimInterpDepth += 1;
        } else if (ch === "}") {
          verbatimInterpDepth -= 1;
        }
        i += 1;
        continue;
      }
      if (verbatimInterpolated) {
        if (ch === "{" && next === "{") {
          i += 2;
          continue;
        }
        if (ch === "}" && next === "}") {
          i += 2;
          continue;
        }
        if (ch === "{") {
          verbatimInterpDepth = 1;
          i += 1;
          continue;
        }
      }
      if (ch === '"') {
        if (next === '"') {
          i += 2;
          continue;
        }
        inVerbatim = false;
        verbatimInterpolated = false;
        verbatimInterpDepth = 0;
        structParts.push('"');
        i += 1;
        structSegStart = i;
        continue;
      }
      i += 1;
      continue;
    }

    // Track statement-condition parens for JS regex-after-`if (...)` detection.
    if (options.allowJsRegex) {
      if (ch === "(") {
        parenIsStatementStack.push(STATEMENT_PAREN_KEYWORDS.has(prevWordBefore(line, i)));
        lastClosedParenWasStatement = false;
        i += 1;
        continue;
      }
      if (ch === ")") {
        lastClosedParenWasStatement = parenIsStatementStack.pop() ?? false;
        i += 1;
        continue;
      }
    }

    // Outside block comments, multiline templates, and verbatim strings
    if (ch === "/" && next === "/") {
      flushCode(i);
      flushStruct(i);
      modifiedCode = true;
      modifiedStruct = true;
      i = len;
      break;
    }
    if (ch === "/" && next === "*") {
      flushCode(i);
      flushStruct(i);
      modifiedCode = true;
      modifiedStruct = true;
      inBlock = true;
      i += 2;
      continue;
    }
    if (
      ch === "/" &&
      options.allowJsRegex &&
      !noMoreRegex &&
      canStartJsRegex(line, i, lastClosedParenWasStatement)
    ) {
      let r = i + 1;
      let inClass = false;
      let abortedOnUnclosedBracket = false;
      let closed = false;
      while (r < len) {
        const rc = line[r]!;
        if (rc === "\\") {
          r += 2;
          continue;
        }
        if (rc === "[" && !inClass) {
          if (noClosingBracket) {
            abortedOnUnclosedBracket = true;
            break;
          }
          inClass = true;
          r += 1;
          continue;
        }
        if (rc === "]" && inClass) {
          inClass = false;
          r += 1;
          continue;
        }
        if (rc === "/" && !inClass) {
          closed = true;
          r += 1;
          while (r < len && /[a-zA-Z]/.test(line[r]!)) r += 1;
          break;
        }
        r += 1;
      }
      if (closed) {
        flushStruct(i);
        modifiedStruct = true;
        structParts.push("//");
        i = r;
        structSegStart = i;
        lastClosedParenWasStatement = false;
        continue;
      }
      if (!abortedOnUnclosedBracket) {
        if (inClass) {
          noClosingBracket = true;
        } else {
          noMoreRegex = true;
        }
      }
    }
    if (
      options.isCSharp &&
      ((ch === "@" && next === '"') ||
        (((ch === "@" && next === "$") || (ch === "$" && next === "@")) && line[i + 2] === '"'))
    ) {
      const prefixLen = next === '"' ? 2 : 3;
      flushStruct(i);
      modifiedStruct = true;
      structParts.push('@"');
      inVerbatim = true;
      verbatimInterpolated = prefixLen === 3;
      verbatimInterpDepth = 0;
      i += prefixLen;
      continue;
    }
    if (ch === '"') {
      flushStruct(i);
      modifiedStruct = true;
      let s = i + 1;
      while (s < len) {
        if (line[s] === "\\") {
          s += 2;
          continue;
        }
        if (line[s] === '"') {
          s += 1;
          break;
        }
        s += 1;
      }
      structParts.push('""');
      i = s;
      structSegStart = i;
      continue;
    }
    if (ch === "'") {
      const isCharOrString = options.isRust
        ? next === "\\" || (next !== undefined && line[i + 2] === "'")
        : true;
      if (isCharOrString) {
        flushStruct(i);
        modifiedStruct = true;
        let s = i + 1;
        while (s < len) {
          if (line[s] === "\\") {
            s += 2;
            continue;
          }
          if (line[s] === "'") {
            s += 1;
            break;
          }
          s += 1;
        }
        structParts.push("''");
        i = s;
        structSegStart = i;
        continue;
      }
    }
    if (ch === "`" && options.allowTemplate) {
      flushStruct(i);
      modifiedStruct = true;
      structParts.push("`");
      inTemplate = true;
      i += 1;
      continue;
    }

    if (ch !== " " && ch !== "\t") {
      lastClosedParenWasStatement = false;
    }
    i += 1;
  }

  flushCode(len);
  flushStruct(len);

  return {
    code: modifiedCode ? codeParts.join("") : line,
    structural: modifiedStruct ? structParts.join("") : line,
    inBlockComment: inBlock,
    inTemplate,
    inVerbatimString: inVerbatim,
    verbatimInterpolated,
    verbatimInterpDepth,
    parenIsStatementStack,
    lastClosedParenWasStatement,
  };
}

function stripShellCommentAndStrings(line: string): {
  code: string;
  structural: string;
  heredocs: Array<{ delimiter: string; stripTabs: boolean }>;
} {
  const len = line.length;
  const codeParts: string[] = [];
  const structParts: string[] = [];
  let codeSegStart = 0;
  let structSegStart = 0;
  let modifiedCode = false;
  let modifiedStruct = false;
  const heredocs: Array<{ delimiter: string; stripTabs: boolean }> = [];

  const flushCode = (end: number): void => {
    if (codeSegStart >= 0 && end > codeSegStart) codeParts.push(line.slice(codeSegStart, end));
    codeSegStart = -1;
  };
  const flushStruct = (end: number): void => {
    if (structSegStart >= 0 && end > structSegStart) structParts.push(line.slice(structSegStart, end));
    structSegStart = -1;
  };

  let i = 0;
  while (i < len) {
    const ch = line[i]!;
    if (ch === "'" || ch === '"') {
      const quote = ch;
      flushStruct(i);
      modifiedStruct = true;
      let s = i + 1;
      while (s < len) {
        if (quote === '"' && line[s] === "\\") {
          s += 2;
          continue;
        }
        if (line[s] === quote) {
          s += 1;
          break;
        }
        s += 1;
      }
      structParts.push(quote === "'" ? "''" : '""');
      i = s;
      structSegStart = i;
      continue;
    }
    // In shell, '#' only starts a comment at start-of-line or after whitespace/separator (not in ${#name} or foo#bar).
    if (ch === "#" && (i === 0 || /[\s;&|(]/.test(line[i - 1]!))) {
      flushCode(i);
      flushStruct(i);
      modifiedCode = true;
      modifiedStruct = true;
      break;
    }
    // Detect unquoted heredoc redirections (`<<EOF`, `<<'EOF'`, `<<"EOF"`, `<<-EOF`), excluding `<<<`.
    if (
      ch === "<" &&
      line[i + 1] === "<" &&
      line[i + 2] !== "<" &&
      line[i - 1] !== "<"
    ) {
      let p = i + 2;
      let stripTabs = false;
      if (line[p] === "-") {
        stripTabs = true;
        p += 1;
      }
      while (p < len && (line[p] === " " || line[p] === "\t")) p += 1;
      let delim = "";
      if (p < len && (line[p] === "'" || line[p] === '"')) {
        const q = line[p]!;
        const start = p + 1;
        p = start;
        while (p < len && line[p] !== q) p += 1;
        if (p < len && p > start) {
          delim = line.slice(start, p);
          p += 1;
        }
      } else if (p < len) {
        if (line[p] === "\\") p += 1;
        const start = p;
        while (p < len && !/[\s;&|<>'"()]/.test(line[p]!)) p += 1;
        if (p > start) {
          delim = line.slice(start, p);
        }
      }
      if (delim.length > 0) {
        heredocs.push({ delimiter: delim, stripTabs });
        i = p;
        continue;
      }
    }
    i += 1;
  }

  flushCode(len);
  flushStruct(len);
  return {
    code: modifiedCode ? codeParts.join("") : line,
    structural: modifiedStruct ? structParts.join("") : line,
    heredocs,
  };
}

const TS_JS_DECL_RE =
  /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(function\*?|class|interface|type|const\s+enum|enum|namespace)\s+([A-Za-z_$][\w$]*)/;
const TS_JS_ARROW_RE =
  /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)(?:\s*:\s*[^=]{1,80})?\s*=\s*(?:async\s+)?(?:\([^)]*\)\s*(?::\s*[^=]{1,60})?\s*=>|[A-Za-z_$][\w$]*\s*=>|function\b)/;
const TS_JS_METHOD_RE =
  /^(?:(?:public|private|protected|static|readonly|override|abstract|async|get|set)\s+)*(constructor|[A-Za-z_$][\w$]*)\s*(?:<[^>{}()]{1,80}>)?\s*\([^)]*\)\s*(?::\s*[^{;=]{1,80})?\s*\{/;

const PY_DEF_RE = /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/;
const PY_CLASS_RE = /^class\s+([A-Za-z_]\w*)\b/;

const GO_FUNC_RE = /^func\s+(?:\([^)]+\)\s*)?([A-Za-z_]\w*)\s*(?:\[[^\]]+\])?\s*\(/;
const GO_TYPE_RE = /^type\s+([A-Za-z_]\w*)\s+(struct|interface)\b/;

const RUST_FN_RE =
  /^(?:pub(?:\([^)]*\))?\s+)?(?:default\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+(?:"[^"]+"\s+)?)?fn\s+([A-Za-z_]\w*)/;
const RUST_ITEM_RE = /^(?:pub(?:\([^)]*\))?\s+)?(struct|enum|trait|mod)\s+([A-Za-z_]\w*)/;
const RUST_IMPL_RE = /^(?:unsafe\s+)?impl\b/;

const C_TYPE_RE = /^(?:template\s*<[^>]+>\s*)?(class|struct|enum(?:\s+class)?|namespace|union)\s+([A-Za-z_]\w*)/;
const C_FUNC_HEADER_RE =
  /^(?:(?:static|inline|extern|virtual|constexpr|consteval|explicit|friend|unsigned|signed|const|volatile)\s+)*(?:[A-Za-z_][\w:<>*&\s]{0,80}[\s*&:])?([A-Za-z_~]\w*(?:::[A-Za-z_~]\w*)?)\s*\([^;]*\)\s*(?:const\s*)?(?:noexcept\s*)?(?:override\s*)?(?:final\s*)?(?:(\{)|$)/;

const JAVA_CS_TYPE_RE =
  /^(?:(?:public|private|protected|internal|static|final|abstract|sealed|partial|readonly|ref)\s+)*(class|interface|enum|record|struct|namespace)\s+([A-Za-z_]\w*)/;
const JAVA_CS_METHOD_HEADER_RE =
  /^(?:(?:public|private|protected|internal|static|final|abstract|virtual|override|async|synchronized|sealed|extern|unsafe|new|partial)\s+)*(?:[\w<>,?.\[\]]+(?:\s*\[\s*\])?\s+)([A-Za-z_]\w*)\s*(?:<[^>]{1,60}>)?\s*\([^;]*\)\s*(?:throws\s+[A-Za-z_][\w.]*(?:\s*,\s*[A-Za-z_][\w.]*)*\s*)?(?:(\{)|$)/;

const SHELL_FUNC_KW_RE = /^function\s+([A-Za-z_][\w-]*)/;
const SHELL_FUNC_PARENS_RE = /^([A-Za-z_][\w-]*)\s*\(\s*\)\s*\{?/;

const MD_HEADING_RE = /^ {0,3}(#{1,6})\s+(.+?)(?:\s+#+\s*)?$/;
const YAML_KEY_RE = /^([A-Za-z0-9_.-]+(?:\s+[A-Za-z0-9_.-]+)*)\s*:(?:\s|$)/;
const TOML_SECTION_RE = /^(\[\[?[^\]]+\]\]?)\s*(?:#.*)?$/;

function matchTsJs(trimmed: string, indent: number): { kind: string; signature: string } | undefined {
  const decl = TS_JS_DECL_RE.exec(trimmed);
  if (decl !== null) {
    const rawKind = decl[1]!;
    if (rawKind === "type" && !/[=<]/.test(trimmed)) {
      return undefined;
    }
    const kind = rawKind.startsWith("function") ? "function" : rawKind.includes("enum") ? "enum" : rawKind;
    return { kind, signature: cleanSignature(trimmed) };
  }
  if (indent === 0) {
    const arrow = TS_JS_ARROW_RE.exec(trimmed);
    if (arrow !== null) {
      return { kind: "function", signature: cleanSignature(trimmed) };
    }
  }
  if (indent > 0) {
    const method = TS_JS_METHOD_RE.exec(trimmed);
    if (method !== null && !CONTROL_KEYWORDS.has(method[1]!)) {
      return { kind: "method", signature: cleanSignature(trimmed) };
    }
  }
  return undefined;
}

function matchGo(trimmed: string): { kind: string; signature: string } | undefined {
  if (GO_FUNC_RE.test(trimmed)) return { kind: "function", signature: cleanSignature(trimmed) };
  const typeMatch = GO_TYPE_RE.exec(trimmed);
  if (typeMatch !== null) return { kind: typeMatch[2]!, signature: cleanSignature(trimmed) };
  return undefined;
}

function matchRust(trimmed: string): { kind: string; signature: string } | undefined {
  if (RUST_FN_RE.test(trimmed)) return { kind: "function", signature: cleanSignature(trimmed) };
  const item = RUST_ITEM_RE.exec(trimmed);
  if (item !== null) return { kind: item[1]!, signature: cleanSignature(trimmed) };
  if (RUST_IMPL_RE.test(trimmed)) return { kind: "impl", signature: cleanSignature(trimmed) };
  return undefined;
}

function matchC(trimmed: string, nextLineStartsWithBrace: boolean): { kind: string; signature: string } | undefined {
  const typeMatch = C_TYPE_RE.exec(trimmed);
  if (typeMatch !== null && (!trimmed.endsWith(";") || trimmed.includes("{"))) {
    return { kind: typeMatch[1]!.split(/\s+/)[0]!, signature: cleanSignature(trimmed) };
  }
  const fnMatch = C_FUNC_HEADER_RE.exec(trimmed);
  if (fnMatch !== null && (fnMatch[2] === "{" || nextLineStartsWithBrace)) {
    const name = fnMatch[1]!.split("::").pop()!;
    if (!CONTROL_KEYWORDS.has(name)) {
      return { kind: "function", signature: cleanSignature(trimmed) };
    }
  }
  return undefined;
}

function matchJavaCs(trimmed: string, nextLineStartsWithBrace: boolean): { kind: string; signature: string } | undefined {
  const typeMatch = JAVA_CS_TYPE_RE.exec(trimmed);
  if (typeMatch !== null) return { kind: typeMatch[1]!, signature: cleanSignature(trimmed) };
  const methodMatch = JAVA_CS_METHOD_HEADER_RE.exec(trimmed);
  if (methodMatch !== null && (methodMatch[2] === "{" || nextLineStartsWithBrace)) {
    const name = methodMatch[1]!;
    if (!CONTROL_KEYWORDS.has(name)) {
      return { kind: "method", signature: cleanSignature(trimmed) };
    }
  }
  return undefined;
}

function matchShell(trimmed: string): { kind: string; signature: string } | undefined {
  if (SHELL_FUNC_KW_RE.test(trimmed) || SHELL_FUNC_PARENS_RE.test(trimmed)) {
    return { kind: "function", signature: cleanSignature(trimmed) };
  }
  return undefined;
}

function detectJsonOutline(lines: readonly string[]): OutlineEntry[] {
  const entries: OutlineEntry[] = [];
  let depth = 0;
  let state: CommentStripState = {
    inBlockComment: false,
    inTemplate: false,
    inVerbatimString: false,
    verbatimInterpolated: false,
    verbatimInterpDepth: 0,
    parenIsStatementStack: [],
    lastClosedParenWasStatement: false,
  };
  let activeKey: { entry: OutlineEntry; openDepth: number; openedValue: boolean } | undefined;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const stripped = stripCCommentsAndStrings(raw, state, {
      allowTemplate: false,
      templateAllowsEscape: false,
      allowJsRegex: false,
      isRust: false,
      isCSharp: false,
    });
    state = {
      inBlockComment: stripped.inBlockComment,
      inTemplate: false,
      inVerbatimString: false,
      verbatimInterpolated: false,
      verbatimInterpDepth: 0,
      parenIsStatementStack: state.parenIsStatementStack,
      lastClosedParenWasStatement: false,
    };
    const code = stripped.code;
    const lineNum = i + 1;
    let cachedIndent: number | undefined;

    let c = 0;
    while (c < code.length) {
      const ch = code[c]!;
      if (ch === '"') {
        const strStart = c;
        c += 1;
        while (c < code.length) {
          if (code[c] === "\\") {
            c += 2;
            continue;
          }
          if (code[c] === '"') {
            c += 1;
            break;
          }
          c += 1;
        }
        if (depth === 1) {
          let look = c;
          while (look < code.length && (code[look] === " " || code[look] === "\t")) look += 1;
          if (code[look] === ":") {
            if (activeKey !== undefined) {
              activeKey.entry.endLine = Math.max(activeKey.entry.line, lineNum - 1);
              activeKey = undefined;
            }
            const rawKey = code.slice(strStart + 1, c - 1);
            const sig =
              rawKey.length > MAX_OUTLINE_SIGNATURE_CHARS - 2
                ? `"${rawKey.slice(0, MAX_OUTLINE_SIGNATURE_CHARS - 5)}..."`
                : `"${rawKey}"`;
            if (cachedIndent === undefined) cachedIndent = measureIndent(raw);
            const entry: OutlineEntry = {
              line: lineNum,
              endLine: lineNum,
              kind: "key",
              signature: sig,
              indent: cachedIndent,
            };
            entries.push(entry);
            activeKey = { entry, openDepth: 1, openedValue: false };
            c = look + 1;
          }
        }
        continue;
      }

      if (ch === "{" || ch === "[") {
        depth += 1;
        if (activeKey !== undefined && depth > activeKey.openDepth) {
          activeKey.openedValue = true;
        }
      } else if (ch === "}" || ch === "]") {
        depth = Math.max(0, depth - 1);
        if (activeKey !== undefined && activeKey.openedValue && depth <= activeKey.openDepth) {
          activeKey.entry.endLine = lineNum;
          activeKey = undefined;
        }
      } else if (ch === "," && depth === 1 && activeKey !== undefined) {
        activeKey.entry.endLine = lineNum;
        activeKey = undefined;
      }
      c += 1;
    }
  }
  if (activeKey !== undefined) {
    activeKey.entry.endLine = lines.length;
  }
  return entries;
}

function detectMarkdownOutline(lines: readonly string[]): OutlineEntry[] {
  const entries: OutlineEntry[] = [];
  const openStack: Array<{ entry: OutlineEntry; level: number }> = [];
  let fenceChar = "";
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(raw);
    if (fenceMatch !== null) {
      const token = fenceMatch[1]!;
      const rest = raw.slice(fenceMatch[0].length).trim();
      if (fenceChar === "") {
        fenceChar = token[0]!;
        fenceLen = token.length;
      } else if (token[0] === fenceChar && token.length >= fenceLen && rest.length === 0) {
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }
    if (fenceChar !== "" || trimmed.length === 0) continue;

    // Require 0-3 leading spaces so 4-space / tab indented code blocks are not treated as headings.
    const heading = MD_HEADING_RE.exec(raw);
    if (heading !== null) {
      const level = heading[1]!.length;
      const lineNum = i + 1;
      while (openStack.length > 0 && openStack[openStack.length - 1]!.level >= level) {
        openStack.pop()!.entry.endLine = lineNum - 1;
      }
      const entry: OutlineEntry = {
        line: lineNum,
        endLine: lines.length,
        kind: `h${level}`,
        signature: cleanSignature(`${heading[1]!} ${heading[2]!.trim()}`),
        indent: 0,
      };
      entries.push(entry);
      openStack.push({ entry, level });
    }
  }

  for (const item of openStack) {
    item.entry.endLine = lines.length;
  }
  return entries;
}

function advancePythonLineState(
  line: string,
  inTripleQuote: '"""' | "'''" | null,
  parenDepth: number,
): {
  startedInTriple: boolean;
  endInTriple: '"""' | "'''" | null;
  endParenDepth: number;
  endedWithBackslash: boolean;
} {
  const startedInTriple = inTripleQuote !== null;
  let state = inTripleQuote;
  let depth = parenDepth;
  let inSingle = false;
  let inDouble = false;
  let codeEnd = line.length;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (state !== null) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (line.startsWith(state, i)) {
        state = null;
        i += 2;
      }
      continue;
    }

    if (inSingle) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === "'") inSingle = false;
      continue;
    }

    if (inDouble) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }

    if (ch === "#") {
      codeEnd = i;
      break;
    }
    if (line.startsWith('"""', i)) {
      state = '"""';
      i += 2;
      continue;
    }
    if (line.startsWith("'''", i)) {
      state = "'''";
      i += 2;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "(" || ch === "[" || ch === "{") {
      depth += 1;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      depth = Math.max(0, depth - 1);
    }
  }

  const endedWithBackslash =
    state === null && line.slice(0, codeEnd).trimEnd().endsWith("\\");

  return { startedInTriple, endInTriple: state, endParenDepth: depth, endedWithBackslash };
}

function detectPythonOutline(lines: readonly string[]): OutlineEntry[] {
  const entries: OutlineEntry[] = [];
  const openStack: OutlineEntry[] = [];
  let inTripleQuote: '"""' | "'''" | null = null;
  let parenDepth = 0;
  let prevEndedWithBackslash = false;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    const startedInContinuation = parenDepth > 0 || prevEndedWithBackslash;
    const { startedInTriple, endInTriple, endParenDepth, endedWithBackslash } = advancePythonLineState(
      raw,
      inTripleQuote,
      parenDepth,
    );
    inTripleQuote = endInTriple;
    parenDepth = endParenDepth;
    prevEndedWithBackslash = endedWithBackslash;

    if (startedInTriple || startedInContinuation || trimmed.length === 0 || trimmed.startsWith("#")) continue;

    const indent = measureIndent(raw);
    while (openStack.length > 0 && openStack[openStack.length - 1]!.indent >= indent) {
      openStack.pop()!.endLine = i;
    }

    if (PY_DEF_RE.test(trimmed)) {
      const entry: OutlineEntry = {
        line: i + 1,
        endLine: lines.length,
        kind: "function",
        signature: cleanSignature(trimmed),
        indent,
      };
      entries.push(entry);
      openStack.push(entry);
    } else if (PY_CLASS_RE.test(trimmed)) {
      const entry: OutlineEntry = {
        line: i + 1,
        endLine: lines.length,
        kind: "class",
        signature: cleanSignature(trimmed),
        indent,
      };
      entries.push(entry);
      openStack.push(entry);
    }
  }

  for (const entry of openStack) {
    entry.endLine = lines.length;
  }
  return entries;
}

export function detectOutline(fileName: string, lines: readonly string[]): OutlineResult {
  const language = languageForFile(fileName);
  if (language === null) {
    return { supported: false, language: null, entries: [] };
  }

  if (language === "markdown") {
    return { supported: true, language, entries: detectMarkdownOutline(lines) };
  }
  if (language === "json") {
    return { supported: true, language, entries: detectJsonOutline(lines) };
  }
  if (language === "python") {
    return { supported: true, language, entries: detectPythonOutline(lines) };
  }

  const entries: OutlineEntry[] = [];
  let commentState: CommentStripState = {
    inBlockComment: false,
    inTemplate: false,
    inVerbatimString: false,
    verbatimInterpolated: false,
    verbatimInterpDepth: 0,
    parenIsStatementStack: [],
    lastClosedParenWasStatement: false,
  };
  const usesCComments =
    language === "ts" ||
    language === "js" ||
    language === "go" ||
    language === "rust" ||
    language === "c" ||
    language === "java" ||
    language === "csharp";
  const isBraceLang = BRACE_LANGUAGES.has(language);
  const allowTemplate = language === "ts" || language === "js" || language === "go";
  const templateAllowsEscape = language === "ts" || language === "js";
  const allowJsRegex = language === "ts" || language === "js";
  const isRust = language === "rust";
  const isCSharp = language === "csharp";

  let braceDepth = 0;
  let parenDepth = 0;
  let prevNonWsChar = "";
  const openBraceStack: Array<{ entry: OutlineEntry; openDepth: number }> = [];
  const pendingBraceStack: Array<{ entry: OutlineEntry; openDepth: number; parenDepthAtDecl: number }> = [];
  const openIndentStack: OutlineEntry[] = [];
  let activeTomlSection: OutlineEntry | undefined;
  const heredocQueue: Array<{ delimiter: string; stripTabs: boolean }> = [];
  let heredocHead = 0;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    if (language === "shell" && heredocHead < heredocQueue.length) {
      const currentHeredoc = heredocQueue[heredocHead]!;
      const candidate = currentHeredoc.stripTabs ? raw.replace(/^\t+/, "").trimEnd() : raw.trimEnd();
      if (candidate === currentHeredoc.delimiter) {
        heredocHead += 1;
        if (heredocHead >= heredocQueue.length) {
          heredocQueue.length = 0;
          heredocHead = 0;
        }
      }
      continue;
    }

    const startedInMultilineString = commentState.inTemplate || commentState.inVerbatimString;
    let code = raw;
    let structural = raw;

    if (usesCComments) {
      const stripped = stripCCommentsAndStrings(raw, commentState, {
        allowTemplate,
        templateAllowsEscape,
        allowJsRegex,
        isRust,
        isCSharp,
      });
      commentState = {
        inBlockComment: stripped.inBlockComment,
        inTemplate: stripped.inTemplate,
        inVerbatimString: stripped.inVerbatimString,
        verbatimInterpolated: stripped.verbatimInterpolated,
        verbatimInterpDepth: stripped.verbatimInterpDepth,
        parenIsStatementStack: stripped.parenIsStatementStack,
        lastClosedParenWasStatement: stripped.lastClosedParenWasStatement,
      };
      code = stripped.code;
      structural = stripped.structural;
    } else if (language === "shell") {
      const stripped = stripShellCommentAndStrings(raw);
      code = stripped.code;
      structural = stripped.structural;
      for (const hd of stripped.heredocs) {
        heredocQueue.push(hd);
      }
    }

    const trimmed = code.trim();
    const lineNum = i + 1;

    const depthBefore = braceDepth;
    const parenBefore = parenDepth;
    let openedBodyBraceOnLine = false;
    let closedToBeforeOnLine = false;
    let sawSemicolonOutsideParens = false;

    if (isBraceLang) {
      for (let c = 0; c < structural.length; c++) {
        const ch = structural[c]!;
        if (ch === "(") {
          parenDepth += 1;
        } else if (ch === ")") {
          parenDepth = Math.max(0, parenDepth - 1);
        } else if (ch === "{") {
          braceDepth += 1;
          const isTypeLiteralBrace =
            (language === "ts" || language === "js") &&
            (prevNonWsChar === ":" || prevNonWsChar === "&" || prevNonWsChar === "|" || prevNonWsChar === "<");
          if (parenDepth <= parenBefore && !isTypeLiteralBrace) {
            openedBodyBraceOnLine = true;
          }
          const topPending = pendingBraceStack[pendingBraceStack.length - 1];
          if (
            topPending !== undefined &&
            !isTypeLiteralBrace &&
            parenDepth <= topPending.parenDepthAtDecl &&
            braceDepth > topPending.openDepth
          ) {
            openBraceStack.push({ entry: topPending.entry, openDepth: topPending.openDepth });
            pendingBraceStack.pop();
          }
        } else if (ch === "}") {
          braceDepth = Math.max(0, braceDepth - 1);
          if (braceDepth <= depthBefore) closedToBeforeOnLine = true;
          while (openBraceStack.length > 0 && braceDepth <= openBraceStack[openBraceStack.length - 1]!.openDepth) {
            openBraceStack.pop()!.entry.endLine = lineNum;
          }
        } else if (ch === ";" && parenDepth <= parenBefore && !openedBodyBraceOnLine) {
          sawSemicolonOutsideParens = true;
          const topPending = pendingBraceStack[pendingBraceStack.length - 1];
          if (
            topPending !== undefined &&
            braceDepth <= topPending.openDepth &&
            parenDepth <= topPending.parenDepthAtDecl
          ) {
            topPending.entry.endLine = lineNum;
            pendingBraceStack.pop();
          }
        }
        if (ch !== " " && ch !== "\t") {
          prevNonWsChar = ch;
        }
      }
    }

    if (startedInMultilineString || trimmed.length === 0) continue;
    if ((language === "shell" || language === "yaml" || language === "toml") && trimmed.startsWith("#")) {
      continue;
    }

    const indent = measureIndent(raw);

    if (language === "yaml") {
      while (openIndentStack.length > 0 && openIndentStack[openIndentStack.length - 1]!.indent >= indent) {
        openIndentStack.pop()!.endLine = i;
      }
    }

    let matched: { kind: string; signature: string } | undefined;
    const nextLineStartsWithBrace =
      i + 1 < lines.length && lines[i + 1]!.trim().startsWith("{");

    if (language === "ts" || language === "js") {
      matched = matchTsJs(trimmed, indent);
    } else if (language === "go") {
      matched = matchGo(trimmed);
    } else if (language === "rust") {
      matched = matchRust(trimmed);
    } else if (language === "c") {
      matched = matchC(trimmed, nextLineStartsWithBrace);
    } else if (language === "java" || language === "csharp") {
      matched = matchJavaCs(trimmed, nextLineStartsWithBrace);
    } else if (language === "shell") {
      matched = matchShell(trimmed);
    } else if (language === "yaml") {
      if (indent === 0 && trimmed !== "---" && trimmed !== "...") {
        const yamlKey = YAML_KEY_RE.exec(trimmed);
        if (yamlKey !== null) {
          matched = { kind: "key", signature: cleanSignature(yamlKey[1]!) };
        }
      }
    } else if (language === "toml") {
      const tomlSection = TOML_SECTION_RE.exec(trimmed);
      if (tomlSection !== null) {
        matched = { kind: "section", signature: cleanSignature(tomlSection[1]!) };
      }
    }

    if (matched !== undefined) {
      const entry: OutlineEntry = {
        line: lineNum,
        endLine: lineNum,
        kind: matched.kind,
        signature: matched.signature,
        indent,
      };
      entries.push(entry);

      if (isBraceLang) {
        const isStillOpen = openedBodyBraceOnLine && braceDepth > depthBefore;
        const isClosedInline =
          (openedBodyBraceOnLine && closedToBeforeOnLine && braceDepth <= depthBefore) ||
          sawSemicolonOutsideParens ||
          trimmed.endsWith(";");
        if (isStillOpen) {
          entry.endLine = lines.length;
          openBraceStack.push({ entry, openDepth: depthBefore });
        } else if (isClosedInline) {
          entry.endLine = lineNum;
        } else if (nextLineStartsWithBrace || parenDepth > parenBefore || trimmed.endsWith("(") || trimmed.endsWith(",")) {
          // Multiline signature (including destructured params inside parens) or Allman-style opening brace.
          entry.endLine = lines.length;
          pendingBraceStack.push({ entry, openDepth: depthBefore, parenDepthAtDecl: parenBefore });
        } else {
          entry.endLine = lineNum;
        }
      } else if (language === "yaml") {
        entry.endLine = lines.length;
        openIndentStack.push(entry);
      } else if (language === "toml") {
        if (activeTomlSection !== undefined) {
          activeTomlSection.endLine = lineNum - 1;
        }
        entry.endLine = lines.length;
        activeTomlSection = entry;
      }
    }
  }

  for (const item of openBraceStack) {
    item.entry.endLine = lines.length;
  }
  for (const item of pendingBraceStack) {
    item.entry.endLine = item.entry.line;
  }
  for (const entry of openIndentStack) {
    entry.endLine = lines.length;
  }
  if (activeTomlSection !== undefined) {
    activeTomlSection.endLine = lines.length;
  }

  return { supported: true, language, entries };
}

/**
 * Find the nearest enclosing symbol for a 0-based line index using precomputed scope bounds.
 * Returns undefined if the language is unsupported or no confident enclosing symbol exists.
 */
export function findEnclosingSymbol(
  outline: OutlineResult,
  zeroBasedLine: number,
  lines: readonly string[],
): OutlineEntry | undefined {
  if (!outline.supported || outline.entries.length === 0 || outline.language === null) {
    return undefined;
  }
  const oneBasedLine = zeroBasedLine + 1;

  // Binary search for the last entry strictly before oneBasedLine.
  let lo = 0;
  let hi = outline.entries.length - 1;
  let lastBefore = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (outline.entries[mid]!.line < oneBasedLine) {
      lastBefore = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (lastBefore < 0) return undefined;

  const isBraceLang = BRACE_LANGUAGES.has(outline.language);
  const isSectionLang = outline.language === "markdown" || outline.language === "toml";

  if (!isSectionLang) {
    const targetLine = lines[zeroBasedLine] ?? "";
    if (targetLine.trim().length === 0) return undefined;
    const matchIndent = measureIndent(targetLine);
    if (matchIndent === 0 && !isBraceLang) return undefined;
  }

  for (let idx = lastBefore; idx >= 0; idx--) {
    const candidate = outline.entries[idx]!;
    if (candidate.endLine <= candidate.line) continue;
    const within = isBraceLang
      ? oneBasedLine < candidate.endLine
      : oneBasedLine <= candidate.endLine;
    if (!within) continue;
    return candidate;
  }

  return undefined;
}
