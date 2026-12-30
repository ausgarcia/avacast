import { describe, expect, it } from 'vitest';
import {
  computeTilesForBounds,
  estimateAreaPack,
  formatBytesMb,
  formatTimeAgo,
  getAllOfflineAreas,
  getOfflineDemBlob,
  getAutoSyncEnabled,
  setAutoSyncEnabled,
} from './offlineStore';

describe('offlineStore', () => {
  it('computes expected Terrarium DEM tiles for a backcountry bbox', () => {
    const silvertonBbox: [number, number, number, number] = [-107.8, 37.72, -107.55, 37.9];
    const tiles = computeTilesForBounds(silvertonBbox, [11, 12]);
    expect(tiles.length).toBeGreaterThan(4);
    expect(tiles.every((t) => t.z === 11 || t.z === 12)).toBe(true);
  });

  it('estimates area pack sizes and flags overly large regions', () => {
    const small = estimateAreaPack([-107.78, 37.75, -107.58, 37.88], false);
    expect(small.tooLarge).toBe(false);
    expect(small.demTileCount).toBeGreaterThan(0);
    expect(small.satTileCount).toBe(0);
    expect(small.totalMb).toBeGreaterThan(0.5);

    const withSat = estimateAreaPack([-107.78, 37.75, -107.58, 37.88], true);
    expect(withSat.satTileCount).toBeGreaterThan(0);
    expect(withSat.totalMb).toBeGreaterThan(small.totalMb);

    const huge = estimateAreaPack([-114, 35, -103, 42], false);
    expect(huge.tooLarge).toBe(true);
  });

  it('formats sizes and relative timestamps cleanly', () => {
    expect(formatBytesMb(1024 * 1024 * 12.34)).toBe('12 MB');
    expect(formatBytesMb(1024 * 1024 * 4.56)).toBe('4.6 MB');
    expect(formatTimeAgo(Date.now() - 10_000)).toBe('just now');
    expect(formatTimeAgo(Date.now() - 12 * 60_000)).toBe('12m ago');
    expect(formatTimeAgo(Date.now() - 3 * 3600_000)).toBe('3h ago');
  });

  it('persists auto-sync preference and gracefully handles missing IndexedDB', async () => {
    setAutoSyncEnabled(false);
    expect(getAutoSyncEnabled()).toBe(false);
    setAutoSyncEnabled(true);
    expect(getAutoSyncEnabled()).toBe(true);

    // jsdom has no IndexedDB — must resolve safely without throwing
    expect(await getOfflineDemBlob('12/820/1580')).toBeNull();
    expect(await getAllOfflineAreas()).toEqual([]);
  });
});
