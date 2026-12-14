# IPC 同源契约：剩余迁移路线

> 盘点日期：2026-12-11；已提交基线：`00110aa`。2026-12-14 按实际生成产物校正了「已完成」表中的计数（含 M5、M9 之后新增的动作与命令）。本文是后续切片的规划清单，状态均为**待确认／待实施**；每个切片实施前仍需用户确认范围、关键方案和依赖预算。
>
> 已完成范围、生成方法及验证命令见 [ipc-contracts.md](ipc-contracts.md)；权威分层与协议见 [architecture.md](architecture.md) §3.1；同源类型决策见 [ADR-005](adr/005-rust-owned-ipc-contracts.md)。

## 1. 当前进度与盘点口径

### 已完成

| 层级 | 已完成内容 |
| --- | --- |
| 通用文档、Provider 与领域命令 | `doc_open`、`doc_close`、`doc_save_reading_state`、`doc_list_recent`／`doc_remove_recent`／`doc_clear_recent`、书签列表／增改／删除／清空、`request_cancel`、`provider_invoke`（M4）、偏好/权益/赞助（M7 `381fd6c`）及 `plugin_status`、`plugin_install`（M8 `9912cf2`），共 20 个无头引擎/领域命令，使用 `CoreCommandMap` / `CORE_COMMANDS` |
| 文本会话动作 | 基础读取 8 个、搜索 1 个、洞察扩展 9 个，共 18 个 `text.*` 动作 |
| PDF 基础只读与搜索（M1–M2 及后续） | `pdf.get_info`、`pdf.unlock`、`pdf.prefetch_pages`、`pdf.get_page_text`、`pdf.get_page_content_box`、`pdf.get_page_links`、`pdf.get_page_annotations`、`pdf.list_all_annotations`、`pdf.search`、`pdf.search_detailed` 及 `PdfSearchProgress`（M1 已提交 `e4d31f6`，M2 已提交 `aefc2cc`），以及其后新增的 `pdf.get_initial_info`、`pdf.get_document_details`，共 12 个 `pdf.*` 动作 |
| 图片会话与 Provider（M4） | `image.get_info`、`image.list_siblings` 及 `image.prefetch`（经 `ProviderInvokeArgs` / `ImageProviderActionMap`），共 3 个图片动作（M4 已提交 `f9ee629`） |
| Office 基础只读（M5 及后续） | `office.get_info`、`office.sheet_range`、`office.get_slide`（M5 已提交 `a1e5e29`），以及其后新增的 `office.search_sheet`、`office.search_pptx`，共 5 个 `office.*` 动作 |
| EPUB 阅读器（M6） | `epub.get_book_info`、`epub.read_chapter`、`epub.resolve_cfi`、`epub.search`，共 4 个 `epub.*` 动作（M6 已提交 `8df7de6`） |
| 桌面命令 | `text_save_excerpt_file`、PDF 壳命令 `pdf_save_attachment`/`pdf_open_attachment`/`pdf_print_document`（M3 `03b74a6`）、系统文件入口/窗口/托盘 10 个命令与 5 类壳事件（M9 `e7756e2`）及其后新增的 5 个系统命令（`take_launch_file_uris`、`open_with_default_app`、`tray_destroy`、`remote_image_allow_host`、`remote_image_revoke_doc`，系统命令共 15 个）、截图控制/热键/滚动状态 10 个命令与 2 类事件（M10 `0981804`）及截图二进制 5 个命令与捕获/贴图元数据（M11 `8325dbb`），使用桌面生成器及 `DesktopTextCommandMap`／`DesktopPdfCommandMap`／`DesktopSystemCommandMap`／`DesktopSnapshotCommandMap`／`DesktopSnapshotBinaryCommandMap` |
| 基础 DTO／事件 | 锚点、能力、元数据、错误（`AppError`/`ErrorCode` + `utils/appError.ts` 归一化）、打开响应、最近文件、书签、`EntitlementTier`/`EntitlementStatus`、`AdSlotConfig`、`PluginPolicy`/`PluginStatus`、`TrayLabels`、`GlobalHotkeyStatus`、`ScrollPhase`/`ScrollProgress`、`SnapshotCaptureMeta`/`SnapshotPinPlacement`、`EngineEvent` 信封、`DESKTOP_EVENTS`、`SNAPSHOT_EVENTS`，以及文本索引完成／PDF 搜索进度 payload |
| 生成与回归 | 无头生成器 8 份产物＋桌面生成器 4 份产物；只读一致性检查；真实客户端至 Rust／SQLite／PDFium／桌面沙箱与资产路由协议（M12）的测试桥 |

### 尚需迁移

- **文档会话动作 0 个**：全部 5 类内置格式（文本/PDF/图片/Office/EPUB）会话动作已完成同源迁移。
- **内置 Provider 动作 0 个**：`image.prefetch` 已完成，后续新增插件 Provider 按契约接入。
- **顶层命令 0 个**：系统领域命令 0（M7–M8）、系统平台命令 0（M9）、Snapshot Studio 全部 15 个命令（M10–M11）均已完成同源迁移。
- **事件与消费端收口 0 项**：M12 已完成错误 UI 归一化适配、动态出口审计与资产协议总回归（余真机 WebView 发布前 QA）。

以上按层计数：格式动作通过 `doc_invoke`／`provider_invoke` 承载，不能将动作数与顶层命令数相加当作同一层的完成率。`doc_invoke` 的通用信封已经生成，但剩余格式的 action 映射仍需逐一迁移。

盘点以实际命令注册、Rust 分发和客户端为依据：

- `apps/desktop/src-tauri/src/lib.rs` 的 `generate_handler!`；
- `apps/desktop/src-tauri/src/commands/{doc,pdf,system,snapshot}.rs`；
- `crates/omniview-viewer-*/src/session.rs`，以及图片查看器的 `provider.rs`；
- `apps/desktop/src/services/{doc,pdf,image,epub,office,system,snapshot}Client.ts`、`assets.ts`；
- `apps/desktop/src/types/` 及组件内部剩余的手写 wire 类型。

## 2. 建议执行顺序

| 切片 | 目标 | 依赖／执行条件 | 状态 |
| --- | --- | --- | --- |
| M1 | PDF 基础与只读信息：8 个动作 | 复用已批准 `ts-rs` 与本地已校验 PDFium（`e4d31f6`） | 已验收／已提交 |
| M2 | PDF 搜索：2 个动作＋进度 payload | `PdfSearchProgress` 已同源化，覆盖事件与最终响应协作（`aefc2cc`） | 已验收／已提交 |
| M3 | PDF 附件与原生打印：3 个壳命令 | `generated/desktop/pdf.ts` 已落盘，覆盖沙箱保存／临时目录清理／打印权限拦截 | 已验收／已提交 |
| M4 | 图片：2 个会话动作＋Provider 信封及 1 个动作 | 已落地 `generated/image.ts`、`ProviderInvokeArgs` 与 `ipcImageContract.test.ts`（`f9ee629`） | 已验收／已提交 |
| M5 | Office 基础只读：3 个动作 | 按方案 A 保持既有 HTML/JSON 协议，已落地 `generated/office.ts` 与 `ipcOfficeContract.test.ts`（`a1e5e29`） | 已验收／已提交 |
| M6 | EPUB：4 个动作 | 基于 ADR-006（C2a/C2b）已落地 `generated/epub.ts` 与 `ipcEpubContract.test.ts`（`8df7de6`） | 已验收／已提交 |
| M7 | 偏好、权益、赞助配置：6 个领域命令 | 已扩展 `CoreCommandMap`，收敛 `prefsGet` 边界，并落地 `ipcSystemContract.test.ts`（`381fd6c`） | 已验收／已提交 |
| M8 | 插件状态与安装：2 个领域命令 | 已落地 `PluginStatus`/`PluginPolicy`、本地包校验与 `ipcPluginContract.test.ts`（`9912cf2`） | 已验收／已提交 |
| M9 | 文件入口、窗口与托盘：10 个平台命令＋5 类壳事件 | 已落地 `generated/desktop/system.ts`、`DESKTOP_EVENTS`、`listenDesktopEvent` 与 `ipcDesktopSystemContract.test.ts`（`e7756e2`） | 已验收／已提交 |
| M10 | 截图控制与热键：10 个命令＋进度／就绪事件 | 已落地 `generated/desktop/snapshot.ts`、`GlobalHotkeyStatus`/`ScrollProgress`、`SNAPSHOT_EVENTS` 与 `ipcDesktopSnapshotContract.test.ts`（`0981804`） | 已验收／已提交 |
| M11 | 截图二进制：5 个命令及附带元数据 | 已落地 `DesktopSnapshotBinaryCommandMap`、`invokeDesktopBinaryCommand`、捕获/贴图元数据及二进制端到端回归（`8325dbb`） | 已验收／已提交 |
| M12 | 错误消费、动态调用出口与资产边界收口 | 已落地 `utils/appError.ts`、`AppErrorPayload` 收敛、动态出口审计与 `ipcMigrationClosure.test.ts` | 已验收／已提交 |

每次只推进一个已确认切片。M6 的执行条件是接口稳定，不能把仍在并行修改的 UI／传输状态写成已完成的同源迁移。

## 3. 各切片范围、落点与验收

### M1 — PDF 基础与只读信息

**动作（8 个）**：

`pdf.get_info`、`pdf.unlock`、`pdf.prefetch_pages`、`pdf.get_page_text`、`pdf.get_page_content_box`、`pdf.get_page_links`、`pdf.get_page_annotations`、`pdf.list_all_annotations`。

- **Rust 来源**：`crates/omniview-viewer-pdf/src/session.rs` 及其实际序列化 DTO；解析／PDFium FFI 仍归属 PDF 查看器。
- **拟修改**：PDF crate 的开发 feature／导出、wiring 生成器、`services/pdfClient.ts`、`types/pdf.ts`；拟新增 `generated/pdf.ts`。
- **保留的边界**：页号从 0 开始、页面单位／坐标、密码与权限状态、无目标目录项的 null、预取确认响应、浏览器 fallback、长操作 request ID。
- **自动验收**：真实 PDFium 下打开普通／加密文件、错误密码、旋转与裁边页、链接及只读批注、空页／越界参数、nullable/default；预取空数组短路和取消路径按实际实现验证。
- **人工验收**：打开、解锁、目录跳转、页面文本选择、批注列表和滚动预取。页面位图继续由资产协议读取。

重点核对当前 TS 中的 `password_required?`、`metadata?`、`attachments?`、`target_y?` 等：以 Rust 实际 serde 输出判断“必返 nullable”或“真正可选”，并补齐旧测试数据。

### M2 — PDF 搜索与事件

**动作**：`pdf.search`、`pdf.search_detailed`。

- **类型**：搜索请求、`PdfSearchMatch`／矩形／`PdfSearchResponse`；为 PDF `viewer_event` 的 `search_progress` 建立实际生产 DTO 与 topic 常量。
- **当前 payload**：`scanned_pages`、`total_pages`、`matches`、`truncated`、`done`；文档 ID 和请求 ID 由已有事件信封承载。
- **代码落点**：PDF `session.rs`、`pdfium_ffi.rs`，前端 `pdfClient.ts`、`PdfViewer.tsx`、`components/pdf/usePdfSearch.ts`；移除该链路重复维护的进度 wire 形状。
- **自动验收**：批次事件＋最终响应、终态与取消、跨文档／请求隔离、命中上限、扫描件无文本、片段与矩形坐标、大小写／整词条件。保留当前两种搜索入口的差异。
- **人工验收**：快速替换查询、停止搜索、跨页命中跳转、关闭标签后的结果隔离。

### M3 — PDF 附件与打印

**命令**：`pdf_save_attachment`、`pdf_open_attachment`、`pdf_print_document`。

- **归属／产物**：请求和壳响应留在 `src-tauri/src/commands/pdf.rs`／`print` 模块，经桌面生成器输出，建议落到 `generated/desktop/pdf.ts`。
- **关键边界**：保存取消返回 false；打开附件的 Rust 成功值是 URI 字符串，客户端 null 来自非 Tauri fallback；打印返回 `PdfPrintResult`。不能用客户端联合类型反推错误的 Rust wire nullable。
- **资产回归**：附件字节和打印 BGRA 仍经 `read_doc_asset`；覆盖附件名称长度头、打印尺寸头、截断载荷、权限限制与临时目录清理。
- **自动验收**：在固定沙箱中替换文件选择器／打印能力，执行真实适配逻辑，验证成功、取消、失败及 URI 归一化。
- **人工验收**：保存／打开附件、关闭文档释放临时资源、系统打印对话框与受限 PDF。

### M4 — 图片与 Provider 通道

**会话动作**：`image.get_info`、`image.list_siblings`。**Provider 动作**：`image.prefetch`。**顶层命令**：`provider_invoke`。

- **归属**：`ProviderInvokeArgs` 与薄转发属于 engine；图片 DTO 属于 `omniview-viewer-image` 的 `session.rs`、`exif_meta.rs`、`provider.rs`。
- **映射方案**：为内置 Provider 的 `(viewer_kind, action)` 建立请求／响应关联；保留插件扩展所需的动态 JSON 通道，不把 `image.prefetch` 放进依赖 docId 的会话映射。
- **拟修改**：wiring 生成器、`docClient.ts`、`contractClient.ts`、`imageClient.ts`、`types/image.ts`；拟新增 `generated/image.ts`。
- **自动验收**：EXIF 缺失／存在、透明／动画／SVG／瓦片信息、同目录资源 URI、nullable 时间与大小、预取空列表、缺省 request ID、畸形请求和 Provider 不存在的错误；缓存／非法预取 URI 的处理按现状核实。
- **人工验收**：打开图片、胶片带切换、相邻图片预取、EXIF 展示及缩放。缩略图和瓦片继续走资产协议。

### M5 — Office 基础只读

**动作**：`office.get_info`、`office.sheet_range`、`office.get_slide`。

- **归属／产物**：`omniview-viewer-office/src/{lib,session}.rs` 的 DTO，拟生成 `generated/office.ts`；迁移 `officeClient.ts`、`types/office.ts`。
- **类型**：`OfficeKind`、表格元信息／范围响应、DOCX 目录、PPTX 摘要／页内容与文档信息。
- **开工确认点**：现有 `OfficeDocumentInfo.docx_html`、`PptxSlideContent.html` 在 JSON 响应中。需核对载荷预算；若需要将大 HTML 改为资产协议，须另行确认协议切片，不能用生成类型掩盖大内容传输问题。
- **自动验收**：工作表／行列边界与读取上限、空单元格、公式展示、PPTX 页号与比例、DOCX nullable 字段、旧格式边界和损坏文档错误。
- **人工验收**：表格滚动与换表、DOCX 目录跳转、PPTX 换页、媒体显示与旧格式提示。

### M6 — EPUB 元数据、定位与搜索

**动作**：`epub.get_book_info`、`epub.read_chapter`、`epub.resolve_cfi`、`epub.search`。

- **归属／产物**：`omniview-viewer-epub` 的实际书籍、章节元数据、根属性、CFI 与搜索 DTO，拟生成 `generated/epub.ts`；客户端为 `epubClient.ts`。
- **章节边界**：IPC 实际返回 `EpubChapterMeta`；HTML 和出版社 CSS 由 `omniview-epub` 协议获取。前端 `EpubChapterContent` 是组合后的阅读模型，应从生成元数据派生，而不是重新将正文纳入 JSON。
- **自动验收**：目录／spine／根属性 nullable、固定版式 viewport tuple、非线性章节前后关系、CFI 与 Unicode 偏移、搜索范围／正则错误／取消／截断；协议资源 URL、失败响应及元数据与正文的组合。
- **人工验收**：目录和搜索跳转、横竖排／固定版式阅读、脚注与阅读位置恢复。iframe／DOM 交互以 ADR-006 已验收实现为基线。

### M7 — 偏好、权益与赞助配置

**命令（6 个）**：`prefs_get`、`prefs_set`、`entitlement_status`、`entitlement_apply_token`、`entitlement_clear_token`、`ad_slot_config`。

- **归属**：请求薄适配在 engine；`EntitlementTier`、`EntitlementStatus`、`AdSlotConfig` 保留 core 来源，扩展 `CoreCommandMap`；桌面 `commands/system.rs` 负责转发。
- **消费端**：`systemClient.ts`、`types/core.ts`；`prefsGet<T>()` 不能继续让任意调用者把 wire JSON 声称为已验证的 T。先保留 `JsonValue | null` 的真实边界，再由偏好消费端归一化，具体适配范围实施前列清。
- **自动验收**：偏好缺失／null／任意 JSON、落盘重启、损坏／无效权益凭证、离线宽限状态、清除凭证、广告配置与原有 fallback 差异。
- **人工验收**：设置重启恢复、权益导入／清除、广告隐私开关及空状态。

### M8 — 插件状态与安装

**命令**：`plugin_status`、`plugin_install`。

- **归属**：请求及调用薄适配属于 engine；实际 `PluginStatus` 来源为 `omniview-core/src/plugin_port.rs`，`PluginPolicy` 来源为 core；前端删除对应手写 wire 定义。
- **事件**：`PluginDownloadProgress`／`PluginCrashed` 已包含在生成的 `EngineEvent` 中；本批补真实消费回归，不重复引入第二套事件 DTO。
- **自动验收**：未安装／已安装、nullable 版本和摘要、`localSourceUri` 缺省／null、已校验本地包、坏 SHA／ABI、失败保留旧版本、平台插件策略；避免测试依赖不稳定的在线下载。
- **人工验收**：插件状态刷新、安装成功和失败提示、相关查看器重试。

### M9 — 文件入口、窗口和托盘

**命令（10 个）**：

`pick_file_uri`、`pick_file_uris`、`take_launch_file_uri`、`open_external_url`、`reveal_in_file_manager`、`window_minimize`、`window_toggle_maximize`、`window_close`、`window_hide_to_tray`、`tray_set_labels`。

- **归属／产物**：桌面 `commands/system.rs`、`shell.rs`、`tray.rs`；建议新增 `generated/desktop/system.ts`，复用 `DesktopCommandMap` 与类型化桌面调用。
- **自动验收**：单选取消 null、多选取消空数组、启动 URI 一次性消费、URL 协议校验、缺失文件揭示行为、窗口布尔／null 响应、托盘缺失返回 false、标签完整性与事件订阅释放。
- **人工验收**：打开方式／单实例打开、文件选择、系统浏览器与文件管理器、最小化／最大化、关闭到托盘、真实退出、多语言原生菜单。

### M10 — 截图控制、热键与滚动状态

**命令（10 个）**：

`trigger_system_snapshot`、`show_snapshot_overlay`、`close_snapshot_overlay`、`snapshot_nudge_cursor`、`snapshot_hotkey_status`、`snapshot_set_hotkey`、`snapshot_scroll_start`、`snapshot_scroll_notice`、`snapshot_scroll_run`、`snapshot_scroll_finish`。

- **归属**：桌面 `commands/snapshot.rs`、`hotkey.rs`、`snapshot/scroll.rs`；`GlobalHotkeyStatus`、`ScrollProgress` 及请求参数由桌面生成器导出。
- **关键边界**：物理像素 tuple、可为负的多屏坐标、可省略／nullable 区域、热键关闭与冲突、滚动状态枚举、结束动作。Rust 若接收字符串，不能仅因 TS 写了联合类型就声称 wire 已具备枚举校验；需要按现状导出并明确业务适配。
- **自动验收**：平台能力替身下的控制状态、非法参数、取消／重复调用、进度 revision 与事件关联；区分 wire null 与客户端成功后自行返回 true 的便利封装。
- **人工验收**：系统热键、多屏不同 DPI、打开／关闭覆盖层、滚动暂停／继续／结束和取消。

### M11 — 截图二进制与附带元数据

| 命令 | 当前传输 |
| --- | --- |
| `take_pending_screen_snapshot` | 返回原始帧字节，一次性消费 |
| `snapshot_scroll_preview` | JSON 尺寸参数，返回原始帧字节 |
| `copy_snapshot_to_clipboard` | 原始 `[u32 width][u32 height][RGBA]` 请求 |
| `pin_snapshot` | 原始位图＋位置／原生菜单文字 JSON |
| `save_snapshot_png` | 原始 PNG 请求，返回是否保存 |

- **DTO 来源**：桌面 `snapshot/mod.rs` 的捕获／显示器／窗口元数据、`snapshot/pin.rs` 的贴图位置和菜单标签；无头位图帧布局继续由 `crates/omniview-snapshot/src/payload.rs` 管理。
- **客户端边界**：`SnapshotFramePayload` 包含 `Uint8ClampedArray` 视图，是解码后的 UI 模型；生成其 wire 元数据来源，保留字节解码器。为原始请求／响应设置明确的 typed transport，不强行纳入仅接收 JSON 对象的通用调用器。
- **自动验收**：小端整数头、长度／尺寸／截断载荷、空帧、递归窗口元数据、原始字节和现有 WebView 字节数组兼容路径、视图零额外像素复制、保存取消、贴图标签及错误回传。
- **人工验收**：捕获首帧、预览、复制、保存、贴图位置及菜单。位图／PNG 不转 JSON Base64。

### M12 — 错误消费与迁移收口

- `AppError`／`ErrorCode` 已生成，但 `types/core.ts` 仍有宽松的 `AppErrorPayload`，`App.tsx` 等消费端仍存在类型断言。先区分 Rust 结构化错误与 JS／运输异常，再通过明确的归一化适配供 UI 使用，不能直接把所有异常强转为生成 DTO。
- 逐项审计已迁移内置客户端，确保业务方法的返回类型由命令／action 映射决定；动态插件通道有明确边界和记录。
- 检查 `generated/`、`types/` 与组件内部重复 wire 定义；保留 TabViewState、布局／交互模式及组合阅读模型等 UI 类型。
- 对资产路由、查询参数、MIME、二进制头及取消关联补真实边界回归。类型生成不能替代 URL 编码或字节格式校验。
- 发布前仍需真实 Tauri 命令注册／宏参数提取、WebView 事件运输及原生交互验收；现有无头／沙箱桥不能声称已覆盖这些宿主行为。

## 4. 事件清单

| 通道／topic | 当前状态与后续归属 |
| --- | --- |
| `omniview://engine-event` | `EngineEvent` payload 已同源；M9 已通过 `DESKTOP_EVENTS.engineEvent` 收口桌面通道名（M9） |
| `viewer_kind=text, topic=index_completed` | 已完成，保留现有文本 decoder |
| `viewer_kind=pdf, topic=search_progress` | M2 已同源化（`PdfSearchProgress` + `PDF_EVENT_TOPICS.searchProgress`），保持通用事件信封 |
| `omniview://open-external-uri` | `string` URI 载荷，已同源化（M9） |
| `omniview://drag-state` | `boolean` 载荷，已同源化（M9） |
| `omniview://close-requested`、`omniview://quit-requested` | `null` 无业务载荷通知，已同源化（M9） |
| `omniview://screen-snapshot-ready` | `u64` 序号载荷，已同源化（M10），M11 验证与取帧二进制的关联 |
| `omniview://snapshot-scroll-progress` | `ScrollProgress` 载荷，已同源化（M10） |

`EngineEvent` 中既有的其他变体已经生成；预留的同步事件不代表获准实现网络同步。

## 5. 资产边界清单

| 资源 | 随哪个切片核对 | 验证重点 |
| --- | --- | --- |
| PDF 页面／附件／打印位图 | M1–M3 | `scale`／`rot`／裁边／优先级／`req`、MIME、坐标、二进制头 |
| 图片预览／缩略图／瓦片 | M4 | URI 编码、层级／尺寸、缓存及相邻预取 |
| Office 媒体与现有 HTML | M5 | 媒体 ID、HTML 清洗、载荷预算；传输变更需单独确认 |
| EPUB 正文／CSS／书内资源 | M6 | 章节 meta 与 `?ov=body|css` 一致、spine 路径限制、失败与取消行为按实际协议核实 |
| Markdown HTML／本地图片 | M12 已完成 | 已走字节协议；已通过 `ipcMigrationClosure.test.ts` 验证 `req` 预取消、`up=N`、`%25` 编码和路径边界 |
| 截图与滚动预览 | M11 | 字节格式、元数据解码、像素 buffer 视图及平台兼容路径 |

## 6. 每个切片的完成标准

1. **实施前**：确认该切片范围、DTO 归属、可选字段／默认值／取消语义及必要的代码组织；协议或行为变化单独审批，并先更新架构文档／ADR。
2. **依赖预算**：优先复用已批准的 ts-rs 开发工具链；任何新增依赖或 feature 调整仍遵守项目门禁。默认 Release 依赖树保持无生成器，新增产物开销用实际构建核对。
3. **生产链路**：Rust 实际参数适配、响应和事件作为来源，生成映射用于真实客户端；旧测试补齐真实响应字段，不通过放宽生成类型消除错误。
4. **自动回归**：真实客户端组包到 Rust 分发／平台适配，覆盖正常、空值、缺省、非法字段、失败、取消及非 Tauri fallback；有编译期反例和生成漂移检查。
5. **二进制／性能**：大正文、位图与媒体保留字节协议；不在 UI 线程解析／解码，不因迁移引入大 buffer 克隆。
6. **验证命令**：按 [ipc-contracts.md](ipc-contracts.md) 和根 `AGENTS.md` 执行适用的 fmt、Clippy、Rust 测试、typecheck、`pnpm test`、架构校验及发布体积门禁。需要 PDFium／样本的测试先准备资源，防止提前返回被误算为有效覆盖。
7. **交付审阅**：给出实际文件组织、命令结果、人工 QA 清单、包体积／性能测量边界；用户确认后再进入下一切片。

## 7. 清单维护规则

- 状态按“待确认 → 已批准 → 实施中 → 待 QA → 已验收／已提交”更新，记录提交号与实测结果。
- 完成一批后，同时更新本文、本期迁移范围说明和 `AGENTS.md` 中的覆盖概览。
- 新增命令、动作或事件时补入清单；重命名／删除也同步核对，不以 TypeScript 编译通过替代覆盖盘点。
- 纯 UI 类型与已明确记录的插件动态接口不计作未完成 wire DTO；剩余动态调用必须能说明所有者和原因。
