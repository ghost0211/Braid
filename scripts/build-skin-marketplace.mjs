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
import { execFileSync } from "node:child_process";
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
const DECOUPLING_MIN_APP_VERSION = "0.8.8";
const SKIN_MIN_APP_VERSIONS = {
  "winter-snow": "0.7.5",
  "windmill-coast": "0.8.8",
  "coral-aquarium": "0.8.8",
};

function compareSemver(a, b) {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function resolveMinAppVersion(skinId, manifest) {
  let minVer = SKIN_MIN_APP_VERSIONS[skinId] ?? MIN_APP_VERSION;
  const usesDecoupledSkinApi = Boolean(
    manifest.effectsCssPath ||
      (Array.isArray(manifest.background?.sceneLayers) &&
        manifest.background.sceneLayers.length > 0) ||
      manifest.background?.sceneSandbox,
  );
  if (
    usesDecoupledSkinApi &&
    compareSemver(minVer, DECOUPLING_MIN_APP_VERSION) < 0
  ) {
    minVer = DECOUPLING_MIN_APP_VERSION;
  }
  return minVer;
}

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
  "starlight-idol",
  "haru-academy",
  "prism-wish",
  "mecha-hangar",
  "summer-matsuri",
  "manga-panel",
  "alpine-dawn",
  "autumn-woods",
  "lavender-breeze",
  "aurora-tundra",
  "rain-city",
  "old-town-water",
  "parisian-morning",
  "harbor-dusk",
  "bauhaus-grid",
  "art-deco-noir",
  "memphis-pop",
  "dunhuang-mural",
  "blueprint-draft",
  "amber-crt",
  "steampunk-brass",
  "cosmic-nebula",
  "winter-snow",
  "windmill-coast",
  "coral-aquarium",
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

  /** Alpha-blends a filled polygon using an even-odd bounding-box scan. */
  fillPolygon(points, color, alpha) {
    if (points.length < 3) return;
    let minX = this.width - 1;
    let maxX = 0;
    let minY = this.height - 1;
    let maxY = 0;
    for (const [px, py] of points) {
      minX = Math.min(minX, Math.floor(px));
      maxX = Math.max(maxX, Math.ceil(px));
      minY = Math.min(minY, Math.floor(py));
      maxY = Math.max(maxY, Math.ceil(py));
    }
    minX = Math.max(0, minX);
    minY = Math.max(0, minY);
    maxX = Math.min(this.width - 1, maxX);
    maxY = Math.min(this.height - 1, maxY);
    for (let y = minY; y <= maxY; y += 1) {
      for (let x = minX; x <= maxX; x += 1) {
        let inside = false;
        for (
          let i = 0, j = points.length - 1;
          i < points.length;
          j = i, i += 1
        ) {
          const [xi, yi] = points[i];
          const [xj, yj] = points[j];
          const intersects =
            yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi;
          if (intersects) inside = !inside;
        }
        if (inside) this.blendPixel(x, y, color, alpha);
      }
    }
  }

  /** Alpha-blends a thin circular ring (used for magic circles, HUD reticles, bubbles). */
  strokeRing(cx, cy, radius, thickness, color, alpha) {
    const outer = radius + thickness / 2;
    const inner = Math.max(0, radius - thickness / 2);
    const minX = Math.max(0, Math.floor(cx - outer - 1));
    const maxX = Math.min(this.width - 1, Math.ceil(cx + outer + 1));
    const minY = Math.max(0, Math.floor(cy - outer - 1));
    const maxY = Math.min(this.height - 1, Math.ceil(cy + outer + 1));
    for (let y = minY; y <= maxY; y += 1) {
      for (let x = minX; x <= maxX; x += 1) {
        const d = Math.hypot(x - cx, y - cy);
        if (d >= inner && d <= outer) {
          this.blendPixel(x, y, color, alpha);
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

function drawLightBeam(
  canvas,
  width,
  height,
  topXRatio,
  bottomXRatio,
  topHalfRatio,
  bottomHalfRatio,
  color,
  alpha,
) {
  for (let y = 0; y < height; y += 1) {
    const v = height === 1 ? 0 : y / (height - 1);
    const center = (topXRatio + (bottomXRatio - topXRatio) * v) * width;
    const halfWidth =
      (topHalfRatio + (bottomHalfRatio - topHalfRatio) * v) * width;
    const minX = Math.max(0, Math.floor(center - halfWidth));
    const maxX = Math.min(width - 1, Math.ceil(center + halfWidth));
    for (let x = minX; x <= maxX; x += 1) {
      const d = Math.abs(x - center) / halfWidth;
      if (d >= 1) continue;
      canvas.blendPixel(x, y, color, (1 - d) ** 1.5 * alpha * (1 - v * 0.4));
    }
  }
}

function drawSparkle(canvas, cx, cy, size, color, alpha) {
  canvas.radialGlow(cx, cy, size * 1.8, color, alpha * 0.35, 2);
  const inner = size * 0.24;
  canvas.fillPolygon(
    [
      [cx, cy - size],
      [cx + inner, cy - inner],
      [cx + size, cy],
      [cx + inner, cy + inner],
      [cx, cy + size],
      [cx - inner, cy + inner],
      [cx - size, cy],
      [cx - inner, cy - inner],
    ],
    color,
    alpha,
  );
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

function paintStarlightIdol(width, height) {
  const c = new Canvas(width, height);
  c.verticalGradient([
    [0, hexToRgb("#09051d")],
    [0.52, hexToRgb("#180b38")],
    [1, hexToRgb("#2a1050")],
  ]);
  const pink = hexToRgb("#ff8fd0");
  const cyan = hexToRgb("#7dd3fc");
  const gold = hexToRgb("#ffd166");
  // Concert spotlight cones sweeping across the stage.
  drawLightBeam(c, width, height, 0.14, -0.05, 0.03, 0.15, pink, 0.2);
  drawLightBeam(c, width, height, 0.34, 0.12, 0.025, 0.13, cyan, 0.16);
  drawLightBeam(c, width, height, 0.5, 0.52, 0.035, 0.17, gold, 0.14);
  drawLightBeam(c, width, height, 0.68, 0.9, 0.025, 0.14, cyan, 0.16);
  drawLightBeam(c, width, height, 0.86, 1.06, 0.03, 0.16, pink, 0.2);
  // Stage lamp glows.
  c.radialGlow(width * 0.14, height * 0.02, height * 0.55, pink, 0.4, 2.1);
  c.radialGlow(width * 0.5, 0, height * 0.6, cyan, 0.26, 2.2);
  c.radialGlow(width * 0.86, height * 0.02, height * 0.55, gold, 0.36, 2.1);
  c.radialGlow(width * 0.5, height * 0.82, height * 0.5, pink, 0.22, 2);
  // Bokeh orbs.
  for (let i = 0; i < 28; i += 1) {
    const bx = width * hash01(i * 9 + 701);
    const by = height * (0.18 + hash01(i * 9 + 702) * 0.72);
    const r = height * (0.012 + hash01(i * 9 + 703) * 0.03);
    const color = [pink, cyan, gold, [246, 232, 255]][i % 4];
    c.softEllipse(bx, by, r, r, 0, color, 0.1 + hash01(i * 9 + 704) * 0.14);
  }
  // Sparkling stage stars.
  for (let i = 0; i < 50; i += 1) {
    const sx = width * hash01(i * 7 + 711);
    const sy = height * hash01(i * 7 + 712);
    const size = height * (0.008 + hash01(i * 7 + 713) * 0.022);
    const color = [gold, pink, cyan, [255, 248, 255]][i % 4];
    drawSparkle(c, sx, sy, size, color, 0.45 + hash01(i * 7 + 714) * 0.35);
  }
  // Glow-stick penlights along the front row.
  for (let i = 0; i < 22; i += 1) {
    const px = width * (0.04 + hash01(i * 5 + 721) * 0.92);
    const py = height * (0.82 + hash01(i * 5 + 722) * 0.16);
    const len = height * 0.045;
    const tilt = (hash01(i * 5 + 723) - 0.5) * 0.7;
    const color = [pink, cyan, gold][i % 3];
    c.drawLine(px, py, px + tilt * len, py - len, color, 0.55, 2);
    c.softEllipse(px + tilt * len, py - len, 2.5, 2.5, 0, color, 0.6);
  }
  return c;
}

function paintHaruAcademy(width, height) {
  const c = new Canvas(width, height);
  c.verticalGradient([
    [0, hexToRgb("#3f8fe8")],
    [0.4, hexToRgb("#8fc9ff")],
    [0.72, hexToRgb("#ffd3e4")],
    [1, hexToRgb("#ffe6c9")],
  ]);
  c.radialGlow(
    width * 0.82,
    height * 0.14,
    height * 0.5,
    hexToRgb("#fff6d8"),
    0.48,
    2.1,
  );
  const cloud = (cx, cy, scale, alpha) => {
    const white = hexToRgb("#fffdf8");
    c.softEllipse(cx, cy, scale * 1.7, scale * 0.62, 0, white, alpha);
    c.softEllipse(
      cx - scale * 0.8,
      cy + scale * 0.16,
      scale * 0.9,
      scale * 0.5,
      0,
      white,
      alpha * 0.85,
    );
    c.softEllipse(
      cx + scale * 0.85,
      cy + scale * 0.2,
      scale,
      scale * 0.48,
      0,
      white,
      alpha * 0.8,
    );
    c.softEllipse(
      cx,
      cy - scale * 0.25,
      scale * 0.85,
      scale * 0.52,
      0,
      white,
      alpha * 0.8,
    );
  };
  cloud(width * 0.24, height * 0.26, height * 0.075, 0.5);
  cloud(width * 0.58, height * 0.17, height * 0.055, 0.42);
  cloud(width * 0.83, height * 0.34, height * 0.095, 0.46);
  cloud(width * 0.42, height * 0.5, height * 0.06, 0.34);

  // Classroom window frame silhouette.
  const frame = hexToRgb("#27324b");
  const blendRect = (x0, y0, x1, y1, alpha) => {
    for (
      let y = Math.max(0, Math.floor(y0));
      y < Math.min(height, Math.ceil(y1));
      y += 1
    ) {
      for (
        let x = Math.max(0, Math.floor(x0));
        x < Math.min(width, Math.ceil(x1));
        x += 1
      ) {
        c.blendPixel(x, y, frame, alpha);
      }
    }
  };
  blendRect(0, 0, width, height * 0.035, 0.58);
  blendRect(0, height * 0.965, width, height, 0.58);
  blendRect(0, 0, width * 0.042, height, 0.58);
  blendRect(width * 0.958, 0, width, height, 0.58);
  blendRect(width * 0.575, 0, width * 0.592, height, 0.52);
  blendRect(0, height * 0.31, width, height * 0.334, 0.52);
  // Window glass highlights.
  c.drawLine(
    width * 0.042,
    height * 0.08,
    width * 0.16,
    height * 0.08,
    [255, 255, 255],
    0.24,
    2,
  );
  c.drawLine(
    width * 0.6,
    height * 0.4,
    width * 0.75,
    height * 0.36,
    [255, 255, 255],
    0.18,
    2,
  );

  // Cherry branch reaching in from top-left.
  const branch = hexToRgb("#4a2f45");
  const pts = [
    [-0.03, 0.11],
    [0.06, 0.16],
    [0.14, 0.145],
    [0.22, 0.2],
    [0.3, 0.2],
    [0.37, 0.255],
  ].map(([u, v]) => [u * width, v * height]);
  for (let i = 0; i < pts.length - 1; i += 1) {
    c.drawLine(
      pts[i][0],
      pts[i][1],
      pts[i + 1][0],
      pts[i + 1][1],
      branch,
      0.82,
      5 - i * 0.4,
    );
  }
  c.drawLine(pts[1][0], pts[1][1], width * 0.1, height * 0.3, branch, 0.72, 3);
  c.drawLine(pts[3][0], pts[3][1], width * 0.27, height * 0.1, branch, 0.7, 2);
  const blossomCenters = [
    [0.05, 0.15],
    [0.1, 0.18],
    [0.13, 0.13],
    [0.17, 0.21],
    [0.21, 0.18],
    [0.25, 0.23],
    [0.29, 0.19],
    [0.33, 0.25],
    [0.1, 0.29],
    [0.27, 0.1],
    [0.06, 0.24],
    [0.35, 0.21],
  ];
  const petalColors = [
    hexToRgb("#ffd1e6"),
    hexToRgb("#ffb7d5"),
    hexToRgb("#f78fb3"),
    hexToRgb("#fff1f7"),
  ];
  blossomCenters.forEach(([u, v], ci) => {
    const cx = width * u;
    const cy = height * v;
    const scale = height * (0.016 + hash01(ci + 901) * 0.012);
    for (let p = 0; p < 5; p += 1) {
      const angle = (p / 5) * Math.PI * 2 + ci * 0.7;
      c.softEllipse(
        cx + Math.cos(angle) * scale * 1.3,
        cy + Math.sin(angle) * scale * 1.3,
        scale * 1.15,
        scale * 0.8,
        angle,
        petalColors[(ci + p) % petalColors.length],
        0.82,
      );
    }
    c.softEllipse(
      cx,
      cy,
      scale * 0.45,
      scale * 0.45,
      0,
      hexToRgb("#ffe9a8"),
      0.9,
    );
  });
  // Falling petals across the window.
  for (let i = 0; i < 42; i += 1) {
    const px = width * hash01(i * 6 + 911);
    const py = height * hash01(i * 6 + 912);
    const rx = height * (0.006 + hash01(i * 6 + 913) * 0.01);
    const ry = rx * 0.5;
    const angle = hash01(i * 6 + 914) * Math.PI;
    const color = petalColors[i % petalColors.length];
    c.softEllipse(
      px,
      py,
      rx,
      ry,
      angle,
      color,
      0.45 + hash01(i * 6 + 915) * 0.35,
    );
  }
  return c;
}

function paintPrismWish(width, height) {
  const c = new Canvas(width, height);
  c.verticalGradient([
    [0, hexToRgb("#3b1e6e")],
    [0.34, hexToRgb("#8d54d4")],
    [0.66, hexToRgb("#f29bdc")],
    [0.88, hexToRgb("#ffd6e8")],
    [1, hexToRgb("#fff1c7")],
  ]);
  // Pastel rainbow arc rising from the horizon.
  const arcCx = width * 0.5;
  const arcCy = height * 1.16;
  const bandColors = [
    hexToRgb("#ff9ad5"),
    hexToRgb("#ffc49b"),
    hexToRgb("#ffe58f"),
    hexToRgb("#a8f0c6"),
    hexToRgb("#9bd8ff"),
    hexToRgb("#c9b0ff"),
  ];
  const maxRadius = height * 0.98;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const dist = Math.hypot(x - arcCx, y - arcCy);
      const rel = (maxRadius - dist) / (height * 0.34);
      if (rel < 0 || rel >= 1) continue;
      const band = Math.floor(rel * bandColors.length);
      const color = bandColors[Math.min(bandColors.length - 1, band)];
      c.blendPixel(x, y, color, 0.13);
    }
  }
  // Celestial glow behind the crescent moon.
  c.radialGlow(
    width * 0.8,
    height * 0.19,
    height * 0.42,
    hexToRgb("#fff3c4"),
    0.4,
    2.1,
  );
  const moonX = width * 0.8;
  const moonY = height * 0.19;
  const moonR = height * 0.115;
  const cutX = moonX + moonR * 0.42;
  const cutY = moonY - moonR * 0.16;
  const moonColor = hexToRgb("#fff3c4");
  for (
    let y = Math.max(0, Math.floor(moonY - moonR - 2));
    y <= Math.min(height - 1, Math.ceil(moonY + moonR + 2));
    y += 1
  ) {
    for (
      let x = Math.max(0, Math.floor(moonX - moonR - 2));
      x <= Math.min(width - 1, Math.ceil(moonX + moonR + 2));
      x += 1
    ) {
      if (
        Math.hypot(x - moonX, y - moonY) <= moonR &&
        Math.hypot(x - cutX, y - cutY) > moonR * 0.86
      ) {
        c.blendPixel(x, y, moonColor, 0.94);
      }
    }
  }
  // Floating pastel cloud puffs.
  const cloudColors = [
    hexToRgb("#fff2fb"),
    hexToRgb("#ffe1f4"),
    hexToRgb("#f6d9ff"),
  ];
  for (let i = 0; i < 14; i += 1) {
    const cx = width * hash01(i * 5 + 1001);
    const cy = height * (0.12 + hash01(i * 5 + 1002) * 0.7);
    const r = height * (0.045 + hash01(i * 5 + 1003) * 0.045);
    c.softEllipse(
      cx,
      cy,
      r * 2.1,
      r * 0.8,
      0,
      cloudColors[i % cloudColors.length],
      0.22,
    );
  }
  // Magic circle with pentagram.
  const circleX = width * 0.27;
  const circleY = height * 0.63;
  const circleR = height * 0.19;
  const halo = hexToRgb("#fff7ff");
  const gold = hexToRgb("#ffd166");
  c.radialGlow(circleX, circleY, circleR * 1.7, hexToRgb("#ffd9f4"), 0.25, 2);
  c.strokeRing(
    circleX,
    circleY,
    circleR,
    Math.max(1.5, height * 0.005),
    halo,
    0.45,
  );
  c.strokeRing(
    circleX,
    circleY,
    circleR * 0.82,
    Math.max(1.2, height * 0.0035),
    gold,
    0.4,
  );
  c.strokeRing(
    circleX,
    circleY,
    circleR * 0.4,
    Math.max(1.2, height * 0.003),
    halo,
    0.34,
  );
  const starPoints = [];
  for (let i = 0; i < 5; i += 1) {
    const angle = -Math.PI / 2 + (i * Math.PI * 2) / 5;
    starPoints.push([
      circleX + Math.cos(angle) * circleR * 0.76,
      circleY + Math.sin(angle) * circleR * 0.76,
      angle,
    ]);
  }
  for (let i = 0; i < 5; i += 1) {
    const a = starPoints[i];
    const b = starPoints[(i + 2) % 5];
    c.drawLine(a[0], a[1], b[0], b[1], halo, 0.36, 2);
  }
  for (const [sx, sy, angle] of starPoints) {
    drawSparkle(c, sx, sy, height * 0.022, gold, 0.75);
    c.softEllipse(
      circleX + Math.cos(angle) * circleR * 1.08,
      circleY + Math.sin(angle) * circleR * 1.08,
      3.5,
      3.5,
      0,
      hexToRgb("#ff8fd0"),
      0.7,
    );
  }
  // Sparkles and translucent wish bubbles.
  for (let i = 0; i < 58; i += 1) {
    const sx = width * hash01(i * 7 + 1011);
    const sy = height * hash01(i * 7 + 1012);
    const size = height * (0.007 + hash01(i * 7 + 1013) * 0.021);
    const color = [gold, hexToRgb("#ff8fd0"), halo, hexToRgb("#9bf6ff")][i % 4];
    drawSparkle(c, sx, sy, size, color, 0.42 + hash01(i * 7 + 1014) * 0.38);
  }
  for (let i = 0; i < 16; i += 1) {
    const bx = width * hash01(i * 4 + 1021);
    const by = height * hash01(i * 4 + 1022);
    const r = height * (0.012 + hash01(i * 4 + 1023) * 0.025);
    c.strokeRing(bx, by, r, 1.4, halo, 0.16);
  }
  return c;
}

function paintMechaHangar(width, height) {
  const c = new Canvas(width, height);
  c.verticalGradient([
    [0, hexToRgb("#05090e")],
    [0.55, hexToRgb("#0d1722")],
    [1, hexToRgb("#070c12")],
  ]);
  const steel = hexToRgb("#516882");
  const cyan = hexToRgb("#38d6ff");
  const amber = hexToRgb("#ffb020");
  // Hangar wall panel seams and rivets.
  for (let i = 0; i <= 12; i += 1) {
    const x = (i / 12) * width;
    c.drawLine(x, 0, x, height, steel, 0.12, 1);
  }
  for (let i = 0; i <= 7; i += 1) {
    const y = (i / 7) * height;
    c.drawLine(0, y, width, y, steel, 0.1, 1);
  }
  for (let i = 0; i <= 12; i += 2) {
    for (let j = 1; j <= 7; j += 2) {
      c.softEllipse(
        (i / 12) * width + 6,
        (j / 7) * height + 5,
        1.8,
        1.8,
        0,
        [150, 176, 204],
        0.2,
      );
    }
  }
  // Hazard stripes along top and side bay frames.
  const stripeBand = (x0, y0, x1, y1, vertical) => {
    for (
      let y = Math.max(0, Math.floor(y0));
      y < Math.min(height, Math.ceil(y1));
      y += 1
    ) {
      for (
        let x = Math.max(0, Math.floor(x0));
        x < Math.min(width, Math.ceil(x1));
        x += 1
      ) {
        const phase = vertical ? (y + x * 1.7) % 42 : (x + y * 1.7) % 42;
        if (phase < 21) c.blendPixel(x, y, amber, 0.62);
        else c.blendPixel(x, y, [12, 16, 22], 0.62);
      }
    }
  };
  stripeBand(0, 0, width, height * 0.04, false);
  stripeBand(0, 0, width * 0.022, height, true);
  stripeBand(width * 0.978, 0, width, height, true);
  // Perspective hangar floor grid.
  const horizon = height * 0.68;
  const vpX = width * 0.5;
  for (let i = -8; i <= 8; i += 1) {
    c.drawLine(vpX, horizon, vpX + i * width * 0.18, height, cyan, 0.17, 1);
  }
  for (let i = 1; i <= 7; i += 1) {
    const t = (i / 7) ** 1.9;
    const y = horizon + (height - horizon) * t;
    c.drawLine(0, y, width, y, steel, 0.14, 1);
  }
  // Angled structural struts.
  c.drawLine(
    0,
    height * 0.62,
    width * 0.22,
    height * 0.34,
    [22, 33, 47],
    0.85,
    10,
  );
  c.drawLine(
    width,
    height * 0.62,
    width * 0.78,
    height * 0.34,
    [22, 33, 47],
    0.85,
    10,
  );
  c.drawLine(0, height * 0.62, width * 0.22, height * 0.34, steel, 0.22, 2);
  c.drawLine(width, height * 0.62, width * 0.78, height * 0.34, steel, 0.22, 2);
  // Warm hangar warning lights.
  c.radialGlow(width * 0.06, height * 0.12, height * 0.36, amber, 0.35, 2);
  c.radialGlow(width * 0.94, height * 0.12, height * 0.36, amber, 0.35, 2);
  c.radialGlow(width * 0.5, height * 0.02, height * 0.3, cyan, 0.16, 2);
  // HUD reticle overlay.
  const hudX = width * 0.26;
  const hudY = height * 0.34;
  const hudR = height * 0.16;
  c.strokeRing(hudX, hudY, hudR, Math.max(1.4, height * 0.004), cyan, 0.34);
  c.strokeRing(
    hudX,
    hudY,
    hudR * 0.68,
    Math.max(1.2, height * 0.003),
    cyan,
    0.26,
  );
  c.strokeRing(hudX, hudY, hudR * 0.2, 1.5, amber, 0.5);
  c.drawLine(hudX - hudR * 1.25, hudY, hudX + hudR * 1.25, hudY, cyan, 0.22, 1);
  c.drawLine(hudX, hudY - hudR * 1.25, hudX, hudY + hudR * 1.25, cyan, 0.22, 1);
  for (let i = 0; i < 16; i += 1) {
    const angle = (i / 16) * Math.PI * 2;
    const inner = hudR * (i % 4 === 0 ? 0.86 : 0.94);
    const outer = hudR * 1.04;
    c.drawLine(
      hudX + Math.cos(angle) * inner,
      hudY + Math.sin(angle) * inner,
      hudX + Math.cos(angle) * outer,
      hudY + Math.sin(angle) * outer,
      cyan,
      0.34,
      1,
    );
  }
  // Telemetry readout bars on the upper left.
  for (let row = 0; row < 5; row += 1) {
    const barY = height * (0.12 + row * 0.024);
    const barW = width * (0.05 + hash01(row + 1101) * 0.1);
    const color = row % 2 === 0 ? cyan : amber;
    for (let y = Math.floor(barY); y < barY + 5; y += 1) {
      for (
        let x = Math.floor(width * 0.055);
        x < width * 0.055 + barW;
        x += 1
      ) {
        c.blendPixel(x, y, color, 0.32);
      }
    }
  }
  // Stylized mecha head silhouette.
  const cx = width * 0.7;
  const cy = height * 0.45;
  const unit = height * 0.13;
  const toPoly = (coords) =>
    coords.map(([px, py]) => [cx + px * unit, cy + py * unit]);
  const head = toPoly([
    [-1.15, 0.9],
    [-1.5, 0.15],
    [-0.9, -0.95],
    [-0.25, -1.2],
    [0.25, -1.2],
    [0.9, -0.95],
    [1.5, 0.15],
    [1.15, 0.9],
    [0.42, 1.12],
    [-0.42, 1.12],
  ]);
  c.radialGlow(cx, cy - unit * 0.2, unit * 3.4, [54, 110, 150], 0.2, 2);
  c.fillPolygon(head, [9, 15, 23], 0.9);
  for (let i = 0; i < head.length; i += 1) {
    const a = head[i];
    const b = head[(i + 1) % head.length];
    c.drawLine(a[0], a[1], b[0], b[1], cyan, 0.17, 1.5);
  }
  // Shoulder armor plates.
  c.fillPolygon(
    toPoly([
      [-2.9, 1.5],
      [-1.4, 0.7],
      [-1.15, 0.95],
      [-2.2, 1.7],
    ]),
    [12, 20, 30],
    0.86,
  );
  c.fillPolygon(
    toPoly([
      [2.9, 1.5],
      [1.4, 0.7],
      [1.15, 0.95],
      [2.2, 1.7],
    ]),
    [12, 20, 30],
    0.86,
  );
  // Glowing visor slit.
  c.fillPolygon(
    toPoly([
      [-0.78, -0.16],
      [0.78, -0.16],
      [0.54, 0.26],
      [-0.54, 0.26],
    ]),
    cyan,
    0.72,
  );
  c.radialGlow(cx, cy + unit * 0.05, unit * 1.4, cyan, 0.26, 2);
  // Antenna V-fin.
  c.drawLine(
    cx - unit * 0.22,
    cy - unit * 1.05,
    cx - unit * 1.55,
    cy - unit * 2.15,
    amber,
    0.9,
    3,
  );
  c.drawLine(
    cx + unit * 0.22,
    cy - unit * 1.05,
    cx + unit * 1.55,
    cy - unit * 2.15,
    amber,
    0.9,
    3,
  );
  c.fillPolygon(
    toPoly([
      [0, -1.55],
      [0.18, -1.18],
      [0, -0.9],
      [-0.18, -1.18],
    ]),
    amber,
    0.92,
  );
  return c;
}

function paintSummerMatsuri(width, height) {
  const c = new Canvas(width, height);
  c.verticalGradient([
    [0, hexToRgb("#06081a")],
    [0.5, hexToRgb("#101632")],
    [0.78, hexToRgb("#241a42")],
    [1, hexToRgb("#0b0d1f")],
  ]);
  // Stars.
  for (let i = 0; i < 60; i += 1) {
    const sx = width * hash01(i * 5 + 1201);
    const sy = height * hash01(i * 5 + 1202) * 0.68;
    const r = 0.8 + hash01(i * 5 + 1203) * 1.4;
    c.softEllipse(
      sx,
      sy,
      r,
      r,
      0,
      [235, 235, 255],
      0.35 + hash01(i * 5 + 1204) * 0.3,
    );
  }
  // Fireworks bursts.
  const burst = (cx, cy, radius, colorA, colorB, rays, seed) => {
    c.radialGlow(cx, cy, radius * 1.2, colorA, 0.24, 2.2);
    for (let i = 0; i < rays; i += 1) {
      const angle = (i / rays) * Math.PI * 2 + seed * 0.37;
      const inner = radius * (0.16 + hash01(seed * 31 + i) * 0.12);
      const outer = radius * (0.72 + hash01(seed * 47 + i) * 0.28);
      const color = i % 2 === 0 ? colorA : colorB;
      const x0 = cx + Math.cos(angle) * inner;
      const y0 = cy + Math.sin(angle) * inner;
      const x1 = cx + Math.cos(angle) * outer;
      const y1 = cy + Math.sin(angle) * outer;
      c.drawLine(x0, y0, x1, y1, color, 0.55, 2);
      c.softEllipse(x1, y1, 2.6, 2.6, 0, color, 0.65);
      if (i % 3 === 0) {
        const midX = cx + Math.cos(angle) * outer * 0.72;
        const midY = cy + Math.sin(angle) * outer * 0.72;
        c.softEllipse(midX, midY, 1.8, 1.8, 0, [255, 248, 230], 0.55);
      }
    }
    c.softEllipse(
      cx,
      cy,
      radius * 0.06,
      radius * 0.06,
      0,
      [255, 245, 225],
      0.8,
    );
  };
  const gold = hexToRgb("#ffd166");
  const orange = hexToRgb("#ff9f6b");
  const pink = hexToRgb("#ff8fb0");
  const cyan = hexToRgb("#7dd3fc");
  const violet = hexToRgb("#c4a6ff");
  burst(width * 0.24, height * 0.25, height * 0.21, gold, orange, 26, 1);
  burst(width * 0.72, height * 0.22, height * 0.25, pink, cyan, 30, 2);
  burst(width * 0.49, height * 0.38, height * 0.14, violet, gold, 22, 3);
  burst(width * 0.88, height * 0.44, height * 0.13, cyan, gold, 18, 4);
  // Lantern garland across the top.
  const stringColor = hexToRgb("#1b2038");
  const lanternXs = [0.07, 0.19, 0.34, 0.48, 0.63, 0.78, 0.92];
  const lanternPositions = lanternXs.map((u, idx) => {
    const x = width * u;
    const y =
      height * (0.13 + 0.035 * Math.sin(u * Math.PI * 2.2) + (idx % 2) * 0.02);
    return [x, y];
  });
  for (let i = 0; i < lanternPositions.length - 1; i += 1) {
    const [x0, y0] = lanternPositions[i];
    const [x1, y1] = lanternPositions[i + 1];
    const midX = (x0 + x1) / 2;
    const midY = Math.max(y0, y1) + height * 0.02;
    c.drawLine(x0, y0, midX, midY, stringColor, 0.7, 2);
    c.drawLine(midX, midY, x1, y1, stringColor, 0.7, 2);
  }
  lanternPositions.forEach(([lx, ly], idx) => {
    const size = height * (0.032 + (idx % 2) * 0.006);
    c.radialGlow(lx, ly + size, size * 3.4, orange, 0.36, 2.2);
    c.softEllipse(lx, ly + size, size * 0.85, size * 1.15, 0, orange, 0.88);
    c.softEllipse(
      lx - size * 0.25,
      ly + size * 0.8,
      size * 0.3,
      size * 0.65,
      0,
      [255, 214, 150],
      0.5,
    );
    c.drawLine(
      lx - size * 0.5,
      ly + size * 0.2,
      lx + size * 0.5,
      ly + size * 0.2,
      gold,
      0.55,
      1.5,
    );
    c.drawLine(
      lx - size * 0.55,
      ly + size * 1.8,
      lx + size * 0.55,
      ly + size * 1.8,
      gold,
      0.55,
      1.5,
    );
    c.drawLine(lx, ly - size * 0.2, lx, ly + size * 0.1, stringColor, 0.8, 1.5);
  });
  // Festival stall silhouettes with warm windows.
  const silhouette = hexToRgb("#070916");
  const stalls = [
    [0.03, 0.74, 0.2, 0.2],
    [0.26, 0.78, 0.18, 0.16],
    [0.58, 0.76, 0.19, 0.18],
    [0.79, 0.72, 0.19, 0.22],
  ];
  for (const [u, v, sw, sh] of stalls) {
    const x0 = width * u;
    const y0 = height * v;
    const boxW = width * sw;
    const boxH = height * sh;
    c.fillPolygon(
      [
        [x0, y0 + boxH],
        [x0, y0 + boxH * 0.35],
        [x0 + boxW, y0 + boxH * 0.35],
        [x0 + boxW, y0 + boxH],
      ],
      silhouette,
      0.82,
    );
    // Stall roof.
    c.fillPolygon(
      [
        [x0 - boxW * 0.06, y0 + boxH * 0.38],
        [x0 + boxW * 0.14, y0],
        [x0 + boxW * 0.86, y0],
        [x0 + boxW * 1.06, y0 + boxH * 0.38],
      ],
      silhouette,
      0.88,
    );
    // Warm stall light.
    const warmX = x0 + boxW * 0.5;
    const warmY = y0 + boxH * 0.62;
    c.radialGlow(warmX, warmY, boxH * 0.7, orange, 0.22, 2);
    for (let row = 0; row < 2; row += 1) {
      for (let col = 0; col < 3; col += 1) {
        const wx = x0 + boxW * (0.18 + col * 0.24);
        const wy = y0 + boxH * (0.55 + row * 0.18);
        c.softEllipse(
          wx,
          wy,
          boxW * 0.055,
          boxH * 0.045,
          0,
          [255, 190, 118],
          0.65,
        );
      }
    }
  }
  // Shimmering reflections on the river below.
  for (let i = 0; i < 16; i += 1) {
    const rx = width * hash01(i * 4 + 1211);
    const color = [gold, orange, pink, cyan][i % 4];
    const reach = height * (0.1 + hash01(i * 4 + 1212) * 0.14);
    for (
      let y = Math.floor(height * 0.8);
      y < Math.min(height, height * 0.8 + reach);
      y += 1
    ) {
      const flicker = 0.08 + 0.08 * Math.sin(y * 0.35 + i);
      c.blendPixel(
        Math.round(rx + Math.sin(y * 0.12 + i) * 4),
        y,
        color,
        flicker,
      );
    }
  }
  return c;
}

function paintMangaPanel(width, height) {
  const c = new Canvas(width, height);
  c.verticalGradient([
    [0, hexToRgb("#fbf8f0")],
    [1, hexToRgb("#efe9dc")],
  ]);
  const ink = hexToRgb("#17161a");
  const red = hexToRgb("#d62828");
  // Rising-sun red disc motif.
  const sunX = width * 0.78;
  const sunY = height * 0.26;
  const sunR = height * 0.17;
  c.radialGlow(sunX, sunY, sunR * 2.1, red, 0.16, 2);
  c.softEllipse(sunX, sunY, sunR, sunR, 0, red, 0.2);
  c.strokeRing(sunX, sunY, sunR, 2, red, 0.32);
  // Manga speed lines radiating from focal point.
  const focusX = width * 0.82;
  const focusY = height * 0.34;
  const maxReach = Math.hypot(width, height);
  for (let i = 0; i < 64; i += 1) {
    if (i % 3 === 0) continue;
    const angle = (i / 64) * Math.PI * 2 + 0.12;
    const start = height * (0.22 + hash01(i + 1301) * 0.14);
    const reach = maxReach * (0.75 + hash01(i + 1302) * 0.25);
    const alpha = 0.08 + hash01(i + 1303) * 0.1;
    c.drawLine(
      focusX + Math.cos(angle) * start,
      focusY + Math.sin(angle) * start,
      focusX + Math.cos(angle) * reach,
      focusY + Math.sin(angle) * reach,
      ink,
      alpha,
      i % 4 === 0 ? 2 : 1,
    );
  }
  // Diagonal panel gutter borders.
  const gutter = (x0, y0, x1, y1) => {
    c.drawLine(x0, y0, x1, y1, [255, 253, 248], 0.78, 14);
    c.drawLine(x0, y0, x1, y1, ink, 0.42, 3);
  };
  gutter(0, height * 0.74, width * 0.44, height);
  gutter(width * 0.58, 0, width, height * 0.34);
  // Screentone halftone dots growing toward the lower-right corner.
  const spacing = Math.max(11, Math.round(width / 56));
  const radiusMax = spacing * 0.4;
  for (let gy = -spacing; gy < height + spacing; gy += spacing) {
    for (let gx = -spacing; gx < width + spacing; gx += spacing) {
      const u = gx / width;
      const v = gy / height;
      const t = Math.min(1, Math.max(0, u * 0.62 + v * 0.55 - 0.06));
      const dotR = radiusMax * (0.08 + 0.92 * t);
      if (dotR <= 0.4) continue;
      const cx = gx + ((Math.round(gy / spacing) % 2) * spacing) / 2;
      const cy = gy;
      const minX = Math.max(0, Math.floor(cx - dotR - 1));
      const maxX = Math.min(width - 1, Math.ceil(cx + dotR + 1));
      const minY = Math.max(0, Math.floor(cy - dotR - 1));
      const maxY = Math.min(height - 1, Math.ceil(cy + dotR + 1));
      for (let y = minY; y <= maxY; y += 1) {
        for (let x = minX; x <= maxX; x += 1) {
          if (Math.hypot(x - cx, y - cy) <= dotR) {
            c.blendPixel(x, y, ink, 0.2);
          }
        }
      }
    }
  }
  // Subtle paper fibers.
  for (let i = 0; i < 70; i += 1) {
    const px = Math.floor(width * hash01(i * 3 + 1311));
    const py = Math.floor(height * hash01(i * 3 + 1312));
    c.blendPixel(px, py, ink, 0.08);
  }
  return c;
}

function paintAlpineDawn(width, height) {
  const c = new Canvas(width, height);
  c.verticalGradient([
    [0, hexToRgb("#0a1024")],
    [0.34, hexToRgb("#27325f")],
    [0.54, hexToRgb("#7b4f72")],
    [0.66, hexToRgb("#f29b6e")],
    [0.78, hexToRgb("#ffd1a1")],
    [0.79, hexToRgb("#1a2540")],
    [1, hexToRgb("#0b1324")],
  ]);
  for (let i = 0; i < 55; i += 1) {
    const sx = width * hash01(i * 5 + 1401);
    const sy = height * hash01(i * 5 + 1402) * 0.5;
    const r = 0.7 + hash01(i * 5 + 1403) * 1.3;
    c.softEllipse(
      sx,
      sy,
      r,
      r,
      0,
      [236, 242, 255],
      0.3 + hash01(i * 5 + 1404) * 0.35,
    );
  }
  const sunX = width * 0.64;
  const sunY = height * 0.56;
  c.radialGlow(sunX, sunY, height * 0.42, hexToRgb("#ffd9a8"), 0.55, 2.1);
  c.softEllipse(
    sunX,
    sunY,
    height * 0.075,
    height * 0.075,
    0,
    hexToRgb("#fff0cf"),
    0.92,
  );
  const layers = [
    {
      base: 0.55,
      amp: 0.12,
      freq: 2.1,
      phase: 0.4,
      color: "#6f6a96",
      snow: "#dce8ff",
      alpha: 0.82,
      snowH: 0.06,
    },
    {
      base: 0.65,
      amp: 0.15,
      freq: 2.9,
      phase: 2.2,
      color: "#3a416d",
      snow: "#eef5ff",
      alpha: 0.9,
      snowH: 0.075,
    },
    {
      base: 0.78,
      amp: 0.12,
      freq: 3.7,
      phase: 4.4,
      color: "#18203b",
      snow: "#bfd3ee",
      alpha: 0.94,
      snowH: 0.055,
    },
  ];
  const triWave = (value) => (2 / Math.PI) * Math.asin(Math.sin(value));
  for (const layer of layers) {
    const col = hexToRgb(layer.color);
    const snow = hexToRgb(layer.snow);
    for (let x = 0; x < width; x += 1) {
      const u = width === 1 ? 0 : x / (width - 1);
      const ridge =
        height *
        (layer.base -
          layer.amp *
            (0.34 * Math.sin(u * Math.PI * layer.freq + layer.phase) +
              0.16 *
                Math.sin(u * Math.PI * layer.freq * 2.3 + layer.phase * 0.7) +
              0.42 *
                triWave(u * Math.PI * layer.freq * 3.4 + layer.phase * 1.1)));
      const snowDepth =
        height *
        layer.snowH *
        (0.45 + 0.55 * Math.abs(Math.sin(u * Math.PI * 6.5 + layer.phase)));
      for (let y = Math.max(0, Math.floor(ridge - 2)); y < height; y += 1) {
        const edge = smoothstep(ridge - 2, ridge + 3, y);
        c.blendPixel(x, y, col, layer.alpha * edge);
        if (y >= ridge - 2 && y - ridge < snowDepth) {
          const t = Math.max(0, 1 - (y - ridge) / snowDepth);
          c.blendPixel(x, y, snow, Math.min(0.9, t * 0.95) * edge);
        }
      }
    }
  }
  // Frozen mirror lake with a shimmering sunrise path.
  const lakeTop = height * 0.78;
  for (let y = Math.floor(lakeTop); y < height; y += 1) {
    const v = (y - lakeTop) / (height - lakeTop);
    for (let x = 0; x < width; x += 1) {
      c.blendPixel(x, y, [18, 31, 55], 0.42 + v * 0.18);
    }
  }
  const pathHalf = width * 0.07;
  for (let y = Math.floor(lakeTop + 2); y < height - 4; y += 3) {
    const t = (y - lakeTop) / (height - lakeTop);
    const wobble = Math.sin(y * 0.17) * width * 0.012;
    const half = pathHalf * (0.4 + t);
    c.drawLine(
      sunX + wobble - half,
      y,
      sunX + wobble + half,
      y,
      hexToRgb("#ffd9a8"),
      0.42 * (1 - t * 0.55),
      2,
    );
  }
  // Pine silhouettes framing the snowfield.
  const pine = hexToRgb("#091222");
  for (let i = 0; i < 12; i += 1) {
    const leftSide = i % 2 === 0;
    const u = leftSide
      ? hash01(i * 3 + 1411) * 0.24
      : 0.76 + hash01(i * 3 + 1412) * 0.24;
    const cx = width * u;
    const baseY = height * (0.78 + hash01(i * 3 + 1413) * 0.18);
    const size = height * (0.1 + hash01(i * 3 + 1414) * 0.1);
    c.fillPolygon(
      [
        [cx, baseY - size],
        [cx + size * 0.42, baseY - size * 0.45],
        [cx + size * 0.28, baseY - size * 0.45],
        [cx + size * 0.55, baseY],
        [cx - size * 0.55, baseY],
        [cx - size * 0.28, baseY - size * 0.45],
        [cx - size * 0.42, baseY - size * 0.45],
      ],
      pine,
      0.88,
    );
  }
  return c;
}

function paintAutumnWoods(width, height) {
  const c = new Canvas(width, height);
  const horizon = height * 0.46;
  c.verticalGradient([
    [0, hexToRgb("#f7d8aa")],
    [0.24, hexToRgb("#f4aa6f")],
    [0.4, hexToRgb("#e48a59")],
    [0.46, hexToRgb("#b36a4d")],
    [0.47, hexToRgb("#8f4c3a")],
    [0.68, hexToRgb("#6d3a2e")],
    [1, hexToRgb("#3a2420")],
  ]);
  c.radialGlow(
    width * 0.26,
    height * 0.16,
    height * 0.4,
    hexToRgb("#ffe3ad"),
    0.42,
    2.1,
  );
  // Distant ridge.
  const ridgeColor = hexToRgb("#9d5138");
  for (let x = 0; x < width; x += 1) {
    const u = width === 1 ? 0 : x / (width - 1);
    const ridgeY =
      horizon -
      height *
        (0.04 * Math.sin(u * Math.PI * 2.6 + 0.6) +
          0.025 * Math.sin(u * Math.PI * 5.5 + 1.9) +
          0.03);
    for (let y = Math.max(0, Math.floor(ridgeY)); y < horizon; y += 1) {
      const edge = smoothstep(ridgeY - 1, ridgeY + 2, y);
      c.blendPixel(x, y, ridgeColor, 0.65 * edge);
    }
  }
  // Foliage canopy clusters along the top + far bank trees.
  const palette = [
    "#b83a2e",
    "#d95d39",
    "#f08a3c",
    "#f6b042",
    "#e2694a",
    "#8f352c",
    "#f4c25f",
  ];
  const clusters = [];
  for (let i = 0; i < 110; i += 1) {
    const cu = hash01(i * 7 + 1501);
    const cv = (0.42 - hash01(i * 7 + 1502) * 0.38) * height;
    const rx = height * (0.045 + hash01(i * 7 + 1503) * 0.07);
    const ry = rx * (0.65 + hash01(i * 7 + 1504) * 0.25);
    const color = palette[i % palette.length];
    clusters.push({ x: cu * width, y: cv, rx, ry, color });
    c.softEllipse(
      cu * width,
      cv,
      rx,
      ry,
      0,
      hexToRgb(color),
      0.34 + hash01(i * 7 + 1505) * 0.24,
    );
  }
  // Warm rim light through the canopy.
  c.radialGlow(
    width * 0.62,
    height * 0.2,
    height * 0.35,
    hexToRgb("#ffe0a0"),
    0.28,
    2,
  );
  // Trunks and branches.
  const trunk = hexToRgb("#33211c");
  for (const u of [0.06, 0.14, 0.88, 0.95]) {
    c.drawLine(
      width * u,
      height * 0.68,
      width * (u + 0.015),
      height * 0.18,
      trunk,
      0.78,
      6,
    );
    c.drawLine(
      width * (u + 0.01),
      height * 0.34,
      width * (u + 0.09),
      height * 0.24,
      trunk,
      0.6,
      3,
    );
  }
  // Lake reflection of foliage clusters (clipped below horizon).
  for (const cluster of clusters) {
    const cy = horizon + (horizon - cluster.y) * 0.55 + height * 0.1;
    if (cy - cluster.ry > height) continue;
    const color = hexToRgb(cluster.color);
    const minX = Math.max(0, Math.floor(cluster.x - cluster.rx));
    const maxX = Math.min(width - 1, Math.ceil(cluster.x + cluster.rx));
    const minY = Math.max(
      Math.floor(horizon + 2),
      Math.floor(cy - cluster.ry * 0.45),
    );
    const maxY = Math.min(height - 1, Math.ceil(cy + cluster.ry * 0.45));
    for (let y = minY; y <= maxY; y += 1) {
      for (let x = minX; x <= maxX; x += 1) {
        const dx = (x - cluster.x) / cluster.rx;
        const dy = (y - cy) / (cluster.ry * 0.45);
        const d = dx * dx + dy * dy;
        if (d < 1) c.blendPixel(x, y, color, 0.12 * (1 - d));
      }
    }
  }
  // Golden light path on the water.
  for (let y = Math.floor(horizon + 3); y < height - 4; y += 4) {
    const t = (y - horizon) / (height - horizon);
    const half = width * (0.03 + t * 0.09);
    const cx = width * 0.62 + Math.sin(y * 0.13) * width * 0.012;
    c.drawLine(
      cx - half,
      y,
      cx + half,
      y,
      hexToRgb("#ffd79a"),
      0.35 * (1 - t * 0.6),
      2,
    );
  }
  // Water ripples.
  for (let i = 0; i < 22; i += 1) {
    const y = horizon + hash01(i + 1551) * (height - horizon);
    const x0 = width * hash01(i * 3 + 1552) * 0.85;
    const len = width * (0.04 + hash01(i * 3 + 1553) * 0.12);
    c.drawLine(x0, y, x0 + len, y, [255, 224, 188], 0.1, 1);
  }
  // Falling maple leaves.
  for (let i = 0; i < 38; i += 1) {
    const px = width * hash01(i * 6 + 1561);
    const py = height * hash01(i * 6 + 1562);
    const rx = height * (0.007 + hash01(i * 6 + 1563) * 0.012);
    const angle = hash01(i * 6 + 1564) * Math.PI;
    const color = hexToRgb(palette[i % palette.length]);
    c.softEllipse(
      px,
      py,
      rx,
      rx * 0.55,
      angle,
      color,
      0.5 + hash01(i * 6 + 1565) * 0.3,
    );
  }
  return c;
}

function paintLavenderBreeze(width, height) {
  const c = new Canvas(width, height);
  const horizon = height * 0.55;
  c.verticalGradient([
    [0, hexToRgb("#7fb8f6")],
    [0.28, hexToRgb("#b8b9ff")],
    [0.46, hexToRgb("#f2c4f0")],
    [0.55, hexToRgb("#ffe4c9")],
    [0.56, hexToRgb("#8d6fd6")],
    [0.78, hexToRgb("#654ab0")],
    [1, hexToRgb("#3a286f")],
  ]);
  c.radialGlow(
    width * 0.22,
    height * 0.17,
    height * 0.42,
    hexToRgb("#fff2cf"),
    0.5,
    2.1,
  );
  c.softEllipse(
    width * 0.22,
    height * 0.17,
    height * 0.075,
    height * 0.075,
    0,
    hexToRgb("#fff7e0"),
    0.8,
  );
  const cloud = (cx, cy, s, alpha) => {
    const white = hexToRgb("#fff4fb");
    c.softEllipse(cx, cy, s * 1.8, s * 0.62, 0, white, alpha);
    c.softEllipse(
      cx - s * 0.8,
      cy + s * 0.15,
      s * 0.9,
      s * 0.5,
      0,
      white,
      alpha * 0.8,
    );
    c.softEllipse(
      cx + s * 0.85,
      cy + s * 0.18,
      s,
      s * 0.48,
      0,
      white,
      alpha * 0.8,
    );
  };
  cloud(width * 0.72, height * 0.22, height * 0.06, 0.42);
  cloud(width * 0.48, height * 0.3, height * 0.045, 0.32);
  cloud(width * 0.9, height * 0.36, height * 0.05, 0.32);
  // Distant lavender hills.
  const hill = hexToRgb("#7d6bc4");
  for (let x = 0; x < width; x += 1) {
    const u = width === 1 ? 0 : x / (width - 1);
    const yTop =
      horizon -
      height *
        (0.035 +
          0.03 * Math.sin(u * Math.PI * 3.2 + 0.6) +
          0.02 * Math.sin(u * Math.PI * 6.1 + 2.2));
    for (let y = Math.max(0, Math.floor(yTop)); y < horizon + 1; y += 1) {
      c.blendPixel(x, y, hill, 0.72);
    }
  }
  // Perspective lavender rows.
  for (let y = Math.floor(horizon); y < height; y += 1) {
    const v = (y - horizon) / (height - horizon);
    for (let x = 0; x < width; x += 1) {
      const laneScale = 0.18 + v * 2.1;
      const s = Math.sin(((x - width * 0.5) / laneScale) * 0.085 + v * 7.5);
      let color = mixRgb(hexToRgb("#8d6fd6"), hexToRgb("#3f2b7e"), v ** 0.8);
      if (s > 0) color = mixRgb(color, hexToRgb("#c9adff"), s * 0.42);
      else color = mixRgb(color, hexToRgb("#2f2064"), -s * 0.28);
      c.setPixel(x, y, color);
    }
  }
  // Flower spikes and light specks.
  const flowerColors = ["#e6c8ff", "#c59bff", "#f0dcff", "#a77eff", "#ffd6ef"];
  for (let i = 0; i < 260; i += 1) {
    const v = hash01(i * 5 + 1601) ** 0.7;
    const fy = horizon + v * (height - horizon - 4);
    const fx = width * hash01(i * 5 + 1602);
    const size = height * (0.006 + v * 0.016);
    c.softEllipse(
      fx,
      fy,
      size * 1.2,
      size,
      0,
      hexToRgb(flowerColors[i % flowerColors.length]),
      0.55 + v * 0.25,
    );
  }
  for (let i = 0; i < 20; i += 1) {
    const fx = width * hash01(i * 4 + 1651);
    const fy = height * (0.2 + hash01(i * 4 + 1652) * 0.62);
    c.radialGlow(fx, fy, height * 0.028, hexToRgb("#fff2b8"), 0.4, 2);
    c.softEllipse(fx, fy, 2, 2, 0, [255, 250, 220], 0.75);
  }
  // Distant windmill.
  const millX = width * 0.78;
  const millBase = horizon + height * 0.01;
  const millTop = horizon - height * 0.19;
  c.fillPolygon(
    [
      [millX - width * 0.022, millBase],
      [millX - width * 0.012, millTop],
      [millX + width * 0.012, millTop],
      [millX + width * 0.022, millBase],
    ],
    hexToRgb("#f2e7d5"),
    0.9,
  );
  c.fillPolygon(
    [
      [millX - width * 0.016, millTop],
      [millX, millTop - height * 0.035],
      [millX + width * 0.016, millTop],
    ],
    hexToRgb("#5a4a80"),
    0.92,
  );
  const hubY = millTop + height * 0.025;
  for (let i = 0; i < 4; i += 1) {
    const angle = (i / 4) * Math.PI * 2 + 0.35;
    const bladeLen = height * 0.105;
    const tipX = millX + Math.cos(angle) * bladeLen;
    const tipY = hubY + Math.sin(angle) * bladeLen;
    c.drawLine(millX, hubY, tipX, tipY, hexToRgb("#5a4a80"), 0.85, 3);
    const sailX = millX + Math.cos(angle + 0.22) * bladeLen * 0.92;
    const sailY = hubY + Math.sin(angle + 0.22) * bladeLen * 0.92;
    c.drawLine(tipX, tipY, sailX, sailY, hexToRgb("#f2e7d5"), 0.6, 2);
  }
  c.softEllipse(millX, hubY, 3.5, 3.5, 0, hexToRgb("#5a4a80"), 0.9);
  return c;
}

function paintAuroraTundra(width, height) {
  const c = new Canvas(width, height);
  c.verticalGradient([
    [0, hexToRgb("#030916")],
    [0.45, hexToRgb("#07182b")],
    [0.68, hexToRgb("#0b2238")],
    [1, hexToRgb("#06101a")],
  ]);
  for (let i = 0; i < 80; i += 1) {
    const sx = width * hash01(i * 5 + 1701);
    const sy = height * hash01(i * 5 + 1702) * 0.68;
    const r = 0.7 + hash01(i * 5 + 1703) * 1.3;
    c.softEllipse(
      sx,
      sy,
      r,
      r,
      0,
      [235, 244, 255],
      0.3 + hash01(i * 5 + 1704) * 0.4,
    );
  }
  const ribbons = [
    {
      base: 0.11,
      amp: 0.06,
      freq: 3.4,
      phase: 0.2,
      length: 0.34,
      a: "#5ef2c2",
      b: "#38bdf8",
      alpha: 0.42,
    },
    {
      base: 0.19,
      amp: 0.05,
      freq: 5.1,
      phase: 2.4,
      length: 0.27,
      a: "#8b9bff",
      b: "#c084fc",
      alpha: 0.33,
    },
  ];
  for (const ribbon of ribbons) {
    const colorA = hexToRgb(ribbon.a);
    const colorB = hexToRgb(ribbon.b);
    for (let x = 0; x < width; x += 1) {
      const u = width === 1 ? 0 : x / (width - 1);
      const wave =
        height *
        (ribbon.base +
          ribbon.amp * Math.sin(u * Math.PI * ribbon.freq + ribbon.phase) +
          0.025 *
            Math.sin(u * Math.PI * ribbon.freq * 2.7 + ribbon.phase * 1.6));
      const len =
        height *
        ribbon.length *
        (0.72 +
          0.35 * Math.sin(u * Math.PI * ribbon.freq * 1.9 + ribbon.phase));
      const mixT = 0.5 + 0.5 * Math.sin(u * Math.PI * 2.4 + ribbon.phase);
      const color = mixRgb(colorA, colorB, mixT);
      const minY = Math.max(0, Math.floor(wave));
      const maxY = Math.min(height - 1, Math.ceil(wave + len));
      for (let y = minY; y <= maxY; y += 1) {
        const t = Math.min(1, Math.max(0, (y - wave) / len));
        const streak =
          0.65 + 0.35 * Math.sin(x * 0.23 + ribbon.phase * 3 + y * 0.02);
        c.blendPixel(x, y, color, (1 - t) ** 1.7 * ribbon.alpha * streak);
      }
    }
  }
  c.radialGlow(
    width * 0.48,
    height * 0.64,
    width * 0.5,
    hexToRgb("#1e6b6e"),
    0.18,
    2,
  );
  // Snowy hills.
  const hills = [
    {
      base: 0.7,
      amp: 0.05,
      freq: 2.4,
      phase: 0.4,
      color: "#24445c",
      snow: "#9fc4d8",
      alpha: 0.85,
    },
    {
      base: 0.77,
      amp: 0.04,
      freq: 3.6,
      phase: 2.1,
      color: "#173247",
      snow: "#c8e4f2",
      alpha: 0.9,
    },
  ];
  for (const layer of hills) {
    const col = hexToRgb(layer.color);
    const snow = hexToRgb(layer.snow);
    for (let x = 0; x < width; x += 1) {
      const u = width === 1 ? 0 : x / (width - 1);
      const ridgeY =
        height *
        (layer.base -
          layer.amp * Math.sin(u * Math.PI * layer.freq + layer.phase));
      const snowDepth = height * 0.03;
      for (let y = Math.max(0, Math.floor(ridgeY - 1)); y < height; y += 1) {
        const edge = smoothstep(ridgeY - 1, ridgeY + 3, y);
        c.blendPixel(x, y, col, layer.alpha * edge);
        if (y >= ridgeY - 1 && y - ridgeY < snowDepth) {
          const t = Math.max(0, 1 - (y - ridgeY) / snowDepth);
          c.blendPixel(x, y, snow, t * 0.55 * edge);
        }
      }
    }
  }
  // Frozen lake sheen and aurora reflection.
  const lakeTop = height * 0.82;
  for (let y = Math.floor(lakeTop); y < height; y += 1) {
    const v = (y - lakeTop) / (height - lakeTop);
    for (let x = 0; x < width; x += 1) {
      c.blendPixel(x, y, [7, 20, 32], 0.55);
      const shimmer = Math.sin(x * 0.06 + y * 0.13) * 0.5 + 0.5;
      const u = x / width;
      const ribbonT = Math.sin(u * Math.PI * 3.4 + 0.2 + v);
      if (ribbonT > 0.2) {
        c.blendPixel(
          x,
          y,
          [94, 242, 194],
          ribbonT * 0.16 * (1 - v * 0.5) * shimmer,
        );
      }
    }
  }
  // Pine silhouettes.
  const pine = hexToRgb("#020a12");
  for (let i = 0; i < 34; i += 1) {
    const cx = width * (hash01(i * 4 + 1711) * 1.06 - 0.03);
    const baseY = height * (0.8 + hash01(i * 4 + 1712) * 0.16);
    const size = height * (0.07 + hash01(i * 4 + 1713) * 0.1);
    c.fillPolygon(
      [
        [cx, baseY - size],
        [cx + size * 0.4, baseY - size * 0.42],
        [cx + size * 0.27, baseY - size * 0.42],
        [cx + size * 0.5, baseY],
        [cx - size * 0.5, baseY],
        [cx - size * 0.27, baseY - size * 0.42],
        [cx - size * 0.4, baseY - size * 0.42],
      ],
      pine,
      0.9,
    );
  }
  for (let i = 0; i < 38; i += 1) {
    const sx = width * hash01(i * 5 + 1751);
    const sy = height * hash01(i * 5 + 1752);
    c.softEllipse(sx, sy, 1.4, 1.4, 0, [220, 245, 255], 0.45);
  }
  return c;
}

function paintRainCity(width, height) {
  const c = new Canvas(width, height);
  const streetY = height * 0.78;
  c.verticalGradient([
    [0, hexToRgb("#050a13")],
    [0.45, hexToRgb("#0a1423")],
    [0.77, hexToRgb("#101d30")],
    [0.78, hexToRgb("#070d17")],
    [1, hexToRgb("#040910")],
  ]);
  c.radialGlow(
    width * 0.5,
    height * 0.72,
    width * 0.5,
    hexToRgb("#38bdf8"),
    0.12,
    2,
  );
  c.radialGlow(
    width * 0.2,
    height * 0.66,
    height * 0.3,
    hexToRgb("#fcd34d"),
    0.12,
    2,
  );
  const lights = [];
  const windowWarm = hexToRgb("#ffd48a");
  const windowCyan = hexToRgb("#7dd3fc");
  const neonPink = hexToRgb("#ff7ab8");
  const neonAmber = hexToRgb("#fbbf24");
  // Buildings & lit windows.
  let cursor = -width * 0.03;
  let idx = 0;
  while (cursor < width) {
    const bw = width * (0.055 + hash01(idx * 9 + 1801) * 0.055);
    const bh = height * (0.2 + hash01(idx * 9 + 1802) * 0.34);
    const topY = streetY - bh;
    const baseColor = mixRgb(
      hexToRgb("#0b111c"),
      hexToRgb("#101d2d"),
      hash01(idx * 9 + 1803),
    );
    for (
      let y = Math.max(0, Math.floor(topY));
      y < Math.floor(streetY);
      y += 1
    ) {
      for (
        let x = Math.max(0, Math.floor(cursor));
        x < Math.min(width, Math.ceil(cursor + bw));
        x += 1
      ) {
        c.blendPixel(x, y, baseColor, 0.94);
      }
    }
    // Rooftop cap.
    for (let y = Math.floor(topY - 2); y < topY; y += 1) {
      for (
        let x = Math.max(0, Math.floor(cursor));
        x < Math.min(width, Math.ceil(cursor + bw));
        x += 1
      ) {
        c.blendPixel(x, y, [32, 46, 66], 0.8);
      }
    }
    // Windows.
    const cols = Math.max(2, Math.floor(bw / Math.max(9, height * 0.025)));
    const rows = Math.max(2, Math.floor(bh / Math.max(10, height * 0.03)));
    for (let row = 0; row < rows; row += 1) {
      for (let col = 0; col < cols; col += 1) {
        if (hash01(idx * 97 + row * 13 + col * 7 + 1804) < 0.42) continue;
        const wx = cursor + ((col + 0.5) / cols) * bw - 2.5;
        const wy =
          topY + height * 0.025 + ((row + 0.5) / rows) * (bh - height * 0.05);
        const color =
          hash01(idx * 31 + row * 5 + col + 1805) > 0.78
            ? windowCyan
            : windowWarm;
        for (let dy = 0; dy < 4; dy += 1) {
          for (let dx = 0; dx < 4; dx += 1) {
            c.blendPixel(Math.round(wx + dx), Math.round(wy + dy), color, 0.68);
          }
        }
      }
    }
    // Occasional vertical neon sign.
    if (idx % 3 === 1) {
      const signColor = idx % 2 === 0 ? neonPink : neonAmber;
      const sx = cursor + bw * 0.72;
      const sy0 = topY + bh * 0.18;
      const sh = bh * 0.32;
      for (let y = Math.floor(sy0); y < Math.floor(sy0 + sh); y += 1) {
        for (let x = Math.floor(sx); x < Math.floor(sx + 4); x += 1) {
          c.blendPixel(x, y, signColor, 0.85);
        }
      }
      c.radialGlow(sx + 2, sy0 + sh * 0.5, height * 0.09, signColor, 0.32, 2);
      lights.push({ x: sx + 2, color: signColor, strength: 0.24 });
    }
    // Bright shop window at street level.
    if (hash01(idx * 11 + 1806) > 0.35) {
      const shopColor =
        idx % 3 === 0 ? neonPink : idx % 3 === 1 ? windowCyan : neonAmber;
      const sw = bw * (0.35 + hash01(idx * 5 + 1807) * 0.3);
      const sx = cursor + bw * 0.25;
      for (
        let y = Math.floor(streetY - height * 0.055);
        y < Math.floor(streetY - height * 0.015);
        y += 1
      ) {
        for (let x = Math.floor(sx); x < Math.floor(sx + sw); x += 1) {
          c.blendPixel(x, y, shopColor, 0.62);
        }
      }
      const cy = streetY - height * 0.035;
      c.radialGlow(sx + sw * 0.5, cy, height * 0.11, shopColor, 0.26, 2);
      lights.push({ x: sx + sw * 0.5, color: shopColor, strength: 0.28 });
    }
    cursor += bw * 0.86;
    idx += 1;
  }
  // Streetlight glow + reflections.
  for (const u of [0.16, 0.86]) {
    const lampX = width * u;
    const lampY = height * 0.56;
    c.drawLine(lampX, lampY, lampX, streetY, [36, 50, 68], 0.85, 3);
    c.drawLine(
      lampX,
      lampY,
      lampX + width * 0.025,
      lampY - height * 0.02,
      [36, 50, 68],
      0.85,
      2,
    );
    const glowX = lampX + width * 0.025;
    c.radialGlow(
      glowX,
      lampY - height * 0.02,
      height * 0.1,
      neonAmber,
      0.55,
      2.2,
    );
    c.softEllipse(glowX, lampY - height * 0.02, 4, 4, 0, [255, 236, 176], 0.95);
    lights.push({ x: glowX, color: neonAmber, strength: 0.32 });
  }
  // Wet street reflections (vertical wobbling streaks).
  for (const light of lights) {
    const maxLen = (height - streetY) * 0.92;
    for (
      let y = Math.floor(streetY + 2);
      y < Math.floor(streetY + maxLen);
      y += 1
    ) {
      const t = (y - streetY) / maxLen;
      const wobble = Math.sin(y * 0.19 + light.x * 0.05) * 5;
      const alpha = light.strength * (1 - t) ** 1.4;
      for (let off = -2; off <= 2; off += 1) {
        c.blendPixel(
          Math.round(light.x + wobble + off),
          y,
          light.color,
          alpha * (1 - Math.abs(off) / 3),
        );
      }
    }
  }
  // Puddle highlights.
  for (let i = 0; i < 16; i += 1) {
    const y = streetY + hash01(i * 3 + 1851) * (height - streetY);
    const x0 = width * hash01(i * 3 + 1852) * 0.85;
    const len = width * (0.03 + hash01(i * 3 + 1853) * 0.1);
    c.drawLine(x0, y, x0 + len, y, [150, 208, 240], 0.14, 2);
  }
  // Slanted rain streaks.
  for (let i = 0; i < 150; i += 1) {
    const rx = width * (hash01(i * 4 + 1861) * 1.1 - 0.05);
    const ry = height * hash01(i * 4 + 1862) * 0.85;
    const len = height * (0.035 + hash01(i * 4 + 1863) * 0.05);
    const alpha = 0.08 + hash01(i * 4 + 1864) * 0.16;
    c.drawLine(rx, ry, rx - len * 0.28, ry + len, [190, 220, 245], alpha, 1);
  }
  return c;
}

function paintOldTownWater(width, height) {
  const c = new Canvas(width, height);
  const waterLine = height * 0.66;
  c.verticalGradient([
    [0, hexToRgb("#b6d8df")],
    [0.3, hexToRgb("#dcebe5")],
    [0.46, hexToRgb("#f5ebd6")],
    [0.55, hexToRgb("#a7bfb7")],
    [0.66, hexToRgb("#3a6068")],
    [0.82, hexToRgb("#2b4d56")],
    [1, hexToRgb("#1a343d")],
  ]);
  c.radialGlow(
    width * 0.58,
    height * 0.2,
    height * 0.42,
    hexToRgb("#fff4dc"),
    0.42,
    2.1,
  );
  // Distant hills and roofs.
  const distant = hexToRgb("#6f8e92");
  for (let x = 0; x < width; x += 1) {
    const u = width === 1 ? 0 : x / (width - 1);
    const ridgeY =
      height *
      (0.45 -
        0.035 * Math.sin(u * Math.PI * 3.2 + 0.4) -
        0.02 * Math.sin(u * Math.PI * 6.8 + 1.7));
    for (let y = Math.max(0, Math.floor(ridgeY)); y < waterLine; y += 1) {
      c.blendPixel(x, y, distant, 0.55);
    }
  }
  const blendRect = (x0, y0, x1, y1, color, alpha) => {
    for (
      let y = Math.max(0, Math.floor(y0));
      y < Math.min(height, Math.ceil(y1));
      y += 1
    ) {
      for (
        let x = Math.max(0, Math.floor(x0));
        x < Math.min(width, Math.ceil(x1));
        x += 1
      ) {
        c.blendPixel(x, y, color, alpha);
      }
    }
  };
  const drawHouse = (x, y, bw, bh, wall, roof, lit) => {
    blendRect(x, y, x + bw, y + bh, wall, 0.95);
    c.fillPolygon(
      [
        [x - bw * 0.08, y + 2],
        [x + bw * 0.08, y - bh * 0.22],
        [x + bw * 0.92, y - bh * 0.22],
        [x + bw * 1.08, y + 2],
      ],
      roof,
      0.96,
    );
    c.drawLine(
      x + bw * 0.1,
      y + 4,
      x + bw * 0.9,
      y + 4,
      [230, 240, 236],
      0.35,
      1.5,
    );
    // Wooden windows.
    for (let row = 0; row < 2; row += 1) {
      for (let col = 0; col < 2; col += 1) {
        const wx = x + bw * (0.2 + col * 0.42);
        const wy = y + bh * (0.2 + row * 0.34);
        const ww = bw * 0.2;
        const wh = bh * 0.18;
        blendRect(
          wx,
          wy,
          wx + ww,
          wy + wh,
          lit ? hexToRgb("#ffcf8a") : hexToRgb("#5d4a3a"),
          lit ? 0.85 : 0.65,
        );
        c.drawLine(
          wx + ww * 0.5,
          wy,
          wx + ww * 0.5,
          wy + wh,
          [70, 54, 42],
          0.5,
          1,
        );
      }
    }
  };
  const wallLight = hexToRgb("#f4f0e4");
  const wallWarm = hexToRgb("#eae4d4");
  const roofDark = hexToRgb("#2a3339");
  const roofBlue = hexToRgb("#343c44");
  drawHouse(
    width * 0.02,
    height * 0.4,
    width * 0.16,
    height * 0.26,
    wallWarm,
    roofBlue,
    false,
  );
  drawHouse(
    width * 0.17,
    height * 0.35,
    width * 0.16,
    height * 0.31,
    wallLight,
    roofDark,
    true,
  );
  drawHouse(
    width * 0.32,
    height * 0.43,
    width * 0.12,
    height * 0.23,
    wallWarm,
    roofBlue,
    false,
  );
  drawHouse(
    width * 0.67,
    height * 0.39,
    width * 0.13,
    height * 0.27,
    wallLight,
    roofDark,
    true,
  );
  drawHouse(
    width * 0.79,
    height * 0.33,
    width * 0.17,
    height * 0.33,
    wallLight,
    roofBlue,
    false,
  );
  drawHouse(
    width * 0.95,
    height * 0.41,
    width * 0.12,
    height * 0.25,
    wallWarm,
    roofDark,
    true,
  );
  // Stone arched bridge across the canal.
  const bridgeColor = hexToRgb("#98a49f");
  const bridgeShadow = hexToRgb("#6f7c79");
  blendRect(
    width * 0.18,
    height * 0.55,
    width * 0.82,
    height * 0.62,
    bridgeColor,
    0.96,
  );
  blendRect(
    width * 0.18,
    height * 0.62,
    width * 0.82,
    height * 0.65,
    bridgeShadow,
    0.9,
  );
  for (let i = 0; i <= 12; i += 1) {
    const px = width * (0.2 + i * 0.05);
    blendRect(px, height * 0.52, px + 4, height * 0.56, bridgeColor, 0.92);
  }
  const archCx = width * 0.5;
  const archCy = height * 0.64;
  const archRx = width * 0.16;
  const archRy = height * 0.135;
  for (
    let y = Math.floor(archCy);
    y < Math.min(height, Math.ceil(archCy + archRy + 1));
    y += 1
  ) {
    for (
      let x = Math.floor(archCx - archRx);
      x <= Math.ceil(archCx + archRx);
      x += 1
    ) {
      const dx = (x - archCx) / archRx;
      const dy = (y - archCy) / archRy;
      if (dx * dx + dy * dy <= 1) {
        c.blendPixel(x, y, [38, 74, 84], 0.95);
      }
    }
  }
  for (let k = 0; k < 24; k += 1) {
    const a0 = (k / 24) * Math.PI;
    const a1 = ((k + 1) / 24) * Math.PI;
    c.drawLine(
      archCx + Math.cos(a0) * archRx,
      archCy + Math.sin(a0) * archRy,
      archCx + Math.cos(a1) * archRx,
      archCy + Math.sin(a1) * archRy,
      bridgeShadow,
      0.7,
      3,
    );
  }
  // Bridge reflection on canal.
  blendRect(
    width * 0.2,
    height * 0.66,
    width * 0.8,
    height * 0.72,
    [60, 92, 98],
    0.22,
  );
  // Willow branches framing both sides.
  const willow = hexToRgb("#4f7a5e");
  const leaf = hexToRgb("#7fae83");
  for (const side of [0, 1]) {
    const originX = side === 0 ? width * 0.04 : width * 0.96;
    const dir = side === 0 ? 1 : -1;
    for (let b = 0; b < 4; b += 1) {
      const startX = originX + dir * width * (0.02 + b * 0.03);
      const endX = startX + dir * width * (0.12 + b * 0.05);
      const endY = height * (0.26 + b * 0.07);
      c.drawLine(
        startX,
        height * (0.02 + b * 0.015),
        endX,
        endY,
        willow,
        0.78,
        3,
      );
      for (let k = 1; k <= 6; k += 1) {
        const t = k / 6;
        const lx = startX + (endX - startX) * t;
        const ly =
          height * (0.02 + b * 0.015) +
          (endY - height * (0.02 + b * 0.015)) * t;
        c.drawLine(lx, ly, lx + dir * 4, ly + height * 0.07, willow, 0.55, 1.5);
        c.softEllipse(
          lx + dir * 4,
          ly + height * 0.05,
          4,
          6,
          0.3 * dir,
          leaf,
          0.55,
        );
      }
    }
  }
  // Canal ripples & warm lantern reflections.
  for (let i = 0; i < 26; i += 1) {
    const y = waterLine + hash01(i * 3 + 1901) * (height - waterLine - 4);
    const x0 = width * hash01(i * 3 + 1902) * 0.88;
    const len = width * (0.04 + hash01(i * 3 + 1903) * 0.12);
    c.drawLine(
      x0,
      y,
      x0 + len,
      y,
      [200, 232, 226],
      0.1 + hash01(i * 3 + 1904) * 0.08,
      1,
    );
  }
  const lanternPositions = [
    [0.22, 0.48],
    [0.36, 0.52],
    [0.64, 0.47],
    [0.78, 0.5],
    [0.5, 0.56],
  ];
  for (const [u, v] of lanternPositions) {
    const lx = width * u;
    const ly = height * v;
    const color = hexToRgb("#ffb45e");
    c.radialGlow(lx, ly, height * 0.075, color, 0.5, 2.1);
    c.softEllipse(lx, ly, height * 0.012, height * 0.018, 0, color, 0.95);
    for (
      let y = Math.floor(waterLine + 4);
      y < Math.floor(height * 0.92);
      y += 1
    ) {
      const t = (y - waterLine) / (height * 0.26);
      const wobble = Math.sin(y * 0.25 + lx * 0.05) * 3;
      c.blendPixel(Math.round(lx + wobble), y, color, 0.28 * (1 - t));
      c.blendPixel(Math.round(lx + wobble) + 1, y, color, 0.18 * (1 - t));
    }
  }
  // Small wooden boat on the canal.
  const boat = hexToRgb("#23363b");
  c.fillPolygon(
    [
      [width * 0.34, height * 0.84],
      [width * 0.48, height * 0.84],
      [width * 0.45, height * 0.89],
      [width * 0.36, height * 0.89],
    ],
    boat,
    0.9,
  );
  c.fillPolygon(
    [
      [width * 0.36, height * 0.84],
      [width * 0.41, height * 0.78],
      [width * 0.46, height * 0.84],
    ],
    [92, 122, 120],
    0.85,
  );
  c.radialGlow(
    width * 0.43,
    height * 0.82,
    height * 0.04,
    hexToRgb("#ffb45e"),
    0.5,
    2,
  );
  return c;
}

function paintParisianMorning(width, height) {
  const c = new Canvas(width, height);
  const streetY = height * 0.74;
  c.verticalGradient([
    [0, hexToRgb("#a8c9f0")],
    [0.28, hexToRgb("#cfe1f5")],
    [0.48, hexToRgb("#f8e8d8")],
    [0.55, hexToRgb("#e8dcc8")],
    [0.74, hexToRgb("#c9bda9")],
    [1, hexToRgb("#b7aa96")],
  ]);
  c.radialGlow(
    width * 0.8,
    height * 0.13,
    height * 0.46,
    hexToRgb("#fff3d6"),
    0.45,
    2.1,
  );
  const cloud = (cx, cy, s, alpha) => {
    const white = hexToRgb("#fffaf2");
    c.softEllipse(cx, cy, s * 1.8, s * 0.6, 0, white, alpha);
    c.softEllipse(
      cx - s * 0.7,
      cy + s * 0.16,
      s * 0.9,
      s * 0.48,
      0,
      white,
      alpha * 0.8,
    );
    c.softEllipse(
      cx + s * 0.8,
      cy + s * 0.18,
      s,
      s * 0.45,
      0,
      white,
      alpha * 0.8,
    );
  };
  cloud(width * 0.24, height * 0.2, height * 0.06, 0.45);
  cloud(width * 0.56, height * 0.14, height * 0.05, 0.38);
  // Distant Parisian roofline / dome silhouette.
  const far = hexToRgb("#7f92ab");
  for (let x = 0; x < width; x += 1) {
    const u = width === 1 ? 0 : x / (width - 1);
    const ridge =
      height *
      (0.46 -
        0.025 * Math.sin(u * Math.PI * 4.2 + 0.4) -
        0.015 * Math.sin(u * Math.PI * 9 + 1.4));
    for (let y = Math.max(0, Math.floor(ridge)); y < streetY; y += 1) {
      c.blendPixel(x, y, far, 0.55);
    }
  }
  c.softEllipse(
    width * 0.58,
    height * 0.42,
    width * 0.035,
    height * 0.085,
    0,
    far,
    0.7,
  );
  c.drawLine(
    width * 0.58,
    height * 0.36,
    width * 0.58,
    height * 0.31,
    far,
    0.7,
    2,
  );
  // Cream-stone Haussmann facades with mansard roofs.
  const buildings = [
    { x: -0.02, w: 0.27, top: 0.36, wall: "#efe2cd", roof: "#6a7787" },
    { x: 0.25, w: 0.26, top: 0.33, wall: "#e8d8bf", roof: "#73808f" },
    { x: 0.51, w: 0.26, top: 0.38, wall: "#f2e6d3", roof: "#657282" },
    { x: 0.77, w: 0.26, top: 0.35, wall: "#eadbc5", roof: "#6d7a89" },
  ];
  buildings.forEach((b, bi) => {
    const x0 = width * b.x;
    const x1 = width * (b.x + b.w);
    const topY = height * b.top;
    const wall = hexToRgb(b.wall);
    const roof = hexToRgb(b.roof);
    // Facade.
    for (let y = Math.floor(topY); y < Math.floor(streetY); y += 1) {
      for (
        let x = Math.max(0, Math.floor(x0));
        x < Math.min(width, Math.ceil(x1));
        x += 1
      ) {
        c.blendPixel(x, y, wall, 0.97);
      }
    }
    // Mansard roof trapezoid.
    c.fillPolygon(
      [
        [x0 + width * 0.01, topY + 1],
        [x0 + width * 0.035, topY - height * 0.065],
        [x1 - width * 0.035, topY - height * 0.065],
        [x1 - width * 0.01, topY + 1],
      ],
      roof,
      0.95,
    );
    // Chimney pots.
    for (let k = 0; k < 2; k += 1) {
      const cx = x0 + (x1 - x0) * (0.25 + k * 0.4);
      for (
        let y = Math.floor(topY - height * 0.095);
        y < Math.floor(topY - height * 0.06);
        y += 1
      ) {
        for (let x = Math.floor(cx); x < Math.floor(cx + 5); x += 1) {
          c.blendPixel(x, y, [194, 152, 126], 0.85);
        }
      }
    }
    // Windows with shutters / balcony lines.
    const cols = 4;
    const rows = 3;
    for (let row = 0; row < rows; row += 1) {
      const wy = topY + height * (0.065 + row * 0.095);
      const wh = height * 0.06;
      for (let col = 0; col < cols; col += 1) {
        const wx = x0 + (x1 - x0) * (0.12 + col * 0.22);
        const ww = width * 0.018;
        for (let y = Math.floor(wy); y < Math.floor(wy + wh); y += 1) {
          for (let x = Math.floor(wx); x < Math.floor(wx + ww); x += 1) {
            c.blendPixel(x, y, [62, 79, 97], 0.86);
          }
        }
        c.drawLine(wx - 2, wy, wx - 2, wy + wh, [117, 104, 88], 0.55, 1);
        c.drawLine(
          wx + ww + 2,
          wy,
          wx + ww + 2,
          wy + wh,
          [117, 104, 88],
          0.55,
          1,
        );
        if ((bi + row + col) % 5 === 0) {
          c.blendPixel(
            Math.floor(wx + ww * 0.5),
            Math.floor(wy + wh * 0.5),
            [255, 214, 150],
            0.65,
          );
        }
      }
      c.drawLine(
        x0 + width * 0.02,
        wy + wh + 3,
        x1 - width * 0.02,
        wy + wh + 3,
        [74, 74, 82],
        0.55,
        1.5,
      );
      for (let k = 0; k < 12; k += 1) {
        const bx = x0 + width * 0.03 + ((x1 - x0 - width * 0.06) * k) / 11;
        c.drawLine(bx, wy + wh + 3, bx, wy + wh + 8, [74, 74, 82], 0.35, 1);
      }
    }
    // Ground floor storefronts.
    for (
      let y = Math.floor(streetY - height * 0.12);
      y < Math.floor(streetY);
      y += 1
    ) {
      for (
        let x = Math.max(0, Math.floor(x0));
        x < Math.min(width, Math.ceil(x1));
        x += 1
      ) {
        c.blendPixel(x, y, [58, 55, 56], 0.72);
      }
    }
    for (let k = 0; k < 2; k += 1) {
      const sx = x0 + (x1 - x0) * (0.16 + k * 0.42);
      const sw = width * 0.065;
      const sy = streetY - height * 0.11;
      for (
        let y = Math.floor(sy);
        y < Math.floor(streetY - height * 0.025);
        y += 1
      ) {
        for (let x = Math.floor(sx); x < Math.floor(sx + sw); x += 1) {
          c.blendPixel(x, y, [255, 206, 138], 0.5);
        }
      }
      if (bi === 1 && k === 1) {
        // Striped café awning.
        for (
          let y = Math.floor(sy - height * 0.05);
          y < Math.floor(sy);
          y += 1
        ) {
          for (
            let x = Math.floor(sx - width * 0.012);
            x < Math.floor(sx + sw + width * 0.012);
            x += 1
          ) {
            const stripe = Math.floor((x - sx) / 9) % 2 === 0;
            c.blendPixel(x, y, stripe ? [47, 111, 106] : [247, 240, 225], 0.9);
          }
        }
      }
    }
  });
  // Plane trees and boulevard details.
  const trunk = hexToRgb("#5f4b3a");
  const leaves = [
    hexToRgb("#6f9a72"),
    hexToRgb("#8dbb8f"),
    hexToRgb("#5d8863"),
  ];
  for (const [u, scale] of [
    [0.08, 1],
    [0.7, 0.85],
    [0.93, 1.05],
  ]) {
    const tx = width * u;
    const ty = streetY;
    c.drawLine(tx, ty, tx, height * 0.4, trunk, 0.85, 6 * scale);
    for (let i = 0; i < 12; i += 1) {
      const lx = tx + width * (hash01(i * 5 + 2001) - 0.5) * 0.16 * scale;
      const ly = height * (0.34 + hash01(i * 5 + 2002) * 0.2);
      const r = height * (0.035 + hash01(i * 5 + 2003) * 0.03) * scale;
      c.softEllipse(lx, ly, r, r * 0.8, 0, leaves[i % leaves.length], 0.55);
    }
  }
  // Ornate streetlamp.
  const lampX = width * 0.62;
  const lampTop = height * 0.42;
  c.drawLine(lampX, streetY, lampX, lampTop, [47, 51, 56], 0.88, 3);
  c.drawLine(
    lampX,
    lampTop,
    lampX + width * 0.02,
    lampTop,
    [47, 51, 56],
    0.88,
    2,
  );
  c.radialGlow(
    lampX + width * 0.02,
    lampTop + 4,
    height * 0.11,
    hexToRgb("#ffdf9e"),
    0.55,
    2.1,
  );
  c.softEllipse(
    lampX + width * 0.02,
    lampTop + 4,
    4.5,
    6,
    0,
    [255, 242, 200],
    0.95,
  );
  // Boulevard pavement lines and soft shadows.
  for (let i = 0; i < 7; i += 1) {
    const y = streetY + ((height - streetY) * i) / 7;
    c.drawLine(0, y, width, y, [97, 87, 74], 0.12, 1);
  }
  // Drifting petals / leaves.
  for (let i = 0; i < 32; i += 1) {
    const px = width * hash01(i * 4 + 2051);
    const py = height * hash01(i * 4 + 2052);
    const r = height * (0.005 + hash01(i * 4 + 2053) * 0.008);
    const color = i % 3 === 0 ? [255, 226, 234] : [168, 190, 148];
    c.softEllipse(
      px,
      py,
      r * 1.5,
      r * 0.7,
      hash01(i * 4 + 2054) * Math.PI,
      color,
      0.45,
    );
  }
  return c;
}

function paintHarborDusk(width, height) {
  const c = new Canvas(width, height);
  const horizon = height * 0.56;
  c.verticalGradient([
    [0, hexToRgb("#18213f")],
    [0.24, hexToRgb("#443c6d")],
    [0.44, hexToRgb("#b9617a")],
    [0.54, hexToRgb("#f2a26f")],
    [0.59, hexToRgb("#ffce91")],
    [0.6, hexToRgb("#7a5368")],
    [0.7, hexToRgb("#2f506f")],
    [1, hexToRgb("#0b2337")],
  ]);
  const sunX = width * 0.68;
  const sunY = height * 0.53;
  c.radialGlow(sunX, sunY, height * 0.38, hexToRgb("#ffe0a8"), 0.5, 2.1);
  c.softEllipse(
    sunX,
    sunY,
    height * 0.062,
    height * 0.062,
    0,
    hexToRgb("#fff0c8"),
    0.95,
  );
  // Distant headland silhouette.
  const headland = hexToRgb("#3a3358");
  for (let x = 0; x < width; x += 1) {
    const u = width === 1 ? 0 : x / (width - 1);
    const ridge =
      horizon -
      height *
        (0.025 +
          0.04 * Math.max(0, Math.sin(u * Math.PI * 2.2 + 0.4)) +
          0.015 * Math.sin(u * Math.PI * 6 + 1.2));
    for (let y = Math.max(0, Math.floor(ridge)); y < horizon + 2; y += 1) {
      c.blendPixel(x, y, headland, 0.72);
    }
  }
  for (let y = Math.floor(horizon); y < height; y += 1) {
    const v = (y - horizon) / (height - horizon);
    for (let x = 0; x < width; x += 1) {
      const u = x / width;
      const wave = Math.sin(y * 0.24 + u * 14) * 0.5 + 0.5;
      c.blendPixel(x, y, [38, 78, 106], 0.35 + wave * 0.12 + v * 0.2);
    }
  }
  // Sunset shimmer path on the water.
  for (let y = Math.floor(horizon + 2); y < height * 0.92; y += 3) {
    const t = (y - horizon) / (height * 0.36);
    const half = width * (0.025 + t * 0.075);
    const wobble = Math.sin(y * 0.18) * width * 0.014;
    c.drawLine(
      sunX + wobble - half,
      y,
      sunX + wobble + half,
      y,
      hexToRgb("#ffd7a0"),
      0.46 * (1 - t * 0.55),
      2,
    );
  }
  // Hillside pastel houses on the left.
  const houseColors = [
    hexToRgb("#f8e7cf"),
    hexToRgb("#f2c3a4"),
    hexToRgb("#e79b78"),
    hexToRgb("#f4da9b"),
    hexToRgb("#9fd0cd"),
    hexToRgb("#f7eef5"),
  ];
  const roofColor = hexToRgb("#9c4a3c");
  const houses = [
    [0.01, 0.5, 0.08, 0.12],
    [0.09, 0.46, 0.085, 0.15],
    [0.17, 0.49, 0.075, 0.13],
    [0.05, 0.56, 0.07, 0.1],
    [0.24, 0.52, 0.08, 0.11],
    [0.31, 0.55, 0.075, 0.09],
    [0.36, 0.58, 0.065, 0.07],
  ];
  houses.forEach(([u, v, sw, sh], i) => {
    const x = width * u;
    const y = height * v;
    const bw = width * sw;
    const bh = height * sh;
    const col = houseColors[i % houseColors.length];
    for (let py = Math.floor(y); py < Math.floor(y + bh); py += 1) {
      for (let px = Math.floor(x); px < Math.floor(x + bw); px += 1) {
        c.blendPixel(px, py, col, 0.94);
      }
    }
    c.fillPolygon(
      [
        [x - bw * 0.06, y + 1],
        [x + bw * 0.08, y - bh * 0.28],
        [x + bw * 0.92, y - bh * 0.28],
        [x + bw * 1.06, y + 1],
      ],
      roofColor,
      0.95,
    );
    for (let row = 0; row < 2; row += 1) {
      for (let colIdx = 0; colIdx < 2; colIdx += 1) {
        const wx = x + bw * (0.24 + colIdx * 0.38);
        const wy = y + bh * (0.24 + row * 0.38);
        for (
          let py = Math.floor(wy);
          py < Math.floor(wy + bh * 0.18);
          py += 1
        ) {
          for (
            let px = Math.floor(wx);
            px < Math.floor(wx + bw * 0.18);
            px += 1
          ) {
            c.blendPixel(px, py, [255, 216, 148], 0.66);
          }
        }
      }
    }
  });
  // Lighthouse on the right headland.
  const lhX = width * 0.87;
  const lhBase = horizon + height * 0.015;
  const lhTop = height * 0.37;
  c.fillPolygon(
    [
      [lhX - width * 0.016, lhBase],
      [lhX - width * 0.011, lhTop],
      [lhX + width * 0.011, lhTop],
      [lhX + width * 0.016, lhBase],
    ],
    hexToRgb("#f6f1e7"),
    0.95,
  );
  for (let band = 0; band < 2; band += 1) {
    const by = lhTop + (lhBase - lhTop) * (0.25 + band * 0.34);
    for (
      let y = Math.floor(by);
      y < Math.floor(by + (lhBase - lhTop) * 0.12);
      y += 1
    ) {
      const t = (y - lhTop) / (lhBase - lhTop);
      const half = width * (0.011 + t * 0.005);
      for (let x = Math.floor(lhX - half); x < Math.floor(lhX + half); x += 1) {
        c.blendPixel(x, y, [212, 92, 80], 0.85);
      }
    }
  }
  c.fillPolygon(
    [
      [lhX - width * 0.014, lhTop],
      [lhX, lhTop - height * 0.035],
      [lhX + width * 0.014, lhTop],
    ],
    hexToRgb("#3b3b52"),
    0.95,
  );
  c.radialGlow(lhX, lhTop + 2, height * 0.12, hexToRgb("#ffe0a0"), 0.6, 2.1);
  c.softEllipse(lhX, lhTop + 2, 4, 5, 0, [255, 244, 204], 0.95);
  drawLightBeam(
    c,
    width,
    height,
    lhX / width,
    0.2,
    0.004,
    0.04,
    hexToRgb("#ffe6b0"),
    0.12,
  );
  // Sailboats.
  const sailboat = (x, y, scale) => {
    const bw = width * 0.075 * scale;
    const bh = height * 0.035 * scale;
    c.fillPolygon(
      [
        [x - bw * 0.5, y],
        [x + bw * 0.5, y],
        [x + bw * 0.34, y + bh],
        [x - bw * 0.32, y + bh],
      ],
      hexToRgb("#172333"),
      0.92,
    );
    c.drawLine(x, y, x, y - bh * 3.2, [30, 38, 54], 0.9, 2);
    c.fillPolygon(
      [
        [x + 2, y - bh * 3],
        [x + bw * 0.42, y - bh * 0.5],
        [x + 2, y - bh * 0.5],
      ],
      hexToRgb("#ffe4c4"),
      0.82,
    );
    c.fillPolygon(
      [
        [x - 2, y - bh * 2.6],
        [x - bw * 0.3, y - bh * 0.5],
        [x - 2, y - bh * 0.5],
      ],
      hexToRgb("#f2b5a8"),
      0.78,
    );
    for (
      let ry = Math.floor(y + bh + 2);
      ry < Math.floor(y + bh * 4);
      ry += 2
    ) {
      const half = bw * 0.32 * (1 - (ry - y) / (bh * 4.5));
      c.drawLine(x - half, ry, x + half, ry, hexToRgb("#162b40"), 0.28, 1);
    }
  };
  sailboat(width * 0.42, height * 0.71, 1);
  sailboat(width * 0.74, height * 0.82, 0.8);
  // Foreground pier edge.
  c.fillPolygon(
    [
      [0, height],
      [0, height * 0.92],
      [width * 0.25, height * 0.95],
      [width * 0.25, height],
    ],
    hexToRgb("#1a2330"),
    0.88,
  );
  for (const u of [0.05, 0.17]) {
    const px = width * u;
    c.drawLine(px, height * 0.93, px, height * 0.89, [28, 37, 50], 0.9, 3);
    c.radialGlow(
      px,
      height * 0.885,
      height * 0.045,
      hexToRgb("#ffd18a"),
      0.55,
      2,
    );
    c.softEllipse(px, height * 0.885, 2.5, 3, 0, [255, 242, 198], 0.9);
  }
  // Seagulls.
  for (let i = 0; i < 6; i += 1) {
    const bx = width * (0.25 + hash01(i * 3 + 2101) * 0.55);
    const by = height * (0.15 + hash01(i * 3 + 2102) * 0.25);
    const s = height * 0.012;
    c.drawLine(bx - s, by, bx, by - s * 0.45, [30, 32, 54], 0.55, 1.5);
    c.drawLine(bx, by - s * 0.45, bx + s, by, [30, 32, 54], 0.55, 1.5);
  }
  return c;
}

// ---------------------------------------------------------------------------
// WP-134 art-movement & retro-tech painters + shared shape helpers
// ---------------------------------------------------------------------------

/** Alpha-blends an axis-aligned rectangle. */
function fillRectAlpha(canvas, x0, y0, x1, y1, color, alpha) {
  const minX = Math.max(0, Math.floor(Math.min(x0, x1)));
  const maxX = Math.min(canvas.width - 1, Math.ceil(Math.max(x0, x1)) - 1);
  const minY = Math.max(0, Math.floor(Math.min(y0, y1)));
  const maxY = Math.min(canvas.height - 1, Math.ceil(Math.max(y0, y1)) - 1);
  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      canvas.blendPixel(x, y, color, alpha);
    }
  }
}

/**
 * Anti-aliased flat disc, optionally restricted to the angular sector
 * `[startAngle, endAngle]` (radians, screen space with y pointing down).
 */
function fillDisc(
  canvas,
  cx,
  cy,
  radius,
  color,
  alpha,
  startAngle = 0,
  endAngle = Math.PI * 2,
) {
  const tau = Math.PI * 2;
  const span = endAngle - startAngle;
  const fullCircle = span >= tau - 1e-6;
  const minX = Math.max(0, Math.floor(cx - radius - 1));
  const maxX = Math.min(canvas.width - 1, Math.ceil(cx + radius + 1));
  const minY = Math.max(0, Math.floor(cy - radius - 1));
  const maxY = Math.min(canvas.height - 1, Math.ceil(cy + radius + 1));
  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      const dx = x - cx;
      const dy = y - cy;
      const d = Math.hypot(dx, dy);
      if (d > radius + 0.5) continue;
      if (!fullCircle) {
        const angle = (((Math.atan2(dy, dx) - startAngle) % tau) + tau) % tau;
        if (angle > span) continue;
      }
      const edge = Math.min(1, Math.max(0, radius + 0.5 - d));
      canvas.blendPixel(x, y, color, alpha * edge);
    }
  }
}

/** Strokes a polyline through `points` with constant thickness. */
function strokePath(canvas, points, color, alpha, thickness = 1) {
  for (let i = 0; i < points.length - 1; i += 1) {
    const [x0, y0] = points[i];
    const [x1, y1] = points[i + 1];
    canvas.drawLine(x0, y0, x1, y1, color, alpha, thickness);
  }
}

/** Strokes a dashed circle (construction lines, orbits). */
function dashedRing(canvas, cx, cy, radius, dashes, color, alpha, thickness) {
  const steps = Math.max(24, Math.ceil(radius * 2 * Math.PI));
  for (let i = 0; i < steps; i += 1) {
    const t = i / steps;
    if (Math.floor(t * dashes * 2) % 2 === 1) continue;
    const a0 = t * Math.PI * 2;
    const a1 = ((i + 1) / steps) * Math.PI * 2;
    canvas.drawLine(
      cx + Math.cos(a0) * radius,
      cy + Math.sin(a0) * radius,
      cx + Math.cos(a1) * radius,
      cy + Math.sin(a1) * radius,
      color,
      alpha,
      thickness,
    );
  }
}

/** Builds a toothed gear outline polygon. */
function gearPolygon(cx, cy, radius, teeth, toothDepth, rotation = 0) {
  const points = [];
  const step = (Math.PI * 2) / teeth;
  const inner = radius - toothDepth;
  for (let i = 0; i < teeth; i += 1) {
    const a = rotation + i * step;
    const corners = [
      [a, inner],
      [a + step * 0.12, radius],
      [a + step * 0.46, radius],
      [a + step * 0.58, inner],
    ];
    for (const [angle, r] of corners) {
      points.push([cx + Math.cos(angle) * r, cy + Math.sin(angle) * r]);
    }
  }
  return points;
}

/** Deterministic 2D value noise in `[0, 1]` (bilinear, smoothstep-eased). */
function valueNoise2(x, y, seed) {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const xf = x - xi;
  const yf = y - yi;
  const corner = (ix, iy) =>
    hash01(((ix * 73856093) ^ (iy * 19349663) ^ (seed * 83492791)) | 0);
  const sx = xf * xf * (3 - 2 * xf);
  const sy = yf * yf * (3 - 2 * yf);
  const top = corner(xi, yi) + (corner(xi + 1, yi) - corner(xi, yi)) * sx;
  const bottom =
    corner(xi, yi + 1) + (corner(xi + 1, yi + 1) - corner(xi, yi + 1)) * sx;
  return top + (bottom - top) * sy;
}

/** Fractal (fBm) value noise in roughly `[0, 1]`. */
function fbm2(x, y, seed, octaves = 4) {
  let sum = 0;
  let amp = 0.5;
  let freq = 1;
  let norm = 0;
  for (let o = 0; o < octaves; o += 1) {
    sum += amp * valueNoise2(x * freq, y * freq, seed + o * 17);
    norm += amp;
    amp *= 0.5;
    freq *= 2.03;
  }
  return sum / norm;
}

function paintBauhausGrid(width, height) {
  const c = new Canvas(width, height);
  const paperTop = hexToRgb("#efe8da");
  const paperBottom = hexToRgb("#e1d6c1");
  c.fill((u, v) => mixRgb(paperTop, paperBottom, v * 0.75 + u * 0.15));
  const ink = hexToRgb("#161616");
  const red = hexToRgb("#c8301c");
  const yellow = hexToRgb("#f0b923");
  const blue = hexToRgb("#1f4fa8");
  // Modular construction grid.
  const cell = width / 24;
  for (let i = 0; i <= 24; i += 1) {
    const x = Math.round(i * cell);
    c.drawLine(x, 0, x, height, ink, i % 4 === 0 ? 0.1 : 0.045, 1);
  }
  for (let y = 0, i = 0; y <= height; y += cell, i += 1) {
    c.drawLine(
      0,
      Math.round(y),
      width,
      Math.round(y),
      ink,
      i % 4 === 0 ? 0.1 : 0.045,
      1,
    );
  }
  // Poster composition, weighted to the right so the sidebar stays calm.
  fillDisc(c, width, 0, height * 0.24, yellow, 0.92, Math.PI / 2, Math.PI);
  fillDisc(c, width * 0.66, height * 0.43, height * 0.27, red, 0.92);
  fillRectAlpha(
    c,
    width * 0.73,
    height * 0.5,
    width * 0.9,
    height * 0.92,
    blue,
    0.9,
  );
  c.fillPolygon(
    [
      [width * 0.4, height * 0.92],
      [width * 0.52, height * 0.56],
      [width * 0.64, height * 0.92],
    ],
    yellow,
    0.92,
  );
  fillDisc(
    c,
    width * 0.2,
    height,
    height * 0.15,
    blue,
    0.85,
    Math.PI,
    Math.PI * 2,
  );
  // Heavy black construction bars.
  fillRectAlpha(
    c,
    width * 0.48,
    height * 0.16,
    width * 0.96,
    height * 0.16 + Math.max(4, height * 0.018),
    ink,
    0.9,
  );
  fillRectAlpha(
    c,
    width * 0.585,
    height * 0.08,
    width * 0.585 + Math.max(3, width * 0.008),
    height * 0.97,
    ink,
    0.88,
  );
  fillRectAlpha(
    c,
    width * 0.36,
    height * 0.94,
    width * 0.98,
    height * 0.94 + Math.max(2, height * 0.008),
    ink,
    0.75,
  );
  // Outline circle, dots and a red rule as typographic accents.
  c.strokeRing(
    width * 0.87,
    height * 0.31,
    height * 0.055,
    Math.max(2, height * 0.008),
    ink,
    0.85,
  );
  fillDisc(c, width * 0.87, height * 0.31, height * 0.018, red, 0.95);
  for (let i = 0; i < 5; i += 1) {
    fillDisc(
      c,
      width * (0.32 + i * 0.028),
      height * 0.22,
      height * 0.011,
      ink,
      0.82,
    );
  }
  fillRectAlpha(
    c,
    width * 0.3,
    height * 0.3,
    width * 0.44,
    height * 0.3 + Math.max(2, height * 0.007),
    red,
    0.9,
  );
  fillRectAlpha(
    c,
    width * 0.3,
    height * 0.34,
    width * 0.4,
    height * 0.34 + Math.max(2, height * 0.007),
    ink,
    0.7,
  );
  fillRectAlpha(
    c,
    width * 0.07,
    height * 0.06,
    width * 0.07 + Math.max(2, width * 0.004),
    height * 0.6,
    red,
    0.55,
  );
  // Light print wear on top of the inks.
  for (let i = 0; i < 240; i += 1) {
    const px = Math.floor(width * hash01(i * 2 + 4401));
    const py = Math.floor(height * hash01(i * 2 + 4402));
    c.blendPixel(px, py, paperTop, 0.35);
  }
  return c;
}

function paintArtDecoNoir(width, height) {
  const c = new Canvas(width, height);
  c.verticalGradient([
    [0, hexToRgb("#0b0a08")],
    [0.55, hexToRgb("#15120c")],
    [1, hexToRgb("#0a0907")],
  ]);
  const gold = hexToRgb("#d9b25f");
  const paleGold = hexToRgb("#f3dc9a");
  const lacquer = hexToRgb("#17140e");
  const cx = width * 0.6;
  const cy = height * 1.02;
  // Gilded sunburst rays.
  const rays = 30;
  const reach = Math.hypot(width, height) * 1.1;
  for (let i = 0; i < rays; i += 1) {
    const a0 = Math.PI + (i / rays) * Math.PI;
    const a1 = a0 + (Math.PI / rays) * 0.5;
    c.fillPolygon(
      [
        [cx, cy],
        [cx + Math.cos(a0) * reach, cy + Math.sin(a0) * reach],
        [cx + Math.cos(a1) * reach, cy + Math.sin(a1) * reach],
      ],
      gold,
      i % 2 === 0 ? 0.075 : 0.045,
    );
  }
  c.radialGlow(cx, height * 0.62, height * 0.62, gold, 0.2, 2);
  // Stepped concentric arches.
  for (const [k, r] of [0.34, 0.44, 0.56, 0.72, 0.9].entries()) {
    c.strokeRing(cx, cy, height * r, k === 2 ? 3 : 2, gold, 0.38 - k * 0.04);
  }
  // Chrysler-style stepped tower silhouettes.
  const tower = (tx, baseW, topY, alpha) => {
    const w = width * baseW;
    const steps = [
      [w * 0.5, height * 0.62],
      [w * 0.4, topY + height * 0.18],
      [w * 0.3, topY + height * 0.1],
      [w * 0.18, topY + height * 0.04],
    ];
    const pts = [[tx - w * 0.5, height]];
    for (const [hw, y] of steps)
      pts.push([tx - hw, y + height * 0.03], [tx - hw, y]);
    pts.push([tx, topY - height * 0.08]);
    for (const [hw, y] of [...steps].reverse())
      pts.push([tx + hw, y], [tx + hw, y + height * 0.03]);
    pts.push([tx + w * 0.5, height]);
    c.fillPolygon(pts, lacquer, alpha);
    strokePath(c, [...pts.slice(1, -1)], gold, 0.55, 1);
    for (let i = -2; i <= 2; i += 1) {
      const lx = tx + i * w * 0.08;
      c.drawLine(lx, topY + height * 0.22, lx, height, gold, 0.16, 1);
    }
    // Sunburst crown windows.
    for (let i = 0; i < 5; i += 1) {
      const a = Math.PI + ((i + 0.5) / 5) * Math.PI;
      c.drawLine(
        tx,
        topY + height * 0.16,
        tx + Math.cos(a) * w * 0.26,
        topY + height * 0.16 + Math.sin(a) * w * 0.26,
        paleGold,
        0.4,
        1,
      );
    }
  };
  tower(width * 0.47, 0.07, height * 0.34, 0.92);
  tower(width * 0.73, 0.07, height * 0.36, 0.92);
  tower(cx, 0.1, height * 0.2, 0.95);
  // Top chevron frieze.
  const fTop = height * 0.055;
  const fBottom = height * 0.115;
  c.drawLine(0, fTop, width, fTop, gold, 0.55, 2);
  c.drawLine(0, fBottom, width, fBottom, gold, 0.55, 2);
  const pitch = Math.max(18, width / 32);
  for (let x = 0; x < width + pitch; x += pitch) {
    const mid = (fTop + fBottom) / 2;
    strokePath(
      c,
      [
        [x, fBottom - 3],
        [x + pitch / 2, fTop + 3],
        [x + pitch, fBottom - 3],
      ],
      gold,
      0.4,
      1,
    );
    c.fillPolygon(
      [
        [x + pitch / 2, mid - 3],
        [x + pitch / 2 + 3, mid + 1],
        [x + pitch / 2, mid + 5],
        [x + pitch / 2 - 3, mid + 1],
      ],
      paleGold,
      0.5,
    );
  }
  // Corner fans.
  for (const [fx, start, end] of [
    [0, 0, Math.PI / 2],
    [width, Math.PI / 2, Math.PI],
  ]) {
    for (const r of [0.14, 0.22, 0.3])
      c.strokeRing(fx, fBottom, height * r, 1.5, gold, 0.4);
    for (let i = 0; i <= 6; i += 1) {
      const a = start + ((end - start) * i) / 6;
      c.drawLine(
        fx,
        fBottom,
        fx + Math.cos(a) * height * 0.3,
        fBottom + Math.sin(a) * height * 0.3,
        gold,
        0.28,
        1,
      );
    }
  }
  // Vertical pilaster rules.
  for (const px of [width * 0.035, width * 0.045, width * 0.965]) {
    c.drawLine(px, fBottom, px, height, gold, 0.18, 1);
  }
  // Floating gold dust.
  for (let i = 0; i < 70; i += 1) {
    const px = width * hash01(i * 3 + 5101);
    const py = height * (0.12 + hash01(i * 3 + 5102) * 0.85);
    const s = 0.6 + hash01(i * 3 + 5103) * 1.6;
    c.softEllipse(px, py, s, s, 0, paleGold, 0.5);
  }
  for (let i = 0; i < 5; i += 1) {
    drawSparkle(
      c,
      width * (0.2 + hash01(i + 5201) * 0.75),
      height * (0.18 + hash01(i + 5202) * 0.4),
      height * 0.018,
      paleGold,
      0.7,
    );
  }
  return c;
}

function paintMemphisPop(width, height) {
  const c = new Canvas(width, height);
  const cream = hexToRgb("#fdf3e6");
  const creamDeep = hexToRgb("#f9e9d8");
  c.fill((_u, v) => mixRgb(cream, creamDeep, v * 0.6));
  const ink = hexToRgb("#1b1530");
  const pink = hexToRgb("#ff8fab");
  const hot = hexToRgb("#e8418c");
  const teal = hexToRgb("#2ec4b6");
  const yellow = hexToRgb("#ffd23f");
  const lilac = hexToRgb("#b8a1ff");
  const s = height / 500;
  // Flat candy shapes.
  fillDisc(c, width * 0.82, height * 0.24, height * 0.17, pink, 0.9);
  fillDisc(c, width * 0.05, height * 0.12, height * 0.12, yellow, 0.85);
  fillDisc(
    c,
    width * 0.6,
    height,
    height * 0.2,
    teal,
    0.82,
    Math.PI,
    Math.PI * 2,
  );
  c.fillPolygon(
    [
      [width * 0.62, height * 0.12],
      [width * 0.74, height * 0.08],
      [width * 0.71, height * 0.32],
      [width * 0.6, height * 0.34],
    ],
    lilac,
    0.85,
  );
  c.fillPolygon(
    [
      [width * 0.9, height * 0.95],
      [width * 0.97, height * 0.62],
      [width * 1.04, height * 0.95],
    ],
    yellow,
    0.9,
  );
  // Striped disc.
  {
    const dx = width * 0.36;
    const dy = height * 0.3;
    const r = height * 0.1;
    c.strokeRing(dx, dy, r, 3 * s + 1, ink, 0.9);
    for (let y = Math.floor(dy - r); y <= dy + r; y += 1) {
      for (let x = Math.floor(dx - r); x <= dx + r; x += 1) {
        if (
          Math.hypot(x - dx, y - dy) < r &&
          (x + y) % Math.max(6, Math.round(10 * s)) < 2
        ) {
          c.blendPixel(x, y, ink, 0.85);
        }
      }
    }
  }
  // Dot grid patches.
  const dotGap = Math.max(10, Math.round(14 * s));
  for (let gy = height * 0.6; gy < height * 0.9; gy += dotGap) {
    for (let gx = width * 0.1; gx < width * 0.28; gx += dotGap) {
      fillDisc(c, gx, gy, 1.6 * s + 0.6, ink, 0.85);
    }
  }
  for (let gy = height * 0.08; gy < height * 0.22; gy += dotGap) {
    for (let gx = width * 0.86; gx < width * 0.98; gx += dotGap) {
      fillDisc(c, gx, gy, 1.4 * s + 0.6, ink, 0.6);
    }
  }
  // Black squiggles.
  const squiggle = (x0, y0, len, amp, waves, angle, color, thick) => {
    const pts = [];
    for (let i = 0; i <= 80; i += 1) {
      const t = i / 80;
      const lx = t * len;
      const ly = Math.sin(t * waves * Math.PI * 2) * amp;
      pts.push([
        x0 + lx * Math.cos(angle) - ly * Math.sin(angle),
        y0 + lx * Math.sin(angle) + ly * Math.cos(angle),
      ]);
    }
    strokePath(c, pts, color, 0.95, thick);
  };
  squiggle(
    width * 0.42,
    height * 0.52,
    width * 0.18,
    height * 0.03,
    3,
    -0.2,
    ink,
    Math.round(4 * s) + 1,
  );
  squiggle(
    width * 0.72,
    height * 0.48,
    width * 0.14,
    height * 0.025,
    2.5,
    0.5,
    hot,
    Math.round(4 * s) + 1,
  );
  squiggle(
    width * 0.08,
    height * 0.4,
    width * 0.12,
    height * 0.02,
    2,
    0.1,
    teal,
    Math.round(4 * s) + 1,
  );
  // Zig-zag bolt.
  {
    const pts = [];
    for (let i = 0; i <= 8; i += 1) {
      pts.push([
        width * (0.44 + i * 0.022),
        height * (0.8 + (i % 2 === 0 ? 0 : -0.05)),
      ]);
    }
    strokePath(c, pts, ink, 0.92, Math.round(4 * s) + 1);
  }
  // Outlined triangle and plus signs.
  strokePath(
    c,
    [
      [width * 0.86, height * 0.42],
      [width * 0.95, height * 0.58],
      [width * 0.8, height * 0.6],
      [width * 0.86, height * 0.42],
    ],
    ink,
    0.9,
    Math.round(3 * s) + 1,
  );
  for (const [px, py, col] of [
    [0.3, 0.12, hot],
    [0.55, 0.65, ink],
    [0.94, 0.78, teal],
    [0.2, 0.5, lilac],
  ]) {
    const L = height * 0.025;
    c.drawLine(
      width * px - L,
      height * py,
      width * px + L,
      height * py,
      col,
      0.95,
      Math.round(4 * s) + 1,
    );
    c.drawLine(
      width * px,
      height * py - L,
      width * px,
      height * py + L,
      col,
      0.95,
      Math.round(4 * s) + 1,
    );
  }
  // Confetti sticks.
  const confetti = [ink, hot, teal, yellow, lilac];
  for (let i = 0; i < 46; i += 1) {
    const px = width * hash01(i * 4 + 6101);
    const py = height * hash01(i * 4 + 6102);
    const a = hash01(i * 4 + 6103) * Math.PI;
    const L = height * (0.012 + hash01(i * 4 + 6104) * 0.014);
    c.drawLine(
      px - Math.cos(a) * L,
      py - Math.sin(a) * L,
      px + Math.cos(a) * L,
      py + Math.sin(a) * L,
      confetti[i % confetti.length],
      0.9,
      Math.round(3 * s) + 1,
    );
  }
  return c;
}

function paintDunhuangMural(width, height) {
  const c = new Canvas(width, height);
  const ochreLight = hexToRgb("#c79a64");
  const ochreDeep = hexToRgb("#8f5f35");
  const plaster = hexToRgb("#e6d0a6");
  c.fill((u, v) => {
    const n = fbm2(u * 6, v * 4, 31);
    const base = mixRgb(ochreLight, ochreDeep, v * 0.55 + (n - 0.5) * 0.7);
    const flake = fbm2(u * 22, v * 14, 47);
    return flake > 0.68 ? mixRgb(base, plaster, (flake - 0.68) * 1.8) : base;
  });
  const malachite = hexToRgb("#3f9a85");
  const lapis = hexToRgb("#24548c");
  const cinnabar = hexToRgb("#b0402c");
  const cream = hexToRgb("#f3e3c2");
  const gold = hexToRgb("#e2b65c");
  const umber = hexToRgb("#4a2c18");
  // Decorative top/bottom borders with lozenge (diamond) repeats.
  const band = (y0, y1) => {
    fillRectAlpha(c, 0, y0, width, y1, lapis, 0.55);
    c.drawLine(0, y0, width, y0, cream, 0.6, 2);
    c.drawLine(0, y1, width, y1, cream, 0.6, 2);
    const mid = (y0 + y1) / 2;
    const half = (y1 - y0) * 0.36;
    for (let x = 0, i = 0; x < width + half * 2; x += half * 2.6, i += 1) {
      c.fillPolygon(
        [
          [x, mid - half],
          [x + half, mid],
          [x, mid + half],
          [x - half, mid],
        ],
        i % 2 ? malachite : cinnabar,
        0.85,
      );
      fillDisc(c, x, mid, half * 0.28, cream, 0.9);
    }
  };
  band(0, height * 0.06);
  band(height * 0.94, height);
  // Lotus caisson (zaojing) roundel.
  const zx = width * 0.73;
  const zy = height * 0.43;
  const R = height * 0.3;
  c.fillPolygon(
    [
      [zx - R, zy - R],
      [zx + R, zy - R],
      [zx + R, zy + R],
      [zx - R, zy + R],
    ],
    lapis,
    0.88,
  );
  c.fillPolygon(
    [
      [zx, zy - R],
      [zx + R, zy],
      [zx, zy + R],
      [zx - R, zy],
    ],
    malachite,
    0.9,
  );
  strokePath(
    c,
    [
      [zx - R, zy - R],
      [zx + R, zy - R],
      [zx + R, zy + R],
      [zx - R, zy + R],
      [zx - R, zy - R],
    ],
    cream,
    0.7,
    2,
  );
  strokePath(
    c,
    [
      [zx, zy - R],
      [zx + R, zy],
      [zx, zy + R],
      [zx - R, zy],
      [zx, zy - R],
    ],
    cream,
    0.6,
    2,
  );
  fillDisc(c, zx, zy, R * 0.66, umber, 0.55);
  c.strokeRing(zx, zy, R * 0.66, 2, gold, 0.85);
  // Pearl roundel string.
  for (let i = 0; i < 28; i += 1) {
    const a = (i / 28) * Math.PI * 2;
    fillDisc(
      c,
      zx + Math.cos(a) * R * 0.6,
      zy + Math.sin(a) * R * 0.6,
      R * 0.03,
      cream,
      0.92,
    );
  }
  // Two rings of lotus petals.
  for (let i = 0; i < 12; i += 1) {
    const a = (i / 12) * Math.PI * 2;
    c.softEllipse(
      zx + Math.cos(a) * R * 0.38,
      zy + Math.sin(a) * R * 0.38,
      R * 0.15,
      R * 0.07,
      a,
      cream,
      0.92,
    );
  }
  for (let i = 0; i < 8; i += 1) {
    const a = (i / 8) * Math.PI * 2 + Math.PI / 8;
    c.softEllipse(
      zx + Math.cos(a) * R * 0.22,
      zy + Math.sin(a) * R * 0.22,
      R * 0.11,
      R * 0.055,
      a,
      cinnabar,
      0.95,
    );
  }
  fillDisc(c, zx, zy, R * 0.1, gold, 0.95);
  fillDisc(c, zx, zy, R * 0.045, cinnabar, 0.95);
  // Auspicious cloud clusters.
  const cloud = (cx, cy, size, tint) => {
    const puffs = [
      [0, 0, 1],
      [-1.1, 0.25, 0.7],
      [1.05, 0.2, 0.75],
      [0.3, -0.55, 0.6],
    ];
    for (const [ox, oy, k] of puffs)
      fillDisc(c, cx + ox * size, cy + oy * size, size * k, tint, 0.75);
    for (const [ox, oy, k] of puffs)
      c.strokeRing(
        cx + ox * size,
        cy + oy * size,
        size * k * 0.55,
        1.5,
        lapis,
        0.65,
      );
    c.drawLine(
      cx - size * 1.8,
      cy + size * 0.85,
      cx + size * 1.9,
      cy + size * 0.85,
      lapis,
      0.5,
      2,
    );
  };
  cloud(width * 0.34, height * 0.19, height * 0.055, cream);
  cloud(width * 0.13, height * 0.72, height * 0.05, malachite);
  cloud(width * 0.48, height * 0.8, height * 0.042, cream);
  cloud(width * 0.92, height * 0.86, height * 0.036, cream);
  // Flowing apsara ribbons.
  const ribbon = (y0, amp, phase, color, thick, x0, x1) => {
    for (let k = 0; k < thick; k += 1) {
      const pts = [];
      for (let i = 0; i <= 120; i += 1) {
        const t = i / 120;
        const x = width * (x0 + (x1 - x0) * t);
        const taper = Math.sin(Math.PI * t);
        const y =
          height * y0 +
          Math.sin(t * Math.PI * 2.4 + phase) * height * amp +
          (k - thick / 2) * taper * 0.9;
        pts.push([x, y]);
      }
      strokePath(c, pts, color, 0.75, 1);
    }
  };
  ribbon(
    0.45,
    0.07,
    0.2,
    cinnabar,
    Math.max(4, Math.round(height / 60)),
    0.0,
    0.55,
  );
  ribbon(
    0.52,
    0.06,
    1.4,
    malachite,
    Math.max(3, Math.round(height / 80)),
    0.04,
    0.5,
  );
  ribbon(
    0.36,
    0.05,
    2.6,
    cream,
    Math.max(2, Math.round(height / 120)),
    0.1,
    0.48,
  );
  // Halo of a (suggested) flying apsara.
  c.strokeRing(width * 0.27, height * 0.44, height * 0.055, 2, gold, 0.75);
  fillDisc(c, width * 0.27, height * 0.44, height * 0.05, malachite, 0.35);
  // Hairline cracks.
  for (let k = 0; k < 7; k += 1) {
    let x = width * hash01(k + 7101);
    let y = height * hash01(k + 7102);
    let a = hash01(k + 7103) * Math.PI * 2;
    for (let i = 0; i < 60; i += 1) {
      a += (hash01(k * 100 + i + 7200) - 0.5) * 0.9;
      const nx = x + Math.cos(a) * 3;
      const ny = y + Math.sin(a) * 3;
      c.drawLine(x, y, nx, ny, umber, 0.28, 1);
      x = nx;
      y = ny;
    }
  }
  return c;
}

function paintBlueprintDraft(width, height) {
  const c = new Canvas(width, height);
  const deep = hexToRgb("#0b2a52");
  const bright = hexToRgb("#13457f");
  c.fill((u, v) => {
    const d = Math.hypot(u - 0.62, v - 0.45);
    const base = mixRgb(bright, deep, Math.min(1, d * 1.3));
    const mottle = (fbm2(u * 8, v * 5, 91) - 0.5) * 14;
    return [base[0] + mottle * 0.4, base[1] + mottle * 0.6, base[2] + mottle];
  });
  const white = hexToRgb("#eef5ff");
  const yellow = hexToRgb("#ffd25a");
  const minor = Math.max(8, Math.round(height / 50));
  for (let x = 0, i = 0; x < width; x += minor, i += 1) {
    c.drawLine(x, 0, x, height, white, i % 5 === 0 ? 0.12 : 0.05, 1);
  }
  for (let y = 0, i = 0; y < height; y += minor, i += 1) {
    c.drawLine(0, y, width, y, white, i % 5 === 0 ? 0.12 : 0.05, 1);
  }
  // Main gear schematic.
  const gx = width * 0.64;
  const gy = height * 0.46;
  const R = height * 0.27;
  const gear = gearPolygon(gx, gy, R, 18, R * 0.12, 0.08);
  strokePath(c, [...gear, gear[0]], white, 0.85, 2);
  c.strokeRing(gx, gy, R * 0.62, 2, white, 0.75);
  c.strokeRing(gx, gy, R * 0.22, 2, white, 0.85);
  dashedRing(c, gx, gy, R * 0.94, 36, white, 0.35, 1);
  for (let i = 0; i < 6; i += 1) {
    const a = (i / 6) * Math.PI * 2 + Math.PI / 6;
    c.strokeRing(
      gx + Math.cos(a) * R * 0.42,
      gy + Math.sin(a) * R * 0.42,
      R * 0.07,
      1.5,
      white,
      0.75,
    );
  }
  // Keyway.
  strokePath(
    c,
    [
      [gx - R * 0.05, gy - R * 0.22],
      [gx - R * 0.05, gy - R * 0.3],
      [gx + R * 0.05, gy - R * 0.3],
      [gx + R * 0.05, gy - R * 0.22],
    ],
    white,
    0.85,
    2,
  );
  // Dash-dot centre lines.
  const dashLine = (x0, y0, x1, y1, color, alpha) => {
    const len = Math.hypot(x1 - x0, y1 - y0);
    const segs = Math.floor(len / 10);
    for (let i = 0; i < segs; i += 1) {
      if (i % 3 === 2) continue;
      const t0 = i / segs;
      const t1 = (i + 0.75) / segs;
      c.drawLine(
        x0 + (x1 - x0) * t0,
        y0 + (y1 - y0) * t0,
        x0 + (x1 - x0) * t1,
        y0 + (y1 - y0) * t1,
        color,
        alpha,
        1,
      );
    }
  };
  dashLine(gx - R * 1.2, gy, gx + R * 1.2, gy, white, 0.5);
  dashLine(gx, gy - R * 1.2, gx, gy + R * 1.2, white, 0.5);
  // Meshing pinion.
  const px = gx + R * 1.42;
  const py = gy + R * 0.62;
  const r2 = R * 0.52;
  const pinion = gearPolygon(px, py, r2, 11, r2 * 0.2, 0.3);
  strokePath(c, [...pinion, pinion[0]], white, 0.7, 2);
  c.strokeRing(px, py, r2 * 0.3, 1.5, white, 0.7);
  // Dimension lines with arrowheads.
  const arrow = (x, y, dir) => {
    const s = height * 0.018;
    c.fillPolygon(
      [
        [x, y],
        [x - dir * s, y - s * 0.4],
        [x - dir * s, y + s * 0.4],
      ],
      white,
      0.85,
    );
  };
  const dimY = gy + R * 1.25;
  c.drawLine(gx - R, gy + R * 0.2, gx - R, dimY + 6, white, 0.45, 1);
  c.drawLine(gx + R, gy + R * 0.2, gx + R, dimY + 6, white, 0.45, 1);
  c.drawLine(gx - R, dimY, gx + R, dimY, white, 0.75, 1);
  arrow(gx - R, dimY, -1);
  arrow(gx + R, dimY, 1);
  fillRectAlpha(
    c,
    gx - R * 0.16,
    dimY - height * 0.03,
    gx + R * 0.16,
    dimY - height * 0.012,
    yellow,
    0.75,
  );
  const dimX = gx - R * 1.3;
  c.drawLine(dimX, gy - R, dimX, gy + R, white, 0.75, 1);
  c.drawLine(dimX - 6, gy - R, gx - R * 0.2, gy - R, white, 0.35, 1);
  c.drawLine(dimX - 6, gy + R, gx - R * 0.2, gy + R, white, 0.35, 1);
  c.fillPolygon(
    [
      [dimX, gy - R],
      [dimX - height * 0.007, gy - R + height * 0.018],
      [dimX + height * 0.007, gy - R + height * 0.018],
    ],
    white,
    0.85,
  );
  c.fillPolygon(
    [
      [dimX, gy + R],
      [dimX - height * 0.007, gy + R - height * 0.018],
      [dimX + height * 0.007, gy + R - height * 0.018],
    ],
    white,
    0.85,
  );
  // Isometric cube sketch.
  const ix = width * 0.3;
  const iy = height * 0.26;
  const e = height * 0.08;
  const cos30 = Math.cos(Math.PI / 6);
  const top = [
    [ix, iy - e],
    [ix + e * cos30, iy - e / 2],
    [ix, iy],
    [ix - e * cos30, iy - e / 2],
  ];
  strokePath(c, [...top, top[0]], white, 0.7, 1.5);
  c.drawLine(
    ix - e * cos30,
    iy - e / 2,
    ix - e * cos30,
    iy + e / 2,
    white,
    0.7,
    1.5,
  );
  c.drawLine(
    ix + e * cos30,
    iy - e / 2,
    ix + e * cos30,
    iy + e / 2,
    white,
    0.7,
    1.5,
  );
  c.drawLine(ix, iy, ix, iy + e, white, 0.7, 1.5);
  strokePath(
    c,
    [
      [ix - e * cos30, iy + e / 2],
      [ix, iy + e],
      [ix + e * cos30, iy + e / 2],
    ],
    white,
    0.7,
    1.5,
  );
  dashedRing(c, ix, iy, e * 1.5, 18, white, 0.28, 1);
  // Title block (bottom right) with faux lettering.
  const tx0 = width * 0.72;
  const ty0 = height * 0.83;
  const tx1 = width * 0.97;
  const ty1 = height * 0.96;
  strokePath(
    c,
    [
      [tx0, ty0],
      [tx1, ty0],
      [tx1, ty1],
      [tx0, ty1],
      [tx0, ty0],
    ],
    white,
    0.8,
    2,
  );
  c.drawLine(tx0, (ty0 + ty1) / 2, tx1, (ty0 + ty1) / 2, white, 0.55, 1);
  c.drawLine(
    tx0 + (tx1 - tx0) * 0.62,
    ty0,
    tx0 + (tx1 - tx0) * 0.62,
    ty1,
    white,
    0.55,
    1,
  );
  for (let row = 0; row < 2; row += 1) {
    const ry = ty0 + (ty1 - ty0) * (0.25 + row * 0.5);
    for (let i = 0; i < 9; i += 1) {
      const lx = tx0 + 6 + i * ((tx1 - tx0) * 0.06);
      if (hash01(row * 20 + i + 8101) < 0.2) continue;
      c.drawLine(lx, ry, lx + (tx1 - tx0) * 0.04, ry, white, 0.6, 2);
    }
  }
  fillRectAlpha(
    c,
    tx0 + (tx1 - tx0) * 0.68,
    ty0 + 4,
    tx1 - 6,
    (ty0 + ty1) / 2 - 4,
    yellow,
    0.55,
  );
  // Registration crosses.
  for (const [rx, ry] of [
    [0.06, 0.08],
    [0.94, 0.08],
    [0.06, 0.92],
  ]) {
    const L = height * 0.025;
    c.drawLine(
      width * rx - L,
      height * ry,
      width * rx + L,
      height * ry,
      white,
      0.6,
      1,
    );
    c.drawLine(
      width * rx,
      height * ry - L,
      width * rx,
      height * ry + L,
      white,
      0.6,
      1,
    );
    c.strokeRing(width * rx, height * ry, L * 0.55, 1, white, 0.6);
  }
  return c;
}

function paintAmberCrt(width, height) {
  const c = new Canvas(width, height);
  const core = hexToRgb("#2c1a04");
  const edge = hexToRgb("#060300");
  c.fill((u, v) => {
    const d = Math.hypot((u - 0.5) * 1.15, v - 0.5);
    return mixRgb(core, edge, smoothstep(0.15, 0.78, d));
  });
  const amber = hexToRgb("#ffb000");
  const hot = hexToRgb("#ffd27a");
  c.radialGlow(width * 0.55, height * 0.45, height * 0.75, amber, 0.1, 1.6);
  // Faux terminal text: glyph cells per line, indented like code.
  const lineH = Math.max(9, Math.round(height / 30));
  const glyphW = Math.max(4, Math.round(lineH * 0.55));
  let cursorAt = null;
  for (let row = 0, y = height * 0.1; y < height * 0.88; row += 1, y += lineH) {
    if (hash01(row + 9101) < 0.16) continue;
    const indent = Math.floor(hash01(row + 9102) * 4) * 2;
    const len = 8 + Math.floor(hash01(row + 9103) * 46);
    const startX = width * 0.06 + indent * glyphW;
    const bright = 0.18 + hash01(row + 9104) * 0.22;
    for (let i = 0; i < len; i += 1) {
      if (hash01(row * 97 + i + 9200) < 0.17) continue;
      const gx = startX + i * glyphW * 1.15;
      if (gx > width * 0.94) break;
      const gh = lineH * (0.45 + hash01(row * 97 + i + 9300) * 0.25);
      fillRectAlpha(
        c,
        gx,
        y + lineH - gh - 2,
        gx + glyphW,
        y + lineH - 2,
        amber,
        bright,
      );
    }
    if (y > height * 0.68 && !cursorAt) {
      cursorAt = [
        Math.min(startX + len * glyphW * 1.15 + glyphW, width * 0.5),
        y,
      ];
    }
  }
  // TUI window frame on the right.
  const fx0 = width * 0.56;
  const fy0 = height * 0.16;
  const fx1 = width * 0.93;
  const fy1 = height * 0.62;
  fillRectAlpha(c, fx0, fy0, fx1, fy1, edge, 0.82);
  for (const inset of [0, 4]) {
    strokePath(
      c,
      [
        [fx0 + inset, fy0 + inset],
        [fx1 - inset, fy0 + inset],
        [fx1 - inset, fy1 - inset],
        [fx0 + inset, fy1 - inset],
        [fx0 + inset, fy0 + inset],
      ],
      amber,
      0.55,
      1,
    );
  }
  fillRectAlpha(c, fx0 + 4, fy0 + 4, fx1 - 4, fy0 + lineH + 4, amber, 0.55);
  // Bar chart inside the window.
  for (let i = 0; i < 9; i += 1) {
    const bh = (fy1 - fy0) * (0.15 + hash01(i + 9401) * 0.55);
    const bx = fx0 + 14 + i * ((fx1 - fx0 - 28) / 9);
    fillRectAlpha(
      c,
      bx,
      fy1 - 10 - bh,
      bx + (fx1 - fx0) * 0.06,
      fy1 - 10,
      amber,
      0.4,
    );
  }
  // Glowing block cursor.
  const [cx, cy] = cursorAt ?? [width * 0.4, height * 0.66];
  c.radialGlow(cx + glyphW, cy + lineH / 2, lineH * 4, hot, 0.4, 2);
  fillRectAlpha(
    c,
    cx,
    cy - lineH * 0.2,
    cx + glyphW * 2,
    cy + lineH,
    hot,
    0.95,
  );
  // Scanlines + phosphor dot triads.
  for (let y = 0; y < height; y += 1) {
    if (y % 3 === 2) {
      for (let x = 0; x < width; x += 1) c.blendPixel(x, y, [0, 0, 0], 0.42);
    }
  }
  // Curved CRT bezel with a soft rounded-rect mask.
  const inset = Math.min(width, height) * 0.03;
  const rr = Math.min(width, height) * 0.09;
  const bezel = hexToRgb("#050302");
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const qx = Math.max(
        Math.abs(x - width / 2) - (width / 2 - inset - rr),
        0,
      );
      const qy = Math.max(
        Math.abs(y - height / 2) - (height / 2 - inset - rr),
        0,
      );
      const outside = Math.hypot(qx, qy) - rr;
      if (outside > -6)
        c.blendPixel(x, y, bezel, Math.min(1, (outside + 6) / 8));
    }
  }
  // Glass reflection.
  c.softEllipse(
    width * 0.26,
    height * 0.2,
    width * 0.22,
    height * 0.08,
    -0.25,
    [255, 240, 210],
    0.05,
  );
  return c;
}

function paintSteampunkBrass(width, height) {
  const c = new Canvas(width, height);
  const walnut = hexToRgb("#24170d");
  const dark = hexToRgb("#0e0905");
  c.fill((u, v, x, y) => {
    const grain = Math.sin(
      x * 0.035 + Math.sin(y * 0.021) * 3.2 + fbm2(u * 3, v * 6, 13) * 6,
    );
    const base = mixRgb(walnut, dark, v * 0.5 + Math.abs(u - 0.6) * 0.5);
    const k = grain * 5;
    return [base[0] + k, base[1] + k * 0.7, base[2] + k * 0.4];
  });
  const brass = hexToRgb("#c98b3a");
  const brassLight = hexToRgb("#f0c27a");
  const brassDark = hexToRgb("#7a5124");
  const copper = hexToRgb("#b8693a");
  const verdigris = hexToRgb("#6fc3b2");
  const shadow = hexToRgb("#0a0603");
  const drawGear = (cx, cy, r, teeth, rot, tint) => {
    c.fillPolygon(
      gearPolygon(cx + r * 0.05, cy + r * 0.07, r, teeth, r * 0.13, rot),
      shadow,
      0.55,
    );
    c.fillPolygon(gearPolygon(cx, cy, r, teeth, r * 0.13, rot), tint, 0.95);
    c.radialGlow(cx - r * 0.35, cy - r * 0.35, r * 1.1, brassLight, 0.32, 2);
    fillDisc(c, cx, cy, r * 0.7, brassDark, 0.55);
    fillDisc(c, cx, cy, r * 0.62, shadow, 0.82);
    for (let i = 0; i < 6; i += 1) {
      const a = rot + (i / 6) * Math.PI * 2;
      c.drawLine(
        cx,
        cy,
        cx + Math.cos(a) * r * 0.64,
        cy + Math.sin(a) * r * 0.64,
        tint,
        0.95,
        Math.max(3, r * 0.1),
      );
    }
    c.strokeRing(cx, cy, r * 0.66, Math.max(2, r * 0.06), tint, 0.95);
    fillDisc(c, cx, cy, r * 0.2, tint, 0.98);
    c.strokeRing(cx, cy, r * 0.2, 1.5, brassDark, 0.9);
    fillDisc(c, cx, cy, r * 0.07, shadow, 0.9);
  };
  drawGear(width * 0.77, height * 0.4, height * 0.29, 22, 0.05, brass);
  drawGear(width * 0.53, height * 0.68, height * 0.16, 13, 0.2, copper);
  drawGear(width * 0.95, height * 0.84, height * 0.13, 11, 0.1, brass);
  drawGear(width * 0.58, height * 0.2, height * 0.08, 9, 0.3, brassDark);
  // Copper pipes with flanges and rivets.
  const pipeH = (y, x0, x1, t) => {
    for (let yy = Math.floor(y - t / 2); yy <= y + t / 2; yy += 1) {
      const k = 1 - Math.abs(yy - y) / (t / 2);
      const col = mixRgb(brassDark, brassLight, k * k);
      for (let x = Math.max(0, Math.floor(x0)); x < Math.min(width, x1); x += 1)
        c.blendPixel(x, yy, mixRgb(col, copper, 0.45), 0.95);
    }
  };
  const pipeV = (x, y0, y1, t) => {
    for (let xx = Math.floor(x - t / 2); xx <= x + t / 2; xx += 1) {
      const k = 1 - Math.abs(xx - x) / (t / 2);
      const col = mixRgb(brassDark, brassLight, k * k);
      for (
        let y = Math.max(0, Math.floor(y0));
        y < Math.min(height, y1);
        y += 1
      )
        c.blendPixel(xx, y, mixRgb(col, copper, 0.45), 0.95);
    }
  };
  const pt = height * 0.04;
  pipeH(height * 0.9, 0, width, pt);
  pipeV(width * 0.32, 0, height * 0.9, pt);
  pipeH(height * 0.12, width * 0.32, width * 0.5, pt * 0.7);
  for (const [fx, fy, vertical] of [
    [0.32, 0.9, false],
    [0.15, 0.9, false],
    [0.32, 0.5, true],
    [0.45, 0.12, false],
    [0.7, 0.9, false],
  ]) {
    const x = width * fx;
    const y = height * fy;
    const w = vertical ? pt * 1.5 : pt * 0.5;
    const h = vertical ? pt * 0.5 : pt * 1.5;
    fillRectAlpha(c, x - w / 2, y - h / 2, x + w / 2, y + h / 2, brass, 0.95);
    for (const s of [-1, 1]) {
      fillDisc(
        c,
        vertical ? x + s * w * 0.35 : x,
        vertical ? y : y + s * h * 0.35,
        1.6,
        brassLight,
        0.95,
      );
    }
  }
  // Pressure gauge.
  const gx = width * 0.17;
  const gy = height * 0.32;
  const gr = height * 0.11;
  fillDisc(c, gx + 3, gy + 4, gr, shadow, 0.6);
  fillDisc(c, gx, gy, gr, brass, 0.95);
  c.radialGlow(gx - gr * 0.4, gy - gr * 0.4, gr, brassLight, 0.4, 2);
  fillDisc(c, gx, gy, gr * 0.8, hexToRgb("#e9dcc0"), 0.95);
  for (let i = 0; i <= 10; i += 1) {
    const a = Math.PI * 0.75 + (i / 10) * Math.PI * 1.5;
    const r0 = gr * (i % 5 === 0 ? 0.55 : 0.64);
    c.drawLine(
      gx + Math.cos(a) * r0,
      gy + Math.sin(a) * r0,
      gx + Math.cos(a) * gr * 0.74,
      gy + Math.sin(a) * gr * 0.74,
      shadow,
      0.85,
      1,
    );
  }
  fillDisc(
    c,
    gx,
    gy,
    gr * 0.8,
    hexToRgb("#b0402c"),
    0.25,
    Math.PI * 1.95,
    Math.PI * 2.25,
  );
  const na = Math.PI * 1.85;
  c.drawLine(
    gx,
    gy,
    gx + Math.cos(na) * gr * 0.66,
    gy + Math.sin(na) * gr * 0.66,
    hexToRgb("#b0402c"),
    0.95,
    2,
  );
  fillDisc(c, gx, gy, gr * 0.08, shadow, 0.95);
  // Verdigris patina accents and riveted plate.
  for (let i = 0; i < 14; i += 1) {
    const x = width * (0.04 + i * 0.02);
    fillDisc(c, x, height * 0.56, 2, brassLight, 0.6);
  }
  c.drawLine(
    width * 0.03,
    height * 0.54,
    width * 0.3,
    height * 0.54,
    brassDark,
    0.8,
    2,
  );
  c.drawLine(
    width * 0.03,
    height * 0.58,
    width * 0.3,
    height * 0.58,
    brassDark,
    0.8,
    2,
  );
  c.radialGlow(width * 0.53, height * 0.68, height * 0.1, verdigris, 0.12, 2);
  // Rising steam puffs.
  for (let i = 0; i < 26; i += 1) {
    const sx = width * (0.15 + (i % 4) * 0.19 + hash01(i + 9601) * 0.05);
    const sy = height * (0.86 - hash01(i + 9602) * 0.5);
    const sr = height * (0.03 + hash01(i + 9603) * 0.05);
    c.softEllipse(
      sx,
      sy,
      sr * 1.4,
      sr,
      hash01(i + 9604),
      [230, 222, 210],
      0.07 + hash01(i + 9605) * 0.07,
    );
  }
  // Warm lamp glow and vignette.
  c.radialGlow(
    width * 0.62,
    height * 0.3,
    height * 0.7,
    hexToRgb("#ffb35c"),
    0.1,
    2,
  );
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const d = Math.hypot(x / width - 0.55, y / height - 0.5);
      if (d > 0.45) c.blendPixel(x, y, shadow, Math.min(0.6, (d - 0.45) * 1.6));
    }
  }
  return c;
}

function paintCosmicNebula(width, height) {
  const c = new Canvas(width, height);
  const top = hexToRgb("#05050f");
  const mid = hexToRgb("#0c0a24");
  const magenta = hexToRgb("#c2449e");
  const teal = hexToRgb("#2fb3c8");
  const violet = hexToRgb("#6f4fd8");
  c.fill((u, v) => {
    const base = mixRgb(top, mid, smoothstep(0, 1, v * 0.8 + u * 0.2));
    const band = Math.exp(-(((v - 0.25 - u * 0.45) / 0.28) ** 2));
    const n = fbm2(u * 3.2, v * 2.2, 211, 5);
    const n2 = fbm2(u * 5 + 3, v * 4 + 1, 307, 4);
    const density = Math.max(0, (n - 0.38) * 2.1) * band;
    const hue = mixRgb(
      mixRgb(violet, magenta, smoothstep(0.35, 0.7, n2)),
      teal,
      smoothstep(0.55, 0.85, u + n2 * 0.4 - 0.3),
    );
    const dust = smoothstep(0.62, 0.8, fbm2(u * 9, v * 6, 401)) * band * 0.5;
    const lit = mixRgb(base, hue, Math.min(0.85, density * 1.1));
    return mixRgb(lit, [2, 2, 8], dust);
  });
  // Starfield.
  const starCount = Math.round((width * height) / 520);
  for (let i = 0; i < starCount; i += 1) {
    const x = Math.floor(width * hash01(i * 3 + 9801));
    const y = Math.floor(height * hash01(i * 3 + 9802));
    const b = hash01(i * 3 + 9803);
    const tint =
      b > 0.92 ? [255, 214, 170] : b > 0.8 ? [180, 210, 255] : [235, 235, 255];
    c.blendPixel(x, y, tint, 0.25 + b * 0.7);
  }
  for (let i = 0; i < 40; i += 1) {
    const x = width * hash01(i * 3 + 9901);
    const y = height * hash01(i * 3 + 9902);
    const r = 1 + hash01(i * 3 + 9903) * 2.2;
    c.radialGlow(x, y, r * 4, [210, 220, 255], 0.35, 2);
    c.softEllipse(x, y, r * 0.6, r * 0.6, 0, [255, 255, 255], 0.9);
  }
  for (let i = 0; i < 7; i += 1) {
    drawSparkle(
      c,
      width * (0.08 + hash01(i + 9951) * 0.6),
      height * (0.06 + hash01(i + 9952) * 0.7),
      height * (0.012 + hash01(i + 9953) * 0.012),
      [240, 236, 255],
      0.85,
    );
  }
  // Comet.
  const hx = width * 0.36;
  const hy = height * 0.2;
  for (let i = 0; i < 40; i += 1) {
    const t = i / 40;
    c.softEllipse(
      hx - t * width * 0.22,
      hy - t * height * 0.12,
      height * (0.012 - t * 0.008) + 1,
      height * (0.006 - t * 0.004) + 0.8,
      0.5,
      [190, 240, 255],
      0.35 * (1 - t),
    );
  }
  c.radialGlow(hx, hy, height * 0.04, [200, 245, 255], 0.6, 2);
  // Ringed gas giant.
  const px = width * 0.8;
  const py = height * 0.7;
  const pr = height * 0.16;
  const tilt = -0.32;
  const ringPass = (front) => {
    const cos = Math.cos(tilt);
    const sin = Math.sin(tilt);
    const outer = pr * 2.2;
    for (
      let y = Math.max(0, Math.floor(py - outer));
      y < Math.min(height, py + outer);
      y += 1
    ) {
      for (
        let x = Math.max(0, Math.floor(px - outer));
        x < Math.min(width, px + outer);
        x += 1
      ) {
        const dx = x - px;
        const dy = y - py;
        const rx = dx * cos + dy * sin;
        const ry = (-dx * sin + dy * cos) / 0.26;
        const d = Math.hypot(rx, ry) / pr;
        if (d < 1.35 || d > 2.15) continue;
        if (front !== ry > 0) continue;
        if (!front && Math.hypot(dx, dy) < pr) continue;
        const stripe = 0.55 + 0.45 * Math.sin(d * 38);
        const gap = d > 1.72 && d < 1.78 ? 0.15 : 1;
        c.blendPixel(
          x,
          y,
          mixRgb([226, 196, 160], [160, 140, 210], (d - 1.35) / 0.8),
          0.6 * stripe * gap,
        );
      }
    }
  };
  ringPass(false);
  for (
    let y = Math.max(0, Math.floor(py - pr));
    y < Math.min(height, py + pr);
    y += 1
  ) {
    for (
      let x = Math.max(0, Math.floor(px - pr));
      x < Math.min(width, px + pr);
      x += 1
    ) {
      const dx = (x - px) / pr;
      const dy = (y - py) / pr;
      const rr = dx * dx + dy * dy;
      if (rr > 1) continue;
      const lat = dy * Math.cos(tilt) - dx * Math.sin(tilt);
      const bands =
        0.5 + 0.5 * Math.sin(lat * 14 + fbm2(dx * 3, dy * 3, 503) * 3);
      const body = mixRgb([214, 150, 120], [120, 84, 170], bands);
      const nz = Math.sqrt(1 - rr);
      const light = Math.max(0, -dx * 0.55 - dy * 0.45 + nz * 0.7);
      const shaded = mixRgb([6, 4, 14], body, Math.min(1, 0.15 + light * 1.05));
      c.blendPixel(x, y, shaded, Math.min(1, (1 - rr) * 40));
    }
  }
  ringPass(true);
  c.radialGlow(px, py, pr * 1.35, [190, 150, 255], 0.12, 1.5);
  // Small moon.
  const mx = width * 0.6;
  const my = height * 0.34;
  const mr = height * 0.032;
  for (let y = Math.floor(my - mr); y <= my + mr; y += 1) {
    for (let x = Math.floor(mx - mr); x <= mx + mr; x += 1) {
      const dx = (x - mx) / mr;
      const dy = (y - my) / mr;
      const rr = dx * dx + dy * dy;
      if (rr > 1) continue;
      const light = Math.max(0, -dx * 0.6 - dy * 0.4 + Math.sqrt(1 - rr) * 0.6);
      c.blendPixel(x, y, mixRgb([10, 10, 20], [210, 205, 225], light), 0.95);
    }
  }
  return c;
}

function paintWinterSnow(width, height) {
  const c = new Canvas(width, height);
  // Blue-hour sky: deep indigo zenith fading to icy blue and a faint rose horizon.
  c.verticalGradient([
    [0, hexToRgb("#0c1a31")],
    [0.32, hexToRgb("#1b3253")],
    [0.56, hexToRgb("#46668f")],
    [0.66, hexToRgb("#8ea4c4")],
    [0.72, hexToRgb("#c7b3c4")],
    [1, hexToRgb("#d8e2ef")],
  ]);
  const snow = hexToRgb("#eef4fb");
  const snowShade = hexToRgb("#b9cbe0");
  const pineDark = hexToRgb("#16283f");
  const pineFar = hexToRgb("#3a5476");
  const warm = hexToRgb("#ffcf7a");
  // Faint stars in the upper sky.
  for (let i = 0; i < 90; i += 1) {
    const x = Math.floor(width * hash01(i * 3 + 13001));
    const y = Math.floor(height * 0.42 * hash01(i * 3 + 13002));
    c.blendPixel(x, y, [235, 242, 255], 0.25 + hash01(i * 3 + 13003) * 0.5);
  }
  // Moon with halo.
  const mx = width * 0.8;
  const my = height * 0.17;
  const mr = height * 0.042;
  c.radialGlow(mx, my, mr * 7, [200, 220, 255], 0.22, 2);
  fillDisc(c, mx, my, mr, [246, 248, 255], 0.95);
  fillDisc(c, mx + mr * 0.35, my - mr * 0.15, mr * 0.22, [214, 222, 240], 0.5);
  fillDisc(c, mx - mr * 0.3, my + mr * 0.35, mr * 0.15, [214, 222, 240], 0.45);
  // Distant snowy mountain range with shaded flanks.
  const ridge = [];
  const peaks = 9;
  for (let i = 0; i <= peaks * 2; i += 1) {
    const t = i / (peaks * 2);
    const isPeak = i % 2 === 1;
    const jitter = hash01(i + 13101);
    const y = isPeak
      ? height * (0.4 + jitter * 0.12)
      : height * (0.56 + jitter * 0.05);
    ridge.push([width * (t * 1.1 - 0.05), y]);
  }
  c.fillPolygon(
    [...ridge, [width * 1.05, height * 0.75], [-width * 0.05, height * 0.75]],
    hexToRgb("#a9bcd6"),
    0.9,
  );
  for (let i = 1; i < ridge.length - 1; i += 2) {
    const [px, py] = ridge[i];
    const [rx, ry] = ridge[i + 1];
    // Shadowed right flank + bright snow cap.
    c.fillPolygon(
      [
        [px, py],
        [rx, ry],
        [px + (rx - px) * 0.2, height * 0.72],
      ],
      hexToRgb("#7f97b8"),
      0.55,
    );
    const [lx, ly] = ridge[i - 1];
    c.fillPolygon(
      [
        [px, py],
        [px + (lx - px) * 0.28, py + (ly - py) * 0.28],
        [px + (rx - px) * 0.18, py + (ry - py) * 0.3],
      ],
      snow,
      0.85,
    );
  }
  // Rolling snow hills.
  const hill = (baseY, amp, freq, phase, color, alpha) => {
    const pts = [];
    for (let i = 0; i <= 64; i += 1) {
      const x = (width * i) / 64;
      pts.push([
        x,
        height * baseY +
          Math.sin((i / 64) * Math.PI * freq + phase) * height * amp,
      ]);
    }
    pts.push([width, height], [0, height]);
    c.fillPolygon(pts, color, alpha);
  };
  hill(0.66, 0.02, 2.2, 0.4, hexToRgb("#cfdcec"), 0.96);
  // Far pine treeline along the first hill.
  const pine = (x, baseY, h, color, alpha, snowAlpha) => {
    const tiers = 4;
    for (let k = 0; k < tiers; k += 1) {
      const top = baseY - h + (h * k) / (tiers + 0.6);
      const bottom = top + h * 0.42;
      const half = h * (0.14 + k * 0.07);
      c.fillPolygon(
        [
          [x, top],
          [x + half, bottom],
          [x - half, bottom],
        ],
        color,
        alpha,
      );
      if (snowAlpha > 0) {
        c.fillPolygon(
          [
            [x, top],
            [x + half * 0.5, top + (bottom - top) * 0.46],
            [x + half * 0.16, top + (bottom - top) * 0.36],
            [x - half * 0.22, top + (bottom - top) * 0.46],
            [x - half * 0.46, top + (bottom - top) * 0.4],
          ],
          snow,
          snowAlpha,
        );
      }
    }
    fillRectAlpha(
      c,
      x - h * 0.025,
      baseY - h * 0.06,
      x + h * 0.025,
      baseY,
      color,
      alpha,
    );
  };
  for (let i = 0; i < 46; i += 1) {
    const x = width * (i / 46 + hash01(i + 13201) * 0.015);
    const baseY =
      height * 0.66 +
      Math.sin((x / width) * Math.PI * 2.2 + 0.4) * height * 0.02 +
      height * 0.012;
    const h = height * (0.06 + hash01(i + 13202) * 0.05);
    pine(x, baseY, h, pineFar, 0.85, 0.55);
  }
  hill(0.76, 0.025, 1.6, 2.1, hexToRgb("#dde7f3"), 0.98);
  // Warm-lit cabin on the mid hill.
  const cx = width * 0.6;
  const cy = height * 0.77;
  const cw = width * 0.085;
  const ch = height * 0.07;
  c.radialGlow(cx, cy, height * 0.22, warm, 0.18, 2);
  fillRectAlpha(
    c,
    cx - cw / 2,
    cy - ch,
    cx + cw / 2,
    cy,
    hexToRgb("#4a3427"),
    0.97,
  );
  for (let i = 1; i < 5; i += 1) {
    const ly = cy - ch + (ch * i) / 5;
    c.drawLine(cx - cw / 2, ly, cx + cw / 2, ly, hexToRgb("#33241b"), 0.6, 1);
  }
  // Chimney + smoke.
  fillRectAlpha(
    c,
    cx + cw * 0.18,
    cy - ch - height * 0.07,
    cx + cw * 0.3,
    cy - ch - height * 0.02,
    hexToRgb("#3d2c22"),
    0.97,
  );
  for (let i = 0; i < 9; i += 1) {
    const t = i / 9;
    c.softEllipse(
      cx + cw * 0.24 + Math.sin(t * 5) * width * 0.01 + t * width * 0.03,
      cy - ch - height * (0.09 + t * 0.16),
      height * (0.012 + t * 0.022),
      height * (0.009 + t * 0.016),
      0.3,
      [214, 222, 236],
      0.32 * (1 - t),
    );
  }
  // Snow-laden roof.
  c.fillPolygon(
    [
      [cx - cw * 0.66, cy - ch + 1],
      [cx, cy - ch - height * 0.06],
      [cx + cw * 0.66, cy - ch + 1],
    ],
    hexToRgb("#5a3b2c"),
    0.97,
  );
  c.fillPolygon(
    [
      [cx - cw * 0.7, cy - ch - 1],
      [cx, cy - ch - height * 0.07],
      [cx + cw * 0.7, cy - ch - 1],
      [cx + cw * 0.62, cy - ch + height * 0.012],
      [cx, cy - ch - height * 0.045],
      [cx - cw * 0.62, cy - ch + height * 0.012],
    ],
    snow,
    0.97,
  );
  // Glowing windows + door.
  for (const wx of [-0.28, 0.2]) {
    const x0 = cx + cw * wx - cw * 0.1;
    const y0 = cy - ch * 0.68;
    c.radialGlow(x0 + cw * 0.1, y0 + ch * 0.18, ch * 0.9, warm, 0.45, 2);
    fillRectAlpha(c, x0, y0, x0 + cw * 0.2, y0 + ch * 0.36, warm, 0.95);
    c.drawLine(
      x0 + cw * 0.1,
      y0,
      x0 + cw * 0.1,
      y0 + ch * 0.36,
      hexToRgb("#4a3427"),
      0.8,
      1,
    );
    c.drawLine(
      x0,
      y0 + ch * 0.18,
      x0 + cw * 0.2,
      y0 + ch * 0.18,
      hexToRgb("#4a3427"),
      0.8,
      1,
    );
  }
  fillRectAlpha(
    c,
    cx - cw * 0.04,
    cy - ch * 0.55,
    cx + cw * 0.08,
    cy,
    hexToRgb("#2c1f17"),
    0.95,
  );
  // Warm light spilling onto the snow.
  c.softEllipse(
    cx,
    cy + height * 0.03,
    cw * 1.4,
    height * 0.025,
    0,
    warm,
    0.22,
  );
  // Foreground snowfield with soft drift shading.
  hill(0.86, 0.018, 1.1, 0.9, snow, 0.98);
  for (let i = 0; i < 5; i += 1) {
    const y = height * (0.89 + i * 0.024);
    c.softEllipse(
      width * (0.15 + hash01(i + 13301) * 0.7),
      y,
      width * (0.18 + hash01(i + 13302) * 0.12),
      height * 0.012,
      0,
      snowShade,
      0.35,
    );
  }
  // Footpath winding toward the cabin.
  const path = [];
  for (let i = 0; i <= 30; i += 1) {
    const t = i / 30;
    path.push([
      cx + (width * 0.38 - cx) * t + Math.sin(t * Math.PI * 1.4) * width * 0.05,
      cy + (height * 1.02 - cy) * t,
    ]);
  }
  for (let i = 0; i < path.length - 1; i += 1) {
    const t = i / path.length;
    c.drawLine(
      path[i][0],
      path[i][1],
      path[i + 1][0],
      path[i + 1][1],
      snowShade,
      0.55,
      Math.max(1, Math.round(1 + t * height * 0.02)),
    );
  }
  // Large snow-laden pines framing both edges.
  pine(width * 0.06, height * 0.98, height * 0.62, pineDark, 0.97, 0.9);
  pine(width * 0.17, height * 1.02, height * 0.42, pineDark, 0.96, 0.88);
  pine(width * 0.93, height * 0.99, height * 0.56, pineDark, 0.97, 0.9);
  pine(width * 0.83, height * 1.0, height * 0.34, pineDark, 0.95, 0.88);
  // Static falling snow (gives depth in still previews; live snowfall is the `snow` motion layer).
  for (let i = 0; i < 300; i += 1) {
    const x = width * hash01(i * 3 + 13401);
    const y = height * hash01(i * 3 + 13402);
    const r = (0.5 + hash01(i * 3 + 13403) ** 3 * 2.4) * (height / 500);
    c.softEllipse(
      x,
      y,
      r,
      r,
      0,
      [255, 255, 255],
      0.55 + hash01(i + 13404) * 0.35,
    );
  }
  for (let i = 0; i < 9; i += 1) {
    const x = width * hash01(i * 2 + 13501);
    const y = height * hash01(i * 2 + 13502);
    c.radialGlow(
      x,
      y,
      height * (0.012 + hash01(i + 13503) * 0.012),
      [255, 255, 255],
      0.55,
      1.4,
    );
  }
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
  "starlight-idol": paintStarlightIdol,
  "haru-academy": paintHaruAcademy,
  "prism-wish": paintPrismWish,
  "mecha-hangar": paintMechaHangar,
  "summer-matsuri": paintSummerMatsuri,
  "manga-panel": paintMangaPanel,
  "alpine-dawn": paintAlpineDawn,
  "autumn-woods": paintAutumnWoods,
  "lavender-breeze": paintLavenderBreeze,
  "aurora-tundra": paintAuroraTundra,
  "rain-city": paintRainCity,
  "old-town-water": paintOldTownWater,
  "parisian-morning": paintParisianMorning,
  "harbor-dusk": paintHarborDusk,
  "bauhaus-grid": paintBauhausGrid,
  "art-deco-noir": paintArtDecoNoir,
  "memphis-pop": paintMemphisPop,
  "dunhuang-mural": paintDunhuangMural,
  "blueprint-draft": paintBlueprintDraft,
  "amber-crt": paintAmberCrt,
  "steampunk-brass": paintSteampunkBrass,
  "cosmic-nebula": paintCosmicNebula,
  "winter-snow": paintWinterSnow,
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

const MAX_EFFECTS_CSS_BYTES = 64 * 1024;
const MAX_SCENE_HTML_BYTES = 256 * 1024;
const MAX_SCENE_LAYERS = 24;
const MAX_SCENE_LAYER_CLIP_POINTS = 24;
const SCENE_LAYER_BLEND_MODES = new Set([
  "normal",
  "screen",
  "multiply",
  "overlay",
  "softLight",
  "lighten",
  "darken",
]);
const SCENE_LAYER_THEMES = new Set(["dark", "light"]);
const SCENE_LAYER_MOTION_KINDS = new Set([
  "none",
  "rotate",
  "sway",
  "bob",
  "drift",
  "orbit",
  "pulse",
]);
const SCENE_LAYER_REDUCED_MODES = new Set(["freeze", "hide"]);
const SYNC_GROUP_RE = /^[a-zA-Z0-9_-]{1,40}$/;
const SCENE_HTML_PATH_RE = /^scene\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,58}\.html$/i;
const WINDOWS_RESERVED_FILENAMES = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  "com1",
  "com2",
  "com3",
  "com4",
  "com5",
  "com6",
  "com7",
  "com8",
  "com9",
  "lpt1",
  "lpt2",
  "lpt3",
  "lpt4",
  "lpt5",
  "lpt6",
  "lpt7",
  "lpt8",
  "lpt9",
]);
const ALLOWED_ASSET_EXT_RE =
  /\.(png|jpe?g|webp|avif|gif|webm|mp4|svg|woff2|ttf|otf)$/i;
const ROOT_PREVIEW_RE = /^preview\.(webp|png|jpe?g|gif|svg)$/i;

function isSafeRelativePath(raw) {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.includes("\0") ||
    trimmed.includes("\\") ||
    trimmed.startsWith("/") ||
    trimmed.includes(":")
  ) {
    return false;
  }
  return !trimmed.split("/").some((seg) => !seg || seg === "." || seg === "..");
}

function validateSafeCssRelPath(raw, fieldName, fail) {
  if (!isSafeRelativePath(raw)) {
    fail(`${fieldName} '${raw}' must be a safe relative .css path`);
  }
  const trimmed = raw.trim();
  if (!trimmed.toLowerCase().endsWith(".css")) {
    fail(`${fieldName} '${raw}' must end with .css`);
  }
  return trimmed;
}

function validateSafeSceneHtmlRelPath(raw, fail) {
  if (typeof raw !== "string") {
    fail("background.sceneSandbox.entry must be a string path under scene/");
  }
  const trimmed = raw.trim();
  if (
    !isSafeRelativePath(trimmed) ||
    !SCENE_HTML_PATH_RE.test(trimmed) ||
    trimmed.includes("..")
  ) {
    fail(
      `background.sceneSandbox.entry '${raw}' must be a direct .html file under scene/ (e.g. 'scene/index.html')`,
    );
  }
  const filename = trimmed.slice("scene/".length);
  const stem = filename.split(".")[0]?.toLowerCase() ?? "";
  if (WINDOWS_RESERVED_FILENAMES.has(stem)) {
    fail(
      `background.sceneSandbox.entry '${raw}' uses a reserved Windows filename`,
    );
  }
  return trimmed;
}

function validateSceneLayers(sceneLayers, referenced, fail) {
  if (!Array.isArray(sceneLayers)) {
    fail(
      "background.sceneLayers must be an array (omit instead of null or non-array)",
    );
  }
  if (sceneLayers.length > MAX_SCENE_LAYERS) {
    fail(
      `background.sceneLayers may declare at most ${MAX_SCENE_LAYERS} layers`,
    );
  }
  const checkRange = (val, min, max, label) => {
    if (
      typeof val !== "number" ||
      !Number.isFinite(val) ||
      val < min ||
      val > max
    ) {
      fail(`${label} must be a finite number in [${min}, ${max}]`);
    }
  };
  for (const [idx, layer] of sceneLayers.entries()) {
    if (!layer || typeof layer !== "object" || Array.isArray(layer)) {
      fail(`background.sceneLayers[${idx}] must be an object`);
    }
    if (
      typeof layer.asset !== "string" ||
      !isSafeRelativePath(layer.asset) ||
      !layer.asset.trim().startsWith("assets/") ||
      !/\.(png|jpe?g|webp|avif|gif|svg)$/i.test(layer.asset.trim())
    ) {
      fail(
        `background.sceneLayers[${idx}].asset '${layer.asset}' must be a raster image or .svg under assets/`,
      );
    }
    referenced.add(layer.asset.trim());
    if (layer.id !== undefined && layer.id !== null) {
      if (
        typeof layer.id !== "string" ||
        layer.id.includes("\0") ||
        layer.id.trim().length > 48
      ) {
        fail(
          `background.sceneLayers[${idx}].id must be a string up to 48 characters`,
        );
      }
    }
    checkRange(layer.x, -0.5, 1.5, `background.sceneLayers[${idx}].x`);
    checkRange(layer.y, -0.5, 1.5, `background.sceneLayers[${idx}].y`);
    checkRange(layer.width, 0.005, 2.5, `background.sceneLayers[${idx}].width`);
    if (layer.height !== undefined && layer.height !== null) {
      checkRange(
        layer.height,
        0.005,
        2.5,
        `background.sceneLayers[${idx}].height`,
      );
    }
    if (layer.originX !== undefined && layer.originX !== null) {
      checkRange(layer.originX, 0, 1, `background.sceneLayers[${idx}].originX`);
    }
    if (layer.originY !== undefined && layer.originY !== null) {
      checkRange(layer.originY, 0, 1, `background.sceneLayers[${idx}].originY`);
    }
    if (layer.opacity !== undefined && layer.opacity !== null) {
      checkRange(layer.opacity, 0, 1, `background.sceneLayers[${idx}].opacity`);
    }
    if (layer.blurPx !== undefined && layer.blurPx !== null) {
      checkRange(layer.blurPx, 0, 24, `background.sceneLayers[${idx}].blurPx`);
    }
    if (layer.zIndex !== undefined && layer.zIndex !== null) {
      if (
        typeof layer.zIndex !== "number" ||
        !Number.isInteger(layer.zIndex) ||
        layer.zIndex < -5 ||
        layer.zIndex > 20
      ) {
        fail(
          `background.sceneLayers[${idx}].zIndex must be an integer in [-5, 20]`,
        );
      }
    }
    if (layer.clipPolygon !== undefined) {
      if (!Array.isArray(layer.clipPolygon)) {
        fail(
          `background.sceneLayers[${idx}].clipPolygon must be an array (omit instead of null)`,
        );
      }
      if (
        layer.clipPolygon.length > 0 &&
        (layer.clipPolygon.length < 3 ||
          layer.clipPolygon.length > MAX_SCENE_LAYER_CLIP_POINTS)
      ) {
        fail(
          `background.sceneLayers[${idx}].clipPolygon must contain 3..=${MAX_SCENE_LAYER_CLIP_POINTS} points`,
        );
      }
      for (const [ptIdx, pt] of layer.clipPolygon.entries()) {
        if (!Array.isArray(pt) || pt.length !== 2) {
          fail(
            `background.sceneLayers[${idx}].clipPolygon[${ptIdx}] must be [x, y]`,
          );
        }
        checkRange(
          pt[0],
          -0.2,
          1.2,
          `background.sceneLayers[${idx}].clipPolygon[${ptIdx}][0]`,
        );
        checkRange(
          pt[1],
          -0.2,
          1.2,
          `background.sceneLayers[${idx}].clipPolygon[${ptIdx}][1]`,
        );
      }
    }
    if (layer.blendMode !== undefined) {
      if (
        typeof layer.blendMode !== "string" ||
        !SCENE_LAYER_BLEND_MODES.has(layer.blendMode)
      ) {
        fail(
          `background.sceneLayers[${idx}].blendMode '${layer.blendMode}' is unsupported (omit instead of null)`,
        );
      }
    }
    if (layer.theme !== undefined && layer.theme !== null) {
      if (
        typeof layer.theme !== "string" ||
        !SCENE_LAYER_THEMES.has(layer.theme)
      ) {
        fail(
          `background.sceneLayers[${idx}].theme '${layer.theme}' must be 'dark' or 'light'`,
        );
      }
    }
    if (layer.motion !== undefined && layer.motion !== null) {
      const m = layer.motion;
      if (typeof m !== "object" || Array.isArray(m)) {
        fail(`background.sceneLayers[${idx}].motion must be an object`);
      }
      let motionKind = "none";
      if (m.kind !== undefined) {
        if (
          typeof m.kind !== "string" ||
          !SCENE_LAYER_MOTION_KINDS.has(m.kind)
        ) {
          fail(
            `background.sceneLayers[${idx}].motion.kind '${m.kind}' is unsupported (omit instead of null)`,
          );
        }
        motionKind = m.kind;
      }
      if (m.periodMs !== undefined && m.periodMs !== null) {
        if (
          typeof m.periodMs !== "number" ||
          !Number.isInteger(m.periodMs) ||
          m.periodMs < 500 ||
          m.periodMs > 120_000
        ) {
          fail(
            `background.sceneLayers[${idx}].motion.periodMs must be an integer in [500, 120000]`,
          );
        }
      }
      if (
        m.direction !== undefined &&
        m.direction !== null &&
        m.direction !== 1 &&
        m.direction !== -1
      ) {
        fail(`background.sceneLayers[${idx}].motion.direction must be 1 or -1`);
      }
      const maxAmpDeg = motionKind === "rotate" ? 30 : 180;
      for (const [key, min, max] of [
        ["phase", 0, 1],
        ["restDeg", -360, 360],
        ["amplitudeDeg", 0, maxAmpDeg],
        ["amplitudeX", -1.5, 1.5],
        ["amplitudeY", -1.5, 1.5],
        ["scaleMin", 0.2, 3.0],
        ["scaleMax", 0.2, 3.0],
        ["opacityMin", 0, 1],
        ["opacityMax", 0, 1],
        ["runningSpeedMultiplier", 0.25, 6.0],
        ["runningBoostPerTask", 0, 2.0],
      ]) {
        if (m[key] !== undefined && m[key] !== null) {
          checkRange(
            m[key],
            min,
            max,
            `background.sceneLayers[${idx}].motion.${key}`,
          );
        }
      }
      if (
        typeof m.scaleMin === "number" &&
        typeof m.scaleMax === "number" &&
        m.scaleMin > m.scaleMax
      ) {
        fail(
          `background.sceneLayers[${idx}].motion.scaleMin must not exceed scaleMax`,
        );
      }
      if (
        typeof m.opacityMin === "number" &&
        typeof m.opacityMax === "number" &&
        m.opacityMin > m.opacityMax
      ) {
        fail(
          `background.sceneLayers[${idx}].motion.opacityMin must not exceed opacityMax`,
        );
      }
      if (m.syncGroup !== undefined && m.syncGroup !== null) {
        if (typeof m.syncGroup !== "string") {
          fail(
            `background.sceneLayers[${idx}].motion.syncGroup must be a string`,
          );
        }
        const trimmedGroup = m.syncGroup.trim();
        if (trimmedGroup && !SYNC_GROUP_RE.test(trimmedGroup)) {
          fail(
            `background.sceneLayers[${idx}].motion.syncGroup '${m.syncGroup}' must match [a-zA-Z0-9_-]{1,40}`,
          );
        }
      }
      if (m.reducedMotion !== undefined) {
        if (
          typeof m.reducedMotion !== "string" ||
          !SCENE_LAYER_REDUCED_MODES.has(m.reducedMotion)
        ) {
          fail(
            `background.sceneLayers[${idx}].motion.reducedMotion must be 'freeze' or 'hide' (omit instead of null)`,
          );
        }
      }
    }
  }
}

function validateSceneSandbox(sandbox, sourceDir, fail) {
  if (typeof sandbox !== "object" || Array.isArray(sandbox)) {
    fail("background.sceneSandbox must be an object");
  }
  const entry = validateSafeSceneHtmlRelPath(sandbox.entry, fail);
  if (sandbox.fpsCap !== undefined && sandbox.fpsCap !== null) {
    if (
      typeof sandbox.fpsCap !== "number" ||
      !Number.isInteger(sandbox.fpsCap) ||
      sandbox.fpsCap < 10 ||
      sandbox.fpsCap > 60
    ) {
      fail("background.sceneSandbox.fpsCap must be an integer in [10, 60]");
    }
  }
  if (
    sandbox.speed !== undefined &&
    sandbox.speed !== null &&
    (typeof sandbox.speed !== "number" ||
      !Number.isFinite(sandbox.speed) ||
      sandbox.speed < 0.25 ||
      sandbox.speed > 2.0)
  ) {
    fail("background.sceneSandbox.speed must be between 0.25 and 2.0");
  }
  if (
    sandbox.intensity !== undefined &&
    sandbox.intensity !== null &&
    (typeof sandbox.intensity !== "number" ||
      !Number.isFinite(sandbox.intensity) ||
      sandbox.intensity < 0.1 ||
      sandbox.intensity > 1.0)
  ) {
    fail("background.sceneSandbox.intensity must be between 0.1 and 1.0");
  }
  if (sandbox.pointer !== undefined && typeof sandbox.pointer !== "boolean") {
    fail(
      "background.sceneSandbox.pointer must be a boolean (omit instead of null)",
    );
  }
  if (sandbox.reducedMotion !== undefined) {
    if (
      typeof sandbox.reducedMotion !== "string" ||
      !SCENE_LAYER_REDUCED_MODES.has(sandbox.reducedMotion)
    ) {
      fail(
        "background.sceneSandbox.reducedMotion must be 'freeze' or 'hide' (omit instead of null)",
      );
    }
  }
  const fullPath = path.join(sourceDir, entry);
  if (!fs.existsSync(fullPath)) {
    fail(`missing sceneSandbox entry '${entry}'`);
  }
  const stat = fs.statSync(fullPath);
  if (stat.size > MAX_SCENE_HTML_BYTES) {
    fail(
      `sceneSandbox HTML '${entry}' exceeds 256 KiB (${stat.size} > ${MAX_SCENE_HTML_BYTES})`,
    );
  }
  const html = fs.readFileSync(fullPath, "utf8");
  if (!html.trim()) {
    fail(`sceneSandbox HTML '${entry}' must not be empty`);
  }
  if (html.includes("\0")) {
    fail(`sceneSandbox HTML '${entry}' must not contain NUL bytes`);
  }
  const lower = html.toLowerCase();
  for (const probe of [
    "__tauri__",
    "__tauri_internals__",
    "parent.document",
    "top.document",
    "parent.location",
    "top.location",
  ]) {
    if (lower.includes(probe)) {
      fail(`sceneSandbox HTML '${entry}' contains forbidden probe '${probe}'`);
    }
  }
  const markupOnly = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, "<script></script>")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, "<style></style>");
  if (
    /<(?:base|iframe|frame|frameset|object|embed|applet|portal|form)(?:[\s/>]|$)/i.test(
      markupOnly,
    )
  ) {
    fail(`sceneSandbox HTML '${entry}' contains a forbidden HTML element`);
  }
  if (/<meta\b[^>]*\bhttp-equiv\b/i.test(markupOnly)) {
    fail(`sceneSandbox HTML '${entry}' must not declare <meta http-equiv>`);
  }
  return entry;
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
  if (manifest.background?.motion) {
    const motion = manifest.background.motion;
    const motionKinds = [
      "none",
      "aurora",
      "particles",
      "petals",
      "grid",
      "ripples",
      "snow",
      "aquarium",
      "windmill",
    ];
    if (!motionKinds.includes(motion.kind)) {
      fail(`unsupported background.motion.kind '${motion.kind}'`);
    }
    if (
      motion.intensity !== undefined &&
      motion.intensity !== null &&
      (motion.intensity < 0.1 || motion.intensity > 1.0)
    ) {
      fail("background.motion.intensity must be between 0.1 and 1.0");
    }
    if (
      motion.speed !== undefined &&
      motion.speed !== null &&
      (motion.speed < 0.25 || motion.speed > 2.0)
    ) {
      fail("background.motion.speed must be between 0.25 and 2.0");
    }
  }
  if (manifest.background?.sceneEffects) {
    const sceneEffects = manifest.background.sceneEffects;
    if (!Array.isArray(sceneEffects) || sceneEffects.length > 24) {
      fail("background.sceneEffects must be an array with at most 24 items");
    }
    const effectKinds = [
      "flicker",
      "smoke",
      "twinkle",
      "glow",
      "beam",
      "shimmer",
    ];
    for (const [idx, eff] of sceneEffects.entries()) {
      if (!effectKinds.includes(eff.kind)) {
        fail(`unsupported background.sceneEffects[${idx}].kind '${eff.kind}'`);
      }
      if (typeof eff.x !== "number" || eff.x < 0 || eff.x > 1) {
        fail(`background.sceneEffects[${idx}].x must be within 0..=1`);
      }
      if (typeof eff.y !== "number" || eff.y < 0 || eff.y > 1) {
        fail(`background.sceneEffects[${idx}].y must be within 0..=1`);
      }
      if (
        eff.size !== undefined &&
        eff.size !== null &&
        (eff.size < 0.01 || eff.size > 0.5)
      ) {
        fail(`background.sceneEffects[${idx}].size must be within 0.01..=0.5`);
      }
      if (
        eff.intensity !== undefined &&
        eff.intensity !== null &&
        (eff.intensity < 0.1 || eff.intensity > 1.0)
      ) {
        fail(
          `background.sceneEffects[${idx}].intensity must be within 0.1..=1.0`,
        );
      }
      if (
        eff.speed !== undefined &&
        eff.speed !== null &&
        (eff.speed < 0.25 || eff.speed > 2.0)
      ) {
        fail(`background.sceneEffects[${idx}].speed must be within 0.25..=2.0`);
      }
      if (
        eff.angleDeg !== undefined &&
        eff.angleDeg !== null &&
        (eff.angleDeg < -180 || eff.angleDeg > 180)
      ) {
        fail(
          `background.sceneEffects[${idx}].angleDeg must be within -180..=180`,
        );
      }
      if (
        eff.color !== undefined &&
        eff.color !== null &&
        !/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(
          String(eff.color).trim(),
        )
      ) {
        fail(
          `background.sceneEffects[${idx}].color '${eff.color}' must be a valid hex color`,
        );
      }
    }
  }
  if (
    manifest.background?.sceneAspectRatio !== undefined &&
    manifest.background?.sceneAspectRatio !== null &&
    (typeof manifest.background.sceneAspectRatio !== "number" ||
      manifest.background.sceneAspectRatio < 0.25 ||
      manifest.background.sceneAspectRatio > 8.0)
  ) {
    fail("background.sceneAspectRatio must be between 0.25 and 8.0");
  }
  if (
    manifest.background?.composerOpacity !== undefined &&
    manifest.background?.composerOpacity !== null &&
    (typeof manifest.background.composerOpacity !== "number" ||
      manifest.background.composerOpacity < 0.25 ||
      manifest.background.composerOpacity > 1.0)
  ) {
    fail("background.composerOpacity must be between 0.25 and 1.0");
  }
  if (
    manifest.background?.composerBlurPx !== undefined &&
    manifest.background?.composerBlurPx !== null &&
    (typeof manifest.background.composerBlurPx !== "number" ||
      manifest.background.composerBlurPx < 0 ||
      manifest.background.composerBlurPx > 24)
  ) {
    fail("background.composerBlurPx must be between 0 and 24");
  }
  if (manifest.effects) {
    const runningEffects = [
      "spinner",
      "pulse",
      "orbit",
      "wave",
      "beam",
      "sparkle",
    ];
    const dockStyles = ["default", "pill", "indicator", "glow", "floating"];
    const folderStyles = ["default", "tinted", "badge", "minimal"];
    const projectRunningEffects = [
      "pulse",
      "bar",
      "shimmer",
      "border",
      "aurora",
      "minimal",
    ];
    const composerStyles = [
      "default",
      "glass",
      "pill",
      "minimal",
      "bordered",
      "floating",
    ];
    const composerEffects = [
      "none",
      "glow",
      "borderFlow",
      "shimmer",
      "aurora",
      "pulse",
    ];
    const effects = manifest.effects;
    if (
      effects.runningEffect &&
      !runningEffects.includes(effects.runningEffect)
    ) {
      fail(`unsupported effects.runningEffect '${effects.runningEffect}'`);
    }
    if (effects.dockStyle && !dockStyles.includes(effects.dockStyle)) {
      fail(`unsupported effects.dockStyle '${effects.dockStyle}'`);
    }
    if (effects.folderStyle && !folderStyles.includes(effects.folderStyle)) {
      fail(`unsupported effects.folderStyle '${effects.folderStyle}'`);
    }
    if (
      effects.projectRunningEffect &&
      !projectRunningEffects.includes(effects.projectRunningEffect)
    ) {
      fail(
        `unsupported effects.projectRunningEffect '${effects.projectRunningEffect}'`,
      );
    }
    if (
      effects.composerStyle &&
      !composerStyles.includes(effects.composerStyle)
    ) {
      fail(`unsupported effects.composerStyle '${effects.composerStyle}'`);
    }
    if (
      effects.composerEffect &&
      !composerEffects.includes(effects.composerEffect)
    ) {
      fail(`unsupported effects.composerEffect '${effects.composerEffect}'`);
    }
  }
  const referenced = new Set();
  if (manifest.background) {
    for (const layerName of ["app", "sidebar", "conversation"]) {
      const layer = manifest.background[layerName];
      if (!layer) continue;
      if (!/\.(png|jpe?g|webp|avif|gif|webm|mp4)$/i.test(layer.asset))
        fail(`background.${layerName} must be raster image or local video`);
      if (!layer.asset.startsWith("assets/"))
        fail(`background.${layerName} must be under assets/`);
      referenced.add(layer.asset);
      if (layer.posterAsset) {
        if (!/\.(png|jpe?g|webp|avif|gif)$/i.test(layer.posterAsset))
          fail(`background.${layerName}.posterAsset must be raster image`);
        if (!layer.posterAsset.startsWith("assets/"))
          fail(`background.${layerName}.posterAsset must be under assets/`);
        referenced.add(layer.posterAsset);
      }
    }
    if (manifest.background.sceneLayers !== undefined) {
      validateSceneLayers(manifest.background.sceneLayers, referenced, fail);
    }
  }
  let sceneHtmlEntry = null;
  if (
    manifest.background?.sceneSandbox !== undefined &&
    manifest.background?.sceneSandbox !== null
  ) {
    sceneHtmlEntry = validateSceneSandbox(
      manifest.background.sceneSandbox,
      sourceDir,
      fail,
    );
  }
  for (const font of manifest.fonts ?? []) {
    if (font?.asset) {
      if (
        !/\.(woff2|ttf|otf)$/i.test(font.asset) ||
        !font.asset.startsWith("assets/")
      ) {
        fail(`font asset has invalid path '${font.asset}'`);
      }
      referenced.add(font.asset);
    }
  }
  for (const [slot, iconPath] of Object.entries(manifest.icons ?? {})) {
    if (
      !/\.(svg|png|webp|gif)$/i.test(iconPath) ||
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
    const maxBytes = /\.(webm|mp4)$/i.test(rel)
      ? 15 * 1024 * 1024
      : /\.(woff2|ttf|otf)$/i.test(rel)
        ? 10 * 1024 * 1024
        : /\.svg$/i.test(rel)
          ? 512 * 1024
          : 8 * 1024 * 1024;
    if (stat.size > maxBytes) fail(`asset '${rel}' is too large`);
  }
  let customCssPath = null;
  if (manifest.customCssPath) {
    customCssPath = validateSafeCssRelPath(
      manifest.customCssPath,
      "customCssPath",
      fail,
    );
    const cssPath = path.join(sourceDir, customCssPath);
    if (!fs.existsSync(cssPath)) fail(`missing custom CSS '${customCssPath}'`);
    const stat = fs.statSync(cssPath);
    if (stat.size > 512 * 1024) fail("custom.css exceeds 512 KiB");
    const css = fs.readFileSync(cssPath, "utf8");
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
  let effectsCssPath = null;
  if (manifest.effectsCssPath) {
    effectsCssPath = validateSafeCssRelPath(
      manifest.effectsCssPath,
      "effectsCssPath",
      fail,
    );
    if (
      customCssPath &&
      customCssPath.toLowerCase() === effectsCssPath.toLowerCase()
    ) {
      fail(
        "effectsCssPath must reference a distinct file from customCssPath (case-insensitive)",
      );
    }
    const cssPath = path.join(sourceDir, effectsCssPath);
    if (!fs.existsSync(cssPath))
      fail(`missing effects CSS '${effectsCssPath}'`);
    const stat = fs.statSync(cssPath);
    if (stat.size > MAX_EFFECTS_CSS_BYTES) {
      fail(
        `effects CSS '${effectsCssPath}' exceeds 64 KiB (${stat.size} > ${MAX_EFFECTS_CSS_BYTES})`,
      );
    }
    const css = fs.readFileSync(cssPath, "utf8");
    if (css.includes("\0")) {
      fail(`effects CSS '${effectsCssPath}' must not contain NUL bytes`);
    }
    if (css.includes("\\")) {
      fail(`effects CSS '${effectsCssPath}' must not contain backslashes`);
    }
    for (const forbidden of [
      "@import",
      "http://",
      "https://",
      "expression(",
      "</style",
      "javascript:",
      "vbscript:",
    ]) {
      if (css.toLowerCase().includes(forbidden)) {
        fail(
          `effects CSS '${effectsCssPath}' contains forbidden '${forbidden}'`,
        );
      }
    }
  }
  // Ensure no unreferenced stray or disallowed files sneak into the archive.
  const files = listFiles(sourceDir);
  if (files.length > 128) fail("too many files in package");
  for (const rel of files) {
    if (
      rel === "manifest.json" ||
      rel === customCssPath ||
      rel === effectsCssPath ||
      rel === sceneHtmlEntry ||
      ROOT_PREVIEW_RE.test(rel)
    ) {
      continue;
    }
    if (rel.startsWith("assets/") && ALLOWED_ASSET_EXT_RE.test(rel)) {
      continue;
    }
    fail(`disallowed or undeclared file '${rel}' in skin source directory`);
  }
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
    gif: "image/gif",
    webm: "video/webm",
    mp4: "video/mp4",
    svg: "image/svg+xml",
    woff2: "font/woff2",
    ttf: "font/ttf",
    otf: "font/otf",
    css: "text/css",
    html: "text/html",
    json: "application/json",
  };
  return table[ext] ?? "application/octet-stream";
}

// ---------------------------------------------------------------------------
// Build pipeline
// ---------------------------------------------------------------------------

/**
 * Optional per-skin cover wallpaper resolution overrides (default 800x500).
 * Live-motion showcase skins render sharper wallpapers so large windows do not upscale.
 */
const WALLPAPER_SIZES = {
  "winter-snow": [1280, 800],
};

function isCuratedWallpaperAsset(relPath) {
  return /\.(webp|jpe?g|avif|webm|mp4)$/i.test(relPath);
}

function hasValidPngHeader(filePath) {
  if (!fs.existsSync(filePath)) return false;
  const buf = fs.readFileSync(filePath);
  return (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  );
}

function ensureGeneratedAssets(skinId, manifest, sourceDir) {
  const painter = PAINTERS[skinId];
  if (manifest.background) {
    for (const layerName of ["app", "sidebar", "conversation"]) {
      const layer = manifest.background[layerName];
      if (!layer) continue;
      const outPath = path.join(sourceDir, layer.asset);
      if (isCuratedWallpaperAsset(layer.asset) && fs.existsSync(outPath)) {
        continue;
      }
      if (!painter)
        throw new Error(
          `[${skinId}] no procedural painter for background layer`,
        );
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      const isTile = layer.fit === "tile";
      const [coverW, coverH] = WALLPAPER_SIZES[skinId] ?? [800, 500];
      const width = isTile ? 192 : coverW;
      const height = isTile ? 192 : coverH;
      const canvas = painter(width, height);
      fs.writeFileSync(outPath, encodePng(width, height, canvas.rgb));
    }
  }
}

function writePreview(skinId, manifest) {
  const previewPath = path.join(PREVIEWS_DIR, `${skinId}.png`);
  const appAsset = manifest.background?.app?.asset;
  if (
    appAsset &&
    isCuratedWallpaperAsset(appAsset) &&
    hasValidPngHeader(previewPath)
  ) {
    return;
  }
  const width = 480;
  const height = 300;
  const painter = PAINTERS[skinId];
  const canvas =
    manifest.background && painter
      ? painter(width, height)
      : paintGenericPreview(width, height, manifest.previewSwatches);
  canvas.overlaySwatchBar(manifest.previewSwatches);
  fs.mkdirSync(PREVIEWS_DIR, { recursive: true });
  fs.writeFileSync(previewPath, encodePng(width, height, canvas.rgb));
}

const MOCK_INLINE_ASSET_THRESHOLD_BYTES = 48 * 1024;
const MOCK_THUMBNAIL_WIDTH = 320;
const MOCK_THUMBNAIL_HEIGHT = 180;
const MOCK_THUMBNAIL_MAX_BYTES = 12 * 1024;

function isRasterImagePath(relPath) {
  return /\.(png|jpe?g|webp|avif)$/i.test(relPath);
}

/**
 * Downscales large wallpaper assets into compact 320x180 WebP thumbnails (<= 12 KiB)
 * strictly for `marketplace/mock-catalog.json`, while `.braid-skin` packages retain
 * full-resolution HD WebP assets.
 */
function buildMockThumbnailsWithPython(items) {
  if (items.length === 0) return new Map();
  const script = [
    "import base64, io, json, sys",
    "from PIL import Image",
    "req = json.loads(sys.stdin.read())",
    "out = {}",
    "for item in req:",
    "    im = Image.open(item['path']).convert('RGB').resize((item['w'], item['h']), Image.Resampling.LANCZOS)",
    "    chosen = None",
    "    for q in (68, 58, 48, 38, 28):",
    "        buf = io.BytesIO()",
    "        im.save(buf, format='WEBP', quality=q, method=6)",
    "        data = buf.getvalue()",
    "        chosen = data",
    "        if len(data) <= item['maxBytes']:",
    "            break",
    "    out[item['key']] = {",
    "        'mimeType': 'image/webp',",
    "        'dataBase64': base64.b64encode(chosen).decode('ascii'),",
    "        'size': len(chosen),",
    "    }",
    "sys.stdout.write(json.dumps(out))",
  ].join("\n");
  try {
    const stdout = execFileSync("python3", ["-c", script], {
      input: JSON.stringify(items),
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return new Map(Object.entries(JSON.parse(stdout)));
  } catch {
    return null;
  }
}

function buildFallbackMockThumbnail(manifest) {
  const width = 240;
  const height = 135;
  const canvas = paintGenericPreview(width, height, manifest.previewSwatches);
  const png = encodePng(width, height, canvas.rgb);
  return {
    mimeType: "image/png",
    dataBase64: png.toString("base64"),
    size: png.length,
  };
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
  const preparedMockSkins = [];
  const thumbnailRequests = [];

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
      minAppVersion: resolveMinAppVersion(skinId, manifest),
    };
    registryEntries.push(entry);

    const customCssPath = manifest.customCssPath?.trim() || null;
    const effectsCssPath = manifest.effectsCssPath?.trim() || null;
    const sceneHtmlPath =
      manifest.background?.sceneSandbox?.entry?.trim() || null;
    let customCss = null;
    let effectsCss = null;
    let sceneHtml = null;
    const rawAssets = [];
    for (const rel of files) {
      if (
        rel === "manifest.json" ||
        rel === customCssPath ||
        rel === effectsCssPath ||
        rel === sceneHtmlPath
      ) {
        continue;
      }
      const fullPath = path.join(sourceDir, rel);
      // Use a small local clip for mock playback without inlining the HD video.
      const mockClip = path.join(PREVIEWS_DIR, `${skinId}${path.extname(rel)}`);
      const useClip =
        rel === manifest.background?.app?.asset &&
        /\.(webm|mp4)$/i.test(rel) &&
        fs.existsSync(mockClip);
      const data = fs.readFileSync(useClip ? mockClip : fullPath);
      const thumbKey = `${skinId}:${rel}`;
      // Only downscale large opaque backdrop wallpapers; keep transparent sceneLayers
      // sprites and SVGs lossless in mock-catalog.json.
      if (
        rel.startsWith("assets/backgrounds/") &&
        isRasterImagePath(rel) &&
        data.length > MOCK_INLINE_ASSET_THRESHOLD_BYTES
      ) {
        thumbnailRequests.push({
          key: thumbKey,
          path: fullPath,
          w: MOCK_THUMBNAIL_WIDTH,
          h: MOCK_THUMBNAIL_HEIGHT,
          maxBytes: MOCK_THUMBNAIL_MAX_BYTES,
        });
        rawAssets.push({ rel, thumbKey, data: null });
      } else {
        rawAssets.push({ rel, thumbKey: null, data });
      }
    }
    if (customCssPath) {
      customCss = fs.readFileSync(path.join(sourceDir, customCssPath), "utf8");
    }
    if (effectsCssPath) {
      effectsCss = fs.readFileSync(
        path.join(sourceDir, effectsCssPath),
        "utf8",
      );
    }
    if (sceneHtmlPath) {
      sceneHtml = fs.readFileSync(path.join(sourceDir, sceneHtmlPath), "utf8");
    }
    preparedMockSkins.push({
      entry: {
        ...entry,
        // Mock store cards use crisp swatches instead of a remote <img> request.
        previewImageUrl: null,
      },
      manifest,
      customCss,
      effectsCss,
      sceneHtml,
      rawAssets,
    });
    console.log(
      `built ${skinId.padEnd(18)} v${manifest.version.padEnd(6)} ${(archive.length / 1024).toFixed(1).padStart(7)} KiB  ${sha256.slice(0, 12)}…  (${files.length} files)`,
    );
  }

  const generatedThumbs = buildMockThumbnailsWithPython(thumbnailRequests);
  const mockSkins = preparedMockSkins.map(
    ({ entry, manifest, customCss, effectsCss, sceneHtml, rawAssets }) => {
      const assets = rawAssets.map(({ rel, thumbKey, data }) => {
        if (thumbKey) {
          const thumb =
            generatedThumbs?.get(thumbKey) ??
            buildFallbackMockThumbnail(manifest);
          return {
            relativePath: rel,
            mimeType: thumb.mimeType,
            dataBase64: thumb.dataBase64,
            size: thumb.size,
          };
        }
        return {
          relativePath: rel,
          mimeType: mimeForPath(rel),
          dataBase64: data.toString("base64"),
          size: data.length,
        };
      });
      return {
        entry,
        manifest,
        customCss,
        ...(effectsCss !== null ? { effectsCss } : {}),
        ...(sceneHtml !== null ? { sceneHtml } : {}),
        assets,
      };
    },
  );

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
  const mockCatalogJson = `${JSON.stringify(mockCatalog)}\n`;
  fs.writeFileSync(MOCK_CATALOG_PATH, mockCatalogJson);

  const totalBytes = registryEntries.reduce(
    (sum, entry) => sum + (entry.sizeBytes ?? 0),
    0,
  );
  const mockCatalogBytes = Buffer.byteLength(mockCatalogJson, "utf8");
  const MAX_MOCK_CATALOG_BYTES = 2 * 1024 * 1024;
  console.log(
    `\nMarketplace ready: ${registryEntries.length} skins, ${(totalBytes / 1024).toFixed(1)} KiB packages, ${(mockCatalogBytes / 1024).toFixed(1)} KiB mock-catalog.json (${thumbnailRequests.length} downscaled thumbnails).`,
  );
  if (mockCatalogBytes > MAX_MOCK_CATALOG_BYTES) {
    throw new Error(
      `marketplace/mock-catalog.json exceeds 2 MiB ceiling (${mockCatalogBytes} > ${MAX_MOCK_CATALOG_BYTES} bytes)`,
    );
  }
}

main();
