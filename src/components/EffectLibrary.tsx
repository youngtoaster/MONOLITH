import { isStudioEffect, studioEffects } from '../data/studioEffects';
import React, { useState } from 'react';
import { RotateCcw, Save } from 'lucide-react';
import type { PluginInstance } from '../types/daw';
import { useDawStore } from '../store/useDawStore';

type Values = PluginInstance['params'];
type Preset = { name: string; values: Values };

const factory: Record<string, Preset[]> = {
  'sculpt-eq': [
    { name: 'Vocal presence boost', values: { scaleDb: 12 } },
    { name: 'Clean 80Hz cut', values: { scaleDb: 18 } },
  ],
  'glue-comp': [
    { name: 'Vocal control (3:1 Opto)', values: { circuit: 'Opto', thresholdDb: -18, ratio: 3, kneeDb: 4, attackMs: 14, releaseMs: 120, scHpfHz: 95, mixPct: 100, makeupDb: 2.0 } },
    { name: 'Drum bus punch (4:1 VCA)', values: { circuit: 'VCA', thresholdDb: -14, ratio: 4, kneeDb: 2.5, attackMs: 25, releaseMs: 160, scHpfHz: 110, mixPct: 68, makeupDb: 1.4 } },
    { name: 'Parallel crush (FET)', values: { circuit: 'FET', thresholdDb: -26, ratio: 8, kneeDb: 1.5, attackMs: 3, releaseMs: 85, scHpfHz: 80, mixPct: 38, makeupDb: 3.5 } },
  ],
  'clamp-limiter': [
    { name: 'Spotify / Streaming (-14 LUFS)', values: { targetPreset: 'spotify', ceilingDbtp: -1.0, driveDb: 4.2, lookaheadMs: 1.5, releaseMs: 65 } },
    { name: 'Apple Digital Master (-16 LUFS)', values: { targetPreset: 'apple', ceilingDbtp: -1.0, driveDb: 2.4, lookaheadMs: 1.8, releaseMs: 80 } },
    { name: 'Club Master (-9 LUFS)', values: { targetPreset: 'club', ceilingDbtp: -0.3, driveDb: 8.2, lookaheadMs: 1.0, releaseMs: 45 } },
  ],
  warmth: [
    { name: 'Warm tape glue', values: { circuit: 'Tape', drivePct: 28, bias: 0.12, autoGain: true, mixPct: 42 } },
    { name: 'Triode vocal sheen', values: { circuit: 'Triode Tube', drivePct: 38, bias: 0.24, autoGain: true, mixPct: 50 } },
    { name: 'Transformer weight', values: { circuit: 'Transformer', drivePct: 24, bias: -0.14, autoGain: true, mixPct: 35 } },
  ],
  'de-esser': [
    { name: 'Soft vocal S-tamer', values: { topology: 'Split-Band', freqHz: 6850, thresholdDb: -24, rangeDb: -7.5, listen: false } },
    { name: 'Bright condenser rescue', values: { topology: 'Split-Band', freqHz: 5900, thresholdDb: -28, rangeDb: -10.5, listen: false } },
  ],
  'vocal-tune': [
    { name: 'Natural lead', values: { retuneSpeedMs: 64, humanizePct: 68, amountPct: 75, mixPct: 100 } },
    { name: 'Hard lock', values: { retuneSpeedMs: 4, humanizePct: 0, amountPct: 100, mixPct: 100 } },
    { name: 'Light touch', values: { retuneSpeedMs: 98, humanizePct: 80, amountPct: 45, mixPct: 100 } },
  ],
  chorus: [
    { name: 'Vocal double', values: { rateHz: 0.45, depthMs: 2.5, mixPct: 32 } },
    { name: 'Slow ensemble', values: { rateHz: 0.25, depthMs: 6, mixPct: 45 } },
  ],
  'pitch-shift': [
    { name: 'Octave up', values: { semitones: 12, cents: 0, mixPct: 100 } },
    { name: 'Low octave layer', values: { semitones: -12, cents: 0, mixPct: 45 } },
    { name: 'Detuned double', values: { semitones: 0, cents: 9, mixPct: 45 } },
  ],
  'echocraft-delay': [
    { name: 'Slapback', values: { syncDiv: 'Free', timeMs: 95, style: 'Tape', feedbackPct: 12, lowCutHz: 160, highCutHz: 4800, mixPct: 24 } },
    { name: 'Dotted throw', values: { syncDiv: '1/8D', style: 'Ping-Pong', feedbackPct: 47, lowCutHz: 200, highCutHz: 5800, mixPct: 32 } },
  ],
  'horizon-reverb': [
    { name: 'Short room', values: { algorithm: 'Room', preDelayMs: 8, decaySec: 0.7, dampingHz: 5300, widthPct: 86, mixPct: 22 } },
    { name: 'Vocal plate', values: { algorithm: 'Plate', preDelayMs: 38, decaySec: 2.3, dampingHz: 6900, widthPct: 125, mixPct: 28 } },
    { name: 'Dark hall', values: { algorithm: 'Hall', preDelayMs: 52, decaySec: 4.6, dampingHz: 3200, widthPct: 140, mixPct: 32 } },
  ],
};

function read(key: string): Preset[] {
  try {
    if (typeof localStorage === 'undefined') return [];
    const data = JSON.parse(localStorage.getItem(key) || '[]');
    return Array.isArray(data)
      ? data.filter((p) => p && typeof p.name === 'string' && p.values && typeof p.values === 'object')
      : [];
  } catch {
    return [];
  }
}

export function EffectLibrary({ plugin, trackId }: { plugin: PluginInstance; trackId: string }) {
  const key = 'monolith.presets.' + plugin.kind;
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState('');
  const [, refresh] = useState(0);
  const resetPluginDefaults = useDawStore((s) => s.resetPluginDefaults);

  const builtins =
    factory[plugin.kind] ??
    (isStudioEffect(plugin.kind) && plugin.kind !== 'bpm-counter'
      ? [{ name: 'Factory default', values: Object.fromEntries(studioEffects[plugin.kind].controls.map((c) => [c[1], c[4]])) }]
      : []);

  const all = [...builtins, ...read(key)];
  const apply = (p: Preset) => {
    const s = useDawStore.getState();
    s.beginHistoryTransaction('Load ' + p.name);
    try {
      for (const [k, v] of Object.entries(p.values)) s.setPluginParam(trackId, plugin.id, k, v);
    } finally {
      s.commitHistoryTransaction();
    }
  };

  return (
    <div className="effect-library flex flex-wrap items-center justify-between gap-2">
      <div className="flex items-center gap-1.5 min-w-0 flex-1">
        {all.length > 0 && (
          <select
            aria-label="Effect presets"
            value=""
            onChange={(e) => {
              const p = all[Number(e.target.value)];
              if (p) apply(p);
            }}
            className="min-w-[140px]"
          >
            <option value="" disabled>
              Load preset…
            </option>
            {all.map((p, i) => (
              <option key={i} value={i}>
                {i >= builtins.length ? 'User · ' : 'Factory · '}
                {p.name}
              </option>
            ))}
          </select>
        )}
        <button
          type="button"
          title="Reset all parameters to factory defaults"
          onClick={() => resetPluginDefaults(trackId, plugin.id)}
          className="inline-flex items-center gap-1 px-2 rounded text-[10px]"
        >
          <RotateCcw className="w-3 h-3" />
          <span>Defaults</span>
        </button>
      </div>

      {saving ? (
        <form
          className="flex items-center gap-1"
          onSubmit={(e) => {
            e.preventDefault();
            if (!name.trim()) return;
            try {
              const presets = read(key).filter((p) => p.name !== name.trim());
              localStorage.setItem(
                key,
                JSON.stringify([...presets, { name: name.trim(), values: plugin.params }]),
              );
              refresh((n) => n + 1);
              setName('');
              setSaving(false);
            } catch {
              useDawStore.getState().showToast('Preset storage is unavailable.');
            }
          }}
        >
          <input
            autoFocus
            aria-label="Preset name"
            placeholder="Preset name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={64}
            required
          />
          <button type="submit">Save</button>
          <button type="button" onClick={() => setSaving(false)}>
            Cancel
          </button>
        </form>
      ) : (
        <button
          type="button"
          onClick={() => setSaving(true)}
          className="inline-flex items-center gap-1 px-2 rounded text-[10px]"
        >
          <Save className="w-3 h-3" />
          <span>Save preset…</span>
        </button>
      )}
    </div>
  );
}
