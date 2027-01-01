/** Programmatic MIDI fixtures for the test-suite and for test/fixtures/*.mid. */
import { TrackBuilder, buildMidi } from './midi-builder.mjs';

export const PPQ = 480;
const BAR = (ppq, beats = 4) => ppq * beats;

/** C major: I–IV–V–I block chords + quarter-note melody on its own track + declared key signature. */
export function makeCMajor() {
  const ppq = PPQ, bar = BAR(ppq);
  const conductor = new TrackBuilder();
  conductor.name(0, 'Conductor').tempo(0, 120).timeSig(0, 4, 4).keySig(0, 0, false).marker(0, 'C major fixture');
  const melody = new TrackBuilder();
  melody.name(0, 'Melody').program(0, 0, 73);
  const mel = [
    [64, 67, 72, 67], [64, 67, 72, 67],
    [65, 69, 72, 69], [65, 69, 72, 69],
    [67, 71, 74, 71], [67, 71, 74, 71],
    [64, 67, 72, 67], [67, 72, 76, 72],
  ];
  mel.forEach((barNotes, bi) => barNotes.forEach((p, k) => melody.note(bi * bar + k * ppq, ppq * 0.9, p, 88 + (k === 0 ? 8 : 0))));
  melody.off(8 * bar);
  const chords = new TrackBuilder();
  chords.name(0, 'Chords').program(0, 0, 0);
  const prog = [[60, 64, 67], [60, 64, 67], [53, 57, 60], [53, 57, 60], [55, 59, 62], [55, 59, 62], [60, 64, 67], [60, 64, 67]];
  prog.forEach((ch, bi) => ch.forEach((p) => chords.note(bi * bar, bar * 0.95, p, 70)));
  chords.off(8 * bar);
  conductor.off(8 * bar);
  return buildMidi(1, ppq, [conductor, melody, chords]);
}

/** A minor: Am–Dm–E(major, harmonic-minor dominant)–Am with bass track; declared key signature A minor. */
export function makeAMinor() {
  const ppq = PPQ, bar = BAR(ppq);
  const conductor = new TrackBuilder();
  conductor.name(0, 'Conductor').tempo(0, 96).timeSig(0, 4, 4).keySig(0, 0, true).marker(0, 'A minor fixture');
  const melody = new TrackBuilder();
  melody.name(0, 'Lead').program(0, 0, 80);
  const mel = [
    [69, 72, 76, 72], [69, 72, 76, 72],
    [74, 77, 81, 77], [74, 77, 81, 77],
    [76, 80, 83, 80], [76, 80, 83, 80],
    [69, 72, 76, 81], [69, 72, 76, 69],
  ];
  mel.forEach((barNotes, bi) => barNotes.forEach((p, k) => melody.note(bi * bar + k * ppq, ppq * 0.95, p, 92)));
  melody.off(8 * bar);
  const chords = new TrackBuilder();
  chords.name(0, 'Pad').program(0, 0, 48);
  const prog = [[57, 60, 64], [57, 60, 64], [50, 53, 57], [50, 53, 57], [52, 56, 59], [52, 56, 59], [57, 60, 64], [57, 60, 64]];
  prog.forEach((ch, bi) => ch.forEach((p) => chords.note(bi * bar, bar * 0.95, p, 72)));
  chords.off(8 * bar);
  const bass = new TrackBuilder();
  bass.name(0, 'Bass').program(0, 0, 33);
  const roots = [45, 45, 50, 50, 52, 52, 45, 45];
  roots.forEach((p, bi) => bass.note(bi * bar, bar * 0.95, p, 100));
  bass.off(8 * bar);
  conductor.off(8 * bar);
  return buildMidi(1, ppq, [bass, conductor, chords, melody]);
}

/** 3/4 for two bars, then 2/4 for two bars (bar lengths differ: 1440 then 960 ticks). */
export function makeMeterChange() {
  const ppq = PPQ;
  const conductor = new TrackBuilder();
  conductor.name(0, 'Conductor').tempo(0, 120).timeSig(0, 3, 4);
  const piano = new TrackBuilder();
  piano.name(0, 'Piano').program(0, 0, 0);
  // bar1 (3/4, tick 0): C E G ; bar2 (3/4, tick 1440): C E G ; then 2/4 at tick 2880: F A ; bar4 at 3840: G B
  [60, 64, 67].forEach((p, k) => piano.note(k * ppq, ppq * 0.9, p, 80));
  [60, 64, 67].forEach((p, k) => piano.note(1440 + k * ppq, ppq * 0.9, p, 80));
  conductor.timeSig(2880, 2, 4);
  [65, 69].forEach((p, k) => piano.note(2880 + k * ppq, ppq * 0.9, p, 80));
  [67, 71].forEach((p, k) => piano.note(3840 + k * ppq, ppq * 0.9, p, 80));
  piano.off(4800);
  conductor.off(4800);
  return buildMidi(1, ppq, [conductor, piano]);
}

/** 4 bars 4/4: 120 bpm for bars 1–2, 60 bpm for bars 3–4 → duration exactly 12 s. */
export function makeTempoChange() {
  const ppq = PPQ, bar = BAR(ppq);
  const conductor = new TrackBuilder();
  conductor.name(0, 'Conductor').tempo(0, 120).timeSig(0, 4, 4).tempo(2 * bar, 60);
  const piano = new TrackBuilder();
  piano.name(0, 'Piano');
  for (let b = 0; b < 4; b++) piano.note(b * bar, bar * 0.9, 60 + (b % 2 ? 4 : 0), 85);
  piano.off(4 * bar);
  conductor.off(4 * bar);
  return buildMidi(1, ppq, [conductor, piano]);
}

/** Sustain pedal (CC64) holds three notes across their note-offs; pedal released at tick 1440. */
export function makeSustain() {
  const ppq = PPQ;
  const t = new TrackBuilder();
  t.name(0, 'Pedal').tempo(0, 120).timeSig(0, 4, 4);
  t.cc(0, 0, 64, 127);
  t.note(0, 480, 60, 90);
  t.note(480, 240, 64, 90);
  t.cc(1440, 0, 64, 0);
  t.note(1440, 480, 67, 90);
  t.off(2400);
  return buildMidi(0, ppq, [t]);
}

/** Hand-crafted track using running status and a note-on velocity 0 as note-off. */
export function makeRunningStatus() {
  const raw = Buffer.from([
    0x00, 0x90, 0x3c, 0x50, // tick 0: C4 on, vel 80
    0x83, 0x60, 0x3c, 0x00, // delta 480 → tick 480: running status 0x90, C4 vel 0 → off
    0x00, 0x40, 0x50,       // delta 0: running status, E4 on at the same tick 480
    0x83, 0x60, 0x40, 0x00, // delta 480 → tick 960: E4 off
    0x00, 0xff, 0x2f, 0x00,
  ]);
  return buildMidi(0, PPQ, [raw]);
}

/** Drum-only file (all notes on channel 10): four-on-the-floor kick, snare on 2 & 4, hats on offbeats. */
export function makeDrumOnly() {
  const ppq = PPQ, bar = BAR(ppq);
  const conductor = new TrackBuilder();
  conductor.name(0, 'Conductor').tempo(0, 124).timeSig(0, 4, 4);
  const drums = new TrackBuilder();
  drums.name(0, 'Drums');
  for (let b = 0; b < 4; b++) {
    const t0 = b * bar;
    for (let k = 0; k < 4; k++) drums.note(t0 + k * ppq, ppq * 0.5, 36, 100, 9);
    drums.note(t0 + ppq, ppq * 0.5, 38, 96, 9);
    drums.note(t0 + 3 * ppq, ppq * 0.5, 38, 96, 9);
    drums.note(t0 + ppq * 0.5, ppq * 0.4, 42, 70, 9);
    drums.note(t0 + ppq * 1.5, ppq * 0.4, 42, 70, 9);
    drums.note(t0 + ppq * 2.5, ppq * 0.4, 42, 70, 9);
    drums.note(t0 + ppq * 3.5, ppq * 0.4, 42, 70, 9);
  }
  drums.off(4 * bar);
  conductor.off(4 * bar);
  return buildMidi(1, ppq, [conductor, drums]);
}

/** Single polyphonic piano track (melody + accompaniment share one track) → melody must fall back to skyline. */
export function makePianoPoly() {
  const ppq = PPQ, bar = BAR(ppq);
  const t = new TrackBuilder();
  t.name(0, 'Piano').tempo(0, 110).timeSig(0, 4, 4);
  const left = [[48, 52, 55], [48, 52, 55], [53, 57, 60], [55, 59, 62], [48, 52, 55], [53, 57, 60], [55, 59, 62], [48, 52, 55]];
  const right = [[60, 64, 67, 72], [60, 64, 67, 72], [60, 65, 69, 72], [59, 62, 67, 71], [60, 64, 67, 72], [60, 65, 69, 72], [59, 62, 67, 71], [60, 64, 67, 76]];
  for (let b = 0; b < 8; b++) {
    for (const p of left[b]) t.note(b * bar, bar * 0.95, p, 70);
    right[b].forEach((p, k) => t.note(b * bar + k * ppq, ppq * 0.9, p, 86));
  }
  t.off(8 * bar);
  return buildMidi(0, ppq, [t]);
}

/** Valid C-major file cut short in the middle of the last track → parser must warn, not throw. */
export function makeTruncated() {
  const full = makeCMajor();
  return full.subarray(0, full.length - 60);
}

/**
 * F# minor: i–iv–V–i with the harmonic-minor leading tone (E# = F natural),
 * but the MIDI key-signature event declares the relative major A (sf=3, mi=0),
 * which is how notation software commonly writes a minor-key key signature.
 */
export function makeFSharpMinorRelative() {
  const ppq = PPQ, bar = BAR(ppq);
  const conductor = new TrackBuilder();
  conductor.name(0, 'Conductor').tempo(0, 84).timeSig(0, 4, 4).keySig(0, 3, false).marker(0, 'F# minor, declared as relative A major');
  const melody = new TrackBuilder();
  melody.name(0, 'Lead').program(0, 0, 80);
  const mel = [
    [66, 69, 73, 69], [66, 69, 73, 69], // F#m: F#4 A4 C#5
    [71, 74, 78, 74], [71, 74, 78, 74], // Bm:  B4 D5 F#5
    [73, 77, 80, 77], [73, 77, 80, 77], // C#:  C#5 E#5(=F5) G#5
    [66, 69, 73, 78], [66, 69, 73, 66],
  ];
  mel.forEach((barNotes, bi) => barNotes.forEach((p, k) => melody.note(bi * bar + k * ppq, ppq * 0.95, p, 90)));
  melody.off(8 * bar);
  const chords = new TrackBuilder();
  chords.name(0, 'Pad').program(0, 0, 48);
  const prog = [[54, 57, 61], [54, 57, 61], [59, 62, 66], [59, 62, 66], [61, 65, 68], [61, 65, 68], [54, 57, 61], [54, 57, 61]];
  prog.forEach((ch, bi) => ch.forEach((p) => chords.note(bi * bar, bar * 0.95, p, 72)));
  chords.off(8 * bar);
  const bass = new TrackBuilder();
  bass.name(0, 'Bass').program(0, 0, 33);
  const roots = [42, 42, 47, 47, 49, 49, 42, 42];
  roots.forEach((p, bi) => bass.note(bi * bar, bar * 0.95, p, 96));
  bass.off(8 * bar);
  conductor.off(8 * bar);
  return buildMidi(1, ppq, [bass, conductor, chords, melody]);
}

/**
 * C major progression with one resolved secondary dominant (D7 → G, V7/V → V)
 * and one chromatic dominant that does NOT resolve to its target (A7 → F, target D):
 *   C | D7 | G | C | A7 | F | C | G
 */
export function makeChromaticProgressions() {
  const ppq = PPQ, bar = BAR(ppq);
  const conductor = new TrackBuilder();
  conductor.name(0, 'Conductor').tempo(0, 100).timeSig(0, 4, 4).keySig(0, 0, false).marker(0, 'C major: D7→G resolved, A7→F unresolved');
  const chords = new TrackBuilder();
  chords.name(0, 'Chords').program(0, 0, 0);
  const prog = [[60, 64, 67], [62, 66, 69, 72], [55, 59, 62], [60, 64, 67], [57, 61, 64, 67], [53, 57, 60], [60, 64, 67], [55, 59, 62]];
  prog.forEach((ch, bi) => ch.forEach((p) => chords.note(bi * bar, bar * 0.95, p, 70)));
  chords.off(8 * bar);
  const melody = new TrackBuilder();
  melody.name(0, 'Lead').program(0, 0, 73);
  const mel = [
    [72, 76, 79, 76], [74, 78, 81, 84], [79, 83, 86, 83], [72, 76, 79, 76],
    [81, 85, 88, 91], [77, 81, 84, 81], [72, 76, 79, 76], [79, 83, 86, 83],
  ];
  mel.forEach((barNotes, bi) => barNotes.forEach((p, k) => melody.note(bi * bar + k * ppq, ppq * 0.92, p, 88)));
  melody.off(8 * bar);
  const bass = new TrackBuilder();
  bass.name(0, 'Bass').program(0, 0, 33);
  const roots = [36, 38, 43, 36, 33, 41, 36, 43];
  roots.forEach((p, bi) => bass.note(bi * bar, bar * 0.95, p, 98));
  bass.off(8 * bar);
  conductor.off(8 * bar);
  return buildMidi(1, ppq, [bass, conductor, chords, melody]);
}

export const FIXTURES = [
  ['c-major.mid', makeCMajor],
  ['a-minor.mid', makeAMinor],
  ['meter-change.mid', makeMeterChange],
  ['tempo-change.mid', makeTempoChange],
  ['sustain.mid', makeSustain],
  ['running-status.mid', makeRunningStatus],
  ['drum-only.mid', makeDrumOnly],
  ['piano-poly.mid', makePianoPoly],
  ['truncated.mid', makeTruncated],
  ['fsharp-minor-relative.mid', makeFSharpMinorRelative],
  ['chromatic-progressions.mid', makeChromaticProgressions],
];
