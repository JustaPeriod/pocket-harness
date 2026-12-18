import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { SessionConflictError, SessionNotFoundError, SessionStore } from "../dist/sessionStore.js";

function tempDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `pocket-harness-${name}-`));
}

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

test("session store uses write locks, clears stale locks, and detects conflicting writers", () => {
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

    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, createdAt: Date.now() }), "utf8");
    assert.throws(
      () => store.save({ ...base, updatedAt: "2026-01-01T00:00:01.000Z" }),
      /Timed out waiting for session lock/,
    );
    assert.equal(fs.existsSync(lockPath), true);
    fs.unlinkSync(lockPath);

    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: 999_999_999, createdAt: Date.now() - 5_000 }),
      "utf8",
    );
    store.save({ ...base, updatedAt: "2026-01-01T00:00:02.000Z" });
    assert.equal(fs.existsSync(lockPath), false);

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
