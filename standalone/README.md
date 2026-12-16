# Dandi Render App — standalone installer (Phase 1)

One installer, everything bundled, no prerequisites. Free GitHub-style
download is the end goal; this build is the standalone foundation
(per-user pairing for other users comes later).

## Layout after install
- App: `%LOCALAPPDATA%\Programs\Dandi Render App\` (per-user, no admin)
  - `Dandi Render App.exe` — Electron shell, window is the dashboard
  - `resources\runtime\` — bundled Node 24.19.0 + npm 11.17.0,
    ffmpeg/ffprobe (BtbN GPL win64, libx264), Chrome Headless Shell 159
  - `resources\engine\supervisor.mjs` — trust root, never remotely updated
  - `resources\engine-seed\` — bundled worker (seeded into AppData)
  - `resources\remotion-seed\5c71cdfe0d4c8608\` — pre-bundled Remotion
    4.0.545 engine cache (win32 node_modules); first render needs no
    npm install
  - `resources\THIRD-PARTY-LICENSES.txt`, `licenses\`, public cert +
    Trust/Remove scripts (installer never silently trusts the cert)
- Data: `%LOCALAPPDATA%\Dandi Render App\` (Local, not Roaming — cache
  and jobs are large and machine/GPU-specific)
  - `config.json` — museIp, port, autoUpdate (active once GitHub owner set)
  - `data\` — jobs, remotion-cache, history.json, logs, heartbeat
  - `engine\current|previous|staging` — worker lives here so signed
    updates never write into the app folder; rollback preserved
- Start menu + desktop shortcut "Dandi Render App", uninstaller in
  Windows Apps; uninstall asks keep-vs-delete data (default keep,
  silent uninstall keeps).

## First run
1. Creates AppData layout + config.json (unpaired, port 8791);
   first-run wizard pairs museIp via Tailscale.
2. Migration: searches home/Desktop/Downloads/Documents (+ beside the
   exe) for `DandiRenderApp\data` or `dandi-render-worker`, copies
   history + Remotion cache (never moves, never overwrites newer
   AppData data), logs to `migration.log`.
3. Seeds worker into `engine\current` (never downgrades a newer
   remotely-updated worker; upgrade keeps `previous` for rollback).
4. Seeds bundled Remotion cache if not already present.
5. Starts supervisor with bundled Node; dashboard opens in-app.

## Build (Linux sandbox)
```
cd ~/workspace/render-worker/desktop
bash scripts/build-installer.sh
```
Stage resources → electron-builder win dir → rcedit-x64 (icon/metadata;
builder's rcedit-ia32 crashes under sandbox wine) → osslsigncode sign
app exe → NSIS assisted installer from prepackaged dir → sign installer.
Signing: existing self-signed cert CN=Dandi Render App, DigiCert
timestamp; private key only in `~/workspace/render-worker/signing/`.

Vendor downloads (in `standalone/vendor/`, not committed):
- node-v24.19.0-win-x64.zip — nodejs.org, sha256 verified vs SHASUMS256
- ffmpeg-master-latest-win64-gpl.zip — BtbN GitHub releases
  (GPL build required: renderer encodes with libx264; LGPL lacks it)
- chrome-headless-shell-win64.zip 159.0.8154.107 — Chrome for Testing
- Remotion seed: `npm ci --os=win32 --cpu=x64 --ignore-scripts` from the
  kit package.json/package-lock.json (hash 5c71cdfe0d4c8608)

## Auto-update readiness
electron-updater is bundled and configured for GitHub Releases
(placeholder owner in package.json publish config). It is a no-op until
`autoUpdate:true` + `githubOwner` are set in config.json — no errors,
no nagging in this build. Signed worker updates remain the engine
channel (supervisor-verified ed25519 bundles, AppData staging).

## Tests
- Worker suite: `app/tests/run-tests.mjs` — 42/42
- Shell: `desktop/tests/` lib + setup — 13/13
- Bundled win32 binaries executed under wine: node v24.19.0,
  npm 11.17.0, ffmpeg (libx264 present), Chrome 159 --version + GPU
  flags accepted. Full Chrome render under wine crashes (hwnd) — wine
  limit, not evidence about real Windows.
- Installer payload unpacked with 7z and inspected; signatures verified
  with osslsigncode (+ CAfile trust check).
- Untested until Kyle's laptop: actual install, Start-menu search,
  uninstall keep/delete prompt, tray, GPU/MX110 forcing, first render.
