import 'maplibre-gl/dist/maplibre-gl.css';
import * as maplibregl from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import type { Feature, FeatureCollection, LineString } from 'geojson';
import './styles.css';

maplibregl.setWorkerUrl(workerUrl);
import { AvalancheAggregator } from './sources/aggregator';
import { degreesToAspect } from './sources/geoUtils';
import { fetchSlopeWeather } from './sources/openMeteo';
import { fetchNearestSnotel } from './sources/snotel';
import {
  evaluateSlopeWithAttribution,
  scoreToLevel,
} from './terrain/dangerModel';
import { demCache } from './terrain/demCache';
import { registerAvyTileProtocol } from './terrain/tileProtocol';
import { planSafeUphillRoute } from './routing/uphillRouter';
import {
  DANGER_COLORS,
  DANGER_LABELS,
  type NormalizedForecast,
  type OverlayMode,
  type SlopeInspection,
} from './types';
import { renderInspectorPanel } from './ui/inspectorPanel';
import { renderRoutePanel, type RoutePanelState } from './ui/routePanel';

interface PresetLocation {
  name: string;
  region: string;
  lng: number;
  lat: number;
  zoom: number;
  bearing: number;
}

const PRESETS: PresetLocation[] = [
  { name: 'Berthoud Pass', region: 'Colorado (CAIC)', lng: -105.777, lat: 39.798, zoom: 12.2, bearing: -25 },
  { name: 'Teton Pass', region: 'Wyoming (BTAC)', lng: -110.955, lat: 43.497, zoom: 12.2, bearing: 15 },
  { name: 'Little Cottonwood / Wasatch', region: 'Utah (UAC)', lng: -111.655, lat: 40.588, zoom: 12.2, bearing: 10 },
  { name: 'Mt. Baker Backcountry', region: 'Washington (NWAC)', lng: -121.685, lat: 48.857, zoom: 12.0, bearing: -15 },
  { name: 'Rogers Pass', region: 'BC, Canada (AvCan)', lng: -117.52, lat: 51.3, zoom: 11.8, bearing: 20 },
  { name: 'Zermatt / Valais', region: 'Switzerland (SLF)', lng: 7.749, lat: 46.02, zoom: 11.8, bearing: -20 },
  { name: 'Stubai / Tyrol', region: 'Tyrol, Austria (EAWS)', lng: 11.16, lat: 47.08, zoom: 12.0, bearing: -15 },
  { name: 'Sella / Dolomites', region: 'South Tyrol & Trentino, Italy (EAWS)', lng: 11.82, lat: 46.51, zoom: 12.0, bearing: 10 },
  { name: 'Lyngen Alps', region: 'Norway (Varsom)', lng: 20.1, lat: 69.62, zoom: 11.5, bearing: 10 },
];

const aggregator = new AvalancheAggregator();
let overlayMode: OverlayMode = 'danger';
let tileVersion = 1;
let overlayOpacity = 0.78;
let terrainExaggeration = 1.3;
let refreshTimer: number | null = null;

const routeState: RoutePanelState = {
  active: false,
  start: null,
  end: null,
  loading: false,
  error: null,
  route: null,
  dangerWeight: 6,
};

let selectedMarker: maplibregl.Marker | null = null;
let startMarker: maplibregl.Marker | null = null;
let endMarker: maplibregl.Marker | null = null;

const map = new maplibregl.Map({
  container: 'map',
  center: [-105.777, 39.798], // Berthoud Pass, CO
  zoom: 12.1,
  pitch: 58,
  bearing: -25,
  maxPitch: 78,
  style: {
    version: 8,
    sources: {
      satellite: {
        type: 'raster',
        tiles: [
          'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
        ],
        tileSize: 256,
        attribution: 'Esri, Maxar, Earthstar Geographics',
      },
      'terrain-dem': {
        type: 'raster-dem',
        tiles: [
          'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png',
        ],
        encoding: 'terrarium',
        tileSize: 256,
        maxzoom: 13,
        attribution: 'AWS Open Data Terrain Tiles',
      },
    },
    layers: [
      {
        id: 'satellite-base',
        type: 'raster',
        source: 'satellite',
        paint: {
          'raster-brightness-max': 0.85,
          'raster-saturation': -0.25,
          'raster-contrast': 0.12,
        },
      },
      {
        id: 'terrain-hillshade',
        type: 'hillshade',
        source: 'terrain-dem',
        paint: {
          'hillshade-exaggeration': 0.45,
          'hillshade-shadow-color': '#020617',
          'hillshade-highlight-color': '#e2e8f0',
        },
      },
    ],
    terrain: {
      source: 'terrain-dem',
      exaggeration: terrainExaggeration,
    },
    sky: {
      'sky-color': '#0f172a',
      'horizon-color': '#1e293b',
      'fog-color': '#0b0f17',
      'fog-ground-blend': 0.4,
    },
  },
});

map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'bottom-right');

function scheduleTileRefresh() {
  if (refreshTimer !== null) return;
  refreshTimer = window.setTimeout(() => {
    refreshTimer = null;
    tileVersion++;
    updateAvyTileSource();
  }, 350);
}

registerAvyTileProtocol(aggregator, (fc: NormalizedForecast) => {
  aggregator.ensureDetail(fc).then(() => {
    scheduleTileRefresh();
    updateZonesGeoJson();
  });
});

function avyTileUrl(): string {
  return `avy-tile://${overlayMode}/${tileVersion}/{z}/{x}/{y}`;
}

function updateAvyTileSource() {
  if (!map.isStyleLoaded()) return;
  const src = map.getSource('avy-overlay') as maplibregl.RasterTileSource | undefined;
  if (src) {
    src.setTiles([avyTileUrl()]);
  }
  const zoneFillVis = overlayMode === 'zones' ? 'visible' : 'none';
  if (map.getLayer('avy-zones-fill')) {
    map.setLayoutProperty('avy-zones-fill', 'visibility', zoneFillVis);
  }
  if (map.getLayer('avy-overlay-layer')) {
    map.setLayoutProperty(
      'avy-overlay-layer',
      'visibility',
      overlayMode === 'zones' ? 'none' : 'visible'
    );
    map.setPaintProperty('avy-overlay-layer', 'raster-opacity', overlayOpacity);
  }
}

function buildZonesGeoJson(): FeatureCollection {
  return {
    type: 'FeatureCollection',
    features: aggregator.getAllForecasts().map((fc) => ({
      type: 'Feature',
      id: fc.id,
      properties: {
        id: fc.id,
        name: fc.zoneName,
        danger: fc.overallDanger,
        color: DANGER_COLORS[fc.overallDanger],
      },
      geometry: fc.geometry,
    })),
  };
}

function updateZonesGeoJson() {
  const src = map.getSource('avy-zones') as maplibregl.GeoJSONSource | undefined;
  if (src) src.setData(buildZonesGeoJson());
}

function updateRouteLayer() {
  const src = map.getSource('avy-route') as maplibregl.GeoJSONSource | undefined;
  if (!src) return;
  if (!routeState.route || routeState.route.points.length < 2) {
    src.setData({ type: 'FeatureCollection', features: [] });
    return;
  }
  const pts = routeState.route.points;
  const features: Array<Feature<LineString>> = [];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    const lvl = scoreToLevel((a.dangerScore + b.dangerScore) / 2);
    features.push({
      type: 'Feature',
      properties: {
        color: lvl === 0 ? '#22c55e' : DANGER_COLORS[lvl],
      },
      geometry: {
        type: 'LineString',
        coordinates: [
          [a.lng, a.lat],
          [b.lng, b.lat],
        ],
      },
    });
  }
  src.setData({ type: 'FeatureCollection', features });
}

map.on('load', () => {
  map.addSource('avy-zones', {
    type: 'geojson',
    data: buildZonesGeoJson(),
  });

  map.addLayer({
    id: 'avy-zones-fill',
    type: 'fill',
    source: 'avy-zones',
    layout: { visibility: 'none' },
    paint: {
      'fill-color': ['get', 'color'],
      'fill-opacity': 0.32,
    },
  });

  map.addLayer({
    id: 'avy-zones-outline',
    type: 'line',
    source: 'avy-zones',
    paint: {
      'line-color': ['get', 'color'],
      'line-width': ['interpolate', ['linear'], ['zoom'], 4, 1, 12, 2],
      'line-opacity': 0.65,
    },
  });

  map.addSource('avy-overlay', {
    type: 'raster',
    tiles: [avyTileUrl()],
    tileSize: 256,
    minzoom: 8,
    maxzoom: 15,
  });

  map.addLayer({
    id: 'avy-overlay-layer',
    type: 'raster',
    source: 'avy-overlay',
    paint: {
      'raster-opacity': overlayOpacity,
      'raster-resampling': 'linear',
    },
  });

  map.addSource('avy-route', {
    type: 'geojson',
    data: { type: 'FeatureCollection', features: [] },
  });

  map.addLayer({
    id: 'avy-route-casing',
    type: 'line',
    source: 'avy-route',
    paint: {
      'line-color': '#020617',
      'line-width': 7,
      'line-opacity': 0.85,
    },
    layout: { 'line-cap': 'round', 'line-join': 'round' },
  });

  map.addLayer({
    id: 'avy-route-line',
    type: 'line',
    source: 'avy-route',
    paint: {
      'line-color': ['get', 'color'],
      'line-width': 4,
    },
    layout: { 'line-cap': 'round', 'line-join': 'round' },
  });
});

// --- Sources Status UI ---
const sourcesBtn = document.getElementById('sources-btn')!;
const sourcesBadge = document.getElementById('sources-badge')!;
const sourcesText = document.getElementById('sources-text')!;
const sourcesPopover = document.getElementById('sources-popover')!;

function renderSourcesUI() {
  const list = Object.values(aggregator.statuses);
  const total = list.reduce((s, x) => s + x.count, 0);
  const loadingAny = list.some((x) => x.status === 'loading');
  sourcesBadge.className = `status-dot${loadingAny ? ' loading' : ''}`;
  sourcesText.textContent = loadingAny
    ? `Loading (${total} zones)…`
    : `${total} Zones Live`;

  sourcesPopover.innerHTML = `
    <div style="font-weight:700;margin-bottom:6px">Aggregated Live Avalanche Sources</div>
    ${list
      .map(
        (s) => `<div class="source-row">
          <div>
            <div style="font-weight:600">${s.label}</div>
            <div style="font-size:10px;color:#94a3b8">${s.region}</div>
          </div>
          <div style="text-align:right">
            <span class="tag">${
              s.status === 'loading'
                ? 'Loading…'
                : s.status === 'error'
                  ? 'Error'
                  : `${s.count} zones`
            }</span>
          </div>
        </div>`
      )
      .join('')}
    <div style="font-size:10px;color:#94a3b8;margin-top:8px">
      + USDA SNOTEL snowpack stations, Open-Meteo snow/wind &amp; AWS 3D Terrarium DEM
    </div>
  `;
}

sourcesBtn.addEventListener('click', () => {
  sourcesPopover.classList.toggle('hidden');
});

aggregator.subscribe(() => {
  renderSourcesUI();
  updateZonesGeoJson();
  scheduleTileRefresh();
});

renderSourcesUI();
aggregator.loadAllSources();

// --- Search / Quick-Jump ---
const searchInput = document.getElementById('zone-search') as HTMLInputElement;
const searchResults = document.getElementById('search-results')!;

function renderSearchDropdown(query: string) {
  const q = query.trim().toLowerCase();
  const matchedPresets = PRESETS.filter(
    (p) =>
      !q ||
      p.name.toLowerCase().includes(q) ||
      p.region.toLowerCase().includes(q)
  );
  const matchedZones = aggregator
    .getAllForecasts()
    .filter(
      (fc) =>
        q.length >= 2 &&
        (fc.zoneName.toLowerCase().includes(q) ||
          fc.centerName.toLowerCase().includes(q) ||
          fc.regionLabel.toLowerCase().includes(q))
    )
    .slice(0, 12);

  let html = '';
  if (matchedPresets.length > 0) {
    html += `<div class="search-group-label">Featured 3D Mountain Areas</div>`;
    html += matchedPresets
      .map(
        (p, i) => `<button class="search-item" data-preset="${i}" type="button">
          <span><strong>${p.name}</strong><div class="search-item-meta">${p.region}</div></span>
          <span class="tag">3D View</span>
        </button>`
      )
      .join('');
  }
  if (matchedZones.length > 0) {
    html += `<div class="search-group-label">Aggregated Forecast Zones</div>`;
    html += matchedZones
      .map(
        (fc) => `<button class="search-item" data-zone="${fc.id}" type="button">
          <span><strong>${fc.zoneName}</strong><div class="search-item-meta">${fc.centerName} · ${fc.regionLabel}</div></span>
          <span class="tag" style="color:${DANGER_COLORS[fc.overallDanger]}">${DANGER_LABELS[fc.overallDanger]}</span>
        </button>`
      )
      .join('');
  }

  searchResults.innerHTML =
    html || `<div style="padding:12px;font-size:12px;color:#94a3b8">No matching zones found.</div>`;
  searchResults.classList.remove('hidden');

  searchResults.querySelectorAll<HTMLButtonElement>('[data-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = matchedPresets[Number(btn.dataset.preset)];
      map.flyTo({ center: [p.lng, p.lat], zoom: p.zoom, pitch: 58, bearing: p.bearing });
      searchResults.classList.add('hidden');
      searchInput.value = p.name;
    });
  });

  searchResults.querySelectorAll<HTMLButtonElement>('[data-zone]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const fc = aggregator.getForecast(btn.dataset.zone!);
      if (fc) {
        map.flyTo({ center: fc.centroid, zoom: 11.4, pitch: 56 });
        aggregator.ensureDetail(fc).then(() => scheduleTileRefresh());
        searchInput.value = fc.zoneName;
      }
      searchResults.classList.add('hidden');
    });
  });
}

searchInput.addEventListener('focus', () => renderSearchDropdown(searchInput.value));
searchInput.addEventListener('input', () => renderSearchDropdown(searchInput.value));
document.addEventListener('click', (e) => {
  if (!searchInput.contains(e.target as Node) && !searchResults.contains(e.target as Node)) {
    searchResults.classList.add('hidden');
  }
  if (!sourcesBtn.contains(e.target as Node) && !sourcesPopover.contains(e.target as Node)) {
    sourcesPopover.classList.add('hidden');
  }
});

// --- Controls ---
const modeSwitcher = document.getElementById('mode-switcher')!;
const opacitySlider = document.getElementById('opacity-slider') as HTMLInputElement;
const terrainBtn = document.getElementById('terrain-3d-btn')!;
const routeModeBtn = document.getElementById('route-mode-btn')!;
const routePanelEl = document.getElementById('route-panel')!;
const inspectorEl = document.getElementById('inspector-drawer')!;
const tapHintEl = document.getElementById('tap-hint')!;

modeSwitcher.querySelectorAll<HTMLButtonElement>('button[data-mode]').forEach((btn) => {
  btn.addEventListener('click', () => {
    overlayMode = btn.dataset.mode as OverlayMode;
    modeSwitcher.querySelectorAll('button').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    tileVersion++;
    updateAvyTileSource();
  });
});

opacitySlider.addEventListener('input', () => {
  overlayOpacity = Number(opacitySlider.value) / 100;
  if (map.getLayer('avy-overlay-layer')) {
    map.setPaintProperty('avy-overlay-layer', 'raster-opacity', overlayOpacity);
  }
});

terrainBtn.addEventListener('click', () => {
  if (terrainExaggeration === 1.3) {
    terrainExaggeration = 1.8;
    terrainBtn.textContent = '3D: 1.8×';
    map.setTerrain({ source: 'terrain-dem', exaggeration: 1.8 });
  } else if (terrainExaggeration === 1.8) {
    terrainExaggeration = 0;
    terrainBtn.textContent = '2D Flat';
    terrainBtn.classList.remove('active');
    map.setTerrain(null);
    map.easeTo({ pitch: 0 });
  } else {
    terrainExaggeration = 1.3;
    terrainBtn.textContent = '3D: 1.3×';
    terrainBtn.classList.add('active');
    map.setTerrain({ source: 'terrain-dem', exaggeration: 1.3 });
    map.easeTo({ pitch: 58 });
  }
});

function refreshRouteUI() {
  routeModeBtn.classList.toggle('active', routeState.active);
  renderRoutePanel(routePanelEl, routeState, {
    onClear: () => {
      routeState.start = null;
      routeState.end = null;
      routeState.route = null;
      routeState.error = null;
      startMarker?.remove();
      startMarker = null;
      endMarker?.remove();
      endMarker = null;
      updateRouteLayer();
      refreshRouteUI();
    },
    onClose: () => {
      routeState.active = false;
      refreshRouteUI();
    },
    onWeightChange: (w) => {
      routeState.dangerWeight = w;
      if (routeState.start && routeState.end) {
        void computeRoute();
      } else {
        refreshRouteUI();
      }
    },
  });
}

routeModeBtn.addEventListener('click', () => {
  routeState.active = !routeState.active;
  tapHintEl.classList.add('hidden');
  refreshRouteUI();
});

async function computeRoute() {
  if (!routeState.start || !routeState.end) return;
  routeState.loading = true;
  routeState.error = null;
  refreshRouteUI();

  try {
    const midLng = (routeState.start[0] + routeState.end[0]) / 2;
    const midLat = (routeState.start[1] + routeState.end[1]) / 2;
    let fc = aggregator.findForecastAtPoint(midLng, midLat);
    if (fc && !fc.detailedLoaded) {
      fc = await aggregator.ensureDetail(fc);
    }
    const planned = await planSafeUphillRoute(routeState.start, routeState.end, fc, {
      dangerWeight: routeState.dangerWeight,
    });
    routeState.route = planned;
  } catch (err) {
    routeState.error = err instanceof Error ? err.message : String(err);
    routeState.route = null;
  } finally {
    routeState.loading = false;
    updateRouteLayer();
    refreshRouteUI();
  }
}

function setRouteMarker(kind: 'start' | 'end', lngLat: [number, number]) {
  const color = kind === 'start' ? '#22c55e' : '#38bdf8';
  const el = document.createElement('div');
  el.style.cssText = `width:18px;height:18px;border-radius:50%;background:${color};border:2.5px solid #0b0f17;box-shadow:0 0 10px ${color};display:flex;align-items:center;justify-content:center;font-size:10px;font-weight:800;color:#0b0f17;`;
  el.textContent = kind === 'start' ? 'S' : 'F';
  const marker = new maplibregl.Marker({ element: el }).setLngLat(lngLat).addTo(map);
  if (kind === 'start') {
    startMarker?.remove();
    startMarker = marker;
  } else {
    endMarker?.remove();
    endMarker = marker;
  }
}

// --- Click / Tap to Inspect Any Slope ---
async function inspectSlopeAt(lng: number, lat: number) {
  tapHintEl.classList.add('hidden');

  selectedMarker?.remove();
  const pin = document.createElement('div');
  pin.style.cssText =
    'width:14px;height:14px;border-radius:50%;background:#38bdf8;border:2.5px solid #fff;box-shadow:0 0 12px rgba(56,189,248,0.9);';
  selectedMarker = new maplibregl.Marker({ element: pin })
    .setLngLat([lng, lat])
    .addTo(map);

  const terrain = await demCache.sampleAt(lng, lat, 12);
  if (!terrain) return;

  let fc = aggregator.findForecastAtPoint(lng, lat);
  if (fc && !fc.detailedLoaded) {
    fc = await aggregator.ensureDetail(fc);
    scheduleTileRefresh();
  }

  const initialEval = evaluateSlopeWithAttribution(
    terrain.elevationM,
    terrain.slopeDeg,
    terrain.aspectDeg,
    fc,
    null
  );

  const baseInspection: SlopeInspection = {
    lat,
    lng,
    elevationM: terrain.elevationM,
    slopeDeg: terrain.slopeDeg,
    aspectDeg: terrain.aspectDeg,
    aspectCardinal: degreesToAspect(terrain.aspectDeg),
    ...initialEval,
    forecast: fc,
    weather: null,
    snotel: null,
    observations: [],
  };

  const openRouteFromHere = (rLng: number, rLat: number) => {
    routeState.active = true;
    routeState.start = [rLng, rLat];
    routeState.end = null;
    routeState.route = null;
    setRouteMarker('start', [rLng, rLat]);
    endMarker?.remove();
    endMarker = null;
    updateRouteLayer();
    refreshRouteUI();
  };

  const closeInspector = () => {
    inspectorEl.classList.add('hidden');
    selectedMarker?.remove();
    selectedMarker = null;
  };

  renderInspectorPanel(
    inspectorEl,
    baseInspection,
    true,
    closeInspector,
    openRouteFromHere
  );

  // Fetch live Open-Meteo snow/wind, nearest USDA SNOTEL station, and NAC observations in parallel
  const stateHint = fc?.regionLabel?.split(',')[0]?.trim();
  const [weather, snotel, observations] = await Promise.all([
    fetchSlopeWeather(lat, lng, terrain.aspectDeg),
    fetchNearestSnotel(lat, lng, stateHint),
    fc ? aggregator.getObservations(fc) : Promise.resolve([]),
  ]);

  const enrichedEval = evaluateSlopeWithAttribution(
    terrain.elevationM,
    terrain.slopeDeg,
    terrain.aspectDeg,
    fc,
    weather
  );

  renderInspectorPanel(
    inspectorEl,
    {
      ...baseInspection,
      ...enrichedEval,
      weather,
      snotel,
      observations,
    },
    false,
    closeInspector,
    openRouteFromHere
  );
}

map.on('click', (e) => {
  const { lng, lat } = e.lngLat;
  if (routeState.active) {
    if (!routeState.start || (routeState.start && routeState.end)) {
      routeState.start = [lng, lat];
      routeState.end = null;
      routeState.route = null;
      setRouteMarker('start', [lng, lat]);
      endMarker?.remove();
      endMarker = null;
      updateRouteLayer();
      refreshRouteUI();
    } else {
      routeState.end = [lng, lat];
      setRouteMarker('end', [lng, lat]);
      void computeRoute();
    }
    return;
  }
  void inspectSlopeAt(lng, lat);
});
