#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
source_directory="${1:?Usage: apply-tmux-patches.sh SOURCE_DIRECTORY}"
for patch_file in "$SCRIPT_DIR/tmux-patches/startup-config-once.patch" \
                  "$SCRIPT_DIR/tmux-patches/local-workbench.patch" \
                  "$SCRIPT_DIR/tmux-patches/native-client.patch" \
                  "$SCRIPT_DIR/tmux-patches/rich-pane.patch" \
                  "$SCRIPT_DIR/tmux-patches/control-stability.patch" \
                  "$SCRIPT_DIR/tmux-patches/orca-backend.patch" \
                  "$SCRIPT_DIR/tmux-patches/fast-control-resize.patch" \
                  "$SCRIPT_DIR/tmux-patches/parked-window-ux.patch"; do
  patch -t -N -p1 -d "$source_directory" < "$patch_file"
done
