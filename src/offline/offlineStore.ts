import { lngLatToTileFloat, terrariumTileUrl } from '../terrain/demMath';

export type BBox = [number, number, number, number]; // [west, south, east, north]

export interface OfflineAreaPack {
  id: string;
  name: string;
  bounds: BBox;
  includeSatellite: boolean;
  createdAt: number;
  lastSyncedAt: number;
  forecastCount: number;
  reportCount: number;
  stationCount: number;
  demTileCount: number;
  satTileCount: number;
  sizeBytes: number;
}

export interface OfflineAreaPayload {
  areaId: string;
  syncedAt: number;
  forecasts: unknown[];
  reportedAvalanches: unknown[];
  snotelStations: unknown[];
  snowobsStations: unknown[];
}

export interface OfflineDataCollector {
  collectForBounds(bounds: BBox): Promise<{
    forecasts: unknown[];
    reportedAvalanches: unknown[];
    snotelStations: unknown[];
    snowobsStations: unknown[];
  }>;
}

export interface AreaEstimate {
  widthKm: number;
  heightKm: number;
  demTileCount: number;
  satTileCount: number;
  demMb: number;
  satMb: number;
  totalMb: number;
  tooLarge: boolean;
}

export interface DownloadProgress {
  phase: 'dem' | 'satellite' | 'reports' | 'done';
  completed: number;
  total: number;
  sizeBytes: number;
}

const DB_NAME = 'avycast-offline-v1';
const DB_VERSION = 1;
const STORE_DEM = 'demTiles';
const STORE_SAT = 'satTiles';
const STORE_AREAS = 'areas';
const STORE_PAYLOADS = 'areaPayloads';
const AUTO_SYNC_KEY = 'avycast_offline_autosync';
const MAX_DEM_TILES_PER_PACK = 320;

const ESRI_SAT_URL = (z: number, x: number, y: number) =>
  `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`;

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_DEM)) db.createObjectStore(STORE_DEM);
        if (!db.objectStoreNames.contains(STORE_SAT)) db.createObjectStore(STORE_SAT);
        if (!db.objectStoreNames.contains(STORE_AREAS)) db.createObjectStore(STORE_AREAS, { keyPath: 'id' });
        if (!db.objectStoreNames.contains(STORE_PAYLOADS)) db.createObjectStore(STORE_PAYLOADS, { keyPath: 'areaId' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

function idbGet<T>(storeName: string, key: IDBValidKey): Promise<T | null> {
  return openDb().then((db) => {
    if (!db) return null;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).get(key);
        req.onsuccess = () => resolve((req.result as T) ?? null);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  });
}

function idbGetAll<T>(storeName: string): Promise<T[]> {
  return openDb().then((db) => {
    if (!db) return [];
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).getAll();
        req.onsuccess = () => resolve((req.result as T[]) ?? []);
        req.onerror = () => resolve([]);
      } catch {
        resolve([]);
      }
    });
  });
}

function idbPut(storeName: string, value: unknown, key?: IDBValidKey): Promise<boolean> {
  return openDb().then((db) => {
    if (!db) return false;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(storeName, 'readwrite');
        const store = tx.objectStore(storeName);
        if (key !== undefined) store.put(value, key);
        else store.put(value);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
      } catch {
        resolve(false);
      }
    });
  });
}

function idbDelete(storeName: string, key: IDBValidKey): Promise<boolean> {
  return openDb().then((db) => {
    if (!db) return false;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).delete(key);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
      } catch {
        resolve(false);
      }
    });
  });
}

export function getAutoSyncEnabled(): boolean {
  try {
    const v = window.localStorage?.getItem(AUTO_SYNC_KEY);
    return v === null ? true : v === '1';
  } catch {
    return true;
  }
}

export function setAutoSyncEnabled(enabled: boolean): void {
  try {
    window.localStorage?.setItem(AUTO_SYNC_KEY, enabled ? '1' : '0');
  } catch {
    // ignore
  }
}

export function computeTilesForBounds(
  bounds: BBox,
  zooms: number[]
): Array<{ z: number; x: number; y: number }> {
  const [west, south, east, north] = bounds;
  const out: Array<{ z: number; x: number; y: number }> = [];
  for (const z of zooms) {
    const nw = lngLatToTileFloat(west, north, z);
    const se = lngLatToTileFloat(east, south, z);
    const minX = Math.max(0, Math.floor(Math.min(nw.x, se.x)));
    const maxX = Math.min((1 << z) - 1, Math.floor(Math.max(nw.x, se.x)));
    const minY = Math.max(0, Math.floor(Math.min(nw.y, se.y)));
    const maxY = Math.min((1 << z) - 1, Math.floor(Math.max(nw.y, se.y)));
    for (let x = minX; x <= maxX; x++) {
      for (let y = minY; y <= maxY; y++) {
        out.push({ z, x, y });
      }
    }
  }
  return out;
}

export function estimateAreaPack(bounds: BBox, includeSatellite: boolean): AreaEstimate {
  const [west, south, east, north] = bounds;
  const midLat = (south + north) / 2;
  const heightKm = Math.max(0.5, Math.abs(north - south) * 111.32);
  const widthKm = Math.max(0.5, Math.abs(east - west) * 111.32 * Math.cos((midLat * Math.PI) / 180));

  // Zoom 11 + 12 cover 3D map, AR raymarch, slope inspector & routing cleanly; add z13 for compact packs
  const z11_12 = computeTilesForBounds(bounds, [11, 12]);
  const z13 = computeTilesForBounds(bounds, [13]);
  const demTiles = z11_12.length + z13.length <= MAX_DEM_TILES_PER_PACK ? [...z11_12, ...z13] : z11_12;
  const demTileCount = demTiles.length;
  const satTileCount = includeSatellite ? demTileCount : 0;

  // Avg Terrarium PNG ~45 KB; Esri World Imagery JPEG ~28 KB; Reports + bulletins ~0.8 MB
  const demMb = Math.max(0.5, (demTileCount * 45) / 1024 + 0.8);
  const satMb = includeSatellite ? (satTileCount * 28) / 1024 : 0;
  const totalMb = demMb + satMb;

  return {
    widthKm,
    heightKm,
    demTileCount,
    satTileCount,
    demMb,
    satMb,
    totalMb,
    tooLarge: demTileCount > MAX_DEM_TILES_PER_PACK,
  };
}

export async function getOfflineDemBlob(key: string): Promise<Blob | null> {
  return idbGet<Blob>(STORE_DEM, key);
}

export async function putOfflineDemBlob(key: string, blob: Blob): Promise<void> {
  await idbPut(STORE_DEM, blob, key);
}

export async function getOfflineSatBlob(key: string): Promise<Blob | null> {
  return idbGet<Blob>(STORE_SAT, key);
}

export async function putOfflineSatBlob(key: string, blob: Blob): Promise<void> {
  await idbPut(STORE_SAT, blob, key);
}

export async function getAllOfflineAreas(): Promise<OfflineAreaPack[]> {
  const areas = await idbGetAll<OfflineAreaPack>(STORE_AREAS);
  return areas.sort((a, b) => b.createdAt - a.createdAt);
}

export async function getAllOfflinePayloads(): Promise<OfflineAreaPayload[]> {
  return idbGetAll<OfflineAreaPayload>(STORE_PAYLOADS);
}

export async function deleteOfflineArea(id: string): Promise<void> {
  await idbDelete(STORE_AREAS, id);
  await idbDelete(STORE_PAYLOADS, id);
}

export async function downloadOfflineArea(
  opts: {
    name: string;
    bounds: BBox;
    includeSatellite: boolean;
    collector: OfflineDataCollector;
  },
  onProgress?: (p: DownloadProgress) => void
): Promise<OfflineAreaPack> {
  const { name, bounds, includeSatellite, collector } = opts;
  const z11_12 = computeTilesForBounds(bounds, [11, 12]);
  const z13 = computeTilesForBounds(bounds, [13]);
  const demTiles = z11_12.length + z13.length <= MAX_DEM_TILES_PER_PACK ? [...z11_12, ...z13] : z11_12.slice(0, MAX_DEM_TILES_PER_PACK);
  const satTiles = includeSatellite ? demTiles : [];

  const total = demTiles.length + satTiles.length + 1;
  let completed = 0;
  let sizeBytes = 0;

  // Fetch DEM tiles in parallel batches of 6
  const BATCH = 6;
  for (let i = 0; i < demTiles.length; i += BATCH) {
    const slice = demTiles.slice(i, i + BATCH);
    await Promise.all(
      slice.map(async ({ z, x, y }) => {
        const key = `${z}/${x}/${y}`;
        try {
          const existing = await getOfflineDemBlob(key);
          if (existing) {
            sizeBytes += existing.size;
          } else {
            const res = await fetch(terrariumTileUrl(z, x, y), { mode: 'cors' });
            if (res.ok) {
              const blob = await res.blob();
              sizeBytes += blob.size;
              await putOfflineDemBlob(key, blob);
            }
          }
        } catch {
          // ignore individual tile failures
        } finally {
          completed++;
          onProgress?.({ phase: 'dem', completed, total, sizeBytes });
        }
      })
    );
  }

  // Optional satellite tiles
  for (let i = 0; i < satTiles.length; i += BATCH) {
    const slice = satTiles.slice(i, i + BATCH);
    await Promise.all(
      slice.map(async ({ z, x, y }) => {
        const key = `${z}/${x}/${y}`;
        try {
          const existing = await getOfflineSatBlob(key);
          if (existing) {
            sizeBytes += existing.size;
          } else {
            const res = await fetch(ESRI_SAT_URL(z, x, y), { mode: 'cors' });
            if (res.ok) {
              const blob = await res.blob();
              sizeBytes += blob.size;
              await putOfflineSatBlob(key, blob);
            }
          }
        } catch {
          // ignore
        } finally {
          completed++;
          onProgress?.({ phase: 'satellite', completed, total, sizeBytes });
        }
      })
    );
  }

  // Collect latest forecasts, reported avalanches, and stations for this area
  onProgress?.({ phase: 'reports', completed, total, sizeBytes });
  const collected = await collector.collectForBounds(bounds);
  const payloadJsonSize = new Blob([JSON.stringify(collected)]).size;
  sizeBytes += payloadJsonSize;

  const now = Date.now();
  const id = `area-${now}-${Math.random().toString(36).slice(2, 6)}`;
  const pack: OfflineAreaPack = {
    id,
    name,
    bounds,
    includeSatellite,
    createdAt: now,
    lastSyncedAt: now,
    forecastCount: collected.forecasts.length,
    reportCount: collected.reportedAvalanches.length,
    stationCount: collected.snotelStations.length + collected.snowobsStations.length,
    demTileCount: demTiles.length,
    satTileCount: satTiles.length,
    sizeBytes,
  };

  const payload: OfflineAreaPayload = {
    areaId: id,
    syncedAt: now,
    ...collected,
  };

  await idbPut(STORE_AREAS, pack);
  await idbPut(STORE_PAYLOADS, payload);
  completed = total;
  onProgress?.({ phase: 'done', completed, total, sizeBytes });
  return pack;
}

export async function syncOfflineAreaReports(
  area: OfflineAreaPack,
  collector: OfflineDataCollector
): Promise<OfflineAreaPack> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return area;
  }
  const collected = await collector.collectForBounds(area.bounds);
  const now = Date.now();
  const updated: OfflineAreaPack = {
    ...area,
    lastSyncedAt: now,
    forecastCount: collected.forecasts.length,
    reportCount: collected.reportedAvalanches.length,
    stationCount: collected.snotelStations.length + collected.snowobsStations.length,
  };
  const payload: OfflineAreaPayload = {
    areaId: area.id,
    syncedAt: now,
    ...collected,
  };
  await idbPut(STORE_AREAS, updated);
  await idbPut(STORE_PAYLOADS, payload);
  return updated;
}

export async function syncAllOfflineAreas(
  collector: OfflineDataCollector
): Promise<OfflineAreaPack[]> {
  const areas = await getAllOfflineAreas();
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return areas;
  }
  const updated: OfflineAreaPack[] = [];
  for (const area of areas) {
    try {
      updated.push(await syncOfflineAreaReports(area, collector));
    } catch {
      updated.push(area);
    }
  }
  return updated;
}

export function formatTimeAgo(ts: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'just now';
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 48) return `${hr}h ago`;
  const days = Math.floor(hr / 24);
  return `${days}d ago`;
}

export function formatBytesMb(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return mb < 10 ? `${mb.toFixed(1)} MB` : `${Math.round(mb)} MB`;
}
