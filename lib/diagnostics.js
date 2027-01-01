/**
 * Data-quality diagnostics: surfaces everything that could make the musical
 * conclusions look more certain than they are (silence, sparse bars, quantisation
 * artefacts, truncation, parse warnings, empty tracks, drum-only material...).
 */
import { round3, median } from './theory.js';

export function buildDiagnostics(ctx, parts) {
  const { parsed, timing, tracks, nonDrums, drums } = ctx;
  const { key, harmony, melody, rhythm, form } = parts;
  const ppq = timing.ppq;
  const anomalies = [];
  const all = [...nonDrums, ...drums];

  // -------- time coverage --------
  let firstTick = Infinity, soundEndTick = 0;
  for (const n of all) {
    if (n.startTick < firstTick) firstTick = n.startTick;
    if (n.endTick > soundEndTick) soundEndTick = n.endTick;
  }
  if (!all.length) { firstTick = 0; soundEndTick = 0; }
  const notatedEndTick = timing.bars.length ? timing.bars[timing.bars.length - 1].endTick : 0;
  const trailingTicks = Math.max(0, notatedEndTick - soundEndTick);
  const trailingSilenceBeats = trailingTicks / ppq;
  const trailingSilenceSeconds = trailingTicks > 0 ? Math.max(0, timing.tickToSeconds(notatedEndTick) - timing.tickToSeconds(soundEndTick)) : 0;
  const leadingSilenceBeats = firstTick / ppq;
  if (trailingSilenceBeats >= 1) {
    anomalies.push({ code: 'TRAILING_SILENCE', text: `记谱在最后一个音符结束后还延续约 ${round3(trailingSilenceBeats)} 拍（${round3(trailingSilenceSeconds)} 秒），可能是尾部空白小节` });
  }
  if (leadingSilenceBeats >= 0.5) {
    anomalies.push({ code: 'LEADING_SILENCE', text: `第一个音符在第 ${round3(leadingSilenceBeats)} 拍才开始，开头有休止/空白` });
  }

  // -------- tracks --------
  const silentTracks = tracks.filter((t) => t.notes.length === 0).map((t) => ({ track: t.index + 1, name: t.name || '(未命名)' }));
  if (silentTracks.length) {
    anomalies.push({ code: 'SILENT_TRACKS', text: `${silentTracks.length} 条轨道没有任何音符（可能只有元数据/控制器事件）`, tracks: silentTracks.slice(0, 12) });
  }
  const channels = new Set();
  for (const t of tracks) for (const c of t.channels) channels.add(c);

  // -------- notes sanity --------
  const soft = nonDrums.filter((n) => n.velocity < 40).length;
  const softShare = nonDrums.length ? soft / nonDrums.length : 0;
  if (nonDrums.length >= 20 && softShare >= 0.3) {
    anomalies.push({ code: 'SOFT_NOTES', text: `${Math.round(softShare * 100)}% 的非鼓音符力度 < 40（很轻），可能影响声部识别` });
  }
  const veryShort = nonDrums.filter((n) => n.durBeats < 0.05).length;
  if (veryShort > 0) {
    anomalies.push({ code: 'VERY_SHORT_NOTES', text: `${veryShort} 个音符时值短于 0.05 拍（约 25ms@120bpm），多为颤音/装饰或解析到极短触发音` });
  }
  const veryLong = nonDrums.filter((n) => n.durBeats >= 8);
  if (veryLong.length) {
    anomalies.push({ code: 'LONG_NOTES', text: `${veryLong.length} 个音符时值 ≥ 8 拍（长延音/可能为漏掉的 note-off）`, examples: veryLong.slice(0, 5).map((n) => ({ track: n.track + 1, bar: n.bar, beats: round3(n.durBeats) })) });
  }
  const outOfRange = nonDrums.filter((n) => n.pitch < 21 || n.pitch > 108).length;
  if (outOfRange) {
    anomalies.push({ code: 'OUT_OF_RANGE', text: `${outOfRange} 个非鼓音符超出钢琴音域 A0(21)–C8(108)，可能是打击乐写在旋律通道或特殊音源` });
  }

  // -------- bar density --------
  const onsetsPerBar = new Map();
  for (const n of nonDrums) onsetsPerBar.set(n.bar, (onsetsPerBar.get(n.bar) || 0) + 1);
  const counts = timing.bars.map((b) => onsetsPerBar.get(b.i) || 0);
  const med = counts.length ? median(counts) : 0;
  const denseThreshold = Math.max(24, med * 4);
  const denseBars = timing.bars.filter((b) => (onsetsPerBar.get(b.i) || 0) >= denseThreshold).map((b) => b.i).slice(0, 20);
  if (denseBars.length) {
    anomalies.push({ code: 'DENSE_BARS', text: `第 ${denseBars.join(', ')} 小节起音数远超中位数（${med}/小节），多为密集音型/华彩；和声按拍归并的结论在那几小节较粗`, bars: denseBars });
  }
  const emptyBars = timing.bars.filter((b) => !(onsetsPerBar.get(b.i) > 0)).map((b) => b.i);
  const emptyRanges = [];
  for (const b of emptyBars) {
    const last = emptyRanges[emptyRanges.length - 1];
    if (last && last[1] === b - 1) last[1] = b; else emptyRanges.push([b, b]);
  }
  if (emptyRanges.length) {
    anomalies.push({ code: 'EMPTY_BARS', text: `${emptyRanges.length} 段小节没有任何非鼓起音（可能为纯鼓段、间奏空拍或空白小节）`, ranges: emptyRanges.slice(0, 12) });
  }

  // -------- tempo sanity --------
  let oddTempos = 0;
  for (const s of timing.tempoSegments) {
    const bpm = 60 / (s.usPerQuarter / 1e6);
    if (bpm < 20 || bpm > 400) oddTempos++;
  }
  if (oddTempos) {
    anomalies.push({ code: 'ODD_TEMPO', text: `${oddTempos} 段速度事件换算后 BPM 在 20–400 之外（注意极快/极慢或速度曲线）` });
  }

  // -------- truncation --------
  const truncation = {
    melodyLine: !!(melody && melody.truncated),
    melodyPhrases: !!(melody && melody.phrasesTruncated),
    harmonySegments: !!(harmony && harmony.truncatedSegments),
  };
  if (truncation.melodyLine || truncation.melodyPhrases || truncation.harmonySegments) {
    anomalies.push({ code: 'TRUNCATED_OUTPUT', text: '部分输出列表因规模上限被截断（旋律音符/乐句/和弦段），统计量仍基于完整数据计算' });
  }

  // -------- reliability verdict --------
  const reasons = [];
  let level;
  const keyConf = key && typeof key.confidence === 'number' ? key.confidence : 0;
  const noHarmonyMaterial = nonDrums.length === 0;
  if (noHarmonyMaterial) {
    level = 'low'; reasons.push('没有任何非鼓音符，调性/和声/旋律结论不适用');
  } else if (keyConf >= 0.55 && !(key.relativeAmbiguity) && (melody && melody.source === 'track') && (rhythm.texture.polyphony.max <= 4)) {
    level = 'high'; reasons.push('音高直方图拟合度较高、关系大小调不模糊、旋律来自单声部轨道、同时发声数不高');
  } else if (keyConf >= 0.3) {
    level = 'medium';
    if (key.relativeAmbiguity) reasons.push('主调与关系大小调得分接近，调式(大小调)判定需结合听感');
    if (melody && melody.source === 'skyline') reasons.push('未找到明显的单声部旋律轨，旋律为最高声部(skyline)估计');
    if (rhythm.texture.polyphony.max > 4) reasons.push('同时发声较多（复调/密集织体），逐音和弦判定可能只反映瞬时音组');
    if (!reasons.length) reasons.push('调性拟合度中等，和声细节建议结合听感核对');
  } else {
    level = 'low'; reasons.push('调性拟合度低（半音化/无调性/织体复杂或音符过少），结论仅作参考');
    if (melody && melody.source === 'skyline') reasons.push('旋律为最高声部(skyline)估计');
  }
  if (parsed.smpte) reasons.push('SMPTE 时间基准：小节/拍位为近似换算');
  if (parsed.format === 2) reasons.push('format 2：各轨独立，按同时发声合并分析可靠性低');

  const parseWarnings = parsed.warnings || [];
  return {
    notation: {
      ppq,
      smpte: !!parsed.smpte,
      bars: timing.bars.length,
      totalBeats: round3(timing.totalBeats),
      durationSeconds: round3(timing.durationSeconds),
      soundingSeconds: round3(timing.tickToSeconds(soundEndTick)),
      trailingSilenceSeconds: round3(trailingSilenceSeconds),
      trailingSilenceBeats: round3(trailingSilenceBeats),
      leadingSilenceBeats: round3(leadingSilenceBeats),
      timeSignatures: timing.timeSigs.map((s) => ({ tick: s.tick, sig: `${s.numerator}/${s.denominator}` })),
      tempoSegments: timing.tempoSegments.length,
    },
    counts: {
      tracks: tracks.length,
      tracksWithNotes: tracks.filter((t) => t.notes.length > 0).length,
      totalEvents: parsed.totalEvents,
      totalNotes: parsed.totalNotes,
      nonDrumNotes: nonDrums.length,
      drumNotes: drums.length,
      channelsUsed: [...channels].sort((a, b) => a - b).map((c) => c + 1),
    },
    excludedFromHarmony: { drumNotes: drums.length, reason: '通道 10（索引 9）上的音符按 GM 打击乐处理，不参与调性/和声/旋律/段落分析' },
    anomalies,
    reliability: { level, reasons, keyConfidence: round3(keyConf), melodySource: melody ? melody.source : null },
    parseWarnings: { count: parseWarnings.length, warnings: parseWarnings.slice(0, 30), truncated: parseWarnings.length > 30 },
    truncation,
  };
}
