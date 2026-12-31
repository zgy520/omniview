# OmniView 工程实施参考

本文件承接 [AGENTS.md](../AGENTS.md) 中按任务读取的技术细节、布局规则与验证命令。它不新增规划、审批或架构决策；门禁和红线以 AGENTS.md 为先，接口与 Schema 以 [architecture.md](architecture.md) 为准，排期、自测和验收状态记在 [Phase 2 总表](phase2-roadmap.md#order)。目录和依赖现状以实际仓库与锁定清单为准。变更对应领域前须阅读相应小节。

<a id="stack"></a>
## 技术栈与格式引擎

- **核心引擎**：Rust（Edition 2021，Cargo Workspace；工具链由根 `rust-toolchain.toml` 固定为 1.100.1，含 rustfmt / clippy，本地、CI 与发布共用；`crates/*` 的三方依赖版本统一登记在根 `Cargo.toml` 的 `[workspace.dependencies]`）；序列化统一用 `serde` + `serde_json`
- **资源寻址与 VFS**：`url` crate（RFC 3986 / 8089 `ResourceUri` 规范化，统一抽象 `file://`、`disk://`、`https://`、`archive://`）
- **桌面外壳**：Tauri v2（复用 Windows 系统 WebView2；启用 `tray-icon` feature，插件为 `tauri-plugin-dialog` 与 `tauri-plugin-single-instance`）
- **前端界面**：TypeScript（`strict: true`）、React 19、Vite、Tailwind CSS v4（仅使用逻辑属性）、Zustand；前端测试为 Vitest + jsdom + Testing Library
- **包管理器**：前端 `pnpm`（CI 使用 Node 22，E2E 需 22.13+），Rust `cargo`
- **轻量编辑**：CodeMirror 6 五个基础包与十个 `@codemirror/lang-*` 语法包按需加载；画布复用 React、DOM、SVG 和 Canvas。写操作与只读查看器隔离，参见 [IPC 边界](ipc-contracts.md#phase2)。
- **笔记文字块编辑**：ProseMirror 8 个核心包，首次在画布按键或按下鼠标时懒加载。阅读视图与存储格式不依赖它，见 [ADR-028](adr/028-structured-note-documents.md)。
- **IPC 类型生成（ADR-005）**：Rust DTO 为唯一来源；`ts-rs = 12.0.1` 仅在默认关闭的 `ipc-contract` 开发 feature 下启用（`default-features = false`，仅 `serde-compat` + `serde-json-impl`），不进入桌面默认发布依赖。已实现 M1–M12 全量收口：`CoreCommandMap` 覆盖 26 个通用命令（含 WS-06 有序阅读状态保存、WS-07 历史控制、WS-08 的 `doc_get_identity` 及 FILE-01 的 `doc_get_resource_status`），`doc_invoke` 和 `provider_invoke` 按格式生成动作映射。桌面契约由壳独立导出到 `generated/desktop/`，统一 pnpm 命令组合两端检查。命令与事件清单、`ErrorCode`/`AppError` 归一化、动态插件出口审计、资产路由和契约测试说明见 [`docs/ipc-contracts.md`](ipc-contracts.md)。
- **国际化引擎**：数据驱动多语种架构——`locales/manifest.json` + 单一词典源 `locales/{bcp47}/common.json`（ICU MessageFormat）；前端 `i18next` + `react-i18next` + `i18next-icu`；常规运行期由前端按当前语言渲染后经命令下发原生文字（`tray_set_labels`、`pin_snapshot`，见 ADR-002）；**例外（主窗口初始标题）**：桌面壳在创建 WebView2 前读取同源 `locales/` 词典解析主窗口/副窗口初始标题（无硬编码自然语言兜底），进入 React 后由前端接管；新增语种零代码改动
- **本地存储**：SQLite（`rusqlite`，features 为 `bundled` + `modern_sqlite`；FTS5 随内置 SQLite 编入，由存储层测试断言；WAL 模式），严格顺序递增 SQL 迁移
- **身份、校验与权益**：`blake3`（内容指纹）、`uuid`（v7 文件 ID、v4 设备 ID）、`sha2` + `flate2`（插件包校验与解包）、`ed25519-dalek`（离线权益凭证）
- **QA 测试数据构造**：Python 3（仅用于开发/QA 测试脚本，**零运行时打包进安装包**；优先使用 Python 标准库确定性构造多编码/大文本、合法与畸形 PDF/EPUB/Office/图片样本，如需三方 Python 库仍须经依赖审批并隔离在开发依赖清单中）
- **Phase 1 格式引擎路线（现行实现）**：
  - **Text / Code / MD / CSV**：`chardetng` + `encoding_rs`（编码探测与转码）+ `memchr` + `regex`（行扫描与搜索）+ `pulldown-cmark` + `ammonia` + `math-core`（Markdown 渲染、白名单清洗与 MathML 公式）+ 虚拟滚动（Rust 管分层读取、编码、行索引与搜索，前端仅渲染可视区域）。大文件读取为自研实现：`open_seekable_reader()` + 64 KB 分块 LRU 缓存 + 每 4,096 行一个检查点的稀疏行索引；**未采用** `memmap2` 与 `ropey`
  - **Image**：`image`（JPEG 解码经其传递依赖 `zune-jpeg`）+ `kamadak-exif`（EXIF 解析）+ `roxmltree`（SVG 清洗后以 `image/svg+xml` 交 WebView 原生矢量渲染）；前端以 `<img>` + CSS `transform` 合成层平移缩放；超大图采用瓦片金字塔。**未采用** `resvg` 与 WebGL
  - **PDF**：`libloading` FFI 动态加载随桌面安装包默认内置的 `pdfium.dll`（BSD-3-Clause，开箱即用零下载；高保真 Office / OFD / 音视频 / 本地 AI 等重型扩展采用按需插件）；页面位图用 `image` 编码为 PNG/JPEG
  - **EPUB**：`zip` + `roxmltree` + `ammonia`（HTML 清洗）+ `chardetng` + `encoding_rs`（XML/XHTML/CSS 文本解码）+ `memchr` + `regex`（搜索）+ 自定义协议 `omniview-epub://` + CSS 分页与 CJK 竖排
  - **Office (DOCX/XLSX/PPTX)**：`calamine`（XLSX/XLS/ODS 虚拟表格）+ `zip` + `roxmltree` 轻量 OOXML 解析转语义 HTML，经 `ammonia` 清洗；复杂排版/旧版二进制格式归入后续可选高保真插件

<a id="directory"></a>
## 目录导航（示意）

标注「预留，尚未创建」的条目当前不在仓库中。

```text
OmniView/
├── AGENTS.md                        # 本工程契约
├── Cargo.toml                       # Workspace 成员与 [workspace.dependencies] 统一版本表
├── rust-toolchain.toml              # 精确工具链版本与最小组件集，升级时显式更新并验证
├── .github/workflows/               # ci.yml（Windows：格式、Clippy、测试、前端构建、架构校验）、release.yml（打 tag 时构建并发布 NSIS 安装包）
├── docs/
│   ├── architecture.md              # 权威接口、Schema、IPC/FFI、插件与权益契约
│   ├── phase1-roadmap.md            # 只读阶段历史与实测
│   ├── phase2-roadmap.md            # 当前开发、优化与验收总表
│   ├── core-operations.md           # 已实现的操作入口与快捷键
│   ├── snapshot-studio.md           # Snapshot Studio 交互规格与验收
│   ├── markdown-reader.md           # Markdown 阅读器的渲染输出、安全清洗、数学公式与性能约定
│   ├── ipc-contracts.md             # Rust 同源 IPC 类型、生成一致性与真实客户端边界回归
│   └── adr/                         # 架构决策记录 (NNN-short-title.md)，长期方向见 ADR-010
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
    ├── omniview-storage/            # SQLite WAL（1 写连接 + 只读连接池）、顺序迁移（现有迁移版本以 architecture.md 为准，已发布迁移只增不改）、HLC 墓碑列；FTS5/向量表为后续演进
    ├── omniview-sync/               # [预留，尚未创建] 跨设备同步引擎：HLC/OpLog 状态同步 + 内容寻址分块 + LAN/WAN 传输
    ├── omniview-plugin-host/        # 插件描述符与清单、SHA-256 校验、in_process_ffi / worker_process 隔离
    ├── omniview-entitlement/        # Ed25519 离线权益凭证与订阅等级（广告可见性判定在前端 policy/adSlot.ts，配置由引擎 ad_slot_config 提供）
    ├── omniview-snapshot/           # 截图的无头字节处理（位图载荷、缩放、贴图、滚动拼接、PNG 与剪贴板位图编码），仅由桌面壳依赖（ADR-002）
    ├── omniview-viewer-{text,image,pdf,epub,office}/  # 相互独立的无头格式垂直切片
    ├── omniview-editor-text/        # 文本工作副本、编码、保存冲突和恢复日志
    ├── omniview-notes/              # 笔记、附件、摘录及归档
    └── omniview-ext-text-insights/  # 文本洞察扩展（日志过滤、时间直方图、Minimap、JSON 惰性树、摘录），经 omniview-wiring 挂载到文本查看器
```

<a id="layout"></a>
## 前端布局溢出详细规则

用户文档内容（超长行、长 JSON 键值、长文件名/URI、宽表格、长目录标题）**绝不允许撑破窗口、挤出侧栏或令滚动条消失**。jsdom 不做真实布局，以下规则由零依赖布局守卫 `apps/desktop/src/__tests__/support/layoutInvariants.ts` 在**每个前端测试结束时自动审计**（`testSetup.ts` 全局 `afterEach`），违规即测试失败；守卫同时识别 Tailwind 工具类、内联样式，以及从 `src/index.css` 自动解析出的手写 `.ov-*` 类布局语义：

1. **横向 flex 子项**（父容器为 `flex` 且非 `flex-col`）若内部含不换行宽内容（`whitespace-pre/nowrap`、`truncate`、`<pre>`、`w-max`、长不可断单词）或滚动区，自身又不是滚动容器，必须带 `min-w-0`（或 `overflow-hidden`）；需要整块铺满的阅读/视图舞台优先用 `flex-col` 容器包裹（交叉轴拉伸不受内容撑宽）。含宽内容的子项**禁止使用 `0 < flex-shrink < 1`**（如 `shrink-[0.25]`）：小数收缩系数只能吸收部分溢出，`min-w-0 truncate` 也无法生效。
2. **纵向 `flex-1` 子项**内含纵向滚动区时必须带 `min-h-0`。
3. **`1fr` 网格轨道**含宽内容时子项必须 `min-w-0` 或改用 `minmax(0,1fr)`。
4. **滚动容器禁止沿滚动轴普通居中**（`items-center` / `justify-center` + `overflow-auto`），一律改用 `items-center-safe` / `justify-center-safe` 或子元素 `m-auto`，防止溢出部分进入不可滚动区域。
5. **表格单元格**上的 `max-w-*` / `truncate` 在自动表格布局中无效，须放到单元格内层 `<div>` 或使用 `table-fixed`；长路径/键名/URI 等不可断文本使用 `break-all`（代码/路径）或 `wrap-anywhere`（自然语言）。
6. 新增或改动任何查看器/面板时，须在 `layoutGuard.test.tsx` 中以**超长真实数据**覆盖其交互状态；禁止为通过守卫而放宽规则或删减断言。

---

<a id="cleanup"></a>
## 独立 QA 构建产物清理（Gate 3 必做）

- **默认复用**工作区的 Cargo `target/`。仅在版本对比、并行验证等确需隔离的场景使用独立构建目录，记录本次实际使用的目录。
- **每次独立 QA 构建完成后**，AI 须在相关自测、打包及体积检查结束后主动清理本次可再生成的中间产物（如 `build/`、`deps/`、`incremental/` 和临时调试符号），无需等待人工验收或另行提醒。先核对并保留验收所需的程序、运行库、资源、安装包、对比基线、说明及验证记录，确保原验收入口仍可用。
- **只清理本次独立构建目录内已确认的中间产物**。清理前确认无任务占用并核对删除清单；禁止整删共享 `target/`、跨工作区清理或跟随目录链接。清理后复核验收文件；如仍被占用、需保留现场排错或归属不明，跳过相关项并在交付时说明路径和原因。

<a id="validation"></a>
## 标准验证命令（Windows PowerShell）

**云端 CI 触发策略**：CI 仅手动运行：在 GitHub Actions → CI → Run workflow 选择分支并启动。每次交付仍须按改动范围完成本地验证。唯一自动触发的是 Release：推送 `v*.*.*` 版本标签时，构建并发布 Windows 安装包。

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
- `node tests/e2e/run.mjs a11y-dark-theme-and-chrome directory-privacy shell-navigation split-sheet-tools phase2-explorer-write-ops phase2-editor-lifecycle phase2-notes-canvas phase2-a11y-dark-chrome`（CI 核心路径；[全量与证据](../tests/e2e/README.md)）
- `pnpm --dir apps/desktop tauri build`
- `python tests/scripts/check_fitness.py`（须在 `tauri build` 之后运行，核对安装包 `< 15 MB`）
