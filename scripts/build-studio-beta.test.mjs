import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { studioBetaConfig, studioBetaOrigin } from './build-studio-beta.mjs';

const base = JSON.parse(readFileSync(new URL('../src-tauri/tauri.conf.json', import.meta.url)));

test('binds the same canonical certificate name and exact port to HTTPS and WSS only', () => {
  const origin = studioBetaOrigin('  https://Studio.example.org:443/ ');
  assert.equal(origin, 'https://studio.example.org');
  const overlay = studioBetaConfig(base, 'https://Studio.example.org:8443/');
  const csp = "connect-src 'self' ipc: http://ipc.localhost";
  assert.equal(overlay.app.security.csp, base.app.security.csp.replace(
    csp, csp + ' https://studio.example.org:8443 wss://studio.example.org:8443',
  ));
  assert.notEqual(overlay.identifier, base.identifier);
  assert.notEqual(overlay.productName, base.productName);
  assert.deepEqual(overlay.bundle.windows.nsis, { installMode: 'currentUser', installerHooks: 'installer/studio-invite-hooks.nsh' });
  assert.equal(base.bundle.windows.nsis?.installerHooks, undefined);
  assert.equal(overlay.app.windows.find(window => window.label === 'main').title, 'Monolith Studio Beta');
  assert.equal(base.app.windows.find(window => window.label === 'main').title, 'Monolith DAW');
});

test('rejects credentials, extra endpoints, IP aliases, delimiters, non-HTTPS, paths, and impossible ports', () => {
  for (const input of [
    undefined, '', 'http://studio.example.org', 'wss://studio.example.org', 'https://localhost',
    'https://test.localhost', 'https://127.1', 'https://127.0.0.1', 'https://[::1]',
    'https://*.example.org', 'https://studio.example.org:99999', 'https://studio.example.org:0',
    'https://studio.-example.org', 'https://studio.example.org//', 'https://studio.example.org/.',
    'https://studio.example.org/%2e', 'https://studio.example.org?','https://studio.example.org#room',
    'https://foo:pass@studio.example.org', 'https://studio.example.org;wss:',
    'https://studio.example.org https://other.example.net', 'https://studio.example.org\\@other.example.net',
  ]) {
    assert.throws(() => studioBetaOrigin(input));
  }
});

test('fails closed if the existing packaged connect-src becomes broader or ambiguous', () => {
  for (const csp of [
    null, "default-src 'self'", "connect-src 'self' ipc: http://ipc.localhost; connect-src *",
    "connect-src 'self' ipc: http://ipc.localhost https:", "connect-src 'self' ipc: http://ipc.localhost wss:",
  ]) {
    assert.throws(() => studioBetaConfig({ app: { security: { csp } } }, 'https://studio.example.org'));
  }
});

test('official SDK files are excluded by default and mapped to a fixed installed directory when explicitly enabled', async () => {
  const { withStudioDiscordResources, verifyStudioDiscordSdk } = await import('./studio-discord-sdk.mjs');
  const { resolve } = await import('node:path');
  const overlay = studioBetaConfig(base, 'https://studio.example.org');
  assert.equal(withStudioDiscordResources(overlay), overlay);
  assert.equal(overlay.bundle.resources, undefined);
  const paths = {
    bridge: resolve('mock/monolith_discord_social.dll'),
    vendorDll: resolve('mock/discord_partner_sdk.dll'),
    notices: resolve('mock/License-Notices.txt'),
  };
  const optIn = withStudioDiscordResources(overlay, paths);
  assert.deepEqual(Object.values(optIn.bundle.resources), [
    'discord-social/monolith_discord_social.dll',
    'discord-social/discord_partner_sdk.dll',
    'discord-social/Discord-SDK-License-Notices.txt',
  ]);
  assert.equal(optIn.app, overlay.app);
  assert.throws(() => withStudioDiscordResources(overlay, { ...paths, bridge: 'relative.dll' }));
  assert.throws(() => withStudioDiscordResources(overlay, { ...paths, bridge: paths.vendorDll }));
  assert.throws(() => withStudioDiscordResources(optIn, paths));
  assert.throws(() => verifyStudioDiscordSdk('.'), /absolute path/);
  assert.throws(() => verifyStudioDiscordSdk(resolve('missing-sdk')), /does not match/);
});

test('native gate starts clean and only receives the exact build output hashes', async () => {
  const { studioDiscordBuildEnvironment } = await import('./studio-discord-sdk.mjs');
  const env = {
    Monolith_Build_Discord_Social: '1',
    MONOLITH_DISCORD_BRIDGE_SHA256: 'attacker',
    MONOLITH_STUDIO_DISCORD_SDK_ROOT: 'private',
    MONOLITH_ENABLE_DISCORD_SOCIAL_BETA: '1',
    UNRELATED: 'preserved',
  };
  assert.deepEqual(studioDiscordBuildEnvironment(env), { UNRELATED: 'preserved' });
  assert.throws(() => studioDiscordBuildEnvironment(env, { bridgeHash: 'no' }), /fingerprint/);
  assert.deepEqual(studioDiscordBuildEnvironment(env, {
    bridgeHash: '0'.repeat(64), runtimeHash: '1'.repeat(64),
  }), {
    UNRELATED: 'preserved',
    MONOLITH_BUILD_DISCORD_SOCIAL: '1',
    MONOLITH_DISCORD_BRIDGE_SHA256: '0'.repeat(64),
    MONOLITH_DISCORD_RUNTIME_SHA256: '1'.repeat(64),
  });
});
