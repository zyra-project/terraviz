# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 The Zyra Project

"""The march page's bundle and server (Phase 0's device timing).

`spike.py page` writes `out/page/`: `march.html`, a `layout.json` per
packing plan (the sidecar the page reads, in the shape of the plan's
`VolumeLayout`), each plan's encoded atlas from the atlas stage, and
one decoded timestep per plan as a grayscale PNG, so the march can be
timed alone and in a browser that cannot decode the stream (headless
Chromium has no HEVC). The PNG is the codec's own output, expanded to
full range the way a browser expands it, so the march reads the texels
a device would.

`spike.py page --serve` serves that folder on the LAN (`serve.py`: byte
ranges, which Safari needs, and a `POST /result` that keeps what each
run sends) for the devices the plan names: desktop Chrome, an iPhone and
a Quest 3. Run it on a machine those devices can reach; a cloud
container is not one. `spike.py page --bundle` zips the folder with
`serve.py` into `out/volume-spike-devices.zip`, which needs only
Python 3 to serve: no HRRR, no encodes, no numpy.

`spike.py page --headless` loads the page in Playwright's Chromium as a
functional check. Its timings are a software rasterizer's and say
nothing about a device.
"""

from __future__ import annotations

import json
import shutil
import struct
import subprocess
import zipfile
import zlib
from pathlib import Path

import numpy as np

import atlas
import hrrr
import serve as devserver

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
    'near8k_g8': (atlas.near8k(8), 'device/near8k_g8_p3.mp4'),
    'native8k_g8': (atlas.native8k(), 'device/native8k_g8_p3.mp4'),
    # The same plan with a keyframe on every timestep, for seek timing
    # with and without them.
    'native8k_g8_key': (atlas.native8k(), 'device/native8k_g8_p3_key.mp4'),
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
    expand = atlas.expand_lut()
    layouts = {}
    for key, (plan, mp4) in PLANS.items():
        src = out / mp4
        if not src.exists():
            print(f'  {key}: {mp4} missing; run `spike.py atlas` first')
            continue
        mp4 = src.name
        # copy2 keeps the encode's mtime, which is what tells vp9_copies
        # whether its VP9 copy is older than the stream it was made from.
        shutil.copy2(src, page / mp4)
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
        # What the page asks the browser before trying the stream: the
        # codec string, frame size and rate of the file itself.
        layouts[key]['codecs'] = codec_string(src)
        layouts[key]['bitrate'] = round(src.stat().st_size * 8 / duration_s(src))
        print(f'  {key}: {mp4} ({layouts[key]["codecs"]}), {", ".join(png)}')
    (page / 'layout.json').write_text(json.dumps(layouts, indent=1))
    (page / 'runs.json').write_text(json.dumps(runs_for(layouts), indent=1))
    for name in ('march.html', 'index.html', 'serve.py'):
        shutil.copy(HERE / name, page / name)
    return page


# The order a device runs them in: the raymarch alone from decoded PNGs
# first (lighter, and it is the frame-time number), then each stream,
# smallest first, so a device that cannot decode 8K HEVC has given every
# other number before it fails. The keyframe encode only differs in its
# stream, so it has no PNG run.
RUN_ORDER = ['ctrl4k_g8', 'near8k_g8', 'native8k_g8', 'native8k_g8_key']
RUN_NAMES = {
    'ctrl4k_g8': '4K control, H.264',
    'near8k_g8': 'near-native 8K, HEVC',
    'native8k_g8': 'native 8K, HEVC, two frames a timestep',
    'native8k_g8_key': 'native 8K, HEVC, two frames, a keyframe every timestep',
}


def runs_for(layouts: dict) -> list[dict]:
    runs = [{'label': f'Raymarch only: {RUN_NAMES[k]}', 'query': f'plan={k}&src=png'}
            for k in RUN_ORDER if k in layouts and k != 'native8k_g8_key']
    runs += [{'label': f'Stream and seeks: {RUN_NAMES[k]}', 'query': f'plan={k}&src=video&seek=1'}
             for k in RUN_ORDER if k in layouts]
    # In a headset, stereo: the march alone at the headset's own
    # resolution and at half (the plan's fallback), then with the
    # native stream playing. Not part of Run all; the start page offers
    # them on a device that has immersive VR.
    if 'ctrl4k_g8' in layouts:
        runs += [{'label': 'In VR, raymarch only: 4K control, full resolution', 'query': 'plan=ctrl4k_g8&src=png&xr=1', 'xr': True},
                 {'label': 'In VR, raymarch only: 4K control, half resolution', 'query': 'plan=ctrl4k_g8&src=png&xr=1&xrscale=0.5', 'xr': True}]
    if 'native8k_g8' in layouts:
        runs.append({'label': f'In VR, with the stream: {RUN_NAMES["native8k_g8"]}', 'query': 'plan=native8k_g8&src=video&xr=1', 'xr': True})
        runs.append({'label': f'In VR, with the stream, half resolution: {RUN_NAMES["native8k_g8"]}', 'query': 'plan=native8k_g8&src=video&xr=1&xrscale=0.5', 'xr': True})
    # Phase 4e-3 of the volume plan: what the readout's reads cost the
    # playing stream, waiting for the GPU (sync) and not (pbo), each beside
    # the same run without them; and two ways to copy the reads out that
    # do not wait: one buffer a read instead of one a level (pack), and
    # the copy in a task of its own after the frame (collect=task). Twice
    # over, since one run of each did not separate the stream's own
    # dropped frames from the reads'. A group of their own on the start
    # page, not part of Run all.
    modes = (('', 'no reads'), ('&readback=sync', 'reads that wait'), ('&readback=pbo', 'reads that do not wait'),
             ('&readback=pbo&pack=1', 'reads that do not wait, one buffer a read'),
             ('&readback=pbo&collect=task', 'reads that do not wait, copied out after the frame'))
    for n in (1, 2):
        for k in ('ctrl4k_g8', 'native8k_g8'):
            if k not in layouts:
                continue
            for mode, says in modes:
                query = f'plan={k}&src=video&steps=64&seconds=8{mode}&pass={n}'
                runs.append({'label': f'Readout reads, {says}: {RUN_NAMES[k]} (pass {n})', 'query': query, 'readback': True})
    return runs


def codec_string(mp4: Path) -> str:
    """The RFC 6381 `codecs` value for an MP4's video track, read from
    its avcC or hvcC box inside `moov` (ISO/IEC 14496-15 Annex E)."""
    data = mp4.read_bytes()
    i, moov = 0, None
    while i + 8 <= len(data):
        size, kind = struct.unpack('>I4s', data[i:i + 8])
        if size == 1:
            size = struct.unpack('>Q', data[i + 8:i + 16])[0]
        elif size == 0:
            size = len(data) - i
        if kind == b'moov':
            moov = data[i:i + size]
            break
        if size < 8:
            break
        i += size
    if moov is None:
        raise ValueError(f'{mp4.name}: no moov box')
    j = moov.find(b'avcC')
    if j >= 0:
        # The sample entry ahead of the box names it: avc1 keeps its
        # parameter sets in avcC, avc3 carries them in the stream.
        entry = 'avc1' if moov.rfind(b'avc1', 0, j) > moov.rfind(b'avc3', 0, j) else 'avc3'
        prof, compat, level = moov[j + 5], moov[j + 6], moov[j + 7]
        return f'{entry}.{prof:02X}{compat:02X}{level:02X}'
    j = moov.find(b'hvcC')
    if j >= 0:
        entry = 'hvc1' if b'hvc1' in moov[:j] else 'hev1'
        b = moov[j + 5]
        space, tier, prof = b >> 6, (b >> 5) & 1, b & 31
        compat = int(f'{int.from_bytes(moov[j + 6:j + 10], "big"):032b}'[::-1], 2)
        cons = moov[j + 10:j + 16].rstrip(b'\0')
        level = moov[j + 16]
        s = f'{entry}.{"" if space == 0 else "ABC"[space - 1]}{prof}.{compat:X}.{"LH"[tier]}{level}'
        return s + ''.join(f'.{c:X}' for c in cons)
    raise ValueError(f'{mp4.name}: no avcC or hvcC box')


def duration_s(mp4: Path) -> float:
    r = subprocess.run(['ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', str(mp4)],
                       capture_output=True, text=True, check=True)
    return float(r.stdout.strip())


def bundle(page: Path, out: Path) -> Path:
    """Everything a device run needs, and nothing it does not: no
    headless artefacts (the VP9 copies), no earlier results."""
    path = out / 'volume-spike-devices.zip'
    keep = ['index.html', 'march.html', 'serve.py', 'layout.json', 'runs.json', 'README.txt']
    layouts = json.loads((page / 'layout.json').read_text())
    for L in layouts.values():
        keep += [L['video'], *L['png']]
    (page / 'README.txt').write_text(BUNDLE_README)
    with zipfile.ZipFile(path, 'w', zipfile.ZIP_STORED) as z:
        for name in dict.fromkeys(keep):
            if (page / name).exists():
                z.write(page / name, f'volume-spike-devices/{name}')
    return path


BUNDLE_README = """Volume march: device runs (Phase 0 of docs/VOLUMETRIC_DATA_PLAN.md)

1. Unzip this folder on a computer on the same network as the devices.
2. In the folder, run:   python3 serve.py
   (Python 3, nothing else. It prints an address like http://192.168.1.20:8792/)
3. On each device (desktop Chrome, the iPhone in Safari, the Quest 3's
   browser), open that address, type a device name, press "Run all",
   and leave the device alone, plugged in, until the page comes back
   (about five minutes). Each run gives up after three minutes and moves on.

   Keep the screen on throughout: a locked or sleeping screen stops the
   run, and its result is marked as interrupted.
   - iPhone: turn Low Power Mode off first (it slows the phone, locks
     the screen after 30 s and can stop the video playing), then set
     Settings > Display & Brightness > Auto-Lock to Never. Put both back
     afterwards.
   - Quest: keep it on your head, or it sleeps when you take it off.
   - Desktop: keep the browser tab in front and uncovered, with the
     display on. A covered or minimised window counts as hidden, so do
     not bring this terminal over it while it runs.

   If the page crashes or reloads during a run, let it reload (or reload
   it yourself): it records that run as crashed and moves on.
4. Each run's numbers land in results/ next to serve.py and are
   summarised in the terminal. Send the results/ folder back.

If your computer's firewall asks, allow Python to accept incoming
connections. The server answers anyone on your network while it runs;
stop it with Ctrl+C when you are done.
"""



def vp9_copies(page: Path) -> None:
    """VP9 copies of the 4K control (one frame a timestep) and the
    native plan (two, with headers), so headless Chromium can drive the
    video path. Straight from the decoded Y'CbCr, so the range handling
    is untouched; a second lossy generation the headers must survive."""
    for key in ('ctrl4k_g8', 'native8k_g8'):
        mp4 = page / Path(PLANS[key][1]).name
        webm = mp4.with_suffix('.webm')
        if not mp4.exists() or (webm.exists() and webm.stat().st_mtime >= mp4.stat().st_mtime):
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
    if getattr(args, 'bundle', False):
        path = bundle(page, out)
        print(f'  {path} ({path.stat().st_size / 1e6:.0f} MB): unzip, then `python3 serve.py` in the folder')
    if getattr(args, 'serve', False):
        devserver.serve(page)
    elif getattr(args, 'headless', False):
        headless(page)
