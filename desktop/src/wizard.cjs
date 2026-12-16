// First-run Tailscale pairing wizard — pure state machine, no Electron.
// Spec: ~/workspace/render-worker/FIRST-RUN-WIZARD-SPEC.md
// Steps: welcome -> install-tailscale -> connect-tailscale ->
//        find-muse -> choose-peer (multiple) -> pair -> done
// Already-paired/migrated installs skip entirely (see setup.isPaired).
const lib = require('./lib.cjs');

function peerIp(peer) {
  const ips = (peer && peer.TailscaleIPs) || [];
  return ips.find((ip) => lib.isTailscaleIp(ip)) || null;
}
function peerName(peer) {
  return String((peer && (peer.HostName || peer.DNSName)) || '').replace(/\.$/, '');
}

// Parse `tailscale status --json` output (object or JSON string).
function parseStatus(raw) {
  let s = raw;
  if (typeof raw === 'string') { try { s = JSON.parse(raw); } catch { return null; } }
  if (!s || typeof s !== 'object') return null;
  const selfIps = (s.Self && s.Self.TailscaleIPs) || [];
  const selfIp = selfIps.find((ip) => lib.isTailscaleIp(ip)) || null;
  const peers = Object.values(s.Peer || {}).map((p) => ({
    name: peerName(p), ip: peerIp(p),
    online: p.Online === true,
    lastSeen: p.LastSeen || null,
  })).filter((p) => p.ip);
  return {
    backendState: s.BackendState || null,
    selfIp,
    peers,
    musePeers: peers.filter((p) => p.name.toLowerCase() === 'muse' ||
      p.name.toLowerCase().startsWith('muse.')),
  };
}

// Evaluate wizard state from detection results.
// input: { installed: bool, status: parseStatus()|null, paired: bool,
//          started: bool (user clicked Get started) }
function evaluate({ installed, status, paired, started }) {
  if (paired) return { step: 'done', paired: true };
  if (!started) return { step: 'welcome' };
  if (!installed) return { step: 'install-tailscale' };
  if (!status || status.backendState !== 'Running' || !status.selfIp) {
    return { step: 'connect-tailscale',
      backendState: status ? status.backendState : null };
  }
  if (status.musePeers.length === 0)
    return { step: 'find-muse', selfIp: status.selfIp };
  if (status.musePeers.length > 1)
    return { step: 'choose-peer', selfIp: status.selfIp, peers: status.musePeers };
  return { step: 'pair', selfIp: status.selfIp, peer: status.musePeers[0] };
}

// Ongoing connection state for dashboard/menu.
function connectionState({ paired, status }) {
  if (!paired) return 'not-set-up';
  if (!status || status.backendState !== 'Running' || !status.selfIp)
    return 'tailscale-disconnected';
  if (!status.musePeers.length) return 'muse-not-seen';
  return 'connected';
}

module.exports = { parseStatus, evaluate, connectionState, peerIp, peerName };
