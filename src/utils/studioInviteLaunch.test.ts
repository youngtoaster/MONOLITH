import test from 'node:test';
import assert from 'node:assert/strict';
import { matchesStudioShareOrigin, readStudioDesktopInvitation } from './studioInviteLaunch';

const code = 'MONO-00112233445566778899AABB';
const configured = new URL('https://studio.example.invalid/');
const toNative = (origin: string, key = code) =>
  'monolith-studio://join#' + new URLSearchParams({origin, session: key});

test('desktop invite prefills a validated invite on only the configured HTTPS server', () => {
  assert.equal(readStudioDesktopInvitation(toNative(configured.origin), configured),
    `https://studio.example.invalid/studio-join.html#session=${code}`);
  assert.equal(readStudioDesktopInvitation(toNative(configured.origin).replace('join#', 'join/#'), configured),
    `https://studio.example.invalid/studio-join.html#session=${code}`);
  assert.equal(readStudioDesktopInvitation(toNative(configured.origin), null), null);
  assert.equal(readStudioDesktopInvitation(toNative('http://localhost:3000'), new URL('http://localhost:3000')), null);
  for (const received of [
    toNative('https://other.example.invalid'),
    toNative('https://studio.example.invalid:8443'),
    toNative('https://studio.example.invalid/'),
    toNative('https://u@studio.example.invalid'),
    toNative('http://studio.example.invalid'),
    toNative(configured.origin, code + '\n'),
    toNative(configured.origin, './test'),
    toNative(configured.origin) + '&session=abcdef',
    toNative(configured.origin) + '&origin=https://other.example.invalid',
    toNative(configured.origin) + '&extra=a',
    toNative(configured.origin).replace('join#', 'join#' + 'x'.repeat(2048)),
    toNative(configured.origin).replace('join#', 'join?#'),
    toNative(configured.origin).replace('join#', 'join//#'),
    toNative(configured.origin).replace('join#', 'join/extra#'),
    toNative(configured.origin).replace('join#', 'join/?#'),
    toNative('https://other.example.invalid').replace('join#', 'join/#'),
    toNative(configured.origin).replace('join#', 'elsewhere#'),
    '/tmp/project.monolith',
  ]) assert.equal(readStudioDesktopInvitation(received, configured), null, received);
});

test('pasted share links match their server without changing support for bare and legacy invites', () => {
  const pasted = (origin: string, suffix = '') => `${origin}/studio-join.html#session=${code}${suffix}`;
  assert.equal(matchesStudioShareOrigin(pasted(configured.origin), configured), true);
  assert.equal(matchesStudioShareOrigin(code, configured), true);
  assert.equal(matchesStudioShareOrigin(`${configured.origin}/#session=${code}`, configured), true);
  assert.equal(matchesStudioShareOrigin(pasted('https://other.example.invalid'), configured), false);
  assert.equal(matchesStudioShareOrigin(pasted('https://user@studio.example.invalid'), configured), false);
  assert.equal(matchesStudioShareOrigin(pasted('http://studio.example.invalid'), configured), false);
  assert.equal(matchesStudioShareOrigin(pasted(configured.origin, '&session=abcdef'), configured), false);
  assert.equal(matchesStudioShareOrigin(pasted(configured.origin).replace('#','?session=abcdef#'), configured), false);
});
