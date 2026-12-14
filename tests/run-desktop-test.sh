#!/usr/bin/env bash
# Bundle the Desktop plugin against the test SDK shim and run the jsdom smoke test.
# Reuses the React/jsdom/esbuild already installed for Hermes Desktop:
#   apps/desktop/node_modules (react, react-dom, jsdom, esbuild).
# Set HERMES_DESKTOP_APP to .../hermes-agent/apps/desktop if it is not found automatically.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WIN_HERE="$(cygpath -m "$HERE")"

DESKTOP_APP_MIX="${HERMES_DESKTOP_APP:-}"
if [ -n "$DESKTOP_APP_MIX" ]; then
  DESKTOP_APP_MIX="${DESKTOP_APP_MIX%/}/"
  DESKTOP_APP_MIX="${DESKTOP_APP_MIX%/}"
elif [ -n "${LOCALAPPDATA:-}" ]; then
  cand="$(cygpath -m "$LOCALAPPDATA")/hermes/hermes-agent/apps/desktop"
  [ -d "$(cygpath -u "$cand")" ] && DESKTOP_APP_MIX="$cand"
fi
if [ -z "${DESKTOP_APP_MIX:-}" ]; then
  for cand in "$HOME/AppData/Local/hermes/hermes-agent/apps/desktop" "$HOME/.hermes/hermes-agent/apps/desktop"; do
    if [ -d "$cand" ]; then DESKTOP_APP_MIX="$(cygpath -m "$cand")"; break; fi
  done
fi
if [ -z "${DESKTOP_APP_MIX:-}" ] || [ ! -d "$(cygpath -u "$DESKTOP_APP_MIX")" ]; then
  echo "Hermes Desktop app dir not found. Set HERMES_DESKTOP_APP=/path/to/hermes-agent/apps/desktop" >&2
  exit 1
fi

DESKTOP_APP="$(cygpath -u "$DESKTOP_APP_MIX")"
ESBUILD="$DESKTOP_APP_MIX/node_modules/esbuild/bin/esbuild"
BUNDLE="$DESKTOP_APP_MIX/node_modules/.mm-desktop-test.mjs"
TESTFILE="$DESKTOP_APP_MIX/.mm-desktop.test.mjs"
BUNDLE_U="$(cygpath -u "$BUNDLE")"
TESTFILE_U="$(cygpath -u "$TESTFILE")"

if [ ! -f "$(cygpath -u "$ESBUILD")" ] || [ ! -d "$DESKTOP_APP/node_modules/react" ]; then
  echo "esbuild/react not found under $DESKTOP_APP_MIX/node_modules (is Hermes Desktop's dev install present?)" >&2
  exit 1
fi

cleanup() { rm -f "$BUNDLE_U" "$TESTFILE_U"; }
trap cleanup EXIT

node "$ESBUILD" "$WIN_HERE/desktop-entry.mjs" \
  --bundle --format=esm --platform=node \
  --external:react --external:react/jsx-runtime \
  --alias:@hermes/plugin-sdk="$WIN_HERE/sdk-shim.mjs" \
  --outfile="$BUNDLE"

cp "$HERE/desktop.test.mjs" "$TESTFILE_U"
cd "$DESKTOP_APP"
node --test --experimental-test-isolation=none "$TESTFILE"
