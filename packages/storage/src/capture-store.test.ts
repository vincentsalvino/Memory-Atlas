import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { projectScope, UNREVIEWED_TAG, type MemoryRecord } from "@brain/contracts";
import { FakeEmbeddingProvider } from "@brain/test-fixtures";
import { SqliteCaptureStore } from "./capture-store.js";
import { openDatabase } from "./db.js";
import { SqliteEventStore } from "./event-store.js";
import { SqliteMemoryRepository } from "./memory-repository.js";
import { SqliteRetrievalStore } from "./retrieval-store.js";

const scope = projectScope("app");

async function setup() {
  const db = openDatabase(":memory:");
  const embeddings = new FakeEmbeddingProvider();
  const repo = new SqliteMemoryRepository(db.raw, embeddings);
  const events = new SqliteEventStore(db.raw);
  const store = new SqliteCaptureStore(db.raw, embeddings, db.vectorSearchAvailable);
  const outcome = await events.recordOutcome({ taskId: "t1", sessionId: null, contextId: null, outcome: "success", signal: null, notes: null });
  const add = (content: string, tags: string[] = []) => repo.create({ type: "rule", content, scope, domain: "db", tags, confidence: 0.3 });
  const propose = (target: MemoryRecord, content: string | null) =>
    store.propose({ action: content === null ? "forget" : "update", target, content, anchors: null, reason: "why", taskId: "t1", outcomeId: outcome.id, harnessId: "codex" });
  return { db, embeddings, repo, events, store, add, propose };
}

test("a pending proposal leaves the memory unchanged, and repeating it returns the same proposal", async () => {
  const { db, repo, store, add, propose } = await setup();
  const memory = await add("Use SQLite");
  const first = await propose(memory, "Use Postgres");
  assert.equal((await propose(memory, "Use Postgres")).id, first.id);
  assert.notEqual((await propose(memory, null)).id, first.id);
  assert.deepEqual(await repo.get(memory.id, scope), memory);
  const list = await store.listForReview();
  assert.equal(list.proposals.length, 2);
  assert.equal(list.proposals[0]?.currentContent, "Use SQLite");
  assert.equal(list.proposals[0]?.stale, false);
  db.close();
});

test("accepting an update supersedes the old version, audits both and makes the new one searchable", async () => {
  const { db, embeddings, repo, events, store, add, propose } = await setup();
  const memory = await add("Use SQLite", ["storage", UNREVIEWED_TAG]);
  const proposal = await propose(memory, "Use Postgres");
  const [decision] = await store.decide({ accept: [proposal.id], reject: [] });
  assert.equal(decision?.status, "accepted");

  const replacement = await repo.get(decision!.memoryId!, scope);
  assert.equal(replacement?.content, "Use Postgres");
  assert.equal(replacement?.supersedes, memory.id);
  assert.deepEqual([replacement?.type, replacement?.domain, replacement?.scope, replacement?.tags], ["rule", "db", scope, ["storage"]]);
  assert.equal(replacement?.confidence, 0.7);
  assert.equal((await repo.get(memory.id, scope))?.status, "archived");
  assert.equal((await events.getMutationsForMemory(memory.id)).at(-1)?.mutationType, "archive");
  assert.equal((await events.getMutationsForMemory(replacement!.id)).at(-1)?.mutationType, "create");

  const retrieval = new SqliteRetrievalStore(db.raw, embeddings, db.vectorSearchAvailable);
  assert.deepEqual((await retrieval.semanticSearch({ text: "Use Postgres", scope })).map((c) => c.memoryId), [replacement!.id]);
  assert.equal((await store.decide({ accept: [proposal.id], reject: [] }))[0]?.status, "not_found");
  db.close();
});

test("forget archives on accept, and rejecting any proposal changes no memory", async () => {
  const { db, repo, store, add, propose } = await setup();
  const kept = await add("Keep me");
  const dropped = await add("Drop me");
  const rejected = await propose(kept, null);
  const accepted = await propose(dropped, null);
  const decisions = await store.decide({ accept: [accepted.id], reject: [rejected.id] });
  assert.deepEqual(decisions.map((d) => d.status), ["accepted", "rejected"]);
  assert.deepEqual(await repo.get(kept.id, scope), kept);
  assert.equal((await repo.get(dropped.id, scope))?.status, "archived");
  assert.equal((await store.listForReview()).proposals.length, 0);
  db.close();
});

test("a proposal against a memory edited since is stale and changes nothing", async () => {
  const { db, repo, store, add, propose } = await setup();
  const memory = await add("Use SQLite");
  const proposal = await propose(memory, "Use Postgres");
  await new Promise((resolve) => setTimeout(resolve, 5));
  const edited = await repo.update({ id: memory.id, content: "Use SQLite with WAL" }, scope);
  assert.equal((await store.listForReview()).proposals[0]?.stale, true);
  assert.equal((await store.decide({ accept: [proposal.id], reject: [] }))[0]?.status, "stale");
  assert.deepEqual(await repo.get(memory.id, scope), edited);
  assert.equal((await store.decide({ accept: [], reject: [proposal.id] }))[0]?.status, "rejected");
  db.close();
});

test("unreviewed memories can be accepted or rejected; reviewed ones cannot be decided", async () => {
  const { db, repo, store, add } = await setup();
  const good = await add("Good", [UNREVIEWED_TAG]);
  const bad = await add("Bad", [UNREVIEWED_TAG]);
  const normal = await add("Normal");
  assert.deepEqual((await store.listForReview()).unreviewed.map((m) => m.content).sort(), ["Bad", "Good"]);
  const decisions = await store.decide({ accept: [good.id], reject: [bad.id, normal.id] });
  assert.deepEqual(decisions.map((d) => d.status), ["accepted", "rejected", "not_found"]);
  const accepted = await repo.get(good.id, scope);
  assert.deepEqual([accepted?.tags, accepted?.confidence, accepted?.status], [[], 0.7, "active"]);
  assert.equal((await repo.get(bad.id, scope))?.status, "archived");
  assert.equal((await repo.get(normal.id, scope))?.status, "active");
  await assert.rejects(store.decide({ accept: [good.id], reject: [good.id] }), /only once/);
  db.close();
});

test("a failure during a decision rolls back every change and leaves the proposal pending", async () => {
  const { db, repo, store, add, propose } = await setup();
  const memory = await add("Use SQLite");
  const proposal = await propose(memory, "Use Postgres");
  db.raw.exec(`CREATE TRIGGER fail_create BEFORE INSERT ON memories BEGIN SELECT RAISE(ABORT, 'disk failure'); END`);
  assert.equal((await store.decide({ accept: [proposal.id], reject: [] }))[0]?.status, "failed");
  assert.deepEqual(await repo.get(memory.id, scope), memory);
  assert.equal((await store.listForReview()).proposals.length, 1);
  db.close();
});

test("duplicate lookups stay in the exact scope and tolerate missing vectors", async () => {
  const { db, embeddings, repo, store, add } = await setup();
  const mine = await add("Use SQLite");
  await repo.create({ type: "rule", content: "Use SQLite", scope: projectScope("other") });
  await repo.create({ type: "rule", content: "Use SQLite", scope: { kind: "global", id: null } });
  assert.equal((await store.findExact("Use SQLite", scope))?.id, mine.id);
  assert.deepEqual((await store.findSimilar("Use SQLite", scope, 0.99)).map((hit) => hit.record.id), [mine.id]);
  assert.deepEqual(await new SqliteCaptureStore(db.raw, embeddings, false).findSimilar("Use SQLite", scope, 0), []);
  db.close();
});

test("an accepted update takes the proposed anchors, or inherits the current ones", async () => {
  const { db, events, store, add, propose } = await setup();
  const anchor = (quote: string) => ({ repository: "/repo", path: "db.ts", quote });
  const memory = await add("Use SQLite");
  await store.setAnchors(memory.id, [anchor("first quote")]);
  assert.equal((await events.getMutationsForMemory(memory.id)).at(-1)?.summary, "code anchors confirmed");

  const [inherited] = await store.decide({ accept: [(await propose(memory, "Use SQLite with WAL")).id], reject: [] });
  const current = inherited!.memoryId!;
  assert.deepEqual([...(await store.getAnchors())], [[current, [anchor("first quote")]]]);

  const outcome = db.raw.prepare("SELECT id FROM outcome_events").get() as { id: string };
  const target = { ...memory, ...(db.raw.prepare("SELECT id, updated_at AS updatedAt FROM memories WHERE id = ?").get(current) as object) };
  const proposal = await store.propose({
    action: "update", target, content: "Use Postgres", anchors: [anchor("second quote")], reason: "why", taskId: "t1", outcomeId: outcome.id, harnessId: null,
  });
  const [replaced] = await store.decide({ accept: [proposal.id], reject: [] });
  assert.deepEqual([...(await store.getAnchors([replaced!.memoryId!])).values()], [[anchor("second quote")]]);
  await assert.rejects(store.setAnchors("missing", [anchor("quote")]), /not found/);
  db.close();
});

test("migration 0009 preserves a populated version 8 database", () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-capture-migration-"));
  try {
    const path = join(dir, "brain.db");
    const migrations = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
    const old = new Database(path);
    old.exec("CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
    for (const file of readdirSync(migrations).filter((name) => name.endsWith(".sql") && name < "0009").sort()) {
      old.exec(readFileSync(join(migrations, file), "utf8"));
      old.prepare("INSERT INTO schema_migrations VALUES (?, 'then')").run(file);
    }
    old.exec(`INSERT INTO outcome_events (id, timestamp, task_id, outcome, notes) VALUES ('o1', 'then', 't1', 'success', 'kept')`);
    old.close();

    const db = openDatabase(path);
    assert.deepEqual(db.raw.prepare("SELECT id, notes, capture FROM outcome_events").all(), [{ id: "o1", notes: "kept", capture: null }]);
    db.close();
    assert.ok(readdirSync(dir, { recursive: true }).some((name) => String(name).includes("upgrade")), "upgrade backup expected");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
