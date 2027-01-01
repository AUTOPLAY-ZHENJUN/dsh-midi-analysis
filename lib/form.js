/**
 * Form / structure hints: fixed-size phrase blocks compared by chroma + onset-density
 * similarity, labelled A/B/C by first appearance, then merged into sections.
 * This is a self-similarity heuristic — it proposes a structure to verify by ear,
 * it does not know what "verse" or "chorus" means.
 */
import { mod12, round3 } from './theory.js';

const SIM_THRESHOLD = 0.86;

function barFeatures(ctx) {
  const { timing, nonDrums } = ctx;
  const ppq = timing.ppq;
  const feats = [];
  const sorted = nonDrums;
  let ptr = 0;
  const active = [];
  // onset counts per bar in one pass (notes already carry their bar)
  const perBarOnsets = new Map();
  for (const n of nonDrums) {
    const c = perBarOnsets.get(n.bar) || { onsets: 0, velSum: 0 };
    c.onsets++; c.velSum += n.velocity;
    perBarOnsets.set(n.bar, c);
  }
  for (let bi = 0; bi < timing.bars.length; bi++) {
    const bar = timing.bars[bi];
    while (ptr < sorted.length && sorted[ptr].startTick < bar.endTick) {
      if (sorted[ptr].endTick > bar.startTick) active.push(sorted[ptr]);
      ptr++;
    }
    for (let i = active.length - 1; i >= 0; i--) if (active[i].endTick <= bar.startTick + 1e-9) active.splice(i, 1);
    const chroma = new Float64Array(12);
    let sounding = 0;
    for (const n of active) {
      const overlap = Math.min(n.endTick, bar.endTick) - Math.max(n.startTick, bar.startTick);
      if (overlap <= 1e-9) continue;
      chroma[mod12(n.pitch)] += overlap / ppq;
      sounding += overlap / (bar.endTick - bar.startTick);
    }
    const oc = perBarOnsets.get(bar.i) || { onsets: 0, velSum: 0 };
    const onsets = oc.onsets, velSum = oc.velSum;
    let norm = 0;
    for (let i = 0; i < 12; i++) norm += chroma[i] * chroma[i];
    feats.push({ bar: bar.i, chroma, norm: Math.sqrt(norm), onsets, velMean: onsets ? velSum / onsets : 0, sounding });
  }
  return feats;
}

function blockSimilarity(blockA, blockB, feats) {
  const n = Math.min(blockA.bars.length, blockB.bars.length);
  if (n === 0) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const a = feats[blockA.bars[i].bar - 1];
    const b = feats[blockB.bars[i].bar - 1];
    let cos = 0;
    if (a.norm > 0 && b.norm > 0) {
      for (let k = 0; k < 12; k++) cos += a.chroma[k] * b.chroma[k];
      cos /= a.norm * b.norm;
    }
    const maxOn = Math.max(a.onsets, b.onsets);
    const onsetSim = maxOn > 0 ? 1 - Math.abs(a.onsets - b.onsets) / maxOn : 1;
    sum += 0.8 * cos + 0.2 * onsetSim;
  }
  return sum / n;
}

function labelName(i) {
  return i < 26 ? String.fromCharCode(65 + i) : `X${i + 1}`;
}

export function analyzeForm(ctx) {
  const { timing, nonDrums } = ctx;
  const nBars = timing.bars.length;
  if (!nonDrums.length || nBars === 0) {
    return { phraseBars: 0, blockCount: 0, blocks: [], sections: [], structure: '', uniqueLabels: 0, labelOrder: [], note: '没有非鼓音符，无法做段落相似度分析' };
  }
  const feats = barFeatures(ctx);
  const phraseLen = nBars >= 8 ? 4 : nBars >= 4 ? 2 : nBars;
  const blocks = [];
  for (let s = 0; s < nBars; s += phraseLen) {
    const e = Math.min(nBars - 1, s + phraseLen - 1);
    blocks.push({ bars: feats.slice(s, e + 1), startBar: s + 1, endBar: e + 1, partial: e - s + 1 < phraseLen });
  }
  const labels = []; // {label, firstBlock}
  const outBlocks = [];
  for (let bi = 0; bi < blocks.length; bi++) {
    const block = blocks[bi];
    const totalOnsets = block.bars.reduce((a, b) => a + b.onsets, 0);
    if (totalOnsets === 0) {
      outBlocks.push({ index: bi + 1, bars: [block.startBar, block.endBar], label: '-', similarity: null, partial: block.partial });
      continue;
    }
    let best = null, bestSim = -1;
    for (const l of labels) {
      const sim = blockSimilarity(block, l.firstBlock, feats);
      if (sim > bestSim) { bestSim = sim; best = l; }
    }
    if (best && bestSim >= SIM_THRESHOLD) {
      outBlocks.push({ index: bi + 1, bars: [block.startBar, block.endBar], label: best.label, similarity: round3(bestSim), partial: block.partial });
    } else {
      const label = labelName(labels.length);
      labels.push({ label, firstBlock: block });
      outBlocks.push({ index: bi + 1, bars: [block.startBar, block.endBar], label, similarity: null, partial: block.partial });
    }
  }
  // sections: merge consecutive blocks sharing a label (except empty '-')
  const sections = [];
  for (const b of outBlocks) {
    const last = sections[sections.length - 1];
    if (last && last.label === b.label && b.label !== '-') {
      last.bars[1] = b.bars[1];
      last.blocks++;
    } else {
      sections.push({ label: b.label, bars: [b.bars[0], b.bars[1]], blocks: 1 });
    }
  }
  const emitted = outBlocks.filter((b) => b.label !== '-');
  const order = [];
  for (const b of emitted) if (!order.includes(b.label)) order.push(b.label);
  const counts = {};
  for (const b of emitted) counts[b.label] = (counts[b.label] || 0) + 1;
  const labelOrder = order.map((l) => ({ label: l, blocks: counts[l], firstBar: outBlocks.find((b) => b.label === l).bars[0] }));
  return {
    phraseBars: phraseLen,
    blockCount: outBlocks.length,
    blocks: outBlocks,
    sections,
    structure: outBlocks.map((b) => (b.partial ? `${b.label}*` : b.label)).join(' '),
    uniqueLabels: order.length,
    repetitionRatio: emitted.length ? round3(1 - order.length / emitted.length) : 0,
    labelOrder,
    threshold: SIM_THRESHOLD,
    note: `按每 ${phraseLen} 小节一块、块间相似度(色度 0.8 + 起音密度 0.2)≥${SIM_THRESHOLD} 判为同标签；* 表示末尾不完整块，- 表示空块。只是结构相似性提示，不代表主歌/副歌等功能名称`,
  };
}
