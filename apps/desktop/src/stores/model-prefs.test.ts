import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  clearModelPrefs,
  EMPTY_PROVIDER_MODEL_PREFS,
  getPreviousModelId,
  getProviderModelPrefs,
  getRememberedModelEffort,
  loadModelPrefs,
  MAX_RECENT_MODELS,
  MODEL_PREFS_STORAGE_KEY,
  recordRecentModel,
  rememberModelEffort,
  toggleFavoriteModel,
} from "./model-prefs";

describe("model-prefs store", () => {
  beforeEach(() => {
    localStorage.clear();
    clearModelPrefs();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    clearModelPrefs();
  });

  test("toggles favorite models per provider and persists across loads", () => {
    expect(getProviderModelPrefs("opencode")).toEqual(
      EMPTY_PROVIDER_MODEL_PREFS,
    );

    const added = toggleFavoriteModel("opencode", "openai/gpt-5");
    expect(added.favorites).toEqual(["openai/gpt-5"]);

    const second = toggleFavoriteModel("opencode", "anthropic/claude-sonnet-4");
    expect(second.favorites).toEqual([
      "anthropic/claude-sonnet-4",
      "openai/gpt-5",
    ]);

    // Isolated per provider.
    expect(getProviderModelPrefs("pi").favorites).toEqual([]);
    toggleFavoriteModel("pi", "agy-router/codex/gpt-6-luna");
    expect(getProviderModelPrefs("pi").favorites).toEqual([
      "agy-router/codex/gpt-6-luna",
    ]);

    // Unfavorite removes only the targeted model.
    const removed = toggleFavoriteModel("opencode", "openai/gpt-5");
    expect(removed.favorites).toEqual(["anthropic/claude-sonnet-4"]);

    const raw = localStorage.getItem(MODEL_PREFS_STORAGE_KEY);
    expect(raw).toBeTruthy();
    expect(loadModelPrefs().opencode?.favorites).toEqual([
      "anthropic/claude-sonnet-4",
    ]);
  });

  test("maintains at most 5 deduplicated recent models in MRU order and tracks previous model", () => {
    recordRecentModel("opencode", "m1", "m0");
    expect(getProviderModelPrefs("opencode").recent).toEqual(["m1", "m0"]);
    expect(getPreviousModelId("opencode", "m1", ["m0", "m1", "m2"])).toBe("m0");

    recordRecentModel("opencode", "m2", "m1");
    recordRecentModel("opencode", "m3", "m2");
    recordRecentModel("opencode", "m4", "m3");
    recordRecentModel("opencode", "m5", "m4");
    expect(getProviderModelPrefs("opencode").recent).toEqual([
      "m5",
      "m4",
      "m3",
      "m2",
      "m1",
    ]);
    expect(getProviderModelPrefs("opencode").recent).toHaveLength(
      MAX_RECENT_MODELS,
    );

    // Re-selecting an existing recent model moves it to front without duplicates.
    recordRecentModel("opencode", "m2", "m5");
    expect(getProviderModelPrefs("opencode").recent).toEqual([
      "m2",
      "m5",
      "m4",
      "m3",
      "m1",
    ]);

    // Switching back skips unavailable / disabled models.
    expect(getPreviousModelId("opencode", "m2", ["m2", "m4", "m3"])).toBe("m4");
    expect(getPreviousModelId("opencode", "m2", ["m2"])).toBeNull();
  });

  test("remembers effort per provider + model and validates against supported efforts", () => {
    rememberModelEffort("pi", "agy-router/codex/gpt-6-luna", "xHigh");
    rememberModelEffort("pi", "anthropic/claude-sonnet-4", "low");

    expect(
      getRememberedModelEffort("pi", "agy-router/codex/gpt-6-luna", [
        "low",
        "medium",
        "high",
        "xHigh",
      ]),
    ).toBe("xHigh");

    // Unsupported remembered tier must return null rather than forcing an invalid effort.
    expect(
      getRememberedModelEffort("pi", "agy-router/codex/gpt-6-luna", [
        "low",
        "medium",
        "high",
      ]),
    ).toBeNull();
    expect(
      getRememberedModelEffort("pi", "agy-router/codex/gpt-6-luna", []),
    ).toBeNull();

    // Explicit null clears the remembered effort for that model only.
    rememberModelEffort("pi", "agy-router/codex/gpt-6-luna", null);
    expect(
      getRememberedModelEffort("pi", "agy-router/codex/gpt-6-luna"),
    ).toBeNull();
    expect(getRememberedModelEffort("pi", "anthropic/claude-sonnet-4")).toBe(
      "low",
    );
  });

  test("handles corrupted localStorage JSON and invalid field shapes safely", () => {
    localStorage.setItem(MODEL_PREFS_STORAGE_KEY, "{broken json!!!");
    expect(loadModelPrefs()).toEqual({});
    expect(getProviderModelPrefs("agy")).toEqual(EMPTY_PROVIDER_MODEL_PREFS);

    localStorage.setItem(
      MODEL_PREFS_STORAGE_KEY,
      JSON.stringify({
        opencode: {
          favorites: ["m1", "", 123, "m1", "m2"],
          recent: ["r1", "r2", "r3", "r4", "r5", "r6", "r1"],
          effortByModel: {
            m1: "high",
            m2: "ultra-invalid",
            m3: 42,
          },
        },
        brokenProvider: "not-an-object",
      }),
    );

    const prefs = getProviderModelPrefs("opencode");
    expect(prefs.favorites).toEqual(["m1", "m2"]);
    expect(prefs.recent).toEqual(["r1", "r2", "r3", "r4", "r5"]);
    expect(prefs.effortByModel).toEqual({ m1: "high" });
    expect(getProviderModelPrefs("brokenProvider")).toEqual(
      EMPTY_PROVIDER_MODEL_PREFS,
    );
  });

  test("degrades gracefully to in-memory state when localStorage throws", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("storage disabled");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota exceeded");
    });

    expect(() => toggleFavoriteModel("agy", "gemini-4-neon")).not.toThrow();
    expect(getProviderModelPrefs("agy").favorites).toEqual(["gemini-4-neon"]);

    expect(() =>
      rememberModelEffort("agy", "gemini-4-neon", "medium"),
    ).not.toThrow();
    expect(getRememberedModelEffort("agy", "gemini-4-neon")).toBe("medium");
  });

  test("reflects external localStorage.clear() without stale cached state", () => {
    toggleFavoriteModel("agy", "gemini-4-neon");
    expect(getProviderModelPrefs("agy").favorites).toEqual(["gemini-4-neon"]);

    localStorage.clear();
    expect(getProviderModelPrefs("agy")).toEqual(EMPTY_PROVIDER_MODEL_PREFS);
  });
});
