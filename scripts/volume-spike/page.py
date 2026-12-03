# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 The Zyra Project

"""The march page's bundle and server (Phase 0's device timing).

`spike.py page` writes `out/page/`: `march.html`, a `layout.json` per
packing plan (the sidecar the page reads, in the shape of the plan's
`VolumeLayout`), each plan's encoded atlas from the atlas stage, and
one decoded timestep per plan as a grayscale PNG for browsers that
cannot decode the stream (headless Chromium has neither H.264 nor
HEVC). The PNG is the codec's own output, expanded to full range the
way a browser expands it, so the march reads the texels a device would.

`spike.py page --serve` serves that folder on the LAN with byte ranges
(Safari will not play a video from a server without them) for the
devices the plan names: desktop Chrome, an iPhone and a Quest 3. Run it
on a machine those devices can reach; a cloud container is not one.

`spike.py page --headless` loads the page in Playwright's Chromium as a
functional check. Its timings are a software rasterizer's and say
nothing about a device.
"""

from __future__ import annotations

import http.server
import json
import os
import re
import shutil
import socket
import struct
import subprocess
import zlib
from pathlib import Path

import numpy as np

import atlas
import hrrr

HERE = Path(__file__).resolve().parent

# A smoke ramp for the check: transparent, grey-brown, orange, near
# white. Any palette times the same; this one makes plumes legible.
PALETTE = {
    'transparentRange': 12 / 256,
    'stops': [
        {'t': 0.0, 'rgba': [0, 0, 0, 0]},
        {'t': 0.05, 'rgba': [120, 110, 100, 40]},
        {'t': 0.25, 'rgba': [170, 150, 120, 140]},
        {'t': 0.5, 'rgba': [220, 160, 90, 200]},
        {'t': 0.75, 'rgba': [240, 110, 50, 235]},
        {'t': 1.0, 'rgba': [255, 240, 200, 255]},
    ],
}

PLANS = {
    'near8k_g8': (atlas.near8k(8), 'near8k_g8_p3.mp4'),
    'native8k_g8': (atlas.native8k(), 'native8k_g8_p3.mp4'),
    # The same plan with a keyframe on every timestep, for seek timing
    # with and without them.
    'native8k_g8_key': (atlas.native8k(), 'native8k_g8_p3_key.mp4'),
    'ctrl4k_g8': (atlas.ctrl4k(8), 'ctrl4k_g8_p3.mp4'),
}
PLAYBACK_FPS = 3
SHOWN_STEP = 6


def write_png(path: Path, gray: np.ndarray) -> None:
    h, w = gray.shape
    raw = b''.join(b'\x00' + gray[y].tobytes() for y in range(h))

    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack('>I', len(data)) + tag + data + struct.pack('>I', zlib.crc32(tag + data) & 0xFFFFFFFF)

    path.write_bytes(b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 0, 0, 0, 0))
                     + chunk(b'IDAT', zlib.compress(raw, 6)) + chunk(b'IEND', b''))


def layout_for(plan: atlas.Plan, video: str, png: list[str]) -> dict:
    frames = plan.layout(len(hrrr.TARGET_HEIGHTS_M))
    levels, surface = {}, None
    for f, tiles in enumerate(frames):
        for slot, kind, k in tiles:
            if kind == 'level':
                levels[k] = {'heightM': hrrr.TARGET_HEIGHTS_M[k], 'at': {'frame': f, 'slot': slot}}
            else:
                surface = {'at': {'frame': f, 'slot': slot}, 'vmin': -100, 'vmax': 4000}
    header = None
    if plan.header_origin is not None:
        header = {'x': plan.header_origin[0], 'y': plan.header_origin[1], 'blocks': atlas.HEADER_BITS}
    return {
        'frame': {'width': plan.frame[0], 'height': plan.frame[1]},
        'grid': {'cols': plan.grid[0], 'rows': plan.grid[1]},
        'pitch': {'width': plan.pitch[0], 'height': plan.pitch[1]},
        'raster': {'width': plan.raster[0], 'height': plan.raster[1]},
        'gutter': plan.gutter,
        'framesPerStep': plan.frames_per_step,
        'holdCopies': 30 // (PLAYBACK_FPS * plan.frames_per_step),
        'levels': [levels[k] for k in sorted(levels)],
        'surfaceTile': surface,
        'bbox': plan.bbox,
        'palette': PALETTE,
        'header': header,
        'video': video,
        'png': png,
    }


def build(out: Path) -> Path:
    page = out / 'page'
    page.mkdir(parents=True, exist_ok=True)
    shutil.copy(HERE / 'march.html', page / 'march.html')
    expand = atlas.expand_lut()
    layouts = {}
    for key, (plan, mp4) in PLANS.items():
        src = out / mp4
        if not src.exists():
            print(f'  {key}: {mp4} missing; run `spike.py atlas` first')
            continue
        shutil.copy(src, page / mp4)
        hold = 30 // (PLAYBACK_FPS * plan.frames_per_step)
        wanted = {(SHOWN_STEP * plan.frames_per_step + j) * hold: j for j in range(plan.frames_per_step)}
        png = [''] * plan.frames_per_step
        for n, y in enumerate(atlas.decode_y(src, *plan.frame)):
            if n in wanted:
                name = f'{key}_step{SHOWN_STEP:02d}_f{wanted[n]}.png'
                write_png(page / name, expand[y])
                png[wanted[n]] = name
            if n > max(wanted):
                break
        layouts[key] = layout_for(plan, mp4, png)
        print(f'  {key}: {mp4}, {", ".join(png)}')
    (page / 'layout.json').write_text(json.dumps(layouts, indent=1))
    return page


class RangeHandler(http.server.SimpleHTTPRequestHandler):
    """Static files with single byte ranges, which Safari requires to
    play video at all."""

    def send_head(self):
        path = Path(self.translate_path(self.path))
        rng = self.headers.get('Range')
        if not rng or not path.is_file():
            return super().send_head()
        m = re.match(r'bytes=(\d*)-(\d*)$', rng)
        if not m:
            return super().send_head()
        size = path.stat().st_size
        start = int(m.group(1)) if m.group(1) else max(0, size - int(m.group(2)))
        end = int(m.group(2)) if m.group(1) and m.group(2) else size - 1
        end = min(end, size - 1)
        if start > end:
            self.send_error(416)
            return None
        fh = open(path, 'rb')
        fh.seek(start)
        self.send_response(206)
        self.send_header('Content-Type', self.guess_type(str(path)))
        self.send_header('Content-Range', f'bytes {start}-{end}/{size}')
        self.send_header('Content-Length', str(end - start + 1))
        self.send_header('Accept-Ranges', 'bytes')
        self.end_headers()
        self._remaining = end - start + 1
        return fh

    def copyfile(self, source, outputfile):
        remaining = getattr(self, '_remaining', None)
        if remaining is None:
            return super().copyfile(source, outputfile)
        while remaining > 0:
            chunk = source.read(min(1 << 20, remaining))
            if not chunk:
                break
            outputfile.write(chunk)
            remaining -= len(chunk)

    def end_headers(self):
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()


def serve(page: Path, port: int) -> None:
    os.chdir(page)
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(('192.0.2.1', 9))  # no packet is sent; this picks the LAN interface
        ip = s.getsockname()[0]
        s.close()
    except OSError:
        ip = '127.0.0.1'
    print(f'\nOpen on each device (same network):\n')
    for plan in PLANS:
        print(f'  http://{ip}:{port}/march.html?plan={plan}&src=video&seek=1')
    print(f'\n  add &src=png to time the march alone; Ctrl+C to stop\n')
    http.server.ThreadingHTTPServer(('0.0.0.0', port), RangeHandler).serve_forever()


def vp9_copies(page: Path) -> None:
    """VP9 copies of the 4K control (one frame a timestep) and the
    native plan (two, with headers), so headless Chromium can drive the
    video path. Straight from the decoded Y'CbCr, so the range handling
    is untouched; a second lossy generation the headers must survive."""
    for key in ('ctrl4k_g8', 'native8k_g8'):
        mp4 = page / PLANS[key][1]
        webm = mp4.with_suffix('.webm')
        if not mp4.exists() or webm.exists():
            continue
        subprocess.run(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', '-i', str(mp4),
                        '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-row-mt', '1',
                        '-crf', '18', '-b:v', '0', '-pix_fmt', 'yuv420p', '-an', str(webm)], check=True)
        print(f'  {webm.name}: VP9 copy for the headless video path')


def headless(page: Path) -> None:
    vp9_copies(page)
    script = HERE / 'headless.mjs'
    r = subprocess.run(['node', str(script), str(page)], capture_output=True, text=True)
    print(r.stdout)
    if r.returncode != 0:
        raise SystemExit(r.stderr[-2000:])


def main(args, out: Path) -> None:
    page = build(out)
    if getattr(args, 'serve', False):
        serve(page, 8792)
    elif getattr(args, 'headless', False):
        headless(page)
