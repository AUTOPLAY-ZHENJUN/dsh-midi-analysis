/**
 * Chinese Markdown report renderer for analyzeMidi() output.
 * Pure function: (analysis, { detail, sections, maxChars }) -> string.
 * No fs / host dependencies, so it can be unit-tested and reused outside DSH.
 */
import { pcName, midiName, keySignatureAccidentals } from './theory.js';

export const REPORT_SECTIONS = ['key', 'harmony', 'melody', 'rhythm', 'tracks', 'form', 'data'];

const ROLE_LABEL = {
  empty: '空轨',
  melody: '旋律（主选）',
  'melody-candidate': '旋律候选',
  harmony: '和声/复调',
  mixed: '混合',
  drums: '鼓',
  bass: '低音',
};

const BUCKET_LABEL = {
  lt0_25: '<¼拍',
  q0_25: '¼–½拍',
  q0_5: '½–¾拍',
  q0_75: '¾–1拍',
  q1: '1–1.5拍',
  q1_5: '1.5–3拍',
  q3: '3–8拍',
  long: '≥8拍',
};

// ------------------------------------------------------------------ helpers

function pct(v) {
  return v == null ? '—' : `${Math.round(v * 100)}%`;
}

function signed(x) {
  return Number(x) > 0 ? `+${x}` : `${x}`;
}

function cell(v) {
  return String(v ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function table(headers, rows) {
  return [
    `| ${headers.join(' | ')} |`,
    `|${headers.map(() => ' --- ').join('|')}|`,
    ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`),
  ];
}

function pickSections(sections) {
  if (sections == null) return null;
  const arr = Array.isArray(sections) ? sections : String(sections).split(/[,，\s]+/);
  const picked = new Set(arr.map((s) => String(s).trim().toLowerCase()).filter((s) => REPORT_SECTIONS.includes(s)));
  // An explicit list with no known section falls back to "all" rather than an empty shell.
  return picked.size ? picked : null;
}

function trackName(a, internalIndex) {
  const t = (a.tracks || []).find((x) => x.index === internalIndex + 1);
  return t && t.name ? t.name : '未命名';
}

// ------------------------------------------------------------------ header

function renderHeader(a) {
  const f = a.file;
  const t = f.tempo || {};
  const bpmText = t.constant
    ? `${t.initialBpm} BPM（恒定）`
    : `${t.bpmMin}–${t.bpmMax} BPM（初始 ${t.initialBpm}，${t.tempoEventCount} 个速度事件）`;
  const out = [];
  out.push(`# MIDI 分析：${f.name || '（未命名）'}`);
  out.push('');
  out.push(`- 格式：SMF format ${f.format} · ${f.actualTracks} 轨（有音符 ${f.tracksWithNotes}）· 拍号 ${t.signature || '—'} · ${bpmText} · PPQ ${f.ppq ?? '—（SMPTE）'} · ${f.barCount} 小节 · ${f.durationText}（${f.durationSeconds} 秒）`);
  out.push(`- 音符：非鼓 ${f.nonDrumNotes} · 鼓 ${f.drumNotes} · 事件 ${f.totalEvents} · 文件 ${f.sizeBytes} 字节`);
  out.push(`- 适用边界：${a.heuristicDisclaimer}`);
  return out;
}

function renderFindings(a, full) {
  const list = a.findings || [];
  if (!list.length) return [];
  const lim = full ? list.length : Math.min(list.length, 8);
  const out = ['## 速览', ''];
  for (const it of list.slice(0, lim)) out.push(`- 【${it.topic}】${it.text}`);
  if (lim < list.length) out.push(`- …另有 ${list.length - lim} 条发现未在此列出（detail="full" 可查看完整速览）。`);
  return out;
}

// ------------------------------------------------------------------ key

function renderKey(a, full) {
  const out = ['## 调性', ''];
  const k = a.key;
  if (!k || !k.name) {
    out.push('- 没有可用于调性判定的非鼓音符。');
    return out;
  }
  out.push(`- 整体倾向：**${k.name}**（置信度 ${k.confidence}，拟合得分 ${k.score}，领先次优 ${k.margin}）。`);
  if (k.relativeAmbiguity) out.push('- 关系大小调得分接近：大调/小调调式需结合听感确认。');
  if (Array.isArray(k.candidates) && k.candidates.length) {
    out.push(`- 候选排序：${k.candidates.map((c) => `${c.name} ${c.score}`).join(' · ')}`);
  }
  if (k.declared) {
    const rel = k.declaredRelation || (k.declaredMismatch ? 'mismatch' : 'match');
    if (rel === 'mismatch') {
      out.push(`- 文件声明调号：${k.declared.name} —— 与统计倾向不一致（可能是移调记谱、调号未更新或判定误差，以听感为准）。`);
    } else if (rel === 'relative') {
      out.push(`- 文件声明调号：${k.declared.name} —— 与统计倾向 ${k.name} 是关系大小调，共用同一调号（${keySignatureAccidentals(k.declared.sharpsFlats)}），互不矛盾。MIDI 调号元事件只记录升降号、不区分关系大小调，大小调色彩以音高统计倾向和听感为准。`);
    } else {
      out.push(`- 文件声明调号：${k.declared.name} —— 与统计倾向一致（仅表示互不矛盾，不能证明判定正确）。`);
    }
  } else {
    out.push('- 文件未声明调号（无 key signature 元事件）。');
  }
  const kt = a.keyTimeline;
  if (kt && Array.isArray(kt.modulations) && kt.modulations.length) {
    for (const m of kt.modulations) {
      out.push(`- 可能的转调/离调：第 ${m.bars[0]}–${m.bars[1]} 小节倾向 ${m.name}（窗口均值置信度 ${m.confidence}，连续 ${m.windows} 窗）。`);
    }
    out.push('- 说明：滑窗转调是启发式提示，模进、反复、转位低音都可能造成假阳性，需听感确认。');
  } else if (kt && kt.windows && kt.windows.length) {
    out.push('- 滑窗（4 小节窗、步进 2 小节）未发现持续两窗以上的稳定转调提示。');
  } else if (kt && kt.note) {
    out.push(`- ${kt.note}。`);
  }
  if (full) {
    if (Array.isArray(k.pitchClassHistogram) && k.pitchClassHistogram.length === 12) {
      const h = k.pitchClassHistogram.map((v) => (Number.isInteger(v) ? `${v}` : Number(v).toFixed(2)));
      out.push(`- 音级时值直方图（拍）：${h.map((v, i) => `${pcName(i)} ${v}`).join(' · ')}`);
    }
    if (kt && Array.isArray(kt.windows) && kt.windows.length) {
      out.push('');
      out.push('滑窗明细：');
      out.push(...table(['小节', '局部调性', '置信度'], kt.windows.map((w) => [`${w.bars[0]}–${w.bars[1]}`, w.key || '（无明确意见）', w.confidence != null ? w.confidence : '—'])));
    }
  }
  return out;
}

// ------------------------------------------------------------------ harmony

function renderHarmony(a, full) {
  const out = ['## 和声', ''];
  const h = a.harmony;
  if (!h) {
    out.push('- 无可用和声分析（没有非鼓音符或无法判定调性）。');
    return out;
  }
  const hr = h.harmonicRhythm;
  if (hr) out.push(`- 和声节奏：${hr.label}，平均每小节 ${hr.averageChordChangesPerBar} 个和弦变化。`);
  const b = h.bass;
  if (b) {
    out.push(`- 低音：与和弦根音一致的拍位占 ${pct(b.rootMatchRatio)}，低音为和弦音占 ${pct(b.chordToneRatio)}，低音级进移动 ${pct(b.stepwiseMotionRatio)}${b.walkingBassLikely ? '（具备行进低音特征）' : ''}。`);
  }
  const ar = h.arpeggio;
  if (ar && ar.ratio != null) {
    out.push(`- 分解和弦：在音高组可归入三和弦的 ${ar.beatsWithChordTones} 个拍位中，先后奏出（琶音型）的起音占 ${pct(ar.ratio)}。`);
  }
  const segs = h.segments || [];
  if (segs.length) {
    const lim = full ? segs.length : 40;
    const rows = segs.slice(0, lim).map((s) => {
      const barsTxt = s.startBar === s.endBar ? `第${s.startBar}小节` : `第${s.startBar}–${s.endBar}小节`;
      const bassTxt = s.bassPc != null ? `${pcName(s.bassPc)}${s.bassPc !== s.root ? '（转位）' : ''}` : '—';
      return [barsTxt, s.symbol || s.name || '—', s.roman || '—', bassTxt, s.confidence != null ? s.confidence : '—'];
    });
    out.push(`- 和弦分段（共 ${h.segmentCount ?? segs.length} 段${h.truncatedSegments ? '，引擎列表已截断' : ''}）：`);
    out.push('');
    out.push(...table(['小节', '和弦标记', '级数', '低音', '置信度'], rows));
    if (lim < segs.length) out.push(`- …其余 ${segs.length - lim} 段未列出（detail="full" 查看）。`);
  } else {
    out.push('- 未切分出和弦段。');
  }
  if (h.cadences && h.cadences.length) {
    const lim = full ? h.cadences.length : 8;
    const items = h.cadences.slice(0, lim).map((c) => `${c.label}，第 ${c.bars[0]}→${c.bars[1]} 小节`);
    out.push(`- 终止式线索（${h.cadences.length} 处）：${items.join('；')}${h.cadences.length > lim ? ' …' : ''}。`);
  } else {
    out.push('- 未观察到明确的终止式线索。');
  }
  if (h.secondaryDominants && h.secondaryDominants.length) {
    const lim = full ? 20 : 5;
    const items = h.secondaryDominants.slice(0, lim).map((s) => `第 ${s.bar} 小节 ${s.chord}（${s.label}，随后进行到 ${s.next}）`);
    out.push(`- 副属和弦线索（${h.secondaryDominants.length} 处，均已观察到解决）：${items.join('；')}${h.secondaryDominants.length > lim ? ' …' : ''}。`);
  }
  if (h.borrowedChords && h.borrowedChords.length) {
    const lim = full ? 20 : 5;
    const items = h.borrowedChords.slice(0, lim).map((s) => `第 ${s.bar} 小节 ${s.chord}（${s.label}）`);
    out.push(`- 调式交替/借用和弦线索（${h.borrowedChords.length} 处）：${items.join('；')}${h.borrowedChords.length > lim ? ' …' : ''}。`);
  }
  if (segs.length) {
    out.push('- 标注口径：和弦名为逐拍音组的启发式拟合，模板的判别音（三音/挂留音/七音等）须实际发声；副属仅计入紧接解决到目标和弦的情形，借用仅计入变化音确实发声的情形，未解决的属七变化和弦不贴副属标签。');
  }
  if (h.pedalPoints && h.pedalPoints.length) {
    const lim = full ? 10 : 3;
    for (const p of h.pedalPoints.slice(0, lim)) {
      out.push(`- 持续音线索：第 ${p.bars[0]}–${p.bars[1]} 小节低音 ${p.bass} 持续约 ${p.beats} 拍，上方和弦根音 ${p.chordRoots.join('/')}（${p.label}，置信度 ${p.confidence}）。`);
    }
  }
  if (h.loops && h.loops.length) {
    const lim = full ? 10 : 3;
    for (const lp of h.loops.slice(0, lim)) {
      out.push(`- 重复进行：${lp.pattern}（出现 ${lp.count} 次，起始小节 ${lp.bars.join('、')}）。`);
    }
  }
  return out;
}

// ------------------------------------------------------------------ melody

function renderMelodyPhrases(m, full) {
  const out = [];
  const maxPhrases = full ? 300 : 16;
  const maxNotes = full ? 2000 : 160;
  let shown = 0;
  let cut = false;
  for (const ph of m.phrases) {
    if (ph.index > maxPhrases || shown >= maxNotes) { cut = true; break; }
    out.push(`- **乐句 ${ph.index}**（第 ${ph.bars[0]}–${ph.bars[1]} 小节，${ph.noteCount} 个起音，轮廓 ${ph.contour}，音域 ${ph.low}–${ph.high}）`);
    const tokens = [];
    for (const n of ph.notes) {
      if (shown >= maxNotes) { cut = true; break; }
      let tok = `${n.name}[${n.degree}]@${n.bar}.${n.beat}`;
      if (full) tok += `(${n.durBeats}拍,力度${n.vel})`;
      else if (Math.abs(n.durBeats - 1) > 1e-9) tok += `(${n.durBeats}拍)`;
      tokens.push(tok);
      shown++;
    }
    let line = '';
    for (const tok of tokens) {
      if (line && line.length + tok.length + 1 > 100) { out.push(`  ${line}`); line = ''; }
      line = line ? `${line} ${tok}` : tok;
    }
    if (line) out.push(`  ${line}`);
    if (ph.truncated) out.push(`  …（该乐句只列出前 ${ph.notes.length} 个音）`);
  }
  if (cut) out.push(`- …（为控制篇幅，只列出前 ${shown} 个旋律音；其余未显示）`);
  out.push('- 记法：音名[音级]@小节.拍，括号内为时值（拍，非 1 拍时显示）；音级相对当前调，带 #/b 的是临时变化音。');
  return out;
}

function renderMelody(a, full) {
  const out = ['## 旋律', ''];
  const m = a.melody;
  if (!m) {
    out.push('- 没有可用于旋律分析的非鼓音符。');
    return out;
  }
  if (m.source === 'track') {
    out.push(`- 来源：第 ${m.sourceTrack + 1} 轨「${trackName(a, m.sourceTrack)}」（置信度 ${m.confidence}）。选取规则：单声部起音特征明显、平均音高较高的轨道优先；若听感的主旋律在别处，以听感为准。`);
  } else {
    out.push(`- 来源：未找到明确的单声部旋律轨，按“每个起音时刻的最高音”(skyline) 估计（置信度 ${m.confidence}）。复调密集处可能只抓到最高声部或和弦冠音。`);
  }
  const avg = midiName(Math.max(0, Math.min(127, Math.round(m.avgPitch))));
  out.push(`- 音域 ${m.range.low}–${m.range.high}（${m.range.semitones} 个半音），${m.noteCount} 个起音，${m.phraseCount} 个乐句，平均音高约 ${avg}（MIDI ${m.avgPitch}）。`);
  const is = m.intervalStats;
  out.push(`- 音程：级进(≤全音) ${pct(is.stepwiseRatio)}，同音反复 ${pct(is.repeatedRatio)}，跳进(>全音) ${pct(is.leapRatio)}，最大跳进 ${is.largestLeapSemitones} 个半音，平均有向音程 ${signed(is.meanSemitones)} 个半音。`);
  const dh = Object.entries(m.degreeHistogram || {}).sort((x, y) => y[1] - x[1]);
  if (dh.length) out.push(`- 音级分布（相对 ${a.key && a.key.name ? a.key.name : '当前调'}）：${dh.map(([d, c]) => `${d}级×${c}`).join('、')}。`);
  if (m.motifs && m.motifs.length) {
    const lim = full ? m.motifs.length : 3;
    out.push(`- 重复音型（相邻音程序列，出现 ≥2 次）：`);
    for (const mo of m.motifs.slice(0, lim)) {
      out.push(`  - ${mo.noteCount} 音 [${mo.intervals.map(signed).join(',')}] 出现 ${mo.count} 次（第 ${mo.occurrences.map((o) => o.bar).join('、')} 小节起）`);
    }
  } else {
    out.push('- 未发现重复出现两次以上的音型动机。');
  }
  if (m.phrases && m.phrases.length) {
    out.push('- 乐句与旋律音：');
    out.push(...renderMelodyPhrases(m, full));
  }
  if (m.truncated) out.push('- 注意：旋律起音超过 2000 个，引擎只保留了前 2000 个的明细；统计量基于全部音符。');
  return out;
}

// ------------------------------------------------------------------ rhythm

function renderRhythm(a, full) {
  const out = ['## 律动与织体', ''];
  const r = a.rhythm;
  if (!r) {
    out.push('- 无节奏数据。');
    return out;
  }
  const sy = r.syncopation;
  if (sy) out.push(`- 切分线索：${sy.label}（拍外起音占 ${pct(sy.offbeatRatio)}，其中跨整拍延音的切分占 ${pct(sy.syncopatedRatio)}；可评估起音 ${sy.eligibleNotes} 个）。`);
  if (r.swing && r.swing.samples >= 20) {
    out.push(`- Swing 感：反拍八分位置中位数 ${r.swing.offbeatMedianPosition}（0.5 为平直，≈0.67 为三连音摇摆）→ ${r.swing.label}（样本 ${r.swing.samples}）。`);
  } else if (full) {
    out.push('- Swing 感：反拍八分位置样本不足 20，未评估。');
  }
  if (r.microtiming) {
    out.push(`- 微时序：起音相对网格的平均绝对偏差 ${r.microtiming.meanAbsMs} ms（标准差 ${r.microtiming.stdMs} ms，样本 ${r.microtiming.samples} 个起音）→ ${r.microtiming.label}。`);
  } else if (full) {
    out.push('- 微时序：没有足够的起音样本。');
  }
  if (r.groove) {
    if (r.groove.tripletFeelLikely) {
      out.push(`- 三连音/Swing 律动线索：拍外起音中 ${pct(r.groove.tripletLikeRatio)} 落在 1/3 或 2/3 拍附近（十六分位置占 ${pct(r.groove.sixteenthOffbeatRatio)}）。`);
    } else if (full) {
      out.push(`- 律动细分：拍外起音在 1/3–2/3 拍位置占 ${pct(r.groove.tripletLikeRatio)}，在十六分位置占 ${pct(r.groove.sixteenthOffbeatRatio)}（未达三连音律动阈值）。`);
    }
  }
  const hasPitch = a.file && a.file.nonDrumNotes > 0;
  const nv = r.noteValues;
  if (nv && hasPitch) {
    const parts = Object.entries(nv.buckets || {}).filter(([, c]) => c > 0).map(([k, c]) => `${BUCKET_LABEL[k] || k}×${c}`);
    out.push(`- 音符时值分布（拍）：${parts.join('，') || '—'}；中位时值 ${nv.medianBeats} 拍（非鼓音符 ${nv.count} 个）。`);
  }
  const tx = r.texture;
  if (tx && hasPitch) {
    out.push(`- 织体：${tx.label}。同时起音簇 ${tx.clusterCount} 个（其中 ≥3 个不同音高的簇 ${tx.clusters3Plus} 个）；属于 3 音以上簇的起音占 ${pct(tx.blockChordRatio)}。`);
    const p = tx.polyphony;
    out.push(`- 复调密度：同时发声最多 ${p.max} 个音，有声时段平均 ${p.meanWhileSounding} 个；≥3 音同时发声的时间占 ${pct(p.shareOfTimeWith3PlusNotes)}，单声部时间占 ${pct(p.shareOfTimeMonophonic)}${full ? `；有声覆盖约 ${p.coveredSeconds} 秒` : ''}。`);
  }
  const g = r.register;
  if (g && hasPitch) {
    out.push(`- 音区分布（非鼓音符数）：低音区(<C3) ${g.bass_0_47}，中低(C3–B3) ${g.lowMid_48_59}，中(C4–B4) ${g.mid_60_71}，高(C5–B5) ${g.high_72_83}，极高(≥C6) ${g.top_84plus}。`);
  }
  const d = r.drums;
  if (d && d.present) {
    const bits = [];
    if (d.groupCounts) bits.push(`分类：${Object.entries(d.groupCounts).map(([k, c]) => `${k}×${c}`).join('、')}`);
    if (d.fourOnTheFloorRatio != null) bits.push(`4/4 小节四拍全底鼓占 ${pct(d.fourOnTheFloorRatio)}`);
    if (d.backbeatRatio != null) bits.push(`2、4 拍军鼓反拍占 ${pct(d.backbeatRatio)}`);
    if (d.fillBars && d.fillBars.length) bits.push(`疑似加花小节：${d.fillBars.slice(0, 12).join('、')}`);
    out.push(`- 鼓组（通道 10）：${d.count} 个音符；${bits.join('；')}。`);
    if (full && d.note) out.push(`- 鼓组说明：${d.note}。`);
  } else {
    out.push('- 鼓组：未检测到通道 10 的打击乐音符。');
  }
  if (r.dynamics && r.dynamics.length) {
    for (const t of r.dynamics) {
      let s = `- 力度（第 ${t.track + 1} 轨${t.name ? `「${t.name}」` : ''}）：均值 ${t.velocityMean}，标准差 ${t.velocityStd}，范围 ${t.velocityMin}–${t.velocityMax}（${t.notes} 个音）`;
      if (t.trends && t.trends.length) {
        const tr = t.trends.map((x) => `第 ${x.bars[0]}–${x.bars[1]} 小节疑似${x.type === 'crescendo' ? '渐强' : '渐弱'}（均力变化 ${signed(x.gain)}）`).join('；');
        s += `；${tr}`;
      }
      out.push(`${s}。`);
    }
  }
  return out;
}

// ------------------------------------------------------------------ tracks

function renderTracks(a, full) {
  const out = ['## 轨道一览', ''];
  const rows = [];
  for (const t of a.tracks || []) {
    if (!full && t.notes === 0) continue;
    const prof = [];
    if (t.channels && t.channels.length) prof.push(`通道 ${t.channels.join(',')}`);
    if (t.programs && t.programs.length) prof.push(`音色号 ${t.programs.join(',')}`);
    if (t.pitchBend) prof.push(`弯音 ${t.pitchBend.events} 个事件（${t.pitchBend.min}–${t.pitchBend.max}）`);
    rows.push([
      t.index, t.name || '—', ROLE_LABEL[t.role] || t.role, `${t.nonDrumNotes}/${t.drumNotes}`,
      t.pitchRange ? `${t.pitchRange.low}–${t.pitchRange.high}` : '—',
      t.monophonyShare != null ? pct(t.monophonyShare) : '—',
      t.velocityMean != null ? t.velocityMean : '—',
      prof.join('；'),
    ]);
  }
  if (rows.length) {
    out.push(...table(['轨', '名称', '角色', '音符(非鼓/鼓)', '音域', '单声部起音占比', '平均力度', '通道/音色'], rows));
  } else {
    out.push('- 没有带音符的轨道。');
  }
  const empty = (a.tracks || []).filter((t) => t.notes === 0).length;
  if (!full && empty) out.push(`- 另有 ${empty} 条空轨（无音符）未列出。`);
  out.push('- 角色为启发式归类：旋律=单声部起音特征最明显且平均音高较高的轨；和声/复调=同时起音多；低音=平均音高低于 E3；鼓=通道 10；其余为混合。');
  if (full) {
    for (const t of a.tracks || []) {
      const ps = t.parseStats || {};
      const problems = Object.entries(ps).filter(([k, v]) => k !== 'sawEndOfTrack' && v).map(([k, v]) => `${k}=${v}`);
      if (!ps.sawEndOfTrack || problems.length) {
        out.push(`- 轨 ${t.index} 解析状态：sawEndOfTrack=${ps.sawEndOfTrack}${problems.length ? '，' + problems.join('，') : ''}。`);
      }
    }
  }
  return out;
}

// ------------------------------------------------------------------ form

function renderForm(a, full) {
  const out = ['## 结构（相似性）', ''];
  const fm = a.form;
  if (!fm || !fm.blockCount) {
    out.push(`- ${fm && fm.note ? fm.note : '没有可用于结构分析的非鼓音符'}。`);
    return out;
  }
  out.push(`- 结构序列：**${fm.structure}**（每 ${fm.phraseBars} 小节为一块，共 ${fm.blockCount} 块；${fm.uniqueLabels} 种标签，重复比例 ${pct(fm.repetitionRatio)}）。`);
  out.push(`- 分块：${fm.blocks.map((b) => `${b.label}＝第 ${b.bars[0]}–${b.bars[1]} 小节${b.partial ? '*' : ''}`).join('；')}。`);
  if (full) {
    out.push('');
    out.push(...table(['块', '小节', '标签', '与首个同标签块的相似度'], fm.blocks.map((b) => [
      b.index, `${b.bars[0]}–${b.bars[1]}`, b.label,
      b.similarity != null ? b.similarity : (b.label === '-' ? '空块' : '新标签（基准）'),
    ])));
  }
  out.push(`- 说明：按色度与起音密度比较块间相似度（阈值 ${fm.threshold != null ? fm.threshold : 0.86}）；* 表示末尾不完整块，- 表示空块。这只是重复/相似结构的提示，不代表主歌、副歌等功能名称。`);
  return out;
}

// ------------------------------------------------------------------ data

function renderData(a, full) {
  const out = ['## 数据与可靠性', ''];
  const dg = a.diagnostics;
  if (dg && dg.reliability) {
    out.push(`- 可靠性评估：**${dg.reliability.level}** —— ${dg.reliability.reasons.join('；')}。`);
  }
  const anoms = dg && Array.isArray(dg.anomalies) ? dg.anomalies : [];
  if (anoms.length) {
    const lim = full ? anoms.length : Math.min(anoms.length, 8);
    out.push(`- 数据质量提示（${anoms.length} 条）：`);
    for (const an of anoms.slice(0, lim)) out.push(`  - ${an.text}`);
    if (lim < anoms.length) out.push(`  - …另有 ${anoms.length - lim} 条（detail="full" 查看）。`);
  } else {
    out.push('- 未发现明显的数据质量异常。');
  }
  const pw = a.warnings;
  if (pw && pw.count) {
    const lim = full ? pw.items.length : Math.min(pw.items.length, 5);
    out.push(`- 解析警告（${pw.count} 条${pw.truncated ? '，仅保留前 30 条' : ''}）：`);
    for (const w of pw.items.slice(0, lim)) out.push(`  - ${typeof w === 'string' ? w : (w && w.text) || JSON.stringify(w)}`);
    if (lim < pw.count) out.push(`  - …另有 ${pw.count - lim} 条（detail="full" 查看）。`);
  } else {
    out.push('- 解析警告：无。');
  }
  const tr = dg && dg.truncation;
  if (tr) {
    const hit = Object.entries(tr).filter(([, v]) => v).map(([k]) => k);
    if (hit.length) out.push(`- 输出截断：${hit.join('、')} 超出引擎明细上限（统计量仍基于完整数据计算，完整 JSON 中相应列表也被截断）。`);
  }
  if (dg && dg.excludedFromHarmony) {
    out.push(`- 排除规则：${dg.excludedFromHarmony.reason}（${dg.excludedFromHarmony.drumNotes} 个）。`);
  }
  out.push(`- 引擎：midi-analysis v${a.version}，分析耗时 ${a.analysisMs} ms。`);
  return out;
}

// ------------------------------------------------------------------ main

/**
 * @param {object} a  analyzeMidi() 的返回值
 * @param {object} [options]
 * @param {'summary'|'full'} [options.detail='summary']
 * @param {string[]|string} [options.sections]  只输出这些分节：key, harmony, melody, rhythm, tracks, form, data
 * @param {number} [options.maxChars=0]  0 = 不限制；超出时在行边界截断并附说明
 */
export function renderReport(a, options = {}) {
  if (!a || typeof a !== 'object' || !a.file) throw new TypeError('renderReport: 需要 analyzeMidi() 返回的分析结果对象');
  const full = options.detail === 'full';
  const wanted = pickSections(options.sections);
  const show = (key) => !wanted || wanted.has(key);
  const includeFindings = !wanted || options.includeFindings === true;

  const L = [];
  const push = (...xs) => {
    for (const x of xs) if (Array.isArray(x)) L.push(...x); else L.push(x);
  };

  push(renderHeader(a));
  if (includeFindings) push('', renderFindings(a, full));

  const renderers = { key: renderKey, harmony: renderHarmony, melody: renderMelody, rhythm: renderRhythm, tracks: renderTracks, form: renderForm, data: renderData };
  for (const key of REPORT_SECTIONS) {
    if (!show(key)) continue;
    push('', renderers[key](a, full));
  }

  // Markdown tables need a blank line between the table and following prose/list lines.
  const spaced = [];
  for (const ln of L) {
    const prev = spaced[spaced.length - 1];
    if (prev !== undefined && prev.startsWith('|') && !ln.startsWith('|') && ln !== '') spaced.push('');
    spaced.push(ln);
  }
  let text = spaced.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();
  const maxChars = Number(options.maxChars) || 0;
  if (maxChars > 0 && text.length > maxChars) {
    const total = text.length;
    const cut = Math.max(0, maxChars - 120);
    let head = text.slice(0, cut);
    const nl = head.lastIndexOf('\n');
    if (nl > cut * 0.5) head = head.slice(0, nl);
    text = `${head}\n\n…（报告过长，已截断：原文 ${total} 字符，上限 ${maxChars}。可改用 detail="summary"，或用 sections 只取需要的分节。）`;
  }
  return text;
}

export default renderReport;
