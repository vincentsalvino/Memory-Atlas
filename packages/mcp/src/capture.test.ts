import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { globalScope, privateProjectScope, projectScope, type CaptureResult, type ContextItem } from "@brain/contracts";
import { FakeEmbeddingProvider } from "@brain/test-fixtures";
import { openDatabase, SqliteCaptureStore, SqliteEventStore, SqliteMemoryRepository, SqliteRetrievalStore } from "@brain/storage";
import { FileAnchorChecker } from "@brain/codebase";
import { CaptureService, DriftService, MemoryService } from "@brain/memory";
import { DEFAULT_NEAR_DUPLICATE_POLICY, isNearDuplicate, RetrievalService } from "@brain/retrieval";
import { EventService } from "@brain/learning";
import { Gateway } from "@brain/gateway";
import { registerBrainTools } from "./server.js";

const scope = projectScope("app") as { kind: "project"; id: string };
const RULE = "Route handlers must call the repository layer and never query the database directly.";

async function setup(options: { vectors?: boolean } = {}) {
  const db = openDatabase(":memory:");
  const embeddings = new FakeEmbeddingProvider();
  const repo = new SqliteMemoryRepository(db.raw, embeddings, "codex");
  const store = new SqliteCaptureStore(db.raw, embeddings, options.vectors ?? true);
  const gateway = new Gateway(
    new MemoryService(repo),
    new RetrievalService(new SqliteRetrievalStore(db.raw, embeddings, options.vectors ?? true)),
    new EventService(new SqliteEventStore(db.raw, "codex")),
    { vectorSearchAvailable: options.vectors ?? true },
    undefined, undefined, undefined, undefined,
    "codex",
    undefined,
    new CaptureService(repo, store, { minSimilarity: DEFAULT_NEAR_DUPLICATE_POLICY.candidateFloor, isDuplicate: isNearDuplicate }, new FileAnchorChecker()),
    new DriftService(store, new FileAnchorChecker()),
  );
  const server = new McpServer({ name: "ai-brain", version: "0.1.0" });
  registerBrainTools(server, gateway);
  const client = new Client({ name: "agent", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const call = async (name: string, args: Record<string, unknown>) => {
    const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
    const text = (result.content[0] as { text: string }).text;
    return { isError: result.isError === true, text, json: () => JSON.parse(text) };
  };
  const context = async (contextScope: unknown = scope, repoRoot?: string) =>
    (await call("brain_context", { task: "route handlers repository database", scope: contextScope, maxTokens: 1000, taskId: "t", ...(repoRoot ? { repoRoot } : {}) })).json() as {
      contextId: string;
      items: ContextItem[];
    };
  const outcome = (capture?: unknown, contextId?: string) =>
    call("brain_record_outcome", { taskId: "t", outcome: "success", ...(contextId ? { contextId } : {}), ...(capture ? { capture } : {}) });
  const propose = async (...proposals: unknown[]) => (await outcome({ scope, proposals })).json().capture as CaptureResult[];
  const count = (table: string) => (db.raw.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
  return { db, repo, store, call, context, outcome, propose, count, close: async () => { await client.close(); await server.close(); db.close(); } };
}

test("a malformed or missing capture is refused before anything is written", async () => {
  const t = await setup();
  const valid = { action: "new", type: "rule", content: RULE, reason: "why" };
  for (const capture of [
    undefined,
    {},
    { nothingDurable: "none", scope, proposals: [valid] },
    { proposals: [valid] },
    { scope: globalScope(), proposals: [valid] },
    { scope: { kind: "session", id: "s" }, proposals: [valid] },
    { scope, proposals: [] },
    { scope, proposals: [valid, valid, valid, valid] },
    { scope, proposals: [{ ...valid, reason: undefined }] },
    { scope, proposals: [{ action: "new", content: RULE, reason: "why" }] },
    { scope, proposals: [{ action: "forget", reason: "why" }] },
    { scope, proposals: [{ ...valid, anchors: [{ path: "a.ts", quote: "a long enough quote" }] }] },
    { scope, repoRoot: "/repo", proposals: [{ ...valid, anchors: [{ path: "a.ts", quote: "short" }] }] },
    { scope, proposals: [{ action: "confirm", memoryId: "4ff4cd24-4019-4b89-86fc-2d78ff234c3a", reason: "why" }] },
  ]) {
    assert.equal((await t.outcome(capture)).isError, true, JSON.stringify(capture));
  }
  assert.equal(t.count("outcome_events"), 0);
  assert.equal(t.count("memories"), 0);
  await t.close();
});

test("nothing durable records its reason and changes no memory", async () => {
  const t = await setup();
  assert.deepEqual((await t.outcome({ nothingDurable: "Renamed labels only" })).json().capture, []);
  const row = t.db.raw.prepare("SELECT capture FROM outcome_events").get() as { capture: string };
  assert.deepEqual(JSON.parse(row.capture), { submitted: { nothingDurable: "Renamed labels only" }, results: [] });
  assert.equal(t.count("memories"), 0);
  await t.close();
});

test("a new memory is live but marked unreviewed until accepted; retries do not copy it", async () => {
  const t = await setup();
  const proposal = { action: "new", type: "rule", content: RULE, reason: "Prevents bypassing the repository" };
  const [saved] = await t.propose(proposal);
  assert.equal(saved?.status, "saved");
  assert.deepEqual(await t.propose(proposal), [{ status: "already_saved", memoryId: saved!.memoryId }]);

  const [item] = (await t.context()).items;
  assert.equal(item?.memoryId, saved!.memoryId);
  assert.equal(item?.unreviewed, true);
  assert.equal(item?.confidence, 0.3);
  assert.deepEqual(item?.source, { origin: "agent", agentId: "codex", taskId: "t" });

  await t.store.decide({ accept: [saved!.memoryId!], reject: [] });
  assert.ok(!("unreviewed" in (await t.context()).items[0]!));
  await t.close();
});

test("a near-duplicate becomes a pending update instead of a second memory", async () => {
  const t = await setup();
  const existing = await t.repo.create({ type: "rule", content: RULE, scope });
  const [result] = await t.propose({ action: "new", type: "rule", content: `${RULE} This includes reads.`, reason: "Clarifies" });
  assert.equal(result?.status, "pending");
  assert.equal(result?.memoryId, existing.id);
  assert.equal(t.count("memories"), 1);
  assert.equal((await t.context()).items[0]?.content, RULE);
  await t.close();
});

test("updates and forgets only wait for review, and refuse targets outside the project", async () => {
  const t = await setup();
  const mine = await t.repo.create({ type: "rule", content: RULE, scope });
  const archived = await t.repo.create({ type: "rule", content: "old", scope });
  await t.repo.archive(archived.id, scope);
  const others = [
    archived,
    await t.repo.create({ type: "rule", content: "global rule", scope: globalScope() }),
    await t.repo.create({ type: "rule", content: "other rule", scope: projectScope("other") }),
    await t.repo.create({ type: "rule", content: "mirror", scope, source: { origin: "import", sourceRef: "native-mirror:claude-code:x.md" } }),
  ];
  const results = await t.propose(
    { action: "update", memoryId: mine.id, content: "Changed", reason: "r" },
    { action: "forget", memoryId: mine.id, reason: "r" },
  );
  assert.deepEqual(results.map((r) => r.status), ["pending", "pending"]);
  for (const target of others) {
    assert.equal((await t.propose({ action: "forget", memoryId: target.id, reason: "r" }))[0]?.status, "rejected", target.content);
  }
  assert.equal(t.count("memory_proposals"), 2);
  assert.deepEqual(await t.repo.get(mine.id, scope), mine);
  await t.close();
});

test("capture scope must match the delivery, and other harnesses' private scopes are refused", async () => {
  const t = await setup();
  const { contextId } = await t.context();
  const proposal = (content: string) => [{ action: "new", type: "rule", content, reason: "r" }];
  const foreign = privateProjectScope("claude-code", "app");
  for (const [capture, id] of [
    [{ scope: { kind: "project", id: "other" }, proposals: proposal("a") }, contextId],
    [{ scope: foreign, proposals: proposal("a") }, contextId],
    [{ scope: foreign, proposals: proposal("a") }, undefined],
  ] as const) {
    assert.equal((await t.outcome(capture, id)).isError, true);
  }
  assert.equal(t.count("outcome_events"), 0);
  for (const allowed of [scope, privateProjectScope("codex", "app")]) {
    const result = await t.outcome({ scope: allowed, proposals: proposal(`note for ${allowed.id}`) }, contextId);
    assert.equal(result.json().capture[0].status, "saved");
  }
  await t.close();
});

test("one failed proposal keeps the outcome and the remaining proposals", async (context) => {
  const t = await setup();
  context.mock.method(console, "error", () => {});
  t.db.raw.exec(`CREATE TRIGGER fail_one BEFORE INSERT ON memories WHEN NEW.content = 'boom' BEGIN SELECT RAISE(ABORT, 'disk failure'); END`);
  const results = await t.propose(
    { action: "new", type: "rule", content: "boom", reason: "r" },
    { action: "new", type: "rule", content: RULE, reason: "r" },
  );
  assert.deepEqual(results.map((r) => r.status), ["failed", "saved"]);
  assert.equal(t.count("outcome_events"), 1);
  await t.close();
});

test("capture still works without vector search", async () => {
  const t = await setup({ vectors: false });
  assert.equal((await t.propose({ action: "new", type: "rule", content: RULE, reason: "r" }))[0]?.status, "saved");
  assert.equal((await t.propose({ action: "new", type: "rule", content: RULE, reason: "r" }))[0]?.status, "already_saved");
  await t.close();
});

test("an anchored memory is flagged when its code changes and cleared by confirming current code", async () => {
  const t = await setup();
  const repoRoot = mkdtempSync(join(tmpdir(), "brain-drift-"));
  try {
    mkdirSync(join(repoRoot, ".git"));
    const file = join(repoRoot, "routes.ts");
    writeFileSync(file, "export const list = () => repository.findAll();\n");
    const send = async (...proposals: unknown[]) => (await t.outcome({ scope, repoRoot, proposals })).json().capture as CaptureResult[];
    const drift = async () => (await t.context(scope, repoRoot)).items[0]?.drift;

    const [saved] = await send({
      action: "new", type: "rule", content: RULE, reason: "r",
      anchors: [{ path: "routes.ts", quote: "repository.findAll()" }, { path: "routes.ts", quote: "never written here" }],
    });
    assert.equal(saved?.status, "saved");
    assert.match(saved?.reason ?? "", /quote not found in: routes\.ts/);
    assert.equal(await drift(), undefined);

    writeFileSync(file, "// unrelated edit\nexport const list = () =>\n  repository.findAll();\n");
    assert.equal(await drift(), undefined);

    writeFileSync(file, "export const list = () => db.query(sql);\n");
    assert.deepEqual(await drift(), [{ path: "routes.ts", status: "changed" }]);

    const confirm = (quote: string) => send({ action: "confirm", memoryId: saved!.memoryId, anchors: [{ path: "routes.ts", quote }], reason: "r" });
    assert.equal((await confirm("repository.findAll()"))[0]?.status, "rejected");
    assert.notEqual(await drift(), undefined);
    assert.equal((await confirm("db.query(sql)"))[0]?.status, "confirmed");
    assert.equal(await drift(), undefined);
    assert.equal(t.count("memories"), 1);

    rmSync(file);
    assert.deepEqual(await drift(), [{ path: "routes.ts", status: "missing" }]);
  } finally {
    rmSync(repoRoot, { recursive: true, force: true });
    await t.close();
  }
});

test("a failing drift check still delivers the memory", async (context) => {
  const t = await setup();
  context.mock.method(console, "warn", () => {});
  await t.repo.create({ type: "rule", content: RULE, scope });
  t.db.raw.exec("DROP TABLE memory_anchors");
  assert.equal((await t.context()).items.length, 1);
  await t.close();
});
