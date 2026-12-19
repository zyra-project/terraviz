// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The shape of an asset reference the publisher API stores: `r2:<key>`
 * or an http(s) URL a client can safely write into markup. The write
 * validators (`functions/api/v1/_lib/validators.ts`) refuse any other,
 * and the publisher portal checks a field with the same functions, so
 * the form does not call ready what a save would refuse.
 *
 * Pure and dependency-free: the Functions, the portal and tests import
 * it.
 */

/** Whether a string holds a C0 control other than CR, LF and HT, or
 *  DEL. */
export function hasControlChars(s: string): boolean {
  // Disallow C0 controls except CR (\x0D), LF (\x0A), and HT
  // (\x09), plus DEL (\x7F). Written as explicit `\xHH` escapes
  // (rather than embedded raw control bytes) for two reasons:
  //   • CodeQL's "overly permissive regular expression range" rule
  //     can't always tell from raw bytes that a `\x00-\x08` span is
  //     intentional; spelling the bounds out hex-by-hex makes the
  //     classification obvious and silences alert #21.
  //   • A future editor that visualises the file with non-printables
  //     hidden won't accidentally widen the range.
  // eslint-disable-next-line no-control-regex
  return /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(s)
}

/** Whether a string parses as an http: or https: URL. */
export function looksLikeUrl(s: string): boolean {
  try {
    const u = new URL(s)
    return u.protocol === 'http:' || u.protocol === 'https:'
  } catch {
    return false
  }
}

/** An `r2:` key as every server and CLI path mints one
 *  (`datasets/<ULID>/…`): segments of letters, digits, `.`, `_` and
 *  `-`, none empty. `.` and `..` segments are refused separately. */
const R2_REF_KEY_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/

/** Characters refused in a stored ref because they could end the
 *  attribute or tag a client writes it into: whitespace, double quote,
 *  angle brackets, backtick and backslash. The serializer holds served
 *  links to the same set (`toServableLink`), so a ref that saves is a
 *  ref that is served; a single quote is allowed (a Wikimedia file name
 *  can carry one) and served percent-encoded. `| ^ { }` are allowed:
 *  real URLs carry them (an ERDDAP legend's
 *  `.vars=longitude|latitude|sst`), and none can break out of an
 *  escaped, quoted attribute. */
const NOT_IN_A_URL_RE = /[\s"<>`\\]/

/** Whether a value is an `r2:` reference or an http(s) URL a client can
 *  safely write into markup, within `maxLen` characters. */
export function isValidAssetRef(value: string, maxLen = 1024): boolean {
  if (value.length > maxLen || hasControlChars(value) || NOT_IN_A_URL_RE.test(value)) return false
  if (value.startsWith('r2:')) {
    const key = value.slice('r2:'.length)
    return R2_REF_KEY_RE.test(key) && !key.split('/').some(s => s === '.' || s === '..')
  }
  // A literal `http://` or `https://`: the URL parser repairs
  // `https:example.org/a.png`, which the served form would then drop.
  return /^https?:\/\//i.test(value) && looksLikeUrl(value)
}
