// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * What the transcode needs from a dataset to encode its volume atlas,
 * and the refusals when the dataset cannot give it
 * (`docs/VOLUMETRIC_PHASE4_PLAN.md` §4b, `docs/VOLUMETRIC_DATA_PLAN.md`
 * §Transport). The publisher API checks an atlas upload with it when the
 * upload is minted, when it completes and when its encode lands, and the
 * transcode runner plans its encode with it, so the two cannot disagree
 * about what an upload may be.
 *
 * An atlas is a grayscale PNG sequence, `framesPerStep` frames to a
 * timestep, encoded the way a data-encoded companion is (one rung,
 * nearest-neighbour, untagged range) with three changes: the rung is the
 * layout's frame, the input rate is `playbackFps × framesPerStep`, and
 * when a timestep spans more than one frame every timestep starts on a
 * keyframe. Each atlas frame is then held `30 / (playbackFps ×
 * framesPerStep)` output frames, so the atlas and its companion last
 * equally long when the atlas has `framesPerStep` frames for each of
 * the companion's.
 *
 * Pure and dependency-free beyond its sibling types, like
 * `volume-layout.ts`: the publisher API, the runner and tests import it.
 */

import { parseVolumeLayout } from './volume-layout'
import { DATA_VIDEO_OUTPUT_FPS, volumeHeldCopies } from './volume-wire'

/** An atlas is a PNG sequence: lossless, so a luma code reaches the
 *  encoder as the producer wrote it. */
export const VOLUME_ATLAS_MIME = 'image/png'
export const VOLUME_ATLAS_EXTENSION = 'png'

/** The first eight bytes of every PNG. */
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

/**
 * Why a PNG's header does not make it an atlas frame of `plan`, or null.
 * Reads the signature and the IHDR chunk (the first 26 bytes): an atlas
 * frame is an 8-bit grayscale PNG of exactly the layout's frame. A
 * different size would be rescaled by the encode's scaler, moving every
 * tile; a colour frame would have its luma recomputed from RGB on the
 * way into YUV, changing the codes the levels and the header blocks
 * are made of. The transcode checks every frame it downloads with it,
 * and the dispatch runner every frame before it uploads one, so a run
 * cannot upload frames the encode will refuse.
 */
export function atlasPngProblem(
  header: Uint8Array,
  plan: Readonly<{ width: number; height: number }>,
): string | null {
  if (header.length < 26 || PNG_SIGNATURE.some((b, i) => header[i] !== b)) return 'is not a PNG'
  if (String.fromCharCode(header[12], header[13], header[14], header[15]) !== 'IHDR') return 'has no IHDR chunk first'
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength)
  const width = view.getUint32(16)
  const height = view.getUint32(20)
  const bitDepth = header[24]
  const colourType = header[25]
  if (width !== plan.width || height !== plan.height) {
    return `is ${width}x${height}, not the layout's ${plan.width}x${plan.height}`
  }
  if (colourType !== 0 || bitDepth !== 8) {
    return `is PNG colour type ${colourType} at ${bitDepth} bits, not 8-bit grayscale (colour type 0)`
  }
  return null
}

/**
 * The frame shapes the transcode encodes: H.264 at 4096×2048 only, the
 * first dataset's (decided 14 December 2026). 8192×4096 is a measured
 * shape (`MEASURED_FRAME_SHAPES`) that waits on HEVC delivery
 * (`docs/DATA_ENCODED_RESOLUTION_PLAN.md`); until then such an atlas is
 * encoded by its producer and given as `volume_ref` and `volume_codec`.
 */
export const TRANSCODED_ATLAS_SHAPES: ReadonlyArray<Readonly<{ width: number; height: number }>> = [
  { width: 4096, height: 2048 },
]

/**
 * The longest atlas encode planned, in output frames at 30 fps (20
 * minutes of playback). The runner has 90 minutes for the encode and the
 * decode check after it; a 4096×2048 encode at CRF 12, preset slow, ran
 * at about 22 frames a second on 4 cores with held copies, so this
 * leaves room for distinct frames, which cost more. Refused at the mint,
 * rather than found by a run that times out.
 */
export const MAX_ATLAS_OUTPUT_FRAMES = 36_000

/** How the transcode encodes one atlas. */
export interface AtlasEncodePlan {
  /** The layout's frame, which the encode keeps: never a ladder, never
   *  rescaled, since a different size moves every tile. */
  width: number
  height: number
  framesPerStep: number
  /** The dataset's `playback_fps`, or 30 when it has none. */
  playbackFps: number
  /** The image sequence's input rate: `playbackFps × framesPerStep`. */
  inputFps: number
  /** Output frames each atlas frame is held for at 30 fps. */
  heldCopies: number
  /** Output frames per timestep, `30 / playbackFps`, when a timestep
   *  spans several frames: a keyframe goes on the first of each, so a
   *  seek to any timestep decodes from its own start. Null when it is
   *  one frame, which needs none. */
  keyframeInterval: number | null
  /** Atlas frames over `framesPerStep`. */
  timesteps: number
}

/** A refusal, in the publisher API's `errors` shape. */
export interface AtlasProblem {
  field: string
  code: string
  message: string
}

/** What the plan reads from the dataset. */
export interface AtlasPlanInput {
  /** The stored `volume_layout`. */
  volumeLayout: string | null | undefined
  /** The stored `playback_fps`. */
  playbackFps: number | null | undefined
  /** The atlas's frame count. */
  atlasFrames: number
  /** The 2D companion's frame count, when it is known (its data came
   *  from an image sequence through this node's transcode); null skips
   *  the duration rule. */
  companionFrames: number | null
}

/**
 * Plan the encode of an atlas of `atlasFrames` frames for a dataset, or
 * say every reason it cannot be encoded. A missing or unreadable layout
 * is the only problem reported alone, since every other rule reads it.
 */
export function planAtlasEncode(
  input: AtlasPlanInput,
): { ok: true; plan: AtlasEncodePlan } | { ok: false; problems: AtlasProblem[] } {
  if (input.volumeLayout == null || input.volumeLayout === '') {
    return {
      ok: false,
      problems: [{
        field: 'volume_layout',
        code: 'required',
        message:
          "Save the volume's layout (volume_layout) before uploading its atlas: the transcode reads the " +
          'frame size and the frames per timestep from it.',
      }],
    }
  }
  const layout = parseVolumeLayout(input.volumeLayout)
  if (!layout) {
    return {
      ok: false,
      problems: [{
        field: 'volume_layout',
        code: 'invalid_value',
        message: "volume_layout does not parse as a volume layout, so the atlas cannot be planned. Fix it first.",
      }],
    }
  }

  const problems: AtlasProblem[] = []
  const { width, height } = layout.frame
  if (!TRANSCODED_ATLAS_SHAPES.some(s => s.width === width && s.height === height)) {
    const shapes = TRANSCODED_ATLAS_SHAPES.map(s => `${s.width}×${s.height}`).join(', ')
    problems.push({
      field: 'volume_layout.frame',
      code: 'not_transcoded',
      message:
        `The transcode encodes atlases at ${shapes} (H.264) only, and this layout's frame is ${width}×${height}. ` +
        'Until HEVC delivery lands, encode a larger atlas yourself and give it as volume_ref and volume_codec.',
    })
  }

  const F = layout.framesPerStep
  const heldCopies = volumeHeldCopies(input.playbackFps ?? undefined, F)
  const playbackFps = input.playbackFps ?? DATA_VIDEO_OUTPUT_FPS
  if (heldCopies === null) {
    problems.push({
      field: 'playback_fps',
      code: 'volume_timing',
      message:
        `playback_fps × framesPerStep must divide ${DATA_VIDEO_OUTPUT_FPS}, so each atlas frame is held a whole ` +
        `number of output frames; here it is ${playbackFps} × ${F}` +
        (input.playbackFps == null ? ', since an unset playback_fps means 30' : '') +
        '.',
    })
  }

  const frames = input.atlasFrames
  if (frames % F !== 0) {
    problems.push({
      field: 'frames',
      code: 'volume_frame_count',
      message:
        `An atlas has ${F} frame${F === 1 ? '' : 's'} for each timestep (framesPerStep), and ${frames} frames ` +
        `leave ${frames % F} over. Upload every frame of every timestep.`,
    })
  } else if (input.companionFrames != null && frames !== input.companionFrames * F) {
    problems.push({
      field: 'frames',
      code: 'volume_duration',
      message:
        `The 2D companion has ${input.companionFrames} timesteps, so the atlas needs ` +
        `${input.companionFrames * F} frames (${F} each) to last as long; this one has ${frames}.`,
    })
  }

  if (heldCopies !== null && frames * heldCopies > MAX_ATLAS_OUTPUT_FRAMES) {
    problems.push({
      field: 'frames',
      code: 'volume_too_long',
      message:
        `${frames} atlas frames, each held ${heldCopies} output frames, make ${frames * heldCopies} frames at ` +
        `${DATA_VIDEO_OUTPUT_FPS} fps; the transcode encodes at most ${MAX_ATLAS_OUTPUT_FRAMES} ` +
        `(${MAX_ATLAS_OUTPUT_FRAMES / DATA_VIDEO_OUTPUT_FPS / 60} minutes). Split the volume, or raise playback_fps.`,
    })
  }

  if (problems.length > 0 || heldCopies === null) return { ok: false, problems }
  return {
    ok: true,
    plan: {
      width,
      height,
      framesPerStep: F,
      playbackFps,
      inputFps: playbackFps * F,
      heldCopies,
      keyframeInterval: F > 1 ? heldCopies * F : null,
      timesteps: frames / F,
    },
  }
}

/** What the runner reports it encoded, so the encode can be refused
 *  when the dataset changed under it. */
export interface AtlasEncodedAs {
  width: number
  height: number
  frames_per_step: number
  playback_fps: number
}

/** The report of a plan. */
export function atlasEncodedAs(plan: AtlasEncodePlan): AtlasEncodedAs {
  return {
    width: plan.width,
    height: plan.height,
    frames_per_step: plan.framesPerStep,
    playback_fps: plan.playbackFps,
  }
}

/** Whether an encode reported as `encoded` is the one `plan` asks for. */
export function encodedAsPlanned(encoded: AtlasEncodedAs, plan: AtlasEncodePlan): boolean {
  return (
    encoded.width === plan.width &&
    encoded.height === plan.height &&
    encoded.frames_per_step === plan.framesPerStep &&
    encoded.playback_fps === plan.playbackFps
  )
}
