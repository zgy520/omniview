# 023. 文件管理写操作与资源变更事件 (`VfsFileOps` + `ResourceMutated`)

- **状态**：Proposed（2026-12-25，`P2-00` 草案，待用户审阅确认）
- **对应规划**：[Phase 2 规划总表](../phase2-roadmap.md)（`P2-01`、`P2-02`、`P2-03`、`P2-08`）
- **前置与依据**：[resource-explorer.md §4.4](../resource-explorer.md#reserve)、[ADR-001](001-microkernel-decoupling-and-dual-track-dispatch.md)、[ADR-008](008-workspace-and-document-session-model.md)、[ADR-009](009-resource-status-and-content-version.md)、[ADR-010](010-long-term-architecture.md)（原则 01/03/04/05/07/08/10/16/17/18）
- **O'Reilly 知识底座参考**：*Balancing Coupling in Software Design* Ch.8/10（`9780137353514_ch025_sec011`、`9780137353514_ch028_sec010`）、*Architecture Modernization* Ch.1（`9781633438156_ch008_sec006`）

---

## 1. 背景与约束

Phase 1 的资源管理器（EXP-A/B）定位为本地只读浏览与快速预览，已在 [resource-explorer.md §4.4](../resource-explorer.md#reserve) 为后续写操作预留了设计约束（可扩展菜单骨架、集合式选择模型、位置键迁移原则、打开中文件改名/删除不断线）。

进入 Phase 2 后，OmniView 引入轻量级编辑与无限画布。用户需要直接在工作台内完成**新建文件/模板、新建文件夹、重命名、移动/复制、安全删除**等日常文件管理动作，并要求整理文件时**不打断已打开的查看/编辑标签、不导致画布中的外链引用断链**。

硬性约束：
- 核心层 `omniview-core`、`omniview-engine`、`omniview-vfs` 保持无头跨平台，禁止依赖 `windows`/`tauri` 等平台 crate，禁止向前端/IPC/SQLite/日志泄露裸 OS 路径；
- 不得占满文档渲染线程池（守住纯查看优先级）；
- 不新增重型第三方依赖，原生回收站能力走壳层注入。

---

## 2. 决策内容

### 2.1 ISP 接口隔离：拆分 `VfsFileOps` 与 `PlatformHost::trash_delete`

在 [omniview-core/src/document.rs](../../crates/omniview-core/src/document.rs) 既有的 `VfsProvider` 与 `VfsWriter` 基础上，新增正交的结构写端口 `VfsFileOps`（只读来源如 `memory://ephemeral/` 默认返回 `None`）：

| 端口 / 方法 | 职责归属 | 关键语义与边界 |
| :--- | :--- | :--- |
| `VfsProvider::as_file_ops(&self) -> Option<&dyn VfsFileOps>` | `omniview-core` | 端口查询；不支持写操作的来源返回 `None` |
| `VfsFileOps::create_file(parent_uri, name, initial_bytes)` | `omniview-vfs` | 使用独占创建（`create_new`）防止静默覆盖同名文件；校验合法名、Windows 保留设备名与父目录边界 |
| `VfsFileOps::create_dir(parent_uri, name)` | `omniview-vfs` | 单级创建，重名返回结构化错误 |
| `VfsFileOps::rename(uri, new_name)` | `omniview-vfs` | 校验平名（无分隔符/`..`）；同目录原子改名，拒绝覆盖现有项 |
| `VfsFileOps::move_entry(src_uri, dest_dir_uri, policy, cancel, on_progress)` | `omniview-vfs` | 同卷优先原子改名；禁止把目录移入自身或子孙目录；跨卷降级为**流式复制 + 大小/校验核对 → 删源**（可取消、失败绝不删源） |
| `VfsFileOps::copy_entry(src_uri, dest_dir_uri, policy, cancel, on_progress)` | `omniview-vfs` | 支持 `skip` / `auto_rename` / `overwrite` 三种冲突策略；默认不跟随目录符号链接/Junction 无限递归 |
| `VfsFileOps::delete_permanent(uri, cancel)` | `omniview-vfs` | 永久删除。**删除符号链接/目录联接（reparse/symlink）时只删链接本身，严禁递归删除目标目录** |
| `PlatformHost::trash_delete(&self, uris: &[ResourceUri]) -> Result<TrashOutcome, AppError>` | 桌面/平台外壳注入 | 默认返回 `Unsupported`；Windows 桌面壳通过轻量原生 API（`IFileOperation` / `SHFileOperationW` `FOF_ALLOWUNDO`，零新第三方 crate）移入系统回收站；不支持回收站的卷诚实报告，由前端引导二次确认 |

### 2.2 引擎协调层：`omniview-engine::fs_ops`

- 新增独立协调模块 `fs_ops`，复用 Explorer 的**独立有界 I/O 舱壁**（绝不与 PDF/文本首屏渲染抢占同一 `WorkScheduler` 队列），所有长耗时批量移动/复制/删除强制绑定 `CancelToken` 并返回逐项成功/失败明细（不吞错、不把部分失败伪装成整体成功）。
- 操作成功后统一生成唯一 `op_id`，发布领域事件 **`DomainEvent::ResourceMutated`**。
- 涉及文件管理的 IPC 请求/响应 DTO 归属无头层，按 [ADR-005](005-rust-owned-ipc-contracts.md) 由 `ts-rs` 单一来源生成 TypeScript 类型。

### 2.3 低耦合联动契约：`DomainEvent::ResourceMutated`

扩展 [omniview-core/src/domain_event.rs](../../crates/omniview-core/src/domain_event.rs) 与 [omniview-engine/src/engine/event_bus.rs](../../crates/omniview-engine/src/engine/event_bus.rs)，只携带最小不可变事实（低集成强度，不泄露模块私有状态）：

```rust
ResourceMutated {
    op_id: u64,
    kind: ResourceMutationKind, // Created | Renamed | Moved | Copied | Deleted
    uri: ResourceUri,
    target_uri: Option<ResourceUri>,
    is_dir: bool,
    trashed: bool,
}
```

**三个完全解耦的订阅者**（互不依赖、各自演进）：

| 订阅者 | 职责 | 失效与边界语义 |
| :--- | :--- | :--- |
| **引擎存储订阅者**（`omniview-engine`） | 在同一事务内更新 `device_file_bindings`（目录移动时按规范前缀更新子项绑定），并同步推送精简 `EngineEvent` 给外壳 | 书签、阅读进度与最近记录不断裂；隐私/无绑定文件不补建历史记录 |
| **工作区与会话订阅者**（前端 `appStore` + 查看器/编辑器） | `Renamed`/`Moved`：原地热重绑已打开的只读/编辑标签 `uri`、标题与目录标签路径，**保留阅读位置与未保存编辑草稿**；`Deleted`：不强制关闭标签，将对应视图置为 `Missing` 态（编辑态允许「另存为」抢救内容） | 未打开的文档不额外建会话；正在进行的外部文件检查按新基线重置 |
| **无限画布外链订阅者**（`omniview-notes`，[ADR-025](025-infinite-canvas-notes-and-workspace-integration.md)） | 更新 `canvas_blocks.source_uri` 与 `canvas_attachments.local_uri` 中匹配的 `uri` 或目录前缀 | **应用内整理文件夹时画布引用零断链**；托管附件（`storage_mode = 'managed'`）不受任何影响 |

### 2.4 交互安全与边界规则

- **应用内剪贴板与「复制系统路径」分离**：`Ctrl+X / C / V` 在工作区文件剪贴板内记录 `ResourceUri` 列表与意图（剪切/复制），不与 EXP-14 的复制裸路径文本混淆。
- **内联重命名**：`F2` / 右键触发，默认选中文件名主干（保留扩展名）；修改扩展名时给予轻量非阻断提示。
- **新建直编**：新建受支持的文本/代码/配置/Markdown 文件时提供「立即编辑」流转入口；Office 格式不提供内置编辑入口。
- **目录同步**：本应用操作成功后精确更新快照并自动选中新建/改名项，保持筛选/排序/滚动位置；外部变更仍由既有 EXP-35 单层监听 + 刷新机制处理。

---

## 3. 替代方案对比

| 方案 | 不采用原因 |
| :--- | :--- |
| 由前端/桌面壳直接调 `std::fs` 完成增删改移 | 破坏无头核心边界（ADR-010 #03），绕过 `ResourceUri` 规范化、I/O 舱壁与 `ResourceMutated` 广播，导致移动端无法复用且引用必断链 |
| 在 `fs_ops` 中直接调用编辑器与画布的内部方法 | 产生严重反向与变更耦合（违背 Khononov 低耦合原则），无法独立维护和测试三个支柱 |
| 默认直接永久删除（不接系统回收站） | 误删用户资料不可逆风险极高，不符合桌面文件管理的基本安全预期 |
| 引入重型跨平台回收站/文件管理 crate | 违背核心精简与依赖审批门禁；Windows 桌面壳通过极少量系统调用即可实现零依赖回收站 |

---

## 4. 验收场景（`P2-02` / `P2-03` / `P2-08` 分批核验）

| # | 场景 | 预期结果 |
| :--- | :--- | :--- |
| 01 | 新建文件夹 / 新建 `.md` 文件（含重名、非法字符、保留名） | 合法创建后自动选中；重名/非法名/保留名返回结构化错误，不覆盖已有文件 |
| 02 | 内联重命名文件（含改扩展名与重名冲突） | 冲突拒绝；成功后发出 `Renamed`，原位置筛选/滚动保持 |
| 03 | 移动目录至自身或子孙目录 | 显式拒绝，零文件变动 |
| 04 | 跨卷移动大文件并在中途触发取消 | 源盘文件完整保留，目标半成品清理，任务明确标为取消 |
| 05 | 批量移动/复制遇到 3 个同名冲突与 1 个被占用锁定文件 | 按用户所选策略（跳过/自动重命名/覆盖）处理冲突，锁定文件显式报错并汇报部分失败明细 |
| 06 | `Delete` 删除普通文件与目录 | 移入系统回收站（可从系统回收站恢复）；发出 `Deleted { trashed: true }` |
| 07 | `Shift+Delete` 永久删除含目录联接/符号链接的目录 | 弹出目标/数量二次确认；仅删除链接本身，链接指向的外部目录内容 100% 完好 |
| 08 | 在不支持回收站的卷执行 `Delete` | 返回 `Unsupported`，提示用户是否转为永久删除二次确认 |
| 09 | 应用内重命名/移动已打开的只读 PDF 或脏态文本编辑标签 | 标签 URI 与标题热重绑，PDF 页码、文本未保存草稿与光标位置完整保留 |
| 10 | 应用内删除已打开的脏态编辑标签 | 不强制关标签，进入 `Missing` 态提示，用户仍可通过「另存为」保存草稿 |
| 11 | 应用内移动包含被画布外链引用视频/文件的文件夹 | 画布外链自动按前缀更新，播放与回跳不中断 |
| 12 | 对慢速目录执行大批量复制同时翻阅 PDF 文档 | 独立 I/O 舱壁生效，PDF 翻页与 UI 保持响应，不占满渲染线程池 |

---

## 5. 影响与回滚

- **涉及范围**：`omniview-core`（`VfsFileOps`、`DomainEvent::ResourceMutated`、`PlatformHost::trash_delete`）、`omniview-vfs`（本地适配）、`omniview-engine`（`fs_ops` 与存储绑定订阅）、`omniview-desktop`（Windows 回收站桥接与 Explorer UI）。
- **体积预估**：Rust + 前端合计压缩后 `+0.05 ~ +0.10 MB`，**零新增第三方依赖**。
- **回滚策略**：写能力入口均受 `as_file_ops()` / `trash_delete` 端口与 UI 菜单挂载控制；若出现异常，可在组装根或前端菜单层关闭写端口，零破坏性数据库迁移，既有只读 Explorer 完整保留。
