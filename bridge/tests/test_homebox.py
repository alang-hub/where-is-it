import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from app.homebox import (  # noqa: E402
    build_path_map,
    looks_like_item,
    looks_like_location,
    normalize_entity,
    subtree_ids,
)


class NormalizeTests(unittest.TestCase):
    def test_maps_camel_case_fields(self):
        raw = {
            "id": "abc",
            "name": " 充电器 ",
            "description": "白色",
            "parentId": "loc1",
            "entityType": {"id": 2, "name": "Item"},
            "tags": [{"id": "t1", "name": "电源"}],
            "attachments": [{"id": "a1"}, {"id": "a2"}],
            "updatedAt": "2026-11-01T00:00:00Z",
        }
        entity = normalize_entity(raw)
        self.assertEqual(entity["name"], "充电器")
        self.assertEqual(entity["parent_id"], "loc1")
        self.assertEqual(entity["tags"], ["电源"])
        self.assertEqual(entity["attachment_ids"], ["a1", "a2"])
        self.assertTrue(looks_like_item(entity))
        self.assertFalse(looks_like_location(entity))


class TreeTests(unittest.TestCase):
    entities = [
        {"id": "home", "name": "家", "parent_id": None, "type_name": "location"},
        {"id": "bed", "name": "主卧", "parent_id": "home", "type_name": "location"},
        {"id": "wardrobe", "name": "衣柜", "parent_id": "bed", "type_name": "location"},
        {"id": "passport", "name": "护照", "parent_id": "wardrobe", "type_name": "item"},
    ]

    def test_path_map_for_location(self):
        paths = build_path_map(self.entities)
        self.assertEqual(paths["wardrobe"], "家 › 主卧 › 衣柜")

    def test_path_map_includes_entity_itself(self):
        paths = build_path_map(self.entities)
        self.assertEqual(paths["passport"], "家 › 主卧 › 衣柜 › 护照")

    def test_subtree_contains_descendant_locations(self):
        locations = [e for e in self.entities if e["type_name"] == "location"]
        self.assertEqual(subtree_ids(locations, "bed"), {"bed", "wardrobe"})

    def test_subtree_of_leaf_is_itself(self):
        locations = [e for e in self.entities if e["type_name"] == "location"]
        self.assertEqual(subtree_ids(locations, "wardrobe"), {"wardrobe"})


if __name__ == "__main__":
    unittest.main()
