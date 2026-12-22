// SPDX-License-Identifier: GPL-3.0-or-later
// The record of a leaf's render file, whichever area options wrote it (harness/tile_files.py is the same in Python). Every
// reader of tile files goes through parseTile: the workers, the main thread and the Node scripts. No three.js here.
import {expandTerrain} from './terrain-blocks.js';
import {decodeTile, isBinaryTile} from './tile-binary.js';

const decoder = new TextDecoder();

// `data`: an ArrayBuffer, a typed array, or the text of a JSON file.
export function parseTile(data) {
  if (typeof data !== 'string') {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (isBinaryTile(bytes)) return decodeTile(bytes);
  }
  const tile = JSON.parse(typeof data === 'string' ? data : decoder.decode(data));
  if (tile?.terrain) tile.terrain = expandTerrain(tile.terrain);
  return tile;
}
