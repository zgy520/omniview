"""BOOT-03: compare two IFileOpenDialog option sets on a private Windows desktop.

Run with Python 3 on Windows. No desktop switch, global input, real selections,
or application profile. Visibility here means WS_VISIBLE, not foreground/input.
The test desktop and dialog GUID isolate windows and dialog history, not the
Windows account, shell extensions or file caches.
"""

import argparse
from concurrent.futures import ThreadPoolExecutor
import ctypes as c
from ctypes import wintypes as w
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import uuid

from desktop_redline_bench import percentile


def guid(value):
    return (c.c_byte * 16).from_buffer_copy(uuid.UUID(value).bytes_le)


CLSID_OPEN = guid("dc1c5a9c-e88a-4dde-a5a1-60f82a20aef7")
IID_OPEN = guid("d57c7288-d4ad-4768-be02-9d969532d960")
IID_ITEM = guid("43826d1e-e718-42ee-bc55-a1e261c37bfe")
CLIENT = guid("626f9bba-5780-43a0-8c69-99c965db7703")
MULTI = 0x200
NO_RECENT = 0x02000000
CANCELLED = 0x800704C7
VARIANTS = ("replace", "preserve")


def check(hr):
    if hr < 0:
        raise OSError(f"HRESULT {hr & 0xffffffff:#x}")


def method(obj, slot, *types):
    # IUnknown (0..2), IModalWindow (3), IFileDialog (4..26).
    table = c.cast(obj, c.POINTER(c.POINTER(c.c_void_p))).contents
    return c.WINFUNCTYPE(c.c_long, c.c_void_p, *types)(table[slot])


def cpu_times(thread):
    times = (c.c_ulonglong * 4)()
    if not c.windll.kernel32.GetThreadTimes(thread, *(c.byref(times, i * 8) for i in range(4))):
        raise c.WinError()
    return times[2], times[2] + times[3]


def observe(tid, stop, row):
    """Only inspect the STA in this process. Close only its own common dialog."""
    user = c.windll.user32
    kernel = c.windll.kernel32
    kernel.OpenThread.restype = w.HANDLE
    thread = kernel.OpenThread(0x0800, False, tid)  # THREAD_QUERY_LIMITED_INFORMATION
    if not thread:
        raise c.WinError()

    @c.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)
    def visit(hwnd, _):
        if "start" not in row:
            return False
        name = c.create_unicode_buffer(32)
        handle = w.HWND(hwnd)
        user.GetClassNameW(handle, name, len(name))
        if name.value != "#32770":
            return True
        elapsed = round((time.perf_counter() - row["start"]) * 1000, 2)
        row.setdefault("created_ms", elapsed)
        if user.IsWindowVisible(handle) and "visible_ms" not in row:
            row["visible_ms"] = elapsed
            try:
                k, total = cpu_times(w.HANDLE(thread))
                row["kernel_ms"] = round((k - row["kernel_start"]) / 10000, 2)
                row["cpu_ms"] = round((total - row["cpu_start"]) / 10000, 2)
            finally:
                user.PostMessageW(handle, 0x0010, 0, 0)  # WM_CLOSE
        return False

    try:
        while not stop.is_set() and "visible_ms" not in row:
            user.EnumThreadWindows(tid, visit, 0)
            time.sleep(0.002)
    finally:
        kernel.CloseHandle(w.HANDLE(thread))


def show(folder, variant, desktop):
    user = c.windll.user32
    if not user.SetThreadDesktop(w.HANDLE(desktop)):
        raise c.WinError()
    ole = c.windll.ole32
    dialog, item = c.c_void_p(), c.c_void_p()
    check(ole.CoInitializeEx(None, 2))  # COINIT_APARTMENTTHREADED
    try:
        check(ole.CoCreateInstance(CLSID_OPEN, None, 1, IID_OPEN, c.byref(dialog)))
        check(method(dialog, 24, c.c_void_p)(dialog, CLIENT))  # SetClientGuid
        check(c.windll.shell32.SHCreateItemFromParsingName(folder, None, IID_ITEM, c.byref(item)))
        check(method(dialog, 12, c.c_void_p)(dialog, item))  # SetFolder
        defaults = w.DWORD()
        check(method(dialog, 10, c.c_void_p)(dialog, c.byref(defaults)))  # GetOptions
        flags = MULTI | NO_RECENT
        if variant == "preserve":
            flags |= defaults.value
        check(method(dialog, 9, w.DWORD)(dialog, flags))  # SetOptions
        row = {"defaults": defaults.value}
        stop = threading.Event()
        watcher = threading.Thread(target=observe, args=(threading.get_native_id(), stop, row))
        watcher.start()
        try:
            row["kernel_start"], row["cpu_start"] = cpu_times(w.HANDLE(-2))  # current thread
            row["start"] = time.perf_counter()
            result = method(dialog, 3, w.HWND)(dialog, None)  # Show
        finally:
            stop.set()
            watcher.join()
        if result & 0xffffffff != CANCELLED or "cpu_ms" not in row:
            raise RuntimeError("dialog cancellation or timing failed")
        del row["start"], row["kernel_start"], row["cpu_start"]
        return row
    finally:
        for obj in (item, dialog):
            if obj:
                method(obj, 2)(obj)  # Release
        ole.CoUninitialize()


def sample(folder, variant, idle):
    user = c.windll.user32
    user.CreateDesktopW.restype = w.HANDLE
    desktop = user.CreateDesktopW("ov-qa-" + uuid.uuid4().hex, None, None, 0, 0x00c7, None)
    if not desktop:
        raise c.WinError()
    rows = {}
    try:
        if idle:
            time.sleep(3)
        for stage in (["idle"] if idle else ["first", "reopen"]):
            # A fresh STA for each request, as in rfd on Windows.
            with ThreadPoolExecutor(max_workers=1) as worker:
                rows[stage] = worker.submit(show, folder, variant, desktop).result()
    finally:
        user.CloseDesktop(w.HANDLE(desktop))
    return rows


def run(pairs, folder):
    rows = []
    for idle in (False, True):
        for pair in range(pairs):
            order = VARIANTS if pair % 2 == 0 else reversed(VARIANTS)
            for variant in order:
                cmd = [sys.executable, __file__, "--worker", variant, folder, str(int(idle))]
                try:
                    result = subprocess.run(cmd, capture_output=True, text=True, timeout=35, check=True)
                    rows.append(dict(pair=pair, variant=variant, stages=json.loads(result.stdout)))
                except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
                    rows.append(dict(pair=pair, variant=variant, idle=idle, error=type(error).__name__))
                    if len(rows) == 1:
                        print("First sample failed; check private desktop support.", file=sys.stderr)
                        return rows
    return rows


def summarize(rows, pairs):
    summary = {}
    for stage in ("first", "reopen", "idle"):
        visible = {}
        for variant in VARIANTS:
            samples = {
                r["pair"]: r["stages"][stage] for r in rows
                if r["variant"] == variant and stage in r.get("stages", {})
            }
            visible[variant] = {i: s["visible_ms"] for i, s in samples.items()}
            stats = {"count": len(samples), "failed_or_missing": pairs - len(samples)}
            if samples:
                for key in ("created_ms", "visible_ms", "cpu_ms", "kernel_ms"):
                    values = [s[key] for s in samples.values()]
                    stats[key] = [percentile(values, p) for p in (50, 95, 100)]
            summary[f"{stage}_{variant}"] = stats
        base, candidate = visible["replace"], visible["preserve"]
        deltas = [candidate[i] - base[i] for i in candidate.keys() & base.keys()]
        summary[f"{stage}_preserve_minus_replace"] = {
            "pairs": len(deltas),
            "median_ms": percentile(deltas, 50) if deltas else None,
            "preserve_faster": sum(delta < 0 for delta in deltas),
        }
    return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pairs", type=int, default=10)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    if args.pairs < 1 or args.out.exists():
        parser.error("use a positive pair count and a new report path")
    with tempfile.TemporaryDirectory(prefix="ov-picker-") as folder:
        rows = run(args.pairs, folder)
    summary = summarize(rows, args.pairs)
    report = {"percentiles": [50, 95, 100], "summary": summary, "runs": rows}
    with args.out.open("x", encoding="utf-8") as out:
        json.dump(report, out, indent=2)
    print(json.dumps(summary, indent=2))
    if any("error" in row for row in rows):
        raise SystemExit(1)


if __name__ == "__main__":
    if sys.argv[1:2] == ["--worker"]:
        print(json.dumps(sample(sys.argv[3], sys.argv[2], bool(int(sys.argv[4])))))
    else:
        main()
