// Decision support: what is the cargo exposed to, and which action has the best net benefit?
// Everything is driven by rules.business (assumptions, versioned with the rules), so the client's team
// can calibrate it to their own claims, spoilage and detention-cost data. Outputs are MODELLED estimates.

const round = (n) => Math.round(n);

/**
 * @param top       most severe correlated hazard (or null)
 * @param weatherLevel risk level derived from the weather component only (LOW..CRITICAL)
 */
export function decide({ top, weatherLevel, excursion, meta, speedKmh, advisoryKmh, haltName, rules, etaScale = 1, now = Date.now() }) {
  const B = rules.business;
  const value = meta?.cargo?.valueUsd ?? 0;
  const weatherExposure = value * (B.lossRateByLevel[weatherLevel] ?? 0);
  const excursionExposure = excursion ? value * B.excursionLossRate : 0;
  const total = Math.min(value, weatherExposure + excursionExposure);
  const speed = Math.max(speedKmh, rules.correlation.minSpeedKmh);

  const mk = (id, delayMin) => {
    const eff = B.actions[id].effectiveness;
    const protectedUsd = weatherExposure * eff;
    const cost = (delayMin / 60) * B.delayCostPerHourUsd;
    return {
      id, label: B.actions[id].label, delayMin: round(delayMin), delayCostUsd: round(cost),
      residualExposureUsd: round(total - protectedUsd), protectedUsd: round(protectedUsd),
      netBenefitUsd: round(protectedUsd - cost),
    };
  };

  const options = [mk('PROCEED', 0)];
  let holdMin = null;
  if (top && weatherExposure > 0) {
    if (advisoryKmh) {
      const zoneKm = top.relation === 'INSIDE' ? top.radiusKm : 2 * top.radiusKm;
      const extra = Math.max(0, (zoneKm / advisoryKmh - zoneKm / speed) * 60) / etaScale;
      options.push(mk('SLOW', extra));
    }
    if (top.relation === 'AHEAD' && haltName && top.endsAt) {
      const arrival = now + top.etaMin * 60000;
      holdMin = Math.min(B.holdMaxMin, Math.max(0, (Date.parse(top.endsAt) - arrival) / 60000));
      if (holdMin > 0) options.push({ ...mk('HOLD', holdMin), haltName });
    }
  }
  const best = options.reduce((a, b) => (b.netBenefitUsd > a.netBenefitUsd ? b : a), options[0]);
  return {
    valueUsd: round(value),
    weatherExposureUsd: round(weatherExposure),
    excursionExposureUsd: round(excursionExposure),
    totalExposureUsd: round(total),
    options,
    recommended: best.id,
    protectedUsd: best.protectedUsd,
    actionCostUsd: best.delayCostUsd,
    netBenefitUsd: best.netBenefitUsd,
    holdMin: best.id === 'HOLD' ? best.delayMin : null,
  };
}
