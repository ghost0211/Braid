import { createMockApi } from "./mock";

/** Whether IPC uses the browser mock. */
export const isMockApi =
  import.meta.env.MODE === "mock" ||
  import.meta.env.VITE_BRAID_MOCK === "1" ||
  !("__TAURI_INTERNALS__" in window) ||
  window.__TAURI_INTERNALS__ === undefined;

/** IPC client for the current host. */
export const api = isMockApi ? createMockApi() : ({ kind: "tauri" } as const);
