-- Quotes from repository files that a memory depends on. Missing quotes mean the memory may be outdated.
CREATE TABLE memory_anchors (
  memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  -- Main checkout root, so linked worktrees share one identity.
  repository TEXT NOT NULL,
  path TEXT NOT NULL,
  quote TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (memory_id, repository, path, quote)
);

ALTER TABLE memory_proposals ADD COLUMN anchors TEXT NULL;
