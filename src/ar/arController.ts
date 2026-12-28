import { degreesToAspect } from '../sources/geoUtils';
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

export class ArController {
  private deps: ArControllerDeps;
  private active = false;
  private stream: MediaStream | null = null;
  private rafId: number | null = null;
  private geoWatchId: number | null = null;

  private grid: ArTerrainGrid | null = null;
  private hitBuffer: ArHitBuffer | null = null;
  private stations: ArStationPin[] = [];
  private offscreen: HTMLCanvasElement;

  private useGps = true;
  private gpsCoords: { lat: number; lng: number } | null = null;
  private currentOrigin: { lat: number; lng: number } | null = null;

  private hasLiveOrientation = false;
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
  private gpsToggleBtn!: HTMLButtonElement;
  private overlayToggleBtn!: HTMLButtonElement;

  constructor(deps: ArControllerDeps) {
    this.deps = deps;
    this.offscreen = document.createElement('canvas');
    this.offscreen.width = 260;
    this.offscreen.height = 150;
    this.buildDom();
  }

  private buildDom() {
    this.deps.container.innerHTML = `
      <video id="ar-video" class="ar-video" autoplay playsinline muted></video>
      <canvas id="ar-canvas" class="ar-canvas"></canvas>

      <div class="ar-top-hud">
        <div class="ar-pill">
          <span class="ar-live-dot"></span>
          <span id="ar-hud-heading">N · 000° · Pitch +4°</span>
        </div>
        <div class="ar-top-actions">
          <button id="ar-gps-toggle" class="ar-btn" type="button" title="Switch between live GPS and current 3D map viewpoint">GPS</button>
          <button id="ar-exit-btn" class="ar-btn ar-exit" type="button">Exit AR</button>
        </div>
      </div>

      <div id="ar-hud-status" class="ar-status-banner">Initializing AR terrain &amp; sensors…</div>

      <div class="ar-crosshair" aria-hidden="true">
        <div class="ar-crosshair-ring"></div>
      </div>
      <div id="ar-hud-target" class="ar-target-pill">Aim at a mountain slope &amp; tap to inspect</div>

      <div class="ar-bottom-hud glass-card">
        <div class="ar-slider-row">
          <label class="ar-slider-lbl">
            <span>Danger Overlay</span>
            <input id="ar-opacity-slider" type="range" min="0" max="100" value="52" />
          </label>
          <label class="ar-slider-lbl">
            <span>Align Horizon (<span id="ar-cal-val">0°</span>)</span>
            <input id="ar-cal-slider" type="range" min="-60" max="60" value="0" />
          </label>
        </div>
        <div class="ar-bottom-actions">
          <button id="ar-overlay-toggle" class="mini-btn active" type="button">Drape: Danger</button>
          <button id="ar-inspect-center" class="mini-btn" type="button">Inspect Crosshair</button>
        </div>
      </div>
    `;

    this.videoEl = this.deps.container.querySelector('#ar-video') as HTMLVideoElement;
    this.canvasEl = this.deps.container.querySelector('#ar-canvas') as HTMLCanvasElement;
    this.hudHeadingEl = this.deps.container.querySelector('#ar-hud-heading') as HTMLElement;
    this.hudTargetEl = this.deps.container.querySelector('#ar-hud-target') as HTMLElement;
    this.hudStatusEl = this.deps.container.querySelector('#ar-hud-status') as HTMLElement;
    this.gpsToggleBtn = this.deps.container.querySelector('#ar-gps-toggle') as HTMLButtonElement;
    this.overlayToggleBtn = this.deps.container.querySelector('#ar-overlay-toggle') as HTMLButtonElement;

    this.deps.container
      .querySelector('#ar-exit-btn')
      ?.addEventListener('click', () => this.stop());

    this.gpsToggleBtn.addEventListener('click', () => {
      this.useGps = !this.useGps;
      this.gpsToggleBtn.textContent = this.useGps ? 'GPS' : 'Map View';
      void this.refreshTerrainOrigin();
    });

    this.overlayToggleBtn.addEventListener('click', () => {
      if (this.overlayMode === 'danger') {
        this.overlayMode = 'paths';
        this.overlayToggleBtn.classList.add('active');
        this.overlayToggleBtn.textContent = 'Drape: Avy Paths';
      } else if (this.overlayMode === 'paths') {
        this.overlayMode = 'off';
        this.overlayToggleBtn.classList.remove('active');
        this.overlayToggleBtn.textContent = 'Drape: OFF';
      } else {
        this.overlayMode = 'danger';
        this.overlayToggleBtn.classList.add('active');
        this.overlayToggleBtn.textContent = 'Drape: Danger';
      }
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

    this.deps.container
      .querySelector('#ar-inspect-center')
      ?.addEventListener('click', () => this.inspectAtNormalized(0.5, 0.5));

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
    if (!this.active) return;
    const webkitHeading = (ev as DeviceOrientationEvent & { webkitCompassHeading?: number })
      .webkitCompassHeading;

    let heading: number | null = null;
    if (typeof webkitHeading === 'number' && Number.isFinite(webkitHeading)) {
      heading = webkitHeading;
    } else if (typeof ev.alpha === 'number' && Number.isFinite(ev.alpha)) {
      const screenAngle =
        (window.screen?.orientation?.angle ??
          (window as unknown as { orientation?: number }).orientation ??
          0) ||
        0;
      heading = normalizeDeg(360 - ev.alpha + screenAngle);
    }

    let pitch: number | null = null;
    if (typeof ev.beta === 'number' && Number.isFinite(ev.beta)) {
      // Holding phone upright in portrait: beta ≈ 90° is level horizon (pitch = 0°)
      const screenAngle = window.screen?.orientation?.angle ?? 0;
      if (screenAngle === 90 || screenAngle === -90 || screenAngle === 270) {
        const gamma = typeof ev.gamma === 'number' ? ev.gamma : 0;
        pitch = Math.max(-45, Math.min(55, (screenAngle === 90 ? -gamma : gamma) - 90));
      } else {
        pitch = Math.max(-45, Math.min(55, ev.beta - 90));
      }
    }

    if (heading !== null) {
      this.rawHeadingDeg = this.hasLiveOrientation
        ? lerpAngleDeg(this.rawHeadingDeg, heading, 0.22)
        : heading;
      this.hasLiveOrientation = true;
    }
    if (pitch !== null) {
      this.rawPitchDeg = this.hasLiveOrientation
        ? this.rawPitchDeg + (pitch - this.rawPitchDeg) * 0.22
        : pitch;
    }
  };

  public isActive(): boolean {
    return this.active;
  }

  public async start(): Promise<void> {
    if (this.active) return;
    this.active = true;
    this.hasLiveOrientation = false;
    const center = this.deps.getMapCenter();
    this.rawHeadingDeg = normalizeDeg(center.bearing);
    this.rawPitchDeg = 4;

    this.deps.container.classList.remove('hidden');
    this.resizeCanvas();
    window.addEventListener('resize', this.resizeCanvas);

    // 1. Start rear camera (graceful fallback if unavailable on desktop)
    this.setStatus('Starting rear camera & sensors…');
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
        this.videoEl.srcObject = this.stream;
        await this.videoEl.play().catch(() => undefined);
        this.videoEl.classList.remove('ar-video-fallback');
      } else {
        this.videoEl.classList.add('ar-video-fallback');
      }
    } catch {
      this.videoEl.classList.add('ar-video-fallback');
      this.setStatus('Camera unavailable — showing simulated AR terrain (drag to look around)');
    }

    // 2. Request compass / gyro orientation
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

    // 3. Start GPS watch (with immediate fallback to map center so AR renders right away)
    if (navigator.geolocation) {
      this.geoWatchId = navigator.geolocation.watchPosition(
        (pos) => {
          this.gpsCoords = {
            lat: pos.coords.latitude,
            lng: pos.coords.longitude,
          };
          if (this.useGps) {
            void this.refreshTerrainOrigin();
          }
        },
        () => {
          if (!this.gpsCoords) {
            this.useGps = false;
            this.gpsToggleBtn.textContent = 'Map View';
          }
        },
        { enableHighAccuracy: true, maximumAge: 5000, timeout: 8000 }
      );
    } else {
      this.useGps = false;
      this.gpsToggleBtn.textContent = 'Map View';
    }

    // Immediately build terrain from current map center (or GPS if already known)
    await this.refreshTerrainOrigin();

    // Start 60 FPS render loop
    const loop = () => {
      if (!this.active) return;
      this.renderFrame();
      this.rafId = requestAnimationFrame(loop);
    };
    this.rafId = requestAnimationFrame(loop);
  }

  private async refreshTerrainOrigin() {
    const center = this.deps.getMapCenter();
    const target =
      this.useGps && this.gpsCoords
        ? this.gpsCoords
        : { lat: center.lat, lng: center.lng };

    // Avoid rebuilding if moved < 120m
    if (
      this.currentOrigin &&
      Math.hypot(
        (target.lat - this.currentOrigin.lat) * 111000,
        (target.lng - this.currentOrigin.lng) * 85000
      ) < 120 &&
      this.grid
    ) {
      return;
    }

    this.currentOrigin = target;
    const modeLabel = this.useGps && this.gpsCoords ? 'Live GPS' : 'Map Viewpoint';
    this.setStatus(`Loading 3D DEM terrain for ${modeLabel}…`);

    const fc = await this.deps.getForecastAt(target.lng, target.lat);
    const grid = await buildArTerrainGrid(target.lat, target.lng, fc);
    if (!this.active) return;
    this.grid = grid;
    this.stations = buildArStationPins(
      target.lat,
      target.lng,
      this.deps.getSnowobsStations()
    );

    if (grid) {
      const zoneNote = fc ? `${fc.zoneName} (${fc.centerName})` : 'DEM Terrain Only';
      const camNote = this.stream ? '' : ' · Drag to look around';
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
    const pSign = pose.pitchDeg >= 0 ? '+' : '';
    this.hudHeadingEl.textContent = `${cardinal} · ${hStr}° · Pitch ${pSign}${Math.round(
      pose.pitchDeg
    )}°`;

    if (!this.grid) return;
    const ctx = this.canvasEl.getContext('2d');
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.hitBuffer = renderArTerrainFrame(
      ctx,
      this.offscreen,
      this.grid,
      pose,
      this.opacity,
      this.overlayMode,
      this.deps.getPlannedRoute(),
      this.stations,
      dpr
    );

    // Update live center-crosshair slope readout
    const centerHit = lookupArHit(this.grid, this.hitBuffer, 0.5, 0.5);
    if (centerHit) {
      const lvl = scoreToLevel(centerHit.dangerScore);
      const color = DANGER_COLORS[lvl];
      const distStr =
        centerHit.distanceM >= 1000
          ? `${(centerHit.distanceM / 1000).toFixed(1)} km`
          : `${Math.round(centerHit.distanceM)} m`;
      const asp = degreesToAspect(centerHit.aspectDeg);
      this.hudTargetEl.innerHTML = `<span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${color};margin-right:6px"></span><strong>${centerHit.dangerScore.toFixed(
        1
      )}/5 ${DANGER_LABELS[lvl]}</strong> · ${Math.round(
        centerHit.slopeDeg
      )}° ${asp} · ${Math.round(centerHit.elevationM)} m · ${distStr} · Tap to inspect`;
    } else {
      this.hudTargetEl.textContent = 'Sky · Aim down at a slope & tap to inspect';
    }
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
    window.removeEventListener('resize', this.resizeCanvas);
    this.deps.container.classList.add('hidden');
    this.deps.onExit();
  }
}
