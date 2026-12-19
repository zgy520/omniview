# 013. 临时只读内存资源与首页剪贴板预览（OPEN-01 + OPEN-02）

- **状态**：Accepted（2026-12-19，用户验收；合并规划 `OPEN-01` 与 `OPEN-02`；Explorer 空格预览留待 `OPEN-03` 独立 ADR）。
- **前置决策**：[ADR-008](008-workspace-and-document-session-model.md)、[ADR-009](009-resource-status-and-content-version.md)（场景 13：无磁盘身份固定内存快照）、[ADR-010](010-long-term-architecture.md)。
- **影响范围**：`omniview-vfs`、`omniview-engine`、`apps/desktop`（零新增依赖、零 SQLite 迁移）。

## 1. 决策：引入有界只读 `memory://` VFS Provider

将剪贴板内容（以及未来的快速预览载荷）建模为**只读内存快照**，通过既有 [`VfsRouter`](../../crates/omniview-vfs/src/router.rs) 注册 `memory://` scheme，复用全部现有查看器、沙箱清洗和 `ResourceHandle` 契约，**不落盘、不生成裸路径、不写 SQLite 历史**。

### URI 与元数据规范

- 格式：`memory://ephemeral/{uuid_v7}/{safe_leaf_name}`（如 `memory://ephemeral/0193.../clipboard.json`）。
  - 通过扩展名与 MIME/内容探测走既有四级嗅探（文本、代码、JSON、XML、日志、图片）。
  - 禁止目录遍历、`..`、控制字符与任意宿主段。
- 状态与版本语义（对齐 ADR-009 场景 13）：
  - `ResourceStatusCapabilities { live_stat: false, immutable_snapshot: true, bounded_sampling: true, object_identity: false, source_revision: true }`。
  - 提供单调递增 `source_revision`（同一快照恒定）；**不伪造磁盘路径、不伪造文件时间戳**（`modified_at: None`、`created_at: None`）。

### 容量、生命周期与隔离红线

1. **硬性内存上限**：
   - 单项文本/代码/JSON/XML/日志：≤ **8 MiB**。
   - 单项图片载荷（PNG/JPEG/BMP/WebP 解码前原始字节）：≤ **16 MiB**。
   - 全局同时存活 `memory://` 条目总字节上限：≤ **32 MiB**；超限直接拒绝并返回结构化错误提示，不静默截断、不落盘暂存。
2. **严格历史隔离**：
   - `memory://` 会话打开时**不写入** `recent_files`、SQLite `files`/`device_file_bindings`、工作区快照 `workspace_session`、`closedTabUris` 与收藏 `home.favorites`。
   - 关闭标签、应用退出或明确丢弃时立即从 `MemoryVfsProvider` 释放 `Arc<[u8]>` 字节缓冲。
3. **无磁盘/无副作用**：
   - `try_local_path()` 永远返回 `None`；查看器必须经 `open_seekable_reader()` / `read_range()` 消费内存游标。
   - 禁用于「在文件夹中显示」「默认应用打开」「加入收藏」「复制路径」等磁盘专属动作。

## 2. OPEN-02：首页 `Ctrl+V` 临时查看

- **触发范围**：仅在首页（`activeTab === null`）且焦点不在 `<input>` / `<textarea>` / `[contenteditable]` / 弹层（`CommandPalette`、`SettingsModal` 等）内时监听 `paste` 事件，绝不拦截正常输入框粘贴。
- **支持类型与探测顺序**：
  1. 图片项（`clipboardData.items` 中 `image/png`、`image/jpeg`、`image/webp`、`image/bmp`）：读取 `File` → 字节校验 ≤ 16 MiB → 生成 `clipboard.png` / `.jpg` / `.webp` / `.bmp`。
  2. 纯文本（`clipboardData.getData('text/plain')`）：UTF-8 字节 ≤ 8 MiB → 轻量嗅探扩展名：
     - JSON（首尾 `{}`/`[]` 且 `JSON.parse` 通过）→ `clipboard.json`
     - XML（`<?xml` 或成对根标签）→ `clipboard.xml`
     - 日志特征（ISO 时间戳 + LEVEL）→ `clipboard.log`
     - 默认 → `clipboard.txt`
  3. 空内容 / 不支持类型 / 超限：在首页顶部显示简短可关闭提示（7 语种文案），不打开空标签。
- **关闭即释放**：关闭该临时标签时通知引擎关闭会话并从 `MemoryVfsProvider` 移除对应条目；验证无残余字节引用。

## 3. 安全边界与后续衔接

- 内存文本同样经既有 `ammonia` / 严格 CSP / 只读沙箱渲染，不因来自剪贴板而跳过清洗。
- `OPEN-03`（Explorer 空格预览）将另立 ADR 评估常驻钩子、热键冲突、焦点归还与冷启动增量，不与本次合并。

## 4. 验收要点

1. 首页 `Ctrl+V` 分别粘贴文本、JSON、XML、日志、PNG 图片，能用对应查看器打开且不写入磁盘/最近文件/工作区快照/收藏。
2. 粘贴 >8 MiB 文本或 >16 MiB 图片时明确提示超限且不崩溃、不落盘。
3. 在首页搜索框、命令面板、设置弹层内按 `Ctrl+V` 仍执行正常粘贴，不被劫持。
4. 关闭临时标签后内存条目计数归零，再次访问该 `memory://` URI 返回 `FILE_NOT_FOUND`。
5. `FILE-02` / `FILE-03` 查询 `memory://` 资源时返回 `immutable_snapshot: true`、时间戳未知（`—`）、无裸路径泄露。
