import {
  DANGER_COLORS,
  DANGER_LABELS,
  ELEVATION_BAND_LABELS,
  type ReportedAvalanche,
  type RunoutExposure,
  type SlopeInspection,
} from '../types';
import {
  getCenterMedia,
  getYoutubeUploadsEmbedUrl,
  getZoneConditionsVideoSearchUrl,
} from '../sources/centerMedia';
import { renderAspectRoseSvg } from './roseSvg';

function esc(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderRunoutBlock(runout: RunoutExposure | null): string {
  if (!runout) return '';
  const meta: Record<RunoutExposure['zone'], { label: string; color: string; bg: string }> = {
    release: { label: 'Starting Zone (≥30°)', color: '#fb7185', bg: 'rgba(225,29,72,0.16)' },
    track: { label: 'Avalanche Track / Gully', color: '#c084fc', bg: 'rgba(168,85,247,0.16)' },
    runout: { label: 'Runout Zone (α≥16°)', color: '#22d3ee', bg: 'rgba(6,182,212,0.16)' },
    none: { label: 'Outside Modeled Paths', color: '#94a3b8', bg: 'rgba(148,163,184,0.12)' },
  };
  const m = meta[runout.zone];
  const stats =
    runout.zone === 'track' || runout.zone === 'runout'
      ? `<div style="display:flex;gap:10px;margin-top:6px;font-size:11px;color:#cbd5e1">
           <span>Overhead Drop: <strong>${runout.overheadDropM} m</strong></span>
           <span>Alpha Angle: <strong>${runout.alphaAngleDeg.toFixed(1)}°</strong></span>
         </div>`
      : '';
  return `
    <div class="section-block">
      <div class="section-title">
        <span>Overhead &amp; Avalanche Path Exposure</span>
        <span style="font-size:10px;font-weight:700;padding:2px 7px;border-radius:999px;color:${m.color};background:${m.bg}">${m.label}</span>
      </div>
      <div style="font-size:12px;color:#cbd5e1;line-height:1.45">${esc(runout.summary)}${stats}</div>
    </div>
  `;
}

export function renderInspectorPanel(
  container: HTMLElement,
  insp: SlopeInspection,
  loadingExtras: boolean,
  onClose: () => void,
  onStartRouteFromHere: (lng: number, lat: number) => void
): void {
  const color = DANGER_COLORS[insp.dangerLevel];
  const label = DANGER_LABELS[insp.dangerLevel];
  const elevFt = Math.round(insp.elevationM * 3.28084);
  const fc = insp.forecast;

  const factorsHtml = insp.factors
    .map(
      (f) => `<div class="factor-item sev-${f.severity}">
        <div class="factor-head">
          <span>${esc(f.label)}</span>
        </div>
        <div class="factor-detail">${esc(f.detail)}</div>
      </div>`
    )
    .join('');

  const problemsHtml =
    insp.problemMatches.length > 0
      ? insp.problemMatches
          .map((m) => {
            const p = m.problem;
            const roseSvg = renderAspectRoseSvg(
              p.rose,
              insp.aspectDeg,
              insp.elevationBand
            );
            const cls = m.matched ? 'matched' : 'unmatched';
            const badge = m.matched
              ? `<span class="tag hit">HITS THIS SLOPE (${Math.round(
                  m.combinedWeight * 100
                )}%)</span>`
              : `<span class="tag">Not on this slope</span>`;
            const desc =
              p.discussion.length > 260
                ? p.discussion.slice(0, 260) + '…'
                : p.discussion;
            return `<div class="problem-card ${cls}">
              <div style="flex-shrink:0">${roseSvg}</div>
              <div class="problem-body">
                <div class="problem-name">${esc(p.name)} ${badge}</div>
                <div class="problem-meta">${esc(p.likelihood)} · Size D${p.sizeMin}–D${
              p.sizeMax
            }</div>
                <div class="problem-desc">${esc(
                  m.matched && desc ? desc : m.reason
                )}</div>
              </div>
            </div>`;
          })
          .join('')
      : `<div class="prose">${
          fc
            ? 'No aspect-specific avalanche problems published for this bulletin.'
            : 'Outside covered forecast zones.'
        }</div>`;

  const warningHtml =
    fc && (fc.warning || fc.announcement)
      ? `<div class="section-block" style="border-color:rgba(239,68,68,0.55);background:rgba(239,68,68,0.1)">
          <div class="section-title" style="color:#f87171">
            <span>${fc.warning ? 'Active Avalanche Warning' : 'Center Advisory'}</span>
            ${
              fc.warning?.expiresAt
                ? `<span class="tag hit">Until ${esc(fc.warning.expiresAt.slice(0, 10))}</span>`
                : `<span class="tag hit">ACTIVE</span>`
            }
          </div>
          ${
            fc.warning?.reason
              ? `<div style="font-size:12px;font-weight:700;color:#fecaca;margin-bottom:4px">${esc(
                  fc.warning.reason
                )}</div>`
              : ''
          }
          <div class="prose" style="color:#fee2e2">${esc(
            (
              fc.warning?.bottomLine ||
              fc.warning?.hazardDiscussion ||
              fc.announcement ||
              ''
            ).slice(0, 420)
          )}</div>
        </div>`
      : '';

  const bulletinHtml = fc
    ? `<div class="section-block">
        <div class="section-title">
          <span>Official Forecast · ${esc(fc.sourceLabel)}</span>
          <a class="ext-link" href="${esc(
            fc.url
          )}" target="_blank" rel="noopener noreferrer">Full Bulletin ↗</a>
        </div>
        <div style="font-size:13px;font-weight:700;margin-bottom:3px">${esc(
          fc.zoneName
        )}</div>
        <div style="font-size:11px;color:#94a3b8;margin-bottom:8px">${esc(
          fc.centerName
        )} (${esc(fc.regionLabel)})</div>
        <div class="elev-table">
          ${(['upper', 'middle', 'lower'] as const)
            .map((b) => {
              const lvl = fc.elevationDanger[b];
              const isCur = b === insp.elevationBand;
              return `<div class="elev-cell ${isCur ? 'active-band' : ''}">
                <div style="font-size:10px;color:#94a3b8">${
                  ELEVATION_BAND_LABELS[b]
                }</div>
                <div style="font-size:12px;font-weight:700;color:${
                  DANGER_COLORS[lvl]
                }">${lvl} · ${DANGER_LABELS[lvl]}</div>
              </div>`;
            })
            .join('')}
        </div>
        ${
          fc.bottomLine
            ? `<div class="prose" style="margin-bottom:6px">${esc(
                fc.bottomLine.slice(0, 420)
              )}${fc.bottomLine.length > 420 ? '…' : ''}</div>`
            : ''
        }
        ${
          fc.travelAdvice && fc.travelAdvice !== fc.bottomLine
            ? `<div class="prose" style="color:#94a3b8">${esc(
                fc.travelAdvice.slice(0, 280)
              )}</div>`
            : ''
        }
        ${
          fc.forecasterWeather?.discussion
            ? `<div style="margin-top:8px;padding-top:8px;border-top:1px solid rgba(148,163,184,0.16)">
                <div style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#38bdf8;margin-bottom:4px">Forecaster Mountain Weather</div>
                <div class="prose" style="color:#cbd5e1">${esc(
                  fc.forecasterWeather.discussion.slice(0, 360)
                )}${fc.forecasterWeather.discussion.length > 360 ? '…' : ''}</div>
              </div>`
            : ''
        }
      </div>`
    : '';

  const weatherHtml = insp.weather
    ? `<div class="section-block">
        <div class="section-title">
          <span>Live Snow &amp; Wind (Open-Meteo)</span>
          ${
            insp.weather.isWindLoaded
              ? `<span class="tag hit">WIND-LOADED</span>`
              : `<span class="tag">Leeward: ${insp.weather.leewardAspect}</span>`
          }
        </div>
        <div class="weather-grid">
          <div class="stat-box">
            <div class="stat-val">${insp.weather.snowfall24hCm} cm / ${
        insp.weather.snowfall72hCm
      } cm</div>
            <div class="stat-lbl">Snowfall (24h / 72h)</div>
          </div>
          <div class="stat-box">
            <div class="stat-val">${insp.weather.snowDepthCm} cm</div>
            <div class="stat-lbl">Snow Depth</div>
          </div>
          <div class="stat-box">
            <div class="stat-val">${insp.weather.windSpeedKmh} km/h ${
        insp.weather.windFromCardinal
      }</div>
            <div class="stat-lbl">Wind (loads ${insp.weather.leewardAspect})</div>
          </div>
          <div class="stat-box">
            <div class="stat-val">${insp.weather.freezingLevelM} m · ${
        insp.weather.tempC
      }°C</div>
            <div class="stat-lbl">Freezing Level / Temp</div>
          </div>
        </div>
      </div>`
    : loadingExtras
      ? `<div class="section-block"><div class="section-title">Live Snow &amp; Wind</div><div class="prose">Fetching Open-Meteo mountain weather…</div></div>`
      : '';

  const snowobsHtml = insp.snowobs
    ? `<div class="section-block">
        <div class="section-title">
          <span>Nearest Avy / Snowobs Station</span>
          <span class="tag">${insp.snowobs.distanceKm ?? '—'} km away</span>
        </div>
        <div style="font-size:12px;font-weight:600;margin-bottom:6px">${esc(
          insp.snowobs.name
        )} (${esc(insp.snowobs.source.toUpperCase())} · ${
        insp.snowobs.elevationM
      } m)</div>
        <div class="weather-grid">
          <div class="stat-box">
            <div class="stat-val">${
              insp.snowobs.windSpeedKmh !== null
                ? `${insp.snowobs.windSpeedKmh}${
                    insp.snowobs.windGustKmh !== null
                      ? ` / ${insp.snowobs.windGustKmh}`
                      : ''
                  } km/h ${insp.snowobs.windDirectionCardinal || ''}`
                : '—'
            }</div>
            <div class="stat-lbl">Wind / Gust</div>
          </div>
          <div class="stat-box">
            <div class="stat-val">${
              insp.snowobs.snowDepthCm !== null
                ? `${insp.snowobs.snowDepthCm} cm`
                : '—'
            }${
              insp.snowobs.snowDepth24hCm !== null
                ? ` (+${insp.snowobs.snowDepth24hCm})`
                : ''
            }</div>
            <div class="stat-lbl">Snow Depth (24h)</div>
          </div>
          <div class="stat-box">
            <div class="stat-val">${
              insp.snowobs.airTempC !== null ? `${insp.snowobs.airTempC}°C` : '—'
            }</div>
            <div class="stat-lbl">Air Temp</div>
          </div>
          <div class="stat-box">
            <div class="stat-val">${
              insp.snowobs.relativeHumidity !== null
                ? `${insp.snowobs.relativeHumidity}%`
                : '—'
            }</div>
            <div class="stat-lbl">Humidity</div>
          </div>
        </div>
      </div>`
    : '';

  const snotelHtml = insp.snotel
    ? `<div class="section-block">
        <div class="section-title">
          <span>Nearest SNOTEL Snowpack Station</span>
          <span class="tag">${insp.snotel.distanceKm} km away</span>
        </div>
        <div style="font-size:12px;font-weight:600;margin-bottom:6px">${esc(
          insp.snotel.name
        )} (${esc(insp.snotel.state)} · ${insp.snotel.elevationM} m)</div>
        <div class="elev-table">
          <div class="stat-box">
            <div class="stat-val">${
              insp.snotel.snowDepthCm !== null
                ? `${insp.snotel.snowDepthCm} cm`
                : '—'
            }</div>
            <div class="stat-lbl">Snow Depth</div>
          </div>
          <div class="stat-box">
            <div class="stat-val">${
              insp.snotel.sweMm !== null ? `${insp.snotel.sweMm} mm` : '—'
            }</div>
            <div class="stat-lbl">Water Equiv (SWE)</div>
          </div>
          <div class="stat-box">
            <div class="stat-val">${
              insp.snotel.tempC !== null ? `${insp.snotel.tempC}°C` : '—'
            }</div>
            <div class="stat-lbl">Obs Temp (${esc(insp.snotel.date)})</div>
          </div>
        </div>
      </div>`
    : '';

  const centerMedia = getCenterMedia(fc);
  const ytEmbedUrl =
    centerMedia?.youtubeChannelId && fc?.source !== 'avalanche-canada'
      ? getYoutubeUploadsEmbedUrl(centerMedia.youtubeChannelId)
      : null;
  const zoneVideoSearchUrl = getZoneConditionsVideoSearchUrl(fc);
  const mediaHtml = centerMedia
    ? `<div class="section-block">
        <div class="section-title">
          <span>Center Media &amp; Field Reports</span>
          <span class="tag">${esc(fc?.centerId || centerMedia.centerName)}</span>
        </div>
        <div class="media-links-row">
          ${
            centerMedia.instagramUrl
              ? `<a class="media-chip media-ig" href="${esc(
                  centerMedia.instagramUrl
                )}" target="_blank" rel="noopener">Instagram ${esc(
                  centerMedia.instagramHandle || ''
                )} ↗</a>`
              : ''
          }
          ${
            ytEmbedUrl
              ? `<button id="insp-yt-toggle" class="media-chip media-yt-play" type="button">▶ Latest Conditions Video</button>`
              : ''
          }
          ${
            zoneVideoSearchUrl && fc?.zoneName
              ? `<a class="media-chip media-yt" href="${esc(
                  zoneVideoSearchUrl
                )}" target="_blank" rel="noopener">${esc(
                  fc.zoneName
                )} Videos ↗</a>`
              : centerMedia.youtubeUrl
                ? `<a class="media-chip media-yt" href="${esc(
                    centerMedia.youtubeUrl
                  )}" target="_blank" rel="noopener">${esc(
                    centerMedia.youtubeLabel || 'YouTube'
                  )} ↗</a>`
                : ''
          }
          ${
            centerMedia.observationsUrl
              ? `<a class="media-chip" href="${esc(
                  centerMedia.observationsUrl
                )}" target="_blank" rel="noopener">${esc(
                  centerMedia.observationsLabel || 'Observations'
                )} ↗</a>`
              : ''
          }
        </div>
        ${
          ytEmbedUrl
            ? `<div id="insp-yt-wrap" class="yt-embed-wrap hidden" data-src="${esc(
                ytEmbedUrl
              )}"></div>`
            : ''
        }
      </div>`
    : '';

  const nearbyAvys: ReportedAvalanche[] = insp.nearbyAvalanches ?? [];
  const nearbyAvysHtml =
    nearbyAvys.length > 0
      ? `<div class="section-block" style="border-color:rgba(244,63,94,0.4)">
          <div class="section-title">
            <span>Nearby Reported Avalanches (${nearbyAvys.length})</span>
            <span class="tag" style="color:#fda4af">Last 21 days</span>
          </div>
          ${nearbyAvys
            .map(
              (r) => `<div class="obs-item">
                <div style="display:flex;justify-content:space-between;gap:6px;margin-bottom:2px">
                  <strong>${esc(r.title)}</strong>
                  <span style="color:#94a3b8;white-space:nowrap">${
                    r.distanceKm !== undefined ? `${r.distanceKm.toFixed(1)} km · ` : ''
                  }${esc(r.date ? r.date.slice(0, 10) : '')}</span>
                </div>
                <div style="color:#cbd5e1;font-size:11px;margin-bottom:4px">${esc(
                  r.summary
                )}</div>
                ${
                  r.imageUrls.length > 0
                    ? `<div class="avy-photo-strip">${r.imageUrls
                        .slice(0, 3)
                        .map(
                          (u) =>
                            `<a href="${esc(r.url)}" target="_blank" rel="noopener"><img src="${esc(
                              u
                            )}" alt="${esc(r.title)}" loading="lazy" /></a>`
                        )
                        .join('')}</div>`
                    : ''
                }
                <div style="display:flex;justify-content:space-between;font-size:10px;color:#94a3b8">
                  <span>${esc(r.sourceLabel)} · ${esc(r.author)}</span>
                  <a href="${esc(
                    r.url
                  )}" target="_blank" rel="noopener" style="color:#38bdf8;text-decoration:none">View report ↗</a>
                </div>
              </div>`
            )
            .join('')}
          <div style="font-size:10px;color:#94a3b8;margin-top:4px">Approximate pin locations · recent public reports only.</div>
        </div>`
      : '';

  const obsHtml =
    insp.observations.length > 0
      ? `<div class="section-block">
          <div class="section-title"><span>Recent Center Observations (${
            insp.observations.length
          })</span></div>
          ${insp.observations
            .slice(0, 3)
            .map(
              (o) => `<div class="obs-item">
                <div style="display:flex;justify-content:space-between;margin-bottom:2px">
                  <strong>${esc(o.author)}</strong>
                  <span style="color:#94a3b8">${esc(
                    o.date ? o.date.slice(0, 10) : ''
                  )}</span>
                </div>
                <div style="color:#cbd5e1">${esc(o.summary.slice(0, 160))}${
                o.summary.length > 160 ? '…' : ''
              }</div>
              </div>`
            )
            .join('')}
        </div>`
      : '';

  container.innerHTML = `
    <div class="insp-header">
      <div>
        <div class="danger-pill" style="background:${color}">
          ${insp.dangerScore.toFixed(1)} / 5.0 · ${esc(label)}
        </div>
        <div style="font-size:11px;color:#94a3b8;margin-top:5px">
          ${insp.lat.toFixed(4)}°, ${insp.lng.toFixed(4)}° · ${
    ELEVATION_BAND_LABELS[insp.elevationBand]
  }
        </div>
      </div>
      <div style="display:flex;gap:6px;align-items:center;flex-shrink:0">
        <button id="insp-route-btn" class="mini-btn" type="button" title="Plan uphill route from this point">Route from here</button>
        <button id="insp-close-btn" class="close-btn" type="button" aria-label="Close">×</button>
      </div>
    </div>

    <div class="insp-body">
      <div class="metric-grid">
        <div class="stat-box">
          <div class="stat-val">${Math.round(insp.slopeDeg)}°</div>
          <div class="stat-lbl">Slope Angle</div>
        </div>
        <div class="stat-box">
          <div class="stat-val">${insp.aspectCardinal} · ${Math.round(
    insp.aspectDeg
  )}°</div>
          <div class="stat-lbl">Aspect</div>
        </div>
        <div class="stat-box">
          <div class="stat-val">${Math.round(insp.elevationM)} m</div>
          <div class="stat-lbl">${elevFt.toLocaleString()} ft</div>
        </div>
        <div class="stat-box">
          <div class="stat-val">×${insp.steepnessMultiplier.toFixed(2)}</div>
          <div class="stat-lbl">Terrain Mult</div>
        </div>
      </div>

      <div class="section-block">
        <div class="section-title"><span>Why This Slope Has This Rating</span></div>
        <div class="factor-list">${factorsHtml}</div>
      </div>

      ${renderRunoutBlock(insp.runout)}

      <div class="section-block">
        <div class="section-title">
          <span>Avalanche Problems &amp; Aspect Rose</span>
          <span style="font-size:10px;color:#38bdf8">● = this slope</span>
        </div>
        ${problemsHtml}
      </div>

      ${warningHtml}
      ${bulletinHtml}
      ${mediaHtml}
      ${nearbyAvysHtml}
      ${weatherHtml}
      ${snowobsHtml}
      ${snotelHtml}
      ${obsHtml}
    </div>
  `;

  container.classList.remove('hidden');
  container.querySelector('#insp-close-btn')?.addEventListener('click', onClose);
  container
    .querySelector('#insp-route-btn')
    ?.addEventListener('click', () => onStartRouteFromHere(insp.lng, insp.lat));

  const ytToggle = container.querySelector('#insp-yt-toggle') as HTMLButtonElement | null;
  const ytWrap = container.querySelector('#insp-yt-wrap') as HTMLDivElement | null;
  if (ytToggle && ytWrap) {
    ytToggle.addEventListener('click', () => {
      const hidden = ytWrap.classList.toggle('hidden');
      if (!hidden && !ytWrap.querySelector('iframe')) {
        const src = ytWrap.dataset.src;
        if (src) {
          ytWrap.innerHTML = `<iframe src="${esc(
            src
          )}" title="Forecast center videos" loading="lazy" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture" allowfullscreen></iframe>`;
        }
      }
      ytToggle.textContent = hidden ? '▶ Latest Conditions Video' : '✕ Hide Video';
    });
  }
}
