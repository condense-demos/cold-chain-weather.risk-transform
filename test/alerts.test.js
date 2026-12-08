import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeAlert } from '../src/alerts.js';

test('adds a readable label when the producer sends none', () => {
  assert.equal(normalizeAlert({ type: 'SNOW' }).label, 'Snow');
  assert.equal(normalizeAlert({ type: 'HEAT' }).label, 'Extreme heat');
  assert.equal(normalizeAlert({ type: 'DUST_STORM' }).label, 'Dust storm');
});
test('keeps a label and radius that are already present', () => {
  const a = normalizeAlert({ type: 'FOG', label: 'Tule fog', radiusKm: 12 });
  assert.equal(a.label, 'Tule fog');
  assert.equal(a.radiusKm, 12);
});
test('defaults radius and time window when missing', () => {
  const a = normalizeAlert({ type: 'FOG' }, Date.parse('2026-12-08T00:00:00Z'));
  assert.equal(a.radiusKm, 30);
  assert.equal(a.endsAt, '2026-12-08T03:00:00.000Z');
});
