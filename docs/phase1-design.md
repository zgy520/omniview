# OmniView — Phase 1（纯只读·极致体验）前期设计方案 (`phase1-design.md`)

> 本文件是 [`architecture.md`](architecture.md) 在 **Phase 1（MVP）** 的详细设计基线，所有实现切片须严格遵守 [`AGENTS.md`](../AGENTS.md) 规定的 **Gate 1 → Gate 2 → Gate 3** 审批流程及依赖审批门禁。

---

## 1. Phase 1 定位、体验四准则与克制边界

### 1.1 极致体验四准则（O'Reilly 知识底座支撑）

结合 O'Reilly 专著工程实践（*Web Performance Daybook, Vol. 2* 的 200ms 交互响应红线、*Mastering The Faster Web* 的感知耗时优化、*High Performance Images* 的请求合并与缓存命中、*Rust Essentials* 与 *Learning Rust* 的流式/缓冲 I/O），Phase 1 围绕四条不可妥协的体验准则打磨：

1. **首帧先亮，细节渐进**：打开任何文件在 `< 100~200 ms` 内必须呈现可交互内容（大文本先扫描首屏 2,000 行、PDF/超大图先出低清预览再异步补高清、全量 `BLAKE3` 放后台）。
2. **绝不阻塞 UI 与系统操作**：所有解析、解码、光栅化与搜索全部运行在 Rust 后台线程池并绑定 `CancelToken`（快滑或切页立即取消废弃任务）；`< 4 MB` 文件一次性读完立即释放句柄，绝不在 Windows 上霸占文件锁。
3. **把“快与干净”做成可见的产品气质**：单实例多标签（`< 50 ms` 接管资源管理器双击打开的新文件）、一键无边框沉浸阅读模式、状态栏克制显示 `体积 · 编码/页数 · 打开耗时`、阅读区零弹窗零干扰。
4. **阅读进度跨重启/移动不丢**：打开瞬间使用两阶段指纹 `fast_fingerprint`（`< 1 ms`）对齐记录，后台补齐 `BLAKE3`；文件改名或移动目录后仍通过 `AnchorCoordinate` 精准回到上次行号/页码/CFI。

### 1.2 严格克制边界（Phase 1 No-Go）

- **只覆盖五大类纯只读查看**：文本/代码/MD/JSON/CSV、图片、PDF、EPUB、Office 基础只读。
- **本期绝不实现**：任何文件写回编辑、格式转换、网络同步传输代码、本地 AI/RAG 推理、重型高保真 Office 引擎或追踪型广告 SDK（仅保留 `V001` Schema、接口契约与非侵入静态广告插槽）。

---

## 2. 统一外壳交互体验设计 (`apps/desktop`)

- **单实例多标签接管**：桌面外壳注册单实例锁；资源管理器中连点不同格式文件时，复用现有窗口在 `< 50 ms` 内新开标签页，避免多进程重复冷启动。
- **沉浸阅读与主题系统**：支持一键隐藏标题栏/状态栏/侧栏进入无边框沉浸模式；内置 4 套基础护眼主题（纯白 / 暖纸 / 羊皮 / 暗黑），并随系统浅色/深色自动切换。
- **全局快捷键与命令面板 (`Ctrl+K`)**：所有动作名与快捷键描述全部走 `locales/manifest.json` 驱动的 i18n Key；布局严格采用逻辑 CSS 属性适配德/法语长文本。
- **克制状态栏**：固定单行高度，按需展示 `file_size`（`Intl.NumberFormat` 本地化）、格式指标（编码/行数/分辨率/页码）与 `open_ms`。
- **非侵入推广期广告位**：严格遵循 `architecture.md §6.2` 状态机——仅限 Home 空页底部或侧栏最底端，首帧后延迟 `>= 1500 ms` 异步加载，断网/超时自动折叠为 `0px`，**阅读视口内恒为 0 广告**。

---

## 3. 五大只读查看器详细设计

### 3.1 文本 / 代码 / Markdown / JSON / CSV (`omniview-viewer-text`)

| 维度 | 设计规格 |
| :--- | :--- |
| **分层安全读取** | `< 4 MB` 一次性读入内存并立即关闭文件句柄（零占锁）；`>= 4 MB` 采用共享权限 `open_seekable_reader()` + **64 KB 分块 LRU 缓存**，并轮询 `live_stat` 检测外部修改。早期候选的 `mmap`（`memmap2`）与 `ropey` 未采用。 |
| **秒开稀疏行索引** | 打开瞬间仅扫描前 2,000 行立即上屏（`< 50 ms`）；其余部分后台构建**稀疏行偏移索引**（每 `4,096` 行记录 1 个字节偏移，100 MB 仅占 ~300 KB 内存），完成后通过 `EventSink` 更新总行数。 |
| **超长单行防护** | 针对单行 10~50 MB 的压缩 JSON/日志，按视口列范围切片下发前端，禁止将整行巨型字符串塞入 DOM 导致 WebView2 排版卡死。 |
| **编码零乱码** | `chardetng` 采样前 64 KB 自动探测 UTF-8 / UTF-16 / GB18030 / Shift-JIS / EUC-KR / Windows-1252，`encoding_rs` 零拷贝流式转码；状态栏支持一键切换编码重解（`text_set_encoding`）。 |
| **视图与搜索** | DOM 恒定虚拟滚动仅渲染 ~80 行；代码仅对可视区做轻量语法高亮；支持自动折行、Markdown「纯文本/排版阅读」切换、CSV 对齐分列预览；流式搜索通过 `EventSink::SearchHitBatch` 分批推送并支持 `CancelToken`。 |

### 3.2 图片 (`omniview-viewer-image`)

- **覆盖格式**：PNG / JPEG / WebP / GIF（动图帧播放）/ BMP / ICO / TIFF / SVG（矢量无损缩放）。
- **GPU 视口手感**：Canvas 2D / WebGL 硬件加速变换，支持**以鼠标光标为中心** 60/120fps 无级缩放、惯性拖拽、90° 旋转、1:1 / 适应窗口 / 棋盘格透明背景切换。
- **目录零延迟秒切**：打开图片时通过 `image_list_siblings` 按当前 locale `Intl.Collator` 排序获取前后邻居列表，后台低优先级预解码 `前 2 张 + 后 2 张`，左右方向键切换零等待。
- **超大图防 OOM**：分辨率超过 `4096 × 4096` 时后端生成双层瓦片金字塔，先通过 `omniview-asset://image/...` 返回低清全图（`< 30 ms`），再按视口裁剪异步拉取高清瓦片；侧栏可折叠查看尺寸、色彩空间与 EXIF 元数据。

### 3.3 PDF (`omniview-viewer-pdf` + 默认内置 PDFium 引擎)

- **开箱即用与 FFI 隔离守卫**：核心 Windows 安装包默认内置 BSD-3-Clause `pdfium.dll`（压缩增量 ~2-3 MB，整包 `< 15 MB`），**离线直接秒开，0 下载弹窗**；仅在组件意外缺失/损坏时由 `omniview-plugin-host` 触发修复引导（支持一键拉取或本地导入，强制 SHA-256 与 `abi_version` 校验）。所有 FFI 调用严格在互斥锁内包裹空指针判空 + `std::panic::catch_unwind`。
- **两级零白屏渲染管线**：
  1. 翻页/快滑瞬间优先渲染 `0.5x` 低清快速页占位（杜绝白屏闪动）；
  2. 视口停稳 `50 ms` 后在后台线程池补绘 HiDPI `2x` 高清页；
  3. 用户快速划过中间页时触发 `CancelToken` 立即取消未执行的旧页任务，避免 CPU/内存堆积。
- **零拷贝传输与阅读能力**：位图统一走 `omniview-asset://pdf/<doc_id>/page/<index>?scale=...` 原始字节流；支持连续滚动 / 单页 / 双页对开、TOC 目录大纲、缩略图侧栏、透明文本层选中复制、流式全文搜索与高亮定位，并按 `PdfPageRect` 恢复进度。

### 3.4 EPUB (`omniview-viewer-epub`)

- **安全与流式解析**：使用流式 XML 事件解析读取 ZIP + OPF/NCX/Nav 目录结构；所有章节 XHTML 经 `ammonia` 严格白名单清洗后通过自定义协议 `omniview-epub://<doc_id>/<internal_spine_path>` 加载，配合严格 CSP 彻底拦截文档内嵌 `<script>` 或外部资源嗅探。
- **极致电子书阅读**：支持仿真分页（单栏/双栏）与连续滚动切换、4 套护眼主题、字号/行距/页边距/字体栈调节、**中日韩竖排（`writing-mode: vertical-rl`）与注音（Ruby）**，按 `EpubCfi` 精准恢复阅读进度。

### 3.5 Office 系列只读 (`omniview-viewer-office`)

- **XLSX / XLS / ODS**：Rust `calamine` 解析多 Sheet 与格式化单元格值 → 前端轻量 **Canvas 虚拟表格**（多 Sheet 切换、首行冻结、列宽拖动、单元格复制），十万行流畅滚动且不阻塞主线程。
- **DOCX**：Rust 流式解析 OOXML（`document.xml`、`styles.xml`、`relationships`）→ 渲染为语义化分页 HTML（完整覆盖标题、段落、基础字体/对齐样式、列表、表格与内嵌图片，图片经 `omniview-asset://office/<doc_id>/media/<rel_id>` 零拷贝传输）。
- **PPTX**：Rust 解析幻灯片 XML 与媒体关系 → 左侧缩略页导航 + 右侧 SVG/HTML 画布 + 方向键切页。
- **边界透明**：对于含复杂宏、复杂浮动文本框/SmartArt 或旧版二进制 `.doc`/`.ppt` 文档，清晰提示“当前为轻量极速预览模式”（复杂高保真留待后续可选按需插件），绝不将 LibreOffice 等重型引擎引入核心包。

---

## 4. Python QA 测试数据构造矩阵 (`tests/generators/`)

Python 3 仅作为开发/QA 构造脚本运行（优先使用标准库确定性随机种子，输出至 `.gitignore` 的 `tests/.generated/`，绝不打入安装包），支持 `--profile smoke`（快速回归）与 `--profile bench`（性能红线压测）：

| 所属切片 | 构造脚本目标样本 (`smoke` / `bench`) | 核心 QA 验证目标 |
| :--- | :--- | :--- |
| **Slice 0 / 1** | 100 MB 多段落 UTF-8 文本、`GB18030` / `Shift-JIS` / `EUC-KR` / `UTF-16LE` 样本、`10 MB` 单行压缩 JSON、多列 CSV | `< 200 ms` 秒开、60fps 滚动、`< 4 MB` 零占锁、全编码无乱码、超长单行不卡顿 |
| **Slice 2** | 标准 PNG/JPEG/WebP/GIF 动图/SVG、带 EXIF 旋转标识图、`8000 × 8000` 超大图 | 旋转方向正确、邻图预解码秒切、超大图瓦片金字塔不 OOM |
| **Slice 3** | 标准多章节 EPUB、含 `<script>alert(1)</script>` 恶意 EPUB、日文/繁体竖排 + Ruby 注音 EPUB | `ammonia` + CSP 拦截脚本 100% 生效、竖排排版正常、CFI 恢复准确 |
| **Slice 4** | 500 页合成矢量/文本 PDF、截断/损坏头/异常交叉引用表的畸形 PDF | `CancelToken` 快滑取消生效、畸形 PDF 不崩溃主进程且返回结构化 `AppError` |
| **Slice 5** | 10 万行多 Sheet XLSX、含样式/表格/内嵌图片的 DOCX、多页 PPTX | Canvas 虚拟表格流畅滚动、DOCX 内嵌图零拷贝加载、非支持旧版文档友好降级提示 |

---

## 5. 垂直切片实施路线图 (Slice 0 ~ Slice 6)

每个切片严格遵守 `AGENTS.md §8`：**Gate 1 方案与依赖确认 → Gate 2 单切片施工 → Gate 3 代码组织审阅与 QA 实测确认**。

| 切片 | 范围与核心交付 | 客观 QA 验收重点 |
| :--- | :--- | :--- |
| **Slice 0 (Phase 0 底座)** | Git 初始化、Cargo Workspace、`apps/desktop` Tauri v2 极薄壳、`omniview-core` / `omniview-vfs` / `omniview-storage (V001)` / `omniview-engine`、7 语种 `locales/manifest.json`、脱敏滚动日志、Python 构造器 v1 | 空壳安装包 `< 10 MB`、冷启动 `< 300 ms`、`crates/*` 零 `tauri` 依赖、动态加测试语种零改代码、Python 生成 100MB 多编码文本 |
| **Slice 1 (文本查看器)** | `omniview-viewer-text`（分层读取 + 稀疏行索引 + 多编码 + 虚拟滚动 + 流式搜索 + MD/CSV） | 100MB 文本 `< 200 ms` 秒开、60fps 滚动、`< 4 MB` 零占锁、CJK 零乱码、10MB 单行不卡 |
| **Slice 2 (图片查看器)** | `omniview-viewer-image`（主流格式 + SVG/GIF + 光标中心缩放 + 相邻预解码 + 超大图瓦片 + EXIF） | 60/120fps 缩放拖拽、左右键秒切、8000×8000 不 OOM |
| **Slice 3 (EPUB 阅读器)** | `omniview-viewer-epub`（流式 ZIP/OPF + `ammonia` 清洗 + `omniview-epub://` + 分页/主题/竖排 + CFI） | 恶意 `<script>` 零执行、日/繁竖排正常、CFI 跨重启恢复 |
| **Slice 4 (插件宿主 + PDF)** | `omniview-plugin-host`（内置发现/异常恢复/SHA-256 验签/FFI 防护）+ `omniview-viewer-pdf`（内置 PDFium 两级渲染 + `CancelToken` + 大纲/搜索/选词） | 核心安装包仍 `< 15 MB`、PDF 离线开箱即用零下载弹窗、快滑 500 页不卡、畸形 PDF 不崩主进程 |
| **Slice 5 (Office 只读)** | `omniview-viewer-office`（XLSX Canvas 虚拟表 + DOCX/PPTX 轻量流式预览） | 10 万行 XLSX 流畅滚动、常规 DOCX/PPTX 秒开无乱码、边界提示清晰 |
| **Slice 6 (体验精修与发行)** | 单实例多标签、文件关联、全局快捷键/`Ctrl+K`、非侵入广告位与 `omniview-entitlement` 离线鉴权、全量性能回归与 Windows 安装包 | 全红线达标（`< 15 MB` / `< 300 ms` / `< 70 MB`）、阅读区 0 广告、7 语种 UI 无截断溢出 |
