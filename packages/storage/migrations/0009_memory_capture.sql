-- NULL means the outcome predates capture or came from an internal caller.
ALTER TABLE outcome_events ADD COLUMN capture TEXT NULL;

CREATE TABLE memory_proposals (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('update','forget')),
  memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  -- Detects a target edited after the proposal, which must not be overwritten.
  memory_updated_at TEXT NOT NULL,
  content TEXT NULL,
  reason TEXT NOT NULL,
  scope_kind TEXT NOT NULL,
  scope_id TEXT NULL,
  task_id TEXT NOT NULL,
  outcome_id TEXT NOT NULL REFERENCES outcome_events(id),
  harness_id TEXT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','accepted','rejected')),
  decided_at TEXT NULL,
  CHECK((action = 'update') = (content IS NOT NULL))
);
CREATE UNIQUE INDEX memory_proposals_pending
  ON memory_proposals(action, memory_id, ifnull(content, '')) WHERE status = 'pending';
