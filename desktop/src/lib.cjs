// Pure helpers for Dandi Render App desktop shell. No Electron imports here,
// so this file is unit-testable with plain node.
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_PORT = 8791;

// Tailscale CGNAT range 100.64.0.0/10
function isTailscaleIp(ip) {
  if (typeof ip !== 'string') return false;
  const m = ip.match(/^100\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [, a, b, c] = m.map(Number);
  return a >= 64 && a <= 127 && b <= 255 && c <= 255;
}

// interfaces: os.networkInterfaces() shape
function findTailscaleIp(interfaces) {
  for (const list of Object.values(interfaces || {})) {
    for (const ni of list || []) {
      if (ni && ni.family === 'IPv4' && !ni.internal && isTailscaleIp(ni.address)) {
        return ni.address;
      }
    }
  }
  return null;
}

function dashboardUrl(ip, port = DEFAULT_PORT) {
  if (!ip) return null;
  return `http://${ip}:${port}/`;
}

// A valid install root contains the supervisor + current worker.
function isInstallRoot(dir) {
  if (!dir || typeof dir !== 'string') return false;
  try {
    return fs.existsSync(path.join(dir, 'app', 'supervisor.mjs')) &&
      fs.existsSync(path.join(dir, 'app', 'current', 'worker.mjs'));
  } catch {
    return false;
  }
}

// Pick the first candidate that is a real install root.
function resolveInstallRoot(candidates) {
  for (const c of candidates || []) {
    if (c && isInstallRoot(c)) return path.resolve(c);
  }
  return null;
}

// Normalise /health or /api/status JSON into what the shell needs.
function parseStatus(json) {
  if (!json || typeof json !== 'object' || json.ok !== true) return null;
  const running = json.running && typeof json.running === 'object' ? json.running : null;
  return {
    version: typeof json.version === 'string' ? json.version : null,
    host: typeof json.host === 'string' ? json.host : null,
    bind: typeof json.bind === 'string' ? json.bind : null,
    port: Number.isInteger(json.port) ? json.port : DEFAULT_PORT,
    state: typeof json.state === 'string' ? json.state
      : (running ? 'rendering' : 'idle'),
    paused: json.paused === true,
    runningJob: running ? {
      name: typeof running.name === 'string' ? running.name : '(unnamed job)',
      progressPct: typeof running.progressPct === 'number' ? running.progressPct : null,
    } : null,
    queued: Array.isArray(json.queue) ? json.queue.length
      : (Number.isInteger(json.queued) ? json.queued : 0),
  };
}

// Only the dashboard origin and our own file pages may load in-window.
function isAllowedNavigation(url, dashUrl) {
  try {
    const u = new URL(url);
    if (u.protocol === 'file:') return true;
    if (!dashUrl) return false;
    return u.origin === new URL(dashUrl).origin;
  } catch {
    return false;
  }
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"]/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

// Auto-update install decision. A downloaded update must NEVER interrupt
// a running render: defer the restart prompt until the engine is idle.
function updateDecision({ downloaded, status }) {
  if (!downloaded) return 'none';
  if (status && status.runningJob) return 'defer-rendering';
  return 'prompt-restart';
}

module.exports = {
  DEFAULT_PORT, isTailscaleIp, findTailscaleIp, dashboardUrl,
  isInstallRoot, resolveInstallRoot, parseStatus, isAllowedNavigation, escapeHtml,
  updateDecision,
};
