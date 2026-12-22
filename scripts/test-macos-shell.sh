#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
PACKAGE_DIR="$PROJECT_DIR/macos/Anymux"
IDENTITY="${ANYMUX_CODESIGN_IDENTITY:--}"
TEST_DIRECTORY="$(mktemp -d "${TMPDIR:-/tmp}/anymux-self-test.XXXXXX")"
TEST_BINARY="$TEST_DIRECTORY/self-test"

cleanup() {
  rm -rf "$TEST_DIRECTORY"
}
trap cleanup EXIT

swiftc \
  "$PACKAGE_DIR/Sources/Anymux/PanelEndpoint.swift" \
  "$PACKAGE_DIR/Sources/Anymux/ServiceInspector.swift" \
  "$PACKAGE_DIR/Sources/Anymux/PanelTitlebarDragView.swift" \
  "$PACKAGE_DIR/Sources/Anymux/NativeAppearanceConfig.swift" \
  "$PACKAGE_DIR/Sources/Anymux/NativeBrowserLauncher.swift" \
  "$PACKAGE_DIR/Sources/Anymux/FullscreenEscapeGuard.swift" \
  "$PACKAGE_DIR/Sources/Anymux/NativeActivityState.swift" \
  "$PACKAGE_DIR/Tests/main.swift" \
  -o "$TEST_BINARY"

codesign --force --sign "$IDENTITY" "$TEST_BINARY" >/dev/null
"$TEST_BINARY"

TERMINAL_TEST_BINARY="$TEST_DIRECTORY/native-terminal-self-test"
swiftc -parse-as-library \
  "$PACKAGE_DIR/Sources/Anymux/NativeTerminalWire.swift" \
  "$PACKAGE_DIR/Tests/NativeTerminalWireTests.swift" \
  -o "$TERMINAL_TEST_BINARY"
codesign --force --sign "$IDENTITY" "$TERMINAL_TEST_BINARY" >/dev/null
"$TERMINAL_TEST_BINARY"

BRIDGE_TEST_BINARY="$TEST_DIRECTORY/native-bridge-self-test"
swiftc -parse-as-library \
  "$PACKAGE_DIR/Sources/Anymux/PanelEndpoint.swift" \
  "$PACKAGE_DIR/Sources/Anymux/NativeTerminalBridgePolicy.swift" \
  "$PACKAGE_DIR/Tests/NativeTerminalBridgeTests.swift" \
  -o "$BRIDGE_TEST_BINARY"
codesign --force --sign "$IDENTITY" "$BRIDGE_TEST_BINARY" >/dev/null
"$BRIDGE_TEST_BINARY"

LOCAL_BRIDGE_TEST_BINARY="$TEST_DIRECTORY/local-bridge-self-test"
swiftc -parse-as-library -swift-version 6 \
  "$PACKAGE_DIR/Sources/Anymux/PanelEndpoint.swift" \
  "$PACKAGE_DIR/Sources/Anymux/LocalTerminalBridge.swift" \
  "$PACKAGE_DIR/Tests/LocalTerminalBridgeTests.swift" \
  -o "$LOCAL_BRIDGE_TEST_BINARY"
codesign --force --sign "$IDENTITY" "$LOCAL_BRIDGE_TEST_BINARY" >/dev/null
"$LOCAL_BRIDGE_TEST_BINARY"

SETUP_TEST_BINARY="$TEST_DIRECTORY/setup-self-test"
swiftc -parse-as-library \
  "$PACKAGE_DIR/Sources/Anymux/PanelEndpoint.swift" \
  "$PACKAGE_DIR/Sources/Anymux/ServiceInspector.swift" \
  "$PACKAGE_DIR/Sources/Anymux/DesktopSetupManager.swift" \
  "$PACKAGE_DIR/Sources/Anymux/MacPermissionsManager.swift" \
  "$PACKAGE_DIR/Tests/DesktopSetupTests.swift" \
  -o "$SETUP_TEST_BINARY"
codesign --force --sign "$IDENTITY" "$SETUP_TEST_BINARY" >/dev/null
if "$SETUP_TEST_BINARY"; then
  :
else
  SETUP_EXIT_CODE=$?
  if [[ "$SETUP_EXIT_CODE" -eq 137 ]]; then
    echo "ERROR: compiled setup self-test received SIGKILL (137); compiled executable validation has not passed." >&2
    echo "Running the Swift source interpreter for supplemental logic checks; its result will not hide the execution failure." >&2
    SETUP_TEST_SOURCE="$TEST_DIRECTORY/setup-interpreted.swift"
    cat \
      "$PACKAGE_DIR/Sources/Anymux/PanelEndpoint.swift" \
      "$PACKAGE_DIR/Sources/Anymux/ServiceInspector.swift" \
      "$PACKAGE_DIR/Sources/Anymux/DesktopSetupManager.swift" \
      "$PACKAGE_DIR/Sources/Anymux/MacPermissionsManager.swift" > "$SETUP_TEST_SOURCE"
    sed '/^@main$/d' "$PACKAGE_DIR/Tests/DesktopSetupTests.swift" >> "$SETUP_TEST_SOURCE"
    printf '\nTask { @MainActor in await DesktopSetupSelfTests.main(); exit(0) }\ndispatchMain()\n' >> "$SETUP_TEST_SOURCE"
    if ! swift "$SETUP_TEST_SOURCE"; then
      echo "ERROR: supplemental interpreted setup checks also failed." >&2
    fi
  fi
  exit "$SETUP_EXIT_CODE"
fi

WAVE7A_TEST_BINARY="$TEST_DIRECTORY/wave7a-self-test"
swiftc -parse-as-library -swift-version 6 \
  "$PACKAGE_DIR/Sources/Anymux/PanelEndpoint.swift" \
  "$PACKAGE_DIR/Sources/Anymux/ServiceInspector.swift" \
  "$PACKAGE_DIR/Sources/Anymux/PanelTitlebarDragView.swift" \
  "$PACKAGE_DIR/Sources/Anymux/NativeNotifications.swift" \
  "$PACKAGE_DIR/Sources/Anymux/NativeTerminalWire.swift" \
  "$PACKAGE_DIR/Sources/Anymux/NativeTerminalConnection.swift" \
  "$PACKAGE_DIR/Sources/Anymux/DesktopSetupManager.swift" \
  "$PACKAGE_DIR/Sources/Anymux/MacPermissionsManager.swift" \
  "$PACKAGE_DIR/Tests/AnymuxTests/Wave7AFixesTests.swift" \
  -o "$WAVE7A_TEST_BINARY"
codesign --force --sign "$IDENTITY" "$WAVE7A_TEST_BINARY" >/dev/null
"$WAVE7A_TEST_BINARY"
