#!/usr/bin/env python3
"""Resource explorer measurement method and internal timing (EXP-22a).

Method (design §7, frozen here so later slices compare like with like):

- Three access tiers, always reported separately, never averaged together:
  1. in-process repeat (cached snapshot window re-request);
  2. process started, snapshot cold, OS cache warm (the 150 ms P95 tier for
     a 10k-item first screen; cached switch-back is the 50 ms P95 tier);
  3. OS cold (not measured by this script; needs a reboot/cache drop on the
     target machine and is recorded manually when done).
- External timing overhead (process spawn, harness) is measured with a
  no-op run and reported separately; it is never subtracted silently.
- Each group runs >= 30 repetitions; when comparing two builds or against
  Windows Explorer the order alternates (ABAB...) to cancel drift.
- Report P50 and P95 per group. Relative task targets (three frozen tasks
  in `explorer_task_scripts.md`): mean of the three P50 ratios <= 0.70,
  the switch task alone <= 0.50, any task > 1.0 explained individually.
- Windows Explorer comparison is NOT measured on Linux; baseline files say
  so explicitly and the comparison stays pending real-machine work.

This script measures the internal tiers on the current machine: it builds
directory samples with `tests/generators/directory_tree_gen.py`, builds the
release wiring test binary once, and runs `bench_explorer_snapshot` per
sample size. Pure Python stdlib; dev/QA tool only (not packaged).

Usage:
    python3 tests/bench/explorer_bench.py --sizes 1000 10000 --runs 30 \
        --out tests/bench/baselines/explorer-internal-linux.json
"""

from __future__ import annotations

import argparse
import json
import os
import platform
import re
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
BENCH_DIR = ROOT / "tests" / ".generated" / "bench" / "explorer"
MARKER_RE = re.compile(r"OV_EXPLORER_BENCH_JSON=(\{.*\})")
sys.path.insert(0, str(ROOT / "tests" / "bench"))
sys.path.insert(0, str(ROOT / "tests" / "generators"))
from directory_tree_gen import build as build_tree  # noqa: E402
from text_search_csv_bench import build_release_exe, percentile  # noqa: E402


def summarize(samples: list[float]) -> dict:
    return {
        "p50_ms": percentile(samples, 50),
        "p95_ms": percentile(samples, 95),
        "max_ms": round(max(samples), 2) if samples else None,
        "runs": len(samples),
    }


def run_bench(exe: Path, sample_dir: Path, runs: int) -> dict:
    env = os.environ.copy()
    env["OV_EXPLORER_BENCH_DIR"] = str(sample_dir)
    env["OV_EXPLORER_BENCH_RUNS"] = str(runs)
    started = time.perf_counter()
    proc = subprocess.run(
        [str(exe), "bench_explorer_snapshot", "--exact", "--ignored", "--nocapture"],
        cwd=ROOT, env=env, capture_output=True, text=True,
        encoding="utf-8", errors="replace",
    )
    wall_ms = (time.perf_counter() - started) * 1000
    if proc.returncode != 0:
        sys.exit(f"bench_explorer_snapshot failed:\n{proc.stdout}\n{proc.stderr}")
    match = MARKER_RE.search(proc.stdout)
    if not match:
        sys.exit(f"marker not found:\n{proc.stdout}")
    payload = json.loads(match.group(1))
    payload["harness_wall_ms"] = round(wall_ms, 2)
    return payload


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sizes", type=int, nargs="+", default=[1000, 10000])
    parser.add_argument("--runs", type=int, default=30)
    parser.add_argument("--out", type=Path, default=None)
    parser.add_argument("--skip-build", action="store_true",
                        help="reuse an already built test binary via OV_EXPLORER_BENCH_EXE")
    args = parser.parse_args(argv)
    if args.runs < 1:
        parser.error("--runs must be >= 1")

    if args.skip_build:
        exe = Path(os.environ["OV_EXPLORER_BENCH_EXE"])
    else:
        exe = build_release_exe()

    # External overhead: spawn the harness with a filter that matches nothing.
    started = time.perf_counter()
    subprocess.run([str(exe), "bench_explorer_no_such_test", "--exact"],
                   cwd=ROOT, capture_output=True)
    overhead_ms = round((time.perf_counter() - started) * 1000, 2)

    results = {}
    for size in args.sizes:
        sample = BENCH_DIR / f"tree-{size}"
        # Flat-ish sample: the snapshot lists one directory level, so put the
        # items in the top directory (depth 1, no links/hidden extras).
        build_tree(str(sample), items=size, depth=1, links=0,
                   long_names=0, hidden=0, force=True, flat=True)
        measured = sample
        payload = run_bench(exe, measured, args.runs)
        results[str(size)] = {
            "requested_items": size,
            "measured_dir_items": payload["total_known"],
            "status": payload["status"],
            "tier2_snapshot_open": summarize(payload["open_ms"]),
            "tier2_first_window": summarize(payload["window_ms"]),
            "tier1_cached_window": summarize(payload["cached_window_ms"]),
            "exact_lookup": summarize(payload["lookup_ms"]),
            "harness_wall_ms": payload["harness_wall_ms"],
        }
        print(f"size={size} measured={payload['total_known']} "
              f"open p50={results[str(size)]['tier2_snapshot_open']['p50_ms']}ms "
              f"p95={results[str(size)]['tier2_snapshot_open']['p95_ms']}ms "
              f"cached p95={results[str(size)]['tier1_cached_window']['p95_ms']}ms")

    report = {
        "purpose": "EXP-22a internal timing baseline (Linux); Windows Explorer comparison not measured, pending real machine",
        "recorded": time.strftime("%Y-%m-%d"),
        "platform": platform.platform(),
        "method": "tests/bench/explorer_bench.py docstring (§7 tiers); tier2 = process started, snapshot cold, OS warm; tier1 = cached snapshot repeat; external overhead reported separately, not subtracted",
        "external_overhead_ms": overhead_ms,
        "windows_explorer_comparison": "not measured (Linux VM); frozen task scripts in tests/bench/explorer_task_scripts.md",
        "results": results,
    }
    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n",
                            encoding="utf-8")
        print(f"wrote {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
