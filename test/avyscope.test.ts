import { describe, expect, it } from 'vitest';
import {
  lookupArHit,
  offsetMetersToLngLat,
  projectWorldPointToScreen,
  type ArHitBuffer,
  type ArTerrainGrid,
} from '../src/ar/arEngine';
import { solveSafeUphillGrid } from '../src/routing/uphillRouter';
import { computeAvalanchePathsGrid } from '../src/terrain/runoutModel';
import { parseAvCanProblemFactors } from '../src/sources/avalancheCanada';
import { parseNacLocationRose, parseNacWarning } from '../src/sources/avalancheOrg';
import { parseCaamlBulletins } from '../src/sources/eawsEuregio';
import { parseSnowobsFeatureCollection } from '../src/sources/snowobs';
import { findNearbyReportedAvalanches } from '../src/sources/reportedAvalanches';
import {
  getCenterMedia,
  getYoutubeUploadsEmbedUrl,
  getZoneConditionsVideoSearchUrl,
} from '../src/sources/centerMedia';
import { parsePhotonFeatures } from '../src/sources/geocoder';
import { parseVarsomExpositions } from '../src/sources/varsomNorway';
import {
  evaluateSlopeDangerFast,
  evaluateSlopeWithAttribution,
  steepnessFactor,
} from '../src/terrain/dangerModel';
import { computeSlopeAndAspect, decodeTerrarium } from '../src/terrain/demMath';
import { createEmptyRose, type NormalizedForecast } from '../src/types';

function makeNorthDangerForecast(): NormalizedForecast {
  const rose = createEmptyRose();
  rose.upper.N = true;
  rose.upper.NE = true;
  rose.upper.NW = true;
  rose.middle.N = true;

  return {
    id: 'test:1',
    source: 'avalanche-org',
    sourceLabel: 'Test Center',
    centerId: 'TEST',
    zoneId: '1',
    centerName: 'Test Avalanche Center',
    zoneName: 'Front Range',
    regionLabel: 'CO, USA',
    url: 'https://avalanche.org',
    publishedAt: null,
    expiresAt: null,
    offSeason: false,
    overallDanger: 3,
    elevationDanger: { lower: 1, middle: 2, upper: 3 },
    treelineM: { lowerMaxM: 2950, upperMinM: 3400 },
    bottomLine: 'Avoid steep north-facing slopes above treeline.',
    travelAdvice: 'Stick to low-angle or south-facing terrain.',
    hazardDiscussion: '',
    weatherDiscussion: '',
    problems: [
      {
        id: 'p1',
        name: 'Wind Slab',
        problemType: 'wind-slab',
        rank: 1,
        likelihood: 'likely',
        likelihoodWeight: 0.8,
        sizeMin: 2,
        sizeMax: 3,
        rose,
        discussion: 'Winds loaded north-facing alpine bowls.',
      },
    ],
    detailedLoaded: true,
    centroid: [-105.78, 39.8],
    bbox: [-106, 39.5, -105.5, 40.0],
    geometry: {
      type: 'Polygon',
      coordinates: [
        [
          [-106, 39.5],
          [-105.5, 39.5],
          [-105.5, 40],
          [-106, 40],
          [-106, 39.5],
        ],
      ],
    },
  };
}

describe('DEM terrain math', () => {
  it('decodes Terrarium RGB to meters accurately', () => {
    // 0m = 32768 -> R=128, G=0, B=0
    expect(decodeTerrarium(128, 0, 0)).toBeCloseTo(0, 3);
    // 3000m = 35768 -> R=139, G=184, B=0
    expect(decodeTerrarium(139, 184, 0)).toBeCloseTo(3000, 3);
  });

  it('computes exact slope angle and cardinal aspect for synthetic planes', () => {
    const w = 5;
    const h = 5;
    const cellM = 10;

    // North-facing 45-degree slope: elevation rises toward South (+y)
    const northSlope = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) northSlope[y * w + x] = 3000 + y * cellM;
    }
    const nRes = computeSlopeAndAspect(northSlope, w, h, 2, 2, cellM);
    expect(nRes.slopeDeg).toBeCloseTo(45, 1);
    expect(nRes.aspectDeg).toBeCloseTo(0, 1);

    // East-facing 30-degree slope: elevation rises toward West (-x)
    const eastSlope = new Float32Array(w * h);
    const tan30 = Math.tan((30 * Math.PI) / 180);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) eastSlope[y * w + x] = 3000 - x * cellM * tan30;
    }
    const eRes = computeSlopeAndAspect(eastSlope, w, h, 2, 2, cellM);
    expect(eRes.slopeDeg).toBeCloseTo(30, 1);
    expect(eRes.aspectDeg).toBeCloseTo(90, 1);
  });
});

describe('Per-slope avalanche danger model', () => {
  it('assigns much higher danger to steep north-facing alpine slopes than south-facing or flat terrain', () => {
    const fc = makeNorthDangerForecast();

    const northSteep = evaluateSlopeDangerFast(3600, 37, 0, fc);
    const eastSteep = evaluateSlopeDangerFast(3600, 37, 90, fc);
    const southSteep = evaluateSlopeDangerFast(3600, 37, 180, fc);
    const flatNorth = evaluateSlopeDangerFast(3600, 12, 0, fc);

    expect(northSteep.dangerScore).toBeGreaterThan(3.4);
    expect(northSteep.dangerScore).toBeGreaterThan(eastSteep.dangerScore);
    expect(northSteep.dangerScore - southSteep.dangerScore).toBeGreaterThan(1.0);
    expect(flatNorth.dangerScore).toBe(0);
    expect(steepnessFactor(38)).toBeGreaterThan(steepnessFactor(24));
  });

  it('produces complete factor attribution and wind-loading alert', () => {
    const fc = makeNorthDangerForecast();
    const res = evaluateSlopeWithAttribution(3600, 36, 5, fc, {
      snowfall24hCm: 22,
      snowfall72hCm: 40,
      snowDepthCm: 145,
      windSpeedKmh: 38,
      windDirectionDeg: 185, // S wind loads N slopes
      windFromCardinal: 'S',
      leewardAspect: 'N',
      isWindLoaded: true,
      freezingLevelM: 2800,
      tempC: -6,
      fetchedAt: new Date().toISOString(),
    });

    expect(res.problemMatches[0].matched).toBe(true);
    expect(res.factors.some((f) => f.label.includes('Wind-Loading'))).toBe(true);
    expect(res.factors.some((f) => f.label.includes('Wind Slab'))).toBe(true);
    expect(res.dangerScore).toBeGreaterThan(3.8);
  });
});

describe('Multi-source rose parsers', () => {
  it('parses Avalanche.org location rose', () => {
    const rose = parseNacLocationRose(['north upper', 'northeast upper', 'west middle']);
    expect(rose.upper.N).toBe(true);
    expect(rose.upper.NE).toBe(true);
    expect(rose.upper.S).toBe(false);
    expect(rose.middle.W).toBe(true);
  });

  it('parses Avalanche Canada problem factors', () => {
    const parsed = parseAvCanProblemFactors([
      { type: { value: 'elevation' }, graphic: { id: 'elevation-0-1-1_en', alt: 'Treeline, Alpine' } },
      { type: { value: 'aspect' }, graphic: { id: 'aspect-1-1-0-0-0-0-0-1_en', alt: 'North, Northeast, Northwest' } },
      { type: { value: 'likelihood' }, graphic: { id: 'likelihood-likely_en', alt: 'Likely' } },
      { type: { value: 'size' }, graphic: { id: 'size-2-3_en', alt: '2 - 3' } },
    ]);
    expect(parsed.rose.upper.N).toBe(true);
    expect(parsed.rose.upper.NW).toBe(true);
    expect(parsed.rose.upper.S).toBe(false);
    expect(parsed.rose.lower.N).toBe(false);
    expect(parsed.sizeMin).toBe(2);
    expect(parsed.sizeMax).toBe(3);
  });

  it('parses Norway Varsom binary exposition string', () => {
    const parsed = parseVarsomExpositions('11000001', 900, 1);
    expect(parsed.rose.upper.N).toBe(true);
    expect(parsed.rose.upper.NE).toBe(true);
    expect(parsed.rose.upper.NW).toBe(true);
    expect(parsed.rose.upper.S).toBe(false);
    expect(parsed.lowerBoundM).toBe(900);
  });

  it('parses EAWS Euregio CAAMLv6 bulletins into micro-region polygons', () => {
    const parsed = parseCaamlBulletins(
      [
        {
          bulletinID: 'b-test',
          regions: [{ regionID: 'AT-07-04-01', name: 'Arlberg' }],
          dangerRatings: [
            { mainValue: 'considerable', elevation: { lowerBound: '2000' } },
            { mainValue: 'moderate', elevation: { upperBound: '2000' } },
          ],
          avalancheProblems: [
            {
              problemType: 'wind_slab',
              aspects: ['N', 'NE', 'E'],
              elevation: { lowerBound: '2000' },
              comment: 'Fresh wind slabs on north and east aspects.',
            },
          ],
        },
      ],
      'Euregio',
      'https://avalanche.report'
    );
    expect(parsed.length).toBe(1);
    expect(parsed[0].overallDanger).toBe(3);
    expect(parsed[0].elevationDanger.upper).toBe(3);
    expect(parsed[0].problems[0].rose.upper.N).toBe(true);
    expect(parsed[0].problems[0].rose.upper.S).toBe(false);
  });

  it('parses Snowobs telemetry GeoJSON, converts units, and skips SNOTEL duplicates', () => {
    const stations = parseSnowobsFeatureCollection(
      {
        features: [
          {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [-121.44, 48.22] },
            properties: {
              id: 's1',
              stid: '57',
              name: 'White Chuck Mountain',
              elevation: 5030,
              source: 'nwac',
              data: {
                air_temp: 32,
                snow_depth: 100,
                wind_speed: 10,
                wind_gust: 20,
                wind_direction: 90,
                relative_humidity: 65,
                date_time: '2026-12-28T20:00:00Z',
              },
            },
          },
          {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [-121.5, 48.2] },
            properties: {
              id: 's2',
              stid: '900',
              name: 'Duplicate SNOTEL',
              elevation: 4000,
              source: 'snotel',
              data: {},
            },
          },
        ],
      },
      'NWAC'
    );
    expect(stations.length).toBe(1);
    expect(stations[0].name).toBe('White Chuck Mountain');
    expect(stations[0].airTempC).toBe(0);
    expect(stations[0].snowDepthCm).toBe(254);
    expect(stations[0].windSpeedKmh).toBe(16);
    expect(stations[0].windDirectionCardinal).toBe('E');
  });

  it('parses active NAC avalanche warnings and ignores expired ones', () => {
    const active = parseNacWarning(
      {
        avalanche_center: { name: 'NWAC' },
        published_time: '2026-12-28T14:00:00Z',
        expires_time: '2099-01-01T00:00:00Z',
        data: {
          reason: 'Heavy snow and gale-force winds',
          bottom_line: '<p>High avalanche danger — travel in avalanche terrain not recommended.</p>',
        },
      },
      'NWAC',
      '1645'
    );
    expect(active).not.toBeNull();
    expect(active!.reason).toContain('Heavy snow');
    expect(active!.bottomLine).toContain('High avalanche danger');

    const expired = parseNacWarning(
      {
        avalanche_center: { name: 'NWAC' },
        published_time: '2020-01-01T00:00:00Z',
        expires_time: '2020-01-02T00:00:00Z',
        data: { reason: 'Old warning' },
      },
      'NWAC',
      '1645'
    );
    expect(expired).toBeNull();
  });
});

describe('A* safe uphill router', () => {
  it('routes around a high-danger avalanche bowl instead of going straight through', () => {
    const w = 25;
    const h = 25;
    const elev = new Float32Array(w * h);
    const slope = new Float32Array(w * h);
    const danger = new Float32Array(w * h);

    // Gentle uphill from y=22 to y=2, with a dangerous red bowl right in the middle
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = y * w + x;
        elev[idx] = 2000 + (h - 1 - y) * 12;
        slope[idx] = 18;
        const inBowl = x >= 8 && x <= 16 && y >= 8 && y <= 16;
        danger[idx] = inBowl ? 4.2 : 0.4;
      }
    }

    const path = solveSafeUphillGrid(w, h, 30, elev, slope, danger, 12, 22, 12, 2, 6.0);
    expect(path).not.toBeNull();
    const hitsDanger = path!.some(([x, y]) => danger[y * w + x] > 3.0);
    expect(hitsDanger).toBe(false);
  });
});

describe('AR camera projection & tap hit-testing', () => {
  it('projects a peak directly ahead and above the horizon to upper-center screen', () => {
    const originLat = 39.8;
    const originLng = -105.78;
    const peak = offsetMetersToLngLat(originLat, originLng, 0, 1000); // 1 km due North
    const pr = projectWorldPointToScreen(
      originLat,
      originLng,
      3000,
      peak.lat,
      peak.lng,
      3300, // 300 m higher
      { headingDeg: 0, pitchDeg: 0, vFovDeg: 60 },
      1000,
      800
    );
    expect(pr.visible).toBe(true);
    expect(pr.x).toBeCloseTo(500, 0);
    expect(pr.y).toBeLessThan(400);

    // Behind viewer should not be visible
    const behind = projectWorldPointToScreen(
      originLat,
      originLng,
      3000,
      peak.lat,
      peak.lng,
      3300,
      { headingDeg: 180, pitchDeg: 0, vFovDeg: 60 },
      1000,
      800
    );
    expect(behind.visible).toBe(false);
  });

  it('resolves AR screen taps back to exact 3D mountain coordinates & danger score', () => {
    const size = 10;
    const cellIdx = 3 * size + 5;
    const elev = new Float32Array(size * size).fill(3200);
    const slope = new Float32Array(size * size).fill(36);
    const aspect = new Float32Array(size * size).fill(15);
    const danger = new Float32Array(size * size).fill(3.8);
    const grid: ArTerrainGrid = {
      originLat: 39.8,
      originLng: -105.78,
      eyeElevM: 3000,
      radiusM: 500,
      cellM: 100,
      size,
      elev,
      slope,
      aspect,
      danger,
      satRgb: new Uint8ClampedArray(size * size * 3),
      rgba: new Uint8ClampedArray(size * size * 4),
      pathsRgba: new Uint8ClampedArray(size * size * 4),
      slopeRgba: new Uint8ClampedArray(size * size * 4),
      aspectRgba: new Uint8ClampedArray(size * size * 4),
      zonesRgba: new Uint8ClampedArray(size * size * 4),
    };
    const hitBuffer: ArHitBuffer = {
      cols: 10,
      rows: 10,
      dist: new Float32Array(100),
      cellIdx: new Int32Array(100).fill(-1),
    };
    hitBuffer.dist[5 * 10 + 5] = 420;
    hitBuffer.cellIdx[5 * 10 + 5] = cellIdx;

    const hit = lookupArHit(grid, hitBuffer, 0.52, 0.52);
    expect(hit).not.toBeNull();
    expect(hit!.elevationM).toBe(3200);
    expect(hit!.dangerScore).toBeCloseTo(3.8, 1);
    expect(hit!.distanceM).toBe(420);

    // Sky tap returns null
    expect(lookupArHit(grid, hitBuffer, 0.1, 0.1)).toBeNull();
  });
});

describe('Avalanche path propagation & runout-aware routing', () => {
  it('propagates a steep starting zone downslope into a flat valley runout within alpha >= 18 deg', () => {
    // 25x25 grid, 30m cells: top rows steep 38 deg release zone, middle/bottom rows flat valley floor
    const w = 25;
    const h = 25;
    const cellM = 30;
    const elev = new Float32Array(w * h);
    const slope = new Float32Array(w * h);
    const danger = new Float32Array(w * h);

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = y * w + x;
        if (y <= 6) {
          // Steep 38 deg starting zone dropping south (y increasing)
          elev[idx] = 3000 - y * 24;
          slope[idx] = 38;
          danger[idx] = 3.2;
        } else {
          // Gentle 6 deg valley runout floor
          elev[idx] = 3000 - 6 * 24 - (y - 6) * 3;
          slope[idx] = 6;
          danger[idx] = 0.0;
        }
      }
    }

    const paths = computeAvalanchePathsGrid(w, h, cellM, elev, slope, danger);
    // Starting zone classified as release (3)
    expect(paths.zoneClass[3 * w + 12]).toBe(3);
    // Flat valley floor just below start zone (y=9) is in runout (1) with alpha >= 18 deg
    expect(paths.zoneClass[9 * w + 12]).toBe(1);
    expect(paths.alphaDeg[9 * w + 12]).toBeGreaterThanOrEqual(18);
    expect(paths.overheadDropM[9 * w + 12]).toBeGreaterThan(50);
    // Far valley floor (y=24) has alpha < 16 deg -> safe (0)
    expect(paths.zoneClass[24 * w + 12]).toBe(0);
  });

  it('glides across a completely flat 0 deg valley floor until kinetic energy / alpha=16 deg runs out', () => {
    // 25x50 grid, 25m cells: rows 0..15 drop 38 deg (~300m vertical), rows 16..49 completely flat 0 deg valley floor
    const w = 25;
    const h = 50;
    const cellM = 25;
    const elev = new Float32Array(w * h);
    const slope = new Float32Array(w * h);
    const danger = new Float32Array(w * h);

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = y * w + x;
        if (y <= 15) {
          elev[idx] = 3000 - y * 20; // 300m drop over 375m (~38.7 deg)
          slope[idx] = 38.7;
          danger[idx] = 3.5;
        } else {
          elev[idx] = 2700; // Completely flat 0 deg meadow
          slope[idx] = 0;
          danger[idx] = 0;
        }
      }
    }

    const paths = computeAvalanchePathsGrid(w, h, cellM, elev, slope, danger);
    // Should glide at least 250m (10 cells) across the completely flat 0 deg valley floor!
    expect(paths.zoneClass[25 * w + 12]).toBe(1);
    expect(paths.exposure[25 * w + 12]).toBeGreaterThan(0.2);
    // Should stop well before the far end of the valley (y=49 -> ~1225m -> alpha ~13.7 deg < 16 deg)
    expect(paths.zoneClass[49 * w + 12]).toBe(0);
  });

  it('routes around a flat valley floor that lies in an overhead avalanche runout zone', () => {
    const w = 21;
    const h = 21;
    const elev = new Float32Array(w * h).fill(2500);
    const slope = new Float32Array(w * h).fill(10);
    const danger = new Float32Array(w * h).fill(0.1);
    const runout = new Float32Array(w * h).fill(0);
    const overheadDanger = new Float32Array(w * h).fill(0);

    // Put a runout fan directly across the middle of the direct path (x=6..14, y=8..12)
    for (let y = 8; y <= 12; y++) {
      for (let x = 6; x <= 14; x++) {
        runout[y * w + x] = 0.9;
        overheadDanger[y * w + x] = 3.5;
      }
    }

    const path = solveSafeUphillGrid(
      w,
      h,
      30,
      elev,
      slope,
      danger,
      2,
      10,
      18,
      10,
      6.0,
      runout,
      overheadDanger
    );
    expect(path).not.toBeNull();
    const entersRunout = path!.some(([x, y]) => runout[y * w + x] > 0.5);
    expect(entersRunout).toBe(false);
  });

  it('matches nearby reported avalanches within radius sorted by distance', () => {
    const reports = [
      {
        id: 'min:far',
        source: 'avalanche-canada-min' as const,
        sourceLabel: 'Avalanche Canada MIN',
        title: 'Far slide',
        region: 'BC',
        author: 'alice',
        date: '2026-12-27',
        lat: 51.0,
        lng: -120.0,
        avalancheCount: 1,
        summary: '1 avalanche report',
        imageCount: 0,
        imageUrls: [],
        url: 'https://avalanche.ca',
      },
      {
        id: 'min:near',
        source: 'avalanche-canada-min' as const,
        sourceLabel: 'Avalanche Canada MIN',
        title: 'Thar Peak slide',
        region: 'Southwest Coast',
        author: 'bob',
        date: '2026-12-28',
        lat: 49.61,
        lng: -121.09,
        avalancheCount: 1,
        summary: '1 avalanche report · 4 photos',
        imageCount: 4,
        imageUrls: [],
        url: 'https://avalanche.ca',
      },
    ];
    const nearby = findNearbyReportedAvalanches(49.605, -121.092, reports, 25, 3);
    expect(nearby).toHaveLength(1);
    expect(nearby[0].id).toBe('min:near');
    expect(nearby[0].distanceKm!).toBeLessThan(2);
  });

  it('resolves CAIC center media links and YouTube uploads embed URL', () => {
    const fc = makeNorthDangerForecast();
    fc.centerId = 'CAIC';
    fc.centerName = 'Colorado Avalanche Information Center';
    const media = getCenterMedia(fc);
    expect(media).not.toBeNull();
    expect(media!.instagramHandle).toBe('@coavalancheinfo');
    expect(media!.observationsUrl).toContain('avalanche.state.co.us');
    const embed = getYoutubeUploadsEmbedUrl(media!.youtubeChannelId!);
    expect(embed).toContain('list=UU');
    const searchUrl = getZoneConditionsVideoSearchUrl(fc);
    expect(searchUrl).toContain('CAIC');
    expect(searchUrl).toContain('avalanche%20conditions');
    expect(searchUrl).toContain('sp=CAI');
  });

  it('parses Photon geocoder results for mountain towns & peaks like Silverton', () => {
    const places = parsePhotonFeatures(
      [
        {
          geometry: { coordinates: [-104.9, 39.7] },
          properties: {
            name: 'Silverton Drive',
            state: 'Colorado',
            country: 'United States',
            osm_key: 'highway',
            osm_value: 'residential',
          },
        },
        {
          geometry: { coordinates: [-107.6645, 37.8119] },
          properties: {
            name: 'Silverton',
            county: 'San Juan County',
            state: 'Colorado',
            country: 'United States',
            osm_key: 'place',
            osm_value: 'town',
          },
        },
        {
          geometry: { coordinates: [-107.715, 37.8356] },
          properties: {
            name: 'Anvil Mountain',
            state: 'Colorado',
            country: 'United States',
            osm_key: 'natural',
            osm_value: 'peak',
          },
        },
      ],
      'Silverton'
    );
    expect(places).toHaveLength(2);
    expect(places[0].name).toBe('Silverton');
    expect(places[0].kind).toBe('Town');
    expect(places[0].subtitle).toContain('Colorado');
    expect(places[1].kind).toBe('Peak');
    expect(places[1].zoom).toBeGreaterThan(places[0].zoom);
  });
});
