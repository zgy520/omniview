"""W4 benchmark runner: large-text parallel literal full-scan A/B + 1M-row CSV full-file sort/stats.

Generates deterministic fixtures under `tests/.generated/bench/`, builds the Release
`omniview-wiring` integration test binary once, then executes:
  1. Interleaved AB/BA fresh-process runs of `bench_w4_text_full_scan_seq` vs
     `bench_w4_text_full_scan_par` on a 256 MiB+ UTF-8 log file (measuring P50/P95
     latency, throughput MB/s, and Peak Working Set).
  2. Fresh-process runs of `bench_w4_csv_1m_sort_and_stats` on a 1,000,000-row CSV
     (verifying global extreme row 0 in Asc/Desc order, measuring full index, Asc sort,
     Desc instant flip, full-file column stats, and Peak Working Set).

Pure Python stdlib; dev/QA tool only (not packaged).
"""

from __future__ import annotations

import argparse
import ctypes
import json
import math
import os
import platform
import re
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
BENCH_DIR = ROOT / "tests" / ".generated" / "bench"
TEXT_MARKER_RE = re.compile(r"OV_W4_TEXT_BENCH_JSON=(\{.*\})")
CSV_MARKER_RE = re.compile(r"OV_W4_CSV_BENCH_JSON=(\{.*\})")


def percentile(values: list[float], pct: float) -> float:
    ordered = sorted(values)
    if len(ordered) == 1:
        return round(ordered[0], 2)
    rank = (max(0.0, min(100.0, pct)) / 100.0) * (len(ordered) - 1)
    lo = math.floor(rank)
    hi = math.ceil(rank)
    if lo == hi:
        return round(ordered[lo], 2)
    return round(ordered[lo] + (ordered[hi] - ordered[lo]) * (rank - lo), 2)


def _windows_peak_rss_mb(proc_handle: int) -> float | None:
    if sys.platform != "win32":
        return None

    class PROCESS_MEMORY_COUNTERS(ctypes.Structure):
        _fields_ = [
            ("cb", ctypes.c_uint32),
            ("PageFaultCount", ctypes.c_uint32),
            ("PeakWorkingSetSize", ctypes.c_size_t),
            ("WorkingSetSize", ctypes.c_size_t),
            ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
            ("QuotaPagedPoolUsage", ctypes.c_size_t),
            ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
            ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
            ("PagefileUsage", ctypes.c_size_t),
            ("PeakPagefileUsage", ctypes.c_size_t),
        ]

    counters = PROCESS_MEMORY_COUNTERS()
    counters.cb = ctypes.sizeof(PROCESS_MEMORY_COUNTERS)
    kernel32 = ctypes.windll.kernel32
    fn = getattr(kernel32, "K32GetProcessMemoryInfo", None)
    if fn is None:
        fn = ctypes.windll.psapi.GetProcessMemoryInfo
    if not fn(ctypes.c_void_p(proc_handle), ctypes.byref(counters), counters.cb):
        return None
    return round(counters.PeakWorkingSetSize / (1024.0 * 1024.0), 2)


def ensure_text_fixture(path: Path, size_mb: int) -> None:
    target_bytes = size_mb * 1024 * 1024
    if path.is_file() and abs(path.stat().st_size - target_bytes) < 2 * 1024 * 1024:
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    print(f"Generating {size_mb} MiB UTF-8 log fixture at {path} ...")
    # 1 MiB repeatable block of realistic structured log lines (~100 bytes/line)
    block_lines = [
        f"2026-12-15T12:00:{i % 60:02d}.{(i * 7) % 1000:03d}Z INFO worker={i % 16:02d} req=0x{i:08x} latency_ms={(i * 13) % 97} status=200 ok\n"
        for i in range(10_240)
    ]
    block = "".join(block_lines).encode("utf-8")
    hit_line = b"2026-12-15T12:59:59.999Z ERROR fatal_marker=ov_w4_rare_needle_98765 code=500\n"
    written = 0
    hit_points = [target_bytes // 10, target_bytes // 2, (target_bytes * 9) // 10]
    next_hit = 0
    with path.open("wb") as f:
        while written < target_bytes:
            if next_hit < len(hit_points) and written >= hit_points[next_hit]:
                f.write(hit_line)
                written += len(hit_line)
                next_hit += 1
            f.write(block)
            written += len(block)
        while next_hit < len(hit_points):
            f.write(hit_line)
            next_hit += 1


def ensure_csv_fixture(path: Path, rows: int = 1_000_000) -> None:
    if path.is_file() and path.stat().st_size > rows * 15:
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    print(f"Generating {rows:,}-row CSV fixture at {path} ...")
    with path.open("wb") as f:
        f.write(b"id,score,region\n")
        regions = ("north", "south", "east", "west")
        chunk: list[str] = []
        for i in range(1, rows + 1):
            if i == 950_000:
                score = -999999
            elif i == 990_000:
                score = 999999
            else:
                score = ((i * 7919) % 500_000) - 250_000
            chunk.append(f"{i},{score},{regions[i & 3]}\n")
            if len(chunk) >= 20_000:
                f.write("".join(chunk).encode("utf-8"))
                chunk.clear()
        if chunk:
            f.write("".join(chunk).encode("utf-8"))


def build_release_exe() -> Path:
    cmd = [
        "cargo",
        "test",
        "-p",
        "omniview-wiring",
        "--release",
        "--test",
        "engine_integration",
        "--no-run",
        "--message-format=json",
    ]
    proc = subprocess.run(cmd, cwd=ROOT, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if proc.returncode != 0:
        sys.exit(f"Failed to build Release test binary:\n{proc.stderr}\n{proc.stdout}")
    for line in proc.stdout.splitlines():
        if not line.startswith("{"):
            continue
        msg = json.loads(line)
        if (
            msg.get("reason") == "compiler-artifact"
            and msg.get("target", {}).get("name") == "engine_integration"
            and msg.get("executable")
        ):
            return Path(msg["executable"])
    sys.exit("Could not locate compiled engine_integration executable.")


def run_test_once(exe: Path, test_name: str, marker: re.Pattern[str], env_extra: dict[str, str]) -> dict[str, Any]:
    env = os.environ.copy()
    env.update(env_extra)
    proc = subprocess.Popen(
        [str(exe), test_name, "--exact", "--ignored", "--nocapture"],
        cwd=ROOT,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    stdout, stderr = proc.communicate()
    peak_rss_mb = _windows_peak_rss_mb(int(proc._handle)) if hasattr(proc, "_handle") else None
    if proc.returncode != 0:
        sys.exit(f"{test_name} failed ({proc.returncode}):\n{stdout}\n{stderr}")
    match = marker.search(stdout)
    if not match:
        sys.exit(f"Marker not found for {test_name}:\n{stdout}")
    payload = json.loads(match.group(1))
    if peak_rss_mb is not None:
        payload["peak_rss_mb"] = peak_rss_mb
    return payload


def summarize(samples: list[dict[str, Any]], keys: list[str]) -> dict[str, dict[str, float]]:
    out: dict[str, dict[str, float]] = {}
    for key in keys:
        vals = [float(s[key]) for s in samples if key in s]
        if vals:
            out[key] = {
                "p50": percentile(vals, 50.0),
                "p95": percentile(vals, 95.0),
                "min": round(min(vals), 2),
                "max": round(max(vals), 2),
            }
    return out


def main() -> int:
    parser = argparse.ArgumentParser(description="W4 Release A/B benchmark")
    parser.add_argument("--text-mb", type=int, default=256, help="Size in MiB for text full-scan fixture (default: 256)")
    parser.add_argument("--text-runs", type=int, default=7, help="Number of interleaved A/B pairs (default: 7)")
    parser.add_argument("--csv-runs", type=int, default=5, help="Number of 1M-row CSV runs (default: 5)")
    args = parser.parse_args()

    text_path = BENCH_DIR / f"w4_{args.text_mb}mb.log"
    csv_path = BENCH_DIR / "w4_1m.csv"
    ensure_text_fixture(text_path, args.text_mb)
    ensure_csv_fixture(csv_path, 1_000_000)

    exe = build_release_exe()
    env_extra = {
        "OV_BENCH_TEXT_FILE": str(text_path),
        "OV_BENCH_CSV_FILE": str(csv_path),
    }

    # Interleaved AB / BA text full-scan runs
    seq_runs: list[dict[str, Any]] = []
    par_runs: list[dict[str, Any]] = []
    for i in range(max(1, args.text_runs)):
        if i % 2 == 0:
            seq_runs.append(run_test_once(exe, "bench_w4_text_full_scan_seq", TEXT_MARKER_RE, env_extra))
            par_runs.append(run_test_once(exe, "bench_w4_text_full_scan_par", TEXT_MARKER_RE, env_extra))
        else:
            par_runs.append(run_test_once(exe, "bench_w4_text_full_scan_par", TEXT_MARKER_RE, env_extra))
            seq_runs.append(run_test_once(exe, "bench_w4_text_full_scan_seq", TEXT_MARKER_RE, env_extra))

    seq_summary = summarize(seq_runs, ["elapsed_ms", "throughput_mb_s", "peak_rss_mb"])
    par_summary = summarize(par_runs, ["elapsed_ms", "throughput_mb_s", "peak_rss_mb"])
    speedup = round(seq_summary["elapsed_ms"]["p50"] / max(par_summary["elapsed_ms"]["p50"], 0.01), 2)

    print(f"\n=== W4 Text Full-Scan A/B ({args.text_mb} MiB UTF-8, {args.text_runs} interleaved pairs, Release) ===")
    print(f"  Sequential P50: {seq_summary['elapsed_ms']['p50']:>8.2f} ms  ({seq_summary['throughput_mb_s']['p50']:>8.2f} MB/s)  P95: {seq_summary['elapsed_ms']['p95']:>8.2f} ms  RSS: {seq_summary.get('peak_rss_mb', {}).get('p50', 0):.2f} MiB")
    print(f"  Parallel   P50: {par_summary['elapsed_ms']['p50']:>8.2f} ms  ({par_summary['throughput_mb_s']['p50']:>8.2f} MB/s)  P95: {par_summary['elapsed_ms']['p95']:>8.2f} ms  RSS: {par_summary.get('peak_rss_mb', {}).get('p50', 0):.2f} MiB")
    print(f"  Speedup (P50):  {speedup}x")

    # 1,000,000-row CSV full-file sort & column stats
    csv_runs = [
        run_test_once(exe, "bench_w4_csv_1m_sort_and_stats", CSV_MARKER_RE, env_extra)
        for _ in range(max(1, args.csv_runs))
    ]
    csv_summary = summarize(
        csv_runs,
        ["open_ms", "full_index_ms", "sort_asc_ms", "sort_desc_flip_ms", "col_stats_ms", "peak_rss_mb"],
    )
    print(f"\n=== W4 CSV 1,000,000-Row Full-File Sort & Stats ({args.csv_runs} runs, Release) ===")
    for k, st in csv_summary.items():
        unit = "MiB" if k.endswith("_mb") else "ms"
        print(f"  {k:<22} P50: {st['p50']:>8.2f} {unit:<3}  P95: {st['p95']:>8.2f} {unit:<3}")

    report = {
        "timestamp_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "platform": {
            "system": platform.system(),
            "release": platform.release(),
            "machine": platform.machine(),
            "cpu_count": os.cpu_count(),
        },
        "text_full_scan": {
            "size_mb": args.text_mb,
            "pairs": args.text_runs,
            "sequential": seq_summary,
            "parallel": par_summary,
            "speedup_p50": speedup,
            "seq_runs": seq_runs,
            "par_runs": par_runs,
        },
        "csv_1m_sort_stats": {
            "runs": args.csv_runs,
            "summary": csv_summary,
            "samples": csv_runs,
        },
    }
    BENCH_DIR.mkdir(parents=True, exist_ok=True)
    out_path = BENCH_DIR / "w4_text_csv_bench.json"
    out_path.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"\nSaved W4 benchmark report to {out_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
