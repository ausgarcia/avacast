import { getOfflineDemBlob } from '../offline/offlineStore';
import {
  computeSlopeAndAspect,
  decodeTerrarium,
  lngLatToTileFloat,
  MAX_DEM_ZOOM,
  metersPerPixel,
  terrariumTileUrl,
  TILE_SIZE,
} from './demMath';

const MAX_CACHE_ENTRIES = 180;

class DemTileCache {
  private cache = new Map<string, Float32Array>();
  private inflight = new Map<string, Promise<Float32Array | null>>();
  private decodeCtx:
    | CanvasRenderingContext2D
    | OffscreenCanvasRenderingContext2D
    | null = null;

  private getDecodeCtx():
    | CanvasRenderingContext2D
    | OffscreenCanvasRenderingContext2D
    | null {
    if (this.decodeCtx) return this.decodeCtx;
    if (typeof OffscreenCanvas !== 'undefined') {
      const oc = new OffscreenCanvas(TILE_SIZE, TILE_SIZE);
      this.decodeCtx = oc.getContext('2d', { willReadFrequently: true });
    } else if (typeof document !== 'undefined') {
      const c = document.createElement('canvas');
      c.width = TILE_SIZE;
      c.height = TILE_SIZE;
      this.decodeCtx = c.getContext('2d', { willReadFrequently: true });
    }
    return this.decodeCtx;
  }

  public async getTile(
    z: number,
    x: number,
    y: number
  ): Promise<Float32Array | null> {
    const clampedZ = Math.min(z, MAX_DEM_ZOOM);
    const shift = z - clampedZ;
    const tx = x >> shift;
    const ty = y >> shift;
    const key = `${clampedZ}/${tx}/${ty}`;

    const hit = this.cache.get(key);
    if (hit) {
      // LRU refresh
      this.cache.delete(key);
      this.cache.set(key, hit);
      return hit;
    }

    const existing = this.inflight.get(key);
    if (existing) return existing;

    const p = this.fetchAndDecode(clampedZ, tx, ty)
      .then((grid) => {
        if (grid) {
          this.cache.set(key, grid);
          if (this.cache.size > MAX_CACHE_ENTRIES) {
            const oldest = this.cache.keys().next().value;
            if (oldest) this.cache.delete(oldest);
          }
        }
        return grid;
      })
      .finally(() => {
        this.inflight.delete(key);
      });

    this.inflight.set(key, p);
    return p;
  }

  private async fetchAndDecode(
    z: number,
    x: number,
    y: number
  ): Promise<Float32Array | null> {
    try {
      const key = `${z}/${x}/${y}`;
      let blob = await getOfflineDemBlob(key);
      if (!blob) {
        const res = await fetch(terrariumTileUrl(z, x, y), { mode: 'cors' });
        if (!res.ok) return null;
        blob = await res.blob();
      }
      const bitmap = await createImageBitmap(blob);
      const ctx = this.getDecodeCtx();
      if (!ctx) return null;

      ctx.drawImage(bitmap, 0, 0, TILE_SIZE, TILE_SIZE);
      bitmap.close();
      const img = ctx.getImageData(0, 0, TILE_SIZE, TILE_SIZE).data;

      const elev = new Float32Array(TILE_SIZE * TILE_SIZE);
      for (let i = 0, p = 0; i < elev.length; i++, p += 4) {
        elev[i] = decodeTerrarium(img[p], img[p + 1], img[p + 2]);
      }
      return elev;
    } catch {
      return null;
    }
  }

  public async sampleAt(
    lng: number,
    lat: number,
    z = 12
  ): Promise<{ elevationM: number; slopeDeg: number; aspectDeg: number } | null> {
    const clampedZ = Math.min(z, MAX_DEM_ZOOM);
    const { x, y } = lngLatToTileFloat(lng, lat, clampedZ);
    const tx = Math.floor(x);
    const ty = Math.floor(y);
    const px = Math.min(TILE_SIZE - 1, Math.max(0, Math.floor((x - tx) * TILE_SIZE)));
    const py = Math.min(TILE_SIZE - 1, Math.max(0, Math.floor((y - ty) * TILE_SIZE)));

    const grid = await this.getTile(clampedZ, tx, ty);
    if (!grid) return null;

    const cellM = metersPerPixel(lat, clampedZ);
    return computeSlopeAndAspect(grid, TILE_SIZE, TILE_SIZE, px, py, cellM);
  }
}

export const demCache = new DemTileCache();
