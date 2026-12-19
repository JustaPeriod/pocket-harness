import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import { buildChildEnv } from "./config.js";

export interface LockMetadata {
  pid?: number;
  pidIdentity?: string;
  createdAt?: number;
  token?: string;
  ticket?: number;
  heartbeat?: boolean;
}

export interface LockSnapshot {
  mtimeMs: number;
  meta: LockMetadata | undefined;
}

export interface AcquireLockOptions {
  lockTimeoutMs: number;
  lockStaleMs: number;
  pollMs?: number;
  timeoutMessage?: string;
}

const DEFAULT_POLL_MS = 15;
const MIN_LIVE_PID_RECLAIM_MS = 5 * 60_000;
const TICKET_PATTERN = /^ticket-(\d+)-([0-9a-f-]+)$/iu;
const CHOOSING_PREFIX = "choosing-";
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));
let cachedCurrentProcessIdentity: string | null = null;

function readProcessIdentity(pid: number): string | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    if (process.platform === "win32") {
      const out = NodeChildProcess.execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `$p = Get-Process -Id ${pid} -ErrorAction Stop; $p.StartTime.ToUniversalTime().Ticks`,
        ],
        { encoding: "utf8", timeout: 2_000, windowsHide: true, env: buildChildEnv(process.env), stdio: ["ignore", "pipe", "ignore"] },
      ).trim();
      return /^\d+$/u.test(out) ? `win32:${out}` : undefined;
    }
    if (process.platform === "linux") {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const closeParen = stat.lastIndexOf(")");
      if (closeParen < 0) return undefined;
      const fields = stat.slice(closeParen + 2).trim().split(/\s+/u);
      // Field 22 (index 19 after comm + state) is monotonic kernel start ticks since boot.
      const startTicks = fields[19] ?? "";
      return /^\d+$/u.test(startTicks) ? `linux:${startTicks}` : undefined;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function currentProcessIdentity(): string | undefined {
  if (process.platform !== "win32" && process.platform !== "linux") return undefined;
  if (cachedCurrentProcessIdentity === null) {
    const resolved = readProcessIdentity(process.pid);
    if (resolved !== undefined) cachedCurrentProcessIdentity = resolved;
    return resolved;
  }
  return cachedCurrentProcessIdentity;
}

function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_BUFFER, 0, 0, Math.max(1, ms));
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

function parseLockMetadata(rawText: string): LockMetadata | undefined {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) return undefined;
  try {
    const raw: unknown = JSON.parse(trimmed);
    if (typeof raw === "number" && Number.isInteger(raw) && raw > 0) {
      // Legacy running-agent lock files contain only "<pid>\n", which JSON.parse reads as a number.
      return { pid: raw };
    }
    if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
      const record = raw as Record<string, unknown>;
      return {
        ...(typeof record.createdAt === "number" && Number.isFinite(record.createdAt)
          ? { createdAt: record.createdAt }
          : {}),
        ...(typeof record.pid === "number" && Number.isInteger(record.pid) && record.pid > 0
          ? { pid: record.pid }
          : {}),
        ...(typeof record.pidIdentity === "string" && record.pidIdentity.length > 0
          ? { pidIdentity: record.pidIdentity }
          : {}),
        ...(typeof record.token === "string" && record.token.length > 0
          ? { token: record.token }
          : {}),
        ...(typeof record.ticket === "number" && Number.isInteger(record.ticket) && record.ticket > 0
          ? { ticket: record.ticket }
          : {}),
        ...(record.heartbeat === true ? { heartbeat: true } : {}),
      };
    }
    return {};
  } catch {
    // Support legacy newline-delimited lock files written as "<pid>\n[token]\n".
    const lines = trimmed.split(/\r?\n/u);
    const parsedPid = Number.parseInt(lines[0] ?? "", 10);
    if (Number.isInteger(parsedPid) && parsedPid > 0) {
      const token = lines[1]?.trim();
      return {
        pid: parsedPid,
        ...(token && token.length > 0 ? { token } : {}),
      };
    }
    return undefined;
  }
}

// Read stat and contents from the exact same open file descriptor so a concurrent
// replacement can never pair a stale timestamp with a fresh owner's metadata.
function readLockSnapshot(filePath: string): LockSnapshot | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const stat = fs.fstatSync(fd);
    const raw = fs.readFileSync(fd, "utf8");
    return { mtimeMs: stat.mtimeMs, meta: parseLockMetadata(raw) };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

// Dead owners are reclaimed immediately. A live PID is never evicted solely for
// exceeding staleMs. Beyond a much larger ceiling, if the owner recorded an exact
// OS-native process identity (Linux boot-relative start ticks, Windows FILETIME
// creation ticks), we compare it exactly so clock jumps and fast PID reuse cannot
// confuse owners, while a blocked event loop or sync I/O call is never evicted.
function isLockSnapshotStale(snapshot: LockSnapshot, staleMs: number): boolean {
  const now = Date.now();
  const meta = snapshot.meta;
  if (meta?.pid !== undefined) {
    if (!isProcessAlive(meta.pid)) return true;
    const reuseLimitMs = Math.max(staleMs * 30, MIN_LIVE_PID_RECLAIM_MS);
    if (now - snapshot.mtimeMs <= reuseLimitMs) return false;
    if (meta.pidIdentity === undefined) return false;
    const actualIdentity = readProcessIdentity(meta.pid);
    if (actualIdentity === undefined) return false;
    return actualIdentity !== meta.pidIdentity;
  }
  if (now - snapshot.mtimeMs > staleMs) return true;
  if (meta?.createdAt !== undefined && now - meta.createdAt > staleMs) return true;
  return false;
}

function startLockHeartbeat(paths: readonly string[], token: string, staleMs: number): () => void {
  const intervalMs = Math.max(1_000, Math.min(30_000, Math.floor(staleMs / 3)));
  const timer = setInterval(() => {
    const now = new Date();
    for (const filePath of paths) {
      const snap = readLockSnapshot(filePath);
      if (snap?.meta?.token !== token) continue;
      try {
        fs.utimesSync(filePath, now, now);
      } catch {
        // The file may have just been released.
      }
    }
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

function safeUnlink(filePath: string): boolean {
  try {
    fs.unlinkSync(filePath);
    return true;
  } catch {
    return false;
  }
}

function cleanupEmptyDir(lockDir: string): void {
  try {
    fs.rmdirSync(lockDir);
  } catch {
    // Directory is still in use or already removed.
  }
}

// Legacy single-file locks may exist (written by older processes or tests).
// Only the winning Bakery ticket holder calls this among new processes, and
// staleness is independently revalidated on the claimed file using a single fd.
function checkLegacyLock(lockPath: string, staleMs: number): "absent" | "live" | "removed" | "failed" {
  const snapshot = readLockSnapshot(lockPath);
  if (snapshot === undefined) {
    return fs.existsSync(lockPath) ? "failed" : "absent";
  }
  if (!isLockSnapshotStale(snapshot, staleMs)) return "live";

  const claimPath = `${lockPath}.stale.${process.pid}.${NodeCrypto.randomUUID()}`;
  try {
    fs.renameSync(lockPath, claimPath);
  } catch {
    return fs.existsSync(lockPath) ? "failed" : "absent";
  }

  const claimed = readLockSnapshot(claimPath);
  if (claimed === undefined || isLockSnapshotStale(claimed, staleMs)) {
    safeUnlink(claimPath);
    return "removed";
  }

  // A fresh legacy lock replaced the stale one before renameSync; restore without
  // overwriting any newer lock at lockPath.
  try {
    fs.linkSync(claimPath, lockPath);
  } catch {
    // Another process already holds lockPath.
  }
  safeUnlink(claimPath);
  return "live";
}

function writeUniqueLockFile(filePath: string, payload: LockMetadata): void {
  const fd = fs.openSync(filePath, "wx", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(payload), "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function tryAcquireLegacyLock(lockPath: string, token: string, staleMs: number): "acquired" | "wait" {
  const pidIdentity = currentProcessIdentity();
  const payload: LockMetadata = {
    pid: process.pid,
    ...(pidIdentity === undefined ? {} : { pidIdentity }),
    createdAt: Date.now(),
    token,
    heartbeat: true,
  };
  try {
    writeUniqueLockFile(lockPath, payload);
    return "acquired";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const status = checkLegacyLock(lockPath, staleMs);
    if (status === "removed" || status === "absent") {
      try {
        writeUniqueLockFile(lockPath, { ...payload, createdAt: Date.now() });
        return "acquired";
      } catch (retryError) {
        if ((retryError as NodeJS.ErrnoException).code !== "EEXIST") throw retryError;
        return "wait";
      }
    }
    return "wait";
  }
}

function releaseLegacyLock(lockPath: string, token: string): void {
  const snapshot = readLockSnapshot(lockPath);
  if (snapshot?.meta?.token === token) {
    safeUnlink(lockPath);
  }
}

function checkWaitStatus(
  lockDir: string,
  myToken: string,
  myTicket: number,
  staleMs: number,
): "ready" | "wait" | "evicted" {
  let entries: string[];
  try {
    entries = fs.readdirSync(lockDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "evicted";
    return "wait";
  }

  const myTicketName = `ticket-${myTicket}-${myToken}`;
  if (!entries.includes(myTicketName)) return "evicted";

  let mustWait = false;
  for (const name of entries) {
    if (name === myTicketName) continue;
    const entryPath = path.join(lockDir, name);
    if (name.startsWith(CHOOSING_PREFIX)) {
      const otherToken = name.slice(CHOOSING_PREFIX.length);
      if (otherToken === myToken) continue;
      const snap = readLockSnapshot(entryPath);
      if (snap === undefined) {
        // The contender finished choosing after readdirSync; re-list so its new ticket is compared.
        return "wait";
      }
      if (isLockSnapshotStale(snap, staleMs)) {
        safeUnlink(entryPath);
        // Re-list after removing a stale choosing marker in case a ticket appeared first.
        return "wait";
      }
      mustWait = true;
      continue;
    }
    const match = TICKET_PATTERN.exec(name);
    if (match === null) continue;
    const otherTicket = Number.parseInt(match[1]!, 10);
    const otherToken = match[2]!;
    if (otherToken === myToken) continue;
    if (!Number.isSafeInteger(otherTicket) || otherTicket <= 0) continue;

    const snap = readLockSnapshot(entryPath);
    if (snap === undefined) continue;
    if (isLockSnapshotStale(snap, staleMs)) {
      safeUnlink(entryPath);
      continue;
    }
    if (otherTicket < myTicket || (otherTicket === myTicket && otherToken < myToken)) {
      mustWait = true;
    }
  }
  return mustWait ? "wait" : "ready";
}

function registerTicketSync(
  lockDir: string,
  token: string,
): { choosingPath: string; ticketPath: string; ticket: number } {
  fs.mkdirSync(lockDir, { recursive: true });
  const choosingPath = path.join(lockDir, `${CHOOSING_PREFIX}${token}`);
  const pidIdentity = currentProcessIdentity();
  writeUniqueLockFile(choosingPath, {
    pid: process.pid,
    ...(pidIdentity === undefined ? {} : { pidIdentity }),
    createdAt: Date.now(),
    token,
  });
  let maxTicket = 0;
  try {
    for (const name of fs.readdirSync(lockDir)) {
      const match = TICKET_PATTERN.exec(name);
      if (match === null) continue;
      const parsed = Number.parseInt(match[1]!, 10);
      if (Number.isSafeInteger(parsed) && parsed > maxTicket) maxTicket = parsed;
    }
  } catch (error) {
    safeUnlink(choosingPath);
    throw error;
  }
  const ticket = maxTicket + 1;
  const ticketPath = path.join(lockDir, `ticket-${ticket}-${token}`);
  try {
    writeUniqueLockFile(ticketPath, {
      pid: process.pid,
      ...(pidIdentity === undefined ? {} : { pidIdentity }),
      createdAt: Date.now(),
      token,
      ticket,
      heartbeat: true,
    });
  } catch (error) {
    safeUnlink(choosingPath);
    throw error;
  }
  safeUnlink(choosingPath);
  return { choosingPath, ticketPath, ticket };
}

export function acquireBakeryLockSync(
  lockPath: string,
  options: AcquireLockOptions,
): () => void {
  const lockDir = `${lockPath}.d`;
  const token = NodeCrypto.randomUUID();
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const deadline = Date.now() + options.lockTimeoutMs;
  const timeoutMessage =
    options.timeoutMessage ?? `Timed out waiting for lock ${lockPath}.`;

  let ticketInfo: { choosingPath: string; ticketPath: string; ticket: number } | undefined;
  let holdsLegacy = false;
  try {
    while (ticketInfo === undefined) {
      try {
        ticketInfo = registerTicketSync(lockDir, token);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          if (Date.now() >= deadline) throw new Error(timeoutMessage);
          sleepSync(pollMs);
          continue;
        }
        throw error;
      }
    }

    while (true) {
      const status = checkWaitStatus(
        lockDir,
        token,
        ticketInfo.ticket,
        options.lockStaleMs,
      );
      if (status === "ready") break;
      if (status === "evicted") throw new Error(timeoutMessage);
      if (Date.now() >= deadline) throw new Error(timeoutMessage);
      sleepSync(pollMs);
    }

    // Also hold the plain lockPath so older processes that only check lockPath
    // mutually exclude against this Bakery ticket holder.
    while (true) {
      if (tryAcquireLegacyLock(lockPath, token, options.lockStaleMs) === "acquired") {
        holdsLegacy = true;
        break;
      }
      if (Date.now() >= deadline) throw new Error(timeoutMessage);
      sleepSync(pollMs);
    }

    const stopHeartbeat = startLockHeartbeat(
      [ticketInfo.ticketPath, lockPath],
      token,
      options.lockStaleMs,
    );
    return () => {
      stopHeartbeat();
      if (holdsLegacy) releaseLegacyLock(lockPath, token);
      safeUnlink(ticketInfo!.choosingPath);
      safeUnlink(ticketInfo!.ticketPath);
      cleanupEmptyDir(lockDir);
    };
  } catch (error) {
    if (holdsLegacy) releaseLegacyLock(lockPath, token);
    if (ticketInfo !== undefined) {
      safeUnlink(ticketInfo.choosingPath);
      safeUnlink(ticketInfo.ticketPath);
      cleanupEmptyDir(lockDir);
    }
    throw error;
  }
}

export async function acquireBakeryLock(
  lockPath: string,
  options: AcquireLockOptions,
): Promise<() => void> {
  const lockDir = `${lockPath}.d`;
  const token = NodeCrypto.randomUUID();
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const deadline = Date.now() + options.lockTimeoutMs;
  const timeoutMessage =
    options.timeoutMessage ?? `Timed out waiting for lock ${lockPath}.`;

  let ticketInfo: { choosingPath: string; ticketPath: string; ticket: number } | undefined;
  let holdsLegacy = false;
  try {
    while (ticketInfo === undefined) {
      try {
        ticketInfo = registerTicketSync(lockDir, token);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          if (Date.now() >= deadline) throw new Error(timeoutMessage);
          await new Promise((resolve) => setTimeout(resolve, pollMs));
          continue;
        }
        throw error;
      }
    }

    while (true) {
      const status = checkWaitStatus(
        lockDir,
        token,
        ticketInfo.ticket,
        options.lockStaleMs,
      );
      if (status === "ready") break;
      if (status === "evicted") throw new Error(timeoutMessage);
      if (Date.now() >= deadline) throw new Error(timeoutMessage);
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }

    while (true) {
      if (tryAcquireLegacyLock(lockPath, token, options.lockStaleMs) === "acquired") {
        holdsLegacy = true;
        break;
      }
      if (Date.now() >= deadline) throw new Error(timeoutMessage);
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }

    const stopHeartbeat = startLockHeartbeat(
      [ticketInfo.ticketPath, lockPath],
      token,
      options.lockStaleMs,
    );
    return () => {
      stopHeartbeat();
      if (holdsLegacy) releaseLegacyLock(lockPath, token);
      safeUnlink(ticketInfo!.choosingPath);
      safeUnlink(ticketInfo!.ticketPath);
      cleanupEmptyDir(lockDir);
    };
  } catch (error) {
    if (holdsLegacy) releaseLegacyLock(lockPath, token);
    if (ticketInfo !== undefined) {
      safeUnlink(ticketInfo.choosingPath);
      safeUnlink(ticketInfo.ticketPath);
      cleanupEmptyDir(lockDir);
    }
    throw error;
  }
}
