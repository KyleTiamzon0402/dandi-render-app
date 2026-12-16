# Releasing Dandi Render App

Goal: Kyle (and every user) installs **once** from GitHub Releases, then
the app updates itself. No more manual installer downloads, no split
parts, no join scripts.

## Two update channels — pick the right one

| Change | Channel | User action |
|---|---|---|
| Worker/engine only (`worker.mjs`) | Signed Tailscale push (`push-update.sh`) | None — installs itself, rolls back if unhealthy |
| Shell, wizard, bundled runtime, installer | GitHub Release + electron-updater | One click on "Restart and update" (deferred while rendering) |

Most improvements are worker-only and never need a release.

## One-time setup (Kyle)

1. Create a GitHub account (or connect GitHub in Muse) and an empty
   repository, suggested name **`dandi-render-app`**. Public vs private:
   **public** is required for free electron-updater downloads without
   tokens (private repos need an embedded token — do not do that).
   Public also matches the free-giveaway plan.
2. Tell Dandi the owner name. Dandi then:
   - sets `DEFAULT_GITHUB_OWNER` in `desktop/src/setup.cjs`,
   - sets `publish.owner` in `desktop/package.json`,
   - adds the remote and pushes this repo,
   - cuts the first release (below).
3. Kyle installs that first GitHub release **once** (the last manual
   download). Every version after that arrives via auto-update. His
   existing config/cache/history are preserved by the upgrade install;
   the wizard never appears on his migrated install.

## Cutting a shell release

1. Bump `version` in `desktop/package.json` (semver; tag must match).
   Bump worker `VERSION` too if the bundled seed changed.
2. Run tests: `cd desktop && npm test` and
   `node ../app/tests/run-tests.mjs` — all green, no exceptions.
3. Commit, tag `vX.Y.Z`, push tag.
4. Build + publish — choose one route:

   **Route A (recommended): signed local build, upload to Release.**
   Signing key never leaves the sandbox.
   ```bash
   cd desktop && bash scripts/build-installer.sh
   gh release create vX.Y.Z dist/DandiRenderApp-Setup.exe \
     dist/latest.yml dist/DandiRenderApp-Setup.exe.blockmap \
     --title "Dandi Render App vX.Y.Z" --notes "..."
   ```
   `latest.yml` + `.blockmap` are required by electron-updater
   (version + sha512 + differential download). Include the installer
   SHA256 in the release notes.

   **Route B: GitHub Actions** (`.github/workflows/release.yml`).
   Builds on `windows-latest` on tag push and drafts a Release.
   **Signing decision required from Kyle:** CI cannot use the Dandi
   self-signed key unless the private key is stored as a GitHub secret —
   that widens the key's exposure to GitHub's infrastructure. Options:
   (a) CI builds unsigned (SmartScreen warns; updater integrity still
   comes from HTTPS + sha512 in `latest.yml`), (b) Kyle explicitly
   approves storing the signing key as an encrypted repo secret,
   (c) stay on Route A. Default until Kyle decides: **Route A**.
   The workflow is provided ready but untested until its first run;
   treat the first CI release as a rehearsal, verify the draft assets
   before publishing.

5. Verify auto-update: previous version running → new release published
   → app logs "update available", downloads, prompts restart (only when
   idle) → relaunches on new version, data/cache intact. Check
   `/health` reports the expected worker version.

## Worker-only update (no release needed)

```bash
WORKER=http://<laptop-tailnet-ip>:8791 \
  ./push-update.sh app/DandiRenderApp/app/current/worker.mjs X.Y.Z
```

Builds, signs (ed25519, key in `signing/` — never committed), pushes,
verifies health. Refused while a render runs; auto-rollback on failure.

## Versioning

- Shell and worker version independently (`desktop/package.json` vs
  `const VERSION` in `worker.mjs`); the installer bundles a worker seed
  and never downgrades a newer remotely-updated worker.
- Tags are shell versions: `v2.1.0`, `v2.2.0`, …
- Never reuse a version number for different bits — electron-updater
  and the supervisor both key off versions + hashes.

## Pre-public-release checklist

- [ ] Author licence chosen for this repo's own code (README note)
- [ ] Remotion distributed-desktop-app licence confirmed
- [ ] `THIRD-PARTY-LICENSES.txt` current for bundled components
- [ ] No secrets in history: `git log -p | grep -iE 'private|token|secret'`
      plus a dedicated scanner (gitleaks) before first push
- [ ] Screenshot in README, release notes template
