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

async function encodePng(rgba: Uint8ClampedArray): Promise<ArrayBuffer> {
  if (typeof OffscreenCanvas !== 'undefined') {
    const oc = new OffscreenCanvas(TILE_SIZE, TILE_SIZE);
    const ctx = oc.getContext('2d')!;
    const img = new ImageData(new Uint8ClampedArray(rgba), TILE_SIZE, TILE_SIZE);
    ctx.putImageData(img, 0, 0);
    const blob = await oc.convertToBlob({ type: 'image/png' });
    return blob.arrayBuffer();
  }
  const c = document.createElement('canvas');
  c.width = TILE_SIZE;
  c.height = TILE_SIZE;
  const ctx = c.getContext('2d')!;
  const img = new ImageData(new Uint8ClampedArray(rgba), TILE_SIZE, TILE_SIZE);
  ctx.putImageData(img, 0, 0);
  const blob = await new Promise<Blob>((resolve, reject) =>
    c.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob failed'))), 'image/png')
  );
  return blob.arrayBuffer();
}

export function registerAvyTileProtocol(
  aggregator: AvalancheAggregator,
  onNewDetail: (fc: NormalizedForecast) => void
): void {
  currentAggregator = aggregator;
  onDetailNeeded = onNewDetail;
  if (protocolRegistered) return;
  protocolRegistered = true;

  maplibregl.addProtocol('avy-tile', async (params) => {
    // Format: avy-tile://{mode}/{version}/{z}/{x}/{y}
    const clean = params.url.replace(/^avy-tile:\/\//, '');
    const parts = clean.split('/');
    const mode = (parts[0] || 'danger') as OverlayMode;
    const z = Number(parts[2]);
    const x = Number(parts[3]);
    const y = Number(parts[4]);

    const rgba = new Uint8ClampedArray(TILE_SIZE * TILE_SIZE * 4);

    if (mode === 'zones' || !Number.isFinite(z) || z < 8) {
      return { data: await encodePng(rgba) };
    }

    const demZ = Math.min(z, MAX_DEM_ZOOM);
    const shift = z - demZ;
    const demX = x >> shift;
    const demY = y >> shift;

    const elev = await demCache.getTile(demZ, demX, demY);
    if (!elev) {
      return { data: await encodePng(rgba) };
    }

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

    // Special path-propagation pass for Avalanche Paths & Runouts overlay
    if (mode === 'paths') {
      const GRID = 128; // 2px step per tile -> ~3ms topological runout propagation
      const stepPx = TILE_SIZE / GRID;
      const gElev = new Float32Array(GRID * GRID);
      const gSlope = new Float32Array(GRID * GRID);
      const gDanger = new Float32Array(GRID * GRID);
      const gridCellM = (cellM * stepPx) / subScale;

      for (let gy = 0; gy < GRID; gy++) {
        const py = gy * stepPx;
        const demPy = Math.min(TILE_SIZE - 1, Math.floor(subOffY + py / subScale));
        const cy = Math.min(COARSE - 1, Math.floor((py / TILE_SIZE) * COARSE));
        for (let gx = 0; gx < GRID; gx++) {
          const px = gx * stepPx;
          const demPx = Math.min(TILE_SIZE - 1, Math.floor(subOffX + px / subScale));
          const { elevationM, slopeDeg, aspectDeg } = computeSlopeAndAspect(
            elev,
            TILE_SIZE,
            TILE_SIZE,
            demPx,
            demPy,
            cellM
          );
          const gi = gy * GRID + gx;
          gElev[gi] = elevationM;
          gSlope[gi] = slopeDeg;
          let fc: NormalizedForecast | null = singleForecast;
          if (!fc && coarseFc.length > 0) {
            const cx = Math.min(COARSE - 1, Math.floor((px / TILE_SIZE) * COARSE));
            fc = coarseFc[cy * COARSE + cx];
          }
          gDanger[gi] = evaluateSlopeDangerFast(elevationM, slopeDeg, aspectDeg, fc).dangerScore;
        }
      }

      const paths = computeAvalanchePathsGrid(GRID, GRID, gridCellM, gElev, gSlope, gDanger);
      const tmp = new Uint8ClampedArray(4);
      for (let gy = 0; gy < GRID; gy++) {
        const py0 = gy * stepPx;
        for (let gx = 0; gx < GRID; gx++) {
          const gi = gy * GRID + gx;
          writeAvalanchePathPixel(tmp, 0, paths.zoneClass[gi], paths.exposure[gi]);
          if (tmp[3] === 0) continue;
          const px0 = gx * stepPx;
          for (let dy = 0; dy < stepPx; dy++) {
            for (let dx = 0; dx < stepPx; dx++) {
              const j = ((py0 + dy) * TILE_SIZE + (px0 + dx)) * 4;
              rgba[j] = tmp[0];
              rgba[j + 1] = tmp[1];
              rgba[j + 2] = tmp[2];
              rgba[j + 3] = tmp[3];
            }
          }
        }
      }

      return { data: await encodePng(rgba) };
    }

    // Render every pixel (2px step at z<=10 for instant interactivity, 1px at z>=11)
    const step = z <= 10 ? 2 : 1;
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

        if (step === 2) {
          const r = rgba[idx], g = rgba[idx + 1], b = rgba[idx + 2], a = rgba[idx + 3];
          for (let dy = 0; dy < 2 && py + dy < TILE_SIZE; dy++) {
            for (let dx = 0; dx < 2 && px + dx < TILE_SIZE; dx++) {
              const j = ((py + dy) * TILE_SIZE + (px + dx)) * 4;
              rgba[j] = r; rgba[j + 1] = g; rgba[j + 2] = b; rgba[j + 3] = a;
            }
          }
        }
      }
    }

    return { data: await encodePng(rgba) };
  });
}
