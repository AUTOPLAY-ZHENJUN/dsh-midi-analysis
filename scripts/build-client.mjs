/**
 * 把 lib/ 下的纯 ESM 分析引擎内联进浏览器端脚本 client.js。
 *
 * 为什么需要这一步：DSH 的 Client 模块必须是
 *   window.__ModuleLoader__.load({ id, factory(require) { ... return { inject, apply } } })
 * 形式的单文件脚本（没有可用的 import/相对模块解析），而安装目录里不带任何打包器。
 * 引擎本体的 import/export 形式很少（命名 import、个别 default import、
 * export function/const/class/default/列表），这里用一个确定性的小转换把每个模块
 * 包成 CommonJS 风格的工厂函数，再按依赖顺序拼进 src/client.js 的占位符处。
 *
 * 产物 client.js 直接提交进仓库，浏览器加载时不需要构建；只有改动 lib/ 或
 * src/client.js 后才需要重新运行：node scripts/build-client.mjs
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LIB_DIR = path.join(ROOT, 'lib');
const SRC_FILE = path.join(ROOT, 'src', 'client.js');
const OUT_FILE = path.join(ROOT, 'client.js');
const PLACEHOLDER = '/* @@MIDI_ENGINE@@ */';
const MODULE_ID = '@local/dsh-midi-analysis';

const ENTRY_ANALYZE = 'analyze.js'; // 导出 analyzeMidi
const ENTRY_REPORT = 'report.js'; // 导出 renderReport / REPORT_SECTIONS

/** 读取一个模块，返回 { id, code, deps } —— code 已改成 require() 形式。 */
async function loadModule(id) {
  if (!/^[\w.-]+\.js$/.test(id)) throw new Error(`非法模块名: ${id}`);
  const source = (await readFile(path.join(LIB_DIR, id), 'utf8')).replace(/\r\n/g, '\n');
  const deps = new Set();
  let code = source;

  // ---- import ----
  // import { a, b as c } from './x.js';
  code = code.replace(/^import\s*\{([\s\S]*?)\}\s*from\s*['"]\.\/([^'"]+)['"];?[ \t]*$/gm, (m, names, spec) => {
    deps.add(spec);
    const binding = names
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => {
        const mm = s.match(/^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/);
        if (!mm) throw new Error(`无法解析 import 说明符 "${s}"（模块 ${id}）`);
        return mm[2] ? `${mm[1]}: ${mm[2]}` : mm[1];
      })
      .join(', ');
    return `const { ${binding} } = __require(${JSON.stringify(spec)});`;
  });
  // import name from './x.js';
  code = code.replace(/^import\s+([A-Za-z_$][\w$]*)\s+from\s*['"]\.\/([^'"]+)['"];?[ \t]*$/gm, (m, name, spec) => {
    deps.add(spec);
    return `const ${name} = ((m) => (m && m.default !== undefined ? m.default : m))(__require(${JSON.stringify(spec)}));`;
  });
  // import * as ns from './x.js';
  code = code.replace(/^import\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s*['"]\.\/([^'"]+)['"];?[ \t]*$/gm, (m, ns, spec) => {
    deps.add(spec);
    return `const ${ns} = __require(${JSON.stringify(spec)});`;
  });

  // ---- export ----
  const exported = [];
  code = code.replace(/^export\s+default\s+([A-Za-z_$][\w$]*)\s*;?[ \t]*$/gm, (m, name) => {
    exported.push(['default', name]);
    return '';
  });
  code = code.replace(/^export\s+(async\s+function|function|class)\s+([A-Za-z_$][\w$]*)/gm, (m, kw, name) => {
    exported.push([name, name]);
    return `${kw} ${name}`;
  });
  code = code.replace(/^export\s+(const|let|var)\s+([A-Za-z_$][\w$]*)/gm, (m, kw, name) => {
    exported.push([name, name]);
    return `${kw} ${name}`;
  });
  // export { a, b as c };
  code = code.replace(/^export\s*\{([\s\S]*?)\}\s*;?[ \t]*$/gm, (m, names) => {
    return names
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => {
        const mm = s.match(/^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/);
        if (!mm) throw new Error(`无法解析 export 列表项 "${s}"（模块 ${id}）`);
        return `__exports[${JSON.stringify(mm[2] || mm[1])}] = ${mm[1]};`;
      })
      .join(' ');
  });

  if (/^\s*(import|export)\b/m.test(code)) {
    const bad = code.split('\n').find((l) => /^\s*(import|export)\b/.test(l));
    throw new Error(`模块 ${id} 仍有未转换的 import/export：${bad}`);
  }
  const tail = exported.map(([as, local]) => `__exports[${JSON.stringify(as)}] = ${local};`).join(' ');
  const wrapped = `'use strict';\n${code}\n${tail}`;
  return { id, code: wrapped, deps: [...deps] };
}

/** 从入口出发按依赖顺序（被依赖者在前）收集所有模块。 */
async function collect() {
  const order = [];
  const seen = new Map(); // id -> 'visiting' | 'done'
  async function visit(id) {
    const state = seen.get(id);
    if (state === 'done') return;
    if (state === 'visiting') throw new Error(`检测到循环依赖：${id}`);
    seen.set(id, 'visiting');
    const mod = await loadModule(id);
    for (const dep of mod.deps) await visit(dep);
    seen.set(id, 'done');
    order.push(mod);
  }
  await visit(ENTRY_ANALYZE);
  await visit(ENTRY_REPORT);
  return order;
}

function buildEngineSnippet(modules) {
  const lines = [];
  lines.push('/* ===== 以下由 scripts/build-client.mjs 自动生成（来自 lib/），请勿手改 ===== */');
  lines.push('const __midiEngine = (() => {');
  lines.push('  const __modules = Object.create(null);');
  for (const mod of modules) {
    lines.push(`  // ---- lib/${mod.id} ----`);
    lines.push(`  __modules[${JSON.stringify(mod.id)}] = function (__exports, __require) {`);
    lines.push(mod.code.split('\n').map((l) => (l ? '    ' + l : l)).join('\n'));
    lines.push('  };');
  }
  lines.push('  const __cache = Object.create(null);');
  lines.push('  function __require(id) {');
  lines.push('    const hit = __cache[id];');
  lines.push('    if (hit) return hit.exports;');
  lines.push('    const def = __modules[id];');
  lines.push("    if (!def) throw new Error('MIDI 引擎模块缺失: ' + id);");
  lines.push('    const exp = {};');
  lines.push('    __cache[id] = { exports: exp };');
  lines.push('    def(exp, __require);');
  lines.push('    return exp;');
  lines.push('  }');
  lines.push(`  const analyze = __require(${JSON.stringify(ENTRY_ANALYZE)});`);
  lines.push(`  const report = __require(${JSON.stringify(ENTRY_REPORT)});`);
  lines.push("  const errors = __require('errors.js');");
  lines.push('  return {');
  lines.push('    analyzeMidi: analyze.analyzeMidi,');
  lines.push('    renderReport: report.renderReport,');
  lines.push('    REPORT_SECTIONS: report.REPORT_SECTIONS.slice(),');
  lines.push('    MidiError: errors.MidiError,');
  lines.push('  };');
  lines.push('})();');
  lines.push('/* ===== 自动生成部分结束 ===== */');
  return lines.join('\n');
}

/** 生成打包后的 client.js 文本（不写盘），测试用它校验仓库里的产物是否为最新。 */
export async function buildClientSource() {
  const modules = await collect();
  const src = (await readFile(SRC_FILE, 'utf8')).replace(/\r\n/g, '\n');
  const hits = src.split(PLACEHOLDER).length - 1;
  if (hits !== 1) throw new Error(`src/client.js 中应恰好有一个 ${PLACEHOLDER} 占位符，实际 ${hits} 个`);
  if (!src.includes(`id: '${MODULE_ID}'`)) throw new Error(`src/client.js 的模块 id 必须是 ${MODULE_ID}`);
  const out = src.replace(PLACEHOLDER, () => buildEngineSnippet(modules));
  // 语法自检：不执行，只编译。
  new vm.Script(out, { filename: 'client.js' });
  return { out, modules };
}

async function main() {
  const { out, modules } = await buildClientSource();
  await writeFile(OUT_FILE, out, 'utf8');
  const total = Buffer.byteLength(out, 'utf8');
  console.log(`built client.js: ${modules.length} engine modules inlined (${modules.map((m) => m.id).join(', ')}), ${(total / 1024).toFixed(1)} KiB`);
}

// 只有直接运行本脚本时才写盘；被测试 import 时只提供 buildClientSource。
const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const isDirectRun = invokedPath !== '' && invokedPath.toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();
if (isDirectRun) {
  main().catch((err) => {
    console.error(err && err.stack ? err.stack : err);
    process.exitCode = 1;
  });
}
