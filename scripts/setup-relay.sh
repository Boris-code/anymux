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
ALLOW_CIDRS="${RELAY_ALLOW_CIDRS:-}"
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

EXTRA_CIDR_ARGS=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help) usage 0 ;;
    --publish) PUBLISH=1; shift ;;
    --allow-cidr)
      [[ $# -ge 2 ]] || usage 1
      EXTRA_CIDR_ARGS+=(--allow-cidr "$2")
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

if [[ -n "$ALLOW_CIDRS" ]]; then
  IFS=',' read -r -a _env_cidrs <<< "$ALLOW_CIDRS"
  for _c in "${_env_cidrs[@]}"; do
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

# Persist runtime roaming config in user config dir (0600), never inside the repo.
NORMALIZED_URL="$(node --input-type=module - "$BUILDER" "$ROAMING_JSON" "$DUCKDNS_DOMAIN" "$PORT" "$PAGES_URL" "$ALLOW_CIDRS" <<'JS'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

const [builderPath, roamingPath, domain, port, pagesUrl, allowCidrsRaw] = process.argv.slice(2);
const { validateRelayInputs } = await import(pathToFileURL(builderPath).href);
const validated = validateRelayInputs({ domain, port, pagesUrl, allowCidrs: allowCidrsRaw });

let current = {};
if (existsSync(roamingPath)) {
  try {
    const parsed = JSON.parse(readFileSync(roamingPath, 'utf8'));
    if (parsed && typeof parsed === 'object') current = parsed;
  } catch {}
}

const next = {
  ...current,
  version: 1,
  updatedAt: Date.now(),
  relay: {
    ...(current.relay && typeof current.relay === 'object' ? current.relay : {}),
    enabled: true,
    domain: validated.fqdn,
    port: validated.port,
    pagesURL: validated.pagesUrl,
    allowCidrs: validated.allowCidrs,
  },
};

mkdirSync(dirname(roamingPath), { recursive: true, mode: 0o700 });
writeFileSync(roamingPath, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
try { chmodSync(roamingPath, 0o600); } catch {}
process.stdout.write(validated.pagesUrl);
JS
)"

echo "✓ Rendered relay site → $SITE_DIR"
echo "✓ Saved runtime roaming config → $ROAMING_JSON ($NORMALIZED_URL)"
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
