// Display units for human-readable text (recommendations, driver messages).
// All data stays in SI on the wire; only the text changes. Set rules.display.units = "metric" | "imperial".
export function makeUnits(system = 'imperial') {
  if (system === 'metric') {
    return {
      system,
      speedAdvisory: (kmh) => `${Math.round(kmh)} km/h`,
      temp: (c) => `${c.toFixed(1)}\u00b0C`,
      tempRange: (lo, hi) => `${lo}\u2013${hi}\u00b0C`,
      tempDelta: (c) => `${c.toFixed(2)}\u00b0C`,
    };
  }
  const f = (c) => c * 1.8 + 32;
  return {
    system,
    speedAdvisory: (kmh) => `${Math.round(kmh * 0.621371 / 5) * 5} mph`, // advisories read better in steps of 5 mph
    temp: (c) => `${f(c).toFixed(1)}\u00b0F`,
    tempRange: (lo, hi) => `${Math.round(f(lo))}\u2013${Math.round(f(hi))}\u00b0F`,
    tempDelta: (c) => `${(c * 1.8).toFixed(2)}\u00b0F`,
  };
}
