import * as fs from "node:fs";
import * as path from "node:path";

export class WorkspaceError extends Error {
  override readonly name = "WorkspaceError";
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

function canonicalizeForContainment(input: string): string {
  const resolved = path.resolve(input);
  try {
    return fs.realpathSync.native(resolved);
  } catch (error) {
    if (isMissing(error)) {
      let leafExists = false;
      try {
        const stat = fs.lstatSync(resolved);
        if (stat.isSymbolicLink()) {
          throw new WorkspaceError(`Path traverses a dangling symbolic link: ${resolved}`);
        }
        leafExists = true;
      } catch (lstatError) {
        if (lstatError instanceof WorkspaceError) throw lstatError;
        if (!isMissing(lstatError)) leafExists = true;
      }
      if (!leafExists) {
        const parent = path.dirname(resolved);
        if (parent !== resolved) {
          try {
            return path.join(fs.realpathSync.native(parent), path.basename(resolved));
          } catch {
            // Parent also missing or inaccessible; fall back to component walk.
          }
        }
      }
    }
  }
  const parsed = path.parse(resolved);
  let current = parsed.root;
  const missing: string[] = [];

  for (const component of resolved.slice(parsed.root.length).split(/[\\/]/u)) {
    if (component.length === 0 || component === ".") continue;
    if (component === "..") {
      if (missing.length > 0) missing.pop();
      else current = path.dirname(current);
      continue;
    }
    if (missing.length > 0) {
      missing.push(component);
      continue;
    }
    const candidate = path.join(current, component);
    try {
      const stat = fs.lstatSync(candidate);
      if (stat.isSymbolicLink()) {
        try {
          current = fs.realpathSync.native(candidate);
        } catch (error) {
          if (!isMissing(error)) throw error;
          throw new WorkspaceError(`Path traverses a dangling symbolic link: ${candidate}`);
        }
      } else {
        current = candidate;
      }
    } catch (error) {
      if (error instanceof WorkspaceError) throw error;
      if (!isMissing(error)) throw error;
      missing.push(component);
    }
  }
  return path.resolve(current, ...missing);
}

function pathIsWithinRoot(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

export class Workspace {
  readonly cwd: string;
  readonly roots: readonly string[];
  allowOutsideRoots: boolean;

  constructor(
    cwd: string,
    additionalDirectories: readonly string[] = [],
    options?: { allowOutsideRoots?: boolean },
  ) {
    if (!path.isAbsolute(cwd)) {
      throw new WorkspaceError(`Working directory must be absolute: ${cwd}`);
    }
    const resolvedCwd = canonicalizeForContainment(cwd);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolvedCwd);
    } catch (error) {
      throw new WorkspaceError(`Working directory is not accessible: ${cwd} (${errorText(error)})`);
    }
    if (!stat.isDirectory()) {
      throw new WorkspaceError(`Working directory is not a directory: ${cwd}`);
    }

    const roots: string[] = [resolvedCwd];
    for (const extra of additionalDirectories) {
      if (typeof extra !== "string" || extra.trim().length === 0) continue;
      if (!path.isAbsolute(extra)) {
        throw new WorkspaceError(`Additional directory must be absolute: ${extra}`);
      }
      const resolved = canonicalizeForContainment(extra);
      try {
        if (!fs.statSync(resolved).isDirectory()) {
          throw new WorkspaceError(`Additional directory is not a directory: ${extra}`);
        }
      } catch (error) {
        if (error instanceof WorkspaceError) throw error;
        throw new WorkspaceError(`Additional directory is not accessible: ${extra}`);
      }
      if (!roots.includes(resolved)) roots.push(resolved);
    }

    this.cwd = resolvedCwd;
    this.roots = roots;
    this.allowOutsideRoots = options?.allowOutsideRoots === true;
  }

  resolve(inputPath: string, mode: "read" | "write" = "read"): string {
    if (typeof inputPath !== "string" || inputPath.trim().length === 0) {
      throw new WorkspaceError("Path is required.");
    }
    if (inputPath.includes("\0")) {
      throw new WorkspaceError("Path contains a NUL byte.");
    }
    const candidate = path.isAbsolute(inputPath)
      ? inputPath
      : path.resolve(this.cwd, inputPath);
    let canonical: string;
    try {
      canonical = canonicalizeForContainment(candidate);
    } catch (error) {
      throw new WorkspaceError(`Could not resolve ${inputPath}: ${errorText(error)}`);
    }
    if (!this.allowOutsideRoots && !this.contains(canonical)) {
      throw new WorkspaceError(
        `Path is outside the workspace roots (${mode}): ${inputPath}`,
      );
    }
    return canonical;
  }

  contains(candidate: string): boolean {
    return this.roots.some((root) => pathIsWithinRoot(candidate, root));
  }

  display(candidate: string): string {
    const relative = path.relative(this.cwd, candidate);
    if (relative === "") return ".";
    if (
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    ) {
      return relative;
    }
    return candidate;
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
