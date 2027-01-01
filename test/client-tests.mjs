/**
 * Client bundle tests (侧栏入口 + 浏览器分析台)。
 *
 * 在 Node / Electron（ELECTRON_RUN_AS_NODE=1）下用 vm 载入真实的 client.js 产物，
 * 用最小假 React（useState/useRef/useEffect/memo/createElement）与假 ctx 驱动
 * 插件的 apply()、侧栏注册和页面组件；沙箱里故意不提供 Buffer / process / require，
 * 以证明内联引擎在浏览器环境（只有 Uint8Array/ArrayBuffer）可以运行。
 *
 *   node test/client-tests.mjs
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { buildClientSource } from '../scripts/build-client.mjs';
import { REPORT_SECTIONS } from '../lib/report.js';
import { makeCMajor, makeAMinor } from './fixtures.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const BUNDLE_PATH = path.join(ROOT, 'client.js');
const MODULE_ID = '@local/dsh-midi-analysis';
const NS = 'midiAnalysis';
const PANEL_ID = 'midi-analysis';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0, failed = 0;
const failures = [];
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

// ---------------------------------------------------------------------------
// 假 React（hooks 按调用顺序存放在 inst.hooks 里；setState 只改值，测试里手动重渲染）
// ---------------------------------------------------------------------------
function createReact() {
  const ctrl = { inst: null };
  const depsChanged = (prev, next) => {
    if (!prev || !next) return true;
    if (prev.length !== next.length) return true;
    for (let i = 0; i < prev.length; i++) if (!Object.is(prev[i], next[i])) return true;
    return false;
  };
  const React = {
    createElement(type, props, ...children) {
      return {
        type,
        props: props || {},
        children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false && c !== true),
      };
    },
    memo(comp) { return comp; },
    useState(init) {
      const inst = ctrl.inst;
      const i = inst.cursor++;
      if (!(i in inst.hooks)) inst.hooks[i] = { kind: 'state', value: typeof init === 'function' ? init() : init };
      const slot = inst.hooks[i];
      const set = (updater) => { slot.value = typeof updater === 'function' ? updater(slot.value) : updater; };
      return [slot.value, set];
    },
    useRef(init) {
      const inst = ctrl.inst;
      const i = inst.cursor++;
      if (!(i in inst.hooks)) inst.hooks[i] = { kind: 'ref', current: init };
      return inst.hooks[i];
    },
    useEffect(fn, deps) {
      const inst = ctrl.inst;
      const i = inst.cursor++;
      const prev = inst.hooks[i];
      if (!prev || depsChanged(prev.deps, deps)) {
        inst.pending.push({ index: i, fn, deps: deps ? deps.slice() : null, prev });
      }
    },
  };
  function mount() { return { hooks: [], cursor: 0, pending: [], tree: null, mounted: true }; }
  function render(inst, Component, props) {
    inst.cursor = 0;
    inst.pending = [];
    const prevInst = ctrl.inst;
    ctrl.inst = inst;
    let tree;
    try { tree = Component(props); } finally { ctrl.inst = prevInst; }
    for (const p of inst.pending) {
      if (p.prev && typeof p.prev.cleanup === 'function') p.prev.cleanup();
      const cleanup = p.fn();
      inst.hooks[p.index] = { kind: 'effect', deps: p.deps, cleanup: typeof cleanup === 'function' ? cleanup : null };
    }
    inst.tree = tree;
    return tree;
  }
  function unmount(inst) {
    for (const hook of inst.hooks) {
      if (hook && hook.kind === 'effect' && typeof hook.cleanup === 'function') { hook.cleanup(); hook.cleanup = null; }
    }
    inst.mounted = false;
  }
  return { React, ctrl, mount, render, unmount };
}

// ---------------------------------------------------------------------------
// 树遍历工具：把函数组件展开成宿主元素，便于按 className / 文本查找
// ---------------------------------------------------------------------------
function expand(node) {
  if (node === null || node === undefined || node === false || node === true) return null;
  if (typeof node === 'string' || typeof node === 'number') return node;
  if (Array.isArray(node)) return node.map(expand);
  if (typeof node.type === 'function') return expand(node.type({ ...node.props, children: node.children }));
  return { ...node, children: (node.children || []).map(expand) };
}
function walk(node, out = []) {
  if (node && typeof node === 'object') {
    if (Array.isArray(node)) { for (const n of node) walk(n, out); }
    else { out.push(node); for (const c of node.children || []) walk(c, out); }
  }
  return out;
}
function textOf(node) {
  if (node === null || node === undefined) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  return (node.children || []).map(textOf).join('');
}
function hasClass(node, cls) {
  return !!node && typeof node.props === 'object' && typeof node.props.className === 'string' && node.props.className.split(/\s+/).includes(cls);
}
function allByClass(tree, cls) { return walk(tree).filter((n) => hasClass(n, cls)); }
function buttonByText(tree, text) { return walk(tree).find((n) => n.type === 'button' && textOf(n) === text); }
function inputOf(tree) { return walk(tree).find((n) => n.type === 'input' && n.props.type === 'file'); }

// ---------------------------------------------------------------------------
// 假文件 / 上下文
// ---------------------------------------------------------------------------
function fakeFile(name, bytes) {
  const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  return { name, size: bytes.length, arrayBuffer: async () => ab };
}
/** arrayBuffer() 要等 release() 之后才返回的文件，用来测试在途结果的作废逻辑。 */
function deferredFile(name, bytes) {
  let release;
  const gate = new Promise((res) => { release = res; });
  const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const file = { name, size: bytes.length, arrayBuffer: async () => { await gate; return ab; } };
  return { file, release: () => release() };
}

function createEnv(code) {
  const p = createReact();
  const captured = { def: null, copied: [], blobs: [], anchors: [] };
  const documentStub = {
    createElement(tag) {
      const el = {
        tag, value: '', style: {}, attrs: {}, clicked: 0, removed: 0,
        setAttribute(k, v) { this.attrs[k] = v; },
        select() {},
        click() { this.clicked++; },
        remove() { this.removed++; },
      };
      if (tag === 'a') captured.anchors.push(el);
      return el;
    },
    body: { appendChild() {}, removeChild() {} },
    execCommand() { return false; },
  };
  const sandbox = {
    window: { __ModuleLoader__: { load(def) { captured.def = def; } } },
    // 组件里为了先画出「分析中」再同步计算而设的 40ms 定时器，测试里压到 20ms 以内
    setTimeout: (fn, ms) => setTimeout(fn, Math.min(Number(ms) || 0, 20)),
    clearTimeout,
    console,
    navigator: { clipboard: { writeText: async (text) => { captured.copied.push(text); } } },
    document: documentStub,
    Blob: globalThis.Blob,
    URL: {
      createObjectURL(blob) { captured.blobs.push(blob); return 'blob:fake'; },
      revokeObjectURL() {},
    },
  };
  const context = vm.createContext(sandbox);
  // 沙箱里没有 Buffer / process / module / exports / require：浏览器端引擎若依赖它们，这里会直接抛错
  new vm.Script(code, { filename: 'client.js' }).runInContext(context);
  return { p, captured, sandbox, def: captured.def, context };
}

function createCtx() {
  const state = { slots: [], injects: [], locales: {}, effects: [] };
  const ctx = {
    effect(fn, label) {
      const dispose = fn();
      state.effects.push({ label, dispose });
      return dispose;
    },
    locale: {
      register(ns, dicts) { state.locales[ns] = dicts; return () => { delete state.locales[ns]; }; },
      bind(ns) {
        return (key) => {
          const d = state.locales[ns];
          return (d && d.zh && d.zh[key]) || String(key);
        };
      },
    },
    slots: {
      inject(name, fn) { state.injects.push(name); return fn(); },
      register(options, Component) {
        const entry = { options, Component };
        state.slots.push(entry);
        return () => { const i = state.slots.indexOf(entry); if (i >= 0) state.slots.splice(i, 1); };
      },
    },
  };
  return { ctx, state };
}

/** 载入 client.js → 取 factory → 套假 ctx → 挂载 main 面板页面。 */
async function createApp() {
  const code = await readFile(BUNDLE_PATH, 'utf8');
  const env = createEnv(code);
  const plugin = env.def.factory((id) => {
    assert.equal(id, 'react', 'client 只应 require("react")，不应依赖其他模块');
    return env.p.React;
  });
  const { ctx, state: ctxState } = createCtx();
  plugin.apply(ctx);
  const t = ctx.locale.bind(NS);
  const main = ctxState.slots.find((e) => e.options.name === 'main');
  const inst = env.p.mount();
  const page = {
    inst, t,
    Component: main.Component,
    render(t2) { return expand(env.p.render(inst, main.Component, { t: t2 || t })); },
    state() { return inst.hooks[0].value; },
    tree() { return expand(inst.tree); },
  };
  return { code, env, plugin, ctx, ctxState, t, page };
}

async function waitSettled(page, timeoutMs = 4000) {
  const start = Date.now();
  for (;;) {
    const st = page.state();
    if (st.status !== 'working') return st;
    if (Date.now() - start > timeoutMs) throw new Error(`analysis did not settle in ${timeoutMs} ms (status=${st.status})`);
    await sleep(8);
  }
}

// ---------------------------------------------------------------------------
// 测试
// ---------------------------------------------------------------------------
console.log('\n[1] Client bundle artifact');

await testAsync('client.js 是语法合法、可执行的模块注册脚本', async () => {
  const code = await readFile(BUNDLE_PATH, 'utf8');
  assert.ok(code.length > 100000, 'bundle should inline the engine (>100 KB)');
  assert.ok(!code.includes('@@MIDI_ENGINE@@'), 'placeholder must be replaced');
  assert.ok(!/^\s*(import|export)\s/m.test(code), 'bundle must not keep ESM import/export statements');
  const { def } = createEnv(code);
  assert.ok(def && typeof def.factory === 'function', 'window.__ModuleLoader__.load must be called with {factory}');
  assert.equal(def.id, MODULE_ID);
});

await testAsync('仓库里的 client.js 与当前源码重新构建的结果一致（产物不过期）', async () => {
  const disk = (await readFile(BUNDLE_PATH, 'utf8')).replace(/\r\n/g, '\n');
  const { out, modules } = await buildClientSource();
  assert.equal(out.replace(/\r\n/g, '\n'), disk, 'client.js is stale: run "node scripts/build-client.mjs"');
  assert.ok(modules.length >= 10, `expected the full engine, got ${modules.length} modules`);
  for (const m of modules) {
    assert.ok(!/(^|[^A-Za-z0-9_$])Buffer\s*\.|(^|[^A-Za-z0-9_$.])process\s*\.|(^|[^A-Za-z0-9_$])require\s*\(/.test(m.code || ''), `engine module ${m.id} must stay runtime-agnostic`);
  }
});

console.log('\n[2] Registration');

await testAsync('apply() 注册 locale、侧栏入口和 main 面板', async () => {
  const { env, plugin, ctxState, page } = await createApp();
  assert.equal(Array.isArray(plugin.inject), true);
  assert.equal([...plugin.inject].join(','), 'slots,locale');
  assert.equal([...ctxState.injects].join(','), 'sidebar.panellist,main');
  assert.equal(ctxState.slots.length, 2);
  assert.equal(ctxState.effects.length, 1);

  const sidebar = ctxState.slots.find((e) => e.options.name === 'sidebar.panellist');
  const main = ctxState.slots.find((e) => e.options.name === 'main');
  assert.ok(sidebar, 'sidebar.panellist entry must be registered');
  assert.ok(main, 'main panel entry must be registered');
  assert.equal(sidebar.options.id, PANEL_ID);
  assert.equal(sidebar.options.locale, NS);
  assert.equal(sidebar.options.label(), 'MIDI 分析');
  assert.equal(typeof sidebar.Component, 'function');
  assert.equal(main.options.key, PANEL_ID, 'main key must equal the sidebar id so clicking the entry opens the page');
  assert.equal(main.options.locale, NS);
  assert.equal(typeof main.Component, 'function');

  // 图标组件就是侧栏要的 svg 根节点（带 size）
  const svg = expand(sidebar.Component({ size: 22 }));
  assert.equal(svg.type, 'svg');
  assert.equal(svg.props.width, 22);
  assert.equal(svg.props.height, 22);
  assert.equal(svg.props['aria-hidden'], true);
  const svgDefault = expand(sidebar.Component({}));
  assert.equal(svgDefault.props.width, 16);
  assert.equal(svgDefault.children.length, 3);
  assert.equal(svg.children.length, 3);

  // 文案表 zh / en 键完全对齐、全部非空
  const dicts = ctxState.locales[NS];
  assert.ok(dicts && dicts.zh && dicts.en, 'zh and en dictionaries must be registered');
  const zk = Object.keys(dicts.zh).sort();
  const ek = Object.keys(dicts.en).sort();
  assert.equal(zk.join(','), ek.join(','));
  assert.equal(zk.length, 49);
  for (const k of zk) {
    assert.equal(typeof dicts.zh[k], 'string');
    assert.equal(typeof dicts.en[k], 'string');
    assert.ok(dicts.zh[k].length > 0 && dicts.en[k].length > 0, `empty string for ${k}`);
  }
  for (const key of REPORT_SECTIONS) assert.ok(dicts.zh[`sec_${key}`] && dicts.en[`sec_${key}`], `missing sec_${key}`);
  for (const n of [16000, 40000, 120000, 0]) assert.ok(dicts.zh[`len_${n}`] && dicts.en[`len_${n}`], `missing len_${n}`);

  // en 文案可独立渲染
  const tEn = (key) => dicts.en[key] || key;
  const treeEn = page.render(tEn);
  assert.equal(textOf(allByClass(treeEn, 'dsh-midi-title')[0]), 'MIDI Analysis Workbench');
  assert.ok(textOf(allByClass(treeEn, 'dsh-midi-badge')[0]).includes('never uploaded'));
  assert.equal(textOf(allByClass(treeEn, 'dsh-midi-drop-title')[0]), 'Drop a MIDI file here, or click to choose');
});

console.log('\n[3] Page: idle → analyze → options → re-analyze');

await testAsync('初始为待机态：标题、说明列表、分析按钮禁用', async () => {
  const { page } = await createApp();
  const tree = page.render();
  assert.equal(allByClass(tree, 'dsh-midi-root').length, 1);
  assert.equal(allByClass(tree, 'dsh-midi-title').length, 1);
  assert.equal(textOf(allByClass(tree, 'dsh-midi-title')[0]), 'MIDI 分析台');
  assert.equal(allByClass(tree, 'dsh-midi-intro').length, 1);
  assert.equal(allByClass(tree, 'dsh-midi-intro-list')[0].children.length, 3);
  assert.equal(allByClass(tree, 'dsh-midi-result').length, 0);
  assert.equal(allByClass(tree, 'dsh-midi-error').length, 0);
  const primary = allByClass(tree, 'dsh-midi-btn-primary');
  assert.equal(primary.length, 1);
  assert.equal(primary[0].props.disabled, true);
  assert.equal(textOf(primary[0]), '开始分析');
  const input = inputOf(tree);
  assert.ok(input, 'hidden file input must exist');
  assert.equal(input.props.accept, '.mid,.midi,audio/midi,audio/x-midi');
  // 7 个分节 chip 默认全选；详情默认摘要；长度默认 40000
  const chips = allByClass(tree, 'dsh-midi-chip');
  assert.equal(chips.length, REPORT_SECTIONS.length);
  assert.ok(chips.every((c) => c.props['aria-pressed'] === true));
  assert.equal(chips.map((c) => textOf(c)).join(','), REPORT_SECTIONS.map((k) => ({ key: '调性', harmony: '和声', melody: '旋律', rhythm: '律动', tracks: '轨道', form: '曲式', data: '数据' }[k])).join(','));
  const seg = allByClass(tree, 'dsh-midi-seg-btn');
  assert.equal(seg.map((b) => textOf(b)).join(','), '摘要,完整');
  assert.equal(seg[0].props['aria-pressed'], true);
  const select = walk(tree).find((n) => n.type === 'select');
  assert.equal(select.props.value, '40000');
  assert.equal(select.children.length, 4);
  // 样式与页脚说明存在
  assert.ok(walk(tree).some((n) => n.type === 'style' && typeof textOf(n) === 'string' && textOf(n).includes('.dsh-midi-root')));
  assert.ok(textOf(allByClass(tree, 'dsh-midi-footnote')[0]).includes('本地'));
});

await testAsync('选择 .mid → 分析中 → 完成：报告标题/表格/列表/元信息都渲染', async () => {
  const { page, env } = await createApp();
  let tree = page.render();
  const file = fakeFile('c-major.mid', makeCMajor());
  const target = { value: 'C:\\fakepath\\c-major.mid', files: [file] };
  inputOf(tree).props.onChange({ target });
  assert.equal(target.value, '', 'input value must be cleared so the same file can be picked again');
  assert.equal(page.state().status, 'working');
  assert.equal(page.state().file, file);

  tree = page.render();
  assert.equal(allByClass(tree, 'dsh-midi-working').length, 1);
  assert.equal(allByClass(tree, 'dsh-midi-btn-primary')[0].props.disabled, true);
  assert.equal(textOf(allByClass(tree, 'dsh-midi-btn-primary')[0]), '分析中…');
  assert.equal(allByClass(tree, 'dsh-midi-file-name').length, 1);
  assert.equal(textOf(allByClass(tree, 'dsh-midi-file-name')[0]), 'c-major.mid');

  const st = await waitSettled(page);
  assert.equal(st.status, 'done', `expected done, got ${st.status}: ${st.error}`);
  tree = page.render();

  assert.equal(allByClass(tree, 'dsh-midi-working').length, 0);
  assert.equal(allByClass(tree, 'dsh-midi-result').length, 1);
  assert.equal(allByClass(tree, 'dsh-midi-error').length, 0);
  assert.equal(allByClass(tree, 'dsh-midi-stale').length, 0);
  const primary = allByClass(tree, 'dsh-midi-btn-primary')[0];
  assert.equal(primary.props.disabled, false);
  assert.equal(textOf(primary), '开始分析');

  const report = page.state().report;
  assert.equal(typeof report, 'string');
  assert.ok(report.startsWith('# MIDI 分析：c-major.mid'), 'report should start with the Markdown title including the file name');
  assert.equal(page.state().reportKey, `summary|40000|${REPORT_SECTIONS.join(',')}`);

  // 元信息 pills
  const keyPill = allByClass(tree, 'dsh-midi-pill-key')[0];
  assert.ok(keyPill);
  assert.ok(textOf(keyPill).startsWith('调性 '));
  assert.ok(textOf(keyPill).length > 3);
  assert.ok(allByClass(tree, 'dsh-midi-pill').length >= 4);
  assert.ok(textOf(allByClass(tree, 'dsh-midi-result-meta')[0]).includes('音符'));
  assert.ok(textOf(allByClass(tree, 'dsh-midi-result-meta')[0]).includes('分析耗时'));

  // Markdown 渲染成真实元素
  const md = allByClass(tree, 'dsh-midi-md')[0];
  assert.ok(md, 'markdown container must render');
  const h1 = allByClass(tree, 'dsh-midi-md-h1');
  assert.equal(h1.length, 1);
  assert.ok(textOf(h1[0]).includes('c-major.mid'));
  const h2 = allByClass(tree, 'dsh-midi-md-h2');
  assert.ok(h2.length >= 1);
  const h2Texts = h2.map((n) => textOf(n));
  assert.ok(h2Texts.some((t) => t.includes('速览') || t.includes('调性')), `unexpected first headings: ${h2Texts.slice(0, 3).join(' | ')}`);
  assert.ok(allByClass(tree, 'dsh-midi-table').length >= 1, 'at least one table should be rendered');
  assert.ok(allByClass(tree, 'dsh-midi-md-list').length >= 1, 'at least one list should be rendered');
  const ths = walk(tree).filter((n) => n.type === 'th');
  assert.ok(ths.length >= 1);
  // 报告里的 **加粗** / `代码` 必须被解析而不是原样显示
  assert.ok(!textOf(md).includes('**'), 'inline bold markers must be parsed away');
  // 隐藏表格分隔行不应当渲染成单元格
  const cells = walk(tree).filter((n) => n.type === 'td' || n.type === 'th').map((n) => textOf(n));
  assert.ok(!cells.some((c) => /^:?-{2,}:?$/.test(c)), 'markdown table separator row must be skipped');

  // 复制
  const copyBtn = buttonByText(tree, '复制 Markdown');
  assert.ok(copyBtn);
  copyBtn.props.onClick();
  await sleep(10);
  tree = page.render();
  assert.equal(env.captured.copied.length, 1);
  assert.equal(env.captured.copied[0], report);
  assert.equal(page.state().copyState, 'ok');
  assert.ok(buttonByText(tree, '已复制 ✓'));

  // 下载
  const dlBtn = buttonByText(tree, '下载 .md');
  assert.ok(dlBtn);
  dlBtn.props.onClick();
  assert.equal(env.captured.blobs.length, 1);
  assert.equal(env.captured.blobs[0].type, 'text/markdown;charset=utf-8');
  assert.equal(await env.captured.blobs[0].text(), report);
  assert.equal(env.captured.anchors.length, 1);
  assert.equal(env.captured.anchors[0].download, 'c-major.analysis.md');
  assert.equal(env.captured.anchors[0].clicked, 1);
  assert.equal(env.captured.anchors[0].removed, 1);
});

await testAsync('切换「完整」/长度/分节 → 显示过期提示 → 重算得到新报告；分节至少保留一个', async () => {
  const { page } = await createApp();
  let tree = page.render();
  inputOf(tree).props.onChange({ target: { value: '', files: [fakeFile('c-major.mid', makeCMajor())] } });
  assert.equal((await waitSettled(page)).status, 'done');
  tree = page.render();
  const reportSummary = page.state().report;
  const reportKeySummary = page.state().reportKey;

  // 切到「完整」：只标脏，不自动重算
  buttonByText(tree, '完整').props.onClick();
  tree = page.render();
  assert.equal(page.state().detail, 'full');
  assert.equal(page.state().report, reportSummary, 'changing an option must not mutate the shown report');
  assert.equal(allByClass(tree, 'dsh-midi-stale').length, 1);
  assert.ok(textOf(allByClass(tree, 'dsh-midi-stale')[0]).includes('选项已修改'));
  assert.equal(buttonByText(tree, '摘要').props['aria-pressed'], false);
  assert.equal(buttonByText(tree, '完整').props['aria-pressed'], true);
  assert.equal(page.state().reportKey, reportKeySummary);

  // 长度改一下再改回来：过期提示随选项键实时变化
  let select = walk(tree).find((n) => n.type === 'select');
  select.props.onChange({ target: { value: '16000' } });
  tree = page.render();
  assert.equal(page.state().maxChars, 16000);
  select = walk(tree).find((n) => n.type === 'select');
  select.props.onChange({ target: { value: '40000' } });
  tree = page.render();
  assert.equal(page.state().maxChars, 40000);
  assert.equal(allByClass(tree, 'dsh-midi-stale').length, 1, 'still stale because detail changed');

  // 重算
  allByClass(tree, 'dsh-midi-btn-primary')[0].props.onClick();
  assert.equal(page.state().status, 'working');
  tree = page.render();
  assert.equal(allByClass(tree, 'dsh-midi-working').length, 1);
  assert.equal((await waitSettled(page)).status, 'done');
  tree = page.render();
  const reportFull = page.state().report;
  assert.notEqual(reportFull, reportSummary);
  assert.ok(reportFull.length >= reportSummary.length);
  assert.equal(page.state().reportKey, `full|40000|${REPORT_SECTIONS.join(',')}`);
  assert.equal(allByClass(tree, 'dsh-midi-stale').length, 0);
  assert.equal(page.state().copyState, 'idle', 'copy state must reset after a new report');
  assert.ok(buttonByText(tree, '复制 Markdown'));
  assert.ok(reportFull.includes('## 旋律'));

  // 取消「旋律」分节 → 过期 → 重算
  buttonByText(tree, '旋律').props.onClick();
  tree = page.render();
  assert.equal(page.state().sections.join(','), REPORT_SECTIONS.filter((k) => k !== 'melody').join(','));
  assert.equal(allByClass(tree, 'dsh-midi-stale').length, 1);
  allByClass(tree, 'dsh-midi-btn-primary')[0].props.onClick();
  assert.equal((await waitSettled(page)).status, 'done');
  tree = page.render();
  const reportNoMelody = page.state().report;
  assert.notEqual(reportNoMelody, reportFull);
  assert.ok(!reportNoMelody.includes('## 旋律'), 'deselected section must be omitted from the report');
  assert.ok(reportNoMelody.includes('## 调性'));
  assert.ok(reportNoMelody.length < reportFull.length);
  assert.equal(page.state().reportKey, `full|40000|${REPORT_SECTIONS.filter((k) => k !== 'melody').join(',')}`);
  assert.equal(allByClass(tree, 'dsh-midi-stale').length, 0);

  // 逐个取消，直到只剩一个；再点最后一个不应被取消
  for (let guard = 0; guard < 10; guard++) {
    const active = allByClass(tree, 'dsh-midi-chip').filter((c) => c.props['aria-pressed'] === true);
    if (active.length <= 1) break;
    active[0].props.onClick();
    tree = page.render();
  }
  let active = allByClass(tree, 'dsh-midi-chip').filter((c) => c.props['aria-pressed'] === true);
  assert.equal(page.state().sections.length, 1);
  assert.equal(active.length, 1);
  const remaining = page.state().sections[0];
  active[0].props.onClick();
  tree = page.render();
  assert.equal(page.state().sections.length, 1, 'the last selected section must not be removable');
  assert.equal(page.state().sections[0], remaining);
  assert.equal(allByClass(tree, 'dsh-midi-chip').filter((c) => c.props['aria-pressed'] === true).length, 1);

  // 全部重新选上，顺序恢复成 REPORT_SECTIONS
  for (let guard = 0; guard < 12; guard++) {
    const off = allByClass(tree, 'dsh-midi-chip').filter((c) => c.props['aria-pressed'] !== true);
    if (!off.length) break;
    off[0].props.onClick();
    tree = page.render();
  }
  assert.equal(page.state().sections.join(','), REPORT_SECTIONS.join(','));

  // 清除：回到待机态，但保留用户的详略/长度/分节偏好
  buttonByText(tree, '清除').props.onClick();
  tree = page.render();
  assert.equal(page.state().status, 'idle');
  assert.equal(page.state().file, null);
  assert.equal(page.state().detail, 'full');
  assert.equal(page.state().maxChars, 40000);
  assert.equal(page.state().sections.length, REPORT_SECTIONS.length);
  assert.equal(allByClass(tree, 'dsh-midi-intro').length, 1);
  assert.equal(allByClass(tree, 'dsh-midi-result').length, 0);
  assert.equal(allByClass(tree, 'dsh-midi-btn-primary')[0].props.disabled, true);
});

console.log('\n[4] Page: input errors and recovery');

await testAsync('拒绝非 MIDI 扩展名与超大文件，并给出可读错误；损坏的 .mid 显示解析错误', async () => {
  const { page } = await createApp();
  let tree = page.render();

  inputOf(tree).props.onChange({ target: { value: '', files: [fakeFile('song.mp3', Buffer.from('ID3 fake mp3 bytes'))] } });
  tree = page.render();
  assert.equal(page.state().status, 'error');
  assert.ok(page.state().error.includes('不是受支持的文件类型'));
  assert.equal(allByClass(tree, 'dsh-midi-error').length, 1);
  assert.equal(allByClass(tree, 'dsh-midi-result').length, 0);
  assert.equal(textOf(allByClass(tree, 'dsh-midi-error-body')[0]), page.state().error);
  assert.equal(allByClass(tree, 'dsh-midi-btn-primary')[0].props.disabled, true, 'no file is held after a rejected pick');

  // 大写扩展名可以接受
  const big = { name: 'big.MID', size: 33 * 1024 * 1024, arrayBuffer: async () => { throw new Error('must not be read'); } };
  inputOf(tree).props.onChange({ target: { value: '', files: [big] } });
  tree = page.render();
  assert.equal(page.state().status, 'error');
  assert.ok(page.state().error.includes('32 MB'));
  assert.equal(page.state().file, null);

  // 损坏的 MIDI：引擎抛出 MidiError，页面展示其 message 而不是 "意外错误"
  inputOf(tree).props.onChange({ target: { value: '', files: [fakeFile('broken.mid', Buffer.from('MThd\u0000\u0000\u0000\u0006garbage', 'latin1'))] } });
  const stBroken = await waitSettled(page);
  tree = page.render();
  assert.equal(stBroken.status, 'error');
  assert.equal(typeof stBroken.error, 'string');
  assert.ok(stBroken.error.length > 0);
  assert.ok(!stBroken.error.includes('意外错误'), `MidiError should be shown verbatim, got: ${stBroken.error}`);
  assert.equal(allByClass(tree, 'dsh-midi-result').length, 0);
  assert.equal(allByClass(tree, 'dsh-midi-error').length, 1);
  // 出错后文件仍在（可重试/可清除）；这里文件是损坏的所以分析按钮可用，但点了会再次报错
  assert.ok(page.state().file);

  // 换成另一个合法文件即可恢复
  inputOf(page.render()).props.onChange({ target: { value: '', files: [fakeFile('a-minor.mid', makeAMinor())] } });
  assert.equal((await waitSettled(page)).status, 'done');
  tree = page.render();
  assert.equal(allByClass(tree, 'dsh-midi-result').length, 1);
  assert.equal(allByClass(tree, 'dsh-midi-error').length, 0);
  assert.ok(page.state().report.startsWith('# MIDI 分析：a-minor.mid'));

  // 已完成后再次选到非 MIDI：旧报告必须清空
  inputOf(tree).props.onChange({ target: { value: '', files: [fakeFile('cover.wav', Buffer.from('RIFFxxxxWAVE'))] } });
  tree = page.render();
  assert.equal(page.state().status, 'error');
  assert.equal(page.state().report, null);
  assert.equal(page.state().analysis, null);
  assert.equal(allByClass(tree, 'dsh-midi-result').length, 0);
  assert.equal(allByClass(tree, 'dsh-midi-error').length, 1);
});

await testAsync('拖放：dragOver 高亮、dragLeave 取消、drop 触发分析；空 drop 不出错', async () => {
  const { page } = await createApp();
  let tree = page.render();
  let drop = allByClass(tree, 'dsh-midi-drop')[0];
  assert.equal(drop.props.role, 'button');
  assert.equal(drop.props.tabIndex, 0);
  const preventDefault = () => {};

  drop.props.onDragOver({ preventDefault });
  tree = page.render();
  drop = allByClass(tree, 'dsh-midi-drop')[0];
  assert.ok(drop.props.className.includes('is-over'));
  drop.props.onDragLeave({ preventDefault });
  tree = page.render();
  drop = allByClass(tree, 'dsh-midi-drop')[0];
  assert.ok(!drop.props.className.includes('is-over'));

  // 空 drop：忽略
  drop.props.onDrop({ preventDefault, dataTransfer: { files: [] } });
  tree = page.render();
  assert.equal(page.state().status, 'idle');

  // 键盘 Enter / Space 不抛错（无真实 input 元素时也是安全的）
  drop.props.onKeyDown({ key: 'Enter', preventDefault });
  drop.props.onKeyDown({ key: ' ', preventDefault });
  drop.props.onKeyDown({ key: 'a', preventDefault });

  // 真实 drop
  drop.props.onDrop({ preventDefault, dataTransfer: { files: [fakeFile('dropped.mid', makeCMajor())] } });
  assert.equal(page.state().status, 'working');
  assert.equal(page.state().file.name, 'dropped.mid');
  assert.equal((await waitSettled(page)).status, 'done');
  tree = page.render();
  assert.equal(allByClass(tree, 'dsh-midi-file-name').length, 1);
  assert.ok(page.state().report.startsWith('# MIDI 分析：dropped.mid'));
});

console.log('\n[5] Page: concurrency guards');

await testAsync('先选 A 再选 B：A 的迟到结果不能覆盖 B 的报告', async () => {
  const { page } = await createApp();
  let tree = page.render();
  const a = deferredFile('first.mid', makeCMajor());
  const b = deferredFile('second.mid', makeAMinor());
  inputOf(tree).props.onChange({ target: { value: '', files: [a.file] } });
  await sleep(35); // 让 A 的定时器触发并停在 await file.arrayBuffer()
  assert.equal(page.state().status, 'working');
  assert.equal(page.state().file, a.file);

  tree = page.render();
  inputOf(tree).props.onChange({ target: { value: '', files: [b.file] } });
  await sleep(35);
  assert.equal(page.state().file, b.file);

  b.release();
  assert.equal((await waitSettled(page)).status, 'done');
  tree = page.render();
  const reportB = page.state().report;
  assert.ok(reportB.startsWith('# MIDI 分析：second.mid'));

  a.release();
  await sleep(35);
  tree = page.render();
  assert.equal(page.state().file, b.file);
  assert.equal(page.state().report, reportB, 'stale result from the first file must be discarded');
  assert.ok(page.state().report.startsWith('# MIDI 分析：second.mid'));
  assert.equal(allByClass(tree, 'dsh-midi-result').length, 1);
  assert.equal(allByClass(tree, 'dsh-midi-error').length, 0);
});

await testAsync('分析途中清除 / 取消面板：在途结果被丢弃且不报错', async () => {
  const { page, env } = await createApp();
  let tree = page.render();
  const c = deferredFile('pending.mid', makeCMajor());
  inputOf(tree).props.onChange({ target: { value: '', files: [c.file] } });
  await sleep(35);
  tree = page.render();
  assert.equal(allByClass(tree, 'dsh-midi-working').length, 1);

  // 清除
  buttonByText(tree, '清除').props.onClick();
  c.release();
  await sleep(35);
  tree = page.render();
  assert.equal(page.state().status, 'idle');
  assert.equal(page.state().report, null);
  assert.equal(allByClass(tree, 'dsh-midi-result').length, 0);
  assert.equal(allByClass(tree, 'dsh-midi-error').length, 0);

  // 卸载面板（关闭插件/切走页面）：cleanup 让在途结果作废
  const d = deferredFile('pending2.mid', makeCMajor());
  inputOf(tree).props.onChange({ target: { value: '', files: [d.file] } });
  await sleep(35);
  env.p.unmount(page.inst);
  d.release();
  await sleep(35);
  assert.equal(page.state().status, 'working', 'result arriving after unmount must be ignored');
  assert.equal(page.state().report, null);
});

console.log('\n[6] Host tool integration still intact');

await testAsync('Host 入口 index.js 仍可加载且工具定义/默认禁用补丁未受影响', async () => {
  const host = await import('../index.js');
  assert.equal(host.name, 'midi-analysis');
  assert.equal(typeof host.apply, 'function');
  assert.equal([...host.inject].join(','), 'tools,workingDirectory');
  const patch = await readFile(path.join(ROOT, 'cordis.patch.yml'), 'utf8');
  assert.ok(patch.includes('disabled: true'), 'plugin must stay disabled by default');
  const pkg = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.exports['./client'], './client.js');
  assert.equal(pkg.dsh.client.platform, 'web');
  assert.equal(pkg.dsh.client.immediately, true);
  assert.ok(Array.isArray(pkg.dsh.client.inject) && pkg.dsh.client.inject.length >= 1);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) {
  for (const f of failures) console.log(`\n--- ${f.name}\n${f.err && f.err.stack ? f.err.stack : f.err}`);
  process.exit(1);
}
