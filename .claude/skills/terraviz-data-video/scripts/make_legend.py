#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 The Zyra Project

"""Render a colorbar legend PNG (opaque white background) for a data-encoded dataset.

TerraViz on `main` has no auto gradient legend — the colorbar comes from a
`legend_ref` image you attach via the publisher form → Media. This makes one
that matches your palette's colormap + vmin/vmax + units. Match the `base`
colormap to the workflow's palette so the legend agrees with the globe.

Usage:
    python3 make_legend.py --title "Global Dust Forecast" \
        --subtitle "Column dust (GEFS-Aerosols)" \
        --cmap Oranges --vmax 3e-4 --units "kg m-2" \
        --low clear --high "heavy dust" --out dust-legend.png

Needs: pip install matplotlib pillow numpy

Why flatten to RGB: matplotlib saves RGBA with a transparent bbox, so the
"white" only looks white on a light viewer and goes see-through on the dark
globe UI. We composite onto solid white and drop the alpha channel.
"""
import argparse

import numpy as np
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import matplotlib.colorbar
from matplotlib import colors
from PIL import Image


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--title", required=True)
    ap.add_argument("--subtitle", default="")
    ap.add_argument("--cmap", default="YlOrBr", help="matplotlib colormap = palette base")
    ap.add_argument("--vmin", type=float, default=0.0)
    ap.add_argument("--vmax", type=float, required=True)
    ap.add_argument("--units", default="kg m-2")
    ap.add_argument("--low", default="clear", help="label under the low end")
    ap.add_argument("--high", default="high", help="label under the high end")
    ap.add_argument("--out", default="legend.png")
    a = ap.parse_args()

    # A colorbar over an empty range says nothing, and the tick-decimal maths
    # below divides by the range. Reject it here with a readable message
    # rather than dying on an inf/nan conversion further down.
    if not (np.isfinite(a.vmin) and np.isfinite(a.vmax)):
        ap.error("--vmin and --vmax must be finite numbers")
    if a.vmax <= a.vmin:
        ap.error(
            f"--vmax ({a.vmax:g}) must be greater than --vmin ({a.vmin:g}); "
            "a colorbar needs a non-empty range"
        )

    # Tick labels share one power-of-ten exponent so the numbers stay short.
    # It is usually negative (column mass density lives at 1e-4), but a large
    # enough vmax factors out a positive one instead.
    #
    # Only factor the exponent out when the plain numbers would actually be
    # unwieldy. Applied unconditionally it destroys human-scale ranges: a
    # 0..120 index at x10^2 rounds to "0 0 1 1". Column mass density (3e-4)
    # still needs it, so the rule is on magnitude, not on units.
    # Magnitude, not sign: an all-negative range (-2e-4..-1e-4) needs the
    # exponent as much as a positive one.
    mag = max(abs(a.vmin), abs(a.vmax))
    exp = int(np.floor(np.log10(mag))) if mag > 0 else 0
    if -2 <= exp <= 3:
        exp = 0
    scale = 10.0 ** exp
    ticks = np.linspace(a.vmin, a.vmax, 4)
    scaled = ticks / scale

    # Fewest decimals whose labels stay distinct AND sit within 2% of the bar
    # from the tick they label. Deciding on the step size alone is not enough:
    # it reads fine when the scaled ticks are round (0/40/80/120 -> "0 40 80
    # 120") but mislabels an uneven range, because a step above 1 does not
    # imply integer ticks. vmax 50000 scales to 0/1.67/3.33/5 and rounded to
    # "0 2 3 5", printing "2" a fifth of the bar away from where 2 falls.
    span = scaled[-1] - scaled[0]
    # Keep widening until both rules hold. A fixed cap ran out silently on a
    # narrow range far from zero (1000..1000.001) and printed duplicates, so
    # the limit comes from the span: rounding to d decimals moves a label by
    # at most 0.5 * 10**-d, which is within 2% of the bar once
    # 10**-d <= 0.04 * span, and that also keeps ticks a third of the span
    # apart distinct. Two extra digits cover float noise at the boundary.
    max_decimals = max(0, int(np.ceil(-np.log10(0.04 * span)))) + 2
    for decimals in range(max_decimals + 1):
        rounded = np.round(scaled, decimals)
        if (len(set(rounded)) == len(rounded)
                and np.abs(rounded - scaled).max() <= 0.02 * span):
            break
    else:
        ap.error(
            f"cannot label {a.vmin!r}..{a.vmax!r} with distinct ticks "
            f"(tried up to {max_decimals} decimals); the range is too narrow "
            "for its magnitude"
        )

    fig = plt.figure(figsize=(9.0, 2.2), dpi=150)
    fig.patch.set_facecolor("white")
    ax = fig.add_axes([0.06, 0.42, 0.88, 0.26])
    cb = matplotlib.colorbar.ColorbarBase(
        ax, cmap=plt.get_cmap(a.cmap),
        norm=colors.Normalize(a.vmin, a.vmax), orientation="horizontal")
    cb.set_ticks(ticks)
    cb.set_ticklabels([f"{t/scale:.{decimals}f}" for t in ticks])
    cb.ax.tick_params(labelsize=12, color="#333", labelcolor="#222", length=5, width=1)
    cb.outline.set_edgecolor("#333"); cb.outline.set_linewidth(1)

    fig.text(0.5, 0.86, a.title, ha="center", va="center",
             fontsize=18, fontweight="bold", color="#1a1a1a")
    if a.subtitle:
        fig.text(0.5, 0.72, a.subtitle, ha="center", va="center",
                 fontsize=11, color="#555")
    unit_lbl = a.units if exp == 0 else rf"$\times10^{{{exp}}}$ {a.units}"
    fig.text(0.5, 0.12, unit_lbl, ha="center", va="center", fontsize=12, color="#222")
    fig.text(0.06, 0.20, a.low, ha="left", va="center", fontsize=10, color="#666")
    fig.text(0.94, 0.20, a.high, ha="right", va="center", fontsize=10, color="#7a3b00")

    fig.canvas.draw()
    rgba = Image.fromarray(np.asarray(fig.canvas.buffer_rgba()), "RGBA")
    bg = Image.new("RGB", rgba.size, (255, 255, 255))
    bg.paste(rgba, mask=rgba.split()[3])   # composite onto opaque white
    bg.save(a.out, "PNG")
    print(f"wrote {a.out} ({bg.size[0]}x{bg.size[1]}, opaque RGB)")


if __name__ == "__main__":
    main()
