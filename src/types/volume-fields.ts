// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Write rules for a dataset's volume columns that the publisher API
 * (`validateVolumeFields` in `functions/api/v1/_lib/validators.ts`) and
 * the publisher portal's 3D volume step (`src/ui/publisher/components/
 * volume-section.ts`) both apply, so the form does not call ready what
 * a save would refuse. What a reader takes is `volume-wire.ts`'s; these
 * are the node's stricter rules for what it stores.
 *
 * Pure and dependency-free beyond its sibling types: the Functions,
 * the portal and tests import it.
 */

import { isValidAssetRef } from './asset-ref'
import type { VolumeLayout } from './volume-layout'
import { isAtlasLink } from './volume-wire'

/** Longest `volume_ref` stored, as for every other ref column. An
 *  `r2:` ref resolves to the public base and the key, and a `url:` one
 *  to its URL, both well inside the atlas link's own cap
 *  (`VOLUME_ATLAS_LINK_MAX_CHARS`, 2,048). */
export const VOLUME_REF_MAX_CHARS = 1024

/**
 * Whether a value is a `volume_ref` this node stores: `r2:<key>` under
 * `isValidAssetRef`'s key rules, or `url:` and an atlas link
 * (`isAtlasLink`), each naming an HLS master playlist (`.m3u8`), the
 * only atlas there is (`docs/protocol/VOLUME.md` §The atlas). Another
 * scheme, a `vimeo:` or `stream:` above all, delivers an ABR ladder,
 * and a different rung moves every tile.
 *
 * A `url:` link with a user name or password is refused, though a
 * reader takes one: `https://node.example@elsewhere.example/a.m3u8`
 * reads as one host and loads from another, which is a trap for
 * whoever reviews the draft, and credentials have no place in a link
 * served to every reader. `http:` stays allowed, as for every other
 * ref, since a node on a local network serves over it.
 */
export function isVolumeRef(value: string): boolean {
  if (value.length > VOLUME_REF_MAX_CHARS) return false
  if (value.startsWith('r2:')) return isValidAssetRef(value) && /\.m3u8$/i.test(value)
  if (value.startsWith('url:')) return isAtlasLinkWithoutUserinfo(value.slice('url:'.length))
  return false
}

/** An atlas link (`isAtlasLink`) with no user name or password: what
 *  the portal will show a publisher as a link. */
export function isAtlasLinkWithoutUserinfo(link: unknown): link is string {
  if (!isAtlasLink(link)) return false
  const url = new URL(link)
  return url.username === '' && url.password === ''
}

/** The layout's optional members the parser drops when they are
 *  malformed rather than refusing the layout (`parseVolumeLayout`). */
export const DROPPABLE_LAYOUT_MEMBERS = ['surfaceTile', 'pressure', 'nearSurface', 'defaultExaggeration'] as const

export type DroppableLayoutMember = (typeof DROPPABLE_LAYOUT_MEMBERS)[number]

/**
 * The optional members `text` gives that its parse, `parsed`, dropped as
 * malformed. A volume saved with one would publish without what its
 * producer sent, and nobody would be told, so the node refuses it. A
 * member given as `null` counts as absent, as JSON writers use it.
 */
export function droppedLayoutMembers(text: string, parsed: VolumeLayout): DroppableLayoutMember[] {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return []
  }
  if (typeof raw !== 'object' || raw === null) return []
  const members = raw as Record<string, unknown>
  return DROPPABLE_LAYOUT_MEMBERS.filter(m => members[m] != null && parsed[m] === undefined)
}
