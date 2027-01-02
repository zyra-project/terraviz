-- SPDX-License-Identifier: Apache-2.0
-- Copyright 2026 The Zyra Project

-- What a dataset's legend picture says, in words.
--
-- A legend is often only a picture, so neither a screen reader nor Orbit
-- can use it: the chat model read 4 of 10 such pictures wrong
-- (docs/ORBIT_EVERYWHERE_PLAN.md, "What the colors mean").
--
--   legend_description  TEXT: the publisher's words, at most 700
--                             characters, NULL when there are none.
--                             Cleared when `legend_ref` changes without
--                             new words, by an edit or an upload (the
--                             rule `image_alt` follows, 0033). A row's
--                             first picture keeps them. A picture that
--                             changes behind the same outside address
--                             is not noticed.
--
-- It travels to other nodes as the optional `legendDescription`, and is
-- the `description` of the STAC `legend` asset. Additive only: nullable,
-- no default, no backfill. No index, since nothing queries by it.

ALTER TABLE datasets ADD COLUMN legend_description TEXT;
