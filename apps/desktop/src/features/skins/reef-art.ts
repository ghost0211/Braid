const { sin, cos, PI } = Math;
const T = 2 * PI;
type Paint = string | CanvasGradient;

/** Canvas artwork for the reef preset. All coordinates are local to the animal. */
export function reefArt(c: CanvasRenderingContext2D) {
  const style = getComputedStyle(c.canvas);
  const token = (name: string) => {
    // CSS minification can shorten six-digit colors. Expand before adding an alpha byte.
    const hex = style.getPropertyValue(`--reef-${name}`).trim();
    return hex.replace(/^#(\w)(\w)(\w)$/, "#$1$1$2$2$3$3");
  };
  const ink = token("ink");
  const ocean = token("ocean");
  const deep = token("deep");
  const cyan = token("cyan");
  const ice = token("ice");
  const pearl = token("pearl");
  const white = token("white");
  const sun = token("sun");
  const amber = token("amber");
  const coral = token("coral");
  const rose = token("rose");
  const violet = token("violet");
  const orchid = token("orchid");
  const mint = token("mint");
  const jade = token("jade");
  const pine = token("pine");
  const sand = token("sand");
  const blue = token("blue");
  // Cache only static outlines, never paths that contain frame-dependent coordinates.
  const silhouettes = new Map<string, Path2D>();
  function outline(s: string) {
    let shape = silhouettes.get(s);
    if (!shape) {
      shape = new Path2D(s);
      silhouettes.set(s, shape);
    }
    return shape;
  }
  function path(s: string | Path2D, col: Paint | null, stroke?: Paint, w = 1) {
    const p = typeof s === "string" ? new Path2D(s) : s;
    if (col) {
      c.fillStyle = col;
      c.fill(p);
    }
    if (stroke) {
      c.strokeStyle = stroke;
      c.lineWidth = w;
      c.stroke(p);
    }
  }
  function grad(
    x: number,
    y: number,
    xx: number,
    yy: number,
    ...cols: string[]
  ) {
    const g = c.createLinearGradient(x, y, xx, yy);
    cols.forEach((v, i) => {
      g.addColorStop(i / (cols.length - 1), v);
    });
    return g;
  }
  function dot(x: number, y: number, r: number, col: Paint) {
    c.fillStyle = col;
    c.beginPath();
    c.arc(x, y, r, 0, T);
    c.fill();
  }
  function halo(x: number, y: number, r: number, col: string) {
    const g = c.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, col);
    g.addColorStop(1, `${col.slice(0, 7)}00`);
    dot(x, y, r, g);
  }
  function eye(x: number, y: number, r: number) {
    dot(x, y, r + 1, pearl);
    dot(x, y, r, ink);
    dot(x - 0.3 * r, y - 0.34 * r, 0.28 * r, white);
  }
  // Animate the tail, stretched dorsal fin and translucent pectoral fin separately.
  function banner(u: number) {
    const black = ink,
      gold = sun,
      ivory = pearl;
    c.save();
    c.translate(35, -1);
    c.scale(0.81 + 0.21 * cos(2 * u), 1);
    c.rotate(0.14 * sin(u));
    path(
      "M-5 -7 Q7 -7 24 -20 Q18 -3 23 15 Q9 8 -5 7Z",
      grad(0, -16, 0, 14, pearl, sun, amber),
      pearl,
      0.8,
    );
    for (let k = -3; k <= 3; k++)
      path(`M-1 0L20 ${4 * k - 2}`, null, `${sand}96`, 0.6);
    c.restore();
    const a = 6 * sin(u * 0.5),
      b = 9 * sin(u * 0.5 - 1);
    path(
      "M-19 -18 Q-1 -58 32 -65 Q56 -73 93 " +
        (-68 + b) +
        " Q54 " +
        (-67 + a) +
        " 29 -55 Q15 -49 17 -33 Q33 -35 39 -22 L38 -4 L16 3Z",
      grad(0, -61, 18, -23, pearl, white, sand, gold),
      pearl,
      1,
    );
    path(
      "M-8 23 Q12 37 22 35 Q34 30 39 8L31 -3Z",
      grad(2, 7, 23, 34, gold, amber, sand),
    );
    path("M-24 11Q-12 31 -18 41 Q-2 32 -2 17Z", black, ivory, 0.6);
    const body =
      "M-47 9 Q-42 7 -35 -5 Q-21 -25 -5 -30 Q12 -33 27 -17 L38 -6 L38 6 Q28 7 18 18 Q0 34 -22 19 Q-35 14 -46 14Z";
    path(
      outline(body),
      grad(0, -29, 5, 25, pearl, pearl, ice, blue),
      ivory,
      0.65,
    );
    c.save();
    c.clip(outline(body));
    path("M-49 1L-19 -35 Q-31 -4 -11 29L-25 24 Q-35 12 -48 13Z", black);
    path(
      "M-7 -36Q-7 -9 15 27L36 6L33 -3Q17 -4 10 -35Z",
      grad(0, -24, 0, 24, pine, black, pine),
    );
    path(
      "M-30 -13Q-18 -27 -4 -35L-4 -16Q-12 -7 -24 -3Z",
      grad(-12, -27, -17, -6, ivory, sun, amber),
    );
    path("M10 -36Q19 -11 31 -3L45 -4L44 -31Z", gold);
    path("M-47 7L-38 5L-34 16L-46 13Z", sun);
    path("M-21 -9 Q-28 3 -19 11", null, `${ocean}99`, 0.8);
    c.restore();
    eye(-30, -1, 3);
    path("M-46 11L-41 11", null, black, 0.9);
    c.save();
    c.translate(-15, 4);
    c.rotate(0.16 * sin(u + 1));
    c.scale(0.83 + 0.17 * cos(u), 1);
    path(
      "M0 0 Q9 -6 22 -1 Q25 6 18 11 Q8 11 0 3Z",
      grad(0, 0, 23, 0, sun, `${sun}88`, `${pearl}6b`),
      `${pearl}bb`,
      0.75,
    );
    for (let j = 0; j < 4; j++)
      path(`M1 2L21 ${3 * j - 1}`, null, `${pearl}89`, 0.58);
    c.restore();
  }
  // Palette indices 0–3 are cyan, orange, distant silhouettes and violet.
  function shoalFish(u: number, type: number) {
    const [d, m, h, l] = [
      [ocean, cyan, ice, blue],
      [rose, amber, sand, coral],
      [ocean, deep, blue, ocean],
      [ocean, violet, pearl, coral],
    ][type];
    c.save();
    c.translate(27, 0);
    c.scale(0.82 + 0.22 * cos(2 * u), 1);
    c.rotate(0.22 * sin(u));
    path(
      "M-6 -4 Q10 -6 28 -22 Q24 -8 16 0 Q24 9 26 19 Q10 6 -6 4Z",
      grad(0, -19, 0, 20, h, m, l),
      m,
      0.5,
    );
    c.restore();
    path(
      "M-22 -9 Q-14 -19 8 -20 L4 -17Q15 -18 25 -6 L19 -5Z",
      grad(0, -20, 0, -7, h, m, d),
    );
    path("M-11 11Q3 23 19 15L24 6Z", l);
    const body =
      "M-39 1 Q-23 -18 -5 -14 Q5 -14 22 -5 L29 -4 L29 4 Q19 5 7 11 Q-24 22 -39 1Z";
    path(outline(body), grad(-1, -15, 0, 16, h, m, m, h, d));
    path("M-30 -4Q-10 -14 22 -3 Q-5 -7 -30 -4", `${h}b3`);
    path("M-18 -6 Q-13 2 -19 8", null, `${d}b7`, 0.7);
    path(
      `M-13 2 Q3 -2 8 ${6 + 3 * sin(u)}Q-3 11 -13 2Z`,
      `${l}98`,
      `${h}99`,
      0.65,
    );
    if (type !== 2) eye(-27, -1, 2.5);
  }
  function fish(
    x: number,
    y: number,
    s: number,
    dir: number,
    ang: number,
    u: number,
    type: number,
    alpha: number,
  ) {
    c.save();
    c.translate(x, y);
    c.scale(-s * (Math.sign(dir) || 1) * (0.23 + 0.77 * Math.abs(dir)), s);
    c.rotate(ang + 0.022 * sin(u));
    c.globalAlpha = alpha;
    if (type === 4) banner(u);
    else shoalFish(u, type);
    c.restore();
  }
  // The bell compresses before each upward impulse. The arms trail the bell with a phase delay.
  function jelly(
    x: number,
    y: number,
    scale: number,
    u: number,
    tint: number,
    tilt: number,
  ) {
    const light = [cyan, orchid, mint][tint],
      edge = [ice, pearl, ice][tint];
    const pulse = (1 + cos(u)) * 0.5;
    c.save();
    c.translate(x, y);
    c.rotate(tilt);
    c.scale(scale, scale);
    c.globalCompositeOperation = "screen";
    halo(0, -8, 132 + 34 * pulse, `${light}9e`);
    halo(0, 4, 67, `${light}aa`);
    for (let i = -6; i <= 6; i++) {
      const arm = Math.abs(i) < 3,
        length = arm ? 94 + 27 * cos(i * 9) : 135 + 43 * sin(i * 7);
      c.beginPath();
      for (let j = 0; j <= 36; j++) {
        const f = j / 36;
        const bend =
          sin(f * 7 - u * 0.72) * 18 * f + sin(i + f * 14 - u) * 7 * f;
        const px =
          i * (6 + f * 1.6) + bend + (arm ? sin(f * 29 - u + i) * 4 : 0);
        c.lineTo(px, length * f + 5 * sin(u - 4 * f));
      }
      c.lineWidth = arm ? 5.8 : 1.75;
      c.strokeStyle = grad(
        0,
        0,
        0,
        length,
        `${edge}ec`,
        `${light}bd`,
        `${edge}00`,
      );
      c.stroke();
      if (arm) {
        c.lineWidth = 1.1;
        c.strokeStyle = grad(0, 0, 0, length, white, `${edge}00`);
        c.stroke();
      }
    }
    c.scale(1.03 - 0.2 * pulse, 0.9 + 0.19 * pulse);
    const bell =
      "M-55 0C-55 -72 55 -72 55 0Q51 11 44 5Q37 15 27 8Q18 18 10 10Q0 19 -10 10Q-18 18 -27 8Q-37 15 -44 5Q-51 11 -55 0Z";
    path(
      outline(bell),
      grad(
        0,
        -54,
        0,
        14,
        `${edge}ff`,
        `${light}91`,
        `${violet}44`,
        `${light}ec`,
      ),
      `${edge}df`,
      1.8,
    );
    for (let i = -3; i <= 3; i++) {
      const a = i / 3;
      path(`M0 -53 Q${a * 46} -47 ${a * 51} 3`, null, `${edge}75`, 1.25);
    }
    path("M-54 1 Q0 -13 54 1 Q2 23 -54 1", `${light}7c`, `${edge}df`, 1.3);
    for (let i = -9; i <= 9; i++)
      dot(i * 5.6, 9 - i * i * 0.09, 1.3 + 0.5 * cos(i * 8), white);
    for (let i = 0; i < 27; i++)
      dot(
        sin(i * 4.53) * 42,
        -14 - 21 * (0.5 + 0.5 * cos(i * 9)),
        0.58 + (0.75 * (i % 3)) / 2,
        `${edge}be`,
      );
    path("M-42 -23Q-31 -46 -7 -47Q-28 -41 -42 -23", `${white}bf`);
    halo(0, -15, 24, `${edge}cc`);
    c.restore();
  }
  function turtle(x: number, y: number, dir: number, u: number) {
    c.save();
    c.translate(x, y);
    c.scale(dir, 1);
    c.rotate(0.075 * sin(u));
    const limb = grad(0, -40, 0, 35, mint, jade, pine);
    path(
      "M16 1Q30 -55 60 -44Q43 -27 43 3M-42 5L-74 13Q-67 0 -53 -4",
      limb,
      mint,
      1,
    );
    path("M31 -1Q70 -27 80 -5Q87 10 60 11L34 15", limb, mint, 1.4);
    eye(68, -4, 3.4);
    path(
      "M-63 8 Q-22 -61 46 2 Q27 32 -63 8",
      grad(0, -30, 0, 18, sand, jade, pine),
      sand,
      2,
    );
    path(
      "M-56 3 Q-2 21 43 4 M-38 8L-27 -7L-9 -6L-2 12M-27 -7L-20 -21M-9 -6L5 -20L23 -12L26 9",
      null,
      `${sand}a0`,
      1.8,
    );
    c.save();
    c.translate(29, 7);
    c.rotate(0.58 * sin(u));
    path("M-5 -3 Q-35 15 -41 53 Q-37 65 -7 35 Q21 1 -5 -3", limb, mint, 1.4);
    for (let i = 0; i < 6; i++) dot(-6 - 5 * i, 6 + i * 8, 3, `${mint}7c`);
    c.restore();
    c.restore();
  }
  function bubble(x: number, y: number, r: number, alpha: number) {
    c.save();
    c.globalAlpha = alpha;
    c.beginPath();
    c.arc(x, y, r, 0, T);
    c.strokeStyle = `${ice}ac`;
    c.lineWidth = 0.9;
    c.stroke();
    dot(x - r * 0.36, y - r * 0.53, r * 0.19, white);
    dot(x + r * 0.31, y + r * 0.59, r * 0.14, cyan);
    c.restore();
  }
  function light(width: number, time: number, current: number) {
    c.save();
    c.globalCompositeOperation = "screen";
    for (let i = 0; i < 9; i++) {
      c.save();
      c.translate(
        width * (0.53 + i * 0.046) + 48 * sin(time * 0.32 + i) + current * 18,
        0,
      );
      c.transform(1, 0, -0.7 + 0.1 * cos(time * 0.19 + i), 1, 0, 0);
      const w = 50 + 26 * sin(i);
      const beam = grad(-w, 0, w, 0, `${cyan}00`, `${ice}21`, `${cyan}00`);
      c.fillStyle = beam;
      for (let j = 0; j < 15; j++) {
        c.globalAlpha =
          (1 - j / 15) ** 2 * (0.55 + 0.41 * sin(time * 0.68 + i));
        c.fillRect(-w, j * 34, w * 2, 34);
      }
      c.restore();
    }
    c.restore();
  }
  function grass(
    x: number,
    y: number,
    flip: number,
    t: number,
    current: number,
  ) {
    c.save();
    c.translate(x, y);
    c.scale(flip, 1);
    for (let i = 0; i < 12; i++) {
      const h = 104 + 66 * cos(i * 17),
        a = 8 * i - 32,
        tip = 1.67 * a + 18 * sin(t * 1.18 + i * 0.5) + current * 22;
      const sway = 16 * sin(t + i * 1.4);
      path(
        `M${a} 8 C${a - 30} ${-h * 0.47} ${tip + 24 + sway} ${-h * 0.72} ${tip} ${-h} C${tip + 46 + sway} ${-h * 0.74} ${a - 3} ${-h * 0.33} ${a + 8} 8`,
        grad(0, -h, 0, 5, i % 2 ? mint : sand, jade, pine),
        pine,
        0.5,
      );
    }
    c.restore();
  }
  return { fish, jelly, turtle, bubble, light, grass };
}
