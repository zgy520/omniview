"""Measure the text session in separate Release processes, without a desktop shell."""
import gzip
import json
import re
import subprocess
import tempfile
from pathlib import Path

from text_search_csv_bench import BENCH_DIR, ROOT, run_test_once, summarize


def main():
    output = subprocess.check_output([
        'cargo', 'test', '-p', 'omniview-viewer-text', '--lib', '--release',
        '--no-run', '--message-format=json',
    ], cwd=ROOT, text=True, encoding='utf-8')
    exe = next(Path(m['executable']) for m in map(json.loads, output.splitlines())
               if m.get('executable') and m['target']['name'] == 'omniview_viewer_text')
    BENCH_DIR.mkdir(parents=True, exist_ok=True)
    report = {}
    with tempfile.TemporaryDirectory(dir=BENCH_DIR) as tmp:
        for style, eol in [('lf', b'\n'), ('cr', b'\r'), ('crlf', b'\r\n')]:
            plain = Path(tmp) / f'{style}.log'
            packed = plain.with_suffix('.log.gz')
            row = '2026-12-17T11:15:01Z INFO 日志记录 request=0123456789 response=200'.encode() + eol
            with plain.open('wb') as file, gzip.open(packed, 'wb', compresslevel=1) as gz:
                for target in (file, gz):
                    for _ in range(499):
                        target.write(row * 1000)
                    target.write(row * 999 + b'ERROR needle')
            for path in (plain, packed):
                runs = [run_test_once(exe, 'session::tests::bench_history_log', re.compile(r'OV_HISTORY_JSON=(\{.*\})'),
                                      {'OV_HISTORY_LOG': str(path)}) for _ in range(3)]
                report[path.name] = {'samples': runs, 'summary': summarize(runs)}
                print(path.name, {k: v['p50'] for k, v in summarize(runs).items()})
    (BENCH_DIR / 'l4_history.json').write_text(json.dumps(report, indent=2), encoding='utf-8')


if __name__ == '__main__':
    main()
