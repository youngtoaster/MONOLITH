import { createRoot } from 'react-dom/client';
import { App } from '../../src/App';
import type { LanHostAdapter, LanHostPairingAction, LanHostPairingState } from '../../src/components/useLanHostEntry';
import type { LanHostDiscoveryAction, LanHostDiscoveryAdapter, LanHostDiscoveryState } from '../../src/engine/lanHostDiscovery';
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
const discoveryActions: Array<LanHostDiscoveryAction | {kind:'open'}> = [];
let discovery: LanHostDiscoveryState = {
  supported: true, enabled: false, status: 'off', interfaces: interfaces.map(option => ({...option, label: 'Studio Wi-Fi'})), interfaceId: null, trustedDevices: [],
};
const discoveryListeners = new Set<() => void>();
function setDiscovery(next: Partial<LanHostDiscoveryState>) {
  discovery = { ...discovery, ...next };
  discoveryListeners.forEach(listener => listener());
}
const discoveryAdapter: LanHostDiscoveryAdapter = {
  getState: () => discovery,
  subscribe: (listener) => { discoveryListeners.add(listener); return () => { discoveryListeners.delete(listener); }; },
  open: () => { discoveryActions.push({kind:'open'}); },
  act: async (action) => {
    discoveryActions.push(action);
    if (action.kind === 'enable') setDiscovery({ enabled:true, interfaceId:action.interfaceId, status:'waiting-project' });
    if (action.kind === 'disable') setDiscovery({ enabled:false, status:'off', studioSuffix:undefined, pending:undefined });
    if (action.kind === 'decide') setDiscovery({
      pending: undefined,
      trustedDevices: action.approved ? [{id:'phone-1',displayName:'Galaxy Fold'}] : discovery.trustedDevices,
    });
    if (action.kind === 'forget') setDiscovery({
      trustedDevices: discovery.trustedDevices.filter(phone => phone.id !== action.deviceId),
    });
    return 'ok';
  },
};
const discoveryTest = new URL(location.href).searchParams.get('discovery') === '1';
if (discoveryTest) Object.assign(window, { lanDiscoveryFixture: {
  actions: discoveryActions, setDiscovery,
  request: (id: string, remainingMs: number) => setDiscovery({
    pending:{id, displayName:'Galaxy Fold', comparisonCode:'080125', expiresAt:Date.now()+remainingMs},
  }),
} });
createRoot(document.getElementById('root')!).render(
  <App lanHostAdapter={adapter} lanHostDiscoveryAdapter={discoveryTest ? discoveryAdapter : undefined} />
);
