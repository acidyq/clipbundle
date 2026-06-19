#!/usr/bin/env bash
# -----------------------------------------------------------------------------
# Deploy ClipBundle to here.now in one command.
#
#   ./deploy.sh
#
# Re-stages a clean copy of the project (an explicit allowlist — node_modules,
# caches, credentials, and memory are never included) and pushes it to the
# pinned here.now slug. The landing page (web/index.html) becomes the site root;
# the README, docs, and source are published alongside it so every file the
# landing page links to resolves.
# -----------------------------------------------------------------------------
set -euo pipefail

# The here.now site slug. Filled in after the first publish so every later run
# updates the same site. Leave empty to create a brand-new site.
SLUG="smooth-cottage-caay"

# Files / directories to publish (relative to this script). Allowlist, not
# denylist: nothing else is ever staged.
INCLUDE=(
  "README.md"
  "package.json"
  "tsconfig.json"
  "vitest.config.ts"
  "docs"
  "src"
  "reference"
  "__tests__"
)

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STAGE="$ROOT/.deploy/site"
PUBLISH="${HERENOW_PUBLISH:-$HOME/.claude/skills/here-now/scripts/publish.sh}"

if [[ ! -x "$PUBLISH" && ! -f "$PUBLISH" ]]; then
  echo "error: here.now publish.sh not found at $PUBLISH" >&2
  echo "       set HERENOW_PUBLISH=/path/to/skills/here-now/scripts/publish.sh" >&2
  exit 1
fi

echo "▸ staging clean copy → $STAGE"
rm -rf "$ROOT/.deploy"
mkdir -p "$STAGE"

# The landing page is the site root.
cp "$ROOT/web/index.html" "$STAGE/index.html"

# Copy each allowlisted path, preserving structure.
for item in "${INCLUDE[@]}"; do
  if [[ -e "$ROOT/$item" ]]; then
    cp -R "$ROOT/$item" "$STAGE/"
  fi
done

echo "▸ publishing to here.now"
ARGS=(--client claude-code --title "ClipBundle" \
      --description "Drive an app with an LLM through copy/paste — the ffcall/1 protocol.")
if [[ -n "$SLUG" && "$SLUG" != "__SLUG__" ]]; then
  ARGS+=(--slug "$SLUG")
fi

# Run the helper, capturing output so we can handle one known edge: when NOTHING
# changed, here.now's publish.sh reports "uploading 0 files" and then trips over a
# BSD `seq 0 -1` quirk ("missing local file for null"). The previous (correct)
# version stays live, so a no-op deploy is a success, not a failure.
set +e
OUT="$(bash "$PUBLISH" "$STAGE" "${ARGS[@]}" 2>&1)"
CODE=$?
set -e
echo "$OUT"

if [[ $CODE -ne 0 ]]; then
  if grep -q "uploading 0 files" <<<"$OUT"; then
    echo "▸ no file changes since last deploy — site already up to date"
    exit 0
  fi
  echo "✗ publish failed (exit $CODE)" >&2
  exit "$CODE"
fi

echo "▸ done"
