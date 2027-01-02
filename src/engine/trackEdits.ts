import type { TimelineRegion, Track } from '../types/daw';
import { copyMidiContent } from './midiClipEdits';

// Use the same media files, but give the new clip its own editable takes,
// including the hidden part that comes back when a trim is extended.
function copyClip(source: TimelineRegion, trackId: string): TimelineRegion {
  const clip = structuredClone(source);
  clip.id = crypto.randomUUID();
  clip.trackId = trackId;
  if (clip.kind === 'midi') return { ...clip, ...copyMidiContent(clip) };

  const ids = new Map<string, string>();
  const fresh = (original: string) => {
    if (!ids.has(original)) ids.set(original, crypto.randomUUID());
    return ids.get(original)!;
  };
  for (const folder of new Set([clip.takeFolder, clip.trimmedAudio?.takeFolder])) {
    if (!folder) continue;
    folder.takes = folder.takes.map(t => ({ ...t, id: fresh(t.id) }));
    folder.segments = folder.segments.map(s => ({ ...s, id: fresh(s.id), takeId: fresh(s.takeId) }));
  }
  return clip;
}

export function copyArrangeTrack(source: Track, tracks: Track[], regions: TimelineRegion[]) {
  const track = structuredClone(source);
  track.id = 'trk_' + track.kind + '_' + crypto.randomUUID();
  const names = new Set(tracks.map(t => t.name));
  track.name = source.name + ' Copy';
  for (let n = 2; names.has(track.name); n++) track.name = source.name + ' Copy ' + n;
  // A duplicate should never start a second live input or link its fader
  // to the source. Existing bus destinations and external sidechains stay put.
  track.recordArm = false;
  track.inputMonitor = false;
  track.groupId = null;
  delete track.logicProjectData;
  for (const insert of track.inserts) {
    insert.id = crypto.randomUUID();
    if (insert.sidechainSourceId === source.id) insert.sidechainSourceId = track.id;
  }
  for (const send of track.sends) send.id = crypto.randomUUID();
  for (const lane of track.automationLanes) {
    for (const point of lane.points) point.id = crypto.randomUUID();
  }

  const ordered = [...tracks];
  track.index = tracks.findIndex(t => t.id === source.id) + 1;
  ordered.splice(track.index, 0, track);
  const clips = regions.filter(r => r.trackId === source.id).map(r => copyClip(r, track.id));
  return {
    track,
    tracks: ordered.map((t, index) => t.index === index ? t : { ...t, index }),
    clips,
  };
}
