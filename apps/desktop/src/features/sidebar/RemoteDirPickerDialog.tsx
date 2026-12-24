import type { RemoteDirEntry } from "@braid/protocol-ts";
import { ArrowUp, Folder, Plus, Server, X } from "lucide-react";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import { Button, Dialog, Input } from "../../components/ui";
import { useT } from "../../i18n";
import { api } from "../../lib/ipc";

function parentPath(path: string): string {
  return path.replace(/\/+$/, "").split("/").slice(0, -1).join("/") || "/";
}

function normalizePosixPath(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  return trimmed || "/";
}

function isValidPosixAbsPath(raw: string): boolean {
  const value = raw.trim();
  if (!value.startsWith("/") || value.includes("\0")) return false;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: reject ASCII control characters in POSIX paths
  if (/[\x00-\x1f\x7f]/.test(value)) return false;
  return !value.split("/").some((segment) => segment === "..");
}

function errorMessage(err: unknown): string {
  return err && typeof err === "object" && "message" in err
    ? String(err.message)
    : String(err);
}

interface RemoteDirPickerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hostId: string;
  hostName: string;
  initialPath: string;
  existingPaths: readonly string[];
  onConfirm: (pickedPaths: string[]) => void;
}

/**
 * Picks one or more additional directories on the workspace's locked SSH host.
 */
export function RemoteDirPickerDialog({
  open,
  onOpenChange,
  hostId,
  hostName,
  initialPath,
  existingPaths,
  onConfirm,
}: RemoteDirPickerDialogProps) {
  const t = useT();
  const [path, setPath] = useState(initialPath);
  const [selectedPaths, setSelectedPaths] = useState<string[]>([]);
  const [listing, setListing] = useState<RemoteDirEntry[]>();
  const [browsing, setBrowsing] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    const startDir = parentPath(initialPath);
    setPath(startDir);
    setSelectedPaths([]);
    setListing(undefined);
    setError("");
  }, [open, initialPath]);

  const existingSet = new Set(existingPaths.map(normalizePosixPath));
  const validPath = isValidPosixAbsPath(path);

  const browse = async (target?: string) => {
    setBrowsing(true);
    setError("");
    try {
      const entries = await api.sshListDir(hostId, target || null);
      const base = entries[0] ? parentPath(entries[0].path) : target || "/";
      setListing(entries.filter(({ isDir }) => isDir));
      if (base) setPath(base);
    } catch (err) {
      setListing(undefined);
      setError(errorMessage(err));
    } finally {
      setBrowsing(false);
    }
  };

  const toggleSelected = useCallback((rawPath: string) => {
    const normalized = normalizePosixPath(rawPath);
    if (!isValidPosixAbsPath(normalized)) return;
    setSelectedPaths((prev) =>
      prev.includes(normalized)
        ? prev.filter((item) => item !== normalized)
        : [...prev, normalized],
    );
  }, []);

  const queueCurrentPath = useCallback(() => {
    if (!validPath) return;
    const normalized = normalizePosixPath(path);
    if (existingSet.has(normalized)) return;
    setSelectedPaths((prev) =>
      prev.includes(normalized) ? prev : [...prev, normalized],
    );
  }, [existingSet, path, validPath]);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (selectedPaths.length > 0) {
      onConfirm(selectedPaths);
      onOpenChange(false);
      return;
    }
    if (validPath) {
      onConfirm([normalizePosixPath(path)]);
      onOpenChange(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Content className="ssh-dialog">
        <Dialog.Title>{t("sidebar.workspace.addRemoteDirTitle")}</Dialog.Title>
        <Dialog.Description>
          {t("sidebar.workspace.addRemoteDirDesc", { host: hostName })}
        </Dialog.Description>
        <form className="ssh-form" onSubmit={handleSubmit}>
          <div className="workspace-remote-host-pill ssh-wide">
            <Server size={13} aria-hidden="true" />
            <span>{hostName}</span>
          </div>
          <div className="ssh-path-picker ssh-wide">
            <label className="ssh-field" htmlFor="remote-extra-dir-path">
              {t("sidebar.remote.dir")}
              <Input
                id="remote-extra-dir-path"
                value={path}
                placeholder="/home/dev/shared"
                disabled={browsing}
                onChange={(event) => {
                  setPath(event.target.value);
                  setListing(undefined);
                  setError("");
                }}
              />
            </label>
            <div className="ssh-path-actions">
              <Button
                type="button"
                disabled={browsing}
                onClick={() => void browse(path)}
              >
                <Folder size={14} aria-hidden="true" />
                {browsing
                  ? t("sidebar.remote.browsing")
                  : t("sidebar.remote.browse")}
              </Button>
              <Button
                type="button"
                disabled={
                  browsing ||
                  !validPath ||
                  existingSet.has(normalizePosixPath(path))
                }
                onClick={queueCurrentPath}
              >
                <Plus size={14} aria-hidden="true" />
                {t("sidebar.remote.queueCurrent")}
              </Button>
            </div>
          </div>

          {error && (
            <div
              role="alert"
              className="ssh-wide ssh-result"
              data-ready={false}
            >
              {error}
            </div>
          )}

          {listing && (
            <section
              className="ssh-directory-list ssh-wide"
              aria-label={t("sidebar.remote.dirListAria")}
            >
              {path !== "/" && (
                <Button
                  type="button"
                  variant="ghost"
                  disabled={browsing}
                  onClick={() => void browse(parentPath(path))}
                >
                  <ArrowUp size={14} aria-hidden="true" />{" "}
                  {t("sidebar.remote.parentDir")}
                </Button>
              )}
              {listing.map(({ name: entryName, path: entryPath }) => {
                const normalizedEntry = normalizePosixPath(entryPath);
                const alreadyAttached = existingSet.has(normalizedEntry);
                const checked =
                  alreadyAttached || selectedPaths.includes(normalizedEntry);
                return (
                  <div key={entryPath} className="ssh-directory-row">
                    <input
                      type="checkbox"
                      className="ssh-directory-check"
                      checked={checked}
                      disabled={browsing || alreadyAttached}
                      aria-label={t("sidebar.remote.selectDirAria", {
                        name: entryName,
                      })}
                      onChange={() => toggleSelected(normalizedEntry)}
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      disabled={browsing}
                      onClick={() => void browse(entryPath)}
                    >
                      <Folder size={14} aria-hidden="true" /> {entryName}
                    </Button>
                    {alreadyAttached && (
                      <span className="workspace-dir-attached-tag">
                        {t("sidebar.workspace.alreadyAttached")}
                      </span>
                    )}
                  </div>
                );
              })}
              {listing.length === 0 && (
                <p className="settings-row-desc">
                  {t("sidebar.remote.noSubdirs")}
                </p>
              )}
            </section>
          )}

          {selectedPaths.length > 0 && (
            <section
              className="ssh-selected-paths ssh-wide"
              aria-label={t("sidebar.remote.selectedDirsLabel", {
                count: selectedPaths.length,
              })}
            >
              <div className="ssh-selected-paths-head">
                <span>
                  {t("sidebar.remote.selectedDirsLabel", {
                    count: selectedPaths.length,
                  })}
                </span>
                <button
                  type="button"
                  className="ssh-selected-clear"
                  disabled={browsing}
                  onClick={() => setSelectedPaths([])}
                >
                  {t("sidebar.remote.clearSelected")}
                </button>
              </div>
              <div className="ssh-selected-chips">
                {selectedPaths.map((dirPath) => (
                  <span
                    key={dirPath}
                    className="ssh-selected-chip"
                    title={dirPath}
                  >
                    <span>{dirPath}</span>
                    <button
                      type="button"
                      className="ssh-selected-chip-remove"
                      disabled={browsing}
                      aria-label={t("sidebar.remote.removeSelectedAria", {
                        path: dirPath,
                      })}
                      onClick={() => toggleSelected(dirPath)}
                    >
                      <X size={11} aria-hidden="true" />
                    </button>
                  </span>
                ))}
              </div>
            </section>
          )}

          <div className="ssh-dialog-actions ssh-wide">
            <div />
            <div>
              <Dialog.Close asChild>
                <Button type="button" disabled={browsing}>
                  {t("common.cancel")}
                </Button>
              </Dialog.Close>
              <Button
                type="submit"
                variant="primary"
                disabled={
                  browsing || (selectedPaths.length === 0 && !validPath)
                }
              >
                {selectedPaths.length > 0
                  ? t("sidebar.workspace.confirmAddRemoteDirs", {
                      count: selectedPaths.length,
                    })
                  : t("sidebar.workspace.confirmAddRemoteDir")}
              </Button>
            </div>
          </div>
        </form>
      </Dialog.Content>
    </Dialog.Root>
  );
}
