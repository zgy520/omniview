# OmniView · Phase 1 只读查看器开发与优化总表

> **唯一排期入口** · 2026-12-20 · 架构复审基线 `9912266`（ADR-010，运行时代码同 `38674c5`）。所有新增需求、优化、缺陷、技术决策待办和验收结果都在本文件维护。**A1 + A2 已验收，B1 的 TXT-02 已验收，人工验收见[独立清单](manual-qa.md)。QA-02 长时间测试暂缓。** 只规划当前只读阶段；完成并验收后再讨论下一阶段。

[先做什么](#order) · [工作区与桌面](#shell) · [文本与日志](#text) · [Markdown](#markdown) · [JSON 与 CSV](#data) · [图片](#image) · [PDF](#pdf) · [EPUB](#epub) · [Office](#office) · [性能、截图与质量](#quality) · [验收标准](#acceptance) · [历史与实测](#baseline)

<a id="order"></a>
## 1. 先做什么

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

<a id="markdown"></a>
## 4. Markdown

现有长文档模式可跳过屏外排版，但大文件排版预览仍受 **2,000 行 / 6 MiB** 等限制。验收必须包含超出两种限制的文件，也须包含触及分段索引上限（16 MiB / 25 万行 / 2,048 块 / 单块 1 MiB）的样本。现行规则见 [渲染与清洗约定](markdown-reader.md)。

| 编号 | 优先级 / 规模 | 状态 | 任务与验收要点 | 前置 |
| --- | --- | --- | --- | --- |
| MD-01 | P0 / 大 | 自测通过，待人工 QA | **分段模型与稳定定位**。已验收 [ADR-014](adr/014-chunked-document-blocks-and-positioning.md) 并实现 `crates/omniview-viewer-text/src/markdown/chunk.rs`（顶层块边界不拆围栏/表格/列表/公式、全篇标题/slug 索引、跨块引用/脚注/宏注入且保持 `data-source-line` 精确一致、`CancelToken` 取消与硬上限）。 修复独立渲染后续块时标题编号和重复锚点重置，文本库测试 138 通过、1 忽略。 | — |
| MD-02 | P1 / 大 | 自测通过，待人工 QA | **分段懒渲染到文末**。`text.md_index` / `text.md_render_chunk`、截断横幅一键切换/返回预览（小文档直读与源码切换保留）、视口+overscan 懒加载、8 MiB LRU（窗口钉住、超大单块驻留）、`render_epoch` 防串页与外部变更自动重新索引、七语齐全。源上限 16 MiB 或 25 万行、最多 2,048 块、单块源上限 1 MiB（超大单元跳过并截断提示、其后内容仍可达）；脚注全局编号且只注入本段引用定义、宏按定义顺序注入、公式编号偏移与跨段 `\eqref`、frontmatter 与原始 HTML 容器不撕裂。2026-12-20 补强：文本库 145 项通过（1 忽略）、前端分段 10 例及相关集通过、类型检查与架构/i18n 检查通过；Windows 实机滚动手感待人工 QA。 | MD-01 |
| MD-03 | P1 / 中 | 自测通过，待人工 QA | **跨段导航、查找与恢复**。2026-12-20 完成实现与全栈真引擎 E2E：后端 `chunk.rs` 新增 `anchors: Vec<MdAnchorTarget>`（上限 8,192）与可取消 `text.md_search`（跳过公式与 `math` 代码块、按全局编号扫描块引用脚注定义、2,000 条上限与 `stale_epoch` 校验）；`math.rs` 以 `<mtext><a href="#ov-md-math-…">` 支持跨段 `\eqref`/`\ref` 点击；前端接入全篇目录、`Alt+←/→` 历史、两阶段跳转、`F3` 跨段高亮、重排保位、`mdChunkedMode` 持久化及有界打印（512 块 / 8 MiB）。`d1Batch1E2e.test.tsx` 在 >6.4 MiB / >8.6 MiB 真文件与真 SQLite 重启下发现并修复 4 项缺陷：`parsePersistedTextViewState` 漏解析 `mdChunkedMode`、直开分段模式漏显 `md-truncated-banner`、`onMdChunkedModeChange` / 程序跳转漏调 `progress.accept()`、子先于父 `useEffect` 重索引覆盖待恢复深段锚点及零布局回退。人工 QA 精简为 1 项目视与系统打印预览复核。 | MD-02 |

<a id="data"></a>
## 5. JSON、CSV 与 TSV

| 编号 | 优先级 / 规模 | 状态 | 任务与验收要点 | 前置 |
| --- | --- | --- | --- | --- |
| JSON-01 | P1 / 大 | 自测通过，待人工 QA | **大 JSON 惰性树全文检索**。已按 [ADR-018](adr/018-cross-format-navigation-and-large-content.md) 在 `omniview-ext-text-insights/src/json_tree.rs` 实现流式字节扫描 `text.json_search`（键名/值匹配、精确 `index` 路径段、`500` 条上限与 `truncated`、`CancelToken`、大整数与重复键无损），并在 `LargeJsonTreeView.tsx` 接入检索栏、截断提示与逐级展开高亮（七语齐全，IPC 已重生成）。2026-12-20 验收补强：匹配改为全标量流式匹配（长字符串/长键超出预览截断不再漏检，`\uXXXX` 转义键解码后匹配，预览仍有界）；畸形 JSON（未终止字符串/容器、缺冒号/值/逗号、括号错配、非法数字、超 256 层嵌套）明确报错且保留报错前命中；恰 500 条不误报 `truncated`；JSONL 首条记录命中路径含记录序号（含截断在首条内）；取消在长 token 内每 64 KiB 检查、预取消立即生效；前端改词/切大小写/Esc/外部变更失效迟到结果，重复键按 index 独立展开。合成 >4 MiB、3 万条记录检索证据已补。待实机复测。 | — |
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

| 编号 | 优先级 / 规模 | 状态 | 任务与验收要点 | 前置 |
| --- | --- | --- | --- | --- |
| EPUB-01 | P1 / 中 | 自测通过，待人工 QA | **全书进度条拖动快跳**。`resolveLinearBookRatio` 与 `computeLinearBookProgress` 精确互逆（跳过非线性章节，空书/单章/极端权重/非有限值有自动化证据）；底部 `epub-progress-slider` 拖动只预览百分比、松手提交跳转并只记一条返回历史，Esc/指针取消放弃跳转，键盘调整即时提交且长按合并历史；分页模式章内比例与落页映射对齐，`aria-valuetext` 随预览更新，七语齐全。真实 WebView2 拖动手感待实机复测。 | — |
| EPUB-02 | P1 / 中 | 自测通过，待人工 QA | **自动滚屏阅读**。2026-12-20 经用户审批完成验收补强与最小修复：自动滚屏抽为 `useEpubAutoScroll`，横排滚动模式 `1×–5×` 调速（24–120 px/s，亚像素累积防 1× 停滞），速度经 `epub_autoscroll_prefs` 全局偏好持久化（引擎注册表登记）；人工滚轮/帧内滚轮/指针/按键、切章（单章模式）、切文档、章末/书末、窗口失焦/隐藏、`prefers-reduced-motion`（含运行中开启）立即停，自身控件与纯修饰键不误停（键盘 Space 可暂停）；连滚模式（EPUB-04）开放入口且跨章不停、书末停；分页/竖排/固定版式不显示入口。新增 `epubAutoScroll.test.tsx` 14 项（hook 11 + 组件 3），EPUB 相关集 87 项、typecheck、架构/i18n、layoutGuard 42 项通过，引擎偏好注册测试与 clippy/fmt 通过。待 Windows/WebView2 实机手感复测。 | EPUB-01 |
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
| BOOT-02 | P0 / 大 | 自测通过，待人工 QA | **统一启动首页（原方案已于 2026-12-20 调整）。** 用户确认移除 Win32 原生简陋首页及 `home_paste` 桥接，无论是否带文件参数均直接创建无边框 React 主窗口；窗口创建前按已保存 `theme` 与系统主题设置背景色并早期注入 `data-theme`，消除首帧白屏/亮暗闪烁，同时恢复冷启动收藏、筛选、`Ctrl+K`、会话恢复与 `OPEN-03`。历史 Win32 原生首页实测（46.07/57.29 ms）留存见[实测](#boot-02)。 | [BOOT-01](#boot-01) |
| PERF-01 | P0 / 中 | 自测通过，待人工 QA | **统一任务与内存预算深化**。已按 [ADR-012](adr/012-visible-session-budget-and-view-identity.md) 在 `omniview-engine` 实现 `SessionDemand` / `apply_session_demand`（不接收布局树，保护全部 `visible_doc_ids` 免受 `BackgroundDoc`/`Moderate` 回收并仅取消离开可见集合的 `Prefetch`）；`doc_set_active` 保持单栏兼容。桌面只经 `window_update_demand` 提交跨窗并集，切换焦点时重新计算，关窗后忽略迟到需求。 2026-12-20 补测切焦保留预取、不可见取消、重复及已关闭会话过滤。core、engine、desktop 库测试 160 通过，4 忽略，格式与引擎 Clippy 通过。 | WS-01 |
| QA-01 | P0 / 中 | 用户免测放行 | **真实 WebView2 端到端验证**。2026-12-19 已重建 Release（NSIS **8.47 MiB** / LZMA **8.26 MB** < 15 MB），冷启动红线 P50 **33.18 ms** / 主进程空载 **19.41 MiB**（0 WebView2 进程）；`reader_bench.py`（smoke, 3 runs, pdfium=True）跨格式切换 P50 **10.22 ms**、`peak_rss` **306.33 MB**。L1–L5、Office B1/B2、IPC 实机与 CDP DOM 交互未补测，按用户决定暂缓，不阻塞 QA-02。 | 可运行 QA 构建 |
| QA-02 | P0 / 中 | 本轮待验收，长测暂缓 | **PDF 渲染与资源占用**。2026-12-19 Release 已用 500 页扫描(24MP)/矢量/旋转/CropBox 混合样本 `mixed_500p.pdf` 实测进程树：`pdf_worker` 稳态 **18.0 MiB**（私有 **5.3 MiB**、峰值 **46.5 MiB**）、`main` **32.1 MiB**、`renderer` **94.6 MiB**、`gpu` **81.6 MiB**、整树稳态 **389.7 / 峰值 446.8 MiB**。[本轮非提权 WebView2 实测](#qa-02)覆盖总览、快滑取消、跳页高清与关闭回收。 | QA-01 |
| QA-03 | P1 / 小 | 自测通过（测试稳定性） | **测试稳定性与清理**。已定位并解耦 `PdfWorkerConfig::handshake_timeout`（假 worker 冷启动 Python 握手不再被 250ms 请求超时夹紧至 1s），为临时假 worker 脚本补齐 `Drop` 自动清理，并修复 `officeViewer.test.tsx:607` 的 60ms PPTX 预取竞态；缺 PDFium/样本仍可见且未放宽任何超时断言。2026-12-20 [FILE-02](#a1-a2-recheck) 改用受控复查响应，分别断言刷新后清除旧提示、复查后无变化或重新提示不确定。监控 13 项连续三轮通过，Office 28 项、PDF worker 19 项及类型检查通过。 | — |
| QA-04 | P1 / 中 | 自测通过，待人工 QA | **截图、贴图与托盘实机**。2026-12-20 代码级复核（本机 Linux，非 Windows 实机）：预算静态核对——冻结帧 20M 像素（超限退回光标屏）、贴图缩放 ≤16M 像素/5 倍、滚动拼接 ≤40M 像素/32,768 行、预览 ≤1024×4096；负坐标/多屏坐标换算（`choose_scope`、遮罩放置重试、`nudged_position` 夹紧、前端 origin 平移）与拼接时序（850 ms 一格、两次无位移停、300 ms 沉降）均有纯函数/合成测试覆盖；托盘退出经 `release_shell_resources` 释放热键、滚动捕获、贴图与遮罩，2 s 看门狗兜底。最小修复：UI 回传位图（复制/贴图）与 `compose_pin` 此前仅有 16,384 边长上限、16384×16384 可达约 1 GiB 分配，现按冻结帧 20M 像素预算拒绝；遮罩启动中（窗口已建未显示）重复按热键此前会二次全量捕获并替换待处理帧，现直接返回。残余：单屏本身超 20M 像素（如 8K）仍整屏捕获、峰值随帧约四倍放大，未做拒绝或降采样；贴图数量无上限、每张驻留原图（缩放中间缓冲为 f32，极端宽高比下峰值数百 MB 量级）；遮罩关闭后焦点归还靠系统行为、无显式恢复。**未验证（须 Windows 实机）**：100%/150% 多屏、负坐标副屏、选区像素、标注、滚动接缝、焦点和托盘退出；热键到遮罩 10 次目标 ≤400 ms、贴图 ≤150 ms，记录峰值和每张贴图增量。桌面壳本机缺 `gdk-3.0` 未编译验证。 | QA-01 |
| QA-05 | P1 / 中 | 自测通过，待人工 QA | **桌面兼容复核**。2026-12-20 代码级复核（本机 Linux，非实机）：七语词典各 1390 key 完整、ICU 语法全过，修韩语 `'{action}'` 引号占位符不替换并让检查脚本识别 ICU 引号；逻辑属性纪律近乎无残留、dir 管线完整（现行七语全 LTR），方向字形补 RTL 镜像；Esc 五级分层与 Tab 序无缺口，补 4 个 `aria-modal` 对话框焦点陷阱、全局 `:focus-visible` 焦点环、hover-only 按钮键盘可见、分隔条键盘调宽，自定义快捷键不得再遮蔽固定键（Ctrl+F/P/G/B/D、F2/F5、截图默认键）；粗指针共享控件放大至 36px。平台分支：非 Windows 安全存储改 fail-closed 不再明文落盘（Keychain/libsecret 后端未做，存入将明确报错）、macOS `RunEvent::Opened` 文件关联打开不再丢弃、插件下载非 Windows 用 `curl`、资产源判定不再把 mac/Linux dev server 误判 Windows、locale 字体栈补 system-ui/Apple/Noto CJK、设置页非 Windows 明确禁用 Explorer 预览并报告全局热键不支持。高对比度补 forced-colors 命中/选中/焦点规则；JS 平滑滚动与动画图尊重 `prefers-reduced-motion`；字形按钮补 label、切换钮补 `aria-pressed`、搜索计数改 live region。残余：打包层仍 Windows-only（NSIS/pdfium.dll/fetch/CI），mac/Linux 不可出包；截图/托盘/打印/窗口装饰的非 Windows 降级仍粗糙；Office 搜索高亮无 CSS Highlight 回退、PDF 无捏合缩放、表格/直方图拖拽 mouse-only、树/表格行与命令面板 ARIA 语义未补全。**未验证（须实机）**：Windows 10/11 与 WebView2 版本、讲述人真实朗读、高对比度真实呈现、macOS/Linux WebKit 滚动/焦点/字体/iframe/打印。桌面壳本机缺 `gdk-3.0` 未编译验证。 | — |
| QA-06 | P0 / 中 | 自测通过，待人工 QA | **跨格式回归与发布体积**。2026-12-20 本机 Linux 回归（非 Windows 实机）：Rust 工作区（除桌面壳）721 通过/17 忽略；前端全量 966 通过，失败 21 项经复跑归因——4 项为 QA-05 平台判定变更暴露的测试可移植性（epubClient/epubFrame 期望 Windows `*.localhost` 形态，已按既有模式 stub Windows UA 修复并复跑通过）、17 项为 IPC 契约需 cargo 在 PATH/桌面桥缺 `gdk-3.0`/无 `pdfium.dll`，带 PATH 复跑后仅剩 7 项 PDFium 缺失基线失败，桌面契约 3 文件仍因 `gdk-3.0` 未验。`reader_bench.py` smoke 档 3 轮（release，合成样本，PDF 因无 PDFium 跳过）：跨格式切换 P50 4.21 ms、文本打开 0.94/搜索首批 20.09/取消 20.09 ms、EPUB 打开 0.98/章 0.49/搜索 0.25 ms、DOCX 打开 0.98、PPTX 打开 0.92、XLSX 打开 1.79 ms；与 Windows bench 基线（`win-x64-engine-baseline.json`，100 MB 文本/十万行 XLSX/500 页 PDF）样本与机器均不同，不可直接判达标/回归，仅同名小样本指标无数量级异常。代码级检查：PDFium 随包链完整（fetch 固定版本+SHA、tauri resources、host 资源目录候选、plugin-host 哈希校验发现、关于页实时探测）；托盘 feature 与关窗到托盘/退出释放在位；离线权益 Ed25519 本地校验+14 天宽限、无网络依赖路径；隐私为白名单脱敏日志（5 MB/7 天）且无遥测 SDK；赞助位 `payload_ready=false` 恒折叠不占位。真实缺口修复：安装包文件关联漏登记 PSD/PSB、全部 RAW 扩展名与 `jsonl`/`ndjson`，已补齐并加架构守卫（RAW 清单从引擎源码解析防漂移）与 Python 回归测试。体积口径（非安装包）：前端 dist 2,287,287 B（28 文件）、Linux release `libomniview_ffi.so` 11,974,904 B（引擎+五类查看器，不含 Tauri 壳/前端/PDFium）；历史 Windows NSIS 8.47–8.65 MiB 为压缩口径，趋势无失控迹象，但 `<15 MB` 红线只能 Windows 发布构建+`check_fitness.py` 验证。**未验证（须实机）**：Windows 安装包体积与随包 PDFium、双击关联打开、五类大样本峰值与恢复手感、托盘与断网行为，见人工清单。 | QA-05 |
| QA-07 | P0 / 小 | 待验证 | **阶段验收**。按下方硬指标复测，逐项确认本表已验收或用户明确裁定不纳入；列出未达标项及取舍。未验证不能写通过；由用户确认本阶段完成。 | QA-06、BOOT-02、BOOT-03、QA-02、QA-04 |
| TXT-06 | P2 / 小 | 已完成（用户验收通过） | **关闭标签时的未捕获 Promise 拒绝**。真实 WebView2 E2E 复现 `Uncaught (in promise)`，载荷 `code=INTERNAL_ERROR, detail="unknown doc_id {id}", recoverable=false`。两处迟到调用已收敛：① `TextViewer.tsx` 的 `initDoc()` 对 `textGetInfo`/首次 `textReadViewport` 在关闭后的拒绝补捕获（源码栈实证）；② `readingProgress.ts` 的 `carryReadingProgress()` 吞掉 `docSaveReadingState` 的非致命迟到，真实写失败仍重抛保持重试；共用 `closedDocumentError.ts` 判定。新增 `readingProgress.test.ts` 2 项、`textViewer.test.tsx` 1 项回归。前端 108 文件 979 项通过；真实 WebView2 简单路径 10 次、工作区路径 15 次 `Runtime.exceptionThrown` 均 0。 | TXT-03 |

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
#### BOOT-02 · 本机冷启动分段（2026-12-19 历史原生首页 → 2026-12-20 改回统一 React 主窗口）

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
