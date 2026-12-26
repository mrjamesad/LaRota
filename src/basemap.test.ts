import { describe, expect, it } from 'vitest';
import {
  blockCamera,
  coarserTiles,
  createDownloadGate,
  detailReduction,
  groupIntoBlocks,
  MAX_DOWNLOAD_BYTES,
  PLANNED_VECTOR_TILES,
  vectorTileKeys,
} from './basemap';

describe('basemap blocks', () => {
  it('covers every requested tile exactly once and keeps zooms apart', () => {
    const tiles = [
      { zoom: 10, x: 592, y: 380 },
      { zoom: 10, x: 595, y: 383 },
      { zoom: 10, x: 596, y: 383 },
      { zoom: 9, x: 296, y: 190 },
    ];
    const blocks = groupIntoBlocks(tiles);
    expect(blocks).toHaveLength(3);
    expect(blocks.flatMap((block) => block.tiles)).toHaveLength(tiles.length);
    expect(blocks[0]).toMatchObject({ zoom: 10, x: 592, y: 380 });
  });

  it('centres the camera on the block, one style zoom below the tile zoom', () => {
    const camera = blockCamera({ zoom: 2, x: 0, y: 0, tiles: [] });
    expect(camera.longitude).toBeCloseTo(0);
    expect(camera.latitude).toBeCloseTo(0);
    expect(camera.zoom).toBe(1);
  });
});

describe('map detail', () => {
  const area = (side: number) => Array.from({ length: side * side }, (_, index) => ({
    zoom: 12, x: 2000 + index % side, y: 1500 + Math.floor(index / side),
  }));

  it('keeps full detail for short routes and steps out for long ones', () => {
    expect(detailReduction(area(10))).toBe(0);
    const long = area(60);
    const levels = detailReduction(long);
    expect(levels).toBeGreaterThan(0);
    expect(vectorTileKeys(coarserTiles(long, levels)).size).toBeLessThanOrEqual(PLANNED_VECTOR_TILES);
  });

  it('covers the same ground when stepping out, and stops at the widest zoom', () => {
    expect(coarserTiles([{ zoom: 10, x: 593, y: 381 }, { zoom: 10, x: 592, y: 380 }], 1))
      .toEqual([{ zoom: 9, x: 296, y: 190 }]);
    expect(coarserTiles([{ zoom: 3, x: 7, y: 5 }], 4)).toEqual([{ zoom: 2, x: 3, y: 2 }]);
  });
});

describe('download gate', () => {
  it('never runs more than four requests at once, and frees slots after failures', async () => {
    const gate = createDownloadGate();
    let active = 0;
    let peak = 0;
    const results = await Promise.allSettled(Array.from({ length: 12 }, (_, index) => gate.run(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active -= 1;
      if (index === 2) throw new Error('offline');
      return { data: new ArrayBuffer(8), transferred: 8 };
    })));
    expect(peak).toBe(4);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(11);
    expect(gate.exceeded()).toBe(false);
  });

  it('refuses to download past the byte limit', async () => {
    const gate = createDownloadGate();
    await gate.run(async () => ({ data: new ArrayBuffer(1), transferred: MAX_DOWNLOAD_BYTES }));
    await expect(gate.run(async () => ({ data: new ArrayBuffer(1), transferred: 1 }))).rejects.toThrow();
    expect(gate.exceeded()).toBe(true);
  });
});
