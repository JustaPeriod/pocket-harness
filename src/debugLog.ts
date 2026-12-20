import * as fs from "node:fs";
import * as path from "node:path";

export function writeDebugLog(dataDir: string, message: string, prefix: string): void {
  process.stderr.write(`[${prefix}] ${message}\n`);
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.appendFileSync(path.join(dataDir, "debug.log"), `${new Date().toISOString()} [${prefix}] ${message}\n`, { encoding: "utf8", mode: 0o600 });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    process.stderr.write(`[${prefix}] Could not write debug log: ${detail}\n`);
  }
}
