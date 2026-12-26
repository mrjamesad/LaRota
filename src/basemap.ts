import type { Map as MapLibreMap } from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';

const STYLE_URL = 'https://tiles.openfreemap.org/styles/bright';
const PROTOCOL = 'larota-tile';

/** Required wherever the map is shown, the exported video included. */
export const MAP_ATTRIBUTION = '© OpenMapTiles Data from OpenStreetMap';

/** OpenFreeMap's limits for one user-started download: https://openfreemap.org/tos/ */
const MAX_PARALLEL_DOWNLOADS = 4;
const MAX_DOWNLOADED_TILES = 3000;
export const MAX_DOWNLOAD_BYTES = 50_000_000;
/** Leaves headroom under the byte limit: tiles average around 180 kB on the wire. */
export const PLANNED_VECTOR_TILES = 250;
const DOWNLOAD_TIMEOUT_MS = 20_000;

const TILE_SIZE = 256;
const PIXEL_RATIO = 2;
const MIN_TILE_ZOOM = 2;
/**
 * Tiles are cut from larger blocks drawn with a margin, so place names are not
 * sliced at every tile edge.
 */
const BLOCK_TILES = 4;
const BLOCK_MARGIN = 64;

export interface TileCoordinate {
  zoom: number;
  x: number;
  y: number;
}

export interface TileBlock extends TileCoordinate {
  tiles: TileCoordinate[];
}

export function tileKey(tile: TileCoordinate): string {
  return `${tile.zoom}/${tile.x}/${tile.y}`;
}

function ancestor(tile: TileCoordinate, levels: number): TileCoordinate {
  return {
    zoom: tile.zoom - levels,
    x: Math.floor(tile.x / 2 ** levels),
    y: Math.floor(tile.y / 2 ** levels),
  };
}

/** The same ground covered with tiles from `levels` zooms further out. */
export function coarserTiles(tiles: TileCoordinate[], levels: number): TileCoordinate[] {
  const result = new Map<string, TileCoordinate>();
  for (const tile of tiles) {
    const coarse = ancestor(tile, tile.zoom - coarserZoom(tile.zoom, levels));
    result.set(tileKey(coarse), coarse);
  }
  return [...result.values()];
}

export function coarserZoom(zoom: number, levels: number): number {
  return Math.max(Math.min(zoom, MIN_TILE_ZOOM), zoom - levels);
}

/** One 512-pixel vector tile stands behind each 2×2 group of map tiles. */
export function vectorTileKeys(tiles: TileCoordinate[]): Set<string> {
  return new Set(tiles.map((tile) => tileKey(ancestor(tile, 1))));
}

/** How many zooms to step out so a long history stays within one download. */
export function detailReduction(tiles: TileCoordinate[]): number {
  let levels = 0;
  while (levels < 6 && vectorTileKeys(coarserTiles(tiles, levels)).size > PLANNED_VECTOR_TILES) levels += 1;
  return levels;
}

export function groupIntoBlocks(tiles: TileCoordinate[]): TileBlock[] {
  const blocks = new Map<string, TileBlock>();
  for (const tile of tiles) {
    const origin = {
      zoom: tile.zoom,
      x: Math.floor(tile.x / BLOCK_TILES) * BLOCK_TILES,
      y: Math.floor(tile.y / BLOCK_TILES) * BLOCK_TILES,
    };
    const key = tileKey(origin);
    const block = blocks.get(key) ?? { ...origin, tiles: [] };
    block.tiles.push(tile);
    blocks.set(key, block);
  }
  return [...blocks.values()];
}

export function blockCamera(block: TileBlock): { longitude: number; latitude: number; zoom: number } {
  const tileCount = 2 ** block.zoom;
  const x = (block.x + BLOCK_TILES / 2) / tileCount;
  const y = (block.y + BLOCK_TILES / 2) / tileCount;
  return {
    longitude: x * 360 - 180,
    latitude: Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180 / Math.PI,
    // MapLibre's world is 512 pixels wide at zoom 0, not 256.
    zoom: block.zoom - 1,
  };
}

interface Download {
  data: ArrayBuffer;
  /** Bytes on the wire; `data` is already decompressed. */
  transferred: number;
}

export function createDownloadGate() {
  let active = 0;
  let tiles = 0;
  let bytes = 0;
  let exceeded = false;
  const waiting: Array<() => void> = [];
  return {
    exceeded: () => exceeded,
    empty: () => bytes === 0,
    async run(download: () => Promise<Download>): Promise<ArrayBuffer> {
      if (active >= MAX_PARALLEL_DOWNLOADS) await new Promise<void>((resolve) => waiting.push(resolve));
      else active += 1;
      try {
        if (tiles >= MAX_DOWNLOADED_TILES || bytes >= MAX_DOWNLOAD_BYTES) {
          exceeded = true;
          throw new Error('Harita indirme sınırı aşıldı.');
        }
        tiles += 1;
        const { data, transferred } = await download();
        bytes += transferred;
        return data;
      } finally {
        // A finished request hands its slot straight to the next in line.
        const next = waiting.shift();
        if (next) next();
        else active -= 1;
      }
    },
  };
}

function abortError(): DOMException {
  return new DOMException('Oluşturma durduruldu.', 'AbortError');
}

async function tileImage(source: HTMLCanvasElement, block: TileBlock, tile: TileCoordinate): Promise<HTMLImageElement> {
  const size = TILE_SIZE * PIXEL_RATIO;
  const margin = BLOCK_MARGIN * PIXEL_RATIO;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Çizim yüzeyi kullanılamıyor.');
  context.drawImage(
    source,
    margin + (tile.x - block.x) * size,
    margin + (tile.y - block.y) * size,
    size,
    size,
    0,
    0,
    size,
    size,
  );
  // Kept as encoded images: hundreds of live canvases exhaust a phone's memory.
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve));
  canvas.width = 0;
  if (!blob) throw new Error('Harita karosu oluşturulamadı.');
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    return image;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Draws OpenFreeMap's vector map into the raster tiles the renderer works with. */
export async function renderTiles(
  coordinates: TileCoordinate[],
  signal?: AbortSignal,
  onProgress?: (completed: number, total: number) => void,
): Promise<Map<string, HTMLImageElement>> {
  const tiles = new Map<string, HTMLImageElement>();
  if (coordinates.length === 0) return tiles;
  const maplibre = await import('maplibre-gl');
  if (signal?.aborted) throw abortError();
  maplibre.setWorkerUrl(new URL(workerUrl, window.location.href).href);

  const gate = createDownloadGate();
  // Unique per render, so an overlapping preview and export keep separate budgets.
  const protocol = `${PROTOCOL}-${Math.random().toString(36).slice(2)}`;
  const needed = vectorTileKeys(coordinates);
  maplibre.addProtocol(protocol, async (request, controller) => {
    // A block's margin reaches ground the video never shows; leave it empty.
    const vectorTile = /\/(\d+\/\d+\/\d+)\.pbf/.exec(request.url);
    if (vectorTile && !needed.has(vectorTile[1])) return { data: new ArrayBuffer(0) };
    const data = await gate.run(async () => {
      const timeout = window.setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
      try {
        const response = await fetch(request.url.replace(`${protocol}://`, 'https://'), {
          signal: controller.signal,
        });
        if (!response.ok) throw new Error(`Harita verisi alınamadı (${response.status}).`);
        const data = await response.arrayBuffer();
        return { data, transferred: Number(response.headers.get('content-length')) || data.byteLength };
      } finally {
        window.clearTimeout(timeout);
      }
    });
    return { data };
  });

  const container = document.createElement('div');
  const side = BLOCK_TILES * TILE_SIZE + 2 * BLOCK_MARGIN;
  container.style.cssText = `position:fixed;left:-99999px;top:0;width:${side}px;height:${side}px;pointer-events:none`;
  container.setAttribute('aria-hidden', 'true');
  document.body.append(container);

  let map: MapLibreMap | undefined;
  try {
    const blocks = groupIntoBlocks(coordinates);
    const cameraFor = (block: TileBlock) => {
      const { longitude, latitude, zoom } = blockCamera(block);
      return { center: [longitude, latitude] as [number, number], zoom };
    };
    const activeMap = new maplibre.Map({
      container,
      style: STYLE_URL,
      ...cameraFor(blocks[0]),
      pixelRatio: PIXEL_RATIO,
      maxCanvasSize: [side * PIXEL_RATIO, side * PIXEL_RATIO],
      interactive: false,
      attributionControl: false,
      fadeDuration: 0,
      canvasContextAttributes: { preserveDrawingBuffer: true },
      // The default keeps the view inside the world, which would shift polar blocks.
      transformConstrain: (center, zoom) => ({ center, zoom }),
      transformRequest: (url, type) => ({
        url: type === 'Tile' ? url.replace('https://', `${protocol}://`) : url,
      }),
    });
    map = activeMap;

    const settled = (): Promise<void> => new Promise((resolve, reject) => {
      const finish = (error?: Error): void => {
        activeMap.off('idle', onIdle);
        activeMap.off('error', onError);
        activeMap.off('webglcontextlost', onLost);
        signal?.removeEventListener('abort', onAbort);
        if (error) reject(error);
        else resolve();
      };
      const onIdle = (): void => finish();
      // A single missing tile is tolerable; a map that never got its style is not.
      const onError = (): void => {
        if (!activeMap.style?._loaded) finish(new Error('Harita yüklenemedi. Bağlantını kontrol edip yeniden dene.'));
      };
      const onLost = (): void => finish(new Error('Harita çizimi kesildi. Yeniden dene.'));
      const onAbort = (): void => finish(abortError());
      activeMap.on('idle', onIdle);
      activeMap.on('error', onError);
      activeMap.on('webglcontextlost', onLost);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });

    for (const block of blocks) {
      const ready = settled();
      activeMap.jumpTo(cameraFor(block));
      activeMap.triggerRepaint();
      await ready;
      if (gate.exceeded()) {
        throw new Error('Bu rota için gereken harita çok büyük. Daha kısa bir tarih aralığı seç.');
      }
      if (gate.empty()) throw new Error('Harita yüklenemedi. Bağlantını kontrol edip yeniden dene.');
      for (const tile of block.tiles) {
        tiles.set(tileKey(tile), await tileImage(activeMap.getCanvas(), block, tile));
        if (signal?.aborted) throw abortError();
        onProgress?.(tiles.size, coordinates.length);
      }
    }
    return tiles;
  } finally {
    map?.remove();
    container.remove();
    maplibre.removeProtocol(protocol);
  }
}
