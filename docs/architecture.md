# OmniView — 权威架构与契约规范 (`architecture.md`)

> 本文档定义 **OmniView** 的核心抽象、数据结构、IPC 规范、SQLite Schema、插件协议与权益状态机。开发、优化及验收排期见 [Phase 2 总表](phase2-roadmap.md#order)。既有跨阶段接口、表结构与协议仅为冻结的技术约束，不产生开发任务。所有代码实现必须严格遵循本文档契约；遵循 [`AGENTS.md`](../AGENTS.md) 第 8 节，一切契约变更与方案实施前须先经用户（PM + 架构师 + QA）确认。

---

## 1. 架构总览与模块依赖图

**长期方向（Accepted）**：[ADR-010 · 查看优先的个人信息工作台](adr/010-long-term-architecture.md) 定义六个业务领域、统一扩展平台和[十八条架构原则](adr/010-long-term-architecture.md#principles)。新增能力和既有实现的演进均受其约束。下图描述当前分层及已有预留；长期领域划分不代表现行接口或已实现模块。

**读写边界**：查看与编辑独立维护，共享稳定契约和纯算法。`EditableDocument`、`ExportableDocument`、`VfsWriter` 是预留端口，不要求查看器持有编辑工作副本。阅读增强默认独立于原件。工作区与只读资源版本分别遵循 [§3.3](#workspace-model) 和 [§3.4](#resource-status)。

OmniView 采用 **无头 Rust 核心引擎 + 各端最适外壳 + 垂直切片插件 + Local-First 单 SQLite 底座** 架构：

```mermaid
flowchart TD
    Locales["locales/ (manifest.json + ICU 词典包 · 零硬编码)"]

    subgraph Shells["各端最适外壳层 (UI 渲染、系统交互 · 反向注入 PlatformHost)"]
        S1["apps/desktop (Windows 首发 · macOS/Linux · Tauri v2 + React)"]
        S2["apps/apple (预留 · iPadOS/iOS/macOS SwiftUI 原生壳)"]
        S3["apps/android (预留 · Kotlin / Jetpack Compose 原生壳)"]
        S4["其他 OS 壳 (预留 · C ABI / FFI 接入)"]
    end

    Wiring["crates/omniview-wiring (极薄组装根 · 按平台注册 Providers / Extensions / Adapters)"]
    FFI["crates/omniview-ffi (C ABI 桥接 · 14 个导出函数 · 尚无原生壳接入)"]
    Engine["crates/omniview-engine (纯微内核 · 零具体 Viewer 依赖 · 会话/路由/事件总线/有界调度)"]
    Core["crates/omniview-core (PlatformHost · EventSink · CancelToken · ResourceUri · VfsPorts · DocumentProvider · Capability Facets · AnchorCoordinate · AppError)"]
    Vfs["crates/omniview-vfs (URI 路由: 现有 file:// · 预留 disk:// · content:// · https:// · archive://)"]
    Storage["crates/omniview-storage (SQLite WAL 读写分离 · 迁移器 · FTS5 · 未来 sqlite-vec)"]
    Sync["crates/omniview-sync (预留 · HLC/OpLog · E2EE · LAN P2P / WAN BYOS-Relay)"]
    PluginHost["crates/omniview-plugin-host (通用 Descriptor · SHA-256 · in_process / worker_process)"]
    Entitlement["crates/omniview-entitlement (Ed25519 离线凭证 · 广告状态机)"]
    Snapshot["crates/omniview-snapshot (截图位图载荷 · 剪贴板位图编码 · 无平台依赖)"]

    subgraph Viewers["独立格式垂直切片与可插拔扩展 (纯无头 Rust · 仅依赖 core · 彼此零依赖)"]
        V1["viewer-text (只读 · 分层读取/编码/搜索)"]
        V1E["ext-text-insights (可插拔日志过滤/直方图/JSON 树/摘录扩展)"]
        V2["viewer-image (Tile + Rgba8 Buffer)"]
        V3["viewer-epub (zip + ammonia + CSS)"]
        V4["viewer-office (calamine + OOXML)"]
        V5["viewer-pdf (PDFium 动态/静态桥接)"]
    end

    Locales -.->|"词典驱动"| Shells
    Locales -.->|"ErrorCode/菜单映射"| Engine
    S1 <-->|"控制流: 稳定核心命令 + doc_invoke / 媒体流: 统一 AssetProvider"| Wiring
    S2 & S3 & S4 <-->|"控制流: FFI / 媒体流: 零拷贝缓冲"| FFI
    FFI --> Wiring
    Wiring --> Engine
    Wiring -.->|"启动注册 Built-in / Dynamic Providers & Extensions"| Viewers
    Shells -.->|"反向注入 PlatformHost & EventSink"| Engine
    Engine -.->|"UI 事件: EventSink / 内部订阅: DomainEventBus"| Shells
    Engine --> Core
    Engine --> Vfs
    Engine --> Storage
    Engine --> Sync
    Engine --> PluginHost
    Engine --> Entitlement
    Vfs --> Core
    Sync --> Core
    Sync --> Storage
    Viewers --> Core
    PluginHost --> Core
    S1 -->|"截图：平台能力在壳内，字节格式在此"| Snapshot
    Snapshot --> Core
```

> **微内核依赖倒置说明（见 [ADR-001](adr/001-microkernel-decoupling-and-dual-track-dispatch.md)）**：`omniview-engine` 严禁依赖任何具体 `omniview-viewer-*` 或 `omniview-ext-*` crate；格式查看器与专业洞察扩展由极薄组装根（`omniview-wiring`）在启动时注册至 `EngineBuilder`。
>
> **截图说明（见 [ADR-002](adr/002-snapshot-studio-and-tray-residency.md)）**：截图不涉及文档、VFS 与存储，不经过引擎。截屏、窗口枚举、遮罩窗口、剪贴板等平台能力在桌面壳内；与平台无关的字节处理在 `omniview-snapshot`，由桌面壳直接依赖，命令清单见 3.2 节。

---

## 2. 核心 Trait 与统一跨端/资源/锚点协议 (`omniview-core`)

### 2.1 统一资源寻址 (`ResourceUri`) 与 VFS 契约

为兼容本地文件、未来**系统磁盘管理**、**网页查询**以及移动端受限沙箱（如 Android SAF `content://`、iPadOS Security-Scoped 资源），系统内部（Trait、IPC/FFI、UI、SQLite）严禁使用裸操作系统路径字符串，一切目录、卷与资源一律通过规范化 URI 寻址（如 `file:///D:/docs/a.pdf`、`disk://volumes`、`content://...`、`https://example.com`、`archive://...`）：

```rust
use serde::{Deserialize, Serialize};

/// 经 RFC 3986 / 8089 规范化校验的资源标识符（禁止裸 OS 路径）
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct ResourceUri(String);

pub enum ResourceKind {
    File,
    Directory,
    Volume,
    WebPage,
}

pub struct VfsEntry {
    pub uri: ResourceUri,
    pub parent_uri: Option<ResourceUri>,
    pub name: String,
    pub kind: ResourceKind,
    pub size_bytes: Option<u64>,
    pub modified_at: Option<i64>,
}

pub trait ReadSeek: std::io::Read + std::io::Seek {}
impl<T: std::io::Read + std::io::Seek> ReadSeek for T {}

pub trait ResourceHandle: Send + Sync {
    fn uri(&self) -> &ResourceUri;
    /// 仅可直接内存映射的 file:// 本地文件返回 Some；Android content:// 或远端流返回 None
    fn try_local_path(&self) -> Option<&std::path::Path>;
    fn size_bytes(&self) -> Option<u64>;
    fn open_reader(&self) -> Result<Box<dyn std::io::Read + Send>, AppError>;
    /// 跨端大文件随机读取降级通道（当 try_local_path() 为 None 或需规避 Windows 占锁时使用）
    fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError>;
    /// 实时大小/时间戳，用于外部修改检测；默认只返回大小
    fn live_stat(&self) -> Result<Option<LiveResourceStat>, AppError> { /* 默认实现 */ }
}

/// 目录扫描报告的一个子项：只带筛选与排序所需的信息，不为每个子项生成身份 URI
pub struct DirChild<'a> {
    pub name: &'a str,
    pub kind: ResourceKind,
    /// 子项是链接：它的身份是所指向资源的身份，只有数据源能解析
    pub is_link: bool,
    pub size_bytes: Option<u64>,
    pub modified_at: Option<i64>,
}

/// 目录扫描的结束方式；`truncated` 表示目录的子项多于本次允许检查的数量
pub struct DirScan { pub truncated: bool }

pub trait VfsProvider: Send + Sync {
    fn scheme(&self) -> &'static str;
    fn stat(&self, uri: &ResourceUri) -> Result<VfsEntry, AppError>;
    /// 结果有上限：返回按名称排序后的前 N 项，而不是文件系统枚举顺序的前 N 项
    /// （本地适配器 N = 20,000，单次最多扫描 200,000 项）
    fn list_dir(&self, dir_uri: &ResourceUri) -> Result<Vec<VfsEntry>, AppError>;
    /// 按数据源的枚举顺序逐个访问子项，不排序也不保留：由调用方决定留下什么，
    /// 因此远大于一次列表上限的目录也能走完。检查满 `max_children` 项即停并报告
    /// `truncated`；可取消。默认实现访问 `list_dir` 的结果（含其上限）。
    /// EXP-01 局部错误语义：枚举/元数据/非 Unicode 名逐项跳过并计数（`DirScan.skipped/examined`），
    /// 不整扫失败；`list_dir` 与 `scan_dir` 成员一致（非 Unicode 名两边都跳过）。
    /// `DirChild.attrs`（隐藏/系统/重解析/云占位/离线/未知）随扫描报告，云占位/未知禁止自动读正文。
    fn scan_dir(&self, dir_uri: &ResourceUri, max_children: usize, cancel: &CancelToken,
        visit: &mut dyn FnMut(DirChild<'_>)) -> Result<DirScan, AppError> { /* 默认实现 */ }
    /// 为扫描报告过的子项给出身份 URI（与 `stat` / `list_dir` 给出的一致），按传入顺序返回。
    /// 只依据扫描时的信息推出，不再逐项访问数据源（链接除外），所以扫描后被删除的子项
    /// 仍得到它原来的 URI；数据源无法命名的子项返回 `None`。默认实现在 `list_dir` 结果里按名查找。
    fn child_uris(&self, dir_uri: &ResourceUri, children: &[DirChild<'_>])
        -> Result<Vec<Option<ResourceUri>>, AppError> { /* 默认实现 */ }
    /// 受父目录约束的精确名称单项查询（EXP-01）：只接受平名，不受扫描预算限制；
    /// `Ok(None)` = 不存在，错误 = 无法确定。本地适配器直接定位子项。
    fn lookup_child(&self, dir_uri: &ResourceUri, name: &str)
        -> Result<Option<VfsEntry>, AppError> { /* 默认实现 */ }
    fn open_read(&self, uri: &ResourceUri) -> Result<Box<dyn ResourceHandle>, AppError>;
    /// 仅当 uri 的规范位置仍在 base_dir_uri 之内时打开（防符号链接/联接点逃逸，供文档相对资源使用）；
    /// 无文件系统边界的 Provider 默认退化为 open_read
    fn open_read_within(&self, _base_dir_uri: &ResourceUri, uri: &ResourceUri)
        -> Result<Box<dyn ResourceHandle>, AppError> { self.open_read(uri) }
    /// Phase 2+ 可选写能力端口（ISP 接口隔离，只读 VFS 返回 None）
    fn as_writer(&self) -> Option<&dyn VfsWriter> { None }
}

/// 注入查看器的只读 VFS 端口（Markdown 本地图片、同目录图片等辅助读取），由组装根在构造 Provider 时传入；
/// 查看器不直接依赖 omniview-vfs，也不经 InvokeContext 取得 VFS
pub trait VfsAccessor: Send + Sync {
    fn stat(&self, uri: &ResourceUri) -> Result<VfsEntry, AppError>;
    fn list_dir(&self, dir_uri: &ResourceUri) -> Result<Vec<VfsEntry>, AppError>;
    /// 同 `VfsProvider::scan_dir` / `child_uris`，默认实现相同
    fn scan_dir(&self, dir_uri: &ResourceUri, max_children: usize, cancel: &CancelToken,
        visit: &mut dyn FnMut(DirChild<'_>)) -> Result<DirScan, AppError> { /* 默认实现 */ }
    fn child_uris(&self, dir_uri: &ResourceUri, children: &[DirChild<'_>])
        -> Result<Vec<Option<ResourceUri>>, AppError> { /* 默认实现 */ }
    /// 受父目录约束的精确名称单项查询（EXP-01）：只接受平名，不受扫描预算限制；
    /// `Ok(None)` = 不存在，错误 = 无法确定。本地适配器直接定位子项。
    fn lookup_child(&self, dir_uri: &ResourceUri, name: &str)
        -> Result<Option<VfsEntry>, AppError> { /* 默认实现 */ }
    fn open_read(&self, uri: &ResourceUri) -> Result<Box<dyn ResourceHandle>, AppError>;
    fn open_read_within(&self, _base_dir_uri: &ResourceUri, uri: &ResourceUri)
        -> Result<Box<dyn ResourceHandle>, AppError> { self.open_read(uri) }
}

/// Phase 2+ 原子写回端口：要求临时文件 + fsync + 原子替换，支持基于 LiveResourceStat 的外部冲突校验
pub trait VfsWriter: Send + Sync {
    /// 仅当目标不存在才一次性发布完整内容。重名返回 write_conflict。
    fn create_atomic(&self, uri: &ResourceUri, bytes: &[u8]) -> Result<LiveResourceStat, AppError>;

    fn write_atomic(
        &self,
        uri: &ResourceUri,
        expected_stat: Option<LiveResourceStat>,
        bytes: &[u8],
    ) -> Result<LiveResourceStat, AppError>;
}
```

> **分层安全读取策略（防 Windows 占锁与外部截断崩溃）**：
> - `< 4 MB` 文件一次性读入内存并**立即关闭文件句柄**（Windows 下不阻塞外部编辑器保存或删除）。
> - `>= 4 MB` 大文本通过共享读写的 `open_seekable_reader()` 分块读取，采用 64 KB 分块 LRU 页缓存。现有 `text.poll_tail` 服务于文本 Tail 和 Markdown 刷新，`live_stat` 默认实现可能只有打开时的大小。`DocumentExternalModified` 仅有事件定义，通用状态查询的目标契约见[§3.4](#resource-status)。现行实现不使用 `mmap`。

### 2.2 平台宿主注入 (`PlatformHost`)、事件流 (`EventSink`) 与任务取消 (`CancelToken`)

核心逻辑不直接感知具体操作系统 API，由各端外壳启动时向 `OmniViewEngine` 注入 `PlatformHost` 与 `EventSink`：

```rust
use std::sync::{Arc, atomic::{AtomicBool, Ordering}};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PlatformKind {
    Windows,
    MacOs,
    Linux,
    Android,
    Ios,
    IpadOs,
    Other(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FormFactor {
    Desktop,
    Tablet,
    Phone,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginPolicy {
    DynamicDownload,  // Windows / macOS / Linux
    StaticBundled,    // iOS / iPadOS App Store 合规
    HostNativeBridge, // 宿主系统能力桥接（如系统原生 PDFKit / 媒体解码）
}

pub trait PlatformHost: Send + Sync {
    fn platform_kind(&self) -> PlatformKind;
    fn form_factor(&self) -> FormFactor;
    fn plugin_policy(&self) -> PluginPolicy;
    /// 本机设备 ID（UUID v4，首次运行生成并由外壳持久化），写入 device_id / HLC
    fn device_id(&self) -> &str;
    fn app_data_dir_uri(&self) -> Result<ResourceUri, AppError>;
    fn cache_dir_uri(&self) -> Result<ResourceUri, AppError>;
    fn plugin_dir_uri(&self) -> Result<ResourceUri, AppError>;
    fn log_dir_uri(&self) -> Result<ResourceUri, AppError>;
    fn system_locale(&self) -> Option<String>;
    fn secure_store_get(&self, key: &str) -> Result<Option<String>, AppError>;
    fn secure_store_set(&self, key: &str, value: &str) -> Result<(), AppError>;
    /// 允许各端外壳向内核注入平台专属 VFS（如 Android SAF content://、iPadOS FileProvider）
    fn register_platform_vfs_providers(&self) -> Vec<Box<dyn VfsProvider>>;
    /// 可选：随包只读资源目录（如桌面内置 pdfium.dll），默认 None
    fn bundled_resource_dir_uri(&self) -> Result<Option<ResourceUri>, AppError> { Ok(None) }
    /// 可选：按需插件的系统下载钩子，默认返回 UnsupportedUriScheme
    fn download_file(&self, url: &str, dest_path: &std::path::Path,
        on_progress: &dyn Fn(u64, Option<u64>)) -> Result<(), AppError> { /* 默认不支持 */ }
    /// 可选：平台对 `locale`（BCP 47）的文本排序能力，默认 None。
    fn text_collator(&self, locale: &str) -> Option<Arc<dyn TextCollator>> { None }
    /// 可选：`uri` 是否经网络访问（EXP-65）。只查系统已有信息，不得连接目标，默认 false。
    /// 目录扫描据此限流：远程位置最多占一个名额并单独排队，本地目录始终有名额可用
    fn is_remote_location(&self, uri: &ResourceUri) -> bool { false }
}

/// 按某种语言的阅读习惯排序短文本（文件名、表格单元格）：忽略大小写与全半角，
/// 连续数字按数值比较。无头 crate 不带排序数据，由外壳提供平台实现。
pub trait TextCollator: Send + Sync {
    /// 把 `text` 的排序键追加到 `out`；键按字节比较的结果就是排序结果。
    /// 排不出键时返回 false 且不改动 `out`。键相同的文本由调用方自行决定先后。
    fn sort_key(&self, text: &str, out: &mut Vec<u8>) -> bool;
}

/// 排序结果由谁得出，随结果返回，界面据此说明"未按语言规则排序"。
#[serde(rename_all = "snake_case")]
pub enum CollationKind { Platform, Fallback }

/// 按 locale 取排序器：宿主提供则用平台实现，否则用内置回退
/// （小写后按码点比较、连续 ASCII 数字按数值，不属于任何语言的规则）。
pub struct CollationService { /* host: Option<Arc<dyn PlatformHost>>，每个 locale 只创建一次 */ }
impl CollationService {
    pub fn new(host: Option<Arc<dyn PlatformHost>>) -> Self;
    pub fn collator(&self, locale: &str) -> ResolvedCollator; // { collator, kind }
}

/// 零依赖轻量任务取消令牌（用于快滑取消旧 PDF 页渲染、中止长搜索或关标签页清理）。
/// 克隆共享同一取消标志；`with_cleanup` 创建的令牌在最后一个克隆释放时运行清理钩子，
/// 引擎的取消登记表以此自动注销已结束的任务，并只通过弱引用 `CancelHandle` 发出取消。
#[derive(Clone)]
pub struct CancelToken(Arc<CancelInner>); // CancelInner { cancelled: AtomicBool, on_drop: Option<Box<dyn Fn()>> }
impl CancelToken {
    pub fn new() -> Self;
    pub fn with_cleanup<F: Fn() + Send + Sync + 'static>(on_drop: F) -> (Self, CancelHandle);
    pub fn cancel(&self);
    pub fn is_cancelled(&self) -> bool;
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "event", rename_all = "snake_case")]
pub enum EngineEvent {
    SearchHitBatch { request_id: u64, doc_id: u64, anchors: Vec<AnchorCoordinate> },
    PluginDownloadProgress { plugin_id: String, received_bytes: u64, total_bytes: Option<u64> },
    /// previous_file_id：后台哈希把文档合并/拆分到另一个 file_id 时给出旧身份，外壳须刷新书签与锚点
    HashComputed { doc_id: u64, file_id: String, canonical_key: String, previous_file_id: Option<String> },
    SyncHandoffReceived { file_id: String, source_device: String },
    PluginCrashed { plugin_id: String, doc_id: u64 },
    DocumentExternalModified { doc_id: u64, uri: ResourceUri },
    /// 通用格式/插件事件信封：严禁在 omniview-core 中新增具体格式专属变体（ADR-001）
    ViewerEvent {
        doc_id: u64,
        viewer_kind: String,
        topic: String,
        request_id: Option<u64>,
        payload: serde_json::Value,
    },
}

pub trait EventSink: Send + Sync {
    fn emit(&self, event: EngineEvent);
}

/// 平台无关的像素渲染输出：桌面 WebView2 / Apple CGImage-Metal / Android Bitmap 各自用最适方式上屏
pub struct RenderPixelBuffer {
    pub width: u32,
    pub height: u32,
    pub bytes_rgba8: Vec<u8>,
}
```

### 2.3 跨阶段统一锚点 (`AnchorCoordinate`)

阅读进度、书签和 Phase 2 笔记摘录**复用同一套坐标协议**。来源发生变化时按 [ADR-026](adr/026-standard-anchors-for-excerpts.md) 处理回跳与歧义：

```rust
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AnchorCoordinate {
    TextByteRange {
        start_byte: u64,
        end_byte: u64,
        /// 从 0 起算；界面显示时加 1
        line_hint: Option<u64>,
    },
    PdfPageRect {
        page_index: u32,
        /// 归一化坐标 [0.0, 1.0]，与 DPI/缩放无关；`0,0,1,1` 表示整页
        x: f32,
        y: f32,
        w: f32,
        h: f32,
    },
    EpubCfi {
        spine_index: u32,
        cfi: String,
    },
    SpreadsheetCell {
        sheet: String,
        row: u32,
        col: u32,
    },
    OfficeParagraph {
        section_id: String,
        paragraph_index: u32,
    },
    /// 为后续音视频扩展预留
    MediaTimestamp {
        start_ms: u64,
        end_ms: Option<u64>,
    },
    /// 为后续网页查询与摘录预留
    WebSelection {
        css_selector: String,
        text_quote: String,
        url_fragment: Option<String>,
    },
    /// 开放扩展锚点：供第三方/可选插件（如 OFD/CAD/音频波形）在不修改 omniview-core 的前提下扩展坐标
    Custom {
        format: String,
        payload: serde_json::Value,
    },
}
```

#### 摘录卡片的锚点（ADR-026）

`notes_append_doc_ref` 的 `anchor` 参数为 `AnchorCoordinate | null`，与阅读进度、书签写法相同。块内以 JSON 字符串保存，`doc_ref` 的 `schema_version` 为 2；版本 1 在读取、保存、导入和导出时转换，不做数据库迁移。保存时已知类型必须合法，未知类型原样保留。`office_paragraph` 的 `section_id` 取 `docx` 或 `slide`。

`Custom` 的内置格式名，均从 0 起算：

| `format` | `payload` | 用途 |
| --- | --- | --- |
| `omniview.text_line` | `{ line }` | 无法确定字节位置的文本行 |
| `omniview.sheet_index` | `{ sheet_index, row, col }` | 旧卡片，只知道工作表序号 |
| `omniview.legacy` | 旧锚点原文 | 无法解释的旧坐标，只打开文件 |

来源内容变化后先跳到原位置。文本在前后 2,000 行内查找摘录，唯一匹配才移动；无法确认时提示位置可能不准确，不改写卡片。见 [ADR-026](adr/026-standard-anchors-for-excerpts.md)。

#### 书签写意图（ADR-021）

`doc_apply_bookmark_intent(docId, expectedFileId, contentGeneration, intent)` 对活文档在提交端校验身份和已采用内容代次，拒绝过期、临时和隔离预览绑定。`add`、`toggle` 按完整锚点在一个事务中处理；命中时 `add` 不改原备注，`toggle` 软删除；`remove` 按 ID、`clear` 按文件，`update` 按 ID 和预期旧标题/锚点校验。`confirm` 按 ID 确认沿用书签的位置，`clear_unreviewed` 只软删除待核对的书签（[ADR-022](adr/022-carry-bookmarks-across-content-changes.md)）。结果为带 `kind` 的 `added/exists/updated/removed/absent/cleared`，返回 ID 或数量；不依赖提交后的摘要读取。确有修改时经 `EngineEvent::BookmarksChanged { file_id }` 通知窗口重读；无正文和坐标。旧命令语义保留。

#### EPUB CFI v2 锚点字符串契约（不改 SQLite 表结构）

`AnchorCoordinate::EpubCfi { spine_index, cfi }` 保持原有 Rust/SQLite JSON 结构不变，其中 `cfi` 字符串遵循以下 v2 契约：

- **标准 EPUB CFI 1.1 格式**：`epubcfi(/6/{spine_step}[{spine_idref}]!/{body_step}/{elem_steps}[{elem_id}][/{text_step}:{utf16_offset}][{text_assertion}])`，并支持范围 CFI `epubcfi(parent,start,end)`。元素步进基于未清洗前的原始 XHTML DOM 计算，彻底解耦于阅读器 HTML 清洗规则与注入装饰元素。
- **统一字符偏移口径**：所有跨端字符偏移（阅读位置、选区、书签、全文搜索命中与书签预览切片）统一按 **0-based UTF-16 代码单元**计数，且排除 `<rt>`、`<rp>`、`<annotation>`、`<script>`、`<style>` 及阅读器注入控件（`<button>`、`.ov-epub-code-toolbar`、`.ov-epub-code-lines`）文本，不做空白折叠。
- **向后兼容旧版 v1 格式**：解析器自动识别历史遗留的 OmniView v1 简化锚点 `epubcfi(/6/{spine_step}!/4/{block_index}[:{offset}])`，在原章节块可验证存在时解析定位并在 `EpubResolvedLocation.migrated_cfi` 中返回升级后的标准 CFI，以便无感迁移而无需 SQLite 迁移。
- **非静默失效语义**：当 CFI 语法非法、`spine_index`/元素路径越界且 `[id]` 或文本断言均无法找回时，`epub.resolve_cfi` 返回 `EpubResolvedLocation { stale: true, ... }`，前端给出明确提示而不再静默回退到 `(0, 0)`。

### 2.4 文档能力矩阵、四级探测路由与提供者契约

**文档能力与视图能力分层。** 下方 `DocumentCapabilities` 描述无头文档会话能提供什么；用户此刻能对哪一栏执行什么操作，由工作区按 `viewId`、当前模式和阅读栏查已注册的视图能力。同一 EPUB 在流式阅读时调字号，在固定版式下调页面比例；仅凭后缀或一个文档能力标志，不能决定缩放命令的含义。

按[跨格式复用标准](../AGENTS.md#跨格式能力的复用标准)，存量迁移分两类：**查找、打印、缩放与适配、文内导航历史**各自提取独立的行为规则；**选区与引文、目录与大纲、属性、演示、对照**只提取多个视图确实相同的部分。例如打印模块管理本次任务，格式提供可打印内容，平台负责系统打印；打印无需实现书签或导航接口。各能力的适配边界、接入顺序和验收条件见[Phase 1 跨格式能力重构表](phase1-roadmap.md#capability-refactor)。这些是迁移边界，不是新增的 Rust Trait 或 IPC 契约。

- **格式探测优先级（防扩展名错配与 OOM）**：
  1. **Magic Bytes 魔数嗅探**（读取文件头部字节匹配 `%PDF-`、ZIP/OOXML/EPUB、`PNG`/`JPEG`/`WebP` 等）
  2. **扩展名匹配**（仅在无冲突魔数或纯文本类格式时采纳）
  3. **文本/编码启发式采样**（基于 `chardetng` 采样前 64KB 判断合法文本与编码）
  4. **拒绝未知二进制**：返回 `ErrorCode::UnsupportedFormat`，严禁对未知大二进制文件强行解码。

```rust
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
pub struct DocumentCapabilities {
    pub read: bool,
    pub search: bool,
    pub outline: bool,
    pub text_extract: bool,
    pub edit: bool,   // Phase 1 恒为 false
    pub export: bool, // Phase 1 恒为 false
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct BookmarkPreview {
    pub preview: Option<String>,
    pub stale: bool,
}

/// 零印记耦合的文档打开请求（各 Provider 私有缓存/插件解析器由其在构造时自行持有，ADR-001）
pub struct OpenRequest<'a> {
    pub uri: &'a ResourceUri,
    pub display_name: &'a str,
    pub mime_or_ext: &'a str,
    pub handle: Arc<dyn ResourceHandle>,
}

/// 统一零拷贝二进制资产载荷（供 WebView Custom Protocol 与原生 FFI 复用）
pub struct AssetPayload {
    pub bytes: Arc<[u8]>,
    pub mime: &'static str,
}

/// 双轨命令分发上下文（为内置/动态/独立进程插件提供取消令牌与事件推送；辅助文件读取经构造时注入的 VfsAccessor，不经此上下文）
pub struct InvokeContext<'a> {
    pub doc_id: u64,
    pub doc_uri: &'a ResourceUri,
    pub request_id: u64,
    pub cancel: CancelToken,
    pub sink: Arc<dyn EventSink>,
}

/// Provider 级动作上下文（不绑定已打开文档，如 `image.prefetch`）
pub struct ProviderInvokeContext {
    pub request_id: u64,
    pub cancel: CancelToken,
    pub sink: Arc<dyn EventSink>,
}

pub trait DocumentProvider: Send + Sync {
    fn id(&self) -> &'static str;
    fn viewer_kind(&self) -> &'static str;
    /// 四级探测：1. Magic Bytes -> 2. Extension -> 3. Heuristic（均由 Provider 自声明）
    fn sniff_magic(&self, _header: &[u8], _ext: Option<&str>) -> Option<String> { None }
    fn match_extension(&self, _ext: &str) -> Option<String> { None }
    fn sniff_heuristic(&self, _header: &[u8], _ext: Option<&str>) -> Option<String> { None }
    fn open(&self, req: &OpenRequest<'_>) -> Result<Arc<dyn DocumentSession>, AppError>;
    /// EXP-28：可选无会话缩略图。只处理引擎已核验并限长的编码字节，默认不支持。
    fn thumbnail(&self, _bytes: &[u8], _cancel: &CancelToken) -> Result<AssetPayload, AppError> {
        Err(AppError::unsupported_format())
    }
    /// Provider 级动作（经 `provider_invoke` 分发），默认返回 unsupported_action
    fn invoke_provider(&self, action: &str, _payload: serde_json::Value, _ctx: &ProviderInvokeContext)
        -> Result<serde_json::Value, AppError> { Err(AppError::unsupported_action(self.viewer_kind(), action)) }
    /// 内存压力或转入后台时尽力回收共享缓存
    fn trim_memory(&self) {}
}

/// 单次 HTTP 字节范围请求（在调用方未知总长度时使用）
pub enum ByteRangeSpec {
    /// `bytes=start-` 或 `bytes=start-end`（end 含）
    From { start: u64, end: Option<u64> },
    /// `bytes=-n`：末尾 `n` 字节
    Suffix(u64),
}

/// 已满足的字节范围载荷：仅携带所请求的切片（避免整资源驻留内存再由壳切片）
pub struct AssetRangePayload {
    pub bytes: Vec<u8>,
    pub mime: &'static str,
    /// 资产总字节数
    pub total: u64,
    /// 切片在资产内的闭区间 `[start, end]`
    pub start: u64,
    pub end: u64,
}

pub enum AssetRangeOutcome {
    Satisfied(AssetRangePayload),
    /// 无法满足，携带总字节数以返回 `Content-Range: bytes */total`（416）
    Unsatisfiable { total: u64 },
}

/// 统一二进制资产能力（替代封闭枚举 AssetRoute，消除内核对格式子路径的硬编码）
pub trait AssetProvider: Send + Sync {
    fn read_asset(
        &self,
        sub_path: &str,
        query: Option<&str>,
        ctx: &InvokeContext<'_>,
    ) -> Result<AssetPayload, AppError>;

    /// 大可寻址资产（如 EPUB 音视频）的有界字节范围读取；默认返回 `None`，由外壳回退到 `read_asset` 后切片。
    fn read_asset_range(
        &self,
        _sub_path: &str,
        _query: Option<&str>,
        _range: ByteRangeSpec,
        _ctx: &InvokeContext<'_>,
    ) -> Option<Result<AssetRangeOutcome, AppError>> {
        None
    }
}

pub trait DocumentSession: Send + Sync {
    fn viewer_kind(&self) -> &'static str;
    fn capabilities(&self) -> DocumentCapabilities;
    fn metadata(&self) -> Result<DocumentMetadata, AppError>;
    fn outline(&self) -> Result<Vec<OutlineNode>, AppError>;
    /// 流式文本提取：服务于 Phase 1 搜索与 Phase 3/4 索引建库
    fn extract_text_stream(
        &self,
        sink: &mut dyn FnMut(TextChunk) -> Result<(), AppError>,
    ) -> Result<(), AppError>;
    /// 打开后由各查看器自行启动后台任务（如大文本稀疏索引）
    fn on_opened(self: Arc<Self>, _doc_id: u64, _cancel: CancelToken, _sink: Arc<dyn EventSink>) {}
    /// 由各查看器按自身锚点语义填充书签预览与失效标记
    fn hydrate_bookmark_previews(
        &self,
        anchors: &[AnchorCoordinate],
    ) -> Result<Vec<BookmarkPreview>, AppError> {
        Ok(vec![BookmarkPreview::default(); anchors.len()])
    }
    /// 双轨命令分发入口（轨道 B）：处理高易变格式专属动作，无需内核 downcast，原生兼容 worker_process 插件。
    /// 以 `Arc<Self>` 接收，便于把会话移入后台任务
    fn invoke(
        self: Arc<Self>,
        action: &str,
        _payload: serde_json::Value,
        _ctx: &InvokeContext<'_>,
    ) -> Result<serde_json::Value, AppError> {
        Err(AppError::unsupported_action(self.viewer_kind(), action))
    }
    /// 能力查询（Capability Facets，替代具体类型 downcast）
    fn as_asset_provider(&self) -> Option<&dyn AssetProvider> { None }
    fn as_editable(&self) -> Option<&dyn EditableDocument> { None }
    fn as_exportable(&self) -> Option<&dyn ExportableDocument> { None }
    /// 内存压力或转入后台时尽力回收本会话缓存
    fn trim_memory(&self) {}
}

// Phase 2/3 扩展预留 Trait（全部采用 `&self` + 内部并发控制，与 `Arc<dyn DocumentSession>` 兼容；目前仅有声明，尚无实现与调用方）
pub trait EditableDocument: DocumentSession {
    fn is_dirty(&self) -> bool;
    fn apply_patch(&self, patch_json: serde_json::Value) -> Result<serde_json::Value, AppError>;
    fn undo(&self) -> Result<bool, AppError>;
    fn redo(&self) -> Result<bool, AppError>;
    fn save(&self, writer: &dyn VfsWriter, target_uri: &ResourceUri) -> Result<LiveResourceStat, AppError>;
}

pub trait ExportableDocument: DocumentSession {
    fn supported_targets(&self) -> &'static [&'static str];
    fn export_to(&self, target_ext: &str, writer: &dyn VfsWriter, out_uri: &ResourceUri) -> Result<(), AppError>;
}
```

### 2.5 统一错误信封 (`AppError`)

Rust 层绝不向外壳泄露原始 panic 或无结构字符串，所有错误映射为可 i18n 的错误码：

```rust
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ErrorCode {
    FileNotFound,
    PermissionDenied,
    InvalidResourceUri,
    UnsupportedUriScheme,
    UnsupportedFormat,
    CorruptedDocument,
    EncodingDetectionFailed,
    PluginNotInstalled,
    PluginVerificationFailed,
    EntitlementRequired,
    InternalError,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppError {
    pub code: ErrorCode,
    /// 各端外壳使用 `errors.{code}` 翻译，并传入 params 进行 ICU 插值
    pub params: serde_json::Value,
    pub recoverable: bool,
}
```

---

## 3. 无头引擎 API、IPC 与跨端桥接规范

<a id="engine-dispatch"></a>
### 3.1 单一核心门面 + 双轨分发 + 多壳映射原则（ADR-001）

**IPC 类型来源与回归（[ADR-005](adr/005-rust-owned-ipc-contracts.md)）**：`doc_open` / `text.read_viewport` 首批采用 Rust DTO 单一来源，经默认关闭的 `ipc-contract` 开发 feature 导出 TypeScript 与动作映射。生成结果入库，CI 只读检查漂移；真实客户端请求经开发用 Rust runner 执行实际引擎并序列化响应，覆盖运输边界而非 mock 业务方法。Tauri 外层 camelCase、格式 payload snake_case 与既有响应保持兼容。JSON 大整数仍为 `number`，精确往返限定 JavaScript 安全整数范围；不在本切片改用字符串或 bigint。

**文本基础接口存量迁移**：`text.get_info` / `text.set_encoding` 的 `TextDocumentInfo` 必返 `detected_encoding`；`line_ending` 新增 `cr`（前 64 KiB 只有 CR 时，按原编码等长映射单独 CR）。仅 gzip 文档返回 `gzip`：`complete` / `budget` / `truncated` / `invalid`。后面三种只读已展开部分，搜索完成标记 `partial`。`file_size`、索引、搜索与锚点使用展开字节，文档身份和打开信封保持原资源；`text.poll_tail` 返回 `unchanged`。所有解压快照共用 256 MiB 上限，最后一个读取者释放后归还。迁移进度与测试说明见 [ipc-contracts.md](ipc-contracts.md)。

**CSV 记录窗口（[ADR-007](adr/007-csv-logical-record-windows.md)）**：`text.csv_window` 输入 `start`（从零起算的匹配记录位置）、`source_line`（可选物理行，优先定位包含它的记录）、`count`（1–128）、`delimiter`、`filter`，以及可选的 `sort_col`、`sort_dir`（`asc` / `desc`）、`has_header`、`stats_col`、`number_format`（`auto` / `dot_decimal` / `comma_decimal`，缺省 `auto`）与 `collation_locale`（BCP 47，只含字母、数字和 `-`，最长 64 字节，否则拒绝）。返回已扫描记录数、匹配数、窗口起点、扫描是否完成、过滤是否部分、超限跳过记录数（`skipped_oversized_records`，覆盖 `>32 KiB` 单元格 / `>512` 列 / `>64 KiB` 跨度）、全文件排序状态（`sort_status`：`none` / `pending` / `applied` / `budget_exceeded`；默认上限 1,000,000 行 / 32 MiB 键池，超预算诚实拒绝）、列统计状态（`stats_status`：`none` / `pending` / `ready`）、可选全文件列统计（`col_stats`，唯一值集合上限 100,000 / 8 MiB 并标 `unique_capped`）、文本排序所用的规则（`collation`：`platform` / `fallback`，未排序文本时为 `null`）及资产标识。`text/{doc_id}/csv-window/{asset_id}` 返回不超过 256 KiB 的 UTF-8 JSON 资产字节（首记录与窗口记录，各含原记录号、起始物理行/字节、单元格及不完整标志）；命令 IPC 不携带正文。源视图和持久锚点仍按物理行定位，窗口受内容版本及请求取消约束。

- **数值**：文法为可选符号（`+`、`-`、U+2212）、整数部分、可选小数部分、可选指数。整数部分是纯数字，或者以同一个分隔符三位一组（首组 1–3 位且不以 0 开头）；可用的分组符是 `.` 与 `,` 中不作小数点的那个，以及空格、U+00A0、U+202F、`'`、U+2019。超过 128 字节的单元格、非有限值、十六进制、货币符号、百分号、括号负数都不是数值。`auto` 逐列判定：只在一种写法下成立的单元格是证据（`1,234.56`、`12.5` 对应小数点，`1.234,56`、`12,5` 对应小数逗号），证据取自该列全部数据行，与过滤无关。只有一方有证据时整列按它解释；两方都有证据（`mixed`）时只计入能唯一解释的值；没有证据时小数点按小数处理，含逗号的两解值（`1,234`）不猜。未被计入的两解值个数在 `col_stats.ambiguous`，它们不计入数值统计并按文本排序。`col_stats.number_format` 是实际采用的写法（不会是 `auto`）。真值表在 `tests/fixtures/csv_numeric_cases.json`，引擎与表格视图各自对照它测试。
- **排序次序**：数值在前（按值），文本在后（取前 64 个字符生成排序键，键截到 128 字节），空单元格最后；键相同的行在升序和降序里都保持文件中的先后。文本排序键来自 `CollationService`，`collation_locale` 缺省时用内置回退。
- **计算位置**：`<4 MiB` 的文件在窗口请求内算完。分块读取的大文件由调度器在后台计算：请求立即返回 `pending`，排序未就绪时窗口保持文件顺序，后续请求取到结果。每个文档同时至多一个排序任务和一个统计任务；请求换了列、写法或语言就取消旧任务，内容版本变化、会话缓存回收或关闭文档也会取消，过期结果不写入。后台任务读取失败时，下一次同样的请求返回错误一次，之后可以重新开始。

**单文件关联（LOG-08）**：`TextFilterQuery.correlation?: [string, string]` 分别为关联键与原值。支持 traceId（含 trace）、requestId、spanId、correlationId，同一键名忽略大小写及下划线、点、连字符差异，值区分大小写、整值匹配。使用现有文档会话、过滤进度和原始行定位。可选返回 `TextFilterSummary.trace_elapsed_ms`，至少两个可解析时间戳时为最大与最小之差，仅表示日志时间跨度。关联内容不写入历史、诊断日志或偏好。复制遵守现有摘录限制。

**日志倒序（LOG-07、19、21）**：`text.filter_apply` 的 `TextFilterQuery` 可选 `newest_first`、`recent_lines`、`recent_ms`、`last_only`，缺省沿用正序。任一窗口或末条条件启用倒序，等待当前版本的稀疏行索引就绪后从末尾分块向前，原文行号和偏移不变。正序、倒序和关联查询都遵守 `include_stack_traces`。时间相对窗口内最后可解析时间戳，和已有时间条件取交集，无可解析时间时标记不完整。已扫描后缀单调不能证明前缀有序，时间过滤须覆盖指定物理范围；末条条件找到最新匹配及其附带堆栈即可停止。仅完整且仍有效的结果可复用；取消、失败、截断或扫描中的结果须允许重新扫描。

**深跳预览（LOG-22）**：索引未完成时，`TextDocumentInfo` 和 `TextViewportResponse` 可选返回 `estimated_total_lines` 作为滚动量程参考。`text.read_viewport` 返回 `locating: true` 表示尚未精确定位；若同时返回 `approximate: true`，行仅作临时展示。两项缺省为假。预览不得作为原文缓存、上下文、书签、阅读进度、统计或打印的数据源，索引追平后重新读取精确行。

**日志排障修复（LOG-03）**：`text.filter_apply` 的 `TextFilterQuery.field_terms?: string[]` 标记来自详情抽屉的包含/排除条件，缺省为空。JSON 以单字段成员片段表达嵌套路径与类型，logfmt 使用键值对，按完整值匹配，独立于普通词条的正则开关。保留原有 AND/OR、排除优先及行号语义。过滤 `truncated` 表示命中上限，`partial` 表示扫描不完整（包括中断、解码或分窗限制），均不得呈现为完整结果。

**搜索与洞察扩展迁移**：`text.search` 的参数和索引完成 payload 属于文本查看器，通用 `SearchHitBatch` 属于 core 事件信封；大文件（`>= 16 MiB`）可随机读字面量搜索在多核环境下经 `std::thread::scope` 按换行对齐波分片并行扫描并启用 UTF-8 64 KiB ASCII 块级预筛，保持与串行扫描完全一致的顺序、行号/字节偏移、截断与取消语义。过滤、直方图、Minimap、时间跳转、JSON 惰性读取和摘录的 DTO 留在 `omniview-ext-text-insights`，生成独立 `insights.ts`。请求默认字段按 serde 输入语义导出为可省略，响应默认字段仍必返，`preview_truncated` 保留原有条件省略。搜索推送命中批次 `SearchHitBatch`，进度与结束经 `search_completed` 查看器事件（`TextSearchCompleted`）推送，过滤继续轮询 `filter_status`；取消沿用 `request_cancel` 与原有请求 ID 关联。

**T2 中文长行命中窗口**：`text.read_full_line` 的 `around_byte` 路径在 GBK/GB18030 中从已确认的行首或字节边界检查点扫描，两端仅在完整解码单元处截取。`byte_offset` 指向实际返回片段的原始起点，`highlight_range` 相对于该片段，以 UTF-16 码元计；64 KiB 原始字节上限包含完整命中，超长命中按窗口裁剪。检查点仅存边界，不存正文，在编码或内容变化时失效。桌面端沿用现有请求 ID 取消过期的定位；不带 `around_byte` 的调用保持原语义。

**T1 搜索精确定位与换行一致性**：命中批次在首个确认命中时立即推送（小文件、串行与并行三条路径一致），其后按 50 条或 16 ms 合批；并行扫描首波按 `workers × 256 KiB` 探测文件头，后续波次恢复 4 MiB 分片，命中顺序、截断与取消语义不变。`text.read_full_line` 新增可选 `around_byte` / `around_end_byte`（原始字节偏移），返回以命中为中心的有界窗口：窗口取请求预算（4–64 KiB），为完整显示命中可向后扩展，但总长不超过 64 KiB，更宽的命中被裁剪并置 `truncated`；`TextLineSlice` 新增可选 `clipped_start`（窗口左侧被裁）与 `highlight_range`（命中在 `text` 内的 UTF-16 码元区间），供超长单行深处命中自动揭示。UTF-16 换行严格按实际字节序（`NewlineMode::{Byte, Utf16Le, Utf16Be}`）识别，LE↔BE 切换时重建行偏移；`TextDocumentInfo.line_ending`（`none` / `lf` / `crlf` / `mixed`，按首块采样）供状态栏显示。纯 CR 换行不在本切片范围内。前端高亮与 Rust `fold_char` 对齐（`ß`→`ss`、终止 sigma、连字），单行上限 2,000 处，当前命中独立样式。

**桌面保存摘录契约**：`text_save_excerpt_file` 的请求与响应归属 `apps/desktop/src-tauri`，由默认关闭的桌面 `ipc-contract` feature 导出到 `src/generated/desktop/`，与无头生成器通过 `ipc:generate` / `ipc:check` 顺序组合；wiring 不依赖桌面壳。命令继续接收扁平 camelCase 参数；`source` 与 `options` 在壳边界保持 JSON，由原有 `text.build_excerpt` 校验具体语义，`options` 可省略或 null，其余参数必传（客户端 `maxLines` 默认 10000）。保存对话框取消返回完整零值响应，保存成功返回实际统计，写入失败及拒绝覆盖源文件保留原错误行为。文件选择与写入仅在桌面壳处理，回归通过固定沙箱替换选择器，执行真实引擎与同一保存适配器。

**通用文档管理契约**：`doc_close`、`doc_save_reading_state`、`doc_list_recent`、书签列表／增改／删除／清空及 `request_cancel` 的请求 DTO 和薄适配归属 `omniview-engine::engine::ipc`，复用原有引擎方法；`RecentFileSummary` 和 `DocBookmarkItem` 分别留在 core 存储端口与 engine。无头生成器导出 `CoreCommandMap`，前端低层 `coreContractClient` 直接调用运输层，避免与 `contractClient → docClient` 形成循环。命令保持 camelCase 参数：最近文件 limit 缺省／null 时为 12。UI 的宽松对象阅读状态按 JSON 运输语义序列化（对象字段省略、数组空值及 toJSON）；存储接受任意 JSON，打开响应由 UI 客户端归一化为对象或 null。书签 preview 为必返 nullable 字段，删除返回 bool，清空返回数量；空响应在 wire 为 null，客户端继续暴露 void。桌面关闭的附件清理归属壳。

**默认阅读进度（WS-06）**：单工作区首次写入按需调用 `doc_begin_reading_epoch() → number`，事务递增本设备代次。分配者重建后重新申请。`doc_save_reading_state({docId, order: {writeEpoch, actionSeq}, anchor?, zoomScale, viewState?}) → null`，两个顺序字段均为正的 JS 安全整数。主动操作发起时在内存取序，成功才产生可保存现场；自动布局、恢复、定时器和关闭不会取得更新的顺序。异步解析前固定顺序与现场，重试复用原值。部分更新在同一阅读现场内补齐；线上的缺省或 null 表示本次完整现场无该值，不从另一个现场继承。迟到保存仍可解析已关闭会话，但必须受同一仲裁规则约束。

- 所有跨格式稳定业务能力统一定义在 **`crates/omniview-engine::OmniViewEngine`** 上，使用扁平可序列化参数与不透明句柄 `DocHandle(u64)`：
  - **轨道 A（跨格式稳定核心命令）**：
    - 文档生命周期与通用状态：`doc_open(uri)`（桌面 IPC 另带 `history`） / `doc_get_identity(doc_id)` / `doc_close(doc_id)` / `doc_begin_reading_epoch()` / `doc_save_reading_state(...)` / `doc_list_recent(limit)` / `doc_remove_recent(uri)` / `doc_clear_recent()` / `history_get()` / `history_apply(...)` / `workspace_save(...)` / `doc_list_bookmarks(doc_id)` / `doc_upsert_bookmark(...)` / `doc_delete_bookmark(...)` / `doc_clear_bookmarks(...)`（见[历史命令](#history-contract)）
    - 通用任务取消：`request_cancel(request_id)`。任务的 `CancelToken` 在最后一个克隆释放时由清理钩子自动注销。**`request_id` 在整个引擎实例内必须唯一**：登记表全局共享，重复编号会取消已持有该编号的任务；取消一个当前未运行的编号，会在 30 秒内取消随后以该编号登记的任务；`0` 表示不按编号登记。桌面前端一律经 `services/transport.ts` 的 `nextEngineRequestId()` 取号，原生壳同样须保证全局唯一。
    - 文档关闭即取消：绑定到已打开文档的调用（`doc_invoke` 与资源读取，带不带 `request_id` 都算）另按 `doc_id` 登记；`doc_close` 与引擎销毁时取消该文档全部在途任务并注销其请求编号。查找会话与登记令牌在同一把会话表锁内完成，因此与关闭并发的调用要么被拒绝，要么被取消。
    - 系统级能力：`plugin_status(plugin_id)` / `plugin_install(plugin_id, local_source_uri?)` / `entitlement_status()` / `entitlement_apply_token(token_json)` / `entitlement_clear_token()` / `ad_slot_config()` / `prefs_get(key)` / `prefs_set(key, value)`
  - **轨道 A 历史预留名称（未实现、冻结，不属于当前 IPC 或排期）**：
    - 历史预留（非当前命令）：`doc_apply_patch` / `doc_undo` / `doc_redo` / `doc_save` / `doc_export`。当前只读会话不写回；文件管理、文本草稿与笔记分别使用 `fs_*`、`editor_*`、`notes_*`，见 [IPC 契约](ipc-contracts.md#phase2)。
    - VFS 与网页（Phase 3 / 长期插件）：`vfs_list_dir(uri)` / `vfs_stat(uri)` / `vfs_list_volumes()` / `web_fetch_preview(uri)`
    - 跨设备同步（Phase 3/4）：`sync_status()` / `sync_pair_device(...)` / `sync_trigger()` / `sync_pull_blob(file_id)`
  - **轨道 B（高易变格式与扩展动作统一分发）**：
    - `doc_invoke(doc_id, action, payload, request_id)`：透传至 `DocumentSession::invoke`（及挂载在会话上的独立扩展如 `omniview-ext-text-insights`，其动作沿用 `text.*` 前缀），覆盖 `text.*`、`pdf.*`、`image.*`、`epub.*`、`office.*` 以及未来动态/隔离进程插件动作。无头 `domain_invoke` 支持 `fs` / `editor` / `notes` 及扩展 `DomainService`。桌面端 `editor` 使用下述专用命令，不经通用 JSON 出口。
    - **Phase 2 无头领域与契约（ADR-023 / 024 / 025）**：`VfsFileOps`（创建/重命名/移动/复制/永久删除/回收站）、`omniview-editor-text`（轻量级编辑、原子写回、OCC Diff、`recovery/*.wal` 崩溃恢复）、`omniview-notes`（自由记事与无限画布、BLAKE3 CAS 外部附件、`.ovnote` 流式导出与有界无损导入、Markdown+附件导出）；SQLite 迁移演进至 `V007__notes_canvas.sql` 与只增不改 `V008__notes_sync_hygiene.sql`（`canvas_block_attachments` 软删除列、`canvas_block_refs.device_id`、`canvas_edges` 端点索引、`canvas_local_uri_bindings` 设备本地 URI 绑定表）。新增引擎事件：`ResourceMutated`、`FileOpProgress`、`DocumentContentSaved`、`NotesPageChanged`、`NotesTreeChanged`。 文字块的 `payload_json.doc` 为结构化文档，格式与未知格式保护见 [ADR-028](adr/028-structured-note-documents.md)；单块上限 2 MiB。
    - `office.project_sheet` 接受工作表序号、冻结行数、排序列与方向、各列包含条件，基于完整只读工作表快照返回可见行到物理行的映射及跨行合并阻断标记。映射只属于当前视图，不持久化。搜索、公式和保存位置使用物理行。
    - `office.projected_range` 接受 `{ window, physical_rows }`，窗口起始行为视图坐标，物理行列表不超过 500 行。返回与普通窗口相同的结构，单元格、行高、公式与合并信息按视图顺序排列。
    - `office.search_sheet` 为单表搜索原语：接受 `{ sheet_index, query, case_sensitive?, max_hits? }`，按物理行列顺序返回 `{ hits: [{ row, col, value }], total_hits, truncated }`。匹配对象是显示值（公式缓存值、日期/布尔/错误值的显示文本，错误值如 `#DIV/0!`），子串匹配、无整词模式；`value` 预览截断至 512 字符（匹配仍用完整显示值）。`max_hits` 省略默认 500、钳制到 1..=2000；`total_hits` 为该表完整计数，`truncated` 表示命中数超过返回条数。整簿跨表查找由前端逐表串行复用本原语渐进呈现（总上限 500，逐表传剩余配额；达上限且仍有未扫表时总数只是下界，界面按“至少”呈现）。搜索前先经观察句柄核对已接管来源版本，外部替换/删除/锁/权限以 `source_changed` / `missing` / `sharing_violation` / `access_denied` 透传，不把旧代次命中当当前结果。取消经 `request_id`：XLSX/XLSM/XLSB 流式扫描每 1024 格检查，冷表元数据加载与 XLS/ODS 密集解析（calamine 单次调用）无中途检查点，取消只能在调用返回后生效；搜索持有工作簿锁期间同文档其他操作排队。隐藏表判定以 calamine `sheets_metadata` 可见性为准（OOXML 元数据为回退），覆盖 XLSX/XLSM/XLSB/XLS/ODS。
    - `office.sheet_range` 接受可省略的布尔字段 `include_formulas`（默认 `true`，不接受 `null`）。传 `false` 返回相同的缓存值、样式、尺寸和合并信息，`formulas` 为空数组，且不启动或等待公式扫描。桌面 XLSX/XLSM 的视口走此路径；公式栏按选区另发带 `request_id` 的单格请求。取消或扫描失败均不落入公式缓存（失败显式返回错误并允许重试）；两条路径均不重算或写回公式。这条"失败即报错"的规则只适用于 XLSX/XLSM：XLSB/XLS/ODS 没有只取值的请求，公式读取失败（读取库不支持的公式记号、超出预算）时窗口照常返回值、`formulas` 为空，并在该工作表的缓存期内不再重扫。
    - `office.sheet_data_edge` 接受 `{ sheet_index, row, col, dr, dc }`（四方向单位步进），在已加载的稀疏工作表内存结构中跳过隐藏行列并按 Excel `Ctrl+方向键` 规则返回 `{ row, col }`，避免前端仅在 `64×24` 已加载块内截断。
    - `pdf.prefetch_pages` 接受 `{ page_indices, scale, rotation_deg?, lossless? }`（`rotation_deg` 默认 `0`，`lossless` 默认 `false`），经引擎共享 `WorkScheduler` 的 `WorkPriority::Prefetch` 队列派发（切走标签随 `Prefetch` 单层清理自动出队，存在高优可见页时让行；清理按任务提交时的优先级匹配，防饥饿老化只移动任务所在队列而不改变其归属，因此老化进 `Prefetch` 队列的 `Background` 哈希/索引不会被这次清理带走）；前台快滚临时低清占位（`RenderPriority::Low` 且 `scale <= 0.55`）仅单飞去重而不写入 64 MiB 高清渲染缓存。引擎共享 `WorkScheduler` 当前覆盖：文本视口/后台稀疏索引、文本洞察过滤、图片邻图预取、PDF 邻页预取与引擎后台 `BLAKE3` 哈希（`WorkPriority::FirstPaint` 与 `MemoryPressure::Moderate` 当前为预留分级；EPUB/Office 预取在前端轻量控频）。
    - `provider_invoke(viewer_kind, action, payload, request_id)`：透传至 `DocumentProvider::invoke_provider`，承载不绑定已打开文档的动作（如 `image.prefetch`）。
    - `explorer_snapshot_locate({snapshotId, name, prefix?, sortKey?, sortDesc?, filterQuery?, filterKind?, showHidden?})` 省略 `prefix` 时仍按完整名称定位。提供前缀时，只读当前快照的可见顺序，按字面前缀忽略大小写匹配，空前缀不命中。传入的排序与筛选参数仅作一致性校验，过期请求拒绝。若 `name` 是匹配项，从其后一项开始循环查找，否则从首项开始。返回原视图中的 `index`、`view_total`、`sort_state`，未命中时索引为空。前缀不改变排序、筛选或续扫条件。
    - `explorer_search_start({rootUri, query, filterKind?, showHidden?})`：与当前目录使用同一编译筛选器，缺省 `all` 和显示隐藏项；隐藏关闭时不进入隐藏目录。允许仅按类型查找，不允许无条件递归。更换范围、条件、关闭或撤权时取消原作业。`step` / `cancel` 按 `searchId` 操作。
    - 桌面壳以调用窗口和资源类型登记快照、递归搜索的所有者。后续读取、缩略图、续扫和释放只允许所属窗口操作，续扫成功原子替换旧编号。搜索结束移除登记，销毁窗口回收存活资源，关闭后才返回的资源直接释放。窗口身份来自 Tauri 上下文，视图内代次仍由各面板管理，IPC 字段不变。
    - `explorer-thumb/{snapshot_id}/{item_index}`：快照约束、复核文件属性、限长和并发归引擎。图片缩略图优先使用内嵌 EXIF，Provider 按像素与内存限额解码、输出长边 ≤256 px 的静态图片；失败回退图标，不建立文档会话，协议不承载文件路径。
    - **同目录图片顺序 `image.sibling_window`**：目录内全部受支持图片的顺序由引擎保存，调用方只持有其中一个窗口。输入 `sort`（`name` / `mtime_desc` / `size_desc`，缺省 `name`）、`locale`（BCP 47，只含字母、数字和 `-`，最长 64 字节，否则拒绝；缺省用内置回退）、`center`（可选，全序中的位置；超出末尾按末尾处理）、`radius`（每侧条数，上限 200）、`held`（可选，调用方持有的窗口 `{ version, start, count }`）与 `refresh`（缺省 `false`，为 `true` 时无条件重新扫描目录）。返回 `version`、窗口在全序中的 `start` 与 `count`、全序总数 `total`、当前图片的位置 `current`（仅按内容识别为图片、扩展名不受支持的文档为 `null`）、`unchanged`、`items`、`scan_truncated` 与 `collation`（`platform` / `fallback`）。
      - **次序**：`name` 按 `CollationService` 给出的排序键；`mtime_desc` / `size_desc` 按数值从大到小，没有该值的图片排最后，相同时按名称次序。排序器排不出某个文件名的键时，整个目录改用内置回退并标 `fallback`，不混用两种规则。
      - **窗口**：不带 `center` 时窗口跟随当前图片——以它为中心；但调用方持有同一顺序的窗口、且当前图片距窗口两端都不少于 `radius / 4`（位于全序首尾的一端不计）时保留该窗口。答案就是所持窗口时 `unchanged` 为 `true`、`items` 为空。`version` 标识一个顺序：换排序方式、换语言或目录内容变化都会得到新的 `version`。窗口内每个位置都有条目；数据源给不出 URI 的子项从列表中剔除后重新取窗。当前图片按打开它时的 URI 列出。
      - **目录变化**：每次请求比对目录修改时间；修改时间未变时，缓存有效期取 5 秒和扫描耗时的 20 倍中的较大值，到期后重新扫描。扫描结果相同时保留原列表及其 `version`。列表完整却不含当前图片时立即重新扫描。跳到的图片打不开、落到了后面一张时，桌面查看器带 `refresh: true` 取窗。
      - **边界**：单次扫描最多检查 200,000 个子项、保留 16 MiB 文件名，超出时 `scan_truncated` 为 `true`，当前图片仍按其位置列入。只缓存最近一个目录（至多 4 个顺序）；最后一个文档关闭或内存回收时释放。扫描与排序可取消，但请求开始后 250 ms 内的工作照常做完并保留（连续翻图时上一张图片的请求随文档关闭被取消，下一张图片马上要用同一份列表）；超过这一时限被取消的扫描作废，原有列表继续使用到下一次到期。
      - `image.list_siblings` 保留：返回按名称排序、以当前图片为中心的至多 2,000 项，由同一份列表供数。
    - `read_doc_asset(doc_id, sub_path, query, request_id)`：透传至 `AssetProvider::read_asset`，返回零拷贝 `AssetPayload { bytes: Arc<[u8]>, mime }`。
             - **文本源码复制**：`text/<doc_id>/md-source/<size>/<offset>/<length>` 只读当前文本会话的存储窗口，适用于所有文本格式（路由名沿用最初的 Markdown 用途）。`size` 为已知的解压后大小，`length` 为 1～262144 字节。返回 `application/octet-stream`（8 字节小端内容修订号 + 窗口字节；`no-store`）。超界、短读或修订变化不得作为成功复制。视图保存行、行或片段的字节起点和 UTF-16 字符偏移；复制时才读取并按当前编码解码。
      - **Markdown 资产路由**：`text/<doc_id>/md-html` 返回已清洗的 `text/html; charset=utf-8` 原始字节（已移除 JSON 动作 `text.render_markdown`），带 `?req=<id>` 时渲染可被 `request_cancel` 中止；本地图片经 `omniview-asset://localhost/md-img/<doc_id>/<path>?up=N` 读取，`up` 为上溯的目录层数（[ADR-004](adr/004-markdown-parent-directory-images.md)）；远程 `https://` 图片由桌面 CSP 禁止直连，仅经显式逐 `(doc_id, host)` 授权后通过桌面壳 `/remote-img?doc_id=...&url=...`（WinHTTP 无 Cookie/无 Referer、阻断私网 IP、限 16 MiB 栅格 MIME）代理加载并在关标签时撤销。渲染缓存、源码行号、安全清洗（[ADR-003](adr/003-markdown-raw-html-and-remote-images.md)）、数学公式与阅读器性能约定见 [`markdown-reader.md`](markdown-reader.md)。
      - **图片资产路由**：`image/<doc_id>/sibling-view?uri=<同目录图片 URI>` 供前端在后台预解码邻图：先校验目标与当前文档同目录且为受支持的图片，瓦片图返回长边 1600 的预览 PNG，其余返回 `raw` 字节。可选参数 `max_px=<正整数像素数>` 是调用方单张可接受的解码像素上限：邻图为非瓦片的静态位图且像素数超过该值时，改为返回长边不超过 1600、像素数不超过预算的预览。经 I1 补充批准，不透明 JPEG 照片采用 quality=90 JPEG，其余栅格（含透明图）保持 PNG；均应用 EXIF 方向并保留 ICC，以 Prefetch 优先级经重解码闸门生成，可取消，进入按 MIME/尺寸/资源身份区分的共享预览缓存。SVG、动图和引擎不解码的 AVIF 仍返回 `raw`；不带 `max_px` 时行为不变。其余子路径（`raw`、`preview`、`thumb`、`copy-image`、`sibling-thumb`、`tile/<z>/<x>/<y>`）不受影响。
      - **EPUB 章节路由**（[ADR-006](adr/006-epub-chapter-transport-and-iframe-isolation.md)）：`epub.read_chapter` 只返回章节元数据；正文与出版社 CSS 经 `omniview-epub://<doc_id>/<spine_href>?ov=body`（`text/html; charset=utf-8`）与 `?ov=css`（`text/css; charset=utf-8`）读取，路径必须是本书 spine 条目，带 `Cache-Control: no-store`；书内资源仍为 `omniview-epub://<doc_id>/<archive_path>`。桌面阅读器把每个显示中的章节文档放进独立的 `sandbox="allow-same-origin allow-modals"` iframe（无脚本，书专用 CSP），父页面同源操作其 DOM。
- **各端零复制映射方式**：
  - **桌面端 Tauri 壳 (`apps/desktop`)**：将核心命令 + `doc_invoke` 透传为 Tauri Commands；大位图、瓦片与内嵌资源严禁走 JSON Base64，强制通过 Tauri Custom Protocol（`omniview-asset://<viewer_kind>/<doc_id>/<sub_path>?...`、`omniview-epub://<doc_id>/<archive_path>[?ov=body|css]`）或原始字节流传输。
    - **前端状态订阅约定**（`store/appStore.ts`，Zustand）：组件只订阅自己显示的字段，禁止无选择器的 `useAppStore()`；外壳的标签列表用 `useAppStoreEq(s => s.tabs, sameShellTabs)`，只在 `doc_id` / `uri` / `viewer_kind` / `metadata` / `open_ms` 变化时更新，查看器保存阅读状态（`view_state`、`last_anchor`、`zoom_scale`）与后台哈希（`canonical_key`）不重绘外壳。写入值不变时 store 返回原状态（不通知订阅者）。现行工作区会话按打开的 URI 顺序、当前 URI 和固定 URI 集合的变化保存，另有关闭窗口及退出时的保存路径（见 [§3.3](#workspace-model)）。当前查看器由 memo 的 `ActiveViewerHost`（`key=doc_id`）承载：回调稳定，`tab` 取挂载时 store 中的最新对象，之后的保存不再传入——查看器只在挂载或切换文档时读取 `tab` 的保存状态。外壳插槽 Context 值记忆化；视口适配注册表的变化合并到微任务，仅当当前文档的适配能力或当前模式变化时外壳才重绘；命令面板关闭时不构建条目。回归测试 `__tests__/shellRenders.test.tsx` 用 React Profiler 统计外壳与查看器的渲染次数。
  - **未来原生壳（Apple SwiftUI / Android Compose / 其他系统）**：通过 `crates/omniview-ffi`（零三方依赖标准 C ABI，头文件 [`crates/omniview-ffi/include/omniview_ffi.h`](../crates/omniview-ffi/include/omniview_ffi.h)）直接调用同一套精简稳定核心接口（`omniview_engine_create` / `omniview_doc_open` / `omniview_doc_close` / `omniview_doc_invoke` / `omniview_provider_invoke` / `omniview_read_doc_asset` / `omniview_request_cancel`），所有入口强制空指针校验与 `catch_unwind`，直接接收 `OvBytes` 原始资产字节上屏，不经过 WebView，且不被桌面端 `apps/desktop` 链接。现状：共 11 个导出函数（另含 ABI 版本、内存释放与引擎销毁），尚未导出阅读状态、最近文件、书签、偏好、权益与插件命令，引擎创建复用桌面组装根 `create_desktop_engine`；接入原生壳前须补齐并经审批。

<a id="notes-empty-trash"></a>
**清空最近删除（`notes_empty_trash`，无参数，返回 `items_erased`、`files_removed`）**。同一写事务内抹除回收站内笔记本、分区、页面的标题，以及块正文、摘要、来源、连线标签和本机地址，墓碑行与 `deleted_at_hlc` 保留，离线设备重连后不会复活。已抹除的行以控制字符 `U+0001` 作标题标记，常规标题校验拒绝控制字符。列表、恢复和附件保护均跳过这些行。随后只删除仅由已抹除页面使用的受管文件；仍存在的页面用过的附件不删，包括其中已删除但可撤销的块。文件删除失败不回滚，下次清空时重试。链接的外部原件不受影响。发出 `NotesTreeChanged(trash_emptied)`。

<a id="notes-backlinks"></a>
**文件与笔记双向关联（[ADR-027](adr/027-file-and-notes-backlinks.md)）**。均不改表结构，不涉及回收站内容。

| 命令 | 约定 |
| :--- | :--- |
| `notes_list_references` | 按地址、`fileId`（含已合并的旧标识）或 `canonicalKey` 查找使用该文件的卡片，最多 200 条，按页面修改时间排序 |
| `notes_search_notebook` | `notebookId` 可空，空值搜索全部笔记本。命中含 `notebook_id`、`notebook_title` |
| `notes_check_sources` | 检查一页各来源，更新本机 `source_missing`，不改变块的 `updated_at`。有变化时发出 `NotesPageChanged`。仅当文件不存在且所在盘符或共享根可访问时标为缺失，其他情况保持原状 |
| `notes_relink_source` | 把同一来源的全部卡片或其中一张指向另一文件。内容与摘录时不同则不写入并返回 `content_differs`，`acceptDifferent` 为真时才更新。目标必须是存在的文件 |

<a id="editor-frame"></a>
#### 桌面编辑器正文传输与恢复（P2-49）

`CoreCommandMap` 描述逻辑 DTO。[Rust 帧适配器](../crates/omniview-engine/src/engine/editor_frame.rs)与[前端解码器](../apps/desktop/src/services/editorFrame.ts)按生成的 `EDITOR_FRAME` 传输。桌面前后端须配套升级。以下九个命令只接受 `InvokeBody::Raw`，成功返回 `ipc::Response`，失败返回原有结构化 `AppError`。保存、另存、写 WAL 和比较须由持有草稿的窗口发起。打开或恢复后窗口已销毁则释放会话。

帧为 ASCII `OVE1`、一个元数据段、零或多个正文段。每段先写 `u32` 小端字节长度，再写严格 UTF-8 字节。元数据为 JSON（≤256 KiB），请求从 DTO 移除 `initialText` / `content`，固定带一段正文（≤32 MiB，留出文件转 UTF-8 的空间）。响应元数据中被抽出的字段留空串，按下表顺序填回；响应整帧 ≤64 MiB。版本、长度、编码或段数异常均报错。文件与恢复正文的业务限额仍按原规则执行。

| 命令 | 请求正文段 | 响应正文段 |
| --- | --- | --- |
| `editor_open_file`、`editor_create_draft` | 打开、恢复时为空；新建时为初始文本 | `content` |
| `editor_save`、`editor_save_as` | 编辑正文 | 按 `conflict_diff` 行顺序取 `text`，无冲突时零段 |
| `editor_diff_with_disk` | 编辑正文 | 按 `rows` 顺序取 `text` |
| `editor_write_recovery` | 编辑正文 | 零段，元数据为 `null` |
| `editor_validate_config` | 编辑正文 | 按 `diagnostics` 顺序取 `message` |
| `editor_format_json`、`editor_render_markdown_preview` | 编辑正文 | 分别为 `formatted`、`html` |

`editor_list_recoveries` 仅返回最近 32 项摘要（`draft_id`、`title`、`updated_at_ms`、`preview`）。V1 WAL 写入时从首个非空行生成 `preview`，折叠空白，至多 64 个 Unicode 标量值（含截断时的 `…`）。旧 V1 缺该字段返回空串，列举时不从正文补算预览。列表不返回完整正文或地址。

`editor_create_draft` 指定 `recoveryDraftId` 时以该 V1 WAL 为准，一次读取并核对 ID、版本、长度和内容指纹，恢复地址、标题、编码、行尾与原冲突基线。旧 WAL 缺基线时不能用当前磁盘状态补齐覆盖许可。摘要不是完整性证明，读取失败不删除 WAL。恢复与丢弃同一 ID 互斥。`editor_discard_recovery`、`editor_close_draft` 仍用小 JSON。SQLite 不变，旧 V1 无需迁移。

**覆盖许可（P2-52）**：返回 `conflict` 时，会话记下本次展示的磁盘版本。其后 `forceOverwrite` 只替换这一版本，磁盘再次变化则重新返回 `conflict` 和新差异。当前文件尚未展示过冲突时，`forceOverwrite` 仍按原基线检查。另存到其他文件且未展示过冲突时，沿用系统对话框的覆盖确认。磁盘文件存在但读不出时返回 `reason: conflict_disk_unreadable`，不写入，也不返回空差异。

<a id="notes-export-result"></a>
**笔记导出结果（P2-45）**：`notes_export_ovnote` 与 `notes_export_markdown_dir` 返回的 `NotesExportResult` 必含 `missing_assets`，即笔记引用了、但既未写入导出也不是外部引用的附件数，同一附件只计一次。大于 0 时导出仍为成功，由界面提示。

**归档导入（P2-52）**：`notes_import_ovnote` 忽略归档内的全部文件地址，来源卡片保留名称与摘录并标为缺失，链接的音视频不建立附件，均由用户重新关联。这类卡片没有旧地址，不经 `notes_relink_source`，而是由画布直接写入所选文件的地址，只影响这一张卡片。打开页面会检查来源，因此不能由归档决定访问哪些位置。

<a id="canvas-delete-versions"></a>
#### 独立分支画布删除前置条件（P2-31）

`notes_save_page_patch` 的请求类型为 `NotesSavePagePatchArgs`。含删除操作的请求须提供 `expectedDeletes`，其中 `blocks` 与 `edges` 分别记录被删对象 ID 到读取时 `updated_at` 的映射。键集合须分别等于 `deleteBlockIds` 与 `deleteEdgeIds`，包含删除块时会级联删除的全部活动连线。同一 ID 在同种对象中只能删除一次，且不得同时更新。无删除操作可省略该字段。

引擎拒绝缺少版本的删除请求。存储在同一 SQLite 写事务中检查页面归属、存活状态、版本和关联边集合，再执行变更。针对画布视图的连线写入还需两个端点在该页存活。任一冲突都回滚整批变更，界面保留工作副本并显示保存失败。仅在成功后发送页面变更通知。版本由现有列提供，时钟精度相同的并发变更也递增版本。

### 3.2 桌面壳平台命令：窗口、托盘与截图（ADR-002）

下列能力只在桌面壳 `apps/desktop/src-tauri` 内实现。它们是平台能力，不涉及文档、VFS 与存储，因此不经过 `omniview-engine`，也不进入 `omniview-ffi`；其中的偏好读写复用 3.1 节的 `prefs_get` / `prefs_set`。壳层不含自然语言文本，位图一律以原始字节传输。决策依据见 [ADR-002](adr/002-snapshot-studio-and-tray-residency.md)。

| 类别 | 命令 | 约定 |
| :--- | :--- | :--- |
| 窗口 | `window_minimize()` / `window_toggle_maximize()` | 无边框主窗口的标题栏按钮 |
| 主窗口置顶 | `window_set_always_on_top({ enabled: boolean }) → boolean` | 成功返回已应用的状态；仅当前主窗口会话有效，隐藏到托盘前解除置顶 |
| 窗口 | `window_hide_to_tray() -> bool` | 把主窗口隐藏到托盘。没有托盘时返回 `false`，调用方须改为真正关闭 |
| 窗口 | `window_close()` | 真正退出：清理临时目录、注销全局热键、销毁截图遮罩、关闭全部贴图、关闭主窗口 |
| 托盘 | `tray_set_labels({ tooltip, open, snapshot, quit })` / `tray_destroy()` | 开启托盘驻留后按需创建/更新托盘图标文案；关闭驻留时调用 `tray_destroy` 销毁图标 |
| 文件入口 | `pick_file_uri()` / `pick_file_uris()` / `take_launch_file_uri()` / `open_external_url(url)` / `reveal_in_file_manager(uri)` / `open_with_default_app(uri)` | 原生选择器与启动参数一律转成 `ResourceUri` 返回；外部链接仅放行 `http`/`https`/`mailto`；“用默认程序打开”拒绝可执行文件 |
| 目录监听 | `explorer_watch_directory({watchId, uri}) -> bool` / `explorer_unwatch_directory({watchId})` | 监听调用窗口正在显示的文件夹（单层，仅本地固定磁盘，每窗口至多 8 个）。`false` 表示不可监听，由前端定时复核。窗口销毁或退出时全部释放 |
| 粘贴路径 | `explorer_pasted_location() -> string \| null` | 壳内读取剪贴板首行，绝对且存在的系统路径转为规范 URI（目录带末尾 `/`）；其余返回 `null`，裸路径不出壳 |
| 启动/代理 | `take_launch_file_uris()` / `remote_image_allow_host` / `remote_image_revoke_doc` | 冷启动消费全部多选参数 URI；Markdown 远程图按 `(doc_id, host)` 登记/撤销白名单（走 `/remote-img` WinHTTP 代理） |
| 截图 | `trigger_system_snapshot()` | 冻结桌面并打开遮罩窗口 `snapshot-overlay`，遮罩铺满被冻结的区域 |
| 截图 | `take_pending_screen_snapshot() -> bytes` | 取走待处理的冻结帧（格式见下），取后即释放 |
| 截图 | `show_snapshot_overlay()` / `close_snapshot_overlay()` | 前端画好冻结帧后再显示遮罩；关闭时释放像素缓冲 |
| 截图 | `snapshot_nudge_cursor(dx, dy)` | 把鼠标指针移动若干像素（W A S D 微移），只在遮罩打开时有效，指针不会离开冻结区域 |
| 截图 | `snapshot_hotkey_status()` / `snapshot_set_hotkey(shortcut)` | 返回 `{ shortcut, enabled, registered, conflict, supported }` |
| 截图 | `copy_snapshot_to_clipboard(bytes)` / `save_snapshot_png(bytes) -> bool` | 请求体为原始字节（位图为 `[u32 宽][u32 高][RGBA]`）；保存被取消时返回 `false`。保存对话框的默认文件名是 `OmniView_年月日_时分秒.png`（本地时间），不含需要翻译的词 |
| 截图 | `pin_snapshot(bytes)` | 把一张图贴到屏幕上。请求体是位图 `[u32 宽][u32 高][RGBA]`，后接 UTF-8 JSON `{ "x", "y", "labels" }`（见下）。不改动剪贴板 |
| 滚动截图 | `snapshot_scroll_start({ rect, controls }) -> ScrollProgress` | 遮罩窗口准备选区；矩形为桌面物理像素 `[左,上,右,下)`。`controls` 仅在工具栏与选区重叠时传入，否则传 `null`。初始暂停，尚未截取。 |
| 滚动截图 | `snapshot_scroll_notice({ rect })` / `snapshot_scroll_run({ running }) -> ScrollProgress` | 暂停时在开洞处保留提示条；`null` 清除。开始或继续会先清除提示条；暂停时保留已拼长图。 |
| 滚动截图 | `snapshot_scroll_preview({ maxWidth, maxHeight }) -> bytes` | 仅传缩略图 `[u32 宽][u32 高][RGBA]`，首帧前返回空字节。缩略图不放大，上限 1024×4096。 |
| 滚动截图 | `snapshot_scroll_finish({ action }) -> bool` | `copy` 写入系统剪贴板，`save` 在 Rust 侧编码 PNG，`cancel` 丢弃。取消保存返回 `false` 并保留暂停的会话。关闭遮罩或退出时停止工作线程并恢复窗口区域。 |

**滚动会话**：提示约 2 秒后才开始取帧。指针在选区内时约每 850 ms 滚动一格；两次发送后均未检测到位移则自动停下，可继续。对权限更高的目标窗口提示手动滚动。行指纹按八个列带匹配，固定页眉页脚只保留一次；无重叠时不能还原未见过的行。长图上限 4,000 万像素和 32,768 行，先到者为准。全尺寸像素不经过 WebView。

**贴到屏幕**：贴图是壳层创建的原生分层窗口（置顶、不进任务栏、出现时不抢焦点），不占 WebView；外观与缩放规则在无头 crate `omniview-snapshot` 内（`pin`、`scale`）。

```json
{
  "x": 2401,
  "y": 821,
  "labels": { "copy": "复制", "saveAs": "另存为...", "close": "关闭", "closeAll": "关闭全部", "restoreSize": "恢复原始尺寸" }
}
```

- `x`、`y` 是图像左上角像素落在桌面上的位置（物理像素），即选区在桌面上的位置：图像与被截取的内容完全重合，窗口比图像每边多出 6 像素的柔光边框。
- `labels` 是贴图右键菜单 5 项的文字，由前端按当前语言给出；壳层不读词典。
- 贴图上的操作全部在壳层处理：拖动移动；拖拽边缘/四角等比缩放，以及滚轮每格把图像高度加减 40 像素并等比缩放（任一边不小于 40，高度不超过原图 5 倍、总像素不超过 1,600 万）；双击贴图关闭；有焦点时按 Esc 关闭；右键菜单的复制（原图进剪贴板）、另存为（PNG，默认文件名规则同上）、关闭、关闭全部、恢复原始尺寸。
- 主窗口隐藏到托盘不影响贴图；程序退出时全部关闭。

**冻结帧**：`[u32 宽][u32 高][RGBA 行，自上而下][元信息 JSON（UTF-8）]`，整数为小端。编解码在无头 crate `omniview-snapshot` 内。

- **范围**：默认是整个虚拟桌面（所有显示器的外接矩形）。超过预算（任一边 16,384 像素，或总计 2,000 万像素）时只冻结光标所在的显示器。
- **元信息**：坐标一律是桌面物理像素，矩形写作 `[左, 上, 右, 下]`，右和下不含。

```json
{
  "origin": [0, 0],
  "monitors": [{ "rect": [0, 0, 1920, 1080], "scale": 1.5, "primary": true }],
  "cursor": [812, 430],
  "windows": [{ "r": [100, 80, 900, 640], "c": [{ "r": [120, 140, 880, 620] }] }]
}
```

| 字段 | 含义 |
| :--- | :--- |
| `origin` | 冻结帧左上角像素的桌面坐标；主屏左侧或上方有显示器时为负 |
| `monitors` | 帧内的显示器；`scale` 是显示缩放（150% 为 `1.5`） |
| `cursor` | 冻结时的指针位置 |
| `windows` | 冻结时可见的顶层窗口，按前后顺序，最前的在先。`r` 是窗口矩形（顶层窗口取可见边框），`c` 是它的子窗口，同样按前后顺序，没有时省略。每个矩形都已裁到父矩形之内 |

前端把这些坐标减去 `origin` 换算成帧内像素，窗口识别的命中判断在前端做。

| 事件 | 方向 | 含义 |
| :--- | :--- | :--- |
| `omniview://close-requested` | 壳 → 主窗口 | 系统要求关闭主窗口（Alt+F4、任务栏）。由前端决定隐藏到托盘还是退出 |
| `omniview://quit-requested` | 壳 → 全部工作区窗口 | 托盘“退出”，或多窗口时的「文件 → 退出」。前端保存阅读状态后用 `window_report_quit_ready` 答复，全部同意才退出；2 秒内未完成且无窗口请求延后则壳层直接退出。已同意的窗口暂停输入，直到退出或取消 |
| `omniview://quit-cancelled` | 壳 → 全部工作区窗口 | 任一窗口取消了协同退出。各窗口恢复输入，此前为退出选择「不保存」的内容重新标为未保存 |
| `omniview://directory-changed` | 壳 → 登记监听的窗口 | 载荷为 `watchId`。连续改动合并约 400 ms，仅提示有变化，内容由前端重新读取快照取得 |
| `omniview://screen-snapshot-ready` | 壳 → 遮罩窗口 | 新的冻结帧已就绪，载荷为递增序号 |
| `omniview://snapshot-scroll-progress` | 壳 → 遮罩窗口 | `ScrollProgress = {state, manual, width, height, revision}`；`state` 为 `paused / running / at_end / full`，`revision` 在一次会话内递增。 |

| 偏好键 | 类型与默认值 | 含义 |
| :--- | :--- | :--- |
| `snapshot_global_hotkey` | 字符串，默认 `Alt+Shift+S` | 全局截图热键，如 `Ctrl+Alt+A`；`off` 表示关闭 |
| `close_to_tray` | 布尔，默认 `true` | 点关闭按钮时隐藏到托盘，而不是退出 |
| `snapshot_tool_settings` | 对象，结构见下 | 各标注工具上次使用的设置，跨截图会话保留 |

`snapshot_tool_settings` 由前端读写，壳层不解析：

```json
{
  "rect": { "color": "#EB4025", "width": 4 },
  "ellipse": { "color": "#EB4025", "width": 4 },
  "arrow": { "color": "#EB4025", "width": 4, "style": "arrow" },
  "pen": { "color": "#EB4025", "width": 4 },
  "mosaic": { "mode": "box", "block": 16 },
  "text": { "color": "#EB4025", "fontPt": 16, "fill": false },
  "highlight": { "shape": "rect", "dim": 0.5 },
  "watermark": { "text": "", "color": "#EB4025", "opacity": 0.5 }
}
```

- `color` 只能取 7 种预设色之一，`width` 是 1～24 的整数（图像像素），`style` 取 `line`、`wave`、`arrow`、`bold`，`fontPt` 取 8、12、16、24、36、48、60、72。
- 马赛克：`mode` 取 `box`（框选）或 `smear`（涂抹），`block` 是像素块的边长，6～36 的整数（图像像素）。
- 高亮：`shape` 取 `rect` 或 `ellipse`；`dim` 是高亮区域以外压暗的程度。水印：`text` 是一行文字，最多 16 个字符，空字符串表示没有水印；`opacity` 是文字的不透明度。`dim` 与 `opacity` 都在 0～1 之间，步长 0.01。
- 读取时逐项校验：缺失、类型不符或越界的项各自回到默认值，其余项照常生效。后续切片给这个对象加新工具的字段时，旧版本写入的值仍然可读。
- 上次选中的工具不保存，每次截图开始时没有工具处于选中状态。水印不会自动出现：选中水印工具且 `text` 非空时才铺上。

后续截图切片新增的命令、事件与偏好键，在各切片交付时补入本节。

<a id="identity-contract"></a>
### 打开身份确认（§3.1 通用命令，WS-08）

`DocOpenResponse.identity_verified` 仅在本次打开已同步确认响应中的内容身份时为真。快速指纹命中时可能沿用非空旧 `canonical_key`，仍需本次完整校验。每个 `doc_id` 至多一次最终确认；引擎在发送 `HashComputed` 之前将有效 `file_id` 和本次确认的 `canonical_key` 一起发布到活会话。`doc_get_identity({docId})` 仅读该快照，返回 `{doc_id, file_id, canonical_key}`，未确认返回 `null`，已关闭或不存在的会话报错。查询不读文件、不查历史、不使用关闭后的保存兜底。

工作区先订阅，再对新接管的未确认活会话异步核对一次。事件与查询共用从未确认到已确认的单向提交，丢弃空结果、重复、已关闭、休眠及换绑后的旧结果。仅有效文件 ID 变化时刷新书签，异步列表提交时复核绑定、身份修订与请求顺序。身份确认不移动当前视图、不写阅读进度，也不证明资源在打开后没有变化。

<a id="history-contract"></a>
### 历史写入与清空（§3.1 通用命令，WS-07）

| 命令 | 传输与结果 |
| --- | --- |
| `history_get()` | 返回 `HistoryState { record_recent_files, restore_session, recent_epoch, restore_epoch, workspace_seq }`。开关持久化，计数属于当前引擎，两个代次从 1、序号从 0 开始。 |
| `history_apply({expectedRecentEpoch, expectedRestoreEpoch, change})` | `change.kind` 为 `clear_all`、`set_recording` 或 `set_restore`，后两者必带 `enabled`。两个期望代次必须匹配；事务成功返回新的 `HistoryState`，失败不发布代次。 |
| `doc_open({uri, history: {recentEpoch, restoreEpoch?}})` | IPC 必带发起时的凭据，只有启动恢复带 `restoreEpoch`。旧手动打开仍可查看，但不能写最近；恢复已失效则拒绝接管。Rust 和 C ABI 的普通打开保持入口签名，在解析前取最近代次。 |
| `workspace_save({restoreEpoch, seq, snapshot})` | 复用本机 `workspace_session` JSON；仅代次相同、启用恢复且序号更大时提交并返回 true，过期或关闭返回 false。序号在发起时分配；计数均限 JS 安全整数。 |

`doc_clear_recent` 仍只清最近并推进最近代次。`prefs_get` 可读上述本机偏好，`prefs_set` 禁止直接写 `record_recent_files`、`restore_session`、`workspace_session`。清空与写入在同一引擎串行提交；文件读取、解析和哈希在锁外。地址绑定与内容身份分开，哈希分拆需核对打开归属和现存绑定，不得按 URI 补偿删除。该机制与 WS-06 阅读顺序无关，不新增迁移。

**文件名随最近记录（EXP-64）**：`files.display_name` 只在该文件仍有 `device_file_bindings` 时保存，否则为空串。关闭记录、清空、单条移除、内容替换解绑及归并在同一事务内维持该规则，启动时清扫旧数据；书签与阅读进度不受影响。桌面壳无法读取已有 `device.id` 时使用临时标识，不覆盖原文件，并以 `history_stop()` 关闭本次运行的记录与恢复。

<a id="workspace-model"></a>
### 3.3 桌面工作区与文档会话（ADR-008）

**历史边界（WS-07）**：见[历史命令](#history-contract)。清空同时失效两类写入，不改开关或关闭已接管文档；关闭记录只清最近及关闭栈，关闭恢复只清快照、撤销未接管恢复。重新启用不恢复旧请求的写入权。清理期间的新操作等待清理结果，旧恢复在接管前复核并回收失效会话。清空后的相同现场不会因退出或滚动重存。响应不明先重新核对状态与最近列表，不能盲目重放清空。

**现行契约**（`38674c5`）：桌面 `AppState` 持有共享引擎。一个主工作区通过 `activeDocId` 选择一个主要查看器；PDF、EPUB 的文档内对照由查看器自行管理。`doc_set_active` 只报告一个活动会话或空值。`doc_close` 按整个会话取消任务并清理会话资源，不能用它单独撤销一个视图的工作。请求编号与关闭语义见 [§3.1](#engine-dispatch)，主窗口退出及托盘见 §3.2。

本机 `workspace_session` 保存 `open_uris`（有序 `ResourceUri` 列表）、`active_uri`（当前栏的 URI，可空）、可选 `pinned_uris` 和可选 `directory_tabs`。启动优先打开显式传入的目标。仅前台文件需要立即打开，其余文件按需唤醒。

- P2-66 的 `directory_tabs` 每项只含 `uri`（规范目录地址）、`index`（混合页签中的零基位置）和 `pinned`（布尔值）。旧记录缺省为空。目录不占文档 ID，不保存目录内容、授权、筛选或锁根状态。
- `open_uris` 中的 `note://` 由画布重建，`draft://` 仅引用未另存的编辑器恢复日志。退出时只对成功写入且版本仍匹配的草稿免除确认。重启时由编辑器校验日志，有内容才打开，仍标为未保存。缺失或损坏不创建空稿。工作区不接收正文。
- `restore_session` 和 `record_recent_files` 分别控制启动恢复与最近记录。清历史不会关闭现有标签或删除草稿日志。编辑器独立开启 `preserveDraftsOnExit` 时，还会保留和恢复其他未保存编辑，不受页签恢复开关限制。

文件默认进度来自 §4.2 的 `reading_states`，主键为 `(file_id, device_id)`。普通重开优先本设备，其他设备只在本机无记录时作回退；设备间不比较动作序号。工作区内的各自现场不随文件身份归并。

**目标约束（Accepted）**：见 [ADR-008 工作区与文档会话](adr/008-workspace-and-document-session-model.md)。下列约束用于评审后续变更，尚未替换上述运行时契约。

| 边界 | 目标约束 |
| --- | --- |
| 桌面工作区 | `window_id → pane_id → view_id` 表达窗口、独立标签组和阅读视图。工具栏随组，状态栏随本窗活动视图。固定保护与阅读现场按视图区分，换绑或重挂载不改变标签身份。 |
| 跨窗协调 | 桌面 Rust 协调者唯一管理跨窗归属、临时及正式使用权、请求编号和快照提交。调用窗口和归属须核实，提交时拒绝旧代次；重试沿用逻辑操作标识，结果未知先核对。无头核心不接收 UI 身份或布局。 |
| 会话与资源 | 视图绑定可替换的 `doc_id`，独立于 `ResourceUri` 和 `file_id` / `canonical_key`。普通打开按规范 URI 去重，显式副本独立。候选不得抢占或污染正式绑定和历史。各能力默认隔离，版本、配置、权限和并发隔离均确认后才可复用；撤销后阻止相关缓存和迟到结果交付。 |
| 最终关闭 | 最后一个使用者（含临时持有者）离开才发起最终关闭。引擎停止准入、移除会话并取消任务；在途强引用释放后才析构。独立核对逻辑关闭和资源回收，未完成清理可追踪、可幂等重试。 |
| 调度与事件 | 焦点、可见集合和会话存活分别判断，资源预算按应用汇总。跨窗口非零请求编号在引擎内唯一。私有结果只交付有效发起者；新绑定能补取漏收的身份等状态，迟到响应不能覆盖新状态。 |
| 保存与恢复 | 最近有效主动操作决定文件默认进度。引擎与存储仲裁已写和待写现场，归并方向不能改变结果。版本化快照分别恢复视图，不保存运行时句柄或授权；清空后旧写入不能回填。 |

WS-01 只记录设计。可见集合、跨窗通信、编号分配、新快照序列化和容量均未定义新接口；涉及 IPC 时须先修订本契约并按 ADR-005 生成和校验类型。设计推演见 [ADR-008 §9](adr/008-workspace-and-document-session-model.md#scenarios)，设计验收见[总表记录](phase1-roadmap.md#ws-01-review)，后续实施见[工作区任务](phase1-roadmap.md#shell)。

<a id="resource-status"></a>
### 3.4 统一资源状态与内容版本（ADR-009）

**契约（Accepted）**，详见 [ADR-009](adr/009-resource-status-and-content-version.md)。`doc_get_resource_status` 已注册并实现；FILE-01 于 2026-12-19 验收核查未通过后完成最小修复，待复验与 Windows 实机确认，未验收。

无头引擎提供通用只读命令 `doc_get_resource_status(doc_id, request_id) → Result<ResourceStatus, AppError>`。只接受调用方有权访问的活动会话和引擎内唯一的非零请求号，适用 [§3.1](#engine-dispatch) 的取消规则。不得接受 URI、路径或客户端提供的基线。前端按请求上下文关联响应；授权在准入与交付时均须有效。

| 目标响应字段 | 语义及约束 |
| --- | --- |
| `doc_id`、`content_generation` | 本次比较所针对的已接管会话和内容代次，合起来标识基线。查询本身不推进代次。不能用来证明外部文件仍未变化。 |
| `availability` | 本次来源元数据的可用性。`Available` 观察成功，`Missing` 明确不存在，`AccessDenied` 明确拒绝，`TemporarilyUnavailable` 已知暂时不可用，`Unsupported` 来源不支持该检查，`Unknown` 原因未明。 |
| `read_access` | 正文访问证据，使用同组状态值。未探测为 `Unknown`，不能从元数据成功推导可读，也不为填充此字段额外读取正文。 |
| `size_bytes`、`modified_at`、`created_at` | 本次观测来源的字节数和 UTC Unix 时间（毫秒），未知为 `null`，零长度为 0。内部保留来源时间精度，不用展示值比较版本。数值须能按 §3.1 安全传输，超出安全整数的可选值留空，不截断或舍入为精确字节数。 |
| `capabilities` | 声明来源是否支持实时状态、固定快照、有界采样、对象身份、可靠内容版本。描述支持的能力，不代表本次已取得相应证据。 |
| `change` | 相对基线的结论：`NoChangeObserved`、`Modified`、`Replaced`、`MetadataChanged` 或 `Indeterminate`。证据优先级见 [ADR-009 §3](adr/009-resource-status-and-content-version.md#comparison)。 |
| `continuity_verified` | 仅当有可靠证据证明本次观察与基线对应相同内容、未发生已知对象替换时为真。弱证据一致、来源不可查、采样漂移均为假。即使为真，也须在复用时核对实际读取对象、配置和授权。 |

对象身份 `object_identity` 与来源版本 `source_revision` 为引擎内部可选证据，仅在来源承诺的范围内比较。`file_id`、`canonical_key` 仍按现有身份流程维护。响应不暴露原生句柄、底层对象标识、路径、正文、凭证或原始系统错误。固定快照本身为唯一来源时报告该快照；gzip 等派生视图查询原件。

**失败与隔离**：来源探测失败仍可返回结构化观察，缺少可比证据时变化为 `Indeterminate`；cached-only 大小/时间不冒充实时观察，对外为 `null`。无效会话、调用未授权、取消、过载和超时走现有操作错误或取消通道，不伪造文件状态。引擎按文档、内容代次与权限/校验策略合并兼容检查，逐请求取消；关闭登记与会话查找原子化，交付时拒绝旧观察序号与失效结果。桌面壳按文档归属授权（拥有文档的副窗可查），状态查询、`doc_invoke`、`provider_invoke` 的非零请求号与 `request_cancel` 均限调用窗口的请求号分段。查询不改阅读基线、历史、授权或缓存归属，也不自行触发重载。Windows 本地 VFS 优先使用宿主探针，缺少身份时可直接从已打开的文件句柄取得卷与文件标识。打开期间可比的实时证据冲突时拒绝发布会话，缺失证据不推断为冲突。打开基线仅在打开前、指纹读取器、打开后三方观察强绑定（同对象身份或同字节证明版本）时稳定；弱证据不授权连续读取，独立快照仍可读。

DTO 已按 [ADR-005](adr/005-rust-owned-ipc-contracts.md) 从 Rust 生成客户端类型。常规查询不读正文，按需快速采样上限 128 KiB，不同步扫描整份大文件。完整哈希分类（以已绑定完整摘要判定中段改写）延期：查询不得发起全量哈希、观察不携带当前完整摘要，现行保守返回 `Indeterminate`。

**连续读取（FILE-04，修复待 Windows 实机复验）**：已接管的独立快照与已缓存内容可继续显示；仍依赖活来源的未缓存读取必须核对实际打开对象与基线强绑定，弱证据 fail-closed。受阻理由统一为 `source_changed`、`missing`、`sharing_violation`、`access_denied`；资产协议以 409 + `X-Omniview-Error-Reason` 保留该理由，其他错误仍为不透明 404。同大小同 mtime 原地改写、换入又换回不可由现有身份/时间证据排除，弱证据活来源可能无法连续深滚；这些是明确支持范围与残差，不以弱证据放行。

---

## 4. 本地 SQLite 数据底座与四阶段 Schema 演进 (`omniview-storage`)

### 4.1 连接初始化与迁移铁律

- 存储位置：由各端外壳通过 `PlatformHost::app_data_dir_uri()` 注入（Windows 桌面壳映射至 `%LOCALAPPDATA%\OmniView\`，Apple/Android 壳映射至各自沙箱目录），内部存放 `omniview.db`。
- 存储端口解耦与 WAL 读写分离连接池（Wave C）：
  - `omniview-core::StoragePort` 定义六边形存储端口，`omniview-engine` 仅依赖 `Arc<dyn StoragePort>`（支持内存测试替身注入）。
  - `omniview-storage::StorageRepo` 采用 **1 写连接 + N 只读连接池（默认 2 条，`SQLITE_OPEN_READ_ONLY` + 强制断言 `PRAGMA query_only = ON`）**，确保并发只读查询（最近文件、书签、阅读状态、未来 FTS5/向量查询）不与写事务互锁。
- **每次建连**必须执行并断言以下 Pragma：
  ```sql
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA synchronous = NORMAL;
  PRAGMA busy_timeout = 5000;
  ```
- 迁移文件存放于 `crates/omniview-storage/migrations/VNNN__<name>.sql`（三位顺序编号），在 [db.rs](../crates/omniview-storage/src/db.rs) 的 `MIGRATIONS` 与 `LATEST_SCHEMA_VERSION` 中登记。v0.4.0 支持至 V006，v0.5.0 支持至 V008。已有库先校验并以 `VACUUM INTO` 备份，待执行迁移和版本登记同事务提交，旧程序拒开更高版本。数据库备份不含外部附件、设备标识与恢复日志。
- [V007](../crates/omniview-storage/migrations/V007__notes_canvas.sql) 新增笔记本、分区、页面、视口、块、边、附件、块附件关系、来源引用和块本机状态。`canvas_block_refs` 保存来源与锚点，受管文件在 `notes_assets/`。[V008](../crates/omniview-storage/migrations/V008__notes_sync_hygiene.sql) 补关系墓碑、引用设备、边索引和 `canvas_local_uri_bindings`，回填已有附件和来源的本机 URI。未修改 V001～V006 的业务表结构。
- 迁移器以 `schema_migrations` 中的 `MAX(version)` 判断进度，所有待执行迁移在同一个 `IMMEDIATE` 事务内执行；升级已有数据库前先做完整性检查并 `VACUUM INTO` 备份；遇到比当前构建更新的库版本拒绝打开。
- **只增不改**：已发布的迁移文件**严禁修改或复用编号**。迁移器只执行编号大于库内 `MAX(version)` 的文件，也不校验已执行文件的内容，改写旧文件不会作用于已升级的用户库，只会让新装与升级用户的表结构分叉。新表或新列一律新增下一个编号的迁移。CI 中 `tests/scripts/check_architecture.py` 校验迁移文件命名与连续编号、`MIGRATIONS` 逐一登记且版本号与文件名一致、`LATEST_SCHEMA_VERSION` 等于最新编号；已执行文件的内容是否被改动目前不做校验。

### 4.2 Phase 1 核心表结构（V001～V006 合并后的当前结构，已面向跨端同步解耦）

V004 的 `reading_epochs` 为设备本地分配器。普通写入与哈希归并在事务内解析存活身份，按同设备 `(write_epoch, action_seq)` 字典序整行取胜；旧值不覆盖、同序同值幂等、同序异值报冲突。未分配的代次不能提交。时间戳不参与新进度仲裁。存量行保留为 `(0,0)`，不推断用户动作或清库。

V005 支持内容变化后沿用书签（ADR-022）：地址解绑、换绑与沿用在同一事务内完成，旧身份的记录不动。沿用的阅读位置以 `(0,0)` 写入，归并时让位于该内容自己的位置；已有自己的书签或位置时，对应一类不沿用。实际前一版本（`review_basis_file_id`，非原始书签来源）已有全文哈希且恰为新内容的前缀时，视为末尾追加，取消旧长度以内字节书签的待核对标记；依据未知或不唯一时保留待核对：1 MiB 以内在打开事务中比对，更大的文件由后台全文哈希在同一次读取中比对，完成后发 `BookmarksChanged`。

```sql
CREATE TABLE IF NOT EXISTS schema_migrations (
    version     INTEGER PRIMARY KEY,
    applied_at  INTEGER NOT NULL
);

-- 全局内容身份（两阶段指纹：打开瞬间写 fast_fingerprint 秒开，后台/同步时补齐 canonical_key 与 blake3_hash）
CREATE TABLE IF NOT EXISTS files (
    id               TEXT PRIMARY KEY,          -- UUID v7
    fast_fingerprint TEXT,                      -- 头64KB + 尾64KB + size 摘要（< 1ms 秒开用）
    canonical_key    TEXT UNIQUE,               -- 'blake3:<hex>' 或规范化 'https://...'（异步补齐后可同步）
    blake3_hash      TEXT,
    file_size        INTEGER,
    mime_or_ext      TEXT NOT NULL,
    display_name     TEXT NOT NULL,
    hlc_ts           TEXT NOT NULL,             -- 混合逻辑时钟 '<wall_ms>-<counter>-<device_id>'
    deleted_at_hlc   TEXT,                      -- 软删除墓碑，禁止物理 DELETE
    created_at       INTEGER NOT NULL,
    updated_at       INTEGER NOT NULL,
    merged_into_file_id TEXT                    -- V003 新增：身份合并后墓碑指向存活的 file_id
);
CREATE INDEX IF NOT EXISTS idx_files_fast_fp ON files(fast_fingerprint);
CREATE INDEX IF NOT EXISTS idx_files_hash ON files(blake3_hash);
CREATE INDEX IF NOT EXISTS idx_files_orphan_cleanup ON files(deleted_at_hlc, canonical_key, updated_at); -- V003

-- 设备本地 URI 绑定表（仅留存本机，不同步至其他设备）
CREATE TABLE IF NOT EXISTS device_file_bindings (
    device_id       TEXT NOT NULL,
    file_id         TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
    uri_scheme      TEXT NOT NULL,             -- 'file' | 'disk' | 'content' | 'https' | 'archive'
    local_uri       TEXT NOT NULL,             -- 规范化 ResourceUri，严禁裸 OS 路径
    last_seen_at    INTEGER NOT NULL,
    PRIMARY KEY (device_id, file_id)
);
CREATE INDEX IF NOT EXISTS idx_bindings_uri ON device_file_bindings(device_id, local_uri);
CREATE INDEX IF NOT EXISTS idx_bindings_scheme ON device_file_bindings(uri_scheme);

CREATE TABLE IF NOT EXISTS reading_epochs (
    device_id TEXT PRIMARY KEY NOT NULL,
    write_epoch INTEGER NOT NULL CHECK (write_epoch BETWEEN 1 AND 9007199254740991)
);

-- 阅读进度与视图状态按 (file_id, device_id) 记录：既保留本机完整现场，又支持“接力自 Windows/iPad”
CREATE TABLE IF NOT EXISTS reading_states (
    file_id          TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
    device_id        TEXT NOT NULL,
    anchor_json      TEXT NOT NULL,             -- 序列化 AnchorCoordinate（图像类等无锚点格式可为空串）
    zoom_scale       REAL DEFAULT 1.0,
    view_state_json  TEXT,                      -- V002__reading_view_state.sql 新增：完整阅读/排障视图快照 JSON
    hlc_ts           TEXT NOT NULL,
    last_opened_at   INTEGER NOT NULL,
    write_epoch      INTEGER NOT NULL DEFAULT 0 CHECK (write_epoch BETWEEN 0 AND 9007199254740991),
    action_seq       INTEGER NOT NULL DEFAULT 0 CHECK (action_seq BETWEEN 0 AND 9007199254740991),
    PRIMARY KEY (file_id, device_id)
);

CREATE TABLE IF NOT EXISTS bookmarks (
    id              TEXT PRIMARY KEY,
    file_id         TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
    device_id       TEXT NOT NULL,
    title           TEXT NOT NULL,
    anchor_json     TEXT NOT NULL,
    hlc_ts          TEXT NOT NULL,
    deleted_at_hlc  TEXT,
    created_at      INTEGER NOT NULL,
    carried_from    TEXT,                      -- V005：沿用自哪枚原始书签，连续变化仍指向最初一枚
    needs_review    INTEGER NOT NULL DEFAULT 0, -- V005：0 可信；1 待核对；2 仅因最近一次变化而待核对
    review_basis_file_id TEXT                 -- V006：待核对时为实际前一版本内容身份；可信时为已确认内容；未知为 NULL 且不得自动取消待核对
        CHECK (needs_review BETWEEN 0 AND 2)
);
CREATE INDEX IF NOT EXISTS idx_bookmarks_file_live ON bookmarks(file_id, deleted_at_hlc, created_at, id); -- V003
CREATE UNIQUE INDEX idx_bookmarks_carried ON bookmarks(file_id, carried_from) WHERE carried_from IS NOT NULL; -- V005

-- V003 重建：主键改为 (scope, device_id, key)，同一键的本机值与全局同步值可并存；
-- 旧表按非破坏性迁移规则保留为 preferences_legacy_v002（不 DROP）
CREATE TABLE preferences (
    key             TEXT NOT NULL,
    scope           TEXT NOT NULL CHECK (scope IN ('device_local', 'global_sync')),
    device_id       TEXT NOT NULL,
    value_json      TEXT NOT NULL,
    hlc_ts          TEXT NOT NULL,
    updated_at      INTEGER NOT NULL,
    PRIMARY KEY (scope, device_id, key)
);
```

### 4.3 Phase 3 & Phase 4 演进预留表（不提前建表，仅锁定关联语义）

`V004` 已被 `reading_order` 占用，以下演进预留不占用编号；实际编号以实施时的下一个空号为准。

- **Phase 3（预留 `tags_notes_fts_sync`）**：
  - `tags(id, name, color, hlc_ts, deleted_at_hlc)`、`file_tags(file_id, tag_id, hlc_ts, deleted_at_hlc)`
  - `annotations(id, file_id, device_id, anchor_json, quote_text, note_markdown, hlc_ts, deleted_at_hlc, created_at, updated_at)`
  - `sync_peers(device_id, device_name, public_key_ed25519, last_sync_hlc, transport_kind)` 与 `sync_oplog(op_id, entity_kind, entity_id, payload_json, hlc_ts)`
  - `fts_documents`（`CREATE VIRTUAL TABLE fts_documents USING fts5(file_id UNINDEXED, title, content, tokenize='unicode61')` + CJK 分词预处理）
- **Phase 4（预留 `ai_knowledge_vec`）**：
  - `document_chunks(id, file_id, anchor_json, chunk_text, token_count, model_id)`
  - `vec_chunks`（基于 `sqlite-vec` 虚拟表存储向量），查询采用 **70% 向量相似度 + 30% FTS5 BM25 混合检索（Hybrid Search）**，命中切片直接携带 `anchor_json` 回跳文档精确位置。

---

## 5. 插件系统与崩溃隔离规范 (`omniview-plugin-host`)

### 5.1 插件目录与 Manifest 契约

- 插件根目录由 `PlatformHost::plugin_dir_uri()` 注入。每次安装先在根目录的独立暂存目录校验，成功后将包含入口文件与 manifest 的完整目录重命名发布到 `<plugin-id>/<version>-<唯一后缀>/`；失败清理暂存，不覆盖已有版本。发现逻辑兼容已有的 `<plugin-id>/<version>/` 目录。
- `manifest.json` 标准结构：

```json
{
  "id": "omniview.viewer.pdfium",
  "version": "1.0.0",
  "abi_version": 1,
  "platform": "windows-x86_64",
  "entry": "pdfium.dll",
  "sha256": "<64-hex-chars>",
  "min_app_version": "0.1.0",
  "isolation_mode": "in_process_ffi"
}
```

### 5.2 跨端加载策略与崩溃隔离规则

1. **默认内置与按需扩展分级**：
   - **PDFium（桌面端默认内置）**：为保障高频核心 PDF 格式开箱即用、`0 下载 / 0 弹窗`，桌面端随安装包附带轻量 `pdfium.dll`（压缩增量 ~2-3 MB，整包依然 `< 15 MB`）。`PluginManager` 按「用户目录已验证版本 -> 应用内置资源目录 (`bundled_resource_dir_uri`)」优先发现；仅在内置组件被意外删除或损坏时触发异常恢复提示与按需修复下载/本地导入。
   - **重型可选扩展（`PluginPolicy::DynamicDownload`）**：高保真 Office、OFD、音视频 (`mpv`/FFmpeg)、本地 AI 模型等按需下载，下载后强制校验 `sha256` 与 `abi_version` 才允许挂载。
   - **可信版本与哈希**：`PluginDescriptor.expected_sha256` 是宿主登记的入口二进制 SHA-256，不能从下载文件或其 manifest 自行建立信任；缺失或格式非法时拒绝在线安装和本地导入。调用方额外提供的哈希只可收紧校验，不能覆盖描述符的固定值。内置 PDFium 的 Windows x64 下载固定为 `chromium/8193`，入口哈希与 `scripts/fetch_pdfium.py` 中的固定值一致，CI 架构检查校验两处登记不漂移；其他平台补齐可信哈希前不开放安装。
   - **离线与加载一致性**：本地 `.dll` / `.tgz` 与在线下载使用同一入口哈希校验；加载已有用户目录副本和随包副本时也对照可信哈希。用户目录副本被篡改、版本不再匹配或 manifest 平台/入口/隔离方式不匹配时跳过，可回退到验证通过的随包副本；不删除用户旧副本。`abi_version` 校验的是插件清单协议版本，不代表对任意 DLL 完成了 ABI 探测。
2. **App Store / 移动端合规模式**：在 iOS / iPadOS 等禁止运行时下载可执行机器码的平台，通过 `PlatformHost::plugin_policy()` 自动切换为 `StaticBundled` 或 `HostNativeBridge`（例如复用系统原生 PDFKit / 媒体框架），核心查看接口保持不变。
3. **通用描述符与隔离模式分级（Wave C）**：
   - `omniview-core::PluginHostPort` 与 `omniview-plugin-host::PluginDescriptor` 采用数据驱动插件注册表（PDFium 仅为默认注册描述符之一，内核零插件 ID 硬编码），支持通用 `status / list / install / uninstall`。
   - `in_process_ffi`（如桌面端 PDFium）：所有 FFI 调用包裹在 `catch_unwind` + 空指针检查中，严禁跨 FFI panic。
   - `worker_process`（桌面端复杂 Office 高保真、OFD、音视频 mpv/FFmpeg 等）：运行于独立受限子进程，通过 `WorkerProcessSupervisor` 定长二进制帧协议（`OVWK + u32_le len + u8 kind [JsonRpc=1 | BinaryAsset=2] + payload`，上限 64 MiB，MIME 白名单归一化）通信，并经 `WorkerDocumentProvider` / `WorkerDocumentSession` 无缝接入微内核；子进程崩溃仅返回可恢复 `AppError` 并自动回收重启，**绝不拖垮主进程**。
   - **现状**：通用 worker 适配器（`WorkerProcessSupervisor` / `WorkerDocumentProvider`）已实现并有隔离测试，但生产组装根尚未注册任何 worker 插件。桌面端 PDFium 的描述符仍登记为 `in_process_ffi`，实际由 PDF 查看器放进自有的 worker 子进程加载（`OVPF` 帧协议，带版本握手；worker 无法启动时退回主进程内加载），与通用 `OVWK` 协议相互独立。

---

## 6. 商业化权益与广告状态机 (`omniview-entitlement`)

### 6.1 订阅层级与离线签名凭证

- **层级枚举**：`Free` | `Pro` | `ProAiAddon`
- **离线令牌格式（Ed25519 签名 JSON Payload）**：
  - 字段：`sub`、`tier`、`issued_at`、`expires_at`、`grace_until`（过期后 `14~30` 天离线宽限期）、`features`、`signature`
  - 客户端内置只读公钥验证签名，断网期间只要 `now <= grace_until` 即可离线完整使用 Pro 功能。
  - `ProAiAddon` 单独计量托管大模型 Token 额度；自带 Key（BYOK）与本地模型（Ollama/llama.cpp）归属 `Pro` 权益，不消耗官方托管额度。

### 6.2 推广期广告可见性规则

```text
show_ad_slot =
    (entitlement.tier == Free)
    AND (current_view IN [HomeEmptyState, SidebarFooter])  // 阅读视口内恒为 false
    AND (app_first_frame_elapsed_ms >= 1500)
    AND (privacy_consent_ok)
    AND (remote_ad_payload_ready)                         // 超时/断网自动折叠为 0px
```

---

## 7. 跨设备同步架构与接力阅读协议 (`omniview-sync`)

### 7.1 双层分离同步模型

为同时支撑 **同局域网直连** 与 **跨网络异地同步**，并兼顾手机/iPad 的流量与存储空间，同步数据分为两层：

1. **状态增量层（KB 级，自动高频同步）**：
   - 包含 `files` 元数据、`reading_states`（`AnchorCoordinate` + `device_id`）、`bookmarks`、`tags`、`annotations`、`preferences`。
   - 冲突消解采用 **混合逻辑时钟（HLC：`wall_ms + counter + device_id`）+ 实体级 LWW / 追加日志（OpLog）+ 墓碑软删除（`deleted_at_hlc`）**，容忍设备离线与时钟偏移（参考 *Designing Data-Intensive Applications* Ch.10）。
2. **内容寻址大文件层（按需分块拉取）**：
   - 基于 `blake3_hash` 进行分块校验与断点续传，支持三种每设备/每文件夹策略：
     - `MetadataOnly`：仅同步阅读进度与笔记，打开时若本机无同哈希文件则提示按需拉取。
     - `LanAutoSync`：仅在同局域网 Wi-Fi/有线直连时自动缓存最近阅读文件。
     - `OnDemandPull`：点击接力卡片时按阅读页/片段优先级流式拉取原文件。

### 7.2 可插拔传输层 (`SyncTransport`) 与端到端加密 (E2EE)

```rust
pub struct HlcTimestamp {
    pub wall_ms: u64,
    pub counter: u16,
    pub device_id: String,
}

pub enum BlobPullPolicy {
    MetadataOnly,
    LanAutoSync,
    OnDemandPull,
}

pub struct SyncEnvelope {
    pub sender_device_id: String,
    pub hlc: HlcTimestamp,
    /// AEAD (XChaCha20-Poly1305 / AES-GCM) 加密后的状态/分块载荷，中继服务器零明文接触
    pub ciphertext: Vec<u8>,
}

pub trait SyncTransport: Send + Sync {
    fn transport_kind(&self) -> &'static str; // "lan_p2p" | "webdav" | "s3" | "e2ee_relay"
    fn push_envelopes(&self, envelopes: &[SyncEnvelope]) -> Result<(), AppError>;
    fn pull_envelopes(&self, since_hlc: &HlcTimestamp) -> Result<Vec<SyncEnvelope>, AppError>;
    fn fetch_blob_chunk(&self, blake3_hash: &str, offset: u64, len: u32) -> Result<Vec<u8>, AppError>;
}
```

- **同局域网直连（LAN P2P）**：mDNS/DNS-SD 局域网发现 + 扫码/配对码建立 Ed25519 设备互信 + TLS 1.3 直连传输，无需任何公网服务器即可毫秒级同步。
- **跨网络同步（WAN）**：
  - **BYOS（自带存储）**：支持 WebDAV、S3 兼容对象存储或系统网盘同步目录，写入加密后的增量包与分块。
  - **官方加密中继/云同步**：提供 NAT 穿透/加密信箱中继与可选云缓存，密钥仅保存在用户设备（`PlatformHost::secure_store_*`）与助记词/配对链路中，服务端只转发和存储密文。

### 7.3 端到端接力阅读流程 (Handoff)

```text
1. 用户在 Windows 阅读《某PDF》至第 42 页 → 写入本机 reading_states(file_id, win_id, PdfPageRect{42})
2. 状态增量层经 LAN P2P 或 WAN E2EE 同步至 iPad/手机（仅几百字节）
3. 用户打开 iPad OmniView 首页 → 卡片显示“继续阅读来自 Windows 的《某PDF》· 第 42 页”
4. 用户点击卡片：
   - 若 iPad 本地已有同 blake3_hash 文件 → 直接用本机 device_file_bindings 打开并精确定位第 42 页
   - 若 iPad 本地无此文件 → 触发 sync_pull_blob(file_id) 按需拉取加密分块并立即跳转第 42 页
```

---

## 8. 数据驱动国际化清单契约 (`locales/manifest.json`)

系统内部**不存在任何语言枚举或语种分支判断**，一切语种能力由 `locales/manifest.json` 声明驱动：

```json
{
  "default_locale": "en",
  "locales": [
    {
      "code": "zh-CN",
      "native_name": "简体中文",
      "direction": "ltr",
      "fallback_chain": ["en"],
      "font_stack": ["Microsoft YaHei UI", "Noto Sans SC", "sans-serif"]
    },
    {
      "code": "en",
      "native_name": "English",
      "direction": "ltr",
      "fallback_chain": [],
      "font_stack": ["Segoe UI", "Inter", "sans-serif"]
    }
  ]
}
```

- **零兜底硬编码**：找不到词条时按 `fallback_chain` → `default_locale` 词典查找；若仍缺失则在开发/CI 阶段直接报错阻断，绝不在代码中内联自然语言兜底文本。
- **运行时行为**：窗口切换语种时同步更新 `<html lang dir>`、`Intl.Collator`（用于系统磁盘目录排序）、`Intl.NumberFormat` / `Intl.DateTimeFormat` 与原生托盘菜单词典（桌面壳的托盘文字由前端渲染后经 `tray_set_labels` 下发，见 3.2 节）。

---

## 9. 阶段验收入口

只读基线见 [Phase 1 验收标准](phase1-roadmap.md#acceptance)，当前验收入口见 [Phase 2 总表](phase2-roadmap.md#merge-checklist)。工程硬性约束与验证命令见 [AGENTS.md](../AGENTS.md)。

---

## 10. ADR 模板与变更纪律

在 `docs/adr/NNN-short-title.md` 记录重大架构决策（如引入新插件进程通信协议、更换分词器或向量维度）：

```markdown
# NNN. <决策标题>
- **状态**：Proposed | Accepted | Superseded
- **日期**：YYYY-MM-DD
- **O'Reilly 知识底座参考**：<如涉及 `digital-knowledge` 检索，记录书名与章节>
- **背景与约束**：为什么需要做此决策，受限于哪些性能/体积/安全红线？
- **决策内容**：最终选定方案与替代方案对比。
- **影响与回滚**：影响哪些 crate/表结构，以及最坏情况的回退方式。
```
