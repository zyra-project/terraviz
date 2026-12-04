// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Shared helpers for the Orbit voice Pages Functions
 * (`/api/voice/transcribe`, `/api/voice/synthesize`).
 *
 * Mirrors the CORS / origin / rate-limit posture of
 * `functions/api/chat/completions.ts`, and adds the `KILL_VOICE`
 * kill switch from the voice plan's §8 decision 4. All voice
 * inference runs on the same Workers AI `AI` binding the chat proxy
 * uses — no external key. See docs/ORBIT_VOICE_PLAN.md §3, §7.
 */

import type { OrbitGateEnv } from '../_lib/orbit-gate'

/** Workers AI binding (subset we use), plus the catalog bindings the
 *  per-node `orbit` gate reads (`_lib/orbit-gate.ts`). */
export interface VoiceEnv extends OrbitGateEnv {
  AI?: {
    run(
      model: string,
      inputs: Record<string, unknown>,
      options?: { returnRawResponse?: boolean },
    ): Promise<Response | ReadableStream | Record<string, unknown>>
  }
  /** Server-side kill switch. Any deny value disables voice edge inference. */
  KILL_VOICE?: string
}

// Workers AI model IDs (docs/ORBIT_VOICE_PLAN.md §3).
export const STT_MODEL = '@cf/openai/whisper-large-v3-turbo'
export const TTS_MODELS = {
  // MeloTTS is the default — ~10× cheaper than Aura (§8 decision 3).
  melotts: '@cf/myshell-ai/melotts',
  aura: '@cf/deepgram/aura-1',
} as const
export type TtsModelKey = keyof typeof TTS_MODELS

// Request caps.
export const MAX_AUDIO_BYTES = 10 * 1024 * 1024 // 10 MB of captured audio
export const MAX_TTS_CHARS = 2000               // one reply's worth of text
/** The whole synthesize request, counted while it is read: `MAX_TTS_CHARS`
 *  at six bytes each (a `\uXXXX` escape in JSON), plus `lang` and `model`. */
export const MAX_TTS_BODY_BYTES = 16 * 1024

// --- Kill switch ---

const KILL_DENY_VALUES = new Set(['1', 'true', 'on', 'yes', 'disabled'])

/** True when `KILL_VOICE` is set to a deny value — voice edge inference off. */
export function isVoiceKilled(env: VoiceEnv): boolean {
  const v = env.KILL_VOICE?.trim().toLowerCase()
  return !!v && KILL_DENY_VALUES.has(v)
}

// --- CORS / origin (same posture as the chat proxy) ---

const ALLOWED_ORIGINS = new Set([
  'http://localhost:5173',
  'http://localhost:4173',
])

export function isAllowedOrigin(origin: string | null, requestUrl: string): boolean {
  if (!origin) return false
  if (ALLOWED_ORIGINS.has(origin)) return true
  try {
    return origin === new URL(requestUrl).origin
  } catch {
    return false
  }
}

export function corsHeaders(origin?: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Vary': 'Origin',
  }
  if (origin) headers['Access-Control-Allow-Origin'] = origin
  return headers
}

/** `{ error, code }` JSON with CORS headers — uniform error shape. */
export function voiceError(
  message: string,
  status: number,
  cors: Record<string, string>,
  code?: string,
): Response {
  return new Response(JSON.stringify({ error: message, code }), {
    status,
    headers: { ...cors, 'Content-Type': 'application/json' },
  })
}

// --- Rate limiting (in-memory, per-isolate) — the practical per-caller cap ---
// Moved to `../_lib/client-rate-key.ts` when the chat route needed the
// same limiter; re-exported so the voice routes and their tests are
// unchanged.
export { RATE_MAP_MAX, RATE_WINDOW_MS, makeRateLimiter } from '../_lib/client-rate-key'

// --- base64 (chunked, stack-safe) ---

/** A `Uint8Array` is encoded as the bytes it views, not its whole
 *  backing buffer, so a view into a larger buffer is safe to pass. */
export function arrayBufferToBase64(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf)
  const parts: string[] = []
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + chunk)))
  }
  return btoa(parts.join(''))
}
