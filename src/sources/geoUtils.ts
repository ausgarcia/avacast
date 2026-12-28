import type { MultiPolygon, Polygon, Position } from 'geojson';
import {
  ASPECTS,
  type Aspect,
  type DangerLevel,
} from '../types';

export function stripHtml(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&rsquo;|&lsquo;|&#39;/gi, "'")
    .replace(/&rdquo;|&ldquo;|&quot;/gi, '"')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function clampDanger(v: unknown): DangerLevel {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n >= 5) return 5;
  return Math.round(n) as DangerLevel;
}

export function parseDangerText(text: string | null | undefined): DangerLevel {
  if (!text) return 0;
  const s = text.toLowerCase().trim();
  if (s.includes('extreme') || s === '5') return 5;
  if (s.includes('high') || s === '4') return 4;
  if (s.includes('considerable') || s === '3') return 3;
  if (s.includes('moderate') || s === '2') return 2;
  if (s.includes('low') || s === '1') return 1;
  return 0;
}

export function parseLikelihoodWeight(text: string | null | undefined): number {
  const s = (text || '').toLowerCase();
  if (s.includes('almost certain')) return 1.0;
  if (s.includes('very likely') || s.includes('certain')) return 0.92;
  if (s.includes('likely')) return 0.8;
  if (s.includes('possible')) return 0.62;
  if (s.includes('unlikely')) return 0.42;
  return 0.65;
}

export function degreesToAspect(deg: number): Aspect {
  const norm = ((deg % 360) + 360) % 360;
  const idx = Math.round(norm / 45) % 8;
  return ASPECTS[idx];
}

export function angularDiffDeg(a: number, b: number): number {
  const d = Math.abs((((a - b) % 360) + 360) % 360);
  return d > 180 ? 360 - d : d;
}

export function computeGeometryBounds(geom: Polygon | MultiPolygon): {
  bbox: [number, number, number, number];
  centroid: [number, number];
} {
  let minLng = Infinity;
  let minLat = Infinity;
  let maxLng = -Infinity;
  let maxLat = -Infinity;

  const visitRing = (ring: Position[]) => {
    for (const pt of ring) {
      const [lng, lat] = pt;
      if (lng < minLng) minLng = lng;
      if (lng > maxLng) maxLng = lng;
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
    }
  };

  if (geom.type === 'Polygon') {
    for (const ring of geom.coordinates) visitRing(ring);
  } else {
    for (const poly of geom.coordinates) {
      for (const ring of poly) visitRing(ring);
    }
  }

  if (!Number.isFinite(minLng)) {
    return { bbox: [0, 0, 0, 0], centroid: [0, 0] };
  }

  return {
    bbox: [minLng, minLat, maxLng, maxLat],
    centroid: [(minLng + maxLng) / 2, (minLat + maxLat) / 2],
  };
}

function pointInRing(lng: number, lat: number, ring: Position[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    const intersect =
      yi > lat !== yj > lat &&
      lng < ((xj - xi) * (lat - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function pointInPolygonCoords(lng: number, lat: number, rings: Position[][]): boolean {
  if (rings.length === 0 || !pointInRing(lng, lat, rings[0])) return false;
  for (let i = 1; i < rings.length; i++) {
    if (pointInRing(lng, lat, rings[i])) return false;
  }
  return true;
}

export function pointInGeometry(
  lng: number,
  lat: number,
  geom: Polygon | MultiPolygon,
  bbox?: [number, number, number, number]
): boolean {
  if (bbox) {
    if (lng < bbox[0] || lng > bbox[2] || lat < bbox[1] || lat > bbox[3]) {
      return false;
    }
  }
  if (geom.type === 'Polygon') {
    return pointInPolygonCoords(lng, lat, geom.coordinates);
  }
  for (const poly of geom.coordinates) {
    if (pointInPolygonCoords(lng, lat, poly)) return true;
  }
  return false;
}

export function bboxesIntersect(
  a: [number, number, number, number],
  b: [number, number, number, number]
): boolean {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
}

export function estimateTreelineM(
  lat: number,
  lng: number,
  regionHint?: string
): { lowerMaxM: number; upperMinM: number } {
  const hint = (regionHint || '').toUpperCase();
  if (hint === 'CO' || hint === 'NM') return { lowerMaxM: 2950, upperMinM: 3500 };
  if (hint === 'UT' || hint === 'WY' || hint === 'ID') return { lowerMaxM: 2450, upperMinM: 3000 };
  if (hint === 'CA' || hint === 'NV') return { lowerMaxM: 2350, upperMinM: 2900 };
  if (hint === 'MT') return { lowerMaxM: 2050, upperMinM: 2550 };
  if (hint === 'WA' || hint === 'OR') return { lowerMaxM: 1450, upperMinM: 1950 };
  if (hint === 'AK') return { lowerMaxM: 550, upperMinM: 1050 };
  if (hint === 'NH' || hint === 'VT' || hint === 'ME') return { lowerMaxM: 1150, upperMinM: 1450 };
  // Europe (Alps)
  if (lng > 4 && lng < 18 && lat > 44 && lat < 49) {
    return { lowerMaxM: 1700, upperMinM: 2250 };
  }
  // Norway / high latitude
  if (lat >= 58) {
    return { lowerMaxM: 550, upperMinM: 1000 };
  }
  // Canada Rockies / Interior BC
  if (lat >= 49 && lng < -110) {
    return { lowerMaxM: 1750, upperMinM: 2200 };
  }
  return { lowerMaxM: 2100, upperMinM: 2700 };
}
