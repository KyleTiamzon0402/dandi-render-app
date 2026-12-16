# Dandi Render App

A standalone Windows desktop app that turns your PC's GPU into a private
render engine for [Muse](https://muse.ai). Muse sends coded video
projects over your private [Tailscale](https://tailscale.com) network;
the app renders them locally and sends the finished MP4 back. No cloud
render farm, no servers to operate, nothing opened to the internet.

<!-- TODO: add dashboard screenshot here (docs/screenshot.png) -->

## Install

1. Download `DandiRenderApp-Setup.exe` from the
   [latest GitHub Release](../../releases/latest).
2. Run it — per-user install, no admin needed. The app appears in the
   Start menu and on the desktop, with a proper uninstaller.
3. First launch runs a short setup wizard: it checks Tailscale is
   installed and signed in, finds your Muse device on your tailnet,
   pairs with it, and verifies the connection. Then the dashboard opens.

Everything is bundled — Node, ffmpeg, Chromium, and the Remotion engine
ship inside the installer. There are no prerequisites besides Tailscale
(free personal plan) and Muse itself.

> **SmartScreen note:** releases are signed with a self-signed Dandi
> certificate, so Windows may show "Windows protected your PC" on first
> download. Click *More info → Run anyway*, or verify the SHA256 in the
> release notes first. The public certificate and trust/remove scripts
> are included in the install folder if you prefer to trust it once.

## How updates work

You should never need to download an installer again after the first one:

- **App updates** — the shell checks GitHub Releases on launch and every
  4 hours, downloads new versions in the background, and prompts to
  restart. It never interrupts a running render: the prompt waits until
  the engine is idle. Data, cache, and history are preserved.
- **Engine updates** — the render worker updates separately through a
  cryptographically signed channel: Muse pushes a signed bundle over
  Tailscale, the supervisor verifies the signature and checksum before
  installing, refuses while a render is running, and rolls back
  automatically if the new version is unhealthy.

## How it works

```
Muse (sandbox) ──Tailscale──▶ Dandi Render App (your PC)
                              ├─ Electron shell (window = dashboard)
                              ├─ Supervisor (trust root, never remotely updated)
                              └─ Worker (queue, progress, cancel, watchdog)
                                   └─ Remotion + Chromium + ffmpeg on your GPU
```

- Listens **only** on your Tailscale interface (loopback before pairing)
  and only accepts connections from your paired Muse device or localhost.
- Dashboard shows live CPU/RAM/GPU/disk, current job progress and ETA,
  queue, persistent job history, and logs, with pause/cancel/prune/
  restart controls.
- Data lives in `%LOCALAPPDATA%\Dandi Render App`; the app itself in
  `%LOCALAPPDATA%\Programs\Dandi Render App`.

## Build from source

Requirements: Node 24, and on Linux `wine` + `osslsigncode` for the
signed installer build. See [RELEASING.md](RELEASING.md) for the full
release runbook.

```bash
cd desktop
npm install --no-audit --no-fund   # lockfile not tracked; this regenerates it
npm test                      # shell + setup + wizard tests
node ../app/tests/run-tests.mjs   # worker + supervisor suite
bash scripts/fetch-vendor.sh  # download bundled runtime zips (pinned)
bash scripts/build-installer.sh   # stage + pack + sign + NSIS installer
```

## Repository layout

| Path | What |
|---|---|
| `desktop/` | Electron shell, wizard, updater, installer scripts |
| `app/` | Worker + supervisor source and test suite |
| `standalone/` | Standalone-build notes, installer verification |
| `kit/` | Legacy loose-folder worker (pre-standalone) |
| `push-update.sh` | Build/sign/push a worker update over Tailscale |

Signing keys, vendor downloads, build output, and runtime data are
never committed (see `.gitignore`).

## Licences

- This project's own code: licence to be confirmed by the author before
  public release (no licence file yet — all rights reserved by default).
- Bundled third-party components (Electron, Node, ffmpeg GPL build,
  Chromium, Remotion, and others) keep their own licences; full notices
  ship in the installer as `THIRD-PARTY-LICENSES.txt` and `licenses/`.
- **Remotion note:** Remotion is free for individuals and small teams,
  but its terms treat distributed desktop apps specially. Confirm the
  correct Remotion licence for your situation before redistributing
  builds of this app.
