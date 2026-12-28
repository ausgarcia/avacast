import type { FeatureCollection, MultiPolygon, Polygon } from 'geojson';
import {
  ASPECTS,
  createEmptyRose,
  type AvalancheProblem,
  type DangerLevel,
  type ElevationBand,
  type NormalizedForecast,
} from '../types';
import {
  computeGeometryBounds,
  estimateTreelineM,
  parseDangerText,
  parseLikelihoodWeight,
  stripHtml,
} from './geoUtils';

const AREAS_URL = 'https://api.avalanche.ca/forecasts/en/areas';
const POINT_URL = 'https://api.avalanche.ca/forecasts/en/products/point';

interface AvCanAreaProps {
  id?: string;
  name?: string;
  centroid?: [number, number];
}

export async function fetchAvalancheCanadaZones(): Promise<NormalizedForecast[]> {
  const res = await fetch(AREAS_URL);
  if (!res.ok) throw new Error(`Avalanche Canada HTTP ${res.status}`);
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
    const p = (feat.properties || {}) as AvCanAreaProps;
    const zoneId = String(feat.id || p.id || Math.random());
    const { bbox, centroid } = computeGeometryBounds(geom);
    const pt: [number, number] =
      Array.isArray(p.centroid) && p.centroid.length === 2 ? p.centroid : centroid;
    const treelineM = estimateTreelineM(pt[1], pt[0], 'CA-CAN');

    forecasts.push({
      id: `avcan:${zoneId}`,
      source: 'avalanche-canada',
      sourceLabel: 'Avalanche Canada',
      centerId: 'AVCAN',
      zoneId,
      centerName: 'Avalanche Canada',
      zoneName: p.name || 'Canadian Forecast Region',
      regionLabel: 'Canada',
      url: 'https://avalanche.ca/map',
      publishedAt: null,
      expiresAt: null,
      offSeason: false,
      overallDanger: 2, // updated when detail is fetched
      elevationDanger: { lower: 2, middle: 2, upper: 2 },
      treelineM,
      bottomLine: 'Tap or zoom into this region to load the live Avalanche Canada bulletin.',
      travelAdvice: '',
      hazardDiscussion: '',
      weatherDiscussion: '',
      problems: [],
      detailedLoaded: false,
      centroid: pt,
      bbox,
      geometry: geom,
    });
  }
  return forecasts;
}

interface AvCanFactor {
  type?: { value?: string; display?: string };
  graphic?: { id?: string; alt?: string };
}

interface AvCanProblem {
  type?: { value?: string; display?: string };
  comment?: string;
  factors?: AvCanFactor[];
}

interface AvCanPointResponse {
  url?: string;
  area?: { name?: string };
  report?: {
    title?: string;
    dateIssued?: string;
    validUntil?: string;
    highlights?: string;
    terrainAndTravelAdvice?: string[];
    summaries?: Array<{
      type?: { value?: string };
      content?: string;
    }>;
    dangerRatings?: Array<{
      ratings?: {
        alp?: { rating?: { value?: string } };
        tln?: { rating?: { value?: string } };
        btl?: { rating?: { value?: string } };
      };
    }>;
    problems?: AvCanProblem[];
  };
}

export function parseAvCanProblemFactors(factors: AvCanFactor[] | undefined) {
  const rose = createEmptyRose();
  const activeBands: ElevationBand[] = [];
  const activeAspects = new Set<(typeof ASPECTS)[number]>();
  let likelihood = 'possible';
  let sizeMin = 1;
  let sizeMax = 2;

  for (const f of factors || []) {
    const kind = f.type?.value || '';
    const gid = (f.graphic?.id || '').toLowerCase();
    const alt = (f.graphic?.alt || '').toLowerCase();

    if (kind === 'elevation') {
      // elevation-1-1-1_en -> [btl, tln, alp] or alt text
      const m = gid.match(/elevation-(\d)-(\d)-(\d)/);
      if (m) {
        if (m[1] === '1') activeBands.push('lower');
        if (m[2] === '1') activeBands.push('middle');
        if (m[3] === '1') activeBands.push('upper');
      } else {
        if (alt.includes('below')) activeBands.push('lower');
        if (alt.includes('treeline') && !alt.startsWith(' below')) activeBands.push('middle');
        if (alt.includes('alpine')) activeBands.push('upper');
      }
    } else if (kind === 'aspect') {
      // aspect-1-1-1-1-1-1-1-1_en -> N, NE, E, SE, S, SW, W, NW
      const m = gid.match(/aspect-(\d)-(\d)-(\d)-(\d)-(\d)-(\d)-(\d)-(\d)/);
      if (m) {
        for (let i = 0; i < 8; i++) {
          if (m[i + 1] === '1') activeAspects.add(ASPECTS[i]);
        }
      } else {
        const map: Array<[string, (typeof ASPECTS)[number]]> = [
          ['northeast', 'NE'],
          ['northwest', 'NW'],
          ['southeast', 'SE'],
          ['southwest', 'SW'],
          ['north', 'N'],
          ['east', 'E'],
          ['south', 'S'],
          ['west', 'W'],
        ];
        let remaining = alt;
        for (const [word, asp] of map) {
          if (remaining.includes(word)) {
            activeAspects.add(asp);
            remaining = remaining.replaceAll(word, '');
          }
        }
      }
    } else if (kind === 'likelihood') {
      likelihood = alt.trim() || gid.replace(/^likelihood-/, '').replace(/_en$/, '');
    } else if (kind === 'size') {
      const nums = (gid.match(/\d+(?:\.\d+)?/g) || [])
        .map(Number)
        .filter((n) => n >= 1 && n <= 5);
      if (nums.length > 0) {
        sizeMin = Math.min(...nums);
        sizeMax = Math.max(...nums);
      }
    }
  }

  const bands = activeBands.length > 0 ? activeBands : (['upper', 'middle'] as ElevationBand[]);
  const aspects = activeAspects.size > 0 ? Array.from(activeAspects) : [...ASPECTS];
  for (const b of bands) {
    for (const a of aspects) {
      rose[b][a] = true;
    }
  }

  return { rose, likelihood, sizeMin, sizeMax };
}

export async function fetchAvalancheCanadaDetail(
  base: NormalizedForecast
): Promise<NormalizedForecast> {
  const [lng, lat] = base.centroid;
  const url = `${POINT_URL}?lat=${lat.toFixed(4)}&long=${lng.toFixed(4)}`;
  const res = await fetch(url);
  if (!res.ok) {
    return { ...base, detailedLoaded: true };
  }
  const data = (await res.json()) as AvCanPointResponse;
  const rep = data.report;
  if (!rep) return { ...base, detailedLoaded: true };

  const todayRatings = rep.dangerRatings?.[0]?.ratings;
  const elevationDanger: Record<ElevationBand, DangerLevel> = {
    upper: parseDangerText(todayRatings?.alp?.rating?.value),
    middle: parseDangerText(todayRatings?.tln?.rating?.value),
    lower: parseDangerText(todayRatings?.btl?.rating?.value),
  };
  const overallDanger = Math.max(
    elevationDanger.upper,
    elevationDanger.middle,
    elevationDanger.lower
  ) as DangerLevel;

  const problems: AvalancheProblem[] = (rep.problems || []).map((p, idx) => {
    const parsed = parseAvCanProblemFactors(p.factors);
    const name = p.type?.display || p.type?.value || 'Avalanche Problem';
    return {
      id: `avcan-p-${idx}`,
      name,
      problemType: p.type?.value || name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
      rank: idx + 1,
      likelihood: parsed.likelihood,
      likelihoodWeight: parseLikelihoodWeight(parsed.likelihood),
      sizeMin: parsed.sizeMin,
      sizeMax: parsed.sizeMax,
      rose: parsed.rose,
      discussion: stripHtml(p.comment),
    };
  });

  const snowpackSummary = rep.summaries?.find((s) => s.type?.value === 'snowpack')?.content;
  const weatherSummary = rep.summaries?.find((s) => s.type?.value === 'weather')?.content;

  return {
    ...base,
    zoneName: rep.title || data.area?.name || base.zoneName,
    url: data.url || base.url,
    publishedAt: rep.dateIssued || base.publishedAt,
    expiresAt: rep.validUntil || base.expiresAt,
    overallDanger,
    elevationDanger,
    bottomLine: stripHtml(rep.highlights) || base.bottomLine,
    travelAdvice: (rep.terrainAndTravelAdvice || []).map(stripHtml).join('\n'),
    hazardDiscussion: stripHtml(snowpackSummary),
    weatherDiscussion: stripHtml(weatherSummary),
    problems,
    detailedLoaded: true,
  };
}
