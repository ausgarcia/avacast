export const TILE_SIZE = 256;
export const MAX_DEM_ZOOM = 13;

export function terrariumTileUrl(z: number, x: number, y: number): string {
  return `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;
}

export function decodeTerrarium(r: number, g: number, b: number): number {
  return r * 256 + g + b / 256 - 32768;
}

export function lngLatToTileFloat(
  lng: number,
  lat: number,
  z: number
): { x: number; y: number } {
  const n = 2 ** z;
  const x = ((lng + 180) / 360) * n;
  const latRad = (lat * Math.PI) / 180;
  const y =
    ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n;
  return { x, y };
}

export function tileToLngLat(x: number, y: number, z: number): [number, number] {
  const n = 2 ** z;
  const lng = (x / n) * 360 - 180;
  const latRad = Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n)));
  const lat = (latRad * 180) / Math.PI;
  return [lng, lat];
}

export function tileToBbox(
  z: number,
  x: number,
  y: number
): [number, number, number, number] {
  const [minLng, maxLat] = tileToLngLat(x, y, z);
  const [maxLng, minLat] = tileToLngLat(x + 1, y + 1, z);
  return [minLng, minLat, maxLng, maxLat];
}

export function metersPerPixel(latDeg: number, z: number): number {
  return (156543.03392 * Math.cos((latDeg * Math.PI) / 180)) / 2 ** z;
}

/**
 * Computes Horn's 3x3 weighted gradient slope angle (degrees) and
 * compass aspect azimuth (0=N, 90=E, 180=S, 270=W, downslope direction).
 */
export function computeSlopeAndAspect(
  elev: Float32Array,
  width: number,
  height: number,
  px: number,
  py: number,
  cellSizeM: number
): { elevationM: number; slopeDeg: number; aspectDeg: number } {
  const cx = Math.max(0, Math.min(width - 1, px));
  const cy = Math.max(0, Math.min(height - 1, py));
  const xm = Math.max(0, cx - 1);
  const xp = Math.min(width - 1, cx + 1);
  const ym = Math.max(0, cy - 1);
  const yp = Math.min(height - 1, cy + 1);

  const a = elev[ym * width + xm];
  const b = elev[ym * width + cx];
  const c = elev[ym * width + xp];
  const d = elev[cy * width + xm];
  const e = elev[cy * width + cx];
  const f = elev[cy * width + xp];
  const g = elev[yp * width + xm];
  const h = elev[yp * width + cx];
  const i = elev[yp * width + xp];

  const denom = 8 * cellSizeM;
  const dzdx = (c + 2 * f + i - (a + 2 * d + g)) / denom;
  const dzdy = (g + 2 * h + i - (a + 2 * b + c)) / denom;

  const slopeRad = Math.atan(Math.sqrt(dzdx * dzdx + dzdy * dzdy));
  const slopeDeg = (slopeRad * 180) / Math.PI;

  // Downslope vector in (East, North) = (-dzdx, +dzdy)
  let aspectDeg = (Math.atan2(-dzdx, dzdy) * 180) / Math.PI;
  if (aspectDeg < 0) aspectDeg += 360;

  return { elevationM: e, slopeDeg, aspectDeg };
}

export function haversineDistanceM(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): number {
  const R = 6371000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
