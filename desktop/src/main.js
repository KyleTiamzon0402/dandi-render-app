// Dandi Render App — desktop shell v2.1.0 (fast boot + wizard + trim).
// Everything is bundled: runtime (Node/npm/ffmpeg/Chromium), supervisor,
// worker seed and Remotion engine seed ship in resources/; writable data
// lives in %LOCALAPPDATA%\Dandi Render App. No prerequisites, no loose
// folder. First run migrates data from the old loose install (copy only).
// The window IS the dashboard: this shell starts the render engine
// (app/supervisor.mjs) if it is offline, then loads the worker dashboard
// full-window. Dashboard improvements pushed via the signed worker update
// therefore appear in the app automatically. No duplicate UI to maintain.
const { app, BrowserWindow, Tray, Menu, dialog, shell, ipcMain, nativeImage } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');
const lib = require('./lib.cjs');
const setup = require('./setup.cjs');
const wizard = require('./wizard.cjs');

const SHELL_VERSION = (() => { try { return require('../package.json').version; } catch { return app.getVersion(); } })();
const isWin = process.platform === 'win32';
const TEST_URL = process.env.DANDI_DASHBOARD_URL || null; // local testing only
const SCREENSHOT = process.env.DANDI_SCREENSHOT || null;  // local testing only

let win = null;
let tray = null;
let installRoot = null;
let dashUrl = TEST_URL;
let engineChild = null;        // supervisor WE spawned (null = external/none)
let engineExternal = false;    // engine answering but not spawned by us
let stopping = false;
let quitting = false;
let logsOpen = false;
let logLines = [];
let lastStatus = null;
let splashState = { title: 'Starting…', detail: '', busy: true, progress: null, wizard: null };
let wizardStarted = false;
let wizardTimer = null;
let paired = true;
let seedProgress = null;
let autoStartOn = null;        // null = unknown/not Windows
let dataRoot = null;           // %LOCALAPPDATA%\Dandi Render App
let runtime = null;            // bundled runtime paths (setup.runtimePaths)

// Data root: LocalAppData on Windows (cache/jobs are large and tied to
// this machine's GPU, so Roaming would be wrong). Must run before ready.
function resolveDataRoot() {
  if (process.env.DANDI_DATA_ROOT) return process.env.DANDI_DATA_ROOT;
  if (isWin && process.env.LOCALAPPDATA)
    return path.join(process.env.LOCALAPPDATA, 'Dandi Render App');
  return app.getPath('userData');
}
function resourcesDir() {
  if (process.env.DANDI_RESOURCES_DIR) return process.env.DANDI_RESOURCES_DIR;
  if (app.isPackaged) return process.resourcesPath;
  return path.join(__dirname, '..', 'build-resources'); // dev staging
}

// ---------- config (userData) ----------
function loadConfig() { return setup.loadConfig(dataRoot); }
function saveConfig(patch) {
  try { setup.saveConfig(dataRoot, patch); } catch { /* best effort */ }
}

// ---------- logging ----------
function pushLog(line) {
  for (const part of String(line).split(/\r?\n/)) {
    if (!part.trim()) continue;
    logLines.push(part);
    if (logLines.length > 500) logLines = logLines.slice(-500);
  }
  if (logsOpen) sendState();
}
function logText() { return logLines.join('\n'); }

// ---------- install root ----------
function findInstallRoot() {
  // Standalone: supervisor is bundled in resources/engine.
  runtime = setup.runtimePaths(resourcesDir());
  if (runtime.supervisor) { installRoot = resourcesDir(); return installRoot; }
  // Legacy fallback: loose DandiRenderApp folder (pre-installer installs).
  const cfg = loadConfig();
  const list = [];
  if (process.env.DANDI_INSTALL_ROOT) list.push(process.env.DANDI_INSTALL_ROOT);
  if (cfg.installRoot) list.push(cfg.installRoot);
  list.push(path.join(__dirname, '..', '..', 'app', 'DandiRenderApp'));
  installRoot = lib.resolveInstallRoot(list);
  return installRoot;
}
function isStandalone() { return !!(runtime && runtime.supervisor); }

// First-run essentials are tiny/sync; heavy cache copies run async in
// the background with progress and never block the window or dashboard.
let cacheCopyPromise = null;
function extraRoots() {
  const extra = [];
  if (app.isPackaged) extra.push(path.dirname(process.execPath),
    path.dirname(path.dirname(process.execPath)));
  return extra;
}
async function firstRunSetup() {
  const t0 = Date.now();
  const ess = setup.essentialSetup(dataRoot, os.homedir(), runtime, extraRoots(), pushLog);
  paired = setup.isPaired(dataRoot);
  pushLog(`[setup] essentials done in ${Date.now() - t0}ms (paired=${paired})`);
  // Plan + copy caches in background; dashboard/engine do not wait.
  cacheCopyPromise = (async () => {
    try {
      const plan = await setup.planCacheCopies(dataRoot, os.homedir(),
        runtime && runtime.remotionSeed, extraRoots());
      if (!plan.tasks.length) { pushLog('[setup] engine cache already present; nothing to copy'); return; }
      pushLog(`[setup] background cache copy: ${plan.tasks.length} cache(s), ` +
        `${Math.round(plan.totalBytes / 1048576)} MB`);
      await setup.runCacheCopies(plan.tasks, { log: pushLog,
        onProgress: (pr) => { seedProgress = pr;
          setSplash({ progress: pr.total ? pr : null,
            detail: pr.label ? `Preparing render engine cache… ${Math.round(100 * pr.done / Math.max(1, pr.total))}%` : splashState.detail }); } });
      seedProgress = null; setSplash({ progress: null });
    } catch (e) { pushLog(`[setup] background cache copy failed: ${e.message}`); }
  })();
  return ess;
}

// ---------- Tailscale detection (wizard) ----------
function tailscaleExe() {
  const cands = isWin ? [
    'C:\\Program Files\\Tailscale\\tailscale.exe',
    'C:\\Program Files (x86)\\Tailscale\\tailscale.exe',
  ] : ['/usr/bin/tailscale', '/usr/local/bin/tailscale'];
  return cands.find((c) => fs.existsSync(c)) || null;
}
function tailscaleStatus() {
  return new Promise((resolve) => {
    const exe = tailscaleExe();
    if (!exe) return resolve({ installed: false, status: null });
    const child = spawn(exe, ['status', '--json'], { windowsHide: true });
    let out = '';
    const killer = setTimeout(() => { try { child.kill(); } catch { /* */ } resolve({ installed: true, status: null }); }, 4000);
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', () => { clearTimeout(killer); resolve({ installed: true, status: null }); });
    child.on('close', () => { clearTimeout(killer); resolve({ installed: true, status: wizard.parseStatus(out) }); });
  });
}
async function wizardTick() {
  const { installed, status } = await tailscaleStatus();
  const state = wizard.evaluate({ installed, status, paired, started: wizardStarted });
  await showSplash({ title: 'Connection setup', busy: false, wizard: state,
    detail: '', primary: null, showLogsButton: true });
  if (state.step === 'done') stopWizardPoll();
  return state;
}
function startWizardPoll() {
  stopWizardPoll();
  wizardTimer = setInterval(() => { wizardTick().catch(() => {}); }, 2000);
}
function stopWizardPoll() { if (wizardTimer) { clearInterval(wizardTimer); wizardTimer = null; } }
async function openWizard() {
  wizardStarted = false;
  showWindow();
  await wizardTick();
  startWizardPoll();
}
async function pairWithMuse(ip) {
  if (!lib.isTailscaleIp(ip)) return;
  stopWizardPoll();
  await showSplash({ title: 'Connection setup', busy: true,
    wizard: { step: 'pairing' }, detail: '' });
  saveConfig({ museIp: ip, paired: true, wizardCompleted: true });
  paired = true;
  pushLog(`[wizard] paired with Muse at ${ip}`);
  if (engineChild) await killEngineTree();
  engineExternal = false;
  await boot();
}

// ---------- dashboard discovery ----------
function discoverDashUrl() {
  if (TEST_URL) { dashUrl = TEST_URL; return dashUrl; }
  if (!paired) { dashUrl = lib.dashboardUrl('127.0.0.1', loadConfig().port || lib.DEFAULT_PORT); return dashUrl; }
  const ip = lib.findTailscaleIp(os.networkInterfaces()) || loadConfig().lastIp || null;
  dashUrl = lib.dashboardUrl(ip, loadConfig().port || lib.DEFAULT_PORT);
  if (ip) saveConfig({ lastIp: ip });
  return dashUrl;
}

function httpGetJson(url, timeoutMs = 1800) {
  return new Promise((resolve) => {
    let req;
    try { req = http.get(url, (res) => {
      let data = '';
      res.on('data', (d) => { data += d; if (data.length > 2_000_000) req.destroy(); });
      res.on('end', () => {
        try { resolve(res.statusCode === 200 ? JSON.parse(data) : null); }
        catch { resolve(null); }
      });
    }); } catch { return resolve(null); }
    req.on('error', () => resolve(null));
    req.setTimeout(timeoutMs, () => { req.destroy(); resolve(null); });
  });
}
async function fetchStatus() {
  if (!dashUrl) return null;
  const json = await httpGetJson(new URL('/api/status', dashUrl).toString());
  const st = lib.parseStatus(json);
  if (st) {
    lastStatus = st;
    // Trust the engine's own bind/port over discovery (IP may have changed)
    if (st.bind && !TEST_URL) {
      const u = lib.dashboardUrl(st.bind, st.port);
      if (u && u !== dashUrl) { dashUrl = u; saveConfig({ lastIp: st.bind }); }
    }
  }
  return st;
}
async function engineHealthy() {
  if (!dashUrl) return false;
  const json = await httpGetJson(new URL('/health', dashUrl).toString());
  return !!(json && json.ok === true);
}

// ---------- splash / state ----------
function sendState() {
  if (win && !win.isDestroyed() && win.webContents.getURL().startsWith('file:')) {
    win.webContents.send('shell-state', {
      ...splashState, shellVersion: SHELL_VERSION,
      logsOpen, logText: logsOpen ? logText() : '',
    });
  }
}
function setSplash(patch) { splashState = { ...splashState, ...patch }; sendState(); }
async function showSplash(patch) {
  if (patch) splashState = { title: '', detail: '', busy: false, error: false,
    primary: null, showLogsButton: false, showFolderButton: false,
    showBackButton: false, ...patch };
  if (win && !win.webContents.getURL().startsWith('file:')) {
    await win.loadFile(path.join(__dirname, 'splash.html'));
  }
  sendState();
}

// ---------- engine control ----------
function findNode() {
  const probe = isWin
    ? spawnSync('where', ['node'], { encoding: 'utf8', windowsHide: true })
    : spawnSync('which', ['node'], { encoding: 'utf8' });
  if (probe.status === 0 && probe.stdout) {
    const first = probe.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
    if (first) return first;
  }
  return null;
}

async function startEngine() {
  if (engineChild) return true;
  if (!installRoot && !findInstallRoot()) {
    await showSplash({ title: 'Engine not found', error: true,
      detail: 'Dandi Render App could not find its bundled render engine.\nReinstalling the app should fix this; your data and history are kept separately and will not be touched.',
      primary: { label: 'Try Again', action: 'retry' }, showLogsButton: true });
    return false;
  }
  const cfg = loadConfig();
  const l = setup.layout(dataRoot);
  const node = (runtime && runtime.node) || findNode();
  if (!node) {
    pushLog('[shell] bundled Node runtime missing and none on PATH.');
    await showSplash({ title: 'Runtime missing', error: true,
      detail: 'The bundled Node runtime is missing from the app folder.\nReinstall Dandi Render App; your data is kept separately.',
      primary: { label: 'Try Again', action: 'retry' }, showLogsButton: true });
    return false;
  }
  const supervisor = isStandalone() ? runtime.supervisor
    : path.join(installRoot, 'app', 'supervisor.mjs');
  const pathDirs = [runtime && runtime.node && path.dirname(runtime.node),
    runtime && runtime.ffmpeg && path.dirname(runtime.ffmpeg),
    runtime && runtime.chrome && path.dirname(runtime.chrome)].filter(Boolean);
  const env = {
    ...process.env,
    PATH: [...pathDirs, process.env.PATH || ''].join(path.delimiter),
    DANDI_DATA_DIR: l.data,
    DANDI_ENGINE_DIR: l.engine,
    WORKER_PORT: String(cfg.port || lib.DEFAULT_PORT),
    WORKER_MUSE_IP: cfg.museIp || setup.DEFAULT_CONFIG.museIp,
    WORKER_PAIRED: paired ? '1' : '0',
  };
  if (!paired) env.WORKER_BIND = '127.0.0.1'; // loopback dashboard only until paired
  if (runtime && runtime.chrome) env.CHROME = runtime.chrome;
  if (runtime && runtime.ffmpeg) env.WORKER_FFMPEG = runtime.ffmpeg;
  if (runtime && runtime.npmCli) env.WORKER_NPM_CLI = runtime.npmCli;
  pushLog(`[shell] starting engine: ${node} ${supervisor} (data ${l.data})`);
  stopping = false;
  engineChild = spawn(node, [supervisor], {
    cwd: l.data, windowsHide: true, detached: !isWin, env,
  });
  engineExternal = false;
  engineChild.stdout.on('data', (d) => pushLog(d.toString()));
  engineChild.stderr.on('data', (d) => pushLog(d.toString()));
  engineChild.on('error', (e) => pushLog(`[shell] engine spawn error: ${e.message}`));
  engineChild.on('exit', (code, signal) => {
    pushLog(`[shell] engine exited code=${code} signal=${signal || '-'}`);
    const wasStopping = stopping;
    engineChild = null;
    updateTrayMenu();
    if (!wasStopping && !quitting) {
      showSplash({ title: 'Render engine stopped', error: true,
        detail: 'The engine stopped unexpectedly. Check the logs, then start it again.',
        primary: { label: 'Start Engine', action: 'retry' }, showLogsButton: true });
    }
  });
  updateTrayMenu();
  return true;
}

async function waitForEngine(timeoutMs = 60000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (await engineHealthy()) return true;
    if (!engineChild && !engineExternal) return false; // died while starting
    await new Promise((r) => setTimeout(r, 250));
  }
  return engineHealthy();
}

async function boot() {
  const bootT0 = Date.now();
  logsOpen = false;
  stopWizardPoll();
  // Window is already visible; splash renders before any heavy work.
  await showSplash({ title: 'Starting Dandi Render App…', busy: true, wizard: null,
    progress: seedProgress, detail: 'Checking the render engine.' });
  findInstallRoot();
  // Parallel: essentials (tiny) + health probe of a possibly-running engine.
  const [, alreadyHealthy] = await Promise.all([
    firstRunSetup(),
    (async () => { discoverDashUrl(); return dashUrl ? engineHealthy() : false; })(),
  ]);
  if (!installRoot) {
    await showSplash({ title: 'Engine not found', error: true,
      detail: 'Dandi Render App could not find its bundled render engine.\nReinstalling the app should fix this; your data and history are kept separately.',
      primary: { label: 'Try Again', action: 'retry' }, showLogsButton: true });
    return;
  }
  discoverDashUrl();
  if (!paired) {
    // Engine on loopback so dashboard works; wizard guides pairing.
    if (!alreadyHealthy && !engineChild) await startEngine();
    if (engineChild) await waitForEngine(30000);
    pushLog(`[shell] unpaired: wizard (boot ${Date.now() - bootT0}ms)`);
    await openWizard();
    return;
  }
  if (!dashUrl) {
    await showSplash({ title: 'Tailscale not connected', error: true,
      detail: 'No Tailscale address was found on this laptop, so the dashboard cannot be reached.\nOpen the Tailscale app, make sure it says Connected, then click Try Again.',
      primary: { label: 'Try Again', action: 'retry' }, showLogsButton: true });
    return;
  }
  if (alreadyHealthy || await engineHealthy()) {
    engineExternal = !engineChild;
    pushLog(`[shell] engine already running at ${dashUrl} (boot ${Date.now() - bootT0}ms)`);
    await openDashboard();
    return;
  }
  setSplash({ title: 'Starting render engine…',
    detail: seedProgress ? splashState.detail
      : 'First start can take a few seconds. The dashboard opens by itself.' });
  if (!(await startEngine())) return;
  if (await waitForEngine()) {
    pushLog(`[shell] dashboard ready in ${Date.now() - bootT0}ms`);
    await openDashboard(); return;
  }
  await showSplash({ title: 'Engine did not start', error: true,
    detail: 'The render engine did not answer in time. Check the logs below — common causes: Tailscale disconnected, or another copy already using the port.',
    primary: { label: 'Try Again', action: 'retry' }, showLogsButton: true });
  logsOpen = true; sendState();
}

async function openDashboard() {
  discoverDashUrl();
  if (!dashUrl) { await boot(); return; }
  logsOpen = false;
  pushLog(`[shell] opening dashboard ${dashUrl}`);
  await win.loadURL(dashUrl);
  win.show(); win.focus();
  maybeScreenshot();
}
let shotDone = false;
async function maybeScreenshot() {
  if (!SCREENSHOT || shotDone) return;
  shotDone = true;
  await new Promise((r) => setTimeout(r, 2500));
  try {
    const img = await win.webContents.capturePage();
    fs.writeFileSync(SCREENSHOT, img.toPNG());
    pushLog(`[shell] screenshot saved ${SCREENSHOT}`);
  } catch (e) { pushLog(`[shell] screenshot failed: ${e.message}`); }
  quitting = true; app.quit();
}

function killEngineTree() {
  return new Promise((resolve) => {
    if (!engineChild) return resolve();
    const child = engineChild;
    stopping = true;
    const done = () => resolve();
    child.once('exit', done);
    setTimeout(done, 8000);
    if (isWin) {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
    } else {
      try { process.kill(-child.pid, 'SIGTERM'); }
      catch { try { child.kill('SIGTERM'); } catch { /* gone */ } }
      setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } }, 4000);
    }
  });
}

async function confirmStop(extra) {
  const st = await fetchStatus();
  const jobWarn = st && st.runningJob
    ? `\n\n⚠ A render is running right now ("${st.runningJob.name}"). Stopping will kill it.` : '';
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning', buttons: ['Stop Engine', 'Cancel'], defaultId: 1, cancelId: 1,
    title: 'Stop render engine?',
    message: 'Stop the render engine?',
    detail: `Dandi will not be able to render on this laptop until it is started again.${jobWarn}${extra || ''}`,
  });
  return response === 0;
}

async function stopEngine({ confirm = true } = {}) {
  if (!engineChild) {
    await dialog.showMessageBox(win, { type: 'info', buttons: ['OK'],
      title: 'Engine started outside the app',
      message: 'This engine was not started by the app.',
      detail: 'It looks like the old console window (or auto-start) started it, so the app will not kill it blindly.\n\nTo stop it: close that black console window. Then use Start Engine in this app, and the app will own it from then on.' });
    return false;
  }
  if (confirm && !(await confirmStop())) return false;
  await killEngineTree();
  engineExternal = false;
  updateTrayMenu();
  await showSplash({ title: 'Render engine stopped',
    detail: 'Dandi cannot render on this laptop while the engine is stopped.',
    primary: { label: 'Start Engine', action: 'retry' }, showLogsButton: true });
  return true;
}

async function restartEngine() {
  if (!engineChild) {
    if (await engineHealthy()) { await stopEngine(); return; } // explains external
    await boot(); return;
  }
  if (!(await confirmStop('\n\nIt will start again right away.'))) return;
  await killEngineTree();
  await boot();
}

// ---------- auto-start (Windows Startup shortcut -> this exe) ----------
function startupShortcut() {
  if (!isWin) return null;
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs',
    'Startup', 'Dandi Render App.lnk');
}
function refreshAutoStart() {
  const lnk = startupShortcut();
  if (!lnk) { autoStartOn = null; return; }
  if (!fs.existsSync(lnk)) { autoStartOn = false; return; }
  // Shortcut exists; check whether it points at this exe or the old .bat.
  const ps = spawnSync('powershell', ['-NoProfile', '-Command',
    `(New-Object -ComObject WScript.Shell).CreateShortcut('${lnk.replace(/'/g, "''")}').TargetPath`],
    { encoding: 'utf8', windowsHide: true });
  const target = (ps.stdout || '').trim();
  autoStartOn = target.toLowerCase() === process.execPath.toLowerCase();
  if (!autoStartOn && /\.bat$/i.test(target)) autoStartOn = false; // old bat shortcut
}
function setAutoStart(on) {
  const lnk = startupShortcut();
  if (!lnk) return;
  if (!on) { try { fs.unlinkSync(lnk); } catch { /* absent */ } autoStartOn = false; }
  else {
    const esc = (s) => s.replace(/'/g, "''");
    const ps = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
      `$s=(New-Object -ComObject WScript.Shell).CreateShortcut('${esc(lnk)}'); ` +
      `$s.TargetPath='${esc(process.execPath)}'; ` +
      `$s.WorkingDirectory='${esc(installRoot || path.dirname(process.execPath))}'; $s.Save()`],
      { encoding: 'utf8', windowsHide: true });
    if (ps.status !== 0) pushLog(`[shell] auto-start install failed: ${ps.stderr || ps.status}`);
    refreshAutoStart();
  }
  buildMenu(); updateTrayMenu();
}

// ---------- menus / tray ----------
function menuTemplate() {
  const autoItem = isWin ? [{
    label: 'Start Automatically on Login', type: 'checkbox',
    checked: autoStartOn === true,
    click: (item) => setAutoStart(item.checked),
  }] : [];
  return [
    { label: 'Dandi Render App', submenu: [
      { label: 'Open Dashboard', click: () => { showWindow(); openDashboard(); } },
      { label: 'Open Dashboard in Browser', click: () => { discoverDashUrl(); if (dashUrl) shell.openExternal(dashUrl); } },
      { label: 'Copy Dashboard Link', click: () => { discoverDashUrl(); require('electron').clipboard.writeText(dashUrl || ''); } },
      { type: 'separator' },
      { label: 'Connection Setup…', click: () => openWizard() },
      { label: 'Open Data Folder', click: () => shell.openPath(dataRoot) },
      { label: 'Open App Folder', click: () => { if (installRoot) shell.openPath(path.dirname(process.execPath)); } },
      ...autoItem,
      { type: 'separator' },
      { label: 'Quit', click: () => quitFlow() },
    ] },
    { label: 'Engine', submenu: [
      { label: 'Start Engine', click: () => boot() },
      { label: 'Restart Engine', click: () => restartEngine() },
      { label: 'Stop Engine', click: () => stopEngine() },
      { type: 'separator' },
      { label: 'View Engine Logs', click: async () => {
        logsOpen = true;
        await showSplash({ title: 'Engine logs',
          detail: 'Live output from the render engine (the old black console, now in-app).',
          showBackButton: true, showLogsButton: true });
        sendState();
      } },
    ] },
    { label: 'Help', submenu: [
      { label: 'About', click: async () => {
        const st = await fetchStatus();
        dialog.showMessageBox(win, { type: 'info', buttons: ['OK'], title: 'About',
          message: 'Dandi Render App',
          detail: `Desktop shell v${SHELL_VERSION} (standalone, everything bundled)\nEngine: ${st ? `v${st.version || '?'} on ${st.host || '?'}` : 'offline'}\nDashboard: ${dashUrl || '(not discovered yet)'}\nData folder: ${dataRoot}\n\nDandi connects over your private Tailscale network. Engine updates install themselves (signed only). App updates arrive via GitHub Releases (v2.1.1 auto-update test build).\nThird-party licences: THIRD-PARTY-LICENSES.txt in the app folder.` });
      } },
    ] },
  ];
}
function buildMenu() { Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate())); }
function updateTrayMenu() {
  if (!tray) return;
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Dandi Render App', click: () => showWindow() },
    { label: 'Open Dashboard', click: () => { showWindow(); openDashboard(); } },
    { label: 'Connection Setup…', click: () => openWizard() },
    { label: 'Open Dashboard in Browser', click: () => { discoverDashUrl(); if (dashUrl) shell.openExternal(dashUrl); } },
    { type: 'separator' },
    { label: engineChild ? 'Restart Engine' : 'Start Engine',
      click: () => (engineChild ? restartEngine() : boot()) },
    { label: 'Stop Engine', click: () => stopEngine() },
    ...(isWin ? [{ label: 'Start Automatically on Login', type: 'checkbox',
      checked: autoStartOn === true, click: (item) => setAutoStart(item.checked) }] : []),
    { type: 'separator' },
    { label: 'Quit', click: () => quitFlow() },
  ]));
  tray.setToolTip(`Dandi Render App — ${engineChild ? 'engine running' : 'engine external/offline'}`);
}
function showWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show(); win.focus();
}

async function quitFlow() {
  if (quitting) return;
  if (engineChild) {
    const st = await fetchStatus();
    const jobWarn = st && st.runningJob
      ? `\n\n⚠ A render is running ("${st.runningJob.name}"). Stopping the engine will kill it; quitting the app only lets it keep rendering.` : '';
    const { response } = await dialog.showMessageBox(win, {
      type: 'question',
      buttons: ['Quit App Only (engine keeps running)', 'Stop Engine and Quit', 'Cancel'],
      defaultId: 0, cancelId: 2, title: 'Quit Dandi Render App?',
      message: 'Quit Dandi Render App?',
      detail: `The render engine was started by this app.${jobWarn}`,
    });
    if (response === 2) return;
    quitting = true;
    if (response === 1) await killEngineTree();
  } else {
    quitting = true;
  }
  app.quit();
}

// ---------- window ----------
function iconPath() {
  const p = path.join(__dirname, '..', 'assets', 'icon.png');
  return fs.existsSync(p) ? p : null;
}
function createWindow() {
  win = new BrowserWindow({
    width: 1180, height: 820, minWidth: 860, minHeight: 600,
    title: 'Dandi Render App', backgroundColor: '#0c2b21',
    icon: iconPath() || undefined, autoHideMenuBar: false,
    webPreferences: {
      contextIsolation: true, nodeIntegration: false, sandbox: true,
      preload: path.join(__dirname, 'preload.js'),
    },
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!lib.isAllowedNavigation(url, dashUrl)) {
      e.preventDefault();
      if (/^https?:\/\//.test(url)) shell.openExternal(url);
    }
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    win.hide();
    if (!loadConfig().trayNoticeShown) {
      saveConfig({ trayNoticeShown: true });
      dialog.showMessageBox({ type: 'info', buttons: ['OK'],
        title: 'Still running in the tray',
        message: 'Dandi Render App is still running.',
        detail: 'Closing the window minimises it to the system tray (bottom-right, near the clock) so renders keep going.\n\nRight-click the tray icon and choose Quit to exit fully.' });
    }
  });
  win.on('closed', () => { win = null; });
}

ipcMain.on('shell-action', async (_e, action) => {
  if (action === 'ready') sendState();
  else if (action === 'retry') boot();
  else if (action === 'toggle-logs') { logsOpen = !logsOpen; sendState(); }
  else if (action === 'open-dashboard') openDashboard();
  else if (action === 'wizard-start') { wizardStarted = true; wizardTick(); }
  else if (action === 'wizard-download-tailscale') shell.openExternal('https://tailscale.com/download/windows');
  else if (action === 'wizard-open-tailscale') {
    const exe = isWin ? 'C:\\Program Files\\Tailscale\\tailscale-ipn.exe' : null;
    if (exe && fs.existsSync(exe)) spawn(exe, [], { detached: true, windowsHide: false });
    else shell.openExternal('https://login.tailscale.com/admin/machines');
  }
  else if (action === 'wizard-skip') { stopWizardPoll(); openDashboard(); }
  else if (action.startsWith('wizard-choose:')) pairWithMuse(action.slice('wizard-choose:'.length));
  else if (action === 'select-folder') {
    const r = await dialog.showOpenDialog(win, {
      title: 'Select the DandiRenderApp folder', properties: ['openDirectory'],
    });
    if (!r.canceled && r.filePaths[0]) {
      if (lib.isInstallRoot(r.filePaths[0])) {
        installRoot = r.filePaths[0];
        saveConfig({ installRoot });
        boot();
      } else {
        await showSplash({ title: 'That is not the app folder', error: true,
          detail: 'That folder does not contain app\\supervisor.mjs.\nPick the DandiRenderApp folder itself.',
          showFolderButton: true, showLogsButton: true });
      }
    }
  }
});

// ---------- shell auto-update (GitHub Releases) ----------
// Dormant until a GitHub owner is configured (setup.DEFAULT_GITHUB_OWNER
// baked in, or githubOwner in config.json). Once configured: check on
// launch + every 4h, download in the background, then prompt to restart.
// A downloaded update NEVER interrupts a running render: the prompt is
// deferred (re-checked every 5 min) until the engine reports idle.
// Integrity: electron-updater verifies the release's sha512 (latest.yml)
// over HTTPS from GitHub. The installer is self-signed (see README), so
// Windows chain-trust is not part of update verification; users who
// trusted the Dandi certificate get no SmartScreen prompt on update.
let updateDownloaded = null; // { version } once downloaded
let updatePromptTimer = null;
async function promptUpdateRestart() {
  const status = await fetchStatus().catch(() => lastStatus);
  const decision = lib.updateDecision({ downloaded: !!updateDownloaded, status });
  if (decision === 'none') return;
  if (decision === 'defer-rendering') {
    pushLog(`[shell] update ${updateDownloaded.version} downloaded; deferring restart prompt until render finishes`);
    clearTimeout(updatePromptTimer);
    updatePromptTimer = setTimeout(promptUpdateRestart, 5 * 60 * 1000);
    if (updatePromptTimer.unref) updatePromptTimer.unref();
    return;
  }
  const { response } = await dialog.showMessageBox(win, {
    type: 'info', title: 'Update ready',
    message: `Dandi Render App ${updateDownloaded.version} is ready to install.`,
    detail: 'Restart now to update? Your data, cache and history are kept.',
    buttons: ['Restart and update', 'Later'], defaultId: 0, cancelId: 1,
  });
  if (response === 0) {
    const { autoUpdater } = require('electron-updater');
    quitting = true;
    autoUpdater.quitAndInstall(false, true);
  } else {
    pushLog('[shell] update restart postponed by user');
  }
}
function maybeAutoUpdate() {
  try {
    const upd = setup.resolveUpdateConfig(loadConfig());
    if (!app.isPackaged || !upd.enabled) {
      pushLog('[shell] auto-update off (no GitHub repo configured yet)');
      return;
    }
    const { autoUpdater } = require('electron-updater');
    autoUpdater.setFeedURL({ provider: 'github', owner: upd.owner, repo: upd.repo });
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = false; // we prompt; never surprise-restart
    autoUpdater.on('error', (e) => pushLog(`[shell] auto-update error: ${e.message}`));
    autoUpdater.on('update-available', (info) =>
      pushLog(`[shell] update ${info.version} available, downloading in background`));
    autoUpdater.on('update-downloaded', (info) => {
      updateDownloaded = { version: info.version };
      promptUpdateRestart();
    });
    const check = () => autoUpdater.checkForUpdates()
      .catch((e) => pushLog(`[shell] auto-update check failed: ${e.message}`));
    check();
    const timer = setInterval(check, 4 * 60 * 60 * 1000);
    if (timer.unref) timer.unref();
  } catch (e) { pushLog(`[shell] auto-update unavailable: ${e.message}`); }
}

// ---------- app lifecycle ----------
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
  dataRoot = resolveDataRoot();
  try { app.setPath('userData', dataRoot); } catch { /* keep default */ }
  app.whenReady().then(async () => {
    app.setName('Dandi Render App');
    findInstallRoot();
    refreshAutoStart();
    createWindow();
    win.show(); // interactive immediately; boot fills it in
    buildMenu();
    const icon = iconPath();
    tray = new Tray(icon ? nativeImage.createFromPath(icon).resize({ width: 32, height: 32 })
      : nativeImage.createEmpty());
    tray.on('click', () => showWindow());
    tray.on('double-click', () => { showWindow(); openDashboard(); });
    updateTrayMenu();
    maybeAutoUpdate();
    await boot();
  });
  app.on('window-all-closed', () => { /* tray app: stay alive */ });
  app.on('before-quit', () => { quitting = true; });
}
