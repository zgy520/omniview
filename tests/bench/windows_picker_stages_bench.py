"""Windows native picker stage probe for the BOOT-03 P0 investigation.

Launches a Release ``omniview-desktop.exe`` with ``OMNIVIEW_PICKER_TRACE=1`` and an
isolated temporary profile, foregrounds the main window, sends ``Ctrl+O``, and cancels
the native dialog with Escape once it appears. The shell prints one JSON trace line on
stderr after the picker returns (see ``apps/desktop/src-tauri/src/picker_trace.rs``);
this driver correlates it with its own key-down wall-clock time and reports the stage
breakdown for each run plus P50/P95 over all runs.

Stages (all elapsed ms, anchored at the shell's ``started_unix_ms``):
  keydown          frontend shortcut received (driver wall-clock, absolute anchor)
  command_entry    Rust command began
  blocking_start   tokio blocking pool thread began
  plugin_call      right before tauri-plugin-dialog blocking_pick_files
  dialog_created   first native ``#32770`` window of this process
  dialog_visible   that window became visible
  dialog_foreground that window reached the foreground (usable proxy; "editable" is
                    confirmed separately via UI Automation in the acceptance run)
  plugin_return    blocking_pick_files returned
  command_done     command finished

Pure Python stdlib + Win32 ctypes; dev/QA tool only (never packaged). The key-down to
command-entry gap is measured by comparing the driver's wall clock against the shell's
``started_unix_ms`` anchor; both use the same machine clock so drift is negligible.
"""

from __future__ import annotations

import argparse
import ctypes
from ctypes import wintypes
import json
import math
import os
import platform
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
OUT_DIR = ROOT / "tests" / ".generated" / "bench"
DEFAULT_EXE = ROOT / "target" / "release" / "omniview-desktop.exe"

# Win32 constants.
INPUT_KEYBOARD = 1
KEYEVENTF_KEYUP = 0x0002
VK_CONTROL = 0x11
VK_O = 0x4F
VK_ESCAPE = 0x1B
SW_RESTORE = 9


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


class KEYBDINPUT(ctypes.Structure):
    _fields_ = [
        ("wVk", wintypes.WORD),
        ("wScan", wintypes.WORD),
        ("dwFlags", wintypes.DWORD),
        ("time", wintypes.DWORD),
        ("dwExtraInfo", ctypes.c_size_t),
    ]


class INPUTUNION(ctypes.Union):
    _fields_ = [("ki", KEYBDINPUT), ("padding", ctypes.c_byte * 24)]


class INPUT(ctypes.Structure):
    _fields_ = [("type", wintypes.DWORD), ("union", INPUTUNION)]


def _send_input(vk: int, keyup: bool = False) -> None:
    user32 = ctypes.windll.user32
    flags = KEYEVENTF_KEYUP if keyup else 0
    entry = INPUT(type=INPUT_KEYBOARD, union=INPUTUNION(ki=KEYBDINPUT(vk, 0, flags, 0, 0)))
    user32.SendInput(1, ctypes.byref(entry), ctypes.sizeof(INPUT))


def _find_visible_windows_for_pid(pid: int) -> list[int]:
    user32 = ctypes.windll.user32
    found: list[int] = []

    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def enum_cb(hwnd: int, _lparam: int) -> bool:
        if not user32.IsWindowVisible(hwnd):
            return True
        win_pid = wintypes.DWORD(0)
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(win_pid))
        if win_pid.value == pid:
            rect = wintypes.RECT()
            if user32.GetWindowRect(hwnd, ctypes.byref(rect)):
                if (rect.right - rect.left) > 100 and (rect.bottom - rect.top) > 100:
                    found.append(hwnd)
        return True

    user32.EnumWindows(enum_cb, 0)
    return found


def _observe_dialog(pid: int, deadline: float) -> dict[str, float]:
    """Polls for the native ``#32770`` dialog of `pid`, returning wall-clock ms per stage."""
    user32 = ctypes.windll.user32
    state = {"created": None, "visible": None, "foreground": None}

    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def enum_cb(hwnd: int, _lparam: int) -> bool:
        class_buf = ctypes.create_unicode_buffer(32)
        user32.GetClassNameW(hwnd, class_buf, len(class_buf))
        if class_buf.value != "#32770":
            return True
        win_pid = wintypes.DWORD(0)
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(win_pid))
        if win_pid.value != pid:
            return True
        now = time.time_ns() / 1_000_000
        if state["created"] is None:
            state["created"] = now
        if user32.IsWindowVisible(hwnd) and state["visible"] is None:
            state["visible"] = now
        if user32.GetForegroundWindow() == hwnd and state["foreground"] is None:
            state["foreground"] = now
        return True

    while time.time_ns() / 1_000_000 < deadline:
        user32.EnumWindows(enum_cb, 0)
        if state["foreground"] is not None:
            break
        time.sleep(0.002)
    return {k: (v if v is not None else 0.0) for k, v in state.items()}


def _read_stderr_line(proc: subprocess.Popen, timeout_s: float) -> str | None:
    result: list[str | None] = [None]

    def reader() -> None:
        line = proc.stderr.readline()  # type: ignore[union-attr]
        result[0] = line.decode("utf-8", "replace").strip() if line else None

    thread = threading.Thread(target=reader, daemon=True)
    thread.start()
    thread.join(timeout_s)
    return result[0]


def run_once(exe: Path, timeout_s: float) -> dict[str, Any]:
    tmp_profile = Path(tempfile.mkdtemp(prefix="omniview_picker_"))
    env = os.environ.copy()
    env["APPDATA"] = str(tmp_profile / "roaming")
    env["LOCALAPPDATA"] = str(tmp_profile / "local")
    env["OMNIVIEW_PICKER_TRACE"] = "1"
    (tmp_profile / "roaming").mkdir(parents=True, exist_ok=True)
    (tmp_profile / "local").mkdir(parents=True, exist_ok=True)

    proc = subprocess.Popen(
        [str(exe)],
        cwd=exe.parent,
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
    )
    try:
        t0 = time.perf_counter()
        deadline = t0 + timeout_s
        main_hwnd = 0
        while time.perf_counter() < deadline:
            if proc.poll() is not None:
                raise RuntimeError(f"Desktop process exited early with code {proc.returncode}")
            visible = _find_visible_windows_for_pid(proc.pid)
            if visible:
                main_hwnd = visible[0]
                break
            time.sleep(0.005)
        if not main_hwnd:
            raise RuntimeError(f"Timed out after {timeout_s:.1f}s waiting for the main window.")

        user32 = ctypes.windll.user32
        user32.ShowWindow(wintypes.HWND(main_hwnd), SW_RESTORE)
        user32.SetForegroundWindow(wintypes.HWND(main_hwnd))
        time.sleep(0.15)

        keydown_ms = time.time_ns() / 1_000_000
        _send_input(VK_CONTROL)
        _send_input(VK_O)
        _send_input(VK_O, keyup=True)
        _send_input(VK_CONTROL, keyup=True)

        dialog = _observe_dialog(proc.pid, deadline)
        if not dialog["created"]:
            raise RuntimeError("The native dialog window never appeared.")

        # Cancel the dialog so `pick_file_uris` returns and the shell prints its trace.
        _send_input(VK_ESCAPE)

        trace_line = _read_stderr_line(proc, timeout_s=15.0)
        trace: dict[str, Any] | None = None
        if trace_line:
            try:
                body = json.loads(trace_line)
                trace = body.get("omniview_picker_trace")
            except json.JSONDecodeError:
                trace = None

        stages: dict[str, Any] = {
            "keydown_ms": keydown_ms,
            "driver_created_ms": dialog["created"],
            "driver_visible_ms": dialog["visible"],
            "driver_foreground_ms": dialog["foreground"],
        }
        if trace:
            stages["started_unix_ms"] = trace["started_unix_ms"]
            stages["keydown_to_command_ms"] = round(keydown_ms - trace["started_unix_ms"], 2)
            for name, ms in trace.get("stages_ms", []):
                stages[name] = ms
            stages["stages_present"] = True
        else:
            stages["stages_present"] = False
        return stages
    finally:
        subprocess.run(
            ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        )
        try:
            proc.wait(timeout=3.0)
        except subprocess.TimeoutExpired:
            pass
        shutil.rmtree(tmp_profile, ignore_errors=True)


def main() -> int:
    if sys.platform != "win32":
        sys.exit("windows_picker_stages_bench.py is Windows-only.")

    parser = argparse.ArgumentParser(description="Measure OmniView native picker stage latency.")
    parser.add_argument("--exe", type=Path, default=DEFAULT_EXE, help="Path to Release omniview-desktop.exe")
    parser.add_argument("--runs", type=int, default=10, help="Number of fresh launch runs (default: 10)")
    parser.add_argument("--timeout-seconds", type=float, default=15.0, help="Main window timeout (default: 15.0)")
    args = parser.parse_args()

    if not args.exe.is_file():
        sys.exit(f"Desktop executable not found: {args.exe}")

    samples: list[dict[str, Any]] = []
    for i in range(max(1, args.runs)):
        try:
            sample = run_once(args.exe, timeout_s=args.timeout_seconds)
        except RuntimeError as err:
            print(f"  Run {i + 1}/{args.runs}: FAILED — {err}")
            if not samples:
                print("First run failed; check the QA build and an interactive Windows desktop.")
                return 1
            continue
        samples.append(sample)
        print(
            f"  Run {i + 1}/{args.runs}: "
            f"keydown->command={sample.get('keydown_to_command_ms')} ms | "
            f"visible={sample.get('dialog_visible')} ms | "
            f"foreground={sample.get('dialog_foreground')} ms"
        )

    if not samples:
        sys.exit("No successful runs.")

    summary: dict[str, Any] = {}
    for key in ("keydown_to_command_ms", "dialog_created", "dialog_visible", "dialog_foreground",
                "blocking_start", "plugin_call", "plugin_return", "converted", "command_done"):
        values = [float(s[key]) for s in samples if key in s]
        if values:
            summary[key] = {
                "p50": percentile(values, 50.0),
                "p95": percentile(values, 95.0),
                "min": round(min(values), 2),
                "max": round(max(values), 2),
            }

    print("\n=== Native Picker Stage Summary (P50/P95, ms) ===")
    for key, stats in summary.items():
        print(f"  {key:24s} P50 {stats['p50']:>8.2f} | P95 {stats['p95']:>8.2f}")

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    out_path = OUT_DIR / "picker_stages.json"
    out_path.write_text(
        json.dumps(
            {
                "timestamp_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "exe": str(args.exe),
                "platform": {
                    "system": platform.system(),
                    "release": platform.release(),
                    "machine": platform.machine(),
                    "cpu_count": os.cpu_count(),
                },
                "runs": samples,
                "summary": summary,
            },
            indent=2,
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )
    print(f"  Saved report -> {out_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
