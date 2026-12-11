import csv
import importlib.util
import json
import math
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


SCRIPT = Path(__file__).with_name("import_tracks.py")


class ImportTracksTest(unittest.TestCase):
    def setUp(self):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        self.root = Path(workspace.name)
        self.output = self.root / "preview.json"

    def write_csv(self, name, columns, rows):
        path = self.root / name
        with path.open("w", newline="", encoding="utf-8") as stream:
            writer = csv.writer(stream)
            writer.writerow(columns)
            writer.writerows(rows)
        return path

    def convert(self, source, *flags):
        return subprocess.run(
            [sys.executable, str(SCRIPT), str(source), str(self.output), "--site", "D", *map(str, flags)],
            capture_output=True,
            text=True,
        )

    def test_csv_needs_canonical_confirmation_and_uses_paired_meta(self):
        source = self.write_csv(
            "clip_STD_TRK.csv",
            ("id", "frame", "x", "y", "heading", "width", "height"),
            [(17, 103, 1.0, 2.0, 360, 4.4, 1.5), (17, 100, -2, 3, 90, 4.4, 1.5)],
        )
        meta = self.write_csv("clip_STD_TRK_META.csv", ("id", "class"), [(17, 3)])
        denied = self.convert(source, "--meta", meta)
        self.assertNotEqual(denied.returncode, 0)
        self.assertIn("--canonical-std", denied.stderr)
        self.assertFalse(self.output.exists())

        result = self.convert(source, "--canonical-std", "--meta", meta, "--ego-id", 17)
        self.assertEqual(result.returncode, 0, result.stderr)
        payload = json.loads(self.output.read_text(encoding="utf-8"))
        self.assertEqual(payload["schema"], "vrud-preview/v1")
        self.assertEqual(payload["id"], "clip")
        self.assertEqual(payload["map"], {"roads": [], "markings": []})
        self.assertEqual(payload["source"], "local")
        self.assertEqual(payload["fps"], 29.97002997002997)
        self.assertEqual((payload["start_frame"], payload["end_frame"], payload["ego_id"]), (100, 103, 17))
        self.assertEqual(payload["tracks"], [{
            "id": 17, "class_name": "pedestrian", "length_m": 4.4, "width_m": 1.5,
            "samples": [[100, -2.0, 3.0, 90.0], [103, 1.0, 2.0, 0.0]],
        }])

    def test_conflicting_meta_cannot_reinterpret_a_class(self):
        source = self.write_csv(
            "clip.csv",
            ("id", "frame", "x", "y", "heading", "width", "height", "class"),
            [(17, 103, 1.0, 2.0, 0, 4.4, 1.5, 3)],
        )
        meta = self.write_csv("meta.csv", ("id", "class"), [(17, 6)])
        result = self.convert(source, "--canonical-std", "--meta", meta)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("disagree", result.stderr)
        self.assertFalse(self.output.exists())

    def test_output_conflict_preserves_existing_preview(self):
        source = self.write_csv(
            "clip.csv",
            ("id", "frame", "x", "y", "heading", "width", "height", "class"),
            [(17, 103, 1.0, 2.0, 0, 4.4, 1.5, 3)],
        )
        self.output.write_text("existing preview", encoding="utf-8")
        denied = self.convert(source, "--canonical-std")
        self.assertNotEqual(denied.returncode, 0)
        self.assertEqual(self.output.read_text(encoding="utf-8"), "existing preview")

    def test_multicharacter_site_is_rejected(self):
        source = self.write_csv(
            "clip.csv",
            ("id", "frame", "x", "y", "heading", "width", "height", "class"),
            [(17, 103, 1.0, 2.0, 0, 4.4, 1.5, 3)],
        )
        denied = self.convert(source, "--canonical-std", "--site", "AB")
        self.assertNotEqual(denied.returncode, 0)
        self.assertFalse(self.output.exists())

    @unittest.skipUnless(importlib.util.find_spec("pyarrow"), "PyArrow is optional")
    def test_parquet_uses_compass_heading_preserves_gaps_and_keeps_engineering_context(self):
        import pyarrow as pa
        import pyarrow.parquet as pq

        source = self.root / "actors.parquet"
        pq.write_table(pa.table({
            "agent_id": [46, 46, 46, 51, 51, 51, 51], "frame": [10, 11, 15, 10, 11, 12, 16],
            "x": [1.0, 3.0, 3.0, 21.0, float("nan"), 20.0, 20.0], "y": [1.0, 2.0, 4.0, 5.0, 7.0, 9.0, 12.0],
            "source_std_heading_deg": [270.0, 3.0, 15.0, 90.0, 5.0, 20.0, -90.0],
            "heading": [1.0] * 7, "length": [2.0] * 3 + [8.0] * 4, "width": [0.5] * 3 + [3.0] * 4,
            "class_name": ["motorcycle"] * 3 + ["engineering_vehicle"] * 4,
            "is_observed": [True, False, True, True, True, True, True],
            "valid": [True, True, True, True, True, False, True],
        }), source)
        result = self.convert(source, "--start-frame", 10, "--end-frame", 15, "--fps", 24)
        self.assertEqual(result.returncode, 0, result.stderr)
        payload = json.loads(self.output.read_text(encoding="utf-8"))
        self.assertEqual((payload["start_frame"], payload["end_frame"], payload["fps"], payload["ego_id"]), (10, 15, 24, None))
        self.assertEqual(payload["tracks"], [
            {"id": 46, "class_name": "motorcycle", "length_m": 2.0, "width_m": 0.5,
             "samples": [[10, 1.0, 1.0, 270.0], [15, 3.0, 4.0, 15.0]]},
            {"id": 51, "class_name": "engineering_vehicle", "length_m": 8.0, "width_m": 3.0,
             "samples": [[10, 21.0, 5.0, 90.0]]},
        ])

    @unittest.skipUnless(importlib.util.find_spec("pyarrow"), "PyArrow is optional")
    def test_mathematical_heading_alone_is_never_treated_as_compass(self):
        import pyarrow as pa
        import pyarrow.parquet as pq

        source = self.root / "actors.parquet"
        pq.write_table(pa.table({
            "agent_id": [12], "frame": [10], "x": [1.0], "y": [2.0], "heading": [1.57],
            "length": [2.0], "width": [1.0], "class_name": ["bicycle"],
        }), source)
        result = self.convert(source)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("compass", result.stderr)
        self.assertFalse(self.output.exists())

    @unittest.skipUnless(importlib.util.find_spec("pyarrow"), "PyArrow is optional")
    def test_frozen_actor_schema_converts_mathematical_radians_to_compass_degrees(self):
        import pyarrow as pa
        import pyarrow.parquet as pq

        source = self.root / "actors.parquet"
        pq.write_table(pa.table({
            "source_row_index": [0, 1, 2], "frame": [16, 17, 19], "agent_id": [12, 12, 12],
            "x": [1.0, 2.0, 3.0], "y": [2.0, 3.0, 4.0], "length": [2.0] * 3, "width": [1.0] * 3,
            "heading": [math.pi, 0.0, -math.pi / 2], "lon_velocity": [0.0] * 3, "lat_velocity": [0.0] * 3,
            "lon_acceleration": [0.0] * 3, "lat_acceleration": [0.0] * 3, "class_name": ["bicycle"] * 3,
            "class_code": pa.array([4] * 3, type=pa.int8()), "mobile": [True] * 3,
        }), source)
        result = self.convert(source)
        self.assertEqual(result.returncode, 0, result.stderr)
        payload = json.loads(self.output.read_text(encoding="utf-8"))
        self.assertEqual(payload["tracks"][0]["samples"], [
            [16, 1.0, 2.0, 270.0], [17, 2.0, 3.0, 90.0], [19, 3.0, 4.0, 180.0],
        ])


    @unittest.skipUnless(importlib.util.find_spec("pyarrow"), "PyArrow is optional")
    def test_optional_speed_uses_both_native_components_and_missing_is_not_zero(self):
        import pyarrow as pa
        import pyarrow.parquet as pq
        sys.path.insert(0, str(SCRIPT.parent))
        from import_tracks import parquet_rows, preview
        from types import SimpleNamespace

        source = self.root / "actors.parquet"
        pq.write_table(pa.table({
            "agent_id": [1, 1], "frame": [0, 1], "x": [0.0, 1.0], "y": [0.0, 1.0],
            "source_std_heading_deg": [90.0, 90.0], "length": [2.0, 2.0], "width": [1.0, 1.0],
            "class_name": ["bicycle", "bicycle"], "lon_velocity": [3.0, None], "lat_velocity": [4.0, 1.0],
        }), source)
        args = SimpleNamespace(start_frame=None, end_frame=None, ego_id=None, input=source,
                               id='test', title='test', site='A', fps=30.0)
        samples = preview(parquet_rows(source, include_speed=True), args)['tracks'][0]['samples']
        self.assertAlmostEqual(samples[0][4], 18.0)
        self.assertEqual(len(samples[1]), 4)


if __name__ == "__main__":
    unittest.main()
