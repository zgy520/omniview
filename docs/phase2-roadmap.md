# OmniView · Phase 2 规划总表：文件管理、轻量级编辑与无限画布

<a id="order"></a>
## 当前工作 · 2026-12-30

Phase 2 已获用户批准恢复正式标识并合入本地 `master`。下方按日期保留各包原始结果；[只读阶段](phase1-roadmap.md#order)未验收项不自动结转为通过。

- 进度：`e8b7f816` 归档 QA 和存储验证，`955dcdd1` 同步 v0.4.0 发布记录并解决文档冲突。原 677 项编号保留，新增 `QA-06:5`。ADR-026/027 已接受；ADR-023～025 记录已实施范围，草案及 ADR-025 §2.7 待确认部分不代签。
- [P2-51](#phase2-merge-candidate-1230)（`521b353c`）已通过自动化回归和隔离包体检查。用户确认 [19 项 Windows 验收](manual-qa.md#phase2-package-d)通过，已完成[正式切换条件](#merge-checklist)。冷启动、空载 RSS 仍缺本次原生基准，发布另行确认。
- 架构复审后的[第 1 包稳定性修复](#phase2-stability-1)已合入 `master`，自测及 AI 实机复验通过，待用户签收。
- 记事本评审后的[包 A 数据安全与稳定性修复](#phase2-notes-package-a)（`b40dcdae`）与[包 B 核心编辑手感重构](#phase2-notes-package-b)（`bf731972`）已提交至本地 `master`（未推送/未发布）；[包 C 交互打磨与双栏联动增强](#phase2-notes-package-c)（`cd26eed4`）与[画布全细节 E2E 审计修复](#phase2-canvas-e2e-polish)（`69345fe4`）已提交至本地 `master`（未推送/未发布）；[分区框单击收紧与文本框防重叠](#phase2-frame-no-overlap)（`916c4a12`、`e81c74e8`）已提交至本地 `master`（未推送/未发布）；[画布全组件拖拽手柄与交互增强](#phase2-drag-handles)（`5695309b`）及双击空文本丢弃（`464fccf6`）已提交至本地 `master`（未推送/未发布）；[画布线条与框体样式增强](#phase2-stroke-shapes)（`b6ee2636`）已提交至本地 `master`（未推送/未发布）；[画布行内代码与代码块重构](#phase2-inline-code-ux)已完成实施与自动化自测，待 Windows 人工 QA（`P2-60` 本地提交，未推送/未发布）。
- 画布细节复审后的[包 A 内容防丢失](#phase2-canvas-content-safety)（`7bbb6188`）、[包 C 性能](#phase2-canvas-performance)（`4bc3cf59`）与[包 B 视口与操作手感](#phase2-canvas-handling)（`687980b3`）、[包 D 细节打磨](#phase2-canvas-details)（`10b91fd1`）均已实施并自测，待 Windows 人工 QA。触屏操作经用户确认暂不实施。
- 笔记文字块：[结构化存储与编辑内核](#phase2-note-documents)已实施并自测，待 Windows 人工 QA。旧文字块按用户决定不转换。
- 画布连线：[目标锚点显现与磁吸预览](#phase2-canvas-connector-anchors)已实施并自测，待 Windows 人工 QA。
- 连线文本框：[默认圆角卡片线框](#phase2-canvas-connected-text-border)已实施并自测，待 Windows 人工 QA。
- 连线细节收口：[预览层级、重连去重、斜边锚点、分区框目标与就地标签](#phase2-canvas-connector-polish)已实施并自测，待 Windows 人工 QA。
- 轻量编辑器：[专项 E2E](#phase2-editor-e2e-review)发现的另存冲突目标名、含 `#` 文件语言误判均已修复，自测通过，待 Windows 人工 QA。
- 标签页错误隔离：[修复休眠/刷新失败横幅跨标签残留](#phase2-shell-error-tab-scoping)已实施并自测，待 Windows 人工 QA。
- 画布第二轮细节收口：[图形预览、线条端点、插入空间、卡片焦点与小地图](#phase2-canvas-round2-polish)已实施并自测，待 Windows 人工 QA。
- [v0.5.0 发布准备](#phase2-release-050)已完成并获用户授权发布，人工 QA 仍待签收。
- [电子表格画布与文本搜索筛选超大模块拆分](#phase2-spreadsheet-search-decomposition)（`P2-90`）已实施并完成定向自动化验证与 AI 隔离 Windows Release 真机人工模拟验收（3/3 通过，未打标签、未发布）。
- [资源管理器索引内存透明度、`Space` 解耦快速预览与临时集合批量协同](#phase2-explorer-deepening)（`P2-89`）已提交（`14d7a1fe`）、自测并通过 AI 隔离 Windows Release 真机人工模拟验收（3/3 通过，未打标签、未发布）。
- [画布阶段拆分、低缩放 LOD、选区导出与摘录智能排布](#phase2-canvas-deepening-perf)（`P2-88`）已提交（`acfb6089`）、自测并通过 AI 隔离 Windows Release 真机人工模拟验收（3/3 通过，未打标签、未发布）。
- [CAP-04 文内导航历史与 CAP-07 属性入口收口](#phase2-navigation-properties-capability)（`P2-87`）已实施并完成自测与 AI 隔离 Windows Release 真机人工模拟验收（彻底退役 `viewportFitRegistry.ts`，2/2 通过，未打标签、未发布）。
- [图片与 PDF 查看器模块化拆分](#phase2-image-pdf-decomposition)（`P2-86`）已提交（`8940692f`）、自测并通过用户授权的 AI 隔离 Windows Release 真机人工模拟验收（零行为变更，2/2 通过，未打标签、未发布）。
- [CAP-03 跨格式缩放与适配能力独立化](#phase2-zoom-fit-capability)（`P2-85`）已提交（`898b9c93`）、自测并通过用户授权的 AI 隔离 Windows Release 真机人工模拟验收（2/2 通过，未打标签、未发布）。
- [资源管理器与文本查看器模块化拆分](#phase2-explorer-text-decomposition)（`P2-84`）已提交（`422f3e47`）、自测并通过用户授权的 AI 隔离 Windows Release 真机人工模拟验收（零行为变更，3/3 通过，未打标签、未发布）。
- [CAP-02 跨格式打印能力独立化](#phase2-print-capability)（`P2-83`）已提交（`98257376`）、自测并通过用户授权的 AI 隔离 Windows Release 真机人工模拟验收（5/5 通过，未打标签、未发布）。
- [CAP-01 全格式查找收口与 2 处真机体验修复](#phase2-find-cap-closeout)（`P2-82`）已提交（`4ef551ef`）、自测并通过用户授权的 AI 隔离 Windows Release 真机人工模拟验收（未打标签、未发布）。
- [大文件模块化拆分](#phase2-large-file-decomposition)（`P2-81`）已提交（`3620de45`）、自测并通过用户授权的 AI 隔离 Windows Release 真机人工模拟验收（零行为变更，未打标签、未发布）。
- [CAP-01 跨格式查找能力样板](#phase2-find-capability-pilot)（`P2-80`）已提交（`cb9eefb1`）、自测并通过用户授权的 AI 隔离 Windows Release 真机人工模拟验收（未打标签、未发布）。
- [轻量编辑器与无限画布体验及性能深化](#phase2-editor-canvas-perf-052)（`P2-79`）已实施、自测并通过 AI 隔离 Windows Release 真机 WebView2 复验（未打标签、未发布，待用户签收）。
- [v0.5.1 稳态与性能诊断修复](#phase2-stability-051)（`P2-78`）已提交并推送 `master`（未打标签、未发布），已补齐 AI 隔离 Windows Release 真机 WebView2 复验，待用户签收。
- 轻量编辑器操作评审：[包 A 内容与位置](#phase2-editor-content-position)、[包 B 性能](#phase2-editor-performance)、[包 C 手感](#phase2-editor-handling)均已实施并自测。15 项人工清单已由 [AI 在 Windows 真机执行](#phase2-editor-native-qa)，待用户签收。

<a id="phase2-spreadsheet-search-decomposition"></a>
### P2-90 · 电子表格画布与文本搜索筛选超大模块拆分（2027-01-02，AI 授权模拟人工验收通过）

在不改变既有交互语义与性能基线的前提下，将最后两处 `> 2,500` 行核心查看器/交互单文件收敛至 `< 2,000` 行（**不打标签、不发布**）。零新增 Rust/npm 依赖、零 SQLite 迁移、零 IPC/DTO 变更，[人工复验](manual-qa.md#phase2-spreadsheet-search-decomposition)。

- **关键结构**：
  - **电子表格画布拆分（`SpreadsheetCanvasView.tsx`：2,751 → 1,919 行，`-832` 行 / `-30.2%`）**：
    - `paintSpreadsheetCanvas.ts`：纯 2D Canvas 网格绘制与合并/选中/命中/冻结分隔线渲染；同步新增 `paintSpreadsheetCanvas.test.ts` 验证筛选后物理行号映射到表头行号槽、高亮查找命中与冻结线绘制。
    - `useSpreadsheetDataCache.ts`：视口分块加载、请求序号防重入与单元格缓存查找（`ingestChunk` / `fetchChunk` / `lookupCell`）。
    - `useSpreadsheetSearch.ts`：当前表与跨表异步搜索流状态、取消与工作表切换协同（`applySheetSwitch` / `showSearchHit` / `runSearch` / `jumpHit`）。
  - **文本查找与过滤拆分（`useTextSearchFilter.ts`：3,151 → 1,979 行，`-1,172` 行 / `-37.2%`）**：
    - `useTextFilterContextActions.ts`：搜索历史提交/置顶/循环、预设条件、展开上下文抽屉（`handleToggleContext` / `handleMoreContext`）与回跳源码行（`handleJumpFromFilteredToSource`）。
    - `useTextSearchHighlightAndChips.ts`：日志高亮规则与过滤条件标签（Include/Exclude Chips、`Alt+L`、快速过滤）联动。
    - `useTextSearchLifecycle.ts`：查找/过滤模式切换、查询防抖输入、扫描停止以及切文档状态快照捕获/恢复（`captureSearchSnapshot` / `restoreSearchSnapshot`）。
- **ADR-010** 01/04/05/10/11：同目录按渲染/缓存/搜索/生命周期正交拆分，不增加跨层依赖或状态重复，不改变既有命令契约与外部接口。
- **自测结果**（遵守每日全量频率限制，执行定向严格验证）：
  - `python tests/scripts/check_architecture.py`（0 违规）、Python `test_*.py`（40/40）、`pnpm.cmd --dir apps/desktop typecheck`（0 错误）。
  - 定向 Vitest 18 文件（含 `officeViewer.test.tsx`、`csvAnalysis.test.tsx`、`textSearchT1.test.tsx`、`logAnalysisP0~P3`、`markdown*` 及新增 `paintSpreadsheetCanvas.test.ts`）：**170/170 通过**。
  - 定向 E2E 7 项（`log-filter-roundtrip`、`log-field-filter`、`log-filter`、`unicode-find`、`markdown-deep`、`bookmark-csv-window`、`text-source-copy`）：**7/7 通过**（`navigationToInteractive` P50 `250.3 ms` / P95 `253.9 ms`）。
- **AI Windows Release 真机 WebView2 复验**（隔离目录 `target/review-p290`、标识 `com.omniview.p290.qa`，未触碰正式 `%LOCALAPPDATA%\com.omniview.desktop`）：
  - **体积**：`check_fitness.py` 通过——Release EXE `22.75 MB`（LZMA `7.13 MB`）、PDFium `7.50 MB`（LZMA `2.91 MB`）、组合 LZMA **`10.03 MB`**、NSIS `OmniView_0.5.0_x64-setup.exe` **`10.34 MB`**。
  - **授权模拟人工验收**（`manual-qa.md` 3 项已勾选 `[x]`，3/3 通过，冷启动交互 `271 ms`）：日志过滤与上下文抽屉展开/回跳源码、`.xlsx` 名称框选列过滤与跨表搜索+还原、Markdown 表格渲染与文本定位（`1/1`）；3 张截图核对清晰且全流程零横向溢出。
  - **清理**：已清理 `target/review-p290/release/{build,incremental,omniview_desktop.pdb}`。

<a id="phase2-explorer-deepening"></a>
### P2-89 · 资源管理器索引内存透明度、`Space` 解耦快速预览与临时集合批量协同（2027-01-02，AI 授权模拟人工验收通过）

强化大目录列表透明度、独立 `Space` 快速预览手感和跨目录临时集合的批量工作流（**不打标签、不发布**）。零新增 Rust/npm 依赖、零 SQLite 迁移、零 IPC/DTO 变更，复用既有 `ExplorerSnapshotMeta.bytes_estimate`、`addFilesToCanvas`、`compareModeFor` 与文本/图片对比管线，补充 7 语种 6 项 `explorer.*` 词条，[人工复验](manual-qa.md#phase2-explorer-deepening)。

- **关键结构**：
  - **目录索引内存与截断透明度（M1）**：扩展 `ExplorerStatusBar.tsx` 展示快照预估内存（`explorer-index-stats`）与截断状态徽标（`explorer-truncated-badge`），扩展 `ExplorerBanners.tsx` 截断提示条（`explorer-truncated-banner` / `explorer-continue-scan-btn`），明确展示已检查条目数与内存估算（`explorer.truncated_detail`）。
  - **`Space` 解耦快速预览**：在 `ExplorerView.tsx` 与 `useExplorerShortcuts.ts` 中新增独立临时态 `quickLookOpen`（不修改持久化 `previewHidden` 偏好）；持久预览栏关闭时按 `Space` 立即打开/关闭放大快速预览并在导航、`Esc`、关闭时自动释放预览文档。
  - **临时集合跨目录批量协同**：扩展 `ExplorerOverlays.tsx` 与 `ExplorerView.tsx`，支持一键将集合内所有有效条目批量发送到自由记事画布（`explorer-collection-to-canvas`），以及在跨目录收集 2 项时直接调起对比（`explorer-collection-compare` → 自动进入文本 Diff / 图像对比 / 并排对比）。
- **ADR-010** 01/04/05/10/11：临时 `quickLookOpen` 仅归属当次查看交互，未污染持久化窗口偏好或目录索引快照模型；零新增依赖或跨层耦合。
- **自测结果**（执行定向严格验证）：
  - `python tests/scripts/check_architecture.py`（0 违规）、Python `test_*.py`（40/40）、`pnpm.cmd --dir apps/desktop typecheck`（0 错误）。
  - 定向 Explorer Vitest 全套 11 文件（含新增 `explorerDeepening.test.tsx`）：**226/226 通过**。
  - 定向 Explorer E2E 7 项（`directory-collection`、`directory-compare`、`directory-views`、`directory-filters`、`directory-preview-intent`、`directory-compact-chrome`、`directory-shell-commands`）：**7/7 通过**（`navigationToInteractive` P50 `246.0 ms` / P95 `258.6 ms`）。
- **AI Windows Release 真机 WebView2 复验**（隔离目录 `target/review-p289`、标识 `com.omniview.p289.qa`，未触碰正式 `%LOCALAPPDATA%\com.omniview.desktop`）：
  - **体积**：`check_fitness.py` 通过——Release EXE `22.75 MB`（LZMA `7.12 MB`）、PDFium `7.50 MB`（LZMA `2.91 MB`）、组合 LZMA **`10.03 MB`**、NSIS `OmniView_0.5.0_x64-setup.exe` **`10.34 MB`**。
  - **授权模拟人工验收**（`manual-qa.md` 3 项已勾选 `[x]`，3/3 通过，冷启动交互 `290 ms`）：状态栏实时显示 `索引 ~331 B`、关闭持久预览后按 `Space` 独立唤起并按 `Esc` 收起预览且不改持久偏好、跨父子目录将 `left-compare.txt` 与 `nested/right-compare.txt` 加入临时集合并经「对比 2 项」直接打开文本只读 Diff；3 张截图核对清晰且零横向溢出。
  - **清理**：已清理 `target/review-p289/release/{build,incremental,omniview_desktop.pdb}`。

<a id="phase2-canvas-deepening-perf"></a>
### P2-88 · 画布阶段拆分、低缩放 LOD、选区导出与摘录智能排布（2027-01-02，AI 授权模拟人工验收通过）

将超大单文件组件 `CanvasViewportStage.tsx`（3,703 → **2,173 行**，`-1,530 / -41.3%`，达 `< 2,200` 目标）拆分为 5 个同目录内聚 Hook，并落地画布阅读与摘录体验三项优化（**不打标签、不发布**）。零新增 Rust/npm 依赖、零 SQLite 迁移、零 IPC/DTO 变更，补充 7 语种完整选区导出词条，[人工复验](manual-qa.md#phase2-canvas-deepening-perf)。

- **关键结构**：
  - **画布模块拆分**：抽取 `useCanvasMediaImport.ts`、`useCanvasHistoryAndAlign.ts`、`useCanvasClipboardAndKeyboard.ts`、`useCanvasSearchAndLifecycle.ts`、`useCanvasBlockMutations.ts`，主组件 `CanvasViewportStage.tsx` 收敛至 **2,173 行**，完整保留既有快捷键、协同合并、脏保护及 Vite 懒加载分块。
  - **低缩放视图级 LOD（`< 35%`）**：在 `CanvasViewportStage.tsx` 计算 `lowDetail = !capturing && viewport.zoom < 0.35 && !selected && !editing && !playingMediaIds.has(block.id)`，透传至 `CanvasBlockItem` / `CanvasStageBlock.tsx`，在宏观概览缩放下渲染轻量轮廓卡（`data-testid="canvas-block-lod"`），选中、编辑、连线或导出捕获时自动恢复完整块渲染。
  - **选区 / 单分区框导出 PNG 与 Markdown**：扩展 `CanvasEdgeLayer.tsx`（`data-edge-from` / `data-edge-to`）、`canvasExport.ts`（`buildScene(..., includeBlockIds)`、`selectionToMarkdown` 按阅读顺序输出）、`useCanvasExportPrint.ts`（`handleExportSelectionPng` / `handleExportSelectionMarkdown`，单 Frame 自动展开包含内容并以 Frame 标题命名）与 `CanvasToolbar.tsx`（`canvas-export-selection-png-btn` / `canvas-export-selection-md-btn`）。
  - **摘录/截屏智能入位**：升级 `crates/omniview-notes/src/lib.rs` `next_slot_position`（结合当前活跃 `CanvasViewport` 可见区、优先首屏与邻近非重叠列排布，`rects_overlap_with_gap` 避让 `4000px` 等高长媒体），不再机械沉底于页面最下方。
- **ADR-010** 01/04/05/07/10/11：纯本地画布渲染与纯内核位置算法；选区导出复用既有只读导出管线且未新增外部依赖或 IPC 接口。
- **自测结果**（遵守每日全量频率限制，执行定向严格验证）：
  - `python tests/scripts/check_architecture.py`（0 违规）、Python `test_*.py`（40/40）、`cargo fmt --check`、`cargo clippy -p omniview-notes -p omniview-desktop -- -D warnings`、`cargo test -p omniview-notes`（33/33 通过）。
  - `pnpm.cmd --dir apps/desktop typecheck`（0 错误）；定向 Vitest 12 文件（含新增 `canvasExportSelectionLod.test.tsx` 4 项）：**195/195 通过**。
  - 定向 E2E（8/8 通过）：`phase2-notes-canvas`、`explorer-add-to-canvas`、`notes-beside-reading`、`phase2-canvas-selection-zoom`、`phase2-canvas-details`、`phase2-canvas-frames-and-shapes` 与 `phase2-canvas-large-dark-export`（同步校准其边缘裁剪前置断言为 `0 < visibleEdges < 200` 并强化打印表 `200` 条连线全量断言；`1,000` 块平移帧 P50 `16.7 ms` / P95 `16.8 ms`，全场景高分 PNG 导出 `1,716 ms`）。
- **AI Windows Release 真机 WebView2 复验**（隔离目录 `target/review-p288`、标识 `com.omniview.p288.qa`，未触碰正式 `%LOCALAPPDATA%\com.omniview.desktop`）：
  - **体积**：`check_fitness.py` 通过——Release EXE `22.75 MB`（LZMA `7.12 MB`）、PDFium `7.50 MB`（LZMA `2.91 MB`）、组合 LZMA **`10.02 MB`**、NSIS `OmniView_0.5.0_x64-setup.exe` **`10.33 MB`**。
  - **授权模拟人工验收**（`manual-qa.md` 3 项已勾选 `[x]`，3/3 通过，冷启动交互 `287 ms`）：`10%` 缩放进入 `canvas-block-lod`（`Ctrl+0` 恢复 `100%` 完整渲染）、框选 `Ctrl+G` 建区展开菜单启用 `导出所选区域 PNG / Markdown`（空选区隐藏）、`4000px` 超高块旁通过后端 `notes_append_doc_ref` 将摘录卡置入邻近首屏列（`x: 408, y: 80`）；3 张截图核对清晰且零横向溢出。
  - **清理**：已清理 `target/review-p288/release/{build,incremental,omniview_desktop.pdb}`。

<a id="phase2-navigation-properties-capability"></a>
### P2-87 · CAP-04 文内导航历史与 CAP-07 属性入口收口（彻底退役 `viewportFitRegistry`）（2027-01-02，AI 授权模拟人工验收通过）

按已批准统一方案（`CAP-04 + CAP-07`）抽离 `InDocHistoryEngine` / `useInDocHistory` 共享文内跳转栈与 `navigationCapability`（按 `viewId` 路由），迁入 PDF、EPUB 与 Markdown 查看器并在命令面板/快捷键速查表统一接入；同步抽离 `propertiesCapability`（按 `viewId` 路由）迁入全部 7 个查看器及外壳消费端，彻底删除历史遗留 [viewportFitRegistry.ts](apps/desktop/src/utils/viewportFitRegistry.ts)（**不打标签、不发布**）。零新增 Rust/npm 依赖、零 SQLite 迁移、零 IPC/DTO 变更、零新增词条，[人工复验](manual-qa.md#phase2-navigation-properties-capability)。

- **关键结构**：
  - 新增 `features/navigation/inDocHistory.ts`（`InDocHistoryEngine`、`useInDocHistory`，统一去重、对称回退/前进栈与上限裁剪；修复 `useInDocHistory` 返回值记忆化以避免 PDF 滚动热路径触发快捷键重绑）。
  - 新增 `viewers/navigationCapability.ts`（`NavigationCapability`、`registerNavigationCapability`、`navigationCapability`、`subscribeNavigationCapability`、`notifyNavigationCapabilityChanged`、`navigationCommands`、`commandsForNavigationCapability`），接入 `usePdfNavigation.ts` / `PdfViewer.tsx`、`useEpubNavigationHistory.ts` / `EpubViewer.tsx` 与 `MarkdownViewerPane.tsx` / `TextRichViewStage.tsx` / `TextViewer.tsx`。
  - 新增 `viewers/propertiesCapability.ts`（`PropertiesCapability`、`registerPropertiesCapability`、`propertiesCapability`、`subscribePropertiesCapability`、`notifyPropertiesCapabilityChanged`），迁入 `ImageViewer.tsx`、`PdfViewer.tsx`、`EpubViewer.tsx`、`useTextShellBindings.ts`、`DocxReaderView.tsx`、`PptxStageView.tsx`、`SpreadsheetCanvasView.tsx` 与外壳 7 处调用（`App.tsx`、`useShellViewportAndToasts.ts`、`ViewerDocumentBar.tsx`、`ShellTopMenubar.tsx`、`ShellTitleBar.tsx`、`CommandPalette.tsx`、`FileContextMenuActions.tsx`、`ShortcutCheatsheetModal.tsx`），删除 `utils/viewportFitRegistry.ts` 并更新 4 项既有测试、新增 [navigationCapability.test.tsx](apps/desktop/src/__tests__/navigationCapability.test.tsx)。
- **ADR-010** 01/04/07/10/11/15：文内跳转栈与属性能力严格按 `viewId` 归属活跃阅读面，与 Explorer 目录历史完全正交；同文件双开分屏历史栈零串扰；未声明能力的视图零额外开销。
- **自测结果**：
  - `python tests/scripts/check_architecture.py`（0 违规）、Python `test_*.py`（40/40）、`cargo fmt --check`、`cargo clippy --workspace --all-targets -- -D warnings`、`cargo test --workspace`（0 失败）：全部通过。
  - `pnpm.cmd typecheck`（0 错误）、`pnpm.cmd ipc:check`（8+4 文件）、Vitest（`--maxWorkers=3 --minWorkers=1`）：**191 文件 1,968/1,968 通过**。
  - 定向 E2E（16/16 通过）：`context-menu-targets`、`context-menu-formats`、`top-menu-navigation`、`shell-navigation`、`split-sheet-tools`、`split-status-owner`、`same-file-independent`、`markdown-f2`、`markdown-bookmarks`、`markdown-deep`、`print-scope`、`epub-bookmark-panes`、`pdf-bookmark-surfaces`、`epub-toc`、`pdf-page-search`、`epub-navigation`（`navigationToInteractive` P50 `245.5 ms` / P95 `456.3 ms`）。
- **AI Windows Release 真机 WebView2 复验**（隔离目录 `target/review-p287`、标识 `com.omniview.p287.qa`，未触碰正式 `%LOCALAPPDATA%\com.omniview.desktop` 或 `com.omniview.p237.qa`）：
  - **体积与分块**：`check_fitness.py` 通过——Release EXE `22.74 MB`（LZMA `7.12 MB`）、PDFium `7.50 MB`（LZMA `2.91 MB`）、组合 LZMA **`10.02 MB`**、NSIS `OmniView_0.5.0_x64-setup.exe` **`10.33 MB`**；Vite 懒加载保持独立（`App` `362.73 KB`、`TextViewer` `440.79 KB`、`NotesCanvasWorkspace` `311.86 KB`、`EpubViewer` `249.02 KB`、`ExplorerView` `213.83 KB`、`PdfViewer` `167.45 KB`、`LightweightTextEditor` `150.75 KB`、`OfficeViewer` `110.74 KB`）。
  - **授权模拟人工验收**（`manual-qa.md` 2 项已勾选 `[x]`，2/2 通过）：PDF 双开分屏仅操作 `#2`（目录跳至第 4 页、悬浮胶囊后退第 1 页、`Ctrl+K` 命令面板 `Alt+→` 前进回第 4 页、`#1` 无历史胶囊且不动、`docbar-properties-btn` 打开文档属性）、EPUB（目录跳 Chapter 2、`epub-nav-back` 返回 Chapter 1、`Ctrl+K` `Alt+→` 回到 Chapter 2、顶部菜单打开书籍属性）、Markdown（目录跳底部 `scrollTop: 6042.4` → `Alt+Left` 回顶 `24` → `Ctrl+K` `Alt+→` 回到 `6042.4`）与 `Ctrl+/` 速查表同源去重（`Alt+← / Alt+→` 归 `文档通用` 且不重复）；3 张截图核对清晰且零横向溢出。
  - **清理**：已清理 `target/review-p287/release/{build,incremental,omniview_desktop.pdb}`，保留 `omniview-desktop.exe`、`resources/pdfium.dll`、`locales/` 与 `bundle/nsis/OmniView_0.5.0_x64-setup.exe`。

<a id="phase2-image-pdf-decomposition"></a>
### P2-86 · 图片与 PDF 查看器模块化拆分（零行为变更）（2027-01-02，已提交 `8940692f`，AI 授权模拟人工验收通过）

承接 `P2-81` / `P2-84` 大文件模块化拆分策略，将剩余体积最大的两个多媒体文档查看器组件 `ImageViewer.tsx` 与 `PdfViewer.tsx` 拆分为内聚同目录 Hook 与展示子组件（**零行为变更、不打标签、不发布**）。零新增 Rust/npm 依赖、零 SQLite 迁移、零 IPC/DTO 变更、零新增词条，完整保留原有导出、`data-testid`、快捷键、`useLayoutEffect` 能力注册及 Vite 懒加载分块，[人工复验](manual-qa.md#phase2-image-pdf-decomposition)。

| 目标文件 | 拆分前 → 拆分后 | 迁出同目录模块 |
| --- | --- | --- |
| `ImageViewer.tsx` | 3,662 → **2,212 行**（`-1,450 / -39.6%`，达 `< 2,400` 目标） | `ImageViewerBars.tsx`、`ImageStageOverlays.tsx`、`useImageAnimationAndActions.ts`、`useImageKeyboardShortcuts.ts`、`useImagePointerHandlers.ts` |
| `PdfViewer.tsx` | 3,157 → **2,086 行**（`-1,071 / -33.9%`，达 `< 2,200` 目标） | `usePdfDocumentLoader.ts`、`usePdfRegionCopy.ts`、`usePdfShortcuts.ts`、`usePdfStageInteractions.ts`、`PdfStageOverlays.tsx` |

- **ADR-010** 01/04/07/10/11/15：拆分严格限定在 `components/image/` 与 `components/pdf/` 各自模块内部，不跨层、不修改 `App.tsx`、能力注册边界与 `Shell` 状态归属；Vite 懒加载分块保持独立（`App` `361.84 KB`、`TextViewer` `440.73 KB`、`NotesCanvasWorkspace` `311.86 KB`、`EpubViewer` `249.03 KB`、`ExplorerView` `213.83 KB`、`PdfViewer` `167.32 KB`、`LightweightTextEditor` `150.75 KB`、`OfficeViewer` `110.71 KB`、`ImageViewer` `96.08 KB`）。
- **自测结果**：
  - `python tests/scripts/check_architecture.py`（0 违规）、Python `test_*.py`（40/40）、`cargo fmt --check`、`cargo clippy --workspace --all-targets -- -D warnings`、`cargo test --workspace`（0 失败）：全部通过。
  - `pnpm.cmd typecheck`（0 错误）、`pnpm.cmd ipc:check`（8+4 文件）、Vitest（`--maxWorkers=3 --minWorkers=1`）：**190 文件 1,965/1,965 通过**（含 `imageViewer.test.tsx`、`pdfViewer.test.tsx`、`layoutGuard.test.tsx`、`viewerShortcutsS1.test.tsx`、`viewerToolbarS3.test.tsx`、`viewportFit.test.tsx` 等全部测试，零改测）。
  - 定向 E2E（16/16 通过）：`context-menu-formats`、`shell-navigation`、`split-sheet-tools`、`split-status-owner`、`same-file-independent`、`pdf-bookmark-surfaces`、`engineering-zoom`、`svg-local`、`broken-image-recovery`、`pdf-region`、`image-formats`、`pdf-middle-scroll`、`tiff-pixels`、`tiff-corrupt`、`image-compare`、`pdf-page-search`（`navigationToInteractive` P50 `238.6 ms` / P95 `311.9 ms`）。
- **AI Windows Release 真机 WebView2 复验**（隔离目录 `target/review-p286`、标识 `com.omniview.p286.qa`，未触碰正式 `%LOCALAPPDATA%\com.omniview.desktop` 或 `com.omniview.p237.qa`）：
  - **体积与分块**：`check_fitness.py` 通过——Release EXE `22.74 MB`（LZMA `7.11 MB`）、PDFium `7.50 MB`（LZMA `2.91 MB`）、组合 LZMA **`10.02 MB`**、NSIS `OmniView_0.5.0_x64-setup.exe` **`10.33 MB`**。
  - **授权模拟人工验收**（`manual-qa.md` 2 项已勾选 `[x]`，2/2 通过）：`p286` 图片全回归（长图、GIF、TIFF、SVG、EXIF Orientation=6、旋转/翻转/像素网格/测距双点、滚轮 `100% → 138%`、拖拽、幻灯片、`Ctrl+C`、`I` 展开直方图/EXIF、右键菜单、双开解除联动独立缩放 `#1 21% → 26%` vs `#2 20%`）与 PDF 全回归（`Ctrl+F` `"Sample"` 搜索 `第 1 / 4 处` + `F3` + 滚动条高亮、搜索/大纲/缩略图/书签/批注侧栏切换、视图菜单单页/跨页/封面/纸张色调/去白边、区块复制、标尺导读、`Ctrl+G` 跳转、`pdf-properties-modal` 含签名区、`pdf-link-peek` 悬停预览、`F5` 演示翻页、双开分屏），3 张截图（`p285-shortcuts-modal.png`、`p286-image-regression.png`、`p286-pdf-regression.png`）核对排版清晰且无外层横向溢出。
  - **清理**：已清理 `target/review-p286/release/{build,incremental,omniview_desktop.pdb}`，保留 `omniview-desktop.exe`、`resources/pdfium.dll`、`locales/` 与 `bundle/nsis/OmniView_0.5.0_x64-setup.exe`。

<a id="phase2-zoom-fit-capability"></a>
### P2-85 · CAP-03 跨格式缩放与适配能力独立化（按 `viewId` 路由）（2027-01-02，已提交 `898b9c93`，AI 授权模拟人工验收通过）

按已批准选项 A 抽离独立 `CAP-03` 缩放与适配能力模块（`viewers/zoomFitCapability.ts`），将全部 9 个视图与 7 个外壳消费入口统一按 `viewId` 路由，彻底移除 `ViewportFitController` 中的缩放/适配/`documentActionsInMenu` 字段，并修复分屏同型视图切换时的能力签名缓存问题（**不打标签、不发布**）。零新增 Rust/npm 依赖、零 SQLite 迁移、零 IPC/DTO 变更、零新增词条，[人工复验](manual-qa.md#phase2-zoom-fit-capability)。

- **关键结构**：
  - 新增 `viewers/zoomFitCapability.ts`（`ViewportFitAction`、`ZoomFitCapability`、`registerZoomFitCapability`、`zoomFitCapability`、`subscribeZoomFitCapability`、`notifyZoomFitCapabilityChanged`、`emitZoomFeedback`、`subscribeZoomFeedback`、`invokeZoomFitAction`）。
  - 迁入全部 9 个视图：`ImageViewer.tsx`、`PdfViewer.tsx`、`EpubViewer.tsx`、`useTextShellBindings.ts`、`LightweightTextEditor.tsx`、`useCanvasCommands.ts`、`DocxReaderView.tsx`、`PptxStageView.tsx`、`SpreadsheetCanvasView.tsx`（全部于 `useLayoutEffect` 按各自 `viewId` 注册）。
  - 迁移全部 7 个外壳消费端：`useShellViewportAndToasts.ts`（在 `fitSignatureRef` 纳入 `docId`/`viewId` 以防同型分屏签名碰撞导致视图菜单漏刷新）、`ViewerDocumentBar.tsx`、`ShellTopMenubar.tsx`、`ShellTitleBar.tsx`、`CommandPalette.tsx`、`ShellFileContextMenu.tsx`、`ShortcutCheatsheetModal.tsx`、`App.tsx`；同步将 `viewportFitRegistry.ts` 收敛为仅管理 `openProperties` 与 `propertiesLabelKey`。
- **ADR-010** 01/04/07/10/11/15：缩放与适配状态严格按 `viewId` 路由并归属视图本身；同文件分屏双开互不串扰；纯查看路径零额外开销。
- **自测结果**：
  - `python tests/scripts/check_architecture.py`（0 违规）、`test_*.py`（40/40）、`cargo fmt --check`、3 组 `cargo clippy -- -D warnings`、`cargo test --workspace`（0 失败）：全部通过。
  - `pnpm.cmd typecheck`（0 错误）、`pnpm.cmd ipc:check`（8+4 文件）、Vitest（`--maxWorkers=3 --minWorkers=1`）：**190 文件 1,965/1,965 通过**（迁改 14 个既有测试并新增 `zoomFitCapability.test.tsx`）。
  - 定向 E2E（12/12 通过）：`same-file-independent`、`split-sheet-tools`、`split-status-owner`、`shell-navigation`、`pdf-page-search`、`epub-navigation`、`docx-outline`、`slide-presentation`、`phase2-editor-lifecycle`、`phase2-notes-canvas`、`top-menu-navigation`、`context-menu-targets`（`navigationToInteractive` P50 `248.4 ms` / P95 `259.9 ms`）。
- **AI Windows Release 真机 WebView2 复验**（隔离目录 `target/review-p285`、标识 `com.omniview.p285.qa`，未触碰正式 `%LOCALAPPDATA%\com.omniview.desktop` 或 `com.omniview.p237.qa`）：
  - **体积与分块**：`check_fitness.py` 通过——Release EXE `22.74 MB`（LZMA `7.11 MB`）、PDFium `7.50 MB`（LZMA `2.91 MB`）、组合 LZMA **`10.02 MB`**、NSIS `OmniView_0.5.0_x64-setup.exe` **`10.32 MB`**；Vite 懒加载分块独立（`App` `370.53 KB`、`TextViewer` `451.31 KB`、`NotesCanvasWorkspace` `319.34 KB`、`EpubViewer` `255.01 KB`、`ExplorerView` `218.97 KB`、`PdfViewer` `165.35 KB`、`LightweightTextEditor` `154.36 KB`、`OfficeViewer` `113.37 KB`、`ImageViewer` `89.84 KB`）。
  - **WebView2 双开独立性冒烟**：PDF 同文件分屏双开（`110%`）仅操作 `#2` 放大至 `150%`、`视图 → 适应页宽` 与命令面板重置为 `100%`，全程 `#1` 保持 `110%`；图片分屏双开解除对比联动后仅操作 `#1` 放大（`55% → 69%`），`#2` 保持 `55%`；2 张截图核对正常且无外层横向溢出。
  - **授权模拟人工验收**（`manual-qa.md` 2 项已勾选 `[x]`，2/2 通过）：在 `com.omniview.p286.qa` 隔离 Windows Release 真机完整复验 PDF / `.txt` / 图片三类双开分屏独立缩放与适配（PDF `#2 100% → 125%` 独立变化、`#1` 维持 `100%`；TXT `#2 100% → 114%`、`#1` 维持 `100%`；图片解除联动 `#1 21% → 26%` → 右键 `100%`、`#2` 维持 `20%`），并依次实测全部 12 种视图格式（Image、PDF、EPUB 流式/固定版式、DOCX、PPTX、XLSX、TXT、Markdown、LOG 外置视图菜单、LightweightTextEditor、NotesCanvasWorkspace）缩放入口与 `Ctrl+/` 快捷键速查表，全流程无外层横向溢出。
  - **清理**：已清理 `target/review-p285/release/{build,incremental,omniview_desktop.pdb}`，保留可执行与 NSIS 验收入口。

<a id="phase2-explorer-text-decomposition"></a>
### P2-84 · 资源管理器与文本查看器模块化拆分（零行为变更）（2027-01-02，已提交 `422f3e47`，AI 授权模拟人工验收通过）

承接 `P2-81` 大文件模块化拆分策略，将剩余体积最大的两个前端视图组件 `ExplorerView.tsx` 与 `TextViewer.tsx` 拆分为内聚同目录 Hook 与展示子组件（**零行为变更、不打标签、不发布**）。零新增 Rust/npm 依赖、零 SQLite 迁移、零 IPC/DTO 变更、零新增词条，完整保留原有导出、`data-testid`、快捷键、`useLayoutEffect` 能力注册及 Vite 懒加载分块，[人工复验](manual-qa.md#phase2-explorer-text-decomposition)。

| 目标文件 | 拆分前 → 拆分后 | 迁出同目录模块 |
| --- | --- | --- |
| `ExplorerView.tsx` | 4,947 → **3,178 行**（`-1,769 / -35.8%`，达 `< 3,200` 目标） | `useExplorerFileOps.ts`、`useExplorerContextActions.ts`、`useExplorerShortcuts.ts`、`ExplorerTreeNode.tsx`、`ExplorerBanners.tsx`、`ExplorerStatusBar.tsx` |
| `TextViewer.tsx` | 4,211 → **2,625 行**（`-1,586 / -37.7%`，达 `< 2,800` 目标） | `useTextDocumentLoader.ts`（含 `sourceViewport` 导出）、`useTextLineInteractions.ts`、`useTextShellBindings.ts`、`TextSourceStage.tsx`、`TextViewerBanners.tsx`、`TextViewerModals.tsx` |

- **ADR-010** 01/04/07/10/11/15：拆分严格限定在 `components/explorer/` 与 `components/text/` 各自模块内部，不跨层、不修改 `App.tsx` 与 `Shell` 状态归属；Vite 懒加载分块保持独立（`App` 361.3 KB、`TextViewer` 440.7 KB、`ExplorerView` 213.8 KB、`NotesCanvasWorkspace` 311.8 KB、`PdfViewer` 161.4 KB、`LightweightTextEditor` 150.8 KB、`OfficeViewer` 110.6 KB）。
- **自测结果**：
  - `python tests/scripts/check_architecture.py`（0 违规）、Python `test_*.py`（40/40）、`cargo fmt --all -- --check`、3 组 `cargo clippy -- -D warnings`（含 `ipc-contract`）、`cargo test --offline --locked --workspace -j 2 --quiet`（0 失败）：全部通过。
  - `pnpm.cmd typecheck`（0 错误）、双端 IPC 生成校验（8+4 文件）、Vitest（`--maxWorkers=3 --minWorkers=1`）：**189 文件 1,963/1,963 通过**（含 `layoutGuard.test.tsx` 及全部 Explorer/Text 测试）。
  - 定向 E2E（23/23 通过）：`shell-navigation`、`same-file-independent`、`directory-focus`、`directory-tabs`、`preview-formats`、`directory-roundtrip`、`directory-filters`、`directory-views`、`directory-live-update`、`directory-shell-commands`、`directory-split`、`directory-compare`、`directory-windowing`、`directory-preferences`、`bookmark-structured`、`text-source-copy`、`text-outline`、`unicode-find`、`log-scroll-drag`、`log-filter`、`json-deep-search`、`markdown-deep`、`print-scope`（`navigationToInteractive` P50 `241.1 ms` / P95 `255.3 ms`）。
- **AI Windows Release 真机 WebView2 复验**（隔离目录 `target/review-p284`、标识 `com.omniview.p284.qa`，WebView2 `Edg/159.0.4402.78`，未触碰正式 `%LOCALAPPDATA%\com.omniview.desktop` 或 `com.omniview.p237.qa`）：
  - **体积与分块**：`check_fitness.py` 通过——Release EXE `22.74 MB`（LZMA `7.11 MB`）、PDFium `7.50 MB`（LZMA `2.91 MB`）、组合 LZMA **`10.02 MB`**、NSIS `OmniView_0.5.0_x64-setup.exe` **`10.32 MB`**。
  - **清理**：确认无 `review-p284` 进程后，仅删除 `target/review-p284/release/{build,incremental,omniview_desktop.pdb}`，保留 `omniview-desktop.exe`、`resources/pdfium.dll`、`locales/` 与 `bundle/nsis/OmniView_0.5.0_x64-setup.exe`。
  - **授权模拟人工验收**（`manual-qa.md` 2 项已勾选 `[x]`，3/3 通过）：`p284-explorer-full`（269 ms，目录树切换、文档预览、网格/列表切换、筛选与 `Esc` 清除、新建文件夹落盘、行右键菜单与 `Esc` 关闭、临时集合开关）、`p284-text-source-full`（272 ms，虚滚动日志行、`Ctrl+F`/`F3`/`Esc`、`Ctrl+G` 跳转第 80 行、`Ctrl+P` 打印弹窗、`Alt+Enter` 属性弹窗、行右键菜单、进入与退出轻量编辑）、`p284-text-rich-full`（287 ms，Markdown 阅读 ↔ 源码切换、JSON 树视图 ↔ 源码切换）。4 张截图核对正常且无外层横向溢出。

<a id="phase2-print-capability"></a>
### P2-83 · CAP-02 跨格式打印能力独立化（按 `viewId` 路由）（2027-01-02，已提交 `98257376`，AI 授权模拟人工验收通过）

按已批准选项 A 抽离独立 `CAP-02` 打印能力模块（`viewers/printCapability.ts`），将全部 9 个视图与 5 个外壳入口及 `useShellViewportAndToasts` 统一到单一能力源，并彻底移除 `ViewportFitController` 中的 `print` 与 `isPrinting` 字段（**不打标签、不发布**）。零新增 Rust/npm 依赖、零 SQLite 迁移、零 IPC/DTO 变更、零新增词条，[人工复验](manual-qa.md#phase2-print-capability)。

- **关键结构**：
  - 新增 `viewers/printCapability.ts`（`PrintCapability`、`registerPrintCapability`、`printCapability`、`subscribePrintCapability`、`notifyPrintCapabilityChanged`、`printCommand`、`commandsForPrintCapability`）。
  - 迁入全部 9 个视图：`PdfViewer.tsx`（含 `docActions.printing` 变动触发 `notifyPrintCapabilityChanged()`）、`EpubViewer.tsx`（仅 `hasChapter` 时注册）、`ImageViewer.tsx`、`TextViewer.tsx`、`DocxReaderView.tsx`、`PptxStageView.tsx`、`SpreadsheetCanvasView.tsx`、`LightweightTextEditor.tsx`、`useCanvasCommands.ts`。
  - 迁移全部 5 个外壳入口与状态订阅：`ViewerDocumentBar.tsx`、`ShellTopMenubar.tsx`、`CommandPalette.tsx`、`ShellFileContextMenu.tsx`、`ShortcutCheatsheetModal.tsx`、`useShellViewportAndToasts.ts`；同步移除 `viewportFitRegistry.ts` 的 `print`/`isPrinting`。
- **ADR-010** 01/04/07/10/11/15：打印能力按 `viewId` 隔离，同文件双开分屏互不干扰打印可用性与状态；纯查看路径仅注册轻量回调，无额外开销。
- **自测结果**：
  - `Select-String` 确认外壳消费者与 `viewportFitRegistry.ts` 中 `ctrl?.print` / `controller?.print` / `documentMenuController?.print` 零残留。
  - `python tests/scripts/check_architecture.py`（0 违规）、Python `test_*.py`（40/40）、`cargo fmt --all -- --check`、3 组 `cargo clippy -- -D warnings`（含 `ipc-contract`）、`cargo test --offline --locked --workspace -j 2 --quiet`（0 失败）：全部通过。
  - `pnpm.cmd typecheck`（0 错误）、双端 IPC 生成校验（8+4 文件）、Vitest（`--maxWorkers=3 --minWorkers=1`）：**189 文件 1,963/1,963 通过**（更新 7 个既有测试并新增 `printCapability.test.tsx`）。
  - 定向 E2E（13/13 通过）：`context-menu-targets`、`context-menu-formats`、`top-menu-navigation`、`shell-navigation`、`split-sheet-tools`、`same-file-independent`、`print-scope`、`pdf-page-search`、`epub-navigation`、`docx-outline`、`slide-presentation`、`phase2-editor-lifecycle`、`phase2-notes-canvas`（`navigationToInteractive` P50 `102.9 ms` / P95 `259 ms`）。
- **AI Windows Release 真机 WebView2 复验**（隔离目录 `target/review-p283`、标识 `com.omniview.p283.qa`，WebView2 `Edg/159.0.4402.78`，未触碰正式 `%LOCALAPPDATA%\com.omniview.desktop` 或 `com.omniview.p237.qa`）：
  - **体积与分块**：`check_fitness.py` 通过——Release EXE `22.73 MB`（LZMA `7.11 MB`）、PDFium `7.50 MB`（LZMA `2.91 MB`）、组合 LZMA **`10.02 MB`**、NSIS `OmniView_0.5.0_x64-setup.exe` **`10.32 MB`**；Vite 懒加载保持独立（`App` 361.3 KB、`NotesCanvasWorkspace` 311.8 KB、`LightweightTextEditor` 150.8 KB、`OfficeViewer` 110.6 KB）。
  - **清理**：确认无 `review-p283` 进程后，仅删除 `target/review-p283/release/{build,incremental,omniview_desktop.pdb}`，保留 `omniview-desktop.exe`、`resources/pdfium.dll`、`locales/` 与 `bundle/nsis/OmniView_0.5.0_x64-setup.exe`。
  - **授权模拟人工验收**（`manual-qa.md` 2 项已勾选 `[x]`，5/5 通过）：`p283-text-print-entries`（287 ms，`docbar`/`file-menu`/`ctx-print`/`palette` 全部 4 个入口均打开 `text-print-modal`，速查表含 `Ctrl+P`）、`p283-office-print`（282 ms，XLSX 打印弹窗正常）、`p283-pptx-print`（300 ms，PPTX 讲义打印弹窗正常）、`p283-pdf-dual-print-entries`（261 ms，同文件双开两侧分屏均独立显示可用 `docbar-print-btn`）、`p283-txt-dual-print-isolation`（281 ms，TXT 分屏双开 `#1`/`#2` 均独立显示 `docbar-print-btn` 并各自打开/关闭 `text-print-modal`）。4 张截图核对正常且无外层横向溢出。

<a id="phase2-find-cap-closeout"></a>
### P2-82 · CAP-01 全格式查找收口与 2 处真机体验修复（2027-01-02，已提交 `4ef551ef`，AI 授权模拟人工验收通过）

按已批准选项 A 完成 `CAP-01` 跨格式查找彻底收口并修复 `P2-80`/`P2-81` 真机复验中发现的 2 处交互细节（**不打标签、不发布**）。零新增 Rust/npm 依赖、零 SQLite 迁移、零 IPC/DTO 变更、零新增词条，[人工复验](manual-qa.md#phase2-find-cap-closeout)。

| 切片 | 问题与修复 | 涉及层 |
| --- | --- | --- |
| 1 · `CAP-01` 注册表彻底收口 | `findCapability.ts` 新增 `notifyFindCapabilityChanged()`；迁入最后 6 个仍走兜底路径的视图/模块（`TextViewer.tsx`、`DocxReaderView.tsx`、`PptxStageView.tsx`、`SpreadsheetCanvasView.tsx`、`LightweightTextEditor.tsx`、`useCanvasCommands.ts`），并在 PDF/EPUB/Text/Office/Canvas 状态切换时通知订阅者。彻底移除 `ViewportFitController.toggleFind` 与 `ViewerDocumentBar`/`CommandPalette`/`ShellFileContextMenu`/`ShortcutCheatsheetModal` 全部兼容分支。 | `viewers/findCapability.ts`、`viewportFitRegistry.ts`、外壳 4 入口、6 视图 |
| 2 · 放大镜悬停气泡不遮挡搜索条 | `ViewerDocumentBar.tsx` 的 `docbar-find-btn` 透传 `aria-expanded={Boolean(findCap?.isOpen?.())}`，复用既有 CSS `:not([aria-expanded="true"])::after` 规则，搜索条展开时自动隐藏悬停气泡，不再盖住 EPUB/PDF/Office 输入框左侧。 | `ViewerDocumentBar.tsx` |
| 3 · 单行文本框左侧缩放热区去重叠 | `CanvasResizeHandles.tsx` 对不含角手柄的独立 `w`/`e` 边手柄（即 `TEXT_RESIZE_HANDLES = ['w']`）由 `inset-y-3` 扩至 `inset-y-0.5`，使 37–44 px 单行文本框左侧抓手高达 31–40 px，上下避开居中 16 px 连接端口；保留中心端口拉线能力，多手柄方框保持 `inset-y-3`。 | `CanvasResizeHandles.tsx` |

- **ADR-010** 01/04/07/10/11/15：查找能力 100% 由 `CAP-01` 单源驱动，状态归视图 `viewId`，纯查看路径零额外开销；画布手柄修复严格限定于纯表现组件内。
- **自测结果**：
  - `Select-String` 确认 `viewportFitRegistry.ts`、`useCanvasCommands.ts`、外壳 4 入口、`office/*` 与 `LightweightTextEditor.tsx` 中 `toggleFind` 零残留。
  - `python tests/scripts/check_architecture.py`（0 违规）、Python `test_*.py`（40/40）、`cargo fmt --all -- --check`、3 组 `cargo clippy -- -D warnings`（含 `ipc-contract`）、`cargo test --offline --locked --workspace -j 2 --quiet`（0 失败）：全部通过。
  - `pnpm.cmd typecheck`（0 错误）、双端 IPC 生成校验（8+4 文件）、Vitest（`--maxWorkers=3 --minWorkers=1`）：**188 文件 1,961/1,961 通过**（含更新 `commandPalette.test.tsx`/`shellFeatures.test.tsx`/`viewerToolbarS3.test.tsx` 及 `findCapability.test.tsx` 新增 `aria-expanded` 与 `CanvasResizeHandles` 断言）。
  - 定向 E2E（20/20 通过）：`context-menu-targets`、`context-menu-formats`、`shell-navigation`、`split-sheet-tools`、`same-file-independent`、`unicode-find`、`json-deep-search`、`epub-fold-search`、`pdf-page-search`、`epub-navigation`、`docx-outline`、`slide-presentation`、`phase2-editor-lifecycle`、`phase2-notes-canvas`、`phase2-canvas-resize-grips`、`phase2-canvas-selection-zoom`、`phase2-canvas-details`、`phase2-canvas-frames-and-shapes`、`phase2-text-port-resize`、`phase2-canvas-connectors`（`navigationToInteractive` P50 `165.7 ms` / P95 `255.8 ms`）。
- **AI Windows Release 真机 WebView2 复验**（隔离目录 `target/review-p282`、标识 `com.omniview.p282.qa`，WebView2 `Edg/159.0.4402.78`，未触碰正式 `%LOCALAPPDATA%\com.omniview.desktop` 或 `com.omniview.p237.qa`）：
  - **体积与分块**：`check_fitness.py` 通过——Release EXE `22.73 MB`（LZMA `7.10 MB`）、PDFium `7.50 MB`（LZMA `2.91 MB`）、组合 LZMA **`10.01 MB`**、NSIS `OmniView_0.5.0_x64-setup.exe` **`10.32 MB`**；Vite 懒加载保持独立（`App` 360.6 KB、`NotesCanvasWorkspace` 311.8 KB、`LightweightTextEditor` 150.7 KB、`OfficeViewer` 110.4 KB）。
  - **清理**：确认无 `review-p282` 进程后，仅删除 `target/review-p282/release/{build,incremental,omniview_desktop.pdb}`，保留 `omniview-desktop.exe`、`resources/pdfium.dll`、`locales/` 与 `bundle/nsis/OmniView_0.5.0_x64-setup.exe`。
  - **授权模拟人工验收**（`manual-qa.md` 3 项已勾选 `[x]`，8/8 通过）：`p282-docbar-{pdf,epub,text}` 与 `p282-office-{docx,xlsx}`（257–278 ms）均验证 `docbar-find-btn` 开启时 `aria-expanded="true"` 且 `::after` 悬停气泡为 `none`、`Escape` 复位 `"false"`；`p282-editor-find-and-shortcuts`（270 ms，`Ctrl+F` 与顶栏 `⌘` 命令面板开启，速查表 `allCtrlF: 1`、`docHasCtrlF: false`）；`p282-canvas-find-and-shortcuts`（267 ms，`Ctrl+F` 与 `Ctrl+K` 命令面板开启，速查表 `findKbds: 1`、`docHasCtrlF: false`）；`p282-canvas-west-resize`（270 ms，`37 px` 单行文本框左侧 `31 px` 抓手上沿 `+60 px`、下沿 `+48 px` 且连线 `0` 条，居中端口仍拉出连线 `1` 条）。5 张截图核对正常且无外层横向溢出。

<a id="phase2-large-file-decomposition"></a>
### P2-81 · 大文件模块化拆分（零行为变更）（2027-01-02，已提交 `3620de45`，AI 授权模拟人工验收通过）

按已批准 T3 选项 A 对 `CanvasViewportStage.tsx` 与 `LightweightTextEditor.tsx` 做内聚模块化拆分（**零行为变更、不打标签、不发布**）。零新增 Rust/npm 依赖、零 SQLite 迁移、零 IPC/DTO 变更、零新增词条，保留全部 props、导出（含 `pendingCanvasSaves` 重导出）、`data-testid`、样式、快捷键与 Vite 懒加载分块。[人工复验](manual-qa.md#phase2-large-file-decomposition)。

| 目标文件 | 拆分前 → 拆分后 | 迁出同目录模块 |
| --- | --- | --- |
| `CanvasViewportStage.tsx` | 6,085 → **3,702 行**（`-2,383 / -39.2%`，达 `< 3,800` 目标） | `CanvasOverlays.tsx`、`CanvasStageBlock.tsx`、`CanvasStageChrome.tsx`（含 `CanvasPageHeader`）、`canvasBackground.ts`、`canvasContextMenu.ts`、`useCanvasCommands.ts`、`useCanvasExportPrint.ts`、`useCanvasSave.ts`（`pendingCanvasSaves` 由舞台文件重导出）、`useCanvasStagePointer.ts` |
| `LightweightTextEditor.tsx` | 3,706 → **2,374 行**（`-1,332 / -35.9%`，达 `< 2,500` 目标） | `EditorBanners.tsx`、`EditorContextMenu.tsx`、`EditorStatusBar.tsx`、`EditorToolbar.tsx`、`editorPrintHelpers.tsx`、`useEditorCommands.ts`、`useEditorSaveFlow.ts` |

- **顺带修正**：`viewerToolbarS3.test.tsx:512` 同步 `P2-80` 契约，改断言 `findCapability('document:903')?.toggle`；`EditorToolbar.tsx` 修正 `runFormat` 参数类型为 `EditorView`。
- **ADR-010** 01/04/07/10/11/15：模块拆分全部限定在编辑器与画布组件目录内，不跨层、不改变状态归属或接口契约；Vite 懒加载分块保持独立：`NotesCanvasWorkspace-Bv9WvF5e.js`（311.0 KB）、`LightweightTextEditor-D7xnhsiu.js`（150.4 KB）、`App-DenbZKJx.js`（360.6 KB）。
- **自测结果（联合 `P2-80` + `P2-81`）**：
  - `cargo fmt --all -- --check`、`cargo clippy --workspace --all-targets -- -D warnings` 及 `omniview-wiring`/`omniview-desktop` `--features ipc-contract`：全部通过（0 警告）。
  - `cargo test --offline --locked --workspace -j 2 --quiet`：0 失败（默认忽略项不变）。
  - `pnpm.cmd typecheck`（0 错误）、双端 IPC 生成校验（8+4 文件）、`python tests/scripts/check_architecture.py`（0 违规）、Python `test_*.py`（40/40）：全部通过。
  - Vitest（`--maxWorkers=3 --minWorkers=1`）：**188 文件 1,960/1,960 通过**（含 `findCapability.test.tsx`、`viewerToolbarS3.test.tsx` 与 `layoutGuard.test.tsx`）。
  - 定向 E2E（16/16 通过）：`context-menu-targets`、`context-menu-formats`、`shell-navigation`、`same-file-independent`、`epub-fold-search`、`pdf-page-search`、`epub-navigation`、`phase2-editor-outside-change`、`phase2-editor-large-find`（`largeFind: 85.2 ms`）、`phase2-editor-lifecycle`、`phase2-notes-canvas`、`phase2-synergy-and-ux-regressions`、`phase2-canvas-selection-zoom`、`phase2-canvas-details`、`phase2-canvas-frames-and-shapes`、`phase2-canvas-connectors`（`navigationToInteractive` P50 `164.8 ms` / P95 `267.9 ms`）。
- **AI Windows Release 真机 WebView2 复验**（隔离目录 `target/review-p281`、标识 `com.omniview.p281.qa`，WebView2 `Edg/159.0.4402.78`，未触碰正式 `%LOCALAPPDATA%\com.omniview.desktop` 或 `com.omniview.p237.qa`）：
  - **体积门禁**：`check_fitness.py` 通过——Release EXE 22.73 MB（LZMA 7.10 MB）、PDFium 7.50 MB（LZMA 2.91 MB）、组合 LZMA **10.01 MB**、NSIS 安装包 `OmniView_0.5.0_x64-setup.exe` **10.32 MB**（低于 12 MB 预警与 15 MB 红线）。
  - **中间产物清理**：已核对无 `review-p281` 进程运行，仅删除 `target/review-p281/release/{build,incremental,omniview_desktop.pdb}`，保留 `omniview-desktop.exe`、`resources/pdfium.dll`、`locales/` 与 `bundle/nsis/OmniView_0.5.0_x64-setup.exe`。
  - **授权模拟人工验收**（`manual-qa.md` 两项已勾选 `[x]`）：`p281-editor-full`（245 ms，Markdown 全套工具/查找替换/跳转第 4 行/右键菜单/返回只读）、`p281-editor-json-full`（282 ms，JSON 格式化/撤销重做/快捷键/右键菜单/返回只读）与 `p281-canvas-full`（270 ms，4 背景像素采样 `dots:232/lines:3085/grid:5903/blank:0`、双击与工具栏加块并自动保存、拖拽移动 `+98/+38`、东侧手柄缩放 `+92`、框选对齐条、连线 `0→1` 与撤销重做 `1→0→1`、空白与块右键菜单、更多/导出菜单、`"已自动保存"`）均通过，5 张截图核对正常且无外层横向溢出。

<a id="phase2-find-capability-pilot"></a>
### P2-80 · CAP-01 跨格式查找能力样板（PDF + EPUB）（2027-01-02，已提交 `cb9eefb1`，AI 授权模拟人工验收通过）

按已批准 T3 选项 A 建立跨格式查找能力模块 `CAP-01`（**不打标签、不发布**）。零新增 Rust/npm 依赖、零 SQLite 迁移、零 IPC/DTO 变更、零新增词条，[人工复验](manual-qa.md#phase2-find-capability-pilot)。

- **关键结构**：新增 `viewers/findCapability.ts`、`features/find/findSession.ts`、`features/find/useDocumentFind.ts` 与 `findCapability.test.tsx`；迁移 `usePdfSearch.ts` / `PdfViewer.tsx` 与 `useEpubSearch.ts` / `EpubViewer.tsx` 接入统一会话与能力注册；`ViewerDocumentBar.tsx` 改用 `useLayoutEffect` 订阅能力注册以避免漏掉兄弟组件注册，`CommandPalette.tsx`、`ShellFileContextMenu.tsx` 与 `ShortcutCheatsheetModal.tsx` 从同一能力源读取可用性与入口。
- **ADR-010** 01/04/07/10/11/15：查找会话状态归视图 (`viewId`)，外壳四处入口同源，PDF/EPUB 各自适配器保留原文检索与高亮语义，纯查看路径未声明能力时零开销。
- **AI Windows Release 真机 WebView2 复验**（随 `target/review-p281` / `com.omniview.p281.qa` 实测）：
  - **授权模拟人工验收**（`manual-qa.md` 两项已勾选 `[x]`）：`p280-pdf-full` 通过（263 ms，4/4 入口 `docbar`/`Ctrl+F`/右键 `ctx-find`/命令面板 `Ctrl+K`、`F3`/`Shift+F3` 步进、快切 `OmniViewPage003` 收敛 `第 1 / 1 处`、同文件双开 `#1`=`OmniViewPage001` 与 `#2`=`OmniViewPage004` 独立会话且 `Escape` 仅关右侧）；`p280-epub-full` 通过（267 ms，3/3 入口 `docbar`/`Ctrl+F`/命令面板 `Ctrl+K`、跨章 `1 / 2`(第 1 章) ↔ `2 / 2`(第 2 章)、快切 `包內` → `外部` 收敛第 2 章 `1 / 2`）。

<a id="phase2-editor-canvas-perf-052"></a>
### P2-79 · 轻量编辑器与无限画布体验及性能深化（2027-01-02，自测与 AI 真机复验通过，待用户签收）

承接 `P2-78` 推进 v0.5.0 后第 2 包核心性能优化与一致性修复（**不打标签、不发布**）。零新增 Rust/npm 依赖、零 SQLite 迁移、零 IPC/DTO 变更、零新增词条，[人工复验](manual-qa.md#phase2-editor-canvas-perf-052)。

| 切片 | 问题与修复 | 涉及层 |
| --- | --- | --- |
| 1 · 分片可取消全部替换 | `editorSearchPanel.ts` 的 `replaceEvery` 不再调用同步 `replaceAll(view)`，改用既有 `scanInSlices` 分片收集 `ChangeSpec[]`（保留正则分组 `$1`/`$&`/`$$`、`unquoteSearch` 转义、选区作用域与精确匹配校验），文档/查询变更或面板关闭时自动取消，收集完成后单次 `view.dispatch` 原子提交，支持单步 `Ctrl+Z` 全量撤销。 | `editorSearchPanel.ts` |
| 2 · 另存为后继续监听外部修改 | `handleSavedEditUri` 在 `oldDocId < 0` 或保存至新 `file:` URI 时，调用 `engineClient.docOpen(nextUri)` + `replaceTab` + `rebindEditorSessionDoc`（保留 `key={editingSession.draft_id}` 不重置编辑器与撤销栈），校验缓存 URI 防并发二次另存为竞态，成功后清除 `diskUnwatched` 与旧 `ignoredDiskChange` 并关闭旧 `oldDocId`。 | `useEditorDraftLifecycle.ts` |
| 3 · 大型配置文件自动诊断上限 | `LightweightTextEditor.tsx` 新增 `MAX_AUTO_DIAGNOSTICS_CHARS = 2 * 1024 * 1024`，超过 2 MiB 的 JSON/YAML/XML/TOML/INI 跳过后台自动 `validateConfig` IPC 序列化（避免数 MB 停顿诊断卡顿），同时保留手动 JSON 格式化与普通文件完整诊断。 | `LightweightTextEditor.tsx` |
| 4 · 画布 SVG 连线视口裁剪 | `canvasGeometry.ts` 新增 `edgeWorldBounds`（覆盖直线、折线 `stepPoints` 与贝塞尔控制点凸包，含箭头/命中区与文字标签外扩）与 `edgeIntersectsRect`；`CanvasViewportStage.tsx` 在仅随 `[edges, blockMap]` 变更时预计算边界，按 `visibleWorldRect` 裁剪传给 `CanvasEdgeLayer`（保留选中、重连、编辑标签、当前搜索命中边及导出/打印 `capturing` 全量渲染）。 | `canvasGeometry.ts`、`CanvasViewportStage.tsx` |

- **ADR-010** 01/04/05/07/10/11/15/16：切片替换与诊断上限归编辑器内部，文档句柄重绑归工作区生命周期，连线边界与裁剪归画布几何/舞台层；纯查看路径零额外开销，无新增依赖/迁移/IPC/词条。
- **自测结果**：
  - `cargo fmt --all -- --check`、`cargo clippy --workspace --all-targets -- -D warnings` 及 `omniview-wiring`/`omniview-desktop` `--features ipc-contract`：全部通过（0 警告）。
  - `cargo test --offline --locked --workspace -j 2 --quiet`：0 失败、27 默认忽略。
  - `pnpm.cmd typecheck`、双端 IPC 生成校验（8+4 文件）、`python tests/scripts/check_architecture.py`（0 违规）、Python `test_*.py`（40/40）：全部通过。
  - Vitest（`--maxWorkers=3 --minWorkers=1`）：**187 文件 1,957/1,957 通过**（含新增 5 条覆盖分片替换/取消/单步撤销、另存为重绑、>2 MiB 诊断跳过、SVG 连线视口裁剪与跨视口贝塞尔曲线保留，以及 `layoutGuard.test.tsx`）。
  - 定向 E2E（12/12 通过）：`log-scroll-drag`、`phase2-editor-outside-change`、`phase2-editor-large-find`（`largeFind: 83.4 ms`）、`phase2-editor-overwrite-target`、`phase2-editor-recovery-background`、`phase2-editor-recovery-frame`、`phase2-notes-canvas`、`phase2-synergy-and-ux-regressions`、`phase2-canvas-selection-zoom`、`phase2-canvas-details`、`phase2-canvas-frames-and-shapes`、`phase2-canvas-connectors`（`navigationToInteractive` P50 `163.4 ms` / P95 `247.2 ms`）。
- **AI Windows Release 真机 WebView2 复验**（隔离目录 `target/review-p279`、标识 `com.omniview.p279.qa`，未触碰正式 `%LOCALAPPDATA%\com.omniview.desktop` 或他处 `com.omniview.p237.qa`）：
  - **体积门禁**：`check_fitness.py` 通过——Release EXE 22.72 MB（LZMA 7.09 MB）、PDFium 7.50 MB（LZMA 2.91 MB）、组合 LZMA **10.00 MB**、NSIS 安装包 `OmniView_0.5.0_x64-setup.exe` **10.31 MB**（低于 12 MB 预警与 15 MB 红线）。
  - `p279-large-replace-all`（268 ms）：6,292,594 B 文件全部替换完成耗时 **1,673 ms**，单步 `Ctrl+Z` 全量恢复；扫描期间不阻塞，最终原子 `view.dispatch` 提交阶段实测 `maxRafGapMs: 1,017 ms`（属 CodeMirror 单事务批量应用开销，如实记录）。
  - `p279-save-as-disk-watch`（258 ms）：驱动真实 Win32 `#32770` 另存为对话框保存至新文件后，外部改写并在窗口最小化/恢复时立即触发 `editor-disk-notice[data-change-kind="modified"]`。
  - `p279-large-json-diagnostics`（255 ms）：2,411,732 B 单行 JSON 编辑并停顿 3.2 s，**`maxRafGapMs: 36 ms`**、无诊断角标与停顿卡顿。
  - `p279-canvas-culling`（265 ms）：隔离库预置 1,000 块 / 400 连线页，初始仅挂载 **28** 条 SVG 连线，平移后更新为 **67** 条（`changedSet: true`），左键单击连线后块数保持 `54 → 54`。
  - 独立构建中间产物清理：已核对无占用并移除 `target/review-p279/release/{build,incremental,omniview_desktop.pdb}`，保留 EXE、`resources/pdfium.dll`、`locales/` 与 NSIS 安装包。
- **剩余风险**：未做人工目视与真实微软拼音/触控板验收；超大规模 `Replace All` 在扫描阶段已分片不阻塞，但最终单步可撤销的 `view.dispatch` 仍会在 6 MB+ 全量替换时产生约 1 s 的单事务应用帧间隔；待用户集中签收后再决定是否发版。

<a id="phase2-stability-051"></a>
### P2-78 · 稳态、恢复浮层、改名补偿与性能诊断（2027-01-02，自测与 AI 真机复验通过，待用户签收）

按用户选择推进 v0.5.0 之后的第 1 包稳态与性能问题（已推送 `master`：`05bc58d2`、`9a4eefd7`，**不发布、不打标签**）。零新增 Rust/npm 依赖、零 SQLite 迁移、零 IPC/DTO 变更、零新增词条，[人工复验](manual-qa.md#phase2-stability-051)。

| 切片 | 问题与结论 / 修复 | 涉及层 |
| --- | --- | --- |
| 1 · 空载内存与冷启动诊断 | 核对 `review-p269` 与 v0.5.0 HEAD 的 Rust 启动代码仅 `tauri.conf.json` 版本号不同。隔离标识 `com.omniview.editor269.qa` 实测 14 次启动（6 次常规、3 次 `--cdp --fresh-profile` 及 5 次 `desktop_startup_bench.mjs --no-debug true`，另含 1 次预热）：空载主进程工作集 **25.4–29.2 MiB**（私有 **7.3–9.2 MiB**）；首启 `app_check_update` 加载 12 个 WinHTTP/TLS DLL（`dhcpcsvc.DLL`、`schannel.DLL`、`ncrypt.dll`、`webio.dll` 等）仅增 **+2.8 MiB**（26.0→28.8 MiB），未复现 P2-76 的 66–72 MB 尖峰，故未改动 `update_check.rs`。冷启动 5 次无调试基准（`tests/.generated/p278-boot.json`）：`window_visible_ms` 45.03/50.26 ms、`webview_process_ms` 62.22/66.36 ms、`main_ms` 8.34/20.03 ms、`delta_tauri_build_ms` 25.76/28.92 ms、`delta_window_prepare_ms` 0.28/0.35 ms、`delta_window_and_webview_ms` 163.82/174.29 ms（占总耗时约 75%）、`page_page_load_started_ms` 214.96/220.52 ms、`page_page_load_finished_ms` **226.16/231.04 ms**（P50/P95，低于 300 ms）。该基准 `key_errors: 5`（`palette-not-focused`），说明前台快捷键注入未完成交互验收。 | 诊断基线（未改代码） |
| 2 · 恢复草稿横幅不挤动布局 | 将 `EditorRecoveryBanner` 移出 `<main>` 上方常规流，与 `UpdateToast`（新增可选 `stacked` 属性）统一放入右下角悬浮堆叠容器 `shell-floating-notices`（`fixed bottom-9 end-4 z-40`），保持 `role="status"` 与全部既有 `data-testid`。新增单测与 E2E 断言确认 `<main>` 顶部坐标零位移。 | `EditorRecoveryBanner.tsx`、`UpdateToast.tsx`、`App.tsx` |
| 3 · 改名/移动库更新失败 FIFO 补偿 | 在 `omniview-engine`（上限 256）与 `omniview-notes`（上限 256）新增有界 FIFO 内存补偿队列。磁盘改名/移动后若 `relocate_device_bindings` 或 `relocate_uris`/`mark_uri_missing` 暂态失败，记录并入队；后续改名链（`A→B→C`）与相关读写入口（`open_with_history`、最近文件、书签、`load_page`/`list_references`/`check_sources`/`relink_source`/`search_notebook`）按严格 FIFO 顺序重放，队列为空时仅一次无竞争锁检查。无新增后台线程。 | `omniview-engine`、`omniview-notes` |
| 4 · 偶发竞态修复与稳态复验 | ① `LightweightTextEditor`：在非 `.cm-panel`/非外部表单控件焦点下转发 `Ctrl+F/H/G`，E2E 等待 `.cm-goto-line input` 聚焦后再输入；② `useEditorDraftLifecycle`：`handleNewDraft` 同步更新 `editingSessionsRef.current`；③ `TextViewer`：新增 `scrollbarPointerDownRef`，鼠标按住纵向滚动条轨道期间不自动隐藏 `scroll-drag-target`；④ `CanvasEdgeLayer`：左键 `mousedown` 阻止冒泡，防止点击连线/标签误触发空白画布新建空文本框；⑤ `phase2-canvas-details` 等待 SVG 边路径起点 Y 更新（反映 React `block.h` 收敛）后再点击标签。 | `LightweightTextEditor.tsx`、`useEditorDraftLifecycle.ts`、`TextViewer.tsx`、`CanvasEdgeLayer.tsx`、`tests/e2e/suites/{phase2,canvas}.mjs` |

- **ADR-010** 01/04/05/07/10/11/15/16：补偿队列归所属领域，悬浮提示归外壳，快捷键与滚动提示归各自视图；纯只读路径零额外后台任务、无新增依赖/迁移/IPC/词条。
- **自测结果**：
  - `cargo fmt --all -- --check`、`cargo clippy --offline --locked --workspace --all-targets -- -D warnings`、`cargo clippy --offline --locked -p omniview-wiring -p omniview-desktop --all-targets --features ipc-contract -- -D warnings`：全部通过（0 警告）。
  - `cargo test --offline --locked --workspace -j 2 --quiet`：**1,080 通过、0 失败、27 默认忽略**（含新增两条 FIFO 重放与有界队列单测）。
  - `pnpm.cmd --dir apps/desktop typecheck`、`python tests/scripts/check_architecture.py`（0 违规，含七语校验）、Python `test_*.py`（40/40）：全部通过。
  - `pnpm.cmd --dir apps/desktop test --maxWorkers=3 --minWorkers=1 --silent --reporter=dot`：双端 IPC 8+4 文件通过，**187 文件 1,952/1,952 通过**。
  - 并发压测 `notesCanvas.test.tsx` + 3 个重型画布/布局文件（`--maxWorkers=4`）：**5/5 轮（每轮 166/166）通过**。
  - 重复 E2E 稳态回归：`phase2-editor-recovery-background` **10/10**、`phase2-synergy-and-ux-regressions` **5/5**、`log-scroll-drag` **5/5**、`phase2-canvas-details` **10/10**、`phase2-editor-recovery-frame` **2/2**（含 `<main>` 零位移断言）。
- **AI Windows Release 真机 WebView2 复验**（2027-01-02，随 `P2-79` 隔离构建 `com.omniview.p279.qa` 实测）：
  - `p278-idle-memory`（392 ms）：空载 5 s 主进程工作集 **31.14 MiB**（私有 **8.94 MiB**），远低于 70 MB 红线。
  - `p278-recovery-verify`（270 ms）：`shell-floating-notices` 为 `position: fixed`，`editor-recovery-banner` 位于其内且 `<main>` 顶部坐标零位移（`72 → 72`），丢弃按钮正常清除浮层。
  - `p278-editor-shortcuts`（271 ms）：焦点在工具栏按钮时 `Ctrl+G`、`Ctrl+F`、`Ctrl+H` 分别正确聚焦行号跳转、查找与替换输入框。
  - `p278-log-scroll-drag`（253 ms）：20 万行日志按住纵向滚动条拖住 1.2 s 期间 `scroll-drag-target` 持续可见，`mouseup`（计数 1）后 1.2 s 与 2.2 s 均已隐藏。
  - `p279-canvas-culling` 同步覆盖：左键单击连线路径后块数保持 `54 → 54`。
- **未运行项与剩余风险**：未做人工目视核对悬浮恢复卡片与更新提示同时堆叠时的遮挡观感、真实微软拼音输入法及触控板手势；`desktop_startup_bench.mjs` 的 `key_errors: 5` 与 P2-76 偶发 66–72 MB 峰值未在本机复现，仍待后续真实桌面观察。

<a id="phase2-release-050"></a>
### P2-77 · v0.5.0 发布准备（2027-01-01，自测通过，用户授权发布）

用户委托 AI 完成发布所需工作，并授权条件满足时推送、打标签和发布。更新说明见 [CHANGELOG](../CHANGELOG.md)，[人工复验](manual-qa.md#phase2-release-050)。

- **修复**（`9eb6bc12`）　在画布粘贴含超长行的代码后，画布随光标横移约 1,959 px，文字块离开视口。现在先在代码块内横向滚动，画布只在代码块本身不可见时移动。新增 `phase2-canvas-wide-code`，修复前失败，修复后 8/8。
- **版本**　Cargo、前端与 Tauri 升至 0.5.0，更新 CHANGELOG、七语 README、操作指南和架构文档。
- **升级实测**　隔离标识的两版 Windows Release，合成数据。v0.4.0 建立书签、主题和会话后由 v0.5.0 打开：V006 升至 V008，自动备份与原库逐行一致，书签不变，文件记录只有访问时间变化，完整性与外键检查通过。草稿、画布文字和超长代码在重启后仍在。v0.4.0 打开升级后的库会直接退出，已写入更新说明。
- **自测**　Rust 1,078 通过、27 默认忽略。fmt、Clippy、IPC、类型、架构与七语、Python 40 项通过。前端全量首轮 1,949/1,951，2 条为测试桥进程超时，该文件重跑 4 次均通过，随后全量重跑通过。浏览器全量 210/211，`phase2-synergy-and-ux-regressions` 的跳转到第 40 行失败一次，重跑 24/24 通过（其中 12 次加 CPU 负载），原因未确定。此前一轮 `log-scroll-drag` 失败一次，重跑 20/20 通过。
- **体积**　安装包 10,790,908 B（10.29 MiB），v0.4.0 同机构建为 8.99 MiB。
- **性能**　本机创建进程固定等待约 30 秒，WebView2 创建另需 20 秒以上，两版相同，原因未查，**冷启动总耗时未能测得，300 ms 红线未签收**。首页场景，v0.4.0 8 次、v0.5.0 6 次（另 2 次 WebView2 未在 30 秒内出现），两版先后测量：页面导航到可交互中位 185 / 140 ms，引擎创建 30 / 34 ms，主进程工作集 63 / 31 MB。受上述等待影响，只用于判断没有明显退化。
- **ADR-010** 01/04/07/10/15/16：修复限于按需加载的文字块编辑器。无新增依赖、迁移或 IPC。
- **未验证**　安装程序覆盖安装、真实中文输入法、触控板、多屏、真实录音与打印。人工 QA 未签收。

<a id="phase2-editor-native-qa"></a>
### P2-76 · 编辑器人工项自动执行与两处修复（2027-01-01，真机自测通过，待用户签收）

用户委托将 P2-73～75 的人工项改为自动执行。新增[真机脚本](../tests/e2e/editor-desktop.mjs)，[逐项结果与仍需人工的部分](manual-qa.md#editor-native-results)。

| 发现的问题 | 原因与修复 |
| --- | --- |
| 含表格的 Markdown，表格之后的行号逐个表格向上错位，每个约 10 px | 表格用了外边距，CodeMirror 计算高度时不计入。改为内边距 |
| 「关闭全部」「关闭其他」「关闭右侧」在标签很多时中途停止。真机 135 个标签只关掉 53 个 | 连续关闭休眠标签触发 React 连续更新上限并抛错，现每 10 个让出一次。另外标签休眠或唤醒会更换文档编号，旧编号被当作已关闭，现按视图查找当前编号 |

- **ADR-010** 01/04/07/10/15/16：改动限于编辑器样式和标签关闭流程。无新增依赖、迁移、IPC 或词条。
- **自测**　最终程序真机 3 轮，15 项均 15/15。130 个标签一次关闭，新打开与休眠各 3 次。两处修复均在修复前复现。新增 `phase2-close-many-tabs`，修复后连跑 3 次通过，相关 E2E 8/8，编辑器相关 E2E 24/24（在关闭修复之前）。Vitest 全量 1950 条通过，1 条目录筛选的 50 ms 耗时断言失败，该文件单独重跑 27/27。
- **体积与内存**　安装包 10,804,948 B（10.30 MiB），体积检查通过。空载主进程工作集多数为 32～37 MB，部分启动为 66～72 MB，最高值超过 70 MB 红线，原因未查，未与旧版对照。WebView2 各进程合计约 380～560 MB，含重复计算的共享页。
- **启动**　进程启动到可交互多为 1.8～2.1 秒，未达 300 ms 红线。测试机同时在用，且含自动化开销，未与旧版对照，不作为性能结论。
- **未解决**　本机曾以管理员策略（WinError 786）拒绝首个构建，重新构建后放行，原因未查。

<a id="phase2-editor-handling"></a>
### P2-75 · 轻量编辑：操作手感与编辑中的外部修改（2027-01-01，自测通过，待 Windows 人工 QA）

用户批准评审后的包 C，并同意超过一定大小的 Markdown 关闭语法高亮。无新增依赖、迁移或 IPC 变更，新增七语词条 1 条，[人工复验](manual-qa.md#phase2-editor-handling)。

| 编号 | 原来 | 现在 |
| --- | --- | --- |
| 1 | Ctrl+滚轮不能缩放，Ctrl+0 固定回到 13 px | 滚轮可缩放，Ctrl+0 回到设置的字号，缩放比例也以它为准 |
| 2 | 编辑中的文件被外部修改或删除，保存时才知道 | 切回窗口或标签时提示，可比较、重新加载、忽略或另存为 |
| 3 | 格式视图中，方向键经过隐藏标记时光标不动，Delete 留下半个标记 | 每次按键都移动，删除只作用于可见文字，内容删空时标记一并删除。标题标记前不再停留光标 |
| 4 | 括号、引号不闭合，输入 `}` 不回退缩进 | 代码和配置文件自动闭合、跳过、成对删除、包住选区，`}` 按语法回退。Markdown、`.txt` 不启用 |
| 5 | 配置错误只在底部列出 | 正文加波浪线并可悬停查看。含中文的 JSON 定位按字节换算，不再偏移 |
| 6 | 500 KB Markdown 末尾输入每键 42 ms，滚动每帧约 38 ms | 超过 256K 字符停用语法高亮，每键 2.4 ms，滚动约 16 ms。降到 200K 以下恢复 |

- **自决细节**　未批准 `@codemirror/autocomplete`，括号闭合为自写的最小实现，无语法包的文件不补引号。停用高亮时，格式视图、表格、列表续行和注释快捷键保留，悬停语言框有说明。
- **外部修改的判断**　将文件大小和修改时间与打开或上次保存时的基线比较，保存时的冲突检查不变。编辑器另存为其他文件后，引擎会话仍指向原文件，因此不再提示，直到重新打开。大小和毫秒级时间都不变的修改不提示。
- **ADR-010** 01/04/05/07/08/10/14/15/16：改动限于按需加载的编辑器、会话缓存与草稿协调，查看器与写盘不变。未测安装包、冷启动和内存。
- **自测**　Vitest 以 4 个进程全量运行，1950 条通过，1 条因新测试的预期写错失败。改正后编辑器测试 84/84，其间未改产品代码。E2E 34/34，含新增 `phase2-editor-outside-change`、`phase2-editor-handling`、`phase2-editor-long-markdown`。类型、架构与七语检查通过。第 6 项耗时与包 B 同机同脚本，1 轮。
- **未运行**　未改 Rust，未运行 Rust 套件和画布 E2E。WebView2、触控板、系统输入法和网络盘待人工 QA。

<a id="phase2-editor-performance"></a>
### P2-74 · 轻量编辑：大文件查找与长 Markdown 输入（2027-01-01，自测通过，待 Windows 人工 QA）

用户批准评审后的包 B。无新增依赖、迁移、IPC 或词条变更，[人工复验](manual-qa.md#phase2-editor-performance)。

| 场景（无头 Chromium，同机同脚本，各 1 轮） | 改前 | 改后 |
| --- | --- | --- |
| 8 MB，查找框输入一次的阻塞时间：无匹配 / 末尾唯一匹配 / 大量匹配 | 3269 / 5170 / 1776 ms | 19 / 18 / 24 ms |
| 同上，到得出结果 | 与阻塞时间相同 | 67 / 138 / 58 ms |
| 8 MB，查找栏开着时在正文输入，每键中位 | 1646 ms | 6.5 ms |
| 1 MB，查找框输入一次的阻塞时间，同上三类 | 324 / 553 / 259 ms | 8 / 23 / 26 ms |
| 200 KB Markdown，开头 / 末尾输入，每键中位 | 15.7 / 14.2 ms | 5.6 / 9.0 ms |
| 500 KB Markdown，开头 / 末尾输入，每键中位 | 64.1 / 90.4 ms | 17.3 / 42.0 ms |
| 8 MB JSON，每 0.5 秒输入一次，共 10 次，超过 50 ms 的卡顿 | 10 次，最长 130 ms | 0 次 |

- **查找**　按约 64 KB 分段，每段先整体比对，可能命中才交给 CodeMirror 游标，每 8 ms 让出主线程。计数、跳转、逐个替换共用一份结果。文字、查询或选区变化后，未完成的跳转作废。大文件中输入，停顿 250 ms 后更新计数。
- **格式视图**　代码块和表格的位置随编辑平移，只重看改动处相连的表格行。改动涉及代码块标记或超过 20,000 字符时重算全文。滚动不再从首行找代码块。
- **自决细节**　诊断与分屏预览按体积延后，8 MB 约多等 2 秒。查找框中用输入法选词按 Enter 不再触发跳转。
- **剩余开销**　500 KB Markdown 稳定后每键约 30 ms，关闭格式视图仍约 25 ms，停用 Markdown 语法高亮后约 4 ms，来自 CodeMirror 语法包。该文件滚动耗时无改善。停顿后的诊断仍需取出全文，8 MB 会卡一次约 0.1 秒。「全部替换」仍同步执行，8 MB 中 14 万处约 1.2 秒（改前约 1.9 秒）。会跨行的正则不能分段，一次匹配期间不让出主线程。
- **ADR-010** 01/04/05/07/10/15/16：改动限于按需加载的编辑器，查看器、写盘与恢复不变。未测安装包、冷启动和内存。
- **自测**　新增 10 条单元测试。查找结果用 24 种查询与 CodeMirror 原游标对照，含大小写、连字、组合字符和表情。增量解析用 2,400 步随机编辑与全文重算对照。Vitest 以 4 个进程全量 1939/1939。E2E 31/31，含新增 `phase2-editor-large-find`、`phase2-editor-moved-tables`。类型与架构检查通过。
- **未运行**　未改 Rust，未运行 Rust 套件和画布 E2E。WebView2 Release 手感与系统输入法待人工 QA。

<a id="phase2-editor-content-position"></a>
### P2-73 · 轻量编辑：内容不被改坏、位置不丢失（2027-01-01，自测通过，待 Windows 人工 QA）

用户批准评审后的包 A。无新增依赖、迁移、IPC 或词条变更，[人工复验](manual-qa.md#phase2-editor-content-position)。

| 编号 | 原来 | 现在 |
| --- | --- | --- |
| 1 | 脚本、源码、CSV、日志按 Markdown 显示，隐藏 `#`、反引号，改用非等宽字体 | 格式视图和工具栏只用于 Markdown、`.txt` 与未落盘草稿 |
| 2 | 改一格会重写整张表，丢失列对齐和超出表头的单元格 | 只替换该格源文本，增删行列也只改相应位置。连续输入合并为一步撤销，加粗、粘贴各为一步 |
| 3 | 光标在表格内时，工具栏、右键菜单改的是表格外的文字 | 加粗、斜体、删除线、链接、清除格式、剪切、复制、粘贴作用于当前格，段落、列表和插入表格停用 |
| 4 | 有序列表数字内退格删掉整个编号，代码块内按标题、列表处理 | 可见编号按普通文字编辑，代码块内不做 Markdown 处理 |
| 5 | 进入编辑停在文件顶部，切标签后滚动归零 | 首行与阅读时一致，返回时恢复滚动。已执行过的跳转不再重复 |
| 6 | 保存时去空格会整篇替换，光标跳到开头 | 只删行尾空格。自动保存保留光标前刚输入的空格 |
| 7 | 自动保存未到 1.5 秒就切走标签，改动不落盘 | 离开时立即保存。失败不打断其他标签，返回后重试并提示 |

- **自决细节**　第 5 项的原因是挂载时重设界面文案，使 CodeMirror 重建视图并丢弃待执行的滚动，现仅在文案变化时更新。后台保存完成后，同步已重新打开的编辑器，避免误报未保存。
- **ADR-010** 01/04/05/07/08/10/15/16：改动限于按需加载的编辑器、其会话缓存与草稿协调，查看器、写盘与冲突检查不变。未测安装包、冷启动和内存。
- **自测**　`pnpm.cmd --dir apps/desktop typecheck`、`python tests/scripts/check_architecture.py` 通过。编辑器及相关 E2E 25/25，含新增 `phase2-editor-keeps-position`、`phase2-editor-content-safety`。其中 1 条首次启动超时，启动器重试后通过。
- **全量 Vitest**　默认并发两轮分别失败 19 条、12 条，第二轮多为超时和耗时断言。第二轮失败的 11 个文件连同编辑器测试以 2 个进程重跑，143/143 通过。首轮失败名单未留存，也未在改动前的版本上对照。
- **未运行**　未改 Rust，未运行 Rust 套件。WebView2、系统输入法和真实剪贴板待人工 QA。

<a id="phase2-canvas-round2-polish"></a>
### P2-72 · 画布图形预览、线条端点、插入空间与卡片细节打磨（2026-12-31，自测通过，待 Windows 人工 QA）

集中修复第二轮排查出的 7 项画布细节（零新增依赖、零迁移、零 IPC/词条变更），[人工复验](manual-qa.md#phase2-canvas-round2-polish)。

| 编号 | 原来 | 现在 | 涉及文件 |
| --- | --- | --- | --- |
| 1 | 拖画图形与箭头时预览仅为矩形框或无箭头直线 | 按当前 `shapeKind` 实时渲染椭圆、胶囊、菱形、三角形、平行四边形及单/双向箭头预览 | `CanvasViewportStage.tsx` |
| 2 | 独立直线/箭头选中带大蓝框且不能拖端点斜拉，双击会进幽灵编辑态 | 隐藏矩形框与框缩放手柄，改为两端圆形端点手柄（`Shift` 吸附 45°），禁止双击进编辑态 | `CanvasViewportStage.tsx` |
| 3 | 「插入空间」穿过分区框内部时下方块被顶出框底 | 横跨分割线的未锁定分区框随拖拽同步伸缩高度（保底 `96px`） | `CanvasViewportStage.tsx` |
| 4 | 图片说明框按 `Enter`/`Escape` 无法退出或直接取消图片选中 | `Enter` 与首次 `Escape`（接入 `DISMISS_PRIORITY.BAR` 栈）均失焦说明栏并归还画布焦点，再按 `Escape` 才取消选中 | `ImageBlock.tsx`、`CanvasViewportStage.tsx` |
| 5 | 链接卡片编辑整包重写 JSON 丢扩展字段，备注框无快捷键完成 | 改为 `patchJson` 无损更新，备注框支持 `Ctrl+Enter` 提交退出 | `LinkBlock.tsx` |
| 6 | 画布内搜索不匹配连线标签；选中连线不能 `Shift+2` | 搜索纳入连线标签并高亮跳转（`data-search-match`）；选中连线时 `Shift+2`/缩放菜单适配两端块 | `CanvasEdgeLayer.tsx`、`CanvasViewportStage.tsx` |
| 7 | 小地图无连线，图形/表格/分区框同为灰色 | 小地图绘制细连线，分区框虚线描边，区分图形与表格配色 | `CanvasMinimapHud.tsx`、`CanvasViewportStage.tsx` |

- **ADR-010** 01/04/07/10/14/15/16：改动全部局限于按需加载的画布视图模块，不影响冷启动与纯查看路径（安装包体积未单独重测）。
- **实测结果**：
  - `pnpm.cmd --dir apps/desktop typecheck`：通过（exit 0）。
  - `python tests/scripts/check_architecture.py`：通过（0 违规）。
  - Vitest（`canvasObjectOps`、`canvasPerformance`、`canvasOneNoteUx`、`notesMediaBlocks`、`notesCanvas`）：5/5 文件，106/106 通过（含新增 6 条 P2-72 用例及 P2-62 性能断言）。
  - E2E（`phase2-canvas-selection-zoom`、`phase2-canvas-grips-on-demand`、`phase2-canvas-details`、`phase2-canvas-frames-and-shapes`、`phase2-text-port-resize`、`phase2-canvas-connectors`）：**6/6 通过**。
- **未运行项与剩余风险**：未改 Rust，未运行 Rust 套件；未运行全量 Vitest/E2E；Windows WebView2 真机手感与输入法待人工 QA 验收。

<a id="phase2-shell-error-tab-scoping"></a>
### P2-71 · 修复休眠/刷新失败横幅跨标签残留（2026-12-31，自测通过，待 Windows 人工 QA）

如 `1.png` 所示，从不存在的休眠标签（`024-lightweight-editing-domain-and-atomic-save.md`）切到正常存在的 `Cargo.toml` 后，顶部仍挂着前一个文件的红色错误横幅（零新增依赖、零迁移、零 IPC/词条变更），[人工复验](manual-qa.md#phase2-shell-error-tab-scoping)。

| 原因 | 修复 | 涉及文件 |
| --- | --- | --- |
| 休眠标签唤醒失败时同时写了 `wakeError`（本页占位卡片）与全局 `ShellError`（重复红条），切走后全局红条不消失 | 移除 `useDocumentWake` 中重复的 `setLastError`，只保留该标签专属的 `WakeErrorPlaceholder` 与标签 `!` 标记 | `useDocumentWake.ts`、`useDocumentOpenActions.ts` |
| `ShellErrorBanner` 未按可见分栏过滤绑定具体 `docId` 的 `reload`/`wake` 错误 | 新增 `visibleShellErrors`，仅在错误所属 `docId` 位于当前主/副可见分栏时显示 | `App.tsx` |
| 关闭标签只清了 `wakeError`，未清绑定该 `docId` 的 `shellErrors` | 在 `appStore` 新增 `clearShellErrorsForDocId`，`closeOneTab` 对正/负 `docId` 统一清理 | `appStore.ts`、`useTabCloseAndWindowLifecycle.ts` |

- **ADR-010** 01/04/07/10/14：错误归属回到对应标签状态，全局/非标签错误（打开、选择器、关闭失败、设置保存）保持原有可见性。
- **实测结果**：
  - `pnpm.cmd --dir apps/desktop typecheck`：通过（exit 0）。
  - `python tests/scripts/check_architecture.py`：通过（0 违规）。
  - Vitest（`shellHardening`、`shellFeatures`、`sessionRestore`、`explorerShell`、`shellRenders`）：5/5 文件，74/74 通过（含新增 2 条休眠唤醒错误不泄漏与刷新错误按标签隔离/关闭清理用例）。
- **未运行项与剩余风险**：未改 Rust，未运行 Rust 套件；未运行全量 Vitest/E2E；未做 Windows 真机复验。

<a id="phase2-editor-e2e-review"></a>
### P2-70 · 轻量编辑专项 E2E（2026-12-31，两项缺陷已修复，待 Windows 人工 QA）

**修复复验**　冲突框展示 Rust 随本次差异返回的目标标题，保留原有版本检查与二次确认。语言与配置诊断按完整显示文件名解析，保留字面量 `#` 和 `?`。ADR-010 01/05/08/10/15：仅调整按需加载的编辑器，未改变查看器、写入策略、恢复间隔、IPC、存储或依赖。

- 原扩展检查 88/88，含此前失败的 7 例。首次跨模块回归 27/28，重开画布时 Ctrl+F 早于目标页挂载。测试改为等目标页就绪，保留搜索栏断言。最终 28/28，新增两条和画布联动用例连跑三轮 9/9。编辑器、恢复与布局 Vitest 140/140，TypeScript、架构及七语检查通过。
- 独立 Windows Release 实测含 `#` 的 Markdown 粘贴 PNG/JPEG/WebP、落盘和预览通过，外部再次改写与独占锁测试通过。粘贴事件由驱动生成，另存选择器由浏览器测试替代。未打包或做正式性能验收。自动审批拒绝清理本次构建中间文件，保留 `target/review-p271/release/`。
- 复跑 `node tests/e2e/run.mjs phase2-editor-overwrite-target phase2-editor-hash-filenames phase2-synergy-and-ux-regressions`。本机证据位于 `tests/.generated/editor-hash/` 及 `tests/.generated/review-p271/native-*/report.json`。

**修复前记录**

范围为 P2-04/05/23/49/66 及相关工作区操作。仅修改测试和验收文档，未修改应用、依赖、存储或 IPC。复验步骤见[人工 QA](manual-qa.md#phase2-editor-e2e-review)。

| 优先级建议 | 可复现问题 | 验证结果 |
|---|---|---|
| 高 | 文件或 Ctrl+N 草稿另存到已存在的 `destination.txt`，冲突弹窗标为源文件或 `untitled.txt`。编辑器将源标题传给了弹窗。 | 3 例。强制覆盖写到目标，源文件保持原样。目标再次变化时会要求再次确认，但仍错报名称，可能诱发误覆盖。 |
| 中 | `resolveEditorLanguage` 将显示文件名当作 URI，截掉 `#` 后的部分。 | 4 例。`plan #1.md`、`bad#1.json`、`foo#1.ts` 变为纯文本，`foo.md#1.txt` 反被识别成 Markdown。Windows 实测首类文件不能粘贴图片，去掉 `#` 后 PNG/JPEG/WebP 均落盘并预览。 |

- **回归**　浏览器 + Rust/SQLite 初跑 21/23。修正测试中未定位视口外卡片、仍要求锁定图片可旋转的过期步骤，保留跳转行号并验证解锁旋转、重新锁定。新增选区连续替换、JSON 重复键与数字保真、等长外部改写后另存副本。最终 26/26，另行探索 81/88，7 例失败归入上表，不合并计算。覆盖 23 种文本文件、5 种只读格式、16 MiB 边界、编码和混合换行、撤销、差异、诊断、Markdown、恢复等。
- **Windows**　独立标识 Release（基于 `2d322805`，未打包），原生驱动 9/10 次启动通过，失败为上表含 `#` 的 Markdown。双窗口退出、组合输入、文件独占与二次覆盖确认通过。连续输入 17 秒强杀后恢复 93/157 个输入片段，末尾约 6.9 秒未恢复，符合脚本上限。启动到交互 281–471 ms，5/10 次超过 300 ms，含自动化附加开销，未作正式性能验收。剪贴板事件和组合输入由驱动模拟，真实设备、系统保存框及打印对话框待人工 QA。
- **核查**　`cargo test -p omniview-editor-text` 25/25，`pnpm --dir apps/desktop exec vitest run editor dirtyGuardRegistry quickAccessRecovery --silent --reporter=dot` 68/68，`python tests/scripts/check_architecture.py` 通过。ADR-010 分层与只读路径不变。证据保留在本机 `tests/.generated/review-p269/` 的 `full/selection.json`、`expanded/report.json` 及 `native-*/report.json`。自动审批拦截独立 QA 构建中间产物清理，保留 `target/review-p269/release/`。

排查时有一次重开画布后立即按 Ctrl+F 未出现搜索栏，正式复跑未再出现。以下 5 条新增和调整的流程又连续跑了 3 轮，15/15 通过。

```sh
node tests/e2e/run.mjs phase2-editor-selection-replace phase2-editor-json-fidelity phase2-editor-conflict-copy phase2-synergy-and-ux-regressions phase2-deep-details-regression
```

<a id="phase2-canvas-connector-polish"></a>
### P2-69 · 画布连线渲染、几何、焦点与交互细节收口（2026-12-31，自测通过，待 Windows 人工 QA）

集中修复连线与样式排查出的 7 项细节（零新增依赖、零迁移、零 IPC 变更、零新增词条），[人工复验](manual-qa.md#phase2-canvas-connector-polish)。

| 编号 | 原来 | 现在 | 涉及文件 |
| --- | --- | --- | --- |
| 1 | 拖线预览位于底层 SVG，被经过的组件遮挡 | 拆分 `CanvasEdgePreviewLayer` 到顶层 SVG（`zIndex: 1_000_000`），全程不被遮挡 | `CanvasEdgeLayer.tsx`、`CanvasViewportStage.tsx` |
| 2 | 重连时原线 100% 实显且可重连成重叠线 | 重连期间原线压淡（`opacity: 0.25`）；松手命中已有同起止锚点连线时选中原线不制造重复 | `CanvasEdgeLayer.tsx`、`CanvasViewportStage.tsx` |
| 3 | 点选连线后焦点未回到画布，按 `Delete` 无响应 | `selectEdge` 同步聚焦 `rootRef.current` | `CanvasViewportStage.tsx` |
| 4 | 三角形与平行四边形左右锚点悬在矩形外框上 | 新增 `shapeHorizontalPortInset` / `portOffset`，锚点按钮与连线端点同时贴紧斜边 | `canvasGeometry.ts`、`CanvasPorts.tsx`、`CanvasViewportStage.tsx` |
| 5 | 样式刷复制自动显框的连线文本框会读成 `'none'` | `copyStyle` 按 `effectiveTextBorderStyle` 取值，粘贴不再抹掉边框 | `canvasStyleClipboard.ts`、`CanvasViewportStage.tsx` |
| 6 | 分区框不能作为连线终点 | 靠近非包裹起点的分区框边框或任意分区框锚点磁吸圈时显示 4 锚点并可吸附连线；框内空白仍用于内部组件或新建便笺 | `canvasGeometry.ts`、`CanvasViewportStage.tsx` |
| 7 | 起点圆点偏淡；连线标签只能去顶部小框编辑 | 加深起点锚点描边并悬停高亮（保持 `16×16` 热区）；双击连线或标签在曲线中点弹出 `CanvasEdgeInlineLabelEditor` 就地编辑 | `CanvasPorts.tsx`、`CanvasEdgeLayer.tsx`、`CanvasViewportStage.tsx` |

- **ADR-010** 01/04/07/10/14/15/16：改动全部局限于按需加载的画布视图模块，保持 P2-62 拖动/选中期间无关块零重渲染，不影响冷启动与纯查看路径（安装包体积未单独重测）。
- **实测结果**：
  - `pnpm.cmd --dir apps/desktop typecheck`：通过（exit 0）。
  - `python tests/scripts/check_architecture.py`：通过（0 违规）。
  - Vitest（`canvasObjectOps`、`canvasPerformance`、`canvasOneNoteUx`、`notesMediaBlocks`）：4/4 文件，93/93 通过（含新增 6 条 P2-69 用例及 P2-62 性能断言）。
  - E2E：6/6 通过——`phase2-canvas-selection-zoom`、`phase2-canvas-grips-on-demand`、`phase2-canvas-details`、`phase2-canvas-frames-and-shapes`、`phase2-text-port-resize` 首轮通过；`phase2-canvas-connectors` 修正为双击开阔处的贝塞尔连线中点后通过（`2051 ms`）。
- **未运行项与剩余风险**：未改 Rust，未运行 Rust 套件；未运行全量 Vitest/E2E；未做 Windows WebView2 真机手感复验。

<a id="phase2-canvas-connected-text-border"></a>
### P2-68 · 连线文本框默认线框（2026-12-31，自测通过，待 Windows 人工 QA）

连线箭头指向无边框纯文本时，视觉上像是悬空指向空气（`1.png`）。现仅改按需加载的画布视图模块（零新增依赖、零迁移、零 IPC 变更、零新增词条），[人工复验](manual-qa.md#phase2-canvas-connected-text-border)。

| 方面 | 原来 | 现在 | 涉及文件 |
| --- | --- | --- | --- |
| 拖线新建便笺 | 无边框，编辑时甚至完全透明 | 默认带 `borderStyle: 'solid'`，空编辑态也保留圆角卡片边框与底色 | `CanvasViewportStage.tsx` |
| 已有连线文本框 | 未设 `borderStyle` 时无边框 | 只要参与连线（起点或终点）且未显式设为 `'none'`，自动按实线卡片边框渲染，不改写原数据 | `textPayload.ts`、`CanvasViewportStage.tsx` |
| 样式控制 | — | 样式栏仍可切换为「无边框」/虚线/点线或改色；改色/改粗细时将自动边框显式落盘 | `CanvasViewportStage.tsx` |

- **ADR-010** 01/04/07/10/14/15/16：`connectedBlockIds` 仅随 `edges` 变化计算，平移/选中/拖动块时不触发无关块重渲染，不改写只读打开的 `payload_json`。不影响冷启动、纯查看路径及安装包体积（未单独重测）。
- **实测结果**：
  - `pnpm.cmd --dir apps/desktop typecheck`：通过（exit 0）。
  - `python tests/scripts/check_architecture.py`：通过（0 违规）。
  - Vitest（`canvasObjectOps`、`canvasPerformance`、`canvasOneNoteUx`、`notesMediaBlocks`）：4/4 文件，87/87 通过（含新增 P2-68 默认边框与显式「无边框」覆盖用例及 P2-62 性能断言）。
  - E2E（`phase2-canvas-grips-on-demand`、`phase2-canvas-details`、`phase2-text-port-resize`、`phase2-canvas-connectors`）：首轮 `phase2-canvas-details` 点击标签失败 1 次（疑似高度自动校正与点击时间差），单独重跑及整组重跑 **4/4 通过**。
- **未运行项与剩余风险**：未改 Rust，未运行 Rust 套件；未运行全量 Vitest/E2E；未做 Windows WebView2 真机视觉复验。`phase2-canvas-details` 首轮偶发抖动未深挖。

<a id="phase2-canvas-connector-anchors"></a>
### P2-67 · 画布连线目标锚点与磁吸预览（2026-12-31，自测通过，待 Windows 人工 QA）

连线拖动时目标组件不显示 4 个锚点、预览线不吸附且新建落点忽略鼠标位置（始终按起点中心算侧面），导致用户看不清连到哪。现仅改按需加载的画布视图模块（零新增依赖、零迁移、零 IPC 变更、零新增词条），[人工复验](manual-qa.md#phase2-canvas-connector-anchors)。

| 方面 | 原来 | 现在 | 涉及文件 |
| --- | --- | --- | --- |
| 目标锚点 | 普通选择模式下拖线或重连时，目标组件无圆点 | 拖线进入目标或外扩约 14 px 屏幕像素磁吸圈时，在目标四边中点显示 4 个圆点与高亮框 | `CanvasEdgeLayer.tsx`、`CanvasViewportStage.tsx` |
| 预览线 | 始终画跟随鼠标的直线虚线 | 靠近锚点时放大高亮最近圆点，按最终曲线走向绘制带箭头的磁吸预览虚线；移回空白处隐藏锚点并恢复直线 | `CanvasEdgeLayer.tsx` |
| 落点判定 | 新建连线按起点中心选侧面；边框外松手误建便笺 | 预览与松手共用 `resolveEdgeDropTarget`，所见即所得；支持外圈磁吸；重连两端同样生效 | `canvasGeometry.ts`、`CanvasViewportStage.tsx` |

- **ADR-010** 01/04/07/10/14/15/16：目标锚点渲染在覆盖层，不传给 `CanvasBlockItem`，保持 P2-62 拖动连线期间无关块零重渲染。不影响冷启动、纯查看路径及安装包体积（未单独重测体积）。
- **实测结果**：
  - `pnpm.cmd --dir apps/desktop typecheck`：通过（exit 0）。
  - `python tests/scripts/check_architecture.py`：通过（0 违规）。
  - Vitest（`canvasObjectOps`、`canvasPerformance`、`canvasOneNoteUx`、`notesMediaBlocks`）：4/4 文件，86/86 通过（含新增 3 条锚点/空白清除/重连用例及 P2-62 性能断言）。
  - E2E（`phase2-canvas-grips-on-demand`、`phase2-canvas-details`、`phase2-text-port-resize`、`phase2-canvas-connectors`）：4/4 通过（含真实 Chromium 中途悬停四锚点/高亮/磁吸及外圈松手校验）。
- **未运行项与剩余风险**：未改 Rust，未运行 Rust 套件；未做 Windows WebView2 真机手感复验。未运行全量 E2E 与全量 Vitest。

<a id="phase2-workspace-restart"></a>
### P2-66 · 文件夹、未保存草稿与画布跨重启恢复（2026-12-31，自测通过，待 Windows 人工 QA）

用户确认目录参与本机会话，有内容的 Ctrl+N 草稿自动恢复。[工作区契约](architecture.md#history-contract)与[人工复验](manual-qa.md#phase2-workspace-restart)已更新。

- 目录原本仅在本次运行有效。现按混合页签位置保存目录 URI、固定状态，恢复当前栏，保留显式启动目标优先级。画布原先独立插入且按 URI 去重，现保留各实例和顺序。未单独复现旧版单画布必丢。
- 开启页签恢复后，未另存草稿通过编辑器现有日志恢复。退出时按写入回执与版本核对，失败仍走确认。空白新稿和预览不恢复。已有磁盘文件的退出确认和独立保留选项不变。七语设置说明已同步。
- ADR-010 01/04/07/08/10/15/17。工作区只管引用，目录按需读取，编辑器与画布各管正文。沿用本机历史开关和清除代次，无新增依赖、命令或 SQLite 迁移。未实测安装包、原生冷启动或空载 RSS。
- `pnpm --dir apps/desktop test --silent --reporter=dot` 双端 IPC 检查通过，184 文件 1905/1905（含工作树同期画布测试）。`pnpm --dir apps/desktop typecheck`、`cargo fmt --all -- --check`、`cargo clippy -p omniview-desktop -p omniview-engine --all-targets --features ipc-contract -- -D warnings`、`python tests/scripts/check_architecture.py` 通过。
- `cargo test -p omniview-desktop --features ipc-contract` 122 通过，7 项按原标注忽略（真实桌面、回收站、手动基准），含混合快照 SQLite 重启。 `cargo test -p omniview-engine -p omniview-editor-text` 122 通过。
- `node tests/e2e/run.mjs phase2-workspace-restart phase2-launch-over-canvas phase2-editor-recovery-background phase2-editor-recovery-frame directory-privacy directory-tabs workspace-restore launch-over-restore detach-success phase2-workspace-privacy` 连跑两轮 20/20。首轮与全量 Vitest 并行时页面交互最慢 718.3 ms，单独重跑中位 164.8 ms、最慢 270.9 ms。早期混合用例误查内部按钮的固定标记，改查页签容器后两轮均通过。

<a id="phase2-note-documents"></a>
### P2-65 · 文字块结构化存储与编辑内核（2026-12-31，自测通过，待 Windows 人工 QA）

键入的 `a==b && c==d`、`2*3*4` 等文字在退出编辑后会变成高亮或斜体，符号丢失。用户要求从根本上解决，不考虑旧数据兼容，并批准新增 9 个 `prosemirror-*` 依赖和 2 MiB 单块上限。实际用到 8 个，未引入 `prosemirror-inputrules`。决策与格式见 [ADR-028](adr/028-structured-note-documents.md)，[人工复验](manual-qa.md#phase2-note-documents)。

| 方面 | 原来 | 现在 |
| --- | --- | --- |
| 存储 | 文字与格式同在一段 Markdown | 文字与格式分开，任何字符都只是文字 |
| 编辑 | 自研，直接操作浏览器可编辑区 | ProseMirror，首次在画布按键或按下鼠标时加载 |
| 撤销 | 文字与整块样式分别记录快照 | 同一条撤销链，拖动取色只占一步 |
| 粘贴 Markdown | 退出编辑后才变样 | 明显的 Markdown 立即转换，撤销一次恢复原文，程序代码不变 |
| 行内键入 `**重点**` | 退出后变粗体 | 保留原文，行首 `# `、`- ` 等照旧即时转换 |
| 搜索 | 匹配含标记的原文 | 匹配可见文字，跨格式的词与链接地址也能找到 |
| 导出 `.md` | 原样写出，带内部标签时清理 | 标准 Markdown，会被误读的符号加反斜杠 |
| 更新版本创建的笔记 | 无此保护 | 只读显示并提示，原数据不改写 |

- **自决细节**：
  - 高亮、颜色在没有选区时仍作用于整行或光标所在的同色文字。
  - 从其他页面复制的块内图片不随文字粘贴，因为图片只归原页面读取。
  - 复制链接到其他程序时，纯文本附带网址。
  - 光标刚移动就按快捷键时，先同步光标再执行命令。
- **已知限制**：旧文字块按纯文本显示，会露出 `**`、`#` 和标签，旧块内图片不显示，图片文件保留。旧版本程序打不开新文字块的内容。
- **契约**：无数据库迁移、IPC 命令或 DTO 变更。`payload_json` 中文字块的 `text` 由 `doc` 取代。新增词条 `notes.note_newer`，七语齐全。
- **ADR-010** 01/04/07/10/14/15/16：格式定义不依赖内核，浏览画布不加载内核。引擎只读取文字、链接和图片引用。
- **实测结果**：
  - Rust：`core`、`notes`、`storage`、`engine`、`wiring`、`ffi` 测试通过，全工作区 `clippy -D warnings`、`fmt`、IPC 双端检查通过。
  - 全量 Vitest 1897/1898。失败的一条是 `explorer.test.tsx` 的 50 ms 计时断言，单独运行该文件 27/27 通过。
  - 画布、笔记与摘录 E2E 52 条连跑两遍 104/104，新增 `phase2-canvas-note-documents`，含重启、输入法组词与懒加载。
  - 安装包 10,782,616 B（10.28 MiB），比 P2-61 之前的包多 75,886 B。内核分块压缩后 68 KB，编辑器 15 KB。
  - 2,000 段长文中间输入，每键中位 7.5 至 8.1 ms，改动前 4.7 ms，均低于一帧。
- **未运行项与剩余风险**：
  - 真实输入法、光标手感和 Windows 真机未测，是本包最大的风险。
  - 冷启动、空载内存和编辑时内存未测。
  - `phase2-synergy-and-ux-regressions` 与 `phase2-deep-details-regression` 两条旧 E2E 失败，改动前的代码上同样失败，不在上述 52 条内。前者卡在跳转按钮位于窗口之外，后者找不到图片旋转按钮，原因未查。

<a id="phase2-canvas-details"></a>
### P2-64 · 画布细节打磨 · 复审包 D（2026-12-31，自测通过，待 Windows 人工 QA）

用户批准包 D 后实施（零新增依赖、零迁移、零 IPC 契约变更、零新增词条）。[人工复验](manual-qa.md#phase2-canvas-details)。

| 编号 | 原来的问题 | 现在的行为 | 涉及文件 |
| --- | --- | --- | --- |
| D1 | 打开页面时的高度校正随平移一起保存，页面日期被改 | 没有编辑时只保存视口。校正后的高度随下次编辑写入 | `CanvasViewportStage.tsx` |
| D2 | 居中与等距按 8 px 网格取整，块没有真正对齐 | 精确到 1 px | 同上 |
| D3 | 曲线标签偏离曲线。相同连接点可重复连线，重叠后看不出 | 标签位于曲线中点，带底色描边，单击可选中连线。重复连线时选中原有的线 | `canvasGeometry.ts`、`CanvasEdgeLayer.tsx`、`CanvasViewportStage.tsx` |
| D4 | 画布内搜索匹配文件地址，搜 `file` 命中所有文件卡片 | 只匹配文件名、标题和内容 | `blockRegistry.tsx` |
| D5 | 从工具栏新建文字、从右键菜单新建文字或链接，未填写也会留下空块 | 未填写即移除，不产生保存和撤销记录 | `CanvasViewportStage.tsx` |
| D6 | 多个文件错开 24 px 互相压住，撤销要逐个进行 | 每行四个排开，避开已有内容。整批选中，一次撤销 | `fileBlocks.ts`、`addFiles.ts`、`CanvasViewportStage.tsx` |
| D7 | 切换主题后点阵颜色不变，平移后才更新 | 立即重绘 | `CanvasViewportStage.tsx` |
| D8 | 每块有 5 个看不见的键盘停靠点，聚焦拖柄后方向键无效 | P2-62 已移除未选中块的停靠点。本包核对选中块聚焦拖柄后方向键可移动 | 仅用例 |

- **自决细节**：
  - D1 同时消除一处隐患：选择「不保存」关闭前若平移过画布，已放弃的编辑会随视口写入。
  - D3 仅在起点、终点和两端连接点都相同时视为重复。反向连线和换一侧连接点仍可新增。
  - D5 从工具栏或右键菜单新建的文字，撤销顺序不变：先去掉文字，再去掉块。拖出连线新建的便笺即使为空也保留。
  - D6 单个文件仍放在鼠标所指位置。「添加到画布」改用同一排列规则，结果不变。
- **契约与依赖**：无新增 Rust/npm 依赖、数据库迁移、IPC 命令或 DTO 变更。
- **ADR-010** 01/04/07/10/14/15/16：改动局限于按需加载的画布视图模块，不影响冷启动与纯查看路径。安装包体积未测量。
- **实测结果**：
  - `pnpm.cmd --dir apps/desktop typecheck`、`python tests/scripts/check_architecture.py`：通过，0 违规。
  - 全量 Vitest：1911/1911 通过，新增 5 条。两条旧用例按新行为更新：居中结果不再取整到网格；新建后留空的文字块不再保留。
  - 画布、笔记与摘录 E2E：51/51 通过，新增 `phase2-canvas-details`。
- **未运行项与剩余风险**：未改 Rust，未运行 Rust 套件。侧栏的笔记本搜索由引擎执行，是否匹配文件地址未核对。大视频在多文件导入中的预留位置只由代码保证，没有专门用例。P2-63 与本包之后未重测 P2-62 的性能数据。

<a id="phase2-canvas-handling"></a>
### P2-63 · 画布视口与操作手感 · 复审包 B（2026-12-31，自测通过，待 Windows 人工 QA）

用户批准包 B 后实施，触屏除外（零新增依赖、零迁移、零 IPC 契约变更、零新增词条）。[人工复验](manual-qa.md#phase2-canvas-handling)。

| 编号 | 原来的问题 | 现在的行为 |
| --- | --- | --- |
| B1 | 打字或移动光标超出可视区，画布不动 | 画布跟随光标，并避开底部工具栏。只由键盘和输入触发，滚轮移开查看时不拉回 |
| B2 | 滚动后不动鼠标直接粘贴，内容落到滚动前的位置 | 按鼠标在屏幕上的位置粘贴。粘贴、导入或从工具栏新建的内容若在屏幕外，画布跟过去 |
| B3 | 标题回车进入屏幕外的文字块 | 画布移到光标处 |
| B4 | 滚轮每格缩放约 1.65 倍 | 每格约 1.2 倍，多格合并到达时按格数累计。小步长的捏合手势比例不变 |
| B5 | 拖动时滚动滚轮，块脱离鼠标。拖到边缘不能继续 | 拖动以页面坐标计算，平移和缩放时都跟随鼠标。靠近边缘 40 px 内自动平移，越近越快，最快每秒 900 px。框选、缩放、画图形、连线和插入空间同样适用 |
| B6 | 滚轮经过长卡片被截住，宽代码块无法横向滚动 | 一次滚动始终作用于开始时的对象，停顿 180 ms 后重新判断。代码块可横向滚动，纵向滚动移动画布 |
| B7 | `Shift+单击` 不能取消选中 | 松开时取消选中，按住拖动仍移动整组 |
| B8 | 方向键每按一次占一步撤销 | 间隔 0.8 秒内的连续微调合为一步 |

- **涉及文件**：新增纯计算模块 `canvasViewport.ts`（滚轮步幅、滚动对象、边缘速度）。其余改动在 `CanvasViewportStage.tsx`、`RichTextBlock.tsx`、`blockRegistry.tsx`。
- **自决细节**：
  - 直接单击多选中的一个非文字块，改为只选中它，与 P2-61 对文字块的处理一致。
  - 从边缘附近开始的拖动，只有继续朝该边缘移动超过 8 px 才自动平移，避免一碰就动。
  - 按 Esc 取消拖动时块回到原位，已平移的视口保留。
  - 高分辨率滚轮把一格拆成多个小步长上报，无法与捏合手势区分，仍按原比例缩放。
- **契约与依赖**：无新增 Rust/npm 依赖、数据库迁移、IPC 命令或 DTO 变更。
- **ADR-010** 01/04/07/10/14/15/16：改动局限于按需加载的画布视图模块，不影响冷启动与纯查看路径。安装包体积未测量。
- **实测结果**：
  - `pnpm.cmd --dir apps/desktop typecheck`、`python tests/scripts/check_architecture.py`：通过，0 违规。
  - 全量 Vitest：1905/1906 通过。唯一失败为 `phase2Integration.test.tsx` 的存量问题，原因是用例未包含 P2-55 新增的去向信息，更正后单独运行通过。新增 11 条。
  - 画布、笔记与摘录 E2E：50/50 通过，新增 `phase2-canvas-view-follows` 与 `phase2-canvas-drag-while-panning`。
- **未运行项与剩余风险**：未改 Rust，未运行 Rust 套件。滚轮步幅、触控板捏合、边缘平移速度和中文输入法跟随均需真机确认手感。

<a id="phase2-canvas-performance"></a>
### P2-62 · 画布性能 · 复审包 C（2026-12-31，自测通过，待 Windows 人工 QA）

用户批准包 C 后实施（零新增依赖、零迁移、零 IPC 契约变更、零新增词条）。[人工复验](manual-qa.md#phase2-canvas-performance)。

| 编号 | 原因 | 现在的行为 | 涉及文件 |
| --- | --- | --- | --- |
| C1 | 每块常驻约 5 个透明按钮和缩放角，浏览器每帧为它们分层 | 只在悬停、选中、编辑或连线模式下挂载。未选中的块不再占用 Tab 停靠点 | `CanvasViewportStage.tsx`、`CanvasPorts.tsx` |
| C2 | 四周各预渲染一屏，缩小后挂载数百块 | 100% 及以上不变，仍为一屏。缩小时预渲染范围随页面一起缩小 | `CanvasViewportStage.tsx` |
| C3 | 选中状态一变，所有已挂载的块及其内容都重渲染 | 只更新相关的块。移动块时不重渲染内容，只重画与它相连的线 | `CanvasViewportStage.tsx`、`CanvasEdgeLayer.tsx` |
| C4 | 表格每次按键逐格交替写入和测量高度 | 只测内容有变化的单元格，先统一写、再统一读 | `TableBlock.tsx` |

测量环境为无头 Chrome，1,000 个混合块、400 条连线，每项取三次中最低值，单位为每帧或每次操作的主线程毫秒数。仅用于前后对比，不代表 WebView2 实际帧率。

| 操作 | 改动前 | 改动后 |
| --- | --- | --- |
| 100% 平移 / 选中 / 拖动 | 8 / 30 / 20 | 5 / 12 / 11 |
| 26% 平移 / 选中 / 拖动 | 94 / 211 / 113 | 14 / 12 / 12 |
| 26% 全选后拖动 | 327 | 97～129 |
| 26% 已挂载的块 / 块上的按钮 | 546 / 2,856 | 208 / 53 |
| 50×6 表格每次按键（布局次数） | 293（302） | 23（3） |

- **自决细节**：
  - 手柄随按需挂载取消淡入淡出。
  - 改动前后都存在的问题一并修复：鼠标从未选中的块慢慢移向拖柄时，经过空隙拖柄即消失，无法触及。现以透明过渡带连接。
  - 移动块时只与已挂载的块对齐，缩小后对齐参照随预渲染范围减少，屏幕内不变。
- **契约与依赖**：无新增 Rust/npm 依赖、数据库迁移、IPC 命令或 DTO 变更。
- **ADR-010** 01/04/07/10/14/15/16：改动局限于按需加载的画布视图模块，不影响冷启动与纯查看路径。安装包体积未测量。
- **存量失败用例**：P2-61 记录的 3 条 E2E 均为用例过期，已更新。`excerpt-office-and-picture`、`notes-beside-reading` 依赖浏览器滚动舞台，P2-56 已禁止，改用滚轮平移。`phase2-canvas-failed-switch-retry` 仍要求保存失败时搜索报错，P2-55 已改为不阻断。`notesCanvas.test.tsx` 有一条在机器繁忙时会被 P2-61 的自动重试干扰，改为持续失败直到放行。
- **实测结果**：
  - `pnpm.cmd --dir apps/desktop typecheck`、`python tests/scripts/check_architecture.py`：通过，0 违规。
  - 全量 Vitest：1894/1895 通过。唯一失败为 `phase2Integration.test.tsx` 的存量问题（P2-57 已记录）。新增 3 条，覆盖重渲染范围、预渲染范围和表格测量次数。
  - 画布、笔记与摘录 E2E 48 条，全量一轮 47 条通过。新增的 `phase2-canvas-grips-on-demand` 因所选块在 200% 下超出屏幕而失败，更正后单独运行通过。过渡带最后一次调整后，重跑了手柄、缩放、连线、分区框和表格相关的 6 条，未再跑全量 E2E。
- **未运行项与剩余风险**：未改 Rust，未运行 Rust 套件。未做 WebView2 真机、GPU 合成和高刷新率屏幕复验。

<a id="phase2-canvas-content-safety"></a>
### P2-61 · 画布内容防丢失 · 复审包 A（2026-12-31，自测通过，待 Windows 人工 QA）

用户批准包 A 后实施，修复会丢内容、误删或漏存的 7 处问题（零新增依赖、零迁移、零 IPC 契约变更、零新增词条）。[人工复验](manual-qa.md#phase2-canvas-content-safety)。

| 编号 | 原因 | 现在的行为 | 涉及文件 |
| --- | --- | --- | --- |
| A1 | 待办行尾回车留下空文本节点，浏览器把字写到文字容器外，序列化读不到 | 空行补 `<br>`，序列化读取整行，容器外的文字在输入后归位 | `RichTextBlock.tsx`、`wysiwygMarkdown.ts` |
| A2 | 段落并入代码块后，文字落在 `<code>` 外，只存 `<code>` 内的部分 | 保存整个代码块，并把外面的文字移入 `<code>`，光标不变 | 同上 |
| A3 | 「代码块」按顶层节点整段删除，只收集选中行 | 只转换选中的行，列表其余项、图片和已有代码块保留 | `RichTextBlock.tsx` |
| A4 | 多选后单击文字进入编辑，其他块仍为选中，随后 Delete 全部删除 | 进入编辑时只选中这一块 | `CanvasViewportStage.tsx` |
| A5 | 引擎以普通对象返回错误，录音投递读不到原因，原页面删除后永远重试失败 | 改存到当前打开的页面，没有则用默认页，并提示去向，可换页 | `recordingDelivery.ts`、`canvasConflict.ts` |
| A6 | 缩放是否变化在 React 延后执行的更新函数里判断，后几次缩放不触发保存 | 视口与引用同步写入，每次变化都会保存 | `CanvasViewportStage.tsx` |
| A7 | 保存失败后不再重试，直到下次编辑 | 按 2、5、15、30、60 秒重试，之后每 60 秒一次，期间一直显示失败。冲突、页面已删除、用户已放弃的修改不重试 | `CanvasViewportStage.tsx` |

- **自决细节**：
  - A3 选区内的空行保留为代码空行。夹着图片、分割线或已有代码块时，分成多个代码块。有序列表被拆开后，后半段从 1 重新编号，与原有拆分规则一致。
  - A5 的录音放在目标页已有内容下方，复用「已添加到…」提示和换页入口。
- **契约与依赖**：无新增 Rust/npm 依赖、数据库迁移、IPC 命令或 DTO 变更。
- **ADR-010** 01/04/07/10/14/15/16：改动局限于按需加载的画布视图模块，不影响冷启动与纯查看路径。安装包体积未测量。
- **实测结果**：
  - `pnpm.cmd --dir apps/desktop typecheck`、`python tests/scripts/check_architecture.py`：通过，0 违规。
  - `canvasDataSafety.test.tsx`：45/45 通过，其中新增 17 条。临时还原源码后，有 12 条新用例失败，新 E2E 也失败，证明能检出原缺陷。
  - 全量 Vitest：1854 通过、14 失败、24 跳过。失败的 11 个文件限制为 2 个并发后重跑，只剩 `phase2Integration.test.tsx` 1 条失败，改动前同样失败（P2-57 已记录）。
  - 画布、笔记与摘录 E2E 47 条，43 条通过。`excerpt-return-office` 首次超时，重跑通过。`phase2-canvas-failed-switch-retry`、`excerpt-office-and-picture`、`notes-beside-reading` 失败，改动前同样失败，未在本包处理。
- **未运行项与剩余风险**：未改 Rust，未运行 Rust 套件。未做 WebView2 真机、真实中文输入法和真实麦克风复验。录音改投只有组件测试，未覆盖 E2E。

<a id="phase2-inline-code-ux"></a>
### P2-60 · 画布行内代码与代码块重构（2026-12-30，自测通过，待 Windows 人工 QA）

修复画布富文本工具栏「行内代码」的样式粗糙、空行无响应、光标陷死无法退出、部分取消产生嵌套 `<code><code>`、多行选区炸成碎灰条及 `<pre><code>` 内误剥离等问题，并拆分独立的「行内代码 `</>`」与「代码块 `{}`」按钮（零新增依赖、零迁移、零 IPC 契约变更）。[人工复验](manual-qa.md#phase2-inline-code-ux)。

| 子项 | 修复内容 | 涉及文件 |
| --- | --- | --- |
| 统一代码排版样式 | 编辑态与阅读态共享 `.ov-inline-code`（跟随字号 `0.88em`、`1px` 细边框、柔和底色与圆角内边距）和 `.ov-note-codeblock`（`0.86em`、行高 `1.55`、`1px` 细边框、合理内边距与横向滚动），浅/深色主题及彩色便签上均清晰可辨 | `index.css`、`RichTextBlock.tsx` |
| 行内代码交互修复 | 空行/折叠光标点击插入可立即输入的行内代码位（`plainNodeText` 自动剔除 `\u200b` 不泄漏脏字符）；末尾再点或按 `ArrowRight` 平滑退出 `<code>` 继续输入普通文字；部分选中 `<code>` 内部再点拆分为 `<code>前</code>中<code>后</code>` 杜绝嵌套；多行选区点行内代码自动升级为单一 `<pre><code>`；`<pre><code>` 内点行内代码安全忽略不破坏 DOM | `RichTextBlock.tsx`、`wysiwygMarkdown.ts` |
| 工具栏拆分与防跳动 | 工具栏拆分 `richtext-fmt-code`（`</>` 行内代码）与 `richtext-fmt-code-block`（`{}` 代码块，可安全在 `<pre>` 与普通段落间互转）；`/` 菜单代码块改用 `notes.fmt_code_block`；编辑态隐藏顶部面包屑避免格式条换行导致画布下跳 `30px` | `CanvasToolbar.tsx`、`CanvasViewportStage.tsx`、`RichTextBlock.tsx` |
| 7 语种词典与测试 | `locales/{en,zh-CN,zh-TW,ja,ko,de,fr}/common.json` 补齐 `fmt_code_block`；`canvasOneNoteUx.test.tsx` 新增空行插入/退出/拆分/零 `\u200b` 泄漏/多行转代码块/安全 `<pre>` 切换单测；`tests/e2e/suites/canvas.mjs` 新增真实 Chromium 端到端校验 | `locales/*/common.json`、`canvasOneNoteUx.test.tsx`、`tests/e2e/suites/canvas.mjs` |

- **契约与依赖**：无新增 Rust/npm 依赖、无数据库迁移、无 IPC 命令/DTO 变更。
- **ADR-010** 01/04/07/10/14/15/16：改动全部局限于按需加载的画布视图模块、样式表与 7 语种词典，对冷启动与纯只读查看路径零影响。
- **实测结果**：
  - `pnpm.cmd --dir apps/desktop typecheck`：**通过（exit 0）**
  - `python tests/scripts/check_architecture.py`：**通过（0 违规，含 7 语种 i18n 完整性与占位符校验）**
  - Vitest：`wysiwygMarkdown`（11/11）、`canvasObjectOps`（通过）、`canvasOneNoteUx`（39/39）、`layoutGuard`（71/71）全部通过
  - `node tests/e2e/run.mjs phase2-canvas-frames-and-shapes`：**1/1 通过（2259 ms）**
- **未运行项与剩余风险**：未运行全量 E2E、Rust 套件（未改 Rust）及 Windows WebView2 真机人工复验；改动已提交至本地 `master`（未推送/未发布），未删除根目录 `1.png`。

<a id="phase2-stroke-shapes"></a>
### P2-59 · 画布线条与框体样式增强（2026-12-30，自测通过，待 Windows 人工 QA）

为画布分区框、图形、连线与文本框提供统一的线型（实线/虚线/点线及文本无边框）、三档粗细（细/中/粗）、圆角/直角切换、填充开关（图形与分区框），并新增胶囊、三角形、平行四边形、双向箭头 4 种基础图形（零新增依赖、零迁移、零 IPC 契约变更，旧数据缺省字段完全向后兼容）。[人工复验](manual-qa.md#phase2-stroke-shapes)。

| 子项 | 修复内容 | 涉及文件 |
| --- | --- | --- |
| 统一线型与图形 Schema | 导出 `StrokeStyle`、`TextBorderStyle`、`StrokeWidthPreset`、`CornerStyle` 及 `strokeWidthToPx`/`svgDashArray` 辅助函数；扩展 `TextBlockPayload`（边框线型/颜色/粗细/圆角，默认 `none`）、`EdgeStylePayload`（`strokeStyle`/`strokeWidth` 兼容旧 `dashed`/`thick`）、`FramePayload`（默认 `filled: true`）、`ShapeKind`（新增 `pill`/`triangle`/`parallelogram`/`double_arrow`） | `blockSchemas.ts` |
| 渲染与导出适配 | `CanvasFrame` 支持虚线/点线/粗细/直角/透明纯线框；`ShapeBlock` 渲染全部 9 种图形并按 `ceil(sw/2)` 内缩防粗线裁切；`CanvasEdgeLayer` 支持点线与三档线宽及箭头自适应缩放；`CanvasFloatingDock` 增加 4 种新图形按钮；`canvasExport.ts` 导出时剔除 `canvas-frame-drag-handle` | `CanvasFrame.tsx`、`ShapeBlock.tsx`、`CanvasEdgeLayer.tsx`、`CanvasFloatingDock.tsx`、`canvasExport.ts` |
| 样式条与样式刷互通 | `CanvasStyleBar` 统一扩展线型/粗细/圆角/填充控件（保留 `canvas-edge-dashed`、`canvas-edge-thick` 原 ID）；`CanvasViewportStage` 将 `styledBlock` 扩展至非编辑态单选文本框（选色/改粗细时自动从 `none` 切至 `solid`）；`canvasStyleClipboard` 支持复制/粘贴线型、粗细、圆角与填充 | `CanvasStyleBar.tsx`、`CanvasViewportStage.tsx`、`canvasStyleClipboard.ts` |
| 7 语种词典与测试 | `locales/{en,zh-CN,zh-TW,ja,ko,de,fr}/common.json` 补齐 13 个新键（零硬编码）；`canvasObjectOps.test.tsx` 新增分区框/图形/新图形/连线/文本边框/样式刷回归；`tests/e2e/suites/canvas.mjs` 在 `phase2-canvas-frames-and-shapes` 与 `phase2-canvas-connectors` 新增真实 Chromium 校验 | `locales/*/common.json`、`canvasObjectOps.test.tsx`、`tests/e2e/suites/canvas.mjs` |

- **契约与依赖**：无新增 Rust/npm 依赖、无数据库迁移、无 IPC 命令/DTO 变更。
- **ADR-010** 01/04/07/10/14/15/16：改动全部局限于按需加载的画布视图模块与 7 语种外部词典，对冷启动与纯只读查看路径零影响。
- **实测结果**：
  - `pnpm.cmd --dir apps/desktop typecheck`：**通过（exit 0）**
  - `python tests/scripts/check_architecture.py`：**通过（0 违规，含 7 语种 i18n 完整性与占位符校验）**
  - `pnpm.cmd --dir apps/desktop exec vitest run`（5 文件：`canvasObjectOps`、`canvasOneNoteUx`、`notesCanvas`、`canvasDataSafety`、`layoutGuard`）：**5/5 文件（175/175 用例）通过**
  - `node tests/e2e/run.mjs phase2-canvas-frames-and-shapes phase2-canvas-connectors phase2-canvas-selection-zoom`：**3/3 通过**（`2156 ms` / `1532 ms` / `1418 ms`）
- **未运行项与剩余风险**：未运行全量 E2E、Rust 套件（未改 Rust）及 Windows WebView2 真机人工复验；改动已提交至本地 `master`（未推送/未发布），未删除根目录 `1.png`。

<a id="phase2-drag-handles"></a>
### P2-58 · 画布全组件拖拽手柄与交互增强（2026-12-30，自测通过，待 Windows 人工 QA）

解决新建文本框及其他组件进入编辑态后难以拖动、顶部拖柄过小并与顶部连线点重叠、非编辑态拖动易划选文字以及分区框边框/标题编辑态不便拖动的问题（零新增依赖、零迁移、零 IPC 契约变更）。[人工复验](manual-qa.md#phase2-drag-handles)。

| 子项 | 修复内容 | 涉及文件 |
| --- | --- | --- |
| 统一外置拖拽手柄 | 为所有未锁定、非线条组件（含空新建文本框、表格、链接、图形、图片、音视频、文件、引用）提供 `36×20px` 六点外置拖柄 `canvas-block-drag-handle`，置于 `start-1.5 bottom-full mb-1.5` 并随 `--canvas-grip-scale` 缩放自适应，与顶部连线点及上边缩放热区完全错开；编辑/选中态常显，图片未选中保持 `pointer-events-none` 不破坏透明边缘穿透；`onMouseDown` 阻止默认失焦并直接以 `forceMove: true` 拖动 | `CanvasViewportStage.tsx` |
| 分区框抓取增强 | 边框拖拽热区从 `8px` 放宽至居中 `14px` 并使用 `cursor-grab` / `active:cursor-grabbing`（锁定时 `cursor-default`）；标题栏左侧新增独立 `canvas-frame-drag-handle` 六点抓手，仅 `<input>` 自身拦截 `mousedown`，新建进入标题编辑态时也可直接拖框 | `CanvasFrame.tsx` |
| 非编辑态防误选与光标反馈 | 未锁定非编辑态卡片/文本外层显示 `cursor-grab` / `active:cursor-grabbing`；`RichTextBlock` 非编辑态渲染与占位分支增加 `select-none`，杜绝拖动时误划选文字（编辑态 `contentEditable` 不受影响）；`ImageBlock` 可见图片热区在未锁定时显示 `cursor-grab` / `active:cursor-grabbing` | `CanvasViewportStage.tsx`、`RichTextBlock.tsx`、`ImageBlock.tsx` |
| 测试覆盖 | 新增 `canvasOneNoteUx.test.tsx` 用例覆盖空新建文本/表格/链接/分区框编辑态拖拽、非编辑态 `select-none`/`cursor-grab` 及锁定块隐藏拖柄；`tests/e2e/suites/canvas.mjs` 在 `phase2-canvas-frames-and-shapes` 新增真实 Chromium 拖柄拖拽与顶部连线点零碰撞校验，并跑通 `phase2-canvas-selection-zoom` 验证 50% 缩放下连线点/缩放边命中无遮挡 | `canvasOneNoteUx.test.tsx`、`tests/e2e/suites/canvas.mjs` |

- **契约与依赖**：无新增 Rust/npm 依赖、无数据库迁移、无 IPC 命令/DTO 变更。
- **ADR-010** 01/04/07/10/14/15/16：改动全部局限于按需加载的画布视图模块，对冷启动与纯只读查看路径零影响。
- **实测结果**：
  - `pnpm.cmd --dir apps/desktop typecheck`：**通过（exit 0）**
  - `python tests/scripts/check_architecture.py`：**通过（0 违规，含 7 语种 i18n 校验）**
  - `pnpm.cmd --dir apps/desktop exec vitest run`（7 个画布与布局守卫文件：`canvasOneNoteUx`、`canvasObjectOps`、`notesCanvas`、`canvasDataSafety`、`canvasPasteAfterEdit`、`canvasPasteSources`、`layoutGuard`）：**7/7 文件（186/186 用例）通过**
  - `node tests/e2e/run.mjs phase2-canvas-selection-zoom phase2-canvas-frames-and-shapes`：**2/2 通过**（`1482 ms` / `1798 ms`，含 50% 缩放连线点/缩放热区无遮挡及新建空文本/表格/分区框编辑态拖柄拖拽校验）
- **未运行项与剩余风险**：未运行全量 E2E、Rust 套件（未改 Rust）及 Windows WebView2 真机人工复验；改动已提交至本地 `master`（未推送/未发布），未删除根目录 `1.png`。

<a id="phase2-frame-no-overlap"></a>
### P2-57 · 分区框单击收紧与文本框防重叠（2026-12-30，自测通过，待 Windows 人工 QA）

按用户确认的**方案 B**，收紧分区框内部单击行为，并修复画布与分区框内新建文本框相互重叠的问题（零新增依赖、零迁移、零 IPC 契约变更）。[人工复验](manual-qa.md#phase2-frame-no-overlap)。

| 子项 | 修复内容 | 涉及文件 |
| --- | --- | --- |
| 分区框单击收紧 | 新增 `pointInRect` 与 `enclosingFrameAt`（嵌套时取面积最小的最内层分区框）；保留 `CanvasFrame` `pointer-events-none` 以维持框内拖拽框选，仅在 `handleStageMouseUp` 的非拖拽单击分支拦截框内单击，不再误弹出空文本框；双击框内仍可添加文本 | `canvasFrames.ts`、`CanvasFrame.tsx`、`CanvasViewportStage.tsx` |
| 文本框防重叠几何 | 新增 `FRAME_INNER_PAD`、`rectsOverlap`、`placeTextBoxWithoutOverlap`、`findNonOverlappingPosition`；修复 `fitTextSpawnWidth` 窄缝（`<96px`）回退 `460px` 覆盖右侧块的问题；网格对齐（`SNAP_GRID`）前置于返回结果，避免 `insertBlock` 四舍五入踩进障碍物或框界 | `canvasGeometry.ts` |
| 新建入口与自动扩框 | `spawnEphemeralTextBlockAt` 与 `createTextBlockAt` 统一走防重叠选位，落在分区框内时受限于框内水平与顶部边界，超出底边且未锁定时在同一撤销快照内自动向下扩展分区框高度；`resolveInsertPosition` 改为矩形防碰撞顺延（不再 `+20px` 斜向叠放）；工具栏与命令面板新建文本统一为 `addTextFromAction`（单选分区框时排入框内） | `CanvasViewportStage.tsx` |
| 测试与旧用例修正 | 更新 `canvasOneNoteUx.test.tsx` 避让断言并新增工具栏连点/选框扩高回归；修正 `tests/e2e/suites/canvas.mjs` 的 `phase2-canvas-frames-and-shapes` 原点击坐标（原 `at(320, 300)` 实际落在底边 `280` 之外），改为真正在框内 `at(320, 208)` 校验单击不新建、双击新建不重叠 | `canvasOneNoteUx.test.tsx`、`tests/e2e/suites/canvas.mjs` |

- **自决细节**：
  - 后续追修（`1.png` 复现）：上方文本框在多行输入、中文 IME 组合（`onCompositionUpdate`）、粘贴长文本、字号/标题变更或拖窄宽度后变高时，经新增的 `pushBlocksDownOnGrowth` 级联顺延下方未锁定碰撞块（避开锁定障碍物）并按面积由内向外扩展未锁定分区框；`placeTextBoxWithoutOverlap` 最小保留高度升至 `44px`，`RichTextBlock.measureHeight` 兼容外层 2px 边框。历史文档初次加载水合与空临时块 `36→44` 标准化不触发推移且不标记脏状态；`Undo`/`Redo`/切页/外部合并清空 `userGrowBlockIdsRef`，避免回退后 `ResizeObserver` 再次触发级联；粘贴文本同样走框内防重叠选位并自动扩框。
  - 共享撤销快照：`createTextBlockAt` 自动扩高及编辑/拖宽触发的级联推移均复用同一次撤销快照，确保一次 `Ctrl+Z` 同时还原新块/内容、下方块位置与分区框高度。
- **契约与依赖**：无新增 Rust/npm 依赖、无数据库迁移、无 IPC 命令/DTO 变更。
- **ADR-010** 01/04/07/10/14/15/16：改动全部局限于按需加载的画布视图模块，对冷启动与纯只读查看路径零影响。
- **实测结果**：
  - `pnpm.cmd --dir apps/desktop typecheck`：**通过（exit 0）**
  - `python tests/scripts/check_architecture.py`：**通过（0 违规，含 7 语种 i18n 校验）**
  - `pnpm.cmd --dir apps/desktop ipc:check`：**通过（8 + 4 文件校验）**
  - 全量 Vitest（实际因 pnpm 参数透传执行了全部 185 文件）：**184/185 文件（1870/1871 用例）通过**，包含 `canvasOneNoteUx`、`canvasObjectOps`、`notesCanvas`、`canvasDataSafety`、`canvasPasteAfterEdit`、`canvasPasteSources`、`layoutGuard` 及新增 `pushBlocksDownOnGrowth` 单测与编辑长高联动回归；唯一失败为无关既有测试 `phase2Integration.test.tsx:364`（`notes.snapshot_sent` toast 多返回了既有 `excerpt` 字段）。
  - `node tests/e2e/run.mjs phase2-canvas-frames-and-shapes`：**1/1 通过**（`1628 ms`，含真实 Chromium 框内多行中文输入自动撑高、下方「士大夫」顺延不重叠、分区框自动扩高及一次 `Ctrl+Z` 还原校验）
- **未运行项与剩余风险**：未运行全量 E2E 套件、Rust 套件（未改 Rust）及 Windows WebView2 真机复验；改动已提交至本地 `master`（未推送/未发布），未删除根目录 `1.png`。

<a id="phase2-canvas-e2e-polish"></a>
### P2-56 · 无限画布全细节 E2E 审计修复（2026-12-30，自测通过，待 Windows 人工 QA）

基于 `a4865be7` 开展 12 组全细节无头浏览器 E2E 审计及 `1.png` 复现，经用户批准实施 #0–#9 修复（零新增依赖、零迁移、零 IPC 契约变更）。[人工复验](manual-qa.md#phase2-canvas-e2e-polish)。

| 编号 | 问题与修复 | 涉及文件 |
| --- | --- | --- |
| #0 | `1.png` 长内容编辑/弹出链接框时浏览器滚动 `notes-canvas-stage`（`overflow-hidden`），把点阵背景与浮动工具栏顶起 `1551px`；改用 `overflow-clip`（含 `ov-canvas-stage-root`）并补齐 `RichTextBlock` 6 处 `.focus({ preventScroll: true })` | `CanvasViewportStage.tsx`、`RichTextBlock.tsx` |
| #1 | 横图旋转 90°/270° 固定宽度导致高度暴涨（`400×200`→`400×800`）挡住中心；新增 `onAutoSize(w, h, anchorCenter)` 互换视觉宽高并围绕原中心旋转，保留 `onSetHeight` 兼容回退（修复 `phase2-canvas-picture-lightbox`） | `ImageBlock.tsx`、`blockRegistry.tsx`、`CanvasViewportStage.tsx` |
| #2 | 富文本局部撤销/重做沿用操作前光标偏移，导致重做后 IME 插入错位（`"Keepzhong new"`）；改为随快照记录 `{ json, caret }` 并同步 `lastSyncedCaretRef`（修复 `phase2-canvas-text-branch`） | `RichTextBlock.tsx` |
| #3 | 仅平移画布防抖前切标签切回时误标脏态且报错，且 `mountedRef` 卸载清理提前清除了 `saveTimerRef` 导致跳过 `flushSave`；`pendingCanvasSaves` 增加 `contentPending`，恢复时仅内容未存才置脏报错，卸载改为判定 `vpDirty` 并保留定时器清理兜底（修复 `phase2-canvas-pan-resume`） | `CanvasViewportStage.tsx` |
| #4 | RTL 下 `start-1/2 -translate-x-1/2` 混用导致浮动工具栏、样式栏、多选对齐栏、文本顶拖把手严重偏左裁切；统一改为物理 `left-1/2 -translate-x-1/2` | `CanvasFloatingDock.tsx`、`CanvasStyleBar.tsx`、`CanvasViewportStage.tsx` |
| #5 | 拖移块/缩放/画图/框选/连线途中按 `Escape` 无法取消；新增 `CanvasHistoryStack.discardLast()`、`cancelActiveDrag()` 与 `window` 级捕获监听，取消时还原视口/场景并清空预览且不留脏历史 | `canvasHistory.ts`、`CanvasViewportStage.tsx` |
| #6 | 200% 缩放及近顶边时选中气泡 toolbar 被页头遮挡；改为按实际 `stageRect` 与 `safeScale` 计算翻转阈值和水平钳制 | `RichTextBlock.tsx` |
| #7 | `/` 斜杠菜单靠近画布底边时向下溢出裁剪；增加 `slashAbove` 空间测量自动上翻并加 `max-h-64 overflow-y-auto` | `RichTextBlock.tsx` |
| #8 | 新建空链接卡片按 `Escape` 或失焦留下无效空块；`LinkBlock` 补 IME 安全 `Escape` 退出，画布增加 `ephemeralLinkBlockIdRef` 自动回收未填写的空白链接卡片（首次输入时推进撤销栈） | `LinkBlock.tsx`、`CanvasViewportStage.tsx` |
| #9 | 表格编辑态顶部增删行列操作条标记 `data-canvas-table-toolbar`，`revealTableCell` 在联合高度放得下时一并避让底部浮动栏 | `TableBlock.tsx`、`CanvasViewportStage.tsx` |

- **自决细节**：`#10`（混合粘贴文字+`<table>`）保持现有轻量转换策略，未改动。`cancelActiveDrag()` 挂在 `window` capture 阶段以便拖动手势离开焦点节点也能即时取消。
- **契约与依赖**：无新增 Rust/npm 依赖、无数据库迁移、无 IPC 命令/DTO 变更。
- **ADR-010** 01/04/07/10/14/15/16：改动全部局限于按需加载的画布视图模块，对冷启动与纯只读查看路径零新增开销。
- **实测结果**：
  - `node tests/e2e/canvas-probes.mjs`：**13/13 通过**
  - `tests/e2e/suites/canvas.mjs` 全量 29 条旅程：初次修复后 28/29，定位并修复 `phase2-canvas-pan-resume` 竞态后复验 `phase2-canvas-pan-resume` / `phase2-canvas-picture-lightbox` / `phase2-canvas-text-branch`：**3/3 通过**（合计 **29/29 覆盖通过**）
  - 临时审计脚本复验：`stage-scroll-trap`（`1.png` 复现）与 `stage-scroll-tall-doc-edit` **11/11 通过**、`image-rotate-diag` **通过**、`overlays-theme-rtl` **8/8 通过**、`edge-cases` **5/5 通过**、`empty-link-*` **2/2 通过**、`ime-after-local-redo-at-end` & `slash-menu-near-bottom-not-clipped` **通过**（`selection-bubble-200pct-zoom` 在独立复验脚本中通过）
  - `pnpm.cmd --dir apps/desktop typecheck`：**通过（exit 0）**
  - `python tests/scripts/check_architecture.py`：**通过（0 违规，含 7 语种 i18n 校验）**
  - Vitest 7 文件（`canvasOneNoteUx`、`notesMediaBlocks`、`canvasObjectOps`、`canvasDataSafety`、`notesCanvas`、`wysiwygMarkdown`、`layoutGuard`）：**185/185 通过**（含新增回归用例）
- **未运行项与剩余风险**：未运行 Rust 套件（本包未改 Rust）与 Windows WebView2 真机复验；改动保留在 `master` 工作区未提交，未删除用户根目录 `1.png`。

<a id="phase2-notes-package-c"></a>
### P2-55 · 记事本交互打磨与双栏联动增强 · 包 C（2026-12-30，自测通过，待 Windows 人工 QA）

用户批准提交包 B 后实施包 C（C1–C3），零新增依赖、零迁移、零 IPC 契约变更。[人工复验](manual-qa.md#phase2-notes-package-c)。

| 子项 | 修复内容 | 涉及文件 |
| --- | --- | --- |
| C1 · 画布交互、命中、小地图、SVG 标记与媒体裁剪防护 | 选中块/边/编辑态时单击空白画布先取消选中而不误弹空文本框；`selectEdge` 自动退出行内编辑；`F3` 仅在查找栏打开时触发并补齐依赖；`handlePaste` 避开查找框/标题框/UI 浮层并将剪贴板片段纳入 `trackImport`；按钮上的 `Space` 不卡死抓手模式；图形模式显示十字光标；右键“粘贴到此处”先匹配 `recallCopy` 以支持无标题图片/空框/空图形/空表格；`resizeRect` 锁定比例角点拖拽按主位移轴计算；顶部对齐文本块隐藏失效的 `se` 手柄仅保留左右调宽；`CanvasFrame` 内缘拖拽条与 `CanvasResizeHandles` 外缘手柄错位避免遮挡；连线落点跳过框架和线条/箭头包围盒；小地图拖拽期间锁定起始 `bounds` 快照消除边缘失控漂移；`CanvasEdgeLayer` 与 `ShapeBlock` 的 SVG `<marker id>` 加 `useId()` 前缀防止双栏冲突；`AudioBlock` 修复卸载 ref 置空导致的暂停失效、补齐 `onLoadedMetadata` 待跳转与缺失文件不挂 `<audio>`；`AudioBlock`/`VideoBlock` 上报播放状态避免平移超过 1 屏被裁剪打断 | `CanvasViewportStage.tsx`、`canvasClipboard.ts`、`canvasTransform.ts`、`CanvasFrame.tsx`、`CanvasResizeHandles.tsx`、`CanvasMinimapHud.tsx`、`CanvasEdgeLayer.tsx`、`ShapeBlock.tsx`、`AudioBlock.tsx`、`VideoBlock.tsx`、`blockRegistry.tsx` |
| C2 · 图片旋转、裁剪、灯箱与 PNG 导出 | `ImageBlock` 裁剪高度钳制在 `[80, 1200]`、锁定态禁用旋转/裁剪/标题编辑、改用 `patchJson` 保留未知字段、90°/270° 旋转同步更新盒子宽高比防止裁切；`ImageCropper` 操作条改用 `left-1/2` 适配 RTL 并支持 `Enter` 应用/`Esc` 取消；灯箱支持裁剪图（`CroppedImage`）及 90°/270° 视口约束；`canvasExport.ts` 保护 SVG 裁剪大图分辨率并保留 JPEG 类型，导出页同步 `dir`/`data-theme`/`colorScheme` 并钳制画布最小尺寸 `>= 1` | `ImageBlock.tsx`、`ImageCropper.tsx`、`CanvasViewportStage.tsx`、`canvasExport.ts` |
| C3 · 侧栏、多窗同步与双栏联动 | 新增 7 语种 `notes.search_all_notebooks` 词条及侧栏“全部笔记本”搜索范围切换；搜索防抖内才切换 `searching` 避免逐字闪烁，依赖改为 `activeNotebook?.id`；内联重命名输入框聚焦自动全选；侧栏仅在 `activePageId` 变化或选中容器消失时重置选中状态；`NotesCanvasWorkspace` 用 `tRef` 隔离语言切换（不踢回第 1 页）、为 `ensureAndLoad` 补请求序号防竞态、面包屑读取实时 `section_id`、树变更同步跨窗重命名/移动、删除笔记本/分区清空指向其中的活动页 ID、搜索前改为尽力 flush 不因保存冲突阻断；`notesBridge` 跨窗优先读 `localStorage` 共享键、`addPicture` 判零宽防 `NaN`、截图发送补齐 `ExcerptReceipt` 与失败提示；`App.tsx` 复用已开画布标签切换回链目标、Windows `file:` 大小写不敏感匹配、`ShellStatusBar` 在分屏聚焦画布时透传伴随文档的 `referenceTab` 保留反向链接；`NotesReferences` 浮层改为相对按钮上方锚定避免与 `ExcerptNotice` 重叠 | 7 语种 `locales/*/common.json`、`NotesCanvasWorkspace.tsx`、`NotesSidebarTree.tsx`、`notesBridge.ts`、`App.tsx`、`ShellStatusBar.tsx`、`NotesReferences.tsx` |

- **自决细节**：`AudioBlock` 与 `VideoBlock` 通过 `onPlayingChange` 回调将活跃播放 ID 注册至画布级 `Set`，既保护播放不被裁剪又避免常驻隐藏媒体；`ImageCropper` 使用物理 `left-1/2 -translate-x-1/2` 保证 RTL 下居中；`NotesReferences` 改用 `absolute bottom-full end-0 mb-2`。
- **契约与依赖**：无新增 Rust/npm 依赖、无数据库迁移、无 IPC 命令/DTO 变更；7 语种词条完整性通过校验。
- **ADR-010** 01/04/07/10/14/15/16：所有改动局限于按需加载的画布/笔记侧栏与薄壳联动层，对冷启动与纯只读查看路径零新增开销。
- **实测结果**：
  - `pnpm.cmd --dir apps/desktop typecheck`：**通过（exit 0）**
  - `python tests/scripts/check_architecture.py`：**通过（0 违规，含 7 语种 i18n 校验）**
  - Vitest 9 文件（`canvasObjectOps`、`canvasOneNoteUx`、`notesMediaBlocks`、`notesOrganizationP222`、`notesBacklinks`、`notesBeside`、`canvasDataSafety`、`notesCanvas`、`layoutGuard`）：**205/205 通过**（含包 C 新增回归用例）。
- **未运行项与剩余风险**：未运行浏览器 E2E、Rust 套件（本包未改 Rust）与 Windows WebView2 真机复验；包 C 改动保留在 `master` 工作区未提交，待用户决定提交。

<a id="phase2-notes-package-b"></a>
### P2-54 · 记事本核心编辑手感重构 · 包 B（2026-12-30，已提交 `bf731972`，自测通过，待 Windows 人工 QA）

用户批准提交包 A 后实施包 B（B1–B6），零新增依赖、零迁移、零 IPC 契约变更。[人工复验](manual-qa.md#phase2-notes-package-b)。

| 子项 | 修复内容 | 涉及文件 |
| --- | --- | --- |
| B1 · 代码块防护与缩进退出 | `<pre>` 内禁止触发 Markdown 快捷转换与 `/` 斜杠菜单；带缩进的代码行连按两次回车（`/\n[\t ]*$/`）可正常退出 `<pre>` 进入 `<p>`；无缩进末尾回车补 `<br>` 哨兵以即时显示空行 | `RichTextBlock.tsx` |
| B2 · 中文输入法（IME） | `onCompositionEnd` 补跑 `runLiveMarkdownTrigger()`（使 `1、`、`【】 ` 提交即触发）；`RichTextBlock`、`TableBlock`、`CanvasViewportStage` 统一补齐 `keyCode === 229` / `Process` 守卫 | `RichTextBlock.tsx`、`TableBlock.tsx`、`CanvasViewportStage.tsx` |
| B3 · 双向序列化、待办与局部撤销 | 动态反引号围栏（`>=3`）与多反引号行内代码往返；新增 `{ kind: 'br' }` 并让 `h1`/`h2`/`h3`/`blockquote`/`li`/`todo` 内软换行序列化为 `<br>` 防止破结构；`<pre>` 保留 `<br>` 换行；兼容 Chromium 嵌套 `<div>`；待办回车分裂保留加粗/颜色/链接等内联格式；编辑态复选框改用原生 `change` 事件消除 `setTimeout(0)` 竞态；阅读态 `toggleChecklistLine` 先归一化多行对齐块以对齐行号；`createMarkdownReader` 暴露 `.disconnect()` 并在退出编辑/卸载时断开；`recordLocalSnapshot` 合并时刷新 `lastPushAt`；局部撤销/重做保留光标字符偏移并同步 `rawPayloadJsonRef`；移除 `toggleBold`/`Italic`/`Underline`/`Strike` 执行前多余快照防误清重做栈；非顶部对齐卡片编辑时不收缩高度；颜色拖拽预览（`commit=false`）不污染撤销栈或触发自动保存 | `inlineMarkdown.ts`、`wysiwygMarkdown.ts`、`RichTextBlock.tsx` |
| B4 · 选中条缩放、弹窗与 H3 | 选中迷你格式条按 `wrapRect.width / wrap.offsetWidth` 反算缩放前坐标；工具栏格式下拉（字体/字号/文字颜色/对齐）接入 `DISMISS_PRIORITY.POPOVER`，按 `Esc` 仅关弹窗不退出编辑；行内链接弹窗接入 `DISMISS_PRIORITY.POPOVER` 与外部点击关闭（点到画布外时同步保存并退出编辑）；`ActiveTextFormats` / `queryActiveFormats` 补齐 `h3` | `RichTextBlock.tsx`、`CanvasToolbar.tsx` |
| B5 · 表格编辑体验升级 | 双击单元格聚焦实际双击的格子（不再总跳 `(0,0)`）；新增 `TableUndoHandle` 局部撤销/重做并接入快捷键与工具栏撤销，所有编辑均过 `fitsCanvasPayload` 限制；编辑态 `<textarea>` 自动按换行高度撑开；支持 HTML `<table>` 粘贴与无制表符多行带引号纯文本粘贴（仍拒绝非法 TSV `"open\t`） | `TableBlock.tsx`、`blockRegistry.tsx`、`CanvasViewportStage.tsx` |
| B6 · 渲染性能与触控板缩放 | `RichTextBlock`、`TableBlock` 包裹 `React.memo`，阅读态 Markdown 解析与表格 JSON 解析 `useMemo` 化；`clampZoom` 精度提至 `10000`（防止低倍率微小双指捏合死锁）；`zoomAt` 无变化不触发视口保存；`onWheel` 归一化 `DOM_DELTA_LINE` / `DOM_DELTA_PAGE` | `RichTextBlock.tsx`、`TableBlock.tsx`、`canvasGeometry.ts`、`CanvasViewportStage.tsx` |

- **自决细节**：`createMarkdownReader` 以函数属性挂载 `.disconnect()` 保持现有调用兼容；表格 `textarea` 自适应高度上限取 `240px`；`DOM_DELTA_LINE` 按 `32px` 换算。
- **契约与依赖**：无新增 Rust/npm 依赖、无数据库迁移、无 IPC 命令/DTO 变更。
- **ADR-010** 01/04/07/10/14/15/16：富文本/表格/缩放行为全部收敛在按需加载的画布视图模块内，对冷启动与纯只读查看路径零影响。
- **实测结果**：
  - `pnpm.cmd --dir apps/desktop typecheck`：**通过**
  - `python tests/scripts/check_architecture.py`：**通过（0 违规）**
  - Vitest 9 文件（`wysiwygMarkdown`、`markdownReader`、`canvasOneNoteUx`、`canvasObjectOps`、`canvasDataSafety`、`notesCanvas`、`notesMediaBlocks`、`canvasPasteAfterEdit`、`layoutGuard`）：**180/180 通过**（含包 B 新增 8 项回归用例）。
- **未运行项与剩余风险**：未运行浏览器 E2E、Rust 套件（本包未改 Rust）与 Windows WebView2 真机 IME/触控板手势复验；已按用户确认本地提交为 `bf731972`（未推送/未发布）。

<a id="phase2-notes-package-a"></a>
### P2-53 · 记事本数据安全与稳定性修复 · 包 A（2026-12-30，已提交 `b40dcdae`，自测通过，待 Windows 人工 QA）

用户批准实施包 A（A1–A7），未改依赖、迁移、IPC 契约或纯查看路径。[人工复验](manual-qa.md#phase2-notes-package-a)。

| 子项 | 修复内容 | 涉及层 |
| --- | --- | --- |
| A1 · 并发保存与卸载定时 | `saveSnapshot` 写入成功即返回 `true`（即使在途期间 `revision` 递增），`flushSave(drainAll)` 自动续传新版本且卸载不再留定时器；`resolveConflict` 等待陈旧在途保存结束再写入 | `CanvasViewportStage.tsx` |
| A2 · 外部合并丢块竞态 | `externalMergeRef` 同步更新 `blocksRef`/`edgesRef` 与 `lastSavedRef`；本地有未保存编辑时仍合并新抵达的外部摘录/截图，不覆盖本地草稿 | `CanvasViewportStage.tsx` |
| A3 · Ref 同步与撤销栈 | 全量迁移 `setBlocks`/`setEdges` 至同步写 ref 的 `commitBlocks`/`commitEdges`（含页重置同步 `viewportRef`）；新增 `undoDifferent`/`redoDifferent` 丢弃空操作快照且不污染反向栈 | `CanvasViewportStage.tsx`、`canvasHistory.ts` |
| A4 · 录音挂死与切页丢音 | `useAudioRecorder` 增加 `startTokenRef` 取消竞态、`1s` `timeslice`、`60 MiB` 自动收尾、卸载延迟释放音轨（`3s` 兜底）及 `onerror` 时 `settleOnce(false)`；`deliverRecording` 超过 `64 MiB` 或永久错误立即释放脏守卫 | `useAudioRecorder.ts`、`recordingDelivery.ts` |
| A5 · CAS 去重竞态与惰性 GC | `origin_pages_by_att` 改 FIFO 有界登记（上限 2048）；`save_page_patch` 在 `cas_gc_lock` 内保护未保存跨页去重附件并传入 `gc_unreferenced_managed`；`ingest_file_uri` 移出慢读持锁；首次 `list_tree` 惰性执行一次会话级 GC 回收上一会话遗弃的未绑定受管附件 | `omniview-core`、`omniview-storage`、`omniview-notes` |
| A6 · 外链媒体协议与重关联 | `/notes/*` 统一 `Cache-Control: no-store`；无 `Range` 请求 `>64 MiB` 资产改返 `413`（避免非请求 `206`）；`ByteRangeSpec::Suffix` 超 8 MiB 改从末尾截窗；`relink_source` 刷新外链媒体 `mime`/`size_bytes`/`blake3_hash` 且保留 `doc_ref` `canonical_key`；前端 `buildNotesAssetUrl` 支持 `bust`，`linkCardToFile` 更新文件卡片 `sizeBytes` 并刷新媒体版本 | `protocols.rs`、`omniview-engine`、`omniview-core`、`omniview-storage`、`omniview-notes`、`assets.ts`、`CanvasViewportStage.tsx` |
| A7 · `.ovnote` 校验与命名 | `export_ovnote` 持 `cas_gc_lock`；`import_ovnote` 放行标准 ZIP 目录项、预检所有标题/视口/块/边（拒绝 `"\u{1}"` 与非法几何）并跳过未引用附件；`sanitize_export_name` 与 `sanitize_ovnote_filename` 修复带扩展名 Windows 保留名（如 `CON.txt` → `CON_.txt`） | `omniview-notes`、`commands/notes.rs` |

- **自决细节**：录音软上限取 `60 MiB`（为后端 `64 MiB` 受管限制留容器封装余量）；卸载时未收到 `onstop` 的兜底释放超时取 `3s`；`flushSave(drainAll)` 最多连续排空 16 轮以防异常重入死循环；会话级 GC 仅在首次 `list_tree` 且 `created_at < session_started_at_ms` 时触发，确保不误删当前会话未保存草稿及可撤销删块。
- **契约与依赖**：无新增 Rust/npm 依赖、无数据库迁移、无 IPC 命令/DTO 签名变更。
- **ADR-010** 01/04/05/10/11/14/16/17：保存/合并/撤销归画布视图，附件生命周期/导入校验归笔记领域，流式响应语义归桌面协议层；不增加冷启动与纯只读查看路径开销。
- **实测结果**：
  - `cargo fmt --check` 通过。
  - `cargo clippy --offline --locked -p omniview-core -p omniview-storage -p omniview-notes -p omniview-engine -p omniview-desktop --all-targets -- -D warnings` 通过。
  - `cargo test --offline --locked -p omniview-storage -p omniview-notes -p omniview-engine -j 2`：`omniview-engine` **97 通过 / 0 失败**、`omniview-notes` **31 通过 / 0 失败**、`omniview-storage` **49 通过 / 0 失败**（0 忽略）。
  - `cargo test --offline --locked -p omniview-desktop --lib protocols`：**11 通过 / 0 失败**；`--lib notes`：**2 通过 / 0 失败**。
  - `pnpm.cmd --dir apps/desktop typecheck` 通过；`python tests/scripts/check_architecture.py` 通过（0 违规）。
  - 前端 Vitest（5 文件）：**63/63 通过**（修正 `canvasDataSafety.test.tsx` 新测试类型标注后单跑 **28/28 通过**）。
- **未运行项与剩余风险**：未运行全仓 Rust/浏览器 E2E、Release 安装包体积测量、真实麦克风录制与 Windows 原生 WebView2 复验；`master` 工作区保留未提交改动，待用户决定提交及安排包 B/C。

<a id="phase2-stability-1"></a>
### P2-52 · 架构复审后的稳定性修复 · 第 1 包（2026-12-30，自测与 AI 实机复验通过，待用户签收）

用户批准第 1 包，并于 2026-12-30 批准合入 `master`，未发布。[人工复验](manual-qa.md#phase2-stability-1)。

| 问题 | 现在的行为 | 提交 |
| --- | --- | --- |
| 依赖检查的正则不匹配 `x.workspace = true`，规则从未生效 | 解析 TOML，覆盖各种写法、目标平台表与改名依赖。仓库现状 0 违规 | `3035ee3a` |
| 导入 `.ovnote` 会保留归档里的文件地址，打开页面即访问 | 导入时去除全部地址，来源卡片和链接媒体待用户重新关联 | `5511d71b` |
| 改名成功但数据库更新失败时，不通知任何一方 | 失败记入脱敏日志，已打开标签、编辑器、笔记和界面仍收到新地址；批量移动不再中途退出 | `5178edc1` |
| 强制覆盖不核对看过的版本，读盘失败显示为空文件 | 只替换看过的版本，再变则重新比较；读不出时报错且不写入 | `bd78de36` |
| 粘贴图片未存完就结束编辑，图片丢失 | 补到原文字块末尾，切页和关闭会等待导入 | `4b042f4f` |
| 「不保存」立即销毁草稿，后续步骤失败则无法再保存 | 视图真正关闭才销毁，失败或取消时恢复为未保存 | `3410eca2` |
| 持续输入时恢复日志一直不写 | 至多间隔 10 秒写一次 | `3410eca2` |
| 任一视图渲染出错会清空整个窗口，也可能关不掉 | 按视图隔离，可重试、关闭或用默认程序打开；整窗出错时仍能关闭和退出 | `3410eca2` |
| 已同意退出的窗口还能继续输入，且最终检查不含画布 | 同意后暂停输入，检查所有未保存视图；任一窗口取消时全部恢复 | `3410eca2` |

- **自决细节**：恢复间隔取 10 秒，因为每次写入整份内容并刷盘。等待其他窗口超过 250 ms 才显示提示。数据库更新失败暂无自动补偿，最近文件和书签绑定可能停在旧地址，留待第 3 包。
- **契约**：新增壳事件 `omniview://quit-cancelled` 和错误原因 `conflict_disk_unreadable`，见 [architecture.md](architecture.md#editor-frame)。七语各 6 条词条。无新增依赖、迁移、命令或数据格式变更。
- **ADR-010** 01/04/05/10/11/14/17：覆盖许可归编辑领域，导入信任边界归笔记领域，退出协调归工作区与壳。只读路径仅多一层错误边界。
- **自测**：fmt、工作区及 `ipc-contract` Clippy 通过；`cargo test --offline --locked --workspace -j 2` 1,068 通过、27 默认忽略；Python 40、架构与七语、类型检查通过。前端 185 文件 1,824/1,824。归档地址、改名通知、覆盖许可、读盘失败、恢复间隔和「不保存」的用例在旧代码上失败，修复后通过；粘贴图片的用例换回旧代码验证过，失败在「导入未完成时关闭应询问」这一步。依赖检查、换编码后保存、错误边界和退出等待的用例未在旧代码上得到有效复现。
- **已知偶发**：前端首轮 1,823/1,824，`notesCanvas` 的「保存失败后切页」一项失败；同等负载重跑，改动后 0/8、改动前 1/8。浏览器全量（含重样本）188/189，`phase2-editor-recovery-background` 失败；单独对照，改动后 2/14，完整退回基线 `ea5838a9` 也是 2/14，失败位置相同。两者均早于本包，未放宽断言，原因待查。
- **AI 实机复验（用户委托）**：Windows Release、WebView2，隔离标识与合成数据，[脚本](../tests/e2e/stability-desktop.mjs)三轮各 12 次启动全部通过，[逐项结果](manual-qa.md#phase2-stability-1)。同一脚本在修复前的 `review-p251` 上 8 组中 6 组失败，其中导入用例确实向归档内地址发起了连接；画布退出的两组旧版也通过，本包在该处只补了最终检查。`notes-desktop.mjs` 20/20。
- **复验新增**（`20165d46`，**待用户确认**）：导入的卡片没有旧地址，原界面不显示「重新关联」。现在摘录、文件、音视频卡片可直接选择文件关联，只改这一张，可撤销。不改接口与存储，放宽了 [ADR-026 §2.6](adr/026-standard-anchors-for-excerpts.md)「重新导入后不能直接打开原文件」的代价，也不做 [ADR-027](adr/027-file-and-notes-backlinks.md) 的内容一致性确认，内容变化仍在回跳时提示。不同意可单独撤回。
- **待定建议**：恢复草稿横幅在启动约 1.5 秒后插入并把界面下推，此时点击会落到别的按钮上（实测点「新建页面」点成「删除分区」，有确认框拦住）。旧版同样存在，建议改为不挤动布局的提示。
- **体积**：最终候选安装包 **10,692,997 B（10.20 MiB）**，比 P2-51 多 14,260 B。沿用 `review-p237/dist-final` 会带入旧分块，虚增约 1 MiB，不能作体积依据。前端全量重跑 185 文件 1,826/1,826。未测冷启动基线、RSS 和托盘菜单点击。

<a id="phase2-merge-candidate-1230"></a>
### P2-51 · 合并前修复与候选复测（2026-12-30，自动化通过，待 Windows 验收）

- 基线：`master` 为 `95c04efa`。同一开发分支由 `8967e96e` 快进到 [092b0559](https://github.com/zgy520/omniview/commit/092b0559)，以下结果包含本地修复。采用远端[画布三项修复](#canvas-repair-1230)及对应浏览器测试，另补德语和法语 RTL 下长单元格、连续换行与焦点布局守卫。同步前窄窗实测第四行中心命中失败；同步后 `phase2-canvas-table-focus-clearance` 和 `phase2-canvas-table-paste-undo` 通过。
- 草稿 [V1 摘要](architecture.md#editor-frame) 补齐 `preview` 契约。64 个 Unicode 标量值恰好容纳时不截断，超出才省略，旧 WAL 无字段时为空。真实 IPC 测试从 2/3 到 3/3，验证 1 MiB 内容、外部改写冲突、另存及字节一致性。退出前先暂停原生超时退出，只豁免本轮写入成功且会话、版本、地址、编码及行尾仍一致的编辑器；保存工作区后再核对，若又产生未保护的编辑则中止退出。原生协调已被其他窗口取消时不单独关窗。模拟延迟写、写失败、替换、追加及迟到输入通过。
- 前端首次全量 1,810/1,813，修复无原生协调端时的退出回退并新增托盘竞态测试。浏览器首次 185/188；调整拆窗测试等待副窗请求结束、Markdown 分块定位等待布局稳定、Ctrl+K 实际填写链接并核对格式视图和源码，连续两轮 6/6。同步后并行验证曾有目录筛选 54.65 ms 超过 50 ms、日志拖动中段提示未捕获（1,813/1,814、188/189）；保留原断言，分开重跑完整套件通过。jsdom 不提供 Canvas 绘图，命中另由浏览器验证。
- 最终验证：PDFium 校验、smoke 62 份、`cargo fmt --check`、工作区和 `omniview-desktop` / `omniview-wiring` 的 `ipc-contract` Clippy（`--all-targets -- -D warnings`）、`cargo test --locked --workspace --quiet -j 2` **1,063 通过、27 默认忽略**，PDF worker 隔离通过。契约生成器 9、桌面契约 120 通过（7 默认忽略）。Python 36、架构与七语、TypeScript 通过。`pnpm.cmd --dir apps/desktop test --maxWorkers=2 --minWorkers=1 --silent=true --reporter=default` IPC 8+4，182 文件 **1,814/1,814**；`OV_E2E_HEAVY=1` 下 `node tests/e2e/run.mjs` 计划、执行、通过均为 **189**。本机证据 `tests/.generated/p251-092b-solo-*`、`tests/.generated/e2e/report.json`。浏览器单场景千块导出 1,567 ms，平移帧间隔 P95 17 ms。
- 隔离标识 `com.omniview.p237.qa`，新前端输出 `tests/.generated/p251-092b-dist`，`pnpm.cmd --dir apps/desktop tauri build --config <tests/.generated/p251-qa.json 绝对路径>`。工作区及构建外层命令曾超时，工作区已直接重跑通过，构建日志 `p251-092b-build.err` 记录 NSIS 完成，核对实际产物 `python tests/scripts/check_fitness.py --target-dir target/review-p251`：安装包 **10,678,737 B（10.18 MiB）**，EXE + PDFium LZMA 9.89 MiB。保留 `target/review-p251/release/` 程序、资源和安装包；独立中间目录 `target/review-p251-obj` 核对后清理 1.6 GiB。
- ADR-010 01/04/07/10/11/15/16：摘要归编辑领域，窗口退出协调归工作区，画布焦点仅平移视口；不新增依赖、迁移或查看初始化任务。启动基准和原生脚本均报 `spawn UNKNOWN`，Windows 直接启动提示管理员策略限制。未取得本候选原生冷启动、RSS、桌面升级及人工签收；[复验步骤](manual-qa.md#phase2-merge-candidate-1230)。

<a id="phase2-candidate"></a>
### P2-50 · 合并前候选回归与 Windows 构建（2026-12-29）

- 基线：远端 `master` 为 `95c04efa`，已在开发分支。提交 [P2-49](https://github.com/zgy520/omniview/commit/01ff91e9)，快进同步同一开发分支至 `aea79452`（含后台草稿、显式启动目标、冲突重载编码、画布连接点与回归样例），候选 [2cf515b2](https://github.com/zgy520/omniview/commit/2cf515b2)。
- 首轮 Vitest 1,790/1,791，浏览器 172/175。复现 JSON 树视图在 F2 前已保存，重开后书签面板关闭；现在主动打开与关闭面板均更新阅读动作序号。网格切换初期，文件中心曾从 (569,193) 移到 (284,357)，导致按下时落空；改在绘制前测量实际宽度，浏览器拖放另测 8/8。PDF 测试按帧推进受控时钟，验证跳过页不请求元数据且停留页发起请求；拆窗测试等关闭响应送达再断开，保留错误诊断。ADR-010 01/07/09/15：仅调整桌面视图状态、布局测量和验证，沿用既有阅读状态与拖放快照，不新增依赖、协议或迁移。
- `python scripts/fetch_pdfium.py`、`python tests/generators/generate_all.py --out tests/.generated --profile smoke`（62 份）后，`cargo fmt --check`、工作区及 `omniview-wiring` / `omniview-desktop` 的 `ipc-contract` Clippy（`--all-targets -- -D warnings`）通过。`cargo test --workspace --quiet` 1,058 通过、27 默认忽略，另有 PDF worker 隔离套件通过；契约生成器 9、桌面契约 120 通过、7 默认忽略。`python -m unittest discover -s tests/scripts -p "test_*.py"` 36 通过。上述检查后仅产品前端和测试脚本变动，Rust 树一致。
- 同步前修复后 Vitest 1,791/1,791、浏览器 175/175。同步后 `pnpm.cmd --dir apps/desktop typecheck`、`python tests/scripts/check_architecture.py` 含七语通过；`pnpm.cmd --dir apps/desktop test --maxWorkers=2 --minWorkers=1 --silent --reporter=basic` IPC 8+4 文件、179 文件 1,791 项通过（含布局 67 项）；`OV_E2E_HEAVY=1` 下 `node tests/e2e/run.mjs` 计划、执行、通过均为 **179**，含 gzip。证据：本地 `tests/.generated/e2e/report.json`、`p250-final*.log`。jsdom 在首轮报告 Canvas / Media API 未实现，浏览器覆盖不代替 WebView2 实测。
- 构建：共享 Release 程序在用。使用 `CARGO_TARGET_DIR=target/review-p237`、`CARGO_BUILD_BUILD_DIR=target/review-p237-obj`（均为绝对路径），`pnpm.cmd --dir apps/desktop tauri build --config <tests/e2e/notes-desktop.json 的绝对路径>`，隔离标识 `com.omniview.p237.qa`。已核对并将独立构建目录的 PDFium 与七语资源放到 EXE 旁。`python tests/scripts/check_fitness.py --target-dir target/review-p237`：NSIS **10,646,137 B（10.15 MiB）**，EXE + PDFium LZMA 9.86 MiB，通过。已清理独立中间产物 1.6 GiB 和临时符号，保留 `target/review-p237/release/` 程序、资源、NSIS 与构建记录，复核包体通过。
- `cargo test --release --locked -p omniview-wiring --test engine_integration bench_reader_cross_format_suite -- --ignored --exact --nocapture`，PDFium 可用、无跳过，单次 104,857,600 B 文本引擎打开 **21.84 ms**、首视口 **4.05 ms**，非桌面绘制耗时。浏览器画布平移单场景帧间隔 p95 16.9 ms；未核定桌面 60/120 fps。
- 升级：临时 Rust 复核探针编译成功但启动被拒。另用 Python SQLite 从只读连接在线备份真实 V006，在独立副本上按仓内 V007、V008 SQL 同事务升级，在登记 V008 时注入错误验证回滚，另将升级前 `VACUUM INTO` 备份恢复至空目录。三份结果分别为 V008、V006、V006，原表定义、逐行数据及原迁移记录一致，完整性、外键通过；已清理临时副本。限 SQL 层；[此前的两版存储层验证](#storage-upgrade-1229)仍单独记录。
- **阻塞**：启动基准 `desktop_startup_bench.mjs` 两次 `spawn UNKNOWN`，系统创建候选程序及新探针进程均报 `WinError 786`（管理员策略）。未取得冷启动、RSS、相对 v0.4.0 性能、WebView2、强杀恢复及桌面升级结果。见[复测入口](manual-qa.md#phase2-candidate)；未切换正式标识、未签收。

<a id="phase2-editor-frame"></a>
### P2-49 · 编辑器二进制传输与按需恢复（2026-12-29，已批准，定向自测通过，待原生 QA）

- 落实 [P2-48](#phase2-merge-review) 草案。九个桌面命令使用 [OVE1](architecture.md#editor-frame)，包括冲突差异、诊断、格式化与预览输出。只读路径不加载编辑器。按 ADR-010 01/03/05/10/11/15/16，编辑领域持有恢复数据及基线，引擎适配二进制帧，桌面壳校验窗口及草稿归属。无新增依赖、数据库迁移或 WAL 格式变更。
- 清单不再汇集正文。常规大 V1 文件只读首尾各 4 KiB；布局不符或不可寻址时流式跳过正文，可能扫完整份文件。选中后才完整校验；缺失或损坏不建空白会话、不删旧稿。同窗恢复期间禁用丢弃，其他窗口不能重复认领。旧版无基线时遇已有目标进入冲突处理。
- Windows Debug 契约桥，34 份各 1 MiB TSV，返回最新 32 份摘要合计 **2,481 B**，免传 32 MiB 原文；6 次列表往返 **54.04～60.47 ms**。这是合成样本、含进程通信，不是整机 RSS 或 Release 首屏。仍需复测大帧内存峰值、安装包和真实 WebView2 传输。
- 自测：`cargo test --offline --locked` 分包编辑器 18、引擎 95、`phase2_e2e` 2、FFI 3；`ipc-contract` 生成器 9、桌面 120 通过，7 项手工基准/真实桌面探针默认忽略。`cargo fmt --check`、相关 Clippy `-D warnings`、`pnpm --dir apps/desktop typecheck`、`ipc:check` 8+4、架构与七语、Python 36 项通过。初次生成遇 Windows 测试桥文件占用，重试通过；格式及测试模块位置告警已修复。定向 Vitest 9 文件 111/111，含 1 MiB 长行冲突、BOM 与 CRLF、无效帧及超限。Rust 另验 12,000,000 B 转义 TSV 和旧 WAL。
- 通过仓内 `bundle/startApp/actions` 分批跑通 8 条浏览器场景：编辑生命周期、重启恢复、迟到保存与后台恢复、编码字节、长文、自动保存、细节回归、往返与国际化。重启场景补验坏稿后继续恢复及外部改写冲突。未执行全量回归或 Windows 强杀；[待复测](manual-qa.md#phase2-editor-frame)。

<a id="phase2-merge-review"></a>
### P2-48 · 合并前复审（2026-12-29）

- `5412fe25` 统一阶段入口、七语 README、操作指南与工程契约。按合并差异重点核对迁移、VFS 写入、编辑器保存恢复、笔记附件与拖放、IPC 和懒加载，不是逐行审计。`c2124759` 修复下述竞写。
- 拖放：同一窗口的文件列表、网格、文件夹、面包屑、侧栏和双栏改用 Pointer Events，松手时复核来源快照、选择、目标与 Ctrl，Esc、失焦或指针取消不提交。文件到画布复用已有导入处理；笔记侧栏页和分区复用指针手势。系统文件拖入仍由 Tauri 接收。按 ADR-010 04/07/15，仅挂载时注册画布，拖动期间监听指针，触屏保留滚动。无新增依赖、IPC 和迁移。历史真机失败记录保留，修复待[Windows 复验](manual-qa.md#phase2-merge-review)。
- 时序：后台哈希在第一次读取书签后放行；PDF 在工作线程开始计时，另断言五个低优先级请求仍在队列。目录测试隔离侧栏快照、缓存与轮询，限定列表查询；用受控时钟推进预取和 Tail。筛选从输入量到 DOM 提交，减少工具栏、目录导航及表头的重复渲染，保留 50 ms 和 60 ms 阈值。
- 定向验证：前端首轮出现剪贴板未结束、同名侧栏、布局轮询丢失、目录缓存串用和筛选超时（曾测 130.18、72.59、65.46、55.98 ms），修复后 `pnpm --dir apps/desktop exec vitest run --maxWorkers=1 --minWorkers=1` 指定 9 文件单轮 175/175。新浏览器场景先遇到返回 DOM 不能序列化和刷新中网格落点失效；改为布尔断言、等待传输收尾并在受控搬运时关闭监听刷新。直接运行仓内 `bundle/startApp/actions`，最终 `phase2-pointer-file-transfer`、`phase2-explorer-write-ops`、`directory-filters`、`directory-views`、`directory-split`、`directory-focus` 6/6，核对磁盘内容及提交次数。未覆盖自动刷新期间持续拖动。Rust PDF 调度 7/7（高优先级等待 21.75 ms），书签追加集成 1/1；受影响的 fmt、Clippy、前端类型、架构与七语检查通过。未复跑全量、未测 Release 包体、RSS、原生 WebView2 或高负载稳定性。

- 写入：复制中途被其他程序占用同名目标，原来的最终替换在 `Skip` 下仍成功并删源，已用进度回调复现。未明确覆盖时，文件复制与 Windows 普通改名、移动使用已有独占发布，目录不隐式合并；Markdown 粘贴图片也走独占创建。回滚仅尝试移除本次新增且状态仍匹配的文件及空目录，记录预算约 8 MiB，超出时可能保留完整副本。修改时间和大小等元数据不能证明文件从未被等长替换。非 Windows 原地改名仍受平台检查与改名间的竞写限制。
- 自测：`cargo test --offline --locked` 分包运行 VFS 29、引擎 94、文本编辑 16 项通过，VFS 和编辑器 fmt、Clippy `-D warnings` 通过。含文件、目录及子目录同名竞写；跨盘走同一复制回退函数，非真实跨卷。ADR-010 01/05/10/11/16：写入与清理归本地 VFS，未新增依赖、迁移或查看路径工作。
- **编辑正文传输草案（已批准，实施见 [P2-49](#phase2-editor-frame)）**：原恢复列表先加载正文再截取 32 项，仅返回的正文最多可达 512 MiB（16 MiB × 32，非实测峰值）。沿用命令名和无头业务端口，桌面适配器以 `InvokeBody::Raw` / `ipc::Response` 承载版本化帧，列表只返回摘要，按草稿 ID 读取一份，兼容旧 WAL。

<a id="canvas-e2e-1229"></a>
**无限画布专项复核 · 2026-12-29（存在失败，待修复确认和人工验收）**

基线 [d78cdb6](https://github.com/zgy520/omniview/commit/d78cdb6)，保留工作树已有的编辑器测试变化。新增 [7 条回归](../tests/e2e/suites/canvas.mjs) 与[独立反例](../tests/e2e/canvas-probes.mjs)。[复测步骤](manual-qa.md#canvas-e2e-1229)与原 P2 编号并用，不替代人工勾选。仅改测试和文档。ADR-010 01/04/07/10/15/16 复核，交互与焦点归画布视图，保存与附件归笔记领域，不改纯查看路径、数据、接口、依赖和发布产物。

| 优先级建议 | 实测与判断 | 待确认的处理和验收 |
| --- | --- | --- |
| P1 倍速键盘操作 | 焦点在音频倍速框，↓ 后仍是 1×。Chrome 块 Y 224→232，Windows WebView2 184→192。[画布键盘处理](../apps/desktop/src/components/canvas/CanvasViewportStage.tsx)的可编辑目标判断漏了 select，执行了 8 px 微调。 | 优先让表单和媒体控件处理方向键。↓ 应从 1× 到 1.25×，不改坐标、脏标或撤销历史。画布选中态仍支持 8/24 px 微调。 |
| P1 工具被遮挡 | 侧栏展开、选中形状，同时打开小地图和页内查找。1280×640 三个中心均可点，1024、900、720 宽共 9 次失败。查找盖住填充，小地图盖住连线和插入空间。WebView2 1024 宽点击连线无效，关图后生效。 | 按实际画布可用空间安放工具。查找展开时样式栏下移，小地图避开底部工具栏，横向滚到末端仍能点。按真实命中和操作结果验收。 |
| P1 大图输出稳定性待定位 | 1,000 块导出四次两次成功（1,354/1,348 ms），另两次点 PNG 后报 `Timed out: Runtime.evaluate`。12,876×4,970 的单份 RGBA 像素约 244 MiB。浏览器桥另行解码并转数据 URL，未确定超时阶段。 | 先分开量场景准备、SVG 解码、栅格化、编码、测试桥及落盘，在独立 Release 同页复验。不能据此认定桌面端丢图或内存泄漏。 |
| P2 低缩放命中 | [连接点](../apps/desktop/src/components/canvas/CanvasPorts.tsx)从 100% 的 12×12 缩到 50% 的 6×6 CSS px，中心仍可点。 | 评估让命中区域保持屏幕尺寸，验证连接点与相邻调宽边界不会互抢。先试 50%/100%/200%，保留四向和八向操作。 |

**证据**　Chrome 159 + Rust 桥首批 43/44，图片往返在 6 秒内未等到方图，单独 3/3 后整批也通过。加入新路径后 50/51，失败为千块导出，另两次定向 1/2。独立反例 3/13 通过，退出码 1。千块含文字、形状、表格、200 条边，选中时挂载 152～156 块，90 次滚动帧间隔 P95 16.8～17.0 ms。长文 2,000 段首键事件 18.1/18.4 ms，后续中位 3.0/3.3 ms，未计绘制。未验收 120 Hz、全媒体负载、冷启动或内存红线。

**分层验证**　Vitest 16 文件 194 项，Rust 笔记 26 和存储 47 项，架构与国际化检查通过。并行时可用虚拟内存降至约 375 MiB，编译和测试进程异常，改串行后通过。jsdom 有 canvas 上下文和 i18n 初始化警告，实际绘制另用浏览器测。Windows 复用当天 18:32 的隔离 QA 版，早于当前 HEAD，视口宽度由调试协议设置。视频首轮副本挡住原块中心，改点外露处并按 ID 复核。音频首次未定位到倍速框，追踪焦点后复现误移动。仅合成数据，未调用麦克风。未做全仓回归、重打包、主线合并或发布。

**对照依据**　Digital 知识库未命中对应书名，查 [O’Reilly《Designing Interfaces》第二版第 2、6、7 章公开目录](https://www.oreilly.com/library/view/designing-interfaces-2nd/9781449379711/)的画布与工具、撤销、概览与细节模式。[Miro 工具栏](https://help.miro.com/hc/en-us/articles/360017730553-Toolbars)把小地图和适配视图归入缩放菜单，[tldraw](https://tldraw.dev/reference/editor/Editor)按缩放补偿命中容差，[Obsidian Canvas](https://obsidian.md/help/Plugins/Canvas)用卡片、连线和分组组织资料。建议保留现有分区框、摘录回跳和多级撤销，将已有的适配选区操作放到缩放菜单。优先解决上述误操作和遮挡，功能调整待批准。

<a id="canvas-repair-1230"></a>
**无限画布三项修复 · 2026-12-30（自测通过，待人工验收）**

接续[全量模拟回归](#canvas-full-1230)。[操作、复验命令与本机证据](manual-qa.md#canvas-repair-1230)。独立 Windows Release 使用 `com.omniview.canvas63.qa`。前一轮双栏目录拖放未满足前置条件，保留阻塞状态。

| 关联项 | 修复 | 实测结果 |
| --- | --- | --- |
| P2-35:4、6 | 原先只聚焦，未计算工具栏遮挡。现在按单元格、视口和浮层实际范围平移视口，沿用视口保存逻辑。 | 四档窗口中心命中从 25/28 提升到 28/28，第四行实点仍在编辑。带小地图缩放复测 70/70，块原点不变。 |
| P2-43:1、P2-16:1 | 回收空文字块时同步更新当前块列表，让同一次粘贴写入的撤销快照排除临时块。 | 单击后粘贴两次、直接粘贴一次，撤销后均为 0 块，重做只有表格，再撤销保存重启仍为 0 块。 |
| P2-43:5 | 受管副本缺失时，即使有本地来源地址也保留相对图片链接。替代文字优先保留题注或已有说明，再用文件名。外链本机文件仍只显示名称或说明。 | 两处缺图均显示缺图图标与文件名，缺件去重为 1。归还后重新导出三图可读。 |

**范围与预算**　ADR-010 01/03/04/07/10/15/16。焦点和历史归画布，图片导出归无头笔记模块，纯查看入口、持久化协议及依赖不变。43/43 相关 E2E、265/265 前端、26/26 笔记 Rust 测试通过。千块导出 1,274 ms，平移帧间隔 P95 为 18.1 ms，样本与编译并行，帧率未签收。独立 EXE 23,663,616 B，未制作安装包。本轮未重跑全产品全量套件，未合并或发布。

<a id="canvas-full-1230"></a>
**无限画布全量模拟回归 · 2026-12-30（复现 1 项，新增 2 项，另有 1 条跨目录路径阻塞）**

[运行基线 f654cf0](https://github.com/zgy520/omniview/commit/f654cf0) 含运行前本地清单和 Phase 2 测试改动。重载模式 187/187 路径通过，未排除用例，另跑画布探针 13/13。684 条人工条目中 325 条有标准路径证据，另做 20 组补测，关联 64 条，其中 39 条无标准映射。仍有 320 条未关联本轮证据。上述数字不代表人工通过数。[步骤、对照与证据索引](manual-qa.md#canvas-full-1230)。

| 建议优先级 | 观察与处理建议 | 复验条件 |
| --- | --- | --- |
| P1 · P2-35:4、6 | [上轮遮挡](#canvas-native-1230)再次复现。28 次定位中 3 次中心落在底栏，实点切换平移。优先让活动格避开浮动控件。 | 四档窗口下键入后点中心仍可编辑。平移视口不改变块坐标、选区或撤销历史。 |
| P1 · P2-43:1、P2-16:1 | 空白处单击后粘贴表格，撤销并重启仍留下空文字块。直接粘贴正常。[CanvasViewportStage](../apps/desktop/src/components/canvas/CanvasViewportStage.tsx) 的空块回收排队更新状态，紧接着插入时从 `blocksRef` 记历史，疑似把临时块纳入快照。建议将替换作为一次编辑，撤销基线排除临时块。 | 两种入口均一次撤销回到 0 块，重做只得一张表，再撤销保存重启仍为 0 块。另验右键入口。 |
| P2 · P2-43:5 | 缺件数正确，导出的 Markdown 在两处缺图位置只显示文件名。[导出逻辑](../crates/omniview-notes/src/export.rs) 仅在没有地址时生成缺图路径。建议区分受管副本缺失和仅引用本机文件，保留明确的缺图位置，不泄露本机地址。 | 同一缺件引用两次，提示缺 1 件，正文两处均可识别缺图。恢复后 3 张图正常显示，外部引用规则不变。 |

按[既有 O’Reilly 与同类画布对照](#canvas-e2e-1229)中的可见操作和撤销原则，先修误触与撤销，再完善导出反馈。本轮仅登记建议。双栏空目录未能同时就绪，未判定拖放结果。ADR-010 01/04/07/10/15/16 自检通过，未改产品实现、查看路径、数据、依赖或协议，无发布体积增量。计时为模拟样本，Windows 人工验收与性能门禁仍待核对。

<a id="canvas-native-1230"></a>
**无限画布 Windows 模拟人工操作 · 2026-12-30（新增 1 项可复现缺陷，待处理）**

复验 [31bfc4d](https://github.com/zgy520/omniview/commit/31bfc4d) 对应的独立 Release，中文深色界面，WebView2 159.0.4402.78。通过窗口内鼠标、键盘、滚轮、原生目录选择及退出重启操作合成数据。[步骤、结果与证据](manual-qa.md#canvas-native-1230)。此前工具互挡与倍速误移动未复现。以下记录仅更新测试结论，保留人工勾选。

**P1 建议优先处理 · 表格焦点被工具栏盖住（P2-35:4、6）**　720×560，侧栏展开，新增表格并在首列按三次 Enter。第四行能收键盘输入，中心却落在平移按钮上。实点约 (321, 445) 后，平移由关变开，表格退出编辑。保存重启后四行文字仍在。四档共检查 28 次焦点，3 次中心被盖，其中一次实点确认误切换。原长单元格测试检查的是表格内部换行，无法发现这一问题。

- [TableBlock](../apps/desktop/src/components/canvas/blocks/TableBlock.tsx) 移动焦点时使用 `preventScroll`，当前路径未将工具栏遮挡区排除在可编辑区域之外。建议按实际可见范围仅平移视口，让当前单元格避开浮动工具，保持块坐标、选区与撤销历史不变。验收应同时检查焦点、坐标命中与实点后编辑状态。未改产品代码。
- **通过范围**　11 组桌面交互含两次完整重启。另测 4 种宽度 × 3 档模拟像素密度 × 3 个工具，36 次切换及恢复均有效。两次同目录导出 PNG 各 1,000/1,000 区域有内容，原图未覆盖。音频、合成录音、视频进度拖动和打印预览取消结果见复验表。
- **性能与边界**　11 组对应的 13 次进程启动到交互 257～300 ms，中位 272 ms，12 次小于 300 ms。包含自动化开销和复用缓存，保留此前 365 ms 记录，冷启动红线未签收。ADR-010 01/04/07/10/15/16 自检，测试与文档范围，未改查看、数据、协议、依赖或发布产物。未验证真实设备权限、系统 DPI 切换、120 Hz、物理打印及长时内存趋势。

<a id="canvas-fix-1230"></a>
**无限画布修复与交互优化 · 2026-12-30（接续上方 12 月 29 日专项，待人工验收）**

基于 [53baf5c](https://github.com/zgy520/omniview/commit/53baf5c) 的反例，按[人工复验表](manual-qa.md#canvas-fix-1230)核对。上方记录为历史结果。**更正导出结论**，原两次“成功”只证明生成了文件，无法追溯两份内容。留存样本 12,876×4,970 的背景透明，按 1,000 个块位置抽样均无内容，不能计为内容通过。

| 范围 | 处理与验证 |
| --- | --- |
| 媒体焦点与撤销 | 下拉框和原生音视频控件自行处理方向键及剪贴板操作。静音 WAV 选中后 ↓ 从 1× 到 1.25×，Y 保持 224，未变脏。撤销仍回到插入前，重做后画布的 8/24 px 微调有效。 |
| 工具与视野 | 查找展开时下移单选和多选样式栏，按画布可用宽度和录音状态错开小地图、底部工具。1280、1024、900、720 × 640 下滚到可见位置实点填充、连线、插入空间，再点恢复。含音频的独立探针从 3/13 到 13/13。当前工具增加轮廓，V/H/C 有无障碍快捷键提示。 |
| 缩放与命中 | 菜单向上展开，显示 Shift+1 适配整页，有选区才显示 Shift+2 适配选区。复用原命令，验证菜单和键盘均能居中。50%、100%、200% 下命中四个 16 px 连接点及八个手柄。50% 右边框拖 16 px 加宽 32，右中点拖出新便笺。反向缩放最多补偿 2 倍，低于 50% 仍会缩小以减少相邻热区重叠。 |
| 大图导出 | 默认绘制路径追加压测 0/4，三次到绘制后无编码结果，一次浏览器断开。仅导出画布请求偏向 CPU 读回，原像素上限不变。克隆完成便恢复视口裁剪，避免并发导出，编码结束释放缓冲。五段耗时只保留本地最近值，不含内容或文件名。解码实际 PNG 后逐块抽样，另用系统解码器从原尺寸复核。 |

**实测**　Chrome + Rust 桥 52/52，涉及 72 个清单项的部分证据，另补测选区快捷键和 50% 实拖通过。1,000 块、200 条边深色页连续四次 1,604 / 1,407 / 1,454 / 1,361 ms，每次 1,000 个区域均检出内容。整批另一次 1,206 ms，场景准备、解码、绘制、编码、保存约 315 / 135 / 168 / 297 / 212 ms。保存包含模拟桥解码与抽样，不能当作磁盘写入耗时。90 次平移帧间隔 P95 16.9 ms，2,000 段首键事件 18.3 ms，未计后续绘制。

**Windows 复验**　隔离 Release（`target/canvas-fix-53baf5c/release`，独立标识 `com.omniview.canvas53.qa`），WebView2 159.0.4402.78。四档模拟视口的 12 个工具中心均命中自身，1024 宽小地图打开时可激活连线。倍速 1× → 1.25× → 2×，Y 保持 184，重启后第 3 秒标记仍能播放。同一千块页分别导出到两个新目录，含自动选择目录约 1,559 / 1,234 ms，写入调用 51.7 / 51.1 ms。两份均为 3,735,755 B，12,876×4,970，系统解码后各 1,000 个区域有内容，未逐字或逐边比对。首次 QA 启动到交互记录 365 ms，后续 278 / 280 / 292 ms，含自动化开销，首次超过 300 ms，不能据此签收冷启动。编译中间文件已按规则清理，保留程序与资源。测试证据在本机 `tests/.generated/canvas-fix-53baf5c/`。

**检查**　最终 7 条缩放、连接、导出等定向回归通过。Vitest 17 文件 265/265（单工作线程，jsdom 的 canvas 与 i18n 初始化警告仍在），TypeScript 及架构与国际化检查通过。首次并行运行 Rust 和类型检查时 Windows 提交内存不足（1455），改为单任务编译和串行检查后通过。使用独立 QA 前端输出目录，重试时存在前次生成的分块，验证版可执行文件大小不作为发布体积基线。未跑全仓回归，人工 QA 状态不变。

**边界**　ADR-010 01/04/07/10/15/16。修改限按需加载的桌面画布、测试与文档，保存仍由原笔记模块和宿主处理。无纯查看路径、IPC、存储格式、依赖或发布配置变更。与上轮独立 QA 的 dist-next 对照，NotesCanvasWorkspace 分块 311,531 → 313,129 B，gzip 87,227 → 87,951 B。两版并非同一提交，差额仅供参考。未测安装包、120 Hz、真实录音及系统打印，未合并或发布。

<a id="oss-review"></a>
**2026-12-28 · 独立分支开源对照复核（D1～D8 已修复，定向自测通过，待 Windows 人工 QA）** · [最小样例](opensource-comparison.md#defects)，修复与自测见 [P2-41](#phase2-oss-defects)。剪切部分失败、旧任务清理新剪贴板和复制后修改时间变化（R1～R3）已在 [P2-42](#phase2-oss-transfer) 修复，R6、R8 见 [P2-43](#phase2-oss-paste)，R4、R5 见 [P2-44](#phase2-oss-scan)。R7、R9 仍为[待验证风险](opensource-comparison.md#risks)；[性能数据](opensource-comparison.md#measurements)仅含合成样例及推算。风险项未做 [Windows 复核](manual-qa.md#oss-review)，不因此启动新工作包。

- **分支**：`feat/phase2-lightweight-edit`。工作包与自测见[第 12 节](#phase2-integration-review)，新需求、优先级与验收结论在本表维护。
- **范围隔离**：本文独立于 [phase1-roadmap.md](phase1-roadmap.md)（Phase 1 只读查看器排期与验收仍以 Phase 1 总表为准）。**在各工作包通过 [工程契约 §8](../AGENTS.md#workflow) 的 Gate 1 审批前，不启动对应实现代码、不新增依赖、不执行数据库迁移。**
- **配套 ADR 草案**：
  - [ADR-023 · 文件管理写操作与资源变更事件](adr/023-file-management-write-ops-and-mutation-events.md)
  - [ADR-024 · 轻量级编辑领域、原子写回与冲突恢复](adr/024-lightweight-editing-domain-and-atomic-save.md)
  - [ADR-025 · 自由记事无限画布、双层存储与工作台深度集成](adr/025-infinite-canvas-notes-and-workspace-integration.md)

---

## 1. 总体定位、范围与不做事项

Phase 2 将 OmniView 从「极速多格式只读查看器」演进为「**本地优先的一体化个人信息工作台**」，围绕**三个独立成器、组合倍增的业务支柱**推进：

1. **文件管理系统**（在既有 Explorer 只读能力与 [resource-explorer.md §4.4](resource-explorer.md#reserve) 预留约束上升级写能力）：
   - 文件/模板新建、文件夹创建、内联重命名、同/跨目录及跨卷移动与复制、回收站安全删除、永久删除二次确认、链接防误删、直接触发编辑。
2. **轻量级编辑**（`crates/omniview-editor-text`）：
   - 纯文本（`.txt`/`.log`）、代码文件、配置文件与结构化文本（`.json`/`.yaml`/`.yml`/`.toml`/`.ini`/`.xml`/`.env`/`.csv`/`.tsv`）、Markdown（`.md`/`.markdown`）。
3. **特有编辑器 —— 无限画布 / 自由记事**（`crates/omniview-notes`，类 OneNote 体验 + 深度工作台集成）：
   - **笔记本（Notebook）→ 分区（Section）→ 无限画布页面（Page）**，支持文字容器、图片、外部链接、文档锚点引用卡片、块间连线（Edge）、音频（播放/时间戳/可选录音）、视频（流式播放/时间戳/大文件双模式）与本地文件挂件。

### 明确不做事项（Non-Goals）

- **不包含 Office 系列编辑**：DOCX / XLSX / XLSM / XLSB / XLS / ODS / PPTX 继续维持只读查看，修改交给外部专业软件。
- **不做完整 IDE**：不做 LSP、语言服务器、编译器、调试器、Git 客户端或跨项目语义重构。
- **不改写 PDF 正文或重打包 EPUB**：PDF 与 EPUB 继续维持只读阅读与摘录引用来源角色。
- **不打包 FFmpeg / mpv / LibreOffice / 本地 LLM 权重**：严格守住 Windows 核心安装包 `< 15 MB` 硬红线；不受 WebView2 原生解码支持的视频格式诚实降级为外部打开卡片，为未来按需插件预留接口。
- **不提前实现 Phase 3/4 网络同步与 AI RAG**：仅在新 SQLite 表中按规则预留 `UUID v7`、`device_id`、`hlc_ts`、`deleted_at_hlc`、`schema_version` 列，不编写同步传输、FTS5 全库索引或向量检索代码。
- **不做专业自动布局图引擎**：思维导图/流程图/UML 等专业规则与布局留给未来画布插件（[ADR-010](adr/010-long-term-architecture.md) 原则 13），但 Phase 2 须预留未知块保护（原则 14）。

### 三支柱独立与协同关系

```mermaid
flowchart TB
    WS["统一工作区 & 领域事件总线 (ADR-008 / ADR-011)\n统一标签 · 双栏分屏 · 多窗口 · 命令面板 · 跨组件拖拽 · ResourceMutated"]

    FM["支柱 1：文件管理系统\n(Explorer 写能力 · VfsFileOps)\n新建文件/文件夹 · 重命名 · 移动/复制\n回收站安全删除 · 批量操作 · 编辑入口"]
    ED["支柱 2：轻量级编辑\n(crates/omniview-editor-text)\n文本/代码/配置/Markdown (不含 Office)\n只读↔编辑 · 原子写回 · OCC Diff · 崩溃恢复"]
    CV["支柱 3：自由记事 · 无限画布\n(crates/omniview-notes)\n类 OneNote 笔记本/分区/无限画布\n文字 · 图片 · 链接/连线 · 音频 · 视频"]
    VW["既有只读底座 + 平台能力\n五大查看器 (PDF/EPUB/图/文/Office) + Snapshot Studio"]

    WS --- FM
    WS --- ED
    WS --- CV
    WS --- VW

    FM <-->|"新建直编 · 改名/移动热重绑 URI · 同目录切换"| ED
    FM <-->|"拖入成块(托管/引用) · 改名/移动不断链 · 反定位目录"| CV
    ED <-->|"选区摘录双向回跳 · 画布块转存本地文件"| CV
    VW -->|"五大查看器锚点引用卡片 · 截图直插画布/直存目录"| CV
```

**独立可用承诺**：三大支柱在编译期彼此零直接依赖，用户仅使用任意单一模块均可完成完整工作流；仅在组装根 [omniview-wiring/src/lib.rs](../crates/omniview-wiring/src/lib.rs)、统一工作区视图路由与 `DomainEvent::ResourceMutated` 事件契约处完成低耦合协同。

---

## 2. 核心方向取舍（P2-00 草案基准）

| 序号 | 决策项 | 采用方向（草案） | 关键约束 |
| :--- | :--- | :--- | :--- |
| 1 | 文件删除策略 | `Delete` 默认移入**系统回收站**；`Shift+Delete` 或不支持回收站的卷经二次确认才永久删除 | 经 `PlatformHost::trash_delete` 调用原生能力；符号链接/Junction 只删链接本身，严禁递归删目标 |
| 2 | 三支柱推进顺序 | `P2-01 共同基建` → **`P2-02/03 文件管理`** → **`P2-04/05 轻量编辑`** → **`P2-06/07 无限画布`** → **`P2-08/09 深度集成与验收`** | 由文件入口到内容编辑再到画布整合，每一步都能直接联动前一步 |
| 3 | 轻量编辑默认打开方式 | **默认只读秒开 + `Ctrl+E`/按钮一键切入编辑**；新建文件或右键「以编辑模式打开」直接进入编辑 | 守住纯查看路径零退化与防误改；后续可提供偏好开关 |
| 4 | 编辑器前端依赖策略 | 按需懒加载 **CodeMirror 6 最小模块化裁剪**（语法包二次按扩展名懒加载）；**绝不引入 Monaco** | 新增依赖须在 `P2-04` Gate 1 提交 5 项依赖审批报告与实测体积 |
| 5 | 无限画布存储形态 | **类 OneNote 托管库**（SQLite `V007` 存结构元数据 + 外部 `blake3` CAS 目录存受管附件）+ 大音视频「托管/仅引用」双模式 | 附件绝不写入 SQLite BLOB；提供 `.ovnote` 与 Markdown+附件开放导出防锁定 |
| 6 | 画布文字块编辑形态 | **轻量富文本 / 所见即所得 Markdown 块**（双击即写，支持标题、列表、待办、粗斜体、高亮、代码块） | 非聚焦态极简静态渲染，按需激活编辑态 |
| 7 | 音频块录音能力 | 先完成本地音视频导入/拖拽 + HTTP 206 Range 流式播放 + `MediaTimestamp` 时间戳笔记；同阶段基于 WebView2 原生 `MediaRecorder` 提供**零依赖一键录音** | 首次点击需显式请求麦克风权限；不打包外部音频编码库 |

---

## 3. 分批工作包总表（`P2-00` ~ `P2-09`）

| 批次 | 编号 | 优先级 / 规模 | 状态 | 目标与交付物 | 对应 ADR | 前置 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 0 · 规划与契约 | `P2-00` | P0 / 小 | 已完成（2026-12-25，用户确认进入 P2-01） | 落盘本规划总表与三份 ADR 草案（`ADR-023`、`ADR-024`、`ADR-025`），锁定职责边界、依赖预算与验收口径 | ADR-023 / 024 / 025 | — |
| 0 · 共同地基 | `P2-01` | P0 / 中 | 自测通过，待 Windows 实机 QA | 落地 `VfsWriter::write_atomic`、`VfsFileOps`、`PlatformHost::trash_delete`、`DomainEvent::ResourceMutated` / `EngineEvent::ResourceMutated`、`StoragePort::relocate_device_bindings`；扩展工作区非文件视图类型（`editor_draft` / `canvas_page`）与按 `viewId` 寻址的脏状态关闭/退出拦截；补强 `check_architecture.py` 依赖与懒加载护栏。零新增依赖、零迁移（维持 `V006`）。实测：Rust 269 项通过/4 忽略、Vitest 定向 50 项通过、Python 33 项通过、双端 IPC 8+4、`clippy -D warnings`/`fmt`/`typecheck`/`check_architecture.py` 全绿；真实回收站与安装包增量待 Windows 实机 QA | ADR-023 / 024 / 025 | `P2-00` |
| 1 · 文件管理 | `P2-02` | P0 / 中 | 自测通过，待 Windows 实机 QA | **Explorer 基础文件管理**：新建文件/常用模板（空白/Markdown/JSON/YAML）、新建文件夹、智能选中主干弹层重命名（含改后缀提示）、回收站安全删除（不支持回收站时绝不静默永久删除，转二次确认）、永久删除二次确认（链接/Junction 警示）、`F2`/`Delete`/`Shift+Delete` 作用域保护、批量部分失败提示与预留 `edit` 槽位（`isLightweightEditableExt` 严格排除 Office）。同步补齐 7 语种 33 条词条，零新增依赖、零迁移。实测：`omniview-engine` 83/0、`omniview-desktop` 106/0（4 忽略）、`clippy -D warnings`/`fmt`/双端 IPC 8+4/`typecheck`/架构与 7 语种检查/Python 33 项及 Explorer Vitest 4 文件 **121 项通过**；真实回收站行为与手感待 Windows 实机 QA | ADR-023 | `P2-01` |
| 1 · 文件管理 | `P2-03` | P1 / 大 | 自测通过，待 Windows 实机 QA | **移动、复制、冲突处理与工作区热重绑**：新增 `fs_transfer`（`move`/`copy`/`ask`/`skip`/`auto_rename`/`overwrite`）与节流 `EngineEvent::FileOpProgress`；应用内剪切板（`Ctrl+X/C/V`、剪切淡化、右键剪切/复制/粘贴到文件夹/空白粘贴）、同/跨目录/面包屑/侧栏树/双栏拖拽移复（默认移动、`Ctrl+拖拽` 复制、循环拦截）；三选一冲突弹窗（含「对后续冲突应用相同操作」）；可取消进度条与部分失败提示（位于 `.ov-explorer-toolbar` 外）；`record_resource_mutation` 热重绑活跃 `OpenDocSession.uri` 与 `baseline.handle`（释放锁后再 `open_read`），前端 `appStore.applyResourceMutation` 热重绑标签/目录/`pinnedUris`/`docSources`/`recentFiles`/`closedTabs`，`deleted` 不强制关闭标签而是经 `ExternalChangeBanner` 提示 `missing`。同步补齐 7 语种 17 条词条，零新增依赖、零迁移。实测：`omniview-core` 31/0、`omniview-vfs` 18/0、`omniview-storage` 33/0、`omniview-engine` 85/0、`omniview-desktop` 106/0（4 忽略）、`clippy -D warnings`/`fmt`/双端 IPC 8+4/`typecheck`/架构与 7 语种检查/Python 33 项及定向 Vitest 6 文件 **143 项通过**（含新增 `explorerTransferAndRebind` 9 项）；跨盘大文件移动取消、拖拽跨双栏与已打开 PDF 改名/删除手感待 Windows 实机 QA | ADR-023 | `P2-02` |
| 2 · 轻量编辑 | `P2-04` | P0 / 大 | 自测通过，待 Windows 实机 QA | **轻量编辑内核与基础闭环**：新增独立无头 crate `crates/omniview-editor-text`（零依赖 `omniview-viewer-text`/`omniview-vfs`/平台 crate），经 `omniview-core` `EditorFsPort`/`TextEditorPort` 与 `omniview-wiring` 注入引擎；支持 UTF-8/UTF-8 BOM/GB18030/UTF-16LE/BE 与 LF/CRLF/CR 保真、16 MiB 编辑上限、`VfsWriter::write_atomic` 原子写回、保存前 OCC 冲突检测与有界行级 Diff（含另存为/强制覆盖）、独立 `recovery/*.wal` 崩溃恢复日志（启动首帧 1.5s 后异步扫描提示）及 `ResourceMutated` 热重绑/删除抢救。前端按审批仅引入 5 个 CodeMirror 6 核心包（`vendor-codemirror-*.js` 独立懒加载分块实测 **319.28 kB raw / 103.53 kB gzip**，视图分块 **12.37 kB raw / 3.97 kB gzip**，首屏与只读查看器零静态引入），打通 `TextViewer` 工具栏/`Ctrl+E`、`Ctrl+N` 新建草稿与 Explorer 右键「编辑」（严格排除 Office/PDF/EPUB/二进制），接入统一脏关闭弹窗与 7 语种 31 条词条，零新增 Rust crate、零迁移。实测：`omniview-core` 31/0、`omniview-editor-text` 5/0、`omniview-vfs` 18/0、`omniview-storage` 33/0、`omniview-engine` 86/0、`omniview-wiring` lib 1/0（`engine_integration` 缺 `tests/.generated` 样本故 13/8/16 ignored）、`omniview-desktop` 106/0（4 ignored）、`clippy -D warnings`/`fmt`/双端 IPC 8+4/`typecheck`/`vite build`/定向 Vitest 5 文件 **33/33**/架构与 7 语种检查 0 违规/Python 33 项全绿；真实 GB18030/CRLF 保存、冲突恢复、强杀进程恢复与 CJK IME 手感待 Windows 实机 QA | ADR-024 | `P2-01` |
| 2 · 轻量编辑 | `P2-05` | P1 / 中 | 自测通过，待 Windows 实机 QA | **代码、配置与 Markdown 增强**：前端按审批仅引入 10 个 `@codemirror/lang-*` 语言包并二次按扩展名懒加载为独立 `cm-lang-*` 分块（`json` 2.40 kB / `yaml` 13.31 kB / `xml` 14.87 kB / `css` 28.24 kB / `html` 28.85 kB / `sql` 32.30 kB / `python` 44.56 kB / `markdown` 45.58 kB / `rust` 83.68 kB / `javascript` 87.10 kB raw；`vendor-codemirror` 369.05 kB raw / 119.94 kB gzip，`LightweightTextEditor` 22.91 kB raw / 7.02 kB gzip，`index` 9.29 kB 不变；首屏与只读查看器零静态引入），支持语法高亮（映射 `--ov-syn-*` 主题变量）、折叠、括号匹配、多光标、`Ctrl+/` 行注释与 `Ctrl+D` 选下一处；Rust 侧复用既有 `pulldown-cmark` + `ammonia` + `math-core` + `roxmltree`（**零新增 Rust crate、零迁移**）提供 JSON/YAML/XML/TOML/INI 轻量结构诊断（点击跳转 `line:col`）、JSON 格式化/压缩、Markdown 实时分屏预览（`data-source-line` 同步滚动与 XSS 清洗）及原生二进制 `Uint8Array` 粘贴图片落盘（零 JSON Base64，PNG/JPEG/GIF/WebP 魔数校验与 10 MiB 上限，原子写入 `assets/` 相对路径）。同步补齐 7 语种 11 条词条（`editor.*` 共 42 键）。实测：`omniview-core` 31/0、`omniview-editor-text` 8/0、`omniview-vfs` 18/0、`omniview-storage` 33/0、`omniview-engine` 86/0、`omniview-wiring --lib` 1/0、`omniview-desktop` 106/0（4 ignored）、`fmt`/`clippy -D warnings`/双端 IPC 8+4/`typecheck`/`vite build`/Vitest 5 文件 **29/29**（含 `editorEnhancements` 3/3）、架构与 7 语种检查 0 违规、Python 33/33 全绿；多主题高亮观感、Markdown 分屏长文滚动与真实剪贴板截图粘贴待 Windows 实机 QA | ADR-024 | `P2-04` |
| 3 · 无限画布 | `P2-06` | P0 / 大 | 自测通过，待 Windows 实机 QA | **自由记事内核与无限画布引擎**：新增独立无头 crate `crates/omniview-notes`（零依赖 `rusqlite`/`omniview-vfs`/兄弟领域/平台 crate），新增只增不改迁移 `V007__notes_canvas.sql`（6 张 UUID v7 + HLC 墓碑表，零媒体 BLOB，`LATEST_SCHEMA_VERSION = 7`）与 `omniview-storage` `NotesStoragePort`；外部 `blake3` CAS 目录（`notes_assets/<2hex>/<hash>.<ext>`，去重/原子写/引用计数）+ `omniview-asset://notes/<page_id>/att/<att_id>` **HTTP 206 Byte-Range / 416** 零拷贝流式读取 + 原生二进制 `notes_ingest_attachment`（零 JSON Base64）；前端**零新增 npm 依赖**自研三层混合渲染画布引擎（视口 `<canvas>` 网格/框选/吸附 + SVG 贝塞尔连线层 + `translate3d/scale` 512px 空间网格裁剪 DOM 容器），含笔记本/分区/页面树、100 步 Undo/Redo、600 ms 防抖保存、`dirtyGuardRegistry` 脏拦截及未知块 `block_type`/`schema_version`/`payload_json` 无损保留降级卡；经 `canvas_page` / `note://`、`Ctrl+Shift+N` 与首页入口懒加载接入（`NotesCanvasWorkspace-*.js` **31.37 kB raw / 9.52 kB gzip**，`index` 9.29 kB / `TextViewer` 441.10 kB 不变，首屏零静态导入），补齐 7 语种 28 条 `notes.*` 词条，**零新增 Rust crate、零新增 npm 依赖**。实测：Rust **288/0（4 ignored）**（`core` 31 / `editor-text` 8 / `engine` 86 / `notes` 3 / `storage` 34 / `vfs` 18 / `wiring --lib` 1 / `desktop` 107）、`fmt`/`clippy -D warnings`/双端 IPC 8+4/`typecheck`/`vite build`/Vitest 4 文件 **15/15**（含 `notesCanvas` 3/3）/架构与 7 语种检查 0 违规/Python 33/33 全绿；真实千级块 60/120 fps 手感、音视频 206 拖动与 CJK IME 待 Windows 实机 QA | ADR-025 | `P2-01` |
| 3 · 无限画布 | `P2-07` | P0 / 大 | 自测通过，待 Windows 实机 QA | **画布全媒体基础记录块**：落地 6 大类记录块 + 连线增强（全部**零新增 Rust crate、零新增 npm 依赖、零迁移**维持 `V007`）：纯 React 安全渲染富文本/Markdown 块（零 `dangerouslySetInnerHTML`，支持标题/粗斜体/高亮/代码块/底色与可点击待办清单）、图片块（粘贴原生 `Uint8Array` / 拖放 / 导入，90° 旋转、题注与全屏灯箱）、网页链接卡片（`http/https` 安全校验、零静默外联抓取）、连线曲线样式（曲线/直线/折线）与标签编辑、音频块（HTTP 206 流式、`0.75x–2x` 倍速、`MediaTimestamp` 时间戳笔记 + 原生 `MediaRecorder` 一键录音与拒权提示）、视频块（默认静态封面不挂载 `<video>`，点击播放、隐藏/离屏卸载解码器、不支持编码降级为「默认程序打开」）、> 25 MiB 音视频「托管副本 / 本地引用」选择弹窗与本地文件挂件（双击经 `onOpenUri` 打开）；后端新增 `notes_probe_file_uri` / `notes_ingest_file_uri`（Rust 侧直读入 `blake3` CAS 上限 64 MiB，大视频零复制引用）。补齐 7 语种 `notes.*`（共 61 键），懒加载分块 `NotesCanvasWorkspace-*.js` 实测 **65.29 kB raw / 17.70 kB gzip**（`index` 9.29 kB / `TextViewer` 441.10 kB 不变，首屏零静态导入）。实测：Rust **289/0（4 ignored）**（`notes` 4/0）、`fmt`/`clippy -D warnings`/双端 IPC 8+4/`typecheck`/`vite build`/Vitest 5 文件 **17/17**（含 `notesMediaBlocks` 2/2）/架构与 7 语种检查 0 违规/Python 33/33 全绿；真实麦克风录音、206 视频拖动与专有编码降级待 Windows 实机 QA | ADR-025 | `P2-06` |
| 4 · 深度融合 | `P2-08` | P0 / 大 | 自测通过，待 Windows 实机 QA | **三驾马车深度集成闭环**：新增零静态重依赖跨组件桥接 `services/notesBridge.ts`（跨窗口 `notes-page-changed` 广播与当前活动画布/目录追踪）；打通 Explorer 拖入画布（托管/引用）、`NotesStoragePort::relocate_uris` + `NotesPort::on_resource_mutated` 在应用内改名/移动时事务级自动更新 `canvas_attachments.local_uri`、`canvas_blocks.source_uri` 与 `payload_json` URI 字段不断链（删除时标记 `sourceMissing` 保留摘录不丢失）、画布 `file`/`doc_ref` 反向在 Explorer 定位/查看/直接轻编辑（严格经 `isLightweightEditableExt` 排除 Office）、轻量编辑器「摘录到画布」生成 `doc_ref` 卡片并双向回跳、画布文字块「转存文件」写入本地并联动 `ResourceMutated`、Snapshot Studio 右键菜单新增「发送到画布」（`send_to_canvas`，保持 `TOOLBAR_LAYOUT` 不变）与 `snapshot_save_to_dir_uri` 原生二进制直存目录（零 JSON Base64）、`CommandPalette` (`Ctrl+K`) 懒聚合笔记本/分区/页面与 `Ctrl+N`/`Ctrl+Shift+N` 新建命令，同步补齐 7 语种词条（`notes` 68 键 / `editor` 44 键），**零新增 Rust crate、零新增 npm 依赖、零迁移（维持 `V007`）**。懒加载分块实测：`NotesCanvasWorkspace` **70.33 kB raw / 18.83 kB gzip**、`LightweightTextEditor` **23.82 kB raw / 7.30 kB gzip**、`notesBridge` **41.20 kB raw / 13.14 kB gzip**，`index` **9.29 kB** / `TextViewer` **441.10 kB** 不变，首屏与只读查看器 0 静态重导入。实测：Rust **290/0（4 ignored）**、Vitest 6 文件 **40/40**（含新增 `phase2Integration` 2/2 与更新 `snapshotStudio` 26/26）、`fmt`/`clippy -D warnings`/双端 IPC 8+4/`typecheck`/`vite build`/架构与 7 语种检查 **0 违规**、Python **33/33** 全绿；真实跨窗口同步、截图直插/直存与拖拽手感待 Windows 实机 QA | ADR-023 / 024 / 025 | `P2-03`, `P2-05`, `P2-07` |
| 4 · 验收收口 | `P2-09` | P0 / 中 | 自测通过，待 Windows 实机 QA | **开放导出、性能/内存压测与红线验收**：新增无头导出器 `crates/omniview-notes/src/export.rs`（复用既有 `zip` crate，**零新增 Rust crate、零新增 npm 依赖、零迁移维持 `V007`**）支持 **`.ovnote` 单包归档**（`manifest.json` + 无损 `pages/*.json` + 受管附件 `assets/*`、`linked` 外部大文件仅记清单不误复制，含 `verify_ovnote_bytes` 完整性校验）与 **Markdown + 附件目录导出**（空间阅读序、6 类块、`MediaTimestamp`、连线摘要、未知块 `fallback_text` + JSON 保留、Windows 非法字符与保留设备名净化）；`NotesCasPort::ensure_dir` 经 `VfsFileOps::create_dir` 实现，`omniview-engine` 导出后发射 `ResourceMutated(Created)`；画布工具栏新增导出按钮并同步 7 语种词条（`notes` 72 键）；新增 `canvasPerformance.test.tsx`（**1,000 混合块 + 200 连线**空间索引查询与视口 DOM 裁剪上限验证、`<video>` 默认零挂载与卸载回归）、Rust 1,000 块往返压测及 `clearing_history_does_not_delete_notes_or_attachments`（ADR-010 #11 隔离守护）；`tests/scripts/check_fitness.py` 补齐 **12 MB 黄线告警**与 `src-tauri/resources/pdfium.dll` 回退。**全栈 E2E 补强与缺陷修复**：新增无 mock 真实磁盘 `crates/omniview-wiring/tests/phase2_e2e.rs` 与前端有状态 `phase2FullE2E.test.tsx`，实测捕获并修复 7 项真实缺陷/体验问题——① **`cas::ingest_managed` 缺失 `notes_assets/<2hex>/` 分片目录 `ensure_dir`（真机 P0 写盘失败）**；② 画布切页前未 `flushSave` 防抖丢改、`onPageTitleChange` 触发双重载闪烁；③ 侧栏改页标题与外部 `doc_ref`/截图插入误重置视口与 Undo 栈；④ 画布 `Escape` 级联退出与 `Ctrl+0/+/-` 缩放快捷键；⑤ `Ctrl+N` 新建草稿保存后无缝切回只读查看器；⑥ 编辑器纯光标移动跳过全量 UTF-8 重编码 + 已打开编辑器支持 `jumpLineRequest` 行号跳转；⑦ 同步 `layoutGuard.test.tsx` 德语截图菜单第 5 项断言。懒加载分块实测：`NotesCanvasWorkspace` **73.90 kB raw / 19.63 kB gzip**、`LightweightTextEditor` **24.13 kB raw / 7.37 kB gzip**、`notesBridge` **41.56 kB raw / 13.22 kB gzip**、`vendor-codemirror` **369.05 kB raw / 119.94 kB gzip**，`index` **9.29 kB** / `TextViewer` **441.10 kB** 不变，首屏与只读查看器 **0 静态重导入**。实测：Rust **295/0（4 ignored，含 `phase2_e2e` 1/1）**、Vitest 18 文件 **311/311**（含 `layoutGuard` 60/60、`layoutInvariants`、`userJourneyE2E`、`commandPalette`、五大只读查看器与千级块压测）、`fmt`/`clippy -D warnings`/双端 IPC 8+4/`typecheck`/`vite build`/架构与 7 语种检查 **0 违规**、Python **33/33**。Windows Release 实测（`cargo build --release` + `check_fitness.py`，前序同基线）：`omniview-desktop.exe` **19.72 MB raw / 5.38 MB LZMA**、`pdfium.dll` **7.50 MB raw / 2.91 MB LZMA**、组合 LZMA **8.29 MB**（远低于 12 MB 黄线 / 15 MB 红线）。完整 NSIS 安装包、空载 RSS `< 70 MB`、冷启动与千级块真机 60/120 fps 待 Windows 实机 QA 集中验收 | ADR-023 / 024 / 025 | `P2-08` |

| 4 · 深度整改 | `G–J` | P0 / 大 | 自测通过，待 Windows 实机 QA | **全栈审查整改与收口（2026-12-26）**：① **Package G (`9537606`)** 跨页块写入校验、CAS GC MIME 别名与子目录保护、重载/退出编辑态同步守卫、WAL 基线 OCC 持久化与窗口销毁清理、OS 文件拖入画布。② **Package H (`0fa0bf0`)** UI-11/10/09 统一菜单（编辑器/Markdown 预览/画布/侧栏树/Explorer）、CodeMirror 6 i18n 与 `--ov-*` 主题、`editor.prefs`/`notes.prefs` 设置分类、硬编码兜底清理。③ **Package I (`9e81380`)** `DocumentContentSaved`/`NotesTreeChanged` 跨窗/双开同步、编辑态拆窗按 `viewId` 重解析、多窗口退出协调（`PENDING_QUIT_WINDOWS` + `window_request_quit`/`window_report_quit_ready`）、TextViewer 1-based 行号与 EPUB `spine_index` 回跳对齐、Snapshot Studio `save_to_dir`（自动重命名）与跨窗 toast、Explorer 跨窗剪贴板与分屏支持。④ **Package J** `domain_invoke` 取消透传与内层 `requestId` 窗口校验、VFS 跨协议流式拷贝与 Windows 大小写敏感检查、`fs_io` 舱壁与 `trash.rs` `NukeOnDelete` 预检、画布附件跨页 IDOR 校验 + 魔数/SVG 安全校验、只增不改 `V008__notes_sync_hygiene.sql`（含 V006→V007→V008 升级测试）、`.ovnote` 临时文件流式导出 + 有界无损导入（`notes_import_ovnote`）、Markdown 导出转义与大小写去重、编辑器 UTF-16/数学公式行号/SVG-input 过滤/粘贴图片唯一后缀/目录编码修复、`CanvasToolbar`/`CanvasEdgeLayer` 模块拆分与文档同步。 | ADR-023 / 024 / 025 | `P2-09` |
| 4 · 体验打磨 | `P2-16` | P0 / 中 | 自测通过，待 Windows 实机 QA | **OneNote 式自由画布交互重构（2026-12-26）**：零新增依赖、零迁移、零 IPC 变更。空白处单击即打字（未输入自动静默回收，不留空框/不污染 Undo/不触发保存），拖动 ≥ 6px 仍触发框选；点击落点精准承接 `Ctrl+V` 贴图/链接/文字与工具栏插入（空块点击粘贴转为独立图片块；非空文字块编辑中贴图内联嵌入同一容器）；纯 JS 字节头尺寸探测（PNG/GIF/BMP/WebP/JPEG）按真实宽高比自动定尺寸（`≤ 480×420`），图片默认等比缩放（`Shift` 自由拉伸）、无灰边、未选中且无题注时隐藏空题注栏；文字容器默认静默融入纸面、单击即编辑（拖 > 4px 移动）、顶部拖拽手柄 + 右侧调宽手柄 + 自动撑高 + 悬浮格式栏（近顶自动下翻）；画布顶栏新增页面内联标题编辑、右键「粘贴到此处」并收敛连线圆点噪音；同步 7 语种词条。 | ADR-025 | `G–J` |
| 4 · UI 重构 | `P2-17` | P0 / 大 | 自测通过，待 Windows 实机 QA | **无限画布彻底 UI 与真 WYSIWYG 重构（2026-12-26）**：结合 `digital-knowledge`（渐进披露/视觉层级/无闪烁直接操作）与 OneNote/Freeform/FigJam 设计重构，**零新增依赖、零迁移、零 IPC 变更**。① **真·WYSIWYG 编辑器**（自研零 `innerHTML` `wysiwygMarkdown.ts` + 受控 `contentEditable`）：行首 Markdown 实时转换（`#`/`##`/`###`/`-`/`1.`/`[]`/`>`/`---`）、CJK IME 守护、划选文字浮现 Mini Bubble Bar、`/` 斜杠快插菜单、内联图片粘贴（`![alt](ov-att://<id>)` + `attachment_ids` 同步 + Markdown/`.ovnote` 无损往返）、`Tab`/`Shift+Tab` 缩进（`pre-wrap` + `tab-size: 4`）与 1:1 排版；② **沉浸式画布壳**：极简顶栏（面包屑 + Undo/Redo + 上下文格式组）、底部居中毛玻璃悬浮创作坞（选择/抓手/文字/媒体/链接/录音/连线/插入空间）、右下角缩放 HUD + 可折叠 `<canvas>` 缩略小地图 Minimap、4 种纸张样式（纯白/点阵/横线/方格）；③ **OneNote 三段侧栏**（笔记本下拉切换 + 色标分区 + 带日期摘要页面卡）+ **固定左上角页头**（标题 + 日期固定于画布视口上方，不随平移/缩放与内容块漂移）+ **插入垂直空间推拉线** + **多选悬浮对齐条** + `DocRefBlock` 格式色条与统一 `rounded-xl` 卡片；同步 7 语种 25 项新词条。 | ADR-025 | `P2-16` |
| 4 · 细节打磨 | `P2-18` | P0 / 中 | 自测通过，待 Windows 实机 QA | **OneNote 深度对比与 11 项核心细节优化（2026-12-26）**：产出 10 维度 OneNote 对比审计记录并落地 11 项 P0/P1 体验修复，**零新增依赖、零迁移（维持 `V008`）、零 IPC 变更、零新词条硬编码**。① **编辑与粘贴**：`caretRangeFromPoint`/`caretPositionFromPoint` 点击落点精准定位光标；保留段内 `<br>` 软换行（忽略末尾哨兵）；待办/标题/引用结构化 `Enter` 续行与退出、行首 `Backspace` 平滑降级；`insertPlainTextAtCaret` 无损多行粘贴与首行裸节点贴图定位；扩展 `1、`、`【】 `、`- [ ] ` 触发与勾选后光标归还正文；② **链接与状态**：`wysiwygMarkdown` + 阅读态支持安全 `http(s)` 链接（严格过滤 `javascript:`），编辑态 `Ctrl/Cmd+Click` 外开；顶栏与气泡栏实时高亮 `ActiveTextFormats`，气泡栏近顶自动下翻；③ **容器与画布**：编辑/阅读态双向 `ResizeObserver` 自适应高度（`minHeight: 36`）、默认舒适宽 `460px` 与可见右侧调宽抓手；原生 `{ passive: false }` `wheel` 拦截（阻止 WebView2 原生缩放）与 `Shift+Wheel` 横移；`paperStyle` 持久化至 `notes.prefs`；标题 `Enter` 直入顶部正文或空页新建输入点；侧栏页面栏常驻 `notes-pages-add-btn`；④ **补充细节**：普通段落/裸文本行按 `Enter` 自动继承行首 `Tab`/空格缩进（仅含缩进空行再按 `Enter` 退回行首）、标题句中拆分、空列表项 `Enter` 退出与行首 `Backspace` 降级、代码块 `Enter` 缩进续行与末尾双回车退出、阅读态空行高度对齐 `1.65em`。 | ADR-025 | `P2-17` |
| 4 · 排版增强 | `P2-19` | P0 / 中 | 自测通过，待 Windows 实机 QA | **无限画布文字颜色（预设+自定义色盘）、字体与字号（2026-12-26）**：零新增依赖、零迁移（维持 `V008`）、零 IPC 变更、零 `innerHTML`。① **预设 8 色 + 自定义 `#RRGGBB` 色盘**：白名单 `<span data-ov-color="red\|orange\|amber\|green\|blue\|purple\|gray\|#rrggbb">` + 深浅主题自适应 CSS 变量（`--ov-tc-*`），新增零依赖 `ColorSpectrumPicker.tsx`（固定 `w-56` 单行 8 预设色点无重叠 + 2D SV 色盘 + 彩虹色相滑条 + 实时十六进制预览与恢复默认），修复 `.ov-btn-ghost` 覆盖 `flex-col` 导致 `A` 与下划线错位，支持拖拽实时无失焦原地预览、行内选区/嵌套粗斜体着色与严格 XSS 校验；② **字体与字号**：`TextBlockPayload` 扩展可选 `fontFamily`（黑体/宋体/楷体/等宽 4 套 CJK+西文字体栈）与 `fontSize`（`12–28px` 7 档），编辑/阅读态 1:1 渲染且标题改为 `em` 比例跟随缩放；③ **无失焦弹出面板**：顶栏与选区气泡栏新增字体/字号/文字颜色 Popover（`onMouseDown preventDefault` 不丢失选区），同步 7 语种 15 项新词条。 | ADR-025 | `P2-18` |
| 4 · 稳定性加固 | `P2-20` | P0 / 中 | 自测通过，待 Windows 实机 QA | **WYSIWYG 编辑器系统性加固（2026-12-26）**：集中排查并修复 9 项 Chromium/WebView2 DOM 与工具栏缺陷（零新增依赖、零迁移、零 IPC 变更）：① `convertActiveBlock` 保留颜色/粗体/链接等内联节点、支持 `todo`/`ul`/`ol` 双向开关、单条 `<li>` 转换自动拆分列表且首行裸 `#text` 原地替换不留残留符号；② `toggleInlineElement`（高亮/行内代码）改用块级安全包裹（不包 `<p>`、不吞尾 `<br>`、三击不跳行、取消不丢嵌套样式）；③ 行中 `/` 斜杠菜单保留前文；④ 选区气泡栏限宽与色板双行堆叠；⑤ 顶栏移除冗余 `title` 消除双重提示框；⑥ 兼容 Chromium `text-decoration-line` 序列化与活跃态识别。 | ADR-025 | `P2-19` |
| 4 · 对齐增强 | `P2-21` | P0 / 小 | 自测通过，待 Windows 实机 QA | **文本逐行对齐、编辑态撤销回退、列表/引用/分割线与多块对齐完善（2026-12-26）**：零新增依赖、零迁移（维持 `V008`）、零 IPC 变更。① **逐行水平对齐 + 容器垂直对齐**：水平对齐（左/中/右/两端对齐，支持 `Ctrl+Shift+L/E/R/J`）改为按光标所在行或选中多行生效（`<div data-ov-align="...">`，覆盖段落/标题/列表项/待办/内联图片），支持行级活跃态高亮、块类型转换保留对齐，垂直对齐（顶/垂直居中/底对齐）保持容器级；② **编辑态全量 Undo/Redo 与画布无缝衔接**：本地历史记录完整 `TextBlockPayload`（含对齐、字号、字体、背景色、垂直对齐与正文），顶栏撤销/重做按钮不失焦，空本地栈自动回退画布历史并丢弃空临时输入框；③ **常用块级格式入口**：顶栏补齐无序列表、有序编号、引用、分割线直达按钮与活跃态高亮，斜杠菜单新增 `1.` 有序编号项，新增 `Ctrl+Shift+7/8/9` 快捷键，支持多行选区一键转为统一列表/待办并双向开关、相邻同类型列表自动合并；④ **多块悬浮对齐条**：补齐右对齐、垂直居中、底对齐（完整覆盖 6 向对齐 + ≥3 块水平/垂直等距分布）；⑤ **前导空格修复**：补齐阅读态 `h1`/`h2`/`h3`/待办/列表 `whitespace-pre-wrap` 与单空格前缀剥离；同步 7 语种 6 项新词条。 | ADR-025 | `P2-20` |

<a id="canvas-custom-fill"></a>
### P2-19a · 无限画布文字块自定义底色（独立分支，2026-12-27，自测通过，待 Windows 人工 QA）

- 五个底色预设末尾新增彩虹按钮。色盘以当前底色为起点，可拖动调色或输入 `#RRGGBB`。文字块按 40% 不透明度填充，按钮显示所选原色。拖动期间只在编辑块预览，松开记一次撤销，取消拖动恢复原色；输入色码回车后恢复正文选区。七语文案已补齐。
- ADR-010 04、10、12、15：复用画布按需加载的 `ColorSpectrumPicker` 和本地编辑历史。`TextBlockPayload.bg` 兼容既有预设及六位十六进制色值，非法值回退默认；零新增依赖、IPC 或迁移。未测 Windows Release 包体与性能。
- 自测：`pnpm --dir apps/desktop exec vitest run --silent=true src/__tests__/canvasOneNoteUx.test.tsx src/__tests__/layoutGuard.test.tsx src/__tests__/notesCanvas.test.tsx src/__tests__/notesMediaBlocks.test.tsx src/__tests__/wysiwygMarkdown.test.ts` 109/109。`node tests/e2e/run.mjs phase2-canvas-custom-fill phase2-notes-canvas phase2-canvas-nested-lists` Chrome + Rust 3/3，含实际拖动、选区、撤销重做、切页重开、760×620 窄窗口和恢复默认。`pnpm --dir apps/desktop typecheck`、`python tests/scripts/check_architecture.py` 通过。[人工复核](manual-qa.md#canvas-custom-fill-qa)。

<a id="canvas-nested-lists"></a>
### P2-21a · 无限画布多级列表（独立分支，2026-12-27，自测通过，待 Windows 人工 QA）

- 修复在 `1. xx` 后插入新项再按 `Tab` 只加制表符、原第 2 项变第 3 项的问题。`Tab` 缩进到前项下，`Shift+Tab`、行首退格、空项回车逐级退出；支持同级多选、续号、撤销重做和嵌套粘贴。编号按 `1.` / `a.` / `i.`，无序列表按实心圆 / 空心圆 / 方块显示。
- ADR-010 04、10、12、15：画布文字块沿用 Markdown，标记前每级写四个空格，标记后原有空白按正文保留。编辑和阅读共用层级解析与原生列表排版，交互归画布懒加载模块。零新增依赖、IPC 或迁移，未测 Windows Release 包体和性能。
- `pnpm --dir apps/desktop exec vitest run --silent=true --reporter=dot src/__tests__/canvasOneNoteUx.test.tsx src/__tests__/richTextPaste.test.ts src/__tests__/wysiwygMarkdown.test.ts src/__tests__/layoutGuard.test.tsx src/__tests__/notesCanvas.test.tsx` 111/111。`node tests/e2e/run.mjs phase2-canvas-nested-lists phase2-notes-canvas phase2-canvas-conflict-and-tools` Chrome + Rust 3/3，读出实际编号、核对保存正文与切页重开。联测初轮按浏览器返回顺序误读标记，改为沿无障碍树按文档顺序核对。并行锚点改动期间类型检查和构建曾受阻，最终 `pnpm --dir apps/desktop typecheck`、浏览器构建、`python tests/scripts/check_architecture.py` 均通过。[人工复核](manual-qa.md#canvas-list-qa)。

<a id="merge-checklist"></a>
### 合并主线前必做清单（Merge-Time Checklist）

- [x] 将 `apps/desktop/src-tauri/tauri.conf.json` 中的 `"identifier": "com.omniview.phase2"` 恢复为 `"identifier": "com.omniview.desktop"`（恢复前确认 Windows `V006 → V007 → V008` 真机升级 QA 已通过并留有备份）。
- [x] 完成 [docs/manual-qa.md](manual-qa.md#phase2-package-d) 中 `P2-12` ~ `P2-15` 全部 Windows 实机 QA 勾选，尤其回收站、`Linked` 大视频 206 Range、多窗口退出与 `.ovnote` 往返。

**2026-12-30 正式标识切换**：用户确认 19/19 通过（含 P2-15:5）。确认进程退出后，已在本机独立备份正式 `data` 目录，含 `device.id`，7 个文件共 5,652,362 B，逐文件 SHA-256 一致。切换后 Tauri 配置与 `95c04efa` 完全一致；`cargo test --locked -p omniview-desktop --features ipc-contract --quiet` 120 通过、7 默认忽略。此次仅恢复桌面标识，不在构建时启动正式应用或改写正式库。开发资料仍隔离，后续 QA 构建须显式覆盖标识。

<a id="storage-upgrade-1229"></a>
**2026-12-29 · P2-15:5 数据库兼容核定（Windows 存储层通过，桌面升级待验）**

- 使用 SQLite 在线备份从只读连接取得含已提交 WAL 数据的 V006 快照。分别用 `v0.4.0`（`95c04efa`）和 `926a6480` 的 `StorageRepo::open` 打开独立副本。新版登记 V007、V008，原七张业务表的表定义与逐行字段值一致，原迁移记录保留。两版读取最近文件、有效书签、阅读位置与缩放、视图状态和偏好的结果一致。再次打开 V008 无数据变化、未重复备份。完整性及外键检查通过。
- 旧版拒绝 V008；将新版自动生成的 V006 备份恢复到独立空目录，用旧版读回与升级前一致。合成库在登记 V008 时注入错误，V007 和 V008 一起回滚；从含附件与来源引用的 V007 样本升级，两类本机绑定均正确补齐。`cargo test --offline --locked -p omniview-storage` 47/47。临时探针首次直接链接失败，改由 Cargo 构建；首轮超时，复用已构建的两版探针重跑通过。
- [迁移与自动备份](../crates/omniview-storage/src/db.rs)只覆盖数据库。正式切换前仍需退出含托盘在内的所有实例，独立备份完整数据目录（含 `device.id`）；回退先保留升级后的资料，不能将旧库与新版 WAL 混用。旧备份不含升级后新增内容。开发标识下的笔记不会自动合入主线。待 [Windows 桌面复核](manual-qa.md#phase2-package-ghij)。

---

## 4. ADR-010 架构护栏与 CI 适应度函数计划

### 适用原则映射

| 编号 | 原则 | Phase 2 落实要点 |
| :--- | :--- | :--- |
| 01 | 查看优先 | 只读查看快路径零改动；编辑器与画布 100% 懒加载，写 I/O 与目录操作走独立有界舱壁，不占满渲染线程池 |
| 02 | 本地优先 | 全部文件操作、编辑、画布存储与音视频回放离线可用，零强依赖云端账户 |
| 03 | 无头核心 | `omniview-editor-text`、`omniview-notes`、`VfsFileOps` 全为纯 Rust 无头模块，回收站等原生能力经 `PlatformHost` 注入 |
| 04 | 领域独立 | `viewer-*`、`editor-text`、`notes`、`engine::explorer` 编译期互不依赖，跨域仅经稳定契约与 `omniview-wiring` 组装 |
| 05 | 读写分离 | 编辑器工作副本、撤销栈与恢复日志归 `omniview-editor-text`，不塞入 `omniview-viewer-text` |
| 07 | 统一工作区 | `document` / `directory` / `editor_draft` / `canvas_page` 统一按 `view_id` 接入标签栏、双栏、多窗口与 [ADR-011](adr/011-shortcuts-and-command-scope.md) 命令作用域 |
| 08 | 身份分离 | 严格区分 `ResourceUri`、`file_id`、`canonical_key`、`doc_id`、`view_id`、`note_page_id`、`draft_id` 与运行时版本基线 |
| 09 | 统一定位 | 画布跨格式引用卡片复用 `AnchorCoordinate`（含 `MediaTimestamp`），回跳不依赖 DOM 或可见行号 |
| 10 | 数据唯一归属 | 外部文件权威在磁盘；恢复草稿在 `recovery/`；画布结构在 SQLite，受管媒体在 CAS 目录 |
| 11 | 源数据与索引分离 | 缩略图、语法缓存、空间索引可重建；用户笔记、受管附件、未保存草稿绝不按缓存回收 |
| 12 | 核心精简 | 严控依赖预算与 Release 包体 `< 15 MB`（`12 MB` 黄线告警） |
| 13 | 插件优先扩展 | 思维导图/流程图、专业音视频解码（`mpv`）、高保真 Office 等不内置，留给按需扩展 |
| 14 | 宿主掌握数据 | 画布提供开放导出（`.ovnote` / Markdown+附件）；未知块保留 `block_type`、`schema_version` 与原始 `payload_json` |
| 15 | 按需加载 | 未进入编辑或画布不初始化对应内存、线程、语言语法包或解码器 |
| 16 | 统一资源预算 | 离屏/切标签即卸载 `<video>` 解码器，接入 `MemoryPressure` 分级回收 |
| 17 | 隐私与授权 | 外部链接卡片零静默外联抓取；录音须用户显式点击授权；日志不记录正文/裸路径 |
| 18 | 渐进演进 | 不提前实现 Phase 3/4 同步传输、向量检索或空协议 |

### `tests/scripts/check_architecture.py` 扩展计划（随 `P2-01` 起逐步启用）

1. **crate 边界护栏**：禁止 `omniview-engine` 依赖 `omniview-editor-*` / `omniview-notes`；禁止 `viewer-*`、`editor-*`、`notes` 彼此横向依赖或直接依赖 `omniview-vfs` 具体实现；禁止 `omniview-desktop` 直接绕过 `omniview-wiring` 依赖业务 crate。
2. **前端首屏懒加载护栏**：禁止 `App.tsx`、`main.tsx`、`components/TextViewer.tsx` 静态导入 CodeMirror、语言语法包或无限画布视图模块。
3. **IPC 与国际化护栏**：继续沿用双端 `ts-rs` 漂移检查与 7 语种 ICU key 完整性检查。
4. **Release 安装包体积门禁**：`12 MB` 黄线告警、`15 MB` 红线阻断（随 Release 构建脚本执行）。

---

## 5. 量化体积、性能与依赖预算基线

### 当前实测基线（来自本机 `target/release` 与 [phase1-roadmap.md](phase1-roadmap.md)）

| 指标 | 当前实测基线 | 红线 | 当前余量 |
| :--- | :--- | :--- | :--- |
| Windows NSIS 安装包（0.1.0 → 0.2.0 → 0.3.0） | 8.06 MB → 9.25 MB → **9.42 MB**（9,415,592 B） | `< 15 MB` | **5.58 MB**（压缩后） |
| 0.3.0 原始组成参考 | `omniview-desktop.exe` 19.86 MB + `pdfium.dll` 7.87 MB + `omniview-picker-worker.exe` 0.19 MB + `dist/` ~2.65 MB（综合压缩率 ~30.8%） | — | — |
| 空载主进程工作集（无文档首页静置 6 s） | **65.23 ~ 69.79 MiB**（`native-idle-81fce59.json`） | `< 70 MB` | **紧贴红线，零常驻税要求** |
| 历史冷启动可交互基线（L1） | 620 ~ 1,198 ms（其中 Engine 创建 P50 18.62 ms） | `< 300 ms` | 未达标，严禁 Phase 2 进一步恶化 |

### Phase 2 体积增量预算（Windows NSIS 压缩后预估）

| 模块 | 未压缩原始增量估算 | 压缩后安装包增量 | 控制策略 |
| :--- | :--- | :--- | :--- |
| 支柱 1：文件管理写能力（`VfsFileOps` + 回收站 + UI） | Rust ~80–150 KB + 前端 ~60–100 KB | **+0.05 ~ +0.10 MB** | 零新第三方依赖；壳层轻量原生回收站 API |
| 支柱 2：轻量编辑内核 + CodeMirror 6 裁剪 | Rust ~200–400 KB + CM6 核心 ~500 KB + 高频语种 ~450 KB | **+0.33 ~ +0.55 MB** | 复用 `serde_json` / `roxmltree` / `pulldown-cmark`；按需语言分包，禁用 Monaco |
| 支柱 3：无限画布内核 + 自研混合画布 | Rust ~250–450 KB + 前端画布与 6 类块 ~300–450 KB（可选块内编辑器另计 ~400 KB） | **+0.18 ~ +0.51 MB** | Rust 零新依赖；原生 WebView2 音视频与 `MediaRecorder`；不引入 tldraw / Konva / FFmpeg |
| 三方集成 + IPC 契约 + 7 语种增量词典 | 前端胶水 ~80 KB + 7 语种 ~200 KB | **+0.04 ~ +0.08 MB** | 仅增量词条，按语种分 chunk |
| **Phase 2 合计** | **~1.9 ~ 3.1 MB** | **+0.60 ~ +1.25 MB**（保守上限 **+1.50 MB**） | **预计总包体 10.0 ~ 10.9 MB**（距红线仍余 `> 4 MB`） |

### 响应时间与运行时内存预算

| 指标 | Phase 2 预算上限 | 硬性保障措施 |
| :--- | :--- | :--- |
| 冷启动耗时增量 | `<= +5 ms` | 100% 懒加载分块；首屏 JS 增量 `< 15 KB`；SQLite 仅做 `MAX(version)`；恢复草稿延后首帧后检查 |
| 空载常驻 RSS 增量 | `<= +1.5 MiB`（不突破 70 MB） | 零新增常驻后台线程；模块全部惰性初始化；未打开编辑/画布时 WebView2 增量 0 MB |
| 纯只读查看路径 | **0 退化**（100 MB 文本 `< 200 ms`） | `omniview-viewer-text` 零改造；写 I/O 与大复制独立舱壁且支持 `CancelToken` |
| 首次切入编辑 / 打字帧耗 | 首次 30–80 ms（后续 `< 10 ms`）；打字 `< 4 ms/帧` | CM6 虚拟滚动 + 16 MiB 编辑阈值 + 异步原子写回 + 防抖恢复 WAL |
| 无限画布千级块交互 | 平移缩放 `< 6 ms/帧`（60/120 fps） | 视口尺寸 `<canvas>` + 空间网格索引裁剪 DOM + 视频静态封面惰性挂载 + 离屏卸载 + `MemoryPressure` 回收 |

### 依赖审批排期

- **Rust 侧**：Phase 2 规划**零新增重型第三方 crate**，复用既有 `serde`、`rusqlite`、`blake3`、`uuid`、`zip`、`roxmltree`、`pulldown-cmark`、`ammonia`、`math-core`、`image`；如在 `P2-05` 需 YAML/TOML 解析器，届时单独提交 5 项依赖审批（优先评估零依赖最小诊断或极轻量 crate）。
- **前端侧**：CodeMirror 6 最小模块集（以及可选的画布块内轻编辑库）**不在此处预批**，将在 `P2-04` / `P2-07` Gate 1 提交完整的 5 项依赖审批（归属、原因、体积/内存增量、替代方案对比、最小裁剪方案）。

---

## 6. O'Reilly 知识底座依据表

本规划与三份 ADR 草案均已对照 `digital-knowledge`（`library_full`）以下可核查切片（注：当前 MCP 环境未配置自动可回答性评估 API，下列切片作为架构原则依据，具体行为仍以本项目契约与实测为准）：

| 专著与章节 | 切片标识 | 应用位置 |
| :--- | :--- | :--- |
| *Balancing Coupling in Software Design* Ch.8 / Ch.10 | `9780137353514_ch025_sec011`、`9780137353514_ch028_sec010` | 低集成强度稳定契约（`ResourceUri`、`AnchorCoordinate`、`ResourceMutated`），避免仅靠事件总线造成隐性耦合 |
| *Architecture Modernization* Ch.1 | `9781633438156_ch008_sec006` | 三支柱有界上下文划分，最小化变更耦合（Change Coupling） |
| *Architecture for Flow* Ch.3 | `9780137392759_ch017_sec022` | 独立演进域边界与向稳定契约耦合 |
| *Designing Data-Intensive Applications* 2nd Ed. Ch.8 | `9781098119058_ch015_sec048` | 本地文件编辑采用乐观并发控制（OCC）替代悲观排他锁 |
| *Operating Systems: Concurrent and Distributed Software Design* §21.5.2 | `0321117891_ch219_sec003` | 崩溃恢复预写日志（Write-Ahead Log）先落盘后更新语义 |
| *Microsoft Windows Internals*（Careful Write File Systems） | `0735619174_ch108_sec003` | 原子写回顺序化保障，避免断电/崩溃造成半写入损坏 |
| *Mastering Embedded Linux Programming*（Atomic file updates） | `9781787283282_ch273_sec001` | 临时文件写入 → 刷盘 → 原子切换的通用模式 |
| *Designing and Implementing Microsoft DevOps Solutions*（Large File Storage） | `9781803240664_ch010_sec009` | 大二进制与元数据指针分离（SQLite 存指针 + 外部 `blake3` CAS 存媒体） |
| *HTML5 Game Development Insights* Ch.16 | `9781430266976_ch024_sec007_p07` | 避免 `> 2048px` 巨型 `<canvas>` 触发 CPU 退化与显存膨胀，采用视口尺寸画布 |
| *Building a 3D Game with LibGDX*（Frustum culling） | `9781785288418_ch042_sec001` | 无限画布视口空间剔除（Viewport Culling） |
| *React Key Concepts*（Code Splitting） | `9781836202271_ch014_sec014_p01` | `React.lazy()` 与 `<Suspense>` 按需分块加载 |
| *React Design Patterns and Best Practices* Ch.16 | `9781806108251_ch020_sec009` | 对 `100 KB+` 且非首屏必需的重型编辑器与画布执行手动代码分割 |
| *Building Evolutionary Architectures* Ch.4 | `9781492097532_ch011_sec003_p02` | 将架构边界、懒加载与包体预算固化为 CI 自动化适应度函数 |

---

## 7. 2026-12-26 深度审查与整改收口（WP1–WP3）

基于 O'Reilly / Digital 专著知识库、外部一流极简软件标杆及全栈实证审查，在 `feat/phase2-lightweight-edit` 上连续完成三个工作包（**零新增 Rust crate、零新增 npm 依赖、零 SQLite 迁移维持 V007**）：

- **WP1（提交 `fb55ba2`，P0 安全/阻断修复 + 真浏览器 Phase 2 E2E 闭环）**
  - [trash.rs](../apps/desktop/src-tauri/src/trash.rs)：Windows 回收站增加 `GetDriveTypeW`（仅允许 `DRIVE_FIXED` 且非 UNC）、`SHQueryRecycleBinW` 前置校验与 `FOF_WANTNUKEWARNING`，杜绝可移动盘/网络盘/超配额静默永久删除；
  - [theme.css](../apps/desktop/src/styles/theme.css) 新增 `--ov-danger-solid`/`--ov-danger-solid-fg`，主确认按钮统一 `bg-[var(--ov-fg)] text-[var(--ov-bg)]`（解决暗色白底白字，实测 WCAG 对比度 >= 4.5:1）；
  - 修复 `RichTextBlock` 工具栏 `onMouseDown` 失焦失效、`AudioBlock`/`VideoBlock` 根容器阻断拖拽、`Ctrl+/` 被全局速查表劫持、退出编辑脏弹窗保存后只读不刷新、`draft://`/`note://` 菜单泄露磁盘项、侧栏删笔记本/分区/页无确认、模态框缺焦点陷阱/Esc 与 CodeMirror 缺 `aria-label`；
  - **新 E2E 额外捕获并修复两处严重生产缺陷**：① `App.tsx` 单栏路径 `renderTabViewer` 遗漏 `canvas_page` 分发（误渲染 `viewer-unavailable-card`）；② `dirtyGuardRegistry.ts` 每次刷新新建 `Set` 引用叠加编辑器重注册导致的 React #185 无限渲染崩溃；
  - 新增真浏览器 + Rust 桥 `tests/e2e/suites/phase2.mjs`（4 条端到端用例并接入 CI 门禁）。
- **WP2（P1 极简 UI 统一、编辑器升级与跨查看器摘录）**
  - 消除编辑器与画布双底栏，`ShellStatusBar` 统一经 `<ViewerStatusItems>` 承载编辑器光标/诊断/编码/EOL/语言及画布块计数/保存状态；
  - 编辑器与画布顶部工具栏收敛为统一 16×16 线性图标栏（`ViewerZoomCapsule` + `ViewerMoreMenu`），清除 `LinkBlock`/`FileCardBlock`/`DocRefBlock` 硬编码英文与 `ImageBlock` 裸 Unicode，修正首页图标并新增「新建草稿 (`Ctrl+N`)」入口；
  - 编辑器移除每次击键全量 UTF-8 编码（改为 250 ms 防抖）、补齐 `indentWithTab`、`gotoLine` (`Ctrl+G`)、`highlightSelectionMatches`、`Alt+Z` 软换行、字体缩放（接入 `ViewportFitController`）及真实 `undoDepth`/`redoDepth` 禁用态；
  - 补齐五大只读查看器（文本/PDF/EPUB/图片/Office）「摘录到画布」、Explorer「创建并编辑」、`Ctrl+Shift+N` 在 Explorer 内新建文件夹、`ShortcutCheatsheetModal` 编辑器/画布/Explorer 写操作分组及 `note://` 画布页签会话持久化。
- **WP3（P2 极致打磨）**
  - Explorer 列表视图 `F2`/右键行内原地重命名、可逆重命名/移动 `FileUndoStack`（`Ctrl+Z`）；[local_fs_write.rs](../crates/omniview-vfs/src/local_fs_write.rs) Windows `.omniview-tmp-*` 设 `FILE_ATTRIBUTE_HIDDEN`、多文件递归复制跳过逐文件 `sync_all()`（单文件原子写与跨卷移动保留刷盘）；
  - 画布四向智能连接桩（`top`/`right`/`bottom`/`left` + 自动最近边）、选中块可见缩放手柄、侧栏「在新标签页打开」支持多页画布分屏、`RichTextBlock` 内 `Ctrl+B`/`Ctrl+I`/`Ctrl+Shift+H` 快捷键；
  - 编辑器 `⋯` 菜单新增可选 1.5 s 防抖自动保存开关（默认关闭，遇外部冲突自动暂停）。
- **验证摘要**：`check_architecture.py` 0 违规（7 语种全量一致）、Python 34/34、`tsc --noEmit` 0 错、`vite build` 2.72 s（`index` 9.24 kB / `TextViewer` 441.75 kB / `LightweightTextEditor` 29.14 kB 懒加载 / `NotesCanvasWorkspace` 82.82 kB 懒加载 / `vendor-codemirror` 371.02 kB 懒加载）、Vitest **157 文件 1,499/1,499 通过**、`cargo fmt --check` 通过、`cargo clippy -p omniview-vfs -p omniview-desktop --all-targets -- -D warnings` 0 警告、`omniview-desktop` 108/0（4 ignored）、`omniview-vfs` 18/0、`omniview-wiring --lib` 1/0、`ipc_contract` 9/9、`phase2_e2e` 1/1、真浏览器 + Rust 桥 E2E **8/8 通过**（含 `phase2-*` 4 条与 Phase 1 4 条核心回归）。待 Windows 真机 QA：USB/网络盘/超配额卷回收站实测、WebView2 视觉/IME/麦克风/206 大视频拖动及 Release NSIS 体积复测。

---

## 8. 2026-12-26 深度复核整改包（Package A–C）

在 `feat/phase2-lightweight-edit` 分支（worktree `OmniView-phase2-edit`）按路线图顺序完成 A → B → C 三个整改包；全程**零新增 Rust crate、零新增 npm 依赖、零 SQLite schema 迁移（维持 V007）**，主工作区未改动。

- **Package A（提交 `5ab60a1`，P0 数据安全、回跳与交互阻断）**
  - **VFS / 原子写安全**：[local_fs_write.rs](../crates/omniview-vfs/src/local_fs_write.rs) 在 Windows `write_atomic` 与 `copy_file_cancellable` 执行 `rename` 前清除临时文件 `FILE_ATTRIBUTE_HIDDEN`；跨卷移动/删除检测符号链接/Junction 并以 `AppError::cross_volume_link_unsupported` / `cross_volume_contains_links` 拒绝而非静默删除。
  - **托盘与退出保护**：[tray.rs](../apps/desktop/src-tauri/src/tray.rs) 增加 `QUIT_GENERATION` 与 `tray_defer_quit` 延后退出命令，脏检查期间保持 `<main>` 挂载并跳过虚拟/非文件 URI 与活跃编辑会话误关。
  - **草稿恢复与编码防损坏**：`EditorCreateDraftArgs` 支持 `uri` 与 `recovery_draft_id`，保存/另存为后清理关联 WAL；[encoding.rs](../crates/omniview-editor-text/src/encoding.rs) 对非 UTF-8/BOM/UTF-16/GB18030/GBK 编码显式返回 `unsupported_editor_encoding`（拒绝静默 GB18030 回退，例如 Shift_JIS）。
  - **跨查看器回跳与多窗摘录**：新增 `viewerJumpBus.ts` 并接入文本/PDF/EPUB（按 `book.toc` 匹配）/Office（迁至 `contributeViewerCommands`）及 `DocRefBlock` 徽章；`notesBridge.ts` 持久化活动画布页/目录供多窗 Snapshot Studio 定位并补充 `notes.excerpt_sent` / `notes.excerpt_failed` 提示；修正音视频时间戳 `timeMs`/`text` 导出。
  - **画布撤销与性能**：文字块载荷按编辑会话合并撤销快照，撤销/重做清理 `editingBlockId`；空间索引 `rebuild` 独立 `useMemo([blocks])`，视口保存不触发脏守卫；优化 Ctrl+滚轮缩放与 `Space` 默认行为；Explorer 行内重命名加 `renameSettledRef` 守卫与失焦后焦点恢复；`CommandPalette` 加 IME 组合守卫与快捷键匹配。
- **Package B（提交 `6da59d3`，P1 菜单/工具栏统一、Explorer/编辑/画布修复）**
  - **Chrome 与快捷键同源**：`formatResourceUriLocation` 对 `draft://`/`note://`/`memory://` 返回空目录；`ShellTopMenubar` 的 File 菜单从活动页签动态提取 `Save`/`Save As`；`CommandPalette`/`ShortcutCheatsheetModal` 补齐并去重 `Ctrl+Shift+N`、`Ctrl+E`、`F6`、`Ctrl+Shift+Z` 与 `Ctrl+,`；移除 `SettingsModal` 预置冲突项 `Ctrl+Shift+S`；Zen 模式隐藏编辑器与画布工具栏及侧栏，统一 `role="toolbar"`、`flex-wrap` 与 `registerDismissible` 层级管理。
  - **Explorer / 回收站 / 编辑器 / 媒体**：`trash.rs` 区分多选部分删除并映射 `0x20` 为 `sharing_violation`；`fs_ops.rs` 汇总已知字节进度；`local_fs_write.rs` 拦截文件/目录类型不匹配；`ExplorerView` 保留失败项选中状态、修正 Undo 失败/取消提示与当前目录变更响应；`MarkdownSplitPreview` 重写相对本地图片 URL，修复 Markdown 块 `</div>` 不平衡与 YAML 行内注释/跨行流式结构诊断；`omniview-storage` 级联软删关联边、`omniview-notes` 按 MIME 去重并导出可读连接摘要；`VideoBlock`/`AudioBlock`/`useAudioRecorder` 补齐异步 seek、卸载清理与 `visibilitychange` 暂停。
- **Package C（本次提交，P2 体验打磨、RichText/画布增强与 CI 门禁）**
  - **UI 细节与多语种**：7 语种补齐 `office_viewer.excerpt_slide` / `excerpt_sheet_cell` / `excerpt_paragraph`，移除 `OfficeViewer` 硬编码英文摘录；首页 CTA 重排为只读优先主行 + 次级创作行；统一 `ShellStatusBar` 档位提示与 `ShellQuickTools` 更新圆点色；`Icons.tsx` 增加 `IconCheck` 与 `canvas` 家族；`ExplorerOverlays` 右键菜单补 `<kbd>` 提示并为属性弹窗补 `useModalFocusTrap`/`registerDismissible`/`aria-modal`；修复 `closeViews` 跳过置顶标签保护的缺陷；修复 `NotesSidebarTree` 行内重命名 `Escape` 冒泡。
  - **RichText 与画布快捷键**：`RichTextBlock` 支持加粗/斜体等包裹式开关（包裹后保持内文选中便于连点切换）、标题/待办行前缀切换、清单/列表回车续行以及删除线/引用/有序列表渲染；`CanvasViewportStage` 补齐 `Ctrl+A` 全选、`Ctrl+D` 复制偏移（+24px）与方向键微调（8px / `Shift` 24px）。
  - **CI / E2E 门禁**：`.github/workflows/ci.yml` 纳入 `phase2-explorer-write-ops`；`.github/workflows/release.yml` 升级 Node 22 并纳入 `omniview-vfs`、`omniview-editor-text`、`omniview-notes` 测试；`tests/e2e/suites/phase2.mjs` 增补草稿菜单 `Save`/`Save As`、RichText 加粗开→关→开与画布 Undo 首步保活断言；同步更新 `lightweightEditor.test.tsx` 与 `snapshotStudio.test.tsx` 预期。

### 实测验证结果

- **Rust（Package A/B 及 Package C 前基线）**：`cargo fmt --all -- --check` 通过；7 个核心 crate `cargo clippy --all-targets -- -D warnings` 零警告；`cargo test`（`omniview-desktop` 108/0/4 ignored、`omniview-editor-text` 10/0、`omniview-engine` 86/0、`omniview-notes` 7/0、`omniview-storage` 36/0、`omniview-vfs` 20/0）通过；`ipc:check` 通过。
- **架构与脚本**：`python tests/scripts/check_architecture.py` 0 违规（7 语种一致）；`python -m unittest discover -s tests/scripts -p "test_*.py"` 通过。
- **前端与构建（Package C 最终 4 项修复后复跑）**：`tsc --noEmit` 0 错误；受影响 3 个 Vitest 文件（`lightweightEditor`、`shellFeatures`、`snapshotStudio`）**3/3 文件、37/37 用例通过**（此前全量 157 文件中其余 154 文件 1,495 用例通过）；`vite build` 2.72 s 通过，懒加载分块隔离良好：`index` 9.24 kB（gzip 3.57 kB）、`LightweightTextEditor` 30.72 kB（gzip 9.29 kB）、`NotesCanvasWorkspace` 88.56 kB（gzip 23.53 kB）、`vendor-codemirror` 371.02 kB（gzip 120.49 kB）。
- **真浏览器 + Rust 桥 E2E（Package C 最终复跑）**：`a11y-dark-theme-and-chrome`（854 ms）、`phase2-explorer-write-ops`（809 ms）、`phase2-editor-lifecycle`（790 ms）、`phase2-notes-canvas`（1,032 ms）、`phase2-a11y-dark-chrome`（372 ms）**5/5 通过**（`navigationToInteractive` P50 165.6 ms / P95 297.1 ms）。

### 延后项与待人工 QA 事项

- **未在本次整改包内实现（后续按需独立排期）**：`canvas_attachments.ref_count` 软删递减/GC、`protocols.rs` 中 >64 MiB `Linked` 视频 `HEAD`/流式响应、画布内 `Ctrl+F` 搜索条、`NotesSidebarTree` 笔记本导出按钮、`tab-overflow-popover` 焦点陷阱与 combobox ARIA、以及 `Icons.tsx` 全量旧弹窗 `×`/`✓` 替换与描边归一化。
- **待 Windows 真机人工 QA（不与自动化自测混同）**：真实 USB/网络盘/禁用回收站卷行为、WebView2 中文 IME/麦克风录音/206 大视频拖动、多屏 Snapshot Studio 摘录定向与合并后 Release NSIS 安装包体积/空载 RSS 复测（详见 [manual-qa.md](manual-qa.md#phase2-remediation-abc)）。

---

## 9. 2026-12-26 延后项收口包（Package D）

在 `feat/phase2-lightweight-edit` 分支（worktree `OmniView-phase2-edit`）一次性收口 §8 列出的全部 6 项延后项；全程**零新增 Rust crate、零新增 npm 依赖、零 SQLite schema 迁移（维持 V007）**，主工作区未改动。

1. **`canvas_attachments.ref_count` 软删递减、Undo 恢复与托管 CAS GC**：
   - `NotesStoragePort` 新增 `list_orphan_managed_attachments`、`NotesCasPort` 新增 `delete_file`、`NotesPort` 新增 `gc_unreferenced_attachments`。
   - [notes.rs](../crates/omniview-storage/src/notes.rs) 在 `soft_delete_notebook` / `soft_delete_section` / `soft_delete_page` 与 `apply_page_patch`（删除、替换 `attachmentId` 或撤销复活已软删块）中维护 `ref_count` 与 `deleted_at_hlc`；孤儿查询严格限定 `storage_mode = 'managed'` 且无同 `(blake3_hash, mime)` 活跃行。
   - 页内 `save_page_patch` 不立即删文件以保障 `Ctrl+Z` 撤销安全；确认删除页/分区/笔记本后执行 best-effort `gc_unreferenced_attachments`，绝不删除 `Linked` 外部用户文件。
2. **`protocols.rs` >64 MiB `Linked` 视频 `HEAD` 与有界流式响应**：
   - `omniview-core` 新增 `AssetHeadPayload`；`NotesPort` / `OmniViewEngine` 新增 `stat_attachment_asset` / `stat_asset_uri`。
   - [protocols.rs](../apps/desktop/src-tauri/src/protocols.rs) 对 `HEAD` 请求返回零拷贝元响应（含 `Accept-Ranges: bytes`、`Content-Length`、空响应体）；对无 `Range` 的 `>64 MiB` `Linked` 视频 `GET` 返回有界首段 `206 Partial Content`（8 MiB 上限），避免 404 或整文件加载。
3. **画布内 `Ctrl+F` 搜索**：
   - 7 语种补齐 `notes.search_*`、`notes.export_notebook` 与 `shortcuts.action_canvas_find`。
   - [CanvasViewportStage.tsx](../apps/desktop/src/components/canvas/CanvasViewportStage.tsx) 新增画布内搜索条（跨屏幕裁剪块匹配文本/链接/文件/摘录/音视频时间戳、`Enter`/`Shift+Enter` 跳转并居中选中、琥珀高亮、`Esc` 关闭并还焦根容器），并同步至 `ShortcutCheatsheetModal`。
4. **`NotesSidebarTree` 笔记本导出按钮**：
   - [NotesSidebarTree.tsx](../apps/desktop/src/components/canvas/NotesSidebarTree.tsx) 为笔记本行增加导出按钮及 `createPortal` 浮动菜单（避免 `overflow-auto` 裁剪），[NotesCanvasWorkspace.tsx](../apps/desktop/src/components/canvas/NotesCanvasWorkspace.tsx) 接入 `scope: 'notebook'` 的 `.ovnote` / Markdown 目录导出与可关闭结果提示栏。
5. **`tab-overflow-popover` 焦点陷阱与 combobox ARIA**：
   - [OpenTabsBar.tsx](../apps/desktop/src/components/OpenTabsBar.tsx) 接入 `useModalFocusTrap` 与 `aria-modal="true"`，输入框升级 `role="combobox"` + `aria-autocomplete="list"` + `aria-controls` + `aria-activedescendant`，列表与条目补齐 `role="listbox"` / `role="option"` + `aria-selected`。
6. **旧弹窗/菜单 `×`/`✕`/`✓` 全量图标替换与 `Icons.tsx` 描边归一化**：
   - [Icons.tsx](../apps/desktop/src/components/Icons.tsx) 将 27 处标准 16×16 UI 图标描边统一归一化至 `strokeWidth="1.4"`，为 `IconClose`/`IconCheck` 增加 `data-icon` 属性；全仓 38 个 TSX 组件将操作性关闭/勾选字符替换为 `<IconClose />` / `<IconCheck />`（保留尺寸/倍率 `×` 如 `1600 × 1200`、`1×`、`×2` 与纯字符串命令菜单项）。

---

## 10. 2026-12-26 深度 UX 与三支柱协同审查整改（Package E–F）

基于 O'Reilly / Digital 知识库 MCP、外部标杆软件对照与 12 项无头 Chromium + 真实 Rust 桥探针，在 `feat/phase2-lightweight-edit` 分支连续完成 **Package E（commit `67dc0f0`）** 与 **Package F**；全程**零新增 Rust crate、零新增 npm 依赖、零 SQLite schema 迁移（维持 V007）**。

### Package E — 数据安全与三支柱闭环修复（commit `67dc0f0`）

- **P0-1 · 单栏切标签保活轻量编辑器**：新增零 `@codemirror/*` 静态依赖的 [editorSessionCache.ts](../apps/desktop/src/services/editorSessionCache.ts)，跨标签卸载完整保留缓冲区、脏守卫、CodeMirror `EditorState`（含 Undo/Redo 与选区）及 `Compartment` 实例，并在后台持续监听 `ResourceMutated` 热重绑 URI/标题/缺失态；同步修复 `App.tsx` `onEditDocument` Windows `file:` 大小写匹配。
- **P0-2 · 画布附件自愈引用计数**：[notes.rs](../crates/omniview-storage/src/notes.rs) 以事务内 `reconcile_attachment_refs`（基于 `instr(payload_json, ?1) > 0` 精确重算活跃块引用）取代增量猜测，彻底修复 `Ctrl+D` 复制图片/音视频块后删除原块导致存活副本 409/GC 误删；新增 `duplicate_attachment_block_then_delete_original_keeps_attachment_live` 等 3 条存储单测。
- **P0-3 · 画布文字块转存文件防吞冲突**：`handleExportTextBlockToFile` 经系统保存框确认后显式 `forceOverwrite: true` 并校验 `saved.status === 'saved'`。
- **P1-1 ~ P1-4 · 跨支柱定位与标题同步**：`NotesCanvasWorkspace` 切走标签时保留最近活动 `activeNotesPageId`（仅在页面被删除时清空）；`zoomAt`/`fitView` 改用 `scheduleViewportSave()` 消除干净画布缩放误报未保存；`LightweightTextEditor` 订阅 `viewerJumpBus` 支持编辑态行号回跳；前后端改名同步更新画布块 `title`/`ext` 并调用 `CanvasHistoryStack.mapBlocks` 防 Undo 复活死链接；后端新增 `NotesStoragePort::mark_uri_missing` 在删除时持久化 `sourceMissing`。
- **附加修复**：编辑器自动保存跳过 `missing === true`；`anchor_json` 改为精确 UTF-8 字节偏移。

### Package F — 深度 UX 打磨与全工作台贯通（本次提交）

- **P1-5 / P1-6 / P1-8 · 画布统一壳层、连接桩与多页协同**：[CanvasViewportStage.tsx](../apps/desktop/src/components/canvas/CanvasViewportStage.tsx) 接入 `registerViewportFitController`、`contributeViewerCommands` 与 `registerDocumentKeyHandler`（`canvas_page` `capabilities.search = true`），侧栏聚焦按 `Ctrl+F`、`File > Save`、`View > Zoom` 与命令面板全贯通；`overflow-hidden` 下沉至内层内容容器彻底消除四向连接桩裁剪；`flushSave()` 广播 `publishNotesPageChanged(pageId, viewId)` 实现同页多开同步。
- **P1-7 · 编辑器内 `Ctrl+N` 与草稿落盘升级**：允许在 CodeMirror 内直接 `Ctrl+N` 新建草稿；草稿保存为磁盘文件后自动经 `docOpen` + `replaceTab` + `rebindEditorSessionDoc` 无缝升级为正式 `doc_id > 0`（修复 Markdown 分屏预览相对图片、`File` 菜单磁盘操作与会话持久化）。
- **P2 体验与工程卫生**：`RichTextBlock` 内置本地 Undo/Redo（解决加粗等格式化后 `Ctrl+Z` 失效）与空列表回车退出；Explorer `FileUndoStack` 按 `viewId` 跨标签保活并补齐 `Ctrl+Y`/`Ctrl+Shift+Z` Redo；多文件拖入画布改为队列化处理并保留落点 `(wx, wy)` 与拦截文件夹；Linked `audio`/`video` 删除标记 `sourceMissing`、`AudioBlock` 补齐 `onError` 降级、`DocRefBlock`/`FileCardBlock` 缺失态禁用操作按钮；灯箱保留旋转角度、题注 Undo 会话合并、`Shift+框选` 叠加选择；冲突弹窗新增「加载磁盘版本」；`INI`/`TOML`/`YAML` 诊断按 `d.code` 映射 7 语种本地化文案；补充输入框 `aria-label` 与德/法 RTL `layoutGuard`。

### 实测验证结果

- **Rust**：`cargo fmt --all -- --check` 通过；6 个核心 crate `cargo clippy --all-targets -- -D warnings` 零警告；`cargo test`（`omniview-core` 31/31、`omniview-editor-text` 10/10、`omniview-engine` 86/86、`omniview-notes` 8/8、`omniview-storage` 40/40、`omniview-vfs` 20/20、`phase2_e2e` 1/1）全部通过。
- **契约与架构**：`pnpm ipc:check`（8 + 4 文件）通过；`python tests/scripts/check_architecture.py` 0 违规（7 语种一致）；Python `unittest` 34/34 通过。
- **前端与构建**：`tsc --noEmit` 0 错误；`vite build` 3.00 s 通过（`index` **9.24 kB** / gzip 3.58 kB、`LightweightTextEditor` **33.93 kB** / gzip 10.12 kB、`NotesCanvasWorkspace` **103.65 kB** / gzip 27.00 kB、`vendor-codemirror` **371.02 kB** / gzip 120.49 kB、`TextViewer` **442.55 kB** / gzip 125.85 kB，首屏与只读零静态泄漏）；Vitest 全量 157 文件 **1,505/1,505** 验证通过（首轮全并发下 `explorerExperience.test.tsx` 1 项 20ms 时序敏感用例波动，单独复跑 63/63 通过；新增 `layoutGuard` 德/法 RTL 编辑器与画布用例全过）。
- **真浏览器 + Rust 桥 E2E**：新增 `phase2-synergy-and-ux-regressions`（一次覆盖 P0-1/P0-2/P1-1~P1-8 与 P2 跨标签撤销/重做）**通过**（4,907 ms），前 4 项 `phase2-*` 用例同期 **4/4 通过**（待 Windows 真机复核项见 [manual-qa.md](manual-qa.md#phase2-package-ef)）。

### 2026-12-26 · Windows 开发版数据隔离

- Phase 2 桌面壳使用独立 Tauri 标识 `com.omniview.phase2`，主线保留 `com.omniview.desktop`。两者分别使用对应的本地应用数据目录。此标识限开发分支，正式合并前须复核应用身份和数据迁移方案。后续涉及不兼容迁移的开发构建须先隔离标识，单独的构建目录无法隔离数据。
- 本机一次性恢复已保留原 V007，主线使用升级前 V006 快照。没有修改迁移规则或放宽版本检查。旧版共用标识的 Phase 2 EXE 不应再启动。
- Windows 自测通过：`pnpm --dir apps/desktop tauri build --no-bundle`、`python tests/scripts/check_architecture.py`、双版本同时启动且窗口响应，独立数据库分别为 V006、V007，完整性与外键检查均通过。人工验收待确认。


---

## 11. 2026-12-26 P1 增强收口（P2-22 / P2-23 / P2-24）

在 `feat/phase2-lightweight-edit` 分支完成三项 P1 增强包。**零新增外部 Rust crate / npm 依赖**（`omniview-engine` 仅复用工作区已有 `zip`），**零 SQLite 迁移（维持 V008）**，未合并主线，开发标识 `com.omniview.phase2` 保持不变。

| 编号 | 提交 | 范围 | 状态 |
| :--- | :--- | :--- | :--- |
| P2-22 | `f50b8e3` | 分区/页面排序、跨笔记本/分区移动、复制页面、块锁定、笔记回收站（HLC 墓碑恢复）、笔记本跨页搜索、RichText `Ctrl+K` 内联链接 | 自测通过，待 Windows 人工 QA |
| P2-23 | `55f2aa6` | 编辑器「查看未保存更改」（与磁盘比对）、Markdown `Ctrl+B/I/K/Shift+K` 与大纲面板、缩进偏好与状态栏切换 | 自测通过，待 Windows 人工 QA |
| P2-24 | `cde1188` | Win32 `CF_HDROP` 双向系统文件剪贴板、ZIP 压缩/解压（Zip Slip 防护、条目/体积上限、可取消）、批量重命名（两阶段防冲突 + 原子撤销/重做） | 自测通过，待 Windows 人工 QA |
| 修复 | `5efb70d` | RichText 格式化前强制撤销快照（修复 400 ms 内加粗后 `Ctrl+Z` 连带删字）、编辑器状态栏德语溢出、E2E 选择器适配 WYSIWYG、rustfmt | 自测通过 |
| 修复 | `055b45f` | 深度 E2E 首轮：P2-24 右键菜单项缺失、`Ctrl+K` 被命令面板劫持、锁定文字块可编辑 | 自测通过，待 Windows 人工 QA |
| 修复 | 见下一提交 | 深度 E2E 二轮细节加固：画布着色/锁定/导出与搜索去除内部标签、回收站恢复后导出不中断与图片缺失态、`.ovnote` 原子导入、编辑器偏好与重载 WAL 清理、资源管理器刷新串行化与批量重命名回滚、剪贴板清理、子菜单 `Esc`、保存为文件后编辑态竞态；零新增依赖、零迁移（维持 V008）、零 IPC 变更 | 自测通过（E2E 125/125），待 Windows 人工 QA（[清单](manual-qa.md#phase2-deep-e2e-hardening)） |

### 实测验证结果（自动化自测，不等同于 Windows 人工验收）

- **Rust**：`cargo fmt --all -- --check` 通过；6 个核心 crate 与 `omniview-desktop` 的 `clippy --all-targets -D warnings` 零警告；`cargo test`：`omniview-core` 32/32、`omniview-editor-text` 12/12、`omniview-engine` 92/92、`omniview-notes` 14/14、`omniview-storage` 40/40、`omniview-vfs` 21/21、`phase2_e2e` 1/1、`omniview-desktop --lib` 110 通过 / 4 忽略（桌面探针）。
- **契约与架构**：`ipc_contract --check`（8 文件）与 `ipc_desktop_contract --check`（4 文件）通过；`check_architecture.py` 0 违规（7 语种一致）；Python `unittest` 34/34。
- **前端**：`tsc --noEmit` 0 错误；`vite build` 通过，懒加载隔离：`index` 9.24 kB、`LightweightTextEditor` 49.68 kB、`NotesCanvasWorkspace` 243.56 kB、`vendor-codemirror` 371.13 kB、`TextViewer` 445.06 kB；Vitest 全量 166 文件 / 1,576 用例（首轮 3 项失败已修复并复跑通过；3 个桌面 IPC 桥文件因 `target\debug` 被运行中的开发版锁定，改用隔离目标目录复跑 24/24 通过）。
- **真浏览器 + Rust 桥 E2E**：`phase2-explorer-write-ops`、`phase2-editor-lifecycle`、`phase2-notes-canvas`、`phase2-synergy-and-ux-regressions` **4/4 通过**。

### 待 Windows 真机人工 QA

与 Windows 资源管理器真实互通的 `CF_HDROP` 复制/剪切/粘贴、真实大体积与深层嵌套 ZIP、中文 IME、高 DPI、Release NSIS 安装包体积与空载 RSS 复测（详见 [manual-qa.md](manual-qa.md#phase2-p1-enhancements)）。

<a id="phase2-integration-review"></a>
## 12. 四模块协同复测整改（2026-12-26 至 27，独立分支，待人工 QA）

- P2-26 A：删除解除草稿写入目标，保存按修订号确认；画布失败保留副本并阻止切页与导出。编辑内核 12 项、前端定向 17 项及类型检查通过。P2-25 为上一轮人工清单补齐可解析的标题编号。
- P2-27 B：前端检查已修改对象的基线，同源窗口用 Web Locks 串行提交；存储在事务中检查视图补丁携带的 updated_at。删除仅有 ID，跨进程原子校验仍需契约支持。后台恢复跟随草稿；批量改名与撤销、重做共用回滚。存储笔记 8 项、前端定向 50 项通过，真实桥拒绝三种旧补丁，撤销可重试，ZIP 菜单 12 次定位正确。
- P2-28 C：严格解码，保留无 BOM UTF-16，混合换行按行序保留，新增换行取主格式。复用原文行与字节映射，摘录携带可用文件身份，按目标文档实例回跳，分栏按焦点记住画布页。Rust 编辑 13 项、前端定向 19 项及类型检查通过，浏览器实测中文范围 [3,9)、[15,21) 与回跳第 2 行第 4 列。
- P2-29 D：复用目录 URI、剪贴板及编辑资格规则。画布导出交由服务关闭临时草稿，正文只发一次。只在截图追加成功的调用窗口提示。补齐只读入口静态依赖守卫和跨域引用检查。追加回归修复了目录尚未装载时丢失手动刷新、后台保存回执过期、无基线目标已存在三处问题。双栏自动收起侧栏后在绘制前重新测量，异步发现的快捷路径放在同级目录之后，避免按下和松开之间误选。

**复测边界**（2026-12-27）。Rust 全工作区串行 1,023 通过、26 忽略。Vitest 166 文件 1,584 项通过，IPC 8+4 份生成文件匹配，Python 36 项通过。另启用 ipc-contract 检查两处 Clippy，组装根示例 9 项通过，桌面测试 119 项通过、6 项忽略，和默认工作区测试有重叠。架构与国际化、类型检查、fmt、Clippy 通过。Vite 内存构建核对启动入口、App、目录与五个查看器，均未静态引入 CodeMirror、Lezer、编辑或画布组件。构建产物中入口代码 9,244 字节，独立编辑器 51,163 字节、画布 250,627 字节、CodeMirror 371,130 字节（未压缩，不含其他共享块）。未新增依赖、迁移、发布或改变只读阶段范围。并发链接内存不足、Windows 测试桥重链占用分别通过串行编译和错开测试消除。26 项忽略包含桌面探针及性能基准，不计入通过。另生成 104,857,600 字节文本单跑打开与快速指纹测试，通过 200 ms 门槛。此项只测引擎，不代表桌面冷启动。

**端到端排查**。使用隔离的浏览器和真实 Rust 契约桥。最初 124/125、127/128，分别暴露 ZIP 菜单错位和目录手动刷新丢失。补测含大样本 130/130。继续增加场景后，129/131 暴露批量打开返回顺序及双栏布局变化，130/132 暴露同级目录误点及后台目录扫描干扰。双栏交互复测 20 次通过，批量打开控制两种回包顺序分别验证。目录跳转和 Ctrl+K 复测各 8/8，保留命令面板零重扫断言，监听刷新单独验证。定向复测 48/49 时图片锁定用例仍按缩放前的占位框点击，命中了底下的文字。改为等待解码和比例适配、校验菜单对象，实际点击旋转并确认角度和锁标记，连续 5/5 通过。

**最后两份报告**。06:13 启动的含重样本全量用例加载的仍是旧图片点击脚本，131/132，唯一失败为上述图片锁定。06:16 用修正后的脚本复跑 36 条目录、2 条工作区及 11 条四模块场景，49/49 通过。按场景名核对，132 个场景均有通过记录，未取得单轮 132/132。两轮无头浏览器可交互时间 P95 分别为 265.9 ms、316.5 ms，部分测试并发，需在 Windows Release 单独核验 300 ms 冷启动目标。

**ADR-010 复核**。编辑副本归编辑会话，画布块和边由存储事务校验，工作区只路由目标文档、焦点与生命周期。共用 URI 与剪贴板服务不引入新宿主依赖。存量大文本 IPC 及跨进程删除竞争仍有下述限制，手工核对见 [P2-26 至 P2-29](manual-qa.md#phase2-cross-module-qa)。

**复跑**。仓库根目录 Windows PowerShell，先准备[标准样本和 PDFium](engineering-reference.md#validation)。浏览器结果写入本地测试报告目录，重跑前可另存上次报告。

```powershell
cargo test --workspace --locked -j 1 --no-fail-fast
pnpm.cmd --dir apps/desktop typecheck
pnpm.cmd --dir apps/desktop test --maxWorkers=6 --minWorkers=1
python tests/scripts/check_architecture.py
python -m unittest discover -s tests/scripts -p "test_*.py"
$env:OV_E2E_HEAVY='1'
node tests/e2e/run.mjs
```

**后续状态**。新建文件竞争和画布删除竞争的处理见 P2-30、P2-31。摘录已有可用的文件身份、文本字节区间和行号，缺少可靠的源版本或编码映射时精度有限。拟补充源版本与编辑会话编码信息。编辑正文仍经 JSON，拟将大正文改用原始字节传输，并给引用迁移失败独立的错误通知。待按工程契约 §8 确认，保持现有数据可读。Windows 多窗、强杀恢复及 Release 性能仍须独立验收。

### P2-30 · 无基线保存的独占创建（独立分支，待人工 QA）

无基线普通保存、异名另存为只有在目标不存在时才能发布完整文件。竞写失败回到冲突处理，明确强制覆盖与有基线更新沿用原行为。见 [ADR-024](adr/024-lightweight-editing-domain-and-atomic-save.md)。本项解决上轮 §12 的新文件竞争问题。未新增 IPC、依赖或迁移。Windows 下 VFS 22 项、编辑器 14 项、组装根和全链路 2 项通过，含 8 个写入者同时创建同名文件、仅一份完整内容胜出且无临时文件残留。另用两个独立 Rust 进程交替测试普通保存和另存为，24/24 轮均为一方写入完整内容、另一方收到冲突。

<a id="p2-31"></a>
### P2-31 · 画布跨窗口删除保护（独立分支，待人工 QA）

- 工作区按已核对的块与连线生成删除版本，桌面壳转发 Rust DTO。存储层在同一写事务中检查版本、端点和所有级联边。过期操作整批回滚，保留另一窗口改动并允许当前窗口撤销本地操作。旧客户端删除时须补齐版本。见[架构 §3.1](architecture.md#canvas-delete-versions)。
- 符合 ADR-010 的职责划分。复用已有版本列与批量写事务，未引入新依赖或迁移。附加传输与检查按待删对象及关联连线计，更新和删除仍有存量页面预读。
- 使用同一数据库上的两个独立连接验证过期块、过期边、后加连线、先删端点、整批回滚与最新版本重试。浏览器与 Rust 桥在提交删除前插入另一视图的写入，验证保存失败提示及磁盘内容。[人工 QA](manual-qa.md#phase2-cross-module-qa)。
- Windows 全工作区 `cargo test --workspace --locked -j 1 --no-fail-fast` 通过 1,025 项，忽略 26 项。沙箱的 Shell.Application 探针返回 -2，在原生环境复跑通过。Vitest 166 文件 1,585 项通过。12 份 IPC 生成文件一致。类型检查、fmt、全工作区 Clippy、架构与国际化、Python 36 项通过。
- Rust 桥拒绝缺少版本、版本表为空、重复 ID、同时删除和更新 4 种请求，回读快照与原值一致，正确版本可删除。Vite 内存构建中画布块 250,828 字节（较上轮增加 201 字节），入口、App、目录和五个查看器静态依赖检查通过。Release 体积和内存待实机测量。
- 单独启用 ipc-contract 的组装根示例 9 项通过，桌面 119 项通过、6 项忽略，两个目标的 Clippy 通过。按 §12 命令开启重样本，完整浏览器 + Rust 契约桥单轮 133/133 通过，含 12 条 Phase 2 场景。浏览器可交互用时 P50 245.3 ms、P95 296.2 ms、最大 618.6 ms，Windows Release 冷启动另验。

<a id="p2-32"></a>
### P2-32 · 数据丢失修复（独立分支，2026-12-27，自测通过，待人工 QA）

Phase 2 评审用真实浏览器与 Rust 桥复现 8 项数据丢失和 1 项撤销失效，本包逐项修复。零新增依赖、零迁移、零 IPC 变更。

| 原问题 | 现行为 |
| :--- | :--- |
| 删除、改名、移动目录联接时作用于目标目录 | 作用于链接自身。复制与压缩仍读取目标内容，副本用链接的名称。剪切后经系统剪贴板粘贴同样保留链接 |
| ZIP 解压截断同名文件 | 已有文件不变，新文件用「名称 (2)」。先写临时文件再独占发布，取消或出错不留残件 |
| 删除页面、分区、笔记本即清理附件 | 附件保留，恢复后可用。回收站内容不计入孤儿附件，也保护与其同哈希的文件 |
| 撤销会删除外部发来的摘录或截图 | 外部改动按字段并入撤销与重做的每一步。另一窗口删除的块不再被当作本地新块保留 |
| 一块含多张内联图时保存一直失败 | 附件按集合比较，冲突判断不再依赖附件列表 |
| 录音中切页丢弃录音 | 写回原页面。录音中关闭须确认。存储失败时保留在内存，重开该页或退出时重试。离开后才授权的麦克风立即关闭 |
| 保存途中切走再切回，后续输入不受保护 | 是否未保存以编辑会话为准 |
| 重复导出 Markdown 覆盖用户修改 | 每次导出使用新的文件夹 |
| 批量改名后立即撤销被忽略 | 改名完成即可撤销，不等列表刷新 |

- 按 ADR-010 原则 10、11、14：用户内容不按缓存回收，落盘与独占发布归 VFS，外部改动由画布历史合并，格式与存储结构不变。
- 自测：fmt、两组 Clippy、类型检查、架构与国际化、Python 36 项通过。Vitest 167 文件 1,595 项通过，IPC 生成文件一致。Rust 全工作区 1,026 项通过、27 项忽略，另有 1 项 PDF 调度等待时间断言在并行构建时超时，该 crate 单独复跑 89 项通过。真实回收站探针手动运行通过：联接进入回收站，目标不变。
- 浏览器 + Rust 桥含重样本单轮 134/135，失败项为标签栏长按滚动 `tab-scroll-scale`，单独重复 4/4 通过，未取得单轮 135/135。新增 2 条场景。批量改名撤销场景修复前 8 次失败 7 次，修复后 8/8 通过。
- 清空回收站见 [P2-33](#p2-33)。ZIP 重名时结果提示不单独说明改名数量。[人工 QA](manual-qa.md#phase2-data-loss-qa)。

<a id="p2-33"></a>
### P2-33 · 冲突处理、编辑缺陷与清空最近删除（独立分支，2026-12-27，自测通过，待人工 QA）

承接 Phase 2 评审第二个工作包，清空最近删除经用户单独确认并入。零新增依赖、零迁移，新增一条命令 `notes_empty_trash`，契约见[架构 §3.1](architecture.md#notes-empty-trash)。

| 原问题 | 现行为 |
| :--- | :--- |
| 两个窗口改同一块后一直保存失败，也不能切页 | 显示冲突提示，可保留自己的更改或使用另一版本。只有两边都改的部分需要选择。选另一版本后可撤销取回 |
| 抓手、插入空间在块上拖动时移动块 | 工具作用于画布 |
| 首行部分加粗或加链接后拆成多行 | 连续的行内内容作为一行保存 |
| 列表、代码块内多行粘贴粘连或跳出 | 列表逐项插入，代码块保留原文，光标后的格式保留 |
| 原图删除后画布中的副本显示缺失 | 自有副本不受原件影响，读取时纠正此前误标的块 |
| JSON 格式化改变键序、丢重复键、改写长数字 | 只调整空白，逐个保留原有写法。等待期间有新输入时按最新内容重做 |
| 删除后的附件无法释放 | 最近删除可清空，需二次确认，默认焦点在取消 |
| 连续新建文件时名称丢失，建成默认名（验证中发现） | 操作完成即解除忙碌，刷新后不再从已打开的对话框取走焦点 |

- 按 ADR-010 原则 08、10、11、18：冲突按字段合并并由用户决定重叠部分，用户内容只在明确确认后抹除，墓碑保留。粘贴与冲突逻辑为独立模块，`RichTextBlock.tsx` 减少约 110 行。
- 自测：fmt、两组 Clippy、类型检查、架构与国际化、Python 36 项通过。Vitest 168 文件 1,608 项通过，IPC 生成文件一致，契约示例 9 项通过。Rust 全工作区 1,026 项通过、27 项忽略，1 项 PDF 调度等待时间断言（`synthetic_queue_wait_measurement`）在全量轮次超时，与 P2-32 同一项，该 crate 单独复跑 3 次、每次 89 项通过。
- 浏览器 + Rust 桥含重样本单轮 136/137，新增 2 条场景。失败项为大日志拖动滚动 `log-scroll-drag`，单独重复 8 次仍失败 1 次，日志查看器代码自 P2-31 起无改动。失败时滚动位置为 0，2026-12-27 查明为用例在滚动条出现后 4～5 ms 内按下，浏览器尚未响应，产品行为无误，用例已改为等待滚动条就绪。`phase2-explorer-write-ops` 修复前 10 次失败 4 次，修复后 20/20 通过。
- 已知限制：清空只能针对全部内容，不能单独永久删除一项。抹除为逻辑覆盖，不保证数据库空闲页无残留。[人工 QA](manual-qa.md#phase2-conflict-trash-qa)。

<a id="p2-34"></a>
### P2-34 · 摘录锚点统一与来源变化后回跳（独立分支，2026-12-27，自测通过，待人工 QA）

方案见 [ADR-026](adr/026-standard-anchors-for-excerpts.md)，用户已确认，含 `.ovnote` 去除本机地址。零新增依赖、零迁移，仅 `notes_append_doc_ref` 的锚点参数改为标准类型。

| 原问题 | 现行为 |
| :--- | :--- |
| 摘录坐标各格式自成一套，行号起点与书签不同 | 与阅读进度、书签同一写法。旧卡片读取时转换，未改动的记录不重写 |
| 来源一修改，卡片全部拒绝定位 | 先跳到原位置。文本在前后 2,000 行内找到唯一匹配时移到新位置，否则停在原行并提示 |
| 表格、Word 回跳后画面不动 | 定位到工作表单元格或段落，文件已打开、未打开均可。目标被筛选隐藏时提示 |
| 调整工作表顺序后指错表 | 新卡片按工作表名称定位 |
| PDF 只能到页，且会跳到下一页 | 定位到选区所在位置 |
| 刚打开的文本回跳后又回到上次阅读位置（验证中发现） | 等首次内容就绪后再跳转 |
| `.ovnote` 与 Markdown 导出带出来源的本机路径 | 导出时去除，保留名称与摘录 |

- 按 ADR-010 原则 08、09、14、18：原文坐标只有一套，未知锚点原样保留，不自动改写卡片位置，打开文件不增加读取。
- 自测：fmt、两组 Clippy、类型检查、IPC 一致性、架构与国际化、Python 36 项通过。Rust 全工作区 1,031 项通过、27 项忽略。浏览器 + Rust 桥含重样本 141 条场景分组运行，均有通过记录，未取得单轮全过；`phase2-synergy-and-ux-regressions` 失败 1 次，单独重复 6/6 通过。新增 3 条场景。
- Vitest 1,618 项，当时全量轮次有 2 至 4 项资源管理器用例失败。随后查明：侧栏进入目录 200 ms 后读取上级目录列出同级文件夹，高负载下被测试误计为重复刷新，或使按名称查找匹配到两项。产品行为无误，已改为只统计当前目录的扫描。`EXP-07a` 的 50 ms 耗时断言在高负载下仍可能超时。
- 已知限制：导出的 `.ovnote` 和 Markdown 只保留来源名称，不能直接打开原文件。[人工 QA](manual-qa.md#phase2-anchor-qa)。

<a id="phase2-webview2-check"></a>
### P2-32～P2-34 · Windows 桌面程序验收与修复（2026-12-27，AI 实测，待人工 QA）

用 WebView2 桌面程序和独立数据目录执行人工 QA 步骤，发现并修复 6 项问题。零新增依赖、零迁移、零 IPC 变更。

| 原问题 | 现行为 |
| :--- | :--- |
| 复制链接得到的副本用了目标文件夹的名字 | 内容取自目标，名称用链接自己的。系统剪贴板与 Ctrl 拖拽一致 |
| 删除最后一个页面、分区或笔记本后，多出一份默认内容 | 同时发出的请求依次处理，只建一份 |
| 连点两个页面时，后一次点击可能无效 | 以最后点击的页面为准 |
| 新建时快速输入，首字母可能丢失 | 对话框打开时即选中默认名，之后不再改动选区 |
| 操作成功的提示显示为红色错误 | 只有失败用错误样式 |
| 标签名放得下时仍被裁字、丢空格 | 完整显示，放不下时才省略前段 |

- 验收方式：文件选择框由脚本代答，录音用 WebView2 模拟麦克风，两窗口冲突为模拟。验收版关闭 LTO，不用于体积和性能结论。
- 未验：文件符号链接（当前账户无创建权限，只验了目录联接）、中文输入法、真实麦克风与授权弹窗、系统文件对话框、从 Windows 资源管理器剪切粘贴、真实双窗口冲突。

<a id="p2-35"></a>
### P2-35 · 画布对象操作、分区框、形状、表格与导出（独立分支，2026-12-27，自测通过，待人工 QA）

范围经用户确认：补齐高频缺口，不新增依赖。手绘、公式、演示、协作不在本包。零新增依赖、零迁移、零 IPC 变更。数据格式见 [ADR-025 §2.7](adr/025-infinite-canvas-notes-and-workspace-integration.md)，**随实现一并提交，尚待用户确认**。

| 类别 | 现行为 |
| :--- | :--- |
| 对象操作 | 复制、剪切、跨页粘贴并保留连线；八向缩放；`Alt` 拖动复制，`Shift` 锁定方向，`Ctrl` 不吸附；按边与中线吸附；缩放到选区；复制样式 |
| 新元素 | 带标题的分区框，移动时带着框内内容；矩形、椭圆、菱形、直线、箭头；可从电子表格粘贴的表格 |
| 连线与图片 | 箭头方向、颜色、虚线、粗细，改接端点，拖到空白处新建文字块；图片裁剪、一次粘贴多张；代码块语法颜色 |
| 输出 | 导出 PNG；打印为一页，可另存为 PDF |
| 修复 | 多选后右键操作只作用于一个块；锁定块仍可进入编辑、被插入空间推动；右键粘贴失败无提示；折线忽略连接方向 |

- 按 ADR-010 原则 04、10、12、14：几何、剪贴板、导出为画布懒加载模块内的独立文件，未知字段在修改连线样式时保留，跨页附件仍由后端校验归属。
- 自测：fmt、全工作区 Clippy、类型检查、IPC 一致性、架构与国际化、Python 36 项通过。Vitest 169 文件 1,642 项通过。Rust 全工作区 1,035 项通过、27 项忽略。
- 浏览器 + Rust 桥含重样本单轮 148/148 通过，新增 6 条场景。1,000 个块、200 条连线时平移每帧 P50 16.7 ms、P95 33.5 ms，导出 PNG 约 2.5 秒。
- 此前三轮因浏览器或测试桥启动失败中止。前两轮未记录到具体原因，第三轮为页面加载超过 30 秒，期间空闲内存最低 824 MB。用例开始前的启动失败现在最多重试两次并写入报告，用例本身失败不重试。上述 148/148 未触发重试。
- 未验：安装包体积与 Release 性能（按用户要求本次不构建）、中文输入法、系统打印对话框、从 Excel 粘贴。[人工 QA](manual-qa.md#phase2-canvas-objects-qa)。

### P2-36 · 最近提交评审修复（2026-12-27，自测通过，待 Windows 人工 QA）

以 `43c2ffc` 为基线。对应 [人工操作清单](manual-qa.md#phase2-review-repairs)，未合入主线。

- `1fc1c55` 编辑恢复按原文及 JSON 信封分别限长。12,000,000 字节 TSV 用 Rust 契约桥重启后逐字一致。2,900 层数组格式化返回 `file_too_large`，不替换编辑内容。Markdown 按字面文件名拼接，增加 Rust 内部 `NotesCasPort::create_atomic`，与 PNG 一起复用 VFS 独占创建。含井号、字面百分号和大小写冲突的四页连续两次导出，每次四个文件，逐份核对标题。
- `5436c4a` 目录写操作绑定快照、选择与条目地址，过期或缺项整批中止。浏览器模拟链接及系统剪贴板，410 项全选剪切的单项查询从 410 次降至 1 次，最后一项保留链接名。查看器与编辑器共用摘录前后各 2,000 行的边界，不完整的读取不判定唯一。越界重复项与长行隐藏重复项均经浏览器复测。
- `e8c547a` 剪切前按粘贴规则验证画布数据，表格独立解析 TSV，按起始格和最终 JSON 字节数整批校验。双窗口合并保留双方独立字段，正文与附件一同选择。浏览器注入剪贴板事件后回读存储，2,001 块在剪切和粘贴后仍为 2,001 块，27 列粘贴保留原表并提示。
- `d7a22cd` 延迟导入两张图片后立刻切页的回归测试由原页 0 张变为 2 张。PNG 和打印最多同时内嵌四张图片，报告无法内嵌的数量，新增并发同名写盘验证。整本笔记与页面的 Markdown、.ovnote 导出仍按原契约返回已导出数量，缺失附件计数需单独确认 IPC 变更。
- ADR-010 自检。写文件与恢复校验归无头 Rust，交互状态归视图，表格剪贴板规则归画布模块。未新增依赖、迁移或 IPC 字段。未改动只读查看器对编辑器的装载方式。
- 自测通过。Rust 工作区 1,038 项通过、27 项忽略，IPC 示例 9 项通过，桌面 IPC 119 项通过、7 项忽略。沙箱内 Shell COM 实例化失败，正常 Windows 会话重跑通过。Vitest 169 文件 1,653 项、Python 36 项、fmt、工作区与两端 IPC Clippy、类型检查、IPC 生成一致性、架构与 7 语种检查通过。
- 无头浏览器与 Rust 桥 23 个定向场景通过。首次未写完初始报告，原因未确认。随后两轮各 23/23。末轮千块画布平移帧间隔 P50 16.7 ms、P95 16.9 ms，PNG 导出约 1.73 秒，均为单场景观察。未验证原生剪贴板、Excel、输入法、系统打印与 Release 包体和性能。

<a id="phase2-notes-review"></a>
### P2-37 · 记事本与无限画布专项（2026-12-28，自测通过，待 Windows 人工 QA）

[本轮实现与测试](https://github.com/zgy520/omniview/compare/7af07d0...1a1ce57) · [复测命令](../tests/e2e/README.md) · [人工清单](manual-qa.md#phase2-notes-review)

- `2979b51`、`39ba129` 保护异步剪切、延迟粘贴、组合输入、自动保存和恢复中的新编辑。光标移动复用字节数，改字只扫描变更范围。修改编码或换行立即标脏，已保存时显示磁盘字节数，编辑中按 UTF-8、LF 统计。逐次回读 UTF-8 含与不含 BOM、UTF-16LE、UTF-16BE、GB18030。
- `52ecb12`、`7c4247c`、`49cc935` 保存最后一次平移，累积连续缩放，处理拖动失焦。全选仍只挂载邻近块，保留完整复制和导出。撤销后改写会丢弃旧重做分支，组合输入不留拼音，超限粘贴保留原文。共享历史中未变对象，跨窗口合并保留外部更新。
- `acd8058` 修复新内容搜索、焦点、Esc 清空和跨页定位。待视口尺寸就绪后居中一次，保留随后的手动平移。ADR-010 自检通过。交互状态仍归各视图，文档及写盘由无头核心负责，纯查看路径未提前加载编辑器。无新依赖、IPC、迁移或文件格式变更。
- `5a8224d`、`a200abc` 修正两处测试时序。剪切完成后再粘贴并比对目标字节。首次重载回归 159/160，万行目录滚动误计侧栏异步读取的上级目录。等待同级目录出现并断言恰好两个初始快照，原滚动断言保留，单测路径复跑 5/5。最终 Chrome 159 + Rust 契约桥重载全量 **160/160**，含 36 个 `phase2-*` 场景，无排除。浏览器关联清单第 1–8、10–11 项，第 9 项另跑历史基准。
- `1a1ce57` 独立 Windows 11 x64 Release，i5-14500HX，32 GiB，WebView2 159。通过实际启动、打开测试文件、编辑、保存、核对 40 字节、跨页搜索定位、正常退出及重启回读。输入法组合事件和粘贴由测试驱动注入。不同工作树标记的目录在启动前被拒绝。清理 `target/review-p237/release` 下约 1.62 GiB 中间产物后复核程序、PDFium、语言清单和安装包校验值，重跑三次启动均通过。

| 本机专项负载 | 改前 | 改后 |
| --- | ---: | ---: |
| 4,088,000 字节混合文本，移动光标 30 次 | 362 ms（单次） | 35 ms（5 次中位数） |
| 移动后再输入、撤销、重做，全量 UTF-8 编码次数 | 43 | 0 |
| 1,000 块、200 条连线，全选时挂载块数 | 1,000 | 152–156 |
| 平移 90 帧，浏览器主线程任务累计耗时 | 724 ms（3 次中位数） | 406 ms（5 次中位数） |
| 100 步历史保留堆 / 合并外部修改，Node 24 强制 GC，各 5 次中位数 | 18.80 MiB / 203.39 ms | 1.17 MiB / 8.68 ms |

- 以上两条浏览器路径复跑 10/10。平移帧间隔 P95 的中位数 18.2 ms，千块 PNG 导出中位数 1.66 秒。尚不能确认稳定 60/120 fps。Vite 内存构建相对 `7af07d0` 原始体积增加 8,812 B，逐文件 gzip 合计增加 3,639 B。NSIS 安装包 10,581,057 B（10.09 MiB），体积门禁通过。
- 最新脚本两轮首页交互标记 316、271 ms，带文件启动 303、272 ms，重启 267、256 ms，含调试开销，未确认冷启动稳定低于 300 ms。另测 6 次无调试端口启动，页面加载完成 204–229 ms，此时未测可交互。首页静置 3 秒后主进程工作集 26.51–26.94 MiB，7 个 WebView2 子进程工作集合计 351.74–354.18 MiB，含共享页重复计数。不能将主进程数字当作整套应用内存。
- Rust 工作区 1,038 通过、27 忽略，IPC 示例 9 通过，桌面 IPC 119 通过、7 忽略。沙箱 Shell COM 返回 -2，正常 Windows 会话重跑通过。Vitest 170 文件 1,660 项、Python 36 项、fmt、工作区及两端 IPC Clippy、类型检查、IPC 生成一致性、架构和七语种检查通过。系统输入法候选窗、真实跨应用剪贴板、跨屏缩放和用户验收待办，未做竞品同机对照。

<a id="phase2-notes-beside"></a>
### P2-38 · 左看右记（2026-12-28，自测通过，待 Windows 人工 QA）

范围经用户确认：分屏时原文与笔记互不顶替，摘录后知道去了哪一页。零新增依赖、零迁移、零 IPC 变更。[人工清单](manual-qa.md#phase2-notes-beside)

| 原问题 | 现行为 |
| :--- | :--- |
| 分屏时点画布卡片，原文或文件夹在画布这一栏打开，把画布盖住 | 跳转、定位、编辑、打开文件都使用另一栏。不分屏时行为不变 |
| 没有直接的分屏记录入口 | 「文件」菜单和 `Ctrl+K` 增加「在旁边打开笔记」，显示当前接收摘录的页面。画布在前台或停在首页时不出现 |
| 摘录后只提示已发送 | 提示写明页名，可前往卡片，也可更换页面。更换后的页面接收之后的摘录 |

- 更换页面先写新卡片，再按版本删除旧卡片。旧卡片已连线、或期间被改动时保留，并在提示中说明。新页写入失败时原卡片不动。
- 按 ADR-010 自检：分栏归工作区，画布只声明自己不让位；摘录仍经原有命令写入，删除沿用 P2-31 的版本校验。提示不取走焦点和选区。
- 验证中发现并修复：新命令排在阅读器命令之前，`Ctrl+K` 输入 Split 后回车不再打开 EPUB 对照。现排在阅读器命令之后，并有单元测试。
- 自测：类型检查、架构与七语种、Python 36 项通过。Vitest 171 文件 1,670 项，最终代码共跑四轮，三轮全过，一轮 `EXP-07a` 的 50 ms 断言超时，改动前基线跑一轮未出现。该用例不经过本包改动的组件，单独重复 3 次通过。未改动 Rust，未重跑其测试。
- 浏览器 + Rust 桥含重样本 160/161，新增 1 条场景，去掉修复后该场景失败。失败项 `phase2-canvas-custom-fill` 单独重复 10/10 通过，原因未查明，未取得单轮全过。
- Vite 构建产物未压缩合计增加 12,851 B，入口 9,244 B 不变。未构建安装包，未测 Release 性能与内存。

<a id="phase2-excerpt-coverage"></a>
### P2-39 · 摘录全覆盖与添加文件（2026-12-28，定向自测通过，全量待所有工作包完成后统一运行，待 Windows 人工 QA）

范围经用户确认。零新增依赖、零迁移、零 IPC 变更。[人工清单](manual-qa.md#phase2-excerpt-coverage)

| 原问题 | 现行为 |
| :--- | :--- |
| Markdown 阅读视图不能摘录 | 选中文字即可摘录，含长文分块视图。正在阅读视图时回跳仍留在阅读视图 |
| JSON、CSV、XML、配置、忽略规则、小说视图没有入口 | 右键摘录所点内容，位置落在源码行。配置中未显示的密钥只摘录键名 |
| Office 只记文件名和位置，只能从 `Ctrl+K` 触发 | 摘录单元格区域、所选文字或幻灯片文字，右键和 `Ctrl+K` 均可。表格最多 50 行、20 列 |
| 图片摘录没有画面 | 卡片带缩略图，保留旋转和翻转。来源删除后仍标明缺失 |
| 文件管理器只能拖拽到画布 | 右键「添加到画布」，每次最多 100 个文件。大音视频仅引用，文件夹不添加，提示写明未添加的数量 |

- 数据格式：`doc_ref` 的 `payload_json` 新增可省略的 `attachmentId`，指向托管缩略图。旧卡片不变，旧版本忽略该字段，见 [ADR-025 §2.7](adr/025-infinite-canvas-notes-and-workspace-integration.md)。
- 渲染后的文字与源码不同时，只有来源确实变过才在附近查找并提示。按 ADR-010 自检：各视图只说明摘录内容和源码位置，锚点换算与书签共用一处，写入沿用原有命令。
- 自测：类型检查、架构与七语种、fmt、`omniview-notes` Clippy 通过。Rust 的 notes、storage、engine、wiring 四个 crate 通过，wiring 忽略 16 项。Vitest 172 文件 1,680 项通过，其后又改了图片载入等待，只复跑相关 3 个文件 46 项。
- 浏览器 + Rust 桥新增 3 条场景，连同书签、摘录、画布相关场景共 14 条均有通过记录。重样本全量运行按用户要求中止，没有结果。
- `explorerFileOps` 的「复用选区」用例偶发失败：选中文件 150 ms 后的预览会解析地址，被断言误计。已在 `12b08267` 修正，连续 8 次通过。
- 更正：本包提交时，删除来源后的缺失状态没有存入数据库，带缩略图的摘录卡片重新打开后不再标明缺失。已在 `12b08267` 修复并补回归测试。

<a id="phase2-backlinks"></a>
### P2-40 · 文件与笔记双向关联（2026-12-28，定向自测通过，全量待所有工作包完成后统一运行，待 Windows 人工 QA）

方案见 [ADR-027](adr/027-file-and-notes-backlinks.md)，用户已确认。零新增依赖、零迁移，新增三个命令，`notes_search_notebook` 的 `notebookId` 改为可空。[人工清单](manual-qa.md#phase2-backlinks)

| 原问题 | 现行为 |
| :--- | :--- |
| 看文件时不知道哪些笔记引用过它 | 状态栏显示引用数，点选后笔记在旁边打开并定位。移动过的文件按内容标识仍能找到 |
| `Ctrl+K` 只匹配页标题 | 输入至少两个字后列出全部笔记本的正文命中，排在命令之后，选中后定位到卡片 |
| 在应用外移动或删除来源后，卡片仍显示正常 | 打开页面和切回窗口时检查，同一页间隔至少 30 秒。断开的盘或共享不标为缺失，文件恢复后标记消失 |
| 来源失效后无法指向新位置 | 缺失的卡片可重新关联，默认更新同一来源的全部卡片。内容不同时先提示 |

- 细节：引用数在文档打开 600 ms 后查询，笔记变化后更新。复制出的卡片共用仅引用附件，只更新一张时为它单独复制附件记录。重新关联不进入画布撤销历史。
- 按 ADR-010 自检：匹配、判断和写入都在引擎，界面只显示结果。检查来源时不占用数据库锁，每个盘或共享的根只访问一次，不可访问后跳过其余文件。
- 开销：临时基准，2 万张卡片，Release 构建，引用查询约 31 ms，全部笔记搜索约 165～210 ms。未测 Release 安装包体积与内存。
- 自测：core、notes、storage、engine、wiring 测试，工作区 Clippy、fmt、两端 IPC 一致性、架构与七语种、Python 36 项、类型检查通过。相关 Vitest 11 个文件 122 项通过。浏览器 + Rust 桥新增 1 条场景，连同相关场景共 6 条通过。
- `engine_integration` 的 `appended_content_keeps_bookmarks_trusted_and_edits_flag_them` 首轮失败一次，之后单独 6 次、整文件 4 次通过。推断原因是后台哈希可能先于断言完成，该用例不经过本包代码，未改。

<a id="phase2-oss-defects"></a>
### P2-41 · 开源对照缺陷 D1～D8 修复（2026-12-28，定向自测通过，按用户要求未跑全量，待 Windows 人工 QA）

范围经用户确认。零新增依赖、零迁移、零 IPC 变更。[最小样例](opensource-comparison.md#defects) · [人工清单](manual-qa.md#phase2-oss-defects)

| 原问题 | 现行为 |
| :--- | :--- |
| D1 不存在的日期被当作另一天筛选 | 标为无效条件，按文件名字面查找。前端和引擎都按日历校验，当前目录与递归搜索一致 |
| D2 小 JSON 树同名键一起展开 | 展开、分页、内嵌 JSON、括号高亮都按节点区分。左键和面包屑回到自己的父节点 |
| D3 复制未成功仍显示已复制 | 剪贴板写入成功后才提示，否则显示复制失败。覆盖 JSON（含大文件和表格）、CSV、XML、配置、忽略规则、Markdown 与 EPUB 代码块 |
| D4 粗斜体组合保存后失真 | 粗体与斜体的嵌套、部分重叠和相邻组合都能往返，编辑态与阅读态一致 |
| D5 链接目标或文字失真 | 目标保留成对括号，句末标点不计入。链接文字可带格式 |
| D6 回收站读取失败显示为空 | 显示读取失败并可重试，较早的应答不覆盖新列表。恢复失败时保留条目并提示 |
| D7 Markdown 大纲漏字、漏标题 | 标题尾标记、围栏缩进和闭合按 CommonMark 处理 |
| D8 格式命令丢失次选区 | 加粗、斜体、行内代码和链接作用于全部选区，一次撤销 |

- 细节：画布编辑态、阅读态和纯文本另存共用新模块 `inlineMarkdown.ts`，取代两份重复的正则。保存格式不变，旧笔记不改写。原先显示出多余星号的旧笔记会直接显示为粗斜体。
- 顺带变化：多选时部分已加粗，先补齐其余，再按一次全部取消。对粗体文字按斜体会得到粗斜体，不再误删一个星号。
- 按 ADR-010 自检：日期判断仍以引擎为准，前端只换算本地日界；复制反馈由共用钩子处理，各视图只提供内容。
- 自测：类型检查、架构与七语种、fmt、`omniview-engine` Clippy 通过。引擎目录测试 32 项、相关 Vitest 20 个文件 385 项通过。4,096 种粗斜体排列往返一致。浏览器 + Rust 桥新增 2 条场景，连续 3 轮通过，另有 7 条相关场景通过。
- 未测：Windows 真机、真实剪贴板占用、安装包体积与内存。Markdown 右键菜单、EPUB 选区菜单等本来就没有成功提示的复制入口未改。

<a id="phase2-oss-followup"></a>
#### P2-41 · 复核后四项补修（2026-12-28，定向自测通过，待 Windows 人工 QA）

用户确认修复 [D1、D3、D4、D5 的边界样例](opensource-comparison.md#defects)。[实机路径](manual-qa.md#phase2-oss-followup)

- D1：本地日界独立换算，圣地亚哥 2026-09-06 只有 23 小时，次日 00:30 只命中 9 月 7 日。
- D3：同一窗口使用 `writeClipboardText` 的入口共享请求代次。大 JSON 读值后若已另行复制、卸载或换文档版本，就不再提交写入。已提交给系统的写入无法撤回；其他窗口和外部程序不在此代次内。
- D4/D5：空白之间的星号优先按字面处理，同时兼容选区带首尾空格的格式。链接文字中的方括号、反斜杠按 Markdown 转义，解析标签后再还原；旧有不成对括号造成的歧义不批量改写。
- 先复现后修复：剪贴板/日期定向反例 4 个失败、画布反例 9 个失败。修复后 `pnpm --dir apps/desktop exec vitest run` 指定相关文件分两组 130/130、104/104，覆盖换版与跨栏、4,096 种格式组合。`node tests/e2e/run.mjs directory-invalid-date phase2-canvas-inline-formats json-deep-search` 3/3，画布含重启回读。`pnpm --dir apps/desktop typecheck`、`python tests/scripts/check_architecture.py` 通过。
- ADR-010：本地时间、剪贴板与画布呈现各归原模块，无新增依赖、IPC 或数据库迁移。仅前端补修，未跑全量、Windows 真机和 Release 体积/性能复测。

<a id="phase2-oss-transfer"></a>
### P2-42 · 文件搬运风险 R1～R3 修复（2026-12-28，定向自测通过，按用户要求未跑全量，待 Windows 人工 QA）

范围经用户确认。零新增依赖、零迁移、零 IPC 变更。[原依据](opensource-comparison.md#risks) · [人工清单](manual-qa.md#phase2-oss-transfer)

| 原问题 | 现行为 |
| :--- | :--- |
| R1 剪切只成功一部分，失败项也失去剪切状态；取消后已移走的项仍留在剪贴板 | 只留下失败和未处理的项，可直接再粘贴。用户选择跳过的项不保留 |
| R1 冲突对话框中途按 `Esc`，已移动的项不能撤销 | 与点「取消」一致：已移动的可撤销，未处理的保留剪切状态 |
| R2 移动结束时清掉期间新复制的文件 | 清理前核对两个剪贴板，内容已换成别的文件时不动 |
| R3 复制、跨盘移动后修改时间变成当前时间 | 文件和新建的文件夹保留修改时间，下载文件保留 `Zone.Identifier` 标记 |

- 细节：合并进已有文件夹时不改该文件夹的时间。权限继承目标目录，不复制只读属性和其他备用数据流。目标文件系统存不下时间或标记时，复制照常完成，不提示。
- 系统剪贴板被占用时，读取现在返回错误，不再当作空，收尾因此不会误清。
- 已知限制：核对与写入系统剪贴板是两次调用，间隔极短，期间复制的文件仍可能被覆盖。跨盘移动若复制完成而源文件删不掉，目标与源会同时存在，该项报告为失败，本包未改。
- 按 ADR-010 自检：文件时间与标记只在 VFS 本地适配器处理，剪贴板归属判断在前端剪贴板模块，系统剪贴板读写仍在桌面壳。
- 自测：先写失败用例再修复。`omniview-vfs` 26 项、引擎文件操作 9 项通过；类型检查、fmt、架构与七语种、`omniview-vfs` 与桌面壳 Clippy 通过。相关 Vitest 11 个文件 224 项中 222 项通过。`explorer.test.tsx` 的 2 项（50 ms 计时、窗口拉取条数）在并行运行时失败，单独运行该文件 3 轮均通过，改动前的代码单独运行也通过。
- 未测：Windows 真机、真实系统剪贴板、真实跨盘移动（用同一条复制后删除的路径代替）、FAT 与网络盘。

<a id="phase2-oss-paste"></a>
### P2-43 · 画布粘贴与笔记导出风险 R6、R8 修复（2026-12-28，定向自测通过，按用户要求未跑全量，待 Windows 人工 QA）

范围经用户确认。零新增依赖、零迁移、零 IPC 变更。[原依据](opensource-comparison.md#risks) · [人工清单](manual-qa.md#phase2-oss-paste)

| 原问题 | 现行为 |
| :--- | :--- |
| R6 从 Excel 复制的单元格在画布上粘成图片 | 空白处和右键「粘贴到此处」得到可编辑表格，文字块内得到文字 |
| R6 Word 等附带预览图的文字粘成图片 | 剪贴板同时有带格式的文字时取文字。截图、浏览器中单独复制的图片仍粘为图片 |
| R8 Markdown 导出残留 `ov-att://`，无题注的缺失图片整块消失 | 写成指向 `assets/` 的图片链接，阅读器显示为缺图，把文件放回该位置即可恢复 |
| R8 文字块另存为文件时，无题注的图片消失 | 原位置写入「[图片未包含]」，有题注的附上题注 |

- 细节：只有整份内容是一张表，且文字行数与表格行数一致时才建表格。超过 200 行或 26 列、单个单元格、网页中夹有正文的表格按文字粘贴。
- 取舍：Excel 区域不再能直接粘成图片，需要图片时在 Excel 中用「复制为图片」。图文混排时只取文字，图片不带入。
- 整页、整本导出的缺件数量见 [P2-45](#phase2-export-missing)。
- 按 ADR-010 自检：粘贴形式的判断集中在画布剪贴板模块，两处粘贴和右键菜单共用；缺图路径由导出模块决定。
- 自测：先写失败用例再修复。`omniview-notes` 24 项、`phase2_e2e` 2 项、Clippy、fmt、架构与七语种、类型检查通过。相关 Vitest 与 P2-44 合并运行，24 个文件 443 项通过。三个旧测试的剪贴板夹具补上 `getData`，断言未改。
- 未测：Windows 真机、真实 Excel、Word、WPS 剪贴板。

<a id="phase2-oss-scan"></a>
### P2-44 · 大目录继续扫描与慢搜索 R4、R5 修复（2026-12-28，定向自测通过，按用户要求未跑全量，待 Windows 人工 QA）

范围经用户确认。零新增依赖、零迁移、零 IPC 变更。[原依据](opensource-comparison.md#risks) · [人工清单](manual-qa.md#phase2-oss-scan)

| 原问题 | 现行为 |
| :--- | :--- |
| R4 目录达到内存上限后，点「继续」重扫却不多出任何项 | 不再提供「继续」，改为说明列出的数量，并提示用「粘贴路径并前往」打开未列出的项 |
| R5 慢共享上的搜索让本地搜索一直等待 | 搜索最多同时运行 2 个，其中网络位置最多 1 个，本地搜索始终有名额 |

- 取舍：两个本地搜索现在可以同时运行，机械盘上可能互相拖慢。内存上限未提高。
- 限制：指向网络的本地目录联接按本地计。阻塞中的系统调用须等它返回才释放名额，与 EXP-65 相同。
- 按 ADR-010 自检：名额与上限判断都在引擎，界面只按 `can_continue` 选择提示。
- 自测：先写失败用例再修复。引擎目录测试 34 项、Clippy、fmt、架构与七语种通过。前端见 P2-43。
- 未测：Windows 真机、真实慢速共享、真实超大目录、两个搜索并行时的磁盘开销。

<a id="phase2-export-missing"></a>
### P2-45 · 笔记导出缺件数量（2026-12-28，定向自测通过，按用户要求未跑全量，待 Windows 人工 QA）

R8 的剩余部分，IPC 变更经用户确认。零新增依赖、零迁移。[契约](architecture.md#notes-export-result) · [人工清单](manual-qa.md#phase2-export-missing)

- `.ovnote` 与 Markdown 的整页、整本导出缺少附件时，提示写明已导出的内容和缺少的数量，以警示样式显示。导出本身仍然完成。
- `NotesExportResult` 新增必返的 `missing_assets`：笔记引用了、但既未写入导出也不是外部引用的附件，同一附件只计一次。含受管文件丢失和附件记录不存在两种情况。
- 外部引用仍计入 `linked_assets_referenced`，不检查原文件是否还在。
- 按 ADR-010 自检：计数在无头导出模块完成，四个导出入口共用一个提示函数，文案沿用 PNG 导出已有的词条。
- 自测：先写失败用例再修复。`omniview-notes` 24 项、`phase2_e2e` 2 项、相关 Vitest 14 个文件 195 项、Clippy、fmt、两端 IPC 一致性、类型检查、架构与七语种通过。
- 未测：Windows 真机。

<a id="phase2-reading-order"></a>
### P2-46 · 画布阅读顺序与长文字块输入 M4、M3 修复（2026-12-28，定向自测通过，未跑全量，待 Windows 人工 QA）

范围与顺序规则经用户确认。零新增依赖、零迁移、零 IPC 变更。[原依据](opensource-comparison.md#measurements) · [人工清单](manual-qa.md#phase2-reading-order)

| 原问题 | 现行为 |
| :--- | :--- |
| M4 两个分区框并排时，导出的 Markdown 先写两个标题，再交错写内容，左框内容落到右框标题下 | 每个框的标题后紧跟框内内容，嵌套的框同理 |
| M4 同一排卡片在复制、查找、导出中有三种顺序，相差 1～2 像素就可能颠倒 | 三处同一顺序：先分区框，再按行，行内从左到右 |
| M3 长文字块每次按键都重新转换整块，P2-41 改写后又变慢 | 只转换改动的段落 |

- 细节：卡片上边与该行首张相差不超过两者中较矮一张的一半，即算同一行。跨出框边的卡片不算框内。前端与 Rust 各有一份实现，共用 `tests/fixtures/canvas_reading_order.json` 校验。
- 限制：行内固定从左到右。排在分区框之后的框外卡片，在 Markdown 中仍位于该框标题之下。跨页面的笔记搜索和引用列表仍按原坐标排序。
- 按键后同步处理耗时（2,000 段，无头浏览器，5 轮中位数）：关闭缓存 20.4 ms，开启后 5.6 ms。进入编辑后首次按键仍转换整块，约 32 ms。数字不含布局与绘制，不是 WebView2 按键延迟。
- 按 ADR-010 自检：导出顺序在无头笔记模块，复制与查找在画布模块，未涉及存储格式。
- 自测：先写失败用例再修复。`omniview-notes` 26 项、`phase2_e2e` 2 项、相关 Vitest 22 个文件 306 项、Clippy、fmt、类型检查、架构与七语种通过。随机编辑 1,500 步，结果与整块转换一致。浏览器 + Rust 桥新增 2 条场景，连同 7 条相关场景通过。
- 未测：Windows 真机、中文输入法、安装包体积。M1、M2 本包未改。

<a id="phase2-editor-selection"></a>
### P2-47 · 文本选择、复制与右键菜单关闭（2026-12-28，自测通过，待 Windows 人工 QA）

用户反馈记事本的文字选择和全选复制很难用。缺陷修复，零新增依赖、零迁移、零 IPC 变更。[人工清单](manual-qa.md#phase2-editor-selection)

| 原问题 | 现行为 |
| :--- | :--- |
| 光标所在行的不透明底色盖住选区，在一行内选字完全看不到效果，全选时光标那一行也不亮 | 当前行改用半透明底色，选区在任何一行都可见 |
| 编辑器的选区颜色规则优先级不足，实际用的是组件默认浅紫色，暗色主题下与文字几乎同色 | 四个主题各有选区颜色 `--ov-selection`，编辑器失去焦点时仍显示 |
| 点击撤销、自动换行等按钮后焦点离开正文，再按 `Ctrl+A` 不作用于正文 | 鼠标点击左侧工具按钮不再移走正文焦点 |
| 非 Markdown 文本的只读视图中，选区滚出屏幕就丢失，长文件全选只得到屏幕附近的行 | 所有文本沿用 Markdown 源码的跨屏选择：拖选、`Shift` 单击、`Ctrl+A`、右键复制和全选都取原文 |
| 编辑器和笔记侧栏的右键菜单，点击空白处不关闭 | 共用菜单组件统一处理，点击菜单外或窗口失焦即关闭 |

- 接口：用户批准 `md-source` 读取放开到所有文本格式，路由名不变。[契约](architecture.md)
- 限制：单次复制上限 64 MiB，超出时提示且不复制。日志筛选结果中仍是浏览器原生选择，只能复制已加载的行。
- 自测：新增浏览器场景 `phase2-editor-selection-visible`、`phase2-context-menu-dismiss`、`text-source-copy`，均先确认修复前失败。浏览器场景 171 条分批全部通过，Vitest 178 个文件、`omniview-viewer-text` 189 项、Clippy、fmt、类型检查、架构与七语种通过。
- 未测：Windows 真机。

<a id="phase2-desktop-findings"></a>
#### P2-41～P2-46 · AI 真机核对与补修（2026-12-28，核对结束，拖放问题待定方案）

用户授权由 AI 操作电脑。使用独立标识的 Release QA 版，真实键鼠、微软拼音、系统剪贴板、Excel 和 Word，未读写正式资料。人工清单不代为勾选。

| 真机发现的问题 | 现行为 |
| :--- | :--- |
| 剪切后列表行不变灰，拖放时目标文件夹不高亮。目录列表不带地址，旧单测的样例带地址，因此漏测 | 按所在目录和名称判断。变灰已真机复测，列表和网格均通过；高亮只有单测，真机受下方拖放问题阻塞 |
| 首次右键「粘贴到此处」，在系统授权框点「允许」后仍提示无法读取剪贴板 | 授权后自动再读一次，已真机复测。拒绝时仍提示改用 `Ctrl+V`。文本编辑器右键粘贴用同一处理，未真机测 |
| 长文字块中拖选，指针碰到底部工具栏或页面空白处时，选区跳到近千段之外 | 选区停在离指针最近的可见文字，已真机复测 6 个位置 |
| 目录过大时，「粘贴路径并前往」对未列出的文件没有反应，与 P2-44 的提示不符 | 直接打开该文件，文件不存在时提示。已真机复测 |
| 「继续加载」列出的项约 11 秒后被自动刷新丢掉，退回 20 万项 | 刷新沿用扩大后的上限。修复后真机 5 轮均保留 205,000 项，新增文件后显示 205,001 项 |
| 应用内拖放在 Windows 真机上不可用：文件拖到文件夹时刚开始就结束，收不到 `dragenter`、`dragover`、`drop`。`wry` 0.58.2 的 `webview2/drag_drop.rs` 用只接受系统文件的处理替换了 WebView2 自带的拖放 | **未修，待用户定方案**。浏览器自动测试不经过该处理，因此未发现。使用同类拖放的「拖入画布」等入口可能同样受影响，未逐一测试 |

- 真机已通过：分区框与单排顺序；2,000 段长文的英文与拼音输入、勾选、对齐、跨段删除、撤销重做、重启回读；Excel、Word 粘贴，27 列与超过 512 KiB；单块、整页、整本导出缺件；日期筛选；JSON 同名键；Markdown 大纲与多选加粗；粗斜体与链接往返；剪切部分失败、冲突时按 `Esc`、跳过、中途取消；跨盘时间与 `Zone.Identifier`；移动期间资源管理器复制的文件不被清掉；连续摘录五条；同文件双栏摘录。
- 剪贴板被其他程序占用 25 秒时，WebView2 等其释放后写入，提示「已复制」与最终内容一致。真机未能触发「复制失败」，该提示只有单测。
- 真机未测：另一个 OmniView 窗口中复制文件、Excel 图表。浏览器图片用相同剪贴板格式模拟，已通过。慢速共享、圣地亚哥时区、回收站读取故障、U 盘与网络盘没有条件。
- 自测：每项都有修复前失败的用例。相关 Vitest 35 个文件 548 项中 546 项通过，`explorer.test.tsx` 的 2 项在并行时失败，单独运行该文件 27 项全过。新增浏览器场景 `phase2-canvas-select-past-dock` 通过，类型检查、架构与七语种通过。
