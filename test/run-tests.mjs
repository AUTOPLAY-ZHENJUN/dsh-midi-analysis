/**
 * Engine test-suite. Runs on plain Node (>=20) or Electron with ELECTRON_RUN_AS_NODE=1:
 *   node test/run-tests.mjs        (or)   $env:ELECTRON_RUN_AS_NODE='1'; & $env:DSH_NODE_EXECUTABLE test/run-tests.mjs
 */
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeMidi } from '../lib/analyze.js';
import { renderReport, REPORT_SECTIONS } from '../lib/report.js';
import { parseSmf, buildTiming } from '../lib/smf.js';
import { MidiError } from '../lib/errors.js';
import {
  makeCMajor, makeAMinor, makeMeterChange, makeTempoChange, makeSustain, makeRunningStatus,
  makeDrumOnly, makePianoPoly, makeTruncated,
} from './fixtures.mjs';

let passed = 0, failed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok   ${name}`);
  } catch (err) {
    failed++;
    failures.push({ name, err });
    console.log(`  FAIL ${name}\n       ${String(err && err.message ? err.message : err).split('\n')[0]}`);
  }
}

async function testAsync(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok   ${name}`);
  } catch (err) {
    failed++;
    failures.push({ name, err });
    console.log(`  FAIL ${name}\n       ${String(err && err.message ? err.message : err).split('\n')[0]}`);
  }
}

function noBadNumbers(obj) {
  const s = JSON.stringify(obj);
  assert.ok(!/NaN|Infinity|\bundefined\b/.test(s), 'report JSON contains NaN/Infinity/undefined');
}

console.log('\n[1] Parser robustness');
test('empty input → E_EMPTY', () => {
  assert.throws(() => analyzeMidi(Buffer.alloc(0)), (e) => e instanceof MidiError && e.code === 'E_EMPTY');
});
test('non-MIDI text → E_HEADER', () => {
  assert.throws(() => analyzeMidi(Buffer.from('this is definitely not a midi file at all')), (e) => e.code === 'E_HEADER');
});
test('short garbage → E_TRUNCATED', () => {
  assert.throws(() => analyzeMidi(Buffer.from('MThd\x00\x00')), (e) => e.code === 'E_TRUNCATED');
});
test('null input → E_EMPTY', () => {
  assert.throws(() => analyzeMidi(null), (e) => e.code === 'E_EMPTY');
});
test('running status + note-on vel 0 as note-off', () => {
  const p = parseSmf(makeRunningStatus());
  assert.equal(p.tracks.length, 1);
  const notes = p.tracks[0].notes;
  assert.equal(notes.length, 2);
  byStart(notes);
  assert.equal(notes[0].pitch, 60); assert.equal(notes[0].startTick, 0); assert.equal(notes[0].endTick, 480);
  assert.equal(notes[1].pitch, 64); assert.equal(notes[1].startTick, 480); assert.equal(notes[1].endTick, 960);
});
test('sustain pedal holds notes until CC64 release', () => {
  const p = parseSmf(makeSustain());
  const notes = p.tracks[0].notes;
  const n60 = notes.find((n) => n.pitch === 60), n64 = notes.find((n) => n.pitch === 64), n67 = notes.find((n) => n.pitch === 67);
  assert.ok(n60 && n64 && n67);
  assert.equal(n60.endTick, 1440, 'C4 released by pedal-off at 1440');
  assert.equal(n64.endTick, 1440, 'E4 released by pedal-off at 1440');
  assert.equal(n67.startTick, 1440); assert.equal(n67.endTick, 1920);
});
test('truncated file parses with warnings instead of throwing', () => {
  const a = analyzeMidi(makeTruncated());
  assert.ok(a.warnings.count > 0, 'expected at least one warning');
  assert.ok(a.file.totalNotes > 0);
});

console.log('\n[2] Timing / meter');
test('meter change 3/4 → 2/4: four bars with lengths 1440,1440,960,960 ticks', () => {
  const p = parseSmf(makeMeterChange());
  const t = buildTiming(p);
  assert.equal(t.bars.length, 4);
  assert.deepEqual(t.bars.map((b) => b.endTick - b.startTick), [1440, 1440, 960, 960]);
  assert.equal(t.bars[0].numerator, 3); assert.equal(t.bars[2].numerator, 2);
  assert.equal(t.totalTicks, 4800);
  assert.ok(Math.abs(t.totalBeats - 10) < 1e-9);
});
test('tempo change 120→60 bpm at bar 3: total duration 12 s', () => {
  const a = analyzeMidi(makeTempoChange());
  assert.ok(Math.abs(a.file.durationSeconds - 12) < 1e-3, `got ${a.file.durationSeconds}`);
  assert.equal(a.file.tempo.tempoEventCount, 2);
  assert.equal(a.file.tempo.bpmMin, 60); assert.equal(a.file.tempo.bpmMax, 120);
  assert.equal(a.file.tempo.constant, false);
});

console.log('\n[3] Musical analysis');
const c = analyzeMidi(makeCMajor(), { fileName: 'c-major.mid' });
test('C major: key, declared signature, harmony I–IV–V–I, authentic cadence', () => {
  assert.equal(c.key.name, 'C major', `got ${c.key.name} conf=${c.key.confidence}`);
  assert.equal(c.key.declared.name, 'C major');
  assert.equal(c.key.declaredMismatch, false);
  assert.ok(c.harmony, 'harmony missing');
  const names = [...new Set(c.harmony.segments.map((s) => s.name))];
  assert.deepEqual(names, ['C', 'F', 'G'], `got ${names}`);
  assert.deepEqual(c.harmony.segments.map((s) => s.name), ['C', 'F', 'G', 'C']);
  assert.ok(c.harmony.cadences.some((x) => x.type === 'authentic'), 'expected an authentic cadence');
  assert.equal(c.melody.source, 'track');
  assert.equal(c.melody.sourceTrack, 1);
  assert.equal(c.form.blockCount, 2);
  assert.equal(c.rhythm.drums.present, false);
  assert.equal(c.file.name, 'c-major.mid');
  assert.ok(c.findings.length >= 8, `findings=${c.findings.length}`);
  noBadNumbers(c);
});
test('C major: track roles (conductor empty, melody, harmony)', () => {
  assert.deepEqual(c.tracks.map((t) => t.role), ['empty', 'melody', 'harmony']);
  assert.equal(c.file.tracksWithNotes, 2);
});
test('C major: melody degree histogram covers every melody note exactly once', () => {
  const sum = Object.values(c.melody.degreeHistogram).reduce((a, b) => a + b, 0);
  assert.equal(sum, c.melody.noteCount);
  // melody spells out C-chord, F-chord, G-chord tones → relative to C major: 1/3/5, 4/6/1, 5/7/2
  for (const d of ['1', '2', '3', '4', '5', '6', '7']) assert.ok(c.melody.degreeHistogram[d] > 0, `degree ${d} missing`);
  assert.ok(!Object.keys(c.melody.degreeHistogram).some((d) => d.startsWith('#') || d.startsWith('b')), 'no chromatic degrees expected');
});

const am = analyzeMidi(makeAMinor(), { fileName: 'a-minor.mid' });
test('A minor with harmonic-minor V: key + declared + authentic cadence + diatonic V', () => {
  assert.equal(am.key.name, 'A minor', `got ${am.key.name} score=${am.key.score} conf=${am.key.confidence}`);
  assert.equal(am.key.declared.name, 'A minor');
  assert.equal(am.key.declaredMismatch, false);
  const names = am.harmony.segments.map((s) => s.name);
  assert.deepEqual([...new Set(names)], ['Am', 'Dm', 'E']);
  assert.ok(am.harmony.cadences.some((x) => x.type === 'authentic'), 'V→i should be an authentic cadence');
  // E major in A minor is the harmonic-minor dominant → not "borrowed", not flagged as chromatic
  assert.equal(am.harmony.borrowedChords.length, 0, 'E major should not be labelled borrowed');
  assert.ok(!am.harmony.secondaryDominants.some((s) => s.chord === 'E'), 'E should not be a secondary dominant');
  assert.ok(am.harmony.bass.rootMatchRatio >= 0.99, `bass rootMatch=${am.harmony.bass.rootMatchRatio}`);
  assert.equal(am.melody.source, 'track');
  assert.equal(am.melody.sourceTrack, 3);
  assert.ok(am.rhythm.dynamics.some((d) => d.track === 3 && d.notes === 32));
  noBadNumbers(am);
});

const dr = analyzeMidi(makeDrumOnly());
test('drum-only file: no key/harmony/melody, groove stats present, low reliability', () => {
  assert.equal(dr.key.name, null);
  assert.equal(dr.harmony, null);
  assert.equal(dr.melody, null);
  assert.equal(dr.rhythm.drums.present, true);
  assert.equal(dr.rhythm.drums.fourOnTheFloorRatio, 1);
  assert.equal(dr.rhythm.drums.backbeatRatio, 1);
  assert.equal(dr.diagnostics.reliability.level, 'low');
  assert.ok(dr.findings.some((f) => f.text.includes('没有可用于调性分析')));
  noBadNumbers(dr);
});

const poly = analyzeMidi(makePianoPoly());
test('single polyphonic piano track: melody falls back to skyline and picks the top sounding pitch at each onset', () => {
  assert.equal(poly.melody.source, 'skyline');
  assert.ok(poly.melody.confidence < 0.5);
  // Fixture: left hand holds 3-note chords for the whole bar, right hand plays a quarter-note arpeggio.
  // At tick 0 the only right-hand note is C4 (60), which is higher than the left hand's top (G3=55).
  assert.equal(poly.melody.line[0].pitch, 60);
  // Bar 4: right hand starts on B3 (59) re-struck at beat 2 while the left hand holds D4 (62) across the bar →
  // the sustained D4 wins the skyline at beat 1 and the re-struck D4 at beat 2 merges into it, so 32−2 = 30 notes.
  const bar4 = poly.melody.line.filter((n) => n.bar === 4);
  assert.deepEqual(bar4.map((n) => n.pitch), [62, 67, 71]);
  assert.equal(poly.melody.noteCount, 30, `got ${poly.melody.noteCount}`);
  assert.ok(poly.diagnostics.reliability.reasons.some((r) => r.includes('skyline')));
  noBadNumbers(poly);
});

console.log('\n[4] Contract / limits / determinism');
test('maxNotes limit is enforced with E_TOO_LARGE', () => {
  assert.throws(() => analyzeMidi(makeCMajor(), { limits: { maxNotes: 10 } }), (e) => e.code === 'E_TOO_LARGE');
});
test('analysis is deterministic (ignoring analysisMs)', () => {
  const a = analyzeMidi(makeCMajor()); const b = analyzeMidi(makeCMajor());
  delete a.analysisMs; delete b.analysisMs;
  assert.equal(JSON.stringify(a), JSON.stringify(b));
});
test('large output stays JSON-safe without NaN/Infinity', () => {
  for (const a of [c, am, dr, poly]) noBadNumbers(a);
});
test('report stays under a sane serialized size for the fixtures', () => {
  const size = JSON.stringify(c).length;
  assert.ok(size < 400000, `serialized analysis too large: ${size}`);
  console.log(`       (c-major.mid analysis JSON ≈ ${(size / 1024).toFixed(1)} KB)`);
});

console.log('\n[5] Report renderer');
test('summary report for C major includes key, cadence, melody and form', () => {
  const s = renderReport(c);
  assert.equal(typeof s, 'string');
  assert.ok(s.includes('C major'), 'key name missing');
  assert.ok(s.includes('## 调性') && s.includes('## 和声') && s.includes('## 旋律') && s.includes('## 结构（相似性）'));
  assert.ok(s.includes('正格终止'), 'cadence missing');
  assert.ok(s.includes('音域 E4–E5'), 'melody range missing');
  assert.ok(s.length < 9000, `summary too long: ${s.length}`);
  assert.ok(!/NaN|Infinity/.test(s), 'report contains NaN/Infinity');
});
test('full report lists more detail than summary', () => {
  const s1 = renderReport(c, { detail: 'summary' });
  const s2 = renderReport(c, { detail: 'full' });
  assert.ok(s2.length > s1.length, `full=${s2.length} summary=${s1.length}`);
  // full mode adds per-note durations and velocities, summary mode does not
  assert.ok(s2.includes('力度88'), 'full report should annotate note velocities');
  assert.ok(!s1.includes('力度88'), 'summary report should stay compact');
});
test('sections filter keeps only the requested sections', () => {
  const s = renderReport(c, { sections: 'melody,form' });
  assert.ok(s.includes('## 旋律') && s.includes('## 结构（相似性）'));
  assert.ok(!s.includes('## 和声') && !s.includes('## 调性') && !s.includes('## 速览'));
  // unknown keys alone fall back to "all sections" rather than an empty shell
  const all = renderReport(c, { sections: 'no-such-section' });
  assert.ok(all.includes('## 调性') && all.includes('## 和声'));
  // every advertised key is accepted
  assert.equal(renderReport(c, { sections: REPORT_SECTIONS.join(',') }).length > 0, true);
});
test('maxChars truncates at a line boundary with a notice', () => {
  const s = renderReport(c, { maxChars: 800 });
  assert.ok(s.includes('已截断'), 'truncation notice missing');
  assert.ok(s.length <= 800 + 160, `truncated report length ${s.length}`);
  // the retained head is a prefix of the full report and the cut lands on a line boundary
  const [head, notice] = s.split('\n\n…（报告过长');
  assert.ok(head && notice, 'notice should follow a blank line');
  const original = renderReport(c);
  assert.ok(original.startsWith(head), 'truncated head should be a prefix of the full report');
  assert.ok(original.slice(head.length).startsWith('\n'), 'cut must land at a line boundary');
});
test('drum-only report stays meaningful (no pitch-dependent lines)', () => {
  const s = renderReport(dr);
  assert.ok(s.includes('鼓'), 'drum info missing');
  assert.ok(!s.includes('混合织体') && !s.includes('柱式和弦'), 'pitch texture lines should be omitted for drum-only files');
  assert.ok(!s.includes('## 和弦'), 'no chord section expected');
});
test('heuristic confidences are clamped to [0, 1]', () => {
  for (const a of [c, am, poly]) {
    if (a.harmony) {
      for (const seg of a.harmony.segments) {
        assert.ok(seg.confidence >= 0 && seg.confidence <= 1, `chord confidence ${seg.confidence}`);
      }
    }
  }
  assert.ok(c.key.confidence <= 1 && c.key.confidence >= 0);
});
test('all fixture reports render without throwing or leaking bad numbers', () => {
  const all = [c, am, dr, poly, analyzeMidi(makeMeterChange()), analyzeMidi(makeTempoChange()), analyzeMidi(makeSustain()), analyzeMidi(makeRunningStatus()), analyzeMidi(makeTruncated())];
  for (const a of all) {
    for (const detail of ['summary', 'full']) {
      const s = renderReport(a, { detail });
      assert.ok(s.length > 50);
      assert.ok(!/NaN|Infinity|\bundefined\b/.test(s), `bad value in ${a.file.name || 'fixture'} report (${detail})`);
    }
  }
});

function byStart(notes) { notes.sort((a, b) => a.startTick - b.startTick || a.pitch - b.pitch); }

// ------------------------------------------------------------------ [6] tool
console.log('\n[6] Host tool definition & execute()');
const { createTool, validateToolArgs } = await import('../lib/tool.js');
const plugin = await import('../index.js');
const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixture = (name) => path.join(pluginRoot, 'test', 'fixtures', name);
const fakeCtx = { workingDirectory: { ensure: async () => pluginRoot } };
const tool = createTool(fakeCtx);

await testAsync('module loads without host imports and exports a valid plugin shape', async () => {
  assert.equal(plugin.name, 'midi-analysis');
  assert.deepEqual(plugin.inject, ['tools', 'workingDirectory']);
  assert.equal(typeof plugin.apply, 'function');
  for (const rel of ['index.js', 'lib/tool.js']) {
    const src = await readFile(path.join(pluginRoot, rel), 'utf8');
    for (const m of src.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
      const spec = m[1];
      assert.ok(spec.startsWith('node:') || spec.startsWith('.'), `${rel} imports non-builtin package "${spec}"`);
    }
  }
});

await testAsync('tool definition is a plain registry-ready object', async () => {
  assert.equal(tool.name, 'midi_analyze');
  assert.equal(typeof tool.description, 'string');
  assert.ok(tool.description.length > 50);
  assert.equal(tool.parameters.type, 'object');
  assert.deepEqual(tool.parameters.required, ['path']);
  assert.deepEqual(Object.keys(tool.parameters.properties), ['path', 'detail', 'sections', 'maxChars']);
  assert.deepEqual(tool.parameters.properties.detail.enum, ['summary', 'full']);
  assert.equal(tool.parameters.properties.maxChars.type, 'integer');
  assert.equal(tool.parameters.properties.path.type, 'string');
  assert.equal(typeof tool.isConcurrencySafe, 'function');
  assert.equal(tool.isConcurrencySafe({ path: 'x.mid' }), true);
  assert.equal(typeof tool.execute, 'function');
  assert.equal(tool.output.schema.type, 'object');
  assert.equal(tool.output.schema.additionalProperties, false);
  assert.deepEqual(tool.output.schema.required, ['text']);
  assert.deepEqual(tool.output.render({}, { text: '报告' }), [{ type: 'text', text: '报告' }]);
  assert.deepEqual(JSON.parse(JSON.stringify(tool.parameters)), tool.parameters);
});

await testAsync('apply() registers the tool through ctx.tools.register and returns its disposer', async () => {
  let captured;
  const disposer = { dispose() {} };
  const ctx = { tools: { register: (t) => { captured = t; return disposer; } }, workingDirectory: fakeCtx.workingDirectory };
  const ret = plugin.apply(ctx);
  assert.equal(captured.name, 'midi_analyze');
  assert.equal(typeof captured.execute, 'function');
  assert.equal(ret, disposer);
});

await testAsync('execute(): relative path, summary/full, sections and maxChars clamp', async () => {
  const summary = await tool.execute({ path: 'test/fixtures/c-major.mid' }, { agent: {}, signal: new AbortController().signal });
  assert.ok(summary.text.length > 200, 'summary should be substantial');
  assert.ok(summary.text.includes('## 调性'));
  assert.ok(!/NaN|Infinity|\bundefined\b/.test(summary.text));
  const full = await tool.execute({ path: fixture('c-major.mid'), detail: 'full' }, {});
  assert.ok(full.text.length > summary.text.length);
  const only = await tool.execute({ path: fixture('c-major.mid'), sections: 'melody,form' }, {});
  assert.ok(only.text.includes('## 旋律') && only.text.includes('## 结构'));
  assert.ok(!only.text.includes('## 和声') && !only.text.includes('## 调性'));
  const clampedLow = await tool.execute({ path: fixture('c-major.mid'), maxChars: 10 }, {});
  assert.ok(clampedLow.text.length > 0 && clampedLow.text.length < 1000, `clamped length ${clampedLow.text.length}`);
  const clampedHigh = await tool.execute({ path: fixture('c-major.mid'), maxChars: 10 ** 9 }, {});
  assert.ok(clampedHigh.text.length <= 60000);
  const quoted = await tool.execute({ path: `  "${fixture('c-major.mid')}"  ` }, {});
  assert.ok(quoted.text.length > 200);
});

await testAsync('malformed arguments are rejected with ToolArgsError/INVALID_ARGS', async () => {
  const cases = [
    [null, /参数对象/],
    [[], /参数对象/],
    [{}, /path 必须是字符串/],
    [{ path: 123 }, /path 必须是字符串/],
    [{ path: '   ' }, /不能为空/],
    [{ path: 'a\u0000b' }, /非法控制字符/],
    [{ path: 'x.mid', detail: 'brief' }, /只能是/],
    [{ path: 'x.mid', detail: null }, /只能是/],
    [{ path: 'x.mid', sections: 5 }, /sections 必须是字符串/],
    [{ path: 'x.mid', maxChars: '100' }, /maxChars 必须是整数/],
    [{ path: 'x.mid', maxChars: 1.5 }, /maxChars 必须是整数/],
    [{ path: 'x.mid', maxChars: null }, /maxChars 必须是整数/],
  ];
  for (const [args, re] of cases) {
    await assert.rejects(tool.execute(args, {}), (e) => {
      assert.match(e.message, re);
      assert.equal(e.name, 'ToolArgsError');
      assert.equal(e.code, 'INVALID_ARGS');
      return true;
    });
  }
  assert.equal(validateToolArgs({ path: '  "song.mid"  ' }), 'song.mid');
  assert.equal(validateToolArgs({ path: 'song.mid', detail: 'full', sections: 'key', maxChars: 400 }), 'song.mid');
});

await testAsync('io errors are classified; truncated MIDI still renders; abort is honoured', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'midi-tool-test-'));
  try {
    await assert.rejects(tool.execute({ path: path.join(dir, 'nope.mid') }, {}), /找不到文件/);
    await assert.rejects(tool.execute({ path: dir }, {}), /不是普通文件/);
    const empty = path.join(dir, 'empty.mid');
    await writeFile(empty, Buffer.alloc(0));
    await assert.rejects(tool.execute({ path: empty }, {}), /文件为空/);
    const text = path.join(dir, 'notes.txt');
    await writeFile(text, 'definitely not a midi file');
    await assert.rejects(tool.execute({ path: text }, {}), /无法分析该文件/);
    const truncated = await tool.execute({ path: fixture('truncated.mid') }, {});
    assert.ok(truncated.text.length > 50, 'truncated MIDI should still render a report with warnings');
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(tool.execute({ path: fixture('c-major.mid') }, { signal: ac.signal }), /已取消/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) {
  for (const f of failures) console.log(`\n--- ${f.name}\n${f.err && f.err.stack ? f.err.stack : f.err}`);
  process.exit(1);
}
