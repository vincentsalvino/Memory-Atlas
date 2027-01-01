import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import {
  REVIEWED_CONFIDENCE,
  UNREVIEWED_TAG,
  type Capture,
  type CaptureResult,
  type CaptureStore,
  type EmbeddingProvider,
  type MemoryAnchor,
  type MemoryMutationEvent,
  type MemoryProposal,
  type MemoryProposalInput,
  type MemoryRecord,
  type ReviewDecision,
  type ReviewList,
  type ScopeRef,
} from "@brain/contracts";
import { insertMutationEventRow } from "./event-store.js";
import { indexMemoryVector, insertMemoryRow, rowToRecord, type MemoryRow } from "./memory-repository.js";

interface ProposalRow {
  id: string;
  created_at: string;
  action: "update" | "forget";
  memory_id: string;
  memory_updated_at: string;
  content: string | null;
  anchors: string | null;
  reason: string;
  scope_kind: string;
  scope_id: string | null;
  task_id: string;
  harness_id: string | null;
}

function proposalFromRow(row: ProposalRow): MemoryProposal {
  return {
    id: row.id,
    createdAt: row.created_at,
    action: row.action,
    memoryId: row.memory_id,
    scope: { kind: row.scope_kind as ScopeRef["kind"], id: row.scope_id },
    content: row.content,
    reason: row.reason,
    taskId: row.task_id,
    harnessId: row.harness_id,
  };
}

const withoutUnreviewed = (tags: string[]) => tags.filter((tag) => tag !== UNREVIEWED_TAG);

export class SqliteCaptureStore implements CaptureStore {
  constructor(
    private readonly db: Database.Database,
    private readonly embeddings: EmbeddingProvider,
    private readonly vectorSearchAvailable: boolean = true,
  ) {}

  async findExact(content: string, scope: ScopeRef): Promise<MemoryRecord | null> {
    const row = this.db
      .prepare(`SELECT * FROM memories WHERE content = ? AND scope_kind = ? AND scope_id IS ? AND status = 'active' LIMIT 1`)
      .get(content, scope.kind, scope.id) as MemoryRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  async findSimilar(content: string, scope: ScopeRef, minSimilarity: number): Promise<{ record: MemoryRecord; similarity: number }[]> {
    if (!this.vectorSearchAvailable) return [];
    let vector: string;
    try {
      vector = JSON.stringify(await this.embeddings.embed(content));
    } catch (error) {
      console.warn("capture duplicate check skipped, embedding unavailable:", error);
      return [];
    }
    const rows = this.db
      .prepare(
        `SELECT m.*, 1 - vec_distance_cosine(v.embedding, ?) AS similarity
         FROM memories m JOIN memory_vectors v ON v.memory_id = m.id
         WHERE m.scope_kind = ? AND m.scope_id IS ? AND m.status = 'active'
         ORDER BY similarity DESC, m.id`,
      )
      .all(vector, scope.kind, scope.id) as (MemoryRow & { similarity: number })[];
    return rows
      .filter((row) => row.similarity >= minSimilarity)
      .map((row) => ({ record: rowToRecord(row), similarity: row.similarity }));
  }

  async propose(input: MemoryProposalInput): Promise<MemoryProposal> {
    return this.db
      .transaction(() => {
        this.db
          .prepare(
            `INSERT INTO memory_proposals
               (id, created_at, action, memory_id, memory_updated_at, content, anchors, reason, scope_kind, scope_id, task_id, outcome_id, harness_id)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
             ON CONFLICT(action, memory_id, ifnull(content, '')) WHERE status = 'pending' DO NOTHING`,
          )
          .run(
            randomUUID(),
            new Date().toISOString(),
            input.action,
            input.target.id,
            input.target.updatedAt,
            input.content,
            input.anchors && JSON.stringify(input.anchors),
            input.reason,
            input.target.scope.kind,
            input.target.scope.id,
            input.taskId,
            input.outcomeId,
            input.harnessId,
          );
        const row = this.db
          .prepare(`SELECT * FROM memory_proposals WHERE action = ? AND memory_id = ? AND content IS ? AND status = 'pending'`)
          .get(input.action, input.target.id, input.content) as ProposalRow;
        return proposalFromRow(row);
      })
      .immediate();
  }

  async setAnchors(memoryId: string, anchors: MemoryAnchor[]): Promise<void> {
    this.db
      .transaction(() => {
        const row = this.db.prepare(`SELECT * FROM memories WHERE id = ?`).get(memoryId) as MemoryRow | undefined;
        if (!row) throw new Error("memory not found");
        this.replaceAnchors(memoryId, anchors);
        this.audit(rowToRecord(row), "update", "code anchors confirmed");
      })
      .immediate();
  }

  async getAnchors(memoryIds?: string[]): Promise<Map<string, MemoryAnchor[]>> {
    const rows = this.db
      .prepare(
        `SELECT a.memory_id, a.repository, a.path, a.quote FROM memory_anchors a JOIN memories m ON m.id = a.memory_id
         WHERE ${memoryIds ? "a.memory_id IN (SELECT value FROM json_each(?))" : "m.status = 'active'"}
         ORDER BY m.created_at, a.memory_id, a.path, a.quote`,
      )
      .all(...(memoryIds ? [JSON.stringify(memoryIds)] : [])) as (MemoryAnchor & { memory_id: string })[];
    const anchors = new Map<string, MemoryAnchor[]>();
    for (const { memory_id, ...anchor } of rows) anchors.set(memory_id, [...(anchors.get(memory_id) ?? []), anchor]);
    return anchors;
  }

  async recordCapture(outcomeId: string, submitted: Capture, results: CaptureResult[]): Promise<void> {
    this.db.prepare(`UPDATE outcome_events SET capture = ? WHERE id = ?`).run(JSON.stringify({ submitted, results }), outcomeId);
  }

  async listForReview(): Promise<ReviewList> {
    const proposals = this.db
      .prepare(
        `SELECT p.*, m.content AS current_content, (m.status != 'active' OR m.updated_at != p.memory_updated_at) AS stale
         FROM memory_proposals p JOIN memories m ON m.id = p.memory_id
         WHERE p.status = 'pending' ORDER BY p.created_at, p.id`,
      )
      .all() as (ProposalRow & { current_content: string; stale: number })[];
    const unreviewed = this.db
      .prepare(
        `SELECT * FROM memories WHERE status = 'active' AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)
         ORDER BY created_at, id`,
      )
      .all(UNREVIEWED_TAG) as MemoryRow[];
    return {
      proposals: proposals.map((row) => ({ ...proposalFromRow(row), currentContent: row.current_content, stale: row.stale === 1 })),
      unreviewed: unreviewed.map(rowToRecord),
    };
  }

  async decide(decisions: { accept: string[]; reject: string[] }): Promise<ReviewDecision[]> {
    const all = [...decisions.accept, ...decisions.reject];
    if (new Set(all).size !== all.length) throw new Error("Each ID may be decided only once");

    const results: ReviewDecision[] = [];
    for (const [index, id] of all.entries()) {
      const accept = index < decisions.accept.length;
      let created: MemoryRecord | null = null;
      try {
        const result = this.db.transaction((): ReviewDecision => {
          const proposal = this.db.prepare(`SELECT * FROM memory_proposals WHERE id = ? AND status = 'pending'`).get(id) as ProposalRow | undefined;
          if (!proposal) return this.decideMemory(id, accept);
          if (accept) {
            const outcome = this.applyProposal(proposal);
            if (outcome === "stale") return { id, status: "stale", reason: "The memory changed after this was proposed" };
            created = outcome;
          }
          const status = accept ? "accepted" : "rejected";
          this.db.prepare(`UPDATE memory_proposals SET status = ?, decided_at = ? WHERE id = ?`).run(status, new Date().toISOString(), id);
          return { id, status, ...(created ? { memoryId: (created as MemoryRecord).id } : {}) };
        }).immediate();
        results.push(result);
      } catch (error) {
        results.push({ id, status: "failed", reason: error instanceof Error ? error.message : String(error) });
        continue;
      }
      const record = created as MemoryRecord | null;
      if (record) await indexMemoryVector(this.db, this.embeddings, record.id, record.content);
    }
    return results;
  }

  private decideMemory(id: string, accept: boolean): ReviewDecision {
    const row = this.db.prepare(`SELECT * FROM memories WHERE id = ? AND status = 'active'`).get(id) as MemoryRow | undefined;
    const record = row ? rowToRecord(row) : null;
    if (!record?.tags.includes(UNREVIEWED_TAG)) return { id, status: "not_found", reason: "No pending proposal or unreviewed memory with this ID" };
    if (!accept) {
      this.archive(record, "rejected in review");
      return { id, status: "rejected" };
    }
    this.db
      .prepare(`UPDATE memories SET tags = ?, confidence = ?, updated_at = ? WHERE id = ?`)
      .run(JSON.stringify(withoutUnreviewed(record.tags)), Math.max(record.confidence, REVIEWED_CONFIDENCE), this.nextTimestamp(record), id);
    this.audit(record, "update", "accepted in review");
    return { id, status: "accepted", memoryId: id };
  }

  /** Returns the replacement memory, null for an accepted forget, or "stale" with nothing written. */
  private applyProposal(proposal: ProposalRow): MemoryRecord | null | "stale" {
    const row = this.db.prepare(`SELECT * FROM memories WHERE id = ?`).get(proposal.memory_id) as MemoryRow | undefined;
    if (!row || row.status !== "active" || row.updated_at !== proposal.memory_updated_at) return "stale";
    const current = rowToRecord(row);
    this.archive(current, `${proposal.action} accepted in review`);
    if (proposal.content === null) return null;

    const now = new Date().toISOString();
    const replacement: MemoryRecord = {
      ...current,
      id: randomUUID(),
      content: proposal.content,
      source: { origin: "agent", taskId: proposal.task_id, ...(proposal.harness_id ? { agentId: proposal.harness_id } : {}) },
      confidence: Math.max(current.confidence, REVIEWED_CONFIDENCE),
      tags: withoutUnreviewed(current.tags),
      supersedes: current.id,
      createdAt: now,
      updatedAt: now,
    };
    insertMemoryRow(this.db, replacement);
    if (proposal.anchors) this.replaceAnchors(replacement.id, JSON.parse(proposal.anchors) as MemoryAnchor[]);
    else {
      this.db
        .prepare(
          `INSERT INTO memory_anchors (memory_id, repository, path, quote, created_at)
           SELECT ?, repository, path, quote, created_at FROM memory_anchors WHERE memory_id = ?`,
        )
        .run(replacement.id, current.id);
    }
    this.audit(replacement, "create", `supersedes ${current.id}, accepted in review`);
    return replacement;
  }

  private replaceAnchors(memoryId: string, anchors: MemoryAnchor[]): void {
    this.db.prepare(`DELETE FROM memory_anchors WHERE memory_id = ?`).run(memoryId);
    const insert = this.db.prepare(`INSERT OR IGNORE INTO memory_anchors (memory_id, repository, path, quote, created_at) VALUES (?,?,?,?,?)`);
    const now = new Date().toISOString();
    for (const anchor of anchors) insert.run(memoryId, anchor.repository, anchor.path, anchor.quote, now);
  }

  private archive(record: MemoryRecord, summary: string): void {
    this.db.prepare(`UPDATE memories SET status = 'archived', updated_at = ? WHERE id = ?`).run(this.nextTimestamp(record), record.id);
    this.audit(record, "archive", summary);
  }

  /** updated_at doubles as the version check, so it must change even within one millisecond. */
  private nextTimestamp(record: MemoryRecord): string {
    return new Date(Math.max(Date.now(), Date.parse(record.updatedAt) + 1)).toISOString();
  }

  private audit(record: MemoryRecord, mutationType: MemoryMutationEvent["mutationType"], summary: string): void {
    insertMutationEventRow(this.db, {
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      memoryId: record.id,
      mutationType,
      actor: { origin: "system" },
      summary,
    });
  }
}
