import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { build } from 'esbuild';

const rootDir = process.cwd();
const testEntries = [
  ...fs
    .readdirSync(path.join(rootDir, 'src', 'utils'))
    .filter((f) => f.endsWith('.test.ts'))
    .map((f) => path.join(rootDir, 'src', 'utils', f)),
  ...fs
    .readdirSync(path.join(rootDir, 'src', 'engine'))
    .filter((f) => f.endsWith('.test.ts'))
    .map((f) => path.join(rootDir, 'src', 'engine', f)),
  ...fs
    .readdirSync(path.join(rootDir, 'src', 'services'))
    .filter((f) => f.endsWith('.test.ts'))
    .map((f) => path.join(rootDir, 'src', 'services', f)),
];

const tmpOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-tests-'));
try {
  await build({
    entryPoints: testEntries,
    outdir: tmpOutDir,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    outExtension: { '.js': '.mjs' },
    external: ['node:*'],
  });

  const bundled = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.mjs')) bundled.push(full);
    }
  };
  walk(tmpOutDir);

  execFileSync(process.execPath, ['--test', ...bundled], { stdio: 'inherit' });
} finally {
  fs.rmSync(tmpOutDir, { recursive: true, force: true });
}
