/**
 * Minimal Standard MIDI File builder used only by tests and fixture generation.
 * Tick values are integers; one quarter note = ppq ticks.
 */
export function vlq(n) {
  if (n < 0 || !Number.isFinite(n)) throw new Error(`vlq: bad number ${n}`);
  const bytes = [n & 0x7f];
  n = Math.floor(n / 128);
  while (n > 0) { bytes.unshift((n & 0x7f) | 0x80); n = Math.floor(n / 128); }
  return bytes;
}

const textBytes = (s) => [...Buffer.from(String(s), 'utf8')];

export class TrackBuilder {
  constructor() { this.events = []; this.seq = 0; this.closed = false; }
  _push(tick, bytes, prio = 1) {
    if (this.closed) throw new Error('track already ended with end()');
    this.events.push({ tick: Math.round(tick), bytes, prio, seq: this.seq++ });
    return this;
  }
  meta(tick, type, data) { return this._push(tick, [0xff, type, ...vlq(data.length), ...data], 0); }
  tempo(tick, bpm) { const us = Math.round(60000000 / bpm); return this.meta(tick, 0x51, [(us >> 16) & 255, (us >> 8) & 255, us & 255]); }
  timeSig(tick, num, den) { return this.meta(tick, 0x58, [num & 255, Math.round(Math.log2(den)), 24, 8]); }
  keySig(tick, sf, minor) { return this.meta(tick, 0x59, [sf & 255, minor ? 1 : 0]); }
  name(tick, text) { return this.meta(tick, 0x03, textBytes(text)); }
  marker(tick, text) { return this.meta(tick, 0x06, textBytes(text)); }
  text(tick, text) { return this.meta(tick, 0x01, textBytes(text)); }
  program(tick, ch, prog) { return this._push(tick, [0xc0 | (ch & 15), prog & 127], 1); }
  cc(tick, ch, num, val) { return this._push(tick, [0xb0 | (ch & 15), num & 127, val & 127], 1); }
  bend(tick, ch, value) { const v = Math.max(0, Math.min(16383, Math.round(value))); return this._push(tick, [0xe0 | (ch & 15), v & 127, (v >> 7) & 127], 1); }
  noteOn(tick, pitch, vel = 90, ch = 0) { return this._push(tick, [0x90 | (ch & 15), pitch & 127, vel & 127], 2); }
  noteOff(tick, pitch, ch = 0, vel = 0) { return this._push(tick, [0x80 | (ch & 15), pitch & 127, vel & 127], 1); }
  note(tick, dur, pitch, vel = 90, ch = 0) { this.noteOn(tick, pitch, vel, ch); this.noteOff(tick + dur, pitch, ch, 64); return this; }
  noteZeroOff(tick, dur, pitch, vel = 90, ch = 0) { this.noteOn(tick, pitch, vel, ch); return this._push(tick + dur, [0x90 | (ch & 15), pitch & 127, 0], 1); }
  off(tick) { this.meta(tick, 0x2f, []); this.closed = true; return this; }
  rawEvent(tick, bytes, remaining = 0) { return this._push(tick, [...bytes], 1); }
  build() {
    const evs = [...this.events].sort((a, b) => a.tick - b.tick || a.prio - b.prio || a.seq - b.seq);
    const out = [];
    let last = 0;
    for (const e of evs) {
      out.push(...vlq(e.tick - last), ...e.bytes);
      last = e.tick;
    }
    if (!this.closed) out.push(0x00, 0xff, 0x2f, 0x00);
    return Buffer.from(out);
  }
}

export function buildMidi(format, ppq, tracks) {
  const header = Buffer.alloc(14);
  header.write('MThd', 0, 'latin1');
  header.writeUInt32BE(6, 4);
  header.writeUInt16BE(format, 8);
  header.writeUInt16BE(tracks.length, 10);
  header.writeUInt16BE(ppq, 12);
  const chunks = tracks.map((t) => {
    const data = t instanceof TrackBuilder ? t.build() : Buffer.from(t);
    const h = Buffer.alloc(8);
    h.write('MTrk', 0, 'latin1');
    h.writeUInt32BE(data.length, 4);
    return Buffer.concat([h, data]);
  });
  return Buffer.concat([header, ...chunks]);
}

/** Quarter-note block chord helper: returns array of starts for bars. */
export const q = (ppq) => ppq;
