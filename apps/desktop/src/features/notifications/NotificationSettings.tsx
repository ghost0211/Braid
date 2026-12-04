import { Switch } from "../../components/ui";
import {
  type NotificationKind,
  notificationLabels,
  useNotificationPreferences,
} from "./preferences";

/** Desktop notification switches embedded in General settings. */
export function NotificationSettings() {
  const { enabled, setEnabled } = useNotificationPreferences();
  return (
    <fieldset
      className="settings-group"
      aria-labelledby="desktop-notifications"
    >
      <div className="settings-row">
        <div className="settings-row-info">
          <span className="settings-row-label" id="desktop-notifications">
            桌面通知
          </span>
          <span className="settings-row-desc">窗口失焦时发送系统通知。</span>
        </div>
      </div>
      {(Object.keys(notificationLabels) as NotificationKind[]).map((kind) => (
        <div className="settings-row" key={kind}>
          <label
            className="settings-row-label"
            htmlFor={`desktop-notification-${kind}`}
          >
            {notificationLabels[kind]}
          </label>
          <div className="settings-row-control">
            <Switch
              id={`desktop-notification-${kind}`}
              checked={enabled[kind]}
              onCheckedChange={(checked) => setEnabled(kind, checked)}
            />
          </div>
        </div>
      ))}
    </fieldset>
  );
}
