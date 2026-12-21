import type {
  UsageAnalyticsQuery,
  UsageAnalyticsReport,
  UsageCycleObservedQuota,
  UsageCycleRecord,
  UsageCycleTokenEstimateQuery,
  UsageSubscription,
  UsageTotals,
} from "@braid/protocol-ts";
import { create } from "zustand";
import { api } from "../lib/ipc";

export type UsageRangePreset =
  | "thisMonth"
  | "lastMonth"
  | "last7Days"
  | "last30Days"
  | "custom";

/** Returns local timezone offset in minutes east of UTC (e.g. UTC+8 -> +480). */
export function localTzOffsetMinutes(): number {
  return -new Date().getTimezoneOffset();
}

/** Formats a local `Date` as `YYYY-MM-DD`. */
export function formatLocalIsoDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** Parses `YYYY-MM-DD` into local start-of-day and end-of-day UTC millisecond timestamps. */
export function parseLocalDateBounds(
  startDate: string,
  endDate: string,
): { fromMs: number; toMs: number } | null {
  const parse = (raw: string) => {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim());
    if (!match) return null;
    const y = Number(match[1]);
    const m = Number(match[2]);
    const d = Number(match[3]);
    const dt = new Date(y, m - 1, d, 0, 0, 0, 0);
    if (
      dt.getFullYear() !== y ||
      dt.getMonth() !== m - 1 ||
      dt.getDate() !== d
    ) {
      return null;
    }
    return dt;
  };
  const start = parse(startDate);
  const end = parse(endDate);
  if (!start || !end) return null;
  const fromDate = start.getTime() <= end.getTime() ? start : end;
  const toDate = start.getTime() <= end.getTime() ? end : start;
  const endOfDay = new Date(
    toDate.getFullYear(),
    toDate.getMonth(),
    toDate.getDate(),
    23,
    59,
    59,
    999,
  );
  return { fromMs: fromDate.getTime(), toMs: endOfDay.getTime() };
}

/** Computes `[fromMs, toMs]` and `YYYY-MM-DD` strings for a quick time-range preset. */
export function resolveRangePreset(
  preset: Exclude<UsageRangePreset, "custom">,
  now = new Date(),
): {
  fromMs: number;
  toMs: number;
  startDate: string;
  endDate: string;
} {
  const todayStart = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    0,
    0,
    0,
    0,
  );
  const todayEnd = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    23,
    59,
    59,
    999,
  );

  if (preset === "thisMonth") {
    const start = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
    return {
      fromMs: start.getTime(),
      toMs: todayEnd.getTime(),
      startDate: formatLocalIsoDate(start),
      endDate: formatLocalIsoDate(todayStart),
    };
  }
  if (preset === "lastMonth") {
    const start = new Date(
      now.getFullYear(),
      now.getMonth() - 1,
      1,
      0,
      0,
      0,
      0,
    );
    const end = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999);
    return {
      fromMs: start.getTime(),
      toMs: end.getTime(),
      startDate: formatLocalIsoDate(start),
      endDate: formatLocalIsoDate(end),
    };
  }
  const spanDays = preset === "last7Days" ? 6 : 29;
  const start = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() - spanDays,
    0,
    0,
    0,
    0,
  );
  return {
    fromMs: start.getTime(),
    toMs: todayEnd.getTime(),
    startDate: formatLocalIsoDate(start),
    endDate: formatLocalIsoDate(todayStart),
  };
}

interface UsageAnalyticsState {
  preset: UsageRangePreset;
  customStartDate: string;
  customEndDate: string;
  includeExternalLogs: boolean;
  mergeRemoteProviders: boolean;
  providerFilter: string | null;
  workspaceId: string | null;
  report: UsageAnalyticsReport | null;
  subscriptions: UsageSubscription[];
  cycles: UsageCycleRecord[];
  loading: boolean;
  saving: boolean;
  error: string | null;
  buildQuery: () => UsageAnalyticsQuery;
  loadReport: () => Promise<UsageAnalyticsReport>;
  loadSubscriptions: () => Promise<UsageSubscription[]>;
  loadCycles: () => Promise<UsageCycleRecord[]>;
  setPreset: (preset: Exclude<UsageRangePreset, "custom">) => Promise<void>;
  setCustomRange: (startDate: string, endDate: string) => Promise<void>;
  setIncludeExternalLogs: (value: boolean) => Promise<void>;
  setMergeRemoteProviders: (value: boolean) => Promise<void>;
  setProviderFilter: (provider: string | null) => Promise<void>;
  saveSubscription: (
    subscription: UsageSubscription,
  ) => Promise<UsageSubscription>;
  deleteSubscription: (id: string) => Promise<void>;
  saveCycle: (record: UsageCycleRecord) => Promise<UsageCycleRecord>;
  deleteCycle: (id: string) => Promise<void>;
  estimateCycleTokens: (
    query: UsageCycleTokenEstimateQuery,
  ) => Promise<UsageTotals>;
  observedCycleQuota: (
    query: UsageCycleTokenEstimateQuery,
  ) => Promise<UsageCycleObservedQuota | null>;
}

const initialRange = resolveRangePreset("thisMonth");

/** Shared state for the Usage Analytics & Quota Cycles dashboard. */
export const useUsageAnalyticsStore = create<UsageAnalyticsState>(
  (set, get) => {
    let requestSerial = 0;

    return {
      preset: "thisMonth",
      customStartDate: initialRange.startDate,
      customEndDate: initialRange.endDate,
      includeExternalLogs: true,
      mergeRemoteProviders: true,
      providerFilter: null,
      workspaceId: null,
      report: null,
      subscriptions: [],
      cycles: [],
      loading: false,
      saving: false,
      error: null,

      buildQuery: () => {
        const state = get();
        let bounds: { fromMs: number; toMs: number };
        if (state.preset === "custom") {
          bounds =
            parseLocalDateBounds(state.customStartDate, state.customEndDate) ??
            resolveRangePreset("thisMonth");
        } else {
          bounds = resolveRangePreset(state.preset);
        }
        return {
          fromMs: bounds.fromMs,
          toMs: bounds.toMs,
          tzOffsetMinutes: localTzOffsetMinutes(),
          includeExternalLogs: state.includeExternalLogs,
          mergeRemoteProviders: state.mergeRemoteProviders,
          providerFilter: state.providerFilter,
          workspaceId: state.workspaceId,
        };
      },

      loadReport: async () => {
        const serial = ++requestSerial;
        set({ loading: true, error: null });
        try {
          const query = get().buildQuery();
          const report = await api.usageAnalytics(query);
          if (serial === requestSerial) {
            set({
              report,
              subscriptions: report.subscriptions.map((s) => s.subscription),
              loading: false,
              error: null,
            });
          }
          return report;
        } catch (err) {
          const message =
            err && typeof err === "object" && "message" in err
              ? String((err as { message: unknown }).message)
              : String(err);
          if (serial === requestSerial) {
            set({ loading: false, error: message });
          }
          throw err;
        }
      },

      loadSubscriptions: async () => {
        const subscriptions = await api.usageSubscriptionList();
        set({ subscriptions });
        return subscriptions;
      },

      loadCycles: async () => {
        const cycles = await api.usageCycleList();
        set({ cycles });
        return cycles;
      },

      setPreset: async (preset) => {
        const resolved = resolveRangePreset(preset);
        set({
          preset,
          customStartDate: resolved.startDate,
          customEndDate: resolved.endDate,
        });
        await get().loadReport();
      },

      setCustomRange: async (startDate, endDate) => {
        set({
          preset: "custom",
          customStartDate: startDate,
          customEndDate: endDate,
        });
        if (parseLocalDateBounds(startDate, endDate)) {
          await get().loadReport();
        }
      },

      setIncludeExternalLogs: async (includeExternalLogs) => {
        set({ includeExternalLogs });
        await get().loadReport();
      },

      setMergeRemoteProviders: async (mergeRemoteProviders) => {
        set({ mergeRemoteProviders });
        await get().loadReport();
      },

      setProviderFilter: async (providerFilter) => {
        set({ providerFilter });
        await get().loadReport();
      },

      saveSubscription: async (subscription) => {
        set({ saving: true });
        try {
          const saved = await api.usageSubscriptionSave(subscription);
          await get().loadReport();
          return saved;
        } finally {
          set({ saving: false });
        }
      },

      deleteSubscription: async (id) => {
        set({ saving: true });
        try {
          await api.usageSubscriptionDelete(id);
          await get().loadReport();
        } finally {
          set({ saving: false });
        }
      },

      saveCycle: async (record) => {
        set({ saving: true });
        try {
          const saved = await api.usageCycleSave(record);
          await get().loadCycles();
          return saved;
        } finally {
          set({ saving: false });
        }
      },

      deleteCycle: async (id) => {
        set({ saving: true });
        try {
          await api.usageCycleDelete(id);
          await get().loadCycles();
        } finally {
          set({ saving: false });
        }
      },

      estimateCycleTokens: (query) => api.usageCycleEstimateTokens(query),
      observedCycleQuota: (query) => api.usageCycleObservedQuota(query),
    };
  },
);
