#!/usr/bin/env bash
# Regenerate the pre-bundled Remotion engine seed cache (win32
# node_modules) from standalone/remotion-seed-manifest/. The cache hash
# directory name must match what the worker computes for the same
# package.json — currently 5c71cdfe0d4c8608. If dependencies change,
# update SEED_HASH here and in stage-resources expectations, then test
# a first render on a clean install.
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
RW="$(cd "$HERE/.." && pwd)"
SEED_HASH="${SEED_HASH:-5c71cdfe0d4c8608}"
DEST="$RW/standalone/engine-seed-cache/$SEED_HASH"
mkdir -p "$DEST"
cp "$RW/standalone/remotion-seed-manifest/package.json" "$DEST/"
# Lockfile is not tracked (too large for the upload route); use it if present.
[ -f "$RW/standalone/remotion-seed-manifest/package-lock.json" ] && \
  cp "$RW/standalone/remotion-seed-manifest/package-lock.json" "$DEST/"
cd "$DEST"
if [ -f package-lock.json ]; then
  npm ci --os=win32 --cpu=x64 --ignore-scripts
else
  npm install --os=win32 --cpu=x64 --ignore-scripts --no-audit --no-fund
fi
date -u +%FT%TZ > .install-complete
echo "seed cache ready: $DEST"
