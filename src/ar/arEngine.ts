import {
  DANGER_COLORS,
  type NormalizedForecast,
  type PlannedRoute,
  type SnowobsStation,
} from '../types';
import {
  evaluateSlopeDangerFast,
  scoreToLevel,
  writePixelColor,
} from '../terrain/dangerModel';
import { demCache } from '../terrain/demCache';
import {
  computeSlopeAndAspect,
  lngLatToTileFloat,
  metersPerPixel,
  TILE_SIZE,
} from '../terrain/demMath';
import {
  computeAvalanchePathsGrid,
  writeAvalanchePathPixel,
} from '../terrain/runoutModel';

export type ArOverlayMode = 'danger' | 'paths' | 'off';

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const EARTH_R = 6371000;

export interface ArPose {
  headingDeg: number; // 0 = North, 90 = East, clockwise
  pitchDeg: number; // 0 = level horizon, + = looking up, - = looking down
  vFovDeg: number; // vertical camera field of view (default ~54 deg)
}

export interface ArTerrainGrid {
  originLat: number;
  originLng: number;
  eyeElevM: number;
  radiusM: number;
  cellM: number;
  size: number; // width == height == size
  elev: Float32Array;
  slope: Float32Array;
  aspect: Float32Array;
  danger: Float32Array;
  rgba: Uint8ClampedArray;
  pathsRgba: Uint8ClampedArray;
}

export interface ArHitSample {
  lng: number;
  lat: number;
  elevationM: number;
  distanceM: number;
  slopeDeg: number;
  aspectDeg: number;
  dangerScore: number;
}

export interface ArHitBuffer {
  cols: number;
  rows: number;
  dist: Float32Array; // 0 = sky / miss
  cellIdx: Int32Array; // index into ArTerrainGrid, -1 = miss
}

export interface ArStationPin {
  name: string;
  source: 'snotel' | 'snowobs';
  lat: number;
  lng: number;
  elevationM: number;
  subtitle: string;
}

export function offsetMetersToLngLat(
  originLat: number,
  originLng: number,
  eastM: number,
  northM: number
): { lat: number; lng: number } {
  const lat = originLat + (northM / EARTH_R) * RAD2DEG;
  const cosLat = Math.max(0.05, Math.cos(originLat * DEG2RAD));
  const lng = originLng + (eastM / (EARTH_R * cosLat)) * RAD2DEG;
  return { lat, lng };
}

export function lngLatToOffsetMeters(
  originLat: number,
  originLng: number,
  lat: number,
  lng: number
): { eastM: number; northM: number } {
  const northM = (lat - originLat) * DEG2RAD * EARTH_R;
  const cosLat = Math.max(0.05, Math.cos(originLat * DEG2RAD));
  const eastM = (lng - originLng) * DEG2RAD * EARTH_R * cosLat;
  return { eastM, northM };
}

/**
 * Project a 3D world point (lat, lng, elevM) into 2D AR screen coordinates.
 */
export function projectWorldPointToScreen(
  originLat: number,
  originLng: number,
  eyeElevM: number,
  targetLat: number,
  targetLng: number,
  targetElevM: number,
  pose: ArPose,
  width: number,
  height: number
): { x: number; y: number; distM: number; visible: boolean } {
  const { eastM, northM } = lngLatToOffsetMeters(
    originLat,
    originLng,
    targetLat,
    targetLng
  );
  const upM = targetElevM - eyeElevM;
  const horizDist = Math.hypot(eastM, northM);
  const distM = Math.hypot(horizDist, upM);
  if (distM < 1) {
    return { x: width / 2, y: height / 2, distM, visible: false };
  }

  // Rotate world vector (east, north, up) into camera space:
  // Forward (Z) along (heading, pitch), Right (X), Up (Y)
  const hRad = pose.headingDeg * DEG2RAD;
  const pRad = pose.pitchDeg * DEG2RAD;

  // Horizontal basis
  const fwdE = Math.sin(hRad);
  const fwdN = Math.cos(hRad);
  const rightE = Math.cos(hRad);
  const rightN = -Math.sin(hRad);

  const camRight = eastM * rightE + northM * rightN;
  const camHorizFwd = eastM * fwdE + northM * fwdN;

  // Apply pitch around camera right axis
  const camFwd = camHorizFwd * Math.cos(pRad) + upM * Math.sin(pRad);
  const camUp = -camHorizFwd * Math.sin(pRad) + upM * Math.cos(pRad);

  if (camFwd <= 2) {
    return { x: -9999, y: -9999, distM, visible: false };
  }

  const focalPx = (height * 0.5) / Math.tan((pose.vFovDeg * 0.5) * DEG2RAD);
  const x = width * 0.5 + (camRight / camFwd) * focalPx;
  const y = height * 0.5 - (camUp / camFwd) * focalPx;

  const visible = x >= -80 && x <= width + 80 && y >= -80 && y <= height + 80;
  return { x, y, distM, visible };
}

/**
 * Build a local DEM + per-slope danger grid centered on (originLat, originLng)
 * for real-time 60 FPS AR horizon raymarching.
 */
export async function buildArTerrainGrid(
  originLat: number,
  originLng: number,
  forecast: NormalizedForecast | null,
  radiusM = 4200,
  size = 210
): Promise<ArTerrainGrid | null> {
  const z = 12;
  const cellM = (radiusM * 2) / size;

  // Determine bounding DEM tiles at z=12
  const sw = offsetMetersToLngLat(originLat, originLng, -radiusM, -radiusM);
  const ne = offsetMetersToLngLat(originLat, originLng, radiusM, radiusM);
  const tl = lngLatToTileFloat(sw.lng, ne.lat, z);
  const br = lngLatToTileFloat(ne.lng, sw.lat, z);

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
    for (let gx = 0; gx < size; gx++) {
      const eastM = (gx - half) * cellM;
      const { lat, lng } = offsetMetersToLngLat(originLat, originLng, eastM, northM);
      const tf = lngLatToTileFloat(lng, lat, z);
      const tx = Math.floor(tf.x);
      const ty = Math.floor(tf.y);
      const tile = tileMap.get(`${tx}/${ty}`);
      if (!tile) {
        elev[gy * size + gx] = 0;
        continue;
      }
      const px = Math.min(TILE_SIZE - 1, Math.max(0, Math.floor((tf.x - tx) * TILE_SIZE)));
      const py = Math.min(TILE_SIZE - 1, Math.max(0, Math.floor((tf.y - ty) * TILE_SIZE)));
      elev[gy * size + gx] = tile[py * TILE_SIZE + px];
    }
  }

  const slope = new Float32Array(size * size);
  const aspect = new Float32Array(size * size);
  const danger = new Float32Array(size * size);
  const rgba = new Uint8ClampedArray(size * size * 4);
  const demCellM = Math.max(cellM, metersPerPixel(originLat, z));

  for (let gy = 0; gy < size; gy++) {
    for (let gx = 0; gx < size; gx++) {
      const idx = gy * size + gx;
      const res = computeSlopeAndAspect(elev, size, size, gx, gy, demCellM);
      slope[idx] = res.slopeDeg;
      aspect[idx] = res.aspectDeg;
      const ev = evaluateSlopeDangerFast(
        res.elevationM,
        res.slopeDeg,
        res.aspectDeg,
        forecast
      );
      danger[idx] = ev.dangerScore;
      writePixelColor(rgba, idx * 4, 'danger', ev.dangerScore, res.slopeDeg, res.aspectDeg);
    }
  }

  const pathsGrid = computeAvalanchePathsGrid(size, size, cellM, elev, slope, danger);
  const pathsRgba = new Uint8ClampedArray(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    writeAvalanchePathPixel(pathsRgba, i * 4, pathsGrid.zoneClass[i], pathsGrid.exposure[i]);
  }

  const centerIdx = Math.floor(half) * size + Math.floor(half);
  const groundElevM = elev[centerIdx] || 0;

  return {
    originLat,
    originLng,
    eyeElevM: groundElevM + 2.0,
    radiusM,
    cellM,
    size,
    elev,
    slope,
    aspect,
    danger,
    rgba,
    pathsRgba,
  };
}

/**
 * Horizon-occluded column raymarcher rendering per-slope avalanche danger
 * directly onto a transparent AR overlay canvas + populating a tap hit-buffer.
 */
export function renderArTerrainFrame(
  ctx: CanvasRenderingContext2D,
  offscreen: HTMLCanvasElement,
  grid: ArTerrainGrid,
  pose: ArPose,
  opacity: number,
  overlayMode: ArOverlayMode,
  route: PlannedRoute | null,
  stations: ArStationPin[],
  dpr = 1
): ArHitBuffer {
  const width = ctx.canvas.width;
  const height = ctx.canvas.height;
  ctx.clearRect(0, 0, width, height);
  const showTerrainOverlay = overlayMode !== 'off';
  const colorBuf = overlayMode === 'paths' ? grid.pathsRgba : grid.rgba;

  const cols = offscreen.width;
  const rows = offscreen.height;
  const hitBuffer: ArHitBuffer = {
    cols,
    rows,
    dist: new Float32Array(cols * rows),
    cellIdx: new Int32Array(cols * rows).fill(-1),
  };

  const offCtx = offscreen.getContext('2d')!;
  const imgData = offCtx.createImageData(cols, rows);
  const pixels = imgData.data;

  const vFovRad = pose.vFovDeg * DEG2RAD;
  const tanHalfVFov = Math.tan(vFovRad * 0.5);
  const focalRows = (rows * 0.5) / tanHalfVFov;
  const focalPx = (height * 0.5) / tanHalfVFov;
  const pitchRad = pose.pitchDeg * DEG2RAD;
  const headingRad = pose.headingDeg * DEG2RAD;
  const halfSize = grid.size * 0.5;
  const maxDist = grid.radiusM * 0.94;
  const opacityScale = Math.max(0, Math.min(1, opacity));

  const skylineY = new Int16Array(cols).fill(rows);

  for (let col = 0; col < cols; col++) {
    // Use true canvas width/focalPx so terrain matches projectWorldPointToScreen at every aspect ratio (portrait or landscape)
    const dxPx = ((col + 0.5) / cols - 0.5) * width;
    const relAz = Math.atan2(dxPx, focalPx);
    const cosRelAz = Math.cos(relAz);
    const az = headingRad + relAz;
    const dirE = Math.sin(az);
    const dirN = Math.cos(az);

    let yBuffer = rows; // lowest (highest-y) sky row so far; terrain draws above when y < yBuffer
    let dist = 45;
    while (dist < maxDist && yBuffer > 0) {
      const eastM = dirE * dist;
      const northM = dirN * dist;
      const gx = Math.floor(halfSize + eastM / grid.cellM);
      const gy = Math.floor(halfSize - northM / grid.cellM);
      if (gx < 1 || gx >= grid.size - 1 || gy < 1 || gy >= grid.size - 1) {
        break;
      }

      const cellIdx = gy * grid.size + gx;
      const terrElev = grid.elev[cellIdx];
      const upM = terrElev - grid.eyeElevM;

      // Exact perspective projection of this column sample
      const camHorizFwd = dist * cosRelAz;
      const camFwd = camHorizFwd * Math.cos(pitchRad) + upM * Math.sin(pitchRad);
      const camUp = -camHorizFwd * Math.sin(pitchRad) + upM * Math.cos(pitchRad);

      if (camFwd > 2) {
        const screenY = Math.floor(rows * 0.5 - (camUp / camFwd) * focalRows);
        if (screenY < yBuffer) {
          const yStart = Math.max(0, screenY);
          const yEnd = Math.min(rows, yBuffer);
          const p = cellIdx * 4;
          const cr = colorBuf[p];
          const cg = colorBuf[p + 1];
          const cb = colorBuf[p + 2];
          const ca = colorBuf[p + 3];
          // Subtle distance haze attenuation
          const distFade = Math.max(0.35, 1 - dist / (maxDist * 1.15));
          const finalA = showTerrainOverlay
            ? Math.round(ca * opacityScale * distFade)
            : 0;

          for (let y = yStart; y < yEnd; y++) {
            const hIdx = y * cols + col;
            hitBuffer.dist[hIdx] = dist;
            hitBuffer.cellIdx[hIdx] = cellIdx;
            if (finalA > 0) {
              const outP = hIdx * 4;
              pixels[outP] = cr;
              pixels[outP + 1] = cg;
              pixels[outP + 2] = cb;
              pixels[outP + 3] = finalA;
            }
          }
          yBuffer = yStart;
          if (yStart < skylineY[col]) skylineY[col] = yStart;
        }
      }

      // Adaptive step size: fine up close, faster at distance
      dist += Math.max(grid.cellM * 0.85, dist * 0.022);
    }
  }

  if (showTerrainOverlay) {
    offCtx.putImageData(imgData, 0, 0);
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(offscreen, 0, 0, width, height);

    // Draw crisp skyline ridge alignment trace so user can align DEM with real peaks
    ctx.beginPath();
    let started = false;
    const scaleX = width / cols;
    const scaleY = height / rows;
    for (let col = 0; col < cols; col++) {
      const sy = skylineY[col];
      if (sy < rows && sy > 0) {
        const px = (col + 0.5) * scaleX;
        const py = sy * scaleY;
        if (!started) {
          ctx.moveTo(px, py);
          started = true;
        } else {
          ctx.lineTo(px, py);
        }
      } else {
        started = false;
      }
    }
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.72)';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.restore();
  }

  // Project and render planned safe uphill route in 3D AR space
  const cssW = width / dpr;
  const cssH = height / dpr;
  if (route && route.points.length >= 2) {
    ctx.save();
    ctx.scale(dpr, dpr);
    drawArRoute(ctx, grid, pose, route, hitBuffer, cssW, cssH);
    ctx.restore();
  }

  // Project and render nearby SNOTEL / Snowobs floating station callouts
  if (stations.length > 0) {
    ctx.save();
    ctx.scale(dpr, dpr);
    drawArStations(ctx, grid, pose, stations, cssW, cssH);
    ctx.restore();
  }

  return hitBuffer;
}

function drawArRoute(
  ctx: CanvasRenderingContext2D,
  grid: ArTerrainGrid,
  pose: ArPose,
  route: PlannedRoute,
  hitBuffer: ArHitBuffer,
  width: number,
  height: number
) {
  const pts = route.points;
  const projected = pts.map((pt) => {
    const pr = projectWorldPointToScreen(
      grid.originLat,
      grid.originLng,
      grid.eyeElevM,
      pt.lat,
      pt.lng,
      pt.elevationM + 4, // float 4m above snow surface for visibility
      pose,
      width,
      height
    );
    // Check terrain occlusion against raymarch hitBuffer
    let occluded = false;
    if (pr.visible) {
      const col = Math.min(
        hitBuffer.cols - 1,
        Math.max(0, Math.floor((pr.x / width) * hitBuffer.cols))
      );
      const row = Math.min(
        hitBuffer.rows - 1,
        Math.max(0, Math.floor((pr.y / height) * hitBuffer.rows))
      );
      const terrDist = hitBuffer.dist[row * hitBuffer.cols + col];
      if (terrDist > 0 && terrDist + 90 < pr.distM) {
        occluded = true;
      }
    }
    return { ...pr, pt, occluded };
  });

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  for (let i = 1; i < projected.length; i++) {
    const a = projected[i - 1];
    const b = projected[i];
    if (!a.visible && !b.visible) continue;
    if (a.x < -500 || b.x < -500) continue;

    const lvl = scoreToLevel((a.pt.dangerScore + b.pt.dangerScore) / 2);
    const color = lvl === 0 ? '#22c55e' : DANGER_COLORS[lvl];
    const isHidden = a.occluded && b.occluded;

    // Dark casing
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.setLineDash(isHidden ? [6, 6] : []);
    ctx.strokeStyle = 'rgba(2, 6, 23, 0.85)';
    ctx.lineWidth = isHidden ? 4 : 8;
    ctx.stroke();

    // Colored danger ribbon
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.strokeStyle = color;
    ctx.globalAlpha = isHidden ? 0.45 : 0.96;
    ctx.lineWidth = isHidden ? 2.5 : 4.5;
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  // Draw Start and Finish beacons
  const beacons: Array<{ item: (typeof projected)[number]; label: string; color: string }> = [
    { item: projected[0], label: 'START', color: '#22c55e' },
    { item: projected[projected.length - 1], label: 'FINISH', color: '#38bdf8' },
  ];
  for (const b of beacons) {
    if (!b.item.visible) continue;
    const distLabel =
      b.item.distM >= 1000
        ? `${(b.item.distM / 1000).toFixed(1)} km`
        : `${Math.round(b.item.distM)} m`;
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.arc(b.item.x, b.item.y, 7, 0, Math.PI * 2);
    ctx.fillStyle = b.color;
    ctx.fill();
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = '#0b0f17';
    ctx.stroke();

    const text = `${b.label} · ${distLabel}`;
    ctx.font = '700 11px Inter, system-ui, sans-serif';
    const tw = ctx.measureText(text).width + 14;
    const bx = b.item.x - tw / 2;
    const by = b.item.y - 30;
    ctx.fillStyle = 'rgba(11, 15, 23, 0.88)';
    ctx.beginPath();
    ctx.roundRect(bx, by, tw, 20, 10);
    ctx.fill();
    ctx.strokeStyle = b.color;
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.fillStyle = '#f8fafc';
    ctx.fillText(text, bx + 7, by + 14);
  }
  ctx.restore();
}

function drawArStations(
  ctx: CanvasRenderingContext2D,
  grid: ArTerrainGrid,
  pose: ArPose,
  stations: ArStationPin[],
  width: number,
  height: number
) {
  ctx.save();
  ctx.font = '600 10px Inter, system-ui, sans-serif';
  let drawn = 0;
  const placed: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];

  const overlaps = (x1: number, y1: number, x2: number, y2: number) =>
    placed.some(
      (b) => !(x2 + 6 < b.x1 || x1 - 6 > b.x2 || y2 + 4 < b.y1 || y1 - 4 > b.y2)
    );

  for (const st of stations) {
    if (drawn >= 5) break;
    const pr = projectWorldPointToScreen(
      grid.originLat,
      grid.originLng,
      grid.eyeElevM,
      st.lat,
      st.lng,
      st.elevationM + 30,
      pose,
      width,
      height
    );
    if (!pr.visible || pr.distM > 15000 || pr.distM < 120) continue;

    const accent = st.source === 'snowobs' ? '#10b981' : '#38bdf8';
    const distStr = `${(pr.distM / 1000).toFixed(1)} km`;
    const title = `${st.name} · ${distStr}`;
    const tw = Math.max(ctx.measureText(title).width, ctx.measureText(st.subtitle).width) + 14;
    const boxH = 28;
    const bx = Math.max(10, Math.min(width - tw - 10, pr.x - tw / 2));

    // Try base height, then one stacked tier up; skip if still colliding with a closer station
    let by = pr.y - 36;
    if (overlaps(bx, by, bx + tw, by + boxH)) {
      by = pr.y - 72;
      if (overlaps(bx, by, bx + tw, by + boxH) || by < 64) {
        continue;
      }
    }
    placed.push({ x1: bx, y1: by, x2: bx + tw, y2: by + boxH });

    ctx.beginPath();
    ctx.moveTo(pr.x, pr.y);
    ctx.lineTo(pr.x, by + boxH);
    ctx.strokeStyle = accent;
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.fillStyle = 'rgba(11, 15, 23, 0.86)';
    ctx.beginPath();
    ctx.roundRect(bx, by, tw, boxH, 7);
    ctx.fill();
    ctx.strokeStyle = accent;
    ctx.lineWidth = 1.2;
    ctx.stroke();

    ctx.fillStyle = '#f8fafc';
    ctx.fillText(title, bx + 7, by + 11);
    ctx.fillStyle = '#94a3b8';
    ctx.fillText(st.subtitle, bx + 7, by + 23);
    drawn++;
  }
  ctx.restore();
}

/**
 * Resolve a screen tap (normX in 0..1, normY in 0..1) into the exact 3D mountain slope.
 */
export function lookupArHit(
  grid: ArTerrainGrid,
  hitBuffer: ArHitBuffer,
  normX: number,
  normY: number
): ArHitSample | null {
  const col = Math.min(
    hitBuffer.cols - 1,
    Math.max(0, Math.floor(normX * hitBuffer.cols))
  );
  const row = Math.min(
    hitBuffer.rows - 1,
    Math.max(0, Math.floor(normY * hitBuffer.rows))
  );
  const hIdx = row * hitBuffer.cols + col;
  const cellIdx = hitBuffer.cellIdx[hIdx];
  const distM = hitBuffer.dist[hIdx];
  if (cellIdx < 0 || distM <= 0) return null;

  const gy = Math.floor(cellIdx / grid.size);
  const gx = cellIdx - gy * grid.size;
  const half = grid.size * 0.5;
  const eastM = (gx - half) * grid.cellM;
  const northM = (half - gy) * grid.cellM;
  const { lat, lng } = offsetMetersToLngLat(grid.originLat, grid.originLng, eastM, northM);

  return {
    lng,
    lat,
    elevationM: grid.elev[cellIdx],
    distanceM: distM,
    slopeDeg: grid.slope[cellIdx],
    aspectDeg: grid.aspect[cellIdx],
    dangerScore: grid.danger[cellIdx],
  };
}

export function buildArStationPins(
  originLat: number,
  originLng: number,
  snowobsStations: SnowobsStation[]
): ArStationPin[] {
  const pins: Array<ArStationPin & { distM: number }> = [];
  for (const st of snowobsStations) {
    const { eastM, northM } = lngLatToOffsetMeters(
      originLat,
      originLng,
      st.lat,
      st.lng
    );
    const distM = Math.hypot(eastM, northM);
    if (distM > 15000) continue;
    const parts: string[] = [];
    if (st.windSpeedKmh !== null) {
      parts.push(`${st.windSpeedKmh} km/h ${st.windDirectionCardinal || ''}`.trim());
    }
    if (st.snowDepthCm !== null) parts.push(`${st.snowDepthCm} cm`);
    if (st.airTempC !== null) parts.push(`${st.airTempC}°C`);
    pins.push({
      name: st.name,
      source: 'snowobs',
      lat: st.lat,
      lng: st.lng,
      elevationM: st.elevationM,
      subtitle: parts.join(' · ') || `${st.elevationM} m`,
      distM,
    });
  }
  pins.sort((a, b) => a.distM - b.distM);
  return pins.slice(0, 8);
}
