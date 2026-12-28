import { DANGER_COLORS, type PlannedRoute } from '../types';
import { scoreToLevel } from '../terrain/dangerModel';

export function renderRouteProfileSvg(route: PlannedRoute): string {
  const pts = route.points;
  if (pts.length < 2) return '';

  const W = 296;
  const H = 84;
  const padL = 6;
  const padR = 6;
  const padT = 8;
  const padB = 16;

  let minE = Infinity;
  let maxE = -Infinity;
  for (const p of pts) {
    if (p.elevationM < minE) minE = p.elevationM;
    if (p.elevationM > maxE) maxE = p.elevationM;
  }
  const spanE = Math.max(20, maxE - minE);
  const totalD = Math.max(1, route.totalDistanceM);

  const toX = (d: number) => padL + (d / totalD) * (W - padL - padR);
  const toY = (e: number) =>
    H - padB - ((e - minE) / spanE) * (H - padT - padB);

  const segments: string[] = [];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    const x1 = toX(a.cumulativeDistanceM);
    const y1 = toY(a.elevationM);
    const x2 = toX(b.cumulativeDistanceM);
    const y2 = toY(b.elevationM);
    const avgDanger = (a.dangerScore + b.dangerScore) / 2;
    const lvl = scoreToLevel(avgDanger);
    const color = lvl === 0 ? '#22c55e' : DANGER_COLORS[lvl];
    segments.push(
      `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(
        1
      )}" y2="${y2.toFixed(1)}" stroke="${color}" stroke-width="2.6" stroke-linecap="round"/>`
    );
  }

  const areaPts = [
    `${toX(0).toFixed(1)},${(H - padB).toFixed(1)}`,
    ...pts.map(
      (p) => `${toX(p.cumulativeDistanceM).toFixed(1)},${toY(p.elevationM).toFixed(1)}`
    ),
    `${toX(totalD).toFixed(1)},${(H - padB).toFixed(1)}`,
  ].join(' ');

  return `<svg width="100%" viewBox="0 0 ${W} ${H}" style="display:block;background:rgba(2,6,23,0.55);border-radius:8px;">
    <polygon points="${areaPts}" fill="rgba(56, 189, 248, 0.12)"/>
    ${segments.join('')}
    <text x="${padL}" y="${H - 4}" fill="#94a3b8" font-size="9">${Math.round(
    minE
  )} m</text>
    <text x="${W - padR}" y="${H - 4}" text-anchor="end" fill="#94a3b8" font-size="9">${Math.round(
    maxE
  )} m · ${(totalD / 1000).toFixed(2)} km</text>
  </svg>`;
}
