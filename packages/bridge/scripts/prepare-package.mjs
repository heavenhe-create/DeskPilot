import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(scriptDir, '..');
const repoRoot = path.resolve(pkgDir, '../..');
const sourceWebDist = path.join(repoRoot, 'packages', 'web', 'dist');
const targetWebDist = path.join(pkgDir, 'web-dist');

if (!fs.existsSync(path.join(sourceWebDist, 'index.html'))) {
  console.error(`[prepare-package] Missing built web assets at ${sourceWebDist}`);
  console.error('Run "pnpm --filter @deskpilot/web build" first.');
  process.exit(1);
}

fs.rmSync(targetWebDist, { recursive: true, force: true });
fs.cpSync(sourceWebDist, targetWebDist, { recursive: true });

for (const metaFile of ['README.md', 'LICENSE']) {
  const src = path.join(repoRoot, metaFile);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(pkgDir, metaFile));
  }
}

process.stderr.write(`[prepare-package] Synced web-dist, README.md, and LICENSE into ${pkgDir}\n`);
