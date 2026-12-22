#!/usr/bin/env node
/**
 * Builds the official Braid skin marketplace assets from `marketplace/sources/*`:
 * - Procedural wallpaper & preview PNGs (zero external assets, deterministic output)
 * - Portable `.braid-skin` ZIP archives in `marketplace/packages/`
 * - Official `marketplace/registry.json` with SHA-256 checksums and byte sizes
 * - `marketplace/mock-catalog.json` consumed by the desktop mock API (assets inlined)
 *
 * Usage: node scripts/build-skin-marketplace.mjs
 * Optional env: BRAID_SKINS_BASE_URL=https://raw.githubusercontent.com/<owner>/<repo>/main/marketplace
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MARKETPLACE_DIR = path.join(ROOT, "marketplace");
const SOURCES_DIR = path.join(MARKETPLACE_DIR, "sources");
const PACKAGES_DIR = path.join(MARKETPLACE_DIR, "packages");
const PREVIEWS_DIR = path.join(MARKETPLACE_DIR, "previews");
const REGISTRY_PATH = path.join(MARKETPLACE_DIR, "registry.json");
const MOCK_CATALOG_PATH = path.join(MARKETPLACE_DIR, "mock-catalog.json");
const BASE_URL = (
  process.env.BRAID_SKINS_BASE_URL ??
  "https://raw.githubusercontent.com/ghost0211/Braid/main/marketplace"
).replace(/\/+$/, "");
const MIN_APP_VERSION = "0.6.0";

const SKIN_ORDER = [
  "midnight-sakura",
  "solar-paper",
  "cyber-glyphs",
  "evergreen-mist",
  "terracotta-dusk",
  "ink-wash",
  "neon-arcade",
  "ocean-abyss",
  "espresso-latte",
];

// ---------------------------------------------------------------------------
// Minimal RGB canvas + PNG encoder (no external dependencies)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgb) {
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  const prev = Buffer.alloc(stride);
  const current = Buffer.alloc(stride);
  const candidates = [
    Buffer.alloc(stride),
    Buffer.alloc(stride),
    Buffer.alloc(stride),
    Buffer.alloc(stride),
  ];

  for (let y = 0; y < height; y += 1) {
    rgb.copy(current, 0, y * stride, (y + 1) * stride);

    // Filter 0 (None)
    current.copy(candidates[0]);
    // Filter 1 (Sub)
    for (let i = 0; i < stride; i += 1) {
      const left = i >= 3 ? current[i - 3] : 0;
      candidates[1][i] = (current[i] - left) & 0xff;
    }
    // Filter 2 (Up)
    for (let i = 0; i < stride; i += 1) {
      candidates[2][i] = (current[i] - prev[i]) & 0xff;
    }
    // Filter 3 (Average)
    for (let i = 0; i < stride; i += 1) {
      const left = i >= 3 ? current[i - 3] : 0;
      candidates[3][i] = (current[i] - ((left + prev[i]) >> 1)) & 0xff;
    }

    let bestType = 0;
    let bestScore = Number.POSITIVE_INFINITY;
    for (let type = 0; type < 4; type += 1) {
      const filter = candidates[type];
      let score = 0;
      for (let i = 0; i < stride; i += 1) {
        const v = filter[i];
        score += v < 128 ? v : 256 - v;
      }
      if (score < bestScore) {
        bestScore = score;
        bestType = type;
      }
    }
    const rowOffset = y * (stride + 1);
    raw[rowOffset] = bestType;
    candidates[bestType].copy(raw, rowOffset + 1);
    current.copy(prev);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB color type
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function hexToRgb(hex) {
  const clean = hex.replace(/^#/, "");
  const full =
    clean.length === 3
      ? clean
          .split("")
          .map((c) => c + c)
          .join("")
      : clean.slice(0, 6);
  return [
    Number.parseInt(full.slice(0, 2), 16),
    Number.parseInt(full.slice(2, 4), 16),
    Number.parseInt(full.slice(4, 6), 16),
  ];
}

function clampByte(value) {
  return value < 0 ? 0 : value > 255 ? 255 : Math.round(value);
}

function mixRgb(a, b, t) {
  const k = Math.min(1, Math.max(0, t));
  return [
    a[0] + (b[0] - a[0]) * k,
    a[1] + (b[1] - a[1]) * k,
    a[2] + (b[2] - a[2]) * k,
  ];
}

function smoothstep(edge0, edge1, x) {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

class Canvas {
  constructor(width, height) {
    this.width = width;
    this.height = height;
    this.rgb = Buffer.alloc(width * height * 3);
  }

  setPixel(x, y, rgb) {
    const i = (y * this.width + x) * 3;
    this.rgb[i] = clampByte(rgb[0]);
    this.rgb[i + 1] = clampByte(rgb[1]);
    this.rgb[i + 2] = clampByte(rgb[2]);
  }

  getPixel(x, y) {
    const i = (y * this.width + x) * 3;
    return [this.rgb[i], this.rgb[i + 1], this.rgb[i + 2]];
  }

  /** Paints the canvas with a per-pixel `sampler(u, v, x, y) -> [r,g,b]` callback. */
  fill(sampler) {
    const { width, height } = this;
    for (let y = 0; y < height; y += 1) {
      const v = height === 1 ? 0 : y / (height - 1);
      for (let x = 0; x < width; x += 1) {
        const u = width === 1 ? 0 : x / (width - 1);
        this.setPixel(x, y, sampler(u, v, x, y));
      }
    }
  }

  /** Vertical multi-stop gradient. */
  verticalGradient(stops) {
    this.fill((_u, v) => {
      for (let i = 0; i < stops.length - 1; i += 1) {
        const [t0, c0] = stops[i];
        const [t1, c1] = stops[i + 1];
        if (v <= t1 || i === stops.length - 2) {
          const k = t1 === t0 ? 0 : (v - t0) / (t1 - t0);
          return mixRgb(c0, c1, k);
        }
      }
      return stops[stops.length - 1][1];
    });
  }

  /** Alpha-blends a color over an existing pixel. */
  blendPixel(x, y, color, alpha) {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height || alpha <= 0) {
      return;
    }
    const base = this.getPixel(x, y);
    this.setPixel(x, y, mixRgb(base, color, alpha));
  }

  /** Soft radial glow drawn strictly inside its bounding box. */
  radialGlow(cx, cy, radius, color, strength, falloff = 2) {
    const minX = Math.max(0, Math.floor(cx - radius));
    const maxX = Math.min(this.width - 1, Math.ceil(cx + radius));
    const minY = Math.max(0, Math.floor(cy - radius));
    const maxY = Math.min(this.height - 1, Math.ceil(cy + radius));
    for (let y = minY; y <= maxY; y += 1) {
      for (let x = minX; x <= maxX; x += 1) {
        const dist = Math.hypot(x - cx, y - cy) / radius;
        if (dist >= 1) continue;
        const alpha = strength * (1 - dist) ** falloff;
        this.blendPixel(x, y, color, alpha);
      }
    }
  }

  /** Soft filled ellipse (used for petals, stars, particles). */
  softEllipse(cx, cy, rx, ry, angle, color, alpha) {
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const bound = Math.max(rx, ry) + 2;
    const minX = Math.max(0, Math.floor(cx - bound));
    const maxX = Math.min(this.width - 1, Math.ceil(cx + bound));
    const minY = Math.max(0, Math.floor(cy - bound));
    const maxY = Math.min(this.height - 1, Math.ceil(cy + bound));
    for (let y = minY; y <= maxY; y += 1) {
      for (let x = minX; x <= maxX; x += 1) {
        const dx = x - cx;
        const dy = y - cy;
        const px = (dx * cos + dy * sin) / rx;
        const py = (-dx * sin + dy * cos) / ry;
        const d = px * px + py * py;
        if (d >= 1) continue;
        this.blendPixel(x, y, color, alpha * (1 - d * d));
      }
    }
  }

  /** Draws a 1px-ish alpha-blended line for grids and rays. */
  drawLine(x0, y0, x1, y1, color, alpha, thickness = 1) {
    const steps = Math.max(
      1,
      Math.ceil(Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0))),
    );
    for (let i = 0; i <= steps; i += 1) {
      const t = i / steps;
      const x = x0 + (x1 - x0) * t;
      const y = y0 + (y1 - y0) * t;
      const radius = Math.max(0, Math.floor(thickness / 2));
      for (let oy = -radius; oy <= radius; oy += 1) {
        for (let ox = -radius; ox <= radius; ox += 1) {
          this.blendPixel(Math.round(x) + ox, Math.round(y) + oy, color, alpha);
        }
      }
    }
  }

  overlaySwatchBar(swatches) {
    const barHeight = Math.round(this.height * 0.17);
    const startY = this.height - barHeight;
    const colors = swatches.map(hexToRgb);
    for (let y = startY; y < this.height; y += 1) {
      for (let x = 0; x < this.width; x += 1) {
        this.blendPixel(x, y, [10, 10, 12], 0.62);
      }
    }
    const padding = Math.round(this.width * 0.03);
    const gap = Math.round(this.width * 0.012);
    const count = Math.max(1, colors.length);
    const swatchW = Math.floor(
      (this.width - padding * 2 - gap * (count - 1)) / count,
    );
    const swatchH = Math.round(barHeight * 0.56);
    const top = startY + Math.round((barHeight - swatchH) / 2);
    colors.forEach((color, idx) => {
      const left = padding + idx * (swatchW + gap);
      for (let y = top; y < top + swatchH && y < this.height; y += 1) {
        for (let x = left; x < left + swatchW && x < this.width; x += 1) {
          this.setPixel(x, y, color);
        }
      }
    });
  }
}

function hash01(n) {
  let x = Math.imul(n ^ 0x9e3779b9, 0x85ebca6b);
  x ^= x >>> 13;
  x = Math.imul(x, 0xc2b2ae35);
  x ^= x >>> 16;
  return (x >>> 0) / 4294967296;
}

// ---------------------------------------------------------------------------
// Procedural wallpapers (all original, generated deterministically in code)
// ---------------------------------------------------------------------------

function paintMidnightSakura(width, height) {
  const c = new Canvas(width, height);
  c.verticalGradient([
    [0, hexToRgb("#1d1030")],
    [0.55, hexToRgb("#160d24")],
    [1, hexToRgb("#0d0816")],
  ]);
  c.radialGlow(
    width * 0.82,
    height * 0.18,
    height * 0.62,
    hexToRgb("#f472b6"),
    0.42,
    2.2,
  );
  c.radialGlow(
    width * 0.25,
    height * 0.85,
    height * 0.55,
    hexToRgb("#7c3aed"),
    0.3,
    2,
  );
  // Soft moon
  c.softEllipse(
    width * 0.82,
    height * 0.18,
    height * 0.075,
    height * 0.075,
    0,
    hexToRgb("#fbcfe8"),
    0.55,
  );
  // Drifting petals
  for (let i = 0; i < 34; i += 1) {
    const px = width * hash01(i * 7 + 1);
    const py = height * hash01(i * 7 + 2);
    const rx = 3 + hash01(i * 7 + 3) * 9;
    const ry = rx * (0.45 + hash01(i * 7 + 4) * 0.3);
    const angle = hash01(i * 7 + 5) * Math.PI * 2;
    const alpha = 0.18 + hash01(i * 7 + 6) * 0.32;
    const color = hexToRgb(i % 3 === 0 ? "#f9a8d4" : "#fbcfe8");
    c.softEllipse(px, py, rx, ry, angle, color, alpha);
  }
  return c;
}

function paintEvergreenMist(width, height) {
  const c = new Canvas(width, height);
  c.verticalGradient([
    [0, hexToRgb("#0b1c14")],
    [0.52, hexToRgb("#1b3d2b")],
    [1, hexToRgb("#0a1711")],
  ]);
  c.radialGlow(
    width * 0.76,
    height * 0.08,
    height * 0.8,
    hexToRgb("#d1fae5"),
    0.28,
    2.2,
  );
  // Diagonal light shafts
  for (let i = 0; i < 4; i += 1) {
    const center = width * (0.52 + i * 0.11);
    for (let y = 0; y < height; y += 1) {
      const v = y / (height - 1);
      const shaftCenter = center - v * width * 0.24;
      const halfWidth = width * (0.035 + i * 0.008);
      const minX = Math.max(0, Math.floor(shaftCenter - halfWidth));
      const maxX = Math.min(width - 1, Math.ceil(shaftCenter + halfWidth));
      for (let x = minX; x <= maxX; x += 1) {
        const d = Math.abs(x - shaftCenter) / halfWidth;
        if (d >= 1) continue;
        const alpha = (1 - d) * 0.1 * (1 - v * 0.55);
        c.blendPixel(x, y, [190, 245, 214], alpha);
      }
    }
  }
  // Mist bands
  c.fill((u, v, _x, y) => {
    const base = c.getPixel(0, y);
    const mist = Math.max(
      0,
      Math.sin(v * 18 + Math.sin(u * 6.5) * 1.7) * 0.5 + 0.5,
    );
    const strength = mist * 0.11 * smoothstep(0.25, 0.95, v);
    return mixRgb(base, [196, 240, 216], strength);
  });
  // Layered pine silhouettes
  for (let layer = 0; layer < 3; layer += 1) {
    const baseLine = height * (0.7 + layer * 0.09);
    const amplitude = height * (0.07 - layer * 0.015);
    const color = hexToRgb(
      layer === 0 ? "#143324" : layer === 1 ? "#0c2318" : "#07150e",
    );
    for (let x = 0; x < width; x += 1) {
      const u = x / width;
      const ridge =
        Math.sin(u * (7 + layer * 3) + layer * 1.7) * 0.45 +
        Math.sin(u * (17 + layer * 5) + layer) * 0.28 +
        Math.sin(u * (37 + layer * 7)) * 0.12;
      const treeLine = baseLine - amplitude * (0.4 + ridge * 0.6);
      const minY = Math.max(0, Math.floor(treeLine));
      for (let y = minY; y < height; y += 1) {
        const edge = smoothstep(treeLine - 2, treeLine + 4, y);
        c.blendPixel(x, y, color, 0.82 * edge);
      }
    }
  }
  return c;
}

function paintTerracottaDusk(width, height) {
  const c = new Canvas(width, height);
  c.verticalGradient([
    [0, hexToRgb("#24121b")],
    [0.3, hexToRgb("#6d3127")],
    [0.55, hexToRgb("#d97748")],
    [0.68, hexToRgb("#f4bd86")],
    [0.72, hexToRgb("#b8623c")],
    [1, hexToRgb("#3a1c18")],
  ]);
  c.radialGlow(
    width * 0.68,
    height * 0.5,
    height * 0.42,
    hexToRgb("#ffd9a8"),
    0.42,
    2.2,
  );
  c.softEllipse(
    width * 0.68,
    height * 0.5,
    height * 0.115,
    height * 0.115,
    0,
    hexToRgb("#ffe6bd"),
    0.85,
  );
  // Layered dunes with soft crests
  const duneLayers = [
    { base: 0.66, amp: 0.07, freq: 2.4, phase: 0.4, color: "#9a4c30" },
    { base: 0.74, amp: 0.06, freq: 3.1, phase: 2.1, color: "#6f3224" },
    { base: 0.84, amp: 0.055, freq: 2.0, phase: 4.0, color: "#3d1d19" },
  ];
  for (const layer of duneLayers) {
    const color = hexToRgb(layer.color);
    for (let x = 0; x < width; x += 1) {
      const u = x / width;
      const duneY =
        height *
        (layer.base +
          layer.amp * Math.sin(u * Math.PI * layer.freq + layer.phase) +
          layer.amp * 0.35 * Math.sin(u * Math.PI * layer.freq * 2.3 + 1.2));
      const minY = Math.max(0, Math.floor(duneY));
      for (let y = minY; y < height; y += 1) {
        const edge = smoothstep(duneY - 2, duneY + 5, y);
        c.blendPixel(x, y, color, 0.86 * edge);
      }
    }
  }
  // Warm horizon haze
  c.radialGlow(
    width * 0.32,
    height * 0.63,
    height * 0.22,
    hexToRgb("#ffd0a1"),
    0.16,
    2,
  );
  return c;
}

function paintInkWash(width, height) {
  const c = new Canvas(width, height);
  c.verticalGradient([
    [0, hexToRgb("#f3ecdf")],
    [0.6, hexToRgb("#ebe2d2")],
    [1, hexToRgb("#e0d5c1")],
  ]);
  // Pale ink sun / seal wash
  c.radialGlow(
    width * 0.78,
    height * 0.24,
    height * 0.28,
    hexToRgb("#c9b89b"),
    0.24,
    2,
  );
  const mountains = [
    {
      base: 0.58,
      amp: 0.16,
      freq: 1.9,
      phase: 0.6,
      ink: "#6b6257",
      alpha: 0.22,
    },
    {
      base: 0.68,
      amp: 0.19,
      freq: 2.5,
      phase: 2.2,
      ink: "#443d35",
      alpha: 0.34,
    },
    { base: 0.8, amp: 0.15, freq: 3.3, phase: 4.1, ink: "#28231e", alpha: 0.5 },
  ];
  for (const layer of mountains) {
    const ink = hexToRgb(layer.ink);
    for (let x = 0; x < width; x += 1) {
      const u = x / width;
      const ridge =
        Math.sin(u * Math.PI * layer.freq + layer.phase) * 0.55 +
        Math.sin(u * Math.PI * layer.freq * 2.1 + layer.phase * 0.7) * 0.3 +
        Math.sin(u * Math.PI * layer.freq * 4.4 + 1.1) * 0.15;
      const ridgeY = height * (layer.base - layer.amp * ridge);
      const minY = Math.max(0, Math.floor(ridgeY - 6));
      for (let y = minY; y < height; y += 1) {
        const edge = smoothstep(ridgeY - 6, ridgeY + 12, y);
        // Mist dissolves the ink near the base of each layer.
        const baseFade =
          1 -
          0.55 * smoothstep(ridgeY + height * 0.06, ridgeY + height * 0.22, y);
        const alpha = layer.alpha * edge * baseFade;
        c.blendPixel(x, y, ink, alpha);
      }
    }
    // Horizontal mist band between layers
    const mistY = height * (layer.base + 0.03);
    for (
      let y = Math.max(0, Math.floor(mistY - 14));
      y < Math.min(height, Math.ceil(mistY + 20));
      y += 1
    ) {
      const band = 1 - Math.abs(y - mistY) / 20;
      if (band <= 0) continue;
      for (let x = 0; x < width; x += 1) {
        c.blendPixel(x, y, [243, 236, 223], band * 0.16);
      }
    }
  }
  // Subtle xuan-paper fibers
  for (let i = 0; i < 26; i += 1) {
    const y = Math.floor(height * hash01(i * 5 + 11));
    const startX = Math.floor(width * hash01(i * 5 + 12));
    const length = Math.floor(width * (0.06 + hash01(i * 5 + 13) * 0.16));
    for (let x = startX; x < Math.min(width, startX + length); x += 1) {
      c.blendPixel(x, y, [120, 108, 90], 0.05);
    }
  }
  return c;
}

function paintNeonArcade(width, height) {
  const c = new Canvas(width, height);
  const horizon = height * 0.64;
  c.verticalGradient([
    [0, hexToRgb("#070213")],
    [0.45, hexToRgb("#170a35")],
    [0.63, hexToRgb("#2c0f57")],
    [0.64, hexToRgb("#090316")],
    [1, hexToRgb("#07020e")],
  ]);
  // Stars
  for (let i = 0; i < 46; i += 1) {
    const sx = width * hash01(i * 3 + 101);
    const sy = horizon * hash01(i * 3 + 102);
    const size = 1 + hash01(i * 3 + 103) * 1.4;
    const color =
      i % 4 === 0
        ? hexToRgb("#f9a8d4")
        : i % 4 === 1
          ? hexToRgb("#67e8f9")
          : [235, 228, 255];
    c.softEllipse(sx, sy, size, size, 0, color, 0.55);
  }
  // Striped synthwave sun
  const sunX = width * 0.5;
  const sunY = horizon - height * 0.17;
  const sunR = height * 0.17;
  const minX = Math.max(0, Math.floor(sunX - sunR));
  const maxX = Math.min(width - 1, Math.ceil(sunX + sunR));
  const minY = Math.max(0, Math.floor(sunY - sunR));
  const maxY = Math.min(horizon - 1, Math.ceil(sunY + sunR));
  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      const dx = x - sunX;
      const dy = y - sunY;
      const dist = Math.hypot(dx, dy) / sunR;
      if (dist >= 1) continue;
      const rel = (y - (sunY - sunR)) / (sunR * 2);
      if (rel > 0.5 && Math.floor(rel * 14) % 2 === 0) continue;
      const top = hexToRgb("#fde047");
      const bottom = hexToRgb("#f472b6");
      const color = mixRgb(top, bottom, rel);
      c.blendPixel(x, y, color, 0.92 * (1 - dist ** 8));
    }
  }
  // Horizon glow
  for (let y = Math.floor(horizon - 10); y <= Math.ceil(horizon + 10); y += 1) {
    const band = Math.max(0, 1 - Math.abs(y - horizon) / 12);
    for (let x = 0; x < width; x += 1) {
      c.blendPixel(x, y, [34, 211, 238], band * 0.3);
    }
  }
  // Perspective grid
  const vpX = width * 0.5;
  for (let i = -10; i <= 10; i += 1) {
    const bottomX = vpX + i * width * 0.16;
    c.drawLine(vpX, horizon, bottomX, height, [34, 211, 238], 0.26, 1);
  }
  for (let i = 1; i <= 8; i += 1) {
    const t = (i / 8) ** 2.1;
    const y = horizon + (height - horizon) * t;
    for (let x = 0; x < width; x += 1) {
      c.blendPixel(x, Math.round(y), [244, 114, 182], 0.32 * (0.5 + t * 0.5));
      c.blendPixel(x, Math.round(y) + 1, [34, 211, 238], 0.12);
    }
  }
  // Distant ridge silhouette
  for (let x = 0; x < width; x += 1) {
    const u = x / width;
    const ridge =
      horizon -
      height *
        (0.045 +
          0.045 * Math.sin(u * Math.PI * 5 + 0.8) +
          0.025 * Math.sin(u * Math.PI * 13 + 2.4));
    const minY = Math.max(0, Math.floor(ridge));
    for (let y = minY; y < horizon; y += 1) {
      const edge = smoothstep(ridge - 1, ridge + 3, y);
      c.blendPixel(x, y, [16, 7, 38], 0.85 * edge);
    }
  }
  return c;
}

function paintOceanAbyss(width, height) {
  const c = new Canvas(width, height);
  c.verticalGradient([
    [0, hexToRgb("#0a2d42")],
    [0.38, hexToRgb("#0b2538")],
    [0.7, hexToRgb("#061a29")],
    [1, hexToRgb("#030c15")],
  ]);
  // Caustic light rays from the surface
  for (let i = 0; i < 5; i += 1) {
    const topX = width * (0.2 + i * 0.15);
    const bottomX = topX + width * (0.18 + hash01(i + 31) * 0.2);
    const widthTop = width * (0.025 + hash01(i + 41) * 0.02);
    for (let y = 0; y < height; y += 1) {
      const v = y / (height - 1);
      const center = topX + (bottomX - topX) * v;
      const halfWidth = widthTop * (1 + v * 2.2);
      const minX = Math.max(0, Math.floor(center - halfWidth));
      const maxX = Math.min(width - 1, Math.ceil(center + halfWidth));
      for (let x = minX; x <= maxX; x += 1) {
        const d = Math.abs(x - center) / halfWidth;
        if (d >= 1) continue;
        const alpha = (1 - d) ** 1.6 * 0.13 * (1 - v * 0.7);
        c.blendPixel(x, y, [165, 243, 252], alpha);
      }
    }
  }
  // Caustic wave bands
  c.fill((u, v, _x, y) => {
    const base = c.getPixel(0, y);
    const wave =
      Math.sin(v * 26 + Math.sin(u * 7) * 2.2) * 0.5 +
      Math.sin(v * 11 - u * 4.5) * 0.35;
    const alpha = Math.max(0, wave) * 0.07 * (1 - v * 0.4);
    return mixRgb(base, [103, 232, 249], alpha);
  });
  // Plankton particles
  for (let i = 0; i < 40; i += 1) {
    const px = width * hash01(i * 5 + 201);
    const py = height * (0.25 + hash01(i * 5 + 202) * 0.72);
    const r = 1 + hash01(i * 5 + 203) * 1.6;
    const color = i % 3 === 0 ? hexToRgb("#5eead4") : hexToRgb("#7dd3fc");
    c.softEllipse(px, py, r, r, 0, color, 0.4);
  }
  c.radialGlow(
    width * 0.2,
    height * 0.9,
    height * 0.4,
    hexToRgb("#0f766e"),
    0.18,
    2,
  );
  return c;
}

function paintEspressoTile(width, height) {
  const c = new Canvas(width, height);
  const base = hexToRgb("#e7d6bd");
  const dark = hexToRgb("#cdb493");
  const light = hexToRgb("#f5ebdb");
  // Seamless woven linen pattern using periodic modules.
  c.fill((_u, _v, x, y) => {
    const weaveX = Math.sin((x / width) * Math.PI * 2 * 12) * 0.5 + 0.5;
    const weaveY = Math.sin((y / height) * Math.PI * 2 * 12) * 0.5 + 0.5;
    let color = base;
    color = mixRgb(color, dark, (1 - weaveX) * 0.1 + (1 - weaveY) * 0.07);
    color = mixRgb(color, light, weaveX * weaveY * 0.18);
    // Fine cross threads every 8px modulo 64
    if ((x + y) % 8 === 0) color = mixRgb(color, dark, 0.08);
    if ((x - y + 64 * 4) % 11 === 0) color = mixRgb(color, light, 0.07);
    const grain = hash01(x * 131 + y * 977) - 0.5;
    return mixRgb(color, grain > 0 ? light : dark, Math.abs(grain) * 0.08);
  });
  return c;
}

function paintGenericPreview(width, height, swatches) {
  const c = new Canvas(width, height);
  const [bg, panel, text, accent, status] = swatches.map(hexToRgb);
  c.verticalGradient([
    [0, mixRgb(bg, [0, 0, 0], 0.08)],
    [0.6, bg],
    [1, mixRgb(bg, panel, 0.55)],
  ]);
  c.radialGlow(width * 0.75, height * 0.25, height * 0.8, accent, 0.32, 2.2);
  c.radialGlow(width * 0.2, height * 0.8, height * 0.6, status, 0.18, 2);
  // Abstract window panels for a theme-card feel
  const panelX = Math.round(width * 0.16);
  const panelY = Math.round(height * 0.14);
  const panelW = Math.round(width * 0.62);
  const panelH = Math.round(height * 0.5);
  for (let y = panelY; y < panelY + panelH; y += 1) {
    for (let x = panelX; x < panelX + panelW; x += 1) {
      c.blendPixel(x, y, panel, 0.42);
      if (
        y === panelY ||
        y === panelY + panelH - 1 ||
        x === panelX ||
        x === panelX + panelW - 1
      ) {
        c.blendPixel(x, y, text, 0.16);
      }
    }
  }
  // Accent pill and text bars
  const barX = panelX + Math.round(panelW * 0.08);
  const barW = Math.round(panelW * 0.52);
  for (let row = 0; row < 3; row += 1) {
    const rowY = panelY + Math.round(panelH * (0.24 + row * 0.17));
    const rowW = row === 1 ? barW * 0.72 : barW;
    for (let y = rowY; y < rowY + 6; y += 1) {
      for (let x = barX; x < barX + rowW; x += 1) {
        c.blendPixel(x, y, text, row === 0 ? 0.5 : 0.26);
      }
    }
  }
  const pillX = panelX + Math.round(panelW * 0.68);
  const pillY = panelY + Math.round(panelH * 0.24);
  for (let y = pillY; y < pillY + 12; y += 1) {
    for (let x = pillX; x < pillX + 44; x += 1) {
      c.blendPixel(x, y, accent, 0.78);
    }
  }
  return c;
}

const PAINTERS = {
  "midnight-sakura": paintMidnightSakura,
  "evergreen-mist": paintEvergreenMist,
  "terracotta-dusk": paintTerracottaDusk,
  "ink-wash": paintInkWash,
  "neon-arcade": paintNeonArcade,
  "ocean-abyss": paintOceanAbyss,
  "espresso-latte": paintEspressoTile,
};

// ---------------------------------------------------------------------------
// Validation helpers (mirrors client/server constraints)
// ---------------------------------------------------------------------------

function parseTsList(source, constantName) {
  const start = source.indexOf(`export const ${constantName}`);
  if (start < 0) throw new Error(`Cannot find ${constantName} in contrast.ts`);
  const end = source.indexOf("/**", start + 10);
  const block = source.slice(start, end < 0 ? undefined : end);
  return new Set([...block.matchAll(/"([^"]+)"/g)].map((m) => m[1]));
}

const contrastSource = fs.readFileSync(
  path.join(ROOT, "apps/desktop/src/features/skins/contrast.ts"),
  "utf8",
);
const ALLOWED_TOKENS = parseTsList(contrastSource, "ALLOWED_CSS_TOKENS");
const ALLOWED_SHIKI_THEMES = parseTsList(
  contrastSource,
  "ALLOWED_SHIKI_THEMES",
);

const CONTRAST_PAIRS = [
  ["--text-primary", "--bg-app"],
  ["--text-primary", "--bg-panel"],
  ["--text-primary", "--bg-elevated"],
  ["--text-secondary", "--bg-app"],
  ["--text-secondary", "--bg-panel"],
  ["--text-tertiary", "--bg-panel"],
  ["--text-code", "--bg-code"],
  ["--text-on-accent", "--accent"],
  ["--text-on-send", "--bg-send"],
];

function parseHexColor(value) {
  const match = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.exec(
    value.trim(),
  );
  if (!match) return null;
  let hex = match[1];
  if (hex.length === 3) {
    hex = hex
      .split("")
      .map((c) => c + c)
      .join("");
  }
  return [
    Number.parseInt(hex.slice(0, 2), 16),
    Number.parseInt(hex.slice(2, 4), 16),
    Number.parseInt(hex.slice(4, 6), 16),
  ];
}

function luminance(rgb) {
  const lin = (channel) => {
    const c = channel / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
}

function contrastRatio(fg, bg) {
  const l1 = luminance(fg);
  const l2 = luminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function validateManifest(skinId, manifest, sourceDir) {
  const fail = (message) => {
    throw new Error(`[${skinId}] ${message}`);
  };
  if (
    /[^a-z0-9_-]/.test(manifest.id) ||
    !/^[a-z0-9]/.test(manifest.id) ||
    manifest.id.length > 64
  ) {
    fail(`invalid skin id '${manifest.id}'`);
  }
  if (manifest.id !== skinId)
    fail(`manifest id '${manifest.id}' does not match directory '${skinId}'`);
  if (manifest.schemaVersion !== 1) fail("schemaVersion must be 1");
  if (!manifest.name?.trim()) fail("name is required");
  if (!manifest.version?.trim()) fail("version is required");
  if (!manifest.variants?.dark && !manifest.variants?.light)
    fail("at least one variant is required");
  if ((manifest.tags ?? []).length > 12) fail("too many tags");
  if (manifest.codeTheme) {
    for (const [variant, theme] of Object.entries(manifest.codeTheme)) {
      if (theme && !ALLOWED_SHIKI_THEMES.has(theme))
        fail(`unsupported Shiki theme '${theme}' for ${variant}`);
    }
  }
  for (const [variant, tokens] of Object.entries(manifest.variants ?? {})) {
    if (!tokens || typeof tokens !== "object") continue;
    for (const [key, value] of Object.entries(tokens)) {
      if (!ALLOWED_TOKENS.has(key))
        fail(`unknown token '${key}' in ${variant}`);
      if (typeof value !== "string" || !value.trim())
        fail(`empty token '${key}' in ${variant}`);
      const lower = value.toLowerCase();
      if (
        /[;{}<>\\]/.test(value) ||
        lower.includes("url(") ||
        lower.includes("@import")
      ) {
        fail(`unsafe token value for '${key}'`);
      }
    }
    for (const [fgKey, bgKey] of CONTRAST_PAIRS) {
      const fgHex = tokens[fgKey];
      const bgHex = tokens[bgKey];
      if (!fgHex || !bgHex) continue;
      const fg = parseHexColor(fgHex);
      const bg = parseHexColor(bgHex);
      if (!fg || !bg) continue;
      const ratio = contrastRatio(fg, bg);
      if (ratio < 4.5) {
        fail(
          `${variant} ${fgKey} on ${bgKey} contrast ${ratio.toFixed(2)} < 4.5`,
        );
      }
    }
  }
  const referenced = new Set();
  if (manifest.background) {
    for (const layerName of ["app", "sidebar", "conversation"]) {
      const layer = manifest.background[layerName];
      if (!layer) continue;
      if (!/\.(png|jpe?g|webp|avif)$/i.test(layer.asset))
        fail(`background.${layerName} must be raster`);
      if (!layer.asset.startsWith("assets/"))
        fail(`background.${layerName} must be under assets/`);
      referenced.add(layer.asset);
    }
  }
  for (const [slot, iconPath] of Object.entries(manifest.icons ?? {})) {
    if (
      !/\.(svg|png|webp)$/i.test(iconPath) ||
      !iconPath.startsWith("assets/")
    ) {
      fail(`icon slot ${slot} has invalid path '${iconPath}'`);
    }
    referenced.add(iconPath);
  }
  for (const rel of referenced) {
    const filePath = path.join(sourceDir, rel);
    if (!fs.existsSync(filePath)) fail(`missing referenced asset '${rel}'`);
    const stat = fs.statSync(filePath);
    if (stat.size > 8 * 1024 * 1024) fail(`asset '${rel}' is too large`);
  }
  if (manifest.customCssPath) {
    const cssPath = path.join(sourceDir, manifest.customCssPath);
    if (!fs.existsSync(cssPath))
      fail(`missing custom CSS '${manifest.customCssPath}'`);
    const css = fs.readFileSync(cssPath, "utf8");
    if (css.length > 512 * 1024) fail("custom.css exceeds 512 KiB");
    for (const forbidden of [
      "@import",
      "http://",
      "https://",
      "expression(",
      "</style",
    ]) {
      if (css.toLowerCase().includes(forbidden))
        fail(`custom.css contains forbidden '${forbidden}'`);
    }
  }
  // Ensure no unreferenced stray files sneak into the archive.
  const files = listFiles(sourceDir);
  if (files.length > 120) fail("too many files in package");
  return files;
}

function listFiles(dir, base = dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFiles(full, base));
    } else if (entry.isFile()) {
      results.push(path.relative(base, full).split(path.sep).join("/"));
    }
  }
  return results.sort();
}

// ---------------------------------------------------------------------------
// ZIP builder (deflate with deterministic metadata)
// ---------------------------------------------------------------------------

const FIXED_DOS_TIME = 0;
const FIXED_DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;

function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const deflated = zlib.deflateRawSync(data, { level: 9 });
    const useDeflate = deflated.length < data.length;
    const payload = useDeflate ? deflated : data;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(FIXED_DOS_TIME, 10);
    local.writeUInt16LE(FIXED_DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(FIXED_DOS_TIME, 12);
    central.writeUInt16LE(FIXED_DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + payload.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function mimeForPath(relPath) {
  const ext = path.extname(relPath).slice(1).toLowerCase();
  const table = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    webp: "image/webp",
    avif: "image/avif",
    svg: "image/svg+xml",
    woff2: "font/woff2",
    ttf: "font/ttf",
    otf: "font/otf",
    css: "text/css",
    json: "application/json",
  };
  return table[ext] ?? "application/octet-stream";
}

// ---------------------------------------------------------------------------
// Build pipeline
// ---------------------------------------------------------------------------

function ensureGeneratedAssets(skinId, manifest, sourceDir) {
  const painter = PAINTERS[skinId];
  if (manifest.background) {
    for (const layerName of ["app", "sidebar", "conversation"]) {
      const layer = manifest.background[layerName];
      if (!layer) continue;
      if (!painter)
        throw new Error(
          `[${skinId}] no procedural painter for background layer`,
        );
      const outPath = path.join(sourceDir, layer.asset);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      const isTile = layer.fit === "tile";
      const width = isTile ? 192 : 800;
      const height = isTile ? 192 : 500;
      const canvas = painter(width, height);
      fs.writeFileSync(outPath, encodePng(width, height, canvas.rgb));
    }
  }
}

function writePreview(skinId, manifest) {
  const width = 480;
  const height = 300;
  const painter = PAINTERS[skinId];
  const canvas =
    manifest.background && painter
      ? painter(width, height)
      : paintGenericPreview(width, height, manifest.previewSwatches);
  canvas.overlaySwatchBar(manifest.previewSwatches);
  fs.mkdirSync(PREVIEWS_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(PREVIEWS_DIR, `${skinId}.png`),
    encodePng(width, height, canvas.rgb),
  );
}

function main() {
  fs.mkdirSync(PACKAGES_DIR, { recursive: true });
  fs.mkdirSync(PREVIEWS_DIR, { recursive: true });

  const sourceIds = fs
    .readdirSync(SOURCES_DIR)
    .filter((name) => fs.statSync(path.join(SOURCES_DIR, name)).isDirectory());
  const orderedIds = [
    ...SKIN_ORDER.filter((id) => sourceIds.includes(id)),
    ...sourceIds.filter((id) => !SKIN_ORDER.includes(id)).sort(),
  ];

  // Remove stale archives so the marketplace directory stays clean.
  for (const file of fs.readdirSync(PACKAGES_DIR)) {
    if (file.endsWith(".braid-skin")) {
      fs.rmSync(path.join(PACKAGES_DIR, file));
    }
  }

  const registryEntries = [];
  const mockSkins = [];

  for (const skinId of orderedIds) {
    const sourceDir = path.join(SOURCES_DIR, skinId);
    const manifestPath = path.join(sourceDir, "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    ensureGeneratedAssets(skinId, manifest, sourceDir);
    const files = validateManifest(skinId, manifest, sourceDir);

    const entries = files.map((rel) => [
      rel,
      fs.readFileSync(path.join(sourceDir, rel)),
    ]);
    const archive = buildZip(entries);
    const sha256 = createHash("sha256").update(archive).digest("hex");
    const archiveName = `${skinId}-${manifest.version}.braid-skin`;
    fs.writeFileSync(path.join(PACKAGES_DIR, archiveName), archive);

    writePreview(skinId, manifest);

    const entry = {
      id: manifest.id,
      name: manifest.name,
      author: manifest.author ?? null,
      version: manifest.version,
      description: manifest.description ?? null,
      tags: manifest.tags ?? [],
      previewSwatches: manifest.previewSwatches ?? [],
      previewImageUrl: `${BASE_URL}/previews/${skinId}.png`,
      downloadUrl: `${BASE_URL}/packages/${archiveName}`,
      sha256,
      sizeBytes: archive.length,
      minAppVersion: MIN_APP_VERSION,
    };
    registryEntries.push(entry);

    const customCssPath = manifest.customCssPath;
    let customCss = null;
    const assets = [];
    for (const rel of files) {
      if (rel === "manifest.json" || rel === customCssPath) continue;
      const data = fs.readFileSync(path.join(sourceDir, rel));
      assets.push({
        relativePath: rel,
        mimeType: mimeForPath(rel),
        dataBase64: data.toString("base64"),
        size: data.length,
      });
    }
    if (customCssPath) {
      customCss = fs.readFileSync(path.join(sourceDir, customCssPath), "utf8");
    }
    mockSkins.push({
      entry: {
        ...entry,
        // Mock store cards use crisp swatches instead of a remote <img> request.
        previewImageUrl: null,
      },
      manifest,
      customCss,
      assets,
    });
    console.log(
      `built ${skinId.padEnd(18)} v${manifest.version.padEnd(6)} ${(archive.length / 1024).toFixed(1).padStart(7)} KiB  ${sha256.slice(0, 12)}…  (${files.length} files)`,
    );
  }

  const registry = {
    schemaVersion: 1,
    generator: "scripts/build-skin-marketplace.mjs",
    baseUrl: BASE_URL,
    skins: registryEntries,
  };
  fs.writeFileSync(REGISTRY_PATH, `${JSON.stringify(registry, null, 2)}\n`);

  const mockCatalog = {
    schemaVersion: 1,
    skins: mockSkins,
  };
  fs.writeFileSync(MOCK_CATALOG_PATH, `${JSON.stringify(mockCatalog)}\n`);

  const totalBytes = registryEntries.reduce(
    (sum, entry) => sum + (entry.sizeBytes ?? 0),
    0,
  );
  console.log(
    `\nMarketplace ready: ${registryEntries.length} skins, ${(totalBytes / 1024).toFixed(1)} KiB total, registry + mock catalog written.`,
  );
}

main();
