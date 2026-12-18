import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CollabPeer } from './collabProtocol';
import {
  REMOTE_CURSOR_TTL_MS, cursorIsFresh, cursorPixelPosition, cursorSafeColor,
  cursorSafeName, semanticTimelinePointer, isSemanticTimelineCursor,
  markSemanticTimelinePointer, normalizedCursorPosition,
} from './peerCursorPresence';

const timestamp = 123456;
const peer: CollabPeer = {
  id: 'partner', name: 'Producer', color: '#69CDDC', isHost: false,
  lastActiveAt: timestamp, joinedAt: timestamp,
  cursor: { viewportX: .25, viewportY: .5, viewArea: 'timeline', timelineBeat: 4 },
};

test('cursor follows local viewport dimensions and stays in view across extreme sizes', () => {
  assert.equal(normalizedCursorPosition(160, 640), .25);
  assert.equal(cursorPixelPosition(.25, 1440), 360);
  assert.equal(cursorPixelPosition(1, 640), 637);
  assert.equal(cursorPixelPosition(1, 1), .5);
  assert.equal(normalizedCursorPosition(-20, 640), 0);
  assert.equal(normalizedCursorPosition(100, 0), 0);
});

test('peer cursor expires without packets, excludes self, and rejects malformed coordinates', () => {
  assert.equal(cursorIsFresh(peer, 'self', timestamp + REMOTE_CURSOR_TTL_MS - 1), true);
  assert.equal(cursorIsFresh(peer, 'self', timestamp + REMOTE_CURSOR_TTL_MS), false);
  assert.equal(cursorIsFresh(peer, peer.id, timestamp), false);
  assert.equal(cursorIsFresh(peer, 'self', timestamp - 999999), false);
  assert.equal(cursorIsFresh({ ...peer, cursor: null }, 'self', timestamp), false);
  assert.equal(cursorIsFresh({ ...peer, cursor: { ...peer.cursor!, viewportX: NaN } }, 'self', timestamp), false);
});

test('only a real timeline coordinate supersedes the same event viewport packet', () => {
  const lane = new Event('pointermove');
  const header = new Event('pointermove');
  assert.equal(semanticTimelinePointer(lane), undefined);
  markSemanticTimelinePointer(lane, peer.cursor!);
  assert.equal(semanticTimelinePointer(lane), peer.cursor);
  assert.equal(semanticTimelinePointer(header), undefined);
  assert.equal(isSemanticTimelineCursor(peer.cursor!), true);
  assert.equal(isSemanticTimelineCursor({ ...peer.cursor!, timelineBeat: null }), false);
  assert.equal(isSemanticTimelineCursor({ ...peer.cursor!, viewArea: 'inspector' }), false);
});

test('peer labels strip direction overrides and clamp style inputs', () => {
  assert.equal(cursorSafeName('  Alice\u202E\u0000 '), 'Alice');
  assert.equal(cursorSafeName('  '), 'Collaborator');
  assert.equal(cursorSafeName('x'.repeat(40)).length, 28);
  assert.equal(cursorSafeColor('#123ABC'), '#123ABC');
  assert.equal(cursorSafeColor('url(remote)'), '#69CDDC');
});
