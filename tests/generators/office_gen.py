"""Deterministic pure-stdlib QA Office (XLSX, DOCX, PPTX, legacy & corrupted) generator for OmniView Slice 5."""

from __future__ import annotations

import hashlib
import struct
import zipfile
import zlib
from pathlib import Path
from xml.sax.saxutils import escape

FIXED_ZIP_DT = (2026, 1, 1, 0, 0, 0)


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while chunk := f.read(1024 * 1024):
            h.update(chunk)
    return h.hexdigest()


def _make_png_16x16(r: int, g: int, b: int) -> bytes:
    """Builds a minimal valid 16x16 RGB PNG using pure stdlib."""
    width, height = 16, 16
    row = b"\x00" + bytes([r, g, b]) * width
    raw = row * height

    def chunk(tag: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    idat = zlib.compress(raw, level=6)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", idat) + chunk(b"IEND", b"")


def _write_deterministic_zip(target: Path, entries: list[tuple[str, bytes]]) -> None:
    with zipfile.ZipFile(target, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for arcname, payload in entries:
            zi = zipfile.ZipInfo(filename=arcname, date_time=FIXED_ZIP_DT)
            zi.compress_type = zipfile.ZIP_DEFLATED
            zi.external_attr = 0o644 << 16
            zf.writestr(zi, payload)


def _col_letter(col_idx_zero_based: int) -> str:
    return chr(ord("A") + col_idx_zero_based)


def _sheet_xml_from_rows(rows: list[list[str | int | float]]) -> bytes:
    parts = [
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>',
    ]
    for r_idx, row in enumerate(rows, start=1):
        parts.append(f'<row r="{r_idx}">')
        for c_idx, val in enumerate(row):
            ref = f"{_col_letter(c_idx)}{r_idx}"
            if isinstance(val, (int, float)):
                parts.append(f'<c r="{ref}"><v>{val}</v></c>')
            else:
                parts.append(f'<c r="{ref}" t="inlineStr"><is><t>{escape(str(val))}</t></is></c>')
        parts.append("</row>")
    parts.append("</sheetData></worksheet>")
    return "".join(parts).encode("utf-8")


def _build_xlsx(target: Path, sheets: list[tuple[str, bytes]]) -> None:
    content_types = [
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
        '<Default Extension="xml" ContentType="application/xml"/>',
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
    ]
    workbook_sheets = []
    wb_rels = []
    entries: list[tuple[str, bytes]] = [
        (
            "_rels/.rels",
            (
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
                "</Relationships>"
            ).encode("utf-8"),
        )
    ]

    for idx, (name, xml_bytes) in enumerate(sheets, start=1):
        part = f"/xl/worksheets/sheet{idx}.xml"
        content_types.append(
            f'<Override PartName="{part}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
        )
        workbook_sheets.append(f'<sheet name="{escape(name)}" sheetId="{idx}" r:id="rId{idx}"/>')
        wb_rels.append(
            f'<Relationship Id="rId{idx}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet{idx}.xml"/>'
        )
        entries.append((f"xl/worksheets/sheet{idx}.xml", xml_bytes))

    content_types.append("</Types>")
    entries.append(("[Content_Types].xml", "".join(content_types).encode("utf-8")))
    entries.append(
        (
            "xl/workbook.xml",
            (
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
                'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
                f'<sheets>{"".join(workbook_sheets)}</sheets>'
                "</workbook>"
            ).encode("utf-8"),
        )
    )
    entries.append(
        (
            "xl/_rels/workbook.xml.rels",
            (
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                f'{"".join(wb_rels)}'
                "</Relationships>"
            ).encode("utf-8"),
        )
    )
    _write_deterministic_zip(target, entries)


def _build_large_100k_xlsx(target: Path) -> None:
    row_count = 100_000
    lines = [
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n',
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>\n',
        '<row r="1"><c r="A1" t="inlineStr"><is><t>RowID</t></is></c><c r="B1" t="inlineStr"><is><t>Code</t></is></c><c r="C1" t="inlineStr"><is><t>Amount</t></is></c><c r="D1" t="inlineStr"><is><t>Score</t></is></c><c r="E1" t="inlineStr"><is><t>Region</t></is></c><c r="F1" t="inlineStr"><is><t>Status</t></is></c></row>\n',
    ]
    regions = ("APAC", "EMEA", "AMER", "CN")
    statuses = ("OK", "WARN", "HOLD")
    for r in range(2, row_count + 1):
        reg = regions[r % 4]
        st = statuses[r % 3]
        lines.append(
            f'<row r="{r}"><c r="A{r}"><v>{r - 1}</v></c>'
            f'<c r="B{r}" t="inlineStr"><is><t>ITEM-{r:06d}</t></is></c>'
            f'<c r="C{r}"><v>{(r * 17) % 10000}</v></c>'
            f'<c r="D{r}"><v>{((r * 7) % 1000) / 10.0:.1f}</v></c>'
            f'<c r="E{r}" t="inlineStr"><is><t>{reg}</t></is></c>'
            f'<c r="F{r}" t="inlineStr"><is><t>{st}</t></is></c></row>\n'
        )
    lines.append("</sheetData></worksheet>")
    sheet_bytes = "".join(lines).encode("utf-8")
    _build_xlsx(target, [("Bench100K", sheet_bytes)])


def _build_formula_window_xlsx(target: Path, distribution: str) -> None:
    parts = ['<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>']
    for row in range(1, 100_001):
        formula = f"<f>A{row}+1</f>" if distribution == "dense" or (distribution == "last" and row == 100_000) else ""
        parts.append(f'<row r="{row}"><c r="A{row}"><v>{row}</v></c><c r="B{row}">{formula}<v>{row+1}</v></c></row>')
    parts.append('</sheetData></worksheet>')
    _build_xlsx(target, [("Sheet1", "".join(parts).encode())])


def _build_sample_docx(target: Path) -> None:
    png_bytes = _make_png_16x16(36, 128, 224)
    doc_xml = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
            xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
            xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
            xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>OmniView Office Preview Overview</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:jc w:val="left"/></w:pPr>
      <w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">Bold </w:t></w:r>
      <w:r><w:rPr><w:i/></w:rPr><w:t xml:space="preserve">Italic </w:t></w:r>
      <w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">Underline </w:t></w:r>
      <w:r><w:t>and sanitized text &lt;script&gt;alert(1)&lt;/script&gt;</w:t></w:r>
      <w:hyperlink r:id="rIdBadLink"><w:r><w:t>UnsafeLink</w:t></w:r></w:hyperlink>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading2"/></w:pPr>
      <w:r><w:t>Bullet Points &amp; Embedded Media</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>
      <w:r><w:t>First list item with CJK: 中文排版支持</w:t></w:r>
    </w:p>
    <w:p>
      <w:r>
        <w:drawing>
          <wp:inline>
            <a:graphic><a:graphicData><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
              <pic:blipFill><a:blip r:embed="rIdImg1"/></pic:blipFill>
            </pic:pic></a:graphicData></a:graphic>
          </wp:inline>
        </w:drawing>
      </w:r>
    </w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Metric</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Target</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Cold Start</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>&lt; 300 ms</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
  </w:body>
</w:document>
""".encode("utf-8")

    entries = [
        (
            "[Content_Types].xml",
            (
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
                '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
                '<Default Extension="xml" ContentType="application/xml"/>'
                '<Default Extension="png" ContentType="image/png"/>'
                '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
                "</Types>"
            ).encode("utf-8"),
        ),
        (
            "_rels/.rels",
            (
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
                "</Relationships>"
            ).encode("utf-8"),
        ),
        ("word/document.xml", doc_xml),
        (
            "word/_rels/document.xml.rels",
            (
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                '<Relationship Id="rIdImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/sample.png"/>'
                '<Relationship Id="rIdBadLink" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="javascript:alert(1)" TargetMode="External"/>'
                "</Relationships>"
            ).encode("utf-8"),
        ),
        ("word/media/sample.png", png_bytes),
    ]
    _write_deterministic_zip(target, entries)


def _build_sample_pptx(target: Path) -> None:
    png_bytes = _make_png_16x16(220, 88, 64)
    slide1 = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
       xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
       xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:cSld>
    <p:spTree>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
        <p:txBody>
          <a:p><a:r><a:t>OmniView Architecture Deck</a:t></a:r></a:p>
        </p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="3" name="Body"/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>
        <p:txBody>
          <a:p><a:r><a:t>Zero-copy asset streaming protocol</a:t></a:r></a:p>
          <a:p><a:r><a:t>Canvas virtualized spreadsheets</a:t></a:r></a:p>
        </p:txBody>
      </p:sp>
      <p:pic>
        <p:blipFill><a:blip r:embed="rIdSlideImg1"/></p:blipFill>
      </p:pic>
    </p:spTree>
  </p:cSld>
</p:sld>
""".encode("utf-8")

    slide2 = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
       xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Title2"/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
        <p:txBody>
          <a:p><a:r><a:t>Slide 2 - Bilingual CJK &amp; EN Summary</a:t></a:r></a:p>
        </p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="3" name="Notes"/><p:nvPr/></p:nvSpPr>
        <p:txBody>
          <a:p><a:r><a:t>支持左右方向键切换幻灯片</a:t></a:r></a:p>
        </p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:sld>
""".encode("utf-8")

    entries = [
        (
            "[Content_Types].xml",
            (
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
                '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
                '<Default Extension="xml" ContentType="application/xml"/>'
                '<Default Extension="png" ContentType="image/png"/>'
                '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>'
                '<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>'
                '<Override PartName="/ppt/slides/slide2.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>'
                "</Types>"
            ).encode("utf-8"),
        ),
        (
            "_rels/.rels",
            (
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>'
                "</Relationships>"
            ).encode("utf-8"),
        ),
        (
            "ppt/presentation.xml",
            (
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" '
                'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
                '<p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst>'
                '<p:sldSz cx="12192000" cy="6858000"/>'
                "</p:presentation>"
            ).encode("utf-8"),
        ),
        (
            "ppt/_rels/presentation.xml.rels",
            (
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>'
                '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>'
                "</Relationships>"
            ).encode("utf-8"),
        ),
        ("ppt/slides/slide1.xml", slide1),
        (
            "ppt/slides/_rels/slide1.xml.rels",
            (
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                '<Relationship Id="rIdSlideImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/banner.png"/>'
                "</Relationships>"
            ).encode("utf-8"),
        ),
        ("ppt/slides/slide2.xml", slide2),
        ("ppt/media/banner.png", png_bytes),
    ]
    _write_deterministic_zip(target, entries)


def _build_rich_xlsx(target: Path) -> None:
    theme_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="RichTheme">'
        '<a:themeElements><a:clrScheme name="RichColors">'
        '<a:dk1><a:srgbClr val="111827"/></a:dk1>'
        '<a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>'
        '<a:dk2><a:srgbClr val="1E3A8A"/></a:dk2>'
        '<a:lt2><a:srgbClr val="F3F4F6"/></a:lt2>'
        '<a:accent1><a:srgbClr val="2563EB"/></a:accent1>'
        '<a:accent2><a:srgbClr val="16A34A"/></a:accent2>'
        '<a:accent3><a:srgbClr val="D97706"/></a:accent3>'
        '<a:accent4><a:srgbClr val="DC2626"/></a:accent4>'
        '<a:accent5><a:srgbClr val="7C3AED"/></a:accent5>'
        '<a:accent6><a:srgbClr val="0891B2"/></a:accent6>'
        '</a:clrScheme></a:themeElements></a:theme>'
    ).encode("utf-8")

    styles_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        '<numFmts count="1"><numFmt numFmtId="164" formatCode="$#,##0.00"/></numFmts>'
        '<fonts count="2">'
        '<font><sz val="11"/><color rgb="FF111827"/></font>'
        '<font><b/><sz val="12"/><color rgb="FFFFFFFF"/></font>'
        '</fonts>'
        '<fills count="3">'
        '<fill><patternFill patternType="none"/></fill>'
        '<fill><patternFill patternType="gray125"/></fill>'
        '<fill><patternFill patternType="solid"><fgColor theme="4"/></patternFill></fill>'
        '</fills>'
        '<borders count="2"><border/><border><left style="thin"/><right style="thin"/><top style="thin"/><bottom style="thin"/></border></borders>'
        '<cellXfs count="4">'
        '<xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>'
        '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" applyFont="1" applyFill="1" applyBorder="1"><alignment horizontal="center" vertical="center"/></xf>'
        '<xf numFmtId="164" fontId="0" fillId="0" borderId="1" applyNumberFormat="1" applyBorder="1"><alignment horizontal="right"/></xf>'
        '<xf numFmtId="10" fontId="0" fillId="0" borderId="1" applyNumberFormat="1" applyBorder="1"><alignment horizontal="right"/></xf>'
        '</cellXfs>'
        '</styleSheet>'
    ).encode("utf-8")

    sales_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        '<sheetViews><sheetView workbookViewId="0"><pane xSplit="1" ySplit="2" topLeftCell="B3" activePane="bottomRight" state="frozen"/></sheetView></sheetViews>'
        '<cols><col min="1" max="1" width="22" customWidth="1"/><col min="2" max="4" width="16" customWidth="1"/></cols>'
        '<sheetData>'
        '<row r="1" ht="28" customHeight="1">'
        '<c r="A1" s="1" t="inlineStr"><is><t>OmniView Quarterly Revenue Report</t></is></c>'
        '<c r="B1" s="1"/><c r="C1" s="1"/><c r="D1" s="1"/>'
        '</row>'
        '<row r="2" ht="22" customHeight="1">'
        '<c r="A2" s="1" t="inlineStr"><is><t>Region</t></is></c>'
        '<c r="B2" s="1" t="inlineStr"><is><t>Quarter</t></is></c>'
        '<c r="C2" s="1" t="inlineStr"><is><t>Revenue</t></is></c>'
        '<c r="D2" s="1" t="inlineStr"><is><t>Margin</t></is></c>'
        '</row>'
        '<row r="3">'
        '<c r="A3" t="inlineStr"><is><t>APAC</t></is></c>'
        '<c r="B3" t="inlineStr"><is><t>Q1</t></is></c>'
        '<c r="C3" s="2"><v>1250.5</v></c>'
        '<c r="D3" s="3"><v>0.385</v></c>'
        '</row>'
        '<row r="4">'
        '<c r="A4" t="inlineStr"><is><t>EMEA</t></is></c>'
        '<c r="B4" t="inlineStr"><is><t>Q1</t></is></c>'
        '<c r="C4" s="2"><v>949.5</v></c>'
        '<c r="D4" s="3"><v>0.412</v></c>'
        '</row>'
        '<row r="5">'
        '<c r="A5" t="inlineStr"><is><t>Total</t></is></c>'
        '<c r="B5" t="inlineStr"><is><t>All</t></is></c>'
        '<c r="C5" s="2"><f>SUM(C3:C4)</f><v>2200</v></c>'
        '<c r="D5" s="3"><f>AVERAGE(D3:D4)</f><v>0.3985</v></c>'
        '</row>'
        '</sheetData>'
        '<mergeCells count="1"><mergeCell ref="A1:D1"/></mergeCells>'
        '</worksheet>'
    ).encode("utf-8")

    hidden_xml = _sheet_xml_from_rows([["InternalKey", "InternalValue"], ["build_mode", "readonly"]])

    entries: list[tuple[str, bytes]] = [
        (
            "[Content_Types].xml",
            (
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
                '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
                '<Default Extension="xml" ContentType="application/xml"/>'
                '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
                '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
                '<Override PartName="/xl/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>'
                '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
                '<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
                '</Types>'
            ).encode("utf-8"),
        ),
        (
            "_rels/.rels",
            (
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
                '</Relationships>'
            ).encode("utf-8"),
        ),
        (
            "xl/workbook.xml",
            (
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
                'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
                '<sheets>'
                '<sheet name="Sales" sheetId="1" r:id="rId1"/>'
                '<sheet name="InternalMeta" sheetId="2" state="hidden" r:id="rId2"/>'
                '</sheets>'
                '</workbook>'
            ).encode("utf-8"),
        ),
        (
            "xl/_rels/workbook.xml.rels",
            (
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>'
                '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>'
                '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
                '<Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/>'
                '</Relationships>'
            ).encode("utf-8"),
        ),
        ("xl/theme/theme1.xml", theme_xml),
        ("xl/styles.xml", styles_xml),
        ("xl/worksheets/sheet1.xml", sales_xml),
        ("xl/worksheets/sheet2.xml", hidden_xml),
    ]
    _write_deterministic_zip(target, entries)


def _build_rich_docx(target: Path) -> None:
    png_bytes = _make_png_16x16(37, 99, 235)
    styles_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        '<w:style w:type="paragraph" w:default="1" w:styleId="Normal">'
        '<w:name w:val="Normal"/>'
        '<w:pPr><w:spacing w:after="160" w:line="276" w:lineRule="auto"/></w:pPr>'
        '<w:rPr><w:sz w:val="22"/><w:color w:val="1F2937"/></w:rPr>'
        '</w:style>'
        '<w:style w:type="paragraph" w:styleId="Heading1">'
        '<w:name w:val="heading 1"/><w:basedOn w:val="Normal"/>'
        '<w:pPr><w:outlineLvl w:val="0"/></w:pPr>'
        '<w:rPr><w:b/><w:sz w:val="36"/><w:color w:val="accent1"/></w:rPr>'
        '</w:style>'
        '<w:style w:type="paragraph" w:styleId="Heading2">'
        '<w:name w:val="heading 2"/><w:basedOn w:val="Heading1"/>'
        '<w:pPr><w:outlineLvl w:val="1"/></w:pPr>'
        '<w:rPr><w:sz w:val="28"/></w:rPr>'
        '</w:style>'
        '</w:styles>'
    ).encode("utf-8")

    numbering_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        '<w:abstractNum w:abstractNumId="1">'
        '<w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl>'
        '<w:lvl w:ilvl="1"><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/></w:lvl>'
        '</w:abstractNum>'
        '<w:num w:numId="10"><w:abstractNumId w:val="1"/></w:num>'
        '</w:numbering>'
    ).encode("utf-8")

    header_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        '<w:p><w:r><w:t>OmniView Architecture Memo — Confidential</w:t></w:r></w:p>'
        '</w:hdr>'
    ).encode("utf-8")

    footer_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        '<w:p><w:pPr><w:jc w:val="right"/></w:pPr><w:r><w:t>Phase 1 Read-Only Baseline</w:t></w:r></w:p>'
        '</w:ftr>'
    ).encode("utf-8")

    footnotes_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        '<w:footnote w:id="1"><w:p><w:r><w:t>Footnote 1: Deterministic pure-stdlib rich DOCX fixture.</w:t></w:r></w:p></w:footnote>'
        '</w:footnotes>'
    ).encode("utf-8")

    doc_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" '
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
        'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
        'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">'
        '<w:body>'
        '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>1. Executive Summary</w:t></w:r></w:p>'
        '<w:p><w:r><w:t>This rich document verifies style inheritance, numbering, merged tables, tracked changes, headers, footers, and footnotes.</w:t></w:r>'
        '<w:r><w:footnoteReference w:id="1"/></w:r></w:p>'
        '<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>1.1 Key Deliverables</w:t></w:r></w:p>'
        '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="10"/></w:numPr></w:pPr><w:r><w:t>Top numbered milestone</w:t></w:r></w:p>'
        '<w:p><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="10"/></w:numPr></w:pPr><w:r><w:t>Nested bullet detail</w:t></w:r></w:p>'
        '<w:sdt><w:sdtContent><w:p><w:r><w:t>Content inside structured document tag (SDT).</w:t></w:r>'
        '<w:ins><w:r><w:t> Inserted revision.</w:t></w:r></w:ins>'
        '<w:del><w:r><w:delText>Deleted old wording</w:delText></w:r></w:del></w:p></w:sdtContent></w:sdt>'
        '<w:tbl><w:tblGrid><w:gridCol w:w="2880"/><w:gridCol w:w="2880"/><w:gridCol w:w="2880"/></w:tblGrid>'
        '<w:tr><w:trPr><w:tblHeader/></w:trPr>'
        '<w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Component Group</w:t></w:r></w:p></w:tc>'
        '<w:tc><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Target</w:t></w:r></w:p></w:tc></w:tr>'
        '<w:tr>'
        '<w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>Core Engine</w:t></w:r></w:p></w:tc>'
        '<w:tc><w:p><w:r><w:t>DOCX</w:t></w:r></w:p></w:tc>'
        '<w:tc><w:p><w:r><w:t>&lt; 200ms</w:t></w:r></w:p></w:tc></w:tr>'
        '<w:tr>'
        '<w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p><w:r><w:t/></w:r></w:p></w:tc>'
        '<w:tc><w:p><w:r><w:t>PPTX</w:t></w:r></w:p></w:tc>'
        '<w:tc><w:p><w:r><w:t>60fps</w:t></w:r></w:p></w:tc></w:tr>'
        '</w:tbl>'
        '<w:p><w:r><w:drawing><wp:inline><wp:extent cx="1828800" cy="457200"/><a:blip r:embed="rIdRichImg1"/></wp:inline></w:drawing></w:r></w:p>'
        '<w:p><w:r><w:br w:type="page"/></w:r></w:p>'
        '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>2. Appendix</w:t></w:r></w:p>'
        '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>'
        '<w:headerReference w:type="default" r:id="rIdHdr1"/>'
        '<w:footerReference w:type="default" r:id="rIdFtr1"/>'
        '</w:sectPr></w:body></w:document>'
    ).encode("utf-8")

    theme_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="DocxTheme">'
        '<a:themeElements><a:clrScheme name="DocxClr"><a:accent1><a:srgbClr val="1D4ED8"/></a:accent1></a:clrScheme></a:themeElements>'
        '</a:theme>'
    ).encode("utf-8")

    entries = [
        (
            "[Content_Types].xml",
            (
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
                '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
                '<Default Extension="xml" ContentType="application/xml"/>'
                '<Default Extension="png" ContentType="image/png"/>'
                '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
                '</Types>'
            ).encode("utf-8"),
        ),
        (
            "_rels/.rels",
            (
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
                '</Relationships>'
            ).encode("utf-8"),
        ),
        (
            "word/_rels/document.xml.rels",
            (
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                '<Relationship Id="rIdRichImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/logo.png"/>'
                '<Relationship Id="rIdHdr1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>'
                '<Relationship Id="rIdFtr1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>'
                '</Relationships>'
            ).encode("utf-8"),
        ),
        ("word/document.xml", doc_xml),
        ("word/styles.xml", styles_xml),
        ("word/numbering.xml", numbering_xml),
        ("word/header1.xml", header_xml),
        ("word/footer1.xml", footer_xml),
        ("word/footnotes.xml", footnotes_xml),
        ("word/theme/theme1.xml", theme_xml),
        ("word/media/logo.png", png_bytes),
    ]
    _write_deterministic_zip(target, entries)


def _build_rich_pptx(target: Path) -> None:
    png_bytes = _make_png_16x16(16, 185, 129)
    theme_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="DeckTheme">'
        '<a:themeElements><a:clrScheme name="DeckClr">'
        '<a:dk1><a:srgbClr val="0F172A"/></a:dk1>'
        '<a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>'
        '<a:accent1><a:srgbClr val="2563EB"/></a:accent1>'
        '<a:accent2><a:srgbClr val="10B981"/></a:accent2>'
        '</a:clrScheme></a:themeElements></a:theme>'
    ).encode("utf-8")

    master_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<p:sldMaster xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">'
        '<p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="F8FAFC"/></a:solidFill></p:bgPr></p:bg>'
        '<p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="MasterTitle"/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>'
        '<p:spPr><a:xfrm><a:off x="609600" y="342900"/><a:ext cx="10972800" cy="914400"/></a:xfrm></p:spPr>'
        '</p:sp></p:spTree></p:cSld></p:sldMaster>'
    ).encode("utf-8")

    layout_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<p:sldLayout xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">'
        '<p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="3" name="LayoutBody"/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr>'
        '<p:spPr><a:xfrm><a:off x="609600" y="1485900"/><a:ext cx="5486400" cy="2400300"/></a:xfrm></p:spPr>'
        '</p:sp></p:spTree></p:cSld></p:sldLayout>'
    ).encode("utf-8")

    slide1_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" '
        'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
        '<p:cSld><p:spTree>'
        '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title1"/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>'
        '<p:txBody><a:p><a:r><a:rPr sz="3200" b="1"><a:solidFill><a:schemeClr val="accent1"/></a:solidFill></a:rPr><a:t>OmniView Architecture Review</a:t></a:r></a:p></p:txBody></p:sp>'
        '<p:sp><p:nvSpPr><p:cNvPr id="3" name="CardBox"/><p:nvPr/></p:nvSpPr>'
        '<p:spPr><a:xfrm><a:off x="609600" y="1485900"/><a:ext cx="5029200" cy="1828800"/></a:xfrm>'
        '<a:prstGeom prst="roundRect"/><a:solidFill><a:srgbClr val="EFF6FF"/></a:solidFill><a:ln w="19050"><a:solidFill><a:schemeClr val="accent1"/></a:solidFill></a:ln></p:spPr>'
        '<p:txBody><a:p><a:r><a:t>Zero-dependency EMU canvas positioning</a:t></a:r></a:p></p:txBody></p:sp>'
        '<p:grpSp><p:grpSpPr><a:xfrm><a:off x="6096000" y="1485900"/><a:ext cx="5181600" cy="1828800"/><a:chOff x="0" y="0"/><a:chExt cx="5181600" cy="1828800"/></a:xfrm></p:grpSpPr>'
        '<p:sp><p:nvSpPr><p:cNvPr id="4" name="Badge"/><p:nvPr/></p:nvSpPr>'
        '<p:spPr><a:xfrm><a:off x="200000" y="200000"/><a:ext cx="4000000" cy="900000"/></a:xfrm>'
        '<a:prstGeom prst="rightArrow"/><a:solidFill><a:schemeClr val="accent2"/></a:solidFill></p:spPr>'
        '<p:txBody><a:p><a:r><a:rPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:rPr><a:t>Fast Path</a:t></a:r></a:p></p:txBody></p:sp>'
        '</p:grpSp>'
        '<p:pic><p:spPr><a:xfrm><a:off x="609600" y="3657600"/><a:ext cx="1828800" cy="1219200"/></a:xfrm></p:spPr>'
        '<p:blipFill><a:blip r:embed="rIdSlideImg1"/></p:blipFill></p:pic>'
        '<p:graphicFrame><p:xfrm><a:off x="3048000" y="3657600"/><a:ext cx="8229600" cy="1828800"/></p:xfrm>'
        '<a:graphic><a:graphicData><a:tbl>'
        '<a:tr><a:tc><a:txBody><a:p><a:r><a:t>Engine</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>Latency</a:t></a:r></a:p></a:txBody></a:tc></a:tr>'
        '<a:tr><a:tc><a:txBody><a:p><a:r><a:t>DOCX</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>12ms</a:t></a:r></a:p></a:txBody></a:tc></a:tr>'
        '</a:tbl></a:graphicData></a:graphic></p:graphicFrame>'
        '</p:spTree></p:cSld></p:sld>'
    ).encode("utf-8")

    notes1_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">'
        '<p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="NotesBody"/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>'
        '<p:txBody><a:p><a:r><a:t>Speaker memo: highlight 15MB installer budget and pure-Rust parsing.</a:t></a:r></a:p></p:txBody>'
        '</p:sp></p:spTree></p:cSld></p:notes>'
    ).encode("utf-8")

    slide2_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">'
        '<p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="EEF2FF"/></a:solidFill></p:bgPr></p:bg>'
        '<p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title2"/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>'
        '<p:spPr><a:xfrm><a:off x="609600" y="609600"/><a:ext cx="10972800" cy="914400"/></a:xfrm></p:spPr>'
        '<p:txBody><a:p><a:r><a:t>Slide 2 - Presentation Search Target</a:t></a:r></a:p></p:txBody></p:sp>'
        '</p:spTree></p:cSld></p:sld>'
    ).encode("utf-8")

    entries = [
        (
            "[Content_Types].xml",
            (
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
                '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
                '<Default Extension="xml" ContentType="application/xml"/>'
                '<Default Extension="png" ContentType="image/png"/>'
                '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>'
                '</Types>'
            ).encode("utf-8"),
        ),
        (
            "_rels/.rels",
            (
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>'
                '</Relationships>'
            ).encode("utf-8"),
        ),
        (
            "ppt/presentation.xml",
            (
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" '
                'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
                '<p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst>'
                '<p:sldSz cx="12192000" cy="6858000"/>'
                '</p:presentation>'
            ).encode("utf-8"),
        ),
        (
            "ppt/_rels/presentation.xml.rels",
            (
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>'
                '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>'
                '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/>'
                '</Relationships>'
            ).encode("utf-8"),
        ),
        (
            "ppt/slides/_rels/slide1.xml.rels",
            (
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                '<Relationship Id="rIdLayout1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>'
                '<Relationship Id="rIdNotes1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/>'
                '<Relationship Id="rIdSlideImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/chart.png"/>'
                '</Relationships>'
            ).encode("utf-8"),
        ),
        (
            "ppt/slideLayouts/_rels/slideLayout1.xml.rels",
            (
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                '<Relationship Id="rIdMaster1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>'
                '</Relationships>'
            ).encode("utf-8"),
        ),
        ("ppt/theme/theme1.xml", theme_xml),
        ("ppt/slideMasters/slideMaster1.xml", master_xml),
        ("ppt/slideLayouts/slideLayout1.xml", layout_xml),
        ("ppt/slides/slide1.xml", slide1_xml),
        ("ppt/slides/slide2.xml", slide2_xml),
        ("ppt/notesSlides/notesSlide1.xml", notes1_xml),
        ("ppt/media/chart.png", png_bytes),
    ]
    _write_deterministic_zip(target, entries)


def generate_office_suite(out_dir: Path, profile: str, seed: int) -> list[dict]:
    _ = seed
    office_dir = out_dir / "offices"
    office_dir.mkdir(parents=True, exist_ok=True)
    records: list[dict] = []

    def record(name: str) -> None:
        p = office_dir / name
        records.append(
            {
                "file": f"offices/{name}",
                "format": p.suffix.lstrip("."),
                "bytes": p.stat().st_size,
                "sha256": _sha256_file(p),
            }
        )

    _build_xlsx(
        office_dir / "workbook_sample.xlsx",
        [
            (
                "Summary",
                _sheet_xml_from_rows(
                    [
                        ["Category", "Title", "Count", "Ratio"],
                        ["Finance", "财务概览", 1280, 0.96],
                        ["Engineering", "LatencyTargetMs", 200, 1.0],
                    ]
                ),
            ),
            (
                "Metrics",
                _sheet_xml_from_rows(
                    [
                        ["Metric", "Value"],
                        ["ColdStartMs", 180],
                        ["RSS_MB", 52.5],
                    ]
                ),
            ),
        ],
    )
    record("workbook_sample.xlsx")

    _build_sample_docx(office_dir / "document_sample.docx")
    record("document_sample.docx")

    _build_sample_pptx(office_dir / "slides_sample.pptx")
    record("slides_sample.pptx")

    _build_rich_xlsx(office_dir / "workbook_rich.xlsx")
    record("workbook_rich.xlsx")

    _build_rich_docx(office_dir / "document_rich.docx")
    record("document_rich.docx")

    _build_rich_pptx(office_dir / "slides_rich.pptx")
    record("slides_rich.pptx")

    (office_dir / "corrupted.xlsx").write_bytes(b"PK\x03\x04CORRUPT-XLSX-TRUNCATED")
    record("corrupted.xlsx")

    # Valid workbook container and first viewport, but an invalid numeric cell farther down.
    bad_sheet = _sheet_xml_from_rows([[i] for i in range(64)]).replace(
        b"</sheetData>", b'<row r="65"><c r="A65" t="n"><v>invalid</v></c></row></sheetData>'
    )
    _build_xlsx(office_dir / "corrupted_first_sheet.xlsx", [("Sheet1", bad_sheet)])
    record("corrupted_first_sheet.xlsx")

    (office_dir / "corrupted.docx").write_bytes(b"NOT-A-VALID-DOCX-ARCHIVE")
    record("corrupted.docx")

    (office_dir / "legacy_sample.doc").write_bytes(
        b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1" + b"\x00" * 504
    )
    record("legacy_sample.doc")

    if profile == "bench":
        _build_large_100k_xlsx(office_dir / "large_100k.xlsx")
        record("large_100k.xlsx")
        for distribution in ("plain", "last", "dense"):
            name = f"formula_100k_{distribution}.xlsx"
            _build_formula_window_xlsx(office_dir / name, distribution)
            record(name)

    return records
