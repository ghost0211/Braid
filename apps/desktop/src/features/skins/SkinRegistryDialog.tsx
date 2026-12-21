import type { SkinRegistrySource } from "@braid/protocol-ts";
import { Globe, Plus, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { reportError } from "../../app/actions";
import {
  Button,
  Dialog,
  DialogFooter,
  IconButton,
  Input,
  Switch,
  toast,
} from "../../components/ui";
import { useT } from "../../i18n";
import { api } from "../../lib/ipc";

export interface SkinRegistryDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved?: (sources: SkinRegistrySource[]) => void;
}

function isValidHttpsSourceUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || /[\s\p{Cc}]/u.test(trimmed)) return false;
  if (typeof URL === "function") {
    try {
      const parsed = new URL(trimmed);
      return (
        parsed.protocol === "https:" &&
        Boolean(parsed.hostname) &&
        !parsed.username &&
        !parsed.password
      );
    } catch {
      return false;
    }
  }
  return /^https:\/\/[^\s/@]+(\/|$)/i.test(trimmed);
}

function slugifySourceId(
  name: string,
  existingIds: ReadonlySet<string>,
): string {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^[^a-z0-9]+/, "")
      .replace(/[-_]+$/, "")
      .slice(0, 40) || "custom-source";
  let candidate = base === "official" ? "custom-official" : base;
  let counter = 2;
  while (existingIds.has(candidate)) {
    candidate = `${base}-${counter}`;
    counter += 1;
  }
  return candidate;
}

/** Modal dialog for managing built-in official and custom HTTPS static skin registry sources. */
export function SkinRegistryDialog({
  open,
  onOpenChange,
  onSaved,
}: SkinRegistryDialogProps) {
  const t = useT();
  const [sources, setSources] = useState<SkinRegistrySource[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [newName, setNewName] = useState("");
  const [newUrl, setNewUrl] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setNewName("");
    setNewUrl("");
    void api
      .skinRegistryListSources()
      .then((list) => {
        if (!cancelled) setSources(list);
      })
      .catch((err) => {
        if (!cancelled) reportError(err);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  const handleToggle = (id: string, enabled: boolean) => {
    setSources((prev) =>
      prev.map((source) =>
        source.id === id ? { ...source, enabled } : source,
      ),
    );
  };

  const handleRemove = (id: string) => {
    setSources((prev) =>
      prev.filter((source) => source.builtin || source.id !== id),
    );
  };

  const handleAddCustom = () => {
    setError(null);
    const name = newName.trim();
    const url = newUrl.trim();
    if (!name) {
      setError(t("skins.store.sources.errorEmptyName"));
      return;
    }
    if (!isValidHttpsSourceUrl(url)) {
      setError(t("skins.store.sources.errorInvalidUrl"));
      return;
    }
    const existingIds = new Set(sources.map((s) => s.id));
    if (sources.some((s) => s.url === url)) {
      setError(t("skins.store.sources.errorDuplicate"));
      return;
    }
    const id = slugifySourceId(name, existingIds);
    setSources((prev) => [
      ...prev,
      {
        id,
        name,
        url,
        enabled: true,
        builtin: false,
      },
    ]);
    setNewName("");
    setNewUrl("");
  };

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    try {
      const saved = await api.skinRegistrySaveSources(sources);
      toast(t("skins.store.sources.toastSaved"));
      onSaved?.(saved);
      onOpenChange(false);
    } catch (err) {
      const msg =
        err && typeof err === "object" && "message" in err
          ? String(err.message)
          : String(err);
      setError(msg);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Content size="md" className="skin-registry-dialog">
        <Dialog.Title className="ui-dialog-title">
          {t("skins.store.sources.title")}
        </Dialog.Title>
        <Dialog.Description className="ui-dialog-description">
          {t("skins.store.sources.desc")}
        </Dialog.Description>

        <ul
          className="skin-registry-list"
          aria-label={t("skins.store.sources.title")}
        >
          {sources.map((source) => (
            <li
              key={source.id}
              className="skin-registry-item"
              data-source-id={source.id}
            >
              <div className="skin-registry-item-info">
                <div className="skin-registry-item-head">
                  <Globe size={13} aria-hidden="true" />
                  <span className="skin-registry-item-name">{source.name}</span>
                  {source.builtin && (
                    <span className="skin-badge">
                      {t("skins.store.sources.builtinBadge")}
                    </span>
                  )}
                </div>
                <span className="skin-registry-item-url">{source.url}</span>
              </div>
              <div className="skin-registry-item-actions">
                <Switch
                  aria-label={t("skins.store.sources.toggleAria", {
                    name: source.name,
                  })}
                  checked={source.enabled}
                  disabled={loading || saving}
                  onCheckedChange={(checked) =>
                    handleToggle(source.id, checked)
                  }
                />
                {!source.builtin && (
                  <IconButton
                    label={t("skins.store.sources.deleteAria", {
                      name: source.name,
                    })}
                    disabled={loading || saving}
                    onClick={() => handleRemove(source.id)}
                  >
                    <Trash2 size={13} aria-hidden="true" />
                  </IconButton>
                )}
              </div>
            </li>
          ))}
        </ul>

        <div className="skin-registry-add-box">
          <h4 className="skin-studio-group-title">
            {t("skins.store.sources.addTitle")}
          </h4>
          <div className="skin-studio-form-grid">
            <div className="skin-studio-field">
              <label
                htmlFor="skin-registry-add-name"
                className="skin-studio-label"
              >
                {t("skins.store.sources.nameLabel")}
              </label>
              <Input
                id="skin-registry-add-name"
                value={newName}
                placeholder={t("skins.store.sources.namePlaceholder")}
                onChange={(event) => {
                  setNewName(event.target.value);
                  if (error) setError(null);
                }}
              />
            </div>
            <div className="skin-studio-field">
              <label
                htmlFor="skin-registry-add-url"
                className="skin-studio-label"
              >
                {t("skins.store.sources.urlLabel")}
              </label>
              <Input
                id="skin-registry-add-url"
                value={newUrl}
                placeholder={t("skins.store.sources.urlPlaceholder")}
                onChange={(event) => {
                  setNewUrl(event.target.value);
                  if (error) setError(null);
                }}
              />
            </div>
          </div>
          <div className="skin-registry-add-actions">
            <Button disabled={loading || saving} onClick={handleAddCustom}>
              <Plus size={13} aria-hidden="true" />
              {t("skins.store.sources.addBtn")}
            </Button>
          </div>
        </div>

        {error && (
          <p className="skin-import-error" role="alert">
            {error}
          </p>
        )}

        <DialogFooter>
          <Button
            variant="ghost"
            disabled={saving}
            onClick={() => onOpenChange(false)}
          >
            {t("skins.store.sources.cancel")}
          </Button>
          <Button
            variant="primary"
            disabled={loading || saving}
            onClick={() => void handleSave()}
          >
            {saving
              ? t("skins.store.sources.saving")
              : t("skins.store.sources.save")}
          </Button>
        </DialogFooter>
      </Dialog.Content>
    </Dialog.Root>
  );
}
