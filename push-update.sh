#!/usr/bin/env bash
# Build, sign and push a worker update to a Dandi Render App install.
# Usage:
#   push-update.sh <worker.mjs> <version>              build + sign + push + verify
#   push-update.sh <worker.mjs> <version> --build-only build + sign only (prints bundle path)
#   push-update.sh <worker.mjs> <version> --dry-run    same as --build-only
# Env: WORKER=http://<laptop-tailnet-ip>:8791 (required), NO_PROXY_WORKER=1 to skip
#      the Tailscale proxy, DANDI_SIGNING_KEY (default signing/update-private.pem
#      beside this script), OUT (bundle output path for build-only).
# Bundle: zip{worker.mjs, manifest.json{version,sha256,created}, manifest.sig}
# where manifest.sig is base64 ed25519 over the exact manifest.json bytes.
# The laptop supervisor verifies signature + sha256 before installing and
# rolls back if the new worker is unhealthy. Refused (409) while busy.
set -euo pipefail
SRC="${1:?usage: push-update.sh <worker.mjs> <version> [--build-only]}"
VERSION="${2:?usage: push-update.sh <worker.mjs> <version> [--build-only]}"
MODE="${3:-push}"
HERE="$(cd "$(dirname "$0")" && pwd)"
KEY="${DANDI_SIGNING_KEY:-$HERE/signing/update-private.pem}"
WORKER="${WORKER:-}"
if [ "$MODE" = "push" ] && [ -z "$WORKER" ]; then
  echo "set WORKER=http://<laptop-tailnet-ip>:8791" >&2; exit 1
fi
[ -f "$SRC" ] || { echo "no such file: $SRC"; exit 1; }
[ -f "$KEY" ] || { echo "signing key not found: $KEY"; exit 1; }
node --check "$SRC" || { echo "worker.mjs fails node --check — not shipping"; exit 1; }
grep -q "const VERSION = '$VERSION'" "$SRC" || {
  echo "WARNING: $SRC does not contain const VERSION = '$VERSION'"; }

STAGE="$(mktemp -d)"; trap 'rm -rf "$STAGE"' EXIT
cp "$SRC" "$STAGE/worker.mjs"
SRC="$STAGE/worker.mjs" VERSION="$VERSION" KEY="$KEY" STAGE="$STAGE" node -e '
const fs = require("fs"), crypto = require("crypto");
const worker = fs.readFileSync(process.env.SRC);
const manifest = {
  version: process.env.VERSION,
  sha256: crypto.createHash("sha256").update(worker).digest("hex"),
  created: new Date().toISOString(),
  file: "worker.mjs",
};
const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n");
fs.writeFileSync(process.env.STAGE + "/manifest.json", manifestBytes);
const sig = crypto.sign(null, manifestBytes,
  crypto.createPrivateKey(fs.readFileSync(process.env.KEY)));
fs.writeFileSync(process.env.STAGE + "/manifest.sig", sig.toString("base64") + "\n");
console.log("manifest:", JSON.stringify(manifest));
'
BUNDLE="${OUT:-$HERE/app/build/update-$VERSION.zip}"
mkdir -p "$(dirname "$BUNDLE")"
(cd "$STAGE" && zip -qr "$BUNDLE" worker.mjs manifest.json manifest.sig && unzip -tq "$BUNDLE" >/dev/null)
echo "signed bundle: $BUNDLE ($(du -h "$BUNDLE" | cut -f1))"

if [ "$MODE" = "--build-only" ] || [ "$MODE" = "--dry-run" ]; then
  echo "build-only: not pushing."
  exit 0
fi

CURL=(curl -s --fail-with-body --max-time 30)
if [ -z "${NO_PROXY_WORKER:-}" ]; then
  PROXY="${HTTPS_PROXY%:*}:3130"
  CURL+=(--proxy "$PROXY")
fi
echo "pushing update $VERSION to $WORKER ..."
RESP="$("${CURL[@]}" -X POST --data-binary @"$BUNDLE" "$WORKER/update")" || {
  echo "push failed (409 = laptop busy rendering; retry when idle): $RESP"; exit 1; }
echo "staged: $RESP"
T0=$(date +%s)
while :; do
  sleep 2
  H="$("${CURL[@]}" --max-time 5 "$WORKER/health" 2>/dev/null || true)"
  V="$(printf '%s' "$H" | python3 -c 'import json,sys
try: print(json.load(sys.stdin).get("version",""))
except Exception: print("")' 2>/dev/null || true)"
  echo "[$(($(date +%s)-T0))s] health version=${V:-unreachable}"
  if [ "$V" = "$VERSION" ]; then
    echo "update confirmed: worker now reports v$VERSION"
    exit 0
  fi
  if [ $(( $(date +%s) - T0 )) -gt 180 ]; then
    echo "TIMEOUT: worker did not report v$VERSION within 180s."
    echo "It may have rejected the update or rolled back — check /health and the laptop window."
    exit 1
  fi
done
