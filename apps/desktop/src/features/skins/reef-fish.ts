import type { ReefBrushes } from "./reef-art";

const { sin, cos, PI, abs, hypot } = Math;

// Horizontal slices of the body, from the dorsal ridge down to the belly.
// Coordinates are height, rear, nose and half-thickness in scene units.
type Slice = [number, number, number, number];
const bannerBody: Slice[] = [
  [-31, 0, 3, 1],
  [-29, -13, 15, 6],
  [-22, -22, 23, 10],
  [-12, -29, 31, 13],
  [-5, -37, 36, 14],
  [3, -37, 41, 14],
  [10, -28, 48, 12],
  [14, -23, 46, 10],
  [16, -20, 30, 9],
  [23, -12, 17, 6],
  [26, 0, 5, 1],
];
const dartBody: Slice[] = [
  [-15, 1, 8, 1],
  [-13, -10, 20, 6],
  [-8, -19, 30, 9],
  [-4, -29, 36, 10],
  [1, -30, 40, 11],
  [5, -27, 35, 10],
  [10, -10, 27, 8],
  [14, 0, 16, 4],
  [15, 6, 10, 1],
];

/** Project a fish yawing toward the viewer, including the visible arcs of both flanks. */
export function projectBody(banner: boolean, heading: number) {
  const side = sin((heading * PI) / 2);
  const front = cos((heading * PI) / 2);
  const rows = (banner ? bannerBody : dartBody).map(
    ([y, rear, nose, thickness]) => {
      const length = (nose - rear) / 2;
      const cx = (side * (nose + rear)) / 2;
      const extent = hypot(length * side, thickness * front);
      return { y, cx, extent, length, thickness, rear };
    },
  );
  return { rows, side, front };
}

export function reefFish({
  c,
  token,
  grad,
  path,
  eye,
  ink: black,
  pearl,
  ice,
  white,
  sand,
  pine,
  cyan,
  violet,
}: ReefBrushes) {
  const sun = token("sun"),
    amber = token("amber"),
    coral = token("coral"),
    blue = token("blue"),
    ocean = token("ocean");
  const colors = [
    [ocean, cyan, ice, blue],
    [token("rose"), amber, sand, coral],
    [ocean, token("deep"), blue, ocean],
    [ocean, violet, pearl, coral],
    [black, pearl, white, blue],
  ];
  return (
    x: number,
    y: number,
    size: number,
    heading: number,
    tailHeading: number,
    pitch: number,
    u: number,
    type: number,
    alpha: number,
  ) => {
    if (alpha <= 0) return;
    const banner = type === 4;
    const { rows, side, front } = projectBody(banner, heading);
    const [dark, mid, light, shade] = colors[type];
    const tail = banner ? 36 : 29;
    const h = banner ? 28 : 15;
    c.save();
    c.translate(x, y);
    c.rotate(side * (pitch + 0.025 * sin(u)));
    const scale = size * (1 + front * 0.09);
    c.scale(scale, scale);
    c.globalAlpha = alpha;

    // The caudal peduncle trails the turn. Its lateral wave grows toward the tip.
    const swing = sin(u - 0.8);
    const tailSide = sin((tailHeading * PI) / 2);
    const root = -side * tail;
    const tip =
      root -
      (banner ? 24 : 27) * tailSide * (1 - 0.24 * swing * swing) +
      front * (10 * swing + 23 * (side - tailSide));
    const fork = root + (tip - root) * (banner ? 0.84 : 0.58);
    const rise = sin(u) * 2;
    path(
      `M${root + side * 5} -4 Q${fork} -9 ${tip} ${-20 + rise} Q${tip} -8 ${fork} ${rise} Q${tip} 10 ${tip} ${19 + rise} Q${fork} 8 ${root + side * 5} 4Z`,
      grad(0, -20, 0, 20, light, banner ? sun : mid, banner ? amber : shade),
    );
    for (let k = -2; k <= 2; k++)
      path(
        `M${root} 0L${fork + (tip - fork) * abs(k) * 0.36} ${k * 7 + rise}`,
        null,
        `${light}75`,
        0.75,
      );

    const sail =
      -92 * (0.64 * side + 0.36 * tailSide) + front * 15 * sin(u * 0.52 - 1);
    const ridge = -32 * side + front * 4 * sin(u * 0.52);
    if (banner) {
      path(
        `M${21 * side} -15 Q${side * 2} -57 ${ridge} -65 Q${-56 * side} -73 ${sail} ${-67 + 9 * sin(u * 0.52 - 1)} Q${-35 * side} ${-72 + 4 * sin(u * 0.52)} ${-24 * side} -54 Q${-14 * side} -43 ${-16 * side} -34 Q${-42 * side} -36 ${root} 1Z`,
        grad(0, -62, 0, -18, pearl, white, sand, sun),
        pearl,
        0.8,
      );
      path(
        `M${8 * side} 20 Q${-26 * side} 56 ${root} 1 L0 5Z`,
        grad(0, 7, 0, 35, sun, amber, sand),
      );
      path(
        `M${24 * side} 11 Q${12 * side} 32 ${18 * side} 41 Q${side * 2} 32 0 13`,
        black,
      );
    } else {
      path(
        `M${23 * side} -7 Q${11 * side} -21 ${-8 * side} -20 L${-4 * side} -17 Q${-17 * side} -17 ${root} -3Z`,
        grad(0, -20, 0, -6, light, mid, dark),
      );
      path(`M${11 * side} 9 Q${-6 * side} 24 ${root} 3Z`, shade);
    }

    // Join the projected silhouette and each curved stripe with smooth splines.
    type Row = (typeof rows)[number];
    function ribbon(a: (r: Row) => number, b: (r: Row) => number) {
      const p = new Path2D();
      const n = rows.length;
      const pts = rows.map(a).concat(rows.map(b).reverse());
      const sy = (i: number) => rows[i < n ? i : 2 * n - 1 - i].y;
      p.moveTo((pts[0] + pts[2 * n - 1]) / 2, sy(0));
      for (let i = 0; i < 2 * n; i++) {
        const j = (i + 1) % (2 * n);
        p.quadraticCurveTo(
          pts[i],
          sy(i),
          (pts[i] + pts[j]) / 2,
          (sy(i) + sy(j)) / 2,
        );
      }
      p.closePath();
      return p;
    }
    const body = ribbon(
      (r) => r.cx - r.extent,
      (r) => r.cx + r.extent,
    );
    path(body, grad(0, -h, 0, h, light, mid, mid, banner ? ice : light, shade));
    c.save();
    c.clip(body);
    if (banner) {
      // Clamp each arc to the tangent of the ellipse. The far stripe disappears
      // behind the body, then rolls into view on the other side of the nose.
      for (const flank of [-1, 1]) {
        const edge = (x: number, slope: number) => (r: Row) => {
          const q = Math.min(
            1,
            Math.max(
              (flank * side * r.length) / r.extent,
              (x + slope * r.y - r.rear) / r.length - 1,
            ),
          );
          return (
            r.cx +
            r.length * side * q +
            flank * r.thickness * front * Math.sqrt(Math.max(0, 1 - q * q))
          );
        };
        path(
          ribbon(edge(-25, -0.43), edge(-4, -0.46)),
          grad(0, -25, 0, 24, pine, black, black, pine),
        );
        path(ribbon(edge(23, -0.14), edge(38, 0.12)), black);
        path(
          ribbon(edge(4, -0.35), edge(23, -0.14)),
          grad(0, -25, 0, -2, sun, amber, `${sun}00`),
        );
        path(
          ribbon(edge(-44, 0), edge(-25, -0.43)),
          grad(0, -13, 0, 10, sun, amber, pearl),
        );
      }
    }
    const radius = rows[Math.floor(rows.length / 2)].extent;
    path(
      body,
      grad(
        -radius,
        0,
        radius,
        0,
        `${ocean}88`,
        `${ice}12`,
        `${white}22`,
        `${ice}08`,
        `${ocean}80`,
      ),
    );
    path(
      `M${-radius * 0.64} ${-h * 0.39} Q0 ${-h * 1.05} ${radius * 0.75} ${-h * 0.34} Q0 ${-h * 0.76} ${-radius * 0.64} ${-h * 0.39}`,
      `${white}77`,
    );
    c.restore();

    for (const sign of [-1, 1]) {
      // Paired fins extend out of the plane of the body when seen head-on.
      const near = -side * sign;
      const finX = side * 12 + sign * front * (banner ? 12 : 9);
      const dx = -side * 20 + sign * front * (14 + 6 * cos(u));
      const dy = 8 + 5 * sin(u + 0.8);
      c.globalAlpha = alpha * Math.min(1, Math.max(0, front + near));
      path(
        `M${finX} 2 q${dx * 0.4} -5 ${dx} ${dy - 4} q${dx * 0.1} 11 ${-dx} ${4 - dy}Z`,
        grad(finX, 2, finX + dx, dy + 6, banner ? sun : shade, `${light}72`),
        `${light}a6`,
        0.7,
      );
      if (type === 2) continue;
      const visibility = Math.min(1, Math.max(0, 1.4 * front + near * 4.8));
      if (!visibility) continue;
      const eyeX =
        (banner ? 30 : 27) * side + sign * front * (banner ? 9.6 : 6.7);
      c.save();
      c.clip(body);
      c.translate(eyeX, -1);
      c.scale(visibility, 1);
      eye(0, 0, banner ? 3 : 2.4);
      c.restore();
    }
    c.globalAlpha = alpha;
    const mouth = side * (banner ? 43 : 36),
      lip = banner ? 11 : 2;
    if (banner) {
      c.save();
      c.clip(body);
      const nose = grad(mouth - 6, 0, mouth + 6, 0, amber, sun, amber);
      c.fillStyle = nose;
      c.beginPath();
      c.ellipse(mouth, lip, 5, 3, 0, 0, 2 * PI);
      c.fill();
      c.restore();
    }
    path(`M${mouth - 3} ${lip} q3 ${1 + front} 6 0`, null, dark, 1);
    c.restore();
  };
}
