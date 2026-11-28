import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from app.search import normalize, score_item, search_items, tokenize  # noqa: E402

ITEMS = [
    {
        "id": "1",
        "name": "小米 65W 充电器",
        "description": "白色，插头可折叠",
        "location_path": "家 › 书房 › 抽屉",
        "tags": ["电源"],
        "updated_at": "2026-11-01T10:00:00",
    },
    {
        "id": "2",
        "name": "护照",
        "description": "深红色封面",
        "location_path": "家 › 主卧 › 衣柜 › 顶层收纳盒",
        "updated_at": "2026-10-01T10:00:00",
    },
    {
        "id": "3",
        "name": "充电线",
        "description": "Type-C，1 米",
        "location_path": "家 › 书房 › 抽屉",
        "updated_at": "2026-09-01T10:00:00",
    },
]


class NormalizeTests(unittest.TestCase):
    def test_fullwidth_and_case(self):
        self.assertEqual(normalize("Ｔｙｐｅ－Ｃ　线"), "type c 线")

    def test_tokenize_chinese_bigrams(self):
        tokens = tokenize("充电头")
        self.assertIn("充电", tokens)
        self.assertIn("充电头", tokens)

    def test_tokenize_drops_stopwords(self):
        self.assertEqual(tokenize("我的在哪"), [])


class RankingTests(unittest.TestCase):
    def test_exact_name_wins(self):
        results = search_items(ITEMS, "护照")
        self.assertEqual(results[0]["id"], "2")
        self.assertGreater(results[0]["_score"], 100)

    def test_synonym_finds_charger(self):
        results = search_items(ITEMS, "充电头")
        self.assertEqual(results[0]["id"], "1")

    def test_stopword_only_returns_nothing(self):
        self.assertEqual(search_items(ITEMS, "我的在哪"), [])

    def test_location_path_matches(self):
        results = search_items(ITEMS, "主卧")
        self.assertEqual([r["id"] for r in results], ["2"])

    def test_note_matches(self):
        results = search_items(ITEMS, "折叠")
        self.assertEqual(results[0]["id"], "1")

    def test_no_match_returns_empty(self):
        self.assertEqual(search_items(ITEMS, "钻石项链"), [])

    def test_score_is_monotonic_for_exact_vs_partial(self):
        exact = score_item("护照", ITEMS[1])
        partial = score_item("护", ITEMS[1])
        self.assertGreater(exact, partial)


if __name__ == "__main__":
    unittest.main()
