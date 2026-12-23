import type { SkinSummary } from "@braid/protocol-ts";
import { Plus, Tag, X } from "lucide-react";
import { type FormEvent, useEffect, useMemo, useState } from "react";
import { Button, Dialog, DialogFooter, Input } from "../../components/ui";
import { useT } from "../../i18n";
import {
  addSkinUserTag,
  listAllUserSkinTags,
  MAX_USER_TAGS_PER_SKIN,
  removeSkinUserTag,
  skinTagKey,
  toggleSkinUserTag,
  useSkinUserTags,
} from "../../stores/skin-tags";
import {
  formatSkinTagLabel,
  getInstalledCardDisplayTags,
  PERSONAL_TAG_PRESET_KEYS,
} from "./skin-tags";

export interface SkinTagEditorDialogProps {
  skin: SkinSummary | null;
  displayName: string;
  onOpenChange: (open: boolean) => void;
}

/**
 * Lightweight modal for adding/removing personal custom tags on any installed skin
 * (built-in presets, downloaded community packages, or custom studio skins).
 */
export function SkinTagEditorDialog({
  skin,
  displayName,
  onOpenChange,
}: SkinTagEditorDialogProps) {
  const t = useT();
  const userTagsMap = useSkinUserTags();
  const [draft, setDraft] = useState("");
  const skinId = skin?.id ?? null;

  useEffect(() => {
    if (skinId === null || skinId.length >= 0) {
      setDraft("");
    }
  }, [skinId]);

  const currentUserTags = useMemo(
    () => (skin ? (userTagsMap[skin.id] ?? []) : []),
    [skin, userTagsMap],
  );
  const currentUserKeys = useMemo(
    () => new Set(currentUserTags.map(skinTagKey)),
    [currentUserTags],
  );

  const packageTags = useMemo(
    () => (skin ? getInstalledCardDisplayTags(skin) : []),
    [skin],
  );

  const quickSuggestions = useMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    const push = (label: string) => {
      const key = skinTagKey(label);
      if (!key || seen.has(key)) return;
      seen.add(key);
      out.push(label);
    };
    for (const key of PERSONAL_TAG_PRESET_KEYS) {
      push(t(key));
    }
    for (const item of listAllUserSkinTags(userTagsMap)) {
      push(item.label);
    }
    return out;
  }, [t, userTagsMap]);

  const atLimit = currentUserTags.length >= MAX_USER_TAGS_PER_SKIN;

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!skin) return;
    if (addSkinUserTag(skin.id, draft)) {
      setDraft("");
    }
  };

  return (
    <Dialog.Root open={Boolean(skin)} onOpenChange={onOpenChange}>
      {skin && (
        <Dialog.Content size="sm" className="skin-tag-editor-dialog">
          <Dialog.Title className="ui-dialog-title">
            {t("skins.tags.editor.title", { name: displayName })}
          </Dialog.Title>
          <Dialog.Description className="ui-dialog-description">
            {t("skins.tags.editor.desc")}
          </Dialog.Description>

          <form className="skin-tag-editor-form" onSubmit={handleSubmit}>
            <Input
              aria-label={t("skins.tags.editor.inputAria")}
              placeholder={t("skins.tags.editor.inputPlaceholder")}
              value={draft}
              disabled={atLimit}
              onChange={(event) => setDraft(event.target.value)}
            />
            <Button
              type="submit"
              variant="primary"
              disabled={atLimit || !draft.trim()}
            >
              <Plus size={13} aria-hidden="true" />
              {t("skins.tags.editor.add")}
            </Button>
          </form>

          {atLimit && (
            <p className="skin-tag-editor-hint" role="status">
              {t("skins.tags.editor.limitReached", {
                max: MAX_USER_TAGS_PER_SKIN,
              })}
            </p>
          )}

          <section className="skin-tag-editor-section">
            <h3 className="skin-tag-editor-heading">
              {t("skins.tags.editor.personalTitle")}
            </h3>
            {currentUserTags.length === 0 ? (
              <p className="skin-tag-editor-empty">
                {t("skins.tags.editor.personalEmpty")}
              </p>
            ) : (
              <div className="skin-tag-editor-list">
                {currentUserTags.map((tag) => (
                  <span
                    key={tag}
                    className="skin-badge skin-badge--user-tag skin-tag-removable"
                  >
                    <Tag size={11} aria-hidden="true" />
                    <span>{tag}</span>
                    <button
                      type="button"
                      className="skin-tag-remove-btn"
                      aria-label={t("skins.tags.editor.removeAria", { tag })}
                      onClick={() => removeSkinUserTag(skin.id, tag)}
                    >
                      <X size={11} aria-hidden="true" />
                    </button>
                  </span>
                ))}
              </div>
            )}
          </section>

          <section className="skin-tag-editor-section">
            <h3 className="skin-tag-editor-heading">
              {t("skins.tags.editor.quickTitle")}
            </h3>
            <div className="skin-tag-editor-list">
              {quickSuggestions.map((label) => {
                const active = currentUserKeys.has(skinTagKey(label));
                return (
                  <button
                    key={label}
                    type="button"
                    className="skin-filter-chip skin-filter-chip--compact"
                    aria-pressed={active}
                    data-active={active || undefined}
                    disabled={!active && atLimit}
                    onClick={() => toggleSkinUserTag(skin.id, label)}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          </section>

          {packageTags.length > 0 && (
            <section className="skin-tag-editor-section">
              <h3 className="skin-tag-editor-heading">
                {t("skins.tags.editor.packageTitle")}
              </h3>
              <div className="skin-tag-editor-list">
                {packageTags.map((tag) => (
                  <span key={tag} className="skin-badge">
                    {formatSkinTagLabel(tag, t)}
                  </span>
                ))}
              </div>
            </section>
          )}

          <DialogFooter>
            <Button variant="primary" onClick={() => onOpenChange(false)}>
              {t("skins.tags.editor.done")}
            </Button>
          </DialogFooter>
        </Dialog.Content>
      )}
    </Dialog.Root>
  );
}
