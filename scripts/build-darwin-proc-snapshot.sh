#!/usr/bin/env bash
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Skipping darwin proc-snapshot build on non-macOS host." >&2
  exit 0
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
. "$SCRIPT_DIR/legacy-env.sh"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
SRC_FILE="$PROJECT_DIR/macos/proc-snapshot/anymux-proc-snapshot.c"

INSTALL_TO_DATA=0
OUTPUT_PATH="${DARWIN_PROC_HELPER_OUT:-}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --install)
      INSTALL_TO_DATA=1
      shift
      ;;
    --output)
      OUTPUT_PATH="$2"
      shift 2
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

if [[ -z "$OUTPUT_PATH" ]]; then
  if [[ "$INSTALL_TO_DATA" -eq 1 ]]; then
    OUTPUT_PATH="$(anymux_dir .local/share)/bin/anymux-proc-snapshot"
  else
    OUTPUT_PATH="$PROJECT_DIR/dist/darwin-proc-snapshot"
  fi
fi

mkdir -p "$(dirname "$OUTPUT_PATH")"
TMP_OUT="${OUTPUT_PATH}.tmp.$$"
trap 'rm -f "$TMP_OUT"' EXIT

cc -O2 -Wall -Wextra -Werror -std=c11 "$SRC_FILE" -o "$TMP_OUT"
strip -S "$TMP_OUT" 2>/dev/null || true
chmod 755 "$TMP_OUT"
if command -v codesign >/dev/null 2>&1; then
  codesign --force --sign - "$TMP_OUT" >/dev/null 2>&1 || true
fi
mv -f "$TMP_OUT" "$OUTPUT_PATH"

echo "Built macOS proc-snapshot helper: $OUTPUT_PATH"
