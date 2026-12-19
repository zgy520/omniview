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
import threading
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


class _Variant(ctypes.Structure):
    """16-byte VARIANT, enough for VT_I4 and VT_BSTR."""

    _fields_ = [
        ("vt", wintypes.USHORT),
        ("r1", wintypes.USHORT),
        ("r2", wintypes.USHORT),
        ("r3", wintypes.USHORT),
        ("ll", ctypes.c_ulonglong),
    ]


def _guid(text: str):
    import uuid

    return (ctypes.c_byte * 16).from_buffer_copy(uuid.UUID(text).bytes_le)


def _com_method(obj: ctypes.c_void_p, slot: int, *types):
    table = ctypes.cast(obj, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p))).contents
    return ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p, *types)(table[slot])


def _release(obj: ctypes.c_void_p | None) -> None:
    if obj:
        _com_method(obj, 2)(obj)


def _uia_new() -> ctypes.c_void_p:
    ole = ctypes.windll.ole32
    obj = ctypes.c_void_p()
    hr = ole.CoCreateInstance(
        ctypes.byref(_guid("ff48dba4-60ef-4201-aa87-54103eef594e")),
        None,
        1,
        ctypes.byref(_guid("30cbe57d-d9d0-452a-ab13-7ac5ac4825ee")),
        ctypes.byref(obj),
    )
    if hr < 0 or not obj:
        raise OSError(f"UIAutomation {hr & 0xFFFFFFFF:#x}")
    return obj


def _variant_i4(value: int) -> _Variant:
    variant = _Variant()
    variant.vt = 3
    variant.ll = value
    return variant


def _bstr(variant: _Variant) -> str | None:
    if variant.vt != 8 or not variant.ll:
        return None
    text = ctypes.wstring_at(variant.ll)
    ctypes.windll.oleaut32.SysFreeString(ctypes.c_void_p(variant.ll))
    return text


def _property(element: ctypes.c_void_p, property_id: int) -> _Variant:
    variant = _Variant()
    hr = _com_method(element, 10, ctypes.c_int, ctypes.POINTER(_Variant))(
        element, property_id, ctypes.byref(variant)
    )
    if hr < 0:
        raise OSError(f"UIA property {property_id} {hr & 0xFFFFFFFF:#x}")
    return variant


def _condition(uia: ctypes.c_void_p, control_type: int) -> ctypes.c_void_p:
    found = ctypes.c_void_p()
    hr = _com_method(uia, 23, ctypes.c_int, _Variant, ctypes.POINTER(ctypes.c_void_p))(
        uia, 30003, _variant_i4(control_type), ctypes.byref(found)
    )
    if hr < 0 or not found:
        raise OSError(f"UIA condition {hr & 0xFFFFFFFF:#x}")
    return found


def _find_control(uia: ctypes.c_void_p, hwnd: int, condition: ctypes.c_void_p) -> ctypes.c_void_p | None:
    element = ctypes.c_void_p()
    hr = _com_method(uia, 6, ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p))(
        uia, ctypes.c_void_p(hwnd), ctypes.byref(element)
    )
    if hr < 0 or not element:
        return None
    found = ctypes.c_void_p()
    try:
        hr = _com_method(
            element, 5, ctypes.c_int, ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)
        )(element, 4, condition, ctypes.byref(found))
    finally:
        _release(element)
    if hr < 0 or not found:
        return None
    return found


class _KeyInput(ctypes.Structure):
    _fields_ = [
        ("wVk", wintypes.WORD),
        ("wScan", wintypes.WORD),
        ("dwFlags", wintypes.DWORD),
        ("time", wintypes.DWORD),
        ("dwExtraInfo", ctypes.c_size_t),
    ]


class _MouseInput(ctypes.Structure):
    _fields_ = [
        ("dx", wintypes.LONG),
        ("dy", wintypes.LONG),
        ("mouseData", wintypes.DWORD),
        ("dwFlags", wintypes.DWORD),
        ("time", wintypes.DWORD),
        ("dwExtraInfo", ctypes.c_size_t),
    ]


class _InputUnion(ctypes.Union):
    _fields_ = [("ki", _KeyInput), ("mi", _MouseInput)]


class _Input(ctypes.Structure):
    _fields_ = [("type", wintypes.DWORD), ("u", _InputUnion)]


def _send_input(key: _KeyInput) -> None:
    item = _Input(type=1)
    item.u.ki = key
    ctypes.windll.user32.SendInput(1, ctypes.byref(item), ctypes.sizeof(item))


def _send_vk(vk: int, up: bool) -> None:
    _send_input(_KeyInput(vk, 0, 2 if up else 0, 0, 0))


def _send_unicode(char: str) -> None:
    for flags in (0x0004, 0x0004 | 0x0002):
        _send_input(_KeyInput(0, ord(char), flags, 0, 0))


def _focused_edit_value(uia: ctypes.c_void_p) -> str | None:
    element = ctypes.c_void_p()
    hr = _com_method(uia, 8, ctypes.POINTER(ctypes.c_void_p))(uia, ctypes.byref(element))
    if hr < 0 or not element:
        return None
    try:
        kind = _property(element, 30003)
        if kind.ll != 50004:
            return None
        return _bstr(_property(element, 30045))
    finally:
        _release(element)


def observe_boot02() -> None:
    """One passive helper for the no-debug homepage probe.

    Protocol on stdin, one command per line: ``watch <pid>``, ``keys``, ``stop``.
    Prints ``visible``, ``webview``, ``shortcut`` and ``char`` wall-clock milliseconds,
    or ``key_error``. No paths or window text.
    """
    print("ready", flush=True)
    ctypes.windll.ole32.CoInitializeEx(None, 2)
    uia = _uia_new()
    button = _condition(uia, 50000)
    pid: int | None = None
    try:
        for raw in sys.stdin:
            cmd = raw.strip()
            if cmd.startswith("watch "):
                pid = int(cmd.split()[1])
                deadline = time.perf_counter() + 30
                saw_window = False
                saw_webview = False
                while time.perf_counter() < deadline and not (saw_window and saw_webview):
                    if not saw_window and _find_visible_windows_for_pid(pid):
                        print(f"visible {time.time_ns() / 1_000_000}", flush=True)
                        saw_window = True
                    if not saw_webview and any(
                        name.lower() == "msedgewebview2.exe" for _, name in _descendant_pids(pid)
                    ):
                        print(f"webview {time.time_ns() / 1_000_000}", flush=True)
                        saw_webview = True
                    if not (saw_window and saw_webview):
                        time.sleep(0.002)
                if not saw_window:
                    print("visible timeout", flush=True)
                if not saw_webview:
                    print("webview timeout", flush=True)
            elif cmd == "keys":
                if pid is None:
                    print("key_error no-process", flush=True)
                    continue
                hwnds = _find_visible_windows_for_pid(pid)
                if not hwnds:
                    print("key_error no-window", flush=True)
                    continue
                user = ctypes.windll.user32
                user.SetForegroundWindow(wintypes.HWND(hwnds[0]))
                ready_deadline = time.perf_counter() + 8
                ready = False
                while time.perf_counter() < ready_deadline:
                    found = _find_control(uia, hwnds[0], button)
                    if found:
                        _release(found)
                        ready = True
                        break
                    time.sleep(0.02)
                if not ready:
                    print("key_error shell-not-exposed", flush=True)
                    continue
                _send_vk(0x11, False)
                _send_vk(0x4B, False)
                _send_vk(0x4B, True)
                _send_vk(0x11, True)
                print(f"shortcut {time.time_ns() / 1_000_000}", flush=True)
                opened = False
                open_deadline = time.perf_counter() + 2
                while time.perf_counter() < open_deadline:
                    if _focused_edit_value(uia) is not None:
                        opened = True
                        break
                    time.sleep(0.015)
                if not opened:
                    print("key_error palette-not-focused", flush=True)
                    continue
                _send_unicode("a")
                value_deadline = time.perf_counter() + 2
                accepted = False
                while time.perf_counter() < value_deadline:
                    if _focused_edit_value(uia) == "a":
                        print(f"char {time.time_ns() / 1_000_000}", flush=True)
                        accepted = True
                        break
                    time.sleep(0.015)
                if not accepted:
                    print("key_error char-not-accepted", flush=True)
                _send_vk(0x1B, False)
                _send_vk(0x1B, True)
            elif cmd == "stop":
                break
    finally:
        _release(button)
        _release(uia)


def _prepare_sampler_api(kernel, psapi) -> None:
    """Give handle-returning Win32 calls pointer-sized results. The default truncates them."""
    kernel.OpenProcess.restype = wintypes.HANDLE
    kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel.OpenThread.restype = wintypes.HANDLE
    kernel.OpenThread.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    kernel.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
    kernel.SuspendThread.restype = wintypes.DWORD
    kernel.SuspendThread.argtypes = [wintypes.HANDLE]
    kernel.ResumeThread.restype = wintypes.DWORD
    kernel.ResumeThread.argtypes = [wintypes.HANDLE]
    kernel.GetThreadContext.restype = wintypes.BOOL
    kernel.GetThreadContext.argtypes = [wintypes.HANDLE, ctypes.c_void_p]
    kernel.ReadProcessMemory.restype = wintypes.BOOL
    kernel.ReadProcessMemory.argtypes = [
        wintypes.HANDLE,
        ctypes.c_void_p,
        ctypes.c_void_p,
        ctypes.c_size_t,
        ctypes.POINTER(ctypes.c_size_t),
    ]
    kernel.CloseHandle.restype = wintypes.BOOL
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    psapi.EnumProcessModules.restype = wintypes.BOOL
    psapi.EnumProcessModules.argtypes = [
        wintypes.HANDLE,
        ctypes.POINTER(ctypes.c_void_p),
        wintypes.DWORD,
        ctypes.POINTER(wintypes.DWORD),
    ]
    psapi.GetModuleInformation.restype = wintypes.BOOL
    psapi.GetModuleInformation.argtypes = [
        wintypes.HANDLE,
        wintypes.HMODULE,
        ctypes.c_void_p,
        wintypes.DWORD,
    ]
    psapi.GetModuleBaseNameW.restype = wintypes.DWORD
    psapi.GetModuleBaseNameW.argtypes = [
        wintypes.HANDLE,
        wintypes.HMODULE,
        ctypes.c_wchar_p,
        wintypes.DWORD,
    ]


def sample_main_thread_until_stop() -> None:
    """Sample the lowest thread id of a pid until stdin says ``stop``.

    Prints one JSON object: sample count and module-name counts. No paths.
    """
    pid = int(sys.stdin.readline())
    kernel = ctypes.windll.kernel32
    psapi = ctypes.windll.psapi
    _prepare_sampler_api(kernel, psapi)
    process = kernel.OpenProcess(0x0410, False, pid)
    if not process:
        print(json.dumps({"error": "open-process"}), flush=True)
        return

    def modules() -> list[tuple[int, int, str]]:
        handles = (ctypes.c_void_p * 256)()
        needed = wintypes.DWORD()
        if not psapi.EnumProcessModules(process, handles, ctypes.sizeof(handles), ctypes.byref(needed)):
            return []
        count = min(needed.value // ctypes.sizeof(ctypes.c_void_p), 256)

        class _Info(ctypes.Structure):
            _fields_ = [
                ("base", ctypes.c_void_p),
                ("size", wintypes.DWORD),
                ("entry", ctypes.c_void_p),
            ]

        found = []
        for i in range(count):
            module = handles[i]
            if not module:
                continue
            info = _Info()
            if not psapi.GetModuleInformation(process, module, ctypes.byref(info), ctypes.sizeof(info)):
                continue
            name = ctypes.create_unicode_buffer(260)
            if not psapi.GetModuleBaseNameW(process, handles[i], name, 260):
                continue
            base = info.base or 0
            found.append((int(base), int(base) + int(info.size), name.value))
        return found

    def module_at(ranges: list[tuple[int, int, str]], address: int) -> str | None:
        for base, end, name in ranges:
            if base <= address < end:
                return name
        return None

    stop = threading.Event()

    def wait_stop() -> None:
        for line in sys.stdin:
            if line.strip() == "stop":
                break
        stop.set()

    threading.Thread(target=wait_stop, daemon=True).start()
    counts: dict[str, int] = {}
    samples = 0
    open_thread_failures = 0
    suspend_failures = 0
    context_failures = 0
    try:
        while not stop.is_set():
            try:
                ranges = modules()
            except (OSError, ctypes.ArgumentError) as exc:
                print(json.dumps({"error": type(exc).__name__, "samples": samples}), flush=True)
                return
            snap = kernel.CreateToolhelp32Snapshot(0x00000004, 0)
            thread_id = None
            if snap != wintypes.HANDLE(-1).value:

                class _Thread(ctypes.Structure):
                    _fields_ = [
                        ("size", wintypes.DWORD),
                        ("usage", wintypes.DWORD),
                        ("thread_id", wintypes.DWORD),
                        ("owner", wintypes.DWORD),
                        ("base_pri", wintypes.LONG),
                        ("delta_pri", wintypes.LONG),
                        ("flags", wintypes.DWORD),
                    ]

                entry = _Thread()
                entry.size = ctypes.sizeof(_Thread)
                if kernel.Thread32First(snap, ctypes.byref(entry)):
                    while True:
                        if entry.owner == pid and (thread_id is None or entry.thread_id < thread_id):
                            thread_id = int(entry.thread_id)
                        if not kernel.Thread32Next(snap, ctypes.byref(entry)):
                            break
                kernel.CloseHandle(snap)
            if thread_id is not None:
                thread = kernel.OpenThread(0x005A, False, thread_id)
                if not thread:
                    open_thread_failures += 1
                else:
                    try:
                        if kernel.SuspendThread(thread) == 0xFFFFFFFF:
                            suspend_failures += 1
                        else:
                            buf = ctypes.create_string_buffer(1232 + 16)
                            addr = ctypes.addressof(buf) + 16
                            addr -= addr % 16
                            ctypes.c_uint32.from_address(addr + 0x30).value = 0x100001
                            if not kernel.GetThreadContext(thread, ctypes.c_void_p(addr)):
                                context_failures += 1
                            else:
                                rip = ctypes.c_uint64.from_address(addr + 0xF8).value
                                rsp = ctypes.c_uint64.from_address(addr + 0x98).value
                                names = []
                                top = module_at(ranges, rip)
                                if top:
                                    names.append(top)
                                raw = ctypes.create_string_buffer(24 * 8)
                                read = ctypes.c_size_t()
                                if kernel.ReadProcessMemory(
                                    process, ctypes.c_void_p(rsp), raw, ctypes.sizeof(raw), ctypes.byref(read)
                                ):
                                    for i in range(read.value // 8):
                                        slot = ctypes.c_uint64.from_buffer(raw, i * 8).value
                                        name = module_at(ranges, slot)
                                        if name and (not names or names[-1] != name):
                                            names.append(name)
                                interesting = next(
                                    (n for n in names if n.lower() not in {"ntdll.dll", "kernel32.dll", "kernelbase.dll"}),
                                    names[0] if names else None,
                                )
                                if interesting:
                                    counts[interesting] = counts.get(interesting, 0) + 1
                                    samples += 1
                            kernel.ResumeThread(thread)
                    finally:
                        kernel.CloseHandle(thread)
            time.sleep(0.015)
    finally:
        kernel.CloseHandle(process)
    print(
        json.dumps(
            {
                "samples": samples,
                "modules": counts,
                "open_thread_failures": open_thread_failures,
                "suspend_failures": suspend_failures,
                "context_failures": context_failures,
            },
            sort_keys=True,
        ),
        flush=True,
    )


if __name__ == "__main__":
    raise SystemExit(main())
