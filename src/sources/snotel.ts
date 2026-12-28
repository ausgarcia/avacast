import type { FeatureCollection, Point } from 'geojson';
import { haversineDistanceM } from '../terrain/demMath';
import type { SnotelReading } from '../types';

const AWDB_BASE = 'https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1';

interface AwdbStation {
  stationTriplet: string;
  name: string;
  stateCode: string;
  latitude?: number;
  longitude?: number;
  elevation?: number; // feet
}

const WESTERN_STATES = ['CO', 'UT', 'WY', 'MT', 'ID', 'WA', 'OR', 'CA', 'NV', 'NM', 'AK'];

const stateStationCache = new Map<string, Promise<AwdbStation[]>>();
const readingCache = new Map<string, { data: SnotelReading; ts: number }>();
const CACHE_TTL_MS = 15 * 60 * 1000;

function isInWesternUs(lat: number, lng: number): boolean {
  const conusWest = lat >= 31 && lat <= 49.5 && lng >= -125 && lng <= -102;
  const alaska = lat >= 55 && lat <= 70 && lng >= -168 && lng <= -130;
  return conusWest || alaska;
}

async function loadSnotelStations(stateHint?: string): Promise<AwdbStation[]> {
  const key =
    stateHint && WESTERN_STATES.includes(stateHint.toUpperCase())
      ? stateHint.toUpperCase()
      : 'ALL';
  let p = stateStationCache.get(key);
  if (!p) {
    const triplets =
      key === 'ALL'
        ? WESTERN_STATES.map((st) => `*:${st}:SNTL`).join(',')
        : `*:${key}:SNTL`;
    const url = `${AWDB_BASE}/stations?stationTriplets=${encodeURIComponent(
      triplets
    )}&activeOnly=true`;
    p = fetch(url)
      .then((r) => (r.ok ? (r.json() as Promise<AwdbStation[]>) : []))
      .catch(() => []);
    stateStationCache.set(key, p);
  }
  return p;
}

interface AwdbDataResp {
  stationTriplet?: string;
  data?: Array<{
    stationElement?: { elementCode?: string };
    values?: Array<{ date?: string; value?: number | null }>;
  }>;
}

export async function fetchNearestSnotel(
  lat: number,
  lng: number,
  stateHint?: string
): Promise<SnotelReading | null> {
  if (!isInWesternUs(lat, lng)) return null;

  try {
    const stations = await loadSnotelStations(stateHint);
    let best: AwdbStation | null = null;
    let bestDistM = Infinity;

    for (const s of stations) {
      if (typeof s.latitude !== 'number' || typeof s.longitude !== 'number') continue;
      const d = haversineDistanceM(lat, lng, s.latitude, s.longitude);
      if (d < bestDistM) {
        bestDistM = d;
        best = s;
      }
    }

    if (!best || bestDistM > 50_000) return null;

    const cached = readingCache.get(best.stationTriplet);
    if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
      return { ...cached.data, distanceKm: Math.round((bestDistM / 1000) * 10) / 10 };
    }

    const dataUrl = `${AWDB_BASE}/data?stationTriplets=${encodeURIComponent(
      best.stationTriplet
    )}&elements=SNWD,WTEQ,TOBS&duration=DAILY&beginDate=-3&endDate=0`;
    const res = await fetch(dataUrl);
    if (!res.ok) return null;
    const arr = (await res.json()) as AwdbDataResp[];
    const entry = arr?.[0];
    if (!entry?.data) return null;

    const latestVal = (code: string): { val: number | null; date: string } => {
      const series = entry.data?.find((d) => d.stationElement?.elementCode === code);
      const vals = series?.values || [];
      for (let i = vals.length - 1; i >= 0; i--) {
        const v = vals[i].value;
        if (typeof v === 'number' && Number.isFinite(v)) {
          return { val: v, date: vals[i].date || '' };
        }
      }
      return { val: null, date: '' };
    };

    const snwdIn = latestVal('SNWD');
    const wteqIn = latestVal('WTEQ');
    const tobsF = latestVal('TOBS');

    const reading: SnotelReading = {
      stationTriplet: best.stationTriplet,
      name: best.name,
      state: best.stateCode,
      elevationM: Math.round((best.elevation || 0) * 0.3048),
      distanceKm: Math.round((bestDistM / 1000) * 10) / 10,
      snowDepthCm: snwdIn.val !== null ? Math.round(snwdIn.val * 2.54) : null,
      sweMm: wteqIn.val !== null ? Math.round(wteqIn.val * 25.4) : null,
      tempC:
        tobsF.val !== null
          ? Math.round((((tobsF.val - 32) * 5) / 9) * 10) / 10
          : null,
      date: snwdIn.date || wteqIn.date || tobsF.date || '',
    };

    readingCache.set(best.stationTriplet, { data: reading, ts: Date.now() });
    return reading;
  } catch {
    return null;
  }
}

export async function fetchAllSnotelStationsGeoJson(): Promise<
  FeatureCollection<Point>
> {
  const stations = await loadSnotelStations('ALL');
  return {
    type: 'FeatureCollection',
    features: stations
      .filter(
        (s) => typeof s.latitude === 'number' && typeof s.longitude === 'number'
      )
      .map((s) => ({
        type: 'Feature',
        properties: {
          stationTriplet: s.stationTriplet,
          name: s.name,
          state: s.stateCode,
          elevationM: Math.round((s.elevation || 0) * 0.3048),
        },
        geometry: {
          type: 'Point',
          coordinates: [s.longitude!, s.latitude!],
        },
      })),
  };
}

export async function fetchSnotelReadingByTriplet(
  stationTriplet: string,
  name: string,
  state: string,
  elevationM: number
): Promise<SnotelReading | null> {
  const cached = readingCache.get(stationTriplet);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    return { ...cached.data, distanceKm: 0 };
  }
  try {
    const dataUrl = `${AWDB_BASE}/data?stationTriplets=${encodeURIComponent(
      stationTriplet
    )}&elements=SNWD,WTEQ,TOBS&duration=DAILY&beginDate=-3&endDate=0`;
    const res = await fetch(dataUrl);
    if (!res.ok) return null;
    const arr = (await res.json()) as AwdbDataResp[];
    const entry = arr?.[0];
    if (!entry?.data) return null;

    const latestVal = (code: string): { val: number | null; date: string } => {
      const series = entry.data?.find((d) => d.stationElement?.elementCode === code);
      const vals = series?.values || [];
      for (let i = vals.length - 1; i >= 0; i--) {
        const v = vals[i].value;
        if (typeof v === 'number' && Number.isFinite(v)) {
          return { val: v, date: vals[i].date || '' };
        }
      }
      return { val: null, date: '' };
    };

    const snwdIn = latestVal('SNWD');
    const wteqIn = latestVal('WTEQ');
    const tobsF = latestVal('TOBS');

    const reading: SnotelReading = {
      stationTriplet,
      name,
      state,
      elevationM,
      distanceKm: 0,
      snowDepthCm: snwdIn.val !== null ? Math.round(snwdIn.val * 2.54) : null,
      sweMm: wteqIn.val !== null ? Math.round(wteqIn.val * 25.4) : null,
      tempC:
        tobsF.val !== null
          ? Math.round((((tobsF.val - 32) * 5) / 9) * 10) / 10
          : null,
      date: snwdIn.date || wteqIn.date || tobsF.date || '',
    };
    readingCache.set(stationTriplet, { data: reading, ts: Date.now() });
    return reading;
  } catch {
    return null;
  }
}
