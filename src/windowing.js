// Event-time tumbling windows per vehicle, closed by a processing-time watermark
// (window end + allowed lateness). Late events past close are counted and dropped.

export class Windower {
  constructor(sizeSec, latenessSec) {
    this.size = sizeSec * 1000;
    this.lateness = latenessSec * 1000;
    this.open = new Map(); // `${vehicleId}|${start}` -> agg
    this.closedUpTo = new Map(); // vehicleId -> latest closed window start
    this.lateDropped = 0;
  }

  add(r) {
    const t = Date.parse(r.ts);
    if (!Number.isFinite(t)) return false;
    const start = Math.floor(t / this.size) * this.size;
    if (start <= (this.closedUpTo.get(r.vehicleId) ?? -1)) { this.lateDropped++; return false; }
    const key = `${r.vehicleId}|${start}`;
    let a = this.open.get(key);
    if (!a) {
      a = { vehicleId: r.vehicleId, start, end: start + this.size, n: 0, speedSum: 0, speedMax: 0, tempSum: 0, tempMin: Infinity, tempMax: -Infinity, last: null, lastT: 0 };
      this.open.set(key, a);
    }
    a.n++;
    a.speedSum += r.speedKmh;
    a.speedMax = Math.max(a.speedMax, r.speedKmh);
    if (Number.isFinite(r.cargoTempC)) {
      a.tempSum += r.cargoTempC; a.tempMin = Math.min(a.tempMin, r.cargoTempC); a.tempMax = Math.max(a.tempMax, r.cargoTempC); a.tempN = (a.tempN || 0) + 1;
    }
    if (t >= a.lastT) { a.lastT = t; a.last = { lat: r.lat, lon: r.lon, headingDeg: r.headingDeg, fuelPct: r.fuelPct, ts: r.ts }; }
    return true;
  }

  /** Close and return every window whose end + lateness has passed. */
  closeDue(now = Date.now()) {
    const out = [];
    for (const [key, a] of this.open) {
      if (now >= a.end + this.lateness) {
        this.open.delete(key);
        this.closedUpTo.set(a.vehicleId, Math.max(this.closedUpTo.get(a.vehicleId) ?? 0, a.start));
        const tn = a.tempN || 0;
        out.push({
          ...a,
          speedAvg: a.speedSum / a.n,
          tempAvg: tn ? a.tempSum / tn : null,
          tempMin: tn ? a.tempMin : null,
          tempMax: tn ? a.tempMax : null,
        });
      }
    }
    return out.sort((x, y) => x.start - y.start);
  }
}
