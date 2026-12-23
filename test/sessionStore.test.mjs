import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import fsBuiltin from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";

import { makeAcpHost } from "../dist/acp.js";
import { acquireBakeryLockSync, warmCurrentProcessIdentity } from "../dist/fileLock.js";
import { isValidAttachmentData, SessionAttachmentLimitError, SessionConflictError, SessionNotFoundError, SessionStore } from "../dist/sessionStore.js";
import { HarnessCore } from "../dist/agent.js";

function tempDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `pocket-harness-${name}-`));
}

test("core reports save conflicts and I/O errors, and retains the winning session", () => {
  const dataDir = tempDir("core-save-errors");
  const workspace = tempDir("core-save-workspace");
  try {
    const config = { model: "fake", reasoningEffort: "off", dataDir };
    const first = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const second = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const initial = first.newSession(workspace);
    const a = first.loadSession(initial.id);
    const b = second.loadSession(initial.id);
    b.title = "saved title";
    second.persistSession(b);
    a.title = "unsaved title";
    assert.throws(() => first.persistSession(a), SessionConflictError);
    assert.equal(new SessionStore(dataDir, { snapshotFsync: false }).load(initial.id).title, "saved title");
    second.store.save = () => { throw new Error("disk full"); };
    assert.throws(() => second.persistSession(b), /disk full/);
  } finally {
    removeDir(dataDir);
    removeDir(workspace);
  }
});

test("provider context and cache measurements survive session reloads", () => {
  const dataDir = tempDir("core-usage-persistence");
  const workspace = tempDir("core-usage-workspace");
  try {
    const config = { model: "fake", reasoningEffort: "off", dataDir };
    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const session = core.newSession(workspace);
    session.messages.push({ role: "user", content: "hello" });
    session.providerPromptTokens = 1234;
    session.providerPromptMessageCount = 1;
    session.tokenEstimateRatio = 2.5;
    session.lastCacheUsage = { cachedPromptTokens: 900, promptCacheMissTokens: 334 };
    core.persistSession(session);
    const reader = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const loaded = reader.loadSession(session.id);
    assert.equal(loaded.providerPromptTokens, 1234);
    assert.equal(loaded.providerPromptMessageCount, 1);
    assert.equal(loaded.tokenEstimateRatio, 2.5);
    assert.deepEqual(loaded.lastCacheUsage, { cachedPromptTokens: 900, promptCacheMissTokens: 334 });
    loaded.providerPromptTokens = undefined;
    loaded.providerPromptMessageCount = undefined;
    loaded.tokenEstimateRatio = undefined;
    loaded.lastCacheUsage = undefined;
    reader.persistSession(loaded);
    const cleared = new SessionStore(dataDir, { snapshotFync: false }).load(session.id);
    assert.equal(cleared.providerPromptTokens, undefined);
    assert.equal(cleared.lastCacheUsage, undefined);
  } finally {
    removeDir(dataDir);
    removeDir(workspace);
  }
});

function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

function makeSession(id, overrides = {}) {
  const now = new Date().toISOString();
  return {
    id,
    cwd: "C:/work/project",
    additionalDirectories: [],
    createdAt: now,
    updatedAt: now,
    messages: [{ role: "user", content: `hello ${"x".repeat(2_000)}` }],
    transcript: [{ id: "m1", role: "user", text: "hello" }],
    ...overrides,
  };
}

test("attachment validation handles large base64 payloads and rejects malformed padding", () => {
  assert.equal(isValidAttachmentData("AQID".repeat(2_000_000)), true);
  for (const value of ["", "AAA", "====", "AA=A", "A===", "AB C", "💩"]) {
    assert.equal(isValidAttachmentData(value), false);
  }
  for (const value of ["AAAA", "AAA=", "AA=="]) assert.equal(isValidAttachmentData(value), true);
});

test("audio and files share bounded storage across history and cursor checkpoints", () => {
  const dataDir = tempDir("store-attachments");
  try {
    const options = { snapshotFsync: false, maxAttachmentBytes: 2048, maxSessionAttachmentBytes: 2048 };
    const store = new SessionStore(dataDir, options);
    const id = "ph_media1";
    const dataA = Buffer.alloc(1024, 1).toString("base64");
    const dataB = Buffer.alloc(1024, 2).toString("base64");
    const dataC = Buffer.alloc(1024, 3).toString("base64");
    const audio = { type: "audio", mimeType: "audio/wav", data: dataA };
    const file = { type: "file", mimeType: "application/pdf", filename: "test.pdf", uri: "file:///test.pdf", data: dataB };
    const state = makeSession(id, {
      messages: [{ role: "user", content: [audio] }],
      transcript: [{ id: "m1", role: "user", text: "", parts: [audio] }],
    });
    store.save(state);
    const sessionsDir = path.join(dataDir, "sessions");
    const blobDir = path.join(sessionsDir, `${id}.attachments`);
    const snapshot = fs.readFileSync(path.join(sessionsDir, `${id}.json`), "utf8");
    assert.equal(snapshot.includes(dataA), false);
    store.saveCursor(id, "cursor1", { messages: state.messages, archivedMessages: [], transcript: state.transcript });
    assert.equal(fs.readFileSync(path.join(sessionsDir, `${id}.cursors`, "cursor1.json"), "utf8").includes(dataA), false);
    assert.equal(fs.readdirSync(blobDir).length, 1);
    assert.deepEqual(new SessionStore(dataDir, options).load(id).messages, state.messages);
    assert.deepEqual(store.loadCursor(id, "cursor1").transcript, state.transcript);
    store.assertAttachmentCapacity(id, { ...state, archivedMessages: [] }, [file]);
    const next = { ...state, messages: [{ role: "user", content: [file] }], transcript: [{ id: "m2", role: "user", text: "", parts: [file] }] };
    store.save(next);
    assert.equal(fs.readdirSync(blobDir).length, 2, "the cursor still needs the previous attachment");
    assert.throws(() => store.assertAttachmentCapacity(id, { ...next, archivedMessages: [] }, [{ ...file, data: dataC }]), SessionAttachmentLimitError);
    assert.deepEqual(new SessionStore(dataDir, options).load(id).messages, next.messages);
    store.deleteCursor(id, "cursor1");
    assert.equal(fs.readdirSync(blobDir).length, 1, "deleting the final reference reclaims the old attachment");
    const abandonedBlob = path.join(blobDir, "a".repeat(64));
    fs.writeFileSync(abandonedBlob, Buffer.alloc(1024), { mode: 0o600 });
    store.assertAttachmentCapacity(id, { ...next, archivedMessages: [] }, [{ ...file, data: dataC }]);
    assert.equal(fs.existsSync(abandonedBlob), false, "a blob staged before a crash does not consume the quota");

    const fork = { ...next, id: "ph_mediafork", parentSessionId: id };
    store.save(fork);
    store.delete(id);
    assert.equal(fs.existsSync(blobDir), false);
    assert.deepEqual(new SessionStore(dataDir, options).load(fork.id).messages, fork.messages);
  } finally {
    removeDir(dataDir);
  }
});

test("stale journal generations do not keep removed attachments against the quota", () => {
  const dataDir = tempDir("store-stale-attachment");
  const originalUnlink = fsBuiltin.unlinkSync;
  try {
    const id = "ph_stale_attachment";
    const journalPath = path.join(dataDir, "sessions", `${id}.jsonl`);
    const blobDir = path.join(dataDir, "sessions", `${id}.attachments`);
    const options = { snapshotFsync: false, journalMaxRecords: 2, maxAttachmentBytes: 4, maxSessionAttachmentBytes: 4 };
    const store = new SessionStore(dataDir, options);
    const fileA = { type: "file", mimeType: "application/pdf", filename: "a.pdf", uri: "file:///a.pdf", data: Buffer.alloc(4, 1).toString("base64") };
    const fileB = { ...fileA, filename: "b.pdf", uri: "file:///b.pdf", data: Buffer.alloc(4, 2).toString("base64") };
    const base = makeSession(id, { messages: [], transcript: [], archivedMessages: [] });
    store.save(base);
    store.save({ ...base, messages: [{ role: "user", content: [fileA] }], transcript: [{ id: "a", role: "user", text: "", parts: [fileA] }] });
    let blockedRemoval = false;
    fsBuiltin.unlinkSync = (target) => {
      if (target === journalPath && !blockedRemoval) {
        blockedRemoval = true;
        throw Object.assign(new Error("simulated journal removal failure"), { code: "EACCES" });
      }
      return originalUnlink(target);
    };
    syncBuiltinESMExports();
    store.save(base);
    fsBuiltin.unlinkSync = originalUnlink;
    syncBuiltinESMExports();
    assert.equal(blockedRemoval, true);
    assert.match(fs.readFileSync(journalPath, "utf8"), /__pocket_attachment_v1__:/);
    assert.equal(fs.readdirSync(blobDir).length, 0, "obsolete journal references must not retain the removed blob");
    assert.doesNotThrow(() => store.assertAttachmentCapacity(id, base, [fileB]));

    store.saveCursor(id, "retained", { messages: [{ role: "user", content: [fileA] }], transcript: [] });
    assert.throws(() => store.assertAttachmentCapacity(id, base, [fileB]), SessionAttachmentLimitError);
    store.deleteCursor(id, "retained");
    assert.doesNotThrow(() => store.assertAttachmentCapacity(id, base, [fileB]));
    const current = { ...base, messages: [{ role: "user", content: [fileB] }], transcript: [{ id: "b", role: "user", text: "", parts: [fileB] }] };
    store.save(current);
    assert.equal(fs.readdirSync(blobDir).length, 1, "current-generation journal references must retain their blob");
    assert.deepEqual(new SessionStore(dataDir, options).load(id).messages, current.messages);
  } finally {
    fsBuiltin.unlinkSync = originalUnlink;
    syncBuiltinESMExports();
    removeDir(dataDir);
  }
});

test("session store rejects snapshots without a valid generation or with raw inline attachments", () => {
  const dataDir = tempDir("store-strict-format");
  try {
    const sessionsDir = path.join(dataDir, "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    const store = new SessionStore(dataDir, { snapshotFsync: false });

    const missingGen = makeSession("ph_nogen");
    fs.writeFileSync(path.join(sessionsDir, "ph_nogen.json"), JSON.stringify(missingGen));
    assert.throws(() => store.load("ph_nogen"), /missing or invalid snapshot generation/);

    const inlineData = Buffer.alloc(128, 7).toString("base64");
    const part = { type: "audio", mimeType: "audio/wav", data: inlineData };
    const inlineSession = {
      ...makeSession("ph_inline1", {
        messages: [{ role: "user", content: [part] }],
        transcript: [{ id: "m1", role: "user", text: "", parts: [part] }],
      }),
      __pocketHarnessGeneration: 1,
    };
    fs.writeFileSync(path.join(sessionsDir, "ph_inline1.json"), JSON.stringify(inlineSession));
    assert.throws(() => store.load("ph_inline1"), /Invalid saved attachment reference/);
  } finally {
    removeDir(dataDir);
  }
});

test("session store keeps a snapshot and appends small per-session journal deltas", () => {
  const dataDir = tempDir("store-journal");
  try {
    const sessionsDir = path.join(dataDir, "sessions");
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const id = "ph_journal1";
    const snapshotPath = path.join(sessionsDir, `${id}.json`);
    const journalPath = path.join(sessionsDir, `${id}.jsonl`);

    const base = makeSession(id, {
      updatedAt: "2026-01-01T00:00:00.000Z",
      archivedMessages: [{ role: "user", content: "archived-1" }],
    });
    store.save(base);
    assert.equal(fs.existsSync(snapshotPath), true);
    assert.equal(fs.existsSync(journalPath), false);
    const baseSnapshot = fs.readFileSync(snapshotPath, "utf8");

    const second = {
      ...base,
      updatedAt: "2026-01-01T00:00:01.000Z",
      messages: [...base.messages, { role: "assistant", content: "answer" }],
      transcript: [...base.transcript, { id: "m2", role: "assistant", text: "answer" }],
      archivedMessages: [...base.archivedMessages, { role: "assistant", content: "archived-2" }],
    };
    store.save(second);
    assert.equal(fs.existsSync(journalPath), true);
    assert.equal(fs.readFileSync(snapshotPath, "utf8"), baseSnapshot);
    const firstLines = fs.readFileSync(journalPath, "utf8").trim().split(/\r?\n/u);
    assert.equal(firstLines.length, 1);
    const firstRecord = JSON.parse(firstLines[0]);
    assert.equal(firstRecord.arrays.messages.append.length, 1);
    assert.equal(firstRecord.arrays.messages.replace, undefined);
    assert.equal(firstRecord.arrays.messages.dropFront, undefined);
    assert.equal(firstRecord.arrays.archivedMessages.append.length, 1);
    assert.equal(firstRecord.arrays.transcript.append.length, 1);
    assert.ok(fs.statSync(journalPath).size < fs.statSync(snapshotPath).size);

    const pruned = {
      ...second,
      updatedAt: "2026-01-01T00:00:02.000Z",
      messages: [second.messages[0], { role: "assistant", content: "[Earlier tool output omitted]" }],
    };
    store.save(pruned);
    const secondLines = fs.readFileSync(journalPath, "utf8").trim().split(/\r?\n/u);
    assert.equal(secondLines.length, 2);
    const secondRecord = JSON.parse(secondLines[1]);
    assert.equal(secondRecord.arrays.messages.replace.length, 2);

    const compacted = {
      ...pruned,
      updatedAt: "2026-01-01T00:00:03.000Z",
      messages: pruned.messages.slice(1),
      transcript: [],
      archivedMessages: [...pruned.archivedMessages, { role: "user", content: "archived-3" }],
    };
    store.save(compacted);
    const thirdRecord = JSON.parse(fs.readFileSync(journalPath, "utf8").trim().split(/\r?\n/u)[2]);
    assert.equal(thirdRecord.arrays.messages.dropFront, 1);
    assert.equal(thirdRecord.arrays.messages.replace, undefined);
    assert.deepEqual(thirdRecord.arrays.messages.append, undefined);
    assert.equal(thirdRecord.arrays.transcript.replace.length, 0);

    const other = makeSession("ph_other2");
    store.save(other);
    assert.equal(fs.existsSync(path.join(sessionsDir, "ph_other2.json")), true);
    assert.equal(fs.existsSync(path.join(sessionsDir, "ph_other2.jsonl")), false);

    fs.appendFileSync(journalPath, '{"v":1,"arrays":', "utf8");
    const reader = new SessionStore(dataDir, { snapshotFsync: false });
    const loaded = reader.load(id);
    assert.equal(loaded.updatedAt, "2026-01-01T00:00:03.000Z");
    assert.equal(loaded.messages.length, 1);
    assert.equal(loaded.messages[0].content, "[Earlier tool output omitted]");
    assert.equal(loaded.transcript.length, 0);
    assert.equal(loaded.archivedMessages.length, 3);
    assert.equal(loaded.archivedMessages[2].content, "archived-3");
    assert.deepEqual(
      reader.list().map((session) => session.id).sort(),
      [id, "ph_other2"],
    );
  } finally {
    removeDir(dataDir);
  }
});

test("interrupted journal appends distinguish incomplete and completed records", () => {
  for (const failure of ["partial", "partial-unrepaired", "complete"]) {
    const dataDir = tempDir("store-append-failure");
    const originalAppend = fsBuiltin.appendFileSync;
    const originalTruncate = fsBuiltin.truncateSync;
    try {
      const id = "ph_append_failure";
      const journalPath = path.join(dataDir, "sessions", `${id}.jsonl`);
      const store = new SessionStore(dataDir, { snapshotFsync: false });
      const base = makeSession(id);
      store.save(base);
      const prior = { ...base, title: "Previously committed" };
      store.save(prior);
      const attempted = { ...prior, title: "New title", historySummary: "Compacted summary" };
      let failureInjected = false;
      fsBuiltin.appendFileSync = (target, data, ...args) => {
        if (target === journalPath && !failureInjected) {
          failureInjected = true;
          const written = failure === "complete" ? data : String(data).slice(0, -1);
          originalAppend(target, written, ...args);
          throw Object.assign(new Error("simulated append failure"), { code: "ENOSPC" });
        }
        return originalAppend(target, data, ...args);
      };
      fsBuiltin.truncateSync = (target, ...args) => {
        if (failure === "partial-unrepaired" && target === journalPath) throw new Error("simulated truncate failure");
        return originalTruncate(target, ...args);
      };
      syncBuiltinESMExports();
      if (failure === "complete") {
        assert.doesNotThrow(() => store.save(attempted), failure);
      } else {
        assert.throws(() => store.save(attempted), /simulated append failure/, failure);
      }
      assert.equal(failureInjected, true, failure);
      fsBuiltin.appendFileSync = originalAppend;
      fsBuiltin.truncateSync = originalTruncate;
      syncBuiltinESMExports();
      if (failure === "partial-unrepaired") {
        const journal = fs.readFileSync(journalPath, "utf8");
        assert.equal(journal.endsWith("\n"), false);
        assert.doesNotThrow(() => JSON.parse(journal.split("\n").at(-1)), "the interrupted record is otherwise valid JSON");
        const recovered = new SessionStore(dataDir, { snapshotFsync: false }).load(id);
        assert.equal(recovered.title, prior.title);
        assert.equal(recovered.historySummary, undefined);
        store.load(id);
      }
      const later = { ...(failure === "complete" ? attempted : prior), updatedAt: "2026-01-01T00:00:05.000Z" };
      assert.doesNotThrow(() => store.save(later), failure);
      const loaded = new SessionStore(dataDir, { snapshotFsync: false }).load(id);
      assert.equal(loaded.title, later.title, failure);
      assert.equal(loaded.historySummary, later.historySummary, failure);
    } finally {
      fsBuiltin.appendFileSync = originalAppend;
      fsBuiltin.truncateSync = originalTruncate;
      syncBuiltinESMExports();
      removeDir(dataDir);
    }
  }
});

test("a committed journal save remains successful when snapshot maintenance fails", () => {
  for (const failure of ["snapshot", "journal-removal"]) {
    const dataDir = tempDir("store-compact-maintenance");
    const originalRename = fsBuiltin.renameSync;
    const originalWrite = fsBuiltin.writeFileSync;
    const originalUnlink = fsBuiltin.unlinkSync;
    try {
      const id = "ph_maintenance";
      const snapshotPath = path.join(dataDir, "sessions", `${id}.json`);
      const journalPath = path.join(dataDir, "sessions", `${id}.jsonl`);
      const store = new SessionStore(dataDir, { snapshotFsync: false, journalMaxRecords: 1 });
      const file = { type: "file", mimeType: "application/pdf", filename: "report.pdf", uri: "file:///report.pdf", data: "AQID" };
      const base = makeSession(id, { messages: [{ role: "user", content: [file] }] });
      store.save(base);
      const next = { ...base, historySummary: "The committed summary", messages: [{ role: "user", content: "after compaction" }], archivedMessages: base.messages };
      let failureInjected = false;
      fsBuiltin.renameSync = (source, target) => {
        if (failure === "snapshot" && target === snapshotPath) {
          failureInjected = true;
          throw Object.assign(new Error("simulated snapshot rename failure"), { code: "EACCES" });
        }
        return originalRename(source, target);
      };
      fsBuiltin.writeFileSync = (target, ...args) => {
        if (failure === "snapshot" && target === snapshotPath) {
          throw Object.assign(new Error("simulated snapshot replacement failure"), { code: "EACCES" });
        }
        return originalWrite(target, ...args);
      };
      fsBuiltin.unlinkSync = (target) => {
        if (failure === "journal-removal" && target === journalPath && !failureInjected) {
          failureInjected = true;
          throw Object.assign(new Error("simulated journal removal failure"), { code: "EACCES" });
        }
        return originalUnlink(target);
      };
      syncBuiltinESMExports();
      assert.doesNotThrow(() => store.save(next), failure);
      assert.equal(failureInjected, true, failure);
      fsBuiltin.renameSync = originalRename;
      fsBuiltin.writeFileSync = originalWrite;
      fsBuiltin.unlinkSync = originalUnlink;
      syncBuiltinESMExports();
      const later = { ...next, title: "Still writable after maintenance failure" };
      assert.doesNotThrow(() => store.save(later), failure);
      const loaded = new SessionStore(dataDir, { snapshotFsync: false }).load(id);
      assert.equal(loaded.historySummary, next.historySummary, failure);
      assert.equal(loaded.title, later.title, failure);
      assert.deepEqual(loaded.messages, later.messages, failure);
      assert.deepEqual(loaded.archivedMessages, base.messages, failure);
    } finally {
      fsBuiltin.renameSync = originalRename;
      fsBuiltin.writeFileSync = originalWrite;
      fsBuiltin.unlinkSync = originalUnlink;
      syncBuiltinESMExports();
      removeDir(dataDir);
    }
  }
});

test("session journals compact into the snapshot once they reach the record limit", () => {
  const dataDir = tempDir("store-compact");
  try {
    const sessionsDir = path.join(dataDir, "sessions");
    const id = "ph_compact1";
    const snapshotPath = path.join(sessionsDir, `${id}.json`);
    const journalPath = path.join(sessionsDir, `${id}.jsonl`);
    const store = new SessionStore(dataDir, {
      snapshotFsync: false,
      journalMaxRecords: 2,
      journalMaxBytes: 10_000_000,
    });
    let session = makeSession(id, { updatedAt: "2026-01-01T00:00:00.000Z", archivedMessages: [] });
    store.save(session);
    session = {
      ...session,
      updatedAt: "2026-01-01T00:00:01.000Z",
      messages: [...session.messages, { role: "assistant", content: "one" }],
    };
    store.save(session);
    assert.equal(fs.existsSync(journalPath), true);
    session = {
      ...session,
      updatedAt: "2026-01-01T00:00:02.000Z",
      messages: [...session.messages, { role: "assistant", content: "two" }],
    };
    store.save(session);
    assert.equal(fs.existsSync(journalPath), false);
    const snapshot = JSON.parse(fs.readFileSync(snapshotPath, "utf8"));
    assert.equal(snapshot.updatedAt, "2026-01-01T00:00:02.000Z");
    assert.equal(snapshot.messages.length, 3);
    const loaded = new SessionStore(dataDir, { snapshotFsync: false }).load(id);
    assert.equal(loaded.messages.length, 3);
    assert.equal(loaded.messages[2].content, "two");
  } finally {
    removeDir(dataDir);
  }
});

test("session store uses write locks, clears stale locks, and detects conflicting writers", async () => {
  const dataDir = tempDir("store-lock");
  try {
    const sessionsDir = path.join(dataDir, "sessions");
    const id = "ph_lock1";
    const lockPath = path.join(sessionsDir, `${id}.json.lock`);
    const store = new SessionStore(dataDir, {
      snapshotFsync: false,
      lockTimeoutMs: 80,
      lockStaleMs: 1_000,
    });
    const base = makeSession(id, { updatedAt: "2026-01-01T00:00:00.000Z" });
    store.save(base);

    const lockDir = `${lockPath}.d`;
    fs.mkdirSync(lockDir, { recursive: true });
    const liveTicket = path.join(lockDir, "ticket-1-00000000-0000-0000-0000-000000000001");
    fs.writeFileSync(
      liveTicket,
      JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: "00000000-0000-0000-0000-000000000001", ticket: 1 }),
      "utf8",
    );
    assert.throws(
      () => store.save({ ...base, updatedAt: "2026-01-01T00:00:01.000Z" }),
      /Timed out waiting for session lock/,
    );
    assert.equal(fs.existsSync(liveTicket), true);
    fs.unlinkSync(liveTicket);
    fs.rmdirSync(lockDir);

    fs.mkdirSync(lockDir, { recursive: true });
    const deadTicket = path.join(lockDir, "ticket-1-00000000-0000-0000-0000-000000000002");
    fs.writeFileSync(
      deadTicket,
      JSON.stringify({ pid: 999_999_999, createdAt: Date.now() - 5_000, token: "00000000-0000-0000-0000-000000000002", ticket: 1 }),
      "utf8",
    );
    store.save({ ...base, updatedAt: "2026-01-01T00:00:02.000Z" });
    assert.equal(fs.existsSync(deadTicket), false);

    // An old lock owned by a live process must NOT be evicted solely due to age.
    fs.mkdirSync(lockDir, { recursive: true });
    const oldLiveTicket = path.join(lockDir, "ticket-1-11111111-1111-1111-1111-111111111111");
    fs.writeFileSync(
      oldLiveTicket,
      JSON.stringify({
        pid: process.pid,
        createdAt: Date.now() - 60_000,
        token: "11111111-1111-1111-1111-111111111111",
        ticket: 1,
      }),
      "utf8",
    );
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(oldLiveTicket, past, past);
    assert.throws(
      () => store.save({ ...base, updatedAt: "2026-01-01T00:00:03.000Z" }),
      /Timed out waiting for session lock/,
    );
    assert.equal(fs.existsSync(oldLiveTicket), true);
    fs.unlinkSync(oldLiveTicket);
    fs.rmdirSync(lockDir);

    // On platforms with exact OS process identity checks, verify a matching live
    // pidIdentity past the ceiling is kept, while a mismatched (reused PID) one is reclaimed.
    if (process.platform === "win32" || process.platform === "linux") {
      await warmCurrentProcessIdentity();
      const farPast = new Date(Date.now() - 10 * 60_000);
      const probePath = path.join(sessionsDir, "probe-id.lock");
      const releaseProbe = acquireBakeryLockSync(probePath, { lockTimeoutMs: 2_000, lockStaleMs: 5_000 });
      const probeDir = `${probePath}.d`;
      const probeTicket = fs.readdirSync(probeDir).find((name) => name.startsWith("ticket-"));
      assert.ok(probeTicket);
      const currentIdentity = JSON.parse(fs.readFileSync(path.join(probeDir, probeTicket), "utf8")).pidIdentity;
      releaseProbe();
      assert.equal(typeof currentIdentity, "string");

      fs.mkdirSync(lockDir, { recursive: true });
      const blockedLiveTicket = path.join(lockDir, "ticket-1-22222222-2222-2222-2222-222222222222");
      fs.writeFileSync(
        blockedLiveTicket,
        JSON.stringify({
          pid: process.pid,
          pidIdentity: currentIdentity,
          createdAt: farPast.getTime(),
          token: "22222222-2222-2222-2222-222222222222",
          ticket: 1,
        }),
        "utf8",
      );
      fs.utimesSync(blockedLiveTicket, farPast, farPast);
      assert.throws(
        () => store.save({ ...base, updatedAt: "2026-01-01T00:00:05.000Z" }),
        /Timed out waiting for session lock/,
      );
      assert.equal(fs.existsSync(blockedLiveTicket), true);
      fs.unlinkSync(blockedLiveTicket);
      fs.rmdirSync(lockDir);

      fs.mkdirSync(lockDir, { recursive: true });
      const reusedPidTicket = path.join(lockDir, "ticket-1-33333333-3333-3333-3333-333333333333");
      fs.writeFileSync(
        reusedPidTicket,
        JSON.stringify({
          pid: process.pid,
          pidIdentity: `${process.platform}:1`,
          createdAt: farPast.getTime(),
          token: "33333333-3333-3333-3333-333333333333",
          ticket: 1,
        }),
        "utf8",
      );
      fs.utimesSync(reusedPidTicket, farPast, farPast);
      store.save({ ...base, updatedAt: "2026-01-01T00:00:06.000Z" });
      assert.equal(fs.existsSync(reusedPidTicket), false);
    }

    const writerA = new SessionStore(dataDir, { snapshotFsync: false });
    const writerB = new SessionStore(dataDir, { snapshotFsync: false });
    const stateA = writerA.load(id);
    const stateB = writerB.load(id);
    const nextA = {
      ...stateA,
      updatedAt: "2026-01-01T00:00:03.000Z",
      messages: [...stateA.messages, { role: "assistant", content: "from A" }],
    };
    writerA.save(nextA);
    assert.throws(
      () =>
        writerB.save({
          ...stateB,
          updatedAt: "2026-01-01T00:00:04.000Z",
          messages: [...stateB.messages, { role: "assistant", content: "from B" }],
        }),
      SessionConflictError,
    );
    const reloadedB = writerB.load(id);
    writerB.save({
      ...reloadedB,
      updatedAt: "2026-01-01T00:00:05.000Z",
      messages: [...reloadedB.messages, { role: "assistant", content: "from B" }],
    });
    const final = new SessionStore(dataDir, { snapshotFsync: false }).load(id);
    assert.equal(final.messages.length, 3);
    assert.equal(final.messages[1].content, "from A");
    assert.equal(final.messages[2].content, "from B");

    assert.equal(store.delete(id), true);
    assert.equal(fs.existsSync(path.join(sessionsDir, `${id}.json`)), false);
    assert.equal(fs.existsSync(path.join(sessionsDir, `${id}.jsonl`)), false);
    assert.throws(() => store.load(id), SessionNotFoundError);
  } finally {
    removeDir(dataDir);
  }
});

test("session journals persist equal-length replacements and truncated tails stay writable", () => {
  const dataDir = tempDir("store-content");
  try {
    const sessionsDir = path.join(dataDir, "sessions");
    const id = "ph_content1";
    const journalPath = path.join(sessionsDir, `${id}.jsonl`);
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const base = makeSession(id, {
      updatedAt: "2026-01-01T00:00:00.000Z",
      messages: [
        {
          role: "assistant",
          content: "cat",
          reasoning_items: [{ type: "reasoning", id: "rs_1", encrypted_content: "aaa" }],
        },
      ],
      archivedMessages: [{ role: "user", content: "red" }],
      transcript: [{ id: "m1", role: "assistant", text: "yes" }],
    });
    store.save(base);
    const changed = {
      ...base,
      updatedAt: "2026-01-01T00:00:01.000Z",
      messages: [
        {
          role: "assistant",
          content: "dog",
          reasoning_items: [{ type: "reasoning", id: "rs_1", encrypted_content: "bbb" }],
        },
      ],
      archivedMessages: [{ role: "user", content: "tan" }],
      transcript: [{ id: "m1", role: "assistant", text: "no!" }],
    };
    store.save(changed);
    const reloaded = new SessionStore(dataDir, { snapshotFsync: false }).load(id);
    assert.equal(reloaded.messages[0].content, "dog");
    assert.equal(reloaded.messages[0].reasoning_items[0].encrypted_content, "bbb");
    assert.equal(reloaded.archivedMessages[0].content, "tan");
    assert.equal(reloaded.transcript[0].text, "no!");

    fs.appendFileSync(journalPath, '{"v":1,"arrays":', "utf8");
    const recovered = new SessionStore(dataDir, { snapshotFsync: false });
    const loaded = recovered.load(id);
    assert.equal(loaded.messages[0].content, "dog");
    const next = {
      ...loaded,
      updatedAt: "2026-01-01T00:00:02.000Z",
      messages: [...loaded.messages, { role: "assistant", content: "next" }],
    };
    recovered.save(next);
    const final = new SessionStore(dataDir, { snapshotFsync: false }).load(id);
    assert.equal(final.messages.length, 2);
    assert.equal(final.messages[1].content, "next");
  } finally {
    removeDir(dataDir);
  }
});

test("session listing uses a metadata summary without loading full histories", () => {
  const dataDir = tempDir("store-summary");
  try {
    const sessionsDir = path.join(dataDir, "sessions");
    const id = "ph_summary1";
    const summaryPath = path.join(sessionsDir, `${id}.json.meta`);
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const base = makeSession(id, {
      updatedAt: "2026-01-01T00:00:00.000Z",
      title: "Original title",
    });
    store.save(base);
    assert.equal(fs.existsSync(summaryPath), true);
    const first = new SessionStore(dataDir, { snapshotFsync: false }).list();
    assert.equal(first.length, 1);
    assert.equal(first[0].title, "Original title");
    assert.equal("messages" in first[0], false);
    assert.equal("transcript" in first[0], false);

    const renamed = {
      ...base,
      updatedAt: "2026-01-01T00:00:05.000Z",
      title: "Renamed title",
      messages: [...base.messages, { role: "assistant", content: "more" }],
      transcript: [...base.transcript, { id: "m2", role: "assistant", text: "more" }],
    };
    store.save(renamed);
    const listed = new SessionStore(dataDir, { snapshotFsync: false }).list();
    assert.equal(listed[0].title, "Renamed title");
    assert.equal(listed[0].updatedAt, "2026-01-01T00:00:05.000Z");

    fs.unlinkSync(summaryPath);
    const rebuilt = new SessionStore(dataDir, { snapshotFsync: false }).list();
    assert.equal(rebuilt[0].title, "Renamed title");
    assert.equal(JSON.parse(fs.readFileSync(summaryPath, "utf8")).title, "Renamed title");

    const reader = new SessionStore(dataDir, { snapshotFsync: false });
    assert.equal(reader.delete(id), true);
    assert.equal(fs.existsSync(summaryPath), false);
  } finally {
    removeDir(dataDir);
  }
});

test("failed mixed-generation journal repair preserves later committed records", () => {
  const dataDir = tempDir("store-repair-failure");
  const originalUnlink = fsBuiltin.unlinkSync;
  const originalWrite = fsBuiltin.writeFileSync;
  try {
    const id = "ph_repair_failure";
    const journalPath = path.join(dataDir, "sessions", `${id}.jsonl`);
    const store = new SessionStore(dataDir, { snapshotFsync: false, journalMaxRecords: 2, journalMaxBytes: 10_000_000 });
    const base = makeSession(id);
    store.save(base);
    store.save({ ...base, title: "First save" });
    let blockedRemoval = false;
    fsBuiltin.unlinkSync = (target) => {
      if (target === journalPath && !blockedRemoval) {
        blockedRemoval = true;
        throw Object.assign(new Error("simulated journal removal failure"), { code: "EACCES" });
      }
      return originalUnlink(target);
    };
    syncBuiltinESMExports();
    const snapshotState = { ...base, title: "Snapshot state" };
    store.save(snapshotState);
    assert.equal(blockedRemoval, true);
    fsBuiltin.unlinkSync = originalUnlink;
    syncBuiltinESMExports();
    const committed = { ...snapshotState, title: "Later committed save", historySummary: "Must survive repair" };
    store.save(committed);
    const originalJournal = fs.readFileSync(journalPath, "utf8");
    assert.ok(new Set(originalJournal.trim().split("\n").map((line) => JSON.parse(line).g)).size > 1);

    let repairFailureInjected = false;
    fsBuiltin.writeFileSync = (target, data, ...args) => {
      if (typeof target === "string" && (target === journalPath || target.startsWith(`${journalPath}.`))) {
        repairFailureInjected = true;
        originalWrite(target, "", ...args);
        throw Object.assign(new Error("simulated repair write failure"), { code: "ENOSPC" });
      }
      return originalWrite(target, data, ...args);
    };
    syncBuiltinESMExports();
    const reader = new SessionStore(dataDir, { snapshotFsync: false });
    assert.throws(() => reader.load(id), /simulated repair write failure/);
    assert.equal(repairFailureInjected, true);
    assert.equal(fs.readFileSync(journalPath, "utf8"), originalJournal);
    fsBuiltin.writeFileSync = originalWrite;
    syncBuiltinESMExports();
    const loaded = reader.load(id);
    assert.equal(loaded.title, committed.title);
    assert.equal(loaded.historySummary, committed.historySummary);
    const later = { ...loaded, title: "Writable after failed repair" };
    reader.save(later);
    const reloaded = new SessionStore(dataDir, { snapshotFsync: false }).load(id);
    assert.equal(reloaded.title, later.title);
    assert.equal(reloaded.historySummary, committed.historySummary);
  } finally {
    fsBuiltin.unlinkSync = originalUnlink;
    fsBuiltin.writeFileSync = originalWrite;
    syncBuiltinESMExports();
    removeDir(dataDir);
  }
});

test("session journals ignore stale pre-compaction generations after a crash", () => {
  const dataDir = tempDir("store-generation");
  try {
    const sessionsDir = path.join(dataDir, "sessions");
    const id = "ph_generation1";
    const journalPath = path.join(sessionsDir, `${id}.jsonl`);
    const store = new SessionStore(dataDir, {
      snapshotFsync: false,
      journalMaxRecords: 2,
      journalMaxBytes: 10_000_000,
    });
    let session = makeSession(id, { updatedAt: "2026-01-01T00:00:00.000Z" });
    store.save(session);
    session = {
      ...session,
      updatedAt: "2026-01-01T00:00:01.000Z",
      messages: [...session.messages, { role: "assistant", content: "second" }],
    };
    store.save(session);
    const staleJournal = fs.readFileSync(journalPath, "utf8");
    session = {
      ...session,
      updatedAt: "2026-01-01T00:00:02.000Z",
      messages: [...session.messages, { role: "assistant", content: "third" }],
    };
    store.save(session);
    assert.equal(fs.existsSync(journalPath), false);
    fs.writeFileSync(journalPath, staleJournal, "utf8");
    const loaded = new SessionStore(dataDir, { snapshotFsync: false }).load(id);
    assert.equal(loaded.messages.length, 3);
    assert.deepEqual(
      loaded.messages.map((message) => message.content.slice(0, 6)),
      ["hello ", "second", "third"],
    );
    assert.equal(fs.existsSync(journalPath), true);
    assert.equal(fs.readFileSync(journalPath, "utf8"), "");
  } finally {
    removeDir(dataDir);
  }
});

test("getSummary reads metadata without hydrating attachments and reports missing sessions", () => {
  const dataDir = tempDir("store-summary-only");
  try {
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const id = "ph_summary_only";
    const audio = { type: "audio", mimeType: "audio/wav", data: Buffer.from("audio-bytes").toString("base64") };
    store.save(makeSession(id, {
      subagentParentSessionId: "ph_parent_1",
      archived: true,
      messages: [{ role: "user", content: [audio] }],
      transcript: [{ id: "m1", role: "user", text: "", parts: [audio] }],
    }));
    const summaryFile = path.join(dataDir, "sessions", `${id}.summary.json`);
    if (fs.existsSync(summaryFile)) fs.unlinkSync(summaryFile);
    fs.rmSync(path.join(dataDir, "sessions", `${id}.attachments`), { recursive: true, force: true });
    const summary = new SessionStore(dataDir, { snapshotFsync: false }).getSummary(id);
    assert.equal(summary.subagentParentSessionId, "ph_parent_1");
    assert.equal(summary.archived, true);
    assert.throws(() => store.getSummary("ph_missing_1"), SessionNotFoundError);
    assert.throws(() => store.getSummary("../invalid"), SessionNotFoundError);
  } finally {
    removeDir(dataDir);
  }
});

test("metadata-only saves skip attachment staging and message replacement compacts attachments", () => {
  const dataDir = tempDir("store-meta-skip-attach");
  const originalReaddir = fsBuiltin.readdirSync;
  try {
    const store = new SessionStore(dataDir, { snapshotFsync: false, journalMaxRecords: 100 });
    const id = "ph_meta_skip";
    const attachmentDir = path.join(dataDir, "sessions", `${id}.attachments`);
    const journalPath = path.join(dataDir, "sessions", `${id}.jsonl`);
    const audio = { type: "audio", mimeType: "audio/wav", data: Buffer.from("media-payload").toString("base64") };
    const initial = makeSession(id, {
      title: "Original",
      messages: [{ role: "user", content: [audio] }],
      transcript: [{ id: "m1", role: "user", text: "hi" }],
    });
    store.save(initial);
    assert.equal(fs.readdirSync(attachmentDir).length, 1);

    let attachmentDirReads = 0;
    fsBuiltin.readdirSync = (target, ...args) => {
      if (path.resolve(String(target)) === path.resolve(attachmentDir)) attachmentDirReads += 1;
      return originalReaddir(target, ...args);
    };
    syncBuiltinESMExports();
    store.save({ ...initial, title: "Renamed" });
    fsBuiltin.readdirSync = originalReaddir;
    syncBuiltinESMExports();
    assert.equal(attachmentDirReads, 0, "title-only save should not scan attachment storage");

    // Replacing messages to drop the attachment should trigger early snapshot compaction and prune the blob.
    store.save({ ...initial, title: "Renamed", messages: [{ role: "user", content: "compacted" }] });
    assert.equal(fs.existsSync(journalPath), false);
    assert.equal(fs.readdirSync(attachmentDir).length, 0);
  } finally {
    fsBuiltin.readdirSync = originalReaddir;
    syncBuiltinESMExports();
    removeDir(dataDir);
  }
});

test("primitive fingerprint reuse detects in-place mutations and text-only appends skip attachment dir scans", () => {
  const dataDir = tempDir("store-fp-reuse");
  const originalReaddir = fsBuiltin.readdirSync;
  try {
    const store = new SessionStore(dataDir, { snapshotFsync: false, journalMaxRecords: 100 });
    const id = "ph_fp_reuse";
    const attachmentDir = path.join(dataDir, "sessions", `${id}.attachments`);
    const msg = { role: "user", content: "hello" };
    const deltaEntry = {
      id: "e1",
      role: "event",
      text: "",
      event: { type: "message_delta", messageId: "m1", text: "alpha" },
    };
    const session = makeSession(id, {
      messages: [msg],
      transcript: [{ id: "u1", role: "user", text: "hello" }, deltaEntry],
    });
    store.save(session);

    let attachmentDirReads = 0;
    fsBuiltin.readdirSync = (target, ...args) => {
      if (path.resolve(String(target)) === path.resolve(attachmentDir)) attachmentDirReads += 1;
      return originalReaddir(target, ...args);
    };
    syncBuiltinESMExports();
    session.messages.push({ role: "assistant", content: "world" });
    session.transcript.push({ id: "a1", role: "assistant", text: "world" });
    store.save(session);
    fsBuiltin.readdirSync = originalReaddir;
    syncBuiltinESMExports();
    assert.equal(attachmentDirReads, 0, "text-only append should not scan attachment storage");

    // In-place mutations to previously fingerprinted primitive entries must still be detected.
    msg.content = "hello-mutated";
    deltaEntry.event.text = "alpha-mutated";
    store.save(session);
    const reloaded = new SessionStore(dataDir, { snapshotFsync: false }).load(id);
    assert.equal(reloaded.messages[0].content, "hello-mutated");
    assert.equal(reloaded.transcript[1].event.text, "alpha-mutated");
  } finally {
    fsBuiltin.readdirSync = originalReaddir;
    syncBuiltinESMExports();
    removeDir(dataDir);
  }
});

test("ACP host coalesces adjacent delta chunks without mutating persisted transcript entries", async () => {
  const dataDir = tempDir("store-coalesce");
  try {
    const store = new SessionStore(dataDir, { snapshotFsync: false, journalMaxRecords: 100 });
    const id = "ph_coalesce";
    const session = makeSession(id, {
      messages: [{ role: "user", content: "hi" }],
      transcript: [{ id: "u1", role: "user", text: "hi" }],
    });
    store.save(session);

    const sent = [];
    const client = {
      notify: async (_method, params) => {
        sent.push(params);
      },
      request: async () => ({}),
    };
    const host = makeAcpHost(
      client,
      id,
      { dataDir, debug: false },
      {
        supportsCompaction: true,
        supportsElicitationForm: false,
        supportsElicitationUrl: false,
        supportsSubagents: true,
        supportsCursors: false,
        supportsPrivateRewind: false,
        supportsMcpAttribution: false,
        supportsTokenUsage: false,
      },
      session,
    );

    await host.emit({ type: "thought_delta", messageId: "t1", text: "Think " });
    await host.emit({ type: "thought_delta", messageId: "t1", text: "hard." });
    await host.emit({ type: "message_delta", messageId: "m1", text: "Hel" });
    await host.emit({ type: "message_delta", messageId: "m1", text: "lo " });
    await host.emit({ type: "message_delta", messageId: "m1", text: "world" });
    await host.emit({ type: "tool_call", toolCallId: "c1", name: "read_file", title: "Read", kind: "read", rawInput: {} });
    await host.emit({ type: "message_delta", messageId: "m1", text: " after tool" });
    await host.emit({ type: "subagent_event", sessionId: "sub1", event: { type: "message_delta", messageId: "sm1", text: "part1" } });
    await host.emit({ type: "subagent_event", sessionId: "sub1", event: { type: "message_delta", messageId: "sm1", text: "part2" } });

    // Live notifications were still streamed one by one.
    assert.equal(sent.length, 9);
    // Transcript coalesced adjacent deltas while preserving order across tool_call.
    assert.equal(session.transcript.length, 6);
    assert.equal(session.transcript[1].event.type, "thought_delta");
    assert.equal(session.transcript[1].event.text, "Think hard.");
    assert.equal(session.transcript[2].event.type, "message_delta");
    assert.equal(session.transcript[2].event.text, "Hello world");
    assert.equal(session.transcript[3].event.type, "tool_call");
    assert.equal(session.transcript[4].event.type, "message_delta");
    assert.equal(session.transcript[4].event.text, " after tool");
    assert.equal(session.transcript[5].event.type, "subagent_event");
    assert.equal(session.transcript[5].event.event.text, "part1part2");

    // Persist once, then emit another chunk with the same subagent messageId:
    // it must append a new entry rather than rewriting the already-persisted entry.
    store.save(session);
    await host.emit({ type: "subagent_event", sessionId: "sub1", event: { type: "message_delta", messageId: "sm1", text: "part3" } });
    assert.equal(session.transcript.length, 7);
    store.save(session);

    const journalLines = fs
      .readFileSync(path.join(dataDir, "sessions", `${id}.jsonl`), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const lastRecord = journalLines.at(-1);
    assert.ok(Array.isArray(lastRecord.arrays?.transcript?.append));
    assert.equal(lastRecord.arrays?.transcript?.replace, undefined);
    assert.equal(lastRecord.arrays.transcript.append.length, 1);
    assert.equal(lastRecord.arrays.transcript.append[0].event.event.text, "part3");

    // A no-op save on a cloned session must also mark the last transcript entry as persisted
    // so subsequent matching deltas append rather than rewriting the transcript.
    const cloned = structuredClone(session);
    store.save(cloned);
    const clonedHost = makeAcpHost(
      client,
      id,
      { dataDir, debug: false },
      {
        supportsCompaction: true,
        supportsElicitationForm: false,
        supportsElicitationUrl: false,
        supportsSubagents: true,
        supportsCursors: false,
        supportsPrivateRewind: false,
        supportsMcpAttribution: false,
        supportsTokenUsage: false,
      },
      cloned,
    );
    await clonedHost.emit({ type: "subagent_event", sessionId: "sub1", event: { type: "message_delta", messageId: "sm1", text: "part4" } });
    assert.equal(cloned.transcript.length, 8);
    store.save(cloned);
    const afterCloneLines = fs
      .readFileSync(path.join(dataDir, "sessions", `${id}.jsonl`), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const afterCloneRecord = afterCloneLines.at(-1);
    assert.ok(Array.isArray(afterCloneRecord.arrays?.transcript?.append));
    assert.equal(afterCloneRecord.arrays?.transcript?.replace, undefined);
    assert.equal(afterCloneRecord.arrays.transcript.append[0].event.event.text, "part4");

    // Releasing snapshots drops retained text without losing conflict/diff tracking.
    store.releaseSessionSnapshots(id);
    cloned.messages.push({ role: "assistant", content: "after-release" });
    store.save(cloned);
    const reloaded = new SessionStore(dataDir, { snapshotFsync: false }).load(id);
    assert.equal(reloaded.messages.at(-1).content, "after-release");
  } finally {
    removeDir(dataDir);
  }
});

test("session store skips redundant summary writes on load and unchanged saves", () => {
  const dataDir = tempDir("store-summary-skip");
  const originalWrite = fsBuiltin.writeFileSync;
  try {
    const id = "ph_summary_skip";
    const summaryPrefix = path.join(dataDir, "sessions", `${id}.json.meta`);
    const store = new SessionStore(dataDir);
    const session = makeSession(id);
    store.save(session);

    let summaryWrites = 0;
    fsBuiltin.writeFileSync = (target, ...args) => {
      if (typeof target === "string" && target.startsWith(summaryPrefix)) {
        summaryWrites += 1;
      }
      return originalWrite(target, ...args);
    };
    syncBuiltinESMExports();

    // Unchanged save should not rewrite the already-fresh summary file.
    store.save(session);
    assert.equal(summaryWrites, 0);

    // Loading a session whose summary already matches should not rewrite it either.
    const reader = new SessionStore(dataDir);
    reader.load(id);
    assert.equal(summaryWrites, 0);
  } finally {
    fsBuiltin.writeFileSync = originalWrite;
    syncBuiltinESMExports();
    removeDir(dataDir);
  }
});

test("first bakery lock does not block synchronously on process identity lookup", async () => {
  const { execFileSync } = await import("node:child_process");
  const dataDir = tempDir("lock-nonblocking");
  try {
    const lockPath = path.join(dataDir, "first.lock");
    const moduleUrl = new URL("../dist/fileLock.js", import.meta.url).href;
    const script = `
      import { acquireBakeryLockSync, warmCurrentProcessIdentity } from ${JSON.stringify(moduleUrl)};
      const started = performance.now();
      const release = acquireBakeryLockSync(${JSON.stringify(lockPath)}, { lockTimeoutMs: 2000, lockStaleMs: 5000 });
      const lockMs = performance.now() - started;
      release();
      const identity = await warmCurrentProcessIdentity();
      console.log(JSON.stringify({ lockMs, hasIdentity: typeof identity === "string" }));
    `;
    const output = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      timeout: 10_000,
    }).trim();
    const parsed = JSON.parse(output);
    assert.ok(parsed.lockMs < 150, `expected first lock to avoid blocking PowerShell startup, took ${Math.round(parsed.lockMs)}ms`);
    if (process.platform === "win32" || process.platform === "linux") {
      assert.equal(parsed.hasIdentity, true);
    }
  } finally {
    removeDir(dataDir);
  }
});

test("saveAsync, saveCursorAsync, deleteCursorAsync, and listAsync work without blocking the event loop", async () => {
  const dataDir = tempDir("async-store");
  try {
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const sessionA = makeSession("async-a", { updatedAt: "2026-01-01T00:00:01.000Z", title: "Alpha" });
    const sessionB = makeSession("async-b", { updatedAt: "2026-01-01T00:00:02.000Z", title: "Beta" });

    // Concurrent saveAsync calls on the same session must serialize cleanly without SessionConflictError.
    await store.saveAsync(sessionA);
    const updated1 = {
      ...sessionA,
      updatedAt: "2026-01-01T00:00:03.000Z",
      messages: [...sessionA.messages, { role: "user", content: "msg-1" }],
    };
    const updated2 = {
      ...updated1,
      updatedAt: "2026-01-01T00:00:04.000Z",
      messages: [...updated1.messages, { role: "assistant", content: "msg-2" }],
    };
    await Promise.all([store.saveAsync(updated1), store.saveAsync(updated2)]);
    const reloaded = store.load("async-a");
    assert.equal(reloaded.messages.length, 3);
    assert.equal(reloaded.messages[2].content, "msg-2");

    // While a lock is held externally, saveAsync yields to the event loop instead of blocking it.
    await store.saveAsync(sessionB);
    const lockPath = path.join(dataDir, "sessions", "async-b.json.lock");
    const release = acquireBakeryLockSync(lockPath, { lockTimeoutMs: 2_000, lockStaleMs: 5_000 });
    let timerTicks = 0;
    const ticker = setInterval(() => { timerTicks += 1; }, 10);
    setTimeout(() => { release(); }, 60);
    try {
      await store.saveAsync({
        ...sessionB,
        updatedAt: "2026-01-01T00:00:05.000Z",
        title: "Beta updated",
      });
    } finally {
      clearInterval(ticker);
    }
    assert.ok(timerTicks >= 1, `expected event loop timer to fire while saveAsync waited for lock, got ${timerTicks} ticks`);
    assert.equal(store.load("async-b").title, "Beta updated");

    // saveCursorAsync and deleteCursorAsync round-trip cleanly and reject invalid checkpoints.
    await store.saveCursorAsync("async-a", "cur_1", {
      messages: reloaded.messages,
      transcript: reloaded.transcript,
      archivedMessages: [],
      title: "Alpha",
    });
    const loadedCursor = store.loadCursor("async-a", "cur_1");
    assert.equal(loadedCursor.messages.length, 3);
    await assert.rejects(
      () => store.saveCursorAsync("async-a", "cur_bad", "not-an-object"),
      /Cursor checkpoint must be an object/,
    );
    await store.deleteCursorAsync("async-a", "cur_1");
    assert.throws(() => store.loadCursor("async-a", "cur_1"));

    // listAsync reports corrupt session files as damaged, rebuilds missing summaries, and matches sync list() order.
    fs.writeFileSync(path.join(dataDir, "sessions", "corrupt.json"), "{bad json", "utf8");
    fs.unlinkSync(path.join(dataDir, "sessions", "async-b.json.meta"));
    const asyncList = await store.listAsync();
    const syncList = store.list();
    assert.deepEqual(asyncList, syncList);
    assert.deepEqual(asyncList.map((entry) => entry.id), ["async-b", "async-a", "corrupt"]);
    assert.equal(asyncList[2].corrupt, true);
    assert.match(asyncList[2].title, /Damaged session: corrupt/);
    assert.ok(typeof asyncList[2].error === "string" && asyncList[2].error.length > 0);
  } finally {
    removeDir(dataDir);
  }
});

test("deleteAsync prevents queued saveAsync from recreating a deleted session and mutations during saveAsync are not lost", async () => {
  const dataDir = tempDir("async-races");
  try {
    const store = new SessionStore(dataDir, { snapshotFsync: false });

    // 1. A pending saveAsync must not recreate a session deleted concurrently via deleteAsync,
    // and requireExisting: true prevents a separate post-delete save from recreating it either.
    const doomed = makeSession("doomed-1", { title: "Initial" });
    await store.saveAsync(doomed);
    const lockPath = path.join(dataDir, "sessions", "doomed-1.json.lock");
    const release = acquireBakeryLockSync(lockPath, { lockTimeoutMs: 2_000, lockStaleMs: 5_000 });
    const pendingSave = store.saveAsync({ ...doomed, title: "Stale update", updatedAt: "2026-01-01T00:00:10.000Z" });
    const pendingDelete = store.deleteAsync("doomed-1");
    // While an async operation is waiting to acquire the lock, a same-process sync save fails fast
    // instead of blocking the event loop until timeout.
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.throws(
      () => store.save({ ...doomed, title: "Sync collide" }),
      /Cannot acquire synchronous lock/,
    );
    setTimeout(() => { release(); }, 30);
    await Promise.all([pendingSave, pendingDelete]);
    assert.equal(store.exists("doomed-1"), false);
    assert.deepEqual((await store.listAsync()).map((entry) => entry.id), []);
    await assert.rejects(
      () => store.saveAsync({ ...doomed, title: "Late rename" }, { requireExisting: true }),
      /Unknown session/,
    );
    assert.equal(store.exists("doomed-1"), false);

    // 2. Mutating a live session object while saveAsync is in flight must not cause the cache
    // to treat the unpersisted mutation as already saved.
    const live = makeSession("mutating-1", { title: "Title A", updatedAt: "2026-01-01T00:00:01.000Z" });
    await store.saveAsync(live);
    live.title = "Title B";
    live.updatedAt = "2026-01-01T00:00:02.000Z";
    const saveB = store.saveAsync(live);
    // Mutate the live object immediately before saveB finishes awaiting I/O.
    live.title = "Title C";
    live.updatedAt = "2026-01-01T00:00:03.000Z";
    await saveB;
    assert.equal((await store.loadAsync("mutating-1")).title, "Title B");
    // A subsequent saveAsync must still see Title C as changed and persist it.
    await store.saveAsync(live);
    assert.equal((await store.loadAsync("mutating-1")).title, "Title C");

    // 3. Async attachments round-trip via assertAttachmentCapacityAsync, saveAsync, and loadAsync.
    const mediaSession = makeSession("media-async-1", {
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "see image" },
            { type: "image", data: Buffer.from("fake-png-bytes").toString("base64"), mimeType: "image/png" },
          ],
        },
      ],
    });
    await store.assertAttachmentCapacityAsync("media-async-1", {
      messages: [],
      archivedMessages: [],
      transcript: [],
    }, mediaSession.messages[0].content);
    await store.saveAsync(mediaSession);
    const loadedMedia = await store.loadAsync("media-async-1");
    assert.equal(loadedMedia.messages[0].content[1].data, Buffer.from("fake-png-bytes").toString("base64"));

    // 4. Concurrent updateAsync metadata changes serialize atomically and preserve both updates.
    const metaSession = makeSession("meta-atomic-1", { title: "Before", archived: false });
    await store.saveAsync(metaSession);
    await Promise.all([
      store.updateAsync("meta-atomic-1", (stored) => {
        stored.title = "Renamed";
        return true;
      }),
      store.updateAsync("meta-atomic-1", (stored) => {
        stored.archived = true;
        return true;
      }),
    ]);
    const finalMeta = await store.loadAsync("meta-atomic-1");
    assert.equal(finalMeta.title, "Renamed");
    assert.equal(finalMeta.archived, true);
  } finally {
    removeDir(dataDir);
  }
});

test("PH-11: snapshots flush by default, journal writes retry transient EBUSY locks, and zeroed snapshots appear as damaged", async () => {
  const dataDir = tempDir("ph11-durability");
  try {
    // 1. Default SessionStore enables snapshotFsync (flushes via open + sync).
    const defaultStore = new SessionStore(dataDir);
    let syncCalled = false;
    const origOpen = fs.promises.open;
    fs.promises.open = async (...openArgs) => {
      const handle = await origOpen.apply(fs.promises, openArgs);
      if (String(openArgs[0]).endsWith(".tmp")) {
        const origSync = handle.sync.bind(handle);
        handle.sync = async () => {
          syncCalled = true;
          return origSync();
        };
      }
      return handle;
    };
    try {
      const initial = makeSession("durable-1", { title: "Step 1" });
      await defaultStore.saveAsync(initial);
    } finally {
      fs.promises.open = origOpen;
    }
    assert.equal(syncCalled, true, "default SessionStore must fsync snapshots");

    // 2. Transient EBUSY on journal appendFile is retried and saveAsync completes cleanly.
    let ebusyInjected = false;
    const origAppendFile = fs.promises.appendFile;
    fs.promises.appendFile = async (...appendArgs) => {
      if (!ebusyInjected && String(appendArgs[0]).endsWith(".jsonl")) {
        ebusyInjected = true;
        const err = new Error("EBUSY: resource busy or locked");
        err.code = "EBUSY";
        throw err;
      }
      return origAppendFile.apply(fs.promises, appendArgs);
    };
    try {
      const current = await defaultStore.loadAsync("durable-1");
      current.title = "Step 2";
      current.updatedAt = "2026-01-01T00:00:10.000Z";
      current.messages.push({ role: "user", content: "hello after transient lock" });
      await defaultStore.saveAsync(current);
    } finally {
      fs.promises.appendFile = origAppendFile;
    }
    assert.equal(ebusyInjected, true);
    const reloaded = await defaultStore.loadAsync("durable-1");
    assert.equal(reloaded.title, "Step 2");
    assert.equal(reloaded.messages.at(-1).content, "hello after transient lock");

    // 3. Replacing a snapshot with zeros (even preserving exact size and mtime) causes list() and listAsync()
    // to report the thread as damaged while preserving cached archive/cwd metadata.
    const archivedSession = makeSession("zeroed-1", { title: "Archived thread", archived: true });
    await defaultStore.saveAsync(archivedSession);
    const damagedPath = path.join(dataDir, "sessions", "zeroed-1.json");
    const origStat = fs.statSync(damagedPath);
    fs.writeFileSync(damagedPath, Buffer.alloc(origStat.size, 0));
    fs.utimesSync(damagedPath, origStat.atime, origStat.mtime);
    const listedAsync = await defaultStore.listAsync();
    const listedSync = defaultStore.list();
    assert.deepEqual(listedAsync, listedSync);
    const damaged = listedAsync.find((entry) => entry.id === "zeroed-1");
    assert.ok(damaged, "zeroed snapshot must appear in list instead of being silently omitted");
    assert.equal(damaged.corrupt, true);
    assert.equal(damaged.archived, true);
    assert.equal(damaged.cwd, archivedSession.cwd);
    assert.match(damaged.title, /Damaged session: zeroed-1/);
    assert.ok(typeof damaged.error === "string" && damaged.error.length > 0);
  } finally {
    removeDir(dataDir);
  }
});

test("saving does not serialize earlier tool output again", async () => {
  const dataDir = tempDir("store-tool-output");
  try {
    const store = new SessionStore(dataDir, { snapshotFsync: false, journalMaxRecords: 100 });
    let serialized = 0;
    const rawOutput = { toJSON: () => { serialized += 1; return { output: "tool output" }; } };
    let subagentSerialized = 0;
    const subagentRawOutput = { toJSON: () => { subagentSerialized += 1; return { output: "subagent output" }; } };
    const session = makeSession("ph_tool_output", {
      messages: [{ role: "user", content: "hello" }],
      transcript: [
        { id: "t1", role: "event", text: "", event: { type: "tool_call_update", toolCallId: "c1", status: "completed", rawOutput } },
        {
          id: "t2",
          role: "event",
          text: "",
          event: {
            type: "subagent_event",
            sessionId: "s1",
            event: { type: "tool_call_update", toolCallId: "c2", status: "completed", rawOutput: subagentRawOutput },
          },
        },
      ],
    });
    await store.saveAsync(session);
    const snapshotText = fs.readFileSync(path.join(dataDir, "sessions", "ph_tool_output.json"), "utf8");
    assert.equal(snapshotText.includes("\n"), false, "snapshot should be written as compact single-line JSON");
    const afterFirstSave = serialized;
    const afterFirstSubagentSave = subagentSerialized;
    for (let turn = 0; turn < 3; turn++) {
      session.transcript.push({ id: `a${turn}`, role: "assistant", text: `answer ${turn}` });
      await store.saveAsync(session);
    }
    assert.equal(serialized, afterFirstSave);
    assert.equal(subagentSerialized, afterFirstSubagentSave);
    // Entries are replaced, never edited, and a replacement must still be saved.
    session.transcript[0] = { ...session.transcript[0], event: { ...session.transcript[0].event, rawOutput: { output: "replaced" } } };
    await store.saveAsync(session);
    const reloaded = new SessionStore(dataDir, { snapshotFsync: false }).load(session.id);
    assert.deepEqual(reloaded.transcript[0].event.rawOutput, { output: "replaced" });
    assert.equal(reloaded.transcript.length, 5);
  } finally {
    removeDir(dataDir);
  }
});
