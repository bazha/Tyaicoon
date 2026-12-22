// SPDX-License-Identifier: GPL-3.0-or-later
// The terrain window of a tile as the viewer holds it, and the blocks of samples a trimmed one (harness/tile_trim.py) leaves
// out. Everything reads heights through heightReader. A window has one of two forms:
//   elevations           a list of rows x columns heights, as in a JSON tile that is not trimmed; null for missing ground
//   samples, scale?,     a typed array of heights, or of whole units with `scale` units per metre. Without `present` they
//   present?             are rows x columns in row order; with it only the blocks that are there, TERRAIN_BLOCK² samples each
// A trimmed window stays this small in memory: a street across the area gives its tile a window of the whole area, most of
// it absent, and both the worker and the main thread hold one. No three.js here.
export const TERRAIN_BLOCK = 16;
const SHIFT = 4, MASK = TERRAIN_BLOCK - 1;
export const BLOCK_SAMPLES = TERRAIN_BLOCK ** 2;
// A file can be far smaller than the window it stands for, so a larger window than this is refused. The same number as in
// harness/tile_trim.py, which leaves a larger window whole.
export const TERRAIN_LIMIT = 2 ** 24;

export function checkWindow({rows, columns}) {
  if (!(Number.isInteger(rows) && Number.isInteger(columns) && rows >= 2 && columns >= 2 && rows * columns <= TERRAIN_LIMIT)) throw new Error('Bad terrain window');
}

// `runs`: absent and present blocks in turn, absent first, row by row; `absent` counts the samples of the absent ones.
// Returns {slots (Int32Array: which of the present blocks each one is, -1 for an absent one), across (blocks per row), count}.
export function presentBlocks({rows, columns, absent}, runs) {
  checkWindow({rows, columns});
  if (!Array.isArray(runs)) throw new Error('Bad terrain blocks');
  const across = Math.ceil(columns / TERRAIN_BLOCK), slots = new Int32Array(across * Math.ceil(rows / TERRAIN_BLOCK)).fill(-1);
  let at = 0, count = 0, left = absent;
  runs.forEach((run, i) => {
    if (!(Number.isInteger(run) && run >= 0 && at + run <= slots.length)) throw new Error('Bad terrain blocks');
    if (i % 2) for (let k = at; k < at + run; k++) slots[k] = count++;
    at += run;
  });
  slots.forEach((slot, i) => {
    if (slot < 0) left -= Math.min(TERRAIN_BLOCK, columns - i % across * TERRAIN_BLOCK) * Math.min(TERRAIN_BLOCK, rows - Math.floor(i / across) * TERRAIN_BLOCK);
  });
  if (at !== slots.length || !(Number.isInteger(absent) && absent > 0) || left !== 0) throw new Error('Bad terrain blocks');
  return {slots, across, count};
}

export const blockAt = ({slots, across}, row, column) => slots[(row >> SHIFT) * across + (column >> SHIFT)] >= 0;

// (row, column) -> the height there, or null for a window that has none to give. An absent sample repeats the one to its
// west, in the first column the one to the north, and 0 where there is none. `present` says which are absent: a parent,
// whose other leaves may ask for a height there, takes it from their windows (geometry.js mosaicSampler).
export function heightReader(terrain) {
  const {rows, columns, elevations, samples, scale = 1, present} = terrain ?? {};
  if (!(rows >= 2 && columns >= 2)) return null;
  if (!ArrayBuffer.isView(samples)) return elevations?.length === rows * columns ? (row, column) => elevations[row * columns + column] : null;
  if (!present) return samples.length === rows * columns ? (row, column) => samples[row * columns + column] / scale : null;
  const {slots, across} = present;
  const read = (slot, row, column) => samples[slot * BLOCK_SAMPLES + ((row & MASK) << SHIFT) + (column & MASK)] / scale;
  return (row, column) => {
    let down = row >> SHIFT, along = column >> SHIFT;
    const slot = slots[down * across + along];
    if (slot >= 0) return read(slot, row, column);
    while (along-- > 0) if (slots[down * across + along] >= 0) return read(slots[down * across + along], row, MASK);
    while (down-- > 0) if (slots[down * across] >= 0) return read(slots[down * across], MASK, 0);
    return 0;
  };
}

// The bytes a decoded window takes, but for the list of a plain one, which its file accounts for.
export const windowBytes = terrain => ArrayBuffer.isView(terrain?.samples) ? terrain.samples.byteLength + (terrain.present?.slots.byteLength ?? 0) : 0;

// A trimmed window of a JSON tile, or of the head of a binary one (tile-binary.js), whose `blocks` and `elevations` have only
// what is present. Any other terrain comes back as it is.
export function expandTerrain(terrain) {
  if (terrain.blocks === undefined) {
    if ((terrain.absent ?? 0) !== 0 || terrain.absent === null) throw new Error('Bad terrain blocks');  // samples are missing and nothing says where
    return terrain;
  }
  const {blocks: runs, elevations: values, ...window} = terrain, {rows, columns} = terrain, present = presentBlocks(terrain, runs);
  if (!Array.isArray(values) || values.length !== rows * columns - terrain.absent || !values.every(value => typeof value === 'number')) throw new Error('Bad terrain blocks');
  const {slots, across, count} = present, samples = new Float64Array(count * BLOCK_SAMPLES);
  for (let row = 0, read = 0; row < rows; row++) {
    for (let along = 0; along < across; along++) {
      const slot = slots[(row >> SHIFT) * across + along];
      if (slot < 0) continue;
      const at = slot * BLOCK_SAMPLES + ((row & MASK) << SHIFT), width = Math.min(TERRAIN_BLOCK, columns - along * TERRAIN_BLOCK);
      for (let k = 0; k < width; k++) samples[at + k] = values[read++];
    }
  }
  return {...window, samples, scale: 1, present};
}
