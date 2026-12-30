import type { FeatureCollection, Point } from 'geojson';
import { ASPECTS, type Aspect, type SnowobsStation } from '../types';

const NAC_CENTER_URL = 'https://api.avalanche.org/v2/public/avalanche-center';
const SNOWOBS_CURRENT_URL = 'https://api.snowobs.com/wx/v1/station/data/current/';

/**
 * US Avalanche Centers verified to publish Snowbound Solutions (Snowobs)
 * mountain weather telemetry tokens via api.avalanche.org — the same
 * station network powering the NWAC/NAC Avy app.
 */
export const SNOWOBS_CENTERS = [
  'NWAC',
  'SAC',
  'BTAC',
  'FAC',
  'CNFAIC',
  'SNFAC',
  'IPAC',
  'PAC',
  'MSAC',
  'CBAC',
  'UAC',
  'MWAC',
  'ESAC',
  'WCMAC',
  'COAA',
] as const;

interface RawSnowobsFeature {
  type?: string;
  geometry?: {
    type?: string;
    coordinates?: [number, number];
  };
  properties?: {
    id?: string;
    stid?: string;
    name?: string;
    latitude?: number;
    longitude?: number;
    elevation?: number; // feet
    source?: string;
    data?: {
      air_temp?: number | null;
      snow_depth?: number | null;
      snow_depth_24h?: number | null;
      wind_speed?: number | null;
      wind_gust?: number | null;
      wind_direction?: number | null;
      relative_humidity?: number | null;
      date_time?: string | null;
    };
  };
}

interface RawSnowobsCollection {
  features?: RawSnowobsFeature[];
}

function degToCardinal(deg: number): Aspect {
  const norm = ((deg % 360) + 360) % 360;
  const idx = Math.round(norm / 45) % 8;
  return ASPECTS[idx];
}

function numOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

export function parseSnowobsFeatureCollection(
  fc: RawSnowobsCollection,
  centerId: string
): SnowobsStation[] {
  const out: SnowobsStation[] = [];
  if (!Array.isArray(fc.features)) return out;

  for (const feat of fc.features) {
    const p = feat.properties;
    if (!p) continue;
    const source = String(p.source || 'snowobs').toLowerCase();
    // Skip SNOTEL duplicates because AvaCast plots USDA SNOTEL on its own dedicated layer
    if (source === 'snotel') continue;

    const lat =
      typeof p.latitude === 'number'
        ? p.latitude
        : feat.geometry?.coordinates?.[1];
    const lng =
      typeof p.longitude === 'number'
        ? p.longitude
        : feat.geometry?.coordinates?.[0];
    if (typeof lat !== 'number' || typeof lng !== 'number') continue;

    const d = p.data || {};
    const tempF = numOrNull(d.air_temp);
    const depthIn = numOrNull(d.snow_depth);
    const depth24In = numOrNull(d.snow_depth_24h);
    const windMph = numOrNull(d.wind_speed);
    const gustMph = numOrNull(d.wind_gust);
    const windDir = numOrNull(d.wind_direction);
    const rh = numOrNull(d.relative_humidity);
    const elevFt = numOrNull(p.elevation) ?? 0;

    out.push({
      id: p.id || `${source}:${p.stid || p.name}`,
      stid: String(p.stid || ''),
      name: p.name || p.stid || 'Weather Station',
      centerId,
      source,
      lat,
      lng,
      elevationM: Math.round(elevFt * 0.3048),
      airTempC: tempF !== null ? Math.round(((tempF - 32) * 5) / 9 * 10) / 10 : null,
      snowDepthCm: depthIn !== null ? Math.round(depthIn * 2.54) : null,
      snowDepth24hCm: depth24In !== null ? Math.round(depth24In * 2.54) : null,
      windSpeedKmh: windMph !== null ? Math.round(windMph * 1.60934) : null,
      windGustKmh: gustMph !== null ? Math.round(gustMph * 1.60934) : null,
      windDirectionDeg: windDir !== null ? Math.round(windDir) : null,
      windDirectionCardinal: windDir !== null ? degToCardinal(windDir) : null,
      relativeHumidity: rh !== null ? Math.round(rh) : null,
      dateTime: typeof d.date_time === 'string' ? d.date_time : null,
    });
  }
  return out;
}

let cachedStationsPromise: Promise<SnowobsStation[]> | null = null;
let loadedStations: SnowobsStation[] = [];

async function fetchCenterStations(centerId: string): Promise<SnowobsStation[]> {
  try {
    const metaRes = await fetch(`${NAC_CENTER_URL}/${centerId}`);
    if (!metaRes.ok) return [];
    const meta = (await metaRes.json()) as {
      widget_config?: { stations?: { token?: string } };
    };
    const token = meta.widget_config?.stations?.token;
    if (!token) return [];

    const url = `${SNOWOBS_CURRENT_URL}?units=default&calcDiff=true&token=${encodeURIComponent(
      token
    )}`;
    const res = await fetch(url, {
      headers: { Accept: 'application/vnd.geo+json' },
    });
    if (!res.ok) return [];
    const fc = (await res.json()) as RawSnowobsCollection;
    return parseSnowobsFeatureCollection(fc, centerId);
  } catch {
    return [];
  }
}

export function fetchAllSnowobsStations(): Promise<SnowobsStation[]> {
  if (!cachedStationsPromise) {
    cachedStationsPromise = Promise.all(
      SNOWOBS_CENTERS.map((c) => fetchCenterStations(c))
    ).then((lists) => {
      const deduped = new Map<string, SnowobsStation>();
      for (const list of lists) {
        for (const st of list) {
          const key = `${st.source}:${st.stid || st.id}`;
          if (!deduped.has(key)) {
            deduped.set(key, st);
          }
        }
      }
      loadedStations = Array.from(deduped.values());
      return loadedStations;
    });
  }
  return cachedStationsPromise;
}

export async function fetchAllSnowobsGeoJson(): Promise<{
  geojson: FeatureCollection<Point>;
  stations: SnowobsStation[];
}> {
  const stations = await fetchAllSnowobsStations();
  return {
    stations,
    geojson: {
      type: 'FeatureCollection',
      features: stations.map((st) => ({
        type: 'Feature',
        geometry: {
          type: 'Point',
          coordinates: [st.lng, st.lat],
        },
        properties: {
          id: st.id,
          stid: st.stid,
          name: st.name,
          centerId: st.centerId,
          source: st.source,
          elevationM: st.elevationM,
          airTempC: st.airTempC,
          snowDepthCm: st.snowDepthCm,
          snowDepth24hCm: st.snowDepth24hCm,
          windSpeedKmh: st.windSpeedKmh,
          windGustKmh: st.windGustKmh,
          windDirectionDeg: st.windDirectionDeg,
          windDirectionCardinal: st.windDirectionCardinal,
          relativeHumidity: st.relativeHumidity,
          dateTime: st.dateTime,
        },
      })),
    },
  };
}

function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export async function findNearestSnowobsAsync(
  lat: number,
  lng: number,
  maxKm = 45
): Promise<SnowobsStation | null> {
  if (loadedStations.length === 0) {
    await fetchAllSnowobsStations();
  }
  return findNearestSnowobs(lat, lng, maxKm);
}

export function findNearestSnowobs(
  lat: number,
  lng: number,
  maxKm = 45
): SnowobsStation | null {
  if (loadedStations.length === 0) return null;
  let best: SnowobsStation | null = null;
  let bestDist = Infinity;
  for (const st of loadedStations) {
    const d = haversineKm(lat, lng, st.lat, st.lng);
    if (d < bestDist) {
      bestDist = d;
      best = st;
    }
  }
  if (!best || bestDist > maxKm) return null;
  return {
    ...best,
    distanceKm: Math.round(bestDist * 10) / 10,
  };
}
