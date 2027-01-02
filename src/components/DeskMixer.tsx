import React, { useRef, useState } from 'react';
import { GripVertical, Plus, Power, Shield, Trash2 } from 'lucide-react';
import { useDawStore } from '../store/useDawStore';
import type { Track } from '../types/daw';
import { formatDb, formatPan } from '../utils/dawMath';
import { pluginAccentColor } from '../utils/pluginMetadata';
import {
  getActivePluginDrag,
  getActiveSendDrag,
  PLUGIN_DRAG_MIME,
  SEND_DRAG_MIME,
  setActivePluginDrag,
  setActiveSendDrag,
} from '../utils/dragTransfer';
import { ChannelFader, LedMeterCanvas, RotaryKnob } from './HardwareControls';
import { PluginPickerMenu } from './PluginPickerMenu';
import { usePhoneViewport } from './usePhoneLayout';

type DeskFilter = 'all' | 'tracks' | 'aux' | 'vca';

export const DeskMixer: React.FC = () => {
  const tracks = useDawStore((s) => s.tracks);
  const live = useDawStore(s => s.cleanLogicPlayback ? s.monitoredInserts : null);
  const selectedTrackId = useDawStore((s) => s.selectedTrackId);
  const selectedTrackIds = useDawStore((s) => s.selectedTrackIds);
  const mixerStripWidthPx = useDawStore((s) => s.mixerStripWidthPx);
  const { layout: phoneLayout, height: viewportHeight, width: viewportWidth } = usePhoneViewport();
  const phoneStudio = phoneLayout !== 'desktop';
  const phoneFaderHeight = phoneStudio
    ? (viewportHeight <= 520 ? 44 : viewportWidth <= 344 ? (viewportHeight <= 760 ? 96 : 140) : viewportWidth <= 360 ? 120 : viewportHeight <= 760 ? 72 : viewportHeight <= 900 ? 160 : 176)
    : 76;
  const setMixerStripWidth = useDawStore((s) => s.setMixerStripWidth);
  const selectTrack = useDawStore((s) => s.selectTrack);
  const updateTrack = useDawStore((s) => s.updateTrack);
  const setTrackFaderLinked = useDawStore((s) => s.setTrackFaderLinked);
  const toggleTrackMuteLinked = useDawStore((s) => s.toggleTrackMuteLinked);
  const toggleTrackSolo = useDawStore((s) => s.toggleTrackSolo);
  const togglePluginBypass = useDawStore((s) => s.togglePluginBypass);
  const removePlugin = useDawStore((s) => s.removePlugin);
  const transferPlugin = useDawStore((s) => s.transferPlugin);
  const transferSend = useDawStore((s) => s.transferSend);
  const openPluginWindow = useDawStore((s) => s.openPluginWindow);
  const updateSend = useDawStore((s) => s.updateSend);
  const addTrack = useDawStore((s) => s.addTrack);

  const [channelQuery, setChannelQuery] = useState('');
  const [filter, setFilter] = useState<DeskFilter>('all');
  const [pickerTarget, setPickerTarget] = useState<{
    trackId: string;
    rect: { left: number; top: number; bottom: number };
  } | null>(null);
  const [dropHint, setDropHint] = useState<{
    trackId: string;
    slotIndex?: number;
    kind: 'plugin' | 'send';
    label: string;
    copy: boolean;
  } | null>(null);
  const stripResizeRef = useRef<{ startX: number; startW: number } | null>(null);

  const masterTrack = tracks.find((t) => t.kind === 'master');
  const auxTracks = tracks.filter((t) => t.kind === 'aux');
  const visibleStrips = tracks.filter((t) => {
    if (t.kind === 'master' || !t.name.toLowerCase().includes(channelQuery.trim().toLowerCase())) return false;
    if (filter === 'tracks') return t.kind === 'audio' || t.kind === 'midi';
    if (filter === 'aux') return t.kind === 'aux';
    if (filter === 'vca') return t.kind === 'vca';
    return true;
  });

  const renderStrip = (track: Track, pinnedMaster = false) => {
    const isPrimary = track.id === selectedTrackId;
    const isSelected = selectedTrackIds.includes(track.id);
    const isVca = track.kind === 'vca';
    const activeDrop = dropHint?.trackId === track.id ? dropHint : null;

    const handleStripDragOver = (e: React.DragEvent, slotIndex?: number) => {
      if (isVca) return;
      const pluginDrag = getActivePluginDrag();
      const sendDrag = getActiveSendDrag();
      if (pluginDrag) {
        e.preventDefault();
        e.stopPropagation();
        const copy = pluginDrag.shiftOrigin || e.shiftKey;
        e.dataTransfer.dropEffect = copy ? 'copy' : 'move';
        setDropHint({ trackId: track.id, slotIndex, kind: 'plugin', label: pluginDrag.pluginName, copy });
      } else if (sendDrag && track.kind !== 'master' && sendDrag.sourceTrackId !== track.id) {
        e.preventDefault();
        e.stopPropagation();
        const copy = sendDrag.shiftOrigin || e.shiftKey;
        e.dataTransfer.dropEffect = copy ? 'copy' : 'move';
        setDropHint({ trackId: track.id, kind: 'send', label: sendDrag.busName, copy });
      }
    };

    const handleStripDrop = (e: React.DragEvent, slotIndex?: number) => {
      if (isVca) return;
      const pluginDrag = getActivePluginDrag();
      const sendDrag = getActiveSendDrag();
      setDropHint(null);
      if (pluginDrag) {
        e.preventDefault();
        e.stopPropagation();
        const copy = pluginDrag.shiftOrigin || e.shiftKey;
        transferPlugin(pluginDrag.sourceTrackId, pluginDrag.pluginId, track.id, slotIndex, copy);
        setActivePluginDrag(null);
        return;
      }
      if (sendDrag && track.kind !== 'master') {
        e.preventDefault();
        e.stopPropagation();
        const copy = sendDrag.shiftOrigin || e.shiftKey;
        transferSend(sendDrag.sourceTrackId, sendDrag.sendId, track.id, copy);
        setActiveSendDrag(null);
      }
    };

    return (
      <div
        key={track.id}
        data-selected={isSelected || isPrimary}
        data-master={pinnedMaster}
        onDragOver={(e) => handleStripDragOver(e)}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setDropHint((cur) => (cur?.trackId === track.id ? null : cur));
          }
        }}
        onDrop={(e) => handleStripDrop(e)}
        onClick={(e) =>
          selectTrack(track.id, {
            toggle: e.ctrlKey || e.metaKey,
            range: e.shiftKey,
          })
        }
        style={{
          width: pinnedMaster ? Math.max(126, mixerStripWidthPx + 14) : mixerStripWidthPx,
        }}
        className={`studio-mixer-strip h-full flex flex-col shrink-0 border-r border-white/[0.06] select-none transition-colors overflow-hidden ${
          activeDrop
            ? activeDrop.copy
              ? 'ring-2 ring-inset ring-[#F2B15B]'
              : 'ring-2 ring-inset ring-[#38B2C4]'
            : ''
        } ${
          pinnedMaster
            ? 'sticky right-0 z-10 ml-auto bg-studio-surface border-l border-white/[0.11] border-r-0 shadow-[-8px_0_20px_rgba(0,0,0,0.35)]'
            : 'relative'
        } ${
          isPrimary && !pinnedMaster
            ? 'bg-studio-raised shadow-[inset_0_2px_0_#E59A3C]'
            : isSelected && !pinnedMaster
              ? 'bg-[#181B22] shadow-[inset_0_2px_0_#38B2C4]'
              : pinnedMaster
                ? ''
                : 'bg-studio-surface hover:bg-studio-surface'
        }`}
      >
        <div className="channel-name flex items-center justify-between gap-1 px-1.5 h-6 shrink-0"
          style={{ borderTop: '2px solid ' + track.color }}>
          <span className="truncate" title={track.name + ' · ' + track.kind}>{track.name}</span>
          {!pinnedMaster && !isVca && (
            <select
              aria-label={`Track group for ${track.name}`}
              value={track.groupId ?? ''}
              onClick={(e) => e.stopPropagation()}
              onChange={(e) => updateTrack(track.id, { groupId: e.target.value || null })}
              title="Link faders and mutes via Track Group"
              className="hw-well rounded-[3px] font-mono text-[8px] text-[#E59A3C] px-1 h-3.5 max-w-[42%] border border-white/[0.05]"
            >
              <option value="">—</option>
              <option value="A">Grp A</option>
              <option value="B">Grp B</option>
            </select>
          )}
          {isVca && (
            <span className="font-mono text-[8px] text-[#E59A3C]">
              Grp {track.vcaTargetGroup}
            </span>
          )}
        </div>
        {/* Input Trim + Phase Invert */}
        {!isVca ? (
          <div className="channel-trim-row px-2 py-1 border-b border-white/[0.05] flex items-center justify-between gap-1 shrink-0">
            <div className="flex items-center gap-1">
              <span className="text-[8px] text-studio-muted uppercase">{track.kind === 'master' ? 'MST' : track.kind === 'audio' ? 'AUD' : track.kind}</span>
              <span className="channel-trim text-[8px] text-studio-muted">Trim</span>
              <button
                type="button"
                aria-label={`Reset trim on ${track.name}`}
                onDoubleClick={() => updateTrack(track.id, { trimDb: 0 })}
                onClick={(e) => {
                  e.stopPropagation();
                  updateTrack(track.id, { trimDb: track.trimDb >= 6 ? -6 : track.trimDb + 1.5 });
                }}
                className="hw-well font-mono tabular-nums text-[8.5px] text-[#C8CCD6] hover:text-[#F2B15B] px-1.5 rounded-[3px] transition-colors"
                title="Click to step trim, double-click to reset"
              >
                {formatDb(track.trimDb)}
              </button>
            </div>
            <button
              type="button"
              aria-label={`Phase invert ${track.name}`}
              aria-pressed={track.phaseInvert}
              onClick={(e) => {
                e.stopPropagation();
                updateTrack(track.id, { phaseInvert: !track.phaseInvert });
              }}
              className={`w-4 h-4 text-[9px] font-mono rounded-[3px] flex items-center justify-center transition-colors ${
                track.phaseInvert
                  ? 'bg-[#E59A3C]/24 text-[#F2B15B] shadow-[inset_0_0_0_1px_rgba(229,154,60,0.45)]'
                  : 'hw-well text-studio-muted hover:text-white'
              }`}
              title="Polarity Invert (Ø)"
            >
              Ø
            </button>
          </div>
        ) : (
          <div className="px-2 py-1 border-b border-white/[0.05] text-[8.5px] text-[#E59A3C]/85 text-center shrink-0">
            Linked Master
          </div>
        )}

        <div className="relative shrink-0">
          {activeDrop && (
            <div
              className={`pointer-events-none px-1.5 py-0.5 text-[7.5px] font-mono font-semibold text-center truncate ${
                activeDrop.copy
                  ? 'bg-[#E59A3C]/24 text-[#F2B15B]'
                  : 'bg-[#38B2C4]/24 text-[#7ADCE9]'
              }`}
            >
              {activeDrop.copy ? 'COPY' : 'MOVE'} · {activeDrop.label}
            </div>
          )}
          <div
            onDragOver={(e) => handleStripDragOver(e)}
            onDrop={(e) => handleStripDrop(e)}
            className="channel-inserts px-1.5 py-1 border-b border-white/[0.05] flex flex-col gap-0.5 h-[64px] shrink-0 overflow-y-auto"
          >
            <div className="flex items-center justify-between px-0.5 mb-0.5">
              <span className="text-[8px] text-studio-muted">FX ({track.inserts.length})</span>
              {!isVca && (
                <button
                  type="button"
                  aria-label={`Insert plugin into ${track.name}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (pickerTarget?.trackId === track.id) {
                      setPickerTarget(null);
                      return;
                    }
                    const rect = e.currentTarget.getBoundingClientRect();
                    setPickerTarget({
                      trackId: track.id,
                      rect: { left: rect.left, top: rect.top, bottom: rect.bottom },
                    });
                  }}
                  className="w-3.5 h-3.5 flex items-center justify-center bg-white/[0.06] hover:bg-[#38B2C4]/25 rounded-[3px] text-[#C8CCD6] hover:text-white transition-colors"
                >
                  <Plus className="w-2.5 h-2.5" />
                </button>
              )}
            </div>
            {track.inserts.map((plg, idx) => {
              const isBypassed = plg.bypass || (live !== null && !live.has(plg.id));
              const accent = pluginAccentColor(plg);
              const isSlotTarget = activeDrop?.kind === 'plugin' && activeDrop.slotIndex === idx;
              return (
              <div
                key={plg.id}
                data-bypassed={isBypassed}
                draggable
                onDragStart={(e) => {
                  e.stopPropagation();
                  e.dataTransfer.effectAllowed = 'copyMove';
                  e.dataTransfer.setData(
                    PLUGIN_DRAG_MIME,
                    JSON.stringify({ sourceTrackId: track.id, pluginId: plg.id, sourceIndex: idx }),
                  );
                  setActivePluginDrag({
                    sourceTrackId: track.id,
                    pluginId: plg.id,
                    pluginName: plg.name,
                    sourceIndex: idx,
                    shiftOrigin: e.shiftKey,
                  });
                }}
                onDragEnd={() => {
                  setActivePluginDrag(null);
                  setDropHint(null);
                }}
                onDragOver={(e) => handleStripDragOver(e, idx)}
                onDrop={(e) => handleStripDrop(e, idx)}
                className={`group flex items-center h-[17px] rounded-[3px] text-[8.5px] shrink-0 overflow-hidden transition-colors ${
                  isSlotTarget
                    ? activeDrop?.copy
                      ? 'ring-1 ring-[#F2B15B]'
                      : 'ring-1 ring-[#38B2C4]'
                    : ''
                } ${
                  isBypassed
                    ? 'bg-[#0C0D10] text-[#555A66]'
                    : plg.kind === 'external'
                      ? 'bg-[#221F2D] text-studio-ink shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]'
                      : 'bg-studio-raised hover:bg-studio-raised text-studio-ink shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]'
                }`}
              >
                <span className="w-0.5 h-full shrink-0" style={{ backgroundColor: isBypassed ? '#3D424D' : accent }} />
                <GripVertical className="w-2.5 h-2.5 text-[#505562] cursor-grab shrink-0" />
                <button
                  type="button"
                  aria-label={`Toggle bypass ${plg.name}`}
                  aria-pressed={isBypassed}
                  onClick={(e) => {
                    e.stopPropagation();
                    togglePluginBypass(track.id, plg.id);
                  }}
                  className={`px-0.5 shrink-0 ${isBypassed ? 'text-[#4B505C]' : 'text-[#38B2C4]'}`}
                >
                  <Power className="w-2 h-2" />
                </button>
                <button
                  type="button"
                  title={`${track.name} · Insert ${idx + 1} · ${plg.name} (Drag to move · Shift+Drag to copy)`}
                  onClick={(e) => {
                    e.stopPropagation();
                    openPluginWindow(track.id, plg.id);
                  }}
                  className="flex-1 min-w-0 text-left truncate hover:text-[#F2B15B] transition-colors"
                >
                  {plg.name}
                </button>
                <button
                  type="button"
                  aria-label={`Remove ${plg.name} from ${track.name}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    removePlugin(track.id, plg.id);
                  }}
                  className="hidden group-hover:flex px-0.5 text-studio-muted hover:text-[#F06C76] shrink-0"
                >
                  <Trash2 className="w-2 h-2" />
                </button>
              </div>
              );
            })}
          </div>
        </div>

        {/* Sends mini slot */}
        <div
          className="channel-send px-2 py-0.5 border-b border-white/[0.05] h-[21px] shrink-0 flex items-center justify-between text-[8px]"
          draggable={!!track.sends[0]}
          title={track.sends[0] ? 'Drag to move send · Shift+Drag to copy send to another track' : undefined}
          onDragStart={(e) => {
            const snd = track.sends[0];
            if (!snd) return;
            const busName = auxTracks.find((a) => a.id === snd.targetBusId)?.name ?? 'Bus';
            e.stopPropagation();
            e.dataTransfer.effectAllowed = 'copyMove';
            e.dataTransfer.setData(SEND_DRAG_MIME, JSON.stringify({ sourceTrackId: track.id, sendId: snd.id }));
            setActiveSendDrag({ sourceTrackId: track.id, sendId: snd.id, busName, shiftOrigin: e.shiftKey });
          }}
          onDragEnd={() => {
            setActiveSendDrag(null);
            setDropHint(null);
          }}
        >
          {track.sends[0] ? (
            <>
              <span className="text-studio-muted truncate">
                {auxTracks.find((a) => a.id === track.sends[0].targetBusId)?.name.slice(0, 7) ?? 'Bus'}
              </span>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  updateSend(track.id, track.sends[0].id, {
                    preFader: !track.sends[0].preFader,
                  });
                }}
                className={`font-mono px-1 rounded-[2px] transition-colors ${
                  track.sends[0].preFader ? 'text-[#69CDDC] bg-[#38B2C4]/18' : 'text-studio-muted hover:text-[#D5D8E0]'
                }`}
              >
                {track.sends[0].preFader ? 'PRE' : 'PST'}
              </button>
              <span className="font-mono tabular-nums text-[#C8CCD6]">
                {track.sends[0].levelDb.toFixed(0)}
              </span>
            </>
          ) : (
            <span className="text-studio-muted mx-auto">
              {pinnedMaster ? '64-bit Sum' : isVca ? 'DCA Ctrl' : 'No Sends'}
            </span>
          )}
        </div>

        {/* Pan + Fader + 60fps Stereo LED Meter */}
        <div className="channel-controls flex-1 min-h-0 flex flex-col items-center justify-between py-1.5 px-1.5">
          <div className="w-full h-[34px] flex items-center justify-between px-0.5 shrink-0">
            {!isVca ? (
              <RotaryKnob
                label={`Pan ${track.name}`}
                value={track.pan}
                min={-1}
                max={1}
                defaultValue={0}
                step={0.02}
                size={phoneStudio ? 44 : 24}
                bipolar
                compact
                accent="cyan"
                displayValue={formatPan(track.pan)}
                onChange={(v) => updateTrack(track.id, { pan: v })}
              />
            ) : (
              <span className="text-[8.5px] font-mono text-[#E59A3C]">VCA</span>
            )}
            <span className="hardware-lcd font-mono tabular-nums text-[9px] text-studio-ink border border-white/[0.06] px-1.5 py-0.5 rounded-[3px]">
              {formatDb(track.faderDb)}
            </span>
          </div>

          <div className="channel-level flex items-center gap-1.5 shrink-0">
            <ChannelFader
              label={`Desk fader ${track.name}`}
              valueDb={track.faderDb}
              height={phoneFaderHeight}
              accent={pinnedMaster || isVca ? 'amber' : 'cyan'}
              onChange={(db) => setTrackFaderLinked(track.id, db)}
              showTicks={!(phoneStudio && (viewportHeight <= 760 || viewportWidth <= 360))}
            />
            {!isVca && (
              <LedMeterCanvas
                trackIndex={pinnedMaster ? undefined : track.index}
                width={pinnedMaster ? 19 : 16}
                height={phoneFaderHeight}
                showGainReduction
                testId={pinnedMaster ? 'master-desk-meter' : undefined}
              />
            )}
          </div>

          {/* Sculpted Recessed M / S / Solo-Safe / R Trough */}
          <div className="channel-switches hw-well flex items-center p-[2px] gap-[1px] rounded-[4px] shrink-0">
            <button
              type="button"
              aria-label={`Desk mute ${track.name}`}
              aria-pressed={track.mute}
              onClick={(e) => {
                e.stopPropagation();
                toggleTrackMuteLinked(track.id);
              }}
              className={`w-[19px] h-[17px] text-[8.5px] font-semibold rounded-[2.5px] transition-colors ${
                track.mute
                  ? 'bg-[#38B2C4]/25 text-[#69CDDC] shadow-[inset_0_0_0_1px_rgba(56,178,196,0.45)]'
                  : 'text-studio-muted hover:text-white hover:bg-white/[0.06]'
              }`}
            >
              M
            </button>
            {!pinnedMaster && (
              <button
                type="button"
                aria-label={`Desk solo ${track.name}`}
                aria-pressed={track.solo}
                onClick={(e) => {
                  e.stopPropagation();
                  toggleTrackSolo(track.id);
                }}
                className={`w-[19px] h-[17px] text-[8.5px] font-semibold rounded-[2.5px] transition-colors ${
                  track.solo
                    ? 'bg-[#E59A3C]/28 text-[#F5C075] shadow-[inset_0_0_0_1px_rgba(229,154,60,0.48)]'
                    : 'text-studio-muted hover:text-white hover:bg-white/[0.06]'
                }`}
              >
                S
              </button>
            )}
            {track.kind === 'aux' && (
              <button
                type="button"
                aria-label={`Solo safe ${track.name}`}
                aria-pressed={track.soloSafe}
                title="Solo-Safe (keeps Aux active when soloing source tracks)"
                onClick={(e) => {
                  e.stopPropagation();
                  updateTrack(track.id, { soloSafe: !track.soloSafe });
                }}
                className={`w-[19px] h-[17px] flex items-center justify-center rounded-[2.5px] transition-colors ${
                  track.soloSafe
                    ? 'bg-[#34B37E]/22 text-[#52D19A] shadow-[inset_0_0_0_1px_rgba(52,179,126,0.4)]'
                    : 'text-studio-muted hover:text-white hover:bg-white/[0.06]'
                }`}
              >
                <Shield className="w-2.5 h-2.5" />
              </button>
            )}
            {(track.kind === 'audio' || track.kind === 'midi') && (
              <button
                type="button"
                aria-label={`Desk arm ${track.name}`}
                aria-pressed={track.recordArm}
                onClick={(e) => {
                  e.stopPropagation();
                  updateTrack(track.id, { recordArm: !track.recordArm });
                }}
                className={`w-[19px] h-[17px] text-[8.5px] font-semibold rounded-[2.5px] transition-colors ${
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

        {!pinnedMaster && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={`Resize channel strip column width`}
            title="Drag horizontally to resize mixer channel strip width"
            onClick={(e) => e.stopPropagation()}
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              e.stopPropagation();
              e.currentTarget.setPointerCapture(e.pointerId);
              stripResizeRef.current = { startX: e.clientX, startW: mixerStripWidthPx };
            }}
            onPointerMove={(e) => {
              if (!stripResizeRef.current) return;
              setMixerStripWidth(
                stripResizeRef.current.startW + (e.clientX - stripResizeRef.current.startX),
              );
            }}
            onPointerUp={() => {
              stripResizeRef.current = null;
            }}
            className="absolute right-0 top-0 bottom-0 w-[4px] cursor-ew-resize hover:bg-[#E59A3C]/50 transition-colors z-20"
          />
        )}
      </div>
    );
  };

  return (
    <div className="studio-mixer h-full flex flex-col overflow-hidden" data-testid="desk-mixer">
      {/* Mixer Filter Bar */}
      <div className="min-h-[30px] bg-studio-surface border-b border-white/[0.06] px-3 py-1 flex flex-wrap items-center justify-between gap-1 shrink-0">
        <div className="hw-well flex items-center p-[2px] gap-[2px] rounded-[5px]">
          {(
            [
              ['all', 'All Channels'],
              ['tracks', 'Audio & MIDI'],
              ['aux', 'Aux / Bus'],
              ['vca', 'VCA Masters'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              aria-pressed={filter === id}
              onClick={() => setFilter(id)}
              className={`px-2 py-0.5 text-[10px] rounded-[3px] transition-colors whitespace-nowrap shrink-0 ${
                filter === id
                  ? 'bg-studio-raised text-studio-ink font-medium shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]'
                  : 'text-[#7E8391] hover:text-[#D5D8E0]'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        <input className="mixer-search" type="search" aria-label="Find mixer channels" placeholder="Find channel…" value={channelQuery}
          onChange={e => setChannelQuery(e.target.value)}/>
        <div className="flex items-center gap-2 text-[10px] text-studio-muted">
          <label className="hidden lg:flex items-center gap-1.5 text-[9.5px] text-studio-muted">
            <span>Strip W</span>
            <input
              type="range"
              aria-label="Mixer channel strip width"
              min={96}
              max={200}
              value={mixerStripWidthPx}
              onChange={(e) => setMixerStripWidth(parseInt(e.target.value, 10))}
              className="mono-slider w-14"
            />
          </label>
          <span className="hidden md:inline">Ctrl/Shift+Click multi-selects channels</span>
          <button
            type="button"
            onClick={() => addTrack('aux')}
            className="hw-keycap h-5 px-2 border border-white/[0.07] rounded-[4px] text-[#D8DCE3] hover:text-white transition-colors whitespace-nowrap shrink-0"
          >
            + Aux Bus
          </button>
          <button
            type="button"
            onClick={() => addTrack('vca')}
            className="hw-keycap h-5 px-2 border border-white/[0.07] rounded-[4px] text-[#D8DCE3] hover:text-white transition-colors whitespace-nowrap shrink-0"
          >
            + VCA
          </button>
        </div>
      </div>

      {/* Scrollable channel strips + pinned Stereo Master Out */}
      <div className="flex-1 min-h-0 min-w-0 overflow-auto">
        <div className={`channel-bank flex h-full min-w-full ${phoneStudio ? 'min-h-0' : 'min-h-[330px]'}`}>
          {!visibleStrips.length && <p className="p-4 text-xs text-studio-muted">No matching channels</p>}
          {visibleStrips.map((t) => renderStrip(t, false))}
          {masterTrack && renderStrip(masterTrack, true)}
        </div>
      </div>
      {pickerTarget && (
        <PluginPickerMenu
          trackId={pickerTarget.trackId}
          anchorRect={pickerTarget.rect}
          onClose={() => setPickerTarget(null)}
        />
      )}
    </div>
  );
};
