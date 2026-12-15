"""Cross-format OmniView engine benchmark runner and regression comparator (dev tool).

Generates `smoke` or `bench` fixtures if needed, compiles the `omniview-wiring`
integration test binary once, then executes `bench_reader_cross_format_suite`
directly for N runs to report P50/P95 latency across all five viewers,
cross-format switch cycles, cancellation latency, and process Peak RSS.

Examples:
    python tests/bench/reader_bench.py --profile smoke --runs 3
    python tests/bench/reader_bench.py --profile bench --runs 5 --save-baseline tests/.generated/bench/baseline.json
    python tests/bench/reader_bench.py --profile bench --runs 5 --compare tests/.generated/bench/baseline.json --threshold 10

Pure Python stdlib; no third-party packages.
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
GEN_DIR = ROOT / "tests" / ".generated"
MARKER_RE = re.compile(r"OV_READER_BENCH_JSON=(\{.*\})")


def percentile(values: list[float], pct: float) -> float:
    """Compute linear-interpolated percentile (0..100) over a non-empty list."""
    if not values:
        raise ValueError("percentile requires at least one sample")
    ordered = sorted(values)
    if len(ordered) == 1:
        return round(ordered[0], 2)
    rank = (max(0.0, min(100.0, pct)) / 100.0) * (len(ordered) - 1)
    lo = math.floor(rank)
    hi = math.ceil(rank)
    if lo == hi:
        return round(ordered[lo], 2)
    frac = rank - lo
    return round(ordered[lo] + (ordered[hi] - ordered[lo]) * frac, 2)


def summarize_runs(runs: list[dict[str, float]]) -> dict[str, dict[str, float]]:
    """Aggregate per-run metric dicts into P50/P95/min/max summaries."""
    keys: list[str] = []
    seen: set[str] = set()
    for run in runs:
        for key in run:
            if key not in seen:
                seen.add(key)
                keys.append(key)

    summary: dict[str, dict[str, float]] = {}
    for key in keys:
        samples = [float(run[key]) for run in runs if key in run]
        if not samples:
            continue
        summary[key] = {
            "p50": percentile(samples, 50.0),
            "p95": percentile(samples, 95.0),
            "min": round(min(samples), 2),
            "max": round(max(samples), 2),
            "samples": float(len(samples)),
        }
    return summary


def compare_summaries(
    current: dict[str, dict[str, float]],
    baseline: dict[str, dict[str, float]],
    threshold_pct: float = 10.0,
    min_delta_ms: float = 3.0,
    min_delta_mb: float = 5.0,
) -> list[dict[str, Any]]:
    """Return metrics whose P95 regressed beyond both relative and absolute floors."""
    regressions: list[dict[str, Any]] = []
    for key, cur_stats in current.items():
        base_stats = baseline.get(key)
        if not base_stats:
            continue
        cur_p95 = float(cur_stats["p95"])
        base_p95 = float(base_stats["p95"])
        delta = round(cur_p95 - base_p95, 2)
        floor = min_delta_mb if key.endswith("_mb") else min_delta_ms
        if delta < floor:
            continue
        if base_p95 <= 0.0:
            pct_change = 100.0
        else:
            pct_change = round((delta / base_p95) * 100.0, 2)
        if pct_change > threshold_pct:
            regressions.append(
                {
                    "metric": key,
                    "baseline_p95": base_p95,
                    "current_p95": cur_p95,
                    "delta": delta,
                    "pct_change": pct_change,
                }
            )
    return regressions


def find_missing_metrics(
    current: dict[str, dict[str, float]],
    baseline: dict[str, dict[str, float]],
) -> list[str]:
    """Return baseline metric keys missing or lacking valid P95 in `current`."""
    missing: list[str] = []
    for key, base_stats in baseline.items():
        if not isinstance(base_stats, dict) or "p95" not in base_stats:
            continue
        cur_stats = current.get(key)
        if not isinstance(cur_stats, dict) or "p95" not in cur_stats:
            missing.append(key)
    return sorted(missing)


def evaluate_comparison(
    current: dict[str, dict[str, float]],
    baseline: dict[str, dict[str, float]],
    skipped: list[str] | None = None,
    threshold_pct: float = 10.0,
    min_delta_ms: float = 3.0,
    min_delta_mb: float = 5.0,
    allow_missing: bool = False,
) -> dict[str, Any]:
    """Compare current benchmark summary against baseline; fails on missing/skipped metrics."""
    regressions = compare_summaries(
        current,
        baseline,
        threshold_pct=threshold_pct,
        min_delta_ms=min_delta_ms,
        min_delta_mb=min_delta_mb,
    )
    missing_metrics = find_missing_metrics(current, baseline)
    skipped_list = list(skipped or [])
    empty_baseline = len(baseline) == 0
    ok = (
        not empty_baseline
        and len(regressions) == 0
        and (allow_missing or (len(missing_metrics) == 0 and len(skipped_list) == 0))
    )
    return {
        "ok": ok,
        "empty_baseline": empty_baseline,
        "regressions": regressions,
        "missing_metrics": missing_metrics,
        "skipped": skipped_list,
    }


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
    ok = fn(ctypes.c_void_p(proc_handle), ctypes.byref(counters), counters.cb)
    if not ok:
        return None
    return round(counters.PeakWorkingSetSize / (1024.0 * 1024.0), 2)


def ensure_fixtures(profile: str) -> None:
    manifest_path = GEN_DIR / "manifest.json"
    if manifest_path.is_file():
        try:
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            existing_profile = manifest.get("profile")
            if existing_profile == profile or (profile == "smoke" and existing_profile == "bench"):
                return
        except (OSError, ValueError):
            pass
    print(f"Generating `{profile}` fixtures in {GEN_DIR} ...")
    subprocess.run(
        [
            sys.executable,
            str(ROOT / "tests" / "generators" / "generate_all.py"),
            "--out",
            str(GEN_DIR),
            "--profile",
            profile,
        ],
        cwd=ROOT,
        check=True,
    )


def build_bench_binary(release: bool) -> Path:
    cmd = ["cargo", "test", "-p", "omniview-wiring"]
    if release:
        cmd.append("--release")
    cmd.extend(["--test", "engine_integration", "--no-run", "--message-format=json"])
    proc = subprocess.run(
        cmd,
        cwd=ROOT,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    if proc.returncode != 0:
        sys.exit(f"Failed to compile benchmark binary ({proc.returncode}):\n{proc.stderr}\n{proc.stdout}")

    executable: str | None = None
    for line in proc.stdout.splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            msg = json.loads(line)
        except ValueError:
            continue
        if (
            msg.get("reason") == "compiler-artifact"
            and msg.get("target", {}).get("name") == "engine_integration"
            and msg.get("executable")
        ):
            executable = str(msg["executable"])
    if not executable:
        sys.exit("Could not locate compiled engine_integration test executable from cargo output.")
    return Path(executable)


def run_once(exe: Path) -> tuple[dict[str, float], dict[str, Any]]:
    proc = subprocess.Popen(
        [
            str(exe),
            "bench_reader_cross_format_suite",
            "--exact",
            "--ignored",
            "--nocapture",
        ],
        cwd=ROOT,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    stdout, stderr = proc.communicate()
    peak_rss_mb = _windows_peak_rss_mb(int(proc._handle)) if hasattr(proc, "_handle") else None
    if proc.returncode != 0:
        sys.exit(f"Benchmark run failed ({proc.returncode}):\n{stdout}\n{stderr}")

    match = MARKER_RE.search(stdout)
    if not match:
        sys.exit(f"OV_READER_BENCH_JSON marker not found in output:\n{stdout}")
    payload = json.loads(match.group(1))
    metrics = {k: float(v) for k, v in payload.get("metrics", {}).items()}
    if peak_rss_mb is not None:
        metrics["peak_rss_mb"] = peak_rss_mb
    meta = {
        "fixtures": payload.get("fixtures", {}),
        "skipped": payload.get("skipped", []),
        "pdfium_ready": bool(payload.get("pdfium_ready", False)),
    }
    return metrics, meta


def _print_summary(summary: dict[str, dict[str, float]], meta: dict[str, Any], runs: int, release: bool) -> None:
    build_kind = "release" if release else "debug"
    print(f"\nOmniView Cross-Format Reader Benchmark ({build_kind}, {runs} run(s), pdfium={meta['pdfium_ready']}):")
    print(f"  {'Metric':<32} {'P50':>10} {'P95':>10} {'Min':>10} {'Max':>10}")
    print(f"  {'-' * 32} {'-' * 10} {'-' * 10} {'-' * 10} {'-' * 10}")
    for key, stats in summary.items():
        unit = "MB" if key.endswith("_mb") else "ms"
        print(
            f"  {key:<32} {stats['p50']:>7.2f} {unit:<2} {stats['p95']:>7.2f} {unit:<2} "
            f"{stats['min']:>7.2f} {unit:<2} {stats['max']:>7.2f} {unit:<2}"
        )
    if meta.get("skipped"):
        print(f"  Skipped: {', '.join(meta['skipped'])}")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--profile", choices=["smoke", "bench"], default="bench")
    parser.add_argument("--runs", type=int, default=5, help="Number of measurement runs (default: 5)")
    parser.add_argument("--debug", action="store_true", help="Run debug build instead of --release")
    parser.add_argument("--skip-generate", action="store_true", help="Do not regenerate missing fixtures")
    parser.add_argument("--save-baseline", type=Path, default=None, help="Write baseline JSON to path")
    parser.add_argument("--compare", type=Path, default=None, help="Compare current P95 against baseline JSON")
    parser.add_argument("--threshold", type=float, default=10.0, help="Max allowed P95 regression %% (default: 10)")
    parser.add_argument("--min-delta-ms", type=float, default=3.0, help="Minimum absolute ms regression floor")
    parser.add_argument(
        "--allow-missing",
        action="store_true",
        help="Do not fail --compare when baseline metrics are absent or skipped in current run",
    )
    args = parser.parse_args()

    if not args.skip_generate:
        ensure_fixtures(args.profile)

    release = not args.debug
    exe = build_bench_binary(release=release)
    run_count = max(1, args.runs)

    run_metrics: list[dict[str, float]] = []
    meta: dict[str, Any] = {}
    for _ in range(run_count):
        metrics, meta = run_once(exe)
        run_metrics.append(metrics)

    summary = summarize_runs(run_metrics)
    report = {
        "schema_version": 1,
        "timestamp_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "profile": args.profile,
        "build": "release" if release else "debug",
        "platform": {
            "system": platform.system(),
            "release": platform.release(),
            "machine": platform.machine(),
            "cpu_count": os.cpu_count(),
        },
        "meta": meta,
        "runs": run_metrics,
        "summary": summary,
    }

    out_dir = GEN_DIR / "bench"
    out_dir.mkdir(parents=True, exist_ok=True)
    out_path = out_dir / "reader_bench.json"
    out_path.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")

    if args.save_baseline is not None:
        args.save_baseline.parent.mkdir(parents=True, exist_ok=True)
        args.save_baseline.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")

    _print_summary(summary, meta, run_count, release)
    print(f"  Saved report -> {out_path}")

    if args.compare is not None:
        baseline_doc = json.loads(args.compare.read_text(encoding="utf-8"))
        base_summary = baseline_doc.get("summary", {})
        result = evaluate_comparison(
            summary,
            base_summary,
            skipped=meta.get("skipped", []),
            threshold_pct=args.threshold,
            min_delta_ms=args.min_delta_ms,
            allow_missing=args.allow_missing,
        )
        if not result["ok"]:
            if result["empty_baseline"]:
                print(f"\nCOMPARISON FAILED: baseline {args.compare} has no summary metrics.")
            if result["missing_metrics"]:
                print("\nMISSING BASELINE METRICS IN CURRENT RUN:")
                for m in result["missing_metrics"]:
                    print(f"  - {m}")
            if result["skipped"]:
                print("\nSKIPPED METRICS IN CURRENT RUN:")
                for s in result["skipped"]:
                    print(f"  - {s}")
            if result["regressions"]:
                print(f"\nREGRESSION DETECTED (> {args.threshold:.1f}% P95 degradation):")
                for reg in result["regressions"]:
                    print(
                        f"  - {reg['metric']}: {reg['baseline_p95']:.2f} -> {reg['current_p95']:.2f} "
                        f"(+{reg['delta']:.2f}, +{reg['pct_change']:.1f}%)"
                    )
            return 1
        print(f"\nComparison vs {args.compare}: OK (all baseline metrics present, no P95 regression > {args.threshold:.1f}%).")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
