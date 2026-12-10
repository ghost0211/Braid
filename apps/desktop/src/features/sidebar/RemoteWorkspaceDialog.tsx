import type { RemoteDirEntry, SshHostConfig } from "@braid/protocol-ts";
import { ArrowUp, Folder } from "lucide-react";
import { type FormEvent, useState } from "react";
import { reportError, selectWorkspace } from "../../app/actions";
import { Button, Dialog, Input } from "../../components/ui";
import { useT } from "../../i18n";
import { api } from "../../lib/ipc";
import { useSshHostsStore } from "../../stores/ssh-hosts";
import { useWorkspacesStore } from "../../stores/workspaces";

function parentPath(path: string) {
  return path.replace(/\/+$/, "").split("/").slice(0, -1).join("/") || "/";
}

function RemoteWorkspaceForm({
  hosts,
  close,
}: {
  hosts: SshHostConfig[];
  close: () => void;
}) {
  const t = useT();
  const [hostId, setHost] = useState(hosts[0]?.id ?? "");
  const [path, setPath] = useState(hosts[0]?.defaultRemoteRoot ?? "");
  const [name, setName] = useState("");
  const [listing, setListing] = useState<RemoteDirEntry[]>();
  const [pending, setPending] = useState<"browse" | "add">();
  const [error, setError] = useState("");
  const host = hosts.find(({ id }) => id === hostId);

  const browse = async (target?: string) => {
    if (!host) return;
    setPending("browse");
    setError("");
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
      setError(
        err && typeof err === "object" && "message" in err
          ? String(err.message)
          : String(err),
      );
    } finally {
      setPending(undefined);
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
              setPath(event.target.value);
              setListing(undefined);
            }}
          />
        </label>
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
      </div>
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
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Content className="ssh-dialog">
        <Dialog.Title>{t("sidebar.remote.title")}</Dialog.Title>
        <Dialog.Description>{t("sidebar.remote.desc")}</Dialog.Description>
        {open && (
          <RemoteWorkspaceForm
            hosts={hosts.filter(({ enabled }) => enabled)}
            close={() => setOpen(false)}
          />
        )}
      </Dialog.Content>
    </Dialog.Root>
  );
}
