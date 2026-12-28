import type { CoverLayoutRect } from "./SkinDynamicBackdrop";

/**
 * Live Windmill Coast sails. The art and motion match the sails that used to be
 * baked into the 1.x video, in the 1672 × 941 coordinates of the source plate.
 */
export const PLATE = { width: 1672, height: 941 } as const;
export const PIVOT = { x: 1310, y: 345 } as const;
/** One loop turns the four identical sails by a quarter turn. */
export const SAIL_PERIOD_MS = 5000;
export const SAIL_REST_DEG = 35;

const ROTOR_RADIUS = 350;
const SHADOW_RADIUS = 370;
const HUB_RADIUS = 20;
const SHADOW_OFFSET = { x: 43, y: 26 } as const;
/** Gaussian sigma of the wall shadow in 1920 × 1080 video pixels. */
const SHADOW_SIGMA = 3;
const MAX_CANVAS_PX = 2048;
/** The sails cast a shadow only on the tower wall and roof. */
const TOWER: ReadonlyArray<readonly [number, number]> = [
  [1129, 360],
  [1310, 214],
  [1490, 355],
  [1478, 358],
  [1524, 683],
  [1105, 691],
  [1148, 360],
];

/** Sail angle in degrees at loop phase `t` in `0..1`, with a slight gust. */
export function sailAngle(t: number): number {
  return SAIL_REST_DEG + 90 * t - 1.2 * Math.sin(2 * Math.PI * t);
}

/** Dense linear keyframes so the compositor follows the gust closely. */
export function sailKeyframes(steps = 24): Keyframe[] {
  return Array.from({ length: steps + 1 }, (_, i) => ({
    offset: i / steps,
    transform: `rotate(${sailAngle(i / steps).toFixed(3)}deg)`,
  }));
}

export interface SquareBox {
  left: number;
  top: number;
  size: number;
}

export interface WindmillPlacement {
  rotor: SquareBox;
  shadow: SquareBox;
  hub: SquareBox;
  /** CSS `clip-path` in the container's pixel space. */
  towerClip: string;
  /** CSS pixels per plate unit. */
  scale: number;
}

const px = (value: number) => `${Math.round(value * 10) / 10}px`;

/** Map the plate geometry onto the cover-fitted wallpaper rectangle. */
export function placeWindmill(stage: CoverLayoutRect): WindmillPlacement {
  const kx = stage.width / PLATE.width;
  const ky = stage.height / PLATE.height;
  const box = (x: number, y: number, radius: number): SquareBox => ({
    left: stage.left + x * kx - radius * kx,
    top: stage.top + y * ky - radius * kx,
    size: 2 * radius * kx,
  });
  return {
    rotor: box(PIVOT.x, PIVOT.y, ROTOR_RADIUS),
    shadow: box(
      PIVOT.x + SHADOW_OFFSET.x,
      PIVOT.y + SHADOW_OFFSET.y,
      SHADOW_RADIUS,
    ),
    hub: box(PIVOT.x, PIVOT.y, HUB_RADIUS),
    towerClip: `polygon(${TOWER.map(
      ([x, y]) => `${px(stage.left + x * kx)} ${px(stage.top + y * ky)}`,
    ).join(", ")})`,
    scale: kx,
  };
}

/** Backing-store size for a square canvas, capped to bound memory. */
export function canvasPixels(cssSize: number, dpr: number): number {
  return Math.max(1, Math.min(MAX_CANVAS_PX, Math.round(cssSize * dpr)));
}

type Ctx = CanvasRenderingContext2D;

function stroke(c: Ctx, d: string, color: string, width: number) {
  c.strokeStyle = color;
  c.lineWidth = width;
  c.stroke(new Path2D(d));
}

function line(
  c: Ctx,
  x: number,
  y: number,
  x2: number,
  y2: number,
  width: number,
  color: string,
) {
  stroke(c, `M${x} ${y}L${x2} ${y2}`, color, width);
}

function gradient(
  c: Ctx,
  x: number,
  y: number,
  x2: number,
  y2: number,
  colors: string[],
) {
  const g = c.createLinearGradient(x, y, x2, y2);
  for (const [i, color] of colors.entries())
    g.addColorStop(i / (colors.length - 1), color);
  return g;
}

/** One sail pointing up from the pivot. The leech tapers into the foot, leaving the ladder exposed by the stock. */
function drawSail(c: Ctx) {
  const umber = "#462a26";
  stroke(c, "M7 -92L66 -303L5 -307Z", umber, 1.4);
  stroke(c, "M4 -48L61 -289L7 -310Z", "#76402a", 1.5);
  const tops = [-10, 11, 35, 61];
  const feet = [-12, 9, 24, 40];
  for (let i = 0; i < 4; i++) {
    line(c, tops[i], -311, feet[i], -98, 4, umber);
    line(c, tops[i] - 0.3, -311, feet[i] - 0.3, -98, 2.3, "#b77340");
  }
  for (let j = 0; j <= 14; j++) {
    const y = -100 - j * 14.8;
    const r = 43 + j * 1.5;
    line(c, -14, y, r, y, 4, umber);
    line(c, -14, y - 0.6, r, y - 0.6, 1.7, "#cb8951");
  }
  for (let j = 0; j < 12; j++) {
    const y = -130 - 14.8 * j;
    const x = 43 + j * 1.5;
    const accent = j === 10 || j === 1;
    const panel = new Path2D(`M10 ${y}L${x} ${y + 0.4}q-1.8 -7 1.5 -15.1H10Z`);
    c.fillStyle = accent
      ? gradient(c, 10, y - 15, 10, y, ["#a43e23", "#ec7e46", "#ce522d"])
      : gradient(c, 9, y - 15, 11, y, [
          "#c69462",
          "#ffe4a3",
          "#fff5cd",
          "#ffedbe",
          "#f1c889",
        ]);
    c.fill(panel);
    c.strokeStyle = "#b27947";
    c.lineWidth = 0.65;
    c.stroke(panel);
    line(c, 10, y - 0.6, x, y - 0.6, 1, "#ffeab6");
    line(c, 13, y - 1, 13, y - 14, 2, "#88512f66");
    line(c, x - 2, y, x - 0.5, y - 15, 1.3, "#d8a270");
    line(c, x * 0.56 + 4, y, x * 0.56 + 5, y - 14, 1, "#a17d514d");
  }
  const stock = new Path2D("M-8 0L-4 -319L4 -319L9 0Z");
  c.fillStyle = gradient(c, -6, 0, 7, 0, [
    "#452422",
    "#efad64",
    "#af6130",
    "#814428",
    "#4d2822",
  ]);
  c.fill(stock);
  c.strokeStyle = umber;
  c.lineWidth = 1.6;
  c.stroke(stock);
  for (const y of [-20, -67, -74, -103, -300, -308]) {
    line(c, -6, y, 7, y, 5, "#292635");
    line(c, -5, y - 1, 6, y - 1, 1.4, "#85818a");
  }
  line(c, -2, -17, 0, -290, 1.4, "#ffd08599");
  line(c, 1, -85, 1, -253, 0.9, "#52262277");
}

function drawSails(c: Ctx) {
  for (let i = 0; i < 4; i++) {
    drawSail(c);
    c.rotate(Math.PI / 2);
  }
}

function ring(c: Ctx, x: number, y: number, r: number, color: string) {
  c.fillStyle = color;
  c.beginPath();
  c.arc(x, y, r, 0, Math.PI * 2);
  c.fill();
}

function prepare(canvas: HTMLCanvasElement, size: number, radius: number) {
  canvas.width = size;
  canvas.height = size;
  let c: Ctx | null = null;
  try {
    c = canvas.getContext("2d");
  } catch {
    return null;
  }
  if (!c) return null;
  const k = size / (2 * radius);
  c.setTransform(k, 0, 0, k, size / 2, size / 2);
  c.clearRect(-radius, -radius, 2 * radius, 2 * radius);
  return c;
}

/** Sails at rest angle 0 around the canvas centre, over the rotation-invariant back hub. */
export function paintRotor(canvas: HTMLCanvasElement, size: number) {
  const c = prepare(canvas, size, ROTOR_RADIUS);
  if (!c) return;
  ring(c, 0, 0, 26, "#442227");
  ring(c, 0, 0, 22, "#80432a");
  drawSails(c);
}

/** Front hub. Its highlights sit off-centre, so it stays still while the sails turn. */
export function paintHub(canvas: HTMLCanvasElement, size: number) {
  const c = prepare(canvas, size, HUB_RADIUS);
  if (!c) return;
  ring(c, 0, 0, 17, "#362530");
  ring(c, -1, -1, 15, "#af6531");
  ring(c, -2, -2, 13, "#ffd089");
  ring(c, 0, 0, 12, "#663328");
  ring(c, 0, 0, 8, "#392934");
  ring(c, -1, -1, 5, "#c18b59");
  ring(c, -3, -3, 2, "#ffe5a5");
}

/**
 * Blurred sail silhouette. Blur is rotation invariant, so it is baked once and
 * turned by the compositor. A canvas shadow is used because `ctx.filter` is not
 * available in every WebView.
 */
export function paintShadow(canvas: HTMLCanvasElement, size: number) {
  const c = prepare(canvas, size, SHADOW_RADIUS);
  if (!c) return;
  const k = size / (2 * SHADOW_RADIUS);
  const offset = size * 2;
  // Canvas shadow offsets and blur ignore the transform, so convert to backing pixels.
  const sigma = SHADOW_SIGMA * k * (PLATE.width / 1920);
  c.setTransform(k, 0, 0, k, size / 2 - offset, size / 2);
  c.shadowColor = "#252644";
  c.shadowBlur = 2 * sigma;
  c.shadowOffsetX = offset;
  drawSails(c);
}
