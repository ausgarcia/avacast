export interface PlaceSearchResult {
  name: string;
  subtitle: string;
  kind: string;
  lat: number;
  lng: number;
  zoom: number;
}

interface PhotonFeature {
  geometry?: { coordinates?: [number, number] };
  properties?: {
    name?: string;
    city?: string;
    county?: string;
    state?: string;
    country?: string;
    osm_key?: string;
    osm_value?: string;
    type?: string;
  };
}

interface OpenMeteoGeoItem {
  name?: string;
  admin1?: string;
  admin2?: string;
  country?: string;
  country_code?: string;
  latitude?: number;
  longitude?: number;
  feature_code?: string;
}

const placeCache = new Map<string, PlaceSearchResult[]>();

function classifyPhotonKind(osmKey?: string, osmValue?: string, type?: string): {
  kind: string;
  zoom: number;
} {
  const v = (osmValue || type || '').toLowerCase();
  const k = (osmKey || '').toLowerCase();
  if (v === 'peak' || v === 'volcano' || v === 'saddle' || v === 'mountain_pass') {
    return { kind: v === 'saddle' || v === 'mountain_pass' ? 'Pass' : 'Peak', zoom: 12.6 };
  }
  if (v === 'winter_sports' || v === 'skiing' || v === 'piste' || k === 'piste:type') {
    return { kind: 'Ski Area', zoom: 12.5 };
  }
  if (v === 'village' || v === 'hamlet' || v === 'town' || v === 'locality') {
    return { kind: 'Town', zoom: 12.0 };
  }
  if (v === 'city' || v === 'municipality') {
    return { kind: 'City', zoom: 11.4 };
  }
  if (v === 'county' || v === 'district' || v === 'state') {
    return { kind: 'Region', zoom: 9.8 };
  }
  return { kind: 'Place', zoom: 11.8 };
}

export function parsePhotonFeatures(features: PhotonFeature[]): PlaceSearchResult[] {
  const seen = new Set<string>();
  const out: PlaceSearchResult[] = [];
  for (const f of features) {
    const coords = f.geometry?.coordinates;
    const p = f.properties;
    if (!coords || coords.length < 2 || !p?.name) continue;
    const [lng, lat] = coords;
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;

    const subParts = [p.county, p.state, p.country].filter(
      (s): s is string => Boolean(s && s.trim() && s !== p.name)
    );
    const subtitle = subParts.join(', ') || 'Location';
    const dedupeKey = `${p.name.toLowerCase()}|${(p.state || p.country || '').toLowerCase()}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const { kind, zoom } = classifyPhotonKind(p.osm_key, p.osm_value, p.type);
    out.push({ name: p.name, subtitle, kind, lat, lng, zoom });
    if (out.length >= 6) break;
  }
  return out;
}

function parseOpenMeteoResults(items: OpenMeteoGeoItem[]): PlaceSearchResult[] {
  const out: PlaceSearchResult[] = [];
  for (const it of items) {
    if (!it.name || typeof it.latitude !== 'number' || typeof it.longitude !== 'number') {
      continue;
    }
    const subParts = [it.admin2, it.admin1, it.country || it.country_code].filter(
      (s): s is string => Boolean(s && s.trim() && s !== it.name)
    );
    const fc = (it.feature_code || '').toUpperCase();
    const isPeak = fc.startsWith('MT') || fc.startsWith('PK') || fc === 'PASS';
    out.push({
      name: it.name,
      subtitle: subParts.join(', ') || 'Location',
      kind: isPeak ? 'Peak' : 'Place',
      lat: it.latitude,
      lng: it.longitude,
      zoom: isPeak ? 12.6 : 11.8,
    });
    if (out.length >= 6) break;
  }
  return out;
}

export async function searchPlaces(
  query: string,
  signal?: AbortSignal
): Promise<PlaceSearchResult[]> {
  const q = query.trim();
  if (q.length < 2) return [];
  const key = q.toLowerCase();
  const cached = placeCache.get(key);
  if (cached) return cached;

  try {
    const res = await fetch(
      `https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&limit=8&lang=en`,
      { signal }
    );
    if (res.ok) {
      const json = (await res.json()) as { features?: PhotonFeature[] };
      const parsed = parsePhotonFeatures(json.features ?? []);
      if (parsed.length > 0) {
        placeCache.set(key, parsed);
        return parsed;
      }
    }
  } catch (err) {
    if ((err as Error)?.name === 'AbortError') return [];
  }

  // Fallback to Open-Meteo Geocoding API
  try {
    const res = await fetch(
      `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(
        q
      )}&count=6&language=en&format=json`,
      { signal }
    );
    if (res.ok) {
      const json = (await res.json()) as { results?: OpenMeteoGeoItem[] };
      const parsed = parseOpenMeteoResults(json.results ?? []);
      placeCache.set(key, parsed);
      return parsed;
    }
  } catch {
    // ignore
  }
  return [];
}
