import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { STUDIO_DISCORD_APP_ID, studioDiscordBuildEnvironment, verifyStudioDiscordSdk, withStudioDiscordResources } from './studio-discord-sdk.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

/** The operator supplies an explicit certificate name, not an arbitrary URL or CSP source. */
export function studioBetaOrigin(input) {
  const source = typeof input === 'string' ? input.trim() : '';
  const match = /^https:\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?::([0-9]{1,5}))?\/?$/i.exec(source);
  if (!match) throw new Error('Set MONOLITH_STUDIO_BETA_ORIGIN to a trusted HTTPS DNS origin without a path, for example https://studio.example.org.');
  const labels = match[1].toLowerCase().split('.');
  if (labels.join('.').length > 253 || labels.some(label => label.length > 63 || label.startsWith('-') || label.endsWith('-')) ||
      !/^[a-z]/.test(labels.at(-1)) || labels.at(-1) === 'localhost' || (match[2] && (Number(match[2]) === 0 || Number(match[2]) > 65535))) {
    throw new Error('Studio beta requires a valid non-loopback DNS hostname and HTTPS port.');
  }
  return new URL(source).origin;
}

export function studioBetaConfig(base, input) {
  const origin = studioBetaOrigin(input);
  const csp = base?.app?.security?.csp;
  if (typeof csp !== 'string') throw new Error('Desktop CSP changed; review it before packaging a Studio beta.');
  const sections = csp.split(';');
  const connect = sections.reduce((found, section, index) =>
    /^connect-src(?:\s|$)/.test(section.trim()) ? [...found, index] : found, []);
  if (connect.length !== 1 || sections[connect[0]].trim().replace(/\s+/g, ' ') !== "connect-src 'self' ipc: http://ipc.localhost") {
    throw new Error('Desktop connect-src changed; review it before packaging a Studio beta.');
  }
  const socket = new URL(origin);
  socket.protocol = 'wss:';
  sections[connect[0]] = `${sections[connect[0]].trimEnd()} ${origin} ${socket.origin}`;
  return {
    productName: 'Monolith Studio Beta',
    identifier: 'com.monolith.studio.beta',
    bundle: { windows: { nsis: { installMode: 'currentUser', installerHooks: 'installer/studio-invite-hooks.nsh' } } },
    app: {
      windows: base.app.windows.map(window => window.label === 'main' ? { ...window, title: 'Monolith Studio Beta' } : window),
      security: { csp: sections.join(';') },
    },
  };
}

function configure() {
  const origin = studioBetaOrigin(process.env.MONOLITH_STUDIO_BETA_ORIGIN);
  const base = JSON.parse(readFileSync(resolve(ROOT, 'src-tauri/tauri.conf.json'), 'utf8'));
  return { origin, overlay: studioBetaConfig(base, origin) };
}

function runCmake(args) {
  const result = spawnSync('cmake', args, { cwd: ROOT, stdio: 'inherit' });
  if (result.error || result.status !== 0) {
    throw new Error('Could not build the optional native Discord bridge with CMake and Visual Studio 2022 x64.');
  }
}

function buildDiscordResources(staging) {
  const sdk = verifyStudioDiscordSdk(process.env.MONOLITH_STUDIO_DISCORD_SDK_ROOT);
  const output = resolve(staging, 'discord-social-build');
  if (process.env.MONOLITH_DISCORD_APPLICATION_ID !== STUDIO_DISCORD_APP_ID) {
    throw new Error('The native Discord beta requires the registered MONOLITH Discord application ID.');
  }
  runCmake([
    '-S', resolve(ROOT, 'src-tauri/discord-social'), '-B', output,
    '-G', 'Visual Studio 17 2022', '-A', 'x64',
    `-DMONOLITH_DISCORD_SDK_ROOT=${sdk.directory}`, '-DBUILD_TESTING=ON',
    `-DMONOLITH_DISCORD_APPLICATION_ID=${STUDIO_DISCORD_APP_ID}`,
  ]);
  runCmake(['--build', output, '--config', 'Release']);
  const smoke = spawnSync('ctest', ['--test-dir', output, '-C', 'Release', '--output-on-failure', '--no-tests=error'], {
    cwd: ROOT, stdio: 'inherit',
  });
  if (smoke.error || smoke.status !== 0) {
    throw new Error('The Windows offline Discord SDK smoke test did not pass.');
  }
  const bridge = resolve(output, 'Release/monolith_discord_social.dll');
  const digest = path => createHash('sha256').update(readFileSync(path)).digest('hex');
  return {
    files: { bridge, vendorDll: sdk.vendorDll, notices: sdk.notices },
    fingerprints: { bridgeHash: digest(bridge), runtimeHash: digest(sdk.vendorDll) },
  };
}

function main() {
  const { origin, overlay } = configure();
  const sdkEnabled = process.env.MONOLITH_ENABLE_DISCORD_SOCIAL_BETA === '1';
  if (process.argv.length === 3 && process.argv[2] === '--print-config') {
    if (sdkEnabled) throw new Error('The final Discord resource policy requires an actual Windows SDK build.');
    process.stdout.write(JSON.stringify(overlay, null, 2) + '\n');
    return;
  }
  if (process.argv.length !== 2 || process.platform !== 'win32') {
    throw new Error('Run npm run studio:package on Windows; use -- --print-config to inspect the generated policy.');
  }
  const staging = mkdtempSync(resolve(tmpdir(), 'monolith-studio-beta-'));
  try {
    const discord = sdkEnabled ? buildDiscordResources(staging) : null;
    const config = resolve(staging, 'tauri.studio-beta.json');
    writeFileSync(config, JSON.stringify(withStudioDiscordResources(overlay, discord?.files)), { flag: 'wx' });
    const result = spawnSync(process.execPath, [resolve(ROOT, 'node_modules/@tauri-apps/cli/tauri.js'), 'build', '--config', config, '--bundles', 'nsis', '--', '--locked'], {
      cwd: ROOT,
      env: {
        ...studioDiscordBuildEnvironment(process.env, discord?.fingerprints),
        VITE_MONOLITH_STUDIO_URL: origin,
        VITE_MONOLITH_STUDIO_WAV: '0',
        MONOLITH_BUILD_STUDIO_BETA: '1',
        CARGO_TARGET_DIR: resolve(ROOT, 'src-tauri/target/studio-beta'),
      },
      stdio: 'inherit',
    });
    if (result.error) throw result.error;
    if (result.status !== 0) process.exitCode = result.status ?? 1;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Could not package Studio beta.');
    process.exitCode = 1;
  }
}
