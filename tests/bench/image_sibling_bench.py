"""Release benchmark runner: stepping through large albums by windows of the sibling order.

Makes albums of 2,600, 20,000 and 60,000 images under `tests/.generated/bench/albums/`,
builds the Release `omniview-wiring` integration test binary once, and runs
`bench_image_sibling_windows` on each album in fresh processes. That benchmark checks every
window it is given against the whole order worked out apart from the engine, and times:

  - the first window of a directory (the directory is scanned and its names put in order);
  - a request with the window held, as after a step inside it;
  - another window of the same order, as at the edge of the one held or after Home / End;
  - the orders by time and by size, cold, and switching between the three;
  - looking at the directory again, unchanged and changed by one file;
  - 90 steps forwards (one window replaced on the way) and 90 straight back.

The peak working set of each process is recorded as well: the engine and the test harness
with the listing of the album in memory.

The test host of that binary has no platform collation, so names are ordered by the built-in
fallback here; the collation of the operating system is measured by the desktop crate's
`bench_image_sibling_order_with_platform_collation`.

Pure Python stdlib; dev/QA tool only (not packaged).
"""

from __future__ import annotations

import argparse
import json
import os
import platform
import re
import sys
import time
from pathlib import Path
from typing import Any

from text_search_csv_bench import BENCH_DIR, ROOT, build_release_exe, run_test_once, summarize

MARKER_RE = re.compile(r"OV_IMAGE_SIBLING_BENCH_JSON=(\{.*\})")
ALBUMS_DIR = BENCH_DIR / "albums"
SAMPLE_IMAGE = ROOT / "tests" / ".generated" / "images" / "sample.png"
# Images on each side of the middle one that hold a real image and can be opened.
OPENABLE_RADIUS = 100


def ensure_album(count: int) -> Path:
    """Writes `IMG_<n>.png` for n below `count`, as `write_album` of the benchmark does.

    Sizes and modification times repeat and follow no order of the names.
    """
    album = ALBUMS_DIR / f"album_{count}"
    stamp = ALBUMS_DIR / f"album_{count}.json"
    layout = {"count": count, "openable_radius": OPENABLE_RADIUS, "layout": 1}
    if album.is_dir() and stamp.is_file() and json.loads(stamp.read_text(encoding="utf-8")) == layout:
        return album
    if not SAMPLE_IMAGE.is_file():
        sys.exit(
            f"Missing {SAMPLE_IMAGE}; run: python tests/generators/generate_all.py "
            "--out tests/.generated --profile smoke"
        )
    print(f"Writing an album of {count:,} images at {album} ...")
    album.mkdir(parents=True, exist_ok=False)
    sample = SAMPLE_IMAGE.read_bytes()
    middle = count // 2
    for n in range(count):
        path = album / f"IMG_{n}.png"
        real = abs(n - middle) <= OPENABLE_RADIUS
        path.write_bytes(sample if real else b"x" * (1 + (n * 37) % 13))
        modified = 1_600_000_000 + (n * 101) % 900
        os.utime(path, (modified, modified))
    stamp.write_text(json.dumps(layout), encoding="utf-8")
    return album


def main() -> int:
    parser = argparse.ArgumentParser(description="Release benchmark: windows of the sibling order of large albums")
    parser.add_argument("--counts", type=int, nargs="+", default=[2_600, 20_000, 60_000], help="Album sizes (default: 2600 20000 60000)")
    parser.add_argument("--runs", type=int, default=5, help="Fresh-process runs per album (default: 5)")
    args = parser.parse_args()

    albums = [(count, ensure_album(count)) for count in args.counts]
    exe = build_release_exe()
    report: dict[str, Any] = {
        "timestamp_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "platform": {
            "system": platform.system(),
            "release": platform.release(),
            "machine": platform.machine(),
            "cpu_count": os.cpu_count(),
        },
        "albums": {},
    }
    for count, album in albums:
        runs = [
            run_test_once(exe, "bench_image_sibling_windows", MARKER_RE, {"OV_BENCH_ALBUM_DIR": str(album)})
            for _ in range(max(1, args.runs))
        ]
        summary = summarize(runs)
        print(f"\n=== Album of {count:,} images ({args.runs} runs, Release) ===")
        for key, stats in summary.items():
            if key == "images":
                continue
            unit = "MiB" if key.endswith("_mb") else ("ms" if key.endswith("_ms") else "")
            print(f"  {key:<34} P50: {stats['p50']:>9.2f} {unit:<3}  P95: {stats['p95']:>9.2f} {unit:<3}")
        report["albums"][str(count)] = {"runs": args.runs, "summary": summary, "samples": runs}

    out_path = BENCH_DIR / "l3_image_siblings.json"
    out_path.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"\nSaved benchmark report to {out_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
