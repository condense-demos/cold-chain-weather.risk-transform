// Core correlation + scoring. Pure function: (window aggregate, vehicle meta, active weather, history) -> assessment.
import { buildPath, project, haversineKm } from './geo.js';
import { recommend } from './recommend.js';
import { makeUnits } from './units.js';
import { decide } from './business.js';

const pathCache = new Map();
function routePath(route) {
  if (!route?.waypoints?.length) return null;
  const key = route.id + ':' + route.waypoints.length;
  if (!pathCache.has(key)) pathCache.set(key, buildPath(route.waypoints));
  return pathCache.get(key);
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const levelOf = (score, L) => (score >= L.critical ? 'CRITICAL' : score >= L.high ? 'HIGH' : score >= L.moderate ? 'MODERATE' : 'LOW');
export const LEVEL_RANK = { LOW: 0, MODERATE: 1, HIGH: 2, CRITICAL: 3 };

function proximityFactor(etaMin, table) {
  return table.find((r) => etaMin <= r.maxEtaMin);
}

/** Linear-regression slope (°C/min) over the last N window averages. */
export function tempSlope(history, n) {
  const pts = history.slice(-n);
  if (pts.length < 3) return 0;
  const t0 = pts[0].t;
  const xs = pts.map((p) => (p.t - t0) / 60000), ys = pts.map((p) => p.avg);
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length, my = ys.reduce((a, b) => a + b, 0) / ys.length;
  const num = xs.reduce((a, x, i) => a + (x - mx) * (ys[i] - my), 0);
  const den = xs.reduce((a, x) => a + (x - mx) ** 2, 0);
  return den ? num / den : 0;
}

/**
 * @param agg    { n, speedAvg, speedMax, tempMin, tempMax, tempAvg, last:{lat,lon,headingDeg,fuelPct,ts} }
 * @param meta   vehicle meta from the fleet DB (may be undefined)
 * @param alerts active weather events (array)
 * @param history [{t, avg}] recent temp window averages (oldest -> newest), including this window
 */
export function assess({ agg, meta, alerts, history, rules, etaScale = 1, now = Date.now() }) {
  const pos = { lat: agg.last.lat, lon: agg.last.lon };
  const path = routePath(meta?.route);
  const vProj = path ? project(path, pos) : null;
  const speed = Math.max(agg.speedAvg, rules.correlation.minSpeedKmh);

  // ---- 1. Correlate weather with position / route ----
  const hazards = [];
  const trace = []; // readable record of every rule that fired, in evaluation order (logged by the transform)
  for (const a of alerts) {
    if (a.status !== 'ACTIVE' || new Date(a.endsAt).getTime() < now) continue;
    const loc = a.location;
    const direct = haversineKm(pos, loc);
    let relation = null, distToEdge = 0;
    if (direct <= a.radiusKm) {
      relation = 'INSIDE';
    } else if (path) {
      const aProj = project(path, loc);
      const onRoute = aProj.offKm <= a.radiusKm + rules.correlation.corridorKm;
      const ahead = aProj.alongKm - vProj.alongKm;
      if (onRoute && ahead > 0) {
        distToEdge = Math.max(0, ahead - a.radiusKm);
        if (distToEdge <= rules.correlation.lookaheadKm) relation = 'AHEAD';
      }
    } else if (direct <= a.radiusKm + rules.correlation.nearbyFallbackKm) {
      relation = 'NEARBY';
      distToEdge = direct - a.radiusKm;
    }
    if (!relation) continue;
    const etaMin = relation === 'INSIDE' ? 0 : (distToEdge / speed) * 60 / etaScale;
    if (relation !== 'INSIDE' && now + etaMin * 60000 > new Date(a.endsAt).getTime()) continue; // will have cleared by then
    const base = rules.severityPoints[a.severity] ?? 0;
    const prox = proximityFactor(etaMin, rules.proximity);
    const typeW = rules.typeWeight[a.type] ?? 1;
    const score = base * prox.factor * typeW;
    trace.push(`correlation: ${a.type} sev ${a.severity} at ${loc.name} is ${relation}${relation === 'INSIDE' ? '' : ` (${distToEdge.toFixed(0)} km ahead, eta ${etaMin.toFixed(0)} min)`}; points ${base} [severityPoints.${a.severity}] x ${prox.factor} [proximity eta<=${prox.maxEtaMin === 100000 ? 'any' : prox.maxEtaMin}] x ${typeW} [typeWeight.${a.type}] = ${score.toFixed(1)}`);
    hazards.push({
      eventId: a.eventId, type: a.type, label: a.label, severity: a.severity, relation,
      distanceKm: +(relation === 'INSIDE' ? 0 : distToEdge).toFixed(1), etaMin: +etaMin.toFixed(1),
      locationName: loc.name, lat: loc.lat, lon: loc.lon, radiusKm: a.radiusKm,
      headline: a.headline, simulated: !!a.simulated, endsAt: a.endsAt, score,
    });
  }
  hazards.sort((x, y) => y.score - x.score);
  const top = hazards[0] || null;

  // ---- 2. Weather score, scaled by how sensitive the cargo is ----
  const cargo = meta?.cargo;
  const cargoMult = 1 + ((cargo?.sensitivity ?? 1) - 1) * rules.cargoSensitivityStep;
  const weatherRaw = top ? Math.min(100, top.score + 0.15 * hazards.slice(1).reduce((s, h) => s + h.score, 0)) : 0;
  const weatherPts = Math.min(100, weatherRaw * cargoMult);
  if (top) trace.push(`weather: top hazard ${top.type} ${top.score.toFixed(1)}${hazards.length > 1 ? ` + 0.15 x ${hazards.length - 1} other hazard(s)` : ''} x cargo multiplier ${cargoMult.toFixed(2)} [cargoSensitivityStep, sensitivity ${cargo?.sensitivity ?? 1}] = ${weatherPts.toFixed(1)} pts`);
  else trace.push('weather: no hazard on route or in range -> 0 pts');

  // ---- 3. Cargo temperature ----
  const T = rules.temperature;
  const slope = tempSlope(history, T.trendWindowPoints);
  const rangeMinC = cargo?.tempMinC ?? null, rangeMaxC = cargo?.tempMaxC ?? null;
  let excursion = false, tempPts = 0;
  if (rangeMaxC !== null && agg.tempMax !== null) {
    const dev = Math.max(agg.tempMax - rangeMaxC, rangeMinC - agg.tempMin);
    if (dev > 0) {
      excursion = true;
      tempPts = Math.min(T.excursionCap, T.excursionBase + T.perDegree * dev);
      trace.push(`temperature: EXCURSION ${dev.toFixed(1)} C outside ${rangeMinC}..${rangeMaxC} C; ${T.excursionBase} [excursionBase] + ${T.perDegree} [perDegree] x ${dev.toFixed(1)}, capped ${T.excursionCap} = ${tempPts.toFixed(1)} pts`);
    } else {
      const margin = Math.min(rangeMaxC - agg.tempMax, agg.tempMin - rangeMinC);
      if (margin < T.marginWarnC) { tempPts = T.marginPoints * (1 - margin / T.marginWarnC); trace.push(`temperature: within ${margin.toFixed(1)} C of range limit (< marginWarnC ${T.marginWarnC}); ${T.marginPoints} [marginPoints] x (1 - ${margin.toFixed(1)}/${T.marginWarnC}) = ${tempPts.toFixed(1)} pts`); }
    }
  }
  const rising = !excursion && slope > T.trendThresholdCPerMin;
  if (rising) { tempPts += T.trendPoints; trace.push(`temperature: rising ${slope.toFixed(2)} C/min > trendThresholdCPerMin ${T.trendThresholdCPerMin}; +${T.trendPoints} [trendPoints]`); }

  // ---- 4. Speed vs conditions ----
  let speedPts = 0, advisory = null, overspeed = false;
  if (top && (top.relation === 'INSIDE' || top.etaMin <= rules.speed.etaMinForSpeedRule)) {
    advisory = rules.speed.advisoryKmh[top.severity] ?? null;
    if (advisory && agg.speedAvg > advisory) { overspeed = true; speedPts = rules.speed.overspeedPoints; trace.push(`speed: ${agg.speedAvg.toFixed(0)} km/h > advisory ${advisory} km/h [speed.advisoryKmh.${top.severity}]; +${speedPts} [overspeedPoints]`); }
  }

  const score = Math.round(clamp(weatherPts + tempPts + speedPts, 0, 100));
  const level = levelOf(score, rules.levels);
  const L = rules.levels;
  trace.push(`score: weather ${Math.round(weatherPts)} + temperature ${Math.round(tempPts)} + speed ${speedPts} = ${score} -> ${level} [levels: moderate>=${L.moderate}, high>=${L.high}, critical>=${L.critical}]`);

  // ---- 5. Route context + recommendation ----
  let routeProgress = null, haltName = null;
  if (path) {
    const wps = path.waypoints;
    const next = wps.find((_, i) => path.cum[i] > vProj.alongKm + 0.5);
    routeProgress = { alongKm: +vProj.alongKm.toFixed(1), totalKm: +path.lengthKm.toFixed(1), pct: Math.round((vProj.alongKm / path.lengthKm) * 100), nextWaypoint: next?.name ?? null, offRouteKm: +vProj.offKm.toFixed(1) };
    if (top?.relation === 'AHEAD') {
      const aAlong = project(path, { lat: top.lat, lon: top.lon }).alongKm - top.radiusKm;
      // A safe halt is ahead of the vehicle, before the hazard, and not inside any significant (severity >= 2) hazard zone.
      const halts = wps.filter((w, i) => path.cum[i] > vProj.alongKm + 1 && path.cum[i] < aAlong
        && !hazards.some((hz) => hz.severity >= 2 && haversineKm(w, { lat: hz.lat, lon: hz.lon }) <= hz.radiusKm));
      haltName = halts.length ? halts[halts.length - 1].name : null;
    }
  }
  const tempStatus = { excursion, rising, slopeCPerMin: slope, maxC: agg.tempMax, rangeMinC, rangeMaxC };
  const vehicleInfo = { cargo: cargo ?? { description: 'cargo' }, driver: meta?.driver };
  const business = decide({ top, weatherLevel: levelOf(weatherPts, rules.levels), excursion, meta, speedKmh: agg.speedAvg, advisoryKmh: advisory, haltName, rules, etaScale, now });
  const wLevel = levelOf(weatherPts, rules.levels);
  trace.push(`decision: weather level ${wLevel} -> loss rate ${rules.business.lossRateByLevel[wLevel] ?? 0} [business.lossRateByLevel]; options ${business.options.map((o) => `${o.id} net $${o.netBenefitUsd}`).join(', ')}; best = ${business.recommended}`);
  const recommendation = recommend({ vehicle: vehicleInfo, top, tempStatus, advisorySpeedKmh: advisory, haltName, level, units: makeUnits(rules.display?.units), decision: business.recommended, holdMin: business.holdMin });

  return {
    hazards: hazards.map(({ score: _s, ...h }) => h),
    risk: {
      score, level, cargoMultiplier: +cargoMult.toFixed(2),
      components: { weather: Math.round(weatherPts), temperature: Math.round(tempPts), speed: speedPts },
    },
    temp: { slopeCPerMin: +slope.toFixed(3), excursion, rising, rangeMinC, rangeMaxC },
    routeProgress,
    overspeed,
    business,
    recommendation,
    ruleTrace: trace,
  };
}
