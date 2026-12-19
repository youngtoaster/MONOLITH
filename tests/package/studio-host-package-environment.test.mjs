import assert from 'node:assert/strict';
import test from 'node:test';
import { isolatedStudioHostBuildEnvironment } from '../../scripts/package-studio-host.mjs';

test('portable kit enables only the plain browser pilot and does not inherit endpoint or SDK build settings', () => {
  const result = isolatedStudioHostBuildEnvironment({
    Path: 'runner-path', VITE_MONOLITH_STUDIO_URL: 'https://foreign.invalid',
    vite_monolith_studio_browser_host: '0', MONOLITH_BUILD_DISCORD_SOCIAL: '1',
    MoNoLiTh_DiScOrD_Application_ID: 'test',
    VITE_MONOLITH_STUDIO_WAV: '1', MONOLITH_ENABLE_DISCORD_SOCIAL_BETA: '1',
  });
  assert.deepEqual(result, {
    Path: 'runner-path', VITE_MONOLITH_STUDIO_BROWSER_HOST: '1', VITE_MONOLITH_STUDIO_WAV: '0',
  });
});
