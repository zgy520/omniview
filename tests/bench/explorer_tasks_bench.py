#!/usr/bin/env python3
"""EXP-22b frozen-task re-measurement, Linux internal tier only.

Runs the three relative-target tasks from `explorer_task_scripts.md`
(engine-side: snapshot open/filter/locate, cached switching, preview
open/close) via the `bench_explorer_tasks` wiring test and writes a
baseline JSON. Windows Explorer comparison is NOT measured here and the
report says so; relative targets stay pending real-machine data.

Usage:
    python3 tests/bench/explorer_tasks_bench.py --runs 30 \
        --out tests/bench/baselines/explorer-tasks-linux.json
"""

from __future__ import annotations

import argparse
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SAMPLE_DIR = ROOT / "tests" / ".generated" / "bench" / "explorer-tasks"
MARKER_RE = re.compile(r"OV_EXPLORER_TASKS_JSON=(\{.*\})")
sys.path.insert(0, str(ROOT / "tests" / "bench"))
sys.path.insert(0, str(ROOT / "tests" / "generators"))
from directory_tree_gen import build as build_tree  # noqa: E402
from explorer_bench import summarize  # noqa: E402
from text_search_csv_bench import build_release_exe  # noqa: E402

MIXED_SOURCES = [
    "tests/.generated/utf8_sample.txt",
    "tests/.generated/images/sample.png",
    "tests/.generated/epubs/standard_multichapter.epub",
    "tests/.generated/offices/workbook_sample.xlsx",
    # Frozen script names PDF; no PDF sample/pdfium on this Linux box,
    # so DOCX stands in and the substitution is recorded, not hidden.
    "tests/.generated/offices/document_sample.docx",
]


def build_samples() -> str:
    if SAMPLE_DIR.exists():
        shutil.rmtree(SAMPLE_DIR)
    build_tree(str(SAMPLE_DIR / "big"), items=10000, depth=1, links=0,
               long_names=0, hidden=0, force=True, flat=True)
    for i in range(10):
        build_tree(str(SAMPLE_DIR / f"d{i}"), items=100, depth=1, links=0,
                   long_names=0, hidden=0, force=True, flat=True)
    mixed = SAMPLE_DIR / "mixed"
    mixed.mkdir(parents=True)
    for rel in MIXED_SOURCES:
        src = ROOT / rel
        if not src.exists():
            sys.exit(f"mixed sample missing: {rel} (run generate_all.py first)")
        shutil.copy2(src, mixed / src.name)
    target = sorted(p.name for p in (SAMPLE_DIR / "big").iterdir())[-1]
    return target.rsplit(".", 1)[0]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runs", type=int, default=30)
    parser.add_argument("--out", type=Path, default=None)
    parser.add_argument("--skip-build", action="store_true")
    args = parser.parse_args()

    target = build_samples()
    exe = Path(os.environ["OV_EXPLORER_BENCH_EXE"]) if args.skip_build else build_release_exe()

    started = time.perf_counter()
    subprocess.run([str(exe), "bench_explorer_no_such_test", "--exact"],
                   cwd=ROOT, capture_output=True)
    overhead_ms = round((time.perf_counter() - started) * 1000, 2)

    env = os.environ.copy()
    env["OV_EXPLORER_TASK_DIR"] = str(SAMPLE_DIR)
    env["OV_EXPLORER_TASK_TARGET"] = target
    env["OV_EXPLORER_BENCH_RUNS"] = str(args.runs)
    proc = subprocess.run(
        [str(exe), "bench_explorer_tasks", "--exact", "--ignored", "--nocapture"],
        cwd=ROOT, env=env, capture_output=True, text=True,
        encoding="utf-8", errors="replace",
    )
    if proc.returncode != 0:
        sys.exit(f"bench_explorer_tasks failed:\n{proc.stdout}\n{proc.stderr}")
    match = MARKER_RE.search(proc.stdout)
    if not match:
        sys.exit(f"marker not found:\n{proc.stdout}")
    payload = json.loads(match.group(1))

    report = {
        "purpose": "EXP-22b frozen-task re-measurement, Linux internal tier; "
                   "Windows Explorer comparison not measured, pending real machine, "
                   "relative targets not claimed",
        "recorded": time.strftime("%Y-%m-%d"),
        "platform": platform.platform(),
        "method": "tests/bench/explorer_task_scripts.md frozen tasks, engine-side "
                  "internal timing (no WebView paint, no external input injection); "
                  "external overhead reported separately, not subtracted",
        "external_overhead_ms": overhead_ms,
        "windows_explorer_comparison": "not measured (Linux VM); pending Windows real machine",
        "samples": {
            "task1": f"flat 10000-item directory, target {target}",
            "task2": "10 directories x 100 items, cached snapshots",
            "task3": "5 mixed files (txt/png/epub/xlsx/docx; PDF replaced by DOCX, "
                     "no pdfium sample on Linux)",
            "mixed_files": payload["mixed_files"],
        },
        "results": {
            "task1_locate_return": summarize(payload["task1_locate_return_ms"]),
            "task2_switch_10": summarize(payload["task2_switch_10_ms"]),
            "task2_step": summarize(payload["task2_step_ms"]),
            "task3_mixed_5": summarize(payload["task3_mixed_5_ms"]),
        },
        "failures": payload["failures"],
        "resources": {
            "rss_before_kb": payload["rss_before_kb"],
            "rss_after_kb": payload["rss_after_kb"],
        },
        "unmeasured": [
            "Windows Explorer side of all three tasks (relative ratios)",
            "WebView paint / first-screen rendering leg",
            "OS-cold tier",
            "PDF preview in task 3 (DOCX substituted)",
        ],
    }
    print(json.dumps(report["results"], indent=2))
    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n",
                            encoding="utf-8")
        print(f"wrote {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
