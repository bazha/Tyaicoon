# SPDX-License-Identifier: GPL-3.0-or-later
"""Serve local scenes and their companion files to the game viewer."""

import argparse
import email.utils
import gzip
import io
import json
import math
import os
import re
import subprocess
import threading
from collections import OrderedDict
from functools import partial
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qsl, unquote, urlencode, urlsplit

from .city_defaults import PREVIEW_HOME

COMPRESSIBLE = {".json", ".ctb", ".js", ".mjs", ".css", ".html", ".svg", ".map"}
# Vite emits assets/<name>-<8 url-safe chars>.<ext>; the street atlas store() emits <prefix>-<16 hex>.json.
VITE_HASHED = re.compile(r"^[^/]+-[A-Za-z0-9_-]{8}\.[A-Za-z0-9]+$")
ATLAS_HASHED = re.compile(r"^[a-z0-9][a-z0-9-]*-[0-9a-f]{16}\.(json|bin|ctb)$")
IMMUTABLE = "public, max-age=31536000, immutable"


class GzipCache:
    """Compressed bodies keyed by path, valid while the file's mtime and size are unchanged."""

    def __init__(self, limit=512 * 1024 * 1024):
        self.limit = limit
        self.entries = OrderedDict()
        self.total = 0
        self.lock = threading.Lock()

    def get(self, path, stamp, read):
        with self.lock:
            entry = self.entries.get(path)
            if entry and entry[0] == stamp:
                self.entries.move_to_end(path)
                return entry[1]
        body = gzip.compress(read(), compresslevel=6, mtime=0)
        with self.lock:
            old = self.entries.pop(path, None)
            if old:
                self.total -= len(old[1])
            if len(body) <= self.limit:
                self.entries[path] = (stamp, body)
                self.total += len(body)
            while self.total > self.limit:
                _, (_, dropped) = self.entries.popitem(last=False)
                self.total -= len(dropped)
        return body


def accepts_gzip(header):
    for part in (header or "").split(","):
        name, _, params = part.partition(";")
        if name.strip().lower() not in {"gzip", "*"}:
            continue
        params = params.replace(" ", "").lower()
        if not params.startswith("q="):
            return True
        try:
            return float(params[2:]) > 0
        except ValueError:
            return False
    return False


def etag_matches(header, tag):
    if not header:
        return False
    if header.strip() == "*":
        return True
    return any(t.strip().removeprefix("W/") == tag for t in header.split(","))


def cache_policy(url_path):
    name = url_path.rsplit("/", 1)[-1]
    if url_path.startswith("/generated/") and ATLAS_HASHED.match(name):
        return IMMUTABLE
    if url_path.startswith("/assets/") and url_path.count("/") == 2 and VITE_HASHED.match(name):
        return IMMUTABLE
    return "no-cache"


class ViewerServer(ThreadingHTTPServer):
    # Tile and texture workers open simultaneous localhost connections during a camera jump.
    request_queue_size = 128


class ViewerHandler(SimpleHTTPRequestHandler):
    gzip_cache = GzipCache()

    def __init__(self, *args, terrain_dir, initial, preview_manifest=None, **kwargs):
        self.preview_manifest = preview_manifest
        self.bundles = terrain_dir
        self.initial = initial
        super().__init__(*args, **kwargs)

    def send_head(self):
        requested = urlsplit(self.path)
        if self.preview_manifest is not None and requested.path == f"/generated/{self.initial}/scene.json":
            from io import BytesIO

            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(self.preview_manifest)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            return BytesIO(self.preview_manifest)
        query = parse_qsl(requested.query, keep_blank_values=True)
        if (
            requested.path == "/"
            and self.initial != PREVIEW_HOME
            and not any(k == "scene" for k, _ in query)
        ):
            self.send_response(302)
            self.send_header(
                "Location", "/?" + urlencode([*query, ("scene", f"/generated/{self.initial}/scene.json")])
            )
            self.end_headers()
            return None
        path = self.translate_path(self.path)
        if os.path.isdir(path):
            if not requested.path.endswith("/"):
                return super().send_head()
            path = os.path.join(path, "index.html")
        if path.endswith("/") or not os.path.isfile(path):
            self.send_error(HTTPStatus.NOT_FOUND, "File not found")
            return None
        return self.send_file(path, unquote(requested.path))

    def send_file(self, path, url_path):
        try:
            f = open(path, "rb")
        except OSError:
            self.send_error(HTTPStatus.NOT_FOUND, "File not found")
            return None
        try:
            fs = os.fstat(f.fileno())
            # Hashed atlas .bin files (the routing graph, 18.3 MB raw, 8.2 MB gzip) compress well; other binaries
            # (terrain grids) are sent as they are.
            # Baked HLOD parents (hlod-*.bin, docs/MUNICIPAL.md) are stored gzip-compressed already.
            compressible = os.path.splitext(path)[1].lower() in COMPRESSIBLE or bool(
                path.endswith(".bin")
                and ATLAS_HASHED.match(os.path.basename(path))
                and not os.path.basename(path).startswith("hlod-")
            )
            encode = compressible and accepts_gzip(self.headers.get("Accept-Encoding"))
            tag = f'"{fs.st_size:x}-{fs.st_mtime_ns:x}{"-gz" if encode else ""}"'

            def common():
                self.send_header("ETag", tag)
                self.send_header("Cache-Control", cache_policy(url_path))
                self.send_header("Last-Modified", self.date_time_string(fs.st_mtime))
                if compressible:
                    self.send_header("Vary", "Accept-Encoding")

            if etag_matches(self.headers.get("If-None-Match"), tag) or self.not_modified_since(fs):
                f.close()
                self.send_response(HTTPStatus.NOT_MODIFIED)
                common()
                self.end_headers()
                return None
            body = f
            length = fs.st_size
            if encode:
                body = io.BytesIO(self.gzip_cache.get(path, (fs.st_mtime_ns, fs.st_size), f.read))
                length = len(body.getbuffer())
                f.close()
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", self.guess_type(path))
            self.send_header("Content-Length", str(length))
            if encode:
                self.send_header("Content-Encoding", "gzip")
            common()
            self.end_headers()
            return body
        except Exception:
            f.close()
            raise

    def not_modified_since(self, fs):
        if "If-None-Match" in self.headers or "If-Modified-Since" not in self.headers:
            return False
        try:
            since = email.utils.parsedate_to_datetime(self.headers["If-Modified-Since"])
        except (TypeError, IndexError, OverflowError, ValueError):
            return False
        return since.timestamp() >= int(fs.st_mtime)

    def translate_path(self, request_path):
        url_path = unquote(urlsplit(request_path).path)
        root = Path(self.directory)
        if url_path.startswith("/generated/"):
            root = self.bundles
            url_path = url_path.removeprefix("/generated/")
        path = (root / url_path.lstrip("/")).resolve()
        return str(path if path.is_relative_to(root) else root / "not-found")

    def list_directory(self, path):
        self.send_error(404)
        return None
