/** Where a panel goes, in percent of the mosaic. */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Tile {
  id: string;
  /** How much room this voice takes next to the others. 1 is normal. */
  weight: number;
}

const IDEAL_ASPECT = 1.3;

function splitIntoRows(count: number, rows: number): number[] {
  // Shorter rows go first, so the people at the top get the wider panels.
  const base = Math.floor(count / rows);
  const extra = count % rows;
  return Array.from({ length: rows }, (_, i) => base + (i >= rows - extra ? 1 : 0));
}

/** The number of rows that keeps the panels closest to a comfortable shape. */
export function rowsFor(count: number, aspect: number): number {
  let best = 1;
  let bestScore = Infinity;
  for (let rows = 1; rows <= count; rows++) {
    const sizes = splitIntoRows(count, rows);
    const score = sizes.reduce((sum, n) => sum + n * Math.abs(Math.log((aspect * rows) / n / IDEAL_ASPECT)), 0) / count;
    if (score < bestScore - 1e-9) {
      best = rows;
      bestScore = score;
    }
  }
  return best;
}

/**
 * Fill the whole area with one panel per person. Weights stretch a panel along
 * its row, and its row against the other rows, so a louder person takes space
 * from everyone else without anyone changing places.
 */
export function layoutMosaic(tiles: Tile[], aspect: number): Map<string, Rect> {
  const rects = new Map<string, Rect>();
  if (tiles.length === 0) return rects;
  const sizes = splitIntoRows(tiles.length, rowsFor(tiles.length, aspect));
  let start = 0;
  const rows = sizes.map((size) => tiles.slice(start, (start += size)));
  const rowWeight = (row: Tile[]) => Math.sqrt(Math.max(...row.map((tile) => tile.weight)));
  const totalHeight = rows.reduce((sum, row) => sum + rowWeight(row), 0);

  let y = 0;
  for (const row of rows) {
    const height = (rowWeight(row) / totalHeight) * 100;
    const totalWidth = row.reduce((sum, tile) => sum + tile.weight, 0);
    let x = 0;
    for (const tile of row) {
      const width = (tile.weight / totalWidth) * 100;
      rects.set(tile.id, { x, y, w: width, h: height });
      x += width;
    }
    y += height;
  }
  return rects;
}
