/**
 * Turn the measurements into short, ranked, plain-language findings.
 * Every sentence is phrased as a tendency / clue where it is heuristic;
 * numbers quoted are real outputs of the analysis.
 */
import { round3, keySignatureAccidentals } from './theory.js';

const CADENCE_LABEL = {
  authentic: '正格终止 V→I（根位）',
  'authentic-inverted': '正格终止 V→I（转位）',
  plagal: '变格终止 IV→I',
  deceptive: '阻碍终止 V→vi/VI',
  half: '半终止（停在 V）',
};

export function buildFindings(a) {
  const out = [];
  const add = (topic, text, confidence) => {
    if (text) out.push(confidence != null ? { topic, text, confidence: round3(confidence) } : { topic, text });
  };
  const { key, keyTimeline, harmony, melody, rhythm, form, diagnostics, file } = a;
  if (!file) return out;

  // ---------- key ----------
  if (key && key.name) {
    let t = `整体调性倾向 ${key.name}（置信度 ${key.confidence}，拟合得分 ${key.score}，领先次优 ${key.margin}）。`;
    if (key.relativeAmbiguity) {
      const rel = key.candidates && key.candidates[1] ? key.candidates[1].name : null;
      t += `关系大小调（${rel || '关系调'}）得分接近，大/小调调式需结合听感确认。`;
    }
    add('调性', t, key.confidence);
    if (key.declared) {
      const rel = key.declaredRelation || (key.declaredMismatch ? 'mismatch' : 'match');
      if (rel === 'mismatch') {
        add('调性', `文件内声明的调号为 ${key.declared.name}，与按音高分布判定的 ${key.name} 不一致：可能是移调记谱、调号未更新，或判定错误（以听感为准）。`);
      } else if (rel === 'relative') {
        add('调性', `文件内声明的调号为 ${key.declared.name}，与判定 ${key.name} 是关系大小调，共用同一调号（${keySignatureAccidentals(key.declared.sharpsFlats)}），互不矛盾；MIDI 调号只记录升降号，大调/小调色彩以统计倾向和听感为准。`);
      } else {
        add('调性', `文件内声明调号 ${key.declared.name}，与统计倾向一致（这不能证明判定正确，只说明互不矛盾）。`);
      }
    }
  } else {
    add('调性', '没有可用于调性分析的非鼓音符。');
  }
  if (keyTimeline && Array.isArray(keyTimeline.modulations) && keyTimeline.modulations.length) {
    for (const m of keyTimeline.modulations.slice(0, 4)) {
      add('调性', `滑窗分析提示可能的转调/离调：第 ${m.bars[0]}–${m.bars[1]} 小节倾向 ${m.name}（窗口均值置信度 ${m.confidence}，连续 ${m.windows} 窗）。`, m.confidence);
    }
    add('调性', '滑窗转调提示为启发式结果，模进、反复、转位低音也可能造成假阳性，需听感确认。');
  } else if (keyTimeline && keyTimeline.segments && keyTimeline.segments.length) {
    add('调性', '4 小节滑窗内未发现持续两窗以上的稳定转调提示。');
  }

  // ---------- harmony ----------
  if (harmony) {
    add('和声', `和声节奏：${harmony.harmonicRhythm.label}，平均每小节 ${harmony.harmonicRhythm.averageChordChangesPerBar} 个和弦变化。`);
    if (harmony.loops && harmony.loops.length) {
      for (const lp of harmony.loops.slice(0, 2)) add('和声', `重复的 4 和弦进行：${lp.pattern}（出现 ${lp.count} 次，起始小节 ${lp.bars.join(', ')}）。`);
    }
    if (harmony.cadences && harmony.cadences.length) {
      const groups = new Map();
      for (const c of harmony.cadences) {
        if (!groups.has(c.type)) groups.set(c.type, []);
        groups.get(c.type).push(c);
      }
      const parts = [];
      for (const [type, list] of groups) parts.push(`${CADENCE_LABEL[type] || type} ×${list.length}（第 ${list.slice(0, 4).map((c) => c.bars.join('→')).join('、')} 小节）`);
      add('和声', `终止式线索：${parts.join('；')}。`, Math.min(0.8, Math.max(...harmony.cadences.map((c) => c.confidence || 0.5))));
    }
    if (harmony.secondaryDominants && harmony.secondaryDominants.length) {
      const ex = harmony.secondaryDominants.slice(0, 3).map((s) => `第 ${s.bar} 小节 ${s.chord}（${s.label}，随后进行到 ${s.next}）`);
      add('和声', `副属和弦线索 ${harmony.secondaryDominants.length} 处（均已观察到解决）：${ex.join('；')}。`, 0.6);
    }
    if (harmony.borrowedChords && harmony.borrowedChords.length) {
      const ex = harmony.borrowedChords.slice(0, 3).map((s) => `第 ${s.bar} 小节 ${s.chord}（${s.label}）`);
      add('和声', `调式交替/借用和弦线索 ${harmony.borrowedChords.length} 处：${ex.join('；')}。`, 0.55);
    }
    if (harmony.pedalPoints && harmony.pedalPoints.length) {
      const p = harmony.pedalPoints[0];
      add('和声', `持续音线索：第 ${p.bars[0]}–${p.bars[1]} 小节低音 ${p.bass} 持续约 ${p.beats} 拍，上方和弦根音 ${p.chordRoots.join('/')}（${p.label}）。`, p.confidence);
    }
    if (harmony.bass) {
      const b = harmony.bass;
      const pct = (v) => (v != null ? (v * 100).toFixed(0) + '%' : '—');
      add('和声', `低音与和弦根音一致的拍位占 ${pct(b.rootMatchRatio)}，低音为和弦音占 ${pct(b.chordToneRatio)}，低音级进移动比例 ${pct(b.stepwiseMotionRatio)}${b.walkingBassLikely ? '（具备行进低音特征）' : ''}。`);
    }
    if (harmony.arpeggio && harmony.arpeggio.ratio != null && harmony.arpeggio.beatsWithChordTones >= 8) {
      add('织体', `在音高组可归入三和弦的拍位中，约 ${(harmony.arpeggio.ratio * 100).toFixed(0)}% 的拍位是先后奏出的分解和弦/琶音型起音（而非同时按下）。`);
    }
  } else {
    add('和声', '没有可用于和声分析的非鼓音符。');
  }

  // ---------- melody ----------
  if (melody) {
    if (melody.source === 'track') {
      add('旋律', `旋律取自第 ${melody.sourceTrack + 1} 轨（其单声部起音特征最明显，平均音高在候选旋律轨中最高）；若听感上主旋律在别处，请改用听感。`, melody.confidence);
    } else {
      add('旋律', `未找到明确的单声部旋律轨，旋律按“每个起音时刻的最高音”(skyline) 估计；复调密集处可能只抓到最高声部或和弦冠音。`, melody.confidence);
    }
    add('旋律', `旋律音域 ${melody.range.low}–${melody.range.high}（跨 ${melody.range.semitones} 个半音），共 ${melody.noteCount} 个旋律起音，划分为 ${melody.phraseCount} 个乐句。`);
    if (melody.motifs && melody.motifs.length) {
      const m = melody.motifs[0];
      const iv = m.intervals.map((x) => (x > 0 ? `+${x}` : `${x}`)).join(',');
      add('旋律', `最显著的重复音型：${m.noteCount} 音动机 [${iv}] 出现 ${m.count} 次（第 ${m.occurrences.slice(0, 6).map((o) => o.bar).join(', ')} 小节起）。`);
    }
    const is = melody.intervalStats;
    add('旋律', `相邻音程走向：级进 ${(is.stepwiseRatio * 100).toFixed(0)}%，同音反复 ${(is.repeatedRatio * 100).toFixed(0)}%，跳进(>全音) ${(is.leapRatio * 100).toFixed(0)}%，最大跳进 ${is.largestLeapSemitones} 个半音。`);
    const dh = Object.entries(melody.degreeHistogram || {}).sort((x, y) => y[1] - x[1]);
    if (dh.length) add('旋律', `旋律音级分布（相对 ${key && key.name ? key.name : '当前调'}）：最常用 ${dh.slice(0, 4).map(([d, c]) => `${d} 级×${c}`).join('、')}。`);
  } else {
    add('旋律', '没有可用于旋律分析的非鼓音符。');
  }
  if (a.doubling && a.doubling.length) {
    const d0 = a.doubling.slice(0, 3).map((d) => `第 ${d.otherTrack + 1} 轨以${d.type === 'octave' ? '八度' : '同度'}叠加 ${d.pairs} 个音（约占旋律音的 ${(d.ratio * 100).toFixed(0)}%）`);
    add('旋律', `旋律叠加线索：${d0.join('；')}。`);
  }

  // ---------- rhythm ----------
  // Texture/register findings are derived from pitched non-drum notes; a drum-only file has none.
  const hasPitch = !!(file && file.nonDrumNotes > 0);
  if (rhythm) {
    if (rhythm.swing && rhythm.swing.samples >= 20) {
      add('律动', `反拍八分音符位置中位数 ${rhythm.swing.offbeatMedianPosition}（0.5 为平直，≈0.67 为三连音感摇摆）→ ${rhythm.swing.label}。`);
    }
    if (rhythm.microtiming) {
      add('律动', `起音相对网格的时间偏差：平均 |偏差| ${rhythm.microtiming.meanAbsMs} ms，标准差 ${rhythm.microtiming.stdMs} ms → ${rhythm.microtiming.label}。`);
    }
    add('律动', `切分线索：${rhythm.syncopation.label}（拍外起音占 ${rhythm.syncopation.offbeatRatio != null ? (rhythm.syncopation.offbeatRatio * 100).toFixed(0) + '%' : '—'}，其中跨拍延音式切分占 ${rhythm.syncopation.syncopatedRatio != null ? (rhythm.syncopation.syncopatedRatio * 100).toFixed(0) + '%' : '—'}）。`);
    if (rhythm.groove && rhythm.groove.tripletFeelLikely) {
      add('律动', `拍外起音中有 ${(rhythm.groove.tripletLikeRatio * 100).toFixed(0)}% 落在 1/3–2/3 拍位置，提示三连音/Swing 律动。`);
    }
    if (rhythm.texture && hasPitch) {
      const tx = rhythm.texture;
      add('织体', `${tx.label}：起音中属于 3 音以上同时发声簇的占 ${(tx.blockChordRatio * 100).toFixed(0)}%；同时发声数最大 ${tx.polyphony.max}、有声时段平均 ${tx.polyphony.meanWhileSounding}。`);
    }
    if (rhythm.register && hasPitch) {
      const r = rhythm.register;
      add('织体', `音区分布（非鼓音符数）：低音区(<C3) ${r.bass_0_47}，中低(48–59) ${r.lowMid_48_59}，中(60–71) ${r.mid_60_71}，高(72–83) ${r.high_72_83}，极高(≥84) ${r.top_84plus}。`);
    }
    if (rhythm.drums && rhythm.drums.present) {
      const d = rhythm.drums;
      const bits = [];
      if (d.fourOnTheFloorRatio != null && d.fourOnTheFloorRatio >= 0.5) bits.push(`4/4 小节中 ${(d.fourOnTheFloorRatio * 100).toFixed(0)}% 为四拍全底鼓（four-on-the-floor）`);
      if (d.backbeatRatio != null && d.backbeatRatio >= 0.5) bits.push(`4/4 小节中 ${(d.backbeatRatio * 100).toFixed(0)}% 在 2、4 拍有军鼓反拍`);
      if (d.fillBars && d.fillBars.length) bits.push(`疑似鼓加花小节：${d.fillBars.slice(0, 12).join(', ')}`);
      if (bits.length) add('鼓组', `鼓组线索：${bits.join('；')}。${d.note}`);
      else add('鼓组', `检测到 ${d.count} 个通道 10 的打击乐音符（${Object.entries(d.groupCounts).map(([g, c]) => `${g}×${c}`).join('、')}），未匹配到典型的四踩/反拍型。${d.note}`);
    }
    if (rhythm.dynamics) {
      for (const t of rhythm.dynamics.slice(0, 12)) {
        if (t.trends && t.trends.length) {
          const tr = t.trends[0];
          add('力度', `第 ${t.track + 1} 轨（${t.name || '未命名'}）第 ${tr.bars[0]}–${tr.bars[1]} 小节疑似${tr.type === 'crescendo' ? '渐强' : '渐弱'}（4 小节窗平均力度变化 ${tr.gain > 0 ? '+' : ''}${tr.gain}）。`, tr.confidence);
        }
      }
      const loud = rhythm.dynamics.filter((t) => t.velocityStd >= 22).length;
      if (loud) add('力度', `${loud} 条轨道的力度标准差 ≥ 22，说明存在较明显的强弱层次或人性化力度变化。`);
    }
  }

  // ---------- form ----------
  if (form && form.blockCount) {
    const approx = form.blocks.some((b) => b.partial) ? '（按小节分块比较音高/节奏轮廓的相似度；带 * 的块不完整）' : '（按小节分块比较音高/节奏轮廓的相似度）';
    add('结构', `结构轮廓：${form.structure}（${form.uniqueLabels} 种标签，重复比例 ${(form.repetitionRatio * 100).toFixed(0)}%）。${approx}`);
  }

  // ---------- reliability ----------
  if (diagnostics && diagnostics.reliability) {
    add('数据', `可靠性评估：${diagnostics.reliability.level}。${diagnostics.reliability.reasons.join('；')}。`);
  }

  const MAX = 30;
  if (out.length > MAX) {
    const trimmed = out.slice(0, MAX - 1);
    trimmed.push({ topic: '说明', text: `另有 ${out.length - (MAX - 1)} 条次要发现被省略；可查看完整 JSON 或分项模式。` });
    return trimmed;
  }
  return out;
}
