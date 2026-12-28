import { DANGER_COLORS, type PlannedRoute } from '../types';
import { scoreToLevel } from '../terrain/dangerModel';
import { renderRouteProfileSvg } from './routeProfileSvg';

export interface RoutePanelState {
  active: boolean;
  start: [number, number] | null;
  end: [number, number] | null;
  loading: boolean;
  error: string | null;
  route: PlannedRoute | null;
  dangerWeight: number;
}

export function renderRoutePanel(
  container: HTMLElement,
  state: RoutePanelState,
  handlers: {
    onClear: () => void;
    onClose: () => void;
    onWeightChange: (weight: number) => void;
  }
): void {
  if (!state.active) {
    container.classList.add('hidden');
    return;
  }

  let statusHtml = '';
  if (state.loading) {
    statusHtml = `<div class="route-step">Computing safest uphill route over 3D DEM &amp; avalanche danger grid…</div>`;
  } else if (state.error) {
    statusHtml = `<div class="route-step" style="border-color:#ef4444;color:#fca5a5">${state.error}</div>`;
  } else if (!state.start) {
    statusHtml = `<div class="route-step"><strong>Step 1:</strong> Tap the map to place your <strong>Start</strong> point (trailhead / valley).</div>`;
  } else if (!state.end) {
    statusHtml = `<div class="route-step"><strong>Step 2:</strong> Tap the map to place your <strong>Finish</strong> point (ridge / summit).</div>`;
  }

  let resultHtml = '';
  if (state.route) {
    const r = state.route;
    const avgLvl = scoreToLevel(r.avgDangerScore);
    const peakLvl = scoreToLevel(r.peakDangerScore);
    resultHtml = `
      <div class="route-stats">
        <div class="stat-box">
          <div class="stat-val">${(r.totalDistanceM / 1000).toFixed(2)} km</div>
          <div class="stat-lbl">Distance</div>
        </div>
        <div class="stat-box">
          <div class="stat-val">+${r.elevationGainM} m</div>
          <div class="stat-lbl">Elev Gain</div>
        </div>
        <div class="stat-box">
          <div class="stat-val">${r.maxSlopeDeg}°</div>
          <div class="stat-lbl">Max Slope</div>
        </div>
        <div class="stat-box">
          <div class="stat-val" style="color:${
            avgLvl === 0 ? '#22c55e' : DANGER_COLORS[avgLvl]
          }">${r.avgDangerScore.toFixed(1)} / 5</div>
          <div class="stat-lbl">Avg Danger</div>
        </div>
        <div class="stat-box">
          <div class="stat-val" style="color:${
            peakLvl === 0 ? '#22c55e' : DANGER_COLORS[peakLvl]
          }">${r.peakDangerScore.toFixed(1)} / 5</div>
          <div class="stat-lbl">Peak Danger</div>
        </div>
        <div class="stat-box">
          <div class="stat-val" style="color:${
            (r.runoutExposureDistanceM ?? 0) > 150 ? '#22d3ee' : '#e2e8f0'
          }">${Math.round(r.runoutExposureDistanceM ?? 0)} m</div>
          <div class="stat-lbl">Runout Path</div>
        </div>
      </div>
      ${renderRouteProfileSvg(r)}
      <div style="font-size:10px;color:#94a3b8;margin-top:5px">
        Computed in ${r.computationMs} ms · avoids steep slopes, overhead start zones &amp; runout paths
      </div>
    `;
  }

  container.innerHTML = `
    <div class="route-header">
      <div class="route-title">Safe Uphill Route Planner</div>
      <div style="display:flex;gap:5px">
        <button id="route-clear-btn" class="mini-btn" type="button">Reset</button>
        <button id="route-close-btn" class="close-btn" type="button" aria-label="Close">×</button>
      </div>
    </div>
    ${statusHtml}
    <label class="slider-label" style="margin-bottom:8px">
      <span>Avoidance</span>
      <input id="route-weight-slider" type="range" min="1" max="15" step="1" value="${state.dangerWeight}" />
      <span style="min-width:26px;text-align:right">${state.dangerWeight}×</span>
    </label>
    ${resultHtml}
  `;

  container.classList.remove('hidden');
  container
    .querySelector('#route-clear-btn')
    ?.addEventListener('click', handlers.onClear);
  container
    .querySelector('#route-close-btn')
    ?.addEventListener('click', handlers.onClose);
  container
    .querySelector('#route-weight-slider')
    ?.addEventListener('change', (e) => {
      const val = Number((e.target as HTMLInputElement).value);
      handlers.onWeightChange(val);
    });
}
