# OmniView · Phase 1 只读查看器开发与优化总表

> **只读阶段记录** · 架构复审基线 `9912266`（ADR-010，运行时代码同 `38674c5`）。**A1 + A2 已验收，B1 的 TXT-02 已验收，人工验收见[独立清单](manual-qa.md)。QA-02 长时间测试暂缓。** 2026-12-29 起当前排期、合并准备与后续验证转入 [Phase 2 总表](phase2-roadmap.md#order)。下文保留原编号、当时的排期与验收结论。

[先做什么](#order) · [工作区与桌面](#shell) · [跨格式能力重构](#capability-refactor) · [文本与日志](#text) · [大日志专项](#large-log-qa) · [Markdown](#markdown) · [JSON 与 CSV](#data) · [图片](#image) · [PDF](#pdf) · [EPUB](#epub) · [Office](#office) · [性能、截图与质量](#quality) · [验收标准](#acceptance) · [历史与实测](#baseline)

<a id="order"></a>
## 1. 先做什么

<a id="oss-review"></a>
**2026-12-28 · [P2-41 边界补修](phase2-roadmap.md#phase2-oss-followup)**：D1 分别计算两个本地日界，D3 大 JSON 值读取完成后复核复制请求和视图版本再写入。定向自测通过，待 [Windows 复核](manual-qa.md#phase2-oss-followup)。

**2026-12-28 · 开源对照复核（D1～D3 已在独立分支修复，定向自测通过，待 Windows 人工 QA）** · [样例、源码与核对标准](opensource-comparison.md#defects)。EXP 筛选将无效日期进位到另一天（D1）、小 JSON 树同名键共享展开状态（D2）、复制未成功仍报已复制（D3），修复与自测见 [P2-41](phase2-roadmap.md#phase2-oss-defects)。[目录容量与继续扫描](opensource-comparison.md#measurements)、远程搜索隔离待验证；[各查看器对照](opensource-comparison.md#readers)按原模块和 CAP-01～09 评审。[Windows 复核](manual-qa.md#phase2-oss-defects)未执行。未更改原批次、暂跳项或验收状态。

独立分支四模块协同复测、P2-30 与 P2-31 并发保护及 P2-36 评审修复涉及共用组件，结果见 [Phase 2 总表 §12](phase2-roadmap.md#phase2-integration-review) 和 [P2-37 记事本与画布专项](phase2-roadmap.md#phase2-notes-review)、[P2-38 左看右记](phase2-roadmap.md#phase2-notes-beside)。不改变主线验收状态。

**2026-12-26 · [v0.4.0 发布](https://github.com/zgy520/omniview/releases/tag/v0.4.0)** · 已获发布授权，更新说明见 [CHANGELOG](../CHANGELOG.md)。本地类型检查、架构与国际化检查、制品固定值测试（5/5）通过。安装包及校验文件由 Release 工作流生成，Windows 升级和人工验收见 [QA 清单](manual-qa.md)，尚未签收。

**2026-12-26 全面评审与 Phase 1 UX/质量修复（S0 + S1，自测通过，待 Windows 人工 QA）** · 基于 O'Reilly/Digital 知识库、外部标杆与全栈审计完成 Phase 1 六切片收口（零新增依赖、零迁移、零 Phase 2 代码）：① [index.css](../apps/desktop/src/index.css) 补齐 Tailwind v4 `@custom-variant dark` 绑定 `[data-theme="dark"]` 并在 `@media print` 隐藏 `.ov-tabbar`，[ShellErrorBanner.tsx](../apps/desktop/src/components/ShellErrorBanner.tsx) 迁移至 `--ov-*` 语义色（解决浅色系统开暗色模式时 14 处组件及错误横幅失配）；② [ExplorerView.tsx](../apps/desktop/src/components/explorer/ExplorerView.tsx) 经 `ViewerStatusItems` 合并入 [ShellStatusBar.tsx](../apps/desktop/src/components/shell/ShellStatusBar.tsx)，消除双底栏并释放 26 px；③ 修复 [ImageViewer.tsx](../apps/desktop/src/components/ImageViewer.tsx) 命令面板错标（`R`/`Shift+R`/`F5`）、移除 [TextViewer.tsx](../apps/desktop/src/components/TextViewer.tsx) 重复 `text-print`、补全 Explorer 命令快捷键提示，并将 `shortcutOverrides` 接通速查表、命令面板、右键菜单与首页，速查表新增 Explorer 分组及缺漏键位；④ 统一顶部 `File`/`View` 菜单与文档栏能力（PPTX/XLSX 接入 `ViewportFitController.print` 并统一 `.ov-searchbar`），移除 EPUB 单项 `⋯` 菜单将分屏提至首层并限制排版弹层高度，消除 PDF 概览双 Tooltip 并统一文档栏为 `.ov-md-tool`；⑤ [Icons.tsx](../apps/desktop/src/components/Icons.tsx) 统一至 `16×16 @ strokeWidth 1.4`、合并重复图标、新增 `IconAlwaysOnTop` 与 `⌘` 命令图标、为 `FileTypeBadgeIcon` 增加语义图形（符合 WCAG 1.4.1）并清零裸 Emoji/Unicode/内联 SVG；⑥ [quickAccess.ts](../apps/desktop/src/components/explorer/quickAccess.ts) 新增 `flushQuickAccess()` 并在退出前等待落盘（`directory-privacy` 5/5 连续通过），新增 `a11y-dark-theme-and-chrome` E2E（零未命名交互控件、浅色系统下暗色变体生效、单底栏、速查表与图片快捷键），[.github/workflows/ci.yml](../.github/workflows/ci.yml) 升级 Node 22 并接入 4 项核心无头 E2E 门禁。验证：`tsc --noEmit` 0 错，双端 `ipc:check` 通过，Vitest 147 文件 1,457 项通过（全量首轮 3 项已修复/复测 102/102 通过），`vite build` 2.12 s，`check_architecture.py` 0 违规，Python 34/34 通过，默认 E2E 113/113 通过（全量 111/113 + 更新后 `directory-recursive-conditions`/`directory-views` 2/2 通过，滚动 10–200 页签 0 帧 >33 ms）。Windows 真机视觉、缩放、讲述人与 Phase 2 写/编/删/记事本前置 ADR 待后续集中 QA 与 Gate 1 审批。

**2026-12-25 发版前优化** · [QA-08 复测](#rc-opt08)已修复双栏误触、状态混显、EPUB 遮字及订阅档位翻译，暂用 0.4.0 待发布。文本首窗已加速。用户确认暂缓处理冷启动和 10 万行 XLSX 混合场景耗时波动，两项均不阻断本次发布。保留[原始记录](#rc-cd6fa9f)，待 Windows 集中人工 QA，未进行 QA-07 签收或发布。

**当前安排** · 2026-12-20 用户确认 [A1 + A2 联合验收通过](#a1-a2-recheck)。B1 的 [TXT-02 显示空白字符](#text) 已验收，B1 其余各项已自测提交，待集中人工 QA。B2 的 QA-03、PDF-02、PPT-03、KEY-02 已自测，IMG-01 非提权复测待补，C1 的 MD-01、DOC-01 已自测；XLS-02、PPT-01、XLS-03 于 2026-12-20 按用户决定暂时跳过（Office 相关，未验收，后续再排）；MD-02 已于 2026-12-20 经用户审批完成验收补强与最小修复，自测通过待人工 QA。PDF-04 已于 2026-12-20 经用户审批完成评估：未证实需改多 worker 进程模型，调度/池层排队缺陷已最小修复，自测通过待人工 QA。OPEN-03 已于 2026-12-20 经用户审批完成独立临时预览与焦点恢复，自测通过待人工 QA。EPUB-01 已于 2026-12-20 经用户审批完成验收补强与最小修复，自测通过待人工 QA。EPUB-04 已于 2026-12-20 经用户审批完成验收补强与最小修复，自测通过待人工 QA。PDF-01、IMG-04、JSON-01 已于 2026-12-20 经用户审批完成验收补强与最小修复，自测通过待人工 QA（IMG-01 非提权复测仍待补）。2026-12-20 按用户决定将 D1 合并为 2 批执行，并跳过 `DOC-02` 及后续全部 Office 优化项（`PPT-02`、`XLS-04`、`XLS-05`、`DOC-03`、`PPT-04`–`06`）。D1 第 1 批（`TXT-03`、`IMG-02`、`MD-03`）已于 2026-12-20 经用户审批完成实现/补强与全栈真引擎 E2E 验证（`d1Batch1E2e.test.tsx`，人工 QA 精简为 3 项目视/系统打印预览复核），待集中人工 QA。D1 第 2 批（`WS-04 → IMG-03 → TXT-04 → UI-01`）已于 2026-12-20 经用户批准 Gate 1（[ADR-019](adr/019-readonly-diff-compare-and-dual-open.md) 与 `UI-01` 方案）完成实现，自测通过待集中人工 QA（未验收；`IMG-01` 非提权复测仍待补，`WS-02` 仍自测待人工 QA）。D2 的 `EPUB-02` 已于 2026-12-20 经用户审批完成验收补强与最小修复，自测通过待人工 QA。`EPUB-03`（本地语音朗读）于 2026-12-20 按用户决定暂时跳过（未验收，后续再排）。`LOG-01` 已于 2026-12-20 经用户审批完成评估与最小修复，自测通过待人工 QA。`CSV-01`（CSV/TSV 大表交互与排序精度）于 2026-12-20 按用户决定暂时跳过（未验收，后续再排）；`XLS-04` 为已跳过的 Office 项。`UI-02`（关于与默认应用引导）已于 2026-12-20 经用户审批完成验收补强与最小修复，自测通过待人工 QA，D2 到此走完。`IMG-06`（相机 RAW 快速预览）已于 2026-12-20 经用户审批完成评估与内嵌预览最小实现，自测通过待人工 QA（真实相机样本覆盖未验证）。`IMG-07`（Illustrator SVG 兼容）已于 2026-12-20 经用户审批完成受限策略复核与收紧，自测通过待人工 QA。`IMG-08`（PSD 合成图预览）已于 2026-12-20 经用户审批完成评估与合成图最小实现，自测通过待人工 QA（真实 Photoshop 样本覆盖未验证），E1 到此走完。`PDF-03`（签名与签章只读信息）已于 2026-12-20 经用户审批完成分期只读实现，自测通过待人工 QA（真实签名样本覆盖未验证）。`PDF-05`（DPI 自适应缓存）已于 2026-12-20 经用户审批完成代码级评估与最小修复，自测通过待人工 QA（QA-02 仍暂缓，真实跨屏/DPR 手感未验证）。`PDF-06`（位图编解码成本）已于 2026-12-20 经用户审批完成合成拆测与 BGRA→RGB 最小修复，自测通过待人工 QA（QA-02 仍暂缓，WebP 无损换格式为推荐档位待另行批准）。`EPUB-05`（SMIL 媒体叠加）已于 2026-12-20 经用户审批完成评估与有界最小实现，自测通过待人工 QA（前置 `EPUB-03` 朗读仍暂时跳过未复活，真实有声书样本覆盖未验证）。`EPUB-06`（排版细项与辅助阅读）已于 2026-12-20 经用户审批完成复核与最小修复，自测通过待人工 QA（页眉页脚、独立色温/亮度、字体导入未实现并已记录）。`EPUB-07`（书内搜索深化）已于 2026-12-20 经用户审批完成复核与最小修复，自测通过待人工 QA（真实大书/日文/法文样本与 WebView2 高亮手感未验证）。`EPUB-08`（兼容性与无障碍补差）已于 2026-12-20 经用户审批完成复核与最小修复，自测通过待人工 QA（真实日文竖排/固定版式/无障碍标注样本未验证）。`EPUB-09`（大书与超大章节性能）已于 2026-12-20 经用户审批完成复核与最小修复，自测通过待人工 QA（真实大书/有声书样本与 WebView2 手感未验证）。`LOG-02`（纯 CR 与 gzip 大文件成本）已于 2026-12-20 经用户审批完成评估与最小修复，自测通过待人工 QA（打开阶段取消为架构级记录待另行批准，真实大日志样本未验证）。`TXT-05`（Unicode 正则属性）已于 2026-12-20 经用户审批完成评估与最小修复，自测通过待人工 QA；后端 workspace 开启 `unicode-gencat`+`unicode-script` 档（独立无头/FFI 构建实测增量 +102,256 B，桌面构建经 `tauri-utils` 依赖统一合入 `regex/default` 含 `unicode-bool`，故桌面端 `\p{Alphabetic}`/`\p{Emoji}` 均可用，`\p{InvalidProp}` 仍报错呈现）。`QA-04`（截图、贴图与托盘实机）已于 2026-12-20 经用户审批完成代码级复核与最小修复，自测通过待人工 QA（Windows 多屏/热键/托盘实机与时延指标未验证，见人工清单），E2 到此走完。`QA-05`（桌面兼容复核）已于 2026-12-20 经用户审批完成代码级复核与最小修复，自测通过待人工 QA（Windows 10/11、WebView2 版本、讲述人、高对比度与 macOS/Linux WebKit 实机未验证，见人工清单）。`QA-06`（跨格式回归与发布体积）已于 2026-12-20 经用户审批完成本机 Linux 回归与代码级检查，自测通过待人工 QA（Windows 安装包体积、随包 PDFium 与双击关联须实机/发布构建）。下一项为 F 的 `QA-07`（阶段验收，待验证，开始前须经用户审批；须用户逐项确认/裁定自测项与未达标项，未验证不能写通过）。BOOT-03 保留现状，[QA-02](#qa-02) 暂缓追加长时间测试。

**所有切片的架构约束**：用户已确认 [ADR-010 · 长期架构方向](adr/010-long-term-architecture.md)。需求取舍、方案、实施和验收按其[审阅规则](adr/010-long-term-architecture.md#review)核对适用原则。尤其注意视图与会话分离、来源版本与原文坐标、输入焦点、资源回收和纯查看成本。长期方向不新增排期或实施授权。

**初期设计取舍（2026-12-18，用户确认）**：以新数据的正确性、清晰归属和长期维护成本选择模型，允许直接调整不合适的 Schema 和接口。历史数据兼容暂不作为选型或本轮验收前提，不为旧记录推断意图、建设双写或长期维护两套读写路径。新模型写出的数据仍须通过重启恢复、并发和失败验证。既有数据库的实际处置另行确认，迁移仍遵守[架构契约 §4.1](architecture.md#41-连接初始化与迁移铁律)。

**怎么看表**：模块表是每项任务的唯一记录。按下表批次、从左到右选取前置条件已满足的任务。优先级表示紧迫性，批次表示实际建议顺序；小／中／大表示改动范围，不是工期。编号永久保留，不因调整顺序重排。

| 批次 | 依次推进的任务编号 | 这批结束时应能看到什么 |
| --- | --- | --- |
| B1 · 共用基础 | HOME-02 → PERF-01 → WS-05 → WS-02 → OPEN-01 → OPEN-02 | 先验证单栏换绑和可见会话预算，再并排阅读两个不同文档；交付收藏和剪贴板临时预览。 |
| B2 · 交互与实测 | [QA-02](#qa-02)（长测暂缓） → IMG-01 → QA-03 → PDF-02 → PPT-03 → KEY-02 | 复核资源占用与测试稳定性；交付滚屏、演示工具和改键。 |
| C1 · 大文件骨架 | MD-01 → DOC-01 → XLS-02 → PPT-01 → MD-02 → XLS-03 → PDF-04 | 先统一定位与取消规则，再做分段阅读、表格排序筛选；尽早决定 PDF 是否需要改并发架构。 |
| C2 · 多视图与导航 | OPEN-03 → EPUB-01 → EPUB-04 → PDF-01 → IMG-04 → JSON-01 | 快速预览、全书定位、高清选区复制、多页 TIFF 和大 JSON 搜索有明确的首版边界。 |
| D1 · 对照与定位 | 第 1 批 TXT-03 → IMG-02 → MD-03（DOC-02 跳过）→ 第 2 批 WS-04 → IMG-03 → TXT-04 → UI-01 | 正文可打印，文本与图片可对照；跨段跳转、修订和独立视图位置正确。 |
| D2 · 格式常用操作 | PPT-02 → EPUB-02 → EPUB-03 → LOG-01 → CSV-01 → XLS-04 → UI-02 | 演示稿可总览、书籍能自动滚屏和朗读；查表、打印、日志分析与应用信息更易用。 |
| E1 · Office 与图片深化 | XLS-05 → DOC-03 → PPT-04 → PPT-05 → PPT-06 → IMG-05 → IMG-06 → IMG-07 → IMG-08 | 补齐 Office 展示与打印，按样本确定新增图片格式的可行范围。 |
| E2 · 专项兼容与性能 | PDF-03 → PDF-05 → PDF-06 → EPUB-05 → EPUB-06 → EPUB-07 → EPUB-08 → EPUB-09 → LOG-02 → TXT-05 → QA-04 | 验证签章信息、高清成本、书籍兼容、日志和截图；对无收益或不适合内置的方案记录结论。 |
| F · 整体验收 | QA-05 → QA-06 → QA-07 | 实机、跨平台兼容性和发布指标各有结论；未通过项保留编号和复测条件。 |
| CAP · 跨格式能力重构 | [CAP-01～09](#capability-refactor)：先设计 PDF / EPUB 查找样板；打印、缩放、导航分别确认；其余按真实使用方局部提取。 | 新格式通过适配器复用既有行为，同文件双开不串状态。只迁移 Phase 1 已有功能，登记不等于开工。 |
| EXP-A · 资源管理器阶段 A（独立分支） | EXP-01 → EXP-22a → EXP-02 → EXP-03 → EXP-07a → EXP-06a → EXP-08a（EXP-05a 在 EXP-02 后） | 目录与文档同栏、最小闭环验证四件事；设计与 Gate 1 裁定见 [resource-explorer.md](resource-explorer.md)，QA-07 不是其前置、阶段 1 不关闭。 |
| EXP-B · 资源管理器阶段 B 核心（独立分支） | EXP-04 → EXP-05 → EXP-06 → EXP-07 → EXP-08 → EXP-09 → EXP-10a → EXP-22b | 导航历史、多目录、缓存恢复、筛选语法、预览转正、快速访问、Ctrl+K 聚合与竞争力复测；全部自测待人工 QA，Windows Explorer 对照未测待验证。 |

### 哪些决定要提前做

| 先确定的规则 | 受影响的后续功能 | 如何避免返工 |
| --- | --- | --- |
| 视图与文档身份、焦点归属、资源预算 | 双栏、多窗口、同文件双开、Diff、并排选片、演示者视图 | 单栏先分离视图与会话，再验证异文档双栏；跨窗协调和同文件共享分别验收。见[场景归属](#workspace-scenarios)。 |
| 内容版本与文件状态 | 外部变更、属性、收藏、重载与临时预览 | 查询报告差异，读取时核对实际对象，刷新成功才换基线。收藏和临时预览不能借用活动会话查询任意 URI。 |
| 查找与展示坐标 | 跨表查找、行排序/筛选、打印；Markdown 与 DOCX 分块导航 | 查找结果从第一版起引用原表和物理单元格；文档跳转保存原文位置，不依赖当前 DOM 元素或可见行号。 |
| 命令作用域与键位冲突 | 速查表、自定义快捷键、演示与 Explorer 预览 | 先定分发优先级和保留键，再接入新入口；输入框、IME 和系统热键单独验证。 |

### 排序与依赖规则

- **P0**：正确性、性能红线、会影响多个模块的前置决策。**P1**：日常高频操作或明显体验缺口。**P2**：专项兼容、低频增强或收益需要实测的方案。这里的 P2 仍属于 Phase 1。
- **先保护已有查看体验。** A1 验证单窗正确性并打通属性查询，A2 确定读取、刷新和命令边界。FILE-04 按格式独立验收，不要求五类同时完成才交付某一格式的刷新提示或跨表查找。B/C 批逐步验证分屏与多窗口。
- **依赖只挡相关任务。** 实机环境不可用时记录阻塞并继续下一项；环境就绪优先补测。新发现的崩溃、错读、状态丢失或发布阻断提升到 P0。改排序时同步修改批次，不在别处再建一份清单。
- **状态**：待开发、待设计、待评估、待验证均在有效队列中。待设计先确定接口和验收边界；待评估先用样本证明价值，记录采用或不采用的理由；待验证指已有实现或测量工具。开工后改为「实施中 → 待验收 → 已完成」，阻塞时写明原因和解除条件。进入队列不等于批准实现、依赖或架构变更，按 [工程契约 §8](../AGENTS.md) 执行。

<a id="shell"></a>
## 2. 桌面、首页与工作区

| 编号 | 优先级 / 规模 | 状态 | 任务与验收要点 | 前置 |
| --- | --- | --- | --- | --- |
| HOME-02 | P0 / 中 | 自测通过，待人工 QA | **常用文件收藏与置顶**。与固定标签分开；跨重启保留，移除、文件失效、清空历史与隐私模式行为明确。前端基于 `prefs_get`/`prefs_set`（`home.favorites`，上限 50，零新依赖/零迁移）实现 `favorites.ts`、`HomeFavorites`、`HomeRecentFiles` 星标、右键收藏与 7 语种文案；清空历史不删主动收藏，隐私模式仅展示叶子名且不自动写入。2026-12-20 在 `258e752` 复核，首页、历史及布局等 6 个文件 78 项通过。隔离 Windows 引擎及 SQLite 实测，`home.favorites` 写入、读取和重启后读取均报 `unknown_preference_key`，对照 `close_to_tray` 可成功保存并恢复。引擎未登记该键，前端忽略写入失败，收藏仅留在当前窗口。已登记为 DeviceLocal，按文件名显示，保存成功后更新列表，失败反馈错误。窗口聚焦重读，同源窗口通过 Web Locks 串行读取最新列表并应用明确操作；缺少 Web Locks 时仅保证单窗串行。隔离 SQLite 验证清历史、置顶恢复及移除后重启；Node 双模块 80 次并发操作通过。Rust 工作区 708 通过、21 忽略，IPC 106 通过、6 忽略，前端 920、Python 27 通过，格式、Clippy、类型、架构检查通过。待 WebView2 双窗与重启验收，未重测包体及 RSS。 | [HOME-01](#home-01) |
| FILE-01 | P0 / 中 | 已完成（用户验收通过） | **统一文件状态读取**。复用 VFS，按文档和已接管内容版本提供大小、时间、身份依据和可用性。异步、有界、可取消，兼容临时及无时间戳来源，不向 UI 传裸路径。已按[设计](#file-01)与[运行时方案](#file-01-runtime)实现（`CoreCommandMap` 25 → 26，`doc_get_resource_status`）；2026-12-19 验收核查发现阻断项后已做最小修复（协调器生命周期、基线强绑定、本地观察一致性、弱证据连续读取 fail-closed、交付围栏与窗口归属）。完整哈希分类（ADR-009 场景 07 的完整摘要分支）延期：查询不得发起全量哈希且观察不携带当前完整摘要，现行保守返回 `Indeterminate`，验收范围相应缩小；不同权限合并且已按内部 `ProbePolicy` 分离。 | — |
| FILE-02 | P0 / 中 | 已完成（用户验收通过） | **外部变更感知**。聚焦、切回标签和读取受阻时合并提醒，覆盖改写、替换、删除和权限变化；忽略、刷新失败不换基线。重载按原文坐标恢复，越界校正，失效时明确回退。与 Tail、Markdown 刷新和 gzip 快照协调，同一变化只接管一次。已实现 `externalChangeRegistry`、`useExternalChangeMonitor`、`ExternalChangeBanner` 与 7 语种文案；FILE-04 已把受阻信号接口统一为 `source_changed`、`missing`、`sharing_violation`、`access_denied`，invoke 错误与 fetch 型资产协议（409 + `X-Omniview-Error-Reason`）均可通知注册表。2026-12-20 验收修复：Tail/Markdown 同会话接管推进引擎基线与内容代次，避免接管后重复提醒/双重接管；Tail 与 Markdown owner 可共存并广播已消费 poll；读取受阻 reason 与 pending intent 在探针失败/取消/休眠后保留，双栏可见文档均监控，触发冷却合并且长探针期间的新触发补查；改写/替换/删除/权限/锁/不确定分类与七语种文案补齐，属性面板观察与横幅一致；忽略签名含创建时间，刷新成功只清同签名横幅、期间新变化保留，失败不换基线；文本行与 Office 单元格恢复越界夹紧，PDF 页/EPUB 章节沿用既有夹紧；`<img>` 型 PDF 页面/图片瓦片失败触发状态复核（不读响应头、不直接误报）。残差：同大小同 mtime 原地改写、换入又换回、弱证据 fail-closed 与完整哈希分类延期同 FILE-01/04。 | FILE-01；受阻联动须相应 FILE-04 路径通过 |
| FILE-03 | P1 / 小 | 已完成（用户验收通过） | **通用属性**。作为首个可见消费者，`Alt+Enter` 补齐文本与 Office；从规范 URI 展示位置，区分本次观察的大小、时间与打开时的格式、编码、已知指纹。未知不伪造，关闭面板取消请求，切换文档不串结果。保留 PDF、EPUB、EXIF 专有属性，不为显示指纹阻塞打开。已实现 `DocumentPropertiesModal`（7 语种词典 + 文本/Office `Alt+Enter` 与 `openProperties`）；2026-12-19 验收核查已补入口/状态/取消/布局证据并做最小修复（后台确认的 canonical hash 实时显示、文本编码未知显式显示未知、快捷键绑定随文档更新）。文件菜单/右键不设属性入口为既有分层：文档级属性在文档栏、命令面板与 `Alt+Enter`；模态打开时以 `Esc`/关闭按钮退出，与 PDF/EPUB 一致。 | FILE-01 |
| FILE-04 | P0 / 大 | 已完成（用户验收通过） | **按需读取的版本核对**。2026-12-19 已逐格式审计并做最小修复：大文本 Tail 增长重绑、搜索/insights 与在途块/索引核对、身份轮转识别；图片弱证据缓存标记不再共享复用，sibling 缩略图改强标记；EPUB 大文件与 Office 冷表不再常驻 reader 绕过核对，搜索/meta/公式受阻理由透传；PDF 流式后端未缓存操作前后复核、小快照有界读后复核、worker 重试保留已验证快照、锁/删除理由分类；资产协议保留受阻理由供 FILE-02 接口识别。残差：同大小同 mtime 原地改写、换入又换回不可靠现有证据排除；弱证据活来源连续读取 fail-closed，未变文件也可能无法深滚。 | FILE-01 |
| WS-05 | P1 / 大 | 自测通过，待人工 QA | **单栏视图身份迁移**。按 [ADR-012](adr/012-visible-session-budget-and-view-identity.md) 在 `appStore` 落地 `viewBindings`（稳定 `viewId` + `bindingGeneration`）与 `viewportFitRegistry`/`commandRegistry` 的 `ByView` 寻址；重载/唤醒只换绑定与递增代次，关闭即清理。 2026-12-20 修复恢复列表重复时误关保留会话及重复关闭，补休眠唤醒和迟到换绑回归。类型检查与 6 文件 56 项通过。 | WS-01、KEY-01 |
| WS-02 | P1 / 大 | 自测通过，待人工 QA | **跨文档双栏分屏**。先并排两个不同的已打开文档，支持调宽、切焦点、交换和退出。已通过 ADR-005 在 `doc_set_active` 扩展可选 `visibleDocIds`（同步 `PERF-01` 可见集合），落地 `appStore` 双栏不变量（异文档、换绑、关栏升格、比例夹紧 `[0.25, 0.75]`）、`SplitPaneContainer`（拖拽/键盘调宽、交换、退出）与 7 语种文案；状态栏跟随目标栏。2026-12-20 修复主栏唤醒失败时另一栏被整页占位遮住的问题，交换两栏仍可查看健康文档。类型及 5 文件 83 项通过。 | WS-01、KEY-01、PERF-01、WS-05 |
| WS-03 | P1 / 大 | 已完成（用户实测通过） | **多窗口与标签拆出**。已按 [ADR-016](adr/016-multi-window-and-tab-detach.md) 实现 `window_registry.rs`、`windowHandoff.ts`，完成 `window_claim_tab`、`window_detach_tab`（带 `payload_json` 创建副窗 + 失败回滚）、`window_accept_handoff`（定向向源窗发送 `omniview://window-handoff-committed`）、`window_take_handoff_payload`、`window_rollback_handoff`、`window_check_write_guard`、`window_update_demand`（聚合 `SessionDemand` 下推引擎）的 IPC/契约接线及副窗独立关闭/销毁回收；前端已在标签右键菜单接入“移至新窗口”、副窗启动接收（不抢占启动队列/会话恢复）与跨窗需求同步；请求号按窗分段，拆出沿用原视图 ID。副窗先挂载再确认，重复交接被拒绝，源窗 15 秒超时回滚。桌面壳合并各窗 URI 和固定项，已测同序号交错写入与 SQLite 重启恢复。 | WS-01、WS-02、WS-06 |
| WS-04 | P2 / 大 | 自测通过，待人工 QA | **同文件双开**。已按 [ADR-019](adr/019-readonly-diff-compare-and-dual-open.md) 与 [D1 第 2 批审阅单](#d1-batch2-design) 实现（`8c2443e`）：每实例独立 `doc_id`/`viewId`/视图状态（图片复用 `DecodedImagePool`），`replaceTab` 允许同源重载、拒绝移至另一 URI；`pinnedDocIds` 按实例固定（派生 `pinnedUris` 兼容）、`closedTabs` 上限 20 存视图状态并可在幸存实例旁重开副本；标签栏与分屏头 `#1`/`#2` 徽标，`memory://ephemeral/` 禁双开，零迁移/零新依赖。`ws04DualOpen.test.tsx` 14 项覆盖双开独立性、分屏双开、固定/关闭恢复、徽标入口与重启恢复双实例（含启动文件只覆盖一份快照）。双开手感与重启恢复双实例待 Windows 实机。 | WS-01、WS-02、WS-06；复用须相应 FILE-04 路径通过 |
| KEY-01 | P0 / 中 | 设计已验收（ADR-011） | **快捷键与命令作用域 ADR**。复用命令注册表和 `shortcut.ts`；确定全局、当前窗格、弹层、编辑框、IME、键盘布局和冲突规则，速查表与命令面板同源。已验收 [ADR-011](adr/011-shortcuts-and-command-scope.md)。 | WS-01 |
| KEY-02 | P1 / 中 | 自测通过，待人工 QA | **自定义快捷键**。已按 [ADR-011](adr/011-shortcuts-and-command-scope.md) 实现 `customShortcuts.ts`、`ShortcutBindingsSection`（设置内录入/重绑定/冲突提示/恢复默认/`shortcuts.overrides` 持久化，保护系统保留键、排除 `AltGraph`）；`Ctrl+W`/`Ctrl+R` 已在 `WS-02` 下定向到 `focusedDocId`。 2026-12-20 修复引擎拒绝快捷键偏好、写入失败未反馈和单项重置冲突。SQLite 重启恢复与重置已验证。本轮全量 Rust 709 通过、21 忽略，IPC 106 通过、6 忽略，前端 928、Python 27 通过。格式、Clippy、类型、架构检查通过；未重测安装包、RSS。 | KEY-01 |
| OPEN-01 | P0 / 中 | 自测通过，待人工 QA | **临时只读资源与快速预览入口**。已按 [ADR-013](adr/013-ephemeral-memory-resources-and-quick-preview.md) 实现 `MemoryVfsProvider`（`memory://ephemeral/`，8/16/32 MiB 硬限、不可变快照无时间戳无裸路径、关闭即释放）、引擎历史/SQLite/快照隔离及二进制 IPC `doc_open_ephemeral`（零新依赖/零迁移）。Explorer 空格入口另见 `OPEN-03`。 2026-12-20 修复临时资源的文件菜单、右键菜单和命令面板仍提供磁盘操作的问题。Rust 内存相关 4 项、前端 5 文件 100 项及类型检查通过。 | WS-01、KEY-01 |
| OPEN-02 | P1 / 中 | 自测通过，待人工 QA | **首页 `Ctrl+V` 临时查看**。已实现 `clipboardPreview.ts` 与首页 `paste` 监听（支持 PNG/JPEG/WebP/BMP 与 JSON/XML/日志/纯文本自动嗅探，8/16 MiB 超限与不支持类型提示，不拦截输入框/弹层粘贴，关闭即释放且不写入历史/快照/收藏）。2026-12-20 限制 UTF-8 编码缓冲，补齐空粘贴反馈及可编辑区保护。原生剪贴板测试 1 项、前端全量 925 项、类型及架构检查通过。 | OPEN-01 |
| OPEN-03 | P1 / 大 | 自测通过，待人工 QA | **Explorer 空格预览**。已按 [ADR-017](adr/017-explorer-spacebar-quick-preview.md) 实现 `explorer_preview.rs`（默认关闭、零 `windows` crate 依赖；开启后启动 `WH_KEYBOARD_LL` 轻量钩子线程，经前台类/编辑框/修饰键/长按快速守卫后在 STA 线程通过 `Shell.Application` `IDispatch` COM 读取单选文件路径并转规范化 `ResourceUri` 投递；关闭或退出即卸载钩子并回收线程），COM 与重试已移出钩子消息线程，只投递最新有效请求。去除路径日志，多标签选区有歧义时放弃投递。2026-12-20 补齐独立临时预览：专用预览事件投递（前端未就绪时丢弃、不回放为正式打开），引擎 `preview` 隔离打开不写最近/绑定/阅读状态/书签，前端预览标签不进工作区快照/关闭历史/收藏，Esc/再次空格关闭并恢复 Explorer 焦点，Enter 转正式标签才记历史，换选替换旧预览且迟到结果不串。真实 Explorer 钩子、COM、焦点恢复与实机 RSS 待人工 QA。 | OPEN-01、BOOT-02 |
| UI-01 | P1 / 中 | 自测通过，待人工 QA | **一致性与无障碍补差**。已按 [D1 第 2 批审阅单](#d1-batch2-design) 修复 6 项缺口（`96146da`）：①纯文本章节大纲按需入口（CJK/英文/编号标题探测、上限 600 项）与 `loading`/`empty`/`too_large`/`ready` 4 状态；②`codeOutlineOpen` 按文档持久化；③右侧停靠标题对称 `px-8`、浮层单层 `Esc` 关闭/窄屏跳转自动收起/焦点归还把手；④`PdfSidebarPanel` 页签方向键/Home/End 切换与 RTL 拖拽方向 `dirSign` 修复；⑤`.ov-md-toc-handle` 高对比 `:focus-visible` 与粗指针触控热区；⑥七语长文案/RTL/布局守卫与打印隐藏 chrome。`ui01Consistency.test.tsx` 10 项及 `layoutGuard.test.tsx` 增补覆盖。RTL 拖拽、窄屏浮层与触控热区、打印预览待 Windows 实机。 | KEY-01 |
| UI-02 | P2 / 小 | 自测通过，待人工 QA | **关于与默认应用引导**。`SettingsModal` 的 `AboutSection.tsx` 展示版本（构建期注入 `package.json` 版本，与 Cargo/tauri 配置同为 0.2.0）、PDFium 实时探测状态、开源组件清单、本地脱敏日志说明及默认应用设置引导入口，绝不自动修改文件关联，七语齐全。2026-12-20 验收补强：探测失败/空结果显示「未能确认」而非误报随包内置、非 Windows 点击默认应用入口显示本地化引导且不发 `ms-settings:` 请求、开源清单补齐主要运行时组件与许可证口径、PDFium 状态 `aria-live`；新增 `aboutSection.test.tsx` 5 项。Windows 默认应用设置跳转待实机复测。 | — |
| UI-03 | P1 / 小 | 自测通过，待人工 QA | **轻量版本更新检查与提醒（方案 A）**。基于 GitHub Releases（`zgy520/omniview`）`releases/latest`：桌面壳零新依赖 WinHTTP 只读 HTTPS 检查（支持系统代理、8s 总超时、256 KiB 上限、single-flight、URL 白名单与纯文本摘要清洗）；主窗口首帧 2000ms 后及每日固定本地 10:00 各检查一次（按日去重，偏好键 `update_check_prefs` 属 `DeviceLocal`、零迁移）；发现新稳定版后每版本仅弹一次右下角非阻塞 `UpdateToast`（专注模式/副窗抑制），保留标题栏设置小红点、Home 提示条与「关于」页手动检查/开关/忽略/前往下载（默认浏览器打开）。2026-12-20 自动化验证全绿（Rust `update_check` 5 项 + 偏好登记单测、全工作区 clippy/test、双端 `ipc-contract`、桌面 IPC 沙箱契约 6 项、`updateCheck.test.tsx` 11 项、布局守卫 `de`/`fr` RTL、`check_architecture.py` 七语一致、Python 32 项、前端全量 121 文件 1,088 项）。Windows 实机断网/系统代理连通 GitHub Releases 与默认浏览器跳转待人工 QA。 | UI-02 |
| UI-04 | P0 / 中 | 自测通过，待 Windows QA | **固定页签独立投影与有界容量**。文件/目录统一固定在普通滚动区之外；窄窗固定区最多约 40%，短标签保留可辨名称，溢出独立入口、活动固定项优先可见，不改变固定身份或防误关契约。 | WS-05、EXP-05 |
| UI-05 | P1 / 中 | 自测通过，待 Windows QA | **多页签导航**。普通页签先收缩后滚动，保留滚轮/触控板与位置指示；统一全页签搜索、键盘选择、同名路径与混排，固定切换不滚动普通区。2026-12-25 用户确认溢出时左右箭头分列普通页签区两端，固定区和全部页签入口在箭头外侧。单击翻一组、长按连续滚动、到头置灰，浏览页签不切换文档。 | UI-04 |
| UI-06 | P1 / 中 | 自测通过，待 Windows QA | **最近使用切换**。Ctrl+Tab/Shift+Tab 按当前窗口稳定视图 MRU 预选，释放 Ctrl 或 Enter 才激活；Esc、失焦取消，Ctrl+PageUp/Down 保留顺序切换。零新增依赖/IPC/数据库与持久化变更。 | UI-04、KEY-01、WS-05 |
| UI-08 | P1 / 小 | 功能自测通过，待 Windows 人工 QA | **标题栏导航与分屏入口**。上一位置、首页、打开文件移到左侧，来源目录或定位紧邻文件名，分屏固定在标签搜索旁；截图、命令面板、设置在窄窗收起。见[实现与验证](#ui-08)。 | UI-05、WS-02 |
| UI-09 | P1 / 小 | 自测通过，待 Windows 人工 QA | **设置分类导航**。打开设置直接选分类，宽窗用左侧目录，窄窗和矮窗用顶部选择器；套餐入口直达订阅。见[验证记录](#ui-09)。 | KEY-02、UI-02、UI-03 |
| [UI-10](#ui-10) | P1 / 中 | 自测通过，待 Windows 人工 QA | **文件、视图、帮助菜单**。矮窗可滚动，精简文件菜单，视图跟随阅读栏，关于直达设置。 | KEY-01、UI-08、UI-09 |
| [UI-11](#ui-11) | P1 / 中 | 自测通过，待 Windows 人工 QA | **按右键对象组织菜单**。正文、选区、结构节点、单元格和标签页分别提供适用命令。 | UI-10、KEY-01 |

<a id="ui-11"></a>

### UI-11 · 按右键对象组织菜单

2026-12-26 用户确认。基线 `a1e93e4` 的普通文本选区缺复制，默认显示日志分析；PDF 和表格正文误用标签页菜单。文档正文、标签和独立文件入口现在显式区分，关闭、固定、拆窗只出现在标签上。公共菜单按实际尺寸避让窗口边界，方向键与 Enter 操作，Esc 逐层返回。文件操作直接列在一级菜单，缩放、布局、筛选、节点路径最多一层子菜单。

- **UI-11 右键菜单精简（自测通过，待 Windows 人工 QA）**。右键隐藏快捷键列，保留按键、改键、无障碍属性、顶部菜单与速查提示。七语区分文件路径和节点路径。统一灰色图标、文字起点及细分隔线，仅鼠标模式收紧行距。中文 TXT 菜单实测宽 168 CSS 像素。按 ADR-010 01/07/12 限于桌面展示，无新增依赖、后台任务或契约变动，未测 Release 体积和性能。
  - 类型检查、架构与国际化检查通过。首次并行 IPC 检查遇 Windows 1455，串行重试 `pnpm --dir apps/desktop test --maxWorkers=3 --minWorkers=1` 双端 IPC 与 1,459 项通过。对齐调整后 5 文件 125 项复测通过，`node tests/e2e/run.mjs context-menu-targets context-menu-formats top-menu-navigation settings-shortcuts directory-narrow-keyboard` 5/5 通过。

- **UI-11 / KEY-02 文件操作与改键（自测通过，待 Windows 人工 QA）**。默认软件打开、定位、复制路径、复制文件名和切换收藏依次为 `Ctrl+Shift+O/R/P/N/D`，刷新为 `Ctrl+R`，属性为 `Alt+Enter`。七项均可在设置改键，沿用 `shortcuts.overrides`。旧绑定占用新增默认键时保留旧绑定，新命令显示「—」，可重新录入。外壳按焦点栏分发，属性由各查看器处理，无新依赖或后台任务。
  - `pnpm --dir apps/desktop typecheck`、`pnpm --dir apps/desktop test --maxWorkers=4 --minWorkers=1`（IPC 8 + 4 文件，Vitest 147 文件 1,459 项）、Vite 构建及 `python tests/scripts/check_architecture.py` 通过。
  - `node tests/e2e/run.mjs context-menu-targets context-menu-formats settings-shortcuts split-status-owner favorites-roundtrip detach-success` 6/6 通过，覆盖小窗、重启改键、速查和双栏。无头浏览器与 Rust 引擎验证，未测 Windows Release 包体、RSS 或启动性能。

- TXT / 代码按选区复制和查找，仅日志模式提供解析、筛选及高亮。完整正文均已挂载时才提供全选，截断行不提供整行复制。行号显隐仅影响本次普通源码视图。Markdown 链接、代码、图片、公式与选区按实际点击对象处理，预览链接不混入文件命令。JSON、XML、配置树复用节点操作，隐藏的敏感值无右键复制入口。
- PDF / EPUB 选区保留直接复制、专用复制、查找、书签；正文按已注册能力提供阅读命令。Word 选区提供复制与查找，PPT 按页码提供导航，图片保留查看操作。XLSX 在已选范围内右键保留选区，在范围外选中目标；复用现有复制上限，超过 201 列不提供整行复制，超过 2001 行不提供整列复制。CSV 复用单元格复制、列排序与原有筛选范围，不把可见窗口误当成整列。
- ADR-010 复核。交互归桌面壳，格式判断与内容操作归查看器，复用查找、缩放、打印、属性及书签声明。无新增依赖、IPC、存储变更或后台读取。验收见[人工 QA](manual-qa.md#ui-11)。
- **二级菜单改为旁侧展开（2026-12-26，自测通过，待 Windows 人工 QA）**：移除 `ContextMenu` / `MenuGroup` 的页内切换与 `‹` 返回交互，改为与 `TopSubmenu` 一致的旁侧展开级联子菜单（悬停或点击箭头项直接展开、点击已展开项保持打开并聚焦首项、遇视口边界自动翻转、一级菜单保持可见、`Esc` 与反向方向键逐层关闭并还原焦点、RTL 适配、悬停非分组兄弟项即时收起），并限定 `getMenuItems` 仅收集归属当前 `role="menu"` 的菜单项避免方向键误入子菜单。验证：`tsc --noEmit` 0 错，双端 `ipc:check` 通过（8 + 4 文件），Vitest 147 文件 1,458 项通过（`contextMenuS2` 含悬停/点击/兄弟项切换/双层 `Esc`/RTL 回归），`vite build` 通过（2.09 s），`check_architecture.py` 0 违规，E2E `context-menu-targets` / `context-menu-formats` / `top-menu-navigation` / `detach-success` 4/4 通过。

<a id="ui-10"></a>

### UI-10 · 顶部菜单审查与实施

**复现**。基线 `56fcf89`，项目无头 Chromium + Rust 契约桥，隔离样本。首页「文件」5 项，目录 6 项。打开目录、两个文本和 PDF，选第一个文本时有 19 项。760 × 520 CSS px 下菜单下沿约 613 px，「关闭全部标签页」「设置」「退出」中心均无法命中；按 End 后焦点落在窗外的「退出」。切到末尾 PDF，简中仍有 18 项，设置与退出不可达。1180 × 780 下英文双开分屏文案依然截断。目录支持 Ctrl+W，菜单却缺少关闭入口。以上为现状观察，待原生 WebView2 复核。

**已确认的菜单布局**。下表按从上到下排列，分组之间用分隔线，空组省略。箭头表示展开子菜单。

| 菜单 | 一级内容（分组） | 取舍与边界 |
| --- | --- | --- |
| 文件 | 打开文件…、打开文件夹…、最近打开 ›、重新打开关闭的标签页 ｜ 刷新、打印…、文档属性… ｜ 关闭当前标签 ｜ 设置…、退出 | 固定、复制标签、同文档分屏、批量关闭留在标签右键；打开所在目录、默认软件打开、复制路径保留在文档右键。返回首页用标题栏首页按钮。关闭按当前文档或目录分发，固定标签沿用保护规则。最近记录关闭时隐藏历史入口，文档与目录的重开遵循各自现有记录。 |
| 视图 | 放大、缩小、重置缩放 ｜ 适合宽度、适合整页、实际大小 ｜ 禅模式、窗口置顶 ｜ 主题 › | 当前五个主题选项占去首页 7 项中的 5 项。折叠为一项并标明当前主题。复用命令面板的适配能力，按当前阅读栏提供可用项，重置和实际大小语义相同时只显示一次。目录和首页隐藏文档专属组，窗口置顶与主题仍可用。 |
| 帮助 | 快捷键速查、命令面板 ｜ 关于与更新… | 速查用于看键位，命令面板用于搜操作。关于直达设置的「关于与更新」，同步命令面板中的关于入口，保留原独立关于页的版本、产品简介和订阅档位信息。打开页面沿用现有检查偏好，手动检查仍需点击。 |

**顺序与验收**

1. **先保证可达**。菜单按窗口可用高度限高，支持滚动和键盘焦点跟随。子菜单遇边翻转或移位，避免被父级滚动区裁切。复测最小窗、七语、RTL、长名称、鼠标进入「最近打开」、End/Home、方向键、Esc 逐层关闭与还焦。底部命令均须可见可点击，长标题可辨认。
2. **再按用途调整**。[顶部菜单](../apps/desktop/src/components/shell/ShellTopMenubar.tsx) 与[标签右键](../apps/desktop/src/components/FileContextMenuActions.tsx)分别选择显示项，复用启用条件和执行逻辑。复测首页、目录、临时预览、固定标签、文档与目录混排、双栏切焦。验证收起的命令仍能经右键和键盘访问，特别是批量关闭；保留 LOG-32 的打印、属性和字号入口。
3. **统一入口并回归**。按 ADR-010 01/07/10/12/15 与 ADR-011，桌面工作区负责路由，查看器提供能力，沿用现有设置、更新和订阅数据来源。无需新增依赖、IPC、存储或启动任务。核对已改键提示、打印忙态、主题选中态、帮助与设置进入同一页，补菜单、布局和端到端回归后集中 Windows 人工 QA。

**实施与验证** · [710f528](https://github.com/zgy520/omniview/commit/710f528e4678757878d7bc833af1dff9f4eacc8a)。原 19 项场景现为 9 项，下沿约 333 px。最近打开与主题共用子菜单定位、键盘与还焦逻辑。文档、目录分别沿用已有重开记录。适配命令由查看器提供本地化标签，文本显示换行选项，Markdown、DOCX 显示阅读宽度，PDF 显示页宽、整页与实际大小。PPTX 与固定版 EPUB 的同义重置和适配入口在视图菜单合并，保留 Ctrl+0。

类型、双端 IPC、架构与七语检查通过，Vitest 147 文件 1,457 项通过。无头 Chromium + Rust 契约桥首轮 7/8，目录双栏用例在双击后等待右栏进入子目录超时，原因未确定。扩展复测 10/10，菜单与该目录场景各连续三轮通过。760 × 520 下七语逐一验证三个主菜单与两个子菜单，均可命中；另测 250 px 高度下的 End 还焦、固定标签保护、重开文档和关闭记录后的入口。RTL 与超长路径由布局守卫覆盖。

Windows x64 验收版在 `target/qa-menus-ui10/release`。独立产物与共享编译缓存分离后，首次体积检查发现独立 EXE 旁缺资源。核对 NSIS 清单后补齐 PDFium 和七语资源共 9 个文件，逐一校验通过。安装包 9,434,028 B（9.00 MiB），体积检查通过。未测冷启动和 RSS，原生 WebView2 待[人工 QA](manual-qa.md#ui-10)。

<a id="ui-09"></a>

**UI-09 · 设置分类导航**。设置默认打开「外观与阅读」。窗口达到 640 × 416 CSS px 时显示左侧六类目录，任一方向低于阈值时使用顶部选择器。切页从内容顶部开始，标题与关闭按钮常驻；「关于与更新」将版本和检查更新放在首屏。按 ADR-010 01、07、10、15，分类归当前弹窗，沿用原有保存命令和延迟加载，进入「关于与更新」才探测 PDF 引擎。

前端类型、双端 IPC 生成校验、架构与七语检查通过。Vitest 全量 147 文件、1,457 项通过。Chromium + Rust 契约桥复测 8/8 条路径，通过实际滚轮、键盘和点击检查分类、焦点、更新、快捷键与历史保存。另在 640 × 460 及 360 × 420 CSS px 下逐一切换七语和六类，84 组均能命中目标，内容无横向溢出。Windows x64 隔离 NSIS 为 9,431,696 B（8.99 MiB），体积检查通过；本轮未测 RSS、冷启动。原生 WebView2 手感与系统缩放见[人工 QA](manual-qa.md#ui-09)。

验收目录为 `target/qa-settings-ui09`。可运行程序、PDFium、七语资源、安装包及简中设置截图共 12 项有 SHA-256 记录（`retained-artifacts.csv`）。本次构建中间文件的批量清理被自动审批策略阻止，仍保留在独立目录内。

<a id="ui-08"></a>

**2026-12-25 UI-08** · [2062850](https://github.com/zgy520/omniview/commit/206285098a0b553c3866b5b674540a2acc6a2ef9) 保持标题栏、页签栏、文档工具栏三行。标题栏保留至少 48 CSS px 拖动区域，主要按钮点击区至少 32×32，打开文件用文件箭头图标。按默认字号，宽度 ≤896 px 收起右侧三项，低于 1024 px 省略路径和打开按钮文字，低于 1280 px 文件夹按钮仅留图标。关闭最近记录时文件名提示不显示完整路径。目录混合分屏可从固定按钮退出。快捷键提示读取当前配置。

按 ADR-010 01、07、12、15、17，仅改桌面工作区，沿用现有定位、分屏命令、词典和弹层组件，未新增依赖、IPC、持久状态或文档读取。类型、IPC、架构与七语检查通过，Python 34 项、Vitest 147 文件 1,455 项、含重型场景的 Chrome + Rust 契约桥 E2E 114/114 通过。34 个长名标签覆盖 1440、1024、760 px 的点击、分屏、菜单键盘导航和还焦。七语各检查 1360、1024、760、640 px，修正路径挤压文件名后 28 组标题栏按钮中心均可命中。原人工清单 396 项编号及勾选保留，追加 [UI-08](manual-qa.md#ui-08) 三项。

**批量打开回退修复** · 首轮 Windows 实测从文件定位到目录后，“上一位置”偶尔不可用。首个占位标签先完成加载时，原先只换绑文档，遗漏前台位置记录。[f7a4cbb](https://github.com/zgy520/omniview/commit/f7a4cbb5b43e2db587875f62260b24da0a2d2641) 复用标签激活逻辑，记录已在前台的成功目标，后台完成不抢焦点。25 文件按固定顺序回归先复现空位置，修复后通过。34 文件端到端新增对照原文件名的目录往返检查。

**Windows 隔离验证** · 使用 `target/qa-ui08` 避免覆盖运行中的程序。重建后 WebView2 三轮各打开 34 个 Markdown 文件，1440 / 760 CSS px 验证工具收纳、命令面板、进出分屏、定位目录、回到同一文件与首页，均通过。复核 XLSX 地址框、PDF 翻页和 EPUB 页眉。隔离 NSIS 9,431,435 B（8.99 MiB，较前一轮 QA-08 增加 21 B），体积检查通过。清理独立中间文件后 11 个保留文件 SHA-256 一致。未安装或发布，真实窗口拖动和系统按钮留待人工复核。BOOT-02 和 PERF-03 暂缓项不变。

**回归复核** · 修复后首轮 E2E 113/114，双目录独立导航有一次双击未进入子目录，单跑 8/8 通过。目录初排时可见的行会忽略点击，[a264ba9](https://github.com/zgy520/omniview/commit/a264ba9bf5d1ab64ed268ec08c2f27fb2400ec83) 增加两栏均可交互的前置断言，保留原操作与结果检查。再以 `$env:OV_E2E_HEAVY='1'` 运行 `node tests/e2e/run.mjs`，全量 114/114 通过。

**2026-12-25 UI-05 复审收口（自测通过，待 Windows QA）**。连续关闭活动页签不因被动激活远处页签而跳动；结束连续关闭后对齐。鼠标仍停在栏上时主动快捷键切换应立即结束保护并定位新页签。修复提交 `af638d8` / `6d6a385`；相关跨模块验收与本包复测记录统一见 [EXP-69](#exp-69)，实际行为见 [人工 QA](manual-qa.md#review-c4877ae)。

**2026-12-25 UI-05 同名文件路径辨识（自测通过，待 Windows QA）**。全部页签与固定区 `+N` 共用 420～480px 自适应弹层和 12px 路径行。`tabLayout.ts` 复用最短可区分目录，`OpenTabsBar.tsx` 按行内实际可用宽度优先保留差异、目录命中和末级，悬停显示完整路径；关闭最近记录后隐藏路径并排除目录匹配。ADR-010 01/07/12/15/17：工作区按需测量，零新依赖与文件读取。类型、双端 IPC、架构及七语检查、前端 6 文件 130 项通过。Chrome 159 + Rust `tab-picker-paths` 首轮在 375px 下选中行的 `Q100` 只显示 `100`，提高差异周边字符优先级后，31 个同名 `README.md` 在 1280/800/375px（DPR 1/1.5/1.5）下均可区分、无裁切，目录筛选及 Enter 切换正确；连同 `tab-picker-layer`、`tab-picker-recent`、`tab-labels` 终测 4/4 通过。并行验证时浏览器导航到可交互最长 4686.9ms，非原生冷启动基准。未重测安装包和 RSS，WebView2 目视及系统缩放见[人工 QA](manual-qa.md)。

**2026-12-25 UI-05 显示修正（自测通过，待 Windows QA）**。去掉同名文件与目录提示之间的竖线，保留页签间分隔。页签栏原层级低于文档工具栏，导致弹层顶部被遮挡；按 ADR-010 01/07 仅在列表展开时提升页签栏层级。页签组件 16 项通过；Chrome + Rust `tab-picker-layer`、`tab-picker-recent` 2/2 通过，30 个 Markdown 文件下验证标题和搜索框上沿命中、筛选及 Esc 后工具栏恢复。

**2026-12-25 UI-05 多页签体验优化（用户批准 A → B → C）**。ADR-010 01/07/08/10/12/15/16/18：只改桌面工作区的交互与派生展示，复用同窗视图身份、最近使用历史与隐私开关，不改变正文会话策略，无新依赖。原版 17 文件，800px 窗长按约 11 次位移/秒；关闭后台页签后 800/1280px 窗分别从 878/474px 跳回 0。

- A（P0，自测通过，待 Windows QA）：`useTabStripScroll` 逐帧接管、稳定关闭槽位；仅边界变更更新 React，双开编号一次建表，隔离页签内容。类型、双端 IPC、架构与七语、6 文件 155 项及 `tab-scroll-arrows` 通过。`tab-scroll-scale` 首轮误把批量占位当作打开完成，改为等占位全部换绑后统计。Chrome 159 无头 + Rust，800px 窗 10/30/50/100/200 个日志各长按约 850ms（含 250ms 起按）：位移帧间隔中位数均 16.7ms，超过 33.4ms 分别 0/0/0/2/4 次，最长 166.3ms；页面主线程任务总时长 54.8/58.5/79.6/44.1/59.3ms。滚动期间无新增打开，200 页签原地连续关闭 10 个后台项后位置及正文不变。单次采样，仍有长帧，不能推断实机 120Hz 表现。
- B（P1，自测通过，待 Windows QA）：普通页签 8～13rem，关闭按钮悬停/焦点覆盖，长文件名按字素拆分保留尾部，同名补最短可区分目录，隐私模式隐藏。类型及 7 文件 141 项通过。`tab-labels`、`tab-scroll-arrows`、`tab-scroll-scale` 均通过；800/1280/1920 CSS px（DPR 1/1.5/1）文件名至少 68px，日期编号和后缀可见，悬停不移动邻项。五档长按复测中位数均 16.7ms，超过 33.4ms 为 0/0/2/1/0 次，长帧有波动。DPR 模拟不替代系统缩放验收。
- C（P1，自测通过，待 Windows QA）：全部页签按固定、最近使用（复用 Ctrl+Tab 的前 5 个非固定已访问视图）、其他分组；搜索按名称、允许显示的目录及有序缩写匹配，关闭保留输入焦点。类型、架构与七语及 8 文件 150 项通过。修正浏览器测试对页签名分段产生的换行判读；Chrome + Rust 终测 8/8 通过（搜索、连续关、文件名、箭头、规模、启动恢复、分屏与同文件双开、目录拖动）。10/30/50/100/200 档各一次，长按位移帧间隔中位数 16.7ms、最长 16.9ms，页面任务时间分别 53.6/58.2/49.8/56.2/65.6ms，未再观察到长帧；早前波动见 A/B。未重测安装包、RSS 和原生冷启动，系统缩放、触控板、120Hz 待[人工 QA](manual-qa.md)。

**2026-12-25 UI-05 箭头复测**。按 ADR-010 01/07/12，仅 `OpenTabsBar.tsx` 与 `index.css` 管理普通页签滚动，复用图标与七语词典，零新依赖。TypeScript、双端 IPC 生成检查、架构与 i18n 检查通过；两端布局复测页签、目录、外壳与布局 5 文件 131 项通过，含 55 页签模拟、RTL、指针取消与失焦。`node tests/e2e/run.mjs tab-scroll-arrows`（Chrome 159 无头生产前端 + Rust 契约桥）首轮批量打开后右键固定未生效，原步骤重跑通过；改为先确认固定，再批量打开 14 个普通文件。两端布局实测连续 3/3 通过，核对两箭头分别紧贴普通区左右边缘、长按至尾两端与固定项坐标稳定、正文不变、窗口临界宽度显隐及缩窄后位置。WebView2 实机操作待[人工 QA](manual-qa.md)，未重测安装包及 RSS。

**2026-12-24 用户批准 UI-04～06 独立分支实施**。按 ADR-010 01/07/08/12/15/16/17/18：仅桌面工作区视图投影，固定属性仍由既有 store 持有；显示顺序与键盘、关闭右侧共同使用同一投影，MRU 按窗口内稳定 viewId 排序，预选不激活会话。零新增依赖、IPC、Schema、文件内容读取或持久化。固定区优先, 普通区自适应且保持滚动位置，数量超额固定项专属入口，统一文档/目录搜索并遵守路径隐私；顺序键改为 Ctrl+PageUp/Down。15 个相关前端文件 234 项自测通过，细节收口后 4 文件 90 项复测通过；TypeScript、生产构建、架构与七语检查、Python 33 项通过。55 页签为组件几何模拟，并非 Windows 实时绘制；云端本地浏览器无法启动/访问测试页，实际缩放、鼠标滚轮手感、首帧与唤醒耗时待人工 QA。旧布局测试中待核对书签场景改为断言禁止书签导出、切换正常筛选源后继续长内容布局验收，未放宽守卫。见 [人工 QA](manual-qa.md)。



<a id="workspace-scenarios"></a>
### 工作区：先保护单窗，再扩展视图 · 2026-12-18 复审

按 ADR-010 **01、07–11、16–18**，工作区管理布局、焦点和可替换的阅读绑定；查看器解释原文坐标，Engine 与存储仲裁默认进度。`view_id` 只标识现场，不能要求所有标签都有文件 URI 或活 `doc_id`。工作区快照不保存正文、授权或运行时句柄。先沿用单窗 Zustand，跨窗才引入应用级协调。以下是 [ADR-008 的 32 个场景](adr/008-workspace-and-document-session-model.md#scenarios)的验收归属，跨项场景以最后一项联测为准。

| 负责项 | 场景 | 取证重点 |
| --- | --- | --- |
| WS-06 / WS-07 / WS-08 | 23 / 21 / 30 | 先覆盖单窗可达路径。23 的独立视图位置由 WS-04 补验，30 的窗口重建由 WS-03 补验。 |
| FILE-01 → FILE-04 | 31 | 查询给出证据边界；实际读取、索引和缓存不得混代。 |
| WS-05 | 13、14、16、17、19、29 | 单栏换绑、恢复冲突、隐私开关、挂载与最终析构。14 在本版快照验证去重、顺序、固定项和活动项回退；原场景的旧格式导入暂缓，不计通过。17 的清空竞争与 WS-07 联测。 |
| WS-02 | 01–04、11、12、26、27 | 异文档双栏、托盘保护、重复布局操作。26 单独验证关闭结果可核实、附件清理失败可追踪重试，不能靠重复关闭推断成功。 |
| WS-03 | 09、10、18、22、32 | 跨窗交接与取消、可见需求合并、重试幂等和旧归属失效。 |
| WS-04 | 05–08、15、20、24、25、28 | 同文件现场与授权隔离，按持有者最终释放；28 须与 WS-03 联测 WebView 销毁。 |

<a id="d1-batch2-design"></a>
### D1 第 2 批方案与修改点审阅单（WS-04 / IMG-03 / TXT-04 / UI-01） · 2026-12-20

> **门禁状态**：Gate 1 已于 2026-12-20 经用户批准并已实施（`WS-04` `8c2443e` → `IMG-03` `d9e3e1c` → `TXT-04` `61ac8db` → `UI-01` `96146da`），**零新增依赖、零 SQLite 迁移**，自测通过待集中人工 QA（未验收）。详细架构决策见 [ADR-019](adr/019-readonly-diff-compare-and-dual-open.md)。

#### 1. ADR-019 核心方案汇总（`WS-04` / `IMG-03` / `TXT-04`）

| 编号 | 关键方案 | 主要修改文件 | 关键预算与边界 |
| :--- | :--- | :--- | :--- |
| WS-04 | 独立 `doc_id` 只读会话（零引擎 ref-counting 改造）+ 图片自动复用强 `cache_stamp` `DecodedImagePool`；修复 `replaceTab` L734 拒绝同源重载；`pinnedDocIds` 区分实例（保留派生 `pinnedUris`）+ `closedTabs`（上限 20，存 `viewState`/`anchor`/`zoomScale`/`wasDuplicate`）；`#1`/`#2` 徽标；`memory://ephemeral/` 禁双开 | `apps/desktop/src/store/appStore.ts`、`App.tsx`、`SplitPaneContainer.tsx` | 零 SQLite 迁移（沿用 `V004` `(write_epoch, action_seq)`）；覆盖 ADR-008 场景 `05–08、15、20、24、25、28` |
| IMG-03 | 纯前端协调：`imageCompareStore.ts` 归一化中心 `(normX, normY) ∈ [0,1]²` + 相对适应/`1:1` 缩放（`originDocId` 防环）；纯内存 `cullMarks`；`ImageCompareBar.tsx` EXIF 差异高亮、原图 `(X, Y)`、锁定基准图步进对比图、复制已选文件名 | `apps/desktop/src/store/imageCompareStore.ts`（新）、`components/image/ImageCompareBar.tsx`（新）、`components/ImageViewer.tsx` | 复用 `DecodedImagePool` 与 `heavy_decode_gate`；零磁盘写入/删源、零 Rust 改动 |
| TXT-04 | 双通道零拷贝（`doc_invoke("text.diff_window")` + `omniview-asset://localhost/text/{doc_id}/diff-window/{asset_id}`）；前后缀裁剪 + `u32` 行哈希 + Myers $O(ND)$ / Hirschberg 线性空间分治；编码/行尾归一化，保留原文 0-based `left_line_no`/`right_line_no`；Unicode 标量 `inline_spans` | `crates/omniview-viewer-text/src/diff.rs`（新）、`session.rs`、`omniview-wiring/examples/ipc_contract.rs`、`TextDiffView.tsx`（新）、`useTextDiff.ts`（新） | 单侧 `<= 4 MiB` / `<= 50k` 行（超限有界前缀回退 `too_large`）；二进制 `binary_rejected`；`D <= 8,192`（超限 `partial_fallback`）；`CancelToken` 每 256 步；单行 4,096 字符、窗口 200 行、最多 1 个 `CachedDiffIndex` 退出即释；零合并/写回 |

#### 2. `UI-01` 已审计 6 项代码缺口与修复方案

| 缺口 | 现状定位 | 拟修改点与实现方式 |
| :--- | :--- | :--- |
| 1. 纯文本章节大纲缺失 | `codeOutline.ts` 仅覆盖源码结构；`TextViewer.tsx` 未对 `plain` 文本提供按需大纲入口 | 扩展 `codeOutline.ts` 增加零回溯纯文本章节探测（CJK `第…章/节/回/卷/篇`、`Chapter/Section/Part/Appendix`、顶层编号 `1. / 1.1 `，`<= 80` 字符）；`TextViewer.tsx` 为 `plain` 开放按需大纲按钮，统一 4 状态（`loading`/`empty`/`too_large`/`ready`），上限 `600` 项。 |
| 2. 源码大纲开合未按文档持久化 | `tocSide`（`reader_toc_side`）为应用偏好，但 `codeOutlineOpen` 未随文档视图状态存取 | 保持 `tocSide` 为应用全局偏好；在 `TabViewState`、`persistCurrentState`、`parsePersistedTextViewState` 补充 `codeOutlineOpen?: boolean`（按文档独立保存与恢复）。 |
| 3. 右侧停靠标题遮挡与浮层 `Esc`/焦点回退 | `CodeOutlinePanel.tsx` L98 为 `px-3 py-2 pe-8`，右侧停靠时标题被悬浮切换把手遮挡且未接入 `registerDismissible`；`DocxReaderView.tsx` / `PptxStageView.tsx` 亦需对齐 | 对齐 `MarkdownTocPanel.tsx` L85 的对称 `px-8` 标题内边距；接入 `registerDismissible` 实现单层 `Esc` 关闭、窄屏浮层跳转自动收起并将焦点归还切换把手；核验 PDF/DOCX/PPTX 正文聚焦时窄屏 `Esc` 仅关浮层不误退专注模式。 |
| 4. PDF 页签键盘导航与 RTL 拖拽方向 | `PdfSidebarPanel.tsx` `role="tablist"` 缺方向键切换；`index.css` 固定 `[data-side="left"/"right"]` 在物理左右侧，L497 `dirSign = tocSide === 'right' ? -1 : 1` 与物理边缘一致 | 为 `role="tablist"` 补 `ArrowLeft`/`ArrowRight`/`Home`/`End` 键盘切换；保持 `dirSign = tocSide === 'right' ? -1 : 1`（按物理停靠侧计算拖拽宽度方向），确保 RTL 与 LTR 下拖拽均正确。 |
| 5. 切换把手聚焦与触控热区 | `index.css` 中 `.ov-md-toc-handle` 缺高对比 `:focus-visible` 环及触控设备最小点击热区 | 补充高对比 `:focus-visible` 轮廓，并在 `@media (pointer: coarse)` 下将 `.ov-md-toc-handle` 热区提升至 `>= 2.25rem`（36px）。 |
| 6. 七语、RTL、布局守卫与打印 | 新增/调整的侧栏、对比栏与 Diff 视图须通过七语、RTL 与打印一致性核验 | `locales/*/common.json` 补齐 7 语种键值（零硬编码自然语言）；全量仅使用 CSS 逻辑属性；在 `layoutGuard.test.tsx` 增补德/法长文案、RTL 与不可断长文本测试；`@media print` 隐藏侧栏、切换把手、选片对比栏与 Diff 工具 chrome。 |

#### 3. 依赖预算与验证计划
- **依赖与迁移**：**0** 新增 Cargo crate、**0** 新增 npm 包、**0** SQLite 迁移。
- **自动化验证**：Rust `omniview-viewer-text` 单元测试（Myers/Hirschberg、中文/CRLF/异编码、超限/二进制/取消、释放）、`ipc_contract` + `ipc:check`、前端 `WS-04` / `IMG-03` / `TXT-04` / `UI-01` 单测与真引擎 E2E、`layoutGuard.test.tsx` 溢出与 RTL 覆盖、全量 `cargo clippy` / `cargo fmt --check` / `check_architecture.py` / `typecheck` / `pnpm test`。
- **人工 QA（精简聚焦视觉与体感）**：分屏双开与并排选片高 DPI 手感、RTL 侧栏拖拽与窄屏浮层 `Esc`/触控热区、Diff 长行视觉与打印预览隐藏 chrome。

<a id="ws-08"></a>
### WS-08 身份事件早于绑定 · 复现与已确认方案（2026-12-18）

**结论**：基线 `9e51125`，按 [ADR-008 场景 30](adr/008-workspace-and-document-session-model.md#scenarios) 验证单窗。引擎已确认内容身份，标签却仍可能持有临时身份或上一次内容的身份。还复现了文本书签在界面中消失，按错读与状态丢失提升至 P0。没有观察到数据库删除书签或进度。

**证据范围**：10 个临时探针已运行并移除。9 个用隔离的 Rust 契约桥、真实 Engine、BLAKE3 和 SQLite 取得打开响应及事件，在 jsdom 控制交付次序；另 1 个用真实 `TextViewer` 和可控 Promise。分拆用例在 `App` 启动入口重放，归并用例直接控制 [Zustand](../apps/desktop/src/store/appStore.ts) 绑定顺序。移除探针后 `sessionRestore`、`shellRenders`、`textReadingSuite`、`ipcDocumentContract` 共 31 项通过。以上是修复前基线，不代表实机发生频率或修复通过。

| 操作及暂停点 | 基线观察 |
| --- | --- |
| `progressive.log`（20,000 行）保存 1 个书签、`line_hint=10`、缩放 1.25，关闭并清最近，再打开同一文件；归并事件先到 | 普通打开、占位替换、会话恢复三条路径都保留临时 `file_id`，`canonical_key=null`，身份修订为 0；按 `doc_id` 查询仍有 1 个书签。 |
| 先绑定再送归并事件，或重复投递 | 身份正确，修订 `0 → 1`；重复投递同一事件却升到 2。两种交付顺序下当前标签均保留打开时的空锚点和 1.0 倍；归并完成后再次打开可读回原锚点、1.25 倍及格式状态。 |
| 保留原绑定，关闭后仅修改大文件偏移 2,000,000 处的 1 字节，大小与首尾不变；分拆事件先到 | 打开响应带旧 `file_id`、**非空旧哈希**和旧现场。引擎已换新身份，书签为空，再开无旧进度；启动标签仍为旧身份。仅对空哈希补取会漏掉这条路径。 |
| 文本初始化的空书签列表挂起，先放行归并后的刷新，再放行旧列表 | [TextViewer](../apps/desktop/src/components/TextViewer.tsx) 的书签条目从可见变为消失。初始化和刷新各自写入，旧结果仍可覆盖新结果。 |
| 小文件对照、导航后交付、关闭后交付 | 小文件响应已含正确身份、位置和缩放；大文件导航至 `line_hint=77`、1.75 倍后交付事件，现场保留；关闭后标签数仍为 0。 |

**用户确认方案**：按 ADR-010 **01、03、07–10、12、15、16、18**，沿用 [ADR-008 设计依据](adr/008-workspace-and-document-session-model.md#references)。引擎拥有已验证身份，工作区拥有绑定，查看器拥有当前阅读现场。绑定后按需查询能覆盖漏收、旧哈希非空及延迟恢复；只缓存早到事件依赖缓存容量与订阅成功，等待全量哈希则会阻塞首屏。

1. **引擎与 IPC**：`DocOpenResponse` 增加 `identity_verified: bool`，仅当响应中的身份已由本次打开完整确认时为真。新增 `doc_get_identity({ docId }) → { doc_id, file_id, canonical_key } | null`，仅读活会话内已确认结果，尚未确认返回 `null`，已关闭按无效会话处理。每次打开至多一次最终确认；[Engine](../crates/omniview-engine/src/engine/mod.rs) 在发送 `HashComputed` 前原子发布有效身份，覆盖仅哈希变化而文件 ID 不变的路径。保持事件形状，不按 URI 查询、不重开文件、不重算哈希、不写库。
2. **绑定与顺序**：先订阅事件，再对成功接管的未确认活会话异步核对一次。覆盖 `openTab`、`replaceTab`、`restoreSessionTabs`；忽略休眠占位与未接管候选。事件和查询共用同一提交入口，当前 `doc_id` 仍绑定且未确认才允许推进到已确认；空结果、迟到、重复、关闭及换绑不回退、不新建标签。查询失败保留事件通路，不轮询。小文件同步确认无需补取，大文件不等待核对即可查看。
3. **书签与位置**：有效 `file_id` 改变只触发一次书签刷新；文本首次加载与刷新按同一绑定、身份修订和请求顺序核对，包含延迟视口初始化后的提交。回归 PDF、EPUB 书签。沿用 [WS-06](#ws-06)：身份补取不重置当前视图、不覆盖导航、缩放或格式状态，不生成阅读保存。首开拿到的暂定位置与确认后再次打开的默认位置可能不同，本项不追加自动跳转。
4. **交付组织**：已同步[架构契约](architecture.md#identity-contract)和 [IPC 契约](ipc-contracts.md)；`omniview-engine` 保存会话结果，`omniview-wiring` 生成契约（通用命令 24 → 25），Tauri `commands/doc.rs` / `lib.rs` 转发，桌面 `docClient`、`App`、`appStore` 接入。文本书签取得与视口初始化分离，编码切换刷新复用同一请求顺序。无新依赖、迁移、常驻任务或正文扫描。

**自动化实测**：[引擎暂停点](../crates/omniview-engine/src/engine/history_tests.rs)验证 2 MiB 等长改写、旧哈希非空时仍返回未确认、归并和分拆、关闭拒绝；[真实 IPC](../apps/desktop/src/__tests__/ipcDocumentContract.test.ts)验证提前取走事件后仍可查询身份、书签与重开进度。[工作区回归](../apps/desktop/src/__tests__/workspaceIdentity.test.tsx)覆盖三种接管入口、重复、失败、休眠与同 URI 换绑，五类标签的工作区现场隔离，以及 PDF / EPUB 书签消费者；[布局守卫](../apps/desktop/src/__tests__/layoutGuard.test.tsx)验证文本长书签不被迟到空列表覆盖。Rust 工作区 634 通过 / 21 默认忽略，无头 / 桌面 IPC 9 / 72 通过（桌面 6 默认忽略），生成检查 8 + 4 文件；Vitest 86 文件 827 项全通过，类型检查、格式、三组 Clippy、架构与七语种、Python 27 项通过。

**成本实测**：Windows x64 NSIS `target/ws08-qa` 为 8,710,208 B（8.31 MiB），较 WS-07 增 2,723 B，体积检查通过。系统策略阻止独立 Release 契约桥启动（WinError 786），未取得 Release 版本间 A/B。以下为本版开发契约桥，临时 Vitest 探针已移除；同一引擎，开启记录，每种样本预热 5 次后测 100 次，按首个打开及命令往返 P50/P95 记录，单位 ms。不含 WebView2 或应用冷启动。

| 样本 | 首次打开 | 打开 P50/P95 | 核对 P50/P95 | 关闭 P50/P95 |
| --- | ---: | ---: | ---: | ---: |
| 20 B 文本 | 14.1622 | 3.5395 / 5.4066 | 0 次 | 0.2568 / 0.4078 |
| 4,960,000 B 日志 | 7.5718 | 8.6345 / 17.8477 | 每次打开后 1 次，0.2135 / 0.4816 | 0.2083 / 0.4641 |

**实机待验**：大文件加书签后关闭，清最近再重开；同路径等长中段改写后重开，身份确认后核对新旧书签；快速导航、缩放、重载、休眠、关闭后核对现场。旧程序正在运行，WebView2 冷启动和空载 RSS 待测；跨窗重建仍归 WS-03。

<a id="ws-07"></a>
### WS-07 清空历史与迟到写入 · 验证结果及已确认修复方案（2026-12-18）

**结论**：基线 `3396603`。旧任务既能让用户清空的记录重新出现，也能删除用户重新启用记录后主动打开的同 URI 新记录。按状态丢失提升至 P0。对应 [ADR-008 场景 17、21](adr/008-workspace-and-document-session-model.md#scenarios)。

**用户确认（2026-12-18）**：最近记录与启动恢复独立控制，按发起时的代次校验写入权，相关清理在同一事务内提交。已按下列实施契约完成修复并提交 `9e51125`。

**术语与范围**：“旧请求”指本次运行中，在清空或开关变化之前已发起、之后才到达或完成的操作。即使新安装、数据库为空，首次打开文件也能触发。只判断该操作现在是否仍可写最近列表或恢复快照；不扫描、迁移或修复旧版本数据，不追溯过去的操作顺序。

**复现方法**：临时探针使用独立目录，Rust 通过通道暂停模拟 Provider 或单工作线程，调用真实 Engine、VFS、哈希和 SQLite；前端运行真实 `App` / Zustand，以可控 Promise 模拟 IPC 提交乱序和部分失败。5 个 Rust 探针及 7 个 jsdom 探针已运行并移除，结果是缺陷取证，不计修复通过。既有 `shellFeatures`、`shellHardening` 38 项通过；已有断言覆盖迟到的查询，未覆盖以下写入竞争。实机 WebView2 待验。

| 暂停点与放行顺序 | 修复前观察 | 修复后必须成立 |
| --- | --- | --- |
| 在 Provider 打开中清空，随后返回并立即关闭未接管的文档 | 最近记录从 0 变 1 | 仍为 0，清空前已打开的标签保持可读 |
| 2 MiB 文件先完成全量哈希，只改中间 1 字节后重开。暂停第二次哈希，清空后放行 | 发生身份分拆时最近记录 `1 → 0 → 1`，先关闭记录再清空也相同。未改内容的两组对照均为 `1 → 0 → 0` | 允许校正有效会话身份，禁止重建被清空的地址绑定 |
| 清空后主动重新打开同 URI，先放行旧分拆，再完成新哈希 | 同一 URI 最近记录 `0 → 1 → 2 → 1` | 全程只保留一次有效新打开 |
| 禁用记录时打开大文件并暂停哈希，清空、重新启用记录、主动重开同 URI，再放行 | 最近记录 `0 → 1 → 0`，新记录被旧任务按 URI 删除 | 新记录仍为 1；旧任务无权改动新绑定 |
| 挂起非空快照提交，先清空或关闭启动恢复，再放行旧写入 | 两条前端路径的快照均从空回到 1 项；真实引擎顺序重放旧值也覆盖空快照 | 旧写入失效；退出、滚动或后台保存不能恢复被清空的现场 |
| 启动恢复期间挂起 `docOpen`，清空或关闭恢复后再返回 | 两者均新增 1 个已失效标签；清空时快照项数依次为 `0、1、1`，关闭恢复时仅写 `0` | 撤销未接管候选并回收会话，手动打开优先 |
| 模拟两步操作的第二步失败 | 清空时模拟存储 0 条、界面回到 1 条；分别关闭记录和恢复时，模拟存储已关、界面仍开 | 同一用户操作原子提交；响应丢失时按实际提交结果恢复 |

**修复方案（ADR-010 01、07、08、10、15–18）**：保留本机只读工作区，采用提交时校验与原子清理。仅在前端丢弃旧回复无法撤销数据库副作用；等待哈希完成再清空会阻塞操作。历史清理不改变书签、阅读进度、原件或当前已接管视图。

1. **相互独立的清理范围**：关闭 `record_recent_files` 只清最近记录和最近关闭栈；关闭 `restore_session` 只停恢复、清快照；显式清空同时清两者且不改变开关。旧恢复候选失效不得阻止清空后发起的主动打开。保留 `doc_clear_recent` 仅清最近记录的既有语义。
2. **写入权随发起动作传递**：[App](../apps/desktop/src/App.tsx) 在发起打开、恢复或快照保存时固定对应代次和操作序号。显式清空使两个范围的旧写入失效，开关变化只使相应范围失效；重新开启不能让旧请求重新有效。恢复接管前复核代次与目标，过期候选只释放自己的会话。检查顺序覆盖 IPC 排队、引擎内执行及交付，不能到达存储时才取最新代次。与 WS-06 阅读进度顺序独立。
3. **唯一提交点**：[Engine](../crates/omniview-engine/src/engine/mod.rs) 经 `StoragePort` 协调，[SQLite](../crates/omniview-storage/src/repo.rs) 在同一写事务内检查条件并提交开关、清理和快照失效。身份识别与最近记录写入分开，禁用时不先写再删。后台哈希仅在原绑定仍有效且仍属于该次打开时才可迁移地址；不按 URI 补偿删除。快照写入和历史开关统一走受控入口，通用 `prefs_set` 不得绕过。文件解析、哈希和等待 IPC 均在事务外。
4. **接口与成本**：汇总首页、设置、菜单和启动入口，桌面壳仅转发。按现有单工作区生命周期管理有效代次，不增加常驻任务、依赖或正文扫描。若需新增 Schema 或调整既有 IPC，须先列出精确变更并确认。

**WS-07 实施契约确认单（基线 `3396603`，用户确认按原计划实施）**

| 接入点 | 确认的契约与时序 |
| --- | --- |
| `history_get()` | 返回 `{ record_recent_files, restore_session, recent_epoch, restore_epoch, workspace_seq }`。启动时替代两个独立开关读取，和快照读取并行。清理结果不明时重读权威状态。 |
| `history_apply({ expectedRecentEpoch, expectedRestoreEpoch, change })` | `change` 用带 `kind` 的联合：`clear_all`、`set_recording { enabled }`、`set_restore { enabled }`。在事务内核对期望值，更新开关、递增受影响的代次、清理对应内容并返回新状态。旧期望值拒绝；不盲目重放。保留原 `doc_clear_recent()` 只清最近并推进最近代次。 |
| `doc_open({ uri, history })` | `history: { recentEpoch, restoreEpoch? }` 必传，自动恢复才带 `restoreEpoch`，响应不变。前端固定发起时的代次，清理期间新动作排在该次清理结果之后。旧手动打开可继续查看但无权回填；过期恢复不得接管。原生 Rust `doc_open` 和 C ABI 保持签名，在入口固定代次。 |
| `workspace_save({ restoreEpoch, seq, snapshot })` | `snapshot` 复用本机工作区 JSON，序号在发起时递增。仅启用恢复、代次匹配且序号更新时整份写入，返回 `bool` 表示是否实际写入。清空后同一现场的保存抑制继续有效。`prefs_get` 保留；`prefs_set` 拒绝直接修改这三个受控键。 |
| Engine / `StoragePort` / SQLite | 建议沿用 V004，不新增表或列。由单工作区引擎维护有界的在途写入权及计数，按实际打开分配唯一内部标识；精确核对原设备、URI、文件和打开归属。历史提交串行化，SQLite 写事务内复核开关与原绑定，成功后才发布新代次。清理失败全部回滚；IPC 响应丢失时重新核对代次、偏好和最近列表。停用记录时始终跳过地址写入，禁止旧哈希按 URI 补偿删除。 |
| 组织与预算 | `omniview-core` 放中立类型与端口，`omniview-engine` 管准入、时序和提交，`omniview-storage` 管 SQL，Tauri `commands/doc.rs` / `lib.rs` 转发；`omniview-wiring/examples/ipc_contract.rs` 按 ADR-005 导出，`CoreCommandMap` 21 → 24。`apps/desktop/src/services` 和 `App.tsx` 统一控制入口及恢复失效。每次普通打开不额外申请代次；锁内不做文件读取、解析、哈希或等待前端。 |

**交付边界**：沿用 V004，未增加依赖、常驻任务或正文扫描。[前端](../apps/desktop/src/services/workspaceHistory.ts)只串行化策略修改；[引擎](../crates/omniview-engine/src/engine/history.rs)在同一提交锁内核对代次、调用 SQLite 事务并在成功后发布新代次。单应用引擎是唯一历史提交者。已同步[架构契约](architecture.md#history-contract)和 [IPC 契约](ipc-contracts.md)。

**自动化实测**：新增[引擎暂停点](../crates/omniview-engine/src/engine/history_tests.rs)、SQLite 故障回滚、[外壳竞争](../apps/desktop/src/__tests__/workspaceHistory.test.tsx)和客户端 → Rust → SQLite 契约回归。旧哈希分拆后最近仍为空；同 URI 重开在新旧哈希之间及完成后均只有一条，旧禁用任务不再误删。旧快照、失效恢复、延迟批量打开、退出保存、失败回滚、丢失应答、双开关独立及书签/进度保留通过。Rust 工作区 633 通过 / 21 默认忽略；无头 / 桌面 IPC 9 / 72 通过（桌面 6 默认忽略），生成检查 8 + 4 文件；类型检查、Vitest 85 文件 810 项、格式、Clippy、架构与七语种、Python 27 项通过。

**成本与人工 QA**：Windows x64 NSIS `target/ws07-qa` 为 8,707,485 B（8.30 MiB），较 WS-06 增 29,955 B，体积检查通过。启动一次 `history_get` 替代两个开关查询；复用代次的桌面打开、关闭各 1 条命令，普通打开沿用单次写事务。Release Rust 契约桥、同一 20 B 文本，交替开关记录 10 对，每组预热 1 次后测 10 次，每种策略 100 对，命令往返 P50/P95（ms）：启用时打开 4.0409/7.1731、关闭 0.0938/0.2204；禁用时打开 3.9868/6.2677、关闭 0.0857/0.1882。非版本间 A/B，未含 WebView2。实机待验：大文件打开后立即清空，退出重启不复活；禁用再启用记录后重开同 URI 只保留一条；独立关闭启动恢复；核对书签、进度、冷启动及 RSS。

<a id="ws-06"></a>
### WS-06 默认阅读进度归并 · 已提交方案与交付审阅（2026-12-18）

**用户可见规则**：普通重开恢复本设备上最后一次成功的主动阅读操作。同一内容先读至第 15 页，再读至第 85 页，即使第 15 页的保存更晚到达、两份文件随后才被识别为同一内容，重开仍在第 85 页。若跳到第 85 页失败或被取消，则保留第 15 页。默认进度与每个视图的独立现场分开；归并文件身份不移动当前视图。

**为什么单独记录操作顺序**：改动前，[引擎](../crates/omniview-engine/src/engine/bookmarks.rs)收到保存请求才生成 `hlc_ts`；[存储](../crates/omniview-storage/src/repo.rs)普通保存按到达顺序覆盖，身份归并按秒级 `last_opened_at >=` 逐字段选择，打开时又只按 `file_id` 取最近一条。提高时间精度仍无法还原用户操作的先后；每次滚动同步写库会增加查看成本。现按设备内可比较的操作顺序提交完整现场，沿用查看器防抖与关闭保存。

| 层次 | 建议职责与提交规则 |
| --- | --- |
| 桌面工作区与查看器 | 在主动翻页、跳转、滚动、缩放等动作发起时分配设备内顺序，动作成功后将原顺序与该次现场一起冻结。部分更新先在本视图内补齐兼容字段。程序恢复、自动布局、定时保存、卸载和退出仅复用已有有效现场，不获得新序号。异步取锚点前固定目标和顺序，返回后复核绑定。 |
| 顺序来源 | 建议按 `(写入代次, 动作序号)` 比较。首版单工作区首次需要写入时，由 Rust 经存储事务为本设备分配持久递增代次；该代次内单个分配者在内存递增序号，初始化期间保留原始动作顺序。重启或分配者重建后换代，旧回调不得套用新代次。避免逐帧 IPC、系统时钟回拨和跨文件计数器冲突。多窗口统一取序由 WS-03 单独确认。 |
| 无头 Engine / `StoragePort` | 接收顺序与完整阅读现场，校验文档、有效绑定及内容适用性。仅合并同一有效目标的待写值；归并时重新解析存活身份并比较待写和已写值。关闭前已确认的最后有效现场可完成提交；迟到回调仅能提交原顺序。数据库写入失败不得把未持久化值报告为已保存。 |
| SQLite | 每 `(file_id, device_id)` 保留一份默认现场和获胜顺序。普通保存和身份归并在写事务内使用同一比较规则：较新整份替换，较旧忽略，同序同值幂等，同序异值作为冲突处理。锚点、缩放、格式状态来自同一现场；无锚点格式允许显式为空，不跨视图拼字段。HLC 保留记录变更语义，时间戳仅用于展示或最近列表排序。 |
| 重开与恢复 | 普通重开优先精确读取本设备记录，设备内序号不得跨设备比较。现有[存储测试](../crates/omniview-storage/src/repo.rs)要求本设备无记录时可沿用另一设备的锚点；此行为单独验证，不得覆盖本机已保存现场。工作区恢复仍按视图取位置。 |

**实施边界（ADR-010 01、07–11、12、15、18）**：五类查看器复用 [readingProgress.ts](../apps/desktop/src/utils/readingProgress.ts)，首次有效保存才申请代次；重复提交复用同一现场，异步定位携带原序号。Tauri 薄转发，Engine 解析有效文件身份，`StoragePort` 经 [V004](../crates/omniview-storage/migrations/V004__reading_order.sql) 的同一触发器仲裁普通更新和归并；只在实际写入时发布保存事件。已同步[架构契约](architecture.md) §3.1、§3.3、§4.2 和 [IPC 契约](ipc-contracts.md)。无新增依赖、常驻任务或操作日志。旧行保留零顺序，不还原旧意图。

**自动化实测**：Rust 工作区 629 通过 / 21 默认忽略；首次并行测试出现 QA-03 已记录的 PDF 假 worker 握手超时，单线程及最终默认并行复跑均通过。无头 / 桌面 IPC 为 9 / 72 通过（桌面 6 默认忽略），生成检查 8 + 4 文件；TypeScript、Vitest 84 文件 797 项、格式、Clippy、架构及七语种、Python 27 项通过。过滤日志的保存锚点已按首条匹配的原始行和字节位置修正。原 Release 程序运行中，改用 `target/ws06-qa` 构建；Windows x64 NSIS **8,677,530 B（8.28 MiB）**，体积检查通过。相对历史整批记录增加 11,491 B，非单变量增量。真实 WebView2、冷启动、RSS、连续滚动与退出耗时待测。

**验收依据**：

- 存储与引擎：新库构造同设备双 URI，交叉测试两种归并方向、保存先后、同秒、时钟回拨、待写穿插、重复提交、失败重试和重启。验证第 85 页、缩放和格式状态来自同一动作；两个设备各自已有现场时互不覆盖。
- 客户端与 IPC：覆盖文本、图片、PDF、EPUB、Office 的保存和恢复。重点暂停 [Markdown 异步取锚点](../apps/desktop/src/components/TextViewer.tsx)，随后触发新导航；另测 [EPUB 初始化](../apps/desktop/src/components/epub/useEpubChapterLoader.ts)、重载携带位置、卸载重复保存。自动动作不得抢写默认进度，合法的同现场部分更新仍须保留其余字段。
- 人工 QA：用两份相同内容的 PDF 先后翻至第 15、85 页并设不同缩放，反序关标签、隐藏到托盘、退出重启后分别重开核对。用可控测试暂停点保证覆盖归并竞争；人工路径不替代并发测试。对比连续滚动的 IPC 次数、数据库写入数、首开与关闭耗时；WS-04 再验显式副本各自恢复。

<a id="file-01"></a>
### FILE-01 设计验收 · 2026-12-17

- **设计已完成**：基线 `ff71435`，用户验收 [ADR-009](adr/009-resource-status-and-content-version.md)（Accepted）与[架构契约 §3.4](architecture.md#resource-status)，提交 `docs(file-01): accept resource status and content version design`。区分已接管基线和外部观察。常规检查不读正文，按需采样上限 128 KiB。缺少可靠版本证明时不混用新旧内容。本次无代码、依赖、数据库或安装包变更。
- **已核对**：Rust 1.100.1 的 Windows `volume_serial_number()`、`file_index()` 探测均报 `E0658`，首版允许缺少对象身份。现行 VFS 单元测试 8 项、引擎哈希漂移、日志 Tail 轮转和 gzip 历史读取各 1 项通过。

<a id="file-01-runtime"></a>
#### FILE-01 运行时实现方案 · 2026-12-18 复审

**运行时查询已实现；2026-12-19 验收未通过后完成最小修复，2026-12-20 联合验收通过。** 以下保留原方案，验收时以当前源码和实测核对各项边界。按 ADR-010 **01–03、05、08、11、12、15–18**，五类查看器共用的来源观察作为内置基础能力，离线可用，按需执行。沿用[架构契约 §3.4](architecture.md#resource-status)的六种可用性和五种变化结果。方案不新增依赖、crate、常驻线程或 SQLite 迁移。查询不写历史、身份、进度或授权，不启动监听和刷新。`(doc_id, content_generation)` 只在本次运行中标识阅读基线，不能作为持久引用或写回许可。

| 接入点 | 拟议改动与边界 |
| --- | --- |
| Core / VFS | `omniview-core/src/resource_status.rs` 描述观察对象和可选能力；`ResourceHandle` 增加可取消观察的保守默认实现，保留 `live_stat`。区分当前地址、实际打开对象与固定快照。缓存大小不冒充实时值。由 VFS 提供与本次读取器绑定的可选事实，按地址复查不能替代它。 |
| Windows 适配 | 拟由桌面宿主提供 `GetFileInformationByHandle` 适配，通过 `PlatformHost` 和组装根注入本地 VFS，基于同一次打开的文件取得卷序列号与文件索引。路径转换仍仅在 VFS；平台类型、原生句柄和 Win32 调用不进入 Core、Engine、查看器或 IPC。缺失或作用域不可比时回退未知。 |
| Engine | [现有 `doc_open`](../crates/omniview-engine/src/engine/mod.rs) 在 `provider.open` 之后才取身份信息和指纹。拟在格式探测前、查看器读取及指纹完成后核对证据，优先复用同一读取对象的事实；漂移时不拼接基线，不以事后值覆盖已读内容。`OpenDocSession` 仅留轻量基线、受限观察能力和观察顺序，不为查询延长原生句柄或解压副本寿命。 |
| 内容接管 | `DocumentSession` 按需提供已接管证据，内容代次从 1 起，与基线一起发布。文本追加、截断、轮转成功接管才换代，并废弃不适用的旧摘要。编码切换会改 `content_rev`，索引追赶也可能返回 `Appended`，两者均不代表新字节。查询、忽略、哈希归并和重载失败不换代。成功重开用新 `doc_id`，gzip 和纯 CR 转换均观察原件。 |
| IPC / 桌面 | 引擎 `engine/ipc.rs` 声明 `doc_get_resource_status`，由 `commands/doc.rs` 异步转发、`lib.rs` 注册。首版壳在准入和交付时核对实际调用窗口，仅允许主工作区；引擎复用 `begin_doc_call` 登记活会话，提交时复核来源权限、代次和顺序，前端复核绑定。`docClient` 沿用 `nextEngineRequestId()` 分配唯一非零安全整数，跨窗统一取号由 WS-03 接管。 |
| 契约生成 | 由 `omniview-wiring/examples/ipc_contract.rs` 导出 `ResourceStatus`、命令映射与真实调用，`CoreCommandMap` 预计从 25 项增至 26 项。按 [ADR-005](adr/005-rust-owned-ipc-contracts.md) 生成 `generated/core.ts`，同步 IPC 文档和工程契约统计。 |

**检查策略**：建议保留 `(doc_id, request_id)`，不接收客户端 URI 或基线。常规元数据检查正文 **0 B**。由引擎按固定策略触发复核：例如等长但时间改变、缺乏更强结论且有可比基线时，授权及来源均允许才采样。按[现有指纹](../crates/omniview-engine/src/fingerprint.rs)的长度编码和头尾重叠规则，用本次读取器实际长度定位尾部；采样前后复核，短读或漂移即丢弃，单次合计 **≤128 KiB**，不重试扫全文件。即使短文件样本覆盖全部字节，也不凭快速指纹提升连续性；两次稳定观察绑定的完整摘要或可靠来源版本才可作强证据。

**调度预算（建议初值，未实测）**：[共享池](../crates/omniview-core/src/scheduler.rs) 的 2–4 个引擎工作线程不可抢占，哈希和索引可能占满；提优先级不能解除已阻塞的 I/O。建议在统一调度预算内隔离阻塞探测，按需启动、空闲退出，全引擎最多 1 个执行、8 个排队，每次最多 16 个订阅者；计入应用级线程、内存和退出预算。相同会话和代次只共享来源、权限及校验策略相容的一次检查。订阅者独立取号、取消，等待上限 1,500 ms 含排队；最后一个离开或关文档才取消底层工作。超时后未返回的 I/O 仍占额度，不补开线程；其他文档受阻时有界失败，不误报文件状态。无查询时不轮询。

**传输与失败处理**：请求 camelCase，响应字段和枚举值 snake_case。时间对外为 UTC Unix 毫秒，内部保留来源精度；未知或超出 JS 安全整数的可选数值为 `null`。元数据可用性和正文访问分别报告，未探测正文为未知。来源错误返回结构化观察。无效会话、未授权、取消、代次失效、超时和过载走 `AppError`，用 `params.reason` 区分，超时和过载可重试。禁止返回原始系统错误、路径或对象标识。

**Windows 探针（前次实测，Rust 1.100.1、本机 NTFS）**：直接调用上述系统接口可编译运行。原地改写和追加保持对象身份，重命名替换、删除同名重建改变身份；重建时创建时间可相同。共享读取器在重命名替换后仍读到旧内容。此结果不证明同对象字节不变，也未验证 ReFS、网络盘或真实拔盘。

| 本机现象 | 首版拟议映射 |
| --- | --- |
| 已有目录下缺文件：系统错误 2 | 来源明确不存在时为 `Missing`。 |
| 父目录不存在、未挂载盘符：均为 `NotFound` / 3 | 在同一预算内核实卷和父级可用性；不能确认则 `Unknown`，明确暂不可用才报 `TemporarilyUnavailable`。 |
| 独占锁：元数据成功，正文打开为 `Uncategorized` / 32 | 保留元数据 `Available`；实际探测到共享冲突才报正文 `TemporarilyUnavailable`。明确拒绝访问才报 `AccessDenied`。 |

**开工确认点**：先核对 [ADR-009 §2–4](adr/009-resource-status-and-content-version.md) 与[架构契约](architecture.md) §2.1、§2.2、§2.4、§3.1、§3.4，确认同一读取器取证与宿主注入接口、调度隔离及退出、采样触发、权限复核和失败原因取值。现有 [VFS 路由](../crates/omniview-vfs/src/router.rs) 同 scheme 注册会替换整个提供者，不能为加身份探测丢失 `open_read_within` 和目录扫描语义。接口调整先修订相应契约并经 Gate 1 确认。

**验收分工**：对照 [ADR-009 的 20 个场景](adr/009-resource-status-and-content-version.md#scenarios)，FILE-01 验 01–14、17–20 的查询、错误和并发部分。`kernel_tests.rs` 加入打开中漂移、共享池满载、单个探测挂起、排队取消、换代迟到和 10 GB 计数读取器；`ipcContract.test.ts` 验真实请求、空值、精度及错误，桌面另验调用窗口。未使用查询时对照冷启动、100 MB 文本打开、滚动、关闭及 RSS；启用后量排队、超时后实际占用和安装包。按 ADR-005 生成类型并执行[标准检查](../AGENTS.md)。FILE-03 补属性实机验证；06 的读取结果归 FILE-04，15–16 的接管联动归 FILE-02，09、19 的跨窗及共享视图部分归 WS-03 / WS-04，13 的真实临时来源归 OPEN-01。

<a id="file-read-guard"></a>
#### FILE-04 读取边界 · 2026-12-20 联合验收通过

**为什么另列**：切焦检查不能覆盖持续滚动。[大文本](../crates/omniview-viewer-text/src/index.rs) 在块缓存未命中时重新打开读取器；`read_cached_tail` 也走 `read_range`，未命中时可能把新来源当成旧尾部。[图片缓存标记](../crates/omniview-viewer-image/src/tile_pyramid.rs) 仅使用 URI、大小和修改时间。按 ADR-010 **01、08、11、16**，先用可控替换验证旧索引、旧缓存和在途结果，再按格式接入。

- 核对实际读取对象，提交前再查内容代次。可靠身份不同可判替换；相同身份不能排除原地改写。Tail 先留存旧代证据，验证覆盖旧前缀后再增长、尾部未缓存、轮转和正常追加；不能把两次读取新来源当作连续性证明。
- 首轮对比“按地址重开并核对实际对象”和“复用查看器已持有的读取器或固定快照”。同一读取器可能隔离重命名替换，但不隔离原地改写。分测无对象身份、同大小同时间替换、中段改写、外部编辑器保存、关文档后句柄释放及滚动 P95；不能靠全量复制、每块算全文件哈希或常驻额外查询句柄达标。
- 可独立使用的旧快照继续显示；要求连续性却无法证明的读取暂停并交 FILE-02 提示，禁止新旧混用。首个设计验证须同时通过“未变的大文件可连续深滚”和“同大小同时间替换不污染旧索引”。若来源无法两者兼得，须明确支持范围、成本和降级方式并回审；不以弱证据放行，也不把所有未缓存读取一律暂停当作通过。逐格式记录实际结果，单个格式通过不代表五类全部通过。

**2026-12-19 审计与最小修复结论（历史记录，后续见[联合复验](#a1-a2-recheck)）**：

- **大文本**：修复索引未完成时 Tail 增长后基线未重绑导致的确定性卡死；Tail 接管核对对象身份、旧尾证据与实际打开对象，增长型 rename-over 不再洗白；搜索、find-next 与 insights 改走已验证句柄；块缓存/索引提交带内容代次围栏，短读与扫描中改写不提交；小文件与 gzip 快照读取有界。未变大文件在强身份/revision 下可连续深滚；弱证据活来源未缓存读取 fail-closed，深滚不可用是明确降级，不以大小/时间放行。
- **图片**：强身份/revision 标记纳入创建时间；无强证据时缓存标记每次唯一，禁止共享预览、tile、解码池、缩略图与预取复用旧内容；sibling 缩略图先打开实际对象并以强标记为键、经 `ObservedHandle` 读取。弱证据下牺牲共享缓存命中，不混代。
- **EPUB / Office**：EPUB ≥4 MiB 不再常驻 `ZipArchive` reader，每次按需经观察句柄重开并校验 entry 名；小 EPUB 快照有界读取。Office 冷表加载丢弃常驻 workbook 后重开，calamine 克隆 reader 的受阻理由不再压成损坏文档，sheet meta/公式扫描的删除、锁、权限与换源理由向上透传。已缓存章节/表格仍可作为旧快照显示，未缓存读取受阻不降级伪造。
- **PDF**：小快照有界读取并在读后复核，worker 死亡重试保留已验证快照；本地流式 worker 按路径重开前后核对；Ready 流式后端每次未缓存操作（渲染、文本、链接、注释、搜索、附件、打印、预取）前后复核，期间换源的结果丢弃且不入缓存；缓存页/文本可继续显示；attach/unlock 清理页级缓存与链接上下文；worker 打开的删除、权限、共享冲突分别报告。当时未覆盖 PDFium 真实流式读取、休眠唤醒与 Windows 锁/身份语义。
- **通用接口**：受阻理由统一为 `source_changed`、`missing`、`sharing_violation`、`access_denied`。invoke 路径由 `docClient` 通知外部变更注册表；资产协议对受阻错误返回 409 与 `X-Omniview-Error-Reason`，fetch 型 Office/EPUB/文本/PDF 总览路径据此通知。`<img>` 型页面/瓦片无法读取响应头，FILE-02 已以 onError 触发状态复核并由探针分类，不直接误报。
- **不可排除的残差**：同大小、同 mtime 且身份不变的原地改写，读取期间换入又换回，以及文件系统时间粒度/回拨造成的不可见改写，现有证据无法可靠区分；不靠全量复制、每块全哈希或常驻额外句柄掩盖。完整哈希分类仍按 FILE-01 记录延期。

**2026-12-20 FILE-01～04 / XLS-01 复核（已验收）**

- Windows 非桌面宿主也可通过本地 VFS 取得已打开文件的对象身份。打开时复用指纹句柄观察，发现可比证据冲突则拒绝发布。接管、探针交付与取消按代次协调。Tail 小文件验证完整旧前缀，大文件增长时重建索引与派生缓存，首尾采样只辅助区分追加与轮转。真实 IPC 复测改写前缀再追加，返回 `rotated`，首行与磁盘一致，代次为 2，无重复提示。持续高频追加超大日志的索引追赶成本待复验。
- Markdown 元数据就绪后恢复轮询，gzip 保持快照；属性仅展示已验证摘要。工作表搜索返回前复核来源，监控观察同步给搜索视图。EPUB 和 XLSX 复用已校验的条目大小，实际读取仍核对来源。
- 窗口内打开对照（本机 Windows，隔离 QA 标识，各 3 次）。相同 Rust 调试壳搭配两版生产前端，前两次 Ctrl+O 用系统框计时后自动取消，再回放测试 URI，后续直接回放。以发起打开至查看器报告首屏内容计，首次加载 XLSX 中位数 333 → 42 ms；首次文本最大值 356 → 79 ms，EPUB 最大值 336 → 59 ms。旧版部分查看器加载后仍等待约 300 ms，改为按需加载完成即局部渲染。同一批系统框从命令进入到可见的中位数为首次 178 ms、再次 130 ms，保留系统框。
- 独立 Release 对照（修复前 `fb9a2a6` 与候选版，各 3 次）。已打开 PDF 的窗口接收另一进程传入的文件，按启动第二进程至测试窗口正文区域像素变化估算，中位数小文本 339 → 191 ms，100 MB 文本 370 → 175 ms。包含单实例转发与采样开销，不能作为纯引擎或冷启动指标。冷启动文本未见稳定改善。原生首页空载 2.5 秒主进程 RSS 中位数 21.54 → 21.57 MiB；正式安装包 9,088,672 字节（8.67 MiB），通过 15 MB 门禁。

<a id="a1-a2-recheck"></a>
**2026-12-20 A1 + A2 联合复验 · `e7c7654`，用户确认通过**

- **FILE-01 / 04 / 02**：Windows NTFS、隔离样本、调试版无头引擎。独占锁下元数据可用、正文暂不可用，解锁恢复。等内容、等修改时间的同路径替换连续两查均报 `Replaced`，代次仍为 1；移走文件后报 `Missing`，无旧大小。大文本、PNG 瓦片、流式 PDFium worker、EPUB 章节和 XLSX 缓存表搜索在换源后均返回 `source_changed`。改写旧前缀再追加触发 Tail 轮转，接管后代次 2，复查无新变化。
- **XLS-01**：三表样本确认隐藏标志及两张可见表的物理命中 B2、C3。将 `large_100k.xlsx` 的 10 万行放入第二张表，每次重开后查未加载的第二表，任务注册 10 ms 后取消。10 次均终止并释放任务，取消至线程返回 P50 1.16 ms、P95 2.47 ms（最近秩），未取消对照 1 次 1494 ms。仅计引擎，未覆盖 WebView2 按键延迟、XLS/ODS 或元数据解析各阶段。
- **自动化**：按工程契约 §8 本地复验，复用 smoke 样本和已校验 PDFium。Rust 工作区 707 通过、21 忽略；IPC 契约 wiring 9 通过，桌面 97 通过、6 忽略。格式、Clippy、类型、IPC 生成一致性、架构及 Python 27 项通过。前端首次 916/917，FILE-02 的 `externalChangeMonitor.test.tsx` 刷新后横幅断言失败；单文件 12/12，全量复跑 917/917。模拟源刷新后仍返回 `indeterminate`，复查可再次显示横幅，断言依赖时序，后续已由 QA-03 补测两种结果。
- **人工复核**：FILE-01/03 在文本和 Office 用 `Alt+Enter` 对比当前大小、修改时间与打开时格式，切换及关闭不串结果。FILE-04/02 持续阅读时换源、切回、忽略、刷新失败再重试，确认不混读且成功后位置合理，补测真实权限与双栏焦点。XLS-01 选全部可见表，核对隐藏表排除、F3/Shift+F3 往返、Esc 取消与换源失效。未重打包，沿用上方 Release 记录。

<a id="text"></a>
## 3. 文本、代码与历史日志

| 编号 | 优先级 / 规模 | 状态 | 任务与验收要点 | 前置 |
| --- | --- | --- | --- | --- |
| TXT-02 | P1 / 小 | 已完成（用户验收通过） | **显示空白字符**。可切换 Tab、空格和行尾标记；复制、查找、高亮和字节坐标仍指向原文。已通过 CSS 伪元素 + `data-source-content` 外部行尾标记实现（零新增依赖/零 Rust 改动，7 语种文案 + 视图状态持久化），2026-12-20 在 `e7c7654` 复跑空白字符、文本查看、选区和布局守卫 5 个文件共 72 项通过。用户确认验收通过。 | — |
| TXT-03 | P1 / 中 | 自测通过，待人工 QA | **纯文本和源码打印**。已新增 `TextPrintModal.tsx`（命令面板入口）并扩展 `readerPrint.ts` + `index.css`（`data-ov-print="text"`）：支持全文（经 `textReadViewport` 从第 1 行分页读取，上限 5,000 行 / 单行 4,096 字符并显式提示截断）、当前选区、行号与长行折行开关，隐藏软件外壳，七语齐全。2026-12-20 补强与真引擎 E2E：补 `data-ov-print-doc={docId}` 隔离双栏分屏打印、关闭/`Esc`/切换文档取消、0 行空文件安全处理、结构化 `AppError` 本地化展示及布局守卫；`d1Batch1E2e.test.tsx` 实测 >5.2 MiB 未完索引大文件修复提前止于 2,000 行的缺陷（持续拉取至 5,000 行并正确提示截断），并验证双栏隔离、取消、空文件与后端错误。人工 QA 精简为 1 项系统打印预览目视复核。 | [TXT-01](#txt-01) |
| TXT-04 | P1 / 大 | 自测通过，待人工 QA | **只读文本 Diff**。已按 [ADR-019](adr/019-readonly-diff-compare-and-dual-open.md) 实现（`61ac8db`）：双通道零拷贝（`text.diff_window` 控制面 + `omniview-asset://…/diff-window/` 数据面），共同前后缀裁剪 + `u32` 行哈希 + Myers $O(ND)$ / Hirschberg 线性空间分治，编码/行尾归一化且保留原文 0-based 行号，Unicode 标量 `inline_spans`；预算降级单侧 `<= 4 MiB` / `<= 50k` 行超限 `too_large` 有界前缀、`D > 8,192` `partial_fallback`、二进制 `binary_rejected`、`CancelToken` 取消、单会话 1 个 `CachedDiffIndex` 退出即释，零合并写回/零新依赖。`diff.rs` 11 项单测与 `textDiff.test.tsx` 6 项覆盖双栏/行内高亮/三横幅/差异导航/取消释放/选文件。选文件、导航、横幅与取消待 Windows 实机。 | WS-02 |
| TXT-05 | P2 / 中 | 已评估，自测通过，待人工 QA | **Unicode 正则属性**。2026-12-20 评估（本机 Linux 实测，非 Windows 实机）：后端 `regex` 现行 feature 为 `unicode-perl` + `unicode-case`，`\p{…}` 仅 Perl 表内的 `\p{Nd}`、`\p{White_Space}` 可用，通用类别与脚本（`\p{L}`、`\p{Mn}`、`\p{Script=Han}`、`\p{sc=Hiragana}`、`\p{Alphabetic}`、`\p{Emoji}`）均为编译错误并经 `INVALID_REGEX`/`regex_invalid` 呈现（文本查找/过滤、EPUB）；前端 JS 带 `u` 标志则全部可用。开启 feature 的体积增量（独立 release 二进制、LTO+strip 实测，应用内增量近似）：`unicode-gencat` +55,944 B、`+unicode-script` 合计 +102,256 B、`+unicode-bool` 合计 +202,672 B、全 `unicode` +263,984 B；2026-12-20 用户批准 `gencat`+`script` 档并已落地（workspace 统一开启；独立无头/FFI 构建下 `\p{L}`、`\p{Mn}`、`\p{Script=Han}`、`\p{sc=Hiragana}` 可用，`\p{Alphabetic}`/`\p{Emoji}` 报错；桌面构建因 `tauri-utils` 传递开启 `regex/default` 含 `unicode-bool`，故 `\p{Alphabetic}` 与 `\p{Emoji}` 也可匹配，`\p{InvalidProp}` 仍报错）。组合字符前后端一致为码点语义：预组合 é 与 e+组合重音互不命中，无规范化；`.` 两端均匹配整码点。最小修复（零新依赖）：前端 JS 搜索/高亮统一 `compileUserRegex`（u 优先、身份转义回退；`[[:alpha:]]`、`\A`、`\z`、`\b{…}` 及无效 `\p{…}`/`\u{…}` 拒绝回退，避免静默字面量或错误高亮），覆盖 Markdown 阅读器（此前 `\p{L}` 静默按字面量 `p{L}` 搜）、散文阅读、结果摘要与行高亮；修复零宽命中在星平面字符前 `lastIndex += 1` 落入代理对导致 Unicode 模式 exec 死循环（行高亮、EPUB 高亮、阅读器、散文四处）；分段 Markdown 全文搜索无效正则不再静默返回 0 命中，引擎报错并经搜索栏呈现、清旧命中且抑制 JS 高亮发明命中。残余：独立无头/FFI 构建下后端布尔属性（`\p{Alphabetic}`/`\p{Emoji}`）不支持并报错呈现（桌面构建因 `tauri-utils` 统一合入 `unicode-bool` 均支持）；引擎 `\d`/`\w`/`\s`/`\b` 为 Unicode 语义而 JS 高亮为 ASCII（如 `\w+` 命中 CJK 但高亮只标 ASCII 部分），计数/跳转以引擎为准、高亮为子集，未做模式重写；JS 阅读器方言与引擎方言仍有固有差异（前瞻仅 JS、`(?P<…>)`/`[[:alpha:]]` 仅引擎），错误均呈现不静默。 | — |
| LOG-01 | P1 / 中 | 已评估，自测通过，待人工 QA | **多条件日志过滤提速**。2026-12-20 评估（本机 Linux、4 核、确定性合成日志 70 万行/55.1 MiB、release 中位数，基准 `crates/omniview-ext-text-insights/examples/log01_filter_bench.rs`，样本不入库）：串行过滤全扫修复前单条件 230ms、三条件 AND+排除 223ms、ANY 339ms、仅级别 198ms、仅时间区间 315ms、时间+关键词 297ms、错误+堆栈关联 173ms、无命中 186ms；对照并行字面量搜索三条件 79ms（1 万命中上限、不算级别计数/时间/堆栈）、串行搜索三条件 531ms。瓶颈不在并行度而在每行固定成本：无条件先做级别检测与时间解析（含每行分配 matched 字符串）。最小修复（语义不变）：条件按词条→时间→级别顺序求值、级别仅在条件全过时检测、时间戳提取免分配、级别 token 按长度分发。修复后单条件 122ms、三条件+排除 103ms、ANY 242ms、仅级别 178ms、仅时间 248ms、时间+关键词 114ms、错误+堆栈 159ms、无命中 70ms（约 450–790 MiB/s），与并行搜索同量级且多算级别计数/堆栈关联/100 万匹配上限；首段 120 命中/4 MiB 同步返回、后续 4 MiB 渐进后台扫描已存在。**结论：暂不并行化过滤**（堆栈状态跨分片归并复杂度不值），若将来全扫完成时间成瓶颈再按搜索的分片模式加堆栈边界归并。新增等价测试：组合条件匹配/堆栈附着/级别计数不变、渐进分段与单次全扫一致、预取消不报 EOF、免分配时间戳与原提取一致。残余：纯时间区间行（无时区）按日内毫秒比较、与 epoch 区间不匹配即排除；未知级别字符串使级别过滤无匹配；超长行正则窗口取消粒度为段。 | PERF-01 |
| LOG-02 | P2 / 中 | 自测通过，待人工 QA | **纯 CR 与 gzip 大文件成本**。2026-12-20 经用户审批完成评估与最小修复（合成 62.9 MiB/70 万行日志，Linux release 中位，非 Windows 实机）：CR 转换原逐字节扫描致全索引 264 ms（LF 12 ms），改 memchr 定位 CR 后 23 ms、深跳与 LF 同级（约 0.4 ms），原件字节/行坐标等长映射不变，跨块 CRLF 与 UTF-16 含 0x0D 字节字符不误转；CR 读取器 EOF 重复读不再重载末块。gzip 打开即全量解压入共享 256 MiB 预算快照（62.9 MiB 约 306 ms；320 MiB 载荷截断至恰 256 MiB 约 1.3–1.5 s、RSS 增约 247 MiB，状态 Budget 并有部分结果告知、Tail 禁用；预算耗尽时第二个 gzip 打开明确报 `gzip_budget` 而非部分打开，关闭后预算释放可再开）；解压改直写保留页免逐页拷贝。打开阶段取消评估：`OpenRequest` 无取消令牌、打开为同步 spawn_blocking 且无占位标签可关，关窗由 bind 失败回收、其他打开并发不受阻，最坏浪费为一次有界解压（约 1.5 s）及期间预算占用；加取消须跨 provider 接口与引擎/前端请求登记，属架构级，记录待另行批准，未实施。真实大日志与 Windows 手感未验证。 | PERF-01 |
| LOG-03 | P0 / 中 | 用户已校验 | **日志过滤准确性**。2026-12-21 复现并修复百万行上限无提示、后台失败误报完成、JSON/logfmt 级别误判和字段误匹配，保留快速过滤前的正则。Rust 49 项、前端日志及布局 73 项、类型、架构检查通过。 | LOG-01 |
| LOG-04 | P0 / 中 | 用户已校验 | **实时日志追踪与取消**。2026-12-21 新索引就绪后预览至多 4096 行且不超过 4 MiB 的末段，前向扫描追平后归并。小文件按实际字节重扫末行，取消过期趋势图与标尺任务。53.7 MiB 合成日志连续追加错误，索引完成后首个过滤视口依次命中 1/2/3，历史完成后无重复。Rust 213 项通过（另 1 项手动基准忽略）、前端 44 项、类型和 Clippy 通过。源持续变化令索引无法完成时仍依赖稳定读取窗口。 | LOG-01 |
| LOG-05 | P0 / 中 | 用户已校验 | **日志直方图与原文定位**。2026-12-21 以实际逐行扫描替代缩放后的行号估值，按闭区间反推分桶边界。探测范围不符时按实测范围至多重扫一次。合成样本原文索引 53302 修正为 72000，第二桶与过滤均为 500，20 万行中插入的乱序 ERROR 计入。扩展 51 项与 Clippy 通过。缩放需要全扫，实际 GB 级时延待测。 | LOG-01 |
| LOG-06 | P1 / 小 | 用户已校验 | **保持排障现场与结果一致性**。2026-12-21 原文返回保留条件、位置及已展开上下文，过期过滤请求不回填，未完整扫描时不宣称零结果，摘录包含末尾预览并标记未完成。LOG-03～06 汇总：Rust 文本与扩展 214 项，单独执行历史日志基准 1 项，IPC 9 项及桌面 105 项通过（6 项实机/其他基准按默认忽略）。前端 124 文件 1168 项、类型、格式、相关 Clippy、IPC 生成一致性和架构检查通过。本机 Windows Release 55.1 MiB 合成日志，旧版 136bd64 / 修复后三条件加排除 48.5–49.9 / 50.6 ms，级别 78.2–78.6 / 78.6 ms。104,999,802 B 合成日志引擎单次打开 1.02 ms、首屏 1.11 ms、索引及深跳 17.82 ms。未测桌面绘制、安装包与 RSS。 | LOG-03、LOG-04、LOG-05 |
| LOG-07 | P1 / 中 | 已验收 | 2026-12-21 用户验收通过。 最新日志优先。末尾打开、末条 ERROR/WARN、倒序过滤、最近行数与时间窗口、暂停新增错误计数。复核后同一轮倒序分块共享快照，读取器独立定位。Rust 216 项、前端相关 80 项、类型、格式、扩展 Clippy、架构检查通过。5 MB 以上用例验证仅过滤最近 10,000 行，索引完成后倒序定位，无 GB 级实机时延结论。 | LOG-06 |
| LOG-08 | P1 / 中 | 已验收 | 2026-12-21 用户验收通过。 单文件 Trace ID、Request ID、Span ID 与 Correlation ID 关联、时间跨度、复制与返回。LOG-07～08 复核通过，Rust 文本与扩展 218 项（另手动通过历史日志与追踪基准）、IPC 9 项、桌面 105 项（6 项实机/基准默认忽略），前端 124 文件 1171 项、脚本 32 项及类型、IPC 生成一致性、格式、相关 Clippy 与架构检查。Windows Release 合成日志 1,153,439,142 B、6,097,048 行，快照优化后热缓存单独 3 次打开至索引完成并读取末 60 行 216–226 ms，最近万行 ERROR 3.83–3.97 ms，全文件追踪 641–648 ms。优化前首次打开至末屏读取 875 ms，其他测试并发复跑 400–518 ms。尚未测 WebView 绘制、5 GB、安装包、RSS。复测用 `cargo test --release -p omniview-ext-text-insights --test insights_integration bench_latest_and_trace -- --ignored --nocapture`。 | LOG-07 |

| LOG-09 | P0 / 中 | 自测待人工 QA | **活跃大日志 Tail 增量（优化包 A）**。2026-12-21 深度审计确认：大日志开 Tail+过滤持续追加时，每轮 poll 重建稀疏索引并整表重扫过滤，`total_lines` 倒退、`added_lines=0`、过滤 `scanning` 永不完成（77 MB/700,700 行合成日志真实引擎桥复现，poll 约 170 ms/轮，debug）。修复四切片：纯追加复用 checkpoints/chunk LRU 只索引新增段，poll 不再同步扫 16 MiB；基线校验区分同对象纯增长（identity/created 不变、size 只增、头/四分点/尾共 ≤20 KiB 样本一致）与替换，样本区改写、同大小改写、轮转后追加、截断均走全量重置，绝不静默读混合内容；大文件过滤增量推进（旧末行重扫替换、同步一有界块、余量走 scheduler 后台，连续追加只延长目标 EOF 不重启 generation），preview 按重叠截断退役且 trace/truncated/partial 元数据合并上报；后台索引克隆 Arc 放锁扫描，任务带 storage 身份+索引 generation，过期不发 `index_completed`，切编码/轮转/关文档取消。修复后同桥对照（67.6 MB/700,700 行，Linux debug）：poll 1–2 ms/轮，total 单调、added 精确、过滤同轮追平且 scanned 精确、无重复。Rust 文本 167 项、扩展 32+24 项、前端日志 32 项、fmt、相关 Clippy、架构检查通过。残余：样本外区域的同对象原地改写无法靠有界样本检出（与既有尾部样本口径同级）；correlation/倒序/截断结果集追加仍整表重扫（后台+preview）；Windows/WebView2 实机未验证。 | LOG-04 |


| LOG-10 | P1 / 中 | 自测待人工 QA | **大日志滚动丝滑（优化包 B）**。2026-12-21 深度审计第 5–9、12 条：逐行滚动曾每行一次全窗 IPC（98% 重叠重序列化）加整树重渲染。六切片：前端源/过滤视口窗口缓存切片（fetch 高度+200 行跑道、近边缘预取、epoch=文档/编码/轮转代次/文件大小且 total/matched 变化即失效，连续滚 100 行组件级 mock 计数 IPC 由约 100 次降至 1 次）；行组件 memo（terms 提 map 外、书签 Set、工具栏/minimap 桶层/直方图 memo、setInfo 相等守卫，工具栏含实时行号仍随滚动更新）；后端视口零拷贝（短行借用 chunk LRU 切片，跨 chunk 只复制到换行，单视口 2M 列总预算）；超长行行尾负缓存（已确认截断不每帧重扫 8 MiB，truncated/inexact 语义不变）；滚动游标（最近 generation/epoch/line/offset 顺序续走，追加保持前缀有效、轮转/切编码失效）+ LRU 时间戳 + checkpoints Arc 共享；wrap/字号/窗高/直方图开关变化按当前 startLine 重写 scrollTop。Rust 文本 170 项、扩展 32+24 项、前端日志 38 项（含新增窗口缓存与滚动 IPC/metrics 测试）、tsc、fmt、相关 Clippy、架构检查通过。残余：wrap 长行子行偏移（审计第 10 条）与拖滚动条 rAF（第 11 条）未做；负缓存下追加延长超长行时 inexact 总长为旧下界（checkpoint 出现后精确）；Windows/WebView2 实机滚动手感未验证。 | LOG-09 |

| LOG-11 | P1 / 中 | 自测待人工 QA | **大日志位置锚点统一（优化包 C）**。2026-12-21 深度审计第 21、22、44 条：查找↔过滤切换丢位置且首命中不揭示、过滤微调跳回顶部、退出倒序抛到最旧端、trace/窗口往返丢原过滤与 Tail 暂停态。三切片：统一以当前首行源行号为锚点（过滤模式取首行源行），过滤条件变化后经 1 行视口读二分定位到新结果最近行（扫描未完成时待扫描结束再定位、用户已滚动则放弃），窗口缓存 epoch 随过滤请求变化不读旧窗；切查找揭示离锚点最近命中，防抖期 Enter 与首次步进停在首个/最近命中不跳过；trace 与最近窗口往返保存并恢复原查找/过滤条件、时间范围、详情抽屉与 Tail 暂停/跟随态（恢复不自动跳尾），退出倒序回原首行；直方图柱普通点击跳该时段首行（过滤中在结果内定位），Shift+点击/拖动刷选仍选区过滤。前端日志 48 项（含新增锚点单测 5 项与往返组件测试 5 项；P2/userJourney 两项直方图断言按新语义改 Shift+点击）、tsc 通过。残余：竞态守卫（包 D）与 stale 标记（包 G）未做；Tail 暂停期间已累计的待读计数在往返后重新累计；Windows/WebView2 实机未验证。 | LOG-10 |

| LOG-12 | P1 / 中 | 自测待人工 QA | **大日志竞态守卫补齐（优化包 D）**。2026-12-21 深度审计第 19、20、26 条：查找分支先 await 取消后才分配 id，慢取消确认可让旧条件反超新条件（最明确隐藏 bug）；停止扫描不失效 id，旧批次可复活 scanning；恢复只清过滤 id；书签乐观更新失败静默分叉，备注无锚点回退 0/0 改锚、删除后 blur 可复活。四切片：查找先预留 id 再 await 取消（推广过滤分支范式，取消失败不阻断）；停止/清空/恢复切文档轮换 search 与 filter id 并清 pending 批次、取消旧任务；书签队列失败回滚（新增/删除/备注/清空均恢复且不覆盖期间新意图）并在面板提示（新增 7 语种文案），备注只写可靠锚点、已删书签备注丢弃、切文档代次隔离回滚与提示且队列保序；上下文展开带 generation+过滤 id+逐行 token（条件变化后迟到不回填、抓取中再点即折叠），摘录复制/保存与 trace 复制带代次/结果集身份校验，被取代或切文档不写剪贴板、不串话状态。延迟/失败注入新增 5 项（慢取消旧查询不启动、停止后旧批次不复活、书签新增/备注失败回滚、上下文迟到不回填；慢取消用例已验证在旧代码失败），前端日志 53 项、tsc、架构/i18n 检查、fmt 通过，后端零改动且 viewer-text 170 项、ext-text-insights 32+24 项复核通过。残余：stale 标记（包 G）与上限/长行（包 E）未做；已保存摘录文件为请求时快照，仅状态报告做代次隔离；Windows/WebView2 实机未验证。 | LOG-11 |

| LOG-13 | P1 / 中 | 自测待人工 QA | **大日志上限与长行下限（优化包 E）**。2026-12-21 深度审计第 14–18 条：搜索/过滤上限在枚举之后检查（4 MiB 段搜单字符约 400 万 ranges 约 64 MiB）、配额满仍扫完整条超长行、并行对齐串行预扫长行且 8 worker 各攒 1 万 anchors 再丢弃、一条 >64 KiB 行使整 shard 降级、preview 退役可见空洞。五切片：配额前置枚举层（matcher/filter 枚举带剩余配额+1 溢出探测，4 MiB 单行单字符区间数由约 419 万降至 10,001；过滤达 100 万上限真正停扫，渐进块按剩余全局配额+1 停）；pending 满且 include 全见、无 exclude 可推翻时行内提前 truncated（有 exclude 时不提前，防误报），过滤字节预算下沉段级（超长行中途停并带 PendingLineState 重叠恢复，不重扫不拆行），正则窗 4 MiB 降至 512 KiB；并行对齐 1 MiB 预算超限降级顺序扫描余部（首命中不被串行预扫阻塞，20 MiB 单行等价测试），共享 stop_from 按分片序停扫（早分片填满配额后晚分片停、早分片继续保首命中 exact）；UTF-8 快路径长行单独流式后 seek 回下一行恢复 ASCII 块预筛；preview 退役只按重叠截断、超上限裁剪后缀不整段丢弃，matched_levels 使 level_counts 精确扣减（查找侧无 preview 机制，已核对）。Rust 文本 175 项、扩展 34+25 项（新增密集配额/上限停扫/行内提前停/段级预算恢复/对齐降级/分片停扫/快路径恢复/轮转 preview 单调 8 项）、前端日志 53 项、fmt、相关 Clippy、架构检查通过；前端零改动、IPC 字段不变。残余：常数因子（包 F）与 stale（包 G）未做；并行线程池复用未做（每波 thread::scope）；preview trace 时间在覆盖期可能重复计数（elapsed 区间不受影响）；Windows/WebView2 实机未验证，debug 时延只看结构。 | LOG-12 |

| LOG-14 | P1 / 中 | 自测待人工 QA | **大日志常数因子（优化包 F）**。2026-12-21 深度审计第 27–32 条：JSON/logfmt 每字段全行重解析、CJK 行 ASCII 词逐 matcher 全行 fold、非 UTF-8 每行转码且锚点逐字节解码、直方图每次全扫且乱序双扫、minimap 采样计数与精确同字段且坐标混杂、倒序固定 4096 行且无时间戳整文件 viewport 读。六切片：行级 LineContext 惰性解析一次供字段/correlation/level 共享（计数器断言 3 字段+correlation+level 只解析 1 次，旧为 5 次）；ASCII needle 字节预筛（fold-to-ASCII 字符 ß/ﬀ/İ/K 才 fold，CJK 行不再建 FoldedText，FoldedText 行内共享，等价断言覆盖扩张与多字节边界）；非 UTF-8 原始字节预筛（fold 扩张字母 s/f/i/k 的不敏感针不筛、ISO-2022-JP 排除）、纯 ASCII 行借用解码、锚点 4 KiB 批量解码（目标块内逐字节定位）、UTF-16 换行 memchr+奇偶校验并补 1/3/7 字节短读等价测试；直方图单条目缓存（内容版本/过滤 generation/zoom 键，编码/轮转/追加失效）+ in-flight 合并、重试只看过滤后观测范围且仅超出探针时重扫；minimap 采样计数按窗口占比缩放为估算总量（sampled/partial 仍标注，17 MiB 均匀样本估算在真值 0.5–2 倍内断言）、采样匹配改字节坐标与错误桶统一、匹配行锁内原地计数不克隆百万行号；倒序按平均行长字节预算分块（4096–65536 行）、recent_ms 时间戳锚点复用 chunk 扫描收集 min/max（无时间戳不再 viewport 整读）、首段 ensure 改 4 MiB 可取消小步。Rust 文本 177 项、扩展 36+25 项、前端日志 48 项、fmt、相关 Clippy、架构/i18n 检查通过；前端零改动、IPC 字段不变（minimap 已有 sampled 字段）。残余：stale/反馈（包 G）未做；大文件流式过滤/搜索的段解码仍在 stream 层（预筛只覆盖 small 路径与纯 ASCII 借用）；直方图缓存为单条目，交替 zoom 仍重扫；Windows/WebView2 实机未验证，debug 时延只看结构。 | LOG-13 |

| LOG-15 | P1 / 中 | 自测待人工 QA | **大日志反馈诚实化（优化包 G，A–G 收官）**。2026-12-21 深度审计第 23、25、42、43、46 条：防抖期旧计数旧高亮冒充当前、250ms 固定轮询无退避且暂停计数 128 行串行无上限、查找模式级别/时间看似选中却不生效且错误一律报无效正则、minimap 只能点击且指示框口径不一致/直方图刷选双发与外松手吞点击、焦点丢失成簇。五切片：已提交查询快照与 stale 标记（改条件即置灰标「上一轮结果」、抽屉高亮用快照、徽标预留宽度不布局跳动）；Tail 轮询指数退避 250ms→2s（追加/恢复/窗口可见立即轮询）、暂停计数 1024 行大块+合并更新+20 万行预算超限显示 ≥；查找模式级别/时间明确标仅过滤模式生效、计数口径 title、仅 INVALID_REGEX 详情报正则无效其余保留真实本地化原因；minimap 拖动 scrub+键盘（方向/Page/Home/End）与指示框改滚动条分母、直方图刷选单发/外松手不吞点击/柱 memo/loading 置灰且不粘旧图；模式/级别/预设点击后焦点回查询框、Ctrl+F 全选已有查询、快捷键提示。新增文案 7 语种。前端日志 9 文件 53 项（含新增反馈诚实化 9 项）、tsc、架构/i18n 检查通过；后端零改动、IPC 字段不变。残余：第 10/11 条滚动模型（wrap 子行、拖滚动条 rAF）未做；Windows/WebView2 实机未验证。 | LOG-14 |


| LOG-16 | P1 / 中 | 自测待人工 QA | **大日志 E2E 缺陷修复（LOG-09～15 全面 E2E 后）**。三缺陷：`textViewer.test.tsx` 两用例 head 红（S4 滚轮断言仍按窗口缓存前语义、后台索引完成后的 total 被在途 viewport 旧快照写回致 spacer/滚动条回退）；clear-all 清除全部过滤丢 LOG-11 锚点回顶部；minimap 单窗口采样与定长行周期相位锁定（81 B/行、每 1000 行 ERROR、200 桶时 error 恒 0，缩放对 0 无效）。修复：S4 断言更新为缓存内零 IPC、边缘一次窗口取、反向本地切片、跳跃 latest-wins（prefetch 绕过 coalescer 的竞态口径核对：单在途、epoch 守卫、extend total 只进不退）；viewport/过滤视口/兜底轮询/index_completed 的 total 与 indexing 状态单调守卫，旧快照不得覆盖新 total（轮转/截断的合法收缩仍经 Tail poll 与 epoch 变更生效）；clear-all（及 Escape/关闭共用路径）捕获首行源行锚点并落回原行；minimap 每桶 4 个黄金比例抖动子窗口（总字节预算不变）只数完整行并按完整行字节缩放，定长行样本估算 error 212、桶和 206（真值 220，旧策略 0），sampled/partial 标记与 match 精确不变。前端日志 12 文件 80 项（含 textViewer 16 项全绿、新增 clear-all 锚点与 extend 单调断言）、tsc、Rust viewer-text 177 项与 ext-text-insights 37+25 项、fmt、相关 Clippy、架构/i18n 检查通过，真引擎桥 minimap 复测通过；IPC 字段不变。残余：GBK 自动检测误判（E2E 缺陷 4）按用户决定不修；第 10/11 条滚动模型未做；Windows/WebView2 实机未验证。 | LOG-15 |

| LOG-17 | P0 / 中 | 自测待人工 QA | **大日志审查回归（2026-12-22）**。扩展弱引用会话，验证关闭后双方可回收；原文和过滤缓存命中使旧请求失效，预取与前台共用单在途调度，余量 ≤8 行预取并限制为两个窗口；Tail 按大小和轮转代次刷新同行数正文、Minimap 与直方图，暂停计数隔离旧任务。增量索引识别跨写入 CRLF 和 UTF-16 半码元；过滤提交 EOF 时核对内容版本，过期仅重扫最后一个有界块；直方图版本隔离在途计算，等待者每 25 ms 检查取消。搜索与过滤按非重叠区间合并后限额，补齐合字预筛，过滤摘录校验条件与结果身份。ADR-010 01/08/09/11/16；无新增依赖或 IPC 字段。Rust 文本 180、扩展 38+28 通过，另 2 项手动基准忽略；前端 22 文件 199 项通过（含真实 Rust IPC 桥、布局守卫），tsc、fmt、两 crate 全目标 Clippy、架构/i18n 通过。Windows WebView2 帧率、长时 RSS 和安装包增量待实测。 | LOG-16 |
| LOG-18 | P1 / 中 | 自测待人工 QA | **大日志 minimap 分布可信化（优化包 H，组合优化系列首包）**。2026-12-22 复审 P1-1：采样桶逐桶缩放把均匀分布 ERROR 投影成假爆发（80 MiB/700,700 行、每 1000 行 ERROR、240 桶时仅 5 桶非零、单桶 91、桶和 455 与 level_counts 457 不一致）。修复：采样字节预算不变（每桶 4 KiB 抖动子窗口），桶估计改空间高斯平滑+全局均值收缩，带宽与收缩权重随采样命中数/覆盖率自适应（命中少诚实模糊、命中多近精确、高覆盖自动退回精确缩放），最大余数归一化使桶和与 level_counts 同源同值；未采样桶（取消/读失败）保持 0 不伪造分布，sampled/partial 标记与 match 精确不变。同一合成样本改后非零桶 240/240、单桶峰值 2、桶和=level_counts=456（真值 700，总量估计由采样命中数决定、与改前同量级未退化）；真实爆发样本（1000 ERROR 集中首 1 万行）峰值 78、891/1009 质量留在头部 24 桶，未被抹平；定长行相位锁定样本（LOG-16）不回归。minimap 耗时 debug 同量级（改前约 108–146 ms、改后约 112–169 ms，Linux 结构性数字）。Rust ext-text-insights 40+28 项、fmt、Clippy 通过；IPC 字段不变、无新增依赖。残余：稀疏命中下分布只能诚实模糊、不能定位到单桶；总量估计精度仍受采样命中数限制；Windows/WebView2 实机未验证。2026-12-22 评审复核：采样平滑/归一化实现与 Rust 回归一致，未发现新增缺陷；新增真实 Chromium+Rust E2E log-minimap-distribution（LOG-18:1，150k 行/19.5MB ERROR 均匀稀疏样本，核验错误密度条 ≥90 条且覆盖全高）。 | LOG-17 |
| LOG-19 | P1 / 中 | 自测待人工 QA | **大日志时间窗口与缓存复用（优化包 I）**。2026-12-24 `dc48546`：最近时间以物理顺序最后可解析时间戳为准，分块返回、可取消，扫完指定范围；仅凭后缀单调提前停止会漏掉孤立乱序命中，已撤销该优化（2026-12-22 的 79 MiB/700,700 行 Debug 3.48 s→约 0.5 s 为历史对比，不再作为当前基准）。保留 4 条目直方图缓存，按内容版本、过滤和缩放隔离；全量↔过滤交替历史 Debug 约 4 s→再次命中 0 ms。Minimap/直方图对纯增长防抖 2.5 s/3 s，持续追加时延至停顿后刷新，重开、清过滤和切换缩放立即取。Tail 暂停阅读时复用已缓存的稳定行（10 轮追加零视口 IPC），旧 EOF 预取重读并替换可能被续写的末行。`log-tail-incremental` 验证并发追加、上滚暂停和恢复跟随。见下方联合验证。 | LOG-18 |
| LOG-20 | P1 / 中 | 自测待人工 QA | **大日志 poll 并发报错降级+静默失效封口（优化包 J）**。2026-12-22 复审 P1-4/10。切片 1 poll 降级：adopt_append 不再要求观测 size 与调用方 stat 精确相等，stat 后继续纯增长时采纳观测尺寸并回传，session 以采纳尺寸为新基线（防下轮误判轮转）；小文件候选只读 stat 尺寸前缀快照，超出部分归下轮追加。压力实测（100k 行大日志、写线程每 5ms 追加、100 次 poll）：改前报错 2/100，改后 0/100 且连跑 5 轮全过，总行数单调、收敛到精确行数（新增回归测试）。真轮转/截断/同尺寸改写/增长+中段改写仍由既有分类矩阵测试守卫识别。切片 2 field_terms 封口：计入 has_non_time_criteria，单独传入时作为 include 结构化条件编译（已列为 exclude 的字段项保持 exclude 角色），非法字段项明确报错不再静默全量；空条件全量语义不变（新增回归测试）。Rust viewer-text 181 项、ext-text-insights 41+30 项、fmt、Clippy、架构检查通过；IPC 字段不变、无新增依赖。残余：增长同时改写未采样区仍不可见（既有采样口径）；Windows/WebView2 实机未验证。2026-12-22 评审复核：adopt_append 采纳并发增长尺寸与小文件定长快照实现一致，未发现新增缺陷；新增真实 E2E log-field-filter（LOG-20:3，inspector 结构化字段过滤 + 清空恢复）与 log-tail-incremental 的并发追加无错误提示验证。 | LOG-19 |
| LOG-21 | P1 / 中 | 自测待人工 QA | **大日志组合现场完整性（优化包 K）**。2026-12-22 复审 P1-7/8/11、P2-11。切片 1 堆栈口径统一：Trace（correlation）与倒序（newest_first/recent/last_only）不再强制关闭 include_stack_traces，前端 scope payload 与 startTrace 同步去掉强制关；倒序 chunk 边界避开堆栈组（边界落在潜在续行时上移至组首，有界于 follow 上限），last_only 保留最新命中及其堆栈组并重算 attached/level_counts。700 ERROR+1400 堆栈样本（>4 MiB 大文件路径）正序/Trace/倒序三口径均为 matched 2100、attached 1400（改前 Trace/倒序 700/0）；开关关闭时三口径均为 700/0。level_counts 口径变化：Trace 附着堆栈行不计入 level_counts（与正序级别过滤把堆栈计入 other 不同，既有分母差异未动）；last_only 的 level_counts 改为只统计保留组（此前统计整个首 chunk）。切片 2 过滤结果缓存一轮：相同条件重应用直接返回 active 结果；切换时把已完成轮次快照入单条目缓存（条件全等+content key：revision/file_size/total_lines/encoding/indexing_complete），切回精确命中恢复并交换快照；追加/轮转/编码变更经 revision 与 key 双重失效。64 MiB/70 万行合成样本（debug）：同条件重应用 722 ms→0.08 ms，切走再切回 743 ms→7.4 ms；追加后切回包含新行（回归测试）。切片 3 空查询切查找保锚点：find 空查询提前 return 前跳过滤锚点源行（jsdom 断言落到源行 500，改前失败）。切片 4 往返保现场：round-trip 快照新增 expandedContexts 与 focusedLine，trace/logWindow/普通过滤三条恢复路径均恢复且不被恢复自身的 invalidate 清掉；书签跳转清过滤前保存快照并显示「返回过滤」入口（7 语言新键 text_viewer.return_to_filter），点击恢复条件/位置/展开/焦点，过滤恢复走切片 2 缓存。Rust ext-text-insights 41+32 项、前端日志相关 10 文件 117 项、tsc、fmt、Clippy、架构/i18n 检查通过；IPC 字段不变、无新增依赖。残余：缓存为单轮且快照克隆 matched/offset 向量（上限 MAX_FILTER_MATCHES 对，约 16 MiB）；reverse_hint 为静态文案，关堆栈开关时横条仍写附带堆栈；书签返回一并恢复 capture 时的 Tail/inspector/时间区间；Windows/WebView2 实机未验证。2026-12-22 评审复核：堆栈统一附着、单轮缓存与往返恢复逻辑与测试一致，未发现新增阻断；新增真实 E2E log-filter-roundtrip（LOG-21:1/3，ERROR 过滤附着堆栈、Trace 附着堆栈并返回恢复、书签跳转 return-to-filter 恢复）。 | LOG-20 |
| LOG-22 | P1 / 中 | 自测待人工 QA | **大日志深跳定位语义（优化包 L）**。2026-12-22 复审 P1-5。切片 1 定位中占位：深跳未索引区不再返回 0 行空白，视口响应明确 locating，前端显示定位中/近似位置横幅（7 语言新键 locating_line/approximate_rows），索引追平后精确读自动替换且近似行不入窗口缓存。切片 2 比例估算定位：全文件四分位密度采样（4×1 MiB）估算总行数，密度变异系数 >0.35 或 CR-only/超长行区只显示定位中不显示近似行；置信时按比例估算字节位置对齐行首给近似行，临时 checkpoint 与正式索引分离、完成即丢弃（对照测试守卫）。切片 3 量程稳定：索引期滚动条量程用估算总行数，状态栏标注「约 N 行（估算）」（estimated_line_count），追平切换精确值视口行不跳。GB 实测（1.022 GB/1400 万行均匀样本，Linux debug 内存句柄）：打开 2.1 ms，深跳 90% 处 5.2 ms 返回 60 行近似行，首行误差 48 行，估算总行误差 53 行（改前 0 行空白）；极端密度变化样本估算不置信、只定位中。IPC 新增可选字段：TextViewportResponse.locating/approximate/estimated_total_lines、TextDocumentInfo.estimated_total_lines（serde default+skip，旧载荷兼容，生成类型已更新）；无新增依赖。Rust viewer-text 182 项、ext-text-insights 41+32 项、前端日志相关 5 文件 45 项（含新增 logDeepJumpLocating）、tsc、fmt、Clippy、架构/i18n 检查通过；一次并行负载下 tail poll 并发测试抖动失败，单跑与整套重跑均过。残余：近似行行号为估算编号，密度均匀但局部突变时误差可放大（横幅明示近似）；估算采样每文件版本最多读 4 MiB；Windows/WebView2 实机未验证。2026-12-22 评审复核修复：① session 暴露 estimated_total_lines 未过滤 confident=false，低置信密度估计误导状态栏/滚动条——仅置信估算透出（新增 Rust 会话回归）；② TextViewerControls/定位横幅数字未按当前语言 Intl 格式化——改用 i18n.language；③ 切换文档未清 viewportLocating/Approximate 状态——文档切换重置。新增德语数字本地化 jsdom 用例；新增真实 Chromium+Rust E2E log-deep-jump-locating（LOG-22:2，1GiB 稀疏超长行低置信样本深跳仅显示定位中、近似行为空，索引追平后落到精确末行）。 | LOG-21 |
| LOG-23 | P1 / 中 | 自测待人工 QA | **大日志滚动模型（优化包 M，H–M 系列收官）**。2026-12-22 复审 P1-12/13（旧审计 10/11）。切片 1 wrap 子行偏移：滚动模型扩为行+子行偏移（scrollModel.advanceWrapSubline），折行高>视口的超长行以 lineHeight 步长逐屏可达中段，偏移以行号为键、外部跳转自动失效，startLine 不动故 LOG-11 锚点往返不丢；只在 wrap 且首行高>视口时激活，普通路径零改动。切片 2 拖滚动条 rAF 合并：scroll 事件只记录最新位置、rAF 帧内合并提交一次（createRafCoalescer），拖动中显示目标行号提示（7 语言新键 drag_target_line，停顿 700ms 消失），程序滚动在合并前过滤。切片 3 量程映射平滑：mapScrollTopToRow/mapRowToScrollTop 纯函数映射单调、首尾可达，与 LOG-22 估算量程兼容。验收（jsdom，新增 logScrollModel 5 项先红后绿）：60 个连续 scroll 事件帧前零提交、帧后一次提交且提示行号与落点一致；2000px 折行（>3 倍 600px 视口）方向键逐屏推进偏移、封顶后才进下一行；1400 万行 4M 封顶映射单调性与端点断言。前端日志相关 12 文件 83 项（含 LOG-10 窗口缓存、LOG-11 锚点、LOG-22 深跳守卫）、tsc、架构/i18n 检查通过；Rust 未动，IPC 不变，无新增依赖。2026-12-22 评审复核（基于 7329d36）修复 5 项：① rAF 待提交拖动值在程序滚动/键盘跳转时未取消，下一帧会覆盖落点——所有程序写 scrollTop 统一走 applyProgramScrollTop 并取消 pending；② 外部跳转（含同行 goto）/换 wrap/换文档/改字号/过滤切换后子行偏移残留，回到同行会复活——相关状态变化与 jumpToLine/scrollToTailEnd 均清空；③ advanceWrapSubline 零增量误报 +1，行缩矮遗留超界偏移时向上滚会反向——起点夹取并返回 0 增量；④ Ctrl+Home/End 文档级跳转被困在超长行内——按 activeRowCount 判定边界跳转直接离开；⑤ 真实 E2E 暴露竞态：离开超长行后视口异步加载未返回时继续按键，旧高行 DOM 被当作新起始行测高并把偏移挂到下一行——wheelState 记录首行行号，仅首行与 activeStartRow 一致（或筛选态）才启用子行模型。新增 jsdom 回归 7 项（logScrollModel 5→12 项）：零增量/超界偏移、wrap 开关重置、Ctrl+End 离开、pending 取消及小行数/单超长行/向上回进 3 项；新增真实 Chromium+Rust 无头 E2E 2 条：log-wrap-tall-line（LOG-23:1，8041 字符折行逐屏、离开重置、关 wrap 单行步进）、log-scroll-drag（LOG-23:2/3，20 万行 4M 封顶原生滚动条拖动中段/底/顶、提示行号=落点、首末行可达、700ms 后提示消失），两条 E2E 均通过（最终复跑 630/2157ms）；前端 133 文件 1238 项、tsc、IPC 生成核对 8+4、架构/i18n、Python 守卫 33 项通过。2026-12-22 续修复 3 项（评审残余收口）：① 行数≤可视行文件里的整行超高行现可通过滚轮/方向键逐屏深入、离行并回退（新增小行数/单超长行/向上回进行为 jsdom 回归），仍不启用虚拟滚动条；② 筛选态改用 filteredViewportStart 校验渲染窗口归属，快速翻页不再复用旧高行测高；③ 从下方向上滚入超长行落在其底部屏幕并可逆向逐屏上滚（不再跳回行顶），单超长行到底不弹回顶部；Ctrl+Home/End 边界跳转改用显式标志（修复 activeRowCount=1 时方向键被误判为边界跳转）。残余（既有与本轮）：小行数文件超长行仍无虚拟滚动条（键盘/滚轮可达）；子行偏移不持久化；Windows/WebView2 真实拖动手感与千万行级实机未验证。 | LOG-22 |

### LOG-18～23 合并复核（2026-12-24，自测通过，待人工 QA）

以 `b07608b` 为主线基线，以下结论取代上表相应历史实现说明。按 ADR-010 01/08/09/11/16，书签记录归文件，过滤往返现场归视图，缓存与预览不能替代原文坐标。无新增依赖或数据库迁移。

- `eaf1a9a`：解决 `TextViewer` 三处冲突。面板与快捷键经共享书签能力跳转，在清过滤前保存现场；Markdown 保留阅读模式，原文窗口复用与书签、选区的版本校验分开。
- `dc48546`：20 万行最近 60 秒，只有首行乱序时由 61 条补齐至 62 条；单调、周期乱序和尾部未来时间尖峰均核对命中，首块仍有界。Tail 预取跨原 EOF 时，`ERR` 续写为 `ERROR` 后不能再读出旧行。
- `4c74ebc`：LOG-21 仅复用完整、未取消、未截断且版本一致的结果。首批后取消，直接重试和清空再查均得到 20 万条，正常切换缓存和追加失效回归通过。
- `c167c2c`：LOG-22 近似位置只显示临时文本，不进精确缓存、上下文、统计、打印、书签或阅读进度。深跳和恢复两条路径验证 F2 与关闭刷新，索引追平后使用真实字节位置；补长行布局守卫。
- Windows 联合验证：PDFium 校验及 smoke 样本 62 个；`cargo fmt --check`、工作区与两个 `ipc-contract` Clippy（`-D warnings`）通过。Rust 工作区 915 通过、25 忽略，PDF worker 隔离套件通过；IPC 组装根 9 通过，桌面 109 通过、6 忽略，生成文件 8+4 一致。前端类型检查、Vite 构建、Vitest 136 文件 1,317 项（4 workers）、架构/i18n 和 Python 33 项通过。Chromium + Rust 定向 E2E 22/22，包括 1 GiB 深跳、Tail、堆栈与过滤往返、Markdown、结构化文本、PDF 和双窗书签。首次时间过滤完整扫描可能更慢，未复测 Release 安装包、RSS 或原生 WebView2 手感。[人工 QA](manual-qa.md#log-18--大日志-minimap-分布可信化) 未勾选。

<a id="large-log-qa"></a>
### 大日志专项 · 排障体验、缺陷与优化

**2026-12-24 起集中记录；用户已批准第一批正确性修复及后续全部大日志优化，Windows 实机验收统一最后。** 后续大日志反馈追加在这里。同一根因保留一个编号，分别记录触发路径、原文行号、实测与对照；新问题补充影响、复现条件、根因（未证实则标待查）、建议方案和回归标准。优化想法先记录使用场景和验证方法。优先级为建议，实施须另行确认。

| 编号 | 优先级 / 规模 | 状态 | 问题或目标 | 关联 |
| --- | --- | --- | --- | --- |
| [LOG-24](#log-24) | P0 / 小 | 自测通过，待 Windows QA | 点击结果或 `Ctrl+F` 首次 Enter 后，手动横滚或自动横向定位高亮会把命中行移出视口，可能误读下一条记录。 | LOG-23 |
| [LOG-25](#log-25) | P1 / 中 | 已实现，待 Windows QA | 长行查证：减少为核对时间、事件与字段值而反复横滚。 | LOG-24 |
| [LOG-26](#log-26) | P1 / 中 | 已实现，待 Windows QA | 取证与交接：方便复制单个字段值、带原文行号的多条证据。 | LOG-06、LOG-08 |
| [LOG-27](#log-27) | P1 / 小 | 自测通过，待 Windows QA | 双击正文选词会同时打开「行结构化详情」，挤占阅读空间。 | LOG-25、LOG-26 |
| [LOG-28](#log-28) | P0 / 中 | 取证正确性及 logfmt 未解析原文自测通过，待 Windows QA | 详情停在上次双击的记录；混合格式日志的时间、级别和自由文本未显示。 | LOG-27、LOG-08 |
| [LOG-29](#log-29) | P1 / 中 | Windows 定向自测通过，待人工 QA | 横滚时固定行号、时间和可选行首字段；[起步位移已修复](#log-win-1225)。 | LOG-24、LOG-25 |
| [LOG-30](#log-30) | P1 / 中 | 已实现，待 Windows QA | 过滤命中展开前后各 5 行后，可重复向下续读原文，保持上文和过滤位置。 | LOG-06、LOG-12、LOG-21 |
| [LOG-31](#log-31) | P1 / 中 | 已实现，待 Windows QA | 最近日志：自定义末尾行数、最后 N 条匹配、相对时长和指定时间段；可固定常用范围，切换当前过滤与全文件。 | LOG-07、LOG-19、LOG-21 |
| [LOG-32](#log-32) | P1 / 中 | 已实现，待 Windows QA | 日志工具栏优先放高频排障操作；移出常驻缩放、打印和文件信息，字号调整优先用滚轮和快捷键。 | FILE-03、TXT-03、LOG-31 |
| [LOG-33](#log-33) | P1 / 小 | 自测通过，待 Windows QA | 趋势图尚在统计时就提示未识别出时间戳；失败、空结果和无时间戳需要分别反馈。 | LOG-05、LOG-15、LOG-19 |
| [LOG-34](#log-34) | P1 / 中 | 已实现，待 Windows QA | 趋势图难读懂：让用户看清每根柱的时间范围、统计对象和从峰值到原文的操作。 | LOG-31、LOG-33 |
| [LOG-35](#log-35) | P0 / 中 | 自测通过，待 Windows QA | 趋势图选择「仅 ERROR」后点击非空柱，仍跳到该时段任意级别的首行，首屏可能没有错误。 | LOG-05、LOG-11、LOG-34 |
| [LOG-36](#log-36) | P0 / 中 | 自测通过，待 Windows QA | 「仅 ERROR」下 Shift+单击只筛时间；再选正文 ERROR 后，新条件下仍显示未标记的旧 INFO 结果。 | LOG-15、LOG-33、LOG-35 |
| [LOG-37](#log-37) | P1 / 小 | 已实现，待 Windows QA | 过滤栏和状态栏用本地化单位简写大行数，保留可查的精确值，区分匹配数量与原文位置。 | LOG-15、LOG-22 |
| [LOG-38](#log-38) | P1 / 小 | 空查询焦点修复自测通过，待 Windows QA | 点级别过滤后，滚轮能滚正文，但 `Ctrl+Home/End` 仍由空查询框接收，正文不动。 | KEY-01、LOG-15、LOG-23 |
| [LOG-39](#log-39) | P0 / 小 | 自测通过，待 Windows QA | 选中日志标签后，标签栏截获 `Ctrl+Home/End`，正文不动或意外切换文件。 | KEY-01、WS-02、LOG-23 |
| [LOG-40](#log-40) | P0 / 中 | 已实现，待 Windows QA | 最近范围、Trace 追踪与趋势统计作用域一致性。 | LOG-31、LOG-35、LOG-36 |
| [LOG-41](#log-41) | P1 / 中 | 已实现，待 Windows QA | 持续 Tail 追加不能无限期展示未更新趋势。 | LOG-19、LOG-33 |
| [LOG-42](#log-42) | P0 / 中 | 自测通过，待 Windows QA | 轮转、截断、追加后查找结果与取证绑定正确内容版本；禁止旧命中读新原文。 | FILE-04、LOG-25、LOG-36 |
| [LOG-43](#log-43) | P0 / 中 | 自测通过，待 Windows QA | 无日期时刻跨午夜查询不得静默漏算或显示虚构日期。 | LOG-31、LOG-40 |
| [LOG-44](#log-44) | P1 / 中 | 自测通过，待 Windows QA | 完整稀疏过滤结果复用趋势统计，时间戳、物理行和堆栈统计口径分明。 | LOG-34、LOG-40 |
| [LOG-45](#log-45) | P1 / 中 | 自测通过，待 Windows QA | 最近范围和 Tail 可组合，最新方向正确，增量更新及连续写入不饥饿。 | LOG-31、LOG-41、LOG-42 |
| [LOG-46](#log-46) | P2 / 小 | 自测通过，待 Windows QA | 显式复制证据带规范化来源和原文行号，不把本地 UI 代次误称为持久内容标识。 | LOG-25、LOG-42 |
| LOG-47 | P0 / 小 | 自测通过，待 Windows QA | 待核对书签不得参与任何来源的证据预览、复制、保存与跨度导出（含筛选 Markdown 时间线），统一组装层排除并明确提示。 | EXP-66、LOG-26 |
| LOG-48 | P1 / 中 | 自测通过，待 Windows QA | 大文件双开时追加证明绑定实际前一版本内容身份（V006），后台哈希完成前重开不丢失、跨多版本确认不误清。 | EXP-66 |
| LOG-49 | P1 / 中 | 自测通过，待 Windows QA | 筛选过程中轮转后丢弃旧坐标、保留筛选意图并自动恢复最新查询，明确标识。 | LOG-42、LOG-36 |
| LOG-50 | P2 / 小 | 自测通过，待 Windows QA | 密集筛选趋势图时间轴以命中分布为准，统一稀疏、密集与小文件口径。 | LOG-34、LOG-44 |
| [LOG-51](#log-51) | P1 / 中 | Windows 定向自测通过，待人工 QA | 最近窗口暂停时保留首条原文；淘汰后明确提示并定位最近可用行。 | LOG-45 |
| [LOG-52](#log-52) | P2 / 小 | Windows 定向自测通过，待人工 QA | 区分非零稀疏匹配率与零命中，按界面语言呈现。 | LOG-37 |
| [LOG-53](#log-win-1225) | P1 / 小 | Windows 定向自测通过，待人工 QA | 优化精确趋势首扫的时间戳及级别识别。 | LOG-34、LOG-50 |
| [LOG-54](#log-win-1225) | P1 / 小 | Windows 定向自测通过，待人工 QA | Tail 纯追加并发时大小与修改时间须来自同次观测，防止误报轮转及正文闪空。 | LOG-20、LOG-51 |

<a id="log-win-1225"></a>
#### 2026-12-25 · 大日志修复与 Windows Release 复测（基于 `b9aa48a`）

本节为下方原始复现的后续结果。独立 QA 程序 `target/qa-log-fixes/release/omniview-desktop.exe`，标识 `com.omniview.logfixes1225.qa`，Tauri Release、中文 WebView2 159，未打安装包。按 ADR-010 01/07/08/09/16/18：视图保存暂停位置，Rust 文本会话核对内容身份，日志扩展做精确统计，未新增依赖、IPC 或数据库变更。人工验收见 [LOG-29 / LOG-51～54](manual-qa.md#log-29--log-5154--大日志实测后复验)。

- **LOG-51**：新回归先复现暂停后原文索引 940→980。刷新保留上一帧并标识状态，先在附近查找，必要时二分重定位，校验请求和内容代次后一起更新首行、摘要及视口。实机补修了淘汰后横滚条消失、浏览器夹紧滚动位置使首行再偏移一行的情况，趋势更新提示与说明共用位置。支付日志副本筛选最后 100 条 ERROR + Tail + 趋势，暂停后再写 4 组仍为 #64,373；再写至第 23 组并突发追加 101 条 ERROR 后，原行已淘汰，提示并落到 #64,818，恢复到 #64,917。
- **LOG-53**：原始 1C 样本 1.8 GiB，`cargo test --release -q -p omniview-ext-text-insights --test insights_integration bench_commerce_timeline -- --ignored --nocapture`。读解码约 0.98 s，含级别识别原为 14.49 s；原来的两字母后缀判定会让 `city=`、`channel=` 触发整行 logfmt 正则解析。短行排除不可能的级别键，超出探测长度保留原有判定，行首 ISO 走有界字节解析。绕过直方图缓存的三次首扫 16.56/16.06/17.41 s → 2.21/2.49/2.89 s，中位约 6.65 倍。桌面单次无条件出图 17.06 → 3.16 s，Shift+单击到筛选结果 8.44 → 2.96 s（含自动化等待）。全图 6,478,737 行、2,991 ERROR、27,501 WARN，峰值时段 1,994 ERROR，首条 #2,863,366；未抽样。
- **LOG-29、52**：级别边线、前缀缩进改由固定区域自身承载。WebView2 横滚 0/6/106/876/1,376 px，行号栏起点均为 0，时间、级别、服务前缀起点均为 80 px；窄窗模拟 DPR 1.5，#2,406,572「原路退款成功」完整可见。38、2、100 条匹配均显示 `<0.01%`，零命中为 `0%`；七语词典与 Intl 共同控制表达，精确提示、读屏标签和可见值一致。
- **LOG-54**：LOG-51 首版修复后 600 轮纯追加仍观测到 21 次首行暂空；120 轮复测捕获 3 次轮转提示伴随空窗。并发测试复现读取地址元数据后再次增长，旧实现采纳新大小却留用旧修改时间，下一轮误报 `Rotated`。改用打开对象及实际接管版本的同次观测；等长改写、前缀改写、替换及截断保留失效路径。补修后 WebView2 112 轮及 600 轮均未观察到首行暂空。长测共追加 1,200 行，未出现误轮转，暂停时首行稳定，最终为 #65,970，趋势 100 ERROR。约每秒采样，观测到 368 次已完成的范围变化，最大观测间隔 2.36 s；主进程峰值工作集约 81.8 MiB（有负载、不含 WebView2，非空载红线指标）。
- **检查**：前端日志、文本、布局及契约 20 文件 211 项通过，补修高度变化后相关 5 文件 97 项复测通过（重叠不累加）。Chromium + Rust 定向 10 项及新增 `log-paused-recent` 通过。`cargo test --locked -p omniview-viewer-text -p omniview-ext-text-insights --quiet` 276 通过，默认忽略 3 个手动基准，其中本次新增的 1C 基准已单独执行。两个 crate 的格式、全目标 Clippy、前端类型、架构/i18n 检查通过。

<a id="log-win-6086614"></a>
#### 2026-12-25 · Windows 大日志定向实测（基线 `6086614`，非整批人工验收）

Windows x64，`target/qa-log-6086614/release/omniview-desktop.exe`，独立标识 `com.omniview.log6086614.qa`，Tauri Release `--no-bundle`，WebView2 159 中文界面，通过本地 CDP 在 QA 窗口操作。原始 1C 总日志 1.8 GiB / 6,478,737 行；默认模拟视口 1280 × 860。下列时间为单次操作至观察到结果，含轮询，不是稳定性能基准。测试期间主线另有 `b9aa48a`，下述原生结果归本次已构建的 QA 版本。

- **LOG-24～28、46**：#3,540,465 手动拖横条、#3,587,252 从最左自动横移各 3/3 保持命中行与高亮。首次 Enter 搜「原路退款成功」约 1.30 s 看到首处 #2,406,572，约 3.04 s 达 680 处，文字仍在可视区内；窄窗 980 × 859 模拟 DPR 1.5，固定至级别时亦通过。双击选词未开详情，右键 #3,645,620 显示时间、INFO 和「对账补偿成功」，点 #3,645,637 后切换为 `payment.captured`。两条付款证据的结果片段均含订单号；在剪贴板写入边界截获载荷核对来源 URI、#3,645,637、#3,785,977、两事件和同一流水号，未写系统剪贴板。
- **LOG-29～32、37～40**：固定行号、时间、级别和 `service` 横滚未串行。严格起点坐标检查未通过：行号 x=2→0，正文前缀 x=94→80 px，横移 106、876、1,376 px 时稳定在 80 px，符合前缀内边距移完后吸附的表现，待确认是否需完全静止。上下文 #3,645,615～625 共 11 行，续读至 #3,645,645、#3,645,665（31、51 行），起点不动、连续无重复，包含付款记录。订单过滤 38 行，末尾 100 物理行内 0 命中、最后 2 条匹配为 #6,458,990 和 #6,458,989（趋势 2 条），全文件末尾 100 行返回 100 行；三次退出均恢复订单及 38 行。标签聚焦时单栏和分屏的 Ctrl+End 可见末行，Ctrl+Home 回 #1；Ctrl+滚轮只改变左栏字号 14→15 px。支付日志空查询点 ERROR 后，1,050 条匹配可跳首尾，首条 #22。总数简写 647.87万，悬停精确值 6,478,737。
- **LOG-33～36**：首次聚合只显示处理中，未误报无时间戳。无条件全图约 17.06 s，另一次带查找词但未过滤约 21.84 s；全图 ERROR 2,991、WARN 27,501。峰值柱为 11-11 19:32:39.726～20:54:41.223，仅 ERROR 普通点击落到 #2,863,366，Shift+单击约 8.44 s 后正文 1,994 条，首屏 18 条均为 ERROR，未触发百万行限制。**作用域差异**：若保留查找模式的订单号，上图仍是全文件，Shift+单击转为过滤时也应用查找词，仅得该订单 2 条 ERROR（#3,593,633、#3,593,642）。清空查找后复核为 1,994 条。建议明确提示将一起应用的条件。时间刷选后趋势仍统计非时间条件，正文只列选区。
- **LOG-41、45**：仅对 18.9 MiB `payment.log` 临时副本做 10 分钟持续写入，每秒 1 INFO + 1 ERROR，共 1,200 行。最后 100 条匹配 + Tail + 趋势，按秒采样观察到 351 次已完成的时间范围变化，最大观察间隔约 3.96 s。恢复跟随后最终首条 #65,970，趋势 100 ERROR，02:08:20～02:09:59。该轮主进程峰值工作集约 46.5 MiB，不含 WebView2 子进程，非空载指标。第 480 秒一次采样首行暂空且显示扫描中；32 秒逐帧复测未复现空窗，暂不推断持续时长。暂停漂移见 LOG-51。
- **自动化补充**：`node tests/bench/log_investigation_check.mjs` 在独立 6,500,000 行 / 1,893,714,181 B 样本上通过 9 组真值核对（Rust Debug 契约桥，含超长行，过滤及其趋势按预期标 partial）。`pnpm --dir apps/desktop exec vitest run src/__tests__/log --maxWorkers=3` 17 文件 124 项通过；`cargo test -p omniview-ext-text-insights --quiet` 87 通过、1 忽略，`cargo test -p omniview-viewer-text --quiet` 187 通过、1 忽略，`cargo test -p omniview-storage --quiet` 32 通过。Chromium + Rust 定向 E2E 9/9（书签时间差、折行、拖动、分布、Tail、过滤往返、字段过滤、深跳、普通过滤）。LOG-47～50 有自动化覆盖，未逐项完成原生轮转、双开证明和导出验收。按 ADR-010 01/07/09/16 记录视图隔离、原文定位及性能边界，保留人工 QA 勾选状态。

**2026-12-25 LOG-51 / 趋势交集复审收口（自测通过，待 Windows QA）**。`4d27024` 修正关闭 Tail 时待完成的最近窗口重定位不得取消；旧行淘汰后正文、计数和提示一起提交。`045b4e4` 在趋势时间范围与现有查找条件一起过滤时明确显示交集，不清空查找词。原复现：同一 ERROR 峰值全文件 1,994 条，带订单词后 2 条；结果不应被误解为漏扫。跨模块复测记录见 [EXP-69](#exp-69)，人工步骤见 [人工 QA](manual-qa.md#review-c4877ae)。

<a id="log-51"></a>
#### LOG-51 · 最近匹配窗口暂停后首行漂移

1. 用 `payment.log` 副本（64,770 行）过滤 ERROR，选最后 100 条匹配，开启 Tail 与趋势。每秒追加一条 INFO 和一条 ERROR，写入第 17 组后向下滚动浏览旧记录，确认出现暂停提示。
2. 不再操作，继续写入 4 组。10 分钟长测与 32 秒复测均由 #64,373 变为 #64,776，暂停标记仍在。复测时首行先变为 #64,772，`scrollTop` 仍为 392.67 px。原文件从 #64,373 起只有两条 ERROR，加上 21 条新增也未超过 100 条，排除原行被淘汰。
3. 原因：`useTextTail.ts` 暂停时仍更新过滤摘要，阻止了跳尾，但倒序列表继续按原结果序号读取；新记录插到顶部后，同一序号对应不同原文。[修复和复测](#log-win-1225)。

<a id="log-52"></a>
#### LOG-52 · 非零稀疏匹配显示为 0%

原始复现：1C 总日志中 38 条订单匹配、最后 2 条和全文件末尾 100 行的占比都显示为 `0%`，精确提示也相同。已按界面语言呈现小于显示精度的正比例，与确实零命中区分；不改变实际计数、部分结果提示和定位。[修复和复测](#log-win-1225)。

**2026-12-24 第一批实施（从 `eedd8c0` 独立修复分支）**：按用户确认，先修定位、结果可信性、取证、焦点，不增加依赖、不重写查看器、不提前实现后续功能。ADR-010 01/07/09/16/18：精确原文坐标与交互状态仍归视图，分析仍归无头扩展；使用现有 Rust 扫描一次取首个 ERROR/WARN 原文行，不为点击新增全扫。修复：
- LOG-24：记录最后观测纵向位置与最后提交位置；仅横滚跳过行号反算，同帧纵滚回原位取消旧帧，程序跳转同步实际像素。保留虚拟高度上限。
- LOG-36：替换过滤提交到首屏就绪期间立即标记旧结果；阻止旧轮次状态拉取/窗口读取污染新轮次，旧截断标记隐藏，首屏/摘要/起点一起提交；过期筛选结果禁止导出。错误与内容变动不让旧轮次冒充新结果。仍沿用单活动过滤会话，完整后端查询身份协议另行评估。
- LOG-35：新增可选首条 ERROR/WARN 原文锚点，零计数不跳转；ERROR、E+W 按真实级别跳转，当前过滤没有该精确行时提示而非跳邻行。选区一次应用时间和级别，与已有级别取交集，冲突提示；峰值按钮只执行一次错误时间筛选。
- LOG-27/28：正文双击只选词（折叠堆栈保留展开）；显式右键/截断行入口打开详情，跟随明确选行与搜索跳转，目标尚未精确就绪时不展示旧行。保留混合 logfmt 的未解析文本并和结构化字段分开；超长行读取失败/仍截断时不准复制为完整原文或执行字段动作。字段单独复制、摘录交接继续 LOG-26。
- LOG-33：等待/失败可重试/部分/无匹配/无时间戳状态分离，刷新期间旧图不可跳转。LOG-38：空输入框不强制抢焦；有输入时保留编辑行为。LOG-39：标签导航仅消费无修饰键，组合键交现有命令分发。
- LOG-40：Trace 条件纳入趋势请求身份，趋势时间筛选保留 Trace；最近日志范围暂不声称支持统计，清楚提示清除范围可看全文件趋势，不将全量统计冒充最近范围。完整范围统计及最后 N 条匹配等按 LOG-31 独立方案实现。
- LOG-41：追加等待刷新期间明确旧图正在更新并禁用其跳转；连续追加下有界的增量/周期统计仍待设计，不声称已解决无限等待。

**Linux 自测**：Rust 日志扩展 41 单测 + 34 集成通过（1 项忽略），无头 IPC 类型生成 8 文件一致；前端第一轮 14 文件 159 项通过，后续真实 IPC + 专项复测 7 文件 51 项通过（有重叠，不相加）。TypeScript、Vite、架构/i18n 守卫（0 违规）及 Python 33 项通过。全量初跑因未配置 cargo PATH 造成合同套件失败/跳过；配置后日志、文档与书签真引擎契约通过，其他核心合同重跑的 PDF/插件相关 7 项因当前环境未安装 PDFium 等未通过，不作为本批全量验收通过结论。Windows 原生桌面合同、安装包和实机仍待复测。

人工验证参见 [LOG-24～39](manual-qa.md#log-2439--大日志正确性第一批)，原始 1C 场景和历史实测仍保留，不以 Linux 组件测试替代 Windows Release 原生手感/1.8 GiB 实测。

**2026-12-24 第二批实施（仍在 `fix/log-correctness-batch1`，基于 `b5ba2f5`）**：用户明确要求剩余功能继续优化/修复、Windows 真机验收统一最后。保留第一批准确性约束；不引入新依赖、不改变安装包或系统关联、不在此轮合并 master。ADR-010 01/07/09/16/18：真实源行/字节位置是证据身份，条件/范围/展开/冻结归视图，读取和聚合仍在无头引擎，跨格式共用能力不回退。
- **LOG-25/26**：在日志查找结果显示有界命中附近片段，后端字节锚点确切定位；可选多条原文复制带来源及行号证据，超过上限、失效或截断不能冒充完整结果。详情支持字段检索、单个精确值复制、来源行复制；JSON 数值/数组保留原始词面。导出展示选择范围、估计/实际行数和 10,000 行 / 4 MiB 限制；按需生成实际脱敏内容预览、截断 warning、Markdown 书签备注；过期筛选不导出。非日志查找保留既有完整预览。
- **LOG-29**：固定行号、时间、级别、连续行首指定字段五档（含关闭），每视图独立保存。保持原文节点唯一、横纵定位与可选复制完整；窄窗降级，自动换行暂停固定正文前缀，不猜测无时间/堆栈行字段。
- **LOG-30**：首次 ±5，随后每次向下追加最多20物理行，保持原有上文、过滤序号与倒序列表下的原文顺序；EOF/请求失败/过期响应分开处理。每视图最多8个展开区，每区最多211行、最多4个未结束读取；达到界限时明确从下一原文行继续并支持返回原过滤现场，不让缓存或 DOM 无限增大。
- **LOG-31/40**：直接最近日志入口支持末尾 N 物理行、最后 N 匹配主记录（堆栈不占名额）、相对时间、毫秒级含端点区间；可固定最多6个常用规则，支持当前条件与全文件临时范围、退出恢复。相对时间以末条可解析时间戳为基准并显示实际范围；明确 UTC/无日期日内时刻边界，不推断缺失日期。最新范围趋势基于当前实际匹配行与字节位置，未完成/截断/取消时标明不完整，不再以全文件冒充范围计数。
- **LOG-32/37**：日志工具栏优先最近范围、实时 Tail、换行等高频排障功能，缩放、打印、文件信息保留菜单/命令/快捷键；Ctrl+滚轮只调当前日志字号。大行数按界面语言 Intl 紧凑显示，悬停、键盘/读屏提供准确值；匹配率仅在已知完整、无截断的结果上给出，过滤序号与原文位置明确区分。
- **LOG-34/41**：趋势展示每柱完整范围、含端点时长、统计对象、日志条数，不把它当订单数或业务成功率；峰值跳转与筛选分开。持续追加采用最长候选等待10秒、单任务、冷却和取消/世代隔离，完成后发现更多增长再合并刷新，不许无限取消导致饥饿。如同一非最近范围、索引完成、单纯追加且文件长度单调增加，允许旧统计快照的已知稳定原文锚点跳转，并注明统计截至时间；上次末行、变化条件/内容版本、滚动最近范围不允许旧图跳转，时间选区仍等待当前结果。全量扫描的成本和实际刷新新鲜度仍由 Windows Release 验收，不宣称每10秒一定完成一次重扫。

**第二批联合自测（Linux）**：24 前端测试文件 / 215 项通过，另 4 文件 / 30 项真实 IPC 及能力联合测试通过；Rust 日志扩展单测 41、集成 37 项通过（1 忽略）；IPC 生成 8 文件一致。TypeScript、Vite、Rust fmt、架构/i18n（0 违规）、Python 守卫 33 项与生成器地面真值 1 项通过。未将前一轮因共享执行环境负载/中途合并产生的失败视为通过，而是修复固定行首/上下文类型合并及非日志查找回归后重跑；新 Rust 间隔/末尾匹配的连续请求测试改用独立取消令牌并保持原断言，三个专项与全扩展复跑通过。当前 Linux Chromium 启动器指向缺失的二进制、浏览器下载失败，未实际运行浏览器 E2E；PDFium/桌面 Windows 合同、安装包、实际帧率/RSS/手感仍留最终 Windows Release 验收。TextViewer 构建块约 545 kB（gzip 155 kB，第一批约 503/143 kB），无新增依赖，不能据此推断安装包尺寸。

**新增可复现样本（与用户原始 1C 样本分别记录）**：`python tests/generators/log_investigation_gen.py --rows 250000` 生成约70 MiB log 及精确 SHA256、物理行、订单命中、证据/时间区间 manifest；`--rows 6500000` 生成千万像素虚拟滚动上限场景，日志不入仓库。执行 `node tests/bench/log_investigation_check.mjs` 验证真实引擎索引、精确命中、向下上下文、证据导出、过长行截断、最近范围/最后匹配和趋势范围；记录 Debug 引擎各阶段时间，不视为 Windows UI 性能或验收通过。人工验收见 [LOG-25～41 第二批](manual-qa.md#log-2541--大日志第二批排障效率与趋势)。

**真实引擎样本结果（Linux Debug 单次，不是 GUI/Release 基准）**：25 万行 / 73,432,932 bytes 和 650 万行 / 1,893,714,181 bytes（约1.76 GiB，SHA256 `09cbb742a7e943abd73fbdd5c2232315fd29b7734a80d2ab345b4b3a5e0687c2`）均通过 9 组独立 manifest 真值断言：准确行数、五条原文订单命中、向下上下文、两条支付证据、超长行截断、事件趋势及首个 ERROR 锚点、末尾100物理行、最后2条匹配及限定范围趋势、毫秒区间两端。特意包含超长行，普通全文件筛选/趋势诚实标记 partial，最后两条精确范围及趋势非 partial。大样本实测 open IPC 应答 7.51 ms、随后索引完成 1.25 s、订单完整筛选 4.16 s、首次全范围趋势 71.30 s、末尾100行过滤 29.92 ms、最后两条匹配 2.03 s。**首次全范围趋势仍为全扫级成本**；界面现在可诚实提示、取消并合并刷新，但不宣称此扫描本身达到流畅性目标，最终 Windows Release 需重复同样的流程测量。若正式版仍慢，优先评估复用与统计口径一致且完整的当前过滤快照、增量/分段索引，保留 partial 语义及精确坐标，不以未验证抽样冒充精确统计。

**复测基线（电商模拟日志，人工体验 1C）**：本地 `tests/.generated/commerce-1111/all-services.log`，1.8 GiB、6,478,737 行，行号均从 1 开始。搜索 `O20261111000149485` 共 38 条命中。5 分钟内判断是否付款成功，找两条证据：第 3,645,637 行 `payment.captured` 与第 3,785,977 行 `order.paid` 均为 `payId=Pfea8ab17e9c55a25`、`amount_fen=65600`。记录实际耗时、难懂字段、难复制的值、横滚次数及借助外部工具的步骤。样本为本地生成文件，未随仓库分发。

<a id="log-24"></a>
#### LOG-24 · 横向滚动改变正文首行（原临时编号 LOG-23-A / B）

**复现条件**：Windows，Chrome 159.0.8154.113 无头浏览器 + 真实 Rust 引擎，窗口 1280 × 860，正文视口 1256 × 504，行高 22 px。关闭自动换行，待索引完成，`Ctrl+F` 搜索上述订单号，展开下方结果列表。以下横滚均指**正文**，不是结果列表。不同窗口高度或缩放下，发生偏移的行号可能不同。

| 路径 | 操作 | 实测结果 |
| --- | --- | --- |
| A · 手动横滚 | 点击结果第 3,540,465 行，确认它位于正文首行，再水平拖动正文底部滚动条。 | 3/3 丢行。一次实测 `scrollLeft` 1,247 → 1,101 px，`scrollTop` 始终为 2,185,629 px，首行变为 3,540,466。 |
| B · 自动定位 | 先点第 3,645,637 行，把正文横滚至最左，使订单号在屏外。点第 3,587,252 行后停止操作。 | 3/3 丢行。一次实测点击后 32 ms 自动横移至 1,607 px，首行正确；64 ms 首行变为 3,587,253，超过 1 秒仍未恢复。横移前后 `scrollTop` 均为 2,214,512 px。 |
| B 对照 · 无需横移 | 同样从第 3,645,637 行出发，保留 `scrollLeft=1607` 使订单号已在屏内，再点第 3,587,252 行。 | 与 B 交替各测 3 次，对照 0/3 丢行，目标一直是首行。 |
| C · 首次 Enter | 同一总日志，窗口 1280 × 860，正文 1256 × 684，从文件开头 `Ctrl+F` 输入「原路退款成功」后立即按一次 Enter，不展开结果列表。 | 两次均停在第 2,406,573 行。原文独立核对共 680 处，首处在第 2,406,572 行末。一次观测中首处已高亮，约 24 ms 后首行变为下一行，`scrollTop` 始终为 1,485,580 px，`scrollLeft` 从 1,768 回缩至 1,523 px。 |

**C 补充**：单击正文按一次 ↑ 后，首行恢复为第 2,406,572 行，高亮仍有效，但文字横坐标约 1,401～1,485 px，已在 1,256 px 宽的视口右侧。回归须验证首次 Enter 后布局稳定时高亮在横、纵两轴均完整可见，不能只断言行号或高亮节点存在。

**根因**：[TextViewer.tsx](../apps/desktop/src/components/TextViewer.tsx) 的 `jumpToLine` 先按原文行号定位，`applyProgramScrollTop` 记录浏览器实际纵向位置。程序跳转的滚动事件消耗一次性标记后，拖动横条或高亮定位写入 `scrollLeft` 又会触发 `handleScroll`。即使纵向位置没变，仍进入下一帧的 `mapScrollTopToRow` 反算。虚拟高度上限 4,000,000 px，本例每像素约对应 1.62 行，[行号与像素映射](../apps/desktop/src/components/text/utils/scrollModel.ts) 经浏览器取整后无法精确往返。例如第 3,587,252 行映射到 2,214,511.579 px，实取 2,214,512 px，反算得到第 3,587,253 行。原文未丢失，变的是渲染窗口起点。

**建议修复（未实施）**：在当前视图的滚动事件入口区分横纵变化。程序定位后以实际 `scrollTop` 同步基线；仅横向变化时保留精确原文行，不重新计算首行、显示纵向拖动提示或改变 Tail 状态。按最近一次观测值处理同帧连续事件，确保纵拖后迅速回原位、横纵混合滚动和程序跳转取消旧帧仍正确。保留自动揭示高亮和现有虚拟高度上限。按 ADR-010 01/07/09/16，定位状态归视图，无需重扫文件或新增依赖。

**回归标准**：组件覆盖像素取整、同帧回退和跳转覆盖待提交帧；浏览器复跑 A、B 和对照，核对目标行号、原文、高亮与纵向位置，横滚往返后仍一致。另测不同缩放、过滤结果、共享滚动容器的 CSV 表格、Tail、纵向拖动与首末行可达性。Windows WebView2 实机复验待补。

<a id="log-25"></a>
#### LOG-25 · 长行查证（优化候选）

用第 3,593,633 行核对行首时间、级别与行尾 `event`、`payId`、`timeout_ms`。先比较现有自动换行、双击单行详情与直接横滚的操作次数；若仍需来回找字段，评估在结果摘要展示命中附近片段、在详情中突出用户关注的字段。保留原文入口，不把截断片段当完整值。记录哪些字段含义或单位需要另查，不从字段名猜测业务结论。

<a id="log-26"></a>
#### LOG-26 · 字段复制与证据交接（优化候选）

用 1C 的两条付款记录验证：能否单独复制 `payId`，再把两条带行号、时间的原文交给同事复查。先核对现有选区、详情复制原文和摘录流程，记录误选、漏字、重复查找及外部工具使用情况；再评估详情内复制字段值、按选中记录复制带来源行号的摘录。验收时粘贴比对原值，区分原文与附加行号，明确提示不完整记录。

**书签「导出片段」反馈**：用户首次体验像是仅复制书签行，交接用途不明显。代码核对：有书签且未过滤时默认导出全部书签行，初始为纯日志、上下文 ±0、不附行号；已有 ±5/±20、首尾书签区间、当前过滤结果、原始行号与标记、Markdown 排障报告（含书签备注与可用时间差）。优先评估在导出前展示范围与内容预览，明确区分「只取标记行」「附带上下文」「连续区间」，突出带备注交接的路径。用 1C 两条书签对比：只取 2 行，首尾区间却有 140,341 行，超过当前 10,000 行 / 4 MiB 上限；验证用户能否在导出前判断末条证据是否会被截掉。

<a id="log-27"></a>
#### LOG-27 · 双击选词意外打开详情

- **复现与影响**：在 1C 样本第 3,645,620 行双击订单号准备复制。Windows Chrome 159 + Rust 引擎实测：选中订单号的同时打开右侧面板，正文可用宽度从 1,256 降至 936 px，关闭后恢复。阅读长行时损失约四分之一宽度。
- **原因**：[TextLineViewport.tsx](../apps/desktop/src/components/text/TextLineViewport.tsx) 在普通行上绑定双击打开详情；[LogInspectorDrawer.tsx](../apps/desktop/src/components/text/LogInspectorDrawer.tsx) 占用固定宽度。面板的主要价值是按字段包含、排除、高亮和追踪关联 ID，选词时通常用不到。
- **建议与验收**：普通正文双击只选词，详情改由已有右键「解析该行结构化字段」显式打开。验证双击、复制不改变正文宽度及滚动位置；折叠堆栈展开、截断行入口、字段过滤和追踪仍可用。与 LOG-25、26 一并评估是否需要更紧凑的展示。

<a id="log-28"></a>
#### LOG-28 · 详情对应哪条记录、显示哪些原文信息

1. **行号不同步**：双击第 3,645,620 行打开 `payment.reconciled`，单击第 3,645,637 行，再从底部结果跳到该行。实测正文已是 `payment.captured`，面板仍是 `#3645620 payment.reconciled`，再次双击才更新。[TextViewer.tsx](../apps/desktop/src/components/TextViewer.tsx) 分别保存焦点行与上次检查行。建议仅在面板已打开时跟随明确选行或搜索跳转，普通滚动不换行；关闭后不自动重开。验证面板行号、字段、复制整行及追踪来源始终一致。
2. **当前行信息不完整**：第 3,645,620 行被识别为 `logfmt`，实测展示 12 个键值字段，缺少 `20:02:18.410`、`INFO` 和「对账补偿成功」。[logStructured.ts](../apps/desktop/src/components/text/utils/logStructured.ts) 在提取键值对后直接返回，未处理前缀及剩余文字。建议在详情中保留时间、级别和未解析原文，方便对照；与可过滤的真实键值区分。用混合行、纯文本、JSON、截断长行和连续切行验证，不将旧行或部分内容当作当前完整记录。

<a id="log-29"></a>
#### LOG-29 · 横向滚动时固定行首信息（用户建议）

- **场景**：1C 中横滚到 `event`、`payId`、`amount_fen` 时，仍需对照同一行的行号、时间、级别和服务名。目标是减少回滚到行首的次数，尤其便于比较相邻记录。
- **交互建议（待确认）**：在日志视图提供「固定行首」，可选「不固定 / 仅行号 / 行号和时间 / 再加级别 / 固定到指定行首字段（例如 `service`）」。只冻结连续前缀，分隔线右侧横滚，两侧按同一原文行同步纵滚。窄窗优先保留正文空间，逐级收起可选字段；自动换行时暂停冻结正文前缀。开关不改变阅读行。
- **识别边界**：日期和时间可能含空格，服务名也不等长，不宜按空格数硬切。优先评估复用已有时间前缀识别和原文中的字段边界。无时间戳、堆栈续行、缺字段或行首已截断时不借用上一行的值，未识别内容仍可完整阅读。按 ADR-010 01/07/09/16，设置归当前视图，只处理可见窗口，不为固定行首全量扫描。
- **复测**：先复跑 LOG-24 两条路径。搜索 1C 订单后横滚至行尾，对照第 3,645,637 与 3,785,977 行的时间、服务和金额，比较开关前后横滚次数。验证原文与筛选视图在窄窗、缩放及纵滚后不串行；搜索命中不被遮住，跨分隔线选择或复制不漏字、不重复、不夹带行号。

<a id="log-30"></a>
#### LOG-30 · 过滤结果上下文只向下续读（用户建议）

- **场景**：按字段过滤后，想看某次操作紧接着发生了什么。现有「±」先展示命中行及前后各 5 行，「展开 ±20 行」会同时多加 15 行上文，且只能扩大一次。继续往下读需要跳回原文。
- **交互建议（待确认）**：保留首次 ±5，在展开区底部提供「向下再看 20 行」（步长待确认）。每次点击从已显示的最后一个原文行号之后追加一批，可重复点击；不向上补行、不跳到下一条匹配、不改过滤计数。读到文件末尾只显示余行并提示已到底。优先按点击加载，避免滚动结果列表时误触续读。
- **复测示例**：过滤 `provider_state=SUCCESS`，展开第 3,645,620 行 `payment.reconciled`。首次显示 3,645,615～3,645,625；按建议步长点击一次，仅追加 3,645,626～3,645,645，可读到第 3,645,637 行 `payment.captured`。用 `payId` 核对是否同一流水；上下文可能穿插其他请求。
- **实现与验收关注点**：评估复用 `textReadContextLines` 分批读取，以原文行号和当前视图维护续读位置。长上下文需保证末行和续读按钮可达，限制同时渲染及缓存量。连续点击不重复、不漏行，保留阅读位置；折叠、改条件或换文件后丢弃旧请求，失败可重试。覆盖多个展开项、倒序过滤（下文仍按原文顺序）、文件末尾及跳原文后返回。符合 ADR-010 01/07/09/16。

<a id="log-31"></a>
#### LOG-31 · 自定义最近日志与筛选范围（用户建议）

- **现状**：[最近日志菜单](../apps/desktop/src/components/text/utils/logTime.ts) 预设 1 千、1 万、10 万行和 5、15、60 分钟，直方图可刷选时间段。[现有过滤逻辑](../apps/desktop/src/components/text/useTextSearchFilter.ts) 对最近行数和时长叠加已有条件，「最后一条 ERROR/WARN」则清除原条件。用户无法直接输入范围或统一选择作用域。
- **交互建议（待确认）**：保留快捷项，增加「自定义范围」。可输入末尾 N 行、最后 N 条匹配、最近 X 秒/分钟/小时，或输入起止日期时间（支持毫秒）。允许将常用规则如「末尾 500 行」「最近 30 分钟」固定到菜单；固定的是范围规则，不保存具体订单号或某次结果。展示当前生效范围和作用域。
- **作用域**：「当前过滤」保留关键词、字段、级别、排除等条件，与原时间条件取交集；「全文件」临时忽略已有过滤，仅应用本次选择的范围和条件，限当前日志文件。退出恢复原过滤、位置和已展开上下文。无过滤时默认全文件，避免显示等价选项。
- **先后顺序**：「末尾 N 行」先取文件末尾 N 个物理行再过滤；「最后 N 条匹配」先按条件匹配，再按原文顺序取最后 N 条主记录，附带堆栈不占名额。相对时长沿用 LOG-19，以文件末条可解析时间戳为基准，展示实际起止时间；指定区间含两端，明确时间基准，不把无时间戳当作零命中。追加时是否滚动跟随与固定快捷项分开确认。
- **复测**：1C 按订单号过滤，「末尾 100 行内筛选」应为 0 条，「最后 2 条匹配」应为第 6,458,989、6,458,990 行；指定 2026-11-11 20:02:18.410～20:02:18.414 核对两端及区间内命中，再切全文件对照并返回。覆盖跨日、乱序、无时间戳、非法范围、匹配不足 N 条、取消与结果未完整。按 ADR-010 01/07/09/16，优先复用现有时间和末尾行数过滤，单独评估倒序取 N 条匹配的扫描预算，不能用末尾 N 行代替。

<a id="log-32"></a>
#### LOG-32 · 日志工具栏优先放高频操作（用户建议）

- **现状**：打开日志，打印和文件信息紧邻查找、缩放，占用窄窗及分屏时的工具栏空间。[共用文档栏](../apps/desktop/src/components/ViewerDocumentBar.tsx) 按视图是否支持打印、属性决定常驻显示，未区分不同阅读场景的使用频率。
- **建议（待确认）**：日志视图将「打印」「文件信息」移至顶层「文件」菜单，保留 `Ctrl+P`、`Alt+Enter` 和命令面板。文件信息也可评估放在标签右键；正文右键优先留给选词、字段和当前行操作。工具栏优先查找/过滤、最近日志、实时跟随、自动换行等，结合手测决定顺序，窄窗避免挤掉高频入口。
- **缩放（用户补充）**：日志工具栏移除整组 `− / 百分比 / +`，保留独立自动换行。普通滚轮继续滚动正文，建议补齐 `Ctrl+滚轮` 调整日志字号；现有 `Ctrl++`、`Ctrl+-`、`Ctrl+0` 放大、缩小、重置，沿用短暂比例提示。顶层「视图」菜单提供可点击入口。代码核对：日志正文滚轮处理遇到 Ctrl 会跳过，Markdown 已接入的字号滚轮逻辑尚未用于日志正文。
- **边界与验收**：本项先按日志场景评估，其他格式的常驻入口另行确认。按 ADR-010 01/07/18，工具栏展示与能力可用性分开，菜单与快捷键复用当前阅读栏的命令。复测窄窗、双栏切换、选区打印及属性目标。滚轮调字号只作用于目标日志视图，不缩放整个窗口；原文和过滤模式均保持当前阅读行，普通滚动与横滚正常。

<a id="log-33"></a>
#### LOG-33 · 趋势图聚合期间误报未识别时间戳（2026-12-24）

- **复现**：打开 1C 的 `all-services.log`，确认总行数 6,478,737，未过滤、未缩放，按 `Alt+H` 首次打开趋势图。首行有 `2026-11-10 08:00:00.757`，面板却同时显示「聚合中…」和「当前日志未识别出标准时间戳」。用户可能以为格式不受支持而提前关闭。
- **实测**：Windows Chrome 159 无头浏览器 + Rust Debug 契约桥，英文界面对应提示在 0.28、31.50、62.92 秒均同时存在。约 74.44 秒首次观察到提示消失并成功绘出 48 根柱，横轴 11-10 08:00 至 11-13 01:37，未标记部分结果。单次调试环境测量，非桌面 Release 性能基准。
- **根因**：[LogHistogramPanel.tsx](../apps/desktop/src/components/text/LogHistogramPanel.tsx) 独立显示加载徽标，却把尚无响应、`has_timestamps=false` 和空桶统一显示为无时间戳。[useTextTimeline.ts](../apps/desktop/src/components/text/useTextTimeline.ts) 还会忽略请求异常，首次失败也可能停留在同一提示；失败路径为代码核对，本次请求成功。
- **建议与验收（未实施）**：等待过滤或首次聚合时只显示相应进度；刷新时明确旧图正在更新。仅在当前范围统计成功、完整且确无可解析时间时提示相应结论；过滤无匹配、结果不完整、请求失败（可重试）分别说明，不把局部空结果归因于整个文件。按 ADR-010 01/09/16 复测慢响应、有时间戳/无时间戳样本、空过滤、失败重试、取消和切换文件，旧请求不得覆盖新状态。另测 Release 首次出图及缓存重开耗时。

<a id="log-34"></a>
#### LOG-34 · 从单笔订单发现集中异常（趋势图可读性）

- **反馈与场景**：首次使用难以判断图表能帮忙回答什么。1C 已知订单号时直接查原文更快；想知道同一时段其他订单是否也超时，应去掉订单号，过滤 `event=provider.timeout`，再看时间分布。
- **复核基线**：总日志全范围约 65 小时 37 分，48 根柱平均每根约 82 分钟。「峰值 11-11 19:32 · 1,994 ERROR」指整个区间内的错误日志数。另用 `services/payment.log` 独立按分钟核对：11 月 11 日 20:01～20:05 五个自然分钟的渠道超时分别为 0、230、339、253、9 条；20:02 至 20:05（不含终点）共 822 个不同订单号。分钟计数及订单去重为原文对照，不是当前图表直接输出。
- **建议与验收**：评估在峰值处展示完整时间范围、每柱时长及当前统计范围，解释「仅 ERROR」只切换图表指标。用上述场景验证用户能否独立完成定位峰值、放大选区、跳回原文，并区分日志条数、不同订单数和支付失败率。

<a id="log-35"></a>
#### LOG-35 · 趋势图的级别与点击落点不一致

- **复现与对照**：1C 总日志无过滤，`Alt+H` 等待聚合完成。「全部」下单击 11-11 19:32 起的峰值柱，回到文件开头，切换「仅 ERROR」再单击同一根柱。Windows Chrome 159 + Rust 引擎实测：该柱共 1,830,745 行、1,994 条 ERROR，两次均落在第 2,861,372 行 `19:32:39.793 INFO`，首屏完整可见 24 行（23 INFO、1 DEBUG）。原文核对该时段首条 ERROR 为第 2,863,366 行 `19:34:01.384 search.timeout`，相差 1,994 行。
- **原因**：[图表级别](../apps/desktop/src/components/text/LogHistogramPanel.tsx) 只改变绘图计数；[单击导航](../apps/desktop/src/components/text/useTextTimeline.ts) 统一使用 `bucket.start_line`，[聚合逻辑](../crates/omniview-ext-text-insights/src/analysis.rs) 记录该时段首条参与统计的行，未按图表所选级别区分落点。
- **建议与验收（待确认）**：普通单击保留阅读上下文，「全部」跳该时段首行，「仅 ERROR」跳首条 ERROR，「E + W」跳首条 ERROR 或 WARN，并突出目标行。已有过滤时须同时满足原条件，无对应事件不跳无关行。区分「跳到错误」与「只看错误」：后者当前可用 `Shift+单击` 选时段，再在正文过滤栏仅选 ERROR。复测上述样本、级别计数为零、叠加服务过滤和选区放大；按 ADR-010 01/09/16 评估聚合时记录分级原文位置，避免点击触发全文件重扫。

<a id="log-36"></a>
#### LOG-36 · 趋势图选区未带级别，正文过滤切换期间旧结果冒充新结果

- **复现**：1C 总日志，无其他条件。`Alt+H` →「仅 ERROR」→ `Shift+单击` 11-11 19:32 峰值柱。两次实测均选中 19:32～20:54，但正文 ERROR 未选中，按时间筛选 1,830,745 行时触发 100 万行上限；首屏 20 INFO、1 DEBUG。与 LOG-35 普通单击跳转不同，这里确实应用了时间条件。
- **继续选正文 ERROR**：Windows Chrome 159 + Rust Debug 契约桥一次完整观测，55.7 秒时按钮已选中，旧的 100 万行计数、截断提示与 INFO 仍可见，正文无扫描或「上一轮结果」标记；约 67.3 秒开始显示扫描，84.3 秒看到首条 ERROR，116.6 秒正文过滤完成，共 1,994 条，首行 #2,863,366，首屏 21 条均为 ERROR。时间从点击正文 ERROR 起算，非桌面 Release 耗时。验证了第二轮可得到完整结果，首轮上限没有限制第二轮的搜索范围。
- **原因与建议**：图表 `focusMode` 为局部状态，选区只传起止时间；`openFilterWithTimeRange` 取正文 `selectedLevels`。另一个问题是 `runSearchOrFilter` 在等待旧请求取消、得到新摘要前已提交新条件，旧结果仍可见。建议明确选区级别规则，「仅 ERROR」下用一次请求同时应用时间和 ERROR，保留用户的其他条件；冲突条件须明确提示。提交到新结果就绪期间立即标记正在更新或上一轮结果，不沿用旧截断提示。真实桌面等待时长及请求调度另测。
- **回归**：检查选区、正文级别按钮、实际记录及计数一致；覆盖 E + W、已有过滤、连续扩选、清除范围、延迟和取消。按 ADR-010 01/07/09/16 核对状态归属及跨视图隔离。

<a id="log-37"></a>
#### LOG-37 · 过滤栏与状态栏的大数字可读性（用户反馈）

- **现场**：过滤栏「匹配 130,170 / 6,478,737 行」，状态栏「共 6478737 行 第 2,111,546 行」。长数字需逐位辨认，且同一总数的分组不一致。现有过滤栏和位置使用本地化分组，简体中文总行数词条直接显示 `count`，未采用传入的 `formatted`。
- **用户明确要求：随界面语言变化，禁止写死。** 数量简写、精确值、分组、小数和百分比由当前 `i18n.language` 驱动 `Intl.NumberFormat`（`compact`、普通数字、`percent`）。单位、进位和空格遵循当地格式，不手拼单位或按语种分支。过滤栏、状态栏、悬停提示、估算/截断提示和读屏文案均由词典及 ICU 控制语序、复数和标点；切换语言时已打开的视图即时更新，无需重新过滤。按语言清单验证，新增语言无需改业务代码。
- **展示建议（待确认）**：简写最多两位小数，去掉尾零。简体中文示例：过滤栏「匹配 13.02万 / 647.87万 行（2.01%）」；状态栏「共 647.87万 行 · 原文约第 211.15万 行」。原文行号不等于过滤结果序号。比例由精确值计算，分母为零、索引或扫描未完成、达到上限时不显示最终匹配率，保留估算和截断标记。
- **精度与验收**：悬停、键盘聚焦及读屏可获取完整数值；正文行号栏、跳行、书签、复制和导出仍用精确原文行号。复测万/亿临界值、窄窗、滚动定位和不同语言。按 ADR-010 01/09，仅简化展示，不改变计数与定位。

<a id="log-38"></a>
#### LOG-38 · 过滤后 Ctrl+Home / Ctrl+End 看似失效

- **复现**：Windows Chrome 159 + Rust 引擎，打开 `services/payment.log` → `Ctrl+F` → 过滤 → 点 ERROR（查询框留空）→ 鼠标移到正文滚动，不单击 → 依次按 `Ctrl+Home`、`Ctrl+End`。实测 1,050 条匹配，滚动后首行 #3,329，两个快捷键均停在该行，`scrollTop` 保持 396 px。单击正文后再次操作，`Ctrl+End` 到 22,482 px（最大值），`Ctrl+Home` 回 0 px，首条匹配 #22。
- **对照**：1C 总日志索引完成后，正文聚焦可达第 6,478,737 行并返回第 1 行。按订单号过滤 38 条时，查询框聚焦只移动输入光标（18 → 0 → 18）；单击正文后可达最后一条 #6,458,990 并返回第一条 #3,386,780。过滤模式的首尾是结果集首尾，状态栏显示的首个可见行不一定是末条。
- **原因与建议**：[过滤栏](../apps/desktop/src/components/text/TextSearchFilterBar.tsx) 点级别后主动聚焦输入框，滚轮滚动不转移键盘焦点；[正文导航](../apps/desktop/src/components/TextViewer.tsx) 对可编辑目标让行。按 ADR-010 01/07、ADR-011 评估点击级别后空查询框不强制回焦，提供明确的键盘返回正文方式，保留原过滤。验证实际输入、选区和输入法操作不被抢键，双栏只移动目标栏。正文已聚焦仍失效的路径尚未复现，待原生 WebView2 复核。

<a id="log-39"></a>
#### LOG-39 · 无过滤时选中日志标签，Ctrl+Home / Ctrl+End 被标签栏截获

- **用户澄清**：未开启过滤，单栏和分屏都可能失效。与 LOG-38 输入框焦点不同。复现路径：打开 `all-services.log`，点击顶部文件标签，鼠标移入正文用滚轮滚到中间，不单击正文，再按 `Ctrl+Home`、`Ctrl+End`。
- **Windows Chrome 159 + Rust 引擎实测**：单栏仅一个标签，首行 #51，按两个组合键均停在 #51；再开 `payment.log`，选回首个日志标签，`Ctrl+End` 切到末尾文件。双栏选中总日志标签，左栏滚至 #101，`Ctrl+Home` 不动，`Ctrl+End` 切焦到右侧支付日志，左栏仍为 #101。全程无过滤。
- **对照**：单击正文再按键，单栏和双栏总日志均可见末行 #6,478,737 并回到 #1，右栏支付日志可见末行 #64,770 并回到 #1，另一栏不动。应用内资源管理器双击打开支付日志后直接按键也正常。原生 WebView2、正文已聚焦仍失效的情形待复核。
- **根因与建议**：[OpenTabsBar.tsx](../apps/desktop/src/components/OpenTabsBar.tsx) 的 `handleTabListKeyDown` 未区分修饰键，把组合键按普通 Home/End 跳首尾标签并 `preventDefault()`；[快捷键分发](../apps/desktop/src/utils/shortcut.ts) 因此跳过文档处理。按 ADR-010 07/09、ADR-011，建议标签栏仅处理无修饰的首尾导航，组合键交给当前阅读栏已有处理器。回归单标签、多标签、双栏及目录混排，核对活动文件、焦点栏、正文首末行和另一栏位置；保留普通 Home/End 的标签导航及输入框编辑行为。

<a id="log-40"></a>
#### LOG-40 · 趋势图范围语义
最近范围下当前引擎聚合忽略范围限制；第一批先禁止误用并提示，Trace 由当前查询明确关联。后续需统一全文件、当前范围、按非时间条件上下文与选中区间的区别，在同一查询版本下核对计数与落点。复测最近 1000 行、最近时长、Trace、不同分屏及取消。

<a id="log-41"></a>
#### LOG-41 · 持续追加时趋势刷新
尾部防抖有意减少全文件重扫，但追加不停会推迟刷新。第一批标明旧图更新中且不执行跳转，后续评估有界刷新、截至时间及增量聚合，避免与索引、过滤和滚动争抢资源。用连续追加 10 分钟和停止追加之后的样本复核统计新鲜度、峰值内存与读取流畅性。

**2026-12-24 第三批补充边界修复** · 用户确认继续 `fix/log-correctness-batch1`，master 不动；依次 LOG-42 → LOG-43 → JSON-03 → LOG-44 → LOG-45 → LOG-46。按 ADR-010 01/03/07–09/11/15–18：原文和计算归无头引擎，视图持有查询与交互有效性，派生结果可失效重建；不改变纯查看路径、不增依赖或提前扩展 Phase 2。自动化与真实引擎回归后集中 Windows QA。

**第三批实现与验证（Linux 无头 / React jsdom）**：
- LOG-42/46：查找绑定当前内容观测版本，轮转/截断先失效旧原文及详情；追加标旧查找结果，禁止使用旧命中触发新文件读取、延迟复制；对明确编码切换按新编码重跑查询。证据显式复制包含规范来源 URI 与原文行号，不生成虚构永久 hash。追加时保留最近范围前原始查询，只丢弃旧详情及展开文本。
- LOG-43：日内时分秒按 24h 周期匹配跨午夜候选，缺失日期标明不确定/部分，不显示 1969 年；混合有日期和无日期时针对绝对日期范围保守处理，不推断日期。缓存不复用不完整窗口。
- JSON-03：以索引及字节锚直接分页定位，前后翻页而非累积所有前缀；20 万同级节点的组件用例根页后仅 2 次完整页读取、展示 201 个节点；书签少于 40 次探测、3 个完整页。Rust 检查点有界（8 个容器，每个至多 4096 个），已验证同大小替换、mtime 改变及未知观测不复用，读取期间来源变化拒绝发布。真实流式 JSON/JSONL 回归验证已热检查点读取 <512 KiB，对照冷扫描 >5 MiB，不等同于 Windows 响应时间。
- LOG-44：10 万行、两条稀疏完整匹配真实引擎统计读取字节 < 原文件 1/4，精确锚点和计数一致；带时间刷选时继续全扫非时间上下文，不把选中区间冒充全量。界面提示有效时间戳不等于物理行/堆栈行。
- LOG-45：25 万行稀疏匹配，扫描过程中 4 次追加、完成后多次追加，保留反向扫描代次、匹配配额、精确 offset 与堆栈归属。固定时间区间、最后 N 匹配在安全条件下增量续扫旧末行和追加段；物理行窗口移动/相对时间锚变化（含乱序）等仍保守重扫，期间不反复取消活动扫描。组件验证最近 80 条 ERROR + Tail 同时开启、等量新命中替换、暂停/恢复和退出时原条件恢复，初次筛选被追加超越仍只应用一次。暂停时滚动位置按当时窗口索引，实时范围淘汰旧条目后的原文锚定体验仍待 Windows QA。
- 合并专项 Rust 扩展 43 单测 + 42 集成通过，1 项独立 1GB Release 基准按设计忽略；前端 14 文件 152 项首轮 149 通过，三项失败（编码切换回归、资源管理器布局异步等待波动、并发宿主超时）已修正编码逻辑和新增用例执行预算后分别复测通过；基线 Explorer 用例另一次独立执行亦有异步失败，现行分支定向复测通过，未改 Explorer 实现。TypeScript、Rust fmt、无头 IPC 8 文件一致性、架构七语检查 0 违规、Python 33 项通过。未运行 Windows 原生壳、Release 包体及真机性能，集中验收见 manual-qa。

**2026-12-24 · Windows 复审修复（LOG-31/36/37/40/43～45，自测通过，待人工 QA）**

- 大文件趋势只用符合过滤条件的记录判断时间类型，探测范围分开处理日期与日内时刻。固定日期区间 Tail 续扫发现无日期行时保留不完整标记。Trace 和最近级别预设同步界面与请求，关闭堆栈后复用已读首屏，同一行数的紧凑及精确标签相同时只渲染一次。沿用 ADR-010 01、08、09、11、16 的边界，Rust 扩展负责统计，视图负责查询和首屏状态，无依赖或 IPC 变更。
- 真实 Debug IPC 复测 150,000 条带日期 ERROR 加 1 条无日期 INFO，筛选 ERROR 后趋势由 0 恢复为 150,000，时间轴为命中日期。指定日期区间追加无日期 ERROR，增量及重新打开的过滤和趋势均为 `partial=true`。另测缩放、仅日内时刻和混合命中。
- `cargo test --locked -p omniview-ext-text-insights` 43 单测、43 集成通过，1 项手动 1 GB Release 基准忽略。前端日志、文本、JSON、用户旅程、标签及布局 35 文件 313 项通过。fmt、扩展 Clippy、TypeScript、IPC 12 文件、架构和国际化检查均通过。未测 Release 包体、RSS 或原生交互。

<a id="log-42"></a>
#### LOG-42 · 内容变化后查找与证据正确性
复现：旧文件 ERROR 命中 100 条，同名轮转后新文件只有 5 行 INFO，旧结果仍能复制新内容；追加 ERROR 后旧命中数无过期提示。以实际文件变化和查询身份隔离命中、上下文、检查器、复制和异步响应；结果失效后显式重新查找，不把旧行号解释为新文件的证据。

<a id="log-43"></a>
#### LOG-43 · 无日期跨午夜筛选
23:59:50、00:00:05、00:00:10 三条仅时分秒记录的最近 25 秒查询不应静默排除跨午夜候选，也不能显示 1969 年。区分有日期绝对时间与无日期日内时刻；日期不确定标明部分统计，不假定真实日期。

<a id="log-44"></a>
#### LOG-44 · 趋势统计复用
98.5 MB/50 万行、完整两条稀疏匹配，旧普通趋势初次扫描 4.69s，最近两条聚合 1.67ms（Linux Debug）。仅在当前完整、不截断、作用域和版本等价的条件下复用匹配原文坐标；不满足时保持流扫描。说明物理行、有效时间戳事件、附加堆栈不等价。

<a id="log-45"></a>
#### LOG-45 · 最近范围与 Tail
保留筛选/最近 N 条匹配的查询意图，倒序最新在首端；朝旧记录滚动暂停，恢复回新端，退出最近范围仍可还原原查询。持续追加约 125 万行、匹配稀疏时旧反向扫描每次重启；在安全可证明的情况下增量吸收新增后缀，无法保证的场景明确不完整并保守重算。

<a id="log-46"></a>
#### LOG-46 · 证据来源
显式复制证据加入规范来源标识与原文行号，同名不同目录不混淆；不主动发送或持久记录用户正文和路径。

<a id="markdown"></a>
## 4. Markdown

现有长文档模式可跳过屏外排版，但大文件排版预览仍受 **2,000 行 / 6 MiB** 等限制。验收必须包含超出两种限制的文件，也须包含触及分段索引上限（16 MiB / 25 万行 / 2,048 块 / 单块 1 MiB）的样本。现行规则见 [渲染与清洗约定](markdown-reader.md)。

| 编号 | 优先级 / 规模 | 状态 | 任务与验收要点 | 前置 |
| --- | --- | --- | --- | --- |
| MD-01 | P0 / 大 | 自测通过，待人工 QA | **分段模型与稳定定位**。已验收 [ADR-014](adr/014-chunked-document-blocks-and-positioning.md) 并实现 `crates/omniview-viewer-text/src/markdown/chunk.rs`（顶层块边界不拆围栏/表格/列表/公式、全篇标题/slug 索引、跨块引用/脚注/宏注入且保持 `data-source-line` 精确一致、`CancelToken` 取消与硬上限）。 修复独立渲染后续块时标题编号和重复锚点重置，文本库测试 138 通过、1 忽略。 | — |
| MD-02 | P1 / 大 | 自测通过，待人工 QA | **分段懒渲染到文末**。`text.md_index` / `text.md_render_chunk`、截断横幅一键切换/返回预览（小文档直读与源码切换保留）、视口+overscan 懒加载、8 MiB LRU（窗口钉住、超大单块驻留）、`render_epoch` 防串页与外部变更自动重新索引、七语齐全。源上限 16 MiB 或 25 万行、最多 2,048 块、单块源上限 1 MiB（超大单元跳过并截断提示、其后内容仍可达）；脚注全局编号且只注入本段引用定义、宏按定义顺序注入、公式编号偏移与跨段 `\eqref`、frontmatter 与原始 HTML 容器不撕裂。2026-12-20 补强：文本库 145 项通过（1 忽略）、前端分段 10 例及相关集通过、类型检查与架构/i18n 检查通过；Windows 实机滚动手感待人工 QA。 | MD-01 |
| MD-03 | P1 / 中 | 自测通过，待人工 QA | **跨段导航、查找与恢复**。2026-12-20 完成实现与全栈真引擎 E2E：后端 `chunk.rs` 新增 `anchors: Vec<MdAnchorTarget>`（上限 8,192）与可取消 `text.md_search`（跳过公式与 `math` 代码块、按全局编号扫描块引用脚注定义、2,000 条上限与 `stale_epoch` 校验）；`math.rs` 以 `<mtext><a href="#ov-md-math-…">` 支持跨段 `\eqref`/`\ref` 点击；前端接入全篇目录、`Alt+←/→` 历史、两阶段跳转、`F3` 跨段高亮、重排保位、`mdChunkedMode` 持久化及有界打印（512 块 / 8 MiB）。`d1Batch1E2e.test.tsx` 在 >6.4 MiB / >8.6 MiB 真文件与真 SQLite 重启下发现并修复 4 项缺陷：`parsePersistedTextViewState` 漏解析 `mdChunkedMode`、直开分段模式漏显 `md-truncated-banner`、`onMdChunkedModeChange` / 程序跳转漏调 `progress.accept()`、子先于父 `useEffect` 重索引覆盖待恢复深段锚点及零布局回退。人工 QA 精简为 1 项目视与系统打印预览复核。 | MD-02 |
| MD-04 | 源码复制缺陷 | 已修复，自测通过，待人工 QA | **Markdown 源码跨屏拖选与正文全选**。2026-12-23 用户确认范围。源码视图用原文端点保存选区，仅将可见部分映射到 DOM；焦点在正文时接管 `Ctrl+A`，查找框仍用原生全选。复制时从会话按 256 KiB 窗口读取、按当前编码解码，保留原始换行，无新增依赖（ADR-010 01/03/09/15/16）。Windows 无头浏览器 + 真引擎 `node tests/e2e/run.mjs markdown-source-copy` 逐字比对 900 行文档正反向跨屏选区与全文，覆盖菜单/状态栏隔离、查找框、UTF-8/UTF-16、混合换行、超长行与末行无换行。文本库 181 项通过（1 项既有手工基准默认忽略）、桌面协议 1 项、选区/文本回归 36 项、布局守卫 52 项、类型、相关 Clippy、格式与架构检查通过。复用共享 target；系统剪贴板跨应用粘贴、安装包与 RSS 未实测。 | — |
| MD-05 | 书签导航缺陷 | 已修复，自测通过，待人工 QA | **Markdown 预览书签保留当前视图，换位置按 F2 不误删上一枚**。2026-12-23 用户确认修复。预览优先取点中的段落，滚动后取实时阅读位置；仅在按 F2 时按行读取字节锚点，同一位置再按只取消该枚。点击与上/下一书签按当前视图定位，超过预览上限时转分段阅读；跨段定位待前方可见块高度就绪后对齐。沿用已有行书签与 IPC，无新依赖（ADR-010 01/09/15）。Windows 无头浏览器 + 真引擎 `node tests/e2e/run.mjs markdown-f2 markdown-bookmarks` 两条路径各连续 5 次通过，覆盖同屏点击、滚动换位、跨 3,602 行往返、关闭重开和源码回跳；6 个相关 Vitest 文件 102 项通过，类型与架构/i18n 检查通过。复用共享 target，未打安装包或测 RSS。 | MD-03 |

<a id="data"></a>
## 5. JSON、CSV 与 TSV

| 编号 | 优先级 / 规模 | 状态 | 任务与验收要点 | 前置 |
| --- | --- | --- | --- | --- |
| JSON-01 | P1 / 大 | 自测通过，待人工 QA | **大 JSON 惰性树全文检索**。已按 [ADR-018](adr/018-cross-format-navigation-and-large-content.md) 在 `omniview-ext-text-insights/src/json_tree.rs` 实现流式字节扫描 `text.json_search`（键名/值匹配、精确 `index` 路径段、`500` 条上限与 `truncated`、`CancelToken`、大整数与重复键无损），并在 `LargeJsonTreeView.tsx` 接入检索栏、截断提示与逐级展开高亮（七语齐全，IPC 已重生成）。2026-12-20 验收补强：匹配改为全标量流式匹配（长字符串/长键超出预览截断不再漏检，`\uXXXX` 转义键解码后匹配，预览仍有界）；畸形 JSON（未终止字符串/容器、缺冒号/值/逗号、括号错配、非法数字、超 256 层嵌套）明确报错且保留报错前命中；恰 500 条不误报 `truncated`；JSONL 首条记录命中路径含记录序号（含截断在首条内）；取消在长 token 内每 64 KiB 检查、预取消立即生效；前端改词/切大小写/Esc/外部变更失效迟到结果，重复键按 index 独立展开。合成 >4 MiB、3 万条记录检索证据已补。待实机复测。 | — |
| JSON-02 | P2 / 小 | 自测通过，待人工 QA | **复制提示的定时器随视图结束**。JSON 树、大 JSON 树、JSON 表格、配置、忽略规则和 XML 树启动 1.2～1.5 秒定时器后从不清理：关闭视图后仍会触发，连续复制同一项时旧定时器还会提前收起新提示。大 JSON 树的「复制值」等待引擎读取，关闭后才返回时也会新建定时器。六处改用同一个 `hooks/useTransientHint.ts`，定时器跟随提示本身，卸载即清，再次复制重新计时；各视图原有时长不变。`copyHint.test.tsx` 13 项修复前全部失败，修复后通过。2026-12-24 前端全量 138 文件 1,345 项通过，全量运行中原有的 `window is not defined` 未捕获异常不再出现；类型、架构与七语检查通过。按 ADR-010 01、16，无新增依赖。 | — |
| JSON-03 | P1 / 中 | 自测通过，待 Windows QA | **大 JSON 深层命中定位**。200k 兄弟节点命中尾部不能逐页展开全前缀；按精确索引路径读取附近页，页面/DOM 有界，书签按字节定位，竞争跳转和取消不串结果。 | JSON-01 |
| CSV-01 | P1 / 中 | 待验证，暂时跳过 | **CSV/TSV 大表交互与排序精度**。40 万、100 万行切列、换数字格式、筛选、反向排序时验证滚动 P95、取消和统计范围；复核长共同前缀（现取前 64 字符、键限 128 字节）、混合格式与语言回退提示。2026-12-20 用户决定暂时跳过，未验收，后续再排。 | QA-01 |

<a id="image"></a>
## 6. 图片与相册

| 编号 | 优先级 / 规模 | 状态 | 任务与验收要点 | 前置 |
| --- | --- | --- | --- | --- |
| IMG-01 | P0 / 中 | 部分实测，待非提权 CDP 复测 | **连续翻图的内存及原图呈现**。2026-12-19 Release 已完成两项优化并复测：修复 `ImageViewer` 打开 24MP 分块图时首帧以默认 `scale=1` 误发 `tile/0/*` 导致全图常驻的问题（`transformReadyDocId` 门控 + 同步提交初始 `tileTransform`），并将无 EXIF 大图缩略图回退解码接入 `heavy_decode_gate(Prefetch)`。实机 `IMG_0001.jpg`（48 张 6000×4000 相册）：`main` 稳态 WS **122.0 → 45.7 MiB（-62.5%）**、Private **101.4 → 24.4 MiB（-75.9%）**、Peak **263.2 → 185.9 MiB（-29.4%）**，整树 Peak **702.7 → 618.6 MiB**（单张 solo `main` 稳态 WS **107.8 → 37.0 MiB**、Private **89.4 → 16.2 MiB**）。瞬峰 ~175 MiB 来自单次全图 JPEG 预览解码（如需继续压降须评估缩尺 DCT 解码或 EXIF 预览）。2,600 图相册引擎 90 步前进 **133.25 ms** / 后退 **125.13 ms**、`peak_rss` **12.54 MiB**。待在非提权终端补跑 `image_step_bench.mjs` 的 90 次真实 WebView2 翻图、关标签回落与预解码命中。2026-12-20 图片库测试 68 通过、2 忽略，前端 ImageViewer 26 通过。当前为提权终端，未用正式实例替代隔离实测。 | QA-01 |
| IMG-02 | P1 / 中 | 自测通过，待人工 QA | **像素标尺与测距**。已在 `ImageViewer.tsx` 与 `imageGeometry.ts` 新增 `image-ruler-toggle` / `computeRulerMetrics`（原图坐标准确读取 `ΔX` / `ΔY` / 直线距离，七语齐全）。2026-12-20 补强与真引擎 E2E：正向投影 `imagePixelToScreenPoint` 与拖拽边界钳制，双描边 SVG 标尺线锁定原图像素、两点点击与拖拽手势、吸管互斥及单层 `Esc`；`d1Batch1E2e.test.tsx` 实测真 2 页异尺寸 TIFF（`400×200` / `240×360`）与 3 页中间损坏 TIFF，修复第 2+ 页沿用首页尺寸及平铺瓦片透出缺陷。人工 QA 精简为 1 项高 DPI 视觉与拖拽手感复核。 | — |
| IMG-03 | P1 / 大 | 自测通过，待人工 QA | **多图并排选片**。已按 [ADR-019](adr/019-readonly-diff-compare-and-dual-open.md) 纯前端实现（`d9e3e1c`，零 Rust/IPC 改动、零写回删源）：`imageCompareStore` 归一化中心 `(normX, normY)` 联动相对适应/`1:1` 缩放与平移（`originDocId` 防环，异尺寸/旋转/翻转往返），`ImageCompareBar` 并列 EXIF 并高亮差异字段、原图 `(X, Y)` 坐标、锁定基准图步进对比图、复制已选文件名；纯内存 `cullMarks` 以 `Y` 标记 pick / `N` 标记 reject（按钮同效），复用 `DecodedImagePool`。`imageCompare.test.tsx` 8 项覆盖联动同步/停同步、EXIF 差异、标记复制与步进。高 DPI 联动与 EXIF 目视待 Windows 实机；`IMG-01` 非提权复测仍待补。 | WS-02、IMG-01 |
| IMG-04 | P1 / 大 | 自测通过，待人工 QA | **多页 TIFF 与渐进加载**。已按 [ADR-018](adr/018-cross-format-navigation-and-large-content.md) 新增纯 Rust `tiff_pages.rs`（IFD 链表扫描 + 零拷贝 `SingleIfdTiffReader`，零新依赖），在 `session.rs` 暴露 `page_count` 与 `page/{index}` 原始流路由（首帧先出、逐页方向/ICC、取消与损坏页隔离），目录每批读取最多 128 个标签，129 标签测试含头部与后继指针共 5 次读取。已在 `ImageViewer.tsx` 接入翻页栏与单页错误提示（七语齐全）。2026-12-20 验收补强：IFD 扫描总标签预算封顶、平铺多页保留页数、逐页 ICC 自读、首帧/中间页损坏隔离、PageUp/PageDown 键盘翻页；图片库 75 通过、前端相关 44 通过。待实机复测。 | IMG-01 |
| IMG-05 | P1 / 中 | 已评估（暂不内置） | **HEIC / HEIF 只读查看**。评估结论：现行 `image` crate 不含 HEVC 解码，内置 libheif 会突破 `< 15 MB` 红线并牵涉专利风险。推荐后续以 **Windows WIC 系统解码器** 桥接（桌面壳侧按需探测，无解码器时明确降级引导安装微软 HEIF/HEVC 扩展，保持核心包零增量）。 | — |
| IMG-06 | P1 / 中 | 自测通过，待人工 QA | **相机 RAW 快速预览**。评估结论：TIFF-IFD 型 RAW（CR2/NEF/ARW/DNG/ORF/RW2/PEF/SRW 等）与 RAF 头、CR3 `PRVW`/`THMB` box 的内嵌 JPEG 可用现有依赖有界提取，不需完整 RAW 解码或新依赖；X3F/MRW 无提取器，明确报错降级。已实现 `raw_preview.rs`（IFD 链+SubIFD/EXIF 递归、513/514 与单 strip/tile JPEG 候选、取最大预览、伪造偏移/自引用/超限防护、预览上限 32 MiB），状态栏徽标标明 RAW 预览与原图尺寸，方向按 EXIF 校正，相册切换与胶片缩略图走预览。合成 45.1 MiB RAW 提取中位数约 6 µs（内存游标口径，目录扫描+预览拷贝）、VmHWM 增量 64 KiB；真实相机样本各格式覆盖未验证，待人工 QA。 | — |
| IMG-07 | P1 / 中 | 已复核（维持受限策略），自测通过待人工 QA | **Illustrator SVG 兼容**。评估结论：现有 `svg_sanitize.rs` 已支持无实体的 DOCTYPE；含实体声明/外部引用的 Illustrator 样本存在 XXE 与亿笑（billion laughs）DoS 风险，**维持禁止实体展开、外部资源与脚本的安全边界**，后续仅在明确脱敏样本出现时评估受限实体白名单。2026-12-20 经用户审批复核确认：内部/外部/参数实体与亿笑嵌套均被拒绝且不展开，实体文件改报「暂不支持」而非「已损坏」；外部引用（href/xlink、CSS `@import`/`@font-face`/`url()`、协议相对与 `file:`）全通道阻断，`script`/事件属性/`foreignObject`/SMIL 动画由白名单剥离；无实体 Illustrator 产物（Adobe 命名空间、RDF 元数据、渐变引用）可打开且元数据被剥离。复核收紧四处：外来命名空间属性不再压平成本地名（防重复属性致空白）、标签/属性大小写规范化（防未知元素空白）、`data:` 栅格仅接受 base64 载荷、资产协议对 SVG 响应加 CSP `default-src 'none'; sandbox` 与 `nosniff`。有界性：32 MiB 读取上限、20 万节点、128 层嵌套、尺寸上限。图片库 89 通过（SVG 清洗 13 项），真实 Illustrator 样本与 WebView2 渲染待人工 QA。 | — |
| IMG-08 | P2 / 中 | 自测通过，待人工 QA | **PSD 合成图预览**。2026-12-20 评估结论：已有合成图可用现有依赖有界读取，不需完整 PSD 解码/新依赖，已最小实现 `psd_preview.rs`：PSD/PSB 头与色彩模式/资源/图层段有界跳过，raw 与 RLE PackBits 合成图，灰度/索引（调色板）/RGB/CMYK（反相存储转换）/Lab（D50）与 8/16 位（16 位按 0..32768 缩放），alpha 通道，ICC 资源提取；ZIP 压缩、Bitmap/Duotone/Multichannel、1/32 位与无合成图（Maximize Compatibility 关闭）明确报错降级，不误显。超大画布盒式降采样至有界预览（全分辨率上限 8192 边/4000 万像素），状态栏七语 PSD 合成图徽标并标原图尺寸；相册缩略图与 Explorer 空格预览走合成图。合成样本测量（非实机）：6000×4000 RGB RLE 合成 PSD 69.2 MiB，本机 Linux release 解码中位数约 246ms。真实 Photoshop 样本各色彩/压缩组合覆盖未验证。 | — |

<a id="pdf"></a>
## 7. PDF

| 编号 | 优先级 / 规模 | 状态 | 任务与验收要点 | 前置 |
| --- | --- | --- | --- | --- |
| PDF-01 | P1 / 中 | 自测通过，待人工 QA | **矩形区域高清复制**。已按 [ADR-018](adr/018-cross-format-navigation-and-large-content.md) 复用 `omniview-asset://` 局部无损光栅化（300 DPI 默认、零 Base64 IPC、七语齐全）。2026-12-20 验收补强：单边 4096 与 16 MP 双预算前后端强制（超限拒绝不降采样）、`purpose=region-copy` 后端严格校验参数/复制权限且不进渲染缓存与 HTTP 缓存、协议层 403/413/400 可区分、渐进占位未就绪 fail-closed、代次守卫与取消防迟到覆盖剪贴板、PNG IHDR 实际尺寸校验与提示、草稿随模式/文档/页/旋转清理与像素最小选区。真实 WebView2 剪贴板粘贴与旋转/CropBox/200% DPI 待实机。 | — |
| PDF-02 | P1 / 小 | 自测通过，待人工 QA | **中键自动平滑滚动**。已在 `PdfViewer.tsx` 区分中键按住拖拽与单击自动平滑滚动（>5px 判拖拽，12px 死区按距离调速，支持锚点指示、Esc/再次点击/切标签停止）。2026-12-20 修复其他指针抬起误触发中键自动滚动，按发起指针绑定拖动与结束。类型检查及 PDF 组件和 IPC 45 项通过。 | KEY-01 |
| PDF-03 | P2 / 中 | 自测通过，待人工 QA | **签名与签章只读信息**。2026-12-20 经用户审批完成分期只读实现：核查确认现行 `pdfium.dll` FFI 未加载任何签名符号，上游实验性 `fpdf_signature.h` 也只给 Contents/ByteRange/SubFilter/Reason/Time、无签署人/地点，故零依赖自有有界扫描签名典（签名典因 ByteRange/Contents 原地回填实际必为明文对象）：256 MiB 扫描上限（超限头尾扫描并标注可能不完整）、候选须通过 ByteRange 间隙与 `/Contents` 位置吻合等结构校验防内容流仿冒、`/Contents` 只记长度不解码、加密文档抑制字符串、增量更新多签名逐个列出并标注签名范围是否覆盖至文件末尾、`/FT /Sig` 字段与可视签章外观只提示存在不渲染。属性面板打开时惰性拉取（`pdf.get_signatures`，会话缓存，不拖慢打开），展示签署人/时间/原因/地点/联系方式/格式/字段并显式标注「未验签」，七语无有效/可信类措辞；不做 X.509 链验签。合成签名样本 10 项 + session 1 项 + 前端 4 项通过；真实签名样本（Adobe/国产签章、多签、加密）覆盖未验证，人工 QA 精简为 2 项。 | — |
| PDF-04 | P1 / 大 | 评估完成，自测通过待人工 QA | **PDFium 锁粒度与多 worker**。2026-12-20 评估结论：不改进程/锁模型、不立多 worker ADR。FFI 在每个 `--pdf-worker` 子进程内由单许可调度器串行（安全前提），多文档已有独立 worker（注册表上限 6）；搜索按页分段让行，单页渲染为不可抢占段，取消在段前/段内检查点生效。证实的瓶颈在排队层而非并发度：池层 Normal/Low 不分级、High FIFO、4 线程可被 Low 占满阻塞 permit 使 High 进不了调度队列、Low 可被连续 Normal 饿死、已取消任务占队列槽。已最小修复：池三级排序（High LIFO > Normal > Low，同调度器老化上限 6/8）、预留 1 条 High 线程、取消任务清队并跑清理、搜索/打印池优先级与 FFI 对齐。合成证据（20 ms/段）：调度层 High 在 1 运行 + 3 Low + 2 Normal 后等待约 22 ms（仅运行段）；池层 High 在 4 个 Low 后等待约 18 ms（修复前约 4 段）。PDF crate 70 项通过。真实 Windows 并发手感未验证（QA-02 暂缓）；若实机测得 High 排队 p95 持续超 50 ms 或单段渲染本身主导等待，再评估同文档多进程/分片渲染 ADR。 | QA-02、PERF-01 |
| PDF-05 | P2 / 中 | 评估完成，自测通过待人工 QA | **DPI 自适应缓存**。2026-12-20 经用户审批完成代码级评估与最小修复（前置 QA-02 仍暂缓，未假装完成；真实 Windows DPR/跨屏/低内存手感未验证）。核查结论：缓存键含量化 scale（前端按 zoom×96/72×DPR 以 0.25 步长向上量化，DPR 1/2 在 100% 分别为 1.5/2.75 不别名）、旋转、量化 crop 与 lossless，超大页 canonical 键按 4096 边钳制去重；全局编码 LRU 64 MiB 硬预算、单条超预算只交付不保留、低清占位（Low 且 ≤0.55）绕过 LRU 不挤正文、单飞去重、会话关闭回收。两处真实缺口已修：① DPR 仅渲染时读取、无响应式订阅，跨屏且 CSS 视口不变时不重渲染（1x→2x 模糊、2x→1x 浪费），新增 `useDevicePixelRatio`（resolution 媒体查询重订阅 + resize 兜底）接入主视图/页面面/分屏与预取依赖；② crop scale 原有 2.5 下限，超大工程图低缩放进 crop 时过采样 1.88 倍线性（3.5 倍像素，合成口径：A1 图 100%/DPR1 视口瓦片 8.56→3.08 MP、50%/DPR2 16.78→9.03 MP），下限改 0.75 后按物理像素量化，600% 仍 8x 封顶（DPR2 目标 16x 为有意 0.5 倍线性欠采样，瓦片边 ≤4096、单瓦片 BGRA ≤64 MiB 有界）。旧 DPR 条目保留至 LRU 回收、回切命中不重渲染（合成缓存层测试覆盖）；不预设重写缓存，若实机测得跨屏重渲染闪烁/双倍渲染或 600%/DPR2 清晰度不可接受，再评估失效策略/上限。PDF crate 85 项、前端 pdfViewer+pdfSignatures 44 项、typecheck、clippy/fmt、架构/i18n 通过。人工 QA 精简为 2 项。 | QA-02 |
| PDF-06 | P2 / 中 | 评估完成，自测通过待人工 QA | **位图编解码成本**。2026-12-20 经用户审批完成合成拆测（前置 QA-02 仍暂缓；本机 Linux 无 pdfium.dll/WebView2，光栅与上屏未测，解码为 `image` crate 同编解码代理口径，非实机端到端；基准 `crates/omniview-viewer-pdf/examples/pdf_codec_bench.rs`，合成 A4 100%/DPR1 页 893×1263/1.13 MP，release 中位数）。现行管线：文本/混合页与 lossless 恒 PNG Fast/Sub，无文本高熵页 JPEG q88（或 PNG >260 KiB 且 JPEG <60% 时转 JPEG）。拆测结论：① 编码前 BGRA→RGB 逐像素 `extend_from_slice` 约 13.6 ms，比 PNG Fast 编码本身（文本页约 8–15 ms）还贵，已改预分配分块写入约 2–3 ms，输出逐字节不变；② PNG 档位无免费午餐：Fast/Adaptive 体积降至约 1/3（文本页 656→221 KiB）但编码约 40 ms，Default/Sub 50 KiB 但约 44 ms（照片页 Default 档编码 520–690 ms 不可用），现行 Fast/Sub 仍是编码延迟最优；③ JPEG 编码是照片路径主成本（q88 约 75 ms、439 KiB，PSNR 31.9 dB；q82 省约 40% 体积与约 8 ms 但扫描文字页白底伪影 MAE 0.70→1.03，未降档）；④ **WebP 无损（`image` 已启用 webp feature，零新依赖）对文本/工程图页体积小一个数量级**（文本页 656→44 KiB、工程图 234→16 KiB），编码仅约 10 ms 且逐像素无损、细字零伪影，代价是代理口径解码约 13.8/10.5 ms（纯 Rust 解码器，WebView2 原生 libwebp 未实测）且需改 worker 协议 mime 白名单与资产 content-type，属换格式决策未擅自落地。推荐档位（待用户批准后另行实施）：非照片页 WebP 无损、照片页维持 JPEG q88、lossless/区域复制维持 PNG；实机验证阈值：WebView2 下 WebP 解码+上屏不慢于 PNG 超过约 5 ms/页、翻页与缩放无闪烁、打印与区域复制路径不受影响。JPEG 编码器换 mozjpeg 类实现需新依赖，未申请。PDF crate 86 项、clippy/fmt、架构/i18n 通过。人工 QA 精简为 2 项。 | QA-02 |

<a id="epub"></a>
## 8. EPUB

已有书内搜索、CFI v2、印刷页与进度、系统字体、分栏、RTL、竖排、漫画对页和基础无障碍。历史切片写着「完成」的功能，细项有疑问时先复核，再只补缺口。

**EPUB-01 / EPUB-04 当前章节错位修复 · 自测通过，待人工 QA**。底栏改用目录标题，按阅读位置同步页眉、目录高亮与读屏提示，避免封面、前言和附录造成章号偏移。连滚切换已预加载章节时同步元数据，统一内外层坐标，修复旧章节卸载后重复跳回原处。前端全量 121 文件、1091 项通过，含同文件多章、分页与竖排、连滚往返和长标题；IPC 一致性、类型检查、架构与国际化检查通过。无新增依赖，未实测安装包、内存与 WebView2 真实书籍。

| 编号 | 优先级 / 规模 | 状态 | 任务与验收要点 | 前置 |
| --- | --- | --- | --- | --- |
| EPUB-01 | P1 / 中 | 自测通过，待人工 QA | **全书进度条拖动快跳**。`resolveLinearBookRatio` 与 `computeLinearBookProgress` 精确互逆（跳过非线性章节，空书/单章/极端权重/非有限值有自动化证据）；底部 `epub-progress-slider` 拖动只预览百分比、松手提交跳转并只记一条返回历史，Esc/指针取消放弃跳转，键盘调整即时提交且长按合并历史；分页模式章内比例与落页映射对齐，`aria-valuetext` 随预览更新，七语齐全。真实 WebView2 拖动手感待实机复测。 | — |
| EPUB-02 | P1 / 中 | 自测通过，待人工 QA | **自动滚屏阅读**。2026-12-20 经用户审批完成验收补强与最小修复：自动滚屏抽为 `useEpubAutoScroll`，横排滚动模式 `1×–5×` 调速（24–120 px/s，亚像素累积防 1× 停滞），速度经 `epub_autoscroll_prefs` 全局偏好持久化（引擎注册表登记）；人工滚轮/帧内滚轮/指针/按键、切章（单章模式）、切文档、章末/书末、窗口失焦/隐藏立即停，自身控件与纯修饰键不误停（键盘 Space 可暂停）；连滚模式（EPUB-04）开放入口且跨章不停、书末停；分页/竖排/固定版式不显示入口。经用户确认，主动启动的自动滚屏独立于系统动画偏好，`prefers-reduced-motion` 不再阻止启动或中途打断，翻页动画仍尊重系统设置。`epubAutoScroll.test.tsx` 15 项通过，模拟关闭动画时 `5×` 一秒滚动约 120 px，手动暂停后保持静止；前端全量 1092 项、IPC 一致性、类型检查、架构与国际化检查通过。待 Windows/WebView2 实机手感复测。 | EPUB-01 |
| EPUB-03 | P1 / 大 | 设计已提议（ADR-020），暂时跳过 | **本地语音朗读（原 H 的剩余部分）**。已起草 [ADR-020](adr/020-epub-local-tts-and-pptx-presenter.md)（仅限本地语音引擎、零正文外发、无本地声音明确降级与切标签即停），待用户审阅确认。2026-12-20 用户决定暂时跳过，未验收，后续再排。 | EPUB-01 |
| EPUB-04 | P1 / 大 | 自测通过，待人工 QA | **跨章节连续滚动**。已按 [ADR-018](adr/018-cross-format-navigation-and-large-content.md) 实现 `epubContinuousWindow.ts` 与 `EpubContinuousStage.tsx` 并在 `EpubViewer.tsx` 滚动模式接入切换开关（最多同时挂载 3 个隔离 sandbox `iframe`，离窗释放正文并取消请求，实测占位高度防跳位，七语齐全）。2026-12-20 验收补强：显式定位意图（开启/恢复/TOC/搜索/进度/历史跳章落点）、全序列滚动判定与位置回報（进度/CFI/持久化同步、被动跨章不重载）、线性序列跳过非线性章、竖排/固定/混合版式守卫、开关按书持久化、出版方 CSS 与阅读器样式、高度实测与占位修正、加载失败重试。真实 WebView2 滚动手感与跳位待实机。 | EPUB-01、PERF-01 |
| EPUB-05 | P2 / 大 | 自测通过，待人工 QA | **SMIL 媒体叠加**。2026-12-20 经用户审批完成评估与有界最小实现（前置 EPUB-03 本地朗读仍暂时跳过，未复活、不做 TTS，只用书内音轨；PDF-06 的 WebP 切换未批准未做）。评估结论：现有依赖足够——OPF `media-overlay` 声明探测（悬空引用不点亮徽标）、`media:active-class`/`playback-active-class` 清洗为单 class token；新增 `smil.rs` 有界解析 par/seq/text/audio 与 clipBegin/clipEnd（全时钟格式）、`epub:type` escapable 记录，外部引用（任意 scheme/协议相对/`data:`）一律丢弃只许包内，实体文档拒绝，SMIL 单文件 8 MiB、全书 5 万段、深度 64 上限防洪水。时间轴经惰性 action `epub.get_media_overlay` 首次播放才解析并会话缓存，缺失/损坏 SMIL 与缺失音频降级跳过不阻断阅读。前端 `<audio>` 经 `omniview-epub` 协议流式播放（外壳已有 Range 切片；mp3/m4a/ogg mime 已映射，WebView2 可播性待实机），同文件连续 clip 无缝续播，时间轴驱动 `-epub-media-overlay-active` + 出版方 active-class + 阅读器高亮类、跨章跳转、上一段/下一段/暂停/0.75–2× 倍速，pagebreak 段默认跳过（其余 escapable 简化为照常播放）；与自动滚屏互斥、播放时退出连滚、切章手动导航/失焦/隐藏即暂停。残余：大音频条目的有界 Range 流式切片与分页模式 SMIL 高亮跟随已由 `EPUB-09` 及本轮审计修复落地（见 `EPUB-09`；deflate 无随机访问故前缀仍需流式解压但不驻留整条）；真实有声书（Adobe/Apple Books 导出、多音轨、加密字体混淆）覆盖未验证。EPUB crate 90 项（新增 SMIL 5 + session 1）、前端 EPUB 相关集 119 项（新增 hook 5）、typecheck、clippy/fmt、IPC 生成器、架构/i18n 通过。人工 QA 精简为 2 项。 | EPUB-03 |
| EPUB-06 | P2 / 中 | 自测通过，待人工 QA | **排版细项与辅助阅读**。2026-12-20 经用户审批完成复核与最小修复。复核发现字距/词距/首行缩进无设置、行高/边距仅三档循环、滚动与连滚模式左右边距固定不跟随边距设置、脚注弹窗行高固定且不跟字体/对齐/字重/段距、固定版式下排版控件显示但不生效、持久化行高未钳制。已修复：字距（0/+0.03/+0.06em）、词距（0/+0.08/+0.16em）、首行缩进（原样/无/2em）三档设置（代码/数学不受字词距影响，七语）；行高 1.3–2.4 步进 0.05、边距 12–96px 步进 4px 连续调节（旧三档 marginLevel 自动迁移、伪造值钳制吸附，调节纳入重排锚点不丢位置）；滚动/连滚/分屏四边边距统一跟随；主舞台/连滚/分屏/脚注共用 `epubReaderTextAttrs` 一致性，脚注字号按正文 0.82 比例（12–18px）且行高/字体/对齐/字重/段距/字词距/缩进跟随正文；固定版式隐藏流式排版控件（仅保留对开与样式模式），竖排设置无害生效。未实现并记录：页眉页脚无此功能（底部进度条/章节指示替代）；色温/亮度无独立调节，由 light/paper/sepia/dark 主题承担，普通图片不被染色（仅公式图在纸色/深色下混合）；字体导入无用户导入入口，仅系统字体白名单探测（Canvas 宽度比对、名称字符白名单）与书内 `@font-face`（家族名前缀防冒充、src 只许包内、帧 CSP `font-src` 仅本书协议与 data:、无脚本），不读任意本地路径。新增 `epubTypography.test.tsx` 5 项，EPUB 相关集 141 项、typecheck、架构/i18n 通过。真实 WebView2 排版手感待实机。人工 QA 精简为 2 项。 | — |
| EPUB-07 | P2 / 中 | 自测通过，待人工 QA | **书内搜索深化**。2026-12-20 经用户审批完成复核与最小修复。复核发现：全书搜索单次 IPC 扫完整本才出结果、无进度；大小写不敏感仅折全角 ASCII，平/片假名、半角假名、变音符号不折叠；图片 alt/title 不入索引；长结果列表无方向键导航、活动项不自动滚动可见；活动命中超高亮上限/跨块/alt 时静默不定位。已修复：引擎新增脊柱区间 `spine_start/spine_end`，前端按 16 章分片渐进搜索（首批结果先到、搜索栏显示已扫/总章数进度、首批即跳首命中、片间可取消，总数/截断/取消与已有 CJK 行为保留，截断时继续计数保总数精确）；大小写不敏感折叠扩展为平/片假名等价、半角假名（含浊点组合）、拉丁变音符号剥离（预组合与组合形、ß→ss、æ→ae，小假名仍区分），Rust 引擎与前端高亮同口径镜像保 occurrence 对齐，区分大小写与正则不折叠；图片 alt（无 alt 时 title，实体解码、512 字上限、隐藏图片除外）入搜索索引并映射到图片位置（渲染偏移/CFI 不移位，前端高亮锚定图片元素、DOM 回退 occurrence 仍对齐）；结果列表方向键/Home/End 导航、活动项自动滚动可见、批量渲染保留；活动命中未高亮时回退块+字符偏移定位。新增 Rust 测试 3 项（折叠、alt 索引与偏移、600 命中逐个 occurrence/偏移精确与分片合计）、前端测试 3 项（折叠高亮、alt 对齐、渐进分片进度）并更新调用断言；EPUB crate 93 项、前端 EPUB 相关集 172 项、typecheck、clippy、fmt、架构/i18n 通过。真实大书首批延迟、日文/法文真实样本、WebView2 高亮手感待实机。人工 QA 精简为 2 项。 | — |
| EPUB-08 | P2 / 中 | 自测通过，待人工 QA | **兼容性与无障碍补差**。2026-12-20 经用户审批完成复核与最小修复。复核确认无缺口：CJK 标点/纵中横/着重号出版社样式经清洗白名单保留（`text-combine-upright`、`-webkit-text-combine`、`text-emphasis*`、`-epub-text-emphasis`、`text-spacing-trim`、`hanging-punctuation`、`punctuation-trim`、`line-break: strict`、`word-break: keep-all`、`text-autospace` 合成样本逐项审核，危险值仍拦截，清洗与书籍 CSP 未放宽）；固定版式 viewport 尺寸（含 SVG/图片回退）、`rendition:layout/spread`、RTL 页序与对开配对已有实现；地标（nav landmarks + OPF guide 回退）已呈现可跳转。复核发现真实缺口并修复：图表目录 nav `loi`/`lot`（及 EPUB 2 NCX `navList class=loi/lot`）未解析、侧栏不可达，现解析并在目录侧栏新增可折叠插图/表格目录区跳转（七语）；丛书（`belongs-to-collection` + `group-position`）、贡献者（`dc:contributor` + `opf:role`/refines role）、无障碍元数据（`schema:accessMode/accessModeSufficient/accessibilityFeature/accessibilityHazard/accessibilitySummary`、`dcterms:conformsTo`）未解析呈现，现解析（列表/长度有界防伪造元数据）并在书籍属性面板呈现（七语）；`rendition:orientation` 未解析，现解析并暴露，横向固定版式在无保存偏好时默认开启对开（`spread=none/portrait` 除外，不覆盖用户偏好）。新增 Rust 测试 1 项（全元数据+loi/lot+orientation 合成包、NCX navList 回退）、CSS 白名单样本扩充、前端 `epubMetadata.test.tsx` 2 项；EPUB crate 94 项、前端相关集 113+4 项、typecheck、clippy（epub 全目标 + wiring ipc-contract）、fmt、IPC 生成器同步、架构/i18n 通过。真实日文竖排/固定版式/无障碍标注样本与 WebView2 标点挤压观感待实机。人工 QA 精简为 2 项。 | — |
| EPUB-09 | P2 / 中 | 自测通过，待人工 QA | **大书与超大章节性能**。2026-12-20 经用户审批完成复核与最小修复。复核确认有界：章节缓存 6 项/8 MiB、字体解混淆缓存 16 项/16 MiB、条目 LRU 16 MiB（单条 >8 MiB 不缓存）、前端章节缓存 6 项/8M 字符，超限只服务不保留；章节单飞门与取消检查点（等待/读取/处理后/入缓存前）、关书取消已注册令牌、连滚模式 3 章窗口带真取消；脚注解析文档 WeakMap 随章节对象存活；滚动保存 600 ms 防抖+卸载刷盘；重排锚点只查单块。合成测量（本机 Linux release，确定性样本不入库，`examples/epub_large_book_bench.rs`）：1500 章 EPUB 3 打开+book_info 中位 5.1 ms；混合版式 EPUB 2（流式+固定）约 3.4 MiB 超大章（2 万段）冷处理 151 ms、缓存命中 6.0 ms（含正文克隆）；GBK 声明章（8000 段）冷处理 36 ms；IDPF/Adobe 解混淆 4 MiB 字体 2.7/1.3 µs（成本在整字体拷贝不在异或）。复核发现真实缺口并修复：①媒体 Range 此前每次全量解压整条目再切片（32 MiB 条目 64 KiB 切片中位 55 ms 且整条目驻留），现新增有界 Range 路径（core `ByteRangeSpec`/`AssetProvider::read_asset_range` 默认不支持回退、引擎/协议分发、archive 流式切片只解压到切片末尾且只保留切片、逐块取消、小条目走全量入缓存、混淆字体与章节部件回退全量、不可满足返回总数出 416），同口径切片中位 0.03 ms（头部）/2.9 ms（中部）/5.8 ms（尾部），deflate 无随机访问故前缀仍需解压但不保留；②相邻章预取不看体积且不可取消（超缓存章预取必被丢弃仍与可见章争抢），现超 8 MiB 原始章不预取、预取与固定版式伙伴页带 requestId+AbortSignal 真取消、主加载被取代时中止 body/CSS 协议抓取、悬停交叉引用不为超大未缓存章整章处理（点击仍按用户意图加载）；③对比度修正先全章收集匹配节点再截断 3000 且逐节点重复向上查背景色，现 TreeWalker 早停收集+背景亮度按遍记忆，视觉行为不变。新增 Rust 测试 3 项（range 边界/大条目流式切片不缓存且只计数一次/取消/小条目入缓存、媒体切片、混淆字体回退）、协议 spec 解析测试 1 项（桌面壳本机缺 gdk-3.0 未编译验证）、前端测试 4 项（预取门、对比度上限/选择一致/恢复）；EPUB crate 97 项、core 28 项、engine 45 项、前端相关集 63+5 项、typecheck、clippy（core/engine/epub 全目标）、fmt、架构/i18n 通过。残余：顺序媒体分片 Range 仍逐次解压前缀（未加 64 MiB 大条目驻留缓存，避免多标签内存放大）；章节处理本身无取消检查点（单章数 MB 约百毫秒级，取消在处理后生效且不入缓存不回写）；真实大书/有声书样本与 WebView2 媒体拖动、切章手感待实机。人工 QA 精简为 2 项。 | PERF-01 |

<a id="office"></a>
## 9. Office · 已恢复正常排期

原 R2-B1/B2 已交付。**原 B3 及之后的表格、文档、演示工作全部解除挂起**，继续使用轻量只读预览。下表区分查看器本身的增强和需要另行批准的高保真方案评估。

### 9.1 XLSX / XLSM / XLSB / XLS / ODS

| 编号 | 优先级 / 规模 | 状态 | 任务与验收要点 | 前置 |
| --- | --- | --- | --- | --- |
| XLS-01 | P1 / 中 | 已完成（用户验收通过） | **整本工作簿跨表查找与跳转（原 R2-B3）**。默认当前表，可选全部可见表；结果含表名、地址、显示值。按原表及物理单元格定位，绑定发起会话与内容版本；切表导航保留结果，换源后旧命中失效。点击或 `F3` / `Shift+F3` 跨表跳转。复用 `office.search_sheet` 逐表串行渐进查找（500 条上限）、部分失败与失效状态、7 语种文案（零新增依赖/零新命令）。2026-12-20 验收审计修复：隐藏表判定扩展到 ODS/XLS/XLSB（calamine 可见性，OOXML 为回退）；缓存表搜索前核对已接管来源版本，受阻理由透传；错误值显示修正（如 `#DIV/0!`）、命中预览截断 512 字符、截断计数契约与集成测试字段修正；前端全局 Esc 取消在途搜索、改词立即失效旧结果、跨表跳转失败回滚原表原位置、同表跳转滚动同步、隐藏行列命中保留原位置并提示、状态探针发现外部变更即失效旧命中、受阻理由区分提示、达 500 且仍有未扫表时总数按“至少”呈现、全部表失败与无可见表不再假报无结果。冷表取消边界：XLSX/XLSM/XLSB 流式扫描每 1024 格检查，冷表元数据加载与 XLS/ODS 密集解析无中途检查点，取消在调用返回后生效，搜索持工作簿锁期间同文档操作排队；XLSX 取消实测见[联合复验](#a1-a2-recheck)。 | — |
| XLS-02 | P0 / 大 | 已接入视图，待验收 | **大工作簿渐进读取与行坐标模型**。已验收 [ADR-015](adr/015-spreadsheet-coordinate-model-and-sort-filter.md)，实现 `view_transform.rs` 与 `spreadsheetViewTransform.ts` 并接入 `SpreadsheetCanvasView.tsx` 的 `visRows` 投影（冻结首行、隐藏行、`physical_row ↔ view_row`）；待实机大数据量压测与冷表服务端投影增强。2026-12-20 用户决定暂时跳过本项，未验收，后续再排。 | XLS-01 |
| XLS-03 | P1 / 大 | 已接入视图，待验收 | **按列排序与自动筛选**。已在 `SpreadsheetCanvasView.tsx` 接入升序/降序、当前列包含筛选、可见行数提示、跨行合并单元格防撕裂提示与一键恢复原序（不改原文件、不重算公式、七语词典齐全）；待实机复测。 在完整工作表上计算行映射，按显示顺序复制、统计，按原行号查找和恢复位置。排序键每行预处理一次。2026-12-19 本机 `rustc -O` 混合 10 万行、5 轮升序对照，含键准备的中位数 210.29 → 17.27 ms，按原比较器校验顺序。仅测排序算法，未计工作簿读取、IPC 和绘制。2026-12-20 用户决定暂时跳过本项，未验收，后续再排。 | XLS-02 |
| XLS-04 | P1 / 中 | 待验收 | **打印当前工作表**。已新增 `SheetPrintModal.tsx` 并在 `SpreadsheetCanvasView.tsx` 接入入口（支持当前表/所选区域、重复首行表头、网格线开关、500 行 × 32 列硬边界提示，复用 `readerPrint.ts`，七语齐全），待实机复测。2026-12-20 用户决定暂时跳过本项，未验收，后续再排。 | XLS-03 |
| XLS-05 | P2 / 中 | 待验证 | **大表深化回归**。十万行和更大稀疏表、公式位于表尾/每行/无公式、乱序与重复坐标；对照首窗、尾窗、切表和峰值，避免把打开等待挪到首次操作。2026-12-20 用户决定暂时跳过本项，未验收，后续再排。 | XLS-02 |

**XLS-01 实机复验要点**：在 `workbook_sample.xlsx` 的 `Summary` 查 `ColdStartMs`，当前表应为 0 处，整簿应可到 `Metrics!A2`；隐藏表不被搜；`F3`/`Shift+F3` 跨表跳转、改词/Esc 取消、截断“至少”计数、部分失败与受阻（删除/锁/权限）提示分别核对；冷表加载中取消的真实延迟（尤其 XLS/ODS）必须实测。自动化证据已覆盖上述语义的 mock/合成样本层，样本端到端与大工作簿性能（首命中/完成时间、RSS、500 项列表帧时）未在 Linux 验证。

### 9.2 DOCX 与 Office 兼容

| 编号 | 优先级 / 规模 | 状态 | 任务与验收要点 | 前置 |
| --- | --- | --- | --- | --- |
| DOC-01 | P0 / 大 | 自测通过，待人工 QA | **DOCX 单次解析、分块挂载**。已接通 `office.docx_blocks` / `office.docx_render_chunk` IPC、契约类型、`officeClient` 与 `DocxChunkedView.tsx`，并接入 `DocxReaderView.tsx`（多块文档自动分块懒挂载与目录跳块，单块小文档及兜底保留直读路径）；已通过单测与布局守卫，待实机复测。 分块复用正文索引，保留页眉、页脚和脚注。查找或打印会加载完整清洗正文。 修复已挂载块内目标段落变化时未重新定位。Office Rust 56 项、桌面相关 70 项通过。 | MD-01 的定位约定 |
| DOC-02 | P1 / 中 | 待开发 | **批注和修订只读展示**。从当前复杂元素提示深入原段落，作者、范围与插入/删除可辨识；搜索、复制和打印采用明确的展示口径。2026-12-20 用户决定暂时跳过本项，未验收，后续再排。 | DOC-01 |
| DOC-03 | P1 / 中 | 待评估 | **局部降级与高保真预览边界**。将复杂对象提示关联到具体位置；以浮动文本框、SmartArt、旧 `.doc`/`.ppt` 样本核对降级和默认软件回退。仅评估按需只读路径，不将重型引擎打入核心。2026-12-20 用户决定暂时跳过本项，未验收，后续再排。 | DOC-01 |

### 9.3 PPTX

| 编号 | 优先级 / 规模 | 状态 | 任务与验收要点 | 前置 |
| --- | --- | --- | --- | --- |
| PPT-01 | P1 / 中 | 待验收 | **标题扫描移出首屏**。已改为 `PptxDoc::open()` 仅扫描第 1 页前缀（保留零解压中央目录复杂元素检测），其余页面经新增 `office.scan_pptx_titles`（`CancelToken` + 256 KB/页、8 MB 总量上限）在首屏呈现后异步分批补齐；搜索命中在扫描前可即时回退提取标题，双缓冲不变。已更新 IPC 契约并补单测，待实机复测。2026-12-20 用户决定暂时跳过本项，未验收，后续再排。 | — |
| PPT-02 | P1 / 中 | 待验收 | **缩略图导航与网格总览**。已新增 `PptxOverviewModal.tsx` 并在 `PptxStageView.tsx` 接入入口（响应式网格、标题筛选、键盘方向键/Enter/Esc 导航与当前页高亮，七语齐全），待实机复测。2026-12-20 用户决定暂时跳过本项，未验收，后续再排。 | PPT-01 |
| PPT-03 | P1 / 小 | 自测通过，待人工 QA | **演示黑屏、白屏、激光笔**。已在 `PptxStageView.tsx` 演示态支持 `B`/`W` 黑白屏、`L` 激光笔跟随与 HUD 按钮；`Esc` 逐层退出并彻底清除遮罩与指示。2026-12-20 补演示重入、按钮切换和空格先解除遮罩再翻页，B2 与 Office 相关 34 项通过。 | KEY-01 |
| PPT-04 | P2 / 大 | 设计已提议（ADR-020） | **演示者视图**。已起草 [ADR-020](adr/020-epub-local-tts-and-pptx-presenter.md)（复用 `ADR-016` 双窗、仅轻量事件同步页码/黑白屏/激光笔、备注不泄露至放映窗），待用户审阅确认。2026-12-20 用户决定暂时跳过本项，未验收，后续再排。 | WS-03、PPT-01 |
| PPT-05 | P2 / 中 | 待验收 | **讲义打印**。已新增 `PptxHandoutPrintModal.tsx` 并在 `PptxStageView.tsx` 接入入口（支持 2/4/6 张/页、备注开关、60 页上限提示，复用 `readerPrint.ts`，七语齐全），待实机复测。2026-12-20 用户决定暂时跳过本项，未验收，后续再排。 | PPT-02 |
| PPT-06 | P2 / 小 | 待验证 | **长演示稿回归**。核对大媒体、备注、页内高亮、连续切页和演示退出；低成本验证当前页优先、预取有界。2026-12-20 用户决定暂时跳过本项，未验收，后续再排。 | PPT-02、PPT-03 |

<a id="quality"></a>
## 10. 启动、性能、截图与质量

| 编号 | 优先级 / 规模 | 状态 | 任务与验收要点 | 前置 |
| --- | --- | --- | --- | --- |
| BOOT-03 | P0 / 中 | 保留现状，暂停优化 | **原生文件选择框响应慢**。已撤回轻量选择框，`Ctrl+O`、首页、顶栏、菜单和重试恢复为直接打开系统选择框并保留防重复弹框。本机首开约 200 ms，未达 150 ms 目标，见[定位与验收](#boot-03)。 | [BOOT-01](#boot-01) |
| BOOT-02 | P0 / 大 | 功能自测通过，启动仍未稳定达标，待人工 QA | **统一启动首页**。2026-12-20 移除 Win32 简版首页及 `home_paste`，启动统一进入无边框 React 主窗口。2026-12-21 用户确认应用侧方案 C：首屏拆包、主副窗复用语言和主题、减少启动 IPC。首屏静态 JS 减少 16.58%。见[分段与实测](#boot-02)和[本次配对复测](#rc-opt08)。 | [BOOT-01](#boot-01) |
| PERF-02 | P1 / 小 | 自测通过，待人工 QA | **文本查看器按阅读模式分包**（2026-12-25，ADR-010 01/15）。生产构建最大 JS 分块 `TextViewer` 从 550.77 降至 437.69 kB（gzip 156.60 → 124.43 kB），默认 500 kB 警告消失。Vite 清单确认 Markdown 阅读器（49.76 kB）和 JSON 树（64.40 kB）均为独立动态入口，不在普通文本的静态依赖链上。类型检查、架构/i18n 检查和 6 个前端测试文件 112 项通过。此处测量的是 JS 分块；未重测安装包、首开耗时或 RSS。 | — |
| PERF-01 | P0 / 中 | 自测通过，待人工 QA | **统一任务与内存预算深化**。已按 [ADR-012](adr/012-visible-session-budget-and-view-identity.md) 在 `omniview-engine` 实现 `SessionDemand` / `apply_session_demand`（不接收布局树，保护全部 `visible_doc_ids` 免受 `BackgroundDoc`/`Moderate` 回收并仅取消离开可见集合的 `Prefetch`）；`doc_set_active` 保持单栏兼容。桌面只经 `window_update_demand` 提交跨窗并集，切换焦点时重新计算，关窗后忽略迟到需求。 2026-12-20 补测切焦保留预取、不可见取消、重复及已关闭会话过滤。core、engine、desktop 库测试 160 通过，4 忽略，格式与引擎 Clippy 通过。 | WS-01 |
| QA-01 | P0 / 中 | 用户免测放行 | **真实 WebView2 端到端验证**。2026-12-19 已重建 Release（NSIS **8.47 MiB** / LZMA **8.26 MB** < 15 MB），冷启动红线 P50 **33.18 ms** / 主进程空载 **19.41 MiB**（0 WebView2 进程）；`reader_bench.py`（smoke, 3 runs, pdfium=True）跨格式切换 P50 **10.22 ms**、`peak_rss` **306.33 MB**。L1–L5、Office B1/B2、IPC 实机与 CDP DOM 交互未补测，按用户决定暂缓，不阻塞 QA-02。 | 可运行 QA 构建 |
| QA-02 | P0 / 中 | 本轮待验收，长测暂缓 | **PDF 渲染与资源占用**。2026-12-19 Release 已用 500 页扫描(24MP)/矢量/旋转/CropBox 混合样本 `mixed_500p.pdf` 实测进程树：`pdf_worker` 稳态 **18.0 MiB**（私有 **5.3 MiB**、峰值 **46.5 MiB**）、`main` **32.1 MiB**、`renderer` **94.6 MiB**、`gpu` **81.6 MiB**、整树稳态 **389.7 / 峰值 446.8 MiB**。[本轮非提权 WebView2 实测](#qa-02)覆盖总览、快滑取消、跳页高清与关闭回收。 | QA-01 |
| QA-03 | P1 / 小 | 自测通过（测试稳定性） | **测试稳定性与清理**。已定位并解耦 `PdfWorkerConfig::handshake_timeout`（假 worker 冷启动 Python 握手不再被 250ms 请求超时夹紧至 1s），为临时假 worker 脚本补齐 `Drop` 自动清理，并修复 `officeViewer.test.tsx:607` 的 60ms PPTX 预取竞态；缺 PDFium/样本仍可见且未放宽任何超时断言。2026-12-20 [FILE-02](#a1-a2-recheck) 改用受控复查响应，分别断言刷新后清除旧提示、复查后无变化或重新提示不确定。监控 13 项连续三轮通过，Office 28 项、PDF worker 19 项及类型检查通过。 | — |
| QA-04 | P1 / 中 | 自测通过，待人工 QA | **截图、贴图与托盘实机**。2026-12-20 代码级复核（本机 Linux，非 Windows 实机）：预算静态核对——冻结帧 20M 像素（超限退回光标屏）、贴图缩放 ≤16M 像素/5 倍、滚动拼接 ≤40M 像素/32,768 行、预览 ≤1024×4096；负坐标/多屏坐标换算（`choose_scope`、遮罩放置重试、`nudged_position` 夹紧、前端 origin 平移）与拼接时序（850 ms 一格、两次无位移停、300 ms 沉降）均有纯函数/合成测试覆盖；托盘退出经 `release_shell_resources` 释放热键、滚动捕获、贴图与遮罩，2 s 看门狗兜底。最小修复：UI 回传位图（复制/贴图）与 `compose_pin` 此前仅有 16,384 边长上限、16384×16384 可达约 1 GiB 分配，现按冻结帧 20M 像素预算拒绝；遮罩启动中（窗口已建未显示）重复按热键此前会二次全量捕获并替换待处理帧，现直接返回。残余：单屏本身超 20M 像素（如 8K）仍整屏捕获、峰值随帧约四倍放大，未做拒绝或降采样；贴图数量无上限、每张驻留原图（缩放中间缓冲为 f32，极端宽高比下峰值数百 MB 量级）；遮罩关闭后焦点归还靠系统行为、无显式恢复。**未验证（须 Windows 实机）**：100%/150% 多屏、负坐标副屏、选区像素、标注、滚动接缝、焦点和托盘退出；热键到遮罩 10 次目标 ≤400 ms、贴图 ≤150 ms，记录峰值和每张贴图增量。桌面壳本机缺 `gdk-3.0` 未编译验证。 | QA-01 |
| QA-05 | P1 / 中 | 自测通过，待人工 QA | **桌面兼容复核**。2026-12-20 代码级复核（本机 Linux，非实机）：七语词典各 1390 key 完整、ICU 语法全过，修韩语 `'{action}'` 引号占位符不替换并让检查脚本识别 ICU 引号；逻辑属性纪律近乎无残留、dir 管线完整（现行七语全 LTR），方向字形补 RTL 镜像；Esc 五级分层与 Tab 序无缺口，补 4 个 `aria-modal` 对话框焦点陷阱、全局 `:focus-visible` 焦点环、hover-only 按钮键盘可见、分隔条键盘调宽，自定义快捷键不得再遮蔽固定键（Ctrl+F/P/G/B/D、F2/F5、截图默认键）；粗指针共享控件放大至 36px。平台分支：非 Windows 安全存储改 fail-closed 不再明文落盘（Keychain/libsecret 后端未做，存入将明确报错）、macOS `RunEvent::Opened` 文件关联打开不再丢弃、插件下载非 Windows 用 `curl`、资产源判定不再把 mac/Linux dev server 误判 Windows、locale 字体栈补 system-ui/Apple/Noto CJK、设置页非 Windows 明确禁用 Explorer 预览并报告全局热键不支持。高对比度补 forced-colors 命中/选中/焦点规则；JS 平滑滚动与动画图尊重 `prefers-reduced-motion`；字形按钮补 label、切换钮补 `aria-pressed`、搜索计数改 live region。残余：打包层仍 Windows-only（NSIS/pdfium.dll/fetch/CI），mac/Linux 不可出包；截图/托盘/打印/窗口装饰的非 Windows 降级仍粗糙；Office 搜索高亮无 CSS Highlight 回退、PDF 无捏合缩放、表格/直方图拖拽 mouse-only、树/表格行与命令面板 ARIA 语义未补全。**未验证（须实机）**：Windows 10/11 与 WebView2 版本、讲述人真实朗读、高对比度真实呈现、macOS/Linux WebKit 滚动/焦点/字体/iframe/打印。桌面壳本机缺 `gdk-3.0` 未编译验证。 | — |
| QA-06 | P0 / 中 | 自测通过，待人工 QA | **跨格式回归与发布体积**。2026-12-20 本机 Linux 回归（非 Windows 实机）：Rust 工作区（除桌面壳）721 通过/17 忽略；前端全量 966 通过，失败 21 项经复跑归因——4 项为 QA-05 平台判定变更暴露的测试可移植性（epubClient/epubFrame 期望 Windows `*.localhost` 形态，已按既有模式 stub Windows UA 修复并复跑通过）、17 项为 IPC 契约需 cargo 在 PATH/桌面桥缺 `gdk-3.0`/无 `pdfium.dll`，带 PATH 复跑后仅剩 7 项 PDFium 缺失基线失败，桌面契约 3 文件仍因 `gdk-3.0` 未验。`reader_bench.py` smoke 档 3 轮（release，合成样本，PDF 因无 PDFium 跳过）：跨格式切换 P50 4.21 ms、文本打开 0.94/搜索首批 20.09/取消 20.09 ms、EPUB 打开 0.98/章 0.49/搜索 0.25 ms、DOCX 打开 0.98、PPTX 打开 0.92、XLSX 打开 1.79 ms；与 Windows bench 基线（`win-x64-engine-baseline.json`，100 MB 文本/十万行 XLSX/500 页 PDF）样本与机器均不同，不可直接判达标/回归，仅同名小样本指标无数量级异常。代码级检查：PDFium 随包链完整（fetch 固定版本+SHA、tauri resources、host 资源目录候选、plugin-host 哈希校验发现、关于页实时探测）；托盘 feature 与关窗到托盘/退出释放在位；离线权益 Ed25519 本地校验+14 天宽限、无网络依赖路径；隐私为白名单脱敏日志（5 MB/7 天）且无遥测 SDK；赞助位 `payload_ready=false` 恒折叠不占位。真实缺口修复：安装包文件关联漏登记 PSD/PSB、全部 RAW 扩展名与 `jsonl`/`ndjson`，已补齐并加架构守卫（RAW 清单从引擎源码解析防漂移）与 Python 回归测试。体积口径（非安装包）：前端 dist 2,287,287 B（28 文件）、Linux release `libomniview_ffi.so` 11,974,904 B（引擎+五类查看器，不含 Tauri 壳/前端/PDFium）；历史 Windows NSIS 8.47–8.65 MiB 为压缩口径，趋势无失控迹象，但 `<15 MB` 红线只能 Windows 发布构建+`check_fitness.py` 验证。**未验证（须实机）**：Windows 安装包体积与随包 PDFium、双击关联打开、五类大样本峰值与恢复手感、托盘与断网行为，见人工清单。 | QA-05 |
| QA-07 | P0 / 小 | 待验证 | **阶段验收**。按下方硬指标复测，逐项确认本表已验收或用户明确裁定不纳入；列出未达标项及取舍。未验证不能写通过；由用户确认本阶段完成。 | QA-06、BOOT-02、BOOT-03、QA-02、QA-04 |
| TXT-06 | P2 / 小 | 已完成（用户验收通过） | **关闭标签时的未捕获 Promise 拒绝**。真实 WebView2 E2E 复现 `Uncaught (in promise)`，载荷 `code=INTERNAL_ERROR, detail="unknown doc_id {id}", recoverable=false`。两处迟到调用已收敛：① `TextViewer.tsx` 的 `initDoc()` 对 `textGetInfo`/首次 `textReadViewport` 在关闭后的拒绝补捕获（源码栈实证）；② `readingProgress.ts` 的 `carryReadingProgress()` 吞掉 `docSaveReadingState` 的非致命迟到，真实写失败仍重抛保持重试；共用 `closedDocumentError.ts` 判定。新增 `readingProgress.test.ts` 2 项、`textViewer.test.tsx` 1 项回归。前端 108 文件 979 项通过；真实 WebView2 简单路径 10 次、工作区路径 15 次 `Runtime.exceptionThrown` 均 0。 | TXT-03 |

<a id="bookmark-audit"></a>
### 跨格式书签专项（2026-12-23，原始复现；修复进度见[书签能力样板](#bookmark-pilot)）

基线 `1831f37`。Windows 无头浏览器、隔离样本、真实 Rust 引擎和 SQLite；同时核对 UI 条目和 `doc_list_bookmarks`，区分持久化误删和仅显示消失。未操作用户文件，未修改运行时代码。ADR-010 07/08/09/10：书签仍归文档，使用当前视图解释原文位置，工作区负责焦点归属。

| 编号 | 复现与实测 | 建议修复后的验收点 |
| --- | --- | --- |
| BM-01 · P0 错删 | 分别打开 TXT 散文、JSON 树、CSV/TSV 表格、INI 配置、XML 树、`.gitignore` 规则视图，点两个不同的非首行段落、节点或单元格，各按 `F2`。7 种样本均为：第一次持久化到源码第 1 行（`line_hint=0`），第二次列表 **1 → 0**，引擎回读也为 **0**。重新添加再点书签，7 种都退回源码。[统一按键与回跳入口](../apps/desktop/src/components/TextViewer.tsx)会使用隐藏源码视口。 | 按当前视图解析位置；两处标记、原处取消、点击和步进均复核；映射不可靠时不得用首行兜底。保留日志过滤书签回原文的既定行为。 |
| BM-02 · P1 迟到列表覆盖修改 | 文本、PDF、EPUB 各自延迟同一会话首次返回的真实空列表，期间添加书签并确认引擎已有 1 枚，再放行旧应答。3 类面板均从 **1 → 0**，引擎回读仍为 **1**。现有身份刷新测试并不覆盖同一身份内的读写交错。 | 旧列表不得覆盖新增，也不得恢复已删除的条目；切文档、身份刷新、重开时同时核对 UI 和持久化结果。 |
| BM-03 · P1 PDF 对照栏定位 | 同一 PDF 主栏停第 1 页，在对照栏点“下一页”显示第 2 页，并直接按 `Ctrl+D`。写入 `page_index=0`（主栏），不是操作中的第 2 页。 | 确认书签归属规则，建议按焦点栏取页，覆盖快捷键与回跳。 |
| BM-04 · P1 写失败反馈 | 在书签 IPC 边界注入 `INTERNAL_ERROR`。PDF 新增、删除和 EPUB 删除均产生未处理的 Promise 拒绝；失败的删除没有移除持久化记录。EPUB 新增失败已有可见提示。 | 失败时保留原有书签、给出可见反馈、允许重试，不产生未处理的异常。 |

**已通过的对照**：TXT/JS/LOG 源码行分别在两行添加、原处取消一枚、关闭重开并跳到剩余原文行；PDF 主栏跨页、EPUB 跨章添加和回跳、删除一枚后重开；EPUB 同章滚动也写出两个不同的 CFI 并能往返。已有 7 个测试文件按书签／跨文档删除筛选，22 项通过，含真实 IPC 重启持久化、不可跨文档删除、日志过滤和 EPUB 失效位置。图片与 Office 当前没有文档位置书签入口。上述为定向专项，非全量模式或发行包人工验收。

<a id="format-capability-review"></a>
### 架构评审 · 新格式能否复用已有阅读能力（2026-12-23）

**结论：部分满足。** 基线 `1831f37`，范围为 Phase 1 的无头引擎、存储与桌面查看器。判断标准是「增加一个使用已有能力的新视图时，只编写格式特有的解析、呈现和位置转换，不复制用户操作规则」。注册格式和保存数据已经做得到；从焦点视图取得位置、执行书签操作并在原视图回跳，尚不满足。依据 [ADR-001 双轨分发](adr/001-microkernel-decoupling-and-dual-track-dispatch.md)、[ADR-010](adr/010-long-term-architecture.md#principles) 01/03/07–10/15/16/18 及 [ADR-011 命令作用域](adr/011-shortcuts-and-command-scope.md)。本节记录评审与建议，不改变现行契约或任务授权。

| 能力 | 已能复用 | 换一种格式仍需做什么 / 主要缺口 |
| --- | --- | --- |
| 格式识别、会话与渲染器装配 | [ProviderRegistry](../crates/omniview-engine/src/engine/registry.rs) 依契约探测，[wiring](../crates/omniview-wiring/src/lib.rs) 注入内置 Provider；桌面[查看器注册表](../apps/desktop/src/viewers/registry.tsx)按 `viewer_kind` 取组件，内置组件按需加载。 | 新后缀沿用已有视图即可沿用它的行为；全新表示需要 Provider/视图注册及格式专属动作的类型接线。注册组件不等于注册行为。休眠占位仍[根据后缀猜类型](../apps/desktop/src/store/appStore.ts#L103)，不应以占位猜测授予能力。 |
| 书签存储与定位 | [引擎书签服务](../crates/omniview-engine/src/engine/bookmarks.rs)和 [StorageRepo](../crates/omniview-storage/src/repo.rs#L835)统一管理文件归属、完整锚点匹配和软删除。[位置协议](../crates/omniview-core/src/anchor.rs)允许已有坐标及 `Custom`；测试 Provider 已用自定义锚点写入并发出领域事件。 | `DocumentSession::hydrate_bookmark_previews` 只补摘要/失效标记，默认摘要为空，不代表视图能捕获或回跳。[文本](../apps/desktop/src/components/text/useTextBookmarksExport.ts)、[PDF](../apps/desktop/src/components/pdf/usePdfDocumentActions.ts)、[EPUB](../apps/desktop/src/components/epub/useEpubBookmarks.ts)各管列表与写后更新；文本还把行号用于识别书签，不能作为所有选区的通用身份。实际结果见 [BM-01～04](#bookmark-audit)。 |
| 阅读进度、恢复与导航历史 | 五类查看器都调用 [readingProgress](../apps/desktop/src/utils/readingProgress.ts)，复用提交顺序、旧写丢弃和重试；[viewerFlush](../apps/desktop/src/utils/viewerFlush.ts)统一关闭/切换入口。 | 每种视图仍需生成快照、解释锚点并恢复布局，这部分应保留。PDF、EPUB 各自维护文内导航历史；一次性回跳、记录返回历史和保存默认进度是不同意图，不能把自动恢复当成用户新跳转。 |
| 查找、缩放、打印、属性及命令入口 | [文档工具栏](../apps/desktop/src/components/ViewerDocumentBar.tsx)按已注册回调显示共用按钮；[命令面板](../apps/desktop/src/utils/commandRegistry.ts)按需取命令，可经 `viewId` 找到文档。 | 有按钮不等于有通用工作流。[文本、PDF、EPUB、Office 查找](ipc-contracts.md)的范围、批次、坐标与取消语义不同，查询与高亮由格式解释；适合复用的是取消旧查询、忽略迟到结果、命中步进和回跳。命令面板、键盘处理和[快捷键速查](../apps/desktop/src/components/ShortcutCheatsheetModal.tsx#L84)未完全同源；按 `doc_id` 找到文档不足以确定 PDF 文档内的焦点栏。 |
| 分块、缓存与资源预算 | Markdown 与 DOCX 都向 [useChunkWindow / useChunkLayout](../apps/desktop/src/hooks/useChunkWindow.ts) 提供块描述和读取函数，共用窗口、缓存和过期请求处理。 | 块如何划分、怎样渲染仍归格式。这是可照搬的分工范例，不必让所有格式采用同一种分页或搜索算法。 |

**建议的职责边界。** 文件身份（`file_id`）决定书签归属，SQLite 为权威来源；会话（`doc_id`）用于调用引擎；工作区的 `viewId`、当前模式和文档内焦点决定从哪里读取位置、向哪里跳转。一份书签可在同文件的两个视图中看到，但两个视图的滚动位置不能互相覆盖。新增同类格式沿用已有视图适配；新表示只提供局部适配：取得稳定原文位置、在当前视图揭示该位置、明确返回不可用或失效。采用已有坐标时不应修改通用 IPC、数据库或其他查看器。只有原文语义确实不同，才评估版本化的自定义坐标；自定义坐标可存不等于它已经可跳转。

**建议先用书签验证这条边界。** 优先阻断 BM-01 错删：无可靠原文位置时不写入、不切换旧书签；以文本的两种表示和 PDF 或 EPUB 这类不同坐标作首批对照。共享书签操作负责区分添加/切换/删除、列表与写入顺序、失败反馈；格式保留位置适配、摘要及必要的专属展示。工作区复用现有命令入口，按焦点能力启用；按文件归属刷新列表，按视图隔离导航。随后让其余已支持的书签入口运行同一组测试，覆盖 BM-02～04。查找/历史是否抽取公共逻辑，待其自身出现多个一致使用方并有相应回归再决定。不以此评审启动 Office/图片书签、动态 UI 插件或新原生壳。现有 [C ABI](../crates/omniview-ffi/include/omniview_ffi.h)也未导出这些通用书签命令；Rust 服务可复用，不等于其他端已经接通。

**建议的接入验收（尚未建立为门禁）。** 用一个非内置 `viewer_kind` 的测试查看器，只注册组件和位置适配，不复制列表、按钮处理和写入代码；使用既有坐标时不改共享模块或其他格式，即可验证两处添加、原处切换、按 ID 删除、重开与当前视图回跳。再以两个不同锚点家族验证：旧列表不能覆盖新写、删除失败可见且可重试、同文件双视图共享列表但互不抢焦点、内容变化或适配缺失不误跳、不误写、隔离预览不持久化。未声明的能力不显示可执行入口，也不为它初始化后台工作。**需要复制另一查看器的书签状态机，或在公共层新增后缀分支才能通过，即判复用未达标。**

**本次验证。** `cargo test -p omniview-wiring --lib provider_registry_preserves_four_stage_sniff_precedence`、`cargo test -p omniview-engine --lib domain_event_bus_emits_lifecycle_and_bookmark_events` 各 1 项通过；Vitest 的 `readingProgress`、`shellRenders`、`viewerToolbarS3`、`viewerShortcutsS1` 共 20 项通过（含非内置 `probe` 查看器挂载）。`python tests/scripts/check_architecture.py` 0 违规。这些结果证明已有扩展点和共享基础可工作，不覆盖上面拟议的端到端接入门禁；书签缺陷依据前一节的专项实测。本次未改运行时代码或依赖。

<a id="bookmark-pilot"></a>
### 书签能力样板 · Gate 1 方案确认单（2026-12-23）

**状态：BM-A～D 已实现，书签功能自测通过，待人工 QA。BM-D 首屏耗时的性能差异待实机复核。** 设计见 [ADR-021](adr/021-viewer-capabilities-bookmark-pilot.md)，问题见 [BM-01～04](#bookmark-audit)。

| 切片 / 前置 | 交付界限 | 判据 |
| --- | --- | --- |
| BM-A · 防误删与首个闭环 / 无 | 立即封住未适配富视图误用隐藏源码行的路径，保留条目列表及显式管理。以**源码、Markdown**接通焦点视图适配、共享命令和列表，先登记再实现 ADR-021 的通用写意图及失效事件；旧记录原样可读。覆盖这些入口的 BM-01/02/04。 | 原位置重按只取消这一枚；保住既有备注；慢列表不覆盖新操作；两个窗口同处添加只有一枚；隔离预览不写。MD-05、原日志过滤与摘录回归通过。其他富视图暂时禁用不算完成 BM-01。 |
| BM-B · 第二种位置与接入验收 / BM-A | 迁移 **PDF 主栏和对照栏**，解决 BM-03，并用非内置测试查看器证明新格式接入成本。 | PDF 页坐标和文本字节坐标共用同一套书签逻辑；侧栏/快捷键/菜单回到发起栏，探针仅注册能力和位置适配即可用默认列表，无格式白名单。 |
| BM-C · 文本结构化表示 / BM-A、BM-B | 完成 TXT 散文、CSV/TSV、JSON 树、INI 配置、XML 树及忽略规则的原文映射，覆盖前述 7 种样本。沿用现有功能入口；缺少可靠映射时记录具体模式及原因，不能按验收通过。 | 每个样本均重放“两处添加 → 原处取消 → 回跳 → 重开”；多行记录、排序/过滤、重复键、折叠和超限边界不串位。不清用户筛选，不静默退回源码。 |
| BM-D · EPUB 与存量入口收口 / BM-A～C | 接入 EPUB 的章节、选区、失效与旧 CFI 迁移，完成所有已支持入口的 BM-02/04、同文件多视图回归；删除迁移完的重复逻辑。 | 重跑书签专项和各格式既有用例，核对数据库和真实视口；复测七语、布局、打开耗时、RSS、包体与无消费者时资源回收，提交人工 QA 清单。 |

**已确认**：按视图声明能力；新增一个通用写命令与一个失效事件，既有 IPC 保持兼容，SQLite 不迁表，无新增依赖。未适配视图先阻断误写。PDF 焦点栏、CSV 记录级定位作为后续切片口径，日志过滤书签仍回原文。查找和打印只确定迁移原则。

**BM-A 交付与实测**：引擎验证已确认文件身份、会话绑定及内容代次；SQLite 在同一事务中处理完整锚点匹配和写意图。已提交操作不再因取摘要失败而被误判；丢失应答只回读核对。桌面 `features/bookmarks` 维护待处理操作、列表及迟到应答保护，`viewers/bookmarkCapability` 绑定视图，`textBookmarkCapability` 解释源码行和 Markdown 原文位置。跨窗只广播文件身份，侧栏编辑、删除使用记录 ID。文本读取/索引与书签复用原生事件订阅。未确认文件身份时不提交；临时预览、尚未适配的结构化表示不使用隐藏源码位置。

- Windows 无头浏览器 + 真引擎：`bookmark-two-windows` 在两个独立页面和真实窗口归属协调器上验证新增、改备注和删除；`bookmark-unsupported-view` 验证 JSON 树禁用隐式写和跳转，切回源码原书签仍在；Markdown 两条普通/分段路径覆盖换位、重开和源码回跳。四条路径连续两轮 **8/8**。系统窗口建窗与 OS 焦点由测试适配层模拟。
- 并发 Rust 双会话、真实 IPC/SQLite 条件更新与重启、同绑定迟到空列表、提交后丢失应答均有回归。`cargo test --workspace --quiet` 890 通过 / 25 既有默认忽略；IPC 示例 9 通过，桌面契约 feature 105 通过 / 6 默认忽略。三组 Clippy、格式、类型、IPC 生成一致性（8+4 文件）、架构/i18n 和 Python 33 项通过。前端全量复测 `pnpm --dir apps/desktop test --maxWorkers=2 --silent --reporter=basic`：130 文件 1,224 项全过。首轮并行运行时目录筛选耗时断言超线，限制测试并发后通过，未修改阈值。
- 运行中的旧 Release 占用共享 EXE；改用 `target/bm-a-qa` 输出、Cargo 中间缓存复用共享 `target/`。NSIS `release/bundle/nsis/OmniView_0.3.0_x64-setup.exe` **9,259,774 B（8.83 MiB）**，EXE + PDFium 合计 LZMA 8.60 MiB，体积检查通过。独立输出保留程序、运行库、词典和安装包；已清理本次 PDB、`.d`、空 examples 和 NSIS 中间目录。未占用用户桌面测空载 RSS、打开/滚动 A/B 或安装体验。操作见[人工 QA 清单](manual-qa.md#bm-a-qa)。

**BM-B 交付与实测（2026-12-23，基线 `bceae18`）**：PDF 主栏与对照栏记录最后实际交互的阅读面；打开侧栏/命令面板不改变该目标。两栏的 `Ctrl+D`、选区菜单和侧栏统一走 BM-A 写意图和列表；选区仍是页书签的标题，重复添加保留标题。PDF 专属层仅提供页锚点、页标与目标栏导航，无专属书签写入或列表缓存。默认入口 [`BookmarkTools`](../apps/desktop/src/features/bookmarks/BookmarkTools.tsx) 组合共享命令、工作区绑定和列表；可选命令贡献不替换查看器自己的命令。沿用 ADR-010 07/08/09/10/15：文件拥有书签，当前阅读面拥有导航，不改变 Rust、IPC、数据库或依赖。

- [非内置测试查看器](../apps/desktop/src/__tests__/bookmarkCapabilityContract.test.tsx) 只注册组件、提供 `capture/reveal` 并挂载默认入口，使用 `Custom` 锚点，未添加格式分支。真实 Rust/SQLite 验证两处标记、同处切换、引擎重启后回跳、按 ID 删除；隔离预览不显示入口、不读写书签。PDF 组件回归覆盖迟到空列表、身份变化、添加/删除失败的提示及重试；布局守卫覆盖超长标题、页标与 RTL。
- `pnpm --dir apps/desktop typecheck`、架构/七语检查及 IPC 生成检查（8+4 文件）通过；前端全量 131 文件 **1,227 项通过**。Windows 无头浏览器 + 真引擎 `pdf-bookmark-surfaces` 专项连续 3 次通过，核对主栏 1 页、对照栏 2/3 页的添加与独立回跳、选区标题、重复添加、删除及重开；最终与 `markdown-f2`、`bookmark-two-windows` 一起跑两轮 **6/6**。原生窗口焦点及真实触控手感待[人工 QA](manual-qa.md#bm-b-qa)。
- 共享 Release 正在使用，独立输出 `target/bm-b-qa`、中间缓存复用共享 `target/`。Windows x64 NSIS `release/bundle/nsis/OmniView_0.3.0_x64-setup.exe` **9,269,498 B（8.84 MiB）**，较 BM-A 增 9,724 B；`check_fitness.py --target-dir target/bm-b-qa` 通过。已清理独立输出的 PDB、`.d`、NSIS 中间文件和空 examples，保留程序、安装包、PDFium 与词典；未实测 WebView2 空载 RSS、冷启动或滚动帧率差值。

**BM-C 交付与实测（2026-12-23，基线 `371db8e`）**：TXT 散文、CSV / TSV 表格、JSON 树、INI 配置、XML 树与 `.gitignore` 规则视图通过 [structuredBookmarks](../apps/desktop/src/components/text/structuredBookmarks.ts) 注册当前阅读面。段落、配置和规则取原文行；表格取原始逻辑记录起始行，续行书签可回到包含它的记录；树节点取原文字节位置，同一行的条目加显字节偏移。配置模式不显示原文摘要。书签列表、写意图和跨窗刷新复用 BM-A，沿用 `text_byte_range`、`text.csv_window` 和 JSON 分页动作，未新增依赖、IPC 或迁移。

- **边界与预算（ADR-010 01/03/07–10/12/15/16/18）**：只在阅读面挂载期间监听交互；按书签操作取原文，滚动不查库。Rust 排序表按 `source_line` 重放至多一个 64 KiB 索引块，再查已有排序序列，每 4,096 项检查取消。视图核对真实记录、展开路径和可见落点，筛掉或不完整时不跳邻行，切换阅读面和用户接管使旧定位失效。
- **不计作已覆盖的模式**：XML 格式化输出、带 DTD 的 XML、JSON 数组表格、嵌套字符串的派生节点和 JSONL 合成根没有可靠独立源坐标。非 UTF-8 懒树的偏移可能来自转码；普通树按 UTF-8 / UTF-16 或等长 ASCII 原文换算，无法无损核对、单行补读超过 256 KiB 或索引未就绪时不猜位置。小树自动补页最多到同级第 5,000 项；懒树单次最多补 32 页 × 200 项、深度 128。无法定位时禁用或提示，保留原书签与筛选条件。
- **实测**：[浏览器路径](../tests/e2e/suites/text.mjs) 对七类样本逐一验证两处 F2、真实引擎回读、双向步进、只取消第二枚、点击和重开回跳；另验 700 条数据的降序跨窗、多行续行、超限行零写入、筛选隐藏、XML 折叠、同一行重复键/标签（含中文、表情、UTF-16LE BOM 与容错 JSON 的原始字节核对）、第 321 个虚拟数组项及 5 MiB 懒树重开。与 Markdown 普通/分段、双窗口、PDF 双栏、JSON 深搜共 11 条，两轮 **22/22**。浏览器命中测试等待列统计布局稳定后执行；未放宽可见范围断言。Windows 原生焦点与实际滚动体验待[人工 QA](manual-qa.md#bm-c-qa)。
- `cargo fmt --check`、工作区 Clippy `-D warnings`、类型检查、IPC 生成一致性（8+4 文件）、架构/七语检查及 Python 33 项通过。`pnpm --dir apps/desktop test --maxWorkers=2 --silent --reporter=basic` **131 文件 1,228 项通过**，含布局、延迟表格窗口、配置遮蔽、日志原文与摘录。Rust 工作区首轮并发时 PDF-04 合成等待 133.9749 ms 超过 60 ms，单项复测 23.761 ms；`RUST_TEST_THREADS=2` 重跑 `cargo test --workspace --quiet` **892 通过、25 既有默认忽略**，PDF 隔离套件通过，断言未改。
- 共享 Release 仍在运行，复用共享 `target/` 缓存，独立验收目录 `target/bm-c-qa`。Windows x64 NSIS `release/bundle/nsis/OmniView_0.3.0_x64-setup.exe` **9,280,111 B（8.85 MiB）**，较 BM-B 增 10,613 B；EXE + PDFium 合计 LZMA 8.61 MiB。`python tests/scripts/check_fitness.py --target-dir target/bm-c-qa` 通过。保留程序、运行资源、词典和安装包，已清理独立输出的 PDB、`.d`、空 examples 和 NSIS 中间文件。未实测 Release WebView2 冷启动、空载 RSS 或滚动帧率差值。

**BM-D 交付与实测（2026-12-23，书签基线 `75f2541`）**：EPUB 复用 `useDocumentBookmarks`，章节及选区提供 CFI，列表、原子添加、按 ID 删除和跨窗刷新复用 BM-A。旧 CFI 经解析并导航成功后按原 ID、原锚点与原备注条件迁移。主栏和对照栏分别定位，导航失败与保存失败分开提示。沿用 ADR-010 07/08/09/10/15，没有新增依赖、数据库或 IPC 契约。

- 用户复核三项分别先写失败用例：跳转报保存失败、无法定位的对照栏引文带上主栏 CFI、对照栏二次读章后滚动位置 540 → 0。修复后原断言 **3/3 通过**，无位置引文只含摘录、书名和来源章节；未缓存目标章只读一次。最终相关 Vitest **5 文件 137 项通过**，Rust EPUB 97 项、类型和七语架构检查通过。
- Windows 无头浏览器与真实引擎/SQLite：15 条跨格式路径各通过两次（第二轮因命令时间预算拆分续跑）。覆盖 EPUB 选区、旧 CFI 原 ID 和备注重启保留、迟到列表与跳转、删除失败后重试、对照栏与独立窗口同步、卸载后窗口聚焦无书签读取。
- BM-C / BM-D 前端包同机同书交替 10 对：打开应答至 EPUB 首个内容帧 P50 **109.3 / 114.8 ms**，P95 **123.4 / 169.2 ms**；P95 增幅超过 10%，待实机复核。隔离无头浏览器进程树工作集 P50：首页 618.72 / 617.68 MiB，开书 652.44 / 641.88 MiB；不是 Release WebView2 或主进程空载 RSS。Windows x64 NSIS 验收包位于 `target/bm-d-qa/release/bundle/nsis/OmniView_0.3.0_x64-setup.exe`。按用户指示未跑安装包体积检查；[人工验收清单](manual-qa.md#bm-d-qa)。

<a id="capability-refactor"></a>
### 跨格式能力重构 · 存量查看器（2026-12-23）

以[书签样板](#bookmark-pilot)和[架构 §2.4](architecture.md#24-文档能力矩阵四级探测路由与提供者契约)为依据。当前[视口控制器](../apps/desktop/src/utils/viewportFitRegistry.ts)同时挂载查找、打印、缩放和属性回调；已有共用按钮，仍需逐项提取共同行为。**下一份 Gate 1 方案是 CAP-01 的 PDF / EPUB 查找样板。** CAP-02～04 可分别设计，不以建成通用控制器为前置。所有条目只涵盖已有使用方，实施按[工程契约 §8](../AGENTS.md#workflow)按包确认，获批包内自主划分切片。

**独立能力：每项有自己的状态归属和最小接口。**

| 编号 · 能力 | 优先级 / 规模 · 状态 | 首批使用方、共享规则与格式边界 | 可复核的验收条件 |
| --- | --- | --- | --- |
| CAP-01 · 文档内查找 | P1 / 大 · 待设计 | 先用 PDF、EPUB 验证按视图管理查询、取消、迟到结果和上下一个命中；再用 XLSX 跨表查找验证能否只加适配器，随后覆盖大文本流式查找及其余已有入口。范围、匹配、坐标与高亮归格式；日志过滤保留独立语义。 | 连续改词或关闭后，旧应答不能覆盖结果或滚动视口；扫描中、无命中、结果不全可区分。同一文件双开可查不同词，步进只动发起栏。 |
| CAP-02 · 打印 | P1 / 中 · 待设计 | 用 EPUB 当前章节与 PDF 原生打印验证两种输出路径；随后核对现有文本、图片和 Office 打印入口。发起时固定本次任务的来源、范围和权限，共享准备、取消、反馈与清理；格式提供正文、页、选区或讲义，平台负责系统打印。 | 打印准备期间换栏，仍使用原范围；拒绝、取消或失败后释放临时内容。只打印文档内容，打开系统对话框不等于打印成功。 |
| CAP-03 · 缩放与适配 | P1 / 中 · 待设计 | 用图片几何缩放和 EPUB 流式字号验证同一命令的两种单位，复用已有缩放控件与滚轮处理。共享放大、缩小、重置和可用模式；步长、边界、适页计算及重排后定位归视图。 | 切换阅读栏或 EPUB 版式，按钮、菜单和当前值随目标变化；`Ctrl+0` 按该模式恢复默认。同文件另一视图倍率或字号不变。 |
| CAP-04 · 文内跳转与前进／后退 | P1 / 中 · 待设计 | PDF、EPUB、Markdown 按视图维护前进／后退栈。复用成功跳转后的入栈、回退和取消规则；行号、页标、章节、片段由格式解释。文内历史与工作区导航、默认阅读进度分开。 | 目录或内链跳转成功后可回到出发点；失败、被取代或自动恢复不产生新历史。另一栏的返回栈不变。 |

**局部提取：只在列出的使用方验证共性，不要求统一整套界面。**

| 编号 · 能力 | 优先级 / 规模 · 状态 | 提取范围与验收条件 |
| --- | --- | --- |
| CAP-05 · 选区、复制与引文 | P2 / 中 · 待评估 | PDF 与 EPUB 先核对动作发起时的选区、来源和权限，供复制、搜索所选或引文按需使用。切栏后仍引用原选区，无可靠位置不编造引文坐标；矩形单元格和图片像素保留各自载荷。 |
| CAP-06 · 目录、大纲与当前位置 | P2 / 中 · 待评估 | Markdown 标题与 EPUB 目录先核对树的展开、过滤、键盘操作和当前位置提示，再评估 PDF 大纲、源码符号。节点生成和懒加载归格式；过滤或折叠后仍跳到所选原文节点，不把工作表标签、缩略图强制转成树。 |
| CAP-07 · 属性与元数据 | P2 / 小 · 待评估 | 沿用 FILE-03 的文本／Office 通用属性面板，仅提取可复用的字段贡献和按需复核。未知值不伪造，关闭或换文档不串结果；保留图片 EXIF 侧栏及 PDF、EPUB 专有信息。 |
| CAP-08 · 演示与全屏 | P2 / 小 · 待评估 | PDF 与 PPTX 核对进入、退出演示及焦点恢复。退出后恢复发起视图；窗口禅模式仍归外壳，不合并图片幻灯片计时、PDF 翻页和 PPTX 讲稿。 |
| CAP-09 · 对照阅读栏 | P2 / 小 · 待评估 | 从 PDF、EPUB 已有书签经验评估复用“最后操作的阅读栏”。打开工具栏或菜单不改变目标，关闭对照栏后命令回主栏；文本 Diff、图片联动缩放及各格式对照布局保留独立。 |

**每项共同验收**：工具栏、菜单、快捷键、命令面板与速查使用同一声明和可用性；按 `viewId`、模式及阅读栏路由。增加一个沿用既有语义的视图，只接入适配器并通过公共契约测试，不改公共模块或其他查看器。未声明能力时没有可执行入口，也不触发读取、索引或后台任务；关闭或换绑后释放任务，不让迟到结果抢焦点。

**复用既有实现，不另立迁移任务**：书签、阅读进度提交与关闭刷盘、Markdown / DOCX 分块窗口沿用现有模块；打开、重载、最近文件、收藏、标签、托盘和截图仍归工作区或平台。图片取色、日志 Tail、PDF 签名、EPUB Ruby、表格公式栏保留格式专属实现，出现第二个同语义使用方时再评估。

<a id="rc-opt08"></a>
### QA-08 · 2026-12-25 逐项优化复测（未签收）

**本次发布取舍** · 用户确认 BOOT-02 冷启动未稳定低于 300 ms、PERF-03 大表在跨格式切换时偶发变慢均暂缓处理。下方两项的后续排查和复测随之顺延，原性能目标、基线及实测结果不变。

基于下方原测环境，以相同隔离标识重建 Release。下列为本地提交，未推送。[人工复核](manual-qa.md#rc-cd6fa9f)保留原勾选。

| 模块 | 改动和验证 |
| --- | --- |
| QA-08 | [4ad7dff](https://github.com/zgy520/omniview/commit/4ad7dff0e486719bf7f326b7c997b71c5cea388a) 暂定 0.4.0，校验 Cargo、前端、Tauri 和非空日志，关于页校验构建版本。EXE 属性与 NSIS 文件名一致，安装包 9,431,414 B（8.99 MiB，比原测增加 3,857 B），随包 PDFium 实际翻页，体积检查通过。未安装或创建远端标签。 |
| XLS-06 / WS-09 | [2168bea](https://github.com/zgy520/omniview/commit/2168beafcd776a88c5b411c0dfdc52c60ea45575) 工具组按栏宽换行，状态仅由焦点栏提供。WebView2 简中 1280、1200、1080、760 CSS px 点击 A1 中心均进入地址输入；表格获焦无 PDF 翻页，点击右栏 PDF 后无表格行列信息，成功由第 1 页翻到第 2 页。 |
| EPUB-10 / UI-07 | [c527111](https://github.com/zgy520/omniview/commit/c527111ce85b7147738e53ba6b4d32f89c6db8f9) 收起目录按侧预留位置，实机书名起点不再命中按钮。[4ffd4a6](https://github.com/zgy520/omniview/commit/4ffd4a632ffc4bbd85933b2f678520f8538de675) 七语词条供三处共用。Chrome 760×520 表格与 EPUB 双栏，七语免费档均已翻译，跨表搜索保留输入，未检出工具按钮中心遮挡。德语复制按钮会换到下一行。 |

**BOOT-02** · [7697841](https://github.com/zgy520/omniview/commit/769784147c68e13e2a91a54fabe99ac08ccfb474) 词典提早异步加载，主窗状态模块与外壳并行，截图窗不额外导入。与 cd6fa9f 使用下方相同本机启动口径，每场景交替顺序 10 对，80/80 完成。单位 ms，P50 / P95，未清系统缓存，不能代表全新安装。

| 场景 | 旧版至可交互 | 候选至可交互 | 候选至正文 |
| --- | ---: | ---: | ---: |
| 首页 | 300.40 / 324.04 | 309.55 / 320.99 | — |
| 100 MiB 文本 | 280.85 / 303.78 | 279.00 / 291.21 | 425.10 / 447.10 |
| 500 页 PDF | 299.95 / 388.34 | 311.40 / 481.92 | 415.35 / 728.15 |
| 恢复并打开 | 299.60 / 423.58 | 324.75 / 359.25 | 469.00 / 560.95 |

首页脚本开始至词典就绪中位数 11.05 → 6.10，至请求首渲染 12.55 → 10.70。进程启动整体无稳定收益，首页 8/10 次 ≥300 ms，配对差中位数 +2.50 ms，PDF 和恢复场景窗口及 WebView 初始化波动明显。空载主进程工作集 27.07 / 27.23 MiB，WebView2 子进程工作集合计 323.76 / 328.75 MiB（含共享页）。仍需正式标识、无调试的启动复测。

**PERF-03** · [64ddcb2](https://github.com/zgy520/omniview/commit/64ddcb2fe62b1ea68abe5be982797e4542325745) 文本密度采样复用读取器和至多 1 MiB 的暂存区，不挤占首窗缓存，复核文件基线、代次与长度。[f350d10](https://github.com/zgy520/omniview/commit/f350d10235959a3a475c9cfde0a4092e5091c211) 大表公式标签由两次查找改为一次扫描，保留命名空间、首表校验和资源上限。

按下方原命令用相同基线、样本和阈值复测，第二轮仅将 `--runs` 改为 24。单位 ms，P50 / P95。与编译并发的初测多项超限，另存记录，不用于下表。

| Release 指标 | 优化前 12 次 | 优化后 12 次 | 优化后 24 次 |
| --- | ---: | ---: | ---: |
| 100 MiB 文本打开 | 1.17 / 1.46 | 1.17 / 4.64 | 1.17 / 1.25 |
| 文本首窗 60 行 | 6.63 / 8.55 | 0.97 / 5.11 | 1.05 / 1.33 |
| 10 万行 XLSX 打开 | 368.92 / 758.58 | 355.02 / 368.59 | 355.68 / 748.32 |

**两轮历史比较均未整体通过**。12 次中 PDF 打开、文本打开、全文搜索、首窗超限，首次文本首窗 9.71 ms。24 次中 DOCX 打开 P95 为 13.34 ms，XLSX 有 4 次超过 700 ms。Office 独立 12 次 XLSX 为 349.77–363.85 ms。另采 28 次混合进程，慢样本在持续读取表格时进度放缓，未见读取总量翻倍。仅对诊断子进程按 CPU 类别分组各 10 次，两组均出现慢样本。不能据此确定根因，未给产品绑定 CPU。后续优先拆测单元格解析、分配及元数据读取，再复核跨格式尾延迟。

**回归与边界** · 全量首跑有 2 项前端测试和 1 条 E2E 仍假设固定版本、CSS 规则顺序或两份状态。[15974fd](https://github.com/zgy520/omniview/commit/15974fde2d479828966be1b443196706064d0a6c)、4ad7dff、[0ecd627](https://github.com/zgy520/omniview/commit/0ecd627b1e5627a5bb3cc02d5ae95dfb1b2305a1) 改查实际尺寸、构建版本、双栏正文和单份状态。按[标准验证](engineering-reference.md#validation)复核 fmt、三组 Clippy、类型、IPC、架构及七语检查均通过。Rust workspace 953 通过 / 26 忽略，wiring 契约 9 通过，桌面契约构建 112 通过 / 6 忽略，另跑上列两项基准。Python 34 通过，Vitest 147 文件 1,454 通过。全量含重型 E2E 113/113，396 条清单中 215 条有部分证据。随后扩展左右目录测试，4 条相关流程各重复两次均通过。

ADR-010 01、07、12、15–17 复核：焦点状态归工作区，采样和解析留在各查看器，未增加依赖或更改协议、存储和隐私边界。仅清理本次独立构建中间文件，程序、包及资源 11 个文件 SHA-256 前后一致。隔离包仅作本机 QA，原生安装升级、关联、无调试冷启动及原测未覆盖项保留人工验证。

<a id="rc-cd6fa9f"></a>
### QA-08 · 2026-12-25 发版前回归（有未通过项，待复核）

基于 [cd6fa9f](https://github.com/zgy520/omniview/commit/cd6fa9feaca51c474a5ae9500acc2b87c93eb2ef)，Windows 11 22631 x64、i5-14500HX、WebView2 159.0.4402.78、单屏 2560×1440 / 125%。[人工复测路径](manual-qa.md#rc-cd6fa9f)。以下为测试发现和建议，未修改产品或发布配置。

| 优先级 / 编号 | 实测及影响 | 建议与复测标准 |
| --- | --- | --- |
| P0 · QA-08 | 距 v0.3.0 已有 225 次提交，Cargo、桌面 package.json、Tauri、EXE 和安装包仍为 0.3.0，CHANGELOG 无新版条目。更新检查用 Cargo 版本比较远端标签，发布流程按标签提取日志。只换标签会造成新版仍提示升级、手写发布说明缺失的风险。 | 定版前统一版本与更新日志，重打包。验证旧版发现更新、新版不重复提示。 |
| P0 · XLS-06 | WebView2 简中，XLSX 左、PDF 右等宽分屏。点 A1 地址框中心，1200 CSS px 窗宽实际切换冻结，1080 px 触发升序，行序从 1/2/3 变为 1/3/2。760 px 时右侧操作被裁。只改变视图。 | 地址框与操作组分别保留最小可用宽度，按栏宽换行或收进更多菜单。核对真实点击目标、排序前后行号及键盘可达性。 |
| P1 · WS-09 | XLSX 获焦时状态栏仍有 PDF 页码和翻页按钮，切至 PDF 后仍显示工作表行列数。XLSX + EPUB 同样混显。两栏的 ViewerStatusItems 都写入同一状态栏。 | 按 WS-02 仅让目标视图提供状态栏操作，切焦点、交换、退出后只显示对应文档。 |
| P1 · PERF-03 | 下表两轮比较均失败。大表混合测试 19 次中有 3 次超过 750 ms，Office 单独运行 12 次为 366.31–376.92 ms。 | 对照新进程单开、跨格式切换及前一会话回收。拆测文本首窗索引推进与读取。归因待验证，保留原基线。 |
| P2 · EPUB-10 | 收起左目录时按钮覆盖页眉书名开头。浏览器 760 和 1280 px 下按钮横跨 6–30 px，标题从 16 px 起，实机同样复现。 | 标题与进度按目录侧预留按钮位置，折叠、展开、切换左右侧时不遮字。 |
| P2 · UI-07 | 七语切换后状态栏均直接显示 `free`，简中为「版本：free」，易与软件版本混淆。 | 使用本地化订阅档位名，核对状态栏、关于与设置。 |

**性能记录**（单位 ms，P50 / P95）。隔离标识 `com.omniview.rcd6fa9f.qa`，启动脚本副本预置空数据标记以阻止旧库导入，文本改用 100 MiB。每场景预热后 10 次新进程，开启本地调试，未清磁盘缓存，40/40 完成。单版本抽测，未做配对 A/B 或全新安装冷启动。

| 场景 | 进程创建至可交互 | 至 Ctrl+K 收到字符 | 至首篇正文 |
| --- | ---: | ---: | ---: |
| 已有配置首页 | 289.10 / 312.55 | 328.15 / 362.00 | — |
| 100 MiB 文本 | 279.75 / 294.43 | 333.95 / 361.36 | 416.45 / 458.27 |
| 500 页 PDF | 285.85 / 300.10 | 334.25 / 344.30 | 410.70 / 430.03 |
| 恢复三标签并打开第四份 | 287.00 / 303.21 | 352.10 / 366.59 | 449.30 / 485.94 |

首页 2/10 次可交互 ≥300 ms，未稳定达标。空载主进程工作集 25.31 / 26.74 MiB，WebView2 子进程工作集合计 321.61 / 324.76 MiB（包含共享页）。隔离 NSIS 9,427,557 B（8.99 MiB），随包 PDFium 可用，体积门禁通过。正式版需重测。

| Release 引擎指标 | [12-15 基线](../tests/bench/baselines/win-x64-engine-baseline.json) P95 | 首轮 7 次 P95 | 复跑 12 次 P50 / P95 |
| --- | ---: | ---: | ---: |
| 100 MiB 文本首次读取 60 行 | 0.36 | 6.92 | 6.63 / 8.55 |
| 10 万行 XLSX 打开及取元数据 | 371.04 | 652.04 | 368.92 / 758.58 |

两轮均使用现有大样本，五种基准文件名与历史一致，PDFium 就绪，无缺项。历史比较不能单独归因本周改动。复跑文本引擎打开 1.17 / 1.46 ms，与首窗读取、进程启动至正文分开统计。复测命令 `python tests/bench/reader_bench.py --skip-generate --profile bench --runs 12 --compare tests/bench/baselines/win-x64-engine-baseline.json --threshold 10`（须已备齐大样本）。

**检查记录**（ADR-010 01、07、12、15–17）。[标准验证](engineering-reference.md#validation)中 fmt、三组 Clippy、类型、IPC、架构与七语检查通过。Python 33 项，Vitest 147 文件 1,454 项，Rust workspace 952 通过、26 忽略。另跑 wiring 契约 9 项、桌面契约构建 112 通过 / 6 忽略，单屏截图、贴图、窗口树与滚动截图穿透 4 项探针通过。另跑跨格式和 Office 两项基准，余下忽略项未补跑。未新增依赖或变更接口。

全量 E2E 初跑报 `Missing QA heading at 907`，仅把复审标题编号移至分隔符前，未改断言或勾选。设置 `$env:OV_E2E_HEAVY='1'` 后运行 `node tests/e2e/run.mjs`，Chrome 159 + Rust 契约桥 110/110 通过，关联当时 390 条清单中的 212 条，不能据此签收整项。另设 `$env:OV_E2E_ROWS='100000'` 运行 `node tests/e2e/run.mjs directory-windowing`，首窗 178 ms、有序可操作 365 ms（单次）。25 万行日志引擎专项通过。隔离 WebView2 另测上述双栏和 EPUB 问题。未实测安装升级、系统关联、托盘全流程、多屏、真实打印、长时 PDF、60/120 fps 与其他系统。保留人工 QA。

### QA-06 · Windows x64 Release 体积复测（2026-12-20，自测通过，待人工 QA）

- 基线 `a852f00`，Rust 1.100.1，0.3.0，同一份前端资源与 PDFium。仅 `omniview-desktop` 的 Release 优化级别改为 `z`，其余包保留 `s`，保留 LTO、单代码生成单元和 panic 展开。EXE 20,287,488 → 18,845,184 B（19.35 → 17.97 MiB，−7.11%），NSIS 9,261,188 → 9,040,749 B（8.83 → 8.62 MiB，−2.38%）。未达到 17 / 8.5 MiB 探索目标，通过 15 MiB 发布门禁。
- 取舍（ADR-010 01、12、16、18）：全局 `z` 虽可降至 16.90 / 8.26 MiB，但引擎跨格式基准交替 7 轮 P50 的 8K PNG 预览从 353 增至 658 ms，10 万行 XLSX 打开从 380 增至 564 ms。仅对 Tauri、Tokio 和 tauri-runtime-wry 使用 `z` 的 QA 主程序增至 20,430,336 B。两种方案均未采用。
- 保留方案的隔离 WebView2 首页交替测试（预热后 5 对，P50）：进程创建至页面加载完成 283.53 → 279.40 ms，1.8 秒主进程工作集 28.02 → 27.94 MiB。另用引擎测试入口单独设 `z` 模拟最终链接，交替 7 轮 P50 为 8K 预览 366 → 374 ms、XLSX 369 → 374 ms、100 MiB 文本打开 1.14 → 1.15 ms。上述数据不代表冷启动至可交互或桌面文档首屏，安装后操作待[人工 QA](manual-qa.md)。
- 复测用 `pnpm --dir apps/desktop tauri build` 和 `python tests/scripts/check_fitness.py`。本次隔离构建复用 dist，独立重建 29 个文件逐字节一致。Release 桌面库 91 通过、4 项实机探针默认忽略，引擎集成 19 通过、13 项基准默认忽略（跨格式基准另跑，含 PDFium）。格式、架构与七语检查、32 项脚本测试通过。

<a id="headless-journeys"></a>
### 2026-12-21 · 方案 A：无头用户路径与集中实机复核

**用户确认 E2E-1～7，尽量无头，需要占用桌面时先约时间。** 采用 [tests/e2e](../tests/e2e/README.md)，从完整页面的按钮、菜单、快捷键或启动文件进入，核对最终可见结果、焦点、输出像素、重启后内容。零新增依赖。按 ADR-010 01、03、12、15–18，测试使用独立的无头浏览器和临时沙箱；真实 Vite 生产前端 → 开发专用 IPC 适配器 → Rust 引擎、VFS、SQLite、PDFium。选框、桌面事件、打印、剪贴板、更新服务等宿主边界用本地替身；退出从文件菜单触发，等待关窗请求后重建引擎、重载页面。测试桥扩展不进入安装包，不开放 HTTP 调试端口，不接入用户实例。

| 批次 | 证据与实际覆盖 | 边界 |
| --- | --- | --- |
| E2E-1 | 隔离启动、CDP 键鼠与命中测试、逐步断言、失败返回非零、本地报告按任务编号和段内序号映射到人工清单 | 启动受阻、半途终止、跳过的专项不算通过 |
| E2E-2 | 17 条目录路径：菜单及首页入口、虚拟列表、筛选、五格式预览、固定、转正、前后位置、选择、目录树下钻、多列、网格、双栏、属性、集合、搜索、偏好、清历史和失效恢复 | Windows 卷、云占位、慢设备、系统剪贴板、真实 IME 和 Explorer 效率对照另测 |
| E2E-3 | 8 条工作区路径：启动优先级、收藏及失效重试、临时粘贴隔离、快捷键、同源双开、双栏、保存与恢复、反复开关 | 多个原生窗口、托盘、系统回焦与真实剪贴板另测 |
| E2E-4 | 12 条文本路径：焦点栏逐字打印内容、Diff 超限、分段 Markdown 重载/定位/退出重开、章节、Unicode、堆栈过滤、CR/LF/gzip、5 MiB JSON 深层及畸形检索 | 原生打印预览和极端样本手感另测 |
| E2E-5 | 16 条阅读路径：TIFF 像素与错误隔离、选片联动、合成 RAW/PSD/SVG、PDF 搜索/框选 PNG/工程图缩放、中键滚动、EPUB 目录/进度/排版/自动滚动/竖排/多语检索/静音 SMIL 时轴 | 真实签章、跨屏 DPI、不同格式保真与听感另测 |
| E2E-6 | 4 条 Office / 桌面路径：多块 DOCX 目录反复跳转与全文查找、演示黑白屏和激光点、关于及更新失败/重试/忽略后重启 | 系统关联、实际网络、截图及平台能力另测；未恢复已跳过的 Office 需求 |
| E2E-7 | 10 次搜索中关标签再开、万项及十万项目录触底选中并核对末项正文、跨格式首个可观察结果、各路径异常与根节点溢出检测 | 非 WebView2 Release 冷启动/帧率/RSS，未执行 QA-02 长测 |

**本次复现并修复。** EXP-12 当前目录选右栏无效，交换后文档消失及关闭后的单栏接管；EXP-09/10a 清历史后命令面板残留最近目录；EXP-19 目录移走后旧预览残留、网格无重试入口；EXP-20 改密度时旧偏好重读覆盖；TXT-03 正式页面 Ctrl+P 未接通、打印表面尚未挂载即调用打印；MD-03 搜索跳转紧接退出时，滚动更新令异步锚点失效，最终保存按同一绑定有界重取；PDF 搜索最终结果后迟到进度重复追加，保留取消行为并补乱序回归。上述为自动化复核，不替用户验收。

**运行记录。** Windows，Chrome 159.0.8154.108 无头，Node 24.21.0。`OV_E2E_ROWS=10000`、`OV_E2E_HEAVY=1` 运行 `node tests/e2e/run.mjs`，最终 **57/57**；独立 `OV_E2E_ROWS=100000` 的 `directory-windowing` 通过。清单 178 条中 **145 条有至少一段关联证据，33 条无对应证据**（30 条桌面/专项初筛、1 条真实签名样本、2 条 TXT-06 历史复验）。混合项只认具体断言，不按比例折算验收率。报告 `tests/.generated/e2e/report.json` 仅本地留存；人工原勾选不变。页面导航至交互 P50/P95 125.3/3321.5 ms（57 条新浏览器路径，最大 4321.9 ms，有长尾）；10 次开搜关一轮中位 189 ms，最大 219 ms；万项/十万项目录打开至首窗观察单次 168/566 ms。含测试桥和轮询，不能用于判断正式版是否通过性能红线。

**其他检查。** 前端 124 文件 1,166 项通过，目录偏好最后修复后再跑相关 4 文件 114 项通过；TypeScript、双端 IPC 生成核对、`cargo fmt --check`、wiring `ipc-contract` Clippy 与示例 9 项、架构及七语检查通过。开发桥、测试脚本与样本不打包。产品修复后的安装包、RSS、跨进程验证待复测。下一步与用户确定无打扰时间段，再做隔离 Windows 实机专项；QA-07 尚未关闭。

#### WS-03 · 标签拆出专项追查（2026-12-21）

此前已验收的 WS-03 在旧 QA Release 开启 CDP 的一次操作中，点「移至新窗口」后约 9.5 秒未出现带 `windowId` 的调试目标，主窗口两标签仍在；这短于前端 15 秒回滚等待，且未记录建窗返回值或原生窗口数。两份测试文档独立打开与重启恢复正常。此次不推断正式版回归，也不据此判定原生拆窗成功。

**无头证据**：新增 [4 条专项路径](../tests/e2e/suites/windows.mjs)，先前 57 条报告单列。前端实际右键 → 双页面 + Rust 桌面契约桥 `WindowRegistry` → 共享真实引擎和 SQLite。首次运行因按点击启动桌面测试桥而超时，将编译启动移至用例准备期；扩展后点名运行 4/4 通过：正常交接保留原会话、源页只剩另一份正文、目标页独立查找、两页先后收藏、副页关闭后主页继续搜索、重启只恢复幸存标签且两收藏均保留；模拟建窗失败、载荷缺失、接收拒绝均保留源页搜索能力。相关 Vitest 19 项、桌面 IPC 测试 103 项通过（6 默认忽略），桌面格式、Clippy、架构及七语检查通过。无头不验证实际 Tauri 窗口创建、原生定向事件、前台切换与并发 Web Locks。

**修复前实机对照（2026-12-21）**：旧隔离 Release，同一对 UTF-8/GB18030 样本，用 UI Automation 定位标签和右键菜单，按 PID 观察顶层窗口。无 CDP 时 0.33 s 观察到两窗，1.04 s 两窗各一标签，16.83 s 仍保持，关副窗后主窗保留另一标签。开启 CDP 时窗口数短暂达 2，0.33 s 已回到 1，16.81 s 仍仅主窗且原两标签均在。各一次有效样本；未取得原始 HRESULT。主窗曾显式合入 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`，副窗与截图遮罩使用 WRY 默认参数；同一数据目录下选项不一致可能引发 [WebView2 环境创建失败](https://learn.microsoft.com/en-us/microsoft-edge/webview2/reference/win32/webview2-idl#createcorewebview2environmentwithoptions)。

**已批准最小修复，拆窗实机复测通过**：按 ADR-010 01、03、07、12、17，桌面壳 `main_window::build_window` 统一主窗、拆出副窗、截图遮罩的建窗参数；Windows 进程只解析一次附加参数，未指定或全空白时沿用 WRY 默认值。保留交接失败的载荷清理和归属回滚、遮罩透明及失败释放。建窗失败仅向 stderr 写 `omniview_window_build_failed`（类型、分类、可识别的 HRESULT，无法识别为 null），IPC 不转发原始错误。无新增依赖、命令、迁移或常驻任务。

**自测**：桌面默认 96 通过 / 4 默认忽略、`ipc-contract` 105 通过 / 6 默认忽略；格式、两种桌面 Clippy、架构与七语、IPC 生成核对 8 + 4 文件、前端构建和相关 Vitest 45 项通过。并行编译时无头正常交接触发超时回滚，测试进程中断；编译结束后保持原时限独立复跑拆窗 4 路径均通过。`target/ws03-recheck/release` 隔离 Release（`com.omniview.ws03-recheck.qa`）已构建，EXE 与 PDFium 合计 LZMA 8,943,576 B（8.53 MiB），非 NSIS。

**修复后 Windows 实机（2026-12-21 18:24–18:26）**：[限时桌面脚本](../tests/bench/ws03_desktop.py)与[页面断言](../tests/bench/ws03_pages.mjs)在预约时段完成 3/3。无 CDP、开 CDP 各一次，首次采样分别为 0.49、0.48 秒，均已两窗各一标签，17.15、17.08 秒时仍正确；核对主窗 GB18030 和副窗 UTF-8 正文，关闭副窗后主窗保留原标签。开启 CDP 时验证两页面分别收藏、主窗搜索高亮；重启只恢复幸存文档，回首页两份收藏均在。QA 进程及临时配置已清理，报告 `tests/.generated/e2e/ws03-desktop.json`。本轮未触发截图遮罩，QA-04 仍按[预约要求](manual-qa.md#ws03-recheck)另测；未覆盖两窗同时写入或并发置顶。

<a id="e2e-defect"></a>
### E2E 缺陷与复核结论（2026-12-20 · 真实 Release WebView2）

基线 `26ca7be`，隔离 QA 标识 `com.omniview.e2e.cdp.qa`，Windows 11 22631、WebView2 159.0.4402.55，生产源码零改动（CDP 由独立 worktree 注入一行 `additional_browser_args`）。真实 UI 旅程覆盖：PDF（翻页/搜索/缩放/总览/属性）、文本/GB18030、JSON 树、CSV 表格筛选、Markdown MathML+清洗、图片（旋转/EXIF/动画/损坏恢复）、EPUB（章节/搜索/竖排 Ruby/恶意清洗）、DOCX、XLSX Canvas、PPTX 演示、跨文档双栏、Home/4 主题/7 语种/窄窗、键盘焦点、重启恢复。**0 布局溢出、0 外联网络请求、0 console 错误**；下列为缺陷/复核结论与测试基建记录。

| 项 | 结论 | 证据/复现 |
| --- | --- | --- |
| TXT-06 未捕获 Promise | P2，已完成（用户验收通过） | 关闭文本标签时迟到的 `initDoc` 信息/视口读取与阅读进度保存未吞错；已在 `TextViewer.tsx` + `readingProgress.ts` 收敛，详见上方 TXT-06 行 |
| PDF 重启锚点页码 | 复测通过（非产品缺陷） | 受控真实 QA：GoTo 第 2 页后状态为「第 2 / 5 页」、`scrollTop=1092`；关标签重开后仍为「第 2 / 5 页」、`scrollTop=1092`。前次「第 3 页」系自动化 Enter 未以字符事件提交 GoTo 的脚本误差 |
| 测试基础设施 | 已修复（自测通过） | `main_window.rs`（原 `native_home.rs`）在 Windows 下把标准 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` 追加到 WRY 默认参数，恢复 `tests/bench` 既有 CDP 启动契约；真实 QA 仅靠该环境变量成功开放 CDP 19456。未设置环境变量时参数与旧版一致。 |
| 恶意 EPUB 夹具 | 非产品缺陷 | `malicious_xss.epub` 自身 `href="x"` 触发一次 404，清洗后无脚本/外联，属夹具缺失资源 |

<a id="qa-02"></a>
### QA-02 · 500 页 PDF 渲染与资源占用（2026-12-19）

**长期稳定性测试暂缓（用户决定，未执行）**。待用户确认恢复后，在同一进程连续开关同一份 PDF 30–50 次，逐轮记录关闭后 2.5 秒的工作集、私有字节和 PDF worker 退出情况，末轮空闲 30 秒后复测，判断内存是否趋稳。下方 5 次开关记录仅作短期对照。

`c9c81e4` 独立 Release，Windows 11 22631、i5-14500HX、Node 24.18、非提权 WebView2，CDP 视口 1400×900、DPR 1。使用 `tests/.generated/qa-samples/mixed_500p.pdf`（753,871 字节，含 6000×4000 扫描图、矢量、旋转与 CropBox）。每轮使用全新 QA 数据目录和 WebView2 配置，避免恢复上次页码。预跑发现 CDP Enter 缺少回车字符，未触发表单提交，已修正[脚本](../tests/bench/qa02_pdf_bench.mjs)。预跑与恢复定位排查不计入以下统计。

| 第 250 页组 · 10 轮全部完成 | P50 | P95 |
| --- | ---: | ---: |
| 带 PDF 启动至首页高清图加载 | 444.18 ms | 517.53 ms |
| 按 `O` 至首张总览缩略图加载 | 187.86 ms | 198.41 ms |
| `Ctrl+G` 至第 250 页高清图加载 | 177.78 ms | 191.96 ms |
| 整树工作集（打开 / 快滑后 / 跳页后 / 关标签 2.5 秒后） | 388.59 / 424.60 / 463.25 / 419.89 MiB | 458.32 / 492.38 / 534.50 / 490.33 MiB |

- 每轮快滑 12 步，间隔 80 ms，停下 400 ms 后均有 28 张缩略图加载。总览共发起 428 个缩略图请求，快滑期间 CDP 记录 58 次取消（每轮 5–6 次），未测引擎实际停止时刻。10 轮关标签后均未再观察到 PDF worker，整树工作集按轮计算回落中位数 38.80 MiB，仍比打开时高 32.08 MiB。
- 另跳末页 3 次均成功，高清图加载 81.10–194.43 ms。临时旁路采样间隔中位数 47 ms，整树同步采样峰值分别为 441.01、451.54、446.27 MiB。工作集含共享页，分进程历史峰值之和不能当作同步峰值。时间含 CDP 轮询，按图像加载完成计，不代表屏幕合成耗时，也不适用 BOOT-02 无文件启动指标。
- 同进程追加 5 次开关对照（临时探针 `reopen.mjs`，报告 `cycles.json`）。每次回首页、打开总览、快滑、交替跳到第 250 / 500 页并关标签。5 次关后 2.5 秒整树工作集依次为 421.32、450.10、472.60、491.01、502.61 MiB，PDF worker 均已退出。末次关后约 30 秒回落至 444.91 MiB，其中渲染进程从 185.75 降至 137.09 MiB。观察到延迟回收，尚不能判断是否存在长期增长。
- 复测时仅使用独立 QA 构建，每轮在全新的 QA 标识目录下预置 `data/qa-only` 空文件，阻止旧数据导入。运行 `node tests/bench/qa02_pdf_bench.mjs --exe <QA-EXE> --pdf tests/.generated/qa-samples/mixed_500p.pdf --target-page 250`。本机报告在 `tests/.generated/qa02-c9c81e4/` 下的 `sample01–10.json`、`last01–03.json` 和 `peak1–3.json`，不入库。

<a id="boot-priority"></a>
### A0 · 打开文件前的两段等待（2026-12-19 用户结论）

1. **BOOT-03 · 缩短单次选择等待。** 轻量选择框已撤回，恢复原生系统选择框为唯一默认入口，保留防重复弹框与键盘自动重复忽略。本机首次可见约 200 ms，保留现状，不再继续优化；见[定位与验收](#boot-03)。
2. **BOOT-02 · 统一启动首页（2026-12-20 方案 A 调整）。** 为消除首次启动 Win32 原生简陋首页与 React 首页的割裂及功能断层（缺少收藏、筛选、`Ctrl+K`、会话恢复和 `OPEN-03`），经用户确认移除 `native_home.rs` 与 `home_paste.rs`，改由 `main_window.rs` 直接创建统一的 React 无边框主窗口，并按已保存/系统主题设置初始窗口背景色与早期 `data-theme`。此前 2026-12-19 的原生首页方案（收键 46.07/57.29 ms）作为历史记录保留。

按 ADR-010 **01、03、07、12、15–18**，涉及窗口和焦点的验证留在桌面端，使用独立 QA 标识和测试目录，记录耗时与计数。每次只验证一个变量，修复方案按工程契约 §8 确认后实施。

<a id="boot-03"></a>
#### BOOT-03 · 原生文件选择框优化（2026-12-19 暂停，以下为历史测量与方案）

**2026-12-18 修正（撤回轻量选择框）。** `7aee1d2` 曾把 `Ctrl+O` 改为默认打开轻量选择框，首次可输入从约 267 ms 降到约 64 ms，但以牺牲系统选择框的目录导航、快速访问、多选、搜索和历史位置为代价，并增加了用户额外操作。经用户确认，撤回轻量选择框及其专用 `picker_list` 接口，恢复 `Ctrl+O`、首页、顶栏、菜单与失败重试直接打开系统文件选择框；保留防重复弹框与键盘自动重复忽略，系统原有交互完整保留。本次未新增依赖、迁移或后台预热。

**修正目标与验收标准**：

| 指标 | 目标 |
| --- | ---: |
| 首次打开系统选择框可操作 | < 150 ms，争取 < 100 ms |
| 再次打开可操作 | < 100 ms |
| 额外操作次数 | 0 |
| 原生文件选择功能 | 完整保留 |
| 对冷启动的影响 | 无明显回退 |

**优化顺序（每项先独立验证收益，保留完整系统交互，不新增第三方依赖）**：

| 优先级 | 优化方案 | 目的 |
| --- | --- | --- |
| P0 | 分段测量快捷键、IPC、线程创建、系统框初始化 | 找到真正耗时点 |
| P1 | 直接调用 Windows `IFileOpenDialog` 做对照 | 验证现有插件调用链开销 |
| P2 | 复用专用 STA 线程 | 减少重复线程及 COM 初始化 |
| P3 | 应用空闲后预初始化原生对话框 | 尝试降低首次弹框等待 |
| P4 | 排查 Shell 扩展、目录枚举和历史位置恢复 | 解决异常长尾延迟 |

预初始化不得拖慢启动或抢占窗口焦点。若绝对目标不可达，如实记录瓶颈，不通过改默认入口规避。

**P0 分段测量工具（2026-12-18 已提交）**：桌面壳新增 [picker_trace](../apps/desktop/src-tauri/src/picker_trace.rs)，仅在 `OMNIVIEW_PICKER_TRACE` 环境变量下记录命令进入、阻塞线程调度、插件调用边界与原生 `#32770` 对话框创建/可见/前台时间戳；watcher 观察到位后自动 `WM_CLOSE` 关闭对话框，使 `pick_file_uris` 返回并向 stderr 输出一行 JSON，不记录路径、URI 或正文。[驱动脚本](../tests/bench/windows_picker_stages_bench.mjs) 经 DevTools 协议发送 `Ctrl+O`，将按键时刻与壳内时间戳对齐，报告各段 P50/P95。QA 构建通过 `additionalBrowserArgs` 固化调试端口（`target/picker-p0-qa.conf.json`，不入库）。

**P0 分段实测（2026-12-18）**：QA Release（`.qa` 标识，隔离配置，无调试端口对选择框的影响），新进程首开 5 次，从壳内命令进入起计，单位 ms，P50/P95。

| 阶段 | P50 | P95 | 说明 |
| --- | ---: | ---: | --- |
| keydown → command_entry | −3.52 | −2.57 | 负值来自两进程时钟偏差，实际 ≈0；IPC 可忽略 |
| command_entry | 0 | 0 | 锚点 |
| blocking_start | 0.04 | 0.15 | tokio 阻塞线程调度，可忽略 |
| plugin_call | 0.04 | 0.15 | 插件调用边界 |
| dialog_created | 8.53 | 11.09 | STA 线程 + `CoCreateInstance` + 窗口创建 |
| dialog_foreground | 45.26 | 47.77 | 对话框取得前台焦点 |
| dialog_visible | 224.88 | 226.75 | `IsWindowVisible` 变真 |
| plugin_return | 329.86 | 336.07 | 含自动关闭后的析构，非打开耗时 |

**P0 结论**：快捷键、IPC、阻塞线程调度与插件调用链合计 ≈0–10 ms，**不是瓶颈**；主要耗时集中在 `dialog_created → dialog_visible` 的约 216 ms，即 `IFileOpenDialog::Show` 内部初始化（Shell/COM 初始化、目录枚举、历史位置恢复与 Shell 扩展）。据此，P1（直接 `IFileOpenDialog`）与 P2（复用 STA 线程）预期收益有限，**优先投入 P4（Shell 扩展/目录枚举/历史）与 P3（空闲预初始化）**。原始报告 `tests/.generated/bench/picker_stages.json` 不入库。计时口径与历史 815 ms / 103 ms 探针不同，仅用于归因，不作为绝对目标比对。

**P3/P4 验证结论（2026-12-18）**：

- **再次打开可操作 < 100 ms 已达成**：同一进程内第二次 `Ctrl+O` 的 `dialog_visible` P50 ≈ 83–94 ms（首次打开后 Shell 基础设施已驻留）。
- **首次打开 < 150 ms 未达成，且不因应用侧因素可控**。逐项排除：
  - **目录**：空目录、2000 文件目录、Documents 对 `Show` 时长影响 ≈0（[p4 探针](../tests/bench/windows_picker_p4_probe.py)）。
  - **历史/ClientGuid/NO_RECENT/SetFileTypes**：独立探针各约 ±0–40 ms，不能解释应用的 ≈100 ms 增量。
  - **进程上下文（P3 关键验证）**：把对话框移到仅依赖 `rfd` 的最小独立进程（不含 WebView2/Tauri）后，首次仍 ≈196 ms、再次 ≈83 ms，与壳内一致——证明这 ≈200 ms 是 Windows 通用项对话框在本机的固有冷启动成本，不是 WebView2 或插件链开销。
  - **空闲预初始化（P3）**：预热 `Show` 对后续首次打开无收益（预热效果在约 1 s 内失效），且会抢占焦点/闪窗，判定不采用。
- **判定**：不通过改默认入口或弱化系统交互规避。首次打开维持原生系统选择框（本机 ≈200 ms，另一台实测 617 ms），再次打开 ≈83–94 ms。绝对目标「首次 < 150 ms」在本机不可达，如实记录；如需进一步压缩，需另立方案（如轻量外壳进程常驻 + 原生框回退，属新增架构，不在此项内默认实施）。

**同机轻量选择框 A/B（历史对照，该方案已撤回）**：Windows 11 22631，i5-14500HX，原生 A 与轻量 B 使用相同独立 QA 标识、预置空白测试标记、独立 WebView2 配置和临时目录，无调试端口。每组 10 对新进程，AB/BA 各 5 对，启动后等待约 1.6 或 4.6 秒，首次输入后取消，间隔约 350 ms 重开。下表从发送 `Ctrl+O` 到收到测试字符，单位 ms。A 观察前台原生编辑框并确认字符长度，B 用 Windows UI Automation 找到可见筛选框并确认实际值。包含轮询耗时，不能等同于屏幕首帧时间或列完文件的时间。

| 场景 | 原生 P50/P95/最大 | 轻量 P50/P95/最大 | 每对缩短中位数 | 轻量更快 |
| --- | ---: | ---: | ---: | ---: |
| 首开 | 267.20/303.79/314.93 | 63.99/78.96/82.66 | 199.26 | 10/10 |
| 取消重开 | 162.93/181.01/183.30 | 33.61/37.32/38.14 | 128.94 | 10/10 |
| 空闲后首开 | 280.77/297.58/298.92 | 64.62/78.20/79.95 | 214.31 | 10/10 |
| 空闲组取消重开 | 159.36/173.10/175.58 | 37.81/47.40/48.71 | 119.81 | 10/10 |

正式对照共 80 次，输入失败 0，取消后主窗前台 80/80。B 首开检测到可见输入控件的 P50 为 43.92 ms，空闲后为 41.30 ms。原始报告为本次临时 QA 目录 `target/picker-qa-1847/{early04,idle04}.jsonl`，不入库。该提速以增加用户操作和弱化系统交互为代价，已按用户决定撤回。

**验证（本轮撤回与恢复）**：删除 `QuickPicker` 与 `picker_list` 契约，恢复原生入口并保留防重复弹框回归；`tests/bench/windows_picker_bench.py` 保留用于后续 P0–P4 原生测量。`cargo fmt --check`、`cargo clippy -p omniview-desktop --all-targets --features ipc-contract -- -D warnings` 通过；`cargo test -p omniview-desktop --features ipc-contract` 72 通过 / 6 忽略；`pnpm ipc:check` 生成检查 8 + 4 文件；`pnpm typecheck` 通过；`pnpm test` 86 文件 828 项通过；`python tests/scripts/check_architecture.py` 0 违规。待用户确认后推进原生优化 P0 分段测量。

**以下为原生选择框定位与对照的历史记录（撤回前后均有效）。**

**可确认的范围**：[App](../apps/desktop/src/App.tsx) 的 `handlePickFiles` 在选择完成后才进入批量文档打开。[桌面多选命令](../apps/desktop/src-tauri/src/commands/system.rs)调用 `tauri-plugin-dialog 2.9.0` 的 `blocking_pick_files`，经 `rfd 0.18.0` 在独立 STA 线程执行 `IFileOpenDialog::Show`，当前未指定 owner。系统选择框创建至可见阶段已有大量线程 CPU 开销。尚不能归因到某个 Windows 组件或具体驱动，也没有证据表明调整文档解析、IPC 或线程调度就能解决。

**应用内复核**：基线 `c837227` 与 BOOT-01 的 `1c92d58` 应用代码相同。临时插桩 QA 构建启动报 WinError 786，未取得该构建的样本。改用已有隔离 QA 原版 `target/boot01-qa`。`Ctrl+O` 两次新进程各开三次，重开 4 次的可见 P50 为 629.84 ms，对话框线程 CPU P50 为 476.56 ms。另一次逐阶段采样中，3 次重开分别在 619/563/670 ms 可见，线程内核态 CPU 359/359/313 ms、用户态 78/63/109 ms。读计数来自整个 QA 主进程，并非物理磁盘计时。此组发键时应用不在前台，仅作耗时定位。

同一 QA 二进制内，从自动化发出命令起，对照应用多选命令和插件自带多选命令，后者显式绑定主窗。8 次新进程，首开各 4 次，每进程再按 ABBA 或 BAAB 重开 4 次。按 PID 核对归属并取消。两入口的命令实现也有差异，不能视为严格单变量；前台样本只按发起前已在前台的子集计算。

| 入口 | 首开可见 P50 | 重开可见 P50/P95/最大（各 16 次） | 重开线程 CPU P50 | 实际有 owner | 前台子集看见编辑框获焦、取消回原进程 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 应用 `pick_file_uris` | 617.99 | 428.19/948.44/1129.01 | 343.75 | 0/20 | 7/7 |
| 插件 `open` 多选 | 640.34 | 463.44/979.80/1123.24 | 343.75 | 20/20 | 8/8 |

**独立原生对照**：同机 Python 标准库调用 Windows 对话框，按 Win32 窗口可见计时，单位 ms。探索轮中默认目录与指定本地空目录 P50 为 352/341 ms（7/6 次），复用 STA 为 331 ms（5 次）。下表为另一次同宿主、相同父窗口、指定同一空目录、每次新 STA、预热后正反序交替的结果。每项 10 次，均观察到前台编辑框焦点及取消回原进程，未选取真实文件。仅最后两行是只切换 `OFN_EXPLORER` 的严格对照。结果不等同于应用内首开收益。

| 方案 | 可见 P50/P95/最大 | 线程 CPU P50 | 进程读取次数 P50 |
| --- | ---: | ---: | ---: |
| `IFileOpenDialog` 多选 | 356.79/403.05/412.87 | 273.4 | 976 |
| 同上，隐藏固定位置 | 326.64/458.55/521.06 | 250.0 | 6 |
| `GetOpenFileNameW` 资源管理器式多选 | 335.90/379.63/393.80 | 273.4 | 976 |
| 同上，旧式多选 | 129.78/149.80/158.09 | 101.6 | 2 |

**决策依据**：资源管理器样式对本机重开耗时有显著影响，减少读取次数本身没有同等收益。旧式对话框虽快，但[微软文档](https://learn.microsoft.com/en-us/windows/win32/api/commdlg/ns-commdlg-openfilenamew)明确其多选以空格分隔且对含空格名称使用短文件名，不能直接替换现有入口。临时探针已移除，未改产品运行逻辑。焦点观测不等同于真实键入，需在前台实测。

**原生探针阶段范围（历史）**：保留 `Ctrl+O`、首页及菜单原有系统多选交互，在允许性能采样的 Windows 环境用 WPR/WPA 对照慢、快样本，按 QA 对话框线程分解 CPU 热点、调度等待和 I/O，汇总仅保留耗时与计数。先针对占比最高的可控环节做一个 QA 变量，在同目录和相近负载下交替测首开、空闲后首开、取消重开各至少 10 对。每组分别验可见、前台、实键输入、取消回焦及含空格长文件名多选；不接受以牺牲文件选择正确性换取提速。范围为 `tests/bench`、桌面壳 `commands/system.rs` 及前端重复触发保护和回归测试，不新增发布依赖或改变 IPC。修复选型须结合热点证据确认。

**源码复核与选型（基于 `1847bc0`）**

- **控制对话框状态。** Windows 通常[按可执行文件名保存上次目录、窗口位置和大小](https://learn.microsoft.com/en-us/windows/win32/api/shobjidl_core/nf-shobjidl_core-ifiledialog-setclientguid)。独立 Tauri 标识不足以证明系统对话框状态隔离。先在隔离 Windows 测试账户下用同一 QA 程序、相同目录和视图复测，避免读写日常使用的对话框历史。仅当热点指向历史位置恢复时，在独立原生探针中对照默认状态与固定测试 `SetClientGuid`，不清空用户历史。
- **按热点决定改法。** 依照《Systems Performance》§5.4.2 与 [WPA 关键路径分析](https://learn.microsoft.com/en-us/windows-hardware/test/wpt/cpu-analysis)，区分运行、就绪和阻塞。若耗时集中在目录枚举，对比同一位置不同文件量，再评估起始目录策略；若集中在外部 Shell 扩展，先在干净环境复核，不改系统策略。若主要是系统界面固定开销，保留完整多选，用已有 `Ctrl+K` 最近文件和拖放绕开高频等待，任何默认入口变更另审。
- **重复触发保护（待验收）。** [App](../apps/desktop/src/App.tsx) 在共享入口同步检查选择请求，返回或抛错均释放。`Ctrl+O` 忽略键盘自动重复，取消时不进入批量打开。保护只持续到系统选择结束，拖放、外部启动与文档加载互不阻塞。[回归测试](../apps/desktop/src/__tests__/shellHardening.test.tsx) 挂起首次调用，两次快捷键加首页、顶栏和菜单各一次，修复前调用 5 次，修复后 1 次。已覆盖取消重开、失败重试、长 URI 多选与前一份仍在加载时重新选择。

**独立原生复测（2026-12-18）**：`rfd 0.18.0` 的 `build_pick_files` 直接写入多选标志。[微软建议](https://learn.microsoft.com/en-us/windows/win32/api/shobjidl_core/nf-shobjidl_core-ifiledialog-setoptions)基于原选项修改。[QA 探针](../tests/bench/windows_picker_bench.py)据此对照覆盖（A）与保留（B）默认选项。两边均启用多选、禁止加入最近项目、使用相同测试 GUID、空目录、无父窗口和新 STA。每对交替 AB/BA，两轮各 10 对，合计 120 次可见后取消，0 失败。单位 ms，从调用 `Show` 起，取窗口可见标志，约 2 ms 轮询。空闲组为新进程等 3 秒，重开组在同一进程取消首开后立即再测。

| 场景 | A 可见 P50/P95/最大 | B 可见 P50/P95/最大 | 配对 B−A 中位数 / B 更快 |
| --- | ---: | ---: | ---: |
| 首开 | 103.08/140.29/146.68 | 102.98/107.44/109.81 | +0.04 / 10 次 |
| 空闲后首开 | 103.98/112.65/120.33 | 102.93/106.19/108.14 | −1.10 / 13 次 |
| 取消后重开 | 62.00/70.83/89.23 | 61.23/67.37/67.97 | −2.32 / 12 次 |

首开 P95 有差异，配对中位数接近轮询粒度，两轮方向不一致。暂不替换原生实现。另用临时探针预填两个含空格的长文件名（含中文），两组选取结果与规范化目录下的完整路径逐字一致。该验证未模拟真实键盘。探针运行在独立 Win32 桌面，共用当前 Windows 账户，未切换前台；线程 CPU 有约 15.6 ms 量化，不能把零读数当成零开销。与应用内从按键起计的历史数据不可直接比较。

**复测与验收**：`py -3.12 tests/bench/windows_picker_bench.py --pairs 10 --out tests/.generated/boot03-repeat.json`（使用新报告名）。两轮报告为 `tests/.generated/boot03-{options,paired}-1847bc0.json`，不入库。前端类型检查、86 文件 829 项测试及架构检查通过。原生探针只验证 Windows 选项，不覆盖上方新版应用实测。

<a id="boot-02"></a>
#### BOOT-02 · 统一 React 首页与冷启动分段

**2026-12-21 · 方案 C（用户确认，仅优化应用侧）。** 遵循 ADR-010 01、03、07、12、15、16、18；桌面壳与前端负责启动和视图装载，偏好仍由引擎管理。无新依赖、常驻线程、数据库迁移或命令变更。

- **A · 首屏拆包。** 目录视图、设置、关于、快捷键帮助首次使用时加载，按窗口共享模块；局部失败可重试，加载中 Esc 可取消弹窗。`Ctrl+K`、收藏和最近列表仍在首页。保留单独分屏的内容、焦点和关窗生命周期。
- **B · 外观去重。** 主副窗共用 `apply_initial_appearance`，标题只反序列化 `app.name`，首个命中即停；标题回退不改变界面语种。按清单验证注入的语种，首帧前设置词典与主题。有效时少读 `locale`、`theme` 两次 IPC，缺失时各自回退。
- **C · 任务时序。** 首次打开命令面板或目录时才读快速访问，共享在途请求，读取期间的固定及历史变化按序应用。启动批次与恢复合并为一次最近列表刷新，副窗不取恢复快照；赞助位配置推迟至首帧后至少 1,500 ms。启动探针区分 `setup_enter`、`window_prepare`、`window_and_webview`、`setup_complete` 和前端监听就绪、会话就绪；另记 `main_to_interactive_ms`，绝对目标仍从发起创建进程计。

**实测。** 基线 `a1a2fb5`，Vite 生产构建按入口及 App 的静态依赖去重（不含词典、CSS、延迟模块，非 gzip）。App 主包 348,781 → 225,882 B（−35.24%），首屏静态 JS 740,518 → 617,749 B（723.16 → 603.27 KiB，−16.58%）。目录视图、设置、关于、快捷键帮助独立分块分别为 96,162 / 22,853 / 2,064 / 5,770 B。Windows x64 `target/boot02c-release` NSIS 9,189,770 B（8.76 MiB），相对本机已有同版本安装包 +3,790 B；LZMA 载荷 8.53 MiB，体积门禁通过。

**验证与边界。** 类型检查、双端 IPC 生成核对（8 + 4 文件）、Vitest 全量 124 文件 1,166 项、`cargo fmt --check`、桌面 Clippy（含 `ipc-contract`）、桌面 `ipc-contract` 测试 103 通过 / 6 默认忽略，架构、七语种与 Python 32 项通过。异步弹窗测试等待控件出现，25 文件批次断言刷新一次；目录输入测试将事件至 React 提交置于同一计时段，仍要求 <50 ms。此前隔离基线启动被系统策略阻止（WinError 786），本次未取得配对 WebView2 启动、首次面板耗时和空载 RSS。构建字节数不能等同于启动时间或 `<300 ms` 达标。待可运行隔离环境按下方验收标准完成同机 A/B 和[人工 QA](manual-qa.md)。

**以下为历史启动方案和测量记录。**

**2026-12-20 · 用户决定（方案 A）。** 实机体验确认 Win32 原生首页与关闭标签后的 React 首页外观与功能严重割裂（缺少收藏、最近筛选、`Ctrl+K`、主题、会话恢复与 `OPEN-03` 预览接收）。经用户批准彻底移除 `native_home.rs`、`home_paste.rs` 与 `tests/bench/native_home_boot.py`，新建 `main_window.rs` 在启动时统一创建无边框 React 主窗口，并在创建前依据 `theme` 偏好与 Windows 系统主题设置原生背景色及注入早期 `data-theme`，消除首帧白屏与亮暗闪烁。以下保留 2026-12-19 历史测量数据供对比。

**背景。** [BOOT-01](#boot-01) 首页可交互 P50/P95 为 3,510.50/6,451.16 ms，进入 Rust `run()` 前约 890 ms，`run()` 到当时的 setup 入口约 2,355 ms。那一组测于另一台电脑：Windows 11 x64 10.0.26100，Intel Core i5-13420H，并且开了调试端口。那些绝对时间只描述那台电脑。本机单独作为基线。

**本机方法。** Windows 11 专业版，内部版本 22631，Intel Core i5-14500HX（14 核 / 20 线程）。隔离标识 `com.omniview.boot02.qa` 的 Release，无调试端口，无文件参数。数据目录里预先放了一个空文件，壳因此不会从本机 `com.omniview.app` 复制已有书签和会话。WebView2 配置在 1 次预热和随后 10 次新进程之间保留。10 次都得到启动阶段，0 次进程失败。时间从发起创建前起算。原始报告 `tests/.generated/bench/boot02-local.json`（不入库）。这份报告里的 `spawn_call_ms` 是等追踪结束后才读取的，不能当成创建进程调用本身；进程创建到 `main` 看 `main_ms`。脚本里该字段已改为创建调用返回后立即记录，尚未用新字段重跑。

下表单位 ms，列为 P50/P95。累计列是同一次启动的时间戳中位数。阶段列是相邻标记之差。不要把各阶段的 P50 相加。

| 里程碑 | P50/P95 |
| --- | ---: |
| `main` 入口 | 7.29/9.05 |
| 窗口可见 | 25.79/32.44 |
| 首个 WebView2 子进程 | 37.44/47.19 |
| 运行时与插件初始化 | 5.75/10.69 |
| 事件循环与 WebView2 创建合计 | 164.36/169.91 |
| setup 结束 | 181.15/189.47 |
| 导航开始 | 190.87/200.76 |
| 导航结束 | 200.46/209.80 |

插件注册、`main` 到 `run()`、附件清理（0.11/0.12）、宿主（0.87/0.96）、引擎（1.77/2.09）、热键（0.43/0.55）和状态挂载（0.01/0.02）都远小于上面这一段。Tauri 2.13.0 在用户 setup 之前创建窗口；Wry 先建 WebView2 环境再创建控制器。环境和控制器仍在 164 ms 这一段里面，这次没有拆开。

空载 3 秒后主进程工作集 P50/P95 为 26.10/26.14 MiB，私有字节 7.40/7.86 MiB，低于 70 MiB。WebView2 六个进程工作集之和为 300.54/320.58 MiB，含共享页。

**可操作与栈。** 无调试端口时读不到页面里的 `interactive` 标记。10 次里 3 次确认命令面板收到字符 `a`，从发起创建起 301.25–359.15 ms（P50 357.07）；发键到确认字符 P50 106.94 ms。另外 7 次已经找到按钮并发出 `Ctrl+K`，2 秒内焦点控件不是输入框。测量时本机已有一个从资源管理器打开的正式实例，前台焦点可能不在 QA 窗口上。这 3 次说明有的启动能在大约 0.3–0.4 s 接受输入，样本太少，也不能把自动化往返算进产品时间。另一次启动采样主线程，不计入 10 次：3 个样本都落在 `ntdll.dll`，没有挂起或取上下文失败。原始栈槽分不开环境与控制器，164 ms 保持合计。

**用户决定（2026-12-19）。** 目标是每次新进程都在 300 ms 内可操作，不改用「关窗后从托盘再打开」来达标。本机另测了一个不加载 WebView2 的原生窗口，预热后 10 次：进入 `main` P50/P95 4.79/5.90 ms，窗口显示 19.84/23.19 ms，窗口过程收到按键 26.40/28.25 ms。因此这台电脑上，从发起创建到能收键，裸原生窗口大约 26 ms，当时带 WebView2 的首页导航结束大约 200 ms，中间主要是 WebView2。上一台电脑在调试端口下进入 Rust 前约 890 ms，无调试端口时窗口出现后到 setup 仍约 1 s；那台机器没有重测原生窗口。原生首页能去掉 WebView2 这一段，去不掉杀毒或磁盘把进程挡在 `main` 之前的时间。占位画面、托盘预热和登录自启不拿来宣称冷启动达标。300 ms 的起点仍是进程创建。

**已实施的范围。** 只改桌面壳。`tauri.conf.json` 的窗口列表为空，启动时不创建 WebView2。原生首页是壳内 Win32 窗口：打开按钮、`Ctrl+O`、最近文件只显示名称。文案从现有词典读取。选中文件，或启动参数里已有文件时，才用现有 `WebviewWindowBuilder` 创建标签为 `main` 的 React 查看器。核心 crate 不引用 Win32，无新依赖。

**本机复测（原生首页）。** 同一台 i5-14500HX、Windows 11 专业版 22631。标识 `com.omniview.boot02.qa` 的 Release，无调试端口，无文件参数。数据目录预先放空文件 `boot02-empty`，测完删除该 QA 目录。预热 1 次后 10 次新进程，10 次都向类名 `OmniViewHome` 的顶层窗口投递 `WM_KEYDOWN`（虚拟键 `A`，不是 `Ctrl+O`），0 次未收到。墙钟从发起创建前到读到 `native_home_key` 为止，含进程创建前的时间和少量管道延迟。进程内 `elapsed_ms` 从进入 `main` 后的起点起算。原始报告 `tests/.generated/bench/native-home-boot.json`（不入库）。

| 里程碑 | 墙钟 P50/P95 | 进程内 P50/P95 |
| --- | ---: | ---: |
| 窗口已显示 | 43.53/54.57 | 36.13/48.07 |
| 窗口过程收到按键 | 46.07/57.29 | 38.99/50.82 |

收键墙钟最小/最大为 40.21/58.56 ms。预热那一次墙钟 69.71 ms，不计入这 10 次。另一次用已存在的文本文件启动：出现 `msedgewebview2.exe` 后代，可见顶层窗口类名属于 Tao/Tauri，其中没有 `OmniViewHome`。

这组数字只描述这一台电脑。原生首页去掉的是本机此前约 164 ms 的 WebView2 创建。杀毒软件或慢磁盘仍可能把进程挡在 `main` 之前。上一台 i5-13420H 没有重测。带文件参数的启动仍会创建 WebView2，那一条不计入这 300 ms。不能据此说大部分电脑都在 300 ms 内打开。状态：本机原生首页已落地，用户已验收。

**本次改动与验证。** 追踪只在 `OMNIVIEW_BOOT_TRACE` 设置时生效（`enabled()` 已缓存至 `OnceLock<bool>`）。启动追踪先按 Tauri 2.13.0 把 `Builder::run` 拆成 `build` 再 `run`。原生首页、空窗口列表和词典资源在同一次交付里接上。审阅修复：`RefCell<HomeState>` + 短作用域借用移除全局 `IN_WND`、`wnd_proc`/`child_proc` 入口包 `catch_unwind`、销毁时清理子控件子类指针、`deliver_uris` 复用 `ExternalUriQueue` 避免异步选框竞态丢文件、`present_home` 仅在 `close_to_tray` 开启时建托盘、补 `Tab` 切焦 / 按钮 `Enter` / `WM_DROPFILES`、`present_viewer` 仅读 `locale` 与标题、`LocaleBundle` 复用单次 `chain_for`、`CARGO_MANIFEST_DIR` 仅在 debug/test 启用；并同步 `AGENTS.md` §2 例外说明。未改 IPC、SQLite 和 React 首页逻辑，无新依赖。`cargo test -p omniview-desktop --lib` 75 项通过、4 项忽略，`cargo clippy -p omniview-desktop --all-targets -- -D warnings`、`rustfmt --check`（改动文件）与 `python tests/scripts/check_architecture.py` 通过。未跑全工作区测试、前端测试和安装包体积检查，也未重编 QA 二进制重测上述审阅修复。正式实例使用的 `target/release/omniview-desktop.exe` 未替换；此前基准 QA 二进制在 `target/boot02/release/omniview-desktop.exe`，旁边有 `locales/manifest.json` 和 `resources/pdfium.dll`。

<a id="boot-01"></a>
### BOOT-01 · Windows 启动基线与版本对照（2026-12-18）

**结论**：六个场景两版冷启动到可交互的 P50 均超过 300 ms。WS-08 首页主进程空载工作集 P50/P95 为 62.94/65.71 MiB（最大 65.97），首次运行 62.64/63.14 MiB（最大 63.39），均低于 70 MiB。另计 WebView2 六个进程工作集之和，分别为 443.30/455.03、439.44/446.17 MiB，含共享页，不能当作进程树独占内存。内存于关闭命令面板、空闲 3 秒后采样。

**实测方法**：Windows 11 x64 10.0.26100，i5-13420H，Node 24.21.0，Python 3.14.8。WS-07 `9e51125` 为 A，WS-08 `1c92d58` 为 B；相同 PDFium、同一独占 `.qa` 标识、两版分别使用独立 WebView2 配置。每场景每版预热 1 次后交替 AB/BA 各 5 对，计入 120 次新进程启动、0 失败。启用本机调试端口，正式实例在运行，未清系统磁盘缓存；各场景分批运行，不能直接用场景间差值归因。独立 QA 版此次可运行。按 ADR-010 **01、12、15–18**，仅调整 QA 脚本，未改动应用启动逻辑及发布依赖。

下表单位 ms，均从发起进程创建开始计，列为 P50/P95。首窗为 [Win32 观察器](../tests/bench/desktop_redline_bench.py)按新 PID 观测到的首个可见顶层窗口；可交互为前端键盘处理器就绪后的帧标记；实际操作为 `Ctrl+K` 后输入框收到 `a`，含自动化往返；正文用查看器的首次内容绘制标记。最后一列为每对 B−A 可交互差的中位数及 B 更快的次数，不是两版 P50 相减。

| 场景 | A 可交互 | B 首窗 | B 可交互 | B 实际操作 | B 首篇正文 | 配对差 / B 更快 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 已有配置首页 | 3669.45/6407.17 | 1083.01/1827.67 | 3510.50/6451.16 | 3586.20/6637.89 | — | −332.40 / 7 次 |
| 带文本启动 | 1843.30/3262.09 | 347.16/528.54 | 1929.70/2737.19 | 2012.05/2812.17 | 2153.50/3000.55 | +93.14 / 3 次 |
| 带 500 页 PDF 启动 | 2285.15/2908.83 | 361.76/1432.44 | 2157.70/4499.54 | 2244.70/4570.74 | 3042.75/5699.27 | −73.80 / 5 次 |
| 三个旧标签并打开第四份文件 | 2352.75/5524.01 | 404.10/955.90 | 2198.00/3912.60 | 2279.30/3984.28 | 2431.85/4167.74 | −95.25 / 5 次 |
| 新配置，保留 WebView2 配置 | 1868.90/2364.22 | 306.40/484.11 | 1864.55/2679.77 | 1933.80/2751.36 | — | +172.80 / 4 次 |
| 首次运行，两种配置全新 | 1877.90/2404.53 | 448.42/603.51 | 1744.30/1858.73 | 1800.20/1921.76 | — | −211.15 / 9 次 |

**定位与边界**：B 首页到导航开始 P50 为 3296.00 ms，每次导航开始到可交互的间隔 P50 为 216.45 ms。进入 Rust `run()` 前 889.97 ms，`run()` 到 setup 入口 2355.44 ms（包含插件、窗口和 WebView 初始化），引擎 24.26 ms，附件清理 0.52 ms。阶段存在重叠，不能把中位数直接相加。独立 Release `bench_engine_startup` 15 组：新库 49.25/63.77 ms，再次建引擎 31.22/37.12 ms。各场景配对差有正有负，PDF 可交互 P95 由 2908.83 增至 4499.54 ms，须复测长尾；不能归因为 WS-08 或单一 WebView2 阶段。启动优化另归 BOOT-02。

**复测与报告**：[启动探针](../tests/bench/desktop_startup_bench.mjs)每次测量结束用 `history_get`、`history_apply` 和 `workspace_save` 设置下一轮快照，核对提交结果；不再通过 `prefs_set` 写受控键。确认标识未占用、无旧目录迁入；原始结果在 `tests/.generated/boot01-paired-1c92d58.json`（不入库）。复测用同标识构建的两份 QA Release，换用新的报告名：`node tests/bench/desktop_startup_bench.mjs --identifier com.omniview.boot01-1c92d58.qa --base target/boot01-base/release/omniview-desktop.exe --cand target/boot01-qa/release/omniview-desktop.exe --pairs 10 --out tests/.generated/boot01-repeat.json`。另核对实机首窗、命令面板输入、文本及 PDF 正文与四标签恢复，保留失败样本。

**BOOT-01 · 启动与首次选文件（2026-12-18 用户反馈）**：本机 `1c92d58` Release QA 已有配置、无文件参数，独立进程启动 10 次。按[启动探针](../tests/bench/desktop_startup_bench.mjs)从发起启动计，首页可交互 P50/P95 为 3,699/5,447 ms，命令面板实际收到输入为 3,774/5,552 ms。进入 Rust `run()` 前 P50 为 971 ms，`run()` 至窗口和 WebView 已创建的 setup 入口为 2,388 ms（含壳和插件初始化），引擎初始化为 26 ms。原始报告 `tests/.generated/boot01-1c92d58.json` 为启用本地调试端口的单版本测量，不能据此判定版本回退。

**启动补测**：上述双版本对照中，B 首页逐次计算首窗可见至页面开始导航，P50 为 2,129 ms，首窗至可交互为 2,337 ms。独立分段探针另测 B 无调试端口 5 次，首窗至 setup 入口 P50 为 1,056 ms，首个 WebView2 子进程创建至 setup 入口为 954 ms。两段重叠。无调试端口仍能复现秒级等待；此组未测页面可交互。

**选文件补测（B，独立临时 QA 探针）**：10 次新进程首页，5 次就绪后立即按 `Ctrl+O`，5 次等 3 秒再按，每次取消后重开一次。下表是从自动化发键起的累计 P50（ms）。观察 `pick_file_uris` 请求发出时间、该 QA 进程的 Win32 对话框线程创建时间及 `#32770` 窗口，向文件名框投递一个测试字符并确认长度变化后取消。字符接收不等于前台焦点；首开、重开各有 2 次在采样结束前未观察到对话框在前台。

| 场景 | 发出 IPC | 原生对话框线程创建 | 窗口已创建 | 可见 | 收到字符 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 首开 | 3.5 | 7 | 47 | 815 | 899.5 |
| 取消后重开 | 1 | 2.5 | 21.5 | 683.5 | 780.5 |

首开逐次计算窗口创建至可见 P50 为 764.5 ms。立即和等 3 秒两组首开可见 P50 分别为 872、794 ms。追加 4 次复测，最慢一次 67 ms 已创建、2,445 ms 才可见。另 3 次细查原生子控件，文件列表视图、导航树、弹框可见 P50 分别为 360、454、852 ms。独立 Tk 系统对话框对照（默认起始位置与指定本地空目录，交替各 5 次）可见 P50 为 195、232 ms；宿主、目录历史、负载不同，仅说明指定空目录未稳定提速。未定位到具体系统组件。下一步按同一目录、相同负载对比父窗口绑定，采样原生线程等待与文件 I/O。探针已移除，未改应用运行逻辑。


<a id="explorer"></a>
## 资源管理器（EXP，独立分支 `docs/resource-explorer-gate1-fix`）

设计、切片判据与 Gate 1 六项裁定见 [resource-explorer.md](resource-explorer.md)；本表只登记状态。基线回归清单与结果冻结在 `tests/bench/baselines/explorer-regression-baseline.json`（`bb9d2de`：Rust core 28 / engine 45 / vfs 12 / image 102 通过，前端纯文档回归 8 文件 106 通过）。

| 编号 | 优先级 / 规模 | 状态 | 任务与验收要点 | 前置 |
| --- | --- | --- | --- | --- |
| EXP-01 | P0 / 大 | 自测待人工 QA | **本地位置与目录读取**。`scan_dir` 局部错误语义（枚举/元数据/非 Unicode 跳过计数、两条列法统一）、`DirChildAttrs`（隐藏/系统/重解析/云占位/离线/未知，std 属性位 + Windows 重解析标签 FFI）、目录 URI 规范化与逻辑父级、引擎目录快照 + 窗口化 IPC（`explorer_locations/snapshot_open/window/close/continue/lookup`，CoreCommandMap 26→32）、独立 I/O 舱壁（2 并发 + 4 排队，慢盘不占文档池）、部分/截断/完整状态区分、精确名称单项查询、超限继续查找（更大预算重扫，状态不误报空）、常用位置/卷枚举（PlatformHost 可选能力，Windows FFI + Linux/macOS 实现）、内存预算常量（共享 48 MiB / 单目录 32 MiB / 临时 16 MiB + LRU 淘汰）、目录树生成器（可产 10 万项）。地址输入审定：原生临时输入成本高（需新建原生控件 + IME/补全/焦点全套），按 Gate 1 退路首版只开放面包屑与选择器，EXP-04 回审。授权信号审定：清历史/隐私为应用内信号（EXP-06a 立即撤下），卷移除/外部撤权无信号、靠复核发现（EXP-06a），本项不建信号机制。判据用例全过（局部错误/跳过/截断/精确定位、超限不误报空、图片相册共享扫描与同级 URI 回归、受控阻塞慢盘取消不阻塞文档打开）。Windows FFI/云占位/卷枚举未实机验证。 | ADR-005、ADR-010 |
| EXP-22a | P0 / 中 | 自测待人工 QA | **对照基线测量**。测量方法与脚本入仓（`tests/bench/explorer_bench.py`，§7 三档口径、外部开销单报、≥30 次交替）、三项相对目标任务脚本冻结（`tests/bench/explorer_task_scripts.md`）、Linux 内部计时基线入仓（`tests/bench/baselines/explorer-internal-linux.json`：1 万项快照打开 P50 62.6 ms / P95 80.9 ms、缓存窗口 P95 0.02 ms、外部开销 3.2 ms 单报；Windows Explorer 对照未测待实机）、`check_fitness.py` 增量 A/B 模式（开/关模块构建、300 KB 累计帽、raw 与 LZMA 双口径取差）。 | EXP-01 |
| EXP-02 | P0 / 大 | 自测待人工 QA | **目录视图**。`components/explorer/` 最小只读列表（引擎快照、渲染上限 500、无虚拟化）、目录与文档共用标签栏（目录新键空间 `dir-*`、不伪造 doc_id、不进快照/关闭栈/休眠/固定/分屏；栏内顺序文档在前目录在后为首版限制，EXP-03/05 统一）、§4.1 三种快照语义（纯目录窗不提交空集、关最后文档提交空集、目录切换不触发保存）、三入口分流（CLI/拖放收目录、文件选择器加选目录 `pick_directory_uri`、前端按目录 URI 分流）、首页/文件菜单/命令面板打开文件夹入口、`mode:explorer` 注册表维度起步（viewId 键空间、ADR-011 登记含 `explorer.previous_location` shell 作用域）、七语 `explorer` 词典。判据用例全过（共存/三语义/三入口/模式分发/超长名布局），纯文档回归套件不回归。桌面 IPC 生成器本机无法构建（缺 gdk），`generated/desktop/system.ts` 按生成格式手工同步、生成器代码已同步，待 Windows/CI 复核生成一致性。 | EXP-01、WS-05、KEY-01 |
| EXP-03 | P0 | 自测待人工 QA | **虚拟列表与选择模型定型**。引擎快照改为枚举序存储+视图顺序索引（u32/项），URI 惰性解析（`explorer_snapshot_resolve`，窗口不带 URI）、按位置键定位（`explorer_snapshot_locate`）；排序文件夹优先+宿主 collation 自然序+位置键收尾，≤5000 项直接排序首帧、>5000 临时顺序标注后稳定；前端虚拟列表窗口拉取（200/窗、详细/紧凑、aria-activedescendant）、选择模型集合+锚点+预算定型（≤10000 项且键字节≤2MiB，超限显式不截断，无剪贴板空字段）；内存压力回收（Moderate 淘汰至半预算、Critical 全清）。Linux 实测：10 万项合成目录打开 44ms、bytes_estimate 11,400,000（≤32MiB 单目录/48MiB 共享，跨窗 LRU 淘汰验证），窗口上限 2000 无全量 IPC，跨重排按位置键恢复不误选。判据用例全过。Windows 实机滚动/内存未验证。 | 见设计稿 |
| EXP-05a | P0 | 自测待人工 QA | **上一位置最小往返**。`explorer.previous_location` 命令（命令面板）+ 工具栏按钮，按稳定视图标识（文档 view binding / 目录 viewId）记录最近两处有效位置，单目录↔正式文档一步互切；预览激活、后台打开不记录，失败/取消不产生激活故不改序；失效/已关闭目标跳过并清除、不复活，关闭当前项回退不复活已关目录。判据场景测试全过（往返/后台/预览/关闭失效），纯文档回归套件 107 项全过。Windows 实机未验证。 | 见设计稿 |
| EXP-07a | P0 | 自测待人工 QA | **单目录输入筛选**。引擎侧筛选（空格交集、`*.pdf`/`.ext` 扩展名、glob、类型按钮 全部/文件夹/文档/图片/PDF/Office），窗口/locate 带 filter 参数，继续扫描批次沿用筛选；前端列表 type-ahead、筛选框（IME 组合不触发、组合结束才筛）、Space 分流（筛选激活时输入空格）、Ctrl+F 聚焦、Esc/清除定位选中项、扫描中显「已找到 N」不宣称无结果、mode:explorer 键位完整分发。Linux 实测：万项筛选引擎侧 7.4ms（debug 构建，≤30ms）、端到端 jsdom 输入到行可见 <50ms 断言。判据用例全过。Windows 实机 IME/时延未验证。 | 见设计稿 |
| EXP-06a | P0 | 自测待人工 QA | **单目录缓存恢复**。切走缓存场景（排序/筛选/选中/视口/焦点+引擎快照），切回按授权分档：普通本地同代次先恢复异步复核、卷代次变化/网络源只显骨架（无名称无计数）复核后恢复、清历史（recent_epoch 变化）/隐私开关（接现有 record-recent 设置）立即撤下、隐私模式切离即清、外部撤权/卷移除靠复核发现撤下、复核 1 秒超时隐藏。授权信号：Windows WM_DEVICECHANGE 子类化主窗口 bump 卷代次（cfg 门控、零新依赖；本机交叉编译缺 lib.exe 未验证）+聚焦/刷新复核兜底，引擎 `explorer_snapshot_revalidate` 只 stat 不读内容。Linux 实测：切回恢复 10 次 P95<50ms 断言（名称恢复单报 data-restore-ms，骨架不计），与筛选联测恢复。判据用例全过。Windows 实机卷移除/ACL 未验证。 | 见设计稿 |
| EXP-08a | P0 | 自测待人工 QA | **五格式换选预览**。显式 preview 宿主模式 + `ViewerHostModeContext` 边界门控（不写 ShellSlots 状态栏、不注册文档级命令/全局快捷键、禁用 viewerFlush/外部变更横幅、图片/PDF/Office 邻页预取抑制、精简工具栏）；方向键换选 100ms 防抖合并、单击直达、Space 放大/Esc 回列表、EPUB iframe 转发 Esc（markForwardedEventOrigin 跨 realm 识别）；引擎隔离（预览不进正式 MRU/不占 warm 预算/不替换活动文档、普通事件流排除预览 DocumentOpened/Closed、不触发 on_opened 文本稀疏索引）；占位/离线/重解析未解析目标只显元数据不回源、>256MiB 先显卡片手动加载；打开限流每视图 1 执行+1 可替换等待、全应用 2、正式打开丢弃等待预览不排队；预览不写最近/进度/关闭栈/快照、切离关闭会话。判据：引擎 100 次预览换选无普通事件/MRU/历史污染，前端限流/防抖/占位/放大用例全过。§7 Linux 实测（release 引擎预览打开 P50，OS 缓存热、10 次；不含 WebView 绘制）：文本 1MiB 0.87ms（目标≤100）、Markdown 512KiB 1.33ms（≤150）、JPEG 12MP 0.21ms（≤200，解码在查看器层未计）、PDF 100 页 0.20ms（≤300，渲染未计）、EPUB 10MiB 0.79ms（≤350）、Office XLSX 3.18MiB/10 万行 634ms（目标≤500，未达，样本行数重于 §7 5MiB 常规文档，待实机复测）。Windows 实机首屏/占位回源/焦点未验证。 | 见设计稿 |
| EXP-04 | P0 | 自测待人工 QA | **目录导航与历史**。懒展开导航树（常用位置/卷，点击名称进入、箭头只展开、子目录有界拉取不替换视图快照）、面包屑+同级目录下拉、后退/前进/上级+导航历史整体所有权（新导航成功才截断前进分支、失败/取消/慢盘切走 supersede 不吞历史、鼠标侧键、Alt+方向键）、地址定位回审：原生临时输入成本仍高（新原生控件+IME/焦点全套），按退路做受限相对补全（Ctrl+L 输入子目录名/..、建议来自有界子目录列举、绝对/盘符/UNC/反斜杠拒绝，裸路径不进状态/IPC/日志）、逻辑父目录上级语义、每目录快照身份使后退恢复不被引擎替换。判据：前进分支/失败不吞历史纯模块+组件用例全过（explorerStageB 5 项、explorer 21 项）。Windows 实机鼠标侧键/慢盘未验证。 | 见设计稿 |
| EXP-05 | P0 | 自测待人工 QA | **多目录切换**。多目录标签同名补父级、栏内顺序与开启顺序统一（viewOrder 归一+CSS order、文档拖拽同步、目录标签拖拽重排、溢出菜单覆盖目录标签）、上一位置多目录直达、后台打开（行中键/activate:false）不改上一位置与焦点、固定标签防误关（中键/关闭钮/菜单）、锁定根目录（离开另开标签、根内照常）、关闭与会话内重开（命令面板）、返回来源目录 explorer.return_to_source（工具栏+命令面板，来源关闭不伪造）、正式文档定位 explorer.locate（打开所在目录并按位置键选中）。判据场景全过（store/标签栏/中键用例）。Windows 实机未验证。 | 见设计稿 |
| EXP-06 | P0 | 自测待人工 QA | **缓存与现场恢复（完整）**。多目录缓存淘汰（前端场景缓存 16 个+共享 48MiB 字节预算 LRU、淘汰关引擎快照；引擎快照 LRU/压力回收沿用 EXP-03）、核验变更（引擎快照记目录 mtime，revalidate 返回 changed，变更后原地重扫保留排序/筛选/选择/焦点，手动刷新同口径；mtime 秒级粒度为已知限制）、权限撤销/磁盘拔出完整分档（本地同代次先恢复异步复核、网络/卷代次变化只显骨架、清历史/隐私立即撤下、外部变化复核发现撤下、1 秒超时隐藏）。Linux 实测：10 目录缓存切回名称恢复 P95 0.14ms（jsdom+mock 引擎口径，真实引擎见 EXP-22b）、后退同路径 ≤50ms 断言；授权分档用例全过。IPC DTO 新增 changed 字段，generated/core.ts 按生成格式手工同步。Windows 实机拔盘/ACL 未验证。 | 见设计稿 |
| EXP-07 | P0 | 自测待人工 QA | **输入即筛选（完整）**。本地化自然排序完整（宿主 collation+位置键收尾，file2<file10 用例）、筛选语法补全（引擎 type:/size:/ext:/hidden: 条件、未知大小不冒充零、无效条件按字面 token 不静默放宽、引号字面查找含空格）、条件 chips 可移除、无效条件可更正（type:img→type:image、size:10m→size:>10mb）或按字面查找、隐藏文件按真实属性显隐开关（showHidden 进窗口/locate IPC，generated 手工同步，会话缓存保留）；多目录与扫描中筛选沿用 07a 数值口径（已找到 N 不宣称无结果）。判据：引擎条件/隐藏/自然排序+前端 chips 用例全过；EXP-07a 端到端 <50ms 断言在并行负载下偶发抖动、单跑全过。Windows 实机 IME 未验证。 | 见设计稿 |
| EXP-08 | P0 | 自测待人工 QA | **跨格式连续预览（完整）**。SessionDemand 预览档位扩展（preview_doc_ids 需求层：可见预览 Moderate 受保护、离开需求 BackgroundDoc 裁剪+取消预取、Critical 全裁、正式需求上报不清除预览需求、预览-only 上报不清除正式焦点；generated 手工同步）、与正式实例共存（同文件正式打开优先原实例不抢标签、预览不挤占 warm 预算，引擎 100 次换选+档位用例）、双击/Enter 转正（正式重开+成功才关预览、指纹一致才迁移临时位置、失败保留目录选择与预览）、内容换代（size/mtime 代次变化重开预览不显陈旧正文）、返回原列表（上一位置/返回来源）。同步指纹凭 EXP-08a 实测决定不优化：预览打开 P50 0.2–3.2ms（Office 重样本除外）远低于首屏目标，跳过 sync_full_hash 收益不抵 FILE-04 版本核对风险，记录不改。判据 §3.4 EXP-08 行用例全过。Windows 实机双开/分屏未验证。 | 见设计稿 |
| EXP-09 | P0 | 自测待人工 QA | **快速访问**。固定目录（收藏，explorer.quick_access 偏好通道持久化、设备本地作用域注册、清历史不删）、最近位置（导航成功才记录、隐私模式不写且清除、清历史 epoch 变化清除、上限 20）、从本地文档定位（EXP-05 explorer.locate）、导航栏快速访问区完整（固定/最近/常用位置/卷，固定当前目录开关）。判据清历史/隐私/收藏保留用例全过。Windows 实机重启保留未验证。 | 见设计稿 |
| EXP-10a | P0 | 自测待人工 QA | **常用位置快速跳转**。Ctrl+K 聚合已打开位置/固定目录/允许的最近目录（隐私或清历史后最近立即消失）、同名显父级、已打开优先切换已有视图不重复开、固定/最近去重、无额外扫描（纯窗口状态）。判据用例全过。Windows 实机未验证。 | 见设计稿 |
| EXP-22b | P0 | 自测待人工 QA | **竞争力复测**。按 EXP-22a 冻结脚本 Linux 内部口径逐项出数据（release 引擎、30 次、外部开销 3.27ms 单报，结果入 tests/bench/baselines/explorer-tasks-linux.json）：万项目录定位返回 P50 28.66ms/P95 37.81ms（max 1930ms 为首轮冷样本）、10 目录缓存切换整组 P50 0.09ms/P95 0.14ms（单步 P95 0.01ms）、5 混合文件预览核对返回 P50 2.06ms/P95 2.79ms（txt/png/epub/xlsx/docx，PDF 因 Linux 无 pdfium 样本以 DOCX 替代并记录）；失败 0，RSS 8.3→13.5MB。Windows Explorer 对照未测、标待验证，不宣称相对目标达标；WebView 绘制腿与 OS 冷档未测。 | 见设计稿 |
| EXP-10 | P1 / 中 | 自测待人工 QA | **统一查找**。Ctrl+K 分组区分标签（切换）/收藏目录（打开）/最近位置（打开）/已加载目录文件（定位，子目录为打开）/最近文件（打开）/命令；已加载文件注册表只收目录视图已拉取的有界窗口（每视图≤2000、总≤10000、旧视图淘汰），输入纯窗口状态不触发扫描；同名文件显父级、已打开文档覆盖其已加载条目（只剩切换）、已打开目录覆盖收藏/最近重复项；每组显示上限（无查询≤8、查询时已加载≤20/收藏最近≤8/最近文件≤12）不互相挤占。判据用例全过。Windows 实机未验证。 | 见设计稿 |
| EXP-11 | P1 / 中 | 自测待人工 QA | **多列浏览**。上级→当前→选中子目录列/文件预览（Miller 列），每列有界窗口（≤500 项、抛弃式快照不替换视图快照）；左右键按逻辑方向跨层、上下键换项、Enter 进入/打开、双击同效；换祖先即代次+1 撤销旧分支在途请求（取消+迟到丢弃）；只显容纳层数（列宽 220px），窄窗保留当前（最深）列丢弃左侧祖先。判据用例全过。Windows 实机未验证。 | 见设计稿 |
| EXP-12 | P1 / 大 | 自测待人工 QA | **双栏浏览**。目录-目录/目录-文档/文档-目录组合（secondaryDirectoryViewId 与 secondaryDocId 互斥、复用 SplitPaneContainer 分屏命令：拖宽/键盘调宽/交换/退出）；工具栏「双栏打开」显式选目标栏，已有两文档时选栏替换该栏视图且原标签保留；各栏选择/历史/焦点独立（每目录视图独立 ExplorerView 实例与场景缓存、焦点栏决定标签选择落点）；每目录视图至多一活动预览（previewLimiter 每视图 1 执行+1 等待、全应用 2，目录与正式文档预算分开计）。判据用例全过。Windows 实机未验证。 | 见设计稿 |
| EXP-13 | P1 / 大 | 自测待人工 QA | **网格与缩略图**。图标网格虚拟化（可见区+邻近一行、滚出即卸载取消请求）；缩略图经不透明零拷贝资产路由 `explorer-thumb/{snapshot_id}/{view_index}`（受当前目录快照约束、无 doc_id、无任意 file:// URL、过期/越界拒绝）；图片 EXIF 嵌图优先（引擎零依赖有界解析 APP1/IFD1）、小图有界原图（≤4MiB）、云占位/离线/未知重解析不回源只显图标、解码失败退格式图标、换源以快照+位置键换元素无旧图、切回详细定位同一资源。偏离记录：PDF 低 DPI 首页需 pdfium 宿主端口（viewer-pdf 持有、引擎不得依赖查看器），本期 PDF 走低优先级请求后优雅退回格式图标，Linux 无 pdfium 同此路径，待宿主端口审定后补。判据用例全过。Windows 实机未验证。 | 见设计稿 |
| EXP-14 | P1 / 中 | 自测待人工 QA | **多选与上下文操作**。连选/多选沿用 EXP-03 模型（Shift 连选、Ctrl 多选、Ctrl+A、Shift+方向键），预算超限显式提示不静默截断；选择摘要与状态栏显数量/已知大小/未知项数（未知不冒充零）；右键菜单按 §4.4 可扩展动作骨架（打开/系统定位/复制名称/复制系统路径/属性，后期文件操作挂同一骨架、本期不实现标签与写操作）；复制系统路径经宿主边界新命令 explorer_copy_system_path（前端只传规范 URI、裸路径只在壳内物化写剪贴板、不回前端/IPC/SQLite/日志，桌面 IPC 生成器缺 gdk 手工同步 generated/desktop/system.ts）；属性面板只显元数据、未打开不建会话。判据用例全过。Windows 实机剪贴板未验证。 | 见设计稿 |
| EXP-15 | P1 / 中 | 自测待人工 QA | **固定预览与对比**。固定预览显固定名、列表选择与预览对象可不同、解固定跟随当前选择；切离按记录（位置键+内容代次）重开，版本不一致回首屏并提示、失效清除固定并提示。恰两份文本进已有文本 diff（compare 请求注册表由左文档查看器消费）、两份图片进已有图片对比（分屏+对比栏）、其余可读并排双栏；已打开实例复用、不覆盖其他标签阅读现场。判据用例全过。Windows 实机未验证。 | 见设计稿 |
| EXP-16 | P1 / 中 | 自测待人工 QA | **临时集合**。跨目录收集引用（右键加入、多选批量加入、URI 去重、上限 500），仅本窗口内存不持久化、关窗释放、不建占位 file_id（§4.4）；失效引用打开面板时有界核验并可见标记、可重试/移除；清空/移除只改集合不改源文件；集合内单击预览、按钮正式打开。判据用例全过。Windows 实机未验证。 | 见设计稿 |
| EXP-17 | P1 / 大 | 自测待人工 QA | **递归文件名搜索**。显式「包含子目录」才启动；引擎有界作业（目录 2 万/检查 50 万/命中 1 万）增量步进返回新命中、可停（取消后不完整标注）；目录链接/reparse 不跟随、已访问规范 URI 防环，跳过计数可见；已查范围/目录数/检查数/完整性标注，结果窗口化（每批 200）；返回保留查询（会话缓存）；独立 I/O 舱壁（1 并发）不占目录扫描与文档容量。core IPC 三命令经生成器同步，桌面命令已注册（桌面生成器缺 gdk 手工核对）。判据用例全过。Windows 实机未验证。 | 见设计稿 |
| EXP-18 | P1 / 中 | 自测待人工 QA | **超大目录与慢设备**。10 万项合成目录完整枚举+稳定排序 20 次 Linux 实测 P95 236ms（预算 2s，debug 构建）；跨批（3 万截断→continue 补全）排序在批次边界两侧正确；快照单目录/共享内存上限断言；挂起搜索只占搜索舱壁、目录扫描与文档不受影响，释放后占用归零（取消归零见 EXP-01 慢扫描用例）；超限后精确 lookup 与 continue 完整路径可用。真实慢盘/网络盘未验证。 | 见设计稿 |
| EXP-19 | P1 / 中 | 自测待人工 QA | **目录变化**。所有变化提示（窗口焦点/可见性恢复/重新激活/手动刷新，及未来事件源接口 DirectoryChangeSource）经 RefreshCoalescer 合并为单次复核、失败有界重试；本阶段不引入文件监听。变化后原地重扫、选择与视口按位置键锚点保留，并显目录专属变化提示（与已打开文档变更提醒分离）；失效撤下名称。判据用例全过。Windows 实机未验证。 | 见设计稿 |
| EXP-20 | P1 / 中 | 自测待人工 QA | **高级筛选与显示偏好**。大小/修改日期条件可视化构建器（运算符+值+单位/日期）生成可移除条件片，引擎新增 modified:/date: 日期语法；未知大小/日期标待判断、不冒充零/纪元；显示偏好（视图/密度/排序/隐藏）范围明确（全局/此目录）经 prefs 持久化、目录覆盖不外泄。判据用例全过。Windows 实机未验证。 | 见设计稿 |
| EXP-21 | P1 / 中 | 自测待人工 QA | **键盘与无障碍专项**。双栏 F6/Shift+F6 循环窗格焦点并落到目标栏主表面，分隔条键盘等价（方向键/Home）且 RTL 逻辑方向正确；列表/网格 aria-activedescendant+posinset/setsize 活动行、焦点可见轮廓与 forced-colors 高对比样式；Ctrl +/-/0 缩放 80%–160%；IME 组字期间不触发筛选；德语长文案+RTL 布局守卫用例。真实读屏/Windows 高对比未验证。 | 见设计稿 |

### EXP-23 · 资源管理器交互与现场恢复（2026-12-22，P0，自测通过，待人工 QA）

用户确认首批三项，依赖 EXP-02～06、12、21。按 ADR-010 01、07、08、15～17，由桌面工作区协调聚焦视图，目录现场只保留在当前窗口；沿用现有命令、VFS 和预览隔离，无新增依赖或 IPC。

1. **键盘与滚动**：目录模式拦截已消费按键的浏览器默认动作，列表和网格按实际视口移动，右键菜单独立收键、Esc 归还焦点。跨窗口块换选共享在途请求，排序/筛选换代后丢弃旧响应。
2. **聚焦视图**：关闭、刷新、标题、命令面板、首页与可见文档需求按聚焦窗格和实际内容分发；Ctrl+Tab、Ctrl+数字按混合标签顺序切换。重载与相册换图替换会话时保留标签位置。清理窗口卸载后的复制提示定时器。
3. **切回与关闭**：按 `viewId` 保留已提交的前进/后退历史、侧栏和预览显隐/宽度、分组折叠与缩放；按访问位置恢复列表/网格视口。关标签、清历史或关闭历史记录时使旧缓存写入失效，避免卸载时回存已关闭标签的快照。

**本地结果**：`pnpm --dir apps/desktop test --silent --no-color --maxWorkers=2 --reporter=dot`（两端 IPC 生成核对 8 + 4 文件，Vitest 124 文件 1,171 项通过）；类型、架构及七语检查通过。`tests/e2e/suites/explorer.mjs` 全部 21 条无头 Chromium + Rust 桥接路径通过，含菜单焦点、选中行视口、目录刷新与关闭、纯文档标签顺序、双栏、切回不重扫和关标签快照收支平衡。450 项首窗单次观察 91 ms，含桥接与轮询，不能替代 EXP-22 的正式版 P95。WebView2 实机操作见[人工清单](manual-qa.md)，安装包、RSS、帧率未复测。

**待另审**：递归搜索语法。旧 EXP-07a 的筛选计时断言实际在截断的 2,000 项快照上运行；EXP-06 的 jsdom 模拟切回没有独立验证后退 ≤50 ms，均待按设计稿口径复测。

### EXP-24 · 目录导航、首屏与连续预览（2026-12-22，P0，自测通过，待人工 QA）

依赖 EXP-01、04、06、08、23。用户确认五项；按 ADR-010 01、03、07～09、12、15～17，沿用现有 VFS、PlatformHost、IPC 与隔离预览。无新依赖、数据库迁移或通用磁盘读写接口。

1. **逻辑导航**：目录条目和地址补全统一按 URI 路径段构造，导航保留联接入口；快照复核比较两次 VFS `stat` 的规范目标，目标改指时失效。正式文件仍由 VFS 解析。
2. **此电脑**：引擎只为 `disk://volumes/` 提供宿主卷快照；卷项带宿主返回的 `file:` 根 URI，显示标签不参与目标构造，设备代次变化触发刷新。
3. **紧凑导航**：宽窗默认一行导航和筛选，类型/大小/日期按需展开，窄窗按实际列表宽度收起次要列。未选文件时不显示空白预览栏。
4. **首屏**：首次扫描与历史策略并行，侧栏位置独立加载、窗口内复用。缓存回访并行获取历史策略和快照复核结果，再恢复有效现场；聚焦、手动刷新重新枚举位置。
5. **预览**：首行仅为焦点锚点；单击立即显示元数据，停留 150 ms 启动正文，方向键连续换选合并 100 ms，Space 可直接加载。快速双击取消未开始的预览；已打开的隔离预览仍按正式流程重新打开。右键属性不创建文档会话。

**验证**：在 `perf/explorer-interaction` 合入 `master` 的 `ffb1cda`。`cargo fmt --check`、引擎 Clippy（所有目标、警告视为错误）、引擎单测 68/68（含 23 项 Explorer）、类型检查、架构及七语、IPC 8+4 文件核对通过。合并后 UI-01 的旧断言要求已缓存章节重复发 IPC，改验首行 0 → 6、目标正文与零重复读取；`pnpm --dir apps/desktop test --silent --no-color --maxWorkers=2 --reporter=dot` 最终 130 文件 1,213 项通过。资源管理器无头 Chromium + Rust 桥接 24/24，覆盖首项零打开、两次快速换选仅一次预览、快速双击单次正式打开、特殊字符往返、640px 窄窗和缓存切回不重复枚举。450 项首窗单次 96 ms，仅作观察；未测正式版 P95、安装包增量、RSS、帧率及真实设备热插拔。实机验收见[人工清单](manual-qa.md)。

### EXP-25 / EXP-26 · 虚拟视口与有界行缓存（2026-12-22，P1，自测通过，待人工 QA）

依赖 EXP-03、06、10、14、18、23、24。用户确认先做这两项。按 ADR-010 01、07、11、15～17，Rust 仍持有目录快照，桌面端只保留可重建的行窗口和选择摘要。无新增依赖、IPC 或持久化。

- **EXP-25 渲染隔离**：`ExplorerViewport.tsx` 统一列表/网格范围和滚动恢复，订阅本视图数据，行内滚动只更新像素偏移，越行才更新范围。列表复用重叠行，网格按实际窗格宽度计算列数。10 万项模拟目录中滚动 5 px 未重新格式化行，跨过一行仅新增一次日期格式化，列表与网格跨块滚动时侧栏、工具栏及已显示的预览各额外渲染 0 次。
- **EXP-26 缓存有界**：`windowCache.ts` 每个已挂载目录视图保留至多 10 × 200 项，优先保留可见块和焦点块；按需重取，旧排序/筛选响应不得回填。多选单独保存已知大小，回滚不丢摘要。`loadedFiles.ts` 增量登记最近加载项，单视图 2,000、窗口合计 10,000，打开命令面板才合成快照。清历史、关标签及隐私切离清除相应查找记录。缓存单测遍历 500 块并注入迟到回复，未超过 2,000 条；该上限指列表/网格行缓存，不代表进程内存上限。

**验证**：`pnpm --dir apps/desktop test --silent --no-color --maxWorkers=2 --reporter=dot` 最终 130 文件 1,215 项通过，IPC 核对 8+4 文件、类型、架构和七语检查通过。期间 EXP-07a 的 jsdom 筛选断言两次超出 50 ms；合并定位与窗口返回的总数/顺序更新，保留原阈值。窄窗测试等待侧栏实际收起后再点击。`OV_E2E_ROWS=100000` 的资源管理器无头 Chromium + Rust 桥接路径最终 24/24；1 万和 10 万项均经滚轮跨 13 块、回滚重取、选择和预览保持、无重扫、End 到末项并打开正确正文。首窗单次观察：1 万项 147 / 215 ms，10 万项 846 / 662 / 905 ms（不同轮次，含开发桥与轮询，非正式版 P95）。Windows WebView2 帧率、RSS、安装包增量另测；[人工清单](manual-qa.md)待验收。

### EXP-27～30 · 搜索、图片缩略图、目录页拆分与 Windows 基准（2026-12-22）

承接 EXP-25/26（`bf222b7`）。用户批准第 3～6 项，Windows 前台操作另约。按 ADR-010 01、03、04、07、11、12、15～17：搜索匹配归无头引擎，图片解码归格式 Provider，工作区协调目录现场与文档打开；未新增第三方依赖或数据库迁移。

| 项目 | 实施与实测 | 状态 |
| --- | --- | --- |
| EXP-27 搜索与筛选统一 | 递归步进与目录窗口共用 `CompiledFilter`；`search_start` 兼容可选类型与隐藏开关，隐藏关闭时不进入隐藏目录。支持仅按类型、引号字面量、条件和通配符。更换输入、停止、关闭及撤权时释放作业，拒绝迟到结果。真实树中 `*.txt size:>1b` 命中 3 项，切换图片类型为 0 项，清空文字后仅命中图片。 | 自测通过，待人工 QA |
| EXP-28 图片缩略图 | 现有快照路由复核条目，最多读取 4 MiB 原图；JPEG 优先有界读取 EXIF 嵌图。复用已注册图片 Provider，不建文档会话；≤8 Mi 像素、解码器分配限额 32 MiB、长边 180 px。每窗口最多 4 个已挂载卡片请求，引擎缩略图 I/O 并发 2。真实浏览器验证 8 张 1024×512 PNG 均输出 180×90；4096×2100 源回退图标，`doc_open` 增量 0。PDF 保持图标回退。 | 自测通过，待人工 QA |
| EXP-29 目录页职责拆分 | `useExplorerSearch` 管查询生命周期；`useExplorerNavigation` 管导航提交/回退；`useExplorerPreview` 管隔离预览会话、预算检查与迟到释放。`ExplorerView` 保留选择、现场、工作区打开及转正协调。覆盖失败导航保留前进分支、双栏独立、固定与转正预览、DE/FR/RTL 的长命中名。 | 自测通过，待人工 QA |
| EXP-30 Windows 对照 | Windows 11 26100、Release 无头内部基准：[完整结果与环境](../tests/bench/baselines/explorer-tasks-windows.json)。万项定位并返回 P50/P95 **15.23/20.19 ms**；10 个已访问目录切换整组 **0.04/0.17 ms**；TXT、PNG、EPUB、XLSX、PDF 预览开关并回列表整组 **48.60/61.09 ms**。每项 30 轮，失败 0；引擎测试进程峰值工作集 **16.98 MiB**，外部空进程启动单次 2183.84 ms 单报。原生对照记录工具按双方交替顺序校验 P50/P95、操作数和相对指标。 | 无头基准完成；原生对照待预约，不判相对达标 |

**回归**：Rust core/engine/image 201 项通过（另有 2 项原本指定 Release 单跑的图片计时探针）；相关 Clippy `-D warnings`、`cargo fmt --check`、前端类型及 IPC 8+4 文件核对通过。前端全量 130 文件 1,217 项通过：一次双 worker 的 dot 输出非零且没有失败摘要，保留原断言，串行及双 worker JSON 重跑均零失败。`OV_E2E_ROWS=100000` 的资源管理器 Chromium + Rust 桥接 26/26，含 10 万项滚动、预览转正与五格式正文。10 万项首窗 552 ms 为单次调试桥观察。架构与七语 0 违规，Python 守卫 33 项通过。共享 `target/`，未建独立 QA 构建目录。

**待测**：正式 WebView2 的滚动帧率、全应用工作集、安装包增量、原生 Explorer 对照及 OS 冷档不在上述内部计时中。原生验收入口见[人工清单](manual-qa.md)和[冻结脚本](../tests/bench/explorer_task_scripts.md)。

**2026-12-22 Windows 前台复测（`81fce59`，实机自动操作，非人工签收）**：Windows 11、Intel UHD、1920×1080 / 150% / 60 Hz、WebView2 159.0.4402.72。用本次 Release 链接产物和独立 QA 标识；原共享 EXE 正被使用，未关闭它。CDP 观察实际页面，Win32 发送滚轮、快捷键及输入法按键。证据位于本机 `tests/.generated/bench/`。

- **需修复：图片网格首次双击可能只预览，不正式打开（EXP-24/28/29）**。最大化，网格选文件夹使预览收起，等布局稳定，再在右侧图片卡片同一点双击（间隔 60 ms）。文件 `02-alpha.png` 首击后网格从 1062 缩至 612 CSS px，第二击和 `dblclick` 不再命中原卡片，原坐标落在预览工具栏；连续 **3/3** 未生成正式标签。Windows 输入事件、前后宽度及命中结果见 `native-24252.json`。列表中以同样原生双击打开文本，正文正确且只新增一个正式标签（`native-22704.json`）。本缺陷待修复和同坐标复测。
- **滚动、选择与焦点**：十万项目录固定预览，跨 13 个数据块到第 2640 行再回起点，三轮后仍为原两项、8 B 和原正文；原生 End 到末项。60 Hz 原生滚轮短样本中列表 162 个 rAF 间隔，P95 16.8 ms；网格 76 个，P95 16.9 ms（`native-7108.json`）。另一次网格采到单个 50 ms 长帧（`native-22496.json`）；rAF 是页面回调，不是显示合成层实呈帧率。双目录一侧滚动另一侧不动，文档＋目录分屏时 F6 后 Ctrl+W 只关闭被聚焦文档。中文输入法 `shi`＋空格提交「是」，组字按 Enter 提交 `shi` 而不误开行。Windows 隐藏属性目录实测递归命中从 3 项降为 2 项。
- **缩略图**：EXIF 方向 6 的 16×8 JPEG 显示为 8×16；透明 PNG 的 180×180 缩略图保留不同透明度（两点 alpha 34、213），正式查看原图宽 256。超预算 8000×8000 PNG 和损坏 PNG 回退图标。未测真实 OneDrive 占位文件。
- **内存要分口径**：不开调试端口、无文档首页，三次启动静置 6 秒主进程工作集 69.79 / 65.23 / 65.26 MiB（`native-idle-81fce59.json`）。`native-7108.json` 的三轮往返后，进程树工作集约 645 / 647 / 649 MiB；完成混合操作并关闭全部标签，主进程 98.25 → 73.89 MiB、进程树 815.86 → 737.17 MiB（10 秒）。另一轮等待 30 秒后主进程 38.74 MiB、进程树 562.64 MiB。总工作集含 WebView2 子进程及可能重复的共享页，不等于独占内存；使用后回落有波动，未据此判定泄漏或长期达标。
- **原生对照未评分**：专用 Explorer 窗口预演未能稳定确认第二个目录标签已切换；本机 EPUB 的有效打开程序为「选择打开方式」，PNG 的默认打开程序查询未能解析。未改变系统关联，未取得三任务每侧 30 轮有效配对。120 Hz、OS 冷档及安装包增量仍未测。

### EXP-31 · 网格首次双击不因预览展开而丢失目标（2026-12-22，自动化通过，待实机复验）

修复上文 `81fce59` 的同坐标 3/3 复现。首击立即选中；只有网格预览即将展开或收起时延后布局变化。Windows 桌面壳在主／副窗口初始化时读取 `GetDoubleClickTime()`（本机 500 ms），其他宿主缺省 500 ms。第二次按下仍未释放时不移动卡片；原生 `dblclick` 走原有正式打开流程，取消待执行预览，不额外打开预览会话。换选、换目录／视图、筛选换代及撤权不会交付旧意图。键盘与不改变布局的文件换选沿用现有预览节奏。按 ADR-010 01、03、07、15，无新增依赖、IPC 命令或持久化。

**验证**：固定坐标 Chromium + Rust E2E 在旧版因第二击命中目标改变而失败；修复后 60 ms 和 380 ms 间隔（后者按住至 500 ms 后释放）均正式打开正确正文，`doc_open` 各增加 1 次。含该用例的 8 个目录场景通过。前端全量 130 文件 1,218 项通过，含 850 ms 自定义时限、快速换选、单击展开／收起和导航取消；长文件名布局、类型检查、IPC 8+4、Rust 格式、桌面 Clippy、窗口模块 6 项测试、架构与七语检查通过。

**实机边界**：独立 QA Release 已生成；同标识启动曾报 `WinError 786`，成功加载实际 WebView2 的尝试在前台窗口归属检查处停止（前台为 Windows `LockApp`），未向锁屏发送双击。上述 E2E 不是修复后的原生鼠标验收。可执行文件、词典和运行库保留于 `tests/.generated/bench/grid-click-fix-target/release/`，本次独立目录的 PDB、`.d` 已清理；共享 Cargo 中间产物复用 `target/`。未重测安装包增量或长期内存。解锁后复测步骤见[人工清单](manual-qa.md#exp-31--网格双击时卡片位置稳定)。

### EXP-32～37 · 使用体验收敛（2026-12-23，用户确认方案与顺序，连续实施）

承接用户实际使用反馈与代码审查。用户批准监听当前显示的文件夹（修订 [resource-explorer.md §4.4](resource-explorer.md#reserve)），预览固定占位，地址栏先做「粘贴路径并前往」，列表打字改为跳转、筛选归 `Ctrl+F`。不新增依赖与数据库迁移，不做文件写操作（Phase 2）。按 ADR-010 01、03、07、08、15～17。

| 编号 | 范围与验收 | 状态 |
| --- | --- | --- |
| EXP-32 标签与返回 | 文件夹标签菜单移出会裁切它的标签条，补关闭其他／右侧；从文件夹打开的文件排在该文件夹之后，关闭后回到它；连续跳转保留来源；「返回文件夹」带文字并绑定 `Ctrl+Shift+E`（可改键），在文件与文件夹间往返；固定的文件夹排到最前，切回时标签滚入可见区。 | 自测通过，待人工 QA |
| EXP-33 缺陷修复 | 排序偏好只在用户改动时保存，扫描沿用当前排序；复核慢只提示，得到明确失效才撤列表；集合与复制名称以所点行为准；首次方向键选中当前焦点行；变化提示随目录清除；筛选隐藏的项移出选择，清除筛选后恢复；修改日期按本地时区的一天匹配（前端传起止秒数，引擎保留 UTC 日期写法）。 | 自测通过，待人工 QA |
| EXP-34 预览 | 默认 60%、最多 75%，宽度与显隐随显示偏好长期保存；宽窗固定占位（多列视图和 560 px 以下窄栏除外）；右键走外壳统一文件菜单并含打开与刷新；链接在预览区内跳转、可后退，`Ctrl`+点击新开标签；图片前后切换带动列表选中项。 | 自测通过，待人工 QA |
| EXP-35 自动刷新 | 桌面壳 `dir_watch.rs` 用 Win32 变化通知监听正在显示的本地固定磁盘文件夹（单层，400 ms 合并，隐藏、切走、关窗即释放）；其余来源每 5 秒复核。前端读好新快照后一次换上，按名称保留选择、焦点与首个可见行；读取越慢间隔越长。预览文件写入稳定 1 秒后重载，焦点在正文时不打断。状态栏提供立即刷新、开关和更新时间，取代需手动关闭的提示条。新增桌面命令 `explorer_watch_directory`、`explorer_unwatch_directory` 与事件 `omniview://directory-changed`。限制：U 盘与网络盘靠文件夹修改时间判断，只改文件内容要手动刷新才可见。 | 自测通过，待人工 QA |
| EXP-36 布局与导航 | 新目录首屏读好后一次换上，150 ms 内保留旧列表但不可操作，更慢才显示加载；返回上级选中刚离开的文件夹；目录树逐层展开到当前位置并随标签保留；「粘贴路径并前往」由桌面壳读剪贴板并只返回 URI（`explorer_pasted_location`）；补全可用方向键选择；列宽可拖动或用键盘调整并长期保存；打字跳到名称，同一字母依次向下；右键增加默认应用打开与空白处菜单；网格文件名两行。无头 Chromium、300 项目录同机单次对比（切回 50 次、筛选 25 次），点击到可见 P95：切回 52 → 50/65 ms，筛选 29 → 25/26 ms，非正式版实测。 | 自测通过，待人工 QA |
| EXP-37 搜索与多列 | 搜索结果占用主列表位置，列出相对路径、时间与大小；筛选框与结果共用方向键、Enter 和右键；自动刷新不再使搜索重来。多列入口默认隐藏，已保存的多列偏好按列表打开；补齐筛选、排序、隐藏文件和刷新后再开放。 | 自测通过，待人工 QA |

**验证（2026-12-23）**：Rust 工作区、两端 IPC 契约、Clippy、格式、架构与七语、Python 33 项通过。前端全量 133 文件 1,265 项中 1,264 项通过，唯一失败 `logAnalysisP2.test.tsx`（日志书签时间差）经逐提交对照始于 `b365e4a`（BM-D），不属本批。**2026-12-24 更正**：产品无此缺陷。BM-D 起新增书签后会重读列表，真实引擎随之带回该行原文，测试模拟却返回空原文，时间差因此消失；已让模拟与引擎一致，断言未改，并新增真实引擎场景 `bookmark-log-deltas`（同时加 3 枚、重读、重开，连续 5 次通过）。前端全量 133 文件 1,293 项全部通过，下文各批所记的同一失败随之关闭。资源管理器及工作区 32 个无头 Chromium + Rust 场景通过。EXP-07a 的 50 ms 筛选断言在并行负载下仍偶发超限，阈值未改。NSIS 安装包 9,311,584 B（8.88 MiB），较同版本此前本机包增 9,956 B。未测：WebView2 实机操作、U 盘与网络盘、RSS 与帧率。`2144565`～`0194e02` 的词典为无效 JSON，已由 `99d4878` 修正，二分排查时须跳过。

### EXP-38～41 · 资源管理器 V2 第一批（2026-12-23）

基于 EXP-37，按用户确认的 B01、B05、B06、B07 逐项自测，集中人工验收。沿用工作区和引擎边界（ADR-010 01、07、08、11、15～17），无新依赖。

**EXP-38 · B01 高级筛选（P0，自测通过，待人工 QA）**。筛选浮层脱离工具栏裁切，按按钮和视口定位，Esc 回焦，离开视图关闭。基线 4 个资源管理器测试文件 99 项、两端 IPC 校验通过。无头 Chromium + Rust 在文本预览中复现控件被挡，修复后 `preview-formats` 五格式逐控件命中、输入框点击与 Esc、`directory-compact-chrome`、`directory-recursive-conditions` 共 3 条通过，类型检查及 4 项相关布局与筛选测试通过。WebView2 高 DPI 与双栏手感待验。

**EXP-39 · B05 搜索空结果（P0，自测通过，待人工 QA）**。仅完整查完且零命中才显示无匹配项。停止、未查完和请求失败三例修复前均误报，修复后连同完整零命中、长名称布局和原搜索交互共 9 项通过。现有引擎返回完整性与跳过计数，未细分超限和不可读原因，沿用「未完整」提示。

**EXP-40 · B06 目录树（P1，自测通过，待人工 QA）**。失败和完整空目录分开显示，可重试。折叠、撤权和卸载取消对应请求，忽略迟到结果。当前目录重扫后只复核其已展开节点，保留每次至多 2,000 项的现有读取窗口。失败恢复、过期响应两项修复前失败，修复后连同树导航、长名称等 8 项通过。无头 Chromium + Rust 目录导航、逻辑路径、实时刷新 3 条通过。实际拔盘及断网待验。

**EXP-41 · B07 搜索状态与操作目标（P1，自测通过，待人工 QA）**。递归搜索时底栏显示本栏已展示项、命中总数、进度和选中项大小。隐藏原目录对比入口，切换查询清除旧菜单，搜索列表的 Ctrl+A 不改动原目录多选。目录多选切换和部分命中两项回归修复前均失败，修复后通过。浏览器场景 `directory-recursive-conditions` 覆盖跨层级命中、方向键选中与切换条件清空选择。

**第一批验证（2026-12-23）**。类型、两端 IPC 与架构检查通过，资源管理器和布局专项 7 文件 171/171 通过，无头 Chromium + Rust 资源管理器 30/30 场景通过。前端全量 1,272/1,273 通过，唯一失败为 EXP-37 已记录的 `logAnalysisP2.test.tsx:265` 日志书签时间差。隔离构建 Windows x64 NSIS 安装包 9,308,691 B（8.88 MiB），较 EXP-37 记录小 2,893 B，体积检查通过。未测 WebView2 实机高 DPI、可移动盘与网络盘异常、RSS 及帧率。

### EXP-42～44 · 资源管理器 V2 第二批（2026-12-23）

基于 EXP-41，按确认范围处理 B02～B04。引擎负责快照生命周期，工作区负责交互与视图（ADR-010 01、03、07～09、11、15～18）。复用现有 IPC，无新依赖。

**EXP-42 · B02 快照发布与续扫（P0，自测通过，待人工 QA）**。按窗口和视图区分请求，使用跨组件递增的请求号作为打开代次。引擎在扫描前和发布时复核，续扫仅替换仍存在的源快照。旧扫描覆盖新快照、关闭后续扫复活两例修复前均失败。修复后引擎资源管理器 25 项、前端续扫和实时刷新 6 项、类型检查通过。

**EXP-43 · B03 刷新与导航（P0，自测通过，待人工 QA）**。按源快照、当前查询、焦点名称、选择和实际视口校验待发布行，交互变化后复用新扫描重取窗口。切换目录隔离刷新任务，明确无权限或文件不存在时立即撤下列表、预览和菜单。延迟刷新期间跨块改选、切换筛选两例修复前失败，修复后连同撤权、导航、长文件名布局在内，资源管理器和布局专项 7 文件 176/176 通过。

**EXP-44 · B04 打字定位（自测通过，待人工 QA）**。窗口或定位晚到两例修复前均从 ab 错回 aa，修复后按输入代次、快照和视图复核再移动焦点。2026-12-24 经确认，按 ADR-005 和 ADR-010 03、07、08、11、16、18 给 `explorer_snapshot_locate` 增加可选 `prefix`，旧调用仍按名称精确定位。前缀查找只读当前顺序，不再写入临时筛选或执行恢复查询。续扫保留原条件，重复首字母可在全部可见匹配项间轮选。无新增命令或依赖。

**第二批验证（2026-12-23）**。Rust 工作区 897 项通过，25 项原有实机探针与基准按默认设置忽略。格式、引擎 Clippy、两端 IPC、前端类型、架构与七语、Python 33 项通过。资源管理器和布局专项 180/180、无头 Chromium + Rust 资源管理器 30/30 通过。前端全量 1,281/1,282 通过，唯一失败仍为 `logAnalysisP2.test.tsx:265` 的日志书签时间差。独立构建 Windows x64 NSIS 包 9,307,286 B（8.88 MiB），较第一批小 1,405 B，体积检查通过。WebView2 多窗口、实盘拔插与权限变化待人工 QA，未测 RSS 和帧率。

**EXP-44 只读定位验证（2026-12-24）**。修复前两条引擎测试分别暴露提前排序与前缀轮选错误。修复后 Rust 工作区 899 项通过，25 项按默认设置忽略。格式、引擎及两端契约 Clippy、契约测试和生成校验、类型与架构检查通过。资源管理器和布局专项 181/181，无头 Chromium + Rust 30/30 场景通过，另测 10,000 项目录跨窗口定位、第 1,000 项继续轮选和末项回绕，无重新扫描。前端全量 1,282/1,283 通过，唯一失败仍为 `logAnalysisP2.test.tsx:265`。Windows x64 NSIS 安装包 9,305,745 B（8.87 MiB），体积检查通过。WebView2 实机操作、RSS 和帧率待验。

### 资源管理器 V2 第三批（2026-12-24）

延续 EXP-44，按实际开发批次先处理查询、视图事务和资源归属，合并对应只读体验验证。按 ADR-010 01、03、07～09、11、15～18，目录内容和派生顺序归引擎，操作代次、打开来源和展示归工作区。沿用现有 IPC 和依赖。

**EXP-45 · A01 快照与查询顺序（自测通过，待人工 QA）**。每份快照只保留一个正式查询视图，使用引擎准入序号区分先后，临时和过期读取不会覆盖已发布的排序与筛选。相同查询复用顺序，单改筛选复用排序基表。修复前迟到临时页被标为稳定顺序并改写续扫条件；修复后并发两套查询的窗口、定位和续扫验证通过。引擎资源管理器 29 项及 Clippy 通过。

**EXP-46 · A02/O02 筛选和排序按视图提交**。用视图内现有请求集合标识一次查询，先按焦点取齐窗口，再一次替换行、总数、顺序和滚动锚点。等待中锁定旧行操作，后发查询、导航和撤权使旧响应失效。延迟回归先复现清空行，再通过。typecheck、资源管理器与布局守卫 182/182 通过，待人工 QA。

**EXP-47 · A03 桌面窗口资源归属**。复用窗口注册表，以快照或搜索类型和编号登记，命令执行前后核对所属窗口，缩略图复用引擎路由解析。续扫换号与关闭互斥，销毁时锁外回收，丢弃晚到的创建结果。未改 IPC 参数和引擎层依赖。fmt、桌面 ipc-contract Clippy 通过，桌面测试 109 通过、6 项原有忽略。双窗负载和工作集待实测。

**EXP-48 · A03/O01 预览队列释放**。选择变化或视图退出立即撤销本次挂载的等待项，正式打开清队时恢复空闲或已有正文。维持每视图一项运行一项等待、每 WebView 两项运行。已进入 doc_open 的请求仍按代次回收迟到文档。typecheck、预览和资源管理器相关 55 项通过，待人工 QA。

**EXP-49 · A04 返回来源跟随阅读视图**。目录来源随正式标签插入，以稳定 viewId 记录并按实例清理；分屏复制和链接继承，重载换 doc_id 保留，打开失败或来源关闭不残留绑定。URI 收藏、阅读进度和持久化格式不变。typecheck、标签、目录与菜单 40 项通过，待人工 QA。

**EXP-50 · A04 快速访问按操作合并**。复用首页收藏的 Web Locks 策略，锁内读取偏好和历史代次，合并明确的固定、取消和新增访问，过时代次不能回写。无 Web Locks 的宿主只保证窗口内排队。模拟过期列表、重复操作、慢首读和旧历史回写，目录与菜单回归 32 项通过，真实双窗待 QA。

**EXP-51 · O03 有界邻块预取**。可见范围就绪、接近分块边缘且滚动停顿 50 ms 后，按方向至多预取一个 200 项邻块，前台请求在途时让行，沿用 10 块上限。列表和网格缺行用无交互等高占位。typecheck、目录 26 项和 4 项资源管理器布局守卫通过，真实帧率待测。

**EXP-52 · O04 递归结果虚拟化**。目录、网格和递归搜索共享可见范围计算，递归结果按独立查询顺序追加，32 ms 内合并进度，取消保留已收到的结果。按视图生成可访问性标识，滚出视口仍保留选择，键盘可直达末项。0、1、200、2,000 和 10,000 条命中回归通过，默认测试高度下末项跳转仍少于 60 个结果节点。typecheck、资源管理器和布局守卫 191/191 通过，待人工 QA。

**EXP-45～52 第三批联合验证（2026-12-24）**。在 Phase 1 内按实际开发顺序覆盖 A01～A04 及 O01～O04 的关联改动。ADR-010 §01、03、07～09、11、15～18 复核：查询归无头引擎，窗口归属归桌面壳，视图状态与可见窗口留在前端。无新增依赖、IPC 字段或存储格式。Rust 工作区 902 通过、25 项原有忽略，fmt、工作区及契约 Clippy、两端契约与生成校验、架构和国际化、Python 33 项及前端类型检查通过。前端全量 1,292/1,293，唯一失败仍为 `logAnalysisP2.test.tsx:265`。无头 Chromium + Rust 首轮 29/30，目录偏好场景在筛选忙时双击旧行，补充等待可操作及进入子目录两项断言后 30/30，原行高断言保留。另跑 10,000 项目录首窗 89 ms（单次），不能代替实机基准。Windows x64 NSIS 9,319,259 B（8.89 MiB），较 EXP-44 增加 13,514 B，通过体积检查。48 MiB 快照预算以条目估算为准，未单独计入排序键、名称索引及前端行缓存。WebView2 双窗、内存回收和快滚帧率待实测，未作人工验收结论。

**EXP-53 · 工具栏弹层避让与焦点恢复**。第四批以 5bc7099 为基线。复现视图选项受父层裁切、同级目录迟到后覆盖新菜单。三处共用视口定位与 Esc 归焦，慢请求按菜单实例判定，读取失败不再显示空目录。行操作保留宽度。类型检查、资源管理器及布局 193 项通过，待人工 QA。

**EXP-54 · 地址补全与失败回退**。Alt+D 和 Ctrl+L 聚焦地址栏，补全只接受相对片段，100 ms 内合并输入并取消过期请求。输入法确认不提交，Esc 返回列表，导航失败保留相对输入。原生路径粘贴仍由宿主处理。类型检查和专项 195 项通过，待人工 QA。

**EXP-55 · 目录树按需读取与键盘导航**。每视图最多两项并发树读取，侧栏隐藏时暂停新读取，切回标签只恢复展开意图，重新核对名称。目录树及同级菜单提示不完整结果。模拟三分支延迟与截断、收起重开、键盘和 RTL 长名，类型检查与专项 196 项通过，待人工 QA。

**EXP-56 · 临时集合来源与引用核验**。面板展示来源目录，支持显式复制 URI 清单并反馈结果。每面板两个后台核验任务，同一引用共享在途查询，移除再加入、切换或关闭后旧结果不再触发操作。保持窗口内存引用，不写原文件。类型检查与资源管理器及布局 197/197 通过，待人工 QA。

**EXP-57 · 系统定位回退与失败反馈**。行、空白区与预览复用现有宿主命令。读取本地目录失败时可手动请求系统定位，失败消息仅展示词典文案，切换目录丢弃迟到反馈。跨目录收集拒绝混用旧请求与新快照。先复现三项失败，修复后类型检查及资源管理器与布局 199/199 通过，七语种架构检查 0 违规，待人工 QA。

**EXP-58 · 窄窗与多窗口联验**。实测 640×520、设备缩放因子 1.5，修正建议列表绘制后才重置选中项的时序。复现切目录丢失已触发的收集操作，改用点击时的快照逐项解析。第二条引用到达时，旧的面板高度令命中位置偏离清空按钮 40 px，向上弹层改用逻辑底边定位。窄窗、集合两条路径各连跑 6 次通过。Chromium + Rust 的 31 条资源管理器和 4 条多窗口路径 35/35 通过，含两窗口同目录各自收集、关闭一侧后另一侧预览，原生窗口与焦点由测试宿主模拟。十万项专项首轮在临时排序时发送方向键失败，拆分首窗和排序就绪计时，增加首行选中断言，保留原键盘、跨窗滚动及打开末项检查。450、一万、十万项复跑通过，后两档首窗 / 就绪单次分别为 81 / 126 ms、140 / 311 ms。排序忙时列表暂不响应选择。待人工 QA。

**第四批内部基准（2026-12-24）**。按 EXP-30 冻结脚本运行 `python tests/bench/explorer_tasks_bench.py --runs 30 --out target/exp4bench.json`，Windows Release 引擎侧定位返回、十目录切换、五份混合预览各 30 次，P50 / P95 分别为 5.92 / 6.36、0.06 / 0.06、3.08 / 3.41 ms，测试进程峰值工作集 15.62 MiB。计时不含 WebView 绘制，不能推算整应用 RSS 或相对原生速度。已生成 30 轮空白记录表 `target/exp4-native-capture.json`，前台实测沿用 EXP-30，WebView2、Narrator、网络盘与竞品对照待验。

**EXP-53～58 第四批联合验证（2026-12-24）**。ADR-010 §01、03、07、08、11、12、15～18 复核，交互与临时引用归桌面视图，沿用引擎快照及宿主路径操作，未增加依赖、IPC、持久格式或文档打开步骤。类型检查、IPC 生成一致性、架构与七语检查、Python 33 项通过。目录及布局 200/200，前端全量 1,301/1,302，已有 `logAnalysisP2.test.tsx:265` 仍缺 `bookmark-delta-1`，单跑复现。fmt、工作区及契约 Clippy 通过。Rust 首轮 PDF-04 队列耗时断言失败（63.59 ms），原样复跑工作区 902 通过、25 忽略。契约测试组装根 9 通过，桌面 109 通过、6 忽略。Windows x64 NSIS 使用全新前端输出目录重建，9,322,740 B（8.89 MiB），比第三批增加 3,481 B，通过体积门禁。人工验收未勾选。

### EXP-59～63 · 文件管理审计缺陷修复（2026-12-24，用户确认先修缺陷，自测通过，待人工 QA）

基于 `f0ff991` 的源码审计，只收行为明确、不改契约的缺陷。各项先写失败用例再修复。按 ADR-010 01、03、07～09、17，无新增依赖、IPC 或迁移。

- **EXP-59 对比所选**。右侧文件未打开过时，它先成为活动文档，随后设为右栏被忽略，图片和混合格式进不了分屏；两个文件夹会被送去文档打开入口。现两项均在后台就绪，再由 `showSideBySide` 一次填好两栏，与原先焦点在哪一栏无关。右侧打开失败时保留左侧并提示。
- **EXP-60 显示偏好范围**。改回「全局」时删除此文件夹的覆盖，其他文件夹不变。
- **EXP-61 标签与分屏选择**。文件夹标签改用与文档标签相同的指针拖动（原 HTML5 拖放与 Tauri 原生文件拖入冲突），不越过固定文件夹。文档侧的关闭右侧、其他、全部及其可用性按整条标签栏计算，包含文件夹。分屏选择框拆为 `SplitPaneChooser.tsx`，补焦点循环、Esc 和焦点归还。
- **EXP-62 最近文件顺序**。取最近打开与最近阅读中较晚者，原先只要有阅读记录就忽略本次打开。
- **EXP-63 外部打开不占界面线程**。拖入文件与第二实例参数的磁盘检查移到工作线程，完成后回主线程投递。相对路径按调用方工作目录解析。

**验证**。Rust 工作区 917 通过、25 项原有忽略；首轮 `synthetic_queue_wait_measurement_high_behind_low_and_normal`（PDF 调度，60 ms 真实时间上限）满载时超限，单跑 5 次及整体重跑通过。格式、工作区及两端契约 Clippy、契约测试与生成校验、类型、架构与七语、Python 33 项通过。前端全量 1,331/1,332，失败项为 EXP-07a 的 50 ms 筛选断言：同目录位置与 `f0ff991` 交替各跑 8 次，两版均 7 次超限，数值区间重叠，阈值未改。同轮另报 `JsonTreeView.tsx:607` 复制提示定时器在卸载后触发，属既有问题，随后由 JSON-02 修复。无头 Chromium + Rust 的资源管理器、工作区与窗口路径 40/40，含新增 `directory-compare-panes`、`directory-tab-drag`。未测：WebView2 实机拖动、断连网络盘、安装包与 RSS。

**与第四批合并（2026-12-24）**。本批提交说明中的 EXP-53～57 即此处 EXP-59～63，因 master 的第四批已占用原编号而改号。代码无重叠，仅两份文档同位追加，双方内容全部保留。合并后前端全量 1,354 项、资源管理器与工作区及多窗口端到端 45/45、桌面壳与引擎及存储 195 项（4 项原有忽略）、类型、格式、架构与七语、Python 33 项通过。

### EXP-64～67 · 审计遗留复核（2026-12-24，合并第四批后按 `89628a4` 重新核对，待 Gate 1 确认，未实施）

用户已同意三项方向。复核发现原建议有两处须修正：书签不能不加区分地沿用（`engine_integration.rs:2721` 规定被替换的文件不得带出旧书签，ADR-010 要求标明来源变化），慢盘只限名额不够（`stat` 在名额之外执行，取消也不释放名额）。第四批已解决地址补全迟到、目录树与同级菜单截断提示、列表内系统操作无反馈，不再列入。

| 编号 | 优先级 / 规模 | 状态 | 范围与验收要点 | 前置 |
| --- | --- | --- | --- | --- |
| EXP-64 | P1 / 小 | 自测通过，待人工 QA | **关闭记录后不留文件名**。规则：只有仍在最近列表中的文件才保存 `files.display_name`，关闭记录、清空或移除时同事务置空，书签与进度保留；大文件归并时把名称补给留存行，避免重新开启后显示空名。同时修复 `host.rs:70`：`device.id` 任何读取失败都会换新标识并覆盖原文件，使「关闭记录」按缺省值恢复为开启；改为仅在文件不存在或为空时新建，其余错误本次不记录、不覆盖。零迁移、零 IPC 变更。 **实施（2026-12-24）**：一条规则贯穿插入、解绑、分拆、清空、移除与归并，启动时清扫旧数据；`device.id` 被占用时重试约 0.1 秒，仍不可读则用临时标识并调用 `history_stop()`，不覆盖原文件。失败用例先行；存储 20、引擎 76、桌面壳 102 项通过。限制：关闭记录期间主动加的书签标题、`workspace_session` 中的打开项按各自开关保存。 | WS-07 |
| EXP-65 | P1 / 中 | 自测通过，待人工 QA | **慢盘不拖住本地目录**。`PlatformHost` 增加「是否远程位置」判断，桌面壳复用 `GetDriveTypeW` 并识别 UNC，缺省为否；远程扫描最多占 1 个名额，排队单独计数。`directory_baseline` 的 `stat` 移入名额内；`scan_snapshot` 的取消令牌与请求联动（现仅在访问到子项后才生效）。两名额占满、排队与取消各补用例，现有用例未覆盖。系统调用阻塞期间仍无法强制中断。 **实施（2026-12-24）**：`PlatformHost::is_remote_location` 只查系统盘符类型与 UNC 前缀，不连接目标；`ExplorerIoGate` 分本地、远程两道，各排 4 个。`CancelToken::child()` 让扫描随请求取消，原慢扫描用例此前其实跑满 30 秒期限，现引擎测试由 30 秒降至约 4 秒。新增 5 项，去掉远程区分后相关 2 项失败。限制：指向网络的本地目录联接按本地计；`revalidate`、`lookup` 仍在名额外；阻塞中的系统调用须等它返回才释放名额。真实断网待人工 QA。 | EXP-01 |
| EXP-66 | P1 / 大 | 自测通过，待人工 QA | **内容变化后的书签与位置**。同一地址的文件变化时，在旧绑定解除和后台分拆两处把书签与阅读位置复制给新身份，旧身份不动。能证明只是末尾追加的，书签照常有效；其余标为「内容已变化，位置待核对」，可逐条确认或一次清除。需迁移 V005（书签记录沿用来源）和书签 DTO 新字段，并改写上述集成测试的约定。限制：关闭记录或清空历史后没有旧绑定，无法沿用；未存原文，首版不自动重新定位。 方案见 [ADR-022](adr/022-carry-bookmarks-across-content-changes.md)：新增「确认 / 全部清除」两个书签操作，分「沿用与标注」「追加证明」两步提交。 **实施（2026-12-24）**：解绑、换绑与沿用同一事务，失败时全部不变；V005 增加 `carried_from`、`needs_review`。1 MiB 以内的追加在打开时证明，更大的由后台全文哈希在同一次读取中证明后取消标注。文本、PDF、EPUB 侧栏共用待核对分组，七语齐全，无新增依赖。Rust 936 项通过、25 忽略，三组 Clippy、IPC 契约、类型、架构与 Python 检查通过。前端 1,366 项未能在一次全量中全绿：首轮仅资源管理器筛选计时超限（50.65 ms，上限 50 ms），其后本机变慢，失败 1～23 项；同机对照改动前的 `eedd8c0`，同一组 13 个文件两轮失败 11、9 项，当前代码 10、9 项，书签与真实引擎契约用例均通过。限制：大文件追加后若在后台校验完成前关闭，书签保持待核对。未复测安装包体积与 WebView2 实机。 | ADR-009、ADR-010、ADR-021 |
| EXP-67 | P2 / 中 | 自测通过，待人工 QA | **其余确定缺陷**。①显示偏好整份覆盖，双栏或双窗互相丢改动，且超 64 KiB 静默失败（合并为一次修复）；②恢复会话只取 24 个标签，随后保存会永久丢掉其余标签；③只有一个文件夹标签时选「右栏」无反应；④选文件夹失败后重试弹出文件选择框；⑤命令面板选中项可滚出视野且无读屏提示；⑥键盘菜单键打开的是文件夹菜单；⑦临时集合超过 500 项、标签移至新窗口失败均无提示；⑧外部打开阻止列表缺 `jar`、`chm`、`scf` 等，`dialog:default` 权限未使用。 **实施（2026-12-24）**：①`saveDisplayPrefsChange` 在锁内重读已存值，只并入本次改动；读取失败不覆盖，超过 60 KiB 先丢最早的文件夹设置；目录打开时的读取排在未完成的保存之后。收藏改用同一 `prefLock.ts`。②会话恢复不再限 24 个，除前台外均为休眠占位。③唯一的文件夹在右栏另开一个独立视图。④新增 `pick_directory` 重试。⑤命令面板改为 `combobox`，选中项随键盘滚动并向读屏报告。⑥菜单键打开当前行的菜单，WebView 实测其 `button` 为 -1。⑦集合超限与移窗失败均有提示，七语齐全。⑧阻止列表补安装包、镜像与帮助类 23 种扩展名，移除 `dialog:default`。前端全量 1,365 项、端到端 99/99 通过。 | — |

已核对、暂不处理：相同内容的副本共用一条最近记录（身份模型如此）；旧记录行缓慢增长、启动时 `quick_check`、大文件重复全量哈希（待实测再定）；写入中的日志可能打开失败，写入期间打开的大日志本次无法加书签（归 LOG 另行复现）。键入绝对路径、多选批量打开、网格排序入口、首页文件夹、文件夹标签重启恢复属功能补充，另行排期。

### EXP-68 · 路径栏与文件行图标辨识（2026-12-25，P1 / 小，用户批准，自测通过，待人工 QA）

用户反馈路径栏和文件行的小图标看不清、误点后结果意外。按 ADR-010 01、07，仅改桌面前端展示，无 IPC、数据库、核心层变更，零新增依赖。

- **文件行**：移除悬停出现的「打开」「加入临时集合」图标。打开用双击、Enter 或右键，加入集合用右键。
- **路径栏**：移除以复制图标表示的「粘贴路径并前往」，空白处右键、命令面板和地址栏粘贴保留。固定、刷新图标 16px，点击区 24px。同级目录箭头图标 14px、点击区 24px，不再半透明，补悬停提示。
- **其他**：侧栏开关、后退、前进、上级、视图切换、预览图标统一 16px。移除状态栏重复的刷新图标，自动刷新开关保留。
- **实测中补修**：按钮内边距未被 `px-0` 覆盖，把固定、刷新图标压到 8px，侧栏开关等压到 12px，单改图标尺寸无效，现已按声明尺寸绘制。放大箭头后，深层路径各段被压到 8px 并互相重叠（旧版未测），改为保留可读宽度、默认停在当前目录，滚轮可看上层。

**验证（2026-12-25）**。路径栏补修前，前端全量 145 文件 1,437 项及两端 IPC 生成核对通过；补修后复跑资源管理器、布局与外壳 9 文件 239 项、类型、架构与七语检查，均通过。资源管理器无头 Chromium + Rust 35/35，含新增 `directory-path-icons`（1280px 与 640px、缩放 1.5，核对图标实绘尺寸、各段不重叠、当前目录可见）。未测：WebView2 实机、安装包体积。

**另见既有问题，未处理**：`directory-privacy` 重启后偶尔在 `Ctrl+K` 中找不到已固定的目录。同机各跑 30 次，本项改动 5 次失败，未改动的 `ab4563b` 前端 7 次失败，原因待查。

<a id="exp-69"></a>
### EXP-69 · 快速访问持久化恢复与 12-25 复审包闭环（P1 / 中，用户批准，自测通过，待 Windows QA）

- **原问题**：重启后的首次偏好读取失败会隐藏已固定目录且不再重试；失败写入后的后一笔保存可能丢失前次操作。进一步复现：固定 A 写失败 → 固定 B 触发 A+B 恢复保存 → 写入期间取消 A，最终错误地保存 A+B 且警告清除。反向操作同样可能失效。
- **实现**：延续 EXP-09 / EXP-50 设备本地偏好契约、同源 Web Locks（无 Web Locks 仅窗口内串行）和历史策略。每次 UI 修改立即生成明确的新增/取消或访问意图；锁内读取已保存状态和最新历史代次，合并有序待处理前缀，成功后只确认实际写入的操作，后续未确认操作在已确认状态上重放。失败不丢操作，关闭历史或清空代次不会被旧访问复活。首次读取有界退避重试；失败写入仍保持可见提示，后续编辑或进入快速访问时重试，全部待确认操作持久化后才清除提示。保留原持久化格式，零新增依赖。
- **本包前置**：在工作分支 `fix/review-c4877ae`，基于 master `c4877ae`，修复 LOG-51、UI-05 和趋势条件提示（`4d27024`、`af638d8`、`94e3bb8`、`045b4e4`、`afab9dc`、`6d6a385`），再次收口快速访问；AGENTS.md 按包审批/精简，并将技术详情和标准验证命令移入 [工程实施参考](engineering-reference.md)。ADR-010 01/07/10/16/17/18：局部前端交互、设备本地偏好意图和历史隐私边界，未变更 Rust/IPC/Schema/阶段或依赖。
- **验证**：Linux 首轮快速访问、资源管理器和菜单 4 文件 104 项全过；包括恢复写入中撤销/反向固定、重复失败、首读写回失败、共享锁与历史代次合并。包级最终复测：17 个相关前端文件 312 项通过，快速访问专项 9 项另复跑全过（重叠不累加）；TypeScript、Vite 生产构建、架构/i18n 零违反，Python 守卫 33 项通过。源码修复提交 [2c413da](https://github.com/zgy520/omniview/commit/2c413da7fddadb82238a41cf0c467e720132b538)。无 Rust 或 IPC 契约变更，本轮未重跑 Rust/桌面壳、完整前端全量及端到端基准。Windows/WebView2 重启、双窗真实锁及失效恢复、页签手感、大日志交叉操作放在集中人工 QA；未重新测安装包、冷启动、RSS 或 Release 性能。EXP-68 所记偶发重启丢固定目录的实机频率尚未重新测量，不声称已证明全部根因。
- **人工 QA**：[本包集中验收](manual-qa.md#review-c4877ae)，不提前勾选。

<a id="exp-70"></a>
### EXP-70 · 聚焦目录导航（P1，用户批准，自测通过，待 Windows QA）

- **2026-12-26** 默认聚焦，保留目录树切换。常用、同级、最近和直达均不逐层缩进。工作目录限定侧栏与面包屑，上一级、Backspace 和 Alt+↑ 在根处停止。历史或地址栏成功跳出时解除范围，失败保留；原锁定根另开标签规则不变。模式和工作目录随视图在会话内恢复。
- **边界** 导航稳定 200 ms 后，同级最多检查 8192 项并取 2000 个文件夹；连续唯一子目录最多直达 8 层，每次探路最多检查 256 项，链接、离线占位或不完整结果停止探路。快速定位复用已有快照，主动点击才递归搜索工作目录或当前目录。ADR-010 自检通过，桌面视图复用现有 URI、快照、取消和历史机制，无新依赖、IPC 或存储格式变更。
- **自测** 首轮虚拟列表测试混用了主目录与父目录快照，拆分模拟后保留原读取次数断言。复跑 `pnpm --dir apps/desktop test --maxWorkers=3 --minWorkers=1` 147 文件 1462 项通过，`pnpm --dir apps/desktop typecheck`、Vite 生产构建、`python tests/scripts/check_architecture.py` 通过。目录端到端 16/16 通过（含 directory-focus、双栏、隐私和旧树）。ExplorerView 分块 gzip 共 44.50 kB，未测安装包增量、RSS 或 Release 性能。待 [Windows/WebView2 人工 QA](manual-qa.md#exp-70--聚焦目录导航)。

<a id="acceptance"></a>
## 11. 执行、验收与更新

1. **每次开工**：先读本表与 [AGENTS.md](../AGENTS.md)，按编号核对最新源码和前置条件。设计结论、范围、风险和验收用例回填本项；涉及接口、依赖或架构时按工程契约先确认。跨模块任务只登记一次，其他模块写前置编号。
2. **每次交付**：在已确认范围内，自测、修复、复测通过后逐项本地提交并继续下一项。待人工复核的操作单独追加至[人工 QA 清单](manual-qa.md)，由用户集中验收，未确认前状态为「自测通过，待人工 QA」。更新对应行和「下一项」；完成项从批次移出，移至下方历史，保留编号，写明日期、提交、自动化结果、人工 QA、包体与未测项。若部分完成，保留剩余范围。不复用历史 `M1–M12`（IPC）、`S0–S4`（一致性）、`R/W/L` 等编号。旧批次的一次性授权不自动延续。
3. **证据归属**：本表回答「做什么、先后顺序、做到哪了」。[架构契约](architecture.md)、[ADR](adr/)、[IPC 契约](ipc-contracts.md) 说明接口与决策；[操作指南](core-operations.md)、[Markdown](markdown-reader.md)、[截图](snapshot-studio.md) 说明现行行为。在这些文档里发现的优化回填本表，不维护第二套待办。
4. **云端验证**（2026-12-18 调整）：[CI](../.github/workflows/ci.yml) 仅通过 Actions → CI → Run workflow 手动运行；本地交付仍按工程契约验证。仅推送 `v*.*.*` 版本标签时自动触发 [Release](../.github/workflows/release.yml)，构建并发布 Windows 安装包。

### 2026-12-19 · 跨窗与查看器复测（基于 `15cab11` 工作区，WS-03 已验收）

- 修复前，3 个独立 WebView 模块实例生成的 6 个请求号仅 2 个不同，同一标签可发起两次交接。修复后 6 个编号均唯一，重复交接被拒绝。已测副窗空载荷、错误载荷、拒绝确认和正常确认，以及乱序写入后的真实 SQLite 重启恢复。
- `cargo test --workspace --locked --offline` 682 通过、21 忽略。开启 `ipc-contract` 后 wiring 示例 9 通过，桌面 94 通过、6 忽略。前端 100 文件共 893 通过，Python 27 通过，格式、两组 Clippy、类型、IPC 生成一致性和架构检查通过。
- 独立 Release 构建的 NSIS 为 9,073,528 字节（8.65 MiB）。确认 EXE 内含首页和 25 个构建资源。真实 PDFium worker 使用 5 页、500 页样本分别走内存、本地整读和流式三条路径，六次页数正确，同一样本的末页 PNG 字节一致。
- 现有单实例正在运行，未打断。WS-03 已由用户实测确认，其他模块按各自行记录。jsdom 无真实画布，不能代替 WebView2 验收。OPEN-03 仍按上表保留未完成范围。

### 全阶段验收标准

- **Windows x64 Release**：NSIS `<15 MB`，冷启动到可交互 `<300 ms`，空载主进程 RSS `<70 MB`，100 MB 文本打开 `<200 ms`，滚动与缩放按 60/120 fps 目标实测。另测单实例交接（目标 `<50 ms`）、首个正文和 WebView2 子进程工作集。引擎基准、空载与负载峰值分列。
- **可复现**：使用 [样本生成器](../tests/generators/generate_all.py) 的 smoke / bench 档、[基准脚本](../tests/bench/) 和 [Windows 引擎基线](../tests/bench/baselines/win-x64-engine-baseline.json)。同机同样本记录 P50/P95、次数、失败和环境；启动每场景至少 10 对交替 A/B。跨格式基线比较检查缺项和 P95 恶化 >10%，不可用相对提速替代绝对目标。
- **行为**：单实例批量打开不丢文件，关闭/恢复/休眠不串内容；改名或移动后按身份恢复。应用级动作与文档工具分层；`Ctrl+R` 刷新，`Ctrl+0` 按视图适配或重置字号，`F11` 禅模式，`Esc` 一次退一层；PDF `G` 为辅助线、`O` 为页面总览，图片 `G` 为胶片带。
- **边界**：只读、后台可取消、资源有界、二进制资产通道、无头核心、URI 规范、七语词典和长内容布局守卫。未授权不上传正文；赞助内容仅限 Home/侧栏，首帧至少 1,500 ms 后再加载，阅读视口不遮挡。按 [工程契约 §8](../AGENTS.md) 执行标准检查与交付审阅。
- **底座回归**：`ResourceHandle` 与四级探测覆盖五类查看器，PDFium 随包离线可用。小文件读完释放句柄，大文件分块读取；指纹、阅读状态、SQLite 顺序迁移与软删除保持兼容。诊断日志脱敏；新增语种只改清单和词典。依赖方向、长内容布局和契约生成一致性均须通过检查。

### QA-01 实机复核用例（本轮免测，保留供后续复测）

| 场景 | 具体操作与期望 |
| --- | --- |
| 启动与恢复 | 空 Home、带文本、带 500 页 PDF、旧会话再开新文件、全新配置、首次运行；命令面板可输入，新文件先于恢复任务，未授权不记录历史。 |
| 文本与数据 | 对照 CR/LF/CRLF、UTF-16、GBK/GB18030、无结尾换行和 gzip；截断/校验失败/超预算持续提示。CSV 的 `1,234`、`1.234,56`、`item2/item10`、跨行引号、过滤后统计与取消结果一致。 |
| 图片 | 真实可解码相册 2,600/20,000/60,000 项，从中间翻过 151 张后立即反向，切排序、换目录、删邻图、首尾环绕，核对截断提示。非方形 TIFF 方向 1–8、ICC、透明、大图瓦片与 90 次内存观察。 |
| PDF | 混合 500 页样本，用 `O`、工具栏和命令面板进入总览，变更三档尺寸、快速滚动、End/Enter、`Alt+←`、Esc；演示时禁入。另验标注只读、打印权限、链接、附件和损坏文件。 |
| EPUB 与 Markdown | CFI 跨重启与旧锚点、竖排/Ruby、RTL、漫画对页、触摸、脚注、500+ 命中、恶意样本和沙箱打印；Markdown 目录换边、图片授权、公式引用与位置恢复。 |
| Office | 十万行表跳末行、公式冷查时滚动换格，显示值与公式一致；DOCX 大纲/内嵌图，PPTX 快切/搜索/演示；旧版格式降级文案可读。 |

<a id="baseline"></a>
## 12. 已交付基线与可追溯记录

下列是历史事实。旧文档中与当前源码冲突的「未实现」「挂起」「下一轮」及审批说明不再生效。

**2026-12-20 · TXT-02 已完成**。用户确认[显示空白字符](#text)验证通过（实现 `8045b45`，复验 `e7c7654`）。本次仅更新验收记录，未重测包体和内存。

**2026-12-20 · A1、A2 已完成**（`e7c7654`）。用户确认 FILE-01、FILE-03、FILE-04、FILE-02、XLS-01 本轮验收通过，KEY-01 设计已验收。[联合复验](#a1-a2-recheck)保留实测与范围限制，完整哈希分类仍延期。

**2026-12-19 · 用户验收与取舍**（工作区 `c9c81e4`）。[BOOT-02](#boot-02) 已验收，[WS-03](#shell) 用户实测通过。[BOOT-03](#boot-03) 首开未达标，按用户决定保留原生框并停止本轮优化。[QA-01](#quality) 未测项由用户免测放行，保留原有数据和用例，未计为实测通过。

**BOOT-01 · 启动和选文件基线（P0 / 小，测量已完成）** · 2026-12-18，已提交 `6d76cd3`。保留[双版本对照及选文件补测](#boot-01)。测量完成不代表性能达标；延迟问题分别转入 BOOT-03 和 BOOT-02。

**WS-08 · 文件身份与书签刷新（P0 / 中，已完成）** · 2026-12-18，用户确认提交并转入 BOOT-01。`1c92d58` 覆盖活会话身份核对、标签绑定及过期书签响应保护。[交付实测与人工 QA 路径](#ws-08)保留；未收到逐项实机结果。

**WS-07 · 历史清理与迟到写入（P0 / 中，已完成）** · 2026-12-18，用户确认提交并转入 WS-08。`9e51125` 覆盖历史代次、工作区快照顺序、SQLite 原子清理和并发回归。[交付实测与人工 QA 路径](#ws-07)保留；未收到逐项实机结果。

**WS-06 · 默认阅读进度归并（P0 / 中，已完成）** · 2026-12-18，用户确认提交并转入 WS-07。`3396603` 覆盖五类查看器、IPC、V004 与双向归并回归。[交付实测与人工 QA 路径](#ws-06)保留；未收到逐项实机结果。

<a id="ws-01-review"></a>
**WS-01 · 工作区与文档会话设计（P0 / 大，已完成）** · 2026-12-17，用户验收 [ADR-008](adr/008-workspace-and-document-session-model.md)（Accepted）及[架构契约 §3.3](architecture.md#workspace-model)，提交 `docs(ws-01): accept workspace and document session design`。明确按视图路由、默认隔离、候选接管、资源释放、跨窗提交、事件补取与进度归并。[32 个场景](adr/008-workspace-and-document-session-model.md#scenarios)作为后续实现的验收依据。

- **范围**：基线 `dd0e505`。已用 `digital-knowledge` 的 `library_full` 库复核[设计依据](adr/008-workspace-and-document-session-model.md#references)。本次只修订设计，无运行时、依赖、IPC、存储格式或打包变更。
- **当时已复现（场景 23，后续见 [WS-06](#ws-06)）**：SQLite 内存库加载 V001–V003，执行当时的归并 SQL。同设备 A 先读至 15 页、B 后读至 85 页；两条 `last_opened_at` 均为 100 时，B 并入 A 得 85，A 并入 B 得 15；改为 100、101 后 A 并入 B 得 85。两不同 URI 也可能归并。验收要求两种方向均保留最近有效操作，覆盖已提交与待写状态。
- **现行回归**：Core / Engine / Storage 单元测试 23 / 24 / 16 项通过，桌面恢复、渲染、托盘、最近文件和外壳异常测试 5 文件 56 项通过。`shellHardening.test.tsx` 的模拟文档编号重复，React 报 `key=58` 警告。上述结果仅覆盖现有实现。
- **待验证**：候选迟到写历史、事件早于绑定、旧窗口写入及同大小替换属于设计风险。FILE-01 核对版本连续性，KEY-01 核对目标视图，PERF-01 核对可见需求与资源预算。WS-02 至 WS-04 按能力逐步验证，尚无多视图实机、包体或性能增量数据。


<a id="txt-01"></a>
**TXT-01 · 文本选区统计（P1 / 小，已完成）** · 2026-12-17，用户确认提交并转入 WS-01，提交 `feat(txt-01): show source positions and Unicode selection counts in the status bar`。原文状态栏显示活动端行列、选中逻辑行数与 Unicode 码点数。折行不计，逻辑换行和 Tab 各计 1；过滤结果按显示行统计。跨折叠或截断标注部分，缺行首省略绝对列，虚拟窗口失效清除。类型、IPC 8+4、Vitest 83 文件 793 项、架构与七语种、Vite 构建通过。Node 24.21.0 + jsdom，60 行窗口，每行 80 码点，预热 100 次、采样 1,000 次；1/5/60 行端点映射与计数 P50 为 0.0184/0.0773/0.4083 ms，P95 为 0.0663/0.1414/0.9292 ms。TextViewer gzip 较 HOME-01 增 1.80 kB。未收到逐项人工 QA 结果；WebView2 实际拖选和复制、窄窗与高 DPI、安装包和 RSS 增量待实测。

<a id="home-01"></a>
**HOME-01 · 首页最近文件筛选（P1 / 小，已完成）** · 2026-12-17，用户确认提交并转入 TXT-01，提交 `feat(home-01): filter recent files by name and format on the home page`。默认 12 条，可展开；按名称多关键词和格式组合筛选已加载的最近记录（最多 100 条）。自动化覆盖第 25、100 条、零结果、键盘与输入法、清词与重置、关闭记录、清空历史后迟到的响应不回填。类型检查、IPC 8+4、Vitest 81 文件 773 项、架构与七语种检查、Vite 构建通过。Node 24.21.0 下 100 条预处理记录交替查询「架构 2026 PDF」「abc 2026」，预热 1,000 次、采样 10,000 次，纯筛选 P50/P95 为 0.0042/0.0086 ms。未收到逐项人工 QA 结果；WebView2 输入到绘制、窄窗高 DPI、安装包与 RSS 增量未测。

| 来源 | 已完成或已提交的能力 | 仍需跟踪 |
| --- | --- | --- |
| 初始设计、目录导航与一致性 S0–S4 | 五大只读查看器、单实例多标签、固定与恢复、置顶、主题、快捷键速查、`Ctrl+K`、统一文档栏/状态栏、格式专属目录与右键动作。 | UI-01、WS-02 至 WS-04 |
| IPC M1–M12、截图 S1–S6 | 内置命令、格式动作及事件同源迁移已完成；截图、标注、贴图、滚动截图与托盘已有实现。 | QA-01、QA-04 |
| EPUB A–K | 章节资产和沙箱、缓存隔离、CFI、章节历史、书内搜索、键盘无障碍 H1、系统字体、排版默认值、固定版式与 DRM 识别。 | EPUB-01 至 EPUB-09 |
| R0–R2、W1–W5、V1、I1、T1/T2 | 调度、分块读取、并行搜索、长行定位、邻图预览与 TIFF 方向、PDF 方向预取和 600% 缩放；电子表格 50–200% 缩放、名称框、隐藏行列、B1 大表与 B2 公式延迟读取；PPTX 双缓冲与真全屏。 | IMG-01、XLS-01、PERF-01 |
| `4af2d5a` · L1–L5 | 启动打点与测量工具、CSV 数值规则和异步统计、Windows NLS 语言排序、相册窗口、纯 CR 和多成员 gzip、末行搜索修复、PDF 页面总览。 | BOOT-01、QA-01、QA-02 |

### 对照数据（历史 Release，非本次重测）

| 口径 | 记录 |
| --- | --- |
| L1 | 旧 QA 版导航前约 620 ms，命令面板可输入各场景 P50 约 820–1,198 ms；旧版主进程空载 P50 29.94 MiB。引擎创建 P50 18.62 ms。**300 ms 未达标，新版 A/B 和空载复测未完成**。旧脚本曾删除已有 QA 数据目录，现要求独占新目录。 |
| L2 | 100 万行五列首窗 1.23 ms，数值排序 622.76 ms、统计 516.73 ms；Windows 英文不同文本排序 1,275.60 ms。排序采用系统 NLS，非 WebView `Intl.Collator`。 |
| L3 / I1 | 6 万项最后一轮引擎首窗 P50 42.74 ms（其他轮次最高 106.81 ms），复用 0.34 ms / 143 B，换窗 1.54 ms；非桌面绘制。I1 历史 90 次渲染进程峰值 480.9 MiB，原图较基线晚约 9–13 ms。 |
| L4 | 50 万行 LF/CR/CRLF 原件首屏 7.33/8.80/6.20 ms，gzip 56.82/63.13/43.02 ms；原件 CR 索引及深跳 129.64 ms。打开阶段展开不可中途取消。 |
| L5 | 进程内 PDFium 一次测量：6 张低清串行 14.40 ms，末页高清 24.15 ms；未含 120 ms 滚动等待、IPC 和上屏。独立 worker 峰值与高清缓存总量未测。 |
| Office B1/B2 | B1 十万行首窗 542.92 → 475.49 ms（21 对）；B2 公式布满一列时首次取值窗口 140.07 → 0.15 ms（9 轮）。不同样本分开比较。 |
| 最近一次整批交付 | Windows NSIS 8,666,039 B（8.26 MiB）；Rust 工作区 628 通过 / 21 默认忽略，IPC 9 / 72 通过，前端 79 文件 753 通过，Python 27 通过。实机待验见 QA-01。 |

**历史原件**：本次合并前的详细方案、测量样本、异常记录和逐次验收均可从基线提交完整取回。例如 `git show 4af2d5a:docs/reader-optimization-roadmap.md`。同一命令替换文件名可查 `phase1-design.md`、`core-operations.md`、`reader-navigation-plan.md`、`viewer-consistency-plan.md`、`epub-reader-roadmap.md`、`ipc-migration-roadmap.md`。历史版本仅用于追溯，不从中领取新任务。
