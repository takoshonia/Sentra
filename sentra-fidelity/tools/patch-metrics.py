#!/usr/bin/env python3
"""Patch Windows legacy line metrics, preserving advances and font container.

Genuine Windows CI and Linux Chrome both honor typographic metrics when the bit
is set. Preserve those fonts byte-for-byte; see typo-metrics-evidence.json.
"""
import argparse
import hashlib
import json
from pathlib import Path
from fontTools.ttLib import TTFont


def patch(source, destination, family=None):
    source, destination = Path(source), Path(destination)
    original = source.read_bytes()
    font = TTFont(source, recalcTimestamp=False)
    result = {"sha256": hashlib.sha256(original).hexdigest(), "status": "unchanged"}
    changed = False
    try:
        if "OS/2" not in font or "hhea" not in font:
            result["reason"] = "missing metrics tables"
        elif font["OS/2"].fsSelection & (1 << 7):
            result["reason"] = "USE_TYPO_METRICS: native typo metrics preserved (Windows CI 46177229883)"
        else:
            os2, hhea = font["OS/2"], font["hhea"]
            target = (os2.usWinAscent, -os2.usWinDescent)
            result["before"] = [hhea.ascent, hhea.descent, hhea.lineGap]
            result["after"] = [*target, hhea.lineGap]
            if (hhea.ascent, hhea.descent) != target:
                hhea.ascent, hhea.descent = target
                changed = True
            result["reason"] = "legacy Windows metrics" if changed else "metrics already agree"
        # OFL derivatives must not retain any reserved family name.
        if family:
            if not family.isascii() or not family.replace(" ", "").isalnum():
                raise ValueError("Family must contain ASCII letters, numbers and spaces")
            names = font["name"]
            for record in list(names.names):
                if record.nameID in (1, 3, 4, 6, 16, 18, 21):
                    suffix = " Regular" if record.nameID in (3, 4, 18) else ""
                    value = (family + suffix).replace(" ", "") if record.nameID == 6 else family + suffix
                    if record.toUnicode() != value:
                        names.setName(value, record.nameID, record.platformID, record.platEncID, record.langID)
                        changed = True
        destination.parent.mkdir(parents=True, exist_ok=True)
        if changed:
            font.save(destination, reorderTables=False)
            result["status"] = "patched"
        else:
            destination.write_bytes(original)
        result["outputSha256"] = hashlib.sha256(destination.read_bytes()).hexdigest()
        return result
    finally:
        font.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source")
    parser.add_argument("destination")
    parser.add_argument("--family")
    args = parser.parse_args()
    print(json.dumps(patch(args.source, args.destination, args.family)))
