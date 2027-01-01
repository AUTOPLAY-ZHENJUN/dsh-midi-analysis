/**
 * Standard MIDI File parser (SMF format 0/1/2) — pure JS, no dependencies.
 *
 * Tolerant on purpose: malformed or truncated files produce warnings and
 * whatever notes could be recovered, instead of throwing away everything.
 * Fatal problems (not a MIDI file, zero time division, size ceilings) throw
 * MidiError with a stable code.
 */
import { MidiError } from './errors.js';
import { toBytes, latin1 } from './bytes.js';

const DEFAULT_LIMITS = {
  maxBytes: 64 * 1024 * 1024,
  maxEvents: 4_000_000,
  maxNotes: 1_500_000,
  maxTracks: 4096,
};

const DRUM_CHANNEL = 9; // zero-based channel 10

/** Deterministic JSON-safe object key order helper (not needed for Maps). */

function readU32(buf, pos) {
  return ((buf[pos] << 24) | (buf[pos + 1] << 16) | (buf[pos + 2] << 8) | buf[pos + 3]) >>> 0;
}

function readU16(buf, pos) {
  return (buf[pos] << 8) | buf[pos + 1];
}

/** Read a MIDI variable-length quantity. Returns null when truncated or >4 bytes. */
export function readVlq(buf, pos, end) {
  let value = 0;
  for (let i = 0; i < 4; i++) {
    if (pos >= end) return null;
    const b = buf[pos++];
    value = (value << 7) | (b & 0x7f);
    if (!(b & 0x80)) return { value, pos };
  }
  return null;
}

function sanitizeText(input, maxLen = 48) {
  let s = String(input).replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029]/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  if (!s) return '';
  if (s.length > maxLen) s = s.slice(0, maxLen) + '…';
  return s;
}

/** Decode a meta text payload: strict UTF-8 first, then GBK, then Latin-1. */
export function decodeText(bytes) {
  const buf = toBytes(bytes);
  if (!buf.length) return '';
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    try {
      text = new TextDecoder('gbk').decode(buf);
    } catch {
      text = latin1(buf);
    }
  }
  return sanitizeText(text);
}

/**
 * Parse one MTrk chunk into raw note and controller data.
 * @param {Buffer} buf
 * @param {number} dataStart
 * @param {number} dataEnd
 * @param {number} trackIndex
 * @param {object} limits
 * @param {object} shared counters (events, notes) mutated across tracks
 */
function parseTrack(buf, dataStart, dataEnd, trackIndex, limits, counters, warnings) {
  const notes = [];
  const tempos = [];
  const timeSigs = [];
  const keySigs = [];
  let trackName = '';
  let textEvents = 0;
  let markerEvents = 0;
  const programs = new Set();
  const channels = new Set();

  // open notes per channel:pitch -> FIFO queue
  const open = new Map();
  // sustain state per channel
  const pedals = new Map();
  let orphans = 0;
  let dangling = 0;
  let danglingSustain = 0;
  let lastStatus = null;
  let tick = 0;
  let pos = dataStart;
  let endTick = 0;
  let sawEndOfTrack = false;
  let badDataBytes = 0;
  let truncated = false;
  let sustainedUnclosed = 0;

  const bend = { count: 0, min: 8192, max: 8192 };

  const pedalState = (ch) => {
    let p = pedals.get(ch);
    if (!p) {
      p = { on: false, sustained: [] };
      pedals.set(ch, p);
    }
    return p;
  };

  const openQueue = (ch, pitch) => {
    const key = (ch << 8) | pitch;
    let q = open.get(key);
    if (!q) {
      q = [];
      open.set(key, q);
    }
    return q;
  };

  const closeNote = (entry, ch, pitch, end) => {
    if (counters.notes >= limits.maxNotes) {
      throw new MidiError('E_TOO_LARGE', `音符数量超过上限（${limits.maxNotes}），已停止解析以避免内存耗尽`);
    }
    counters.notes++;
    notes.push({
      startTick: entry.startTick,
      endTick: end,
      pitch,
      velocity: entry.velocity,
      channel: ch,
      track: trackIndex,
      dangling: entry.dangling || false,
    });
  };

  const noteOff = (ch, pitch, atTick) => {
    const q = open.get((ch << 8) | pitch);
    if (!q || q.length === 0) {
      orphans++;
      return;
    }
    const entry = q.shift();
    const pedal = pedalState(ch);
    if (pedal.on) {
      // Damper holds the note until the pedal is released.
      entry.sustained = true;
      pedal.sustained.push({ entry, ch, pitch });
    } else {
      closeNote(entry, ch, pitch, atTick);
    }
  };

  const releaseSustain = (ch, atTick) => {
    const pedal = pedalState(ch);
    if (pedal.sustained.length) {
      for (const s of pedal.sustained) closeNote(s.entry, s.ch, s.pitch, atTick);
      pedal.sustained = [];
    }
    pedal.on = false;
  };

  const silenceChannel = (ch, atTick, releasePedalToo) => {
    if (releasePedalToo) releaseSustain(ch, atTick);
    // Close every still-open note of this channel.
    for (const [key, q] of open) {
      if ((key >> 8) !== ch) continue;
      while (q.length) {
        const entry = q.shift();
        closeNote(entry, ch, key & 0xff, atTick);
      }
    }
  };

  while (pos < dataEnd) {
    const vlq = readVlq(buf, pos, dataEnd);
    if (!vlq) {
      truncated = true;
      warnings.push(`轨道 ${trackIndex + 1}: 在字节偏移 ${pos} 处遇到损坏/截断的 VLQ，已停止读取该轨道`);
      break;
    }
    pos = vlq.pos;
    tick += vlq.value;
    if (pos >= dataEnd) {
      truncated = true;
      break;
    }
    let status = buf[pos];
    if (status >= 0x80) {
      pos++;
      if (status < 0xf0) lastStatus = status;
      else lastStatus = null; // system/meta events cancel running status
    } else if (lastStatus !== null) {
      status = lastStatus;
    } else {
      badDataBytes++;
      // No status to attach this byte to: skip one byte to guarantee progress.
      pos++;
      continue;
    }

    counters.events++;
    if (counters.events > limits.maxEvents) {
      throw new MidiError('E_TOO_LARGE', `事件数量超过上限（${limits.maxEvents}），已停止解析以避免内存耗尽`);
    }

    if (status < 0xf0) {
      const type = status & 0xf0;
      const ch = status & 0x0f;
      const dataLen = type === 0xc0 || type === 0xd0 ? 1 : 2;
      if (pos + dataLen > dataEnd) {
        truncated = true;
        warnings.push(`轨道 ${trackIndex + 1}: 事件数据被截断（tick ${tick}）`);
        break;
      }
      let d1 = buf[pos];
      let d2 = dataLen === 2 ? buf[pos + 1] : 0;
      if ((d1 & 0x80) || (dataLen === 2 && (d2 & 0x80))) badDataBytes++;
      d1 &= 0x7f;
      d2 &= 0x7f;
      pos += dataLen;

      switch (type) {
        case 0x80:
          noteOff(ch, d1, tick);
          break;
        case 0x90:
          if (d2 === 0) noteOff(ch, d1, tick);
          else {
            channels.add(ch);
            openQueue(ch, d1).push({ startTick: tick, velocity: d2 });
          }
          break;
        case 0xa0:
          break; // polyphonic aftertouch: unused
        case 0xb0: {
          const cc = d1;
          const val = d2;
          if (cc === 64) {
            const p = pedalState(ch);
            if (val >= 64) p.on = true;
            else if (p.on) releaseSustain(ch, tick);
          } else if (cc === 120 || cc === 123) {
            silenceChannel(ch, tick, true);
          } else if (cc === 121) {
            releaseSustain(ch, tick);
          }
          break;
        }
        case 0xc0:
          programs.add(d1);
          break;
        case 0xd0:
          break; // channel pressure: unused
        case 0xe0: {
          const value = (d2 << 7) | d1;
          bend.count++;
          if (value < bend.min) bend.min = value;
          if (value > bend.max) bend.max = value;
          break;
        }
        default:
          break;
      }
      continue;
    }

    if (status === 0xff) {
      // Meta event
      if (pos >= dataEnd) {
        truncated = true;
        break;
      }
      const metaType = buf[pos++];
      const vl = readVlq(buf, pos, dataEnd);
      if (!vl) {
        truncated = true;
        warnings.push(`轨道 ${trackIndex + 1}: meta 事件长度损坏（tick ${tick}）`);
        break;
      }
      pos = vl.pos;
      const len = vl.value;
      let dataEndPos = pos + len;
      if (dataEndPos > dataEnd) {
        truncated = true;
        warnings.push(`轨道 ${trackIndex + 1}: meta 事件数据越界（type 0x${metaType.toString(16)}），按剩余字节处理`);
        dataEndPos = dataEnd;
      }
      const payload = buf.subarray(pos, dataEndPos);
      switch (metaType) {
        case 0x2f:
          sawEndOfTrack = true;
          break;
        case 0x51:
          if (payload.length >= 3) {
            const us = (payload[0] << 16) | (payload[1] << 8) | payload[2];
            if (us > 0) tempos.push({ tick, usPerQuarter: us, track: trackIndex });
            else warnings.push(`轨道 ${trackIndex + 1}: 忽略非法的 0 微秒/拍速度事件（tick ${tick}）`);
          }
          break;
        case 0x58:
          if (payload.length >= 2) {
            const numerator = payload[0];
            const dd = payload[1];
            if (numerator > 0 && dd <= 8) {
              timeSigs.push({ tick, numerator, denominator: 2 ** dd, track: trackIndex });
            } else {
              warnings.push(`轨道 ${trackIndex + 1}: 忽略非法拍号 ${numerator}/${2 ** dd}（tick ${tick}）`);
            }
          }
          break;
        case 0x59:
          if (payload.length >= 2) {
            const sfReg = payload[0];
            const sf = sfReg >= 128 ? sfReg - 256 : sfReg;
            keySigs.push({ tick, sf, minor: payload[1] === 1, track: trackIndex });
          }
          break;
        case 0x03:
          if (!trackName) trackName = decodeText(payload);
          break;
        case 0x01:
        case 0x04:
        case 0x05:
          textEvents++;
          break;
        case 0x06:
        case 0x07:
          markerEvents++;
          break;
        default:
          break;
      }
      pos = dataEndPos;
      if (metaType === 0x2f) {
        endTick = tick;
        pos = dataEnd;
        break;
      }
      continue;
    }

    if (status === 0xf0 || status === 0xf7) {
      // SysEx
      const vl = readVlq(buf, pos, dataEnd);
      if (!vl) {
        truncated = true;
        break;
      }
      pos = vl.pos + vl.value;
      if (pos > dataEnd) {
        truncated = true;
        pos = dataEnd;
      }
      continue;
    }

    // Other system messages are not allowed in SMF; skip their data bytes defensively.
    const sysLen = status === 0xf2 ? 2 : status === 0xf1 || status === 0xf3 ? 1 : 0;
    pos += sysLen;
    warnings.push(`轨道 ${trackIndex + 1}: 跳过非法的系统消息 0x${status.toString(16)}（tick ${tick}）`);
  }

  if (!sawEndOfTrack) {
    truncated = truncated || pos >= dataEnd && dataEnd >= buf.length;
  }
  // Close remaining notes at the final tick seen in the track.
  const closeAt = Math.max(tick, 0);
  for (const [key, q] of open) {
    const ch = key >> 8;
    const pitch = key & 0xff;
    while (q.length) {
      const entry = q.shift();
      entry.dangling = true;
      dangling++;
      closeNote(entry, ch, pitch, closeAt);
    }
  }
  for (const [, pedal] of pedals) {
    if (pedal.sustained.length) {
      sustainedUnclosed += pedal.sustained.length;
      danglingSustain += pedal.sustained.length;
      for (const s of pedal.sustained) {
        s.entry.dangling = true;
        closeNote(s.entry, s.ch, s.pitch, closeAt);
      }
      pedal.sustained = [];
    }
  }

  if (dangling) warnings.push(`轨道 ${trackIndex + 1}: ${dangling} 个音符缺少 note-off，已按轨道末尾收束`);
  if (danglingSustain) warnings.push(`轨道 ${trackIndex + 1}: ${danglingSustain} 个被踏板延音的音符直到轨道末尾仍未释放`);
  if (orphans) warnings.push(`轨道 ${trackIndex + 1}: ${orphans} 个 note-off 没有对应的 note-on（已忽略）`);
  if (badDataBytes) warnings.push(`轨道 ${trackIndex + 1}: ${badDataBytes} 个数据字节最高位异常（已按 7-bit 掩码容错）`);
  if (bend.min > 8192 || bend.max < 8192) { /* noop */ }

  return {
    index: trackIndex,
    name: trackName,
    notes,
    tempos,
    timeSigs,
    keySigs,
    programs: [...programs].sort((a, b) => a - b),
    channels: [...channels].sort((a, b) => a - b),
    textEvents,
    markerEvents,
    bend,
    sawEndOfTrack,
    truncated,
    endTick: Math.max(endTick, 0),
    stats: { orphans, dangling, danglingSustain, sustainedUnclosed, badDataBytes, events: 0 },
  };
}

/**
 * Parse an SMF buffer.
 * @param {Buffer|Uint8Array} input
 * @param {{maxBytes?:number,maxEvents?:number,maxNotes?:number,maxTracks?:number}} [limitOverrides]
 */
export function parseSmf(input, limitOverrides = {}) {
  const limits = { ...DEFAULT_LIMITS, ...limitOverrides };
  if (input == null) throw new MidiError('E_EMPTY', '空输入：没有可解析的 MIDI 数据');
  const buf = toBytes(input);
  if (buf.length === 0) throw new MidiError('E_EMPTY', '空文件：0 字节');
  if (buf.length > limits.maxBytes) {
    throw new MidiError('E_TOO_LARGE', `文件大小 ${buf.length} 字节超过上限 ${limits.maxBytes} 字节（上限由调用方 limits.maxBytes 控制）`);
  }
  if (buf.length < 14) throw new MidiError('E_TRUNCATED', `文件只有 ${buf.length} 字节，不足以构成 SMF 头`);
  if (latin1(buf, 0, 4) !== 'MThd') {
    throw new MidiError('E_HEADER', '缺少 MThd 文件头：这不是标准 MIDI 文件（若为 .midi 可能是 RIFF 封装，需先去掉 RIFF 外壳）');
  }
  const headerLen = readU32(buf, 4);
  if (headerLen < 6) throw new MidiError('E_HEADER', `MThd 头长度异常（${headerLen}）`);
  if (8 + headerLen > buf.length) throw new MidiError('E_TRUNCATED', 'MThd 头声明的长度超出文件末尾');
  const format = readU16(buf, 8);
  const declaredTracks = readU16(buf, 10);
  const division = readU16(buf, 12);
  const warnings = [];
  if (format > 2) warnings.push(`未知的 SMF 格式 ${format}，按 format 1 的方式处理`);
  if (declaredTracks > limits.maxTracks) throw new MidiError('E_TOO_LARGE', `轨道数 ${declaredTracks} 超过上限 ${limits.maxTracks}`);

  let ppq = null;
  let smpte = null;
  let ticksPerSecond = null;
  if (division & 0x8000) {
    let fps = 256 - ((division >> 8) & 0xff);
    // The spec stores a negative byte: -24, -25, -29 (drop frame 29.97), -30.
    let fpsSigned = (division >> 8) & 0xff;
    fps = fpsSigned >= 128 ? 256 - fpsSigned : fpsSigned;
    if (fps === 29) fps = 29.97;
    const ticksPerFrame = division & 0xff;
    if (!fps || !ticksPerFrame) throw new MidiError('E_DIVISION', 'SMPTE 时间基准非法（帧率或每帧 tick 为 0）');
    smpte = { fps, ticksPerFrame };
    ticksPerSecond = fps * ticksPerFrame;
    ppq = ticksPerSecond / 2; // approximation: beats default to 120 bpm-equivalent
    warnings.push(`SMPTE 时间基准（${fps} fps × ${ticksPerFrame} ticks/帧）：拍点按 120 bpm 等效换算，小节/拍位置仅供参考`);
  } else {
    ppq = division;
    if (!ppq) throw new MidiError('E_DIVISION', '时间基准 division 为 0，无法换算节拍');
  }

  const tracks = [];
  const counters = { events: 0, notes: 0 };
  let pos = 8 + headerLen;
  let chunkIndex = 0;
  let sawTrackChunk = false;
  while (pos + 8 <= buf.length && tracks.length < limits.maxTracks) {
    const id = latin1(buf, pos, pos + 4);
    const len = readU32(buf, pos + 4);
    const dataStart = pos + 8;
    let dataEnd = dataStart + len;
    if (dataEnd > buf.length) {
      warnings.push(`块 ${id} 声明的长度越界，已截断到文件末尾`);
      dataEnd = buf.length;
    }
    if (id === 'MTrk') {
      sawTrackChunk = true;
      const startEvents = counters.events;
      const track = parseTrack(buf, dataStart, dataEnd, tracks.length, limits, counters, warnings);
      track.stats.events = counters.events - startEvents;
      track.chunkIndex = chunkIndex;
      tracks.push(track);
    }
    // Unknown chunks (e.g. sequencer-specific) are skipped.
    pos = dataStart + len;
    chunkIndex++;
    if (dataEnd >= buf.length) break;
  }
  if (!sawTrackChunk) throw new MidiError('E_NO_TRACKS', '文件中没有任何 MTrk 轨道块');
  if (tracks.length < declaredTracks) {
    warnings.push(`文件头声明 ${declaredTracks} 条轨道，实际只找到 ${tracks.length} 条`);
  } else if (tracks.length > declaredTracks && declaredTracks > 0) {
    warnings.push(`文件头声明 ${declaredTracks} 条轨道，实际找到 ${tracks.length} 条（按实际处理）`);
  }
  if (pos < buf.length && buf.length - pos > 0) {
    // trailing bytes after last chunk: harmless but worth noting when large
    if (buf.length - pos > 64) warnings.push(`文件末尾有 ${buf.length - pos} 字节未解析的尾部数据`);
  }
  if (format === 0 && tracks.length > 1) warnings.push('format 0 文件包含多条轨道（不符合规范），已按同时发声的多轨处理');
  if (format === 2) warnings.push('format 2 的各轨道是彼此独立的序列；本工具按“同时发声的多轨”合并分析，时间/和声结论可靠性低');

  return {
    format,
    declaredTracks,
    ppq,
    smpte,
    ticksPerSecond,
    tracks,
    warnings,
    totalEvents: counters.events,
    totalNotes: counters.notes,
  };
}

/**
 * Resolve tempo & time-signature maps, seconds conversion and bar grid.
 * @param {ReturnType<typeof parseSmf>} parsed
 */
export function buildTiming(parsed) {
  const ppq = parsed.ppq;
  const fmt = parsed.format;
  const allTempos = [];
  const allSigs = [];
  const allKeys = [];
  for (const t of parsed.tracks) {
    for (const e of t.tempos) allTempos.push(e);
    for (const e of t.timeSigs) allSigs.push(e);
    for (const e of t.keySigs) allKeys.push(e);
  }
  // Stable sort by tick; later events in track order override at the same tick.
  const byTick = (a, b) => a.tick - b.tick || a.track - b.track;
  allTempos.sort(byTick);
  allSigs.sort(byTick);
  allKeys.sort(byTick);

  let totalTicks = 0;
  for (const t of parsed.tracks) for (const n of t.notes) if (n.endTick > totalTicks) totalTicks = n.endTick;
  for (const t of parsed.tracks) if (t.endTick > totalTicks) totalTicks = t.endTick;
  for (const e of allTempos) if (e.tick > totalTicks) totalTicks = e.tick;

  // ---- tempo map ----
  // Each segment: startTick, seconds at startTick, usPerQuarter effective from startTick.
  const tempoSegments = [];
  {
    // dedupe same tick (last wins)
    const dedup = [];
    for (const e of allTempos) {
      if (dedup.length && dedup[dedup.length - 1].tick === e.tick) dedup[dedup.length - 1] = e;
      else dedup.push(e);
    }
    const first = dedup.length && dedup[0].tick === 0 ? dedup.shift() : null;
    let curUs = first ? first.usPerQuarter : 500000;
    let curTick = 0;
    let curSec = 0;
    tempoSegments.push({ tick: 0, sec: 0, usPerQuarter: curUs });
    for (const e of dedup) {
      if (e.tick <= curTick) { curUs = e.usPerQuarter; tempoSegments[tempoSegments.length - 1].usPerQuarter = curUs; continue; }
      curSec += ((e.tick - curTick) / ppq) * (curUs / 1e6);
      curTick = e.tick;
      curUs = e.usPerQuarter;
      tempoSegments.push({ tick: curTick, sec: curSec, usPerQuarter: curUs });
    }
    if (first) { /* tempo at 0 already in effect */ }
  }
  const tempoList = tempoSegments.map((s) => ({ tick: s.tick, usPerQuarter: s.usPerQuarter }));

  function tempoIndexAt(tick) {
    let lo = 0, hi = tempoSegments.length - 1, ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (tempoSegments[mid].tick <= tick) { ans = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return ans;
  }
  function tickToSeconds(tick) {
    if (parsed.smpte) return tick / parsed.ticksPerSecond;
    if (tick <= 0) tick = 0;
    const i = tempoIndexAt(tick);
    const s = tempoSegments[i];
    return s.sec + ((tick - s.tick) / ppq) * (s.usPerQuarter / 1e6);
  }
  function secondsPerBeatAt(tick) {
    if (parsed.smpte) return 0.5;
    const s = tempoSegments[tempoIndexAt(Math.max(0, tick))];
    return s.usPerQuarter / 1e6;
  }
  function bpmAt(tick) {
    if (parsed.smpte) return 120;
    const s = tempoSegments[tempoIndexAt(Math.max(0, tick))];
    return 60 / (s.usPerQuarter / 1e6);
  }

  // ---- time signatures ----
  const timeSigs = [];
  {
    const dedup = [];
    for (const e of allSigs) {
      if (dedup.length && dedup[dedup.length - 1].tick === e.tick) dedup[dedup.length - 1] = e;
      else dedup.push(e);
    }
    if (!dedup.length || dedup[0].tick !== 0) dedup.unshift({ tick: 0, numerator: 4, denominator: 4, track: -1 });
    for (const e of dedup) timeSigs.push({ tick: e.tick, numerator: e.numerator, denominator: e.denominator });
  }

  // ---- bar grid ----
  const bars = [];
  {
    const eps = 1e-6;
    let barNo = 1;
    for (let i = 0; i < timeSigs.length; i++) {
      const sig = timeSigs[i];
      const segEnd = i + 1 < timeSigs.length ? timeSigs[i + 1].tick : Math.max(totalTicks, sig.tick);
      const barTicks = ppq * 4 * (sig.numerator / sig.denominator);
      if (!(barTicks > 0)) continue;
      let start = sig.tick;
      // Guard against pathological looping on zero-length segments.
      while (start < segEnd - eps) {
        let end = Math.min(start + barTicks, segEnd);
        const full = Math.abs((end - start) - barTicks) < eps || end === start + barTicks;
        bars.push({
          i: barNo,
          startTick: start,
          endTick: end,
          startBeat: start / ppq,
          endBeat: end / ppq,
          numerator: sig.numerator,
          denominator: sig.denominator,
          full,
          truncatedBySigChange: !full && end === segEnd && Math.abs(segEnd - (start + barTicks)) > eps,
        });
        barNo++;
        if (end <= start) break;
        start = end;
      }
    }
    // A song ending exactly on a bar boundary has no extra bar; one ending mid-bar keeps the partial bar.
    if (!bars.length) bars.push({ i: 1, startTick: 0, endTick: Math.max(totalTicks, ppq * 4), startBeat: 0, endBeat: 4, numerator: 4, denominator: 4, full: true, truncatedBySigChange: false });
  }
  function tickToBarPos(tick) {
    // binary search the bar whose [startTick, endTick) contains tick (last bar is open-ended)
    let lo = 0, hi = bars.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (bars[mid].startTick <= tick + 1e-9) lo = mid;
      else hi = mid - 1;
    }
    const b = bars[lo];
    const beat = 1 + (Math.max(0, tick) - b.startTick) / ppq;
    return { bar: b.i, beat };
  }
  const totalBeats = totalTicks / ppq;
  return {
    ppq,
    smpte: parsed.smpte,
    totalTicks,
    totalBeats,
    durationSeconds: tickToSeconds(totalTicks),
    tempoList,
    tempoSegments,
    timeSigs,
    bars,
    tickToSeconds,
    secondsPerBeatAt,
    bpmAt,
    tickToBarPos,
    // pick the declared key from the earliest key signature (tick 0 preferred)
    declaredKeySig: allKeys.length ? { sf: allKeys[0].sf, minor: allKeys[0].minor } : null,
  };
}

export { DRUM_CHANNEL, sanitizeText, DEFAULT_LIMITS };
