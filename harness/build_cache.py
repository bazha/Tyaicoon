# SPDX-License-Identifier: GPL-3.0-or-later
"""Local district build receipts. Published JSON files are their own content store.

    .stages/.build/<area>/models/<key>           models, shared by every checkout and every version of the engine
                         /<engine>/tiles, facts  receipts of one engine version and one profile folder

A model is keyed by all that can decide it: the recipe's inputs, the content of every module within reach of its imports
and the runtime. A missing or damaged receipt is a miss, which only costs time.
"""

import ast
import contextlib
import functools
import hashlib
import json
import os
import platform
import re
import sys
import types
import zlib
from collections import defaultdict, deque
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from stat import S_ISREG

import numpy
import shapely

from .context import HARNESS, STARTED, digest, engine_edited, write_bytes


def write_scene(path, scene):
    """Encode once, hashing the shared tile inputs as we write the canonical v1 scene."""
    encoder = json.JSONEncoder(ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(",", ":"))
    raw = bytearray(b"{")
    shared = {}
    for index, name in enumerate(sorted(scene)):
        if index:
            raw.extend(b",")
        raw.extend(encoder.encode(name).encode() + b":")
        data = encoder.encode(scene[name]).encode()
        raw.extend(data)
        # Models and terrain samples are keyed separately for each leaf.
        if name not in ("architecture", "terrain"):
            shared[name] = hashlib.sha256(data).hexdigest()
    raw.extend(b"}\n")
    write_bytes(path, raw)
    return hashlib.sha256(raw).hexdigest(), shared


def fingerprint(value):
    # Preserve insertion order: a recipe can iterate over a parameter mapping.
    raw = json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()
    return hashlib.sha256(raw).hexdigest()


def runtime():
    """The versions that decide geometry, rounding and gzip sizes."""
    return [
        sys.version,
        platform.platform(),
        numpy.__version__,
        shapely.__version__,
        shapely.geos_version,
        zlib.ZLIB_RUNTIME_VERSION,
    ]


def source_key(folder=HARNESS):
    """The whole engine: lazy imports, data tables and the runtime."""
    # Only the top level: every module and table lives there today. Walk subfolders here if data moves into them.
    files = [(p.name, digest(p)) for p in sorted(folder.iterdir()) if p.suffix in {".py", ".json"}]
    return fingerprint([files, runtime()])


# What a module may import and name if its functions are to depend on their arguments alone.
PURE_IMPORTS = {"collections", "functools", "itertools", "math", "numpy", "re", "shapely"}
IMPURE_BUILTINS = {"__builtins__", "__import__", "compile", "eval", "exec", "input", "open"}
IMPURE_NUMPY = {"DataSource", "fromfile", "genfromtxt", "load", "loadtxt", "memmap", "random"}


@functools.cache
def _module(path):
    """(digest, harness modules it imports anywhere, whether it is free of files, chance and hidden imports)."""
    source = path.read_bytes()
    near, far, names, members = set(), set(), set(), set()
    for node in ast.walk(ast.parse(source)):
        if isinstance(node, ast.ImportFrom):
            imported = [alias.name for alias in node.names]
            members.update(imported)
            if node.level == 1:
                near.update([node.module.split(".")[0]] if node.module else imported)
            else:
                far.add("." if node.level else node.module.split(".")[0])
        elif isinstance(node, ast.Import):
            far.update(alias.name.split(".")[0] for alias in node.names)
            members.update(alias.name.split(".")[-1] for alias in node.names)
        elif isinstance(node, ast.Name):
            names.add(node.id)
        elif isinstance(node, ast.Attribute):
            members.add(node.attr)
    pure = far <= PURE_IMPORTS and not names & IMPURE_BUILTINS and not members & IMPURE_NUMPY
    return hashlib.sha256(source).hexdigest(), near, pure


def reach_key(names, folder=HARNESS):
    """Key of the code within reach of these modules. None if it could depend on more than its text and arguments."""
    seen, queue = {}, ["__init__", *names]
    while queue:
        name = queue.pop()
        if name in seen:
            continue
        path = folder / f"{name}.py"
        if not path.is_file():
            return None
        seen[name], near, pure = _module(path)
        if not pure:
            return None
        queue.extend(near)
    return fingerprint([sorted(seen.items()), runtime()])


class EngineEdited(Exception):
    """The files no longer hold the code that this process runs, so they cannot name it."""


def _beside(function):
    """The folder of a function that comes from outside the harness, None for one of the engine."""
    source = getattr(function, "__code__", None)
    folder = source and Path(source.co_filename).parent
    return folder if folder and folder != HARNESS and folder.is_dir() else None


@functools.cache
def function_key(function, engine):
    """Key of a function by the code within its reach. If that is not certain, or the function comes from outside the
    harness, by the whole `engine` (the folder of its receipts) and the folder of its source.

    EngineEdited if a file changed since the process started. The check comes after the files were read, so a key that
    is returned, and kept, always names the code that runs."""
    around = _beside(function)
    try:
        key = _function_key(function, engine, around)
    except (OSError, SyntaxError, ValueError):  # perhaps a file that is half written
        if not engine_edited() and not (around and engine_edited(around)):
            raise
        raise EngineEdited from None
    if engine_edited() or (around and engine_edited(around)):
        raise EngineEdited
    return key


def _function_key(function, engine, around):
    if key := _own_key(function):
        return key
    module, name = getattr(function, "__module__", None) or "", getattr(function, "__qualname__", None)
    return fingerprint([module, name, engine, source_key(around) if around else None])


def _own_key(function):
    """Key of a function of the engine by the code within its reach, None if that is not certain."""
    module, name = getattr(function, "__module__", None) or "", getattr(function, "__qualname__", None)
    package, _, stem = module.rpartition(".")
    if (
        isinstance(function, types.FunctionType)
        and package == __package__
        and function.__closure__ is None
        and getattr(sys.modules[module], name, None) is function
        and (key := reach_key((stem, "landmark_model")))
    ):
        return fingerprint([name, key])
    return None


def named(function):
    """Whether the code of this recipe can be told from its name. A callable object also has a state and a class, which may
    come from anywhere, so it is drawn each time, in this process."""
    return isinstance(function, types.FunctionType)


def portable(function):
    """Whether another process finds this function by its name and makes the same of the same arguments."""
    return named(function) and _portable(function)


@functools.cache
def _portable(function):
    try:
        return _own_key(function) is not None
    except (OSError, SyntaxError, ValueError):  # perhaps a file that is half written
        return False


def save(path, key, value):
    if engine_edited():
        return
    data = json.dumps([key, value], ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()
    data = zlib.compress(data, 1)
    write_bytes(path, hashlib.sha256(data).digest() + data)


def load(path, key):
    try:
        raw = path.read_bytes()
    except FileNotFoundError:
        return None
    data = raw[32:]
    if hashlib.sha256(data).digest() != raw[:32]:
        return None
    recorded, value = json.loads(zlib.decompress(data))
    with contextlib.suppress(OSError):
        os.utime(path)  # prune drops what was used longest ago
    return value if recorded == key else None


def matches(path, checksum):
    return not path.is_symlink() and path.is_file() and digest(path) == checksum


def cached(root, function, inputs, compute):
    """`compute()`, or what an earlier build made with the same function from the same inputs. `root` is None without a
    cache. A function whose files changed before its key was known is neither looked up nor stored."""
    receipt = find(root, function, inputs)
    if receipt and (result := load(*receipt)) is not None:
        return result
    result = compute()
    store(receipt, function, result)
    return result


def find(root, function, inputs):
    """(path, key) of the receipt for a result, None if it is not to be cached."""
    if not root or not named(function):
        return None
    try:
        key = fingerprint([function_key(function, root.name), inputs])
    except EngineEdited:
        return None
    return root.parent / "models" / key, key


def store(receipt, function, result):
    if receipt and not ((around := _beside(function)) and engine_edited(around)):
        save(*receipt, result)


# The paths this module writes below the folder of the receipts, and those of the versions that kept the models of each
# engine apart. Anything else there is not ours to delete.
_KEY = "[0-9a-f]{64}"
RECEIPT = re.compile(rf"[^/]+/(models/{_KEY}|{_KEY}/(tiles|facts|(models|settled)/{_KEY}))")


def prune(root, cap, dry_run=False):
    """Drop the receipts used longest ago while all of them exceed the cap, but none that this process used.

    Safe beside other builds: they publish whole files, and a receipt that is gone is a miss.
    """
    files = []
    root = root.resolve()
    for path in (*root.glob("*/*/*"), *root.glob("*/*/*/*")):
        # A linked folder may lead anywhere, so its files are left alone too.
        if RECEIPT.fullmatch(path.relative_to(root).as_posix()) and path.parent.resolve() == path.parent:
            with contextlib.suppress(FileNotFoundError):
                stat = path.lstat()
                if S_ISREG(stat.st_mode):
                    files.append((stat.st_mtime_ns, stat.st_size, path))
    total = sum(size for _, size, _ in files)
    removed = freed = 0
    for used, size, path in sorted(files):
        if total - freed <= cap or used >= STARTED:
            break
        if not dry_run:
            path.unlink(missing_ok=True)
        removed += 1
        freed += size
    return dict(removed=removed, bytes=freed, total=total - freed)


class TileWriter:
    """Single-scene tile receipts and bounded, ordered publication of independent misses."""

    def __init__(self, directory, root, shared):
        self.directory = directory
        self.root = root
        self.previous = {}
        self.checked = set()
        self.covered = defaultdict(set)
        self.keys = {}
        self.current = {}
        self.hits = self.misses = 0
        self.workers = min(8, os.cpu_count() or 1)
        self.pending = deque()
        self.pool = None
        self.shared = shared
        self.ground = self.binary = None

    def start(self, origin, size, ground=None, trim=False, binary=None):
        self.ground, self.binary = ground, binary
        if self.root:
            self.key = fingerprint([origin, size, self.shared, trim, binary])
            self.previous = load(self.root / "tiles", self.key) or {}
            if engine_edited():  # the folder of the receipts may then name other code than this process runs
                self.previous = {}

    def reuse(self, cell, tile, terrain):
        if not self.root:
            return None
        # For a single scene the models only affect their owner cell. Include
        # the sampled window (with datum) after expanding it to the model bounds.
        key = fingerprint(
            [cell, tile["architecture"], tile["props"]["architecture"], tile["bounds"], terrain]
            + ([tile["lights"]] if tile.get("lights") else [])
            + ([tile["objects"]] if tile.get("objects") else [])
            # Which vertices of a trimmed parcel a tile keeps depends on the other tiles too.
            + ([kept] if (kept := [f["kept"] for f in tile["render"].get("land_cover", ()) if "kept" in f]) else [])
        )
        self.keys[cell] = key
        if record := self.previous.get(key):
            row, render_hash, props_hash = record
            for field, checksum in (("file", render_hash), ("props", props_hash)):
                path = self.directory / row[field]
                if not matches(path, checksum):
                    return None
            # A receipt is published only after a successful round trip. Both files
            # still match it, so their records need no second decode or merge.
            self.checked.add((row["file"], row["props"]))
            for section, features in tile["render"].items():
                self.covered[section].update(f["id"] for f in features)
            for section, features in tile["unrendered"].items():
                self.covered[section].update(features)
            self.covered["architecture"].update(m["target"] for m in tile["architecture"])
            self.covered["airfield_lights"].update(row[0] for row in tile.get("lights", ()))
            self.covered["airfield_objects"].update(row[0] for row in tile.get("objects", ()))
            self.hits += 1
            self.current[key] = record
            return row
        return None

    def write(self, cell, row, render, props):
        from .scene_tiles import store_pair

        # Overlap compression and file I/O without copying large tiles to child processes.
        if self.pool is None and self.workers > 1 and self.misses >= 32:
            self.pool = ThreadPoolExecutor(max_workers=self.workers)
        self.misses += 1
        args = self.directory, cell, row, render, props, self.ground, self.binary
        if self.pool is None:
            self._record(cell, store_pair(*args))
        else:
            self.pending.append((cell, self.pool.submit(store_pair, *args)))
            if len(self.pending) >= 3 * self.workers:
                self._drain()

    def _drain(self):
        cell, job = self.pending.popleft()
        self._record(cell, job.result())

    def _record(self, cell, record):
        if self.root:
            self.current[self.keys[cell]] = record

    def finish(self):
        while self.pending:
            self._drain()

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        if self.pool:
            self.pool.shutdown(cancel_futures=True)
        if self.root and exc_type is None:
            save(self.root / "tiles", self.key, self.current)
            print(f"{self.hits}/{len(self.current)} tile pairs reused")
