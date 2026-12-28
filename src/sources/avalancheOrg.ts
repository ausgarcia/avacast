import type { FeatureCollection, MultiPolygon, Polygon } from 'geojson';
import {
  createEmptyRose,
  type Aspect,
  type AvalancheProblem,
  type DangerLevel,
  type ElevationBand,
  type FieldObservation,
  type NormalizedForecast,
} from '../types';
import {
  clampDanger,
  computeGeometryBounds,
  estimateTreelineM,
  parseLikelihoodWeight,
  stripHtml,
} from './geoUtils';

const MAP_LAYER_URL = 'https://api.avalanche.org/v2/public/products/map-layer';
const PRODUCT_URL = 'https://api.avalanche.org/v2/public/product';
const OBSERVATIONS_URL = 'https://api.avalanche.org/v2/public/products';

const NAC_ASPECT_MAP: Record<string, Aspect> = {
  north: 'N',
  northeast: 'NE',
  east: 'E',
  southeast: 'SE',
  south: 'S',
  southwest: 'SW',
  west: 'W',
  northwest: 'NW',
};

const NAC_BAND_MAP: Record<string, ElevationBand> = {
  upper: 'upper',
  middle: 'middle',
  lower: 'lower',
};

interface NacMapLayerProps {
  name?: string;
  center?: string;
  center_id?: string;
  state?: string;
  off_season?: boolean;
  travel_advice?: string;
  danger?: string;
  danger_level?: number;
  link?: string;
  start_date?: string;
  end_date?: string;
}

export async function fetchAvalancheOrgZones(): Promise<NormalizedForecast[]> {
  const res = await fetch(MAP_LAYER_URL);
  if (!res.ok) throw new Error(`Avalanche.org HTTP ${res.status}`);
  const fc = (await res.json()) as FeatureCollection;

  const forecasts: NormalizedForecast[] = [];
  for (const feat of fc.features) {
    if (
      !feat.geometry ||
      (feat.geometry.type !== 'Polygon' && feat.geometry.type !== 'MultiPolygon')
    ) {
      continue;
    }
    const geom = feat.geometry as Polygon | MultiPolygon;
    const p = (feat.properties || {}) as NacMapLayerProps;
    const centerId = String(p.center_id || 'NAC');
    const zoneId = String(feat.id ?? p.name ?? Math.random());
    const overall = clampDanger(p.danger_level);
    const { bbox, centroid } = computeGeometryBounds(geom);
    const treelineM = estimateTreelineM(centroid[1], centroid[0], p.state);

    forecasts.push({
      id: `nac:${centerId}:${zoneId}`,
      source: 'avalanche-org',
      sourceLabel: 'Avalanche.org (NAC)',
      centerId,
      zoneId,
      centerName: p.center || centerId,
      zoneName: p.name || 'Forecast Zone',
      regionLabel: p.state ? `${p.state}, USA` : 'USA',
      url: p.link || 'https://avalanche.org',
      publishedAt: p.start_date || null,
      expiresAt: p.end_date || null,
      offSeason: Boolean(p.off_season),
      overallDanger: overall,
      elevationDanger: {
        lower: overall,
        middle: overall,
        upper: overall,
      },
      treelineM,
      bottomLine: p.travel_advice || '',
      travelAdvice: p.travel_advice || '',
      hazardDiscussion: '',
      weatherDiscussion: '',
      problems: [],
      detailedLoaded: false,
      centroid,
      bbox,
      geometry: geom,
    });
  }
  return forecasts;
}

interface NacForecastProblem {
  id?: number | string;
  rank?: number;
  name?: string;
  likelihood?: string;
  size?: Array<string | number>;
  location?: string[];
  discussion?: string;
}

interface NacForecastDetail {
  published_time?: string;
  expires_time?: string;
  bottom_line?: string;
  hazard_discussion?: string;
  weather_discussion?: string;
  danger?: Array<{
    lower?: number;
    middle?: number;
    upper?: number;
    valid_day?: string;
  }>;
  forecast_avalanche_problems?: NacForecastProblem[];
}

export function parseNacLocationRose(locations: string[] | undefined) {
  const rose = createEmptyRose();
  if (!Array.isArray(locations)) return rose;
  for (const loc of locations) {
    const parts = loc.toLowerCase().trim().split(/\s+/);
    if (parts.length < 2) continue;
    const aspect = NAC_ASPECT_MAP[parts[0]];
    const band = NAC_BAND_MAP[parts[1]];
    if (aspect && band) {
      rose[band][aspect] = true;
    }
  }
  return rose;
}

export async function fetchAvalancheOrgDetail(
  base: NormalizedForecast
): Promise<NormalizedForecast> {
  const url = `${PRODUCT_URL}?type=forecast&center_id=${encodeURIComponent(
    base.centerId
  )}&zone_id=${encodeURIComponent(base.zoneId)}`;
  const res = await fetch(url);
  if (!res.ok) {
    return { ...base, detailedLoaded: true };
  }
  const data = (await res.json()) as NacForecastDetail;
  const currentDanger =
    data.danger?.find((d) => d.valid_day === 'current') || data.danger?.[0];

  const elevationDanger: Record<ElevationBand, DangerLevel> = {
    lower: currentDanger ? clampDanger(currentDanger.lower) : base.overallDanger,
    middle: currentDanger ? clampDanger(currentDanger.middle) : base.overallDanger,
    upper: currentDanger ? clampDanger(currentDanger.upper) : base.overallDanger,
  };
  const overallDanger = Math.max(
    base.overallDanger,
    elevationDanger.lower,
    elevationDanger.middle,
    elevationDanger.upper
  ) as DangerLevel;

  const problems: AvalancheProblem[] = (data.forecast_avalanche_problems || []).map(
    (p, idx) => {
      const sizes = (p.size || [])
        .map((s) => Number(s))
        .filter((n) => Number.isFinite(n) && n > 0);
      const sizeMin = sizes.length > 0 ? Math.min(...sizes) : 1;
      const sizeMax = sizes.length > 0 ? Math.max(...sizes) : sizeMin;
      const name = p.name || 'Avalanche Problem';
      return {
        id: String(p.id ?? idx),
        name,
        problemType: name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
        rank: p.rank ?? idx + 1,
        likelihood: p.likelihood || 'possible',
        likelihoodWeight: parseLikelihoodWeight(p.likelihood),
        sizeMin,
        sizeMax,
        rose: parseNacLocationRose(p.location),
        discussion: stripHtml(p.discussion),
      };
    }
  );

  return {
    ...base,
    publishedAt: data.published_time || base.publishedAt,
    expiresAt: data.expires_time || base.expiresAt,
    overallDanger,
    elevationDanger,
    bottomLine: stripHtml(data.bottom_line) || base.bottomLine,
    hazardDiscussion: stripHtml(data.hazard_discussion),
    weatherDiscussion: stripHtml(data.weather_discussion),
    problems,
    detailedLoaded: true,
  };
}

interface NacObservationRaw {
  id?: number | string;
  avalanche_center?: { name?: string };
  danger_rating?: number;
  published_time?: string;
  created_at?: string;
  author?: string;
  bottom_line?: string;
  hazard_discussion?: string;
}

export async function fetchAvalancheOrgObservations(
  centerId: string
): Promise<FieldObservation[]> {
  const url = `${OBSERVATIONS_URL}?type=observation&avalanche_center_id=${encodeURIComponent(
    centerId
  )}`;
  const res = await fetch(url);
  if (!res.ok) return [];
  const raw = (await res.json()) as NacObservationRaw[];
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 6).map((item, idx) => ({
    id: String(item.id ?? idx),
    source: 'avalanche-org',
    centerName: item.avalanche_center?.name || centerId,
    author: item.author || 'Field Observer',
    date: item.published_time || item.created_at || '',
    dangerRating: clampDanger(item.danger_rating),
    summary:
      stripHtml(item.bottom_line) ||
      stripHtml(item.hazard_discussion) ||
      'Field observation submitted to avalanche center.',
    url: `https://avalanche.org`,
  }));
}
