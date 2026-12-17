"""Release benchmark runner: large-text parallel literal full scan A/B, and CSV table analysis.

Generates deterministic fixtures under `tests/.generated/bench/`, builds the Release
`omniview-wiring` integration test binary once, then executes:
  1. Interleaved AB/BA fresh-process runs of `bench_w4_text_full_scan_seq` vs
     `bench_w4_text_full_scan_par` on a 256 MiB+ UTF-8 log file (measuring P50/P95
     latency, throughput MB/s, and Peak Working Set). Skipped with `--csv-only`.
  2. Fresh-process runs of `bench_csv_table_analysis` on three tables: the 1,000,000-row
     three-column table of the W4 measurements, and a 400,000-row and a 1,000,000-row table
     that also have a column of distinct text and one of amounts written like "12,345.67".
     The sort and the column statistics are computed on a worker, so the benchmark asks the
     way the table view does: it repeats window requests, moving through the table, and
     measures how long the result takes to arrive and how long each request in between took.

The test host of that binary has no platform collation, so text is ordered by the built-in
fallback here; the collation of the operating system is measured by the desktop crate's
`bench_csv_text_sort_with_platform_collation`.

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
CSV_MARKER_RE = re.compile(r"OV_CSV_TABLE_BENCH_JSON=(\{.*\})")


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


def ensure_csv_fixture(path: Path, rows: int = 1_000_000, rich: bool = False) -> None:
    """Writes `id,score,region` and, when `rich`, `name,amount` as well.

    The smallest score is on the row at 95 % of the table and the largest on the row at 99 %,
    far from any first window. `name` differs on nearly every row; `amount` is written with
    thousands separators and a decimal point, in quotes.
    """
    if path.is_file() and path.stat().st_size > rows * 15:
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    print(f"Generating {rows:,}-row CSV fixture at {path} ...")
    low_row, high_row = rows * 95 // 100, rows * 99 // 100
    with path.open("wb") as f:
        f.write(b"id,score,region,name,amount\n" if rich else b"id,score,region\n")
        regions = ("north", "south", "east", "west")
        chunk: list[str] = []
        for i in range(1, rows + 1):
            if i == low_row:
                score = -999999
            elif i == high_row:
                score = 999999
            else:
                score = ((i * 7919) % 500_000) - 250_000
            if rich:
                name = f"user-{(i * 2654435761) % 1000003:06d}-{i % 97:02d}"
                amount = ((i * 104729) % 9_999_999) / 100
                chunk.append(f'{i},{score},{regions[i & 3]},{name},"{amount:,.2f}"\n')
            else:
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


def summarize(samples: list[dict[str, Any]], keys: list[str] | None = None) -> dict[str, dict[str, float]]:
    """Percentiles of the numeric fields of `samples`: of `keys`, or of every field when omitted."""
    if keys is None:
        keys = sorted({k for s in samples for k, v in s.items() if isinstance(v, (int, float)) and not isinstance(v, bool)})
    out: dict[str, dict[str, float]] = {}
    for key in keys:
        vals = [float(s[key]) for s in samples if isinstance(s.get(key), (int, float))]
        if vals:
            out[key] = {
                "p50": percentile(vals, 50.0),
                "p95": percentile(vals, 95.0),
                "min": round(min(vals), 2),
                "max": round(max(vals), 2),
            }
    return out


def main() -> int:
    parser = argparse.ArgumentParser(description="Release benchmark: large-text full scan A/B and CSV table analysis")
    parser.add_argument("--text-mb", type=int, default=256, help="Size in MiB for text full-scan fixture (default: 256)")
    parser.add_argument("--text-runs", type=int, default=7, help="Number of interleaved A/B pairs (default: 7)")
    parser.add_argument("--csv-runs", type=int, default=5, help="Number of runs per CSV table (default: 5)")
    parser.add_argument("--csv-only", action="store_true", help="Skip the text full-scan A/B")
    args = parser.parse_args()

    text_path = BENCH_DIR / f"w4_{args.text_mb}mb.log"
    # The three-column table of the W4 measurements, and two tables with a distinct-text and
    # an amount column.
    csv_tables = [
        ("w4_1m", BENCH_DIR / "w4_1m.csv", 1_000_000, False),
        ("l2_400k", BENCH_DIR / "l2_400k.csv", 400_000, True),
        ("l2_1m", BENCH_DIR / "l2_1m.csv", 1_000_000, True),
    ]
    if not args.csv_only:
        ensure_text_fixture(text_path, args.text_mb)
    for _, path, rows, rich in csv_tables:
        ensure_csv_fixture(path, rows, rich)

    exe = build_release_exe()
    report: dict[str, Any] = {
        "timestamp_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "platform": {
            "system": platform.system(),
            "release": platform.release(),
            "machine": platform.machine(),
            "cpu_count": os.cpu_count(),
        },
    }

    if not args.csv_only:
        env_extra = {"OV_BENCH_TEXT_FILE": str(text_path)}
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
        report["text_full_scan"] = {
            "size_mb": args.text_mb,
            "pairs": args.text_runs,
            "sequential": seq_summary,
            "parallel": par_summary,
            "speedup_p50": speedup,
            "seq_runs": seq_runs,
            "par_runs": par_runs,
        }

    # Sorting and summarizing through window requests, as the table view does.
    report["csv_tables"] = {}
    for label, path, rows, _ in csv_tables:
        env_extra = {"OV_BENCH_CSV_FILE": str(path), "OV_BENCH_CSV_ROWS": str(rows)}
        csv_runs = [
            run_test_once(exe, "bench_csv_table_analysis", CSV_MARKER_RE, env_extra)
            for _ in range(max(1, args.csv_runs))
        ]
        csv_summary = summarize(csv_runs)
        statuses = sorted({str(v) for s in csv_runs for k, v in s.items() if isinstance(v, str)})
        print(f"\n=== CSV table {label}: {rows:,} rows, {path.stat().st_size / 1048576:.1f} MiB ({args.csv_runs} runs, Release) ===")
        for k, st in csv_summary.items():
            if k == "rows":
                continue
            unit = "MiB" if k.endswith("_mb") else ("ms" if k.endswith("_ms") else "")
            print(f"  {k:<46} P50: {st['p50']:>9.2f} {unit:<3}  P95: {st['p95']:>9.2f} {unit:<3}")
        print(f"  text fields: {', '.join(statuses)}")
        report["csv_tables"][label] = {
            "rows": rows,
            "file_bytes": path.stat().st_size,
            "runs": args.csv_runs,
            "summary": csv_summary,
            "samples": csv_runs,
        }

    BENCH_DIR.mkdir(parents=True, exist_ok=True)
    out_path = BENCH_DIR / "w4_text_csv_bench.json"
    out_path.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"\nSaved benchmark report to {out_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
