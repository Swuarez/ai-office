// Rounded-rect wall band with a door gap at -Y.
// Outer/inner half-extents a,b and corner radius r; door half-width dw.
function band(a, b, r, dw, n) {
  const cx = a - r, cy = b - r;
  const out = [];
  const inn = [];
  const arc = (arr, ccx, ccy, rr, a0, a1) => {
    for (let i = 0; i <= n; i++) {
      const t = a0 + (a1 - a0) * i / n;
      const rad = t * Math.PI / 180;
      arr.push([+(ccx + rr * Math.cos(rad)).toFixed(4), +(ccy + rr * Math.sin(rad)).toFixed(4)]);
    }
  };
  // outer, CCW from the right door jamb around the back to the left jamb
  out.push([dw, -b]);
  out.push([cx, -b]);
  arc(out, cx, -cy, r, -90, 0);
  out.push([a, cy]);
  arc(out, cx, cy, r, 0, 90);
  out.push([-cx, b]);
  arc(out, -cx, cy, r, 90, 180);
  out.push([-a, -cy]);
  arc(out, -cx, -cy, r, 180, 270);
  out.push([-cx, -b]);
  out.push([-dw, -b]);
  // inner, reversed from the left jamb back to the right jamb
  out.push([-dw, -b + 0.1]);
  out.push([-cx, -b + 0.1]);
  arc(out, -cx, -cy, r - 0.1, 270, 180);
  out.push([-(a - 0.1), -cy]);
  arc(out, -cx, cy, r - 0.1, 180, 90);
  out.push([-cx, b - 0.1]);
  arc(out, cx, cy, r - 0.1, 90, 0);
  out.push([a - 0.1, cy]);
  arc(out, cx, -cy, r - 0.1, 0, -90);
  out.push([cx, -b + 0.1]);
  out.push([dw, -b + 0.1]);
  return out;
}
// wall centreline: half 1.80 x 1.55, r 0.56, thickness 0.10, door half 0.81
const pts = band(1.85, 1.60, 0.61, 0.81, 6);
// simplify: drop duplicate consecutive points
const clean = pts.filter((p, i) => {
  if (i === 0) return true;
  const q = pts[i - 1];
  return Math.abs(p[0] - q[0]) > 1e-6 || Math.abs(p[1] - q[1]) > 1e-6;
});
console.log(clean.length);
console.log(JSON.stringify(clean));
