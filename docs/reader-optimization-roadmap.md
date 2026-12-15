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
| **第一站（度量 + 止血）** | **R0-B** | 跨格式性能回归基线与生命周期埋点 | P0 | 中（天级） | `已完成` | `c154d59` | `tests/bench/` 覆盖五大格式热/冷/切换/取消/RSS，支持 JSON 输出与 `--compare` 回归检测 |
| **第二站（丝滑切换 + 快捷直达）** | **R1-A** | 图片翻图真预解码与目录浏览体验补齐 | P1 | 中（天级） | `已完成` | `a333c59` | 邻图真预解码、`fit-if-larger` 默认不放大、旋转/复制提层、真全屏 + 幻灯片、滚轮可配（底栏保留 S3 `ViewerStepper`） |
| **第二站（丝滑切换 + 快捷直达）** | **R1-B** | PPTX 切页双缓冲、下一页预取、真全屏与搜索高亮 | P1 | 小（天级） | `已完成` | `f5c6909` | 切页零白闪、下一页后台预取、真全屏与 PDF 对齐、搜索跳页内高亮 |
| **第二站（丝滑切换 + 快捷直达）** | **R1-C** | 电子表格基础只读交互补齐（缩放 / 导航 / 换行 / 隐藏行列） | P1 | 中（天级） | `已完成` | `fd8e25d` | 50–200% `Ctrl+滚轮` 缩放、名称框跳转、`Ctrl+方向键` 跳数据边缘、`wrapText` 渲染、隐藏行列 0 宽高 |
| **第二站（丝滑切换 + 快捷直达）** | **R1-D** | 文本/PDF/EPUB 高频提层与快捷键收口 | P1 | 小（天级） | `已完成` | `75f3365` | 文本补常见源码扩展名与 tail/wrap/直方图快捷键、tail 250ms；PDF 搜索滚动条标记与演示/分屏提层；EPUB `Ctrl+D`/上下章提层/系统字体列表 |
| **第二站（丝滑切换 + 快捷直达）** | **R1-E** | 全命令面板注册表 (`Ctrl+K`) 与 `App.tsx` 结构瘦身 | P1 | 中（天级） | `已完成` | `e5b4c0e` | 保持关闭时零构建，打开瞬间拉取当前查看器动作 + 设置项 + 更多最近文件；拆分 `App.tsx` 降低耦合 |
| **第三站（结构性深化）** | **R2-A** | 统一跨格式工作调度预算 (`ViewerWorkBudget`) | P0/P2 | 大（周级） | `已完成` | `948ad63` | 首屏 > 视口 > 预取 > 后台元数据四级优先级；切走立即取消；内存压力分级回收与全局 tile 预算封顶 |
| **第三站（结构性深化）** | **R2-B** | Office 渐进打开与只读能力深化 | P2 | 大（周级） | B1、B2 已提交；**其余挂起** | B1 `4c031b4`；B2 `3354c58` | B1：十万行打开至首窗耗时下降 12.4%。B2：含公式表先出值。按用户决定，Office 后续优化不再排期。 |
| **第三站（结构性深化）** | **R2-C** | PDF 管线深化（锁分片/自适应预取/高倍缩放/编解码评估） | P2 | 大（周级） | C1 已提交；其余待排期 | C1 本次提交 | C1：相邻翻页时，优先预取沿阅读方向的邻页。速度调节、DPI 缓存、高倍缩放及锁/worker 评估另行排期。 |
| **第三站（结构性深化）** | **R2-D** | 文本/日志/Markdown/CSV/JSON 结构性深化 | P2 | 大（周级） | D1、D2、D3 已提交；其余待排期 | D1 `31d5c65`；D2 `cb9e8e3`；D3 `96e5f5e` | D3：CSV 引号内换行，源码保持物理行，表格按完整记录显示与过滤。 |
| **第三站（结构性深化）** | **R2-E** | 图片超大图首帧提速与零包体积格式扩展 | P2 | 大（周级） | **E1 已提交**；其余待排期 | `d931185` | E1：8K 静态 PNG 打开到预览资源就绪的中位数由 1206 降至 396 ms。TIFF 多页、HEIC、RAW 等格式扩展另行评估。 |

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
| 2026-12-14 | R1-E | 完成全命令面板懒注册表（`commandRegistry` + `CommandPalette` 通用/专属命令/全量最近文件检索/设置项 + 五大查看器接入）与 `App.tsx` 结构瘦身（拆出 `ShellTopMenubar` / `ShellStatusBar` / `ShellFileContextMenu`，净减 571 行）；11 个核心测试集 160/160 全绿并通过 QA 确认归档（第二站全部收官） | `e5b4c0e` |
| 2026-12-14 | R2-A | 落地四级 `WorkPriority`（`FirstPaint > Viewport > Prefetch > Background`）与按 `doc_id` 瞬时出队取消、引擎 `WARM_SESSION_BUDGET = 2` + `doc_set_active` + 三级 `MemoryPressure` 回收、`SharedTileCache` 全局 `48 MiB` 瓦片封顶与 `DecodedImagePool::heavy_decode_gate` 串行化重解码（消除 8K 并发 2× RSS 尖峰）；全工作区 Rust/IPC/前端/架构验证与 QA 确认归档 | 本次提交 |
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
| 2026-12-15 | R2-C1 | 按用户指示提交方向感知预取；500 页 PDF 的 Release 对照和 690/690 前端回归见 §3，未单独记录人工走查结果。 | 本次提交；对照 `96e5f5e` |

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
