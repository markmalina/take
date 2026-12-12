import json
import tempfile
import unittest
from datetime import date
from pathlib import Path
from types import SimpleNamespace

from collect import meals, one, run


class TestSources(unittest.TestCase):
    def test_nutrition(self):
        rows = list(
            meals(
                "| Продукт | ккал | Б | Ж | У | Сахар | Клетчатка |\n|Рис, 50 г|170|3,1|0|38|—|1|\n|Нут готовый, 40 г|78|5|1|2|0|2|\n|Итого|248|8|1|40|—|3|",
                "2026-01-02",
                "fixture",
            )
        )
        self.assertEqual(len(rows), 2)
        self.assertIn("сухой", rows[0]["meal"]["basis"])
        self.assertEqual(rows[1]["meal"]["basis"], "готовое")
        self.assertEqual(rows[0]["meal"]["calculated"]["protein"], 3.1)
        self.assertNotIn("sugar", rows[0]["meal"]["calculated"])

    def test_private_corrections_and_replay(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            d = date(2026, 1, 1)
            args = SimpleNamespace(
                end=d,
                start=None,
                watch=15,
                repo=[],
                diary=root,
                inbox=root,
                output=root / "out",
            )
            payload = dict(
                title="Тест", source="fixture", detail="Первая версия", id="e"
            )
            (root / "2026-01-01.json").write_text(
                json.dumps(
                    dict(
                        events=[
                            payload,
                            dict(payload, detail="Исправление", correctionOf="e"),
                        ]
                    )
                )
            )
            run(args)
            file = args.output / "Take-2026-01-01.json"
            tm = file.stat().st_mtime_ns
            run(args)
            self.assertEqual(tm, file.stat().st_mtime_ns)
            self.assertTrue((args.output / "Take-2025-12-31.json").is_file())
            data = one(d, args)["events"]
            self.assertEqual(len(data), 1)
            self.assertFalse(data[0]["public"])
            self.assertEqual(data[0]["prior"][0]["detail"], "Первая версия")
            self.assertEqual(data[0]["detail"], "Исправление")
