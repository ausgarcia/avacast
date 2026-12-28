import { ASPECTS, type AspectRose, type ElevationBand } from '../types';

/**
 * Renders a compact 8-aspect x 3-elevation Avalanche Rose SVG.
 * Rings (inner -> outer): Alpine (upper), Treeline (middle), Below Treeline (lower).
 * Draws a bright target crosshair dot at the clicked slope's (aspectDeg, elevationBand).
 */
export function renderAspectRoseSvg(
  rose: AspectRose,
  slopeAspectDeg: number,
  slopeBand: ElevationBand,
  size = 86
): string {
  const cx = size / 2;
  const cy = size / 2;
  const rOuter = size * 0.4;
  const rings: Array<{ band: ElevationBand; r0: number; r1: number }> = [
    { band: 'upper', r0: 4, r1: rOuter * 0.4 },
    { band: 'middle', r0: rOuter * 0.4, r1: rOuter * 0.7 },
    { band: 'lower', r0: rOuter * 0.7, r1: rOuter },
  ];

  const wedgePath = (r0: number, r1: number, startDeg: number, endDeg: number) => {
    const toRad = (d: number) => ((d - 90) * Math.PI) / 180;
    const a0 = toRad(startDeg);
    const a1 = toRad(endDeg);
    const x0 = cx + r0 * Math.cos(a0);
    const y0 = cy + r0 * Math.sin(a0);
    const x1 = cx + r1 * Math.cos(a0);
    const y1 = cy + r1 * Math.sin(a0);
    const x2 = cx + r1 * Math.cos(a1);
    const y2 = cy + r1 * Math.sin(a1);
    const x3 = cx + r0 * Math.cos(a1);
    const y3 = cy + r0 * Math.sin(a1);
    return `M${x0.toFixed(1)},${y0.toFixed(1)} L${x1.toFixed(1)},${y1.toFixed(
      1
    )} A${r1.toFixed(1)},${r1.toFixed(1)} 0 0,1 ${x2.toFixed(1)},${y2.toFixed(
      1
    )} L${x3.toFixed(1)},${y3.toFixed(1)} A${r0.toFixed(1)},${r0.toFixed(
      1
    )} 0 0,0 ${x0.toFixed(1)},${y0.toFixed(1)} Z`;
  };

  const wedges: string[] = [];
  for (const ring of rings) {
    for (let i = 0; i < 8; i++) {
      const asp = ASPECTS[i];
      const active = rose[ring.band][asp];
      const center = i * 45;
      const d = wedgePath(ring.r0, ring.r1, center - 22.5, center + 22.5);
      const fill = active ? 'rgba(249, 115, 22, 0.85)' : 'rgba(30, 41, 59, 0.85)';
      wedges.push(
        `<path d="${d}" fill="${fill}" stroke="#0f172a" stroke-width="0.9"/>`
      );
    }
  }

  // Target marker for the clicked slope
  const targetRing = rings.find((r) => r.band === slopeBand) || rings[1];
  const rMid = (targetRing.r0 + targetRing.r1) / 2;
  const rad = ((slopeAspectDeg - 90) * Math.PI) / 180;
  const tx = cx + rMid * Math.cos(rad);
  const ty = cy + rMid * Math.sin(rad);

  const labelR = rOuter + 7.5;
  const labels = [
    { txt: 'N', x: cx, y: cy - labelR + 3 },
    { txt: 'E', x: cx + labelR, y: cy + 3 },
    { txt: 'S', x: cx, y: cy + labelR + 3 },
    { txt: 'W', x: cx - labelR, y: cy + 3 },
  ]
    .map(
      (l) =>
        `<text x="${l.x.toFixed(1)}" y="${l.y.toFixed(
          1
        )}" text-anchor="middle" fill="#94a3b8" font-size="8.5" font-weight="700">${
          l.txt
        }</text>`
    )
    .join('');

  return `<svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" aria-label="Aspect-Elevation Rose">
    ${wedges.join('')}
    ${labels}
    <circle cx="${tx.toFixed(1)}" cy="${ty.toFixed(
    1
  )}" r="3.4" fill="#38bdf8" stroke="#0b0f17" stroke-width="1.3"/>
  </svg>`;
}
