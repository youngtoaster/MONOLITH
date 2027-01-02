import { createStockPlugin, STOCK_PLUGIN_CATALOG } from '../data/defaultSession';
import { engineBridge } from './tauriBridge';
import type { EqBand, PluginInstance, StockPluginKind, TimelineRegion, Track } from '../types/daw';
import { AI_PROVIDER_SPECS, type AiMixConfig } from '../utils/aiMixConfig';
import { clamp } from '../utils/dawMath';

export interface AiMixPlanInsert {
  kind: StockPluginKind;
  bypass?: boolean;
  params?: Record<string, number | string | boolean>;
  eqBands?: Array<Partial<EqBand> & { id: number }>;
}

export interface AiMixPlan {
  summary: string;
  changes: string[];
  faderDb?: number;
  pan?: number;
  trimDb?: number;
  clipGainDb?: number;
  replaceInserts?: boolean;
  inserts: AiMixPlanInsert[];
  sendLevelDb?: number;
  providerLabel: string;
}

const VALID_STOCK_KINDS = new Set<string>(STOCK_PLUGIN_CATALOG.map((item) => item.kind));

export interface AiMixPromptContext {
  track: Track;
  regions: TimelineRegion[];
  auxTracks: Track[];
  bpm: number;
  keyRoot: string;
  keyScale: string;
  prompt: string;
}

export function buildAiMixSystemPrompt(): string {
  const catalogList = STOCK_PLUGIN_CATALOG.map((e) => `${e.kind} (${e.category}: ${e.summary})`).join('\n- ');
  return `You are MONOLITH's expert audio mixing & mastering engineer. Given a track context and the user's mix instruction, respond ONLY with a single raw JSON object (no markdown commentary outside JSON) describing exact mixing adjustments for MONOLITH DSP.

Supported Stock Plugin kinds:
- ${catalogList}

Key Parameter Keys:
- sculpt-eq / linear-eq / prism-eq: optional "eqBands" array of { id: 1..8, enabled: bool, type: "hp"|"ls"|"bell"|"hs"|"lp", freq: 20..20000, gain: -18..18, q: 0.3..10, dynamicEnabled?: bool, dynamicRange?: -12..12 }
- glue-comp: { circuit: "VCA"|"FET"|"Opto", thresholdDb: -48..0, ratio: 1..20, kneeDb: 0..12, attackMs: 0.5..120, releaseMs: 15..800, scHpfHz: 20..400, mixPct: 0..100, makeupDb: -6..18 }
- de-esser: { topology: "Split-Band"|"Wideband", freqHz: 2000..12000, thresholdDb: -48..0, rangeDb: -18..0 }
- warmth: { circuit: "Tape"|"Triode Tube"|"Transformer", drivePct: 0..100, bias: -0.5..0.5, autoGain: true, mixPct: 0..100 }
- air-exciter: { toneHz: 1500..12000, driveDb: 0..18, mixPct: 0..100, outputDb: -12..6 }
- vox-level: { gateDb: -60..-10, thresholdDb: -40..0, outputDb: -12..12 }
- noise-gate: { thresholdDb: -60..0, reductionDb: -80..0, attackMs: 0.5..50, holdMs: 5..400, releaseMs: 10..800 }
- horizon-reverb: { algorithm: "Room"|"Plate"|"Hall", preDelayMs: 0..150, decaySec: 0.2..10, dampingHz: 800..16000, widthPct: 0..180, mixPct: 0..100 }
- echocraft-delay: { style: "Stereo"|"Ping-Pong"|"Tape", syncDiv: "Free"|"1/4"|"1/8"|"1/8D"|"1/8T"|"1/16", timeMs: 10..2000, feedbackPct: 0..92, lowCutHz: 20..1200, highCutHz: 1000..18000, mixPct: 0..100 }
- chorus: { rateHz: 0.1..5, depthMs: 0..9, mixPct: 0..100 }
- double-track: { lMs: 5..60, rMs: 5..60, detune: 0..25, widthPct: 0..180, mixPct: 0..100 }
- vocal-tune: { retuneSpeedMs: 0..200, humanizePct: 0..100, amountPct: 0..100, mixPct: 0..100 }
- clamp-limiter: { driveDb: 0..18, ceilingDbtp: -2..-0.1, lookaheadMs: 0..5, releaseMs: 10..400 }
- stereofield: { bassMonoHz: 20..400, lowWidthPct: 0..150, midWidthPct: 0..200, highWidthPct: 0..200 }

JSON Schema:
{
  "summary": "1-sentence concise description of the mix decisions",
  "changes": ["Bullet 1", "Bullet 2"],
  "faderDb": number (-36..6, optional),
  "pan": number (-1..1, optional),
  "trimDb": number (-18..18, optional),
  "clipGainDb": number (-12..12, optional, audio tracks only),
  "sendLevelDb": number (-48..6, optional),
  "replaceInserts": boolean (true to build a fresh chain, false to append),
  "inserts": [ { "kind": "<stock kind>", "params": { ... }, "eqBands": [ ... ] } ]
}`;
}

export function buildAiMixUserMessage(ctx: AiMixPromptContext): string {
  const trackRegions = ctx.regions.filter((r) => r.trackId === ctx.track.id);
  const avgClipGain =
    trackRegions.length > 0
      ? Math.round((trackRegions.reduce((acc, r) => acc + r.clipGainDb, 0) / trackRegions.length) * 10) / 10
      : 0;
  const maxPeak = trackRegions.reduce((m, r) => {
    const pMax = r.peaks ? r.peaks.reduce((pm, v) => Math.max(pm, Math.abs(v)), 0) : 0;
    return Math.max(m, pMax);
  }, 0);

  return JSON.stringify(
    {
      instruction: ctx.prompt,
      project: { bpm: ctx.bpm, key: `${ctx.keyRoot} ${ctx.keyScale}` },
      targetTrack: {
        name: ctx.track.name,
        kind: ctx.track.kind,
        faderDb: ctx.track.faderDb,
        pan: ctx.track.pan,
        trimDb: ctx.track.trimDb,
        clipCount: trackRegions.length,
        avgClipGainDb: avgClipGain,
        estimatedPeakLin: Math.round(maxPeak * 1000) / 1000,
        currentInserts: ctx.track.inserts.map((p) => ({
          kind: p.kind,
          name: p.name,
          bypass: p.bypass,
          params: p.params,
        })),
        auxBusesAvailable: ctx.auxTracks.map((a) => a.name),
      },
    },
    null,
    2,
  );
}

export function parseAiMixPlan(rawText: string, providerLabel: string): AiMixPlan {
  const trimmed = rawText.trim();
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenceMatch ? fenceMatch[1].trim() : trimmed;
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace < 0 || lastBrace <= firstBrace) {
    throw new Error('AI response did not contain a valid JSON mix plan.');
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
  } catch (err) {
    throw new Error(`Invalid AI mix JSON: ${err instanceof Error ? err.message : String(err)}`);
  }

  const rawInserts = Array.isArray(parsed.inserts) ? parsed.inserts : [];
  const inserts: AiMixPlanInsert[] = [];
  for (const item of rawInserts) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const kind = String(obj.kind ?? '').trim();
    if (!VALID_STOCK_KINDS.has(kind)) continue;

    const cleanParams: Record<string, number | string | boolean> = {};
    if (obj.params && typeof obj.params === 'object') {
      for (const [k, v] of Object.entries(obj.params as Record<string, unknown>)) {
        if (typeof v === 'number' && Number.isFinite(v)) cleanParams[k] = v;
        else if (typeof v === 'string' || typeof v === 'boolean') cleanParams[k] = v;
      }
    }

    const eqBands: Array<Partial<EqBand> & { id: number }> | undefined = Array.isArray(obj.eqBands)
      ? obj.eqBands
          .filter((b): b is Record<string, unknown> => !!b && typeof b === 'object' && typeof (b as Record<string, unknown>).id === 'number')
          .map((b) => ({
            id: clamp(Math.round(Number(b.id)), 1, 8),
            ...(typeof b.enabled === 'boolean' ? { enabled: b.enabled } : {}),
            ...(typeof b.type === 'string' && ['hp', 'ls', 'bell', 'hs', 'lp'].includes(b.type)
              ? { type: b.type as EqBand['type'] }
              : {}),
            ...(typeof b.freq === 'number' && Number.isFinite(b.freq) ? { freq: clamp(b.freq, 20, 20000) } : {}),
            ...(typeof b.gain === 'number' && Number.isFinite(b.gain) ? { gain: clamp(b.gain, -18, 18) } : {}),
            ...(typeof b.q === 'number' && Number.isFinite(b.q) ? { q: clamp(b.q, 0.3, 10) } : {}),
            ...(typeof b.dynamicEnabled === 'boolean' ? { dynamicEnabled: b.dynamicEnabled } : {}),
            ...(typeof b.dynamicRange === 'number' && Number.isFinite(b.dynamicRange)
              ? { dynamicRange: clamp(b.dynamicRange, -12, 12) }
              : {}),
          }))
      : undefined;

    inserts.push({
      kind: kind as StockPluginKind,
      bypass: typeof obj.bypass === 'boolean' ? obj.bypass : false,
      params: cleanParams,
      ...(eqBands && eqBands.length > 0 ? { eqBands } : {}),
    });
  }

  const faderDb =
    typeof parsed.faderDb === 'number' && Number.isFinite(parsed.faderDb)
      ? clamp(Math.round(parsed.faderDb * 10) / 10, -36, 6)
      : undefined;
  const pan =
    typeof parsed.pan === 'number' && Number.isFinite(parsed.pan)
      ? clamp(Math.round(parsed.pan * 100) / 100, -1, 1)
      : undefined;
  const trimDb =
    typeof parsed.trimDb === 'number' && Number.isFinite(parsed.trimDb)
      ? clamp(Math.round(parsed.trimDb * 10) / 10, -18, 18)
      : undefined;
  const clipGainDb =
    typeof parsed.clipGainDb === 'number' && Number.isFinite(parsed.clipGainDb)
      ? clamp(Math.round(parsed.clipGainDb * 10) / 10, -12, 12)
      : undefined;
  const sendLevelDb =
    typeof parsed.sendLevelDb === 'number' && Number.isFinite(parsed.sendLevelDb)
      ? clamp(Math.round(parsed.sendLevelDb * 10) / 10, -48, 6)
      : undefined;

  const summary =
    typeof parsed.summary === 'string' && parsed.summary.trim()
      ? parsed.summary.trim()
      : `Applied AI mix chain (${inserts.length} processor${inserts.length === 1 ? '' : 's'}).`;

  const changes: string[] = Array.isArray(parsed.changes)
    ? parsed.changes.filter((c): c is string => typeof c === 'string' && c.trim().length > 0).slice(0, 8)
    : inserts.map((ins) => {
        const meta = STOCK_PLUGIN_CATALOG.find((e) => e.kind === ins.kind);
        return `Configured ${meta?.name ?? ins.kind}`;
      });

  return {
    summary,
    changes: changes.length > 0 ? changes : [summary],
    faderDb,
    pan,
    trimDb,
    clipGainDb,
    replaceInserts: typeof parsed.replaceInserts === 'boolean' ? parsed.replaceInserts : true,
    inserts,
    sendLevelDb,
    providerLabel,
  };
}

/** Deterministic offline studio mix designer using real MONOLITH DSP parameters. */
export function runBuiltinAiMixPlan(ctx: AiMixPromptContext): AiMixPlan {
  const p = ctx.prompt.toLowerCase();
  const isMaster = ctx.track.kind === 'master';
  const isBass = /808|sub|bass|kick|low/.test(p) || /808|bass|sub/.test(ctx.track.name.toLowerCase());
  const isDrum = /drum|snare|hat|perc|kit/.test(p) || /drum|kit/.test(ctx.track.name.toLowerCase());
  const isVocal =
    !isMaster &&
    !isBass &&
    (/vox|vocal|voice|sing|rap|hook|lead|adlib|pop|r&b|podcast|crisp|air|breath/.test(p) ||
      /vox|vocal|lead|verse|hook/.test(ctx.track.name.toLowerCase()) ||
      ctx.track.kind === 'audio');

  const brightAir = /bright|air|crisp|sheen|present|presence|top|pop|shine|radio|clear/.test(p);
  const warmAnalog = /warm|vintage|analog|tape|tube|lofi|smooth|thick|rich/.test(p);
  const punchy = /punch|hard|aggress|in your face|tight|slam|crush|compress|loud|rap/.test(p);
  const wetSpace = /reverb|space|hall|plate|wide|dream|wash|ambient|wet|echo|delay|throw/.test(p);
  const dryTight = /dry|clean|intimate|close|no reverb|less reverb|tight|podcast/.test(p);
  const deMud = /mud|box|boomy|clean up|cut low|thin/.test(p);
  const autoTune = /tune|pitch|cher|auto|modern/.test(p);
  const deEss = /ess|sibil|harsh|sharp|vocal/.test(p);
  const wider = /wide|stereo|double|chorus|spread/.test(p);

  const inserts: AiMixPlanInsert[] = [];
  const changes: string[] = [];

  if (isMaster) {
    inserts.push({
      kind: 'linear-eq',
      eqBands: [
        { id: 1, enabled: true, type: 'hp', freq: 28, gain: 0, q: 0.71 },
        { id: 2, enabled: true, type: 'ls', freq: 68, gain: isBass ? 1.5 : 0.8, q: 0.7 },
        { id: 3, enabled: true, type: 'bell', freq: 260, gain: deMud ? -1.8 : -0.8, q: 1.5 },
        { id: 5, enabled: true, type: 'bell', freq: 2800, gain: brightAir ? 1.2 : 0.5, q: 1.1 },
        { id: 7, enabled: true, type: 'hs', freq: 11500, gain: brightAir ? 2.0 : 1.0, q: 0.65 },
      ],
    });
    inserts.push({
      kind: 'glue-comp',
      params: {
        circuit: 'VCA',
        thresholdDb: punchy ? -14 : -11,
        ratio: punchy ? 3.5 : 2.2,
        kneeDb: 4,
        attackMs: 25,
        releaseMs: 140,
        scHpfHz: 95,
        mixPct: 85,
        makeupDb: 1.2,
      },
    });
    if (warmAnalog) {
      inserts.push({ kind: 'warmth', params: { circuit: 'Tape', drivePct: 24, bias: 0.14, autoGain: true, mixPct: 38 } });
    }
    if (wider) {
      inserts.push({ kind: 'stereofield', params: { bassMonoHz: 120, lowWidthPct: 0, midWidthPct: 108, highWidthPct: 128 } });
    }
    inserts.push({
      kind: 'clamp-limiter',
      params: {
        targetPreset: punchy ? 'club' : 'spotify',
        driveDb: punchy ? 6.5 : 4.2,
        ceilingDbtp: -1.0,
        lookaheadMs: 1.5,
        releaseMs: 60,
      },
    });
    changes.push('Master LinearEQ sculpted lows & top air');
    changes.push('Bus GlueComp VCA gentle mix cohesion');
    changes.push('Clamp Limiter calibrated to streaming headroom (-1.0 dBTP)');
    return {
      summary: `Master chain shaped for ${brightAir ? 'airy clarity' : warmAnalog ? 'warm analog glue' : 'balanced punchy loudness'}.`,
      changes,
      inserts,
      replaceInserts: true,
      providerLabel: AI_PROVIDER_SPECS.builtin.label,
    };
  }

  if (isBass) {
    inserts.push({
      kind: 'sculpt-eq',
      eqBands: [
        { id: 1, enabled: true, type: 'hp', freq: 30, gain: 0, q: 0.71 },
        { id: 2, enabled: true, type: 'bell', freq: 62, gain: 2.4, q: 1.2 },
        { id: 3, enabled: true, type: 'bell', freq: 210, gain: -2.2, q: 1.6 },
        { id: 5, enabled: brightAir || punchy, type: 'bell', freq: 920, gain: punchy ? 2.2 : 0, q: 1.4 },
      ],
    });
    inserts.push({ kind: 'warmth', params: { circuit: 'Transformer', drivePct: punchy ? 48 : 34, bias: 0.18, autoGain: true, mixPct: 58 } });
    inserts.push({ kind: 'level-comp', params: { thresholdDb: -16, ratio: 4.5, attackMs: 10, releaseMs: 95, makeupDb: 1.5, mixPct: 100 } });
    inserts.push({ kind: 'stereofield', params: { bassMonoHz: 145, lowWidthPct: 0, midWidthPct: 60, highWidthPct: 80 } });
    changes.push('Focused 62Hz sub weight while cutting 210Hz boxiness');
    changes.push('Transformer harmonic saturation + tight 4.5:1 compression & mono sub anchor');
    return {
      summary: 'Tightened sub punch, added harmonic growl, and centered low frequencies.',
      changes,
      pan: 0,
      inserts,
      replaceInserts: true,
      providerLabel: AI_PROVIDER_SPECS.builtin.label,
    };
  }

  if (isDrum) {
    inserts.push({
      kind: 'sculpt-eq',
      eqBands: [
        { id: 1, enabled: true, type: 'hp', freq: 34, gain: 0, q: 0.71 },
        { id: 2, enabled: true, type: 'bell', freq: 85, gain: 1.8, q: 1.3 },
        { id: 3, enabled: true, type: 'bell', freq: 360, gain: -2.5, q: 1.8 },
        { id: 5, enabled: true, type: 'bell', freq: 3800, gain: punchy ? 2.4 : 1.4, q: 1.2 },
        { id: 7, enabled: true, type: 'hs', freq: 10500, gain: brightAir ? 2.2 : 1.0, q: 0.7 },
      ],
    });
    inserts.push({
      kind: 'glue-comp',
      params: { circuit: 'VCA', thresholdDb: -15, ratio: punchy ? 6 : 4, kneeDb: 2.5, attackMs: 22, releaseMs: 110, scHpfHz: 100, mixPct: 62, makeupDb: 1.8 },
    });
    if (warmAnalog) {
      inserts.push({ kind: 'warmth', params: { circuit: 'Tape', drivePct: 32, bias: 0.08, autoGain: true, mixPct: 40 } });
    }
    changes.push('Cleared 360Hz boxiness and lifted transient snap around 3.8 kHz');
    changes.push('Parallel VCA bus glue compression (62% wet)');
    return {
      summary: 'Dialed in punchy drum transients with controlled low-mid clearance.',
      changes,
      inserts,
      replaceInserts: true,
      providerLabel: AI_PROVIDER_SPECS.builtin.label,
    };
  }

  // Lead Vocal & Melodic Track recipe
  if (autoTune) {
    inserts.push({ kind: 'vocal-tune', params: { retuneSpeedMs: punchy ? 12 : 42, humanizePct: punchy ? 20 : 58, amountPct: 82, mixPct: 100 } });
    changes.push('Scale-locked VocalTune pitch clarity');
  }

  inserts.push({
    kind: 'sculpt-eq',
    eqBands: [
      { id: 1, enabled: true, type: 'hp', freq: isVocal ? (deMud ? 110 : 92) : 78, gain: 0, q: 0.71 },
      { id: 2, enabled: true, type: 'bell', freq: 215, gain: deMud ? -3.6 : -2.4, q: 1.9, dynamicEnabled: true, dynamicRange: -2.5 },
      { id: 3, enabled: true, type: 'bell', freq: 470, gain: -1.6, q: 1.7 },
      { id: 5, enabled: true, type: 'bell', freq: 3100, gain: brightAir || punchy ? 2.6 : 1.7, q: 1.3 },
      { id: 6, enabled: true, type: 'bell', freq: 6400, gain: -1.4, q: 3.4, dynamicEnabled: true, dynamicRange: -3.2 },
      { id: 7, enabled: true, type: 'hs', freq: 11200, gain: brightAir ? 3.2 : 1.8, q: 0.75 },
    ],
  });
  changes.push(`Sculpt EQ: ${isVocal ? '92Hz' : '78Hz'} HPF, mud dip @ 215Hz, presence lift @ 3.1kHz`);

  if (deEss || isVocal) {
    inserts.push({
      kind: 'de-esser',
      params: { topology: 'Split-Band', freqHz: 6750, thresholdDb: -24, rangeDb: -7.5, listen: false },
    });
    changes.push('Split-band De-Esser taming 6.7kHz sibilance');
  }

  inserts.push({
    kind: 'glue-comp',
    params: {
      circuit: punchy ? 'FET' : 'Opto',
      thresholdDb: punchy ? -21 : -17,
      ratio: punchy ? 5.0 : 3.2,
      kneeDb: 3.5,
      attackMs: punchy ? 4.5 : 14,
      releaseMs: punchy ? 85 : 135,
      scHpfHz: 95,
      mixPct: 92,
      makeupDb: punchy ? 2.4 : 1.5,
    },
  });
  changes.push(`Vocal compressor (${punchy ? 'FET 5:1 upfront snap' : 'Opto 3.2:1 smooth leveling'})`);

  if (warmAnalog) {
    inserts.push({ kind: 'warmth', params: { circuit: 'Triode Tube', drivePct: 34, bias: 0.22, autoGain: true, mixPct: 45 } });
    changes.push('Triode Tube Warmth harmonic richness');
  }

  if (brightAir) {
    inserts.push({ kind: 'air-exciter', params: { toneHz: 7400, driveDb: 4.5, mixPct: 28, outputDb: 0 } });
    changes.push('Air Exciter upper-harmonic vocal sheen');
  }

  if (wider) {
    inserts.push({ kind: 'double-track', params: { lMs: 18, rMs: 27, detune: 9, widthPct: 118, mixPct: 26 } });
    changes.push('Subtle stereo vocal doubler spread');
  }

  if (!dryTight) {
    inserts.push({
      kind: 'horizon-reverb',
      params: {
        algorithm: wetSpace ? 'Hall' : 'Plate',
        preDelayMs: wetSpace ? 42 : 34,
        decaySec: wetSpace ? 3.2 : 1.75,
        dampingHz: warmAnalog ? 4800 : 6800,
        widthPct: 120,
        mixPct: wetSpace ? 30 : 18,
      },
    });
    changes.push(`Horizon ${wetSpace ? 'Hall' : 'Plate'} Reverb (${wetSpace ? '30%' : '18%'} wet)`);

    if (wetSpace || /delay|echo|throw|trap|rap/.test(p)) {
      inserts.push({
        kind: 'echocraft-delay',
        params: {
          style: 'Ping-Pong',
          syncDiv: '1/8D',
          timeMs: 320,
          feedbackPct: wetSpace ? 38 : 22,
          lowCutHz: 280,
          highCutHz: 4600,
          mixPct: wetSpace ? 22 : 12,
        },
      });
      changes.push('EchoCraft 1/8D stereo delay pocket');
    }
  } else {
    changes.push('Kept dry & upfront with zero ambient wash');
  }

  return {
    summary: `Mixed "${ctx.track.name}" with ${brightAir ? 'airy presence' : warmAnalog ? 'warm tube character' : 'balanced studio polish'}.`,
    changes,
    faderDb: clamp(Math.round((ctx.track.faderDb === -1.5 ? -0.5 : ctx.track.faderDb) * 10) / 10, -24, 3),
    inserts,
    replaceInserts: true,
    providerLabel: AI_PROVIDER_SPECS.builtin.label,
  };
}

async function callExternalAiProvider(
  config: AiMixConfig,
  systemPrompt: string,
  userMessage: string,
): Promise<string> {
  const spec = AI_PROVIDER_SPECS[config.provider];
  const model = config.model.trim() || spec.defaultModel;
  const endpoint = config.customEndpoint.trim() || spec.defaultEndpoint;

  if (spec.requiresKey && !config.apiKey.trim()) {
    throw new Error(`Add your ${spec.label} API key in Studio Settings → AI Mixing (or switch provider to Monolith Built-In).`);
  }

  if (config.provider === 'anthropic') {
    const body = JSON.stringify({
      model,
      max_tokens: 1400,
      temperature: 0.25,
      system: systemPrompt,
      messages: [{ role: 'user', content: userMessage }],
    });
    const raw = await engineBridge.aiMixRequest(
      endpoint,
      [
        ['content-type', 'application/json'],
        ['x-api-key', config.apiKey.trim()],
        ['anthropic-version', '2023-06-01'],
      ],
      body,
    );
    const parsed = JSON.parse(raw) as { content?: Array<{ text?: string }> };
    return parsed.content?.[0]?.text ?? '';
  }

  if (config.provider === 'gemini') {
    const base = endpoint.replace(/\/$/, '');
    const url = `${base}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(config.apiKey.trim())}`;
    const body = JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: 'user', parts: [{ text: userMessage }] }],
      generationConfig: {
        temperature: 0.25,
        responseMimeType: 'application/json',
      },
    });
    const raw = await engineBridge.aiMixRequest(
      url,
      [['content-type', 'application/json']],
      body,
    );
    const parsed = JSON.parse(raw) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    return parsed.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
  }

  // OpenAI, Ollama, OpenRouter / Custom OpenAI-compatible Chat Completions
  const headers: Array<[string, string]> = [['content-type', 'application/json']];
  if (config.apiKey.trim()) {
    headers.push(['authorization', `Bearer ${config.apiKey.trim()}`]);
  }
  const body = JSON.stringify({
    model,
    temperature: 0.25,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userMessage },
    ],
  });
  const raw = await engineBridge.aiMixRequest(endpoint, headers, body);
  const parsed = JSON.parse(raw) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  return parsed.choices?.[0]?.message?.content ?? '';
}

export async function executeAiMixPrompt(
  config: AiMixConfig,
  ctx: AiMixPromptContext,
): Promise<AiMixPlan> {
  if (config.provider === 'builtin') {
    return runBuiltinAiMixPlan(ctx);
  }
  const spec = AI_PROVIDER_SPECS[config.provider];
  const systemPrompt = buildAiMixSystemPrompt();
  const userMessage = buildAiMixUserMessage(ctx);
  const raw = await callExternalAiProvider(config, systemPrompt, userMessage);
  return parseAiMixPlan(raw, `${spec.label} (${config.model || spec.defaultModel})`);
}

export async function testAiProviderLink(config: AiMixConfig): Promise<string> {
  if (config.provider === 'builtin') {
    return 'Monolith Built-In Mix Engineer ready offline.';
  }
  const spec = AI_PROVIDER_SPECS[config.provider];
  const reply = await callExternalAiProvider(
    config,
    'Respond with JSON: {"ok":true}',
    'Ping check — reply strictly with {"ok":true}',
  );
  if (!reply.trim()) {
    throw new Error(`${spec.label} returned an empty response.`);
  }
  return `Linked cleanly to ${spec.label} (${config.model || spec.defaultModel}).`;
}

export function materializeAiInserts(plan: AiMixPlan): PluginInstance[] {
  return plan.inserts.map((item) => {
    const base = createStockPlugin(item.kind);
    const mergedParams = { ...base.params, ...(item.params ?? {}) };
    const mergedBands =
      base.eqBands && item.eqBands
        ? base.eqBands.map((band) => {
            const override = item.eqBands!.find((o) => o.id === band.id);
            return override ? { ...band, ...override } : band;
          })
        : base.eqBands;
    return {
      ...base,
      bypass: !!item.bypass,
      params: mergedParams,
      ...(mergedBands ? { eqBands: mergedBands } : {}),
    };
  });
}
