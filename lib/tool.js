/**
 * `midi_analyze` 工具定义（DSH Host 工具注册表可直接消费的纯对象）。
 *
 * 这里刻意不 import 宿主包 `@deepseek-ai/dsh-tools`：本地目录安装的插件会被
 * profile 以 junction/软链接方式引用，Node 按真实路径解析模块，找不到只存在于
 * DSH 安装目录里的宿主包。工具定义本身只是 `{ name, description, parameters,
 * output, execute }` 的普通对象，参数校验在 execute 内自行完成，因此零第三方
 * 依赖即可加载（`engines.dsh` 仍由 DSH 在安装/加载时校验）。
 *
 * 约束：`parameters` 是原始 JSON Schema；`output.schema` 同样必须是原始
 * JSON Schema；`isConcurrencySafe` 必须是函数（注册表以 `tool.isConcurrencySafe(args)` 调用）。
 */
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import analyzeMidi from './analyze.js';
import renderReport, { REPORT_SECTIONS } from './report.js';

/** 单文件硬上限：读入内存前先 stat，超过即拒绝。 */
export const MAX_FILE_BYTES = 32 * 1024 * 1024;
/** 解析器上限：MIDI 很紧凑，32MB 文件仍可能解码出数百万事件。 */
export const ANALYSIS_LIMITS = {
  maxBytes: MAX_FILE_BYTES,
  maxEvents: 2_000_000,
  maxNotes: 400_000,
  maxTracks: 1024,
};
export const DEFAULT_MAX_CHARS = 16000;
export const MIN_MAX_CHARS = 400;
export const MAX_MAX_CHARS = 60000;
export const TOOL_NAME = 'midi_analyze';

const DESCRIPTION = [
  '分析本地标准 MIDI 文件（.mid/.midi）并返回中文结构化报告：调性（含候选排序、调号/终止式线索、转调时间线）、和声与和弦进行、旋律提取（乐句、音程、音级分布、动机）、节奏与织体、轨道/音色、曲式结构、数据可靠性与解析警告。',
  '纯本地只读计算，不联网、不修改文件；不限于单轨，会自动挑选最像主旋律的轨道，单轨复调钢琴会退回天际线提取。',
  '默认输出摘要（summary）；需要全部候选、逐小节和弦与完整音符表时用 detail="full"，或用 sections 只取关心的分节（指定后不显示总览发现列表）。',
  '结果是基于记谱数据的启发式估计（调性/和弦/旋律均是统计推断，不是人工转谱级判定），置信度只是相对指标，务必结合听感核对；不支持音频文件（mp3/wav 等），也不识别真实音色。',
].join('');

const PARAMETERS = {
  type: 'object',
  properties: {
    path: {
      type: 'string',
      description: 'MIDI 文件路径（.mid/.midi）。可用绝对路径，或相对当前会话工作目录的路径。',
    },
    detail: {
      type: 'string',
      enum: ['summary', 'full'],
      description: '详略程度：summary（默认）为精简速览；full 列出全部候选、全部小节/乐句与完整音符表。',
    },
    sections: {
      type: 'string',
      description: `可选。只输出指定分节，逗号或空格分隔，可选键：${REPORT_SECTIONS.join('、')}。省略则输出全部分节；指定后不显示总览发现列表。`,
    },
    maxChars: {
      type: 'integer',
      description: `返回报告的最大字符数（${MIN_MAX_CHARS}–${MAX_MAX_CHARS}，超出范围会被夹取到边界）。默认 ${DEFAULT_MAX_CHARS}。超出时在行边界截断并注明原文长度；正文被截断时可改用 sections 缩小范围，或分次读取。`,
    },
  },
  required: ['path'],
};

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    text: { type: 'string' },
  },
  required: ['text'],
};

function argsError(message) {
  const err = new Error(message);
  err.name = 'ToolArgsError';
  err.code = 'INVALID_ARGS';
  return err;
}

/** 校验并归一模型传入的参数；返回清洗后的路径。不合法时抛 INVALID_ARGS。 */
export function validateToolArgs(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw argsError('参数无效：需要一个参数对象。');
  }
  if (typeof args.path !== 'string') throw argsError('参数 path 必须是字符串。');
  if (args.detail !== undefined && args.detail !== 'summary' && args.detail !== 'full') {
    throw argsError('参数 detail 只能是 "summary" 或 "full"。');
  }
  if (args.sections !== undefined && typeof args.sections !== 'string') {
    throw argsError('参数 sections 必须是字符串。');
  }
  if (args.maxChars !== undefined && !Number.isInteger(args.maxChars)) {
    throw argsError('参数 maxChars 必须是整数。');
  }
  const rawPath = cleanPath(args.path);
  if (!rawPath) throw argsError('参数 path 不能为空。');
  if (rawPath.includes('\0')) throw argsError('参数 path 含有非法控制字符。');
  return rawPath;
}

export function cleanPath(raw) {
  let p = raw === undefined || raw === null ? '' : String(raw).trim();
  if (p.length >= 2) {
    const a = p[0], b = p[p.length - 1];
    if ((a === '"' && b === '"') || (a === "'" && b === "'")) p = p.slice(1, -1).trim();
  }
  return p;
}

export function formatBytes(n) {
  if (!Number.isFinite(n)) return '?';
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} 字节`;
}

function isAbort(e, signal) {
  return !!((e && e.name === 'AbortError') || (signal && signal.aborted));
}

/** 有 agent 时取会话工作目录；非 agent 调用回退到进程 cwd。 */
async function resolveCwd(ctx, exec) {
  try {
    if (exec && exec.agent && ctx && ctx.workingDirectory && typeof ctx.workingDirectory.ensure === 'function') {
      const cwd = await ctx.workingDirectory.ensure(exec.agent, exec.signal);
      if (cwd) return cwd;
    }
  } catch {
    // fall through to process.cwd()
  }
  return process.cwd();
}

/**
 * 构造注册表可用的工具定义。
 * @param {object} ctx 插件上下文，仅使用 ctx.workingDirectory.ensure。
 */
export function createTool(ctx) {
  return {
    name: TOOL_NAME,
    description: DESCRIPTION,
    parameters: PARAMETERS,
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    // 注册表要求函数：只读分析可并发执行。
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const rawPath = validateToolArgs(args);

      const signal = exec && exec.signal;
      if (signal && signal.aborted) throw new Error('MIDI 分析已取消。');

      const detail = args.detail === 'full' ? 'full' : 'summary';
      let maxChars = DEFAULT_MAX_CHARS;
      if (args.maxChars !== undefined) {
        maxChars = Math.min(MAX_MAX_CHARS, Math.max(MIN_MAX_CHARS, args.maxChars));
      }

      const cwd = await resolveCwd(ctx, exec);
      const abs = path.isAbsolute(rawPath) ? path.normalize(rawPath) : path.resolve(cwd, rawPath);

      let st;
      try {
        st = await stat(abs);
      } catch (e) {
        if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) {
          throw new Error(`找不到文件：${abs}。请确认路径；相对路径以当前会话工作目录 ${cwd} 为基准。`);
        }
        throw new Error(`无法访问文件 ${abs}：${(e && e.message) || e}`);
      }
      if (!st.isFile()) throw new Error(`路径不是普通文件：${abs}`);
      if (st.size === 0) throw new Error(`文件为空（0 字节）：${abs}`);
      if (st.size > MAX_FILE_BYTES) {
        throw new Error(`文件过大（${formatBytes(st.size)}），超过本工具上限 ${formatBytes(MAX_FILE_BYTES)}；请先裁剪或压缩 MIDI 后再分析。`);
      }

      let buf;
      try {
        buf = await readFile(abs, signal ? { signal } : undefined);
      } catch (e) {
        if (isAbort(e, signal)) throw new Error('MIDI 分析已取消。');
        throw new Error(`读取文件失败：${abs}（${(e && (e.code || e.message)) || e}）`);
      }

      let analysis;
      try {
        analysis = analyzeMidi(buf, { fileName: path.basename(abs), limits: ANALYSIS_LIMITS });
      } catch (e) {
        if (e && e.name === 'MidiError') throw new Error(`无法分析该文件：${e.message}`);
        throw new Error(`MIDI 分析过程出错：${(e && e.message) || e}`);
      }
      if (signal && signal.aborted) throw new Error('MIDI 分析已取消。');

      let text;
      try {
        text = renderReport(analysis, {
          detail,
          sections: typeof args.sections === 'string' ? args.sections : undefined,
          maxChars,
        });
      } catch (e) {
        throw new Error(`生成报告失败：${(e && e.message) || e}`);
      }
      return { text };
    },
  };
}
