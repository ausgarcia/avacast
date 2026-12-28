import type { NormalizedForecast, RunoutExposure, RunoutZoneClass } from '../types';
import { evaluateSlopeDangerFast } from './dangerModel';
import { demCache } from './demCache';
import {
  computeSlopeAndAspect,
  lngLatToTileFloat,
  metersPerPixel,
  TILE_SIZE,
} from './demMath';

const RAD2DEG = 180 / Math.PI;
const DEG2RAD = Math.PI / 180;
const EARTH_R = 6371000;

/** Minimum empirical alpha-angle (line-of-sight from start zone) for avalanche runout. */
export const MIN_RUNOUT_ALPHA_DEG = 18;
/** Typical high-confidence runout alpha-angle threshold. */
export const FULL_RUNOUT_ALPHA_DEG = 25;

export interface AvalanchePathGrid {
  width: number;
  height: number;
  /** 0 = none, 1 = runout, 2 = track, 3 = release */
  zoneClass: Uint8Array;
  /** 0..1 continuous path/runout exposure intensity */
  exposure: Float32Array;
  /** 0..1 local release-zone intensity */
  release: Float32Array;
  /** Vertical drop (m) from highest connected release zone above */
  overheadDropM: Float32Array;
  /** Horizontal distance (m) from originating release zone */
  overheadDistM: Float32Array;
  /** Alpha-angle (deg) from originating release zone to this cell */
  alphaDeg: Float32Array;
  /** Peak forecast danger score (0..5) of release zone feeding this cell */
  overheadDanger: Float32Array;
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

/**
 * Topographic release-zone potential (0..1) from slope steepness.
 * Slab avalanches initiate primarily on 30-45 deg slopes, ramping from 28 deg
 * and tapering on >50 deg cliff bands that sluff continuously.
 */
export function releaseZonePotential(slopeDeg: number): number {
  if (slopeDeg < 28) return 0;
  if (slopeDeg < 34) return smoothstep(28, 34, slopeDeg);
  if (slopeDeg <= 46) return 1.0;
  if (slopeDeg < 56) return 1.0 - 0.55 * smoothstep(46, 56, slopeDeg);
  return 0.35;
}

const NEIGHBORS: ReadonlyArray<[number, number, number]> = [
  [1, 0, 1],
  [-1, 0, 1],
  [0, 1, 1],
  [0, -1, 1],
  [1, 1, Math.SQRT2],
  [1, -1, Math.SQRT2],
  [-1, 1, Math.SQRT2],
  [-1, -1, Math.SQRT2],
];

/**
 * Compute avalanche starting zones, tracks, and alpha-angle runout paths over a DEM grid.
 * Uses a single elevation-descending topological pass with multi-direction flow routing
 * (O(N log N)), running in ~5-15 ms for 140x140 to 256x256 grids.
 */
export function computeAvalanchePathsGrid(
  width: number,
  height: number,
  cellSizeM: number,
  elev: Float32Array,
  slope: Float32Array,
  danger?: Float32Array
): AvalanchePathGrid {
  const n = width * height;
  const release = new Float32Array(n);
  const flow = new Float32Array(n);
  const sourceElev = new Float32Array(n);
  const sourceDist = new Float32Array(n);
  const overheadDanger = new Float32Array(n);
  const overheadDropM = new Float32Array(n);
  const alphaDeg = new Float32Array(n);
  const zoneClass = new Uint8Array(n);

  const order = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    order[i] = i;
    const pot = releaseZonePotential(slope[i]);
    if (pot > 0) {
      // Blend topographic steepness with forecast danger when available
      const d = danger ? danger[i] : 2.0;
      const forecastScale = danger ? 0.52 + 0.48 * Math.min(1, d / 3.2) : 1.0;
      release[i] = pot * forecastScale;
    }
  }

  // Sort cells highest elevation -> lowest elevation for single-pass downslope flow
  order.sort((a, b) => elev[b] - elev[a]);

  const nIdxBuf = new Int32Array(8);
  const nWeightBuf = new Float32Array(8);
  const nDistBuf = new Float32Array(8);

  for (let k = 0; k < n; k++) {
    const idx = order[k];
    const curElev = elev[idx];
    const rel = release[idx];

    if (rel >= 0.25) {
      if (rel > flow[idx]) {
        flow[idx] = rel;
      }
      if (sourceElev[idx] < curElev) {
        sourceElev[idx] = curElev;
        sourceDist[idx] = 0;
      }
      if (danger && danger[idx] > overheadDanger[idx]) {
        overheadDanger[idx] = danger[idx];
      } else if (!danger && overheadDanger[idx] < 2.0) {
        overheadDanger[idx] = 2.0;
      }
    }

    const curFlow = flow[idx];
    if (curFlow < 0.08) continue;

    const srcE = sourceElev[idx];
    const srcD = sourceDist[idx];
    const curOhDanger = overheadDanger[idx];

    const cx = idx % width;
    const cy = (idx - cx) / width;

    let downCount = 0;
    let weightSum = 0;

    for (let d = 0; d < 8; d++) {
      const nx = cx + NEIGHBORS[d][0];
      const ny = cy + NEIGHBORS[d][1];
      if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
      const nIdx = ny * width + nx;
      const drop = curElev - elev[nIdx];
      if (drop <= 0.05) continue;

      const stepM = cellSizeM * NEIGHBORS[d][2];
      const grad = drop / stepM;
      // Squared gradient concentrates flow in gullies while allowing fan spread
      const w = grad * grad;
      nIdxBuf[downCount] = nIdx;
      nWeightBuf[downCount] = w;
      nDistBuf[downCount] = stepM;
      weightSum += w;
      downCount++;
    }

    if (downCount === 0 || weightSum <= 0) continue;

    for (let d = 0; d < downCount; d++) {
      const nIdx = nIdxBuf[d];
      const share = nWeightBuf[d] / weightSum;
      const nextDist = srcD + nDistBuf[d];
      const totalDrop = srcE - elev[nIdx];
      if (totalDrop <= 0 || nextDist <= 0) continue;

      const aDeg = Math.atan2(totalDrop, nextDist) * RAD2DEG;
      if (aDeg < MIN_RUNOUT_ALPHA_DEG) continue;

      const alphaFactor = smoothstep(MIN_RUNOUT_ALPHA_DEG, FULL_RUNOUT_ALPHA_DEG, aDeg);
      const nSlope = slope[nIdx];
      // Steep tracks preserve momentum; low-angle runout fans attenuate with alpha-angle
      const retention = nSlope >= 24 ? 0.96 : 0.86 * (0.45 + 0.55 * alphaFactor);
      // Slight channeling boost when multiple paths converge into a gully
      const contrib = curFlow * Math.pow(share, 0.55) * retention;

      if (contrib > flow[nIdx]) {
        flow[nIdx] = Math.min(1, contrib);
      } else if (contrib > 0.08) {
        // Converging gullies accumulate modestly without exploding
        flow[nIdx] = Math.min(1, flow[nIdx] + contrib * 0.25);
      }

      if (srcE > sourceElev[nIdx] || sourceElev[nIdx] === 0) {
        sourceElev[nIdx] = srcE;
        sourceDist[nIdx] = nextDist;
      }
      if (curOhDanger > overheadDanger[nIdx]) {
        overheadDanger[nIdx] = curOhDanger;
      }
      if (aDeg > alphaDeg[nIdx]) {
        alphaDeg[nIdx] = aDeg;
      }
      if (totalDrop > overheadDropM[nIdx]) {
        overheadDropM[nIdx] = totalDrop;
      }
    }
  }

  // Classify each cell into Release (3), Track (2), Runout (1), or None (0)
  for (let i = 0; i < n; i++) {
    const rel = release[i];
    const fl = flow[i];
    const sl = slope[i];
    if (rel >= 0.35) {
      zoneClass[i] = 3;
    } else if (fl >= 0.24 && sl >= 22 && overheadDropM[i] >= 15) {
      zoneClass[i] = 2;
    } else if (fl >= 0.14 && overheadDropM[i] >= 20 && alphaDeg[i] >= MIN_RUNOUT_ALPHA_DEG) {
      zoneClass[i] = 1;
    } else {
      zoneClass[i] = 0;
    }
  }

  return {
    width,
    height,
    zoneClass,
    exposure: flow,
    release,
    overheadDropM,
    overheadDistM: sourceDist,
    alphaDeg,
    overheadDanger,
  };
}

/**
 * Write distinct RGBA colors for the Avalanche Paths & Runouts layer:
 * - Release / Starting Zone: Vivid Rose-Red (#e11d48)
 * - Track / Chute: Electric Purple (#a855f7)
 * - Runout Fan / Valley Trap: Cyan (#06b6d4)
 */
export function writeAvalanchePathPixel(
  out: Uint8ClampedArray,
  offset: number,
  zoneClass: number,
  exposure: number
): void {
  if (zoneClass === 0 || exposure < 0.12) {
    out[offset] = 0;
    out[offset + 1] = 0;
    out[offset + 2] = 0;
    out[offset + 3] = 0;
    return;
  }

  const strength = Math.max(0.25, Math.min(1, exposure));
  if (zoneClass === 3) {
    // Release / Starting Zone — Crimson Rose
    out[offset] = 225;
    out[offset + 1] = 29;
    out[offset + 2] = 72;
    out[offset + 3] = Math.round(115 + strength * 115);
  } else if (zoneClass === 2) {
    // Avalanche Track / Gully — Violet
    out[offset] = 168;
    out[offset + 1] = 85;
    out[offset + 2] = 247;
    out[offset + 3] = Math.round(95 + strength * 110);
  } else {
    // Runout Zone — Cyan
    out[offset] = 6;
    out[offset + 1] = 182;
    out[offset + 2] = 212;
    out[offset + 3] = Math.round(80 + strength * 115);
  }
}

export function zoneClassToName(c: number): RunoutZoneClass {
  if (c === 3) return 'release';
  if (c === 2) return 'track';
  if (c === 1) return 'runout';
  return 'none';
}

/**
 * Inspect overhead avalanche release zones & runout exposure at a single (lat, lng)
 * using a local ~1.8 km radius DEM grid centered on the point.
 */
export async function inspectRunoutAtPoint(
  lat: number,
  lng: number,
  forecast: NormalizedForecast | null
): Promise<RunoutExposure | null> {
  const z = 12;
  const radiusM = 1800;
  const size = 96;
  const cellM = (radiusM * 2) / size;

  const cosLat = Math.max(0.05, Math.cos(lat * DEG2RAD));
  const dLat = (radiusM / EARTH_R) * RAD2DEG;
  const dLng = (radiusM / (EARTH_R * cosLat)) * RAD2DEG;

  const tl = lngLatToTileFloat(lng - dLng, lat + dLat, z);
  const br = lngLatToTileFloat(lng + dLng, lat - dLat, z);
  const minTx = Math.floor(tl.x);
  const maxTx = Math.floor(br.x);
  const minTy = Math.floor(tl.y);
  const maxTy = Math.floor(br.y);

  const tileMap = new Map<string, Float32Array>();
  const fetches: Promise<void>[] = [];
  for (let ty = minTy; ty <= maxTy; ty++) {
    for (let tx = minTx; tx <= maxTx; tx++) {
      fetches.push(
        demCache.getTile(z, tx, ty).then((g) => {
          if (g) tileMap.set(`${tx}/${ty}`, g);
        })
      );
    }
  }
  await Promise.all(fetches);
  if (tileMap.size === 0) return null;

  const elev = new Float32Array(size * size);
  const half = size * 0.5;
  for (let gy = 0; gy < size; gy++) {
    const northM = (half - gy) * cellM;
    const pLat = lat + (northM / EARTH_R) * RAD2DEG;
    for (let gx = 0; gx < size; gx++) {
      const eastM = (gx - half) * cellM;
      const pLng = lng + (eastM / (EARTH_R * cosLat)) * RAD2DEG;
      const tf = lngLatToTileFloat(pLng, pLat, z);
      const tx = Math.floor(tf.x);
      const ty = Math.floor(tf.y);
      const tile = tileMap.get(`${tx}/${ty}`);
      if (!tile) continue;
      const px = Math.min(TILE_SIZE - 1, Math.max(0, Math.floor((tf.x - tx) * TILE_SIZE)));
      const py = Math.min(TILE_SIZE - 1, Math.max(0, Math.floor((tf.y - ty) * TILE_SIZE)));
      elev[gy * size + gx] = tile[py * TILE_SIZE + px];
    }
  }

  const slope = new Float32Array(size * size);
  const danger = new Float32Array(size * size);
  const demCellM = Math.max(cellM, metersPerPixel(lat, z));

  for (let gy = 0; gy < size; gy++) {
    for (let gx = 0; gx < size; gx++) {
      const idx = gy * size + gx;
      const res = computeSlopeAndAspect(elev, size, size, gx, gy, demCellM);
      slope[idx] = res.slopeDeg;
      danger[idx] = evaluateSlopeDangerFast(
        res.elevationM,
        res.slopeDeg,
        res.aspectDeg,
        forecast
      ).dangerScore;
    }
  }

  const paths = computeAvalanchePathsGrid(size, size, cellM, elev, slope, danger);
  const centerIdx = Math.floor(half) * size + Math.floor(half);
  const zc = zoneClassToName(paths.zoneClass[centerIdx]);
  const exp = Math.round(paths.exposure[centerIdx] * 100) / 100;
  const dropM = Math.round(paths.overheadDropM[centerIdx]);
  const distM = Math.round(paths.overheadDistM[centerIdx]);
  const aDeg = Math.round(paths.alphaDeg[centerIdx] * 10) / 10;
  const ohDanger = Math.round(paths.overheadDanger[centerIdx] * 10) / 10;

  let summary = 'Outside modeled avalanche starting zones and α ≥ 18° runout paths.';
  if (zc === 'release') {
    summary = `Steep avalanche starting zone (${Math.round(slope[centerIdx])}°) capable of releasing slides downslope.`;
  } else if (zc === 'track') {
    summary = `In an avalanche track/gully below ${dropM} m vertical of steep starting terrain (α = ${aDeg}°).`;
  } else if (zc === 'runout') {
    summary = `In an avalanche runout zone below ${dropM} m vertical of overhead starting terrain (${distM} m upslope, α = ${aDeg}°).`;
  }

  return {
    zone: zc,
    exposureScore: exp,
    overheadDropM: dropM,
    overheadDistM: distM,
    alphaAngleDeg: aDeg,
    overheadDangerScore: ohDanger,
    summary,
  };
}
