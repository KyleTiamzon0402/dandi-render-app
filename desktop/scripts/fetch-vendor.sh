#!/usr/bin/env bash
# Download the pinned vendor zips the installer bundles, into
# standalone/vendor/ (gitignored). Versions are pinned to what the
# shipped installer was tested with; bump deliberately + retest.
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
VENDOR="$HERE/../standalone/vendor"
mkdir -p "$VENDOR"
cd "$VENDOR"

NODE_VERSION="24.19.0"
CHROME_VERSION="159.0.8154.107"

if [ ! -f node-win.zip ]; then
  echo "== Node $NODE_VERSION win-x64 =="
  curl -fL -o node-win.zip \
    "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-win-x64.zip"
  curl -fL -o node-SHASUMS256.txt \
    "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt"
  grep "node-v$NODE_VERSION-win-x64.zip" node-SHASUMS256.txt \
    | sed "s|node-v$NODE_VERSION-win-x64.zip|node-win.zip|" | sha256sum -c -
fi

if [ ! -f chrome-headless-shell.zip ]; then
  echo "== Chrome Headless Shell $CHROME_VERSION win64 =="
  curl -fL -o chrome-headless-shell.zip \
    "https://storage.googleapis.com/chrome-for-testing-public/$CHROME_VERSION/win64/chrome-headless-shell-win64.zip"
fi

if [ ! -f ffmpeg-essentials.zip ]; then
  echo "== ffmpeg essentials (gyan.dev, GPL, libx264) =="
  # gyan.dev essentials build; stage-resources.sh verifies the pinned
  # sha256 and fails the build on mismatch (upstream rotates builds —
  # if this trips, update the pin after verifying the new build).
  curl -fL -o ffmpeg-essentials.zip \
    "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip"
fi

echo "vendor ready in $VENDOR"
ls -lh "$VENDOR"
