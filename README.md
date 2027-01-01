# MIDI 分析（DSH 插件）

仓库：<https://github.com/AUTOPLAY-ZHENJUN/dsh-midi-analysis>

为 DeepSeek Harness（DSH）提供 MIDI 调性与旋律分析的本地插件，包含两部分，受**同一个插件开关**控制：

- **Host 工具 `midi_analyze`**：助手在对话中调用，读取本地标准 MIDI 文件（`.mid` / `.midi`），返回中文结构化分析报告。
- **侧栏「MIDI 分析」分析台**：插件启用后，左侧栏出现音符图标的入口；在页面里拖入或选择 MIDI 文件，在浏览器本地完成同样的分析，并渲染为可复制、可下载的 Markdown 报告。

**默认禁用**：安装后不会自动加载；只有手动打开开关后，工具与侧栏入口才会出现，关闭即全部卸载。

- 纯本地、只读：不联网、不调用外部服务、不上传文件（分析台只在用户点击「下载」时才把报告保存到本地）。
- 零第三方依赖：引擎是纯 JavaScript；Host 侧只用 `node:` 内置模块；客户端 bundle 也不依赖任何 npm 包。Host 入口不 import 任何宿主包（`@deepseek-ai/dsh-tools` 等）。

> 为什么不用 `defineTool`：插件以本地链接目录方式装进 profile 时，宿主包无法从插件目录解析；而且宿主 `defineTool` 的参数 DSL 不支持数值范围约束、输出 value DSL 不接受根级 `required` 数组。因此 `lib/tool.js` 直接返回纯注册对象（自校验参数、`output.schema` 用标准 JSON Schema），由 `ctx.tools.register(...)` 注册。

## 分析内容

| 分节（`sections` 键） | 内容 |
| --- | --- |
| 速览（始终随全部分节出现） | 按置信度排序的要点发现：调性倾向、终止式、旋律特征、律动、结构等 |
| `key` 调性 | 候选排序与得分、调号对照（一致 / 关系大小调 / 真不一致）、终止式/骨干音线索、转调时间线 |
| `harmony` 和声 | 逐段和弦标记（符号/级数/低音/置信度）、正格/变格/阻碍/半终止、已解决的副属、证据充分的借用和弦、持续音、重复进行、低音与分解和弦 |
| `melody` 旋律 | 选出最像主旋律的轨道（单轨复调则退回天际线提取）、音域/音级分布/音程、动机重复、乐句与音符明细 |
| `rhythm` 律动与织体 | 拍号/速度及变化、切分与摇摆、微时序、柱式/复调织体、音区分布、鼓组型（四踩、反拍） |
| `tracks` 轨道一览 | 每轨角色（旋律/和声/低音/鼓/空轨）、通道、音色号、音域、多声占比、解析统计 |
| `form` 结构（相似性） | 按小节块的轮廓相似度切分 A/B 段、重复比例与完整度 |
| `data` 数据与可靠性 | 解析警告、截断/孤立音符统计、各项指标可信度与降级原因 |

## 手动开启 / 关闭

1. 打开 DSH 的 **插件 / Plugins** 面板，找到 **MIDI 分析 / MIDI analysis**。
2. 打开开关。插件行在清单里是 `disabled: true`，所以安装后默认不激活：未开启时不会注册工具，也不会显示侧栏入口。
3. 开启后：左侧栏出现带音符图标的 **MIDI 分析** 入口（位于「免费搜索」与「更多」之间；当前桌面端 0.4.0-rc.1 实测）；点击即打开「MIDI 分析台」。同时 `midi_analyze` 进入工具列表，如果当前会话还没有它，新开一个会话即可。
4. 再次关闭开关：侧栏入口消失，工具立即卸载（工具与面板都通过 effect 注册，随插件停用一起清理）。

## 左侧栏分析台

1. 点击左侧栏的 **MIDI 分析**，打开「MIDI 分析台」。
2. **选择文件**：把 `.mid` / `.midi` 拖到虚线区域，或点击该区域在弹出的文件选择框里选择。单文件不超过 32 MB；非 MIDI 扩展名、超过大小上限、损坏文件都会就地给出明确原因，不会让页面崩溃。
3. **选项**：
   - 详略：`摘要`（默认，精简速览）或 `完整`（全部候选、全部小节/乐句与音符表）。
   - 报告长度：返回报告的最大字符数（与工具相同的 400–60000 上限区间，默认 40,000）。
   - 分节：调性 / 和声 / 旋律 / 律动 / 轨道 / 曲式 / 数据，可只保留关心的章节；至少要保留一个，全选等于完整报告。
4. **开始分析**：报告按章节渲染为标题、段落、列表与表格。只改选项不会自动重算，旧报告会被标为已过期，点击「开始分析」后按新选项重算。
5. **复制 Markdown / 下载 .md**：复制到剪贴板，或下载为 `<原文件名>.analysis.md`。
6. **并发与清理**：分析进行中再次选文件、清除或离开页面，在途结果会被丢弃，不会覆盖新状态；离开页面不会留下计时器。刷新页面后不保留上次状态。

所有分析都在本页本地完成：页面用浏览器 File API 读取字节，直接交给与 `midi_analyze` 相同的引擎，不向服务器发送文件，也不写入任何存储。

## 使用 `midi_analyze` 工具

直接对助手说「分析一下 `xxx.mid` 的调性和旋律，并说说和弦走向」即可；助手会调用：

```json
{ "path": "test/fixtures/c-major.mid", "detail": "summary" }
```

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `path` | 是 | MIDI 文件路径；绝对路径，或相对当前会话工作目录。带引号的路径会自动去掉引号。 |
| `detail` | 否 | `summary`（默认）精简速览；`full` 列出全部候选、全部小节/乐句与完整音符表（含时值、力度）。 |
| `sections` | 否 | 只取关心的分节，逗号或空格分隔，如 `"key,melody"`。省略=全部分节；指定后不显示「速览」发现列表；全是不认识的键名时退回全部分节。 |
| `maxChars` | 否 | 返回报告字符上限（400–60000，默认 16000）。超出时在行边界截断并注明原文长度。 |

示例：

```json
{ "path": "D:/music/song.mid", "detail": "full", "sections": "key,harmony,form", "maxChars": 12000 }
{ "path": "test/fixtures/a-minor.mid", "sections": "melody" }
```

## 结果怎么读

- **全部结论都是基于记谱数据的统计/启发式推断**：不收听音频、不识别真实音色，调性/和弦/旋律/终止式/转调/段落都是线索而非事实；置信度只是相对指标，请结合听感核对。
- 文件内声明了调号时，报告会分三种情况对照：**一致**（同主音同调式）、**关系大小调**（如声明 A 大调、判定 F# 小调，共用 3 个升号，互不矛盾）、**不一致**（才提示可能是移调记谱、调号未更新或判定错误）。依据：MIDI 的调号元事件只记录升降号数量，不区分关系大小调。
- 和弦标注口径：和弦名是逐拍音组的启发式拟合，模板的**判别音**（三音/挂留音、七音等）必须实际发声，缺三音的 F#–C#–E# 会标成五度和弦而不是 F#maj7；副属和弦只标注**紧接解决到目标和弦**的情形（未解决的属七变化和弦不贴标签）；借用和弦要求**变化音确实在发声**（只是理论上属于该模板不算），且和弦需持续至少 1 拍、置信度不低于 0.55。报告末尾会注明这一口径。
- 纯鼓文件（只有通道 10）会明确报告「无可用调性/和声/旋律」，只给律动与鼓组线索。
- 解析容错：运行状态（running status）、velocity 0 收音、延音踏板 CC64、变拍、变速、SMPTE 时间基准、轨道名编码（UTF-8 / Latin-1 / GBK 回退）；损坏或截断的文件尽量给出警告与已解析结果，而不是直接崩溃。SMF format 2 会把独立序列当同时发声合并，并在警告里说明可靠性低。
- 硬上限（超过会明确报错，不会悄悄截断数据）：文件 32 MB、事件 2,000,000、音符 400,000、轨道 1,024。分析是同步 CPU 计算，MIDI 很紧凑，超大文件请先在外部裁剪。

## 安装

- 在 DSH 里让助手用插件管理器安装（`plugin_manager` → `install_bundle`）：spec 填本目录的绝对路径，或 GitHub 仓库地址 `https://github.com/AUTOPLAY-ZHENJUN/dsh-midi-analysis`。`package.json` 已声明 `dsh.bundle.patch` 与 `dsh.client`，安装后插件行 id 为 `midi-analysis`，包名 `@local/dsh-midi-analysis`。
- 手动克隆：`git clone https://github.com/AUTOPLAY-ZHENJUN/dsh-midi-analysis.git`，然后让助手把克隆下来的目录安装为 bundle。
- 安装完成后按上文「手动开启 / 关闭」打开开关即可；不要手改 profile 的 `node_modules` 或 `cordis.patch.yml`。
- 运行要求：DSH `^0.4.0-rc.1`；现代浏览器（File / Blob / Clipboard API，DSH 桌面端内置的 WebView 已实测可显示与点击）。

## 构建与自测

引擎与客户端测试共 **53 项断言**（引擎 42 + 客户端 11），全部通过。

```powershell
cd midi-analysis-plugin
npm run build:client      # 修改 src/client.js 或 lib/*.js 后重新生成 client.js
npm test                  # = test:engine + test:client
npm run test:client
npm run fixtures          # 重新生成 test/fixtures/*.mid
```

`scripts/build-client.mjs` 是零依赖打包器：把 `lib/` 引擎与 `src/client.js` 打成一个 `client.js`（浏览器端单文件，通过 `window.__ModuleLoader__.load` 注册）。`client.js` 是生成产物但已提交进仓库，安装后不需要构建；**不要手改 `client.js`，改源码后重新运行 `build:client`**。客户端测试会校验仓库里的 `client.js` 与重新打包的结果逐字节一致，防止产物过期。

没有安装 Node.js 时，可以借用 DSH 桌面端内置的 Electron 运行测试/脚本（把路径换成你自己的 DSH 可执行文件）：

```powershell
$env:ELECTRON_RUN_AS_NODE = '1'
& "<DSH 安装目录>\DeepSeek Harness.exe" test\run-tests.mjs
& "<DSH 安装目录>\DeepSeek Harness.exe" test\client-tests.mjs
& "<DSH 安装目录>\DeepSeek Harness.exe" scripts\build-client.mjs
```

客户端测试的做法：用 `vm` 在沙箱里执行打包产物，只注入假的 `window.__ModuleLoader__`、受控的 `setTimeout`、极简的 React hooks 实现（`useState`/`useRef`/`useEffect`）和最小 DOM 桩，**不提供 `Buffer`、`process`、`require`**，以此证明 bundle 不依赖 Node 专属能力。覆盖：注册 id/侧栏与主面板注册、zh/en 文案键对齐、待机态、选文件→分析→渲染→复制/下载全流程、选项变更后的过期与重算、分节最少保留一个、非 MIDI/超大/损坏文件的错误与恢复、拖放与键盘操作、并发切文件/清除/卸载时在途结果不覆盖新状态。

引擎测试覆盖的健壮性要点：空文件/非 MIDI/纯文本/截断文件分别给出明确错误或带警告的报告；运行状态、零力度收音、延音踏板、变拍变速均有用例；非法参数（缺 `path`、空串、控制字符、非法 `detail`/`sections`/`maxChars`）统一报 `ToolArgsError`（`code: INVALID_ARGS`）；`maxChars` 越界会被夹取；已取消的 signal 会中止；`output.render` 输出 `[{type:"text", text}]`；插件入口与 `lib/tool.js` 的 import 只能是 `node:` 内置模块或相对路径（测试会扫描源码，防止再次引入宿主包导致激活失败）。
调性与和声口径的回归用例：A 大调声明 + F# 小调判定必须报「关系大小调」而不是「不一致」；缺三音的 F#–C#–E# 不得判成 F#maj7、B–F#–A 不得判成 B7；借用标签要求变化音实际发声（F# 小调缺 A# 的 muI7 不标，A# 真发声的 F#maj7 才标）；短于 1 拍或低置信度的过路和弦不贴功能标签；D7→G 标 `V7/V` 且注明解决，A7→F 与悬空属七不标副属也不重复贴借用标签。

`test/fixtures/` 提供 9 个可试用的样本：`c-major.mid`（I–IV–V–I + 旋律）、`a-minor.mid`（和声小调 V 的 Am–Dm–E–Am + 低音）、`meter-change.mid`（3/4→2/4）、`tempo-change.mid`（120→60 bpm）、`sustain.mid`（踏板延音）、`running-status.mid`（运行状态 + 零力度收音）、`drum-only.mid`（纯鼓）、`piano-poly.mid`（单轨复调钢琴，天际线提取）、`truncated.mid`（截断容错）。

## 目录结构

```
index.js               Host 入口：name/inject/apply，向 ctx.tools.register 注册工具并返回 disposer
client.js              由 scripts/build-client.mjs 生成的客户端 bundle（含引擎副本），不要手改
cordis.patch.yml       插件行（disabled: true，默认不激活）
locale/{zh,en}.json    面板标题与说明
icon.svg               插件图标
src/
  client.js            侧栏分析台源码：i18n、Markdown 报告渲染、React 组件、样式、apply（注册 locale/侧栏/主面板）
scripts/
  build-client.mjs     零依赖打包器：lib 引擎 + src/client.js → client.js
lib/
  tool.js              Host 工具定义（纯对象）：参数校验、路径清理、读取限额、取消、错误分类
  analyze.js           引擎编排：analyzeMidi(buffer, { fileName, limits })
  report.js            中文 Markdown 报告渲染（纯函数）
  smf.js               SMF 解析器（容错 + 上限）
  diagnostics.js       解析与数据可靠性诊断
  theory.js            音名/音级/十二平均律等乐理工具
  key.js               调性评分、候选排序、转调时间线
  harmony.js           拍位和弦识别、分段、终止式、副属/借用、低音
  melody.js            旋律轨选取、天际线、乐句、动机、叠加
  rhythm.js            律动、织体、音区、鼓组
  form.js              结构相似性分块
  findings.js          要点发现
  errors.js            MidiError / ArgError
test/
  midi-builder.mjs     测试用 MIDI 构造器
  fixtures.mjs         样本定义（同时也是 test/fixtures/*.mid 的来源）
  run-tests.mjs        引擎/工具测试
  client-tests.mjs     客户端注册与交互测试
  make-fixtures.mjs    写出样本文件
  fixtures/*.mid       生成的样本
```

引擎（`lib/analyze.js`、`lib/report.js`）不依赖 DSH 也不依赖浏览器，可在普通 Node 或浏览器里单独使用：`analyzeMidi(bytes, { fileName })` 返回纯数据对象，`renderReport(analysis, { detail, sections, maxChars })` 返回 Markdown 文本。
