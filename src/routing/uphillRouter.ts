import { degreesToAspect } from '../sources/geoUtils';
import { evaluateSlopeDangerFast } from '../terrain/dangerModel';
import { demCache } from '../terrain/demCache';
import {
  computeSlopeAndAspect,
  haversineDistanceM,
  lngLatToTileFloat,
  metersPerPixel,
  TILE_SIZE,
  tileToLngLat,
} from '../terrain/demMath';
import {
  computeAvalanchePathsGrid,
  zoneClassToName,
} from '../terrain/runoutModel';
import type { NormalizedForecast, PlannedRoute, RoutePoint } from '../types';

class MinHeap {
  private keys: number[] = [];
  private vals: number[] = [];

  public get size(): number {
    return this.keys.length;
  }

  public push(key: number, val: number): void {
    this.keys.push(key);
    this.vals.push(val);
    let i = this.keys.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.keys[p] <= this.keys[i]) break;
      this.swap(i, p);
      i = p;
    }
  }

  public pop(): number {
    const top = this.vals[0];
    const lastK = this.keys.pop()!;
    const lastV = this.vals.pop()!;
    if (this.keys.length > 0) {
      this.keys[0] = lastK;
      this.vals[0] = lastV;
      let i = 0;
      const n = this.keys.length;
      while (true) {
        const l = i * 2 + 1;
        const r = l + 1;
        let smallest = i;
        if (l < n && this.keys[l] < this.keys[smallest]) smallest = l;
        if (r < n && this.keys[r] < this.keys[smallest]) smallest = r;
        if (smallest === i) break;
        this.swap(i, smallest);
        i = smallest;
      }
    }
    return top;
  }

  private swap(i: number, j: number): void {
    const tk = this.keys[i];
    this.keys[i] = this.keys[j];
    this.keys[j] = tk;
    const tv = this.vals[i];
    this.vals[i] = this.vals[j];
    this.vals[j] = tv;
  }
}

export interface RouteOptions {
  /** Higher values prioritize avalanche avoidance over shortest distance (default 6.0) */
  dangerWeight?: number;
}

const DIRS: ReadonlyArray<[number, number, number]> = [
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
 * Core A* solver over a precomputed elevation + slope + danger grid.
 * Exported directly so unit tests can verify danger-avoidance behavior deterministically.
 */
export function solveSafeUphillGrid(
  width: number,
  height: number,
  cellSizeM: number,
  elev: Float32Array,
  slope: Float32Array,
  danger: Float32Array,
  startX: number,
  startY: number,
  endX: number,
  endY: number,
  dangerWeight = 6.0,
  runoutExposure?: Float32Array,
  overheadDanger?: Float32Array
): Array<[number, number]> | null {
  const total = width * height;
  const startIdx = startY * width + startX;
  const endIdx = endY * width + endX;

  const gScore = new Float64Array(total);
  gScore.fill(Infinity);
  const cameFrom = new Int32Array(total);
  cameFrom.fill(-1);
  const closed = new Uint8Array(total);

  gScore[startIdx] = 0;
  const heap = new MinHeap();
  const heur = (x: number, y: number) =>
    Math.hypot(x - endX, y - endY) * cellSizeM;
  heap.push(heur(startX, startY), startIdx);

  while (heap.size > 0) {
    const cur = heap.pop();
    if (cur === endIdx) {
      const path: Array<[number, number]> = [];
      let p = cur;
      while (p !== -1) {
        path.push([p % width, Math.floor(p / width)]);
        p = cameFrom[p];
      }
      path.reverse();
      return path;
    }

    if (closed[cur]) continue;
    closed[cur] = 1;

    const cx = cur % width;
    const cy = Math.floor(cur / width);
    const curElev = elev[cur];
    const curG = gScore[cur];

    for (const [dx, dy, mult] of DIRS) {
      const nx = cx + dx;
      const ny = cy + dy;
      if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
      const nIdx = ny * width + nx;
      if (closed[nIdx]) continue;

      const distM = cellSizeM * mult;
      const dz = elev[nIdx] - curElev;
      const stepGradeDeg = (Math.atan2(Math.abs(dz), distM) * 180) / Math.PI;
      const localSlope = slope[nIdx];
      const localDanger = danger[nIdx];

      // 1. Base travel distance + vertical effort
      let cost = distM;
      if (dz > 0) {
        cost += dz * 1.4; // uphill climb effort
      } else {
        cost += Math.abs(dz) * 1.8; // discourage unnecessary dropping
      }

      // 2. Skin-track grade ergonomics (prefer <= 22 deg, strongly avoid > 30 deg / cliffs)
      if (stepGradeDeg > 20) {
        cost += distM * (stepGradeDeg - 20) * 0.45;
      }
      if (localSlope > 35) {
        cost += distM * (localSlope - 35) * 1.5;
      }
      if (localSlope > 48) {
        cost += distM * 80;
      }

      // 3. Avalanche danger exposure penalty (nonlinear to aggressively dodge red/orange slopes)
      if (localDanger > 0.35) {
        cost += distM * Math.pow(localDanger, 2.35) * dangerWeight;
      }

      // 4. Overhead release-zone & runout path penalty (avoid gullies/fans beneath steep faces)
      if (runoutExposure) {
        const rx = runoutExposure[nIdx];
        if (rx > 0.14) {
          const ohD = overheadDanger ? Math.max(0.8, overheadDanger[nIdx]) : 1.6;
          cost += distM * Math.pow(rx, 1.55) * ohD * dangerWeight * 0.95;
        }
      }

      const tentativeG = curG + cost;
      if (tentativeG < gScore[nIdx]) {
        gScore[nIdx] = tentativeG;
        cameFrom[nIdx] = cur;
        heap.push(tentativeG + heur(nx, ny), nIdx);
      }
    }
  }

  return null;
}

export async function planSafeUphillRoute(
  start: [number, number], // [lng, lat]
  end: [number, number],
  forecast: NormalizedForecast | null,
  options: RouteOptions = {}
): Promise<PlannedRoute> {
  const t0 = performance.now();
  const straightM = haversineDistanceM(start[1], start[0], end[1], end[0]);
  if (straightM > 30_000) {
    throw new Error('Start and finish must be within 30 km of each other.');
  }
  if (straightM < 30) {
    throw new Error('Start and finish points are too close.');
  }

  // Pick DEM zoom & stride so grid stays ~110-160 cells per axis for <150ms A*
  const z = straightM > 8000 ? 11 : 12;
  const sF = lngLatToTileFloat(start[0], start[1], z);
  const eF = lngLatToTileFloat(end[0], end[1], z);

  const sPxX = sF.x * TILE_SIZE;
  const sPxY = sF.y * TILE_SIZE;
  const ePxX = eF.x * TILE_SIZE;
  const ePxY = eF.y * TILE_SIZE;

  const spanX = Math.abs(ePxX - sPxX);
  const spanY = Math.abs(ePxY - sPxY);
  const padPx = Math.max(24, Math.round(Math.max(spanX, spanY) * 0.45));

  const minPxX = Math.floor(Math.min(sPxX, ePxX) - padPx);
  const maxPxX = Math.ceil(Math.max(sPxX, ePxX) + padPx);
  const minPxY = Math.floor(Math.min(sPxY, ePxY) - padPx);
  const maxPxY = Math.ceil(Math.max(sPxY, ePxY) + padPx);

  const rawW = maxPxX - minPxX + 1;
  const rawH = maxPxY - minPxY + 1;
  const stride = Math.max(1, Math.ceil(Math.max(rawW, rawH) / 140));
  const width = Math.ceil(rawW / stride);
  const height = Math.ceil(rawH / stride);

  // Fetch all overlapping DEM tiles in parallel
  const minTx = Math.floor(minPxX / TILE_SIZE);
  const maxTx = Math.floor(maxPxX / TILE_SIZE);
  const minTy = Math.floor(minPxY / TILE_SIZE);
  const maxTy = Math.floor(maxPxY / TILE_SIZE);

  const tileMap = new Map<string, Float32Array>();
  const fetches: Array<Promise<void>> = [];
  for (let ty = minTy; ty <= maxTy; ty++) {
    for (let tx = minTx; tx <= maxTx; tx++) {
      fetches.push(
        demCache.getTile(z, tx, ty).then((grid) => {
          if (grid) tileMap.set(`${tx}/${ty}`, grid);
        })
      );
    }
  }
  await Promise.all(fetches);

  if (tileMap.size === 0) {
    throw new Error('Could not load elevation tiles for this area.');
  }

  const midLat = (start[1] + end[1]) / 2;
  const baseCellM = metersPerPixel(midLat, z);
  const cellSizeM = baseCellM * stride;

  const elev = new Float32Array(width * height);
  const slope = new Float32Array(width * height);
  const aspect = new Float32Array(width * height);
  const danger = new Float32Array(width * height);

  for (let gy = 0; gy < height; gy++) {
    const gPxY = minPxY + gy * stride;
    const ty = Math.floor(gPxY / TILE_SIZE);
    const ly = ((gPxY % TILE_SIZE) + TILE_SIZE) % TILE_SIZE;

    for (let gx = 0; gx < width; gx++) {
      const gPxX = minPxX + gx * stride;
      const tx = Math.floor(gPxX / TILE_SIZE);
      const lx = ((gPxX % TILE_SIZE) + TILE_SIZE) % TILE_SIZE;

      const tile = tileMap.get(`${tx}/${ty}`);
      const idx = gy * width + gx;
      if (!tile) {
        elev[idx] = 0;
        slope[idx] = 0;
        aspect[idx] = 0;
        danger[idx] = 0;
        continue;
      }

      const res = computeSlopeAndAspect(tile, TILE_SIZE, TILE_SIZE, lx, ly, baseCellM);
      elev[idx] = res.elevationM;
      slope[idx] = res.slopeDeg;
      aspect[idx] = res.aspectDeg;
      danger[idx] = evaluateSlopeDangerFast(
        res.elevationM,
        res.slopeDeg,
        res.aspectDeg,
        forecast
      ).dangerScore;
    }
  }

  const paths = computeAvalanchePathsGrid(width, height, cellSizeM, elev, slope, danger);

  const startGx = Math.max(0, Math.min(width - 1, Math.round((sPxX - minPxX) / stride)));
  const startGy = Math.max(0, Math.min(height - 1, Math.round((sPxY - minPxY) / stride)));
  const endGx = Math.max(0, Math.min(width - 1, Math.round((ePxX - minPxX) / stride)));
  const endGy = Math.max(0, Math.min(height - 1, Math.round((ePxY - minPxY) / stride)));

  const rawPath = solveSafeUphillGrid(
    width,
    height,
    cellSizeM,
    elev,
    slope,
    danger,
    startGx,
    startGy,
    endGx,
    endGy,
    options.dangerWeight ?? 6.0,
    paths.exposure,
    paths.overheadDanger
  );

  if (!rawPath || rawPath.length < 2) {
    throw new Error('No viable uphill route found between these points.');
  }

  const points: RoutePoint[] = [];
  let totalDistanceM = 0;
  let elevationGainM = 0;
  let elevationLossM = 0;
  let maxSlopeDeg = 0;
  let dangerWeightedSum = 0;
  let peakDangerScore = 0;
  let highDangerDistanceM = 0;
  let runoutExposureDistanceM = 0;

  for (let i = 0; i < rawPath.length; i++) {
    const [gx, gy] = rawPath[i];
    const idx = gy * width + gx;
    const gPxX = minPxX + gx * stride + 0.5;
    const gPxY = minPxY + gy * stride + 0.5;
    const [lng, lat] =
      i === 0
        ? [start[0], start[1]]
        : i === rawPath.length - 1
          ? [end[0], end[1]]
          : tileToLngLat(gPxX / TILE_SIZE, gPxY / TILE_SIZE, z);
    const eM = elev[idx];
    const sl = slope[idx];
    const as = aspect[idx];
    const dg = danger[idx];
    const rz = zoneClassToName(paths.zoneClass[idx]);

    if (i > 0) {
      const prev = points[i - 1];
      const segM = haversineDistanceM(prev.lat, prev.lng, lat, lng);
      totalDistanceM += segM;
      const dz = eM - prev.elevationM;
      if (dz > 0) elevationGainM += dz;
      else elevationLossM += Math.abs(dz);
      dangerWeightedSum += ((prev.dangerScore + dg) / 2) * segM;
      if (dg >= 2.5) highDangerDistanceM += segM;
      if (rz !== 'none') runoutExposureDistanceM += segM;
    }

    if (sl > maxSlopeDeg) maxSlopeDeg = sl;
    if (dg > peakDangerScore) peakDangerScore = dg;

    points.push({
      lng,
      lat,
      elevationM: Math.round(eM),
      slopeDeg: Math.round(sl * 10) / 10,
      aspectCardinal: degreesToAspect(as),
      dangerScore: Math.round(dg * 100) / 100,
      runoutZone: rz,
      cumulativeDistanceM: Math.round(totalDistanceM),
    });
  }

  return {
    points,
    totalDistanceM: Math.round(totalDistanceM),
    elevationGainM: Math.round(elevationGainM),
    elevationLossM: Math.round(elevationLossM),
    maxSlopeDeg: Math.round(maxSlopeDeg * 10) / 10,
    avgDangerScore:
      totalDistanceM > 0
        ? Math.round((dangerWeightedSum / totalDistanceM) * 100) / 100
        : 0,
    peakDangerScore: Math.round(peakDangerScore * 100) / 100,
    highDangerDistanceM: Math.round(highDangerDistanceM),
    runoutExposureDistanceM: Math.round(runoutExposureDistanceM),
    computationMs: Math.round(performance.now() - t0),
  };
}
