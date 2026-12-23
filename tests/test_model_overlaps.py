# SPDX-License-Identifier: GPL-3.0-or-later
import copy
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np
import shapely

from harness.architecture import Model
from harness.layers import architecture
from harness.model_overlaps import _near_pairs, settle
from harness.model_surfaces import _sides, _Surfaces

WALL, TRIM, GLASS = "#c8b89a", "#8a4a3c", "#39434a"
FRONT = _sides([(0, 0), (6, 0), (6, 4), (0, 4)])[2]      # any one wall of a house, 6 m long


def area(part, axis=None, level=None):
    """The area of a mesh, or of its triangles that lie in the plane axis = level."""
    points = np.array(part["vertices"])[np.array(part["faces"])]
    if axis is not None:
        points = points[np.abs(points[:, :, axis] - level).max(axis=1) < 1e-6]
    return float(np.linalg.norm(np.cross(points[:, 1] - points[:, 0], points[:, 2] - points[:, 0]), axis=1).sum()) / 2


def house(*trims):
    """A plastered box of a house, with pieces of trim (from, to, low, high, colour, distance off the wall) on one wall."""
    surfaces, model = _Surfaces(), Model()
    surfaces.prism([(0, 0), (6, 0), (6, 4), (0, 4)], 0, 3, WALL, "#6a3b30")
    for start, end, low, high, color, out in trims:
        surfaces.wall(FRONT, start / 6, end / 6, low, high, color, out)
    surfaces.finish(model)
    return model.parts


class SettleTest(unittest.TestCase):
    def test_a_model_without_overlaps_is_returned_as_it_was(self):
        parts = house((1, 2, 1, 2, TRIM, 0.05))
        self.assertIs(settle(parts), parts)

    def test_the_wall_is_sunk_under_trim_in_its_own_plane(self):
        parts = house((1, 3, 1, 2, TRIM, 0.0))
        wall, _, trim = settle(parts)
        self.assertEqual(trim, parts[2])
        level = trim["vertices"][0]
        axis = next(k for k in range(3) if np.ptp(np.array(trim["vertices"])[:, k]) == 0)
        before, after = (area(part, axis, level[axis]) for part in (parts[0], wall))
        self.assertLess(after, before - 1.95)
        self.assertGreater(after, before - 2)                 # it still runs a little way under the trim
        # What was there is 15 mm deeper, for a distance at which the trim is not drawn.
        inward = np.sign(np.array(wall["vertices"])[:, axis].mean() - level[axis])
        self.assertGreater(area(wall, axis, level[axis] + 0.015 * inward), before - after)
        self.assertEqual(np.ptp(np.array(wall["vertices"]), axis=0).tolist(), [6, 3, 4])

    def test_the_face_in_front_stays_whichever_is_larger(self):
        # A plinth passes 9 mm over the foot of a door frame: what is under it can never be seen.
        parts = house((0, 6, 0, 0.6, "#5a5f64", 0.06), (2, 3, 0, 2, TRIM, 0.051))
        settled = settle(parts)
        self.assertEqual(settled[2], parts[2])
        axis = next(k for k in range(3) if np.ptp(np.array(parts[3]["vertices"])[:, k]) == 0)
        self.assertAlmostEqual(area(settled[3], axis, parts[3]["vertices"][0][axis]), 1.4, delta=0.03)

    def test_a_centimetre_and_a_half_is_room_enough(self):
        parts = house((1, 3, 1, 2, TRIM, 0.015))
        self.assertIs(settle(parts), parts)

    def test_a_thin_part_has_its_back_for_a_floor(self):
        model = Model()
        model.box((0, 1, 0), (2, 2, 0.012), GLASS)
        model.box((0, 1, 0.003), (0.5, 0.5, 0.006), TRIM)     # level with the front of the pane
        pane = settle(model.parts)[0]
        self.assertAlmostEqual(area(pane, 2, 0.006), 4 - 0.25, places=1)
        self.assertAlmostEqual(area(pane, 2, -0.006), 4, places=6)
        self.assertEqual(sorted({v[2] for v in pane["vertices"]}), [-0.006, 0.006])
        # Level with both sides, it leaves one floor in the middle, and no window through the pane.
        model.parts[1] = dict(model.parts[1], center=[0, 1, 0], size=[0.5, 0.5, 0.012])
        pane = settle(model.parts)[0]
        self.assertAlmostEqual(area(pane, 2, 0), 0.25, places=1)

    def test_strips_that_cross_on_opposite_sides_of_a_thin_panel_leave_no_hole(self):
        # Each side of the panel is hollowed under its strips, and neither may count on the other where both are.
        def panel(*strips, thick=0.012):
            model = Model()
            model.box((0, 2, 0), (4, 4, thick), WALL)
            for x, y, wide, high, front, turn in strips:
                half = thick / 4
                if not turn:
                    model.box((x, y, half if front else -half), (wide, high, 2 * half), GLASS)
                    continue
                c, s = np.cos(turn), np.sin(turn)
                corners = [(x + c * u * wide / 2 - s * v * high / 2, y + s * u * wide / 2 + c * v * high / 2) for u, v in ((-1, -1), (1, -1), (1, 1), (-1, 1))]
                z = 2 * half if front else -2 * half
                face = [[0, 1, 2], [0, 2, 3]] if front else [[0, 2, 1], [0, 3, 2]]
                model.parts.append(dict(kind="mesh", color=GLASS, vertices=[[float(a), float(b), z] for a, b in corners], faces=face))
            return model.parts

        cases = dict(
            crossing=panel((0.4, 2, 0.4, 2, True, 0), (0, 2.4, 2, 0.4, False, 0)),
            at_an_angle=panel((0.2, 2, 0.4, 2, True, 0.6), (0, 2.1, 2, 0.4, False, -0.3)),
            touching=panel((0.4, 2, 0.4, 2, True, 0), (-0.8, 2, 2, 0.4, False, 0)),
            on_one_place=panel((0.4, 2, 0.4, 2, True, 0), (0.4, 2, 0.4, 2, False, 0)),
            three=panel((0.4, 2, 0.4, 2, True, 0), (0, 2.4, 2, 0.4, False, 0), (0, 1.4, 2, 0.3, False, 0.2)),
            to_the_edge=panel((0.4, 2, 0.4, 4, True, 0), (0, 2.4, 4, 0.4, False, 0)),
            a_thicker_one=panel((0.4, 2, 0.4, 2, True, 0), (0, 2.4, 2, 0.4, False, 0), thick=0.0175),
            on_a_wall=panel((0.4, 2, 0.4, 2, True, 0), (0, 2.4, 2, 0.4, False, 0))
            + [dict(kind="box", color=TRIM, center=[0, 2, -0.106], size=[5, 5, 0.2], yaw=0.0)],
        )
        for name, parts in cases.items():
            with self.subTest(name):
                panel_part = settle(parts)[0]
                self.assertIsNot(panel_part, parts[0])
                points = np.array(panel_part["vertices"])[np.array(panel_part["faces"])][:, :, :2]
                self.assertAlmostEqual(shapely.union_all(shapely.polygons(points), grid_size=1e-5).area, 16, delta=1e-3)

    def test_a_floor_keeps_clear_of_other_faces(self):
        parts = house((1, 3, 1, 2, TRIM, 0.0), (0.5, 3.5, 0.5, 2.5, GLASS, -0.015))
        wall = settle(parts)[0]
        axis = next(k for k in range(3) if np.ptp(np.array(parts[2]["vertices"])[:, k]) == 0)
        level = parts[2]["vertices"][0][axis]
        inward = np.sign(np.array(wall["vertices"])[:, axis].mean() - level)
        depths = {round(abs(v[axis] - level), 4) for v in wall["vertices"] if 0 < (v[axis] - level) * inward < 0.1}
        self.assertEqual(len(depths), 1)
        self.assertGreaterEqual(min(depths) - 0.015, 0.0105)
        self.assertGreater(area(wall, axis, level + min(depths) * inward), 1.9)

    def test_like_finishes_and_buried_faces_are_left_alone(self):
        parts = house((1, 3, 1, 2, "#c8b89b", 0.0))
        self.assertIs(settle(parts), parts)
        model = Model()
        model.box((0, 1, 0), (2, 2, 2), WALL)
        model.box((2, 1, 0), (2, 2, 2), TRIM)                 # the two touch: no one sees between them
        self.assertIs(settle(model.parts), model.parts)

    def test_boxes_that_share_a_top_keep_the_smaller_and_a_spot_keeps_one_cover(self):
        model = Model()
        model.box((0, 1, 0), (4, 2, 4), WALL)
        model.box((0, 1.5, 0), (2, 1, 2), TRIM, yaw=0.3)
        model.box((0.5, 1.75, 0), (1, 0.5, 1), GLASS)
        settled = settle(model.parts)
        self.assertEqual([p["kind"] for p in settled], ["mesh", "mesh", "box"])
        tops = [area(p, 1, 2) if p["kind"] == "mesh" else 1 for p in settled]
        self.assertGreaterEqual(sum(tops), 16)
        self.assertLess(sum(tops), 16.05)

    def test_a_lit_mesh_keeps_its_light_and_a_lit_box_stays_whole(self):
        # The light of a box is one for all of it; that of a mesh follows from the place on it.
        parts = house((1, 2, 1, 2, GLASS, 0.0), (1.4, 1.6, 0.9, 2.1, TRIM, 0.0))
        parts[2]["illumination"] = "window"
        cut = settle(parts)[2]
        self.assertGreater(len(cut["faces"]), 2)
        self.assertEqual(cut["illumination"], "window")
        model = Model()
        model.box((0, 1, 0), (4, 2, 4), GLASS)
        model.box((0, 1.5, 0), (2, 1, 2), TRIM)
        self.assertEqual(settle(model.parts)[0]["kind"], "mesh")
        model.parts[0]["illumination"] = "window"
        self.assertIs(settle(model.parts), model.parts)

    def test_a_drum_covers_a_deck_but_is_not_cut_itself(self):
        model = Model()
        model.box((0, 0.5, 0), (4, 1, 4), WALL)
        model.cylinder((0, 0.5, 0), 1, 1, 1, TRIM)
        deck, drum = settle(model.parts)
        self.assertEqual(drum, model.parts[1])
        self.assertAlmostEqual(area(deck, 1, 1), 16 - 3.1, delta=0.05)

    def test_the_build_settles_only_when_the_area_asks_for_it(self):
        parts = house((1, 3, 1, 2, TRIM, 0.0))

        def built(**config):
            context, scene = SimpleNamespace(config=config), dict(buildings={}, geography={})
            models = [dict(target="house", parts=copy.deepcopy(parts))]
            with patch("harness.architecture.compile_architecture", return_value=models), patch("harness.streetscape.compile_streetscapes", return_value=[]):
                return architecture(context, scene, SimpleNamespace())[0]["parts"]

        self.assertEqual(built(), parts)
        self.assertEqual(built(settle_overlaps=False), parts)
        self.assertEqual(built(settle_overlaps=True), settle(parts))
        with self.assertRaisesRegex(ValueError, "true or false"):
            built(settle_overlaps="yes")

    def test_a_model_is_settled_again_only_when_it_changed(self):
        parts = house((1, 3, 1, 2, TRIM, 0.0))
        fresh = json.loads(json.dumps(settle(parts)))
        with tempfile.TemporaryDirectory() as folder, patch("harness.model_overlaps._near_pairs", wraps=_near_pairs) as work:
            for change, runs in ((parts, 1), (parts, 1), (parts[:2], 2)):
                models = [dict(target="house", parts=copy.deepcopy(change))]
                context = SimpleNamespace(config={"settle_overlaps": True}, build_cache=Path(folder) / "engine")
                with patch("harness.architecture.compile_architecture", return_value=models), patch("harness.streetscape.compile_streetscapes", return_value=[]):
                    settled = architecture(context, dict(buildings={}, geography={}), SimpleNamespace())[0]["parts"]
                self.assertEqual(work.call_count, runs)
                self.assertEqual(json.loads(json.dumps(settled)), fresh if change is parts else change)


if __name__ == "__main__":
    unittest.main()
