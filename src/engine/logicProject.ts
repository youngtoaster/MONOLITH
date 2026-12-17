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
  Name: string; Kind: string; Input: number; Output: number; Pan: number; Mute: boolean; Solo: boolean; Volume: number;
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
  return { ordered, warnings };
}

export async function importLogicProject(path: string, plugins: DiscoveredExternalPlugin[],
  openBundle: (dir: string, saved: MonoProjectBundle, revision: string) => Promise<void>) {
  const progress = logicProgress();
  try {
    const saved = await processLogicProject(path, plugins, progress);
    if (saved) {
      progress.update('Opening session', `${saved.bundle.tracks.length} tracks · ${saved.bundle.regions.length} regions`);
      await openBundle(saved.dir, saved.bundle, saved.revision);
    }
  } finally {
    progress.dispose();
  }
}

async function processLogicProject(path: string, plugins: DiscoveredExternalPlugin[], progress: ReturnType<typeof logicProgress>) {
  progress.update('Finding Logic projects', path);
  const paths = await invoke<string[]>('list_logic_projects', { path });
  progress.hide();
  const selected = paths.length === 1 ? paths[0] : await chooseLogicProject(paths);
  if (!selected) return null;
  progress.update('Reading Logic project', selected);
  let logic: LogicProject;
  try {
    logic = await invoke<LogicProject>('read_logic_project', { path: selected });
  } catch (error) {
    progress.hide();
    await invoke('show_logic_import_error', { message: selected + '\n\n' + String(error) });
    return null;
  }
  progress.update('Matching plug-ins', logic.Name);
  await new Promise(resolve => setTimeout(resolve, 16));
  const { ordered, warnings } = buildLogicMixer(logic, plugins);
  progress.hide();
  if (!logic.Meter?.[0] || !logic.Meter[1]) {
    warnings.push('No valid time signature found. Using 4/4.');
    logic.Meter = [4, 4];
  }
  const tracks = await reviewLogicInserts(ordered, plugins, true, warnings);
  if (!tracks) return null;
  progress.update('Creating project', logic.Name);
  const created = await engineBridge.createProject(null, logic.Name + ' (Logic import)');
  const bundle: MonoProjectBundle = JSON.parse(created.project_json);
  bundle.tracks = tracks;
  const [timeSigNum, timeSigDen] = logic.Meter;
  Object.assign(bundle.session, { bpm: logic.BPM, loopEnabled: false, timeSigNum, timeSigDen, tempoMap: [{ beat: 0, bpm: logic.BPM, timeSigNum, timeSigDen }] });
  const assets = new Map<string, ImportedAudioAsset>();
  const beats = logic.BPM / 60;
  bundle.regions = [];
  const files = new Set(logic.Clips.map(clip => clip.Path)).size;
  for (const clip of logic.Clips) {
    let asset = assets.get(clip.Path);
    if (!asset) {
      progress.update('Importing audio', `${assets.size} of ${files} files complete · ${clip.Name}`, assets.size, files);
      asset = await engineBridge.importLocalAudio(clip.Path, created.bundle_dir);
      assets.set(clip.Path, asset);
    }
    const track = tracks.find(t => t.name === clip.Track)!;
    bundle.regions.push({ id: crypto.randomUUID(), kind: 'audio', trackId: track.id, name: clip.Name,
      startBeat: clip.Beat, offsetBeats: clip.OffsetSeconds * beats, durationBeats: clip.Seconds * beats,
      fadeInBeats: clip.FadeIn * beats, fadeOutBeats: clip.FadeOut * beats, fadeInCurve: 0, fadeOutCurve: 0,
      crossfadeOutBeats: 0, clipGainDb: clip.Gain, muted: clip.Mute, color: track.color,
      wavPath: asset.wav_relative_path, peakCachePath: asset.peak_relative_path,
      ...importedAudioWindow(asset, logic.BPM, clip.OffsetSeconds * beats, clip.Seconds * beats) });
  }
  bundle.directories = { audio: [...assets.values()].map(a => a.wav_relative_path), peaks: [...assets.values()].map(a => a.peak_relative_path) };
  progress.update('Saving project', `${files} audio files · ${bundle.regions.length} regions`, files, files);
  const saved = await engineBridge.saveProjectBundle(created.bundle_dir, JSON.stringify(bundle), created.manifest_revision);
  return { dir: created.bundle_dir, bundle, revision: saved.manifest_revision };
}
