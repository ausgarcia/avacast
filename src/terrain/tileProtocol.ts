import * as maplibregl from 'maplibre-gl';
import type { AvalancheAggregator } from '../sources/aggregator';
import { pointInGeometry } from '../sources/geoUtils';
import type { NormalizedForecast, OverlayMode } from '../types';
import { evaluateSlopeDangerFast, writePixelColor } from './dangerModel';
import { demCache } from './demCache';
import {
  computeSlopeAndAspect,
  MAX_DEM_ZOOM,
  metersPerPixel,
  TILE_SIZE,
  tileToBbox,
  tileToLngLat,
} from './demMath';
import { computeAvalanchePathsGrid, writeAvalanchePathPixel } from './runoutModel';

let protocolRegistered = false;
let currentAggregator: AvalancheAggregator | null = null;
let onDetailNeeded: ((fc: NormalizedForecast) => void) | null = null;

// Small LRU cache of encoded PNG tiles so panning back over recent terrain is instant
const MAX_RENDERED_TILES = 96;
const renderedTileCache = new Map<string, ArrayBuffer>();

// Shared reusable canvas to avoid allocating 20+ OffscreenCanvases per pan gesture
let sharedCanvas: OffscreenCanvas | HTMLCanvasElement | null = null;
let sharedCtx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null = null;
let sharedEmptyPng: ArrayBuffer | null = null;

// Concurrency limiter + main-thread yield so 60fps 3D pan/pitch gestures don't stutter
const MAX_CONCURRENT_RENDERS = 2;
let activeRenders = 0;
const renderWaiters: Array<() => void> = [];

async function acquireRenderSlot(signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false;
  if (activeRenders < MAX_CONCURRENT_RENDERS) {
    activeRenders++;
    return true;
  }
  await new Promise<void>((resolve) => {
    const onDone = () => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    };
    const onAbort = () => {
      const idx = renderWaiters.indexOf(onDone);
      if (idx >= 0) renderWaiters.splice(idx, 1);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    renderWaiters.push(onDone);
  });
  if (signal?.aborted) return false;
  activeRenders++;
  // Yield one macrotask so touch/pan frames flush smoothly between queued tiles
  await new Promise<void>((r) => setTimeout(r, 0));
  if (signal?.aborted) {
    releaseRenderSlot();
    return false;
  }
  return true;
}

function releaseRenderSlot(): void {
  activeRenders = Math.max(0, activeRenders - 1);
  const next = renderWaiters.shift();
  if (next) next();
}

async function encodePng(rgba: Uint8ClampedArray): Promise<ArrayBuffer> {
  if (!sharedCanvas || !sharedCtx) {
    if (typeof OffscreenCanvas !== 'undefined') {
      sharedCanvas = new OffscreenCanvas(TILE_SIZE, TILE_SIZE);
      sharedCtx = sharedCanvas.getContext('2d');
    } else {
      const c = document.createElement('canvas');
      c.width = TILE_SIZE;
      c.height = TILE_SIZE;
      sharedCanvas = c;
      sharedCtx = c.getContext('2d');
    }
  }
  const img = new ImageData(new Uint8ClampedArray(rgba), TILE_SIZE, TILE_SIZE);
  sharedCtx!.putImageData(img, 0, 0);

  if (typeof OffscreenCanvas !== 'undefined' && sharedCanvas instanceof OffscreenCanvas) {
    const blob = await sharedCanvas.convertToBlob({ type: 'image/png' });
    return blob.arrayBuffer();
  }
  const c = sharedCanvas as HTMLCanvasElement;
  const blob = await new Promise<Blob>((resolve, reject) =>
    c.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob failed'))), 'image/png')
  );
  return blob.arrayBuffer();
}

async function getEmptyPng(): Promise<ArrayBuffer> {
  if (!sharedEmptyPng) {
    sharedEmptyPng = await encodePng(new Uint8ClampedArray(TILE_SIZE * TILE_SIZE * 4));
  }
  return sharedEmptyPng.slice(0);
}

function cachePut(key: string, buf: ArrayBuffer): void {
  renderedTileCache.set(key, buf);
  if (renderedTileCache.size > MAX_RENDERED_TILES) {
    const oldest = renderedTileCache.keys().next().value;
    if (oldest) renderedTileCache.delete(oldest);
  }
}

export function registerAvyTileProtocol(
  aggregator: AvalancheAggregator,
  onNewDetail: (fc: NormalizedForecast) => void
): void {
  currentAggregator = aggregator;
  onDetailNeeded = onNewDetail;
  if (protocolRegistered) return;
  protocolRegistered = true;

  maplibregl.addProtocol('avy-tile', async (params, abortController) => {
    const signal = abortController?.signal;
    // Format: avy-tile://{mode}/{version}/{z}/{x}/{y}
    const clean = params.url.replace(/^avy-tile:\/\//, '');
    const parts = clean.split('/');
    const mode = (parts[0] || 'danger') as OverlayMode;
    const z = Number(parts[2]);
    const x = Number(parts[3]);
    const y = Number(parts[4]);

    if (signal?.aborted) {
      return { data: await getEmptyPng() };
    }

    if (mode === 'zones' || !Number.isFinite(z) || z < 8) {
      return { data: await getEmptyPng() };
    }

    const cached = renderedTileCache.get(clean);
    if (cached) {
      renderedTileCache.delete(clean);
      renderedTileCache.set(clean, cached);
      return { data: cached.slice(0) };
    }

    const demZ = Math.min(z, MAX_DEM_ZOOM);
    const shift = z - demZ;
    const demX = x >> shift;
    const demY = y >> shift;

    const elev = await demCache.getTile(demZ, demX, demY);
    if (!elev || signal?.aborted) {
      return { data: await getEmptyPng() };
    }

    const gotSlot = await acquireRenderSlot(signal);
    if (!gotSlot) {
      return { data: await getEmptyPng() };
    }

    try {
      const rgba = new Uint8ClampedArray(TILE_SIZE * TILE_SIZE * 4);
      const bbox = tileToBbox(z, x, y);
      const midLat = (bbox[1] + bbox[3]) / 2;
      const cellM = metersPerPixel(midLat, demZ);

      const candidates = currentAggregator
        ? currentAggregator.findForecastsInBbox(bbox)
        : [];

      // Trigger lazy detail fetch for visible forecast zones so aspect roses populate
      if (mode === 'danger' && candidates.length > 0 && onDetailNeeded) {
        for (const fc of candidates) {
          if (!fc.detailedLoaded && !fc.offSeason) {
            onDetailNeeded(fc);
          }
        }
      }

      // Fast path: if only one forecast covers the entire tile, skip per-pixel PIP checks
      let singleForecast: NormalizedForecast | null = null;
      if (candidates.length === 1) {
        const c = candidates[0];
        if (
          pointInGeometry(bbox[0], bbox[1], c.geometry, c.bbox) &&
          pointInGeometry(bbox[2], bbox[3], c.geometry, c.bbox) &&
          pointInGeometry(bbox[0], bbox[3], c.geometry, c.bbox) &&
          pointInGeometry(bbox[2], bbox[1], c.geometry, c.bbox)
        ) {
          singleForecast = c;
        }
      }

      const subScale = 1 << shift;
      const subOffX = (x - (demX << shift)) * (TILE_SIZE / subScale);
      const subOffY = (y - (demY << shift)) * (TILE_SIZE / subScale);

      // Coarse 8x8 forecast lookup grid when multiple/partial zones overlap tile
      const COARSE = 8;
      const coarseFc: Array<NormalizedForecast | null> = [];
      if (!singleForecast && candidates.length > 0 && (mode === 'danger' || mode === 'paths')) {
        for (let cy = 0; cy < COARSE; cy++) {
          for (let cx = 0; cx < COARSE; cx++) {
            const [lng, lat] = tileToLngLat(
              x + (cx + 0.5) / COARSE,
              y + (cy + 0.5) / COARSE,
              z
            );
            let found: NormalizedForecast | null = null;
            for (const c of candidates) {
              if (pointInGeometry(lng, lat, c.geometry, c.bbox)) {
                found = c;
                break;
              }
            }
            coarseFc.push(found);
          }
        }
      }

      // Flow-R / Energy-Line pass for Avalanche Paths & Runouts overlay
      // 96x96 core + 22-cell neighbor halo keeps valley continuity while cutting heap ops by ~42%
      if (mode === 'paths') {
        const GRID = 96;
        const PAD = 22;
        const PADDED = GRID + PAD * 2;
        const stepPx = TILE_SIZE / GRID;
        const gridCellM = (cellM * stepPx) / subScale;

        const neighborTiles = new Map<string, Float32Array>();
        neighborTiles.set('0,0', elev);
        const maxTileCoord = (1 << demZ) - 1;
        const fetches: Promise<void>[] = [];
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const ntx = demX + dx;
            const nty = demY + dy;
            if (ntx < 0 || ntx > maxTileCoord || nty < 0 || nty > maxTileCoord) continue;
            fetches.push(
              demCache.getTile(demZ, ntx, nty).then((g) => {
                if (g) neighborTiles.set(`${dx},${dy}`, g);
              })
            );
          }
        }
        await Promise.all(fetches);
        if (signal?.aborted) {
          return { data: await getEmptyPng() };
        }

        const sampleDem = (pxF: number, pyF: number): number => {
          const tdx = Math.floor(pxF / TILE_SIZE);
          const tdy = Math.floor(pyF / TILE_SIZE);
          const tile = neighborTiles.get(`${tdx},${tdy}`);
          if (tile) {
            const lx = Math.min(TILE_SIZE - 1, Math.max(0, Math.floor(pxF - tdx * TILE_SIZE)));
            const ly = Math.min(TILE_SIZE - 1, Math.max(0, Math.floor(pyF - tdy * TILE_SIZE)));
            return tile[ly * TILE_SIZE + lx];
          }
          const cx = Math.min(TILE_SIZE - 1, Math.max(0, Math.floor(pxF)));
          const cy = Math.min(TILE_SIZE - 1, Math.max(0, Math.floor(pyF)));
          return elev[cy * TILE_SIZE + cx];
        };

        const gElev = new Float32Array(PADDED * PADDED);
        for (let gy = 0; gy < PADDED; gy++) {
          const py = (gy - PAD) * stepPx;
          const demPy = subOffY + py / subScale;
          for (let gx = 0; gx < PADDED; gx++) {
            const px = (gx - PAD) * stepPx;
            const demPx = subOffX + px / subScale;
            gElev[gy * PADDED + gx] = sampleDem(demPx, demPy);
          }
        }

        const gSlope = new Float32Array(PADDED * PADDED);
        const gDanger = new Float32Array(PADDED * PADDED);
        for (let gy = 0; gy < PADDED; gy++) {
          const py = (gy - PAD) * stepPx;
          const cy = Math.min(COARSE - 1, Math.max(0, Math.floor((py / TILE_SIZE) * COARSE)));
          for (let gx = 0; gx < PADDED; gx++) {
            const px = (gx - PAD) * stepPx;
            const { elevationM, slopeDeg, aspectDeg } = computeSlopeAndAspect(
              gElev,
              PADDED,
              PADDED,
              gx,
              gy,
              gridCellM
            );
            const gi = gy * PADDED + gx;
            gSlope[gi] = slopeDeg;
            // Only starting-zone candidates (>=26 deg) need forecast danger evaluation
            if (slopeDeg >= 26) {
              let fc: NormalizedForecast | null = singleForecast;
              if (!fc && coarseFc.length > 0) {
                const cx = Math.min(COARSE - 1, Math.max(0, Math.floor((px / TILE_SIZE) * COARSE)));
                fc = coarseFc[cy * COARSE + cx];
              }
              gDanger[gi] = evaluateSlopeDangerFast(elevationM, slopeDeg, aspectDeg, fc).dangerScore;
            }
          }
        }

        if (signal?.aborted) {
          return { data: await getEmptyPng() };
        }

        const paths = computeAvalanchePathsGrid(PADDED, PADDED, gridCellM, gElev, gSlope, gDanger);
        const tmp = new Uint8ClampedArray(4);
        for (let gy = 0; gy < GRID; gy++) {
          const py0 = Math.floor(gy * stepPx);
          const py1 = Math.min(TILE_SIZE, Math.floor((gy + 1) * stepPx));
          const pgy = gy + PAD;
          for (let gx = 0; gx < GRID; gx++) {
            const gi = pgy * PADDED + (gx + PAD);
            writeAvalanchePathPixel(tmp, 0, paths.zoneClass[gi], paths.exposure[gi]);
            if (tmp[3] === 0) continue;
            const px0 = Math.floor(gx * stepPx);
            const px1 = Math.min(TILE_SIZE, Math.floor((gx + 1) * stepPx));
            for (let py = py0; py < py1; py++) {
              for (let px = px0; px < px1; px++) {
                const j = (py * TILE_SIZE + px) * 4;
                rgba[j] = tmp[0];
                rgba[j + 1] = tmp[1];
                rgba[j + 2] = tmp[2];
                rgba[j + 3] = tmp[3];
              }
            }
          }
        }

        const buf = await encodePng(rgba);
        cachePut(clean, buf);
        return { data: buf.slice(0) };
      }

      // Render at 2px step (128x128 = 4x faster on mobile WebView; MapLibre GPU linear resampling smooths seamlessly)
      const step = 2;
      for (let py = 0; py < TILE_SIZE; py += step) {
        const demPy = Math.min(
          TILE_SIZE - 1,
          Math.floor(subOffY + py / subScale)
        );
        const cy = Math.min(COARSE - 1, Math.floor((py / TILE_SIZE) * COARSE));

        for (let px = 0; px < TILE_SIZE; px += step) {
          const demPx = Math.min(
            TILE_SIZE - 1,
            Math.floor(subOffX + px / subScale)
          );
          const { elevationM, slopeDeg, aspectDeg } = computeSlopeAndAspect(
            elev,
            TILE_SIZE,
            TILE_SIZE,
            demPx,
            demPy,
            cellM
          );

          let score = 0;
          if (mode === 'danger') {
            let fc: NormalizedForecast | null = singleForecast;
            if (!fc && coarseFc.length > 0) {
              const cx = Math.min(COARSE - 1, Math.floor((px / TILE_SIZE) * COARSE));
              fc = coarseFc[cy * COARSE + cx];
            }
            score = evaluateSlopeDangerFast(elevationM, slopeDeg, aspectDeg, fc).dangerScore;
          }

          const idx = (py * TILE_SIZE + px) * 4;
          writePixelColor(rgba, idx, mode, score, slopeDeg, aspectDeg);

          const r = rgba[idx], g = rgba[idx + 1], b = rgba[idx + 2], a = rgba[idx + 3];
          const j1 = idx + 4;
          const j2 = idx + TILE_SIZE * 4;
          const j3 = j2 + 4;
          rgba[j1] = r; rgba[j1 + 1] = g; rgba[j1 + 2] = b; rgba[j1 + 3] = a;
          rgba[j2] = r; rgba[j2 + 1] = g; rgba[j2 + 2] = b; rgba[j2 + 3] = a;
          rgba[j3] = r; rgba[j3 + 1] = g; rgba[j3 + 2] = b; rgba[j3 + 3] = a;
        }
      }

      if (signal?.aborted) {
        return { data: await getEmptyPng() };
      }

      const buf = await encodePng(rgba);
      cachePut(clean, buf);
      return { data: buf.slice(0) };
    } finally {
      releaseRenderSlot();
    }
  });
}
