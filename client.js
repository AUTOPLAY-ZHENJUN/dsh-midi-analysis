/**
 * DSH Client 入口（浏览器端）：左侧栏「MIDI 分析」入口 + 它打开的主面板分析台。
 *
 * - 构建产物是仓库根目录的 client.js（由 scripts/build-client.mjs 把本文件与
 *   lib/ 引擎内联生成）；运行时不依赖任何第三方包，只从浏览器模块表取 React。
 * - 只有在 Host 端启用本插件时 DSH 才会加载这个 Client 模块；禁用即移除侧栏入口。
 * - 分析在浏览器本地完成：文件经 <input type=file> / 拖放读入为 ArrayBuffer，
 *   用内联的同一套纯 JS 引擎（lib/analyze.js + lib/report.js）计算并渲染。
 *   页面不上传文件、不调用网络。
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-midi-analysis',
  factory(require) {
    /* ===== 以下由 scripts/build-client.mjs 自动生成（来自 lib/），请勿手改 ===== */
const __midiEngine = (() => {
  const __modules = Object.create(null);
  // ---- lib/errors.js ----
  __modules["errors.js"] = function (__exports, __require) {
    'use strict';
    /** Error types shared by parser and analyzer. */

    class MidiError extends Error {
      /**
       * @param {string} code stable machine code, e.g. E_HEADER
       * @param {string} message human-readable (Chinese) message
       */
      constructor(code, message) {
        super(message);
        this.name = 'MidiError';
        this.code = code;
      }
    }

    class ArgError extends Error {
      constructor(message) {
        super(message);
        this.name = 'ArgError';
        this.code = 'E_ARGS';
      }
    }

    __exports["MidiError"] = MidiError; __exports["ArgError"] = ArgError;
  };
  // ---- lib/bytes.js ----
  __modules["bytes.js"] = function (__exports, __require) {
    'use strict';
    /**
     * 与运行环境无关的字节工具：同一套分析引擎既跑在 Node（Host 工具），
     * 也跑在浏览器（侧栏分析台），所以这里不依赖 Node 的 Buffer 全局。
     */

    /**
     * 把 ArrayBuffer / 任意 TypedArray / 数字数组归一成 Uint8Array 视图（零拷贝优先）。
     * @param {ArrayBuffer|ArrayBufferView|ArrayLike<number>} input
     * @returns {Uint8Array}
     */
    function toBytes(input) {
      if (input instanceof Uint8Array) return input;
      if (input instanceof ArrayBuffer) return new Uint8Array(input);
      if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
      return Uint8Array.from(input);
    }

    /**
     * 取 [start, end) 区间的 Latin-1 字符串（等价于 Buffer#toString('latin1', start, end)）。
     * @param {Uint8Array} bytes
     * @param {number} [start=0]
     * @param {number} [end=bytes.length]
     * @returns {string}
     */
    function latin1(bytes, start = 0, end = bytes.length) {
      let out = '';
      for (let i = start; i < end; i++) out += String.fromCharCode(bytes[i]);
      return out;
    }

    __exports["toBytes"] = toBytes; __exports["latin1"] = latin1;
  };
  // ---- lib/smf.js ----
  __modules["smf.js"] = function (__exports, __require) {
    'use strict';
    /**
     * Standard MIDI File parser (SMF format 0/1/2) — pure JS, no dependencies.
     *
     * Tolerant on purpose: malformed or truncated files produce warnings and
     * whatever notes could be recovered, instead of throwing away everything.
     * Fatal problems (not a MIDI file, zero time division, size ceilings) throw
     * MidiError with a stable code.
     */
    const { MidiError } = __require("errors.js");
    const { toBytes, latin1 } = __require("bytes.js");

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
    function readVlq(buf, pos, end) {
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
    function decodeText(bytes) {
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
    function parseSmf(input, limitOverrides = {}) {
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
    function buildTiming(parsed) {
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

    __exports["DRUM_CHANNEL"] = DRUM_CHANNEL; __exports["sanitizeText"] = sanitizeText; __exports["DEFAULT_LIMITS"] = DEFAULT_LIMITS;

    __exports["readVlq"] = readVlq; __exports["decodeText"] = decodeText; __exports["parseSmf"] = parseSmf; __exports["buildTiming"] = buildTiming;
  };
  // ---- lib/theory.js ----
  __modules["theory.js"] = function (__exports, __require) {
    'use strict';
    /** Music-theory primitives: names, scales, key profiles, chords, roman numerals. */

    const PC_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
    const PC_NAMES_FLAT = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
    const MAJOR_SCALE = [0, 2, 4, 5, 7, 9, 11];
    const MINOR_SCALE = [0, 2, 3, 5, 7, 8, 10]; // natural minor

    const mod12 = (x) => ((x % 12) + 12) % 12;
    const pcName = (pc) => PC_NAMES[mod12(pc)];
    const midiName = (m) => `${PC_NAMES[mod12(m)]}${Math.floor(m / 12) - 1}`;

    /** Krumhansl-Kessler key profiles (tonic = index 0). */
    const KK_MAJOR = [6.35, 2.23, 3.48, 2.23, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
    const KK_MINOR = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

    const clamp = (x, lo = 0, hi = 1) => (x < lo ? lo : x > hi ? hi : x);
    const round3 = (x) => Math.round(x * 1000) / 1000;
    const round4 = (x) => Math.round(x * 10000) / 10000;

    function mean(arr) {
      if (!arr.length) return 0;
      let s = 0;
      for (const x of arr) s += x;
      return s / arr.length;
    }

    function std(arr) {
      if (arr.length < 2) return 0;
      const m = mean(arr);
      let s = 0;
      for (const x of arr) s += (x - m) * (x - m);
      return Math.sqrt(s / (arr.length - 1));
    }

    function median(arr) {
      if (!arr.length) return 0;
      const a = [...arr].sort((x, y) => x - y);
      const mid = a.length >> 1;
      return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
    }

    function percentile(arr, p) {
      if (!arr.length) return 0;
      const a = [...arr].sort((x, y) => x - y);
      const idx = clamp((a.length - 1) * p, 0, a.length - 1);
      const lo = Math.floor(idx), hi = Math.ceil(idx);
      if (lo === hi) return a[lo];
      return a[lo] + (a[hi] - a[lo]) * (idx - lo);
    }

    /** Pearson correlation between two equal-length numeric arrays. */
    function pearson(a, b) {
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

    function modeScale(mode) {
      return mode === 'minor' ? MINOR_SCALE : MAJOR_SCALE;
    }

    function pcSetTemplate(root, template) {
      return template.pcs.map((i) => mod12(root + i));
    }

    /** Chord templates: intervals from root, display suffix, quality class. */
    const CHORD_TEMPLATES = [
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
    const CHORD_TEMPLATE_BY_ID = Object.fromEntries(CHORD_TEMPLATES.map((t) => [t.id, t]));

    /**
     * Chord-defining intervals ("guide tones") that must actually carry weight for a
     * template to be claimed: the third (or suspended tone) and, for seventh chords,
     * the seventh. Fifths may be omitted in ordinary voicings, so they are not listed
     * here except where they define the quality (dim/aug/5). A sonority without a
     * third is an ambiguous power chord, not a definite maj7 / mMaj7 / dom7.
     */
    const CHORD_ESSENTIALS = {
      maj: [0, 4], min: [0, 3], dim: [0, 3, 6], aug: [0, 4, 8],
      sus2: [0, 2, 7], sus4: [0, 5, 7], '5': [0, 7],
      dom7: [0, 4, 10], maj7: [0, 4, 11], min7: [0, 3, 10],
      m7b5: [0, 3, 6, 10], dim7: [0, 3, 9], mMaj7: [0, 3, 11],
      aug7: [0, 4, 8, 10], '7sus4': [0, 5, 10],
    };

    function chordSymbol(root, template) {
      return `${pcName(root)}${template.suffix}`;
    }

    /** Is this chord (root + template pitch classes) fully diatonic to tonic/mode? Natural minor plus the harmonic-minor raised 7th count as diatonic. */
    function isDiatonicChord(root, template, tonic, mode) {
      const scale = new Set(modeScale(mode).map((i) => mod12(tonic + i)));
      if (mode === 'minor') scale.add(mod12(tonic + 11)); // leading tone: harmonic-minor V and vii° are native, not "borrowed"
      if (!scale.has(mod12(root))) return false;
      return template.pcs.every((i) => scale.has(mod12(root + i)));
    }

    /** Diatonic root set for tonic/mode. */
    function diatonicRoots(tonic, mode) {
      return new Set(modeScale(mode).map((i) => mod12(tonic + i)));
    }

    /**
     * Roman numeral for a chord relative to key.
     * @param {number} root pitch class 0..11
     * @param {object} template CHORD_TEMPLATES entry
     * @param {{tonic:number, mode:'major'|'minor'}} key
     */
    function romanNumeral(root, template, key) {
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
    function keySignatureName(sf, minor) {
      // sf: number of sharps (positive) or flats (negative), -7..7
      const majorTonics = { '-7': 'Cb', '-6': 'Gb', '-5': 'Db', '-4': 'Ab', '-3': 'Eb', '-2': 'Bb', '-1': 'F', 0: 'C', 1: 'G', 2: 'D', 3: 'A', 4: 'E', 5: 'B', 6: 'F#', 7: 'C#' };
      const minorTonics = { '-7': 'Ab', '-6': 'Eb', '-5': 'Bb', '-4': 'F', '-3': 'C', '-2': 'G', '-1': 'D', 0: 'A', 1: 'E', 2: 'B', 3: 'F#', 4: 'C#', 5: 'G#', 6: 'D#', 7: 'A#' };
      const table = minor ? minorTonics : majorTonics;
      const name = table[sf];
      return name ? `${name} ${minor ? 'minor' : 'major'}` : null;
    }

    /** Convert key-signature name back to {tonic, mode} (for comparing with declared key). */
    function keySignatureToKey(sf, minor) {
      if (!Number.isFinite(sf) || sf < -7 || sf > 7) return null;
      // Each sharp adds a fifth: major tonic pc = sf * 7 mod 12 (e.g. 1 → G=7, -1 → F=5).
      const majorTonic = mod12(sf * 7);
      // The relative minor sits a minor sixth above (or a minor third below) its relative major.
      const tonic = minor ? mod12(majorTonic - 3) : majorTonic;
      return { tonic, mode: minor ? 'minor' : 'major' };
    }

    /** Human-readable count of sharps/flats for a MIDI key signature (sf, -7..7). */
    function keySignatureAccidentals(sf) {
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
    function keySignatureRelation(declared, detected) {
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
    function detectKeyFromHistogram(hist, opts = {}) {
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
    function pitchClassHistogram(notes, weightFn) {
      const hist = new Array(12).fill(0);
      for (const n of notes) {
        const w = weightFn ? weightFn(n) : Math.max(0.01, n.durBeats ?? 0.01);
        hist[mod12(n.pitch)] += w;
      }
      return hist;
    }

    __exports["mean"] = mean; __exports["std"] = std; __exports["median"] = median; __exports["percentile"] = percentile; __exports["pearson"] = pearson; __exports["modeScale"] = modeScale; __exports["pcSetTemplate"] = pcSetTemplate; __exports["chordSymbol"] = chordSymbol; __exports["isDiatonicChord"] = isDiatonicChord; __exports["diatonicRoots"] = diatonicRoots; __exports["romanNumeral"] = romanNumeral; __exports["keySignatureName"] = keySignatureName; __exports["keySignatureToKey"] = keySignatureToKey; __exports["keySignatureAccidentals"] = keySignatureAccidentals; __exports["keySignatureRelation"] = keySignatureRelation; __exports["detectKeyFromHistogram"] = detectKeyFromHistogram; __exports["pitchClassHistogram"] = pitchClassHistogram; __exports["PC_NAMES"] = PC_NAMES; __exports["PC_NAMES_FLAT"] = PC_NAMES_FLAT; __exports["MAJOR_SCALE"] = MAJOR_SCALE; __exports["MINOR_SCALE"] = MINOR_SCALE; __exports["mod12"] = mod12; __exports["pcName"] = pcName; __exports["midiName"] = midiName; __exports["KK_MAJOR"] = KK_MAJOR; __exports["KK_MINOR"] = KK_MINOR; __exports["clamp"] = clamp; __exports["round3"] = round3; __exports["round4"] = round4; __exports["CHORD_TEMPLATES"] = CHORD_TEMPLATES; __exports["CHORD_TEMPLATE_BY_ID"] = CHORD_TEMPLATE_BY_ID; __exports["CHORD_ESSENTIALS"] = CHORD_ESSENTIALS;
  };
  // ---- lib/harmony.js ----
  __modules["harmony.js"] = function (__exports, __require) {
    'use strict';
    /**
     * Harmony analysis: beat-grid pitch-class weights, chord segmentation,
     * roman numerals, cadences, secondary dominants, borrowing, pedal points,
     * progression loops, bass relation and arpeggiated texture.
     */
    const { PC_NAMES, mod12, pcName, round3, round4, CHORD_TEMPLATES, CHORD_TEMPLATE_BY_ID, CHORD_ESSENTIALS, chordSymbol, romanNumeral, isDiatonicChord, diatonicRoots, modeScale } = __require("theory.js");

    /** A chord tone counts as sounding only above this share of the slot's total weight. */
    const TONE_PRESENT_RATIO = 0.06;
    /** Chromatic-function labels need a sonority that lasts at least this many beats… */
    const CHROMATIC_MIN_BEATS = 1;
    /** …and fits its template at least this well (segment confidence, 0..1). */
    const CHROMATIC_MIN_CONFIDENCE = 0.55;

    /**
     * Build the beat grid with active notes, pitch-class weights and a chord guess
     * for every beat slot. This is also the data source for the key finder's bass
     * histogram, the bass-line statistics, and the arpeggio detector.
     */
    function buildSlotData(ctx) {
      const { timing, nonDrums } = ctx;
      const ppq = timing.ppq;
      const slots = [];
      let ptr = 0;
      let active = [];
      const sorted = nonDrums; // already sorted by startTick
      let index = 0;

      for (const bar of timing.bars) {
        const lenTicks = bar.endTick - bar.startTick;
        if (lenTicks <= 1e-9) continue;
        const nSlots = Math.max(1, Math.ceil(lenTicks / ppq - 1e-6));
        for (let j = 0; j < nSlots; j++) {
          const slotStart = bar.startTick + j * ppq;
          const slotEnd = Math.min(slotStart + ppq, bar.endTick);
          if (slotEnd <= slotStart + 1e-9) break;
          while (ptr < sorted.length && sorted[ptr].startTick < slotEnd - 1e-9) {
            if (sorted[ptr].endTick > slotStart + 1e-9) active.push(sorted[ptr]);
            ptr++;
          }
          active = active.filter((n) => n.endTick > slotStart + 1e-9);
          const weights = new Float64Array(12);
          let totalW = 0;
          let bass = null;
          const onsetRounds = new Set();
          let minOnset = Infinity, maxOnset = -Infinity;
          for (const n of active) {
            const overlap = Math.min(n.endTick, slotEnd) - Math.max(n.startTick, slotStart);
            if (overlap <= 1e-9) continue;
            const wb = overlap / ppq;
            weights[mod12(n.pitch)] += wb;
            totalW += wb;
            if (!bass || n.pitch < bass.pitch || (n.pitch === bass.pitch && overlap > bass.overlap)) bass = { pitch: n.pitch, overlap };
            onsetRounds.add(Math.round(n.startTick));
            if (n.startTick < minOnset) minOnset = n.startTick;
            if (n.startTick > maxOnset) maxOnset = n.startTick;
          }
          let pcs = 0;
          for (let i = 0; i < 12; i++) if (weights[i] > 0) pcs++;
          const bassPc = bass ? mod12(bass.pitch) : null;
          const chord = detectChord(weights, totalW, bassPc);
          slots.push({
            i: index++,
            bar: bar.i,
            beat: j + 1,
            startTick: slotStart,
            endTick: slotEnd,
            beats: (slotEnd - slotStart) / ppq,
            weights,
            totalW,
            bassPc,
            bassPitch: bass ? bass.pitch : null,
            pcs,
            distinctOnsets: onsetRounds.size,
            onsetSpread: onsetRounds.size > 1 ? maxOnset - minOnset : 0,
            chord: chord ? {
              root: chord.root,
              templateId: chord.tpl.id,
              name: chordName(chord.root, chord.tpl, bassPc),
              symbol: chordSymbol(chord.root, chord.tpl),
              score: round4(chord.score),
            } : null,
          });
        }
      }
      ctx.slotData = slots;
      ctx.slotByBar = new Map();
      for (const s of slots) {
        if (!ctx.slotByBar.has(s.bar)) ctx.slotByBar.set(s.bar, []);
        ctx.slotByBar.get(s.bar).push(s);
      }
      return slots;
    }

    function chordName(root, tpl, bassPc) {
      const tones = tpl.pcs.map((iv) => mod12(root + iv));
      let s = chordSymbol(root, tpl);
      if (bassPc != null && bassPc !== root && tones.includes(bassPc)) s += `/${PC_NAMES[bassPc]}`;
      return s;
    }

    /**
     * Score all (root × template) candidates and return the best one.
     * Heuristic, not a trained model: coverage − outside-weight penalty − missing-tone
     * penalty + bass/root bonus − a tiny complexity cost.
     */
    function detectChord(pcWeights, totalW, bassPc) {
      if (!(totalW >= 0.25)) return null;
      let best = null;
      for (const tpl of CHORD_TEMPLATES) {
        // Guide tones other than the root (third / suspended tone / seventh) must be present.
        const guideTones = (CHORD_ESSENTIALS[tpl.id] || tpl.pcs).filter((iv) => iv !== 0);
        for (let root = 0; root < 12; root++) {
          // The root normally sounds; rootless voicings are reported as N.C. rather than guessed wildly.
          if (pcWeights[root] < totalW * 0.04) continue;
          // Without this gate a sus2/5 sonority (F#–C#–E#) could be reported as F#maj7:
          // the missing third was only lightly penalised, and the maj7 template won because
          // it covered the observed tones. A chord is not named after tones it never sounded.
          if (!guideTones.every((iv) => pcWeights[mod12(root + iv)] >= totalW * TONE_PRESENT_RATIO)) continue;
          let inside = 0, missing = 0;
          for (const iv of tpl.pcs) {
            const pc = mod12(root + iv);
            inside += pcWeights[pc];
            if (pcWeights[pc] < totalW * TONE_PRESENT_RATIO) missing++;
          }
          const outside = Math.max(0, totalW - inside);
          let score = inside / totalW - 0.6 * (outside / totalW) - 0.1 * (missing / tpl.pcs.length);
          if (bassPc != null) {
            const tones = tpl.pcs.map((iv) => mod12(root + iv));
            if (tones.includes(bassPc)) score += 0.05;
            if (bassPc === root) score += 0.08;
          }
          score -= 0.02 * (tpl.pcs.length - 3);
          if (tpl.id === 'sus2' || tpl.id === 'sus4') score -= 0.02;
          if (!best || score > best.score + 1e-9) best = { root, tpl, score };
        }
      }
      if (!best || best.score < 0.5) return null;
      return best;
    }

    /** Degree name as used for a secondary dominant's target (I, ii, iii, …). */
    function targetRoman(target, key) {
      const scale = modeScale(key.mode);
      const pc = mod12(target - key.tonic);
      const idx = scale.indexOf(pc);
      if (idx < 0) return '';
      const upper = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII'];
      let lower = false;
      if (key.mode === 'major') lower = [1, 2, 5].includes(idx) || idx === 6;
      else lower = [0, 1, 3, 4].includes(idx);
      return lower ? upper[idx].toLowerCase() : upper[idx];
    }

    function slotKey(slot) { return `${slot.bar}:${slot.beat}`; }

    /** Analyze harmony from ctx.slotData. Requires ctx.key. */
    function analyzeHarmony(ctx) {
      const slots = ctx.slotData;
      const key = ctx.key;
      const segs = [];
      let cur = null;
      for (const s of slots) {
        if (!s.chord) { cur = null; continue; }
        if (cur && cur.endSlot === s.i - 1 && cur.root === s.chord.root && cur.templateId === s.chord.templateId) {
          cur.endSlot = s.i;
          cur.endBar = s.bar;
          cur.endBeat = s.beat + (s.beats >= 0.999 ? 1 : s.beats);
          cur.durationBeats += s.beats;
          cur.scoreSum += s.chord.score;
          cur.scoreN++;
          if (s.bassPc === s.chord.root) cur.rootPositionBeats += s.beats;
          continue;
        }
        cur = {
          startSlot: s.i,
          endSlot: s.i,
          startBar: s.bar,
          startBeat: s.beat,
          endBar: s.bar,
          endBeat: s.beat + 1,
          durationBeats: s.beats,
          root: s.chord.root,
          templateId: s.chord.templateId,
          symbol: s.chord.symbol,
          name: s.chord.name,
          scoreSum: s.chord.score,
          scoreN: 1,
          rootPositionBeats: s.bassPc === s.chord.root ? s.beats : 0,
        };
        segs.push(cur);
      }
      const templateOf = (id) => CHORD_TEMPLATE_BY_ID[id];
      const segments = [];
      for (const sg of segs) {
        const tpl = templateOf(sg.templateId);
        const roman = romanNumeral(sg.root, tpl, key);
        const bassPc = latestBassOf(slots, sg.endSlot);
        const tones = tpl.pcs.map((iv) => mod12(sg.root + iv));
        const name = chordName(sg.root, tpl, bassPc);
        segments.push({
          startBar: sg.startBar,
          startBeat: round3(sg.startBeat),
          endBar: sg.endBar,
          durationBeats: round3(sg.durationBeats),
          name,
          symbol: sg.symbol,
          root: sg.root,
          templateId: sg.templateId,
          roman,
          bassPc,
          bassInChord: bassPc != null && tones.includes(bassPc),
          // 模板拟合分可因根音/低音加成略超 1，置信度统一收敛到 [0, 1]
          confidence: round3(Math.min(1, sg.scoreSum / sg.scoreN)),
          rootPositionRatio: sg.durationBeats > 0 ? sg.rootPositionBeats / sg.durationBeats : 0,
          // internal bookkeeping used below; stripped from output
          _startSlot: sg.startSlot,
          _endSlot: sg.endSlot,
        });
      }

      // ---- harmonic rhythm ----
      const perBar = new Map();
      for (const seg of segments) perBar.set(seg.startBar, (perBar.get(seg.startBar) || 0) + 1);
      const barsWithChords = [...perBar.values()];
      const avgChangesPerBar = barsWithChords.length ? barsWithChords.reduce((a, b) => a + b, 0) / ctx.timing.bars.length : 0;
      const harmonicRhythm = {
        averageChordChangesPerBar: round3(avgChangesPerBar),
        label: avgChangesPerBar >= 3 ? 'fast (≥3 per bar)' : avgChangesPerBar >= 1.5 ? 'moderate (1.5–3 per bar)' : avgChangesPerBar >= 0.9 ? 'one per bar' : 'slow (≤1 per bar)',
        chordsPerBar: Object.fromEntries([...perBar.entries()].slice(0, 400)),
      };

      // ---- cadences ----
      const phraseEndBars = ctx.melodyPhraseEndBars || new Set();
      const cadences = [];
      const domPc = mod12(key.tonic + 7);
      const isDominant = (seg) => seg.root === domPc && ['maj', 'dom7'].includes(seg.templateId);
      for (let i = 0; i < segments.length; i++) {
        const a = segments[i];
        const b = segments[i + 1];
        const adjacent = b && b._startSlot === a._endSlot + 1;
        if (b && adjacent) {
          if (isDominant(a) && b.root === key.tonic) {
            // Root position means the tonic chord's bass is its own root; anything else is an inversion.
            const inv = b.bassPc !== b.root;
            cadences.push({
              type: inv ? 'authentic-inverted' : 'authentic',
              label: inv ? '正格终止 V→I（转位/低音非主音）' : '正格终止 V→I（根音位置）',
              bars: [a.startBar, b.startBar], from: `${a.roman} (${a.name})`, to: `${b.roman} (${b.name})`,
              confidence: round3(Math.min(a.confidence, b.confidence)),
            });
          } else if (a.root === mod12(key.tonic + 5) && b.root === key.tonic && ['maj', 'maj7'].includes(a.templateId)) {
            cadences.push({
              type: 'plagal', label: '变格终止 IV→I', bars: [a.startBar, b.startBar],
              from: `${a.roman} (${a.name})`, to: `${b.roman} (${b.name})`, confidence: round3(Math.min(a.confidence, b.confidence)),
            });
          } else if (isDominant(a) && b.root === mod12(key.tonic + (key.mode === 'major' ? 9 : 8)) && ['min', 'min7'].includes(b.templateId)) {
            cadences.push({
              type: 'deceptive', label: '阻碍终止 V→vi/VI', bars: [a.startBar, b.startBar],
              from: `${a.roman} (${a.name})`, to: `${b.roman} (${b.name})`, confidence: round3(Math.min(a.confidence, b.confidence)),
            });
          }
        }
        // half cadence: phrase ends on the dominant and the harmony pauses or moves away from the tonic.
        // "At a bar end" is measured in beats of the actual (possibly non-4/4) bar, not its numerator.
        if (isDominant(a) && (!b || !adjacent || b.root !== key.tonic)) {
          const last = slots[a._endSlot];
          const lastBar = last ? ctx.timing.bars[Math.min(ctx.timing.bars.length - 1, last.bar - 1)] : null;
          const barLenBeats = lastBar ? (lastBar.endTick - lastBar.startTick) / ctx.timing.ppq : 4;
          const isAtBarEnd = !!last && last.beat + last.beats >= barLenBeats - 0.01;
          const phraseEnd = phraseEndBars.size > 0 ? phraseEndBars.has(a.endBar) : isAtBarEnd;
          if (phraseEnd) {
            cadences.push({
              type: 'half', label: '半终止（停在 V，乐句结束）', bars: [a.startBar, a.endBar],
              from: `${a.roman} (${a.name})`, to: b && b.startBar === a.endBar ? `${b.roman}` : '(停顿)', confidence: round3(a.confidence * 0.8),
            });
          }
        }
      }

      // ---- chromatic harmony labels ----
      const secondary = [];
      const borrowed = [];
      const diatonic = diatonicRoots(key.tonic, key.mode);
      // Diatonic pitch-class set, using the same convention as isDiatonicChord()
      // (the harmonic-minor leading tone is native to a minor key).
      const nativeSet = new Set(modeScale(key.mode).map((i) => mod12(key.tonic + i)));
      if (key.mode === 'minor') nativeSet.add(mod12(key.tonic + 11));
      const parallelMode = key.mode === 'major' ? 'minor' : 'major';
      const parallelSet = new Set(modeScale(parallelMode).map((i) => mod12(key.tonic + i)));
      // Does a pitch class actually sound (>= TONE_PRESENT_RATIO of a beat slot) anywhere in the segment?
      const toneSoundsInSegment = (seg, pc) => {
        for (let k = seg._startSlot; k <= seg._endSlot; k++) {
          const s = slots[k];
          if (s && s.totalW > 0 && s.weights[pc] >= s.totalW * TONE_PRESENT_RATIO) return true;
        }
        return false;
      };
      for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        const tpl = templateOf(seg.templateId);
        if (isDiatonicChord(seg.root, tpl, key.tonic, key.mode)) continue;
        // A single fleeting / low-confidence slot is not enough evidence for a functional label.
        if (!(seg.durationBeats >= CHROMATIC_MIN_BEATS - 1e-9) || !(seg.confidence >= CHROMATIC_MIN_CONFIDENCE)) continue;
        const next = segments[i + 1];
        // secondary dominant: only when it is actually followed by its target chord.
        // Claiming "V7/VII" for a chord that never resolves to VII (and is already spelled IV7)
        // is a contradictory double label; unresolved chromatic dominants stay unlabelled.
        if (['maj', 'dom7', 'aug7'].includes(seg.templateId)) {
          const target = mod12(seg.root + 5);
          if (target !== key.tonic && diatonic.has(target) && target !== seg.root) {
            const resolved = !!next && next._startSlot === seg._endSlot + 1 && next.root === target;
            if (resolved) {
              const tr = targetRoman(target, key);
              const domLabel = seg.templateId === 'dom7' ? 'V7' : seg.templateId === 'aug7' ? 'V+7' : 'V';
              secondary.push({
                bar: seg.startBar, chord: seg.name, roman: seg.roman,
                label: `${domLabel}/${tr} 副属和弦`,
                target, targetRoman: tr, resolved: true, next: next.name,
                confidence: 0.8,
              });
            }
          }
        }
        // borrowed from the parallel mode: the borrowed (non-native) tones must really sound,
        // not merely belong to the template's full pitch-class set on paper.
        const tones = tpl.pcs.map((iv) => mod12(seg.root + iv));
        const outsideTones = tones.filter((pc) => !nativeSet.has(pc));
        if (outsideTones.length && outsideTones.every((pc) => toneSoundsInSegment(seg, pc))
          && parallelSet.has(seg.root) && tones.every((pc) => parallelSet.has(pc))) {
          borrowed.push({
            bar: seg.startBar, chord: seg.name, roman: seg.roman,
            label: key.mode === 'major' ? '借用和弦（同主音小调/调式交替）' : '借用和弦（同主音大调）',
            confidence: 0.62,
          });
        }
        if (seg.templateId === 'dom7' && seg.root === mod12(key.tonic + 1) && next && next._startSlot === seg._endSlot + 1 && next.root === key.tonic) {
          borrowed.push({
            bar: seg.startBar, chord: seg.name, roman: seg.roman, label: '三全音替代 subV7→I', confidence: 0.78,
          });
        }
      }

      // ---- pedal points (bass stays, chords move) ----
      const pedalPoints = [];
      {
        let runStart = 0;
        for (let i = 1; i <= slots.length; i++) {
          const same = i < slots.length && slots[i].i === slots[i - 1].i + 1 && slots[i].bassPc === slots[runStart].bassPc && slots[i].bassPc != null;
          if (!same) {
            const run = slots.slice(runStart, i);
            const totalBeats = run.reduce((a, s) => a + s.beats, 0);
            if (totalBeats >= 8) {
              const roots = new Set(run.filter((s) => s.chord).map((s) => s.chord.root));
              if (roots.size >= 2) {
                pedalPoints.push({
                  bars: [run[0].bar, run[run.length - 1].bar], bass: pcName(run[0].bassPc), beats: round3(totalBeats),
                  chordRoots: [...roots].map(pcName), label: '持续音（低音保持，和声在上方变化）', confidence: 0.7,
                });
              } else if (roots.size === 1 && totalBeats >= 12) {
                pedalPoints.push({
                  bars: [run[0].bar, run[run.length - 1].bar], bass: pcName(run[0].bassPc), beats: round3(totalBeats),
                  chordRoots: [...roots].map(pcName), label: '静态持续低音/长音铺底（未观察到上方和声变化）', confidence: 0.45,
                });
              }
            }
            runStart = i;
          }
        }
      }

      // ---- repeated progressions (4-chord loops) ----
      const loops = [];
      {
        const plain = segments.map((s) => s.roman);
        const map = new Map();
        for (let i = 0; i + 4 <= plain.length; i++) {
          const pat = plain.slice(i, i + 4).join(' | ');
          if (!map.has(pat)) map.set(pat, []);
          map.get(pat).push({ bar: segments[i].startBar, slot: segments[i]._startSlot });
        }
        const found = [];
        for (const [pat, occ] of map) {
          // collapse overlapping occurrences sharing a start slot
          const uniq = [];
          const seen = new Set();
          for (const o of occ) { if (!seen.has(o.slot)) { seen.add(o.slot); uniq.push(o); } }
          if (uniq.length >= 2) found.push({ pattern: pat, count: uniq.length, bars: uniq.map((o) => o.bar).slice(0, 12) });
        }
        found.sort((a, b) => b.count - a.count);
        loops.push(...found.slice(0, 5));
      }

      // ---- bass statistics ----
      const bassStats = (() => {
        let chordSlots = 0, rootMatch = 0, chordTone = 0, bassSlots = 0, changes = 0, stepwise = 0;
        let prevPc = null;
        for (const s of slots) {
          if (s.chord) {
            chordSlots++;
            if (s.bassPc === s.chord.root) rootMatch++;
            const tpl = templateOf(s.chord.templateId);
            if (tpl.pcs.some((iv) => mod12(s.chord.root + iv) === s.bassPc)) chordTone++;
          }
          if (s.bassPc != null) {
            bassSlots++;
            if (prevPc != null && s.bassPc !== prevPc) {
              changes++;
              const d = Math.abs(s.bassPc - prevPc);
              const dist = Math.min(d, 12 - d);
              if (dist >= 1 && dist <= 2) stepwise++;
            }
            prevPc = s.bassPc;
          } else prevPc = null;
        }
        const changeRatio = bassSlots > 1 ? changes / (bassSlots - 1) : 0;
        const stepwiseRatio = changes ? stepwise / changes : 0;
        return {
          rootMatchRatio: chordSlots ? round3(rootMatch / chordSlots) : null,
          chordToneRatio: chordSlots ? round3(chordTone / chordSlots) : null,
          bassChangeRatio: round3(changeRatio),
          stepwiseMotionRatio: round3(stepwiseRatio),
          walkingBassLikely: changeRatio >= 0.55 && stepwiseRatio >= 0.5 && changes >= 8,
        };
      })();

      // ---- arpeggiated / broken-chord texture ----
      const arpeggio = (() => {
        let eligible = 0, arp = 0;
        for (const s of slots) {
          if (s.pcs < 3) continue;
          // all sounding pitch classes fit some triad/seventh template?
          let fits = false;
          for (const tpl of CHORD_TEMPLATES) {
            if (!['maj', 'min', 'dim', 'aug', 'sus2', 'sus4'].includes(tpl.id)) continue;
            for (let root = 0; root < 12 && !fits; root++) {
              const set = new Set(tpl.pcs.map((iv) => mod12(root + iv)));
              let ok = true;
              for (let pc = 0; pc < 12; pc++) if (s.weights[pc] > s.totalW * 0.02 && !set.has(pc)) { ok = false; break; }
              if (ok) fits = true;
            }
            if (fits) break;
          }
          if (!fits) continue;
          eligible++;
          const ppq = ctx.timing.ppq;
          if (s.distinctOnsets >= 3 && s.onsetSpread >= ppq / 8) arp++;
        }
        return { beatsWithChordTones: eligible, arpeggiatedBeats: arp, ratio: eligible ? round3(arp / eligible) : null };
      })();

      for (const seg of segments) { delete seg._startSlot; delete seg._endSlot; }

      return {
        segments: segments.slice(0, 2000),
        segmentCount: segments.length,
        truncatedSegments: segments.length > 2000,
        harmonicRhythm,
        cadences,
        secondaryDominants: secondary,
        borrowedChords: borrowed,
        pedalPoints,
        loops,
        bass: bassStats,
        arpeggio,
      };
    }

    function latestBassOf(slots, slotIndex) {
      const s = slots[slotIndex];
      return s ? s.bassPc : null;
    }

    __exports["buildSlotData"] = buildSlotData; __exports["detectChord"] = detectChord; __exports["analyzeHarmony"] = analyzeHarmony;
  };
  // ---- lib/key.js ----
  __modules["key.js"] = function (__exports, __require) {
    'use strict';
    /** Global key detection and a sliding-window key timeline (rough modulation hints). */
    const { pitchClassHistogram, detectKeyFromHistogram, keySignatureToKey, keySignatureName, keySignatureRelation, pcName, round3 } = __require("theory.js");

    function analyzeGlobalKey(ctx) {
      const { nonDrums, timing, slotData } = ctx;
      const hist = pitchClassHistogram(nonDrums);
      const bassHist = new Array(12).fill(0);
      for (const s of slotData) if (s.bassPc != null) bassHist[s.bassPc] += s.beats;
      const found = detectKeyFromHistogram(hist, { bassHist });
      const result = found ? { ...found } : null;
      let declared = null;
      if (timing.declaredKeySig) {
        const k = keySignatureToKey(timing.declaredKeySig.sf, timing.declaredKeySig.minor);
        if (k) {
          declared = {
            name: keySignatureName(timing.declaredKeySig.sf, timing.declaredKeySig.minor) || `${pcName(k.tonic)} ${k.mode}`,
            tonic: k.tonic, mode: k.mode,
            sharpsFlats: timing.declaredKeySig.sf,
          };
        }
      }
      ctx.key = result;
      ctx.keyHistogram = hist;
      // 'match' (same tonic+mode) / 'relative' (same key signature, e.g. declared A major
      // for a detected F# minor) / 'mismatch'. Only the last one is a real disagreement.
      const declaredRelation = result && declared ? keySignatureRelation(declared, result) : null;
      const declaredMismatch = declaredRelation === 'mismatch';
      return result ? {
        ...result,
        pitchClassHistogram: hist.map((v) => round3(v)),
        declared,
        declaredRelation,
        declaredMismatch,
      } : { name: null, declared, declaredRelation: null, declaredMismatch: false, reason: '没有任何非鼓音符，无法判定调性' };
    }

    /**
     * Sliding 4-bar windows (hop 2 bars) → raw key sequence → merged segments.
     * Only windows with a reasonably confident local key count (weak fits are
     * dropped, because a short window that merely lacks the tonic's leading tone
     * is easily read as the dominant key). A possible modulation must then differ
     * from the global key for at least two consecutive windows. Rough hints only.
     */
    function analyzeKeyTimeline(ctx) {
      const { nonDrums, timing, key } = ctx;
      const bars = timing.bars;
      const nBars = bars.length;
      const winBars = 4, hop = 2;
      // Per-window acceptance floor. Below this a window is treated as "no opinion":
      // e.g. a V–I window in C major (G/B/D + C/E/G, no F or F#) leans to G major by
      // raw correlation, but at ~0.3 confidence it is not evidence of a modulation.
      const WINDOW_MIN_CONFIDENCE = 0.6;
      const MODULATION_MIN_CONFIDENCE = 0.65;
      if (!key || nBars < winBars || nonDrums.length < 24) return { windows: [], segments: [], modulations: [], note: '曲目过短或音符过少，未做滑窗调性分析' };
      // bucket note onsets into bars once
      const byBar = Array.from({ length: nBars + 1 }, () => []);
      for (const n of nonDrums) byBar[Math.min(nBars, n.bar)].push(n);
      const raw = [];
      for (let s = 1; s + winBars - 1 <= nBars; s += hop) {
        const notes = [];
        for (let b = s; b < s + winBars; b++) for (const n of byBar[b]) notes.push(n);
        if (notes.length < 12) { raw.push({ fromBar: s, toBar: s + winBars - 1, key: null }); continue; }
        const hist = pitchClassHistogram(notes);
        const k = detectKeyFromHistogram(hist);
        raw.push(k && k.confidence >= WINDOW_MIN_CONFIDENCE ? { fromBar: s, toBar: s + winBars - 1, key: k } : { fromBar: s, toBar: s + winBars - 1, key: null });
      }
      // merge consecutive windows that carry the same key
      const segments = [];
      for (const w of raw) {
        if (!w.key) continue;
        const last = segments[segments.length - 1];
        if (last && last.name === w.key.name && w.fromBar === last._nextFromBar) {
          last.toBar = w.toBar;
          last._nextFromBar = w.fromBar + hop;
          last.confSum += w.key.confidence;
          last.windows++;
        } else {
          segments.push({ name: w.key.name, tonic: w.key.tonic, mode: w.key.mode, fromBar: w.fromBar, toBar: w.toBar, windows: 1, confSum: w.key.confidence, _nextFromBar: w.fromBar + hop });
        }
      }
      const outSegments = segments.map((sg) => ({
        bars: [sg.fromBar, sg.toBar], name: sg.name, windows: sg.windows,
        confidence: round3(sg.confSum / sg.windows),
        differsFromGlobal: !(sg.tonic === key.tonic && sg.mode === key.mode),
      }));
      const modulations = outSegments.filter((sg) => sg.differsFromGlobal && sg.windows >= 2 && sg.confidence >= MODULATION_MIN_CONFIDENCE);
      return {
        windows: raw.map((w) => ({ bars: [w.fromBar, w.toBar], key: w.key ? w.key.name : null, confidence: w.key ? w.key.confidence : null })),
        segments: outSegments,
        modulations,
        note: '滑窗（4 小节窗、2 小节步进）启发式结果，仅用于提示可能的转调位置；短时离调、模进、转位低音都可能造成假阳性',
      };
    }

    __exports["analyzeGlobalKey"] = analyzeGlobalKey; __exports["analyzeKeyTimeline"] = analyzeKeyTimeline;
  };
  // ---- lib/melody.js ----
  __modules["melody.js"] = function (__exports, __require) {
    'use strict';
    /**
     * Melody extraction: pick a monophonic-ish lead track when one clearly exists,
     * otherwise take the skyline (highest sounding pitch at each onset) across all
     * non-drum notes. Produces phrases, scale degrees, interval motifs and doubling
     * statistics. Everything here is heuristic; the report labels it as such.
     */
    const { mod12, pcName, midiName, round3, modeScale, mean } = __require("theory.js");

    /** Max-heap skyline over notes sorted by startTick; emits notes that are the highest at their onset. */
    function skyline(pool, ppq) {
      const sorted = [...pool].sort((a, b) => a.startTick - b.startTick || b.pitch - a.pitch);
      const heap = [];
      const better = (a, b) => a.pitch > b.pitch || (a.pitch === b.pitch && a.startTick > b.startTick);
      const push = (item) => {
        heap.push(item);
        let i = heap.length - 1;
        while (i > 0) {
          const p = (i - 1) >> 1;
          if (better(heap[i], heap[p])) { const t = heap[i]; heap[i] = heap[p]; heap[p] = t; i = p; } else break;
        }
      };
      const pop = () => {
        const top = heap[0];
        const last = heap.pop();
        if (heap.length) {
          heap[0] = last;
          let i = 0;
          for (;;) {
            const l = i * 2 + 1, r = l + 1;
            let m = i;
            if (l < heap.length && better(heap[l], heap[m])) m = l;
            if (r < heap.length && better(heap[r], heap[m])) m = r;
            if (m === i) break;
            const t = heap[i]; heap[i] = heap[m]; heap[m] = t; i = m;
          }
        }
        return top;
      };
      const out = [];
      let i = 0;
      while (i < sorted.length) {
        const t = sorted[i].startTick;
        while (i < sorted.length && sorted[i].startTick === t) {
          const n = sorted[i++];
          push({ pitch: n.pitch, endTick: n.endTick, startTick: t, velocity: n.velocity, src: n, track: n.track });
        }
        while (heap.length && heap[0].endTick <= t) pop();
        if (!heap.length) continue;
        const top = heap[0];
        if (top.startTick === t) out.push({ pitch: top.pitch, startTick: top.startTick, endTick: top.endTick, velocity: top.velocity, src: top.src, track: top.track });
      }
      // Clip overlapping picks into a single melodic line; merge overlaps of the same pitch.
      out.sort((a, b) => a.startTick - b.startTick || b.pitch - a.pitch);
      const line = [];
      for (const item of out) {
        if (line.length) {
          const prev = line[line.length - 1];
          if (item.startTick < prev.endTick) {
            if (item.pitch === prev.pitch) {
              if (item.endTick > prev.endTick) prev.endTick = item.endTick;
              continue;
            }
            prev.endTick = item.startTick;
            if (prev.endTick <= prev.startTick) line.pop();
          }
        }
        line.push({ ...item });
      }
      return line.filter((n) => n.endTick > n.startTick);
    }

    /** Scale degree label (1..7 with #/b) of a pitch relative to key; octave-agnostic. */
    function degreeLabel(pitch, key) {
      const scale = modeScale(key.mode);
      const rel = mod12(pitch - key.tonic);
      const idx = scale.indexOf(rel);
      if (idx >= 0) return String(idx + 1);
      let deg = 0;
      for (let i = 0; i < scale.length; i++) if (scale[i] < rel) deg = i;
      const diff = rel - scale[deg];
      // chromatic tone: 1 semitone above the lower scale degree = raised (#), 2 above = flat (b) of the upper degree
      if (diff === 1) return `#${deg + 1}`;
      if (diff === 2) return `b${deg + 2 > 7 ? 1 : deg + 2}`;
      return '?';
    }

    function contourShape(pitches) {
      if (pitches.length < 2) return 'single-note';
      let up = 0, down = 0, same = 0;
      for (let i = 1; i < pitches.length; i++) {
        if (pitches[i] > pitches[i - 1]) up++;
        else if (pitches[i] < pitches[i - 1]) down++;
        else same++;
      }
      const n = pitches.length - 1;
      const first = pitches[0], last = pitches[pitches.length - 1];
      let peak = 0, valley = 0;
      for (let i = 0; i < pitches.length; i++) { if (pitches[i] > pitches[peak]) peak = i; if (pitches[i] < pitches[valley]) valley = i; }
      const range = Math.max(...pitches) - Math.min(...pitches);
      if (range === 0) return 'static';
      if (up / n >= 0.6 && last > first) return 'ascending';
      if (down / n >= 0.6 && last < first) return 'descending';
      if (peak > 0 && peak < pitches.length - 1 && first < pitches[peak] && last < pitches[peak]) return 'arch';
      if (valley > 0 && valley < pitches.length - 1 && first > pitches[valley] && last > pitches[valley]) return 'valley';
      if (Math.abs(up - down) <= Math.max(2, n * 0.25)) return 'wavy';
      return last > first ? 'ascending-ish' : 'descending-ish';
    }

    /**
     * @returns {{result: object, fullLine: Array}} result is JSON-safe and bounded.
     */
    function analyzeMelody(ctx) {
      const { tracks, nonDrums, timing, key } = ctx;
      const ppq = timing.ppq;
      if (!nonDrums.length) return { result: null, fullLine: [] };

      const melodyTracks = tracks.filter((t) => t.role === 'melody' && t.nonDrumNotes.length > 0);
      let pool, source, sourceTrack = null, confidence;
      if (melodyTracks.length) {
        melodyTracks.sort((a, b) => b.stats.avgPitch - a.stats.avgPitch || b.nonDrumNotes.length - a.nonDrumNotes.length);
        const t = melodyTracks[0];
        pool = t.nonDrumNotes;
        source = 'track';
        sourceTrack = t.index;
        confidence = melodyTracks.length > 1 ? 0.6 : 0.72;
      } else {
        pool = nonDrums;
        source = 'skyline';
        confidence = 0.42;
      }
      const rawLine = skyline(pool, ppq);
      if (!rawLine.length) return { result: null, fullLine: [] };

      const line = rawLine.map((n) => {
        const pos = timing.tickToBarPos(n.startTick);
        const endPos = timing.tickToBarPos(Math.max(n.startTick, n.endTick - 1e-6));
        return {
          startTick: n.startTick, endTick: n.endTick, pitch: n.pitch,
          durBeats: (n.endTick - n.startTick) / ppq,
          velocity: n.velocity, track: n.track,
          bar: pos.bar, beat: round3(pos.beat), endBar: endPos.bar,
          name: midiName(n.pitch), degree: degreeLabel(n.pitch, key),
        };
      });

      // ---- phrases: split on rests ≥ 1 beat, or after 8 bars of unbroken melody ----
      const phrasesFull = [];
      let cur = null;
      for (const n of line) {
        if (cur) {
          const gap = n.startTick - cur.notes[cur.notes.length - 1].endTick;
          if (gap >= ppq * 1.0 - 1e-9 || n.bar - cur.startBar >= 8) {
            phrasesFull.push(cur);
            cur = null;
          }
        }
        if (!cur) cur = { notes: [], startBar: n.bar, endBar: n.bar };
        cur.notes.push(n);
        cur.endBar = n.bar;
      }
      if (cur) phrasesFull.push(cur);

      const MAX_PHRASES = 300;
      const MAX_PHRASE_NOTES = 48;
      const phrases = phrasesFull.slice(0, MAX_PHRASES).map((p, i) => {
        const pitches = p.notes.map((n) => n.pitch);
        return {
          index: i + 1,
          bars: [p.startBar, p.endBar],
          noteCount: p.notes.length,
          truncated: p.notes.length > MAX_PHRASE_NOTES,
          contour: contourShape(pitches),
          low: midiName(Math.min(...pitches)), high: midiName(Math.max(...pitches)),
          notes: p.notes.slice(0, MAX_PHRASE_NOTES).map((n) => ({
            bar: n.bar, beat: n.beat, pitch: n.pitch, name: n.name, degree: n.degree, durBeats: round3(n.durBeats), vel: n.velocity,
          })),
        };
      });

      // ---- repeated interval motifs ----
      // 4-note shapes are the primary signal. Mixing 4- and 5-note grams at once mostly
      // duplicates the same run with one extra note, so shorter/longer shapes are only
      // tried when no 4-note shape repeats.
      const collectMotifs = (k) => {
        const map = new Map();
        for (let i = 0; i + k <= line.length; i++) {
          const iv = [];
          for (let j = 1; j < k; j++) iv.push(line[i + j].pitch - line[i + j - 1].pitch);
          if (iv.every((x) => x === 0)) continue; // trivial repeated-pitch run
          if (iv.some((x) => Math.abs(x) > 14)) continue; // ignore wild jumps as motif material
          const keyStr = iv.join(',');
          if (!map.has(keyStr)) map.set(keyStr, { iv, occ: [] });
          map.get(keyStr).occ.push({ bar: line[i].bar, beat: line[i].beat });
        }
        const found = [];
        for (const { iv, occ } of map.values()) {
          if (occ.length >= 2) found.push({ noteCount: k, intervals: iv, count: occ.length, occurrences: occ.slice(0, 10) });
        }
        return found;
      };
      let motifs = collectMotifs(4);
      if (!motifs.length) motifs = collectMotifs(3);
      if (!motifs.length) motifs = collectMotifs(5);
      motifs.sort((a, b) => b.count * b.noteCount - a.count * a.noteCount || b.count - a.count || b.noteCount - a.noteCount);
      const topMotifs = motifs.slice(0, 5);

      // ---- degree histogram ----
      const degreeHist = {};
      for (const n of line) degreeHist[n.degree] = (degreeHist[n.degree] || 0) + 1;

      // ---- intervals summary ----
      const intervals = [];
      for (let i = 1; i < line.length; i++) intervals.push(line[i].pitch - line[i - 1].pitch);
      const leaps = intervals.filter((x) => Math.abs(x) > 2).length;
      const stepwise = intervals.filter((x) => x !== 0 && Math.abs(x) <= 2).length;
      const repeated = intervals.filter((x) => x === 0).length;
      const pitches = line.map((n) => n.pitch);

      const result = {
        source,
        sourceTrack,
        confidence,
        heuristicNote: '旋律提取为启发式：优先选择单声部特征最明显的轨道，否则取各起音时刻的最高音（skyline）；复调复杂时可能只抓到最高声部或和声冠音',
        noteCount: line.length,
        truncated: line.length > 2000,
        range: { low: midiName(Math.min(...pitches)), high: midiName(Math.max(...pitches)), lowMidi: Math.min(...pitches), highMidi: Math.max(...pitches), semitones: Math.max(...pitches) - Math.min(...pitches) },
        avgPitch: round3(mean(pitches)),
        phrases,
        phraseCount: phrasesFull.length,
        phrasesTruncated: phrasesFull.length > MAX_PHRASES,
        intervalStats: {
          meanSemitones: round3(mean(intervals)),
          stepwiseRatio: intervals.length ? round3(stepwise / intervals.length) : 0,
          repeatedRatio: intervals.length ? round3(repeated / intervals.length) : 0,
          leapRatio: intervals.length ? round3(leaps / intervals.length) : 0,
          largestLeapSemitones: intervals.length ? Math.max(...intervals.map(Math.abs)) : 0,
        },
        degreeHistogram: degreeHist,
        motifs: topMotifs,
        line: line.slice(0, 2000).map((n) => ({ bar: n.bar, beat: n.beat, pitch: n.pitch, name: n.name, degree: n.degree, durBeats: round3(n.durBeats) })),
      };
      return { result, fullLine: line };
    }

    /** Cross-track unison / octave doubling of melody notes (onset tolerance ≈ 1/12 beat). */
    function analyzeDoubling(ctx, line) {
      if (!line.length) return [];
      const tol = Math.max(1, ctx.timing.ppq / 12);
      const index = new Map();
      const others = ctx.nonDrums;
      for (const n of others) {
        const b = Math.round(n.startTick / tol);
        for (const pitch of [n.pitch, n.pitch + 12, n.pitch - 12]) {
          const k = `${pitch}:${b}`;
          if (!index.has(k)) index.set(k, []);
          index.get(k).push(n);
        }
      }
      // Exclude the melody material itself: in 'track' mode every note of the source track,
      // in 'skyline' mode the very note that was picked (matched by track + pitch + onset).
      const trackMode = ctx.melodySource === 'track';
      const srcTrack = ctx.melodySourceTrack;
      const octave = new Map();
      const unison = new Map();
      let matchedOct = 0, matchedUni = 0;
      for (const m of line) {
        const b = Math.round(m.startTick / tol);
        let hitOct = false, hitUni = false;
        for (let db = -1; db <= 1 && !(hitOct && hitUni); db++) {
          for (const [pitch, type] of [[m.pitch + 12, 'oct'], [m.pitch - 12, 'oct'], [m.pitch, 'uni']]) {
            if (type === 'oct' && hitOct) continue;
            if (type === 'uni' && hitUni) continue;
            const list = index.get(`${pitch}:${b + db}`);
            if (!list) continue;
            for (const n of list) {
              if (trackMode ? n.track === srcTrack : (n.track === m.track && n.pitch === m.pitch && Math.abs(n.startTick - m.startTick) <= tol)) continue;
              if (Math.abs(n.startTick - m.startTick) > tol) continue;
              if (type === 'oct') {
                hitOct = true; matchedOct++;
                octave.set(n.track, (octave.get(n.track) || 0) + 1);
              } else {
                hitUni = true; matchedUni++;
                unison.set(n.track, (unison.get(n.track) || 0) + 1);
              }
              break;
            }
          }
        }
      }
      const out = [];
      const mk = (type, map, matched) => {
        for (const [track, count] of map) {
          if (count >= 3) out.push({ type, otherTrack: track, matchedMelodyNotes: matched, pairs: count, ratio: round3(count / line.length) });
        }
      };
      mk('octave', octave, matchedOct);
      mk('unison', unison, matchedUni);
      out.sort((a, b) => b.pairs - a.pairs);
      return out.slice(0, 20);
    }

    __exports["skyline"] = skyline; __exports["degreeLabel"] = degreeLabel; __exports["analyzeMelody"] = analyzeMelody; __exports["analyzeDoubling"] = analyzeDoubling;
  };
  // ---- lib/rhythm.js ----
  __modules["rhythm.js"] = function (__exports, __require) {
    'use strict';
    /** Rhythm, groove, texture, drums and dynamics measurements. */
    const { round3, mean, std, median, clamp } = __require("theory.js");

    const DRUM_GROUPS = {
      kick: [35, 36], snare: [38, 40], clap: [39], closedHat: [42, 44], openHat: [46],
      crash: [49, 52, 55, 57], ride: [51, 53, 59], tom: [41, 43, 45, 47, 48, 50],
    };

    function drumGroup(pitch) {
      for (const [g, list] of Object.entries(DRUM_GROUPS)) if (list.includes(pitch)) return g;
      return 'other';
    }

    /** Group note onsets into near-simultaneous clusters (tolerance in ticks). */
    function onsetClusters(notes, tol) {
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
    function polyphonyProfile(notes) {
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

    function analyzeRhythm(ctx) {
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

    __exports["onsetClusters"] = onsetClusters; __exports["polyphonyProfile"] = polyphonyProfile; __exports["analyzeRhythm"] = analyzeRhythm;
  };
  // ---- lib/form.js ----
  __modules["form.js"] = function (__exports, __require) {
    'use strict';
    /**
     * Form / structure hints: fixed-size phrase blocks compared by chroma + onset-density
     * similarity, labelled A/B/C by first appearance, then merged into sections.
     * This is a self-similarity heuristic — it proposes a structure to verify by ear,
     * it does not know what "verse" or "chorus" means.
     */
    const { mod12, round3 } = __require("theory.js");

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

    function analyzeForm(ctx) {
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

    __exports["analyzeForm"] = analyzeForm;
  };
  // ---- lib/diagnostics.js ----
  __modules["diagnostics.js"] = function (__exports, __require) {
    'use strict';
    /**
     * Data-quality diagnostics: surfaces everything that could make the musical
     * conclusions look more certain than they are (silence, sparse bars, quantisation
     * artefacts, truncation, parse warnings, empty tracks, drum-only material...).
     */
    const { round3, median } = __require("theory.js");

    function buildDiagnostics(ctx, parts) {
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

    __exports["buildDiagnostics"] = buildDiagnostics;
  };
  // ---- lib/findings.js ----
  __modules["findings.js"] = function (__exports, __require) {
    'use strict';
    /**
     * Turn the measurements into short, ranked, plain-language findings.
     * Every sentence is phrased as a tendency / clue where it is heuristic;
     * numbers quoted are real outputs of the analysis.
     */
    const { round3, keySignatureAccidentals } = __require("theory.js");

    const CADENCE_LABEL = {
      authentic: '正格终止 V→I（根位）',
      'authentic-inverted': '正格终止 V→I（转位）',
      plagal: '变格终止 IV→I',
      deceptive: '阻碍终止 V→vi/VI',
      half: '半终止（停在 V）',
    };

    function buildFindings(a) {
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

    __exports["buildFindings"] = buildFindings;
  };
  // ---- lib/analyze.js ----
  __modules["analyze.js"] = function (__exports, __require) {
    'use strict';
    /**
     * MIDI analysis orchestrator. Pure data-in / data-out: no fs, no host APIs.
     *
     *   import { analyzeMidi } from './lib/analyze.js';
     *   const analysis = analyzeMidi(buffer, { fileName: 'song.mid' });
     */
    const { parseSmf, buildTiming, DRUM_CHANNEL } = __require("smf.js");
    const { round3, mean, pcName, midiName, mod12, median } = __require("theory.js");
    const { buildSlotData, analyzeHarmony } = __require("harmony.js");
    const { analyzeGlobalKey, analyzeKeyTimeline } = __require("key.js");
    const { analyzeMelody, analyzeDoubling } = __require("melody.js");
    const { analyzeRhythm } = __require("rhythm.js");
    const { analyzeForm } = __require("form.js");
    const { buildDiagnostics } = __require("diagnostics.js");
    const { buildFindings } = __require("findings.js");

    const ANALYSIS_VERSION = '1.1.0';

    function annotate(notes, timing) {
      const ppq = timing.ppq;
      for (const n of notes) {
        n.durBeats = (n.endTick - n.startTick) / ppq;
        const pos = timing.tickToBarPos(n.startTick);
        n.bar = pos.bar;
        n.beat = pos.beat;
      }
    }

    /** Rough monophony measurement for a track from its own onset clusters. */
    function monophony(trackNotes, tol) {
      if (!trackNotes.length) return { monoShare: 0, maxSim: 0 };
      const sorted = [...trackNotes].sort((a, b) => a.startTick - b.startTick || b.pitch - a.pitch);
      const clusters = [];
      let cur = null;
      for (const n of sorted) {
        if (cur && n.startTick - cur.start <= tol) { cur.pitches.add(n.pitch); cur.start = Math.min(cur.start, n.startTick); }
        else { cur = { start: n.startTick, pitches: new Set([n.pitch]) }; clusters.push(cur); }
      }
      let mono = 0, maxSim = 0;
      for (const c of clusters) { if (c.pitches.size === 1) mono++; if (c.pitches.size > maxSim) maxSim = c.pitches.size; }
      return { monoShare: mono / clusters.length, maxSim };
    }

    function formatDuration(seconds) {
      if (!isFinite(seconds) || seconds < 0) return '0:00.0';
      const m = Math.floor(seconds / 60);
      const s = seconds - m * 60;
      return `${m}:${s.toFixed(1).padStart(4, '0')}`;
    }

    function analyzeMidi(input, options = {}) {
      const t0 = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
      const parsed = parseSmf(input, options.limits || {});
      const timing = buildTiming(parsed);
      const ppq = timing.ppq;

      // ---- per-track annotation & split ----
      const tracks = [];
      const nonDrums = [];
      const drums = [];
      for (const pt of parsed.tracks) {
        annotate(pt.notes, timing);
        pt.nonDrumNotes = pt.notes.filter((n) => n.channel !== DRUM_CHANNEL).sort((a, b) => a.startTick - b.startTick || b.pitch - a.pitch);
        pt.drumNotes = pt.notes.filter((n) => n.channel === DRUM_CHANNEL).sort((a, b) => a.startTick - b.startTick);
        nonDrums.push(...pt.nonDrumNotes);
        drums.push(...pt.drumNotes);
        tracks.push(pt);
      }
      nonDrums.sort((a, b) => a.startTick - b.startTick || b.pitch - a.pitch);
      drums.sort((a, b) => a.startTick - b.startTick || a.pitch - b.pitch);

      // ---- roles ----
      const tol = Math.max(1, ppq / 16);
      for (const t of tracks) {
        const nd = t.nonDrumNotes;
        t.stats = t.stats || {};
        t.stats.avgPitch = nd.length ? mean(nd.map((n) => n.pitch)) : 0;
        const mp = monophony(nd, tol);
        t.stats.monoShare = round3(mp.monoShare);
        t.stats.maxSimultaneous = mp.maxSim;
        if (!t.notes.length) t.role = 'empty';
        else if (!nd.length) t.role = 'drums';
        else if (t.stats.avgPitch < 52) t.role = 'bass';
        else if (mp.monoShare >= 0.8 && mp.maxSim <= 2 && t.stats.avgPitch >= 55) t.role = 'melody-candidate';
        else t.role = mp.maxSim >= 3 ? 'harmony' : 'mixed';
      }
      const cands = tracks.filter((t) => t.role === 'melody-candidate').sort((a, b) => b.stats.avgPitch - a.stats.avgPitch || b.nonDrumNotes.length - a.nonDrumNotes.length);
      if (cands.length) {
        cands[0].role = 'melody';
        for (let i = 1; i < cands.length; i++) cands[i].role = 'mixed';
      }

      const ctx = { parsed, timing, tracks, nonDrums, drums };

      // ---- key / harmony / melody ----
      ctx.slotData = nonDrums.length ? buildSlotData(ctx) : [];
      const keyResult = analyzeGlobalKey(ctx);
      const hasKey = !!(ctx.key && ctx.key.name);

      const melOut = nonDrums.length ? analyzeMelody(ctx) : { result: null, fullLine: [] };
      const melody = melOut.result;
      if (melody) {
        ctx.melodySource = melody.source;
        ctx.melodySourceTrack = melody.sourceTrack;
        ctx.melodyPhraseEndBars = new Set(melody.phrases.map((p) => p.bars[1]));
      }

      const harmony = hasKey ? analyzeHarmony(ctx) : null;
      ctx.harmony = harmony;
      const keyTimeline = analyzeKeyTimeline(ctx);
      const rhythm = analyzeRhythm(ctx);
      const doubling = melody ? analyzeDoubling(ctx, melOut.fullLine) : [];
      const form = analyzeForm(ctx);

      // ---- file meta ----
      const tempoSegments = timing.tempoSegments;
      const bpms = tempoSegments.map((s) => 60 / (s.usPerQuarter / 1e6));
      const initialBpm = round3(bpms[0] ?? 120);
      const bpmMin = round3(Math.min(...bpms));
      const bpmMax = round3(Math.max(...bpms));
      const timeSigList = timing.timeSigs.map((s) => ({ tick: s.tick, sig: `${s.numerator}/${s.denominator}`, numerator: s.numerator, denominator: s.denominator }));
      const file = {
        name: options.fileName || null,
        sizeBytes: input.length,
        format: parsed.format,
        declaredTracks: parsed.declaredTracks,
        actualTracks: tracks.length,
        ppq: parsed.smpte ? null : ppq,
        smpte: parsed.smpte,
        totalTicks: round3(timing.totalTicks),
        totalBeats: round3(timing.totalBeats),
        durationSeconds: round3(timing.durationSeconds),
        durationText: formatDuration(timing.durationSeconds),
        barCount: timing.bars.length,
        tempo: {
          initialBpm, bpmMin, bpmMax, tempoEventCount: timing.tempoList.length,
          constant: bpmMax - bpmMin < 0.5,
          signature: `${timeSigList[0].sig}${timeSigList.length > 1 ? `（另有 ${timeSigList.length - 1} 次拍号变化）` : ''}`,
          timeSignatures: timeSigList,
        },
        totalEvents: parsed.totalEvents,
        totalNotes: parsed.totalNotes,
        nonDrumNotes: nonDrums.length,
        drumNotes: drums.length,
        tracksWithNotes: tracks.filter((t) => t.notes.length > 0).length,
      };

      // ---- track summaries ----
      const trackSummaries = tracks.map((t) => {
        const nd = t.nonDrumNotes;
        const pitches = nd.map((n) => n.pitch);
        const vels = nd.map((n) => n.velocity);
        return {
          index: t.index + 1,
          name: t.name || '',
          role: t.role === 'melody-candidate' ? 'mixed' : t.role,
          notes: t.notes.length,
          nonDrumNotes: nd.length,
          drumNotes: t.drumNotes.length,
          channels: t.channels.map((c) => c + 1),
          programs: t.programs,
          pitchRange: nd.length ? { low: midiName(Math.min(...pitches)), high: midiName(Math.max(...pitches)), semitones: Math.max(...pitches) - Math.min(...pitches) } : null,
          avgPitch: nd.length ? round3(t.stats.avgPitch) : null,
          monophonyShare: nd.length ? t.stats.monoShare : null,
          maxSimultaneousPitches: nd.length ? t.stats.maxSimultaneous : null,
          velocityMean: nd.length ? round3(mean(vels)) : null,
          pitchBend: t.bend && t.bend.count ? { events: t.bend.count, min: t.bend.min, max: t.bend.max } : null,
          parseStats: { orphans: t.stats.orphans, dangling: t.stats.dangling, danglingSustain: t.stats.danglingSustain, badDataBytes: t.stats.badDataBytes, truncated: !!t.truncated, sawEndOfTrack: !!t.sawEndOfTrack },
        };
      });

      const truncatedWarnings = parsed.warnings.length > 30;
      const analysis = {
        tool: 'midi-analysis',
        version: ANALYSIS_VERSION,
        heuristicDisclaimer: '本报告全部为基于记谱数据的统计/启发式推断（不收听音频、不识别乐器音色、不读力度包络），调性、和弦、旋律、终止式、转调与段落均为线索而非事实，请结合听感核对。',
        file,
        key: keyResult,
        keyTimeline,
        harmony,
        melody,
        rhythm,
        doubling,
        form,
        tracks: trackSummaries,
        warnings: { count: parsed.warnings.length, items: parsed.warnings.slice(0, 30), truncated: truncatedWarnings },
        diagnostics: null,
        findings: [],
        analysisMs: 0,
      };
      analysis.diagnostics = buildDiagnostics(ctx, { key: keyResult, harmony, melody, rhythm, form });
      analysis.findings = buildFindings(analysis);
      const t1 = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
      analysis.analysisMs = Math.round(t1 - t0);
      return analysis;
    }



    __exports["default"] = analyzeMidi; __exports["formatDuration"] = formatDuration; __exports["analyzeMidi"] = analyzeMidi; __exports["ANALYSIS_VERSION"] = ANALYSIS_VERSION;
  };
  // ---- lib/report.js ----
  __modules["report.js"] = function (__exports, __require) {
    'use strict';
    /**
     * Chinese Markdown report renderer for analyzeMidi() output.
     * Pure function: (analysis, { detail, sections, maxChars }) -> string.
     * No fs / host dependencies, so it can be unit-tested and reused outside DSH.
     */
    const { pcName, midiName, keySignatureAccidentals } = __require("theory.js");

    const REPORT_SECTIONS = ['key', 'harmony', 'melody', 'rhythm', 'tracks', 'form', 'data'];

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
    function renderReport(a, options = {}) {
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



    __exports["default"] = renderReport; __exports["renderReport"] = renderReport; __exports["REPORT_SECTIONS"] = REPORT_SECTIONS;
  };
  const __cache = Object.create(null);
  function __require(id) {
    const hit = __cache[id];
    if (hit) return hit.exports;
    const def = __modules[id];
    if (!def) throw new Error('MIDI 引擎模块缺失: ' + id);
    const exp = {};
    __cache[id] = { exports: exp };
    def(exp, __require);
    return exp;
  }
  const analyze = __require("analyze.js");
  const report = __require("report.js");
  const errors = __require('errors.js');
  return {
    analyzeMidi: analyze.analyzeMidi,
    renderReport: report.renderReport,
    REPORT_SECTIONS: report.REPORT_SECTIONS.slice(),
    MidiError: errors.MidiError,
  };
})();
/* ===== 自动生成部分结束 ===== */

    const React = require('react');
    const h = React.createElement;

    const NS = 'midiAnalysis';
    const PANEL_ID = 'midi-analysis';
    const MAX_BYTES = 32 * 1024 * 1024; // 与 Host 工具的单文件上限一致
    const SECTIONS = __midiEngine.REPORT_SECTIONS.slice();

    // ------------------------------------------------------------------
    // 文案（Client locale 服务；只内置 zh / en 两种语言，其余语言回退到 en）
    // ------------------------------------------------------------------
    const STRINGS = {
      zh: {
        panel: 'MIDI 分析',
        title: 'MIDI 分析台',
        subtitle: '挑一个 .mid / .midi 文件，在浏览器本地查看调性、和弦、旋律与结构。',
        localBadge: '本地计算 · 文件不上传',
        dropIdleTitle: '把 MIDI 文件拖到这里，或点击选择',
        dropIdleHint: '支持标准 MIDI 文件（.mid / .midi），单文件不超过 32 MB',
        clickToChange: '点击或拖入其他文件可更换',
        detailLabel: '详略',
        detailSummary: '摘要',
        detailFull: '完整',
        lengthLabel: '报告长度',
        len_16000: '最多 16,000 字',
        len_40000: '最多 40,000 字',
        len_120000: '最多 120,000 字',
        len_0: '不限制',
        sectionsLabel: '分节',
        sectionsHint: '只输出选中的分节；全选等于完整报告',
        sec_key: '调性',
        sec_harmony: '和声',
        sec_melody: '旋律',
        sec_rhythm: '律动',
        sec_tracks: '轨道',
        sec_form: '曲式',
        sec_data: '数据',
        analyze: '开始分析',
        analyzing: '分析中…',
        clear: '清除',
        optionsChanged: '选项已修改，点「开始分析」按新选项重算',
        workingTitle: '正在解析并分析…',
        workingHint: '分析在浏览器本地同步进行，大文件可能需要几秒，请稍候。',
        errorTitle: '无法分析这个文件',
        errorHint: '可换一个标准 MIDI 文件重试，或在对话里用 midi_analyze 工具查看详细错误。',
        errorExt: '不是受支持的文件类型：需要 .mid 或 .midi 文件。',
        errorTooLarge: '文件超过 32 MB 上限，已拒绝读取。',
        errorUnexpected: '分析时出现意外错误：',
        idleTitle: '报告里会有什么',
        idle1: '调性倾向、候选排序、调号声明与转调线索',
        idle2: '和弦进行、终止式线索、低音与分解和弦统计',
        idle3: '主旋律轨、乐句与动机，节奏织体、曲式结构与可信度提示',
        metaKey: '调性',
        metaDuration: '时长',
        metaElapsed: '分析耗时',
        metaNotes: '音符',
        undetermined: '未判定',
        copy: '复制 Markdown',
        copiedOk: '已复制 ✓',
        copyFail: '复制失败，请手动选择文本',
        download: '下载 .md',
        footerNote: '与对话工具 midi_analyze 使用同一套分析引擎（启发式推断，不收听音频、不识别真实音色；调性、和弦、旋律均为线索而非事实，请结合听感核对）。所有计算都在本页本地完成。',
      },
      en: {
        panel: 'MIDI Analysis',
        title: 'MIDI Analysis Workbench',
        subtitle: 'Pick a .mid / .midi file to inspect key, harmony, melody and form locally in this tab.',
        localBadge: 'Local compute · file never uploaded',
        dropIdleTitle: 'Drop a MIDI file here, or click to choose',
        dropIdleHint: 'Standard MIDI files (.mid / .midi), up to 32 MB',
        clickToChange: 'Click or drop another file to replace',
        detailLabel: 'Detail',
        detailSummary: 'Summary',
        detailFull: 'Full',
        lengthLabel: 'Report length',
        len_16000: 'up to 16,000 chars',
        len_40000: 'up to 40,000 chars',
        len_120000: 'up to 120,000 chars',
        len_0: 'No limit',
        sectionsLabel: 'Sections',
        sectionsHint: 'Only the selected sections are rendered; all selected = full report',
        sec_key: 'Key',
        sec_harmony: 'Harmony',
        sec_melody: 'Melody',
        sec_rhythm: 'Rhythm',
        sec_tracks: 'Tracks',
        sec_form: 'Form',
        sec_data: 'Data',
        analyze: 'Analyze',
        analyzing: 'Analyzing…',
        clear: 'Clear',
        optionsChanged: 'Options changed — press “Analyze” to recompute',
        workingTitle: 'Parsing and analyzing…',
        workingHint: 'Analysis runs synchronously in this tab; large files may take a few seconds.',
        errorTitle: 'Could not analyze this file',
        errorHint: 'Try another standard MIDI file, or use the midi_analyze tool in chat for the detailed error.',
        errorExt: 'Unsupported file type: a .mid or .midi file is required.',
        errorTooLarge: 'The file exceeds the 32 MB limit and was not read.',
        errorUnexpected: 'Unexpected error while analyzing: ',
        idleTitle: 'What the report covers',
        idle1: 'Key tendency with ranked candidates, declared key signature and modulation clues',
        idle2: 'Chord progression, cadence clues, bass and arpeggio statistics',
        idle3: 'Main melody track, phrases and motifs, rhythm and texture, form and reliability',
        metaKey: 'Key',
        metaDuration: 'Length',
        metaElapsed: 'Analyzed in',
        metaNotes: 'Notes',
        undetermined: 'undetermined',
        copy: 'Copy Markdown',
        copiedOk: 'Copied ✓',
        copyFail: 'Copy failed — select the text manually',
        download: 'Download .md',
        footerNote: 'Runs the same analysis engine as the midi_analyze chat tool (heuristic inference only: no audio listening, no real timbre recognition; key, chords and melody are clues, not facts — check by ear). Everything is computed locally in this tab. Report text is Chinese.',
      },
    };

    // ------------------------------------------------------------------
    // 小工具
    // ------------------------------------------------------------------
    function formatBytes(n) {
      if (!(typeof n === 'number' && isFinite(n) && n >= 0)) return '';
      if (n < 1024) return `${n} B`;
      if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
      return `${(n / 1024 / 1024).toFixed(2)} MB`;
    }

    /** 行内 Markdown：**加粗** 与 `代码`，其余原样输出为文本节点。 */
    function inlineNodes(text, prefix) {
      const re = /(\*\*[^*]+\*\*|`[^`]+`)/g;
      const out = [];
      let last = 0;
      let m;
      let i = 0;
      while ((m = re.exec(text))) {
        if (m.index > last) out.push(text.slice(last, m.index));
        const tok = m[0];
        if (tok.charCodeAt(0) === 42) out.push(h('strong', { key: `${prefix}b${i++}` }, tok.slice(2, -2)));
        else out.push(h('code', { key: `${prefix}c${i++}` }, tok.slice(1, -1)));
        last = m.index + tok.length;
      }
      if (last < text.length) out.push(text.slice(last));
      return out;
    }

    const RE_H = /^(#{1,6})\s+(.*)$/;
    const RE_BULLET = /^(\s*)[-*]\s+(.*)$/;
    const RE_ORDERED = /^(\s*)\d+\.\s+(.*)$/;

    /**
     * 把 renderReport() 的 Markdown 解析成 React 元素：标题、列表、管道表格、段落、行内强调。
     * 报告只使用这几种块，未知行一律按段落输出，保证不会丢内容。
     */
    function parseReportBlocks(text) {
      const lines = String(text).split('\n');
      const blocks = [];
      let i = 0;
      let k = 0;
      const cellsOf = (l) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());

      while (i < lines.length) {
        const line = lines[i];
        if (!line.trim()) { i++; continue; }

        const hm = RE_H.exec(line);
        if (hm) {
          const level = Math.min(4, hm[1].length);
          const p = `h${k++}-`;
          blocks.push(h(`h${level + 1}`, { key: `k${k}`, className: `dsh-midi-md-h${level}` }, inlineNodes(hm[2], p)));
          i++;
          continue;
        }

        if (line.startsWith('|')) {
          const rows = [];
          while (i < lines.length && lines[i].startsWith('|')) { rows.push(lines[i]); i++; }
          const header = cellsOf(rows[0]);
          const body = [];
          for (let r = 1; r < rows.length; r++) {
            const cs = cellsOf(rows[r]);
            if (cs.every((c) => /^:?-{2,}:?$/.test(c))) continue; // 分隔行
            body.push(cs);
          }
          blocks.push(h('div', { key: `k${k++}`, className: 'dsh-midi-table-wrap' },
            h('table', { className: 'dsh-midi-table' },
              h('thead', null, h('tr', null, header.map((c, ci) => h('th', { key: ci, scope: 'col' }, inlineNodes(c, `th${ci}-`))))),
              body.length
                ? h('tbody', null, body.map((cs, ri) => h('tr', { key: ri }, cs.map((c, ci) => h('td', { key: ci }, inlineNodes(c, `td${ri}-${ci}-`))))))
                : null,
            )));
          continue;
        }

        if (RE_BULLET.test(line)) {
          const items = [];
          while (i < lines.length) {
            const mm = RE_BULLET.exec(lines[i]);
            if (!mm) break;
            items.push({ indent: mm[1].length, text: mm[2] });
            i++;
          }
          blocks.push(h('ul', { key: `k${k++}`, className: 'dsh-midi-md-list' }, items.map((it, ii) => h('li', {
            key: ii,
            style: it.indent >= 2 ? { marginLeft: 18 } : undefined,
          }, inlineNodes(it.text, `li${ii}-`)))));
          continue;
        }

        if (RE_ORDERED.test(line)) {
          const items = [];
          while (i < lines.length) {
            const mm = RE_ORDERED.exec(lines[i]);
            if (!mm) break;
            items.push({ indent: mm[1].length, text: mm[2] });
            i++;
          }
          blocks.push(h('ol', { key: `k${k++}`, className: 'dsh-midi-md-list' }, items.map((it, ii) => h('li', {
            key: ii,
            style: it.indent >= 2 ? { marginLeft: 18 } : undefined,
          }, inlineNodes(it.text, `oli${ii}-`)))));
          continue;
        }

        // 段落：吃到空行或下一个块起始为止
        const buf = [];
        while (i < lines.length && lines[i].trim() && !RE_H.test(lines[i]) && !lines[i].startsWith('|') && !RE_BULLET.test(lines[i]) && !RE_ORDERED.test(lines[i])) {
          buf.push(lines[i]);
          i++;
        }
        blocks.push(h('p', { key: `k${k++}`, className: 'dsh-midi-md-p' }, inlineNodes(buf.join(' '), `p${k}-`)));
      }
      return blocks;
    }

    const MarkdownReport = React.memo(function MarkdownReport({ text }) {
      return h('div', { className: 'dsh-midi-md' }, parseReportBlocks(text));
    });

    // ------------------------------------------------------------------
    // 图标（音符）
    // ------------------------------------------------------------------
    function MidiGlyph({ size }) {
      const px = typeof size === 'number' && size > 0 ? size : 16;
      return h('svg', {
        width: px, height: px, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true, focusable: 'false', style: { display: 'block', flex: 'none' },
      },
        h('path', { d: 'M9 17.5V6.2l11-2.2v11.3' }),
        h('ellipse', { cx: 6.2, cy: 17.5, rx: 2.8, ry: 2.4 }),
        h('ellipse', { cx: 17.2, cy: 15.3, rx: 2.8, ry: 2.4 }),
      );
    }

    /** 侧栏入口图标：侧栏负责按钮、文字标签与选中态，这里只画图形。 */
    function MidiSidebarIcon({ size }) {
      return h(MidiGlyph, { size });
    }

    // ------------------------------------------------------------------
    // 页面状态
    // ------------------------------------------------------------------
    function createInitialState() {
      return {
        status: 'idle', // idle | working | done | error
        file: null,
        error: null,
        report: null,
        reportKey: null,
        analysis: null,
        detail: 'summary',
        sections: SECTIONS.slice(),
        maxChars: 40000,
        copyState: 'idle', // idle | ok | fail
      };
    }

    const LENGTH_OPTIONS = [16000, 40000, 120000, 0];

    // ------------------------------------------------------------------
    // 主面板页面
    // ------------------------------------------------------------------
    function MidiAnalysisPage({ t }) {
      const [s, setS] = React.useState(createInitialState);
      const [dragOver, setDragOver] = React.useState(false);
      const inputRef = React.useRef(null);
      const runRef = React.useRef(0);

      // 卸载时让在途的分析结果作废（分析是同步 CPU 计算 + 异步读文件两步）
      React.useEffect(() => () => { runRef.current++; }, []);

      const sectionsNow = SECTIONS.filter((k) => s.sections.includes(k));
      const optionsKey = `${s.detail}|${s.maxChars}|${sectionsNow.join(',')}`;
      const stale = s.status === 'done' && s.reportKey !== optionsKey;
      const busy = s.status === 'working';

      const describeError = (err) => {
        if (err && err.name === 'MidiError') return (err && err.message) || String(err);
        const msg = err && err.message ? err.message : String(err);
        return `${t('errorUnexpected')}${msg}`;
      };

      const startAnalysis = (file, opts) => {
        const id = ++runRef.current;
        setS((p) => ({ ...p, status: 'working', error: null, copyState: 'idle' }));
        // 先让浏览器画出「分析中」再进入同步计算
        setTimeout(() => {
          if (runRef.current !== id) return;
          (async () => {
            try {
              const buffer = await file.arrayBuffer();
              if (runRef.current !== id) return;
              const analysis = __midiEngine.analyzeMidi(new Uint8Array(buffer), { fileName: file.name, limits: { maxBytes: MAX_BYTES } });
              const sections = opts.sections.length === SECTIONS.length ? undefined : opts.sections.slice();
              const report = __midiEngine.renderReport(analysis, { detail: opts.detail, sections, maxChars: opts.maxChars });
              if (runRef.current !== id) return;
              setS((p) => (p.file === file ? { ...p, status: 'done', report, analysis, reportKey: opts.key, error: null, copyState: 'idle' } : p));
            } catch (err) {
              if (runRef.current !== id) return;
              setS((p) => (p.file === file ? { ...p, status: 'error', error: describeError(err), analysis: null, report: null, reportKey: null, copyState: 'idle' } : p));
            }
          })();
        }, 40);
      };

      const currentOpts = () => ({ detail: s.detail, sections: sectionsNow, maxChars: s.maxChars, key: optionsKey });

      const pickFile = (file) => {
        if (!file) return;
        if (!/\.(mid|midi)$/i.test(file.name)) {
          runRef.current++;
          setS((p) => ({ ...p, file: null, status: 'error', error: t('errorExt'), analysis: null, report: null, reportKey: null, copyState: 'idle' }));
          return;
        }
        if (file.size > MAX_BYTES) {
          runRef.current++;
          setS((p) => ({ ...p, file: null, status: 'error', error: t('errorTooLarge'), analysis: null, report: null, reportKey: null, copyState: 'idle' }));
          return;
        }
        const opts = currentOpts();
        setS((p) => ({ ...p, file, status: 'working', error: null, analysis: null, report: null, reportKey: null, copyState: 'idle' }));
        startAnalysis(file, opts);
      };

      const onInputChange = (e) => {
        const file = e.target.files && e.target.files[0];
        e.target.value = ''; // 允许再次选择同一个文件
        pickFile(file);
      };

      const onDrop = (e) => {
        e.preventDefault();
        setDragOver(false);
        const files = e.dataTransfer && e.dataTransfer.files;
        if (files && files.length) pickFile(files[0]);
      };

      const clearAll = () => {
        runRef.current++;
        setS((p) => ({ ...createInitialState(), detail: p.detail, sections: p.sections, maxChars: p.maxChars }));
        if (inputRef.current) inputRef.current.value = '';
      };

      const toggleSection = (key) => setS((p) => {
        if (p.sections.includes(key)) {
          if (p.sections.length <= 1) return p; // 至少保留一个分节
          return { ...p, sections: p.sections.filter((k) => k !== key) };
        }
        return { ...p, sections: SECTIONS.filter((k) => k === key || p.sections.includes(k)) };
      });

      const copyReport = () => {
        const text = s.report || '';
        if (!text) return;
        const mark = (v) => setS((p) => (p.report === text ? { ...p, copyState: v } : p));
        const fallback = () => {
          try {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.setAttribute('readonly', '');
            ta.style.position = 'fixed';
            ta.style.top = '0';
            ta.style.left = '0';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            const ok = document.execCommand('copy');
            document.body.removeChild(ta);
            mark(ok ? 'ok' : 'fail');
          } catch (e) {
            mark('fail');
          }
        };
        if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          navigator.clipboard.writeText(text).then(() => mark('ok'), () => fallback());
        } else fallback();
      };

      const downloadReport = () => {
        const text = s.report || '';
        if (!text) return;
        const base = s.file ? s.file.name.replace(/\.(mid|midi)$/i, '').replace(/[\\/:*?"<>|]+/g, '_') : 'midi';
        try {
          const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `${base}.analysis.md`;
          a.style.display = 'none';
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 1500);
        } catch (e) {
          // 下载失败时保持页面可用；用户仍可复制 Markdown
        }
      };

      // ---------------- 子块 ----------------
      const header = h('header', { className: 'dsh-midi-head' },
        h('div', { className: 'dsh-midi-head-main' },
          h('span', { className: 'dsh-midi-logo' }, h(MidiGlyph, { size: 22 })),
          h('div', null,
            h('h1', { className: 'dsh-midi-title' }, t('title')),
            h('p', { className: 'dsh-midi-subtitle' }, t('subtitle')),
          ),
        ),
        h('span', { className: 'dsh-midi-badge' }, t('localBadge')),
      );

      const dropZone = h('div', {
        className: `dsh-midi-drop${dragOver ? ' is-over' : ''}`,
        role: 'button',
        tabIndex: 0,
        'aria-label': t('dropIdleTitle'),
        onClick: () => { if (inputRef.current) inputRef.current.click(); },
        onKeyDown: (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            if (inputRef.current) inputRef.current.click();
          }
        },
        onDragOver: (e) => { e.preventDefault(); if (!dragOver) setDragOver(true); },
        onDragLeave: (e) => { e.preventDefault(); if (dragOver) setDragOver(false); },
        onDrop,
      },
        s.file
          ? h('div', { key: 'file', className: 'dsh-midi-file' },
              h('span', { className: 'dsh-midi-file-name' }, s.file.name),
              h('span', { className: 'dsh-midi-file-meta' }, `${formatBytes(s.file.size)} · ${t('clickToChange')}`),
            )
          : [
              h('span', { key: 'icon', className: 'dsh-midi-drop-icon' }, h(MidiGlyph, { size: 26 })),
              h('span', { key: 'title', className: 'dsh-midi-drop-title' }, t('dropIdleTitle')),
              h('span', { key: 'hint', className: 'dsh-midi-drop-hint' }, t('dropIdleHint')),
            ],
      );

      const detailSeg = h('div', { className: 'dsh-midi-field' },
        h('span', { className: 'dsh-midi-field-label' }, t('detailLabel')),
        h('div', { className: 'dsh-midi-seg', role: 'group', 'aria-label': t('detailLabel') },
          h('button', {
            type: 'button',
            className: `dsh-midi-seg-btn${s.detail === 'summary' ? ' is-active' : ''}`,
            'aria-pressed': s.detail === 'summary',
            onClick: () => setS((p) => ({ ...p, detail: 'summary' })),
          }, t('detailSummary')),
          h('button', {
            type: 'button',
            className: `dsh-midi-seg-btn${s.detail === 'full' ? ' is-active' : ''}`,
            'aria-pressed': s.detail === 'full',
            onClick: () => setS((p) => ({ ...p, detail: 'full' })),
          }, t('detailFull')),
        ),
      );

      const lengthField = h('div', { className: 'dsh-midi-field' },
        h('span', { className: 'dsh-midi-field-label' }, t('lengthLabel')),
        h('select', {
          className: 'dsh-midi-select',
          'aria-label': t('lengthLabel'),
          value: String(s.maxChars),
          onChange: (e) => setS((p) => ({ ...p, maxChars: Number(e.target.value) })),
        }, LENGTH_OPTIONS.map((n) => h('option', { key: n, value: String(n) }, t(`len_${n}`)))),
      );

      const sectionsField = h('div', { className: 'dsh-midi-field' },
        h('span', { className: 'dsh-midi-field-label' }, t('sectionsLabel'), h('span', { className: 'dsh-midi-hint' }, t('sectionsHint'))),
        h('div', { className: 'dsh-midi-chips', role: 'group', 'aria-label': t('sectionsLabel') }, SECTIONS.map((key) => {
          const on = s.sections.includes(key);
          return h('button', {
            key,
            type: 'button',
            className: `dsh-midi-chip${on ? ' is-active' : ''}`,
            'aria-pressed': on,
            onClick: () => toggleSection(key),
          }, t(`sec_${key}`));
        })),
      );

      const actions = h('div', { className: 'dsh-midi-actions' },
        h('button', {
          type: 'button',
          className: 'dsh-midi-btn dsh-midi-btn-primary',
          disabled: !s.file || busy,
          onClick: () => { if (s.file) startAnalysis(s.file, currentOpts()); },
        }, busy ? t('analyzing') : t('analyze')),
        s.file ? h('button', { type: 'button', className: 'dsh-midi-btn', onClick: clearAll }, t('clear')) : null,
        stale ? h('span', { className: 'dsh-midi-stale', role: 'status' }, t('optionsChanged')) : null,
      );

      const card = h('section', { className: 'dsh-midi-card' },
        h('input', {
          ref: inputRef,
          type: 'file',
          accept: '.mid,.midi,audio/midi,audio/x-midi',
          style: { display: 'none' },
          onChange: onInputChange,
        }),
        dropZone,
        h('div', { className: 'dsh-midi-options' }, detailSeg, lengthField),
        sectionsField,
        actions,
      );

      // ---------------- 内容区 ----------------
      let content = null;

      if (busy) {
        content = h('div', { className: 'dsh-midi-working', role: 'status', 'aria-live': 'polite' },
          h('span', { className: 'dsh-midi-spinner', 'aria-hidden': true }),
          h('div', null,
            h('div', { className: 'dsh-midi-working-title' }, t('workingTitle')),
            h('div', { className: 'dsh-midi-working-hint' }, t('workingHint')),
          ),
        );
      } else if (s.status === 'error') {
        content = h('div', { className: 'dsh-midi-error', role: 'alert' },
          h('div', { className: 'dsh-midi-error-title' }, t('errorTitle')),
          h('div', { className: 'dsh-midi-error-body' }, s.error || ''),
          h('div', { className: 'dsh-midi-error-hint' }, t('errorHint')),
        );
      } else if (s.status === 'idle') {
        content = h('section', { className: 'dsh-midi-intro' },
          h('div', { className: 'dsh-midi-intro-title' }, t('idleTitle')),
          h('ul', { className: 'dsh-midi-intro-list' },
            h('li', { key: 'a' }, t('idle1')),
            h('li', { key: 'b' }, t('idle2')),
            h('li', { key: 'c' }, t('idle3')),
          ),
        );
      }

      let result = null;
      if (s.status === 'done' && s.report && s.analysis) {
        const a = s.analysis;
        const f = a.file || {};
        const keyName = a.key && a.key.name ? a.key.name : t('undetermined');
        const copyLabel = s.copyState === 'ok' ? t('copiedOk') : s.copyState === 'fail' ? t('copyFail') : t('copy');
        result = h('section', { className: 'dsh-midi-result', 'aria-label': t('title') },
          h('div', { className: 'dsh-midi-result-head' },
            h('div', { className: 'dsh-midi-result-meta' },
              h('span', { className: 'dsh-midi-pill dsh-midi-pill-key' }, `${t('metaKey')} ${keyName}`),
              h('span', { className: 'dsh-midi-pill' }, `${t('metaDuration')} ${f.durationText || '—'}`),
              h('span', { className: 'dsh-midi-pill' }, `${t('metaNotes')} ${typeof f.totalNotes === 'number' ? f.totalNotes : '—'}`),
              h('span', { className: 'dsh-midi-pill' }, `${t('metaElapsed')} ${a.analysisMs} ms`),
            ),
            h('div', { className: 'dsh-midi-result-tools' },
              h('button', { type: 'button', className: 'dsh-midi-btn', onClick: copyReport }, copyLabel),
              h('button', { type: 'button', className: 'dsh-midi-btn', onClick: downloadReport }, t('download')),
            ),
          ),
          h('article', { className: 'dsh-midi-report' }, h(MarkdownReport, { text: s.report })),
        );
      }

      return h('div', { className: 'dsh-midi-root' },
        h('style', null, CSS_TEXT),
        h('div', { className: 'dsh-midi-scroll' },
          h('div', { className: 'dsh-midi-content' },
            header,
            card,
            content,
            result,
            h('p', { className: 'dsh-midi-footnote' }, t('footerNote')),
          ),
        ),
      );
    }

    // ------------------------------------------------------------------
    // 样式：只用 DSH 主题变量，浅色 / 深色主题自动适配
    // ------------------------------------------------------------------
    const CSS_TEXT = `
.dsh-midi-root{display:flex;flex-direction:column;width:100%;height:100%;min-width:0;min-height:0;overflow:hidden;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:14px;line-height:1.6;}
.dsh-midi-scroll{flex:1;min-height:0;overflow:auto;scrollbar-gutter:stable;}
.dsh-midi-content{max-width:980px;margin:0 auto;padding:28px clamp(20px,4vw,48px) 56px;box-sizing:border-box;display:flex;flex-direction:column;gap:16px;}
.dsh-midi-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;flex-wrap:wrap;}
.dsh-midi-head-main{display:flex;align-items:center;gap:12px;min-width:0;}
.dsh-midi-logo{width:42px;height:42px;border-radius:var(--dsw-radius-md,10px);display:flex;align-items:center;justify-content:center;flex:none;color:var(--dsw-alias-state-business-primary);background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 14%,transparent);}
.dsh-midi-title{margin:0;font-size:20px;font-weight:600;line-height:1.35;letter-spacing:-.01em;}
.dsh-midi-subtitle{margin:2px 0 0;font-size:13px;color:var(--dsw-alias-label-tertiary);}
.dsh-midi-badge{align-self:center;flex:none;font-size:12px;color:var(--dsw-alias-label-secondary);border:1px solid var(--dsw-alias-border-l2);border-radius:999px;padding:3px 10px;background:var(--dsw-alias-bg-layer-1);white-space:nowrap;}
.dsh-midi-card{display:flex;flex-direction:column;gap:16px;padding:18px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg,14px);background:var(--dsw-alias-bg-layer-1);box-sizing:border-box;}
.dsh-midi-drop{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;min-height:112px;padding:18px;border:1.5px dashed var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md,10px);background:transparent;cursor:pointer;text-align:center;transition:border-color .15s ease,background-color .15s ease;box-sizing:border-box;user-select:none;}
.dsh-midi-drop:hover{border-color:var(--dsw-alias-state-business-primary);background:var(--dsw-alias-interactive-bg-hover);}
.dsh-midi-drop.is-over{border-color:var(--dsw-alias-state-business-primary);background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 8%,transparent);}
.dsh-midi-drop:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px;}
.dsh-midi-drop>*{pointer-events:none;}
.dsh-midi-drop-icon{color:var(--dsw-alias-label-tertiary);margin-bottom:2px;}
.dsh-midi-drop-title{font-size:14px;font-weight:500;}
.dsh-midi-drop-hint{font-size:12px;color:var(--dsw-alias-label-tertiary);}
.dsh-midi-file{display:flex;flex-direction:column;align-items:center;gap:2px;min-width:0;max-width:100%;}
.dsh-midi-file-name{font-size:14px;font-weight:600;max-width:100%;overflow-wrap:anywhere;}
.dsh-midi-file-meta{font-size:12px;color:var(--dsw-alias-label-tertiary);}
.dsh-midi-options{display:flex;flex-wrap:wrap;gap:14px 24px;align-items:flex-end;}
.dsh-midi-field{display:flex;flex-direction:column;gap:6px;min-width:0;}
.dsh-midi-field-label{font-size:12px;color:var(--dsw-alias-label-secondary);display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 8px;}
.dsh-midi-hint{font-size:12px;color:var(--dsw-alias-label-tertiary);}
.dsh-midi-seg{display:inline-flex;align-self:flex-start;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm,8px);padding:2px;gap:2px;background:var(--dsw-alias-bg-base);}
.dsh-midi-seg-btn{appearance:none;border:none;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;line-height:1.4;padding:4px 14px;border-radius:6px;cursor:pointer;transition:background-color .12s ease,color .12s ease;}
.dsh-midi-seg-btn:hover{background:var(--dsw-alias-interactive-bg-hover);}
.dsh-midi-seg-btn.is-active{background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);box-shadow:0 0 0 1px var(--dsw-alias-border-l2);font-weight:500;}
.dsh-midi-select{appearance:auto;align-self:flex-start;font:inherit;font-size:13px;line-height:1.5;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm,8px);padding:4px 8px;cursor:pointer;}
.dsh-midi-chips{display:flex;flex-wrap:wrap;gap:6px;}
.dsh-midi-chip{appearance:none;font:inherit;font-size:12.5px;line-height:1.4;padding:3px 12px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer;transition:border-color .12s ease,background-color .12s ease,color .12s ease;}
.dsh-midi-chip:hover{border-color:var(--dsw-alias-border-l3);color:var(--dsw-alias-label-secondary);}
.dsh-midi-chip.is-active{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 55%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 12%,transparent);color:var(--dsw-alias-state-business-primary);}
.dsh-midi-actions{display:flex;align-items:center;flex-wrap:wrap;gap:10px;}
.dsh-midi-btn{appearance:none;font:inherit;font-size:13px;line-height:1.5;padding:7px 16px;border-radius:var(--dsw-radius-sm,8px);border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);cursor:pointer;transition:border-color .12s ease,background-color .12s ease,opacity .12s ease;}
.dsh-midi-btn:hover:not(:disabled){border-color:var(--dsw-alias-border-l3);background:var(--dsw-alias-interactive-bg-hover);}
.dsh-midi-btn:disabled{opacity:.55;cursor:default;}
.dsh-midi-btn-primary{background:var(--dsw-alias-state-business-primary);border-color:transparent;color:#fff;font-weight:500;}
.dsh-midi-btn-primary:hover:not(:disabled){background:var(--dsw-alias-state-business-primary);border-color:transparent;filter:brightness(1.07);}
.dsh-midi-btn:focus-visible,.dsh-midi-chip:focus-visible,.dsh-midi-seg-btn:focus-visible,.dsh-midi-select:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px;}
.dsh-midi-stale{font-size:12px;color:var(--dsw-alias-state-warn-label);}
.dsh-midi-working{display:flex;align-items:center;gap:12px;padding:16px 18px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg,14px);background:var(--dsw-alias-bg-layer-1);}
.dsh-midi-spinner{width:18px;height:18px;border-radius:50%;border:2px solid var(--dsw-alias-border-l3);border-top-color:var(--dsw-alias-state-business-primary);animation:dsh-midi-spin .8s linear infinite;flex:none;}
@keyframes dsh-midi-spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.dsh-midi-spinner{animation-duration:2.4s}}
.dsh-midi-working-title{font-size:14px;font-weight:500;}
.dsh-midi-working-hint{font-size:12px;color:var(--dsw-alias-label-tertiary);}
.dsh-midi-error{padding:14px 16px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,transparent);border-radius:var(--dsw-radius-lg,14px);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,transparent);}
.dsh-midi-error-title{font-size:14px;font-weight:600;color:var(--dsw-alias-state-error-primary);margin-bottom:4px;}
.dsh-midi-error-body{font-size:13px;overflow-wrap:anywhere;white-space:pre-wrap;}
.dsh-midi-error-hint{font-size:12px;color:var(--dsw-alias-label-tertiary);margin-top:6px;}
.dsh-midi-intro{padding:16px 18px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg,14px);background:var(--dsw-alias-card-fill,var(--dsw-alias-bg-layer-1));}
.dsh-midi-intro-title{font-size:13px;font-weight:600;color:var(--dsw-alias-label-secondary);margin-bottom:6px;}
.dsh-midi-intro-list{margin:0;padding-left:18px;display:flex;flex-direction:column;gap:2px;font-size:13px;color:var(--dsw-alias-label-secondary);}
.dsh-midi-intro-list li::marker{color:var(--dsw-alias-label-tertiary);}
.dsh-midi-result{display:flex;flex-direction:column;min-width:0;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg,14px);background:var(--dsw-alias-bg-layer-1);overflow:hidden;}
.dsh-midi-result-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:12px 18px;border-bottom:1px solid var(--dsw-alias-border-l2);}
.dsh-midi-result-meta{display:flex;align-items:center;flex-wrap:wrap;gap:6px 8px;min-width:0;}
.dsh-midi-pill{font-size:12px;line-height:1.5;padding:1px 10px;border-radius:999px;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);white-space:nowrap;}
.dsh-midi-pill-key{color:var(--dsw-alias-state-business-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 45%,transparent);font-weight:500;}
.dsh-midi-result-tools{display:flex;gap:8px;flex-wrap:wrap;}
.dsh-midi-result-tools .dsh-midi-btn{padding:4px 12px;font-size:12px;}
.dsh-midi-report{padding:6px 22px 20px;min-width:0;}
.dsh-midi-md{min-width:0;overflow-wrap:anywhere;font-size:13.5px;line-height:1.75;color:var(--dsw-alias-label-primary);}
.dsh-midi-md-h1{font-size:16px;font-weight:600;margin:18px 0 4px;line-height:1.5;}
.dsh-midi-md-h2{font-size:14px;font-weight:600;margin:22px 0 6px;padding-top:14px;border-top:1px solid var(--dsw-alias-border-l2);line-height:1.5;}
.dsh-midi-md-h3{font-size:13.5px;font-weight:600;margin:16px 0 4px;}
.dsh-midi-md-h4{font-size:13px;font-weight:600;margin:12px 0 4px;color:var(--dsw-alias-label-secondary);}
.dsh-midi-md-p{margin:6px 0;}
.dsh-midi-md-list{margin:4px 0 8px;padding-left:20px;display:flex;flex-direction:column;gap:2px;}
.dsh-midi-md-list li::marker{color:var(--dsw-alias-label-tertiary);}
.dsh-midi-md code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;padding:1px 5px;border-radius:4px;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l2);}
.dsh-midi-md strong{font-weight:600;}
.dsh-midi-table-wrap{margin:8px 0 12px;overflow-x:auto;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm,8px);}
.dsh-midi-table{border-collapse:collapse;width:100%;font-size:12.5px;line-height:1.6;font-variant-numeric:tabular-nums;}
.dsh-midi-table th{text-align:left;font-weight:600;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-base);white-space:nowrap;padding:6px 12px;border-bottom:1px solid var(--dsw-alias-border-l2);}
.dsh-midi-table td{padding:6px 12px;border-top:1px solid var(--dsw-alias-border-l1,var(--dsw-alias-border-l2));vertical-align:top;}
.dsh-midi-table tbody tr:first-child td{border-top:none;}
.dsh-midi-table tbody tr:hover td{background:var(--dsw-alias-interactive-bg-hover);}
.dsh-midi-footnote{margin:4px 2px 0;font-size:12px;line-height:1.7;color:var(--dsw-alias-label-tertiary);}
@media (max-width:640px){
  .dsh-midi-content{padding:20px 14px 40px;}
  .dsh-midi-card{padding:14px;}
  .dsh-midi-report{padding:4px 14px 16px;}
  .dsh-midi-badge{display:none;}
}
`;

    // ------------------------------------------------------------------
    // 插件导出
    // ------------------------------------------------------------------
    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, STRINGS), 'midi-analysis: client dictionaries');
        const t = ctx.locale.bind(NS);

        // 左侧栏入口：id 与 main 面板的 key 相同，点击即打开分析台
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 30,
          label: () => t('panel'),
          locale: NS,
        }, MidiSidebarIcon));

        // 主面板页面（只有 Host 端启用本插件、Client 模块被加载后才存在）
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          locale: NS,
        }, MidiAnalysisPage));
      },
    };
  },
});
