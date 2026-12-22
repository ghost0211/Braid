import type { CustomWorkflowTemplate } from "@braid/protocol-ts";
import { AlertCircle, Upload } from "lucide-react";
import { type ChangeEvent, useEffect, useRef, useState } from "react";
import {
  Button,
  Dialog,
  DialogFooter,
  Textarea,
  toast,
} from "../../components/ui";
import { useT } from "../../i18n";
import { useWorkflowsStore } from "../../stores/workflows";

const MAX_IMPORT_BYTES = 256 * 1024;

interface WorkflowTemplateImportDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onImported: (template: CustomWorkflowTemplate) => void;
}

/** Modal dialog for safely importing a portable workflow template JSON by pasting or picking a .json file. */
export function WorkflowTemplateImportDialog({
  open,
  onOpenChange,
  onImported,
}: WorkflowTemplateImportDialogProps) {
  const t = useT();
  const importTemplate = useWorkflowsStore((state) => state.importTemplate);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const [jsonText, setJsonText] = useState("");
  const [fileName, setFileName] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);

  useEffect(() => {
    if (!open) {
      setJsonText("");
      setFileName(null);
      setErrorMessage(null);
      setImporting(false);
    }
  }, [open]);

  async function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (file.size > MAX_IMPORT_BYTES) {
      setErrorMessage(t("workflows.customTemplate.importFileTooLarge"));
      return;
    }
    try {
      const content = await file.text();
      setJsonText(content);
      setFileName(file.name);
      setErrorMessage(null);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    }
  }

  async function handleImport() {
    const trimmed = jsonText.trim();
    if (!trimmed || importing) return;
    try {
      JSON.parse(trimmed.replace(/^\uFEFF/, ""));
    } catch {
      setErrorMessage(t("workflows.customTemplate.importInvalidJson"));
      return;
    }
    setImporting(true);
    setErrorMessage(null);
    try {
      const imported = await importTemplate(trimmed);
      toast(
        t("workflows.customTemplate.importedToast", { name: imported.name }),
      );
      onImported(imported);
      onOpenChange(false);
    } catch (error) {
      const message =
        typeof error === "object" &&
        error !== null &&
        "message" in error &&
        typeof (error as { message: unknown }).message === "string"
          ? (error as { message: string }).message
          : String(error);
      setErrorMessage(message);
    } finally {
      setImporting(false);
    }
  }

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (!importing) onOpenChange(nextOpen);
      }}
    >
      <Dialog.Content
        size="md"
        className="workflow-import-dialog"
        data-testid="workflow-template-import-dialog"
      >
        <Dialog.Title className="ui-dialog-title">
          {t("workflows.customTemplate.importDialogTitle")}
        </Dialog.Title>
        <Dialog.Description className="ui-dialog-description">
          {t("workflows.customTemplate.importDialogDesc")}
        </Dialog.Description>

        <div className="workflow-import-body">
          <div className="workflow-import-toolbar">
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              className="workflow-import-file-input"
              aria-label={t("workflows.customTemplate.importFileAria")}
              onChange={(event) => void handleFileChange(event)}
            />
            <Button
              variant="default"
              disabled={importing}
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload size={13} aria-hidden="true" />
              <span>{t("workflows.customTemplate.importFileBtn")}</span>
            </Button>
            {fileName && <span className="workflow-chip">{fileName}</span>}
          </div>

          <div className="workflow-field">
            <label htmlFor="workflow-import-json-input">
              {t("workflows.customTemplate.importJsonLabel")}
            </label>
            <Textarea
              id="workflow-import-json-input"
              rows={9}
              className="workflow-import-textarea"
              value={jsonText}
              disabled={importing}
              placeholder={t("workflows.customTemplate.importJsonPlaceholder")}
              onChange={(event) => {
                setJsonText(event.target.value);
                if (errorMessage) setErrorMessage(null);
              }}
            />
          </div>

          {errorMessage && (
            <div className="workflow-editor-error" role="alert">
              <AlertCircle size={14} aria-hidden="true" />
              <span>{errorMessage}</span>
            </div>
          )}
        </div>

        <DialogFooter>
          <Button
            variant="ghost"
            disabled={importing}
            onClick={() => onOpenChange(false)}
          >
            {t("common.cancel")}
          </Button>
          <Button
            variant="primary"
            disabled={importing || !jsonText.trim()}
            onClick={() => void handleImport()}
          >
            {importing
              ? t("workflows.customTemplate.importing")
              : t("workflows.customTemplate.importConfirmBtn")}
          </Button>
        </DialogFooter>
      </Dialog.Content>
    </Dialog.Root>
  );
}
