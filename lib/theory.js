/** Music-theory primitives: names, scales, key profiles, chords, roman numerals. */

export const PC_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
export const PC_NAMES_FLAT = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
export const MAJOR_SCALE = [0, 2, 4, 5, 7, 9, 11];
export const MINOR_SCALE = [0, 2, 3, 5, 7, 8, 10]; // natural minor

export const mod12 = (x) => ((x % 12) + 12) % 12;
export const pcName = (pc) => PC_NAMES[mod12(pc)];
export const midiName = (m) => `${PC_NAMES[mod12(m)]}${Math.floor(m / 12) - 1}`;

/** Krumhansl-Kessler key profiles (tonic = index 0). */
export const KK_MAJOR = [6.35, 2.23, 3.48, 2.23, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
export const KK_MINOR = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

export const clamp = (x, lo = 0, hi = 1) => (x < lo ? lo : x > hi ? hi : x);
export const round3 = (x) => Math.round(x * 1000) / 1000;
export const round4 = (x) => Math.round(x * 10000) / 10000;

export function mean(arr) {
  if (!arr.length) return 0;
  let s = 0;
  for (const x of arr) s += x;
  return s / arr.length;
}

export function std(arr) {
  if (arr.length < 2) return 0;
  const m = mean(arr);
  let s = 0;
  for (const x of arr) s += (x - m) * (x - m);
  return Math.sqrt(s / (arr.length - 1));
}

export function median(arr) {
  if (!arr.length) return 0;
  const a = [...arr].sort((x, y) => x - y);
  const mid = a.length >> 1;
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}

export function percentile(arr, p) {
  if (!arr.length) return 0;
  const a = [...arr].sort((x, y) => x - y);
  const idx = clamp((a.length - 1) * p, 0, a.length - 1);
  const lo = Math.floor(idx), hi = Math.ceil(idx);
  if (lo === hi) return a[lo];
  return a[lo] + (a[hi] - a[lo]) * (idx - lo);
}

/** Pearson correlation between two equal-length numeric arrays. */
export function pearson(a, b) {
  const n = a.length;
  let ma = 0, mb = 0;
  for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
  ma /= n; mb /= n;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i] - ma, y = b[i] - mb;
    num += x * y; da += x * x; db += y * y;
  }
  const den = Math.sqrt(da * db);
  if (den < 1e-12) return 0;
  return num / den;
}

export function modeScale(mode) {
  return mode === 'minor' ? MINOR_SCALE : MAJOR_SCALE;
}

export function pcSetTemplate(root, template) {
  return template.pcs.map((i) => mod12(root + i));
}

/** Chord templates: intervals from root, display suffix, quality class. */
export const CHORD_TEMPLATES = [
  { id: 'maj', pcs: [0, 4, 7], suffix: '', kind: 'major' },
  { id: 'min', pcs: [0, 3, 7], suffix: 'm', kind: 'minor' },
  { id: 'dim', pcs: [0, 3, 6], suffix: 'dim', kind: 'dim' },
  { id: 'aug', pcs: [0, 4, 8], suffix: 'aug', kind: 'aug' },
  { id: 'sus2', pcs: [0, 2, 7], suffix: 'sus2', kind: 'sus' },
  { id: 'sus4', pcs: [0, 5, 7], suffix: 'sus4', kind: 'sus' },
  { id: '5', pcs: [0, 7], suffix: '5', kind: 'power' },
  { id: 'dom7', pcs: [0, 4, 7, 10], suffix: '7', kind: 'major' },
  { id: 'maj7', pcs: [0, 4, 7, 11], suffix: 'maj7', kind: 'major' },
  { id: 'min7', pcs: [0, 3, 7, 10], suffix: 'm7', kind: 'minor' },
  { id: 'm7b5', pcs: [0, 3, 6, 10], suffix: 'm7b5', kind: 'dim' },
  { id: 'dim7', pcs: [0, 3, 6, 9], suffix: 'dim7', kind: 'dim' },
  { id: 'mMaj7', pcs: [0, 3, 7, 11], suffix: 'mMaj7', kind: 'minor' },
  { id: 'aug7', pcs: [0, 4, 8, 10], suffix: 'aug7', kind: 'aug' },
  { id: '7sus4', pcs: [0, 5, 7, 10], suffix: '7sus4', kind: 'sus' },
];
export const CHORD_TEMPLATE_BY_ID = Object.fromEntries(CHORD_TEMPLATES.map((t) => [t.id, t]));

/**
 * Chord-defining intervals ("guide tones") that must actually carry weight for a
 * template to be claimed: the third (or suspended tone) and, for seventh chords,
 * the seventh. Fifths may be omitted in ordinary voicings, so they are not listed
 * here except where they define the quality (dim/aug/5). A sonority without a
 * third is an ambiguous power chord, not a definite maj7 / mMaj7 / dom7.
 */
export const CHORD_ESSENTIALS = {
  maj: [0, 4], min: [0, 3], dim: [0, 3, 6], aug: [0, 4, 8],
  sus2: [0, 2, 7], sus4: [0, 5, 7], '5': [0, 7],
  dom7: [0, 4, 10], maj7: [0, 4, 11], min7: [0, 3, 10],
  m7b5: [0, 3, 6, 10], dim7: [0, 3, 9], mMaj7: [0, 3, 11],
  aug7: [0, 4, 8, 10], '7sus4': [0, 5, 10],
};

export function chordSymbol(root, template) {
  return `${pcName(root)}${template.suffix}`;
}

/** Is this chord (root + template pitch classes) fully diatonic to tonic/mode? Natural minor plus the harmonic-minor raised 7th count as diatonic. */
export function isDiatonicChord(root, template, tonic, mode) {
  const scale = new Set(modeScale(mode).map((i) => mod12(tonic + i)));
  if (mode === 'minor') scale.add(mod12(tonic + 11)); // leading tone: harmonic-minor V and vii° are native, not "borrowed"
  if (!scale.has(mod12(root))) return false;
  return template.pcs.every((i) => scale.has(mod12(root + i)));
}

/** Diatonic root set for tonic/mode. */
export function diatonicRoots(tonic, mode) {
  return new Set(modeScale(mode).map((i) => mod12(tonic + i)));
}

/**
 * Roman numeral for a chord relative to key.
 * @param {number} root pitch class 0..11
 * @param {object} template CHORD_TEMPLATES entry
 * @param {{tonic:number, mode:'major'|'minor'}} key
 */
export function romanNumeral(root, template, key) {
  const scale = modeScale(key.mode);
  const rel = mod12(root - key.tonic);
  const romanUpper = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII'];
  // find the highest scale degree ≤ rel (rel = 0 always hits degree 0)
  let deg = 0;
  for (let i = 0; i < scale.length; i++) if (scale[i] <= rel) deg = i;
  let accidental = '';
  const diff = rel - scale[deg];
  // Chromatic tones: prefer flat-of-the-next-degree where that is idiomatic (bII bIII bVI bVII in major; bII in minor),
  // and sharp-of-the-lower-degree otherwise (#IV in major; #III #IV #VI #VII in minor).
  const flatPreferred = key.mode === 'major' ? [1, 3, 8, 10].includes(rel) : rel === 1;
  if (diff === 1) {
    if (flatPreferred && deg + 1 < scale.length) { deg += 1; accidental = 'b'; }
    else accidental = '#';
  } else if (diff === 2) {
    if (deg + 1 < scale.length) { deg += 1; accidental = 'b'; }
    else accidental = '##';
  }
  const num = romanUpper[deg] || '?';
  let caseNum = num;
  let suffix = '';
  switch (template.id) {
    case 'maj': case 'aug': case 'sus2': case 'sus4': case '5': case 'dom7': case 'maj7': case 'aug7': case '7sus4':
      caseNum = num; break;
    case 'min': case 'dim': case 'min7': case 'm7b5': case 'dim7': case 'mMaj7':
      caseNum = num.toLowerCase(); break;
    default: break;
  }
  switch (template.id) {
    case 'maj': suffix = ''; break;
    case 'min': suffix = ''; break;
    case 'dim': suffix = '°'; break;
    case 'aug': suffix = '+'; break;
    case 'sus2': suffix = 'sus2'; break;
    case 'sus4': suffix = 'sus4'; break;
    case '5': suffix = '(no3)'; break;
    case 'dom7': suffix = '7'; break;
    case 'maj7': suffix = 'maj7'; break;
    case 'min7': suffix = '7'; break;
    case 'm7b5': suffix = 'ø7'; break;
    case 'dim7': suffix = '°7'; break;
    case 'mMaj7': suffix = 'maj7'; break;
    case 'aug7': suffix = '+7'; break;
    case '7sus4': suffix = '7sus4'; break;
    default: suffix = ''; break;
  }
  return `${accidental}${caseNum}${suffix}`;
}

/** Key signature (sf, minor) → readable key name. */
export function keySignatureName(sf, minor) {
  // sf: number of sharps (positive) or flats (negative), -7..7
  const majorTonics = { '-7': 'Cb', '-6': 'Gb', '-5': 'Db', '-4': 'Ab', '-3': 'Eb', '-2': 'Bb', '-1': 'F', 0: 'C', 1: 'G', 2: 'D', 3: 'A', 4: 'E', 5: 'B', 6: 'F#', 7: 'C#' };
  const minorTonics = { '-7': 'Ab', '-6': 'Eb', '-5': 'Bb', '-4': 'F', '-3': 'C', '-2': 'G', '-1': 'D', 0: 'A', 1: 'E', 2: 'B', 3: 'F#', 4: 'C#', 5: 'G#', 6: 'D#', 7: 'A#' };
  const table = minor ? minorTonics : majorTonics;
  const name = table[sf];
  return name ? `${name} ${minor ? 'minor' : 'major'}` : null;
}

/** Convert key-signature name back to {tonic, mode} (for comparing with declared key). */
export function keySignatureToKey(sf, minor) {
  if (!Number.isFinite(sf) || sf < -7 || sf > 7) return null;
  // Each sharp adds a fifth: major tonic pc = sf * 7 mod 12 (e.g. 1 → G=7, -1 → F=5).
  const majorTonic = mod12(sf * 7);
  // The relative minor sits a minor sixth above (or a minor third below) its relative major.
  const tonic = minor ? mod12(majorTonic - 3) : majorTonic;
  return { tonic, mode: minor ? 'minor' : 'major' };
}

/** Human-readable count of sharps/flats for a MIDI key signature (sf, -7..7). */
export function keySignatureAccidentals(sf) {
  if (!Number.isFinite(sf) || sf === 0) return '无升降号';
  return sf > 0 ? `${sf} 个升号` : `${-sf} 个降号`;
}

/**
 * Compare a declared MIDI key signature with the statistically detected key.
 * MIDI key-signature events only encode the set of sharps/flats (sf), so a
 * declaration of the relative major/minor is the same key signature and must
 * not be reported as a disagreement.
 * @returns {'match'|'relative'|'mismatch'|null}
 */
export function keySignatureRelation(declared, detected) {
  if (!declared || !detected) return null;
  if (detected.tonic === declared.tonic && detected.mode === declared.mode) return 'match';
  if (detected.mode !== declared.mode) {
    // Relative minor = relative major − 3 semitones; relative major = relative minor + 3.
    const relativeTonic = mod12(declared.tonic + (declared.mode === 'major' ? -3 : 3));
    if (detected.tonic === relativeTonic) return 'relative';
  }
  return 'mismatch';
}

/**
 * Krumhansl-Schmuckler style key finding from a 12-bin pitch-class histogram.
 * @param {number[]} hist duration-weighted pc weights
 * @param {{bassHist?:number[]}} [opts] optional bass-note histogram (boosts accuracy)
 */
export function detectKeyFromHistogram(hist, opts = {}) {
  const total = hist.reduce((a, b) => a + b, 0);
  if (total <= 0) return null;
  const vec = hist.map((v) => v / total);
  let bassVec = null;
  if (opts.bassHist) {
    const bt = opts.bassHist.reduce((a, b) => a + b, 0);
    if (bt > 0) bassVec = opts.bassHist.map((v) => v / bt);
  }
  const candidates = [];
  for (let tonic = 0; tonic < 12; tonic++) {
    for (const mode of ['major', 'minor']) {
      const profile = mode === 'major' ? KK_MAJOR : KK_MINOR;
      const rotated = new Array(12);
      for (let i = 0; i < 12; i++) rotated[mod12(tonic + i)] = profile[i];
      let score = pearson(vec, rotated);
      if (bassVec) {
        // Bass notes are strong tonic/dominant indicators; use as a mild tie-breaker.
        const bassScore = pearson(bassVec, rotated);
        score = 0.75 * score + 0.25 * bassScore;
      }
      candidates.push({ tonic, mode, score });
    }
  }
  candidates.sort((a, b) => b.score - a.score || a.tonic - b.tonic || (a.mode === 'major' ? -1 : 1));
  const best = candidates[0];
  const second = candidates[1];
  const margin = best.score - second.score;
  const fitScore = clamp((best.score - 0.35) / 0.55);
  const marginScore = clamp(margin / 0.12);
  const confidence = round3(clamp(fitScore * (0.35 + 0.65 * marginScore)));
  const relative = candidates.find((c) => c.mode !== best.mode && mod12(c.tonic - best.tonic) === (best.mode === 'major' ? 9 : 3));
  const relativeAmbiguity = !!relative && relative.score >= best.score - 0.08;
  const top = candidates.slice(0, 6).map((c) => ({
    name: `${pcName(c.tonic)} ${c.mode}`,
    score: round4(c.score),
  }));
  return {
    tonic: best.tonic,
    mode: best.mode,
    name: `${pcName(best.tonic)} ${best.mode}`,
    score: round4(best.score),
    margin: round4(margin),
    confidence,
    relativeAmbiguity,
    candidates: top,
  };
}

/** Pitch class histogram from notes (duration-weighted in beats by default). */
export function pitchClassHistogram(notes, weightFn) {
  const hist = new Array(12).fill(0);
  for (const n of notes) {
    const w = weightFn ? weightFn(n) : Math.max(0.01, n.durBeats ?? 0.01);
    hist[mod12(n.pitch)] += w;
  }
  return hist;
}
