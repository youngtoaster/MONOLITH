import { chooseLogicProject } from './chooseLogicProject';
import { invoke } from '@tauri-apps/api/core';
import { createInitialTracks, TRACK_COLOR_PALETTE } from '../data/defaultSession';
import type { DiscoveredExternalPlugin, ImportedAudioAsset, MonoProjectBundle, PluginInstance } from '../types/daw';
import { engineBridge } from './tauriBridge';

interface LogicProject {
  Name: string; BPM: number; Meter: [number, number]; Warnings: string[];
  Tracks: { Name: string; Pan: number; Mute: boolean; Solo: boolean; Volume: number;
    FX: { Name: string; Manufacturer: string; Slot: number }[] | null }[];
  Clips: { Name: string; Track: string; Path: string; Beat: number; OffsetSeconds: number;
    Seconds: number; Gain: number; FadeIn: number; FadeOut: number; Mute: boolean }[];
}

export async function importLogicProject(path: string, plugins: DiscoveredExternalPlugin[]) {
  const paths = await invoke<string[]>('list_logic_projects', { path });
  const selected = paths.length === 1 ? paths[0] : await chooseLogicProject(paths);
  if (!selected) return null;
  let logic: LogicProject;
  try {
    logic = await invoke<LogicProject>('read_logic_project', { path: selected });
  } catch (error) {
    await invoke('show_logic_import_error', { message: selected + '\n\n' + String(error) });
    return null;
  }
  const warnings = [...logic.Warnings];
  const base = createInitialTracks().find(track => track.kind === 'audio')!;
  const tracks = logic.Tracks.map((strip, index) => {
    const inserts: PluginInstance[] = [];
    for (const fx of (strip.FX ?? []).sort((a,b) => a.Slot - b.Slot)) {
      const matches = plugins.filter(p => p.format === 'VST3' && p.name.toLowerCase() === fx.Name.toLowerCase()
        && (fx.Manufacturer !== 'Waves' || p.vendor.toLowerCase().includes('waves')));
      if (fx.Manufacturer.toUpperCase() === 'EMAG' || matches.length !== 1) {
        warnings.push(`${strip.Name} · slot ${fx.Slot}: ${fx.Name} unavailable or ambiguous`);
        continue;
      }
      const p = matches[0];
      inserts.push({ id: crypto.randomUUID(), kind: 'external', name: p.name, vendor: p.vendor,
        externalUid: p.uid, externalPath: p.path, externalFormat: p.format, sandboxed: true,
        bypass: false, mode: 'Stereo', sidechainSourceId: null, params: { mixPct: 100, outputDb: 0 } });
      warnings.push(`${strip.Name} · slot ${fx.Slot}: ${p.name} will open with its default preset`);
    }
    return { ...base, id: crypto.randomUUID(), index, name: strip.Name, inserts, sends: [], automationLanes: [],
      color: TRACK_COLOR_PALETTE[index % TRACK_COLOR_PALETTE.length], recordArm: false,
      inputMonitor: false, pan: strip.Pan, faderDb: strip.Volume, mute: strip.Mute, solo: strip.Solo };
  });
  const message = [`Import ${logic.Clips.length} audio regions into a new MONOLITH project?`,
    'Audio-track insert matches use their Windows plug-in defaults. Bus routing and automation are omitted.',
    ...warnings.slice(0, 8),
    ...(warnings.length > 8 ? [`Plus ${warnings.length - 8} more import notices.`] : [])].join('\n');
  if (!await invoke<boolean>('confirm_project_action', { title: 'Import Logic project', message })) return null;

  const created = await engineBridge.createProject(null, logic.Name + ' (Logic import)');
  const bundle: MonoProjectBundle = JSON.parse(created.project_json);
  const master = bundle.tracks.find(t => t.kind === 'master')!;
  bundle.tracks = [...tracks, { ...master, inserts: [], index: tracks.length }];
  const [timeSigNum, timeSigDen] = logic.Meter;
  Object.assign(bundle.session, { bpm: logic.BPM, loopEnabled: false, timeSigNum, timeSigDen, tempoMap: [{ beat: 0, bpm: logic.BPM, timeSigNum, timeSigDen }] });
  const assets = new Map<string, ImportedAudioAsset>();
  const beats = logic.BPM / 60;
  bundle.regions = [];
  for (const clip of logic.Clips) {
    let asset = assets.get(clip.Path);
    if (!asset) {
      asset = await engineBridge.importLocalAudio(clip.Path, created.bundle_dir);
      assets.set(clip.Path, asset);
    }
    const track = tracks.find(t => t.name === clip.Track)!;
    bundle.regions.push({ id: crypto.randomUUID(), kind: 'audio', trackId: track.id, name: clip.Name,
      startBeat: clip.Beat, offsetBeats: clip.OffsetSeconds * beats, durationBeats: clip.Seconds * beats,
      fadeInBeats: clip.FadeIn * beats, fadeOutBeats: clip.FadeOut * beats, fadeInCurve: 0, fadeOutCurve: 0,
      crossfadeOutBeats: 0, clipGainDb: clip.Gain, muted: clip.Mute, color: track.color,
      wavPath: asset.wav_relative_path, peakCachePath: asset.peak_relative_path, peaks: asset.peaks, transients: asset.transients });
  }
  bundle.directories = { audio: [...assets.values()].map(a => a.wav_relative_path), peaks: [...assets.values()].map(a => a.peak_relative_path) };
  await engineBridge.saveProjectBundle(created.bundle_dir, JSON.stringify(bundle));
  return created.bundle_dir;
}
