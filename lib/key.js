/** Global key detection and a sliding-window key timeline (rough modulation hints). */
import {
  pitchClassHistogram, detectKeyFromHistogram, keySignatureToKey, keySignatureName, keySignatureRelation, pcName, round3,
} from './theory.js';

export function analyzeGlobalKey(ctx) {
  const { nonDrums, timing, slotData } = ctx;
  const hist = pitchClassHistogram(nonDrums);
  const bassHist = new Array(12).fill(0);
  for (const s of slotData) if (s.bassPc != null) bassHist[s.bassPc] += s.beats;
  const found = detectKeyFromHistogram(hist, { bassHist });
  const result = found ? { ...found } : null;
  let declared = null;
  if (timing.declaredKeySig) {
    const k = keySignatureToKey(timing.declaredKeySig.sf, timing.declaredKeySig.minor);
    if (k) {
      declared = {
        name: keySignatureName(timing.declaredKeySig.sf, timing.declaredKeySig.minor) || `${pcName(k.tonic)} ${k.mode}`,
        tonic: k.tonic, mode: k.mode,
        sharpsFlats: timing.declaredKeySig.sf,
      };
    }
  }
  ctx.key = result;
  ctx.keyHistogram = hist;
  // 'match' (same tonic+mode) / 'relative' (same key signature, e.g. declared A major
  // for a detected F# minor) / 'mismatch'. Only the last one is a real disagreement.
  const declaredRelation = result && declared ? keySignatureRelation(declared, result) : null;
  const declaredMismatch = declaredRelation === 'mismatch';
  return result ? {
    ...result,
    pitchClassHistogram: hist.map((v) => round3(v)),
    declared,
    declaredRelation,
    declaredMismatch,
  } : { name: null, declared, declaredRelation: null, declaredMismatch: false, reason: '没有任何非鼓音符，无法判定调性' };
}

/**
 * Sliding 4-bar windows (hop 2 bars) → raw key sequence → merged segments.
 * Only windows with a reasonably confident local key count (weak fits are
 * dropped, because a short window that merely lacks the tonic's leading tone
 * is easily read as the dominant key). A possible modulation must then differ
 * from the global key for at least two consecutive windows. Rough hints only.
 */
export function analyzeKeyTimeline(ctx) {
  const { nonDrums, timing, key } = ctx;
  const bars = timing.bars;
  const nBars = bars.length;
  const winBars = 4, hop = 2;
  // Per-window acceptance floor. Below this a window is treated as "no opinion":
  // e.g. a V–I window in C major (G/B/D + C/E/G, no F or F#) leans to G major by
  // raw correlation, but at ~0.3 confidence it is not evidence of a modulation.
  const WINDOW_MIN_CONFIDENCE = 0.6;
  const MODULATION_MIN_CONFIDENCE = 0.65;
  if (!key || nBars < winBars || nonDrums.length < 24) return { windows: [], segments: [], modulations: [], note: '曲目过短或音符过少，未做滑窗调性分析' };
  // bucket note onsets into bars once
  const byBar = Array.from({ length: nBars + 1 }, () => []);
  for (const n of nonDrums) byBar[Math.min(nBars, n.bar)].push(n);
  const raw = [];
  for (let s = 1; s + winBars - 1 <= nBars; s += hop) {
    const notes = [];
    for (let b = s; b < s + winBars; b++) for (const n of byBar[b]) notes.push(n);
    if (notes.length < 12) { raw.push({ fromBar: s, toBar: s + winBars - 1, key: null }); continue; }
    const hist = pitchClassHistogram(notes);
    const k = detectKeyFromHistogram(hist);
    raw.push(k && k.confidence >= WINDOW_MIN_CONFIDENCE ? { fromBar: s, toBar: s + winBars - 1, key: k } : { fromBar: s, toBar: s + winBars - 1, key: null });
  }
  // merge consecutive windows that carry the same key
  const segments = [];
  for (const w of raw) {
    if (!w.key) continue;
    const last = segments[segments.length - 1];
    if (last && last.name === w.key.name && w.fromBar === last._nextFromBar) {
      last.toBar = w.toBar;
      last._nextFromBar = w.fromBar + hop;
      last.confSum += w.key.confidence;
      last.windows++;
    } else {
      segments.push({ name: w.key.name, tonic: w.key.tonic, mode: w.key.mode, fromBar: w.fromBar, toBar: w.toBar, windows: 1, confSum: w.key.confidence, _nextFromBar: w.fromBar + hop });
    }
  }
  const outSegments = segments.map((sg) => ({
    bars: [sg.fromBar, sg.toBar], name: sg.name, windows: sg.windows,
    confidence: round3(sg.confSum / sg.windows),
    differsFromGlobal: !(sg.tonic === key.tonic && sg.mode === key.mode),
  }));
  const modulations = outSegments.filter((sg) => sg.differsFromGlobal && sg.windows >= 2 && sg.confidence >= MODULATION_MIN_CONFIDENCE);
  return {
    windows: raw.map((w) => ({ bars: [w.fromBar, w.toBar], key: w.key ? w.key.name : null, confidence: w.key ? w.key.confidence : null })),
    segments: outSegments,
    modulations,
    note: '滑窗（4 小节窗、2 小节步进）启发式结果，仅用于提示可能的转调位置；短时离调、模进、转位低音都可能造成假阳性',
  };
}
