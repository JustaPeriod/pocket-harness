import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { SessionConflictError, SessionNotFoundError, SessionStore } from "../dist/sessionStore.js";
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
