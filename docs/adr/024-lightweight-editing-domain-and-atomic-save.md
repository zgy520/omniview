# 024. 轻量级编辑领域、原子写回与冲突恢复 (`omniview-editor-text`)

- **状态**：Proposed（P2-04、05、30 等工作包已分批实施；整份决策待确认）。[实施与验证](../phase2-roadmap.md#order)
- **对应规划**：[Phase 2 规划总表](../phase2-roadmap.md)（`P2-01`、`P2-04`、`P2-05`、`P2-08`）
- **前置与依据**：[ADR-008](008-workspace-and-document-session-model.md)、[ADR-009](009-resource-status-and-content-version.md)、[ADR-010](010-long-term-architecture.md)（原则 01/02/03/04/05/07/08/10/11/12/15/18）、[ADR-019](019-readonly-diff-compare-and-dual-open.md)（`TXT-04` Diff）、[ADR-022](022-carry-bookmarks-across-content-changes.md)（书签沿用）
- **O'Reilly 知识底座参考**：*Designing Data-Intensive Applications* 2nd Ed. Ch.8（`9781098119058_ch015_sec048`）、*Operating Systems* §21.5.2（`0321117891_ch219_sec003`）、*Microsoft Windows Internals*（`0735619174_ch108_sec003`）、*Mastering Embedded Linux Programming*（`9781787283282_ch273_sec001`）、*React Key Concepts*（`9781836202271_ch014_sec014_p01`）、*React Design Patterns* Ch.16（`9781806108251_ch020_sec009`）

---

## 1. 背景与约束

Phase 1 的 `omniview-viewer-text` 面向极速只读查看（100 MB 日志 `< 200 ms`、64 KiB 分块 LRU 页缓存、稀疏行索引、多编码探测），其内部数据结构为只读随机读深度优化。若直接在 `omniview-viewer-text` 上叠加可变编辑缓冲与撤销栈，会同时污染纯查看路径的内存与复杂性，违背 [ADR-010](010-long-term-architecture.md) 原则 01/05。

### 明确范围与不做事项
- **纳入范围**：纯文本（`.txt`/`.log`）、常见代码文件（Rust/TS/JS/Python/Go/C/C++/Java/SQL/Shell/HTML/CSS 等）、配置文件与结构化文本（`.json`/`.yaml`/`.yml`/`.toml`/`.ini`/`.xml`/`.env`/`.csv`/`.tsv`）、Markdown（`.md`/`.markdown`）。
- **明确排除**：**Office 系列（DOCX/XLSX/XLSM/XLSB/XLS/ODS/PPTX）**、PDF 内容改写、EPUB 重打包，以及完整 IDE 能力（LSP、编译、调试、Git 客户端）。

---

## 2. 决策内容

### 2.1 严格读写分离：`crates/omniview-editor-text`

- 新建独立无头 Rust crate `crates/omniview-editor-text`，**与 `omniview-viewer-text` 彼此编译期零依赖**（可复用稳定纯算法或由 `omniview-core` 承载共享契约）。
- **默认只读秒开 + 按需切编辑**：
  - 打开已有文件仍走只读 `omniview-viewer-text`；
  - 用户点击「编辑」按钮或按 `Ctrl+E`（或在 Explorer 右键「以编辑模式打开」/ 按 `Ctrl+N` 新建文件）时，按需创建编辑会话；
  - 切换时显式传递：`ResourceUri`、已探测编码、行尾格式（LF / CRLF / CR）、当前视口行号与 [ADR-009](009-resource-status-and-content-version.md) `LiveResourceStat` 基线，做到**原位无缝衔接**；
  - 默认可编辑体积硬上限 **16 MiB**：超限文件保持只读并说明原因，防止整文件编辑击穿内存红线。

### 2.2 原子写回与乐观并发控制（OCC）

落地 [omniview-core/src/document.rs](../../crates/omniview-core/src/document.rs) 预留的 `VfsWriter::write_atomic`：

```text
1. 保存发起前复核当前磁盘 LiveResourceStat 与编辑会话基线（不长期占锁原件）。
2. 若检测到外部修改、替换或删除 → 立即中止覆盖，返回结构化冲突状态：
   前端提供三选一：「对比差异（复用 TXT-04 Myers Diff）」/「另存为新文件」/「确认强制覆盖」。
3. 校验通过 → 按原编码（UTF-8 / UTF-8 BOM / GB18030 / UTF-16LE / BE）与选定行尾编码字节流。
4. 同目录创建隐藏临时文件 → 写满字节并调用 `sync_all()` 刷盘 → 再次核对目标状态 → 原子替换原文件。
5. 保存成功后更新编辑会话基线与内容代次；若文件同时有关联只读状态/书签，联动 ADR-022 沿用规则。
```

**独立分支 P2-30**。无基线且未明确覆盖的保存、另存为改走 `EditorFsPort::create_atomic` → `VfsWriter::create_atomic`。同目录写完并刷盘后，Windows 使用 [MoveFileExW](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-movefileexw)（flags 为 0），其他平台使用 [hard_link](https://doc.rust-lang.org/std/fs/fn.hard_link.html) 后移除临时名。目标已存在时保留原件并进入差异处理。不支持独占发布时返回错误，禁止退回普通替换。对有基线文件的更新仍为上面的乐观校验，不承诺与其他进程的替换原子比较。

Windows 下妥善区分权限不足、只读属性与共享占锁错误，返回可本地化的 `ErrorCode`，**严禁出现半写入截断文件或静默吞错**。

**P2-52**。「确认强制覆盖」只替换用户看过的那个磁盘版本，见[覆盖许可](../architecture.md#editor-frame)。「不保存」只撤下恢复日志并标为不再需要，草稿会话在视图真正关闭时才释放；重载、换编码或退出未成功时恢复为未保存。

### 2.3 崩溃恢复 WAL 与工作区脏状态拦截

- **独立崩溃恢复日志（Recovery WAL）**：未保存缓冲防抖后异步原子写入当前应用数据目录下的 `recovery/<draft_id>.wal`（临时文件写满 + 替换；停顿 2.5 秒写入，持续输入时至多间隔 10 秒），**独立于可回收缓存目录**；清空历史或缩略图缓存绝不删除未保存草稿。
- **按需恢复（P2-49）**：首帧后延迟异步读取最多 32 份摘要。仅在选择恢复时读取并核验对应 WAL 正文和基线，禁止自动采用重启时的磁盘状态替代缺失的旧基线。恢复失败时保留原 WAL，允许继续处理其他草稿。见[桌面正文传输契约](../architecture.md#editor-frame)。
- **关闭与退出拦截**：工作区统一跟踪 `editor_draft`（未命名新文件）和已修改文件编辑标签的 `is_dirty` 状态，在关闭标签、关窗、退出至托盘前弹出「保存 / 不保存 / 取消」拦截。
- **外部文件删除/重命名联动**：订阅 [ADR-023](023-file-management-write-ops-and-mutation-events.md) 的 `ResourceMutated`，改名/移动热重绑目标 URI 并保留草稿，删除则进入 `Missing` 态并引导「另存为」抢救。

### 2.4 前端编辑视图与懒加载分块

- **已采用**：CodeMirror 6 最小模块化裁剪，基础包与语言包分别见 P2-04、P2-05。新增依赖仍须审批，禁止引入 Monaco。
- **二次按需分块**（扩展 [apps/desktop/vite.config.ts](../../apps/desktop/vite.config.ts) `manualChunks`）：
  - `vendor-codemirror` 仅在进入编辑态时由 `React.lazy()` 动态加载；
  - 各编程语言 Lezer 语法包按文件扩展名二次懒加载（编辑 `.json` 不加载 Rust/Python 语法）；
  - 纯查看路径 `App.tsx` / `TextViewer.tsx` **严禁静态导入**编辑器代码（由 `check_architecture.py` 守卫）。
- **配置与 Markdown 专项**：
  - JSON 校验与格式化/压缩优先复用浏览器/Rust 既有能力；YAML/TOML/XML/INI 轻量语法诊断在 `P2-05` 核对是否复用 `roxmltree` 或最小依赖；
  - Markdown 编辑态支持**源码 / 实时分屏预览**，预览复用既有 Rust 安全渲染链（`pulldown-cmark` + `ammonia` + `math-core`），并支持粘贴图片落盘为相对路径链接。

### 2.5 与无限画布和工作台的协作

- 编辑态支持**选中文本/代码一键摘录到当前画布**，生成携带 `AnchorCoordinate::TextByteRange` 的双向引用卡片（点击回跳精确行号与列）；
- 支持从无限画布接收「另存为本地文件」转存草稿并立即进入编辑态；
- 遵循 [ADR-011](011-shortcuts-and-command-scope.md) 作用域模型，严格隔离编辑框输入、IME 组合态与全局快捷键。

---

## 3. 替代方案对比

| 方案 | 不采用原因 |
| :--- | :--- |
| 在 `omniview-viewer-text` 内直接加可变缓冲 | 严重耦合读写模型，增大只读大日志打开延迟与回归面，违反 ADR-010 #05 |
| 引入 Monaco Editor | 安装包压缩增量约 `+3~4 MB`，内存开销远高于轻量编辑定位，挤压 `< 15 MB` 红线与 `< 70 MB` RSS |
| 纯自研 `<textarea>` 或 Canvas 代码编辑器 | 缺少可靠的折叠、多光标、正则替换与语法高亮，自研 CJK IME 与无障碍成本极高、质量难控 |
| 打开文件时长期持有OS排他写锁 | 与外部 IDE/终端/Git 工具冲突严重，不符合现代本地优先编辑体验 |

---

## 4. 验收场景（`P2-04` / `P2-05`）

| # | 场景 | 预期结果 |
| :--- | :--- | :--- |
| 01 | 打开文本/代码/配置文件 | 仍走只读快路径秒开，0 加载 CodeMirror 分块 |
| 02 | 按 `Ctrl+E` 从第 500 行切换编辑并修改保存 | 继承编码、行尾与行号；原子写回成功，无临时文件残留 |
| 03 | 保留 GB18030 / UTF-16LE / CRLF / CR 文件编辑并保存 | 编码与行尾完整保真，不静默改成 UTF-8/LF |
| 04 | 打开超过 16 MiB 的大日志尝试编辑 | 明确拒绝整文件编辑并提示原因，保持只读安全浏览 |
| 05 | 编辑期间外部程序修改同一文件后按 `Ctrl+S` | 拒绝静默覆盖，弹出冲突处理并可调用 `TXT-04` Diff 查看差异 |
| 06 | 编辑未保存时模拟进程异常退出并重启 | 首帧后异步提示存在恢复草稿，可完整恢复内容或显式丢弃 |
| 07 | 存在脏态标签时点击关闭标签 / 关窗 / 退出 | 弹出「保存 / 不保存 / 取消」拦截，取消则保留现场 |
| 08 | 在 Office 文件（DOCX/XLSX/PPTX）查看器中 | 无编辑入口，快捷键 `Ctrl+E` 不生效 |
| 09 | Markdown 实时分屏预览与粘贴图片 | 安全渲染（脚本清洗有效）、滚动同步、图片落盘并插入相对链接 |
| 10 | 纯 CJK / 日文 / 德法长文案编辑与 IME 输入 | 无候选词丢失、无布局溢出、快捷键不抢占组合输入 |

---

## 5. 影响与回滚

- **涉及范围**：新增 `crates/omniview-editor-text`；扩展 `omniview-core`（复用 `VfsWriter`）、`omniview-vfs`（`LocalFsWriter`）、`omniview-wiring`、`apps/desktop` 懒加载编辑视图与 `vite.config.ts` 分包。
- **体积与性能预估**：NSIS 压缩后增量 `+0.33 ~ +0.55 MB`；冷启动增量 `~0 ms`；首次切入编辑 30–80 ms，打字 `< 4 ms/帧`。
- **回滚策略**：因读写完全分离且 `omniview-viewer-text` 零改造，停用编辑入口即可瞬时退回纯只读模式，不影响已存在文档、书签与数据库。
