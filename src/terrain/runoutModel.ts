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

/**
 * Minimum empirical alpha-angle (energy-line / Coulomb friction angle) for large D3-D4
 * avalanche runout (Flow-R / Lied & Bakkehoi / ATES valley-reaching threshold).
 */
export const MIN_RUNOUT_ALPHA_DEG = 16;
/** High-confidence frequent runout alpha-angle threshold (D2-D3). */
export const FULL_RUNOUT_ALPHA_DEG = 23;
/** Coulomb sliding friction coefficient mu = tan(16 deg) ~ 0.287. */
const FRICTION_TAN = Math.tan(MIN_RUNOUT_ALPHA_DEG * DEG2RAD);
/** Turbulent drag velocity-head cap (m): v_max = sqrt(2 * g * 80) ~ 39.6 m/s. */
const MAX_ENERGY_HEAD_M = 80;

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

const NEIGHBORS: ReadonlyArray<[number, number, number, number, number]> = [
  [1, 0, 1, 1, 0],
  [-1, 0, 1, -1, 0],
  [0, 1, 1, 0, 1],
  [0, -1, 1, 0, -1],
  [1, 1, Math.SQRT2, Math.SQRT1_2, Math.SQRT1_2],
  [1, -1, Math.SQRT2, Math.SQRT1_2, -Math.SQRT1_2],
  [-1, 1, Math.SQRT2, -Math.SQRT1_2, Math.SQRT1_2],
  [-1, -1, Math.SQRT2, -Math.SQRT1_2, -Math.SQRT1_2],
];

/** Compact binary max-heap keyed by total energy-line height H = elev + energyHead. */
class EnergyMaxHeap {
  private idxs: Int32Array;
  private keys: Float32Array;
  size = 0;

  constructor(capacity: number) {
    this.idxs = new Int32Array(Math.max(64, capacity));
    this.keys = new Float32Array(Math.max(64, capacity));
  }

  private grow(): void {
    const nextCap = this.idxs.length * 2;
    const ni = new Int32Array(nextCap);
    const nk = new Float32Array(nextCap);
    ni.set(this.idxs);
    nk.set(this.keys);
    this.idxs = ni;
    this.keys = nk;
  }

  push(idx: number, key: number): void {
    if (this.size >= this.idxs.length) this.grow();
    let i = this.size++;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.keys[p] >= key) break;
      this.idxs[i] = this.idxs[p];
      this.keys[i] = this.keys[p];
      i = p;
    }
    this.idxs[i] = idx;
    this.keys[i] = key;
  }

  pop(): number {
    const top = this.idxs[0];
    const lastIdx = this.idxs[--this.size];
    const lastKey = this.keys[this.size];
    let i = 0;
    const half = this.size >> 1;
    while (i < half) {
      let c = (i << 1) + 1;
      const r = c + 1;
      if (r < this.size && this.keys[r] > this.keys[c]) c = r;
      if (lastKey >= this.keys[c]) break;
      this.idxs[i] = this.idxs[c];
      this.keys[i] = this.keys[c];
      i = c;
    }
    if (this.size > 0) {
      this.idxs[i] = lastIdx;
      this.keys[i] = lastKey;
    }
    return top;
  }
}

/**
 * Compute avalanche starting zones, tracks, and Flow-R / Energy-Line runout paths
 * over a DEM grid.
 *
 * Physics:
 * - Tracks kinetic energy head E = v^2 / (2g) with Coulomb friction mu = tan(16 deg)
 *   and turbulent drag cap MAX_ENERGY_HEAD_M = 80 m (~40 m/s).
 * - Traverses cells in strictly descending total energy-line height H = elev + E
 *   via a max-heap, allowing avalanches to accelerate down steep tracks and glide
 *   across flat valley floors (and modest opposite-wall run-up) until E <= 0.
 * - Uses downhill gradient + directional momentum persistence so runout fans follow
 *   natural valley/chute trajectories without artificial per-cell exponential decay.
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
  const energy = new Float32Array(n);
  const flow = new Float32Array(n);
  const sourceElev = new Float32Array(n);
  const sourceDist = new Float32Array(n);
  const overheadDanger = new Float32Array(n);
  const overheadDropM = new Float32Array(n);
  const alphaDeg = new Float32Array(n);
  const dirX = new Float32Array(n);
  const dirY = new Float32Array(n);
  const settled = new Uint8Array(n);
  const zoneClass = new Uint8Array(n);

  const heap = new EnergyMaxHeap(Math.min(n * 2, 131072));

  for (let i = 0; i < n; i++) {
    const pot = releaseZonePotential(slope[i]);
    if (pot <= 0) continue;
    const d = danger ? danger[i] : 2.0;
    const forecastScale = danger ? 0.55 + 0.45 * Math.min(1, d / 3.2) : 1.0;
    const rel = pot * forecastScale;
    release[i] = rel;

    if (rel >= 0.25) {
      energy[i] = 3.0; // Initial release momentum head
      flow[i] = rel;
      sourceElev[i] = elev[i];
      sourceDist[i] = 0;
      overheadDanger[i] = danger ? danger[i] : 2.0;
      heap.push(i, elev[i] + 3.0);
    }
  }

  while (heap.size > 0) {
    const idx = heap.pop();
    if (settled[idx]) continue;
    settled[idx] = 1;

    const curE = energy[idx];
    const curFlow = flow[idx];
    if (curE <= 0.1 || curFlow < 0.08) continue;

    const curElev = elev[idx];
    const srcE = sourceElev[idx];
    const srcD = sourceDist[idx];
    const curOhDanger = overheadDanger[idx];
    const vx = dirX[idx];
    const vy = dirY[idx];
    const hasDir = vx !== 0 || vy !== 0;

    const cx = idx % width;
    const cy = (idx - cx) / width;

    // Pass 1: find steepest local downhill gradient to normalize fan spreading
    let maxGrad = 0;
    for (let d = 0; d < 8; d++) {
      const nx = cx + NEIGHBORS[d][0];
      const ny = cy + NEIGHBORS[d][1];
      if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
      const dz = curElev - elev[ny * width + nx];
      if (dz > 0) {
        const g = dz / (cellSizeM * NEIGHBORS[d][2]);
        if (g > maxGrad) maxGrad = g;
      }
    }

    // Pass 2: propagate energy head & exposure to reachable neighbors
    for (let d = 0; d < 8; d++) {
      const dx = NEIGHBORS[d][0];
      const dy = NEIGHBORS[d][1];
      const nx = cx + dx;
      const ny = cy + dy;
      if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;

      const nIdx = ny * width + nx;
      if (settled[nIdx]) continue;

      const ds = cellSizeM * NEIGHBORS[d][2];
      const ux = NEIGHBORS[d][3];
      const uy = NEIGHBORS[d][4];
      const dz = curElev - elev[nIdx];

      // Directional momentum dot product
      const dot = hasDir ? vx * ux + vy * uy : 1.0;

      // On flat valley floors or slight opposite-wall run-up, only glide forward
      // along the avalanche's momentum vector (prevents lateral flooding on flats)
      if (dz <= 0.15) {
        if (!hasDir || dot < 0.45) continue;
      } else if (hasDir && dot < -0.25) {
        // Don't double back uphill/backwards
        continue;
      }

      // Flow-R energy balance: E_next = min(E_max, E + dz - ds * tan(16 deg))
      // Add slight extra turning friction when diverging from forward momentum
      const turnPenalty = hasDir && dot < 0.85 ? (1 - Math.max(0, dot)) * ds * 0.08 : 0;
      const nextE = Math.min(MAX_ENERGY_HEAD_M, curE + dz - ds * FRICTION_TAN - turnPenalty);
      if (nextE <= 0.1) continue;

      // Terrain routing factor: prefer steepest descent + forward momentum
      let routeFactor = 1.0;
      if (dz > 0.15 && maxGrad > 0.04) {
        const g = dz / ds;
        const gradRatio = g / maxGrad;
        // Steep slopes channel strongly; low-angle fans spread wider
        const persistence = hasDir ? 0.55 + 0.45 * Math.max(0, dot) : 1.0;
        if (gradRatio < 0.32 && (!hasDir || dot < 0.6)) continue;
        routeFactor = Math.min(1, (0.45 + 0.55 * gradRatio) * persistence);
      } else {
        // Flat glide / run-up preserves forward core, tapers at oblique angles
        routeFactor = 0.6 + 0.4 * Math.max(0, dot);
      }

      const nextDist = srcD + ds;
      const totalDrop = srcE - elev[nIdx];
      const aDeg = totalDrop > 0 ? Math.atan2(totalDrop, nextDist) * RAD2DEG : 0;

      // Exposure intensity is governed by remaining energy head & alpha-angle,
      // NOT arbitrary per-cell exponential decay
      const alphaStrength = smoothstep(MIN_RUNOUT_ALPHA_DEG - 1.5, FULL_RUNOUT_ALPHA_DEG, aDeg);
      const energyStrength = smoothstep(0, 22, nextE);
      const physStrength = Math.max(alphaStrength, energyStrength * 0.88);
      const nextFlow = Math.min(
        1,
        Math.max(curFlow * 0.985, release[nIdx]) * (0.28 + 0.72 * physStrength) * (0.72 + 0.28 * routeFactor)
      );

      if (nextFlow < 0.08) continue;

      const improvesEnergy = nextE > energy[nIdx] + 0.15;
      const improvesFlow = nextFlow > flow[nIdx] + 0.03;

      if (improvesEnergy) {
        energy[nIdx] = nextE;
        sourceElev[nIdx] = srcE;
        sourceDist[nIdx] = nextDist;
        // Blend previous momentum with new step direction (Flow-R persistence)
        const bx = hasDir ? vx * 0.55 + ux * 0.45 : ux;
        const by = hasDir ? vy * 0.55 + uy * 0.45 : uy;
        const blen = Math.hypot(bx, by) || 1;
        dirX[nIdx] = bx / blen;
        dirY[nIdx] = by / blen;
        heap.push(nIdx, elev[nIdx] + nextE);
      }

      if (improvesFlow) {
        flow[nIdx] = nextFlow;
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
    } else if (fl >= 0.22 && sl >= 20 && overheadDropM[i] >= 15) {
      zoneClass[i] = 2;
    } else if (
      fl >= 0.12 &&
      overheadDropM[i] >= 18 &&
      (alphaDeg[i] >= MIN_RUNOUT_ALPHA_DEG || energy[i] >= 1.5)
    ) {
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
  if (zoneClass === 0 || exposure < 0.11) {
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
    out[offset + 3] = Math.round(80 + strength * 120);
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
 * using a local ~2.4 km radius DEM grid centered on the point.
 */
export async function inspectRunoutAtPoint(
  lat: number,
  lng: number,
  forecast: NormalizedForecast | null
): Promise<RunoutExposure | null> {
  const z = 12;
  const radiusM = 2400;
  const size = 112;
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

  let summary = `Outside modeled avalanche starting zones and α ≥ ${MIN_RUNOUT_ALPHA_DEG}° runout paths.`;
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
