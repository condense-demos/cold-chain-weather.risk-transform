const R = 6371;
const rad = (d) => (d * Math.PI) / 180;

export function haversineKm(a, b) {
  const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export function buildPath(waypoints) {
  const cum = [0];
  for (let i = 1; i < waypoints.length; i++) cum.push(cum[i - 1] + haversineKm(waypoints[i - 1], waypoints[i]));
  return { waypoints, cum, lengthKm: cum[cum.length - 1] };
}

/** Snap a point to the route polyline: distance travelled along it, and perpendicular offset. */
export function project(path, p) {
  let best = { alongKm: 0, offKm: Infinity };
  for (let i = 0; i < path.waypoints.length - 1; i++) {
    const a = path.waypoints[i], b = path.waypoints[i + 1];
    const kx = Math.cos(rad(a.lat)) * 111.195, ky = 111.195;
    const bx = (b.lon - a.lon) * kx, by = (b.lat - a.lat) * ky;
    const px = (p.lon - a.lon) * kx, py = (p.lat - a.lat) * ky;
    const len2 = bx * bx + by * by || 1e-9;
    const t = Math.max(0, Math.min(1, (px * bx + py * by) / len2));
    const off = Math.hypot(px - t * bx, py - t * by);
    if (off < best.offKm) best = { alongKm: path.cum[i] + t * (path.cum[i + 1] - path.cum[i]), offKm: off };
  }
  return best;
}
