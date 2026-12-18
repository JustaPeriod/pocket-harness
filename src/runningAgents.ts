import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";

import { userConfigDir } from "./config.js";

export type RunningAgentMode = "acp" | "run" | "interactive";

export interface RunningAgentInfo {
  pid: number;
  mode: RunningAgentMode;
  startedAt: string;
  cwd: string;
}

interface StoredAgentMarker extends RunningAgentInfo {
  port: number;
  nonce: string;
}

const LOCK_FILENAME = ".lock";
const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 2_000;
const PROBE_TIMEOUT_MS = 250;

export function defaultRunningAgentsDir(): string {
  return path.join(userConfigDir(), "running");
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

function probeAgentSocket(port: number, expectedNonce: string): Promise<"alive" | "dead"> {
  if (!Number.isInteger(port) || port <= 0 || port > 65535 || expectedNonce.length === 0) {
    return Promise.resolve("dead");
  }
  return new Promise((resolve) => {
    let settled = false;
    let received = "";
    const finish = (result: "alive" | "dead"): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };

    const socket = net.createConnection({ host: "127.0.0.1", port });
    const timer = setTimeout(() => {
      // On loopback, closed ports fail fast with ECONNREFUSED; a timeout means either
      // the agent or the scanner's event loop was delayed, so fail closed as alive.
      finish("alive");
    }, PROBE_TIMEOUT_MS);
    timer.unref();

    socket.on("data", (chunk) => {
      received += chunk.toString("utf8");
      if (received.includes("\n") || received.length >= expectedNonce.length + 16) {
        const line = received.split(/\r?\n/, 1)[0]?.trim() ?? "";
        finish(line === expectedNonce ? "alive" : "dead");
      }
    });

    socket.once("end", () => {
      const line = received.split(/\r?\n/, 1)[0]?.trim() ?? "";
      finish(line === expectedNonce ? "alive" : "dead");
    });

    socket.once("error", () => {
      finish("dead");
    });
  });
}

async function withDirLock<T>(runningDir: string, fn: () => Promise<T> | T): Promise<T> {
  fs.mkdirSync(runningDir, { recursive: true });
  const lockPath = path.join(runningDir, LOCK_FILENAME);
  const deadline = Date.now() + LOCK_WAIT_MS;
  let fd: number | undefined;

  while (fd === undefined) {
    try {
      fd = fs.openSync(lockPath, "wx", 0o600);
      fs.writeSync(fd, `${process.pid}\n`);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "EEXIST") throw error;
      let removedStale = false;
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          fs.unlinkSync(lockPath);
          removedStale = true;
        }
      } catch {
        // Fall through to deadline check and backoff.
      }
      if (removedStale) continue;
      if (Date.now() >= deadline) {
        throw new Error("Timed out waiting for the running-agent lock.");
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  }

  try {
    return await fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close error.
    }
    try {
      if (fs.existsSync(lockPath)) fs.unlinkSync(lockPath);
    } catch {
      // Ignore cleanup error.
    }
  }
}

function writeMarkerAtomic(tempPath: string, filePath: string, record: StoredAgentMarker): void {
  try {
    fs.writeFileSync(tempPath, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch {
      // Ignore cleanup errors.
    }
    throw error;
  }
}

export async function registerRunningAgent(
  mode: RunningAgentMode,
  cwd: string,
  runningDir = defaultRunningAgentsDir(),
): Promise<() => void> {
  const nonce = crypto.randomBytes(12).toString("hex");
  const filePath = path.join(runningDir, `pid-${process.pid}-${nonce.slice(0, 8)}.json`);
  const tempPath = path.join(runningDir, `pid-${process.pid}-${nonce.slice(0, 8)}.tmp`);

  const probeServer = net.createServer((socket) => {
    socket.end(`${nonce}\n`);
  });

  await new Promise<void>((resolve, reject) => {
    probeServer.once("error", reject);
    probeServer.listen(0, "127.0.0.1", () => {
      probeServer.off("error", reject);
      resolve();
    });
  });
  probeServer.unref();

  const address = probeServer.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  const record: StoredAgentMarker = {
    pid: process.pid,
    mode,
    startedAt: new Date().toISOString(),
    cwd,
    port,
    nonce,
  };

  try {
    await withDirLock(runningDir, () => {
      writeMarkerAtomic(tempPath, filePath, record);
    });
  } catch (error) {
    probeServer.close();
    throw error;
  }

  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    process.off("exit", release);
    try {
      probeServer.close();
    } catch {
      // Ignore close error.
    }
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch {
      // Ignore cleanup errors.
    }
  };

  process.once("exit", release);
  return release;
}

async function scanRunningAgentsUnlocked(runningDir: string): Promise<RunningAgentInfo[]> {
  if (!fs.existsSync(runningDir)) return [];
  const entries = fs.readdirSync(runningDir);
  const active: RunningAgentInfo[] = [];

  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    const fullPath = path.join(runningDir, name);
    let rawText: string;
    try {
      rawText = fs.readFileSync(fullPath, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") continue;
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      try {
        fs.unlinkSync(fullPath);
      } catch {
        // Ignore cleanup errors.
      }
      continue;
    }
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      typeof (parsed as { pid?: unknown }).pid !== "number"
    ) {
      try {
        fs.unlinkSync(fullPath);
      } catch {
        // Ignore cleanup errors.
      }
      continue;
    }
    const info = parsed as Partial<StoredAgentMarker> & { pid: number };
    const alive =
      isPidAlive(info.pid) &&
      typeof info.port === "number" &&
      typeof info.nonce === "string" &&
      (await probeAgentSocket(info.port, info.nonce)) === "alive";

    if (!alive) {
      try {
        fs.unlinkSync(fullPath);
      } catch {
        // Ignore cleanup errors.
      }
      continue;
    }
    active.push({
      pid: info.pid,
      mode: info.mode === "acp" || info.mode === "run" ? info.mode : "interactive",
      startedAt: typeof info.startedAt === "string" ? info.startedAt : "",
      cwd: typeof info.cwd === "string" ? info.cwd : "",
    });
  }
  return active;
}

export async function listRunningAgents(
  runningDir = defaultRunningAgentsDir(),
): Promise<RunningAgentInfo[]> {
  if (!fs.existsSync(runningDir)) return [];
  return withDirLock(runningDir, () => scanRunningAgentsUnlocked(runningDir));
}

export async function runIfNoRunningAgents<T>(
  runningDir: string,
  fn: () => Promise<T> | T,
): Promise<{ ok: true; value: T } | { ok: false; runningAgents: RunningAgentInfo[] }> {
  return withDirLock(runningDir, async () => {
    const active = await scanRunningAgentsUnlocked(runningDir);
    if (active.length > 0) {
      return { ok: false, runningAgents: active };
    }
    return { ok: true, value: await fn() };
  });
}
