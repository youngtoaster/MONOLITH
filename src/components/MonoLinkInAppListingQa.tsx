import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { isTauriRuntime } from '../engine/tauriBridge';

const phases = new Set(['starting','confirmed-by-windows','stopping','stopped','unavailable']);
type ListingStatus = { phase: string; message: string };
const stop = () => { void invoke('monolink_listing_stop').catch(() => {}); };

export function MonoLinkInAppListingQa() {
  const [available,setAvailable]=useState(false);
  const [pending,setPending]=useState(false);
  const [status,setStatus]=useState<ListingStatus | undefined>();
  useEffect(()=>{
    if (!isTauriRuntime()) return;
    let alive=true;
    let supported=false;
    let busy=false;
    let timer: ReturnType<typeof setInterval> | undefined;
    const check=async()=>{
      if (!alive || busy) return;
      busy=true;
      try {
        const item=await invoke<ListingStatus | null>('monolink_listing_status');
        if (alive && item && phases.has(item.phase) && typeof item.message==='string' && item.message.length<=160) {
          setStatus(item);
        }
      } catch { /* The native foreground gate independently stops listing. */ }
      finally { busy=false; }
    };
    void invoke('monolink_listing_capability').then(result=>{
      if (!alive || result!==true) return;
      supported=true;
      setAvailable(true);
      timer=setInterval(()=>void check(),250);
    }).catch(()=>{});
    return ()=>{alive=false; if(timer) clearInterval(timer); if(supported) stop();};
  },[]);
  if (!available) return null;
  const active=status?.phase==='starting'||status?.phase==='confirmed-by-windows'||status?.phase==='stopping';
  return <section className="studio-preferences-card" aria-label="MONOLINK discovery test">
    <h3>MONOLINK Nearby test</h3>
    <p>Lists a test studio on this Wi-Fi only. No pairing or project data. Closing this panel or switching apps stops discovery.</p>
    <p role="status">{status?.message ?? 'Discovery is off.'}</p>
    <button type="button" disabled={pending||active} onClick={async()=>{
      setPending(true);
      setStatus({phase:'starting',message:'Checking Wi-Fi…'});
      try { await invoke('monolink_listing_start'); }
      catch { setStatus({phase:'unavailable',message:'Couldn’t start discovery. Check that MONOLITH is in the foreground.'}); }
      finally { setPending(false); }
    }}>Start discovery test</button>
    <button type="button" disabled={!active||status?.phase==='stopping'} onClick={stop}>Stop discovery</button>
  </section>;
}
