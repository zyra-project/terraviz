-- SPDX-License-Identifier: Apache-2.0
-- Copyright 2026 The Zyra Project

-- 0064_orbit_places.sql — the places outside this site that may use
-- this node's Orbit, and what each has spent today.
--
-- Plan: docs/ORBIT_EVERYWHERE_PLAN.md. Shape and bounds:
-- src/types/orbit-places.ts. The public POST /api/v1/orbit/ask answers
-- only a caller listed here, so an empty table (what every node has
-- after this migration) means nobody outside the site can ask.
--
-- Additive only, and inert until an admin adds a place.

-- kind 'site' is a website with no server of its own, recognized by the
-- Origin its visitors' browsers send: origin is set, key_hash is NULL.
-- kind 'key' is a server or an in-world script that sends a key:
-- key_hash is the SHA-256 (hex) of it, and key_hint its last four
-- characters, so an admin can tell two keys apart. The key itself is
-- shown once and never stored.
--
-- daily_limit and orbit_usage.neurons are Workers AI neurons, the unit
-- Cloudflare bills and the free plan is counted in.
CREATE TABLE orbit_places (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('site', 'key')),
  origin          TEXT,
  key_hash        TEXT,
  key_hint        TEXT,
  daily_limit     INTEGER NOT NULL,
  enabled         INTEGER NOT NULL DEFAULT 1,
  created_by      TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  updated_by      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  FOREIGN KEY (created_by) REFERENCES publishers(id),
  FOREIGN KEY (updated_by) REFERENCES publishers(id)
);

-- Two places with one address or one key could not be told apart. NULLs
-- are distinct in a SQLite unique index, so the other kind is unaffected.
CREATE UNIQUE INDEX idx_orbit_places_name ON orbit_places(lower(name));
CREATE UNIQUE INDEX idx_orbit_places_origin ON orbit_places(origin);
CREATE UNIQUE INDEX idx_orbit_places_key_hash ON orbit_places(key_hash);

-- One row per place per UTC day, the day Cloudflare's allowance resets
-- on. Two counts and nothing about who asked or what.
CREATE TABLE orbit_usage (
  place_id   TEXT NOT NULL,
  day        TEXT NOT NULL,
  neurons    INTEGER NOT NULL DEFAULT 0,
  questions  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (place_id, day),
  FOREIGN KEY (place_id) REFERENCES orbit_places(id) ON DELETE CASCADE
);
