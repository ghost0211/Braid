import type { RemoteDirEntry, SshHostConfig } from "@braid/protocol-ts";
import { ArrowUp, Folder } from "lucide-react";
import { type FormEvent, useState } from "react";
import { reportError, selectWorkspace } from "../../app/actions";
import { Button, Dialog, Input } from "../../components/ui";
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
          请先在设置 → Providers 添加并启用 SSH 主机。
        </p>
        <div className="ssh-wide ssh-dialog-actions">
          <Dialog.Close asChild>
            <Button>关闭</Button>
          </Dialog.Close>
        </div>
      </div>
    );
  }

  return (
    <form className="ssh-form" onSubmit={(event) => void submit(event)}>
      <label className="ssh-field ssh-wide">
        SSH 主机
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
          远端目录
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
          {pending === "browse" ? "正在读取…" : "浏览目录"}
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
          aria-label="远端目录列表"
        >
          {path !== "/" && (
            <Button
              type="button"
              variant="ghost"
              disabled={Boolean(pending)}
              onClick={() => void browse(parentPath(path))}
            >
              <ArrowUp size={14} aria-hidden="true" /> 上级目录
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
            <p className="settings-row-desc">此目录没有子目录。</p>
          )}
        </section>
      )}
      <label className="ssh-field ssh-wide" htmlFor="remote-workspace-name">
        项目名称（可选）
        <Input
          id="remote-workspace-name"
          value={name}
          placeholder="使用目录名称"
          disabled={Boolean(pending)}
          onChange={(event) => setName(event.target.value)}
        />
      </label>
      <div className="ssh-dialog-actions ssh-wide">
        <div />
        <div>
          <Dialog.Close asChild>
            <Button type="button" disabled={Boolean(pending)}>
              取消
            </Button>
          </Dialog.Close>
          <Button
            type="submit"
            variant="primary"
            disabled={!path.startsWith("/") || Boolean(pending)}
          >
            {pending === "add" ? "正在添加…" : "添加项目"}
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
  const hosts = useSshHostsStore((state) => state.hosts);
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Content className="ssh-dialog">
        <Dialog.Title>添加 SSH 远程项目</Dialog.Title>
        <Dialog.Description>
          选择主机，再输入或浏览远端项目的绝对路径。
        </Dialog.Description>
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
