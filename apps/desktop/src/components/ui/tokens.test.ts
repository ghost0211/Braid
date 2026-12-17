import { describe, expect, test } from "vitest";

async function readLocalText(relativePath: string): Promise<string> {
  const modName = "node:fs";
  const fsMod = (await import(/* @vite-ignore */ modName)) as {
    readFileSync(url: URL, encoding: string): string;
  };
  return fsMod.readFileSync(new URL(relativePath, import.meta.url), "utf8");
}

function parseHexRgb(hex: string): [number, number, number] {
  const clean = hex.trim().replace(/^#/, "");
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

function relativeLuminance(rgb: readonly [number, number, number]): number {
  const linearize = (channel: number) => {
    const c = channel / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const [r, g, b] = rgb.map(linearize);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(
  fg: readonly [number, number, number],
  bg: readonly [number, number, number],
): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function compositeRgbaOverHex(
  rgba: string,
  bgHex: string,
): [number, number, number] {
  const match =
    /rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([0-9.]+)\s*\)/.exec(rgba);
  if (!match) {
    throw new Error(`Expected rgba() color, received: ${rgba}`);
  }
  const fg = [Number(match[1]), Number(match[2]), Number(match[3])] as const;
  const alpha = Number(match[4]);
  const bg = parseHexRgb(bgHex);
  return [
    Math.round(fg[0] * alpha + bg[0] * (1 - alpha)),
    Math.round(fg[1] * alpha + bg[1] * (1 - alpha)),
    Math.round(fg[2] * alpha + bg[2] * (1 - alpha)),
  ];
}

function parseBlockTokens(block: string): Record<string, string> {
  const tokens: Record<string, string> = {};
  for (const match of block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) {
    tokens[match[1]] = match[2].trim();
  }
  return tokens;
}

function parseThemes(css: string) {
  const darkMatch = /:root,\s*:root\[data-theme="dark"\]\s*\{([\s\S]*?)\}/.exec(
    css,
  );
  const lightMatch = /:root\[data-theme="light"\]\s*\{([\s\S]*?)\}/.exec(css);
  return {
    dark: darkMatch ? parseBlockTokens(darkMatch[1]) : {},
    light: lightMatch ? parseBlockTokens(lightMatch[1]) : {},
  };
}

describe("Design system tokens, WCAG AA contrast, reduced motion, and breakpoints", () => {
  test("tokens.css defines complete typography, control height, pill radius, and duration scales", async () => {
    const css = await readLocalText("../../styles/tokens.css");
    const { dark } = parseThemes(css);

    expect(dark["--text-xs"]).toBe("11px");
    expect(dark["--text-sm"]).toBe("12px");
    expect(dark["--text-base"]).toBe("13px");
    expect(dark["--text-md"]).toBe("14px");
    expect(dark["--text-lg"]).toBe("16px");
    expect(dark["--text-xl"]).toBe("18px");
    expect(dark["--text-2xl"]).toBe("22px");

    expect(dark["--control-h-sm"]).toBe("26px");
    expect(dark["--control-h-md"]).toBe("32px");
    expect(dark["--control-h-lg"]).toBe("36px");

    expect(dark["--radius-pill"]).toBe("999px");

    expect(dark["--duration-fast"]).toBe("120ms");
    expect(dark["--duration-standard"]).toBe("180ms");
    expect(dark["--duration-slow"]).toBe("280ms");
    expect(dark["--duration-spin"]).toBe("900ms");
  });

  test("dark and light --text-tertiary and approval pills meet WCAG AA (>= 4.5:1)", async () => {
    const css = await readLocalText("../../styles/tokens.css");
    const themes = parseThemes(css);

    const surfaces = [
      "--bg-app",
      "--bg-panel",
      "--bg-elevated",
      "--bg-subtle",
      "--bg-hover",
      "--bg-selected",
    ] as const;

    for (const themeName of ["dark", "light"] as const) {
      const palette = themes[themeName];
      const tertiary = parseHexRgb(palette["--text-tertiary"]);
      for (const bgKey of surfaces) {
        const ratio = contrastRatio(tertiary, parseHexRgb(palette[bgKey]));
        expect(
          ratio,
          `${themeName} --text-tertiary (${palette["--text-tertiary"]}) on ${bgKey} (${palette[bgKey]}) = ${ratio.toFixed(2)}:1`,
        ).toBeGreaterThanOrEqual(4.5);
      }

      const approvalText = parseHexRgb(palette["--status-approval-text"]);
      for (const bgKey of [
        "--bg-app",
        "--bg-panel",
        "--bg-selected",
      ] as const) {
        const directRatio = contrastRatio(
          approvalText,
          parseHexRgb(palette[bgKey]),
        );
        expect(
          directRatio,
          `${themeName} --status-approval-text on ${bgKey} = ${directRatio.toFixed(2)}:1`,
        ).toBeGreaterThanOrEqual(4.5);

        const pillBg = compositeRgbaOverHex(
          palette["--status-approval-bg"],
          palette[bgKey],
        );
        const pillRatio = contrastRatio(approvalText, pillBg);
        expect(
          pillRatio,
          `${themeName} approval pill text on ${bgKey} tint = ${pillRatio.toFixed(2)}:1`,
        ).toBeGreaterThanOrEqual(4.5);
      }

      const hoverPillBg = compositeRgbaOverHex(
        palette["--status-approval-bg-hover"],
        palette["--bg-app"],
      );
      expect(contrastRatio(approvalText, hoverPillBg)).toBeGreaterThanOrEqual(
        4.5,
      );
    }
  });

  test("prefers-reduced-motion degrades duration tokens, transitions, and spinners", async () => {
    const tokensCss = await readLocalText("../../styles/tokens.css");
    const uiCss = await readLocalText("../../styles/ui.css");
    const shellCss = await readLocalText("../../styles/shell.css");

    expect(tokensCss).toMatch(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*--duration-fast:\s*0ms[\s\S]*--duration-spin:\s*0ms/,
    );
    expect(uiCss).toMatch(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*transition-duration:\s*var\(--duration-fast\)[\s\S]*animation:\s*none/,
    );
    expect(shellCss).toMatch(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*animation:\s*none/,
    );
  });

  test("shell.css removes dead <720px breakpoints and aligns with desktop minWidth 720px", async () => {
    const shellCss = await readLocalText("../../styles/shell.css");
    const mediaQueries = [...shellCss.matchAll(/@media\s*\(([^)]+)\)/g)].map(
      (match) => match[1],
    );

    for (const query of mediaQueries) {
      const ltMatch = /(?:width\s*<|max-width:\s*)(\d+)px/.exec(query);
      if (ltMatch) {
        expect(
          Number(ltMatch[1]),
          `dead breakpoint found in shell.css: @media (${query})`,
        ).toBeGreaterThanOrEqual(720);
      }
    }

    expect(shellCss).toContain("@media (width < 960px)");
    expect(shellCss).toContain("@media (width < 1180px)");
    expect(shellCss).toContain("@media (width >= 1440px)");
  });

  test("ui.css stacks menus and popovers above dialog modals", async () => {
    const uiCss = await readLocalText("../../styles/ui.css");
    const readZ = (selector: string) => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const match = uiCss.match(
        new RegExp(`${escaped}[^{]*\\{[^}]*z-index:\\s*(\\d+)`, "m"),
      );
      expect(match, `missing z-index for ${selector}`).not.toBeNull();
      return Number(match?.[1]);
    };

    const overlayZ = readZ(".ui-overlay");
    const dialogZ = readZ(".ui-dialog");
    const menuZ = readZ(".ui-menu,\n.ui-popover");
    const toastZ = readZ(".ui-toast-viewport");
    const tooltipZ = readZ(".ui-tooltip");

    expect(dialogZ).toBeGreaterThan(overlayZ);
    expect(menuZ).toBeGreaterThan(dialogZ);
    expect(toastZ).toBeGreaterThan(menuZ);
    expect(tooltipZ).toBeGreaterThan(toastZ);
  });
});
