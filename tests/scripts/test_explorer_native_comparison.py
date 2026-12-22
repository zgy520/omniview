import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'bench'))
from explorer_native_comparison import score, template


class ExplorerComparisonTest(unittest.TestCase):
    def test_requires_external_pairs_and_scores_unrounded_ratios(self):
        sheet = template(30)
        with self.assertRaises(ValueError):
            score(sheet)
        sheet['configuration'] = dict.fromkeys(sheet['configuration'], 'synthetic test')
        sheet['external_overhead_ms'] = 5
        for task, rows in sheet['tasks'].items():
            for row in rows:
                row.update(elapsed_ms=10 if row['app'] == 'explorer' else 5, operations=3)
        self.assertTrue(score(sheet)['within_relative_targets'])
        self.assertEqual(score(sheet)['tasks']['mixed_five']['omniview']['p50_ms'], 5)
        for row in sheet['tasks']['switch_ten'][::2]:
            row['elapsed_ms'] = 5.001
        self.assertFalse(score(sheet)['within_relative_targets'])
        sheet['tasks']['switch_ten'].pop()
        with self.assertRaises(ValueError):
            score(sheet)
