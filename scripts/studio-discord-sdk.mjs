import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

export const STUDIO_DISCORD_APP_ID = '1583610062252015788';
const SDK_ENV_KEYS = [
  'MONOLITH_BUILD_DISCORD_SOCIAL',
  'MONOLITH_DISCORD_BRIDGE_SHA256',
  'MONOLITH_DISCORD_RUNTIME_SHA256',
  'MONOLITH_STUDIO_DISCORD_SDK_ROOT',
  'MONOLITH_ENABLE_DISCORD_SOCIAL_BETA',
];

export function studioDiscordBuildEnvironment(base, native) {
  const compiled = { ...base };
  const blocked = new Set(SDK_ENV_KEYS);
  // Windows treats env keys case-insensitively, while JS does not.
  for (const key of Object.keys(compiled)) {
    if (blocked.has(key.toUpperCase())) delete compiled[key];
  }
  if (!native) return compiled;
  const { bridgeHash, runtimeHash } = native;
  if (![bridgeHash, runtimeHash].every(hash => typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash))) {
    throw new Error('Unexpected native Discord resource fingerprint.');
  }
  return {
    ...compiled,
    MONOLITH_BUILD_DISCORD_SOCIAL: '1',
    MONOLITH_DISCORD_BRIDGE_SHA256: bridgeHash,
    MONOLITH_DISCORD_RUNTIME_SHA256: runtimeHash,
  };
}

// Owner-supplied Windows x64 release SDK 1.11.25943. Review and repin on SDK updates.
const PINNED = Object.freeze({
  'include/cdiscord.h': '70b26b89ce0d7708e63ed05f9900de0f1e419fcae940884c1e01c34d0ac076a2',
  'include/discordpp.h': '0596baf101d724ac370f4a0725007eb43d93a010e8070ea98d6cd8f5c3f11947',
  'lib/release/discord_partner_sdk.lib': '6c0c2e2f1fc568a39378b5c7e4f43dfb512c286644f794686a8c8a3e38bd5cc2',
  'bin/release/discord_partner_sdk.dll': '96844824070e933c4c5da5a61eda2c9e647877a2ef6eea95f2acac06236730f2',
  'License-Notices.txt': 'e8afa66340c225431e69768543cc34a7240f3494a9d759189fe118620ea8eebf',
});

export function verifyStudioDiscordSdk(input) {
  if (typeof input !== 'string' || !isAbsolute(input)) {
    throw new Error('Set MONOLITH_STUDIO_DISCORD_SDK_ROOT to the absolute path of the private discord_social_sdk directory.');
  }
  for (const [name, digest] of Object.entries(PINNED)) {
    const path = resolve(input, name);
    try {
      const st = lstatSync(path);
      if (!st.isFile() || st.size > 48 * 1024 * 1024 ||
          createHash('sha256').update(readFileSync(path)).digest('hex') !== digest) throw new Error();
    } catch {
      throw new Error(`Discord SDK 1.11.25943 x64 release file is missing or does not match the verified package: ${name}`);
    }
  }
  return {
    directory: resolve(input),
    vendorDll: resolve(input, 'bin/release/discord_partner_sdk.dll'),
    notices: resolve(input, 'License-Notices.txt'),
  };
}

export function withStudioDiscordResources(overlay, resources) {
  if (!resources) return overlay;
  const { bridge, vendorDll, notices } = resources;
  if (![bridge, vendorDll, notices].every(path => typeof path === 'string' && isAbsolute(path)) ||
      new Set([bridge, vendorDll, notices]).size !== 3 || overlay.bundle.resources !== undefined) {
    throw new Error('Unexpected native Discord resource configuration.');
  }
  return {
    ...overlay,
    bundle: {
      ...overlay.bundle,
      resources: {
        [bridge]: 'discord-social/monolith_discord_social.dll',
        [vendorDll]: 'discord-social/discord_partner_sdk.dll',
        [notices]: 'discord-social/Discord-SDK-License-Notices.txt',
      },
    },
  };
}
