# SPDX-License-Identifier: GPL-3.0-or-later
"""What a landmark recipe draws into: metre-based primitives, each with its own exterior color.

Kept apart from the compiler (architecture.py): the build cache keys a model by every module its recipe can import
(build_cache.py), and the compiler reaches most of the engine.
"""

import math
import re


def _number(value):
    value = float(value)
    if not math.isfinite(value):
        raise ValueError("A model coordinate must be finite.")
    return round(value, 4)


def _point(values):
    if len(values) != 3:
        raise ValueError("A model point needs three coordinates.")
    return [_number(v) for v in values]


class Model:
    """Local Y is up. Each primitive carries its own exterior material color."""

    def __init__(self):
        self.parts = []
        # What a recipe declares for the far city (harness/landmark_generic.py massing_proxy): body height and
        # roof, and the vertical elements; never written to the scene.
        self.massing = {}

    def _add(self, kind, color, **fields):
        if not re.fullmatch(r"#[a-fA-F0-9]{6}", color):
            raise ValueError(f"Expected a six-digit material color, got {color!r}.")
        self.parts.append(dict(kind=kind, color=color, **fields))

    def box(self, center, size, color, yaw=0):
        self._add("box", color, center=_point(center), size=_point(size), yaw=_number(yaw))

    def cylinder(self, center, radius_top, radius_bottom, height, color, sides=24, yaw=0):
        self._add(
            "cylinder",
            color,
            center=_point(center),
            top=_number(radius_top),
            bottom=_number(radius_bottom),
            height=_number(height),
            sides=int(sides),
            yaw=_number(yaw),
        )

    def beam(self, start, end, radius, color, sides=8):
        self._add(
            "beam", color, start=_point(start), end=_point(end), radius=_number(radius), sides=int(sides)
        )

    def sphere(self, center, size, color, sides=16):
        self._add("sphere", color, center=_point(center), size=_point(size), sides=int(sides))

    def mesh(self, vertices, faces, color):
        vertices = [_point(vertex) for vertex in vertices]
        triangles = [[int(index) for index in face] for face in faces]
        if not triangles or any(
            len(face) != 3 or min(face) < 0 or max(face) >= len(vertices) for face in triangles
        ):
            raise ValueError("A mesh must reference valid triangles.")
        self._add("mesh", color, vertices=vertices, faces=triangles)


def draw(recipe, frame):
    """The parts of one landmark. They depend on the recipe and the frame only, so the build cache can keep them."""
    model = Model()
    recipe(model, frame)
    if not model.parts:
        raise ValueError(f"Empty landmark model for {frame['id']}.")
    return model.parts
