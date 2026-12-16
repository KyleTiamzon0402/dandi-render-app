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

# fetch <outfile> <url>
# Hardened against transient CDN/rate-limit failures (CI run 49837999753
# died here with curl exit 22 on a URL that works): retries with backoff
# on any error, connect timeout, resume of the partial file, download to
# <outfile>.part then atomic rename so a failed/partial download is never
# mistaken for a cached good one on the next run.
fetch() {
  local out="$1" url="$2"
  echo "fetching $out"
  echo "  from $url"
  if ! curl -fL \
      --retry 5 --retry-delay 10 --retry-all-errors \
      --connect-timeout 30 \
      -C - -o "$out.part" \
      "$url"; then
    echo "ERROR: failed to download $out from $url" >&2
    echo "       (partial file kept at $out.part for resume; rerun to retry)" >&2
    exit 1
  fi
  mv -f "$out.part" "$out"
  echo "  ok: $out ($(stat -c%s "$out" 2>/dev/null || stat -f%z "$out") bytes)"
}

if [ ! -f node-win.zip ]; then
  echo "== Node $NODE_VERSION win-x64 =="
  fetch node-win.zip \
    "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-win-x64.zip"
  fetch node-SHASUMS256.txt \
    "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt"
  grep "node-v$NODE_VERSION-win-x64.zip" node-SHASUMS256.txt \
    | sed "s|node-v$NODE_VERSION-win-x64.zip|node-win.zip|" | sha256sum -c -
fi

if [ ! -f chrome-headless-shell.zip ]; then
  echo "== Chrome Headless Shell $CHROME_VERSION win64 =="
  fetch chrome-headless-shell.zip \
    "https://storage.googleapis.com/chrome-for-testing-public/$CHROME_VERSION/win64/chrome-headless-shell-win64.zip"
fi

if [ ! -f ffmpeg-essentials.zip ]; then
  echo "== ffmpeg essentials (gyan.dev, GPL, libx264) =="
  # gyan.dev essentials build; stage-resources.mjs verifies the pinned
  # sha256 and fails the build on mismatch (upstream rotates builds —
  # if this trips, update the pin after verifying the new build).
  fetch ffmpeg-essentials.zip \
    "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip"
fi

echo "vendor ready in $VENDOR"
ls -lh "$VENDOR"
