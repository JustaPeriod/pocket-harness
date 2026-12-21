import * as fs from "node:fs";
import * as path from "node:path";

export interface ShellInfo {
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
