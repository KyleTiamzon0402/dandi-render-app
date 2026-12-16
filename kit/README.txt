DANDI RENDER WORKER
===================
This lets Dandi render videos on this laptop's GPU through your private
Tailscale network. It listens only on Tailscale and only accepts jobs
from Dandi's machine. Nothing is opened to the internet.

TO START: double-click start-worker.bat and leave the window open.
TO STOP: close the window.

Needs: Node.js, Google Chrome, ffmpeg, Tailscale connected, laptop
plugged in. Rendered jobs land in the jobs\ folder.

v2 (2026-12-16): Remotion GPU renders added. Same start/stop. The first
Remotion job downloads/installs the engine once (several minutes, needs
internet, hundreds of MB, cached in remotion-cache\) — leave the window
open and plugged in. Later jobs reuse the cache.
