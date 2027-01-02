-- SPDX-License-Identifier: Apache-2.0
-- Copyright 2026 The Zyra Project

-- 0065_chat_daily_usage.sql — what each group of addresses has spent on
-- Orbit's chat today, so one caller cannot use up the node's whole day
-- of Workers AI (functions/api/_lib/chat-daily-cap.ts).
--
-- bucket is a number from 0 to 4095 that about a million IPv4 addresses
-- share, and it is drawn again each day. No address is stored. Someone
-- with this table and the node's PREVIEW_SIGNING_KEY (or this table alone,
-- on a node without that key) can check whether a known address's bucket
-- was used, but not prove that address used it. Rows from earlier days
-- are deleted as new ones are written.
--
-- neurons is an estimate made before the model runs, in the unit
-- Cloudflare bills. Additive only: without this table the chat works as
-- before, with no daily cap.
CREATE TABLE chat_daily_usage (
  day      TEXT NOT NULL,
  bucket   INTEGER NOT NULL,
  neurons  INTEGER NOT NULL,
  PRIMARY KEY (day, bucket)
);
