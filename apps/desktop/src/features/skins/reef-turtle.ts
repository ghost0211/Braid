import type { ReefBrushes } from "./reef-art";

const { sin, cos, PI } = Math;

/** A short power stroke, an extended glide and a slower recovery. */
export function turtleStroke(phase: number) {
  const cycle = (phase / (2 * PI)) % 1;
  const ease = (u: number) => 0.5 - 0.5 * cos(PI * Math.min(1, Math.max(0, u)));
  const sweep = ease(cycle / 0.32) - ease((cycle - 0.53) / 0.47);
  const thrust = cycle < 0.32 ? sin((PI * cycle) / 0.32) ** 2 : 0;
  return { sweep, thrust };
}

export function reefTurtle({
  c,
  token,
  grad,
  path,
  dot,
  ink,
  ice,
  pearl,
  pine,
  sand,
  outline,
}: ReefBrushes) {
  const olive = token("olive"),
    kelp = token("kelp"),
    ochre = token("ochre"),
    shell = token("shell");
  const back = outline(
    "M-68 4 C-52 -15 -38 -30 -9 -31 C14 -33 37 -18 47 0 C29 14 -20 19 -68 4Z",
  );
  const head = outline(
    "M27 3 Q52 1 58 -9 C68 -21 87 -15 89 -6 L92 -2 L88 4 Q85 9 68 9 Q57 9 42 17 L28 14Z",
  );
  const scales = outline(
    "M-62 1 L-47 0 -38 -13 -19 -10 -10 5 -13 11 M-38 -13 L-36 -23 -23 -25 -19 -10 M-23 -25 L-6 -30 4 -23 1 -13 -19 -10 M1 -13 L15 0 13 10 M4 -23 L22 -23 27 -13 15 0 M27 -13 L38 -10 34 4 M-10 5 L15 0",
  );
  function flipper(u: number, far: boolean) {
    const { sweep } = turtleStroke(u);
    // Elbow leads the flexible blade. The far blade is seen across the shell.
    const bend = turtleStroke(u + 2 * PI - 0.43).sweep;
    c.save();
    c.translate(far ? 35 : 31, far ? 3 : 8);
    // Both blades move aft on the power stroke. The distant tip crosses
    // behind the carapace, while the near blade feathers on its return.
    const lift = Math.sin(u - 0.12);
    const reach = 0.84 - 1.56 * sweep;
    const drop = (far ? -0.49 : 0.62) + 0.33 * lift;
    c.rotate(Math.atan2(-reach, drop));
    c.scale(0.91 + 0.16 * lift, Math.hypot(reach, drop));
    const x = -11 - 25 * (bend - sweep);
    const y = 60 + 5 * sin(u - 0.6);
    const blade = new Path2D(
      `M-9 0 C-16 19 -6 32 ${x - 3} ${y - 2} Q${x - 3} ${y + 6} ${x + 6} ${y - 1} C19 37 17 3 6 -4 Q-2 -8 -9 0Z`,
    );
    path(
      blade,
      grad(-11, 0, 13, 4, far ? pine : sand, olive, far ? pine : kelp, pine),
      `${sand}99`,
      0.9,
    );
    c.clip(blade);
    for (let i = 0; i < 9; i++) {
      for (let j = -1; j <= 1; j++) {
        const yy = 6 + i * 6;
        const xx = 2 + 6.7 * j + (x + 1) * (yy / y) ** 3;
        path(
          `M${xx - 3} ${yy} l2 -2.7 3 0.6 1.4 3 -3 2.4 -3 -1Z`,
          `${pine}bd`,
          `${sand}85`,
          0.6,
        );
      }
    }
    if (far) path(blade, `${ink}50`);
    c.restore();
  }
  return (x: number, y: number, dir: number, u: number, pitch: number) => {
    c.save();
    c.translate(x, y);
    c.scale(dir * 1.16, 1.16);
    c.rotate(pitch + 0.032 * sin(u - 0.7));
    flipper(u + 0.12, true);
    for (const side of [-1, 1]) {
      c.save();
      c.translate(-47, 6);
      c.rotate(side * 0.29 + 0.13 * sin(u - 1));
      path(
        "M9 -5 C-7 -12 -34 4 -33 10 Q-22 15 -6 9 L11 5",
        grad(-23, 0, 1, 3, pine, olive, kelp),
        sand,
        0.6,
      );
      for (let i = 0; i < 6; i++) dot(-25 + 3 * i, 7 - i, 2.5, pine);
      c.restore();
    }
    c.save();
    c.translate(32, 5);
    c.rotate(-0.06 + 0.065 * sin(u - 1.1));
    c.translate(-32, -5);
    path(
      head,
      grad(0, -16, 1, 13, ice, olive, kelp, sand, ochre),
      `${pearl}aa`,
      0.9,
    );
    c.save();
    c.clip(head);
    for (let j = 0; j < 4; j++) {
      for (let i = 0; i < 7; i++) {
        const sx = 47 + 6 * i + 3 * (j % 2),
          sy = -14 + 5 * j;
        path(
          `M${sx - 3} ${sy}l2 -2 3 0.5 0.5 3 -3 0.9Z`,
          `${pine}ce`,
          `${sand}82`,
          0.6,
        );
      }
    }
    c.restore();
    path("M65 3 Q75 1 80 -1 L91 -2 Q86 0 87 4 Q80 8 70 6", `${sand}cb`);
    path("M75 2 Q82 4 89 0 L91 1", null, pine, 1.1);
    dot(86, -5, 0.95, ink);
    dot(76, -7, 4.6, ochre);
    dot(76, -7, 3.45, ink);
    dot(77, -8, 1.25, pearl);
    c.restore();
    path(
      "M-66 4 Q-10 36 41 13 L46 -1Z",
      grad(0, 5, 0, 21, kelp, ochre, sand, pearl),
    );
    for (let j = 0; j < 5; j++)
      path(
        `M${-39 + j * 15} 9l4 ${5 + 4 * sin(j * 0.72)}`,
        null,
        `${shell}90`,
        0.9,
      );
    path(
      back,
      grad(-9, -33, -2, 13, sand, olive, shell, kelp, pine),
      sand,
      1.2,
    );
    c.save();
    c.clip(back);
    for (let i = 0; i < 35; i++) {
      const k = i * 3 - 54;
      path(
        `M${k} 12 q${-8 * sin(i * 0.23)} -18 ${k * 0.34} -42`,
        null,
        `${ochre}49`,
        0.9,
      );
    }
    const shine = c.createRadialGradient(-11, -25, 1, -11, -25, 50);
    shine.addColorStop(0, `${sand}55`);
    shine.addColorStop(0.6, `${ice}09`);
    shine.addColorStop(1, `${pine}6e`);
    path(back, shine);
    path(scales, null, `${ink}c5`, 2.7);
    path(scales, null, `${sand}c5`, 1.1);
    path(
      "M-66 1 Q-10 19 50 -6 L47 13 L-42 18Z",
      grad(0, 0, 0, 14, olive, shell),
      ochre,
      1,
    );
    for (let i = 0; i < 13; i++)
      path(`M${-60 + i * 8.7} ${3 + 6 * sin(i * 0.29)}l-2 5`, null, sand, 0.9);
    path("M-50 -11 Q-14 -37 34 -14 Q-3 -48 -50 -11", `${ice}66`);
    c.restore();
    flipper(u, false);
    c.restore();
  };
}
