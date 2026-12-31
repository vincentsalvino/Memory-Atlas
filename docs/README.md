# Documentation

Start with the [project README](../README.md) for setup and commands, or
[CONTRIBUTING.md](../CONTRIBUTING.md) for package rules and validation.

## Architecture

- [Architecture](architecture/ARCHITECTURE.md): system boundaries and design direction.
- [Blueprint](architecture/BLUEPRINT.md): long-term capabilities and phases.
- [Architecture review](architecture/ARCHITECTURE_REVIEW.md): design rationale and risks.
- [Merge matrix](architecture/MERGE_MATRIX.md): predecessor component decisions.
- [Visualizer architecture](architecture/VISUALIZER_ARCHITECTURE.md): read-only inspection UI.
- [Direction and validation plan](architecture/BRAIN_EVIDENCE_PLAN.md): evidence harness, relevance calibration, and ranked next capabilities.
- [Shared harness memory and usage observability](architecture/ENHANCEMENT_PLAN.md): harness scopes, runtime flags, and usage telemetry plan.
- [Session continuity plan](architecture/SESSION_CONTINUITY_PLAN.md): inspector resize fix, session leases, subscribed libraries, and cross-harness handoff design.
- [Code drift design](architecture/CODE_DRIFT_DESIGN.md): code quotes on memories and flags when that code changes.
- [Memory capture design](architecture/MEMORY_CAPTURE_DESIGN.md): outcome-time capture, unreviewed memories, and review flow.
- [Token and cost research](architecture/TOKEN_COST_RESEARCH.md): primary-source payload budgeting, prompt caching, and tool-loading evidence.

The architecture documents include proposed and deferred capabilities. Check the
current implementation and archived phase findings when assessing what ships.

## Agent integration

- [Updates, migration backups and memory merging](agent-integration/UPDATES_AND_MERGING.md)

- [Harness setup, private project memory and usage tracking](agent-integration/HARNESS_SETUP.md)

- [Client setup and portable instructions](agent-integration/CLIENT_SETUP.md)
- [Agent protocol](agent-integration/AGENT_BRAIN_PROTOCOL.md): client-independent tool contract.
- [Workflow policy](agent-integration/BRAIN_WORKFLOW_POLICY.md): preflight, feedback, and outcomes.
- [Integration specification](agent-integration/AGENT_INTEGRATION_V1_SPEC.md).
- [Integration findings](agent-integration/AGENT_INTEGRATION_FINDINGS.md).
- [Integration report](agent-integration/AGENT_INTEGRATION_V1_REPORT.md).
- [Corpus hygiene](agent-integration/BRAIN_CORPUS_HYGIENE.md): provenance and database isolation.

## Historical material

Completed phase specifications, experiment reports, predecessor audits, and
implementation plans live in the [archive](archive/README.md). They retain the
evidence behind earlier decisions; they are not the current setup guide.
