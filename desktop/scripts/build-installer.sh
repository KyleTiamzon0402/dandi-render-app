#!/usr/bin/env bash
# Build DandiRenderApp-Setup.exe (standalone, everything bundled).
# electron-builder's rcedit-ia32 crashes under this sandbox's wine, so:
# builder packs unsigned/unedited -> rcedit-x64 sets icon+metadata ->
# osslsigncode signs app exe -> builder NSIS from prepackaged dir ->
# osslsigncode signs installer. Same self-signed cert Kyle already trusts.
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
cd "$HERE"
export TMPDIR="${TMPDIR:-$HERE/../standalone/tmp}"
export WINEPREFIX="${WINEPREFIX:-$HERE/../standalone/wineprefix3}"
export WINEDEBUG=-all
mkdir -p "$TMPDIR"
VERSION="$(node -p "require('./package.json').version")"
echo "== building Dandi Render App v$VERSION installer =="

bash scripts/stage-resources.sh
rm -rf dist
npx electron-builder --win dir --x64

EXE="dist/win-unpacked/Dandi Render App.exe"
RCEDIT="$HOME/.cache/electron-builder/winCodeSign/winCodeSign-2.6.0/rcedit-x64.exe"
echo "== rcedit icon + version metadata =="
# NOTE: wine aborts (free(): invalid pointer) when TMPDIR points at the
# workspace; run rcedit with the default /tmp.
for attempt in 1 2 3 4 5; do
  if env -u TMPDIR wine "$RCEDIT" "$EXE" \
  --set-version-string FileDescription "Dandi Render App — standalone dashboard and GPU render engine" \
  --set-version-string ProductName "Dandi Render App" \
  --set-version-string LegalCopyright "Copyright 2026 Dandi" \
  --set-version-string CompanyName "Dandi" \
  --set-version-string InternalName "Dandi Render App" \
  --set-file-version "$VERSION" --set-product-version "$VERSION.0" \
    --set-icon assets/icon.ico; then break; fi
  echo "rcedit attempt $attempt failed (wine flake), retrying..."
  [ "$attempt" = 5 ] && { echo "rcedit failed after 5 attempts"; exit 1; }
  sleep 2
done

echo "== sign app exe =="
bash scripts/sign.sh "$EXE"

echo "== NSIS installer from prepackaged dir =="
# Custom NSIS script (build/installer-custom.nsi) generates the uninstaller
# at install time; builder's wine uninstaller-extraction is broken under
# this sandbox's seccomp (app-builder wine exec: bad system call).
printf 'DANDI-DUMMY-UNINSTALLER-PLACEHOLDER\n' > build/dummy-uninstaller.bin
python3 - "$HERE" <<'PYEOF'
import pathlib, sys
p = pathlib.Path('build/installer-custom.nsi'); s = p.read_text()
import re
s = re.sub(r'!define UNINSTALLER_OUT_FILE ".*?"',
  '!define UNINSTALLER_OUT_FILE "' + sys.argv[1] + '/build/dummy-uninstaller.bin"', s)
p.write_text(s)
PYEOF
# Custom script avoids builder wine step; wine breaks with workspace TMPDIR.
# (needs wine32:i386); wine breaks with workspace TMPDIR, so unset it.
env -u TMPDIR npx electron-builder --win nsis --x64 --prepackaged dist/win-unpacked

echo "== sign installer =="
bash scripts/sign.sh "dist/DandiRenderApp-Setup.exe"

ls -la dist/DandiRenderApp-Setup.exe
sha256sum dist/DandiRenderApp-Setup.exe
echo "build ok"
