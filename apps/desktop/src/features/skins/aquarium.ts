import {
  sceneHeight as H,
  type LiveScene,
  type ScenePointer,
} from "./LiveBackdrop";
import { reefArt } from "./reef-art";
import { turtleStroke } from "./reef-turtle";

const { sin, cos, PI, abs } = Math;
const random = (lo: number, hi: number) => lo + (hi - lo) * Math.random();
const clamp = (n: number, limit: number) =>
  Math.max(-limit, Math.min(n, limit));

function spawn(x: number, y: number, size: number, dir: number) {
  return {
    x,
    y,
    size,
    vx: dir * random(36, 67),
    vy: 0,
    heading: dir,
    tailHeading: dir,
    phase: random(0, 2 * PI),
    pace: random(0.82, 1.14),
  };
}

type Fish = ReturnType<typeof spawn>;

/** Steer with inertia. A passing pointer scatters the school, a still one attracts curious fish. */
export function steer(
  f: Fish,
  school: Fish[],
  dt: number,
  vx: number,
  vy: number,
  pointer: ScenePointer | null,
) {
  for (const peer of school) {
    if (peer === f) continue;
    const dx = f.x - peer.x,
      dy = f.y - peer.y;
    const reach = 55 * (peer.size + f.size);
    const distance = Math.hypot(dx, dy);
    if (distance < reach) {
      const push = (215 * (1 - distance / reach)) / Math.max(distance, 0.1);
      vx += dx * push;
      vy += dy * push;
    }
  }
  if (pointer) {
    const dx = f.x - pointer.x,
      dy = f.y - pointer.y,
      d = Math.hypot(dx, dy);
    const near = pointer.still ? 295 : 178;
    if (d < near) {
      const force = pointer.still
        ? clamp((70 - d) * 2, 116)
        : 310 * (1 - d / near);
      const weight = pointer.still ? 0.26 : 1;
      vx = vx * weight + (force * dx) / Math.max(1, d);
      vy = vy * weight + (force * dy) / Math.max(1, d);
    }
  }
  const response = 1 - Math.exp(-dt * 3);
  f.vx += (vx - f.vx) * response;
  f.vy += (clamp(vy, 120) - f.vy) * response;
  f.x += dt * f.vx;
  f.y += dt * f.vy;
  const facing = abs(f.vx) > 9 ? Math.sign(f.vx) : Math.sign(f.heading) || 1;
  f.heading += clamp(facing - f.heading, dt * 2.65);
  f.tailHeading += (f.heading - f.tailHeading) * (1 - Math.exp(-dt * 6.4));
  f.phase += dt * (3.1 + Math.hypot(f.vx, f.vy) * 0.066) * f.pace;
}

function group(
  type: number,
  count: number,
  size: number,
  x: number,
  y: number,
  dir: number,
) {
  x += random(-72, 72);
  y += random(-48, 48);
  const members = Array.from({ length: count }, (_, i) =>
    spawn(
      x - dir * size * 64 * i,
      y + (i === 0 ? 0 : (i % 2 ? 1 : -1) * size * random(42, 66)),
      size * random(0.82, 1.13),
      dir,
    ),
  );
  return {
    members,
    type,
    dir,
    goalY: y,
    changeIn: random(2, 6),
    speed: random(50, 99),
  };
}
function newBubble(width: number) {
  return {
    x:
      width *
      ([0.12, 0.32, 0.67, 0.86][Math.floor(random(0, 4))] +
        random(-0.025, 0.025)),
    y: H * random(0.8, 1),
    r: random(1.5, 6),
    speed: random(35, 87),
    phase: random(0, 6.28),
  };
}

/** Retain each animal's state across frames, pauses and viewport changes. */
export const createAquarium: LiveScene = (ctx) => {
  const paint = reefArt(ctx);
  let time = 0,
    previousWidth = 0,
    current = 0,
    flowTarget = random(-1, 1),
    flowTime = 3;
  let groups: ReturnType<typeof group>[] = [];
  let bubbles: ReturnType<typeof newBubble>[] = [];
  const jellies = Array.from({ length: 5 }, (_, i) => ({
    x: [0.28, 0.69, 0.51, 0.83, 0.13][i] + random(-0.045, 0.045),
    y: [0.45, 0.55, 0.26, 0.75, 0.73][i] * H + random(-45, 45),
    phase: random(0, PI * 2),
    size: [1.08, 1.28, 0.63, 0.58, 0.75][i],
    rate: random(1.8, 2.72),
  }));
  let turtleX = 0,
    turtleSpeed = 45,
    turtlePhase = 0,
    turtleWait = random(1, 4),
    turtleY = random(185, 590),
    turtleDir = 1;
  return (dt, width, pointer) => {
    if (!previousWidth) {
      groups = [
        group(2, 12, 0.43, width * 0.33, 435, 1),
        group(2, 10, 0.46, width * 0.74, 300, -1),
        group(0, 9, 0.64, width * 0.42, 210, 1),
        group(1, 7, 0.79, width * 0.47, 580, -1),
        group(3, 6, 0.66, width * 0.33, 705, 1),
        group(4, 3, 1.23, width * 0.68, 235, -1),
        group(4, 2, 1.07, width * 0.17, 448, 1),
      ];
      bubbles = Array.from({ length: 85 }, () => ({
        ...newBubble(width),
        y: random(0, H),
      }));
    }
    if (previousWidth && width !== previousWidth) {
      const ratio = width / previousWidth;
      for (const { members } of groups) for (const f of members) f.x *= ratio;
      for (const b of bubbles) b.x *= ratio;
      turtleX *= ratio;
    }
    previousWidth = width;
    ctx.clearRect(0, 0, width, H);
    time += dt;
    flowTime -= dt;
    if (flowTime <= 0) {
      flowTarget = random(-1, 1);
      flowTime = random(3, 9);
    }
    current += (flowTarget - current) * (1 - Math.exp(-dt * 0.7));
    paint.light(width, time, current);
    for (const b of bubbles) {
      b.y -= dt * b.speed;
      b.x += dt * current * 12;
      if (b.y < -9) Object.assign(b, newBubble(width));
      paint.bubble(
        b.x + sin(b.phase + time * 1.7) * 9,
        b.y,
        b.r,
        Math.min(0.84, (H - b.y) / 75),
      );
    }
    for (const [i, j] of jellies.entries()) {
      j.phase += dt * j.rate;
      j.y -= dt * (8 + 29 * ((1 + cos(j.phase - 0.52)) / 2) ** 3);
      j.x += (dt * (current * 16 + 9 * sin(j.phase * 0.27))) / width;
      if (j.y < -185 * j.size) {
        j.y = H + 70 * j.size;
        j.x = random(0.12, 0.88);
        j.rate = random(1.8, 2.72);
      }
      j.x = Math.min(0.95, Math.max(0.05, j.x));
      paint.jelly(
        j.x * width,
        j.y,
        j.size,
        j.phase,
        i % 3,
        current * 0.21 + 0.09 * sin(j.phase * 0.48),
      );
    }
    turtleWait -= dt;
    if (turtleWait <= 0) {
      turtlePhase += dt * (1.42 + turtleSpeed * 0.005);
      const { thrust } = turtleStroke(turtlePhase);
      turtleSpeed += dt * (143 * thrust - 0.93 * (turtleSpeed - 33));
      turtleX += dt * turtleSpeed;
      const depth = turtleX / 185;
      paint.turtle(
        turtleDir === 1 ? turtleX - 135 : width + 135 - turtleX,
        turtleY + sin(depth) * 35 + 3 * cos(turtlePhase),
        turtleDir,
        turtlePhase,
        0.18 * cos(depth),
      );
      if (turtleX > width + 270) {
        turtleX = 0;
        turtleWait = random(25, 61);
        turtleDir *= -1;
        turtleY = random(160, 620);
      }
    }
    for (const g of groups) {
      const leader = g.members[0];
      g.changeIn -= dt;
      if (g.changeIn <= 0) {
        const roll = Math.random();
        g.goalY = random(147, 700);
        g.speed =
          roll < 0.12 ? 0 : roll > 0.9 && g.type !== 4 ? 202 : random(46, 105);
        g.changeIn =
          g.speed === 0 || g.speed > 150 ? random(0.6, 1.6) : random(3, 8);
        if (Math.random() < 0.24) g.dir *= -1;
      }
      if (leader.x < width * 0.09) g.dir = 1;
      if (leader.x > width * 0.91) g.dir = -1;
      const cruise = g.speed * (g.type === 2 ? 0.63 : 1);
      for (const [index, f] of g.members.entries()) {
        const drift = sin(f.phase * 0.45) * 10;
        const targetX =
          leader.x - g.dir * index * 68 * f.size + 14 * sin(f.phase * 0.25);
        const targetY =
          leader.y +
          (index % 2 === 0 ? 1 : -1) * f.size * (56 + index * 5) +
          21 * cos(f.phase * 0.17);
        let vx =
          index === 0
            ? g.dir * cruise
            : leader.vx + clamp((targetX - f.x) * 1.25, 102);
        let vy =
          index === 0
            ? clamp((g.goalY - f.y) * 0.55, 39)
            : clamp((targetY - f.y) * 1.16, 65);
        vx += current * 10 + drift;
        vy += drift;
        if (f.x < 45) vx = Math.max(65, vx);
        if (f.x > width - 45) vx = Math.min(-65, vx);
        if (f.y < 82) vy = Math.max(42, vy);
        if (f.y > H - 115) vy = Math.min(-42, vy);
        steer(f, g.members, dt, vx, vy, pointer);
        const angle = clamp(f.vy / (abs(f.vx) + 48), 0.45);
        // Distant shoals disappear into the shadows along the reef margins.
        const margin = Math.min(f.x, width - f.x) / width;
        const visibility = Math.max(
          0,
          Math.min(1, (margin - 0.028 - 0.17 * (f.y / H) ** 2) * 12),
        );
        paint.fish(
          f.x,
          f.y,
          f.size,
          f.heading,
          f.tailHeading,
          angle,
          f.phase,
          g.type,
          g.type === 2 ? 0.72 * visibility : 0.96,
        );
      }
    }
    paint.grass(54, H, 1, time, current);
    paint.grass(width - 68, H, -1, time + 0.8, current);
  };
};
