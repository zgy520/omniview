# OmniView 只读阅读体验优化与演进路线图 (`reader-optimization-roadmap.md`)

> 制定日期：2026-12-14；初始基线：`d1c7ae4`（`feat(desktop): optimize menubar layout, ARIA semantics, and viewer menus (M1-M5)`）。
>
> 本文综合 [`docs/deepseek/deep-research-report.md`](deepseek/deep-research-report.md) 与 [`docs/deepseek/omniview-reader-comparison-c007947.md`](deepseek/omniview-reader-comparison-c007947.md)（两份报告均基于 `c007947`）并结合当前仓库最新源码核实整理而成，作为后续切片迭代的**统一进度跟踪清单**。
>
> **边界与协同约束**：
> - 严格遵守 [`AGENTS.md`](../AGENTS.md) **Phase 1（纯只读）硬性门禁**与依赖审批规则（安装包 `< 15 MB`、空载 RSS `< 70 MB`、冷启动 `< 300 ms`、`crates/*` 零壳/平台框架依赖）。
> - 每个切片严格执行 **Gate 1（方案确认单）→ Gate 2（单切片施工）→ Gate 3（代码组织审阅 + QA 验收）**；切片完成后**必须同步更新本文件的状态看板与进度日志**。
> - 相关文档：[`AGENTS.md`](../AGENTS.md) · [`architecture.md`](architecture.md) · [`phase1-design.md`](phase1-design.md) · [`viewer-consistency-plan.md`](viewer-consistency-plan.md) · [`epub-reader-roadmap.md`](epub-reader-roadmap.md)

---

## 1. 总体进度看板

状态标记：`待确认 (Gate 1)` / `进行中 (Gate 2)` / `待验收 (Gate 3)` / `已完成` / `挂起`

| 站次 | 切片 ID | 名称 | 优先级 | 预计规模 | 当前状态 | 关联提交 | 核心验收摘要 |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| **第一站（度量 + 止血）** | **R0-A** | P0 确定性止血包（PDF 去双渲染、DOCX 滚动/搜索、CSV 窗口排序明示、README 格式分级） | P0 | 小（天级） | `已完成` | `5e81881` | PDF 首屏渲染 `2→1`；DOCX 滚动 rAF 节流 + 搜索 150ms 防抖；CSV 窗口排序/统计范围诚实标注；7 语种 README 对齐支持层级 |
| **第一站（度量 + 止血）** | **R0-B** | 跨格式性能回归基线与生命周期埋点 | P0 | 中（天级） | `已完成（W5 补齐闭环）` | `c154d59` | `tests/bench/reader_bench.py` 覆盖五大格式 + 全扫吞吐，严格 `--compare` 对缺失/跳过指标报错并入库 `win-x64-engine-baseline.json`；`perfTrace` 补齐真实 `firstContentPaintMs`；新增 `desktop_redline_bench.py` |
| **第二站（丝滑切换 + 快捷直达）** | **R1-A** | 图片翻图真预解码与目录浏览体验补齐 | P1 | 中（天级） | `已完成` | `a333c59` | 邻图真预解码、`fit-if-larger` 默认不放大、旋转/复制提层、真全屏 + 幻灯片、滚轮可配（底栏保留 S3 `ViewerStepper`） |
| **第二站（丝滑切换 + 快捷直达）** | **R1-B** | PPTX 切页双缓冲、下一页预取、真全屏与搜索高亮 | P1 | 小（天级） | `已完成` | `f5c6909` | 切页零白闪、下一页后台预取、真全屏与 PDF 对齐、搜索跳页内高亮 |
| **第二站（丝滑切换 + 快捷直达）** | **R1-C** | 电子表格基础只读交互补齐（缩放 / 导航 / 换行 / 隐藏行列） | P1 | 中（天级） | `已完成` | `fd8e25d` | 50–200% `Ctrl+滚轮` 缩放、名称框跳转、`Ctrl+方向键` 跳数据边缘、`wrapText` 渲染、隐藏行列 0 宽高 |
| **第二站（丝滑切换 + 快捷直达）** | **R1-D** | 文本/PDF/EPUB 高频提层与快捷键收口 | P1 | 小（天级） | `已完成` | `75f3365` | 文本补常见源码扩展名与 tail/wrap/直方图快捷键、tail 250ms；PDF 搜索滚动条标记与演示/分屏提层；EPUB `Ctrl+D`/上下章提层/系统字体列表 |
| **第二站（丝滑切换 + 快捷直达）** | **R1-E** | 全命令面板注册表 (`Ctrl+K`) 与 `App.tsx` 结构瘦身 | P1 | 中（天级） | `已完成（W5 收尾）` | `e5b4c0e` | 关闭时零构建懒注册表已覆盖全部查看器（含 DOCX 大纲/宽度、电子表格冻结/跳转/切表），最近文件检索扩展至 100 条（菜单/首页保留 12 条），补齐隐私设置开关与菜单栏 roving tabindex |
| **第三站（结构性深化）** | **R2-A** | 工作预算骨架 (`ViewerWorkBudget`) | P0/P2 | 大（周级） | `已完成（W1/W3 收口）` | `948ad63` | 共享 `WorkScheduler` 现覆盖 Text 视口/后台索引、TextInsights 过滤、Image 邻图预取、PDF 邻页预取（W3 接入）与 Engine 后台哈希；切标签仅清 `Prefetch` 层（W1 修正）；`FirstPaint`/`Moderate` 与 `scheduler_stats` 为预留接口 |
| **第三站（结构性深化）** | **R2-B** | Office 渐进打开与只读能力深化 | P2 | 大（周级） | B1、B2 已提交；**其余挂起** | B1 `4c031b4`；B2 `3354c58` | B1：十万行打开至首窗耗时下降 12.4%。B2：含公式表先出值。按用户决定，Office 后续优化不再排期。 |
| **第三站（结构性深化）** | **R2-C** | PDF 管线深化（速度感知调度/自适应预取/高倍缩放） | P2 | 大（周级） | C1、C2 与 W3 已提交；锁分片/编解码另评 | C1 `f698ae7`；C2 `6034839`；W3 `5042e5c` | C2：主阅读区 600%。W3：滚动速度感知调度（慢滚每页 1 次高清、快滚先低清后停稳高清、低清免污染 64 MiB LRU、预取对齐无损/裁剪并接入 `WorkScheduler`）。 |
| **第三站（结构性深化）** | **R2-D** | 文本/日志/Markdown/CSV/JSON 结构性深化 | P2 | 大（周级） | D1–D3 与 W4 已提交；`.gz`/MD 分段另评 | D1 `31d5c65`；D2 `cb9e8e3`；D3 `96e5f5e`；W4 `2b18028` | W4：CSV 全文件排序（100 万行 Asc 315 ms、Desc 翻转 5 ms、峰值工作集 53.2 MiB）+ 全文件列统计 + 超限跳过明示 + 零分配过滤；大文本 `std::thread::scope` 并行字面量全扫（256 MiB P50 603.93→55.73 ms、4.6 GB/s、10.84×）。 |
| **第三站（结构性深化）** | **R2-E** | 图片超大图首帧提速与零包体积格式扩展 | P2 | 大（周级） | E1、E2 及 W2 收口已完成 | E1 `d931185`；W2 `dbfe91d` | W2：preview 快速缩放泛化至全 8 位格式（6000×4000 JPEG 首屏 737.8→211.7ms、峰值工作集 290.4→151.5MiB）、翻图像素预算与前台优先重解码门、R2-E2 非瓦片 TIFF 方向 1–8 修正。TIFF 多页、HEIC、RAW 另行评估。 |

---

## 2. 基线核实与报告偏差修正（相对 `c007947`）

两份深度报告基于 `c007947` 静态分析。在当前 `HEAD`（`d1c7ae4`）源码复核后，确认以下事实以避免重复施工：

1. **已在 `d1c7ae4` 落地（不再重复立项）**：
   - 合并单行 36px 标题栏/菜单栏、菜单 hover 切换与 `F10`/单按 `Alt` 激活；
   - 菜单焦点与方向键原语、menubar/toolbar ARIA 角色分离、`menuitemradio`/`menuitemcheckbox`；
   - File 菜单去重、打开最近子菜单、Settings（`Ctrl+,`）、Help/AboutModal、精简 View 菜单；
   - 文本查看器模式切为分段控件、PDF/EPUB 前进后退按钮暴露。
2. **已在更早切片落地**：
   - S0–S4 跨查看器快捷键/右键/状态栏收敛（见 [`viewer-consistency-plan.md`](viewer-consistency-plan.md)）；
   - EPUB A–K 切片（标准 CFI v2、竖排 CJK、书内搜索、无障碍 H1、大书性能、DRM 识别，见 [`epub-reader-roadmap.md`](epub-reader-roadmap.md)）；
   - 关闭/进托盘释放空闲缓存（`94bb62a`）、关文档取消在途任务（`a7ab03e`）、共享请求序列 ID（`06015f4`）。
3. **源码复核发现的 3 处报告细微偏差**：
   - **`LegacyUnsupportedCard` 文案已清晰**：[`LegacyUnsupportedCard.tsx`](../apps/desktop/src/components/office/LegacyUnsupportedCard.tsx) 与 7 语种词典已明确提示“轻量预览模式暂不直接解析旧版二进制格式 (.doc/.ppt)”，并非模糊的“打开失败”；真正需要补齐的是 7 语种 README 中的格式清单（补 `.tif`/`.avif`）与支持层级声明（S3/S2/S1/S0）。
   - **CSV 列统计已有局部窗口提示，缺口在排序与过滤后窗口**：[`CsvTableView.tsx`](../apps/desktop/src/components/text/CsvTableView.tsx#L261-L262) 已对未过滤时的局部列统计显示 `csv_col_stats_window_suffix`，但**点击表头排序**时完全没有“仅当前窗口”提示，且全文件过滤命中行数大于当前视口窗口时列统计未触发局部提示。
   - **压缩日志与并行搜索无需新增三方依赖**：工作区根 [`Cargo.toml`](../Cargo.toml#L63) 已包含 `flate2`，`.gz` 日志只读与 `std::thread::scope` 并行搜索均可零新依赖实现；另 `image` crate 未开启 `avif` feature（`.avif` 走 WebView2 原字节透传，超大图瓦片回退需注意边界）。

---

## 3. 分站详细规划

### 第一站（R0）：可验证的快 + 确定性止血

#### R0-A：P0 确定性止血包
- **PDF 首屏去双渲染**（[`PdfPageSurface.tsx`](../apps/desktop/src/components/pdf/PdfPageSurface.tsx)）：
  - 现状：页面首次挂载时无条件立即挂载 `lowSrc`（`scale=0.5`, `priority='normal'`），同时 `pendingHiSrc`（`fullScale`, `priority='high'`）延迟 50ms 才触发，导致每页首屏必然触发两次 PDFium 渲染且低清抢占全局 FFI 锁。
  - 方案：初始挂载（`committedHiSrc === null`）且非快滑态时直接 0ms 触发 `pendingHiSrc`；仅当 `pendingHiSrc` 超过阈值（如 140ms）仍未完成、或处于快滑延迟态时才回退发 `lowSrc`（且降为 `priority='low'`）；已有 `committedHiSrc` 的缩放切换沿用现有双缓冲零闪烁策略，不再触发 `lowSrc`。
- **DOCX 滚动卡顿修复与搜索防抖**（[`DocxReaderView.tsx`](../apps/desktop/src/components/office/DocxReaderView.tsx)）：
  - 现状：`handleArticleScroll` 在每次原始 `scroll` 事件上同步执行 `querySelectorAll('[id^="ov-p-"]')` 并遍历调用 `getBoundingClientRect()`；搜索 `useEffect` 每次键入同步全量 `TreeWalker`。
  - 方案：文章 HTML 变更时缓存段落节点列表；滚动监听改为 `requestAnimationFrame` 合并，并使用二分查找定位当前视口顶部段落；搜索词增加 150ms 防抖（清空搜索或按下 Enter/F3 时立即生效）。
- **CSV 窗口排序与列统计范围诚实标注**（[`CsvTableView.tsx`](../apps/desktop/src/components/text/CsvTableView.tsx) + 7 语种词典）：
  - 现状：排序仅排当前虚拟窗口、未告知用户；全文件过滤后若命中数超过视口窗口，列统计未提示局部范围。
  - 方案：修正局部窗口判定（同时覆盖未过滤与全文件过滤后超出窗口的场景）；排序生效且处于局部窗口时在工具栏显示明确徽章与表头 `title` 提示，同步补齐 7 语种 i18n Key。
- **格式支持矩阵与 7 语种 README 对齐**（`README*.md`）：
  - 补齐已注册的 `.tif` / `.avif`（图片）与 `.xlsm` / `.xlsb`（电子表格）说明；在支持表中明示支持层级（完整只读阅读 / 结构化预览 / 有限预览与旧版 `.doc`/`.ppt` 识别降级），并保持 7 语种一致。

#### R0-B：跨格式性能回归基线与阶段埋点
- **复用并扩展现有基准模式**：沿用 [`tests/bench/office_bench.py`](../tests/bench/office_bench.py) 的「纯 Python 标准库 + `omniview-wiring` `#[ignore]` release 基准测试 + JSON 落盘」架构，新增统一入口 `tests/bench/reader_bench.py` 与 `omniview-wiring` 跨格式基准用例。
- **覆盖场景与指标**：
  - 覆盖五大查看器：Text（大文本/日志首屏打开、跳转、搜索）、Image（读头打开、邻图预取、大图瓦片）、PDF（首屏 `initial_info`、单页渲染、搜索）、EPUB（打开、章节读取、搜索）、Office（DOCX/XLSX/PPTX 首屏与视口读取）；
  - 统计每项 P50/P95、单次及关闭后进程 RSS、取消响应耗时；
  - 输出结构化报告到 `tests/.generated/bench/reader_bench.json`，支持 `--save-baseline` 与 `--compare <baseline.json> --threshold 10`（P95 恶化 >10% 返回非零退出码）。
- **前端开发期轻量阶段标记**：利用浏览器原生 `performance.mark` / `performance.measure` 记录各查看器 `open → first_paint → interactive`（零依赖、零运行时负担、无遥测上报）。

### 第二站（R1）：翻图/翻页丝滑 + 命令面板与高频提层
- **R1-A**：图片邻图真预解码（解决翻图重解码延迟）、`fit-if-larger` 默认模式、工具栏上一张/下一张 + `n/m`、旋转/复制提层、真全屏 + 幻灯片、滚轮行为可配置。
- **R1-B**：PPTX 切页双缓冲（保留旧页直至新页就绪）、下一页后台预取、演示真全屏（与 PDF 一致）、搜索页内高亮。
- **R1-C**：XLSX/XLS/ODS 缩放（50–200% `Ctrl+滚轮`）、名称框可输入跳转、`Ctrl+方向键` 到数据边缘、`wrapText` 多行渲染、隐藏行列 0 宽高。
- **R1-D**：文本补 `c/cpp/h/go/java/sh/sql/jsonl/ndjson` 扩展名、tail/wrap/直方图快捷键、tail 轮询 `600→250ms`；PDF 搜索滚动条命中标记、演示/分屏提至文档栏一层；EPUB 加书签 `Ctrl+D`、上下章移出“更多”、字体改系统字体列表。
- **R1-E**：`Ctrl+K` 命令面板升级为全命令注册表（按需拉取当前查看器动作 + 设置项 + 更多最近文件，保留关闭时零构建）；按职责拆分 `App.tsx`。

### 第三站（R2）：统一工作预算与结构性深化
- **R2-A**：跨格式 `ViewerWorkBudget`（首屏 > 当前视口 > 邻页预取 > 后台元数据/索引；切走即取消；内存压力分级回收与全局 tile 上限）。
- **R2-B**：Office 渐进打开与只读增强（DOCX 单次解析 + 分块挂载 + 批注/修订只读展示 + 局部降级徽标；XLSX 首视口不等公式全量 + 视图层筛选/排序 + 跨表 Find All；PPTX 标题扫描移出首屏 + 缩略图导航/演示者视图）。
- **R2-C**：PDF 管线深化（依 R0-B 实测推进：FFI 锁分片/多 worker 评估、方向速度自适应预取、DPI 缓存自适应、工程图缩放 >500%、编解码税评估）。
- **R2-D**：文本/结构化深化（`std::thread::scope` 并行搜索过滤、复用 `flate2` 只读 `.gz` 日志、大 Markdown 分段懒渲染、CSV 分隔符探测/引号换行容错/全文件排序、大 JSON 懒树搜索）。
- **R2-E**：图片大图与零包体积扩展（EXIF 内嵌缩略图/缩尺解码先行、TIFF 异步转码与多页导航、Windows WIC 经 `PlatformHost` 支持 HEIC、RAW 提取内嵌 JPEG 预览）。

#### R2-B1 · XLSX 大表打开（待人工验收）

- **复测依据**：在 `948ad63` 运行 `python tests/bench/office_bench.py --runs 3`（Release）。`large_100k.xlsx` 打开并取得工作簿信息的中位数为 **539.71 ms**（三次 496.64–610.08 ms）；打开后读取末尾 64 行仅 **0.24 ms**。后者是尾部窗口读取，不是首屏绘制。两组数据用于定位，不能与下方不同轮次的 R0-B P95 直接计算回归比例。
- **定位**：基线分段采样 5 次：单元格读取 447–498 ms，索引整理 11–19 ms，XML 元数据读取 81–140 ms。原实现为去重分配第二个整表向量。[十万行样本](../tests/generators/office_gen.py) 不含公式；含公式工作表用 `workbook_rich.xlsx` 单独计时。
- **改动边界**：首选在现有 `spreadsheet/` 模块内减少冗余遍历和分配，沿用 `ResourceHandle`、`calamine` 与缓存预算；测量放在 `omniview-wiring/tests/engine_integration.rs` 与 `tests/bench/`。保留首表校验、准确行列数和当前 IPC 语义。若必须引入异步元数据或改变错误时机，重新提交方案；本片不做新交互、不加依赖。
- **验收**：同机、同样本、同版 Release 对照“打开 + 首次读取前 64 行”的总耗时，同时记录打开、首窗、尾窗，防止把等待从打开挪到首次读取。若收益未超出重复测量的波动，不宣称提速。回归有/无公式、远端稀疏单元格、重复坐标后值覆盖、损坏首表不进最近文件、缓存上限。人工用十万行表验证表头可读、跳到末行正确，用含公式表核对显示值和公式栏。

**实现与实测**：[稀疏单元格存储](../crates/omniview-viewer-office/src/spreadsheet/mod.rs) 内联不超过 22 个 UTF-8 字节的短文本；通常按行列递增的输入不再排序或复制到第二张表，乱序和重复坐标走稳定排序与原地去重（以最后值为准）。窗口读取每行只定位一次。[大表公式检测](../crates/omniview-viewer-office/src/spreadsheet/xlsx_meta.rs) 按标签局部名检查分隔符，减少整段 XML 的重复查找。打开时仍完整读取首表并检查输入预算，未引入后台延迟校验或改变 IPC。

| 同机 Windows x64 Release，中位数（21 对） | 基线 | B1 |
| --- | ---: | ---: |
| 十万行打开 + 工作簿信息 | 542.52 ms | 475.33 ms |
| **打开至首窗（前 64 行 × 6 列）** | **542.92 ms** | **475.49 ms** |
| 首窗单次读取 / 尾窗单次读取 | 0.22 / 0.14 ms | 0.24 / 0.14 ms |
| 独立含公式样本首窗 | 0.15 ms | 0.17 ms |
| Office 基准进程峰值工作集 | 65.58 MiB | 57.11 MiB |

使用 `python tests/bench/office_bench.py --runs 21 --compare-exe <基线测试可执行文件>`；基线为 `948ad63` 加同一组基准用例及临时阶段计时，最终产品不含计时输出。每次启动独立进程，交替 A/B、B/A；18/21 对打开至首窗更快，逐对节省的中位数为 42.58 ms。原始数据在 `tests/.generated/bench/office_bench.json`。上述时间不包含 WebView2 绘制；峰值工作集不是桌面空载 RSS。

**验证**：Rust 工作区测试与 Clippy、IPC 检查、TypeScript、架构与 i18n 守卫通过；Windows 安装包 8.13 MiB，通过体积门禁。Vitest 全量 676/678：图片动图用例单独复跑通过；日志 Tail 用例仍在 650 ms 内期望 1 次轮询，而现有轮询周期是 250 ms。此切片没有修改前端或放宽测试断言。

#### R2-B2 · XLSX 首窗不等待全表公式扫描（待人工验收）

在 `4c031b4` 使用 Release 契约桥复测：构造三份 100,000 行 × 2 列的 XLSX，A 列为行号，B 列的文件缓存值均为 A+1，仅改变是否保存公式文本。每轮启动新进程并轮换打开顺序，分别在 `doc_open` 后读取前 64 行两次，再读取末尾 64 行核对值和公式。下表为 6 轮本机 IPC 往返中位数，不含 `doc_open`、WebView2 绘制或公式重算。

| 公式分布 | 第一次读取前 64 行 | 再次读取相同窗口 |
| --- | ---: | ---: |
| 无公式 | 0.38 ms | 0.31 ms |
| 仅 `B100000` 有公式（首窗内无公式） | 86.13 ms | 0.29 ms |
| B 列每行均有公式 | 120.34 ms | 0.41 ms |

- **范围**：首屏先显示文件保存的值；选中单元格后补齐公式文本，不重算、不写回。即使唯一公式在表尾，首屏也不应等待它。
- **建议方案**：在 [`office.sheet_range`](../crates/omniview-viewer-office/src/session.rs) 增加可选 `include_formulas`。省略时保留旧响应语义；桌面取值窗口显式传 `false`，公式栏按当前选择单独请求。公式读取支持取消与去重，不在全表扫描期间占用普通视口需要的工作簿锁；迟到结果不覆盖新的选择。复用既有缓存预算、依赖与 IPC 生成流程，先更新 `architecture.md`。
- **落点与验收**：Rust `spreadsheet/` 与 `session.rs`、前端 `officeClient.ts`、`SpreadsheetCanvasView.tsx` 及表格缓存。用上述三类样本分别对照打开至首窗、首窗单次、选中至公式可见、并发滚动与峰值内存；验证旧调用者仍能得到公式、共享公式与缓存值正确，快速切格/切表/关标签不串结果。保留 B1 的损坏首表拒绝打开检查。

**交付实测**：`python tests/bench/office_bench.py --formula-windows --runs 9`。每种模式独立进程、交替先后顺序；同一版 Release 引擎通过 `doc_invoke` 对照省略参数的旧读法与 B2 读法，下表为每组 9 次中位数。两列时间均不含 WebView2 绘制。

| 十万行 × 两列 | 首次取前 64 行（默认 → 只取值） | 打开至取得值（默认 → 只取值） | B2 首次单独查 B100000 公式 | B2 读取第 50001 行起的窗口 | 基准进程峰值 MiB（默认 → 只取值） |
| --- | ---: | ---: | ---: | ---: | ---: |
| 无公式 | 0.13 → 0.14 ms | 319.51 → 287.44 ms | 0.04 ms | 0.20 ms | 73.47 → 73.46 |
| 仅 B100000 有公式 | 91.09 → 0.14 ms | 414.66 → 313.56 ms | 91.84 ms | 0.17 ms | 73.47 → 73.47 |
| B 列每行有公式 | 140.07 → 0.15 ms | 411.48 → 229.20 ms | 137.51 ms | 0.17 ms | 23.79 → 23.79 |

两种含公式样本 B2 均有 9/9 次在公式请求未完成时发起滚动读取；阻塞 I/O 的确定性测试另行验证视口能够先返回。无公式时打开耗时差异不能归因于公式路径。前端仅在已加载的选区稳定 40 ms 后请求公式，复用最近 32 个选择（含已确认无公式）。独立用真实 Release 契约桥和 React/jsdom 从 A100000 按方向键 `→` 选中 B100000，到公式栏 DOM 更新，5 次冷查中位数分别为 253.69 ms（仅表尾）、273.71 ms（每行公式）；这是 DOM 提交延迟，不是屏幕绘制延迟。

**验证**：Office 引擎 43 项、Rust 工作区测试、Clippy、IPC 生成一致性与契约、TypeScript 及架构守卫通过。Vitest 全量 678/679，唯一失败仍是 B1 已记录的日志 Tail 轮询断言。Windows x64 安装包 8,530,761 字节，通过 `< 15 MB` 门禁；桌面空载 RSS 和冷启动时间未重测。

---

#### R2-B3 · 工作簿内跨表查找与跳转（已挂起，保留调研记录）

**已复核的缺口**：用 B2 的 Release 契约桥在 `workbook_sample.xlsx` 查 `ColdStartMs`：`Summary` 为 0 个命中，`Metrics` 为 1 个（`A2`）。[当前查找栏](../apps/desktop/src/components/office/SpreadsheetCanvasView.tsx) 只向 `office.search_sheet` 传当前表索引，而且手动切表会清空结果。因此用户在首页表上无法发现这个已存在的值。

- **用户操作**：保留 `Ctrl+F` 默认搜索「当前工作表」，多表时可选「整个工作簿（可见工作表）」。按显示值匹配；结果写明表名和单元格地址。点击命中或用 `F3` / `Shift+F3` 跨表定位，不因结果导航清空列表。
- **方案与预算**：复用现有 `office.search_sheet`，逐表串行、逐表显示结果，Rust 负责单表匹配，桌面负责范围选择及导航。每次在途请求使用独立 `requestId`；关闭查找、改查新词或关文档时取消并丢弃迟到结果。全簿最多展示 500 条，明确区分截断、部分表失败和真正零命中。不新增依赖、数据库表或 IPC 动作，不读取公式文本、不跨文件索引。
- **落点与验收**：`SpreadsheetCanvasView.tsx`、七语种词典、Office 交互与长表名布局测试。验证从 `Summary` 跳到 `Metrics!A2`；默认单表行为不变；覆盖隐藏表、零命中、截断、取消和切表后迟到返回。对十万行冷表另测取消响应与搜索期间的视口读取：现有扫描循环检查取消，但加载未缓存的工作表仍可能持锁，这一段不能宣称可立即取消。

---

#### R2-E1 · 缩短超大静态 PNG 第一次看到全图的等待（按用户指示提交）

在 `3354c58` 用 `reader_bench.py --profile bench --skip-generate --runs 5` 复测：8000×8000 PNG 打开并取得信息的 P50 为 **8.35 ms**，但生成首张可显示的预览资源为 **1742.07 ms**（五轮 1184.96–3245.43 ms）；随后请求首块高清瓦片为 **109.39 ms**。这些是引擎耗时，不含 WebView2 绘制；611.50 MiB 是整套基准进程的峰值中位数，不能当作 PNG 单项内存。原始基线：`tests/.generated/bench/r2-e1-before-3354c58.json`。本轮文本取消指标超时，未据此判断文本性能。

- **为何先做图片**：同轮 PDF 首页光栅化 P50 为 22.90 ms，100 MB 文本搜索首批结果为 20.41 ms，EPUB 首章读取为 0.86 ms。不同操作不能直接比较速度，但已复现的秒级等待出现在大图预览，而不是文件识别。
- **实施建议**：先在 `tests/bench/` 与 `omniview-wiring` 的图片基准中单独记录冷预览的解码、缩放、PNG 编码及峰值内存，再针对耗时最大的可优化步骤修改 `omniview-viewer-image/src/tile_pyramid.rs`。缓存未命中时现有路径先完整解码，再生成最长边 1600 px 的预览；已经有两阶段缩放和快速 PNG 编码，不能将这两项重复计为改进。复用现有依赖、资源协议和重解码并发上限；如实测只能通过新增解码依赖获益，先返回 Gate 1。
- **验收**：同机交替对照改前/改后，分别记录打开至预览、紧接着的首块瓦片、两步合计及图片单项峰值内存，避免把等待推迟到放大时。用有细字的截图、透明图、带 ICC 的图检查清晰度、透明度与色彩；核对快速切图、取消、重复打开的缓存行为。秒数改善须超过重复测量的波动，且保留原图尺寸、解码预算与瓦片精度。

**定位与实现**：独立冷预览分段计时：改前解码 87–123 ms、缩放 1122–1286 ms、释放原图及编码 26–41 ms。`image` 的第一段最近邻缩放会为这个样本分配 `8000 × 3200 × 16` 字节的浮点中间图。`session.rs` 将已识别的格式与动图标志交给 `tile_pyramid.rs`；对于进入两阶段缩放的静态 8 位 PNG，按原中心采样坐标直接复制原生像素，逐行检查取消，仍用原来的三角滤波完成第二段。16 位图及不适用的尺寸沿用原路径。预览仍为最长边 1600 px；不保留新的解码层，不新增依赖、协议或运行时诊断输出。

**隔离基准**：同一台 Windows 机器、同一张 8000×8000 RGB PNG，`3354c58` 与 E1 各 9 个新进程，交替 AB/BA，不触发相邻图片预取。以下是引擎返回资源的时间，不含 WebView2 解码与绘制；峰值是只跑这一张图的进程工作集。此前跨格式五轮用于选题，不作这组数据的分母。

| 指标 | 改前 P50 → 改后 P50 | 改前 P95 → 改后 P95 |
| :--- | ---: | ---: |
| 打开 → 全图预览就绪 | 1206.24 → **396.11 ms** | 2015.98 → 562.71 ms |
| 单独的冷预览请求 | 1169.23 → **364.23 ms** | 1980.19 → 532.61 ms |
| 预览后请求首块原分辨率瓦片 | 81.09 → 92.75 ms | 155.95 → 147.30 ms |
| 打开 → 全图预览 → 首块瓦片 | 1287.33 → **481.52 ms** | 2171.93 → 706.39 ms |
| 单图进程峰值工作集 | 610.13 → **304.95 MiB** | 610.41 → 304.96 MiB |

改后最慢的冷预览（549.14 ms）也快于改前最快的一轮（1123.36 ms）。瓦片仍按原路径生成，其中位数多 11.66 ms、P95 略低，不据此宣称瓦片提速。两版热请求均复用同一预览 `Arc`。复测入口：`python tests/bench/png_preview_bench.py --runs 9`（可用 `--baseline-exe` 与包含同一基准的改前 Cargo 测试产物交替运行；不同工作树应使用独立 target 目录）。原始记录：`tests/.generated/bench/png_preview.json`。单独复查阶段：`cargo test -p omniview-viewer-image --release --lib bench_static_png_preview_stages -- --ignored --nocapture`。

**验证与产物**：图片引擎 36 项回归通过，另单独执行了分段基准与引擎隔离基准。像素对照覆盖四种 8 位通道布局、奇数边长、透明度、方向、颜色空间及 16 位回退；ICC 用例跨过 3 倍缩放阈值。工作区 Rust 测试、格式、Clippy、IPC 两端检查、TypeScript 和架构/i18n 守卫通过。Vitest 为 678/679，唯一失败仍是 `logAnalysisP0.test.tsx:254` 的既有轮询次数断言。独立输出 `target/r2-e1-qa/release/bundle/nsis/OmniView_0.2.0_x64-setup.exe` 为 **8,535,914 字节**（比 B2 记录多 5,153 字节），体积门禁通过。桌面空载 RSS、启动至交互及屏幕首绘未重测。

---

#### R2-D1 · 日志跟随：向上滚动暂停时不漏记追加行（按用户指示提交）

**复现（`d931185`）**：单独运行 `pnpm --dir apps/desktop exec vitest run src/__tests__/logAnalysisP0.test.tsx -t 'supports Smart Tail'`，旧用例在 650 ms 收到 2 次轮询而非 1 次，符合 R1-D 已批准的 250 ms 周期。另用组件级延迟响应探针：启用跟随 → 推进 250 ms 发出一次请求 → 滚动到历史位置 → 让该请求返回 `appended`（120 → 125 行）。暂停横条出现，但没有预期的 `+5 lines`。这是界面漏报行数，不是文件丢失内容；也与搜索取消基准超时无关。

**原因与范围**：[轮询 effect](../apps/desktop/src/components/text/useTextTail.ts) 依赖 `tailPaused`，暂停会清理旧 effect，其 `active` 标志使已发出请求的响应被忽略。[文本会话](../crates/omniview-viewer-text/src/session.rs) 在返回追加响应前已更新 `last_stat`；若文件此后未变化，下一次只返回 `unchanged`，不会补发这 5 行。仅缩短测试等待不能修复漏报。

**建议方案**：保留 250 ms、每个活动跟随会话最多一个在途轮询；暂停/恢复不重启该会话，处理响应时读取最新跟随状态。暂停时保持阅读位置并只累计一次增量，恢复后回到底部；关掉跟随、切文档或卸载后忽略旧会话返回。修改 `useTextTail.ts` 及 `logAnalysisP0.test.tsx`，沿用原有横条、文案和 `text.poll_tail` 协议；不新增依赖。

**验收**：用假时钟逐个 250 ms 核对调用次数，保留现有追加、恢复、轮转断言；用可控的在途请求覆盖暂停时返回 `+5`、下一次 `unchanged` 后仍是 `+5`、慢请求跨多个周期不重叠、切文档后迟到结果不串入。桌面手测：跟随日志时上滚，在另一程序追加 5 行，应停在原位、提示 `+5`，恢复后能看到新末行。运行定向用例、TypeScript 与完整前端测试。

**交付**：`useTextTail.ts` 只在启停跟随或更换文档时重建轮询。响应通过 React 的 `useEffectEvent` 读取当前暂停及过滤状态；已结束会话的响应不会修改界面。`logAnalysisP0.test.tsx` 用可控响应验证：首个请求未完成且用户上滚时，跨过两个周期仍只有一个请求（修复前同一测试记录到 3 个）；返回后计数 `+5`、滚动位置不变；下一次无变化仍为 `+5`；恢复时的在途追加能显示新末行；关闭再开启、切文档后的旧轮转响应被忽略。

**自动化与产物**：`pnpm --dir apps/desktop typecheck`、`pnpm --dir apps/desktop test`（含 IPC 生成一致性检查，74 个测试文件、681/681 通过）及 `python tests/scripts/check_architecture.py` 均通过。Windows x64 NSIS `target/r2-d1-qa/release/bundle/nsis/OmniView_0.2.0_x64-setup.exe` 为 8,533,658 字节（8.14 MiB，比 E1 小 2,256 字节），通过 `check_fitness.py --target-dir target/r2-d1-qa`。未重测桌面冷启动或空载 RSS。

---

#### R2-D2 · 分号 CSV 自动分列（按用户指示提交）

**复现（`31d5c65`）**：用表头 `Name;City;Note`、数据 `Alice;"Tokyo, JP";VIP` 和 `Bob;Berlin;Standard` 调用桌面实际使用的 `parseDelimitedLine`，按 `.csv` 当前传入的逗号得到每行 **1 列**；把字段间分号替换成逗号作对照，则为 **3 列**，城市值为 `Tokyo, JP`。分隔符在 `CsvTableView.tsx` 和源码着色组件 `TextLineViewport.tsx` 各自由 `.tsv` 标志决定，现有行解析函数本身接受分号。

- **范围与规则**：`.tsv` 继续固定制表符；`.csv` 在逗号、分号之间保守选择。忽略引号内的符号及转义双引号，只在至少两条完整非空样本对分号多列给出一致且优于逗号的证据时选分号；只有一行、证据不足或歧义时仍用逗号。按物理行预览，本片不改跨行字段、数值格式推断或全文件排序。
- **实现与预算**：探测放在 `components/text/utils/csv.ts`；由 `TextViewer.tsx` 从文档起始最多 8 条物理行取样（每行最多检查 1024 字符，截断或引号未闭合的行不参与）。优先复用已有首窗；恢复到文件中部时沿用现有首行补读流程，用已有 `textReadLines` 有界取样。表头原有读取长度不缩短。按文档及编码复用结论，不从过滤结果或滚动窗口重新猜测。`CsvTableView.tsx` 与 `TextLineViewport.tsx` 共享一个结果，零新增依赖、不改 IPC、不扫描整文件。
- **验收**：在上述样本的表格视图能看到 3 列，点选并复制城市单元格得到完整的 `Tokyo, JP`；源码着色也按这 3 列划分。自动化覆盖引号内逗号和分号、转义引号、空及截断行、歧义回退、普通 CSV/TSV、恢复到中部与重新选编码后的迟到响应；验证滚动和过滤不再触发取样、超长单元格不撑宽窗口。回归落在 `textRichViews.test.tsx` 与 `layoutGuard.test.tsx`。

**实现与验证**：`csv.ts` 比较引号外的分隔符数量；若两种符号均给出稳定的多列结构，则保留逗号。`TextViewer.tsx` 统一管理当前文档和编码对应的表头及分隔符，`useTextSearchFilter.ts` 不再另存表头。首窗包含样本时没有额外 IPC；从中部恢复时，保留原表头读取宽度，其余缺失样本最多一次批量读取。`CsvTableView.tsx` 和 `TextLineViewport.tsx` 共用该结果。组件测试验证了单元格复制、源码着色、编码切换后丢弃旧样本、801 行文件过滤以及超长单元格布局。

`pnpm --dir apps/desktop typecheck`、`pnpm --dir apps/desktop test`（含 IPC 生成一致性检查，74 个测试文件、687/687 通过）、架构/i18n 检查均通过。Windows x64 安装包 `target/r2-d2-qa/release/bundle/nsis/OmniView_0.2.0_x64-setup.exe` 为 8,536,526 字节（8.14 MiB，比 D1 增加 2,868 字节），通过 `< 15 MB` 体积门禁。未重测桌面冷启动或空载 RSS。

---

#### R2-D3 · CSV 引号内换行（按用户指示提交）

基线 `cb9e8e3` 的实际行解析器将 `1,"first` 和 `second"` 分成两条；分号样本同样复现。已按 [ADR-007](adr/007-csv-logical-record-windows.md) 在 `omniview-viewer-text/src/csv.rs` 实现流式解析和按需稀疏索引，`session.rs` 管理版本、追加重审和缓存回收。`text.csv_window` 仅返回元数据；表头和单元格走有界的 `csv-window/{asset_id}` 文档资产。桌面端 `useCsvWindow.ts` 负责读取和取消，`CsvTableView.tsx` 显示、筛选并复制逻辑记录，源码及存储锚点仍用物理行。引擎不新增壳依赖，用户提示复用七语种词典。

**资源边界**：每窗至多 128 条记录、256 KiB 序列化字节；每条记录最多保留 32 KiB 解码后字段正文、512 个字段，原始记录跨度上限 64 KiB。未闭合、超限或不适配剩余资产空间的记录在表格中提示不完整，可切源码，不提供残缺单元格复制。切换过滤词需重新分段扫描；不会把未扫完当作 EOF。追加时保留已完成的索引前缀并重扫最后一块。

**Windows x64 Release，100 MiB 多行 CSV，3 个独立进程中位数**（409,600 条记录，首窗口 64 条；引擎端含窗口资产读取，不含 WebView2 绘制和前端轮询间隔）：普通打开 36.44 ms，首个窗口 1.16 ms，首次推进到末段 1.43 s，建好索引后的远跳 0.83 ms，取消请求到返回 0.12 ms，基准进程峰值工作集 15.52 MiB。复测入口：`cargo test -p omniview-wiring --release --test engine_integration bench_multiline_csv_100mib -- --ignored --nocapture`。未测桌面空载 RSS 或冷启动。

**验证与产物**：真实客户端契约覆盖第 500 个物理行内的续行定位、带转义引号与 CRLF 的完整值、仅命中续行的过滤去重和旧资产失效；组件回归覆盖剪贴板及布局。Rust 工作区测试、fmt、Clippy、两端 IPC feature 检查、TypeScript、前端全量 688/688、架构/i18n 及 Python 守卫测试均通过。零新增依赖。`target/r2-d3-qa/release/bundle/nsis/OmniView_0.2.0_x64-setup.exe` 为 **8,543,811 字节**，比 D2 增加 **7,285 字节**，通过 `< 15 MB` 体积门禁。

---

#### R2-C1 · PDF 按翻页方向预取邻页（按用户指示提交）

**复现**：基线 `96e5f5e` 上用现有 `PdfViewer` Vitest 组件夹具，8 页文档以单页模式从第 6 页开始，两次点「上一页」，每次停至预取发出。在 `pdfPrefetchPages` 边界记录到下表（均为从 1 开始的显示页码）。这是请求顺序，不是缓存未命中或实际落屏耗时。

| 当前页 | 现有候选顺序 | 按反向阅读预期 |
| --- | --- | --- |
| 5（从 6 回翻） | 6、4、7 | 4、6、3 |
| 4（从 5 回翻） | 5、3、6 | 3、5、2 |

**方案与范围**：在 `PdfViewer.tsx` 记录同一文档、同一布局的相邻页（双页为相邻跨页组）移动方向，顺序为「沿方向一页、反向一页、沿方向两页」。双页按组展开并保留现有最多 4 页上限。首次打开、恢复位置、非相邻跳转、切文档或布局时回到默认顺序；保留 180 ms 稳定等待。候选选择放在 `pdf/pdfReadingHelpers.ts`，不加 UI、依赖或 IPC；复用 Rust 现有的缓存/在途去重、预取批次替换及可见页优先。暂不调快滑阈值，也不扩缓存或增加 worker。

**验收**：`pdfViewer.test.tsx` 同时断言向前、向后、立即反转、双页含封面、首尾页、跳页和换文档；快速连续点击只发最后一个稳定位置的批次。候选不含当前组、不越界、不重复，单页最多 3 页、双页最多 4 页。用同一份 500 页 PDF 在 Windows Release 正反向翻阅，对比当前页高清画面就绪时间及批次数；候选顺序是确定性验收项，未超过测量波动不宣称提速。

**交付与实测**：`PdfViewer.tsx` 在页或跨页组变化时记录方向，`pdfReadingHelpers.ts` 生成有界候选；同页重渲染保留方向，切文档、切布局及非相邻跳转回到默认顺序。定向组件测试覆盖 180 ms 内的连续回翻，并验证旧文档尚未发出的批次被撤销。

用 Windows x64 Release + WebView2，基线 `96e5f5e` 与 C1 均使用独立 QA 应用标识及新 WebView 配置目录，打开同一 `large_500p.pdf` 的副本。单页模式，按显示页码从 21/56/91 页向后翻、471/436/401 页往回翻，每段 5 次；每次高清层就绪后停 400 ms。按动画帧观察目标高清图已载入、`naturalWidth > 0` 且已从隐藏的待提交层切为可见层；时间从触发翻页按钮算起，不代表显示器实际呈现时间。统计客户端发出的批次，不将其当成 PDFium 实际光栅化次数。

| 方向（各 15 次） | 高清层就绪中位数，改前 → 改后 | 改前 / 改后范围 | 预取批次，改前 → 改后 |
| --- | ---: | --- | ---: |
| 正向 | 23.3 → 20.4 ms | 11.5–27.0 / 12.5–31.8 ms | 15 → 15 |
| 回翻 | 20.7 → 24.0 ms | 14.6–33.8 / 11.5–29.5 ms | 15 → 15 |

回翻首选页命中阅读方向从 0/15 变为 15/15；样本时间范围重叠，不能据此宣称稳定提速。`pnpm --dir apps/desktop typecheck`、`pnpm --dir apps/desktop test`（含 IPC 一致性检查，74 个测试文件、690/690 通过）和架构/i18n 检查通过。无新增依赖、IPC 或 Rust 改动。Windows x64 NSIS `target/r2-c1-qa/release/bundle/nsis/OmniView_0.2.0_x64-setup.exe` 为 **8,545,986 字节**，比 D3 增加 2,175 字节，通过 `< 15 MB` 门禁。空载 RSS 和冷启动未重测。

---

#### R2-C2 · 在现有位图预算内将 PDF 主阅读区放大到 600%（按用户指示提交）

**为什么选这一项**：C1 已纠正预取顺序，500 页样本没有显示稳定的翻页耗时收益，暂不继续调预取延迟。路线图另有明确的阅读需求：放大工程图上的细字和尺寸线。在 `f698ae7` 直接调用 `pdfGeometry.ts` 的现行函数，`stepPdfZoom(5, 1)` 和 `clampPdfZoom(6)` 均返回 5；现有组件测试也明确断言 500% 封顶。

**为什么建议 600%，而不是直接开放 800%**：同一几何探针显示，在 DPR=1 时，500% 的裁剪请求比例为 6.75，600% 对应 8.0（`6 × 96/72`），正好达到当前前端、Rust 缓存键与 PDFium 的裁剪比例上限。800% 原生像素密度需要约 10.67，会被压到 8.0；仅改显示百分比就会放大已有像素。在 DPR=2 时 500% 已触及 8.0，因此不承诺高 DPI 下 600% 能增加细节。以上为几何计算，不是画质实测。

- **范围与实现**：主 PDF 阅读区增加 500% ↔ 600% 一档；工具栏 `+/-`、键盘、Ctrl+滚轮及保存/恢复位置使用同一主视图上限。`pdfGeometry.ts` 管理主视图步进与钳位；核对 `PdfViewer.tsx` 的指针锚点、平移和裁剪复用。分屏及演示的适配倍率单独保持原行为，避免共用函数改值产生连带变化。复用现有高清裁剪层；不加菜单、不加依赖、不改 IPC。整页渲染、预取策略、4096 像素位图边长上限、64 MiB PDF 渲染缓存均不提高。
- **先取证，再实现**：在 `tests/generators/pdf_gen.py` 用 Python 标准库生成带细线、微小矢量文字和四角定位标的大幅面测试页。在 Windows Release 的同一窗口和位置记录 500% 基线，再测 600%；以裁剪位图实际尺寸及映射到同一 PDF 区域的像素密度判断是否增加真实细节。若在 DPR=1、未触发边长保护的样本上也只拉伸旧位图，先报告原因，不通过提高 Rust 上限绕过门禁。
- **验收**：`pdfViewer.test.tsx` 覆盖 500→600→封顶→500、滚轮锚点、90° 旋转后平移到四角、重开恢复，以及分屏/演示隔离；保留已有 25%–500% 档位。在 DPR=1/2 的 WebView2 验证文字/链接与图像对齐、高清层就绪后不留空白；比较改前/改后 500% 及新增 600% 的裁剪请求数、就绪耗时和进程峰值工作集。核对前端回归、架构及安装包体积，以 C1 的 8,545,986 字节为对照。

**实现与实测**：`pdfGeometry.ts` 增加主视图 600% 档位，`PdfSplitPane.tsx` / `PdfPresentationOverlay.tsx` 单独沿用 500% 上限；渲染比例、Rust 端位图和缓存预算、IPC 及依赖未改。`tests/generators/pdf_gen.py` 生成 `engineering_zoom.pdf`（1440 × 1008 pt，含 24 pt 光栅测试纹、2.5 pt 文字、内部链接与四角标）。文件 SHA-256：`55f8c204d8e442bd0307dc2bffdaf4460c7222b8ceca0cc92b93884cf1f82069`。

Windows x64 Release、隔离 QA 应用标识、WebView2 CSS 视口 1100 × 700，在 DPR=1/2 下，各组 3 个新进程。在图心从前一档点 `+` 至目标档，等新的裁剪 `<img>` 完成加载并切换至非隐藏层；密度按其 `naturalWidth / (页面宽 pt × 裁剪宽比例)` 计算，不依赖请求上报的 `scale`。每次升档均观测到 1 次裁剪资源请求。计时不是显示器实际呈现时间；工作集是升档就绪后读取的各进程自启动累计峰值（不含 WebView2 子进程，不相加、不当作空载 RSS）。

| DPR | 版本/目标档 | 裁剪位图 px | 同一段 24 pt 的横向像素 | 就绪中位 ms | 主进程 / PDF worker 峰值中位 MiB |
| --- | --- | --- | ---: | ---: | --- |
| 1 | C1 / 500% | 1944 × 1361 | 162 | 116 | 43.3 / 108.6 |
| 1 | C2 / 500% | 1944 × 1361 | 162 | 118 | 45.0 / 108.9 |
| 1 | C2 / 600% | 2304 × 1291 | **192** | 117 | 43.7 / 108.6 |
| 2 | C1 / 500% | 2304 × 1613 | 192 | 129 | 43.8 / 108.5 |
| 2 | C2 / 500% | 2304 × 1613 | 192 | 130 | 45.0 / 108.8 |
| 2 | C2 / 600% | 2304 × 1291 | **192** | 117 | 43.5 / 108.5 |

在该样本上，标准 DPI 新增横向采样密度约 18.5%；DPR=2 两档均触及 8 px/pt。DPR=2、600% 的单次 worker 峰值最高 114.1 MiB；不把三轮中位数解读为内存或速度优化。实测中心文字层在链接框内、链接框与已知矢量坐标左上角偏差小于 0.02 CSS px；两种 DPR 下旋转 90° 后四角标均可平移到视口，并由已加载的裁剪层覆盖。

**验证与产物**：前端全量 74 个文件、692/692 测试通过（含 IPC 生成一致性）；TypeScript、架构/i18n 检查、18 项 Python 守卫测试均通过。Windows NSIS `target/r2-c2-qa/release/bundle/nsis/OmniView_0.2.0_x64-setup.exe` 为 **8,533,286 字节**（8.14 MiB，比 C1 实测小 12,700 字节），通过 `< 15 MB` 门禁。桌面冷启动及空载 RSS 未重测。

---

#### R2-E2 · 修正 TIFF 主图与胶片带的方向不一致（Gate 1 提案）

**复现**：在 `6034839` 用 Windows Release 契约桥打开三个原始尺寸均为 80×48 的非瓦片 RGBA TIFF，仅更改 TIFF Orientation 标签。读取 `image.get_info` 和引擎 `raw`、`thumb` 资产的 PNG 尺寸。方向 1 三者均为 80×48；方向 6（顺时针 90°）及 8（逆时针 90°）的信息和主图均为 **48×80**，当前文档缩略图却均为 **80×48**。该样本小于 180 px 缩略边长，不涉及缩小导致的取整。[胶片带](../apps/desktop/src/components/image/ImageFilmstrip.tsx) 请求 `sibling-thumb`；目标是当前文件时，Rust 将它分派给 `thumb`，其他邻图则从源文件取方向。

- **范围与方案**：[图片会话](../crates/omniview-viewer-image/src/session.rs) 已在 TIFF 转显示用 PNG 时应用原 EXIF 方向。建议在内部载荷区分「像素已经定向」与「仍须按源方向定向」，让缩略图只做尚未执行的变换；属性面板仍报告原始 EXIF。不要按 MIME 推断（普通源 PNG 和已定向 TIFF 的显示载荷都是 `image/png`）。不改桌面交互、IPC、缓存预算或解码库；本片只修方向，不同时实现 TIFF 渐进解码或多页切换。
- **验收**：在 `session.rs` 测试中用非方形、四角各异的 TIFF 覆盖方向 1–8。用已知角点位置核对主图、当前缩略图和从同目录另一文档请求的邻图缩略图；宽高相等不能证明镜像和 180° 正确。覆盖超过 180 px 需缩小的样本、重复读取命中缓存、ICC/透明度和已有 JPEG/瓦片图回归。Windows 上打开同目录两图，切换当前图前后比对胶片带方向；运行图片 crate、真实资产契约及打包验证。零新增依赖，安装包增量以 C2 的 8,533,286 字节为对照。

---

## 4. 门禁分流清单（不混入当前路线）

| 类别 | 项目 | 原因与去向 |
| :--- | :--- | :--- |
| **独立 ADR 立项** | 多窗口（`Ctrl+Shift+N`）、跨文档双栏分屏、同文件双开 | 需改造单 `activeDocId` 与引擎会话去重模型（见 [`viewer-consistency-plan.md`](viewer-consistency-plan.md) §3） |
| **独立 ADR 立项** | 快捷键自定义 / 重绑定 | 涉及键位持久化、跨平台映射与冲突校验体系 |
| **独立 ADR 立项** | Explorer 空格预览模式（opt-in） | 涉及常驻进程与全局输入钩子，需单独权衡与极小定位的取舍 |
| **Phase 2 / 3（当前冻结）** | EPUB 持久划线 + 笔记与 Markdown 导出 | 属 Phase 2/3「统一锚点笔记」（见 [`epub-reader-roadmap.md`](epub-reader-roadmap.md) §2），须批准进入对应阶段 |
| **Phase 2 / 长期扩展（当前冻结）** | 图片另存 / 删除 / 重命名 / 设壁纸 | 涉及本地文件写操作，违反 Phase 1 纯只读红线 |
| **Phase 3（当前冻结）** | 跨文件全文检索（SQLite FTS5） | 属 Phase 3 能力 |
| **明确不做** | PDF 批注编辑/表单/OCR、Office 编辑/公式重算、Markdown WYSIWYG、图片修图、云书库/DRM 解密、内置 `libheif`/`LibRaw`/LibreOffice | 与极小（`< 15 MB`）、极快、本地优先只读定位冲突 |

---

## 5. 进度更新日志

| 日期 | 切片 | 变更摘要 | 提交 |
| :--- | :--- | :--- | :--- |
| 2026-12-14 | 建档 | 综合两份 DeepSeek 报告与 `d1c7ae4` 源码核实，建立 R0–R2 路线图与进度看板；准备启动第一站（R0-A / R0-B）Gate 1 确认 | — |
| 2026-12-14 | R0-A | 完成 Gate 2/3 施工、自动化验证（`tsc --noEmit`、IPC 契约、`73/73` 测试文件 `666/666` 用例、`check_architecture.py` 0 违规、`test_*.py` 14/14）与 QA 确认，提交归档 | `5e81881` |
| 2026-12-14 | R0-B | 落地跨格式引擎基准套件（`reader_bench.py` + `bench_reader_cross_format_suite` + `test_reader_bench.py`）与前端原生 `perfTrace` 埋点；全套 Rust/前端/Python 验证通过、采得首份本机 release 基线并通过 QA 确认归档 | `c154d59` |
| 2026-12-14 | R1-A | 完成邻图 `sibling-view` 真预解码 LRU、`fit-if-larger`、顶栏一层旋转/复制、真全屏、幻灯片与滚轮行为切换，以及 7 语种词典与单测；通过 QA 确认归档 | `a333c59` |
| 2026-12-14 | R1-B | 完成 PPTX 切页双缓冲 + 12 页有界 LRU + 60ms 稳定后下一页预取、原生全屏演示与 `CSS.highlights` 页内搜索高亮；相关前端测试集与架构守卫全绿并通过 QA 确认归档 | `f5c6909` |
| 2026-12-14 | R1-C | 完成电子表格 50–200% 缩放（`Ctrl+滚轮`/`Ctrl++/-/0` + 视口控制器）、名称框跳转、`Ctrl+方向键` 数据边缘跳转、`wrapText` 多行 Canvas 绘制与隐藏行列 0 宽高；通过全套 Rust/前端/IPC/架构守卫与 QA 确认归档 | `fd8e25d` |
| 2026-12-14 | R1-D | 完成文本扩展名一级路由补齐 + `Alt+Z/T/H` 快捷键 + Tail 250ms、PDF 滚动条搜索命中标记 + 分屏/演示一层提层、EPUB `Ctrl+D` 快速书签 + 分页上下章提层 + 预设/系统阅读字体下拉框，以及 7 语种词典与单测；通过 QA 确认归档 | `75f3365` |
| 2026-12-14 | R1-E | 完成命令面板懒注册表（`commandRegistry` + `CommandPalette`，已接入 Text/Image/PDF/EPUB/PPTX 与 12 条最近文件；DOCX/表格注册与更大最近列表留待 W5 补齐）与 `App.tsx` 结构拆分（拆出 `ShellTopMenubar` / `ShellStatusBar` / `ShellFileContextMenu`）；11 个核心测试集 160/160 全绿 | `e5b4c0e` |
| 2026-12-14 | R2-A | 落地四级 `WorkPriority`（`FirstPaint > Viewport > Prefetch > Background`）与按 `doc_id` 清理、引擎 `WARM_SESSION_BUDGET = 2` + `doc_set_active` + `MemoryPressure` 回收、`SharedTileCache` 全局 `48 MiB` 瓦片封顶与 `DecodedImagePool::heavy_decode_gate`（当前调度器覆盖文本/洞察/图片/PDF 预取与引擎后台哈希，`FirstPaint`/`Moderate` 为预留分级） | `948ad63` |
| 2026-12-15 | R2-B1 | 复测十万行 XLSX，并核对打开、首窗公式扫描和尾窗读取的计时边界；提出首个 Office 子切片，等待 Gate 1 确认 | 基线 `948ad63` |
| 2026-12-15 | R2-B1 | 实现、21 对同机基准及首表第 65 行损坏的回归用例已按用户指示提交。人工走查结果未单独记录；前端回归结果见 §3。 | `4c031b4` |
| 2026-12-15 | R2-B2 | 完成三种公式分布的同机基线对照，定位到首窗读取同步加载全表公式；提出向后兼容的分离读取方案。 | 基线 `4c031b4` |
| 2026-12-15 | R2-B2 | 按用户指示提交值与公式分离、可取消的同表扫描合并、选区过期保护及三类基准。自动化结果见 §3；未单独记录人工走查结果。 | `3354c58` |
| 2026-12-15 | R2-B3 | 用同一工作簿的两张表复核单表搜索边界并提出跨表导航方案；等待 Gate 1 确认。 | 基线 `3354c58` |
| 2026-12-15 | 排期调整 | 按用户决定挂起 B3 及后续 Office 优化。非 Office 方向完成 5 轮基准复测，推荐 R2-E1 大 PNG 首张预览，待 Gate 1 确认。 | 基线 `3354c58` |
| 2026-12-15 | R2-E1 | 完成静态 PNG 预览等像素缩放、9 对 Release 基准与打包验证；按用户指示提交并转入下一切片调研。桌面人工走查结果未单独记录。 | `d931185`；对照 `3354c58` |
| 2026-12-15 | R2-D1 | 独立复现旧轮询断言，并用延迟响应复现暂停后漏记 `+5`；已提出修复范围，待 Gate 1 确认。 | 基线 `d931185` |
| 2026-12-15 | R2-D1 | 按用户指示提交跟随会话与暂停状态分离。前端 681/681 及安装包体积门禁通过；桌面人工走查结果未单独记录。 | `31d5c65`；对照 `d931185` |
| 2026-12-15 | R2-D2 | 用逗号/分号两组样本核对实际行解析器及两个视图的分隔符来源，提出有界取样与共享分列方案，待 Gate 1 确认。 | 基线 `31d5c65` |
| 2026-12-15 | R2-D2 | 按用户指示提交分号 CSV 自动分列。前端 687/687、类型与架构检查及安装包体积门禁通过；桌面人工走查结果未单独记录。 | `cb9e8e3`；对照 `31d5c65` |
| 2026-12-15 | R2-D3 | 用户确认 CSV 多行字段方向；已复现并核对跨窗口、过滤及换行保真边界，提出逻辑记录窗口契约，待关键方案确认。 | 基线 `cb9e8e3` |
| 2026-12-15 | R2-D3 | 按用户指示提交 CSV 逻辑记录窗口；跨行/跨块回归、100 MiB 基准及 NSIS 实测见 §3。桌面人工走查结果未单独记录。 | `96e5f5e` |
| 2026-12-15 | R2-C1 | 组件探针复现反向翻页仍按正向排序预取；已拟定相邻页/跨页组优先级及复测标准，待确认。 | 基线 `96e5f5e` |
| 2026-12-15 | R2-C1 | 按用户指示提交方向感知预取；500 页 PDF 的 Release 对照和 690/690 前端回归见 §3，未单独记录人工走查结果。 | `f698ae7`；对照 `96e5f5e` |
| 2026-12-15 | R2-C2 | 核对主视图 500% 上限、现有裁剪路径及 Rust 位图预算；提出 600% 工程图阅读切片和真实细节验收方法，待 Gate 1 确认。 | 基线 `f698ae7` |
| 2026-12-15 | R2-C2 | 按用户指示提交主视图 600% 缩放；两种 DPR 的位图实测、692/692 前端回归及安装包见 §3。未单独记录桌面人工走查结果。 | `6034839`；对照 `f698ae7` |
| 2026-12-15 | R2-E2 | Release 引擎资产复现非瓦片 TIFF 当前缩略图与主图方向不一致；拟定一次定向和八种方向的角点验收，待确认。 | 基线 `6034839` |
| 2026-12-15 | W1 | 复审止血包：切标签改为仅清理 `Prefetch` 单层保留 `Background` 哈希/索引；XLSX 公式扫描失败不再永久缓存为无公式；新增 `office.sheet_data_edge` 支持表格 `Ctrl+方向键` 跨 chunk 跳转；PPTX 在途预取命中复用；EPUB `Ctrl+D` 去重/提示/兜底；Tail 轮询错误显式可见；JSON 树过滤超预算明示。全套 Rust/IPC/前端/架构守卫通过并经用户确认提交。 | `d6f747a` |
| 2026-12-15 | W2 | 图片全链路收口（含 R2-E2）：大图 preview 快速缩放泛化至全 8 位格式（6000×4000 JPEG 7 轮同机 Release A/B：`open_to_preview` P50 737.80→211.69 ms，峰值工作集 290.36→151.48 MiB）；`HeavyDecodeGate` 前台优先+可取消且 sibling 会话接入共享 `decoded_pool`；前端预解码 LRU 改按解码后 RGBA 像素计账；非瓦片 TIFF 方向 1–8 主图/自身缩略图/邻图缩略图四角一致；图片 `F5` 真全屏与底栏首末张环绕统一。全套验证通过并经用户确认提交。 | `dbfe91d` |
| 2026-12-15 | W3 | PDF 滚动速度感知调度 + 工作预算真相收口：EMA 滚速区分慢滚（直出高清、队列深度门控 140ms 回退）与快滚（先低清占位、停稳后再出高清）；低清占位免污染 64 MiB 渲染 LRU；`pdf.prefetch_pages` 补可选 `lossless` 字段并按快滚/裁剪态自适应；PDF 预取接入引擎共享 `WorkScheduler::Prefetch`；修正路线图三处自述。全套验证（Rust/IPC/前端 699/699/架构守卫）通过并经用户确认提交。 | `5042e5c` |
| 2026-12-15 | W4 | CSV 全文件排序/列统计 + 大文本并行字面量搜索：`text.csv_window` 扩展有界全文件排序（1M 行 / 32 MiB 键池，Asc 排序 P50 315.13 ms、Desc 缓存翻转 5.09 ms、峰值工作集 53.20 MiB，超预算诚实拒绝）、全文件列统计（唯一值 100k/8 MiB 封顶标 `+`、含 Min/Max）、`skipped_oversized_records` 超限漏检明示及零分配过滤匹配；大文本 `>=16 MiB` 字面量搜索改用 `std::thread::scope` 换行对齐波分片并行 + UTF-8 64 KiB ASCII 预筛（256 MiB 7 轮交替 Release A/B：603.93→55.73 ms，424.92→4604.98 MB/s，10.84×，峰值工作集 4.52→6.32 MiB）；`reader_bench` 补齐 `text_search_full_scan_ms`。全套验证（Rust/IPC/前端 700/700/架构守卫）通过并经用户确认提交。 | `2b18028` |
| 2026-12-15 | W5 | 桌面红线测量闭环 + 命令面板与壳层收尾：`reader_bench.py --compare` 改为对基线缺失与跳过指标严格失败并补单测入 CI，顺带发现并修复 `WorkScheduler` 跳过已取消排队 `text.search` 时漏发终态 `search_completed` 的根因（`SearchCompletionGuard`），产出并入库 25 项零跳过 Windows x64 Release 引擎基线 `tests/bench/baselines/win-x64-engine-baseline.json`（含 `text_search_full_scan_ms` P50 20.25 ms、`text_cancel_latency_ms` P50 20.30 ms、`image_8k_preview_ms` P50 361.25 ms、`peak_rss_mb` 306.31 MiB）；`perfTrace` 补齐真实 `firstContentPaintMs` 覆盖五大查看器；新增 `tests/bench/desktop_redline_bench.py`（因本机有运行中单实例 `omniview-desktop.exe` PID 27324 未强杀，实测其主进程工作集 39.02 MiB，退出托盘后可直接运行冷启动实测）；补齐 DOCX/电子表格命令面板注册、100 条最近文件检索（菜单/首页保持 12 条）、记录最近文件设置开关与菜单栏 WAI-ARIA roving `tabIndex`。全套验证（Rust/IPC/前端 702/702/架构守卫）通过并经用户确认提交。 | 已提交（见 `git log`） |
| 2026-12-15 | T1 | 文本搜索精确定位与换行一致性：命中批次首个命中立即推送、并行首波 `workers × 256 KiB` 头部探测，前端首批 0 ms 落屏（100 MiB 第 0 行唯一命中 7 轮 Release：首次命中 P95 并行字面量 2.37 ms / 串行字面量 0.13 ms / 串行正则 0.52 ms，旧实现约 233 ms 需等全扫）；256 MiB 全扫 5 轮交替复测 60.18 ms / 4264 MB/s（W4 记录 55.73 ms / 4605 MB/s，差约 7%，在同机噪声与首波小分片开销量级内，未单独归因）。`text.read_full_line` 增 `around_byte` 命中居中窗口，超长单行深处命中自动揭示（左裁 `…` 标记）；前端高亮对齐 Rust `fold_char`（`STRASSE`↔`Straße`、`İ` 无偏移）、单行上限 48→2,000、当前命中独立样式与同行逐个横向定位、滚动条命中刻度；UTF-16 LE/BE 换行严格按字节序并在切换时重建偏移，状态栏 `LF`/`CRLF`/混合标识。纯 CR 换行与 WebView2 实机折行未覆盖。全套验证通过（前端 706/707，唯一失败 `epubViewer` TOC 用例在基线 `2fd72b9` 同样复现，非本切片引入）并经用户确认提交。 | 已提交（见 `git log`）；基线 `2fd72b9` |
| 2026-12-16 | V1 | 评审复核止血包（基线 `1a93ced`，13 处，零新增依赖、零 IPC/Schema 变更）。**确定性缺陷**：命令面板 4 条命令改用已存在的词典键，架构守卫新增"代码引用的 i18n 键必须存在于词典"检查及守卫自测；带无实体 `<!DOCTYPE>` 的 SVG 可打开、EPUB 同类章节恢复标准 CFI（声明实体的 DTD 仍拒绝）；`list_dir` 改为按名称取前 20,000 项（原为枚举顺序前 2,000 项），图片查看器保证当前图片始终在自己的同目录列表内；引擎偏好登记 `image.wheel_action`。**上一批提交的回退**：调度器按任务提交时的优先级清理，老化进 `Prefetch` 队列的 `Background` 任务不再被切标签清掉；邻图预解码先看尺寸再决定是否解码，并记住放不进缓存的文件；XLSB/XLS/ODS 公式读取失败时照常返回值；`text.read_full_line` 命中窗口封顶 64 KiB。**不稳定用例**：PDF 预取缓存用例、PDF 空闲回收用例、`imageViewer` 动图逐帧用例改为不依赖时序。验证：`cargo test --workspace` 连续 4 轮 561/561、前端连续 4 轮 713/713、三组 Clippy、两端 IPC 契约、类型检查、架构守卫与 27 项 Python 守卫测试均通过；契约桥实测五项原缺陷不再复现。修复后 `cargo test -p omniview-viewer-pdf --lib` 连跑 40 轮，上述两条 PDF 用例 40/40 通过；另有两条依赖 Python 假 worker 握手的用例各失败 1 次（`valid_progress_cannot_extend_past_total_timeout`、`invalid_progress_flood_shuts_worker_down_without_extending_deadline`，均为握手超时，出现在整机变慢的两轮），本切片未改动也未处理。独立输出 `target/v1-qa` 的 NSIS 安装包 8,590,140 字节（同提交未改动时为 8,590,812 字节），通过 `< 15 MB` 门禁；冷启动与空载 RSS 未测（本机有运行中的单实例）。**未处理**：1,200 万像素级照片在现有 24 MiB 单项预算下仍不预解码（只是不再白解码）；CSV 文本排序规则与小数逗号待决策；Illustrator 带实体声明的 SVG 仍打不开；超过 20,000 个条目的目录里，名称序排在前 20,000 之后的图片能回到列表末尾，但到不了真实的前后邻图；GB18030 等双字节编码下，超长单行命中的揭示窗口可能从半个字符起读，命中左侧出现乱码（评审已复现，不在本切片 13 处之内）。 | 已提交（见 `git log`）；基线 `1a93ced` |

### 附：R0-B 首份本机 Release 引擎基线（2026-12-14，`--profile bench --runs 3`，`pdfium=True`）

| 指标 | P50 | P95 | 备注 / 发现 |
| :--- | ---: | ---: | :--- |
| `text_open_ms` (`large_100mb.txt`) | `1.32 ms` | `1.57 ms` | 远低于 `< 200 ms` 红线 |
| `text_viewport_ms` | `0.19 ms` | `0.33 ms` | 首屏 60 行 |
| `text_search_first_batch_ms` | `20.54 ms` | `20.59 ms` | 100 MB 文本首批命中 |
| `text_cancel_latency_ms` | `20.26 ms` | `20.42 ms` | 远低于 250 ms 目标 |
| `image_small_open_ms` / `siblings_prefetch` | `1.67 ms` / `0.69 ms` | `1.71 ms` / `0.75 ms` | 读头与邻图会话预取 |
| `image_8k_open_ms` (`huge_8000x8000.png`) | `0.90 ms` | `0.93 ms` | 读头秒开 |
| **`image_8k_preview_ms`** | **`1405.94 ms`** | **`1412.66 ms`** | **实测瓶颈 #1**（全解码再缩图，直接指向 **R2-E**） |
| `image_8k_tile0_ms` | `85.88 ms` | `86.28 ms` | 单瓦片生成 |
| `pdf_open_ms` / `initial_info` (`large_500p.pdf`) | `4.61 ms` / `0.31 ms` | `25.68 ms` / `0.32 ms` | 500 页渐进首屏 |
| `pdf_page0_render_ms` (1.5x) / `details` | `11.34 ms` / `2.85 ms` | `11.42 ms` / `2.87 ms` | 单页光栅与后台全量元信息 |
| `epub_open_ms` / `chapter0` / `search` | `0.99 ms` / `0.30 ms` / `0.15 ms` | `1.10 ms` / `0.43 ms` / `0.16 ms` | `oreilly_style_rich.epub` |
| `docx_open_ms` / `docx_html_ms` | `1.21 ms` / `0.69 ms` | `1.23 ms` / `0.74 ms` | `document_rich.docx` |
| `pptx_open_ms` / `pptx_slide0_ms` | `0.80 ms` / `0.59 ms` | `0.81 ms` / `0.60 ms` | `slides_rich.pptx` |
| **`xlsx_open_ms`** (`large_100k.xlsx`) | **`396.44 ms`** | **`402.25 ms`** | **实测瓶颈 #2**（打开期全量扫描；`xlsx_viewport_ms` 仅 `0.15 ms`，直接指向 **R2-B**） |
| `cross_format_switch_cycle_ms` | `10.01 ms` | `10.31 ms` | 五大格式连续打开+首屏+关闭全循环 |
| **`peak_rss_mb`**（含 8000×8000 解码峰值） | **`610.92 MB`** | **`610.94 MB`** | 主要由 8K 图像全解码触发，R2-E 重点治理 |
