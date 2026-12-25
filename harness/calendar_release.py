# SPDX-License-Identifier: GPL-3.0-or-later
"""Put the decorations and the calendars of the districts on a joined city that is already released (docs/DEPLOY.md, Change the
season of a released city).

The tile export writes the calendar areas together with the city (calendar_areas.py). For a new season nothing else changes, so
this writes only them, from the files that the profiles of the districts name now. The ground and the squares come from the tiles
of the release. The tiles are only read."""

import json
import tempfile
from pathlib import Path
from types import SimpleNamespace

from deploy.scene_assets import calendar_area_files

from .calendar import schedule
from .calendar_areas import PROFILE_KEYS, check, compile_areas, refuse_homes, refuse_profile
from .context import area, write_bytes, write_json
from .decorations import compile_decorations, decorate, drawn_ground
from .scene_tiles import AREA_NAME, Frame, Source, layer_index
from .tile_files import loads
from .tile_packs import Reader
from .validation import checked_bytes


class Release:
    """The drawn ground and the squares of a released city. Reads the tiles that are asked for, each once."""

    def __init__(self, folder, manifest):
        self.folder, self.reader = folder, Reader(folder)
        self.frame = Frame(manifest["origin"], manifest["tile_size_m"])
        self.datum = manifest.get("terrain", {}).get("datum_m", 0)
        self.entries = {(entry["column"], entry["row"]): entry for entry in manifest["tiles"]}
        self.known = {}

    def tile(self, cell):
        """(ground, squares) of a tile."""
        if cell not in self.known:
            if cell not in self.entries:
                raise ValueError(f"The release has no tile at {cell}")
            entry = self.entries[cell]
            render = self.reader.json(entry) if entry.get("pack") else loads(checked_bytes(self.folder, entry["file"]))
            self.known[cell] = drawn_ground(render, self.datum), [f for f in render["geography"] if f["properties"].get("kind") == "plaza"]
        return self.known[cell]

    def ground(self, lon, lat):
        return self.tile(self.frame.cell(lon, lat))[0](lon, lat)

    def squares(self, places):
        """The squares that may reach the places. A square is only in the tile of its first corner, whose content bounds hold all
        of it."""
        def reaches(entry):
            west, south, east, north = entry.get("content_bounds") or entry["bbox"]
            return any(west <= lon <= east and south <= lat <= north for lon, lat in places)

        return [square for cell, entry in self.entries.items() if reaches(entry) for square in self.tile(cell)[1]]


def places_of(groups):
    for group in groups:
        yield from (site["at"] for site in group.get("sites", ()))
        yield from (post for string in group.get("strings", ()) for post in string["path"])


def district(detail, city, release, clock, folder):
    """The scene of a district with nothing but what it puts up on some days, on the ground of the city. None without any."""
    context = SimpleNamespace(config=None, reference=lambda name: Path(city["_directory"]) / name)
    context.config = config = area(str(context.reference(f"{detail['id']}.json")))
    if not any(config.get(key) for key in PROFILE_KEYS):
        return None
    if config["bbox"] != detail["bbox"]:
        raise ValueError(f"The profile of district {detail['id']!r} has other bounds than the released city. Build the city again")
    # A district without a clock in its profile has that of the shared lighting, as the city has.
    scene = dict(bbox=detail["bbox"], clock=config.get("clock") or clock, sources=[], geography=dict(features=[]))
    if name := config.get("decorations_file"):
        document = json.loads(context.reference(name).read_text(encoding="utf-8"))
        refuse_homes(detail["id"], document.get("groups", ()))
        compile_decorations(document, scene)      # refuses a wrong file before any tile is read
        scene["geography"]["features"] = release.squares(list(places_of(document["groups"])))
        decorate(context, scene, folder, release.ground)
    if config.get("calendar_file"):
        schedule(context, scene)
    return scene


def install(folder, city):
    """Write the calendar areas of a released city in place of those it has, and return their index. `city`: its profile, with
    those of the districts beside it. Nothing changes in the folder when something is refused."""
    folder = Path(folder)
    path = folder / "scene.json"
    if path.is_symlink():
        raise ValueError(f"Refusing a linked manifest: {path}")
    manifest = json.loads(path.read_bytes())
    if manifest.get("version") != 3 or manifest.get("kind") != "city-tiles" or not manifest.get("details"):
        raise ValueError(f"Expected a tiled city joined from districts: {path}")
    refuse_profile(city)
    manifest.pop("calendar_areas", None)
    release = Release(folder, manifest)
    with tempfile.TemporaryDirectory() as temp:
        temp = Path(temp)
        sources = []
        for index, detail in enumerate(manifest["details"]):
            if scene := district(detail, city, release, manifest.get("clock"), temp):
                sources.append(Source(scene, index, detail["id"], temp, scene["sources"]))
        areas = compile_areas(sources, temp, manifest)      # the heights are those of the city already
        if areas:
            manifest["calendar_areas"] = areas
        check(temp, manifest)
        names = calendar_area_files(temp, manifest)
        for name in sorted(names):
            if (folder / name).is_symlink():
                raise ValueError(f"Refusing a linked file: {name}")
        for name in sorted(names):
            write_bytes(folder / name, (temp / name).read_bytes())
    if "layers" in manifest:
        rows = manifest["layers"]["global"]
        rows.pop("calendar_areas", None)
        if areas:
            rows.update(layer_index({"calendar_areas": areas})["global"])
    write_json(path, manifest)
    for old in folder.iterdir():      # the last season
        if AREA_NAME.match(old.name) and old.name not in names and old.is_file():
            old.unlink()
    return areas


def add_command(commands, city=None):
    parser = commands.add_parser(
        "calendar-areas",
        help="Put the decorations and calendars of the districts on a released city without a new export (docs/DEPLOY.md).",
    )
    parser.add_argument("scene", help="Folder of the joined tiled city, or its ID under generated/.")
    parser.add_argument("--city", required=not city, default=city, help="City profile, beside those of its districts.")


def command(args):
    from .scene_tiles import resolve_scene

    path = resolve_scene(args.scene)
    areas = install(path.parent, area(args.city))
    print(f"Calendar areas: {', '.join(row['id'] for row in areas) or 'none'}  |  {path}")
