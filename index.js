/**
 * DSH Host 插件入口：注册 `midi_analyze` 工具。
 *
 * 仅 Host 端、只读、本地计算：读取一个 MIDI 文件 → 纯分析引擎 lib/analyze.js
 * → 中文 Markdown 报告 lib/report.js。不联网、不起子进程、不写盘。
 *
 * cordis.patch.yml 中该行 `disabled: true`，因此在用户于 Plugins 面板手动开启
 * 之前不会注册任何工具；关闭时 tools.register 的 effect 清理会注销该工具。
 *
 * 入口刻意只依赖 Node 内置模块与本地文件，不 import 宿主包（见 lib/tool.js 说明）。
 */
import { createTool } from './lib/tool.js';

export const name = 'midi-analysis';
export const inject = ['tools', 'workingDirectory'];

export function apply(ctx) {
  return ctx.tools.register(createTool(ctx));
}
