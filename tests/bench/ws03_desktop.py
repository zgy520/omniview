"""WS-03 Windows Release A/B. Default: offline preflight only, no desktop input.

Only during an agreed desktop slot: --run-until <local ISO timestamp with offset>.
The worker always stops early enough to clean up. Only generated fixtures and a
dedicated QA executable are accepted. No screenshots or clipboard access.
"""

import argparse
import ctypes as c
from ctypes import wintypes as w
from datetime import datetime
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess as sp
import sys
import threading
import time

import desktop_redline_bench as bench

ROOT = bench.ROOT
QA_ID = 'com.omniview.ws03-recheck.qa'
EXE = ROOT / 'target/ws03-recheck/release/omniview-desktop.exe'
GENERATED = ROOT / 'tests/.generated'
SAMPLES = ('utf8_sample.txt', 'gb18030_zh.txt')
HELPER = Path(__file__).with_name('ws03_pages.mjs')
REPORT = GENERATED / 'e2e/ws03-desktop.json'
OBSERVE_SECONDS = 17
ROUND_SECONDS = 110
RESERVE_SECONDS = 30
MENU, TAB, TEXT = 50011, 50019, 50020


def require(ok, reason):
    if not ok:
        raise RuntimeError(reason)


def budget(until, now):
    seconds = until - now
    require(0 < seconds <= 600, 'expired or over ten minutes')
    require(seconds >= 2 * ROUND_SECONDS + RESERVE_SECONDS, 'insufficient time for A/B')
    return seconds - RESERVE_SECONDS


def classify(names):
    return [next((i for i, file in enumerate(SAMPLES) if file in name), -1) for name in names]


def transferred(main, child, elapsed):
    return elapsed >= OBSERVE_SECONDS and main == [1] and child == [0]


def labels():
    keys = {'detach': ('app_shell', 'detach_tab_to_window'), 'file': ('menu', 'file'),
            'quit': ('menu', 'quit')}
    result = {key: set() for key in keys}
    for path in (EXE.parent / 'locales').glob('*/common.json'):
        data = json.loads(path.read_text(encoding='utf-8'))
        for key, (group, item) in keys.items():
            result[key].add(data[group][item])
    require(all(result.values()), 'missing UI labels')
    return result


def preflight():
    require(sys.platform == 'win32' and c.sizeof(c.c_void_p) == 8, 'Windows x64 required')
    require(sys.version_info >= (3, 12), 'Python 3.12+ required for junction checks')
    require(EXE.is_file() and not EXE.is_symlink(), 'missing QA executable')
    binary = EXE.read_bytes()
    require(QA_ID.encode() in binary, 'QA identifier not found in executable')
    local = Path(os.environ['LOCALAPPDATA'])
    require(not (local / 'com.omniview.app/data').exists(), 'legacy profile import possible')
    require(not (local / QA_ID).exists(), 'QA directory occupied; inspect before reuse')
    require(not os.environ.get('WEBVIEW2_USER_DATA_FOLDER'), 'unexpected WebView2 profile override')
    manifest = json.loads((GENERATED / 'manifest.json').read_text(encoding='utf-8'))
    expected = {f['file']: f['sha256'] for f in manifest['files']}
    for name in SAMPLES:
        path = GENERATED / name
        require(not path.is_symlink() and hashlib.sha256(path.read_bytes()).hexdigest() == expected[name],
                'generated sample digest mismatch')
    require('OmniView QA UTF-8' in (GENERATED / SAMPLES[0]).read_text(encoding='utf-8'), 'UTF sample')
    require('2824' in (GENERATED / SAMPLES[1]).read_text(encoding='gb18030'), 'GB sample')
    require(REPORT.parent.is_dir(), 'missing report parent')
    labels()
    sp.run(['node', str(HELPER), '--check'], check=True, timeout=12,
           capture_output=True, creationflags=sp.CREATE_NO_WINDOW)
    require(transferred(classify([SAMPLES[1]]), classify([SAMPLES[0]]), 17), 'valid transfer')
    require(not transferred([1], [0], 14.9) and not transferred([0, 1], [], 18), 'rollback check')
    for duration in (-1, 0, 90, 601):
        try:
            budget(duration, 0)
        except RuntimeError:
            continue
        raise RuntimeError('deadline guard')
    require(budget(600, 0) == 570, 'cleanup budget')
    require(supervise(None) == 0, 'watchdog self-check failed')
    print('PASS offline: QA identity, sample hashes, labels, CDP, time, ownership and watchdog', flush=True)


class Desktop:
    def __init__(self, pid, deadline):
        self.pid, self.deadline = pid, deadline
        self.user = c.windll.user32
        self.user.WindowFromPoint.argtypes = [w.POINT]
        self.user.WindowFromPoint.restype = w.HWND
        self.user.GetAncestor.argtypes = [w.HWND, w.UINT]
        self.user.GetAncestor.restype = w.HWND
        self.uia = bench._uia_new()
        self.labels = labels()

    def windows(self):
        require(time.monotonic() < self.deadline, 'round deadline')
        return bench._find_visible_windows_for_pid(self.pid)

    def controls(self, hwnd, kind):
        require(hwnd in self.windows(), 'window is no longer owned by QA')
        ptr = c.c_void_p
        out = c.POINTER(ptr)
        element, array = ptr(), ptr()
        cond = bench._condition(self.uia, kind)
        method = bench._com_method
        items = []
        try:
            if method(self.uia, 6, ptr, out)(self.uia, ptr(hwnd), c.byref(element)) < 0 or not element:
                return []
            if method(element, 6, c.c_int, ptr, out)(element, 4, cond, c.byref(array)) < 0 or not array:
                return []
            count = c.c_int()
            method(array, 3, c.POINTER(c.c_int))(array, c.byref(count))
            for index in range(min(count.value, 100)):
                item = ptr()
                if method(array, 4, c.c_int, out)(array, index, c.byref(item)) < 0 or not item:
                    continue
                try:
                    name = bench._bstr(bench._property(item, 30005)) or ''
                    rect = w.RECT()
                    hr = method(item, 43, c.POINTER(w.RECT))(item, c.byref(rect))
                    if hr >= 0 and rect.right > rect.left and rect.bottom > rect.top:
                        items.append((name, (rect.left+rect.right)//2, (rect.top+rect.bottom)//2))
                finally:
                    bench._release(item)
        finally:
            for obj in (cond, array, element):
                bench._release(obj)
        return items

    def tabs(self, hwnd):
        return classify([name for name, _, _ in self.controls(hwnd, TAB)])

    def click(self, hwnd, item, right=False):
        _, x, y = item
        require(hwnd in self.windows(), 'foreign window')
        self.user.SetForegroundWindow(hwnd)
        time.sleep(.15)
        for move in (True, False):
            root = self.user.GetAncestor(self.user.WindowFromPoint(w.POINT(x, y)), 2)
            require(root == hwnd and hwnd in self.windows() and self.user.GetForegroundWindow() == hwnd,
                    'QA is not foreground at hit point')
            if move:
                self.user.SetCursorPos(x, y)
                time.sleep(.07)
        self.user.mouse_event(8 if right else 2, 0, 0, 0, 0)
        self.user.mouse_event(16 if right else 4, 0, 0, 0, 0)

    def press(self, hwnd, kind, match, right=False):
        until = time.monotonic()+3
        while time.monotonic() < until:
            for item in self.controls(hwnd, kind):
                if match(item[0]):
                    self.click(hwnd, item, right)
                    return
            time.sleep(.12)
        raise RuntimeError('QA control not found')

    def menu(self, hwnd, action):
        self.press(hwnd, MENU, lambda text: text in self.labels[action])

    def detach(self, hwnd):
        for right in (False, True):
            self.press(hwnd, TAB, lambda name: SAMPLES[0] in name, right)
            time.sleep(.4)
        self.menu(hwnd, 'detach')


def page_check(port, operation, deadline):
    timeout = min(18, deadline - time.monotonic() - 5)
    require(timeout > 2, 'not enough time for page actions')
    result = sp.run(['node', str(HELPER), operation, str(port)], capture_output=True,
                    timeout=timeout, creationflags=sp.CREATE_NO_WINDOW)
    print(result.stdout.decode('utf-8').strip(), flush=True)
    require(result.returncode == 0, 'CDP verification failed: ' + operation)


def collect_failures(stream, failures):
    # Some WebView processes outlive their host and keep its stderr handle open.
    # Drain asynchronously; never block the next round waiting for EOF.
    with stream:
        for line in stream:
            if line.startswith(b'{"omniview_window_build_failed"'):
                diagnostic = json.loads(line)['omniview_window_build_failed']
                failures.append({key: diagnostic.get(key) for key in ('kind', 'code', 'hresult')})


def run_round(mode, deadline):
    env = dict(os.environ)
    env.pop('WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS', None)
    port = None
    if mode != 'off':
        with socket.socket() as listener:
            listener.bind(('127.0.0.1', 0))
            port = listener.getsockname()[1]
        env['WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS'] = (
            f'--remote-debugging-port={port} --remote-debugging-address=127.0.0.1')
    args = [] if mode == 'restart' else [str(GENERATED / name) for name in SAMPLES]
    print('starting', mode, datetime.now().isoformat(timespec='seconds'), flush=True)
    process = sp.Popen([str(EXE), *args], env=env, stdin=sp.DEVNULL, stdout=sp.DEVNULL, stderr=sp.PIPE)
    result = {'mode': mode, 'pid': process.pid, 'passed': False}
    failures = []
    reader = threading.Thread(target=collect_failures, args=(process.stderr, failures), daemon=True)
    reader.start()
    desktop = None
    try:
        desktop = Desktop(process.pid, deadline)
        until = time.monotonic()+23
        while time.monotonic() < until and process.poll() is None:
            windows = desktop.windows()
            if len(windows) == 1:
                main = windows[0]
                tabs = desktop.tabs(main)
                if sorted(tabs) == ([1] if mode == 'restart' else [0, 1]):
                    break
            time.sleep(.2)
        else:
            raise RuntimeError('initial tabs unavailable')
        if mode == 'restart':
            page_check(port, 'restart', deadline)
            result['favorites_after_restart'] = True
        else:
            desktop.detach(main)
            start = time.monotonic()
            peak = 0
            samples = []
            for threshold in (.35, 2, 7, OBSERVE_SECONDS):
                while time.monotonic()-start < threshold:
                    peak = max(peak, len(desktop.windows()))
                    time.sleep(.04)
                windows = desktop.windows()
                others = [h for h in windows if h != main]
                child = others[0] if len(others) == 1 else None
                parent_tabs = desktop.tabs(main)
                child_tabs = desktop.tabs(child) if child else []
                elapsed = time.monotonic()-start
                samples.append([round(elapsed, 2), len(windows), parent_tabs, child_tabs])
                print('QA windows and tab indexes', samples[-1], flush=True)
            result.update(observations=samples, peak=peak)
            require(transferred(parent_tabs, child_tabs, elapsed), 'handoff not retained')
            if port:
                page_check(port, 'both', deadline)
                result['two_pages_and_favorites'] = True
            else:
                # Inspect only QA-owned UIA text, and retain only match flags.
                for role, hwnd, marker in [('source', main, '2824'), ('target', child, 'OmniView QA UTF-8')]:
                    result[role+'_body'] = any(marker in n for n, _, _ in desktop.controls(hwnd, TEXT))
            require(child in desktop.windows(), 'secondary already gone')
            desktop.user.PostMessageW(child, 16, 0, 0)
            until = time.monotonic()+6
            while time.monotonic() < until and desktop.windows() != [main]:
                time.sleep(.1)
            require(desktop.windows() == [main] and desktop.tabs(main) == [1], 'source not retained')
            if port:
                page_check(port, 'survivor', deadline)
                result['survivor_search'] = True
        desktop.menu(main, 'file')
        desktop.menu(main, 'quit')
        require(process.wait(timeout=6) == 0, 'nonzero menu exit')
        result['passed'] = mode != 'off' or (result['source_body'] and result['target_body'])
        if not result['passed']:
            result['error'] = 'body not confirmed by UI Automation'
    except Exception as exc:
        result['error'] = str(exc) if type(exc) is RuntimeError else type(exc).__name__
    finally:
        if desktop:
            bench._release(desktop.uia)
        if process.poll() is None:
            process.kill()
            process.wait(timeout=5)
        reader.join(timeout=1)
        if failures:
            result['failures'] = failures.copy()
            result['passed'] = False
    print(json.dumps(result), flush=True)
    return result


def worker(deadline):
    c.windll.user32.SetProcessDPIAware()
    c.windll.ole32.CoInitializeEx(None, 2)
    results = []
    for mode in ('off', 'on', 'restart'):
        if deadline - time.monotonic() < ROUND_SECONDS:
            break
        if mode == 'restart' and not results[-1]['passed']:
            break
        results.append(run_round(mode, time.monotonic()+ROUND_SECONDS-5))
        REPORT.write_text(json.dumps(results, indent=2), encoding='utf-8')
        time.sleep(2)
    return 0 if len(results) == 3 and all(r['passed'] for r in results) else 1


def supervise(until):
    # Isolate the worker and only its descendants in a kill-on-close Windows Job.
    # This enforces the deadline even if UI Automation blocks inside a COM call.
    kernel = c.windll.kernel32
    kernel.CreateJobObjectW.restype = w.HANDLE
    kernel.SetInformationJobObject.argtypes = [w.HANDLE, c.c_int, c.c_void_p, w.DWORD]
    kernel.AssignProcessToJobObject.argtypes = [w.HANDLE, w.HANDLE]
    kernel.CloseHandle.argtypes = [w.HANDLE]
    job = kernel.CreateJobObjectW(None, None)
    require(job, 'cannot create watchdog job')
    try:
        # JOBOBJECT_EXTENDED_LIMIT_INFORMATION on x64; LimitFlags is the third field.
        info = c.create_string_buffer(144)
        w.DWORD.from_buffer(info, 16).value = 0x2000
        require(kernel.SetInformationJobObject(job, 9, info, c.sizeof(info)), 'cannot enable watchdog')
        # Offline self-check exercises the actual nested-job permissions with a harmless
        # stdin reader, without calling worker(), opening a WebView or sending desktop input.
        command = (['-c', 'import sys; sys.exit(0 if sys.stdin.readline().strip()=="probe" else 1)']
                   if until is None else [__file__, '--worker'])
        with sp.Popen([sys.executable, '-B', *command], stdin=sp.PIPE) as proc:
            try:
                require(kernel.AssignProcessToJobObject(job, w.HANDLE(int(proc._handle))), 'cannot isolate worker')
                seconds = 10 if until is None else budget(until, time.time())
                proc.stdin.write(b'probe\n' if until is None else f'{time.monotonic()+seconds}\n'.encode())
                proc.stdin.close()
                return proc.wait(timeout=seconds)
            finally:
                if proc.poll() is None:
                    proc.kill()
    finally:
        kernel.CloseHandle(job)


def run_isolated(until):
    # Never reuse or remove a pre-existing profile. Seed data to suppress legacy import.
    profile = Path(os.environ['LOCALAPPDATA']) / QA_ID
    profile.mkdir(exist_ok=False)
    identity = profile.stat()
    try:
        (profile / 'data').mkdir()
        (profile / 'data/ws03-empty').touch(exist_ok=False)
        return supervise(until)
    finally:
        for _ in range(15):
            if not profile.exists():
                break
            require(not profile.is_symlink() and not profile.is_junction() and
                    os.path.samestat(profile.stat(), identity), 'QA profile identity changed')
            try:
                shutil.rmtree(profile)
                break
            except OSError:
                time.sleep(.4)
        require(not profile.exists(), 'QA profile cleanup incomplete')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--run-until', type=datetime.fromisoformat)
    parser.add_argument('--worker', action='store_true', help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.worker:
        require(not sys.stdin.isatty(), 'supervisor required')
        limit = float(sys.stdin.readline())
        require(0 < limit-time.monotonic() <= 570, 'invalid deadline')
        sys.exit(worker(limit))
    if args.run_until:
        require(args.run_until.tzinfo is not None, 'include UTC offset')
        budget(args.run_until.timestamp(), time.time())
    preflight()
    if args.run_until:
        sys.exit(run_isolated(args.run_until.timestamp()))
