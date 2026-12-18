"""BOOT-03 P4 probe: isolate what makes IFileOpenDialog::Show slow.

Headless, on a private Windows desktop (no real selection, no global focus,
WM_CLOSE to cancel). Measures from the Show call to the moment the dialog's
``#32770`` window is visible.

Each worker process owns one STA and shows the dialog twice, so:
  - the first Show is a cold "first open" (fresh CoCreateInstance),
  - the second Show is a warm "reopen" (same STA + shell caches).
It also varies the starting folder (empty vs populated) and whether the dialog
object is created once and reused across the two Shows.

Pure Python stdlib + Win32 ctypes; QA only, never packaged.
"""

import argparse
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


def check(hr):
    if hr < 0:
        raise OSError(f"HRESULT {hr & 0xffffffff:#x}")


def method(obj, slot, *types):
    table = c.cast(obj, c.POINTER(c.POINTER(c.c_void_p))).contents
    return c.WINFUNCTYPE(c.c_long, c.c_void_p, *types)(table[slot])


def cpu_times(thread):
    times = (c.c_ulonglong * 4)()
    if not c.windll.kernel32.GetThreadTimes(thread, *(c.byref(times, i * 8) for i in range(4))):
        raise c.WinError()
    return times[2], times[2] + times[3]


def observe(tid, stop, row):
    user = c.windll.user32
    kernel = c.windll.kernel32
    kernel.OpenThread.restype = w.HANDLE
    thread = kernel.OpenThread(0x0800, False, tid)
    if not thread:
        raise c.WinError()

    @c.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)
    def visit(hwnd, _):
        if "start" not in row:
            return False
        name = c.create_unicode_buffer(32)
        user.GetClassNameW(w.HWND(hwnd), name, len(name))
        if name.value != "#32770":
            return True
        elapsed = round((time.perf_counter() - row["start"]) * 1000, 2)
        row.setdefault("created_ms", elapsed)
        if user.IsWindowVisible(w.HWND(hwnd)) and "visible_ms" not in row:
            row["visible_ms"] = elapsed
            try:
                k, total = cpu_times(w.HANDLE(thread))
                row["kernel_ms"] = round((k - row["kernel_start"]) / 10000, 2)
                row["cpu_ms"] = round((total - row["cpu_start"]) / 10000, 2)
            finally:
                user.PostMessageW(w.HWND(hwnd), 0x0010, 0, 0)  # WM_CLOSE
        return False

    try:
        while not stop.is_set() and "visible_ms" not in row:
            user.EnumThreadWindows(tid, visit, 0)
            time.sleep(0.001)
    finally:
        kernel.CloseHandle(w.HANDLE(thread))


def new_dialog(ole, folder):
    dialog = c.c_void_p()
    check(ole.CoCreateInstance(CLSID_OPEN, None, 1, IID_OPEN, c.byref(dialog)))
    check(method(dialog, 24, c.c_void_p)(dialog, CLIENT))  # SetClientGuid
    if folder is not None:
        item = c.c_void_p()
        check(c.windll.shell32.SHCreateItemFromParsingName(folder, None, IID_ITEM, c.byref(item)))
        check(method(dialog, 12, c.c_void_p)(dialog, item))  # SetFolder
        method(item, 2)(item)  # Release
    check(method(dialog, 9, w.DWORD)(dialog, MULTI | NO_RECENT))  # SetOptions
    return dialog


def show(dialog, row):
    stop = threading.Event()
    watcher = threading.Thread(target=observe, args=(threading.get_native_id(), stop, row))
    watcher.start()
    try:
        row["kernel_start"], row["cpu_start"] = cpu_times(w.HANDLE(-2))
        row["start"] = time.perf_counter()
        result = method(dialog, 3, w.HWND)(dialog, None)  # Show
    finally:
        stop.set()
        watcher.join()
    if result & 0xffffffff != CANCELLED or "visible_ms" not in row:
        raise RuntimeError("dialog cancellation or timing failed")
    del row["start"], row["kernel_start"], row["cpu_start"]
    return row


def run_worker(folder, reuse, samples, real_desktop=False):
    """One worker: one STA, `samples` shows; returns rows for each Show."""
    folder = None if folder == "" else folder
    user = c.windll.user32
    desktop = None
    if not real_desktop:
        user.CreateDesktopW.restype = w.HANDLE
        desktop = user.CreateDesktopW("ov-p4-" + uuid.uuid4().hex, None, None, 0, 0x00C7, None)
        if not desktop:
            raise c.WinError()
    rows = []
    try:
        if desktop:
            user.SetThreadDesktop(w.HANDLE(desktop))
        ole = c.windll.ole32
        check(ole.CoInitializeEx(None, 2))
        dialog = None
        try:
            for _ in range(samples):
                if dialog is None or not reuse:
                    if dialog is not None:
                        method(dialog, 2)(dialog)
                    dialog = new_dialog(ole, folder)
                rows.append(show(dialog, {}))
            if dialog is not None:
                method(dialog, 2)(dialog)
        finally:
            ole.CoUninitialize()
    finally:
        if desktop:
            user.CloseDesktop(w.HANDLE(desktop))
    return rows


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--workers", type=int, default=10)
    parser.add_argument("--real", action="store_true", help="run on the real desktop instead of a private one")
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    if args.workers < 1 or args.out.exists():
        parser.error("use a positive worker count and a new report path")

    with tempfile.TemporaryDirectory(prefix="ov-p4-") as base:
        empty = Path(base) / "empty"
        empty.mkdir()
        populated = Path(base) / "populated"
        populated.mkdir()
        for i in range(2000):
            (populated / f"file {i}.txt").write_text("x", encoding="utf-8")
        documents = Path.home() / "Documents"

        conditions = {
            "empty": str(empty),
            "populated": str(populated),
            "default": "",
            "documents": str(documents),
        }

        summary = {}
        all_rows = []
        for label, folder in conditions.items():
            for reuse in (False, True):
                name = f"{label}_{'reuse' if reuse else 'fresh'}"
                rows = []
                for _ in range(args.workers):
                    cmd = [sys.executable, __file__, "--worker", folder, str(int(reuse)), "2"]
                    if args.real:
                        cmd.append("--real")
                    out = subprocess.run(cmd, capture_output=True, text=True, timeout=60, check=True)
                    rows.extend(json.loads(out.stdout))
                all_rows.append(dict(condition=name, rows=rows))
                first = [r for i, r in enumerate(rows) if i % 2 == 0]
                second = [r for i, r in enumerate(rows) if i % 2 == 1]
                stats = {}
                for stage, subset in (("first", first), ("reopen", second)):
                    if subset:
                        for key in ("created_ms", "visible_ms", "cpu_ms", "kernel_ms"):
                            values = [s[key] for s in subset if key in s]
                            if values:
                                stats[f"{stage}_{key}"] = [percentile(values, p) for p in (50, 95)]
                summary[name] = stats

    with args.out.open("x", encoding="utf-8") as f:
        json.dump({"summary": summary, "runs": all_rows}, f, indent=2)
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    if sys.argv[1:2] == ["--worker"]:
        folder, reuse, samples = sys.argv[2], bool(int(sys.argv[3])), int(sys.argv[4])
        real = "--real" in sys.argv[5:]
        print(json.dumps(run_worker(folder, reuse, samples, real_desktop=real)))
    else:
        main()
