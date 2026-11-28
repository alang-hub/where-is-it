import os
import sys
import unittest
from datetime import date

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from app import reminders as rules  # noqa: E402


TODAY = date(2026, 11, 28)


class StateTests(unittest.TestCase):
    def test_overdue(self):
        self.assertEqual(rules.state(date(2026, 11, 1), TODAY, 30), "overdue")

    def test_due_today_is_due_soon(self):
        self.assertEqual(rules.state(TODAY, TODAY, 30), "due_soon")

    def test_boundary_of_window(self):
        # 30 天窗口，第 30 天算即将到期，第 31 天不算
        self.assertEqual(rules.state(date(2026, 12, 28), TODAY, 30), "due_soon")
        self.assertEqual(rules.state(date(2026, 12, 29), TODAY, 30), "ok")

    def test_zero_advance_means_today_only(self):
        self.assertEqual(rules.state(TODAY, TODAY, 0), "due_soon")
        self.assertEqual(rules.state(date(2026, 11, 29), TODAY, 0), "ok")

    def test_snooze_pushes_state_out(self):
        due = date(2026, 11, 20)
        snoozed = date(2027, 1, 20)
        self.assertEqual(rules.state(due, TODAY, 30), "overdue")
        self.assertEqual(rules.state(due, TODAY, 30, snoozed), "ok")

    def test_days_left_is_negative_when_overdue(self):
        self.assertEqual(rules.days_left(date(2026, 11, 20), TODAY), -8)


class ParseTests(unittest.TestCase):
    def test_parse_iso_date(self):
        self.assertEqual(rules.parse_date("2027-01-31"), date(2027, 1, 31))

    def test_parse_with_time_suffix(self):
        self.assertEqual(rules.parse_date("2027-01-31T00:00:00Z"), date(2027, 1, 31))

    def test_parse_invalid_raises(self):
        with self.assertRaises(ValueError):
            rules.parse_date("2027/01/31")

    def test_parse_empty_is_none(self):
        self.assertIsNone(rules.parse_date(""))


class SummarizeTests(unittest.TestCase):
    def test_outside_window_returns_none(self):
        row = {"id": 1, "item_id": "x", "item_name": "空调", "due_date": "2028-01-01",
               "advance_days": 30, "status": "active"}
        self.assertIsNone(rules.summarize(row, TODAY, 30))

    def test_overdue_entry_has_label_data(self):
        row = {"id": 2, "item_id": "x", "item_name": "护照", "kind": "expiry",
               "due_date": "2026-11-01", "advance_days": 30, "status": "active"}
        entry = rules.summarize(row, TODAY, 30)
        self.assertIsNotNone(entry)
        self.assertEqual(entry["state"], "overdue")
        self.assertEqual(entry["days_left"], -27)

    def test_sort_puts_overdue_first(self):
        entries = [
            {"state": "due_soon", "due_date": "2026-12-01"},
            {"state": "overdue", "due_date": "2026-11-01"},
        ]
        self.assertEqual(sorted(entries, key=rules.sort_key)[0]["state"], "overdue")


if __name__ == "__main__":
    unittest.main()
