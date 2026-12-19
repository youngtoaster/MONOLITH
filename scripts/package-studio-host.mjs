import { mkdir, readFile, readdir, rm, stat, writeFile, copyFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const HOST_KIT_VERSION = '0.1.0-preview.1';
const buildEnv = new Set([
  'VITE_MONOLITH_STUDIO_URL', 'VITE_MONOLITH_STUDIO_WAV', 'VITE_MONOLITH_STUDIO_BROWSER_HOST',
  'MONOLITH_BUILD_DISCORD_SOCIAL', 'MONOLITH_ENABLE_DISCORD_SOCIAL_BETA',
  'MONOLITH_DISCORD_APPLICATION_ID', 'MONOLITH_STUDIO_DISCORD_SDK_ROOT',
]);

export function isolatedStudioHostBuildEnvironment(base) {
  const env = Object.fromEntries(Object.entries(base).filter(([key]) => !buildEnv.has(key.toUpperCase())));
  return { ...env, VITE_MONOLITH_STUDIO_BROWSER_HOST: '1', VITE_MONOLITH_STUDIO_WAV: '0' };
}

const startCmd = `@echo off
setlocal DisableDelayedExpansion
cd /d "%~dp0" || exit /b 1
node.exe -e "if (process.versions.node.split('.')[0] !== '24') process.exit(1)" >nul 2>&1
if errorlevel 1 (
  echo MONOLITH Studio Host needs Node.js 24 LTS.
  echo Install Node.js 24 for Windows from https://nodejs.org/ and open this file again.
  pause
  exit /b 1
)
node.exe "%~dp0scripts\\start-studio-host.mjs" %*
set "MONOLITH_EXIT_STATUS=%ERRORLEVEL%"
if not "%MONOLITH_EXIT_STATUS%"=="0" pause
exit /b %MONOLITH_EXIT_STATUS%
`.replace(/\n/g, '\r\n');

async function bundledNotices(root, inputs, dependencies) {
  const dirs = new Set();
  for (const input of Object.keys(inputs)) {
    const normalized = input.replaceAll('\\', '/');
    const at = normalized.lastIndexOf('node_modules/');
    if (at < 0) continue;
    const parts = normalized.slice(at + 'node_modules/'.length).split('/');
    const count = parts[0]?.startsWith('@') ? 2 : 1;
    if (parts.length <= count) continue;
    dirs.add(normalized.slice(0, at) + 'node_modules/' + parts.slice(0, count).join('/'));
  }
  // Also include the declared runtime dependencies used in the browser bundle.
  // npm lock is authoritative for the files packaged by the current build.
  for (const name of Object.keys(dependencies)) dirs.add('node_modules/' + name);

  const output = ['MONOLITH Studio Host: third-party runtime notices', '',
    'This kit does not include Node.js or the Discord Social SDK.', ''];
  for (const dir of [...dirs].sort()) {
    const manifest = JSON.parse(await readFile(path.resolve(root, dir, 'package.json'), 'utf8'));
    output.push(`--- ${manifest.name}@${manifest.version} (${typeof manifest.license === 'string' ? manifest.license : 'see notice files'}) ---`, '');
    const files = await readdir(path.resolve(root, dir), { withFileTypes: true });
    const notices = files
      .filter(entry => entry.isFile() && /^(licen[cs]e|copying|notice)(?:\b|_)/i.test(entry.name))
      .map(entry => entry.name)
      .sort();
    for (const file of notices) {
      const noticePath = path.resolve(root, dir, file);
      if ((await stat(noticePath)).size > 256 * 1024) throw new Error(`Unexpectedly large notice for ${manifest.name}.`);
      output.push(`[${file}]`, await readFile(noticePath, 'utf8'), '');
    }
  }
  return output.join('\n');
}

/** Build into a fresh output directory; never replace installed software or a previous kit. */
export async function packageStudioHost(destination, root = ROOT) {
  if (!destination || !path.isAbsolute(destination)) throw new Error('Supply an absolute directory for the new Studio Host kit.');
  const manifest = JSON.parse(await readFile(path.resolve(root, 'package.json'), 'utf8'));
  const launcher = path.resolve(root, 'scripts/start-studio-host.mjs');
  const guide = path.resolve(root, 'docs/studio-host.md');
  const changelog = path.resolve(root, 'docs/studio-host-changelog.md');
  await Promise.all([stat(launcher), stat(guide), stat(changelog)]);

  await mkdir(destination, { recursive: false });
  try {
    const vite = spawnSync(process.execPath, [
      path.resolve(root, 'node_modules/vite/bin/vite.js'), 'build', '--outDir', path.join(destination, 'dist'),
    ], { cwd: root, env: isolatedStudioHostBuildEnvironment(process.env), stdio: 'inherit', windowsHide: true });
    if (vite.error) throw vite.error;
    if (vite.status !== 0) throw new Error('Studio Host browser build failed.');
    if (!(await stat(path.join(destination, 'dist', 'studio-browser-pilot.txt'))).isFile()) {
      throw new Error('Studio Host browser build lacks its pilot marker.');
    }
    const bundled = await build({
      absWorkingDir: root,
      entryPoints: ['server.ts'],
      outfile: path.join(destination, 'server.mjs'),
      bundle: true,
      platform: 'node',
      target: 'node24',
      format: 'esm',
      // Vite is a dev-only import and the exact portable launcher forces production.
      // ws has optional native accelerators; the portable server uses its JS fallbacks.
      external: ['vite', 'bufferutil', 'utf-8-validate'],
      banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
      legalComments: 'inline',
      metafile: true,
    });
    await mkdir(path.join(destination, 'scripts'));
    await Promise.all([
      copyFile(launcher, path.join(destination, 'scripts/start-studio-host.mjs')),
      copyFile(guide, path.join(destination, 'START HERE.md')),
      copyFile(changelog, path.join(destination, 'CHANGELOG.md')),
      writeFile(path.join(destination, 'Start MONOLITH Studio.cmd'), startCmd, { flag: 'wx' }),
      writeFile(path.join(destination, 'THIRD-PARTY-NOTICES.txt'),
        await bundledNotices(root, bundled.metafile.inputs, manifest.dependencies), { flag: 'wx' }),
    ]);
    // A manifest identifies the exact shipped server, independent of publisher ZIP metadata.
    const sha256 = createHash('sha256').update(await readFile(path.join(destination, 'server.mjs'))).digest('hex');
    await writeFile(path.join(destination, 'build.json'), JSON.stringify({
      version: HOST_KIT_VERSION, appVersion: manifest.version, channel: 'studio-host-pilot', nodeMajor: 24, serverSha256: sha256,
    }, null, 2) + '\n', { flag: 'wx' });
  } catch (error) {
    await rm(destination, { recursive: true, force: true });
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 3) throw new Error('Usage: node scripts/package-studio-host.mjs <new absolute directory>');
    await packageStudioHost(process.argv[2]);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
