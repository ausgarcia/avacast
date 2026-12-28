import {
  ASPECT_CENTER_DEG,
  ASPECTS,
  DANGER_LABELS,
  ELEVATION_BAND_LABELS,
  type AvalancheProblem,
  type DangerLevel,
  type ElevationBand,
  type NormalizedForecast,
  type OverlayMode,
  type ProblemMatchResult,
  type SlopeFactorContribution,
  type SlopeWeather,
} from '../types';
import { angularDiffDeg, degreesToAspect } from '../sources/geoUtils';

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * Math.max(0, Math.min(1, t));
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/**
 * Physical avalanche terrain steepness multiplier.
 * Slab avalanches overwhelmingly initiate on 30-45 deg slopes,
 * with a ramp from 20-30 deg and taper above 48 deg.
 */
export function steepnessFactor(slopeDeg: number): number {
  if (slopeDeg < 18) return 0;
  if (slopeDeg < 25) return lerp(0, 0.2, smoothstep(18, 25, slopeDeg));
  if (slopeDeg < 30) return lerp(0.2, 0.68, smoothstep(25, 30, slopeDeg));
  if (slopeDeg < 38) return lerp(0.68, 1.08, smoothstep(30, 38, slopeDeg));
  if (slopeDeg < 46) return lerp(1.08, 1.0, smoothstep(38, 46, slopeDeg));
  if (slopeDeg < 56) return lerp(1.0, 0.72, smoothstep(46, 56, slopeDeg));
  return 0.58;
}

export function classifyElevationBand(
  elevM: number,
  treelineM: { lowerMaxM: number; upperMinM: number }
): {
  band: ElevationBand;
  weights: Record<ElevationBand, number>;
} {
  const { lowerMaxM, upperMinM } = treelineM;
  const band: ElevationBand =
    elevM >= upperMinM ? 'upper' : elevM >= lowerMaxM ? 'middle' : 'lower';

  const blend = 140; // smooth +-140m gradient across band boundaries
  const wUpper = smoothstep(upperMinM - blend, upperMinM + blend, elevM);
  const wLower = 1 - smoothstep(lowerMaxM - blend, lowerMaxM + blend, elevM);
  const wMiddle = Math.max(0, 1 - wUpper - wLower);
  const sum = wUpper + wMiddle + wLower || 1;

  return {
    band,
    weights: {
      upper: wUpper / sum,
      middle: wMiddle / sum,
      lower: wLower / sum,
    },
  };
}

/**
 * Computes smooth angular aspect match weight (0..1) against an 8-sector boolean rose row.
 */
export function computeAspectWeight(
  aspectDeg: number,
  row: Record<(typeof ASPECTS)[number], boolean>
): number {
  let activeCount = 0;
  for (const a of ASPECTS) if (row[a]) activeCount++;
  if (activeCount === 0) return 0;
  if (activeCount === 8) return 1;

  // Smooth Gaussian-like interpolation across neighboring 45-deg sectors
  let num = 0;
  let den = 0;
  for (const a of ASPECTS) {
    const diff = angularDiffDeg(aspectDeg, ASPECT_CENTER_DEG[a]);
    if (diff < 68) {
      const k = Math.cos(((diff / 68) * Math.PI) / 2);
      const w = k * k;
      den += w;
      if (row[a]) num += w;
    }
  }
  return den > 0 ? num / den : 0;
}

export function evaluateProblemMatch(
  problem: AvalancheProblem,
  elevM: number,
  aspectDeg: number,
  treelineM: { lowerMaxM: number; upperMinM: number }
): ProblemMatchResult {
  const { weights } = classifyElevationBand(elevM, treelineM);

  // If bulletin gave explicit meter bounds (SLF / Varsom), blend smoothly around those
  let elevWeight = 0;
  let aspectWeight = 0;

  if (
    problem.elevationBoundsM &&
    (problem.elevationBoundsM.lowerBoundM !== undefined ||
      problem.elevationBoundsM.upperBoundM !== undefined)
  ) {
    const lb = problem.elevationBoundsM.lowerBoundM;
    const ub = problem.elevationBoundsM.upperBoundM;
    const aboveLower =
      lb === undefined ? 1 : smoothstep(lb - 120, lb + 120, elevM);
    const belowUpper =
      ub === undefined ? 1 : 1 - smoothstep(ub - 120, ub + 120, elevM);
    elevWeight = aboveLower * belowUpper;
    // Combine aspects from any active band row
    const anyRow = { ...problem.rose.upper };
    for (const a of ASPECTS) {
      anyRow[a] =
        problem.rose.upper[a] || problem.rose.middle[a] || problem.rose.lower[a];
    }
    aspectWeight = computeAspectWeight(aspectDeg, anyRow);
  } else {
    // Evaluate aspect match per elevation band weighted by smooth band membership
    let totalW = 0;
    let totalElev = 0;
    for (const b of ['upper', 'middle', 'lower'] as const) {
      const bw = weights[b];
      if (bw <= 0.001) continue;
      const aw = computeAspectWeight(aspectDeg, problem.rose[b]);
      const bandHasAny = ASPECTS.some((a) => problem.rose[b][a]);
      if (bandHasAny) totalElev += bw;
      totalW += bw * aw;
    }
    elevWeight = totalElev;
    aspectWeight = totalElev > 0 ? totalW / totalElev : 0;
  }

  const combinedWeight = Math.max(0, Math.min(1, elevWeight * aspectWeight));
  const matched = combinedWeight >= 0.35;
  const aspectCard = degreesToAspect(aspectDeg);

  let reason = '';
  if (matched) {
    reason = `Targets ${aspectCard}-facing slopes at ${Math.round(elevM)} m (${Math.round(
      combinedWeight * 100
    )}% exposure)`;
  } else if (elevWeight < 0.35) {
    reason = `Outside this problem's active elevation band (${Math.round(elevM)} m)`;
  } else {
    reason = `Does not target ${aspectCard}-facing aspects`;
  }

  return {
    problem,
    matched,
    aspectMatchWeight: aspectWeight,
    elevationMatchWeight: elevWeight,
    combinedWeight,
    reason,
  };
}

export interface FastSlopeEval {
  dangerScore: number; // 0..5
  dangerLevel: DangerLevel;
  steepnessMultiplier: number;
  baseElevationDanger: DangerLevel;
  elevationBand: ElevationBand;
}

/**
 * Fast inner-loop evaluation used by the per-pixel tile renderer.
 */
export function evaluateSlopeDangerFast(
  elevM: number,
  slopeDeg: number,
  aspectDeg: number,
  forecast: NormalizedForecast | null
): FastSlopeEval {
  const steep = steepnessFactor(slopeDeg);
  const treelineM = forecast?.treelineM ?? { lowerMaxM: 2100, upperMinM: 2700 };
  const { band, weights } = classifyElevationBand(elevM, treelineM);

  if (!forecast || forecast.overallDanger === 0) {
    // No forecast available: subtle terrain-only steepness baseline
    const terrainOnly = steep * 1.1;
    return {
      dangerScore: terrainOnly,
      dangerLevel: scoreToLevel(terrainOnly),
      steepnessMultiplier: steep,
      baseElevationDanger: 0,
      elevationBand: band,
    };
  }

  const baseFloat =
    forecast.elevationDanger.upper * weights.upper +
    forecast.elevationDanger.middle * weights.middle +
    forecast.elevationDanger.lower * weights.lower;
  const baseBandDanger = forecast.elevationDanger[band];

  if (steep <= 0.01) {
    return {
      dangerScore: 0,
      dangerLevel: 0,
      steepnessMultiplier: steep,
      baseElevationDanger: baseBandDanger,
      elevationBand: band,
    };
  }

  // Factor in aspect × elevation avalanche problems
  let problemBoost = 0;
  if (forecast.problems.length > 0) {
    let maxMatch = 0;
    let weightedSum = 0;
    for (const prob of forecast.problems) {
      const m = evaluateProblemMatch(prob, elevM, aspectDeg, treelineM);
      if (m.combinedWeight > maxMatch) maxMatch = m.combinedWeight;
      const sizeFactor = 0.7 + (prob.sizeMax / 5) * 0.5; // D1=0.8..D5=1.2
      weightedSum += m.combinedWeight * prob.likelihoodWeight * sizeFactor;
    }

    if (maxMatch >= 0.25) {
      // Slope is directly in the crosshairs of one or more problems
      problemBoost = Math.min(1.15, weightedSum * 0.65);
    } else {
      // Forecast specifies aspect-specific problems, and this slope avoids them
      problemBoost = -0.55;
    }
  }

  const rawScore = Math.max(0.2, baseFloat + problemBoost) * steep;
  const dangerScore = Math.max(0, Math.min(5, rawScore));

  return {
    dangerScore,
    dangerLevel: scoreToLevel(dangerScore),
    steepnessMultiplier: steep,
    baseElevationDanger: baseBandDanger,
    elevationBand: band,
  };
}

/**
 * Full attribution breakdown when the user clicks/taps a slope.
 */
export function evaluateSlopeWithAttribution(
  elevM: number,
  slopeDeg: number,
  aspectDeg: number,
  forecast: NormalizedForecast | null,
  weather: SlopeWeather | null
): {
  dangerScore: number;
  dangerLevel: DangerLevel;
  steepnessMultiplier: number;
  baseElevationDanger: DangerLevel;
  elevationBand: ElevationBand;
  problemMatches: ProblemMatchResult[];
  factors: SlopeFactorContribution[];
} {
  const fast = evaluateSlopeDangerFast(elevM, slopeDeg, aspectDeg, forecast);
  const treelineM = forecast?.treelineM ?? { lowerMaxM: 2100, upperMinM: 2700 };
  const aspectCard = degreesToAspect(aspectDeg);
  const factors: SlopeFactorContribution[] = [];
  const problemMatches: ProblemMatchResult[] = [];

  // 1. Official forecast base factor
  if (forecast && forecast.overallDanger > 0) {
    factors.push({
      label: `Official Forecast (${ELEVATION_BAND_LABELS[fast.elevationBand]})`,
      detail: `${forecast.centerName} — ${forecast.zoneName}: Level ${fast.baseElevationDanger} (${DANGER_LABELS[fast.baseElevationDanger]})`,
      delta: fast.baseElevationDanger,
      severity: levelToSeverity(fast.baseElevationDanger),
    });
  } else {
    factors.push({
      label: 'No Active Forecast Bulletin',
      detail: 'Outside covered forecast zones or off-season; showing terrain steepness risk only.',
      delta: 0,
      severity: 'info',
    });
  }

  // 2. Terrain steepness factor
  const steepDesc =
    slopeDeg < 20
      ? 'Low-angle terrain (unlikely slab initiation)'
      : slopeDeg < 28
        ? 'Moderate slope (caution near steeper connected terrain)'
        : slopeDeg <= 45
          ? 'Prime avalanche start zone (30°–45° peak slab release)'
          : 'Very steep face (frequent sluffing / shallower slabs)';
  factors.push({
    label: `Terrain Steepness (${Math.round(slopeDeg)}° · ${aspectCard} ${Math.round(aspectDeg)}°)`,
    detail: `${steepDesc} — multiplier ×${fast.steepnessMultiplier.toFixed(2)}`,
    delta: fast.steepnessMultiplier,
    severity:
      slopeDeg >= 30 && slopeDeg <= 45
        ? 'high'
        : slopeDeg >= 25
          ? 'moderate'
          : 'low',
  });

  // 3. Avalanche problem matches
  if (forecast && forecast.problems.length > 0) {
    for (const prob of forecast.problems) {
      const m = evaluateProblemMatch(prob, elevM, aspectDeg, treelineM);
      problemMatches.push(m);
      if (m.matched) {
        factors.push({
          label: `Active Problem: ${prob.name}`,
          detail: `${m.reason} · Likelihood: ${prob.likelihood} · Size: D${prob.sizeMin}–D${prob.sizeMax}`,
          delta: +(m.combinedWeight * prob.likelihoodWeight * 0.65).toFixed(2),
          severity: prob.sizeMax >= 3 ? 'high' : 'considerable',
        });
      }
    }
    if (!problemMatches.some((m) => m.matched)) {
      factors.push({
        label: 'Aspect / Elevation Mitigation',
        detail: `No listed avalanche problems directly target ${aspectCard}-facing slopes at ${Math.round(
          elevM
        )} m.`,
        delta: -0.55,
        severity: 'low',
      });
    }
  }

  // 4. Live Open-Meteo weather / wind-loading modifiers
  let weatherDelta = 0;
  if (weather) {
    if (weather.isWindLoaded && slopeDeg >= 25) {
      weatherDelta += 0.35;
      factors.push({
        label: 'Live Wind-Loading Alert',
        detail: `Wind ${weather.windSpeedKmh} km/h from ${weather.windFromCardinal} (${weather.windDirectionDeg}°) actively loads ${weather.leewardAspect}-facing leeward slopes.`,
        delta: 0.35,
        severity: 'considerable',
      });
    }
    if (weather.snowfall24hCm >= 15 && slopeDeg >= 25) {
      weatherDelta += 0.25;
      factors.push({
        label: 'Recent Storm Loading',
        detail: `${weather.snowfall24hCm} cm snowfall in last 24h (${weather.snowfall72hCm} cm / 72h).`,
        delta: 0.25,
        severity: 'considerable',
      });
    }
    if (weather.freezingLevelM > elevM && slopeDeg >= 25) {
      weatherDelta += 0.15;
      factors.push({
        label: 'Above Freezing Level',
        detail: `Freezing level (${weather.freezingLevelM} m) is above this slope (${Math.round(
          elevM
        )} m), increasing wet-snow instability.`,
        delta: 0.15,
        severity: 'moderate',
      });
    }
  }

  const finalScore = Math.max(0, Math.min(5, fast.dangerScore + weatherDelta));
  return {
    ...fast,
    dangerScore: Math.round(finalScore * 100) / 100,
    dangerLevel: scoreToLevel(finalScore),
    problemMatches,
    factors,
  };
}

export function scoreToLevel(score: number): DangerLevel {
  if (score < 0.35) return 0;
  if (score < 1.35) return 1;
  if (score < 2.25) return 2;
  if (score < 3.2) return 3;
  if (score < 4.2) return 4;
  return 5;
}

function levelToSeverity(
  lvl: DangerLevel
): SlopeFactorContribution['severity'] {
  switch (lvl) {
    case 1:
      return 'low';
    case 2:
      return 'moderate';
    case 3:
      return 'considerable';
    case 4:
      return 'high';
    case 5:
      return 'extreme';
    default:
      return 'info';
  }
}

/**
 * Writes RGBA bytes for a single pixel into `out` at byte offset `idx`.
 */
export function writePixelColor(
  out: Uint8ClampedArray,
  idx: number,
  mode: OverlayMode,
  score: number,
  slopeDeg: number,
  aspectDeg: number
): void {
  if (mode === 'slope') {
    if (slopeDeg < 26) {
      out[idx + 3] = 0;
      return;
    }
    let r = 250, g = 204, b = 21, a = 125;
    if (slopeDeg < 30) {
      r = 250; g = 204; b = 21; a = 135;
    } else if (slopeDeg < 35) {
      r = 249; g = 115; b = 22; a = 165;
    } else if (slopeDeg < 45) {
      r = 239; g = 68; b = 68; a = 190;
    } else if (slopeDeg < 52) {
      r = 168; g = 85; b = 247; a = 190;
    } else {
      r = 59; g = 130; b = 246; a = 185;
    }
    out[idx] = r; out[idx + 1] = g; out[idx + 2] = b; out[idx + 3] = a;
    return;
  }

  if (mode === 'aspect') {
    if (slopeDeg < 22) {
      out[idx + 3] = 0;
      return;
    }
    // N=cool cyan-blue, E=teal, S=warm amber/red, W=violet
    const rad = (aspectDeg * Math.PI) / 180;
    const r = Math.round(135 - 105 * Math.cos(rad) + 30 * Math.sin(rad));
    const g = Math.round(145 + 55 * Math.sin(rad) + 25 * Math.cos(rad));
    const b = Math.round(145 + 100 * Math.cos(rad) - 30 * Math.sin(rad));
    out[idx] = Math.max(0, Math.min(255, r));
    out[idx + 1] = Math.max(0, Math.min(255, g));
    out[idx + 2] = Math.max(0, Math.min(255, b));
    out[idx + 3] = Math.round(lerp(95, 185, smoothstep(22, 38, slopeDeg)));
    return;
  }

  // Default: continuous per-slope danger gradient ('danger')
  if (score < 0.3) {
    out[idx + 3] = 0;
    return;
  }

  // Color stops: 0.3=green, 1.5=lime-yellow, 2.3=yellow, 3.1=orange, 4.0=red, 4.8=magenta
  const stops: Array<[number, number, number, number]> = [
    [0.3, 34, 197, 94],    // Low (green)
    [1.4, 132, 204, 22],   // Low-Moderate
    [2.1, 234, 179, 8],    // Moderate (yellow)
    [3.0, 249, 115, 22],   // Considerable (orange)
    [3.9, 239, 68, 68],    // High (red)
    [4.8, 192, 38, 211],   // Extreme (magenta)
  ];

  let r = stops[stops.length - 1][1];
  let g = stops[stops.length - 1][2];
  let b = stops[stops.length - 1][3];

  for (let i = 0; i < stops.length - 1; i++) {
    const s0 = stops[i];
    const s1 = stops[i + 1];
    if (score >= s0[0] && score <= s1[0]) {
      const t = (score - s0[0]) / (s1[0] - s0[0]);
      r = lerp(s0[1], s1[1], t);
      g = lerp(s0[2], s1[2], t);
      b = lerp(s0[3], s1[3], t);
      break;
    }
  }

  const alpha = lerp(70, 205, smoothstep(0.3, 4.2, score));
  out[idx] = Math.round(r);
  out[idx + 1] = Math.round(g);
  out[idx + 2] = Math.round(b);
  out[idx + 3] = Math.round(alpha);
}
