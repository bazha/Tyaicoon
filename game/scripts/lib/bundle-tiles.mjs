// SPDX-License-Identifier: GPL-3.0-or-later
// The leaf files of a bundle directory, single or in a tile pack (harness/tile_packs.py), for the Node scripts.
import {closeSync, openSync, readFileSync, readSync} from 'node:fs';
import {join} from 'node:path';

// The parsed render file of a leaf entry (`field` 'file'), or its properties ('props').
export function readTile(dir, entry, field = 'file') {
  if (!entry.pack) return JSON.parse(readFileSync(join(dir, entry[field]), 'utf8'));
  const [pack, offset, length] = entry.pack[field];
  const bytes = Buffer.alloc(length), file = openSync(join(dir, pack), 'r');
  try {
    let read = 0;
    while (read < length) {
      const n = readSync(file, bytes, read, length - read, offset + read);
      if (!n) throw new Error(`${pack} is shorter than its member ${entry[field]}`);
      read += n;
    }
  } finally {
    closeSync(file);
  }
  return JSON.parse(bytes.toString('utf8'));
}
