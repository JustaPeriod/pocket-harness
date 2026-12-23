import * as fs from "node:fs";
import * as path from "node:path";
import * as sea from "node:sea";

export const SCRIPT_LANGUAGES = ["node", "powershell", "bash", "python"] as const;
export type ScriptLanguage = (typeof SCRIPT_LANGUAGES)[number];

export interface ShellInfo {
  executable: string;
  argsPrefix: readonly string[];
  kind: "powershell" | "posix";
  label: string;
}

export interface ScriptRuntimeInfo {
  language: ScriptLanguage;
  executable: string;
  argsForFile: (filePath: string) => string[];
  extension: string;
  label: string;
  utf8Bom?: boolean;
}

let detectedShell: ShellInfo | undefined;
const detectedScriptRuntimes = new Map<ScriptLanguage, ScriptRuntimeInfo>();

export function resetScriptRuntimeCache(): void {
  detectedScriptRuntimes.clear();
}

export function isWindowsPythonStoreRedirector(target: string): boolean {
  return /(^|[\\/])AppInstallerPythonRedirector\.exe$/iu.test(target);
}

function fileExists(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch (error) {
    // PowerShell 7.7 and Python install as packaged apps, which are on PATH as app execution
    // aliases. Windows starts them normally, but stat fails with EACCES. The "get Python from the
    // Store" stub is an alias too, and may be reached through a symlink.
    if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EACCES") return false;
    let current = candidate;
    let resolvedAny = false;
    for (let depth = 0; depth < 8; depth++) {
      let target: string;
      try {
        target = fs.readlinkSync(current);
      } catch {
        return resolvedAny;
      }
      resolvedAny = true;
      if (isWindowsPythonStoreRedirector(target)) return false;
      const next = path.resolve(path.dirname(current), target);
      if (next === current) return true;
      current = next;
    }
    return false;
  }
}

function isWindowsAppsPath(candidate: string): boolean {
  return process.platform === "win32" && /[\\/]Microsoft[\\/]WindowsApps[\\/]/iu.test(candidate);
}

function isWindowsSystem32Bash(candidate: string): boolean {
  return process.platform === "win32" && /[\\/]Windows[\\/]System32[\\/]bash\.exe$/iu.test(candidate);
}

function pathExtensions(): string[] {
  // Only select direct native executables on Windows; spawn without a shell cannot run .cmd/.bat/.js/.vbs.
  return process.platform === "win32" ? [".EXE", ".COM"] : [""];
}

export function isWindowsFullyQualifiedPath(value: string): boolean {
  return /^[a-zA-Z]:[\\/]/u.test(value) || /^[\\/]{2}[^\\/]+[\\/][^\\/]+/u.test(value);
}

export function windowsSystem32Path(...parts: string[]): string {
  const candidates = [process.env.SystemRoot, process.env.WINDIR];
  const systemRoot =
    candidates.find((value): value is string => value !== undefined && isWindowsFullyQualifiedPath(value)) ??
    "C:\\Windows";
  return path.join(systemRoot, "System32", ...parts);
}

function findFirstOnPath(
  names: readonly string[],
  options: { skip?: (candidate: string) => boolean } = {},
): { name: string; executable: string } | undefined {
  const extensions = pathExtensions();
  const pathEntries = (process.env.PATH ?? "").split(path.delimiter);
  for (const entry of pathEntries) {
    const directory = entry.trim().replace(/^"(.*)"$/, "$1");
    if (directory.length === 0 || (process.platform === "win32" && !isWindowsFullyQualifiedPath(directory))) continue;
    for (const name of names) {
      for (const extension of extensions) {
        const rawCandidate = path.join(
          directory,
          name.toLowerCase().endsWith(extension.toLowerCase()) ? name : name + extension,
        );
        const candidate = path.resolve(rawCandidate);
        if (options.skip?.(candidate)) continue;
        if (fileExists(candidate)) return { name, executable: candidate };
      }
    }
  }
  return undefined;
}

function findOnPath(
  name: string,
  options: { skip?: (candidate: string) => boolean } = {},
): string | undefined {
  return findFirstOnPath([name], options)?.executable;
}

export function findExecutableOnPath(name: string): string | undefined {
  return findOnPath(name);
}

function findPowerShellExecutable(): { executable: string; label: string } | undefined {
  const pwsh = findOnPath("pwsh");
  if (pwsh !== undefined) {
    return { executable: pwsh, label: "PowerShell 7 (pwsh)" };
  }
  if (process.platform === "win32") {
    const winPs = findOnPath("powershell");
    if (winPs !== undefined) {
      return { executable: winPs, label: "Windows PowerShell" };
    }
    const defaultWinPs = windowsSystem32Path("WindowsPowerShell", "v1.0", "powershell.exe");
    if (fileExists(defaultWinPs)) {
      return { executable: defaultWinPs, label: "Windows PowerShell" };
    }
  }
  return undefined;
}

function findGitBashExecutable(): string | undefined {
  if (process.platform !== "win32") return undefined;
  const candidates: string[] = [];
  const programFiles = process.env.ProgramFiles;
  const programFilesX86 = process.env["ProgramFiles(x86)"];
  const localAppData = process.env.LOCALAPPDATA;
  if (programFiles && isWindowsFullyQualifiedPath(programFiles)) {
    candidates.push(
      path.join(programFiles, "Git", "bin", "bash.exe"),
      path.join(programFiles, "Git", "usr", "bin", "bash.exe"),
    );
  }
  if (programFilesX86 && isWindowsFullyQualifiedPath(programFilesX86)) {
    candidates.push(
      path.join(programFilesX86, "Git", "bin", "bash.exe"),
      path.join(programFilesX86, "Git", "usr", "bin", "bash.exe"),
    );
  }
  if (localAppData && isWindowsFullyQualifiedPath(localAppData)) {
    candidates.push(
      path.join(localAppData, "Programs", "Git", "bin", "bash.exe"),
      path.join(localAppData, "Programs", "Git", "usr", "bin", "bash.exe"),
    );
  }
  const gitOnPath = findOnPath("git");
  if (gitOnPath !== undefined) {
    const gitRoot = path.resolve(path.dirname(gitOnPath), "..");
    candidates.push(
      path.join(gitRoot, "bin", "bash.exe"),
      path.join(gitRoot, "usr", "bin", "bash.exe"),
    );
  }
  for (const candidate of candidates) {
    if (fileExists(candidate)) return candidate;
  }
  return findOnPath("bash", { skip: isWindowsSystem32Bash });
}

function findBashExecutable(): { executable: string; label: string } | undefined {
  if (process.platform === "win32") {
    const gitBash = findGitBashExecutable();
    if (gitBash !== undefined) {
      return { executable: gitBash, label: "Git Bash (bash)" };
    }
    return undefined;
  }
  if (fileExists("/bin/bash")) return { executable: "/bin/bash", label: "bash" };
  const onPath = findOnPath("bash");
  if (onPath !== undefined) return { executable: onPath, label: "bash" };
  return undefined;
}

export function detectShell(): ShellInfo {
  if (detectedShell !== undefined) return detectedShell;
  if (process.platform === "win32") {
    const executable =
      findOnPath("pwsh") ??
      findOnPath("powershell") ??
      windowsSystem32Path("WindowsPowerShell", "v1.0", "powershell.exe");
    const label = executable.toLowerCase().includes("pwsh") ? "PowerShell 7 (pwsh)" : "Windows PowerShell";
    detectedShell = {
      executable,
      // Without Bypass, stock Windows refuses npm.ps1, npx.ps1 and every other .ps1 launcher.
      argsPrefix: ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command"],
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

function makeScriptRuntime(
  language: ScriptLanguage,
  executable: string,
  argsForFile: (filePath: string) => string[],
  extension: string,
  label: string,
  utf8Bom?: boolean,
): ScriptRuntimeInfo {
  return {
    language,
    executable,
    argsForFile,
    extension,
    label,
    ...(utf8Bom === true ? { utf8Bom: true } : {}),
  };
}

export function detectScriptRuntime(language: ScriptLanguage): ScriptRuntimeInfo | undefined {
  const cached = detectedScriptRuntimes.get(language);
  if (cached !== undefined && fileExists(cached.executable)) {
    return cached;
  }
  if (cached !== undefined) {
    detectedScriptRuntimes.delete(language);
  }

  let runtime: ScriptRuntimeInfo | undefined;
  switch (language) {
    case "node": {
      if (sea.isSea()) {
        const nodeOnPath = findOnPath("node");
        if (nodeOnPath !== undefined) {
          runtime = makeScriptRuntime(
            "node",
            nodeOnPath,
            (filePath) => [filePath],
            ".js",
            "Node.js",
          );
        } else {
          runtime = makeScriptRuntime(
            "node",
            process.execPath,
            (filePath) => ["--run-node-script", filePath],
            ".js",
            "Node.js (embedded)",
          );
        }
      } else {
        runtime = makeScriptRuntime(
          "node",
          process.execPath,
          (filePath) => [filePath],
          ".js",
          "Node.js",
        );
      }
      break;
    }
    case "powershell": {
      const ps = findPowerShellExecutable();
      if (ps !== undefined) {
        const isWinPs = ps.label === "Windows PowerShell";
        runtime = makeScriptRuntime(
          "powershell",
          ps.executable,
          (filePath) =>
            process.platform === "win32"
              ? ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", filePath]
              : ["-NoLogo", "-NoProfile", "-NonInteractive", "-File", filePath],
          ".ps1",
          ps.label,
          isWinPs,
        );
      }
      break;
    }
    case "bash": {
      const bash = findBashExecutable();
      if (bash !== undefined) {
        runtime = makeScriptRuntime(
          "bash",
          bash.executable,
          (filePath) => [filePath],
          ".sh",
          bash.label,
        );
      }
      break;
    }
    case "python": {
      const found = findFirstOnPath(["python3", "python"]);
      if (found !== undefined) {
        runtime = makeScriptRuntime(
          "python",
          found.executable,
          (filePath) => [filePath],
          ".py",
          found.name === "python3" ? "Python 3" : "Python",
        );
        break;
      }
      if (process.platform === "win32") {
        // Skip WindowsApps py.exe (Python Install Manager alias), which can exist without an
        // installed Python runtime and trigger an unexpected download when invoked.
        const pyLauncher = findOnPath("py", { skip: isWindowsAppsPath });
        if (pyLauncher !== undefined) {
          runtime = makeScriptRuntime(
            "python",
            pyLauncher,
            (filePath) => ["-3", filePath],
            ".py",
            "Python Launcher (py -3)",
          );
        }
      }
      break;
    }
  }

  if (runtime !== undefined) {
    detectedScriptRuntimes.set(language, runtime);
  }
  return runtime;
}

export function listAvailableScriptLanguages(): ScriptLanguage[] {
  return SCRIPT_LANGUAGES.filter((language) => detectScriptRuntime(language) !== undefined);
}
