import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { assess, tempSlope } from '../src/assess.js';
import { Windower } from '../src/windowing.js';
import { project, buildPath } from '../src/geo.js';

const rules = JSON.parse(fs.readFileSync(new URL('../config/rules.json', import.meta.url)));
const route = {
  id: 'LA-OAK', name: 'test',
  waypoints: [
    { name: 'Los Angeles', lat: 34.0522, lon: -118.2437 }, { name: 'Santa Clarita', lat: 34.3917, lon: -118.5426 },
    { name: 'Grapevine', lat: 34.8419, lon: -118.8651 }, { name: 'Bakersfield', lat: 35.3733, lon: -119.0187 },
    { name: 'Tracy', lat: 37.7397, lon: -121.4252 }, { name: 'Oakland', lat: 37.8044, lon: -122.2712 },
  ],
};
const meta = {
  vehicleId: 'T1', driver: { name: 'Marcus' }, route,
  cargo: { description: 'Vaccines', sensitivity: 5, tempMinC: 2, tempMaxC: 8, valueUsd: 100000 },
};
const NOW = Date.parse('2026-12-07T12:00:00Z');
const storm = {
  eventId: 'grapevine:THUNDERSTORM', status: 'ACTIVE', type: 'THUNDERSTORM', label: 'Thunderstorm', severity: 4,
  location: { id: 'grapevine', name: 'Grapevine', lat: 34.8419, lon: -118.8651 }, radiusKm: 30,
  endsAt: new Date(NOW + 3 * 3600e3).toISOString(), headline: 'Storm',
};
const agg = (o = {}) => ({ n: 5, speedAvg: 60, speedMax: 65, tempMin: 4.8, tempMax: 5.2, tempAvg: 5, last: { lat: 34.3917, lon: -118.5426 }, ...o }); // Santa Clarita
const flat = [{ t: 0, avg: 5 }, { t: 10000, avg: 5 }, { t: 20000, avg: 5 }];

test('calm: no alerts, in-range temp -> LOW risk', () => {
  const a = assess({ agg: agg(), meta, alerts: [], history: flat, rules, now: NOW });
  assert.equal(a.risk.level, 'LOW');
  assert.equal(a.hazards.length, 0);
});

test('storm ahead on route is correlated with an ETA and raises risk', () => {
  const a = assess({ agg: agg(), meta, alerts: [storm], history: flat, rules, now: NOW });
  assert.equal(a.hazards[0].relation, 'AHEAD');
  assert.ok(a.hazards[0].etaMin > 15 && a.hazards[0].etaMin < 120, `eta ${a.hazards[0].etaMin}`);
  assert.ok(['MODERATE', 'HIGH'].includes(a.risk.level), `a storm ~1h away is a heads-up, got ${a.risk.level}`);
  assert.match(a.recommendation.headline, /Thunderstorm/);
  assert.ok(a.recommendation.actions.some((x) => /Reduce speed/.test(x)));
});

test('imminent storm (<15 min) escalates to HIGH/CRITICAL and suggests a halt', () => {
  const a = assess({ agg: agg({ last: { lat: 34.52, lon: -118.64 } }), meta, alerts: [storm], history: flat, rules, now: NOW });
  assert.equal(a.hazards[0].relation, 'AHEAD');
  assert.ok(a.hazards[0].etaMin < 15, `eta ${a.hazards[0].etaMin}`);
  assert.ok(['HIGH', 'CRITICAL'].includes(a.risk.level), a.risk.level);
});

test('storm behind the vehicle is ignored', () => {
  const a = assess({ agg: agg({ last: { lat: 37.8044, lon: -122.2712 } }), meta, alerts: [storm], history: flat, rules, now: NOW });
  assert.equal(a.hazards.length, 0);
});

test('storm far off the route corridor is ignored', () => {
  const far = { ...storm, location: { id: 'phoenix', name: 'Phoenix', lat: 33.45, lon: -112.07 } };
  assert.equal(assess({ agg: agg(), meta, alerts: [far], history: flat, rules, now: NOW }).hazards.length, 0);
});

test('inside the storm: INSIDE, eta 0, overspeed flagged against advisory', () => {
  const a = assess({ agg: agg({ last: { lat: 34.8419, lon: -118.8651 }, speedAvg: 110 }), meta, alerts: [storm], history: flat, rules, now: NOW });
  assert.equal(a.hazards[0].relation, 'INSIDE');
  assert.equal(a.hazards[0].etaMin, 0);
  assert.equal(a.overspeed, true);
});

test('cleared / expired alerts are ignored', () => {
  assert.equal(assess({ agg: agg(), meta, alerts: [{ ...storm, status: 'CLEARED' }], history: flat, rules, now: NOW }).hazards.length, 0);
  assert.equal(assess({ agg: agg(), meta, alerts: [{ ...storm, endsAt: new Date(NOW - 1000).toISOString() }], history: flat, rules, now: NOW }).hazards.length, 0);
});

test('temperature excursion scores high even with no weather, and drives the recommendation', () => {
  const a = assess({ agg: agg({ tempMin: 9.5, tempMax: 10, tempAvg: 9.8 }), meta, alerts: [], history: flat, rules, now: NOW });
  assert.equal(a.temp.excursion, true);
  assert.ok(a.risk.score >= 60);
  assert.match(a.recommendation.actions[0], /outside 36–46°F/);
});

test('weather + sensitive cargo scores higher than weather + hardy cargo', () => {
  const hardy = { ...meta, cargo: { ...meta.cargo, sensitivity: 1 } };
  const s = assess({ agg: agg(), meta, alerts: [storm], history: flat, rules, now: NOW }).risk.score;
  const h = assess({ agg: agg(), meta: hardy, alerts: [storm], history: flat, rules, now: NOW }).risk.score;
  assert.ok(s >= h);
});

test('missing metadata still produces an assessment (degraded, no route)', () => {
  const a = assess({ agg: agg({ last: { lat: 34.8419, lon: -118.8651 } }), meta: undefined, alerts: [storm], history: flat, rules, now: NOW });
  assert.equal(a.hazards[0].relation, 'INSIDE');
});

test('temp slope detects a rising trend in °C/min', () => {
  const h = [0, 1, 2, 3, 4, 5].map((i) => ({ t: i * 10000, avg: 5 + i * 0.6 })); // 0.6C / 10s = 3.6C/min
  assert.ok(Math.abs(tempSlope(h, 6) - 3.6) < 0.01);
});

test('route projection returns distance along and offset', () => {
  const p = buildPath(route.waypoints);
  const r = project(p, { lat: 34.8419, lon: -118.8651 });
  assert.ok(r.offKm < 0.5);
  assert.ok(Math.abs(r.alongKm - p.cum[2]) < 1);
});

test('windower buckets by event time, closes after lateness, drops late events', () => {
  const w = new Windower(10, 2);
  const mk = (sec, temp) => ({ vehicleId: 'T1', ts: new Date(NOW + sec * 1000).toISOString(), lat: 1, lon: 1, speedKmh: 50, cargoTempC: temp });
  w.add(mk(1, 4)); w.add(mk(5, 6)); w.add(mk(12, 7));
  assert.equal(w.closeDue(NOW + 11_000).length, 0);        // first window ends at +10s, lateness 2s
  const closed = w.closeDue(NOW + 13_000);
  assert.equal(closed.length, 1);
  assert.equal(closed[0].n, 2);
  assert.equal(closed[0].tempMax, 6);
  assert.equal(w.add(mk(3, 5)), false);                    // late
  assert.equal(w.lateDropped, 1);
});

test('halt suggestion never sits inside another active hazard zone', () => {
  const heatAhead = { ...storm, eventId: 'bakersfield:HEAT', type: 'HEAT', label: 'Extreme heat', severity: 4, location: { id: 'bakersfield', name: 'Bakersfield', lat: 35.3733, lon: -119.0187 } };
  const snowAtGrapevine = { ...storm, eventId: 'grapevine:SNOW', type: 'SNOW', label: 'Snow', severity: 2 };
  const a = assess({ agg: agg({ last: { lat: 34.0522, lon: -118.2437 } }), meta, alerts: [heatAhead, snowAtGrapevine], history: flat, rules, now: NOW });
  assert.ok(!/Hold at Grapevine/.test(a.recommendation.actions.join(' ')), a.recommendation.actions.join(' | '));
});

test('ruleTrace names the rules that fired, with config keys and points', () => {
  const r = assess({ agg: agg(), meta, alerts: [storm], history: flat, rules, now: NOW });
  const t = r.ruleTrace.join('\n');
  assert.match(t, /correlation: THUNDERSTORM sev 4 at Grapevine is (INSIDE|AHEAD)/);
  assert.match(t, /\[severityPoints\.4\]/);
  assert.match(t, /\[typeWeight\.THUNDERSTORM\]/);
  assert.match(t, /score: weather \d+ \+ temperature \d+ \+ speed \d+ = \d+ -> (LOW|MODERATE|HIGH|CRITICAL)/);
  assert.match(t, /decision: .*best = (PROCEED|SLOW|HOLD)/);
});

test('ruleTrace for a calm window says no hazard', () => {
  const r = assess({ agg: agg(), meta, alerts: [], history: flat, rules, now: NOW });
  assert.ok(r.ruleTrace.some((l) => l.startsWith('weather: no hazard')));
});
