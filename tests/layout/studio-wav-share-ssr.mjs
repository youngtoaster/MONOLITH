// Session WAV consent/presentation assertions. No audio, network or disk writes.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { transform } from 'esbuild';

const require = createRequire(import.meta.url);
const file = 'src/components/StudioWavShare.tsx';
const source = await fs.readFile(path.resolve(file), 'utf8');
const { code } = await transform(source, { loader: 'tsx', format: 'cjs', jsx: 'automatic' });
const load = (jsxOverride) => {
  const module = { exports: {} };
  const resolve = name => name.endsWith('.css') ? {} :
    name === 'react/jsx-runtime' && jsxOverride ? jsxOverride : require(name);
  vm.compileFunction(code, ['require', 'module', 'exports'], { filename: file })(resolve, module, module.exports);
  return module.exports.StudioWavShare;
};
const StudioWavShare = load();
const render = props => renderToStaticMarkup(React.createElement(StudioWavShare, props));

const calls = [];
const selected = { label: 'Percussion', byteLength: 2048, recipientName: 'Alex', offer: () => calls.push('offer') };
const incoming = {
  senderName: 'Morgan', clipName: 'Percussion', byteLength: 2048,
  accept: () => calls.push('accept'),
  decline: () => calls.push('decline'),
};
const sender = { enabled: true, role: 'host', selected };
const guest = { enabled: true, role: 'guest', incoming };
assert.equal(render({ enabled: false, selected, incoming }), '');
assert.equal(render({ enabled: true, role: 'host' }), '');
assert.equal(render({ ...sender, selected: undefined, incoming }), '');
assert.equal(render({ ...guest, incoming: undefined, selected }), '');
const sendUI = render(sender);
assert.match(sendUI, /Percussion/);
assert.match(sendUI, /Alex/);
assert.match(sendUI, /Offer WAV copy/);
assert(!sendUI.includes('Accept WAV'));
const guestUI = render(guest);
assert.match(guestUI, /Morgan/);
assert.match(guestUI, /Accept WAV/);
assert.match(guestUI, /Decline/);
assert.match(guestUI, /2 KiB/);
assert(!guestUI.includes('Offer WAV copy'));
assert.deepEqual(calls, []);
const badLabels = render({
  ...guest, incoming: { ...incoming, clipName: 'C:\\Project\\Song.wav', senderName: 'MONO-secretinvitation' },
});
assert(!badLabels.includes('Project'));
assert(!badLabels.includes('secretinvitation'));
assert.match(badLabels, /The studio host/);
assert.match(badLabels, /an audio clip/);

const transfer = {
  phase: 'transferring', direction: 'receive', bytes: 1024, byteLength: 2048,
  cancel: () => calls.push('cancel'),
};
const working = render({ ...guest, transfer });
assert.match(working, /Receiving the WAV/);
assert.match(working, /aria-valuetext="1 KiB of 2 KiB"/);
assert.match(working, /value="1024"/);
assert.match(working, /Cancel WAV share/);
assert(!working.includes('Accept WAV'));
assert.match(render({
  ...guest, transfer: { ...transfer, phase: 'failed', reason: 'integrity' },
}), /role="alert">The WAV did not pass verification/);
assert.match(render({
  ...guest, transfer: { ...transfer, phase: 'ready', dismiss: () => calls.push('dismiss') },
}), /WAV copy ready in this studio/);
assert.deepEqual(calls, []);

// Render the exact component to an inspectable element tree and simulate
// explicit button activation without invoking any transport callbacks on mount.
const jsx = (type, props) => ({ type, props });
const view = load({ jsx, jsxs: jsx, Fragment: 'fragment' });
function activations(tree, label) {
  if (Array.isArray(tree)) return tree.flatMap(node => activations(node, label));
  if (!tree || typeof tree !== 'object') return [];
  if (tree.type === 'button' && tree.props.children === label) return [tree.props.onClick];
  return activations(tree.props.children, label);
}
const actions = [
  [sender, 'Offer WAV copy'], [guest, 'Accept WAV'], [guest, 'Decline'],
  [{ ...guest, transfer }, 'Cancel WAV share'],
];
for (const [props, label] of actions) {
  const triggers = activations(view(props), label);
  assert.equal(triggers.length, 1);
  triggers[0]();
}
assert.deepEqual(calls, ['offer', 'accept', 'decline', 'cancel']);
console.log('PASS WAV sharing UI: session gating, explicit host offer/guest consent, private labels, progress and cancel');
