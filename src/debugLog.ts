import * as fs from "node:fs";
import * as path from "node:path";

export const DEBUG_LOG_FILE = "debug.log";
export const SESSIONS_LOG_FILE = "sessions.log";

function appendLogFile(
  dataDir: string,
  fileName: string,
  message: string,
  prefix: string,
  errorLabel: string,
  mirrorToStderr: boolean,
): void {
  if (mirrorToStderr) {
    process.stderr.write(`[${prefix}] ${message}\n`);
  }
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.appendFileSync(
      path.join(dataDir, fileName),
      `${new Date().toISOString()} [${prefix}] ${message}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    process.stderr.write(`[${prefix}] Could not write ${errorLabel}: ${detail}\n`);
  }
}

export function writeDebugLog(dataDir: string, message: string, prefix: string): void {
  appendLogFile(dataDir, DEBUG_LOG_FILE, message, prefix, "debug log", true);
}

export function writeSessionsLog(dataDir: string, message: string, prefix = "session"): void {
  appendLogFile(dataDir, SESSIONS_LOG_FILE, message, prefix, "sessions log", false);
}

export function writeTokenLog(dataDir: string, message: string): void {
  writeSessionsLog(dataDir, message, "TOKENS");
}
