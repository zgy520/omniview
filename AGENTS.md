# OmniView — 项目级 AI 工程契约 (`AGENTS.md`)

> 本文件是对全局 `AGENTS.md` 的项目级补充，约束 **OmniView** 的架构边界、技术选型、性能红线与防返工协议。权威接口与数据结构定义见 [`docs/architecture.md`](docs/architecture.md)，Phase 1 详细设计基线见 [`docs/phase1-design.md`](docs/phase1-design.md)。
>
> **最高协同原则**：用户在本项目中同时担任 **产品经理 (PM) + 架构师 + 测试人员 (QA)**。**所有功能需求、关键技术方案与依赖变更必须先经用户明确确认方可实施；每次实现完成后，必须提交代码组织情况与 QA 验收清单供用户审阅确认。**

---

## 1. 项目定位与当前阶段门禁 (Scope & Phase Gates)

- **项目名称**：**OmniView**（极小、极快、丝滑的万能文件查看器 → 编辑器 → 效率增强器 → 本地 AI 知识库）
- **跨端战略与首发优先级**：**Windows 10/11 (x64, WebView2) 优先**，架构从 Day 1 面向 **macOS、Linux、Android、iPadOS/iOS 及其他操作系统**（如 HarmonyOS 等）。
  - 核心原则：**「同一套无头 Rust 核心逻辑 + 各端最合适的独立外壳」**——桌面端优先 Tauri v2（必要时 macOS 可切换原生 SwiftUI 壳），移动端/平板端预留原生壳（iPadOS/iOS 用 SwiftUI，Android 用 Kotlin/Jetpack Compose，其他系统通过标准 C ABI/FFI 接入）。
- **当前阶段**：**Phase 1（MVP）——按切片迭代中**。Phase 0 底座与五大只读查看器（文本/图片/PDF/EPUB/Office）均已落地；Phase 2 尚未启动（`EditableDocument`、`ExportableDocument`、`VfsWriter` 仅有契约，尚无实现）。
  > ⛔ **硬性门禁**：未经用户明确指令批准进入 Phase 2，严禁提前实现 Phase 2+ 能力；下方「Phase 1 严禁事项」继续全部有效。
- **桌面平台能力（ADR-002）**：Snapshot Studio（截图、标注、贴图、滚动截图）与托盘常驻已在桌面壳实现，不属于下表的四阶段文档管线；截图数据不经过文档引擎与 VFS，仅偏好复用 `prefs_get` / `prefs_set`。决策见 [`docs/adr/002-snapshot-studio-and-tray-residency.md`](docs/adr/002-snapshot-studio-and-tray-residency.md)，交互规格见 [`docs/snapshot-studio.md`](docs/snapshot-studio.md)。

### 四阶段演进路线与范围边界

| 阶段 | 核心交付 | 明确边界（防范围蔓延） |
| :--- | :--- | :--- |
| **Phase 0** | Cargo Workspace + Tauri v2 微内核骨架、`omniview-vfs` URI 路由、多标签壳、数据驱动 7 语种 i18n、CI 性能门禁、插件/权益/广告插槽 | 仅含最小文本原型验证管线，不引入重型格式引擎 |
| **Phase 1 (MVP)** | **纯只读查看器**：文本/代码/MD/CSV + 图片 + PDF + EPUB + Office 基础只读 + 推广期非侵入广告位 | **严禁**实现文件写回、格式转换或 AI 问答逻辑 |
| **Phase 2** | **精选轻量编辑**：文本/MD 实时编辑、PDF 批注/签名/合并拆分、图片裁剪标注马赛克 | 不做重型富文本 Word 排版编辑器 |
| **Phase 3** | **增强器、全文搜索与局域网/BYOS 同步**：跨格式标签、统一锚点笔记、本地格式转换、SQLite FTS5 秒搜（含 CJK 分词）、系统磁盘卷/目录浏览基础、同局域网 P2P 直连与跨网 BYOS（WebDAV/S3）接力同步 | 保持零外部数据库依赖 |
| **Phase 4** | **本地/混合 AI 知识库与跨网云同步**：`sqlite-vec` + `FTS5` 70/30 混合检索、RAG 溯源高亮跳转、BYOK / 本地模型 / 托管额度、跨网端到端加密中继/云同步与多端知识库协同 | AI 模型运行时作为可选插件，不捆绑进核心安装包 |
| **长期插件扩展** | 系统磁盘管理（卷/目录操作）、网页查询/浏览与摘录、OFD（国家版式/电子发票）、音视频（`mpv`/FFmpeg + 时间戳笔记 + 语音转写）、压缩包免解压预览等 | 全部基于 `ResourceUri` + VFS/独立插件按需加载 |

### ⛔ Phase 1 严禁事项 (No-Go List)

1. 禁止将 LibreOffice、Chromium、Python 运行时或本地 LLM 权重打包进核心安装包。
2. 禁止在 Phase 1 提前编写编辑写回、格式转换或 RAG 向量检索的实现代码（仅保留接口契约与 SQLite 表演进能力）。
3. 禁止引入带后台跟踪器、重型脚本或弹窗能力的第三方广告 SDK。
4. 禁止通过 JSON Base64 在 Tauri IPC 中传输图片、PDF 位图或大文本块。
5. 禁止在 `omniview-core`、IPC、前端状态或 SQLite 中传递/存储裸操作系统路径（如 `D:\...`），所有文件、目录、磁盘卷与网页资源一律使用规范化 `ResourceUri`。
6. 禁止硬编码任何语言枚举、语种 `if/switch` 分支或自然语言文案（包括代码内英文兜底文本）。
7. 禁止任何 `crates/*`（核心/引擎/VFS/存储/查看器）依赖 `tauri`、`windows`、`objc2`、`jni` 或任何特定 UI/壳框架；严禁把桌面专属交互假设（右键菜单、悬停、固定多窗口）耦合进核心层。
8. 禁止在 Phase 1 编写网络同步传输代码，但 SQLite 表从 `V001` 起必须将全局内容身份（`blake3_hash`）与设备本地 `ResourceUri` 解耦，并预留 `device_id`、`hlc_ts` 与 `deleted_at_hlc` 软删除墓碑列，避免后期同步重构。

---

## 2. 锁定技术栈与依赖策略 (Locked Tech Stack)

- **核心引擎**：Rust（Edition 2021，Cargo Workspace；工具链由根 `rust-toolchain.toml` 固定为 1.100.1，含 rustfmt / clippy，本地、CI 与发布共用；`crates/*` 的三方依赖版本统一登记在根 `Cargo.toml` 的 `[workspace.dependencies]`）；序列化统一用 `serde` + `serde_json`
- **资源寻址与 VFS**：`url` crate（RFC 3986 / 8089 `ResourceUri` 规范化，统一抽象 `file://`、`disk://`、`https://`、`archive://`）
- **桌面外壳**：Tauri v2（复用 Windows 系统 WebView2；启用 `tray-icon` feature，插件为 `tauri-plugin-dialog` 与 `tauri-plugin-single-instance`）
- **前端界面**：TypeScript（`strict: true`）、React 19、Vite、Tailwind CSS v4（仅使用逻辑属性）、Zustand；前端测试为 Vitest + jsdom + Testing Library
- **包管理器**：前端 `pnpm`，Rust `cargo`
- **IPC 类型生成（ADR-005）**：Rust DTO 为唯一来源；`ts-rs = 12.0.1` 仅在默认关闭的 `ipc-contract` 开发 feature 下启用（`default-features = false`，仅 `serde-compat` + `serde-json-impl`），不进入桌面默认发布依赖。已实现 M1–M12 全量收口：覆盖全部无头引擎/领域命令共 20 个（打开、关闭、阅读状态、最近文件 3 个、书签 4 个、取消、`provider_invoke`、M7 偏好/权益/赞助 6 个及 M8 `plugin_status`/`plugin_install` 2 个）、文本 `doc_invoke` 18 个动作、PDF `doc_invoke` 12 个动作（M1 基础只读 + M2 搜索与进度事件，及其后新增的 `pdf.get_initial_info`/`pdf.get_document_details`）、图片 `doc_invoke` 3 个动作（M4 的 2 个及其后新增的 `image.sibling_window`）及 `image.prefetch`（M4）、Office `doc_invoke` 5 个动作（M5 的 3 个及其后新增的 `office.search_sheet`/`office.search_pptx`）、EPUB `doc_invoke` 4 个动作（M6）、桌面 `text_save_excerpt_file`、PDF 附件／打印 3 个命令（M3）、系统平台 15 个命令与 5 类壳事件（M9 的 10 个，及其后新增的 `take_launch_file_uris`、`open_with_default_app`、`tray_destroy`、`remote_image_allow_host`、`remote_image_revoke_doc`）和 Snapshot Studio 全部 15 个命令与 2 类事件（M10 + M11），以及 `ErrorCode`/`AppError` 归一化（`utils/appError.ts`）、动态插件出口边界审计与资产路由边界回归（M12）；通用及领域命令由 `CoreCommandMap` / `CORE_COMMANDS` 约束，桌面契约由壳独立导出到 `generated/desktop/`，统一 pnpm 命令组合两端检查。生成类型、迁移进度与契约测试说明见 [`docs/ipc-contracts.md`](docs/ipc-contracts.md)。
- **国际化引擎**：数据驱动多语种架构——`locales/manifest.json` + 单一词典源 `locales/{bcp47}/common.json`（ICU MessageFormat）；前端 `i18next` + `react-i18next` + `i18next-icu`；Rust 侧不读取词典，系统托盘与贴图菜单等原生文字由前端按当前语言渲染后经命令下发（`tray_set_labels`、`pin_snapshot`，见 ADR-002）；新增语种零代码改动
- **本地存储**：SQLite（`rusqlite`，features 为 `bundled` + `modern_sqlite`；FTS5 随内置 SQLite 编入，由存储层测试断言；WAL 模式），严格顺序递增 SQL 迁移
- **身份、校验与权益**：`blake3`（内容指纹）、`uuid`（v7 文件 ID、v4 设备 ID）、`sha2` + `flate2`（插件包校验与解包）、`ed25519-dalek`（离线权益凭证）
- **QA 测试数据构造**：Python 3（仅用于开发/QA 测试脚本，**零运行时打包进安装包**；优先使用 Python 标准库确定性构造多编码/大文本、合法与畸形 PDF/EPUB/Office/图片样本，如需三方 Python 库仍须经依赖审批并隔离在开发依赖清单中）
- **Phase 1 格式引擎路线（现行实现）**：
  - **Text / Code / MD / CSV**：`chardetng` + `encoding_rs`（编码探测与转码）+ `memchr` + `regex`（行扫描与搜索）+ `pulldown-cmark` + `ammonia` + `math-core`（Markdown 渲染、白名单清洗与 MathML 公式）+ 虚拟滚动（Rust 管分层读取、编码、行索引与搜索，前端仅渲染可视区域）。大文件读取为自研实现：`open_seekable_reader()` + 64 KB 分块 LRU 缓存 + 每 4,096 行一个检查点的稀疏行索引；**未采用** `memmap2` 与 `ropey`
  - **Image**：`image`（JPEG 解码经其传递依赖 `zune-jpeg`）+ `kamadak-exif`（EXIF 解析）+ `roxmltree`（SVG 清洗后以 `image/svg+xml` 交 WebView 原生矢量渲染）；前端以 `<img>` + CSS `transform` 合成层平移缩放；超大图采用瓦片金字塔。**未采用** `resvg` 与 WebGL
  - **PDF**：`libloading` FFI 动态加载随桌面安装包默认内置的 `pdfium.dll`（BSD-3-Clause，开箱即用零下载；高保真 Office / OFD / 音视频 / 本地 AI 等重型扩展采用按需插件）；页面位图用 `image` 编码为 PNG/JPEG
  - **EPUB**：`zip` + `roxmltree` + `ammonia`（HTML 清洗）+ `chardetng` + `encoding_rs`（XML/XHTML/CSS 文本解码）+ `memchr` + `regex`（搜索）+ 自定义协议 `omniview-epub://` + CSS 分页与 CJK 竖排
  - **Office (DOCX/XLSX/PPTX)**：`calamine`（XLSX/XLS/ODS 虚拟表格）+ `zip` + `roxmltree` 轻量 OOXML 解析转语义 HTML，经 `ammonia` 清洗；复杂排版/旧版二进制格式归入后续可选高保真插件

### ⛔ 依赖引入硬性审批门禁（严控安装包体积）

- **未经用户明确同意，严禁新增任何依赖**：无论是 Rust crate（`Cargo.toml`）、前端 npm 包（`package.json`），还是在已有依赖上开启会显著增大产物体积的新 `feature`，都**必须先说明原因并获得用户批准**，严禁静默安装或顺手引入。
- **申请引入任何依赖时必须提供 5 项说明**：
  1. **依赖名称与归属**：属于核心安装包还是按需下载的独立插件。
  2. **引入原因**：为什么标准库（Rust `std` / 浏览器原生 Web API）及现有依赖无法满足。
  3. **体积与内存增量评估**：对 Windows Release 安装包（`< 15 MB` 红线）与空载 RSS 内存的预估影响。
  4. **替代方案对比**：说明是否已评估过更轻量的库或自研最小实现。
  5. **最小化裁剪方案**：Rust 默认优先 `default-features = false` 按需开启最小 `feature`；前端禁止全量引入重型 UI/工具库，严禁引入传递依赖臃肿的包。
- **已采用清单声明**：本节上方所列为现行依赖的主体，完整清单以根 `Cargo.toml` 的 `[workspace.dependencies]`、`apps/desktop/src-tauri/Cargo.toml` 与 `apps/desktop/package.json` 为准；早期候选中的 `memmap2`、`ropey`、`resvg` 未采用。**清单之外的任何库首次写入 `Cargo.toml` 或 `package.json` 前，仍须向用户提交清单并获同意后方可执行。**

---

## 3. 目录结构与分层边界 (Directory Layout & Boundaries)

标注「预留，尚未创建」的条目当前不在仓库中。

```text
OmniView/
├── AGENTS.md                        # 本工程契约
├── Cargo.toml                       # Workspace 成员与 [workspace.dependencies] 统一版本表
├── rust-toolchain.toml              # 精确工具链版本与最小组件集，升级时显式更新并验证
├── .github/workflows/               # ci.yml（Windows：格式、Clippy、测试、前端构建、架构校验）、release.yml（打 tag 时构建并发布 NSIS 安装包）
├── docs/
│   ├── architecture.md              # 权威接口、Schema、IPC/FFI、插件与权益契约
│   ├── phase1-design.md             # Phase 1（纯只读·极致体验）详细设计基线
│   ├── snapshot-studio.md           # Snapshot Studio 交互规格与验收
│   ├── markdown-reader.md           # Markdown 阅读器的渲染输出、安全清洗、数学公式与性能约定
│   ├── ipc-contracts.md             # Rust 同源 IPC 类型、生成一致性与真实客户端边界回归
│   ├── ipc-migration-roadmap.md     # 剩余 IPC 命令／动作／事件迁移顺序、代码落点与验收标准
│   ├── reader-navigation-plan.md    # 阅读界面目录与工具栏规划
│   ├── viewer-consistency-plan.md   # 跨查看器体验一致性盘点、快捷键冲突治理与渐进收口规划（S0–S4）
│   ├── epub-reader-roadmap.md       # EPUB 阅读器剩余优化切片、现状证据、优先级与验收标准
│   └── adr/                         # 架构决策记录 (NNN-short-title.md)，现有 001~006
├── locales/                         # 数据驱动 i18n 清单 (manifest.json) 与各语种词典 ({bcp47}/common.json)
├── scripts/
│   └── fetch_pdfium.py              # 下载并按固定 SHA-256 校验 pdfium.dll，放入 src-tauri/resources/（不入库）
├── tests/
│   ├── generators/                  # Python 测试数据构造脚本（按需生成大文本与各格式样本）
│   ├── scripts/                     # check_architecture.py（依赖/i18n/PDFium 固定值/SQLite 迁移登记一致性，CI 执行）、test_artifact_pins.py 与 test_migration_registry.py（守卫自身的回归测试）、check_fitness.py（发布构建后检查安装包体积）
│   ├── bench/                       # 开发用基准脚本（不进 CI）
│   ├── fixtures/                    # [预留，尚未创建] 少量轻量脱敏静态样本（纳入版本管理）
│   └── .generated/                  # 脚本产出的大文件/基准样本（强制 .gitignore，严禁入库或打包）
├── apps/
│   ├── desktop/                     # 桌面壳（Windows 首发 Tauri v2 + React，兼顾 macOS/Linux）
│   │   ├── src/                     # React UI（外壳、查看器组件、IPC 客户端、状态、i18n、Vitest 测试）
│   │   └── src-tauri/               # 极薄适配层（窗口、托盘、单实例、PlatformHost、Command 转发、自定义协议）+ 桌面平台能力（Snapshot Studio 与全局热键见 ADR-002；另有 Win32 原生打印、DPAPI 安全存储）
│   ├── apple/                       # [预留，尚未创建] macOS / iPadOS / iOS SwiftUI 原生壳
│   └── android/                     # [预留，尚未创建] Android Kotlin / Jetpack Compose 原生壳
└── crates/
    ├── omniview-core/               # 契约层：PlatformHost、EventSink、CancelToken、ResourceUri、VfsProvider、DocumentProvider、DocumentSession、AssetProvider、AnchorCoordinate、AppError、StoragePort、PluginHostPort、DomainEvent、WorkScheduler、HlcClock
    ├── omniview-engine/             # 无头微内核门面（会话、Provider 注册表与四级探测、任务取消、领域事件总线、脱敏日志；编排 VFS、存储、插件与权益），零具体查看器依赖、零 UI/壳依赖
    ├── omniview-wiring/             # 组装根：把内置查看器与扩展注册进 EngineBuilder（ADR-001）
    ├── omniview-ffi/                # C ABI 桥接层（11 个导出函数，头文件 include/omniview_ffi.h）；尚无原生壳接入，接入移动端/原生壳仍须审批
    ├── omniview-vfs/                # 统一 URI 路由与本地 file:// 适配器；disk://、content://、https://、archive:// 为预留 scheme
    ├── omniview-storage/            # SQLite WAL（1 写连接 + 只读连接池）、顺序迁移（现有 V001～V003，已发布迁移只增不改）、HLC 墓碑列；FTS5/向量表为后续演进
    ├── omniview-sync/               # [预留，尚未创建] 跨设备同步引擎：HLC/OpLog 状态同步 + 内容寻址分块 + LAN/WAN 传输
    ├── omniview-plugin-host/        # 插件描述符与清单、SHA-256 校验、in_process_ffi / worker_process 隔离
    ├── omniview-entitlement/        # Ed25519 离线权益凭证与订阅等级（广告可见性判定在前端 policy/adSlot.ts，配置由引擎 ad_slot_config 提供）
    ├── omniview-snapshot/           # 截图的无头字节处理（位图载荷、缩放、贴图、滚动拼接、PNG 与剪贴板位图编码），仅由桌面壳依赖（ADR-002）
    ├── omniview-viewer-{text,image,pdf,epub,office}/  # 相互独立的无头格式垂直切片
    └── omniview-ext-text-insights/  # 文本洞察扩展（日志过滤、时间直方图、Minimap、JSON 惰性树、摘录），经 omniview-wiring 挂载到文本查看器
```

### 强制依赖方向规则

其中 crate 之间的依赖方向由 `tests/scripts/check_architecture.py` 校验（CI 每次执行）；「可交叉编译」一条目前没有自动检查。

- **依赖倒置与极薄外壳**：任何 OS 外壳只能单向调用无头核心——桌面壳 `apps/desktop/src-tauri` 经组装根 `omniview-wiring` 取得 `omniview-engine`，未来 Swift/Kotlin/其他 OS 壳经 `omniview-ffi`——并通过注入 `PlatformHost` Trait 向内核提供平台能力（数据目录、安全凭据库、Android SAF `content://` / iPadOS 安全作用域文件流、系统语言等），**严禁**在外壳中编写文件解析、SQL 语句或核心业务逻辑。
- **微内核与组装根（ADR-001）**：`omniview-engine` 严禁依赖任何 `omniview-viewer-*` 或 `omniview-ext-*` crate，也不直接依赖 `rusqlite`（经 `omniview-core::StoragePort`）；查看器与扩展只在 `omniview-wiring` 注册。桌面壳不得直接依赖 `omniview-viewer-*` 或 `omniview-ffi`。
- **截图例外（ADR-002）**：截图是平台能力，不涉及文档、VFS 与存储；桌面壳直接依赖 `omniview-snapshot`，不经过 `omniview-engine`，也不进入 `omniview-ffi`。
- **核心层无头且可交叉编译**：所有 `crates/*` 必须保持纯 Rust 无头可交叉编译（兼容桌面与移动端 `x86_64/aarch64`）；OS 原生 `PathBuf` 与 `file://` URI 的转换仅允许发生在 `crates/omniview-vfs` 本地适配器边界；业务层禁止假设所有资源均可 `mmap`（`try_local_path()` 返回 `None` 时必须通过 `open_seekable_reader()` 降级）。
- 各 `crates/omniview-viewer-*` **严禁互相依赖**，只能依赖 `omniview-core`（通过 `ResourceHandle` 读取）与基础工具库，**禁止直接依赖 `omniview-vfs` 具体实现**；格式解析错误必须收敛为 `omniview-core::AppError`。

---

## 4. 不可妥协的性能与体积红线 (Fitness Functions)

| 指标 | Phase 1 硬性红线 | 工程保障规则 |
| :--- | :--- | :--- |
| 核心 Windows 安装包 | **< 15 MB** | 复用 WebView2；默认随包内置轻量 `pdfium.dll`（压缩增量 ~2-3 MB，确保 PDF 开箱即用）；高保真 Office / OFD / 音视频 / AI 等重型引擎全部按需下载 |
| 冷启动至可交互 | **< 300 ms** | Rust 主进程极简初始化；插件发现、词典预热与广告位延迟异步加载 |
| 空载常驻内存 (RSS) | **< 70 MB** | 严禁热路径对大缓冲区 `.clone()`，优先引用借用与所有权移动 (`Move`) |
| 100 MB 文本打开 | **< 200 ms** | 分层安全读取（`< 4 MB` 读入即释句柄防 Windows 占锁；大文件采用共享分块随机读 `open_seekable_reader()` + 64 KB 分块 LRU 页缓存 + 稀疏行索引），绝不整文件阻塞读取 |
| 滚动与缩放帧率 | **60 / 120 fps** | 解析、解码与光栅化全部在后台线程池执行，UI 与 Tauri 主线程零阻塞 I/O |

### 二进制传输、并发取消与 FFI 安全红线

1. **零拷贝传输**：小元数据走 JSON IPC；位图、瓦片与 EPUB 资源必须通过 Tauri Custom Protocol（`omniview-asset://` / `omniview-epub://`）或 `tauri::ipc::Response` 原始字节流传输。
2. **FFI 边界安全**：调用 `pdfium.dll` 或未来 OFD/mpv 动态库时，入口必须对所有裸指针判空，并在 Rust FFI 包装层使用 `std::panic::catch_unwind` 拦截 panic，严禁 panic 跨 FFI 边界传播引发未定义行为（UB）。
3. **体积瘦身与审计约束**：Release 构建启用 `lto = true`、`codegen-units = 1`、`strip = true`（因 FFI `catch_unwind` 边界安全需要，保留 `panic = "unwind"` 而不盲目设为 `abort`，通过符号裁剪、按需插件化与最小 feature 控制产物体积）；每次新增依赖后须核对安装包体积增量，逼近 `< 15 MB` 红线立即预警。
4. **跨端插件合规约束**：桌面端（Windows/macOS/Linux）支持按需动态下载原生插件库；iPadOS/iOS 等禁止运行时下发可执行二进制的平台须通过 `PlatformHost::plugin_policy()` 自动切换为静态编入或宿主原生能力桥接。
5. **任务取消与事件推送**：长耗时操作（PDF 光栅化、搜索、后台哈希、索引）必须支持轻量 `CancelToken` 随时取消；引擎通过无头 `EventSink` 单向推送异步进度与通知；非必要不向核心包引入重型异步运行时。

### 前端布局溢出红线 (Layout Overflow Invariants)

用户文档内容（超长行、长 JSON 键值、长文件名/URI、宽表格、长目录标题）**绝不允许撑破窗口、挤出侧栏或令滚动条消失**。jsdom 不做真实布局，以下规则由零依赖布局守卫 `apps/desktop/src/__tests__/support/layoutInvariants.ts` 在**每个前端测试结束时自动审计**（`testSetup.ts` 全局 `afterEach`），违规即测试失败；守卫同时识别 Tailwind 工具类、内联样式，以及从 `src/index.css` 自动解析出的手写 `.ov-*` 类布局语义：

1. **横向 flex 子项**（父容器为 `flex` 且非 `flex-col`）若内部含不换行宽内容（`whitespace-pre/nowrap`、`truncate`、`<pre>`、`w-max`、长不可断单词）或滚动区，自身又不是滚动容器，必须带 `min-w-0`（或 `overflow-hidden`）；需要整块铺满的阅读/视图舞台优先用 `flex-col` 容器包裹（交叉轴拉伸不受内容撑宽）。含宽内容的子项**禁止使用 `0 < flex-shrink < 1`**（如 `shrink-[0.25]`）：小数收缩系数只能吸收部分溢出，`min-w-0 truncate` 也无法生效。
2. **纵向 `flex-1` 子项**内含纵向滚动区时必须带 `min-h-0`。
3. **`1fr` 网格轨道**含宽内容时子项必须 `min-w-0` 或改用 `minmax(0,1fr)`。
4. **滚动容器禁止沿滚动轴普通居中**（`items-center` / `justify-center` + `overflow-auto`），一律改用 `items-center-safe` / `justify-center-safe` 或子元素 `m-auto`，防止溢出部分进入不可滚动区域。
5. **表格单元格**上的 `max-w-*` / `truncate` 在自动表格布局中无效，须放到单元格内层 `<div>` 或使用 `table-fixed`；长路径/键名/URI 等不可断文本使用 `break-all`（代码/路径）或 `wrap-anywhere`（自然语言）。
6. 新增或改动任何查看器/面板时，须在 `layoutGuard.test.tsx` 中以**超长真实数据**覆盖其交互状态；禁止为通过守卫而放宽规则或删减断言。

---

## 5. 核心契约、本地存储与安全规则

- 所有 Trait（`DocumentProvider`、`AnchorCoordinate`）、SQLite Schema、IPC 命令、插件 Manifest 及权益状态机以 [`docs/architecture.md`](docs/architecture.md) 为唯一准绳。
- **SQLite 连接卫生**：每次打开数据库连接必须显式执行并校验以下 Pragma（防止拼写错误静默失效或连接级配置丢失）：
  - `PRAGMA journal_mode = WAL;`
  - `PRAGMA foreign_keys = ON;`
  - `PRAGMA synchronous = NORMAL;`
  - `PRAGMA busy_timeout = 5000;`
- **安全与隐私底线**：
  - EPUB 与 Office HTML 渲染前必须经过 `ammonia` 白名单清洗，并配严格 CSP，禁止执行文档内嵌任意脚本。
  - 在 `omniview-vfs` URI 解析层强制执行协议白名单（仅允许已注册 `VfsProvider` 的 scheme）、规范化与目录穿越校验。
  - **两阶段内容指纹与跨设备身份**：打开瞬间仅用 `头64KB + 尾64KB + file_size` 计算 `fast_fingerprint`（`< 1 ms`）秒开，全量 `BLAKE3` 放后台或加书签/笔记/同步时按需补齐；设备本地 `file://` / `content://` URI 仅存本机 `device_file_bindings` 表，**绝不将单机本地路径同步至其他设备**。
  - **无冲突与软删除铁律**：同步实体严禁物理 `DELETE`，一律采用混合逻辑时钟（HLC）+ `deleted_at_hlc` 墓碑软删除防止离线重连数据复活。
  - **端到端加密与按需拉取**：跨设备同步状态与文件分块离开本机前必须执行端到端加密（E2EE），中继/云端仅接触密文；原文件默认按需分块拉取，严禁在移动网络下静默偷跑大文件同步。
  - **脱敏本地诊断日志**：通过 `PlatformHost::log_dir_uri()` 写入滚动日志（上限 5 MB / 7 天），**严禁记录文档正文、用户原始路径、凭证令牌或 API Key**，仅记错误码、格式类型、体积区间与耗时。
  - 未经用户显式授权，应用保持**零遥测**；不上传任何未授权的本地文档内容。

---

## 6. 国际化 (i18n) 强制规范（零语言硬编码）

- **100% 数据驱动语种**：初期交付语种包配置于 `locales/manifest.json`（首批包含 `zh-CN`、`zh-TW`、`en`、`ja`、`ko`、`de`、`fr`）。**严禁在 Rust 或 TypeScript 中硬编码语言枚举（如 `enum Language`）或 `if (locale === 'zh-CN')` 业务分支**；新增任何语种仅需新增 `locales/{bcp47}/` 词典并登记 `manifest.json`，零代码改动生效。
- **零硬编码文本（含兜底文本）**：TSX 与 Rust 中禁止出现任何面向用户的硬编码自然语言字符串（包括代码内的默认英文 fallback 字符串、窗口标题、原生菜单项与错误描述）；Rust 仅返回 `ErrorCode` + 结构化参数，所有展示文案一律由外部词典包经 ICU MessageFormat 渲染。
- **格式与排序本地化**：复数变化、日期、数字、文件大小及磁盘目录列表排序（Collation）统一由 ICU / `Intl` 驱动，禁止使用 ASCII 字典序替代自然语言排序。
- **弹性布局与方向自适应**：德/法语长度常为中文 2~3 倍，按钮、标签与侧栏严禁固定像素宽度；CSS 仅允许使用逻辑属性（`ms-*` / `me-*` / `ps-*` / `pe-*`），并根据清单中的 `direction`（`ltr`/`rtl`）自动适配。
- **文档级国际化与 CI 门禁**：内置 CJK 与欧洲编码自动探测、清单驱动的多语种字体回退链、EPUB 竖排模式；CI 自动校验 `manifest.json` 内所有注册语种的 Key 完整性与 ICU 占位符一致性。

---

## 7. 商业化与广告合规红线 (Ads → Subscription)

- **推广期广告铁律**：
  - 仅允许出现在 **Home 空页底部卡片** 或 **侧边栏最底端极简静态赞助位**。
  - **文档阅读视口内 0 广告、0 弹窗、0 遮挡、0 自动播放视频**。
  - 广告数据须在首帧渲染完成 **`>= 1500 ms` 后异步拉取**；断网、超时或解析失败时静默隐藏并回收占位空间。
  - 海外版本内置 GDPR/CCPA 隐私同意开关，默认无追踪静态赞助卡片。
- **订阅与离线权益**：
  - `omniview-entitlement` 采用 **Ed25519 本地签名离线凭证**，提供 **`14~30` 天离线宽限期**，断网绝不锁死已购功能。
  - 跨设备同步权益分层：同局域网直连（LAN P2P）服务基础跨端体验；跨网络 BYOS（WebDAV/S3）归属 `Pro`；官方跨网端到端加密中继/云存储归属 `Pro` 或独立存储扩展包。
  - `Pro` 基础订阅与 `ProAiAddon`（官方托管 AI 额度）严格解耦，防止重度 AI 调用击穿固定订阅毛利。

---

## 8. 个人 + AI 防返工协同工作流（PM + 架构师 + QA 强制三段门禁）

- **角色分工**：
  - **用户 = 产品经理 (PM) + 架构师 + 测试人员 (QA)**：负责功能取舍、关键方案拍板、依赖审批、代码组织审阅与最终验收。
  - **AI = 调研 / 提案 / 受控实现 / 自测协作者**：负责检索知识底座、给出对比方案、按已批方案编写代码并自测，**绝不越权做未确认的架构或功能决定**。

### 强制三段式门禁 (Strict 3-Gate Protocol)

1. **Gate 1 — 实施前：功能与关键方案确认（严禁未经批准直接编码）**
   - 启动任何新功能、跨阶段任务、接口/Schema/协议变更或依赖新增前，AI 必须先向用户提交**「方案确认单」**并等待明确批准：
     1. **PM 视角（范围与目标）**：本期做什么、明确不做什么、交互与异常边界。
     2. **架构师视角（关键技术方案）**：核心技术选型与替代方案对比（复杂模块须先检索 `digital-knowledge` O'Reilly 知识底座并附核心依据）；涉及契约变更时先更新 [`docs/architecture.md`](docs/architecture.md) 或拟定 `docs/adr/NNN-*.md`。
     3. **代码组织与依赖预算**：拟新增/修改的 crate、目录、核心文件职责划分，以及新增依赖的 5 项体积评估（遵循第 2 节审批门禁）。
     4. **QA 视角（预期验收标准）**：对应的自动化测试项与可复现人工测试点。
2. **Gate 2 — 实施中：严格按批施工（单切片、零擅改）**
   - 仅在用户明确回复确认后，按已批准方案推进**单个垂直切片**。
   - 若实施中发现方案假设不成立、需要新增未审批依赖、或需调整目录/模块组织，**必须立即暂停编码**，回退至 Gate 1 说明情况并重新获取确认，严禁“顺手改架构”。
3. **Gate 3 — 实施后：代码组织审阅与 QA 验收（未经确认不推进下一切片）**
   - 每次交付完成后，AI 必须向用户提交完整**「交付审阅与 QA 报告」**：
     1. **代码组织情况**：实际新增/修改的目录树、模块职责说明及分层依赖自检（确认无越权依赖、无裸路径/硬编码语言泄露）。
     2. **自动化验证实测**：标准命令的真实运行结果（无跳过、无放松断言）。
     3. **QA 人工验收清单**：分步骤操作路径、边界用例与预期现象，供用户作为 QA 实际测试。
     4. **体积/性能基线与遗留风险**：安装包体积与内存/耗时变化。
   - **未获用户代码组织与 QA 确认前，严禁擅自开启下一个功能切片。**

### 标准验证命令（Windows PowerShell）

CI（`.github/workflows/ci.yml`）执行下列除 `tauri build` 与 `check_fitness.py` 之外的各项。发布工作流在 `tauri build` 后、上传安装包前运行 `check_fitness.py`，超出体积红线即阻断发布。两个工作流均以 `rustup toolchain install --no-self-update` 读取根 `rust-toolchain.toml`，不跟随浮动 stable。前两条是前置准备：缺少 `pdfium.dll` 或生成样本时，依赖它们的部分 Rust 测试会提前返回并计为通过。

- `python scripts/fetch_pdfium.py`（下载并校验 `pdfium.dll`；`tauri build` 打包也需要它）
- `python tests/generators/generate_all.py --out tests/.generated --profile smoke`（完整性能压测改用 `--profile bench`）
- `cargo fmt --check`
- `cargo clippy --workspace --all-targets -- -D warnings`
- `cargo test --workspace`
- `cargo clippy -p omniview-wiring --all-targets --features ipc-contract -- -D warnings`
- `cargo test -p omniview-wiring --features ipc-contract --example ipc_contract`
- `cargo clippy -p omniview-desktop --all-targets --features ipc-contract -- -D warnings`
- `cargo test -p omniview-desktop --features ipc-contract`
- `pnpm --dir apps/desktop typecheck`
- `pnpm --dir apps/desktop test`（先只读检查 IPC 生成产物；更新产物用 `pnpm --dir apps/desktop ipc:generate`）
- `python tests/scripts/check_architecture.py`
- `python -m unittest discover -s tests/scripts -p "test_*.py"`
- `pnpm --dir apps/desktop tauri build`
- `python tests/scripts/check_fitness.py`（须在 `tauri build` 之后运行，核对安装包 `< 15 MB`）
