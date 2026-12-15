"""Office viewer latency benchmark across generated rich & 100k fixtures (dev tool).

Generates `bench` fixtures if missing, then runs an `#[ignore]`d release benchmark
inside `omniview-wiring` to time `doc_open`, `office.get_info`, `docx-html`,
`office.sheet_range` (open through the first 64 rows, tail, separate rich formula
window) and `office.get_slide`. These are engine timings, not WebView paint times.

    python tests/bench/office_bench.py --runs 3
    python tests/bench/office_bench.py --runs 15 --compare-exe path/to/saved/engine_integration.exe

For a paired comparison save the baseline test executable (built with the same
benchmark cases). Each run uses a fresh process; alternate A/B and B/A order.

Pure Python stdlib; not part of CI.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import statistics
import subprocess
import sys
from pathlib import Path

from reader_bench import build_bench_binary, _windows_peak_rss_mb

ROOT = Path(__file__).resolve().parents[2]
GEN_DIR = ROOT / "tests" / ".generated"
OFFICE_DIR = GEN_DIR / "offices"


def ensure_bench_fixtures() -> None:
    required = [
        OFFICE_DIR / "workbook_rich.xlsx",
        OFFICE_DIR / "document_rich.docx",
        OFFICE_DIR / "slides_rich.pptx",
        OFFICE_DIR / "large_100k.xlsx",
        *(OFFICE_DIR / f"formula_100k_{kind}.xlsx" for kind in ("plain", "last", "dense")),
    ]
    if all(p.is_file() for p in required):
        return
    print("Generating bench fixtures in tests/.generated ...")
    subprocess.run(
        [
            sys.executable,
            str(ROOT / "tests" / "generators" / "generate_all.py"),
            "--out",
            str(GEN_DIR),
            "--profile",
            "bench",
        ],
        cwd=ROOT,
        check=True,
    )


def run_once(exe: Path, test: str = "bench_office_rich_and_100k_latency", **env: str) -> dict[str, float]:
    proc = subprocess.Popen(
        [str(exe), test, "--exact", "--ignored", "--nocapture"],
        cwd=ROOT,
        env={**os.environ, **env},
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    stdout, stderr = proc.communicate()
    if proc.returncode != 0:
        sys.exit(f"Benchmark run failed ({proc.returncode}):\n{stdout}\n{stderr}")
    match = re.search(r"OV_OFFICE_BENCH_JSON=(\{.*\})", stdout)
    if not match:
        sys.exit(f"Benchmark JSON marker not found in output:\n{stdout}")
    metrics = json.loads(match.group(1))
    if hasattr(proc, "_handle"):
        peak = _windows_peak_rss_mb(int(proc._handle))
        if peak is not None:
            metrics["suite_peak_rss_mib"] = peak
    return metrics


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--runs", type=int, default=3, help="Number of measurement runs (median printed)")
    parser.add_argument("--debug", action="store_true", help="Run debug build instead of --release")
    parser.add_argument("--compare-exe", type=Path, help="Saved baseline integration test binary")
    parser.add_argument("--formula-windows", action="store_true", help="Compare default and deferred formula reads on three XLSX fixtures")
    args = parser.parse_args()

    ensure_bench_fixtures()
    exe = build_bench_binary(release=not args.debug)
    if args.formula_windows:
        if args.compare_exe:
            parser.error("--formula-windows compares both request modes in the same build")
        results = {}
        for i in range(max(1, args.runs)):
            for case in ("plain", "last", "dense"):
                for mode in (("legacy", "deferred") if i % 2 == 0 else ("deferred", "legacy")):
                    row = run_once(exe, "bench_xlsx_formula_windows", OV_FORMULA_CASE=case, OV_FORMULA_MODE=mode)
                    results.setdefault(f"{case}_{mode}", []).append(row)
        summary = {key: {k: round(statistics.median(row[k] for row in rows), 2) for k in rows[0]} for key, rows in results.items()}
        out = GEN_DIR / "bench" / "xlsx_formula_windows.json"
        out.parent.mkdir(exist_ok=True, parents=True)
        out.write_text(json.dumps({"runs": results, "median": summary}, indent=2), encoding="utf-8")
        print(json.dumps(summary, indent=2))
        return 0
    runs, baseline = [], []
    for i in range(max(1, args.runs)):
        if args.compare_exe and i % 2 == 0:
            baseline.append(run_once(args.compare_exe.resolve()))
        runs.append(run_once(exe))
        if args.compare_exe and i % 2 == 1:
            baseline.append(run_once(args.compare_exe.resolve()))
    summary = {k: round(statistics.median(r[k] for r in runs), 2) for k in runs[0]}
    if baseline and baseline[0].keys() != summary.keys():
        sys.exit("Baseline metric names differ; use the same benchmark cases for A and B.")

    out_dir = GEN_DIR / "bench"
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "office_bench.json").write_text(
        json.dumps({"runs": runs, "median_ms": {k: v for k, v in summary.items() if k.endswith("_ms")},
                    **({"baseline_runs": baseline} if baseline else {})}, indent=2),
        encoding="utf-8",
    )

    print(f"median of {len(runs)} run(s) ({'debug' if args.debug else 'release'} build):")
    for k, val in summary.items():
        unit = "MiB" if k.endswith("_mib") else "ms"
        before = f"{statistics.median(r[k] for r in baseline):.2f} -> " if baseline else ""
        print(f"  {k:<32} {before}{val:.2f} {unit}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
