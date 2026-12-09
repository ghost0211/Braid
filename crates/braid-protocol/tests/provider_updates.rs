use braid_protocol::{ProviderUpdateInfo, ProviderUpdateStatus};
use serde_json::json;

#[test]
fn provider_update_info_uses_camel_case_and_nullable_versions() {
    let wire = json!({
        "providerId": "ssh:build-host:agy",
        "status": "updateAvailable",
        "currentVersion": "1.5.27",
        "latestVersion": "1.5.28",
        "canAutoUpdate": true,
        "error": null,
        "checkedAt": 1730000000000_i64
    });
    let info: ProviderUpdateInfo = serde_json::from_value(wire.clone()).unwrap();
    assert_eq!(info.status, ProviderUpdateStatus::UpdateAvailable);
    assert_eq!(serde_json::to_value(info).unwrap(), wire);
}
