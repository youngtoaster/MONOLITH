// Borrow only the production component and UI dependencies. No network/room service is contacted.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { transform } from 'esbuild';

const require = createRequire(import.meta.url);
const source = await fs.readFile(path.resolve('src/components/StudioSessionPanel.tsx'), 'utf8');
const transformed = await transform(source, { loader: 'tsx', format: 'cjs', jsx: 'automatic' });
const fixture = {
  collabStatus: 'disconnected',
  collabPeers: [],
  collabDisplayName: 'Producer',
  collabRoomCode: null,
  collabInviteUrl: null,
  collabMultiplayerView: true,
  collabError: null,
};
const social = { supported: false, status: 'off', sharing: false, busy: false };
const module = { exports: {} };
const resolve = (name) => {
  if (name === '../engine/discordStudioPresence') return { useDiscordStudioPreference: select => select({supported:false}) };
  if (name === '../engine/discordSocialStudio') return { useDiscordSocialStudio: () => social };
  if (name === '../store/useDawStore') return { useDawStore: selector => selector(fixture) };
  if (name === './studio-session-panel.css') return {};
  if (name === './StudioWavShare') return { StudioWavShare: () => null };
  if (name === '../utils/features') return { STUDIO_WAV_ENABLED: false };
  return require(name);
};
vm.compileFunction(transformed.code, ['require', 'module', 'exports'], {
  filename: 'src/components/StudioSessionPanel.tsx',
})(resolve, module, module.exports);
const { StudioSessionPanel, readStudioInviteFragment } = module.exports;

const render = (props) => renderToStaticMarkup(React.createElement(StudioSessionPanel, props));
assert.equal(readStudioInviteFragment('#session=MONO-123'), 'MONO-123');
assert.equal(readStudioInviteFragment('#session=one&session=two'), '');
assert.equal(readStudioInviteFragment('?session=one'), '');
assert.equal(readStudioInviteFragment('#session=' + 'x'.repeat(2049)), '');
assert.match(render({ initialInvite: 'MONO-123' }), /value="MONO-123"/);
assert.match(render(), /Create session/);
assert.match(render(), /Join session/);
for (const [message, expected] of [
  ['room is full', 'studio is full'],
  ['server returned status 410', 'invite has expired'],
  ['429', 'Too many attempts'],
  ['dirty project', 'Save your current project'],
  ['network at https://private.example/foo', 'studio service is unavailable'],
]) {
  fixture.collabError = message;
  const result = render();
  assert.match(result, /role="alert"/);
  assert.match(result, new RegExp(expected));
  assert(!result.includes('private.example'));
}

fixture.collabError = null;
fixture.collabStatus = 'connected';
fixture.collabSelfPeerId = 'a';
fixture.collabPeers = [
  { id: 'b', name: 'Guest', color: '#123', isHost: false },
  { id: 'a', name: 'Host A', color: '#182', isHost: true },
];
fixture.collabRoomCode = 'MONO-123';
fixture.collabInviteUrl = 'https://example.test/#session=MONO-123';
const live = render();
assert.match(live, /2 of 6 spots filled/);
assert.equal((live.match(/<li class="studio-session-person/g) ?? []).length, 6);
assert.equal((live.match(/Open spot/g) ?? []).length, 4);
assert(live.indexOf('Host A') < live.indexOf('Guest'));
assert.match(live, /Show collaborator cursors/);
assert.match(live, /Leave session/);
assert(!live.includes('Native Discord Studio'));
social.supported = true;
assert.match(render(), /Connect Discord for this app run/);
assert(!render().includes('Show Join in Discord'));
social.status = 'ready';
assert.match(render(), /Show Join in Discord/);
fixture.collabSelfPeerId = 'b';
assert(!render().includes('Show Join in Discord'));
fixture.collabSelfPeerId = 'a';
social.sharing = true;
assert.match(render(), /Stop showing Join in Discord/);


fixture.collabPeers.push(...['C', 'D', 'E', 'F'].map(name => ({ id: name, name, color: '#555', isHost: false })));
const full = render();
assert.match(full, /6 of 6 spots filled/);
assert.match(full, /All six spots are filled/);
assert(!full.includes('Open spot'));
assert(!full.includes('Stop showing Join in Discord'));

fixture.collabStatus = 'reconnecting';
assert.match(render(), /MONOLITH is trying to reconnect/);
console.log('PASS Studio Session SSR: explicit invite, safe error states, six named slots, cursor toggle, reconnect');
