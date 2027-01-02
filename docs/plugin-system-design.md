# OmniView 插件系统规划与设计（草案）

状态：**Proposed，待项目负责人批准**。本文是规划与设计，不授权实现。
基线：`master` `14d7a1fe`（P2-89，2027-01-02 评审）。
分支：`feat/plugin-system-design`。

## 0. 结论先行

1. **现在没有第三方插件系统。** 现有的 `omniview-plugin-host` 是「第一方原生二进制组件的分发 + 校验器」：生产环境只服务 PDFium 一个组件，靠编译进程序的 SHA-256 pin 背书；通用 worker 适配器（`OVWK` 协议）已实现但生产零接线。把它叫插件系统会误导后续所有设计。
2. **分两条线，不要混。**
   - **受信组件（Component）**：PDFium、未来的 OFD/音视频/AI 引擎等重型原生二进制。保留现有管线（pin 哈希、暂存原子发布、版本 GC），只改名和补洞。
   - **第三方插件（Plugin）**：本文新建。作者自发布、签名包、权限声明、沙箱运行、贡献点注册。
3. **推荐形态：JS/TS 插件先行，原生 worker 提供者随后，WASM 暂缓。**
   - 一期：插件逻辑跑在隔离 Worker，UI 贡献走声明式描述（命令/菜单/设置/状态栏/画布块），宿主渲染。零新增原生依赖，不碰 15 MB 安装包红线，作者池最大。
   - 二期：格式类插件走原生 worker 子进程（复用 `OVWK`），签名 + 明确的信任提示 + 资源限额。
   - WASM：沙箱最干净，但运行时体积与 15 MB 红线冲突；等出现「不可信计算」真实需求时，把运行时本身做成按需下载的受信组件再评估。
4. **绝不把第三方 JS 放进主 WebView。** 现在 CSP 是 `script-src 'self'`，外部脚本加载不进来；一旦加载进来，它与应用同 realm，能调用全部 Tauri 自定义命令（含任意 action 的 `docInvoke/providerInvoke/domainInvoke`），等于完全接管。隔离宿主是硬前提，不是优化项。
5. **以一个真实样板插件推进，不先建市场。** 遵 ADR-010 原则 18 与 ADR-021 方法论：先用样板验证贡献点与权限模型，再提取通用框架。市场 UI、付费、云端分发全部后置。

## 1. 现状评审（master `14d7a1fe`）

### 1.1 后端：plugin-host 的真实成色

- 生产只注册一个 descriptor（PDFium，`crates/omniview-plugin-host/src/manager.rs:141-144`）；`register_descriptor` 生产零调用方，只有测试在用。descriptor 把版本、下载 URL、SHA-256 pin、隔离模式全部写死，且只有 Windows x64 有 pin，其他平台不可安装。
- 它**不加载、不执行**任何东西，核心出口是 `resolve_verified_entry(plugin_id) -> PathBuf`，只返回校验过的路径。PDF 实际走自家 exe 的 `--pdf-worker` 子进程 + FFI 加载 pdfium.dll，失败时退回主进程。descriptor 里登记的 `InProcessFfi` 与实际运行形态名实不符。
- 安装只抽取**单个入口文件**，包内 manifest 从不被读，manifest 由宿主在安装时自己生成（自证）。多文件插件、带资源/UI/词典的插件今天装不进来。
- 校验本身扎实：入口 128 MiB、解压总量 256 MiB、条目数上限、symlink 拒绝、路径穿越防护、暂存原子发布、旧版本保留 2 个。这套管线值得保留给受信组件。
- worker 原型（`worker.rs` 约 1100 行）：`OVWK` 帧 + JSON-RPC，supervisor 有超时、取消、kill 回收、环境变量白名单、帧上限。但生产零接线；方法名是裸字符串、无类型协议、无握手/能力协商；`doc.open` 把真实 URI 直接交给 worker 自己读；`DocumentCapabilities` 由插件在响应里自报。
- IPC 只有 `plugin_status` / `plugin_install` 两个命令；`plugin_list` / `plugin_uninstall` 引擎层有方法、未暴露 IPC/UI；前端两处写死 `omniview.viewer.pdfium`。`PluginStatus` 只有六个字段，没有名称、作者、权限、启用状态。
- 版本兼容是空的：`abi_version` 必须精确相等但没有真正的 ABI；`min_app_version` 只查长度、从不与当前版本比较；版本目录按字典序排序，不是 semver。

### 1.2 前端：注册表骨架已有，插件层全缺

已有内部注册表（形状都对，普遍带 disposer）：viewer 注册、view descriptor（最成熟：kind + URI scheme 所有权 + 能力标志 + 恢复被替换者）、命令 provider（懒求值 + 单个 provider 抛错隔离）、右键菜单贡献、六份 capability 注册表、快捷键分层 dispatcher、画布 block 注册（注释明说为 plugin 预留，未知 block schema 原样保留）、状态栏插槽、动态 IPC 出口（`docInvoke/providerInvoke/domainInvoke`，注释明说为 plugin-extension 预留）。

但它们全是同进程、同 realm、编译期静态导入。共同缺失：插件清单、加载器、命名空间与冲突仲裁、权限声明、生命周期（activate/deactivate）、API 版本。

硬编码面（插件贡献点的主要改造面）：

- 全局命令内联在 `CommandPalette.tsx`（964 行），没有全局命令注册表；
- 顶栏菜单 801 行纯 JSX，无菜单贡献点；右键菜单贡献是单槽全局变量，多贡献者互相覆盖；
- 设置页 id 是封闭联合类型，插件加一页要改类型 + 数组 + 七语词条；
- 可自定义快捷键 action id 封闭联合，未知 id 在持久化解析时被过滤；
- i18n 单 `common` 命名空间、构建期 glob，无运行时资源注入路径；
- 文件类型 → viewer kind 的路由在后端决定，前端注册新 kind 没有入口。

### 1.3 文档承诺 vs 代码

- ADR-010 已批方向：七类扩展点（格式、命令、面板、画布、检索、模型服务、资源）与插件市场（发现、权限、启停、更新、回退、卸载），但明说「具体市场发行机制、运行时和 UI 扩展协议另审」——**方向已批、设计未做**，本文补这一层。
- 现状只兑现了「格式」一种扩展点的内部接口；命令、面板、检索、模型服务无插件接入面。
- 原则 17「打开文件 ≠ 授权插件访问」无任何实现载体；资源预算只有单请求 30 秒超时与帧上限；`EngineEvent::PluginCrashed` 只定义、从未发射。
- 文档与代码不一致（插件开工前应顺手修，见 §9）：`architecture.md` 说安装的是「含 manifest 的完整目录」、支持通用 list/uninstall，均与实现不符；`AGENTS.md` 阶段门禁仍写 Phase 2，与 v0.5.0 已发布、master 已到 P2-89 脱节；`SECURITY.md` 支持版本仍写 0.1.x 且无插件威胁模型；冷启动红线 `<300 ms` 与实测基线（620–1,198 ms）脱节，插件发现的延迟加载承诺要建立在真实基线上。

### 1.4 安全风险点（设计必须正面回答）

1. 信任锚只有编译进程序的 SHA-256 pin：无发布者签名、无撤销、无密钥轮换。推广到第三方等于每个插件版本都要进宿主代码，必须换签名包模型。
2. 下载无流式上限与超时：256 MiB 上限在下载完成后才查，慢速/超大下载可填盘或挂起；`curl.exe` 靠 PATH 裸名解析。
3. 哈希校验有 (len, mtime) 缓存，同长度同 mtime 替换可绕过，且执行路径也走缓存；resolve 到真正加载之间有 TOCTOU，插件目录是用户可写目录。
4. `plugin_install` 的 `local_source_uri` 是 IPC 可达的本地安装入口，现在靠 pin 兜底；放宽信任模型时若不同步收紧，它立刻变成任意原生代码安装原语。
5. worker 拿到真实路径且无沙箱（同用户权限，文件/网络/注册表全开放，`PATH` 还在环境白名单里）；资产 MIME 白名单含 `text/html`/`text/css`，插件资产若同源进 WebView 有 XSS 面。
6. 资源耗尽：帧上限 × 通道深度可压数百 MiB 宿主内存；无 CPU/内存配额；崩溃后无条件 respawn，无熔断。

## 2. 目标与非目标

### 目标

- 第三方作者能独立发布插件，用户能安装、启停、更新、回滚、卸载，且**默认不信任**：权限声明、签名校验、沙箱运行、崩溃隔离。
- 插件能贡献：命令、菜单、快捷键、设置、状态栏、画布块（一期）；格式提供者、面板/viewer 视图（二期）；检索、模型服务（三期评估）。
- 基础查看离线、未登录、无插件可用（ADR-010 原则）；插件发现与激活不增加冷启动税（延迟异步、按激活事件懒加载）。
- 插件缺失/禁用/升级失败/卸载时，用户数据仍可降级查看，未知数据原样保留（画布未知块先例推广到插件数据）。

### 非目标（一期明确不做）

- 插件市场 UI、云端分发、付费/分成、插件内广告与跟踪 SDK（永久禁止，见 AGENTS.md）。
- 主 WebView 内执行第三方代码（永久排除）。
- 插件直读写宿主私有表、组件或全局状态；插件自带原生二进制进 JS 插件包。
- 网络同步传输（现阶段门禁）；插件的跨设备同步只预留数据模型。

## 3. 形态选型

| 形态 | 隔离 | 作者池 | 体积影响 | 适合贡献点 | 主要代价 |
|---|---|---|---|---|---|
| JS/TS + 隔离 Worker + 声明式 UI | Worker 无 DOM，宿主 API 白名单 | 最大（Obsidian/VS Code 预期） | 零新增原生依赖（复用 WebView） | 命令、菜单、设置、画布块、状态栏 | 需验证 Worker 加载与 CSP 改造；重计算弱 |
| JS + 不透明 origin iframe 视图 | 独立 origin + postMessage | 大 | 零 | 面板、viewer 视图 | 协议与上下文传递复杂；绝不能 `allow-scripts + allow-same-origin` |
| 原生 worker 子进程（OVWK） | 仅崩溃隔离，同用户权限 | 中（任意语言） | 插件自带体积 | 格式提供者、重型引擎 | 沙箱难（AppContainer/Job Object）；信任等级最高 |
| WASM（wasmtime 等） | 能力式沙箱，最干净 | 中小 | 运行时数 MB，撞 15 MB 红线 | 不可信计算、格式解析 | 新增依赖审批；无 DOM，UI 仍需声明式层 |

**推荐**：一期 JS Worker + 声明式贡献；二期原生 worker 格式提供者（签名 + 信任提示 + 资源限额）；iframe 视图在二期与面板一起做；WASM 暂缓，运行时将来作为按需下载的受信组件评估。

一期开工前必须先做 **spike** 验证三件事，任一不成立就回头改选型：

1. Tauri/WebView2 下从自定义协议或本地文件加载插件 Worker 的可行路径，及所需 CSP 改动面；
2. Worker 与宿主 postMessage 桥的往返延迟与大 payload（文档片段、选区）表现；
3. 插件 Worker 崩溃/死循环时宿主的终止与熔断手段。

## 4. 插件包与清单（manifest）

插件包为单个归档文件（`.ovplugin`，zip 容器），内含作者编写的 `manifest.json`（与现有宿主生成的组件 manifest 严格区分，见 §9 改名）。清单最小字段：

```jsonc
{
  "id": "com.example.wordcount",        // 反向域名，全局唯一，命名空间根
  "name": { "en": "Word Count", "zh-CN": "字数统计" },
  "description": { "en": "...", "zh-CN": "..." },
  "version": "1.2.0",                   // semver
  "apiVersion": "^1.0",                 // 宿主插件 API 兼容范围
  "minAppVersion": "0.6.0",             // 必须真实校验（修现状空校验）
  "entry": "main.js",                   // Worker 入口（一期）
  "activationEvents": ["onCommand:com.example.wordcount.count"],
  "contributes": {
    "commands": [{ "id": "count", "title": {...}, "when": "editorFocus" }],
    "menus": { "editor/context": [{ "command": "count", "group": "tools" }] },
    "keybindings": [{ "command": "count", "key": "ctrl+shift+w" }],
    "settings": [{ "key": "includeSpaces", "type": "boolean", "default": true }],
    "canvasBlocks": [{ "type": "mindmap", "schemaVersion": 1 }]
  },
  "permissions": ["document.read.current", "storage"],
  "i18n": { "default": "en", "bundles": ["locales/en.json", "locales/zh-CN.json"] },
  "publisher": "example",
  "license": "MIT"
}
```

规则：

- 所有贡献 id 在宿主内以 `pluginId:localId` 命名空间化，冲突直接报错，不静默覆盖（修 viewRegistry 后注册者覆盖、右键菜单单槽覆盖的现状）。
- 清单声明与实际注册必须一致：未声明的贡献点注册时拒绝；声明了但未注册的命令在面板中显示为不可用并记录诊断。
- i18n：插件自带词典包、独立命名空间、运行时注入；不要求七语齐全，缺失回退插件默认语言；宿主七语 key 完整性门禁不被插件词条污染。插件名称/描述/命令/设置/错误全部走词典，不硬编码自然语言（AGENTS.md 红线对插件同样适用，宿主只回 ErrorCode + 参数）。
- 包签名：发布者 Ed25519 签名（复用 entitlement 的离线验签套路）+ 包内文件哈希清单。安装时校验签名与哈希；签名失效或被撤销的包拒绝安装/激活。本地未签名包只允许开发者模式安装，并有持续可见的未签名标识（是否开放未签名安装是待批决策，见 §11）。

## 5. 权限模型

默认拒绝，声明式申请，用户授权，可撤销。打开文件不等于授权插件访问（ADR-010 原则 17）。

一期权限集（粒度到内容范围，不给全盘）：

| 权限 | 含义 | 授权时机 |
|---|---|---|
| `document.read.current` | 读当前活动文档的元信息与选区/片段（宿主中介，不给路径） | 安装时声明，首次使用提示 |
| `document.read.granted` | 读用户逐个授权的文件/目录（系统选择器产生 grant） | 运行时逐次 |
| `document.write.granted` | 写用户授权范围内的文件（经宿主写操作与冲突检测） | 运行时逐次，高风险提示 |
| `storage` | 插件命名空间 KV 存储（配额内） | 安装时 |
| `network` | 访问清单声明的域名白名单 | 安装时声明，逐域名展示 |
| `clipboard.write` | 写剪贴板 | 安装时 |
| `notifications` | 系统/应用内通知 | 安装时 |

规则：

- 文件访问一律宿主中介：插件拿到的是 `ResourceUri` + grant 句柄或字节/片段，永远拿不到裸 OS 路径（AGENTS.md 红线）；二期原生 worker 同样改句柄/字节传递，废弃现状 `doc.open` 直传真实 URI。
- 权限变更（插件升级新增权限）必须重新征得用户同意，不同意则保留旧版本。
- 授权记录可查、可撤销；撤销后插件相关贡献立即失效，不要求重启。
- 网络权限与零遥测红线并存：宿主不替插件发请求之外的任何数据；插件网络活动在设置页可见（域名与最近访问时间，不记正文）。

## 6. 宿主 API 与贡献点（一期）

插件 Worker 通过版本化宿主 API 与宿主通信，API 以能力对象发放（没有权限就没有对应对象），不是全局大对象。

一期 API 面：

- `commands.register / execute`：注册清单声明的命令；执行其他命令需对方命令标记为可调用。
- `menus`：声明式贡献，宿主统一渲染；when 条件求值在宿主侧（上下文键：活动 viewer kind、选区有无、编辑态等，清单化公布）。
- `settings.get / onChange`：声明式 schema（类型、默认值、校验），按插件命名空间存储；设置页由宿主按 schema 渲染，插件不注入 DOM。
- `storage.get / set / delete`：配额内 KV，未知字段原样保留（向前兼容先例）。
- `document.current / selection / onDidChange`：当前文档元信息与选区片段（权限门控）。
- `statusBar`：声明式文本/图标项，点击绑定命令。
- `canvasBlocks`：块 schema 注册 + 声明式渲染描述；未知块/插件缺失时降级展示且不覆盖原始数据。
- `events`：文档打开/关闭、页签切换、主题/语言变更等只读事件。
- `log`：脱敏日志通道（不记正文、裸路径、凭证，与宿主日志同规）。

前端改造（把内部注册表收敛为统一贡献中心）：

1. 全局命令注册表：shell 命令从 `CommandPalette.tsx` 内联数组迁出，与插件命令同一注册面；命令元数据规范（命名空间 id、when、图标、分类）。
2. 菜单贡献中心：右键菜单改多贡献者收集；顶栏/文件/页签菜单新增贡献点；排序权重与分隔符声明式。
3. 设置页开放化：页 id 改开放字符串，插件设置页由 schema 渲染；存储按插件命名空间。
4. 快捷键开放化：action id 开放、插件默认键位声明、跨插件冲突检测、用户覆盖持久化兼容（插件卸载后覆盖保留但失效，重装恢复）；shell 保留键不可被插件劫持（现有保留键集直接复用）。
5. capability 注册表抽泛型 `createCapabilityRegistry<T>()`，避免第七份手写复制；插件能力与内部 CAP 命名严格区分。
6. i18n 运行时注入：插件词典独立命名空间加载/卸载。
7. 插件宿主服务独立于 `App.tsx`（编排层已 1513 行），由命令面板/菜单/设置消费其贡献；插件生命周期不进 App 本体。

后端改造：

1. `ProviderRegistry` 改运行时可增删，带优先级与冲突规则（同格式多提供者时用户可指定默认）；分发顺序不再等于注册顺序。
2. 插件注册表持久化：已安装插件的清单、签名、授权、启用状态、版本目录；发现走目录扫描 + 注册表对账，延迟异步，不进冷启动关键路径。
3. worker supervisor 补：崩溃熔断（连续崩溃自动禁用并提示）、CPU/内存/子进程限额（Job Object）、写通道有界、respawn 退避；`PluginCrashed` 事件真正发射。
4. 下载管线补流式上限、超时、校验后执行路径的哈希复核（修缓存绕过与 TOCTOU）；`curl.exe` 改绝对路径或进程内 HTTP。
5. IPC 补 `plugin_list / plugin_enable / plugin_disable / plugin_uninstall / plugin_update`，DTO 走 Rust 同源契约（ADR-005）；FFI 插件命令在原生壳接入前另行审批。

## 7. 生命周期

- **发现**：启动后异步扫描插件目录与注册表，只读清单不执行代码；清单非法或签名失效的插件列为损坏并说明原因，不静默消失。
- **安装**：校验签名 + 哈希清单 + apiVersion/minAppVersion 真实兼容检查 → 展示权限清单 → 用户确认 → 暂存原子发布（复用现有管线）→ 注册贡献（未激活）。
- **激活**：按 `activationEvents` 懒激活（命令被调用、特定格式打开、画布块出现等）；激活超时与失败隔离，单个插件失败不拖垮宿主（命令求值已有 try/catch 先例，推广到激活）。
- **停用/禁用**：注销全部贡献、终止 Worker、释放句柄；禁用状态持久化。
- **更新**：新版本并行目录安装，权限 diff 需重新授权；保留上一版本可回滚；更新失败不覆盖可用版本（现有管线语义保留）。
- **卸载**：注销贡献、删除包；插件数据默认保留并告知位置，用户可选择一并删除；画布未知块等用户数据永不随卸载删除。
- **崩溃**：Worker/原生 worker 崩溃计入熔断计数，达到阈值自动禁用并在设置页说明；崩溃不影响其他插件与宿主（`PluginCrashed` 事件 + 诊断日志，脱敏）。

## 8. 分期与样板

遵 ADR-021：每期以真实样板验证，不先建空框架。

- **PLG-0 决策与 spike**：批准本文方向与 §11 决策；Worker 加载/CSP/桥延迟/终止手段 spike；`AGENTS.md` 阶段门禁更新；受信组件改名（§9）。
- **PLG-1 清单与注册表**：manifest 规范 + 签名校验 + 安装/启停/卸载 + 注册表持久化 + 设置页插件管理 UI（无市场）。样板：一个只贡献命令 + 设置的官方示例插件（如字数统计），走完整安装链路。
- **PLG-2 贡献中心**：全局命令注册表、菜单贡献、快捷键开放、i18n 注入、状态栏。样板插件升级为命令 + 菜单 + 快捷键 + 设置全贡献。
- **PLG-3 画布块插件**：blockRegistry 开放注册 + 声明式渲染 + 未知块保护验收。样板：思维导图块或表格增强块（真实需求二选一，待批）。
- **PLG-4 原生格式提供者**：OVWK 接线生产、句柄化文件访问、Job Object 限额、熔断、签名与信任提示。样板：OFD 查看（真实格式需求）或音视频预览。
- **PLG-5 面板/viewer 视图**：不透明 origin iframe + postMessage 协议 + 上下文传递。样板：一个侧栏面板插件。
- **PLG-6 分发**：签名索引文件（静态 JSON + 签名）驱动的发现/更新检查；市场 UI 与付费另行审批。权益（entitlement）与付费插件的打通在此期评估。

每期验收口径：行为变化、自定细节、测试证据、残余风险、Windows 实机 QA 清单（沿用按包交付格式）；体积与启动预算单独报数（安装包增量、发现/激活耗时、空载 RSS 增量），不达标不合并。

## 9. 现有资产处置

- **改名分界**：`omniview-plugin-host` 的现有职责改称「受信组件宿主」（Component Host），`PluginManifest`（宿主生成）与插件包 manifest 严格区分命名；`IsolationMode` 与 `PluginPolicy` 同名变体混用一并清理；`InProcessFfi` 登记与实际 worker 形态对齐。改名只动内部命名与文档，不动 PDFium 安装行为。
- **保留复用**：pin 校验 + 暂存原子发布 + 版本 GC + 归档防护管线；`PluginHostPort` 端口解耦；`DocumentProvider`/`DocumentSession`/`AssetProvider` 与四阶段格式探测；`DomainService` 单出口分发；worker 帧协议与 supervisor 骨架；前端 view descriptor、命令懒求值隔离、快捷键分层 dispatcher、画布 blockRegistry 与未知数据保留；entitlement Ed25519 离线验签。
- **补洞清单**（不依赖插件系统也可先行）：下载流式上限/超时、哈希缓存执行路径复核、`min_app_version` 真实校验、版本 semver 排序、`PluginCrashed` 发射、`plugin_list/uninstall` IPC 暴露、前端写死 plugin id 收敛、文档与代码不一致修正（§1.3）、`SECURITY.md` 补插件威胁模型与支持版本。
- **死代码**：`register_descriptor`、`verify_plugin_dir` 等无生产调用方者，在 PLG-1 注册表落地时决定去留，不提前删（避免误伤测试覆盖）。

## 10. 红线对齐（AGENTS.md / ADR-010）

- 核心安装包 `<15 MB`、12 MB 黄线：一期零新增原生依赖；任何运行时（WASM 等）新增依赖走五项依赖审批，并优先按需下载。
- 冷启动与空载 RSS：插件发现异步、激活懒加载；验收以当前实测基线报增量，不拿未达标的 300 ms 红线当已满足前提。
- 本地优先、零遥测、未授权不上传：权限模型 §5；插件网络域名白名单 + 可见记录。
- 裸路径禁入 core/IPC/SQLite：插件只见 `ResourceUri` 与 grant 句柄。
- 大二进制禁 JSON Base64 IPC：插件资产走 AssetProvider/自定义协议，且源隔离（不透明 origin）。
- i18n 零硬编码：插件词典包机制 §4；RTL/逻辑属性对插件声明式 UI 同样适用。
- 跨平台合规：桌面可动态下载； iOS/iPadOS 经 `plugin_policy()` 切静态编入或宿主桥接，插件 API 不假设动态加载处处可用；`crates/*` 不依赖 Tauri/平台 UI，插件宿主保持无头可交叉编译。
- 数据归属：插件不得直读写宿主私有表；未知数据原样保留；可同步实体服从 device_id/hlc/墓碑与软删除规则，现阶段不写网络同步传输。
- 商业化：插件不得自带广告/跟踪 SDK；付费校验离线可用、断网不锁已购。

## 11. 待批决策（项目负责人）

1. **形态路线**：JS Worker 先行 + 原生提供者随后（本文推荐），还是原生优先 / WASM 先行？
2. **首个样板插件**：字数统计类命令插件（验证贡献中心）与 OFD 格式插件（验证原生提供者）哪个先做？画布块样板选思维导图还是其他？
3. **信任模型**：只允许签名包，还是允许未签名本地包（开发者模式 + 持续标识）？发布者密钥的登记/撤销由谁维护？
4. **分发范围**：一期只做本地文件安装，签名索引分发（PLG-6）是否纳入本阶段？
5. **阶段门禁**：确认进入插件阶段并更新 `AGENTS.md` 阶段表述（现仍写 Phase 2），以及插件系统与同步/AI 的先后次序（文档口径漂移，§1.3）。
6. **权限粒度**：§5 权限集是否足够克制？`network` 权限一期开放还是后置？

以上决策批准后，按 PLG-0 spike → PLG-1 起逐包呈报（目标、边界、不做什么、验收），包内细节由实现方自定并记录。
