"""Deterministic Python 3 stdlib text & structured data generators for OmniView QA."""

from __future__ import annotations

import csv
import hashlib
import json
import random
from pathlib import Path
from typing import Any


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while chunk := f.read(1024 * 1024):
            h.update(chunk)
    return h.hexdigest()


def _write_encoded(path: Path, text: str, encoding: str, add_bom: bool = False) -> dict[str, Any]:
    raw = text.encode(encoding)
    if add_bom and encoding.lower() == "utf-16-le":
        raw = b"\xff\xfe" + raw
    path.write_bytes(raw)
    return {
        "file": path.name,
        "encoding": encoding,
        "bytes": len(raw),
        "sha256": _sha256_file(path),
    }


def generate_text_suite(out_dir: Path, profile: str, seed: int) -> list[dict[str, Any]]:
    """Generates deterministic multi-encoding, single-line JSON, CSV, and optional 100MB text files."""
    out_dir.mkdir(parents=True, exist_ok=True)
    rng = random.Random(seed)
    records: list[dict[str, Any]] = []

    # 1. Multi-language UTF-8 sample
    utf8_lines = [
        f"[{i:05d}] OmniView QA UTF-8 line | 中文测试 | 日本語テスト | 한국어 테스트 | Grüße | Français\n"
        for i in range(1, 501)
    ]
    records.append(_write_encoded(out_dir / "utf8_sample.txt", "".join(utf8_lines), "utf-8"))

    # 2. GB18030 Chinese sample
    gb_lines = [
        f"第{i:04d}行：简体中文与生僻字编码探测测试（镕、喆、䶮），随机数={rng.randint(1000, 9999)}。\n"
        for i in range(1, 201)
    ]
    records.append(_write_encoded(out_dir / "gb18030_zh.txt", "".join(gb_lines), "gb18030"))

    # Deep hits with a one-byte shift and a four-byte supplementary character; use
    # the smoke file for manual QA, and the 10 MiB version for cold/repeated seeks.
    name = 'gb18030_reveal_10mib.txt' if profile == 'bench' else 'gb18030_reveal.txt'
    generate_gb_reveal(out_dir / name, large=profile == 'bench')
    path = out_dir / name
    records.append({'file': name, 'encoding': 'gb18030', 'bytes': path.stat().st_size,
                    'sha256': _sha256_file(path)})

    # 3. Shift-JIS Japanese sample
    sjis_lines = [
        f"{i:04d}行目：日本語Shift-JIS文字コード自動判別テスト・カタカナ・漢字。\n"
        for i in range(1, 201)
    ]
    records.append(_write_encoded(out_dir / "shift_jis_ja.txt", "".join(sjis_lines), "shift_jis"))

    # 4. EUC-KR Korean sample
    euckr_lines = [
        f"{i:04d}번째 줄: 한국어 EUC-KR 인코딩 자동 감지 테스트.\n"
        for i in range(1, 201)
    ]
    records.append(_write_encoded(out_dir / "euc_kr_ko.txt", "".join(euckr_lines), "euc_kr"))

    # 5. UTF-16LE with BOM
    u16_lines = [f"UTF-16LE line {i:04d}: 多言語混合テスト\n" for i in range(1, 151)]
    records.append(
        _write_encoded(out_dir / "utf16le_mixed.txt", "".join(u16_lines), "utf-16-le", add_bom=True)
    )

    # 6. CSV sample (1,000 rows)
    csv_path = out_dir / "table_1k.csv"
    with csv_path.open("w", encoding="utf-8", newline="") as f:
        writer = csv.writer(f)
        writer.writerow(["id", "locale", "score", "note"])
        locales = ["zh-CN", "en", "ja", "ko", "de", "fr"]
        for i in range(1, 1001):
            writer.writerow([i, locales[i % len(locales)], f"{rng.uniform(0, 100):.2f}", f"row-{i}"])
    records.append(
        {
            "file": csv_path.name,
            "encoding": "utf-8",
            "bytes": csv_path.stat().st_size,
            "sha256": _sha256_file(csv_path),
        }
    )

    # 7. Minified single-line JSON (1 MB in smoke, 10 MB in bench)
    json_target_bytes = 10 * 1024 * 1024 if profile == "bench" else 1 * 1024 * 1024
    json_name = "minified_10mb.json" if profile == "bench" else "minified_1mb.json"
    records.append(_generate_single_line_json(out_dir / json_name, json_target_bytes, rng))

    # 8. Large 100 MB UTF-8 text file in bench profile
    if profile == "bench":
        large_path = out_dir / "large_100mb.txt"
        records.append(_generate_large_text(large_path, 100 * 1024 * 1024))

    return records


def generate_gb_reveal(path: Path, large: bool) -> list[int]:
    unit = '中文𠮷'.encode('gb18030')
    marker = '关键错误'.encode('gb18030')
    half = unit * (655_360 if large else 3_000)
    with path.open('wb') as out:
        offsets = []
        for _ in range(2):
            out.write(half)
            out.write(b'x' + unit * 100)
            offsets.append(out.tell())
            out.write(marker)
        out.write(unit * 1100 + b'\r\n')
    return offsets


def _generate_single_line_json(path: Path, target_bytes: int, rng: random.Random) -> dict[str, Any]:
    item_template = {
        "k": "omniview",
        "v": rng.randint(10000, 99999),
        "msg": "single-line-long-payload-guard-test",
    }
    item_bytes = json.dumps(item_template, separators=(",", ":")).encode("utf-8")
    count = max(1, (target_bytes - 2) // (len(item_bytes) + 1))

    with path.open("wb") as f:
        f.write(b"[")
        for idx in range(count):
            if idx > 0:
                f.write(b",")
            f.write(item_bytes)
        f.write(b"]")

    return {
        "file": path.name,
        "encoding": "utf-8",
        "bytes": path.stat().st_size,
        "sha256": _sha256_file(path),
    }


def _generate_large_text(path: Path, target_bytes: int) -> dict[str, Any]:
    # Build deterministic 1MB repeating block with unique line numbers per block for fast I/O.
    line = b"2026-12-01T22:00:00Z INFO omniview::bench payload=0123456789abcdef0123456789abcdef\n"
    block_lines = (1024 * 1024) // len(line)
    block = line * block_lines

    written = 0
    with path.open("wb") as f:
        while written < target_bytes:
            remaining = target_bytes - written
            if remaining >= len(block):
                f.write(block)
                written += len(block)
            else:
                f.write(block[:remaining])
                written += remaining

    return {
        "file": path.name,
        "encoding": "utf-8",
        "bytes": path.stat().st_size,
        "sha256": _sha256_file(path),
    }
