import { createRoot } from 'react-dom/client';
import { App } from '../../src/App';
import type { LanHostAdapter, LanHostPairingAction, LanHostPairingState } from '../../src/components/useLanHostEntry';
import '../../src/index.css';
import '../../src/studio-black.css';
import '../../src/vector.css';

const code = `ML1|192.168.1.20:49100|${'A'.repeat(43)}|${'B'.repeat(42)}A`;
const interfaces = [{ id: 'fixture-lan', label: 'Studio Ethernet', address: '192.168.1.20' }];
const actions: Array<LanHostPairingAction | {kind: 'open'}> = [];
let state: LanHostPairingState = { role: 'host', phase: 'setup', interfaces };
const listeners = new Set<() => void>();
function setState(next: LanHostPairingState) {
  state = next;
  listeners.forEach(listener => listener());
}
const adapter: LanHostAdapter = {
  getState: () => state,
  subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  open: () => { actions.push({kind:'open'}); },
  pairingAction: async (action) => {
    actions.push(action);
    if (action.kind === 'start') {
      setState({ role: 'host', phase: 'offering', code, expiresAt: Date.now() + 30_000 });
    } else if (action.kind === 'stop' || action.kind === 'reset') {
      setState({ role: 'host', phase: 'setup', interfaces });
    } else if (action.kind === 'decide') {
      setState(action.approved ? { role: 'host', phase: 'connected' } :
        { role: 'host', phase: 'error', issue: 'declined' });
    }
    return 'ok';
  },
};
Object.assign(window, { lanHostFixture: { actions, code, request: (str: string) =>
  setState({ role: 'host', phase: 'approval', requestId: str, deviceName: 'Galaxy Fold' }) } });
createRoot(document.getElementById('root')!).render(<App lanHostAdapter={adapter} />);
