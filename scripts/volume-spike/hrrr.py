# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 The Zyra Project

"""HRRR for the volumetric Phase 0 spike: fetch, decode, put on heights.

Everything here is the pipeline half of `docs/VOLUMETRIC_DATA_PLAN.md`
done by hand, so Phase 0 can measure the format before zyra grows a
command for it:

- **fetch** pulls only the records the spike needs, by byte range from
  the `.idx` sidecar, off the open NODD bucket (`noaa-hrrr-bdp-pds`,
  which CI runners can reach; see the `terraviz-data-video` skill's
  data-sources reference).
- **decode** reads GRIB2 through eccodes (`pip install eccodes`, whose
  wheel bundles the library).
- **heights** gives every native level a geometric height above ground
  from HRRR's own geopotential height (the plan's default tier) and
  interpolates each column, linearly in height, onto the target
  heights. The gap between the ground and the lowest model level is
  filled from `MASSDEN:8 m above ground` (`nearSurface: 'field'`). For
  HRRR that record is byte-identical to hybrid level 1 (which sits
  10-11 m above ground), so 'field' here is 'held' in effect: a planner
  should notice a near-surface record that repeats a level and record
  `held`.

The result is cached on HRRR's own Lambert grid. Regridding to an
equirect tile is the atlas stage's job, because each packing plan wants
a different raster from the same columns.
"""

from __future__ import annotations

import math
import re
import subprocess
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path

import numpy as np

BUCKET = 'https://noaa-hrrr-bdp-pds.s3.amazonaws.com'

# The plan's fifteen target heights above ground (§The vertical
# coordinate): dense near the ground, where smoke lives.
TARGET_HEIGHTS_M = [0, 100, 250, 500, 1000, 1500, 2000, 2500, 3000,
                    4000, 5000, 6000, 8000, 10000, 12000]

# Standard gravity, against which GRIB's geopotential height is defined.
G0 = 9.80665


# --- geopotential -> geometric height ------------------------------------

def normal_gravity(lat_deg: np.ndarray | float) -> np.ndarray | float:
    """Normal gravity at sea level, Smithsonian Meteorological Tables
    (List 1968), m s^-2."""
    phi = np.radians(lat_deg)
    s2 = np.sin(phi) ** 2
    s2_2 = np.sin(2 * phi) ** 2
    return 9.780356 * (1 + 0.0052885 * s2 - 0.0000059 * s2_2)


def effective_radius(lat_deg: np.ndarray | float) -> np.ndarray | float:
    """The radius that makes gravity fall off correctly with height,
    Smithsonian Meteorological Tables, m."""
    phi = np.radians(lat_deg)
    gamma = normal_gravity(lat_deg)
    return 2 * gamma / (3.085462e-6 + 2.27e-9 * np.cos(2 * phi) - 2e-12 * np.cos(4 * phi))


def geometric_height(geopotential_m: np.ndarray, lat_deg: np.ndarray) -> np.ndarray:
    """`z = R Z / ((gamma / g0) R - Z)`, the plan's latitude-dependent
    form. At Z = 12 km: about +55 m at the equator, +23 m at 45 deg."""
    r = effective_radius(lat_deg)
    gamma = normal_gravity(lat_deg)
    return r * geopotential_m / ((gamma / G0) * r - geopotential_m)


# --- fetching ------------------------------------------------------------

@dataclass(frozen=True)
class Record:
    """One GRIB message, located by its `.idx` line."""
    number: int
    start: int
    end: int | None  # inclusive; None = to end of file
    var: str
    level: str


def file_url(date: str, cycle: int, fhr: int, product: str) -> str:
    return f'{BUCKET}/hrrr.{date}/conus/hrrr.t{cycle:02d}z.{product}f{fhr:02d}.grib2'


def curl(args: list[str]) -> bytes:
    # `--retry-all-errors`: a long-lived tunnel can be reset mid-body,
    # which curl reports as a short read (18) and does not retry alone.
    r = subprocess.run(['curl', '-sS', '--fail', '--retry', '5', '--retry-all-errors',
                        '--max-time', '300', *args],
                       capture_output=True, check=False)
    if r.returncode != 0:
        raise RuntimeError(f'curl {" ".join(args)} failed: {r.stderr.decode()[-500:]}')
    return r.stdout


def read_index(url: str) -> list[Record]:
    lines = curl([url + '.idx']).decode().strip().splitlines()
    parts = [ln.split(':') for ln in lines]
    out = []
    for i, p in enumerate(parts):
        end = int(parts[i + 1][1]) - 1 if i + 1 < len(parts) else None
        out.append(Record(int(p[0]), int(p[1]), end, p[3], p[4]))
    return out


def fetch(url: str, pattern: str, dest: Path) -> Path:
    """Download every record whose `VAR:level` matches `pattern` into one
    GRIB2 file (messages concatenated, which is a valid GRIB2 file).
    Skips the download when `dest` already exists."""
    if dest.exists():
        return dest
    rx = re.compile(pattern)
    records = [r for r in read_index(url) if rx.search(f'{r.var}:{r.level}')]
    if not records:
        raise RuntimeError(f'no record in {url}.idx matches {pattern!r}')

    def get(r: Record) -> bytes:
        rng = f'{r.start}-{r.end}' if r.end is not None else f'{r.start}-'
        body = curl(['-r', rng, url])
        if r.end is not None and len(body) != r.end - r.start + 1:
            raise RuntimeError(f'short range {rng} of {url}: {len(body)} bytes')
        return body

    with ThreadPoolExecutor(max_workers=4) as pool:
        blobs = list(pool.map(get, records))
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix('.part')
    tmp.write_bytes(b''.join(blobs))
    tmp.rename(dest)
    return dest


# --- decoding ------------------------------------------------------------

@dataclass(frozen=True)
class LambertGrid:
    """HRRR's Lambert conformal grid on a sphere, read off the GRIB.
    Rows run south to north (`jScansPositively`)."""
    nx: int
    ny: int
    lat1: float  # first grid point
    lon1: float
    lov: float   # central meridian
    latin1: float
    latin2: float
    dx: float
    dy: float
    radius: float

    def _cone(self) -> tuple[float, float]:
        p1, p2 = math.radians(self.latin1), math.radians(self.latin2)
        if abs(p1 - p2) < 1e-10:
            n = math.sin(p1)
        else:
            n = (math.log(math.cos(p1) / math.cos(p2))
                 / math.log(math.tan(math.pi / 4 + p2 / 2) / math.tan(math.pi / 4 + p1 / 2)))
        f = math.cos(p1) * math.tan(math.pi / 4 + p1 / 2) ** n / n
        return n, f

    def project(self, lat: np.ndarray, lon: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        """Latitude/longitude (degrees) -> fractional grid (i, j)."""
        n, f = self._cone()

        def xy(la, lo):
            rho = self.radius * f / np.tan(np.pi / 4 + np.radians(la) / 2) ** n
            dl = ((np.asarray(lo) - self.lov + 180) % 360) - 180
            theta = n * np.radians(dl)
            return rho * np.sin(theta), -rho * np.cos(theta)

        x0, y0 = xy(self.lat1, self.lon1)
        x, y = xy(lat, lon)
        return (x - x0) / self.dx, (y - y0) / self.dy


def _codes():
    import eccodes  # imported late so `--help` works without it
    return eccodes


def read_grid(path: Path) -> LambertGrid:
    ec = _codes()
    with open(path, 'rb') as fh:
        gid = ec.codes_grib_new_from_file(fh)
        try:
            if ec.codes_get(gid, 'gridType') != 'lambert':
                raise RuntimeError('expected a Lambert conformal grid')
            if ec.codes_get(gid, 'jScansPositively') != 1 or ec.codes_get(gid, 'iScansNegatively') != 0:
                raise RuntimeError('unexpected scanning mode')
            shape = ec.codes_get(gid, 'shapeOfTheEarth')
            radius = 6371229.0 if shape == 6 else float(ec.codes_get(gid, 'radius'))
            return LambertGrid(
                nx=ec.codes_get(gid, 'Nx'), ny=ec.codes_get(gid, 'Ny'),
                lat1=ec.codes_get(gid, 'latitudeOfFirstGridPointInDegrees'),
                lon1=ec.codes_get(gid, 'longitudeOfFirstGridPointInDegrees'),
                lov=ec.codes_get(gid, 'LoVInDegrees'),
                latin1=ec.codes_get(gid, 'Latin1InDegrees'),
                latin2=ec.codes_get(gid, 'Latin2InDegrees'),
                dx=float(ec.codes_get(gid, 'DxInMetres')), dy=float(ec.codes_get(gid, 'DyInMetres')),
                radius=radius,
            )
        finally:
            ec.codes_release(gid)


def read_fields(path: Path) -> dict[tuple[str, str, int], np.ndarray]:
    """Every message as `(shortName, typeOfLevel, level) -> (ny, nx)`."""
    ec = _codes()
    out: dict[tuple[str, str, int], np.ndarray] = {}
    with open(path, 'rb') as fh:
        while True:
            gid = ec.codes_grib_new_from_file(fh)
            if gid is None:
                break
            try:
                ny, nx = ec.codes_get(gid, 'Ny'), ec.codes_get(gid, 'Nx')
                name = ec.codes_get(gid, 'shortName')
                if name == 'unknown':
                    # eccodes has no short name for HRRR's smoke
                    # (mass density, discipline 0 / category 20 / 0).
                    code = (ec.codes_get(gid, 'discipline'), ec.codes_get(gid, 'parameterCategory'),
                            ec.codes_get(gid, 'parameterNumber'))
                    name = {(0, 20, 0): 'massden'}.get(code, f'unknown{code}')
                key = (name, ec.codes_get(gid, 'typeOfLevel'), int(ec.codes_get(gid, 'level')))
                vals = ec.codes_get_values(gid).astype(np.float32).reshape(ny, nx)
                missing = ec.codes_get(gid, 'missingValue')
                if ec.codes_get(gid, 'bitmapPresent'):
                    vals[vals == missing] = np.nan
                out[key] = vals
            finally:
                ec.codes_release(gid)
    return out


def grid_latlon(path: Path) -> tuple[np.ndarray, np.ndarray]:
    ec = _codes()
    with open(path, 'rb') as fh:
        gid = ec.codes_grib_new_from_file(fh)
        try:
            ny, nx = ec.codes_get(gid, 'Ny'), ec.codes_get(gid, 'Nx')
            lat = ec.codes_get_array(gid, 'latitudes').reshape(ny, nx)
            lon = ec.codes_get_array(gid, 'longitudes').reshape(ny, nx)
            return lat, lon
        finally:
            ec.codes_release(gid)


def stack(fields: dict, name: str, type_of_level: str = 'hybrid') -> np.ndarray:
    """Levels 1..N of one variable as `(N, ny, nx)`, lowest level first."""
    levels = sorted(k[2] for k in fields if k[0] == name and k[1] == type_of_level)
    if not levels:
        raise RuntimeError(f'no {name} on {type_of_level} levels')
    return np.stack([fields[(name, type_of_level, lv)] for lv in levels])


# --- onto heights above ground -------------------------------------------

def interpolate_to_heights(values: np.ndarray, z_agl: np.ndarray, near_surface: np.ndarray,
                           near_surface_height: float, targets: list[float]) -> np.ndarray:
    """Linear in height, per column. `values` and `z_agl` are
    `(levels, ny, nx)` with heights increasing upward. Below the lowest
    model level the column is completed from `near_surface` at
    `near_surface_height`, and below that the near-surface value is held
    to the ground. Above the top level is NaN (never extrapolated)."""
    # Prepend the near-surface field as a pseudo-level. A model level
    # that sits below it (it should not) is left out of the bracket by
    # forcing the near-surface level to the bottom.
    zs = np.concatenate([np.full((1, *z_agl.shape[1:]), near_surface_height, np.float32), z_agl])
    vs = np.concatenate([near_surface[None], values])
    zs[1:] = np.maximum(zs[1:], near_surface_height + 1e-3)
    out = np.empty((len(targets), *values.shape[1:]), np.float32)
    rows = np.arange(values.shape[1])[:, None]
    cols = np.arange(values.shape[2])[None, :]
    for t, h in enumerate(targets):
        above = (zs <= h).sum(axis=0)  # index of the first level above h
        lo = np.clip(above - 1, 0, zs.shape[0] - 1)
        hi = np.clip(above, 0, zs.shape[0] - 1)
        z_lo, z_hi = zs[lo, rows, cols], zs[hi, rows, cols]
        v_lo, v_hi = vs[lo, rows, cols], vs[hi, rows, cols]
        w = np.where(z_hi > z_lo, (h - z_lo) / np.maximum(z_hi - z_lo, 1e-6), 0.0)
        v = v_lo + np.clip(w, 0, 1) * (v_hi - v_lo)
        v = np.where(above == 0, vs[0], v)                # below near-surface: hold it
        v = np.where(above >= zs.shape[0], np.nan, v)     # above the model top
        out[t] = v
    return out


@dataclass
class HourStack:
    """One forecast hour on HRRR's grid, on the target heights."""
    smoke: np.ndarray        # (targets, ny, nx) kg m^-3
    surface_m: np.ndarray    # (ny, nx) geometric surface height
    column: np.ndarray       # (ny, nx) kg m^-2, HRRR's own COLMD if present


def build_hour(cache: Path, date: str, cycle: int, fhr: int) -> tuple[HourStack, Path]:
    """Fetch, decode and interpolate one forecast hour, cached as .npz."""
    out = cache / f'stack_{date}_t{cycle:02d}z_f{fhr:02d}.npz'
    grib = fetch(file_url(date, cycle, fhr, 'wrfnat'),
                 r'^(MASSDEN|HGT):(\d+ hybrid level|8 m above ground|surface)$',
                 cache / f'nat_{date}_t{cycle:02d}z_f{fhr:02d}.grib2')
    if out.exists():
        z = np.load(out)
        return HourStack(z['smoke'], z['surface_m'], z['column']), grib
    fields = read_fields(grib)
    lat, _ = grid_latlon(grib)
    smoke = stack(fields, 'massden')
    hgt = stack(fields, 'gh')
    sfc_z = fields[('orog', 'surface', 0)] if ('orog', 'surface', 0) in fields \
        else fields[('gh', 'surface', 0)]
    near = fields[('massden', 'heightAboveGround', 8)]
    surface_m = geometric_height(sfc_z.astype(np.float64), lat).astype(np.float32)
    z_agl = (geometric_height(hgt.astype(np.float64), lat[None]) - surface_m[None]).astype(np.float32)
    on_heights = interpolate_to_heights(smoke, z_agl, near, 8.0, TARGET_HEIGHTS_M)
    # The 2D companion the plan settles on: the column total. A rough
    # one: each level's density times the height from the level below
    # (a right Riemann sum from the ground), close to HRRR's own COLMD
    # but not its formula. No measurement reads it.
    dz = np.diff(np.concatenate([np.zeros((1, *z_agl.shape[1:]), np.float32), z_agl]), axis=0)
    column = np.nansum(smoke * dz, axis=0).astype(np.float32)
    np.savez(out, smoke=on_heights, surface_m=surface_m, column=column)
    return HourStack(on_heights, surface_m, column), grib
