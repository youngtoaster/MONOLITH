import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveStudioSessionOrigin, studioInvitationUrl, studioSocketUrl } from './studioSessionOrigin';
import { extractRoomCode } from './collabProtocol';

test('Studio Sessions use only the configured HTTPS origin in a production install', () => {
  assert.equal(resolveStudioSessionOrigin('https://studio.example.com')?.href, 'https://studio.example.com/');
  for (const candidate of ['', null, 'file:///tmp/a', 'http://studio.example.com',
    'http://localhost:3000', 'https://127.0.0.1', 'https://studio.example.com/a',
    'https://user:password@studio.example.com', 'https://studio.example.com/?a=1',
    'https://studio.example.com/#token', 'https://tauri.localhost']) {
    assert.equal(resolveStudioSessionOrigin(candidate), null, String(candidate));
  }
  assert.equal(resolveStudioSessionOrigin('http://localhost:3000', true)?.origin, 'http://localhost:3000');
  assert.equal(resolveStudioSessionOrigin('http://studio.example.com', true), null);
});

test('Studio invite bearer stays in the fragment, not in the HTTP request or websocket address', () => {
  const origin = resolveStudioSessionOrigin('https://studio.example.com')!;
  const key = 'MONO-00112233445566778899AABB';
  const invite = new URL(studioInvitationUrl(origin, key));
  assert.equal(invite.origin, origin.origin);
  assert.equal(invite.search, '');
  assert.equal(invite.pathname, '/studio-join.html');
  assert.equal(extractRoomCode(invite.href), key);
  assert.equal(studioSocketUrl(origin).href, 'wss://studio.example.com/ws/collab');
});
