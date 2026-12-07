import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { decide } from '../src/business.js';

const rules = JSON.parse(fs.readFileSync(new URL('../config/rules.json', import.meta.url)));
const NOW = Date.parse('2026-12-07T12:00:00Z');
const meta = (valueUsd) => ({ cargo: { valueUsd } });
const ahead = (etaMin = 20) => ({ relation: 'AHEAD', radiusKm: 30, etaMin, endsAt: new Date(NOW + 3 * 3600e3).toISOString() });
const base = { rules, speedKmh: 100, advisoryKmh: 48, haltName: 'Santa Clarita', now: NOW, excursion: false };

test('no hazard and no excursion: nothing at stake, proceed', () => {
  const d = decide({ ...base, top: null, weatherLevel: 'LOW', meta: meta(500000) });
  assert.equal(d.totalExposureUsd, 0);
  assert.equal(d.recommended, 'PROCEED');
});

test('high-value cargo under a severe hazard: HOLD wins on net benefit', () => {
  const d = decide({ ...base, top: ahead(), weatherLevel: 'CRITICAL', meta: meta(720000) });
  assert.equal(d.weatherExposureUsd, 108000);
  assert.equal(d.recommended, 'HOLD');
  assert.ok(d.netBenefitUsd > 90000);
  assert.equal(d.protectedUsd, Math.round(108000 * 0.9));
});

test('low-value cargo under a moderate hazard: not worth the delay', () => {
  const d = decide({ ...base, top: ahead(), weatherLevel: 'MODERATE', meta: meta(95000) });
  assert.notEqual(d.recommended, 'HOLD'); // 3h hold costs more than the modelled protection
  assert.ok(d.options.find((o) => o.id === 'HOLD').netBenefitUsd < 0);
});

test('inside the zone there is no hold option, only slow vs proceed', () => {
  const d = decide({ ...base, top: { relation: 'INSIDE', radiusKm: 30, etaMin: 0 }, weatherLevel: 'HIGH', meta: meta(480000) });
  assert.deepEqual(d.options.map((o) => o.id), ['PROCEED', 'SLOW']);
});

test('temperature excursion adds exposure that weather actions cannot remove', () => {
  const d = decide({ ...base, top: null, weatherLevel: 'LOW', excursion: true, meta: meta(100000) });
  assert.equal(d.excursionExposureUsd, 30000);
  assert.equal(d.totalExposureUsd, 30000);
});

test('slowdown costs time but less than a hold', () => {
  const d = decide({ ...base, top: ahead(), weatherLevel: 'HIGH', meta: meta(480000) });
  const slow = d.options.find((o) => o.id === 'SLOW'), hold = d.options.find((o) => o.id === 'HOLD');
  assert.ok(slow.delayMin > 0 && slow.delayMin < hold.delayMin);
});
