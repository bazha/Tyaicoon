# SPDX-License-Identifier: GPL-3.0-or-later
"""Read the render and properties files of tiles, whichever area options wrote them. Every reader of tile files goes
through here; game/src/tile-file.js is the same for the browser and the Node scripts."""

import json
from pathlib import Path

from . import tile_binary
from .tile_trim import expand

JSON_SUFFIX = ".json"
# Endings of the names of tile files and packs.
SUFFIXES = (JSON_SUFFIX, tile_binary.SUFFIX)


def loads(data):
    """The record in a tile file's bytes, JSON or binary (tile_binary.py)."""
    return tile_binary.decode(data) if tile_binary.is_binary(data) else expand(json.loads(data))


def load(path):
    return loads(Path(path).read_bytes())


def render_paths(directory):
    """The single render files in a bundle directory."""
    return sorted(path for suffix in SUFFIXES for path in Path(directory).glob(f"tile-*{suffix}"))
