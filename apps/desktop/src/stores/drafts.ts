import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { emptyDraft, type PromptDraft } from "../features/composer/prompt";

interface DraftsState {
  drafts: Partial<Record<string, PromptDraft>>;
  update: (id: string, change: (draft: PromptDraft) => PromptDraft) => void;
  clear: (id: string, expected?: PromptDraft) => void;
}

const draftStorage = {
  getItem: (key: string) => localStorage.getItem(key),
  setItem: (key: string, value: string) => {
    try {
      localStorage.setItem(key, value);
    } catch {
      // Keep the in-memory draft editable when browser storage is unavailable or full.
    }
  },
  removeItem: (key: string) => localStorage.removeItem(key),
};

/** Draft text and attachments keyed by task ID, with a separate namespace for new tasks. */
export const useDraftsStore = create<DraftsState>()(
  persist(
    (set, get) => ({
      drafts: {},
      update: (id, change) => {
        const draft = change(get().drafts[id] ?? emptyDraft);
        if (!draft.text && !draft.images.length && !draft.files?.length)
          get().clear(id);
        else set(({ drafts }) => ({ drafts: { ...drafts, [id]: draft } }));
      },
      clear: (id, expected) => {
        const current = get().drafts[id];
        if (!current || (expected && current !== expected)) return;
        const drafts = { ...get().drafts };
        delete drafts[id];
        set({ drafts });
      },
    }),
    {
      name: "braid-composer-drafts",
      storage: createJSONStorage(() => draftStorage),
      partialize: ({ drafts }) => ({ drafts }),
    },
  ),
);
