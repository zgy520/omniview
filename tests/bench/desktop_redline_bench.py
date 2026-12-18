"""Windows desktop shell red-line benchmark: cold-start (< 300 ms) and idle RSS (< 70 MB).

Launches the compiled Release `omniview-desktop.exe` binary directly in fresh runs
with an isolated temporary LOCALAPPDATA/APPDATA profile, measures:
  - `cold_start_window_ms`: process spawn -> first visible top-level window
  - `main_rss_mb`: main `omniview-desktop.exe` Working Set after idle settle
  - `main_private_mb`: main process Private Bytes (`PagefileUsage`) after idle settle
  - `webview_rss_mb`: sum of Working Sets of child WebView2 (`msedgewebview2.exe`) processes
  - `total_tree_rss_mb`: `main_rss_mb + webview_rss_mb`

Pure Python stdlib + Win32 ctypes; dev/QA tool only (not packaged).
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
import time
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
OUT_DIR = ROOT / "tests" / ".generated" / "bench"
DEFAULT_EXE = ROOT / "target" / "release" / "omniview-desktop.exe"

COLD_START_REDLINE_MS = 300.0
IDLE_RSS_REDLINE_MB = 70.0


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


def observe_qa_windows() -> None:
    """Passively timestamp the isolated startup probe's own child PIDs. Never launch or kill."""
    print("ready", flush=True)
    for line in sys.stdin:
        pid = int(line)
        deadline = time.perf_counter() + 15
        while time.perf_counter() < deadline:
            if _find_visible_windows_for_pid(pid):
                print(time.time_ns() / 1_000_000, flush=True)
                break
            time.sleep(0.002)
        else:
            print("timeout", flush=True)


def _process_memory_mb(pid: int) -> tuple[float, float] | None:
    PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
    PROCESS_VM_READ = 0x0010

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

    kernel32 = ctypes.windll.kernel32
    handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, False, pid)
    if not handle:
        handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    if not handle:
        return None
    try:
        counters = PROCESS_MEMORY_COUNTERS()
        counters.cb = ctypes.sizeof(PROCESS_MEMORY_COUNTERS)
        fn = getattr(kernel32, "K32GetProcessMemoryInfo", None)
        if fn is None:
            fn = ctypes.windll.psapi.GetProcessMemoryInfo
        ok = fn(wintypes.HANDLE(handle), ctypes.byref(counters), counters.cb)
        if not ok:
            return None
        ws_mb = round(counters.WorkingSetSize / (1024.0 * 1024.0), 2)
        priv_mb = round(counters.PagefileUsage / (1024.0 * 1024.0), 2)
        return ws_mb, priv_mb
    finally:
        kernel32.CloseHandle(handle)


def _descendant_pids(root_pid: int) -> list[tuple[int, str]]:
    TH32CS_SNAPPROCESS = 0x00000002

    class PROCESSENTRY32W(ctypes.Structure):
        _fields_ = [
            ("dwSize", wintypes.DWORD),
            ("cntUsage", wintypes.DWORD),
            ("th32ProcessID", wintypes.DWORD),
            ("th32DefaultHeapID", ctypes.c_size_t),
            ("th32ModuleID", wintypes.DWORD),
            ("cntThreads", wintypes.DWORD),
            ("th32ParentProcessID", wintypes.DWORD),
            ("pcPriClassBase", wintypes.LONG),
            ("dwFlags", wintypes.DWORD),
            ("szExeFile", wintypes.WCHAR * 260),
        ]

    kernel32 = ctypes.windll.kernel32
    snap = kernel32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
    if snap == wintypes.HANDLE(-1).value:
        return []
    children_map: dict[int, list[tuple[int, str]]] = {}
    try:
        entry = PROCESSENTRY32W()
        entry.dwSize = ctypes.sizeof(PROCESSENTRY32W)
        if kernel32.Process32FirstW(snap, ctypes.byref(entry)):
            while True:
                children_map.setdefault(entry.th32ParentProcessID, []).append(
                    (entry.th32ProcessID, entry.szExeFile)
                )
                if not kernel32.Process32NextW(snap, ctypes.byref(entry)):
                    break
    finally:
        kernel32.CloseHandle(snap)

    descendants: list[tuple[int, str]] = []
    queue = [root_pid]
    seen = {root_pid}
    while queue:
        cur = queue.pop(0)
        for child_pid, name in children_map.get(cur, []):
            if child_pid not in seen:
                seen.add(child_pid)
                descendants.append((child_pid, name))
                queue.append(child_pid)
    return descendants


def _find_running_exe_pids(exe_name: str) -> list[int]:
    TH32CS_SNAPPROCESS = 0x00000002

    class PROCESSENTRY32W(ctypes.Structure):
        _fields_ = [
            ("dwSize", wintypes.DWORD),
            ("cntUsage", wintypes.DWORD),
            ("th32ProcessID", wintypes.DWORD),
            ("th32DefaultHeapID", ctypes.c_size_t),
            ("th32ModuleID", wintypes.DWORD),
            ("cntThreads", wintypes.DWORD),
            ("th32ParentProcessID", wintypes.DWORD),
            ("pcPriClassBase", wintypes.LONG),
            ("dwFlags", wintypes.DWORD),
            ("szExeFile", wintypes.WCHAR * 260),
        ]

    kernel32 = ctypes.windll.kernel32
    snap = kernel32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
    if snap == wintypes.HANDLE(-1).value:
        return []
    target = exe_name.lower()
    pids: list[int] = []
    try:
        entry = PROCESSENTRY32W()
        entry.dwSize = ctypes.sizeof(PROCESSENTRY32W)
        if kernel32.Process32FirstW(snap, ctypes.byref(entry)):
            while True:
                if entry.szExeFile.lower() == target:
                    pids.append(int(entry.th32ProcessID))
                if not kernel32.Process32NextW(snap, ctypes.byref(entry)):
                    break
    finally:
        kernel32.CloseHandle(snap)
    return pids


def _kill_process_tree(pid: int) -> None:
    subprocess.run(
        ["taskkill", "/PID", str(pid), "/T", "/F"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=False,
    )


def run_once(exe: Path, settle_s: float, timeout_s: float) -> dict[str, Any]:
    tmp_profile = Path(tempfile.mkdtemp(prefix="omniview_redline_"))
    env = os.environ.copy()
    env["APPDATA"] = str(tmp_profile / "roaming")
    env["LOCALAPPDATA"] = str(tmp_profile / "local")
    (tmp_profile / "roaming").mkdir(parents=True, exist_ok=True)
    (tmp_profile / "local").mkdir(parents=True, exist_ok=True)

    t0 = time.perf_counter()
    proc = subprocess.Popen(
        [str(exe)],
        cwd=exe.parent,
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        window_ms: float | None = None
        hwnds: list[int] = []
        deadline = t0 + timeout_s
        while time.perf_counter() < deadline:
            if proc.poll() is not None:
                raise RuntimeError(f"Desktop process exited early with code {proc.returncode}")
            hwnds = _find_visible_windows_for_pid(proc.pid)
            if hwnds:
                window_ms = round((time.perf_counter() - t0) * 1000.0, 2)
                break
            time.sleep(0.002)

        if window_ms is None:
            raise RuntimeError(f"Timed out after {timeout_s:.1f}s waiting for a visible main window.")

        time.sleep(max(0.5, settle_s))
        main_mem = _process_memory_mb(proc.pid)
        if main_mem is None:
            raise RuntimeError("Failed to query main process memory counters.")
        main_rss_mb, main_private_mb = main_mem

        descendants = _descendant_pids(proc.pid)
        webview_rss_mb = 0.0
        webview_procs = 0
        other_child_rss_mb = 0.0
        for cpid, cname in descendants:
            cmem = _process_memory_mb(cpid)
            if cmem is None:
                continue
            if "webview" in cname.lower():
                webview_rss_mb += cmem[0]
                webview_procs += 1
            else:
                other_child_rss_mb += cmem[0]

        webview_rss_mb = round(webview_rss_mb, 2)
        other_child_rss_mb = round(other_child_rss_mb, 2)
        total_tree_rss_mb = round(main_rss_mb + webview_rss_mb + other_child_rss_mb, 2)
        return {
            "cold_start_window_ms": window_ms,
            "main_rss_mb": main_rss_mb,
            "main_private_mb": main_private_mb,
            "webview_rss_mb": webview_rss_mb,
            "webview_procs": webview_procs,
            "other_child_rss_mb": other_child_rss_mb,
            "total_tree_rss_mb": total_tree_rss_mb,
        }
    finally:
        _kill_process_tree(proc.pid)
        try:
            proc.wait(timeout=3.0)
        except subprocess.TimeoutExpired:
            pass
        shutil.rmtree(tmp_profile, ignore_errors=True)


def main() -> int:
    if sys.platform != "win32":
        sys.exit("desktop_redline_bench.py is Windows-only.")

    parser = argparse.ArgumentParser(description="Measure OmniView Windows desktop cold-start and idle RSS.")
    parser.add_argument("--exe", type=Path, default=DEFAULT_EXE, help="Path to Release omniview-desktop.exe")
    parser.add_argument("--build", action="store_true", help="Build frontend + Release omniview-desktop before measuring")
    parser.add_argument("--runs", type=int, default=3, help="Number of fresh launch runs (default: 3)")
    parser.add_argument("--settle-seconds", type=float, default=3.0, help="Idle settle seconds before sampling RSS (default: 3.0)")
    parser.add_argument("--timeout-seconds", type=float, default=15.0, help="Window appearance timeout (default: 15.0)")
    args = parser.parse_args()

    if args.build or not args.exe.is_file():
        print("Building frontend production bundle ...")
        subprocess.run(["pnpm", "--dir", str(ROOT / "apps" / "desktop"), "build"], cwd=ROOT, check=True, shell=True)
        print("Building Release omniview-desktop binary ...")
        subprocess.run(
            ["cargo", "build", "--manifest-path", str(ROOT / "Cargo.toml"), "-p", "omniview-desktop", "--release"],
            cwd=ROOT,
            check=True,
        )

    if not args.exe.is_file():
        sys.exit(f"Desktop executable not found: {args.exe}")

    running = _find_running_exe_pids(args.exe.name)
    if running:
        sys.exit(
            f"Cannot benchmark cold start while {args.exe.name} is already running (PID(s): {running}).\n"
            "OmniView uses tauri-plugin-single-instance, so launching a second copy forwards to the active "
            "instance and exits immediately with code 0. Please quit the running OmniView app (including tray) and retry."
        )

    samples: list[dict[str, Any]] = []
    for i in range(max(1, args.runs)):
        sample = run_once(args.exe, settle_s=args.settle_seconds, timeout_s=args.timeout_seconds)
        samples.append(sample)
        print(
            f"  Run {i + 1}/{args.runs}: window={sample['cold_start_window_ms']:.2f} ms | "
            f"main_rss={sample['main_rss_mb']:.2f} MiB | webview_rss={sample['webview_rss_mb']:.2f} MiB "
            f"({sample['webview_procs']} procs) | tree_total={sample['total_tree_rss_mb']:.2f} MiB"
        )

    summary = {}
    for key in ("cold_start_window_ms", "main_rss_mb", "main_private_mb", "webview_rss_mb", "total_tree_rss_mb"):
        vals = [float(s[key]) for s in samples]
        summary[key] = {
            "p50": percentile(vals, 50.0),
            "p95": percentile(vals, 95.0),
            "min": round(min(vals), 2),
            "max": round(max(vals), 2),
        }

    print("\n=== OmniView Desktop Red-Line Summary (Release, Windows x64) ===")
    print(f"  Cold start -> visible window : P50 {summary['cold_start_window_ms']['p50']:.2f} ms (redline < {COLD_START_REDLINE_MS:.0f} ms)")
    print(f"  Idle RSS (main Rust shell)   : P50 {summary['main_rss_mb']['p50']:.2f} MiB (redline < {IDLE_RSS_REDLINE_MB:.0f} MiB)")
    print(f"  Idle RSS (WebView2 children) : P50 {summary['webview_rss_mb']['p50']:.2f} MiB")
    print(f"  Idle RSS (full process tree) : P50 {summary['total_tree_rss_mb']['p50']:.2f} MiB")

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    out_path = OUT_DIR / "desktop_redline.json"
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
