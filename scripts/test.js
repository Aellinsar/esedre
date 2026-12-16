import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rawRoot = path.resolve(__dirname, '..');
const canonicalRoot = process.platform === 'win32' ? fs.realpathSync.native(rawRoot) : rawRoot;
const vitestEntry = path.join(canonicalRoot, 'node_modules', 'vitest', 'vitest.mjs');

const extraArgs = process.argv.slice(2);
const vitestArgs = extraArgs[0] === 'run' ? extraArgs : ['run', ...extraArgs];

const result = spawnSync(process.execPath, [vitestEntry, ...vitestArgs], {
  cwd: canonicalRoot,
  stdio: 'inherit',
});

process.exit(result.status ?? 1);
