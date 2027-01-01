import type { AnchorChecker, CaptureStore, DriftedFile } from "@brain/contracts";

/** Compares anchored memories with the files they quote. A drifted memory may be outdated; it is not proven wrong. */
export class DriftService {
  constructor(
    private readonly store: Pick<CaptureStore, "getAnchors">,
    private readonly checker: AnchorChecker,
  ) {}

  /** Checks the given memories, or every active anchored memory. Returns only those that drifted. */
  async find(memoryIds?: string[], repoRoot?: string): Promise<Map<string, DriftedFile[]>> {
    const drifted = new Map<string, DriftedFile[]>();
    for (const [memoryId, anchors] of await this.store.getAnchors(memoryIds)) {
      const files = await this.checker.findDrift(anchors, repoRoot);
      if (files.length > 0) drifted.set(memoryId, files);
    }
    return drifted;
  }
}
