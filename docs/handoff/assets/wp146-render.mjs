// Offline source for the 16 s, 24 fps Coral Aquarium wallpaper. Never shipped in the skin.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "@playwright/test";

const output = mkdtempSync(join(tmpdir(), "coral-aquarium-"));
console.log(output);
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await page.goto(new URL("./wp146-reef.png", import.meta.url).href);
  await page.evaluate(async () => {
    const img = document.querySelector("img");
    await img.decode();
    const frame = document.createElement("canvas");
    const W = (frame.width = 1920),
      H = (frame.height = 1080);
    const c = frame.getContext("2d", {
      alpha: false,
      willReadFrequently: true,
    });
    const { sin, cos, PI } = Math,
      T = 2 * PI;
    const rnd = (i) => {
      const r = sin(i * 768.37 + 932) * 34342.17;
      return r - Math.floor(r);
    };
    function path(s, col, stroke, w = 1) {
      const p = new Path2D(s);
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
    function grad(x, y, xx, yy, ...cols) {
      const g = c.createLinearGradient(x, y, xx, yy);
      cols.forEach((v, i) => g.addColorStop(i / (cols.length - 1), v));
      return g;
    }
    function dot(x, y, r, col) {
      c.fillStyle = col;
      c.beginPath();
      c.arc(x, y, r, 0, T);
      c.fill();
    }
    function halo(x, y, r, col) {
      const g = c.createRadialGradient(x, y, 0, x, y, r);
      g.addColorStop(0, col);
      g.addColorStop(1, col.slice(0, 7) + "00");
      dot(x, y, r, g);
    }
    function eye(x, y, r) {
      dot(x, y, r + 1, "#fff7ba");
      dot(x, y, r, "#05122a");
      dot(x - 0.3 * r, y - 0.34 * r, 0.28 * r, "#ffffff");
    }
    // Animate the tail, stretched dorsal fin and translucent pectoral fin separately.
    function banner(u) {
      const black = "#061739",
        gold = "#ffb214",
        ivory = "#ffffe1";
      c.save();
      c.translate(35, -1);
      c.scale(0.81 + 0.21 * cos(2 * u), 1);
      c.rotate(0.14 * sin(u));
      path(
        "M-5 -7 Q7 -7 24 -20 Q18 -3 23 15 Q9 8 -5 7Z",
        grad(0, -16, 0, 14, "#fdfeca", "#ffd928", "#f78819"),
        "#fff8c9",
        0.8,
      );
      for (let k = -3; k <= 3; k++)
        path("M-1 0L20 " + (4 * k - 2), null, "#ffe99a96", 0.6);
      c.restore();
      const a = 6 * sin(u * 0.5),
        b = 9 * sin(u * 0.5 - 1);
      path(
        "M-19 -18 Q-1 -58 32 -65 Q56 -73 93 " +
          (-68 + b) +
          " Q54 " +
          (-67 + a) +
          " 29 -55 Q15 -49 17 -33 Q33 -35 39 -22 L38 -4 L16 3Z",
        grad(0, -61, 18, -23, "#ffffea", "#f6fcf4", "#fff296", gold),
        "#fffdcf",
        1,
      );
      path(
        "M-8 23 Q12 37 22 35 Q34 30 39 8L31 -3Z",
        grad(2, 7, 23, 34, gold, "#ff790d", "#ffe074"),
      );
      path("M-24 11Q-12 31 -18 41 Q-2 32 -2 17Z", black, ivory, 0.6);
      const body =
        "M-47 9 Q-42 7 -35 -5 Q-21 -25 -5 -30 Q12 -33 27 -17 L38 -6 L38 6 Q28 7 18 18 Q0 34 -22 19 Q-35 14 -46 14Z";
      path(
        body,
        grad(0, -29, 5, 25, "#fffcde", "#fff9e3", "#c1edfb", "#5691b3"),
        ivory,
        0.65,
      );
      c.save();
      c.clip(new Path2D(body));
      path("M-49 1L-19 -35 Q-31 -4 -11 29L-25 24 Q-35 12 -48 13Z", black);
      path(
        "M-7 -36Q-7 -9 15 27L36 6L33 -3Q17 -4 10 -35Z",
        grad(0, -24, 0, 24, "#113c5c", black, "#17315b"),
      );
      path(
        "M-30 -13Q-18 -27 -4 -35L-4 -16Q-12 -7 -24 -3Z",
        grad(-12, -27, -17, -6, ivory, "#ffcc20", "#fd8908"),
      );
      path("M10 -36Q19 -11 31 -3L45 -4L44 -31Z", gold);
      path("M-47 7L-38 5L-34 16L-46 13Z", "#ffbf4a");
      path("M-21 -9 Q-28 3 -19 11", null, "#2a577c99", 0.8);
      c.restore();
      eye(-30, -1, 3);
      path("M-46 11L-41 11", null, black, 0.9);
      c.save();
      c.translate(-15, 4);
      c.rotate(0.16 * sin(u + 1));
      c.scale(0.83 + 0.17 * cos(u), 1);
      path(
        "M0 0 Q9 -6 22 -1 Q25 6 18 11 Q8 11 0 3Z",
        grad(0, 0, 23, 0, "#edb433", "#ffda4588", "#fffacd6b"),
        "#fff8c8bb",
        0.75,
      );
      for (let j = 0; j < 4; j++)
        path("M1 2L21 " + (3 * j - 1), null, "#fffbd589", 0.58);
      c.restore();
    }
    // Palette indices 0–3 are cyan, orange, distant silhouettes and violet.
    function shoalFish(u, type) {
      const [d, m, h, l] = [
        ["#0c5382", "#33def0", "#cbffff", "#498ef5"],
        ["#be253c", "#ff831c", "#fff58c", "#ff4a69"],
        ["#064473", "#0a678c", "#34b5cf", "#0e507f"],
        ["#53458a", "#be70eb", "#fff7cc", "#ef6571"],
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
      path(body, grad(-1, -15, 0, 16, h, m, m, h, d));
      path("M-30 -4Q-10 -14 22 -3 Q-5 -7 -30 -4", h + "b3");
      path("M-18 -6 Q-13 2 -19 8", null, d + "b7", 0.7);
      path(
        "M-13 2 Q3 -2 8 " + (6 + 3 * sin(u)) + "Q-3 11 -13 2Z",
        l + "98",
        h + "99",
        0.65,
      );
      if (type !== 2) eye(-27, -1, 2.5);
    }
    function fish(x, y, s, dir, ang, u, type, alpha) {
      c.save();
      c.translate(x, y);
      c.scale(dir === 1 ? -s : s, s);
      c.rotate(ang + 0.022 * sin(u));
      c.globalAlpha = alpha;
      if (type === 4) banner(u);
      else shoalFish(u, type);
      c.restore();
    }
    function swarm(
      t,
      offset,
      dir,
      y0,
      count,
      scale,
      type,
      opacity,
      spread,
      slope,
      depth,
    ) {
      // Duplicate each group at regular intervals so slower layers meet at the loop boundary.
      const seed = offset * 110,
        rate = type === 2 ? 1 / 3 : 0.5;
      for (let shift = 0; shift < 0.99; shift += rate) {
        for (let i = count - 1; i >= 0; i--) {
          const k = seed + i * 3.8,
            r = rnd(k),
            dz = depth * (r - 0.5);
          const pos =
            (offset + shift + dir * (t * rate - (i * spread) / 2400) + 2) % 1;
          const x =
            pos * 2400 -
            240 +
            20 * sin(T * t * 2 + k) +
            28 * (rnd(k + 4) - 0.5);
          const y =
            y0 +
            (x - 960) * slope +
            (i % 2 === 0 ? 1 : -1) *
              (16 + Math.sqrt(i) * 22) *
              (i === 0 ? 0 : 1) +
            dz +
            24 * sin(T * t * 2 + k * 0.5);
          fish(
            x,
            y,
            scale * (0.72 + 0.36 * r),
            dir,
            -slope * dir - 0.09 * cos(T * t * 2 + k * 0.5),
            T * t * (28 + 2 * Math.floor(5 * r)) + k,
            type,
            opacity * (0.73 + 0.27 * r),
          );
        }
      }
    }
    function bubbles(t, x, y, n, size) {
      for (let i = 0; i < n; i++) {
        const k = x + 3 * i,
          f = (i / n + t + 0.035 * rnd(k)) % 1,
          r = (1.9 + 6 * rnd(k + 1)) * size * (1 + 0.25 * f);
        const px =
            x +
            70 * (rnd(k + 2) - 0.5) +
            13 * sin(f * 31 + k) +
            28 * sin(6 * f + x),
          py = y - f * (y + 40);
        c.save();
        c.translate(px, py);
        c.globalAlpha =
          Math.min(0.8, f * 8, (1 - f) * 10) * (0.55 + 0.45 * rnd(k));
        c.scale(1, 0.94 + 0.06 * sin(k + 30 * f));
        const g = c.createRadialGradient(0, 0, 0, 0, 0, r);
        g.addColorStop(0, "#1761be04");
        g.addColorStop(0.62, "#60efff19");
        g.addColorStop(0.91, "#92ebff68");
        g.addColorStop(1, "#cafffff0");
        dot(0, 0, r, g);
        dot(-r * 0.32, -r * 0.53, 0.18 * r, "#fff");
        dot(r * 0.24, r * 0.62, 0.12 * r, "#94ffff");
        c.restore();
      }
    }
    window.draw = (t) => {
      const v = t * T;
      c.drawImage(img, 0, 0, W, H);
      swarm(t, 0.24, 1, 558, 14, 0.53, 2, 0.8, 35, -0.065, 63);
      swarm(t, 0.57, -1, 233, 10, 0.69, 0, 0.75, 45, -0.034, 56);
      c.save();
      c.globalCompositeOperation = "screen";
      for (let i = 0; i < 11; i++) {
        c.save();
        const r = rnd(i),
          w = 40 + 130 * r;
        c.translate(910 + 825 * r + 56 * cos(v + i), -40);
        c.transform(1, 0, -0.79 + 0.08 * sin(v + i), 1, 0, 0);
        const g = grad(-w, 0, w, 0, "#4fdfff00", "#81edff", "#4fdfff00");
        for (let j = 0; j < 60; j++) {
          c.globalAlpha =
            (1 - j / 60) ** 2 * (0.07 + 0.045 * sin(i * 3 + v * 3));
          c.fillStyle = g;
          c.fillRect(-w, 18 * j, w * 2, 18);
        }
        c.restore();
      }
      for (let i = 0; i < 120; i++) {
        const k = i * 7,
          x = rnd(k) * W + 20 * sin(v * 2 + i),
          z = sin(v * 3 + i * 2),
          y = 74 * rnd(k + 1) + 3 * z;
        c.save();
        c.translate(x, y);
        c.scale(1, 0.078);
        c.globalAlpha = 0.32 * (1 + z);
        halo(0, 0, 9 + rnd(i) * 70, "#caffffa3");
        c.restore();
      }
      for (let i = 0; i < 18; i++) {
        c.save();
        c.translate(
          280 + rnd(i) * 900 + 45 * sin(v * 2 + i),
          930 + 125 * rnd(i + 25) + 13 * cos(v * 3 + i),
        );
        c.scale(1, 0.16);
        c.globalAlpha = 0.2 + 0.16 * sin(i + v * 3);
        halo(0, 0, 140, "#cefffc");
        c.restore();
      }
      for (let i = 0; i < 205; i++) {
        const k = i * 6.1,
          x = W * rnd(k) + 18 * sin(v + k),
          y = H * rnd(k + 3) + 22 * cos(v + k);
        c.globalAlpha = 0.24 + 0.2 * cos(v * 2 + k);
        dot(x, y, 0.55 + rnd(k + 1) * 1.47, "#b4ffff");
      }
      c.restore();
      bubbles(t, 245, 817, 28, 1);
      bubbles(t, 1678, 715, 34, 0.9);
      bubbles(t, 1262, 821, 21, 0.64);
      bubbles(t, 486, 902, 19, 0.52);
      swarm(t, 0.35, 1, 381, 8, 1.08, 1, 0.98, 59, 0.022, 50);
      swarm(t, 0.55, 1, 723, 5, 0.85, 3, 0.89, 55, -0.065, 22);
      for (const [j, f, y0, size] of [
        [0, 0.683, 405, 1.78],
        [1, 0.79, 260, 1.24],
        [2, 0.818, 488, 1.48],
        [3, 0.177, 595, 1.54],
        [4, 0.274, 669, 1.18],
      ]) {
        const x = ((f + 1 - t) % 1) * 2400 - 240 + 22 * sin(v * 2 + j);
        const phase = v * 2 + j * 0.82;
        fish(
          x,
          y0 + 42 * sin(phase),
          size * (1 + 0.07 * cos(phase)),
          -1,
          0.215 * cos(phase),
          v * (18 + j * 2) + j,
          4,
          0.99 - 0.035 * j,
        );
      }
      return frame.toDataURL("image/png").split(",")[1];
    };
  });

  // Render an extra sample to verify the wrap; omit frame 384 when encoding.
  const frames = process.argv.includes("--all")
    ? Array.from({ length: 385 }, (_, i) => i)
    : [0, 96, 192, 288, 384];
  for (const frame of frames) {
    const buf = Buffer.from(
      await page.evaluate((i) => window.draw(i / 384), frame),
      "base64",
    );
    writeFileSync(join(output, frame + ".png"), buf);
  }
} finally {
  await browser.close();
}
