import type { FeatureCollection, MultiPolygon, Polygon } from 'geojson';
import {
  ASPECTS,
  createEmptyRose,
  type Aspect,
  type AvalancheProblem,
  type DangerLevel,
  type ElevationBand,
  type NormalizedForecast,
} from '../types';
import {
  computeGeometryBounds,
  estimateTreelineM,
  parseDangerText,
  stripHtml,
} from './geoUtils';

const SLF_GEOJSON_URL = 'https://aws.slf.ch/api/bulletin/caaml/en/geojson';

interface SlfDangerRating {
  mainValue?: string;
  elevation?: { lowerBound?: string; upperBound?: string };
}

interface SlfProblem {
  problemType?: string;
  comment?: string;
  dangerRatingValue?: string;
  aspects?: string[];
  elevation?: { lowerBound?: string; upperBound?: string };
}

interface SlfProps {
  bulletinID?: string;
  publicationTime?: string;
  validTime?: { startTime?: string; endTime?: string };
  regions?: Array<{ regionID?: string; name?: string }>;
  dangerRatings?: SlfDangerRating[];
  avalancheProblems?: SlfProblem[];
  snowpackStructure?: { comment?: string };
  weatherForecast?: { comment?: string };
  avalancheActivity?: { highlights?: string; comment?: string };
}

function parseBoundM(val?: string): number | undefined {
  if (!val) return undefined;
  if (val.toLowerCase() === 'treeline') return 2000;
  const n = Number(val);
  return Number.isFinite(n) ? n : undefined;
}

function formatProblemType(slug?: string): string {
  if (!slug) return 'Avalanche Problem';
  return slug
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

export async function fetchSlfSwitzerlandZones(): Promise<NormalizedForecast[]> {
  const res = await fetch(SLF_GEOJSON_URL);
  if (!res.ok) throw new Error(`SLF Switzerland HTTP ${res.status}`);
  const fc = (await res.json()) as FeatureCollection;

  const forecasts: NormalizedForecast[] = [];
  for (let idx = 0; idx < fc.features.length; idx++) {
    const feat = fc.features[idx];
    if (
      !feat.geometry ||
      (feat.geometry.type !== 'Polygon' && feat.geometry.type !== 'MultiPolygon')
    ) {
      continue;
    }
    const geom = feat.geometry as Polygon | MultiPolygon;
    const p = (feat.properties || {}) as SlfProps;
    const region = p.regions?.[0];
    const regionId = region?.regionID || `CH-${idx}`;
    const regionName = region?.name || 'Swiss Alpine Region';
    const { bbox, centroid } = computeGeometryBounds(geom);
    const treelineM = estimateTreelineM(centroid[1], centroid[0], 'CH');

    // Compute per-band danger from SLF dangerRatings
    const elevationDanger: Record<ElevationBand, DangerLevel> = {
      lower: 1,
      middle: 1,
      upper: 1,
    };
    let overall: DangerLevel = 0;
    for (const dr of p.dangerRatings || []) {
      const lvl = parseDangerText(dr.mainValue);
      if (lvl > overall) overall = lvl;
      const lb = parseBoundM(dr.elevation?.lowerBound);
      const ub = parseBoundM(dr.elevation?.upperBound);
      if (lb === undefined && ub === undefined) {
        elevationDanger.lower = Math.max(elevationDanger.lower, lvl) as DangerLevel;
        elevationDanger.middle = Math.max(elevationDanger.middle, lvl) as DangerLevel;
        elevationDanger.upper = Math.max(elevationDanger.upper, lvl) as DangerLevel;
      } else {
        if (lb === undefined || lb <= treelineM.lowerMaxM) {
          elevationDanger.lower = Math.max(elevationDanger.lower, lvl) as DangerLevel;
        }
        if (
          (lb === undefined || lb <= treelineM.upperMinM) &&
          (ub === undefined || ub >= treelineM.lowerMaxM)
        ) {
          elevationDanger.middle = Math.max(elevationDanger.middle, lvl) as DangerLevel;
        }
        if (ub === undefined || ub >= treelineM.upperMinM) {
          elevationDanger.upper = Math.max(elevationDanger.upper, lvl) as DangerLevel;
        }
      }
    }
    if (overall === 0) {
      elevationDanger.lower = 0;
      elevationDanger.middle = 0;
      elevationDanger.upper = 0;
    }

    const problems: AvalancheProblem[] = (p.avalancheProblems || []).map(
      (prob, pIdx) => {
        const rose = createEmptyRose();
        const lb = parseBoundM(prob.elevation?.lowerBound);
        const ub = parseBoundM(prob.elevation?.upperBound);
        const validAspects = (prob.aspects || []).filter((a): a is Aspect =>
          (ASPECTS as readonly string[]).includes(a)
        );
        const aspectList = validAspects.length > 0 ? validAspects : [...ASPECTS];

        const activeBands: ElevationBand[] = [];
        if (lb === undefined || lb <= treelineM.lowerMaxM) activeBands.push('lower');
        if (
          (lb === undefined || lb <= treelineM.upperMinM) &&
          (ub === undefined || ub >= treelineM.lowerMaxM)
        ) {
          activeBands.push('middle');
        }
        if (ub === undefined || ub >= treelineM.upperMinM) activeBands.push('upper');
        if (activeBands.length === 0) activeBands.push('upper');

        for (const b of activeBands) {
          for (const a of aspectList) rose[b][a] = true;
        }

        const probDanger = parseDangerText(prob.dangerRatingValue) || overall;
        return {
          id: `slf-${regionId}-p-${pIdx}`,
          name: formatProblemType(prob.problemType),
          problemType: prob.problemType || 'other',
          rank: pIdx + 1,
          likelihood: probDanger >= 3 ? 'likely' : 'possible',
          likelihoodWeight: probDanger >= 4 ? 0.9 : probDanger >= 3 ? 0.78 : 0.62,
          sizeMin: Math.max(1, probDanger - 1),
          sizeMax: Math.min(4, Math.max(2, probDanger)),
          rose,
          elevationBoundsM: { lowerBoundM: lb, upperBoundM: ub },
          discussion: stripHtml(prob.comment),
        };
      }
    );

    forecasts.push({
      id: `slf:${regionId}:${idx}`,
      source: 'slf-switzerland',
      sourceLabel: 'SLF Switzerland (EAWS)',
      centerId: 'SLF',
      zoneId: regionId,
      centerName: 'WSL Institute for Snow & Avalanche Research (SLF)',
      zoneName: regionName,
      regionLabel: 'Switzerland (EAWS)',
      url: 'https://www.slf.ch/en/avalanche-bulletin-and-snow-situation.html',
      publishedAt: p.publicationTime || p.validTime?.startTime || null,
      expiresAt: p.validTime?.endTime || null,
      offSeason: false,
      overallDanger: overall,
      elevationDanger,
      treelineM,
      bottomLine:
        stripHtml(p.avalancheActivity?.highlights) ||
        stripHtml(p.avalancheActivity?.comment) ||
        problems[0]?.discussion ||
        '',
      travelAdvice: problems[0]?.discussion || '',
      hazardDiscussion: stripHtml(p.snowpackStructure?.comment),
      weatherDiscussion: stripHtml(p.weatherForecast?.comment),
      problems,
      detailedLoaded: true,
      centroid,
      bbox,
      geometry: geom,
    });
  }
  return forecasts;
}
