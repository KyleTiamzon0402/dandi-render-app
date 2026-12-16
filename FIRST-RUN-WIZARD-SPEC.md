# Dandi Render App — First-Run Tailscale Setup Wizard (spec)

Decision: Kyle, 2026-12-16 — keep Tailscale as a required tool; build a
first-run setup wizard. The app is local/standalone (everything bundled,
no servers needed to use it); Tailscale is only the private pipe between
the user's Muse and the app. No relay server (Kyle operates no infra).

## When it shows
- First launch with no completed pairing in config.
- Never forced on an existing/migrated install that already has a working
  pairing (e.g. Kyle's laptop: config museIp + history/cache migration) —
  go straight to dashboard.
- Re-runnable anytime from app menu/settings ("Connection setup").
- Dashboard must remain reachable locally even if pairing is incomplete;
  engine simply reports "not connected to Muse yet" instead of failing.

## Wizard steps (state machine, auto-advance on detection, poll ~2s)
1. **Welcome** — one screen: app runs locally, renders on this PC's GPU,
   Tailscale is the private connection to Muse. Button: Get started.
2. **Tailscale installed?** Detect `tailscale.exe` (Program Files path /
   PATH) and/or the Tailscale service. If missing: button opens the
   official Tailscale Windows download page; wizard keeps polling and
   advances automatically once detected. No bundled Tailscale binary.
3. **Tailscale connected?** Run `tailscale status --json` (bundled Node
   child process, short timeout). States:
   - BackendState Running + Self has a 100.64.0.0/10 address → advance.
   - NeedsLogin / Stopped → instruct: open Tailscale, sign in (same
     account they will approve Muse on), click Connect. Button opens
     the Tailscale app. Poll until Running.
4. **Find Muse** — from the same status JSON, find peer(s) whose
   hostname is `muse` (Muse requests that name on the tailnet).
   - Exactly one → candidate pairing.
   - None → instruct: ask Muse in chat to connect to your Tailscale
     network and approve the link it gives you; wizard polls and
     advances when the peer appears. (Muse VM is client-only: it dials
     out to the app; the app never dials Muse.)
   - Multiple → picker list (name, IP, last seen); user chooses.
5. **Pair & verify** — save chosen peer IP as `museIp` in AppData
   config.json (replacing the hard-coded Kyle default for new users),
   mark `wizardCompleted`, (re)start engine bound to this machine's
   tailnet IP only, health-check the local engine, then show
   "Connected to Muse" and open the dashboard.

## Security invariants (do not weaken)
- Engine binds the tailnet interface only (plus loopback for the local
  dashboard if needed); never 0.0.0.0/public.
- Jobs/updates accepted only from the paired `museIp` (existing
  allowlist), signed-update verification unchanged.
- Wizard never asks for passwords/tokens; Tailscale sign-in happens in
  Tailscale's own app/browser flow.
- Changing the paired Muse requires explicit user action in the wizard.

## Connection status (ongoing, not just wizard)
- Dashboard header shows live state: Connected to Muse / Tailscale
  disconnected / Muse not seen / Not set up — each linking back into
  the relevant wizard step.
- Keep the transport behind the existing job API so a future optional
  relay transport could plug in without changing job protocol.

## Tests required before shipping
Unit-test the state machine with mocked `tailscale status --json`
fixtures: not installed; installed+stopped; needs login; running, no
muse peer; running, one muse peer; multiple muse peers; existing
paired config skips wizard; re-pair changes museIp only after confirm.
Sandbox cannot prove real Windows/Tailscale behaviour — that is verified
on Kyle's laptop, step by step, like the installer.
