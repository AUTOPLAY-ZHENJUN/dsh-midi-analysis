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
    /* @@MIDI_ENGINE@@ */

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
