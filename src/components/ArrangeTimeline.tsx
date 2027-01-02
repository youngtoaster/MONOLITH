import { visibleTransients } from '../engine/importedAudioWindow';
import { FadeEditor } from './FadeEditor';
import { drawFadeEdges } from '../utils/waveformRenderer';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  FileAudio,
  Focus,
  GripVertical,
  Layers,
  Magnet,
  Maximize,
  Minus,
  Music,
  Plus,
  RotateCcw,
  ScanLine,
  Scissors,
  Trash2,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { recordDestination } from '../engine/recordDestination';
import { engineBridge, isTauriRuntime } from '../engine/tauriBridge';
import { useDawStore } from '../store/useDawStore';
import { usePhoneLayout } from './usePhoneLayout';
import { useTrackReorder } from './useTrackReorder';
import type { SnapResolution, TimelineRegion, Track } from '../types/daw';
import { clamp, formatDb, normalizeMarqueeBox, rectsIntersect, snapBeat } from '../utils/dawMath';
import {
  getActivePluginDrag,
  getActiveSendDrag,
  setActivePluginDrag,
  setActiveSendDrag,
} from '../utils/dragTransfer';
import { resolveRegionMoves } from '../utils/timelineLayout';
import {
  clampHorizontalZoom,
  DEFAULT_HORIZONTAL_ZOOM,
  DEFAULT_VERTICAL_ZOOM,
  MAX_HORIZONTAL_ZOOM,
  MAX_VERTICAL_ZOOM,
  MIN_HORIZONTAL_ZOOM,
  MIN_VERTICAL_ZOOM,
  computeMidiRegionScaleMetrics,
  computeScaledTrackHeight,
  computeWaveformScaleMetrics,
  horizontalZoomPercent,
  verticalZoomPercent,
} from '../utils/timelineZoom';
import { drawWaveformEnvelope } from '../utils/waveformRenderer';
import { LedMeterCanvas } from './HardwareControls';

const SNAP_OPTIONS: SnapResolution[] = ['Bar', '1/2', '1/4', '1/8', '1/16', 'Off'];
const RULER_HEIGHT = 34;
const TEMPO_ROW_HEIGHT = 30;
const AUTO_LANE_HEIGHT = 36;
const AUDIO_DROP_EXTS = new Set(['wav', 'mp3', 'flac', 'ogg', 'm4a', 'aac']);

interface RegionCanvasProps {
  region: TimelineRegion;
  widthPx: number;
  heightPx: number;
  zoomPxPerBeat: number;
  verticalZoom: number;
  selected: boolean;
}

const RegionWaveformCanvas: React.FC<RegionCanvasProps> = ({
  region,
  widthPx,
  heightPx,
  zoomPxPerBeat,
  verticalZoom,
  selected,
}) => {
  const ref = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = Math.max(10, Math.round(widthPx));
    const h = Math.max(18, Math.round(heightPx));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const scaleX = Math.min(dpr, 8192 / w);
    canvas.width = Math.ceil(w * scaleX);
    canvas.height = h * dpr;
    ctx.setTransform(scaleX, 0, 0, dpr, 0, 0);

    ctx.clearRect(0, 0, w, h);

    if (region.kind === 'audio' && region.peaks && region.peaks.length > 0) {
      const wfMetrics = computeWaveformScaleMetrics(w, h, zoomPxPerBeat, verticalZoom);

      // Zoom-adaptive beat subdivision lines inside audio regions when zoomed in
      if (wfMetrics.showSubBeatGrid && region.durationBeats > 0) {
        const beatStep = zoomPxPerBeat >= 80 ? 0.5 : 1;
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.05)';
        ctx.lineWidth = 1;
        for (let b = beatStep; b < region.durationBeats; b += beatStep) {
          const bx = (b / region.durationBeats) * w;
          ctx.beginPath();
          ctx.moveTo(bx, 0);
          ctx.lineTo(bx, h);
          ctx.stroke();
        }
      }

      drawWaveformEnvelope({
        ctx,
        width: w,
        height: h,
        durationBeats: region.durationBeats,
        clipGainDb: region.clipGainDb,
        fadeInMode:region.fadeInMode,fadeOutMode:region.fadeOutMode,fadeInCurve: region.fadeInCurve, fadeOutCurve: region.fadeOutCurve,
        fadeInBeats: region.fadeInBeats,
        fadeOutBeats: region.fadeOutBeats,
        baseColor: region.color,
        fallbackPeaks: region.peaks,
        selected,
        reversed: region.reversed,
        showDbGrid: wfMetrics.showDbGuides,
        highContrastClip: true,
        verticalScale: wfMetrics.amplitudeScale,
        sampleColumns: wfMetrics.sampleColumns,
      });

      // Transient markers appear crisply when zoomed in horizontally/vertically
      if (wfMetrics.showTransientTicks && region.transients && region.transients.length > 0) {
        ctx.fillStyle = 'rgba(242, 177, 91, 0.75)';
        for (const trBeat of visibleTransients(region)) {
          const tx = (trBeat / Math.max(0.1, region.durationBeats)) * w;
          if (tx > 2 && tx < w - 2) {
            ctx.fillRect(tx - 0.5, 0, 1, 5);
          }
        }
      }

      // Take folder segment separators if comped
      if (region.takeFolder) {
        ctx.strokeStyle = 'rgba(229, 154, 60, 0.6)';
        ctx.setLineDash([2, 2]);
        for (const seg of region.takeFolder.segments) {
          if (seg.startBeat > 0) {
            const sx = (seg.startBeat / region.durationBeats) * w;
            ctx.beginPath();
            ctx.moveTo(sx, 0);
            ctx.lineTo(sx, h);
            ctx.stroke();
          }
        }
        ctx.setLineDash([]);
      }

      drawFadeEdges(ctx, region, w, h, 0, region.durationBeats);

      // Equal-power crossfade X junction marker
      if (region.crossfadeOutBeats > 0) {
        const cw = Math.min(24, (region.crossfadeOutBeats / region.durationBeats) * w);
        ctx.strokeStyle = '#38B2C4';
        ctx.lineWidth = 1.25;
        ctx.beginPath();
        ctx.moveTo(w - cw, 2);
        ctx.lineTo(w, h - 2);
        ctx.moveTo(w - cw, h - 2);
        ctx.lineTo(w, 2);
        ctx.stroke();
      }
    } else if (region.kind === 'midi' && region.midiNotes && region.midiNotes.length > 0) {
      const midiMetrics = computeMidiRegionScaleMetrics(
        region.midiNotes,
        w,
        h,
        zoomPxPerBeat,
        verticalZoom,
      );

      // Subtle pitch & beat grid when zoomed in vertically/horizontally
      if (midiMetrics.showPitchGrid) {
        const rows = Math.min(8, Math.max(3, Math.round(h / 22)));
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.045)';
        ctx.lineWidth = 1;
        for (let r = 1; r < rows; r++) {
          const gy = Math.round((r / rows) * h) + 0.5;
          ctx.beginPath();
          ctx.moveTo(0, gy);
          ctx.lineTo(w, gy);
          ctx.stroke();
        }
      }
      if (zoomPxPerBeat >= 46 && region.durationBeats > 0) {
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.05)';
        ctx.lineWidth = 1;
        for (let b = 1; b < region.durationBeats; b += 1) {
          const bx = Math.round((b / region.durationBeats) * w) + 0.5;
          ctx.beginPath();
          ctx.moveTo(bx, 0);
          ctx.lineTo(bx, h);
          ctx.stroke();
        }
      }

      const usableH = Math.max(8, h - 6);
      for (const note of region.midiNotes) {
        const nx = (note.startBeat / region.durationBeats) * w;
        const nw = Math.max(
          midiMetrics.minNoteWidthPx,
          (note.durationBeats / region.durationBeats) * w - 1,
        );
        const normPitch = (note.pitch - midiMetrics.minPitch) / midiMetrics.pitchSpan;
        const nh = midiMetrics.noteHeightPx;
        const ny = clamp(h - normPitch * usableH - nh * 0.5 - 3, 2, Math.max(2, h - nh - 2));

        const velNorm = clamp((note.velocity ?? 100) / 127, 0.35, 1);
        const alpha = midiMetrics.showVelocityShading
          ? selected
            ? 0.55 + velNorm * 0.43
            : 0.42 + velNorm * 0.48
          : selected
            ? 0.94
            : 0.82;

        ctx.fillStyle = `rgba(244, 247, 252, ${alpha.toFixed(2)})`;
        ctx.fillRect(nx, ny, nw, nh);

        if (midiMetrics.showNoteOutlines && nw >= 6 && nh >= 4) {
          ctx.strokeStyle = selected ? 'rgba(229, 154, 60, 0.72)' : 'rgba(12, 14, 18, 0.55)';
          ctx.lineWidth = 0.85;
          ctx.strokeRect(nx + 0.4, ny + 0.4, nw - 0.8, nh - 0.8);
        }
      }
    }
  }, [region, widthPx, heightPx, zoomPxPerBeat, verticalZoom, selected]);

  return (
    <canvas
      ref={ref}
      className="block w-full h-full pointer-events-none"
      style={{ width: widthPx, height: heightPx }}
      aria-hidden="true"
    />
  );
};

interface LiveRecordingClipOverlayProps {
  startBeat: number;
  heightPx: number;
  zoomPxPerBeat: number;
  trackName: string;
}

const LiveRecordingClipOverlay: React.FC<LiveRecordingClipOverlayProps> = ({
  startBeat,
  heightPx,
  zoomPxPerBeat,
  trackName,
}) => {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const badgeRef = useRef<HTMLSpanElement | null>(null);
  const metaRef = useRef<HTMLSpanElement | null>(null);
  const peaksRef = useRef<Array<{ beatOffset: number; peak: number }>>([]);
  const lastSampledBeatRef = useRef<number>(-1);

  useEffect(() => {
    peaksRef.current = [];
    lastSampledBeatRef.current = -1;

    const unsub = engineBridge.subscribe((frame) => {
      const box = boxRef.current;
      const canvas = canvasRef.current;
      if (!box || !canvas) return;

      const isCountIn = frame.isCountingIn;
      const totalCi = Math.max(1, Math.round(frame.countInTotalBeats || 4));
      const leftCi = Math.max(0, frame.countInBeatsLeft || 0);
      const currentCiBeat = Math.min(totalCi, Math.max(1, Math.floor(totalCi - leftCi) + 1));

      if (isCountIn) {
        box.style.width = `${Math.max(168, zoomPxPerBeat * 2.2)}px`;
        box.style.borderColor = 'rgba(229, 154, 60, 0.9)';
        box.style.backgroundColor = 'rgba(229, 154, 60, 0.14)';
        if (badgeRef.current) {
          badgeRef.current.textContent = `COUNT-IN ${currentCiBeat}/${totalCi}`;
          badgeRef.current.style.color = '#FCE1B6';
        }
        if (metaRef.current) {
          const inDb = frame.inputPeak > 1e-4 ? `${Math.round(20 * Math.log10(frame.inputPeak))} dB` : 'READY';
          metaRef.current.textContent = inDb;
        }
      } else {
        const beatOffset = Math.max(0.05, frame.playheadBeats - startBeat);
        const widthPx = Math.max(96, beatOffset * zoomPxPerBeat);
        box.style.width = `${widthPx}px`;
        box.style.borderColor = 'rgba(240, 82, 82, 0.92)';
        box.style.backgroundColor = 'rgba(214, 69, 80, 0.18)';

        if (beatOffset - lastSampledBeatRef.current >= 0.025 || peaksRef.current.length === 0) {
          peaksRef.current.push({ beatOffset, peak: Math.max(0.015, Math.min(1, frame.inputPeak)) });
          if (peaksRef.current.length > 4000) {
            peaksRef.current = peaksRef.current.filter((_, idx) => idx % 2 === 0);
          }
          lastSampledBeatRef.current = beatOffset;
        }

        if (badgeRef.current) {
          badgeRef.current.textContent = `REC · ${trackName}`;
          badgeRef.current.style.color = '#FFE2E5';
        }
        if (metaRef.current) {
          const secs = Math.max(0, frame.recordedSeconds);
          const inDb = frame.inputPeak > 1e-4 ? `${Math.round(20 * Math.log10(frame.inputPeak))} dB` : 'SILENT';
          metaRef.current.textContent = `${secs.toFixed(1)}s · ${inDb}`;
        }
      }

      const cssW = Math.max(40, Math.round(box.clientWidth - 2));
      const cssH = Math.max(18, Math.round(heightPx - 28));
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      if (canvas.width !== Math.floor(cssW * dpr) || canvas.height !== Math.floor(cssH * dpr)) {
        canvas.width = Math.floor(cssW * dpr);
        canvas.height = Math.floor(cssH * dpr);
      }
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, cssW, cssH);

      const midY = cssH / 2;
      ctx.strokeStyle = 'rgba(255,255,255,0.12)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, midY);
      ctx.lineTo(cssW, midY);
      ctx.stroke();

      if (isCountIn) {
        const pipW = Math.max(12, Math.floor((cssW - 16 - (totalCi - 1) * 6) / totalCi));
        for (let i = 0; i < totalCi; i++) {
          const active = i + 1 === currentCiBeat;
          const passed = i + 1 < currentCiBeat;
          ctx.fillStyle = active
            ? '#F59E0B'
            : passed
              ? 'rgba(229, 154, 60, 0.45)'
              : 'rgba(255, 255, 255, 0.14)';
          ctx.fillRect(8 + i * (pipW + 6), Math.max(4, midY - 5), pipW, 10);
        }
        return;
      }

      const pts = peaksRef.current;
      const spanBeats = Math.max(0.25, frame.playheadBeats - startBeat);
      ctx.fillStyle = 'rgba(255, 118, 128, 0.92)';
      const maxAmp = Math.max(3, midY - 2);
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        const x = (p.beatOffset / spanBeats) * cssW;
        const nextX = i + 1 < pts.length ? (pts[i + 1].beatOffset / spanBeats) * cssW : cssW;
        const barW = Math.max(1.5, nextX - x - 0.5);
        const amp = Math.max(1.5, Math.pow(p.peak, 0.65) * maxAmp);
        ctx.fillRect(x, midY - amp, barW, amp * 2);
      }
    });
    return unsub;
  }, [startBeat, heightPx, zoomPxPerBeat, trackName]);

  return (
    <div
      ref={boxRef}
      data-keep-dark="true"
      data-testid="live-recording-clip"
      style={{
        left: startBeat * zoomPxPerBeat,
        width: 120,
        top: 4,
        height: heightPx - 8,
      }}
      className="absolute rounded-[5px] border border-[#F05252] bg-[#D64550]/20 overflow-hidden flex flex-col pointer-events-none z-20 shadow-[0_0_20px_rgba(214,69,80,0.35)]"
    >
      <div className="h-[19px] px-2 flex items-center justify-between gap-1.5 bg-[#B92E3A]/90 shrink-0">
        <span ref={badgeRef} className="text-[9.5px] font-bold tracking-wide text-white truncate">
          REC · {trackName}
        </span>
        <span ref={metaRef} className="font-mono tabular-nums text-[8.5px] text-white/95 shrink-0">
          0.0s
        </span>
      </div>
      <div className="flex-1 min-h-0 relative bg-[#0B0C0F]/55">
        <canvas ref={canvasRef} className="block w-full h-full" aria-hidden="true" />
      </div>
    </div>
  );
};

export const ArrangeTimeline: React.FC = () => {
  const tracks = useDawStore((s) => s.tracks);
  const regions = useDawStore((s) => s.regions);
  const selectedTrackId = useDawStore((s) => s.selectedTrackId);
  const selectedTrackIds = useDawStore((s) => s.selectedTrackIds);
  const selectedRegionId = useDawStore((s) => s.selectedRegionId);
  const selectedRegionIds = useDawStore((s) => s.selectedRegionIds);
  const snap = useDawStore((s) => s.snap);
  const zoomPxPerBeat = useDawStore((s) => s.zoomPxPerBeat);
  const verticalZoom = useDawStore((s) => s.verticalZoom);
  const preferredTrackHeaderWidth = useDawStore((s) => s.trackHeaderWidthPx);
  const phoneLayout = usePhoneLayout();
  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1280,
  );
  const [compactTouch, setCompactTouch] = useState(() =>
    typeof window !== 'undefined' && (window.innerWidth <= 520
      || window.matchMedia('(pointer: coarse) and (max-width: 520px)').matches),
  );
  useEffect(() => {
    const media = window.matchMedia('(pointer: coarse) and (max-width: 520px)');
    const onChange = () => {
      setViewportWidth(window.innerWidth);
      setCompactTouch(window.innerWidth <= 520 || media.matches);
    };
    onChange();
    media.addEventListener('change', onChange);
    window.addEventListener('resize', onChange);
    return () => {
      media.removeEventListener('change', onChange);
      window.removeEventListener('resize', onChange);
    };
  }, []);
  // Use the same width for drawing, scrolling and hit testing. Don't change
  // the stored desktop/inner-screen width when the device folds.
  const trackHeaderWidthPx = phoneLayout === 'phone'
    ? (viewportWidth <= 360 ? 196 : 204)
    : phoneLayout === 'inner'
      ? 196
      : compactTouch ? 180 : preferredTrackHeaderWidth;
  const totalBars = useDawStore((s) => s.totalBars);
  const timeSigNum = useDawStore((s) => s.timeSigNum);
  const timeSigDen = useDawStore((s) => s.timeSigDen);
  const bpm = useDawStore((s) => s.bpm);
  const keyRoot = useDawStore((s) => s.keyRoot);
  const keyScale = useDawStore((s) => s.keyScale);
  const sections = useDawStore(s => s.notebook.sections);
  const loopEnabled = useDawStore((s) => s.loopEnabled);
  const loopStartBeat = useDawStore((s) => s.loopStartBeat);
  const loopEndBeat = useDawStore((s) => s.loopEndBeat);
  const showTempoTrack = useDawStore((s) => s.showTempoTrack);
  const isPlaying = useDawStore((s) => s.isPlaying);
  const isRecording = useDawStore((s) => s.isRecording);
  const activeRecordTrackId = useDawStore((s) => s.activeRecordTrackId);
  const activeRecordBeatStart = useDawStore((s) => s.activeRecordBeatStart);
  const recordTarget = useDawStore(recordDestination);
  const collabStatus = useDawStore((s) => s.collabStatus);
  const collabSelfPeerId = useDawStore((s) => s.collabSelfPeerId);
  const collabPeers = useDawStore((s) => s.collabPeers);
  const collabMultiplayerView = useDawStore((s) => s.collabMultiplayerView);

  const selectTrack = useDawStore((s) => s.selectTrack);
  const clearTrackSelection = useDawStore((s) => s.clearTrackSelection);
  const deleteSelectedTracks = useDawStore((s) => s.deleteSelectedTracks);
  const selectRegion = useDawStore((s) => s.selectRegion);
  const setSelectedRegions = useDawStore((s) => s.setSelectedRegions);
  const setSnap = useDawStore((s) => s.setSnap);
  const setZoom = useDawStore((s) => s.setZoom);
  const setVerticalZoom = useDawStore((s) => s.setVerticalZoom);
  const resetTimelineZoom = useDawStore((s) => s.resetTimelineZoom);
  const sendCollabCursor = useDawStore((s) => s.sendCollabCursor);
  const setTrackHeaderWidth = useDawStore((s) => s.setTrackHeaderWidth);
  const setBpm = useDawStore((s) => s.setBpm);
  const setTimeSignature = useDawStore((s) => s.setTimeSignature);
  const addTrack = useDawStore((s) => s.addTrack);
  const deleteTrack = useDawStore((s) => s.deleteTrack);
  const updateTrack = useDawStore((s) => s.updateTrack);
  const setTrackFaderLinked = useDawStore((s) => s.setTrackFaderLinked);
  const toggleTrackMuteLinked = useDawStore((s) => s.toggleTrackMuteLinked);
  const toggleTrackSolo = useDawStore((s) => s.toggleTrackSolo);
  const toggleTrackAutomationVisible = useDawStore((s) => s.toggleTrackAutomationVisible);
  const upsertAutomationPoint = useDawStore((s) => s.upsertAutomationPoint);
  const removeAutomationPoint = useDawStore((s) => s.removeAutomationPoint);
  const seekToBeat = useDawStore((s) => s.seekToBeat);
  const togglePlay = useDawStore((s) => s.togglePlay);
  const setLoopRange = useDawStore((s) => s.setLoopRange);
  const createRegionOnTrack = useDawStore((s) => s.createRegionOnTrack);
  const importLocalAudioToTrack = useDawStore((s) => s.importLocalAudioToTrack);
  const moveSelectedRegions = useDawStore((s) => s.moveSelectedRegions);
  const trimRegionEdge = useDawStore((s) => s.trimRegionEdge);
  const updateRegion = useDawStore((s) => s.updateRegion);
  const splitRegionAtBeat = useDawStore((s) => s.splitRegionAtBeat);
  const duplicateRegion = useDawStore((s) => s.duplicateRegion);
  const duplicateSelectedRegions = useDawStore((s) => s.duplicateSelectedRegions);
  const deleteRegion = useDawStore((s) => s.deleteRegion);
  const deleteSelectedRegions = useDawStore((s) => s.deleteSelectedRegions);
  const openFindBpmForRegion = useDawStore((s) => s.openFindBpmForRegion);
  const setActiveEditorTab = useDawStore((s) => s.setActiveEditorTab);

  const [addTrackOpen, setAddTrackOpen] = useState(false);
  const [editingTrackId, setEditingTrackId] = useState<string | null>(null);
  const [editingTrackName, setEditingTrackName] = useState('');
  const [marqueeBox, setMarqueeBox] = useState<{
    left: number;
    top: number;
    width: number;
    height: number;
  } | null>(null);
  const [fadeTool, setFadeTool] = useState(false);
  const curveDrag = useRef<{ y: number; curve: number } | null>(null);
  const [deleteRequest, setDeleteRequest] = useState<{
    ids: string[]; tracks: Track[]; bundleDir: string | null;
  } | null>(null);
  const deleteIds = deleteRequest?.ids ?? [];
  const deleteDialog = useRef<HTMLDialogElement>(null);
  const [fadeIds,setFadeIds] = useState<string[]>([]);
  const menuRef=useRef<HTMLDivElement>(null);
  const [fadeSide,setFadeSide]=useState<'in'|'out'>();
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    regionId?: string;
    trackId: string;
    clickBeat: number;
    edge?: 'in'|'out';
  } | null>(null);

  const arrangeRef = useRef<HTMLElement>(null);
  const clipboard = useDawStore(s => s.regionClipboard);
  const bundle = useDawStore(s => s.currentBundleDir);
  const addMenuRef = useRef<HTMLDivElement | null>(null);
  interface RegionDrag {
    mode: 'move' | 'trim-right' | 'trim-left' | 'fade-in' | 'fade-out';
    pointerId: number;
    pointer?: { clientX: number; clientY: number; altKey: boolean; shiftKey: boolean };
    scrollFrame?: number;
    regionId: string;
    startX: number;
    startY: number;
    startScrollLeft: number;
    moved: boolean;
    copy: boolean;
    toggleOnClick: boolean;
    seekEligible: boolean;
    removeFade?: 'in' | 'out';
    origStart: number;
    origDur: number;
    origFade: number;
    draw?: {side: 'in'|'out'; localBeat: number; curve?: number; neighbor?: TimelineRegion};
    origins: TimelineRegion[];
  }
  const dragStateRef = useRef<RegionDrag | null>(null);
  const [regionPreview, setRegionPreview] = useState<Array<ReturnType<typeof resolveRegionMoves>[number] & { copy?: boolean }> | null>(null);
  const [trackPluginDrop, setTrackPluginDrop] = useState<{ trackId: string; label: string; copy: boolean } | null>(null);
  const cancelRegionDrag = () => {
    const frame = dragStateRef.current?.scrollFrame;
    if (frame !== undefined) cancelAnimationFrame(frame);
    dragStateRef.current = null;
    setRegionPreview(null);
  };
  const cancelCapturedRegion = (e: React.PointerEvent) => {
    if (dragStateRef.current?.pointerId === e.pointerId) cancelRegionDrag();
  };
  useEffect(() => {
    window.addEventListener('blur', cancelRegionDrag);
    return () => {
      window.removeEventListener('blur', cancelRegionDrag);
      cancelRegionDrag();
    };
  }, []);

  const autoDragRef = useRef<{ trackId: string; rect: DOMRect } | null>(null);
  const loopDragRef = useRef<{ edge: 'start' | 'end' | 'draw' | 'move'; anchor: number; moved: boolean; origStart: number; origEnd: number } | null>(
    null,
  );
  const rulerScrubRef = useRef<DOMRect | null>(null);
  const colResizeRef = useRef<{ startX: number; startW: number } | null>(null);
  const rowResizeRef = useRef<{ trackId: string; startY: number; startH: number } | null>(null);
  const laneDownRef = useRef<{ trackId: string; x: number; y: number } | null>(null);

  const playheadLineRef = useRef<HTMLDivElement | null>(null);
  const rulerPlayheadCapRef = useRef<HTMLDivElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const timelineLanesRef = useRef<HTMLDivElement | null>(null);
  const { trackDrop, draggingTrackId, trackDragHandlers } = useTrackReorder(
    scrollContainerRef, timelineLanesRef, RULER_HEIGHT + (showTempoTrack ? TEMPO_ROW_HEIGHT : 0),
  );

  const sourceBeats = useDawStore(s => s.sourceBeats);
  const infoRegionId = useDawStore(s => s.beatInfoRegionId);
  const inspectorOpen = useDawStore(s => s.inspectorOpen);
  const youtubeRegions = useMemo(() => {
    const ids = new Set(sourceBeats.filter(b => b.youtubeUrl).map(b => b.id));
    const result = new Map<string, TimelineRegion>();
    for (const r of regions) {
      if (r.sourceBeatId && ids.has(r.sourceBeatId) && (!result.has(r.trackId) || r.id === selectedRegionId)) result.set(r.trackId, r);
    }
    return result;
  }, [regions, sourceBeats, selectedRegionId]);
  const arrangeTracks = tracks.filter((t) => t.kind === 'audio' || t.kind === 'midi');
  const anyTrackSolo = tracks.some((t) => t.solo);
  const totalBeats = totalBars * timeSigNum;
  const barWidth = timeSigNum * zoomPxPerBeat;
  const rulerStride = 2 ** Math.max(0, Math.ceil(Math.log2(Math.max(32 / barWidth, totalBars / 4096))));
  const [follow, setFollow] = useState(() => localStorage.getItem('monolith.followPlayhead') !== 'off');
  const timelineWidth = Math.max(920, totalBeats * zoomPxPerBeat);
  const selectedRegion = regions.find((r) => r.id === selectedRegionId) ?? null;

  // Map each arrange track to its vertical offset and zoom-scaled height for layout + multiplayer cursor alignment
  const trackRowLayout = useMemo(() => {
    const map = new Map<string, { top: number; height: number; totalRowHeight: number }>();
    let y = 0;
    for (const trk of arrangeTracks) {
      const scaled = computeScaledTrackHeight(trk.heightPx, verticalZoom);
      const phoneMinTrack = viewportWidth > 0 && window.innerHeight <= 520 ? 90 : 120;
      const h = phoneLayout === 'desktop' ? scaled : Math.max(scaled, phoneMinTrack);
      const totalRowHeight = h + (trk.showAutomation ? AUTO_LANE_HEIGHT : 0);
      map.set(trk.id, { top: y, height: h, totalRowHeight });
      y += totalRowHeight;
    }
    return map;
  }, [arrangeTracks, verticalZoom, phoneLayout, viewportWidth]);

  const remoteTimelinePeers = useMemo(() => {
    if (collabStatus !== 'connected' || !collabMultiplayerView) return [];
    return collabPeers.filter(
      (p) =>
        p.id !== collabSelfPeerId &&
        p.cursor &&
        p.cursor.viewArea === 'timeline' &&
        typeof p.cursor.timelineBeat === 'number',
    );
  }, [collabPeers, collabSelfPeerId, collabStatus, collabMultiplayerView]);

  // Keep playhead line & ruler cap synced at 60fps and immediately upon zoom change
  useEffect(() => {
    const applyPos = (beats: number) => {
      const x = beats * zoomPxPerBeat;
      const tx = `translate3d(${x.toFixed(1)}px, 0, 0)`;
      if (playheadLineRef.current) playheadLineRef.current.style.transform = tx;
      if (rulerPlayheadCapRef.current) rulerPlayheadCapRef.current.style.transform = tx;
    };
    applyPos(engineBridge.getLatestFrame().playheadBeats);
    const unsub = engineBridge.subscribe((frame) => {
      applyPos(frame.playheadBeats);
      const viewport = scrollContainerRef.current;
      if (viewport && follow && frame.isPlaying && !dragStateRef.current?.moved) {
        const visibleWidth = viewport.clientWidth - trackHeaderWidthPx;
        const x = frame.playheadBeats * zoomPxPerBeat;
        if (visibleWidth > 0 && (x < viewport.scrollLeft || x > viewport.scrollLeft + visibleWidth * .94)) {
          viewport.scrollLeft = Math.max(0, x - visibleWidth * .12);
        }
      }
    });
    return unsub;
  }, [zoomPxPerBeat, follow, trackHeaderWidthPx]);

  // Close Add Track menu on click-outside or Escape
  useEffect(() => {
    if (!addTrackOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (addMenuRef.current && !addMenuRef.current.contains(e.target as Node)) {
        setAddTrackOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setAddTrackOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [addTrackOpen]);

  // Close region context menu on click-outside or Escape
  useEffect(() => {
    if (!contextMenu) return;
    const menu=menuRef.current;
    if (!menu) return;
    menu.showPopover();
    const rect=menu.getBoundingClientRect();
    menu.style.top=Math.max(4,Math.min(contextMenu.y,window.innerHeight-rect.height-4))+'px';
    menu.focus({preventScroll:true});
    const outside=(event:PointerEvent)=>{if(!event.composedPath().includes(menu)) setContextMenu(null);};
    const close=()=>setContextMenu(null);
    document.addEventListener('pointerdown',outside,true);
    window.addEventListener('blur',close);
    window.addEventListener('resize',close);
    return ()=>{
      document.removeEventListener('pointerdown',outside,true);
      window.removeEventListener('blur',close);
      window.removeEventListener('resize',close);
      if (menu.matches(':popover-open')) menu.hidePopover();
    };
  }, [contextMenu]);

  // Native Tauri OS file drag-and-drop for vocal stems & beats
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let unlisten: (() => void) | null = null;
    let mounted = true;
    void import('@tauri-apps/api/webview')
      .then(({ getCurrentWebview }) =>
        getCurrentWebview().onDragDropEvent((ev) => {
          if (!mounted || ev.payload.type !== 'drop') return;
          const audioPaths = ev.payload.paths.filter((p) => {
            const ext = p.split('.').pop()?.toLowerCase() ?? '';
            return AUDIO_DROP_EXTS.has(ext);
          });
          if (audioPaths.length > 0) {
            const beat = Math.max(0, engineBridge.getLatestFrame().playheadBeats);
            void useDawStore.getState().importLocalAudioToTrack(undefined, beat, audioPaths);
          }
        }),
      )
      .then((fn) => {
        if (mounted) unlisten = fn;
        else fn();
      })
      .catch(() => {
        // Ignore if webview drag listener unsupported in environment
      });
    return () => {
      mounted = false;
      unlisten?.();
    };
  }, []);

  const resolveOutputBusLabel = (outputBusId: string): string => {
    if (outputBusId === 'master') return 'St Out';
    const bus = tracks.find((t) => t.id === outputBusId);
    return bus ? bus.name : 'St Out';
  };

  const handleAddTrackChoice = (kind: 'audio' | 'midi' | 'aux' | 'vca') => {
    addTrack(kind);
    setAddTrackOpen(false);
    if (kind === 'audio' || kind === 'midi') {
      requestAnimationFrame(() => {
        if (scrollContainerRef.current) {
          scrollContainerRef.current.scrollTo({
            top: scrollContainerRef.current.scrollHeight,
            behavior: 'smooth',
          });
        }
      });
    }
  };

  const commitTrackRename = (trackId: string) => {
    const trimmed = editingTrackName.trim();
    if (trimmed) {
      updateTrack(trackId, { name: trimmed });
    }
    setEditingTrackId(null);
  };

  const handleRegionPointerDown = (
    e: React.PointerEvent,
    region: TimelineRegion,
    mode: 'move' | 'trim-right' | 'trim-left' | 'fade-in' | 'fade-out',
  ) => {
    if (e.button !== 0 || !e.isPrimary || dragStateRef.current) return;
    e.stopPropagation();
    e.preventDefault();
    arrangeRef.current?.focus({ preventScroll: true });
    const clip = (e.currentTarget as HTMLElement).closest<HTMLElement>('[data-region-id]');
    const drawing = region.kind === 'audio' && (fadeTool || (e.ctrlKey && e.shiftKey));
    let draw: RegionDrag['draw'];
    let removeFade: 'in' | 'out' | undefined;
    if (clip && region.kind === 'audio' && (drawing || e.altKey)) {
      const localBeat = clamp((e.clientX - clip.getBoundingClientRect().left) / zoomPxPerBeat, 0, region.durationBeats);
      const existing = localBeat < region.fadeInBeats ? 'in' :
        localBeat > region.durationBeats - region.fadeOutBeats ? 'out' : undefined;
      const side = mode === 'fade-in' ? 'in' : mode === 'fade-out' ? 'out' :
        existing ?? (localBeat <= region.durationBeats / 2 ? 'in' : 'out');
      if (e.altKey && (existing || mode.startsWith('fade-'))) {
        if (mode !== 'move') {
          updateRegion(region.id, side === 'in' ? {fadeInBeats:0} : {fadeOutBeats:0,crossfadeOutBeats:0});
          return;
        }
        // Wait for a click, since Alt-drag also bypasses the grid inside a fade.
        removeFade = side;
      }
      if (drawing && !removeFade && !mode.startsWith('fade-')) {
        const boundary = side === 'in' ? region.startBeat : region.startBeat + region.durationBeats;
        const neighbor = regions.find(r => r.id !== region.id && r.trackId === region.trackId && r.kind === 'audio' &&
          Math.abs((side === 'in' ? r.startBeat + r.durationBeats : r.startBeat) - boundary) < 0.0001);
        draw = {side, localBeat, neighbor, curve: existing ? (side === 'in' ? region.fadeInCurve : region.fadeOutCurve) : undefined};
        mode = side === 'in' ? 'fade-in' : 'fade-out';
      }
    }
    if (mode === 'move' && (e.ctrlKey || e.metaKey)) {
      selectRegion(region.id, { toggle: true });
      return;
    }

    const shiftOrigin = mode === 'move' && e.shiftKey;
    const inMultiGroup =
      mode === 'move' && selectedRegionIds.length > 1 && selectedRegionIds.includes(region.id);
    if (!inMultiGroup && !shiftOrigin) {
      selectRegion(region.id);
    }

    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const relY = e.clientY - rect.top;
    // Clicking waveform body below the 19px clip title bar (or Alt+Click) seeks playhead cleanly on release if not dragged
    const seekEligible = mode === 'move' && (relY >= 19 || e.altKey) && !shiftOrigin;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    dragStateRef.current = {
      mode,
      pointerId: e.pointerId,
      regionId: region.id,
      startX: e.clientX,
      startY: e.clientY,
      startScrollLeft: scrollContainerRef.current?.scrollLeft ?? 0,
      moved: false,
      copy: shiftOrigin,
      toggleOnClick: shiftOrigin,
      seekEligible,
      removeFade,
      origStart: region.startBeat,
      origDur: region.durationBeats,
      draw,
      origFade: mode === 'fade-in' ? region.fadeInBeats : region.fadeOutBeats,
      origins: (inMultiGroup || (shiftOrigin && selectedRegionIds.length > 1 && selectedRegionIds.includes(region.id)))
        ? regions.filter(r => selectedRegionIds.includes(r.id))
        : [region],
    };
  };

  const findTrackIdAtPoint = (clientX: number, clientY: number): string | null => {
    const lanes = timelineLanesRef.current;
    if (!lanes) return null;
    const hit = document.elementFromPoint(clientX, clientY);
    const lane = hit?.closest<HTMLElement>('[data-region-lane]');
    if (lane && lanes.contains(lane)) return lane.dataset.regionLane ?? null;
    const row = hit?.closest<HTMLElement>('[data-reorder-track]');
    if (row && lanes.contains(row)) return row.dataset.reorderTrack ?? null;
    const lanesRect = lanes.getBoundingClientRect();
    if (clientY < lanesRect.top - 16 || clientY > lanesRect.bottom + 16) return null;
    const rows = Array.from(lanes.querySelectorAll<HTMLElement>('[data-reorder-track]'));
    for (const r of rows) {
      const box = r.getBoundingClientRect();
      if (clientY >= box.top && clientY <= box.bottom) return r.dataset.reorderTrack ?? null;
    }
    if (rows.length > 0 && clientY >= lanesRect.top - 16 && clientY < rows[0].getBoundingClientRect().top) {
      return rows[0].dataset.reorderTrack ?? null;
    }
    if (rows.length > 0 && clientY > rows[rows.length - 1].getBoundingClientRect().bottom && clientY <= lanesRect.bottom + 16) {
      return rows[rows.length - 1].dataset.reorderTrack ?? null;
    }
    return null;
  };

  const regionDrop = (d: RegionDrag, e: NonNullable<RegionDrag['pointer']>) => {
    // Capture keeps events on the original clip. Hit-test the lane or row
    // independently, including automation strips and row edges across tracks.
    const destTrackId = findTrackIdAtPoint(e.clientX, e.clientY);
    if (!destTrackId) return [];
    const source = d.origins.find(r => r.id === d.regionId)!;
    const from = arrangeTracks.findIndex(t => t.id === source.trackId);
    const to = arrangeTracks.findIndex(t => t.id === destTrackId);
    if (from < 0 || to < 0) return [];
    const dx = e.clientX - d.startX + (scrollContainerRef.current?.scrollLeft ?? 0) - d.startScrollLeft;
    const raw = d.origStart + dx / zoomPxPerBeat;
    // A vertical lane change must preserve an off-grid recording's exact time.
    const free = e.altKey || snap === 'Off';
    const desired = Math.abs(dx) < 4 && !free ? d.origStart : free ? raw : snapBeat(raw, snap, timeSigNum);
    const delta = Math.max(desired - d.origStart, -Math.min(...d.origins.map(r => r.startBeat)));
    const copyMode = d.copy || e.shiftKey;
    const moves = [];
    for (const r of d.origins) {
      const row = arrangeTracks.findIndex(t => t.id === r.trackId);
      const dest = arrangeTracks[row + to - from];
      if (row < 0 || !dest) return [];
      moves.push({ regionId: r.id, startBeat: r.startBeat + delta, trackId: dest.id });
    }
    const pool = copyMode
      ? regions.filter((r) => !d.origins.some((o) => o.id === r.id))
      : regions;
    const resolved = resolveRegionMoves(
      copyMode ? regions : pool,
      arrangeTracks,
      moves,
    );
    return resolved.map((item) => ({ ...item, copy: copyMode }));
  };

  // Re-test on scroll as well as pointer movement. A stationary finger at
  // either edge can then reach a later bar or another page of tracks.
  const previewRegionMove = () => {
    const d = dragStateRef.current;
    const scroll = scrollContainerRef.current;
    if (!d?.pointer || !scroll) return;
    setRegionPreview(regionDrop(d, d.pointer));
    if (d.scrollFrame !== undefined) cancelAnimationFrame(d.scrollFrame);
    const bounds = scroll.getBoundingClientRect();
    const x = d.pointer.clientX - bounds.left;
    const y = d.pointer.clientY - bounds.top;
    const top = RULER_HEIGHT + (showTempoTrack ? TEMPO_ROW_HEIGHT : 0);
    if (x < trackHeaderWidthPx || x > scroll.clientWidth || y < top || y > scroll.clientHeight) return;
    const dx = x < trackHeaderWidthPx + 18 ? -10 : x > scroll.clientWidth - 18 ? 10 : 0;
    const dy = y < top + 18 ? -8 : y > scroll.clientHeight - 18 ? 8 : 0;
    if (dx || dy) d.scrollFrame = requestAnimationFrame(() => {
      d.scrollFrame = undefined;
      // Keep the preview's own overflow from extending the scroll range.
      if (dx) scroll.scrollLeft = Math.min(scroll.scrollLeft + dx, trackHeaderWidthPx + timelineWidth - scroll.clientWidth);
      if (dy) scroll.scrollTop += dy;
    });
  };

  const updateSnapBypass = (e: React.KeyboardEvent) => {
    const pointer = dragStateRef.current?.pointer;
    if (!pointer) return;
    if (e.key === 'Alt') {
      pointer.altKey = e.altKey;
      previewRegionMove();
    } else if (e.key === 'Shift') {
      pointer.shiftKey = e.shiftKey;
      previewRegionMove();
    }
  };

  const handleRegionPointerMove = (e: React.PointerEvent) => {
    const d = dragStateRef.current;
    if (!d || e.pointerId !== d.pointerId) return;
    if (!d.moved && Math.hypot(e.clientX - d.startX, e.clientY - d.startY) >= 4) {
      d.moved = true;
    }
    if (!d.moved && d.mode === 'move') return;
    const deltaBeats = (e.clientX - d.startX) / zoomPxPerBeat;
    if (d.draw) {
      if (!d.moved) return;
      const {side, localBeat, curve, neighbor} = d.draw;
      const at = localBeat + deltaBeats;
      if (neighbor && (side === 'in' ? at < 0 : at > d.origDur)) return;
      if (curve !== undefined) {
        updateRegion(d.regionId, {[side === 'in' ? 'fadeInCurve' : 'fadeOutCurve']:
          clamp(curve + (e.clientY - d.startY) / 48, -1, 1)});
      } else {
        updateRegion(d.regionId, {[side === 'in' ? 'fadeInBeats' : 'fadeOutBeats']:
          clamp(side === 'in' ? at : d.origDur - at, 0, d.origDur)});
      }
      return;
    }
    if (d.mode === 'move') {
      d.pointer = { clientX: e.clientX, clientY: e.clientY, altKey: e.altKey, shiftKey: e.shiftKey };
      previewRegionMove();
    } else if (d.mode === 'trim-right') {
      const nextEnd = snapBeat(Math.max(d.origStart + 0.5, d.origStart + d.origDur + deltaBeats), snap, timeSigNum);
      trimRegionEdge(d.regionId, 'right', nextEnd);
    } else if (d.mode === 'trim-left') {
      const nextStart = snapBeat(
        clamp(d.origStart + deltaBeats, 0, d.origStart + d.origDur - 0.5),
        snap,
        timeSigNum,
      );
      trimRegionEdge(d.regionId, 'left', nextStart);
    } else if (d.mode === 'fade-in') {
      const nextFade = Math.round(clamp(d.origFade + deltaBeats, 0, d.origDur) * 100) / 100;
      updateRegion(d.regionId, { fadeInBeats: nextFade });
    } else if (d.mode === 'fade-out') {
      const nextFade = Math.round(clamp(d.origFade - deltaBeats, 0, d.origDur) * 100) / 100;
      updateRegion(d.regionId, { fadeOutBeats: nextFade });
    }
  };

  const handleRegionPointerUp = (e: React.PointerEvent, region: TimelineRegion) => {
    const d = dragStateRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    e.stopPropagation();
    cancelRegionDrag();
    if (d.mode === 'move' && (d.moved || Math.hypot(e.clientX - d.startX, e.clientY - d.startY) >= 4)) {
      const copyMode = d.copy || e.shiftKey;
      // Read release coordinates directly. There may be no final pointermove.
      const drop = regionDrop(d, { clientX: e.clientX, clientY: e.clientY, altKey: e.altKey, shiftKey: copyMode });
      if (drop.length > 0) {
        const payload = drop.map(({ region, startBeat, trackId }) => ({ regionId: region.id, startBeat, trackId }));
        if (copyMode) {
          useDawStore.getState().copySelectedRegionsToMoves(payload);
        } else {
          moveSelectedRegions(payload);
        }
      } else {
        const destTrackId = findTrackIdAtPoint(e.clientX, e.clientY);
        const destTrack = destTrackId ? arrangeTracks.find((t) => t.id === destTrackId) : undefined;
        if (destTrack && destTrack.kind !== region.kind) {
          useDawStore.getState().showToast(
            region.kind === 'audio'
              ? `Audio clips drop onto Audio tracks (${destTrack.name} is MIDI)`
              : `MIDI clips drop onto MIDI tracks (${destTrack.name} is Audio)`,
          );
        }
      }
      return;
    }
    if (d.moved && d.draw?.neighbor) {
      const {side, localBeat, neighbor} = d.draw;
      const delta = (e.clientX - d.startX) / zoomPxPerBeat;
      const at = localBeat + delta;
      if (side === 'in' ? at < 0 : at > d.origDur) {
        useDawStore.getState().crossfadeClips(side === 'in' ? neighbor.id : region.id,
          side === 'in' ? region.id : neighbor.id, Math.min(Math.abs(delta), neighbor.durationBeats, d.origDur), true);
      }
    }
    if (d.moved) return;
    if (d.toggleOnClick) {
      selectRegion(region.id, { toggle: true });
      return;
    }
    if (d.removeFade) {
      updateRegion(region.id, d.removeFade === 'in' ? {fadeInBeats:0} : {fadeOutBeats:0,crossfadeOutBeats:0});
      return;
    }
    if (d.origins.length > 1) {
      selectRegion(region.id);
    }
    if (!d.seekEligible) return;
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const localX = clamp(e.clientX - rect.left, 0, rect.width);
    const beat = snapBeat(region.startBeat + localX / zoomPxPerBeat, snap, timeSigNum);
    seekToBeat(beat);
  };

  const seekFromClientX = (rect: DOMRect, clientX: number) => {
    const x = clamp(clientX - rect.left, 0, timelineWidth);
    const beat = snapBeat(x / zoomPxPerBeat, snap, timeSigNum);
    seekToBeat(beat);
  };

  const handleRulerPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    e.currentTarget.setPointerCapture(e.pointerId);
    rulerScrubRef.current = rect;
    seekFromClientX(rect, e.clientX);
  };

  const handleRulerPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!rulerScrubRef.current) return;
    seekFromClientX(rulerScrubRef.current, e.clientX);
  };

  const handleRulerPointerUp = () => {
    rulerScrubRef.current = null;
  };

  const handleColResizeDown = (e: React.PointerEvent) => {
    if (compactTouch) return;
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    colResizeRef.current = { startX: e.clientX, startW: trackHeaderWidthPx };
  };

  const handleColResizeMove = (e: React.PointerEvent) => {
    const d = colResizeRef.current;
    if (!d) return;
    e.stopPropagation();
    setTrackHeaderWidth(d.startW + (e.clientX - d.startX));
  };

  const handleColResizeUp = (e: React.PointerEvent) => {
    if (!colResizeRef.current) return;
    e.stopPropagation();
    colResizeRef.current = null;
  };

  const handleRowResizeDown = (e: React.PointerEvent, track: Track) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    rowResizeRef.current = { trackId: track.id, startY: e.clientY, startH: track.heightPx };
  };

  const handleRowResizeMove = (e: React.PointerEvent) => {
    const d = rowResizeRef.current;
    if (!d) return;
    e.stopPropagation();
    const scaledDelta = (e.clientY - d.startY) / Math.max(0.5, verticalZoom);
    const nextH = clamp(Math.round(d.startH + scaledDelta), 56, 260);
    updateTrack(d.trackId, { heightPx: nextH });
  };

  const handleRowResizeUp = (e: React.PointerEvent) => {
    if (!rowResizeRef.current) return;
    e.stopPropagation();
    rowResizeRef.current = null;
  };

  const pendingScroll = useRef<number | null>(null);
  const zoomTo = React.useCallback((requested: number, offset?: number, anchorBeat?: number) => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const current = useDawStore.getState().zoomPxPerBeat;
    const pixel = offset ?? Math.max(0, el.clientWidth - trackHeaderWidthPx) / 2;
    const beat = anchorBeat ?? (el.scrollLeft + pixel) / current;
    const next = clampHorizontalZoom(requested);
    const left = Math.max(0, beat * next - pixel);
    if (next === current) el.scrollLeft = left;
    else { pendingScroll.current = left; setZoom(next); }
  }, [setZoom, trackHeaderWidthPx]);

  React.useLayoutEffect(() => {
    if (pendingScroll.current !== null && scrollContainerRef.current)
      scrollContainerRef.current.scrollLeft = pendingScroll.current;
    pendingScroll.current = null;
  }, [zoomPxPerBeat]);

  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const wheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey && !e.altKey) return;
      e.preventDefault();
      const factor = Math.exp(-clamp(e.deltaY * (e.deltaMode === 1 ? 16 : 1), -200, 200) * .004);
      const state = useDawStore.getState();
      if (e.ctrlKey || e.metaKey) {
        zoomTo(state.zoomPxPerBeat * factor, Math.max(0, e.clientX - el.getBoundingClientRect().left - trackHeaderWidthPx));
      } else setVerticalZoom(state.verticalZoom * factor);
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, [zoomTo, trackHeaderWidthPx, setVerticalZoom]);

  const fitClips = (clips: TimelineRegion[]) => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const start = clips.length ? Math.min(...clips.map(r => r.startBeat)) : 0;
    const end = clips.length ? Math.max(...clips.map(r => r.startBeat + r.durationBeats)) : totalBeats;
    zoomTo((el.clientWidth - trackHeaderWidthPx - 32) / Math.max(.01, end - start), 16, start);
  };

  const handleTimelinePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (collabStatus !== 'connected') return;
    const lanesEl = timelineLanesRef.current;
    if (!lanesEl) return;
    const lanesRect = lanesEl.getBoundingClientRect();
    const laneX = e.clientX - lanesRect.left - trackHeaderWidthPx;
    const laneY = e.clientY - lanesRect.top;
    if (laneX < 0 || laneY < 0 || laneY > lanesRect.height) return;

    const beat = clamp(laneX / zoomPxPerBeat, 0, totalBeats);
    let hoveredTrackId: string | null = null;
    let relY = 0.5;
    for (const trk of arrangeTracks) {
      const box = trackRowLayout.get(trk.id);
      if (box && laneY >= box.top && laneY <= box.top + box.totalRowHeight) {
        hoveredTrackId = trk.id;
        relY = clamp((laneY - box.top) / Math.max(1, box.height), 0, 1);
        break;
      }
    }

    sendCollabCursor({
      viewportX: clamp(e.clientX / Math.max(1, window.innerWidth), 0, 1),
      viewportY: clamp(e.clientY / Math.max(1, window.innerHeight), 0, 1),
      viewArea: 'timeline',
      timelineBeat: beat,
      trackId: hoveredTrackId,
      trackRelY: relY,
    });
  };

  const cycleBeat = (e: React.PointerEvent<HTMLElement>) =>
    clamp((e.clientX - e.currentTarget.getBoundingClientRect().left) / zoomPxPerBeat, 0, totalBeats);
  const startCycleGesture = (e: React.PointerEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    const target = (e.target as HTMLElement).closest<HTMLElement>('[data-cycle-action]');
    const edge = target?.dataset.cycleAction as 'start' | 'end' | 'move' | undefined;
    loopDragRef.current = { edge: edge ?? 'draw', anchor: cycleBeat(e), moved: false,
      origStart: loopStartBeat, origEnd: loopEndBeat };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const updateCycleGesture = (e: React.PointerEvent<HTMLElement>) => {
    const d = loopDragRef.current;
    if (!d || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
    e.stopPropagation();
    const beat = cycleBeat(e);
    if (!d.moved && Math.abs(beat - d.anchor) * zoomPxPerBeat < 3) return;
    d.moved = true;
    const grid = (value: number) => snapBeat(value, e.altKey ? 'Off' : snap, timeSigNum);
    const min = 0.0625;
    let start = d.origStart, end = d.origEnd;
    if (d.edge === 'move') {
      const length = end - start;
      start = clamp(grid(start + beat - d.anchor), 0, Math.max(0, totalBeats - length));
      end = start + length;
    } else if (d.edge === 'start') start = clamp(grid(beat), 0, end - min);
    else if (d.edge === 'end') end = clamp(grid(beat), start + min, totalBeats);
    else {
      start = Math.min(grid(d.anchor), grid(beat), totalBeats - min);
      end = Math.min(totalBeats, Math.max(grid(d.anchor), grid(beat), start + min));
    }
    if (!state().loopEnabled) state().toggleLoop();
    if (start !== state().loopStartBeat || end !== state().loopEndBeat) setLoopRange(start, end);
  };
  const finishCycleGesture = (e: React.PointerEvent<HTMLElement>) => {
    e.stopPropagation();
    const d = loopDragRef.current;
    if (d && !d.moved && (d.edge === 'draw' || d.edge === 'move')) state().toggleLoop();
    loopDragRef.current = null;
  };

  const confirmTrackRemoval = (ids: string[]) => {
    const { tracks, currentBundleDir: bundleDir } = state();
    setDeleteRequest({ ids: [...ids], tracks, bundleDir });
    deleteDialog.current?.showModal();
  };

  const handleAutoPointerDown = (e: React.PointerEvent<HTMLDivElement>, trackId: string) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    const rect = e.currentTarget.getBoundingClientRect();
    e.currentTarget.setPointerCapture(e.pointerId);
    autoDragRef.current = { trackId, rect };
    const beat = clamp((e.clientX - rect.left) / zoomPxPerBeat, 0, totalBeats);
    const val = 1 - clamp((e.clientY - rect.top) / rect.height, 0, 1);
    upsertAutomationPoint(trackId, beat, val);
  };

  const handleAutoPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = autoDragRef.current;
    if (!d) return;
    const beat = clamp((e.clientX - d.rect.left) / zoomPxPerBeat, 0, totalBeats);
    const val = 1 - clamp((e.clientY - d.rect.top) / d.rect.height, 0, 1);
    upsertAutomationPoint(d.trackId, beat, val);
  };

  const handleAutoPointerUp = () => {
    autoDragRef.current = null;
  };

  const selected = regions.filter(r => selectedRegionIds.includes(r.id));
  const trackId = contextMenu?.trackId ?? selectedTrackId;
  const targetTrack = tracks.find(t => t.id === trackId);
  const activeClip = regions.find(r => r.id === (contextMenu?.regionId ?? selectedRegionId));
  const beat = () => contextMenu?.clickBeat ?? engineBridge.getLatestFrame().playheadBeats;
  const state = useDawStore.getState;
  const hasClips = selected.length > 0;
  const commands: Array<{ label: string; key: string; enabled: boolean; run: () => void }> = [
    { label: 'Select all clips', key: 'Mod+A', enabled: !!regions.length, run: () => setSelectedRegions(regions.map(r => r.id)) },
    { label: 'Select clips on track', key: 'Mod+Shift+A', enabled: !!targetTrack, run: () => setSelectedRegions(regions.filter(r => r.trackId === trackId).map(r => r.id)) },
    { label: 'Clear selection', key: 'Escape', enabled: hasClips, run: () => selectRegion(null) },
    { label: 'Cut', key: 'Mod+X', enabled: hasClips, run: () => { state().copySelectedRegions(); deleteSelectedRegions(); } },
    { label: 'Copy', key: 'Mod+C', enabled: hasClips, run: () => state().copySelectedRegions() },
    { label: 'Paste', key: 'Mod+V', enabled: !!clipboard && clipboard.bundle === bundle, run: () => state().pasteRegions(beat(), trackId) },
    { label: 'Duplicate', key: 'Mod+D', enabled: hasClips, run: duplicateSelectedRegions },
    { label: 'Delete', key: 'Backspace', enabled: hasClips, run: deleteSelectedRegions },
    { label: 'Undo', key: 'Mod+Z', enabled: true, run: () => state().undo() },
    { label: 'Redo', key: 'Mod+Shift+Z', enabled: true, run: () => state().redo() },
    { label: 'Nudge earlier', key: 'Alt+ArrowLeft', enabled: hasClips, run: () => state().nudgeSelectedRegions(-1) },
    { label: 'Nudge later', key: 'Alt+ArrowRight', enabled: hasClips, run: () => state().nudgeSelectedRegions(1) },
    { label: 'Mute / unmute clips', key: 'M', enabled: hasClips, run: () => state().toggleMuteSelectedRegions() },
    { label: activeClip?.reversed ? 'Restore forward audio' : 'Reverse audio', key: 'Shift+R', enabled: activeClip?.kind === 'audio', run: () => activeClip && state().toggleReverseRegion(activeClip.id) },
    { label: 'Normalize clip (-1 dBFS)', key: 'Shift+N', enabled: activeClip?.kind === 'audio', run: () => activeClip && state().normalizeRegion(activeClip.id) },
    { label: 'Edit clip fades…', key: 'F', enabled: activeClip?.kind === 'audio', run: ()=>{setFadeSide(undefined);if(activeClip)setFadeIds([activeClip.id]);} },
    { label: 'Crossfade two stems…', key: 'Alt+F', enabled: selected.length === 2 && selected.every(r=>r.kind === 'audio'), run: ()=>setFadeIds([...selected].sort((a,b)=>a.startBeat-b.startBeat).map(r=>r.id)) },

    { label: 'Set loop to selection', key: 'L', enabled: hasClips, run: () => {
      setLoopRange(Math.min(...selected.map(r => r.startBeat)), Math.max(...selected.map(r => r.startBeat + r.durationBeats)));
    } },
    { label: contextMenu ? 'Split clip here' : 'Split at playhead', key: 'Mod+T', enabled: !!activeClip, run: () => {
      if (!activeClip) return;
      const position = beat();
      if (position <= activeClip.startBeat || position >= activeClip.startBeat + activeClip.durationBeats) {
        state().showToast('Choose a position inside the clip to split'); return;
      }
      splitRegionAtBeat(activeClip.id, position);
    } },
    { label: 'Split at midpoint', key: 'Mod+Shift+T', enabled: !!activeClip, run: () => activeClip && splitRegionAtBeat(activeClip.id, activeClip.startBeat + activeClip.durationBeats / 2) },
    { label: 'Return to song start', key: 'Enter', enabled: true, run: () => {
      state().rewind(); if (scrollContainerRef.current) scrollContainerRef.current.scrollLeft = 0;
    } },
    { label: 'Open clip editor', key: 'Shift+Enter', enabled: !!activeClip, run: () => activeClip && setActiveEditorTab(activeClip.kind === 'midi' ? 'keymatrix' : 'waveform') },
    { label: 'Find BPM and key', key: 'Shift+B', enabled: activeClip?.kind === 'audio', run: () => activeClip && void openFindBpmForRegion(activeClip.id) },
    { label: targetTrack?.kind === 'midi' ? 'New MIDI clip' : 'Import audio clip', key: 'Mod+Shift+N', enabled: !!targetTrack, run: () => createRegionOnTrack(trackId, beat()) },
    { label: 'Play from clip start', key: 'Shift+Space', enabled: !!activeClip, run: () => {
      if (activeClip) { seekToBeat(activeClip.startBeat); if (!isPlaying) togglePlay(); }
    } },
    { label: 'Zoom in', key: '=', enabled: true, run: () => zoomTo(zoomPxPerBeat * 1.25) },
    { label: 'Zoom out', key: '-', enabled: true, run: () => zoomTo(zoomPxPerBeat / 1.25) },
  ];
  const menuIndex = arrangeTracks.findIndex(t => t.id === trackId);
  const above = arrangeTracks[menuIndex - 1];
  const below = arrangeTracks[menuIndex + 1];
  const trackCommands = targetTrack && menuIndex >= 0 ? [
    {label:'Rename track',run:()=>{setEditingTrackName(targetTrack.name);setEditingTrackId(trackId);}},
    {label:'Duplicate track with clips',disabled:isRecording,run:()=>void state().duplicateTrack(trackId,true)},
    {label:'Duplicate settings & plug-ins only',disabled:isRecording,run:()=>void state().duplicateTrack(trackId,false)},
    {label:'Move track up',disabled:!above,run:()=>state().moveTimelineTrack(trackId,above.id,false)},
    {label:'Move track down',disabled:!below,run:()=>state().moveTimelineTrack(trackId,below.id,true)},
    {label:targetTrack.mute?'Unmute track':'Mute track',run:()=>toggleTrackMuteLinked(trackId)},
    {label:targetTrack.solo?'Unsolo track':'Solo track',run:()=>state().toggleTrackSolo(trackId)},
    {label:targetTrack.recordArm?'Disarm recording':'Arm for recording',run:()=>updateTrack(trackId,{recordArm:!targetTrack.recordArm})},
    ...(targetTrack.kind==='audio'?[{label:'Import audio to track…',run:()=>void state().importLocalAudioToTrack(trackId)}]:[]),
    {label:targetTrack.showAutomation?'Hide automation':'Show automation',run:()=>toggleTrackAutomationVisible(trackId)},
    {label:'Select clips on track',run:()=>setSelectedRegions(regions.filter(r=>r.trackId===trackId).map(r=>r.id))},
    {label:'Delete track',disabled:arrangeTracks.length <= 1,run:()=>confirmTrackRemoval([trackId])},
  ] : [];
  const openTrackMenu = (id: string, x: number, y: number) => {
    if (!isRecording) selectTrack(id);
    setContextMenu({ x, y, trackId: id, clickBeat: engineBridge.getLatestFrame().playheadBeats });
  };
  const closeMenu = () => {
    setContextMenu(null);
    arrangeRef.current?.focus({ preventScroll: true });
  };
  const onTimelineKey = (e: React.KeyboardEvent<HTMLElement>) => {
    updateSnapBypass(e);
    if (e.key === 'Escape' && dragStateRef.current?.mode === 'move') {
      e.preventDefault();
      e.stopPropagation();
      cancelRegionDrag();
      return;
    }
    const el = e.target as HTMLElement;
    if (e.nativeEvent.isComposing || el.closest('input, textarea, select, [contenteditable="true"], [role="slider"]')) return;
    if ((e.shiftKey && e.key === 'F10') || e.key === 'ContextMenu') {
      e.preventDefault(); e.stopPropagation();
      const header = el.closest('.track-label');
      const id = header?.closest<HTMLElement>('[data-reorder-track]')?.dataset.reorderTrack;
      if (header && id) {
        const bounds = header.getBoundingClientRect();
        openTrackMenu(id, bounds.left + 16, bounds.top + 32);
        return;
      }
      const rect = (el.closest('[data-region-id]') ?? arrangeRef.current)?.getBoundingClientRect();
      if (rect) setContextMenu({ x: rect.left + 16, y: rect.top + 32, trackId, regionId: selectedRegionId ?? undefined, clickBeat: engineBridge.getLatestFrame().playheadBeats });
      return;
    }
    if (contextMenu && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) {
      const items = Array.from(arrangeRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? []);
      if (!items.length) return;
      e.preventDefault(); e.stopPropagation();
      const index = items.indexOf(el as HTMLButtonElement);
      const next = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : (index + (e.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
      items[next].focus(); return;
    }
    if (e.code === 'Space' && useDawStore.getState().isRecording) {
      e.preventDefault(); e.stopPropagation(); if (!e.repeat) togglePlay(); return;
    }
    if (el.closest('button') && (e.key === 'Enter' || e.key === ' ')) {
      e.stopPropagation();
      return;
    }
    if (contextMenu && e.key === 'Escape') {
      e.preventDefault(); e.stopPropagation(); closeMenu(); return;
    }
    let key = e.key === ' ' ? 'Space' : e.key.length === 1 ? e.key.toUpperCase() : e.key;
    if (key === 'Delete') key = 'Backspace';
    const chord = [e.ctrlKey || e.metaKey ? 'Mod' : '', e.altKey ? 'Alt' : '', e.shiftKey ? 'Shift' : '', key].filter(Boolean).join('+');
    const command = commands.find(c => c.key === (chord === 'Mod+Y' ? 'Mod+Shift+Z' : chord));
    if (!command) return;
    e.preventDefault(); e.stopPropagation();
    if (command.enabled && (!e.repeat || key.startsWith('Arrow'))) {
      command.run();
      if (contextMenu || ['Backspace', 'Mod+X'].includes(chord)) closeMenu();
    }
  };

  return (
    <section
      ref={arrangeRef}
      tabIndex={0}
      onKeyDown={onTimelineKey}
      onKeyUp={updateSnapBypass}
      aria-label="Arrange Timeline"
      className="studio-arrange flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden"
    >
      <div className="studio-panel-bar arrange-toolbar relative z-40 shrink-0 border-b border-white/[0.07]">
        <div className="arrange-tool-strip">
          <div className="arrange-tool-group" role="group" aria-label="Track and clip actions">
            <button type="button" aria-pressed={fadeTool} aria-label="Fade tool"
              title="Fade tool · drag an audio edge to draw, drag inside a fade vertically to bend, or drag across a join to crossfade. Ctrl+Shift temporarily enables the tool. Alt-click a fade to remove it."
              className={`hw-keycap h-6 px-2 text-[10.5px] rounded shrink-0 ${fadeTool ? 'text-cyan-300 ring-1 ring-cyan-400' : ''}`}
              onClick={()=>setFadeTool(active=>!active)}>{phoneLayout === 'desktop' ? 'Fade tool' : 'Fade'}</button>
            {/* Add Track Dropdown. Phone layouts use the dock Add sheet instead. */}
            <div ref={addMenuRef} className="arrange-add-track shrink-0">
              <button
                type="button"
                aria-label="Add New Track"
                aria-expanded={addTrackOpen}
                aria-haspopup="menu"
                onClick={() => setAddTrackOpen((v) => !v)}
                className="hw-keycap h-6 px-2.5 flex items-center gap-1 text-[10.5px] font-medium border border-white/[0.07] rounded-[5px] text-studio-ink active:scale-[0.97] transition-colors whitespace-nowrap shrink-0"
              >
                <Plus className="w-3 h-3 text-[#E59A3C]" />
                <span>Track</span>
              </button>
              {addTrackOpen && (
                <div
                  role="menu"
                  aria-label="Add track type"
                  className="studio-menu-surface absolute left-0 top-full mt-1.5 w-52 py-1 z-50"
                >
                  {(
                    [
                      ['audio', 'Audio Track'],
                      ['midi', 'MIDI / Instrument'],
                      ['aux', 'Aux / Bus Return'],
                      ['vca', 'VCA Master'],
                    ] as const
                  ).map(([kind, label]) => (
                    <button
                      key={kind}
                      type="button"
                      role="menuitem"
                      onClick={() => handleAddTrackChoice(kind)}
                    >
                      <span>{label}</span>
                      <span className="studio-menu-meta uppercase">{kind}</span>
                    </button>
                  ))}
                  <button type="button" role="menuitem"
                    className="studio-menu-row--icon"
                    onClick={() => {
                      setAddTrackOpen(false);
                      void useDawStore.getState().importLocalAudioToTrack();
                    }}>
                    <FileAudio size={13} aria-hidden="true" /><span>Import audio file…</span>
                  </button>
                </div>
              )}
            </div>

            {selectedTrackIds.length > 1 && (
              <div
                data-testid="multi-track-toolbar"
                className="hw-well flex items-center gap-1 rounded-[5px] px-1.5 py-[2px] border border-[#38B2C4]/35 shrink-0"
              >
                <span className="font-mono text-[9.5px] text-[#69CDDC] px-1 whitespace-nowrap">
                  {selectedTrackIds.length} Selected
                </span>
                <button
                  type="button"
                  title="Mute / Unmute all selected tracks"
                  onClick={() => toggleTrackMuteLinked(selectedTrackId)}
                  className="h-5 px-1.5 rounded-[3px] text-[9.5px] font-semibold text-[#C8CCD6] hover:bg-[#38B2C4]/22 hover:text-[#69CDDC] transition-colors"
                >
                  M
                </button>
                <button
                  type="button"
                  title="Solo / Unsolo all selected tracks"
                  onClick={() => toggleTrackSolo(selectedTrackId)}
                  className="h-5 px-1.5 rounded-[3px] text-[9.5px] font-semibold text-[#C8CCD6] hover:bg-[#E59A3C]/22 hover:text-[#F5C075] transition-colors"
                >
                  S
                </button>
                <button
                  type="button"
                  title="Delete selected tracks"
                  onClick={() => confirmTrackRemoval(selectedTrackIds)}
                  className="h-5 px-1.5 rounded-[3px] text-[9.5px] text-studio-muted hover:bg-[#D64550]/20 hover:text-[#F06C76] transition-colors"
                >
                  Del
                </button>
                <button
                  type="button"
                  title="Clear multi-track selection"
                  onClick={() => clearTrackSelection()}
                  className="h-5 px-1.5 rounded-[3px] text-[9px] text-studio-muted hover:text-white transition-colors"
                >
                  Clear
                </button>
              </div>
            )}

            {/* Selected clip actions can wrap without crossing into the view controls. */}
            {selectedRegion && (
              <div className="arrange-tool-group">
                {selectedRegionIds.length > 1 && (
                  <div className="flex items-center gap-1 px-2 h-6 rounded-[5px] bg-[#E59A3C]/16 shadow-[inset_0_0_0_1px_rgba(229,154,60,0.35)] text-[10px] font-medium text-[#F2B15B] shrink-0">
                    <span className="font-mono tabular-nums">{selectedRegionIds.length}</span>
                    <span>clips</span>
                    <button
                      type="button"
                      onClick={() => selectRegion(null)}
                      className="ml-1 text-[9.5px] text-[#B8BECB] hover:text-white transition-colors"
                    >
                      Clear
                    </button>
                  </div>
                )}
                <div className="hw-well flex items-center rounded-[5px] p-[2px] gap-[2px] shrink-0">
                  <button
                    type="button"
                    aria-label="Split selected region"
                    title="Split selected region at playhead or midpoint (Cmd/Ctrl+T)"
                    onClick={() =>
                      splitRegionAtBeat(selectedRegion.id, engineBridge.getLatestFrame().playheadBeats)
                    }
                    className="h-5 px-2 flex items-center gap-1 text-[10px] rounded-[3px] text-[#C8CCD6] hover:bg-white/[0.07] hover:text-white active:scale-[0.96] transition-colors whitespace-nowrap shrink-0"
                  >
                    <Scissors className="w-3 h-3" />
                    <span>Split</span>
                  </button>
                  <button
                    type="button"
                    aria-label="Duplicate selected region"
                    title="Duplicate selected clip(s) to next free slot"
                    onClick={() =>
                      selectedRegionIds.length > 1
                        ? duplicateSelectedRegions()
                        : duplicateRegion(selectedRegion.id)
                    }
                    className="h-5 px-2 flex items-center gap-1 text-[10px] rounded-[3px] text-[#C8CCD6] hover:bg-white/[0.07] hover:text-white active:scale-[0.96] transition-colors whitespace-nowrap shrink-0"
                  >
                    <Copy className="w-3 h-3" />
                    <span>{selectedRegionIds.length > 1 ? `Dup (${selectedRegionIds.length})` : 'Dup'}</span>
                  </button>
                  <button
                    type="button"
                    aria-label="Delete selected region"
                    title="Delete selected clip(s)"
                    onClick={() =>
                      selectedRegionIds.length > 1
                        ? deleteSelectedRegions()
                        : deleteRegion(selectedRegion.id)
                    }
                    className="h-5 px-1.5 flex items-center justify-center rounded-[3px] text-studio-muted hover:bg-[#D64550]/20 hover:text-[#F06C76] active:scale-[0.96] transition-colors shrink-0"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </div>

                {selectedRegion.kind === 'audio' ? (
                  <>
                    <button
                      type="button"
                      aria-label="Find BPM & Key"
                      title="Find BPM & Key"
                      onClick={() => void openFindBpmForRegion(selectedRegion.id)}
                      className="h-6 px-2.5 flex items-center gap-1 text-[10px] font-medium bg-[#E59A3C]/16 hover:bg-[#E59A3C]/24 rounded-[5px] text-[#F2B15B] shadow-[inset_0_0_0_1px_rgba(229,154,60,0.35)] transition-colors whitespace-nowrap shrink-0"
                    >
                      <Activity className="w-3 h-3" />
                      <span>Find BPM &amp; Key</span>
                    </button>

                  </>
                ) : (
                  <button
                    type="button"
                    aria-label="Edit MIDI in KeyMatrix"
                    onClick={() => setActiveEditorTab('keymatrix')}
                    className="h-6 px-2.5 flex items-center gap-1 text-[10px] font-medium bg-[#38B2C4]/16 hover:bg-[#38B2C4]/24 rounded-[5px] text-[#69CDDC] shadow-[inset_0_0_0_1px_rgba(56,178,196,0.35)] transition-colors whitespace-nowrap shrink-0"
                  >
                    <Music className="w-3 h-3" />
                    <span>KeyMatrix</span>
                  </button>
                )}
              </div>
            )}
          </div>

          <div className="arrange-tool-group arrange-view-tools" role="group" aria-label="Timeline view controls">
            <label className="arrange-snap" title="Magnetic snap resolution · Hold Alt or Option while dragging a clip for free placement">
              <Magnet aria-hidden="true" className={`size-3.5 ${snap === 'Off' ? 'text-studio-muted' : 'text-[#E59A3C]'}`} />
              <select
                id="snap-select"
                aria-label="Magnetic Snap Resolution"
                value={snap}
                onChange={(e) => setSnap(e.target.value as SnapResolution)}
                className="hw-well rounded-[4px] font-mono text-[10px] text-studio-ink px-1"
              >
                {SNAP_OPTIONS.map((opt) => (
                  <option key={opt} value={opt}>
                    {opt}
                  </option>
                ))}
              </select>
            </label>

            <div className="arrange-view-buttons hw-well">
              <button
                type="button"
                aria-label="Follow playhead"
                aria-pressed={follow}
                title="Follow playhead during playback and recording"
                onClick={() => {
                  setFollow(!follow);
                  localStorage.setItem('monolith.followPlayhead', follow ? 'off' : 'on');
                }}
              >
                <ScanLine aria-hidden="true" />
              </button>
              <button type="button" aria-label="Fit song" title="Fit song" onClick={() => fitClips(regions)}>
                <Maximize aria-hidden="true" />
              </button>
              <button type="button" aria-label="Fit selection" title="Fit selection"
                disabled={!selected.length} onClick={() => fitClips(selected)}>
                <Focus aria-hidden="true" />
              </button>
              <button type="button" data-testid="reset-zoom-btn" aria-label="Reset timeline zoom to 100%"
                title="Reset horizontal and vertical zoom to 100%"
                disabled={zoomPxPerBeat === DEFAULT_HORIZONTAL_ZOOM && Math.abs(verticalZoom - DEFAULT_VERTICAL_ZOOM) <= 0.01}
                onClick={resetTimelineZoom}
              >
                <RotateCcw aria-hidden="true" />
              </button>
            </div>

            <div
              className="arrange-zoom-control hw-well"
              title="Horizontal Timeline Zoom (Ctrl + Mouse Wheel)"
            >
              <button
                type="button"
                aria-label="Zoom out timeline horizontally"
                onClick={() => zoomTo(zoomPxPerBeat / 1.35)}
                className="w-4 h-4 flex items-center justify-center text-studio-muted hover:text-white rounded-[3px] hover:bg-white/[0.06] transition-colors"
              >
                <ZoomOut className="w-3 h-3" />
              </button>
              <input
                type="range"
                data-testid="horizontal-zoom-slider"
                aria-label="Timeline horizontal zoom"
                min={Math.log2(MIN_HORIZONTAL_ZOOM)}
                max={Math.log2(MAX_HORIZONTAL_ZOOM)}
                step={0.01}
                value={Math.log2(zoomPxPerBeat)}
                onChange={(e) => zoomTo(2 ** Number(e.target.value))}
                onDoubleClick={() => setZoom(DEFAULT_HORIZONTAL_ZOOM)}
                className="mono-slider w-16"
              />
              <button
                type="button"
                aria-label="Zoom in timeline horizontally"
                onClick={() => zoomTo(zoomPxPerBeat * 1.35)}
                className="w-4 h-4 flex items-center justify-center text-studio-muted hover:text-white rounded-[3px] hover:bg-white/[0.06] transition-colors"
              >
                <ZoomIn className="w-3 h-3" />
              </button>
              <span
                data-testid="horizontal-zoom-readout"
                className="font-mono tabular-nums text-[9px] text-studio-muted w-7 text-right select-none"
              >
                {horizontalZoomPercent(zoomPxPerBeat)}%
              </span>
            </div>

            <div
              className="arrange-zoom-control hw-well"
              title="Vertical Track, Waveform & MIDI Zoom (Alt + Mouse Wheel)"
            >
              <button
                type="button"
                aria-label="Zoom out timeline vertically"
                onClick={() => setVerticalZoom(verticalZoom - 0.15)}
                className="w-4 h-4 flex items-center justify-center text-studio-muted hover:text-white rounded-[3px] hover:bg-white/[0.06] transition-colors"
              >
                <ChevronsDownUp className="w-3 h-3" />
              </button>
              <input
                type="range"
                data-testid="vertical-zoom-slider"
                aria-label="Timeline vertical zoom"
                min={Math.round(MIN_VERTICAL_ZOOM * 100)}
                max={Math.round(MAX_VERTICAL_ZOOM * 100)}
                step={5}
                value={verticalZoomPercent(verticalZoom)}
                onChange={(e) => setVerticalZoom(parseInt(e.target.value, 10) / 100)}
                onDoubleClick={() => setVerticalZoom(DEFAULT_VERTICAL_ZOOM)}
                className="mono-slider w-16"
              />
              <button
                type="button"
                aria-label="Zoom in timeline vertically"
                onClick={() => setVerticalZoom(verticalZoom + 0.15)}
                className="w-4 h-4 flex items-center justify-center text-studio-muted hover:text-white rounded-[3px] hover:bg-white/[0.06] transition-colors"
              >
                <ChevronsUpDown className="w-3 h-3" />
              </button>
              <span
                data-testid="vertical-zoom-readout"
                className="font-mono tabular-nums text-[9px] text-studio-muted w-7 text-right select-none"
              >
                {verticalZoomPercent(verticalZoom)}%
              </span>
            </div>

          </div>
        </div>

      </div>

      {/* Unified Row-Aligned Scrollable Track Headers + Timeline Lanes (isolated z-0 stacking context) */}
      <div
        ref={scrollContainerRef}
        data-testid="tracks-scroll-container"
        onPointerMove={handleTimelinePointerMove}
        onScroll={previewRegionMove}
        className="flex-1 min-h-0 overflow-auto relative z-0 isolate bg-studio-base"
      >
        <div
          className="relative flex flex-col"
          style={{ width: trackHeaderWidthPx + timelineWidth }}
        >
          {/* ROW 0: Sticky Ruler Row (z-30; corner z-40 strictly above everything inside scroll) */}
          <div
            className="sticky top-0 z-30 flex shrink-0"
            style={{ height: RULER_HEIGHT }}
          >
            {/* Top-Left Corner Header with Resizable Right Splitter */}
            <div
              data-testid="tracks-corner-header"
              style={{ width: trackHeaderWidthPx }}
              className="sticky left-0 z-40 shrink-0 bg-[#121316] border-b border-r border-white/[0.07] px-3 flex items-center justify-between relative"
            >
              <span className="text-[10.5px] font-semibold text-[#C8CCD6] truncate">
                Tracks ({arrangeTracks.length})
              </span>
              <span className="track-key-summary font-mono text-[9.5px] text-studio-muted tabular-nums shrink-0 pr-1">
                {keyRoot} {keyScale}
              </span>
              <div
                role="separator"
                aria-orientation="vertical"
                aria-label="Resize track header column"
                title="Drag to resize Track Header column width"
                onPointerDown={handleColResizeDown}
                onPointerMove={handleColResizeMove}
                onPointerUp={handleColResizeUp}
                className="absolute right-0 top-0 bottom-0 w-[5px] cursor-ew-resize hover:bg-[#E59A3C]/55 transition-colors"
              />
            </div>

            {/* Right Ruler + Loop Cycle Strip */}
            <div
              data-testid="timeline-ruler"
              onPointerDown={handleRulerPointerDown}
              onPointerMove={handleRulerPointerMove}
              onPointerUp={handleRulerPointerUp}
              onPointerCancel={handleRulerPointerUp}
              style={{ width: timelineWidth }}
              className="relative z-20 shrink-0 bg-[#0F1013] border-b border-white/[0.07] cursor-pointer select-none overflow-hidden"
            >
              <div data-testid="cycle-ruler" className="absolute inset-x-0 top-0 h-[11px] touch-none cursor-crosshair"
                title="Drag to draw a cycle · Drag its center to move · C to toggle · Alt for free placement"
                onPointerDown={startCycleGesture} onPointerMove={updateCycleGesture}
                onPointerUp={finishCycleGesture} onLostPointerCapture={() => { loopDragRef.current = null; }}>
                <div data-testid="loop-cycle-bar" data-cycle-action="move"
                  className={`absolute inset-y-0 border-b cursor-grab ${loopEnabled ? 'bg-[#E59A3C]/45 border-[#E59A3C]' : 'bg-white/[0.06] border-white/[0.12]'}`}
                  style={{ left: loopStartBeat * zoomPxPerBeat, width: (loopEndBeat - loopStartBeat) * zoomPxPerBeat }}>
                  {(['start', 'end'] as const).map(edge =>
                    <div key={edge} data-cycle-action={edge} title={'Drag loop ' + edge}
                      className={`absolute inset-y-0 w-2 max-w-[30%] cursor-ew-resize hover:bg-[#F5C075]/60 ${edge === 'start' ? 'left-0' : 'right-0'}`} />)}
                </div>
              </div>

              {/* Bar Numbers & Beat Ticks */}
              {Array.from({ length: Math.ceil(totalBars / rulerStride) }, (_, index) => {
                const barIdx = index * rulerStride;
                const x = barIdx * timeSigNum * zoomPxPerBeat;
                return (
                  <div
                    key={barIdx}
                    className="absolute top-[11px] bottom-0 border-l border-white/[0.09] pointer-events-none"
                    style={{ left: x, width: timeSigNum * zoomPxPerBeat }}
                  >
                    <span className="font-mono tabular-nums text-[9.5px] text-[#8C919E] pl-1.5 leading-[23px]">
                      {barIdx + 1}
                    </span>
                    {zoomPxPerBeat >= 8 && Array.from({ length: timeSigNum - 1 }, (_, sub) => (
                      <span
                        key={sub}
                        className="absolute bottom-0 h-1.5 w-px bg-white/[0.07]"
                        style={{ left: (sub + 1) * zoomPxPerBeat }}
                      />
                    ))}
                  </div>
                );
              })}

              {sections.map(section => <button key={section.id} className="song-locator" title={'Jump to ' + section.name}
                style={{left: section.start * zoomPxPerBeat, maxWidth: Math.max(10,(section.end-section.start)*zoomPxPerBeat)}}
                onPointerDown={e=>e.stopPropagation()} onClick={()=>useDawStore.getState().launchSection(section,false)}>{section.name}</button>)}

              {/* Playhead Cap inside Ruler */}
              <div
                ref={rulerPlayheadCapRef}
                aria-hidden="true"
                className="absolute top-0 bottom-0 left-0 pointer-events-none z-30 will-change-transform"
                style={{ transform: 'translate3d(0px, 0, 0)' }}
              >
                <div className="w-2.5 h-2.5 -ml-[4.5px] bg-[#E59A3C] [clip-path:polygon(0_0,100%_0,50%_100%)]" />
                <div className="w-px h-full bg-[#F4F5F7]/85" />
              </div>
            </div>
          </div>

          {/* ROW 1 (Optional): Sticky Interactive Global Tempo / Time Signature Track */}
          {showTempoTrack && (
            <div
              data-testid="global-tempo-row"
              className="sticky z-30 flex shrink-0"
              style={{ top: RULER_HEIGHT, height: TEMPO_ROW_HEIGHT }}
            >
              <div
                style={{ width: trackHeaderWidthPx }}
                className="sticky left-0 z-40 shrink-0 bg-[#111215] border-b border-r border-white/[0.07] px-3 flex items-center justify-between text-[9.5px]"
              >
                <span className="text-[#E59A3C] font-medium">Tempo / Sig</span>
                <span className="font-mono tabular-nums text-[#C8CCD6]">
                  {bpm.toFixed(1)} · {timeSigNum}/{timeSigDen}
                </span>
              </div>
              <div
                style={{ width: timelineWidth }}
                className="relative z-20 shrink-0 bg-[#0A0B0D] border-b border-white/[0.07] flex items-center gap-2.5 px-3"
              >
                <div className="absolute left-0 right-0 top-1/2 h-px bg-[#E59A3C]/28 pointer-events-none" />
                <div className="relative z-10 flex items-center gap-1 bg-studio-surface border border-[#E59A3C]/35 rounded-[4px] px-1.5 h-5">
                  <span className="font-mono text-[9px] text-studio-muted">Bar 1:</span>
                  <button
                    type="button"
                    aria-label="Decrease project BPM by 1"
                    onClick={() => setBpm(bpm - 1)}
                    className="w-4 h-4 flex items-center justify-center rounded-[3px] hover:bg-white/[0.08] text-[#C8CCD6] transition-colors"
                  >
                    <Minus className="w-2.5 h-2.5" />
                  </button>
                  <span className="font-mono tabular-nums text-[9.5px] font-semibold text-[#F2B15B] px-1">
                    {bpm.toFixed(1)} BPM
                  </span>
                  <button
                    type="button"
                    aria-label="Increase project BPM by 1"
                    onClick={() => setBpm(bpm + 1)}
                    className="w-4 h-4 flex items-center justify-center rounded-[3px] hover:bg-white/[0.08] text-[#C8CCD6] transition-colors"
                  >
                    <Plus className="w-2.5 h-2.5" />
                  </button>
                </div>
                <div className="hw-well relative z-10 flex items-center gap-[2px] rounded-[4px] p-[2px]">
                  {(
                    [
                      [4, 4],
                      [3, 4],
                      [6, 8],
                    ] as const
                  ).map(([num, den]) => {
                    const active = timeSigNum === num && timeSigDen === den;
                    return (
                      <button
                        key={`${num}/${den}`}
                        type="button"
                        aria-label={`Set time signature ${num}/${den}`}
                        aria-pressed={active}
                        onClick={() => setTimeSignature(num, den)}
                        className={`h-4 px-1.5 font-mono text-[9px] rounded-[2px] transition-colors ${
                          active
                            ? 'bg-[#38B2C4]/22 text-[#69CDDC]'
                            : 'text-studio-muted hover:text-studio-ink'
                        }`}
                      >
                        {num}/{den}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          )}

          {/* TRACK ROWS WRAPPER (contains playhead and marquee box clipped strictly to lanes area) */}
          <div ref={timelineLanesRef} className="relative flex flex-col" data-testid="timeline-lanes">
            <div
              className="absolute top-0 bottom-0 right-0 pointer-events-none overflow-hidden z-20"
              style={{ left: trackHeaderWidthPx }}
            >
              <div
                ref={playheadLineRef}
                data-testid="timeline-playhead"
                className="absolute top-0 bottom-0 left-0 w-px bg-[#F4F5F7]/90 shadow-[0_0_6px_rgba(244,245,247,0.35)] will-change-transform"
                style={{ transform: 'translate3d(0px, 0, 0)' }}
              />
              {marqueeBox && (
                <div
                  data-testid="timeline-marquee"
                  style={{
                    left: marqueeBox.left,
                    top: marqueeBox.top,
                    width: marqueeBox.width,
                    height: marqueeBox.height,
                  }}
                  className="absolute border border-[#38B2C4] bg-[#38B2C4]/15 rounded-[3px]"
                />
              )}
              {/* Beat & Track-Aligned Remote Collaborator Cursors */}
              {remoteTimelinePeers.map((peer) => {
                const cursor = peer.cursor!;
                const cx = clamp((cursor.timelineBeat ?? 0) * zoomPxPerBeat, 0, timelineWidth);
                const rowInfo = cursor.trackId ? trackRowLayout.get(cursor.trackId) : undefined;
                const cy = rowInfo
                  ? rowInfo.top + (cursor.trackRelY ?? 0.5) * rowInfo.height
                  : 24;
                return (
                  <div
                    key={peer.id}
                    data-testid={`remote-timeline-cursor-${peer.id}`}
                    style={{
                      transform: `translate3d(${cx.toFixed(1)}px, ${cy.toFixed(1)}px, 0)`,
                    }}
                    className="absolute top-0 left-0 pointer-events-none z-40 transition-transform duration-75 ease-out will-change-transform"
                  >
                    <svg
                      width="15"
                      height="18"
                      viewBox="0 0 15 18"
                      fill="none"
                      className="drop-shadow-[0_2px_6px_rgba(0,0,0,0.85)]"
                    >
                      <path
                        d="M1 1L13.5 9.2L7.2 10.4L4.2 16.5L1 1Z"
                        fill={peer.color}
                        stroke="#090A0D"
                        strokeWidth="1.25"
                        strokeLinejoin="round"
                      />
                    </svg>
                    <div
                      style={{ backgroundColor: peer.color }}
                      className="ml-3 -mt-1 px-1.5 py-0.5 rounded-[4px] text-[9.5px] font-semibold text-[#08090C] shadow-[0_4px_12px_rgba(0,0,0,0.65)] whitespace-nowrap flex items-center gap-1"
                    >
                      <span>{peer.name}</span>
                      <span className="font-mono text-[8.5px] opacity-80">
                        B{Math.floor((cursor.timelineBeat ?? 0) / timeSigNum) + 1}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>

            {arrangeTracks.map((track) => {
              const trackRegions = regions.filter((r) => r.trackId === track.id);
              const isPrimary = track.id === selectedTrackId;
              const isSelected = selectedTrackIds.includes(track.id);
              const lane = track.automationLanes[0];
              const isDimmedByMuteOrSolo =
                track.mute || (anyTrackSolo && !track.solo && !track.soloSafe);
              const beatRegion = youtubeRegions.get(track.id);
              const busLabel = resolveOutputBusLabel(track.outputBusId);
              const isEditingName = editingTrackId === track.id;
              const scaledHeight =
                trackRowLayout.get(track.id)?.height ??
                computeScaledTrackHeight(track.heightPx, verticalZoom);
              const phoneMinTrack = viewportWidth > 0 && window.innerHeight <= 520 ? 90 : 120;
              const effectiveHeight = phoneLayout === 'desktop'
                ? scaledHeight
                : Math.max(scaledHeight, phoneMinTrack);
              const remotePeersOnTrack =
                collabStatus === 'connected' && collabMultiplayerView
                  ? collabPeers.filter(
                      (p) => p.id !== collabSelfPeerId && p.selectedTrackId === track.id,
                    )
                  : [];

              return (
                <div
                  key={track.id}
                  data-testid={`track-row-${track.id}`}
                  data-track-drop={trackDrop?.id === track.id ? (trackDrop.after ? 'after' : 'before') : undefined}
                  data-track-dragging={draggingTrackId === track.id ? 'true' : undefined}
                  data-reorder-track={track.id}
                  className="flex shrink-0"
                >
                  {/* STICKY LEFT TRACK HEADER (z-20, exact 2-part height matching right lane) */}
                  <div
                    data-testid={`track-header-${track.id}`}
                    {...trackDragHandlers(track.id)}
                    onDragOver={(e) => {
                      const pluginDrag = getActivePluginDrag();
                      const sendDrag = getActiveSendDrag();
                      if (pluginDrag) {
                        e.preventDefault();
                        const copy = pluginDrag.shiftOrigin || e.shiftKey;
                        e.dataTransfer.dropEffect = copy ? 'copy' : 'move';
                        setTrackPluginDrop({ trackId: track.id, label: pluginDrag.pluginName, copy });
                      } else if (sendDrag && sendDrag.sourceTrackId !== track.id) {
                        e.preventDefault();
                        const copy = sendDrag.shiftOrigin || e.shiftKey;
                        e.dataTransfer.dropEffect = copy ? 'copy' : 'move';
                        setTrackPluginDrop({ trackId: track.id, label: sendDrag.busName, copy });
                      }
                    }}
                    onDragLeave={(e) => {
                      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                        setTrackPluginDrop((cur) => (cur?.trackId === track.id ? null : cur));
                      }
                    }}
                    onDrop={(e) => {
                      const pluginDrag = getActivePluginDrag();
                      const sendDrag = getActiveSendDrag();
                      setTrackPluginDrop(null);
                      if (pluginDrag) {
                        e.preventDefault();
                        const copy = pluginDrag.shiftOrigin || e.shiftKey;
                        useDawStore.getState().transferPlugin(
                          pluginDrag.sourceTrackId,
                          pluginDrag.pluginId,
                          track.id,
                          undefined,
                          copy,
                        );
                        setActivePluginDrag(null);
                        return;
                      }
                      if (sendDrag) {
                        e.preventDefault();
                        const copy = sendDrag.shiftOrigin || e.shiftKey;
                        useDawStore.getState().transferSend(
                          sendDrag.sourceTrackId,
                          sendDrag.sendId,
                          track.id,
                          copy,
                        );
                        setActiveSendDrag(null);
                      }
                    }}
                    onContextMenu={e=>{e.preventDefault();openTrackMenu(track.id,e.clientX,e.clientY);}}
                    data-selected={isSelected ? 'true' : 'false'}
                    onClick={(e) =>
                      selectTrack(track.id, {
                        toggle: e.ctrlKey || e.metaKey,
                        range: e.shiftKey,
                      })
                    }
                    title="Drag to reorder · Shift+Drag to duplicate · Drop FX here · Double-click name to rename"
                    style={{ width: trackHeaderWidthPx }}
                    className={`track-label sticky left-0 z-20 shrink-0 border-b border-r border-white/[0.07] flex flex-col cursor-pointer transition-colors relative ${
                      trackPluginDrop?.trackId === track.id
                        ? trackPluginDrop.copy
                          ? 'ring-2 ring-inset ring-[#F2B15B]'
                          : 'ring-2 ring-inset ring-[#38B2C4]'
                        : ''
                    } ${
                      isPrimary
                        ? 'bg-studio-raised shadow-[inset_2px_0_0_#E59A3C,inset_0_1px_0_rgba(255,255,255,0.05)]'
                        : isSelected
                          ? 'bg-[#181B22] shadow-[inset_2px_0_0_#38B2C4,inset_0_1px_0_rgba(255,255,255,0.04)]'
                          : 'bg-studio-surface hover:bg-studio-surface'
                    }`}
                  >
                    {/* Right Column Resize Splitter */}
                    <div
                      role="separator"
                      aria-orientation="vertical"
                      aria-label={`Resize column on ${track.name}`}
                      onClick={(e) => e.stopPropagation()}
                      onPointerDown={handleColResizeDown}
                      onPointerMove={handleColResizeMove}
                      onPointerUp={handleColResizeUp}
                      className="absolute right-0 top-0 bottom-0 w-[4px] cursor-ew-resize hover:bg-[#E59A3C]/50 z-30 transition-colors"
                    />
                    {/* Primary Header Section — EXACTLY effectiveHeight (zoom-scaled) */}
                    <div
                      style={{ height: effectiveHeight }}
                      className="relative px-2.5 py-1.5 flex flex-col justify-between shrink-0 box-border"
                    >
                      {/* Row 1: Color Swatch + Name + Group + Delete */}
                      <div className="track-header-name flex items-center gap-1.5 min-w-0 h-[18px]">
                        <button type="button" data-track-grip aria-label={`Track options for ${track.name}`}
                          aria-haspopup="menu" aria-expanded={contextMenu?.trackId === track.id && !contextMenu.regionId}
                          onClick={e => {
                            e.stopPropagation();
                            const bounds = e.currentTarget.getBoundingClientRect();
                            openTrackMenu(track.id, bounds.left, bounds.bottom);
                          }}
                          title={`Drag to reorder ${track.name} · Click for track options`}
                          className="cursor-grab active:cursor-grabbing shrink-0 text-studio-muted">
                          <GripVertical size={14} />
                        </button>
                        <label className="track-color relative w-3 h-4 rounded shrink-0 overflow-hidden cursor-pointer" style={{backgroundColor:track.color}}
                          title={'Change color for '+track.name} onPointerDown={e=>e.stopPropagation()} onClick={e=>e.stopPropagation()}>
                          <input type="color" aria-label={'Track color for '+track.name} className="absolute inset-0 w-full h-full opacity-0"
                            value={track.color} onChange={e=>state().colorTrack(track.id,e.target.value)}/>
                        </label>
                        {isEditingName ? (
                          <input
                            type="text"
                            aria-label={`Edit name for ${track.name}`}
                            autoFocus
                            value={editingTrackName}
                            onClick={(e) => e.stopPropagation()}
                            onChange={(e) => setEditingTrackName(e.target.value)}
                            onBlur={() => commitTrackRename(track.id)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') commitTrackRename(track.id);
                              if (e.key === 'Escape') setEditingTrackId(null);
                            }}
                            className="flex-1 min-w-0 h-[18px] bg-studio-base border border-[#E59A3C]/60 rounded-[3px] px-1.5 text-[11px] text-studio-ink outline-none"
                          />
                        ) : (
                          <span
                            data-track-grip
                            title="Drag to reorder · Double-click to rename track"
                            onDoubleClick={(e) => {
                              e.stopPropagation();
                              setEditingTrackId(track.id);
                              setEditingTrackName(track.name);
                            }}
                            className={`text-[11px] font-medium truncate flex-1 min-w-0 ${
                              isSelected ? 'text-[#FFFFFF]' : 'text-[#E1E4EB]'
                            }`}
                          >
                            {track.name}
                          </span>
                        )}
                        {beatRegion && <button type="button" aria-label={'Beat info for '+track.name}
                          aria-expanded={inspectorOpen && infoRegionId === beatRegion.id} className="text-xs px-1 text-studio-accent"
                          onPointerDown={e=>e.stopPropagation()} onClick={e=>{
                            e.stopPropagation();
                            selectTrack(track.id);
                            useDawStore.setState({ inspectorOpen: true, beatInfoRegionId: inspectorOpen && infoRegionId === beatRegion.id ? null : beatRegion.id });
                          }}>Info</button>}
                        {track.groupId && (
                          <span
                            className="font-mono text-[9px] text-[#E59A3C] shrink-0 px-1"
                            title={`Linked Group ${track.groupId}`}
                          >
                            G{track.groupId}
                          </span>
                        )}
                        {remotePeersOnTrack.length > 0 && (
                          <div className="flex items-center gap-0.5 shrink-0" title={remotePeersOnTrack.map((p) => p.name).join(', ')}>
                            {remotePeersOnTrack.slice(0, 3).map((peer) => (
                              <span
                                key={peer.id}
                                className="w-2 h-2 rounded-full ring-1 ring-black/60"
                                style={{ backgroundColor: peer.color }}
                              />
                            ))}
                          </div>
                        )}
                        {recordTarget?.id === track.id && (
                          <span
                            data-testid={`track-rec-badge-${track.id}`}
                            title={track.recordArm ? 'Active recording destination' : 'Selected recording destination (will auto-arm on Record)'}
                            className={`px-1 py-[1px] rounded-[3px] text-[8px] font-bold tracking-wider shrink-0 border ${
                              track.recordArm
                                ? 'bg-[#D64550]/28 text-[#FCA5A5] border-[#D64550]/55'
                                : 'bg-[#D64550]/14 text-[#F47F88] border-[#D64550]/35'
                            }`}
                          >
                            REC
                          </span>
                        )}
                        <button
                          type="button"
                          aria-label={`Duplicate track ${track.name}`}
                          title={`Duplicate ${track.name} (with clips or settings & plug-ins only)`}
                          onPointerDown={(e) => e.stopPropagation()}
                          onClick={(e) => {
                            e.stopPropagation();
                            const bounds = e.currentTarget.getBoundingClientRect();
                            openTrackMenu(track.id, bounds.left, bounds.bottom);
                          }}
                          className="w-4 h-4 flex items-center justify-center rounded-[3px] text-[#7A808D] hover:text-[#38B2C4] hover:bg-[#38B2C4]/15 shrink-0 transition-colors"
                        >
                          <Copy className="w-2.5 h-2.5" />
                        </button>
                        <button
                          type="button"
                          aria-label={`Delete track ${track.name}`}
                          title={
                            arrangeTracks.length <= 1
                              ? 'At least one track must remain'
                              : `Delete track ${track.name}`
                          }
                          disabled={arrangeTracks.length <= 1}
                          onClick={(e) => {
                            e.stopPropagation();
                            confirmTrackRemoval([track.id]);
                          }}
                          className="track-delete w-4 h-4 flex items-center justify-center rounded-[3px] text-[#555A66] hover:text-[#F06C76] hover:bg-[#D64550]/15 disabled:opacity-25 disabled:pointer-events-none shrink-0 transition-colors"
                        >
                          <Trash2 className="w-2.5 h-2.5" />
                        </button>
                      </div>

                      {/* Row 2: Sculpted Recessed M/S/R/I/A Bank + Interactive dB Fader Scrub */}
                      <div className="track-header-controls flex items-center justify-between gap-1.5 h-[22px]">
                        <div className="hw-well flex items-center p-[2px] gap-[1px] rounded-[4px] shrink-0">
                          <button
                            type="button"
                            aria-label={`Mute track ${track.name}`}
                            aria-pressed={track.mute}
                            onClick={(e) => {
                              e.stopPropagation();
                              toggleTrackMuteLinked(track.id);
                            }}
                            className={`w-[20px] h-[18px] text-[9px] font-semibold rounded-[2.5px] transition-colors ${
                              track.mute
                                ? 'bg-[#38B2C4]/25 text-[#69CDDC] shadow-[inset_0_0_0_1px_rgba(56,178,196,0.45)]'
                                : 'text-studio-muted hover:text-white hover:bg-white/[0.06]'
                            }`}
                          >
                            M
                          </button>
                          <button
                            type="button"
                            aria-label={`Solo track ${track.name}`}
                            aria-pressed={track.solo}
                            onClick={(e) => {
                              e.stopPropagation();
                              toggleTrackSolo(track.id);
                            }}
                            className={`w-[20px] h-[18px] text-[9px] font-semibold rounded-[2.5px] transition-colors ${
                              track.solo
                                ? 'bg-[#E59A3C]/28 text-[#F5C075] shadow-[inset_0_0_0_1px_rgba(229,154,60,0.48)]'
                                : 'text-studio-muted hover:text-white hover:bg-white/[0.06]'
                            }`}
                          >
                            S
                          </button>
                          <button
                            type="button"
                            aria-label={`Arm record on ${track.name}`}
                            aria-pressed={track.recordArm}
                            onClick={(e) => {
                              e.stopPropagation();
                              updateTrack(track.id, { recordArm: !track.recordArm });
                            }}
                            className={`w-[20px] h-[18px] text-[9px] font-semibold rounded-[2.5px] transition-colors ${
                              track.recordArm
                                ? 'bg-[#D64550]/28 text-[#F47F88] shadow-[inset_0_0_0_1px_rgba(214,69,80,0.5)]'
                                : 'text-studio-muted hover:text-white hover:bg-white/[0.06]'
                            }`}
                          >
                            R
                          </button>
                          <button
                            type="button"
                            aria-label={`Input monitoring on ${track.name}`}
                            aria-pressed={track.inputMonitor}
                            onClick={(e) => {
                              e.stopPropagation();
                              updateTrack(track.id, { inputMonitor: !track.inputMonitor });
                            }}
                            className={`w-[20px] h-[18px] text-[9px] font-semibold rounded-[2.5px] transition-colors ${
                              track.inputMonitor
                                ? 'bg-[#E59A3C]/20 text-[#F2B15B] shadow-[inset_0_0_0_1px_rgba(229,154,60,0.4)]'
                                : 'text-studio-muted hover:text-white hover:bg-white/[0.06]'
                            }`}
                          >
                            I
                          </button>
                          <button
                            type="button"
                            aria-label={`Toggle automation lane on ${track.name}`}
                            aria-pressed={track.showAutomation}
                            title="Toggle Volume Automation Lane"
                            onClick={(e) => {
                              e.stopPropagation();
                              toggleTrackAutomationVisible(track.id);
                            }}
                            className={`w-[20px] h-[18px] text-[9px] font-semibold rounded-[2.5px] transition-colors ${
                              track.showAutomation
                                ? 'bg-[#38B2C4]/22 text-[#69CDDC] shadow-[inset_0_0_0_1px_rgba(56,178,196,0.4)]'
                                : 'text-studio-muted hover:text-white hover:bg-white/[0.06]'
                            }`}
                          >
                            A
                          </button>
                        </div>

                        <label className="flex items-center gap-1 min-w-0 ml-auto" onClick={e => e.stopPropagation()}>
                          <input type="range" min={-72} max={6} step={0.1} value={track.faderDb}
                            aria-label={`Track volume ${track.name}`} aria-valuetext={formatDb(track.faderDb) + ' dB'}
                            title="Track volume · Double-click for 0 dB" className="mono-slider w-16 min-w-0"
                            onChange={e => setTrackFaderLinked(track.id, Number(e.target.value))}
                            onDoubleClick={() => setTrackFaderLinked(track.id, 0)} />
                          <span className="font-mono text-[9px] whitespace-nowrap">{formatDb(track.faderDb)} dB</span>
                        </label>
                      </div>

                      {/* Row 3: Live LED Meter + Dynamic Output Bus Label */}
                      <div className="track-header-meter flex items-center justify-between gap-2 h-[14px]">
                        <LedMeterCanvas
                          trackIndex={track.index}
                          width={Math.max(52, trackHeaderWidthPx - 108)}
                          height={7}
                          orientation="horizontal"
                        />
                        <span
                          title={`Output: ${busLabel}`}
                          className="text-[8.5px] font-mono text-[#767B88] truncate max-w-[78px] text-right"
                        >
                          {busLabel}
                        </span>
                      </div>

                      {/* Bottom Row Height Drag Handle */}
                      <div
                        role="separator"
                        aria-orientation="horizontal"
                        aria-label={`Resize height of ${track.name}`}
                        title="Drag vertically to resize track row height"
                        onClick={(e) => e.stopPropagation()}
                        onPointerDown={(e) => handleRowResizeDown(e, track)}
                        onPointerMove={handleRowResizeMove}
                        onPointerUp={handleRowResizeUp}
                        className="absolute left-0 right-0 bottom-0 h-[5px] cursor-ns-resize hover:bg-[#E59A3C]/55 transition-colors z-30"
                      />
                    </div>

                    {/* Automation Header Section — EXACTLY AUTO_LANE_HEIGHT (36px), aligned 1:1 with right automation lane */}
                    {track.showAutomation && (
                      <div
                        data-testid={`track-auto-header-${track.id}`}
                        style={{ height: AUTO_LANE_HEIGHT }}
                        className="px-2.5 border-t border-white/[0.05] bg-studio-base flex items-center justify-between gap-2 shrink-0 box-border"
                      >
                        <span className="text-[9.5px] font-medium text-[#5CC5D6] whitespace-nowrap">
                          Vol Auto
                        </span>
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            title="Reset volume automation lane to current fader level"
                            onClick={(e) => {
                              e.stopPropagation();
                              useDawStore.getState().clearTrackAutomation(track.id);
                            }}
                            className="hw-well h-5 px-1.5 rounded-[4px] border border-white/[0.06] text-[8.5px] text-studio-muted hover:text-white transition-colors"
                          >
                            Reset
                          </button>
                          <select
                            aria-label={`Automation mode for ${track.name}`}
                            value={track.automationMode}
                            onClick={(e) => e.stopPropagation()}
                            onChange={(e) =>
                              updateTrack(track.id, {
                                automationMode: e.target.value as Track['automationMode'],
                              })
                            }
                            className="hw-well border border-white/[0.07] rounded-[4px] text-[9px] text-[#F2B15B] px-1.5 h-5"
                          >
                            <option value="Off">Off</option>
                            <option value="Read">Read</option>
                            <option value="Touch">Touch</option>
                            <option value="Latch">Latch</option>
                          </select>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* RIGHT TIMELINE LANE (z-0, exact 2-part height matching left header) */}
                  <div
                    data-testid={`track-lane-${track.id}`}
                    onContextMenu={e => {
                      e.preventDefault();
                      selectTrack(track.id);
                      selectRegion(null);
                      arrangeRef.current?.focus({ preventScroll: true });
                      const clickBeat = snapBeat(clamp((e.clientX - e.currentTarget.getBoundingClientRect().left) / zoomPxPerBeat, 0, totalBeats), snap, timeSigNum);
                      setContextMenu({ x: e.clientX, y: e.clientY, trackId: track.id, clickBeat });
                    }}
                    onPointerDown={(e) => {
                      if (e.button !== 0) return;
                      e.preventDefault();
                      arrangeRef.current?.focus({ preventScroll: true });
                      laneDownRef.current = { trackId: track.id, x: e.clientX, y: e.clientY };
                      const lanesEl = timelineLanesRef.current;
                      if (!lanesEl) return;
                      const lanesRect0 = lanesEl.getBoundingClientRect();
                      const startX = clamp(
                        e.clientX - lanesRect0.left - trackHeaderWidthPx,
                        0,
                        timelineWidth,
                      );
                      const startY = clamp(e.clientY - lanesRect0.top, 0, lanesRect0.height);
                      const additive = e.shiftKey || e.ctrlKey || e.metaKey;
                      const baseIds = selectedRegionIds;
                      let moved = false;

                      const onMove = (ev: PointerEvent) => {
                        if (!moved && Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) < 5) {
                          return;
                        }
                        moved = true;
                        const lanesRect = lanesEl.getBoundingClientRect();
                        const curX = clamp(
                          ev.clientX - lanesRect.left - trackHeaderWidthPx,
                          0,
                          timelineWidth,
                        );
                        const curY = clamp(ev.clientY - lanesRect.top, 0, lanesRect.height);
                        const box = normalizeMarqueeBox(startX, startY, curX, curY);
                        setMarqueeBox({
                          left: box.left,
                          top: box.top,
                          width: box.right - box.left,
                          height: box.bottom - box.top,
                        });

                        const regionNodes = lanesEl.querySelectorAll<HTMLElement>('[data-region-id]');
                        const hitIds: string[] = [];
                        regionNodes.forEach((node) => {
                          const rid = node.dataset.regionId;
                          if (!rid) return;
                          const nr = node.getBoundingClientRect();
                          const rLeft = nr.left - lanesRect.left - trackHeaderWidthPx;
                          const rTop = nr.top - lanesRect.top;
                          if (
                            rectsIntersect(box, {
                              left: rLeft,
                              top: rTop,
                              right: rLeft + nr.width,
                              bottom: rTop + nr.height,
                            })
                          ) {
                            hitIds.push(rid);
                          }
                        });
                        setSelectedRegions(
                          additive ? Array.from(new Set([...baseIds, ...hitIds])) : hitIds,
                        );
                      };

                      const onUp = () => {
                        window.removeEventListener('pointermove', onMove);
                        window.removeEventListener('pointerup', onUp);
                        window.removeEventListener('pointercancel', onUp);
                        setMarqueeBox(null);
                      };

                      window.addEventListener('pointermove', onMove);
                      window.addEventListener('pointerup', onUp);
                      window.addEventListener('pointercancel', onUp);
                    }}
                    onPointerUp={(e) => {
                      const d = laneDownRef.current;
                      laneDownRef.current = null;
                      if (!d || d.trackId !== track.id) return;
                      if (Math.hypot(e.clientX - d.x, e.clientY - d.y) >= 5) return;
                      if (e.ctrlKey || e.metaKey || e.shiftKey) {
                        selectTrack(track.id, {
                          toggle: e.ctrlKey || e.metaKey,
                          range: e.shiftKey,
                        });
                        return;
                      }
                      selectTrack(track.id);
                      selectRegion(null);
                      const rect = e.currentTarget.getBoundingClientRect();
                      const clickBeat = snapBeat(
                        clamp((e.clientX - rect.left) / zoomPxPerBeat, 0, totalBeats),
                        snap,
                        timeSigNum,
                      );
                      seekToBeat(clickBeat);
                    }}
                    style={{ width: timelineWidth }}
                    className={`relative z-0 shrink-0 border-b border-white/[0.05] flex flex-col transition-colors ${
                      isSelected ? 'bg-[#12151B]' : 'bg-studio-base'
                    }`}
                  >
                    {/* Two repeating lines replace one DOM element per bar per track. */}
                    <div className="absolute inset-0 pointer-events-none" aria-hidden="true" style={{
                      backgroundImage: 'linear-gradient(to right, #ffffff0a 1px, transparent 1px), linear-gradient(to right, #ffffff08 1px, transparent 1px)',
                      backgroundSize: `${barWidth * 4}px 100%, ${barWidth}px 100%`,
                    }} />

                    {/* Primary Regions Lane — EXACTLY effectiveHeight (zoom-scaled) */}
                    <div
                      data-region-lane={track.id}
                      onDoubleClick={(e) => {
                        if (e.target !== e.currentTarget) return;
                        const rect = e.currentTarget.getBoundingClientRect();
                        const beat = snapBeat(
                          clamp((e.clientX - rect.left) / zoomPxPerBeat, 0, totalBeats),
                          snap,
                          timeSigNum,
                        );
                        createRegionOnTrack(track.id, beat);
                      }}
                      style={{ height: effectiveHeight }}
                      className={`relative w-full shrink-0 transition-opacity ${
                        isDimmedByMuteOrSolo ? 'opacity-40' : 'opacity-100'
                      } ${
                        regionPreview?.some((p) => p.trackId === track.id && p.region.trackId !== track.id)
                          ? 'bg-[#38B2C4]/[0.07] ring-1 ring-inset ring-[#38B2C4]/50'
                          : ''
                      }`}
                    >
                      {trackRegions.length === 0 && !regionPreview?.some(p => p.trackId === track.id) && !(isRecording && activeRecordTrackId === track.id) && (
                        <button
                          type="button"
                          aria-label={
                            track.kind === 'audio'
                              ? `Import audio stem on ${track.name}`
                              : `Add clip on ${track.name}`
                          }
                          onPointerDown={(e) => e.stopPropagation()}
                          onPointerUp={(e) => e.stopPropagation()}
                          onClick={(e) => {
                            e.stopPropagation();
                            if (track.kind === 'audio') {
                              void importLocalAudioToTrack(track.id, 0);
                            } else {
                              createRegionOnTrack(track.id, 0);
                            }
                          }}
                          className="absolute left-3 top-1/2 -translate-y-1/2 h-6 px-2.5 flex items-center gap-1 rounded-[5px] border border-dashed border-white/[0.12] bg-studio-surface/80 hover:border-[#E59A3C]/50 hover:text-[#F2B15B] text-[10px] text-studio-muted transition-colors"
                        >
                          <Plus className="w-3 h-3" />
                          <span>
                            {phoneLayout === 'desktop'
                              ? (track.kind === 'midi' ? 'Add MIDI Pattern' : 'Import Audio Stem / Clip...')
                              : (track.kind === 'midi' ? 'Add MIDI' : 'Import audio')}
                          </span>
                        </button>
                      )}

                      {trackRegions.map((region) => {
                        const left = region.startBeat * zoomPxPerBeat;
                        const width = Math.max(22, region.durationBeats * zoomPxPerBeat);
                        const rSelected =
                          region.id === selectedRegionId || selectedRegionIds.includes(region.id);
                        return (
                          <div
                            key={region.id}
                            data-keep-dark="true"
                            data-testid={`region-${region.id}`}
                            data-region-id={region.id}
                            data-start-beat={region.startBeat}
                            data-duration-beats={region.durationBeats}
                            role="button"
                            tabIndex={0}
                            aria-label={`${region.kind === 'audio' ? 'Audio' : 'MIDI'} region ${region.name}`}
                            title="Drag to move between compatible tracks · Hold Alt or Option for free placement · Escape to cancel"
                            onPointerDown={(e) => handleRegionPointerDown(e, region, 'move')}
                            onPointerMove={handleRegionPointerMove}
                            onPointerUp={(e) => handleRegionPointerUp(e, region)}
                            onPointerCancel={cancelCapturedRegion}
                            onLostPointerCapture={cancelCapturedRegion}
                            onFocus={() => {
                              if (!useDawStore.getState().selectedRegionIds.includes(region.id)) selectRegion(region.id);
                            }}
                            onDoubleClick={(e) => {
                              e.stopPropagation();
                              selectRegion(region.id);
                              setActiveEditorTab(region.kind === 'midi' ? 'keymatrix' : 'waveform');
                            }}
                            onContextMenu={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              arrangeRef.current?.focus({ preventScroll: true });
                              if (!selectedRegionIds.includes(region.id)) selectRegion(region.id);
                              const rect = e.currentTarget.getBoundingClientRect();
                              const clickBeat = snapBeat(
                                region.startBeat + clamp(e.clientX - rect.left, 0, rect.width) / zoomPxPerBeat,
                                snap,
                                timeSigNum,
                              );
                              const localBeat=clamp(e.clientX-rect.left,0,rect.width)/zoomPxPerBeat;
                              const edge=region.kind!=='audio' ? undefined : localBeat<region.fadeInBeats ? 'in' : localBeat>region.durationBeats-region.fadeOutBeats ? 'out' : undefined;
                              setContextMenu({ x: e.clientX, y: e.clientY, regionId: region.id, trackId: track.id, clickBeat,edge });
                            }}
                            style={{
                              left,
                              width,
                              top: 4,
                              zIndex: rSelected ? 1 : undefined,
                              opacity: rSelected && regionPreview?.length ? 0.25 : undefined,
                              cursor: rSelected && regionPreview?.length === 0 ? 'not-allowed' : undefined,
                              touchAction: 'none',
                              height: effectiveHeight - 8,
                              backgroundColor: `${region.color}20`,
                              borderColor: rSelected ? 'rgba(244, 245, 247, 0.92)' : `${region.color}78`,
                              boxShadow: rSelected
                                ? '0 4px 16px rgba(0, 0, 0, 0.52), inset 0 1px 0 rgba(255, 255, 255, 0.22)'
                                : '0 2px 6px rgba(0, 0, 0, 0.35), inset 0 1px 0 rgba(255, 255, 255, 0.14)',
                            }}
                            className={`absolute rounded-[5px] border overflow-hidden flex flex-col cursor-grab active:cursor-grabbing transition-[border-color,box-shadow] duration-150 ${
                              region.muted ? 'opacity-40' : 'opacity-100'
                            }`}
                          >
                            {/* Satin tinted region title bar */}
                            <div
                              className="h-[19px] px-2 flex items-center justify-between gap-1 shrink-0"
                              style={{
                                background: `linear-gradient(180deg, ${region.color}D8 0%, ${region.color}A8 100%)`,
                              }}
                            >
                              <span className="text-[9.5px] font-semibold text-white truncate drop-shadow-[0_1px_1px_rgba(0,0,0,0.45)]">
                                {region.name}
                              </span>
                              <div className="flex items-center gap-1 shrink-0">
                                {region.takeFolder && (
                                  <Layers
                                    className="w-2.5 h-2.5 text-white drop-shadow-[0_1px_1px_rgba(0,0,0,0.45)]"
                                    aria-label="Take Folder"
                                  />
                                )}
                                {region.detectedBpm && (
                                  <span className="font-mono tabular-nums text-[8.5px] font-semibold text-white/95 drop-shadow-[0_1px_1px_rgba(0,0,0,0.45)]">
                                    {region.detectedBpm}
                                  </span>
                                )}
                              </div>
                            </div>

                            {/* Waveform / MIDI Preview Canvas */}
                            <div className="flex-1 min-h-0 relative bg-[#0B0C0F]/45">
                              <RegionWaveformCanvas
                                region={region}
                                widthPx={width - 2}
                                heightPx={effectiveHeight - 29}
                                zoomPxPerBeat={zoomPxPerBeat}
                                verticalZoom={verticalZoom}
                                selected={rSelected}
                              />
                            </div>

                            {/* Audio fade-in & fade-out corner handles */}
                            {region.kind==='audio' && (['in','out'] as const).map(side=>{
                              const start=side==='in', length=start?region.fadeInBeats:region.fadeOutBeats;
                              const position=Math.min(Math.max(0,width-12),length/region.durationBeats*width);
                              const curve = (start ? region.fadeInCurve : region.fadeOutCurve) ?? 0;
                              const curveKey = start ? 'fadeInCurve' : 'fadeOutCurve';
                              return <React.Fragment key={side}>
                                {length > 0 && <button type="button" className="timeline-curve-grip"
                                  aria-label={`Adjust fade ${side} curve for ${region.name}`}
                                  title={`Fade ${side} curve ${curve.toFixed(2)} · drag vertically or use arrow keys`}
                                  style={{ [start?'left':'right']: Math.max(0, length/region.durationBeats*width/2-5),
                                    top: 19+(effectiveHeight-29)*(1-.5**(2**curve))-5 }}
                                  onPointerDown={e=>{
                                    if (e.button !== 0) return;
                                    e.preventDefault(); e.stopPropagation(); e.currentTarget.setPointerCapture(e.pointerId);
                                    if (e.altKey) { updateRegion(region.id,start?{fadeInBeats:0}:{fadeOutBeats:0,crossfadeOutBeats:0}); return; }
                                    curveDrag.current={y:e.clientY,curve}; selectRegion(region.id);
                                  }}
                                  onPointerMove={e=>{
                                    if (!curveDrag.current || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
                                    e.stopPropagation();
                                    updateRegion(region.id,{[curveKey]:clamp(curveDrag.current.curve+(e.clientY-curveDrag.current.y)/48,-1,1)});
                                  }}
                                  onLostPointerCapture={()=>{curveDrag.current=null;}}
                                  onPointerUp={e=>e.stopPropagation()} onClick={e=>e.stopPropagation()}
                                  onKeyDown={e=>{
                                    if (!['ArrowUp','ArrowDown'].includes(e.key)) return;
                                    e.preventDefault(); e.stopPropagation();
                                    updateRegion(region.id,{[curveKey]:clamp(curve+(e.key==='ArrowUp'?-.05:.05),-1,1)});
                                  }}
                                />}
                                <button type="button" className="timeline-fade-grip"
                                aria-label={`Fade ${side} handle for ${region.name}`}
                                title={`Drag to set fade ${side} · Right-click for options`}
                                style={{[start?'left':'right']:position,top:start?1:Math.min(15,Math.max(1,effectiveHeight-21))}}
                                onPointerDown={e=>handleRegionPointerDown(e,region,start?'fade-in':'fade-out')}
                                onPointerMove={e=>{e.stopPropagation();handleRegionPointerMove(e);}}
                                onPointerUp={e=>{e.stopPropagation();handleRegionPointerUp(e,region);}}
                                onPointerCancel={cancelCapturedRegion}
                                onClick={e=>e.stopPropagation()}
                                onDoubleClick={e=>{e.stopPropagation();setFadeSide(side);setFadeIds([region.id]);}}
                                onContextMenu={e=>{e.preventDefault();e.stopPropagation();selectRegion(region.id);
                                  setContextMenu({x:e.clientX,y:e.clientY,trackId:track.id,regionId:region.id,edge:side,clickBeat:region.startBeat});}}>
                                {start?'◢':'◣'}</button></React.Fragment>;
                            })}

                            {/* Non-destructive left & right trim handles */}
                            <div
                              onPointerDown={(e) => handleRegionPointerDown(e, region, 'trim-left')}
                              onPointerMove={handleRegionPointerMove}
                              onPointerUp={(e) => handleRegionPointerUp(e, region)}
                              title="Drag to trim region start"
                              className="absolute left-0 bottom-0 top-[30px] w-1.5 cursor-ew-resize hover:bg-white/35 transition-colors"
                            />
                            <div
                              onPointerDown={(e) => handleRegionPointerDown(e, region, 'trim-right')}
                              onPointerMove={handleRegionPointerMove}
                              onPointerUp={(e) => handleRegionPointerUp(e, region)}
                              title="Drag to trim region end"
                              className="absolute right-0 bottom-0 top-[30px] w-1.5 cursor-ew-resize hover:bg-white/35 transition-colors"
                            />
                          </div>
                        );
                      })}
                      {/* The captured clip stays mounted until release, even across tracks. */}
                      {regionPreview?.filter(p => p.trackId === track.id).map(({ region, startBeat, copy }) => {
                        const width = Math.max(22, region.durationBeats * zoomPxPerBeat);
                        return (
                          <div key={region.id} data-region-preview={region.id} data-start-beat={startBeat}
                            aria-hidden="true" data-keep-dark="true"
                            className={`pointer-events-none absolute z-10 flex flex-col overflow-hidden rounded-[5px] border bg-[#10151C]/90 shadow-lg ${
                              copy ? 'border-[#F2B15B]' : 'border-white'
                            }`}
                            style={{ left: startBeat * zoomPxPerBeat, width, top: 4, height: effectiveHeight - 8 }}>
                            <div className="h-[19px] shrink-0 truncate px-2 text-[10px] font-semibold leading-[19px] text-white"
                              style={{ backgroundColor: region.color + 'C0' }}>
                              {copy ? 'COPY · ' : ''}{track.name} · Beat {Number(startBeat.toFixed(3))} · {region.name}
                            </div>
                            <div className="relative min-h-0 flex-1">
                              <RegionWaveformCanvas region={region} widthPx={width - 2} heightPx={effectiveHeight - 29}
                                zoomPxPerBeat={zoomPxPerBeat} verticalZoom={verticalZoom} selected />
                            </div>
                          </div>
                        );
                      })}
                      {/* Live Real-Time Vocal / Audio Recording Clip + Count-In Bar Overlay */}
                      {isRecording && activeRecordTrackId === track.id && track.kind === 'audio' && (
                        <LiveRecordingClipOverlay
                          startBeat={activeRecordBeatStart ?? 0}
                          heightPx={effectiveHeight}
                          zoomPxPerBeat={zoomPxPerBeat}
                          trackName={track.name}
                        />
                      )}
                      {/* Bottom lane resize edge */}
                      <div
                        role="separator"
                        aria-orientation="horizontal"
                        aria-label={`Resize lane height of ${track.name}`}
                        onPointerDown={(e) => handleRowResizeDown(e, track)}
                        onPointerMove={handleRowResizeMove}
                        onPointerUp={handleRowResizeUp}
                        className="absolute left-0 right-0 bottom-0 h-[4px] cursor-ns-resize hover:bg-[#E59A3C]/35 transition-colors z-10"
                      />
                    </div>

                    {/* Interactive Volume Automation Lane — EXACTLY AUTO_LANE_HEIGHT (36px) */}
                    {track.showAutomation && lane && (
                      <div
                        data-testid={`track-auto-lane-${track.id}`}
                        onPointerDown={(e) => handleAutoPointerDown(e, track.id)}
                        onPointerMove={handleAutoPointerMove}
                        onPointerUp={handleAutoPointerUp}
                        title="Click or drag to edit volume automation · Right-click a node to remove"
                        style={{ height: AUTO_LANE_HEIGHT }}
                        className={`w-full shrink-0 bg-studio-base border-t border-white/[0.05] relative cursor-crosshair box-border transition-opacity ${
                          track.automationMode === 'Off' ? 'opacity-40' : 'opacity-100'
                        }`}
                      >
                        <svg width={timelineWidth} height={AUTO_LANE_HEIGHT} className="block overflow-visible">
                          <polyline
                            fill="none"
                            stroke="#38B2C4"
                            strokeWidth={1.5}
                            points={lane.points
                              .map(
                                (p) =>
                                  `${(p.beat * zoomPxPerBeat).toFixed(1)},${((1 - p.value) * (AUTO_LANE_HEIGHT - 8) + 4).toFixed(1)}`,
                              )
                              .join(' ')}
                          />
                          {lane.points.map((p) => (
                            <circle
                              key={p.id}
                              cx={p.beat * zoomPxPerBeat}
                              cy={(1 - p.value) * (AUTO_LANE_HEIGHT - 8) + 4}
                              r={3.5}
                              fill="#E59A3C"
                              stroke="#090A0C"
                              strokeWidth={1.25}
                              onContextMenu={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                removeAutomationPoint(track.id, p.id);
                              }}
                            />
                          ))}
                        </svg>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      <dialog ref={deleteDialog} className="fade-editor" aria-labelledby="delete-track-title"
        onClose={() => {
          if (!deleteDialog.current?.open) setDeleteRequest(null);
        }} onKeyDown={e => e.stopPropagation()}>
        <h2 id="delete-track-title">Delete {deleteIds.length === 1 ? 'track' : 'tracks'}?</h2>
        <p>{deleteRequest?.tracks.filter(t => deleteIds.includes(t.id)).map(t => t.name).join(', ')} and all clips on
          {deleteIds.length === 1 ? ' this track' : ' these tracks'} will be removed.</p>
        <footer>
          <button autoFocus onClick={() => deleteDialog.current?.close()}>Cancel</button>
          <button onClick={() => {
            deleteDialog.current?.close();
            if (!deleteRequest) return;
            const current = state();
            // A delayed dialog must not delete identically named tracks in a new session.
            if (current.tracks !== deleteRequest.tracks || current.currentBundleDir !== deleteRequest.bundleDir) {
              current.showToast('Tracks kept. The session changed. Review the tracks and retry.');
              return;
            }
            if (deleteIds.length === 1) void deleteTrack(deleteIds[0]);
            else void deleteSelectedTracks(deleteIds);
          }}>Delete</button>
        </footer>
      </dialog>
      {fadeIds.length>0 && fadeIds.every(id=>regions.some(r=>r.id===id)) && <FadeEditor side={fadeSide} clips={fadeIds.map(id=>regions.find(r=>r.id===id)!)} close={()=>{setFadeIds([]);setFadeSide(undefined);}}/>}
      {contextMenu && (
        <div ref={menuRef} popover="manual" tabIndex={-1} role="menu" aria-label="Timeline commands" className="studio-menu-surface timeline-menu"
          style={{left:Math.max(4,Math.min(contextMenu.x,window.innerWidth-260)),top:contextMenu.y}}>
          <div className="studio-menu-title timeline-menu-title">{contextMenu.edge ? 'Fade '+contextMenu.edge+' · '+activeClip?.name :
            !contextMenu.regionId ? targetTrack?.name : selected.length>1 ? selected.length+' selected clips' : activeClip?.name}</div>
          <div className="timeline-menu-items">
          {!contextMenu.regionId ? trackCommands.map(c=><button key={c.label} role="menuitem" disabled={c.disabled} data-tone={c.label === 'Delete track' ? 'danger' : undefined} onClick={()=>{closeMenu();c.run();}}>{c.label}</button>) :
            contextMenu.edge && activeClip ? <>
              {(['Pitch','Rate'] as const).map(property => {
                const key = `fade${contextMenu.edge === 'in' ? 'In' : 'Out'}${property}` as const;
                const pitch = property === 'Pitch';
                const value = activeClip[key] ?? (pitch ? 0 : 1);
                return <label className="fade-menu-control" key={key}>
                  <span>{pitch ? 'Edge pitch' : 'Edge speed'} <output>{value.toFixed(pitch ? 1 : 2)}{pitch ? ' st' : '×'}</output></span>
                  <input type="range" aria-label={pitch ? 'Edge pitch' : 'Edge speed'} min={pitch ? -12 : .5}
                    max={pitch ? 12 : 2} step={pitch ? .1 : .01} value={value}
                    onChange={e=>updateRegion(activeClip.id,{[key]:Number(e.target.value)})}/>
                </label>;
              })}
              <button role="menuitem" onClick={()=>{
                updateRegion(activeClip.id,{fadeInBeats:activeClip.fadeOutBeats,fadeOutBeats:activeClip.fadeInBeats,
                  fadeInMode:activeClip.fadeOutMode,fadeOutMode:activeClip.fadeInMode,fadeInCurve:activeClip.fadeOutCurve,fadeOutCurve:activeClip.fadeInCurve,
                  fadeInPitch:activeClip.fadeOutPitch,fadeOutPitch:activeClip.fadeInPitch,
                  fadeInRate:activeClip.fadeOutRate,fadeOutRate:activeClip.fadeInRate,crossfadeOutBeats:0});
                closeMenu();
              }}>Reverse fades · swap ends</button>
              <button role="menuitem" onClick={()=>{setFadeSide(contextMenu.edge);setFadeIds([activeClip.id]);closeMenu();}}>Edit fade {contextMenu.edge}…</button>
              <button role="menuitem" onClick={()=>{updateRegion(activeClip.id,contextMenu.edge==='in'?{fadeInBeats:0}:{fadeOutBeats:0,crossfadeOutBeats:0});closeMenu();}}>Remove fade {contextMenu.edge}</button>
              <button role="menuitem" onClick={()=>setContextMenu({...contextMenu,edge:undefined})}>All clip commands…</button>
            </> : <>
          <button role="menuitem" onClick={() => {
            seekToBeat(contextMenu.clickBeat); if (!isPlaying) togglePlay(); closeMenu();
          }}>Play from here</button>
          {commands.map(c => (
            <button key={c.key} role="menuitem" disabled={!c.enabled}
              data-tone={c.key === 'Backspace' ? 'danger' : undefined}
              onClick={() => { c.run(); closeMenu(); }}>
              <span>{c.label}</span><kbd>{c.key.replace('Mod', /Mac/.test(navigator.platform) ? '⌘' : 'Ctrl').replace('ArrowLeft', '←').replace('ArrowRight', '→')}</kbd>
            </button>
          ))}</>}
          </div>
        </div>
      )}
    </section>
  );
};
