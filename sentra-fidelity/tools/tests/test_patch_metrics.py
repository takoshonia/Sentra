import importlib.util
from pathlib import Path
import tempfile
import unittest
from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.pens.t2CharStringPen import T2CharStringPen
from fontTools.ttLib import TTFont

spec = importlib.util.spec_from_file_location("patch_metrics", Path(__file__).parents[1] / "patch-metrics.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


def fixture(path, typo=False, agree=False, flavor=None, otf=False):
    builder = FontBuilder(1000, isTTF=not otf)
    builder.setupGlyphOrder([".notdef", "space", "A"])
    builder.setupCharacterMap({32: "space", 65: "A"})
    glyphs = {}
    for name in [".notdef", "space", "A"]:
        pen = TTGlyphPen(None)
        glyphs[name] = pen.glyph()
    if otf:
        charstrings = {}
        for name in glyphs:
            charstrings[name] = T2CharStringPen(600, None).getCharString()
        builder.setupCFF("Test-Regular", {"FullName": "Test Regular", "FamilyName": "Test", "Weight": "Regular"}, charstrings, {})
    else:
        builder.setupGlyf(glyphs)
    builder.setupHorizontalMetrics({name: (600, 0) for name in glyphs})
    builder.setupHorizontalHeader(ascent=1100 if agree else 800, descent=-300 if agree else -200, lineGap=123)
    builder.setupNameTable({"familyName": "Test", "styleName": "Regular", "psName": "Test-Regular", "fullName": "Test Regular"})
    builder.setupOS2(sTypoAscender=750, sTypoDescender=-250, sTypoLineGap=50, usWinAscent=1100, usWinDescent=300, fsSelection=0xC0 if typo else 0x40)
    builder.setupPost()
    builder.font["OS/2"].version = 4
    builder.font.flavor = flavor
    builder.save(path)


class MetricsTest(unittest.TestCase):
    def test_legacy_and_containers(self):
        with tempfile.TemporaryDirectory() as directory:
            for flavor in (None, "woff", "woff2"):
                source, output, again = [Path(directory) / (n + ("." + (flavor or "ttf"))) for n in ("in", "out", "again")]
                fixture(source, flavor=flavor)
                before = TTFont(source)
                self.assertEqual(module.patch(source, output)["status"], "patched")
                after = TTFont(output)
                self.assertEqual((after["hhea"].ascent, after["hhea"].descent, after["hhea"].lineGap), (1100, -300, 123))
                self.assertEqual(before["hmtx"].metrics, after["hmtx"].metrics)
                self.assertEqual(after.flavor, flavor)
                self.assertEqual(module.patch(output, again)["status"], "unchanged")
                self.assertEqual(output.read_bytes(), again.read_bytes())
                before.close()
                after.close()

    def test_otf_cff_preserved(self):
        with tempfile.TemporaryDirectory() as directory:
            source, output = Path(directory) / "in.otf", Path(directory) / "out.otf"
            fixture(source, otf=True)
            self.assertEqual(module.patch(source, output)["status"], "patched")
            with TTFont(output) as font:
                self.assertIn("CFF ", font)
                self.assertEqual(font.sfntVersion, "OTTO")
                self.assertEqual(font["hhea"].ascent, 1100)

    def test_typo_preserves_native_metrics_byte_for_byte(self):
        with tempfile.TemporaryDirectory() as directory:
            source, output = Path(directory) / "in.ttf", Path(directory) / "out.ttf"
            fixture(source, typo=True)
            result = module.patch(source, output)
            self.assertEqual(result["status"], "unchanged")
            self.assertIn("native typo metrics preserved", result["reason"])
            with TTFont(output) as font:
                self.assertEqual((font["hhea"].ascent, font["hhea"].descent, font["hhea"].lineGap), (800, -200, 123))
                self.assertEqual((font["OS/2"].sTypoAscender, font["OS/2"].sTypoDescender, font["OS/2"].sTypoLineGap), (750, -250, 50))
            self.assertEqual(source.read_bytes(), output.read_bytes())

    def test_agree_is_byte_noop(self):
        with tempfile.TemporaryDirectory() as directory:
            source, output = Path(directory) / "in.ttf", Path(directory) / "out.ttf"
            fixture(source, agree=True)
            self.assertEqual(module.patch(source, output)["status"], "unchanged")
            self.assertEqual(source.read_bytes(), output.read_bytes())

    def test_renaming_removes_reserved_family(self):
        with tempfile.TemporaryDirectory() as directory:
            source, output = Path(directory) / "in.ttf", Path(directory) / "out.ttf"
            fixture(source)
            module.patch(source, output, "Sentra Layout")
            with TTFont(output) as font:
                self.assertEqual(font["name"].getDebugName(1), "Sentra Layout")


if __name__ == "__main__":
    unittest.main()
