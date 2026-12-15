#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""720yun_panorama.py的单元测试：不访问网络，不调用krpanotools。"""

import importlib.util
import io
import sys
import tempfile
import unittest
import urllib.error
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

from PIL import Image

TEST_DIR = Path(__file__).resolve().parent
SCRIPT = TEST_DIR.parent / "720yun_panorama.py"
SPEC = importlib.util.spec_from_file_location("panorama_720yun", SCRIPT)
mod = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = mod
SPEC.loader.exec_module(mod)


SAMPLE_XML = """
<krpano>
  <scene name="s_10" pano_id="20" scene_id="10">
    <image type="CUBE" multires="true" tilesize="4">
      <level tiledimagewidth="8" tiledimageheight="8">
        <cube url="%$cdnDomain1%/p/%s/l1/%v/l1_%s_%v_%0h.jpg"/>
      </level>
      <level tiledimagewidth="16" tiledimageheight="16">
        <cube url="%$cdnDomain1%/p/%s/l2/%v/l2_%s_%v_%0h.jpg"/>
      </level>
    </image>
  </scene>
  <scene name="s_11" pano_id="21" scene_id="11">
    <image type="CUBE" multires="true" tilesize="4">
      <level tiledimagewidth="8" tiledimageheight="8">
        <cube url="%$cdnDomain2%/q/%s/%0v/q_%s_%0v_%0h.jpg"/>
      </level>
    </image>
  </scene>
  <config><panos>
    <pano name="s_10"><info title="A" pano_id="20"/></pano>
    <pano name="s_11"><info title="B" pano_id="21"/></pano>
  </panos></config>
</krpano>
"""


class ParseUrlTests(unittest.TestCase):
    def test_full_url_query(self):
        pid, sid = mod.parse_work_url(
            "https://www.720yun.com/t/75aku7pwr27?scene_id=131110316#scene_id=131110316"
        )
        self.assertEqual(pid, "75aku7pwr27")
        self.assertEqual(sid, "131110316")

    def test_fragment_only(self):
        pid, sid = mod.parse_work_url("https://www.720yun.com/t/abc123#scene_id=42")
        self.assertEqual(pid, "abc123")
        self.assertEqual(sid, "42")

    def test_pid_only(self):
        self.assertEqual(mod.parse_work_url("75aku7pwr27"), ("75aku7pwr27", None))
        self.assertEqual(mod.parse_work_url("t/75aku7pwr27"), ("75aku7pwr27", None))

    def test_bad_url(self):
        with self.assertRaises(mod.PanError):
            mod.parse_work_url("https://example.com/nope")


class UrlBuildingTests(unittest.TestCase):
    def test_cdn_variable(self):
        self.assertEqual(
            mod.resolve_template_vars("%$cdnDomain142%/resource/%s.jpg"),
            "https://ssl-panoimg142.720static.com/resource/%s.jpg",
        )

    def test_unknown_variable(self):
        with self.assertRaises(mod.PanError):
            mod.resolve_template_vars("%$nope%/x.jpg")

    def test_tile_template_without_padding(self):
        self.assertEqual(
            mod.tile_url("%s/l3/%v/l3_%s_%v_%h.jpg", "f", 9, 2),
            "f/l3/9/l3_f_9_2.jpg",
        )

    def test_tile_template_padding(self):
        self.assertEqual(
            mod.tile_url("x/%s/%0v/l_%s_%0v_%0h.jpg", "b", 3, 4),
            "x/b/03/l_b_03_04.jpg",
        )
        self.assertEqual(
            mod.tile_url("%00v_%000h", "f", 3, 4),
            "003_0004",
        )

    def test_image_magic(self):
        self.assertTrue(mod._image_magic_ok(b"\xff\xd8rest", ".jpg"))
        self.assertFalse(mod._image_magic_ok(b"<html>challenge</html>", ".jpg"))
        self.assertTrue(mod._image_magic_ok(b"\x89PNG\r\n\x1a\nrest", ".png"))


class XmlTests(unittest.TestCase):
    def test_extract_xml(self):
        xml = '<krpano version="1.20"><scene scene_id="1"/></krpano>'
        html = "window.__INITIAL_STATE__ = {\n 'xml': '" + xml + "',\n};"
        self.assertEqual(mod.extract_xml(html), xml)

    def test_extract_missing(self):
        with self.assertRaises(mod.PanError):
            mod.extract_xml("<html>no state</html>")

    def test_build_info_picks_highest_level_and_scene(self):
        root = mod.parse_xml(SAMPLE_XML)
        info = mod.build_info("pid", root, "10", "https://www.720yun.com/t/pid")
        self.assertEqual(info.title, "A")
        self.assertEqual(info.face_size, 16)
        self.assertEqual(info.tile_size, 4)
        self.assertEqual(info.tiles_per_side, 4)
        self.assertEqual(
            info.tile_url_template,
            "https://ssl-panoimg1.720static.com/p/%s/l2/%v/l2_%s_%v_%0h.jpg",
        )

    def test_build_info_second_scene_with_padding(self):
        root = mod.parse_xml(SAMPLE_XML)
        info = mod.build_info("pid", root, "11", "https://www.720yun.com/t/pid")
        self.assertEqual(info.title, "B")
        self.assertEqual(info.face_size, 8)
        self.assertEqual(info.tiles_per_side, 2)
        self.assertEqual(mod.tile_url(info.tile_url_template, "u", 1, 2),
                         "https://ssl-panoimg2.720static.com/q/u/01/q_u_01_02.jpg")

    def test_unknown_scene(self):
        root = mod.parse_xml(SAMPLE_XML)
        with self.assertRaises(mod.PanError):
            mod.build_info("pid", root, "999", "https://www.720yun.com/t/pid")

    def test_list_scenes(self):
        root = mod.parse_xml(SAMPLE_XML)
        rows = mod.list_scene_rows(root)
        self.assertEqual(
            rows,
            [("10", "A", "20", 16), ("11", "B", "21", 8)],
        )


class StitchTests(unittest.TestCase):
    def test_stitch_faces_places_tiles_in_order(self):
        with tempfile.TemporaryDirectory() as td:
            work = Path(td)
            info = mod.PanoInfo(
                pid="p",
                scene_id="s",
                pano_id="x",
                scene_name="s",
                title="t",
                face_size=4,
                tile_size=2,
                base_index=1,
                tiles_per_side=2,
                tile_url_template="",
                page_url="",
                total_scenes=1,
            )
            for face_index, face in enumerate(mod.FACES):
                tile_dir = work / "tiles" / face
                tile_dir.mkdir(parents=True)
                for v in (1, 2):
                    for h in (1, 2):
                        color = (face_index * 20, v * 70, h * 90)
                        Image.new("RGB", (2, 2), color).save(tile_dir / f"{v}_{h}.png")
            with redirect_stdout(io.StringIO()):
                paths = mod.stitch_faces(info, work, ".png")
            for face_index, face in enumerate(mod.FACES):
                with Image.open(paths[face]) as im:
                    self.assertEqual(im.size, (4, 4))
                    # 左上角是v=1,h=1；右上角是v=1,h=2；右下角是v=2,h=2
                    self.assertEqual(im.getpixel((0, 0)), (face_index * 20, 70, 90))
                    self.assertEqual(im.getpixel((3, 0)), (face_index * 20, 70, 180))
                    self.assertEqual(im.getpixel((3, 3)), (face_index * 20, 140, 180))


class FetcherTests(unittest.TestCase):
    def test_circuit_breaker_after_consecutive_errors(self):
        fetcher = mod.Fetcher(
            "https://www.720yun.com/t/pid",
            min_interval=0,
            max_attempts=1,
            block_limit=2,
            use_curl=False,
        )

        def busy(*args, **kwargs):
            raise urllib.error.HTTPError("https://x/tile.jpg", 503, "busy", {}, None)

        with mock.patch.object(mod.urllib.request, "urlopen", side_effect=busy):
            with self.assertRaises(mod.PanError):
                fetcher.get("https://x/tile.jpg", ".jpg")
            with self.assertRaises(mod.PanError) as ctx:
                fetcher.get("https://x/tile.jpg", ".jpg")
        self.assertIn("连续", str(ctx.exception))
        self.assertTrue(fetcher.abort.is_set())

    def test_404_fails_without_retry(self):
        fetcher = mod.Fetcher(
            "https://www.720yun.com/t/pid",
            min_interval=0,
            max_attempts=3,
            block_limit=8,
            use_curl=False,
        )
        calls = []

        def missing(*args, **kwargs):
            calls.append(1)
            raise urllib.error.HTTPError("https://x/tile.jpg", 404, "gone", {}, None)

        with mock.patch.object(mod.urllib.request, "urlopen", side_effect=missing):
            with self.assertRaises(mod.PanError):
                fetcher.get("https://x/tile.jpg", ".jpg")
        self.assertEqual(len(calls), 1)


if __name__ == "__main__":
    unittest.main()
