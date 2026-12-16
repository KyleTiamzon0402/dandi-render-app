#!/usr/bin/env bash
# Verify DandiRenderApp-Setup.exe payload + signatures (sandbox-side).
set -u
SETUP="${1:?usage: verify-installer.sh <Setup.exe>}"
RW="$HOME/workspace/render-worker"
fail=0
check() { if [ "$2" = 0 ]; then echo "PASS  $1"; else echo "FAIL  $1"; fail=1; fi; }

echo "== size / sha256 =="
ls -la "$SETUP"; sha256sum "$SETUP"

echo "== payload listing (7z: installer -> app-64.7z) =="
EXTRACT_DIR="$(mktemp -d -p "$HOME/workspace/render-worker/standalone/tmp")"
trap 'rm -rf "$EXTRACT_DIR"' EXIT
7z e -y -o"$EXTRACT_DIR" "$SETUP" '$PLUGINSDIR/app-64.7z' >/dev/null 2>&1
LIST="$(7z l "$EXTRACT_DIR/app-64.7z" 2>/dev/null | tr '\\' '/')"
for want in \
  'Dandi Render App.exe' \
  'resources/runtime/node/node.exe' \
  'resources/runtime/node/node_modules/npm/bin/npm-cli.js' \
  'resources/runtime/ffmpeg/ffmpeg.exe' \
  'resources/runtime/ffmpeg/ffprobe.exe' \
  'resources/runtime/chromium/chrome-headless-shell.exe' \
  'resources/engine/supervisor.mjs' \
  'resources/engine-seed/worker.mjs' \
  'resources/engine-seed/manifest.json' \
  'resources/remotion-seed/5c71cdfe0d4c8608/.install-complete' \
  'resources/remotion-seed/5c71cdfe0d4c8608/node_modules/@remotion/cli/remotion-cli.js' \
  'resources/remotion-seed/5c71cdfe0d4c8608/node_modules/@remotion/compositor-win32-x64-msvc/remotion.exe' \
  'resources/THIRD-PARTY-LICENSES.txt' \
  'resources/DandiRenderApp.cer' \
  'resources/app.asar' ; do
  echo "$LIST" | grep -qF "$want"; check "payload contains $want" $?
done
echo "$LIST" | grep -qiE '(^|[/ ])[^/ ]*private[^/ ]*\.(pem|key)( |$)|\.(pem|key)( |$)'; [ $? -ne 0 ]; check "no private key files in payload" $?
echo "payload entries: $(echo "$LIST" | grep -cE '^ *[0-9]{4}-')"

echo "== signatures (CAfile = our cert, as on Kyle's trusted laptop) =="
for f in "$SETUP" "$RW/desktop/dist/win-unpacked/Dandi Render App.exe"; do
  osslsigncode verify -CAfile "$RW/signing/codesign-cert.pem" -in "$f" > /tmp/verify-out.txt 2>&1
  grep -q "Signature verification: ok" /tmp/verify-out.txt; check "signature ok: $f" $?
  grep -E "Timestamp time|Subject:" /tmp/verify-out.txt | head -2
done
openssl x509 -in "$RW/signing/codesign-cert.pem" -noout -fingerprint -sha256
exit $fail
