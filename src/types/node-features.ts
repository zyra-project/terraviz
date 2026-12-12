// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Per-node feature-toggle constants shared by the publisher API
 * (`functions/`) and the portal + public SPA (`src/`). Mirrors the
 * role `zyra-workflow-constants.ts` plays for the workflow pipeline:
 * one definition both sides of the wire agree on.
 *
 * A node operator can turn whole feature areas off (a datasets-only
 * node with no newsroom; a commentary-only node with no dataset
 * authoring). Every key defaults to ON — absence of a stored value,
 * an unknown key, or any read failure must resolve to "enabled" so
 * a partial write or a cache blip can never dark-launch an outage
 * (the worst failure mode is a disabled feature briefly reappearing).
 */

/**
 * The toggleable feature areas.
 *
 * - `events`    — the current-events pipeline: feed connectors,
 *                 review queue, ingestion, media suggestions, and
 *                 the public events/"In the news" reads.
 * - `blog`      — newsroom blog authoring + the public `/blog` pages.
 * - `hero`      — the "Right now" featured-hero surface.
 * - `tours`     — tour authoring + the public tours read.
 * - `workflows` — the Zyra workflow pipeline.
 * - `analytics` — the portal analytics dashboard (the nightly
 *                 rollup export is deliberately NOT gated, so
 *                 re-enabling leaves no archive gap).
 * - `feedback`  — the portal feedback review page, the public
 *                 feedback write endpoints, and in the public SPA the
 *                 Help panel's Feedback tab and Orbit's reply
 *                 ratings, which are hidden while it is off. The
 *                 endpoints still accept and discard a submission
 *                 then, for a page that missed the switch.
 * - `datasets`  — dataset AUTHORING only (portal pages + publisher
 *                 mutations); public catalog reads are never gated.
 * - `orbit`     — Orbit, the generative-AI docent: the chat panel and
 *                 every way into it in the public SPA, plus the edge
 *                 endpoints its chat and voice call
 *                 (`/api/chat/completions`, `/api/models`,
 *                 `/api/voice/*`; `/api/legend`, a plain image proxy,
 *                 is left alone). Off **hides** Orbit
 *                 rather than leaving it on its local keyword engine —
 *                 an operator turning generative AI off is deciding
 *                 visitors should not be offered a chat at all, and a
 *                 docent that answers from keywords alone still looks
 *                 like the AI one. Publisher-side drafting (blog
 *                 generate, events enrichment) is not covered: those
 *                 are authoring aids behind review, gated by their own
 *                 features. The `/orbit` character page carries no
 *                 model and is not gated either; only its Tools-menu
 *                 link is hidden.
 *
 *                 **Desktop follows the toggle, deliberately.** A
 *                 desktop build reads the node its `VITE_API_ORIGIN`
 *                 names (default: the flagship node), and hides Orbit
 *                 when that node says off — even though desktop Orbit
 *                 by default runs on the user's own provider (Ollama,
 *                 their own key, Apple Intelligence) rather than the
 *                 node's Workers AI. The desktop app is how a Science
 *                 On a Sphere kiosk runs, and that is where an
 *                 operator's "off" most needs to hold; a quota-only
 *                 reading of the toggle would leave it running there.
 */
export const FEATURE_KEYS = [
  'events',
  'blog',
  'hero',
  'tours',
  'workflows',
  'analytics',
  'feedback',
  'datasets',
  'orbit',
] as const

export type FeatureKey = (typeof FEATURE_KEYS)[number]

/** The effective toggle set — one boolean per feature, no gaps. */
export type FeatureMap = Record<FeatureKey, boolean>

/** Every feature ON — the state of a node that never saved toggles. */
export function defaultFeatures(): FeatureMap {
  const map = {} as Record<FeatureKey, boolean>
  for (const key of FEATURE_KEYS) map[key] = true
  return map
}

/**
 * Normalize an untrusted value (parsed `features_json`, a wire
 * payload, a PUT body) into a complete {@link FeatureMap}. Missing
 * keys and non-boolean values resolve to `true`; unknown keys are
 * dropped. Forward- and backward-compatible across deploys: an old
 * server ignores keys it doesn't know, a new server treats an old
 * row's missing keys as enabled.
 */
export function normalizeFeatures(raw: unknown): FeatureMap {
  const map = defaultFeatures()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return map
  const rec = raw as Record<string, unknown>
  for (const key of FEATURE_KEYS) {
    if (rec[key] === false) map[key] = false
  }
  return map
}
