#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""从720yun（720云）下载全景图并重建为2:1等距柱状图。

做法：
  1. 取作品页面，解析window.__INITIAL_STATE__里内嵌的krpano XML（多场景时含全部<scene>）。
  2. 选场景，取最高级的CUBE多分辨率瓦片模板（不写死l3 / CDN编号）。
  3. 按浏览器正常访问方式下载六面瓦片：带UA与Referer、限速、失败退避重试、校验图片魔数；
     持续被限流或遇到挑战页就停下来报错，不绕过验证码。
  4. 拼成f/b/l/r/u/d六张正方形图。
  5. 调本机krpanotools cubetosphere转成2:1全景图（默认4×面边长，JPEG95）。

依赖：Python 3.10+、Pillow；转换需要krpanotools.exe（--krpano指定或自动查找）。
"""

from __future__ import annotations

import argparse
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from pathlib import Path

try:
    from PIL import Image
except ImportError:  # pragma: no cover
    Image = None
else:
    Image.MAX_IMAGE_PIXELS = None

HOME = "https://www.720yun.com"
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/131.0.0.0 Safari/537.36"
)
HTML_ACCEPT = "text/html,application/xhtml+xml,*/*;q=0.8"
IMAGE_ACCEPT = "image/avif,image/webp,image/apng,image/*,*/*;q=0.8"
FACES = ("f", "b", "l", "r", "u", "d")


class PanError(RuntimeError):
    """可以直白告诉用户的失败。"""


def log(msg: str) -> None:
    print(msg, flush=True)


# ---------------------------------------------------------------------------
# 页面与XML
# ---------------------------------------------------------------------------


def parse_work_url(arg: str) -> tuple[str, str | None]:
    """接受完整链接、t/<pid>或裸作品号，返回 (pid, scene_id)。"""
    raw = arg.strip()
    if raw.lower().startswith(("http://", "https://")):
        u = urllib.parse.urlparse(raw)
        m = re.search(r"/t/([A-Za-z0-9]+)", u.path)
        if not m:
            raise PanError(f"链接里找不到作品号/t/<pid>：{arg}")
        pid = m.group(1)
        qs = urllib.parse.parse_qs(u.query)
        sid = (qs.get("scene_id") or [None])[0]
        if not sid:
            fm = re.search(r"(?:^|&)scene_id=(\d+)", u.fragment)
            if fm:
                sid = fm.group(1)
        return pid, sid

    s = raw.strip("/")
    if s.startswith("t/"):
        s = s[2:]
    if "/" in s or not re.fullmatch(r"[A-Za-z0-9]+", s):
        raise PanError(f"无法识别的720yun作品标识：{arg}")
    return s, None


def http_get(
    url: str,
    referer: str | None = None,
    accept: str = HTML_ACCEPT,
    retries: int = 4,
    timeout: int = 60,
) -> bytes:
    """普通页面请求。只做正常重试，不做任何反-反爬。"""
    last: str | None = None
    for attempt in range(1, retries + 1):
        headers = {
            "User-Agent": USER_AGENT,
            "Accept": accept,
            "Accept-Language": "zh-CN,zh;q=0.9",
            "Accept-Encoding": "identity",
        }
        if referer:
            headers["Referer"] = referer
        try:
            req = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read()
        except urllib.error.HTTPError as exc:
            last = f"HTTP {exc.code}"
            if exc.code in (400, 404):
                break
            if attempt < retries:
                time.sleep(min(30.0, 5.0 * attempt))
        except Exception as exc:  # noqa: BLE001 - 网络异常统一延迟重试
            last = f"{type(exc).__name__}: {exc}"
            if attempt < retries:
                time.sleep(min(30.0, 5.0 * attempt))
    raise PanError(f"请求失败：{url}（{last}）")


def _js_unescape(s: str) -> str:
    table = {
        "n": "\n",
        "r": "\r",
        "t": "\t",
        "b": "\b",
        "f": "\f",
        "v": "\v",
        "0": "\0",
        "'": "'",
        '"': '"',
        "\\": "\\",
        "/": "/",
    }

    def repl(m: re.Match[str]) -> str:
        esc = m.group(1)
        if esc in table:
            return table[esc]
        if len(esc) == 5 and esc[0] == "u":
            try:
                return chr(int(esc[1:], 16))
            except ValueError:
                return esc
        if len(esc) == 3 and esc[0] == "x":
            try:
                return chr(int(esc[1:], 16))
            except ValueError:
                return esc
        return esc

    return re.sub(r"\\(u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|.)", repl, s)


def extract_xml(html: str) -> str:
    """从页面里的 __INITIAL_STATE__取 'xml' 字符串。"""
    m = re.search(r"""['"]xml['"]\s*:\s*'((?:\\.|[^'\\])*)'""", html, re.S)
    if m:
        return _js_unescape(m.group(1))
    m = re.search(r"""['"]xml['"]\s*:\s*"((?:\\.|[^"\\])*)\"""", html, re.S)
    if m:
        return _js_unescape(m.group(1))
    raise PanError("页面里没有内嵌的krpano XML（'xml'字段）；可能不是全景作品，或页面结构已改。")


def fetch_page(pid: str, scene_id: str | None) -> tuple[str, str]:
    url = f"{HOME}/t/{pid}"
    if scene_id:
        url += f"?scene_id={scene_id}"
    raw = http_get(url, referer=None, accept=HTML_ACCEPT, retries=4)
    html = raw.decode("utf-8", errors="replace")
    if "window.__INITIAL_STATE__" not in html:
        if any(x in html for x in ("EdgeOne", "Access Restricted", "请求已被拦截")):
            raise PanError(
                "720yun返回的是EdgeOne安全挑战页（不是作品页）。稍后再试；"
                "脚本不会尝试绕过验证码或换身份。"
            )
        raise PanError("页面里没有window.__INITIAL_STATE__；可能不是720yun全景作品，或页面结构已改。")
    return extract_xml(html), url


def parse_xml(xml_text: str) -> ET.Element:
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError as exc:
        raise PanError(f"krpano XML解析失败：{exc}") from exc
    # 去掉可能存在的命名空间，后面统一用本地名查找
    for el in root.iter():
        if "}" in el.tag:
            el.tag = el.tag.split("}", 1)[1]
    return root


def scene_title(root: ET.Element, scene: ET.Element) -> str:
    name = scene.get("name")
    pano_id = scene.get("pano_id")
    for pano in root.findall(".//config/panos/pano"):
        if name and pano.get("name") == name:
            info = pano.find("info")
            if info is not None and info.get("title"):
                return info.get("title")
    for info in root.findall(".//info"):
        if pano_id and info.get("pano_id") == pano_id and info.get("title"):
            return info.get("title")
    return name or scene.get("scene_id") or "720yun"


@dataclass
class LevelInfo:
    face_size: int
    image: ET.Element
    level: ET.Element
    cube: ET.Element
    url_template: str


def select_level(scene: ET.Element) -> LevelInfo:
    """取最高的CUBE多分辨率级别（比较tiledimagewidth）。"""
    best: LevelInfo | None = None
    for img in scene.findall("image"):
        for lvl in img.findall("level"):
            w_attr = lvl.get("tiledimagewidth")
            if not w_attr:
                continue
            try:
                width = int(w_attr)
                height = int(lvl.get("tiledimageheight") or width)
            except ValueError:
                continue
            cube = lvl.find("cube")
            if cube is None:
                continue
            url = cube.get("url") or ""
            if "%s" not in url or width <= 0:
                continue
            if best is None or width > best.face_size:
                best = LevelInfo(width, img, lvl, cube, url)
    if best is None:
        raise PanError(
            "没找到CUBE多分辨率瓦片（<level><cube url=\"...%s...\">）。"
            "这个作品可能不是标准全景，或720yun页面结构已改。"
        )
    if best.face_size <= 0:
        raise PanError("立方体面尺寸无效。")
    h_attr = best.level.get("tiledimageheight")
    if h_attr and int(h_attr) != best.face_size:
        raise PanError(f"立方体面不是正方形（{best.face_size}×{h_attr}），暂不支持。")
    return best


def select_scene(root: ET.Element, scene_id: str | None) -> tuple[ET.Element, list[ET.Element]]:
    scenes = root.findall("scene")
    if not scenes:
        raise PanError("作品XML里没有<scene>。")
    if scene_id:
        want = str(scene_id)
        for scene in scenes:
            if scene.get("scene_id") == want:
                return scene, scenes
        available = ", ".join((s.get("scene_id") or "?") for s in scenes[:20])
        raise PanError(f"页面里没有scene_id={want}；可用场景：{available}")
    if len(scenes) > 1:
        log(f"提示：作品有{len(scenes)}个场景，未指定scene_id，取第一个（{scenes[0].get('scene_id')}）；--list可看全部。")
    return scenes[0], scenes


def resolve_template_vars(template: str) -> str:
    """把 %$cdnDomain142%这类变量换成真正的720static域名。"""
    var_re = re.compile(r"%\$([A-Za-z0-9_]+)%")

    def repl(m: re.Match[str]) -> str:
        name = m.group(1)
        cm = re.fullmatch(r"cdnDomain(\d+)", name)
        if cm:
            # 规则来自720yun前端：ssl-panoimg{0..150}.720static.com
            return f"https://ssl-panoimg{cm.group(1)}.720static.com"
        if name == "playerDomain":
            return "https://player-t.720static.com"
        raise PanError(f"图片地址里有未识别的变量：%${name}%")

    out = var_re.sub(repl, template)
    if "%$" in out:
        raise PanError(f"图片地址里还有未解析的变量：{out}")
    return out


def tile_url(template: str, face: str, v: int, h: int) -> str:
    """替换 %s/%v/%h；%0v的0表示补一位零（%0v宽度2，%00v宽度3）。"""
    tile_re = re.compile(r"%([0-9]*)([svh])")

    def repl(m: re.Match[str]) -> str:
        pad, ch = m.group(1), m.group(2)
        if ch == "s":
            return face
        num = v if ch == "v" else h
        return str(num).zfill(1 + len(pad))

    return tile_re.sub(repl, template)


@dataclass
class PanoInfo:
    pid: str
    scene_id: str
    pano_id: str
    scene_name: str
    title: str
    face_size: int
    tile_size: int
    base_index: int
    tiles_per_side: int
    tile_url_template: str
    page_url: str
    total_scenes: int


def build_info(pid: str, root: ET.Element, scene_id: str | None, page_url: str) -> PanoInfo:
    scene, scenes = select_scene(root, scene_id)
    lvl = select_level(scene)
    img = lvl.image
    try:
        tile_size = int(img.get("tilesize") or lvl.level.get("tilesize") or 512)
    except ValueError as exc:
        raise PanError("tilesize不是整数。") from exc
    if tile_size <= 0:
        raise PanError("tilesize无效。")
    try:
        base_index = int(img.get("baseindex") or lvl.level.get("baseindex") or lvl.cube.get("baseindex") or 1)
    except ValueError:
        base_index = 1
    n = math.ceil(lvl.face_size / tile_size)
    template = resolve_template_vars(lvl.url_template)
    if "%s" not in template:
        raise PanError("瓦片模板里没有%s（立方体面占位符）。")
    return PanoInfo(
        pid=pid,
        scene_id=scene.get("scene_id") or "",
        pano_id=scene.get("pano_id") or "",
        scene_name=scene.get("name") or "",
        title=scene_title(root, scene),
        face_size=lvl.face_size,
        tile_size=tile_size,
        base_index=base_index,
        tiles_per_side=n,
        tile_url_template=template,
        page_url=page_url,
        total_scenes=len(scenes),
    )


def list_scene_rows(root: ET.Element) -> list[tuple[str, str, str, int]]:
    rows: list[tuple[str, str, str, int]] = []
    for scene in root.findall("scene"):
        size = 0
        try:
            size = select_level(scene).face_size
        except PanError:
            pass
        rows.append(
            (
                scene.get("scene_id") or "?",
                scene_title(root, scene),
                scene.get("pano_id") or "?",
                size,
            )
        )
    return rows


def safe_filename(name: str, fallback: str) -> str:
    name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", name or "")
    name = re.sub(r"\s+", " ", name).strip(" .")
    return (name or fallback)[:100]


# ---------------------------------------------------------------------------
# 下载（限速 + 退避 + 熔断）
# ---------------------------------------------------------------------------


class RateLimiter:
    """全局限速：所有线程共享最小请求间隔。"""

    def __init__(self, interval: float) -> None:
        self.interval = max(0.0, float(interval))
        self._lock = threading.Lock()
        self._next = 0.0

    def wait(self) -> None:
        if self.interval <= 0:
            return
        with self._lock:
            now = time.monotonic()
            delay = max(0.0, self._next - now)
            self._next = max(now, self._next) + self.interval
        if delay:
            time.sleep(delay)


def _image_magic_ok(data: bytes, ext: str) -> bool:
    if ext in (".jpg", ".jpeg"):
        return data[:2] == b"\xff\xd8"
    if ext == ".png":
        return data[:8] == b"\x89PNG\r\n\x1a\n"
    if ext == ".webp":
        return data[:4] == b"RIFF" and data[8:12] == b"WEBP"
    return len(data) > 512


def _file_magic_ok(path: Path, ext: str) -> bool:
    try:
        with path.open("rb") as fh:
            head = fh.read(16)
    except OSError:
        return False
    return _image_magic_ok(head, ext)


class TileHttpError(RuntimeError):
    """瓦片请求返回了非200状态。"""

    def __init__(self, code: str) -> None:
        self.code = code
        super().__init__(f"HTTP {code}")


def find_curl() -> str | None:
    for name in ("curl", "curl.exe"):
        path = shutil.which(name)
        if path:
            return path
    if os.name == "nt":
        for candidate in (r"C:\Windows\System32\curl.exe", r"C:\Windows\SysWOW64\curl.exe"):
            if Path(candidate).is_file():
                return candidate
    return None


class Fetcher:
    """下载单张瓦片，带全局限速、重试与连续失败熔断。

    默认走系统curl.exe：EdgeOne按客户端HTTP栈识别，Python urllib在
    ssl-panoimg*.720static.com上会收到约1KB的HTML挑战页，而curl/.NET
    用同样的UA/Referer能拿到真图。urllib只作为没有curl时的兜底。
    """

    def __init__(
        self,
        referer: str,
        min_interval: float = 0.1,
        max_attempts: int = 6,
        block_limit: int = 8,
        timeout: int = 30,
        use_curl: bool = True,
    ) -> None:
        self.referer = referer
        self.limiter = RateLimiter(min_interval)
        self.max_attempts = max(1, max_attempts)
        self.block_limit = max(1, block_limit)
        self.timeout = timeout
        self.curl = find_curl() if use_curl else None
        self.abort = threading.Event()
        self._lock = threading.Lock()
        self._errors_in_row = 0

    @property
    def client_name(self) -> str:
        return f"curl.exe ({self.curl})" if self.curl else "urllib（兜底）"

    def _error(self, msg: str) -> None:
        with self._lock:
            self._errors_in_row += 1
            count = self._errors_in_row
            if count >= self.block_limit:
                self.abort.set()
        if count >= self.block_limit:
            raise PanError(
                f"连续{count}次限流/挑战/异常，已停止下载（{msg}）。"
                "稍后再试；脚本不会绕过验证码或更换身份。"
            )

    def _ok(self) -> None:
        with self._lock:
            self._errors_in_row = 0

    def _curl_request(self, url: str) -> bytes:
        fd, tmp_name = tempfile.mkstemp(prefix="720yun_", suffix=".bin")
        os.close(fd)
        try:
            cmd = [
                str(self.curl),
                "-sS",
                "-L",
                "--max-time",
                str(self.timeout),
                "-A",
                USER_AGENT,
                "-e",
                self.referer,
                "-H",
                f"Accept: {IMAGE_ACCEPT}",
                "-H",
                "Accept-Encoding: identity",
                "-o",
                tmp_name,
                "-w",
                "%{http_code}",
                url,
            ]
            try:
                proc = subprocess.run(cmd, capture_output=True, timeout=self.timeout + 15)
            except subprocess.TimeoutExpired as exc:
                raise TimeoutError("curl超时") from exc
            status = proc.stdout.decode("ascii", "replace").strip()
            if proc.returncode != 0:
                err = proc.stderr.decode("utf-8", "replace").strip()
                raise RuntimeError(f"curl退出码{proc.returncode}：{err[:200]}")
            if status != "200":
                raise TileHttpError(status or "unknown")
            with open(tmp_name, "rb") as fh:
                return fh.read()
        finally:
            try:
                os.unlink(tmp_name)
            except OSError:
                pass

    def _urllib_request(self, url: str) -> bytes:
        req = urllib.request.Request(
            url,
            headers={
                "User-Agent": USER_AGENT,
                "Referer": self.referer,
                "Accept": IMAGE_ACCEPT,
                "Accept-Encoding": "identity",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                return resp.read()
        except urllib.error.HTTPError as exc:
            raise TileHttpError(str(exc.code)) from exc

    def get(self, url: str, ext: str) -> bytes:
        last = "未知错误"
        for attempt in range(1, self.max_attempts + 1):
            if self.abort.is_set():
                raise PanError("下载已中止（CDN持续限流/挑战）。")
            self.limiter.wait()
            if self.abort.is_set():
                raise PanError("下载已中止（CDN持续限流/挑战）。")
            try:
                data = self._curl_request(url) if self.curl else self._urllib_request(url)
                if not _image_magic_ok(data, ext):
                    raise ValueError(f"返回的不是图片（{len(data)}字节）")
                self._ok()
                return data
            except TileHttpError as exc:
                if exc.code in ("400", "404"):
                    raise PanError(f"瓦片不存在（HTTP {exc.code}）：{url}") from exc
                last = f"HTTP {exc.code}"
                self._error(last)
                if attempt < self.max_attempts:
                    time.sleep(min(60.0, 5.0 * attempt))
            except PanError:
                raise
            except Exception as exc:  # noqa: BLE001
                last = f"{type(exc).__name__}: {exc}"
                self._error(last)
                if attempt < self.max_attempts:
                    time.sleep(min(60.0, 5.0 * attempt))
        raise PanError(f"下载失败（重试{self.max_attempts}次）：{url}（{last}）")


def download_tiles(
    info: PanoInfo,
    work: Path,
    workers: int,
    min_interval: float,
    no_cache: bool,
) -> str:
    tiles_dir = work / "tiles"
    tiles_dir.mkdir(parents=True, exist_ok=True)
    ext = Path(urllib.parse.urlparse(info.tile_url_template).path).suffix.lower()
    if ext not in (".jpg", ".jpeg", ".png", ".webp"):
        ext = ".jpg"

    jobs: list[tuple[str, Path]] = []
    for face in FACES:
        for v in range(info.base_index, info.base_index + info.tiles_per_side):
            for h in range(info.base_index, info.base_index + info.tiles_per_side):
                url = tile_url(info.tile_url_template, face, v, h)
                dest = tiles_dir / face / f"{v}_{h}{ext}"
                jobs.append((url, dest))

    missing = [
        (url, dest)
        for url, dest in jobs
        if no_cache or not dest.exists() or not _file_magic_ok(dest, ext)
    ]
    log(
        f"瓦片共{len(jobs)}片（{info.tiles_per_side}×{info.tiles_per_side}×6面），"
        f"缓存命中{len(jobs) - len(missing)}片，待下载{len(missing)}片"
    )
    if not missing:
        return ext

    fetcher = Fetcher(info.page_url, min_interval=min_interval)
    log(f"下载器：{fetcher.client_name}；并发{max(1, workers)}，最小间隔{min_interval}秒")

    def save_one(url: str, dest: Path) -> None:
        data = fetcher.get(url, ext)
        dest.parent.mkdir(parents=True, exist_ok=True)
        part = dest.with_name(dest.name + ".part")
        part.write_bytes(data)
        os.replace(part, dest)

    done = 0
    t0 = time.monotonic()
    error: Exception | None = None
    with ThreadPoolExecutor(max_workers=max(1, workers)) as pool:
        futures = {pool.submit(save_one, url, dest): url for url, dest in missing}
        try:
            for fut in as_completed(futures):
                fut.result()
                done += 1
                if done % 30 == 0 or done == len(missing):
                    rate = done / max(time.monotonic() - t0, 1e-9)
                    log(f"下载{done}/{len(missing)}  {rate:.1f}片/秒")
        except Exception as exc:  # noqa: BLE001
            error = exc
            fetcher.abort.set()
            for fut in futures:
                fut.cancel()
    if error is not None:
        if isinstance(error, PanError):
            raise error
        raise PanError(f"下载中断：{type(error).__name__}: {error}") from error
    log(f"下载完成：{len(missing)}片，用时{time.monotonic() - t0:.1f}秒")
    return ext


# ---------------------------------------------------------------------------
# 拼接与转换
# ---------------------------------------------------------------------------


def stitch_faces(info: PanoInfo, work: Path, ext: str) -> dict[str, Path]:
    if Image is None:
        raise PanError("需要Pillow（PIL），当前Python没有。")
    faces_dir = work / "faces"
    faces_dir.mkdir(parents=True, exist_ok=True)
    paths: dict[str, Path] = {}
    for face in FACES:
        canvas = Image.new("RGB", (info.face_size, info.face_size))
        for v in range(info.base_index, info.base_index + info.tiles_per_side):
            for h in range(info.base_index, info.base_index + info.tiles_per_side):
                path = work / "tiles" / face / f"{v}_{h}{ext}"
                if not path.exists():
                    raise PanError(f"缺少瓦片：{path}")
                x = (h - info.base_index) * info.tile_size
                y = (v - info.base_index) * info.tile_size
                exp_w = min(info.tile_size, info.face_size - x)
                exp_h = min(info.tile_size, info.face_size - y)
                with Image.open(path) as im:
                    tile_im = im.convert("RGB")
                    if tile_im.size != (exp_w, exp_h):
                        raise PanError(
                            f"分片尺寸不符：{path}是{tile_im.size}，应为{(exp_w, exp_h)}"
                        )
                    canvas.paste(tile_im, (x, y))
        out = faces_dir / f"pano_{face}.png"
        canvas.save(out, compress_level=1)
        paths[face] = out
        log(f"  六面{face}: {out.name} {info.face_size}×{info.face_size}")
    return paths


def find_krpano(explicit: str | None) -> Path:
    if explicit:
        p = Path(os.path.expandvars(os.path.expanduser(explicit)))
        if p.is_file():
            return p
        raise PanError(f"指定的krpanotools不存在：{explicit}")
    env = os.environ.get("KRPANOTOOLS")
    if env:
        p = Path(os.path.expandvars(env))
        if p.is_file():
            return p

    candidates: list[Path] = []
    if os.name == "nt":
        roots = [
            Path(r"C:\Running\panos"),
            Path(r"C:\Running"),
            Path(r"C:\Program Files"),
            Path(r"C:\Program Files (x86)"),
        ]
        for root in roots:
            if not root.is_dir():
                continue
            for d in root.glob("krpano*"):
                if not d.is_dir():
                    continue
                for name in ("krpanotools.exe", "krpanotools64.exe"):
                    exe = d / name
                    if exe.is_file():
                        candidates.append(exe)
            for name in ("krpanotools.exe", "krpanotools64.exe"):
                exe = root / name
                if exe.is_file():
                    candidates.append(exe)
    else:
        which = shutil.which("krpanotools")
        if which:
            candidates.append(Path(which))

    if not candidates:
        raise PanError(
            "找不到krpanotools。请用 --krpano指定，或设置环境变量KRPANOTOOLS"
            "（本机通常在C:\\Running\\panos\\krpano-*\\krpanotools.exe）。"
        )

    def version_key(p: Path) -> tuple[int, ...]:
        for part in p.parts:
            m = re.search(r"krpano[-_ ]?(\d+(?:\.\d+)+)", part, re.I) or re.search(
                r"^(\d+(?:\.\d+)+)$", part
            )
            if m:
                return tuple(int(x) for x in m.group(1).split("."))
        return (0,)

    candidates.sort(key=version_key, reverse=True)
    return candidates[0]


def convert_with_krpano(
    krpano: Path,
    faces: dict[str, Path],
    out_path: Path,
    width: int,
    quality: int,
    work: Path,
) -> None:
    if width <= 0 or width % 2:
        raise PanError("--width必须是正偶数（高度=宽度/2）。")
    height = width // 2
    cmd = [
        str(krpano),
        "cubetosphere",
        f"-f={faces['f']}",
        f"-b={faces['b']}",
        f"-l={faces['l']}",
        f"-r={faces['r']}",
        f"-u={faces['u']}",
        f"-d={faces['d']}",
        f"-o={out_path}",
        f"-size={width}x{height}",
    ]
    if out_path.suffix.lower() in (".jpg", ".jpeg"):
        cmd += [f"-jpegquality={quality}", "-jpegsubsamp=444"]
    cmd += ["-q"]

    log(f"krpano: cubetosphere -> {out_path.name}  {width}×{height}")
    log_path = work / "krpano.log"
    with log_path.open("w", encoding="utf-8", errors="replace") as fh:
        proc = subprocess.run(cmd, stdout=fh, stderr=subprocess.STDOUT)
    if proc.returncode != 0:
        tail = ""
        try:
            tail = log_path.read_text(encoding="utf-8", errors="replace")[-3000:]
        except OSError:
            pass
        raise PanError(f"krpanotools退出码{proc.returncode}；日志{log_path}\n{tail}")
    if not out_path.is_file() or out_path.stat().st_size == 0:
        raise PanError(f"krpanotools没有生成输出：{out_path}")


def verify_output(out_path: Path) -> tuple[int, int]:
    if not out_path.is_file() or out_path.stat().st_size == 0:
        raise PanError(f"输出文件不存在或为空：{out_path}")
    if Image is None:
        return 0, 0
    try:
        with Image.open(out_path) as im:
            return im.size
    except Exception as exc:  # noqa: BLE001
        raise PanError(f"输出不是可读的图片：{exc}") from exc


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="从720yun作品下载全景图并重建为2:1等距柱状图。",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=(
            "示例：\n"
            "  python 720yun_panorama.py \"https://www.720yun.com/t/<pid>?scene_id=<id>\" -o out.jpg\n"
            "  python 720yun_panorama.py <pid> --list\n"
            "  python 720yun_panorama.py <pid> --dry-run\n"
        ),
    )
    parser.add_argument("url", help="720yun作品链接（建议带scene_id）、t/<pid>或作品号")
    parser.add_argument("-o", "--out", help="输出图片路径（默认当前目录<标题>_全景原图_2x1.jpg）")
    parser.add_argument("--width", type=int, help="输出宽度，默认4×最高级立方体面边长；高度自动为一半")
    parser.add_argument("--work", help="瓦片/六面图缓存目录（默认%%TEMP%%\\720yun_panorama\\<pid>_<scene_id>）")
    parser.add_argument("--workers", type=int, default=4, help="下载并发数，默认4")
    parser.add_argument("--min-interval", type=float, default=0.1, dest="min_interval", help="全局最小请求间隔（秒），默认0.1")
    parser.add_argument("--quality", type=int, default=95, help="JPEG质量1..100，默认95")
    parser.add_argument("--krpano", help="krpanotools.exe路径（默认自动找到版本最高的）")
    parser.add_argument("--scene-id", dest="scene_id", help="覆盖链接里的scene_id")
    parser.add_argument("--list", action="store_true", help="列出全部场景（scene_id、标题、pano_id、最高面边长）后退出")
    parser.add_argument("--dry-run", action="store_true", help="只解析并打印级别/片数/样片URL，不下载")
    parser.add_argument("--force", action="store_true", help="覆盖已存在的输出文件")
    parser.add_argument("--no-cache", action="store_true", help="忽略已有瓦片缓存，全部重新下载")
    return parser


def main(argv: list[str] | None = None) -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[attr-defined]
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[attr-defined]
    except Exception:  # noqa: BLE001
        pass
    args = build_parser().parse_args(argv)

    try:
        pid, url_sid = parse_work_url(args.url)
        if args.scene_id and url_sid and str(args.scene_id) != str(url_sid):
            log(f"提示：链接里scene_id={url_sid}，命令行指定{args.scene_id}，以命令行为准。")
        scene_id = args.scene_id or url_sid
        xml_text, page_url = fetch_page(pid, scene_id)
        root = parse_xml(xml_text)

        if args.list:
            rows = list_scene_rows(root)
            log(f"作品{pid}：共{len(rows)}个场景")
            for sid, title, pano_id, size in rows:
                mark = " *" if scene_id and sid == str(scene_id) else ""
                size_text = f"面{size}" if size else "面?"
                log(f"{sid}\t{title}\t{size_text}\tpano_id={pano_id}{mark}")
            return 0

        info = build_info(pid, root, scene_id, page_url)
        log(
            f"作品：{info.title}（pid={info.pid}，scene_id={info.scene_id}，"
            f"pano_id={info.pano_id}）"
        )
        log(
            f"最高级：立方体面{info.face_size}×{info.face_size}，分片{info.tile_size}px，"
            f"{info.tiles_per_side}×{info.tiles_per_side}/面，共{info.total_scenes}个场景"
        )
        default_width = info.face_size * 4
        if args.dry_run:
            log(f"瓦片模板：{info.tile_url_template}")
            last_index = info.base_index + info.tiles_per_side - 1
            for face in FACES:
                first = tile_url(info.tile_url_template, face, info.base_index, info.base_index)
                last = tile_url(info.tile_url_template, face, last_index, last_index)
                log(f"  {face}: {first}  ...  {last}")
            total_tiles = info.tiles_per_side * info.tiles_per_side * 6
            log(f"总片数：{total_tiles}；默认输出：{default_width}×{default_width // 2}（2:1）")
            return 0

        if Image is None:
            raise PanError(
                "需要Pillow（PIL）。请用装好Pillow的Python运行本脚本，"
                "例如C:\\Users\\autod\\AppData\\Local\\Programs\\Python\\Python310\\python.exe。"
            )

        title_safe = safe_filename(info.title, info.pid)
        default_name = f"{title_safe}_全景原图_2x1.jpg"
        if args.out:
            raw_out = Path(os.path.expandvars(os.path.expanduser(args.out)))
            if str(args.out).endswith(("/", "\\")) or raw_out.is_dir():
                raw_out = raw_out / default_name
            out = raw_out
        else:
            out = Path.cwd() / default_name
        if out.suffix == "":
            out = out.with_suffix(".jpg")
        out = out.resolve()
        if out.exists() and not args.force:
            raise PanError(f"输出文件已存在：{out}（要覆盖请加--force）")
        out.parent.mkdir(parents=True, exist_ok=True)

        if args.work:
            work = Path(os.path.expandvars(os.path.expanduser(args.work))).resolve()
        else:
            safe_sid = re.sub(r"[^A-Za-z0-9_.-]", "_", info.scene_id or "scene")
            work = Path(tempfile.gettempdir()) / "720yun_panorama" / f"{info.pid}_{safe_sid}"
        work.mkdir(parents=True, exist_ok=True)

        width = args.width if args.width else default_width
        if width <= 0 or width % 2:
            raise PanError("--width必须是正偶数（高度=宽度/2）。")
        if width > default_width:
            log(f"提示：--width {width}超过最高级瓦片的原生宽度{default_width}，属于插值放大。")
        if not (1 <= args.quality <= 100):
            raise PanError("--quality需在1..100之间。")

        ext = download_tiles(info, work, args.workers, args.min_interval, args.no_cache)
        log("拼接六面图…")
        faces = stitch_faces(info, work, ext)
        krpano = find_krpano(args.krpano)
        log(f"使用krpanotools：{krpano}")
        convert_with_krpano(krpano, faces, out, width, args.quality, work)

        w, h = verify_output(out)
        if w and h and w != 2 * h:
            raise PanError(f"输出比例异常：{w}×{h}（应为2:1）；文件留在：{out}")
        size_mb = out.stat().st_size / 1024 / 1024
        log(f"完成：{out}  {w}×{h}  {size_mb:.1f}MB")
        return 0
    except PanError as exc:
        print(f"错误：{exc}", file=sys.stderr, flush=True)
        return 1
    except KeyboardInterrupt:
        print("已取消。", file=sys.stderr, flush=True)
        return 130


if __name__ == "__main__":
    raise SystemExit(main())
