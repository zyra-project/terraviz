# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 The Zyra Project

"""Pack, encode, decode and measure volume atlases (Phase 0).

The plans are the ones `docs/VOLUMETRIC_DATA_PLAN.md` §Packing names:

- **near8k**: HEVC 8192x4096, 4x4 tiles of 2048x1024, one frame per
  timestep. The gutter lives inside the tile, so the raster is
  `(2048 - 2g) x (1024 - 2g)`.
- **native8k**: HEVC 8192x4096, 3x3 tiles of the native 2563x1186
  raster at pitch 2624x1216, two frames per timestep with levels
  interleaved (frame j holds levels j, j+2, ...) and a header of 64x64
  blocks naming (timestep, frame) in the frame's unused bottom strip.
- **ctrl4k**: the H.264 4096x2048 control, 4x4 tiles of 1024x512.

**The encode is the repo's.** Frames go through the argv
`buildFfmpegArgs` emits for a data-encoded rendition (`cli/lib/ffmpeg-hls.ts`):
nearest-neighbour scale, Main profile, yuv420p, preset slow, CRF 18,
a `-maxrate` cap with a buffer of twice it, 30 fps out, a 180-frame
GOP and no scene-cut keyframes. HEVC swaps the codec for
`libx265 -tag:v hvc1` (as `encode-geotiff-sequence.ts` does), scales
the cap with the pixel count (25 Mbps at 4096x2048, so 100 Mbps at
8192x4096), and says `scenecut=0` through `-x265-params`, which is how
x265 hears `-sc_threshold 0`. Frames enter as raw gray8, the same pixel
format a grayscale PNG decodes to, so the format conversion in front of
the encoder is the one production runs.

**Timesteps are held, as the transcode holds them.** Production feeds
frames at `-framerate playback_fps` and writes `-r 30`, so each
timestep is shown for `30 / playback_fps` encoded frames, and the
encoder refines each copy towards the source. With `F` frames per
timestep the input rate is `playback_fps * F`, each sub-frame is held
`30 / (playback_fps * F)` frames, and both streams keep the same 30 fps
and the same duration. The spike measures the first copy of each hold
(what plays) and the last (what a pause at the end of a hold reads).

**Decoding is standard.** H.264 and HEVC decoding are bit-exact by
specification, so the Y plane ffmpeg decodes is the Y plane any
conforming browser decoder produces. What a browser adds afterwards is
the limited-to-full expansion `(Y - 16) * 255 / 219`, which
`scripts/luma-range-check` measured; it is applied here in numpy.
Errors are reported two ways: **codec** (decoded Y against the Y the
encoder was given) and **end to end** (expanded value against the
source code), whose floor is the transport lattice, not zero.
"""

from __future__ import annotations

import json
import math
import subprocess
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np

import hrrr

BBOX = {'south': 21.0, 'north': 53.0, 'west': -134.0, 'east': -60.0}
# A box wholly inside HRRR's domain, where the Northeast plume and the
# Quebec smoke reach the north and east edges. HRRR's CONUS box above
# encloses the domain, so its tile edges are empty and cannot show seam
# bleed; this one puts data across every seam.
STRESS_BBOX = {'south': 31.0, 'north': 47.0, 'west': -100.0, 'east': -66.0}
HEADER_BLOCK = 64
HEADER_BITS = 24  # 16 timestep, 4 frame-in-timestep, 4 check
TRANSPARENT_CODE = 12  # the smoke palette's transparentRange, 12/256

# Distance from the raster edge, in texels, of the bands error is
# reported in. Deblocking reaches 3 px each side of a block edge.
SEAM_BAND = 4
# Bumped when what a results entry measures changes; older entries are
# measured again on resume.
RESULT_SCHEMA = 2
INTERIOR_FROM = 32


@dataclass(frozen=True)
class Plan:
    name: str
    frame: tuple[int, int]          # (width, height)
    grid: tuple[int, int]           # (cols, rows)
    pitch: tuple[int, int]
    raster: tuple[int, int]
    gutter: int
    frames_per_step: int
    codec: str                      # 'hevc' | 'h264'
    header_origin: tuple[int, int] | None = None
    bbox: dict = field(default_factory=lambda: BBOX)
    level_ids: tuple[int, ...] | None = None   # None: every level
    with_elev: bool = True

    @property
    def slots(self) -> int:
        return self.grid[0] * self.grid[1]

    def slot_origin(self, slot: int) -> tuple[int, int]:
        c, r = slot % self.grid[0], slot // self.grid[0]
        return c * self.pitch[0], r * self.pitch[1]

    def raster_origin(self, slot: int) -> tuple[int, int]:
        x, y = self.slot_origin(slot)
        return x + self.gutter, y + self.gutter

    def layout(self, levels: int) -> list[list[tuple[int, str, int]]]:
        """Per frame: `(slot, kind, index)` with kind 'level' or 'elev'.
        Levels interleave across frames; the elevation tile goes in the
        frame with the fewest levels."""
        f = self.frames_per_step
        ids = list(self.level_ids) if self.level_ids is not None else list(range(levels))
        frames: list[list[tuple[int, str, int]]] = []
        for j in range(f):
            ks = ids[j::f]
            frames.append([(s, 'level', k) for s, k in enumerate(ks)])
        if self.with_elev:
            lightest = min(range(f), key=lambda j: len(frames[j]))
            frames[lightest].append((len(frames[lightest]), 'elev', 0))
        for fr in frames:
            if len(fr) > self.slots:
                raise ValueError(f'{self.name}: {len(fr)} tiles in a {self.slots}-slot frame')
        return frames


def near8k(g: int, stress: bool = False) -> Plan:
    return Plan(f'near8k_g{g}' + ('_stress' if stress else ''), (8192, 4096), (4, 4), (2048, 1024),
                (2048 - 2 * g, 1024 - 2 * g), g, 1, 'hevc', bbox=STRESS_BBOX if stress else BBOX)


def ctrl4k(g: int, stress: bool = False) -> Plan:
    return Plan(f'ctrl4k_g{g}' + ('_stress' if stress else ''), (4096, 2048), (4, 4), (1024, 512),
                (1024 - 2 * g, 512 - 2 * g), g, 1, 'h264', bbox=STRESS_BBOX if stress else BBOX)


def flat4k(level: int) -> Plan:
    """Today's 2D data-encoded path, for calibration: one smoke level
    as a whole 4096x2048 frame over the same box, H.264."""
    return Plan(f'flat4k_level{level:02d}', (4096, 2048), (1, 1), (4096, 2048), (4096, 2048), 0, 1,
                'h264', level_ids=(level,), with_elev=False)


def native8k() -> Plan:
    # 3x3 pitches fill 7872x3648; the header sits in the bottom strip,
    # on a 64-aligned row so its blocks are whole CTUs.
    return Plan('native8k_g8', (8192, 4096), (3, 3), (2624, 1216), (2563, 1186), 8, 2, 'hevc',
                header_origin=(0, 3712))


# --- regridding -----------------------------------------------------------

class Regridder:
    """Nearest-neighbour from HRRR's Lambert grid onto an equirect raster
    over the bbox (the plan's step 4), one index map per raster size."""

    def __init__(self, grid: hrrr.LambertGrid):
        self.grid = grid
        self._maps: dict[tuple, np.ndarray] = {}

    def index(self, w: int, h: int, bbox: dict = BBOX) -> np.ndarray:
        key = (w, h, tuple(sorted(bbox.items())))
        if key not in self._maps:
            lon = bbox['west'] + (np.arange(w) + 0.5) * (bbox['east'] - bbox['west']) / w
            lat = bbox['north'] - (np.arange(h) + 0.5) * (bbox['north'] - bbox['south']) / h
            lon2, lat2 = np.meshgrid(lon, lat)
            i, j = self.grid.project(lat2, lon2)
            ii, jj = np.rint(i).astype(np.int64), np.rint(j).astype(np.int64)
            inside = (ii >= 0) & (ii < self.grid.nx) & (jj >= 0) & (jj < self.grid.ny)
            self._maps[key] = np.where(inside, jj * self.grid.nx + ii, -1)
        return self._maps[key]

    def apply(self, field2d: np.ndarray, w: int, h: int, bbox: dict = BBOX,
              fill: float = np.nan) -> np.ndarray:
        idx = self.index(w, h, bbox)
        flat = field2d.reshape(-1)
        return np.where(idx >= 0, flat[np.maximum(idx, 0)], fill).astype(np.float32)


def to_codes(v: np.ndarray, vmin: float, vmax: float) -> np.ndarray:
    """The luma writer's mapping: fixed range, clipped, NaN to 0. A range
    of zero width (a ratio that is 1 everywhere) encodes as 0."""
    if not vmax > vmin:
        return np.zeros(np.shape(v), np.uint8)
    t = np.clip((v - vmin) / (vmax - vmin), 0, 1)
    return np.where(np.isfinite(v), np.rint(t * 255), 0).astype(np.uint8)


# --- frames ---------------------------------------------------------------

def header_bits(step: int, sub: int) -> list[int]:
    check = (~((step & 0xF) + ((step >> 4) & 0xF) + ((step >> 8) & 0xF) + ((step >> 12) & 0xF) + sub)) & 0xF
    word = (step & 0xFFFF) | ((sub & 0xF) << 16) | (check << 20)
    return [(word >> b) & 1 for b in range(HEADER_BITS)]


def read_header(y: np.ndarray, origin: tuple[int, int]) -> tuple[int, int, bool]:
    """Read the blocks back from a decoded Y plane: each block's interior
    mean against mid-grey. Returns (step, sub, check ok)."""
    x0, y0 = origin
    bits = []
    for b in range(HEADER_BITS):
        blk = y[y0 + 8:y0 + HEADER_BLOCK - 8, x0 + b * HEADER_BLOCK + 8:x0 + (b + 1) * HEADER_BLOCK - 8]
        bits.append(1 if blk.mean() > 125.5 else 0)
    word = sum(bit << i for i, bit in enumerate(bits))
    step, sub, check = word & 0xFFFF, (word >> 16) & 0xF, (word >> 20) & 0xF
    return step, sub, header_bits(step, sub) == bits


def build_frames(plan: Plan, levels: list[np.ndarray], elev: np.ndarray, step: int) -> list[np.ndarray]:
    """`levels` and `elev` are code rasters already at `plan.raster`."""
    out = []
    w, h = plan.frame
    for sub, tiles in enumerate(plan.layout(len(levels))):
        frame = np.zeros((h, w), np.uint8)
        for slot, kind, k in tiles:
            src = levels[k] if kind == 'level' else elev
            x, y = plan.slot_origin(slot)
            rw, rh = plan.raster
            pad = ((plan.gutter, plan.pitch[1] - rh - plan.gutter),
                   (plan.gutter, plan.pitch[0] - rw - plan.gutter))
            frame[y:y + plan.pitch[1], x:x + plan.pitch[0]] = np.pad(src, pad, mode='edge')
        if plan.header_origin is not None:
            hx, hy = plan.header_origin
            for b, bit in enumerate(header_bits(step, sub)):
                frame[hy:hy + HEADER_BLOCK, hx + b * HEADER_BLOCK:hx + (b + 1) * HEADER_BLOCK] = 255 * bit
        out.append(frame)
    return out


# --- encode / decode ------------------------------------------------------

# A rate cap whose VBV buffer (twice it) fits level 6.0 Main tier's
# 60 Mb CPB, the signalling any 8K30 HEVC decoder has to accept. The
# matrix scales the 4K cap by pixel count to 100 Mbps, which makes x265
# signal High tier although no encode here comes near the cap.
MAIN_TIER_8K_CAP_KBPS = 30_000


def encode_args(plan: Plan, out: Path, input_fps: int, key_per_step: bool, crf: int = 18,
                cap_kbps: int | None = None) -> list[str]:
    w, h = plan.frame
    cap = cap_kbps or 25_000 * (w * h) // (4096 * 2048)
    args = ['ffmpeg', '-hide_banner', '-loglevel', 'error', '-y',
            '-f', 'rawvideo', '-pix_fmt', 'gray', '-s', f'{w}x{h}', '-framerate', str(input_fps), '-i', '-',
            '-vf', f'scale={w}:{h}:flags=neighbor']
    if plan.codec == 'hevc':
        args += ['-c:v', 'libx265', '-profile:v', 'main', '-tag:v', 'hvc1']
    else:
        args += ['-c:v', 'libx264', '-profile:v', 'main']
    args += ['-pix_fmt', 'yuv420p', '-preset', 'slow', '-crf', str(crf),
             '-maxrate', f'{cap}k', '-bufsize', f'{cap * 2}k',
             '-r', '30', '-keyint_min', '180', '-g', '180', '-sc_threshold', '0']
    x265 = ['log-level=error', 'scenecut=0']
    if key_per_step:
        # One keyframe at the first copy of every timestep's frame 0.
        # libx265 takes a forced frame as an I-frame and makes it a
        # keyframe only when `keyint_min` frames have passed, unless
        # `forced-idr` is set: without it every forced frame here was a
        # non-IRAP I-frame and a seek still decoded from frame 0. With it,
        # under x265's default open GOP, the forced frames are CRA (random
        # access, no leading pictures here), not IDR; `open-gop=0` would
        # make them IDR if a segmenter insists.
        hold_step = 30 // input_fps * plan.frames_per_step
        args += ['-force_key_frames', f'expr:eq(mod(n,{hold_step}),0)']
        if plan.codec == 'hevc':
            args += ['-forced-idr', '1']
    if plan.codec == 'hevc':
        args += ['-x265-params', ':'.join(x265)]
    # The container is named, not inferred, so `out` can be a `.part`.
    args += ['-an', '-f', 'mp4', str(out)]
    return args


def decode_y(path: Path, w: int, h: int):
    """Yield each decoded frame's Y plane, exactly as the codec emits it."""
    p = subprocess.Popen(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-i', str(path),
                          '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-'], stdout=subprocess.PIPE)
    frame_bytes = w * h * 3 // 2
    ended = False
    try:
        while True:
            buf = p.stdout.read(frame_bytes)
            if len(buf) < frame_bytes:
                ended = True
                break
            yield np.frombuffer(buf, np.uint8, w * h).reshape(h, w)
    finally:
        # A caller that stops early (the page wants one frame) would
        # otherwise leave ffmpeg to report the closed pipe as an error.
        if not ended:
            p.kill()
        p.stdout.close()
        code = p.wait()
    # Reached only at the stream's end. A decoder killed partway (memory
    # is shared) ends the stream early too, and is not a short clip.
    if code != 0:
        raise RuntimeError(f'decoding {path.name} failed (ffmpeg exit {code})')


# --- measurement ----------------------------------------------------------

def edge_distance(w: int, h: int) -> np.ndarray:
    x = np.minimum(np.arange(w), w - 1 - np.arange(w))
    y = np.minimum(np.arange(h), h - 1 - np.arange(h))
    return np.minimum(y[:, None], x[None, :])


def seam_distance(plan: Plan, slot: int) -> np.ndarray:
    """Distance from each raster texel to the nearest raster edge (the
    gutter's inner side) whose tile has something on the other side:
    another tile, or the frame's unused margin. An edge on the picture
    boundary has no neighbour to bleed from, and counting it dilutes the
    seam bucket with texels that cannot show seam bleed. In the 4x4 plans
    every such neighbour is `gutter` px beyond the raster; in the native
    plan the margin is further off on the right and bottom, so its seam
    bucket is not comparable with theirs."""
    rw, rh = plan.raster
    x0, y0 = plan.slot_origin(slot)
    big = np.iinfo(np.int32).max
    xs, ys = np.arange(rw), np.arange(rh)
    dx = np.full(rw, big, np.int64)
    dy = np.full(rh, big, np.int64)
    if x0 > 0:
        dx = np.minimum(dx, xs)
    if x0 + plan.pitch[0] < plan.frame[0]:
        dx = np.minimum(dx, rw - 1 - xs)
    if y0 > 0:
        dy = np.minimum(dy, ys)
    if y0 + plan.pitch[1] < plan.frame[1]:
        dy = np.minimum(dy, rh - 1 - ys)
    return np.minimum(dy[:, None], dx[None, :])


def packet_bitrate(path: Path, playback_fps: int, frames_per_step: int, steps: int,
                   steady_from: int) -> dict:
    """Bitrate over the steady timesteps only, from the packets.

    The clip is short (12 timesteps), so its one opening keyframe is a
    large share of a whole-clip average, and a production GOP is 180
    frames. This reports the steady window's rate, which holds a keyframe
    only where one was forced, and an estimate of a production stream's
    rate: steady, plus what a GOP's opening timestep costs over a steady
    one, once per 6 s. (Adding the keyframe's whole size instead
    overstates for F = 1, where it replaces a large P-frame, and
    understates for F = 2, where the second frame also loses its
    reference at a GOP start.)"""
    r = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries',
                        'packet=pts_time,size,flags', '-of', 'csv=p=0', str(path)],
                       capture_output=True, text=True, check=True)
    hold = 30 // (playback_fps * frames_per_step)
    per_step = frames_per_step * hold
    first_steady = steady_from * per_step
    steady_bytes, steady_keys, open_key, packets = 0, 0, 0, 0
    step_bytes = [0] * steps
    for line in r.stdout.split():
        pts, size, flags = line.split(',')[:3]
        n = round(float(pts) * 30)
        packets += 1
        if 0 <= n // per_step < steps:
            step_bytes[n // per_step] += int(size)
        if n == 0 and 'K' in flags:
            open_key = int(size)
        if n >= first_steady:
            steady_bytes += int(size)
            steady_keys += 'K' in flags
    seconds = (steps - steady_from) / playback_fps
    steady_mbps = steady_bytes * 8 / seconds / 1e6
    steady_step = steady_bytes / (steps - steady_from)
    return {'steady_mbps': steady_mbps, 'steady_keyframes': steady_keys, 'open_key_bytes': open_key,
            'packets': packets,
            'production_mbps_est': steady_mbps + max(0.0, step_bytes[0] - steady_step) * 8 / 6 / 1e6}


@dataclass
class Acc:
    """Running error statistics for one bucket."""
    n: int = 0
    abs_sum: float = 0.0
    max_abs: int = 0
    over1: int = 0

    def add(self, e: np.ndarray) -> None:
        if e.size == 0:
            return
        a = np.abs(e.astype(np.int16))
        self.n += a.size
        self.abs_sum += float(a.sum())
        self.max_abs = max(self.max_abs, int(a.max()))
        self.over1 += int((a > 1).sum())

    def summary(self) -> dict:
        return {'n': self.n, 'mae': self.abs_sum / self.n if self.n else None,
                'max': self.max_abs, 'frac_over_1': self.over1 / self.n if self.n else None}


@dataclass
class Result:
    plan: str
    playback_fps: int
    key_per_step: bool
    crf: int = 18
    bytes: int = 0
    seconds: float = 0.0
    encode_s: float | None = None
    header_frames: int = 0
    header_bad: int = 0
    reused: bool = False
    rate: dict = field(default_factory=dict)
    buckets: dict = field(default_factory=dict)

    def acc(self, *key: str) -> Acc:
        k = '/'.join(key)
        if k not in self.buckets:
            self.buckets[k] = Acc()
        return self.buckets[k]


def expand_lut() -> np.ndarray:
    y = np.arange(256)
    return np.clip(np.rint((y - 16) * 255 / 219), 0, 255).astype(np.uint8)


def run(plan: Plan, steps: list[tuple[list[np.ndarray], np.ndarray]], to_y: np.ndarray,
        playback_fps: int, key_per_step: bool, out_dir: Path, steady_from: int,
        crf: int = 18, reuse: bool = False, cap_kbps: int | None = None) -> Result:
    """Encode `steps` (each: level code rasters, elevation raster) and
    measure every timestep's first and last copy. Timesteps before
    `steady_from` are reported separately from those after, since the
    encoder's rate buffer starts most of the way full. With `reuse`, an
    existing encode of the same name is measured again rather than
    re-encoded (the caller vouches that its arguments have not changed).
    `encode_s` is wall time including building the frames."""
    import time
    f = plan.frames_per_step
    if 30 % (playback_fps * f):
        raise ValueError(f'30 fps is not a whole number of copies of {playback_fps * f} frames/s')
    hold = 30 // (playback_fps * f)
    name = f'{plan.name}_p{playback_fps}{"_key" if key_per_step else ""}' + (f'_crf{crf}' if crf != 18 else '')
    path = out_dir / f'{name}.mp4'
    res = Result(name, playback_fps, key_per_step, crf)

    t0 = time.time()
    encode = not (reuse and path.exists())
    # Written to a `.part` and renamed only once ffmpeg exits cleanly: if
    # this process is killed mid-encode (memory is shared, and it holds
    # the 8K frames), ffmpeg sees its input end and writes a valid, short
    # file, which a later run would otherwise reuse.
    part = path.with_name(path.name + '.part')
    enc = (subprocess.Popen(encode_args(plan, part, playback_fps * f, key_per_step, crf, cap_kbps),
                            stdin=subprocess.PIPE)
           if encode else None)
    sources: list[list[np.ndarray]] = []
    for step, (levels, elev) in enumerate(steps):
        frames = build_frames(plan, levels, elev, step)
        sources.append(frames)
        if enc:
            for fr in frames:
                enc.stdin.write(fr.tobytes())
    if enc:
        enc.stdin.close()
        if enc.wait() != 0:
            raise RuntimeError(f'encode failed for {name}')
        part.replace(path)
        res.encode_s = time.time() - t0
    res.reused = not encode
    res.bytes = path.stat().st_size
    res.seconds = len(steps) / playback_fps
    res.rate = packet_bitrate(path, playback_fps, f, len(steps), steady_from)
    want = len(steps) * 30 // playback_fps
    if res.rate['packets'] != want:
        raise RuntimeError(f'{path.name}: {res.rate["packets"]} packets, expected {want}; delete it and rerun')
    if key_per_step and res.rate['steady_keyframes'] != len(steps) - steady_from:
        raise RuntimeError(f'{path.name}: {res.rate["steady_keyframes"]} keyframes in the steady window, '
                           f'expected one per timestep; an encode from before forced-idr? delete it and rerun')

    expand = expand_lut()
    layout = plan.layout(len(steps[0][0]))
    rw, rh = plan.raster
    interior = edge_distance(rw, rh) >= INTERIOR_FROM
    seams = {slot: seam_distance(plan, slot) < SEAM_BAND for slot in range(plan.slots)}
    w, h = plan.frame
    decoded = 0
    for n, y in enumerate(decode_y(path, w, h)):
        decoded = n + 1
        seq, pos = divmod(n, hold)
        step, sub = divmod(seq, f)
        if plan.header_origin is not None:
            got = read_header(y, plan.header_origin)
            res.header_frames += 1
            if not (got[2] and got[0] == step and got[1] == sub):
                res.header_bad += 1
        if pos not in (0, hold - 1):
            continue
        which = 'first' if pos == 0 else 'last'
        phase = 'steady' if step >= steady_from else 'warmup'
        src_frame = sources[step][sub]
        for slot, kind, k in layout[sub]:
            x, yy = plan.raster_origin(slot)
            dec = y[yy:yy + rh, x:x + rw]
            src = src_frame[yy:yy + rh, x:x + rw]
            codec_err = dec.astype(np.int16) - to_y[src].astype(np.int16)
            e2e = expand[dec].astype(np.int16) - src.astype(np.int16)
            tag = f'level{k:02d}' if kind == 'level' else 'elev'
            seam = seams[slot]
            for label, e in (('codec', codec_err), ('e2e', e2e)):
                res.acc(phase, which, label, tag, 'all').add(e)
                res.acc(phase, which, label, tag, 'seam').add(e[seam])
                res.acc(phase, which, label, tag, 'interior').add(e[interior])
                if kind == 'level':
                    data = src >= TRANSPARENT_CODE
                    res.acc(phase, which, label, tag, 'data').add(e[data])
                    res.acc(phase, which, label, 'levels', 'all').add(e)
                    res.acc(phase, which, label, 'levels', 'seam').add(e[seam])
                    res.acc(phase, which, label, 'levels', 'interior').add(e[interior])
                    res.acc(phase, which, label, 'levels', 'data').add(e[data])
                    res.acc(phase, which, label, 'levels', 'data_seam').add(e[data & seam])
    if decoded != want:
        raise RuntimeError(f'{path.name}: decoded {decoded} frames, expected {want}')
    return res


def result_json(r: Result) -> dict:
    return {'schema': RESULT_SCHEMA, 'name': r.plan, 'playback_fps': r.playback_fps, 'key_per_step': r.key_per_step, 'crf': r.crf,
            'bytes': r.bytes, 'mbps': r.bytes * 8 / r.seconds / 1e6, 'encode_s': None if r.encode_s is None else round(r.encode_s, 1),
            'reused': r.reused, **r.rate,
            'header': {'frames': r.header_frames, 'bad': r.header_bad},
            'buckets': {k: v.summary() for k, v in sorted(r.buckets.items())}}


def save(results: list[Result], path: Path) -> None:
    path.write_text(json.dumps([result_json(r) for r in results], indent=1))
