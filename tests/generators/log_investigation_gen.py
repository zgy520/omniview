"""Reproducible large-log investigation fixture (not the private 1C sample).

Run with --rows 6500000 for a multi-million-line native desktop smoke test.
The adjacent JSON manifest lists independently known original line numbers.
Uses only the Python standard library; generated log files are not committed.
"""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
from pathlib import Path

ORDER = "QA-OMNIVIEW-4711"
PAYMENT = "QA-PAY-88A"
AMOUNT = 65600
BASE = dt.datetime(2026, 12, 3, 8, tzinfo=dt.timezone.utc)
SERVICES = ("gateway", "search", "inventory", "payment", "order")


def generate(path: Path, rows: int = 100_000, seed: int = 4711) -> dict[str, object]:
    """Stream a deterministic, precisely known workload, returning expected evidence."""
    if rows < 1000:
        raise ValueError("rows must be at least 1000")
    path.parent.mkdir(parents=True, exist_ok=True)
    reconciled = rows // 2
    # The first context expansion ±5 cannot see this record. One downward page can.
    captured = reconciled + 17
    paid = rows * 3 // 4
    timeout = rows // 3
    last = rows - max(200, rows // 100)
    oversize = rows // 4
    delayed = rows // 5
    hit_events = {
        timeout: ("ERROR", "payment", "provider.timeout"),
        reconciled: ("INFO", "payment", "payment.reconciled"),
        captured: ("INFO", "payment", "payment.captured"),
        paid: ("INFO", "order", "order.paid"),
        last: ("INFO", "payment", "payment.receipt"),
    }
    marker_timestamps: dict[str, str] = {}
    hit_lines: list[int] = []
    digest = hashlib.sha256()
    size = 0
    level_counts: dict[str, int] = {"INFO": 0, "WARN": 0, "ERROR": 0, "STACK": 0}
    with path.open("wb", buffering=1024 * 1024) as out:
        for line_no in range(1, rows + 1):
            # Out-of-order record outside the adjacent timestamp range.
            logical_no = rows * 2 if line_no == delayed else line_no
            instant = BASE + dt.timedelta(milliseconds=logical_no * 37)
            ts = instant.strftime("%Y-%m-%d %H:%M:%S.") + f"{instant.microsecond // 1000:03d}"
            if line_no in (timeout + 1, timeout + 2):
                text = f"    at qa.payment.Provider.capture(Provider.java:{line_no % 1000})"
                level = "STACK"
            elif line_no in hit_events:
                level, service, event = hit_events[line_no]
                # Search hit is intentionally beyond an ordinary viewport.
                padding = "payload=" + ("ab" * 840)
                text = (
                    f"{ts} {level} service={service} event={event} {padding} "
                    f"orderId={ORDER} payId={PAYMENT} amount_fen={AMOUNT} "
                    f"provider_state={'SUCCESS' if level == 'INFO' else 'TIMEOUT'} timeout_ms=3000 中文排障"
                )
                hit_lines.append(line_no)
                marker_timestamps[event] = ts
            elif line_no == oversize:
                # A complete-line read capped at 512 KiB must never claim complete evidence.
                level = "WARN"
                text = f'{ts} WARN service=qa event=oversize traceId=QA-LONG payload=' + "x" * (600 * 1024) + " endMarker=QA-TAIL"
            else:
                service = SERVICES[(line_no + seed) % len(SERVICES)]
                burst = rows // 3 - 100 <= line_no <= rows // 3 + 100
                level = "ERROR" if burst and line_no % 3 == 0 else "WARN" if line_no % 13 == 0 else "INFO"
                event = "provider.timeout" if level == "ERROR" else "request.complete"
                text = (
                    f"{ts} {level} service={service} event={event} "
                    f"traceId=T{seed:08x}{line_no:012x} orderId=OTHER-{line_no:012d} "
                    f"latency_ms={(line_no * 17 + seed) % 2000} region=qa-cn "
                    f"route=/api/v2/orders/detail payload={'z' * 88} 请求完成"
                )
            raw = (text + "\n").encode("utf-8")
            out.write(raw)
            digest.update(raw)
            size += len(raw)
            level_counts[level] += 1
    return {
        "fixture": "log-investigation-v1",
        "encoding": "UTF-8",
        "line_numbers": "one_based",
        "seed": seed,
        "rows": rows,
        "bytes": size,
        "sha256": digest.hexdigest(),
        "order_id": ORDER,
        "payment_id": PAYMENT,
        "amount_fen": AMOUNT,
        "order_hit_lines": hit_lines,
        "last_two_order_matches": hit_lines[-2:],
        "order_matches_in_last_100_physical_lines": 0,
        "reconciled_line": reconciled,
        "capture_line": captured,
        "paid_line": paid,
        "timeout_line": timeout,
        "timeout_stack_lines": [timeout + 1, timeout + 2],
        "oversize_line": oversize,
        "out_of_order_line": delayed,
        "event_timestamps": marker_timestamps,
        "physical_level_counts": level_counts,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, default=Path("tests/.generated/text/log-investigation.log"))
    parser.add_argument("--rows", type=int, default=100_000)
    parser.add_argument("--seed", type=int, default=4711)
    args = parser.parse_args()
    result = generate(args.out, args.rows, args.seed)
    manifest = args.out.with_suffix(".manifest.json")
    manifest.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"log": str(args.out), "manifest": str(manifest), **result}, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
