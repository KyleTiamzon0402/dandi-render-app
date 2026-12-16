#!/usr/bin/env bash
# Sign a Windows exe with the Dandi self-signed code-signing certificate.
# Repeatable: future shell builds sign with the SAME key/cert, so the trust
# Kyle installs once on his laptop carries over.
# Private key lives ONLY in ~/workspace/render-worker/signing/ (never packaged).
# Usage: scripts/sign.sh <path-to-exe>
set -euo pipefail
EXE="${1:?usage: sign.sh <path-to-exe>}"
SIGN_DIR="$HOME/workspace/render-worker/signing"
CERT="$SIGN_DIR/codesign-cert.pem"
KEY="$SIGN_DIR/codesign-private.pem"
[ -f "$CERT" ] && [ -f "$KEY" ] || { echo "signing cert/key missing in $SIGN_DIR"; exit 1; }
command -v osslsigncode >/dev/null || { echo "osslsigncode not installed (apt-get install osslsigncode)"; exit 1; }

TMP="$(mktemp --suffix=.exe)"; rm -f "$TMP"  # osslsigncode refuses to overwrite
trap 'rm -f "$TMP"' EXIT
# RFC3161 timestamp so the signature stays valid after cert expiry (2031).
# Try public timestamp servers; fall back to no timestamp and say so.
SIGNED=""
for TS in "http://timestamp.digicert.com" "http://timestamp.sectigo.com"; do
  echo "signing with timestamp server $TS ..."
  rm -f "$TMP"
  if osslsigncode sign -certs "$CERT" -key "$KEY" -h sha256 \
      -n "Dandi Render App" -ts "$TS" -in "$EXE" -out "$TMP"; then
    if [ -s "$TMP" ]; then SIGNED="timestamped via $TS"; break; fi
  fi
  echo "timestamp via $TS failed, trying next..."
done
if [ -z "$SIGNED" ]; then
  echo "WARNING: no timestamp server reachable; signing WITHOUT timestamp."
  echo "Signature will stop validating when the cert expires (see README)."
  osslsigncode sign -certs "$CERT" -key "$KEY" -h sha256 \
    -n "Dandi Render App" -in "$EXE" -out "$TMP"
  SIGNED="no timestamp"
fi
mv "$TMP" "$EXE"
trap - EXIT
echo "signed: $EXE ($SIGNED)"
echo "--- verify (self-signed chain untrusted here is EXPECTED) ---"
osslsigncode verify -in "$EXE" || true
echo "--- cert fingerprint ---"
openssl x509 -in "$CERT" -noout -fingerprint -sha256
