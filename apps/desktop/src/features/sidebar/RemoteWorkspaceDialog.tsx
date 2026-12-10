import type { RemoteDirEntry, SshHostConfig } from "@braid/protocol-ts";
import { ArrowUp, Folder, FolderPlus } from "lucide-react";
import {
  type FormEvent,
  type KeyboardEvent,
  type MutableRefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { reportError, selectWorkspace } from "../../app/actions";
import { Button, Dialog, Input } from "../../components/ui";
import { type MessageKey, useT } from "../../i18n";
import { api } from "../../lib/ipc";
import { useSshHostsStore } from "../../stores/ssh-hosts";
import { useWorkspacesStore } from "../../stores/workspaces";

function parentPath(path: string) {
  return path.replace(/\/+$/, "").split("/").slice(0, -1).join("/") || "/";
}

function isValidParentPath(raw: string): boolean {
  const value = raw.trim();
  if (!value.startsWith("/") || value.includes("\0")) return false;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: reject ASCII control characters in POSIX paths
  if (/[\x00-\x1f\x7f]/.test(value)) return false;
  return !value.split("/").some((segment) => segment === "..");
}

function normalizeDisplayParent(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  return trimmed || "/";
}

function validateNewDirName(raw: string): MessageKey | null {
  const value = raw.trim();
  if (!value) return "sidebar.remote.newDirEmpty";
  if (value.startsWith("/")) return "sidebar.remote.newDirRelativeOnly";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: reject ASCII control characters in folder names
  if (value.includes("\\") || /[\x00-\x1f\x7f]/.test(value)) {
    return "sidebar.remote.newDirInvalidChars";
  }
  const withoutTrailingSlash = value.replace(/\/+$/, "");
  if (!withoutTrailingSlash) return "sidebar.remote.newDirInvalidSegment";
  const segments = withoutTrailingSlash.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") {
      return "sidebar.remote.newDirInvalidSegment";
    }
    const lower = segment.toLowerCase();
    if (lower === ".ssh" || lower === ".git") {
      return "sidebar.remote.newDirProtected";
    }
  }
  return null;
}

function joinRemotePath(parent: string, relative: string): string {
  const base = parent.trim().replace(/\/+$/, "");
  const cleanRel = relative.trim().replace(/\/+$/, "");
  return `${base}/${cleanRel}`;
}

function errorMessage(err: unknown): string {
  return err && typeof err === "object" && "message" in err
    ? String(err.message)
    : String(err);
}

function RemoteWorkspaceForm({
  hosts,
  close,
  dismissInlineRef,
}: {
  hosts: SshHostConfig[];
  close: () => void;
  dismissInlineRef: MutableRefObject<(() => boolean) | null>;
}) {
  const t = useT();
  const [hostId, setHost] = useState(hosts[0]?.id ?? "");
  const [path, setPath] = useState(hosts[0]?.defaultRemoteRoot ?? "");
  const [name, setName] = useState("");
  const [listing, setListing] = useState<RemoteDirEntry[]>();
  const [pending, setPending] = useState<"browse" | "create" | "add">();
  const [error, setError] = useState("");
  const [newDirOpen, setNewDirOpen] = useState(false);
  const [newDirName, setNewDirName] = useState("");
  const [newDirError, setNewDirError] = useState("");
  const newDirInputRef = useRef<HTMLInputElement>(null);
  const host = hosts.find(({ id }) => id === hostId);
  const validParent = isValidParentPath(path);
  const displayParent = normalizeDisplayParent(path);

  const closeNewDir = useCallback(() => {
    setNewDirOpen(false);
    setNewDirName("");
    setNewDirError("");
  }, []);

  useEffect(() => {
    dismissInlineRef.current = () => {
      if (!newDirOpen) return false;
      closeNewDir();
      return true;
    };
    return () => {
      dismissInlineRef.current = null;
    };
  }, [closeNewDir, dismissInlineRef, newDirOpen]);

  useEffect(() => {
    if (newDirOpen) {
      newDirInputRef.current?.focus();
    }
  }, [newDirOpen]);

  const browse = async (target?: string) => {
    if (!host) return;
    setPending("browse");
    setError("");
    setNewDirError("");
    closeNewDir();
    try {
      const entries = await api.sshListDir(host.id, target || null);
      const base = entries[0]
        ? parentPath(entries[0].path)
        : target ||
          host.defaultRemoteRoot ||
          (await api.sshHostTest(host)).remoteHome;
      setListing(entries.filter(({ isDir }) => isDir));
      if (base) setPath(base);
    } catch (err) {
      setListing(undefined);
      setError(errorMessage(err));
    } finally {
      setPending(undefined);
    }
  };

  const createDir = async () => {
    if (!host || pending) return;
    if (!validParent) {
      setNewDirError(t("sidebar.remote.newDirNeedParent"));
      return;
    }
    const validationError = validateNewDirName(newDirName);
    if (validationError) {
      setNewDirError(t(validationError));
      return;
    }
    const targetPath = joinRemotePath(path, newDirName);
    setPending("create");
    setNewDirError("");
    setError("");
    try {
      const created = await api.sshCreateDir(host.id, targetPath);
      setPath(created);
      closeNewDir();
      try {
        const entries = await api.sshListDir(host.id, created);
        setListing(entries.filter(({ isDir }) => isDir));
      } catch {
        setListing([]);
      }
    } catch (err) {
      setNewDirError(errorMessage(err));
    } finally {
      setPending(undefined);
    }
  };

  const handleNewDirKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      void createDir();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeNewDir();
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!host) return;
    setPending("add");
    try {
      const workspace = await useWorkspacesStore
        .getState()
        .addRemote(host.id, path, name.trim() || undefined);
      selectWorkspace(workspace.id);
      close();
    } catch (err) {
      reportError(err);
    } finally {
      setPending(undefined);
    }
  };

  if (hosts.length === 0) {
    return (
      <div className="ssh-form">
        <p className="ssh-wide settings-row-desc">
          {t("sidebar.remote.noHosts")}
        </p>
        <div className="ssh-wide ssh-dialog-actions">
          <Dialog.Close asChild>
            <Button>{t("common.close")}</Button>
          </Dialog.Close>
        </div>
      </div>
    );
  }

  return (
    <form className="ssh-form" onSubmit={(event) => void submit(event)}>
      <label className="ssh-field ssh-wide">
        {t("settings.ssh.host")}
        <select
          value={hostId}
          disabled={Boolean(pending)}
          onChange={(event) => {
            const next = hosts.find(({ id }) => id === event.target.value);
            setHost(event.target.value);
            setPath(next?.defaultRemoteRoot ?? "");
            setListing(undefined);
            setError("");
            closeNewDir();
          }}
        >
          {hosts.map(({ id, name }) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
      </label>
      <div className="ssh-path-picker ssh-wide">
        <label className="ssh-field" htmlFor="remote-workspace-path">
          {t("sidebar.remote.dir")}
          <Input
            id="remote-workspace-path"
            value={path}
            placeholder="/home/dev/projects"
            required
            disabled={Boolean(pending)}
            onChange={(event) => {
              const nextPath = event.target.value;
              setPath(nextPath);
              setListing(undefined);
              setError("");
              setNewDirError("");
              if (newDirOpen && !isValidParentPath(nextPath)) {
                closeNewDir();
              }
            }}
          />
        </label>
        <div className="ssh-path-actions">
          <Button
            type="button"
            disabled={!host || Boolean(pending)}
            onClick={() => void browse(path)}
          >
            <Folder size={14} aria-hidden="true" />
            {pending === "browse"
              ? t("sidebar.remote.browsing")
              : t("sidebar.remote.browse")}
          </Button>
          <Button
            type="button"
            disabled={!host || Boolean(pending) || !validParent}
            title={
              !validParent ? t("sidebar.remote.newDirNeedParent") : undefined
            }
            aria-expanded={newDirOpen}
            onClick={() => {
              if (newDirOpen) {
                closeNewDir();
              } else {
                setNewDirError("");
                setError("");
                setNewDirOpen(true);
              }
            }}
          >
            <FolderPlus size={14} aria-hidden="true" />
            {t("sidebar.remote.newDir")}
          </Button>
        </div>
      </div>
      {newDirOpen && (
        <section
          className="ssh-new-dir-bar ssh-wide"
          aria-label={t("sidebar.remote.newDirAria")}
        >
          <p className="ssh-new-dir-context">
            {t("sidebar.remote.newDirContext", { parent: displayParent })}
          </p>
          <div className="ssh-new-dir-row">
            <Input
              ref={newDirInputRef}
              autoFocus
              aria-label={t("sidebar.remote.newDirInputAria")}
              value={newDirName}
              placeholder={t("sidebar.remote.newDirPlaceholder")}
              disabled={Boolean(pending)}
              onChange={(event) => {
                setNewDirName(event.target.value);
                if (newDirError) setNewDirError("");
              }}
              onKeyDown={handleNewDirKeyDown}
            />
            <div className="ssh-new-dir-actions">
              <Button
                type="button"
                variant="primary"
                disabled={Boolean(pending)}
                onClick={() => void createDir()}
              >
                {pending === "create"
                  ? t("sidebar.remote.creating")
                  : t("sidebar.remote.create")}
              </Button>
              <Button
                type="button"
                disabled={Boolean(pending)}
                onClick={closeNewDir}
              >
                {t("common.cancel")}
              </Button>
            </div>
          </div>
          {newDirError && (
            <p role="alert" className="ssh-new-dir-error">
              {newDirError}
            </p>
          )}
        </section>
      )}
      {error && (
        <div role="alert" className="ssh-wide ssh-result" data-ready={false}>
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
              disabled={Boolean(pending)}
              onClick={() => void browse(parentPath(path))}
            >
              <ArrowUp size={14} aria-hidden="true" />{" "}
              {t("sidebar.remote.parentDir")}
            </Button>
          )}
          {listing.map(({ name, path }) => (
            <Button
              key={path}
              type="button"
              variant="ghost"
              disabled={Boolean(pending)}
              onClick={() => void browse(path)}
            >
              <Folder size={14} aria-hidden="true" /> {name}
            </Button>
          ))}
          {listing.length === 0 && (
            <p className="settings-row-desc">{t("sidebar.remote.noSubdirs")}</p>
          )}
        </section>
      )}
      <label className="ssh-field ssh-wide" htmlFor="remote-workspace-name">
        {t("sidebar.remote.nameOptional")}
        <Input
          id="remote-workspace-name"
          value={name}
          placeholder={t("sidebar.remote.namePlaceholder")}
          disabled={Boolean(pending)}
          onChange={(event) => setName(event.target.value)}
        />
      </label>
      <div className="ssh-dialog-actions ssh-wide">
        <div />
        <div>
          <Dialog.Close asChild>
            <Button type="button" disabled={Boolean(pending)}>
              {t("common.cancel")}
            </Button>
          </Dialog.Close>
          <Button
            type="submit"
            variant="primary"
            disabled={!path.startsWith("/") || Boolean(pending)}
          >
            {pending === "add"
              ? t("sidebar.remote.adding")
              : t("sidebar.remote.addProject")}
          </Button>
        </div>
      </div>
    </form>
  );
}

export function RemoteWorkspaceDialog({
  open,
  setOpen,
}: {
  open: boolean;
  setOpen: (open: boolean) => void;
}) {
  const t = useT();
  const hosts = useSshHostsStore((state) => state.hosts);
  const dismissInlineRef = useRef<(() => boolean) | null>(null);
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Content
        className="ssh-dialog"
        onEscapeKeyDown={(event) => {
          if (dismissInlineRef.current?.()) {
            event.preventDefault();
          }
        }}
      >
        <Dialog.Title>{t("sidebar.remote.title")}</Dialog.Title>
        <Dialog.Description>{t("sidebar.remote.desc")}</Dialog.Description>
        {open && (
          <RemoteWorkspaceForm
            hosts={hosts.filter(({ enabled }) => enabled)}
            close={() => setOpen(false)}
            dismissInlineRef={dismissInlineRef}
          />
        )}
      </Dialog.Content>
    </Dialog.Root>
  );
}
