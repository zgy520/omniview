"""Determinism and source-ground-truth checks for the investigation fixture."""
import hashlib
from pathlib import Path
import tempfile
import unittest

from log_investigation_gen import generate, ORDER, PAYMENT, AMOUNT


class LogInvestigationFixture(unittest.TestCase):
    def test_determinism_and_independent_ground_truth(self):
        with tempfile.TemporaryDirectory() as tmp:
            a = Path(tmp) / "a.log"
            b = Path(tmp) / "b.log"
            ma = generate(a, rows=2000, seed=4711)
            mb = generate(b, rows=2000, seed=4711)
            self.assertEqual(ma, mb)
            raw = a.read_bytes()
            self.assertEqual(raw, b.read_bytes())
            self.assertEqual(ma["sha256"], hashlib.sha256(raw).hexdigest())
            lines = raw.decode("utf-8").splitlines()
            self.assertEqual(len(lines), ma["rows"])
            found = [i for i, line in enumerate(lines, 1) if ORDER in line]
            self.assertEqual(found, ma["order_hit_lines"])
            self.assertEqual(found[-2:], ma["last_two_order_matches"])
            self.assertFalse(any(ORDER in line for line in lines[-100:]))
            for key, expected_event in [("capture_line", "payment.captured"), ("paid_line", "order.paid")]:
                line = lines[ma[key] - 1]
                self.assertIn(expected_event, line)
                self.assertIn(f"payId={PAYMENT}", line)
                self.assertIn(f"amount_fen={AMOUNT}", line)
            self.assertEqual(ma["capture_line"] - ma["reconciled_line"], 17)
            self.assertGreater(len(lines[ma["oversize_line"] - 1].encode("utf-8")), 512 * 1024)
            self.assertIn("endMarker=QA-TAIL", lines[ma["oversize_line"] - 1])
            for line_no in ma["timeout_stack_lines"]:
                self.assertTrue(lines[line_no - 1].startswith("    at "))
            self.assertGreater(lines[ma["out_of_order_line"] - 1][:23], lines[-1][:23])
            self.assertEqual(sum(ma["physical_level_counts"].values()), len(lines))


if __name__ == "__main__":
    unittest.main()
