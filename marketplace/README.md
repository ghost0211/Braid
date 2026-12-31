# Braid Skin Marketplace

Official static catalog consumed by Braid's online community skin store
(`Settings -> Appearance -> Discover Skins`).

- Official registry URL:
  `https://raw.githubusercontent.com/ghost0211/Braid/main/marketplace/registry.json`
- Package downloads:
  `https://raw.githubusercontent.com/ghost0211/Braid/main/marketplace/packages/<id>-<version>.braid-skin`
- Preview images:
  `https://raw.githubusercontent.com/ghost0211/Braid/main/marketplace/previews/<id>.png`

## Curated skins

| ID | Style | Polarity | Highlights |
|---|---|---|---|
| `midnight-sakura` | Soft plum night with sakura glow | Dark | Sakura wallpaper, frosted glass, blossom emblem |
| `solar-paper` | Warm archival daylight / editorial ink | Light | Serif typography stack, high-contrast ink |
| `cyber-glyphs` | Geometric navy neon | Dark + Light | Hex icon slots, bold cyan strokes |
| `evergreen-mist` | Misty pine forest with light shafts | Dark + Light | Forest wallpaper, frosted glass, botanical icons |
| `terracotta-dusk` | Warm desert dunes at sunset | Dark + Light | Dune wallpaper, rounded editorial surfaces |
| `ink-wash` | Rice paper and sumi ink | Dark + Light | Ink-mountain wallpaper, seal icons, serif typography, controlled `custom.css` |
| `neon-arcade` | Synthwave arcade night | Dark | Neon grid wallpaper, pixel invader emblem, vivid cyan/magenta |
| `ocean-abyss` | Deep sea with caustic light rays | Dark + Light | Ocean wallpaper, glass panels, calm code colors |
| `espresso-latte` | Cozy café linen | Dark + Light | Tiling woven texture, caramel accents, coffee-cup emblem |
| `starlight-idol` | Anime concert stage with spotlight beams | Dark + Light | Sparkling stage wallpaper, idol star/mic/send icons, frosted glass |
| `haru-academy` | Anime after-school classroom window | Dark + Light | Sky/window and cherry-blossom wallpaper, ribbon/book icons |
| `prism-wish` | Magical-girl pastel dream sky | Dark + Light | Crescent moon, magic circle and rainbow-arc wallpaper, wand/heart icons |
| `mecha-hangar` | Mecha anime industrial hangar | Dark | HUD reticle, hazard stripes and mecha silhouette wallpaper, angular radii |
| `summer-matsuri` | Anime night festival fireworks | Dark | Firework bursts, paper lantern garland and stall silhouettes, fan/lantern icons |
| `manga-panel` | Monochrome manga paper screentone | Light | Halftone screentone, speed lines and cinnabar disc wallpaper, ink comic icons |
| `alpine-dawn` | Snow-capped alpine peaks at sunrise | Dark + Light | Layered snowy mountain/lake wallpaper, mountain/sunrise icons, snow particles |
| `autumn-woods` | Maple forest lake in autumn light | Dark + Light | Warm foliage canopy and lake reflection wallpaper, maple/send icons, falling leaves |
| `lavender-breeze` | Rolling lavender fields with windmill | Dark + Light | Perspective lavender rows and windmill wallpaper, sprig/butterfly icons, floating pollen |
| `aurora-tundra` | Aurora curtains over frozen tundra | Dark | Wavy aurora curtains, snowy pines and ice-lake reflection, `aurora` motion |
| `rain-city` | Rain-slicked neon metropolis at night | Dark | Lit skyline, neon signs, wet-street reflections and animated falling rain/splash sandbox scene |
| `old-town-water` | Canal old town with stone bridge | Dark + Light | Whitewashed houses, arched bridge, willows and lantern reflections, folder eave slots |
| `parisian-morning` | Cream-stone boulevard at morning | Dark + Light | Haussmann facades, café awning, plane trees and streetlamp, one-light/dark syntax |
| `harbor-dusk` | Pastel hillside harbor at sunset | Dark + Light | Sunset sea shimmer, pastel houses, striped lighthouse and sailboats, `ripples` motion |
| `bauhaus-grid` | Bauhaus primary-color poster on a modular grid | Dark + Light | Red/yellow/blue circle-square-triangle composition, square-cornered UI, geometric folder slots, `grid` motion |
| `art-deco-noir` | 1920s black lacquer and gold | Dark | Gilded sunburst, stepped skyscraper silhouettes, chevron frieze and corner fans, `particles` gold dust |
| `memphis-pop` | 80s Memphis design pop | Light | Candy pastel shapes, squiggles, zig-zags, dot grids and confetti, bubbly radii, `sparkle` running effect |
| `dunhuang-mural` | Mogao cave fresco in mineral pigments | Dark + Light | Lotus caisson roundel, apsara ribbons, auspicious clouds and lozenge borders, `petals` motion |
| `blueprint-draft` | Engineering cyanotype drawing | Dark + Light | Drafting grid, gear schematic with dimension lines, isometric sketch and title block, `grid` motion |
| `amber-crt` | Vintage amber-phosphor terminal | Dark | Scanlines, curved bezel, faux TUI window and glowing cursor, monospace UI, custom `statusRunning` icon |
| `steampunk-brass` | Victorian brass engine room | Dark | Interlocking gears, riveted copper pipes, pressure gauge and steam, serif typography |
| `cosmic-nebula` | Deep-space nebula observatory | Dark | fBm nebula clouds, starfield, comet and ringed gas giant, violet glass panels |
| `winter-snow` | Blue-hour winter valley with live snowfall | Dark + Light | Snow-laden pines, warm-lit cabin and moonlit drifts; native `snow` motion (3-layer parallax snowfall), folder/running snow icons |
| `windmill-coast` | Sunlit coastal windmill and poppy meadow | Dark + Light | Turning sails, slow clouds, sea glints, swaying grass, shifting sunlight and a static poster |
| `coral-aquarium` | Sunlit tropical reef aquarium | Dark + Light | Live pointer-responsive shoals, luminous jellyfish, a visiting sea turtle and drifting bubbles. Older clients show the static reef. |

## Layout

```
marketplace/
├─ registry.json            # Generated static catalog (schemaVersion: 1)
├─ mock-catalog.json        # Generated catalog + inlined assets for desktop mock API
├─ previews/<id>.png        # Generated cards used by registry previewImageUrl
├─ packages/<id>-<version>.braid-skin
└─ sources/<id>/
   ├─ manifest.json         # Canonical source manifest (schemaVersion: 1)
   ├─ custom.css            # Optional controlled CSS (disabled by default in app)
   └─ assets/...            # Wallpapers and SVG icon slots
```

## Rebuild

The builder keeps curated wallpapers and their PNG previews intact. For a
video wallpaper, add a short downscaled clip at `previews/<id>.webm` or
`previews/<id>.mp4` with the same extension as the original to keep the mock
catalog small. The installable package always uses the full video.

Rebuild the archives, registry and mock catalog with

```bash
node scripts/build-skin-marketplace.mjs
```

To publish the same catalog from a fork or mirror, override the base URL used in
`downloadUrl` / `previewImageUrl`:

```bash
BRAID_SKINS_BASE_URL=https://raw.githubusercontent.com/<owner>/<repo>/main/marketplace \
  node scripts/build-skin-marketplace.mjs
```

The build script validates token allowlists, WCAG AA contrast pairs
(`>= 4.5:1`), Shiki theme names, asset references, and size limits before
writing archives. `cargo test -p braid-core --lib bundled_marketplace_registry_installs_all_real_packages_end_to_end`
then serves the generated catalog over loopback HTTP, verifies every SHA-256
checksum, and installs all packages through the Rust skin engine (SVG
sanitization, token/CSS validation, and asset reading included).
