import { tauriApi } from "./tauri";
import type { BraidApi } from "./types";

export type { BraidApi, BraidError, Unsubscribe } from "./types";

/** Whether IPC uses the browser mock. */
export const isMockApi =
  import.meta.env.MODE === "mock" ||
  (!import.meta.env.PROD &&
    (import.meta.env.VITE_BRAID_MOCK === "1" ||
      !("__TAURI_INTERNALS__" in window) ||
      window.__TAURI_INTERNALS__ === undefined));

/** IPC client for the current host. The production build folds out the mock import. */
export const api: BraidApi = isMockApi
  ? (await import("./mock")).createMockApi()
  : tauriApi;
