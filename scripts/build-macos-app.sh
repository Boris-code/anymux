#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
. "$SCRIPT_DIR/legacy-env.sh"
PACKAGE_DIR="$PROJECT_DIR/macos/Anymux"
DIST_DIR="${ANYMUX_DIST_DIR:-$PROJECT_DIR/dist/macos}"
CONFIGURATION="${ANYMUX_CONFIGURATION:-release}"
BUNDLE_RUNTIME="${ANYMUX_BUNDLE_RUNTIME:-1}"
IDENTITY="${ANYMUX_CODESIGN_IDENTITY:--}"
NOTARY_PROFILE="${ANYMUX_NOTARY_PROFILE:-}"
DISTRIBUTION="${ANYMUX_DISTRIBUTION:-0}"
ARCH="${ANYMUX_ARCH:-$(uname -m)}"
[[ "$ARCH" == x86_64 ]] && ARCH=x64
case "$ARCH" in arm64) MACHINE=arm64;; x64) MACHINE=x86_64;; *) echo "Unsupported architecture: $ARCH" >&2; exit 1;; esac
if [[ "$(uname -m)" == arm64 && "$MACHINE" == x86_64 ]]; then
  /usr/bin/arch -x86_64 /usr/bin/true 2>/dev/null || { echo 'Intel packaging requires a native Intel runner or an already installed Rosetta.' >&2; exit 1; }
  exec /usr/bin/arch -x86_64 /bin/bash "$0" "$@"
fi
[[ "$(uname -s)" == Darwin && "$(uname -m)" == "$MACHINE" ]] || { echo "Build on a native $MACHINE macOS runner." >&2; exit 1; }
if [[ "$DISTRIBUTION" == 1 ]]; then
  [[ "$IDENTITY" == 'Developer ID Application:'* && -n "$NOTARY_PROFILE" && "$BUNDLE_RUNTIME" == 1 ]] || {
    echo 'Public distribution requires the full runtime, a Developer ID Application identity and a notarytool keychain profile.' >&2; exit 1;
  }
fi
MINIMUM_MACOS="${ANYMUX_MINIMUM_MACOS:-13.5}"
export MACOSX_DEPLOYMENT_TARGET="$MINIMUM_MACOS"
SDK_VERSION="${ANYMUX_MACOS_SDK_VERSION:-$(xcrun --sdk macosx --show-sdk-version)}"
[[ -n "$SDK_VERSION" ]] || { echo 'Unable to determine macOS SDK version.' >&2; exit 1; }
mkdir -p "$DIST_DIR"
DIST_DIR="$(cd "$DIST_DIR" && pwd)"
WORK="$(mktemp -d "$DIST_DIR/.app-build.XXXXXX")"
APP_PATH="$WORK/Anymux.app"
trap 'rm -rf "$WORK"' EXIT

verify_macos_build_version() {
  local binary="$1" expected_minos="$2" expected_sdk="$3"
  local vtool_bin="${VTOOL_BIN:-/usr/bin/vtool}"
  local build_info minos sdk
  build_info="$("$vtool_bin" -show-build "$binary")"
  minos="$(printf '%s\n' "$build_info" | awk '$1 == "minos" { print $2; exit }')"
  sdk="$(printf '%s\n' "$build_info" | awk '$1 == "sdk" { print $2; exit }')"
  normalize_ver() { local v="$1"; while [[ "$v" == *.*.* && "$v" == *.0 ]]; do v="${v%.0}"; done; printf '%s' "$v"; }
  expected_minos="$(normalize_ver "$expected_minos")"
  expected_sdk="$(normalize_ver "$expected_sdk")"
  minos="$(normalize_ver "$minos")"
  sdk="$(normalize_ver "$sdk")"
  [[ "$minos" == "$expected_minos" ]] || {
    echo "Unexpected macOS minos on $binary: got '${minos:-missing}', expected '$expected_minos'" >&2
    return 1
  }
  [[ "$sdk" == "$expected_sdk" ]] || {
    echo "Unexpected macOS SDK version on $binary: got '${sdk:-missing}', expected '$expected_sdk'" >&2
    return 1
  }
}

SWIFT_BUILD_FLAGS=(
  --package-path "$PACKAGE_DIR"
  --configuration "$CONFIGURATION"
  --triple "$MACHINE-apple-macosx$MINIMUM_MACOS"
  -Xlinker -platform_version
  -Xlinker macos
  -Xlinker "$MINIMUM_MACOS"
  -Xlinker "$SDK_VERSION"
)
if [[ "${ANYMUX_SWIFTPM_DISABLE_SANDBOX:-0}" == 1 ]]; then
  SWIFT_BUILD_FLAGS+=(--disable-sandbox)
fi
swift build "${SWIFT_BUILD_FLAGS[@]}"
BIN_DIR="$(swift build "${SWIFT_BUILD_FLAGS[@]}" --show-bin-path)"
mkdir -p "$APP_PATH/Contents/MacOS" "$APP_PATH/Contents/Resources"
cp "$BIN_DIR/Anymux" "$APP_PATH/Contents/MacOS/Anymux"
cp -R "$BIN_DIR/SwiftTerm_SwiftTerm.bundle" "$APP_PATH/Contents/Resources/"
if [[ -f "$PACKAGE_DIR/Vendor/SwiftTerm/LICENSE" ]]; then cp "$PACKAGE_DIR/Vendor/SwiftTerm/LICENSE" "$APP_PATH/Contents/Resources/SwiftTerm-LICENSE.txt"; else cp "$PACKAGE_DIR/.build/checkouts/SwiftTerm/LICENSE" "$APP_PATH/Contents/Resources/SwiftTerm-LICENSE.txt"; fi
/usr/bin/lipo "$APP_PATH/Contents/MacOS/Anymux" -verify_arch "$MACHINE"
verify_macos_build_version "$APP_PATH/Contents/MacOS/Anymux" "$MINIMUM_MACOS" "$SDK_VERSION"
cp "$PACKAGE_DIR/Resources/Info.plist" "$APP_PATH/Contents/Info.plist"
plutil -replace LSMinimumSystemVersion -string "$MINIMUM_MACOS" "$APP_PATH/Contents/Info.plist"
if [[ -n "${ANYMUX_APP_VERSION:-}" ]]; then plutil -replace CFBundleShortVersionString -string "$ANYMUX_APP_VERSION" "$APP_PATH/Contents/Info.plist"; fi
if [[ -n "${ANYMUX_BUILD_NUMBER:-}" ]]; then plutil -replace CFBundleVersion -string "$ANYMUX_BUILD_NUMBER" "$APP_PATH/Contents/Info.plist"; fi
ICON_FILE="$(plutil -extract CFBundleIconFile raw "$APP_PATH/Contents/Info.plist")"
swift "$SCRIPT_DIR/generate-macos-icon.swift" "$WORK/AppIcon.iconset" "$PROJECT_DIR/plugins/ui/client/app-icon.png"
iconutil --convert icns --output "$APP_PATH/Contents/Resources/$ICON_FILE" "$WORK/AppIcon.iconset"
plutil -lint "$APP_PATH/Contents/Info.plist" >/dev/null

if [[ "$BUNDLE_RUNTIME" == 1 ]]; then
  ANYMUX_ARCH="$ARCH" ANYMUX_MINIMUM_MACOS="$MINIMUM_MACOS" \
    "$SCRIPT_DIR/bundle-macos-runtime.sh" "$APP_PATH/Contents/Resources/runtime"
fi

SIGN_FLAGS=(--force --sign "$IDENTITY")
if [[ "$IDENTITY" != - ]]; then
  if [[ "$IDENTITY" == 'Developer ID Application:'* || -n "$NOTARY_PROFILE" || "$DISTRIBUTION" == 1 ]]; then
    SIGN_FLAGS+=(--timestamp)
  else
    SIGN_FLAGS+=(--timestamp=none)
  fi
fi
# Local development certificates may have no Apple Team ID, which Hardened
# Runtime requires when Node loads its native addons. Distribution retains it.
if [[ "$IDENTITY" == 'Developer ID Application:'* || -n "$NOTARY_PROFILE" || "$DISTRIBUTION" == 1 ]]; then
  SIGN_FLAGS+=(--options runtime)
fi
cat > "$WORK/node-entitlements.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>com.apple.security.cs.allow-jit</key><true/></dict></plist>
PLIST
if [[ "$ARCH" == x64 ]]; then
  # V8's Intel memory-protection transition also needs this exception. Keep it
  # on the Node helper only; the app and native addons retain normal policy.
  /usr/libexec/PlistBuddy -c 'Add :com.apple.security.cs.allow-unsigned-executable-memory bool true' "$WORK/node-entitlements.plist"
fi
# Runtime checks have already executed these files. Install the signed bytes
# into new inodes before executing them again, avoiding macOS's old code cache.
sign_runtime_binary() {
  local binary="$1"
  shift
  codesign "${SIGN_FLAGS[@]}" "$@" "$binary"
  local signed_copy="${binary}.signed.$$"
  cp -p "$binary" "$signed_copy"
  mv -f "$signed_copy" "$binary"
}
if [[ -f "$SCRIPT_DIR/macos-executable-uuid.mjs" ]] && command -v node >/dev/null 2>&1; then
  node "$SCRIPT_DIR/macos-executable-uuid.mjs" "$APP_PATH/Contents/MacOS/Anymux" com.anymux.app Anymux
fi

if [[ "$BUNDLE_RUNTIME" == 1 ]]; then
  RUNTIME="$APP_PATH/Contents/Resources/runtime"
  # Sign nested executable code explicitly. All addons share the app's team.
  "$RUNTIME/bin/node" --input-type=module - "$RUNTIME" > "$WORK/macho-paths.txt" <<'JS'
import fs from 'node:fs'; import path from 'node:path';
const root=process.argv[2], manifest=JSON.parse(fs.readFileSync(path.join(root,'manifest.json'),'utf8'));
for(const name of manifest.machO) {
  if (name === 'bin/node' || name.startsWith('Helpers/')) continue;
  console.log(path.join(root, name));
}
JS
  while IFS= read -r binary; do sign_runtime_binary "$binary"; done < "$WORK/macho-paths.txt"
  sign_runtime_binary "$RUNTIME/bin/node" --entitlements "$WORK/node-entitlements.plist"
  if [[ -d "$RUNTIME/Helpers" ]]; then
    if [[ -d "$RUNTIME/Helpers/AnymuxTerminalHelper.app" ]]; then
      node "$SCRIPT_DIR/macos-helper-bundle.mjs" build \
        --source "$RUNTIME/bin/tmux" \
        --output "$RUNTIME/Helpers/AnymuxTerminalHelper.app" \
        --name "Anymux Terminal Helper" \
        --display-name "Anymux" \
        --executable "AnymuxTerminalHelper" \
        --minimum-macos "$MINIMUM_MACOS" \
        --app-info "$APP_PATH/Contents/Info.plist" \
        --icon "$APP_PATH/Contents/Resources/$ICON_FILE" \
        --identity "$IDENTITY" \
        --distribution "$DISTRIBUTION" >/dev/null
    fi
    if [[ -d "$RUNTIME/Helpers/AnymuxServiceHelper.app" ]]; then
      node "$SCRIPT_DIR/macos-helper-bundle.mjs" build \
        --source "$RUNTIME/bin/node" \
        --output "$RUNTIME/Helpers/AnymuxServiceHelper.app" \
        --name "Anymux Service Helper" \
        --display-name "Anymux" \
        --executable "AnymuxServiceHelper" \
        --minimum-macos "$MINIMUM_MACOS" \
        --app-info "$APP_PATH/Contents/Info.plist" \
        --icon "$APP_PATH/Contents/Resources/$ICON_FILE" \
        --entitlements "$WORK/node-entitlements.plist" \
        --identity "$IDENTITY" \
        --distribution "$DISTRIBUTION" >/dev/null
    fi
  fi
  ANYMUX_ARCH="$ARCH" ANYMUX_MINIMUM_MACOS="$MINIMUM_MACOS" \
    "$RUNTIME/bin/node" "$SCRIPT_DIR/verify-macos-runtime.mjs" "$RUNTIME" --write-manifest
fi
codesign "${SIGN_FLAGS[@]}" "$APP_PATH"
codesign --verify --deep --strict "$APP_PATH"

LABEL=development
if [[ -n "$NOTARY_PROFILE" ]]; then
  [[ "$IDENTITY" != - ]] || { echo 'Notarization requires a Developer ID signature.' >&2; exit 1; }
  ditto -c -k --keepParent "$APP_PATH" "$WORK/notarize.zip"
  NOTARY_ARGS=(--keychain-profile "$NOTARY_PROFILE")
  if [[ -n "${ANYMUX_NOTARY_KEYCHAIN:-}" ]]; then NOTARY_ARGS+=(--keychain "$ANYMUX_NOTARY_KEYCHAIN"); fi
  xcrun notarytool submit "$WORK/notarize.zip" "${NOTARY_ARGS[@]}" --wait --output-format json > "$WORK/notary-result.json"
  /usr/bin/plutil -extract status raw "$WORK/notary-result.json" | /usr/bin/grep -qx Accepted || { echo 'Apple notarization was not accepted.' >&2; exit 1; }
  xcrun stapler staple "$APP_PATH"
  xcrun stapler validate "$APP_PATH"
  spctl --assess --type execute "$APP_PATH"
  LABEL=notarized
fi
FINAL_APP="$DIST_DIR/Anymux.app"
rm -rf "$FINAL_APP"
mv "$APP_PATH" "$FINAL_APP"
ARCHIVE="$DIST_DIR/Anymux-macOS-$ARCH-$LABEL.zip"
rm -f "$ARCHIVE"
ditto -c -k --sequesterRsrc --keepParent "$FINAL_APP" "$ARCHIVE"
(cd "$DIST_DIR" && shasum -a 256 "$(basename "$ARCHIVE")" > "$(basename "$ARCHIVE").sha256")
echo "App: $FINAL_APP"
echo "Archive: $ARCHIVE"
if [[ "$LABEL" == development ]]; then
  echo 'Development artifact: not notarized; do not describe it as a Gatekeeper-ready public release.'
fi
