# Memory capture design

Status: approved 2026-12-31, implemented on `feat/memory-capture`. Evaluation pending.

## Problem

Agents report results but rarely save what they learned. In December 2026 the
local database recorded 60 task outcomes and 4 new memories. Outcome notes hold
some of that knowledge, but `brain_context` does not search them. The existing
instructions already ask agents to save durable knowledge, so more wording is
unlikely to be enough.

## Goals

- Every outcome states what was learned, or that nothing durable was.
- New project knowledge is usable without waiting for review.
- An agent proposal never changes or removes an existing memory without approval.
- The same flow works in Codex, Antigravity and Claude Code.

Out of scope: transcript reading, session hooks, an additional model, visualizer
changes, and automatic promotion of unreviewed memories.

## Capture contract

`brain_record_outcome` gains a required `capture` field at the MCP boundary. It
takes one of two forms:

```json
{ "nothingDurable": "Renamed labels only; no new convention." }
```

```json
{
  "scope": { "kind": "project", "id": "my-app" },
  "proposals": [
    { "action": "new", "type": "constraint", "content": "...", "reason": "..." },
    { "action": "update", "memoryId": "...", "content": "...", "reason": "..." },
    { "action": "forget", "memoryId": "...", "reason": "..." }
  ]
}
```

- The object is flat, with cross-field rules checked on the server, because some
  MCP hosts handle nested union schemas poorly.
- One to three proposals per outcome. `reason` is always required.
- Scope must be a project. Global and session scopes are rejected.
- When `contextId` is supplied, the scope must match that delivery's scope or
  the caller's private scope for the same project.
- Existing private-scope authorization applies.
- Tool text tells agents not to include secrets, task status, or facts readable
  from current code.

The field is required only in the MCP schema. Internal `Gateway` callers may omit
it, and historical outcomes remain valid.

## Processing

A malformed request fails validation before anything is written. After that, the
outcome is recorded first and each proposal is processed independently. A failed
proposal never removes the outcome or blocks the others.

| Proposal | Condition | Result |
| --- | --- | --- |
| `new` | Same content is already active in the project | `already_saved` |
| `new` | Near-duplicate in the same project | `pending` update of that memory |
| `new` | Otherwise | `saved`, tagged `unreviewed`, confidence 0.3 |
| `update`, `forget` | Active memory in the same project | `pending` |
| `update`, `forget` | Global, archived, missing, or native-mirrored target | `rejected` with a reason |

Native mirrors are rejected because their source file is authoritative; the next
sync would undo the change.

Near-duplicates use the existing `isNearDuplicate` rule: absolute cosine
similarity plus lexical containment. Earlier evaluation removed cosine-only
matching, and normalized search scores are unsuitable because they are relative
to one result set. If vectors are unavailable, only the exact-content check runs
and the memory is saved.

Repeating a call must not create a second copy of a pending proposal: the same
action, target and content returns the existing proposal.

The response keeps its current outcome fields and adds `capture`, a list of
`{ status, memoryId?, proposalId?, reason? }` in proposal order.

## Delivery

Ranking uses confidence only to break ties, so low confidence alone does not warn
an agent. Delivered context items gain `unreviewed: true` when the memory carries
the tag. The field is omitted otherwise. The protocol tells agents to verify such
items against current code before using them.

## Review

`brain-mcp --review` is the only interface that decides proposals:

- `--review` lists pending changes with current and proposed text, followed by
  unreviewed memories. `--json` returns the same data for skills.
- `--review --accept=ID,ID --reject=ID,ID` applies decisions to proposals or
  unreviewed memories.

| Item | Accept | Reject |
| --- | --- | --- |
| Unreviewed memory | Remove the tag, set confidence 0.7 | Archive |
| Pending update | Create a new version with `supersedes`, archive the old one | Close the proposal |
| Pending forget | Archive the memory | Close the proposal |

Each decision and its audit records commit in one transaction. A new version
keeps the old memory's type, scope, domain and tags. Embedding follows the
commit, as in existing writes. If the target changed after the proposal was made,
the decision fails as `stale` and changes nothing.

A `/brain-review` skill runs the list command, shows it to the user, and passes on
only the IDs the user chose. `--install-skills` installs it with the existing
skills.

This is a guardrail, not an access control. `brain_update` and `brain_forget`
remain available for changes the user explicitly requests, and an agent with
shell access can run the CLI. The protocol states that agent-initiated changes
must use `capture`.

## Storage

Migration `0009_memory_capture.sql` is additive:

- `memory_proposals`: id, created time, action, target memory, target
  `updated_at` when proposed, proposed content, reason, scope, task, outcome,
  harness, status (`pending`, `accepted`, `rejected`), decided time.
- `outcome_events.capture`: nullable JSON with the submitted form and each
  result. Null means the outcome predates capture or came from an internal caller.

`--merge-db` does not carry proposals between databases. Decide pending proposals
in the source database before merging it.

## Components

| Location | Responsibility |
| --- | --- |
| `core/contracts` | Capture, proposal and result schemas; repository interface |
| `storage` | Migration, proposal repository, absolute nearest-match lookup, transactional decisions |
| `core/memory` | Capture rules in the processing table |
| `gateway` | Authorization, outcome-first ordering, `unreviewed` on delivery |
| `mcp` | Required schema field, review CLI, skill installation |
| Agent docs | Protocol, workflow policy, server instructions |

## Tests

- Each row of the processing and review tables.
- An outcome survives a failed proposal.
- A pending update or forget leaves the target and its retrieval unchanged.
- Cross-project targets, other harnesses' private scopes and scope mismatches
  are refused.
- A stale target changes nothing. A failure during a decision rolls back fully.
- A repeated call creates no duplicate memory or proposal.
- Capture works with vector search unavailable.
- Migration from a populated version 8 database preserves all rows.
- An MCP process test covers capture, delivery with `unreviewed`, review, and
  delivery of the accepted version.

## Evaluation

Review after 30 outcomes from real tasks:

- Share of outcomes with proposals, and of those stating nothing durable.
- Useful rate of captured memories, reported with the number rated.
- Pending proposals and unreviewed memories older than 14 days.

If fewer than half of rated captured memories are useful, new memories switch to
requiring approval before delivery. With fewer than 10 rated, keep collecting
before deciding.

## Rollout

Older installations refuse to open a database with an unknown migration. The first
upgraded client to start therefore blocks every client still on an older version
from the shared database. Update all clients together, then reconnect them.

The existing upgrade path backs up the database before migrating. Rolling back
means closing all clients, restoring that backup and reinstalling the old version;
anything written after the upgrade is lost. A package downgrade alone is not
sufficient.
