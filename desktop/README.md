# Dandi Render App — desktop shell

Electron shell v2.0.0 (standalone installer build; see
`../standalone/README.md` for the full architecture). The window IS the worker dashboard
(http://<tailscale-ip>:8791/); the shell auto-starts the render engine
(`app/supervisor.mjs`) if offline, captures its logs, and adds
menu/tray/auto-start. Dashboard improvements pushed via the signed
worker update appear in the app automatically.

## Layout
- `src/main.js` — shell (window, tray, menu, engine start/stop, splash)
- `src/preload.js` — minimal bridge, file:// splash page only
- `src/lib.cjs` — pure helpers (unit-tested in `tests/`)
- `src/splash.html` — starting/error/logs screen (house style)
- `assets/icon.png|ico` — app icon
- `package-files/` — Trust/Remove certificate bats + README-DESKTOP.txt
  shipped in the package
- `scripts/build.mjs` — @electron/packager build (win32|linux)
- `scripts/sign.sh` — sign exe with the Dandi self-signed cert

## Rebuild standalone installer
```
npm install
npm test
bash scripts/build-installer.sh   # stage + pack + rcedit + sign + NSIS + sign
bash ../standalone/verify-installer.sh dist/DandiRenderApp-Setup.exe
```
Vendor zips must exist in `../standalone/vendor/` (see standalone README).
Custom NSIS script in `build/installer-custom.nsi` (uninstaller generated
at install time; builder wine step is broken under sandbox seccomp).

## Signing
Self-signed Authenticode cert CN=Dandi Render App, O=Dandi, RSA-3072,
codeSigning EKU, valid to 2031-12-15, DigiCert RFC3161 timestamp.
Private key ONLY in `~/workspace/render-worker/signing/codesign-private.pem`
(chmod 600, never packaged). Public cert `codesign-cert.cer` ships in
the package; Kyle trusts it once via `Trust Dandi Certificate.bat`
(fingerprint-checked). Future shell builds MUST sign with the same
key/cert so that trust carries over.
SHA256 fingerprint:
43:29:E6:87:72:CC:F8:70:09:0C:53:98:D1:F1:A6:9C:59:0D:97:21:72:94:2A:80:2C:C4:4B:B9:74:78:B7:01

## Local test
```
WORKER_BIND=127.0.0.1 WORKER_PORT=8792 node <install>/app/supervisor.mjs
DANDI_DASHBOARD_URL=http://127.0.0.1:8792/ DANDI_INSTALL_ROOT=<install> \
  xvfb-run -a node_modules/.bin/electron --no-sandbox --disable-gpu .
# DANDI_SCREENSHOT=/path.png captures the dashboard and quits
```
