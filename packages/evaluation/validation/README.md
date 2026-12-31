# Local Brain evidence runner

From the repository root, with dependencies installed:

```powershell
npm run validate:brain -- --db "C:\absolute\path\brain.db" --out "C:\absolute\path\new-results-directory"
```

The source opens read-only. SQLite's backup API includes committed WAL pages. Only isolated temporary databases are writable. The output directory must be new; earlier evidence is never overwritten. The cached `Xenova/all-MiniLM-L6-v2` model must already be installed; this command uses local-files-only loading and does not download it. Missing model/vector support makes validation incomplete.

Outputs: `results.json`, `RESULTS.md`, and `validation-tests.tap`. Correctness gates control the process exit code. Research-readiness findings are separate and can remain false while regression tests pass. Fixture labels are authored, require human review, and are not statistical or productivity evidence. Only fixture content is stored in test databases; live memory content is not exported in the report.

To run the new tests after building dependencies:

```powershell
node --test --test-isolation=none packages/evaluation/validation/evidence.test.mjs packages/evaluation/validation/isolation.test.mjs
```

They also run under `npm test --workspace=@brain/evaluation` and `npm run check`. The standard package suite includes the WAL snapshot regression in `src/pilot-harness.test.ts`. See `docs/architecture/BRAIN_EVIDENCE_PLAN.md` for rankings, acceptance checks, and the prospective A/B design.

An optional `--ab "C:\path\task-ab.jsonl"` ingests actual paired observations. Start with an empty file; do not populate it with guessed values. Each real arm has this shape (the numbers below describe schema only):

```json
{"taskId":"actual-task-id","arm":"with-brain","totalTokens":1200,"toolCalls":5,"testsPassed":true,"humanEdits":1,"elapsedMs":90000}
```

Add an independently executed `without-brain` row with the same `taskId`.
Preserve the task inputs, acceptance criteria, arm order, and review evidence.
Set `tokenBasis` to `model-reported` when the values come from the model provider.
The runner accepts older files with an unspecified basis and rejects comparisons
that mix bases.

## Local scripted pilot and workflow check

Build the MCP workspace and its dependencies with `npm run build` first. The
pilot uses `rg`, the cached embedding model, and a temporary backup of the
explicit source database. It runs three source-verification tasks from this
repo through both arms and saves measurements without exporting memory text.

```powershell
node packages/evaluation/validation/scripted-pilot.mjs data/brain.db .validation/new-pilot
npm run validate:brain -- --db data/brain.db --out .validation/new-audit --ab .validation/new-pilot/task-ab.jsonl --task-id YOUR_REAL_TASK_ID
```

The pilot counts elapsed script time and estimated serialized tool and answer
payload tokens. Model-provider token usage requires separate agent sessions.
The optional `--task-id` fails the audit if the supplied task lacks a context
delivery or an outcome linked to one of its exact delivery IDs. The report shows
judged memory coverage for that task. An unjudged item can reflect uncertainty.

After building storage and evaluation, run the relevance comparison using the
existing calibration cases and a separate set of 20 holdout queries.

```powershell
node packages/evaluation/validation/relevance.mjs
```

The comparison checks recall at five, empty results for unrelated queries,
and scope isolation with the cached model.

## Paired tasks with a real agent

`paired-tasks.mjs` answers whether Brain helps: it gives Claude Code the same
task twice, once with Brain and once without, and scores both with tests the
agent never sees. **It spends real model usage**: two runs per task, each limited
by `--max-usd`.

```powershell
npm run build
node packages/evaluation/validation/paired-tasks.mjs --tasks tasks.json --db data/brain.db --out .validation/pairs-1 --model MODEL --max-usd 2
```

Each entry in `tasks.json` describes finished work from a real repository:

```json
[{
  "id": "short-name",
  "repo": "C:/path/to/repo",
  "base": "commit before the work",
  "solution": "commit with the work and its tests",
  "project": "brain-project-scope-id",
  "prompt": "The request as you would have written it before the work.",
  "setup": "npm ci",
  "hiddenFiles": ["test/feature.test.js"],
  "test": "node --test test/feature.test.js",
  "allow": ["Bash(npm test:*)"],
  "timeoutMinutes": 30
}]
```

`setup`, `allow` and `timeoutMinutes` are optional. `setup` and `test` run as
shell commands, so only use task files you trust.

What keeps the comparison fair:

- The hidden tests must fail on `base` and pass on `solution`, or the task is
  skipped before any agent runs.
- Both arms start from an export of `base` without Git history, in random order.
- Brain works on a snapshot rewound to the base commit date: newer memories,
  later edits and later feedback are removed. The source database is not changed.
- Neither arm loads personal settings, plugins or other MCP servers. Commands
  not in `allow` are denied, except ones Claude Code treats as read-only.

Results go to `task-ab.jsonl` (accepted by `--ab`), `summary.json`, and one
transcript and patch per run in `logs`. These contain your code; keep them local.
`totalTokens` includes cached input, which costs much less than new input, so
read it next to `costUsd` in `summary.json`.

`decision` applies the stop rule fixed before any pair was run. It stays
`not-enough-pairs` below 20 pairs. Then `continue` means Brain solved more tasks,
or as many with fewer tokens; anything else is `freeze`. Twenty pairs can still
be decided by luck, so read the patches before acting on a close result.

Choose tasks before looking at what Brain knows about them, and write prompts
without details that only the solution reveals. A temporary folder is not a
sandbox: the agent could still read other files on this computer.
