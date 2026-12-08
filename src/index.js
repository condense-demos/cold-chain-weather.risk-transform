// TRANSFORM — correlate telemetry + weather + fleet metadata, window, aggregate, score, recommend.
//
//   cw.telemetry.raw ─┐
//   cw.weather.alerts ─┼─►  [ this transform ]  ─►  cw.risk.enriched  (vehicle | fleet | driver-alert records)
//   cw.fleet.meta ────┘
import fs from 'node:fs';
import { env, envNum, log, enforceRetention, logProduced, LOG_EVENTS, kafka, ensureTopics, waitForTopics, startHealth, onShutdown } from './common.js';
import { Windower } from './windowing.js';
import { assess, LEVEL_RANK } from './assess.js';
import { normalizeAlert } from './alerts.js';
import pkg from '../package.json' with { type: 'json' };

const T_TELEMETRY = env('TOPIC_TELEMETRY', 'cw.telemetry.raw');
const T_WEATHER = env('TOPIC_WEATHER', 'cw.weather.alerts');
const T_META = env('TOPIC_META', 'cw.fleet.meta');
const T_OUT = env('TOPIC_ENRICHED', 'cw.risk.enriched');
const ETA_TIME_SCALE = envNum('ETA_TIME_SCALE', 1); // demo only: matches ETAs to a sped-up simulator

const rules = JSON.parse(fs.readFileSync(env('RULES_FILE', new URL('../config/rules.json', import.meta.url).pathname), 'utf8'));
const windower = new Windower(rules.window.sizeSec, rules.window.latenessSec);

const k = kafka('cold-chain-weather.risk-transform');
const consumer = k.consumer({ groupId: env('GROUP_ID', 'cold-chain-weather.risk-transform'), sessionTimeout: 30000 });
const producer = k.producer();

// ---- state ----
const metaByVehicle = new Map();
const alertsById = new Map();
const vehState = new Map(); // vehicleId -> { history:[{t,avg}], excursionMin, lastLevel, lastAlertAt, lastTopId, last: record }
const counts = { telemetry: 0, weather: 0, meta: 0, windows: 0, driverAlerts: 0 };

const pipelineInfo = () => ({
  transform: pkg.name, version: pkg.version, ruleSet: rules.version,
  windowSec: rules.window.sizeSec, units: rules.display?.units ?? 'imperial', processed: { ...counts }, lateDropped: windower.lateDropped,
});

const tele = { n: 0, vehicles: new Set(), lastOffset: null };
function onMessage(topic, value, partition, offset) {
  let m;
  try { m = JSON.parse(value); } catch { return; }
  if (topic === T_TELEMETRY) { counts.telemetry++; windower.add(m); tele.n++; tele.vehicles.add(m.vehicleId); tele.lastOffset = `p${partition}@${offset}`; }
  else if (topic === T_WEATHER) {
    counts.weather++;
    if (LOG_EVENTS) log('info', `CONSUMED weather ${m.status}`, { topic, offset: `p${partition}@${offset}`, eventId: m.eventId, type: m.type, severity: m.severity, location: m.location?.name });
    if (m.status === 'CLEARED') alertsById.delete(m.eventId); else alertsById.set(m.eventId, normalizeAlert(m));
  } else if (topic === T_META) { counts.meta++; if (LOG_EVENTS) log('info', 'CONSUMED fleet meta', { topic, offset: `p${partition}@${offset}`, vehicleId: m.vehicleId, cargo: m.cargo?.description }); metaByVehicle.set(m.vehicleId, m); }
}

function processWindow(agg, now) {
  const meta = metaByVehicle.get(agg.vehicleId);
  const st = vehState.get(agg.vehicleId) ?? { history: [], excursionMin: 0, alertedLevel: 'LOW', alertedHazard: null, lastAlertAt: 0 };
  vehState.set(agg.vehicleId, st);
  if (agg.tempAvg !== null) { st.history.push({ t: agg.start, avg: agg.tempAvg }); st.history = st.history.slice(-30); }

  const a = assess({ agg, meta, alerts: [...alertsById.values()], history: st.history, rules, etaScale: ETA_TIME_SCALE, now });
  if (a.temp.excursion) st.excursionMin += rules.window.sizeSec / 60;

  const top = a.hazards[0] ?? null;
  const cargo = meta?.cargo;
  const atRisk = LEVEL_RANK[a.risk.level] >= LEVEL_RANK.HIGH;
  const record = {
    recordType: 'vehicle',
    vehicleId: agg.vehicleId,
    plate: meta?.plate ?? null,
    model: meta?.model ?? null,
    driver: meta?.driver ? { name: meta.driver.name } : null,
    cargo: cargo ?? null,
    route: meta?.route ?? null,
    metaMissing: !meta,
    window: { start: new Date(agg.start).toISOString(), end: new Date(agg.end).toISOString(), samples: agg.n },
    position: { lat: agg.last.lat, lon: agg.last.lon, headingDeg: agg.last.headingDeg ?? 0 },
    speed: { avgKmh: +agg.speedAvg.toFixed(1), maxKmh: +agg.speedMax.toFixed(1) },
    cargoTemp: agg.tempAvg === null ? null : {
      avgC: +agg.tempAvg.toFixed(2), minC: +agg.tempMin.toFixed(2), maxC: +agg.tempMax.toFixed(2),
      slopeCPerMin: a.temp.slopeCPerMin, rangeMinC: a.temp.rangeMinC, rangeMaxC: a.temp.rangeMaxC,
      excursion: a.temp.excursion, rising: a.temp.rising, excursionMinutes: +st.excursionMin.toFixed(2),
    },
    fuelPct: agg.last.fuelPct ?? null,
    routeProgress: a.routeProgress,
    hazards: a.hazards,
    risk: a.risk,
    kpis: {
      etaToHazardMin: top ? top.etaMin : null,
      valueAtRiskUsd: atRisk ? (cargo?.valueUsd ?? 0) : 0,
      cargoTempExcursionMin: +st.excursionMin.toFixed(2),
      overspeedForConditions: a.overspeed,
    },
    business: a.business,
    recommendation: a.recommendation,
    ts: new Date(now).toISOString(),
    pipeline: pipelineInfo(),
  };
  record.ruleTrace = a.ruleTrace;
  st.last = record;

  // Driver alert, with hysteresis so a vehicle hovering around a level boundary doesn't spam:
  // alert on first reaching the threshold, on a higher level than last alerted, on a new top hazard,
  // or as a periodic reminder while the risk persists. Re-arms once risk drops below the threshold.
  let driverAlert = null;
  const minRank = LEVEL_RANK[rules.driverAlerts.minLevel];
  if (LEVEL_RANK[a.risk.level] >= minRank) {
    const escalated = LEVEL_RANK[a.risk.level] > LEVEL_RANK[st.alertedLevel];
    const newHazard = !!top && top.eventId !== st.alertedHazard;
    const repeat = now - st.lastAlertAt >= rules.driverAlerts.repeatMin * 60000;
    if (escalated || newHazard || repeat) {
      st.lastAlertAt = now;
      st.alertedLevel = a.risk.level;
      st.alertedHazard = top?.eventId ?? st.alertedHazard;
      counts.driverAlerts++;
      const reason = escalated ? 'escalated to a higher level' : newHazard ? 'new top hazard' : `periodic repeat [driverAlerts.repeatMin ${rules.driverAlerts.repeatMin}]`;
      driverAlert = {
        reason,
        recordType: 'driver-alert',
        alertId: `${agg.vehicleId}-${now}`,
        ts: new Date(now).toISOString(),
        vehicleId: agg.vehicleId,
        driverName: meta?.driver?.name ?? null,
        driverPhone: meta?.driver?.phone ?? null,
        level: a.risk.level,
        score: a.risk.score,
        title: a.recommendation.headline,
        message: a.recommendation.driverMessage,
        actions: a.recommendation.actions,
        hazard: top ? { eventId: top.eventId, type: top.type, locationName: top.locationName, etaMin: top.etaMin } : null,
        channel: 'sms',
        pipeline: pipelineInfo(),
      };
    }
  } else {
    st.alertedLevel = 'LOW';
    st.alertedHazard = null;
  }
  return { record, driverAlert };
}

function fleetRecord(now) {
  const vs = [...vehState.values()].map((s) => s.last).filter(Boolean);
  const hazards = new Map();
  for (const v of vs) for (const h of v.hazards) hazards.set(h.eventId, h);
  // Also expose weather that no truck is currently affected by (useful for the map).
  for (const a of alertsById.values()) {
    if (a.status === 'ACTIVE' && !hazards.has(a.eventId))
      hazards.set(a.eventId, { eventId: a.eventId, type: a.type, label: a.label, severity: a.severity, locationName: a.location.name, lat: a.location.lat, lon: a.location.lon, radiusKm: a.radiusKm, headline: a.headline, simulated: !!a.simulated, relation: null });
  }
  const scores = vs.map((v) => v.risk.score);
  return {
    recordType: 'fleet',
    ts: new Date(now).toISOString(),
    vehiclesTotal: vs.length,
    vehiclesAtRisk: vs.filter((v) => LEVEL_RANK[v.risk.level] >= LEVEL_RANK.HIGH).length,
    valueAtRiskUsd: vs.reduce((s, v) => s + v.kpis.valueAtRiskUsd, 0),
    cargoValueUsd: vs.reduce((s, v) => s + (v.cargo?.valueUsd ?? 0), 0),
    avgRiskScore: scores.length ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length) : 0,
    tempExcursions: vs.filter((v) => v.cargoTemp?.excursion).length,
    activeHazards: [...hazards.values()],
    business: {
      exposureUsd: vs.reduce((n, v) => n + (v.business?.totalExposureUsd ?? 0), 0),
      protectedUsd: vs.reduce((n, v) => n + (v.business?.protectedUsd ?? 0), 0),
      actionCostUsd: vs.reduce((n, v) => n + (v.business?.actionCostUsd ?? 0), 0),
      netBenefitUsd: vs.reduce((n, v) => n + (v.business?.netBenefitUsd ?? 0), 0),
      holds: vs.filter((v) => v.business?.recommended === 'HOLD').length,
      slowdowns: vs.filter((v) => v.business?.recommended === 'SLOW').length,
      driverAlerts: counts.driverAlerts,
      assumptions: { delayCostPerHourUsd: rules.business.delayCostPerHourUsd, lossRateByLevel: rules.business.lossRateByLevel, excursionLossRate: rules.business.excursionLossRate, note: rules.business.note },
    },
    pipeline: pipelineInfo(),
  };
}

async function tick() {
  const now = Date.now();
  for (const [id, a] of alertsById) if (Date.parse(a.endsAt) < now) alertsById.delete(id); // prune expired
  const due = windower.closeDue(now);
  if (!due.length) return;
  const messages = [];
  for (const agg of due) {
    counts.windows++;
    const { record, driverAlert } = processWindow(agg, now);
    messages.push({ key: record.vehicleId, value: JSON.stringify(record) });
    if (LOG_EVENTS) log('info', 'WINDOW CLOSED -> scored', { vehicleId: record.vehicleId, window: `${record.window.start}..${record.window.end}`, samples: record.window.samples, risk: `${record.risk.score} ${record.risk.level}`, hazard: record.hazards[0] ? `${record.hazards[0].type} ${record.hazards[0].relation} ${record.hazards[0].locationName}` : 'none', decision: record.recommendation?.decision, netBenefitUsd: record.business?.netBenefitUsd });
    if (LOG_EVENTS) {
      log('info', 'RULES FIRED', { vehicleId: record.vehicleId, ruleSet: rules.version, rules: record.ruleTrace });
      if (driverAlert) log('info', 'DRIVER ALERT RULE', { vehicleId: record.vehicleId, rule: `risk ${record.risk.level} >= driverAlerts.minLevel ${rules.driverAlerts.minLevel}; trigger: ${driverAlert.reason}`, title: driverAlert.title });
    }
    if (driverAlert) messages.push({ key: record.vehicleId, value: JSON.stringify(driverAlert) });
  }
  messages.push({ key: 'fleet', value: JSON.stringify(fleetRecord(now)) });
  try { const acks = await producer.send({ topic: T_OUT, messages }); logProduced(T_OUT, acks, messages.length); }
  catch (e) { log('error', 'produce failed', { err: String(e) }); }
}

await ensureTopics(k, [T_TELEMETRY, T_WEATHER, T_META, T_OUT]);
enforceRetention(k, [T_TELEMETRY, T_WEATHER, T_META, T_OUT]);
await waitForTopics(k, [T_TELEMETRY, T_WEATHER, T_META]);
await producer.connect();
await consumer.connect();
await consumer.subscribe({ topic: T_META, fromBeginning: true });
await consumer.subscribe({ topic: T_WEATHER, fromBeginning: true });
await consumer.subscribe({ topic: T_TELEMETRY, fromBeginning: false });
await consumer.run({ eachMessage: async ({ topic, partition, message }) => onMessage(topic, message.value.toString(), partition, message.offset) });

// STATE RECOVERY: weather alerts and vehicle metadata are "state" topics. After a redeploy
// (new transform version) the committed group offset would skip them, so rewind both to the
// earliest retained offset and rebuild state by replay. Telemetry resumes from the committed offset.
{
  const admin = k.admin();
  await admin.connect();
  for (const topic of [T_META, T_WEATHER]) {
    for (const { partition, low } of await admin.fetchTopicOffsets(topic)) consumer.seek({ topic, partition, offset: low });
  }
  await admin.disconnect();
  log('info', 'state topics rewound for replay', { topics: [T_META, T_WEATHER] });
}

startHealth(() => ({ version: pkg.version, ruleSet: rules.version, vehicles: metaByVehicle.size, activeAlerts: alertsById.size, ...counts }));
const timer = setInterval(() => tick().catch((e) => log('error', 'tick failed', { err: String(e) })), 1000);
setInterval(() => {
  if (LOG_EVENTS && tele.n) { log('info', 'CONSUMED telemetry (last 5s)', { topic: T_TELEMETRY, events: tele.n, vehicles: [...tele.vehicles].join(','), lastOffset: tele.lastOffset }); tele.n = 0; tele.vehicles.clear(); }
}, 5000);
setInterval(() => log('info', 'stats', { ...counts, vehicles: metaByVehicle.size, alerts: alertsById.size, lateDropped: windower.lateDropped }), 30000);
log('info', 'risk transform started', { version: pkg.version, ruleSet: rules.version, window: rules.window, etaScale: ETA_TIME_SCALE });
onShutdown(async () => { clearInterval(timer); await consumer.disconnect(); await producer.disconnect(); });
