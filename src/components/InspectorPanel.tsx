import {TrackPresetLibrary} from './TrackPresetLibrary';
import { createPortal } from 'react-dom';
import React, { useEffect, useRef, useState } from 'react';
import { Activity, Copy, ExternalLink, Plus, Power, Trash2 } from 'lucide-react';
import { STOCK_PLUGIN_CATALOG, SYNTH_PATCH_CATALOG } from '../data/defaultSession';
import { AUX_SIDECHAIN_LOOP, auxSidechainFeedbackSources, blockedAuxDestinations, supportsExternalSidechain } from '../engine/auxRouting';
import { engineBridge } from '../engine/tauriBridge';
import { useDawStore } from '../store/useDawStore';
import type { SynthPatch, Track } from '../types/daw';
import { formatDb, formatPan } from '../utils/dawMath';
import { ChannelFader, LedMeterCanvas, RotaryKnob } from './HardwareControls';
import { usePhoneViewport } from './usePhoneLayout';

interface MiniStripProps {
  track: Track;
  isDestination?: boolean;
}

const InspectorStrip: React.FC<MiniStripProps> = ({ track, isDestination = false }) => {
  const tracks = useDawStore((s) => s.tracks);
  const live = useDawStore(s => s.cleanLogicPlayback ? s.monitoredInserts : null);
  const updateTrack = useDawStore((s) => s.updateTrack);
  const setTrackFaderLinked = useDawStore((s) => s.setTrackFaderLinked);
  const toggleTrackMuteLinked = useDawStore((s) => s.toggleTrackMuteLinked);
  const toggleTrackSolo = useDawStore((s) => s.toggleTrackSolo);
  const addStockPlugin = useDawStore((s) => s.addStockPlugin);
  const addExternalPlugin = useDawStore((s) => s.addExternalPlugin);
  const externalPlugins = useDawStore((s) => s.externalPlugins);
  const setPluginManagerModalOpen = useDawStore((s) => s.setPluginManagerModalOpen);
  const togglePluginBypass = useDawStore((s) => s.togglePluginBypass);
  const removePlugin = useDawStore((s) => s.removePlugin);
  const openPluginWindow = useDawStore((s) => s.openPluginWindow);
  const addSend = useDawStore((s) => s.addSend);
  const setTrackSynthPatch = useDawStore((s) => s.setTrackSynthPatch);
  const importLocalAudioToTrack = useDawStore((s) => s.importLocalAudioToTrack);
  const updateSend = useDawStore((s) => s.updateSend);
  const removeSend = useDawStore((s) => s.removeSend);
  const setPluginSidechain = useDawStore((s) => s.setPluginSidechain);
  const reorderPlugins = useDawStore((s) => s.reorderPlugins);
  const { layout: phoneLayout, height: viewportHeight, width: viewportWidth } = usePhoneViewport();
  const phoneStudio = phoneLayout !== 'desktop';
  const phoneFaderHeight = phoneStudio
    ? (viewportHeight <= 520 || viewportWidth <= 360 ? 44 : viewportHeight <= 860 ? 56 : 72)
    : 88;
  const [showAddMenu, setShowAddMenu] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: 0, top: 0 });
  useEffect(() => {
    if (!showAddMenu) return;
    const dismiss = (event: PointerEvent) => {
      if (!menu.current?.contains(event.target as Node) && !trigger.current?.contains(event.target as Node)) setShowAddMenu(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setShowAddMenu(false); trigger.current?.focus(); }
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('keydown', escape);
    };
  }, [showAddMenu]);
  const [pluginFilter, setPluginFilter] = useState('');
  const [dragIdx, setDragIdx] = useState<number | null>(null);

  const auxTracks = tracks.filter((t) => t.kind === 'aux');
  const selected = useDawStore(s => s.selectedTrackIds);
  const blocked = React.useMemo(() => blockedAuxDestinations(
    tracks, selected.includes(track.id) ? selected : [track.id],
  ), [tracks, selected, track.id]);
  const sidechainCandidates = tracks.filter(
    (t) => t.id !== track.id && (t.kind === 'audio' || t.kind === 'midi' || t.kind === 'aux'),
  );
  const primaryDyn = track.inserts.find(supportsExternalSidechain);
  const feedbackKeys = React.useMemo(() => primaryDyn
    ? auxSidechainFeedbackSources(tracks, track.id)
    : new Set<string>(), [primaryDyn, tracks, track.id]);

  return (
    <div
      className={`inspector-strip flex-1 min-w-0 flex flex-col ${
        isDestination ? 'inspector-destination border-l border-white/[0.06] bg-studio-base' : 'bg-[#131417]'
      }`}
    >
      {/* Strip top header */}
      <div className="inspector-head px-2 py-1.5 border-b border-white/[0.06] bg-studio-surface">
        <div className="h-[2px] w-full mb-1.5 rounded-full opacity-90" style={{ backgroundColor: track.color }} />
        <div className="text-[10.5px] font-semibold text-studio-ink truncate" title={track.name}>
          {track.name}
        </div>
        <div className="inspector-source text-[9px] text-studio-muted truncate mt-0.5">
          {isDestination ? 'Output Dest' : track.inputSource}
        </div>
        <div className="inspector-actions">
        {!isDestination && track.kind === 'audio' && <TrackPresetLibrary key={track.id} track={track}/>}
        {!isDestination && track.kind === 'midi' && (
          <select
            aria-label={`Synth patch for ${track.name}`}
            value={track.synthPatch ?? 'analog-pad'}
            onChange={(e) => setTrackSynthPatch(track.id, e.target.value as SynthPatch)}
            className="mt-1.5 w-full h-5 px-1.5 rounded bg-studio-base border border-white/[0.08] text-[9.5px] font-mono text-[#E59A3C]"
          >
            {SYNTH_PATCH_CATALOG.map((p) => (
              <option key={p.kind} value={p.kind}>
                {p.label}
              </option>
            ))}
          </select>
        )}
        {!isDestination && track.kind === 'audio' && (
          <button
            type="button"
            onClick={() => void importLocalAudioToTrack(track.id)}
            aria-label="Import Audio File..."
            className="mt-1.5 w-full min-h-5 px-1 rounded bg-[#142026] hover:bg-[#1A2B33] border border-[#38B2C4]/35 text-[9.5px] font-medium text-[#6FD4E2]"
          >
            + Import audio…
          </button>
        )}
        </div>
      </div>

      <div className="inspector-body">
      {/* Trim + Polarity Invert (Ø) */}
      <div className="inspector-trim px-2 py-2 border-b border-white/[0.05] flex items-center justify-between gap-1">
        <RotaryKnob
          label="Trim"
          value={track.trimDb}
          min={-24}
          max={24}
          defaultValue={0}
          step={0.5}
          size={phoneStudio ? 44 : 26}
          bipolar
          accent="neutral"
          displayValue={`${formatDb(track.trimDb)}`}
          onChange={(v) => updateTrack(track.id, { trimDb: v })}
        />
        <button
          type="button"
          aria-label={`Polarity Invert on ${track.name}`}
          aria-pressed={track.phaseInvert}
          title="Invert Phase Polarity (Ø)"
          onClick={() => updateTrack(track.id, { phaseInvert: !track.phaseInvert })}
          className={`inspector-phase w-6 h-6 text-[11px] font-mono rounded-[4px] transition-colors ${
            track.phaseInvert
              ? 'bg-[#E59A3C]/22 text-[#F2B15B] shadow-[inset_0_0_0_1px_rgba(229,154,60,0.45)]'
              : 'hw-well text-[#8A8F9D] hover:text-studio-ink'
          }`}
        >
          Ø
        </button>
      </div>

      {/* Inserts (Audio FX / Mastering Chain) */}
      <div className="px-1.5 py-2 border-b border-white/[0.05] flex flex-col gap-1.5">
        <div className="flex items-center justify-between px-0.5">
          <span className="text-[9px] text-studio-muted font-medium">Inserts</span>
          {track.kind !== 'vca' && (
            <div className="relative">
              <button
                type="button"
                aria-label={`Add insert plugin to ${track.name}`}
                ref={trigger}
                aria-expanded={showAddMenu}
                onClick={(event) => {
                  const rect = event.currentTarget.getBoundingClientRect();
                  setPosition({ left: Math.max(4, Math.min(rect.left, window.innerWidth - 340)), top: Math.max(4, Math.min(rect.bottom + 4, window.innerHeight - 292)) });
                  setShowAddMenu((v) => !v);
                }}
                className="inspector-add-insert w-4 h-4 flex items-center justify-center rounded-[3px] bg-white/[0.06] hover:bg-white/[0.12] text-[#C8CCD6] transition-colors"
              >
                <Plus className="w-2.5 h-2.5" />
              </button>
              {showAddMenu && createPortal(
                <div ref={menu} style={position} className="fixed w-[336px] max-w-[96vw] max-h-72 overflow-y-auto bg-studio-surface/95 backdrop-blur-md border border-white/[0.12] rounded-[6px] py-1 shadow-[0_14px_36px_rgba(0,0,0,0.75)] z-50">
                  <div className="px-2 py-1 border-b border-white/[0.06]">
                    <input
                      type="text"
                      value={pluginFilter}
                      onChange={(e) => setPluginFilter(e.target.value)}
                      placeholder="Filter stock or Waves/VST3..."
                      className="hw-well w-full h-6 px-2 rounded-[4px] border border-white/[0.08] text-[9.5px] text-studio-ink placeholder:text-[#5E6472] outline-none"
                    />
                  </div>
                  <div className="px-2.5 pt-1.5 pb-0.5 text-[8.5px] uppercase tracking-wider text-[#6F7585]">
                    Monolith Stock DSP
                  </div>
                  {STOCK_PLUGIN_CATALOG.filter(
                    (i) => !pluginFilter.trim() || i.name.toLowerCase().includes(pluginFilter.toLowerCase()),
                  ).map((item) => (
                    <button
                      key={item.kind}
                      type="button"
                      onClick={() => {
                        addStockPlugin(track.id, item.kind);
                        setShowAddMenu(false);
                        setPluginFilter('');
                      }}
                      className="w-full px-2.5 py-1 text-left text-[10.5px] text-studio-ink hover:bg-white/[0.07] flex items-center justify-between transition-colors"
                    >
                      <span className="truncate">{item.name}</span>
                      <span className="text-[8.5px] text-[#6E7380] ml-1 shrink-0">{item.category}</span>
                    </button>
                  ))}
                  <div className="px-2.5 pt-2 pb-0.5 border-t border-white/[0.06] flex items-center justify-between">
                    <span className="text-[8.5px] uppercase tracking-wider text-[#E59A3C]">
                      3rd-Party VST3 / CLAP
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setShowAddMenu(false);
                        setPluginManagerModalOpen(true, track.id);
                      }}
                      className="text-[8.5px] text-[#7ADCE9] hover:underline"
                    >
                      Manager
                    </button>
                  </div>
                  {externalPlugins.length === 0 ? (
                    <button
                      type="button"
                      onClick={() => {
                        setShowAddMenu(false);
                        setPluginManagerModalOpen(true, track.id);
                      }}
                      className="w-full px-2.5 py-1.5 text-left text-[10px] text-[#7ADCE9] hover:bg-white/[0.07]"
                    >
                      Scan Waves / VST3 / CLAP...
                    </button>
                  ) : (
                    externalPlugins
                      .filter(
                        (p) =>
                          !pluginFilter.trim() ||
                          p.name.toLowerCase().includes(pluginFilter.toLowerCase()) ||
                          p.vendor.toLowerCase().includes(pluginFilter.toLowerCase()),
                      )
                      .map((pl) => (
                        <button
                          key={pl.id}
                          type="button"
                          onClick={() => {
                            addExternalPlugin(track.id, pl);
                            setShowAddMenu(false);
                            setPluginFilter('');
                          }}
                          className="w-full px-2.5 py-1 text-left text-[10.5px] text-studio-ink hover:bg-white/[0.07] flex items-center justify-between transition-colors"
                        >
                          <span className="truncate">{pl.name}</span>
                          <span className="text-[8.5px] text-[#E59A3C] ml-1 shrink-0">{pl.vendor}</span>
                        </button>
                      ))
                  )}
                </div>, document.body
              )}
            </div>
          )}
        </div>

        <div className="hw-well rounded-[4px] p-1 flex flex-col gap-1 min-h-[54px]">
          {track.inserts.length === 0 ? (
            <div className="text-[9px] text-[#555A66] py-2.5 text-center">
              {track.kind === 'vca' ? 'VCA Fader' : 'Empty'}
            </div>
          ) : (
            track.inserts.map((plg, idx) => (
              <div
                key={plg.id}
                draggable
                onDragStart={() => setDragIdx(idx)}
                onDragOver={(e) => e.preventDefault()}
                onDrop={() => {
                  if (dragIdx !== null && dragIdx !== idx) {
                    reorderPlugins(track.id, dragIdx, idx);
                  }
                  setDragIdx(null);
                }}
                className={`group flex items-center h-[20px] rounded-[3px] text-[9.5px] overflow-hidden transition-colors ${
                  (plg.bypass || (live !== null && !live.has(plg.id)))
                    ? 'bg-[#121317] text-[#636874]'
                    : 'bg-studio-raised hover:bg-studio-raised text-studio-ink shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]'
                }`}
              >
                <button
                  type="button"
                  aria-label={`Bypass ${plg.name}`}
                  aria-pressed={(plg.bypass || (live !== null && !live.has(plg.id)))}
                  onClick={() => togglePluginBypass(track.id, plg.id)}
                  className={`w-4 h-full flex items-center justify-center shrink-0 transition-colors ${
                    (plg.bypass || (live !== null && !live.has(plg.id))) ? 'text-[#4E5360]' : 'text-[#38B2C4]'
                  }`}
                >
                  <Power className="w-2.5 h-2.5" />
                </button>
                <button
                  type="button"
                  onClick={() => openPluginWindow(track.id, plg.id)}
                  title={`${track.name} · Insert ${idx + 1} · ${plg.name}`}
                  className="flex-1 min-w-0 text-left truncate px-0.5 hover:text-[#F2B15B] transition-colors"
                >
                  {plg.name}
                </button>
                <button
                  type="button"
                  aria-label={`Remove ${plg.name}`}
                  onClick={() => removePlugin(track.id, plg.id)}
                  className="w-3.5 h-full hidden group-hover:flex items-center justify-center text-studio-muted hover:text-[#F06C76] shrink-0"
                >
                  <Trash2 className="w-2.5 h-2.5" />
                </button>
              </div>
            ))
          )}
        </div>
      </div>

      {/* Imported returns can already have sends. Keep them editable even when
          the project contains a feedback loop the engine cannot play. */}
      {(track.kind === 'audio' || track.kind === 'midi' || (track.kind === 'aux' && track.sends.length > 0)) && (
        <div className="px-1.5 py-2 border-b border-white/[0.05] flex flex-col gap-1.5">
          <div className="flex items-center justify-between px-0.5">
            <span className="text-[9px] text-studio-muted font-medium">Sends</span>
            {track.kind !== 'aux' && auxTracks.length > 0 && (
              <button
                type="button"
                aria-label={`Add send on ${track.name}`}
                onClick={() => addSend(track.id, auxTracks[0].id)}
                className="inspector-add-insert w-4 h-4 flex items-center justify-center rounded-[3px] bg-white/[0.06] hover:bg-white/[0.12] text-[#C8CCD6] transition-colors"
              >
                <Plus className="w-2.5 h-2.5" />
              </button>
            )}
          </div>
          {track.sends.map((snd) => {
            const bus = tracks.find((t) => t.id === snd.targetBusId);
            return (
              <div key={snd.id} className="hw-well rounded-[4px] p-1.5">
                <div className="flex items-center justify-between text-[8.5px] mb-1">
                  {track.kind === 'aux' && (
                    <button
                      type="button"
                      aria-label={`${snd.enabled ? 'Disable' : 'Enable'} send from ${track.name} to ${bus?.name ?? 'Aux'}`}
                      aria-pressed={snd.enabled}
                      title={snd.enabled ? 'Disable send' : 'Enable send'}
                      onClick={() => updateSend(track.id, snd.id, { enabled: !snd.enabled })}
                      className={`shrink-0 mr-1 ${snd.enabled ? 'text-[#38B2C4]' : 'text-studio-muted'}`}
                    >
                      <Power className="w-2.5 h-2.5" />
                    </button>
                  )}
                  <span className="text-[#C8CCD6] truncate">{bus?.name ?? 'Aux'}</span>
                  <div className="flex items-center gap-0.5 shrink-0">
                    <button
                      type="button"
                      aria-label={`Toggle pre/post fader on ${bus?.name ?? 'Aux'} send`}
                      onClick={() => updateSend(track.id, snd.id, { preFader: !snd.preFader })}
                      className={`px-1 rounded-[2px] font-mono text-[7.5px] transition-colors ${
                        snd.preFader ? 'bg-[#38B2C4]/22 text-[#69CDDC]' : 'bg-white/[0.06] text-studio-muted'
                      }`}
                    >
                      {snd.preFader ? 'PRE' : 'PST'}
                    </button>
                    <button
                      type="button"
                      aria-label="Remove send"
                      onClick={() => removeSend(track.id, snd.id)}
                      className="text-studio-muted hover:text-[#F06C76] px-0.5"
                    >
                      ×
                    </button>
                  </div>
                </div>
                <input
                  type="range"
                  aria-label={`Send level to ${bus?.name ?? 'Aux'}`}
                  min={-48}
                  max={6}
                  step={0.5}
                  value={snd.levelDb}
                  onChange={(e) => updateSend(track.id, snd.id, { levelDb: parseFloat(e.target.value) })}
                  className="mono-slider w-full h-2"
                />
              </div>
            );
          })}
        </div>
      )}

      {/* Sidechain Source Selector */}
      {primaryDyn && (
        <div className="px-1.5 py-1.5 border-b border-white/[0.05]">
          <label className="block text-[8.5px] text-studio-muted mb-1 px-0.5">
            SC Key · {primaryDyn.name.split(' ')[0]}
          </label>
          <select
            aria-label={`Sidechain source for ${primaryDyn.name}`}
            value={primaryDyn.sidechainSourceId ?? ''}
            title={feedbackKeys.has(primaryDyn.sidechainSourceId ?? '') ? AUX_SIDECHAIN_LOOP : 'Pre-insert sidechain key'}
            onChange={(e) =>
              setPluginSidechain(track.id, primaryDyn.id, e.target.value || null)
            }
            className="hw-well w-full h-5 rounded-[4px] text-[9px] text-[#C8CCD6] px-1.5 border border-white/[0.06]"
          >
            <option value="">Internal</option>
            {sidechainCandidates.map((c) => (
              <option key={c.id} value={c.id} disabled={feedbackKeys.has(c.id)}>
                {c.name}{feedbackKeys.has(c.id) ? ' (routing loop)' : ''}
              </option>
            ))}
          </select>
        </div>
      )}

      {/* Output Routing */}
      {track.kind !== 'master' && track.kind !== 'vca' && (
        <div className="px-1.5 py-1.5 border-b border-white/[0.05]">
          <select
            aria-label={`Output destination for ${track.name}`}
            value={track.outputBusId}
            onChange={(e) => updateTrack(track.id, { outputBusId: e.target.value })}
            className="hw-well w-full h-5 rounded-[4px] text-[9px] text-[#C8CCD6] px-1.5 border border-white/[0.06]"
          >
            <option value="master">Stereo Out</option>
            {auxTracks
              .filter((a) => a.id !== track.id || track.outputBusId === a.id)
              .map((a) => (
                <option key={a.id} value={a.id} disabled={blocked.has(a.id)}>
                  {a.name}{blocked.has(a.id) ? ' (feedback)' : ''}
                </option>
              ))}
          </select>
        </div>
      )}

      {/* Desktop keeps pan in the scroll flow. Phone pins pan with the fader so
          short and cover screens do not hide it under a tiny insert scroller. */}
      {!phoneStudio && (
      <div className="inspector-pan py-2 flex justify-center border-b border-white/[0.05]">
        <RotaryKnob
          label="Pan"
          value={track.pan}
          min={-1}
          max={1}
          defaultValue={0}
          step={0.02}
          size={28}
          bipolar
          accent="cyan"
          displayValue={formatPan(track.pan)}
          onChange={(v) => updateTrack(track.id, { pan: v })}
        />
      </div>
      )}
      </div>

      <div className="inspector-mix">
      {phoneStudio && (
      <div className="inspector-pan inspector-pan-phone">
        <RotaryKnob
          label="Pan"
          value={track.pan}
          min={-1}
          max={1}
          defaultValue={0}
          step={0.02}
          size={44}
          bipolar
          accent="cyan"
          displayValue={formatPan(track.pan)}
          onChange={(v) => updateTrack(track.id, { pan: v })}
        />
      </div>
      )}
      {/* Fader + 60fps LED Meter */}
      <div className="inspector-fader flex-1 flex flex-col items-center justify-between py-2 px-1 shrink-0">
        <span className="hardware-lcd font-mono tabular-nums text-[9.5px] text-[#E8EAEF] rounded-[3px] px-2 py-0.5 mb-1.5 border border-white/[0.06]">
          {formatDb(track.faderDb)}
        </span>
        <div className="flex items-center gap-1.5">
          <ChannelFader
            label={`${track.name} Fader`}
            valueDb={track.faderDb}
            height={phoneFaderHeight}
            accent={track.kind === 'master' ? 'amber' : 'cyan'}
            onChange={(db) => setTrackFaderLinked(track.id, db)}
            showTicks={!isDestination && !(phoneStudio && phoneFaderHeight <= 44)}
          />
          <LedMeterCanvas
            trackIndex={track.kind === 'master' ? undefined : track.index}
            width={phoneStudio ? 16 : 13}
            height={phoneFaderHeight}
            showGainReduction
          />
        </div>
        {/* M / S / R inside unified recessed well */}
        <div className="inspector-switches hw-well flex items-center gap-[2px] mt-2 p-[2px] rounded-[4px]">
          <button
            type="button"
            aria-label={`Mute ${track.name}`}
            aria-pressed={track.mute}
            onClick={() => toggleTrackMuteLinked(track.id)}
            className={`w-5 h-5 text-[9px] font-semibold rounded-[3px] transition-colors ${
              track.mute
                ? 'bg-[#38B2C4]/25 text-[#69CDDC] shadow-[inset_0_0_0_1px_rgba(56,178,196,0.45)]'
                : 'text-studio-muted hover:text-white hover:bg-white/[0.06]'
            }`}
          >
            M
          </button>
          {track.kind !== 'master' && (
            <button
              type="button"
              aria-label={`Solo ${track.name}`}
              aria-pressed={track.solo}
              onClick={() => toggleTrackSolo(track.id)}
              className={`w-5 h-5 text-[9px] font-semibold rounded-[3px] transition-colors ${
                track.solo
                  ? 'bg-[#E59A3C]/28 text-[#F5C075] shadow-[inset_0_0_0_1px_rgba(229,154,60,0.48)]'
                  : 'text-studio-muted hover:text-white hover:bg-white/[0.06]'
              }`}
            >
              S
            </button>
          )}
          {(track.kind === 'audio' || track.kind === 'midi') && (
            <button
              type="button"
              aria-label={`Record Arm ${track.name}`}
              aria-pressed={track.recordArm}
              onClick={() => updateTrack(track.id, { recordArm: !track.recordArm })}
              className={`w-5 h-5 text-[9px] font-semibold rounded-[3px] transition-colors ${
                track.recordArm
                  ? 'bg-[#D64550]/28 text-[#F47F88] shadow-[inset_0_0_0_1px_rgba(214,69,80,0.5)]'
                  : 'text-studio-muted hover:text-white hover:bg-white/[0.06]'
              }`}
            >
              R
            </button>
          )}
        </div>
      </div>
      </div>
    </div>
  );
};

export const InspectorPanel: React.FC = () => {
  const tracks = useDawStore((s) => s.tracks);
  const selectedTrackId = useDawStore((s) => s.selectedTrackId);
  const selectedTrackIds = useDawStore((s) => s.selectedTrackIds);
  const inspectorWidthPx = useDawStore((s) => s.inspectorWidthPx);
  const setInspectorWidth = useDawStore((s) => s.setInspectorWidth);
  const sourceBeats = useDawStore((s) => s.sourceBeats);
  const regions = useDawStore((s) => s.regions);
  const bpm = useDawStore((s) => s.bpm);
  const keyRoot = useDawStore((s) => s.keyRoot);
  const keyScale = useDawStore((s) => s.keyScale);
  const setBpm = useDawStore((s) => s.setBpm);
  const setProjectKey = useDawStore((s) => s.setProjectKey);
  const openFindBpmForRegion = useDawStore((s) => s.openFindBpmForRegion);
  const showToast = useDawStore((s) => s.showToast);

  const resizeRef = React.useRef<{ startX: number; startW: number } | null>(null);

  const selectedTrack = tracks.find((t) => t.id === selectedTrackId) ?? tracks[0];
  const destTrack =
    selectedTrack.kind === 'master'
      ? null
      : tracks.find((t) => t.id === selectedTrack.outputBusId) ??
        tracks.find((t) => t.kind === 'master') ??
        null;

  const infoRegionId = useDawStore(s => s.beatInfoRegionId);
  const linkedBeatRegion = regions.find(r => r.id === infoRegionId && r.trackId === selectedTrackId);
  const activeYoutubeBeat = sourceBeats.find(b => b.id === linkedBeatRegion?.sourceBeatId && b.youtubeUrl);
  const beatTitle = activeYoutubeBeat?.videoTitle;
  const beatSubtitle = activeYoutubeBeat?.channelName;
  const beatBpm = activeYoutubeBeat?.detectedBpm ?? bpm;
  useEffect(() => {
    if (!linkedBeatRegion && infoRegionId) useDawStore.setState({ beatInfoRegionId: null });
  }, [linkedBeatRegion, infoRegionId]);
  const beatHalfBpm =
    activeYoutubeBeat?.halfTimeBpm ?? Number((beatBpm * 0.5).toFixed(1));
  const beatDoubleBpm =
    activeYoutubeBeat?.doubleTimeBpm ?? Number((beatBpm * 2.0).toFixed(1));
  const beatKeyRoot =
    linkedBeatRegion?.detectedKeyRoot ??
    activeYoutubeBeat?.detectedKeyRoot ??
    null;
  const beatKeyScale: 'Major' | 'Minor' | null =
    linkedBeatRegion?.detectedKeyScale ??
    activeYoutubeBeat?.detectedKeyScale ??
    null;
  const keyMatches = Boolean(beatKeyRoot && beatKeyScale && beatKeyRoot === keyRoot && beatKeyScale === keyScale);

  return (
    <aside
      aria-label="Contextual Track Inspector"
      data-testid="inspector-panel"
      style={{ width: inspectorWidthPx }}
      className="studio-inspector relative border-r border-white/[0.07] flex flex-col shrink-0 overflow-hidden"
    >
      {selectedTrackIds.length > 1 && (
        <div className="px-2.5 py-1 bg-[#181B22] border-b border-white/[0.06] flex items-center justify-between text-[9.5px] font-mono text-[#69CDDC] shrink-0">
          <span>Multi-Select Active</span>
          <span>{selectedTrackIds.length} Tracks</span>
        </div>
      )}
      {/* Dual Channel Strip View */}
      <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden">
        <div className="flex w-full min-h-full items-stretch">
          <InspectorStrip track={selectedTrack} />
          {destTrack && destTrack.id !== selectedTrack.id && <InspectorStrip track={destTrack} isDestination />}
        </div>
      </div>


      {activeYoutubeBeat && (
        <section
          aria-label="Project Beat Info"
          data-testid="inspector-beat-info"
          className="relative z-10 border-t border-white/[0.07] bg-studio-base p-3 shrink-0"
        >
          <div className="flex items-center justify-between mb-1 gap-1">
            <span className="text-[10px] font-semibold text-[#D8DCE3]">
              Project Beat Info
            </span>
            <span className="font-mono tabular-nums text-[9px] text-[#E59A3C]">
              {activeYoutubeBeat
                ? `${activeYoutubeBeat.bitDepth}b · ${activeYoutubeBeat.sampleRate / 1000}kHz WAV`
                : '24b WAV Audio'}
            </span>
          </div>
          <p className="text-[10.5px] text-studio-ink font-medium leading-snug line-clamp-2" title={beatTitle}>
            {beatTitle}
          </p>
          <div className="flex items-center justify-between text-[9.5px] text-studio-muted mt-1 gap-1.5">
            <span className="truncate">{beatSubtitle}</span>
            {activeYoutubeBeat?.youtubeUrl && (
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  title="Copy YouTube URL"
                  onClick={() => {
                    void navigator.clipboard?.writeText(activeYoutubeBeat.youtubeUrl);
                    showToast('Copied YouTube link to clipboard');
                  }}
                  className="p-0.5 rounded text-studio-muted hover:text-studio-ink transition-colors"
                >
                  <Copy className="w-2.5 h-2.5" />
                </button>
                <button
                  type="button"
                  title={activeYoutubeBeat.youtubeUrl}
                  onClick={() => {
                    void engineBridge.openExternalUrl(activeYoutubeBeat.youtubeUrl).catch((err) => {
                      showToast(`Could not open URL: ${err instanceof Error ? err.message : String(err)}`);
                    });
                  }}
                  className="inline-flex items-center gap-0.5 text-[#5CC5D6] hover:text-[#84D8E6] transition-colors font-medium"
                >
                  <span>YouTube</span>
                  <ExternalLink className="w-2.5 h-2.5" />
                </button>
              </div>
            )}
          </div>

          <div className="mt-2 pt-2 border-t border-white/[0.06] flex items-center justify-between gap-1">
            <span className="font-mono tabular-nums text-[10px] text-[#D2D6DF]">
              {beatBpm.toFixed(1)} BPM
            </span>
            <div className="hw-well flex items-center gap-[2px] p-[2px] rounded-[4px]">
              <button
                type="button"
                aria-label="Set tempo to half-time of beat"
                onClick={() => {
                  setBpm(beatHalfBpm);
                  showToast(`Synced to half-time ${beatHalfBpm} BPM`);
                }}
                className="px-1.5 py-0.5 text-[9px] font-mono rounded-[2px] text-[#B4B8C4] hover:text-white hover:bg-white/[0.07] transition-colors"
              >
                ÷2
              </button>
              <button
                type="button"
                aria-label="Set tempo to double-time of beat"
                onClick={() => {
                  setBpm(beatDoubleBpm);
                  showToast(`Synced to double-time ${beatDoubleBpm} BPM`);
                }}
                className="px-1.5 py-0.5 text-[9px] font-mono rounded-[2px] text-[#B4B8C4] hover:text-white hover:bg-white/[0.07] transition-colors"
              >
                ×2
              </button>
              <button
                type="button"
                onClick={() => {
                  setBpm(beatBpm);
                  showToast(`Synced project tempo to ${beatBpm.toFixed(1)} BPM`);
                }}
                className={`px-1.5 py-0.5 text-[9px] font-medium rounded-[2px] transition-colors ${
                  Math.abs(bpm - beatBpm) < 0.1
                    ? 'bg-[#E59A3C]/22 text-[#F2B15B]'
                    : 'text-[#D8DCE3] hover:bg-white/[0.07]'
                }`}
              >
                {Math.abs(bpm - beatBpm) < 0.1 ? 'Synced' : 'Sync'}
              </button>
            </div>
          </div>

          <div className="mt-1.5 flex items-center justify-between gap-1">
            <span className="font-mono text-[10px] text-[#69CDDC]">
              {beatKeyRoot && beatKeyScale ? `Key: ${beatKeyRoot} ${beatKeyScale}` : 'Key: Not analyzed'}
            </span>
            <div className="flex items-center gap-1">
              {beatKeyRoot && beatKeyScale && (
                <button
                  type="button"
                  onClick={() => {
                    setProjectKey(beatKeyRoot, beatKeyScale);
                    showToast(`Synced project key to ${beatKeyRoot} ${beatKeyScale}`);
                  }}
                  className={`px-1.5 py-0.5 text-[9px] font-medium rounded-[3px] transition-colors ${
                    keyMatches
                      ? 'bg-[#38B2C4]/22 text-[#69CDDC]'
                      : 'bg-[#1D2129] text-[#D8DCE3] hover:bg-white/[0.1]'
                  }`}
                >
                  {keyMatches ? 'Key Synced' : 'Sync Key'}
                </button>
              )}
              {linkedBeatRegion && (
                <button
                  type="button"
                  title="Analyze BPM & Musical Key from real audio"
                  onClick={() => void openFindBpmForRegion(linkedBeatRegion.id)}
                  className="px-1.5 py-0.5 text-[9px] font-medium rounded-[3px] bg-[#20242E] hover:bg-[#2B303E] text-[#F2B15B] inline-flex items-center gap-1 transition-colors"
                >
                  <Activity className="w-2.5 h-2.5" />
                  Analyze
                </button>
              )}
            </div>
          </div>

          {activeYoutubeBeat && (
            <div className="mt-1.5 text-[8.5px] font-mono text-[#656A76] truncate" title={activeYoutubeBeat.wavRelativePath}>
              WAV tags embedded · TBPM {activeYoutubeBeat.wavTags.tbpm}
            </div>
          )}
        </section>
      )}

      {/* Drag-to-Resize Column Splitter */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize inspector panel column"
        title="Drag horizontally to resize Inspector column width"
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.preventDefault();
          e.currentTarget.setPointerCapture(e.pointerId);
          resizeRef.current = { startX: e.clientX, startW: inspectorWidthPx };
        }}
        onPointerMove={(e) => {
          if (!resizeRef.current) return;
          setInspectorWidth(resizeRef.current.startW + (e.clientX - resizeRef.current.startX));
        }}
        onPointerUp={() => {
          resizeRef.current = null;
        }}
        className="absolute right-0 top-0 bottom-0 w-[5px] cursor-ew-resize hover:bg-[#E59A3C]/50 transition-colors z-30"
      />
    </aside>
  );
};
