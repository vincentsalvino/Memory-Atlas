#!/usr/bin/env node
import { readFileSync } from "node:fs";

import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Gateway, BrainError, internalError } from "@brain/gateway";
import {
  getContextShape,
  recallShape,
  searchShape,
  rememberShape,
  updateShape,
  forgetShape,
  feedbackShape,
  recordOutcomeShape,
  statusShape,
  projectShape,
} from "./schemas.js";

const workflowInstructions = [
  "For substantive project work, call brain_context before implementation with a stable taskId, the exact project scope, a bounded maxTokens, and repoRoot set to your checkout. Skip preflight for trivial work.",
  "Keep the returned contextId and use delivered memories as leads. Verify them against current sources and user instructions.",
  "Before the final response, review the memories actually delivered. For each clear judgment, call brain_feedback once with taskId, contextId, and memoryId. Mark verified reuse useful, and give a reason for clear negative feedback. Leave uncertain items unlabeled.",
  "Call brain_record_outcome with the same taskId and contextId, the actual outcome, and only verified signals. Its capture field is required: propose up to 3 durable project memories to add, update, forget or confirm, or explain why nothing is durable. Never include secrets, task status, or facts readable from current code.",
  "Delivered memories marked unreviewed were captured by an agent and not checked by a person. Verify them before use. Call brain_update or brain_forget only when the user explicitly asks for that change; otherwise propose it through capture.",
  "When a proposed memory depends on specific code, add anchors: short exact quotes from those files. A delivered memory with a drift field quotes code that has since changed: check it, then propose update, forget, or confirm with current quotes.",
  "If Brain is unavailable, continue the task and report the bypass once. If a context response has no contextId, report the attribution gap and do not invent one.",
].join("\n");

/**
 * The SDK parses each optional shape field as `T | undefined` (key always
 * present); Gateway's request types use `key?: T` (key must be absent, not
 * present-as-undefined) under this project's `exactOptionalPropertyTypes`
 * strictness. Both are correct in their own layer -- this bridges them, rather
 * than loosening either type.
 */
type UndefinedToOptional<T> = { [K in keyof T as undefined extends T[K] ? never : K]: T[K] } & {
  [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined>;
};

function omitUndefined<T extends Record<string, unknown>>(obj: T): UndefinedToOptional<T> {
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(obj)) {
    if (obj[key] !== undefined) result[key] = obj[key];
  }
  return result as UndefinedToOptional<T>;
}

/**
 * The MCP adapter. Every handler follows exactly one shape (this task's Step 3 /
 * PHASE_1_SPEC.md MCP Boundary): the SDK has already validated input against the
 * schema in schemas.ts by the time a handler runs; the handler calls exactly one
 * Gateway method; the result is formatted for MCP. No handler branches on which
 * agent is calling (this task's Step 5) -- none of them even receive that
 * information, because Gateway's API has no such parameter to pass.
 *
 * Errors are reported via CallToolResult.isError (MCP's own documented
 * convention for tool-level failures, as opposed to protocol-level errors) --
 * never a bare "something went wrong" string; the BrainError's `code` and
 * `message` both survive onto the wire (this task's Step 10).
 */
export function registerBrainTools(server: McpServer, gateway: Gateway): void {
  server.registerTool(
    "brain_context",
    {
      description:
        "Compile a budget-enforced, ranked context pack for a task: retrieval -> ranking -> context compilation -> token optimization. " +
        "When the project has indexed code, relevant source chunks and bounded dependency context are automatically blended into the same budget (see codeItems/dependencyItems on the response) -- no separate call needed. " +
        "Returns a contextId naming this exact delivery -- pass it back to brain_feedback and brain_record_outcome so the Brain can tell which delivery your report refers to. " +
        "For substantive work, call before implementation and supply a stable taskId and the exact project scope. Review delivered memories and record the actual outcome before finishing.",
      inputSchema: getContextShape,
    },
    async (args): Promise<CallToolResult> => {
      const started = performance.now();
      let succeeded = false;
      try {
        const pack = await gateway.getContext(
          omitUndefined({
            task: args.task,
            scope: args.scope,
            budget: { maxTokens: args.maxTokens },
            agentCapabilities: args.agentCapabilities,
            taskId: args.taskId,
            repoRoot: args.repoRoot,
          }),
        );
        succeeded = true;
        return ok(pack);
      } catch (error) {
        return toolError(error);
      } finally {
        await gateway.observeTool("brain_context", succeeded, performance.now() - started);
      }
    },
  );

  server.registerTool(
    "brain_recall",
    { description: "Direct memory lookup by id, or by filter -- no ranking, no context compilation.", inputSchema: recallShape },
    async (args): Promise<CallToolResult> => {
      const started = performance.now();
      let succeeded = false;
      try {
        const result = await gateway.recall(omitUndefined(args));
        succeeded = true;
        return ok(result);
      } catch (error) {
        return toolError(error);
      } finally {
        await gateway.observeTool("brain_recall", succeeded, performance.now() - started);
      }
    },
  );

  server.registerTool(
    "brain_search",
    { description: "Ranked candidate search -- no token budget, no context compilation.", inputSchema: searchShape },
    async (args): Promise<CallToolResult> => {
      const started = performance.now();
      let succeeded = false;
      try {
        const results = await gateway.search(omitUndefined(args));
        succeeded = true;
        return ok({ results });
      } catch (error) {
        return toolError(error);
      } finally {
        await gateway.observeTool("brain_search", succeeded, performance.now() - started);
      }
    },
  );

  server.registerTool(
    "brain_remember",
    { description: "Create a new memory.", inputSchema: rememberShape },
    async (args): Promise<CallToolResult> => {
      const started = performance.now();
      let succeeded = false;
      try {
        const record = await gateway.remember(args);
        succeeded = true;
        return ok(record);
      } catch (error) {
        return toolError(error);
      } finally {
        await gateway.observeTool("brain_remember", succeeded, performance.now() - started);
      }
    },
  );

  server.registerTool(
    "brain_update",
    { description: "Update an existing memory's content/domain/tags/confidence, or archive it via status.", inputSchema: updateShape },
    async (args): Promise<CallToolResult> => {
      const started = performance.now();
      let succeeded = false;
      try {
        const { scope, ...input } = args;
        const record = await gateway.update({ input, scope });
        succeeded = true;
        return ok(record);
      } catch (error) {
        return toolError(error);
      } finally {
        await gateway.observeTool("brain_update", succeeded, performance.now() - started);
      }
    },
  );

  server.registerTool(
    "brain_forget",
    { description: "Archive (soft delete) a memory. Never a hard purge.", inputSchema: forgetShape },
    async (args): Promise<CallToolResult> => {
      const started = performance.now();
      let succeeded = false;
      try {
        const record = await gateway.forget(args);
        succeeded = true;
        return ok(record);
      } catch (error) {
        return toolError(error);
      } finally {
        await gateway.observeTool("brain_forget", succeeded, performance.now() - started);
      }
    },
  );

  server.registerTool(
    "brain_feedback",
    {
      description:
        "Report a clear usefulness judgment on a delivered memory. Send the original taskId and contextId. Submit once per delivery and memory, and leave uncertain items unlabeled. " +
        "pass reason (redundant | irrelevant | incorrect | other) to say why -- 'redundant' means the memory was fine but duplicated another, which is not the same as wrong.",
      inputSchema: feedbackShape,
    },
    async (args): Promise<CallToolResult> => {
      const started = performance.now();
      let succeeded = false;
      try {
        const event = await gateway.feedback(args);
        succeeded = true;
        return ok(event);
      } catch (error) {
        return toolError(error);
      } finally {
        await gateway.observeTool("brain_feedback", succeeded, performance.now() - started);
      }
    },
  );

  server.registerTool(
    "brain_record_outcome",
    {
      description:
        "Report the outcome of a task. Pass the contextId returned by brain_context to attribute the outcome to that exact delivery. " +
        "capture is required: either proposals (1-3 decisions, constraints or lessons a future task needs) with their project scope, or nothingDurable with a reason. " +
        "New memories are saved as unreviewed; updates and forgets wait for human review; confirm re-anchors a memory you checked against current code. Exclude secrets, task status, and facts readable from current code.",
      inputSchema: recordOutcomeShape,
    },
    async (args): Promise<CallToolResult> => {
      const started = performance.now();
      let succeeded = false;
      try {
        const event = await gateway.recordOutcome(args);
        succeeded = true;
        return ok(event);
      } catch (error) {
        return toolError(error);
      } finally {
        await gateway.observeTool("brain_record_outcome", succeeded, performance.now() - started);
      }
    },
  );

  server.registerTool(
    "brain_status",
    { description: "Brain health and capability status.", inputSchema: statusShape },
    async (): Promise<CallToolResult> => {
      const started = performance.now();
      let succeeded = false;
      try {
        const status = await gateway.status();
        succeeded = true;
        return ok(status);
      } catch (error) {
        return toolError(error);
      } finally {
        await gateway.observeTool("brain_status", succeeded, performance.now() - started);
      }
    },
  );

  server.registerTool(
    "brain_project",
    { description: "Confirm a project scope and report its memory count.", inputSchema: projectShape },
    async (args): Promise<CallToolResult> => {
      const started = performance.now();
      let succeeded = false;
      try {
        const info = await gateway.project(args);
        succeeded = true;
        return ok(info);
      } catch (error) {
        return toolError(error);
      } finally {
        await gateway.observeTool("brain_project", succeeded, performance.now() - started);
      }
    },
  );
  server.registerTool("brain_usage", {
    description: "Report a skill/plugin lifecycle observation. Reports are self-reported, not verified loading or cost evidence.",
    inputSchema: { kind: z.enum(["skill", "plugin"]), identifier: z.string().min(1).max(256),
      stage: z.enum(["installed", "exposed", "loaded", "invoked"]), projectId: z.string().min(1).max(256).nullable().default(null),
      success: z.boolean().nullable().default(null), durationMs: z.number().nonnegative().nullable().default(null) },
  }, async (args) => {
    const started = performance.now();
    let succeeded = false;
    try { await gateway.recordUsage(args); succeeded = true;
        return ok({ recorded: true, source: "reported" }); }
    catch (error) { return toolError(error); }
    finally { await gateway.observeTool("brain_usage", succeeded, performance.now() - started); }
  });
  server.registerTool("brain_tool_rankings", {
    description: "Rank observed Brain calls and explicitly reported skills/plugins for this launcher identity; external activity may be unobserved.",
    inputSchema: {},
  }, async () => {
    const started = performance.now();
    let succeeded = false;
    try { const result = await gateway.usageRankings(); succeeded = true;
        return ok({ items: result }); }
    catch (error) { return toolError(error); }
    finally { await gateway.observeTool("brain_tool_rankings", succeeded, performance.now() - started); }
  });

}

function ok(data: unknown): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    structuredContent: (typeof data === "object" && data !== null ? (data as Record<string, unknown>) : { value: data }),
  };
}

function toolError(error: unknown): CallToolResult {
  const brainError = error instanceof BrainError ? error : internalError("unexpected error", error);
  return {
    content: [{ type: "text", text: JSON.stringify({ code: brainError.code, message: brainError.message }) }],
    isError: true,
  };
}

/** Standalone entry point: `node dist/server.js <db-path>`. Not invoked by tests, which construct their own McpServer + in-memory Brain directly. */
export async function main(dbPath = process.argv[2] ?? "./brain.db", options?: { cacheDir?: string; localFilesOnly?: boolean; harnessId?: string }): Promise<void> {
  const { createBrain } = await import("./bootstrap.js");
  const harnessArg = process.argv.find(arg => arg.startsWith("--harness-id="))?.slice(13);
  const harnessId = options?.harnessId ?? harnessArg;
  if (harnessId !== undefined && !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(harnessId)) throw new Error("Invalid harness identity");
  const brain = createBrain(dbPath, { ...options, ...(harnessId ? { harnessId } : {}) });
  process.once("SIGTERM", () => { brain.close(); process.exit(0); });
  process.once("SIGINT", () => { brain.close(); process.exit(0); });

  const version = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {version: string}).version;
  const server = new McpServer({ name: "ai-brain", version }, { instructions: workflowInstructions });
  registerBrainTools(server, brain.gateway);

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

if (process.argv[1] && process.argv[1].endsWith("server.js")) {
  main().catch((error) => {
    console.error("brain-mcp failed to start:", error);
    process.exit(1);
  });
}
