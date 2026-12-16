// Dandi Render Worker v2 — runs on Kyle's laptop, renders on the laptop GPU.
// Two job types, one shared queue (one job at a time):
//   POST /jobs           faceless-shorts project zip -> render-fast.mjs (v1, unchanged)
//   POST /remotion-jobs  Remotion project zip -> npm install (cached) + Remotion CLI
// Listens ONLY on the Tailscale interface and ONLY accepts connections from
// Muse's tailnet address (or localhost). No ports opened to the internet.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = +(process.env.WORKER_PORT || 8791);
const MUSE_IP = '100.100.1.2'; // Muse's tailnet address; update if it changes
const JOBS = path.join(HERE, 'jobs');
const REMOTION_CACHE = path.join(HERE, 'remotion-cache');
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
function ffmpegVersion() {
  const r = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' });
  return r.status === 0 ? (r.stdout.split('\n')[0] || '').trim() : null;
}
// npm-cli.js shipped beside node.exe on Windows installs; avoids .cmd/shell quoting.
function findNpmCli() {
  const cands = [process.env.WORKER_NPM_CLI,
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    '/usr/lib/node_modules/npm/bin/npm-cli.js',
    '/usr/local/lib/node_modules/npm/bin/npm-cli.js'].filter(Boolean);
  return cands.find((p) => fs.existsSync(p)) || null;
}
function npmVersion() {
  const cli = findNpmCli();
  if (!cli) return null;
  const r = spawnSync(process.execPath, [cli, '--version'], { encoding: 'utf8' });
  return r.status === 0 ? (r.stdout || '').trim() : null;
}

const jobs = new Map();
let running = null;
const queue = [];

function makeLog(job) {
  return (s) => {
    job.log += s;
    if (job.log.length > 120000) job.log = job.log.slice(-120000);
    for (const line of String(s).split('\n')) if (line.trim()) console.log(`[${job.kind}:${job.name}] ${line}`);
  };
}
function finish(job, state) {
  job.state = state; job.finished = new Date().toISOString();
  running = null;
  const next = queue.shift(); if (next) runJob(next);
}
// Run a child, streaming output to the job log. Resolves with exit code.
function runChild(job, log, cmd, args, opts = {}) {
  return new Promise((resolve) => {
    log(`$ ${cmd} ${args.join(' ')}\n`);
    const child = spawn(cmd, args, { ...opts, windowsHide: true });
    job.child = child;
    const beat = setInterval(() => log(`... still running (${Math.round((Date.now() - job._t0) / 1000)}s)\n`), 30000);
    child.stdout?.on('data', (d) => log(d.toString()));
    child.stderr?.on('data', (d) => log(d.toString()));
    child.on('error', (e) => { clearInterval(beat); log(`spawn error: ${e.message}\n`); resolve(-1); });
    child.on('close', (code) => { clearInterval(beat); resolve(code ?? -1); });
  });
}
// Reject zip entries that would escape the extraction dir (zip-slip).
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

// ---- v1: faceless-shorts render-fast job (behaviour unchanged) ----
async function runRenderFastJob(job, log) {
  const dir = path.join(JOBS, job.id);
  const workDir = path.join(dir, 'work');
  extractZip(path.join(dir, 'project.zip'), workDir, log);
  const rf = findFile(workDir, 'render-fast.mjs');
  log('extracted: ' + fs.readdirSync(workDir).join(', ') + '\n');
  if (!rf) throw new Error('render-fast.mjs not found after extract');
  const work = path.dirname(rf); job.work = work;
  const chrome = findChrome();
  if (!chrome) throw new Error('Chrome not found');
  if (!ffmpegVersion()) throw new Error('ffmpeg not found in PATH');
  fs.mkdirSync(path.join(work, 'project', 'renders'), { recursive: true });
  const env = { ...process.env, CHROME: chrome, FPS: String(job.fps || 24) };
  if (job.qs) env.QS = job.qs; else delete env.QS;
  delete env.SOFTWARE_GL; // laptop GPU renders, never SwiftShader
  log(`render start fps=${env.FPS} workers=${job.workers} qs=${env.QS || '(full quality)'}\n`);
  const out = path.join(work, 'project', 'renders', 'out.mp4');
  job.outPath = out;
  const code = await runChild(job, log, process.execPath,
    [path.join(work, 'render-fast.mjs'), path.join(work, 'project'), out,
     '--workers', String(job.workers || 2)], { env, cwd: work });
  job.outBytes = fs.existsSync(out) ? fs.statSync(out).size : 0;
  log(`\nexit=${code} outBytes=${job.outBytes}\n`);
  return code === 0 && fs.existsSync(out) ? 'done' : 'failed';
}

// ---- v2: Remotion job ----
async function runRemotionJob(job, log) {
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
  // Project lives under the cache dir so Node/webpack parent lookup finds the
  // cached node_modules without symlinks/junctions.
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
    if (!npmCli) throw new Error('npm not found beside node.exe — reinstall Node.js LTS');
    fs.copyFileSync(pkgPath, path.join(cacheDir, 'package.json'));
    if (fs.existsSync(lockPath)) fs.copyFileSync(lockPath, path.join(cacheDir, 'package-lock.json'));
    log('npm install: FIRST TIME for this engine version — several minutes, needs internet, hundreds of MB. Leave window open.\n');
    const useCi = fs.existsSync(lockPath);
    const code = await runChild(job, log, process.execPath,
      [npmCli, useCi ? 'ci' : 'install', '--no-audit', '--no-fund'],
      { cwd: cacheDir, env: { ...process.env, CI: '1' } });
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
  // --gl=angle = ANGLE (D3D11 on Windows) so WebGL/Three.js uses the GPU,
  // system Chrome instead of Remotion's downloaded headless shell.
  const args = [cliEntry(), 'render', entry, job.comp, out,
    `--browser-executable=${chrome}`, '--gl=angle',
    `--concurrency=${job.concurrency}`];
  if (job.frames) args.push(`--frames=${job.frames}`);
  const env = { ...process.env, REMOTION_LOOK: job.look };
  if (job.video) env.VIDEO = job.video;
  delete env.SOFTWARE_GL;
  log(`remotion render start comp=${job.comp} concurrency=${job.concurrency} chrome=${chrome} gl=angle\n`);
  const code = await runChild(job, log, process.execPath, args, { cwd: work, env });
  job.outBytes = fs.existsSync(out) ? fs.statSync(out).size : 0;
  log(`\nexit=${code} outBytes=${job.outBytes}\n`);
  return code === 0 && fs.existsSync(out) ? 'done' : 'failed';
}

function runJob(job) {
  running = job; job.state = 'running'; job.started = new Date().toISOString(); job._t0 = Date.now();
  const log = makeLog(job);
  (async () => {
    try {
      const state = job.kind === 'remotion'
        ? await runRemotionJob(job, log)
        : await runRenderFastJob(job, log);
      log(`state=${state}\n`);
      finish(job, state);
    } catch (e) {
      log('\nERROR ' + e.message + '\n');
      finish(job, 'failed');
    }
  })();
}

const bind = process.env.WORKER_BIND || tailscaleIP();
if (!bind) {
  console.error('ERROR: No Tailscale address found. Is Tailscale running and connected on this laptop?');
  process.exit(1);
}
const srv = http.createServer((req, res) => {
  const remote = (req.socket.remoteAddress || '').replace('::ffff:', '');
  if (remote !== MUSE_IP && remote !== '127.0.0.1' && remote !== bind) {
    res.writeHead(403); res.end('forbidden'); return;
  }
  const u = new URL(req.url, 'http://x');
  const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  if (req.method === 'GET' && u.pathname === '/health') {
    const caches = fs.existsSync(REMOTION_CACHE)
      ? fs.readdirSync(REMOTION_CACHE).filter((d) => fs.existsSync(path.join(REMOTION_CACHE, d, '.install-complete')))
      : [];
    return json(200, { ok: true, worker: 'dandi-render-worker/2', host: os.hostname(),
      node: process.version, npm: npmVersion(), chrome: findChrome(), ffmpeg: ffmpegVersion(),
      cpus: os.cpus().length, ramGB: Math.round(os.totalmem() / 2 ** 30),
      remotion: true, remotionCaches: caches,
      running: running ? running.id : null, queued: queue.length });
  }
  const isRemotion = u.pathname === '/remotion-jobs';
  if (req.method === 'POST' && (u.pathname === '/jobs' || isRemotion)) {
    // Validate params that reach a command line / env.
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
    const ws = fs.createWriteStream(path.join(dir, 'project.zip'));
    req.pipe(ws);
    ws.on('finish', () => {
      const job = { id, kind: isRemotion ? 'remotion' : 'render-fast',
        name: u.searchParams.get('name') || id,
        fps: +(u.searchParams.get('fps') || 24), workers: +(u.searchParams.get('workers') || 2),
        qs: u.searchParams.get('qs') || '',
        comp, video, look, frames,
        concurrency: Math.min(4, Math.max(1, +(u.searchParams.get('concurrency') || 2))),
        state: 'queued', log: '', created: new Date().toISOString() };
      jobs.set(id, job);
      if (running) queue.push(job); else runJob(job);
      json(202, { id, state: job.state, kind: job.kind });
    });
    return;
  }
  const m = u.pathname.match(/^\/(?:remotion-)?jobs\/([a-z0-9]+)(\/out\.mp4)?$/);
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
    const { child, _t0, ...pub } = job;
    return json(200, { ...pub, log: job.log.slice(-8000) });
  }
  json(404, { error: 'not found' });
});
srv.listen(PORT, bind, () => {
  console.log('==============================================');
  console.log('  DANDI RENDER WORKER v2 IS RUNNING');
  console.log(`  Listening on Tailscale ${bind}:${PORT}`);
  console.log(`  Chrome: ${findChrome() || 'NOT FOUND'}`);
  console.log(`  ffmpeg: ${ffmpegVersion() || 'NOT FOUND'}`);
  console.log(`  npm: ${npmVersion() || 'NOT FOUND'} (Remotion renders enabled)`);
  console.log('  Leave this window open. Tell Dandi what');
  console.log('  this window says, exactly as shown.');
  console.log('==============================================');
});
