import { reefFish } from "./reef-fish";
import { reefSurface } from "./reef-surface";
import { reefTurtle } from "./reef-turtle";

const { sin, cos, PI } = Math;
const T = 2 * PI;
type Paint = string | CanvasGradient;

/** Canvas artwork for the reef preset. All coordinates are local to the animal. */
function brushes(c: CanvasRenderingContext2D) {
  const style = getComputedStyle(c.canvas);
  const token = (name: string) => {
    // CSS minification can shorten six-digit colors. Expand before adding an alpha byte.
    const hex = style.getPropertyValue(`--reef-${name}`).trim();
    return hex.replace(/^#(\w)(\w)(\w)$/, "#$1$1$2$2$3$3");
  };
  const ink = token("ink");
  const cyan = token("cyan");
  const ice = token("ice");
  const pearl = token("pearl");
  const white = token("white");
  const violet = token("violet");
  const orchid = token("orchid");
  const mint = token("mint");
  const jade = token("jade");
  const pine = token("pine");
  const sand = token("sand");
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
  return {
    c,
    ink,
    token,
    grad,
    path,
    dot,
    eye,
    halo,
    outline,
    cyan,
    ice,
    pearl,
    white,
    violet,
    orchid,
    mint,
    jade,
    pine,
    sand,
  };
}

export type ReefBrushes = ReturnType<typeof brushes>;

export function reefArt(c: CanvasRenderingContext2D) {
  const tools = brushes(c);
  const {
    token,
    grad,
    path,
    dot,
    halo,
    outline,
    cyan,
    ice,
    pearl,
    white,
    violet,
    orchid,
    mint,
    jade,
    pine,
    sand,
  } = tools;
  const fish = reefFish(tools);
  const surface = reefSurface(token);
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
  const turtle = reefTurtle(tools);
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
    const shafts = surface(c, width, time);
    c.save();
    c.globalCompositeOperation = "screen";
    for (let i = 0; i < shafts.length; i++) {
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
          (1 - j / 15) ** 2 *
          (0.26 + 0.24 * sin(time * 0.68 + i) + Math.min(0.5, shafts[i] / 120));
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
