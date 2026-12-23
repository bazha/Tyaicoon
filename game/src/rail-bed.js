// Raised track sections. Heights are relative to the terrain; the running surface
// stays at 0.34 m, the shared train pose datum.
export const RAIL_TOP = 0.34;
const SPACING = 0.68;
const quad = (out, a, b, c, d) => out.push(...a, ...b, ...c, ...b, ...d, ...c);

// Each line is already clipped to the tile. Coarse parents retain only the bed.
// All sections are batched by material with the other geography.
export function railBed(points, elevation, gaugeMm, detail, output, options = {}) {
  const gauge = Number.isFinite(gaugeMm) && gaugeMm >= 600 && gaugeMm <= 2000 ? gaugeMm / 1000 : 1.435;
  const half = Math.max(1.35, gauge / 2 + 0.65);
  let travelled = options.distance ?? 0;
  const normals = options.normals ?? points.map((p, i) => {
    const a = points[Math.max(0, i - 1)], b = points[Math.min(points.length - 1, i + 1)];
    const dx = b[0] - a[0], dz = b[1] - a[1], length = Math.hypot(dx, dz) || 1;
    return [dz / length, -dx / length];
  });
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i], dx = b[0] - a[0], dz = b[1] - a[1];
    const length = Math.hypot(dx, dz);
    if (!length) continue;
    const steps = Math.ceil(length / 6);
    function at(t, side, height) {
      const nx = normals[i-1][0] * (1-t) + normals[i][0] * t;
      const nz = normals[i-1][1] * (1-t) + normals[i][1] * t;
      const x = a[0] + dx * t + nx * side, z = a[1] + dz * t + nz * side;
      return [x, elevation(x, z) + height, z];
    }
    function strip(out, t0, t1, s0, h0, s1, h1) {
      quad(out, at(t0,s0,h0), at(t0,s1,h1), at(t1,s0,h0), at(t1,s1,h1));
    }
    for (let k = 0; k < steps; k++) {
      const t0 = k / steps, t1 = (k + 1) / steps;
      strip(output.rail,t0,t1,-half-0.42,0.035,-half,0.20);
      strip(output.rail,t0,t1,-half,0.20,half,0.20);
      strip(output.rail,t0,t1,half,0.20,half+0.42,0.035);
      if (!detail) continue;
      for (const sign of [-1, 1]) {
        const s = sign * gauge / 2;
        // A broad foot, web and narrow polished head.
        strip(output.railMetal,t0,t1,s-0.075,0.29,s-0.025,0.31);
        strip(output.railMetal,t0,t1,s-0.025,0.23,s-0.025,0.33);
        strip(output.railMetal,t0,t1,s+0.025,0.23,s+0.025,0.33);
        strip(output.railMetal,t0,t1,s+0.025,0.31,s+0.075,0.29);
        strip(output.railHead,t0,t1,s-0.0575,RAIL_TOP,s+0.0575,RAIL_TOP);
        strip(output.railMetal,t0,t1,s-0.0575,0.32,s-0.0575,RAIL_TOP);
        strip(output.railMetal,t0,t1,s+0.0575,0.32,s+0.0575,RAIL_TOP);
      }
    }
    if (detail) {
      // Tie spacing follows distance along the line rather than vertex spacing.
      const first = Math.ceil(travelled / SPACING) * SPACING;
      for (let d = first; d < travelled + length; d += SPACING) {
        const t = (d - travelled) / length;
        const dt = 0.12 / length, lo = Math.max(0,t-dt), hi = Math.min(1,t+dt);
        if (hi <= lo) continue;
        const w = gauge / 2 + 0.48;
        strip(output.railTie,lo,hi,-w,0.27,w,0.27);
        strip(output.railTie,lo,hi,-w,0.20,-w,0.27);
        strip(output.railTie,lo,hi,w,0.20,w,0.27);
        quad(output.railTie,at(lo,-w,0.20),at(lo,w,0.20),at(lo,-w,0.27),at(lo,w,0.27));
        quad(output.railTie,at(hi,-w,0.20),at(hi,w,0.20),at(hi,-w,0.27),at(hi,w,0.27));
      }
    }
    travelled += length;
  }
}
