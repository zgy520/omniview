"""Measure a new native-home process until it accepts a posted key.

The headline is wall-clock time from just before CreateProcess until the
`native_home_key` stderr line is read. That includes everything before main
and a little pipe delay. `elapsed_ms` is the same instant inside the process.

This script never uses `taskkill /IM`. It refuses to kill a process whose
image is `target/release/omniview-desktop.exe`. The QA identifier is baked
into the boot02 executable; do not pass `--config` at runtime.
"""

from __future__ import annotations

import argparse
import ctypes
from ctypes import wintypes
import json
import math
import os
import platform
import queue
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_EXE = ROOT / "target" / "boot02" / "release" / "omniview-desktop.exe"
QA_DIR_NAME = "com.omniview.boot02.qa"
HOME_CLASS = "OmniViewHome"
WM_KEYDOWN = 0x0100
VK_A = 0x41
TIMEOUT_S = 8.0

user32 = ctypes.windll.user32
kernel32 = ctypes.windll.kernel32

user32.EnumWindows.argtypes = [
    ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM),
    wintypes.LPARAM,
]
user32.EnumWindows.restype = wintypes.BOOL
user32.GetClassNameW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
user32.GetClassNameW.restype = ctypes.c_int
user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
user32.GetWindowThreadProcessId.restype = wintypes.DWORD
user32.IsWindowVisible.argtypes = [wintypes.HWND]
user32.IsWindowVisible.restype = wintypes.BOOL
user32.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, ctypes.c_size_t, ctypes.c_ssize_t]
user32.PostMessageW.restype = wintypes.BOOL

kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
kernel32.OpenProcess.restype = wintypes.HANDLE
kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
kernel32.CloseHandle.restype = wintypes.BOOL
kernel32.QueryFullProcessImageNameW.argtypes = [
    wintypes.HANDLE,
    wintypes.DWORD,
    wintypes.LPWSTR,
    ctypes.POINTER(wintypes.DWORD),
]
kernel32.QueryFullProcessImageNameW.restype = wintypes.BOOL
kernel32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
kernel32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE


def percentile(values: list[float], pct: float) -> float:
    """Same rank as tests/bench/desktop_startup_bench.mjs."""
    ordered = sorted(values)
    if len(ordered) == 1:
        return ordered[0]
    rank = (pct / 100.0) * (len(ordered) - 1)
    lo = math.floor(rank)
    hi = math.ceil(rank)
    return round(ordered[lo] + (ordered[hi] - ordered[lo]) * (rank - lo), 2)


def is_user_release(path: Path) -> bool:
    parts = [part.lower() for part in path.parts]
    return (
        len(parts) >= 3
        and parts[-3] == "target"
        and parts[-2] == "release"
        and parts[-1] == "omniview-desktop.exe"
    )


def image_path(pid: int) -> Path | None:
    process = kernel32.OpenProcess(0x1000, False, pid)
    if not process:
        return None
    try:
        size = wintypes.DWORD(32768)
        buffer = ctypes.create_unicode_buffer(size.value)
        if not kernel32.QueryFullProcessImageNameW(process, 0, buffer, ctypes.byref(size)):
            return None
        return Path(buffer.value)
    finally:
        kernel32.CloseHandle(process)


def kill_tree(pid: int, expected_exe: Path) -> None:
    image = image_path(pid)
    if image is None:
        return
    if is_user_release(image):
        raise SystemExit(f"refuse to kill the installed release build, pid {pid}")
    if image.resolve() != expected_exe.resolve():
        raise SystemExit(f"refuse to kill pid {pid}; image is {image}")
    subprocess.run(
        ["taskkill", "/PID", str(pid), "/T", "/F"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=False,
    )
    deadline = time.perf_counter() + 2.0
    while time.perf_counter() < deadline and image_path(pid) is not None:
        time.sleep(0.05)


def pids_for_exe(exe: Path) -> list[int]:
    class ProcessEntry(ctypes.Structure):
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

    snap = kernel32.CreateToolhelp32Snapshot(0x00000002, 0)
    if snap == wintypes.HANDLE(-1).value:
        return []
    expected = str(exe.resolve()).lower()
    found: list[int] = []
    try:
        entry = ProcessEntry()
        entry.dwSize = ctypes.sizeof(ProcessEntry)
        first = kernel32.Process32FirstW
        next_entry = kernel32.Process32NextW
        first.argtypes = [wintypes.HANDLE, ctypes.POINTER(ProcessEntry)]
        next_entry.argtypes = [wintypes.HANDLE, ctypes.POINTER(ProcessEntry)]
        first.restype = wintypes.BOOL
        next_entry.restype = wintypes.BOOL
        if not first(snap, ctypes.byref(entry)):
            return []
        while True:
            if entry.szExeFile.lower() == "omniview-desktop.exe":
                image = image_path(int(entry.th32ProcessID))
                if image is not None and str(image.resolve()).lower() == expected:
                    found.append(int(entry.th32ProcessID))
            if not next_entry(snap, ctypes.byref(entry)):
                break
    finally:
        kernel32.CloseHandle(snap)
    return found


def top_level_classes(pid: int) -> list[tuple[int, str, bool]]:
    found: list[tuple[int, str, bool]] = []

    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def visit(hwnd: int, _lparam: int) -> bool:
        owner = wintypes.DWORD(0)
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
        if owner.value != pid:
            return True
        name = ctypes.create_unicode_buffer(256)
        user32.GetClassNameW(hwnd, name, 256)
        found.append((int(hwnd), name.value, bool(user32.IsWindowVisible(hwnd))))
        return True

    user32.EnumWindows(visit, 0)
    return found


def home_hwnd(pid: int) -> int | None:
    for hwnd, name, visible in top_level_classes(pid):
        if visible and name == HOME_CLASS and hwnd:
            return hwnd
    return None


def descendant_names(root_pid: int) -> list[str]:
    class ProcessEntry(ctypes.Structure):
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

    snap = kernel32.CreateToolhelp32Snapshot(0x00000002, 0)
    if snap == wintypes.HANDLE(-1).value:
        return []
    children: dict[int, list[tuple[int, str]]] = {}
    try:
        entry = ProcessEntry()
        entry.dwSize = ctypes.sizeof(ProcessEntry)
        first = kernel32.Process32FirstW
        nxt = kernel32.Process32NextW
        first.argtypes = [wintypes.HANDLE, ctypes.POINTER(ProcessEntry)]
        nxt.argtypes = [wintypes.HANDLE, ctypes.POINTER(ProcessEntry)]
        first.restype = nxt.restype = wintypes.BOOL
        if not first(snap, ctypes.byref(entry)):
            return []
        while True:
            children.setdefault(int(entry.th32ParentProcessID), []).append(
                (int(entry.th32ProcessID), entry.szExeFile)
            )
            if not nxt(snap, ctypes.byref(entry)):
                break
    finally:
        kernel32.CloseHandle(snap)
    names: list[str] = []
    pending = [root_pid]
    seen = {root_pid}
    while pending:
        current = pending.pop(0)
        for child, name in children.get(current, []):
            if child in seen:
                continue
            seen.add(child)
            names.append(name)
            pending.append(child)
    return names


def qa_data_dir() -> Path:
    local = os.environ.get("LOCALAPPDATA")
    if not local:
        raise SystemExit("LOCALAPPDATA is unset")
    return Path(local) / QA_DIR_NAME


def preseed_qa_data() -> None:
    data = qa_data_dir() / "data"
    data.mkdir(parents=True, exist_ok=True)
    (data / "boot02-empty").write_text("", encoding="utf-8")


def remove_qa_data() -> None:
    target = qa_data_dir()
    if target.exists():
        subprocess.run(
            ["powershell", "-NoProfile", "-Command", f"Remove-Item -LiteralPath '{target}' -Recurse -Force"],
            check=False,
        )


def bench_env() -> dict[str, str]:
    env = os.environ.copy()
    env["OMNIVIEW_BOOT_TRACE"] = "1"
    env.pop("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", None)
    return env


def read_stderr(proc: subprocess.Popen[bytes], sink: queue.Queue[bytes | None]) -> None:
    assert proc.stderr is not None
    try:
        for line in proc.stderr:
            sink.put(line)
    finally:
        sink.put(None)


def launch(exe: Path, args: list[str]) -> tuple[subprocess.Popen[bytes], queue.Queue[bytes | None], float]:
    started = time.perf_counter()
    proc = subprocess.Popen(
        [str(exe), *args],
        cwd=str(exe.parent),
        env=bench_env(),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
    )
    sink: queue.Queue[bytes | None] = queue.Queue()
    threading.Thread(target=read_stderr, args=(proc, sink), daemon=True).start()
    return proc, sink, started


def parse_events(raw: bytes) -> dict[str, Any] | None:
    text = raw.decode("utf-8", "replace").strip()
    if not text.startswith("{"):
        return None
    try:
        value = json.loads(text)
    except json.JSONDecodeError:
        return None
    return value if isinstance(value, dict) else None


def measure_key(exe: Path) -> dict[str, Any]:
    proc, sink, started = launch(exe, [])
    shown_wall = None
    key_wall = None
    shown_elapsed = None
    key_elapsed = None
    posted = False
    closed = False
    deadline = time.perf_counter() + TIMEOUT_S
    try:
        while time.perf_counter() < deadline and key_wall is None:
            try:
                raw = sink.get(timeout=0.02)
            except queue.Empty:
                raw = b""
            if raw is None:
                closed = True
                break
            if raw:
                event = parse_events(raw)
                now = (time.perf_counter() - started) * 1000.0
                page = event.get("omniview_boot_page") if event else None
                if isinstance(page, dict):
                    if page.get("name") == "native_home_shown":
                        shown_wall = round(now, 2)
                        shown_elapsed = page.get("elapsed_ms")
                    elif page.get("name") == "native_home_key":
                        key_wall = round(now, 2)
                        key_elapsed = page.get("elapsed_ms")
            if not posted and (shown_wall is not None or home_hwnd(proc.pid)):
                hwnd = home_hwnd(proc.pid)
                if hwnd:
                    posted = bool(user32.PostMessageW(hwnd, WM_KEYDOWN, VK_A, 0))
        return {
            "pid": proc.pid,
            "exit_code": proc.poll(),
            "posted": posted,
            "stderr_closed": closed,
            "shown_wall_ms": shown_wall,
            "shown_elapsed_ms": shown_elapsed,
            "key_wall_ms": key_wall,
            "key_elapsed_ms": key_elapsed,
        }
    finally:
        kill_tree(proc.pid, exe)


def measure_file_open(exe: Path) -> dict[str, Any]:
    handle = tempfile.NamedTemporaryFile(prefix="ov-home-", suffix=".txt", delete=False)
    handle.write(b"native-home file open check\n")
    handle.close()
    sample = Path(handle.name)
    proc, _sink, _started = launch(exe, [str(sample)])
    webview = False
    classes: list[str] = []
    deadline = time.perf_counter() + TIMEOUT_S
    try:
        while time.perf_counter() < deadline:
            if proc.poll() is not None:
                break
            names = {name.lower() for name in descendant_names(proc.pid)}
            visible = [name for _hwnd, name, visible in top_level_classes(proc.pid) if visible and name]
            classes = sorted(set(visible))
            webview = "msedgewebview2.exe" in names
            other = [name for name in classes if name != HOME_CLASS]
            if webview and other:
                break
            time.sleep(0.05)
        return {
            "webview": webview,
            "visible_classes": classes,
            "home_only": classes == [HOME_CLASS],
            "exit_code": proc.poll(),
        }
    finally:
        kill_tree(proc.pid, exe)
        sample.unlink(missing_ok=True)


def summarize(rows: list[dict[str, Any]]) -> dict[str, Any]:
    def column(name: str) -> list[float]:
        values = []
        for row in rows:
            value = row.get(name)
            if isinstance(value, (int, float)):
                values.append(float(value))
        return values

    out: dict[str, Any] = {}
    for name in ("shown_wall_ms", "shown_elapsed_ms", "key_wall_ms", "key_elapsed_ms"):
        values = column(name)
        if not values:
            continue
        out[name] = {
            "n": len(values),
            "p50": percentile(values, 50),
            "p95": percentile(values, 95),
            "min": round(min(values), 2),
            "max": round(max(values), 2),
        }
    return out


def machine() -> dict[str, str]:
    info = {"platform": platform.platform()}
    script = (
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; "
        "$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1; "
        "$os = Get-CimInstance Win32_OperatingSystem; "
        "Write-Output ($cpu.Name + '|' + $os.Caption + '|' + $os.BuildNumber)"
    )
    try:
        raw = subprocess.check_output(
            ["powershell", "-NoProfile", "-Command", script],
            text=True,
            encoding="utf-8",
        ).strip()
        cpu, caption, build = raw.split("|", 2)
        info.update(cpu=cpu.strip(), os=caption.strip(), build=build.strip())
    except (OSError, subprocess.CalledProcessError, ValueError) as exc:
        info["error"] = str(exc)
    return info


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", type=Path, default=DEFAULT_EXE)
    parser.add_argument("--runs", type=int, default=10)
    args = parser.parse_args()
    exe = args.exe.resolve()
    if not exe.is_file():
        raise SystemExit(f"missing executable: {exe}")
    if is_user_release(exe):
        raise SystemExit("refuse to launch or kill target/release/omniview-desktop.exe")
    for pid in pids_for_exe(exe):
        kill_tree(pid, exe)
    preseed_qa_data()
    try:
        warmup = measure_key(exe)
        runs = [measure_key(exe) for _ in range(args.runs)]
        opened = measure_file_open(exe)
    finally:
        remove_qa_data()
    summary = summarize(runs)
    key = summary.get("key_wall_ms", {})
    report = {
        "exe": str(exe),
        "identifier": "com.omniview.boot02.qa",
        "debug_port": False,
        "machine": machine(),
        "warmup": warmup,
        "runs": runs,
        "summary": summary,
        "file_open": opened,
    }
    out = ROOT / "tests" / ".generated" / "bench"
    out.mkdir(parents=True, exist_ok=True)
    (out / "native-home-boot.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    p50 = key.get("p50")
    p95 = key.get("p95")
    print(
        f"native home key wall P50/P95 {p50}/{p95} ms "
        f"(n={key.get('n', 0)}); file-open webview={opened['webview']} "
        f"home_only={opened['home_only']}"
    )
    print(json.dumps(report["summary"]))
    misses = [row for row in runs if row.get("key_wall_ms") is None]
    return 1 if misses or not opened["webview"] or opened["home_only"] else 0


if __name__ == "__main__":
    sys.exit(main())
