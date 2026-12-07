import { ExternalLink, RefreshCw } from "lucide-react";
import braidIconUrl from "../../../src-tauri/icons/braid.svg";
import { reportError } from "../../app/actions";
import { Button, Dialog } from "../../components/ui";
import { GITHUB_REPO_URL, openExternalUrl, useUpdaterStore } from "./store";

/** Lightweight About dialog displaying Braid branding, version, repository link, and update check. */
export function AboutDialog() {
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
            alt="Braid 图标"
            className="about-logo"
            width={56}
            height={56}
          />
          <div className="about-identity">
            <Dialog.Title asChild>
              <h2>Braid</h2>
            </Dialog.Title>
            <Dialog.Description className="about-subtitle">
              本地多 Coding Agent 并行工作台
            </Dialog.Description>
            <div className="about-meta-row">
              <span className="updater-version-pill">
                版本 v{currentVersion}
              </span>
              {status === "available" && updateInfo && (
                <span className="about-update-hint">
                  可升级至 v{updateInfo.version}
                </span>
              )}
            </div>
          </div>
        </div>

        <p className="about-copy">
          使用统一桌面界面并行编排 agy、Codex 与 Claude Code，保持会话、代码
          diff 与审批流清晰可控。
        </p>

        <div className="dialog-actions about-actions">
          <Button variant="ghost" onClick={handleOpenGithub}>
            <ExternalLink size={14} aria-hidden="true" />
            GitHub 仓库
          </Button>
          <div className="about-actions-right">
            <Button onClick={handleCheckUpdate}>
              <RefreshCw size={14} aria-hidden="true" />
              检查更新
            </Button>
            <Button variant="primary" onClick={closeAbout}>
              关闭
            </Button>
          </div>
        </div>
      </Dialog.Content>
    </Dialog.Root>
  );
}
