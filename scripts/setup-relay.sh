#!/usr/bin/env bash
# Render (and optionally publish) THIS deployment's relay page.
#
# All personal configuration (roaming.json, relay-site/, ca/) lives strictly
# under ~/.config/anymux/ (or legacy ~/.config/tmux-web-panel/) and NEVER
# inside the git repository.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
. "$SCRIPT_DIR/legacy-env.sh"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
BUILDER="$PROJECT_DIR/lib/relay-builder.js"
CONFIG_DIR="${ANYMUX_CONFIG_DIR:-$(anymux_dir .config)}"
CONFIG="${DUCKDNS_CONFIG:-$CONFIG_DIR/duckdns.env}"
ROAMING_JSON="${ROAMING_CONFIG:-$CONFIG_DIR/roaming.json}"
SITE_DIR="${RELAY_SITE_DIR:-$CONFIG_DIR/relay-site}"
CA_CRT="$CONFIG_DIR/ca/ca.crt"
PORT="${PANEL_PORT:-7681}"
ALLOW_CIDRS="${RELAY_ALLOW_CIDRS:-${ALLOW_CIDRS:-}}"
PUBLISH=0

usage() {
  cat <<EOF
Usage: $0 [--publish] [--allow-cidr <cidr>] [--help]

Renders the static relay site into $SITE_DIR via lib/relay-builder.js and
persists the runtime relay URL to $ROAMING_JSON (0600, outside the repo).
With --publish and a GitHub Pages URL, also pushes the rendered site via gh.

Environment:
  DUCKDNS_DOMAIN     Duck DNS subdomain or FQDN (falls back to $CONFIG)
  PANEL_PORT         Panel HTTPS port (default: 7681)
  PAGES_URL          Relay HTTPS URL, e.g. https://relay.example.com/ or https://YOU.github.io/relay/ (required)
  RELAY_SITE_DIR     Render output dir (default: $SITE_DIR)
  RELAY_ALLOW_CIDRS  Optional comma-separated extra allowed IPv4 CIDRs

Example:
  DUCKDNS_DOMAIN=mybox PAGES_URL=https://me.github.io/mybox-relay/ $0 --publish
EOF
  exit "${1:-1}"
}

CLI_CIDRS=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help) usage 0 ;;
    --publish) PUBLISH=1; shift ;;
    --allow-cidr)
      [[ $# -ge 2 ]] || usage 1
      CLI_CIDRS+=("$2")
      shift 2
      ;;
    *) usage 1 ;;
  esac
done

[[ -f "$BUILDER" ]] || { echo "Error: missing builder $BUILDER" >&2; exit 1; }
command -v node >/dev/null || { echo "Error: node is required" >&2; exit 1; }

_ENV_DUCKDNS_DOMAIN="${DUCKDNS_DOMAIN:-}"
if [[ -r "$CONFIG" ]]; then
  # shellcheck source=/dev/null
  set -a; . "$CONFIG"; set +a
fi
[[ -n "$_ENV_DUCKDNS_DOMAIN" ]] && DUCKDNS_DOMAIN="$_ENV_DUCKDNS_DOMAIN"
: "${DUCKDNS_DOMAIN:?set DUCKDNS_DOMAIN (or put it in $CONFIG)}"
: "${PAGES_URL:?set PAGES_URL, e.g. https://relay.example.com/ or https://YOU.github.io/relay/}"

ALL_CIDRS=()
if [[ -n "$ALLOW_CIDRS" ]]; then
  IFS=',' read -r -a _env_cidrs <<< "$ALLOW_CIDRS"
  for _c in "${_env_cidrs[@]}"; do
    [[ -n "$_c" ]] && ALL_CIDRS+=("$_c")
  done
fi
if [[ ${#CLI_CIDRS[@]} -gt 0 ]]; then
  for _c in "${CLI_CIDRS[@]}"; do
    [[ -n "$_c" ]] && ALL_CIDRS+=("$_c")
  done
fi
HAS_EXPLICIT_CIDRS=0
MERGED_ALLOW_CIDRS=""
if [[ ${#ALL_CIDRS[@]} -gt 0 ]]; then
  HAS_EXPLICIT_CIDRS=1
  MERGED_ALLOW_CIDRS="$(IFS=','; printf '%s' "${ALL_CIDRS[*]}")"
fi

# Persist runtime roaming config in user config dir (0600) BEFORE rendering
# relay-site so index.html mtime >= roaming.json updatedAt, and preserve any
# existing relay.allowCidrs when neither env nor CLI overrides them.
ROAMING_STORE="$PROJECT_DIR/lib/roaming-config.js"
ROAMING_SAVED="$(node --input-type=module - "$BUILDER" "$ROAMING_STORE" "$CONFIG_DIR" "$ROAMING_JSON" "$DUCKDNS_DOMAIN" "$PORT" "$PAGES_URL" "$HAS_EXPLICIT_CIDRS" "$MERGED_ALLOW_CIDRS" <<'JS'
import { pathToFileURL } from 'node:url';

const [
  builderPath,
  storePath,
  configDir,
  roamingPath,
  domain,
  port,
  pagesUrl,
  hasExplicitCidrs,
  allowCidrsRaw,
] = process.argv.slice(2);
const { validateRelayInputs } = await import(pathToFileURL(builderPath).href);
const { writeRoamingConfig } = await import(pathToFileURL(storePath).href);
const explicit = hasExplicitCidrs === '1';
const validated = validateRelayInputs({
  domain,
  port,
  pagesUrl,
  allowCidrs: explicit ? allowCidrsRaw : [],
});

const relayPatch = {
  pagesUrl: validated.pagesUrl,
  port: validated.port,
};
if (explicit) {
  relayPatch.allowCidrs = validated.allowCidrs;
}

const saved = writeRoamingConfig(
  { configDir, roamingPath, env: {} },
  {
    duckdns: { domain: validated.fqdn },
    relay: relayPatch,
  },
);
const outUrl = saved.relay.pagesUrl || validated.pagesUrl;
const outCidrs = Array.isArray(saved.relay.allowCidrs) ? saved.relay.allowCidrs.join(',') : '';
process.stdout.write(`${outUrl}\n${outCidrs}\n`);
JS
)"

NORMALIZED_URL=""
EFFECTIVE_ALLOW_CIDRS=""
{
  IFS= read -r NORMALIZED_URL
  IFS= read -r EFFECTIVE_ALLOW_CIDRS || true
} <<< "$ROAMING_SAVED"

EXTRA_CIDR_ARGS=()
if [[ -n "$EFFECTIVE_ALLOW_CIDRS" ]]; then
  IFS=',' read -r -a _effective_cidrs <<< "$EFFECTIVE_ALLOW_CIDRS"
  for _c in "${_effective_cidrs[@]}"; do
    [[ -n "$_c" ]] && EXTRA_CIDR_ARGS+=(--allow-cidr "$_c")
  done
fi

BUILD_ARGS=(
  --out "$SITE_DIR"
  --domain "$DUCKDNS_DOMAIN"
  --port "$PORT"
  --pages-url "$PAGES_URL"
)
if [[ -r "$CA_CRT" ]]; then
  BUILD_ARGS+=(--ca "$CA_CRT")
else
  echo "⚠ no CA cert at $CA_CRT — ca.crt will be omitted until local-ca.sh runs" >&2
fi
if [[ ${#EXTRA_CIDR_ARGS[@]} -gt 0 ]]; then
  BUILD_ARGS+=("${EXTRA_CIDR_ARGS[@]}")
fi

BUILD_JSON="$(node "$BUILDER" "${BUILD_ARGS[@]}")"

echo "✓ Saved runtime roaming config → $ROAMING_JSON ($NORMALIZED_URL)"
echo "✓ Rendered relay site → $SITE_DIR"
if [[ -n "$BUILD_JSON" ]]; then
  :
fi

if [[ "$PUBLISH" == 1 ]]; then
  repo="$(printf '%s' "$NORMALIZED_URL" | sed -n 's|^https://\([^/]*\)\.github\.io/\([^/]*\)/.*|\1/\2|p')"
  if [[ -z "$repo" ]]; then
    echo "ℹ $NORMALIZED_URL is a custom HTTPS host (not *.github.io); upload $SITE_DIR to your static host manually."
  else
    command -v gh >/dev/null || { echo "Error: --publish to GitHub Pages needs the gh CLI" >&2; exit 1; }
    gh repo view "$repo" >/dev/null 2>&1 || gh repo create "$repo" --public >/dev/null
    cd "$SITE_DIR"
    [[ -d .git ]] || git init -q -b main
    git remote get-url origin >/dev/null 2>&1 || git remote add origin "git@github.com:${repo}.git"
    git add -A
    git -c user.name="${GIT_AUTHOR_NAME:-relay-setup}" -c user.email="${GIT_AUTHOR_EMAIL:-relay-setup@localhost}" \
      commit -q -m "Render relay page" || echo "(no changes to commit)"
    git push -q -u origin main
    gh api -X POST "repos/${repo}/pages" -f 'source[branch]=main' -f 'source[path]=/' >/dev/null 2>&1 \
      || echo "(Pages already enabled or needs a moment)"
    echo "✓ Published to $NORMALIZED_URL (Pages build takes ~1 min, edge cache ~10 min)"
  fi
fi

echo ""
echo "Note: Anymux's built-in lan-ip-sync service automatically tracks LAN IP, DuckDNS, and TLS certificates without an external launchd agent."
