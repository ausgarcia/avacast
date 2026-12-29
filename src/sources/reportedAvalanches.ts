import type { ReportedAvalanche } from '../types';

const MIN_SUBMISSIONS_URL = 'https://api.avalanche.ca/min/en/submissions';
const REGOBS_SEARCH_URL = 'https://api.regobs.no/v5/Search';
const CAIC_AVY_OBS_URL =
  'https://api.avalanche.state.co.us/api/v2/avalanche_observations';
const CAIC_REPORT_URL =
  'https://api.avalanche.state.co.us/api/v2/observation_reports';

interface CaicAvyObsItem {
  id: string;
  observed_at?: string;
  created_at?: string;
  latitude?: number | string | null;
  longitude?: number | string | null;
  location?: string | null;
  area?: string | null;
  landmark?: string | null;
  comments?: string | null;
  full_name?: string | null;
  type_code?: string | null;
  aspect?: string | null;
  elevation?: string | null;
  relative_size?: string | null;
  destructive_size?: string | null;
  primary_trigger?: string | null;
  number?: number | null;
  backcountry_zone?: { title?: string } | null;
  observation_report?: { id?: string } | string | null;
}

interface CaicReportDetail {
  description?: string | null;
  report_title?: string | null;
  assets?: Array<{
    type?: string;
    reduced_url?: string;
    thumb_url?: string;
    full_url?: string;
  }>;
}

const CAIC_TYPE_LABELS: Record<string, string> = {
  SS: 'Soft Slab',
  HS: 'Hard Slab',
  L: 'Loose Dry',
  WL: 'Wet Loose',
  WS: 'Wet Slab',
  C: 'Cornice',
  G: 'Glide',
  I: 'Ice Fall',
  U: 'Unknown Type',
};

const CAIC_TRIGGER_LABELS: Record<string, string> = {
  N: 'Natural',
  AS: 'Skier',
  AR: 'Snowboarder',
  AM: 'Snowmobiler',
  AF: 'Foot',
  AA: 'Artificial',
  AC: 'Cornice',
  AU: 'Human (Unknown)',
  U: 'Unknown',
};

interface MinListItem {
  id: string;
  title?: string;
  datetime?: string;
  username?: string;
  region?: string;
  location?: { latitude?: number; longitude?: number };
  observations?: {
    avalanche?: number;
    incident?: number;
    quick?: number;
    snowpack?: number;
    weather?: number;
  };
  imageCount?: number;
}

interface MinDetailResponse {
  images?: Array<{ url?: string }>;
  observations?: Array<{
    type?: string;
    data?: Record<string, unknown>;
  }>;
}

interface RegobsAttachment {
  Url?: string;
  UrlFormats?: {
    Medium?: string;
    Large?: string;
    Original?: string;
  };
}

interface RegobsItem {
  RegId: number;
  DtObsTime?: string;
  DtRegTime?: string;
  Observer?: { NickName?: string };
  ObsLocation?: {
    Latitude?: number;
    Longitude?: number;
    Title?: string;
    LocationName?: string;
    ForecastRegionName?: string;
  };
  Attachments?: RegobsAttachment[];
  AvalancheObs?: {
    DestructiveSizeName?: string;
    AvalancheTriggerName?: string;
    AvalancheName?: string;
    Comment?: string;
  };
  AvalancheActivityObs2?: Array<{
    EstimatedNumName?: string;
    DestructiveSizeName?: string;
    AvalancheTriggerSimpleName?: string;
    Comment?: string;
  }>;
}

let cachedReports: ReportedAvalanche[] | null = null;
const detailCache = new Map<string, { imageUrls: string[]; summary?: string }>();
const caicReportIdMap = new Map<string, string>();

function isoDateDaysAgo(daysAgo: number): string {
  const d = new Date(Date.now() - daysAgo * 86_400_000);
  return d.toISOString().slice(0, 10);
}

function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLng = (lng2 - lng1) * toRad;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function cleanLabel(v?: string | null): string | undefined {
  if (!v) return undefined;
  const t = v.trim();
  if (!t || /^not given$/i.test(t) || /^ikke gitt$/i.test(t)) return undefined;
  return t;
}

async function fetchMinAvalanches(days: number): Promise<ReportedAvalanche[]> {
  const from = isoDateDaysAgo(days);
  const to = isoDateDaysAgo(-1);
  const url = `${MIN_SUBMISSIONS_URL}?fromdate=${from}&todate=${to}&pagesize=100`;
  const res = await fetch(url);
  if (!res.ok) return [];
  const json = (await res.json()) as {
    items?: { data?: MinListItem[] } | MinListItem[];
  };
  const list: MinListItem[] = Array.isArray(json.items)
    ? json.items
    : Array.isArray(json.items?.data)
      ? json.items.data
      : [];

  const out: ReportedAvalanche[] = [];
  for (const item of list) {
    const lat = item.location?.latitude;
    const lng = item.location?.longitude;
    if (typeof lat !== 'number' || typeof lng !== 'number') continue;
    const avyCount = item.observations?.avalanche ?? 0;
    const incCount = item.observations?.incident ?? 0;
    const title = item.title?.trim() || 'Community Avalanche Report';
    if (avyCount <= 0 && incCount <= 0 && !/avalanche|slide|slab/i.test(title)) {
      continue;
    }
    const parts: string[] = [];
    if (avyCount > 0) parts.push(`${avyCount} avalanche report${avyCount > 1 ? 's' : ''}`);
    if (incCount > 0) parts.push(`${incCount} incident${incCount > 1 ? 's' : ''}`);
    if (item.imageCount && item.imageCount > 0) {
      parts.push(`${item.imageCount} photo${item.imageCount > 1 ? 's' : ''}`);
    }
    out.push({
      id: `min:${item.id}`,
      source: 'avalanche-canada-min',
      sourceLabel: 'Avalanche Canada MIN',
      title,
      region: item.region || 'Canada',
      author: item.username || 'Community Observer',
      date: item.datetime || '',
      lat,
      lng,
      avalancheCount: Math.max(1, avyCount),
      summary: parts.length > 0 ? parts.join(' · ') : 'Community avalanche report',
      imageCount: item.imageCount ?? 0,
      imageUrls: [],
      url: `https://avalanche.ca/mountain-information-network/submissions/${encodeURIComponent(
        item.id
      )}`,
    });
  }
  return out;
}

export async function fetchMinSubmissionDetail(
  report: ReportedAvalanche
): Promise<{ imageUrls: string[]; summary?: string }> {
  if (report.source === 'caic-co') {
    const repId = caicReportIdMap.get(report.id);
    if (!repId) return { imageUrls: report.imageUrls };
    const cached = detailCache.get(report.id);
    if (cached) return cached;
    try {
      const res = await fetch(`${CAIC_REPORT_URL}/${encodeURIComponent(repId)}`);
      if (!res.ok) return { imageUrls: [] };
      const detail = (await res.json()) as CaicReportDetail;
      const imageUrls = (detail.assets ?? [])
        .map((a) => a.reduced_url || a.thumb_url || a.full_url)
        .filter((u): u is string => typeof u === 'string' && u.startsWith('http'))
        .slice(0, 4);
      const desc = cleanLabel(detail.description);
      const summary = desc ? desc.slice(0, 220) : undefined;
      const result = { imageUrls, summary };
      detailCache.set(report.id, result);
      report.imageUrls = imageUrls;
      report.imageCount = imageUrls.length;
      if (summary && (!report.summary || report.summary.length < 40)) {
        report.summary = summary;
      }
      return result;
    } catch {
      return { imageUrls: [] };
    }
  }
  if (report.source !== 'avalanche-canada-min') {
    return { imageUrls: report.imageUrls };
  }
  const rawId = report.id.replace(/^min:/, '');
  const cached = detailCache.get(report.id);
  if (cached) return cached;

  try {
    const res = await fetch(`${MIN_SUBMISSIONS_URL}/${encodeURIComponent(rawId)}`);
    if (!res.ok) return { imageUrls: [] };
    const detail = (await res.json()) as MinDetailResponse;
    const imageUrls = (detail.images ?? [])
      .map((img) => img.url)
      .filter((u): u is string => typeof u === 'string' && u.startsWith('http'))
      .slice(0, 4);

    let summary: string | undefined;
    if (Array.isArray(detail.observations)) {
      const avyObs = detail.observations.find((o) =>
        String(o.type ?? '').toLowerCase().includes('avalanche')
      );
      const comment = avyObs?.data?.comment ?? avyObs?.data?.avalancheObservationComment;
      if (typeof comment === 'string' && comment.trim()) {
        summary = comment.trim().slice(0, 220);
      }
    }

    const result = { imageUrls, summary };
    detailCache.set(report.id, result);
    report.imageUrls = imageUrls;
    if (summary) report.summary = summary;
    return result;
  } catch {
    return { imageUrls: [] };
  }
}

async function fetchRegobsAvalanches(days: number): Promise<ReportedAvalanche[]> {
  const fromIso = new Date(Date.now() - days * 86_400_000).toISOString();
  const res = await fetch(REGOBS_SEARCH_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      NumberOfRecords: 60,
      LangKey: 2,
      FromDtObsTime: fromIso,
      SelectedGeoHazards: [10],
      SelectedRegistrationTypes: [{ Id: 26 }, { Id: 33 }],
    }),
  });
  if (!res.ok) return [];
  const arr = (await res.json()) as RegobsItem[];
  if (!Array.isArray(arr)) return [];

  const out: ReportedAvalanche[] = [];
  for (const item of arr) {
    const lat = item.ObsLocation?.Latitude;
    const lng = item.ObsLocation?.Longitude;
    if (typeof lat !== 'number' || typeof lng !== 'number') continue;

    const avy = item.AvalancheObs;
    const act = item.AvalancheActivityObs2?.[0];
    const sizeLabel =
      cleanLabel(avy?.DestructiveSizeName) || cleanLabel(act?.DestructiveSizeName);
    const triggerLabel =
      cleanLabel(avy?.AvalancheTriggerName) ||
      cleanLabel(act?.AvalancheTriggerSimpleName);
    const avyType = cleanLabel(avy?.AvalancheName);
    const comment = cleanLabel(avy?.Comment) || cleanLabel(act?.Comment);

    const imageUrls = (item.Attachments ?? [])
      .map((a) => a.UrlFormats?.Medium || a.UrlFormats?.Large || a.Url)
      .filter((u): u is string => typeof u === 'string' && u.startsWith('http'))
      .slice(0, 4);

    const title =
      item.ObsLocation?.Title ||
      item.ObsLocation?.LocationName ||
      item.ObsLocation?.ForecastRegionName ||
      'Varsom Avalanche Report';

    const detailBits = [avyType, sizeLabel, triggerLabel, comment].filter(Boolean);
    out.push({
      id: `regobs:${item.RegId}`,
      source: 'varsom-regobs',
      sourceLabel: 'Varsom Regobs',
      title,
      region: item.ObsLocation?.ForecastRegionName || 'Norway',
      author: item.Observer?.NickName || 'Regobs Observer',
      date: item.DtObsTime || item.DtRegTime || '',
      lat,
      lng,
      avalancheCount: 1,
      sizeLabel,
      triggerLabel,
      summary:
        detailBits.length > 0
          ? detailBits.join(' · ').slice(0, 220)
          : 'Reported avalanche activity',
      imageCount: imageUrls.length,
      imageUrls,
      url: `https://www.regobs.no/registration/${item.RegId}`,
    });
  }
  return out;
}

async function fetchCaicAvalanches(days: number): Promise<ReportedAvalanche[]> {
  const res = await fetch(`${CAIC_AVY_OBS_URL}?per=100&page=1`);
  if (!res.ok) return [];
  const arr = (await res.json()) as CaicAvyObsItem[];
  if (!Array.isArray(arr)) return [];

  const nowMs = Date.now();
  const minMs = nowMs - days * 86_400_000;
  const maxMs = nowMs + 2 * 86_400_000; // ignore future-year typos (e.g. 2028)

  const out: ReportedAvalanche[] = [];
  for (const item of arr) {
    const lat = Number(item.latitude);
    const lng = Number(item.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) {
      continue;
    }
    const dateStr = item.observed_at || item.created_at || '';
    const tMs = Date.parse(dateStr);
    if (!Number.isFinite(tMs) || tMs < minMs || tMs > maxMs) continue;

    const zoneTitle = cleanLabel(item.backcountry_zone?.title) || 'Colorado';
    const loc =
      cleanLabel(item.location) ||
      cleanLabel(item.area) ||
      cleanLabel(item.landmark);
    const title = loc ? loc.slice(0, 96) : `${zoneTitle} Avalanche`;

    const dSize = cleanLabel(item.destructive_size);
    const rSize = cleanLabel(item.relative_size);
    const sizeLabel = [dSize, rSize].filter(Boolean).join(' / ') || undefined;

    const rawTrigger = cleanLabel(item.primary_trigger);
    const triggerLabel = rawTrigger
      ? CAIC_TRIGGER_LABELS[rawTrigger] || rawTrigger
      : undefined;

    const rawType = cleanLabel(item.type_code);
    const typeLabel = rawType ? CAIC_TYPE_LABELS[rawType] || rawType : undefined;
    const aspectLabel = cleanLabel(item.aspect);
    const comment = cleanLabel(item.comments);

    const repId =
      typeof item.observation_report === 'string'
        ? item.observation_report
        : item.observation_report?.id;
    const id = `caic:${item.id}`;
    if (repId) caicReportIdMap.set(id, repId);

    const detailBits = [
      typeLabel,
      aspectLabel ? `${aspectLabel} aspect` : undefined,
      sizeLabel,
      triggerLabel ? `Trigger: ${triggerLabel}` : undefined,
      comment,
    ].filter(Boolean);

    out.push({
      id,
      source: 'caic-co',
      sourceLabel: 'CAIC Colorado',
      title,
      region: zoneTitle,
      author: cleanLabel(item.full_name) || 'CAIC Observer',
      date: dateStr,
      lat,
      lng,
      avalancheCount: Math.max(1, Number(item.number) || 1),
      sizeLabel,
      triggerLabel,
      summary:
        detailBits.length > 0
          ? detailBits.join(' · ').slice(0, 220)
          : 'CAIC reported avalanche',
      imageCount: 0,
      imageUrls: [],
      url: repId
        ? `https://avalanche.state.co.us/report/${encodeURIComponent(repId)}`
        : 'https://avalanche.state.co.us/observations/avalanches',
    });
  }
  return out;
}

export async function fetchReportedAvalanches(
  days = 21
): Promise<ReportedAvalanche[]> {
  if (cachedReports) return cachedReports;
  const [caicRes, minRes, regobsRes] = await Promise.allSettled([
    fetchCaicAvalanches(days),
    fetchMinAvalanches(days),
    fetchRegobsAvalanches(days),
  ]);
  const combined: ReportedAvalanche[] = [];
  if (caicRes.status === 'fulfilled') combined.push(...caicRes.value);
  if (minRes.status === 'fulfilled') combined.push(...minRes.value);
  if (regobsRes.status === 'fulfilled') combined.push(...regobsRes.value);

  combined.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  cachedReports = combined;
  return combined;
}

export function findNearbyReportedAvalanches(
  lat: number,
  lng: number,
  reports: ReportedAvalanche[],
  maxKm = 25,
  limit = 3
): ReportedAvalanche[] {
  const scored: ReportedAvalanche[] = [];
  for (const r of reports) {
    const d = haversineKm(lat, lng, r.lat, r.lng);
    if (d <= maxKm) {
      scored.push({ ...r, distanceKm: d });
    }
  }
  scored.sort((a, b) => (a.distanceKm ?? 999) - (b.distanceKm ?? 999));
  return scored.slice(0, limit);
}

export function resetReportedAvalanchesCache(): void {
  cachedReports = null;
  detailCache.clear();
  caicReportIdMap.clear();
}
