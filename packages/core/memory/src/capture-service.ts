import {
  type AnchorChecker,
  UNREVIEWED_CONFIDENCE,
  UNREVIEWED_TAG,
  type Capture,
  type CaptureProposal,
  type CaptureResult,
  type CaptureStore,
  type MemoryAnchor,
  type MemoryRecord,
  type MemoryRepository,
  type ScopeRef,
} from "@brain/contracts";

export interface CaptureOrigin {
  taskId: string;
  outcomeId: string;
  harnessId: string | null;
}

export interface DuplicatePolicy {
  minSimilarity: number;
  isDuplicate(input: { cosineSimilarity: number; contentA: string; contentB: string }): boolean;
}

// The native file is authoritative, so the next sync would undo any change made here.
const isNativeMirror = (record: MemoryRecord) => record.source.sourceRef?.startsWith("native-mirror:") ?? false;

/** New project knowledge goes live unreviewed; changes to existing memories only become proposals. */
export class CaptureService {
  constructor(
    private readonly memories: MemoryRepository,
    private readonly store: CaptureStore,
    private readonly duplicates: DuplicatePolicy,
    private readonly checker: AnchorChecker,
  ) {}

  /** Never throws: the outcome is already recorded, so failures are reported per proposal. */
  async process(capture: Capture, origin: CaptureOrigin): Promise<CaptureResult[]> {
    const results: CaptureResult[] = [];
    for (const proposal of capture.proposals ?? []) {
      try {
        results.push(await this.apply(proposal, capture.scope as ScopeRef, capture.repoRoot, origin));
      } catch (error) {
        console.error("capture proposal failed:", error);
        results.push({ status: "failed", reason: "The proposal could not be stored" });
      }
    }
    try {
      await this.store.recordCapture(origin.outcomeId, capture, results);
    } catch (error) {
      console.error("capture telemetry failed (results unaffected):", error);
    }
    return results;
  }

  private async apply(
    proposal: CaptureProposal,
    scope: ScopeRef,
    repoRoot: string | undefined,
    origin: CaptureOrigin,
  ): Promise<CaptureResult> {
    const checked = proposal.anchors ? await this.checker.verify(repoRoot!, proposal.anchors) : { anchors: [], unconfirmed: [] };
    const result = await this.route(proposal, scope, checked.anchors, checked.unconfirmed, origin);
    if (checked.unconfirmed.length === 0 || result.status === "rejected") return result;
    return { ...result, reason: `Not anchored, quote not found in: ${checked.unconfirmed.join(", ")}` };
  }

  private async route(
    proposal: CaptureProposal,
    scope: ScopeRef,
    anchors: MemoryAnchor[],
    unconfirmed: string[],
    origin: CaptureOrigin,
  ): Promise<CaptureResult> {
    if (proposal.action === "new") return this.applyNew(proposal, scope, anchors, origin);

    const target = await this.memories.get(proposal.memoryId!, scope);
    if (!target || target.scope.kind !== scope.kind || target.scope.id !== scope.id || target.status !== "active") {
      return { status: "rejected", reason: "No active memory with this ID in this project" };
    }
    if (proposal.action === "confirm") {
      if (unconfirmed.length > 0) return { status: "rejected", reason: `Quote not found in: ${unconfirmed.join(", ")}` };
      return this.anchor(target.id, anchors, "confirmed");
    }
    if (isNativeMirror(target)) return { status: "rejected", reason: "Edit the native source file instead" };
    if (proposal.content === target.content) return this.anchor(target.id, anchors, "already_saved");
    return this.propose(proposal.action, target, proposal.content ?? null, anchors, proposal.reason, origin);
  }

  private async applyNew(proposal: CaptureProposal, scope: ScopeRef, anchors: MemoryAnchor[], origin: CaptureOrigin): Promise<CaptureResult> {
    const content = proposal.content!;
    const exact = await this.store.findExact(content, scope);
    if (exact) return this.anchor(exact.id, anchors, "already_saved");

    const similar = await this.store.findSimilar(content, scope, this.duplicates.minSimilarity);
    const duplicate = similar.find(
      ({ record, similarity }) =>
        !isNativeMirror(record) &&
        this.duplicates.isDuplicate({ cosineSimilarity: similarity, contentA: content, contentB: record.content }),
    );
    if (duplicate) return this.propose("update", duplicate.record, content, anchors, proposal.reason, origin);

    const saved = await this.memories.create({
      type: proposal.type!,
      content,
      scope,
      source: { origin: "agent", taskId: origin.taskId, ...(origin.harnessId ? { agentId: origin.harnessId } : {}) },
      confidence: UNREVIEWED_CONFIDENCE,
      tags: [UNREVIEWED_TAG],
    });
    return this.anchor(saved.id, anchors, "saved");
  }

  private async anchor(memoryId: string, anchors: MemoryAnchor[], status: CaptureResult["status"]): Promise<CaptureResult> {
    if (anchors.length === 0) return { status, memoryId };
    try {
      await this.store.setAnchors(memoryId, anchors);
      return { status, memoryId };
    } catch (error) {
      if (status === "confirmed") throw error;
      console.error("anchoring failed (memory unaffected):", error);
      return { status, memoryId, reason: "Not anchored, anchors could not be stored" };
    }
  }

  private async propose(
    action: "update" | "forget",
    target: MemoryRecord,
    content: string | null,
    anchors: MemoryAnchor[],
    reason: string,
    origin: CaptureOrigin,
  ): Promise<CaptureResult> {
    const proposal = await this.store.propose({ action, target, content, anchors: anchors.length > 0 ? anchors : null, reason, ...origin });
    return { status: "pending", memoryId: target.id, proposalId: proposal.id };
  }
}
