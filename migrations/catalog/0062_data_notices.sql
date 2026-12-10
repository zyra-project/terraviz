-- SPDX-License-Identifier: Apache-2.0
-- Copyright 2026 The Zyra Project

-- 0062_data_notices.sql — operator data notices (#547).
--
-- A node keeps a small library of named notices ("RESEARCH PURPOSES
-- ONLY" and its paragraph), and each dataset refers to one of them or
-- to none. Plan: docs/DATA_DISCLAIMER_PLAN.md. Shape and bounds:
-- src/types/data-notice.ts (label <= 40, text <= 600, one paragraph,
-- lang a BCP 47 tag, icon research | notice | info).
--
-- A reference, never a copy: rewording a notice changes every dataset
-- that uses it, and a notice in use cannot be deleted from under them
-- (the foreign key; the route answers 409 notice_in_use).
--
-- Additive only, and inert until an admin creates a notice: an empty
-- library puts nothing on any wire record or screen. No backfill.
--
-- Columns are commented above their lines, never after them: SQLite's
-- ALTER ... ADD COLUMN splices a new column onto the last column-def
-- line of the stored CREATE TABLE text, and a trailing comment would
-- then read as if it documented the appended column (see 0028).

-- The library. `label` is unique ignoring case, because with several
-- notices the label is what tells them apart on screen. (SQLite's
-- lower() folds ASCII only, so "É" and "é" are distinct here; the
-- route compares the same way the index does.) `is_default` marks the
-- one entry the dataset form preselects, and the one an undecided
-- dataset shows when node_settings.data_notice_undecided is 'default';
-- the partial unique index allows at most one. Each write is recorded
-- in audit_events with the previous and new text.
CREATE TABLE data_notices (
  id          TEXT PRIMARY KEY,
  label       TEXT NOT NULL,
  text        TEXT NOT NULL,
  lang        TEXT NOT NULL DEFAULT 'en',
  icon        TEXT NOT NULL DEFAULT 'notice',
  is_default  INTEGER NOT NULL DEFAULT 0,
  created_by  TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  updated_by  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  FOREIGN KEY (created_by) REFERENCES publishers(id),
  FOREIGN KEY (updated_by) REFERENCES publishers(id)
);

CREATE UNIQUE INDEX idx_data_notices_label ON data_notices(lower(label));
CREATE UNIQUE INDEX idx_data_notices_default ON data_notices(is_default) WHERE is_default = 1;

-- The assignment. data_notice_id set means that notice. NULL with
-- data_notice_decided_at set means an explicit "No notice". NULL with
-- no decision means nobody has decided, which is what every existing
-- row reads: the portal's worklist, and what the node's undecided
-- option resolves. data_notice_decided_by records who chose. None of
-- the three ever reaches the wire; only the resolved notice does.
ALTER TABLE datasets ADD COLUMN data_notice_id TEXT REFERENCES data_notices(id);
ALTER TABLE datasets ADD COLUMN data_notice_decided_at TEXT;
ALTER TABLE datasets ADD COLUMN data_notice_decided_by TEXT REFERENCES publishers(id);

-- Serves the usage counts, the touch on a rewording, and the
-- foreign-key check when a notice is deleted.
CREATE INDEX idx_datasets_data_notice ON datasets(data_notice_id);

-- The node's two choices, beside embed_policy_json (0057) rather than
-- in features_json, because feature toggles fail open to "on" and
-- these must default to the plan's behaviour when unset.
--
-- data_notice_undecided: 'none' | 'default'. NULL reads as 'none': an
-- undecided dataset shows nothing. 'default' shows the library's
-- default notice on it, which also satisfies the publish rule.
--
-- data_notice_output: 'allow' | 'refuse'. NULL reads as 'allow'.
-- 'refuse' keeps datasets with a notice off the public output page
-- and the Second Life exhibit (Phase 1d).
ALTER TABLE node_settings ADD COLUMN data_notice_undecided TEXT;
ALTER TABLE node_settings ADD COLUMN data_notice_output TEXT;
