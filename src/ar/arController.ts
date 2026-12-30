import { degreesToAspect } from '../sources/geoUtils';
import { getOfflineSatBlob } from '../offline/offlineStore';
import {
  DANGER_COLORS,
  DANGER_LABELS,
  type NormalizedForecast,
  type PlannedRoute,
  type SnowobsStation,
} from '../types';
import { scoreToLevel } from '../terrain/dangerModel';
import {
  buildArStationPins,
  buildArTerrainGrid,
  lookupArHit,
  offsetMetersToLngLat,
  renderArTerrainFrame,
  type ArHitBuffer,
  type ArOverlayMode,
  type ArPose,
  type ArStationPin,
  type ArTerrainGrid,
} from './arEngine';

export interface ArControllerDeps {
  container: HTMLElement;
  getMapCenter: () => { lng: number; lat: number; bearing: number };
  getForecastAt: (lng: number, lat: number) => Promise<NormalizedForecast | null>;
  getPlannedRoute: () => PlannedRoute | null;
  getSnowobsStations: () => SnowobsStation[];
  onInspectSlope: (lng: number, lat: number) => void;
  onExit: () => void;
}

function normalizeDeg(d: number): number {
  return ((d % 360) + 360) % 360;
}

function lerpAngleDeg(prev: number, next: number, alpha: number): number {
  let diff = ((next - prev + 540) % 360) - 180;
  return normalizeDeg(prev + diff * alpha);
}

function lngLatToWorldPx(lng: number, lat: number, zoom: number): { x: number; y: number } {
  const scale = 256 * Math.pow(2, zoom);
  const x = ((lng + 180) / 360) * scale;
  const sinLat = Math.max(-0.9999, Math.min(0.9999, Math.sin((lat * Math.PI) / 180)));
  const y = (0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI)) * scale;
  return { x, y };
}

function worldPxToLngLat(x: number, y: number, zoom: number): { lng: number; lat: number } {
  const scale = 256 * Math.pow(2, zoom);
  const lng = (x / scale) * 360 - 180;
  const n = Math.PI - (2 * Math.PI * y) / scale;
  const lat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  return { lng, lat };
}

export class ArController {
  private deps: ArControllerDeps;
  private active = false;
  private stream: MediaStream | null = null;
  private cameraState: 'idle' | 'starting' | 'ready' | 'failed' = 'idle';
  private rafId: number | null = null;
  private geoWatchId: number | null = null;

  private grid: ArTerrainGrid | null = null;
  private hitBuffer: ArHitBuffer | null = null;
  private stations: ArStationPin[] = [];
  private offscreen: HTMLCanvasElement;

  private useGps = true;
  private viewMode: 'gps' | 'map' | 'clino' = 'gps';
  private clinoSubMode: 'sight' | 'edge' | 'flat' = 'sight';
  private clinoZeroOffsetDeg = 0;
  private clinoLockedDeg: number | null = null;
  private clinoLockedAspect: string | null = null;
  private rawBetaDeg = 90;
  private rawGammaDeg = 0;
  private hasGravity = false;
  private gravX = 0;
  private gravY = 9.81;
  private gravZ = 0;
  private lastDemSlopeDeg: number | null = null;
  private gpsCoords: { lat: number; lng: number } | null = null;
  private gpsError: string | null = null;
  private customMapOrigin: { lat: number; lng: number } | null = null;
  private currentOrigin: { lat: number; lng: number } | null = null;
  private refreshSeq = 0;
  private minimapExpanded = false;
  private minimapCenter: { lat: number; lng: number } | null = null;
  private minimapZoom = 13;
  private minimapDragging = false;
  private minimapMoved = false;
  private minimapSuppressNextClick = false;
  private minimapDragStartX = 0;
  private minimapDragStartY = 0;
  private minimapStartWorldPx: { x: number; y: number } | null = null;
  private minimapPointers = new Map<number, { x: number; y: number }>();
  private minimapPinchStartDist = 0;
  private minimapPinchStartZoom = 13;
  private miniTiles = new Map<string, HTMLImageElement | 'loading' | 'err'>();
  private miniLabelTiles = new Map<string, HTMLImageElement | 'loading' | 'err'>();
  private modeToastTimer: number | null = null;

  private hasLiveOrientation = false;
  private hasAbsoluteOrientation = false;
  private rawHeadingDeg = 0;
  private rawPitchDeg = 4;
  private headingOffsetDeg = 0;
  private opacity = 0.56;
  private overlayMode: ArOverlayMode = 'danger';
  private vFovDeg = 54;

  // Drag-to-aim state (desktop or manual override)
  private dragging = false;
  private dragMoved = false;
  private dragStartX = 0;
  private dragStartY = 0;
  private lastDragX = 0;
  private lastDragY = 0;

  private videoEl!: HTMLVideoElement;
  private canvasEl!: HTMLCanvasElement;
  private hudHeadingEl!: HTMLElement;
  private hudTargetEl!: HTMLElement;
  private hudStatusEl!: HTMLElement;
  private modeSwitchEl!: HTMLElement;
  private modeToastEl!: HTMLElement;
  private minimapWrapEl!: HTMLElement;
  private minimapCanvas!: HTMLCanvasElement;
  private minimapBaseCanvas: HTMLCanvasElement;
  private minimapBaseGrid: ArTerrainGrid | null = null;
  private minimapBaseMode: ArOverlayMode | null = null;
  private bottomHudEl!: HTMLElement;
  private bottomMinimizeBtn!: HTMLButtonElement;
  private arLegendEl!: HTMLElement;
  private crosshairEl!: HTMLElement;
  private clinoStageEl!: HTMLElement;
  private clinoRingEl!: HTMLElement;
  private clinoHorizEl!: HTMLElement;
  private clinoLineEl!: HTMLElement;
  private clinoBubbleWrapEl!: HTMLElement;
  private clinoBubbleEl!: HTMLElement;
  private clinoReadoutEl!: HTMLElement;
  private clinoDegEl!: HTMLElement;
  private clinoBandEl!: HTMLElement;
  private clinoMetaEl!: HTMLElement;
  private clinoDockEl!: HTMLElement;
  private clinoGuideEl!: HTMLElement;
  private clinoHoldBtn!: HTMLButtonElement;
  private arOverlayBodyEl!: HTMLElement;
  private arBottomHeadTitleEl!: HTMLElement;
  private bottomMinimized = false;

  constructor(deps: ArControllerDeps) {
    this.deps = deps;
    this.useGps = this.loadSavedMode();
    this.viewMode = this.useGps ? 'gps' : 'map';
    this.offscreen = document.createElement('canvas');
    this.offscreen.width = 260;
    this.offscreen.height = 150;
    this.minimapBaseCanvas = document.createElement('canvas');
    this.minimapBaseCanvas.width = 160;
    this.minimapBaseCanvas.height = 160;
    this.buildDom();
  }

  private loadSavedMode(): boolean {
    try {
      const saved = window.localStorage?.getItem('avacast_ar_mode');
      if (saved === 'map') return false;
      if (saved === 'gps') return true;
    } catch {
      // ignore storage errors
    }
    return true;
  }

  private saveMode(useGps: boolean) {
    try {
      window.localStorage?.setItem('avacast_ar_mode', useGps ? 'gps' : 'map');
    } catch {
      // ignore storage errors
    }
  }

  private syncModeSwitchUi() {
    this.modeSwitchEl.dataset.active = this.viewMode;
    this.modeSwitchEl.classList.toggle('is-map', this.viewMode === 'map');
    this.modeSwitchEl.querySelectorAll<HTMLButtonElement>('.ar-mode-opt').forEach((btn) => {
      const isActive = btn.dataset.locMode === this.viewMode;
      btn.classList.toggle('active', isActive);
      btn.setAttribute('aria-pressed', String(isActive));
    });
    const isClino = this.viewMode === 'clino';
    if (this.clinoStageEl) this.clinoStageEl.classList.toggle('hidden', !isClino);
    if (this.clinoDockEl) this.clinoDockEl.classList.toggle('hidden', !isClino);
    if (this.arOverlayBodyEl) this.arOverlayBodyEl.classList.toggle('hidden', isClino);
    if (this.crosshairEl) this.crosshairEl.classList.toggle('hidden', isClino);
    if (this.hudTargetEl) this.hudTargetEl.classList.toggle('hidden', isClino);
    if (this.minimapWrapEl && isClino) this.minimapWrapEl.classList.add('hidden');
    if (this.arBottomHeadTitleEl) {
      this.arBottomHeadTitleEl.textContent = isClino ? 'Inclinometer (Offline)' : '3D Overlay';
    }
    if (this.bottomMinimizeBtn) {
      this.bottomMinimizeBtn.classList.toggle('hidden', isClino);
      if (isClino && this.bottomMinimized) {
        this.bottomMinimized = false;
        this.bottomHudEl.classList.remove('minimized');
      }
    }
  }

  private showModeToast(mode: 'gps' | 'map' | 'clino') {
    if (this.modeToastTimer !== null) {
      window.clearTimeout(this.modeToastTimer);
      this.modeToastTimer = null;
    }
    this.modeToastEl.innerHTML =
      mode === 'gps'
        ? '<strong>GPS Mode</strong> — Look through your camera at the terrain around you.'
        : mode === 'map'
          ? '<strong>Map Mode</strong> — Preview remote terrain or inspect your route from any viewpoint.'
          : '<strong>Inclinometer</strong> — 100% offline hardware slope meter for local micro-terrain.';
    this.modeToastEl.classList.toggle('for-map', mode === 'map');
    this.modeToastEl.classList.remove('hidden');
    this.modeToastTimer = window.setTimeout(() => {
      this.modeToastEl.classList.add('hidden');
      this.modeToastTimer = null;
    }, 4000);
  }

  private buildDom() {
    this.deps.container.innerHTML = `
      <video id="ar-video" class="ar-video" autoplay playsinline muted></video>
      <canvas id="ar-canvas" class="ar-canvas"></canvas>

      <div class="ar-top-hud">
        <div class="ar-unified-header glass-card">
          <div class="ar-header-toolbar">
            <div id="ar-mode-toggle" class="ar-mode-switch three-way" data-active="gps" role="group" aria-label="AR mode">
              <div class="ar-mode-thumb" aria-hidden="true"></div>
              <button type="button" data-loc-mode="gps" class="ar-mode-opt active">GPS</button>
              <button type="button" data-loc-mode="map" class="ar-mode-opt">Map</button>
              <button type="button" data-loc-mode="clino" class="ar-mode-opt">Clino</button>
            </div>
            <button id="ar-exit-btn" class="ar-exit-seg" type="button">Exit</button>
          </div>
          <div class="ar-header-subrow">
            <span class="ar-heading-chip">
              <span class="ar-live-dot"></span>
              <span id="ar-hud-heading">N · 000°</span>
            </span>
            <span id="ar-hud-status" class="ar-status-inline">Initializing AR terrain &amp; sensors…</span>
          </div>
        </div>
      </div>

      <div id="ar-mode-toast" class="ar-mode-toast hidden" role="status"></div>

      <div id="ar-minimap-wrap" class="ar-minimap-wrap hidden" title="Tap to expand minimap &amp; move AR viewpoint">
        <div class="ar-minimap-head">
          <span>Drag to pan · Tap to move</span>
          <div class="ar-minimap-head-actions">
            <button id="ar-minimap-zoom-out" class="ar-minimap-zbtn" type="button" aria-label="Zoom out minimap">−</button>
            <button id="ar-minimap-zoom-in" class="ar-minimap-zbtn" type="button" aria-label="Zoom in minimap">+</button>
            <button id="ar-minimap-close" class="close-btn" type="button" aria-label="Collapse minimap">×</button>
          </div>
        </div>
        <div class="ar-minimap-stage">
          <canvas id="ar-minimap" class="ar-minimap-canvas" width="320" height="320"></canvas>
          <div class="ar-minimap-n">N</div>
          <div class="ar-minimap-lbl">Expand ⤢</div>
        </div>
      </div>

      <div id="ar-crosshair" class="ar-crosshair" aria-hidden="true">
        <div class="ar-crosshair-ring"></div>
      </div>
      <div id="ar-hud-target" class="ar-target-pill">Aim at a mountain slope &amp; tap to inspect</div>

      <div id="ar-clino-stage" class="ar-clino-stage hidden">
        <div id="ar-clino-readout" class="ar-clino-readout band-low">
          <div id="ar-clino-deg" class="ar-clino-deg">0°</div>
          <div id="ar-clino-band" class="ar-clino-band">Low Angle (&lt;25°)</div>
          <div id="ar-clino-meta" class="ar-clino-meta">Aspect N 000° · Offline sensor</div>
        </div>
        <div id="ar-clino-ring" class="ar-clino-ring">
          <div id="ar-clino-horiz" class="ar-clino-horiz"></div>
          <div id="ar-clino-line" class="ar-clino-line"></div>
          <div id="ar-clino-bubble-wrap" class="ar-clino-bubble-wrap hidden">
            <div class="ar-clino-bubble-cross-h"></div>
            <div class="ar-clino-bubble-cross-v"></div>
            <div class="ar-clino-bubble-ring r15"><span class="ar-clino-bubble-tag">15°</span></div>
            <div class="ar-clino-bubble-ring r30"><span class="ar-clino-bubble-tag">30°</span></div>
            <div id="ar-clino-bubble" class="ar-clino-bubble band-low"></div>
          </div>
        </div>
      </div>

      <div id="ar-bottom-hud" class="ar-bottom-hud glass-card">
        <div class="ar-bottom-head">
          <span id="ar-bottom-head-title" class="dock-label" style="margin-bottom:0">3D Overlay</span>
          <button id="ar-min-btn" class="mini-btn" type="button" aria-label="Minimize AR controls">Hide ▾</button>
        </div>
        <div id="ar-clino-dock" class="ar-clino-dock hidden">
          <div class="ar-clino-modes" id="ar-clino-modes">
            <button type="button" data-clino-mode="sight" class="active">Camera Sight</button>
            <button type="button" data-clino-mode="edge">Phone Edge</button>
            <button type="button" data-clino-mode="flat">Lay on Skis</button>
          </div>
          <div id="ar-clino-guide" class="ar-clino-guide">Aim at a slope's side profile and tilt phone sideways to align the blue line with the slope.</div>
          <div class="ar-clino-actions">
            <button id="ar-clino-hold-btn" class="ar-clino-hold-btn" type="button">Hold / Lock Angle</button>
            <button id="ar-clino-cal-btn" class="ar-clino-cal-btn" type="button">Zero Cal</button>
          </div>
        </div>
        <div id="ar-overlay-body" class="ar-bottom-body">
          <div class="segmented ar-mode-switcher" id="ar-mode-switcher">
            <button data-ar-mode="danger" class="active" type="button">Danger</button>
            <button data-ar-mode="paths" type="button">Paths</button>
            <button data-ar-mode="slope" type="button">Slope °</button>
            <button data-ar-mode="aspect" type="button">Aspect</button>
            <button data-ar-mode="zones" type="button">Zones</button>
            <button data-ar-mode="off" type="button">Off</button>
          </div>
          <label class="slider-label">
            <span>Opacity</span>
            <input id="ar-opacity-slider" type="range" min="0" max="100" value="56" />
          </label>
          <div class="legend" id="ar-legend-bar">
            <div class="legend-gradient"></div>
            <div class="legend-labels">
              <span>Low</span>
              <span>Mod</span>
              <span>Cons</span>
              <span>High</span>
              <span>Ext</span>
            </div>
          </div>

          <div class="ar-settings-section">
            <div class="ar-settings-head">
              <span class="dock-label" style="margin-bottom:0">AR Settings</span>
            </div>
            <label class="slider-label">
              <span>Align Horizon (<span id="ar-cal-val">0°</span>)</span>
              <input id="ar-cal-slider" type="range" min="-60" max="60" value="0" />
            </label>
          </div>
        </div>
      </div>
    `;

    this.videoEl = this.deps.container.querySelector('#ar-video') as HTMLVideoElement;
    this.canvasEl = this.deps.container.querySelector('#ar-canvas') as HTMLCanvasElement;
    this.hudHeadingEl = this.deps.container.querySelector('#ar-hud-heading') as HTMLElement;
    this.hudTargetEl = this.deps.container.querySelector('#ar-hud-target') as HTMLElement;
    this.hudStatusEl = this.deps.container.querySelector('#ar-hud-status') as HTMLElement;
    this.modeSwitchEl = this.deps.container.querySelector('#ar-mode-toggle') as HTMLElement;
    this.modeToastEl = this.deps.container.querySelector('#ar-mode-toast') as HTMLElement;
    this.minimapWrapEl = this.deps.container.querySelector('#ar-minimap-wrap') as HTMLElement;
    this.minimapCanvas = this.deps.container.querySelector('#ar-minimap') as HTMLCanvasElement;
    this.bottomHudEl = this.deps.container.querySelector('#ar-bottom-hud') as HTMLElement;
    this.bottomMinimizeBtn = this.deps.container.querySelector('#ar-min-btn') as HTMLButtonElement;
    this.arLegendEl = this.deps.container.querySelector('#ar-legend-bar') as HTMLElement;
    this.crosshairEl = this.deps.container.querySelector('#ar-crosshair') as HTMLElement;
    this.clinoStageEl = this.deps.container.querySelector('#ar-clino-stage') as HTMLElement;
    this.clinoRingEl = this.deps.container.querySelector('#ar-clino-ring') as HTMLElement;
    this.clinoHorizEl = this.deps.container.querySelector('#ar-clino-horiz') as HTMLElement;
    this.clinoLineEl = this.deps.container.querySelector('#ar-clino-line') as HTMLElement;
    this.clinoBubbleWrapEl = this.deps.container.querySelector('#ar-clino-bubble-wrap') as HTMLElement;
    this.clinoBubbleEl = this.deps.container.querySelector('#ar-clino-bubble') as HTMLElement;
    this.clinoReadoutEl = this.deps.container.querySelector('#ar-clino-readout') as HTMLElement;
    this.clinoDegEl = this.deps.container.querySelector('#ar-clino-deg') as HTMLElement;
    this.clinoBandEl = this.deps.container.querySelector('#ar-clino-band') as HTMLElement;
    this.clinoMetaEl = this.deps.container.querySelector('#ar-clino-meta') as HTMLElement;
    this.clinoDockEl = this.deps.container.querySelector('#ar-clino-dock') as HTMLElement;
    this.clinoGuideEl = this.deps.container.querySelector('#ar-clino-guide') as HTMLElement;
    this.clinoHoldBtn = this.deps.container.querySelector('#ar-clino-hold-btn') as HTMLButtonElement;
    this.arOverlayBodyEl = this.deps.container.querySelector('#ar-overlay-body') as HTMLElement;
    this.arBottomHeadTitleEl = this.deps.container.querySelector('#ar-bottom-head-title') as HTMLElement;

    this.deps.container
      .querySelector('#ar-exit-btn')
      ?.addEventListener('click', () => this.stop());

    this.modeSwitchEl.querySelectorAll<HTMLButtonElement>('.ar-mode-opt').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextMode = (btn.dataset.locMode as 'gps' | 'map' | 'clino') || 'gps';
        if (nextMode === this.viewMode) {
          this.showModeToast(nextMode);
          return;
        }
        this.viewMode = nextMode;
        if (nextMode === 'gps' || nextMode === 'map') {
          this.useGps = nextMode === 'gps';
          this.saveMode(this.useGps);
          this.minimapExpanded = false;
          this.minimapWrapEl.classList.remove('expanded');
          void this.refreshTerrainOrigin(true);
        } else {
          this.setStatus('Inclinometer active · Sight along slope or lay phone flat on skis');
        }
        this.syncModeSwitchUi();
        this.showModeToast(nextMode);
      });
    });

    this.deps.container
      .querySelectorAll<HTMLButtonElement>('#ar-clino-modes button')
      .forEach((btn) => {
        btn.addEventListener('click', () => {
          const m = (btn.dataset.clinoMode as 'sight' | 'edge' | 'flat') || 'sight';
          this.clinoSubMode = m;
          this.clinoLockedDeg = null;
          this.clinoHoldBtn.classList.remove('locked');
          this.clinoHoldBtn.textContent = 'Hold / Lock Angle';
          this.deps.container
            .querySelectorAll('#ar-clino-modes button')
            .forEach((b) => b.classList.toggle('active', b === btn));
          this.updateClinoGuide();
        });
      });

    this.clinoHoldBtn.addEventListener('click', () => {
      if (this.clinoLockedDeg !== null) {
        this.clinoLockedDeg = null;
        this.clinoLockedAspect = null;
        this.clinoHoldBtn.classList.remove('locked');
        this.clinoHoldBtn.textContent = 'Hold / Lock Angle';
      } else {
        const raw = this.computeCurrentClinoDeg();
        const heading = normalizeDeg(this.rawHeadingDeg + this.headingOffsetDeg);
        this.clinoLockedDeg = raw;
        this.clinoLockedAspect = `${degreesToAspect(heading)} ${String(Math.round(heading)).padStart(3, '0')}°`;
        this.clinoHoldBtn.classList.add('locked');
        this.clinoHoldBtn.textContent = `Locked (${Math.round(raw)}°) · Tap to Resume`;
      }
    });

    this.deps.container.querySelector('#ar-clino-cal-btn')?.addEventListener('click', () => {
      const uncal = this.computeUncalibratedClinoDeg();
      this.clinoZeroOffsetDeg = uncal;
      this.clinoLockedDeg = null;
      this.clinoHoldBtn.classList.remove('locked');
      this.clinoHoldBtn.textContent = 'Hold / Lock Angle';
    });

    this.modeToastEl.addEventListener('click', () => {
      this.modeToastEl.classList.add('hidden');
      if (this.modeToastTimer !== null) {
        window.clearTimeout(this.modeToastTimer);
        this.modeToastTimer = null;
      }
    });

    this.syncModeSwitchUi();

    this.bottomMinimizeBtn.addEventListener('click', () => {
      this.bottomMinimized = !this.bottomMinimized;
      this.bottomHudEl.classList.toggle('minimized', this.bottomMinimized);
      this.bottomMinimizeBtn.textContent = this.bottomMinimized ? 'Layers ▴' : 'Hide ▾';
    });

    this.deps.container
      .querySelector('#ar-minimap-close')
      ?.addEventListener('click', (e) => {
        e.stopPropagation();
        this.minimapExpanded = false;
        this.minimapDragging = false;
        this.minimapWrapEl.classList.remove('expanded');
      });

    this.deps.container
      .querySelector('#ar-minimap-zoom-in')
      ?.addEventListener('pointerdown', (e) => e.stopPropagation());
    this.deps.container
      .querySelector('#ar-minimap-zoom-in')
      ?.addEventListener('click', (e) => {
        e.stopPropagation();
        this.minimapZoom = Math.min(16, Math.round(this.minimapZoom) + 1);
      });

    this.deps.container
      .querySelector('#ar-minimap-zoom-out')
      ?.addEventListener('pointerdown', (e) => e.stopPropagation());
    this.deps.container
      .querySelector('#ar-minimap-zoom-out')
      ?.addEventListener('click', (e) => {
        e.stopPropagation();
        this.minimapZoom = Math.max(6, Math.round(this.minimapZoom) - 1);
      });

    this.minimapWrapEl.addEventListener('click', (e) => {
      e.stopPropagation();
      if (this.minimapSuppressNextClick) {
        this.minimapSuppressNextClick = false;
        return;
      }
      if (!this.minimapExpanded) {
        this.minimapExpanded = true;
        this.minimapZoom = 13;
        if (this.grid) {
          this.minimapCenter = { lat: this.grid.originLat, lng: this.grid.originLng };
        }
        this.minimapWrapEl.classList.add('expanded');
      }
    });

    this.minimapCanvas.addEventListener('pointerdown', (e) => {
      if (!this.minimapExpanded) return;
      e.stopPropagation();
      this.minimapPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      try {
        this.minimapCanvas.setPointerCapture(e.pointerId);
      } catch {
        // ignore synthetic events
      }

      if (this.minimapPointers.size >= 2) {
        // Start two-finger pinch-to-zoom
        const pts = Array.from(this.minimapPointers.values());
        this.minimapPinchStartDist = Math.max(10, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
        this.minimapPinchStartZoom = this.minimapZoom;
        this.minimapDragging = false;
        this.minimapMoved = true;
        return;
      }

      const center =
        this.minimapCenter ??
        (this.grid ? { lat: this.grid.originLat, lng: this.grid.originLng } : null);
      if (!center) return;
      this.minimapCenter = center;
      this.minimapDragging = true;
      this.minimapMoved = false;
      this.minimapDragStartX = e.clientX;
      this.minimapDragStartY = e.clientY;
      this.minimapStartWorldPx = lngLatToWorldPx(center.lng, center.lat, this.minimapZoom);
    });

    this.minimapCanvas.addEventListener('pointermove', (e) => {
      if (!this.minimapExpanded) return;
      if (this.minimapPointers.has(e.pointerId)) {
        this.minimapPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      }
      if (this.minimapPointers.size >= 2 && this.minimapPinchStartDist > 0) {
        e.stopPropagation();
        const pts = Array.from(this.minimapPointers.values());
        const dist = Math.max(10, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
        this.minimapZoom = Math.max(
          6,
          Math.min(16, this.minimapPinchStartZoom + Math.log2(dist / this.minimapPinchStartDist))
        );
        this.minimapMoved = true;
        return;
      }
      if (!this.minimapDragging || !this.minimapStartWorldPx) return;
      e.stopPropagation();
      const dx = e.clientX - this.minimapDragStartX;
      const dy = e.clientY - this.minimapDragStartY;
      if (Math.hypot(dx, dy) > 7) {
        this.minimapMoved = true;
      }
      if (!this.minimapMoved) return;
      const rect = this.minimapCanvas.getBoundingClientRect();
      const scaleX = rect.width > 0 ? this.minimapCanvas.width / rect.width : 1;
      const scaleY = rect.height > 0 ? this.minimapCanvas.height / rect.height : 1;
      const next = worldPxToLngLat(
        this.minimapStartWorldPx.x - dx * scaleX,
        this.minimapStartWorldPx.y - dy * scaleY,
        this.minimapZoom
      );
      this.minimapCenter = {
        lat: Math.max(-80, Math.min(80, next.lat)),
        lng: ((next.lng + 540) % 360) - 180,
      };
    });

    const finishMinimapPointer = (e: PointerEvent, allowTapSelect: boolean) => {
      this.minimapPointers.delete(e.pointerId);
      if (this.minimapPointers.size > 0) {
        // Still holding another finger after pinch
        this.minimapPinchStartDist = 0;
        this.minimapDragging = false;
        this.minimapMoved = true;
        return;
      }
      if (this.minimapPinchStartDist > 0) {
        this.minimapPinchStartDist = 0;
        this.minimapDragging = false;
        this.minimapMoved = false;
        return;
      }
      if (!this.minimapDragging) return;
      e.stopPropagation();
      const wasMoved = this.minimapMoved;
      this.minimapDragging = false;
      this.minimapStartWorldPx = null;
      if (!allowTapSelect || wasMoved || !this.minimapExpanded || !this.minimapCenter) return;

      const rect = this.minimapCanvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const scaleX = this.minimapCanvas.width / rect.width;
      const scaleY = this.minimapCanvas.height / rect.height;
      const localX = (e.clientX - rect.left) * scaleX;
      const localY = (e.clientY - rect.top) * scaleY;
      const centerPx = lngLatToWorldPx(
        this.minimapCenter.lng,
        this.minimapCenter.lat,
        this.minimapZoom
      );
      const picked = worldPxToLngLat(
        centerPx.x - this.minimapCanvas.width * 0.5 + localX,
        centerPx.y - this.minimapCanvas.height * 0.5 + localY,
        this.minimapZoom
      );
      this.customMapOrigin = {
        lat: Math.max(-80, Math.min(80, picked.lat)),
        lng: ((picked.lng + 540) % 360) - 180,
      };
      this.minimapSuppressNextClick = true;
      void this.refreshTerrainOrigin(true);
    };

    this.minimapCanvas.addEventListener('pointerup', (e) => finishMinimapPointer(e, true));
    this.minimapCanvas.addEventListener('pointercancel', (e) => finishMinimapPointer(e, false));
    this.minimapCanvas.addEventListener(
      'wheel',
      (e) => {
        if (!this.minimapExpanded) return;
        e.preventDefault();
        e.stopPropagation();
        this.minimapZoom = Math.max(6, Math.min(16, this.minimapZoom + (e.deltaY < 0 ? 0.6 : -0.6)));
      },
      { passive: false }
    );

    this.deps.container
      .querySelectorAll<HTMLButtonElement>('#ar-mode-switcher button')
      .forEach((btn) => {
        btn.addEventListener('click', () => {
          const mode = btn.dataset.arMode as ArOverlayMode;
          this.overlayMode = mode;
          this.deps.container
            .querySelectorAll('#ar-mode-switcher button')
            .forEach((b) => b.classList.toggle('active', b === btn));
          this.updateArLegend();
        });
      });

    const opacitySlider = this.deps.container.querySelector(
      '#ar-opacity-slider'
    ) as HTMLInputElement;
    opacitySlider.addEventListener('input', () => {
      this.opacity = Number(opacitySlider.value) / 100;
    });

    const calSlider = this.deps.container.querySelector('#ar-cal-slider') as HTMLInputElement;
    const calVal = this.deps.container.querySelector('#ar-cal-val') as HTMLElement;
    calSlider.addEventListener('input', () => {
      this.headingOffsetDeg = Number(calSlider.value);
      calVal.textContent = `${this.headingOffsetDeg > 0 ? '+' : ''}${this.headingOffsetDeg}°`;
    });

    // Tap to inspect slope, drag to pan/tilt manually
    this.canvasEl.addEventListener('pointerdown', (e) => {
      this.dragging = true;
      this.dragMoved = false;
      this.dragStartX = e.clientX;
      this.dragStartY = e.clientY;
      this.lastDragX = e.clientX;
      this.lastDragY = e.clientY;
      this.canvasEl.setPointerCapture(e.pointerId);
    });

    this.canvasEl.addEventListener('pointermove', (e) => {
      if (!this.dragging) return;
      const dx = e.clientX - this.lastDragX;
      const dy = e.clientY - this.lastDragY;
      this.lastDragX = e.clientX;
      this.lastDragY = e.clientY;
      if (Math.hypot(e.clientX - this.dragStartX, e.clientY - this.dragStartY) > 8) {
        this.dragMoved = true;
      }
      if (this.dragMoved) {
        this.rawHeadingDeg = normalizeDeg(this.rawHeadingDeg - dx * 0.22);
        this.rawPitchDeg = Math.max(-45, Math.min(55, this.rawPitchDeg + dy * 0.18));
      }
    });

    this.canvasEl.addEventListener('pointerup', (e) => {
      if (!this.dragging) return;
      this.dragging = false;
      if (!this.dragMoved) {
        const rect = this.canvasEl.getBoundingClientRect();
        const nx = (e.clientX - rect.left) / Math.max(1, rect.width);
        const ny = (e.clientY - rect.top) / Math.max(1, rect.height);
        this.inspectAtNormalized(nx, ny);
      }
    });
  }

  private updateArLegend() {
    if (!this.arLegendEl) return;
    if (this.overlayMode === 'off') {
      this.arLegendEl.classList.add('hidden');
      return;
    }
    this.arLegendEl.classList.remove('hidden');
    if (this.overlayMode === 'paths') {
      this.arLegendEl.innerHTML = `
        <div class="legend-gradient" style="background:linear-gradient(90deg, #06b6d4 0%, #06b6d4 33%, #a855f7 34%, #a855f7 66%, #e11d48 67%, #e11d48 100%)"></div>
        <div class="legend-labels">
          <span style="color:#22d3ee">Runout α≥16°</span>
          <span style="color:#c084fc">Track / Gully</span>
          <span style="color:#fb7185">Start ≥30°</span>
        </div>
      `;
    } else if (this.overlayMode === 'slope') {
      this.arLegendEl.innerHTML = `
        <div class="legend-gradient" style="background:linear-gradient(90deg, #eab308 0%, #f97316 35%, #ef4444 70%, #a855f7 100%)"></div>
        <div class="legend-labels">
          <span>27°</span>
          <span>32°</span>
          <span>38°</span>
          <span>45°+</span>
        </div>
      `;
    } else if (this.overlayMode === 'aspect') {
      this.arLegendEl.innerHTML = `
        <div class="legend-gradient" style="background:linear-gradient(90deg, #38bdf8 0%, #22c55e 25%, #f97316 50%, #a855f7 75%, #38bdf8 100%)"></div>
        <div class="legend-labels">
          <span>N</span>
          <span>E</span>
          <span>S</span>
          <span>W</span>
          <span>N</span>
        </div>
      `;
    } else {
      this.arLegendEl.innerHTML = `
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

  private inspectAtNormalized(normX: number, normY: number) {
    if (!this.grid || !this.hitBuffer) return;
    const hit = lookupArHit(this.grid, this.hitBuffer, normX, normY);
    if (!hit) {
      this.hudTargetEl.textContent = 'Tapped sky — tap on a mountainside slope to inspect';
      return;
    }
    this.deps.onInspectSlope(hit.lng, hit.lat);
  }

  private handleOrientation = (ev: DeviceOrientationEvent) => {
    if (!this.active || this.dragging) return;
    const webkitHeading = (ev as DeviceOrientationEvent & { webkitCompassHeading?: number })
      .webkitCompassHeading;
    const isAbsolute =
      ev.type === 'deviceorientationabsolute' ||
      ev.absolute === true ||
      (typeof webkitHeading === 'number' && Number.isFinite(webkitHeading));

    if (isAbsolute) {
      this.hasAbsoluteOrientation = true;
    } else if (this.hasAbsoluteOrientation) {
      // Android fires both deviceorientationabsolute (true compass) and deviceorientation
      // (relative gyro); ignore relative events once absolute compass events arrive.
      return;
    }

    let heading: number | null = null;
    let pitch: number | null = null;

    if (
      typeof ev.alpha === 'number' &&
      Number.isFinite(ev.alpha) &&
      typeof ev.beta === 'number' &&
      Number.isFinite(ev.beta) &&
      typeof ev.gamma === 'number' &&
      Number.isFinite(ev.gamma)
    ) {
      // Project rear-camera forward axis (0, 0, -1) into ENU world frame via Z-X'-Y'' matrix
      // to avoid Euler alpha gimbal-lock flips when holding the phone upright (beta ≈ 90°).
      const deg2rad = Math.PI / 180;
      this.rawBetaDeg = ev.beta;
      this.rawGammaDeg = ev.gamma;
      const a = ev.alpha * deg2rad;
      const b = ev.beta * deg2rad;
      const g = ev.gamma * deg2rad;
      const cA = Math.cos(a);
      const sA = Math.sin(a);
      const cB = Math.cos(b);
      const sB = Math.sin(b);
      const cG = Math.cos(g);
      const sG = Math.sin(g);

      const east = -cA * sG - sA * sB * cG;
      const north = -sA * sG + cA * sB * cG;
      const up = Math.max(-1, Math.min(1, -cB * cG));

      if (Math.hypot(east, north) > 0.15) {
        heading = normalizeDeg((Math.atan2(east, north) * 180) / Math.PI);
      }
      pitch = Math.max(-45, Math.min(55, (Math.asin(up) * 180) / Math.PI));
    }

    if (typeof webkitHeading === 'number' && Number.isFinite(webkitHeading)) {
      heading = normalizeDeg(webkitHeading);
    }

    const wasLive = this.hasLiveOrientation;
    if (heading !== null) {
      if (!wasLive) {
        this.rawHeadingDeg = heading;
        this.hasLiveOrientation = true;
      } else {
        const diff = ((heading - this.rawHeadingDeg + 540) % 360) - 180;
        if (Math.abs(diff) >= 0.45) {
          const alpha = Math.abs(diff) > 10 ? 0.24 : 0.1;
          this.rawHeadingDeg = lerpAngleDeg(this.rawHeadingDeg, heading, alpha);
        }
      }
    }
    if (pitch !== null) {
      if (!wasLive) {
        this.rawPitchDeg = pitch;
      } else {
        const pDiff = pitch - this.rawPitchDeg;
        if (Math.abs(pDiff) >= 0.3) {
          const pAlpha = Math.abs(pDiff) > 8 ? 0.24 : 0.12;
          this.rawPitchDeg = this.rawPitchDeg + pDiff * pAlpha;
        }
      }
    }
  };

  public isActive(): boolean {
    return this.active;
  }

  public async start(): Promise<void> {
    if (this.active) return;
    this.active = true;
    this.cameraState = 'starting';
    this.grid = null;
    this.hitBuffer = null;
    this.useGps = this.loadSavedMode();
    this.viewMode = this.useGps ? 'gps' : 'map';
    this.syncModeSwitchUi();
    this.hasLiveOrientation = false;
    this.hasAbsoluteOrientation = false;
    this.gpsError = null;
    this.customMapOrigin = null;
    this.currentOrigin = null;
    this.minimapExpanded = false;
    this.minimapWrapEl.classList.remove('expanded');
    this.modeToastEl.classList.add('hidden');
    const center = this.deps.getMapCenter();
    this.rawHeadingDeg = normalizeDeg(center.bearing);
    this.rawPitchDeg = 4;

    this.deps.container.classList.remove('hidden');
    this.resizeCanvas();
    window.addEventListener('resize', this.resizeCanvas);

    // Start 60 FPS render loop immediately so camera & HUD respond right away
    const loop = () => {
      if (!this.active) return;
      this.renderFrame();
      this.rafId = requestAnimationFrame(loop);
    };
    this.rafId = requestAnimationFrame(loop);

    // 1. Start orientation listeners immediately
    try {
      const doe = DeviceOrientationEvent as unknown as {
        requestPermission?: () => Promise<'granted' | 'denied'>;
      };
      if (typeof doe?.requestPermission === 'function') {
        await doe.requestPermission().catch(() => 'denied');
      }
    } catch {
      // ignore
    }
    window.addEventListener('deviceorientationabsolute', this.handleOrientation as EventListener);
    window.addEventListener('deviceorientation', this.handleOrientation);
    try {
      const dme = window.DeviceMotionEvent as unknown as {
        requestPermission?: () => Promise<'granted' | 'denied'>;
      };
      if (typeof dme?.requestPermission === 'function') {
        await dme.requestPermission().catch(() => 'denied');
      }
    } catch {
      // ignore
    }
    window.addEventListener('devicemotion', this.handleMotion);

    // 2. Start rear camera in parallel (graceful fallback if unavailable on desktop)
    const camPromise = (async () => {
      try {
        if (navigator.mediaDevices?.getUserMedia) {
          this.stream = await navigator.mediaDevices.getUserMedia({
            video: {
              facingMode: { ideal: 'environment' },
              width: { ideal: 1280 },
              height: { ideal: 720 },
            },
            audio: false,
          });
          if (!this.active) {
            this.stream.getTracks().forEach((t) => t.stop());
            this.stream = null;
            return;
          }
          this.videoEl.srcObject = this.stream;
          await this.videoEl.play().catch(() => undefined);
          this.videoEl.classList.remove('ar-video-fallback');
          this.cameraState = 'ready';
        } else {
          this.videoEl.classList.add('ar-video-fallback');
          this.cameraState = 'failed';
        }
      } catch {
        this.videoEl.classList.add('ar-video-fallback');
        this.cameraState = 'failed';
      }
    })();

    // 3. Start GPS watch without silently flipping the user's selected mode
    if (navigator.geolocation) {
      this.geoWatchId = navigator.geolocation.watchPosition(
        (pos) => {
          const hadFix = this.gpsCoords !== null;
          this.gpsError = null;
          this.gpsCoords = {
            lat: pos.coords.latitude,
            lng: pos.coords.longitude,
          };
          if (this.useGps) {
            void this.refreshTerrainOrigin(!hadFix);
          }
        },
        (err) => {
          this.gpsError =
            err?.code === 1
              ? 'GPS permission denied — switch to Map mode to preview terrain'
              : 'Waiting for GPS signal — or switch to Map mode';
          if (this.useGps && !this.gpsCoords) {
            this.setStatus(this.gpsError);
          }
        },
        { enableHighAccuracy: true, maximumAge: 5000, timeout: 12000 }
      );
    } else {
      this.gpsError = 'GPS unavailable — switch to Map mode to preview terrain';
    }

    await camPromise;
    if (!this.active) return;
    await this.refreshTerrainOrigin(true);
  }

  private async refreshTerrainOrigin(force = false) {
    if (this.useGps && !this.gpsCoords) {
      this.setStatus(this.gpsError ?? 'Acquiring live GPS fix…');
      return;
    }

    const center = this.deps.getMapCenter();
    const target =
      this.useGps && this.gpsCoords
        ? this.gpsCoords
        : this.customMapOrigin ?? { lat: center.lat, lng: center.lng };

    // Avoid rebuilding if moved < 120m
    if (
      !force &&
      this.currentOrigin &&
      Math.hypot(
        (target.lat - this.currentOrigin.lat) * 111000,
        (target.lng - this.currentOrigin.lng) * 85000
      ) < 120 &&
      this.grid
    ) {
      return;
    }

    const seq = ++this.refreshSeq;
    this.currentOrigin = target;
    const modeLabel = this.useGps ? 'Live GPS' : 'Map Mode';
    this.setStatus(`Loading 3D DEM terrain for ${modeLabel}…`);

    const fc = await this.deps.getForecastAt(target.lng, target.lat);
    const grid = await buildArTerrainGrid(target.lat, target.lng, fc);
    if (!this.active || seq !== this.refreshSeq) return;
    this.grid = grid;
    this.stations = buildArStationPins(
      target.lat,
      target.lng,
      this.deps.getSnowobsStations()
    );

    if (grid) {
      const zoneNote = fc ? `${fc.zoneName} (${fc.centerName})` : 'DEM Terrain Only';
      const camNote = this.useGps && this.stream ? '' : ' · Drag to look around';
      this.setStatus(`${modeLabel} · ${zoneNote}${camNote}`);
    } else {
      this.setStatus('Unable to load DEM tiles for this location');
    }
  }

  private setStatus(msg: string) {
    this.hudStatusEl.textContent = msg;
  }

  private resizeCanvas = () => {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = window.innerWidth;
    const h = window.innerHeight;
    this.canvasEl.width = Math.round(w * dpr);
    this.canvasEl.height = Math.round(h * dpr);
    this.canvasEl.style.width = `${w}px`;
    this.canvasEl.style.height = `${h}px`;

    // Match offscreen raymarch buffer to screen aspect ratio (~42k pixels) for crisp portrait & landscape AR
    const aspect = Math.max(0.35, Math.min(2.8, w / Math.max(1, h)));
    const targetPx = 42000;
    const rows = Math.max(120, Math.min(320, Math.round(Math.sqrt(targetPx / aspect))));
    const cols = Math.max(120, Math.min(320, Math.round(rows * aspect)));
    if (this.offscreen.width !== cols || this.offscreen.height !== rows) {
      this.offscreen.width = cols;
      this.offscreen.height = rows;
    }
  };

  private renderFrame() {
    const pose: ArPose = {
      headingDeg: normalizeDeg(this.rawHeadingDeg + this.headingOffsetDeg),
      pitchDeg: this.rawPitchDeg,
      vFovDeg: this.vFovDeg,
    };

    const cardinal = degreesToAspect(pose.headingDeg);
    const hStr = String(Math.round(pose.headingDeg)).padStart(3, '0');
    this.hudHeadingEl.textContent = `${cardinal} · ${hStr}°`;

    const ctx = this.canvasEl.getContext('2d');
    if (!ctx) return;

    if (this.viewMode === 'clino') {
      const useCam = this.clinoSubMode === 'sight' && Boolean(this.stream);
      this.videoEl.style.opacity = useCam ? '1' : '0';
      ctx.clearRect(0, 0, this.canvasEl.width, this.canvasEl.height);
      if (!useCam) {
        ctx.fillStyle = '#0b1120';
        ctx.fillRect(0, 0, this.canvasEl.width, this.canvasEl.height);
      }
      const deg = this.clinoLockedDeg !== null ? this.clinoLockedDeg : this.computeCurrentClinoDeg();
      const rounded = Math.round(deg);
      const band =
        rounded < 25
          ? { cls: 'band-low', label: 'Low Angle (<25°)' }
          : rounded < 30
            ? { cls: 'band-caution', label: 'Caution (25°–29°)' }
            : rounded <= 45
              ? { cls: 'band-prime', label: 'Prime Slab Zone (30°–45°)' }
              : { cls: 'band-extreme', label: 'Extreme / Sluffing (>45°)' };
      this.clinoReadoutEl.className = `ar-clino-readout ${band.cls}`;
      this.clinoDegEl.textContent = `${rounded}°`;
      this.clinoBandEl.textContent = this.clinoLockedDeg !== null ? `LOCKED · ${band.label}` : band.label;
      const aspLabel = this.clinoLockedAspect ?? `${cardinal} ${hStr}°`;
      const demNote = this.lastDemSlopeDeg !== null ? ` · DEM ${Math.round(this.lastDemSlopeDeg)}°` : '';
      this.clinoMetaEl.textContent = `Aspect ${aspLabel}${demNote}`;
      const isBubble = this.clinoSubMode === 'flat';
      this.clinoStageEl.classList.toggle('is-bubble', isBubble);
      this.clinoRingEl.classList.toggle('is-bubble', isBubble);
      this.clinoBubbleWrapEl.classList.toggle('hidden', !isBubble);
      this.clinoHorizEl.classList.toggle('hidden', isBubble);
      this.clinoLineEl.classList.toggle('hidden', isBubble);

      if (isBubble) {
        // 2D bullseye spirit level: bubble floats uphill along (gravX, -gravY) in screen coords
        const maxR = Math.max(40, this.clinoRingEl.clientWidth * 0.5 - 22);
        const frac = Math.min(1, deg / 45);
        let dirX = 0;
        let dirY = -1;
        if (this.hasGravity) {
          const xyMag = Math.hypot(this.gravX, this.gravY);
          if (xyMag > 0.15) {
            dirX = this.gravX / xyMag;
            dirY = -this.gravY / xyMag;
          }
        }
        const bx = dirX * frac * maxR;
        const by = dirY * frac * maxR;
        this.clinoBubbleEl.className = `ar-clino-bubble ${band.cls}`;
        this.clinoBubbleEl.style.transform = `translate(${bx.toFixed(1)}px, ${by.toFixed(1)}px)`;
      } else if (this.clinoSubMode === 'sight') {
        // Keep cyan sight bar fixed across the phone screen so you tilt sideways to match the slope;
        // counter-rotate the dashed horizon line so it stays physically level with the real horizon.
        const signedRoll = this.computeCameraSightSignedRollDeg();
        this.clinoLineEl.style.transform = 'rotate(0deg)';
        this.clinoHorizEl.style.transform = `rotate(${signedRoll.toFixed(1)}deg)`;
      } else {
        this.clinoHorizEl.style.transform = 'rotate(0deg)';
        this.clinoLineEl.style.transform = `rotate(${(-deg).toFixed(1)}deg)`;
      }
      return;
    }

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const isMapView = this.viewMode === 'map';
    const showMapBackdrop = isMapView || this.cameraState === 'failed';
    this.videoEl.style.opacity = showMapBackdrop ? '0' : '1';
    this.minimapWrapEl.classList.toggle('hidden', !isMapView);

    if (!this.grid) {
      ctx.clearRect(0, 0, this.canvasEl.width, this.canvasEl.height);
      return;
    }

    const route = this.deps.getPlannedRoute();
    this.hitBuffer = renderArTerrainFrame(
      ctx,
      this.offscreen,
      this.grid,
      pose,
      this.opacity,
      this.overlayMode,
      route,
      this.stations,
      dpr,
      showMapBackdrop
    );

    if (isMapView) {
      this.renderMinimap(this.grid, pose, route);
    }

    // Update live center-crosshair slope readout
    const centerHit = lookupArHit(this.grid, this.hitBuffer, 0.5, 0.5);
    if (centerHit) {
      this.lastDemSlopeDeg = centerHit.slopeDeg;
      const lvl = scoreToLevel(centerHit.dangerScore);
      const color = DANGER_COLORS[lvl];
      const distStr =
        centerHit.distanceM >= 1000
          ? `${(centerHit.distanceM / 1000).toFixed(1)} km`
          : `${Math.round(centerHit.distanceM)} m`;
      const asp = degreesToAspect(centerHit.aspectDeg);
      this.hudTargetEl.innerHTML = `<span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${color};margin-right:6px"></span><strong>${centerHit.dangerScore.toFixed(
        1
      )}/5 ${DANGER_LABELS[lvl]}</strong> · <strong>Slope ${Math.round(
        centerHit.slopeDeg
      )}°</strong> (${asp}) · ${Math.round(centerHit.elevationM)} m · ${distStr}`;
    } else {
      this.hudTargetEl.textContent = 'Sky · Aim down at a slope & tap to inspect';
    }
  }

  private renderMinimap(
    grid: ArTerrainGrid,
    pose: ArPose,
    route: PlannedRoute | null
  ) {
    const mc = this.minimapCanvas;
    const ctx = mc.getContext('2d');
    if (!ctx) return;

    // Cache top-down satellite + active overlay bitmap when grid or mode changes
    if (this.minimapBaseGrid !== grid || this.minimapBaseMode !== this.overlayMode) {
      const sz = grid.size;
      this.minimapBaseCanvas.width = sz;
      this.minimapBaseCanvas.height = sz;
      const bctx = this.minimapBaseCanvas.getContext('2d');
      if (bctx) {
        const img = bctx.createImageData(sz, sz);
        const out = img.data;
        const overlayBuf =
          this.overlayMode === 'paths'
            ? grid.pathsRgba
            : this.overlayMode === 'slope'
              ? grid.slopeRgba
              : this.overlayMode === 'aspect'
                ? grid.aspectRgba
                : this.overlayMode === 'zones'
                  ? grid.zonesRgba
                  : this.overlayMode === 'danger'
                    ? grid.rgba
                    : null;
        for (let i = 0; i < sz * sz; i++) {
          const sp = i * 3;
          const op = i * 4;
          let r = grid.satRgb[sp];
          let g = grid.satRgb[sp + 1];
          let b = grid.satRgb[sp + 2];
          if (overlayBuf) {
            const a = (overlayBuf[op + 3] / 255) * 0.48;
            r = Math.round(r * (1 - a) + overlayBuf[op] * a);
            g = Math.round(g * (1 - a) + overlayBuf[op + 1] * a);
            b = Math.round(b * (1 - a) + overlayBuf[op + 2] * a);
          }
          out[op] = r;
          out[op + 1] = g;
          out[op + 2] = b;
          out[op + 3] = 255;
        }
        bctx.putImageData(img, 0, 0);
      }
      this.minimapBaseGrid = grid;
      this.minimapBaseMode = this.overlayMode;
    }

    const targetW = this.minimapExpanded ? 440 : 224;
    const targetH = this.minimapExpanded ? 330 : 224;
    if (mc.width !== targetW || mc.height !== targetH) {
      mc.width = targetW;
      mc.height = targetH;
    }

    const w = mc.width;
    const h = mc.height;
    ctx.clearRect(0, 0, w, h);

    if (this.minimapExpanded) {
      const center = this.minimapCenter ?? { lat: grid.originLat, lng: grid.originLng };
      const z = this.minimapZoom;
      const tileZ = Math.max(6, Math.min(15, Math.floor(z)));
      const tileScale = Math.pow(2, z - tileZ);
      const tilePx = 256 * tileScale;
      const centerPx = lngLatToWorldPx(center.lng, center.lat, z);
      const tlX = centerPx.x - w * 0.5;
      const tlY = centerPx.y - h * 0.5;
      const maxTile = Math.pow(2, tileZ);
      const minTx = Math.floor(tlX / tilePx);
      const maxTx = Math.floor((tlX + w) / tilePx);
      const minTy = Math.max(0, Math.floor(tlY / tilePx));
      const maxTy = Math.min(maxTile - 1, Math.floor((tlY + h) / tilePx));

      ctx.fillStyle = '#0f172a';
      ctx.fillRect(0, 0, w, h);

      for (let ty = minTy; ty <= maxTy; ty++) {
        for (let tx = minTx; tx <= maxTx; tx++) {
          const wrapTx = ((tx % maxTile) + maxTile) % maxTile;
          const key = `${tileZ}/${ty}/${wrapTx}`;
          let entry = this.miniTiles.get(key);
          if (!entry) {
            if (this.miniTiles.size > 140) {
              const firstKey = this.miniTiles.keys().next().value;
              if (firstKey) this.miniTiles.delete(firstKey);
            }
            this.miniTiles.set(key, 'loading');
            void (async () => {
              const cached = await getOfflineSatBlob(`${tileZ}/${wrapTx}/${ty}`);
              const img = new Image();
              img.crossOrigin = 'anonymous';
              img.onload = () => this.miniTiles.set(key, img);
              img.onerror = () => this.miniTiles.set(key, 'err');
              if (cached) {
                img.src = URL.createObjectURL(cached);
              } else {
                img.src = `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${tileZ}/${ty}/${wrapTx}`;
              }
            })();
            entry = 'loading';
          }
          if (entry instanceof HTMLImageElement) {
            ctx.drawImage(
              entry,
              Math.round(tx * tilePx - tlX),
              Math.round(ty * tilePx - tlY),
              Math.ceil(tilePx),
              Math.ceil(tilePx)
            );
          }
        }
      }

      // Drape current terrain grid overlay at its exact Mercator bounds
      const nw = offsetMetersToLngLat(grid.originLat, grid.originLng, -grid.radiusM, grid.radiusM);
      const se = offsetMetersToLngLat(grid.originLat, grid.originLng, grid.radiusM, -grid.radiusM);
      const nwPx = lngLatToWorldPx(nw.lng, nw.lat, z);
      const sePx = lngLatToWorldPx(se.lng, se.lat, z);
      ctx.save();
      ctx.globalAlpha = 0.78;
      ctx.drawImage(
        this.minimapBaseCanvas,
        nwPx.x - tlX,
        nwPx.y - tlY,
        sePx.x - nwPx.x,
        sePx.y - nwPx.y
      );
      ctx.restore();

      // Overlay Esri place, peak, and road reference labels on top of terrain
      for (let ty = minTy; ty <= maxTy; ty++) {
        for (let tx = minTx; tx <= maxTx; tx++) {
          const wrapTx = ((tx % maxTile) + maxTile) % maxTile;
          const lKey = `${tileZ}/${ty}/${wrapTx}`;
          let lEntry = this.miniLabelTiles.get(lKey);
          if (!lEntry) {
            if (this.miniLabelTiles.size > 140) {
              const firstKey = this.miniLabelTiles.keys().next().value;
              if (firstKey) this.miniLabelTiles.delete(firstKey);
            }
            this.miniLabelTiles.set(lKey, 'loading');
            const img = new Image();
            img.crossOrigin = 'anonymous';
            img.onload = () => this.miniLabelTiles.set(lKey, img);
            img.onerror = () => this.miniLabelTiles.set(lKey, 'err');
            img.src = `https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/${tileZ}/${ty}/${wrapTx}`;
            lEntry = 'loading';
          }
          if (lEntry instanceof HTMLImageElement) {
            ctx.drawImage(
              lEntry,
              Math.round(tx * tilePx - tlX),
              Math.round(ty * tilePx - tlY),
              Math.ceil(tilePx),
              Math.ceil(tilePx)
            );
          }
        }
      }

      // Draw planned route in Mercator coordinates
      if (route && route.points.length >= 2) {
        ctx.save();
        ctx.strokeStyle = '#4ade80';
        ctx.lineWidth = 3;
        ctx.beginPath();
        for (let i = 0; i < route.points.length; i++) {
          const pt = route.points[i];
          const p = lngLatToWorldPx(pt.lng, pt.lat, z);
          const mx = p.x - tlX;
          const my = p.y - tlY;
          if (i === 0) ctx.moveTo(mx, my);
          else ctx.lineTo(mx, my);
        }
        ctx.stroke();
        ctx.restore();
      }

      // Draw current AR viewpoint dot & live viewing-direction FOV cone
      const vp = this.customMapOrigin ?? { lat: grid.originLat, lng: grid.originLng };
      const origPx = lngLatToWorldPx(vp.lng, vp.lat, z);
      const ox = origPx.x - tlX;
      const oy = origPx.y - tlY;
      const hRad = ((pose.headingDeg - 90) * Math.PI) / 180;
      const halfFov = ((pose.vFovDeg * 0.55) * Math.PI) / 180;
      const coneR = Math.min(w, h) * 0.34;
      const grad = ctx.createRadialGradient(ox, oy, 4, ox, oy, coneR);
      grad.addColorStop(0, 'rgba(56, 189, 248, 0.55)');
      grad.addColorStop(1, 'rgba(56, 189, 248, 0.05)');
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(ox, oy);
      ctx.arc(ox, oy, coneR, hRad - halfFov, hRad + halfFov);
      ctx.closePath();
      ctx.fillStyle = grad;
      ctx.fill();
      ctx.strokeStyle = 'rgba(125, 211, 252, 0.85)';
      ctx.lineWidth = 1.6;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(ox, oy, 6, 0, Math.PI * 2);
      ctx.fillStyle = '#38bdf8';
      ctx.fill();
      ctx.lineWidth = 2.5;
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();
      ctx.restore();
      return;
    }

    const cx = w * 0.5;
    const cy = h * 0.5;
    const coverSize = Math.max(w, h);
    const pxPerM = coverSize / (2 * grid.radiusM);
    ctx.drawImage(
      this.minimapBaseCanvas,
      cx - coverSize * 0.5,
      cy - coverSize * 0.5,
      coverSize,
      coverSize
    );

    // Draw planned route on minimap if present
    if (route && route.points.length >= 2) {
      ctx.save();
      ctx.strokeStyle = '#4ade80';
      ctx.lineWidth = 3;
      ctx.beginPath();
      const cosLat = Math.max(0.05, Math.cos((grid.originLat * Math.PI) / 180));
      for (let i = 0; i < route.points.length; i++) {
        const pt = route.points[i];
        const northM = (pt.lat - grid.originLat) * (Math.PI / 180) * 6371000;
        const eastM = (pt.lng - grid.originLng) * (Math.PI / 180) * 6371000 * cosLat;
        const mx = cx + eastM * pxPerM;
        const my = cy - northM * pxPerM;
        if (i === 0) ctx.moveTo(mx, my);
        else ctx.lineTo(mx, my);
      }
      ctx.stroke();
      ctx.restore();
    }

    // Draw live viewing-direction FOV cone
    const hRad = ((pose.headingDeg - 90) * Math.PI) / 180;
    const halfFov = ((pose.vFovDeg * 0.55) * Math.PI) / 180;
    const coneR = Math.min(w, h) * 0.44;
    const grad = ctx.createRadialGradient(cx, cy, 4, cx, cy, coneR);
    grad.addColorStop(0, 'rgba(56, 189, 248, 0.55)');
    grad.addColorStop(1, 'rgba(56, 189, 248, 0.05)');
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.arc(cx, cy, coneR, hRad - halfFov, hRad + halfFov);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();
    ctx.strokeStyle = 'rgba(125, 211, 252, 0.85)';
    ctx.lineWidth = 1.6;
    ctx.stroke();

    // Center "you are here" dot
    ctx.beginPath();
    ctx.arc(cx, cy, 6, 0, Math.PI * 2);
    ctx.fillStyle = '#38bdf8';
    ctx.fill();
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = '#ffffff';
    ctx.stroke();
    ctx.restore();
  }

  public stop(): void {
    if (!this.active) return;
    this.active = false;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.geoWatchId !== null && navigator.geolocation) {
      navigator.geolocation.clearWatch(this.geoWatchId);
      this.geoWatchId = null;
    }
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    this.videoEl.srcObject = null;
    window.removeEventListener(
      'deviceorientationabsolute',
      this.handleOrientation as EventListener
    );
    window.removeEventListener('deviceorientation', this.handleOrientation);
    window.removeEventListener('devicemotion', this.handleMotion);
    window.removeEventListener('resize', this.resizeCanvas);
    if (this.modeToastTimer !== null) {
      window.clearTimeout(this.modeToastTimer);
      this.modeToastTimer = null;
    }
    this.deps.container.classList.add('hidden');
    this.deps.onExit();
  }

  private handleMotion = (ev: DeviceMotionEvent) => {
    if (!this.active) return;
    const acc = ev.accelerationIncludingGravity;
    if (!acc || acc.x === null || acc.y === null || acc.z === null) return;
    if (!Number.isFinite(acc.x) || !Number.isFinite(acc.y) || !Number.isFinite(acc.z)) return;
    const mag = Math.hypot(acc.x, acc.y, acc.z);
    if (mag < 2) return;
    if (!this.hasGravity) {
      this.gravX = acc.x;
      this.gravY = acc.y;
      this.gravZ = acc.z;
      this.hasGravity = true;
    } else {
      const a = 0.22;
      this.gravX = this.gravX + (acc.x - this.gravX) * a;
      this.gravY = this.gravY + (acc.y - this.gravY) * a;
      this.gravZ = this.gravZ + (acc.z - this.gravZ) * a;
    }
  };

  private updateClinoGuide() {
    if (!this.clinoGuideEl) return;
    if (this.clinoSubMode === 'sight') {
      this.clinoGuideEl.textContent =
        "Aim at a slope's side profile and tilt phone sideways to align the blue line with the slope.";
    } else if (this.clinoSubMode === 'edge') {
      this.clinoGuideEl.textContent =
        "Sight along the phone's long edge straight up/down the fall line (or rest the edge on a ski pole).";
    } else {
      this.clinoGuideEl.textContent =
        'Lay phone flat on your ski or snowpack — measures true slope steepness in any orientation.';
    }
  }

  private computeCameraSightSignedRollDeg(): number {
    if (this.hasGravity) {
      const deg = (Math.atan2(this.gravX, this.gravY) * 180) / Math.PI;
      // Fold to [-90, 90] so tilting left or right measures angle from upright
      if (deg > 90) return deg - 180;
      if (deg < -90) return deg + 180;
      return deg;
    }
    return this.rawPitchDeg;
  }

  private computeUncalibratedClinoDeg(): number {
    if (this.hasGravity) {
      const mag = Math.hypot(this.gravX, this.gravY, this.gravZ);
      if (mag > 2) {
        if (this.clinoSubMode === 'sight') {
          // Sideways roll angle in screen plane (0° upright -> 90° horizontal), gimbal-lock free
          return (Math.atan2(Math.abs(this.gravX), Math.abs(this.gravY)) * 180) / Math.PI;
        }
        if (this.clinoSubMode === 'edge') {
          // Long-edge inclination from horizontal (0° flat/level -> 90° vertical)
          return (Math.asin(Math.min(1, Math.abs(this.gravY) / mag)) * 180) / Math.PI;
        }
        // Lay on Skis: 3D angle of screen plane from horizontal (0° flat -> 90° vertical)
        return (Math.acos(Math.min(1, Math.abs(this.gravZ) / mag)) * 180) / Math.PI;
      }
    }
    if (this.clinoSubMode === 'flat' && this.hasLiveOrientation) {
      const bRad = (this.rawBetaDeg * Math.PI) / 180;
      const gRad = (this.rawGammaDeg * Math.PI) / 180;
      const cosTilt = Math.min(1, Math.max(0, Math.abs(Math.cos(bRad) * Math.cos(gRad))));
      return (Math.acos(cosTilt) * 180) / Math.PI;
    }
    return Math.min(90, Math.abs(this.rawPitchDeg));
  }

  private computeCurrentClinoDeg(): number {
    return Math.max(0, Math.min(90, Math.abs(this.computeUncalibratedClinoDeg() - this.clinoZeroOffsetDeg)));
  }
}
