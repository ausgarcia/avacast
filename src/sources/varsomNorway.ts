import type { Polygon } from 'geojson';
import {
  ASPECTS,
  createEmptyRose,
  type AvalancheProblem,
  type DangerLevel,
  type ElevationBand,
  type NormalizedForecast,
} from '../types';
import {
  clampDanger,
  computeGeometryBounds,
  parseLikelihoodWeight,
  stripHtml,
} from './geoUtils';

const VARSOM_BASE =
  'https://api01.nve.no/hydrology/forecast/avalanche/v6.3.0/api/AvalancheWarningByRegion/Detail';

interface NorwayRegionDef {
  id: number;
  name: string;
  bbox: [number, number, number, number]; // [minLng, minLat, maxLng, maxLat]
}

// Major Norwegian A-regions (NVE Varsom official region IDs)
const NORWAY_REGIONS: NorwayRegionDef[] = [
  { id: 3003, name: 'Nordenskiöld Land (Svalbard)', bbox: [13.5, 77.7, 17.6, 78.5] },
  { id: 3010, name: 'Lyngen', bbox: [19.6, 69.25, 20.6, 69.95] },
  { id: 3011, name: 'Tromsø', bbox: [18.0, 69.3, 19.6, 70.1] },
  { id: 3013, name: 'Indre Troms', bbox: [18.4, 68.5, 20.5, 69.3] },
  { id: 3014, name: 'Lofoten og Vesterålen', bbox: [13.0, 67.85, 16.0, 69.1] },
  { id: 3022, name: 'Trollheimen', bbox: [8.4, 62.55, 9.7, 63.15] },
  { id: 3023, name: 'Romsdal', bbox: [7.2, 62.2, 8.4, 62.8] },
  { id: 3024, name: 'Sunnmøre', bbox: [5.9, 61.95, 7.2, 62.55] },
  { id: 3027, name: 'Indre Fjordane', bbox: [6.0, 61.25, 7.4, 61.95] },
  { id: 3028, name: 'Jotunheimen', bbox: [7.4, 61.25, 9.0, 62.0] },
  { id: 3029, name: 'Indre Sogn', bbox: [6.7, 60.85, 8.1, 61.4] },
  { id: 3031, name: 'Voss', bbox: [5.8, 60.45, 7.1, 61.0] },
  { id: 3032, name: 'Hallingdal', bbox: [7.6, 60.35, 9.3, 61.1] },
  { id: 3034, name: 'Hardanger', bbox: [6.1, 59.85, 7.6, 60.5] },
];

function bboxToPolygon(b: [number, number, number, number]): Polygon {
  return {
    type: 'Polygon',
    coordinates: [
      [
        [b[0], b[1]],
        [b[2], b[1]],
        [b[2], b[3]],
        [b[0], b[3]],
        [b[0], b[1]],
      ],
    ],
  };
}

interface VarsomProblemRaw {
  AvalancheProblemId?: number;
  AvalancheExtName?: string;
  AvalCauseName?: string;
  AvalProbabilityName?: string;
  DestructiveSizeExtId?: number;
  ValidExpositions?: string; // 8-char binary string N,NE,E,SE,S,SW,W,NW
  ExposedHeight1?: number;
  ExposedHeightFill?: number; // 1 = above ExposedHeight1, 2 = below, 3/4 = all
  AvalancheAdvices?: Array<{ Text?: string }>;
}

interface VarsomWarningRaw {
  RegionId?: number;
  RegionName?: string;
  DangerLevel?: string | number;
  ValidFrom?: string;
  ValidTo?: string;
  PublishTime?: string;
  MainText?: string;
  AvalancheDanger?: string;
  SnowSurface?: string;
  CurrentWeaklayers?: string;
  AvalancheProblems?: VarsomProblemRaw[];
}

export function parseVarsomExpositions(
  expositions: string | undefined,
  exposedHeight1?: number,
  exposedHeightFill?: number
) {
  const rose = createEmptyRose();
  const exp = (expositions || '11111111').padEnd(8, '1');
  const activeAspects = ASPECTS.filter((_, i) => exp[i] === '1');
  const aspects = activeAspects.length > 0 ? activeAspects : [...ASPECTS];

  let lowerBoundM: number | undefined;
  let upperBoundM: number | undefined;
  const activeBands: ElevationBand[] = [];

  if (exposedHeightFill === 1 && typeof exposedHeight1 === 'number' && exposedHeight1 > 0) {
    lowerBoundM = exposedHeight1;
    activeBands.push('upper');
    if (exposedHeight1 <= 900) activeBands.push('middle');
    if (exposedHeight1 <= 500) activeBands.push('lower');
  } else if (exposedHeightFill === 2 && typeof exposedHeight1 === 'number' && exposedHeight1 > 0) {
    upperBoundM = exposedHeight1;
    activeBands.push('lower');
    if (exposedHeight1 >= 550) activeBands.push('middle');
    if (exposedHeight1 >= 1000) activeBands.push('upper');
  } else {
    activeBands.push('upper', 'middle', 'lower');
  }

  for (const b of activeBands) {
    for (const a of aspects) rose[b][a] = true;
  }

  return { rose, lowerBoundM, upperBoundM };
}

function todayIsoDate(): string {
  return new Date().toISOString().slice(0, 10);
}

export async function fetchVarsomNorwayZones(): Promise<NormalizedForecast[]> {
  const dateStr = todayIsoDate();
  const results = await Promise.allSettled(
    NORWAY_REGIONS.map(async (reg): Promise<NormalizedForecast | null> => {
      const url = `${VARSOM_BASE}/${reg.id}/2/${dateStr}/${dateStr}`;
      const res = await fetch(url);
      if (!res.ok) return null;
      const arr = (await res.json()) as VarsomWarningRaw[];
      const w = arr?.[0];
      if (!w) return null;

      const overall = clampDanger(w.DangerLevel);
      const geom = bboxToPolygon(reg.bbox);
      const { bbox, centroid } = computeGeometryBounds(geom);
      const treelineM = { lowerMaxM: 550, upperMinM: 950 };

      const problems: AvalancheProblem[] = (w.AvalancheProblems || []).map(
        (p, idx) => {
          const parsed = parseVarsomExpositions(
            p.ValidExpositions,
            p.ExposedHeight1,
            p.ExposedHeightFill
          );
          const size = Math.max(1, Math.min(5, p.DestructiveSizeExtId || 2));
          const name = p.AvalancheExtName || 'Avalanche Problem';
          const cause = p.AvalCauseName ? `Cause: ${p.AvalCauseName}. ` : '';
          const advice = (p.AvalancheAdvices || [])
            .map((a) => stripHtml(a.Text))
            .filter(Boolean)
            .join(' ');
          return {
            id: `varsom-${reg.id}-${idx}`,
            name,
            problemType: name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
            rank: idx + 1,
            likelihood: p.AvalProbabilityName || 'Possible',
            likelihoodWeight: parseLikelihoodWeight(p.AvalProbabilityName),
            sizeMin: Math.max(1, size - 1),
            sizeMax: size,
            rose: parsed.rose,
            elevationBoundsM: {
              lowerBoundM: parsed.lowerBoundM,
              upperBoundM: parsed.upperBoundM,
            },
            discussion: `${cause}${advice}`.trim(),
          };
        }
      );

      // Infer per-band danger from overall + problem bounds
      const elevationDanger: Record<ElevationBand, DangerLevel> = {
        upper: overall,
        middle: overall,
        lower: Math.max(overall > 0 ? 1 : 0, overall - 1) as DangerLevel,
      };

      return {
        id: `varsom:${reg.id}`,
        source: 'varsom-norway',
        sourceLabel: 'Norway Varsom (NVE)',
        centerId: 'NVE',
        zoneId: String(reg.id),
        centerName: 'Norwegian Water Resources & Energy Directorate (Varsom)',
        zoneName: w.RegionName || reg.name,
        regionLabel: 'Norway',
        url: `https://www.varsom.no/en/avalanche-bulletins/forecast/${encodeURIComponent(
          w.RegionName || reg.name
        )}`,
        publishedAt: w.PublishTime || w.ValidFrom || null,
        expiresAt: w.ValidTo || null,
        offSeason: false,
        overallDanger: overall,
        elevationDanger,
        treelineM,
        bottomLine: stripHtml(w.MainText),
        travelAdvice: stripHtml(w.AvalancheDanger),
        hazardDiscussion: [stripHtml(w.SnowSurface), stripHtml(w.CurrentWeaklayers)]
          .filter(Boolean)
          .join('\n\n'),
        weatherDiscussion: '',
        problems,
        detailedLoaded: true,
        centroid,
        bbox,
        geometry: geom,
      };
    })
  );

  const out: NormalizedForecast[] = [];
  for (const r of results) {
    if (r.status === 'fulfilled' && r.value) out.push(r.value);
  }
  return out;
}
