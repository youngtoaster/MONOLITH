import { useMemo, useRef, useState } from 'react';
import { Map as MapIcon, Search, X } from 'lucide-react';
import { useDawStore } from '../store/useDawStore';

export function SessionNavigator() {
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const tracks = useDawStore(s => s.tracks);
  const regions = useDawStore(s => s.regions);
  const sections = useDawStore(s => s.notebook.sections);
  const title = useDawStore(s => s.projectTitle);
  const beats = useDawStore(s => s.timeSigNum);
  const end = regions.reduce((max, r) => Math.max(max, r.startBeat + r.durationBeats), beats);
  const match = (text: string) => text.toLowerCase().includes(query.trim().toLowerCase());
  function jump(trackId?: string, clipId?: string, beat?: number) {
    dialog.current?.close();
    const s = useDawStore.getState();
    s.focusWorkspace('arrange');
    if (trackId) s.selectTrack(trackId);
    if (clipId) s.selectRegion(clipId);
    if (beat !== undefined) s.seekToBeat(beat);
    requestAnimationFrame(() => {
      const el = clipId ? document.querySelector('[data-region-id="' + CSS.escape(clipId) + '"]')
        : trackId ? document.querySelector('[data-testid="track-header-' + CSS.escape(trackId) + '"]') : null;
      el?.scrollIntoView({block:'nearest',inline:'center'});
      document.querySelector<HTMLElement>('.studio-arrange')?.focus({preventScroll:true});
    });
  }
  const lanes = useMemo(() => {
    const byTrack = new Map<string, typeof regions>();
    if (open) for (const clip of regions) {
      const lane = byTrack.get(clip.trackId);
      if (lane) lane.push(clip);
      else byTrack.set(clip.trackId, [clip]);
    }
    return byTrack;
  }, [open, regions]);
  const visible = open ? tracks.map(track => ({track, clips:lanes.get(track.id) ?? []}))
    .filter(({track,clips}) => match(track.name) || clips.some(r => match(r.name))) : [];
  const markers = sections.filter(s => match(s.name));
  return <>
    <button type="button" aria-label="Session map" title="Find tracks, clips and sections" onClick={() => {
      setQuery(''); setOpen(true); dialog.current?.showModal();
    }}><MapIcon size={18}/><span>Session map</span></button>
    <dialog ref={dialog} className="session-map" aria-label="Session map" onClose={() => setOpen(false)}>
      <header><div><small>Session map</small><h2>{title}</h2></div>
        <button aria-label="Close session map" onClick={() => dialog.current?.close()}><X size={18}/></button></header>
      <label><Search size={16}/><input autoFocus type="search" placeholder="Find a track, clip or section" aria-label="Search session map" value={query} onChange={e=>setQuery(e.target.value)}/></label>
      <div className="map-content">
        {markers.length > 0 && <div className="map-sections">{markers.map(s=><button key={s.id} onClick={()=>jump(undefined,undefined,s.start)}>{s.name} · Bar {1+Math.floor(s.start/beats)}</button>)}</div>}
        {visible.map(({track,clips})=><div className="map-row" key={track.id}>
          <button className="map-track" onClick={()=>jump(track.id)}><i style={{background:track.color}}/>{track.name}</button>
          <div className="map-lane">{clips.filter(r=>match(track.name)||match(r.name)).map(r=>
            <button key={r.id} title={r.name} aria-label={'Jump to '+r.name} style={{left:100*r.startBeat/end+'%',width:100*r.durationBeats/end+'%',background:track.color}}
              onClick={()=>jump(track.id,r.id,r.startBeat)}>{r.name}</button>)}</div>
        </div>)}
        {!visible.length && !markers.length && <p>No matching tracks, clips or sections.</p>}
      </div>
    </dialog>
  </>;
}
