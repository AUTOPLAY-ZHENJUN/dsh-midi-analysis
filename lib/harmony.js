/**
 * Harmony analysis: beat-grid pitch-class weights, chord segmentation,
 * roman numerals, cadences, secondary dominants, borrowing, pedal points,
 * progression loops, bass relation and arpeggiated texture.
 */
import {
  PC_NAMES, mod12, pcName, round3, round4, CHORD_TEMPLATES, CHORD_TEMPLATE_BY_ID,
  chordSymbol, romanNumeral, isDiatonicChord, diatonicRoots, modeScale,
} from './theory.js';

/**
 * Build the beat grid with active notes, pitch-class weights and a chord guess
 * for every beat slot. This is also the data source for the key finder's bass
 * histogram, the bass-line statistics, and the arpeggio detector.
 */
export function buildSlotData(ctx) {
  const { timing, nonDrums } = ctx;
  const ppq = timing.ppq;
  const slots = [];
  let ptr = 0;
  let active = [];
  const sorted = nonDrums; // already sorted by startTick
  let index = 0;

  for (const bar of timing.bars) {
    const lenTicks = bar.endTick - bar.startTick;
    if (lenTicks <= 1e-9) continue;
    const nSlots = Math.max(1, Math.ceil(lenTicks / ppq - 1e-6));
    for (let j = 0; j < nSlots; j++) {
      const slotStart = bar.startTick + j * ppq;
      const slotEnd = Math.min(slotStart + ppq, bar.endTick);
      if (slotEnd <= slotStart + 1e-9) break;
      while (ptr < sorted.length && sorted[ptr].startTick < slotEnd - 1e-9) {
        if (sorted[ptr].endTick > slotStart + 1e-9) active.push(sorted[ptr]);
        ptr++;
      }
      active = active.filter((n) => n.endTick > slotStart + 1e-9);
      const weights = new Float64Array(12);
      let totalW = 0;
      let bass = null;
      const onsetRounds = new Set();
      let minOnset = Infinity, maxOnset = -Infinity;
      for (const n of active) {
        const overlap = Math.min(n.endTick, slotEnd) - Math.max(n.startTick, slotStart);
        if (overlap <= 1e-9) continue;
        const wb = overlap / ppq;
        weights[mod12(n.pitch)] += wb;
        totalW += wb;
        if (!bass || n.pitch < bass.pitch || (n.pitch === bass.pitch && overlap > bass.overlap)) bass = { pitch: n.pitch, overlap };
        onsetRounds.add(Math.round(n.startTick));
        if (n.startTick < minOnset) minOnset = n.startTick;
        if (n.startTick > maxOnset) maxOnset = n.startTick;
      }
      let pcs = 0;
      for (let i = 0; i < 12; i++) if (weights[i] > 0) pcs++;
      const bassPc = bass ? mod12(bass.pitch) : null;
      const chord = detectChord(weights, totalW, bassPc);
      slots.push({
        i: index++,
        bar: bar.i,
        beat: j + 1,
        startTick: slotStart,
        endTick: slotEnd,
        beats: (slotEnd - slotStart) / ppq,
        weights,
        totalW,
        bassPc,
        bassPitch: bass ? bass.pitch : null,
        pcs,
        distinctOnsets: onsetRounds.size,
        onsetSpread: onsetRounds.size > 1 ? maxOnset - minOnset : 0,
        chord: chord ? {
          root: chord.root,
          templateId: chord.tpl.id,
          name: chordName(chord.root, chord.tpl, bassPc),
          symbol: chordSymbol(chord.root, chord.tpl),
          score: round4(chord.score),
        } : null,
      });
    }
  }
  ctx.slotData = slots;
  ctx.slotByBar = new Map();
  for (const s of slots) {
    if (!ctx.slotByBar.has(s.bar)) ctx.slotByBar.set(s.bar, []);
    ctx.slotByBar.get(s.bar).push(s);
  }
  return slots;
}

function chordName(root, tpl, bassPc) {
  const tones = tpl.pcs.map((iv) => mod12(root + iv));
  let s = chordSymbol(root, tpl);
  if (bassPc != null && bassPc !== root && tones.includes(bassPc)) s += `/${PC_NAMES[bassPc]}`;
  return s;
}

/**
 * Score all (root × template) candidates and return the best one.
 * Heuristic, not a trained model: coverage − outside-weight penalty − missing-tone
 * penalty + bass/root bonus − a tiny complexity cost.
 */
export function detectChord(pcWeights, totalW, bassPc) {
  if (!(totalW >= 0.25)) return null;
  let best = null;
  for (const tpl of CHORD_TEMPLATES) {
    for (let root = 0; root < 12; root++) {
      // The root normally sounds; rootless voicings are reported as N.C. rather than guessed wildly.
      if (pcWeights[root] < totalW * 0.04) continue;
      let inside = 0, missing = 0;
      for (const iv of tpl.pcs) {
        const pc = mod12(root + iv);
        inside += pcWeights[pc];
        if (pcWeights[pc] < totalW * 0.06) missing++;
      }
      const outside = Math.max(0, totalW - inside);
      let score = inside / totalW - 0.6 * (outside / totalW) - 0.1 * (missing / tpl.pcs.length);
      if (bassPc != null) {
        const tones = tpl.pcs.map((iv) => mod12(root + iv));
        if (tones.includes(bassPc)) score += 0.05;
        if (bassPc === root) score += 0.08;
      }
      score -= 0.02 * (tpl.pcs.length - 3);
      if (tpl.id === 'sus2' || tpl.id === 'sus4') score -= 0.02;
      if (!best || score > best.score + 1e-9) best = { root, tpl, score };
    }
  }
  if (!best || best.score < 0.5) return null;
  return best;
}

/** Degree name as used for a secondary dominant's target (I, ii, iii, …). */
function targetRoman(target, key) {
  const scale = modeScale(key.mode);
  const pc = mod12(target - key.tonic);
  const idx = scale.indexOf(pc);
  if (idx < 0) return '';
  const upper = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII'];
  let lower = false;
  if (key.mode === 'major') lower = [1, 2, 5].includes(idx) || idx === 6;
  else lower = [0, 1, 3, 4].includes(idx);
  return lower ? upper[idx].toLowerCase() : upper[idx];
}

function slotKey(slot) { return `${slot.bar}:${slot.beat}`; }

/** Analyze harmony from ctx.slotData. Requires ctx.key. */
export function analyzeHarmony(ctx) {
  const slots = ctx.slotData;
  const key = ctx.key;
  const segs = [];
  let cur = null;
  for (const s of slots) {
    if (!s.chord) { cur = null; continue; }
    if (cur && cur.endSlot === s.i - 1 && cur.root === s.chord.root && cur.templateId === s.chord.templateId) {
      cur.endSlot = s.i;
      cur.endBar = s.bar;
      cur.endBeat = s.beat + (s.beats >= 0.999 ? 1 : s.beats);
      cur.durationBeats += s.beats;
      cur.scoreSum += s.chord.score;
      cur.scoreN++;
      if (s.bassPc === s.chord.root) cur.rootPositionBeats += s.beats;
      continue;
    }
    cur = {
      startSlot: s.i,
      endSlot: s.i,
      startBar: s.bar,
      startBeat: s.beat,
      endBar: s.bar,
      endBeat: s.beat + 1,
      durationBeats: s.beats,
      root: s.chord.root,
      templateId: s.chord.templateId,
      symbol: s.chord.symbol,
      name: s.chord.name,
      scoreSum: s.chord.score,
      scoreN: 1,
      rootPositionBeats: s.bassPc === s.chord.root ? s.beats : 0,
    };
    segs.push(cur);
  }
  const templateOf = (id) => CHORD_TEMPLATE_BY_ID[id];
  const segments = [];
  for (const sg of segs) {
    const tpl = templateOf(sg.templateId);
    const roman = romanNumeral(sg.root, tpl, key);
    const bassPc = latestBassOf(slots, sg.endSlot);
    const tones = tpl.pcs.map((iv) => mod12(sg.root + iv));
    const name = chordName(sg.root, tpl, bassPc);
    segments.push({
      startBar: sg.startBar,
      startBeat: round3(sg.startBeat),
      endBar: sg.endBar,
      durationBeats: round3(sg.durationBeats),
      name,
      symbol: sg.symbol,
      root: sg.root,
      templateId: sg.templateId,
      roman,
      bassPc,
      bassInChord: bassPc != null && tones.includes(bassPc),
      // 模板拟合分可因根音/低音加成略超 1，置信度统一收敛到 [0, 1]
      confidence: round3(Math.min(1, sg.scoreSum / sg.scoreN)),
      rootPositionRatio: sg.durationBeats > 0 ? sg.rootPositionBeats / sg.durationBeats : 0,
      // internal bookkeeping used below; stripped from output
      _startSlot: sg.startSlot,
      _endSlot: sg.endSlot,
    });
  }

  // ---- harmonic rhythm ----
  const perBar = new Map();
  for (const seg of segments) perBar.set(seg.startBar, (perBar.get(seg.startBar) || 0) + 1);
  const barsWithChords = [...perBar.values()];
  const avgChangesPerBar = barsWithChords.length ? barsWithChords.reduce((a, b) => a + b, 0) / ctx.timing.bars.length : 0;
  const harmonicRhythm = {
    averageChordChangesPerBar: round3(avgChangesPerBar),
    label: avgChangesPerBar >= 3 ? 'fast (≥3 per bar)' : avgChangesPerBar >= 1.5 ? 'moderate (1.5–3 per bar)' : avgChangesPerBar >= 0.9 ? 'one per bar' : 'slow (≤1 per bar)',
    chordsPerBar: Object.fromEntries([...perBar.entries()].slice(0, 400)),
  };

  // ---- cadences ----
  const phraseEndBars = ctx.melodyPhraseEndBars || new Set();
  const cadences = [];
  const domPc = mod12(key.tonic + 7);
  const isDominant = (seg) => seg.root === domPc && ['maj', 'dom7'].includes(seg.templateId);
  for (let i = 0; i < segments.length; i++) {
    const a = segments[i];
    const b = segments[i + 1];
    const adjacent = b && b._startSlot === a._endSlot + 1;
    if (b && adjacent) {
      if (isDominant(a) && b.root === key.tonic) {
        // Root position means the tonic chord's bass is its own root; anything else is an inversion.
        const inv = b.bassPc !== b.root;
        cadences.push({
          type: inv ? 'authentic-inverted' : 'authentic',
          label: inv ? '正格终止 V→I（转位/低音非主音）' : '正格终止 V→I（根音位置）',
          bars: [a.startBar, b.startBar], from: `${a.roman} (${a.name})`, to: `${b.roman} (${b.name})`,
          confidence: round3(Math.min(a.confidence, b.confidence)),
        });
      } else if (a.root === mod12(key.tonic + 5) && b.root === key.tonic && ['maj', 'maj7'].includes(a.templateId)) {
        cadences.push({
          type: 'plagal', label: '变格终止 IV→I', bars: [a.startBar, b.startBar],
          from: `${a.roman} (${a.name})`, to: `${b.roman} (${b.name})`, confidence: round3(Math.min(a.confidence, b.confidence)),
        });
      } else if (isDominant(a) && b.root === mod12(key.tonic + (key.mode === 'major' ? 9 : 8)) && ['min', 'min7'].includes(b.templateId)) {
        cadences.push({
          type: 'deceptive', label: '阻碍终止 V→vi/VI', bars: [a.startBar, b.startBar],
          from: `${a.roman} (${a.name})`, to: `${b.roman} (${b.name})`, confidence: round3(Math.min(a.confidence, b.confidence)),
        });
      }
    }
    // half cadence: phrase ends on the dominant and the harmony pauses or moves away from the tonic.
    // "At a bar end" is measured in beats of the actual (possibly non-4/4) bar, not its numerator.
    if (isDominant(a) && (!b || !adjacent || b.root !== key.tonic)) {
      const last = slots[a._endSlot];
      const lastBar = last ? ctx.timing.bars[Math.min(ctx.timing.bars.length - 1, last.bar - 1)] : null;
      const barLenBeats = lastBar ? (lastBar.endTick - lastBar.startTick) / ctx.timing.ppq : 4;
      const isAtBarEnd = !!last && last.beat + last.beats >= barLenBeats - 0.01;
      const phraseEnd = phraseEndBars.size > 0 ? phraseEndBars.has(a.endBar) : isAtBarEnd;
      if (phraseEnd) {
        cadences.push({
          type: 'half', label: '半终止（停在 V，乐句结束）', bars: [a.startBar, a.endBar],
          from: `${a.roman} (${a.name})`, to: b && b.startBar === a.endBar ? `${b.roman}` : '(停顿)', confidence: round3(a.confidence * 0.8),
        });
      }
    }
  }

  // ---- chromatic harmony labels ----
  const secondary = [];
  const borrowed = [];
  const diatonic = diatonicRoots(key.tonic, key.mode);
  const parallelMode = key.mode === 'major' ? 'minor' : 'major';
  const parallelSet = new Set(modeScale(parallelMode).map((i) => mod12(key.tonic + i)));
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const tpl = templateOf(seg.templateId);
    if (isDiatonicChord(seg.root, tpl, key.tonic, key.mode)) continue;
    const next = segments[i + 1];
    // secondary dominant
    if (['maj', 'dom7', 'aug7'].includes(seg.templateId)) {
      const target = mod12(seg.root + 5);
      if (target !== key.tonic && diatonic.has(target) && target !== seg.root) {
        const resolved = !!next && next._startSlot === seg._endSlot + 1 && next.root === target;
        const tr = targetRoman(target, key);
        secondary.push({
          bar: seg.startBar, chord: seg.name, roman: seg.roman,
          label: `${seg.templateId === 'dom7' ? 'V7' : 'V'}/${tr} 副属和弦`,
          target, targetRoman: tr, resolved, next: next && next._startSlot === seg._endSlot + 1 ? next.name : null,
          confidence: resolved ? 0.8 : 0.5,
        });
      }
    }
    // borrowed from the parallel mode
    const tones = tpl.pcs.map((iv) => mod12(seg.root + iv));
    if (parallelSet.has(seg.root) && tones.every((pc) => parallelSet.has(pc))) {
      borrowed.push({
        bar: seg.startBar, chord: seg.name, roman: seg.roman,
        label: key.mode === 'major' ? '借用和弦（同主音小调/调式交替）' : '借用和弦（同主音大调）',
        confidence: 0.62,
      });
    }
    if (seg.templateId === 'dom7' && seg.root === mod12(key.tonic + 1) && next && next._startSlot === seg._endSlot + 1 && next.root === key.tonic) {
      borrowed.push({
        bar: seg.startBar, chord: seg.name, roman: seg.roman, label: '三全音替代 subV7→I', confidence: 0.78,
      });
    }
  }

  // ---- pedal points (bass stays, chords move) ----
  const pedalPoints = [];
  {
    let runStart = 0;
    for (let i = 1; i <= slots.length; i++) {
      const same = i < slots.length && slots[i].i === slots[i - 1].i + 1 && slots[i].bassPc === slots[runStart].bassPc && slots[i].bassPc != null;
      if (!same) {
        const run = slots.slice(runStart, i);
        const totalBeats = run.reduce((a, s) => a + s.beats, 0);
        if (totalBeats >= 8) {
          const roots = new Set(run.filter((s) => s.chord).map((s) => s.chord.root));
          if (roots.size >= 2) {
            pedalPoints.push({
              bars: [run[0].bar, run[run.length - 1].bar], bass: pcName(run[0].bassPc), beats: round3(totalBeats),
              chordRoots: [...roots].map(pcName), label: '持续音（低音保持，和声在上方变化）', confidence: 0.7,
            });
          } else if (roots.size === 1 && totalBeats >= 12) {
            pedalPoints.push({
              bars: [run[0].bar, run[run.length - 1].bar], bass: pcName(run[0].bassPc), beats: round3(totalBeats),
              chordRoots: [...roots].map(pcName), label: '静态持续低音/长音铺底（未观察到上方和声变化）', confidence: 0.45,
            });
          }
        }
        runStart = i;
      }
    }
  }

  // ---- repeated progressions (4-chord loops) ----
  const loops = [];
  {
    const plain = segments.map((s) => s.roman);
    const map = new Map();
    for (let i = 0; i + 4 <= plain.length; i++) {
      const pat = plain.slice(i, i + 4).join(' | ');
      if (!map.has(pat)) map.set(pat, []);
      map.get(pat).push({ bar: segments[i].startBar, slot: segments[i]._startSlot });
    }
    const found = [];
    for (const [pat, occ] of map) {
      // collapse overlapping occurrences sharing a start slot
      const uniq = [];
      const seen = new Set();
      for (const o of occ) { if (!seen.has(o.slot)) { seen.add(o.slot); uniq.push(o); } }
      if (uniq.length >= 2) found.push({ pattern: pat, count: uniq.length, bars: uniq.map((o) => o.bar).slice(0, 12) });
    }
    found.sort((a, b) => b.count - a.count);
    loops.push(...found.slice(0, 5));
  }

  // ---- bass statistics ----
  const bassStats = (() => {
    let chordSlots = 0, rootMatch = 0, chordTone = 0, bassSlots = 0, changes = 0, stepwise = 0;
    let prevPc = null;
    for (const s of slots) {
      if (s.chord) {
        chordSlots++;
        if (s.bassPc === s.chord.root) rootMatch++;
        const tpl = templateOf(s.chord.templateId);
        if (tpl.pcs.some((iv) => mod12(s.chord.root + iv) === s.bassPc)) chordTone++;
      }
      if (s.bassPc != null) {
        bassSlots++;
        if (prevPc != null && s.bassPc !== prevPc) {
          changes++;
          const d = Math.abs(s.bassPc - prevPc);
          const dist = Math.min(d, 12 - d);
          if (dist >= 1 && dist <= 2) stepwise++;
        }
        prevPc = s.bassPc;
      } else prevPc = null;
    }
    const changeRatio = bassSlots > 1 ? changes / (bassSlots - 1) : 0;
    const stepwiseRatio = changes ? stepwise / changes : 0;
    return {
      rootMatchRatio: chordSlots ? round3(rootMatch / chordSlots) : null,
      chordToneRatio: chordSlots ? round3(chordTone / chordSlots) : null,
      bassChangeRatio: round3(changeRatio),
      stepwiseMotionRatio: round3(stepwiseRatio),
      walkingBassLikely: changeRatio >= 0.55 && stepwiseRatio >= 0.5 && changes >= 8,
    };
  })();

  // ---- arpeggiated / broken-chord texture ----
  const arpeggio = (() => {
    let eligible = 0, arp = 0;
    for (const s of slots) {
      if (s.pcs < 3) continue;
      // all sounding pitch classes fit some triad/seventh template?
      let fits = false;
      for (const tpl of CHORD_TEMPLATES) {
        if (!['maj', 'min', 'dim', 'aug', 'sus2', 'sus4'].includes(tpl.id)) continue;
        for (let root = 0; root < 12 && !fits; root++) {
          const set = new Set(tpl.pcs.map((iv) => mod12(root + iv)));
          let ok = true;
          for (let pc = 0; pc < 12; pc++) if (s.weights[pc] > s.totalW * 0.02 && !set.has(pc)) { ok = false; break; }
          if (ok) fits = true;
        }
        if (fits) break;
      }
      if (!fits) continue;
      eligible++;
      const ppq = ctx.timing.ppq;
      if (s.distinctOnsets >= 3 && s.onsetSpread >= ppq / 8) arp++;
    }
    return { beatsWithChordTones: eligible, arpeggiatedBeats: arp, ratio: eligible ? round3(arp / eligible) : null };
  })();

  for (const seg of segments) { delete seg._startSlot; delete seg._endSlot; }

  return {
    segments: segments.slice(0, 2000),
    segmentCount: segments.length,
    truncatedSegments: segments.length > 2000,
    harmonicRhythm,
    cadences,
    secondaryDominants: secondary,
    borrowedChords: borrowed,
    pedalPoints,
    loops,
    bass: bassStats,
    arpeggio,
  };
}

function latestBassOf(slots, slotIndex) {
  const s = slots[slotIndex];
  return s ? s.bassPc : null;
}
