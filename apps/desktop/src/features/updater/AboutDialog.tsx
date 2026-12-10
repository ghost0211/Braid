import { ExternalLink, RefreshCw } from "lucide-react";
import braidIconUrl from "../../../src-tauri/icons/braid.svg";
import { reportError } from "../../app/actions";
import { Button, Dialog } from "../../components/ui";
import { useT } from "../../i18n";
import { GITHUB_REPO_URL, openExternalUrl, useUpdaterStore } from "./store";

/** Lightweight About dialog displaying Braid branding, version, repository link, and update check. */
export function AboutDialog() {
  const t = useT();
  const aboutOpen = useUpdaterStore((state) => state.aboutOpen);
  const closeAbout = useUpdaterStore((state) => state.closeAbout);
  const currentVersion = useUpdaterStore((state) => state.currentVersion);
  const status = useUpdaterStore((state) => state.status);
  const updateInfo = useUpdaterStore((state) => state.updateInfo);
  const checkForUpdates = useUpdaterStore((state) => state.checkForUpdates);

  function handleCheckUpdate() {
    closeAbout();
    void checkForUpdates({ openDialog: true });
  }

  function handleOpenGithub() {
    void openExternalUrl(GITHUB_REPO_URL).catch(reportError);
  }

  return (
    <Dialog.Root
      open={aboutOpen}
      onOpenChange={(open) => {
        if (!open) closeAbout();
      }}
    >
      <Dialog.Content className="about-dialog">
        <div className="about-hero">
          <img
            src={braidIconUrl}
            alt={t("about.logoAlt")}
            className="about-logo"
            width={56}
            height={56}
          />
          <div className="about-identity">
            <Dialog.Title asChild>
              <h2>Braid</h2>
            </Dialog.Title>
            <Dialog.Description className="about-subtitle">
              {t("about.subtitle")}
            </Dialog.Description>
            <div className="about-meta-row">
              <span className="updater-version-pill">
                {t("about.version", { version: currentVersion })}
              </span>
              {status === "available" && updateInfo && (
                <span className="about-update-hint">
                  {t("about.upgradeHint", { version: updateInfo.version })}
                </span>
              )}
            </div>
          </div>
        </div>

        <p className="about-copy">{t("about.copy")}</p>

        <div className="dialog-actions about-actions">
          <Button variant="ghost" onClick={handleOpenGithub}>
            <ExternalLink size={14} aria-hidden="true" />
            {t("about.githubRepo")}
          </Button>
          <div className="about-actions-right">
            <Button onClick={handleCheckUpdate}>
              <RefreshCw size={14} aria-hidden="true" />
              {t("settings.advanced.checkUpdates")}
            </Button>
            <Button variant="primary" onClick={closeAbout}>
              {t("common.close")}
            </Button>
          </div>
        </div>
      </Dialog.Content>
    </Dialog.Root>
  );
}
