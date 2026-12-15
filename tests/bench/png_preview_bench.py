"""Measure the 8K PNG in fresh engine processes. Optionally interleave baseline and current builds."""

import argparse
import json
import subprocess
from pathlib import Path

from reader_bench import GEN_DIR, ROOT, _windows_peak_rss_mb, build_bench_binary, summarize_runs


def measure(exe: Path) -> dict[str, float]:
    with subprocess.Popen(
        [str(exe), "bench_image_png_cold_preview", "--exact", "--ignored", "--nocapture"],
        cwd=ROOT, stdout=subprocess.PIPE, text=True, encoding="utf-8",
    ) as proc:
        stdout, _ = proc.communicate()
        if proc.returncode:
            raise SystemExit(f"benchmark failed ({proc.returncode}): {stdout}")
        rss = _windows_peak_rss_mb(int(proc._handle)) if hasattr(proc, "_handle") else None
    metrics = next((json.loads(line.removeprefix("OV_PNG_BENCH_JSON=")) for line in stdout.splitlines()
                    if line.startswith("OV_PNG_BENCH_JSON=")), None)
    if metrics is None:
        raise SystemExit(f"missing PNG benchmark result from {exe}: {stdout}")
    if rss is not None:
        metrics["peak_rss_mb"] = rss
    return metrics


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline-exe", type=Path, help="Saved Release engine_integration binary with the same benchmark")
    parser.add_argument("--runs", type=int, default=7, help="Fresh processes per build")
    args = parser.parse_args()
    if args.runs < 1:
        parser.error("--runs must be positive")
    variants = [("current", build_bench_binary(release=True))]
    if args.baseline_exe:
        variants.insert(0, ("baseline", args.baseline_exe.resolve(strict=True)))
    results = {key: [] for key, _ in variants}
    for index in range(args.runs):
        for key, exe in (variants if index % 2 == 0 else reversed(variants)):
            results[key].append(measure(exe))
    summary = {key: summarize_runs(rows) for key, rows in results.items()}
    path = GEN_DIR / "bench" / "png_preview.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"fixture": "huge_8000x8000.png", "runs": results, "summary": summary}, indent=2), encoding="utf-8")
    print(json.dumps(summary, indent=2))
    print(path)


if __name__ == "__main__":
    main()
