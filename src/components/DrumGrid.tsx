import { DRUM_GRID_ROWS, DRUM_GRID_STEPS, noteOnStep } from '../engine/drumGrid';
import { useDawStore } from '../store/useDawStore';

export function DrumGrid() {
  const tracks = useDawStore(s => s.tracks);
  const regions = useDawStore(s => s.regions);
  const selectedTrackId = useDawStore(s => s.selectedTrackId);
  const selectedRegionId = useDawStore(s => s.selectedRegionId);
  const toggleDrumStep = useDawStore(s => s.toggleDrumStep);
  const track = tracks.find(item => item.id === selectedTrackId && item.synthPatch === 'studio-kit')
    ?? tracks.find(item => item.kind === 'midi' && item.synthPatch === 'studio-kit');
  const region = regions.find(item => item.id === selectedRegionId && item.trackId === track?.id && item.kind === 'midi')
    ?? regions.find(item => item.trackId === track?.id && item.kind === 'midi');

  return (
    <div className="drum-grid" aria-label="Drum grid">
      <div className="drum-grid-head">
        <strong>Drum grid</strong>
        <span>{track ? track.name : 'A drum pattern is created on the first step'} · 16 steps</span>
      </div>
      <div className="drum-grid-rows">
        {DRUM_GRID_ROWS.map(row => (
          <div key={row.pitch} className="drum-grid-row">
            <span>{row.name}</span>
            <div>
              {Array.from({ length: DRUM_GRID_STEPS }, (_, step) => {
                const on = !!noteOnStep(region?.midiNotes, row.pitch, step);
                return (
                  <button
                    key={step}
                    type="button"
                    aria-pressed={on}
                    aria-label={row.name + ' step ' + (step + 1)}
                    className={on ? 'is-on' : undefined}
                    onClick={() => toggleDrumStep(row.pitch, step)}
                  />
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
