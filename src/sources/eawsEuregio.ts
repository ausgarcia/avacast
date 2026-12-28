import type { MultiPolygon, Polygon } from 'geojson';
import eawsRegionsRaw from '../data/eawsRegions.json';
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
  parseDangerText,
  stripHtml,
} from './geoUtils';

const EAWS_FEEDS = [
  {
    url: 'https://static.avalanche.report/bulletins/latest/EUREGIO_en_CAAMLv6.json',
    centerName: 'Avalanche.report Euregio (Tyrol · South Tyrol · Trentino)',
    link: 'https://avalanche.report/bulletin/latest',
  },
  {
    url: 'https://static.avalanche.report/bulletins/latest/AT-02_en_CAAMLv6.json',
    centerName: 'Lawinenwarndienst Kärnten (Carinthia)',
    link: 'https://lawinenwarndienst.ktn.gv.at/',
  },
];

const REGION_GEOMS = eawsRegionsRaw as unknown as Record<
  string,
  Polygon | MultiPolygon
>;

interface CaamlBulletin {
  bulletinID?: string;
  publicationTime?: string;
  validTime?: { startTime?: string; endTime?: string };
  regions?: Array<{ regionID?: string; name?: string }>;
  dangerRatings?: Array<{
    mainValue?: string;
    elevation?: { lowerBound?: string; upperBound?: string };
  }>;
  avalancheProblems?: Array<{
    problemType?: string;
    comment?: string;
    aspects?: string[];
    elevation?: { lowerBound?: string; upperBound?: string };
  }>;
  avalancheActivity?: { highlights?: string; comment?: string };
  snowpackStructure?: { comment?: string };
  weatherForecast?: { comment?: string };
}

function parseBoundM(val?: string): number | undefined {
  if (!val) return undefined;
  if (val.toLowerCase() === 'treeline') return 1900;
  const n = Number(val);
  return Number.isFinite(n) ? n : undefined;
}

function formatProblemType(slug?: string): string {
  if (!slug) return 'Avalanche Problem';
  return slug
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function regionCountryLabel(regionId: string): string {
  if (regionId.startsWith('AT-07')) return 'Tyrol, Austria (EAWS)';
  if (regionId.startsWith('AT-02')) return 'Carinthia, Austria (EAWS)';
  if (regionId.startsWith('IT-32-BZ')) return 'South Tyrol, Italy (EAWS)';
  if (regionId.startsWith('IT-32-TN')) return 'Trentino / Dolomites, Italy (EAWS)';
  return 'Alps (EAWS)';
}

export function parseCaamlBulletins(
  bulletins: CaamlBulletin[],
  centerName: string,
  link: string
): NormalizedForecast[] {
  const out: NormalizedForecast[] = [];
  const treelineM = { lowerMaxM: 1650, upperMinM: 2200 };

  for (const b of bulletins) {
    const elevationDanger: Record<ElevationBand, DangerLevel> = {
      lower: 1,
      middle: 1,
      upper: 1,
    };
    let overall: DangerLevel = 0;

    for (const dr of b.dangerRatings || []) {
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

    const problems: AvalancheProblem[] = (b.avalancheProblems || []).map(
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

        for (const band of activeBands) {
          for (const asp of aspectList) rose[band][asp] = true;
        }

        return {
          id: `eaws-${b.bulletinID || 'b'}-p-${pIdx}`,
          name: formatProblemType(prob.problemType),
          problemType: prob.problemType || 'other',
          rank: pIdx + 1,
          likelihood: overall >= 3 ? 'likely' : 'possible',
          likelihoodWeight: overall >= 4 ? 0.9 : overall >= 3 ? 0.78 : 0.64,
          sizeMin: Math.max(1, overall - 1),
          sizeMax: Math.min(4, Math.max(2, overall)),
          rose,
          elevationBoundsM: { lowerBoundM: lb, upperBoundM: ub },
          discussion: stripHtml(prob.comment) || stripHtml(b.avalancheActivity?.comment),
        };
      }
    );

    const highlights = stripHtml(b.avalancheActivity?.highlights);
    const activityComment = stripHtml(b.avalancheActivity?.comment);
    const snowpack = stripHtml(b.snowpackStructure?.comment);
    const weather = stripHtml(b.weatherForecast?.comment);

    for (const reg of b.regions || []) {
      const rid = reg.regionID;
      if (!rid) continue;
      const geom = REGION_GEOMS[rid];
      if (!geom) continue;
      const { bbox, centroid } = computeGeometryBounds(geom);

      out.push({
        id: `eaws:${rid}`,
        source: 'eaws-euregio',
        sourceLabel: 'EAWS Austria & Italy',
        centerId: 'EAWS',
        zoneId: rid,
        centerName,
        zoneName: reg.name || rid,
        regionLabel: regionCountryLabel(rid),
        url: link,
        publishedAt: b.publicationTime || b.validTime?.startTime || null,
        expiresAt: b.validTime?.endTime || null,
        offSeason: false,
        overallDanger: overall,
        elevationDanger,
        treelineM,
        bottomLine: highlights || activityComment,
        travelAdvice: activityComment,
        hazardDiscussion: snowpack,
        weatherDiscussion: weather,
        problems,
        detailedLoaded: true,
        centroid,
        bbox,
        geometry: geom,
      });
    }
  }
  return out;
}

export async function fetchEawsEuregioZones(): Promise<NormalizedForecast[]> {
  const results = await Promise.allSettled(
    EAWS_FEEDS.map(async (feed) => {
      const res = await fetch(feed.url);
      if (!res.ok) throw new Error(`EAWS HTTP ${res.status}`);
      const json = (await res.json()) as { bulletins?: CaamlBulletin[] };
      return parseCaamlBulletins(json.bulletins || [], feed.centerName, feed.link);
    })
  );

  const byId = new Map<string, NormalizedForecast>();
  for (const r of results) {
    if (r.status === 'fulfilled') {
      for (const item of r.value) byId.set(item.id, item);
    }
  }
  return Array.from(byId.values());
}
