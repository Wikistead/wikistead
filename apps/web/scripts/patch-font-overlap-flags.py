#!/usr/bin/env python3
"""Set the Mac OVERLAP_SIMPLE / OVERLAP_COMPOUND glyf flags on apps/web's vendored @fontsource faces, and
re-patch the two other vendored families (Sarasa Fixed J/K/SC, Wikistead Mono) in place.

Without the flag, macOS renders overlapping contours (k, x, A, most CJK ideographs) with reversed fill;
Linux and Windows ignore it.

A maintenance tool, never run by install, build or CI. Run it after upgrading a @fontsource package,
adding an imported weight, or replacing a vendored font file. Requires the toolchain pinned in
scripts/requirements-fonts.txt (renamed faces are byte-reproducible only with those versions):

    python3 -m venv .venv-fonts && .venv-fonts/bin/pip install -r scripts/requirements-fonts.txt
    .venv-fonts/bin/python -I scripts/patch-font-overlap-flags.py [--renamed-only | --check-renamed]

Slices are discovered from each package's <weight>.css (`src`, `font-weight`, `unicode-range` of every
@font-face), and every range is kept. Output goes to apps/web/src/assets/fonts/<family>/.

Renamed families: IBM Plex reserves the font name "Plex", and a subset counts as a Modified Version under
the OFL, so IBM Plex Sans JP and IBM Plex Mono ship as "Wikistead Sans JP" and "Wikistead Code". Their
name tables are rewritten (copyright kept with a modification notice, OFL notice/URL in nameID 13/14),
the overlap flags are set too, and files are written with recalcTimestamp=False so re-runs reproduce the
same bytes. RENAMED_MANIFEST records input and output sha256 for check-font-overlap-flags.mjs, and
`--check-renamed` regenerates every file into a temporary directory and compares it with the vendored copy.
The other families reserve no name they use (see each upstream OFL.txt, not @fontsource's LICENSE).

`--renamed-only` regenerates only the renamed families.
"""

import hashlib
import json
import re
import shutil
import sys
import tempfile
from pathlib import Path

import fontTools
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import setMacOverlapFlags

APP_ROOT = Path(__file__).resolve().parent.parent
NODE_MODULES = APP_ROOT / "node_modules" / "@fontsource"
ASSETS_DIR = APP_ROOT / "src" / "assets" / "fonts"
TESTDATA_DIR = APP_ROOT / "scripts" / "testdata"

# {package: {weights this project actually imports, family_name for @font-face, LICENSE filename}}
FAMILIES = {
    "inter": {
        "weights": (400, 500, 600, 700),
        "family_name": "Inter",
        "license_name": "LICENSE-Inter.txt",
    },
    "plus-jakarta-sans": {
        "weights": (600,),
        "family_name": "Plus Jakarta Sans",
        "license_name": "LICENSE-PlusJakartaSans.txt",
    },
    # Only a fallback for kanji Plex lacks (e.g. U+20BB7), so only 400 ships and bold is synthesized.
    "noto-sans-jp": {
        "weights": (400,),
        "family_name": "Noto Sans JP",
        "license_name": "LICENSE-NotoSansJP.txt",
    },
    "noto-sans-sc": {
        "weights": (400, 500, 700),
        "family_name": "Noto Sans SC",
        "license_name": "LICENSE-NotoSansSC.txt",
    },
    "noto-sans-kr": {
        "weights": (400, 500, 700),
        "family_name": "Noto Sans KR",
        "license_name": "LICENSE-NotoSansKR.txt",
    },
}

# Families shipped renamed (see the module docstring). `replacements` rewrite the name-table strings (family, then PostScript form). `out_dir` replaces the
# upstream package slug in the directory and in every filename.
RENAMED_FAMILIES = {
    "ibm-plex-sans-jp": {
        "out_dir": "wikistead-sans-jp",
        "weights": (400, 500, 600, 700),
        "family_name": "Wikistead Sans JP",
        "postscript_family": "WikisteadSansJP",
        "replacements": (("IBM Plex Sans JP", "Wikistead Sans JP"), ("IBMPlexSansJP", "WikisteadSansJP")),
        "original_name": "IBM Plex Sans JP",
        "license_name": "LICENSE-WikisteadSansJP.txt",
        "upstream_ofl": "https://github.com/google/fonts/blob/main/ofl/ibmplexsansjp/OFL.txt",
    },
    "ibm-plex-mono": {
        "out_dir": "wikistead-code",
        "weights": (400, 700),
        "family_name": "Wikistead Code",
        "postscript_family": "WikisteadCode",
        "replacements": (("IBM Plex Mono", "Wikistead Code"), ("IBMPlexMono", "WikisteadCode")),
        "original_name": "IBM Plex Mono",
        "license_name": "LICENSE-WikisteadCode.txt",
        "upstream_ofl": "https://github.com/google/fonts/blob/main/ofl/ibmplexmono/OFL.txt",
    },
}
RENAMED_MANIFEST = APP_ROOT / "scripts" / "renamed-fonts.manifest.json"
EXPECTED_RENAMED_FILE_COUNT = 502  # 4 x 123 (Sans JP) + 2 x 5 (Code)
# nameIDs that carry the family / full / PostScript / unique names (1/3/4/6 always; 16/17 typographic,
# 18 Mac compatible full, 21/22 WWS, 25 variations PostScript prefix -- rewritten when present).
RENAMED_NAME_IDS = (1, 3, 4, 6, 16, 17, 18, 21, 22, 25)
COPYRIGHT_MODIFICATION_NOTICE = (
    " Modified Version: renamed under the SIL OFL 1.1 Reserved Font Name clause, subset by Fontsource,"
    " Mac overlap flags set; distributed with Wikistead, not endorsed by the Copyright Holder."
)
OFL_DESCRIPTION = (
    "This Font Software is licensed under the SIL Open Font License, Version 1.1. This license is"
    " available with a FAQ at: https://openfontlicense.org"
)

# One unpatched negative fixture per @fontsource family (its smallest imported slice), so the checker
# can be shown to fail for each family.
FIXTURE_SOURCE = {
    "inter": "inter-latin-400-normal.woff2",
    "plus-jakarta-sans": "plus-jakarta-sans-cyrillic-ext-600-normal.woff2",
    "noto-sans-jp": "noto-sans-jp-latin-ext-400-normal.woff2",
    "noto-sans-sc": "noto-sans-sc-97-400-normal.woff2",
    "noto-sans-kr": "noto-sans-kr-latin-ext-400-normal.woff2",
}

# The two already-vendored families: not @fontsource packages, no CSS to discover from,
# re-patched in place (same files, same names).
EXISTING_FILES = [
    "wikistead-mono-Regular.woff2",
    "wikistead-mono-Bold.woff2",
    "sarasa-fixed-j-Regular.woff2",
    "sarasa-fixed-j-Bold.woff2",
    "sarasa-fixed-k-Regular.woff2",
    "sarasa-fixed-k-Bold.woff2",
    "sarasa-fixed-sc-Regular.woff2",
    "sarasa-fixed-sc-Bold.woff2",
]
# Negative fixture for the existing-families category: the pre-patch bytes of the smallest existing
# vendored file.
EXISTING_FIXTURE_SOURCE = "wikistead-mono-Regular.woff2"

FACE_BLOCK_RE = re.compile(r"@font-face\s*\{(?P<body>.*?)\}", re.DOTALL)
WEIGHT_RE = re.compile(r"font-weight:\s*(\d+);")
SRC_RE = re.compile(r"src:\s*url\(\./files/([^)]+?\.woff2)\)\s*format\('woff2'\)")
RANGE_RE = re.compile(r"unicode-range:\s*([^;]+);")

RENAMED_CSS_HEADER_TEMPLATE = """/* {family} -- a renamed Modified Version of {original}: the same slices/weights
   `@fontsource/{pkg}` serves for every weight this project imports, with the name table rewritten
   because upstream reserves the font name "Plex" (OFL-1.1 clause 3; a webfont subset is a Modified
   Version per OFL FAQ 2.6/2.7) and the Mac overlap flags set.
   Regenerate with `python3 -I apps/web/scripts/patch-font-overlap-flags.py --renamed-only`
   (fontTools 4.64+). apps/web/scripts/check-font-overlap-flags.mjs checks each file against
   apps/web/scripts/renamed-fonts.manifest.json, scans every vendored font's name table for the
   reserved name, and compares each unicode-range byte-for-byte with the upstream CSS. */
"""

CSS_HEADER_TEMPLATE = """/* Mac-safe {family}: the same slices/weights `@fontsource/{pkg}` serves for every weight this
   project imports, but pointed at locally vendored files that carry the Apple
   OVERLAP_SIMPLE/OVERLAP_COMPOUND glyf flags `@fontsource`'s own files omit -- without those flags,
   CoreText/Quartz on a Mac renders multi-contour glyphs with visibly reversed-fill intersections.
   Regenerate with `python3 apps/web/scripts/patch-font-overlap-flags.py` (fontTools 4.64+)
   whenever `@fontsource/{pkg}` is upgraded or a new weight is added to main.tsx or cjk-fonts.ts.

   `unicode-range` values below are copied byte-for-byte from the corresponding
   numbered CSS block of `@fontsource/{pkg}` (apps/web/scripts/check-font-overlap-flags.mjs
   checks this), so the per-range lazy-loading behavior is unchanged. No ranges are dropped: the app
   renders arbitrary user-authored content, so there is no argument for narrowing which scripts a
   reader might type. Only woff2 is served (no .woff fallback), matching the other vendored
   families in this directory. */
"""


def discover_faces(pkg: str, weight: int) -> list[tuple[str, str]]:
    """Return [(filename, unicode_range), ...] for every @font-face block in <pkg>/<weight>.css.

    Each field is read directly from its own block (src filename, font-weight, unicode-range) --
    never reconstructed from the block's leading comment, whose range token is not always what the
    filename uses (see module docstring)."""
    css_path = NODE_MODULES / pkg / f"{weight}.css"
    css = css_path.read_text(encoding="utf-8")
    faces: list[tuple[str, str]] = []
    for block in FACE_BLOCK_RE.finditer(css):
        body = block.group("body")
        w_m = WEIGHT_RE.search(body)
        src_m = SRC_RE.search(body)
        range_m = RANGE_RE.search(body)
        if not (w_m and src_m and range_m):
            raise RuntimeError(f"{css_path}: could not fully parse an @font-face block: {body[:200]!r}")
        if int(w_m.group(1)) != weight:
            raise RuntimeError(
                f"{css_path}: a block's own font-weight ({w_m.group(1)}) does not match the file it "
                f"came from ({weight})"
            )
        faces.append((src_m.group(1), range_m.group(1).strip()))
    if not faces:
        raise RuntimeError(f"{css_path}: found no @font-face blocks")
    return faces


def patch_one(src_file: Path, dest_file: Path) -> None:
    font = TTFont(src_file)
    setMacOverlapFlags(font["glyf"])
    dest_file.parent.mkdir(parents=True, exist_ok=True)
    font.flavor = "woff2"
    font.save(dest_file)


def build_family_css(
    pkg: str, family_name: str, entries: list[tuple[int, str, str]], header: str = CSS_HEADER_TEMPLATE
) -> str:
    lines = [header.format(family=family_name, pkg=pkg)]
    for weight, filename, unicode_range in entries:
        lines.append(
            "@font-face {\n"
            f'  font-family: "{family_name}";\n'
            "  font-style: normal;\n"
            "  font-display: swap;\n"
            f"  font-weight: {weight};\n"
            f'  src: url("./{filename}") format("woff2");\n'
            f"  unicode-range: {unicode_range};\n"
            "}"
        )
    return "\n".join(lines) + "\n"


def process_family(pkg: str, cfg: dict) -> int:
    out_dir = ASSETS_DIR / pkg
    out_dir.mkdir(parents=True, exist_ok=True)
    src_dir = NODE_MODULES / pkg / "files"
    entries: list[tuple[int, str, str]] = []
    for weight in cfg["weights"]:
        for filename, unicode_range in discover_faces(pkg, weight):
            src_file = src_dir / filename
            if not src_file.exists():
                raise RuntimeError(f"missing source file: {src_file}")
            dest_file = out_dir / filename
            patch_one(src_file, dest_file)
            entries.append((weight, filename, unicode_range))

    css_path = out_dir / f"{pkg}.css"
    css_path.write_text(build_family_css(pkg, cfg["family_name"], entries), encoding="utf-8")

    license_src = NODE_MODULES / pkg / "LICENSE"
    license_dest = out_dir / cfg["license_name"]
    shutil.copyfile(license_src, license_dest)

    print(f"{pkg}: patched {len(entries)} file(s) -> {out_dir.relative_to(APP_ROOT)}")
    return len(entries)


def rename_name_table(font: TTFont, cfg: dict, label: str) -> None:
    """Rewrite one font's `name` table to the renamed family (see the module docstring)."""
    name = font["name"]
    version = name.getDebugName(5) or ""
    postscript = None
    for rec in name.names:
        text = rec.toUnicode()
        if rec.nameID in RENAMED_NAME_IDS and rec.nameID != 3:
            for old, new in cfg["replacements"]:
                text = text.replace(old, new)
            rec.string = text
        if rec.nameID == 6:
            postscript = text
    if not postscript or not postscript.startswith(cfg["postscript_family"] + "-"):
        raise RuntimeError(f"{label}: unexpected PostScript name (nameID 6) after the rename: {postscript!r}")
    for rec in name.names:
        if rec.nameID == 3:
            # upstream: "IBM;IBMPlexSansJP-SemiBold;1.001;2021" / "2.3;IBM ;IBMPlexMono-Bold" -- the
            # vendor prefix goes with the name.
            rec.string = f"Wikistead;{postscript};{version.removeprefix('Version ').strip()}"
        elif rec.nameID == 0:
            text = rec.toUnicode()
            if COPYRIGHT_MODIFICATION_NOTICE not in text:
                rec.string = text.rstrip() + COPYRIGHT_MODIFICATION_NOTICE
    if name.getDebugName(0) is None:
        raise RuntimeError(f"{label}: no copyright (nameID 0) -- refusing to ship a file without it")
    if name.getDebugName(13) is None:
        name.setName(OFL_DESCRIPTION, 13, 3, 1, 0x409)
    if name.getDebugName(14) is None:
        name.setName("https://openfontlicense.org", 14, 3, 1, 0x409)
    family_recs = [rec for rec in name.names if rec.nameID in (1, 16, 21)]
    if not family_recs or not all(rec.toUnicode().startswith(cfg["family_name"]) for rec in family_recs):
        raise RuntimeError(f"{label}: a family nameID does not start with {cfg['family_name']!r} after the rename")
    for rec in name.names:
        if "plex" in rec.toUnicode().casefold():
            raise RuntimeError(f"{label}: nameID {rec.nameID} still names the reserved font name: {rec.toUnicode()!r}")


def renamed_filename(filename: str, pkg: str, cfg: dict) -> str:
    if not filename.startswith(pkg + "-"):
        raise RuntimeError(f"unexpected @fontsource filename {filename!r} (expected the {pkg}- prefix)")
    return cfg["out_dir"] + filename[len(pkg):]


def build_renamed_one(src_file: Path, dest_file: Path, cfg: dict) -> None:
    # recalcTimestamp=False keeps head.modified from the input, so the same input reproduces the same bytes
    font = TTFont(src_file, recalcTimestamp=False)
    rename_name_table(font, cfg, src_file.name)
    setMacOverlapFlags(font["glyf"])
    dest_file.parent.mkdir(parents=True, exist_ok=True)
    font.flavor = "woff2"
    font.save(dest_file)


def renamed_license_text(pkg: str, cfg: dict) -> str:
    upstream = (NODE_MODULES / pkg / "LICENSE").read_text(encoding="utf-8")
    return (
        f"{cfg['family_name']} is a Modified Version of {cfg['original_name']}, distributed with Wikistead.\n"
        f"It is the unicode-range subset served by @fontsource/{pkg}, with its font names changed (the\n"
        "name table's family, full, PostScript and unique names) and the Mac overlap glyf flags set.\n"
        "The original Font Software declares the Reserved Font Name \"Plex\" (see the upstream OFL.txt at\n"
        f"{cfg['upstream_ofl']} and\n"
        "https://github.com/IBM/plex/blob/master/LICENSE.txt). Per SIL OFL 1.1 clause 3 and the OFL FAQ\n"
        "(https://openfontlicense.org/ofl-faq/, 2.6/2.7/2.8/2.11), a subset is a Modified Version and may\n"
        "not use a Reserved Font Name, so this Modified Version is renamed. It is not endorsed by the\n"
        "Copyright Holder (OFL 1.1 clause 4).\n"
        "\n"
        "Copyright \u00a9 2017 IBM Corp. with Reserved Font Name \"Plex\".\n"
        "\n"
        "The license file as shipped by @fontsource follows, unchanged.\n"
        "\n"
        + upstream
    )


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def process_renamed_family(pkg: str, cfg: dict, out_root: Path = ASSETS_DIR) -> dict:
    """Write one renamed family (fonts, CSS, LICENSE) under out_root; return its manifest entry."""
    out_dir = out_root / cfg["out_dir"]
    if out_dir.exists():
        # a weight dropped from cfg must not leave its old files behind
        for stale in out_dir.glob("*.woff2"):
            stale.unlink()
    out_dir.mkdir(parents=True, exist_ok=True)
    src_dir = NODE_MODULES / pkg / "files"
    entries: list[tuple[int, str, str]] = []
    files: dict[str, dict] = {}
    for weight in cfg["weights"]:
        for filename, unicode_range in discover_faces(pkg, weight):
            src_file = src_dir / filename
            if not src_file.exists():
                raise RuntimeError(f"missing source file: {src_file}")
            out_name = renamed_filename(filename, pkg, cfg)
            build_renamed_one(src_file, out_dir / out_name, cfg)
            entries.append((weight, out_name, unicode_range))
            files[out_name] = {
                "source": filename,
                "sourceSha256": sha256_file(src_file),
                "outputSha256": sha256_file(out_dir / out_name),
            }

    css_path = out_dir / f"{cfg['out_dir']}.css"
    header = RENAMED_CSS_HEADER_TEMPLATE.replace("{original}", cfg["original_name"])
    css_path.write_text(build_family_css(pkg, cfg["family_name"], entries, header), encoding="utf-8")
    (out_dir / cfg["license_name"]).write_text(renamed_license_text(pkg, cfg), encoding="utf-8")
    print(f"{pkg}: wrote {len(entries)} renamed file(s) as {cfg['family_name']!r} -> {out_dir}")
    pkg_json = json.loads((NODE_MODULES / pkg / "package.json").read_text(encoding="utf-8"))
    return {
        "package": f"@fontsource/{pkg}",
        "packageVersion": pkg_json["version"],
        "familyName": cfg["family_name"],
        "files": files,
    }


def generate_renamed() -> int:
    import brotli  # the WOFF2 encoder's version is part of the reproducibility record

    manifest = {
        "comment": "Written by scripts/patch-font-overlap-flags.py; checked by scripts/check-font-overlap-flags.mjs. Do not edit by hand.",
        "toolchain": {"fontTools": fontTools.version, "brotli": brotli.__version__},
        "families": {},
    }
    total = 0
    for pkg, cfg in RENAMED_FAMILIES.items():
        entry = process_renamed_family(pkg, cfg)
        manifest["families"][cfg["out_dir"]] = entry
        total += len(entry["files"])
    RENAMED_MANIFEST.write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    print(f"total: {total} renamed files written; manifest -> {RENAMED_MANIFEST.relative_to(APP_ROOT)}")
    return total


def check_renamed() -> None:
    """Regenerate every renamed family into a temporary directory and byte-compare it with the vendored
    copy: the vendored files must be exactly this script's output for the installed @fontsource input."""
    mismatches = []
    compared = 0
    with tempfile.TemporaryDirectory() as tmp:
        for pkg, cfg in RENAMED_FAMILIES.items():
            process_renamed_family(pkg, cfg, Path(tmp))
            fresh_dir = Path(tmp) / cfg["out_dir"]
            vendored_dir = ASSETS_DIR / cfg["out_dir"]
            fresh = sorted(p.name for p in fresh_dir.iterdir())
            vendored = sorted(p.name for p in vendored_dir.iterdir())
            if fresh != vendored:
                mismatches.append(f"{cfg['out_dir']}: file set differs (fresh {len(fresh)}, vendored {len(vendored)})")
            for name in fresh:
                compared += 1
                target = vendored_dir / name
                if not target.exists() or (fresh_dir / name).read_bytes() != target.read_bytes():
                    mismatches.append(f"{cfg['out_dir']}/{name}: differs from a fresh run of this script")
    if compared == 0:
        mismatches.append("compared 0 files -- refusing to report a clean result")
    if mismatches:
        print("check-renamed: FAILED", file=sys.stderr)
        for m in mismatches:
            print("  " + m, file=sys.stderr)
        sys.exit(1)
    print(f"check-renamed OK -- {compared} file(s) byte-identical to a fresh run of this script")


def patch_existing_families() -> int:
    # Capture the existing-families fixture BEFORE any in-place patch runs, from the pre-patch bytes
    # of the smallest existing vendored file.
    # Runs only when the fixture is missing: after the first run the vendored file is already patched.
    # If the source font changes, delete the fixture by hand so it is captured again.
    TESTDATA_DIR.mkdir(parents=True, exist_ok=True)
    fixture_dest = TESTDATA_DIR / f"{EXISTING_FIXTURE_SOURCE.rsplit('.', 1)[0]}.unpatched.woff2"
    if fixture_dest.exists():
        print(f"existing-families negative fixture already present, not re-derived: {fixture_dest.relative_to(APP_ROOT)}")
    else:
        fixture_src = ASSETS_DIR / EXISTING_FIXTURE_SOURCE
        shutil.copyfile(fixture_src, fixture_dest)
        print(f"wrote unpatched negative fixture -> {fixture_dest.relative_to(APP_ROOT)}")

    count = 0
    for filename in EXISTING_FILES:
        path = ASSETS_DIR / filename
        if not path.exists():
            raise RuntimeError(f"expected existing vendored file missing: {path}")
        patch_one(path, path)
        count += 1
        print(f"re-patched existing file in place: {path.relative_to(APP_ROOT)}")
    return count


def write_fontsource_fixtures() -> None:
    TESTDATA_DIR.mkdir(parents=True, exist_ok=True)
    for pkg, filename in FIXTURE_SOURCE.items():
        fixture_src = NODE_MODULES / pkg / "files" / filename
        fixture_dest = TESTDATA_DIR / f"{filename.rsplit('.', 1)[0]}.unpatched.woff2"
        shutil.copyfile(fixture_src, fixture_dest)
        print(f"wrote unpatched negative fixture -> {fixture_dest.relative_to(APP_ROOT)}")


def main() -> None:
    if "--check-renamed" in sys.argv[1:]:
        check_renamed()
        return
    renamed_total = generate_renamed()
    if renamed_total != EXPECTED_RENAMED_FILE_COUNT:
        print(f"error: expected {EXPECTED_RENAMED_FILE_COUNT} renamed files, got {renamed_total}", file=sys.stderr)
        sys.exit(1)
    if "--renamed-only" in sys.argv[1:]:
        return

    total = 0
    for pkg, cfg in FAMILIES.items():
        total += process_family(pkg, cfg)
    write_fontsource_fixtures()

    # patch_existing_families() captures its own fixture from the pre-patch bytes before overwriting.
    existing_total = patch_existing_families()

    print(f"total: {total} @fontsource files patched, {existing_total} existing vendored files re-patched")
    if total != 831:
        print(f"error: expected 831 patched @fontsource files across all families, got {total}", file=sys.stderr)
        sys.exit(1)
    if existing_total != 8:
        print(f"error: expected 8 re-patched existing files, got {existing_total}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
