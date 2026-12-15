# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 The Zyra Project

"""Phase 0 of `docs/VOLUMETRIC_DATA_PLAN.md`: does a packed volume
survive the video path, and what does it cost?

Usage (from the repo root; needs ffmpeg with libx264 and libx265,
numpy, scipy, and `pip install eccodes`; the page check also needs
Node and Playwright, and the full matrix about 8 GB of memory):

    python3 scripts/volume-spike/spike.py levels     # fetch HRRR, put on heights
    python3 scripts/volume-spike/spike.py atlas      # pack, encode, decode, measure
    python3 scripts/volume-spike/spike.py pressure   # hypsometric + carried pressure
    python3 scripts/volume-spike/spike.py page       # bundle the march page
    python3 scripts/volume-spike/spike.py page --serve      # ...and serve it to devices
    python3 scripts/volume-spike/spike.py page --headless   # ...or check it in Chromium
    python3 scripts/volume-spike/spike.py page --bundle     # ...or zip it for devices

Every stage caches under `scripts/volume-spike/.cache/` (or `--cache`),
and results land in `scripts/volume-spike/out/`. Both are gitignored:
the HRRR records alone are ~150 MB an hour.

The case is the 7 June 2023 Canadian wildfire smoke over the
Northeast, HRRR's 15z run, forecast hours 1-12: smoke both aloft and
at the surface, over terrain, which is what a volume is for.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import atlas  # noqa: E402
import hrrr   # noqa: E402

DATE, CYCLE, HOURS = '20230607', 15, list(range(1, 13))


def load_hours(cache: Path) -> tuple[list[hrrr.HourStack], hrrr.LambertGrid]:
    stacks, grib = [], None
    for fhr in HOURS:
        hs, grib = hrrr.build_hour(cache, DATE, CYCLE, fhr)
        stacks.append(hs)
        print(f'  f{fhr:02d} on heights', flush=True)
    return stacks, hrrr.read_grid(grib)


def value_ranges(stacks: list[hrrr.HourStack]) -> tuple[float, float, float]:
    """`vmax` from p99.9 across every level and timestep (the plan's
    step 3; never autoscaled), and a fixed elevation range."""
    sample = np.concatenate([s.smoke[:, ::4, ::4].ravel() for s in stacks])
    sample = sample[np.isfinite(sample)]
    vmax = float(np.percentile(sample, 99.9))
    elev = stacks[0].surface_m
    return vmax, float(np.floor(elev.min() / 100) * 100), float(np.ceil(elev.max() / 100) * 100)


def rasters(plan: atlas.Plan, regrid: atlas.Regridder, stacks, vmax, zmin, zmax):
    rw, rh = plan.raster
    elev = atlas.to_codes(regrid.apply(stacks[0].surface_m, rw, rh, plan.bbox), zmin, zmax)
    steps = []
    for s in stacks:
        levels = [atlas.to_codes(regrid.apply(lv, rw, rh, plan.bbox), 0.0, vmax) for lv in s.smoke]
        steps.append((levels, elev))
    return steps


def cmd_levels(args) -> None:
    load_hours(args.cache)


def cmd_atlas(args) -> None:
    stacks, grid = load_hours(args.cache)
    vmax, zmin, zmax = value_ranges(stacks)
    print(f'vmax {vmax:.3e} kg m-3 (p99.9), elevation {zmin:.0f}..{zmax:.0f} m')
    regrid = atlas.Regridder(grid)
    to_y = np.load(args.cache / 'gray_to_y.npy') if (args.cache / 'gray_to_y.npy').exists() \
        else measure_gray_to_y(args.cache)
    out = HERE / 'out'
    out.mkdir(exist_ok=True)

    # (plan, playback_fps, keyframe at every timestep, CRF). The
    # production cadence is playback_fps 3: each timestep held for ten
    # copies at 30 fps. playback_fps 15 is the hard case, two copies.
    matrix = []
    for g in (0, 4, 8, 16):                      # gutters, real box and stress box
        for stress in (False, True):
            matrix += [(atlas.near8k(g, stress), 3, False, 18), (atlas.ctrl4k(g, stress), 3, False, 18)]
    matrix += [(atlas.flat4k(6), 3, False, 18)]  # today's 2D path, same field
    for crf in (18, 12, 6):                      # F = 1 against F = 2 at equal error
        matrix += [(atlas.near8k(8), 3, False, crf), (atlas.native8k(), 3, False, crf)]
    matrix += [(atlas.native8k(), 3, True, 18)]
    matrix += [(atlas.near8k(8), 15, False, 18), (atlas.native8k(), 15, False, 18),
               (atlas.native8k(), 15, True, 18), (atlas.ctrl4k(8), 15, False, 18)]
    seen, unique = set(), []
    for m in matrix:
        key = (m[0].name, m[1], m[2], m[3])
        if key not in seen:
            seen.add(key)
            unique.append(m)
    matrix = unique

    def label(m) -> str:
        return f'{m[0].name}_p{m[1]}{"_key" if m[2] else ""}' + (f'_crf{m[3]}' if m[3] != 18 else '')
    if args.only:
        matrix = [m for m in matrix if any(o in label(m) for o in args.only)]
    # Resumable: entries already in the results file, written by this
    # version of the measurement (`schema`), are kept and skipped, so a
    # run killed partway (memory is shared and an 8K encode is large)
    # loses only the entry it was on. Entries from older code are
    # measured again. An encode already on disk is measured, not redone;
    # `atlas.run` refuses one that is short or, for a keyframe run, lacks
    # its keyframes, and says to delete it.
    results_path = out / ('results.json' if not args.only else 'results-partial.json')
    old = json.loads(results_path.read_text()) if results_path.exists() else []
    done = [d for d in old if d.get('schema') == atlas.RESULT_SCHEMA]
    names = {d['name'] for d in done}
    # Encode times survive a re-measurement: taken from the results file
    # or any copy of an earlier one beside it (`results-v*.json`), the
    # first that knows the time winning.
    prior: dict[str, float] = {}
    for f in [results_path, *sorted(out.glob('results-v*.json'), reverse=True)]:
        for d in (old if f == results_path else json.loads(f.read_text()) if f.exists() else []):
            if d.get('encode_s') is not None:
                prior.setdefault(d['name'], d['encode_s'])
    cache_rasters: dict[str, list] = {}
    for m in matrix:
        plan, fps, key, crf = m
        if label(m) in names:
            continue
        if plan.name not in cache_rasters:
            cache_rasters = {plan.name: rasters(plan, regrid, stacks, vmax, zmin, zmax)}
        r = atlas.run(plan, cache_rasters[plan.name], to_y, fps, key, out,
                      steady_from=len(stacks) // 2, crf=crf, reuse=True)
        if r.reused:
            r.encode_s = prior.get(label(m))
        print_result(r)
        done.append(atlas.result_json(r))
        # Older-schema entries stay in the file until measured again, so a
        # run that dies first loses nothing, encode times included. The
        # write is atomic, so a kill mid-write cannot leave a file the
        # next resume fails to parse.
        measured = {d['name'] for d in done}
        stale = [d for d in old if d.get('schema') != atlas.RESULT_SCHEMA and d['name'] not in measured]
        tmp = results_path.with_name(results_path.name + '.tmp')
        tmp.write_text(json.dumps(done + stale, indent=1))
        tmp.replace(results_path)
    if not args.only:
        device_encodes(out, stacks, regrid, to_y, vmax, zmin, zmax)


def device_encodes(out: Path, stacks, regrid, to_y, vmax, zmin, zmax) -> None:
    """The device bundle's 8K streams: the matrix's production-cadence
    encodes again at `MAIN_TIER_8K_CAP_KBPS`, so they signal level 6.0
    Main tier rather than High. The device run asks whether a device
    decodes 8K HEVC at all, and a hardware decoder may refuse High tier
    without trying. Measured like the matrix, so the copy can be checked
    against it; resumable the same way."""
    dev = out / 'device'
    dev.mkdir(exist_ok=True)
    path = dev / 'results.json'
    done = [d for d in (json.loads(path.read_text()) if path.exists() else [])
            if d.get('schema') == atlas.RESULT_SCHEMA]
    names = {d['name'] for d in done}
    for plan, key in ((atlas.near8k(8), False), (atlas.native8k(), False), (atlas.native8k(), True)):
        if f'{plan.name}_p3{"_key" if key else ""}' in names:
            continue
        r = atlas.run(plan, rasters(plan, regrid, stacks, vmax, zmin, zmax), to_y, 3, key, dev,
                      steady_from=len(stacks) // 2, crf=18, reuse=True, cap_kbps=atlas.MAIN_TIER_8K_CAP_KBPS)
        print('device ', end='')
        print_result(r)
        done.append(atlas.result_json(r))
        tmp = path.with_name(path.name + '.tmp')
        tmp.write_text(json.dumps(done, indent=1))
        tmp.replace(path)


def measure_gray_to_y(cache: Path) -> np.ndarray:
    """The gray -> Y mapping ffmpeg's format conversion applies in front
    of the encoder, read off a ramp rather than assumed."""
    import subprocess
    ramp = np.tile(np.repeat(np.arange(256, dtype=np.uint8), 16), (64, 1))
    r = subprocess.run(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'gray',
                        '-s', '4096x64', '-i', '-', '-vf', 'scale=4096:64:flags=neighbor',
                        '-pix_fmt', 'yuv420p', '-f', 'rawvideo', '-'],
                       input=ramp.tobytes(), capture_output=True, check=True)
    y = np.frombuffer(r.stdout, np.uint8, 4096 * 64).reshape(64, 4096)
    lut = y[32, 8::16].copy()
    np.save(cache / 'gray_to_y.npy', lut)
    return lut


def print_result(r: atlas.Result) -> None:
    j = atlas.result_json(r)
    # No quotes inside a nested f-string's braces: that needs Python
    # 3.12, and the rest of the spike runs on 3.11.
    enc = '?' if j['encode_s'] is None else f'{j["encode_s"]:.0f}'
    head = (f'{j["name"]:<28} {j["bytes"] / 1e6:7.2f} MB {j["mbps"]:6.1f} Mbps  steady {j["steady_mbps"]:5.1f} Mbps'
            f'  enc {enc}s{" (reused)" if r.reused else ""}')
    if r.header_frames:
        head += f'  header bad {r.header_bad}/{r.header_frames}'
    print(head)
    for which in ('first', 'last'):
        cells = []
        for bucket in ('all', 'data', 'seam', 'interior', 'data_seam'):
            s = j['buckets'].get(f'steady/{which}/e2e/levels/{bucket}')
            if s and s['n']:
                cells.append(f'{bucket} {s["mae"]:.3f}/{s["max"]}/{100 * s["frac_over_1"]:.2f}%')
        c = j['buckets'].get(f'steady/{which}/codec/levels/data')
        if c and c['n']:
            cells.append(f'codec-data {c["mae"]:.3f}/{c["max"]}')
        print(f'    {which:<5} ' + '  '.join(cells))


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('stage', choices=['levels', 'atlas', 'pressure', 'page'])
    ap.add_argument('--cache', type=Path, default=HERE / '.cache')
    ap.add_argument('--only', nargs='*', help='run only matrix entries whose name contains one of these')
    ap.add_argument('--serve', action='store_true', help='page: serve out/page/ on the LAN for devices')
    ap.add_argument('--headless', action='store_true', help='page: functional check in Playwright Chromium')
    ap.add_argument('--bundle', action='store_true', help='page: zip the page and its server for devices')
    args = ap.parse_args()
    args.cache.mkdir(parents=True, exist_ok=True)
    if args.stage == 'levels':
        cmd_levels(args)
    elif args.stage == 'atlas':
        cmd_atlas(args)
    elif args.stage == 'pressure':
        import pressure
        pressure.main(args.cache, HERE / 'out', DATE, CYCLE)
    else:
        import page
        page.main(args, HERE / 'out')


if __name__ == '__main__':
    main()
