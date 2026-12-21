#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
. "$PROJECT_DIR/scripts/legacy-env.sh"
export ANDROID_HOME="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}"
if [[ ! -d "$ANDROID_HOME" ]]; then
  echo "Android SDK not found; set ANDROID_HOME." >&2
  exit 1
fi
if [[ -z "${ANYMUX_URL:-}" && "${ANYMUX_USE_LOCAL_RELAY:-0}" == "1" ]]; then
  ROAMING_CFG="$(anymux_dir .config)/roaming.json"
  if [[ -f "$ROAMING_CFG" ]]; then
    ANYMUX_URL="$(node --input-type=module - "$ROAMING_CFG" <<'JS'
import { readFileSync } from 'node:fs';
try {
  const data = JSON.parse(readFileSync(process.argv[2], 'utf8'));
  const candidate = data?.relay?.pagesUrl || data?.relay?.pagesURL || data?.pagesUrl || data?.pagesURL || '';
  if (typeof candidate === 'string' && candidate.startsWith('https://')) {
    process.stdout.write(candidate);
  }
} catch {}
JS
)"
    export ANYMUX_URL
  fi
fi
export ANYMUX_URL="${ANYMUX_URL:-}"
if [[ -z "${NODE_BIN:-}" ]] && command -v node >/dev/null 2>&1; then
  export NODE_BIN="$(command -v node)"
fi
if [[ -z "${JAVA_HOME:-}" && -x /usr/libexec/java_home ]]; then
  export JAVA_HOME="$(/usr/libexec/java_home -v '17+')"
fi
# Bundle only the public CA, never the CA key. Override with an empty value to omit it.
export ANYMUX_CA_CERT="${ANYMUX_CA_CERT-$(anymux_dir .config)/ca/ca.crt}"
if [[ ! -f "$ANYMUX_CA_CERT" ]]; then export ANYMUX_CA_CERT=""; fi

"$PROJECT_DIR/android/gradlew" -p "$PROJECT_DIR/android" testDebugUnitTest lintDebug assembleDebug "$@"
DIST_DIR="${ANYMUX_ANDROID_DIST_DIR:-$PROJECT_DIR/dist/android}"
mkdir -p "$DIST_DIR"
cp "$PROJECT_DIR/android/app/build/outputs/apk/debug/app-debug.apk" "$DIST_DIR/Anymux.apk"
echo "$DIST_DIR/Anymux.apk"
