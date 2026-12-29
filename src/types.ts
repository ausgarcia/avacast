import type { MultiPolygon, Polygon } from 'geojson';

export type Aspect = 'N' | 'NE' | 'E' | 'SE' | 'S' | 'SW' | 'W' | 'NW';

export const ASPECTS: readonly Aspect[] = [
  'N',
  'NE',
  'E',
  'SE',
  'S',
  'SW',
  'W',
  'NW',
] as const;

export const ASPECT_CENTER_DEG: Record<Aspect, number> = {
  N: 0,
  NE: 45,
  E: 90,
  SE: 135,
  S: 180,
  SW: 225,
  W: 270,
  NW: 315,
};

export type ElevationBand = 'lower' | 'middle' | 'upper';

export const ELEVATION_BANDS: readonly ElevationBand[] = [
  'upper',
  'middle',
  'lower',
] as const;

export const ELEVATION_BAND_LABELS: Record<ElevationBand, string> = {
  upper: 'Alpine',
  middle: 'Treeline',
  lower: 'Below Treeline',
};

export type DangerLevel = 0 | 1 | 2 | 3 | 4 | 5;

export const DANGER_LABELS: Record<DangerLevel, string> = {
  0: 'No Rating',
  1: 'Low',
  2: 'Moderate',
  3: 'Considerable',
  4: 'High',
  5: 'Extreme',
};

export const DANGER_COLORS: Record<DangerLevel, string> = {
  0: '#64748b',
  1: '#22c55e',
  2: '#eab308',
  3: '#f97316',
  4: '#ef4444',
  5: '#c026d3',
};

export type AspectRose = Record<ElevationBand, Record<Aspect, boolean>>;

export function createEmptyRose(): AspectRose {
  const row = (): Record<Aspect, boolean> => ({
    N: false,
    NE: false,
    E: false,
    SE: false,
    S: false,
    SW: false,
    W: false,
    NW: false,
  });
  return { upper: row(), middle: row(), lower: row() };
}

export type SourceId =
  | 'avalanche-org'
  | 'avalanche-canada'
  | 'slf-switzerland'
  | 'eaws-euregio'
  | 'varsom-norway';

export interface AvalancheProblem {
  id: string;
  name: string;
  problemType: string;
  rank: number;
  likelihood: string;
  likelihoodWeight: number; // 0.35..1.0
  sizeMin: number; // D1..D5
  sizeMax: number;
  rose: AspectRose;
  elevationBoundsM?: {
    lowerBoundM?: number;
    upperBoundM?: number;
  };
  discussion: string;
}

export interface NormalizedForecast {
  id: string;
  source: SourceId;
  sourceLabel: string;
  centerId: string;
  zoneId: string;
  centerName: string;
  zoneName: string;
  regionLabel: string;
  url: string;
  publishedAt: string | null;
  expiresAt: string | null;
  offSeason: boolean;
  overallDanger: DangerLevel;
  elevationDanger: Record<ElevationBand, DangerLevel>;
  treelineM: {
    lowerMaxM: number;
    upperMinM: number;
  };
  bottomLine: string;
  travelAdvice: string;
  hazardDiscussion: string;
  weatherDiscussion: string;
  announcement?: string;
  warning?: AvalancheWarning | null;
  forecasterWeather?: {
    discussion: string;
    publishedAt: string | null;
  } | null;
  problems: AvalancheProblem[];
  detailedLoaded: boolean;
  centroid: [number, number]; // [lng, lat]
  bbox: [number, number, number, number]; // [minLng, minLat, maxLng, maxLat]
  geometry: Polygon | MultiPolygon;
}

export interface FieldObservation {
  id: string;
  source: SourceId;
  centerName: string;
  author: string;
  date: string;
  dangerRating: DangerLevel;
  summary: string;
  url: string;
}

export interface SlopeWeather {
  snowfall24hCm: number;
  snowfall72hCm: number;
  snowDepthCm: number;
  windSpeedKmh: number;
  windDirectionDeg: number;
  windFromCardinal: Aspect;
  leewardAspect: Aspect;
  isWindLoaded: boolean;
  freezingLevelM: number;
  tempC: number;
  fetchedAt: string;
}

export interface SlopeFactorContribution {
  label: string;
  detail: string;
  delta: number; // contribution / modifier
  severity: 'info' | 'low' | 'moderate' | 'considerable' | 'high' | 'extreme';
}

export interface ProblemMatchResult {
  problem: AvalancheProblem;
  matched: boolean;
  aspectMatchWeight: number; // 0..1 smooth angular match
  elevationMatchWeight: number; // 0..1 smooth elevation match
  combinedWeight: number; // 0..1
  reason: string;
}

export interface AvalancheWarning {
  centerId: string;
  centerName: string;
  zoneId: string;
  reason: string;
  bottomLine: string;
  hazardDiscussion: string;
  affectedArea: string;
  publishedAt: string | null;
  expiresAt: string | null;
}

export interface SnowobsStation {
  id: string;
  stid: string;
  name: string;
  centerId: string;
  source: string;
  lat: number;
  lng: number;
  elevationM: number;
  distanceKm?: number;
  airTempC: number | null;
  snowDepthCm: number | null;
  snowDepth24hCm: number | null;
  windSpeedKmh: number | null;
  windGustKmh: number | null;
  windDirectionDeg: number | null;
  windDirectionCardinal: Aspect | null;
  relativeHumidity: number | null;
  dateTime: string | null;
}

export interface SnotelReading {
  stationTriplet: string;
  name: string;
  state: string;
  elevationM: number;
  distanceKm: number;
  snowDepthCm: number | null;
  sweMm: number | null;
  tempC: number | null;
  date: string;
}

export type RunoutZoneClass = 'none' | 'runout' | 'track' | 'release';

export interface RunoutExposure {
  zone: RunoutZoneClass;
  exposureScore: number; // 0..1
  overheadDropM: number;
  overheadDistM: number;
  alphaAngleDeg: number;
  overheadDangerScore: number;
  summary: string;
}

export interface ReportedAvalanche {
  id: string;
  source: 'avalanche-canada-min' | 'varsom-regobs' | 'caic-co';
  sourceLabel: string;
  title: string;
  region: string;
  author: string;
  date: string;
  lat: number;
  lng: number;
  avalancheCount: number;
  sizeLabel?: string;
  triggerLabel?: string;
  summary: string;
  imageCount: number;
  imageUrls: string[];
  url: string;
  distanceKm?: number;
}

export interface CenterMediaProfile {
  centerName: string;
  instagramHandle?: string;
  instagramUrl?: string;
  youtubeChannelId?: string;
  youtubeUrl?: string;
  youtubeLabel?: string;
  observationsUrl?: string;
  observationsLabel?: string;
}

export interface SlopeInspection {
  lat: number;
  lng: number;
  elevationM: number;
  slopeDeg: number;
  aspectDeg: number;
  aspectCardinal: Aspect;
  elevationBand: ElevationBand;
  dangerScore: number; // 0.0 .. 5.0 continuous
  dangerLevel: DangerLevel;
  steepnessMultiplier: number; // 0..1.15
  baseElevationDanger: DangerLevel;
  forecast: NormalizedForecast | null;
  problemMatches: ProblemMatchResult[];
  factors: SlopeFactorContribution[];
  weather: SlopeWeather | null;
  snotel: SnotelReading | null;
  snowobs: SnowobsStation | null;
  runout: RunoutExposure | null;
  observations: FieldObservation[];
  nearbyAvalanches?: ReportedAvalanche[];
}

export type OverlayMode = 'danger' | 'paths' | 'slope' | 'aspect' | 'zones';

export interface RoutePoint {
  lng: number;
  lat: number;
  elevationM: number;
  slopeDeg: number;
  aspectCardinal: Aspect;
  dangerScore: number;
  runoutZone?: RunoutZoneClass;
  cumulativeDistanceM: number;
}

export interface PlannedRoute {
  points: RoutePoint[];
  totalDistanceM: number;
  elevationGainM: number;
  elevationLossM: number;
  maxSlopeDeg: number;
  avgDangerScore: number;
  peakDangerScore: number;
  highDangerDistanceM: number;
  runoutExposureDistanceM?: number;
  computationMs: number;
}

export interface SourceStatus {
  id: SourceId;
  label: string;
  region: string;
  status: 'loading' | 'ready' | 'error';
  count: number;
  error?: string;
}
