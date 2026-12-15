"""Measure 8K PNG or 6000x4000 JPEG cold preview in fresh engine processes. Optionally interleave baseline and current builds."""

import argparse
import json
import struct
import subprocess
from pathlib import Path

from reader_bench import GEN_DIR, ROOT, _windows_peak_rss_mb, build_bench_binary, summarize_runs

CASES = {
    "png": ("bench_image_png_cold_preview", "OV_PNG_BENCH_JSON=", "huge_8000x8000.png", "png_preview.json"),
    "jpeg": ("bench_image_jpeg_cold_preview", "OV_JPEG_BENCH_JSON=", "camera_6000x4000.jpg", "jpeg_preview.json"),
}


def ensure_camera_jpeg(path: Path, width: int = 6000, height: int = 4000) -> None:
    """Build a spec-compliant 3-component baseline YCbCr JPEG (decodes to ImageRgb8) with pure stdlib."""
    if path.is_file():
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    dqt_table = bytes([16] * 64)
    dqt = b"\xff\xdb" + struct.pack(">H", 2 + 1 + 64) + b"\x00" + dqt_table
    # SOF0: 8-bit precision, 3 components (Y, Cb, Cr) with 1x1 sampling factors, quant table 0
    sof0_body = struct.pack(">BHHB", 8, height, width, 3) + b"\x01\x11\x00\x02\x11\x00\x03\x11\x00"
    sof0 = b"\xff\xc0" + struct.pack(">H", 2 + len(sof0_body)) + sof0_body
    # DC table 0: symbol 0 -> 1-bit code '0'
    dc_counts = bytes([1] + [0] * 15)
    dht_dc = b"\xff\xc4" + struct.pack(">H", 2 + 1 + 16 + 1) + b"\x00" + dc_counts + b"\x00"
    # AC table 0: symbol 0x00 (EOB) -> 1-bit code '0'
    ac_counts = bytes([1] + [0] * 15)
    dht_ac = b"\xff\xc4" + struct.pack(">H", 2 + 1 + 16 + 1) + b"\x10" + ac_counts + b"\x00"
    sos_body = b"\x03\x01\x00\x02\x00\x03\x00\x00\x3f\x00"
    sos = b"\xff\xda" + struct.pack(">H", 2 + len(sos_body)) + sos_body
    mcu_cols = (width + 7) // 8
    mcu_rows = (height + 7) // 8
    # 3 blocks per MCU * 2 zero bits per block = 6 zero bits per MCU
    total_bits = mcu_cols * mcu_rows * 6
    scan_bytes = bytes((total_bits + 7) // 8)
    path.write_bytes(b"\xff\xd8" + dqt + sof0 + dht_dc + dht_ac + sos + scan_bytes + b"\xff\xd9")


def measure(exe: Path, test_name: str, prefix: str) -> dict[str, float]:
    with subprocess.Popen(
        [str(exe), test_name, "--exact", "--ignored", "--nocapture"],
        cwd=ROOT, stdout=subprocess.PIPE, text=True, encoding="utf-8",
    ) as proc:
        stdout, _ = proc.communicate()
        if proc.returncode:
            raise SystemExit(f"benchmark failed ({proc.returncode}): {stdout}")
        rss = _windows_peak_rss_mb(int(proc._handle)) if hasattr(proc, "_handle") else None
    metrics = next((json.loads(line.removeprefix(prefix)) for line in stdout.splitlines()
                    if line.startswith(prefix)), None)
    if metrics is None:
        raise SystemExit(f"missing benchmark result ({prefix}) from {exe}: {stdout}")
    if rss is not None:
        metrics["peak_rss_mb"] = rss
    return metrics


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--case", choices=sorted(CASES), default="png", help="Fixture to benchmark")
    parser.add_argument("--baseline-exe", type=Path, help="Saved Release engine_integration binary with the same benchmark")
    parser.add_argument("--runs", type=int, default=7, help="Fresh processes per build")
    args = parser.parse_args()
    if args.runs < 1:
        parser.error("--runs must be positive")
    test_name, prefix, fixture_name, out_name = CASES[args.case]
    if args.case == "jpeg":
        ensure_camera_jpeg(GEN_DIR / "images" / fixture_name)
    variants = [("current", build_bench_binary(release=True))]
    if args.baseline_exe:
        variants.insert(0, ("baseline", args.baseline_exe.resolve(strict=True)))
    results = {key: [] for key, _ in variants}
    for index in range(args.runs):
        for key, exe in (variants if index % 2 == 0 else reversed(variants)):
            results[key].append(measure(exe, test_name, prefix))
    summary = {key: summarize_runs(rows) for key, rows in results.items()}
    path = GEN_DIR / "bench" / out_name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"fixture": fixture_name, "runs": results, "summary": summary}, indent=2), encoding="utf-8")
    print(json.dumps(summary, indent=2))
    print(path)


if __name__ == "__main__":
    main()
