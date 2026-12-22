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

function draftsEqual(a: PromptDraft, b: PromptDraft): boolean {
  if (a === b) return true;
  if (a.text !== b.text) return false;
  if (a.images.length !== b.images.length) return false;
  for (let i = 0; i < a.images.length; i += 1) {
    const left = a.images[i];
    const right = b.images[i];
    if (
      left !== right &&
      (left.id !== right.id ||
        left.name !== right.name ||
        left.mimeType !== right.mimeType ||
        left.dataBase64 !== right.dataBase64)
    ) {
      return false;
    }
  }
  const aFiles = a.files ?? [];
  const bFiles = b.files ?? [];
  if (aFiles.length !== bFiles.length) return false;
  for (let i = 0; i < aFiles.length; i += 1) {
    const left = aFiles[i];
    const right = bFiles[i];
    if (
      left !== right &&
      (left.id !== right.id ||
        left.path !== right.path ||
        left.name !== right.name ||
        left.source !== right.source ||
        left.localPath !== right.localPath ||
        left.uploadedHostId !== right.uploadedHostId ||
        left.uploadedRemotePath !== right.uploadedRemotePath)
    ) {
      return false;
    }
  }
  return true;
}

/** Draft text and attachments keyed by task ID, with a separate namespace for new tasks. */
export const useDraftsStore = create<DraftsState>()(
  persist(
    (set, get) => ({
      drafts: {},
      update: (id, change) => {
        const previous = get().drafts[id];
        const draft = change(previous ?? emptyDraft);
        if (!draft.text && !draft.images.length && !draft.files?.length) {
          if (previous) get().clear(id);
          return;
        }
        if (previous && draftsEqual(previous, draft)) return;
        set(({ drafts }) => ({ drafts: { ...drafts, [id]: draft } }));
      },
      clear: (id, expected) => {
        const current = get().drafts[id];
        if (!current || (expected && !draftsEqual(current, expected))) return;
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
