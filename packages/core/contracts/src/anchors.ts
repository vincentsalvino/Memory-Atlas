import { z } from "zod";

export const MIN_QUOTE_LENGTH = 10;

/** Whitespace is ignored so that reformatting alone never counts as a change. */
export const normalizeQuote = (text: string) => text.replace(/\s+/g, " ").trim();

export const AnchorInputSchema = z
  .object({
    path: z.string().trim().min(1).max(500).describe("File path relative to repoRoot."),
    quote: z
      .string()
      .max(500)
      .refine((quote) => normalizeQuote(quote).length >= MIN_QUOTE_LENGTH, `quote needs at least ${MIN_QUOTE_LENGTH} characters`)
      .describe("Exact code or text from that file which must stay true for the memory to hold. Never include secrets."),
  })
  .strict();
export type AnchorInput = z.infer<typeof AnchorInputSchema>;

export interface MemoryAnchor {
  /** Absolute path of the repository's main checkout. */
  repository: string;
  path: string;
  quote: string;
}

export const DriftedFileSchema = z.object({ path: z.string(), status: z.enum(["changed", "missing"]) }).strict();
export type DriftedFile = z.infer<typeof DriftedFileSchema>;

export interface AnchorChecker {
  /** Splits anchors into those whose quote exists now and the paths that could not be confirmed. */
  verify(repoRoot: string, anchors: AnchorInput[]): Promise<{ anchors: MemoryAnchor[]; unconfirmed: string[] }>;
  /** Files whose quote is gone. Files that cannot be checked are left out, never reported as drift. */
  findDrift(anchors: MemoryAnchor[], repoRoot?: string): Promise<DriftedFile[]>;
}
