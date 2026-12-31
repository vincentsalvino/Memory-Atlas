# Code drift design

Status: implemented on `3-code-drift-flags`. Not yet evaluated on real tasks.

## Problem

A memory can be correct when saved and wrong after the code changes. Nothing in a
delivered memory shows this, so an agent may trust outdated knowledge.

## Approach

An agent can attach up to three anchors to a captured memory. An anchor is a file
path and a short exact quote the memory depends on. The server stores it only
after finding the quote in the file. On every `brain_context` delivery it looks
for the quote again:

| Finding | Delivered as |
| --- | --- |
| Quote present, ignoring whitespace | No flag |
| Quote absent | `drift: [{ path, status: "changed" }]` |
| File absent | `drift: [{ path, status: "missing" }]` |
| Repository absent, file over 2 MB, or unreadable | No flag |

Drift means "check this", not "this is false". Flagged memories are still
delivered with unchanged ranking.

This replaces the earlier plan of file hashes tied to the code index. Hashes flag
every unrelated edit, and no repository on this machine is indexed. Quotes need
no index, watcher or background job.

## Which checkout is checked

Anchors store the main checkout's path, resolved through Git for linked
worktrees. When `brain_context` receives a `repoRoot` in the same repository,
that checkout is used. Otherwise the main checkout is used. A `repoRoot` from
another repository is ignored.

## Resolving drift

The agent checks the current code, then proposes one of these through `capture`:

- `update` or `forget`, which wait for human review as before.
- `confirm`, when the memory still holds. It needs current quotes and replaces
  the anchors immediately. It never changes the memory's text or review state,
  and the change is audited. If any quote is absent, nothing changes.

`confirm` also adds anchors to an existing project memory that has none. An
accepted update uses its own anchors, or keeps the old ones if it has none.

`brain-mcp --review` lists drifted memories against each main checkout.

## Limits

- Memories without anchors are never flagged, including all existing ones.
- A quote can survive while the behavior around it changes.
- A moved file is reported as missing.
- `--merge-db` does not carry anchors.

## Safety

The server reads only regular files inside the repository, after resolving
symbolic links, and rejects network paths. Quotes are stored in the local
database, so agents must not quote secrets.

## Evaluation

After 30 real outcomes with capture enabled, report the share of new memories
with anchors, how many were flagged, and how many flags led to an update or
forget rather than a confirm. If most flags end in confirm, the quotes are too
fragile to be useful.
