import type { RemoteSkinEntry, SkinSummary } from "@braid/protocol-ts";
import type { MessageKey } from "../../i18n";
import { type SkinUserTagsMap, skinTagKey } from "../../stores/skin-tags";

/** Canonical style category tag keys, ordered for primary display in tag filter bars. */
export const STYLE_TAG_ORDER = [
  "hd",
  "anime",
  "nature",
  "city",
  "art",
  "retro",
  "cyber",
  "minimal",
] as const;

/** Feature/polarity tags already surfaced as primary capability filters in Discover. */
export const CAPABILITY_TAG_KEYS = new Set([
  "dark",
  "light",
  "animated",
  "motion",
  "dynamic",
  "background",
  "wallpaper",
  "glass",
  "icons",
  "icon",
  "fonts",
  "font",
]);

/** Source-level tags omitted from installed tag facets (already covered by All / Built-in / Custom). */
const SOURCE_ONLY_TAG_KEYS = new Set(["builtin", "custom"]);

/** Canonical tag keys that have dedicated bilingual labels in i18n (`skins.tag.<key>`). */
const LOCALIZED_TAG_KEYS = new Set<string>([
  "hd",
  "anime",
  "nature",
  "city",
  "art",
  "retro",
  "cyber",
  "minimal",
  "dark",
  "light",
  "animated",
  "background",
  "glass",
  "icons",
  "fonts",
  "pastel",
  "warm",
  "arctic",
  "indigo",
  "petals",
  "grid",
  "ripples",
  "snow",
  "autumn",
  "floral",
  "aurora",
  "rain",
  "water",
  "elegant",
  "ocean",
  "geometric",
  "luxury",
  "playful",
  "oriental",
  "technical",
  "vintage",
  "space",
]);

/** Quick preset personal tag i18n keys suggested inside the Installed Skin Tag Editor dialog. */
export const PERSONAL_TAG_PRESET_KEYS = [
  "skins.tags.preset.favorite",
  "skins.tags.preset.work",
  "skins.tags.preset.night",
  "skins.tags.preset.eyeCare",
  "skins.tags.preset.focus",
] as const satisfies readonly MessageKey[];

export interface SkinTagFacet {
  /** Normalized lowercase comparison key. */
  key: string;
  /** Display label (localized for known catalog tags, verbatim for personal/custom tags). */
  label: string;
  /** Number of matching skins carrying this tag. */
  count: number;
  /** Whether this facet comes from user-assigned personal tags. */
  isUser: boolean;
  /** Whether this facet is one of the primary style categories. */
  isStyle: boolean;
}

/** Resolves a tag's display label via i18n when known, otherwise returns the original string. */
export function formatSkinTagLabel(
  tag: string,
  t: (key: MessageKey) => string,
): string {
  const key = skinTagKey(tag);
  if (LOCALIZED_TAG_KEYS.has(key)) {
    return t(`skins.tag.${key}` as MessageKey);
  }
  return tag;
}

/**
 * Returns the effective capability + manifest tag keys for an installed `SkinSummary`,
 * combining manifest tags with summary polarity and feature flags so every installed
 * skin (including built-ins and older packages) participates cleanly in tag filtering.
 */
export function collectInstalledSkinSystemTags(skin: SkinSummary): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string) => {
    const key = skinTagKey(raw);
    if (!key || SOURCE_ONLY_TAG_KEYS.has(key) || seen.has(key)) return;
    seen.add(key);
    out.push(key);
  };

  if (skin.polarity === "dark" || skin.polarity === "dual") push("dark");
  if (skin.polarity === "light" || skin.polarity === "dual") push("light");
  if (skin.hasBackground) push("background");
  if (skin.hasIcons) push("icons");
  if (skin.hasFonts) push("fonts");

  for (const tag of skin.tags) {
    push(tag);
  }
  return out;
}

/**
 * Returns the concise display tags shown on an installed skin card's tag row
 * (omitting capability badges already shown above like dark/light/background/icons/fonts
 * and source tags like builtin/custom).
 */
export function getInstalledCardDisplayTags(skin: SkinSummary): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const tag of skin.tags) {
    const key = skinTagKey(tag);
    if (
      !key ||
      SOURCE_ONLY_TAG_KEYS.has(key) ||
      (CAPABILITY_TAG_KEYS.has(key) && key !== "animated") ||
      seen.has(key)
    ) {
      continue;
    }
    seen.add(key);
    out.push(tag);
  }
  return out;
}

/**
 * Aggregates style & extra catalog tags across Discover entries (excluding capability
 * tags already rendered in the top capability filter row).
 */
export function collectDiscoverTagFacets(
  entries: readonly RemoteSkinEntry[],
  t: (key: MessageKey) => string,
): SkinTagFacet[] {
  const counts = new Map<string, { raw: string; count: number }>();
  for (const entry of entries) {
    const seenOnEntry = new Set<string>();
    for (const tag of entry.tags) {
      const key = skinTagKey(tag);
      if (
        !key ||
        CAPABILITY_TAG_KEYS.has(key) ||
        SOURCE_ONLY_TAG_KEYS.has(key) ||
        seenOnEntry.has(key)
      ) {
        continue;
      }
      seenOnEntry.add(key);
      const current = counts.get(key);
      if (current) {
        current.count += 1;
      } else {
        counts.set(key, { raw: tag, count: 1 });
      }
    }
  }

  const styleRank = new Map<string, number>(
    STYLE_TAG_ORDER.map((tag, index) => [tag, index]),
  );

  return [...counts.entries()]
    .map(([key, info]) => ({
      key,
      label: formatSkinTagLabel(info.raw, t),
      count: info.count,
      isUser: false,
      isStyle: styleRank.has(key),
    }))
    .sort((a, b) => {
      const rankA = styleRank.get(a.key);
      const rankB = styleRank.get(b.key);
      if (rankA !== undefined && rankB !== undefined) return rankA - rankB;
      if (rankA !== undefined) return -1;
      if (rankB !== undefined) return 1;
      return b.count - a.count || a.label.localeCompare(b.label);
    });
}

/**
 * Aggregates installed skin tag facets: personal user tags first, then style categories,
 * then polarity/capability tags, then remaining manifest tags.
 */
export function collectInstalledTagFacets(
  skins: readonly SkinSummary[],
  userTagsMap: SkinUserTagsMap,
  t: (key: MessageKey) => string,
): SkinTagFacet[] {
  const userCounts = new Map<string, { label: string; count: number }>();
  const systemCounts = new Map<string, { raw: string; count: number }>();

  for (const skin of skins) {
    const userTags = userTagsMap[skin.id] ?? [];
    const userKeysOnSkin = new Set<string>();
    for (const tag of userTags) {
      const key = skinTagKey(tag);
      if (!key || userKeysOnSkin.has(key)) continue;
      userKeysOnSkin.add(key);
      const current = userCounts.get(key);
      if (current) {
        current.count += 1;
      } else {
        userCounts.set(key, { label: tag, count: 1 });
      }
    }

    for (const key of collectInstalledSkinSystemTags(skin)) {
      if (userKeysOnSkin.has(key)) continue;
      const current = systemCounts.get(key);
      if (current) {
        current.count += 1;
      } else {
        systemCounts.set(key, { raw: key, count: 1 });
      }
    }
  }

  const styleRank = new Map<string, number>(
    STYLE_TAG_ORDER.map((tag, index) => [tag, index]),
  );
  const capabilityRank = new Map<string, number>([
    ["dark", 0],
    ["light", 1],
    ["animated", 2],
    ["background", 3],
    ["icons", 4],
    ["fonts", 5],
    ["glass", 6],
  ]);

  const userFacets: SkinTagFacet[] = [...userCounts.entries()]
    .map(([key, info]) => ({
      key,
      label: info.label,
      count: info.count,
      isUser: true,
      isStyle: false,
    }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));

  const systemFacets: SkinTagFacet[] = [...systemCounts.entries()]
    .filter(([key]) => !userCounts.has(key))
    .map(([key, info]) => ({
      key,
      label: formatSkinTagLabel(info.raw, t),
      count: info.count,
      isUser: false,
      isStyle: styleRank.has(key),
    }))
    .sort((a, b) => {
      const styleA = styleRank.get(a.key);
      const styleB = styleRank.get(b.key);
      if (styleA !== undefined && styleB !== undefined) return styleA - styleB;
      if (styleA !== undefined) return -1;
      if (styleB !== undefined) return 1;

      const capA = capabilityRank.get(a.key);
      const capB = capabilityRank.get(b.key);
      if (capA !== undefined && capB !== undefined) return capA - capB;
      if (capA !== undefined) return -1;
      if (capB !== undefined) return 1;

      return b.count - a.count || a.label.localeCompare(b.label);
    });

  return [...userFacets, ...systemFacets];
}

/** Checks whether a Discover remote skin entry matches ALL selected tag keys. */
export function matchesDiscoverSelectedTags(
  entry: RemoteSkinEntry,
  selectedTagKeys: readonly string[],
): boolean {
  if (selectedTagKeys.length === 0) return true;
  const entryTags = new Set(entry.tags.map(skinTagKey));
  return selectedTagKeys.every((key) => entryTags.has(key));
}

/** Checks whether an installed skin matches ALL selected tag keys (personal + system). */
export function matchesInstalledSelectedTags(
  skin: SkinSummary,
  userTags: readonly string[],
  selectedTagKeys: readonly string[],
): boolean {
  if (selectedTagKeys.length === 0) return true;
  const allKeys = new Set<string>([
    ...collectInstalledSkinSystemTags(skin),
    ...userTags.map(skinTagKey),
  ]);
  return selectedTagKeys.every((key) => allKeys.has(key));
}

/** Builds searchable tag tokens (both raw keys and localized labels) for keyword search. */
export function searchableTagTokens(
  tags: readonly string[],
  t: (key: MessageKey) => string,
): string[] {
  const out: string[] = [];
  for (const tag of tags) {
    out.push(tag);
    const localized = formatSkinTagLabel(tag, t);
    if (localized !== tag) out.push(localized);
  }
  return out;
}
