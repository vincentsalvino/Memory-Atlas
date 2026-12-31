import type { DriftedFile, MemoryRecord, ReviewDecision, ReviewList } from "@brain/contracts";

export interface DriftedMemory {
  id: string;
  project: string | null;
  content: string;
  files: DriftedFile[];
}

export interface ReviewArgs {
  dbPath?: string;
  json: boolean;
  accept: string[];
  reject: string[];
}

const usage = "Usage: brain-mcp --review [database-path] [--json] [--accept=ID,ID] [--reject=ID,ID]";

export function parseReviewArgs(args: string[]): ReviewArgs {
  const parsed: ReviewArgs = { json: false, accept: [], reject: [] };
  for (const token of args) {
    const decision = /^--(accept|reject)=(.*)$/.exec(token);
    if (token === "--json") parsed.json = true;
    else if (decision) {
      const ids = decision[2]!.split(",").map((id) => id.trim()).filter(Boolean);
      if (ids.length === 0) throw new Error(`--${decision[1]}= requires one or more IDs`);
      parsed[decision[1] as "accept" | "reject"].push(...ids);
    } else if (token.startsWith("-") || parsed.dbPath !== undefined) throw new Error(usage);
    else parsed.dbPath = token;
  }
  return parsed;
}

const indent = (text: string) => text.replace(/^/gm, "    ");
const scopeName = (scope: MemoryRecord["scope"]) => scope.id ?? "global";

export function formatReviewList(list: ReviewList, drifted: DriftedMemory[] = []): string {
  const undecided = list.proposals.length + list.unreviewed.length;
  if (undecided + drifted.length === 0) return "Nothing to review.";
  const lines: string[] = [];
  if (list.proposals.length > 0) {
    lines.push(`Pending changes (${list.proposals.length})`);
    for (const p of list.proposals) {
      lines.push("", `${p.action.toUpperCase()} ${p.id} [${scopeName(p.scope)}]${p.stale ? " STALE: memory changed since, can only be rejected" : ""}`);
      lines.push(`  Reason: ${p.reason}`, "  Current:", indent(p.currentContent));
      if (p.content !== null) lines.push("  Proposed:", indent(p.content));
    }
    lines.push("");
  }
  if (list.unreviewed.length > 0) {
    lines.push(`Unreviewed memories, already in use (${list.unreviewed.length})`);
    for (const m of list.unreviewed) {
      lines.push("", `NEW ${m.id} [${scopeName(m.scope)}] ${m.type}, ${m.createdAt.slice(0, 10)}`, indent(m.content));
    }
    lines.push("");
  }
  if (drifted.length > 0) {
    lines.push(`Possibly outdated: quoted code changed (${drifted.length})`);
    for (const m of drifted) {
      lines.push("", `CHECK ${m.id} [${m.project ?? "global"}] ${m.files.map((f) => `${f.path} ${f.status}`).join(", ")}`, indent(m.content));
    }
    lines.push("", "Ask an agent in that project to check these and propose an update, forget or confirm.");
  }
  if (undecided > 0) lines.push("Decide with --accept=ID,ID and --reject=ID,ID.");
  return lines.join("\n");
}

export function formatDecisions(decisions: ReviewDecision[]): string {
  return decisions.map((d) => `${d.status.toUpperCase()} ${d.id}${d.reason ? `: ${d.reason}` : ""}`).join("\n");
}
