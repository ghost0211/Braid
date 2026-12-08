import { create } from "zustand";

export const useImportSessions = create<{ open: boolean }>(() => ({
  open: false,
}));

/** Opens the local history import dialog from the application menu or palette. */
export function openImportSessions() {
  useImportSessions.setState({ open: true });
}
