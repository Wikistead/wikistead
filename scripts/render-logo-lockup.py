#!/usr/bin/env python3
"""Render the Wikistead logo lockup (mark plus outlined wordmark) from the canonical mark.

Run: `python3 scripts/render-logo-lockup.py [--inline-svg-module PATH]...` (needs fontTools and brotli;
not a product dependency). The outputs are committed; the build does not run this.

The wordmark is drawn as outlines from Plus Jakarta Sans SemiBold (OFL-1.1), so every surface shows the
same geometry whatever font it loads.

Inputs (read only):
  apps/web/public/favicon.svg — the canonical mark
  apps/web/src/assets/fonts/plus-jakarta-sans/plus-jakarta-sans-latin-600-normal.woff2

Outputs (regenerate by re-running this):
  apps/web/public/logo.svg                     — the full lockup, currentColor
  apps/web/src/app/brand-geometry.ts           — the same geometry as constants for the React components
  each --inline-svg-module PATH                — the lockup as an inline SVG string module (`LOCKUP_SVG`)

Geometry, in the mark's 48-unit box:
  - cap height = the mark's wall section, outer stroke edge to outer stroke edge (y=20 to y=38 plus
    half the stroke on each side);
  - the cap band is centred on the ink centroid of the stroked mark (computed below);
  - tracking -0.02em plus the face's own pair kerning;
  - the gap between the mark's ink and the word's ink is GAP_CAPS x cap height.
"""
import math
import re
import sys
from pathlib import Path

from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.ttLib import TTFont

ROOT = Path(__file__).resolve().parent.parent
MARK_SRC = ROOT / "apps/web/public/favicon.svg"
FONT_SRC = ROOT / "apps/web/src/assets/fonts/plus-jakarta-sans/plus-jakarta-sans-latin-600-normal.woff2"
OUT_SVG = ROOT / "apps/web/public/logo.svg"
OUT_TS = ROOT / "apps/web/src/app/brand-geometry.ts"

WORD = "Wikistead"
TRACKING_EM = -0.02
GAP_CAPS = 0.75  # ink-to-ink gap, in cap heights (the CSS lockup measured ~0.9, tightened so the two read as one unit)
BOX = 48  # the mark's viewBox edge
PAD = 3  # right-hand padding after the word's ink: the mark's own ink-to-box padding (stroke edge at 3)


def read_mark():
    src = MARK_SRC.read_text()
    paths = re.findall(r'<path d="([^"]+)"', src)
    widths = set(re.findall(r'stroke-width="([0-9.]+)"', src))
    if len(paths) != 2 or len(widths) != 1:
        sys.exit(f"{MARK_SRC}: expected 2 paths with one stroke width, got {len(paths)} / {widths}")
    return paths[0], paths[1], float(widths.pop())


def polyline(d):
    """The mark's outline as points (M/L/Q/Z only — the mark uses nothing else)."""
    toks = re.findall(r"[MLQZ]|-?[0-9.]+", d)
    pts, i, cur, start, segs = [], 0, None, None, []
    while i < len(toks):
        c = toks[i]
        if c == "M":
            cur = start = (float(toks[i + 1]), float(toks[i + 2])); i += 3
        elif c == "L":
            p = (float(toks[i + 1]), float(toks[i + 2])); segs.append((cur, p)); cur = p; i += 3
        elif c == "Q":
            ctl = (float(toks[i + 1]), float(toks[i + 2])); p = (float(toks[i + 3]), float(toks[i + 4]))
            prev = cur
            for k in range(1, 9):
                t = k / 8
                q = ((1 - t) ** 2 * cur[0] + 2 * (1 - t) * t * ctl[0] + t * t * p[0],
                     (1 - t) ** 2 * cur[1] + 2 * (1 - t) * t * ctl[1] + t * t * p[1])
                segs.append((prev, q)); prev = q
            cur = p; i += 5
        elif c == "Z":
            segs.append((cur, start)); cur = start; i += 1
        else:
            sys.exit(f"unexpected path token {c!r}")
    return segs


def ink_centroid_y(segments, half):
    def dist(p, a, b):
        dx, dy = b[0] - a[0], b[1] - a[1]
        L = dx * dx + dy * dy
        t = 0 if L == 0 else max(0, min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L))
        return math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy)
    n = sy = 0
    step = 0.2
    for yi in range(int(BOX / step)):
        y = yi * step
        for xi in range(int(BOX / step)):
            x = xi * step
            if any(dist((x, y), a, b) <= half for a, b in segments):
                n += 1; sy += y
    return sy / n


def pair_kerning(font, left, right):
    """GPOS 'kern' PairPos (formats 1 and 2) x-advance adjustment for one glyph pair."""
    gpos = font["GPOS"].table
    lookups = set()
    for fr in gpos.FeatureList.FeatureRecord:
        if fr.FeatureTag == "kern":
            lookups.update(fr.Feature.LookupListIndex)
    total = 0
    for li in sorted(lookups):
        lk = gpos.LookupList.Lookup[li]
        for st in lk.SubTable:
            if lk.LookupType == 9:
                st = st.ExtSubTable
            if not hasattr(st, "PairSet") and not hasattr(st, "Class1Record"):
                continue
            if left not in st.Coverage.glyphs:
                continue
            adj = 0
            if st.Format == 1:
                ps = st.PairSet[st.Coverage.glyphs.index(left)]
                rec = next((r for r in ps.PairValueRecord if r.SecondGlyph == right), None)
                if rec is not None and rec.Value1 is not None:
                    adj = getattr(rec.Value1, "XAdvance", 0) or 0
                    total += adj
                    break  # the first subtable that covers the pair decides it
            elif st.Format == 2:
                c1 = st.ClassDef1.classDefs.get(left, 0)
                c2 = st.ClassDef2.classDefs.get(right, 0)
                v = st.Class1Record[c1].Class2Record[c2].Value1
                adj = (getattr(v, "XAdvance", 0) or 0) if v is not None else 0
                total += adj
                break
    return total


def wordmark(font, scale, baseline, x0):
    gs = font.getGlyphSet()
    cmap = font.getBestCmap()
    names = [cmap[ord(ch)] for ch in WORD]
    upm = font["head"].unitsPerEm
    hmtx = font["hmtx"]
    pen = SVGPathPen(gs, ntos=lambda v: f"{round(v, 2):g}")
    x = 0.0
    xmin = xmax = None
    for i, g in enumerate(names):
        tpen = TransformPen(pen, (scale, 0, 0, -scale, x0 + x * scale, baseline))
        gs[g].draw(tpen)
        bounds = font["glyf"][g]
        if bounds.numberOfContours:
            lo, hi = x + bounds.xMin, x + bounds.xMax
            xmin = lo if xmin is None else min(xmin, lo)
            xmax = hi if xmax is None else max(xmax, hi)
        x += hmtx[g][0] + TRACKING_EM * upm
        if i + 1 < len(names):
            x += pair_kerning(font, g, names[i + 1])
    return pen.getCommands(), xmin * scale, xmax * scale


def main():
    outline_d, lines_d, stroke = read_mark()
    segs = polyline(outline_d) + polyline(lines_d)
    centre = ink_centroid_y(segs, stroke / 2)
    # The wall section: eave (first L after the apex) to base, outer stroke edges.
    ys = [float(v) for v in re.findall(r"-?[0-9.]+", outline_d)[1::2]]
    eave, base = ys[0], max(y for y in ys if y < max(ys))  # 20 and 38: the tail's tip is the max
    cap = (base - eave) + stroke

    font = TTFont(str(FONT_SRC))
    cap_units = font["OS/2"].sCapHeight
    scale = cap / cap_units
    baseline = centre + cap / 2
    mark_ink_right = max(float(v) for v in re.findall(r"-?[0-9.]+", outline_d)[0::2]) + stroke / 2
    # First pass at x0=0 to learn the W's left side bearing, then place the word's ink at the gap.
    _, ink_l, _ = wordmark(font, scale, baseline, 0)
    x0 = mark_ink_right + GAP_CAPS * cap - ink_l
    word_d, ink_l, ink_r = wordmark(font, scale, baseline, x0)
    width = math.ceil(x0 + ink_r + PAD)

    r = lambda v: f"{round(v, 3):g}"
    stroke_s = f"{stroke:g}"
    svg = (
        f'<svg width="{width}" height="{BOX}" viewBox="0 0 {width} {BOX}" fill="none" '
        'xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Wikistead">\n'
        '  <title>Wikistead</title>\n'
        f'  <path d="{outline_d}" fill="none" stroke="currentColor" stroke-width="{stroke_s}" '
        'stroke-linejoin="round" stroke-linecap="round"/>\n'
        f'  <path d="{lines_d}" fill="none" stroke="currentColor" stroke-width="{stroke_s}" stroke-linecap="round"/>\n'
        f'  <path d="{word_d}" fill="currentColor"/>\n'
        '</svg>\n'
    )
    OUT_SVG.write_text(svg)

    header = (
        "// Generated by scripts/render-logo-lockup.py; do not edit by hand.\n"
        "// The logo is a fixed asset: change it only by changing apps/web/public/favicon.svg (the mark)\n"
        "// or the script, then re-running it. brand-logo-fixed-asset.test.ts fails on any drift.\n"
    )
    OUT_TS.write_text(
        header
        + f'export const MARK_OUTLINE_D = "{outline_d}";\n'
        + f'export const MARK_LINES_D = "{lines_d}";\n'
        + f"export const MARK_STROKE_WIDTH = {stroke_s};\n"
        + f"/** The lockup's box: the mark's {BOX}-unit square, then the word. */\n"
        + f"export const LOCKUP_WIDTH = {width};\n"
        + f"export const LOCKUP_HEIGHT = {BOX};\n"
        + f'export const WORDMARK_D = "{word_d}";\n'
        + "/** The word alone, cropped at the mark's right edge: placed right after a mark of the same height it\n"
        + " *  reproduces the lockup exactly (the gap is inside this box). */\n"
        + f'export const WORDMARK_VIEWBOX = "{BOX} 0 {width - BOX} {BOX}";\n'
    )
    inline = [ROOT / sys.argv[i + 1] for i, a in enumerate(sys.argv[:-1]) if a == "--inline-svg-module"]
    inline_module = (
        header
        + "/** The full lockup, inline (the account pages load no image source). Sized by the page's CSS. */\n"
        + "export const LOCKUP_SVG =\n  '"
        + f'<svg viewBox="0 0 {width} {BOX}" fill="none" role="img" aria-label="Wikistead">'
        + f'<path d="{outline_d}" stroke="currentColor" stroke-width="{stroke_s}" stroke-linejoin="round" stroke-linecap="round"/>'
        + f'<path d="{lines_d}" stroke="currentColor" stroke-width="{stroke_s}" stroke-linecap="round"/>'
        + f'<path d="{word_d}" fill="currentColor"/>'
        + "</svg>'\n"
    )
    for p in inline:
        p.write_text(inline_module)
    print(f"cap={r(cap)} centroid={r(centre)} baseline={r(baseline)} x0={r(x0)} width={width}")
    for p in (OUT_SVG, OUT_TS, *inline):
        print(f"wrote {p.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
