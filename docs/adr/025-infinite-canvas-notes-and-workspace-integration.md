# 025. 自由记事无限画布、双层存储与工作台深度集成 (`omniview-notes`)

- **状态**：Proposed（P2-06～09 等工作包已分批实施；整份决策及 §2.7 数据格式待确认）。[实施与验证](../phase2-roadmap.md#order)
- **对应规划**：[Phase 2 规划总表](../phase2-roadmap.md)（`P2-01`、`P2-06`、`P2-07`、`P2-08`、`P2-09`）
- **前置与依据**：[ADR-002](002-snapshot-studio-and-tray-residency.md)、[ADR-008](008-workspace-and-document-session-model.md)、[ADR-009](009-resource-status-and-content-version.md)、[ADR-010](010-long-term-architecture.md)（原则 01/02/03/04/07/08/09/10/11/12/13/14/15/16/17/18）、[ADR-023](023-file-management-write-ops-and-mutation-events.md)、[ADR-024](024-lightweight-editing-domain-and-atomic-save.md)
- **O'Reilly 知识底座参考**：*Designing and Implementing Microsoft DevOps Solutions*（Large File Storage 指针分离 `9781803240664_ch010_sec009`）、*HTML5 Game Development Insights* Ch.16（`9781430266976_ch024_sec007_p07`）、*Building a 3D Game with LibGDX*（视锥裁剪 `9781785288418_ch042_sec001`）、*React Key Concepts*（`9781836202271_ch014_sec014_p01`）

---

## 1. 背景与约束

OmniView 的差异化目标不止于“查看 + 改文本”，还需要一个**深度融入工作台的自由记事无限画布编辑器**（类似 OneNote 体验），支持在无边界 2D 空间内自由组织**文字、图片、链接、块间连线、音频、视频**与**来自五大查看器/轻量编辑器的原文锚点引用**。

硬性约束：
- 严格遵守 `< 15 MB` 核心安装包红线（**绝不打包 FFmpeg/mpv，绝不引入 tldraw 等商业授权白板引擎**）；
- 守住 `< 70 MB` 空载内存与 60/120 fps 平移缩放帧率；
- 数据本地优先、开放可导出、未来插件缺失时保护未知块不丢数据；
- 不提前实现 Phase 3/4 同步传输、全库 FTS5 或 AI 向量检索。

---

## 2. 决策内容

### 2.1 独立领域与信息模型：`crates/omniview-notes`

新建独立无头 Rust crate `crates/omniview-notes`，与 `viewer-*`、`editor-text` 彼此零依赖，采用类 OneNote 三层组织 + 无限空间模型：

```text
Notebook（笔记本） → Section（分区） → Page（无限画布页）
                                        ├─ CanvasBlock[]（自由坐标 x, y, w, h, z_index）
                                        └─ CanvasEdge[] （块间直线 / 贝塞尔 / 折线连线）
```

在 [ADR-008](008-workspace-and-document-session-model.md) 工作区中，画布页作为一等视图类型 `canvas_page`（以稳定 `view_id` 承载，不伪造文件 `doc_id`），天然支持与 PDF/EPUB/代码/Explorer 双栏分屏、多窗口拆出与固定页签。

### 2.2 双层本地存储（元数据 SQLite + 外部 `blake3` CAS 附件）

借鉴大二进制指针分离模式，**严禁将图片/音频/视频写入 SQLite BLOB**：

1. **SQLite 场景图（V007、V008，见[架构 §4.1](../architecture.md#41-连接初始化与迁移铁律)）**：
   - 核心表：`notebooks`、`note_sections`、`note_pages`、`canvas_blocks`、`canvas_edges`、`canvas_attachments`；
   - **同步友好预留**：全部实体主键使用 `UUID v7`，自带 `device_id`、`hlc_ts`、`deleted_at_hlc` 软删除墓碑列（禁止物理 `DELETE`）；
   - **插件未知块保护（ADR-010 #14）**：`canvas_blocks` 包含 `block_type`、`schema_version`、`payload_json` 与可选 `fallback_text`。未来插件创建的思维导图/流程图块在插件缺失或版本不兼容时保留原始 JSON 并降级展示，绝不以预览覆盖原始结构。
   - 关键字段示意（`source_uri` 与 `anchor_json` 位于 `canvas_block_refs`，设备本机绑定见 `canvas_local_uri_bindings`）：
     - `canvas_blocks`: `id, page_id, block_type, x, y, w, h, z_index, payload_json, fallback_text, schema_version, device_id, hlc_ts, deleted_at_hlc, updated_at`
     - `canvas_attachments`: `id, blake3_hash, mime, size_bytes, storage_mode ('managed'|'linked'), local_uri, ref_count, device_id, hlc_ts, deleted_at_hlc`
2. **外部受管附件目录（CAS Blob Store）**：
   - 路径：`app_data_dir/notes_assets/<2hex>/<blake3_hash>.<ext>`（自动去重、引用计数保护，**独立于可回收缓存目录**）；
   - **大媒体双存储策略**：图片与小音频默认 `managed`（托管入库，原文件移动/删除不影响画布）；超过阈值（默认可配 25 MiB）的大视频/大音频提示用户选择「托管副本」或「仅引用本地 `ResourceUri`」（`linked`）。
3. **零拷贝流式资产传输**：
   - 新增资产路由 `omniview-asset://notes/<page_id>/att/<att_id>`，复用现有 `AssetProvider::read_asset_range`（**HTTP 206 Byte-Range**，已在 EPUB 音视频落地）；
   - 音视频播放、拖动进度条与高清图片加载**零 JSON Base64**、零整文件读入内存。

### 2.3 自研混合渲染引擎（60/120 fps + 显存可控）

严禁创建随画布无限扩大的巨型 `<canvas>`（避免超过 2048px 触发 CPU 退化与显存激增）。采用三层混合渲染：

| 层级 | 技术 | 职责 |
| :--- | :--- | :--- |
| 背景与辅助层 | **仅覆盖当前视口尺寸的 `<canvas>`** | 点阵/网格背景、框选选框（Marquee）、对齐吸附辅助线 |
| 连线层 | **SVG 矢量层** | 块间直线/贝塞尔/折线连接器、箭头与线上标签，拖拽实时重算 |
| 内容块层 | **GPU Transform 世界容器 + 空间网格索引裁剪的 DOM** | `translate3d(tx, ty, 0) scale(s)`；仅挂载视口及周围 1 屏缓冲区内的块，天然保障 CJK IME、文本选中复制、7 语种字体与无障碍 |

**多媒体内存防线**：
- 图片块优先加载有界缩略图，双击调用 OmniView 原生图片查看器看高清大图；
- **视频块默认只渲染静态封面图**，用户点击播放时才挂载 `<video>`；块滑出视口或切离画布标签时自动暂停并卸载 `<video>` 解码器，接入引擎 `MemoryPressure` 分级回收。

### 2.4 6 大核心记录块

| 块类型 | 首版核心能力 | 隐私与性能边界 |
| :--- | :--- | :--- |
| **文字容器块** | 双击画布空白处即创建输入；支持标题、粗斜体、高亮、列表、待办清单（Checklist）、代码块、底色 | 非聚焦态静态轻量渲染，聚焦态按需加载编辑内核。存储格式见 [ADR-028](028-structured-note-documents.md) |
| **图片块** | 拖拽/粘贴/文件选择/Snapshot Studio 直插；等比缩放、旋转、题注 | 缩略图走既有解码限额；双击可原生查看大图 |
| **链接与文档引用块** | ① 外部网页链接卡片（标题/URL/备注，安全外链打开）；② **OmniView 原文锚点引用卡片**（携带 `file_id`/`source_uri` + `AnchorCoordinate` + 摘录快照） | 外部链接**默认零静默外联抓取**；原文变化后保留摘录快照并标记来源变更 |
| **块间连线（Edge）** | 从块边缘连接点拖出直线/贝塞尔/折线箭头与文字标签 | 拖动节点时实时更新，支持撤销/重做 |
| **音频块** | 导入/拖入 MP3/WAV/OGG/M4A/FLAC/WebM；内嵌播放、倍速、进度拖动 + `MediaTimestamp` 时间戳笔记；可选基于原生 **`MediaRecorder`** 一键录音（WebM/Opus） | 206 Range 流式读取；录音须用户显式点击授权麦克风，零额外编码依赖 |
| **视频块** | 导入/拖入 MP4/WebM 等 WebView2 原生解码格式；封面、播放/倍速/全屏 + 时间戳笔记；支持 `managed` / `linked` 双模式 | 不打包 FFmpeg；专有不支持编码诚实降级为「使用系统默认程序打开」卡片 |
| **本地文件挂件** | 拖入任意 PDF/代码/Office 等文件形成挂件卡片 | 双击直接经统一 `doc_open` 打开对应查看器 |

### 2.5 五大工作台深度集成（独立好用，组合倍增）

1. **「左看右记」双栏工作流**：画布与 PDF / EPUB / 图片 / Office / 轻量编辑器 / Explorer 任意并排分屏，焦点、命令与缩放互不干扰。
2. **跨格式双向锚点引用**：五大查看器及轻量编辑器选中内容后一键「摘录到当前画布」，生成带 `AnchorCoordinate` 的卡片；点击卡片直跳并高亮原文位置。
3. **与文件管理深度打通**：
   - Explorer 直接拖入图片/音视频/代码/PDF 成块；
   - 订阅 [ADR-023](023-file-management-write-ops-and-mutation-events.md) 的 `ResourceMutated`，**应用内改名/移动自动更新画布 `linked` 媒体与文件引用卡片，零断链**；
   - 右键画布文件/引用卡片可「在工作台文件管理器中定位」、「只读查看」或「直接进入轻量编辑」。
4. **画布块转存本地文件**：任意文字块或代码块支持「另存为本地文件」落入指定目录并打开轻编辑，可选保留指向该文件的引用卡片。
5. **Snapshot Studio 直连 & 统一 `Ctrl+K`**：截图工具栏新增「发送到当前画布」（零 Base64 直存 CAS 附件库并建块）；`Ctrl+K` 聚合画布页面、常用目录与已打开文档。

### 2.6 开放导出与反锁定（ADR-010 #14）

`P2-09` 提供两种无锁定导出：
- **`.ovnote` 单包归档**：ZIP（复用既有 `zip` crate）内含标准 JSON 场景图清单与附件文件；
- **Markdown + 附件目录**：尽可能将文字块、引用卡片与媒体链接转为通用可读的 Markdown 与相对附件目录。

### 2.7 对象与样式的数据格式（P2-35 补充，2026-12-27，已随实现提交，待用户确认）

新增内容都存放在现有的 `payload_json` 与 `style_json` 中，不改表结构、IPC 或 `.ovnote` 结构。新字段均可省略，旧页面外观不变。

| 对象 | 字段 |
| :--- | :--- |
| `frame` 分区框 | `title`、`color` |
| `shape` 形状 | `kind`（`rect` / `ellipse` / `diamond` / `line` / `arrow`）、`text`、`color`、`filled`；线与箭头另有端点 `from`、`to`，为块内 0 到 1 的比例 |
| `table` 表格 | `rows`：字符串二维数组，首行为表头，最多 200 行、26 列 |
| `image` 图片 | 新增 `crop`：`x`、`y`、`w`、`h`，为原图 0 到 1 的比例，原图文件不变 |
| 连线 `style_json` | 新增 `arrows`（`none` / `end` / `both`，默认 `end`）、`color`、`dashed`、`thick` |
| `doc_ref` 摘录（P2-39） | 新增 `attachmentId`：来源的托管缩略图。它只是预览，来源删除后卡片仍标为缺失 |

- `color` 取预设名或 `#rrggbb`，非法值按默认色显示。
- 分区框不保存成员列表：完全位于框内的块随框移动。成员关系只由位置决定，两个窗口不会各执一词。
- 旧版本遇到三种新块时按未知块保留原始数据。旧版本修改连线曲线样式会丢掉新增的连线字段，修改图片题注或角度会丢掉裁剪。
- Markdown 导出：分区框转为二级标题，形状保留文字，表格转为 Markdown 表格，裁剪不生效。

---

## 3. 替代方案对比

| 方案 | 不采用原因 |
| :--- | :--- |
| 引入 tldraw / Excalidraw / Konva 等第三方白板 | tldraw 存在商业水印/授权约束且体积大；通用 Canvas 白板弱于原生 DOM 的 CJK IME、音视频组件、文本选择与无障碍 |
| 整张画布用单个巨型 `<canvas>` 绘制 | 世界扩大后超过 2048px 引发 CPU 退化与显存爆炸，且自研富文本排版/IME/无障碍代价过高 |
| 把图片/音频/视频存进 SQLite BLOB | 迅速膨胀单库体积，拖慢 WAL checkpoint 与数据库完整性备份（`VACUUM INTO`），不利于未来按需分块同步 |
| 每个画布强制存为磁盘上独立 `.ovcanvas` 单文件 | 难以高效管理跨页大媒体去重、笔记本/分区导航与未来增量同步；通过提供 `.ovnote` / Markdown 导出弥补便携性 |
| 打包 FFmpeg / mpv 进核心安装包 | 压缩体积暴增数十 MB，直接击穿 `< 15 MB` 核心安装包红线 |

---

## 4. 验收场景（`P2-06` ~ `P2-09`）

| # | 场景 | 预期结果 |
| :--- | :--- | :--- |
| 01 | 创建笔记本/分区/页面，重启应用 | 完整恢复层级、画布视口位置与全部块/连线 |
| 02 | 画布空白处双击打字（含 CJK IME）、拖拽排版、撤销/重做 | 流畅无卡顿、IME 组合态不触发画布快捷键、撤销栈精确回退 |
| 03 | 拖入 100 MB 本地 MP4 并选「仅引用」播放与拖动进度 | 零复制占用系统盘，HTTP 206 Range 秒开拖动；离屏/切标签卸载解码器 |
| 04 | 在 Explorer 移动上述被引用视频所在文件夹 | `ResourceMutated` 自动更新 `local_uri`，视频播放不断链 |
| 05 | 拖入不支持 WebView2 解码的视频格式（如特殊编码 MKV） | 诚实降级为文件卡片并提供系统默认打开，无崩溃或白屏 |
| 06 | 插入含 `block_type: "future.mindmap"` 的模拟未知块后编辑保存页面 | 降级显示 `fallback_text` 占位，保存后原始 `payload_json` 字节语义无损保留 |
| 07 | 从 PDF / 文本编辑器摘录选区至画布并点击卡片回跳 | 生成带 `AnchorCoordinate` 卡片，点击精准跳转至原文对应位置 |
| 08 | 从 Snapshot Studio 截图「发送到当前画布」 | 零 Base64 直存 CAS 附件库并在当前画布生成图片块 |
| 09 | 压测含 1,000 个混合块（文字/图片/链接/连线/音视频）的画布 | 空间裁剪生效（同时挂载 DOM 仅限视口+缓冲），平移缩放 `< 6 ms/帧` |
| 10 | 导出 `.ovnote` 与 Markdown+附件目录 | 导出成功且附件完整可读；清空历史/缩略图缓存不影响任何笔记与受管附件 |

---

## 5. 影响与回滚

- **涉及范围**：新增 `crates/omniview-notes`、V007 与 V008；扩展 `omniview-wiring`、`omniview-engine`（资产路由与事件订阅）、`apps/desktop` 懒加载画布 UI 与 Snapshot Studio 出口。旧程序不支持新版数据库，回退须恢复[升级前备份](../phase2-roadmap.md#storage-upgrade-1229)。
- **体积与性能预估**：NSIS 压缩后增量 `+0.18 ~ +0.51 MB`；未打开画布时冷启动增量 `~0 ms`、WebView2 内存增量 `0 MB`。
- **回滚策略**：新增表为只增不改迁移（遵循 [architecture.md §4.1](../architecture.md#41-连接初始化与迁移铁律)），不修改 Phase 1 任何既有表；前端画布入口与 `omniview-notes` 模块可独立关闭，不影响查看器、Explorer 与轻量编辑。
