# OmniView — 项目级 AI 工程契约 (`AGENTS.md`)

> 本文件是对全局 `AGENTS.md` 的项目级补充，约束 **OmniView** 的架构边界、技术选型、性能红线与防返工协议。权威接口与数据结构定义见 [`docs/architecture.md`](docs/architecture.md)。当前开发、优化及验收入口为 [Phase 2 总表](docs/phase2-roadmap.md#order)，只读阶段的历史记录与遗留项见 [Phase 1 总表](docs/phase1-roadmap.md#order)。
>
> **最高协同原则**：用户在本项目中同时担任 **产品经理 (PM) + 架构师 + 测试人员 (QA)**。**所有功能需求、关键技术方案与依赖变更必须先经用户明确确认方可实施；已确认范围内逐项自测、修复并提交，人工 QA 集中验收，不逐项等待。**

---

<a id="workflow"></a>
## 8. 个人 + AI 防返工协同工作流（优先执行）

**用户担任 PM + 架构师 + QA；AI 负责调研、提案、实施、自测。门禁单位是批准的工作包，而非单个切片。** 本节优先阅读，编号保留以兼容已有 ADR 和链接。

- **方向层须明确批准**：新功能范围、阶段、关键架构/职责边界、接口/协议/Schema/迁移、用户数据格式变更或删除、身份/同步语义、费用、新增依赖、安全/隐私边界、不可逆删除、合并主线及对外发布。已有明确批准且仍处于其边界内的决定，无须再次确认。
- **细节层 AI 自决**：已批准包内可独立回滚、无契约变更的局部实现、模块内拆分/提取、缺陷修复、测试、切片顺序和提交粒度。不是无条件授权：不可借可回滚之名改变产品承诺或越过未批准的阶段。关键自决细节在包级报告说明。

### Gate 1 — 实施前：按包确认

- 确认单明确目标、范围/不做事项、关键方案和验收标准。复杂模块查既有 ADR、`digital-knowledge` O'Reilly 知识底座与权威依据；知识底座不可访问时说明并采用可核查的官方资料。
- 对照 [ADR-010](docs/adr/010-long-term-architecture.md#review) 说明适用原则、职责与数据归属、内置/扩展取舍、纯查看路径和依赖预算；关键接口或 Schema 变更先提出契约/ADR 草案，**获批后**更新权威文档。新增依赖按第 2 节五项审批。复杂包可补组织与替代方案，局部修复不需要列所有文件。
- 用户明确批准包后直接执行；明确的实施指令若已指向清楚的方案与范围即是批准，不重复索要同意。尚未批准的高影响节点或范围变化仍回 Gate 1。

### Gate 2 — 实施中：自主收口、守住边界

- 按包推进，自己划分与排序切片；每个逻辑切片独立自测、可回滚、按需提交。在重要阶段短报已完成、剩余工作和真实阻塞，不逐片请示。
- 若发现与 ADR-010 冲突、假设失效、需要超范围依赖/数据/费用、需要未经批准的模块间职责或契约变更，暂停该片并提请确认；已获批且不依赖该片的工作继续。模块内可逆组织调整无需回 Gate 1。

### Gate 3 — 实施后：按包交付、集中人工验收

- 逐片复核差异并运行受影响的契约、回归及架构检查。真实记录命令、结果、未运行/忽略项及原因；不得隐瞒失败、放松断言或以缺少样本的提前返回冒充真实验证。
- **交付一份包级报告**：用户可见行为、自决细节、分层与 ADR-010 自检结论（例外须说明依据）、可核查提交链接、实测结果、体积/性能影响和剩余风险。默认不复述文件清单，确有影响的契约、关键风险或边界可定位至具体证据。
- **同步更新仓库**：[总表](docs/phase2-roadmap.md#order) 登记变更及实际自测状态，[人工 QA](docs/manual-qa.md) 追加操作路径、边界与预期（保留用户勾选和 E2E 编号）。交付前核对两者；自测通过、待 Windows 人工 QA、最终验收严格分开。未完成检查如实保留，不替用户签收。无明确批准不合并主线、不发布。
- 独立 QA 构建只清理已核对的本次可再生成中间产物，保留验收入口与证据；禁止整删共享 target、跨工作区清理或跟随链接。按 [详细清理规则](docs/engineering-reference.md#cleanup) 执行。
- 按影响范围运行 [标准验证命令](docs/engineering-reference.md#validation)。CI 仅手动运行，推送版本标签会触发 Release；未经授权不启动发布。Windows 真机及 Release 性能按用户约定集中验收，不把 Linux 自测等同于原生 QA。

---

## 1. 项目定位与当前阶段门禁 (Scope & Phase Gates)

- **长期定位**：**OmniView** 是极小、极快、本地优先、跨平台、以万能文件查看为入口的可扩展个人信息工作台。查看、轻量编辑、自由记事、阅读增强、个人知识库和 AI 独立维护，统一扩展平台服务各领域。查看体验优先。
- **跨端战略与首发优先级**：**Windows 10/11 (x64, WebView2) 优先**，架构从 Day 1 面向 **macOS、Linux、Android、iPadOS/iOS 及其他操作系统**（如 HarmonyOS 等）。
  - 核心原则：**「同一套无头 Rust 核心逻辑 + 各端最合适的独立外壳」**——桌面端优先 Tauri v2（必要时 macOS 可切换原生 SwiftUI 壳），移动端/平板端预留原生壳（iPadOS/iOS 用 SwiftUI，Android 用 Kotlin/Jetpack Compose，其他系统通过标准 C ABI/FFI 接入）。
- **当前阶段**：**Phase 2 合并准备**。查看优先，文件管理、轻量文本编辑和自由记事按已批准工作包实施。已有文件默认只读，编辑器与画布按需加载。旧阶段未验收项保留原状态。
  > ⛔ **硬性门禁**：仅限已批准范围。切换正式应用标识须先满足[升级与备份条件](docs/phase2-roadmap.md#merge-checklist)；开发验证使用独立标识。合入主线、发布及后续阶段分别确认。
- **桌面平台能力（ADR-002）**：Snapshot Studio（截图、标注、贴图、滚动截图）与托盘常驻已在桌面壳实现；截图数据不经过文档引擎与 VFS，仅偏好复用 `prefs_get` / `prefs_set`。决策见 [`docs/adr/002-snapshot-studio-and-tray-residency.md`](docs/adr/002-snapshot-studio-and-tray-residency.md)，交互规格见 [`docs/snapshot-studio.md`](docs/snapshot-studio.md)。

### 当前排期与维护规则

- 开始任何功能或优化前，先读 [Phase 2 总表](docs/phase2-roadmap.md#order)，涉及存量模块再核对 Phase 1 原编号。新需求、缺陷、调整、验收结论和基准只在当前总表更新；不得另建并行规划、从旧文档恢复失效排期或沿用历史批次授权。
- **长期架构必审**：新增需求、设计、实施、优化、修复、重构和交付均须对照 [ADR-010 · 十八条长期架构原则](docs/adr/010-long-term-architecture.md#principles)，按[变更审阅规则](docs/adr/010-long-term-architecture.md#review)核对相关边界。方向已确认不等于获准实施；禁止以预留扩展为由提前建设后续系统。
- 仅规划 Phase 2。当前阶段经用户验收完成前，后续阶段不拆任务、不排期、不提前实现。技术文档中的历史预留仅为契约约束。上文第 8 节的确认、审批与验收门禁继续有效。

### ⛔ 当前阶段严禁事项 (No-Go List)

1. 禁止将 LibreOffice、Chromium、Python 运行时或本地 LLM 权重打包进核心安装包。
2. 禁止查看器直接写回原件。写操作限已批准的文件管理、文本编辑和笔记工作流；不实现 Office/PDF/EPUB/图片原件编辑、通用格式转换或 RAG 向量检索。
3. 禁止引入带后台跟踪器、重型脚本或弹窗能力的第三方广告 SDK。
4. 禁止通过 JSON Base64 在 Tauri IPC 中传输图片、PDF 位图或大文本块。
5. 禁止在 `omniview-core`、IPC、前端状态或 SQLite 中传递/存储裸操作系统路径（如 `D:\...`），所有文件、目录、磁盘卷与网页资源一律使用规范化 `ResourceUri`。
6. 禁止硬编码任何语言枚举、语种 `if/switch` 分支或自然语言文案（包括代码内英文兜底文本）。
7. 禁止任何 `crates/*`（核心/引擎/VFS/存储/查看器）依赖 `tauri`、`windows`、`objc2`、`jni` 或任何特定 UI/壳框架；严禁把桌面专属交互假设（右键菜单、悬停、固定多窗口）耦合进核心层。
8. 禁止编写网络同步传输代码。SQLite 表从 `V001` 起必须将全局内容身份（`blake3_hash`）与设备本地 `ResourceUri` 解耦，并预留 `device_id`、`hlc_ts` 与 `deleted_at_hlc` 软删除墓碑列，避免后期同步重构。

---

## 2. 锁定技术栈与依赖策略

- Rust Edition 2021/Cargo Workspace，根 `rust-toolchain.toml` 为唯一固定工具链；依赖统一登记。`serde` + `serde_json`，`url` / ResourceUri，SQLite WAL（bundled/modern_sqlite，FTS5，顺序递增迁移）。
- 桌面 Tauri v2 + 系统 WebView2；React 19 + strict TypeScript + Vite + Tailwind v4 逻辑属性 + Zustand；pnpm、Vitest/jsdom/Testing Library。Python 仅开发/QA，禁止打包运行时。
- Rust DTO 是唯一 IPC 类型来源；`ts-rs` 仅 ipc-contract 开发 feature，不入默认发布依赖。查看器路线、平台能力例外、各格式已批准库及实现细节：变更对应引擎/国际化/依赖前必读 [技术栈详细参考](docs/engineering-reference.md#stack) 与 [IPC 契约](docs/ipc-contracts.md)。锁定现有技术选择，不因精简本文而新增依赖。

### ⛔ 依赖引入硬性审批门禁（严控安装包体积）

- **未经用户明确同意，严禁新增任何依赖**：无论是 Rust crate（`Cargo.toml`）、前端 npm 包（`package.json`），还是在已有依赖上开启会显著增大产物体积的新 `feature`，都**必须先说明原因并获得用户批准**，严禁静默安装或顺手引入。
- **申请引入任何依赖时必须提供 5 项说明**：
  1. **依赖名称与归属**：属于核心安装包还是按需下载的独立插件。
  2. **引入原因**：为什么标准库（Rust `std` / 浏览器原生 Web API）及现有依赖无法满足。
  3. **体积与内存增量评估**：对 Windows Release 安装包（`< 15 MB` 红线）与空载 RSS 内存的预估影响。
  4. **替代方案对比**：说明是否已评估过更轻量的库或自研最小实现。
  5. **最小化裁剪方案**：Rust 默认优先 `default-features = false` 按需开启最小 `feature`；前端禁止全量引入重型 UI/工具库，严禁引入传递依赖臃肿的包。
- **已采用清单声明**：工程参考中所列为现行依赖的主体，完整清单以根 `Cargo.toml` 的 `[workspace.dependencies]`、`apps/desktop/src-tauri/Cargo.toml` 与 `apps/desktop/package.json` 为准；早期候选中的 `memmap2`、`ropey`、`resvg` 未采用。**清单之外的任何库首次写入 `Cargo.toml` 或 `package.json` 前，仍须向用户提交清单并获同意后方可执行。**

---

## 3. 目录结构与分层边界

结构以工作区 manifest 和 [架构总览](docs/architecture.md) 为准；[工程目录导航](docs/engineering-reference.md#directory) 为参考，预留目录不提前创建。新增或调整模块间职责前核对 ADR-010 与下列依赖方向。

### 强制依赖方向规则

其中 crate 之间的依赖方向由 `tests/scripts/check_architecture.py` 校验（CI 每次执行）；「可交叉编译」一条目前没有自动检查。

- **依赖倒置与极薄外壳**：任何 OS 外壳只能单向调用无头核心——桌面壳 `apps/desktop/src-tauri` 经组装根 `omniview-wiring` 取得 `omniview-engine`，未来 Swift/Kotlin/其他 OS 壳经 `omniview-ffi`——并通过注入 `PlatformHost` Trait 向内核提供平台能力（数据目录、安全凭据库、Android SAF `content://` / iPadOS 安全作用域文件流、系统语言等），**严禁**在外壳中编写文件解析、SQL 语句或核心业务逻辑。
- **微内核与组装根（ADR-001）**：`omniview-engine` 严禁依赖任何 `omniview-viewer-*` 或 `omniview-ext-*` crate，也不直接依赖 `rusqlite`（经 `omniview-core::StoragePort`）；查看器与扩展只在 `omniview-wiring` 注册。桌面壳不得直接依赖 `omniview-viewer-*` 或 `omniview-ffi`。
- **截图例外（ADR-002）**：截图是平台能力，不涉及文档、VFS 与存储；桌面壳直接依赖 `omniview-snapshot`，不经过 `omniview-engine`，也不进入 `omniview-ffi`。
- **核心层无头且可交叉编译**：所有 `crates/*` 必须保持纯 Rust 无头可交叉编译（兼容桌面与移动端 `x86_64/aarch64`）；OS 原生 `PathBuf` 与 `file://` URI 的转换仅允许发生在 `crates/omniview-vfs` 本地适配器边界；业务层禁止假设所有资源均可 `mmap`（`try_local_path()` 返回 `None` 时必须通过 `open_seekable_reader()` 降级）。
- 各 `crates/omniview-viewer-*` **严禁互相依赖**，只能依赖 `omniview-core`（通过 `ResourceHandle` 读取）与基础工具库，**禁止直接依赖 `omniview-vfs` 具体实现**；格式解析错误必须收敛为 `omniview-core::AppError`。

- **读写分离**：`omniview-editor-text`、`omniview-notes` 与查看器互不依赖，均由 `omniview-wiring` 组装。引擎通过核心端口协调，文件写入归 VFS，系统回收站归宿主。未保存草稿、笔记和受管附件不得随历史或缓存清理。

### 跨格式能力的复用标准

- **何时提取**：新增功能或重构存量功能时，若至少两个真实使用方（格式或视图）有相同的用户意图和行为规则，就把共同规则放入独立的能力模块。仅有相似按钮或快捷键不足以合并。查找、打印、缩放等各自定义所需的最小接口；复用的是[书签样板的接入方式](docs/adr/021-viewer-capabilities-bookmark-pilot.md#6-对下一项能力的约束)，不是书签接口本身。
- **职责与状态归属**：工作区按 `viewId`、当前模式和阅读栏路由命令；能力模块负责共同行为，格式适配器只提供所需内容、解释原文位置或执行格式专属动作。例如书签记录归文件，查找会话、缩放和回退栈归视图，打印范围归本次任务。同文件双开不得因此互相改变阅读位置。
- **入口同源**：工具栏、菜单、快捷键、命令面板和快捷键速查从同一能力声明取得命令与当前可用性，不按后缀猜测支持情况。未声明能力的视图没有可执行入口，也不为该能力启动读取、索引或后台任务。
- **接入验收**：新格式沿用已有能力语义时，应只需复用或注册适配器并通过公共契约测试，不修改共享模块或其他查看器。若仍要复制工作流、给公共层加格式分支，或逐个修改入口，须重新审视边界。存量迁移仍按第 8 节按包确认。

---

## 4. 不可妥协的性能与体积红线 (Fitness Functions)

| 指标 | 持续适用的硬性红线 | 工程保障规则 |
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

### 前端布局溢出红线

超长行、键值、文件名、URI 和宽表格不得撑破窗口或挤走控件。横向 flex 含宽内容的非滚动子项须 `min-w-0` 或 `overflow-hidden`，禁止小数 flex-shrink；纵向含滚动区须 `min-h-0`；网格用 `minmax(0,1fr)` 等有界轨道；滚动轴安全居中；表格截断放内层，长路径与键名可断行。改动查看器/面板前必读 [详细布局红线](docs/engineering-reference.md#layout)，用 layoutGuard 的超长真实数据覆盖交互状态，禁止放宽守卫。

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
