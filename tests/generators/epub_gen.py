"""Deterministic pure-stdlib QA EPUB dataset generator for OmniView Slice 3."""

from __future__ import annotations

import base64
import hashlib
import io
import math
import struct
import wave
import zipfile
import zlib
from pathlib import Path

FIXED_ZIP_TIME = (2026, 12, 1, 0, 0, 0)


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while chunk := f.read(1024 * 1024):
            h.update(chunk)
    return h.hexdigest()


def _png_chunk(tag: bytes, data: bytes) -> bytes:
    return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)


def _sample_cover_png(width: int = 96, height: int = 96) -> bytes:
    ihdr = _png_chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0))
    rows = bytearray()
    for y in range(height):
        rows.append(0)
        for x in range(width):
            rows.extend([(x * 2) & 0xFF, (y * 2) & 0xFF, 210, 255])
    idat = _png_chunk(b"IDAT", zlib.compress(bytes(rows), level=6))
    iend = _png_chunk(b"IEND", b"")
    return b"\x89PNG\r\n\x1a\n" + ihdr + idat + iend


def _write_deterministic_epub(path: Path, files: list[tuple[str, bytes]]) -> None:
    with zipfile.ZipFile(path, "w") as zf:
        # Store EPUB mimetype first & uncompressed per OCF spec
        mime_info = zipfile.ZipInfo("mimetype", date_time=FIXED_ZIP_TIME)
        mime_info.compress_type = zipfile.ZIP_STORED
        zf.writestr(mime_info, b"application/epub+zip")

        for name, content in files:
            info = zipfile.ZipInfo(name, date_time=FIXED_ZIP_TIME)
            info.compress_type = zipfile.ZIP_DEFLATED
            zf.writestr(info, content)


CONTAINER_XML = b"""<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>
"""


def _build_standard_multichapter(path: Path) -> None:
    opf = """<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">omniview-qa-standard-1</dc:identifier>
    <dc:title>OmniView Engineering Handbook</dc:title>
    <dc:creator>OmniView QA Studio</dc:creator>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="cover-img" href="images/cover.png" media-type="image/png"/>
    <item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch3" href="text/ch3.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch4" href="text/ch4.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx" page-progression-direction="ltr">
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
    <itemref idref="ch3"/>
    <itemref idref="ch4"/>
  </spine>
</package>
""".encode("utf-8")

    nav = """<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<body>
  <nav epub:type="toc">
    <ol>
      <li><a href="text/ch1.xhtml">Chapter 1: Architecture</a></li>
      <li><a href="text/ch2.xhtml">Chapter 2: Performance</a>
        <ol><li><a href="text/ch2.xhtml#sec-latency">2.1 Zero-Copy Latency</a></li></ol>
      </li>
      <li><a href="text/ch3.xhtml">Chapter 3: Typography &amp; Themes</a></li>
      <li><a href="text/ch4.xhtml">Chapter 4: Verification</a></li>
    </ol>
  </nav>
</body>
</html>
""".encode("utf-8")

    ncx = """<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <navMap>
    <navPoint id="n1" playOrder="1"><navLabel><text>Chapter 1: Architecture</text></navLabel><content src="text/ch1.xhtml"/></navPoint>
    <navPoint id="n2" playOrder="2"><navLabel><text>Chapter 2: Performance</text></navLabel><content src="text/ch2.xhtml"/></navPoint>
  </navMap>
</ncx>
""".encode("utf-8")

    ch1 = """<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<body>
  <h1>Chapter 1: Architecture</h1>
  <p>Welcome to the OmniView multi-chapter EPUB fixture.</p>
  <figure><img src="../images/cover.png" alt="Cover diagram"/><figcaption>Embedded cover PNG</figcaption></figure>
  <p>Jump directly to <a href="ch2.xhtml#sec-latency">Chapter 2 Zero-Copy Latency</a>.</p>
  <blockquote><p>Headless core engines never depend on UI shells.</p></blockquote>
</body>
</html>
""".encode("utf-8")

    paras_ch2 = "\n".join(
        f"  <p>Paragraph {i}: Pagination and column balance verification across viewport widths.</p>"
        for i in range(1, 24)
    )
    ch2 = f"""<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<body>
  <h1>Chapter 2: Performance</h1>
  <h2 id="sec-latency">2.1 Zero-Copy Latency</h2>
{paras_ch2}
</body>
</html>
""".encode("utf-8")

    ch3 = """<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<body>
  <h1>Chapter 3: Typography &amp; Themes</h1>
  <p>Paragraph A for CFI checkpoint testing.</p>
  <p>Paragraph B: Supports Light, Paper, Sepia, and Dark themes cleanly.</p>
  <table><thead><tr><th>Metric</th><th>Budget</th></tr></thead><tbody><tr><td>Cold Start</td><td>&lt; 300 ms</td></tr><tr><td>RSS</td><td>&lt; 70 MB</td></tr></tbody></table>
</body>
</html>
""".encode("utf-8")

    ch4 = """<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<body>
  <h1>Chapter 4: Verification</h1>
  <p>Final chapter reached cleanly via TOC or keyboard navigation.</p>
</body>
</html>
""".encode("utf-8")

    _write_deterministic_epub(
        path,
        [
            ("META-INF/container.xml", CONTAINER_XML),
            ("OEBPS/content.opf", opf),
            ("OEBPS/nav.xhtml", nav),
            ("OEBPS/toc.ncx", ncx),
            ("OEBPS/images/cover.png", _sample_cover_png()),
            ("OEBPS/text/ch1.xhtml", ch1),
            ("OEBPS/text/ch2.xhtml", ch2),
            ("OEBPS/text/ch3.xhtml", ch3),
            ("OEBPS/text/ch4.xhtml", ch4),
        ],
    )


def _build_malicious_xss(path: Path) -> None:
    opf = """<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">omniview-qa-xss-1</dc:identifier>
    <dc:title>XSS &amp; Zip-Slip Security Probe</dc:title>
    <dc:creator>Security QA</dc:creator>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>
    <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine><itemref idref="ch1"/></spine>
</package>
""".encode("utf-8")

    ch1 = """<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<body>
  <h1>Safe Heading Remains Visible</h1>
  <script>alert(1)</script>
  <img src="x" onerror="alert(2)" alt="xss"/>
  <iframe src="https://evil.example/frame"></iframe>
  <a href="javascript:alert(3)">Malicious Link</a>
  <img src="https://tracker.example/pixel.gif" alt="tracker"/>
  <img src="../../etc/passwd" alt="zipslip"/>
  <p>Normal sanitized paragraph content must still appear cleanly.</p>
</body>
</html>
""".encode("utf-8")

    _write_deterministic_epub(
        path,
        [
            ("META-INF/container.xml", CONTAINER_XML),
            ("OEBPS/content.opf", opf),
            ("OEBPS/ch1.xhtml", ch1),
        ],
    )


def _build_vertical_ruby_cjk(path: Path) -> None:
    opf = """<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">omniview-qa-vertical-1</dc:identifier>
    <dc:title>縱書注音測試集</dc:title>
    <dc:creator>東亞排版組</dc:creator>
    <dc:publisher>OmniView QA Press</dc:publisher>
    <dc:language>zh-Hant</dc:language>
    <dc:date>2026-06-01</dc:date>
    <dc:subject>直排排版</dc:subject>
    <dc:subject>東亞典籍</dc:subject>
    <dc:rights>CC BY 4.0</dc:rights>
    <dc:description>包含多卷長章節、日漢混排注音、腳註與分頁標籤的東亞直排測試電子書。</dc:description>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ch1" href="v1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="v2.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch3" href="v3.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch4" href="v4.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine page-progression-direction="rtl">
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
    <itemref idref="ch3"/>
    <itemref idref="ch4"/>
  </spine>
</package>
""".encode("utf-8")

    nav = """<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<body>
  <nav epub:type="toc">
    <ol>
      <li><a href="v1.xhtml">第一幕・漢字とルビ（長篇序說）</a>
        <ol>
          <li><a href="v1.xhtml#v1-s1">第一節・起首與直排韻律</a></li>
          <li><a href="v1.xhtml#v1-s2">第二節・天干地支與長行檢定</a></li>
        </ol>
      </li>
      <li><a href="v2.xhtml">第二幕・繁體注音與典籍排版</a>
        <ol>
          <li><a href="v2.xhtml#v2-s1">第一節・宋刻版式與行距</a></li>
          <li><a href="v2.xhtml#v2-s2">第二節・句讀與腳註參照</a></li>
        </ol>
      </li>
      <li><a href="v3.xhtml">第三幕・行進與跳頁定位實測</a></li>
      <li><a href="v4.xhtml">第四幕・跋文與校勘記</a></li>
    </ol>
  </nav>
  <nav epub:type="landmarks">
    <ol>
      <li><a epub:type="bodymatter" href="v1.xhtml">正文起始</a></li>
      <li><a epub:type="toc" href="v3.xhtml">定位測試章</a></li>
    </ol>
  </nav>
  <nav epub:type="page-list">
    <ol>
      <li><a href="v1.xhtml#v1-s1">1</a></li>
      <li><a href="v1.xhtml#v1-s2">8</a></li>
      <li><a href="v2.xhtml#v2-s1">15</a></li>
      <li><a href="v3.xhtml">24</a></li>
      <li><a href="v4.xhtml">32</a></li>
    </ol>
  </nav>
</body>
</html>
""".encode("utf-8")

    stems = [
        "子曰：溫故而知新，可以為師矣。直排書頁自右向左推展，字行垂直流瀉，視線順應千年竹簡與雕版書卷之自然節奏。",
        "夫版面之要，在於疏密得宜、行氣貫通。若行間過窄則文氣相迫，過寬則目力易散，故精細調校字級與行高尤為關鍵。",
        "古人讀書講求字斟句酌，往往一行一詠、一頁一思；及至檢索長卷，則須整頁飛渡，方能在卷帙浩繁中疾步尋蹤。",
        "東亞刊本兼用漢字、<ruby>振<rt>ふ</rt></ruby>り<ruby>仮名<rt>がな</rt></ruby>與繁體<ruby>注音<rt>ㄓㄨˋ ㄧㄣ</rt></ruby>，旁註高居字側而不亂主幹行距，乃直排引擎試金之石。",
        "當視窗寬度變動或字號伸縮時，閱讀器須牢記讀者方才停駐之語句，不得因重排算頁而令目光迷失於前後數千言之外。",
    ]

    def make_paragraphs(chapter_tag: str, start_idx: int, count: int) -> str:
        blocks = []
        for idx in range(start_idx, start_idx + count):
            base = stems[idx % len(stems)]
            blocks.append(
                f"  <p>【{chapter_tag}・第{idx:02d}段】{base}"
                f"天地玄黃，宇宙洪荒；日月盈昃，辰宿列張；寒來暑往，秋收冬藏。"
                f"此段特設編號「{chapter_tag}-{idx:02d}」，便於人工測試逐行微調與按頁切換後是否精準落回同一豎行。</p>"
            )
        return "\n".join(blocks)

    v1 = f"""<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<body>
  <h1>第一幕・漢字とルビ（長篇序說）</h1>
  <h2 id="v1-s1">第一節・起首與直排韻律</h2>
  <p><ruby>日本語<rt>にほんご</rt></ruby>の<ruby>縦書<rt>たてが</rt></ruby>きと<ruby>漢字<rt>かんじ</rt></ruby>表示を確認します。</p>
  <p><ruby>電子書籍<rt>でんししょせき</rt></ruby>の読みやすさを重視します。<a epub:type="noteref" href="#fn-v1">¹</a></p>
  <blockquote><p>「凡治直排之書，行不越界，頁不失位，讀者乃能心手相忘。」</p></blockquote>
{make_paragraphs("卷一甲", 1, 18)}
  <h2 id="v1-s2">第二節・天干地支與長行檢定</h2>
{make_paragraphs("卷一乙", 19, 20)}
  <aside epub:type="footnote" id="fn-v1">
    <p>註一：直排步進同時支援「按頁」與「按行」，且互切時保留行級座標。</p>
  </aside>
</body>
</html>
""".encode("utf-8")

    v2 = f"""<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<body>
  <h1>第二幕・繁體注音與典籍排版</h1>
  <h2 id="v2-s1">第一節・宋刻版式與行距</h2>
  <p>繁體中文直排與<ruby>閱讀<rt>ㄩㄝˋ ㄉㄨˊ</rt></ruby>標音測試段落。<a epub:type="noteref" href="#fn-v2">²</a></p>
{make_paragraphs("卷二甲", 1, 16)}
  <h2 id="v2-s2">第二節・句讀與腳註參照</h2>
{make_paragraphs("卷二乙", 17, 16)}
  <aside epub:type="footnote" id="fn-v2">
    <p>註二：繁體中文標音可使用 Bopomofo 注音符號並緊貼字側顯示。</p>
  </aside>
</body>
</html>
""".encode("utf-8")

    v3 = f"""<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<body>
  <h1>第三幕・行進與跳頁定位實測</h1>
  <p>本章專供檢驗「按行」精讀與「按頁」趕路雙模式並存之手感和穩定性。</p>
{make_paragraphs("卷三", 1, 24)}
</body>
</html>
""".encode("utf-8")

    v4 = f"""<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<body>
  <h1>第四幕・跋文與校勘記</h1>
  <p>全書至此凡四卷，覆蓋<ruby>書籤<rt>しおり</rt></ruby>、搜尋、注音與長章跨頁重排。</p>
{make_paragraphs("卷四", 1, 18)}
</body>
</html>
""".encode("utf-8")

    _write_deterministic_epub(
        path,
        [
            ("META-INF/container.xml", CONTAINER_XML),
            ("OEBPS/content.opf", opf),
            ("OEBPS/nav.xhtml", nav),
            ("OEBPS/v1.xhtml", v1),
            ("OEBPS/v2.xhtml", v2),
            ("OEBPS/v3.xhtml", v3),
            ("OEBPS/v4.xhtml", v4),
        ],
    )


def _idpf_obfuscate_font(uid: str, raw: bytes) -> bytes:
    stripped = "".join(uid.split()).encode("utf-8")
    key = hashlib.sha1(stripped).digest()
    out = bytearray(raw)
    for i in range(min(1040, len(out))):
        out[i] ^= key[i % len(key)]
    return bytes(out)


def _build_oreilly_style_rich(path: Path) -> None:
    uid = "urn:uuid:9781098117603-omniview-rich"
    opf = f"""<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">{uid}</dc:identifier>
    <dc:title>Systems Design with Rich CSS &amp; SVG</dc:title>
    <dc:creator>Ada Lovelace</dc:creator>
    <dc:creator>Grace Hopper</dc:creator>
    <dc:publisher>O'Reilly Technical QA</dc:publisher>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="cover-img" href="images/cover.png" media-type="image/png" properties="cover-image"/>
    <item id="style-main" href="styles/book.css" media-type="text/css"/>
    <item id="font-serif" href="fonts/book.woff2" media-type="font/woff2"/>
    <item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine page-progression-direction="ltr">
    <itemref idref="ch1"/>
  </spine>
</package>
""".encode("utf-8")

    encryption_xml = """<?xml version="1.0" encoding="UTF-8"?>
<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container"
            xmlns:enc="http://www.w3.org/2001/04/xmlenc#">
  <enc:EncryptedData>
    <enc:EncryptionMethod Algorithm="http://www.idpf.org/2008/embedding"/>
    <enc:CipherData>
      <enc:CipherReference URI="OEBPS/fonts/book.woff2"/>
    </enc:CipherData>
  </enc:EncryptedData>
</encryption>
""".encode("utf-8")

    nav = """<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<body>
  <nav epub:type="toc landmarks">
    <ol>
      <li><span>Part I · Foundations</span>
        <ol>
          <li><a href="text/ch1.xhtml"><span>Ch</span>apter 1: Rich Formatting</a></li>
        </ol>
      </li>
    </ol>
  </nav>
</body>
</html>
""".encode("utf-8")

    book_css = """
@import url("https://tracker.example/external.css");
@font-face {
  font-family: "QAEditorial";
  src: url("../fonts/book.woff2") format("woff2");
}
body {
  background-color: #ffffff;
  color: #000000;
  font-family: "QAEditorial", Georgia, serif;
}
.callout {
  border-left: 4px solid #2563eb;
  background-color: #eff6ff;
  padding: 0.75rem 1rem;
}
pre.programlisting {
  font-family: monospace;
  background-color: #f8fafc;
}
""".encode("utf-8")

    ch1 = """<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head>
  <link rel="stylesheet" type="text/css" href="../styles/book.css"/>
</head>
<body>
  <h1 class="chapter-title">Chapter 1: Rich Formatting</h1>
  <div class="callout"><p>O'Reilly-style callout box preserved cleanly.</p></div>
  <pre class="programlisting">fn zero_copy_slice() -&gt; bool { true }</pre>
  <svg viewBox="0 0 120 60" width="120" height="60">
    <rect x="4" y="4" width="112" height="52" fill="#e2e8f0" stroke="#334155"/>
    <text x="16" y="34">VFS Core</text>
  </svg>
</body>
</html>
""".encode("utf-8")

    plain_woff2_stub = b"wOF2" + b"\x00\x01\x00\x00" + b"OMNIVIEW-QA-FONT-PAYLOAD" * 8
    obf_font = _idpf_obfuscate_font(uid, plain_woff2_stub)

    _write_deterministic_epub(
        path,
        [
            ("META-INF/container.xml", CONTAINER_XML),
            ("META-INF/encryption.xml", encryption_xml),
            ("OEBPS/content.opf", opf),
            ("OEBPS/nav.xhtml", nav),
            ("OEBPS/images/cover.png", _sample_cover_png()),
            ("OEBPS/styles/book.css", book_css),
            ("OEBPS/fonts/book.woff2", obf_font),
            ("OEBPS/text/ch1.xhtml", ch1),
        ],
    )


_DEMO_WEBM_ZLIB_B64 = (
    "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"
    "CUUGbdoHjPH0AyFq7hq5b5VKWmdtLSc/6z8MJuuGlrrS6Hp3SdEwMccumQbWoFDeo3WE9XAom1gw7IHtKfIHNznn5qEHyM8X"
    "t7lShuizyMB5Al3Aid2d0ZwHAJ8VEeJcZFVQpqF3+gNrL6PpHLcZegCV2s5w1cvQdrE823fXZDtCeY4xZJB5JLlwIpsEaF7l"
    "HO8qY+ckFdDtKTVVe7IhWJpklDIEfI+6ItTVVFwaf1urMjul8+XsTAfVO/h9iNJ82XsjwOjZN1ozYLSxb7VZM3akC6hgAiN/"
    "RDHbGo8xT9/y2r43hCVV7oV05h07sL39jbrTxMb0A56fdEZFLtQStiHrzFYXf1rmkpu18Crk5/cBhrEp4QHFbCjVlK+O65MR"
    "gMwbP1nWTtxQk+seMziCA6jDuasZDaLEvonS07IDoIWJNl45TkaS5jbvoHi3qAtCMsrqY4++jzq5dyfQgV1XZuyImC0+3Un5"
    "gOb5I8+Z1dtAp46Cm1LOZTs5JXT45MJ9UCbcKkaoK16scgC4mTxJnnML+L3r5GLddiMXa1xatmVeZGgzx7uq4WOfpoTKxS4l"
    "ObZ9EaylC9hjEcZGewqhCk9Kl6vr5Q/jI518V+hD+dlK+8v2imJedQGp8h5aPz0Blrfg7MqmlMXjOSZsd3zYVHB15PNJy804"
    "wFpQ0rPeKArWMlhUc/Bx/McnZZH7xiSI28MGosLtcT9mpe1Ajfil8+lCYfSVh1ZokKRieGot9umloaPrrpVle6g/SbXjQJZJ"
    "gQbKPNlLNeHT6GTE4VMXNIPOx6jG+VYjZ4WqrxhqAuBArNYrefa9wI1yU9+rdBkr/WoyvijpHbLVkM8wGdbqKVNvBGxT+K85"
    "sOcH8mefyTCXNu5KFd3mjmwE/M62G7PiNzS94Ki8v+IEyZwfEvI9+2O26sL6LlWdy10CasXc0snapN+DL2kL+V7dSLJUUk85"
    "hcQ98o3/xnWEpevHxUElSudH5k0iG5dp4tklwIO4bq6aubSWhhnZUkreaE/5bOgsbA1ve5esQkYpm8A0kWcGxbgiTi4El3QX"
    "vpeRFFDl3ynU+WhRDecDNdsPy5682WgRufq8GSqoVIV2EblOU9ZPjvpY2fDh7mSbeQvIlcghU54TShGW6Ncn7C3F2ENLcC+q"
    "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"
    "ZPBZrjv9V20761Wev1ASagg7NbUHgOMzwcgHnE93tqbBA6TMbcr0QdFNofB2YYb7FaPPR/YmPwqqer3XwQSYF/uVxJfHkdD1"
    "pJWRPOXu6jieuFDpqtRnM6RwBxjqd6swPw/v/Aw4ky3m7rK8kB5Lu7grwkeC0oM5eU3KxKDeBrfSCejkeMnuzk8w4YkkRWwL"
    "WpQiyx/inQJ/TzaCKamINVeEhziwIfFDphGxSv+wxelp6hVfJ61Pgf9hTgxB+QikI804QxerJFHQNHyRHePsAaHjN0P+hzKv"
    "CJY/j9Ck6/g50wKrr5PwJo0a4UDx6oVVfwbXzjYRoEE0b2bHXK5vcF/B3u0/qE8ho9rzy8dPgqYEXOmyGlHqEKeqHqLGfXeu"
    "HPSdpnBhvqlbafD1nsw2C4+rSNYuczI1u/CuyyKgu/vwFNc4Z06Cnz7u8JN4qUqev47TPqM01iDUS+dox3vWOntzoCtaFc9h"
    "XlxntJlgbVaITINCxFa0KlE5IgBn21BqpYLg1NP9mYP/lmDsc/5XCnWA9X9gLxI83XZd3pZlNeMUJoJpgLyrACCeTnOFfzvl"
    "HP+nYB1sZHS6a7Bh2ImAmgN/992RIAcV8+IEjOhDtjv8e7pJRJr9v+DRa6imhgDy1gqkM50g/t+9x8RktobQ+UTHhiTiImon"
    "UMPjrL/D46hfqM3fGcwjhWl1vfaF/NPzzMTwpG/fllM5QUyhRyjuk9ok+1lkj+lCJBWzmzFjpgMlA9giCuEnchA5Dw1+GoG/"
    "55K/4slt86ZE9KjDyBciejiUPAo6AUWYxDlPmGOqRVeg27ZJ4+PJHF4fKLd+QjBy43qQpLyJAz/dJWAKXpnxulSNRar0i6lf"
    "kSC2hpLqZYQ3md5Caph4OaeTaRqMj5snULjIQqTvkxnznZSnupjG95r8oTwEN95sGRurxrrkuH1y/rbE7h2YQ+S35QGq7701"
    "+aadwJSM9cM7hUHxHU/lPKq/7I/aNn0dp8xc7JzRce1nTR7nBvd75zPf87Ny36quxgoMN1p6PJutbz+f+dE89+V5/6ougvK9"
    "Mw+Oj15us4iIV8Fsa1Btv5sdXeK21aR2jFuQvACJMRzfUTbSqIxwWxiDp27H5RH0Xm/OZgcWAz8C2NthbM1ZSRFucpXkueRT"
    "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"
)


def _sample_chime_wav(seconds: int = 8, sample_rate: int = 16000) -> bytes:
    """Synthesizes an 8-second C4-C5 ascending musical scale WAV in pure stdlib Python."""
    notes = [261.63, 293.66, 329.63, 349.23, 392.00, 440.00, 493.88, 523.25]
    pcm = bytearray()
    total_samples = seconds * sample_rate
    for i in range(total_samples):
        sec = min(len(notes) - 1, i // sample_rate)
        t_in_sec = (i % sample_rate) / float(sample_rate)
        env = min(1.0, t_in_sec * 20.0) * max(0.0, 1.0 - t_in_sec * 1.05)
        val = int(9500 * env * math.sin(2.0 * math.pi * notes[sec] * i / float(sample_rate)))
        pcm.extend(struct.pack("<h", val))
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(bytes(pcm))
    return buf.getvalue()


def _build_media_av_sample(path: Path) -> None:
    uid = "urn:uuid:omniview-qa-media-av-2026"
    opf = f"""<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.2" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">{uid}</dc:identifier>
    <dc:title>EPUB 3 音視頻與字幕實測樣本</dc:title>
    <dc:creator>OmniView Media QA</dc:creator>
    <dc:publisher>OmniView Technical Press</dc:publisher>
    <dc:language>zh-CN</dc:language>
    <dc:date>2026-12-09</dc:date>
    <dc:subject>Multimedia</dc:subject>
    <dc:subject>EPUB 3.2</dc:subject>
    <dc:rights>MIT QA Fixture</dc:rights>
    <dc:description>用於實測包內 audio/video 播放、HTTP Range (206) 進度條拖動、WebVTT 字幕、autoplay 剝離與外鏈媒體攔截的完整樣本。</dc:description>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="poster" href="media/poster.png" media-type="image/png" properties="cover-image"/>
    <item id="audio-chime" href="media/chime.wav" media-type="audio/wav"/>
    <item id="video-demo" href="media/demo.webm" media-type="video/webm"/>
    <item id="track-vtt" href="media/captions.vtt" media-type="text/vtt"/>
    <item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine page-progression-direction="ltr">
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
  </spine>
</package>
""".encode("utf-8")

    nav = """<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<body>
  <nav epub:type="toc">
    <ol>
      <li><a href="text/ch1.xhtml">第一章・包內音頻與視頻（Range 拖動）</a></li>
      <li><a href="text/ch2.xhtml">第二章・安全防護（禁止自動播放與外鏈媒體）</a></li>
    </ol>
  </nav>
</body>
</html>
""".encode("utf-8")

    captions_vtt = "\n".join([
        "WEBVTT",
        "",
        "00:00.000 --> 00:02.000",
        "00-01 秒：起始測試畫面（深藍背景）",
        "",
        "00:02.000 --> 00:04.000",
        "02-03 秒：中段 Seek 驗證（206 Partial Content）",
        "",
        "00:04.000 --> 00:06.000",
        "04-05 秒：後半段跳轉檢查",
        "",
        "00:06.000 --> 00:08.000",
        "06-07 秒：視頻計數結束",
        "",
    ]).encode("utf-8")

    ch1 = """<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<body>
  <h1>第一章・包內音頻與視頻（Range 拖動）</h1>
  <p>本頁內嵌包內音頻與視頻，用於驗證手動播放、字幕顯示，以及拖動進度條時 <code>omniview-epub://</code> 返回 <code>206 Partial Content</code>。</p>

  <h2>1. 包內音頻（8 秒 C 大調音階，原標籤含 autoplay 應被剝離）</h2>
  <p>每 1 秒升一個音階（Do → Re → Mi → Fa → Sol → La → Si → Do），便於拖動進度條時聽辨 Seek 是否精準。</p>
  <audio controls="controls" autoplay="autoplay" preload="metadata" src="../media/chime.wav"></audio>

  <h2>2. 包內視頻（8 秒 00→07 秒計數畫面 + WebVTT 字幕）</h2>
  <p>點擊播放或直接拖動視頻進度條，畫面中央會顯示對應秒數 <code>00</code>～<code>07</code> 並隨進度變色，同時顯示中文字幕。</p>
  <video controls="controls" preload="metadata" width="320" height="180" poster="../media/poster.png">
    <source src="../media/demo.webm" type="video/webm"/>
    <track kind="subtitles" srclang="zh" label="中文說明" src="../media/captions.vtt" default="default"/>
  </video>
</body>
</html>
""".encode("utf-8")

    ch2 = """<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<body>
  <h1>第二章・安全防護（禁止自動播放與外鏈媒體）</h1>
  <p>下方包含兩個指向外部 <code>https://</code> 的媒體元素；經過 <code>ammonia</code> 清洗後，外部 <code>src</code> 與 <code>poster</code> 應被安全剝離，不會發起任何外網請求。</p>
  <audio controls="controls" autoplay="autoplay" src="https://tracker.example/external-audio.mp3"></audio>
  <video controls="controls" poster="https://tracker.example/poster.jpg" src="https://tracker.example/external-video.mp4"></video>
</body>
</html>
""".encode("utf-8")

    _write_deterministic_epub(
        path,
        [
            ("META-INF/container.xml", CONTAINER_XML),
            ("OEBPS/content.opf", opf),
            ("OEBPS/nav.xhtml", nav),
            ("OEBPS/media/poster.png", _sample_cover_png(320, 180)),
            ("OEBPS/media/chime.wav", _sample_chime_wav()),
            ("OEBPS/media/demo.webm", zlib.decompress(base64.b64decode(_DEMO_WEBM_ZLIB_B64))),
            ("OEBPS/media/captions.vtt", captions_vtt),
            ("OEBPS/text/ch1.xhtml", ch1),
            ("OEBPS/text/ch2.xhtml", ch2),
        ],
    )


def _simple_nav(entries: list[tuple[str, str]]) -> bytes:
    items = "\n".join(f'      <li><a href="{href}">{title}</a></li>' for href, title in entries)
    return f"""<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<body>
  <nav epub:type="toc">
    <ol>
{items}
    </ol>
  </nav>
</body>
</html>
""".encode("utf-8")


def _build_rtl_arabic_horizontal(path: Path) -> None:
    """Arabic book: RTL page progression but horizontal writing (must never auto-switch to vertical)."""
    opf = """<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid" xml:lang="ar" dir="rtl">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">omniview-qa-rtl-arabic-1</dc:identifier>
    <dc:title>كتاب اختبار الاتجاه</dc:title>
    <dc:creator>فريق الجودة</dc:creator>
    <dc:language>ar</dc:language>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="css" href="styles/book.css" media-type="text/css"/>
    <item id="c1" href="text/c1.xhtml" media-type="application/xhtml+xml"/>
    <item id="c2" href="text/c2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine page-progression-direction="rtl">
    <itemref idref="c1"/>
    <itemref idref="c2"/>
  </spine>
</package>
""".encode("utf-8")

    css = b"body { direction: rtl; text-align: justify; }\np.en { font-style: italic; }\n"
    stems = [
        "هذا كتاب تجريبي لاختبار اتجاه النص من اليمين إلى اليسار في قارئ الكتب الإلكترونية.",
        "يجب أن تبقى الأسطر أفقية، وأن تبدأ الفقرات من الجهة اليمنى مع محاذاة متساوية للطرفين.",
        "تحتوي هذه الفقرة على رقم ١٢٣٤ وكلمة OmniView لاختبار النص ثنائي الاتجاه داخل السطر.",
    ]

    def chapter(title: str, tag: str) -> bytes:
        paras = "\n".join(
            f"  <p>{tag}-{idx:02d}: {stems[idx % len(stems)]} {stems[(idx + 1) % len(stems)]}</p>"
            for idx in range(1, 31)
        )
        return f"""<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="ar" lang="ar" dir="rtl">
<head><title>{title}</title><link rel="stylesheet" type="text/css" href="../styles/book.css"/></head>
<body>
  <h1>{title}</h1>
  <p class="en" dir="ltr">An English quotation keeps its own left-to-right direction.</p>
{paras}
</body>
</html>
""".encode("utf-8")

    _write_deterministic_epub(
        path,
        [
            ("META-INF/container.xml", CONTAINER_XML),
            ("OEBPS/content.opf", opf),
            ("OEBPS/nav.xhtml", _simple_nav([("text/c1.xhtml", "الفصل الأول"), ("text/c2.xhtml", "الفصل الثاني")])),
            ("OEBPS/styles/book.css", css),
            ("OEBPS/text/c1.xhtml", chapter("الفصل الأول", "أ")),
            ("OEBPS/text/c2.xhtml", chapter("الفصل الثاني", "ب")),
        ],
    )


_EBPAJ_BOOK_STYLE = b"""@charset "UTF-8";
@import url("style-reset.css");
@import url("style-standard.css");
"""
_EBPAJ_RESET = b"html, body { margin: 0; padding: 0; }\n"
_EBPAJ_STANDARD = b"""@charset "UTF-8";
.hltr { -epub-writing-mode: horizontal-tb; -webkit-writing-mode: horizontal-tb; writing-mode: horizontal-tb; }
.vrtl { -epub-writing-mode: vertical-rl; -webkit-writing-mode: vertical-rl; writing-mode: vertical-rl; }
/* A vertical sidebar inside horizontal books must not flip the whole book. */
.tate-sidebar { -epub-writing-mode: vertical-rl; writing-mode: vertical-rl; }
p { margin: 0; text-indent: 1em; }
"""


def _build_ebpaj_ja(path: Path, vertical: bool) -> None:
    """EBPAJ (電書協) template: the root class picks the writing mode from one shared stylesheet."""
    root_class = "vrtl" if vertical else "hltr"
    progression = "rtl" if vertical else "ltr"
    label = "縦組み" if vertical else "横組み"
    opf = f"""<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">omniview-qa-ebpaj-{root_class}</dc:identifier>
    <dc:title>電書協テンプレート{label}テスト</dc:title>
    <dc:creator>品質保証班</dc:creator>
    <dc:language>ja</dc:language>
  </metadata>
  <manifest>
    <item id="nav" href="navigation-documents.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="cover" href="images/cover.png" media-type="image/png" properties="cover-image"/>
    <item id="book-style" href="style/book-style.css" media-type="text/css"/>
    <item id="style-reset" href="style/style-reset.css" media-type="text/css"/>
    <item id="style-standard" href="style/style-standard.css" media-type="text/css"/>
    <item id="p-cover" href="xhtml/p-cover.xhtml" media-type="application/xhtml+xml"/>
    <item id="p-001" href="xhtml/p-001.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine page-progression-direction="{progression}">
    <itemref idref="p-cover" linear="yes"/>
    <itemref idref="p-001" linear="yes"/>
  </spine>
</package>
""".encode("utf-8")

    # The cover carries no root class, so detection has to look past it.
    cover = """<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="ja">
<head><title>表紙</title></head>
<body><p><img src="../images/cover.png" alt="表紙"/></p></body>
</html>
""".encode("utf-8")

    paras = "\n".join(
        f"  <p>第{idx:02d}段落。<ruby>電子書籍<rt>でんししょせき</rt></ruby>の{label}を確認するための本文です。"
        "行頭と行末、句読点の位置が正しく表示されることを確かめます。</p>"
        for idx in range(1, 25)
    )
    body = f"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="ja" class="{root_class}">
<head>
<meta charset="UTF-8"/>
<title>本文</title>
<link rel="stylesheet" type="text/css" href="../style/book-style.css"/>
</head>
<body class="p-text">
  <h1>{label}の本文</h1>
{paras}
</body>
</html>
""".encode("utf-8")

    _write_deterministic_epub(
        path,
        [
            ("META-INF/container.xml", CONTAINER_XML),
            ("OEBPS/content.opf", opf),
            ("OEBPS/navigation-documents.xhtml", _simple_nav([("xhtml/p-cover.xhtml", "表紙"), ("xhtml/p-001.xhtml", "本文")])),
            ("OEBPS/images/cover.png", _sample_cover_png(64, 96)),
            ("OEBPS/style/book-style.css", _EBPAJ_BOOK_STYLE),
            ("OEBPS/style/style-reset.css", _EBPAJ_RESET),
            ("OEBPS/style/style-standard.css", _EBPAJ_STANDARD),
            ("OEBPS/xhtml/p-cover.xhtml", cover),
            ("OEBPS/xhtml/p-001.xhtml", body),
        ],
    )


def _build_hostile_css(path: Path) -> None:
    """Malformed and hostile publisher CSS: unterminated blocks and remote fetches CSS can hide."""
    opf = """<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">omniview-qa-hostile-css-1</dc:identifier>
    <dc:title>Hostile CSS Sample</dc:title>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="css" href="styles/tail.css" media-type="text/css"/>
    <item id="ok" href="images/ok.png" media-type="image/png"/>
    <item id="c1" href="text/c1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="c1"/>
  </spine>
</package>
""".encode("utf-8")

    # Ends inside an unterminated block whose last character is multibyte.
    tail_css = (
        ".hero { background-image: image-set(\"../images/ok.png\" 1x); }\n"
        ".track1 { background-image: image-set(\"https://tracker.example/a.png\" 1x); }\n"
        ".track2 { background: \\75 rl(https://tracker.example/b.png); }\n"
        ".track3 { --bg: \"https://tracker.example/c.png\"; }\n"
        ".track4 { background-image: image-set(var(--bg) 1x); }\n"
        ".track5 { background-image: -webkit-image-set(\"https:\\\\\\\\tracker.example/e.png\" 1x); }\n"
        ".cjk { font-family: 宋体"
    ).encode("utf-8")

    chapter = """<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head>
<title>Hostile CSS</title>
<link rel="stylesheet" type="text/css" href="../styles/tail.css"/>
<style>p.lead { color: #b91c1c; } .unterminated {</style>
</head>
<body>
  <h1 class="hero">Hostile CSS chapter still renders.</h1>
  <p class="lead track1 track2 track3 track4 track5">Remote references hidden in CSS must never load.</p>
  <p style="background-image: image-set('//tracker.example/d.png' 1x); color: #1d4ed8">Inline style with a hidden remote image.</p>
  <p class="cjk">最后一个样式块没有闭合。</p>
</body>
</html>
""".encode("utf-8")

    _write_deterministic_epub(
        path,
        [
            ("META-INF/container.xml", CONTAINER_XML),
            ("OEBPS/content.opf", opf),
            ("OEBPS/nav.xhtml", _simple_nav([("text/c1.xhtml", "Hostile CSS")])),
            ("OEBPS/styles/tail.css", tail_css),
            ("OEBPS/images/ok.png", _sample_cover_png(16, 16)),
            ("OEBPS/text/c1.xhtml", chapter),
        ],
    )


def _build_publisher_cascade(path: Path) -> None:
    """Publisher styling the reader must respect: root classes, novel indents, centred lines,
    absolute sizes, a 62.5% + rem root, !important, alternate and print stylesheets, footnotes."""
    opf = """<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">omniview-qa-publisher-cascade-1</dc:identifier>
    <dc:title>Publisher Cascade Sample</dc:title>
    <dc:creator>OmniView QA</dc:creator>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="main" href="styles/main.css" media-type="text/css"/>
    <item id="base" href="styles/base.css" media-type="text/css"/>
    <item id="night" href="styles/night.css" media-type="text/css"/>
    <item id="print" href="styles/print.css" media-type="text/css"/>
    <item id="c1" href="text/c1.xhtml" media-type="application/xhtml+xml"/>
    <item id="c2" href="text/c2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="c1"/>
    <itemref idref="c2"/>
  </spine>
</package>
""".encode("utf-8")

    base_css = b"ul.dashes { list-style-type: square; }\n"
    main_css = b"""@charset "UTF-8";
@import url("base.css");
html { font-size: 62.5%; }
body.novel { font-size: 1.6rem; line-height: 18px; }
p { margin: 0; text-indent: 1.5em; }
p.center { text-align: center; text-indent: 0; }
p.scene { text-align: center; margin: 1em 0; }
h1 { font-size: 24pt; text-align: center; }
:is(h2, h3).subtitle { font-variant: small-caps; }
aside[epub|type~="footnote"] { font-size: x-small; }
.tight { line-height: 1.1 !important; }
"""
    night_css = b"body { color: #eeeeee; }\np { color: #dddddd; }\n"
    print_css = b"p { orphans: 5; }\n"

    paras = "\n".join(
        f"  <p>Paragraph {idx:02d} of the novel keeps the publisher's first-line indent and has no "
        "space between paragraphs, the way the book was typeset.</p>"
        for idx in range(1, 21)
    )
    c1 = f"""<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="en" lang="en" class="book">
<head>
<title>Chapter One</title>
<link rel="stylesheet" type="text/css" href="../styles/main.css"/>
<link rel="alternate stylesheet" type="text/css" title="Night" href="../styles/night.css"/>
<link rel="stylesheet" type="text/css" media="print" href="../styles/print.css"/>
</head>
<body class="novel" style="font-size: 12pt !important">
  <h1>Chapter One</h1>
  <h2 class="subtitle">In Which Styles Return</h2>
  <p class="center">A centred epigraph line.</p>
{paras}
  <p class="scene">* * *</p>
  <p class="tight">A tight paragraph with a footnote reference.<a epub:type="noteref" href="#fn1" id="fnref1">1</a></p>
  <ul class="dashes"><li>First listed item</li><li>Second listed item</li></ul>
  <ol><li>Numbered one</li><li>Numbered two</li></ol>
  <aside epub:type="footnote" id="fn1"><p>The footnote text belongs in a pop-up.</p></aside>
  <p>See the <a epub:type="noteref" href="c2.xhtml#en1" id="enref1">endnote</a>.</p>
</body>
</html>
""".encode("utf-8")

    c2 = """<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="en" lang="en">
<head><title>Notes</title><link rel="stylesheet" type="text/css" href="../styles/main.css"/></head>
<body>
  <h1>Notes</h1>
  <section epub:type="endnotes">
    <ol>
      <li id="en1"><p>The endnote stays visible in this notes chapter. <a href="c1.xhtml#enref1">Back</a></p></li>
    </ol>
  </section>
</body>
</html>
""".encode("utf-8")

    _write_deterministic_epub(
        path,
        [
            ("META-INF/container.xml", CONTAINER_XML),
            ("OEBPS/content.opf", opf),
            ("OEBPS/nav.xhtml", _simple_nav([("text/c1.xhtml", "Chapter One"), ("text/c2.xhtml", "Notes")])),
            ("OEBPS/styles/main.css", main_css),
            ("OEBPS/styles/base.css", base_css),
            ("OEBPS/styles/night.css", night_css),
            ("OEBPS/styles/print.css", print_css),
            ("OEBPS/text/c1.xhtml", c1),
            ("OEBPS/text/c2.xhtml", c2),
        ],
    )


def _build_image_spine_comic(path: Path) -> None:
    opf = """<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">omniview-qa-comic-1</dc:identifier>
    <dc:title>Fixed Image Spine Comic</dc:title>
    <dc:creator>OmniView QA Studio</dc:creator>
    <dc:language>ja</dc:language>
    <meta property="rendition:layout">pre-paginated</meta>
    <meta property="rendition:spread">landscape</meta>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="p1" href="images/page1.png" media-type="image/png"/>
    <item id="p2" href="images/page2.svg" media-type="image/svg+xml"/>
  </manifest>
  <spine page-progression-direction="rtl">
    <itemref idref="p1"/>
    <itemref idref="p2"/>
  </spine>
</package>
""".encode("utf-8")

    svg = b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 300" width="200" height="300"><rect width="200" height="300" fill="#fef3c7"/><text x="20" y="150" font-size="24">Page 2</text></svg>'
    _write_deterministic_epub(
        path,
        [
            ("META-INF/container.xml", CONTAINER_XML),
            ("OEBPS/content.opf", opf),
            ("OEBPS/nav.xhtml", _simple_nav([("images/page1.png", "Page 1"), ("images/page2.svg", "Page 2")])),
            ("OEBPS/images/page1.png", _sample_cover_png(120, 180)),
            ("OEBPS/images/page2.svg", svg),
        ],
    )


def _build_vertical_lr_cjk(path: Path) -> None:
    opf = """<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid" xml:lang="zh-TW">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">omniview-qa-vert-lr-1</dc:identifier>
    <dc:title>直排左起示例</dc:title>
    <dc:language>zh-TW</dc:language>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="css" href="styles/lr.css" media-type="text/css"/>
    <item id="c1" href="text/c1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine page-progression-direction="ltr">
    <itemref idref="c1"/>
  </spine>
</package>
""".encode("utf-8")
    css = b"body { writing-mode: vertical-lr; }\n"
    c1 = """<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="zh-TW" lang="zh-TW">
<head><title>第一章</title><link rel="stylesheet" type="text/css" href="../styles/lr.css"/></head>
<body><h1>直排左起第一節</h1><p>蒙古文及部分學術校勘採用 vertical-lr 排版。</p></body>
</html>
""".encode("utf-8")
    _write_deterministic_epub(
        path,
        [
            ("META-INF/container.xml", CONTAINER_XML),
            ("OEBPS/content.opf", opf),
            ("OEBPS/nav.xhtml", _simple_nav([("text/c1.xhtml", "直排左起第一節")])),
            ("OEBPS/styles/lr.css", css),
            ("OEBPS/text/c1.xhtml", c1),
        ],
    )


def _build_epub2_ncx_legacy(path: Path) -> None:
    opf = """<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">omniview-qa-epub2-ncx-1</dc:identifier>
    <dc:title>EPUB2 NCX Legacy Sample</dc:title>
    <dc:language>ja</dc:language>
  </metadata>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="c1" href="text/c1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx">
    <itemref idref="c1"/>
  </spine>
</package>
""".encode("utf-8")
    ncx = """<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE ncx PUBLIC "-//NISO//DTD ncx 2005-1//EN" "http://www.daisy.org/z3986/2005/ncx-2005-1.dtd">
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head><meta name="dtb:uid" content="omniview-qa-epub2-ncx-1"/></head>
  <docTitle><text>EPUB2 NCX Legacy Sample</text></docTitle>
  <navMap>
    <navPoint id="np1" playOrder="1">
      <navLabel><text>Legacy Chapter One</text></navLabel>
      <content src="text/c1.xhtml"/>
    </navPoint>
  </navMap>
</ncx>
""".encode("utf-8")
    c1 = """<?xml version="1.0" encoding="Shift_JIS"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head>
  <meta http-equiv="Content-Type" content="application/xhtml+xml; charset=Shift_JIS"/>
  <title>Legacy Chapter One</title>
</head>
<body>
  <h1>Legacy Chapter One</h1>
  <p>日本語シフトJIS章テスト</p>
</body>
</html>
""".encode("shift_jis")
    _write_deterministic_epub(
        path,
        [
            ("META-INF/container.xml", CONTAINER_XML),
            ("OEBPS/content.opf", opf),
            ("OEBPS/toc.ncx", ncx),
            ("OEBPS/text/c1.xhtml", c1),
        ],
    )


def generate_epub_suite(out_dir: Path, profile: str, seed: int) -> list[dict]:
    _ = (profile, seed)
    epub_dir = out_dir / "epubs"
    epub_dir.mkdir(parents=True, exist_ok=True)
    records: list[dict] = []

    builders = [
        ("standard_multichapter.epub", _build_standard_multichapter),
        ("malicious_xss.epub", _build_malicious_xss),
        ("vertical_ruby_cjk.epub", _build_vertical_ruby_cjk),
        ("oreilly_style_rich.epub", _build_oreilly_style_rich),
        ("media_av_sample.epub", _build_media_av_sample),
        ("rtl_arabic_horizontal.epub", _build_rtl_arabic_horizontal),
        ("ebpaj_vertical_ja.epub", lambda p: _build_ebpaj_ja(p, vertical=True)),
        ("ebpaj_horizontal_ja.epub", lambda p: _build_ebpaj_ja(p, vertical=False)),
        ("hostile_css.epub", _build_hostile_css),
        ("publisher_cascade.epub", _build_publisher_cascade),
        ("image_spine_comic.epub", _build_image_spine_comic),
        ("vertical_lr_cjk.epub", _build_vertical_lr_cjk),
        ("epub2_ncx_legacy.epub", _build_epub2_ncx_legacy),
    ]
    for name, fn in builders:
        target = epub_dir / name
        fn(target)
        records.append(
            {
                "file": f"epubs/{name}",
                "format": "epub",
                "bytes": target.stat().st_size,
                "sha256": _sha256_file(target),
            }
        )

    corrupted = epub_dir / "corrupted.epub"
    corrupted.write_bytes(b"PK\x03\x04corrupted-epub-truncated-payload")
    records.append(
        {
            "file": "epubs/corrupted.epub",
            "format": "epub",
            "bytes": corrupted.stat().st_size,
            "sha256": _sha256_file(corrupted),
        }
    )

    return records
