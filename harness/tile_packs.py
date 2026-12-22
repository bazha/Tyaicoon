# SPDX-License-Identifier: GPL-3.0-or-later
"""Tile packs: leaf tiles without buildings or architecture, joined into fewer files. Opt-in, off by default.

Static hosts cap the number of files of one site (Cloudflare Workers static assets: 20,000 per version). A city of
small tiles is mostly forest, fields and lakes, and every leaf is two files (render and properties). With the area
option `tile_packs` the build joins those plain leaves, block by block of the tile grid, into pack files:

    "tile_packs": {"block": 4}                # at most 4 x 4 leaves and "max_bytes" (2 MiB) uncompressed per pack

The viewer downloads and holds a whole pack even when it needs one leaf of it, so both limits matter: `block` caps
the leaves and `max_bytes` the uncompressed bytes. A block over the byte cap becomes several packs. A leaf that is
larger than the cap alone, and a leaf left with no neighbour to share a pack with, stay single files. The members
follow the Z-order curve, so the packs of a split block are compact squares, and the leaves of one HLOD parent
(2 x 2, 4 x 4) are next to each other.

A pack is a JSON array whose items are its members' files byte for byte. The render files and the properties files of
the same leaves go to two packs: a view needs only the first, the second is read when something is selected. The render
pack of binary tiles (tile_binary.py) is `pack-….ctb`: eight bytes (`CTPK`, version 1, three zeros), then its members'
files with nothing between them. A pack never mixes the two forms. Each leaf
keeps its names in the manifest (`file`, `props`, still named by their SHA-256), and gains
`pack: {file: [pack, offset, length], props: [pack, offset, length]}`, where its two files are now. The browser fetches a pack once and slices the members out (game/src/tile-pack.js); a checker hashes the slices
exactly as it hashes single files. Leaves with buildings or architecture stay single files, so the detailed town
keeps its fine-grained downloads.

Packing is the last step of `build --tiles`, after the round trip has been verified, and the next build unpacks
first (`unpack`), so every other step and the incremental tile receipts see single files as before. A bundle without
`pack` entries is read exactly as before. `python -m harness.tile_packs pack|unpack <bundle>` converts a built bundle.
"""

import argparse
import hashlib
import json
import re
from collections import defaultdict
from pathlib import Path

from . import tile_files
from .context import write_bytes, write_json

PACK_NAME = re.compile(r"^pack-(-?\d+--?\d+-)?[0-9a-f]{16}\.(json|ctb)$")
BINARY_HEAD = b"CTPK\x01\0\0\0"
DEFAULT_BLOCK = 4
DEFAULT_MAX_BYTES = 2 * 1024 * 1024  # a larger cap saves few files at 125 m tiles and costs a view of one leaf more
FIELDS = ("file", "props")  # the two files of a leaf: their names in its manifest entry and their places in `pack`


def settings(option):
    """The area option as {block, max_bytes}, or None when packing is off."""
    if not option:
        return None
    if option is True:
        option = {}
    if not isinstance(option, dict) or set(option) - {"block", "max_bytes"}:
        raise ValueError("tile_packs: use true or {\"block\": n, \"max_bytes\": n}")
    block, max_bytes = option.get("block", DEFAULT_BLOCK), option.get("max_bytes", DEFAULT_MAX_BYTES)
    if not isinstance(block, int) or isinstance(block, bool) or block < 1:
        raise ValueError("tile_packs.block must be a positive whole number of tiles")
    if not isinstance(max_bytes, int) or isinstance(max_bytes, bool) or max_bytes < 1:
        raise ValueError("tile_packs.max_bytes must be a positive number of bytes")
    return dict(block=block, max_bytes=max_bytes)


def plain(entry):
    """A leaf without buildings or architecture (by its manifest counts)."""
    counts = entry.get("counts") or {}
    return (
        not entry.get("parent")
        and "buildings" in counts
        and "architecture" in counts
        and not counts["buildings"]
        and not counts["architecture"]
    )


def _name_ok(name):
    return bool(name) and Path(name).name == name and name.endswith(tile_files.SUFFIXES)


def _frame(name):
    """What a pack has before, between and after its members, by its own or a member's file name."""
    return (b"[", b",", b"]") if name.endswith(tile_files.JSON_SUFFIX) else (BINARY_HEAD, b"", b"")


def _read(directory, name):
    if not _name_ok(name):
        raise ValueError(f"Invalid bundle filename: {name}")
    path = Path(directory) / name
    if path.is_symlink():
        raise ValueError(f"Unexpected symlink: {name}")
    return path.read_bytes()


def _checked(data, name, where=""):
    if not Path(name).stem.endswith(f"-{hashlib.sha256(data).hexdigest()[:16]}"):
        raise ValueError(f"Checksum mismatch: {name}{where}")
    return data


def _checked_pack(directory, name):
    if not PACK_NAME.match(name or ""):
        raise ValueError(f"Invalid pack filename: {name}")
    return _checked(_read(directory, name), name)


def _place(entry, field):
    """[pack, offset, length] of one file of a packed leaf."""
    place = entry["pack"].get(field)
    if (
        not isinstance(place, list)
        or len(place) != 3
        or not isinstance(place[0], str)
        or not all(isinstance(v, int) and not isinstance(v, bool) and v >= 0 for v in place[1:])
    ):
        raise ValueError(f"Bad pack reference of {entry[field]}")
    return place


class Reader:
    """Reads a bundle's tile files, single or packed; keeps the last pack read of each kind (members of a
    pack are close to each other in the manifest)."""

    def __init__(self, directory):
        self.directory = Path(directory)
        self.last = {}  # field -> (name, bytes) of the last pack

    def bytes(self, entry, field="file"):
        """The bytes of a tile entry's render ("file") or properties ("props") file, checksum-verified when packed. A
        single file is returned as read; checked_bytes in validation.py verifies it."""
        name = entry[field]
        if not entry.get("pack"):
            return (self.directory / name).read_bytes()
        pack, offset, length = _place(entry, field)
        if self.last.get(field, (None,))[0] != pack:
            self.last[field] = pack, _checked_pack(self.directory, pack)
        return _checked(self.last[field][1][offset:offset + length], name, f" in {pack}")

    def json(self, entry, field="file"):
        return tile_files.loads(self.bytes(entry, field))


def pack_names(manifest):
    return {_place(t, field)[0] for t in manifest.get("tiles", ()) if t.get("pack") for field in FIELDS}


def is_packed(manifest):
    return any(t.get("pack") for t in manifest.get("tiles", ()))


def _z_order(entry, block):
    """Position of a leaf along the Z-order curve of its block."""
    column, row = entry["column"] % block, entry["row"] % block
    return sum(((column >> i & 1) | (row >> i & 1) << 1) << 2 * i for i in range(block.bit_length()))


def pack(directory, option, check=None):
    """Join the plain leaves of the bundle in `directory` into packs (see the module doc) and remove their single
    files. Returns {packs, tiles, plain, oversized, files_before, files_after, bytes: [render pack sizes]}. The packs
    are verified, and `check(manifest)` called when given, before the new manifest replaces the old one; if anything
    fails, the packs written so far are removed and the bundle stays as it was. Single files go last, so a bundle
    interrupted at any point still loads."""
    directory = Path(directory)
    config = settings(option)
    if config is None:
        raise ValueError("tile_packs is off")
    block, max_bytes = config["block"], config["max_bytes"]
    manifest = json.loads((directory / "scene.json").read_text(encoding="utf-8"))
    if manifest.get("version") != 3:
        raise ValueError("Expected a version 3 tile manifest")
    if is_packed(manifest):
        raise ValueError("The bundle is packed already")
    blocks = defaultdict(list)
    for entry in manifest["tiles"]:
        if plain(entry):
            blocks[(entry["row"] // block, entry["column"] // block, Path(entry["file"]).suffix)].append(entry)
    report = dict(packs=0, tiles=0, plain=sum(map(len, blocks.values())), oversized=0,
                  files_before=2 * len(manifest["tiles"]), bytes=[])
    removed, written = set(), set()
    try:
        _write_packs(directory, blocks, block, max_bytes, report, removed, written)
        report["files_after"] = report["files_before"] - len(removed) + report["packs"]
        if not report["packs"]:
            return report
        manifest["tile_packs"] = dict(config, packs=report["packs"], tiles=report["tiles"])
        verify(directory, manifest)
        if check:
            check(manifest)
        write_json(directory / "scene.json", manifest)
    except Exception:
        for name in written:
            (directory / name).unlink(missing_ok=True)
        raise
    single = {entry[field] for entry in manifest["tiles"] if not entry.get("pack") for field in FIELDS}
    for name in removed - single:
        (directory / name).unlink(missing_ok=True)
    # Packs of an earlier run that was interrupted before it published its manifest.
    for path in directory.glob("pack-*"):
        if PACK_NAME.match(path.name) and path.name not in written:
            path.unlink()
    return report


def _write_packs(directory, blocks, block, max_bytes, report, removed, written):
    """Write the packs of every block. Adds the names of the single files they replace to `removed` and their own to
    `written`."""

    def flush(chunk):
        if len(chunk) > 1:
            _write(directory, chunk, report, written)
            removed.update(entry[field] for entry, _ in chunk for field in FIELDS)

    for _, members in sorted(blocks.items()):
        members.sort(key=lambda entry: _z_order(entry, block))
        # With every file goes one separator; the closing bracket takes the place of the last.
        frames = [_frame(members[0][field]) for field in FIELDS]
        empty = [len(head) + len(tail) - len(between) for head, between, tail in frames]
        chunk, sizes = [], empty
        for entry in members:
            files = [_checked(_read(directory, entry[field]), entry[field]) for field in FIELDS]
            added = [len(data) + len(between) for data, (_, between, _) in zip(files, frames)]
            if any(size + more > max_bytes for size, more in zip(empty, added)):
                report["oversized"] += 1
                continue
            if any(size + more > max_bytes for size, more in zip(sizes, added)):
                flush(chunk)
                chunk, sizes = [], empty
            chunk.append((entry, files))
            sizes = [size + more for size, more in zip(sizes, added)]
        flush(chunk)


def summary(report):
    sizes = sorted(report["bytes"]) or [0]
    return (
        f"Tile packs: {report['tiles']} of {report['plain']} leaves without buildings in {report['packs']} packs (render packs: largest "
        f"{sizes[-1] / 1e6:.2f} MB, median {sizes[len(sizes) // 2] / 1e6:.2f} MB uncompressed; {report['oversized']} leaves "
        f"over the byte cap left single); tile files {report['files_before']} → {report['files_after']}"
    )


def _write(directory, chunk, report, written):
    """Write the render pack and the properties pack of one group of leaves and note the places in their entries. The
    packs are named after the group's first leaf: groups of one block can hold equal bytes (empty properties)."""
    column, row = chunk[0][0]["column"], chunk[0][0]["row"]
    for entry, _ in chunk:
        entry["pack"] = {}
    for index, field in enumerate(FIELDS):
        head, between, tail = _frame(chunk[0][0][field])
        raw = head + between.join(files[index] for _, files in chunk) + tail
        name = f"pack-{column}-{row}-{hashlib.sha256(raw).hexdigest()[:16]}{Path(chunk[0][0][field]).suffix}"
        report["packs"] += name not in written
        written.add(name)
        write_bytes(Path(directory) / name, raw)
        offset = len(head)
        for entry, files in chunk:
            entry["pack"][field] = [name, offset, len(files[index])]
            offset += len(files[index]) + len(between)
        if field == "file":
            report["bytes"].append(len(raw))
    report["tiles"] += len(chunk)


def verify(directory, manifest):
    """Every packed file's bytes match its name, every pack its own name, and a pack is exactly its listed members in
    their frame (`_frame`), nothing else. Returns the number of member files checked."""
    directory = Path(directory)
    members = defaultdict(list)
    for entry in manifest["tiles"]:
        if entry.get("pack"):
            if set(entry["pack"]) != set(FIELDS):
                raise ValueError(f"Bad pack reference of tile {entry['column']},{entry['row']}")
            for field in FIELDS:
                pack, offset, length = _place(entry, field)
                members[pack, field].append((offset, length, entry[field]))
    for (pack, _), spans in members.items():
        raw, end = _checked_pack(directory, pack), 0
        head, between, tail = _frame(pack)
        for offset, length, name in sorted(spans):
            _checked(raw[offset:offset + length], name, f" in {pack}")
            if raw[end:offset] != (between if end else head):
                raise ValueError(f"{pack} holds bytes the manifest does not list")
            end = offset + length
        if raw[end:] != tail:
            raise ValueError(f"{pack} holds bytes the manifest does not list")
    return sum(map(len, members.values()))


def unpack(directory):
    """Write the packed members back as single files and the manifest without packs; remove the packs. Returns
    the number of tiles unpacked (0 for a bundle without packs). The packs are verified first: a damaged one leaves the
    bundle as it was."""
    directory = Path(directory)
    path = directory / "scene.json"
    if not path.is_file():
        return 0
    manifest = json.loads(path.read_text(encoding="utf-8"))
    if not is_packed(manifest):
        return 0
    verify(directory, manifest)
    reader = Reader(directory)
    names = pack_names(manifest)
    count = 0
    for entry in manifest["tiles"]:
        if entry.get("pack"):
            for field in FIELDS:
                write_bytes(directory / entry[field], reader.bytes(entry, field))
            del entry["pack"]
            count += 1
    manifest.pop("tile_packs", None)
    write_json(path, manifest)
    for name in names:
        (directory / name).unlink(missing_ok=True)
    return count


def render_files(directory):
    """The render records of every leaf of a bundle directory: its single tile files, then its packed
    members (for tools that glob the tile files)."""
    directory = Path(directory)
    path = directory / "scene.json"
    manifest = json.loads(path.read_text(encoding="utf-8")) if path.is_file() else {}
    packed = {entry["file"]: entry for entry in manifest.get("tiles", ()) if entry.get("pack")}
    for path in tile_files.render_paths(directory):
        if path.name not in packed:  # a single file left by an interrupted run
            yield tile_files.load(path)
    reader = Reader(directory)
    for entry in packed.values():
        yield reader.json(entry)


def main(argv=None):
    parser = argparse.ArgumentParser(prog="python -m harness.tile_packs", description="Pack or unpack a built bundle in place.")
    parser.add_argument("command", choices=("pack", "unpack"))
    parser.add_argument("bundle", type=Path)
    parser.add_argument("--block", type=int, default=DEFAULT_BLOCK)
    parser.add_argument("--max-bytes", type=int, default=DEFAULT_MAX_BYTES)
    args = parser.parse_args(argv)
    if args.command == "pack":
        print(summary(pack(args.bundle, dict(block=args.block, max_bytes=args.max_bytes))))
    else:
        print(f"{unpack(args.bundle)} leaves unpacked")


if __name__ == "__main__":
    main()
