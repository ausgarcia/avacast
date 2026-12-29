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

function scorePhotonFeature(f: PhotonFeature, queryLower: string): number {
  const p = f.properties;
  if (!p?.name) return -100;
  const k = (p.osm_key || '').toLowerCase();
  const v = (p.osm_value || p.type || '').toLowerCase();

  // Deprioritize random residential streets/houses unless user explicitly searched a street
  if (
    (k === 'highway' && v !== 'mountain_pass') ||
    k === 'building' ||
    v === 'house' ||
    v === 'street' ||
    v === 'residential'
  ) {
    return -50;
  }

  let score = 0;
  const nameL = p.name.toLowerCase();
  if (nameL === queryLower) score += 40;
  else if (nameL.startsWith(queryLower)) score += 20;

  if (v === 'peak' || v === 'volcano' || v === 'mountain_pass' || v === 'saddle') score += 30;
  else if (v === 'winter_sports' || v === 'skiing' || v === 'resort') score += 28;
  else if (v === 'town' || v === 'city' || v === 'village') score += 26;
  else if (k === 'place' || k === 'natural' || k === 'boundary') score += 15;

  return score;
}

export function parsePhotonFeatures(
  features: PhotonFeature[],
  query = ''
): PlaceSearchResult[] {
  const qLower = query.trim().toLowerCase();
  const ranked = [...features]
    .map((f) => ({ f, score: scorePhotonFeature(f, qLower) }))
    .filter((x) => x.score > -40)
    .sort((a, b) => b.score - a.score);

  const sourceList = ranked.length > 0 ? ranked.map((x) => x.f) : features;
  const seen = new Set<string>();
  const out: PlaceSearchResult[] = [];
  for (const f of sourceList) {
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
  signal?: AbortSignal,
  bias?: { lat: number; lng: number }
): Promise<PlaceSearchResult[]> {
  const q = query.trim();
  if (q.length < 2) return [];
  const key = q.toLowerCase();
  const cached = placeCache.get(key);
  if (cached) return cached;

  try {
    const biasParams =
      bias && Number.isFinite(bias.lat) && Number.isFinite(bias.lng)
        ? `&lat=${bias.lat.toFixed(3)}&lon=${bias.lng.toFixed(3)}`
        : '';
    const res = await fetch(
      `https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&limit=12&lang=en${biasParams}`,
      { signal }
    );
    if (res.ok) {
      const json = (await res.json()) as { features?: PhotonFeature[] };
      const parsed = parsePhotonFeatures(json.features ?? [], q);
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
