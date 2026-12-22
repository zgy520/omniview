"""Prepare/score the three EXP-22 native desktop tasks. Never controls the desktop.

`prepare FILE` creates a blank capture sheet in alternating application order.
`score FILE` validates complete external measurements; engine baselines cannot be inputs.
"""
import argparse
import json
import math
from pathlib import Path
from statistics import mean, median

from text_search_csv_bench import percentile

TASKS = ('locate_return', 'switch_ten', 'mixed_five')
APPS = ('omniview', 'explorer')


def template(runs):
    if runs < 30:
        raise ValueError('At least 30 runs per application and task required')
    return {
        'method': 'native-desktop-external', 'runs': runs,
        'configuration': {k: '' for k in ('date', 'windows_build', 'hardware_display', 'release_revision',
                          'explorer_settings', 'omniview_settings', 'sample_set', 'cache_tier', 'timer')},
        'external_overhead_ms': None,
        'tasks': {task: [{'app': app, 'elapsed_ms': None, 'operations': None}
                         for _ in range(runs) for app in APPS] for task in TASKS},
    }


def valid_number(value):
    return type(value) in (float, int) and math.isfinite(value)


def score(sheet):
    runs = sheet['runs']
    if type(runs) is not int or runs < 30 or sheet['method'] != 'native-desktop-external':
        raise ValueError('Expected a completed native measurement sheet with >=30 repetitions')
    required = template(30)['configuration']
    if not all(isinstance(sheet['configuration'].get(k), str) and sheet['configuration'][k].strip() for k in required):
        raise ValueError('Configuration, timing method and cache tier must be recorded')
    overhead = sheet['external_overhead_ms']
    if not valid_number(overhead) or overhead < 0:
        raise ValueError('External timing overhead must be recorded separately')
    results = {}
    for task in TASKS:
        rows = sheet['tasks'][task]
        if len(rows) != 2 * runs:
            raise ValueError(f'Incomplete pairs: {task}')
        for i, row in enumerate(rows):
            if row['app'] != APPS[i % 2] or not valid_number(row['elapsed_ms']) or row['elapsed_ms'] <= 0:
                raise ValueError(f'Invalid external timing or application order: {task} {i + 1}')
            if type(row['operations']) is not int or row['operations'] < 1:
                raise ValueError(f'Missing action count: {task} {i + 1}')
        times = [[row['elapsed_ms'] for row in rows[i::2]] for i in range(2)]
        result = {app: {'runs': runs, 'p50_ms': median(times[i]), 'p95_ms': percentile(times[i], 95),
                        'p50_operations': median(row['operations'] for row in rows[i::2])}
                  for i, app in enumerate(APPS)}
        result['p50_ratio'] = median(times[0]) / median(times[1])
        results[task] = result
    average = mean(task['p50_ratio'] for task in results.values())
    return {'configuration': sheet['configuration'], 'external_overhead_ms': overhead,
            'tasks': results, 'mean_ratio': average,
            'within_relative_targets': average <= .70 and results['switch_ten']['p50_ratio'] <= .50,
            'slower_tasks_requiring_explanation': [k for k, v in results.items() if v['p50_ratio'] > 1]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    prep = commands.add_parser('prepare')
    prep.add_argument('file', type=Path)
    prep.add_argument('--runs', type=int, default=30)
    commands.add_parser('score').add_argument('file', type=Path)
    args = parser.parse_args()
    try:
        if args.command == 'prepare':
            sheet = template(args.runs)
            with args.file.open('x', encoding='utf-8') as stream:
                json.dump(sheet, stream, indent=2)
        else:
            print(json.dumps(score(json.loads(args.file.read_text(encoding='utf-8-sig'))), indent=2, ensure_ascii=False))
    except (KeyError, TypeError, ValueError, OSError) as err:
        parser.exit(1, f'{err}\n')


if __name__ == '__main__':
    main()
