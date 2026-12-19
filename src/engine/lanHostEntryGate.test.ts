import assert from 'node:assert/strict';
import test from 'node:test';
import { isWindowsLanHostRuntime, type LanHostRuntime } from './lanHostEntryGate';

const main: LanHostRuntime = {
  native: true, label: 'main', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
  protocol: 'https:', host: 'tauri.localhost', username: '', password: '',
};

test('only the packaged Windows main webview can ask about the host capability', () => {
  for (const accepted of [main, { ...main, protocol: 'http:' }, { ...main, protocol: 'tauri:', host: 'localhost' }]) {
    assert.equal(isWindowsLanHostRuntime(accepted), true);
  }
  for (const denied of [
    { native: false }, { label: 'detached-workspace' }, { userAgent: 'Android 16' }, { userAgent: 'macOS' },
    { userAgent: 'Android Windows NT' }, { host: 'localhost:3000' }, { host: 'tauri.localhost:8080' },
    { host: 'tauri.localhost.example.invalid' }, { username: 'x' }, { password: 'y' }, { protocol: 'file:' },
  ] satisfies Array<Partial<LanHostRuntime>>) {
    assert.equal(isWindowsLanHostRuntime({ ...main, ...denied }), false);
  }
});
