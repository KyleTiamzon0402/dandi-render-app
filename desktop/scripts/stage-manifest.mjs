// Write engine-seed manifest.json (version + sha256 of worker.mjs).
// Node, not python3: Windows Git Bash runners have no python3 (CI exit 127).
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.argv[2];
if (!dir) { console.error('usage: stage-manifest.mjs <engine-seed-dir>'); process.exit(1); }
const src = readFileSync(join(dir, 'worker.mjs'));
const m = src.toString('utf8').match(/const VERSION = '([^']+)'/);
if (!m) { console.error('VERSION not found in worker.mjs'); process.exit(1); }
const manifest = {
  version: m[1],
  sha256: createHash('sha256').update(src).digest('hex'),
  seededBy: 'standalone-installer',
};
writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
console.log(`worker seed ${manifest.version} sha256=${manifest.sha256.slice(0, 16)}...`);
