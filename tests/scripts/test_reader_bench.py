"""Unit tests for the cross-format benchmark runner's statistics and regression comparator."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

BENCH_DIR = Path(__file__).resolve().parents[1] / "bench"
if str(BENCH_DIR) not in sys.path:
    sys.path.insert(0, str(BENCH_DIR))

import reader_bench  # noqa: E402


class ReaderBenchLogicTest(unittest.TestCase):
    def test_percentile_single_and_interpolated(self) -> None:
        self.assertEqual(reader_bench.percentile([42.126], 95.0), 42.13)
        self.assertEqual(reader_bench.percentile([10.0, 20.0, 30.0, 40.0, 50.0], 50.0), 30.0)
        self.assertEqual(reader_bench.percentile([10.0, 20.0, 30.0, 40.0, 50.0], 95.0), 48.0)

    def test_summarize_runs_computes_p50_p95_min_max(self) -> None:
        runs = [
            {"text_open_ms": 12.0, "peak_rss_mb": 45.0},
            {"text_open_ms": 18.0, "peak_rss_mb": 48.0},
            {"text_open_ms": 15.0, "peak_rss_mb": 46.0},
        ]
        summary = reader_bench.summarize_runs(runs)
        self.assertEqual(summary["text_open_ms"]["p50"], 15.0)
        self.assertEqual(summary["text_open_ms"]["min"], 12.0)
        self.assertEqual(summary["text_open_ms"]["max"], 18.0)
        self.assertEqual(summary["text_open_ms"]["samples"], 3.0)
        self.assertGreaterEqual(summary["text_open_ms"]["p95"], 15.0)

    def test_compare_summaries_flags_real_regression_and_ignores_tiny_noise(self) -> None:
        baseline = {
            "text_open_ms": {"p50": 50.0, "p95": 60.0, "min": 45.0, "max": 60.0, "samples": 5.0},
            "image_small_open_ms": {"p50": 1.0, "p95": 1.2, "min": 0.9, "max": 1.2, "samples": 5.0},
            "peak_rss_mb": {"p50": 80.0, "p95": 85.0, "min": 78.0, "max": 85.0, "samples": 5.0},
        }
        current = {
            # +15ms (+25%) -> real regression
            "text_open_ms": {"p50": 62.0, "p95": 75.0, "min": 58.0, "max": 75.0, "samples": 5.0},
            # +0.8ms (+66.7%) -> below 3ms noise floor, must NOT flag
            "image_small_open_ms": {"p50": 1.5, "p95": 2.0, "min": 1.4, "max": 2.0, "samples": 5.0},
            # +3MB (+3.5%) -> within both floors, must NOT flag
            "peak_rss_mb": {"p50": 82.0, "p95": 88.0, "min": 80.0, "max": 88.0, "samples": 5.0},
        }
        regs = reader_bench.compare_summaries(current, baseline, threshold_pct=10.0, min_delta_ms=3.0)
        self.assertEqual(len(regs), 1)
        self.assertEqual(regs[0]["metric"], "text_open_ms")
        self.assertEqual(regs[0]["delta"], 15.0)
        self.assertEqual(regs[0]["pct_change"], 25.0)

    def test_compare_summaries_flags_rss_regression_above_mb_floor(self) -> None:
        baseline = {"peak_rss_mb": {"p50": 60.0, "p95": 60.0, "min": 60.0, "max": 60.0, "samples": 3.0}}
        current = {"peak_rss_mb": {"p50": 72.0, "p95": 72.0, "min": 72.0, "max": 72.0, "samples": 3.0}}
        regs = reader_bench.compare_summaries(current, baseline, threshold_pct=10.0)
        self.assertEqual(len(regs), 1)
        self.assertEqual(regs[0]["metric"], "peak_rss_mb")

    def test_evaluate_comparison_fails_on_missing_baseline_metric(self) -> None:
        baseline = {
            "text_open_ms": {"p50": 1.2, "p95": 1.5},
            "text_search_full_scan_ms": {"p50": 40.0, "p95": 45.0},
        }
        current = {
            "text_open_ms": {"p50": 1.1, "p95": 1.4},
        }
        res = reader_bench.evaluate_comparison(current, baseline)
        self.assertFalse(res["ok"])
        self.assertEqual(res["missing_metrics"], ["text_search_full_scan_ms"])
        self.assertEqual(res["regressions"], [])

        relaxed = reader_bench.evaluate_comparison(current, baseline, allow_missing=True)
        self.assertTrue(relaxed["ok"])

    def test_evaluate_comparison_fails_on_skipped_metrics_and_empty_baseline(self) -> None:
        baseline = {"text_open_ms": {"p50": 1.2, "p95": 1.5}}
        current = {"text_open_ms": {"p50": 1.2, "p95": 1.5}}
        res = reader_bench.evaluate_comparison(
            current, baseline, skipped=["text_cancel_latency_ms (timeout)"]
        )
        self.assertFalse(res["ok"])
        self.assertEqual(res["skipped"], ["text_cancel_latency_ms (timeout)"])

        empty = reader_bench.evaluate_comparison(current, {})
        self.assertFalse(empty["ok"])
        self.assertTrue(empty["empty_baseline"])


if __name__ == "__main__":
    unittest.main()
