#!/bin/sh
# Build the native host architecture with the CLI beside the desktop executable.
set -eu
[ "$(uname -s)" = Darwin ] || { echo 'Run build:mac on macOS.' >&2; exit 1; }
cd "$(dirname "$0")/.."
# The shared bundler owns and cleans this staging directory.
if [ -e apps/desktop/src-tauri/bin ] || [ -L apps/desktop/src-tauri/bin ]; then
    echo 'The Tauri bin staging directory is already in use.' >&2
    exit 1
fi

version_override="${BRAID_RELEASE_VERSION:-}"
if [ -n "$version_override" ] && ! printf '%s\n' "$version_override" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'; then
    echo "Invalid BRAID_RELEASE_VERSION '$version_override'. Expected a SemVer version such as 0.7.6 or 0.7.6-beta.1." >&2
    exit 1
fi
release_tag="${BRAID_RELEASE_TAG:-}"
if [ -n "$release_tag" ] && ! printf '%s\n' "$release_tag" | grep -Eq '^[0-9A-Za-z._-]+$'; then
    echo "Invalid BRAID_RELEASE_TAG '$release_tag'. Use only letters, digits, '.', '_' and '-'." >&2
    exit 1
fi

case "${BRAID_CREATE_UPDATER:-}" in
    1) create_updater=1 ;;
    0) create_updater=0 ;;
    *)
        if [ -n "${TAURI_SIGNING_PRIVATE_KEY:-}" ]; then
            create_updater=1
        else
            create_updater=0
        fi
        ;;
esac
if [ "$create_updater" = 1 ] && [ -z "${TAURI_SIGNING_PRIVATE_KEY:-}" ]; then
    echo 'BRAID_CREATE_UPDATER=1 requires TAURI_SIGNING_PRIVATE_KEY.' >&2
    exit 1
fi

config_dir=""
stage=""
cleanup() {
    status=$?
    if [ -n "${stage:-}" ]; then
        rm -rf "$stage" || true
    fi
    if [ -n "${config_dir:-}" ]; then
        rm -rf "$config_dir" || true
    fi
    exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

tauri_adhoc=0
config_path=""
if [ -n "$version_override" ] || [ "$create_updater" = 1 ]; then
    config_dir=$(mktemp -d "${TMPDIR:-/tmp}/braid-macos-config.XXXXXXXX")
    config_path="$config_dir/tauri-release-override.json"
    config_json="{"
    separator=""
    if [ -n "$version_override" ]; then
        config_json="$config_json\"version\": \"$version_override\""
        separator=","
    fi
    if [ "$create_updater" = 1 ]; then
        config_json="$config_json$separator\"bundle\": {\"createUpdaterArtifacts\": true"
        if [ -z "${APPLE_SIGNING_IDENTITY:-}" ] && [ -z "${APPLE_CERTIFICATE:-}" ]; then
            # Sign ad-hoc inside Tauri so the updater archive wraps a signed .app.
            config_json="$config_json, \"macOS\": {\"signingIdentity\": \"-\"}"
            tauri_adhoc=1
        fi
        config_json="$config_json}"
    fi
    config_json="$config_json}"
    printf '%s\n' "$config_json" > "$config_path"
fi

if [ -n "$config_path" ]; then
    node scripts/build-bundle.mjs --bundles app --config "$config_path"
else
    node scripts/build-bundle.mjs --bundles app
fi
bundle=target/release/bundle
app="$bundle/macos/Braid.app"
cli="$app/Contents/MacOS/braid"
test -x "$cli"
# Do not replace a release signature when a signing identity has been supplied.
# For CI builds Tauri also signs ad-hoc inside the bundle step so the updater
# archive contains the signed application.
if [ -z "${APPLE_SIGNING_IDENTITY:-}" ] && [ -z "${APPLE_CERTIFICATE:-}" ] && [ "$tauri_adhoc" != 1 ]; then
    codesign --force --sign - --timestamp=none --identifier dev.braid.cli "$cli"
    codesign --force --sign - --timestamp=none \
        --entitlements apps/desktop/src-tauri/Entitlements.plist "$app"
fi
codesign --verify --deep --strict "$app"
"$cli" --help >/dev/null
version=$(plutil -extract CFBundleShortVersionString raw "$app/Contents/Info.plist")
if [ -n "$version_override" ] && [ "$version" != "$version_override" ]; then
    echo "Built version '$version' does not match BRAID_RELEASE_VERSION '$version_override'." >&2
    exit 1
fi
arch=$(uname -m)
artifact_label="${release_tag:-$version}"
if [ -n "$release_tag" ]; then
    dmg="$bundle/dmg/Braid-$artifact_label-macos-$arch.dmg"
else
    dmg="$bundle/dmg/Braid-$version-$arch.dmg"
fi

updater_archive=""
if [ "$create_updater" = 1 ]; then
    raw_archive="$bundle/macos/Braid.app.tar.gz"
    raw_sig="$raw_archive.sig"
    if [ ! -f "$raw_archive" ]; then
        echo "Expected updater archive not found at '$raw_archive'." >&2
        exit 1
    fi
    if [ ! -s "$raw_sig" ] || ! grep -q '[^[:space:]]' "$raw_sig"; then
        echo "Updater signature file '$raw_sig' is missing or empty." >&2
        exit 1
    fi
    updater_archive="$bundle/macos/Braid-$artifact_label-macos-$arch.app.tar.gz"
    updater_sig="$updater_archive.sig"
    if [ "$raw_archive" != "$updater_archive" ]; then
        mv "$raw_archive" "$updater_archive"
        mv "$raw_sig" "$updater_sig"
    fi
    if [ ! -s "$updater_sig" ] || ! grep -q '[^[:space:]]' "$updater_sig"; then
        echo "Updater signature file '$updater_sig' is missing or empty." >&2
        exit 1
    fi
fi

mkdir -p "$bundle/dmg"
stage=$(mktemp -d "$bundle/dmg/stage.XXXXXXXX")
ditto --noextattr --norsrc "$app" "$stage/Braid.app"
ln -s /Applications "$stage/Applications"
hdiutil create -quiet -volname Braid -fs HFS+ -srcfolder "$stage" -format UDZO -ov "$dmg"
hdiutil verify -quiet "$dmg"
if [ "$create_updater" = 1 ]; then
    printf 'Built %s, %s, %s and %s.sig\n' "$app" "$dmg" "$updater_archive" "$updater_archive"
else
    printf 'Built %s and %s\n' "$app" "$dmg"
fi
