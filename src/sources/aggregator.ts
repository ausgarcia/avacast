import type {
  FieldObservation,
  NormalizedForecast,
  SourceId,
  SourceStatus,
} from '../types';
import {
  fetchAvalancheCanadaDetail,
  fetchAvalancheCanadaZones,
} from './avalancheCanada';
import {
  fetchAvalancheOrgDetail,
  fetchAvalancheOrgObservations,
  fetchAvalancheOrgZones,
} from './avalancheOrg';
import { fetchEawsEuregioZones } from './eawsEuregio';
import { bboxesIntersect, pointInGeometry } from './geoUtils';
import { fetchSlfSwitzerlandZones } from './slfSwitzerland';
import { fetchVarsomNorwayZones } from './varsomNorway';

export type AggregatorListener = () => void;

export class AvalancheAggregator {
  private forecasts = new Map<string, NormalizedForecast>();
  private detailPromises = new Map<string, Promise<NormalizedForecast>>();
  private observationCache = new Map<string, FieldObservation[]>();
  private listeners = new Set<AggregatorListener>();
  private enabledSources = new Set<SourceId>([
    'avalanche-org',
    'avalanche-canada',
    'slf-switzerland',
    'eaws-euregio',
    'varsom-norway',
  ]);

  public statuses: Record<SourceId, SourceStatus> = {
    'avalanche-org': {
      id: 'avalanche-org',
      label: 'Avalanche.org (NAC)',
      region: 'USA',
      status: 'loading',
      count: 0,
    },
    'avalanche-canada': {
      id: 'avalanche-canada',
      label: 'Avalanche Canada',
      region: 'Canada',
      status: 'loading',
      count: 0,
    },
    'slf-switzerland': {
      id: 'slf-switzerland',
      label: 'SLF Switzerland (EAWS)',
      region: 'Switzerland',
      status: 'loading',
      count: 0,
    },
    'eaws-euregio': {
      id: 'eaws-euregio',
      label: 'EAWS Austria & Italy',
      region: 'Tyrol · Carinthia · Dolomites',
      status: 'loading',
      count: 0,
    },
    'varsom-norway': {
      id: 'varsom-norway',
      label: 'Norway Varsom (NVE)',
      region: 'Norway',
      status: 'loading',
      count: 0,
    },
  };

  public subscribe(fn: AggregatorListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit() {
    for (const fn of this.listeners) fn();
  }

  public getAllForecasts(): NormalizedForecast[] {
    return Array.from(this.forecasts.values());
  }

  public getVisibleForecasts(): NormalizedForecast[] {
    const out: NormalizedForecast[] = [];
    for (const fc of this.forecasts.values()) {
      if (this.enabledSources.has(fc.source)) out.push(fc);
    }
    return out;
  }

  public isSourceEnabled(id: SourceId): boolean {
    return this.enabledSources.has(id);
  }

  public setSourceEnabled(id: SourceId, enabled: boolean): void {
    if (enabled) this.enabledSources.add(id);
    else this.enabledSources.delete(id);
    this.emit();
  }

  public soloSource(id: SourceId): void {
    this.enabledSources.clear();
    this.enabledSources.add(id);
    this.emit();
  }

  public enableAllSources(): void {
    for (const id of Object.keys(this.statuses) as SourceId[]) {
      this.enabledSources.add(id);
    }
    this.emit();
  }

  public getForecast(id: string): NormalizedForecast | undefined {
    return this.forecasts.get(id);
  }

  public async loadAllSources(): Promise<void> {
    const runners: Array<{
      id: SourceId;
      run: () => Promise<NormalizedForecast[]>;
    }> = [
      { id: 'avalanche-org', run: fetchAvalancheOrgZones },
      { id: 'avalanche-canada', run: fetchAvalancheCanadaZones },
      { id: 'slf-switzerland', run: fetchSlfSwitzerlandZones },
      { id: 'eaws-euregio', run: fetchEawsEuregioZones },
      { id: 'varsom-norway', run: fetchVarsomNorwayZones },
    ];

    await Promise.allSettled(
      runners.map(async ({ id, run }) => {
        try {
          const items = await run();
          for (const item of items) {
            this.forecasts.set(item.id, item);
          }
          this.statuses[id] = {
            ...this.statuses[id],
            status: 'ready',
            count: items.length,
          };
        } catch (err) {
          this.statuses[id] = {
            ...this.statuses[id],
            status: 'error',
            error: err instanceof Error ? err.message : String(err),
          };
        }
        this.emit();
      })
    );
  }

  public findForecastAtPoint(lng: number, lat: number): NormalizedForecast | null {
    let fallback: NormalizedForecast | null = null;
    for (const fc of this.forecasts.values()) {
      if (!this.enabledSources.has(fc.source)) continue;
      if (pointInGeometry(lng, lat, fc.geometry, fc.bbox)) {
        if (!fc.offSeason && fc.overallDanger > 0) return fc;
        if (!fallback) fallback = fc;
      }
    }
    return fallback;
  }

  public findForecastsInBbox(
    bbox: [number, number, number, number]
  ): NormalizedForecast[] {
    const out: NormalizedForecast[] = [];
    for (const fc of this.forecasts.values()) {
      if (!this.enabledSources.has(fc.source)) continue;
      if (bboxesIntersect(fc.bbox, bbox)) out.push(fc);
    }
    return out;
  }

  public async ensureDetail(forecast: NormalizedForecast): Promise<NormalizedForecast> {
    const current = this.forecasts.get(forecast.id) || forecast;
    if (current.detailedLoaded) return current;

    const existing = this.detailPromises.get(current.id);
    if (existing) return existing;

    const p = (async () => {
      try {
        let updated = current;
        if (current.source === 'avalanche-org') {
          updated = await fetchAvalancheOrgDetail(current);
        } else if (current.source === 'avalanche-canada') {
          updated = await fetchAvalancheCanadaDetail(current);
        }
        this.forecasts.set(updated.id, updated);
        this.emit();
        return updated;
      } finally {
        this.detailPromises.delete(current.id);
      }
    })();

    this.detailPromises.set(current.id, p);
    return p;
  }

  public getForecastsInBounds(
    bounds: [number, number, number, number]
  ): NormalizedForecast[] {
    const out: NormalizedForecast[] = [];
    for (const fc of this.forecasts.values()) {
      if (bboxesIntersect(fc.bbox, bounds)) out.push(fc);
    }
    return out;
  }

  public hydrateOfflineForecasts(cached: NormalizedForecast[]): number {
    let added = 0;
    for (const fc of cached) {
      if (!fc || !fc.id) continue;
      const existing = this.forecasts.get(fc.id);
      if (!existing || (!existing.detailedLoaded && fc.detailedLoaded)) {
        this.forecasts.set(fc.id, fc);
        added++;
      }
    }
    if (added > 0) this.emit();
    return added;
  }

  public async getObservations(
    forecast: NormalizedForecast
  ): Promise<FieldObservation[]> {
    if (forecast.source !== 'avalanche-org') return [];
    const cached = this.observationCache.get(forecast.centerId);
    if (cached) return cached;
    try {
      const obs = await fetchAvalancheOrgObservations(forecast.centerId);
      this.observationCache.set(forecast.centerId, obs);
      return obs;
    } catch {
      return [];
    }
  }
}
