/**
 * MIDI analysis orchestrator. Pure data-in / data-out: no fs, no host APIs.
 *
 *   import { analyzeMidi } from './lib/analyze.js';
 *   const analysis = analyzeMidi(buffer, { fileName: 'song.mid' });
 */
import { parseSmf, buildTiming, DRUM_CHANNEL } from './smf.js';
import { round3, mean, pcName, midiName, mod12, median } from './theory.js';
import { buildSlotData, analyzeHarmony } from './harmony.js';
import { analyzeGlobalKey, analyzeKeyTimeline } from './key.js';
import { analyzeMelody, analyzeDoubling } from './melody.js';
import { analyzeRhythm } from './rhythm.js';
import { analyzeForm } from './form.js';
import { buildDiagnostics } from './diagnostics.js';
import { buildFindings } from './findings.js';

export const ANALYSIS_VERSION = '1.1.0';

function annotate(notes, timing) {
  const ppq = timing.ppq;
  for (const n of notes) {
    n.durBeats = (n.endTick - n.startTick) / ppq;
    const pos = timing.tickToBarPos(n.startTick);
    n.bar = pos.bar;
    n.beat = pos.beat;
  }
}

/** Rough monophony measurement for a track from its own onset clusters. */
function monophony(trackNotes, tol) {
  if (!trackNotes.length) return { monoShare: 0, maxSim: 0 };
  const sorted = [...trackNotes].sort((a, b) => a.startTick - b.startTick || b.pitch - a.pitch);
  const clusters = [];
  let cur = null;
  for (const n of sorted) {
    if (cur && n.startTick - cur.start <= tol) { cur.pitches.add(n.pitch); cur.start = Math.min(cur.start, n.startTick); }
    else { cur = { start: n.startTick, pitches: new Set([n.pitch]) }; clusters.push(cur); }
  }
  let mono = 0, maxSim = 0;
  for (const c of clusters) { if (c.pitches.size === 1) mono++; if (c.pitches.size > maxSim) maxSim = c.pitches.size; }
  return { monoShare: mono / clusters.length, maxSim };
}

export function formatDuration(seconds) {
  if (!isFinite(seconds) || seconds < 0) return '0:00.0';
  const m = Math.floor(seconds / 60);
  const s = seconds - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, '0')}`;
}

export function analyzeMidi(input, options = {}) {
  const t0 = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
  const parsed = parseSmf(input, options.limits || {});
  const timing = buildTiming(parsed);
  const ppq = timing.ppq;

  // ---- per-track annotation & split ----
  const tracks = [];
  const nonDrums = [];
  const drums = [];
  for (const pt of parsed.tracks) {
    annotate(pt.notes, timing);
    pt.nonDrumNotes = pt.notes.filter((n) => n.channel !== DRUM_CHANNEL).sort((a, b) => a.startTick - b.startTick || b.pitch - a.pitch);
    pt.drumNotes = pt.notes.filter((n) => n.channel === DRUM_CHANNEL).sort((a, b) => a.startTick - b.startTick);
    nonDrums.push(...pt.nonDrumNotes);
    drums.push(...pt.drumNotes);
    tracks.push(pt);
  }
  nonDrums.sort((a, b) => a.startTick - b.startTick || b.pitch - a.pitch);
  drums.sort((a, b) => a.startTick - b.startTick || a.pitch - b.pitch);

  // ---- roles ----
  const tol = Math.max(1, ppq / 16);
  for (const t of tracks) {
    const nd = t.nonDrumNotes;
    t.stats = t.stats || {};
    t.stats.avgPitch = nd.length ? mean(nd.map((n) => n.pitch)) : 0;
    const mp = monophony(nd, tol);
    t.stats.monoShare = round3(mp.monoShare);
    t.stats.maxSimultaneous = mp.maxSim;
    if (!t.notes.length) t.role = 'empty';
    else if (!nd.length) t.role = 'drums';
    else if (t.stats.avgPitch < 52) t.role = 'bass';
    else if (mp.monoShare >= 0.8 && mp.maxSim <= 2 && t.stats.avgPitch >= 55) t.role = 'melody-candidate';
    else t.role = mp.maxSim >= 3 ? 'harmony' : 'mixed';
  }
  const cands = tracks.filter((t) => t.role === 'melody-candidate').sort((a, b) => b.stats.avgPitch - a.stats.avgPitch || b.nonDrumNotes.length - a.nonDrumNotes.length);
  if (cands.length) {
    cands[0].role = 'melody';
    for (let i = 1; i < cands.length; i++) cands[i].role = 'mixed';
  }

  const ctx = { parsed, timing, tracks, nonDrums, drums };

  // ---- key / harmony / melody ----
  ctx.slotData = nonDrums.length ? buildSlotData(ctx) : [];
  const keyResult = analyzeGlobalKey(ctx);
  const hasKey = !!(ctx.key && ctx.key.name);

  const melOut = nonDrums.length ? analyzeMelody(ctx) : { result: null, fullLine: [] };
  const melody = melOut.result;
  if (melody) {
    ctx.melodySource = melody.source;
    ctx.melodySourceTrack = melody.sourceTrack;
    ctx.melodyPhraseEndBars = new Set(melody.phrases.map((p) => p.bars[1]));
  }

  const harmony = hasKey ? analyzeHarmony(ctx) : null;
  ctx.harmony = harmony;
  const keyTimeline = analyzeKeyTimeline(ctx);
  const rhythm = analyzeRhythm(ctx);
  const doubling = melody ? analyzeDoubling(ctx, melOut.fullLine) : [];
  const form = analyzeForm(ctx);

  // ---- file meta ----
  const tempoSegments = timing.tempoSegments;
  const bpms = tempoSegments.map((s) => 60 / (s.usPerQuarter / 1e6));
  const initialBpm = round3(bpms[0] ?? 120);
  const bpmMin = round3(Math.min(...bpms));
  const bpmMax = round3(Math.max(...bpms));
  const timeSigList = timing.timeSigs.map((s) => ({ tick: s.tick, sig: `${s.numerator}/${s.denominator}`, numerator: s.numerator, denominator: s.denominator }));
  const file = {
    name: options.fileName || null,
    sizeBytes: input.length,
    format: parsed.format,
    declaredTracks: parsed.declaredTracks,
    actualTracks: tracks.length,
    ppq: parsed.smpte ? null : ppq,
    smpte: parsed.smpte,
    totalTicks: round3(timing.totalTicks),
    totalBeats: round3(timing.totalBeats),
    durationSeconds: round3(timing.durationSeconds),
    durationText: formatDuration(timing.durationSeconds),
    barCount: timing.bars.length,
    tempo: {
      initialBpm, bpmMin, bpmMax, tempoEventCount: timing.tempoList.length,
      constant: bpmMax - bpmMin < 0.5,
      signature: `${timeSigList[0].sig}${timeSigList.length > 1 ? `（另有 ${timeSigList.length - 1} 次拍号变化）` : ''}`,
      timeSignatures: timeSigList,
    },
    totalEvents: parsed.totalEvents,
    totalNotes: parsed.totalNotes,
    nonDrumNotes: nonDrums.length,
    drumNotes: drums.length,
    tracksWithNotes: tracks.filter((t) => t.notes.length > 0).length,
  };

  // ---- track summaries ----
  const trackSummaries = tracks.map((t) => {
    const nd = t.nonDrumNotes;
    const pitches = nd.map((n) => n.pitch);
    const vels = nd.map((n) => n.velocity);
    return {
      index: t.index + 1,
      name: t.name || '',
      role: t.role === 'melody-candidate' ? 'mixed' : t.role,
      notes: t.notes.length,
      nonDrumNotes: nd.length,
      drumNotes: t.drumNotes.length,
      channels: t.channels.map((c) => c + 1),
      programs: t.programs,
      pitchRange: nd.length ? { low: midiName(Math.min(...pitches)), high: midiName(Math.max(...pitches)), semitones: Math.max(...pitches) - Math.min(...pitches) } : null,
      avgPitch: nd.length ? round3(t.stats.avgPitch) : null,
      monophonyShare: nd.length ? t.stats.monoShare : null,
      maxSimultaneousPitches: nd.length ? t.stats.maxSimultaneous : null,
      velocityMean: nd.length ? round3(mean(vels)) : null,
      pitchBend: t.bend && t.bend.count ? { events: t.bend.count, min: t.bend.min, max: t.bend.max } : null,
      parseStats: { orphans: t.stats.orphans, dangling: t.stats.dangling, danglingSustain: t.stats.danglingSustain, badDataBytes: t.stats.badDataBytes, truncated: !!t.truncated, sawEndOfTrack: !!t.sawEndOfTrack },
    };
  });

  const truncatedWarnings = parsed.warnings.length > 30;
  const analysis = {
    tool: 'midi-analysis',
    version: ANALYSIS_VERSION,
    heuristicDisclaimer: '本报告全部为基于记谱数据的统计/启发式推断（不收听音频、不识别乐器音色、不读力度包络），调性、和弦、旋律、终止式、转调与段落均为线索而非事实，请结合听感核对。',
    file,
    key: keyResult,
    keyTimeline,
    harmony,
    melody,
    rhythm,
    doubling,
    form,
    tracks: trackSummaries,
    warnings: { count: parsed.warnings.length, items: parsed.warnings.slice(0, 30), truncated: truncatedWarnings },
    diagnostics: null,
    findings: [],
    analysisMs: 0,
  };
  analysis.diagnostics = buildDiagnostics(ctx, { key: keyResult, harmony, melody, rhythm, form });
  analysis.findings = buildFindings(analysis);
  const t1 = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
  analysis.analysisMs = Math.round(t1 - t0);
  return analysis;
}

export default analyzeMidi;
