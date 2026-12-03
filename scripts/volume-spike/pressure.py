# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 The Zyra Project

"""Phase 0's two pressure measurements (`docs/VOLUMETRIC_DATA_PLAN.md`
§Pressure and hybrid levels, §Pressure, for the readout).

**Hypsometric heights against HRRR's own.** HRRR's `wrfprs` publishes
the inputs (`TMP`, `SPFH` on 40 isobaric levels, `PRES:surface`,
`HGT:surface`) and the answer (`HGT` on the same levels) side by side.
Heights are integrated up from the surface, layer by layer,

    dZ = (R_d / g0) * mean(T_v) * ln(p1 / p2),   T_v = T (1 + 0.608 q)

never from an underground level, and compared column by column. Three
references sit beside it: the first layer anchored on the first level's
temperature instead of the 2 m one (for a source that publishes no 2 m
field), plain rather than virtual temperature (what forgetting the
moisture costs), and the US Standard Atmosphere 1976 (the conversion
the plan refuses by default).

**Carried pressure after encode/decode.** The plan's optional pressure
slots: surface pressure as a full-resolution tile, and `p / p_s` at
each target height as low-resolution sub-tiles with per-level ranges,
4x4 in one slot. They are packed beside 13 smoke levels and the
elevation tile (16 slots, one frame), encoded through the same argv as
the atlas, decoded, and pressure is reconstructed the way a reader
would (`p_s` at the texel times the ratio sampled bilinearly) and
compared in hPa with HRRR's own pressure at that height.
"""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

import numpy as np

import atlas
import hrrr

R_D = 287.05
G0 = hrrr.G0

PRESSURE_HEIGHTS_M = [0, 250, 500, 1000, 1500, 2000, 3000, 4000, 5000, 6000, 8000, 10000, 12000]


# --- hypsometric ----------------------------------------------------------

def std_atmosphere_height(p_pa: np.ndarray) -> np.ndarray:
    """US Standard Atmosphere 1976 geopotential height, to 20 km."""
    t0, lapse, p0 = 288.15, 0.0065, 101325.0
    p11, t11 = 22632.06, 216.65
    z_trop = t0 / lapse * (1 - (p_pa / p0) ** (R_D * lapse / G0))
    z_strat = 11000 + R_D * t11 / G0 * np.log(p11 / p_pa)
    return np.where(p_pa >= p11, z_trop, z_strat)


def hypsometric(levels_pa: np.ndarray, t: np.ndarray, q: np.ndarray, ps: np.ndarray, zs: np.ndarray,
                t_sfc: np.ndarray | None, q_sfc: np.ndarray | None, virtual: bool = True) -> np.ndarray:
    """Integrate geopotential height up each column. `levels_pa` is
    descending (bottom first); `t`, `q` are `(levels, ny, nx)`. Levels at
    or below the surface come back NaN. With no surface temperature the
    first layer takes the first level above ground's T_v throughout."""
    tv = t * (1 + 0.608 * q) if virtual else t
    if t_sfc is not None:
        tv_s = (t_sfc * (1 + 0.608 * q_sfc)) if virtual else t_sfc
    out = np.full(t.shape, np.nan, np.float32)
    z_prev = zs.astype(np.float64)
    p_prev = ps.astype(np.float64)
    tv_prev = np.full(ps.shape, np.nan)
    started = np.zeros(ps.shape, bool)
    for k, p in enumerate(levels_pa):
        above = p < ps
        first = above & ~started
        # The first layer runs from the surface to the first level above
        # it: anchored on the 2 m temperature when there is one, else on
        # that level's own. Every later layer averages its two levels.
        first_tv = 0.5 * (tv_s + tv[k]) if t_sfc is not None else tv[k]
        layer_tv = np.where(first, first_tv, 0.5 * (tv_prev + tv[k])).astype(np.float64)
        z_new = z_prev + R_D / G0 * layer_tv * np.log(p_prev / p)
        out[k] = np.where(above, z_new, np.nan)
        z_prev = np.where(above, z_new, z_prev)
        p_prev = np.where(above, p, p_prev)
        tv_prev = np.where(above, tv[k], tv_prev)
        started |= above
    return out


def level_stats(err: np.ndarray, levels_hpa: list[float]) -> list[dict]:
    rows = []
    for k, p in enumerate(levels_hpa):
        e = err[k][np.isfinite(err[k])]
        if e.size == 0:
            continue
        a = np.abs(e)
        rows.append({'hPa': p, 'n': int(e.size), 'bias_m': float(e.mean()), 'rms_m': float(np.sqrt((e ** 2).mean())),
                     'p95_abs_m': float(np.percentile(a, 95)), 'max_abs_m': float(a.max())})
    return rows


def run_hypsometric(cache: Path, date: str, cycle: int, fhr: int) -> dict:
    url = hrrr.file_url(date, cycle, fhr, 'wrfprs')
    grib = hrrr.fetch(url, r'^((HGT|TMP|SPFH):[0-9.]+ mb|PRES:surface|HGT:surface|(TMP|SPFH):2 m above ground)$',
                      cache / f'prs_{date}_t{cycle:02d}z_f{fhr:02d}.grib2')
    f = hrrr.read_fields(grib)
    levels = sorted({k[2] for k in f if k[0] == 'gh' and k[1] == 'isobaricInhPa'}, reverse=True)
    # eccodes reports 1013.2 hPa as level 1013; read the exact value.
    levels_pa = np.array([101320.0 if lv == 1013 else lv * 100.0 for lv in levels])
    # float32 storage; each layer's integration step runs in float64.
    hgt = np.stack([f[('gh', 'isobaricInhPa', lv)] for lv in levels])
    t = np.stack([f[('t', 'isobaricInhPa', lv)] for lv in levels])
    q = np.stack([f[('q', 'isobaricInhPa', lv)] for lv in levels])
    ps = f[('sp', 'surface', 0)].astype(np.float64)
    zs = f[('orog', 'surface', 0)].astype(np.float64)
    t2 = f[('2t', 'heightAboveGround', 2)].astype(np.float64)
    q2 = f[('2sh', 'heightAboveGround', 2)].astype(np.float64)
    del f

    def err(z):
        return np.where(np.isfinite(z), z - hgt, np.nan)

    levels_hpa = [p / 100 for p in levels_pa]
    out = {'fhr': fhr, 'columns': int(ps.size)}
    out['hypsometric_2m'] = level_stats(err(hypsometric(levels_pa, t, q, ps, zs, t2, q2)), levels_hpa)
    out['hypsometric_no2m'] = level_stats(err(hypsometric(levels_pa, t, q, ps, zs, None, None)), levels_hpa)
    out['plain_temperature'] = level_stats(err(hypsometric(levels_pa, t, q, ps, zs, t2, q2, virtual=False)),
                                           levels_hpa)
    above = levels_pa[:, None, None] < ps[None]
    std = np.where(above, std_atmosphere_height(levels_pa)[:, None, None] - hgt, np.nan)
    out['standard_atmosphere'] = level_stats(std, levels_hpa)
    return out


# --- carried pressure -----------------------------------------------------

def pressure_on_heights(cache: Path, date: str, cycle: int, fhr: int, targets: list[float]):
    """HRRR's own pressure at each target height above ground, per
    column, interpolated linearly in ln p; and the surface pressure."""
    nat = hrrr.fetch(hrrr.file_url(date, cycle, fhr, 'wrfnat'),
                     r'^(PRES|HGT):(\d+ hybrid level|surface)$',
                     cache / f'natp_{date}_t{cycle:02d}z_f{fhr:02d}.grib2')
    f = hrrr.read_fields(nat)
    lat, _ = hrrr.grid_latlon(nat)
    pres = hrrr.stack(f, 'pres')
    hgt = hrrr.stack(f, 'gh')
    ps = f[('sp', 'surface', 0)].astype(np.float64)
    zs = hrrr.geometric_height(f[('orog', 'surface', 0)].astype(np.float64), lat)
    del f
    z_agl = (hrrr.geometric_height(hgt.astype(np.float64), lat[None]) - zs[None]).astype(np.float32)
    zcol = np.concatenate([np.zeros((1, *ps.shape), np.float32), z_agl])
    lnp = np.concatenate([np.log(ps)[None], np.log(pres.astype(np.float64))]).astype(np.float64)
    del pres, hgt, z_agl
    out = np.empty((len(targets), *ps.shape), np.float32)
    rows, cols = np.arange(ps.shape[0])[:, None], np.arange(ps.shape[1])[None, :]
    for i, h in enumerate(targets):
        above = (zcol <= h).sum(axis=0)
        lo = np.clip(above - 1, 0, zcol.shape[0] - 2)
        hi = lo + 1
        z0, z1 = zcol[lo, rows, cols], zcol[hi, rows, cols]
        w = (h - z0) / np.maximum(z1 - z0, 1e-6)
        out[i] = np.exp(lnp[lo, rows, cols] + w * (lnp[hi, rows, cols] - lnp[lo, rows, cols]))
    return out, ps


def bilinear_footprint(sw: int, sh: int, w: int, h: int):
    """The source texels LINEAR sampling reads at each texel centre of a
    `w x h` raster spanning the same box as an `sw x sh` one, and the
    weights: `x0, x1, fx` along a row, `y0, y1, fy` down a column."""
    x = (np.arange(w) + 0.5) * sw / w - 0.5
    y = (np.arange(h) + 0.5) * sh / h - 0.5
    x0 = np.clip(np.floor(x).astype(int), 0, sw - 1)
    y0 = np.clip(np.floor(y).astype(int), 0, sh - 1)
    x1, y1 = np.clip(x0 + 1, 0, sw - 1), np.clip(y0 + 1, 0, sh - 1)
    fx, fy = np.clip(x - x0, 0, 1)[None, :], np.clip(y - y0, 0, 1)[:, None]
    return x0, x1, fx, y0, y1, fy


def bilinear_resample(src: np.ndarray, w: int, h: int) -> np.ndarray:
    """What LINEAR sampling of a low-resolution raster spanning the same
    box returns at each texel centre of a `w x h` raster."""
    sh, sw = src.shape
    x0, x1, fx, y0, y1, fy = bilinear_footprint(sw, sh, w, h)
    a = src[y0][:, x0] * (1 - fx) + src[y0][:, x1] * fx
    b = src[y1][:, x0] * (1 - fx) + src[y1][:, x1] * fx
    return a * (1 - fy) + b * fy


def fill_nearest(a: np.ndarray) -> np.ndarray:
    """Each no-data texel takes its nearest valid neighbour's value.

    Outside HRRR's domain the fields are NaN, which encodes as code 0,
    and code 0 in a ratio tile decodes as that level's lowest ratio. A
    linear sample near the domain edge then blends a value from the far
    end of the range into a valid texel, and the hard step from data to
    zero rings under the codec. Dilating before encoding removes both,
    the same reasoning as a gutter, and is what a planner must do to any
    tile the client samples linearly."""
    from scipy import ndimage
    bad = ~np.isfinite(a)
    if not bad.any():
        return a
    idx = ndimage.distance_transform_edt(bad, return_distances=False, return_indices=True)
    return a[tuple(idx)]


def run_carried(cache: Path, out_dir: Path, date: str, cycle: int, hours: list[int], crf: int,
                dilate: bool = True) -> dict:
    """Pack pressure as the plan does, encode, decode, and compare the
    client's reconstruction with HRRR's own. `dilate=False` is the
    control: no-data left as code 0, to measure what dilation buys."""
    fill = fill_nearest if dilate else (lambda a: a)
    plan = atlas.near8k(8)
    rw, rh = plan.raster
    sub_pitch = (plan.pitch[0] // 4, plan.pitch[1] // 4)
    sub_raster = (sub_pitch[0] - 2 * plan.gutter, sub_pitch[1] - 2 * plan.gutter)
    grid = None
    smoke_idx = [hrrr.TARGET_HEIGHTS_M.index(h) for h in PRESSURE_HEIGHTS_M]

    truth, ps_all, smoke, elev_m = [], [], [], None
    for fhr in hours:
        hs, grib = hrrr.build_hour(cache, date, cycle, fhr)
        grid = grid or hrrr.read_grid(grib)
        p, ps = pressure_on_heights(cache, date, cycle, fhr, PRESSURE_HEIGHTS_M)
        truth.append(p)
        ps_all.append(ps)
        smoke.append(hs.smoke[smoke_idx])
        elev_m = hs.surface_m
    rg = atlas.Regridder(grid)
    inside = rg.index(rw, rh) >= 0
    vmax = float(np.percentile(np.concatenate([s[:, ::4, ::4].ravel() for s in smoke]), 99.9))
    ps_lo = np.floor(min(float(np.nanmin(p)) for p in ps_all) / 100) * 100
    ps_hi = np.ceil(max(float(np.nanmax(p)) for p in ps_all) / 100) * 100
    ratios = [(p / ps[None]).astype(np.float32) for p, ps in zip(truth, ps_all)]
    rlo = [float(min(r[i].min() for r in ratios)) for i in range(len(PRESSURE_HEIGHTS_M))]
    rhi = [float(max(r[i].max() for r in ratios)) for i in range(len(PRESSURE_HEIGHTS_M))]

    def pad(src, pitch):
        return np.pad(src, ((plan.gutter, pitch[1] - src.shape[0] - plan.gutter),
                            (plan.gutter, pitch[0] - src.shape[1] - plan.gutter)), mode='edge')

    from scipy import ndimage
    # The core is in-domain texels more than two ratio sub-texels from
    # the domain's edge. `touched` is the in-domain texels whose bilinear
    # ratio sample gives weight to a sub-texel outside the domain: the
    # ones the dilation's fill reaches directly (through the codec it
    # reaches further, a little). The band between is reported too, the
    # same population in the dilated run and the control.
    edge_px = 2 * max(rw / sub_raster[0], rh / sub_raster[1])
    edge = inside & (ndimage.distance_transform_edt(inside) <= edge_px)
    core = inside & ~edge
    outside_sub = rg.index(*sub_raster) < 0
    x0, x1, fx, y0, y1, fy = bilinear_footprint(sub_raster[0], sub_raster[1], rw, rh)
    touched = inside & ((outside_sub[y0][:, x0] & ((1 - fx) * (1 - fy) > 0))
                        | (outside_sub[y0][:, x1] & (fx * (1 - fy) > 0))
                        | (outside_sub[y1][:, x0] & ((1 - fx) * fy > 0))
                        | (outside_sub[y1][:, x1] & (fx * fy > 0)))
    elev = atlas.to_codes(rg.apply(elev_m, rw, rh), -100, 4000)
    frames, sources = [], []
    for step in range(len(hours)):
        frame = np.zeros((plan.frame[1], plan.frame[0]), np.uint8)
        tiles = [atlas.to_codes(rg.apply(lv, rw, rh), 0.0, vmax) for lv in smoke[step]]
        tiles += [elev, atlas.to_codes(fill(rg.apply(ps_all[step], rw, rh)), ps_lo, ps_hi)]
        for slot, tile in enumerate(tiles):
            x, y = plan.slot_origin(slot)
            frame[y:y + plan.pitch[1], x:x + plan.pitch[0]] = pad(tile, plan.pitch)
        x15, y15 = plan.slot_origin(15)
        sub_codes = []
        for i in range(len(PRESSURE_HEIGHTS_M)):
            c = atlas.to_codes(fill(rg.apply(ratios[step][i], *sub_raster)), rlo[i], rhi[i])
            sub_codes.append(c)
            sx, sy = x15 + (i % 4) * sub_pitch[0], y15 + (i // 4) * sub_pitch[1]
            frame[sy:sy + sub_pitch[1], sx:sx + sub_pitch[0]] = pad(c, sub_pitch)
        frames.append(frame)
        sources.append(sub_codes)

    path = out_dir / f'pressure_near8k_g8_p3_crf{crf}{"" if dilate else "_undilated"}.mp4'
    enc = subprocess.Popen(atlas.encode_args(plan, path, 3, False, crf), stdin=subprocess.PIPE)
    for fr in frames:
        enc.stdin.write(fr.tobytes())
    enc.stdin.close()
    if enc.wait() != 0:
        raise RuntimeError('pressure encode failed')

    expand = atlas.expand_lut()
    hold = 10
    per_level = {h: [] for h in PRESSURE_HEIGHTS_M}
    per_level_nocodec = {h: [] for h in PRESSURE_HEIGHTS_M}
    per_level_edge = {h: [] for h in PRESSURE_HEIGHTS_M}
    per_level_touched = {h: [] for h in PRESSURE_HEIGHTS_M}
    per_level_touched_nocodec = {h: [] for h in PRESSURE_HEIGHTS_M}
    worst, worst_edge = [], []
    surface_r = rg.apply(elev_m, rw, rh)
    lat_r = 53 - (np.arange(rh) + 0.5) * 32 / rh
    lon_r = -134 + (np.arange(rw) + 0.5) * 74 / rw
    decoded = 0
    for n, y in enumerate(atlas.decode_y(path, *plan.frame)):
        decoded = n + 1
        step, pos = divmod(n, hold)
        if pos != 0 or step < len(hours) // 2:
            continue
        x14, y14 = plan.raster_origin(14)
        ps_dec = expand[y[y14:y14 + rh, x14:x14 + rw]].astype(np.float64) / 255 * (ps_hi - ps_lo) + ps_lo
        ps_src = frames[step][y14:y14 + rh, x14:x14 + rw].astype(np.float64) / 255 * (ps_hi - ps_lo) + ps_lo
        for i, hgt in enumerate(PRESSURE_HEIGHTS_M):
            sx = x15 + (i % 4) * sub_pitch[0] + plan.gutter
            sy = y15 + (i // 4) * sub_pitch[1] + plan.gutter
            dec = expand[y[sy:sy + sub_raster[1], sx:sx + sub_raster[0]]].astype(np.float64)
            r_dec = rlo[i] + dec / 255 * (rhi[i] - rlo[i])
            r_src = rlo[i] + sources[step][i].astype(np.float64) / 255 * (rhi[i] - rlo[i])
            p_dec = ps_dec * bilinear_resample(r_dec, rw, rh)
            p_nocodec = ps_src * bilinear_resample(r_src, rw, rh)
            p_true = rg.apply(truth[step][i], rw, rh)
            e = (p_dec - p_true) / 100
            e0 = (p_nocodec - p_true) / 100
            per_level[hgt].append(e[core])
            per_level_nocodec[hgt].append(e0[core])
            per_level_edge[hgt].append(e[edge])
            per_level_touched[hgt].append(e[touched])
            per_level_touched_nocodec[hgt].append(e0[touched])
            for mask, into in ((core, worst), (edge, worst_edge)):
                j = np.nanargmax(np.where(mask, np.abs(e), -1))
                jy, jx = divmod(int(j), rw)
                into.append({'height_m': hgt, 'step': step, 'err_hPa': float(e[jy, jx]),
                             'lat': float(lat_r[jy]), 'lon': float(lon_r[jx]),
                             'surface_m': float(surface_r[jy, jx])})

    if decoded != hold * len(hours):
        raise RuntimeError(f'{path.name}: decoded {decoded} frames, expected {hold * len(hours)}')

    def stats(d):
        rows = []
        for h, es in d.items():
            a = np.abs(np.concatenate(es))
            a = a[np.isfinite(a)]
            rows.append({'height_m': h, 'mean_abs_hPa': float(a.mean()), 'p95_hPa': float(np.percentile(a, 95)),
                         'p99_hPa': float(np.percentile(a, 99)), 'max_hPa': float(a.max())})
        return rows

    worst.sort(key=lambda w: -abs(w['err_hPa']))
    worst_edge.sort(key=lambda w: -abs(w['err_hPa']))
    return {'crf': crf, 'dilated': dilate, 'bytes': path.stat().st_size,
            'surface_range_hPa': [ps_lo / 100, ps_hi / 100],
            'ratio_ranges': list(zip(PRESSURE_HEIGHTS_M, rlo, rhi)), 'sub_raster': sub_raster,
            'edge_band_px': edge_px, 'core_texels': int(core.sum()), 'edge_texels': int(edge.sum()),
            'touched_texels': int(touched.sum()),
            'after_codec': stats(per_level), 'no_codec': stats(per_level_nocodec),
            'edge_after_codec': stats(per_level_edge), 'touched_after_codec': stats(per_level_touched),
            'touched_no_codec': stats(per_level_touched_nocodec),
            'worst': worst[:12], 'worst_edge': worst_edge[:6]}


def main(cache: Path, out_dir: Path, date: str, cycle: int) -> None:
    out_dir.mkdir(exist_ok=True)
    path = out_dir / 'pressure.json'
    results = json.loads(path.read_text()) if path.exists() else {}
    if 'hypsometric' not in results:
        results['hypsometric'] = [run_hypsometric(cache, date, cycle, fhr) for fhr in (1, 6)]
        path.write_text(json.dumps(results, indent=1))
    for h in results['hypsometric']:
        print(f"f{h['fhr']:02d} hypsometric (2 m anchor) vs HRRR HGT, by level:")
        for name in ('hypsometric_2m', 'hypsometric_no2m', 'plain_temperature', 'standard_atmosphere'):
            rows = h[name]
            worst = max(rows, key=lambda r: r['rms_m'])
            worst95 = max(rows, key=lambda r: r['p95_abs_m'])
            print(f"  {name:<20} rms {min(r['rms_m'] for r in rows):6.1f}..{worst['rms_m']:6.1f} m"
                  f" (worst at {worst['hPa']:.0f} hPa)  worst p95 {worst95['p95_abs_m']:6.1f} m"
                  f" at {worst95['hPa']:.0f} hPa")
    results['carried'] = [run_carried(cache, out_dir, date, cycle, list(range(1, 7)), 18, dilate)
                          for dilate in (True, False)]
    for c in results['carried']:
        print(f"carried pressure, CRF {c['crf']}, {'dilated' if c['dilated'] else 'UNDILATED control'}: "
              f"sub-raster {c['sub_raster']}, {c['touched_texels']} texels read outside the domain")
        for a, b in zip(c['after_codec'], c['no_codec']):
            print(f"  {a['height_m']:>6} m  codec mean {a['mean_abs_hPa']:.2f} p99 {a['p99_hPa']:.2f} "
                  f"max {a['max_hPa']:.2f} hPa   (no codec: mean {b['mean_abs_hPa']:.2f} max {b['max_hPa']:.2f})")
        for e, t, t0 in zip(c['edge_after_codec'], c['touched_after_codec'], c['touched_no_codec']):
            print(f"  {e['height_m']:>6} m  edge band: mean {e['mean_abs_hPa']:.2f} max {e['max_hPa']:.2f}"
                  f"   read-outside: mean {t['mean_abs_hPa']:.2f} p99 {t['p99_hPa']:.2f} max {t['max_hPa']:.2f}"
                  f" (no codec max {t0['max_hPa']:.2f}) hPa")
    path.write_text(json.dumps(results, indent=1))
