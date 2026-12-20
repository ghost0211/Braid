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

node scripts/build-bundle.mjs --bundles app
bundle=target/release/bundle
app="$bundle/macos/Braid.app"
cli="$app/Contents/MacOS/braid"
test -x "$cli"
# Do not replace a release signature when a signing identity has been supplied.
if [ -z "${APPLE_SIGNING_IDENTITY:-}" ] && [ -z "${APPLE_CERTIFICATE:-}" ]; then
    codesign --force --sign - --timestamp=none --identifier dev.braid.cli "$cli"
    codesign --force --sign - --timestamp=none \
        --entitlements apps/desktop/src-tauri/Entitlements.plist "$app"
fi
codesign --verify --deep --strict "$app"
"$cli" --help >/dev/null
version=$(plutil -extract CFBundleShortVersionString raw "$app/Contents/Info.plist")
arch=$(uname -m)
mkdir -p "$bundle/dmg"
dmg="$bundle/dmg/Braid-$version-$arch.dmg"
stage=$(mktemp -d "$bundle/dmg/stage.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
ditto --noextattr --norsrc "$app" "$stage/Braid.app"
ln -s /Applications "$stage/Applications"
hdiutil create -quiet -volname Braid -fs HFS+ -srcfolder "$stage" -format UDZO -ov "$dmg"
hdiutil verify -quiet "$dmg"
printf 'Built %s and %s\n' "$app" "$dmg"
