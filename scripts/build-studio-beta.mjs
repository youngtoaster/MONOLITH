import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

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

function main() {
  const { origin, overlay } = configure();
  if (process.argv.length === 3 && process.argv[2] === '--print-config') {
    process.stdout.write(JSON.stringify(overlay, null, 2) + '\n');
    return;
  }
  if (process.argv.length !== 2 || process.platform !== 'win32') {
    throw new Error('Run npm run studio:package on Windows; use -- --print-config to inspect the generated policy.');
  }
  const staging = mkdtempSync(resolve(tmpdir(), 'monolith-studio-beta-'));
  try {
    const config = resolve(staging, 'tauri.studio-beta.json');
    writeFileSync(config, JSON.stringify(overlay), { flag: 'wx' });
    const result = spawnSync(process.execPath, [resolve(ROOT, 'node_modules/@tauri-apps/cli/tauri.js'), 'build', '--config', config, '--bundles', 'nsis', '--', '--locked'], {
      cwd: ROOT,
      env: {
        ...process.env,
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
