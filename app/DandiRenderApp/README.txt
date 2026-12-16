DANDI RENDER APP — one-time install
====================================

What this is: the app that lets Dandi render videos on this laptop's GPU
through your private Tailscale network. You install it ONCE. After that,
Dandi connects to it and updates/improves it remotely — no more replacing
files by hand. Updates are cryptographically signed by Dandi's machine;
the app refuses anything unsigned, and rolls itself back if an update
ever misbehaves. Nothing is opened to the internet.

IMPORTANT: install this AFTER the current demo render finishes. Do not
close the old worker window while a job is running. The old
dandi-render-worker folder can stay where it is as a backup — this app
even reuses its downloaded Remotion engine so you don't download it again.

ONE-TIME INSTALL (one action at a time)
---------------------------------------
1. Extract DandiRenderApp.zip (right-click > Extract All).
2. Open the extracted DandiRenderApp folder.
3. Close the old worker window (only once Dandi says the demo is done).
4. Double-click "Dandi Render App.bat".
5. Leave the window open, laptop plugged in, Tailscale connected.
6. Tell Dandi exactly what the window says.

The window should say "DANDI RENDER APP" and "DANDI RENDER APP v3.0.0
IS RUNNING", and show Chrome, ffmpeg and npm lines (not "NOT FOUND").

OPTIONAL: START AUTOMATICALLY ON LOGIN
--------------------------------------
Double-click "Install Auto-Start.bat" once. The app then starts by
itself whenever you log in to Windows. Undo any time with
"Remove Auto-Start.bat".

DAY TO DAY
----------
- Start: double-click "Dandi Render App.bat" (or it auto-starts).
- Stop: close the window.
- Updates: automatic. The window may show "installing version X" and
  restart the worker by itself. You do nothing.
- Needs: Node.js, Google Chrome, ffmpeg, Tailscale connected, plugged in.
- Rendered jobs and the Remotion engine cache live in the data\ folder
  and survive updates. Don't delete data\ unless Dandi says so.

If anything looks wrong, screenshot the window and send it to Dandi.

DASHBOARD (v3.1.0+)
-------------------
Open http://100.100.1.3:8791/ in the laptop's browser for the live
dashboard: CPU/RAM/GPU/disk data, current job progress, queue, job
history with downloads, live log, and buttons (pause/resume queue,
cancel, prune old files, clear history, restart worker, copy
diagnostics). It only answers on this laptop and to Dandi over
Tailscale — not to other devices or the internet.
