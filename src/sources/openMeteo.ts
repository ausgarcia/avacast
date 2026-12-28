import type { SlopeWeather } from '../types';
import { angularDiffDeg, degreesToAspect } from './geoUtils';

const OPEN_METEO_URL = 'https://api.open-meteo.com/v1/forecast';

interface OpenMeteoHourly {
  time?: string[];
  temperature_2m?: Array<number | null>;
  snowfall?: Array<number | null>;
  snow_depth?: Array<number | null>;
  wind_speed_10m?: Array<number | null>;
  wind_direction_10m?: Array<number | null>;
  freezing_level_height?: Array<number | null>;
}

const weatherCache = new Map<string, { data: SlopeWeather; ts: number }>();
const CACHE_TTL_MS = 10 * 60 * 1000;

export async function fetchSlopeWeather(
  lat: number,
  lng: number,
  slopeAspectDeg: number
): Promise<SlopeWeather | null> {
  const key = `${lat.toFixed(2)},${lng.toFixed(2)}`;
  const cached = weatherCache.get(key);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    const leewardDeg = (cached.data.windDirectionDeg + 180) % 360;
    const isWindLoaded =
      cached.data.windSpeedKmh >= 18 &&
      angularDiffDeg(slopeAspectDeg, leewardDeg) <= 55;
    return { ...cached.data, isWindLoaded };
  }

  const url =
    `${OPEN_METEO_URL}?latitude=${lat.toFixed(4)}&longitude=${lng.toFixed(4)}` +
    `&hourly=temperature_2m,snowfall,snow_depth,wind_speed_10m,wind_direction_10m,freezing_level_height` +
    `&past_days=3&forecast_days=1&timezone=GMT`;

  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const json = (await res.json()) as { hourly?: OpenMeteoHourly };
    const h = json.hourly;
    if (!h?.time?.length) return null;

    const nowMs = Date.now();
    let nowIdx = h.time.length - 1;
    for (let i = 0; i < h.time.length; i++) {
      const t = Date.parse(h.time[i] + 'Z');
      if (t <= nowMs) nowIdx = i;
    }

    const sumSlice = (arr: Array<number | null> | undefined, hoursBack: number) => {
      if (!arr) return 0;
      const start = Math.max(0, nowIdx - hoursBack + 1);
      let s = 0;
      for (let i = start; i <= nowIdx; i++) {
        const v = arr[i];
        if (typeof v === 'number' && Number.isFinite(v)) s += v;
      }
      return s;
    };

    const snowfall24hCm = Math.round(sumSlice(h.snowfall, 24) * 10) / 10;
    const snowfall72hCm = Math.round(sumSlice(h.snowfall, 72) * 10) / 10;
    const snowDepthM = h.snow_depth?.[nowIdx] ?? 0;
    const snowDepthCm = Math.round((snowDepthM || 0) * 100);
    const windSpeedKmh = Math.round(h.wind_speed_10m?.[nowIdx] ?? 0);
    const windDirectionDeg = Math.round(h.wind_direction_10m?.[nowIdx] ?? 0);
    const freezingLevelM = Math.round(h.freezing_level_height?.[nowIdx] ?? 0);
    const tempC = Math.round((h.temperature_2m?.[nowIdx] ?? 0) * 10) / 10;

    const windFromCardinal = degreesToAspect(windDirectionDeg);
    const leewardDeg = (windDirectionDeg + 180) % 360;
    const leewardAspect = degreesToAspect(leewardDeg);
    const isWindLoaded =
      windSpeedKmh >= 18 && angularDiffDeg(slopeAspectDeg, leewardDeg) <= 55;

    const data: SlopeWeather = {
      snowfall24hCm,
      snowfall72hCm,
      snowDepthCm,
      windSpeedKmh,
      windDirectionDeg,
      windFromCardinal,
      leewardAspect,
      isWindLoaded,
      freezingLevelM,
      tempC,
      fetchedAt: new Date().toISOString(),
    };
    weatherCache.set(key, { data, ts: Date.now() });
    return data;
  } catch {
    return null;
  }
}
