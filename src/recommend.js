// Turns a risk assessment into plain-language guidance for the driver and dispatcher.

const HAZARD_ACTIONS = {
  THUNDERSTORM: (h) => [
    'Reduce speed and keep a longer following distance',
    'Avoid stopping under trees, hoardings or overpasses',
    'Keep the reefer doors closed and the unit running',
  ],
  HIGH_WIND: () => [
    'Slow down and keep both hands on the wheel in crosswinds',
    'Avoid exposed ridges and bridges where possible',
    'Check that the load is secure at the next safe stop',
  ],
  HEAVY_RAIN: () => [
    'Slow down and increase braking distance',
    'Use headlights and avoid waterlogged underpasses',
  ],
  HEAT: () => [
    'Keep the reefer running; avoid idling in direct sun',
    'Do not open cargo doors unless necessary',
    'Check reefer setpoint and door seals at the next stop',
  ],
  FOG: () => ['Use fog lights and reduce speed', 'Increase distance to the vehicle ahead'],
  SNOW: () => ['Check chain requirements and road closures before proceeding', 'Reduce speed and avoid sudden braking or steering'],
  FREEZING: () => ['Reduce speed sharply and avoid sudden braking', 'Consider halting until the road is treated'],
};

export function recommend({ vehicle, top, tempStatus, advisorySpeedKmh, haltName, level, units, decision = 'SLOW', holdMin = null }) {
  const actions = [];
  let headline = 'All clear. Continue as planned.';
  const where = top ? top.locationName : null;

  if (top) {
    const when = top.relation === 'INSIDE' ? 'You are inside the affected area' : `Reaching it in ~${Math.round(top.etaMin)} min`;
    headline = `${top.label} (severity ${top.severity}/4) near ${where}. ${when}.`;
    if (decision === 'HOLD' && haltName) {
      actions.push(`Hold at ${haltName} until the ${top.label.toLowerCase()} passes (about ${Math.round(holdMin)} min). Dispatch will confirm the revised ETA`);
    } else if (advisorySpeedKmh && decision !== 'PROCEED') {
      actions.push(`Reduce speed to ${units.speedAdvisory(advisorySpeedKmh)} or below`);
    }
    actions.push(...(HAZARD_ACTIONS[top.type] || (() => []))(top));
  }
  if (tempStatus.excursion) {
    actions.unshift(`Cargo temperature ${units.temp(tempStatus.maxC)} is outside ${units.tempRange(tempStatus.rangeMinC, tempStatus.rangeMaxC)}: check reefer unit and notify dispatch now`);
    if (!top) headline = `Cargo temperature excursion on ${vehicle.cargo.description}.`;
  } else if (tempStatus.rising && !top) {
    headline = `Cargo temperature rising (${units.tempDelta(tempStatus.slopeCPerMin)}/min). Check the reefer unit.`;
    actions.push('Inspect the reefer unit and door seals at the next safe stop');
  }

  const driverMessage = `${vehicle.driver?.name ? vehicle.driver.name + ', ' : ''}${headline} ${actions.slice(0, 2).join('. ')}.`.replace(/\.\./g, '.');
  return { headline, actions, advisorySpeedKmh: advisorySpeedKmh || null, decision, driverMessage, level };
}
