import {
  UNREVIEWED_CONFIDENCE,
  UNREVIEWED_TAG,
  type Capture,
  type CaptureProposal,
  type CaptureResult,
  type CaptureStore,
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
  ) {}

  /** Never throws: the outcome is already recorded, so failures are reported per proposal. */
  async process(capture: Capture, origin: CaptureOrigin): Promise<CaptureResult[]> {
    const results: CaptureResult[] = [];
    for (const proposal of capture.proposals ?? []) {
      try {
        results.push(await this.apply(proposal, capture.scope as ScopeRef, origin));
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

  private async apply(proposal: CaptureProposal, scope: ScopeRef, origin: CaptureOrigin): Promise<CaptureResult> {
    if (proposal.action === "new") return this.applyNew(proposal, scope, origin);

    const target = await this.memories.get(proposal.memoryId!, scope);
    if (!target || target.scope.kind !== scope.kind || target.scope.id !== scope.id || target.status !== "active") {
      return { status: "rejected", reason: "No active memory with this ID in this project" };
    }
    if (isNativeMirror(target)) return { status: "rejected", reason: "Edit the native source file instead" };
    if (proposal.content === target.content) return { status: "already_saved", memoryId: target.id };
    return this.propose(proposal.action, target, proposal.content ?? null, proposal.reason, origin);
  }

  private async applyNew(proposal: CaptureProposal, scope: ScopeRef, origin: CaptureOrigin): Promise<CaptureResult> {
    const content = proposal.content!;
    const exact = await this.store.findExact(content, scope);
    if (exact) return { status: "already_saved", memoryId: exact.id };

    const similar = await this.store.findSimilar(content, scope, this.duplicates.minSimilarity);
    const duplicate = similar.find(
      ({ record, similarity }) =>
        !isNativeMirror(record) &&
        this.duplicates.isDuplicate({ cosineSimilarity: similarity, contentA: content, contentB: record.content }),
    );
    if (duplicate) return this.propose("update", duplicate.record, content, proposal.reason, origin);

    const saved = await this.memories.create({
      type: proposal.type!,
      content,
      scope,
      source: { origin: "agent", taskId: origin.taskId, ...(origin.harnessId ? { agentId: origin.harnessId } : {}) },
      confidence: UNREVIEWED_CONFIDENCE,
      tags: [UNREVIEWED_TAG],
    });
    return { status: "saved", memoryId: saved.id };
  }

  private async propose(
    action: "update" | "forget",
    target: MemoryRecord,
    content: string | null,
    reason: string,
    origin: CaptureOrigin,
  ): Promise<CaptureResult> {
    const proposal = await this.store.propose({ action, target, content, reason, ...origin });
    return { status: "pending", memoryId: target.id, proposalId: proposal.id };
  }
}
