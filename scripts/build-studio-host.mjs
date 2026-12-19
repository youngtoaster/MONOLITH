import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^VITE_MONOLITH_/i.test(key)));
const build = spawnSync(process.execPath, [resolve(root, 'node_modules/vite/bin/vite.js'), 'build'], {
  cwd: root,
  stdio: 'inherit',
  env: { ...env, VITE_MONOLITH_STUDIO_BROWSER_HOST: '1' },
});
if (build.error) console.error('Could not start the Studio browser build. Install the locked development dependencies first.');
process.exitCode = build.status ?? 1;
