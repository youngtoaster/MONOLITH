import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Grid,
  Pencil,
  Shuffle,
  SlidersHorizontal,
  Trash2,
  TrendingDown,
  TrendingUp,
  Zap,
} from 'lucide-react';
import { SYNTH_PATCH_CATALOG } from '../data/defaultSession';
import { useDawStore } from '../store/useDawStore';
import type { MidiNote, SynthPatch } from '../types/daw';
import { clamp, isPitchInScale, midiPitchToName, normalizeMarqueeBox, rectsIntersect } from '../utils/dawMath';
import {
  type VelocityCurveShape,
  type VelocityStrokePoint,
  applyVelocityRamp,
  applyVelocityStroke,
  velocityToHardwareColor,
} from '../utils/midiVelocity';

const MIN_PITCH = 45; // A2
const MAX_PITCH = 78; // F#5
const PITCH_ROWS = Array.from({ length: MAX_PITCH - MIN_PITCH + 1 }, (_, i) => MAX_PITCH - i);
const VEL_LANE_CANVAS_H = 74;

type VelocityToolMode = 'pencil' | 'ramp' | 'stem';

export const KeyMatrixEditor: React.FC = () => {
  const tracks = useDawStore((s) => s.tracks);
  const regions = useDawStore((s) => s.regions);
  const selectedRegionId = useDawStore((s) => s.selectedRegionId);
  const selectRegion = useDawStore((s) => s.selectRegion);
  const keyRoot = useDawStore((s) => s.keyRoot);
  const keyScale = useDawStore((s) => s.keyScale);
  const midiInputs = useDawStore((s) => s.audioSettings.midiInputs);
  const midiRouting = useDawStore((s) => s.midiRouting);
  const addMidiNote = useDawStore((s) => s.addMidiNote);
  const deleteMidiNote = useDawStore((s) => s.deleteMidiNote);
  const updateMidiNote = useDawStore((s) => s.updateMidiNote);
  const updateMidiNotesBatch = useDawStore((s) => s.updateMidiNotesBatch);
  const applyMidiVelocityCurvePreset = useDawStore((s) => s.applyMidiVelocityCurvePreset);
  const quantizeRegionMidi = useDawStore((s) => s.quantizeRegionMidi);
  const humanizeRegionMidi = useDawStore((s) => s.humanizeRegionMidi);
  const updateMidiRouting = useDawStore((s) => s.updateMidiRouting);
  const triggerVirtualMidiNote = useDawStore((s) => s.triggerVirtualMidiNote);
  const sendMidiPanic = useDawStore((s) => s.sendMidiPanic);
  const setTrackSynthPatch = useDawStore((s) => s.setTrackSynthPatch);

  const midiTracks = useMemo(() => tracks.filter((t) => t.kind === 'midi'), [tracks]);
  const midiRegions = useMemo(() => regions.filter((r) => r.kind === 'midi'), [regions]);
  const region = midiRegions.find((r) => r.id === selectedRegionId) ?? midiRegions[0] ?? null;

  const [gridBeats, setGridBeats] = useState(0.5);
  const [scaleHighlight, setScaleHighlight] = useState(true);
  const [selectedNoteIds, setSelectedNoteIds] = useState<string[]>([]);
  const [noteMarquee, setNoteMarquee] = useState<{
    left: number;
    top: number;
    width: number;
    height: number;
  } | null>(null);
  const [velTool, setVelTool] = useState<VelocityToolMode>('pencil');
  const [rampShape, setRampShape] = useState<VelocityCurveShape>('linear');
  const [hoverVel, setHoverVel] = useState<number | null>(null);
  const [keyWidth, setKeyWidth] = useState(52);
  const [rowHeight, setRowHeight] = useState(12);
  const [pxPerBeat, setPxPerBeat] = useState(38);
  const keyResizeRef = useRef<{ startX: number; startW: number } | null>(null);

  const gridScrollRef = useRef<HTMLDivElement | null>(null);
  const velScrollRef = useRef<HTMLDivElement | null>(null);
  const isSyncingScrollRef = useRef(false);
  const suppressGridClickRef = useRef(false);
  const velCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const [dragOverlay, setDragOverlay] = useState<
    | { mode: 'pencil'; points: VelocityStrokePoint[] }
    | { mode: 'ramp'; startBeat: number; startVel: number; endBeat: number; endVel: number }
    | { mode: 'stem'; noteId: string; velocity: number }
    | null
  >(null);
  const baseNotesRef = useRef<MidiNote[]>([]);

  const notes = useMemo(() => region?.midiNotes ?? [], [region?.midiNotes]);
  const totalBeats = Math.max(8, region?.durationBeats ?? 16);
  const gridWidth = Math.max(840, totalBeats * pxPerBeat);
  const gridHeight = PITCH_ROWS.length * rowHeight;
  const activeMidiPorts = midiInputs.filter((p) => p.enabled).length;
  const activeMidiTrack =
    midiTracks.find((t) => t.id === midiRouting.activeTrackId) ?? midiTracks[0] ?? null;
  const selectedNoteSet = useMemo(() => new Set(selectedNoteIds), [selectedNoteIds]);
  const selectedNote = notes.find((n) => selectedNoteSet.has(n.id)) ?? null;

  useEffect(() => {
    setSelectedNoteIds((prev) => prev.filter((id) => notes.some((n) => n.id === id)));
  }, [region?.id, notes]);

  const transpose = (semitones: number) => {
    if (!region) return;
    const moving = selectedNoteIds.length ? notes.filter(n => selectedNoteSet.has(n.id)) : notes;
    if (!moving.length) return;
    // Move chords as a unit at the boundaries of MIDI pitch.
    const shift = Math.max(-Math.min(...moving.map(n=>n.pitch)), Math.min(semitones, 127-Math.max(...moving.map(n=>n.pitch))));
    if (shift) updateMidiNotesBatch(region.id, notes.map(n=>!selectedNoteIds.length || selectedNoteSet.has(n.id) ? {...n, pitch:n.pitch+shift} : n));
  };

  const deleteSelectedMidiNotes = () => {
    if (!region || selectedNoteIds.length === 0) return;
    const drop = new Set(selectedNoteIds);
    updateMidiNotesBatch(
      region.id,
      notes.filter((n) => !drop.has(n.id)),
    );
    setSelectedNoteIds([]);
  };

  const avgVelocity = useMemo(() => {
    if (notes.length === 0) return 0;
    return Math.round(notes.reduce((sum, n) => sum + n.velocity, 0) / notes.length);
  }, [notes]);

  useEffect(() => {
    const canvas = velCanvasRef.current;
    if (!canvas || !region) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = gridWidth;
    const h = VEL_LANE_CANVAS_H;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Warm obsidian lane floor
    ctx.fillStyle = '#08090B';
    ctx.fillRect(0, 0, w, h);

    const velToY = (vel: number) => h - 5 - (clamp(vel, 1, 127) / 127) * (h - 10);

    // Horizontal velocity reference guides
    for (const refVel of [96, 64, 32]) {
      const gy = Math.round(velToY(refVel)) + 0.5;
      ctx.strokeStyle = refVel === 64 ? 'rgba(255,255,255,0.08)' : 'rgba(255,255,255,0.035)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, gy);
      ctx.lineTo(w, gy);
      ctx.stroke();
    }

    // Vertical bar/beat grid aligned identically to KeyMatrix grid
    const steps = Math.ceil(totalBeats / gridBeats) + 1;
    for (let i = 0; i < steps; i++) {
      const beat = i * gridBeats;
      const x = Math.round(beat * pxPerBeat) + 0.5;
      const isBar = beat % 4 === 0;
      const isBeat = beat % 1 === 0;
      ctx.strokeStyle = isBar
        ? 'rgba(255,255,255,0.09)'
        : isBeat
          ? 'rgba(255,255,255,0.045)'
          : 'rgba(255,255,255,0.02)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
    }

    // Envelope spline
    const beatBuckets = new Map<number, number>();
    for (const n of notes) {
      const key = Math.round(n.startBeat * 1000) / 1000;
      const prev = beatBuckets.get(key) ?? 0;
      if (n.velocity > prev) beatBuckets.set(key, n.velocity);
    }
    const envelope = Array.from(beatBuckets.entries()).sort((a, b) => a[0] - b[0]);

    if (envelope.length >= 2) {
      const grad = ctx.createLinearGradient(0, 0, 0, h);
      grad.addColorStop(0, 'rgba(229, 154, 60, 0.22)');
      grad.addColorStop(0.5, 'rgba(56, 178, 196, 0.14)');
      grad.addColorStop(1, 'rgba(56, 178, 196, 0.02)');

      ctx.beginPath();
      ctx.moveTo(envelope[0][0] * pxPerBeat + 4, h - 2);
      for (const [beat, vel] of envelope) {
        ctx.lineTo(beat * pxPerBeat + 4, velToY(vel));
      }
      ctx.lineTo(envelope[envelope.length - 1][0] * pxPerBeat + 4, h - 2);
      ctx.closePath();
      ctx.fillStyle = grad;
      ctx.fill();

      ctx.beginPath();
      for (let i = 0; i < envelope.length; i++) {
        const [beat, vel] = envelope[i];
        const x = beat * pxPerBeat + 4;
        const y = velToY(vel);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = 'rgba(56, 178, 196, 0.65)';
      ctx.lineWidth = 1.35;
      ctx.stroke();
    }

    // Velocity stems & lollipop heads
    const seenBeatCounts = new Map<number, number>();
    const sortedNotes = [...notes].sort((a, b) => a.startBeat - b.startBeat || a.pitch - b.pitch);
    for (const note of sortedNotes) {
      const bKey = Math.round(note.startBeat * 100);
      const stackIdx = seenBeatCounts.get(bKey) ?? 0;
      seenBeatCounts.set(bKey, stackIdx + 1);

      const x = note.startBeat * pxPerBeat + 4 + (stackIdx % 3) * 2.5;
      const y = velToY(note.velocity);
      const isSelected = selectedNoteSet.has(note.id);
      const color = isSelected ? '#F2B15B' : velocityToHardwareColor(note.velocity);

      ctx.fillStyle = isSelected ? 'rgba(242, 177, 91, 0.95)' : color;
      ctx.fillRect(x - 1, y, 2.2, Math.max(2, h - 2 - y));

      ctx.beginPath();
      ctx.arc(x + 0.1, y, isSelected ? 3.8 : 2.9, 0, Math.PI * 2);
      ctx.fillStyle = isSelected ? '#FDE6C4' : color;
      ctx.fill();
      if (isSelected) {
        ctx.strokeStyle = '#E59A3C';
        ctx.lineWidth = 1.25;
        ctx.stroke();
      }
    }

    // Live interactive drawing overlay
    if (dragOverlay?.mode === 'pencil' && dragOverlay.points.length >= 2) {
      ctx.strokeStyle = '#E59A3C';
      ctx.lineWidth = 2;
      ctx.setLineDash([4, 2]);
      ctx.beginPath();
      dragOverlay.points.forEach((pt, idx) => {
        const px = pt.beat * pxPerBeat;
        const py = velToY(pt.velocity);
        if (idx === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      ctx.stroke();
      ctx.setLineDash([]);
    } else if (dragOverlay?.mode === 'ramp') {
      const { startBeat, startVel, endBeat, endVel } = dragOverlay;
      ctx.strokeStyle = '#E59A3C';
      ctx.lineWidth = 2;
      ctx.setLineDash([5, 3]);
      ctx.beginPath();
      const samples = 24;
      for (let i = 0; i <= samples; i++) {
        const t = i / samples;
        const curved =
          rampShape === 'exp' ? t * t : rampShape === 'log' ? Math.sqrt(t) : t;
        const b = startBeat + (endBeat - startBeat) * t;
        const v = startVel + (endVel - startVel) * curved;
        const px = b * pxPerBeat;
        const py = velToY(v);
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.stroke();
      ctx.setLineDash([]);

      for (const [b, v] of [
        [startBeat, startVel],
        [endBeat, endVel],
      ]) {
        ctx.fillStyle = '#FDE6C4';
        ctx.beginPath();
        ctx.arc(b * pxPerBeat, velToY(v), 3.5, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }, [region, notes, gridWidth, totalBeats, gridBeats, selectedNoteSet, dragOverlay, rampShape]);

  if (!region) {
    return (
      <div className="h-full flex items-center justify-center text-[12px] text-studio-muted">
        No MIDI region available. Add a MIDI / Instrument track to open KeyMatrix.
      </div>
    );
  }

  const syncScroll = (source: 'grid' | 'vel') => {
    if (isSyncingScrollRef.current) return;
    isSyncingScrollRef.current = true;
    const g = gridScrollRef.current;
    const v = velScrollRef.current;
    if (g && v) {
      if (source === 'grid') v.scrollLeft = g.scrollLeft;
      else g.scrollLeft = v.scrollLeft;
    }
    requestAnimationFrame(() => {
      isSyncingScrollRef.current = false;
    });
  };

  const handleGridClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (suppressGridClickRef.current) {
      suppressGridClickRef.current = false;
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const rawBeat = x / pxPerBeat;
    const snapped = Math.floor(rawBeat / gridBeats) * gridBeats;
    const rowIdx = clamp(Math.floor(y / rowHeight), 0, PITCH_ROWS.length - 1);
    const pitch = PITCH_ROWS[rowIdx];

    addMidiNote(region.id, {
      pitch,
      startBeat: Math.max(0, Math.min(totalBeats - gridBeats, snapped)),
      durationBeats: gridBeats,
      velocity: selectedNote?.velocity ?? 96,
    });
    triggerVirtualMidiNote(pitch, selectedNote?.velocity ?? 96, true);
    setTimeout(() => triggerVirtualMidiNote(pitch, 0, false), 140);
  };

  const pointerToBeatVel = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = clamp(e.clientX - rect.left, 0, rect.width);
    const y = clamp(e.clientY - rect.top, 0, rect.height);
    const beat = clamp(x / pxPerBeat, 0, totalBeats);
    const velocity = Math.round(clamp((1 - (y - 5) / (rect.height - 10)) * 127, 1, 127));
    return { beat, velocity };
  };

  const handleVelocityPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const { beat, velocity } = pointerToBeatVel(e);
    setHoverVel(velocity);
    baseNotesRef.current = notes;

    if (velTool === 'stem') {
      let closest: MidiNote | null = null;
      let bestDist = Infinity;
      for (const n of notes) {
        const dist = Math.abs(n.startBeat - beat);
        const bias = selectedNoteSet.has(n.id) ? -0.08 : 0;
        if (dist + bias < bestDist) {
          bestDist = dist + bias;
          closest = n;
        }
      }
      if (closest && bestDist <= 0.75) {
        setSelectedNoteIds([closest.id]);
        setDragOverlay({ mode: 'stem', noteId: closest.id, velocity });
        updateMidiNote(region.id, closest.id, { velocity });
      }
      return;
    }

    if (velTool === 'ramp') {
      setDragOverlay({
        mode: 'ramp',
        startBeat: beat,
        startVel: velocity,
        endBeat: beat,
        endVel: velocity,
      });
      return;
    }

    const firstPt: VelocityStrokePoint = { beat, velocity };
    setDragOverlay({ mode: 'pencil', points: [firstPt] });
    const updated = applyVelocityStroke(notes, [firstPt], Math.max(0.25, gridBeats * 0.6));
    updateMidiNotesBatch(region.id, updated);
  };

  const handleVelocityPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const { beat, velocity } = pointerToBeatVel(e);
    setHoverVel(velocity);
    if (!dragOverlay) return;

    if (dragOverlay.mode === 'stem') {
      setDragOverlay({ ...dragOverlay, velocity });
      updateMidiNote(region.id, dragOverlay.noteId, { velocity });
    } else if (dragOverlay.mode === 'ramp') {
      const nextOverlay = { ...dragOverlay, endBeat: beat, endVel: velocity };
      setDragOverlay(nextOverlay);
      const previewed = applyVelocityRamp(
        baseNotesRef.current,
        nextOverlay.startBeat,
        nextOverlay.startVel,
        nextOverlay.endBeat,
        nextOverlay.endVel,
        rampShape,
      );
      updateMidiNotesBatch(region.id, previewed);
    } else if (dragOverlay.mode === 'pencil') {
      const nextPoints = [...dragOverlay.points, { beat, velocity }];
      setDragOverlay({ mode: 'pencil', points: nextPoints });
      const updated = applyVelocityStroke(
        baseNotesRef.current,
        nextPoints,
        Math.max(0.22, gridBeats * 0.55),
      );
      updateMidiNotesBatch(region.id, updated);
    }
  };

  const handleVelocityPointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    setDragOverlay(null);
  };

  const lastEvtLabel = (() => {
    const evt = midiRouting.lastEvent;
    if (!evt) return `MIDI In · ${activeMidiPorts} active`;
    if (evt.kind === 'note_on' && evt.note !== undefined) {
      return `${midiPitchToName(evt.note)} · v${evt.velocity ?? 0} · Ch${evt.channel}`;
    }
    if (evt.kind === 'note_off' && evt.note !== undefined) {
      return `${midiPitchToName(evt.note)} off · Ch${evt.channel}`;
    }
    if (evt.kind === 'control_change') {
      return `CC${evt.controller} = ${evt.value}`;
    }
    if (evt.kind === 'pitch_bend') {
      return `Bend ${evt.value}`;
    }
    return `MIDI In · ${activeMidiPorts} active`;
  })();

  return (
    <div
      className="h-full flex flex-col bg-studio-base overflow-hidden outline-none"
      data-testid="keymatrix-editor"
      tabIndex={-1}
      onKeyDown={(e) => {
        if (['ArrowUp','ArrowDown'].includes(e.key) && e.altKey && !(e.target as HTMLElement).closest('input,select,textarea')) {
          e.preventDefault(); e.stopPropagation();
          transpose((e.key === 'ArrowUp' ? 1 : -1) * (e.shiftKey ? 12 : 1));
          return;
        }
        if ((e.key === 'Delete' || e.key === 'Backspace') && selectedNoteIds.length > 0) {
          const tag = (e.target as HTMLElement)?.tagName;
          if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
          e.preventDefault();
          deleteSelectedMidiNotes();
        } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
          const tag = (e.target as HTMLElement)?.tagName;
          if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
          e.preventDefault();
          setSelectedNoteIds(notes.map((n) => n.id));
        }
      }}
    >
      {/* Piano Roll + Hardware MIDI Routing Toolbar */}
      <div className="h-[34px] bg-studio-surface border-b border-white/[0.06] px-3 flex items-center justify-between gap-2 shrink-0 overflow-x-auto">
        <div className="flex items-center gap-1.5 shrink-0">
          <select
            aria-label="Select MIDI region"
            value={region.id}
            onChange={(e) => selectRegion(e.target.value)}
            className="hw-well h-6 border border-white/[0.07] rounded-[4px] text-[10.5px] text-studio-ink px-2"
          >
            {midiRegions.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name} ({r.midiNotes?.length ?? 0} notes)
              </option>
            ))}
          </select>

          <label className="flex items-center gap-1 text-[10px] text-studio-muted">
            <Grid className="w-3 h-3 text-studio-muted" />
            <select
              aria-label="MIDI grid division"
              value={gridBeats}
              onChange={(e) => setGridBeats(parseFloat(e.target.value))}
              className="hw-well h-6 border border-white/[0.07] rounded-[4px] font-mono text-[10px] text-studio-ink px-1.5"
            >
              <option value={1}>1/4</option>
              <option value={0.5}>1/8</option>
              <option value={0.25}>1/16</option>
            </select>
          </label>

          <button
            type="button"
            aria-pressed={scaleHighlight}
            onClick={() => setScaleHighlight((v) => !v)}
            className={`h-6 px-2.5 text-[10px] font-medium rounded-[4px] transition-colors whitespace-nowrap ${
              scaleHighlight
                ? 'bg-[#38B2C4]/18 text-[#69CDDC] shadow-[inset_0_0_0_1px_rgba(56,178,196,0.35)]'
                : 'hw-well text-studio-muted hover:text-white'
            }`}
          >
            Scale · {keyRoot} {keyScale}
          </button>

          <div className="hw-well flex items-center p-[2px] gap-[2px] rounded-[5px]">
            <button
              type="button"
              onClick={() => quantizeRegionMidi(region.id, gridBeats)}
              className="h-5 px-2 flex items-center gap-1 text-[10px] rounded-[3px] text-studio-ink hover:bg-white/[0.07] active:scale-[0.96] transition-colors whitespace-nowrap"
            >
              <Grid className="w-2.5 h-2.5 text-[#E59A3C]" />
              <span>Quantize</span>
            </button>
            <button
              type="button"
              onClick={() => humanizeRegionMidi(region.id)}
              className="h-5 px-2 flex items-center gap-1 text-[10px] rounded-[3px] text-[#C8CCD6] hover:bg-white/[0.07] hover:text-white active:scale-[0.96] transition-colors whitespace-nowrap"
            >
              <Shuffle className="w-2.5 h-2.5" />
              <span>Humanize</span>
            </button>
          </div>
          <div className="flex gap-1" role="group" aria-label="Transpose MIDI notes">
            {[-12,-1,1,12].map(n=><button key={n} className="hw-keycap px-1 text-[10px]" title={'Transpose ' + (selectedNoteIds.length ? 'selected notes' : 'region') + ' by ' + n + ' semitones'} onClick={()=>transpose(n)}>{n>0?'+':''}{n}</button>)}
          </div>
          {selectedNoteIds.length > 0 && (
            <div className="hw-well flex items-center gap-1 px-2 h-6 rounded-[4px] border border-[#E59A3C]/35 text-[10px] text-[#F2B15B] shrink-0">
              <span className="font-mono tabular-nums">{selectedNoteIds.length} sel</span>
              <button
                type="button"
                aria-label="Delete selected MIDI notes"
                onClick={deleteSelectedMidiNotes}
                className="p-0.5 hover:text-[#F47F88] transition-colors"
                title="Delete selected MIDI notes (Del)"
              >
                <Trash2 className="w-3 h-3" />
              </button>
            </div>
          )}
          {activeMidiTrack && (
            <select
              aria-label="Instrument Synth Patch"
              value={activeMidiTrack.synthPatch ?? 'analog-pad'}
              onChange={(e) => setTrackSynthPatch(activeMidiTrack.id, e.target.value as SynthPatch)}
              className="hw-well h-6 border border-white/[0.07] rounded-[4px] font-mono text-[10px] text-[#E59A3C] px-1.5"
            >
              {SYNTH_PATCH_CATALOG.map((p) => (
                <option key={p.kind} value={p.kind}>
                  {p.label}
                </option>
              ))}
            </select>
          )}
        </div>

        {/* Live Hardware midir Routing Controls & Monitor */}
        <div className="flex items-center gap-1.5 text-[10px] shrink-0">
          <label className="flex items-center gap-1 text-studio-muted">
            <span className="hidden xl:inline">midir</span>
            <select
              aria-label="Active MIDI Instrument Track"
              value={activeMidiTrack?.id ?? ''}
              onChange={(e) => updateMidiRouting({ activeTrackId: e.target.value })}
              className="hw-well h-6 border border-white/[0.07] rounded-[4px] text-[10px] text-studio-ink px-1.5 max-w-[144px]"
            >
              {midiTracks.map((t) => (
                <option key={t.id} value={t.id}>
                  → {t.name}
                </option>
              ))}
            </select>
          </label>

          <select
            aria-label="MIDI Input Channel Filter"
            value={midiRouting.channelFilter}
            onChange={(e) => updateMidiRouting({ channelFilter: parseInt(e.target.value, 10) })}
            className="hw-well h-6 border border-white/[0.07] rounded-[4px] font-mono text-[9.5px] text-[#C8CCD6] px-1.5"
          >
            <option value={0}>Omni</option>
            {Array.from({ length: 16 }, (_, i) => (
              <option key={i + 1} value={i + 1}>
                Ch {i + 1}
              </option>
            ))}
          </select>

          <div
            data-testid="midi-activity-monitor"
            className="hardware-lcd h-6 px-2.5 border border-white/[0.07] rounded-[4px] flex items-center gap-1.5 font-mono tabular-nums text-[9.5px] text-[#66CCDC] whitespace-nowrap"
            title="Live hardware midir & virtual keyboard monitor"
          >
            <span
              className={`w-1.5 h-1.5 rounded-full transition-colors ${
                midiRouting.activeNotes.length > 0
                  ? 'bg-[#E59A3C]'
                  : activeMidiPorts > 0
                    ? 'bg-[#38B2C4]'
                    : 'bg-[#4B505C]'
              }`}
            />
            <span>{lastEvtLabel}</span>
          </div>

          <button
            type="button"
            onClick={sendMidiPanic}
            title="Send All Notes Off (CC 123) to active instrument track"
            className="hw-keycap h-6 px-2 text-[9.5px] font-mono border border-white/[0.07] hover:border-[#D64550]/50 rounded-[4px] text-[#A4A8B3] hover:text-[#F47F88] transition-colors whitespace-nowrap"
          >
            Panic
          </button>

          <div className="hw-well flex items-center p-[2px] gap-[1px] rounded-[4px]">
            <button
              type="button"
              title="Smaller KeyMatrix rows"
              onClick={() => setRowHeight((v) => clamp(v - 2, 10, 26))}
              className="h-5 px-1.5 text-[9px] font-mono text-studio-muted hover:text-white rounded-[2px]"
            >
              H−
            </button>
            <button
              type="button"
              title="Taller KeyMatrix rows"
              onClick={() => setRowHeight((v) => clamp(v + 2, 10, 26))}
              className="h-5 px-1.5 text-[9px] font-mono text-studio-muted hover:text-white rounded-[2px]"
            >
              H+
            </button>
            <button
              type="button"
              title="Zoom out MIDI grid"
              onClick={() => setPxPerBeat((v) => clamp(v - 6, 22, 84))}
              className="h-5 px-1.5 text-[9px] font-mono text-studio-muted hover:text-white rounded-[2px]"
            >
              W−
            </button>
            <button
              type="button"
              title="Zoom in MIDI grid"
              onClick={() => setPxPerBeat((v) => clamp(v + 6, 22, 84))}
              className="h-5 px-1.5 text-[9px] font-mono text-studio-muted hover:text-white rounded-[2px]"
            >
              W+
            </button>
          </div>
        </div>
      </div>

      {/* Piano Keys + Interactive Note Grid */}
      <div
        ref={gridScrollRef}
        onScroll={() => syncScroll('grid')}
        className="flex-1 min-h-0 overflow-auto flex flex-col"
      >
        <div className="flex shrink-0">
          {/* Sticky Interactive Vertical Keyboard */}
          <div
            className="sticky left-0 z-10 bg-studio-surface border-r border-white/[0.08] shrink-0 select-none relative"
            style={{ width: keyWidth, height: gridHeight }}
          >
            {PITCH_ROWS.map((pitch) => {
              const name = midiPitchToName(pitch);
              const isBlack = name.includes('#');
              const isC = name.startsWith('C') && !isBlack;
              const inScale = isPitchInScale(pitch, keyRoot, keyScale);
              const isLivePressed = midiRouting.activeNotes.includes(pitch);
              return (
                <button
                  key={pitch}
                  type="button"
                  aria-label={`Audition piano key ${name}`}
                  onPointerDown={() => triggerVirtualMidiNote(pitch, selectedNote?.velocity ?? 102, true)}
                  onPointerUp={() => triggerVirtualMidiNote(pitch, 0, false)}
                  onPointerLeave={() => {
                    if (isLivePressed) triggerVirtualMidiNote(pitch, 0, false);
                  }}
                  style={{ height: rowHeight }}
                  className={`w-full px-1 flex items-center justify-end border-b border-white/[0.04] font-mono text-[7.5px] leading-none transition-colors ${
                    isLivePressed
                      ? 'bg-[#E59A3C] text-[#0C0C0E] font-semibold'
                      : isBlack
                        ? 'bg-studio-base text-[#666B77] hover:bg-[#1C1E24]'
                        : 'bg-[#212329] text-[#C8CCD6] hover:bg-[#2E313A]'
                  } ${scaleHighlight && inScale ? 'border-r-2 border-r-[#38B2C4]/75' : ''}`}
                >
                  {isC || isLivePressed ? name : ''}
                </button>
              );
            })}
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize piano keys column width"
              onPointerDown={(e) => {
                if (e.button !== 0) return;
                e.stopPropagation();
                e.currentTarget.setPointerCapture(e.pointerId);
                keyResizeRef.current = { startX: e.clientX, startW: keyWidth };
              }}
              onPointerMove={(e) => {
                if (!keyResizeRef.current) return;
                setKeyWidth(clamp(keyResizeRef.current.startW + (e.clientX - keyResizeRef.current.startX), 42, 120));
              }}
              onPointerUp={() => {
                keyResizeRef.current = null;
              }}
              className="absolute right-0 top-0 bottom-0 w-[4px] cursor-ew-resize hover:bg-[#E59A3C]/55 transition-colors z-20"
            />
          </div>

          {/* Note Grid (Click to add note, Drag empty grid to marquee-select) */}
          <div
            data-testid="keymatrix-grid"
            onMouseDown={(e) => {
              if (e.button !== 0) return;
              const gridEl = e.currentTarget;
              const rect = gridEl.getBoundingClientRect();
              const startX = clamp(e.clientX - rect.left, 0, gridWidth);
              const startY = clamp(e.clientY - rect.top, 0, gridHeight);
              const additive = e.shiftKey || e.ctrlKey || e.metaKey;
              const baseIds = selectedNoteIds;
              let moved = false;

              const onMove = (ev: MouseEvent) => {
                const curRect = gridEl.getBoundingClientRect();
                const curX = clamp(ev.clientX - curRect.left, 0, gridWidth);
                const curY = clamp(ev.clientY - curRect.top, 0, gridHeight);
                if (!moved && Math.hypot(curX - startX, curY - startY) < 5) return;
                moved = true;
                suppressGridClickRef.current = true;
                const box = normalizeMarqueeBox(startX, startY, curX, curY);
                setNoteMarquee({
                  left: box.left,
                  top: box.top,
                  width: box.right - box.left,
                  height: box.bottom - box.top,
                });
                const hitIds = notes
                  .filter((note) => {
                    const rowIdx = MAX_PITCH - note.pitch;
                    if (rowIdx < 0 || rowIdx >= PITCH_ROWS.length) return false;
                    const nLeft = note.startBeat * pxPerBeat + 0.5;
                    const nTop = rowIdx * rowHeight + 1;
                    const nWidth = Math.max(8, note.durationBeats * pxPerBeat - 1);
                    return rectsIntersect(box, {
                      left: nLeft,
                      top: nTop,
                      right: nLeft + nWidth,
                      bottom: nTop + Math.max(2, rowHeight - 2),
                    });
                  })
                  .map((n) => n.id);
                setSelectedNoteIds(
                  additive ? Array.from(new Set([...baseIds, ...hitIds])) : hitIds,
                );
              };

              const onUp = () => {
                window.removeEventListener('mousemove', onMove);
                window.removeEventListener('mouseup', onUp);
                setNoteMarquee(null);
                if (moved) {
                  setTimeout(() => {
                    suppressGridClickRef.current = false;
                  }, 40);
                }
              };

              window.addEventListener('mousemove', onMove);
              window.addEventListener('mouseup', onUp);
            }}
            onClick={handleGridClick}
            style={{ width: gridWidth, height: gridHeight }}
            className="relative cursor-crosshair shrink-0 select-none"
          >
            {PITCH_ROWS.map((pitch, idx) => {
              const inScale = isPitchInScale(pitch, keyRoot, keyScale);
              const isBlack = midiPitchToName(pitch).includes('#');
              return (
                <div
                  key={pitch}
                  style={{ top: idx * rowHeight, height: rowHeight }}
                  className={`absolute left-0 right-0 border-b border-white/[0.03] ${
                    scaleHighlight && inScale
                      ? 'bg-[#121419]'
                      : isBlack
                        ? 'bg-studio-base'
                        : 'bg-[#0C0D10]'
                  }`}
                />
              );
            })}

            {Array.from({ length: Math.ceil(totalBeats / gridBeats) + 1 }, (_, i) => {
              const beat = i * gridBeats;
              const isBar = beat % 4 === 0;
              const isBeat = beat % 1 === 0;
              return (
                <div
                  key={i}
                  style={{ left: beat * pxPerBeat }}
                  className={`absolute top-0 bottom-0 border-l pointer-events-none ${
                    isBar
                      ? 'border-white/[0.09]'
                      : isBeat
                        ? 'border-white/[0.045]'
                        : 'border-white/[0.02]'
                  }`}
                />
              );
            })}

            {notes.map((note) => {
              const rowIdx = MAX_PITCH - note.pitch;
              if (rowIdx < 0 || rowIdx >= PITCH_ROWS.length) return null;
              const isSelected = selectedNoteSet.has(note.id);
              const fillHex = isSelected ? '#F2B15B' : velocityToHardwareColor(note.velocity);
              const noteWidthPx = Math.max(8, note.durationBeats * pxPerBeat - 1);
              return (
                <div
                  key={note.id}
                  role="button"
                  tabIndex={0}
                  aria-label={`MIDI note ${midiPitchToName(note.pitch)} beat ${note.startBeat} velocity ${note.velocity}`}
                  onMouseDown={(e) => {
                    if (e.button !== 0) return;
                    e.stopPropagation();
                    const toggle = e.shiftKey || e.ctrlKey || e.metaKey;
                    if (toggle) {
                      const next = selectedNoteSet.has(note.id)
                        ? selectedNoteIds.filter((id) => id !== note.id)
                        : [...selectedNoteIds, note.id];
                      setSelectedNoteIds(next);
                      suppressGridClickRef.current = true;
                      return;
                    }

                    const dragAllSelected = selectedNoteSet.has(note.id) && selectedNoteIds.length > 1;
                    if (!dragAllSelected) {
                      setSelectedNoteIds([note.id]);
                    }
                    const movingSet = dragAllSelected ? new Set(selectedNoteIds) : new Set([note.id]);
                    const snapshotNotes = notes.map((n) => ({ ...n }));
                    const startX = e.clientX;
                    const startY = e.clientY;
                    let moved = false;

                    const onMove = (ev: MouseEvent) => {
                      const dx = ev.clientX - startX;
                      const dy = ev.clientY - startY;
                      if (!moved && Math.abs(dx) < 3 && Math.abs(dy) < 3) return;
                      moved = true;
                      suppressGridClickRef.current = true;
                      const deltaBeats = dx / pxPerBeat;
                      const step = ev.altKey ? 0.0625 : gridBeats;
                      const snappedDeltaBeats = Math.round(deltaBeats / step) * step;
                      const deltaRows = Math.round(dy / rowHeight);

                      updateMidiNotesBatch(
                        region.id,
                        snapshotNotes.map((orig) => {
                          if (!movingSet.has(orig.id)) return orig;
                          return {
                            ...orig,
                            startBeat: clamp(
                              orig.startBeat + snappedDeltaBeats,
                              0,
                              Math.max(0, totalBeats - 0.125),
                            ),
                            pitch: clamp(orig.pitch - deltaRows, MIN_PITCH, MAX_PITCH),
                          };
                        }),
                      );
                    };

                    const onUp = () => {
                      window.removeEventListener('mousemove', onMove);
                      window.removeEventListener('mouseup', onUp);
                      if (!moved && dragAllSelected) {
                        setSelectedNoteIds([note.id]);
                      }
                      if (moved) {
                        setTimeout(() => {
                          suppressGridClickRef.current = false;
                        }, 40);
                      }
                    };
                    window.addEventListener('mousemove', onMove);
                    window.addEventListener('mouseup', onUp);
                  }}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (!(e.shiftKey || e.ctrlKey || e.metaKey)) {
                      setSelectedNoteIds([note.id]);
                    }
                  }}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    deleteMidiNote(region.id, note.id);
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    deleteMidiNote(region.id, note.id);
                  }}
                  style={{
                    left: note.startBeat * pxPerBeat + 0.5,
                    top: rowIdx * rowHeight + 1,
                    width: noteWidthPx,
                    height: rowHeight - 2,
                    backgroundColor: fillHex,
                    opacity: isSelected ? 1 : 0.72 + (note.velocity / 127) * 0.28,
                  }}
                  className={`group absolute rounded-[2px] border text-left px-1 font-mono text-[7px] leading-none text-[#090A0C] font-semibold overflow-hidden cursor-grab active:cursor-grabbing select-none flex items-center ${
                    isSelected ? 'border-white z-10' : 'border-black/45 hover:brightness-110'
                  }`}
                >
                  <span className="truncate pointer-events-none">
                    {note.durationBeats >= 1 ? `${midiPitchToName(note.pitch)} · ${note.velocity}` : ''}
                  </span>
                  <div
                    title="Drag right edge to resize duration"
                    onMouseDown={(e) => {
                      if (e.button !== 0) return;
                      e.stopPropagation();
                      setSelectedNoteIds([note.id]);
                      const startX = e.clientX;
                      const origDur = note.durationBeats;
                      suppressGridClickRef.current = true;
                      const onMove = (ev: MouseEvent) => {
                        const deltaBeats = (ev.clientX - startX) / pxPerBeat;
                        const step = ev.altKey ? 0.0625 : gridBeats;
                        const nextDur = Math.max(
                          step,
                          Math.round((origDur + deltaBeats) / step) * step
                        );
                        updateMidiNote(region.id, note.id, { durationBeats: nextDur });
                      };
                      const onUp = () => {
                        window.removeEventListener('mousemove', onMove);
                        window.removeEventListener('mouseup', onUp);
                        setTimeout(() => {
                          suppressGridClickRef.current = false;
                        }, 40);
                      };
                      window.addEventListener('mousemove', onMove);
                      window.addEventListener('mouseup', onUp);
                    }}
                    className="absolute right-0 top-0 bottom-0 w-[5px] cursor-ew-resize hover:bg-black/30"
                  />
                </div>
              );
            })}

            {noteMarquee && (
              <div
                data-testid="keymatrix-marquee"
                style={{
                  left: noteMarquee.left,
                  top: noteMarquee.top,
                  width: noteMarquee.width,
                  height: noteMarquee.height,
                }}
                className="absolute pointer-events-none z-30 border border-[#38B2C4] bg-[#38B2C4]/15 rounded-[2px]"
              />
            )}
          </div>
        </div>
      </div>

      {/* Expressive Velocity Curve & Stem Lane */}
      <section
        aria-label="Velocity Curve Lane"
        data-testid="velocity-lane"
        className="border-t border-white/[0.08] bg-studio-base flex flex-col shrink-0"
      >
        <div className="h-[28px] bg-studio-surface border-b border-white/[0.06] px-2.5 flex items-center justify-between gap-2 overflow-x-auto shrink-0">
          <div className="flex items-center gap-2 shrink-0">
            <span className="text-[9.5px] font-semibold text-[#E8EAEF] flex items-center gap-1">
              <Activity className="w-3 h-3 text-[#E59A3C]" />
              <span>Velocity Curve</span>
            </span>

            {/* Tool Mode Segmented Trough */}
            <div className="hw-well flex items-center rounded-[4px] p-[2px] gap-[1px]">
              {(
                [
                  ['pencil', 'Pencil', Pencil],
                  ['ramp', 'Line Ramp', TrendingUp],
                  ['stem', 'Stem', SlidersHorizontal],
                ] as const
              ).map(([mode, label, Icon]) => (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={velTool === mode}
                  onClick={() => setVelTool(mode)}
                  className={`h-[18px] px-2 flex items-center gap-1 text-[9px] rounded-[2.5px] whitespace-nowrap transition-colors ${
                    velTool === mode
                      ? 'bg-[#E59A3C]/22 text-[#F2B15B] font-medium'
                      : 'text-studio-muted hover:text-studio-ink'
                  }`}
                >
                  <Icon className="w-2.5 h-2.5" />
                  <span>{label}</span>
                </button>
              ))}
            </div>

            {velTool === 'ramp' && (
              <select
                aria-label="Velocity ramp curve shape"
                value={rampShape}
                onChange={(e) => setRampShape(e.target.value as VelocityCurveShape)}
                className="hw-well h-[20px] border border-white/[0.07] rounded-[4px] font-mono text-[9px] text-[#F2B15B] px-1.5"
              >
                <option value="linear">Linear</option>
                <option value="exp">Exp Swell</option>
                <option value="log">Log Taper</option>
              </select>
            )}

            {/* Quick Expressive Curve Shapers */}
            <div className="hw-well flex items-center p-[2px] gap-[2px] rounded-[4px]">
              <button
                type="button"
                onClick={() =>
                  applyMidiVelocityCurvePreset(
                    region.id,
                    'crescendo',
                    selectedNoteIds.length > 0 ? selectedNoteSet : undefined,
                  )
                }
                className="h-[18px] px-1.5 flex items-center gap-0.5 text-[9px] rounded-[2.5px] text-[#C8CCD6] hover:bg-white/[0.07] hover:text-white transition-colors whitespace-nowrap"
                title="Apply exponential crescendo velocity curve"
              >
                <TrendingUp className="w-2.5 h-2.5 text-[#38B2C4]" />
                <span>Cresc</span>
              </button>
              <button
                type="button"
                onClick={() =>
                  applyMidiVelocityCurvePreset(
                    region.id,
                    'decrescendo',
                    selectedNoteIds.length > 0 ? selectedNoteSet : undefined,
                  )
                }
                className="h-[18px] px-1.5 flex items-center gap-0.5 text-[9px] rounded-[2.5px] text-[#C8CCD6] hover:bg-white/[0.07] hover:text-white transition-colors whitespace-nowrap"
                title="Apply logarithmic decrescendo velocity curve"
              >
                <TrendingDown className="w-2.5 h-2.5 text-[#38B2C4]" />
                <span>Decresc</span>
              </button>
              <button
                type="button"
                onClick={() =>
                  applyMidiVelocityCurvePreset(
                    region.id,
                    'accent',
                    selectedNoteIds.length > 0 ? selectedNoteSet : undefined,
                  )
                }
                className="h-[18px] px-1.5 flex items-center gap-0.5 text-[9px] rounded-[2.5px] text-[#C8CCD6] hover:bg-white/[0.07] hover:text-white transition-colors whitespace-nowrap"
                title="Accent beats 1 & 3 and soften off-beat ghost notes"
              >
                <Zap className="w-2.5 h-2.5 text-[#E59A3C]" />
                <span>Accent</span>
              </button>
              <button
                type="button"
                onClick={() =>
                  applyMidiVelocityCurvePreset(
                    region.id,
                    'compress',
                    selectedNoteIds.length > 0 ? selectedNoteSet : undefined,
                  )
                }
                className="h-[18px] px-1.5 text-[9px] rounded-[2.5px] text-[#C8CCD6] hover:bg-white/[0.07] hover:text-white transition-colors whitespace-nowrap"
                title="Tighten velocity dynamic range by 50%"
              >
                Compress
              </button>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0 text-[9.5px]">
            {selectedNote && (
              <label className="flex items-center gap-1.5 text-studio-muted">
                <span className="font-mono text-[#F2B15B]">{midiPitchToName(selectedNote.pitch)}</span>
                <input
                  type="range"
                  aria-label="Selected note velocity"
                  min={1}
                  max={127}
                  value={selectedNote.velocity}
                  onChange={(e) =>
                    updateMidiNote(region.id, selectedNote.id, {
                      velocity: parseInt(e.target.value, 10),
                    })
                  }
                  className="mono-slider w-16"
                />
              </label>
            )}
            <span
              data-testid="velocity-readout"
              className="hardware-lcd font-mono tabular-nums text-studio-ink border border-white/[0.06] rounded-[4px] px-2 py-0.5"
            >
              {hoverVel !== null
                ? `Draw v${hoverVel}`
                : selectedNote
                  ? `Sel v${selectedNote.velocity}`
                  : `Avg v${avgVelocity}`}
            </span>
          </div>
        </div>

        {/* Synchronized Velocity Scale + Interactive Curve Canvas */}
        <div className="flex shrink-0" style={{ height: VEL_LANE_CANVAS_H }}>
          <div
            className="border-r border-white/[0.07] bg-studio-surface px-1.5 py-1 flex flex-col justify-between items-end font-mono tabular-nums text-[7.5px] text-studio-muted shrink-0 select-none"
            style={{ width: keyWidth }}
          >
            <span className="text-[#E59A3C]">127</span>
            <span>96</span>
            <span>64</span>
            <span>32</span>
            <span className="text-[#505562]">1</span>
          </div>

          <div
            ref={velScrollRef}
            onScroll={() => syncScroll('vel')}
            className="flex-1 overflow-x-auto overflow-y-hidden relative"
          >
            <canvas
              ref={velCanvasRef}
              data-testid="velocity-curve-canvas"
              onPointerDown={handleVelocityPointerDown}
              onPointerMove={handleVelocityPointerMove}
              onPointerUp={handleVelocityPointerUp}
              onPointerLeave={() => {
                if (!dragOverlay) setHoverVel(null);
              }}
              style={{ width: gridWidth, height: VEL_LANE_CANVAS_H }}
              className={`block ${
                velTool === 'stem' ? 'cursor-ns-resize' : 'cursor-crosshair'
              }`}
            />
          </div>
        </div>
      </section>
    </div>
  );
};
