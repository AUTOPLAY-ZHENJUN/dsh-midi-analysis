/**
 * Melody extraction: pick a monophonic-ish lead track when one clearly exists,
 * otherwise take the skyline (highest sounding pitch at each onset) across all
 * non-drum notes. Produces phrases, scale degrees, interval motifs and doubling
 * statistics. Everything here is heuristic; the report labels it as such.
 */
import { mod12, pcName, midiName, round3, modeScale, mean } from './theory.js';

/** Max-heap skyline over notes sorted by startTick; emits notes that are the highest at their onset. */
export function skyline(pool, ppq) {
  const sorted = [...pool].sort((a, b) => a.startTick - b.startTick || b.pitch - a.pitch);
  const heap = [];
  const better = (a, b) => a.pitch > b.pitch || (a.pitch === b.pitch && a.startTick > b.startTick);
  const push = (item) => {
    heap.push(item);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (better(heap[i], heap[p])) { const t = heap[i]; heap[i] = heap[p]; heap[p] = t; i = p; } else break;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1, r = l + 1;
        let m = i;
        if (l < heap.length && better(heap[l], heap[m])) m = l;
        if (r < heap.length && better(heap[r], heap[m])) m = r;
        if (m === i) break;
        const t = heap[i]; heap[i] = heap[m]; heap[m] = t; i = m;
      }
    }
    return top;
  };
  const out = [];
  let i = 0;
  while (i < sorted.length) {
    const t = sorted[i].startTick;
    while (i < sorted.length && sorted[i].startTick === t) {
      const n = sorted[i++];
      push({ pitch: n.pitch, endTick: n.endTick, startTick: t, velocity: n.velocity, src: n, track: n.track });
    }
    while (heap.length && heap[0].endTick <= t) pop();
    if (!heap.length) continue;
    const top = heap[0];
    if (top.startTick === t) out.push({ pitch: top.pitch, startTick: top.startTick, endTick: top.endTick, velocity: top.velocity, src: top.src, track: top.track });
  }
  // Clip overlapping picks into a single melodic line; merge overlaps of the same pitch.
  out.sort((a, b) => a.startTick - b.startTick || b.pitch - a.pitch);
  const line = [];
  for (const item of out) {
    if (line.length) {
      const prev = line[line.length - 1];
      if (item.startTick < prev.endTick) {
        if (item.pitch === prev.pitch) {
          if (item.endTick > prev.endTick) prev.endTick = item.endTick;
          continue;
        }
        prev.endTick = item.startTick;
        if (prev.endTick <= prev.startTick) line.pop();
      }
    }
    line.push({ ...item });
  }
  return line.filter((n) => n.endTick > n.startTick);
}

/** Scale degree label (1..7 with #/b) of a pitch relative to key; octave-agnostic. */
export function degreeLabel(pitch, key) {
  const scale = modeScale(key.mode);
  const rel = mod12(pitch - key.tonic);
  const idx = scale.indexOf(rel);
  if (idx >= 0) return String(idx + 1);
  let deg = 0;
  for (let i = 0; i < scale.length; i++) if (scale[i] < rel) deg = i;
  const diff = rel - scale[deg];
  // chromatic tone: 1 semitone above the lower scale degree = raised (#), 2 above = flat (b) of the upper degree
  if (diff === 1) return `#${deg + 1}`;
  if (diff === 2) return `b${deg + 2 > 7 ? 1 : deg + 2}`;
  return '?';
}

function contourShape(pitches) {
  if (pitches.length < 2) return 'single-note';
  let up = 0, down = 0, same = 0;
  for (let i = 1; i < pitches.length; i++) {
    if (pitches[i] > pitches[i - 1]) up++;
    else if (pitches[i] < pitches[i - 1]) down++;
    else same++;
  }
  const n = pitches.length - 1;
  const first = pitches[0], last = pitches[pitches.length - 1];
  let peak = 0, valley = 0;
  for (let i = 0; i < pitches.length; i++) { if (pitches[i] > pitches[peak]) peak = i; if (pitches[i] < pitches[valley]) valley = i; }
  const range = Math.max(...pitches) - Math.min(...pitches);
  if (range === 0) return 'static';
  if (up / n >= 0.6 && last > first) return 'ascending';
  if (down / n >= 0.6 && last < first) return 'descending';
  if (peak > 0 && peak < pitches.length - 1 && first < pitches[peak] && last < pitches[peak]) return 'arch';
  if (valley > 0 && valley < pitches.length - 1 && first > pitches[valley] && last > pitches[valley]) return 'valley';
  if (Math.abs(up - down) <= Math.max(2, n * 0.25)) return 'wavy';
  return last > first ? 'ascending-ish' : 'descending-ish';
}

/**
 * @returns {{result: object, fullLine: Array}} result is JSON-safe and bounded.
 */
export function analyzeMelody(ctx) {
  const { tracks, nonDrums, timing, key } = ctx;
  const ppq = timing.ppq;
  if (!nonDrums.length) return { result: null, fullLine: [] };

  const melodyTracks = tracks.filter((t) => t.role === 'melody' && t.nonDrumNotes.length > 0);
  let pool, source, sourceTrack = null, confidence;
  if (melodyTracks.length) {
    melodyTracks.sort((a, b) => b.stats.avgPitch - a.stats.avgPitch || b.nonDrumNotes.length - a.nonDrumNotes.length);
    const t = melodyTracks[0];
    pool = t.nonDrumNotes;
    source = 'track';
    sourceTrack = t.index;
    confidence = melodyTracks.length > 1 ? 0.6 : 0.72;
  } else {
    pool = nonDrums;
    source = 'skyline';
    confidence = 0.42;
  }
  const rawLine = skyline(pool, ppq);
  if (!rawLine.length) return { result: null, fullLine: [] };

  const line = rawLine.map((n) => {
    const pos = timing.tickToBarPos(n.startTick);
    const endPos = timing.tickToBarPos(Math.max(n.startTick, n.endTick - 1e-6));
    return {
      startTick: n.startTick, endTick: n.endTick, pitch: n.pitch,
      durBeats: (n.endTick - n.startTick) / ppq,
      velocity: n.velocity, track: n.track,
      bar: pos.bar, beat: round3(pos.beat), endBar: endPos.bar,
      name: midiName(n.pitch), degree: degreeLabel(n.pitch, key),
    };
  });

  // ---- phrases: split on rests ≥ 1 beat, or after 8 bars of unbroken melody ----
  const phrasesFull = [];
  let cur = null;
  for (const n of line) {
    if (cur) {
      const gap = n.startTick - cur.notes[cur.notes.length - 1].endTick;
      if (gap >= ppq * 1.0 - 1e-9 || n.bar - cur.startBar >= 8) {
        phrasesFull.push(cur);
        cur = null;
      }
    }
    if (!cur) cur = { notes: [], startBar: n.bar, endBar: n.bar };
    cur.notes.push(n);
    cur.endBar = n.bar;
  }
  if (cur) phrasesFull.push(cur);

  const MAX_PHRASES = 300;
  const MAX_PHRASE_NOTES = 48;
  const phrases = phrasesFull.slice(0, MAX_PHRASES).map((p, i) => {
    const pitches = p.notes.map((n) => n.pitch);
    return {
      index: i + 1,
      bars: [p.startBar, p.endBar],
      noteCount: p.notes.length,
      truncated: p.notes.length > MAX_PHRASE_NOTES,
      contour: contourShape(pitches),
      low: midiName(Math.min(...pitches)), high: midiName(Math.max(...pitches)),
      notes: p.notes.slice(0, MAX_PHRASE_NOTES).map((n) => ({
        bar: n.bar, beat: n.beat, pitch: n.pitch, name: n.name, degree: n.degree, durBeats: round3(n.durBeats), vel: n.velocity,
      })),
    };
  });

  // ---- repeated interval motifs ----
  // 4-note shapes are the primary signal. Mixing 4- and 5-note grams at once mostly
  // duplicates the same run with one extra note, so shorter/longer shapes are only
  // tried when no 4-note shape repeats.
  const collectMotifs = (k) => {
    const map = new Map();
    for (let i = 0; i + k <= line.length; i++) {
      const iv = [];
      for (let j = 1; j < k; j++) iv.push(line[i + j].pitch - line[i + j - 1].pitch);
      if (iv.every((x) => x === 0)) continue; // trivial repeated-pitch run
      if (iv.some((x) => Math.abs(x) > 14)) continue; // ignore wild jumps as motif material
      const keyStr = iv.join(',');
      if (!map.has(keyStr)) map.set(keyStr, { iv, occ: [] });
      map.get(keyStr).occ.push({ bar: line[i].bar, beat: line[i].beat });
    }
    const found = [];
    for (const { iv, occ } of map.values()) {
      if (occ.length >= 2) found.push({ noteCount: k, intervals: iv, count: occ.length, occurrences: occ.slice(0, 10) });
    }
    return found;
  };
  let motifs = collectMotifs(4);
  if (!motifs.length) motifs = collectMotifs(3);
  if (!motifs.length) motifs = collectMotifs(5);
  motifs.sort((a, b) => b.count * b.noteCount - a.count * a.noteCount || b.count - a.count || b.noteCount - a.noteCount);
  const topMotifs = motifs.slice(0, 5);

  // ---- degree histogram ----
  const degreeHist = {};
  for (const n of line) degreeHist[n.degree] = (degreeHist[n.degree] || 0) + 1;

  // ---- intervals summary ----
  const intervals = [];
  for (let i = 1; i < line.length; i++) intervals.push(line[i].pitch - line[i - 1].pitch);
  const leaps = intervals.filter((x) => Math.abs(x) > 2).length;
  const stepwise = intervals.filter((x) => x !== 0 && Math.abs(x) <= 2).length;
  const repeated = intervals.filter((x) => x === 0).length;
  const pitches = line.map((n) => n.pitch);

  const result = {
    source,
    sourceTrack,
    confidence,
    heuristicNote: '旋律提取为启发式：优先选择单声部特征最明显的轨道，否则取各起音时刻的最高音（skyline）；复调复杂时可能只抓到最高声部或和声冠音',
    noteCount: line.length,
    truncated: line.length > 2000,
    range: { low: midiName(Math.min(...pitches)), high: midiName(Math.max(...pitches)), lowMidi: Math.min(...pitches), highMidi: Math.max(...pitches), semitones: Math.max(...pitches) - Math.min(...pitches) },
    avgPitch: round3(mean(pitches)),
    phrases,
    phraseCount: phrasesFull.length,
    phrasesTruncated: phrasesFull.length > MAX_PHRASES,
    intervalStats: {
      meanSemitones: round3(mean(intervals)),
      stepwiseRatio: intervals.length ? round3(stepwise / intervals.length) : 0,
      repeatedRatio: intervals.length ? round3(repeated / intervals.length) : 0,
      leapRatio: intervals.length ? round3(leaps / intervals.length) : 0,
      largestLeapSemitones: intervals.length ? Math.max(...intervals.map(Math.abs)) : 0,
    },
    degreeHistogram: degreeHist,
    motifs: topMotifs,
    line: line.slice(0, 2000).map((n) => ({ bar: n.bar, beat: n.beat, pitch: n.pitch, name: n.name, degree: n.degree, durBeats: round3(n.durBeats) })),
  };
  return { result, fullLine: line };
}

/** Cross-track unison / octave doubling of melody notes (onset tolerance ≈ 1/12 beat). */
export function analyzeDoubling(ctx, line) {
  if (!line.length) return [];
  const tol = Math.max(1, ctx.timing.ppq / 12);
  const index = new Map();
  const others = ctx.nonDrums;
  for (const n of others) {
    const b = Math.round(n.startTick / tol);
    for (const pitch of [n.pitch, n.pitch + 12, n.pitch - 12]) {
      const k = `${pitch}:${b}`;
      if (!index.has(k)) index.set(k, []);
      index.get(k).push(n);
    }
  }
  // Exclude the melody material itself: in 'track' mode every note of the source track,
  // in 'skyline' mode the very note that was picked (matched by track + pitch + onset).
  const trackMode = ctx.melodySource === 'track';
  const srcTrack = ctx.melodySourceTrack;
  const octave = new Map();
  const unison = new Map();
  let matchedOct = 0, matchedUni = 0;
  for (const m of line) {
    const b = Math.round(m.startTick / tol);
    let hitOct = false, hitUni = false;
    for (let db = -1; db <= 1 && !(hitOct && hitUni); db++) {
      for (const [pitch, type] of [[m.pitch + 12, 'oct'], [m.pitch - 12, 'oct'], [m.pitch, 'uni']]) {
        if (type === 'oct' && hitOct) continue;
        if (type === 'uni' && hitUni) continue;
        const list = index.get(`${pitch}:${b + db}`);
        if (!list) continue;
        for (const n of list) {
          if (trackMode ? n.track === srcTrack : (n.track === m.track && n.pitch === m.pitch && Math.abs(n.startTick - m.startTick) <= tol)) continue;
          if (Math.abs(n.startTick - m.startTick) > tol) continue;
          if (type === 'oct') {
            hitOct = true; matchedOct++;
            octave.set(n.track, (octave.get(n.track) || 0) + 1);
          } else {
            hitUni = true; matchedUni++;
            unison.set(n.track, (unison.get(n.track) || 0) + 1);
          }
          break;
        }
      }
    }
  }
  const out = [];
  const mk = (type, map, matched) => {
    for (const [track, count] of map) {
      if (count >= 3) out.push({ type, otherTrack: track, matchedMelodyNotes: matched, pairs: count, ratio: round3(count / line.length) });
    }
  };
  mk('octave', octave, matchedOct);
  mk('unison', unison, matchedUni);
  out.sort((a, b) => b.pairs - a.pairs);
  return out.slice(0, 20);
}
