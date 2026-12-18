"""T2 Release benchmark: first and repeated reveals at the middle/end of a 10 MiB GB18030 line.

Build with cargo build --release -p omniview-wiring --features ipc-contract --example ipc_contract.
Pass --exe and optionally --baseline-exe; baselines are expected to misdecode the context.
Cold here means a fresh bridge/session with no reveal checkpoints, not a cold OS disk cache.
"""
import argparse
import json
import subprocess
import sys
import time
from pathlib import Path

from reader_bench import GEN_DIR, ROOT, _windows_peak_rss_mb, summarize_runs

sys.path.insert(0, str(ROOT / 'tests/generators'))
from text_gen import generate_gb_reveal


def measure(exe: Path, fixture: Path, raw: bytes, hit: int) -> dict:
    with subprocess.Popen([str(exe), '--serve'], cwd=ROOT, stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE) as proc:
        try:
            assert json.loads(proc.stdout.readline())['ready']
            seq = 0

            def request(command, args):
                nonlocal seq
                seq += 1
                proc.stdin.write((json.dumps(dict(id=seq, command=command, args=args)) + '\n').encode())
                proc.stdin.flush()
                reply = json.loads(proc.stdout.readline())
                assert reply['ok'], reply
                return reply['value']

            # This bridge is a fresh engine and never changes history policy.
            doc = request('doc_open', {'uri': fixture.as_uri(), 'history': {'recentEpoch': 1}})['doc_id']
            def invoke(action, payload):
                return request('doc_invoke', dict(docId=doc, action=action, payload=payload, requestId=seq+1))

            invoke('text.set_encoding', {'encoding_name': 'GB18030'})
            results = {}
            correct = True
            for kind in ('cold', 'repeat'):
                start = time.perf_counter_ns()
                s = invoke('text.read_full_line', dict(line_number=0, max_bytes=16384,
                           around_byte=hit, around_end_byte=hit + 8))
                results[kind + '_ms'] = (time.perf_counter_ns() - start) / 1e6
                encoded = s['text'].encode('gb18030')
                pos = s['byte_offset']
                # Returning garbled but round-trippable text is possible at a trail-byte
                # offset: check the entire continuous Unicode context, not just the bytes.
                before = raw[:pos].decode('gb18030', errors='replace')
                whole = raw.decode('gb18030')
                correct &= (whole.startswith(before + s['text']) and
                            encoded == raw[pos:pos+len(encoded)] and 0 < len(encoded) <= 65536)
                a, b = s['highlight_range']
                assert s['text'].encode('utf-16-le')[2*a:2*b].decode('utf-16-le') == '关键错误'
            results['context_ok'] = bool(correct)
            if sys.platform == 'win32':
                results['bridge_peak_mib'] = _windows_peak_rss_mb(int(proc._handle))
            request('doc_close', {'docId': doc})
            return results
        finally:
            proc.stdin.close()
            try:
                proc.wait(timeout=15)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--exe', type=Path, required=True)
    parser.add_argument('--baseline-exe', type=Path)
    parser.add_argument('--runs', type=int, default=9)
    args = parser.parse_args()
    if args.runs < 1:
        parser.error('--runs must be positive')
    out = GEN_DIR / 'bench'
    out.mkdir(exist_ok=True, parents=True)
    fixture = out / 'gb18030_reveal_10mib.txt'
    positions = generate_gb_reveal(fixture, large=True)
    raw = fixture.read_bytes()
    versions = [('current', args.exe.resolve(strict=True))]
    if args.baseline_exe:
        versions.insert(0, ('baseline', args.baseline_exe.resolve(strict=True)))
    rows = {}
    for i in range(args.runs):
        for name, exe in (versions if i % 2 == 0 else reversed(versions)):
            for pos_name, hit in zip(('middle', 'tail'), positions):
                sample = measure(exe, fixture, raw, hit)
                if name == 'current' and not sample['context_ok']:
                    raise AssertionError(f'{pos_name}: incorrect window')
                rows.setdefault(f'{name}:{pos_name}', []).append(sample)
    summary = {key: summarize_runs(samples) for key, samples in rows.items()}
    (out / 'gb_reveal.json').write_text(json.dumps(dict(summary=summary, samples=rows), indent=2))
    print(json.dumps(summary, indent=2))


if __name__ == '__main__':
    main()
