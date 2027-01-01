/** Rhythm, groove, texture, drums and dynamics measurements. */
import { round3, mean, std, median, clamp } from './theory.js';

const DRUM_GROUPS = {
  kick: [35, 36], snare: [38, 40], clap: [39], closedHat: [42, 44], openHat: [46],
  crash: [49, 52, 55, 57], ride: [51, 53, 59], tom: [41, 43, 45, 47, 48, 50],
};

function drumGroup(pitch) {
  for (const [g, list] of Object.entries(DRUM_GROUPS)) if (list.includes(pitch)) return g;
  return 'other';
}

/** Group note onsets into near-simultaneous clusters (tolerance in ticks). */
export function onsetClusters(notes, tol) {
  const sorted = [...notes].sort((a, b) => a.startTick - b.startTick || b.pitch - a.pitch);
  const clusters = [];
  let cur = null;
  for (const n of sorted) {
    if (cur && n.startTick - cur.startTick <= tol) {
      cur.notes.push(n);
      cur.endTick = Math.max(cur.endTick, n.endTick);
    } else {
      cur = { startTick: n.startTick, endTick: n.endTick, notes: [n] };
      clusters.push(cur);
    }
  }
  return clusters;
}

/** Time-weighted polyphony profile for a set of notes. */
export function polyphonyProfile(notes) {
  if (!notes.length) return { max: 0, meanWhileSounding: 0, meanOverDuration: 0, coveredTime: 0, polyTime: 0, monoTime: 0, polyRatio: 0, monoRatio: 0 };
  const events = [];
  let maxT = 0;
  for (const n of notes) {
    if (n.endTick <= n.startTick) continue;
    events.push([n.startTick, 1], [n.endTick, -1]);
    if (n.endTick > maxT) maxT = n.endTick;
  }
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1]); // ends before starts at the same tick
  let cur = 0, prevT = null, max = 0, sumCurDt = 0, covered = 0, poly = 0, mono = 0;
  let i = 0;
  while (i < events.length) {
    const t = events[i][0];
    if (prevT !== null && t > prevT) {
      const dt = t - prevT;
      if (cur > 0) covered += dt;
      if (cur >= 3) poly += dt;
      if (cur === 1) mono += dt;
      sumCurDt += cur * dt;
    }
    while (i < events.length && events[i][0] === t) { cur += events[i][1]; i++; }
    if (cur > max) max = cur;
    prevT = t;
  }
  let minT = Infinity;
  for (const n of notes) if (n.startTick < minT) minT = n.startTick;
  const span = Math.max(1e-9, maxT - (isFinite(minT) ? minT : 0));
  return {
    max,
    meanWhileSounding: covered > 0 ? sumCurDt / covered : 0,
    meanOverDuration: sumCurDt / span,
    coveredTime: covered, polyTime: poly, monoTime: mono,
    polyRatio: covered > 0 ? poly / covered : 0,
    monoRatio: covered > 0 ? mono / covered : 0,
  };
}

export function analyzeRhythm(ctx) {
  const { nonDrums, drums, timing, tracks } = ctx;
  const ppq = timing.ppq;

  // ---------------- micro-timing, syncopation, swing ----------------
  const devMs = [];
  const offbeatFracs = [];
  let eligible = 0, offbeat = 0, syncopated = 0, tripletish = 0, nearSixteenth = 0;
  for (const n of nonDrums) {
    const beatPos = n.startTick / ppq;
    const frac = beatPos - Math.floor(beatPos + 1e-7);
    const devBeat = beatPos - Math.round(beatPos * 4) / 4;
    devMs.push(devBeat * timing.secondsPerBeatAt(n.startTick) * 1000);
    const onBeat = frac < 0.08 || frac > 0.92;
    if (!onBeat) {
      offbeatFracs.push(frac);
      if (Math.abs(frac - 1 / 3) < 0.05 || Math.abs(frac - 2 / 3) < 0.05) tripletish++;
      if (Math.abs(frac - 0.25) < 0.035 || Math.abs(frac - 0.75) < 0.035) nearSixteenth++;
    }
    if (n.durBeats >= 0.25) {
      eligible++;
      if (!onBeat) {
        offbeat++;
        if (Math.floor(beatPos + n.durBeats - 1e-6) > Math.floor(beatPos + 1e-6)) syncopated++;
      }
    }
  }
  const swingPositions = offbeatFracs.filter((f) => f > 0.42 && f < 0.72);
  let swing = null;
  if (swingPositions.length >= 20) {
    const med = median(swingPositions);
    swing = {
      samples: swingPositions.length,
      offbeatMedianPosition: round3(med),
      label: med < 0.565 ? 'straight-ish' : med < 0.62 ? 'light swing' : med < 0.70 ? 'swing' : 'hard swing / shuffle',
      note: '仅统计落在拍内 0.42–0.72 位置的起音；若为十六分音符律动或三连音，此指标不等于 swing 比例',
    };
  }
  const microtiming = devMs.length ? {
    samples: devMs.length,
    meanMs: round3(mean(devMs)),
    stdMs: round3(std(devMs)),
    meanAbsMs: round3(mean(devMs.map(Math.abs))),
    label: std(devMs) > 18 ? '带明显人性化/自由节奏偏差' : std(devMs) > 5 ? '轻微时间偏差' : '接近量化网格',
  } : null;

  const offbeatCount = offbeatFracs.length;
  const syncopation = {
    eligibleNotes: eligible,
    offbeatRatio: eligible ? round3(offbeat / eligible) : null,
    syncopatedRatio: eligible ? round3(syncopated / eligible) : null,
    label: eligible < 10 ? '样本过少' : syncopated / eligible >= 0.25 ? '明显切分' : syncopated / eligible >= 0.1 ? '有切分' : '切分较少',
    note: '切分定义：起音在拍外(距整拍>0.08拍)且时值跨过下一个整拍边界(时值≥0.25拍)',
  };
  const groove = {
    tripletLikeRatio: offbeatCount ? round3(tripletish / offbeatCount) : null,
    sixteenthOffbeatRatio: offbeatCount ? round3(nearSixteenth / offbeatCount) : null,
    tripletFeelLikely: offbeatCount >= 20 && tripletish / offbeatCount >= 0.12,
  };

  // ---------------- note value histogram ----------------
  const buckets = { lt0_25: 0, q0_25: 0, q0_5: 0, q0_75: 0, q1: 0, q1_5: 0, q3: 0, long: 0 };
  for (const n of nonDrums) {
    const d = n.durBeats;
    if (d < 0.25) buckets.lt0_25++;
    else if (d < 0.5) buckets.q0_25++;
    else if (d < 0.75) buckets.q0_5++;
    else if (d < 1) buckets.q0_75++;
    else if (d < 1.5) buckets.q1++;
    else if (d < 3) buckets.q1_5++;
    else if (d < 8) buckets.q3++;
    else buckets.long++;
  }
  const noteValues = { buckets, medianBeats: nonDrums.length ? round3(median(nonDrums.map((n) => n.durBeats))) : 0, count: nonDrums.length };

  // ---------------- texture: onset clusters / block chords / polyphony ----------------
  const tol = Math.max(1, ppq / 16);
  const clusters = onsetClusters(nonDrums, tol);
  ctx.onsetClusters = clusters;
  let blockNotes = 0;
  for (const c of clusters) {
    const distinct = new Set(c.notes.map((n) => n.pitch)).size;
    if (c.notes.length >= 3 && distinct >= 3) blockNotes += c.notes.length;
  }
  const totalNonDrum = Math.max(1, nonDrums.length);
  const blockChordRatio = round3(blockNotes / totalNonDrum);
  const clusters3Plus = clusters.filter((c) => c.notes.length >= 3 && new Set(c.notes.map((n) => n.pitch)).size >= 3).length;
  const poly = polyphonyProfile(nonDrums);
  const texture = {
    blockChordRatio,
    clusters3Plus,
    clusterCount: clusters.length,
    polyphony: {
      max: poly.max,
      meanWhileSounding: round3(poly.meanWhileSounding),
      meanOverDuration: round3(poly.meanOverDuration),
      coveredSeconds: round3(poly.coveredTime / ppq * timing.secondsPerBeatAt(0)),
      shareOfTimeWith3PlusNotes: round3(poly.polyRatio),
      shareOfTimeMonophonic: round3(poly.monoRatio),
    },
    arpeggiatedBeatsRatio: ctx.harmony ? ctx.harmony.arpeggio.ratio : null,
    label: blockChordRatio >= 0.35 ? '以同时发声的块状和弦/柱式和弦为主' : (ctx.harmony && ctx.harmony.arpeggio.ratio >= 0.3) ? '含较多分解和弦/琶音型起音' : '混合织体或单线条为主',
  };

  // ---------------- register distribution ----------------
  const reg = { bass_0_47: 0, lowMid_48_59: 0, mid_60_71: 0, high_72_83: 0, top_84plus: 0 };
  for (const n of nonDrums) {
    if (n.pitch < 48) reg.bass_0_47++;
    else if (n.pitch < 60) reg.lowMid_48_59++;
    else if (n.pitch < 72) reg.mid_60_71++;
    else if (n.pitch < 84) reg.high_72_83++;
    else reg.top_84plus++;
  }

  // ---------------- drums ----------------
  const drumStats = { present: drums.length > 0, count: drums.length };
  if (drums.length) {
    const groupCounts = {};
    for (const n of drums) { const g = drumGroup(n.pitch); groupCounts[g] = (groupCounts[g] || 0) + 1; }
    drumStats.groupCounts = groupCounts;
    // per-bar grid classification (16th resolution)
    const byBar = new Map();
    for (const n of drums) {
      const barInfo = timing.bars[Math.min(timing.bars.length - 1, n.bar - 1)];
      const grid16 = Math.round(((n.startTick - barInfo.startTick) / ppq) * 4);
      if (!byBar.has(n.bar)) byBar.set(n.bar, { bar: barInfo, notes: [] });
      byBar.get(n.bar).notes.push({ ...n, grid16, group: drumGroup(n.pitch) });
    }
    let bars4 = 0, fourOnFloor = 0, backbeat = 0;
    const fillBars = [];
    const lastBeatCounts = [];
    for (const [, info] of byBar) {
      const bar = info.bar;
      const beats = bar.endTick - bar.startTick > 0 ? Math.round((bar.endTick - bar.startTick) / ppq) : 0;
      if (bar.numerator === 4 && bar.denominator === 4 && beats === 4) {
        bars4++;
        const kickQuarters = new Set(info.notes.filter((n) => n.group === 'kick' && n.grid16 % 4 === 0).map((n) => Math.round(n.grid16 / 4)));
        if ([0, 1, 2, 3].every((q) => kickQuarters.has(q))) fourOnFloor++;
        const snareQuarters = new Set(info.notes.filter((n) => n.group === 'snare' && n.grid16 % 4 === 0).map((n) => Math.round(n.grid16 / 4)));
        if (snareQuarters.has(1) && snareQuarters.has(3)) backbeat++;
      }
      const lastBeatStartSixteenth = (beats - 1) * 4;
      const lc = info.notes.filter((n) => n.grid16 >= lastBeatStartSixteenth).length;
      lastBeatCounts.push(lc);
      info.lastBeatCount = lc;
    }
    const medLast = median(lastBeatCounts);
    for (const [, info] of byBar) if (info.lastBeatCount >= Math.max(3, medLast * 2)) fillBars.push(info.bar.i);
    drumStats.fourOnTheFloorRatio = bars4 ? round3(fourOnFloor / bars4) : null;
    drumStats.backbeatRatio = bars4 ? round3(backbeat / bars4) : null;
    drumStats.fillBars = fillBars.slice(0, 40);
    drumStats.note = '鼓组按 GM 打击乐音高归类（kick 35/36、snare 38/40、hat 42/44/46 等）；非 GM 映射时结论仅供参考';
  }

  // ---------------- dynamics per track ----------------
  const dynamics = [];
  for (const t of tracks) {
    if (!t.nonDrumNotes.length) continue;
    const vels = t.nonDrumNotes.map((n) => n.velocity);
    const info = {
      track: t.index, name: t.name, notes: vels.length,
      velocityMean: round3(mean(vels)), velocityStd: round3(std(vels)),
      velocityMin: Math.min(...vels), velocityMax: Math.max(...vels),
    };
    // 4-bar window velocity trend
    const barVels = new Map();
    for (const n of t.nonDrumNotes) {
      if (!barVels.has(n.bar)) barVels.set(n.bar, []);
      barVels.get(n.bar).push(n.velocity);
    }
    const barList = [...barVels.keys()].sort((a, b) => a - b);
    if (barList.length >= 4) {
      const firstBar = barList[0], lastBar = barList[barList.length - 1];
      const wins = [];
      for (let b = firstBar; b <= lastBar; b += 4) {
        const vals = [];
        for (let k = b; k < b + 4; k++) if (barVels.has(k)) vals.push(...barVels.get(k));
        wins.push({ bar: b, mean: vals.length ? mean(vals) : null, n: vals.length });
      }
      const valid = wins.filter((w) => w.mean !== null && w.n >= 4);
      let runUp = [], runDown = [];
      const trends = [];
      for (let i = 1; i < valid.length; i++) {
        const d = valid[i].mean - valid[i - 1].mean;
        if (d >= 3) {
          if (!runUp.length) runUp = [valid[i - 1]];
          runUp.push(valid[i]);
        } else {
          if (runUp.length >= 3) trends.push({ type: 'crescendo', bars: [runUp[0].bar, runUp[runUp.length - 1].bar + 3], gain: round3(runUp[runUp.length - 1].mean - runUp[0].mean), confidence: 0.55 });
          runUp = [];
        }
        if (d <= -3) {
          if (!runDown.length) runDown = [valid[i - 1]];
          runDown.push(valid[i]);
        } else {
          if (runDown.length >= 3) trends.push({ type: 'decrescendo', bars: [runDown[0].bar, runDown[runDown.length - 1].bar + 3], gain: round3(runDown[runDown.length - 1].mean - runDown[0].mean), confidence: 0.55 });
          runDown = [];
        }
      }
      if (runUp.length >= 3) trends.push({ type: 'crescendo', bars: [runUp[0].bar, runUp[runUp.length - 1].bar + 3], gain: round3(runUp[runUp.length - 1].mean - runUp[0].mean), confidence: 0.55 });
      if (runDown.length >= 3) trends.push({ type: 'decrescendo', bars: [runDown[0].bar, runDown[runDown.length - 1].bar + 3], gain: round3(runDown[runDown.length - 1].mean - runDown[0].mean), confidence: 0.55 });
      if (trends.length) info.trends = trends;
    }
    dynamics.push(info);
  }

  return { syncopation, swing, microtiming, groove, noteValues, texture, register: reg, drums: drumStats, dynamics };
}
