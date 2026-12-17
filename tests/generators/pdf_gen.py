"""Deterministic pure-stdlib QA PDF dataset generator for OmniView Slice 4 & PDF-P0."""

from __future__ import annotations

import hashlib
import struct
import zlib
from pathlib import Path

# Standard PDF RC4-40 padding string (ISO 32000-1 Algorithm 2)
_PDF_PADDING = bytes(
    [
        0x28, 0xBF, 0x4E, 0x5E, 0x4E, 0x75, 0x8A, 0x41,
        0x64, 0x00, 0x4E, 0x56, 0xFF, 0xFA, 0x01, 0x08,
        0x2E, 0x2E, 0x00, 0xB6, 0xD0, 0x68, 0x3E, 0x80,
        0x2F, 0x0C, 0xA9, 0xFE, 0x64, 0x53, 0x69, 0x7A,
    ]
)


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while chunk := f.read(1024 * 1024):
            h.update(chunk)
    return h.hexdigest()


def _escape_pdf_text(text: str) -> str:
    return text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")


def _rc4(key: bytes, data: bytes) -> bytes:
    s = list(range(256))
    j = 0
    klen = len(key)
    for i in range(256):
        j = (j + s[i] + key[i % klen]) & 0xFF
        s[i], s[j] = s[j], s[i]
    i = j = 0
    out = bytearray(len(data))
    for idx, b in enumerate(data):
        i = (i + 1) & 0xFF
        j = (j + s[i]) & 0xFF
        s[i], s[j] = s[j], s[i]
        out[idx] = b ^ s[(s[i] + s[j]) & 0xFF]
    return bytes(out)


def _pad_password(pw: str) -> bytes:
    raw = pw.encode("latin-1", errors="ignore")[:32]
    return raw + _PDF_PADDING[: 32 - len(raw)]


def _build_synthetic_pdf(
    page_count: int,
    title: str,
    bookmark_step: int,
    use_goto_action: bool = False,
    add_annotation: bool = False,
) -> bytes:
    """Constructs a compact, valid PDF 1.4 document with Outlines and searchable Helvetica text."""
    objects: list[bytes] = []

    bookmark_pages = list(range(0, page_count, bookmark_step))
    annot_obj_num = 5 + page_count * 2 if add_annotation else None
    first_bm_obj = 5 + page_count * 2 + (1 if add_annotation else 0)
    last_bm_obj = first_bm_obj + len(bookmark_pages) - 1

    # 1: Catalog
    objects.append(b"<< /Type /Catalog /Pages 2 0 R /Outlines 4 0 R >>")

    # 2: Pages tree
    kids = " ".join(f"{5 + i * 2} 0 R" for i in range(page_count))
    objects.append(f"<< /Type /Pages /Count {page_count} /Kids [{kids}] >>".encode("ascii"))

    # 3: Font resource
    objects.append(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")

    # 4: Outlines root
    objects.append(
        f"<< /Type /Outlines /Count {len(bookmark_pages)} /First {first_bm_obj} 0 R /Last {last_bm_obj} 0 R >>".encode(
            "ascii"
        )
    )

    # Page & Content objects
    for i in range(page_count):
        page_obj_num = 5 + i * 2
        content_obj_num = page_obj_num + 1
        _ = page_obj_num
        annot_part = f" /Annots [{annot_obj_num} 0 R]" if (add_annotation and i == 0) else ""
        objects.append(
            f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents {content_obj_num} 0 R{annot_part} >>".encode(
                "ascii"
            )
        )
        label = _escape_pdf_text(f"{title} - OmniViewPage{i + 1:03d} - OmniViewSearchToken")
        stream = (
            f"0.93 0.96 0.99 rg 48 690 516 42 re f\n"
            f"0 0 0 rg BT /F1 16 Tf 64 706 Td ({label}) Tj ET\n"
            f"BT /F1 11 Tf 64 650 Td (Deterministic QA page body for virtualized rendering and text selection.) Tj ET\n"
        ).encode("ascii")
        objects.append(
            f"<< /Length {len(stream)} >>\nstream\n".encode("ascii") + stream + b"\nendstream"
        )

    if add_annotation:
        # Highlight/Square annotation on page 1 so FPDF_ANNOT rendering can be verified
        objects.append(
            b"<< /Type /Annot /Subtype /Square /Rect [60 560 320 620] /C [1 0.8 0] /IC [1 0.95 0.6] /BS << /W 2 >> >>"
        )

    # Outline bookmark objects
    for idx, p_idx in enumerate(bookmark_pages):
        obj_num = first_bm_obj + idx
        page_ref = 5 + p_idx * 2
        prev_part = f"/Prev {obj_num - 1} 0 R " if idx > 0 else ""
        next_part = f"/Next {obj_num + 1} 0 R " if idx + 1 < len(bookmark_pages) else ""
        bm_title = _escape_pdf_text(f"Section Page {p_idx + 1}")
        if use_goto_action:
            dest_part = f"/A << /S /GoTo /D [{page_ref} 0 R /Fit] >>"
        else:
            dest_part = f"/Dest [{page_ref} 0 R /Fit]"
        objects.append(
            f"<< /Title ({bm_title}) /Parent 4 0 R {prev_part}{next_part}{dest_part} >>".encode(
                "ascii"
            )
        )

    return _assemble_pdf(objects)


def _build_encrypted_rc4_pdf(user_pw: str, owner_pw: str) -> bytes:
    """Builds a valid PDF 1.4 RC4-40 (V=1, R=2) password-protected PDF using stdlib MD5 + RC4."""
    file_id = hashlib.md5(b"omniview-deterministic-encrypted-pdf").digest()
    p_value = -4  # All standard read/copy permissions

    # Algorithm 3 (R=2): O entry
    owner_key = hashlib.md5(_pad_password(owner_pw)).digest()[:5]
    o_entry = _rc4(owner_key, _pad_password(user_pw))

    # Algorithm 2 (R=2): file encryption key
    h = hashlib.md5()
    h.update(_pad_password(user_pw))
    h.update(o_entry)
    h.update(struct.pack("<i", p_value))
    h.update(file_id)
    enc_key = h.digest()[:5]

    # Algorithm 4 (R=2): U entry
    u_entry = _rc4(enc_key, _PDF_PADDING)

    def encrypt_obj(obj_num: int, data: bytes) -> bytes:
        kh = hashlib.md5()
        kh.update(enc_key)
        kh.update(struct.pack("<I", obj_num)[:3])
        kh.update(b"\x00\x00")
        obj_key = kh.digest()[:10]
        return _rc4(obj_key, data)

    plain_stream = (
        b"0 0 0 rg BT /F1 18 Tf 72 700 Td (Unlocked OmniView Encrypted PDF Page 1) Tj ET\n"
    )
    enc_stream = encrypt_obj(5, plain_stream)

    objects: list[bytes] = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Count 1 /Kids [4 0 R] >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>",
        f"<< /Length {len(enc_stream)} >>\nstream\n".encode("ascii") + enc_stream + b"\nendstream",
        (
            f"<< /Filter /Standard /V 1 /R 2 /O <{o_entry.hex().upper()}> "
            f"/U <{u_entry.hex().upper()}> /P {p_value} >>"
        ).encode("ascii"),
    ]

    return _assemble_pdf(
        objects,
        extra_trailer=f" /Encrypt 6 0 R /ID [<{file_id.hex().upper()}> <{file_id.hex().upper()}>]",
    )


def _build_academic_links_labels_pdf() -> bytes:
    """Builds a 4-page PDF with Roman/Decimal /PageLabels, /Info metadata, internal & URI /Links."""
    # Object numbering:
    # 1: Catalog (with /PageLabels & /Outlines)
    # 2: Pages
    # 3: Font Helvetica
    # 4: Outlines root
    # 5..12: 4 pages (5,7,9,11) & contents (6,8,10,12)
    # 13: Internal Link annot on page 0 -> page 3 (obj 11)
    # 14: External URI Link annot on page 0 -> https://example.com/omniview
    # 15: Outline Parent "Part I" (page 0, child 16)
    # 16: Outline Child "Chapter 1" (page 2)
    # 17: Info dictionary
    objects: list[bytes] = [
        b"<< /Type /Catalog /Pages 2 0 R /Outlines 4 0 R /PageLabels << /Nums [0 << /S /r >> 2 << /S /D >>] >> >>",
        b"<< /Type /Pages /Count 4 /Kids [5 0 R 7 0 R 9 0 R 11 0 R] >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        b"<< /Type /Outlines /Count 2 /First 15 0 R /Last 15 0 R >>",
    ]

    page_texts = [
        "Preface i: Jump to Reference on page 2 or visit OmniView site. TokenAlpha tokenalpha.",
        "Preface ii: Introduction overview with TokenAlpha.",
        "Chapter 1 Body: Deep research content with TokenAlphaWhole and TokenAlpha.",
        "References: Target destination for internal reference link.",
    ]
    for i, text in enumerate(page_texts):
        content_obj = 6 + i * 2
        annots_part = " /Annots [13 0 R 14 0 R]" if i == 0 else ""
        objects.append(
            f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents {content_obj} 0 R{annots_part} >>".encode(
                "ascii"
            )
        )
        esc = _escape_pdf_text(text)
        stream = f"0 0 0 rg BT /F1 12 Tf 64 700 Td ({esc}) Tj ET\n".encode("ascii")
        objects.append(
            f"<< /Length {len(stream)} >>\nstream\n".encode("ascii") + stream + b"\nendstream"
        )

    # 13: Internal Link -> page 3 (obj 11)
    objects.append(
        b"<< /Type /Annot /Subtype /Link /Rect [64 690 220 715] /Border [0 0 0] /Dest [11 0 R /Fit] >>"
    )
    # 14: External URI Link
    objects.append(
        b"<< /Type /Annot /Subtype /Link /Rect [240 690 420 715] /Border [0 0 0] /A << /S /URI /URI (https://example.com/omniview) >> >>"
    )
    # 15 & 16: Nested Outline
    objects.append(
        b"<< /Title (Part I) /Parent 4 0 R /First 16 0 R /Last 16 0 R /Count 1 /Dest [5 0 R /Fit] >>"
    )
    objects.append(
        b"<< /Title (Chapter 1) /Parent 15 0 R /Dest [9 0 R /Fit] >>"
    )
    # 17: Document Info metadata
    objects.append(
        b"<< /Title (OmniView Academic Sample) /Author (OmniView QA) /Subject (PDF-P2 Verification) /Creator (OmniView Generator) >>"
    )

    return _assemble_pdf(objects, extra_trailer=" /Info 17 0 R")


def _build_engineering_zoom_pdf() -> bytes:
    """20×14 inch vector sheet. The 24 pt central grating is a fixed raster-density target."""
    commands = ["0.85 G 0.15 w"]
    for x in range(24, 1440, 48):
        commands.append(f"{x} 24 m {x} 984 l S")
    for y in range(24, 1008, 48):
        commands.append(f"24 {y} m 1416 {y} l S")
    for x, y, name in [(16, 984, "NW"), (1394, 984, "NE"), (16, 16, "SW"), (1394, 16, "SE")]:
        commands.append(f"1 0 0 rg {x} {y} 3 3 re f 0 g BT /F1 4 Tf {x+5} {y} Td ({name}) Tj ET")
    # 96 black stripes, with a black+white pair every quarter point.
    for i in range(96):
        commands.append(f"{708 + i/4:.2f} 504 0.125 6 re f")
    commands.extend(["0 0.7 0 rg 701 486 38 13 re f", "0 g BT /F1 2.5 Tf 705 491 Td (DETAIL C2) Tj ET"])
    stream = "\n".join(commands).encode("ascii")
    return _assemble_pdf([
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Count 1 /Kids [4 0 R] >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 1440 1008] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R /Annots [6 0 R] >>",
        f"<< /Length {len(stream)} >>\nstream\n".encode("ascii") + stream + b"\nendstream",
        b"<< /Type /Annot /Subtype /Link /Rect [701 486 739 499] /Border [0 0 0] /Dest [4 0 R /Fit] >>",
    ])


def _assemble_pdf(objects: list[bytes], extra_trailer: str = "") -> bytes:
    buf = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets: list[int] = [0]
    for idx, body in enumerate(objects, start=1):
        offsets.append(len(buf))
        buf.extend(f"{idx} 0 obj\n".encode("ascii"))
        buf.extend(body)
        buf.extend(b"\nendobj\n")

    xref_pos = len(buf)
    buf.extend(f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode("ascii"))
    for off in offsets[1:]:
        buf.extend(f"{off:010d} 00000 n \n".encode("ascii"))

    buf.extend(
        f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R{extra_trailer} >>\nstartxref\n{xref_pos}\n%%EOF\n".encode(
            "ascii"
        )
    )
    return bytes(buf)


def _mixed_overview_pdf() -> bytes:
    """Alternate vector text and image-only pages. Each bitmap encodes a different page number."""
    kids = ' '.join(f'{4 + 2*i} 0 R' for i in range(500))
    objects = [b'<< /Type /Catalog /Pages 2 0 R >>',
               f'<< /Type /Pages /Count 500 /Kids [{kids}] >>'.encode(),
               b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>']
    for i in range(500):
        objects.append(f'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents {5+2*i} 0 R >>'.encode())
        if i % 2:
            row = b''.join((b'\x22' if (i+1) & (1 << bit) else b'\xee') * 60 for bit in range(10))
            pixels = b'\xff' * 60000 + row * 100 + (b'\xff' * 1200 + b'\xcc' * 600) * 200
            image = zlib.compress(pixels).hex().encode()
            stream = b'q 560 0 0 740 26 26 cm BI /W 600 /H 800 /CS /G /BPC 8 /F [/AHx /Fl] ID\n' + image + b'>\nEI Q'
        else:
            stream = f'BT /F1 72 Tf 60 600 Td (Page {i+1}) Tj ET'.encode()
        objects.append(f'<< /Length {len(stream)} >>\nstream\n'.encode() + stream + b'\nendstream')
    return _assemble_pdf(objects)


def generate_pdf_suite(out_dir: Path, profile: str, seed: int) -> list[dict]:
    _ = seed
    pdf_dir = out_dir / "pdfs"
    pdf_dir.mkdir(parents=True, exist_ok=True)
    records: list[dict] = []

    def emit(name: str, data: bytes) -> None:
        target = pdf_dir / name
        target.write_bytes(data)
        records.append(
            {
                "file": f"pdfs/{name}",
                "format": "pdf",
                "bytes": target.stat().st_size,
                "sha256": _sha256_file(target),
            }
        )

    emit("standard_5p.pdf", _build_synthetic_pdf(5, "OmniView 5P Sample", bookmark_step=1))
    emit(
        "action_outline_annot.pdf",
        _build_synthetic_pdf(
            4,
            "OmniView GoTo Action Sample",
            bookmark_step=1,
            use_goto_action=True,
            add_annotation=True,
        ),
    )
    emit("encrypted_rc4.pdf", _build_encrypted_rc4_pdf("omniview123", "owner123"))
    emit("academic_links_labels.pdf", _build_academic_links_labels_pdf())
    emit("engineering_zoom.pdf", _build_engineering_zoom_pdf())
    emit("overview_mixed_500p.pdf", _mixed_overview_pdf())
    emit("corrupted_header.pdf", b"%PDF-CORRUPT-HEADER-TRUNCATED")
    emit(
        "corrupted_xref.pdf",
        b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Size 2 >>\nstartxref\n999999\n",
    )

    if profile == "bench":
        emit("large_500p.pdf", _build_synthetic_pdf(500, "OmniView 500P Bench", bookmark_step=50))

    return records
