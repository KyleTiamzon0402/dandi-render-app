// Dandi Render App — worker v3. Runs on the user's PC, renders on the GPU.
// Started and supervised by app/supervisor.mjs (the trust root). This file
// is the remotely updatable part: POST /update stages a signed bundle and
// exits 42; the supervisor verifies the signature and swaps it in.
//
// Two job types, one shared queue (one job at a time):
//   POST /jobs           faceless-shorts project zip -> render-fast.mjs
//   POST /remotion-jobs  Remotion project zip -> npm install (cached) + CLI
//   DELETE /jobs/:id, /remotion-jobs/:id   cancel queued/running job
//   POST /update         signed update bundle (refused while busy)
//   GET  /               GUI dashboard (buttons + live data, embedded)
//   GET  /api/status     dashboard JSON; POST /api/pause|resume|prune|
//                        history/clear|restart   dashboard actions
// Listens ONLY on the Tailscale interface (or loopback before pairing /
// when Tailscale is down) and ONLY accepts connections from Muse's tailnet
// address (or localhost; localhost-only while unpaired). No ports opened
// to the internet. Connection state rides on /health + /api/status.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const VERSION = '3.3.0';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = +(process.env.WORKER_PORT || 8791);
// Muse's tailnet address. Standalone shell passes it from AppData
// config.json after pairing; empty = unpaired (localhost only).
const MUSE_IP = process.env.WORKER_MUSE_IP || '';
// Pairing state from the shell's connection setup. WORKER_PAIRED is '1' or
// '0'; when absent, preserve the pre-wizard behaviour: paired (via
// WORKER_MUSE_IP when set; empty means unpaired).
const PAIRED = process.env.WORKER_PAIRED === '0' ? false
  : process.env.WORKER_PAIRED === '1' ? true
  : !!(process.env.WORKER_MUSE_IP || MUSE_IP);
const DATA_DIR = process.env.DANDI_DATA_DIR || HERE;
const JOBS = path.join(DATA_DIR, 'jobs');
const REMOTION_CACHE = path.join(DATA_DIR, 'remotion-cache');
const STAGING_DIR = process.env.DANDI_STAGING_DIR || path.join(HERE, '..', 'staging');
const UPDATE_MARKER = process.env.DANDI_UPDATE_MARKER || path.join(HERE, '..', 'update-request.json');
const MAX_UPLOAD_BYTES = +(process.env.WORKER_MAX_UPLOAD_BYTES || 500 * 1024 * 1024);
const MAX_UPDATE_BYTES = 50 * 1024 * 1024;
const STALL_MS = +(process.env.WORKER_STALL_MS || 10 * 60 * 1000);
const ALLOW_IPS = (process.env.WORKER_ALLOW_IPS || '').split(',').map((s) => s.trim()).filter(Boolean);
fs.mkdirSync(JOBS, { recursive: true });
fs.mkdirSync(REMOTION_CACHE, { recursive: true });

function tailscaleIP() {
  for (const list of Object.values(os.networkInterfaces()))
    for (const ni of list || [])
      if (ni.family === 'IPv4' && /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ni.address)) return ni.address;
  return null;
}
function findChrome() {
  const cands = [process.env.CHROME,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    path.join(os.homedir(), 'AppData/Local/Google/Chrome/Application/chrome.exe'),
    '/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean);
  return cands.find((p) => fs.existsSync(p)) || null;
}
const FFMPEG = process.env.WORKER_FFMPEG || 'ffmpeg'; // bundled in standalone app
function findNpmCli() {
  const cands = [process.env.WORKER_NPM_CLI,
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    '/usr/lib/node_modules/npm/bin/npm-cli.js',
    '/usr/local/lib/node_modules/npm/bin/npm-cli.js'].filter(Boolean);
  return cands.find((p) => fs.existsSync(p)) || null;
}
// ---- fast boot: npm/ffmpeg versions are cached on disk, never probed
// synchronously on the health/status path. The cache is keyed by binary
// path+mtime+size, so replacing a binary invalidates its entry. On boot the
// cache is read and stale/missing entries refresh async in the background;
// health/status return the cached value, or null until the refresh lands.
const VERSIONS_CACHE_FILE = path.join(DATA_DIR, 'versions-cache.json');
function resolveBinary(cmd) {
  if (!cmd) return null;
  if (cmd.includes('/') || cmd.includes('\\')) return cmd;
  const exts = process.platform === 'win32'
    ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean) : [''];
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean))
    for (const ext of exts) {
      const p = path.join(dir, cmd + ext.toLowerCase());
      if (fs.existsSync(p)) return p;
      const p2 = path.join(dir, cmd + ext);
      if (p2 !== p && fs.existsSync(p2)) return p2;
    }
  return null;
}
function binaryKey(p) {
  if (!p) return null;
  try {
    const s = fs.statSync(p);
    return `${p}|${s.mtimeMs}|${s.size}`;
  } catch { return `${p}|missing`; }
}
function versionKeys() {
  const cli = findNpmCli();
  return {
    // npm's version depends on both the node binary and the npm cli file.
    npm: cli ? `${binaryKey(process.execPath)}|${binaryKey(cli)}` : null,
    ffmpeg: binaryKey(resolveBinary(FFMPEG) || FFMPEG),
  };
}
function loadVersionsCache() {
  try {
    const parsed = JSON.parse(fs.readFileSync(VERSIONS_CACHE_FILE, 'utf8'));
    const entry = (e) => (e && typeof e.key === 'string' ? e : null);
    return { npm: entry(parsed.npm), ffmpeg: entry(parsed.ffmpeg) };
  } catch { return { npm: null, ffmpeg: null }; } // missing/corrupt: refresh async
}
let versionsCache = loadVersionsCache();
function saveVersionsCache() {
  try {
    const tmpFile = VERSIONS_CACHE_FILE + '.tmp';
    fs.writeFileSync(tmpFile, JSON.stringify(versionsCache, null, 2));
    fs.renameSync(tmpFile, VERSIONS_CACHE_FILE);
  } catch (e) {
    try { fs.rmSync(VERSIONS_CACHE_FILE + '.tmp', { force: true }); } catch { /* ignore */ }
    console.log(`[versions] cache save failed: ${e.message}`);
  }
}
function cachedVersion(name, key) {
  const e = versionsCache[name];
  return e && key && e.key === key ? e.value : null;
}
function cacheVersion(name, key, value) {
  if (!key) return;
  versionsCache[name] = { key, value };
  saveVersionsCache();
}
function probeVersionAsync(cmd, args, parse, done) {
  let child;
  try { child = spawn(cmd, args, { windowsHide: true }); }
  catch { done(null); return; }
  let out = '';
  let settled = false;
  const finish = (value) => { if (!settled) { settled = true; done(value); } };
  const killer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, 15000);
  killer.unref?.();
  child.stdout?.on('data', (d) => { out += d; });
  child.on('error', () => { clearTimeout(killer); finish(null); });
  child.on('close', (code) => { clearTimeout(killer); finish(code === 0 ? parse(out) : null); });
  child.unref?.();
  child.stdout?.unref?.();
  child.stderr?.unref?.();
}
let versionsRefreshing = false;
let versionsRefreshAt = 0;
function refreshVersionsAsync() {
  if (versionsRefreshing) return;
  // Throttle retries (e.g. binary genuinely missing) so frequent
  // health/status polls never turn into a spawn loop.
  if (versionsRefreshAt && Date.now() - versionsRefreshAt < 30000) return;
  const keys = versionKeys();
  const stale = ['npm', 'ffmpeg'].filter((n) => keys[n] &&
    !(versionsCache[n] && versionsCache[n].key === keys[n]));
  if (!stale.length) return;
  versionsRefreshing = true;
  versionsRefreshAt = Date.now();
  let pending = stale.length;
  const doneOne = () => { if (--pending <= 0) versionsRefreshing = false; };
  for (const name of stale) {
    if (name === 'ffmpeg') {
      probeVersionAsync(FFMPEG, ['-version'],
        (out) => (out.split('\n')[0] || '').trim() || null,
        (value) => { cacheVersion('ffmpeg', keys.ffmpeg, value); doneOne(); });
    } else {
      const cli = findNpmCli();
      probeVersionAsync(process.execPath, [cli, '--version'],
        (out) => (out || '').trim() || null,
        (value) => { cacheVersion('npm', keys.npm, value); doneOne(); });
    }
  }
}
// Sync probes remain only for job start (never health/status), cache first.
function ffmpegVersion() {
  const key = versionKeys().ffmpeg;
  const cached = cachedVersion('ffmpeg', key);
  if (cached) return cached;
  const r = spawnSync(FFMPEG, ['-version'], { encoding: 'utf8' });
  const value = r.status === 0 ? (r.stdout.split('\n')[0] || '').trim() || null : null;
  cacheVersion('ffmpeg', key, value);
  return value;
}
function versions() {
  const keys = versionKeys();
  const npm = cachedVersion('npm', keys.npm);
  const ffmpeg = cachedVersion('ffmpeg', keys.ffmpeg);
  // Kick the background refresh if either entry is missing/stale; this
  // call itself never blocks on a subprocess.
  if ((keys.npm && !(versionsCache.npm && versionsCache.npm.key === keys.npm)) ||
      (keys.ffmpeg && !(versionsCache.ffmpeg && versionsCache.ffmpeg.key === keys.ffmpeg)))
    refreshVersionsAsync();
  return { node: process.version, npm, chrome: findChrome(), ffmpeg };
}
function diskFreeGB() {
  try {
    const s = fs.statfsSync(DATA_DIR);
    return Math.round((s.bavail * s.bsize) / 2 ** 30 * 10) / 10;
  } catch { return null; }
}

const jobs = new Map();
let running = null;
const queue = [];

// ---- v3.1.0: dashboard state, history, live metrics ----
const STARTED_AT = Date.now();
let paused = false;
let lastJobId = null;
const HISTORY_FILE = path.join(DATA_DIR, 'history.json');
let history = loadHistory();
function loadHistory() {
  try {
    const parsed = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
    return Array.isArray(parsed) ? parsed.slice(-100) : [];
  } catch { return []; } // missing/corrupt history must never crash the worker
}
function saveHistory() {
  try {
    const tmpFile = HISTORY_FILE + '.tmp';
    fs.writeFileSync(tmpFile, JSON.stringify(history.slice(-100), null, 2));
    fs.renameSync(tmpFile, HISTORY_FILE);
  } catch (e) { console.log(`[history] save failed: ${e.message}`); }
}
function recordHistory(job) {
  const startedMs = job.started ? Date.parse(job.started) : Date.parse(job.created);
  const finishedMs = job.finished ? Date.parse(job.finished) : Date.now();
  history.push({
    id: job.id, name: job.name, kind: job.kind, state: job.state,
    started: job.started || job.created, finished: job.finished || new Date().toISOString(),
    durationSec: Number.isFinite(startedMs) && Number.isFinite(finishedMs)
      ? Math.max(0, Math.round((finishedMs - startedMs) / 1000)) : null,
    outBytes: job.outBytes || 0,
    outPath: job.outPath || null,
    error: job.error || null,
  });
  history = history.slice(-100);
  saveHistory();
}
export function isAllowedIp(remote, bind, paired = PAIRED, museIp = MUSE_IP) {
  // Unpaired (connection setup not done): localhost/bind only. The default
  // MUSE_IP must not grant access, and neither may WORKER_ALLOW_IPS, so
  // jobs/update reject every non-localhost caller until pairing completes.
  if (!paired) return remote === '127.0.0.1' || remote === bind;
  return (!!museIp && remote === museIp) || remote === '127.0.0.1' ||
    remote === bind || ALLOW_IPS.includes(remote);
}
// Connection state for the dashboard + health/status. `bind` is the actual
// listen address (WORKER_BIND from the shell, else the Tailscale address):
// unpaired on loopback = setup not done; paired but loopback-only = the
// shell fell back because Tailscale is disconnected.
export function connectionStatus(bind, paired = PAIRED, museIp = MUSE_IP) {
  const b = bind || process.env.WORKER_BIND || null;
  const state = !paired ? 'not-set-up'
    : (!b || b === '127.0.0.1') ? 'tailscale-disconnected'
    : 'connected';
  return { paired: !!paired, museIp: paired ? museIp : null, bind: b, state };
}
export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
// CPU % from os.cpus() times delta between samples.
let lastCpuSample = null;
function cpuSample() {
  let idle = 0, total = 0;
  for (const c of os.cpus()) {
    for (const v of Object.values(c.times)) total += v;
    idle += c.times.idle;
  }
  return { idle, total };
}
function cpuPct() {
  const now = cpuSample();
  if (!lastCpuSample) { lastCpuSample = now; return null; }
  const idleDelta = now.idle - lastCpuSample.idle;
  const totalDelta = now.total - lastCpuSample.total;
  lastCpuSample = now;
  if (totalDelta <= 0) return null;
  return Math.round((1 - idleDelta / totalDelta) * 1000) / 10;
}
// GPU via nvidia-smi, cached ~5s, refreshed async so requests never block.
export function parseGpuCsv(text) {
  const line = String(text || '').trim().split('\n')[0];
  if (!line) return null;
  const p = line.split(',').map((s) => s.trim());
  if (p.length < 5) return null;
  const num = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : null; };
  return { available: true, name: p[0], utilPct: num(p[1]),
    vramUsedMB: num(p[2]), vramTotalMB: num(p[3]), tempC: num(p[4]) };
}
let gpuCache = { available: false, name: null, utilPct: null, vramUsedMB: null,
  vramTotalMB: null, tempC: null, note: 'not sampled yet' };
let gpuCacheAt = 0;
let gpuRefreshing = false;
function refreshGpu() {
  if (gpuRefreshing || Date.now() - gpuCacheAt < 5000) return;
  gpuRefreshing = true;
  const cmd = process.env.WORKER_NVIDIA_SMI || 'nvidia-smi';
  let child;
  try {
    child = spawn(cmd, ['--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu',
      '--format=csv,noheader,nounits'], { windowsHide: true });
  } catch {
    gpuCache = { ...gpuCache, available: false, note: 'nvidia-smi not available' };
    gpuCacheAt = Date.now(); gpuRefreshing = false; return;
  }
  let out = '';
  let settled = false;
  const killer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, 3000);
  child.stdout?.on('data', (d) => { out += d; });
  child.on('error', () => {
    if (settled) return; settled = true;
    clearTimeout(killer);
    gpuCache = { available: false, name: null, utilPct: null, vramUsedMB: null,
      vramTotalMB: null, tempC: null, note: 'nvidia-smi not available' };
    gpuCacheAt = Date.now(); gpuRefreshing = false;
  });
  child.on('close', (code) => {
    if (settled) return; settled = true;
    clearTimeout(killer);
    const parsed = code === 0 ? parseGpuCsv(out) : null;
    gpuCache = parsed || { available: false, name: null, utilPct: null,
      vramUsedMB: null, vramTotalMB: null, tempC: null,
      note: 'nvidia-smi returned no GPU data' };
    gpuCacheAt = Date.now(); gpuRefreshing = false;
  });
}
function remotionCaches() {
  try {
    return fs.readdirSync(REMOTION_CACHE)
      .filter((d) => fs.existsSync(path.join(REMOTION_CACHE, d, '.install-complete')));
  } catch { return []; }
}
function jobSummary(job) {
  if (!job) return null;
  return { id: job.id, name: job.name, kind: job.kind, state: job.state,
    phase: job.phase, progressPct: job.progressPct, etaSec: job.etaSec,
    framesDone: job.framesDone, framesTotal: job.framesTotal,
    created: job.created, started: job.started || null,
    finished: job.finished || null,
    elapsedSec: job._t0 ? Math.round((Date.now() - job._t0) / 1000) : null,
    outBytes: job.outBytes || 0, error: job.error || null };
}
function historySummary() {
  return [...history].reverse().map((h) => ({
    id: h.id, name: h.name, kind: h.kind, state: h.state,
    started: h.started, finished: h.finished, durationSec: h.durationSec,
    outBytes: h.outBytes, error: h.error || null,
    downloadUrl: h.state === 'done' && h.outPath && fs.existsSync(h.outPath)
      ? `/api/history/${h.id}/out.mp4` : null,
  }));
}
function statusPayload(bind) {
  refreshGpu();
  const totalMem = os.totalmem(), freeMem = os.freemem();
  const logJob = running || (lastJobId ? jobs.get(lastJobId) : null);
  return {
    ok: true, app: 'dandi-render-app', version: VERSION, host: os.hostname(),
    bind, port: PORT, connection: connectionStatus(bind),
    uptimeSec: Math.round((Date.now() - STARTED_AT) / 1000),
    paused, state: running ? 'rendering' : (paused && queue.length ? 'paused' : 'idle'),
    cpu: { pct: cpuPct(), cores: os.cpus().length, model: os.cpus()[0]?.model || null },
    ram: { usedGB: Math.round((totalMem - freeMem) / 2 ** 30 * 10) / 10,
      totalGB: Math.round(totalMem / 2 ** 30 * 10) / 10,
      pct: Math.round((1 - freeMem / totalMem) * 1000) / 10 },
    diskFreeGB: diskFreeGB(),
    gpu: gpuCache,
    versions: versions(), pid: process.pid,
    remotionCaches: remotionCaches(),
    running: jobSummary(running),
    queue: queue.map(jobSummary),
    history: historySummary(),
    logTail: logJob ? logJob.log.slice(-6000) : '',
    logJobName: logJob ? logJob.name : null,
    update: { supported: true, endpoint: '/update', supervised: !!process.env.DANDI_SUPERVISED },
  };
}
function maybeStartNext() {
  if (!running && !paused && queue.length) runJob(queue.shift());
}


// ---- v3.1.0: embedded dashboard (no external assets, works offline) ----
function dashboardHtml(bind) {
  const v = escapeHtml(VERSION), host = escapeHtml(os.hostname());
  const addr = escapeHtml(bind + ':' + PORT);
  const conn = connectionStatus(bind);
  const connLabel = conn.state === 'connected' ? 'Connected to Muse'
    : conn.state === 'not-set-up' ? 'Not set up — open Connection setup in the app menu'
    : 'Tailscale disconnected';
  const connClass = conn.state === 'connected' ? ''
    : conn.state === 'not-set-up' ? ' notset' : ' disconnected';
  const addrLabel = bind === '127.0.0.1' ? 'Local' : 'Tailscale';
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Dandi Render App</title>
<style>
:root{--bg:#0a211a;--panel:#103327;--panel2:#0d2b20;--line:#1f4d3a;--cream:#f5ecd7;
--muted:#b9c4b2;--gold:#d9a441;--gold2:#f0c56b;--red:#e06c5a;--green:#5fc98a}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--cream);
font:15px/1.45 -apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
header{display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between;
padding:16px 20px;background:linear-gradient(135deg,#0d2f23,#123f2d);border-bottom:2px solid var(--gold)}
h1{margin:0;font-size:22px;letter-spacing:.3px}h1 .gold{color:var(--gold2)}
.sub{color:var(--muted);font-size:13px}
.pill{display:inline-block;padding:4px 14px;border-radius:999px;font-weight:700;font-size:13px;
background:#1d4d38;color:var(--green);border:1px solid var(--green)}
.pill.rendering{color:var(--gold2);border-color:var(--gold);background:#3d2f10}
.pill.paused{color:var(--red);border-color:var(--red);background:#3a1a14}
.pill.conn{margin-left:8px}
.pill.conn.notset{color:var(--gold2);border-color:var(--gold);background:#3d2f10}
.pill.conn.disconnected{color:var(--red);border-color:var(--red);background:#3a1a14}
main{padding:16px 20px;max-width:1240px;margin:0 auto}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:12px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:14px}
.card h2{margin:0 0 8px;font-size:13px;text-transform:uppercase;letter-spacing:1px;color:var(--gold2)}
.big{font-size:28px;font-weight:800}.small{color:var(--muted);font-size:13px}
section{background:var(--panel2);border:1px solid var(--line);border-radius:12px;
padding:16px;margin-top:14px}
section h2{margin:0 0 12px;font-size:16px;color:var(--gold2)}
button{background:#17452f;color:var(--cream);border:1px solid var(--gold);border-radius:8px;
padding:8px 14px;font-size:14px;font-weight:600;cursor:pointer;margin:0 6px 6px 0}
button:hover{background:#1d563b}button.danger{border-color:var(--red);color:#ffb3a6}
button:disabled{opacity:.45;cursor:default}
.bar{height:18px;background:#081a13;border:1px solid var(--line);border-radius:999px;overflow:hidden}
.bar>i{display:block;height:100%;width:0;background:linear-gradient(90deg,var(--gold),var(--gold2));
transition:width .6s}
table{width:100%;border-collapse:collapse;font-size:14px}
th,td{text-align:left;padding:7px 8px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--muted);font-weight:600;font-size:12px;text-transform:uppercase;letter-spacing:.6px}
a{color:var(--gold2)}pre{background:#06150f;border:1px solid var(--line);border-radius:10px;
padding:12px;max-height:300px;overflow:auto;font-size:12.5px;white-space:pre-wrap;word-break:break-word}
canvas{width:100%;height:44px;display:block;margin-top:6px}
.row{display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:space-between}
footer{color:var(--muted);font-size:13px;text-align:center;padding:18px}
#msg{color:var(--gold2);min-height:20px;font-size:14px}
@media(max-width:640px){main{padding:12px}.big{font-size:23px}table{font-size:13px}}
</style></head><body>
<header><div><h1>Dandi <span class="gold">Render App</span></h1>
<div class="sub">v${v} &middot; ${host} &middot; ${addrLabel} ${addr} &middot; uptime <span id="uptime">-</span></div></div>
<div><span id="pill" class="pill">Connecting...</span><span id="connPill" class="pill conn${connClass}">${escapeHtml(connLabel)}</span></div></header>
<main>
<div class="grid">
<div class="card"><h2>CPU</h2><div class="big" id="cpuPct">-</div>
<div class="small" id="cpuInfo">-</div><canvas id="cpuSpark" width="300" height="44"></canvas></div>
<div class="card"><h2>RAM</h2><div class="big" id="ramPct">-</div>
<div class="small" id="ramInfo">-</div><canvas id="ramSpark" width="300" height="44"></canvas></div>
<div class="card"><h2>GPU</h2><div class="big" id="gpuPct">-</div>
<div class="small" id="gpuInfo">-</div><canvas id="gpuSpark" width="300" height="44"></canvas></div>
<div class="card"><h2>Disk free</h2><div class="big" id="diskFree">-</div>
<div class="small" id="cacheInfo">-</div></div>
<div class="card"><h2>Software</h2><div class="small" id="versions">-</div></div>
</div>

<section><div class="row"><h2>Controls</h2><div id="msg"></div></div>
<button id="btnPause">Pause queue</button>
<button id="btnCancel" class="danger">Cancel running job</button>
<button id="btnPrune">Prune old job files</button>
<button id="btnClear">Clear finished history</button>
<button id="btnRestart">Restart worker</button>
<button id="btnCopy">Copy diagnostics</button>
<div class="small">Pause stops queued jobs from starting (a running render continues).
Restart is idle-only and unavailable in the first 70s after start, so it can never
trip the update rollback guard.</div></section>

<section><h2>Current job</h2><div id="current"><span class="small">Idle - no job running.</span></div></section>
<section><h2>Queue</h2><div id="queue"><span class="small">Queue empty.</span></div></section>
<section><h2>Job history</h2><div id="history"><span class="small">No finished jobs yet.</span></div></section>
<section><h2>Live log <span class="small" id="logName"></span></h2><pre id="log">-</pre></section>
</main>
<footer>Updates install themselves (signed only) - you do nothing.
Dandi connects over your private Tailscale network. Leave the app window open, laptop plugged in.</footer>
<script>
function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){
return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
function fmtDur(s){if(s==null)return '-';s=Math.round(s);
if(s<60)return s+'s';if(s<3600)return Math.floor(s/60)+'m '+(s%60)+'s';
return Math.floor(s/3600)+'h '+Math.floor(s%3600/60)+'m';}
function fmtBytes(b){if(!b)return '-';if(b<1048576)return Math.round(b/1024)+' KB';
return (b/1048576).toFixed(1)+' MB';}
function pct(v){return v==null?'-':v+'%';}
var lastStatus=null, hist={cpu:[],ram:[],gpu:[]};
function spark(id,data,color){var c=document.getElementById(id);if(!c)return;
var x=c.getContext('2d');x.clearRect(0,0,c.width,c.height);
if(data.length<2)return;x.beginPath();x.strokeStyle=color;x.lineWidth=2;
data.forEach(function(v,i){var px=i/(59)*c.width,py=c.height-3-(Math.min(100,v)/100)*(c.height-6);
if(i===0)x.moveTo(px,py);else x.lineTo(px,py);});x.stroke();}
function pushHist(k,v){if(v==null)return;hist[k].push(v);if(hist[k].length>60)hist[k].shift();}
function msg(t){document.getElementById('msg').textContent=t||'';}
function act(path,label){msg(label+'...');
fetch(path,{method:'POST'}).then(function(r){return r.json().then(function(j){
msg(r.ok?label+' done.':(j.error||label+' failed'));refresh();});})
.catch(function(e){msg(label+' failed: '+e.message);});}
document.getElementById('btnPause').onclick=function(){
act(lastStatus&&lastStatus.paused?'/api/resume':'/api/pause',
lastStatus&&lastStatus.paused?'Resume queue':'Pause queue');};
document.getElementById('btnCancel').onclick=function(){
if(lastStatus&&lastStatus.running&&confirm('Cancel the running job?'))
cancelReq(lastStatus.running.id);};
document.getElementById('btnPrune').onclick=function(){act('/api/prune','Prune');};
document.getElementById('btnClear').onclick=function(){
if(confirm('Clear finished job history?'))act('/api/history/clear','Clear history');};
document.getElementById('btnRestart').onclick=function(){
if(confirm('Restart the worker? The supervisor brings it straight back.'))
act('/api/restart','Restart');};
document.getElementById('btnCopy').onclick=function(){
var t=JSON.stringify(lastStatus,null,2);
if(navigator.clipboard&&navigator.clipboard.writeText)
navigator.clipboard.writeText(t).then(function(){msg('Diagnostics copied.');});
else msg('Clipboard unavailable in this browser.');};
function cancelBtn(id){return '<button class="danger" onclick="cancelJob(\\''+
esc(id)+'\\')">Cancel</button>';}
window.cancelJob=function(id){cancelReq(id);};
function cancelReq(id){msg('Cancel...');
fetch('/jobs/'+encodeURIComponent(id),{method:'DELETE'}).then(function(r){
return r.json().then(function(j){msg(r.ok?'Cancel done.':(j.error||'Cancel failed'));refresh();});})
.catch(function(e){msg('Cancel failed: '+e.message);});}
function render(s){lastStatus=s;
document.getElementById('uptime').textContent=fmtDur(s.uptimeSec);
var pill=document.getElementById('pill');
pill.textContent=s.state==='rendering'?'Rendering':(s.paused?'Paused':'Idle');
pill.className='pill '+(s.state==='rendering'?'rendering':(s.paused?'paused':''));
var conn=s.connection||{}, connPill=document.getElementById('connPill');
if(connPill){
connPill.textContent=conn.state==='connected'?'Connected to Muse':
(conn.state==='not-set-up'?'Not set up — open Connection setup in the app menu':
'Tailscale disconnected');
connPill.className='pill conn '+(conn.state==='connected'?'':
(conn.state==='not-set-up'?'notset':'disconnected'));}
document.getElementById('cpuPct').textContent=pct(s.cpu.pct);
document.getElementById('cpuInfo').textContent=s.cpu.cores+' threads - '+(s.cpu.model||'');
document.getElementById('ramPct').textContent=pct(s.ram.pct);
document.getElementById('ramInfo').textContent=s.ram.usedGB+' / '+s.ram.totalGB+' GB used';
var g=s.gpu||{};
document.getElementById('gpuPct').textContent=g.available?pct(g.utilPct):'n/a';
document.getElementById('gpuInfo').textContent=g.available?
(g.name+' - VRAM '+g.vramUsedMB+'/'+g.vramTotalMB+' MB - '+g.tempC+' C'):
(g.note||'GPU data not available');
document.getElementById('diskFree').textContent=s.diskFreeGB==null?'-':s.diskFreeGB+' GB';
document.getElementById('cacheInfo').textContent='Remotion caches: '+
(s.remotionCaches.length?s.remotionCaches.join(', '):'none yet');
var vv=s.versions||{};
document.getElementById('versions').innerHTML=
'Node '+esc(vv.node||'-')+'<br>npm '+esc(vv.npm||'-')+'<br>Chrome '+esc(vv.chrome||'NOT FOUND')+
'<br>'+esc(vv.ffmpeg||'ffmpeg NOT FOUND');
pushHist('cpu',s.cpu.pct);pushHist('ram',s.ram.pct);pushHist('gpu',g.available?g.utilPct:null);
spark('cpuSpark',hist.cpu,'#f0c56b');spark('ramSpark',hist.ram,'#5fc98a');
spark('gpuSpark',hist.gpu,'#e06c5a');
document.getElementById('btnPause').textContent=s.paused?'Resume queue':'Pause queue';
document.getElementById('btnCancel').disabled=!s.running;
var cur=document.getElementById('current');
if(s.running){var j=s.running,p=j.progressPct==null?0:j.progressPct;
cur.innerHTML='<div class="row"><b>'+esc(j.name)+'</b><span class="small">'+esc(j.kind)+
' - '+esc(j.phase||j.state)+'</span></div>'+
'<div class="bar" style="margin:10px 0"><i style="width:'+p+'%"></i></div>'+
'<div class="small">'+pct(j.progressPct)+
(j.framesTotal!=null?' - frame '+j.framesDone+'/'+j.framesTotal:'')+
' - elapsed '+fmtDur(j.elapsedSec)+' - ETA '+fmtDur(j.etaSec)+'</div>';
}else cur.innerHTML='<span class="small">Idle - no job running.'+
(s.paused?' Queue is paused.':'')+'</span>';
var q=document.getElementById('queue');
q.innerHTML=s.queue.length?'<table><tr><th>#</th><th>Name</th><th>Kind</th><th></th></tr>'+
s.queue.map(function(j,i){return '<tr><td>'+(i+1)+'</td><td>'+esc(j.name)+'</td><td>'+
esc(j.kind)+'</td><td>'+cancelBtn(j.id)+'</td></tr>';}).join('')+'</table>'
:'<span class="small">Queue empty.</span>';
var h=document.getElementById('history');
h.innerHTML=s.history.length?'<table><tr><th>Name</th><th>Kind</th><th>State</th>'+
'<th>Duration</th><th>Output</th><th>Finished</th><th></th></tr>'+
s.history.map(function(j){return '<tr><td>'+esc(j.name)+'</td><td>'+esc(j.kind)+
'</td><td>'+esc(j.state)+'</td><td>'+fmtDur(j.durationSec)+'</td><td>'+fmtBytes(j.outBytes)+
'</td><td>'+esc(j.finished?new Date(j.finished).toLocaleString():'-')+'</td><td>'+
(j.downloadUrl?'<a href="'+esc(j.downloadUrl)+'">Download</a>':'')+'</td></tr>';}).join('')+
'</table>':'<span class="small">No finished jobs yet.</span>';
document.getElementById('logName').textContent=s.logJobName?'('+s.logJobName+')':'';
var log=document.getElementById('log');
var atBottom=log.scrollTop+log.clientHeight>=log.scrollHeight-30;
log.textContent=s.logTail||'-';
if(atBottom)log.scrollTop=log.scrollHeight;}
function refresh(){fetch('/api/status').then(function(r){return r.json();})
.then(render).catch(function(){var p=document.getElementById('pill');
p.textContent='Reconnecting...';p.className='pill paused';});}
refresh();setInterval(refresh,2000);
</script></body></html>`;
}

// ---- progress parsing (exported for unit tests) ----
// Mutates job.phase / progressPct / etaSec / framesDone / framesTotal from a
// chunk of real child output. Understands Remotion CLI lines
// ("Rendered 123/900", "Encoded 123/900", bundling), npm, and render-fast
// ("123/900 rendered", "capture ...", "encode tail").
export function parseProgress(job, text, now = Date.now()) {
  const t = String(text);
  const setFrames = (phase, done, total) => {
    if (!(total > 0) || done < 0 || done > total) return;
    if (job.phase !== phase) { job.phase = phase; job._phaseT0 = now; job._phaseDone0 = done; }
    job.framesDone = done;
    job.framesTotal = total;
    job.progressPct = Math.round((done / total) * 1000) / 10;
    const elapsed = (now - (job._phaseT0 ?? now)) / 1000;
    const advanced = done - (job._phaseDone0 ?? done);
    job.etaSec = advanced > 0 && elapsed > 0
      ? Math.round(elapsed * (total - done) / advanced)
      : null;
  };
  let m;
  if ((m = t.match(/Rendered\s+(\d+)\s*\/\s*(\d+)/))) setFrames('rendering', +m[1], +m[2]);
  else if ((m = t.match(/Encoded\s+(\d+)\s*\/\s*(\d+)/))) setFrames('encoding', +m[1], +m[2]);
  else if ((m = t.match(/(\d+)\s*\/\s*(\d+)\s+rendered/))) setFrames('rendering', +m[1], +m[2]);
  else if (/added \d+ packages|up to date/i.test(t)) { job.phase = 'installing'; job.progressPct = 100; job.etaSec = 0; }
  else if (/npm (install|ci)|installing/i.test(t)) { if (job.phase !== 'rendering') job.phase = 'installing'; }
  else if (/bundl/i.test(t)) { if (!['rendering', 'encoding'].includes(job.phase)) job.phase = 'bundling'; }
  else if (/muxing|encoding/i.test(t)) { if (job.phase === 'rendering') job.phase = 'encoding'; }
  else if ((m = t.match(/(\d+(?:\.\d+)?)%/)) && ['rendering', 'encoding', 'bundling'].includes(job.phase)) {
    job.progressPct = Math.min(100, +m[1]);
  }
  return job;
}

function makeLog(job) {
  return (s) => {
    job.log += s;
    if (job.log.length > 120000) job.log = job.log.slice(-120000);
    for (const line of String(s).split('\n')) if (line.trim()) console.log(`[${job.kind}:${job.name}] ${line}`);
  };
}
function pruneOldJobs(reason) {
  try {
    const active = new Set([running?.id, ...queue.map((j) => j.id)].filter(Boolean));
    const dirs = fs.readdirSync(JOBS, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !active.has(e.name))
      .map((e) => ({ name: e.name, mtime: fs.statSync(path.join(JOBS, e.name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
    let removed = 0;
    dirs.forEach((d, i) => {
      if (i >= 20 || d.mtime < cutoff) {
        fs.rmSync(path.join(JOBS, d.name), { recursive: true, force: true });
        jobs.delete(d.name);
        removed++;
      }
    });
    if (removed) console.log(`[housekeeping:${reason}] pruned ${removed} old job folder(s), kept ${Math.min(dirs.length, 20)}`);
    return removed;
  } catch (e) { console.log(`[housekeeping] prune failed: ${e.message}`); return 0; }
}
function finish(job, state) {
  job.state = state;
  job.phase = state;
  if (state === 'done') { job.progressPct = 100; job.etaSec = 0; }
  job.finished = new Date().toISOString();
  running = null;
  recordHistory(job);
  pruneOldJobs('after-job');
  maybeStartNext();
}
function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); }
    catch { try { child.kill('SIGKILL'); } catch { /* already dead */ } }
  }
}
// Run a child, streaming output to the job log. Resolves with exit code.
// Real child output feeds the progress parser and the stall watchdog; the
// "... still running" heartbeat deliberately does neither.
function runChild(job, log, cmd, args, opts = {}) {
  return new Promise((resolve) => {
    if (job.cancelled) { log('cancelled before child start\n'); resolve(-1); return; }
    log(`$ ${cmd} ${args.join(' ')}\n`);
    const child = spawn(cmd, args, {
      ...opts, windowsHide: true, detached: process.platform !== 'win32',
    });
    job.child = child;
    job.lastOutputAt = Date.now();
    const beat = setInterval(() => {
      log(`... still running (${Math.round((Date.now() - job._t0) / 1000)}s)\n`);
      if (!job.cancelled && Date.now() - job.lastOutputAt > STALL_MS) {
        job.stalled = true;
        job.error = `stalled: no output for ${Math.round(STALL_MS / 1000)}s — killed by watchdog`;
        log(`\nWATCHDOG: ${job.error}\n`);
        killTree(child);
      }
    }, Math.min(30000, Math.max(250, Math.floor(STALL_MS / 4))));
    const onData = (d) => {
      job.lastOutputAt = Date.now();
      const s = d.toString();
      parseProgress(job, s);
      log(s);
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('error', (e) => { clearInterval(beat); log(`spawn error: ${e.message}\n`); resolve(-1); });
    child.on('close', (code) => { clearInterval(beat); resolve(code ?? -1); });
  });
}
function checkZipEntries(zipPath, log) {
  const r = spawnSync('tar', ['-tf', zipPath], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  if (r.status !== 0) { log(`zip listing failed (tar status=${r.status}); relying on post-extract scan\n`); return; }
  for (const entry of r.stdout.split('\n').map((s) => s.trim()).filter(Boolean)) {
    const norm = entry.replace(/\\/g, '/');
    if (norm.startsWith('/') || /^[a-zA-Z]:/.test(norm) || norm.split('/').includes('..'))
      throw new Error(`unsafe zip entry rejected: ${entry}`);
  }
  log(`zip entries checked ok (${r.stdout.split('\n').filter(Boolean).length})\n`);
}
function scanForEscapingSymlinks(dir, root) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) {
      const target = path.resolve(path.dirname(p), fs.readlinkSync(p));
      if (!target.startsWith(root)) throw new Error(`escaping symlink rejected: ${p}`);
    } else if (e.isDirectory()) scanForEscapingSymlinks(p, root);
  }
}
function extractZip(zipPath, workDir, log) {
  fs.mkdirSync(workDir, { recursive: true });
  log(`zip bytes=${fs.existsSync(zipPath) ? fs.statSync(zipPath).size : 'missing'}\n`);
  checkZipEntries(zipPath, log);
  const attempts = [
    ['tar', ['-xf', zipPath, '-C', workDir]],
    ['powershell', ['-NoProfile', '-Command',
      `Expand-Archive -LiteralPath '${zipPath}' -DestinationPath '${workDir}' -Force`]],
    ['unzip', ['-o', zipPath, '-d', workDir]],
  ];
  for (const [cmd, args] of attempts) {
    const r = spawnSync(cmd, args, { encoding: 'utf8' });
    const got = fs.readdirSync(workDir).length;
    log(`extract via ${cmd}: status=${r.status} entries=${got} ${(r.stderr || '').slice(0, 300)}\n`);
    if (got > 0) break;
  }
  if (!fs.readdirSync(workDir).length) throw new Error('extract produced nothing');
  scanForEscapingSymlinks(workDir, path.resolve(workDir));
}
function findFile(d, name, depth = 0) {
  if (depth > 3 || !fs.existsSync(d)) return null;
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isFile() && e.name === name) return p;
    if (e.isDirectory() && e.name !== 'node_modules') { const f = findFile(p, name, depth + 1); if (f) return f; }
  }
  return null;
}

// ---- faceless-shorts render-fast job (v2 behaviour) ----
async function runRenderFastJob(job, log) {
  job.phase = 'extracting';
  const dir = path.join(JOBS, job.id);
  const workDir = path.join(dir, 'work');
  extractZip(path.join(dir, 'project.zip'), workDir, log);
  const rf = findFile(workDir, 'render-fast.mjs');
  log('extracted: ' + fs.readdirSync(workDir).join(', ') + '\n');
  if (!rf) throw new Error('render-fast.mjs not found after extract');
  const work = path.dirname(rf); job.work = work;
  const chrome = findChrome();
  if (!chrome) throw new Error('Chrome not found');
  if (!ffmpegVersion()) throw new Error('ffmpeg not found (bundled copy missing and none in PATH)');
  fs.mkdirSync(path.join(work, 'project', 'renders'), { recursive: true });
  const env = { ...process.env, CHROME: chrome, FFMPEG, FPS: String(job.fps || 24) };
  if (job.qs) env.QS = job.qs; else delete env.QS;
  delete env.SOFTWARE_GL;
  job.phase = 'rendering';
  log(`render start fps=${env.FPS} workers=${job.workers} qs=${env.QS || '(full quality)'}\n`);
  const out = path.join(work, 'project', 'renders', 'out.mp4');
  job.outPath = out;
  const code = await runChild(job, log, process.execPath,
    [path.join(work, 'render-fast.mjs'), path.join(work, 'project'), out,
     '--workers', String(job.workers || 2)], { env, cwd: work });
  job.outBytes = fs.existsSync(out) ? fs.statSync(out).size : 0;
  log(`\nexit=${code} outBytes=${job.outBytes}\n`);
  if (job.cancelled) return 'cancelled';
  if (job.stalled) return 'failed';
  return code === 0 && fs.existsSync(out) ? 'done' : 'failed';
}

// ---- Remotion job (v2 behaviour + GPU force flag) ----
async function runRemotionJob(job, log) {
  job.phase = 'extracting';
  const dir = path.join(JOBS, job.id);
  const stage = path.join(dir, 'stage');
  extractZip(path.join(dir, 'project.zip'), stage, log);
  const pkgPath = findFile(stage, 'package.json');
  if (!pkgPath) throw new Error('package.json not found after extract');
  const projSrc = path.dirname(pkgPath);
  const pkgRaw = fs.readFileSync(pkgPath);
  const pkg = JSON.parse(pkgRaw.toString('utf8'));
  const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
  if (!deps.remotion && !deps['@remotion/cli'])
    throw new Error('package.json has no remotion dependency — not a Remotion project');
  const lockPath = path.join(projSrc, 'package-lock.json');
  const hash = crypto.createHash('sha256')
    .update(pkgRaw).update(fs.existsSync(lockPath) ? fs.readFileSync(lockPath) : '')
    .digest('hex').slice(0, 16);
  job.pkgHash = hash;
  const cacheDir = path.join(REMOTION_CACHE, hash);
  const work = path.join(cacheDir, `work-${job.id}`);
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.rmSync(work, { recursive: true, force: true });
  fs.cpSync(projSrc, work, { recursive: true });
  job.work = work;
  log(`remotion project: ${pkg.name || '(unnamed)'} hash=${hash} comp=${job.comp} video=${job.video || '(default)'} look=${job.look}\n`);

  const marker = path.join(cacheDir, '.install-complete');
  const cliEntry = () => process.env.WORKER_REMOTION_CLI ||
    path.join(cacheDir, 'node_modules', '@remotion', 'cli', 'remotion-cli.js');
  if (fs.existsSync(marker) && fs.existsSync(cliEntry())) {
    log('npm install: cache hit, skipping\n');
  } else {
    const npmCli = findNpmCli();
    if (!npmCli) throw new Error('bundled npm not found — reinstall Dandi Render App');
    fs.copyFileSync(pkgPath, path.join(cacheDir, 'package.json'));
    if (fs.existsSync(lockPath)) fs.copyFileSync(lockPath, path.join(cacheDir, 'package-lock.json'));
    job.phase = 'installing';
    log('npm install: FIRST TIME for this engine version — several minutes, needs internet, hundreds of MB. Leave window open.\n');
    const useCi = fs.existsSync(lockPath);
    const code = await runChild(job, log, process.execPath,
      [npmCli, useCi ? 'ci' : 'install', '--no-audit', '--no-fund'],
      { cwd: cacheDir, env: { ...process.env, CI: '1' } });
    if (job.cancelled) return 'cancelled';
    if (code !== 0) throw new Error(`npm ${useCi ? 'ci' : 'install'} failed exit=${code}`);
    if (!fs.existsSync(cliEntry())) throw new Error('install finished but @remotion/cli not found');
    fs.writeFileSync(marker, new Date().toISOString());
    log('npm install: done, cached for future jobs\n');
  }

  const chrome = findChrome();
  if (!chrome) throw new Error('Chrome not found');
  const entry = ['src/index.ts', 'src/index.tsx', 'src/index.js']
    .find((p) => fs.existsSync(path.join(work, p)));
  if (!entry) throw new Error('src/index.ts entry not found');
  const out = path.join(work, 'out.mp4');
  job.outPath = out;
  job.phase = 'bundling';
  // --gl=angle = ANGLE (D3D11 on Windows) so WebGL/Three.js uses the GPU.
  // --chromium-flags takes a JSON object (verified against the installed
  // @remotion/cli); force_high_performance_gpu makes Chrome pick the MX110
  // instead of silently using the Intel UHD. Codec/quality defaults are
  // untouched — no hardware-acceleration encoding (unproven on MX110).
  const chromiumFlags = JSON.stringify({ force_high_performance_gpu: true });
  const args = [cliEntry(), 'render', entry, job.comp, out,
    `--browser-executable=${chrome}`, '--gl=angle',
    `--chromium-flags=${chromiumFlags}`,
    `--concurrency=${job.concurrency}`];
  if (job.frames) args.push(`--frames=${job.frames}`);
  const env = { ...process.env, REMOTION_LOOK: job.look };
  if (job.video) env.VIDEO = job.video;
  delete env.SOFTWARE_GL;
  log(`remotion render start comp=${job.comp} concurrency=${job.concurrency} chrome=${chrome} gl=angle chromium-flags=${chromiumFlags}\n`);
  const code = await runChild(job, log, process.execPath, args, { cwd: work, env });
  job.outBytes = fs.existsSync(out) ? fs.statSync(out).size : 0;
  log(`\nexit=${code} outBytes=${job.outBytes}\n`);
  if (job.cancelled) return 'cancelled';
  if (job.stalled) return 'failed';
  return code === 0 && fs.existsSync(out) ? 'done' : 'failed';
}

function runJob(job) {
  running = job; lastJobId = job.id; job.state = 'running'; job.phase = 'starting';
  job.started = new Date().toISOString(); job._t0 = Date.now();
  job._phaseT0 = job._t0; job._phaseDone0 = 0;
  const log = makeLog(job);
  (async () => {
    try {
      const state = job.kind === 'remotion'
        ? await runRemotionJob(job, log)
        : await runRenderFastJob(job, log);
      log(`state=${state}\n`);
      finish(job, state);
    } catch (e) {
      if (job.cancelled) { log('\ncancelled\n'); finish(job, 'cancelled'); return; }
      job.error = e.message;
      log('\nERROR ' + e.message + '\n');
      finish(job, 'failed');
    }
  })();
}

function writeHeartbeat(healthy) {
  try {
    fs.writeFileSync(path.join(DATA_DIR, 'heartbeat.json'), JSON.stringify({
      version: VERSION, pid: process.pid, healthy,
      ts: new Date().toISOString(),
      running: running ? running.id : null, queued: queue.length,
    }));
  } catch { /* best-effort */ }
}

// Stream a request body to a file with a hard size cap. Resolves bytes, or
// rejects with err.code === 'TOO_LARGE'.
function receiveToFile(req, dest, capBytes) {
  return new Promise((resolve, reject) => {
    let bytes = 0;
    const ws = fs.createWriteStream(dest);
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > capBytes && !ws.destroyed) {
        req.unpipe(ws);
        ws.destroy();
        fs.rmSync(dest, { force: true });
        const err = new Error(`upload too large: limit is ${Math.round(capBytes / 1024 / 1024)}MB`);
        err.code = 'TOO_LARGE';
        reject(err);
        req.resume(); // drain the rest so the 413 response reaches the client
      }
    });
    req.pipe(ws);
    ws.on('finish', () => resolve(bytes));
    ws.on('error', reject);
    req.on('error', reject);
  });
}

function main() {
  // Loopback bind (WORKER_BIND=127.0.0.1 from the shell) starts fine with no
  // Tailscale address; unpaired also defaults to loopback so the dashboard
  // is reachable locally before connection setup is done.
  const bind = process.env.WORKER_BIND || tailscaleIP() || (!PAIRED ? '127.0.0.1' : null);
  if (!bind) {
    console.error('ERROR: No Tailscale address found. Is Tailscale running and connected on this laptop?');
    process.exit(1);
  }
  pruneOldJobs('startup');
  const srv = http.createServer(async (req, res) => {
    const remote = (req.socket.remoteAddress || '').replace('::ffff:', '');
    const allowed = isAllowedIp(remote, bind);
    if (!allowed) { res.writeHead(403); res.end('forbidden'); return; }
    const u = new URL(req.url, 'http://x');
    const json = (code, obj) => {
      if (!res.headersSent) res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };

    if (req.method === 'GET' && u.pathname === '/health') {
      const caches = fs.existsSync(REMOTION_CACHE)
        ? fs.readdirSync(REMOTION_CACHE).filter((d) => fs.existsSync(path.join(REMOTION_CACHE, d, '.install-complete')))
        : [];
      const v = versions(); // cached-or-null, never blocks on a subprocess
      return json(200, { ok: true, app: 'dandi-render-app', version: VERSION,
        worker: 'dandi-render-worker/3', host: os.hostname(),
        connection: connectionStatus(bind),
        node: process.version, npm: v.npm, chrome: v.chrome, ffmpeg: v.ffmpeg, pid: process.pid,
        cpus: os.cpus().length, ramGB: Math.round(os.totalmem() / 2 ** 30),
        diskFreeGB: diskFreeGB(),
        remotion: true, remotionCaches: caches,
        update: { supported: true, endpoint: '/update', supervised: !!process.env.DANDI_SUPERVISED },
        running: running ? running.id : null, queued: queue.length,
        paused, uptimeSec: Math.round((Date.now() - STARTED_AT) / 1000) });
    }


    if (req.method === 'GET' && u.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store' });
      return res.end(dashboardHtml(bind));
    }
    if (req.method === 'GET' && u.pathname === '/api/status') {
      return json(200, statusPayload(bind));
    }
    if (req.method === 'POST' && u.pathname === '/api/pause') {
      paused = true;
      console.log('[dashboard] queue paused (running job continues)');
      return json(200, { ok: true, paused });
    }
    if (req.method === 'POST' && u.pathname === '/api/resume') {
      paused = false;
      console.log('[dashboard] queue resumed');
      maybeStartNext();
      return json(200, { ok: true, paused, running: running ? running.id : null });
    }
    if (req.method === 'POST' && u.pathname === '/api/prune') {
      const removed = pruneOldJobs('dashboard');
      return json(200, { ok: true, removed });
    }
    if (req.method === 'POST' && u.pathname === '/api/history/clear') {
      const cleared = history.length;
      history = [];
      saveHistory();
      return json(200, { ok: true, cleared });
    }
    if (req.method === 'POST' && u.pathname === '/api/restart') {
      // Supervisor restarts the worker on any exit; rollback only applies
      // during the 60s post-update probation, cleared by the healthy
      // heartbeat. Idle-only + 70s minimum uptime keeps this safe.
      if (running || queue.length)
        return json(409, { error: 'busy: restart refused while a job is running or queued' });
      const minUptimeMs = +(process.env.WORKER_RESTART_MIN_UPTIME_MS || 70000);
      const uptimeMs = Date.now() - STARTED_AT;
      if (process.env.DANDI_SUPERVISED && uptimeMs < minUptimeMs)
        return json(409, { error: 'restart unavailable in the first 70s after start (update probation guard)',
          retryAfterSec: Math.ceil((minUptimeMs - uptimeMs) / 1000) });
      console.log('[dashboard] restart requested; exiting for supervisor to restart');
      json(202, { ok: true, note: 'worker restarting; supervisor brings it back' });
      setTimeout(() => process.exit(0), 300);
      return;
    }
    const hm = u.pathname.match(/^\/api\/history\/([a-z0-9]+)\/out\.mp4$/);
    if (req.method === 'GET' && hm) {
      const h = history.find((x) => x.id === hm[1]);
      if (!h || h.state !== 'done' || !h.outPath || !fs.existsSync(h.outPath))
        return json(404, { error: 'output not available (pruned or not done)' });
      res.writeHead(200, { 'Content-Type': 'video/mp4',
        'Content-Length': fs.statSync(h.outPath).size });
      return fs.createReadStream(h.outPath).pipe(res);
    }

    if (req.method === 'POST' && u.pathname === '/update') {
      if (running || queue.length)
        return json(409, { error: 'busy: a job is running or queued — update refused, retry when idle',
          running: running ? running.id : null, queued: queue.length });
      try {
        fs.mkdirSync(STAGING_DIR, { recursive: true });
        const bytes = await receiveToFile(req, path.join(STAGING_DIR, 'update.zip'), MAX_UPDATE_BYTES);
        fs.writeFileSync(UPDATE_MARKER, JSON.stringify({
          requestedAt: new Date().toISOString(), bytes, fromVersion: VERSION,
        }));
        console.log(`[update] staged ${bytes} bytes; exiting for supervisor to verify + install`);
        json(202, { ok: true, staged: bytes, fromVersion: VERSION,
          note: 'worker restarting; supervisor verifies signature before installing' });
        setTimeout(() => process.exit(42), 300);
      } catch (e) {
        if (e.code === 'TOO_LARGE') return json(413, { error: e.message });
        return json(500, { error: `update staging failed: ${e.message}` });
      }
      return;
    }

    const isRemotion = u.pathname === '/remotion-jobs';
    if (req.method === 'POST' && (u.pathname === '/jobs' || isRemotion)) {
      const comp = u.searchParams.get('comp') || 'Video';
      const video = u.searchParams.get('video') || '';
      const look = u.searchParams.get('look') || 'lite';
      const frames = u.searchParams.get('frames') || '';
      if (!/^[A-Za-z0-9_-]+$/.test(comp)) return json(400, { error: 'bad comp' });
      if (video && !/^[A-Za-z0-9_-]+$/.test(video)) return json(400, { error: 'bad video' });
      if (!['lite', 'full'].includes(look)) return json(400, { error: 'bad look' });
      if (frames && !/^\d+(-\d+)?$/.test(frames)) return json(400, { error: 'bad frames' });
      const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
      const dir = path.join(JOBS, id); fs.mkdirSync(dir, { recursive: true });
      try {
        await receiveToFile(req, path.join(dir, 'project.zip'), MAX_UPLOAD_BYTES);
      } catch (e) {
        fs.rmSync(dir, { recursive: true, force: true });
        if (e.code === 'TOO_LARGE') return json(413, { error: e.message });
        return json(500, { error: `upload failed: ${e.message}` });
      }
      const job = { id, kind: isRemotion ? 'remotion' : 'render-fast',
        name: u.searchParams.get('name') || id,
        fps: +(u.searchParams.get('fps') || 24), workers: +(u.searchParams.get('workers') || 2),
        qs: u.searchParams.get('qs') || '',
        comp, video, look, frames,
        concurrency: Math.min(4, Math.max(1, +(u.searchParams.get('concurrency') || 2))),
        state: 'queued', phase: 'queued', progressPct: null, etaSec: null,
        framesDone: null, framesTotal: null, error: null,
        log: '', created: new Date().toISOString() };
      jobs.set(id, job);
      queue.push(job); maybeStartNext();
      return json(202, { id, state: job.state, kind: job.kind });
    }

    const m = u.pathname.match(/^\/(?:remotion-)?jobs\/([a-z0-9]+)(\/out\.mp4)?$/);
    if (m && req.method === 'DELETE' && !m[2]) {
      const job = jobs.get(m[1]);
      if (!job) return json(404, { error: 'unknown job (worker restarted?)' });
      if (job.state === 'queued') {
        const i = queue.indexOf(job);
        if (i >= 0) queue.splice(i, 1);
        job.state = 'cancelled'; job.phase = 'cancelled';
        job.finished = new Date().toISOString();
        recordHistory(job);
        console.log(`[cancel] queued job ${job.id} removed`);
        return json(200, { id: job.id, state: 'cancelled' });
      }
      if (job.state === 'running') {
        job.cancelled = true;
        job.error = 'cancelled by Dandi';
        console.log(`[cancel] killing running job ${job.id}`);
        killTree(job.child);
        return json(202, { id: job.id, state: 'cancelling' });
      }
      return json(409, { error: `job already ${job.state}`, state: job.state });
    }
    if (req.method === 'GET' && m) {
      const job = jobs.get(m[1]);
      if (!job) return json(404, { error: 'unknown job (worker restarted?)' });
      if (m[2]) {
        const out = job.outPath ||
          path.join(job.work || path.join(JOBS, job.id, 'work'), 'project', 'renders', 'out.mp4');
        if (job.state !== 'done' || !fs.existsSync(out)) return json(409, { error: 'not done', state: job.state });
        res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': fs.statSync(out).size });
        return fs.createReadStream(out).pipe(res);
      }
      const { child, _t0, _phaseT0, _phaseDone0, ...pub } = job;
      return json(200, { ...pub, log: job.log.slice(-8000) });
    }
    json(404, { error: 'not found' });
  });
  srv.listen(PORT, bind, () => {
    // Fast boot: read the on-disk versions cache and refresh it async in
    // the background — no spawnSync probes before health can answer.
    const v = versions();
    const conn = connectionStatus(bind);
    console.log('==============================================');
    console.log(`  DANDI RENDER APP v${VERSION} IS RUNNING`);
    console.log(`  Listening on ${bind}:${PORT} (connection: ${conn.state})`);
    console.log(`  Chrome: ${findChrome() || 'NOT FOUND'}`);
    console.log(`  ffmpeg: ${v.ffmpeg || '(checking in background)'}`);
    console.log(`  npm: ${v.npm || '(checking in background)'} (Remotion renders enabled)`);
    console.log(`  Dashboard: http://${bind}:${PORT}/`);
    console.log('  Leave this window open. Dandi connects and');
    console.log('  updates this app remotely (signed only).');
    console.log('==============================================');
    writeHeartbeat(true);
    setInterval(() => writeHeartbeat(true), 5000).unref();
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
