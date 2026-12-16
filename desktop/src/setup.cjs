// First-run setup for the standalone Dandi Render App (v2 shell).
// Pure filesystem logic, no Electron imports, so it is unit-testable.
//
// Installed layout:
//   %LOCALAPPDATA%\Programs\Dandi Render App\   app + bundled runtime (read-only-ish)
//     resources\runtime\{node,ffmpeg,chromium}  bundled prerequisites
//     resources\engine\supervisor.mjs           trust root (never remotely updated)
//     resources\engine-seed\{worker.mjs,manifest.json}
//     resources\remotion-seed\<hash>\...        pre-bundled Remotion engine cache
//   %LOCALAPPDATA%\Dandi Render App\            writable data (Local, not Roaming:
//     config.json                               cache+jobs are large/machine-specific)
//     data\{jobs,remotion-cache,history.json,...}
//     engine\{current,previous,staging}         worker lives here so signed
//                                               updates never write to Program files
const fs = require('node:fs');
const path = require('node:path');

// TODO(Kyle): after creating the GitHub repo, bake the owner here (and in
// desktop/package.json publish config) so fresh installs auto-update with
// zero config. Until then the updater is dormant.
const DEFAULT_GITHUB_OWNER = 'KyleTiamzon0402';

const DEFAULT_CONFIG = {
  // No hard-wired pairing: fresh installs start unpaired and the first-run
  // wizard writes museIp. Existing installs keep their saved config.json.
  museIp: '',
  port: 8791,
  autoUpdate: true, // active once a GitHub owner is configured (see resolveUpdateConfig)
  githubOwner: '', // TODO(Kyle): set after creating the GitHub repo, or bake into DEFAULT_GITHUB_OWNER
  githubRepo: 'dandi-render-app',
};

function layout(dataRoot) {
  return {
    root: dataRoot,
    config: path.join(dataRoot, 'config.json'),
    data: path.join(dataRoot, 'data'),
    jobs: path.join(dataRoot, 'data', 'jobs'),
    remotionCache: path.join(dataRoot, 'data', 'remotion-cache'),
    history: path.join(dataRoot, 'data', 'history.json'),
    logs: path.join(dataRoot, 'data', 'logs'),
    engine: path.join(dataRoot, 'engine'),
    current: path.join(dataRoot, 'engine', 'current'),
    previous: path.join(dataRoot, 'engine', 'previous'),
    staging: path.join(dataRoot, 'engine', 'staging'),
    migrationLog: path.join(dataRoot, 'migration.log'),
  };
}

function ensureLayout(dataRoot) {
  const l = layout(dataRoot);
  for (const d of [l.root, l.data, l.jobs, l.remotionCache, l.logs,
    l.engine, l.current, l.staging]) fs.mkdirSync(d, { recursive: true });
  return l;
}

function loadConfig(dataRoot) {
  let user = {};
  try { user = JSON.parse(fs.readFileSync(layout(dataRoot).config, 'utf8')); } catch { /* first run */ }
  return { ...DEFAULT_CONFIG, ...user };
}
function saveConfig(dataRoot, patch) {
  const l = ensureLayout(dataRoot);
  const merged = { ...loadConfig(dataRoot), ...patch };
  fs.writeFileSync(l.config, JSON.stringify(merged, null, 2));
  return merged;
}

// --- semver (x.y.z with optional -suffix; enough for worker versions) ---
function parseSemver(v) {
  const m = String(v || '').match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
  return m ? { nums: [ +m[1], +m[2], +m[3] ], pre: m[4] || null } : null;
}
function compareSemver(a, b) {
  const pa = parseSemver(a), pb = parseSemver(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] - pb.nums[i];
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return 1;   // release > prerelease
  if (!pb.pre) return -1;
  return pa.pre < pb.pre ? -1 : 1;
}
function manifestVersion(dir) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    if (m.version) return m.version;
  } catch { /* fall through */ }
  try {
    const src = fs.readFileSync(path.join(dir, 'worker.mjs'), 'utf8');
    const m = src.match(/const VERSION = '([^']+)'/);
    if (m) return m[1];
  } catch { /* ignore */ }
  return null;
}

// Seed engine/current from the bundled worker. Never downgrade: a worker
// installed by signed remote update that is newer than the bundle wins.
function seedWorker(dataRoot, seedDir, log = () => {}) {
  const l = ensureLayout(dataRoot);
  const bundled = manifestVersion(seedDir);
  const installed = manifestVersion(l.current);
  if (!bundled) { log('[setup] no bundled worker seed found'); return { action: 'no-seed', installed }; }
  if (installed && compareSemver(installed, bundled) >= 0) {
    log(`[setup] worker ${installed} already installed (bundle ${bundled}); keeping it`);
    return { action: 'kept', installed, bundled };
  }
  if (installed) { // upgrade: keep the old one as rollback copy
    fs.rmSync(l.previous, { recursive: true, force: true });
    fs.cpSync(l.current, l.previous, { recursive: true });
  }
  fs.rmSync(l.current, { recursive: true, force: true });
  fs.mkdirSync(l.current, { recursive: true });
  for (const f of ['worker.mjs', 'manifest.json']) {
    const src = path.join(seedDir, f);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(l.current, f));
  }
  log(`[setup] seeded worker ${bundled} into AppData engine/current`);
  return { action: installed ? 'upgraded' : 'seeded', installed: bundled, bundled };
}

// Seed the pre-bundled Remotion engine cache (one folder per dependency
// hash). Existing cache entries are never overwritten.
function seedRemotionCache(dataRoot, seedDir, log = () => {}) {
  const l = ensureLayout(dataRoot);
  const seeded = [];
  if (!seedDir || !fs.existsSync(seedDir)) return seeded;
  for (const entry of fs.readdirSync(seedDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dest = path.join(l.remotionCache, entry.name);
    if (fs.existsSync(path.join(dest, '.install-complete'))) continue;
    log(`[setup] seeding bundled Remotion engine cache ${entry.name} (first run, copying)...`);
    fs.rmSync(dest, { recursive: true, force: true });
    fs.cpSync(path.join(seedDir, entry.name), dest, { recursive: true });
    seeded.push(entry.name);
    log(`[setup] Remotion engine cache ${entry.name} ready — first render needs no npm install`);
  }
  return seeded;
}

// --- migration from the old loose-folder install ---
// Candidate loose installs, most likely first. Each entry describes where
// history/cache live inside that folder.
function looseCandidates(homeDir, extraRoots = []) {
  const roots = [homeDir,
    path.join(homeDir, 'Desktop'), path.join(homeDir, 'Downloads'),
    path.join(homeDir, 'Documents'), ...extraRoots].filter(Boolean);
  const out = [];
  for (const r of roots) {
    out.push({ kind: 'loose-app', root: path.join(r, 'DandiRenderApp'),
      data: path.join(r, 'DandiRenderApp', 'data') });
    out.push({ kind: 'v2-worker', root: path.join(r, 'dandi-render-worker'),
      data: path.join(r, 'dandi-render-worker') }); // cache at folder root, no history
  }
  return out;
}
function looksLikeLooseData(cand) {
  try {
    return fs.existsSync(path.join(cand.data, 'remotion-cache')) ||
      fs.existsSync(path.join(cand.data, 'history.json'));
  } catch { return false; }
}

// Copy (never move) history + cache from the first loose install found.
// Never overwrite newer AppData data: history only if missing or source is
// newer; cache entries only if absent/incomplete in AppData.
function migrateLooseInstall(dataRoot, homeDir, { extraRoots = [], log = () => {} } = {}) {
  const l = ensureLayout(dataRoot);
  const report = { found: null, history: 'none', cachesCopied: [] };
  const cand = looseCandidates(homeDir, extraRoots).find(looksLikeLooseData);
  if (!cand) { log('[setup] no loose-folder install found to migrate'); return report; }
  report.found = cand.root;
  log(`[setup] found loose install at ${cand.root}; copying data (original left untouched)`);

  const srcHistory = path.join(cand.data, 'history.json');
  if (fs.existsSync(srcHistory)) {
    const srcMtime = fs.statSync(srcHistory).mtimeMs;
    const destMtime = fs.existsSync(l.history) ? fs.statSync(l.history).mtimeMs : 0;
    if (srcMtime > destMtime) {
      fs.copyFileSync(srcHistory, l.history);
      report.history = 'copied';
      log('[setup] migrated history.json');
    } else {
      report.history = 'kept-newer-appdata';
      log('[setup] AppData history is newer; not overwriting');
    }
  }
  const srcCache = path.join(cand.data, 'remotion-cache');
  if (fs.existsSync(srcCache)) {
    for (const entry of fs.readdirSync(srcCache, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dest = path.join(l.remotionCache, entry.name);
      if (fs.existsSync(path.join(dest, '.install-complete'))) continue;
      log(`[setup] migrating Remotion cache ${entry.name}...`);
      fs.rmSync(dest, { recursive: true, force: true });
      fs.cpSync(path.join(srcCache, entry.name), dest, { recursive: true });
      report.cachesCopied.push(entry.name);
    }
  }
  try {
    fs.appendFileSync(l.migrationLog,
      `${new Date().toISOString()} migrated from ${cand.root}: ` +
      `history=${report.history} caches=${report.cachesCopied.join(',') || 'none'}\n`);
  } catch { /* log is best-effort */ }
  return report;
}

// Bundled runtime paths inside resources/. Returns nulls for anything
// missing so the shell can fall back / report precisely.
function runtimePaths(resourcesDir, platform = process.platform) {
  const exe = platform === 'win32' ? '.exe' : '';
  const p = {
    node: path.join(resourcesDir, 'runtime', 'node', `node${exe}`),
    npmCli: path.join(resourcesDir, 'runtime', 'node', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    ffmpeg: path.join(resourcesDir, 'runtime', 'ffmpeg', `ffmpeg${exe}`),
    ffprobe: path.join(resourcesDir, 'runtime', 'ffmpeg', `ffprobe${exe}`),
    chrome: path.join(resourcesDir, 'runtime', 'chromium',
      platform === 'win32' ? 'chrome-headless-shell.exe' : 'chrome-headless-shell'),
    supervisor: path.join(resourcesDir, 'engine', 'supervisor.mjs'),
    workerSeed: path.join(resourcesDir, 'engine-seed'),
    remotionSeed: path.join(resourcesDir, 'remotion-seed'),
  };
  for (const k of Object.keys(p)) if (!fs.existsSync(p[k])) p[k] = null;
  return p;
}

module.exports = {
  DEFAULT_CONFIG, layout, ensureLayout, loadConfig, saveConfig,
  parseSemver, compareSemver, manifestVersion, seedWorker,
  seedRemotionCache, looseCandidates, migrateLooseInstall, runtimePaths,
};

// ---------- v2.1: paired state + async setup with progress ----------
// Paired = wizard completed, explicit paired flag, OR a migrated/working
// install (migratedFrom, history, or a complete cache). Kyle's migrated
// install therefore never sees the wizard. A fresh install whose config
// only carries defaults is unpaired even though museIp has a default.
function isPaired(dataRoot, cfg) {
  const c = cfg || loadConfig(dataRoot);
  if (c.wizardCompleted === true || c.paired === true) return true;
  if (c.migratedFrom) return true;
  const l = layout(dataRoot);
  try { if (fs.existsSync(l.history)) return true; } catch { /* ignore */ }
  try {
    return fs.readdirSync(l.remotionCache).some((d) =>
      fs.existsSync(path.join(l.remotionCache, d, '.install-complete')));
  } catch { return false; }
}

const fsp = fs.promises;
async function dirBytes(dir) {
  let total = 0;
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); }
  catch { return 0; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) total += await dirBytes(p);
    else if (e.isFile()) { try { total += (await fsp.stat(p)).size; } catch { /* race */ } }
  }
  return total;
}

// Async recursive copy with byte progress. Never blocks the event loop
// for more than one file chunk; safe to run while the window is live.
async function copyDirAsync(src, dest, onBytes = () => {}) {
  await fsp.mkdir(dest, { recursive: true });
  const entries = await fsp.readdir(src, { withFileTypes: true });
  for (const e of entries) {
    const s = path.join(src, e.name), d = path.join(dest, e.name);
    if (e.isDirectory()) await copyDirAsync(s, d, onBytes);
    else if (e.isFile()) {
      await fsp.copyFile(s, d);
      try { onBytes((await fsp.stat(s)).size); } catch { /* race */ }
    }
  }
}

// Plan the heavy first-run copies without doing them. Migration cache
// wins over bundled seed for the same hash (no duplicate work).
async function planCacheCopies(dataRoot, homeDir, remotionSeed, extraRoots = []) {
  const l = ensureLayout(dataRoot);
  const tasks = []; const planned = new Set();
  const cand = looseCandidates(homeDir, extraRoots).find(looksLikeLooseData);
  if (cand) {
    const srcCache = path.join(cand.data, 'remotion-cache');
    if (fs.existsSync(srcCache)) {
      for (const e of fs.readdirSync(srcCache, { withFileTypes: true })) {
        if (!e.isDirectory()) continue;
        const dest = path.join(l.remotionCache, e.name);
        if (fs.existsSync(path.join(dest, '.install-complete'))) continue;
        const src = path.join(srcCache, e.name);
        tasks.push({ kind: 'migrate-cache', name: e.name, src, dest,
          bytes: await dirBytes(src) });
        planned.add(e.name);
      }
    }
  }
  if (remotionSeed && fs.existsSync(remotionSeed)) {
    for (const e of fs.readdirSync(remotionSeed, { withFileTypes: true })) {
      if (!e.isDirectory() || planned.has(e.name)) continue;
      const dest = path.join(l.remotionCache, e.name);
      if (fs.existsSync(path.join(dest, '.install-complete'))) continue;
      const src = path.join(remotionSeed, e.name);
      tasks.push({ kind: 'seed-cache', name: e.name, src, dest,
        bytes: await dirBytes(src) });
      planned.add(e.name);
    }
  }
  return { tasks, looseFound: cand ? cand.root : null,
    totalBytes: tasks.reduce((a, t) => a + t.bytes, 0) };
}

// Execute planned copies via a .partial staging dir + rename, so the
// worker never sees a half-copied cache (.install-complete appears
// atomically with the rename). Reports real byte progress.
async function runCacheCopies(tasks, { log = () => {}, onProgress = () => {} } = {}) {
  const total = tasks.reduce((a, t) => a + t.bytes, 0);
  let done = 0; const completed = [];
  for (const t of tasks) {
    if (fs.existsSync(path.join(t.dest, '.install-complete'))) {
      done += t.bytes; onProgress({ done, total, label: t.name }); continue;
    }
    log(`[setup] ${t.kind === 'seed-cache' ? 'seeding' : 'migrating'} ` +
      `Remotion cache ${t.name} (${Math.round(t.bytes / 1048576)} MB) in background...`);
    const partial = t.dest + '.partial';
    await fsp.rm(partial, { recursive: true, force: true });
    await copyDirAsync(t.src, partial, (n) => {
      done += n; onProgress({ done: Math.min(done, total), total, label: t.name });
    });
    await fsp.rm(t.dest, { recursive: true, force: true });
    await fsp.rename(partial, t.dest);
    completed.push(t.name);
    log(`[setup] Remotion cache ${t.name} ready`);
  }
  onProgress({ done: total, total, label: null });
  return completed;
}

// Small synchronous essentials only (layout/config/worker seed/history).
// The heavy cache copies are planned + run async by the caller.
function essentialSetup(dataRoot, homeDir, runtime, extraRoots = [], log = () => {}) {
  const l = ensureLayout(dataRoot);
  const fresh = !fs.existsSync(l.config);
  if (fresh) saveConfig(dataRoot, { paired: false, wizardCompleted: false });
  let migratedFrom = null;
  const cand = looseCandidates(homeDir, extraRoots).find(looksLikeLooseData);
  if (cand) {
    migratedFrom = cand.root;
    const srcHistory = path.join(cand.data, 'history.json');
    if (fs.existsSync(srcHistory)) {
      const srcMtime = fs.statSync(srcHistory).mtimeMs;
      const destMtime = fs.existsSync(l.history) ? fs.statSync(l.history).mtimeMs : 0;
      if (srcMtime > destMtime) { fs.copyFileSync(srcHistory, l.history); log('[setup] migrated history.json'); }
    }
    saveConfig(dataRoot, { migratedFrom });
  }
  let worker = null;
  if (runtime && runtime.workerSeed) {
    try { worker = seedWorker(dataRoot, runtime.workerSeed, log); }
    catch (e) { log(`[setup] worker seed failed: ${e.message}`); }
  }
  return { fresh, migratedFrom, worker };
}

module.exports.isPaired = isPaired;
module.exports.dirBytes = dirBytes;
module.exports.copyDirAsync = copyDirAsync;
module.exports.planCacheCopies = planCacheCopies;
module.exports.runCacheCopies = runCacheCopies;
module.exports.essentialSetup = essentialSetup;

// Resolve effective auto-update settings. Legacy installs persisted
// autoUpdate:false + githubOwner:'' from the pre-GitHub build; that exact
// combination means "not configured yet", not "user opted out", so it
// becomes enabled once an owner exists. Explicit opt-out: autoUpdate:'off'.
function resolveUpdateConfig(cfg) {
  const c = cfg || {};
  const owner = c.githubOwner || DEFAULT_GITHUB_OWNER;
  const repo = c.githubRepo || 'dandi-render-app';
  const enabled = !!owner && c.autoUpdate !== 'off';
  return { enabled, owner, repo };
}
module.exports.resolveUpdateConfig = resolveUpdateConfig;
module.exports.DEFAULT_GITHUB_OWNER = DEFAULT_GITHUB_OWNER;
