import { readProjectManifest } from './manifestImport';
import { importedAudioWindow } from './importedAudioWindow';
import { logicProgress } from '../components/logicProgress';
import { autoLogicTarget, mapLogicInsert } from './logicMapping';
import { reviewLogicInserts } from '../components/LogicInsertReview';
import { dbToFaderNorm } from '../utils/dawMath';
import { chooseLogicProject } from './chooseLogicProject';
import { invoke } from '@tauri-apps/api/core';
import { createInitialTracks, TRACK_COLOR_PALETTE } from '../data/defaultSession';
import type { DiscoveredExternalPlugin, ImportedAudioAsset, MonoProjectBundle, LogicInsertSource, Track } from '../types/daw';
import { engineBridge } from './tauriBridge';

interface Strip {
  Name: string; PlacementKey?: string; Kind: string; Input: number; Output: number; Pan: number; Mute: boolean; Solo: boolean; Volume: number;
  FX: LogicInsertSource[] | null;
  Sends: { Bus: number; Level: number; PreFader: boolean }[] | null;
  Automation: { Slot: number; Parameter: number; Position: number; Fraction: number; Value: number }[] | null;
}
interface LogicProject {
  Original: string; Name: string; BPM: number; Meter: [number, number]; Warnings: string[];
  Tracks: Strip[];
  Clips: { Name: string; Track: string; Path: string; Beat: number; OffsetSeconds: number;
    Seconds: number; Gain: number; FadeIn: number; FadeOut: number; Mute: boolean }[];
}

export function buildLogicMixer(logic: LogicProject, plugins: DiscoveredExternalPlugin[]) {
  const warnings = [...logic.Warnings];
  const template = createInitialTracks();
  const base = template.find(t => t.kind === 'audio')!;
  const db = (fixed: number) => fixed > 0 ? Math.max(-72, 40 * Math.log10(fixed / (90 * 2 ** 24))) : -72;
  const toTrack = (strip: Strip): Track => {
    const vol = (strip.Automation ?? []).filter(p => p.Slot === 0 && p.Parameter === 7);
    const kind = strip.Kind === 'audio' ? 'audio' : 'aux';
    return { ...base, kind, id: crypto.randomUUID(), name: strip.Name, inputSource: '',
      inserts: (strip.FX ?? []).slice().sort((a,b) => a.Slot - b.Slot)
        .map(fx => mapLogicInsert(fx, autoLogicTarget(fx, plugins), plugins)),
      sends: [], automationMode: vol.length ? 'Read' : 'Off',
      automationLanes: vol.length ? [{ param: 'volume', visible: true, points: vol.map(p => ({
        id: crypto.randomUUID(), beat: Math.max(0, (p.Position - 38400 + p.Fraction / 65536) / 960), value: dbToFaderNorm(db(p.Value)),
      })) }] : [],
      groupId: null, soloSafe: kind === 'aux', recordArm: false, inputMonitor: false, pan: strip.Pan,
      faderDb: strip.Volume, mute: strip.Mute, solo: strip.Solo, outputBusId: 'master' };
  };
  const masterStrip = logic.Tracks.find(t => t.Kind === 'master');
  const master = masterStrip ? toTrack(masterStrip) : {...template.find(t=>t.kind==='master')!, inserts: []};
  Object.assign(master, {kind:'master', id:'master', outputBusId:'hw_out', logicProjectData:logic.Original});
  const strips = logic.Tracks.filter(t => t !== masterStrip);
  const channels = strips.map(toTrack);
  const bus = new Map<number,Track>();
  const stereo = channels[strips.findIndex(s => s.Kind === 'output' && s.Name === 'Output 1-2')];
  strips.forEach((s,i) => {
    if (s.Kind === 'aux' && s.Input > 0 && !bus.has(s.Input)) bus.set(s.Input, channels[i]);
  });
  const needed = new Set(strips.flatMap(s => [s.Output, ...(s.Sends ?? []).map(send => send.Bus)]));
  for (const number of needed) {
    if (number <= 0 || bus.has(number)) continue;
    const track: Track = {...base, id:crypto.randomUUID(), name:'Bus '+number, kind:'aux', inserts:[], sends:[],
      automationLanes:[], faderDb:0, trimDb:0, pan:0, mute:false, solo:false, soloSafe:true, recordArm:false,
      inputMonitor:false, groupId:null, outputBusId:stereo?.id ?? 'master'};
    channels.push(track); bus.set(number,track);
    warnings.push('Bus '+number+' has no decoded return strip. A unity-gain return was created.');
  }
  strips.forEach((s,i) => {
    const t = channels[i];
    t.outputBusId = s.Output > 0 ? bus.get(s.Output)!.id : (t !== stereo && s.Kind !== 'output' ? stereo?.id : undefined) ?? 'master';
    // A physical output terminates the route. Its -1 means it has no downstream
    // strip, not that the hardware output (and everything feeding it) is muted.
    if (s.Output === -1 && s.Kind !== 'output') t.mute = true;
    t.sends = (s.Sends ?? []).flatMap(send => {
      const dest = bus.get(send.Bus);
      return dest ? [{id:crypto.randomUUID(), targetBusId:dest.id, levelDb:db(send.Level), preFader:send.PreFader, enabled:send.Level>0}] : [];
    });
  });
  // The Go reader decorates some strip names for display (for example
  // returns). Placements retain the original strip key, not that label.
  const keys = new Map<string, Track | null>();
  const bind = (strip: Strip, track: Track) => {
    const key = strip.PlacementKey ?? strip.Name;
    if (!key) return;
    keys.set(key, keys.has(key) ? null : track);
  };
  strips.forEach((strip, index) => bind(strip, channels[index]));
  if (masterStrip) bind(masterStrip, master);
  const placementTracks = new Map<string, string>();
  const legacyLabels = !logic.Tracks.some(strip => strip.PlacementKey);
  let routed = 0;
  for (const { Track: key } of logic.Clips) {
    if (placementTracks.has(key)) continue;
    // An older helper has labels only. Keep its existing audio-first
    // behavior where there is exactly one audio row, never two audio rows.
    const legacyAudio = legacyLabels ? channels.filter(t => t.kind === 'audio' && t.name === key) : [];
    const target = keys.get(key) ?? (legacyAudio.length === 1 ? legacyAudio[0] : null);
    if (!target) throw new Error('A Logic audio placement has no unique mixer strip. Render the affected track as a stem in Logic, then try again.');
    if (target.kind === 'audio') {
      placementTracks.set(key, target.id);
      continue;
    }
    // An audio feeder can host timeline regions; retain any decoded strip
    // and its effects/output rather than converting a shared return strip.
    if (routed >= 128) throw new Error('Too many Logic audio tracks lack a direct mixer lane. Export stems and try again.');
    const name = target.name + ' (audio)';
    const track: Track = {...base, id: crypto.randomUUID(), name, kind:'audio', inputSource:'',
      inserts:[], sends:[], automationLanes:[], automationMode:'Off', faderDb:0,
      // The engine's equal-power center pan applies 1/sqrt(2) per
      // channel. Match a unity wire into the existing strip.
      trimDb:10 * Math.log10(2), pan:0, mute:false,
      solo:false, soloSafe:false, recordArm:false, inputMonitor:false, groupId:null,
      outputBusId:target.id};
    channels.push(track);
    placementTracks.set(key, track.id);
    routed++;
  }
  if (routed) warnings.push(`${routed} Logic audio track(s) use a separate audio lane routed to the original mixer strip.`);

  // Keep imported strips in signal-flow order for readability, independent of rendering.
  const ordered = channels.filter(t => t.kind !== 'aux');
  const pending = channels.filter(t => t.kind === 'aux');
  while (pending.length) {
    const i = pending.findIndex(t => !pending.some(other => other.outputBusId === t.id || other.sends.some(send => send.enabled && send.targetBusId === t.id)));
    if (i < 0) { warnings.push('Feedback routing requires manual review.'); ordered.push(...pending); break; }
    ordered.push(pending.splice(i,1)[0]);
  }
  ordered.push(master);
  ordered.forEach((t,i)=>{ t.index=i; t.color=TRACK_COLOR_PALETTE[i%TRACK_COLOR_PALETTE.length]; });
  return { ordered, warnings, placementTracks };
}

export function buildLogicRegions(logic: LogicProject, tracks: Track[], assets: Record<string, ImportedAudioAsset>,
  placementTracks?: ReadonlyMap<string, string>): MonoProjectBundle['regions'] {
  const tracksByName = new Map<string, Track>();
  // The reader gives AUX strips decorated display names that can match an
  // audio name. Preserve the first mixer row, like the former tracks.find.
  for (const track of tracks) {
    if (!tracksByName.has(track.name)) tracksByName.set(track.name, track);
  }
  const tracksById = placementTracks && new Map(tracks.map(track => [track.id, track]));
  const beats = logic.BPM / 60;
  return logic.Clips.map(clip => {
    const track = placementTracks ? tracksById?.get(placementTracks.get(clip.Track) ?? '') : tracksByName.get(clip.Track);
    const asset = assets[clip.Path];
    if (!track || !asset) throw new Error(`Could not link Logic clip “${clip.Name}” to its track and audio.`);
    return { id: crypto.randomUUID(), kind: 'audio', trackId: track.id, name: clip.Name,
      startBeat: clip.Beat, offsetBeats: clip.OffsetSeconds * beats, durationBeats: clip.Seconds * beats,
      fadeInBeats: clip.FadeIn * beats, fadeOutBeats: clip.FadeOut * beats, fadeInCurve: 0, fadeOutCurve: 0,
      crossfadeOutBeats: 0, clipGainDb: clip.Gain, muted: clip.Mute, color: track.color,
      wavPath: asset.wav_relative_path, peakCachePath: asset.peak_relative_path,
      ...importedAudioWindow(asset, logic.BPM, clip.OffsetSeconds * beats, clip.Seconds * beats) };
  });
}

export async function importLogicProject(path: string, plugins: DiscoveredExternalPlugin[],
  checkCurrent: () => void,
  openBundle: (dir: string, saved: MonoProjectBundle, revision: string, mediaRevision: string) => Promise<void>) {
  const progress = logicProgress();
  try {
    const saved = await processLogicProject(path, plugins, progress, checkCurrent);
    if (saved) {
      progress.update('Opening session', `${saved.bundle.tracks.length} tracks · ${saved.bundle.regions.length} regions`);
      await openBundle(saved.dir, saved.bundle, saved.revision, saved.mediaRevision);
    }
  } finally {
    progress.dispose();
  }
}

async function processLogicProject(path: string, plugins: DiscoveredExternalPlugin[],
  progress: ReturnType<typeof logicProgress>, checkCurrent: () => void) {
  progress.update('Finding Logic projects', path);
  const paths = await invoke<string[]>('list_logic_projects', { path });
  checkCurrent();
  progress.hide();
  const selected = paths.length === 1 ? paths[0] : await chooseLogicProject(paths);
  if (!selected) return null;
  checkCurrent();
  progress.update('Reading Logic project', selected);
  let logic: LogicProject;
  try {
    logic = await invoke<LogicProject>('read_logic_project', { path: selected });
  } catch (error) {
    progress.hide();
    await invoke('show_logic_import_error', { message: selected + '\n\n' + String(error) });
    return null;
  }
  checkCurrent();
  progress.update('Matching plug-ins', logic.Name);
  await new Promise(resolve => setTimeout(resolve, 16));
  checkCurrent();
  const { ordered, warnings, placementTracks } = buildLogicMixer(logic, plugins);
  progress.hide();
  if (!logic.Meter?.[0] || !logic.Meter[1]) {
    warnings.push('No valid time signature found. Using 4/4.');
    logic.Meter = [4, 4];
  }
  const tracks = await reviewLogicInserts(ordered, plugins, true, warnings);
  if (!tracks) return null;
  checkCurrent();
  const title = logic.Name + ' (Logic import)';
  const sources = [...new Set(logic.Clips.map(clip => clip.Path))];
  progress.update('Importing audio', title, 0, sources.length);
  const stage = await engineBridge.stageLogicImport(title, sources, ({completed, total, source}) => {
    progress.update('Importing audio', `${completed} of ${total} files complete · ${source.split(/[\\/]/).pop()}`, completed, total);
  });
  let published = false;
  try {
    checkCurrent();
    const bundle: MonoProjectBundle = JSON.parse(stage.project_json);
    const assets = Object.values(stage.assets);
    const [timeSigNum, timeSigDen] = logic.Meter;
    bundle.tracks = tracks;
    Object.assign(bundle.session, { bpm: logic.BPM, loopEnabled: false, timeSigNum, timeSigDen, tempoMap: [{ beat: 0, bpm: logic.BPM, timeSigNum, timeSigDen }] });
    bundle.regions = buildLogicRegions(logic, tracks, stage.assets, placementTracks);
    bundle.directories = { audio: assets.map(a => a.wav_relative_path), peaks: assets.map(a => a.peak_relative_path) };
    const raw = JSON.stringify(bundle);
    readProjectManifest(raw);
    checkCurrent();
    progress.update('Saving project', `${sources.length} audio files · ${bundle.regions.length} regions`, sources.length, sources.length);
    const saved = await engineBridge.publishLogicImport(stage.token, raw);
    published = true;
    if (!saved.bundle_dir || !saved.manifest_revision || !saved.media_revision) throw new Error('Could not verify the new Logic project.');
    return { dir: saved.bundle_dir, bundle: readProjectManifest(saved.project_json),
      revision: saved.manifest_revision, mediaRevision: saved.media_revision };
  } finally {
    if (!published) await engineBridge.discardLogicImport(stage.token).catch(error => {
      console.warn('Could not clear the private Logic import stage', error);
    });
  }
}
