DANDI RENDER APP — DESKTOP APP (v1.0.0 shell)
=============================================

What this is: the real desktop app. Double-click "Dandi Render App.exe"
and the window IS the dashboard — live CPU/RAM/GPU/disk data, current
render with progress and ETA, queue, job history with downloads, live
logs, and all the control buttons. No more black console window.

If the render engine is not running, the app starts it by itself and
shows a starting screen, then the dashboard opens on its own. If the
engine is already running, it goes straight to the dashboard.

Dashboard improvements Dandi pushes through the signed update channel
appear in this app automatically — the app always shows the current
dashboard. This desktop shell itself is installed once by hand (an .exe
cannot travel through the worker update channel).

INSTALL (one action at a time — Dandi will walk you through it)
----------------------------------------------------------------
1. Download DandiRenderApp-Desktop.zip on the laptop.
2. Extract it in the folder that CONTAINS your existing DandiRenderApp
   folder (for example Documents). It contains a DandiRenderApp folder
   that merges into your existing one.
3. If Windows asks about replacing files, choose "Replace the files in
   the destination". This only adds/replaces desktop-app files — your
   data folder, Remotion engine cache and job history are NOT in the
   zip and are not touched.
4. Open the DandiRenderApp folder.
5. Double-click "Trust Dandi Certificate.bat" (see CERTIFICATE below).
6. Close the old black console window, if it is still open.
7. Double-click "Dandi Render App.exe".
8. The app starts the engine and opens the dashboard by itself.
   Tell Dandi exactly what you see (screenshot is perfect).

CERTIFICATE — WHY, AND THE FINGERPRINT TO CHECK
-----------------------------------------------
Windows warns about apps from publishers it does not know
(SmartScreen: "Windows protected your PC"). Paid trusted signing
certificates cost real money, so Dandi signed this app with Dandi's
own certificate instead. The app is genuinely signed — Windows just
does not know Dandi yet.

"Trust Dandi Certificate.bat" fixes that on THIS laptop only: after
you check the fingerprint and confirm, it installs Dandi's public
certificate into Windows' Trusted Root and Trusted Publishers stores
(it asks for administrator permission). From then on, apps signed
with Dandi's key open without the SmartScreen warning on this laptop.

Only trust it because you know Dandi built this app for you. The
private signing key stays on Dandi's machine and is never in this
package. Future versions of the app are signed with the same key, so
you only trust it once.

Certificate SHA256 fingerprint — the trust script shows the actual
fingerprint and refuses to continue if it does not match this:

  43:29:E6:87:72:CC:F8:70:09:0C:53:98:D1:F1:A6:9C:
  59:0D:97:21:72:94:2A:80:2C:C4:4B:B9:74:78:B7:01

Certificate: CN=Dandi Render App, O=Dandi, valid until 15 Dec 2031.
The signature also carries a DigiCert timestamp, so it stays valid
even after that date.

If you run the .exe BEFORE trusting the certificate, Windows may
still warn: click "More info" then "Run anyway". After trusting, the
warning should not appear.

Undo any time: double-click "Remove Dandi Certificate.bat". That
removes the certificate from both trusted stores (admin prompt) and
the SmartScreen warning comes back. Nothing else changes.

DAY TO DAY
----------
- Open: double-click "Dandi Render App.exe" (or it auto-starts — see
  the app menu: Dandi Render App > Start Automatically on Login).
- The window is the dashboard. Menus at the top: Open Dashboard in
  Browser, Copy Dashboard Link, Open App Folder, auto-start toggle;
  Engine menu: Start / Restart / Stop Engine, View Engine Logs.
- Closing the window minimises the app to the system tray (bottom
  right, near the clock) so renders keep going. Right-click the tray
  icon for Open / Dashboard / Start / Stop / Quit.
- Quit asks: quit the app only (engine keeps rendering) or stop the
  engine too. Stopping warns you first if a render is running.
- If the engine was started by the old console window, the app will
  not kill it blindly — it explains to close that window instead.
- Needs: Node.js, Google Chrome, ffmpeg, Tailscale connected, laptop
  plugged in. The starting screen tells you plainly if something is
  missing (for example "Node not found" or "Tailscale not connected").
- Your data, Remotion cache and history live in the data\ folder and
  survive everything. Don't delete data\ unless Dandi says so.

If anything looks wrong, screenshot the app and send it to Dandi.
