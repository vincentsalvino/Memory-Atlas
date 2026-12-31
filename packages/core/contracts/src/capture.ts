import { z } from "zod";
import { MEMORY_TYPES, type MemoryRecord } from "./memory.js";
import type { ScopeRef } from "./scope.js";

export const UNREVIEWED_TAG = "unreviewed";
export const UNREVIEWED_CONFIDENCE = 0.3;
export const REVIEWED_CONFIDENCE = 0.7;

// Flat objects with refinements, not unions: some MCP hosts handle nested oneOf/anyOf schemas poorly.
export const CaptureProposalSchema = z
  .object({
    action: z.enum(["new", "update", "forget"]),
    memoryId: z.string().uuid().optional().describe("Target memory. Required for update and forget."),
    type: z.enum(MEMORY_TYPES).optional().describe("Required for new."),
    content: z.string().trim().min(1).optional().describe("Full memory text. Required for new and update."),
    reason: z.string().trim().min(1).describe("Why this will matter to a future task."),
  })
  .strict()
  .superRefine((proposal, ctx) => {
    const required = { new: ["type", "content"], update: ["memoryId", "content"], forget: ["memoryId"] } as const;
    const allowed: readonly string[] = required[proposal.action];
    for (const field of ["memoryId", "type", "content"] as const) {
      const present = proposal[field] !== undefined;
      if (present !== allowed.includes(field)) {
        ctx.addIssue({ code: "custom", path: [field], message: `${field} is ${present ? "not allowed" : "required"} for ${proposal.action}` });
      }
    }
  });
export type CaptureProposal = z.infer<typeof CaptureProposalSchema>;

export const CaptureSchema = z
  .object({
    nothingDurable: z.string().trim().min(1).optional().describe("Why nothing is worth saving. Use instead of proposals."),
    scope: z
      .object({ kind: z.literal("project"), id: z.string().min(1) })
      .strict()
      .optional()
      .describe("Project the proposals belong to. Required with proposals."),
    proposals: z.array(CaptureProposalSchema).min(1).max(3).optional(),
  })
  .strict()
  .superRefine((capture, ctx) => {
    if ((capture.nothingDurable === undefined) === (capture.proposals === undefined)) {
      ctx.addIssue({ code: "custom", message: "Provide either nothingDurable or proposals" });
    }
    if ((capture.proposals === undefined) !== (capture.scope === undefined)) {
      ctx.addIssue({ code: "custom", path: ["scope"], message: "scope is required with proposals and only with proposals" });
    }
  });
export type Capture = z.infer<typeof CaptureSchema>;

export interface CaptureResult {
  status: "saved" | "already_saved" | "pending" | "rejected" | "failed";
  memoryId?: string;
  proposalId?: string;
  reason?: string;
}

export interface MemoryProposalInput {
  action: "update" | "forget";
  target: MemoryRecord;
  content: string | null;
  reason: string;
  taskId: string;
  outcomeId: string;
  harnessId: string | null;
}

export interface MemoryProposal {
  id: string;
  createdAt: string;
  action: "update" | "forget";
  memoryId: string;
  scope: ScopeRef;
  content: string | null;
  reason: string;
  taskId: string;
  harnessId: string | null;
}

export interface ReviewList {
  proposals: (MemoryProposal & { currentContent: string; stale: boolean })[];
  unreviewed: MemoryRecord[];
}

export interface ReviewDecision {
  id: string;
  status: "accepted" | "rejected" | "stale" | "not_found" | "failed";
  /** The memory now in effect, when accepting created or kept one. */
  memoryId?: string;
  reason?: string;
}

export interface CaptureStore {
  /** Active memories in exactly this scope; never widens to global. */
  findExact(content: string, scope: ScopeRef): Promise<MemoryRecord | null>;
  /** Absolute cosine similarity, best first. Empty when vectors or embeddings are unavailable. */
  findSimilar(content: string, scope: ScopeRef, minSimilarity: number): Promise<{ record: MemoryRecord; similarity: number }[]>;
  /** Returns the existing pending proposal for the same action, target and content. */
  propose(input: MemoryProposalInput): Promise<MemoryProposal>;
  recordCapture(outcomeId: string, submitted: Capture, results: CaptureResult[]): Promise<void>;
  listForReview(): Promise<ReviewList>;
  decide(decisions: { accept: string[]; reject: string[] }): Promise<ReviewDecision[]>;
}
