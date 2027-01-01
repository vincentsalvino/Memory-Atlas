# Memory Capture Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Capture durable knowledge when an outcome is recorded, with human review of changes to existing memories.

**Architecture:** Contracts define a flat `capture` object. A core `CaptureService` decides each proposal through a `CaptureStore`; SQLite implements the store. Gateway authorizes and records the outcome first; the CLI is the only decision interface.

**Tech Stack:** TypeScript, Zod, better-sqlite3, sqlite-vec, node:test. No new dependencies.

**Spec:** [MEMORY_CAPTURE_DESIGN.md](../../architecture/MEMORY_CAPTURE_DESIGN.md)

## Global Constraints

- Work in a separate worktree. Live clients load migrations from the main checkout, so adding `0009` there migrates the real database at the next client start.
- Never run development builds against `data/brain.db`; use a backup copy.
- Only `packages/mcp/src/bootstrap.ts` may import storage or core services in the MCP package.
- Each task follows failing test, implementation, passing test, commit.

### Task 1: Capture storage and rules

**Files:** create `packages/core/contracts/src/capture.ts`, `packages/storage/migrations/0009_memory_capture.sql`, `packages/storage/src/capture-store.ts`, `packages/core/memory/src/capture-service.ts`, and matching tests; modify `memory-repository.ts`, `db.test.ts`, and package index files.

**Produces:**
- `CaptureSchema`, `Capture`, `CaptureResult`, `MemoryProposal`, `ReviewList`, `ReviewDecision`, `CaptureStore`, `UNREVIEWED_TAG`
- `SqliteCaptureStore(db, embeddings, vectorSearchAvailable)`
- `CaptureService(memory, store, policy).process(capture, { taskId, outcomeId, harnessId })`

- [ ] Test every processing and review row, stale targets, rollback, and populated version 8 migration.
- [ ] Implement, run contracts, memory and storage tests, commit.

### Task 2: Outcome and delivery integration

**Files:** modify gateway types and `recordOutcome`, context item schema and compiler, MCP schema, server instructions, bootstrap; test in `packages/mcp/src/capture.test.ts`.

**Consumes:** `CaptureService.process` from Task 1.
**Produces:** required MCP `capture`; response `capture: CaptureResult[]`; delivered `unreviewed: true`.

- [ ] Test the wire contract, scope mismatch, private scopes, partial failure, retries and missing vectors.
- [ ] Implement, update existing outcome callers, run gateway, context and MCP tests, commit.

### Task 3: Review interface

**Files:** modify `cli.ts`, `bootstrap.ts`, `skills.ts`, `doctor.ts`; create `.agents/skills/brain-review/SKILL.md`; extend process and harness tests.

**Consumes:** `CaptureStore.listForReview` and `CaptureStore.decide` from Task 1.
**Produces:** `brain-mcp --review [db] [--json] [--accept=IDS] [--reject=IDS]` and `/brain-review`.

- [ ] Test the complete capture, review and delivery path with real processes.
- [ ] Implement, run MCP tests, commit.

### Task 4: Documentation and verification

- [ ] Update protocol, workflow policy, README, installer notes and smoke script.
- [ ] Run the full check, relevance gate, packaged installation smoke test, and an upgrade of a copied live database.
