# Binary tiles

The area option `"binary_tiles": true` writes the render file of every tile as `tile-<column>-<row>-<hash>.ctb` instead of JSON. Meshes, ground parcels, terrain, trees and other geometry become streams of small whole numbers. Everything irregular stays a JSON head inside the same file, and properties files stay JSON. The option is off by default. It turns [`trim_tiles`](BUILD.md#smaller-tiles) on too unless that is set to `false`.

Writer and Python reader: [harness/tile_binary.py](../harness/tile_binary.py). Browser and Node reader: [game/src/tile-binary.js](../game/src/tile-binary.js). `tile_files.loads(data)` and `parseTile(bytes)` take either form, so a bundle may mix both.

Is it worth it? The gain comes from numbers, so it is large for hand-made models, terrain and wide parcels. What a tile says about its streets and buildings in words stays JSON, and so do coordinates off the 1e-7 degree grid, such as footprints converted from a national grid. Every `--tiles` build prints the size of its bundle, so build with and without the option and compare.

## File

All fixed-size numbers are little endian.

| Bytes | Content |
| --- | --- |
| 4 | `CTIL` |
| 1 | version, 1 |
| 1 | number of streams |
| 2 | 0 |
| 12 per stream | tag (4 ASCII letters), length in bytes (u32), number of values (u32) |
| rest | the streams, one after the other, to the last byte |

The first stream is `HEAD`, UTF-8 JSON (its value count is 0). Each other stream is a run of unsigned [LEB128](https://en.wikipedia.org/wiki/LEB128) numbers below 2³²: seven bits per byte, the lowest first, the high bit set on every byte but the last. Signed streams are zigzag coded (0, -1, 1, -2, ... as 0, 1, 2, 3, ...). Sums and differences wrap at 32 bits. A stream without values is left out. The rest appear in the order below. A reader takes the values of each from front to back and must use them all.

A reader refuses an unknown version, another order of tags, a file that is longer or shorter than its directory says, a number of more than five bytes, and any count or index out of range. Fields and part kinds it does not know are in the head and pass through.

| Tag | Signed | Values |
| --- | --- | --- |
| `MESH` | | per mesh part: vertices, face code, fan sizes, sample code |
| `FACE` | yes | listed face indices, each minus the one before in the part |
| `VREF` | | per vertex: 0, or how many new positions back its position was |
| `VERX` `VERY` `VERZ` | yes | per new position: coordinate minus the predicted one |
| `SREF` | | as `VREF`, for samples |
| `SAMP` | yes | x, y, z of each new sample point, minus the one before in the part |
| `TBLK` | | runs of absent and present terrain blocks, absent first |
| `TERR` | yes | terrain samples minus the predicted ones |
| `GEOM` | | per geometry: type, counts |
| `GPOS` | yes | longitude and latitude of each position, minus the position before |
| `LAND` `LPOS` | , yes | the same for ground parcels |
| `TREE` | | per tree: its template |
| `TNUM` | yes | the columns of the trees |

## Meshes

In the head a mesh part has `"mesh": 1` in place of `vertices`, `faces` and `samples` (an optional list of one point per vertex), and `mesh_units_per_m` is at the top of the head. Parts take their values in the order they stand in `architecture`. A part that holds a list of `parts` gives theirs. Coordinates are whole units, `n / mesh_units_per_m` metres. The default unit is 0.1 mm, because models put trims and frames 1 mm proud of a wall and a coarser unit can press them into it. `{"mesh_units_per_m": n}` as the option's value sets another.

`MESH` holds the number of vertices, then the face code:

- 1: every four vertices are a quad, `[q, q+1, q+2] [q, q+2, q+3]`.
- another odd number, `2 n + 1`: n fans; their sizes follow. A fan of m vertices starting at b is `[b, b+1, b+2] [b, b+2, b+3] ...`.
- an even number, `2 t`: t triangles listed in `FACE`.

then the sample code, 0 or 1 (one sample point per vertex follows in `SREF` and `SAMP`).

Models repeat each corner in every face that meets there, so a position is written once per part and referred to afterwards. A new position is predicted from, in this order: the parallelogram a - b + c of the three vertices before it, for the fourth vertex of a fan of four; the last new position, for the first vertex of a fan; the vertex before; or 0 for the first vertex of a part.

## Geometry

In the head a feature whose geometry is in the streams has no `geometry` key, and a shoreline is `0`. Coordinates are units of 1e-7 degrees (11 mm north, less east), the grid of OpenStreetMap. The grid is global, so a border shared by two tiles is the same numbers in both. Only a geometry that lies exactly on the grid goes into the streams; anything else stays in the head. **The build first rounds ground parcels and trees to the grid**, once for all tiles. The neck or the hole of a parcel can close there, so its outline may touch itself. A parcel of a few millimetres, which would vanish, keeps its own coordinates. Nothing else is moved.

`GEOM` holds the type (0 Point, 1 LineString, 2 Polygon, 3 MultiPolygon, 4 MultiPoint, 5 MultiLineString), then the counts from the outside in: positions of a line; rings and the positions of each; polygons and for each its rings and their positions. Rings are written without their closing position. The sections come in the order vegetation, buildings, geography, street_lighting, outdoor_advertising, context, street_lighting_context, shorelines.

`LAND` is the same for `land_cover`, with 8 added to the type of a [trimmed parcel](SCENES.md#trimmed-tiles). After the counts of a trimmed parcel comes, per ring, 0 for a whole ring, or its `kept` list: the number of vertices of the whole ring and the runs kept, left out, kept, ... until all the ring's positions here are placed.

## Trees

When every tree of a tile is a Point on the grid with an order and flat properties, `vegetation` in the head is `{count, templates, ids}`. A template has the properties that are not numbers, the names of those that are, a decimal scale for each (0 for whole numbers) and an `id` prefix, or null. `TREE` names each tree's template. `TNUM` has the orders of all trees, then column by column the numbers of each template's trees, each minus the one before. An identifier made from the position, `<prefix>-<longitude x 1e6>-<latitude x 1e6>` rounded half to even, is not written; others are in `ids`.

## Terrain

`terrain` in the head keeps its window and gains `scale` (100 or 1000 per metre). A grid that does not fit one of these exactly stays in the head, in the form it has in a JSON tile. A sample is predicted from its western, northern and north-western neighbours as `(3 w + 3 n - 2 nw + 2) >> 2`, in the first row by the western one, in the first column by the northern one.

The runs of a [trimmed terrain](SCENES.md#trimmed-tiles) are in `TBLK` instead of `terrain.blocks`. For the prediction an absent sample repeats its western neighbour, in the first column the northern one.

The viewer keeps the samples as whole units, and of a trimmed window only the blocks that are present ([terrain-blocks.js](../game/src/terrain-blocks.js)).

A window has at most 2^24 samples, such as 20 × 20 km at 5 m, because a small file can stand for a large window. A larger one is not trimmed and stays in the head, where every sample is in the file. Samples lie within ±134,217,726 units.

## Packs

[Tile packs](BUILD.md#fewer-files-to-publish) of binary tiles come in pairs, like those of JSON tiles. The render pack is `pack-<column>-<row>-<hash>.ctb`: `CTPK`, version 1, three zero bytes, then the render files of the members one after the other, with nothing between them. The properties pack stays a JSON array. The manifest has the byte range of each member.

## Checks

Files are named by the SHA-256 of their bytes, as JSON tiles are, and `./city verify` checks them the same way. A `--tiles` build, and `verify --against`, decode every new tile and compare it with the scene: exactly, after rounding the scene's mesh coordinates, parcels and trees as above. The manifest says `binary_tiles: {version, mesh_units_per_m}`. A viewer older than the option cannot open the bundle.

## Serving

Compression still matters: it took 58 to 84% off the bundles measured, most of it off the head. Hosts choose what to compress by content type, and `application/octet-stream`, the usual guess for an unknown ending, is commonly left out. Serve `.ctb` under a type your host compresses.

Cloudflare compresses only the types on [its list](https://developers.cloudflare.com/speed/optimization/content/compression/). No type on it says "binary tile", so there is a workaround: serve `.ctb` as `application/x-protobuf`, which is on the list. **This is not the format's own type.** A `.ctb` file is not a protocol buffer, and the viewer does not look at the type. Use it only for a host that compresses nothing but the types it lists; where you can choose what is compressed, `application/octet-stream` is the honest type. With a [`_headers` file](DEPLOY.md):

```text
/generated/:scene/*.ctb
  Content-Type: application/x-protobuf
```

Check a published tile once:

```sh
curl -sI -H 'Accept-Encoding: zstd, br, gzip' https://example.com/generated/harbor-tiles/tile-0-0-….ctb | grep -i content-encoding
```
