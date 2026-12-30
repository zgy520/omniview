# OmniView 开源项目对照与改进依据

**调研快照：2026-12-28 · `feat/phase2-lightweight-edit`**。前三轮以 `8d4bb833` 为基线，本轮包含随后提交的 `a6d0987a` 左看右记，见 [P2-38](phase2-roadmap.md#phase2-notes-beside)。汇总 Summernote、画布与笔记、Arke 调研，补充轻编辑和各类查看器。本文是证据和设计参考；任务、优先级、批准范围、验收结论分别查 [Phase 1 总表](phase1-roadmap.md#oss-review) 和 [独立分支记录](phase2-roadmap.md#oss-review)。

**提交前核对（`e5a73ab7`）**：[P2-39](phase2-roadmap.md#phase2-excerpt-coverage) 已补各阅读视图摘录与文件管理器右键添加文件，[P2-40](phase2-roadmap.md#phase2-backlinks) 已补文件反向引用、跨笔记本正文搜索和失效来源重新关联。下文的「临时集合批量发送」「页与块之间引用」仍是独立建议。实验记录按上述调研基线保留。

[已复现缺陷](#defects) · [待验证风险](#risks) · [性能证据](#measurements) · [文件管理](#files) · [无限画布](#canvas) · [笔记组织](#notes) · [记事本与轻编辑](#editor) · [查看器](#readers) · [后续取舍](#later) · [联合验收与出处](#evidence)

## 怎么使用这份对照

**最有价值的路径是「找到文件 → 快速判断 → 核对原文 → 整理成笔记 → 带着来源交付」。** 例如排查一次故障：用目录条件找到当天日志，提取错误行，对照表格中的订单号，把记录和 PDF 说明放在同一画布；第二天从摘录返回原行、单元格或页面。途中任何一步悄悄换了日期、来源、文字或复制结果，都会让后面的结论失去依据。

| 评审问题 | 直接看 | 判断标准 |
| --- | --- | --- |
| 什么需要先修？ | D1–D8 | 有最小样例和实际输出。先锁定失败用例，再修对应路径。 |
| 什么影响较大但证据不够？ | R1–R9、M1–M4 | 代码分支、计算和合成负载不等于用户真机故障。先补区分性实验。 |
| 现有功能怎样更好用？ | 五类对照表 | 每行给出来源和应验证的用户收益；「已有」包括分支自测，不能据此签收。 |
| 什么需要另作决策？ | [后续取舍](#later) | 涉及持久化、跨域命令、读取授权、额外依赖或专业引擎时单独评审。 |

D/R/M 是本次调研引用号，便于讨论，不是新任务编号。缺陷来自 OmniView 的实验或代码；「启发」只说明为何核对这条路径，不能据此断言对方已解决同样的边界。链接指向对应项目源码、测试、规范或维护者文档。未对各项目逐一安装跑分。

<a id="defects"></a>
## 1. 已复现，已修复待验收

**D1～D8 已在 [P2-41](phase2-roadmap.md#phase2-oss-defects) 修复，待 [Windows 人工 QA](manual-qa.md#phase2-oss-defects)。** 下表保留修复前的实验记录，源码行号对应调研基线。

复核发现的午夜跳时、异步复制迟到、字面星号和链接文字中括号问题已完成[定向补修](phase2-roadmap.md#phase2-oss-followup)，实机验收见[补充清单](manual-qa.md#phase2-oss-followup)。

### 文件管理与查看器

| 引用与入口 | 最小复现 → 实际结果 | 修复判据与参考 |
| --- | --- | --- |
| **D1 日期筛选错日** · [解析与转换](../apps/desktop/src/components/explorer/filterSyntax.ts#L47-L99)、[IPC 调用](../apps/desktop/src/services/explorerClient.ts#L91-L179) | 直接调用 `parseFilterQuery`、`engineFilterQuery`。`modified:2026-02-29` → 3 月 1 日；`date:2026-04-31` → 5 月 1 日；`modified:2026-13-01` → 2027 年 1 月 1 日。三者都未报无效。 | 检查日历有效性后再换算本地日界；无效条件沿用纠错/按字面查找，不能静默换日。列表和递归搜索结果一致；覆盖闰日、跨夏令时和带引号字面量。启发：[Arke 查询条件][arke-query]。 |
| **D2 小 JSON 树同名节点联动** · [路径与展开状态](../apps/desktop/src/components/text/JsonTreeView.tsx#L269-L329) | 渲染 `{"a":{"foo":1},"a":{"bar":2}}`，折到第一级，**单击第二个** `a`。原来两个 `$.a` 都收起，点击后 `$.a.foo` 和 `$.a.bar` 同时出现。 | 展开键用能区分兄弟节点的内部身份；展示路径仍可读。只展开第二个；折叠、左键回父、面包屑、定位原文分别回归。大 JSON 已按索引定位，勿把小树问题推广到大树。启发：[svelte-jsoneditor 导航][json-editor]、[JSON-03](phase1-roadmap.md#data)。 |
| **D3 复制未执行却报成功** · [CSV 单元格](../apps/desktop/src/components/text/CsvTableView.tsx#L355-L364)、[JSON](../apps/desktop/src/components/text/JsonTreeView.tsx#L607-L610) | 在 jsdom 中 `navigator.clipboard` 不存在。选择 CSV 单元格 `abc` 后点复制、在小 JSON 树点格式化复制，两处均出现 `text_viewer.json_copied`（已复制）。 | 仅本次写入成功后提示；不可用、拒绝、迟到、卸载分别验证。用户能保留原选区重试。[XML](../apps/desktop/src/components/text/XmlTreeView.tsx#L85-L88) 有同型代码，尚未动态复现。参考本项目 [日志复制反馈](../apps/desktop/src/components/text/LogInspectorDrawer.tsx#L95-L105)；[csvlens][csvlens] 启发单元格交接场景。 |

### 画布与笔记组织

| 引用与入口 | 最小复现 → 实际结果 | 修复判据与参考 |
| --- | --- | --- |
| **D4 粗斜体组合失真** · [序列化](../apps/desktop/src/components/canvas/wysiwygMarkdown.ts#L522-L587)、[解析](../apps/desktop/src/components/canvas/wysiwygMarkdown.ts#L115-L215) | 用真实 `domToMarkdown → markdownToSafeDom` 往返。`<strong><em>重点</em></strong>` 存成 `***重点***`，恢复为两侧可见星号围住粗体，丢斜体。粗体中仅中间两字斜体也会错位。 | 比较可见文字与每段格式集合，不比较 HTML 标签顺序。交换施加顺序、部分重叠、纯字面星号和代码区均需测。参考 [Lexical 格式状态][lex-state]、[Joplin 往返限制][joplin-rich]。 |
| **D5 链接目标或文字失真** · [编辑态解析](../apps/desktop/src/components/canvas/wysiwygMarkdown.ts#L162-L184)、[静态渲染](../apps/desktop/src/components/canvas/blocks/RichTextBlock.tsx#L121-L179) | 同一往返中，带标题的 `https://example.org/wiki/Java_(platform)` 丢掉目标末尾 `)`，右括号掉到链接外；`<a href="https://example.org"><strong>参考</strong></a>` 恢复后出现字面 `**参考**`。 | 标签和 URL 分开处理，平衡括号与句末标点分清。核对实际 `href`、可见文字及样式，保持 HTTP(S) 白名单。编辑态已复现，静态态和导出另测。参考 [Tiptap 链接处理][tip-link]。 |
| **D6 最近删除读取失败被当成空** · [加载](../apps/desktop/src/components/canvas/NotesSidebarTree.tsx#L259-L267)、[显示](../apps/desktop/src/components/canvas/NotesSidebarTree.tsx#L1292-L1298) | 给 `NotesSidebarTree` 传拒绝的 `onLoadTrash`，打开回收站，实际显示 `notes.trash_empty`。这是错误反馈，不是已经丢失数据的证据。 | 区分读取中、确实为空、读取失败，失败可重试；关闭重开后旧应答不得覆盖新列表。恢复失败保留条目。启发：[QOwnNotes 回收站][qown]、[Joplin 保留当前版本的恢复方式][joplin-history]。 |

### 记事本与轻编辑

| 引用与入口 | 最小复现 → 实际结果 | 修复判据与参考 |
| --- | --- | --- |
| **D7 Markdown 大纲漏字、漏标题** · [extractMarkdownHeadings](../apps/desktop/src/components/editor/markdownHelpers.ts#L91-L128) | 依次输入四行 `# C#`、`## 标题 ##`、四个空格加 `~~~`、`# 后文`。大纲仅返回 `C`、`标题`。标题正文的 `#` 被删，过度缩进的围栏被当作有效起点。 | 有效尾标记才去掉；按代码围栏的缩进、闭合规则识别。对照 [CommonMark ATX 与围栏规范][commonmark]，与只读预览逐项比标题和原行号。 |
| **D8 Markdown 命令丢次选区** · [编辑器多选](../apps/desktop/src/components/editor/LightweightTextEditor.tsx#L577)、[格式命令](../apps/desktop/src/components/editor/markdownHelpers.ts#L13-L85) | CodeMirror `EditorState` 开启多选，内容 `one two`，范围 `[0,3)`、`[4,7)`。分别调用加粗与插入链接，得到 `**one** two`、`[one](url) two`，两次都只剩一个选区。 | 支持批量的命令按选区计算变更且一次撤销；不支持的命令应明确禁用并保留所有选区。回归反向选区、中文、空光标、相邻标记。参考 [CodeMirror changeByRange][cm-state]、[Helix 多选][helix]。 |

<a id="risks"></a>
## 2. 有代码依据，需验证后再定性

**R1～R3 已在 [P2-42](phase2-roadmap.md#phase2-oss-transfer) 修复，R4、R5 见 [P2-44](phase2-roadmap.md#phase2-oss-scan)，R6、R8 见 [P2-43](phase2-roadmap.md#phase2-oss-paste) 与 [P2-45](phase2-roadmap.md#phase2-export-missing)，均待 Windows 人工 QA。R7 暂缓，R9 待真机。** 下表保留修复前的依据，源码行号对应调研基线。

| 引用 | 当前依据、可能影响 | 最小验证与判断 | 启发 |
| --- | --- | --- | --- |
| **R1 剪切部分成功** | [收尾条件](../apps/desktop/src/components/explorer/ExplorerView.tsx#L2549-L2582)在非取消且有完成或跳过项时清空整批；取消时又可能保留已移动项。 | 隔离目录剪切 A/B/C，A 成功、B 被占用、C 跳过，再解除占用粘贴；另测中途取消。成功项不重复，失败项可重试，明确区分用户跳过。已有[部分失败测试](../apps/desktop/src/__tests__/explorerTransferAndRebind.test.tsx#L611-L663)用的是复制。 | [Arke #2703][arke-release] |
| **R2 旧任务清掉新剪贴板** | [应用内清空](../apps/desktop/src/services/fileClipboard.ts#L108-L115)和 [Windows 空列表分支](../apps/desktop/src-tauri/src/shell.rs#L331-L354)未见本次传输的所有权核对。 | 移动 A 未结束时在另一窗口/系统 Explorer 复制 B，再让 A 完成。核对两个剪贴板仍可粘贴 B；同名不同来源也要测。系统版本核对归宿主，不能仅比较显示名。 | 本项目异步收尾复核，关联 R1 |
| **R3 复制后元数据变化** | [本地复制](../crates/omniview-vfs/src/local_fs_write.rs#L355-L418)写临时文件并检查长度、恢复部分属性，未见常规分支显式恢复源修改时间。 | 固定时间的文件和嵌套目录，在同盘复制、跨盘移动后比对内容、时间、适用属性；区分文件系统精度，先确认哪些属性承诺保留。 | [Arke 快速复制][arke-copy] |
| **R4 继续扫描无进展** | [是否可继续](../crates/omniview-engine/src/engine/explorer/snapshot.rs#L86-L99)按检查数判断；[继续](../crates/omniview-engine/src/engine/explorer/snapshot.rs#L822-L842)扩大数量后重扫，字节帽未变。 | 长文件名目录先触发字节帽。记录两次继续的已检查数、已知数和新可见项；若无进展，区分上限，提供范围收窄或精确定位。见 M1。 | [Arke 渐进枚举][arke-list] |
| **R5 慢搜索挤占其他搜索** | [普通扫描](../crates/omniview-engine/src/engine/explorer/snapshot.rs#L357-L361)区分远程；[递归搜索](../crates/omniview-engine/src/engine/explorer/search.rs#L124)向独立搜索队列传 `false`。[不可监听目录](../apps/desktop/src/components/explorer/useDirectoryAutoRefresh.ts#L58-L68)可见时基础复核周期 5 秒。 | 两个慢共享搜索期间启动本地搜索、打开 PDF、切标签再取消；分开测排队与系统调用返回。比较 NAS 空闲访问次数；不能以展示未复核的旧名称换速度。 | [Arke 服务][arke-list]、[EXP-65](phase1-roadmap.md#explorer) |
| **R6 混合剪贴板误选图片** | [空白处](../apps/desktop/src/components/canvas/CanvasViewportStage.tsx#L2891-L2939)、[文字块](../apps/desktop/src/components/canvas/blocks/RichTextBlock.tsx#L2549-L2614)优先图片；[已有表格](../apps/desktop/src/components/canvas/blocks/TableBlock.tsx#L169-L199)能读 TSV。 | 同一 Excel 数据含 HTML、TSV、PNG 时，分别测空白处、正文、已有表格、代码区、右键粘贴；另测纯截图及图文混排。不把未知来源的预览图当作唯一内容。 | [Summernote Clipboard][sn-clip]、[BlockNote 测试][bn-tests] |
| **R7 摘录落到远处** | [外部追加](../crates/omniview-notes/src/lib.rs#L109-L117)放在全页最下方；[本地插入](../apps/desktop/src/components/canvas/CanvasViewportStage.tsx#L684-L713)只检查起点近似重合。 | 远处放长图，在当前分区连续摘录五条。区分「已成功写入」和「用户找得到」；不抢原文焦点，手动拖放应尊重指针。 | [Joplin 选空位][joplin-spot]、[Zotero 摘录][zotero] |
| **R8 笔记导出缺件** | [P2-36 记录](phase2-roadmap.md#phase2-integration-review)指出图片导出已有缺失反馈，但整页/整本导出计数不能替代缺件清单；[单块另存](../apps/desktop/src/components/canvas/wysiwygMarkdown.ts#L277-L292)会清除内部图片地址。 | 分别用有题注、空题注、已缺失受管图、断开的引用，比较单块、整页、整本、重新导入。明确哪些保留原件、哪些仅文字；新增计数涉及 IPC 审批。 | [Knovum 导出前校验][kn-export]、[Joplin 附件][joplin-attach] |
| **R9 多栏命令与来源归属** | 已有 [P2-34 标准锚点](phase2-roadmap.md#p2-34)，[并排记事](manual-qa.md#phase2-notes-beside)待 Windows QA。工具栏焦点、阅读栏和摘录目标是三个不同对象。 | 同文件双开，分别查不同词，打开菜单再摘录；异步完成前换页、交换栏、删除目标。验证来源坐标、目标页与失败提示，不把旧结果交给当前栏。 | [Readest 并排阅读][readest]、[Zotero][zotero] |

<a id="measurements"></a>
## 3. 性能和一致性证据

**M3、M4 已在 [P2-46](phase2-roadmap.md#phase2-reading-order) 修复，待 Windows 人工 QA。M1、M2 未改。** 下表保留修复前的数据，源码行号对应调研基线。

复核补充：M1 的预算未计入排序键和名称索引。按相同结构模拟，达到上限的单个目录排序后约占 51～80 MiB，建立名称索引后约 73～106 MiB。M2 若把缓冲减为四分之一屏，25% 倍率的候选由 1,000 降到 528，10% 仍为 1,000。

| 引用 | 环境与方法 | 观察结果 | 如何决策 |
| --- | --- | --- | --- |
| **M1 目录容量估算** | [预算常量](../crates/omniview-engine/src/engine/explorer/dto.rs#L6-L37)和[累加公式](../crates/omniview-engine/src/engine/explorer/snapshot.rs#L383-L425)：`floor(32 MiB / (96 + 名称 UTF-8 字节 + 4))`。 | 文件名均为 16 / 32 / 64 / 128 字节时，约容纳 289,262 / 254,200 / 204,600 / 147,168 项。默认检查 20 万、继续最多 100 万，不代表能存下 100 万。 | 预算估算不是 RSS。先让用户知道结果是否完整，再测紧凑存储、分页和部分结果；避免简单提高内存帽。 |
| **M2 缩小反而选中全页渲染候选** | [SpatialGridIndex](../apps/desktop/src/components/canvas/spatialIndex.ts#L122-L126)真实函数；40×25 块，360×200，间距 40，首块左上 `(-7980,-2860)`，视口 1440×900、中心 `(0,0)`。比较一屏与[四边各加一屏](../apps/desktop/src/components/canvas/CanvasViewportStage.tsx#L1450-L1461)。 | 100%、50%、25%、10% 的可见/缓冲候选分别 **16/144、64/528、256/1000、900/1000**。这是命中数，不是实际挂载数或掉帧率。 | 25% 优先测缓冲上限，10% 仅缩缓冲仍需呈现 900 块，应测概览表示；编辑中保住光标和 IME。参考 [Knovum][kn-view]。 |
| **M3 长块输入成本** | Node 24.21 + jsdom；每段中文、粗体、高亮及链接，仅改末字符；[domToMarkdown](../apps/desktop/src/components/canvas/wysiwygMarkdown.ts#L635)预热 4 次，取 21 次中位数。 | 100/500/2,000 段（9,679 / 49,279 / 199,779 B）为 **2.00 / 6.77 / 40.15 ms**。仅测转换，不是 WebView2 按键延迟。 | [普通输入](../apps/desktop/src/components/canvas/blocks/RichTextBlock.tsx#L2524-L2548)会触发[整块序列化](../apps/desktop/src/components/canvas/blocks/RichTextBlock.tsx#L914-L939)。先拆测 DOM、序列化、布局、保存，再比较局部失效与整块回退。 |
| **M4 同一排卡片三种顺序** | A/B/C 的 `(x,y)` 为 `(0,100.4)`、`(500,100.1)`、`(1000,90)`。调用真实[复制函数](../apps/desktop/src/components/canvas/canvasClipboard.ts#L73-L91)，另按[查找](../apps/desktop/src/components/canvas/CanvasViewportStage.tsx#L1464-L1473)及 [Markdown 导出](../crates/omniview-notes/src/export.rs#L770-L792)模拟排序。 | 复制 CBA（精确 Y）、查找 ABC（80 分组）、导出 CAB（Y 取整）。未端到端跑导出。 | 先确认哪些入口应共享空间阅读顺序；多列、嵌套框、RTL、重叠需样例。原文顺序、创建时间和图层顺序要独立。 |

既有基线见 [EXP-30 至第四批](phase1-roadmap.md#explorer) 和 [P2-37](phase2-roadmap.md#phase2-notes-review)。Arke 的[公开基准][arke-bench]使用 0.14 RC、热文件缓存和不同防病毒环境；整目录进回收站与逐项删除也不同。不能把其数据与我们的引擎耗时、浏览器测试桥或主进程工作集直接排名。

<a id="files"></a>
## 4. 文件管理器：找到、核对、搬走

当前已有目录快照、虚拟列表/网格/多列、聚焦导航、快速访问、预览转正、双栏、临时集合。独立分支另有创建、移动、批量改名、系统剪贴板和 ZIP 压解。对照 [EXP 总表](phase1-roadmap.md#explorer) 与 [P2-24](manual-qa.md#phase2-p1-enhancements)，不要把旧只读设计当成当前代码。

| 用户任务 | 借鉴来源 | 适合 OmniView 的做法与验收 |
| --- | --- | --- |
| 从大目录找文件，读到一半就想切走 | [Arke 目录服务][arke-list]、[Windows 批量读取][arke-win] | Rust 保有目录内容，WebView 只拉当前窗口。慢目录先交可观察的部分结果，只合并增量；按稳定条目保选中和首可见行。统计首行可见、首次可选、稳定排序三个时刻。事件溢出重扫，旧代次不能替换新目录。 |
| 关闭侧栏后用空格连续选片 | [QuickLook][ql]、[Arke 0.15.1][arke-release] | [内部目录的 Space](../apps/desktop/src/components/explorer/ExplorerView.tsx#L3691-L3756)受预览栏状态限制，网格上下按行走。临时预览与侧栏偏好分开，预览按排序逐文件走，Esc 复原；正文获得焦点时保留自身滚动。与系统 Explorer 的 OPEN-03 分开验。 |
| 快速扫过大量图片、PDF、电子书 | [Arke Loader][arke-loader]、[Yazi][yazi] | 已有[预览限流](../apps/desktop/src/components/explorer/previewLimiter.ts)和[占位拦截](../apps/desktop/src/components/explorer/useExplorerPreview.ts#L41-L87)。补「仍需结果」去重，正式打开优先；PDF 首页、EPUB 封面按已声明能力获取。滚过 100 项不争抢正文任务，在线占位不回源。 |
| 输入最少字符找到文件 | [Arke 拼音][arke-pinyin]、[查询语法][arke-query]、[zoxide][zoxide] | 在现有条件标签上评估多扩展名并集、大小区间、相对日期、目录多词匹配。原名先于别名，相似项折叠并可解释。以 `bg.png`、`报告.docx`、`銀行流水.pdf` 验证原名、首字母和多音字去重。按字符和数据驱动，不按界面语言分支；关闭历史时不记录使用频次。 |
| 看清递归搜索到底查了多少 | [Arke 递归搜索][arke-search] | [当前限制](../crates/omniview-engine/src/engine/explorer/dto.rs#L32-L37)：单目录检查 5 万项、总检查 50 万、命中 1 万、目录 2 万。用目标在第 50,001 项的单目录复核当前筛选与递归结果；区分取消、不可读、截断与完整无命中。只在覆盖范围可证实时复用扫描结果。 |
| 频繁切换项目目录 | [Arke 浏览与布局][arke-features]、[zoxide][zoxide] | 在 EXP-69/70 基础上试收藏别名、手工排序、折叠分组和子目录继承；删除组不改磁盘。地址补全一次接受一层，失败保留输入；系统绝对路径只在宿主允许的边界转换，不能直接进 Zustand/IPC。 |
| 同时核对两个版本 | [Arke compare.rs][arke-compare] | 复用两边快照，在同级做名称、类型、大小、时间比较；链接不下钻。分「仅左/右、元数据不同、元数据一致、未知」，不把同名文件夹视为内容相同。截断一侧不得断言缺失。再接[文件 Diff / 图片对照](../apps/desktop/src/components/explorer/compare.ts)；同步浏览只尝试相对跳转，失败不创建目录。 |
| 跨目录收集并交付 | [Arke Shelf][arke-shelf]、[Yazi 跨目录选择][yazi] | [现有集合](../apps/desktop/src/components/explorer/collection.ts)是窗口内最多 500 个引用。可先补来源、多选、失效重试、对比所选；再评估复制到此处、批量压缩、发送到画布。移除引用不删原件，移动成功才移除，跨重启保存需另决。 |
| 搬运大量小文件时继续阅读 | [Arke 操作队列][arke-queue]、[快速复制][arke-copy]、[Yazi][yazi] | 先验证 R1–R3，再区分同卷移动、小文件树、单大文件、机械盘、共享盘。按重叠源/目标互斥，有界并发；跨标签任务显示已完成、等待冲突、剩余和仅重试失败。关目录后仍可观察，取消不留下冒充成品的半文件。 |
| 重命名、放置和整理 | [Arke Files][arke-features] | 在现有批量预览上试「移入新文件夹」、失败保留输入、悬停展开、右键拖动选择操作；Esc 不吞正在组字的文本。文字/图片粘贴成新文件需显示目标与类型，不能在编辑框内触发。 |
| 归档里只想看一份资料 | [Arke 归档与平台分层][arke-arch]、[QuickLook][ql] | 当前[右键菜单](../apps/desktop/src/components/explorer/contextActions.ts)提供 ZIP 压解。只读浏览可先评估列目录、查看一个条目、按需提取；归档版本变化、取消、超大条目、同名条目、压缩深度、临时数据释放必须可验。协议先评审，不自动把归档条目变成可写文件。 |

**不照搬的部分**：Arke 的 GPUI、Windows Shell 快速路径和可选索引服务各自解决不同问题。OmniView 已用 WebView2 承载 EPUB、Office、富文本与 CodeMirror。先测 `枚举 → 排序 → IPC 窗口 → DOM → 可操作` 各段，只有平台调用确实主导时才评估宿主加速；不让无头引擎依赖 GPUI、Tauri 或具体查看器。

<a id="canvas"></a>
## 5. 无限画布：在空间里写、整理、交付

已具备单击输入、斜杠命令、划选气泡、多级列表、待办、代码、行内图、图片块、音视频与时间戳、分区框、形状、表格、连线、对齐、裁剪和整页导出。细节见 [P2-35](phase2-roadmap.md#p2-35) 与 [P2-37](phase2-roadmap.md#phase2-notes-review)。优先衡量「同一内容再编辑是否可靠」「缩小时还能否找到内容」，不以按钮数量衡量成熟度。

| 用户任务 | 借鉴来源 | 适合 OmniView 的做法与验收 |
| --- | --- | --- |
| 组合格式经得起重开 | [Lexical][lex-state]、[Joplin][joplin-rich] | 先处理 D4/D5。编辑 DOM 和静态 React 共用同一套行内解析结果。可在内存用「文字片段 + 格式集合」规范化；保留旧笔记原文，无法无损表达时先明确限制，不在读时重写。搜索不命中内部标签，单块与整页导出分别核对。 |
| 选几个字改格式，别让整张卡片变大 | [Summernote 格式配置][sn-settings]、[BlockNote][bn] | [现有字号、字体是整块属性](../apps/desktop/src/components/canvas/blocks/RichTextBlock.tsx#L2249-L2259)。先标清选区、段落、整块作用域；统一正文/H1–H3、清除格式与状态回显。行内字号、多色底纹、上下标、行距、格式刷须先验证往返能力。 |
| 复制 Word、网页、Excel，粘后还能改 | [Summernote Office 清理][sn-clean]、[Quill 匹配器][quill]、[AFFiNE 分发][aff-clip]、[Lode 选项][lode-options] | 将 Ctrl+V 和右键归到相同判据，针对 R6 做下表。选项不抢焦点，只显示本次可用形式，用户移动光标、切页或继续输入后旧选项失效；一次撤销回到粘贴前。 |
| 对外复制有格式的内容 | [Lexical 多 MIME][lex-clip]、[ProseMirror 剪贴板][pm-clip] | [整块复制](../apps/desktop/src/components/canvas/CanvasViewportStage.tsx#L3151-L3177)已有私有格式和纯文本。评估为外部应用额外输出受控 HTML，复制表格同时附 TSV；内部 ID、`ov-att://`、本机来源地址不进对外表示。对照 Word、普通记事本、另一张画布。 |
| 轻量表格整理 | [ProseMirror Tables][pm-table]、[Summernote CellSelection][sn-cell] | [当前表格](../apps/desktop/src/components/canvas/blockSchemas.ts#L406-L435)为字符串矩阵，首行表头，200×26、块 JSON 512 KiB。先试矩形选区、清空、复制、前后插入、一次撤销。验证带引号、换行和空尾列；第 27 列整批拒绝。列宽、合并、样式涉及持久化，另审。 |
| 图文教程和多媒体笔记 | [Summernote 图片浮层][sn-settings]、[Kanvaz 素材卡][kanvaz]、[Knovum][knovum] | 区分独立图片块和正文图片行。提供适宽、原图、对齐、题注及互转，复用受管附件；撤销后仍能显示。音视频时间戳可提取为引用；不支持编码按现有策略降级。网页链接不自动加载远端媒体。 |
| 画关系图但不离开键盘 | [Excalidraw 键盘创建][ex-flow]、[Advanced Canvas][advanced] | 已有拖连线到空白处建块。可提供「向右补充想法」、沿边跳转、选中时强调相关连线、反转方向；对象选择时才接管方向键。折叠组需先裁定跨框连线和搜索命中如何揭示。 |
| 缩小看全局、放大再写 | [Knovum 视口预算][kn-view]、[Rnote 视口渲染][rnote-render] | 复用网格，先测按移动方向增加缓冲、低倍率限制世界坐标外扩，再按实际屏幕尺寸简化非活动块。对[整组 SVG 连线](../apps/desktop/src/components/canvas/CanvasEdgeLayer.tsx#L39)按路径覆盖范围裁剪，两个端点都在屏外但曲线经过视口时仍要显示；不能直接套用对方的节点上限。 |
| 一块写成长文、几块变成一页 | [BlockSuite 双视图][blocksuite]、[AFFiNE][affine]、[Advanced Canvas][advanced] | 先用同一块做专注编辑，退出恢复倍率、选区、滚动与撤销链；连续阅读先验证 M4、分区框和双列样例。不要另存第二份正文。 |
| 只分享一个分区 | [Rnote 选区导出][rnote]、[Excalidraw][excalidraw] | [现有整页捕获](../apps/desktop/src/components/canvas/CanvasViewportStage.tsx#L3515-L3542)临时挂载全部块。优先评估选区、分区框导出，复用[框内成员规则](../apps/desktop/src/components/canvas/canvasFrames.ts#L42-L57)；明确跨界线、裁剪、缺图、超大像素和原选择恢复。 |

### 同一份剪贴板，目标不同

下面是**建议行为**，并非当前兼容性声明。借鉴 [Lode 格式选择][lode-formats]、[BlockNote 选区贴链接][bn-link] 和 [ProseMirror 上下文][pm-clip]。先判断编辑目标与用户指定方式，再判断来源；不是给 MIME 类型排一条固定优先级。

| 输入样例 | 空白画布 | 文字块 / 选区 | 表格或代码 | 必测边界 |
| --- | --- | --- | --- | --- |
| Excel 同时给表格 HTML、TSV、PNG | 可编辑表格，可切为图片 | 提供表格或文字 | 从当前格填充；代码保留原文 | 单列、多行单元格、前导零、超限、无有效表格的截图 |
| Word/网页的标题、列表、链接、图片 | 仅保留能再次编辑的结构 | 插在选区，保持后文 | 单元格取文本；代码按字面 | 清除样式表、脚本和事件，不读取本机引用或静默下载外图；HTML 不作存储正文 |
| 单个 HTTP(S) 地址 | 链接卡片 | 选中文字保留并加链接，否则行内链接 | 原文字串 | 目标含括号、中文标点、Ctrl+Shift+V、无效地址 |
| 多行代码、JSON、PDF 断行 | 保留原文，另提供代码、表格或整理选项 | 不把每个 Tab 都判成表格 | 代码缩进不变 | 大整数、重复键、断词、诗歌；清理结果不能覆盖引文快照 |
| 内部多块与附件 | 保留块间关系 | 明确以内容还是对象插入 | 仅采用目标能表达的内容 | 跨页后附件仍可读；晚到读图不落到新页；失败不删原对象 |

<a id="notes"></a>
## 6. 笔记本：组织、找回、引用和迁移

这里讨论宿主管理的笔记本、分区、页面与附件。新建未命名文本、打开 `.txt` 后保存等「记事本」操作见[下一节](#editor)。两者都能写字，但删除、保存、撤销和恢复的责任不同。

| 场景 | 项目出处 | 我们已有 → 值得改进 → 判断方法 |
| --- | --- | --- |
| 找回昨天的内容 | [Joplin 历史][joplin-history]、[TriliumNext][trilium]、[QOwnNotes][qown] | 已有[分区移动、复制页面、搜索和回收站](manual-qa.md#phase2-p1-enhancements)。先解决 D6，区分搜索失败、无匹配和已删除。若评估历史版本，优先「恢复为副本」；当前页和原附件不能被覆盖。 |
| 零散卡片写成专题 | [Joplin 白板提升为笔记][joplin-board]、[Flint 文件卡片][flint] | 已能转存文件。评估「提升为独立页，原位置保留入口」；迁移失败保留原卡，成功后核对附件、跨边界连线及返回位置。仅专注编辑不应新建页面。 |
| 同一条信息在多处用 | [思源块引用][siyuan]、[Joplin 链接选择][joplin-link]、[Advanced Canvas 单节点链接][advanced] | 明确复制=独立、引用=跳转、嵌入=按需显示来源。先评估页/块链接和失效提示；重名页显示笔记本与分区，改名后仍指向原对象；删除时不扩大访问权限。 |
| 阅读时把原话与自己的判断放一起 | [Zotero 笔记与批注][zotero]、[Noteriv 批注导出][noteriv] | 已有引用快照、原文回跳及目标切换。评估拖到指定位置、就近添加想法、同一来源按原位置整理。PDF 区域、表格物理格、文本字节位置由各格式解释；个人改写保留为独立副本。 |
| 记录项目资料，不搬动原文件 | [Ideon 项目板][ideon]、[Knovum 资料空间][knovum]、[Joplin 附件][joplin-attach] | 文件挂件、受管副本和本地引用的差异应在插入和导出时可见。分别移动、删除原件再打开笔记；受管图应可读，引用明确缺失，可读摘录不可被缓存回收。 |
| 与其他工具交换 | [JSON Canvas 1.0][jsoncanvas]、[Lode Visual Workspace][lode-canvas]、[Knovum 校验][kn-export] | `.ovnote` 保留原生结构，Markdown 便于阅读，PNG 保留视觉。`.canvas` 可评估文字、文件、链接、组和连线的映射；表格、媒体时间点、精确锚点、裁剪、锁定与未知块不能承诺无损。先出不兼容清单，避免静默扁平化。 |

**导出样本**：一页放两张复用同一附件的图片、一个断链文件、一张带锚点的摘录卡、一个未知块和两条连线。导出后换空配置导入，分别核对是否可读、是否可继续编辑、是否还能定位。按 [ADR-026](adr/026-standard-anchors-for-excerpts.md) 已脱敏的本机来源不能承诺在另一台电脑直接打开；缺失附件与主动去掉地址是两件事。

<a id="editor"></a>
## 7. 记事本与轻量编辑：敢改、能撤销、能恢复

现有 [CodeMirror 编辑器](../apps/desktop/src/components/editor/LightweightTextEditor.tsx)、[Rust 编辑服务](../crates/omniview-editor-text/src/lib.rs)、[恢复记录](../crates/omniview-editor-text/src/recovery.rs) 已涵盖多光标、编码与换行、未保存差异、冲突、恢复、配置诊断、Markdown 分屏。重点是使用这些能力时不丢内容，避免重复建设文件编辑器。

| 场景 | 项目出处 | 建议与验收 |
| --- | --- | --- |
| 快速记一段临时文字 | [Notepads 会话和差异][notepads]、[Notepad++ 会话快照][npp] | 无标题草稿、已保存文件、恢复副本三类标识清晰。多份同首行草稿重启后可辨认；恢复列表只给必要上下文，关闭历史不应被误解为丢弃未提交内容。新增跨重启留存策略需单独确认。 |
| 改完再决定是否落盘 | [Notepads][notepads]、[Notepad++ 外部变化][npp] | 沿用 P2-23 的「查看未保存更改」。明确比较对象是磁盘当前版还是打开时基线，提示差异截断、仅编码/EOL 改动、原件已移动。磁盘二次变化后重核，取消或另存失败保留工作副本。 |
| 一次改多处 | [Helix][helix]、[CodeMirror State][cm-state]、[Search][cm-search] | 先处理 D8。搜索替换明确普通文本、转义、正则、范围与数量。空匹配可停止；替换后一次撤销恢复内容与选区，输入法组合未结束不触发命令。 |
| Markdown 编辑与预览对齐 | [CommonMark][commonmark]、[VS Code Markdown 滚动][vscode-md] | D7 后核对编辑大纲、分屏预览、只读大纲使用同一批标题样本。以源行和片段定位，含围栏、同名标题、长表及延迟图片；手动滚动应中止自动追随。 |
| 轻改 JSON 和配置 | [node-jsonc-parser 的偏移与路径][json-offset]、[svelte-jsoneditor 无损解析][json-editor] | 延续 [Rust 诊断与格式化](../crates/omniview-editor-text/src/diagnostics.rs) 的格式差异。把错误行列与原始文本对齐；大整数、重复键、负零及指数形式做词法回读，无法保证时不得自动覆盖。轻量诊断不能声称完整语法或 Schema 验证。 |
| 粘贴截图或代码到 Markdown 文件 | [Lode 粘贴策略][lode-formats]、[Joplin 附件][joplin-attach] | 已有[图片保存](../crates/omniview-editor-text/src/pasted_image.rs)。共享的是粘贴意图，文件附件按目标目录管理，画布图归 CAS；未命名文档、另存到其他目录、粘贴中换标签、目标同名均要测试。 |
| 编辑体验随文件大小变化 | [CodeMirror 事务][cm-state]、[Klogg 大文件阅读][klogg] | 保留只读秒开路径，按需懒载语言包。接近编辑上限时区分磁盘字节、解码后文本、恢复信封、格式化后体积。超限仍可只读，不截取前缀冒充全文保存。 |

文件保存不是笔记自动保存，恢复记录也不是用户可浏览的历史版本。同一内容从查看切到编辑再返回时，优先验证位置、版本、编码和写入结果；不共享可变文档状态。参见 [ADR-024](adr/024-lightweight-editing-domain-and-atomic-save.md) 与 [P2-32/33](phase2-roadmap.md#p2-32)。

<a id="readers"></a>
## 8. 查看器：从「能打开」到「能找到、核实并带走」

### 8.1 文本、源码、日志与 Markdown

| 对照场景与来源 | 本地基线 | 适合深化的地方 | 可判定的验收样例 |
| --- | --- | --- | --- |
| 快速读源码、对照两版 · [Notepads][notepads]、[Helix][helix] | [文本与代码](phase1-roadmap.md#text)已有大文件分块、源码大纲、只读 Diff、同文件双开 | 将「跳到符号、前一处、下一处差异、回到原行」串成连续动作，限制预读范围。只读 Diff 与编辑中的未保存差异要标明两侧版本。 | 两份同名文件中插入 100 行后从差异回原文，核对行、列及左右来源；另一视图滚动位置不变。 |
| 追最近一条错误，保留上下文 · [lnav][lnav]、[Klogg][klogg] | 已有[最近范围和 Tail](phase1-roadmap.md#log-45)、趋势图、过滤、[证据复制](phase1-roadmap.md#log-46) | 评估以当前筛选为边界的上/下一个异常、临时高亮组、选中某一时间段联动正文。先复用现有日志能力，不把错误级别跳转塞进通用文字查找。 | 同订单多条异常、跨午夜、堆栈续行、追加及轮转；旧结果不得复制到新版本，区分物理行、事件和命中数。 |
| 从报告跳到源码再回来 · [VS Code Markdown][vscode-md]、[CommonMark][commonmark] | [MD-01～05](phase1-roadmap.md#markdown)已做分段、查找、书签和源码选区，[阅读位置回归](../apps/desktop/src/__tests__/markdownReaderPosition.test.tsx)覆盖部分延迟布局 | 统一源行映射样例，尤其 D7、同名标题、代码围栏内伪标题、跨段内链；按原文位置恢复，不以滚动百分比替代。 | 同文件左源码右阅读，点击第二个同名标题；图片晚到时未操作可校正，用户滚过后不抢位置。外图未授权不联网。 |

### 8.2 JSON、XML、CSV、TSV 与配置

| 对照场景与来源 | 本地基线 | 适合深化的地方 | 可判定的验收样例 |
| --- | --- | --- | --- |
| 对象定位与精确复制 · [jless][jless]、[svelte-jsoneditor][json-editor]、[node-jsonc-parser][json-offset] | [小树](../apps/desktop/src/components/text/JsonTreeView.tsx)已有面包屑、JSONPath、Pointer、表格和修复提示；[大树](phase1-roadmap.md#data)有界流式查找 | 先处理 D2/D3，再统一「可读路径、内部身份、原文偏移」三者关系。复制原始值、格式化结果和修复后文本需可区分。 | 两个同名键、`a/b`、`~`、多字节键、超长数值与 JSONL 尾记录；复制目标与书签落点一致，加载尾部不展开 20 万个前置节点。 |
| 配置文件树与源文切换 · [node-jsonc-parser][json-offset]、[Mammoth 结构化警告][mammoth] | [XML 树](../apps/desktop/src/components/text/XmlTreeView.tsx)、[结构化配置视图](../apps/desktop/src/components/text/ConfigStructuredView.tsx)与轻编辑诊断职责不同 | 用可定位提示区分「部分结构未识别」「语法错误」「可回到原文」。XML 兄弟同名、命名空间与属性不能仅靠展示名定位；复制反馈参照 D3。 | 混合内容、重复节、错误末行。恢复到源码后仍能检查未解析内容；自动修复建议不写回原件。 |
| 宽表查一列，筛完回原始记录 · [csvlens][csvlens] | [CSV 视图](../apps/desktop/src/components/text/CsvTableView.tsx)、[窗口控制](../apps/desktop/src/components/text/useCsvWindow.ts)已有排序、筛选、数字格式、选中值和统计 | 优先评估按列名筛列、冻结标识列、按当前值筛同类、行/格复制和一键恢复。全表与当前窗口统计分开。CSV-01 的大表排序精度复核仍按原决定。 | 含引号跨行、空末列、`00123`、逗号小数、超长共同前缀。排序后复制保留显示顺序，返回依据原始记录和字节；只读不改变分隔符。 |

### 8.3 图片、相册和专业图片预览

| 对照场景与来源 | 本地基线 | 适合深化的地方 | 可判定的验收样例 |
| --- | --- | --- | --- |
| 挑片后比较同一处细节 · [ImageGlass][imageglass]、[Arke Photos][arke-features] | [选片对照](../apps/desktop/src/components/image/ImageCompareBar.tsx)已有同步、适配、实际像素与 EXIF；另有胶片条、缩略导航和像素测距 | 把目录过滤/排序结果作为本次选片上下文；区分保持像素比例、保持构图和独立缩放。优先验证指针锚点、旋转与触控，不重复增加对照按钮。 | 竖图带 EXIF 方向，横图尺寸不同；100% 切换到适页再回，核对像素读数。关闭后回到原目录项，过滤条件不丢。 |
| 先判断预览能代表什么 · [Kanvaz][kanvaz]、[Arke][arke-features] | [IMG-04/06/07/08](phase1-roadmap.md#image)含多页 TIFF、RAW 内嵌预览、受限 SVG、PSD 合成图 | 显示当前是内嵌图、合成图、原尺寸还是降采样；明确动画帧/多页文件的复制范围。时间线先用已有元数据，缺拍摄时间时区分修改时间。 | 无内嵌图 RAW、无合成图 PSD、大图和动图并存；给出可解释降级，不能用缩略图尺寸冒充原图。真实相机和设计样本仍需人工核对。 |

### 8.4 PDF、EPUB 与长篇阅读

| 对照场景与来源 | 本地基线 | 适合深化的地方 | 可判定的验收样例 |
| --- | --- | --- | --- |
| 高倍 PDF 快速反向翻页 · [PDF.js 队列][pdfjs] | [PDF-04/05](phase1-roadmap.md#pdf)已有调度、DPI 缓存、瓦片；[前端](../apps/desktop/src/components/PdfViewer.tsx#L1666-L1699)已有方向预取及预览禁预取 | 对照「可见正文 → 可见细节 → 邻页 → 缩略图」检查竞争，尤其双栏、缩略图总览与跨屏。先量首个可读像素、清晰完成、取消后无用渲染数量，不先改进程模型。 | 1×/2× 屏、600% 工程图、反向翻页并切标签；旧瓦片不盖新页，缩略图不拖正文。长测仍按 [QA-02](phase1-roadmap.md#qa-02) 的安排。 |
| 核对图表、脚注后回到出处 · [SumatraPDF 内链新标签][sumatra]、[Sophosia][sophosia]、[Zotero][zotero] | 已有 [PDF 内链预览卡](../apps/desktop/src/components/pdf/PdfLinkPeekCard.tsx)、矩形复制与 [PDF 导航](../apps/desktop/src/components/pdf/usePdfNavigation.ts) | 区分临时看、正式跳转、另一栏核对；临时看不改阅读进度，正式跳成功才入栈。摘录保留页内位置和文字快照。 | 第 80 页点第 3 页图表，取消预览仍在原处；正式跳转再回退，核对原倍率和页内位置。无文字层时不假装能检索正文。 |
| 换版式不断章 · [foliate-js CFI/Range][foliate]、[Readest 并排阅读][readest] | [EPUB-01/04～09](phase1-roadmap.md#epub)已有连续/分页、竖排、脚注、全书搜索、固定布局和书内音轨 | 用同一段文字贯穿字号变化、导航、书签、摘录及双开。能恢复精确位置时优先；无效 CFI 提示近似位置。只借鉴位置语义，继续保持书内脚本禁用。 | 竖排、跨章脚注、重排图片、重复句、固定版式跨页、音频段切换；右栏操作不跳左栏。SMIL 使用书内音轨，不等同于 EPUB-03 本地朗读。 |

### 8.5 Office 只读查看

遵循 [Office 分项记录](phase1-roadmap.md#office)。现有表格、文档、演示包含已接入但暂跳或待验项目；以下是**评审与样本依据**，不将暂跳项恢复为实施任务。

| 格式与出处 | 当前能力与问题边界 | 值得借鉴的体验和验收 |
| --- | --- | --- |
| DOCX · [Mammoth][mammoth]、[docxjs][docxjs] | [分块加载](../apps/desktop/src/components/office/DocxChunkedView.tsx)支持长文。语义段落、作者显式分页与上次保存的排版分页证据不同。DOC-02/03 涉及修订及复杂对象。 | 将「有内容未展示」提示尽量定位到对应段落。含脚注、页眉、修订、浮动图和跨段表格的样本，核对检索、复制及打印是否采用相同口径；不把重排位置当作 Word 原页码。 |
| XLSX/XLSM/XLSB/XLS/ODS · [Calamine][calamine]、[Univer 筛选分层][univer] | [物理行投影](../apps/desktop/src/components/office/spreadsheetViewTransform.ts)、跨表查找、冻结、排序和复制已有基础。不同格式读取工作表的代价不同；XLS-02～05 有独立验证边界。 | 逐格式记录首次打开、切冷表、首次取公式及取消时间。区分缓存值、公式和缺失值，不触发宏或重算。隐藏行、筛选行、合并格、同名文件及重排工作表后，引用仍指物理单元格或明确不可定位。 |
| PPTX · [PPTist][pptist]、[PDF.js 可见优先][pdfjs] | [舞台](../apps/desktop/src/components/office/PptxStageView.tsx)、[总览](../apps/desktop/src/components/office/PptxOverviewModal.tsx)和讲义入口已有实现，演示者视图是另一个决策。 | 用跨页链接、隐藏页、备注、超大图片和不可呈现动画核对总览→正文→返回；演示、打印、摘录分别明确备注范围。不承诺可编辑或复刻所有动画。 |

### 8.6 跨格式应共享什么

沿用 [ADR-021](adr/021-viewer-capabilities-bookmark-pilot.md) 和 [CAP-01～09](phase1-roadmap.md#capability-refactor)。以下是对现有评审项的补充证据，不另造通用查看器。只有两个真实使用方的意图和行为相同才提取。

| 现有入口 | 公共行为 | 格式拥有的数据 | 对照来源 |
| --- | --- | --- | --- |
| CAP-01 查找 | 每个 `viewId` 单独取消、清空、步进，区分未完成、无匹配、截断 | PDF 页内矩形、EPUB 章节范围、Excel 单元格；日志过滤不等同于查找 | [CodeMirror Search][cm-search]、[Readest][readest] |
| CAP-02/08 打印、演示 | 发起时锁定来源和范围，取消后还焦；打开打印框不能报成功 | 当前章节、页、选区、工作表、备注及讲义 | [ImageGlass][imageglass]、[PPTist][pptist] |
| CAP-03/09 缩放、对照 | 最后操作的阅读栏接收命令，工具栏不改变目标 | 像素、页宽、字号、重排锚点；同步只在明确开启时生效 | [Readest][readest]、[foliate-js][foliate] |
| CAP-04/06 跳转、大纲 | 成功才入栈，区分临时预览和正式跳转；切栏、重排后保持目标 | 章节、页标、标题源行、符号、段落 | [SumatraPDF][sumatra]、[VS Code][vscode-md] |
| CAP-05/07 复制、引文、属性 | 仅在操作成功后反馈，来源失效可辨；未知值不是 0 | 原文偏移、坐标、矩形、文件版本、可复制范围和格式专属属性 | [Zotero][zotero]、[csvlens][csvlens]、[ImageGlass][imageglass] |

<a id="later"></a>
## 9. 后续可以考虑，需先裁定边界

| 方向与出处 | 值得做的理由 | 进入评审前须回答 |
| --- | --- | --- |
| 工作目录内跨格式搜正文 · [Arke content.rs][arke-content]、[Zotero][zotero] | 不知道文件名，只知道某段话；命中可直接预览、定位和摘录。 | 用户选定哪些目录和格式？如何跳过云占位、不可读和超限文件并显示覆盖率？先评估主动、有界、可取消的扫描；全盘索引服务是另一个隐私与成本决定。 |
| 命名工作区与收藏场景 · [Arke Workspaces][arke-features]、[Flint][flint] | 将项目目录、对照文档和笔记一起恢复，减少找回现场的操作。 | 哪些视图和位置能恢复？未保存数据、授权和最近记录分别归谁？后台标签不能恢复即全量读取。 |
| 结构化富文本或成熟编辑内核 · [Lexical][lex-state]、[BlockNote][bn]、[BlockSuite][blocksuite] | 现有表达若不能稳定支持复杂组合，比较自研与集成成本。 | 用 D4/D5、R6、M3 同样样例测量 IME、撤销、旧内容可读、包体和懒加载。不能因 UI 相似就替换存储，不能让只读打开加载编辑器。 |
| 专业对象、手写、公式、图表 · [Rnote][rnote]、[Excalidraw][excalidraw]、[Advanced Canvas][advanced] | 基础连接、图片与文字之外，专业布局与输入面向特定用户。 | 真实需求、压感设备、跨端降级和附件归属是否明确？专业规则优先按需扩展；缺扩展时保留原始结构与可读预览，不能用预览回写。 |
| 更多归档、媒体和高保真文件预览 · [QuickLook][ql]、[Kanvaz][kanvaz]、[docxjs][docxjs] | 先确认内容再决定是否打开专业软件。 | 分清识别、缩略图、可读正文与完整解码。以真实样本、平台支持、失败隔离及安装包实测作取舍；不默认打包完整 Office 或多媒体运行时。 |

**架构约束**：按 [ADR-010](adr/010-long-term-architecture.md#principles) 01–05、07–11，Rust 负责文件、内容与版本，VFS 解释 `ResourceUri`，桌面壳注入平台能力，前端按视图协调焦点、选区和命令。按 12–18，内置只保高频必要能力；不默认扫盘、联网或加载专业模块。Windows 核心包 `<15 MB`、空载 RSS `<70 MB`、冷启动交互 `<300 ms`、100 MB 文本打开 `<200 ms`、60/120 fps 均需按现有测量口径复核，不能用单进程工作集代替全应用开销。

**选型说明**：链接用于学习机制和试例，不代表引入代码。Arke 是 AGPL，BlockNote 主体与 XL 包、AFFiNE 不同目录的许可也不同。直接复用前应按具体版本和文件核对许可、体积、替代方案和最小功能集，走[工程契约](../AGENTS.md#workflow)。本轮依据是公开仓库和本地复核，未使用不可访问的 `digital-knowledge` 底座。

<a id="evidence"></a>
## 10. 如何复核与用于下一次评审

### 联合场景

| 场景 | 对照与操作 | 记录什么，何时算失败 |
| --- | --- | --- |
| 找文件 → 预览 → 正式阅读 → 返回 | 参照 [Arke 基准][arke-bench]、[QuickLook][ql]，沿用[本地任务脚本](../tests/bench/explorer_task_scripts.md)。同一目录、排序和缓存条件，交替测试；单列未支持的格式。 | 分记首次可见、可操作、稳定排序、正文可辨、交互步数及 P50/P95；空骨架不算正文。预览污染历史、回错文件均算失败。 |
| 日志 → 表格 → 引用 → 复核 | 参照 [lnav][lnav]、[csvlens][csvlens]、[Zotero][zotero]。相同订单号跨日志、CSV、Excel、PDF，摘录后移动来源并更换目标页。 | 检查前导零、物理位置、引用快照、来源变化提示和另一栏位置。不能把同名或多处匹配当成唯一原文。 |
| 大画布 → 编辑 → 分享 | 参照 [Knovum][kn-view]、[Rnote][rnote]。同时测密集与稀疏 1,000 块、200 条线、长文字、混合附件；四档倍率往返，导出分区或整页时按实际已有入口测。 | 记录实际 DOM/SVG 数、帧间隔、输入至绘制、峰值内存、缺图提示及关闭回落；漏内容或丢 IME 优先于提速。 |
| 文件任务与前台阅读并行 | 参照 [Yazi][yazi]、[Arke 队列][arke-queue]。区分一个包含两万文件的目录与单独选中两万项；后者超过本项目单批上限，不做伪等价比较。 | 使用隔离副本核对文件数、失败清单、取消结果、源目标属性和正文交互；区分本地、慢盘、网络与系统缓存。 |

### 证据口径与复现工具

- **本轮定向复核**：Node 24.21，直接调用 `markdownHelpers.ts` 与 CodeMirror `EditorState`（D7、D8）；用项目已有 Vite `ssrLoadModule`、jsdom、Testing Library 渲染 `JsonTreeView`、`CsvTableView`、`NotesSidebarTree`（D2、D3、D6）。D2 点 `json-fold-level-1` 后单击第二个 `json-row-$.a`；D3 点击 `csv-cell-1-0` 再点 `csv-cell-copy-btn`，以及 `json-pretty-copy-btn`；D6 用拒绝 Promise 的回调点 `notes-trash-open-btn`。均未读写真实用户文件或系统剪贴板。
- **前几轮同基线实验**：D1 为直接调用前端转换；D4、D5 为 jsdom DOM 往返；M1–M4 见各行方法。不能把对方 README 的功能、单元测试或派生估算写作 Windows 原生实测。
- **本轮现有测试**：在 `apps/desktop` 执行下列命令，9 文件 95 项通过。此前 Arke 轮 4 文件 52 项、画布轮 7 文件 95 项分别通过；后者 jsdom 有 `getContext` 未实现提示。三轮不是全套回归；现有测试通过不否定新增最小样例。未执行 Rust、Release、竞品原生对跑、真实剪贴板及输入法验收。

```text
pnpm exec vitest run --silent --no-color --maxWorkers=2 src/__tests__/editorEnhancementsP223.test.tsx src/__tests__/lightweightEditor.test.tsx src/__tests__/jsonPowerSuite.test.tsx src/__tests__/csvAnalysis.test.tsx src/__tests__/epubCfi.test.ts src/__tests__/imagePredecode.test.ts src/__tests__/markdownReaderPosition.test.tsx src/__tests__/pdfRegionCopy.test.tsx src/__tests__/officeViewer.test.tsx
```

后续评审时，先复跑样例，核对是否已由其他切片修复，再把结论挂回原总表模块；引用本页 D/R/M 或「章节 + 行名」和来源即可。设计例子只代表建议，未实现的交互不作为当前版本的验收失败。

### 来源索引

表格内的项目名直达对应证据。以下按用途列出复查入口；Arke 与 Summernote 固定发布标签，Knovum/Flint 的关键代码固定提交，其余链接以调研日公开分支或官方文档为准，采纳前需复核当时版本。

- **文件管理**：[Arke 功能][arke-features] / [枚举][arke-list] / [预览队列][arke-loader] / [比较][arke-compare] / [搜索][arke-search] / [传输][arke-copy]；[Yazi][yazi]、[QuickLook][ql]、[zoxide][zoxide]。
- **画布与编辑内核**：[AFFiNE][affine]、[BlockSuite][blocksuite]、[Knovum][kn-view]、[Excalidraw][excalidraw]、[Advanced Canvas][advanced]（插件，不将宿主计为开源）、[Rnote][rnote]、[Kanvaz][kanvaz]、[Ideon][ideon]、[Flint][flint]、[JSON Canvas 规范][jsoncanvas]；[Summernote][sn-clean]、[Lexical][lex-state]、[ProseMirror][pm-clip]、[Tiptap][tip-link]、[Quill][quill]、[BlockNote][bn]、[Lode][lode-options]。
- **笔记、研究和轻编辑**：[Joplin][joplin-board]、[思源][siyuan]、[TriliumNext][trilium]、[QOwnNotes][qown]、[Zotero 仓库](https://github.com/zotero/zotero)与[官方工作流][zotero]、[Noteriv][noteriv]、[Sophosia][sophosia]、[Notepads][notepads]、[Notepad++ 用户手册][npp]、[CodeMirror][cm-state]、[Helix][helix]。
- **查看器**：[lnav][lnav]、[Klogg][klogg]、[VS Code][vscode-md]、[CommonMark 规范][commonmark]、[jless][jless]、[svelte-jsoneditor][json-editor]、[node-jsonc-parser][json-offset]、[csvlens][csvlens]、[ImageGlass][imageglass]、[PDF.js][pdfjs]、[SumatraPDF][sumatra]、[foliate-js][foliate]、[Readest][readest]、[Mammoth][mammoth]、[docxjs][docxjs]、[Calamine][calamine]、[Univer][univer]、[PPTist][pptist]。

[arke-features]: https://github.com/Koimsurai/Arke/blob/v0.15.1/docs/features.md
[arke-arch]: https://github.com/Koimsurai/Arke/blob/v0.15.1/docs/architecture.md
[arke-bench]: https://github.com/Koimsurai/Arke/blob/v0.15.1/docs/benchmarks.md
[arke-release]: https://github.com/Koimsurai/Arke/releases/tag/v0.15.1
[arke-list]: https://github.com/Koimsurai/Arke/blob/v0.15.1/crates/core/src/service.rs
[arke-win]: https://github.com/Koimsurai/Arke/blob/v0.15.1/crates/core/src/winfs.rs
[arke-loader]: https://github.com/Koimsurai/Arke/blob/v0.15.1/crates/core/src/loader.rs
[arke-compare]: https://github.com/Koimsurai/Arke/blob/v0.15.1/crates/core/src/compare.rs
[arke-pinyin]: https://github.com/Koimsurai/Arke/blob/v0.15.1/crates/core/src/pinyin.rs
[arke-query]: https://github.com/Koimsurai/Arke/blob/v0.15.1/crates/core/src/index_query.rs
[arke-search]: https://github.com/Koimsurai/Arke/blob/v0.15.1/crates/core/src/search.rs
[arke-content]: https://github.com/Koimsurai/Arke/blob/v0.15.1/crates/core/src/content.rs
[arke-shelf]: https://github.com/Koimsurai/Arke/blob/v0.15.1/crates/app/src/shelf.rs
[arke-queue]: https://github.com/Koimsurai/Arke/blob/v0.15.1/crates/app/src/op_queue.rs
[arke-copy]: https://github.com/Koimsurai/Arke/blob/v0.15.1/crates/platform/src/windows/fast_copy.rs
[yazi]: https://github.com/sxyazi/yazi
[ql]: https://github.com/QL-Win/QuickLook
[zoxide]: https://github.com/ajeetdsouza/zoxide
[affine]: https://github.com/toeverything/AFFiNE
[aff-clip]: https://github.com/toeverything/AFFiNE/blob/canary/blocksuite/affine/blocks/root/src/edgeless/clipboard/clipboard.ts
[blocksuite]: https://github.com/toeverything/blocksuite
[knovum]: https://github.com/madebyzan/knovum
[kn-view]: https://github.com/madebyzan/knovum/blob/c2d5d07124925bd3fc8c985049e2e9451076bfb6/src/features/spaces/canvas/konva/scene/viewport-culling.ts
[kn-export]: https://github.com/madebyzan/knovum/blob/c2d5d07124925bd3fc8c985049e2e9451076bfb6/src/features/spaces/canvas-exchange/json-canvas-export-validation.ts
[excalidraw]: https://github.com/excalidraw/excalidraw
[ex-flow]: https://github.com/excalidraw/excalidraw/blob/master/packages/excalidraw/components/App.flowchart.ts
[advanced]: https://github.com/Developer-Mike/obsidian-advanced-canvas
[rnote]: https://github.com/flxzt/rnote
[rnote-render]: https://github.com/flxzt/rnote/blob/main/crates/rnote-engine/src/engine/rendering.rs
[kanvaz]: https://github.com/p4inz-code/kanvaz
[ideon]: https://github.com/3xpyth0n/ideon
[flint]: https://github.com/flint-md/flint/blob/e00bd3d7df54d9f32060e77d37675d9a3bec32be/src/components/CanvasView.tsx
[jsoncanvas]: https://github.com/obsidianmd/jsoncanvas/blob/main/spec/1.0.md
[sn-clip]: https://github.com/summernote/summernote/blob/v0.10.2/src/js/module/Clipboard.ts
[sn-clean]: https://github.com/summernote/summernote/blob/v0.10.2/src/js/core/cleanPaste.ts
[sn-cell]: https://github.com/summernote/summernote/blob/v0.10.2/src/js/module/CellSelection.ts
[sn-settings]: https://github.com/summernote/summernote/blob/v0.10.2/src/js/settings.ts
[lex-state]: https://github.com/meta/lexical/blob/main/packages/lexical-website/docs/concepts/editor-state.md
[lex-clip]: https://github.com/meta/lexical/blob/main/packages/lexical-clipboard/src/clipboard.ts
[pm-clip]: https://github.com/ProseMirror/prosemirror-view/blob/master/src/clipboard.ts
[pm-table]: https://github.com/ProseMirror/prosemirror-tables
[tip-link]: https://github.com/ueberdosis/tiptap/blob/main/packages/extension-link/src/helpers/pasteHandler.ts
[quill]: https://github.com/slab/quill/blob/main/packages/quill/src/modules/clipboard.ts
[bn]: https://github.com/TypeCellOS/BlockNote
[bn-link]: https://github.com/TypeCellOS/BlockNote/blob/main/packages/core/src/extensions/tiptap-extensions/Link/helpers/pasteHandler.ts
[bn-tests]: https://github.com/TypeCellOS/BlockNote/blob/main/tests/src/integration/clipboard/paste/pasteTestInstances.ts
[lode-options]: https://github.com/lode-notes/lode/blob/main/src/lib/paste-options.ts
[lode-formats]: https://github.com/lode-notes/lode/blob/main/src/lib/paste-formats.ts
[lode-canvas]: https://github.com/lode-notes/lode/blob/main/docs/site/src/content/docs/workflows/visual-workspace.md
[joplin-rich]: https://joplinapp.org/help/apps/rich_text_editor/
[joplin-history]: https://github.com/laurent22/joplin/blob/dev/readme/apps/note_history.md
[joplin-attach]: https://github.com/laurent22/joplin/blob/dev/readme/apps/attachments.md
[joplin-link]: https://github.com/laurent22/joplin/blob/dev/readme/apps/link_to_note.md
[joplin-board]: https://github.com/laurent22/joplin/blob/dev/readme/apps/whiteboard.md
[joplin-spot]: https://github.com/laurent22/joplin/blob/dev/packages/lib/services/whiteboard/findEmptySpot.ts
[siyuan]: https://github.com/siyuan-note/siyuan
[trilium]: https://github.com/TriliumNext/Trilium
[qown]: https://github.com/pbek/QOwnNotes
[zotero]: https://www.zotero.org/support/pdf_reader
[noteriv]: https://github.com/thejacedev/Noteriv/blob/main/desktop/src/lib/pdf-annotation.ts
[sophosia]: https://github.com/sophosia/sophosia
[notepads]: https://github.com/0x7c13/Notepads
[npp]: https://github.com/notepad-plus-plus/npp-usermanual/blob/master/content/docs/preferences.md
[cm-state]: https://github.com/codemirror/state/blob/main/src/state.ts
[cm-search]: https://github.com/codemirror/search/blob/main/src/search.ts
[helix]: https://github.com/helix-editor/helix/blob/master/book/src/usage.md
[lnav]: https://github.com/tstack/lnav
[klogg]: https://github.com/variar/klogg
[vscode-md]: https://github.com/microsoft/vscode/blob/main/extensions/markdown-language-features/src/preview/scrolling.ts
[commonmark]: https://github.com/commonmark/commonmark-spec/blob/master/spec.txt
[jless]: https://github.com/PaulJuliusMartinez/jless
[json-editor]: https://github.com/josdejong/svelte-jsoneditor
[json-offset]: https://github.com/microsoft/node-jsonc-parser
[csvlens]: https://github.com/YS-L/csvlens
[imageglass]: https://github.com/d2phap/ImageGlass
[pdfjs]: https://github.com/mozilla/pdf.js/blob/master/web/pdf_rendering_queue.js
[sumatra]: https://github.com/sumatrapdfreader/sumatrapdf/blob/master/src/Canvas.cpp
[foliate]: https://github.com/johnfactotum/foliate-js
[readest]: https://github.com/readest/readest
[mammoth]: https://github.com/mwilliamson/mammoth.js
[docxjs]: https://github.com/VolodymyrBaydalka/docxjs
[calamine]: https://github.com/tafia/calamine
[univer]: https://github.com/dream-num/univer
[pptist]: https://github.com/pipipi-pikachu/PPTist
