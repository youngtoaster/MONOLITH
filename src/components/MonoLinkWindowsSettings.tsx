import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Radio, RefreshCw } from 'lucide-react';
import { readMonoLinkWindowsStatus, type MonoLinkHostStatus, type MonoLinkWifiStatus } from '../engine/monolinkWindowsStatus';

const wifiMessage: Record<MonoLinkWifiStatus, string> = {
  ready: 'Windows found an eligible Wi-Fi adapter.',
  noEligibleLink: 'No eligible Wi-Fi adapter found. Connect this PC to the same trusted Wi-Fi as your phone.',
  ambiguous: 'Windows found more than one eligible Wi-Fi address. MONOLITH did not choose an adapter.',
  unavailable: 'MONOLITH couldn’t check Wi-Fi in this build.',
};

export function MonoLinkWindowsSettings() {
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<MonoLinkHostStatus>();
  useEffect(() => {
    let active = true;
    setResult(undefined);
    void readMonoLinkWindowsStatus(invoke).then((response) => {
      if (active) setResult(response);
    });
    return () => { active = false; };
  }, [retry]);
  return (
    <section className="studio-preferences-card" aria-labelledby="monolink-wifi-heading">
      <div className="studio-preferences-card-heading">
        <Radio size={16} aria-hidden="true" />
        <h3 id="monolink-wifi-heading">Local Wi-Fi</h3>
      </div>
      <p className="studio-preferences-help" role="status">
        {result ? wifiMessage[result.wifi] : 'Checking your Wi-Fi adapter…'}
      </p>
      <p className="studio-preferences-help">
        Discovery and pairing aren’t enabled in this build. This check doesn’t make this PC visible to other devices or change any settings.
      </p>
      <button type="button" className="studio-preferences-action" disabled={!result}
        onClick={() => setRetry((value) => value + 1)}>
        <RefreshCw size={14} aria-hidden="true" />
        <span>Check again</span>
      </button>
    </section>
  );
}
