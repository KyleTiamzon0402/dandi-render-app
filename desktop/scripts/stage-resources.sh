#!/usr/bin/env bash
# Stage build-resources/ for the standalone installer: everything the app
# needs, bundled. Vendor zips live in ../../standalone/vendor (downloaded
# once; see standalone/README.md for URLs + checksums).
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
RW="$(cd "$HERE/.." && pwd)"
VENDOR="$RW/standalone/vendor"
OUT="$HERE/build-resources"
rm -rf "$OUT"
mkdir -p "$OUT/runtime/node" "$OUT/runtime/ffmpeg" "$OUT/runtime/chromium" \
  "$OUT/engine" "$OUT/engine-seed" "$OUT/remotion-seed" "$OUT/licenses"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT

echo "== Node runtime (win x64, includes npm) =="
unzip -q "$VENDOR/node-win.zip" -d "$TMP"
NODE_SRC="$TMP/node-v24.19.0-win-x64"
cp "$NODE_SRC/node.exe" "$OUT/runtime/node/"
mkdir -p "$OUT/runtime/node/node_modules"
cp -r "$NODE_SRC/node_modules/npm" "$OUT/runtime/node/node_modules/"
cp "$NODE_SRC/LICENSE" "$OUT/licenses/Node-LICENSE.txt"
# npm trim: bundled docs/man are only read by `npm help`/`npm help-search`;
# ci/install/run never touch them. (~2.6MiB apparent)
rm -rf "$OUT/runtime/node/node_modules/npm/docs" \
       "$OUT/runtime/node/node_modules/npm/man"

echo "== ffmpeg (gyan.dev 9.1 essentials GPL win64; libx264+drawtext verified; ffmpeg+ffprobe only, no ffplay) =="
FFMPEG_ZIP="$VENDOR/ffmpeg-essentials.zip"
FFMPEG_SHA256="b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd"
echo "$FFMPEG_SHA256  $FFMPEG_ZIP" | sha256sum -c - \
  || { echo "ERROR: ffmpeg-essentials.zip sha256 mismatch"; exit 1; }
unzip -q "$FFMPEG_ZIP" '*/bin/ffmpeg.exe' '*/bin/ffprobe.exe' \
  '*/LICENSE' '*/README.txt' -d "$TMP"
FF_SRC="$(find "$TMP" -maxdepth 1 -type d -name 'ffmpeg-*' | head -1)"
cp "$FF_SRC/bin/ffmpeg.exe" "$FF_SRC/bin/ffprobe.exe" "$OUT/runtime/ffmpeg/"
test -f "$OUT/runtime/ffmpeg/ffmpeg.exe" && test -f "$OUT/runtime/ffmpeg/ffprobe.exe"
test ! -e "$OUT/runtime/ffmpeg/ffplay.exe"
cp "$FF_SRC/LICENSE" "$OUT/licenses/ffmpeg-LICENSE.txt"
# Build provenance (gyan README carries version + configure flags)
cp "$FF_SRC/README.txt" "$OUT/licenses/ffmpeg-README.txt"

echo "== Chromium headless shell (Chrome for Testing win64) =="
unzip -q "$VENDOR/chrome-headless-shell.zip" -d "$TMP"
CH_SRC="$TMP/chrome-headless-shell-win64"
cp -r "$CH_SRC/." "$OUT/runtime/chromium/"
# Keep en-US locale only. hyphen-data: KEPT deliberately (1.7MiB) — it is
# used for CSS hyphens/text layout in rendered pages; dropping it risks
# layout differences in user compositions for a trivial saving.
find "$OUT/runtime/chromium/locales" -type f ! -name 'en-US*' -delete 2>/dev/null || true
cp "$CH_SRC/LICENSE.headless_shell" "$OUT/licenses/Chromium-LICENSE.txt"
# Licence lives once, in licenses/; drop the 2.3MiB runtime duplicate.
rm -f "$OUT/runtime/chromium/LICENSE.headless_shell"

echo "== Engine: supervisor + worker seed =="
cp "$RW/app/DandiRenderApp/app/supervisor.mjs" "$OUT/engine/"
cp "$RW/app/DandiRenderApp/app/current/worker.mjs" "$OUT/engine-seed/"
python3 - "$OUT/engine-seed" <<'EOF'
import hashlib, json, re, sys, pathlib
d = pathlib.Path(sys.argv[1])
src = (d / 'worker.mjs').read_bytes()
version = re.search(rb"const VERSION = '([^']+)'", src).group(1).decode()
manifest = {"version": version, "sha256": hashlib.sha256(src).hexdigest(),
            "seededBy": "standalone-installer"}
(d / 'manifest.json').write_text(json.dumps(manifest, indent=2))
print(f"worker seed {version} sha256={manifest['sha256'][:16]}...")
EOF

echo "== Remotion engine seed cache (win32 node_modules) =="
SEED_SRC="$RW/standalone/engine-seed-cache"
for d in "$SEED_SRC"/*/; do
  hash="$(basename "$d")"
  mkdir -p "$OUT/remotion-seed/$hash"
  cp "$d/package.json" "$OUT/remotion-seed/$hash/"
  [ -f "$d/package-lock.json" ] && cp "$d/package-lock.json" "$OUT/remotion-seed/$hash/"
  cp -r "$d/node_modules" "$OUT/remotion-seed/$hash/"
  date -u +%FT%TZ > "$OUT/remotion-seed/$hash/.install-complete"
  echo "seeded cache $hash"
done
# Seed prune: type-only / doc / test payload the bundler never loads at
# render time. Deliberately NOT pruned: typescript + @typescript (kept
# whole, incl. lib *.d.ts), @babel, @rspack, @remotion/studio, and any
# examples/ dir (three/examples/jsm is a runtime import path).
# LICENSE*/NOTICE* markdown is kept for licence provenance.
python3 - "$OUT/remotion-seed" <<'EOF'
import pathlib, re, shutil, sys
root = pathlib.Path(sys.argv[1])
removed = {}
def size(p):
    return p.stat().st_size if p.is_file() else sum(
        f.stat().st_size for f in p.rglob('*') if f.is_file())
def drop(p, cat):
    removed[cat] = removed.get(cat, 0) + size(p)
    shutil.rmtree(p) if p.is_dir() else p.unlink()
def protected(parts):
    return parts[0] in ('typescript', '@typescript')
for nm in sorted(root.glob('*/node_modules')):
    # @types: type-only packages (top level and nested), never required at runtime
    for p in sorted(nm.rglob('@types'), key=lambda p: len(p.parts)):
        if p.is_dir() and p.exists() and not protected(p.relative_to(nm).parts):
            drop(p, '@types dirs')
    # test payloads (not examples/: three/examples is runtime-importable)
    for name in ('test', 'tests', '__tests__', 'fixtures', '__fixtures__'):
        for p in sorted(nm.rglob(name), key=lambda p: len(p.parts)):
            if p.is_dir() and p.exists() and not protected(p.relative_to(nm).parts):
                drop(p, 'test/tests/fixtures dirs')
    for p in list(nm.rglob('*')):
        if not p.is_file() or protected(p.relative_to(nm).parts):
            continue
        if p.name.endswith('.map'):
            drop(p, '*.map')
        elif re.search(r'\.d\.(ts|cts|mts)$', p.name):
            drop(p, '*.d.ts/cts/mts')
        elif p.name.endswith('.md') and not re.match(
                r'(LICENSE|LICENCE|NOTICE|COPYRIGHT)', p.name, re.I):
            drop(p, '*.md (excl. licence files)')
for cat, n in removed.items():
    print(f"seed prune {cat}: {n/1048576:.1f}MiB ({n} B)")
print(f"seed prune total: {sum(removed.values())/1048576:.1f}MiB "
      f"({sum(removed.values())} B)")
# Native binaries the renderer cannot start without
for pat in ('@remotion/compositor-win32*/**/*.exe',
            '@rspack/binding-win32*/*.node',
            '@esbuild/win32-x64/esbuild.exe'):
    hits = list(root.glob(f'*/node_modules/{pat}'))
    assert hits, f'missing after prune: {pat}'
    print(f"seed binary ok: {pat} -> {hits[0].name}")
EOF

echo "== Licences + cert =="
cp "$HERE/THIRD-PARTY-LICENSES.txt" "$OUT/"
# Public cert tracked as base64 text (signing/ with private keys never in repo)
if [ -f "$RW/signing/codesign-cert.cer" ]; then
  cp "$RW/signing/codesign-cert.cer" "$OUT/DandiRenderApp.cer"
else
  base64 -d "$HERE/package-files/DandiRenderApp.cer.b64" > "$OUT/DandiRenderApp.cer"
fi
cp "$HERE/package-files/Trust Dandi Certificate.bat" "$OUT/"
cp "$HERE/package-files/Remove Dandi Certificate.bat" "$OUT/"

echo "== staged sizes =="
du -sh "$OUT"/* "$OUT"/runtime/* 2>/dev/null
# Hard guard: no private keys in staged resources, ever.
if grep -rIl "PRIVATE KEY" "$OUT" --include='*.pem' --include='*.key' | grep .; then
  echo "ERROR: private key material in build-resources"; exit 1
fi
find "$OUT" -name '*.pem' -o -name '*private*' | grep . && { echo "ERROR: key-like file staged"; exit 1; } || true
echo "stage ok: $OUT"
