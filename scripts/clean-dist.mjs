import { rmSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

// Clear stale compiled output before tsc runs. Without this, modules deleted
// from src/ (e.g. the dead sub-agent orchestrator) survive in dist/ and get
// shipped inside the npm tarball / electron-builder package.
const dist = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
rmSync(dist, { recursive: true, force: true });
console.log('[nexus-desktop] cleared dist/');
