// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Read a body into memory up to `limit` bytes, or return null if it
 * runs past. For a route whose input or upstream is not trusted to be
 * small: `Content-Length` can be absent (a chunked body) or wrong, so
 * a check on the header alone does not bound what is read. Cancels the
 * stream as soon as the limit is passed rather than draining it.
 *
 * Used by `/api/legend` (an upstream image) and, for request bodies,
 * `/api/chat/completions`, the two feedback routes and the two voice
 * routes. The result is a fresh buffer holding exactly the body.
 */
export async function readBounded(
  body: ReadableStream<Uint8Array> | null,
  limit: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!body) return new Uint8Array(new ArrayBuffer(0))
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > limit) {
      await reader.cancel().catch(() => {})
      return null
    }
    chunks.push(value)
  }
  const out = new Uint8Array(new ArrayBuffer(total))
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}
