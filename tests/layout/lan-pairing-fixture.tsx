import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LanPairingDialog, type LanPairingAction, type LanPairingResult, type LanPairingState } from '../../src/components/LanPairingDialog';

const code = `ML1|192.168.1.14:4021|${'A'.repeat(43)}|${'B'.repeat(42)}A`;
const requests: Array<LanPairingAction | {kind: 'clipboard'; text: string}> = [];
Object.defineProperty(navigator, 'clipboard', {
  value: { writeText: async (text: string) => { requests.push({ kind: 'clipboard', text }); } },
});
const host: LanPairingState = {
  role: 'host', phase: 'setup', interfaces: [{ id: 'wlan-7', label: 'Studio Wi-Fi', address: '192.168.1.14' }],
};

function App() {
  const [open, setOpen] = useState(false);
  const [capable, setCapable] = useState(false);
  const [state, setState] = useState<LanPairingState>(host);
  Object.assign(window, { pairingFixture: {
    code, requests, setCapable, setState, host,
    offer: (expiresIn: number) => setState({ role: 'host', phase: 'offering', code, expiresAt: Date.now() + expiresIn }),
  } });
  async function act(action: LanPairingAction): Promise<LanPairingResult> {
    requests.push(action);
    if (action.kind === 'start') {
      setState({ role: 'host', phase: 'offering', code, expiresAt: Date.now() + 30_000 });
    } else if (action.kind === 'stop') {
      setState(host);
    } else if (action.kind === 'decide') {
      setState(action.approved ? { role: 'host', phase: 'connected' } :
        { role: 'host', phase: 'error', issue: 'declined' });
    } else if (action.kind === 'join') {
      setState({ role: 'guest', phase: 'waiting-approval' });
    } else if (action.kind === 'cancel' || action.kind === 'request-permission' || action.kind === 'reset') {
      setState(state.role === 'host' ? host : { role: 'guest', phase: 'setup' });
    }
    return 'ok';
  }
  return <>
    <button onClick={() => setOpen(true)}>Open Studio Link</button>
    <LanPairingDialog open={open} capable={capable} state={state} onClose={() => setOpen(false)} onAction={act} />
  </>;
}

createRoot(document.getElementById('root')!).render(<App />);
