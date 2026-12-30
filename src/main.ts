import 'maplibre-gl/dist/maplibre-gl.css';
import * as maplibregl from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import type { Feature, FeatureCollection, LineString } from 'geojson';
import './styles.css';

maplibregl.setWorkerUrl(workerUrl);
import { AvalancheAggregator } from './sources/aggregator';
import { degreesToAspect } from './sources/geoUtils';
import { fetchSlopeWeather } from './sources/openMeteo';
import {
  fetchAllSnotelStationsGeoJson,
  fetchNearestSnotel,
  fetchSnotelReadingByTriplet,
} from './sources/snotel';
import {
  fetchAllSnowobsGeoJson,
  findNearestSnowobs,
  findNearestSnowobsAsync,
} from './sources/snowobs';
import {
  fetchMinSubmissionDetail,
  fetchReportedAvalanches,
  findNearbyReportedAvalanches,
} from './sources/reportedAvalanches';
import { searchPlaces, type PlaceSearchResult } from './sources/geocoder';
import { ArController } from './ar/arController';
import {
  evaluateSlopeWithAttribution,
  scoreToLevel,
} from './terrain/dangerModel';
import { demCache } from './terrain/demCache';
import { inspectRunoutAtPoint } from './terrain/runoutModel';
import { registerAvyTileProtocol } from './terrain/tileProtocol';
import { planSafeUphillRoute } from './routing/uphillRouter';
import {
  deleteOfflineArea,
  downloadOfflineArea,
  estimateAreaPack,
  formatBytesMb,
  formatTimeAgo,
  getAllOfflineAreas,
  getAllOfflinePayloads,
  getAutoSyncEnabled,
  getOfflineDemBlob,
  getOfflineSatBlob,
  setAutoSyncEnabled,
  syncAllOfflineAreas,
  syncOfflineAreaReports,
  type BBox,
  type DownloadProgress,
  type OfflineAreaPack,
  type OfflineDataCollector,
} from './offline/offlineStore';
import {
  DANGER_COLORS,
  DANGER_LABELS,
  type NormalizedForecast,
  type OverlayMode,
  type ReportedAvalanche,
  type SlopeInspection,
  type SnowobsStation,
  type SourceId,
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
let terrainExaggeration = 1.0;
let refreshTimer: number | null = null;

// Independent direct-data layer visibility flags
const layerVis = {
  slopeOverlay: true,
  mapLabels: true,
  zoneFills: false,
  zoneOutlines: true,
  snotelStations: true,
  snowobsStations: true,
  reportedAvalanches: true,
};
let snotelStationCount = 0;
let snowobsStationCount = 0;
let snowobsStationsList: SnowobsStation[] = [];
let reportedAvalanchesList: ReportedAvalanche[] = [];

const SOURCE_ACCENT: Record<SourceId, string> = {
  'avalanche-org': '#38bdf8',
  'avalanche-canada': '#f43f5e',
  'slf-switzerland': '#f59e0b',
  'eaws-euregio': '#a855f7',
  'varsom-norway': '#10b981',
};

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
let userLocationMarker: maplibregl.Marker | null = null;
let userInteractedWithMap = false;

maplibregl.addProtocol('offline-sat', async (params, abortController) => {
  const m = params.url.match(/^offline-sat:\/\/(\d+)\/(\d+)\/(\d+)/);
  if (!m) throw new Error('Invalid offline-sat URL');
  const [, z, x, y] = m;
  const cached = await getOfflineSatBlob(`${z}/${x}/${y}`);
  if (cached) return { data: await cached.arrayBuffer() };
  const res = await fetch(
    `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`,
    { signal: abortController.signal }
  );
  if (!res.ok) throw new Error(`Sat tile HTTP ${res.status}`);
  return { data: await res.arrayBuffer() };
});

maplibregl.addProtocol('offline-dem', async (params, abortController) => {
  const m = params.url.match(/^offline-dem:\/\/(\d+)\/(\d+)\/(\d+)/);
  if (!m) throw new Error('Invalid offline-dem URL');
  const [, z, x, y] = m;
  const cached = await getOfflineDemBlob(`${z}/${x}/${y}`);
  if (cached) return { data: await cached.arrayBuffer() };
  const res = await fetch(
    `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`,
    { signal: abortController.signal }
  );
  if (!res.ok) throw new Error(`DEM tile HTTP ${res.status}`);
  return { data: await res.arrayBuffer() };
});

const map = new maplibregl.Map({
  container: 'map',
  attributionControl: false,
  center: [-105.777, 39.798], // Berthoud Pass, CO
  zoom: 12.1,
  pitch: 0,
  bearing: 0,
  maxPitch: 78,
  style: {
    version: 8,
    sources: {
      satellite: {
        type: 'raster',
        tiles: ['offline-sat://{z}/{x}/{y}'],
        tileSize: 256,
        attribution: 'Esri, Maxar, Earthstar Geographics',
      },
      'terrain-dem': {
        type: 'raster-dem',
        tiles: ['offline-dem://{z}/{x}/{y}'],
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
map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-right');

// MapLibre's compact AttributionControl auto-expands on initial load/styledata; keep it
// collapsed until the user explicitly taps the info button.
const attribEl = map.getContainer().querySelector('.maplibregl-ctrl-attrib');
if (attribEl) {
  let userToggledAttrib = false;
  attribEl
    .querySelector('.maplibregl-ctrl-attrib-button')
    ?.addEventListener(
      'click',
      () => {
        userToggledAttrib = true;
      },
      { capture: true }
    );
  const keepCollapsed = () => {
    if (userToggledAttrib) return;
    if (attribEl.classList.contains('maplibregl-compact-show')) {
      attribEl.classList.remove('maplibregl-compact-show');
    }
    if (attribEl.hasAttribute('open')) {
      attribEl.removeAttribute('open');
    }
  };
  keepCollapsed();
  const attribObs = new MutationObserver(keepCollapsed);
  attribObs.observe(attribEl, { attributes: true, attributeFilter: ['class', 'open'] });
}

map.on('dragstart', () => {
  userInteractedWithMap = true;
});
map.on('zoomstart', (e) => {
  if (e.originalEvent) userInteractedWithMap = true;
});

function autoCenterOnUserLocation() {
  if (!('geolocation' in navigator)) return;
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      const { latitude: lat, longitude: lng } = pos.coords;
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;

      if (!userLocationMarker) {
        const dot = document.createElement('div');
        dot.className = 'user-loc-dot';
        dot.title = 'Your location';
        userLocationMarker = new maplibregl.Marker({ element: dot })
          .setLngLat([lng, lat])
          .addTo(map);
      } else {
        userLocationMarker.setLngLat([lng, lat]);
      }

      if (!userInteractedWithMap) {
        map.flyTo({
          center: [lng, lat],
          zoom: 12.1,
          pitch: 0,
          bearing: 0,
          duration: 1100,
        });
        const fc = aggregator.findForecastAtPoint(lng, lat);
        if (fc && !fc.detailedLoaded) {
          aggregator.ensureDetail(fc).then(() => {
            scheduleTileRefresh();
            updateZonesGeoJson();
          });
        }
      }
    },
    () => {
      // Keep default fallback view if permission is denied or GPS unavailable
    },
    { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 }
  );
}

autoCenterOnUserLocation();

function scheduleTileRefresh() {
  if (refreshTimer !== null) return;
  refreshTimer = window.setTimeout(() => {
    refreshTimer = null;
    tileVersion++;
    updateAvyTileSource();
  }, 500);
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

function updateLegendBar() {
  const legendBar = document.getElementById('legend-bar');
  if (!legendBar) return;
  if (overlayMode === 'paths') {
    legendBar.innerHTML = `
      <div class="legend-gradient" style="background:linear-gradient(90deg, #06b6d4 0%, #06b6d4 33%, #a855f7 34%, #a855f7 66%, #e11d48 67%, #e11d48 100%)"></div>
      <div class="legend-labels">
        <span style="color:#22d3ee">Runout α≥16°</span>
        <span style="color:#c084fc">Track / Gully</span>
        <span style="color:#fb7185">Start ≥30°</span>
      </div>
    `;
  } else {
    legendBar.innerHTML = `
      <div class="legend-gradient"></div>
      <div class="legend-labels">
        <span>Low</span>
        <span>Mod</span>
        <span>Cons</span>
        <span>High</span>
        <span>Ext</span>
      </div>
    `;
  }
}

function updateAvyTileSource() {
  updateLegendBar();
  if (!map.getSource('avy-overlay')) return;
  const src = map.getSource('avy-overlay') as maplibregl.RasterTileSource | undefined;
  if (src) {
    src.setTiles([avyTileUrl()]);
  }
  const showZoneFills = overlayMode === 'zones' || layerVis.zoneFills;
  const showOverlay = overlayMode !== 'zones' && layerVis.slopeOverlay;
  if (map.getLayer('avy-zones-fill')) {
    map.setLayoutProperty(
      'avy-zones-fill',
      'visibility',
      showZoneFills ? 'visible' : 'none'
    );
  }
  if (map.getLayer('avy-zones-outline')) {
    map.setLayoutProperty(
      'avy-zones-outline',
      'visibility',
      layerVis.zoneOutlines ? 'visible' : 'none'
    );
  }
  if (map.getLayer('avy-overlay-layer')) {
    map.setLayoutProperty(
      'avy-overlay-layer',
      'visibility',
      showOverlay ? 'visible' : 'none'
    );
    map.setPaintProperty('avy-overlay-layer', 'raster-opacity', overlayOpacity);
  }
  if (map.getLayer('map-labels-layer')) {
    map.setLayoutProperty(
      'map-labels-layer',
      'visibility',
      layerVis.mapLabels ? 'visible' : 'none'
    );
  }
  if (map.getLayer('snotel-circles')) {
    map.setLayoutProperty(
      'snotel-circles',
      'visibility',
      layerVis.snotelStations ? 'visible' : 'none'
    );
  }
  if (map.getLayer('snowobs-circles')) {
    map.setLayoutProperty(
      'snowobs-circles',
      'visibility',
      layerVis.snowobsStations ? 'visible' : 'none'
    );
  }
  if (map.getLayer('reported-avalanche-circles')) {
    map.setLayoutProperty(
      'reported-avalanche-circles',
      'visibility',
      layerVis.reportedAvalanches ? 'visible' : 'none'
    );
  }
  updateLegendBar();
}

function buildZonesGeoJson(): FeatureCollection {
  return {
    type: 'FeatureCollection',
    features: aggregator.getVisibleForecasts().map((fc) => ({
      type: 'Feature',
      id: fc.id,
      properties: {
        id: fc.id,
        name: fc.zoneName,
        source: fc.source,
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
    maxzoom: 13,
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

  // Transparent place, town, highway & boundary labels draped over terrain & danger overlay
  map.addSource('map-labels', {
    type: 'raster',
    tiles: [
      'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}',
    ],
    tileSize: 256,
    maxzoom: 16,
  });

  map.addLayer({
    id: 'map-labels-layer',
    type: 'raster',
    source: 'map-labels',
    layout: {
      visibility: layerVis.mapLabels ? 'visible' : 'none',
    },
    paint: {
      'raster-opacity': 0.92,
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

  // Direct-data USDA SNOTEL snowpack telemetry stations layer
  map.addSource('snotel-stations', {
    type: 'geojson',
    data: { type: 'FeatureCollection', features: [] },
  });

  map.addLayer({
    id: 'snotel-circles',
    type: 'circle',
    source: 'snotel-stations',
    minzoom: 6,
    paint: {
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 6, 3.5, 12, 6.5],
      'circle-color': '#38bdf8',
      'circle-stroke-color': '#0b0f17',
      'circle-stroke-width': 2,
      'circle-opacity': 0.92,
    },
  });

  map.on('mouseenter', 'snotel-circles', () => {
    map.getCanvas().style.cursor = 'pointer';
  });
  map.on('mouseleave', 'snotel-circles', () => {
    map.getCanvas().style.cursor = '';
  });

  // Load SNOTEL station pins in the background
  fetchAllSnotelStationsGeoJson().then((fc) => {
    snotelStationCount = fc.features.length;
    const s = map.getSource('snotel-stations') as maplibregl.GeoJSONSource | undefined;
    if (s) s.setData(fc);
    renderSourcesUI();
  });

  // Direct-data Avy / Snowobs mountain weather stations layer
  map.addSource('snowobs-stations', {
    type: 'geojson',
    data: { type: 'FeatureCollection', features: [] },
  });

  map.addLayer({
    id: 'snowobs-circles',
    type: 'circle',
    source: 'snowobs-stations',
    minzoom: 6,
    paint: {
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 6, 3.5, 12, 6.5],
      'circle-color': '#10b981',
      'circle-stroke-color': '#0b0f17',
      'circle-stroke-width': 2,
      'circle-opacity': 0.92,
    },
  });

  map.on('mouseenter', 'snowobs-circles', () => {
    map.getCanvas().style.cursor = 'pointer';
  });
  map.on('mouseleave', 'snowobs-circles', () => {
    map.getCanvas().style.cursor = '';
  });

  // Load Avy / Snowobs mountain weather stations across 15 US centers in background
  fetchAllSnowobsGeoJson().then(({ geojson, stations }) => {
    snowobsStationCount = stations.length;
    snowobsStationsList = stations;
    const s = map.getSource('snowobs-stations') as maplibregl.GeoJSONSource | undefined;
    if (s) s.setData(geojson);
    renderSourcesUI();
  });

  // Geotagged Reported Avalanches layer (Avalanche Canada MIN + Norway Varsom Regobs)
  map.addSource('reported-avalanches', {
    type: 'geojson',
    data: { type: 'FeatureCollection', features: [] },
  });

  map.addLayer({
    id: 'reported-avalanche-circles',
    type: 'circle',
    source: 'reported-avalanches',
    paint: {
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 4, 4.5, 9, 6.5, 13, 8.5],
      'circle-color': '#f43f5e',
      'circle-stroke-color': '#fff1f2',
      'circle-stroke-width': 1.75,
      'circle-opacity': 0.94,
    },
  });

  map.on('mouseenter', 'reported-avalanche-circles', () => {
    map.getCanvas().style.cursor = 'pointer';
  });
  map.on('mouseleave', 'reported-avalanche-circles', () => {
    map.getCanvas().style.cursor = '';
  });

  fetchReportedAvalanches(21).then((reports) => {
    reportedAvalanchesList = reports;
    const s = map.getSource('reported-avalanches') as maplibregl.GeoJSONSource | undefined;
    if (s) {
      s.setData({
        type: 'FeatureCollection',
        features: reports.map((r) => ({
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [r.lng, r.lat] },
          properties: {
            id: r.id,
            title: r.title,
            source: r.source,
          },
        })),
      });
    }
    renderSourcesUI();
  });
});

// --- Sources Status UI ---
const sourcesBtn = document.getElementById('sources-btn')!;
const sourcesBadge = document.getElementById('sources-badge')!;
const sourcesText = document.getElementById('sources-text')!;
const sourcesPopover = document.getElementById('sources-popover')!;

function renderSourcesUI() {
  const list = Object.values(aggregator.statuses);
  const enabledCount = list.filter((s) => aggregator.isSourceEnabled(s.id)).length;
  const visibleZones = list
    .filter((s) => aggregator.isSourceEnabled(s.id))
    .reduce((sum, x) => sum + x.count, 0);
  const totalZones = list.reduce((sum, x) => sum + x.count, 0);
  const loadingAny = list.some((x) => x.status === 'loading');
  sourcesBadge.className = `status-dot${loadingAny ? ' loading' : ''}`;
  sourcesText.textContent = 'Layers';

  sourcesPopover.innerHTML = `
    <div class="popover-sticky-head">
      <div>
        <strong style="font-size:13px">Layers &amp; Sources (${loadingAny ? `${totalZones}…` : enabledCount < list.length ? `${visibleZones}/${totalZones}` : totalZones})</strong>
        <div style="font-size:10px;color:#94a3b8">Independent direct-data toggles</div>
      </div>
      <button id="sources-close-btn" class="close-btn" type="button" aria-label="Close">×</button>
    </div>

    <div class="popover-body">
    <div class="popover-head">
      <strong>Direct Data Layers</strong>
    </div>

    <label class="layer-toggle">
      <span class="layer-toggle-left">
        <input type="checkbox" data-layer="slopeOverlay" ${layerVis.slopeOverlay ? 'checked' : ''} />
        <span><strong>Per-Slope Danger Gradient</strong><div style="font-size:10px;color:#94a3b8">Computed DEM × Aspect × Forecast drape</div></span>
      </span>
    </label>

    <label class="layer-toggle">
      <span class="layer-toggle-left">
        <input type="checkbox" data-layer="zoneFills" ${layerVis.zoneFills ? 'checked' : ''} />
        <span><strong>Official Bulletin Zone Fills</strong><div style="font-size:10px;color:#94a3b8">Direct raw forecast polygons by danger level</div></span>
      </span>
    </label>

    <label class="layer-toggle">
      <span class="layer-toggle-left">
        <input type="checkbox" data-layer="zoneOutlines" ${layerVis.zoneOutlines ? 'checked' : ''} />
        <span><strong>Official Zone Boundaries</strong><div style="font-size:10px;color:#94a3b8">Forecast center region outlines</div></span>
      </span>
    </label>

    <label class="layer-toggle">
      <span class="layer-toggle-left">
        <input type="checkbox" data-layer="snotelStations" ${layerVis.snotelStations ? 'checked' : ''} />
        <span class="source-dot" style="background:#38bdf8"></span>
        <span><strong>USDA SNOTEL Stations</strong><div style="font-size:10px;color:#94a3b8">Direct snowpack pins (${snotelStationCount || '…'} stations)</div></span>
      </span>
    </label>

    <label class="layer-toggle">
      <span class="layer-toggle-left">
        <input type="checkbox" data-layer="snowobsStations" ${layerVis.snowobsStations ? 'checked' : ''} />
        <span class="source-dot" style="background:#10b981"></span>
        <span><strong>Avy / Snowobs Stations</strong><div style="font-size:10px;color:#94a3b8">NWAC &amp; NAC wind/snow pins (${snowobsStationCount || '…'} stations)</div></span>
      </span>
    </label>

    <label class="layer-toggle">
      <span class="layer-toggle-left">
        <input type="checkbox" data-layer="mapLabels" ${layerVis.mapLabels ? 'checked' : ''} />
        <span class="source-dot" style="background:#e2e8f0"></span>
        <span><strong>Place &amp; Road Labels</strong><div style="font-size:10px;color:#94a3b8">Towns, peaks, highways &amp; borders</div></span>
      </span>
    </label>

    <label class="layer-toggle">
      <span class="layer-toggle-left">
        <input type="checkbox" data-layer="reportedAvalanches" ${layerVis.reportedAvalanches ? 'checked' : ''} />
        <span class="source-dot" style="background:#f43f5e"></span>
        <span><strong>Reported Avalanches</strong><div style="font-size:10px;color:#94a3b8">CAIC CO, MIN &amp; Regobs (${reportedAvalanchesList.length || '…'} pins)</div></span>
      </span>
    </label>

    <div class="popover-section">
      <div class="popover-head">
        <strong>Forecast Sources</strong>
        <button id="enable-all-sources-btn" class="solo-btn" type="button">Show All</button>
      </div>
      ${list
        .map((s) => {
          const on = aggregator.isSourceEnabled(s.id);
          const countLabel =
            s.status === 'loading'
              ? 'Loading…'
              : s.status === 'error'
                ? 'Error'
                : `${s.count}`;
          return `<div class="source-row">
            <label class="layer-toggle-left" style="cursor:pointer;flex:1">
              <input type="checkbox" data-source-toggle="${s.id}" ${on ? 'checked' : ''} />
              <span class="source-dot" style="background:${SOURCE_ACCENT[s.id]}"></span>
              <span style="min-width:0">
                <div style="font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${s.label}</div>
                <div style="font-size:10px;color:#94a3b8">${s.region} · ${countLabel} zones</div>
              </span>
            </label>
            <button class="solo-btn" data-source-solo="${s.id}" type="button" title="Show only this source">Solo</button>
          </div>`;
        })
        .join('')}
    </div>
    </div>
  `;

  sourcesPopover
    .querySelector('#sources-close-btn')
    ?.addEventListener('click', () => {
      sourcesPopover.classList.add('hidden');
    });

  sourcesPopover
    .querySelectorAll<HTMLInputElement>('[data-layer]')
    .forEach((cb) => {
      cb.addEventListener('change', () => {
        const k = cb.dataset.layer as keyof typeof layerVis;
        layerVis[k] = cb.checked;
        updateAvyTileSource();
      });
    });

  sourcesPopover
    .querySelectorAll<HTMLInputElement>('[data-source-toggle]')
    .forEach((cb) => {
      cb.addEventListener('change', () => {
        aggregator.setSourceEnabled(cb.dataset.sourceToggle as SourceId, cb.checked);
      });
    });

  sourcesPopover
    .querySelectorAll<HTMLButtonElement>('[data-source-solo]')
    .forEach((btn) => {
      btn.addEventListener('click', () => {
        aggregator.soloSource(btn.dataset.sourceSolo as SourceId);
      });
    });

  sourcesPopover
    .querySelector('#enable-all-sources-btn')
    ?.addEventListener('click', () => {
      aggregator.enableAllSources();
    });
}

sourcesBtn.addEventListener('click', () => {
  const willOpen = sourcesPopover.classList.contains('hidden');
  sourcesPopover.classList.toggle('hidden');
  if (willOpen) {
    closeOfflineMenu();
    searchResults.classList.add('hidden');
    if (routeState.active) {
      routeState.active = false;
      routeModeBtn.classList.remove('active');
      routePanelEl.classList.add('hidden');
    }
  }
});

aggregator.subscribe(() => {
  renderSourcesUI();
  updateZonesGeoJson();
  scheduleTileRefresh();
});

renderSourcesUI();
aggregator.loadAllSources();

// --- Search / Quick-Jump (Presets + Forecast Zones + Global Place Geocoding) ---
const searchInput = document.getElementById('zone-search') as HTMLInputElement;
const searchResults = document.getElementById('search-results')!;

let geocodeTimer: number | null = null;
let geocodeAbort: AbortController | null = null;
let latestPlaceResults: PlaceSearchResult[] = [];
let latestPlaceQuery = '';
let isGeocoding = false;

function escapeSearchHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function flyToPlace(place: PlaceSearchResult) {
  map.flyTo({ center: [place.lng, place.lat], zoom: place.zoom, pitch: 56 });
  searchResults.classList.add('hidden');
  searchInput.value = place.name;
  searchInput.blur();
}

function getLocalSearchMatches(query: string) {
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
    .slice(0, 8);
  return { q, matchedPresets, matchedZones };
}

function renderSearchDropdown(query: string) {
  const { q, matchedPresets, matchedZones } = getLocalSearchMatches(query);
  const places = q.length >= 2 && latestPlaceQuery === q ? latestPlaceResults : [];

  let html = '';
  if (places.length > 0) {
    html += `<div class="search-group-label">Places, Towns &amp; Peaks</div>`;
    html += places
      .map(
        (pl, i) => `<button class="search-item" data-place="${i}" type="button">
          <span><strong>${escapeSearchHtml(pl.name)}</strong><div class="search-item-meta">${escapeSearchHtml(pl.subtitle)}</div></span>
          <span class="tag">${escapeSearchHtml(pl.kind)}</span>
        </button>`
      )
      .join('');
  } else if (q.length >= 2 && isGeocoding) {
    html += `<div style="padding:10px 12px;font-size:12px;color:#94a3b8">Searching places for "${escapeSearchHtml(query.trim())}"…</div>`;
  }

  if (matchedZones.length > 0) {
    html += `<div class="search-group-label">Aggregated Forecast Zones</div>`;
    html += matchedZones
      .map(
        (fc) => `<button class="search-item" data-zone="${fc.id}" type="button">
          <span><strong>${escapeSearchHtml(fc.zoneName)}</strong><div class="search-item-meta">${escapeSearchHtml(fc.centerName)} · ${escapeSearchHtml(fc.regionLabel)}</div></span>
          <span class="tag" style="color:${DANGER_COLORS[fc.overallDanger]}">${DANGER_LABELS[fc.overallDanger]}</span>
        </button>`
      )
      .join('');
  }

  if (matchedPresets.length > 0) {
    html += `<div class="search-group-label">Featured 3D Mountain Areas</div>`;
    html += matchedPresets
      .map(
        (p, i) => `<button class="search-item" data-preset="${i}" type="button">
          <span><strong>${escapeSearchHtml(p.name)}</strong><div class="search-item-meta">${escapeSearchHtml(p.region)}</div></span>
          <span class="tag">3D View</span>
        </button>`
      )
      .join('');
  }

  searchResults.innerHTML =
    html ||
    `<div style="padding:12px;font-size:12px;color:#94a3b8">No matching places or zones found.</div>`;
  searchResults.classList.remove('hidden');

  searchResults.querySelectorAll<HTMLButtonElement>('[data-place]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const pl = places[Number(btn.dataset.place)];
      if (pl) flyToPlace(pl);
    });
  });

  searchResults.querySelectorAll<HTMLButtonElement>('[data-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = matchedPresets[Number(btn.dataset.preset)];
      map.flyTo({ center: [p.lng, p.lat], zoom: p.zoom, pitch: 58, bearing: p.bearing });
      searchResults.classList.add('hidden');
      searchInput.value = p.name;
      searchInput.blur();
    });
  });

  searchResults.querySelectorAll<HTMLButtonElement>('[data-zone]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const fc = aggregator.getForecast(btn.dataset.zone!);
      if (fc) {
        map.flyTo({ center: fc.centroid, zoom: 11.4, pitch: 56 });
        aggregator.ensureDetail(fc).then(() => scheduleTileRefresh());
        searchInput.value = fc.zoneName;
        searchInput.blur();
      }
      searchResults.classList.add('hidden');
    });
  });
}

function schedulePlaceSearch(rawQuery: string) {
  const q = rawQuery.trim().toLowerCase();
  if (geocodeTimer !== null) {
    clearTimeout(geocodeTimer);
    geocodeTimer = null;
  }
  if (geocodeAbort) {
    geocodeAbort.abort();
    geocodeAbort = null;
  }
  if (q.length < 2) {
    isGeocoding = false;
    latestPlaceResults = [];
    latestPlaceQuery = '';
    renderSearchDropdown(rawQuery);
    return;
  }
  if (latestPlaceQuery === q) {
    renderSearchDropdown(rawQuery);
    return;
  }
  isGeocoding = true;
  renderSearchDropdown(rawQuery);
  geocodeTimer = window.setTimeout(async () => {
    geocodeTimer = null;
    const ac = new AbortController();
    geocodeAbort = ac;
    const c = map.getCenter();
    const results = await searchPlaces(rawQuery, ac.signal, { lat: c.lat, lng: c.lng });
    if (ac.signal.aborted) return;
    isGeocoding = false;
    latestPlaceQuery = q;
    latestPlaceResults = results;
    if (searchInput.value.trim().toLowerCase() === q) {
      renderSearchDropdown(searchInput.value);
    }
  }, 240);
}

searchInput.addEventListener('focus', () => {
  document.body.classList.add('search-focused');
  renderSearchDropdown(searchInput.value);
});
searchInput.addEventListener('blur', () => {
  window.setTimeout(() => {
    if (document.activeElement !== searchInput) {
      document.body.classList.remove('search-focused');
    }
  }, 150);
});
searchInput.addEventListener('input', () => schedulePlaceSearch(searchInput.value));
searchInput.addEventListener('keydown', async (e) => {
  if (e.key !== 'Enter') return;
  e.preventDefault();
  const raw = searchInput.value.trim();
  if (!raw) return;
  const { q, matchedPresets, matchedZones } = getLocalSearchMatches(raw);

  // Prefer already-fetched place results, then exact preset/zone, else geocode immediately
  if (latestPlaceQuery === q && latestPlaceResults.length > 0) {
    flyToPlace(latestPlaceResults[0]);
    return;
  }
  if (matchedPresets.length > 0 && q.length >= 2) {
    const p = matchedPresets[0];
    map.flyTo({ center: [p.lng, p.lat], zoom: p.zoom, pitch: 58, bearing: p.bearing });
    searchResults.classList.add('hidden');
    searchInput.value = p.name;
    searchInput.blur();
    return;
  }
  if (matchedZones.length > 0) {
    const fc = matchedZones[0];
    map.flyTo({ center: fc.centroid, zoom: 11.4, pitch: 56 });
    aggregator.ensureDetail(fc).then(() => scheduleTileRefresh());
    searchResults.classList.add('hidden');
    searchInput.value = fc.zoneName;
    searchInput.blur();
    return;
  }
  // Run immediate geocode on Enter so typing "Silverton" + Enter always flies there
  isGeocoding = true;
  renderSearchDropdown(raw);
  const c = map.getCenter();
  const results = await searchPlaces(raw, undefined, { lat: c.lat, lng: c.lng });
  isGeocoding = false;
  latestPlaceQuery = q;
  latestPlaceResults = results;
  if (results.length > 0) {
    flyToPlace(results[0]);
  } else {
    renderSearchDropdown(raw);
  }
});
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
const arModeBtn = document.getElementById('ar-mode-btn')!;
const arOverlayEl = document.getElementById('ar-overlay')!;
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
  if (terrainExaggeration === 1.0) {
    terrainExaggeration = 1.3;
    terrainBtn.textContent = '3D: 1.3×';
    map.setTerrain({ source: 'terrain-dem', exaggeration: 1.3 });
  } else if (terrainExaggeration === 1.3) {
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
    terrainExaggeration = 1.0;
    terrainBtn.textContent = '3D: 1×';
    terrainBtn.classList.add('active');
    map.setTerrain({ source: 'terrain-dem', exaggeration: 1.0 });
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
  if (routeState.active) {
    closeOfflineMenu();
    sourcesPopover.classList.add('hidden');
    searchResults.classList.add('hidden');
    inspectSeq++;
    inspectorEl.classList.add('hidden');
    selectedMarker?.remove();
    selectedMarker = null;
  }
  tapHintEl.classList.add('hidden');
  refreshRouteUI();
});

const arController = new ArController({
  container: arOverlayEl,
  getMapCenter: () => {
    const c = map.getCenter();
    return { lng: c.lng, lat: c.lat, bearing: map.getBearing() };
  },
  getForecastAt: async (lng, lat) => {
    let fc = aggregator.findForecastAtPoint(lng, lat);
    if (fc && !fc.detailedLoaded) {
      fc = await aggregator.ensureDetail(fc);
    }
    return fc;
  },
  getPlannedRoute: () => routeState.route,
  getSnowobsStations: () => snowobsStationsList,
  onInspectSlope: (lng, lat) => {
    void inspectSlopeAt(lng, lat);
  },
  onExit: () => {
    arModeBtn.classList.remove('active');
  },
});

arModeBtn.addEventListener('click', () => {
  tapHintEl.classList.add('hidden');
  closeOfflineMenu();
  if (arController.isActive()) {
    arController.stop();
  } else {
    arModeBtn.classList.add('active');
    void arController.start();
  }
});

// --- Offline Areas & Auto-Sync Reports (O2: Top-Down Map Framing) ---
const offlineModeBtn = document.getElementById('offline-mode-btn')!;
const offlineBadgeEl = document.getElementById('offline-badge')!;
const offlineFrameOverlay = document.getElementById('offline-frame-overlay')!;
const offlineFrameBox = document.getElementById('offline-frame-box')!;
const offlineFrameTag = document.getElementById('offline-frame-tag')!;
const offlinePanelEl = document.getElementById('offline-panel')!;

let offlineOpen = false;
let offlineDownloading = false;
let offlineSyncing = false;
let offlineProgress: DownloadProgress | null = null;
let offlineAreas: OfflineAreaPack[] = [];
let offlineAutoSync = getAutoSyncEnabled();
let offlinePreviousPitch = 0;

function inBBox(lng: number, lat: number, b: BBox): boolean {
  return lng >= b[0] && lng <= b[2] && lat >= b[1] && lat <= b[3];
}

const offlineCollector: OfflineDataCollector = {
  async collectForBounds(bounds: BBox) {
    const fcs = aggregator.getForecastsInBounds(bounds);
    const detailed = await Promise.all(
      fcs.slice(0, 6).map((fc) => (fc.detailedLoaded ? Promise.resolve(fc) : aggregator.ensureDetail(fc).catch(() => fc)))
    );
    const forecasts = fcs.map((fc) => detailed.find((d) => d.id === fc.id) ?? fc);
    const reportedAvalanches = reportedAvalanchesList.filter((r) => inBBox(r.lng, r.lat, bounds));
    const snowobsStations = snowobsStationsList.filter((s) => inBBox(s.lng, s.lat, bounds));
    return {
      forecasts,
      reportedAvalanches,
      snotelStations: [],
      snowobsStations,
    };
  },
};

function getFramedOfflineBounds(): BBox {
  const rect = offlineFrameBox.getBoundingClientRect();
  const mapRect = map.getContainer().getBoundingClientRect();
  const left = Math.max(0, rect.left - mapRect.left);
  const top = Math.max(0, rect.top - mapRect.top);
  const right = Math.min(mapRect.width, rect.right - mapRect.left);
  const bottom = Math.min(mapRect.height, rect.bottom - mapRect.top);
  if (right <= left + 10 || bottom <= top + 10) {
    const b = map.getBounds();
    return [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()];
  }
  const nw = map.unproject([left, top]);
  const se = map.unproject([right, bottom]);
  return [
    Math.min(nw.lng, se.lng),
    Math.min(nw.lat, se.lat),
    Math.max(nw.lng, se.lng),
    Math.max(nw.lat, se.lat),
  ];
}

function updateOfflineBadge() {
  if (offlineAreas.length === 0) {
    offlineBadgeEl.className = 'status-dot offline-idle';
    return;
  }
  const staleThresholdMs = 24 * 60 * 60 * 1000;
  const anyStale = offlineAreas.some((a) => Date.now() - a.lastSyncedAt > staleThresholdMs);
  offlineBadgeEl.className = `status-dot ${anyStale ? 'offline-stale' : 'offline-synced'}`;
}

function renderOfflinePanel() {
  if (!offlineOpen) return;
  const bounds = getFramedOfflineBounds();
  const est = estimateAreaPack(bounds, true);

  const overlapArea = offlineAreas.find((a) => {
    const ix = Math.max(0, Math.min(bounds[2], a.bounds[2]) - Math.max(bounds[0], a.bounds[0]));
    const iy = Math.max(0, Math.min(bounds[3], a.bounds[3]) - Math.max(bounds[1], a.bounds[1]));
    const frameArea = Math.max(1e-9, (bounds[2] - bounds[0]) * (bounds[3] - bounds[1]));
    return (ix * iy) / frameArea > 0.2;
  });

  offlineFrameTag.textContent = est.tooLarge
    ? `Zoom in · ${est.widthKm.toFixed(0)} × ${est.heightKm.toFixed(0)} km (too large)`
    : overlapArea
      ? `Frame · ${est.widthKm.toFixed(1)} × ${est.heightKm.toFixed(1)} km · Overlaps saved`
      : `Top-down frame · ${est.widthKm.toFixed(1)} × ${est.heightKm.toFixed(1)} km`;

  const midLng = (bounds[0] + bounds[2]) / 2;
  const midLat = (bounds[1] + bounds[3]) / 2;
  const centerFc = aggregator.findForecastAtPoint(midLng, midLat);
  const areaTitle = centerFc ? centerFc.zoneName : `${midLat.toFixed(2)}°, ${midLng.toFixed(2)}°`;
  const isOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;

  const progPct =
    offlineProgress && offlineProgress.total > 0
      ? Math.min(100, Math.round((offlineProgress.completed / offlineProgress.total) * 100))
      : 0;

  offlinePanelEl.innerHTML = `
    <div class="offline-head">
      <div>
        <div class="offline-title">Offline Pack · ${areaTitle}</div>
        <div class="offline-sub">3D DEM terrain + satellite imagery + latest forecasts &amp; avalanche reports</div>
      </div>
      <button id="offline-close-btn" class="close-btn" type="button" aria-label="Close">×</button>
    </div>

    ${
      offlineDownloading && offlineProgress
        ? `
      <div class="offline-progress-wrap">
        <div class="offline-progress-bar"><div class="offline-progress-fill" style="width:${progPct}%"></div></div>
        <div class="offline-progress-text">
          ${offlineProgress.phase === 'dem' ? 'Downloading DEM elevation tiles' : offlineProgress.phase === 'satellite' ? 'Downloading satellite imagery' : 'Collecting latest bulletins & reports'}… ${progPct}% (${formatBytesMb(offlineProgress.sizeBytes)})
        </div>
      </div>`
        : `
      <button id="offline-download-btn" class="offline-dl-btn" type="button" ${est.tooLarge || !isOnline ? 'disabled' : ''}>
        ${!isOnline ? 'Offline — connect to download new area' : est.tooLarge ? 'Zoom in closer to download area' : `Download Framed Area (~${est.totalMb.toFixed(1)} MB)`}
      </button>`
    }

    <div class="offline-list-head">
      <span class="offline-list-label">Saved Areas (${offlineAreas.length})</span>
      ${
        offlineAreas.length > 0
          ? `<button id="offline-sync-all" class="offline-sync-all-btn" type="button" ${offlineSyncing || !isOnline ? 'disabled' : ''}>${offlineSyncing ? 'Syncing…' : '↻ Sync Reports'}</button>`
          : ''
      }
    </div>

    ${
      offlineAreas.length === 0
        ? `<div class="offline-sub" style="margin-bottom:6px">No saved areas yet. Frame your backcountry zone above and download before heading out.</div>`
        : offlineAreas
            .map((a) => {
              const stale = Date.now() - a.lastSyncedAt > 24 * 60 * 60 * 1000;
              return `
                <div class="offline-area-card">
                  <div>
                    <div class="offline-area-name">${a.name} · ${formatBytesMb(a.sizeBytes)}</div>
                    <div class="offline-area-meta">
                      <span class="offline-area-sync ${stale ? 'stale' : 'ok'}">● Synced ${formatTimeAgo(a.lastSyncedAt)}</span>
                      · ${a.forecastCount} zone${a.forecastCount === 1 ? '' : 's'} · ${a.reportCount} reports${a.includeSatellite ? ' · +Sat' : ''}
                    </div>
                  </div>
                  <div class="offline-area-actions">
                    <button class="offline-mini-btn" data-fly="${a.id}" type="button" title="Jump to area">View</button>
                    <button class="offline-mini-btn" data-sync="${a.id}" type="button" ${offlineSyncing || !isOnline ? 'disabled' : ''}>Sync</button>
                    <button class="offline-mini-btn danger" data-del="${a.id}" type="button" aria-label="Delete area">×</button>
                  </div>
                </div>
              `;
            })
            .join('')
    }

    <label class="offline-autosync-row">
      <span>Auto-sync reports for saved areas when online</span>
      <input id="offline-autosync-chk" type="checkbox" ${offlineAutoSync ? 'checked' : ''} />
    </label>
  `;

  offlinePanelEl.querySelector('#offline-close-btn')?.addEventListener('click', () => {
    closeOfflineMenu();
  });

  offlinePanelEl.querySelector('#offline-download-btn')?.addEventListener('click', async () => {
    if (offlineDownloading) return;
    offlineDownloading = true;
    offlineProgress = { phase: 'dem', completed: 0, total: 1, sizeBytes: 0 };
    renderOfflinePanel();
    try {
      await downloadOfflineArea(
        {
          name: areaTitle,
          bounds,
          includeSatellite: true,
          collector: offlineCollector,
        },
        (p) => {
          offlineProgress = p;
          renderOfflinePanel();
        }
      );
      offlineAreas = await getAllOfflineAreas();
      updateOfflineBadge();
      syncOfflineAreasMapLayer();
    } finally {
      offlineDownloading = false;
      offlineProgress = null;
      renderOfflinePanel();
    }
  });

  offlinePanelEl.querySelector('#offline-sync-all')?.addEventListener('click', async () => {
    if (offlineSyncing) return;
    offlineSyncing = true;
    renderOfflinePanel();
    try {
      offlineAreas = await syncAllOfflineAreas(offlineCollector);
      updateOfflineBadge();
    } finally {
      offlineSyncing = false;
      renderOfflinePanel();
    }
  });

  offlinePanelEl.querySelectorAll<HTMLButtonElement>('[data-fly]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const area = offlineAreas.find((x) => x.id === btn.dataset.fly);
      if (!area) return;
      map.fitBounds(
        [
          [area.bounds[0], area.bounds[1]],
          [area.bounds[2], area.bounds[3]],
        ],
        { padding: { top: 110, bottom: 260, left: 30, right: 30 }, pitch: 0, bearing: 0, duration: 700 }
      );
    });
  });

  offlinePanelEl.querySelectorAll<HTMLButtonElement>('[data-sync]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const area = offlineAreas.find((x) => x.id === btn.dataset.sync);
      if (!area || offlineSyncing) return;
      offlineSyncing = true;
      renderOfflinePanel();
      try {
        await syncOfflineAreaReports(area, offlineCollector);
        offlineAreas = await getAllOfflineAreas();
        updateOfflineBadge();
      } finally {
        offlineSyncing = false;
        renderOfflinePanel();
      }
    });
  });

  offlinePanelEl.querySelectorAll<HTMLButtonElement>('[data-del]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.del;
      if (!id) return;
      await deleteOfflineArea(id);
      offlineAreas = await getAllOfflineAreas();
      updateOfflineBadge();
      syncOfflineAreasMapLayer();
      renderOfflinePanel();
    });
  });

  offlinePanelEl.querySelector<HTMLInputElement>('#offline-autosync-chk')?.addEventListener('change', (e) => {
    offlineAutoSync = (e.target as HTMLInputElement).checked;
    setAutoSyncEnabled(offlineAutoSync);
  });
}

const OFFLINE_AREAS_SRC_ID = 'offline-saved-areas-src';
const OFFLINE_AREAS_FILL_ID = 'offline-saved-areas-fill';
const OFFLINE_AREAS_LINE_ID = 'offline-saved-areas-outline';
let offlineAreaMarkers: maplibregl.Marker[] = [];

function clearOfflineAreaMarkers() {
  for (const m of offlineAreaMarkers) m.remove();
  offlineAreaMarkers = [];
}

function syncOfflineAreasMapLayer() {
  clearOfflineAreaMarkers();
  const features: GeoJSON.Feature[] = offlineAreas.map((a) => {
    const [w, s, e, n] = a.bounds;
    return {
      type: 'Feature',
      properties: {
        id: a.id,
        label: `${a.name} · ${formatBytesMb(a.sizeBytes)}`,
      },
      geometry: {
        type: 'Polygon',
        coordinates: [
          [
            [w, s],
            [e, s],
            [e, n],
            [w, n],
            [w, s],
          ],
        ],
      },
    };
  });
  const fc: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features };

  try {
    const existing = map.getSource(OFFLINE_AREAS_SRC_ID) as maplibregl.GeoJSONSource | undefined;
    if (existing) {
      existing.setData(fc);
    } else if (map.getStyle()) {
      map.addSource(OFFLINE_AREAS_SRC_ID, { type: 'geojson', data: fc });
      map.addLayer({
        id: OFFLINE_AREAS_FILL_ID,
        type: 'fill',
        source: OFFLINE_AREAS_SRC_ID,
        paint: {
          'fill-color': '#10b981',
          'fill-opacity': 0.24,
        },
      });
      map.addLayer({
        id: OFFLINE_AREAS_LINE_ID,
        type: 'line',
        source: OFFLINE_AREAS_SRC_ID,
        paint: {
          'line-color': '#34d399',
          'line-width': 3,
        },
      });
    }
    const vis = offlineOpen ? 'visible' : 'none';
    for (const id of [OFFLINE_AREAS_FILL_ID, OFFLINE_AREAS_LINE_ID]) {
      if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', vis);
    }
  } catch {
    // Style not ready yet; will re-sync on next open/move
  }

  if (offlineOpen) {
    for (const a of offlineAreas) {
      const [w, s, e, n] = a.bounds;
      const el = document.createElement('div');
      el.className = 'offline-saved-map-tag';
      el.textContent = `✓ ${a.name} · ${formatBytesMb(a.sizeBytes)}`;
      const marker = new maplibregl.Marker({ element: el, anchor: 'center' })
        .setLngLat([(w + e) / 2, (s + n) / 2])
        .addTo(map);
      offlineAreaMarkers.push(marker);
    }
  }
}

function openOfflineMenu() {
  if (offlineOpen) return;
  offlineOpen = true;
  offlineModeBtn.classList.add('active');
  document.body.classList.add('offline-mode');
  sourcesPopover.classList.add('hidden');
  searchResults.classList.add('hidden');
  if (routeState.active) {
    routeState.active = false;
    routeModeBtn.classList.remove('active');
    routePanelEl.classList.add('hidden');
  }
  inspectSeq++;
  inspectorEl.classList.add('hidden');
  selectedMarker?.remove();
  selectedMarker = null;

  // Always snap map to top-down due North and lock rotation/tilt while in Offline menu
  offlinePreviousPitch = map.getPitch();
  map.setMaxPitch(0);
  map.dragRotate.disable();
  map.touchZoomRotate.disableRotation();
  map.touchPitch.disable();
  map.easeTo({ pitch: 0, bearing: 0, duration: 350 });

  offlineFrameOverlay.classList.remove('hidden');
  offlinePanelEl.classList.remove('hidden');
  syncOfflineAreasMapLayer();
  renderOfflinePanel();
}

function closeOfflineMenu() {
  if (!offlineOpen) return;
  offlineOpen = false;
  offlineModeBtn.classList.remove('active');
  document.body.classList.remove('offline-mode');
  offlineFrameOverlay.classList.add('hidden');
  offlinePanelEl.classList.add('hidden');
  syncOfflineAreasMapLayer();
  map.dragRotate.enable();
  map.touchZoomRotate.enableRotation();
  map.touchPitch.enable();
  map.setMaxPitch(78);
  if (offlinePreviousPitch > 1) {
    map.easeTo({ pitch: offlinePreviousPitch, duration: 350 });
  }
}

offlineModeBtn.addEventListener('click', () => {
  tapHintEl.classList.add('hidden');
  if (offlineOpen) closeOfflineMenu();
  else openOfflineMenu();
});

map.on('move', () => {
  if (offlineOpen && !offlineDownloading) renderOfflinePanel();
});

// Hydrate cached offline payloads on startup + auto-sync saved areas when online
void (async () => {
  offlineAreas = await getAllOfflineAreas();
  updateOfflineBadge();
  const payloads = await getAllOfflinePayloads();
  if (payloads.length > 0) {
    const cachedForecasts = payloads.flatMap((p) => (p.forecasts as any[]) ?? []);
    if (cachedForecasts.length > 0) {
      aggregator.hydrateOfflineForecasts(cachedForecasts);
    }
    if (reportedAvalanchesList.length === 0) {
      const cachedReports = payloads.flatMap((p) => (p.reportedAvalanches as any[]) ?? []);
      if (cachedReports.length > 0) reportedAvalanchesList = cachedReports;
    }
  }
  if (offlineAutoSync && offlineAreas.length > 0 && navigator.onLine !== false) {
    setTimeout(async () => {
      offlineAreas = await syncAllOfflineAreas(offlineCollector);
      updateOfflineBadge();
      if (offlineOpen) renderOfflinePanel();
    }, 6000);
  }
})();

window.addEventListener('online', () => {
  if (offlineAutoSync && offlineAreas.length > 0) {
    void syncAllOfflineAreas(offlineCollector).then((areas) => {
      offlineAreas = areas;
      updateOfflineBadge();
      if (offlineOpen) renderOfflinePanel();
    });
  }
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
let inspectSeq = 0;

async function inspectSlopeAt(lng: number, lat: number) {
  const seq = ++inspectSeq;
  tapHintEl.classList.add('hidden');

  selectedMarker?.remove();
  const pin = document.createElement('div');
  pin.style.cssText =
    'width:14px;height:14px;border-radius:50%;background:#38bdf8;border:2.5px solid #fff;box-shadow:0 0 12px rgba(56,189,248,0.9);';
  selectedMarker = new maplibregl.Marker({ element: pin })
    .setLngLat([lng, lat])
    .addTo(map);

  const terrain = await demCache.sampleAt(lng, lat, 12);
  if (!terrain || seq !== inspectSeq) return;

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
    snowobs: findNearestSnowobs(lat, lng),
    runout: null,
    observations: [],
    nearbyAvalanches: findNearbyReportedAvalanches(lat, lng, reportedAvalanchesList),
  };

  const closeInspector = () => {
    inspectSeq++;
    inspectorEl.classList.add('hidden');
    selectedMarker?.remove();
    selectedMarker = null;
  };

  const openRouteFromHere = (rLng: number, rLat: number) => {
    closeInspector();
    sourcesPopover.classList.add('hidden');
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

  if (seq !== inspectSeq) return;

  renderInspectorPanel(
    inspectorEl,
    baseInspection,
    true,
    closeInspector,
    openRouteFromHere
  );

  // Fetch live Open-Meteo snow/wind, nearest USDA SNOTEL & Snowobs stations, overhead runout path, and NAC observations in parallel
  const stateHint = fc?.regionLabel?.split(',')[0]?.trim();
  const [weather, snotel, snowobs, runout, observations] = await Promise.all([
    fetchSlopeWeather(lat, lng, terrain.aspectDeg),
    fetchNearestSnotel(lat, lng, stateHint),
    findNearestSnowobsAsync(lat, lng),
    inspectRunoutAtPoint(lat, lng, fc),
    fc ? aggregator.getObservations(fc) : Promise.resolve([]),
  ]);
  if (seq !== inspectSeq) return;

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
      snowobs,
      runout,
      observations,
    },
    false,
    closeInspector,
    openRouteFromHere
  );
}

async function openSnotelPopup(feat: maplibregl.MapGeoJSONFeature) {
  if (feat.geometry.type !== 'Point') return;
  const coords = feat.geometry.coordinates as [number, number];
  const props = feat.properties as {
    stationTriplet: string;
    name: string;
    state: string;
    elevationM: number;
  };

  const popup = new maplibregl.Popup({ offset: 12 })
    .setLngLat(coords)
    .setHTML(
      `<div style="font-size:12px">
        <div style="padding-right:38px">
          <div style="font-size:10px;color:#38bdf8;font-weight:700;text-transform:uppercase;letter-spacing:0.06em">Direct USDA SNOTEL Telemetry</div>
          <div style="font-weight:700;margin:2px 0">${props.name} (${props.state})</div>
        </div>
        <div style="color:#94a3b8;font-size:11px">Elev ${props.elevationM} m · Loading live reading…</div>
      </div>`
    )
    .addTo(map);

  const reading = await fetchSnotelReadingByTriplet(
    props.stationTriplet,
    props.name,
    props.state,
    Number(props.elevationM) || 0
  );
  if (!reading) {
    popup.setHTML(
      `<div style="font-size:12px"><div style="padding-right:38px"><strong>${props.name}</strong></div><div style="color:#94a3b8;margin-top:4px">No recent SNOTEL telemetry available.</div></div>`
    );
    return;
  }
  popup.setHTML(
    `<div style="font-size:12px;min-width:210px">
      <div style="padding-right:38px">
        <div style="font-size:10px;color:#38bdf8;font-weight:700;text-transform:uppercase;letter-spacing:0.06em">Direct USDA SNOTEL Telemetry</div>
        <div style="font-weight:700;margin:2px 0">${reading.name} (${reading.state})</div>
      </div>
      <div style="color:#94a3b8;font-size:11px;margin-bottom:6px">Elev ${reading.elevationM} m · ${reading.date}</div>
      <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:6px;text-align:center">
        <div style="background:rgba(2,6,23,0.6);padding:4px 6px;border-radius:6px">
          <div style="font-weight:700">${reading.snowDepthCm !== null ? `${reading.snowDepthCm} cm` : '—'}</div>
          <div style="font-size:9px;color:#94a3b8">Depth</div>
        </div>
        <div style="background:rgba(2,6,23,0.6);padding:4px 6px;border-radius:6px">
          <div style="font-weight:700">${reading.sweMm !== null ? `${reading.sweMm} mm` : '—'}</div>
          <div style="font-size:9px;color:#94a3b8">SWE</div>
        </div>
        <div style="background:rgba(2,6,23,0.6);padding:4px 6px;border-radius:6px">
          <div style="font-weight:700">${reading.tempC !== null ? `${reading.tempC}°C` : '—'}</div>
          <div style="font-size:9px;color:#94a3b8">Temp</div>
        </div>
      </div>
    </div>`
  );
}

function openSnowobsPopup(feat: maplibregl.MapGeoJSONFeature) {
  if (feat.geometry.type !== 'Point') return;
  const coords = feat.geometry.coordinates as [number, number];
  const p = feat.properties as Record<string, unknown>;
  const val = (k: string): number | null => {
    const n = Number(p[k]);
    return p[k] !== null && p[k] !== undefined && p[k] !== '' && Number.isFinite(n)
      ? n
      : null;
  };
  const wind = val('windSpeedKmh');
  const gust = val('windGustKmh');
  const dir = typeof p.windDirectionCardinal === 'string' && p.windDirectionCardinal !== 'null' ? p.windDirectionCardinal : '';
  const depth = val('snowDepthCm');
  const depth24 = val('snowDepth24hCm');
  const temp = val('airTempC');
  const rh = val('relativeHumidity');
  const dt = typeof p.dateTime === 'string' && p.dateTime !== 'null' ? p.dateTime.slice(0, 16).replace('T', ' ') + 'Z' : '';

  new maplibregl.Popup({ offset: 12 })
    .setLngLat(coords)
    .setHTML(
      `<div style="font-size:12px;min-width:220px">
        <div style="padding-right:38px">
          <div style="font-size:10px;color:#10b981;font-weight:700;text-transform:uppercase;letter-spacing:0.06em">Avy / Snowobs Telemetry (${String(p.source || '').toUpperCase()})</div>
          <div style="font-weight:700;margin:2px 0">${String(p.name || 'Station')}</div>
        </div>
        <div style="color:#94a3b8;font-size:11px;margin-bottom:6px">${String(p.centerId || '')} · Elev ${val('elevationM') ?? '—'} m${dt ? ` · ${dt}` : ''}</div>
        <div style="display:grid;grid-template-columns:repeat(2,1fr);gap:6px;text-align:center">
          <div style="background:rgba(2,6,23,0.6);padding:4px 6px;border-radius:6px">
            <div style="font-weight:700">${wind !== null ? `${wind}${gust !== null ? `/${gust}` : ''} km/h ${dir}` : '—'}</div>
            <div style="font-size:9px;color:#94a3b8">Wind / Gust</div>
          </div>
          <div style="background:rgba(2,6,23,0.6);padding:4px 6px;border-radius:6px">
            <div style="font-weight:700">${depth !== null ? `${depth} cm` : '—'}${depth24 !== null ? ` (+${depth24})` : ''}</div>
            <div style="font-size:9px;color:#94a3b8">Snow Depth</div>
          </div>
          <div style="background:rgba(2,6,23,0.6);padding:4px 6px;border-radius:6px">
            <div style="font-weight:700">${temp !== null ? `${temp}°C` : '—'}</div>
            <div style="font-size:9px;color:#94a3b8">Air Temp</div>
          </div>
          <div style="background:rgba(2,6,23,0.6);padding:4px 6px;border-radius:6px">
            <div style="font-weight:700">${rh !== null ? `${rh}%` : '—'}</div>
            <div style="font-size:9px;color:#94a3b8">Humidity</div>
          </div>
        </div>
      </div>`
    )
    .addTo(map);
}

async function openReportedAvalanchePopup(feat: maplibregl.MapGeoJSONFeature) {
  if (feat.geometry.type !== 'Point') return;
  const coords = feat.geometry.coordinates as [number, number];
  const reportId = String(feat.properties?.id ?? '');
  const report = reportedAvalanchesList.find((r) => r.id === reportId);
  if (!report) return;

  const escHtml = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  const renderPopupHtml = (imageUrls: string[], summaryText: string, loadingPhotos: boolean) => `
    <div style="font-family:system-ui,sans-serif;color:#f1f5f9;min-width:220px;max-width:265px">
      <div style="padding-right:38px">
        <div style="display:flex;align-items:center;gap:6px;margin-bottom:3px;flex-wrap:wrap">
          <span style="font-size:10px;font-weight:700;color:#fda4af;text-transform:uppercase">${escHtml(report.sourceLabel)}</span>
          <span style="font-size:10px;color:#94a3b8">${escHtml(report.date ? report.date.slice(0, 10) : '')}</span>
        </div>
        <div style="font-weight:700;font-size:13px;margin-bottom:2px">${escHtml(report.title)}</div>
      </div>
      <div style="font-size:11px;color:#94a3b8;margin-bottom:6px">${escHtml(report.region)} · ${escHtml(report.author)}</div>
      <div style="font-size:11px;color:#e2e8f0;line-height:1.4;margin-bottom:6px">${escHtml(summaryText)}</div>
      ${
        imageUrls.length > 0
          ? `<div style="display:grid;grid-template-columns:repeat(${Math.min(2, imageUrls.length)},1fr);gap:4px;margin-bottom:6px">${imageUrls
              .slice(0, 2)
              .map(
                (u) =>
                  `<a href="${escHtml(report.url)}" target="_blank" rel="noopener"><img src="${escHtml(u)}" alt="${escHtml(report.title)}" style="width:100%;height:74px;object-fit:cover;border-radius:6px;display:block" /></a>`
              )
              .join('')}</div>`
          : loadingPhotos
            ? `<div style="font-size:10px;color:#94a3b8;margin-bottom:6px">Loading ${report.imageCount} photo(s)…</div>`
            : ''
      }
      <div style="display:flex;justify-content:space-between;align-items:center;font-size:10px;color:#94a3b8;border-top:1px solid rgba(148,163,184,0.2);padding-top:5px">
        <span>Approx. location</span>
        <a href="${escHtml(report.url)}" target="_blank" rel="noopener" style="color:#38bdf8;font-weight:600;text-decoration:none">Open report ↗</a>
      </div>
    </div>`;

  const needsDetail =
    (report.source === 'avalanche-canada-min' &&
      report.imageCount > 0 &&
      report.imageUrls.length === 0) ||
    (report.source === 'caic-co' && report.imageUrls.length === 0);

  const popup = new maplibregl.Popup({ closeButton: true, maxWidth: '280px' })
    .setLngLat(coords)
    .setHTML(renderPopupHtml(report.imageUrls, report.summary, needsDetail))
    .addTo(map);

  if (needsDetail) {
    const detail = await fetchMinSubmissionDetail(report);
    popup.setHTML(
      renderPopupHtml(detail.imageUrls, detail.summary || report.summary, false)
    );
  }
}

map.on('click', (e) => {
  if (!routeState.active) {
    const stationLayers = [
      'reported-avalanche-circles',
      'snowobs-circles',
      'snotel-circles',
    ].filter((id) => Boolean(map.getLayer(id)));

    if (stationLayers.length > 0) {
      const pad = 20;
      const nearby = map.queryRenderedFeatures(
        [
          [e.point.x - pad, e.point.y - pad],
          [e.point.x + pad, e.point.y + pad],
        ],
        { layers: stationLayers }
      );
      if (nearby.length > 0) {
        let best = nearby[0];
        let bestDist = Infinity;
        for (const feat of nearby) {
          if (feat.geometry.type !== 'Point') continue;
          const pt = map.project(feat.geometry.coordinates as [number, number]);
          const d = Math.hypot(pt.x - e.point.x, pt.y - e.point.y);
          if (d < bestDist) {
            bestDist = d;
            best = feat;
          }
        }
        const lid = best.layer.id;
        if (lid === 'reported-avalanche-circles') void openReportedAvalanchePopup(best);
        else if (lid === 'snowobs-circles') openSnowobsPopup(best);
        else if (lid === 'snotel-circles') void openSnotelPopup(best);
        return;
      }
    }
  }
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
