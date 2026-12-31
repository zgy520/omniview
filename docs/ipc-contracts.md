# IPC 契约：Rust 类型来源、存量迁移与回归

决策见 [ADR-005](adr/005-rust-owned-ipc-contracts.md)，接口与分层以 [architecture.md](architecture.md) §3.1 为准。

本文记录当前契约及验证方法。原 M1–M12 已交付，当前开发与实机验收见 [Phase 2 总表](phase2-roadmap.md#order)。

<a id="phase2"></a>
## Phase 2 写操作与笔记

- [无头命令映射](../apps/desktop/src/generated/core.ts)由 Rust 生成，按领域查 `fs_*`（文件操作和进度）、`editor_*`（打开、草稿、保存、冲突、恢复及预览）、`notes_*`（页面补丁、附件、摘录、反向引用与导入导出）。桌面选框和系统剪贴板归宿主。下文 M1–M12 数量为历史口径。
- `ResourceMutated` 传递已发生的资源变化，不能作为新的写入许可。`DocumentContentSaved`、`NotesPageChanged` 和 `NotesTreeChanged` 通知相关视图刷新，不能替代版本校验。导出须核对 `missing_assets`。
- 图片粘贴与附件导入用原始字节，媒体读取用资产协议。[编辑客户端](../apps/desktop/src/services/editorClient.ts)用 [OVE1 二进制帧](architecture.md#editor-frame)收发正文。`EditorFrameCommand` 从 Rust 命令表生成，普通 `invokeCoreCommand` 排除这些命令。列表只传摘要，恢复复用 `editor_create_draft`。桌面 `domain_invoke` 拒绝编辑域，其他无头调用仍使用领域端口。
- [编辑器契约测试](../apps/desktop/src/__tests__/ipcEditorFrame.test.ts)经真实客户端、Rust 帧适配器和隔离引擎验证；仅开发桥用沙箱临时文件传帧，JSON 行只含令牌，完成后删除。无头浏览器覆盖 `phase2-editor-recovery-frame`，原生 WebView2 另验。

## 当前范围与代码组织

- 独立分支画布删除使用 `NotesDeleteVersions`，由核心 Rust DTO 生成。旧调用方发送删除时须提供 `expectedDeletes`（含关联边版本），否则返回 `note_delete_versions_required`。仅更新或插入的请求保持原有格式。见[架构 §3.1](architecture.md#canvas-delete-versions)。

- 通用 DTO：`omniview-core` 的锚点、文档能力、元数据、错误、`EngineEvent`、`RecentFileSummary`、`EntitlementTier`、`EntitlementStatus`、`AdSlotConfig`、`PluginPolicy`、`PluginStatus`；`omniview-engine` 的 `DocOpenArgs`、`DocInvokeArgs`、`ProviderInvokeArgs`、`DocOpenResponse`、`DocBookmarkItem`。通用文档管理、Provider 转发、偏好/权益/赞助与插件生命周期的 14 个请求 DTO 与薄适配放在 `engine/ipc.rs`（另含 4 个无参命令常量：`doc_clear_recent`、`entitlement_status`、`entitlement_clear_token`、`ad_slot_config`），调用原有引擎方法，命令名和返回类型由同一适配器约束生成。
- 文本 DTO：请求结构、`TextDocumentInfo`、`TextLineSlice`、`TextViewportResponse`、`TailPollKind`、`TextTailPollResponse` 均属于 `omniview-viewer-text`。各请求的 `ACTION` 及无参数动作的常量同时用于生产分发和生成映射；生成器通过生产处理方法的函数签名推断带参数动作的请求和响应，防止独立维护返回类型。
- 搜索参数、`FilterCombineMode` 与 `TextIndexCompleted` 仍属于文本查看器；过滤、时间分析、Minimap、JSON、摘录的请求及响应属于 `omniview-ext-text-insights`，复用已批准的默认关闭 `ipc-contract` feature，不将扩展类型移入 core。
- PDF DTO：`PdfPageMetric`、`PdfOutlineItem`、`PdfDocumentMetadata`、`PdfAttachmentItem`、`PdfDocumentInfo`、`PdfInitialInfo`、`PdfDocumentDetails`、`PdfLinkTarget`、`PdfPageLink`、`PdfPageAnnotation`、`PdfDocumentAnnotationItem`、`PdfContentBox`、`PdfTextSpan`、`PdfSearchMatchRect`、`PdfSearchMatch`、`PdfSearchResponse`、`PdfSearchProgress`（含 `TOPIC`）、`UnlockArgs`、`PrefetchPagesArgs`、`PageIndexArgs`、`PdfSearchArgs`、`PdfSearchDetailedArgs` 和 `GET_INFO_ACTION`／`LIST_ALL_ANNOTATIONS_ACTION` 属于 `omniview-viewer-pdf`，通过可选 `ipc-contract` feature 导出。生成器同样通过生产处理函数签名约束 `PdfActionMap` 的请求与响应类型。
- 图片与 Provider DTO：`ImageExifMetadata`、`ImageDocumentInfo`、`ImageSiblingItem`、`ImagePrefetchArgs` 与 `GET_INFO_ACTION`／`LIST_SIBLINGS_ACTION` 属于 `omniview-viewer-image`（`exif_meta.rs`、`session.rs`、`provider.rs`），同目录顺序窗口的 `ImageSiblingSort`、`ImageSiblingWindowKey`、`ImageSiblingWindowArgs`（含 `ACTION`）、`ImageSiblingWindow` 位于 `siblings.rs`，均通过可选 `ipc-contract` feature 导出；`image.ts` 从 `core.ts` 导入 `CollationKind`。生成器通过 `ImageViewerSession::info`、`ImageViewerSession::list_siblings`、`ImageViewerSession::sibling_window` 与 `ImageViewerProvider::prefetch_args` 的签名约束 `ImageActionMap` 与 `ImageProviderActionMap`。
- Office DTO：`OfficeKind`、`SheetMeta`、`SheetCellStyle`、`SheetMergeRange`、`SheetFormulaCell`、`SheetRangeResponse`、`SheetSearchHit`、`SheetSearchResponse`、`DocxOutlineItem`、`DocxPageLayout`、`PptxSlideSummary`、`PptxSlideContent`、`PptxSearchHit`、`PptxSearchResponse`、`OfficeDocumentInfo`、`SheetRangeArgs`、`GetSlideArgs`、`SheetSearchArgs`、`PptxSearchArgs` 与 `GET_INFO_ACTION` 属于 `omniview-viewer-office`（`lib.rs`、`session.rs`），通过可选 `ipc-contract` feature 导出。生成器通过 `OfficeViewerSession::info`、`read_sheet_range_args`、`get_slide_args`、`search_sheet_args` 与 `search_pptx_args` 约束 `OfficeActionMap`。
- EPUB DTO：`EpubSpineItem`、`EpubTocItem`、`EpubBookInfo`、`EpubRootElement`、`EpubChapterRoot`、`EpubChapterMeta`、`EpubResolvedLocation`、`EpubSearchHit`、`EpubSearchResponse`、`ReadChapterArgs`、`ResolveCfiArgs`、`SearchArgs` 与 `GET_BOOK_INFO_ACTION` 属于 `omniview-viewer-epub`（`opf.rs`、`sanitize.rs`、`search.rs`、`session.rs`），通过可选 `ipc-contract` feature 导出。生成器通过 `EpubViewerSession::book_info`、`EpubViewerSession::read_chapter_meta_args`、`EpubViewerSession::resolve_cfi_args` 与 `EpubViewerSession::search_args` 约束 `EpubActionMap`。
- 生成与测试服务：`crates/omniview-wiring/examples/ipc_contract.rs`。仅在 `ipc-contract` feature 开启时编译，提供 `--write`、只读的 `--check` 及测试用 `--serve` JSON-lines 传输；`Host::bundled_resource_dir_uri()` 指向本地已校验 `apps/desktop/src-tauri/resources` 中的 `pdfium.dll`。
- 生成产物：`apps/desktop/src/generated/core.ts`、`text.ts`、`insights.ts`、`pdf.ts`、`image.ts`、`office.ts`、`epub.ts`、`fixtures.ts`；前七者用于客户端，fixtures 由 Rust 真实 serde 序列化并作为 TypeScript `satisfies` 样例检查。
- 桌面保存、PDF、系统平台与截图壳命令 DTO 与事件常量：文本保存摘录位于 `apps/desktop/src-tauri/src/commands/text_excerpt.rs`（`commands/text.rs` 负责调度及原生对话框）；PDF 附件保存／打开与打印位于 `apps/desktop/src-tauri/src/commands/pdf.rs` 与 `src/print.rs`（`PdfAttachmentArgs`、`PdfPrintDocumentArgs`、`PdfPrintResult`、`save_attachment_with`、`open_attachment_in_dir`、`print_document_with`）；系统文件入口、窗口与托盘命令及 6 类壳事件常量位于 `apps/desktop/src-tauri/src/{commands/system,tray,state,shell,host,lib}.rs`（`TrayLabels`、`OpenExternalUrlArgs`、`RevealInFileManagerArgs`、`TraySetLabelsArgs`、`DesktopSystemCommandMap`、`DESKTOP_EVENTS`、`DesktopEventPayloadMap`）；截图控制、全局热键、滚动状态与二进制命令及 2 类事件位于 `apps/desktop/src-tauri/src/{commands/snapshot,hotkey,state,snapshot/mod,snapshot/pin,snapshot/scroll}.rs`（`GlobalHotkeyStatus`、`ScrollPhase`、`ScrollProgress`、`SnapshotMonitorMeta`/`SnapshotWindowMeta`/`SnapshotCaptureMeta`/`SnapshotPinMenuLabels`/`SnapshotPinPlacement`、`DesktopSnapshotCommandMap`、`DESKTOP_SNAPSHOT_COMMANDS`、`SNAPSHOT_EVENTS`、`SnapshotEventPayloadMap`、`DesktopSnapshotBinaryCommandMap`、`DESKTOP_SNAPSHOT_BINARY_COMMANDS`），无头像素帧布局继续由 `omniview-snapshot::payload` 管理。开发期入口 `examples/ipc_desktop_contract.rs` 调用同壳的 `src/ipc_contract.rs`，导出 `src/generated/desktop/{text,pdf,system,snapshot}.ts`，wiring 无桌面反向依赖。
- 客户端：`docClient` 的打开及 10 个通用命令（关闭、阅读状态、最近文件 3 个、书签 4 个、取消）、`providerInvoke`（`CORE_COMMANDS.providerInvoke` 保留插件动态 JSON 通道）与 `systemClient` 的偏好／权益／赞助 6 个命令及插件 2 个命令经 `coreContractClient.invokeCoreCommand` 使用生成的 `CoreCommandMap`（无参顶层命令支持单参省略 `args` 调用）；`systemClient.prefsGet` 收紧为返回 `JsonValue | null`，由 `App.tsx` / `SnapshotOverlayApp.tsx` 等消费端按实际类型守卫归一化；`systemClient` 的 15 个平台命令及 5 类壳事件订阅经 `contractClient.invokeDesktopCommand` / `listenDesktopEvent` 使用 `DESKTOP_SYSTEM_COMMANDS`、`DESKTOP_EVENTS` 与 `DesktopEventPayloadMap`；`snapshotClient` 的 10 个控制/热键/滚动命令及 2 类事件订阅经 `invokeDesktopCommand` / `listenDesktopEvent` 使用 `DESKTOP_SNAPSHOT_COMMANDS` 与 `SNAPSHOT_EVENTS`，其余 5 个二进制帧／位图／PNG 命令经专用 `invokeDesktopBinaryCommand` 使用 `DESKTOP_SNAPSHOT_BINARY_COMMANDS` 与 `DesktopSnapshotBinaryCommandMap`（保持零拷贝像素视图解码，不转 JSON Base64）；文本客户端、PDF 客户端（12 个 `doc_invoke` 方法及 `decodePdfSearchProgress`、3 个桌面壳命令）、图片客户端（`imageClient` 3 个 `doc_invoke` 方法与 `imagePrefetch`）、Office 客户端（`officeClient` 5 个 `doc_invoke` 方法）及 EPUB 客户端（`epubClient` 4 个 `doc_invoke` 方法）经 `contractClient.invokeDocumentAction`／`invokeProviderAction`／`invokeDesktopCommand` 从 action／command 推断载荷与返回类型，`types/core.ts`、`types/snapshot.ts`、`types/image.ts`、`types/office.ts`、`types/epub.ts` 各自重导出对应生成 wire 类型（其中 `EpubChapterContent` 派生自 `EpubChapterMeta`、`TrayLabels` 源自 `generated/desktop/system`、`GlobalHotkeyStatus`/`ScrollPhase`/`ScrollProgress` 及截图捕获/贴图元数据源自 `generated/desktop/snapshot`，`SnapshotFramePayload` 保留为含 `Uint8ClampedArray` 的解码 UI 模型），对组件暴露的既有方法名、参数及非 Tauri fallback 保持不变。
- 回归：`ipcContract.test.ts` 使用真实客户端和真实无头引擎，只替换 Tauri 的运输入口。测试用 Node 子进程通信放在 support 的 `.mjs` 中，其小型 `.d.mts` 声明仅描述进程桥，不复制 IPC DTO。
- `ipcInsightsContract.test.ts` 覆盖搜索与洞察。测试服务将实际 `EventSink` 事件暂存，通过测试专用 `contract.take_events` 排空，再经 Tauri 的事件运输 mock 送入真实 `systemClient.onEngineEvent`；用实际任务注册表判断搜索任务释放，不假设搜索具有完成事件。
- `ipcDesktopContract.test.ts` 调用真实 `textSaveExcerptFile`／`pdfSaveAttachment`／`pdfOpenAttachment`／`pdfPrintDocument` → `invokeDesktopCommand` → 桌面测试桥，执行真实引擎摘录／`read_doc_asset`（附件头与打印 BGRA 光栅）与生产适配器。仅运输、原生选择器与 Win32 打印对话框替换为固定沙箱探针；输出位置与打印模式只能从固定沙箱选择，验证写入内容、临时目录随 `doc_close` 清理及加密打印权限拦截。
- `ipcDocumentContract.test.ts` 每个用例独享真实 SQLite 沙箱；测试专用 `contract.restart_engine` 释放并重建引擎，复用同一数据库校验持久化。任务探针持有真实注册的 `CancelToken`，用于确定性验证客户端取消活跃任务、重复取消、预取消及请求 ID 隔离；全部探针仅存在于开发生成器。
- `ipcPdfContract.test.ts` 调用真实 `pdfClient` → `invokeDocumentAction` → 真实无头引擎与已校验 `pdfium.dll`，覆盖富媒体 PDF、RC4-40 加密解锁、旋转与裁边页、内外链、页批注与全文档批注及预取消、预取空数组短路与 serde 默认值、`pdf.search_detailed` 批次进度事件（`decodePdfSearchProgress`）、大小写／整词／扫描件无文本、预取消隔离、`pdf.search` 异步 `SearchHitBatch`、畸形参数错误以及非 Tauri fallback。
- `ipcImageContract.test.ts` 调用真实 `imageClient` → `invokeDocumentAction`／`invokeProviderAction` → 真实无头引擎与图片查看器，覆盖透明 PNG、含 EXIF 与方位角旋转的 JPEG、动画 GIF、SVG、`image.list_siblings` 过滤非图片文件与 nullable 大小/时间、`image.sibling_window`（全序与当前位置、带 `held` 时返回 `unchanged`、换排序得到新 `version`、按位置取窗、缺字段与非法语言标签报错）、`provider_invoke` 下 `image.prefetch` 空数组短路、缺省 `requestId`/`payload`、预取后打开、未知 Provider／动作／畸形参数错误以及非 Tauri fallback。平台排序经宿主端口到达相册顺序由桌面壳测试 `image_sibling_order_uses_the_platform_collation_of_the_requested_locale` 覆盖（无头契约桥的宿主不提供平台排序）。
- `ipcOfficeContract.test.ts` 调用真实 `officeClient` → `invokeDocumentAction` → 真实无头引擎与 Office 查看器，覆盖多工作表 XLSX（中文文本、公式缓存值、布尔值、日期序列号、浮点、稀疏空单元格、错误单元、切片边界与越界工作表）、DOCX（大纲、清洗后 HTML、外链与 `data-ov-media` 嵌入图片占位、无 `<script>` 标签）、PPTX（比例、目录、单页内容及越界错误）、旧版 `.doc` `legacy_unsupported` 边界、损坏文档 `CORRUPTED_DOCUMENT` 及畸形参数错误。
- `ipcEpubContract.test.ts` 调用真实 `epubClient` → `invokeDocumentAction` 与测试探针 `contract.read_doc_asset` → 真实无头引擎与 EPUB 查看器，覆盖 `epub.get_book_info`（非可选字段与 nullable 字段）、`epub.read_chapter`（线序跳转跳过非线性项、固定版式 `[width, height]` viewport tuple、`EpubChapterRoot` 可选属性及 wire 不含 HTML/CSS）、`omniview-epub://` 协议 `?ov=body`/`?ov=css` 与错误状态处理（`EpubChapterPartUnavailableError`）、`epub.search`（中文匹配、CFI、大小写/整词/单章/无效正则/预取消）与 `epub.resolve_cfi` 往返解析及畸形入参错误。
- `ipcSystemContract.test.ts` 调用真实 `systemClient` → `invokeCoreCommand` → 真实无头引擎与独立 SQLite/凭据沙箱，覆盖 `prefs_get` / `prefs_set`（缺失/null/嵌套 Unicode/非有限数与 `undefined` 归一化及 `contract.restart_engine` 后持久化）、`entitlement_status` / `entitlement_apply_token` / `entitlement_clear_token`（RFC 8032 Ed25519 有效 Pro 签名凭证、重启恢复、离线宽限期 `ProAiAddon`、篡改/畸形拒签且保留旧权益、清除后恢复 `free`）、`ad_slot_config`（与 `ad_privacy_consent` 联动、引擎 `payload_ready: false` 与非 Tauri fallback `payload_ready: true` 的既有差异保留）以及畸形参数校验。
- `ipcPluginContract.test.ts` 调用真实 `systemClient.pluginStatus` / `pluginInstall` → `invokeCoreCommand` → 真实无头引擎与 `PluginManager`，覆盖已安装（`omniview.viewer.pdfium` 含真实 SHA-256／ABI／版本）与未安装插件（nullable 字段）、本地可信包离线安装、`localSourceUri` 缺省与显式 `null` 在 `StaticBundled` 下的行为、坏 SHA 校验失败保留既有有效安装、未知插件拒绝、以及经 `systemClient.onEngineEvent` 消费 `plugin_download_progress` / `plugin_crashed` 事件。
- WS-03 沿用 [ADR-016](adr/016-multi-window-and-tab-detach.md)。主窗和 `win-N` 使用独立的请求编号段（窗口序号 × 2³² + 窗内序号），壳事件按窗口标签订阅。拆窗的 `payloadJson` 携带 `{ tab, viewId, pinned }`，目标窗口领取并挂载后才确认。壳按实际调用窗口核对归属，合并同一恢复代次的窗口快照，以全局序号调用引擎 `workspace_save`。SQLite 仍只保存一组 URI、活动项和固定项。
- `ipcDesktopSystemContract.test.ts` 调用真实 `systemClient` 平台命令及 5 个 `on*` 事件订阅 → `invokeDesktopCommand` / `listenDesktopEvent` → 桌面沙箱桥与真实校验函数（`validate_external_url`、`resolve_reveal_target`、`picked_path_to_uri`、`take_launch_uri_slot`），覆盖单/多文件取消与失败、启动 URI 一次性消费、外部 URL 协议白名单、文件管理器揭示定位、窗口最小化/最大化切换/关闭清理/托盘隐藏门禁、本地化 `TrayLabels`、5 类 `DESKTOP_EVENTS` 载荷及 `unlisten` 隔离与非 Tauri fallback。
- `ipcDesktopSnapshotContract.test.ts` 调用真实 `snapshotClient` M10 控制/热键/滚动 10 命令、M11 二进制帧/位图/PNG/贴图 5 命令与 `onScreenSnapshotReady` / `onScrollProgress` → `invokeDesktopCommand` / `invokeDesktopBinaryCommand` / `listenDesktopEvent` → 桌面沙箱桥（真实 `nudged_position`、`parse_hotkey`、`ScrollSession`、`omniview_snapshot::payload`、`parse_pin_request`、`extract_binary_request_body`、`prefs_set` 与 `SandboxScrollDesk`），覆盖遮罩层幂等与光标步长/负数多屏边界钳制、全局热键规范化/冲突/`off`/禁用/偏好落盘、滚动启动/controls 缺省与 null/notice/运行暂停/`save` 取消恢复/`copy`/`cancel`/非法结束动作、`SNAPSHOT_EVENTS` 监听与 `unlisten` 隔离、零拷贝像素视图、递归窗口树省略、剪贴板尾随字节与截断拒绝、PNG 魔数校验与保存取消、贴图位置/本地化菜单与坏元数据拒绝，以及非 Tauri fallback。

### 迁移进度

| 已迁移动作 | 请求／响应要点 |
| --- | --- |
| `doc_open` | `uri` 与 `history: {recentEpoch, restoreEpoch?}` 必传，恢复请求携带恢复代次；响应 `identity_verified` 表示本次打开已确认身份，不能从历史哈希推断；客户端显式归一化对象阅读状态 |
| `doc_get_identity` | `{docId}` → `{doc_id, file_id, canonical_key}` 或未确认时的 `null`。仅查活会话；绑定后补取与 `hash_computed` 按[同一规则](architecture.md#identity-contract)提交。 |
| `history_get` / `history_apply` | 无参读取 / 按两个期望代次提交清空或单项开关操作，返回 `HistoryState`，详见[历史命令](architecture.md#history-contract) |
| `workspace_save` | `restoreEpoch`、`seq`、`snapshot` 必传，返回是否提交。[本机会话](architecture.md#history-contract)可带 `directory_tabs`，每项只含规范目录 `uri`、`index` 和 `pinned`。画布与草稿仅传 URI。三个历史键禁止经 `prefs_set` 写入。 |
| `doc_close` | camelCase docId；wire 返回 null，客户端返回 void；重复关闭幂等 |
| `doc_begin_reading_epoch` | 不带参数；每个工作区分配者首次保存时申请一次，返回持久递增的本设备写入代次 |
| `doc_save_reading_state` | `order: { writeEpoch, actionSeq }`、`zoomScale` 必传；anchor/viewState 可省略或 null，整份替换；关闭后迟到保存须沿用原顺序 |
| `doc_list_recent` / `doc_remove_recent` / `doc_clear_recent` | `limit` 可省略或 null（默认 12），`file_size` 必返 nullable；`doc_remove_recent` / `doc_clear_recent` 仅移除本机 `device_file_bindings` 最近历史 |
| `doc_list_bookmarks` / `doc_upsert_bookmark` | bookmarkId 可省略或 null；anchor 必传；preview 必返 nullable，含 stale、needs_review（内容变化后沿用、位置待核对，ADR-022）及时间戳 |
| `doc_delete_bookmark` / `doc_clear_bookmarks` | 返回删除是否发生／清空数量，继续使用存储软删除 |
| `doc_apply_bookmark_intent`（BM-A） | `docId/expectedFileId/contentGeneration/intent`；按当前绑定原子添加、切换、删除、清空、条件更新、确认沿用的书签（`confirm`）或只清除待核对的书签（`clear_unreviewed`）；提交结果不作格式摘要读取，改变后广播 `bookmarks_changed`，失败/应答丢失不自动重放。 |
| `request_cancel` | requestId 必传；wire 返回 null，客户端返回 void；沿用活跃任务／预取消注册表。`request_id` 在引擎实例内全局唯一（前端统一由 `nextEngineRequestId()` 分配）：重复编号会取消已持有它的任务，取消未运行的编号会在 30 秒内取消随后以它登记的任务；`doc_close` 另会取消该文档全部在途调用（见 [architecture.md](architecture.md) §3.1） |
| `text.read_viewport` | 首个样板，视口行数据与 500 行上限 |
| `text.csv_window` | [ADR-007](adr/007-csv-logical-record-windows.md)：逻辑记录号或物理行锚点、过滤和扫描进度；正文经 `csv-window/{asset_id}` 版本化资产读取，最多 128 条、256 KiB。 |
| `text.get_info` | 客户端发送 `null`；`detected_encoding` 必返。L4：`line_ending` 支持 `cr`，压缩文本额外返回 `gzip`（`complete` / `budget` / `truncated` / `invalid`），大小与坐标均按展开部分计算；后 3 种搜索结果为 `partial`。 |
| `text.set_encoding` | `encoding_name`；返回完整信息，保留初次检测编码；非法编码返回结构化错误 |
| `text.read_context_lines` | `center_line` / `before` / `after`；最多 201 行 |
| `text.read_lines` | `line_numbers`；保留请求顺序与重复项，跳过越界行，最多 200 项；空数组客户端短路 |
| `text.read_full_line` | `line_number` / `max_bytes`；返回行或 `null`，默认预算 512 KiB，预算下限 4 KiB、上限 4 MiB |
| `text.poll_tail` | 客户端发送 `null`；`unchanged` / `appended` / `truncated` / `rotated`，过滤行数为 nullable |
| `text.find_next` | 查询、起始行、方向和大小写选项；返回行号（包含 0）或 `null`，支持回绕 |
| `text.search` | 正则、多条件包含／排除；响应仅为 null 确认，命中走 `SearchHitBatch`，按文档与请求 ID 关联 |
| `text.filter_apply` / `text.filter_status` | 渐进过滤、扫描状态、堆栈附带行、取消与后发请求替换、倒序时间/行数窗口、单文件关联与时间跨度 |
| `text.read_filtered_viewport` | 过滤结果分页；请求保留默认列范围 |
| `text.json_inspect_children` / `text.json_read_node` | 分页、字节区间、JSONL、preview_chars 缺省／null 及条件省略的 preview_truncated |
| `text.jump_timestamp` | 时间戳跳转及 nullable 匹配信息 |
| `text.get_minimap` / `text.get_time_histogram` | 统计、时间范围、活动过滤器、异常桶索引与请求取消 |
| `text.build_excerpt` | 摘录源枚举、脱敏、行数限制、可选 Markdown／书签参数 |
| `text.md_index` / `text.md_render_chunk` / `text.md_search`（MD-01～03） | 分段索引返回块表、全篇标题 `headings` 及非标题锚点 `anchors`（公式 `ov-md-math-*`、脚注 `ov-md-fn*`、作者 HTML `ov-md-user-*`，上限 8,192）；按需渲染与跨段搜索均校验 `render_epoch`（不匹配返回 `stale_epoch`）并支持 `CancelToken` 取消；`text.md_search` 上限 2,000 条命中并标 `truncated`，无效正则返回空结果集 |
| `pdf.get_initial_info` / `pdf.get_document_details` / `pdf.get_info` / `pdf.unlock` | `pdf.get_initial_info` 返回首屏前轻量页数与前 32 页尺寸，`pdf.get_document_details` 异步可取消扫全量尺寸/大纲/元数据/附件；`pdf.get_info` 与 `pdf.unlock` 返回完整 `PdfDocumentInfo`（错误密码返回 `PERMISSION_DENIED`） |
| `pdf.prefetch_pages` | `rotation_deg` 可省略但不可传 null；空 `page_indices` 客户端短路；响应为 `null` |
| `pdf.get_page_text` / `pdf.get_page_content_box` | `page_index` 必传；`PdfTextSpan.angle_deg` 必返；裁边与空页行为按实际 PDFium 输出验证 |
| `pdf.get_page_links` / `pdf.get_page_annotations` / `pdf.list_all_annotations` | `PdfPageLink.label` 使用 `skip_serializing_if` 真正可选；批注 `author`／`modified_date` 必返 nullable；支持非 Tauri fallback 与预取消 |
| `pdf.search` / `pdf.search_detailed` | `case_sensitive`／`whole_word` 可省略但不可传 null；`pdf.search` 返回 `null` 并经 `SearchHitBatch` 推送；`pdf.search_detailed` 经 `PdfSearchProgress` 推送分批进度并必返 `scanned_no_text` |
| `text_save_excerpt_file`（桌面壳） | 扁平 camelCase 请求、可选／nullable options、必返保存结果及统计、取消和源文件保护 |
| `pdf_save_attachment` / `pdf_open_attachment` / `pdf_print_document`（桌面壳） | 扁平 camelCase 请求；保存取消返回 `false`；打开附件服务端必返 URI 字符串（客户端 `null` 仅来自非 Tauri fallback）并随 `doc_close` 清理临时目录；打印校验加密权限并返回 `PdfPrintResult` |
| `text.diff_window`（TXT-04） | 只读文本 Diff 窗口元数据；正文经 `omniview-asset://localhost/text/{doc_id}/diff-window/{asset_id}` 二进制通道读取 |
| `pdf.get_signatures`（PDF-03） | 无参返回 `PdfSignatureInfo`（只读签名/签章元数据与增量覆盖标记，明确未验签） |
| `epub.get_media_overlay`（EPUB-05） | 无参惰性解析并会话缓存 `EpubMediaOverlayTimeline`（SMIL `par`/`seq`/时钟范围与包内引用） |
| `image.get_info` / `image.list_siblings`（M4） | 客户端发送 `null`；`has_alpha`、`color_profile`、`bit_depth`、`lens_model`、`gps_coords`、`size_bytes`、`modified_at` 均由 Rust 总是序列化（含 nullable `null`）；可选字段含 `page_count`、`is_raw_preview`（IMG-06）、`is_psd_preview`（IMG-08）、`original_width`、`original_height`；列出同目录图片并排除非图片文件（按名称排序、以当前图片为中心的至多 2,000 项） |
| `image.sibling_window`（L3） | 请求只有 `radius` 必传；`sort`（缺省 `name`）、`refresh`（缺省 `false`）可省略但不可传 `null`，`locale`、`center`、`held` 可省略或传 `null`；响应全部字段必返，`current` 为 nullable。`unchanged` 为 `true` 时 `items` 为空数组。语义见 [architecture.md](architecture.md) §3.1；桌面查看器带 `requestId` 调用，离开图片时取消 |
| `provider_invoke` / `image.prefetch`（M4） | `ProviderInvokeArgs` 兼容 `payload`/`requestId` 省略或 `null`；`image.prefetch` 接收 `{ uris }` 并返回 `null`；客户端空数组及非 Tauri 短路；未知 Provider 与未知动作返回 `UNSUPPORTED_FORMAT` |
| `office.get_info` / `office.sheet_range` / `office.get_slide`（M5） | `office.get_info` 发送 `null` 并必返全部字段（含 nullable `docx_page_layout` 与 `complex_element_reasons`）；DOCX 正文 HTML 不在此响应内，改经资产路由 `office/<doc_id>/docx-html` 读取；`office.sheet_range`（行数/列数服务端硬截断）与 `office.get_slide` 使用 snake_case 必传整型参数；嵌入图片走 `omniview-asset://` |
| `office.sheet_range` 公式选项（R2-B2） | `include_formulas?: boolean`：省略或 `true` 保留公式，`false` 不访问公式索引，返回 `formulas: []`，其余响应字段相同；`null` 非法。选中单元格用同一动作的 1×1 窗口、独立 `requestId` 读取公式，可以通过 `request_cancel` 取消。 |
| `office.project_sheet` / `office.projected_range` | 整表排序、筛选可取消，返回零基物理行映射和合并阻断标志。按映射分窗读取时每窗最多 500 行，窗口与响应内行坐标为视图坐标。 |
| `office.search_sheet` / `office.search_pptx`（M5 之后新增） | 工作表单表搜索与演示文稿全幻灯片搜索，同步返回 `SheetSearchResponse` / `PptxSearchResponse`（`hits`、`total_hits`、`truncated`）；上限三层口径：前端整簿查找总上限 500、逐表传剩余配额，`max_hits` 省略时会话默认 500，服务端钳制到 1..=2000（PPTX 客户端默认 200）；命中 `value` 预览截断至 512 字符；可选 `requestId` 取消（冷表元数据与 XLS/ODS 密集解析无中途检查点，见 architecture） |
| `epub.get_book_info` / `epub.read_chapter` / `epub.resolve_cfi` / `epub.search`（M6） | `EpubBookInfo`、`EpubSpineItem`、`EpubChapterMeta`、`EpubResolvedLocation`、`EpubSearchResponse` 必返字段均由 Rust 总是序列化；`EpubRootElement` 因 `skip_serializing_if` 真正可选（不传 `null`）；`epub.read_chapter` 仅返元数据，正文与 CSS 维持 `omniview-epub://` `?ov=body` / `?ov=css`；`epub.search` 默认布尔选项可省略但不可传 `null`，`max_hits`/`spine_index` 允许省略或 `null` |
| `prefs_get` / `prefs_set`（M7） | `prefs_get` 返回严格 `JsonValue | null`（不再放宽调用方泛型，消费端显式做运行时校验）；`prefs_set` 按 JSON 传输规则先归一化对象/`undefined`/非有限数再经 `{ key, value }` 写入 SQLite |
| `entitlement_status` / `entitlement_apply_token` / `entitlement_clear_token` / `ad_slot_config`（M7） | 无参顶层命令在 `CoreCommandMap` 设为 `request: undefined`（单参调用）；`entitlement_apply_token` 使用 camelCase `{ tokenJson }` 校验 Ed25519 签名；`ad_slot_config` 联动 `ad_privacy_consent` 并保留与非 Tauri fallback 的既有 `payload_ready` 差异 |
| `plugin_status` / `plugin_install`（M8） | camelCase `pluginId` 与可选/nullable `localSourceUri`；返回核心同源 `PluginStatus` 与 `PluginPolicy`（`version`/`abi_version`/`sha256` 必返 nullable）；离线校验 SHA-256 与不可变目录发布，失败保留既有安装；进度与崩溃事件复用 `EngineEvent` |
| 文件入口 / 窗口 / 托盘 / 远程图代理命令与 5 壳事件（M9+） | `pick_file_uri`、`pick_file_uris`、`take_launch_file_uri`、`take_launch_file_uris`（多选冷启动）、`tray_destroy` 使用零参调用；窗口命令除 `window_set_always_on_top({ enabled }) → boolean` 外也均为零参。`remote_image_allow_host` / `remote_image_revoke_doc` 管理 Markdown `/remote-img` WinHTTP 代理逐主机许可；`open_external_url` 仅放行 `http`/`https`/`mailto`；`tray_set_labels` 同源 `TrayLabels`；5 类壳事件经 `DESKTOP_EVENTS` 与 `DesktopEventPayloadMap` 约束 |
| 截图控制 / 热键 / 滚动状态 10 命令与 2 事件（M10） | `trigger_system_snapshot`（wire `null`，客户端便利包装返回 `boolean`）、`show/close_snapshot_overlay`、`snapshot_hotkey_status` 零参；`controls` / `notice.rect` 支持省略或 `null` 及负数多屏物理坐标；`snapshot_scroll_finish.action` wire 如实导出 `string`，客户端约束联合字面量；`GlobalHotkeyStatus`、`ScrollPhase`、`ScrollProgress` 与 `SNAPSHOT_EVENTS` 同源 |
| 截图二进制 5 命令与捕获 / 贴图元数据（M11） | 经专用 `invokeDesktopBinaryCommand` 收发原始帧／位图／PNG 字节（无 JSON Base64）；`SnapshotMonitorMeta`、`SnapshotWindowMeta`（叶节点 `c` 真正可选）、`SnapshotCaptureMeta`、`SnapshotPinMenuLabels`、`SnapshotPinPlacement` 与 `SnapshotScrollPreviewArgs` 同源；`SnapshotFramePayload` 保留零拷贝 `Uint8ClampedArray` 视图 UI 模型 |
| `explorer_locations` / `explorer_snapshot_open` / `explorer_snapshot_window` / `explorer_snapshot_close` / `explorer_snapshot_continue` / `explorer_lookup`（EXP-01） | 引擎持有目录快照、前端窗口化拉取（单窗 ≤2000 项）；`open` 带 `viewId`/`generation`/`requestId`（取消走 `request_cancel`）与可选 `maxExamined`/`locale`，响应 `ExplorerSnapshotMeta` 区分 `complete`/`partial`/`truncated` 并报 `examined`/`skipped`/`can_continue`，截断永不冒充空目录；`continue` 以更大预算重扫（无枚举游标）；`lookup` 为受父目录约束的精确名称单项查询（只接受平名）；`locations` 返回常用位置与卷的规范 URI（无裸路径）。DTO 在 `omniview-engine::engine::explorer`，属性/位置类型在 core。 |
| `explorer_search_start` / `explorer_search_step` / `explorer_search_cancel`（EXP-17、27） | `start` 的 `rootUri`、`query` 为必填，`filterKind`、`showHidden` 可选（默认 `all`、`true`）；筛选语法同目录快照。步进只交付本批命中并附累计统计，取消和超限均不能标记完整。 |
| 错误消费、动态出口与资产边界收口（M12） | `AppError` / `ErrorCode` 同源收敛 `AppErrorPayload`；`utils/appError.ts` 统一区分 Rust `AppError` 与 JS/传输异常；仅 `docClient.{docInvoke,providerInvoke}` 保留插件动态 JSON 出口；`ipcMigrationClosure.test.ts` 补齐 Markdown／图片／PDF／Office／EPUB 资产协议边界回归 |

`CoreCommandMap` 现含 93 个通用命令，包括阅读状态、书签写意图、文件身份、资源状态、资源管理器、轻量级编辑、自由记事/无限画布（含 `notes_import_ovnote`、`notes_empty_trash` 和[双向关联](architecture.md#notes-backlinks)的三个命令）和统一领域分发命令（`domain_invoke`）；`doc_invoke` 和 `provider_invoke` 分别由动作映射约束。具体动作及返回值以 Rust 生成的 [`core.ts`](../apps/desktop/src/generated/core.ts) 和各查看器映射为准。文本摘录、PDF 附件与打印、系统平台和 Snapshot Studio 的壳命令由桌面侧导出。CSV 记录窗口、Diff 窗口、Markdown HTML、图片预览／缩略图／瓦片、Office 嵌入媒体与 EPUB 章节正文／CSS／资源保持二进制资产通道；`TabViewState`、布局模式与组合阅读模型保持纯 UI 类型，不交给生成器。

## 更新方式

在根目录执行：

```text
pnpm --dir apps/desktop ipc:generate
pnpm --dir apps/desktop ipc:check
pnpm --dir apps/desktop typecheck
pnpm --dir apps/desktop test
```

先修改 Rust DTO，再显式生成并审阅 `.ts` 差异；生成产物与代码一起提交。`ipc:check` 不修文件，发现缺失、变更或遗留 `.ts` 产物会返回非零。比较时仅规范化 CRLF/LF，避免 Windows 换行造成假差异。`pnpm test` 先执行此检查，CI 和发布工作流沿用该命令；直接执行 `vitest` 只运行测试，不代替生成检查。

`ipc:generate` / `ipc:check` 依次运行无头与桌面两个生成器。无头生成器拥有 `generated/` 顶层的 8 份产物，桌面生成器独立校验 `generated/desktop/` 中的 4 份产物（`text.ts`、`pdf.ts`、`system.ts`、`snapshot.ts`）；任一失败都会阻断后续测试。桌面生成器需本机可构建桌面壳，但运行生成器不启动 GUI。

生成器自身的 lint 和无写入／漂移检测测试：

```text
cargo clippy -p omniview-wiring --all-targets --features ipc-contract -- -D warnings
cargo test -p omniview-wiring --features ipc-contract --example ipc_contract
cargo clippy -p omniview-desktop --all-targets --features ipc-contract -- -D warnings
cargo test -p omniview-desktop --features ipc-contract
```

## 类型与运行时边界

- ts-rs 配置在生成器内显式设置，不读取 `TS_RS_*` 环境变量，避免不同开发机输出不同类型。
- 默认 `Option` 响应字段是“必定存在、允许 null”，不能替换成可选。已补齐旧前端测试数据中缺失的 `zoom_scale` 与 `view_state`。
- 生成的请求类型表示完整序列化形态；如 `col_start`、`max_cols` 的省略属于 serde 输入默认行为，另由真实请求测试验证。前端默认列宽 240 与 Rust 省略时默认 4096 是两个既有行为，不混为一谈。
  - 搜索／洞察请求进一步按输入语义生成：有 serde 默认值的非 Option 字段用开发期 `ts(as = "Option<_>", optional)` 标记可省略，但仍不能传 null；实际 Option 字段允许省略或 null。标记不改变 Rust 字段类型或序列化。响应中仅有 `serde(default)` 不代表可省略；只有真实 skip 规则才生成可选响应字段。
  - 上下文读取的客户端默认前后各 5 行，Rust 请求仍要求 `before` / `after`。批量读行的客户端默认列宽是 320。`read_lines`、`read_full_line`、`find_next` 在非 Tauri 环境的短路行为保留。
  - 无参数动作的客户端以 `null` 表示无请求数据；Rust 处理函数继续容忍其既有的未使用 payload，不额外收紧服务器行为。
- wire DTO 的 `view_state` 是任意 JSON。客户端显式将非对象（包括数组）归为无阅读状态，前端模型由生成类型派生；不通过修改 DTO 或断言伪装为对象。
  - 保存时 UI 仍接收 `Record<string, unknown>`；客户端先将 `{ viewState }` 按标准 JSON 运输规则序列化／解析，再交给类型化请求。这样对象中的 undefined 被省略，数组 undefined／非有限数成为 null，Date／toJSON 生效，循环引用仍拒绝；处理的是小型阅读状态元数据，不是文档正文。查看器在自己的现场补齐部分更新；省略和显式 null 在 Rust 都得到 None，不跨现场补值。旧顺序或同序同值为幂等空响应，同序异值报错。
  - `doc_close` 的桌面附件临时目录清理由壳继续执行；无头契约桥仅验证引擎关闭。迟到保存仍限于原有最近关闭会话缓存，未扩大其容量或生命周期。
- 保存摘录请求的 `source`、`options` 如实导出壳的 JSON 边界；`TextExcerptSource` / `TextExcerptOptions` 仍约束前端业务方法，语义错误仍交给原有扩展校验。`options` 省略与 null 等价，其他参数没有壳级默认值；客户端 `maxLines` 默认 10000。返回的 `saved`、`line_count`、`redacted_count`、`truncated` 始终存在；取消返回 false/0/0/false，保存失败仍 reject，不伪装为取消。
- `u64` 等保持现有 JSON number 协议。样例验证 `Number.MAX_SAFE_INTEGER`，另明确验证更大整数在 JS 中可能舍入；生成 TypeScript 类型不能消除该协议限制。
- 编译期反例放在 `support/ipcContractTypes.ts`：若 action／字段／响应约束意外放宽，`@ts-expect-error` 将失效并使 typecheck 失败。
- live 测试覆盖真正的打开、Unicode 文本读取及字节偏移、分页上限、默认参数、列宽下限、错误参数与结构化错误；锚点样例覆盖每种枚举及 nullable 字段。
  - 文本基础迁移补充编码切换／恢复及原始检测编码、上下文／批量行读取上限、整行字节预算与 null、前后查找回绕／大小写／无命中，以及 Tail 四态。测试服务仅允许修改自身沙箱内固定的 Tail 样本，不接受任意路径；通过长度变化与内容连续性模拟外部追加、截断和替换，避免依赖文件时间戳精度或 sleep。
  - 搜索／洞察覆盖真实批次的文档与请求 ID、先于分发到达的取消、正则拒绝、过滤器替换、索引完成事件、时间／堆栈统计、JSON 条件字段与分页、摘录脱敏和 Markdown。过滤状态仍由客户端轮询；索引完成 payload 经文本客户端明确检查，错误类型不再被当作 0 行。搜索命中经 `SearchHitBatch` 推送，进度与结束经 `search_completed` 查看器事件（`TextSearchCompleted`，含 `truncated` / `partial` / `cancelled` / `completed` / `failed`）推送，界面在收到 `completed: true` 前保持扫描状态。
  - 桌面保存覆盖 camelCase 组包、Unicode 内容、脱敏统计、Markdown 参数、空文件名回退、options 缺省／null、行数截断、原生选择取消、拒绝源文件覆盖、实际写入失败与重试、非法字段在选择前拒绝、非 Tauri 短路。探针与测试文件仅存在于开发期沙箱。
  - 通用文档覆盖最近文件空列表／数量限制／URI、完整状态与迟到保存的引擎重启恢复、缺省／null 保留、任意 wire JSON 和跨格式锚点、书签更新去重／预览失效／删除布尔值及清空数量／重启后不复活、关闭幂等与未知文档错误、真实活跃任务取消、非法请求和浏览器 fallback。nullable 元数据样例由 Rust serde 生成。
- PDF M1/M2 校验：`PdfDocumentInfo.password_required`、`metadata`、`attachments`、`PdfOutlineItem.target_y`、`PdfPageMetric.label`、`PdfPageAnnotation.author/modified_date`、`PdfTextSpan.angle_deg`、`PdfSearchResponse.scanned_no_text` 与 `PdfSearchProgress.done` 均由 Rust 总是序列化（含 `null` 或默认值），已补齐旧前端测试夹具缺失字段；仅 `PdfPageLink.label` 因 `skip_serializing_if = "Option::is_none"` 保持真正可选。`PrefetchPagesArgs.rotation_deg` 与 `PdfSearchArgs`/`PdfSearchDetailedArgs` 布尔选项支持省略默认但不接受显式 `null`。`usePdfSearch.ts` 已移除手写 `PdfSearchProgressPayload`，由 `decodePdfSearchProgress` 与生成的 `PdfSearchProgress` 统一驱动。
- 图片与 Provider M4 校验：`ImageDocumentInfo`（含 `color_profile`、`bit_depth`、`has_alpha`）、`ImageExifMetadata`（含 `lens_model`、`gps_coords`）与 `ImageSiblingItem`（含 `size_bytes`、`modified_at`）所有字段均由 Rust 总是序列化，已补齐旧前端测试夹具缺失字段；`ProviderInvokeArgs` 为顶层 `provider_invoke` 信封，内置图片 `image.prefetch` 经 `invokeProviderAction` 关联到 `(viewerKind, action)`，同时保留 `docClient.providerInvoke` 开放签名供未来插件使用。
- Office M5 校验：`OfficeDocumentInfo`、`SheetMeta`、`SheetRangeResponse`、`DocxOutlineItem`、`PptxSlideSummary`、`PptxSlideContent` 均由 Rust 总是序列化（含 nullable `docx_page_layout`）。M5 当时按方案 A 把 DOCX HTML 放在 `OfficeDocumentInfo.docx_html` 中；该字段此后已移除，DOCX 正文改经资产路由 `office/<doc_id>/docx-html`（带 `?req=` 时可取消）读取，`PptxSlideContent.html` 仍在 JSON 响应中；`OfficeTabViewState` 保留在 `types/office.ts` 作为纯 UI 状态。
- EPUB M6 校验：`EpubBookInfo`、`EpubSpineItem`、`EpubChapterMeta`、`EpubResolvedLocation`、`EpubSearchResponse` 均由 Rust 总是序列化，已补齐旧前端测试夹具缺失字段；仅 `EpubRootElement` 属性因 `skip_serializing_if = "Option::is_none"` 保持真正可选（不序列化 `null`）。`EpubChapterContent` 在 `types/epub.ts` 从生成的 `EpubChapterMeta` 组合 `{ html: string; css: string }`；`SearchArgs` 布尔选项可省略但不接受显式 `null`。
- 偏好/权益/赞助 M7 校验：`systemClient.prefsGet` 收敛为 `Promise<JsonValue | null>`，已在 `App.tsx` 与 `SnapshotOverlayApp.tsx` 补齐运行时字符串／对象收窄，无再放宽调用方泛型；`CoreCommandMap` 对无参顶层命令使用 `request: undefined` 与单参调用；`ad_slot_config` 的桌面引擎行为（`payload_ready: false`）与浏览器独立运行 fallback（`payload_ready: true`）维持各自既有契约不变。
- 插件管理 M8 校验：`PluginPolicy` 与 `PluginStatus` 均保留 `omniview-core` 来源（`omniview-plugin-host` 仅做重导出）；`plugin_install` 离线通过本地包与不可信文件测试 SHA-256 校验及旧版本保留逻辑，`plugin_download_progress` / `plugin_crashed` 继续共用 `EngineEvent` 通道。
- 系统平台 M9 校验：`generated/desktop/system.ts` 为 `TrayLabels`、15 个平台命令及 5 类 `DESKTOP_EVENTS`（含 `EngineEvent` 与 `null` 载荷事件）的唯一来源；`ipcDesktopSystemContract.test.ts` 通过沙箱探针覆盖逻辑与校验函数，但不替代真实 OS 对话框、单实例拉起、拖拽与系统托盘的人工验收。
- 截图控制与滚动状态 M10 校验：`generated/desktop/snapshot.ts` 导出 `GlobalHotkeyStatus`、`ScrollPhase`、`ScrollProgress`、10 个控制/热键/滚动命令及 2 类 `SNAPSHOT_EVENTS`；保留 `snapshot_scroll_finish.action: string` 真实 wire 边界与 `triggerSystemSnapshot` 客户端布尔便利返回；沙箱测试使用纯逻辑替身代替真实 `RegisterHotKey`、`SetCursorPos` 与屏幕捕获，仍需实屏与多显示器缩放人工验收。
- 截图二进制与元数据 M11 校验：`generated/desktop/snapshot.ts` 新增 `DesktopSnapshotBinaryCommandMap`、`DESKTOP_SNAPSHOT_BINARY_COMMANDS`、`SnapshotScrollPreviewArgs` 与捕获／贴图元数据 DTO；`WindowNode.children` 使用 `skip_serializing_if = "Vec::is_empty"` 保持真正可选，零拷贝 `SnapshotFramePayload`（含 `Uint8ClampedArray` 视图）继续作为前端解码 UI 模型保留在 `types/snapshot.ts`。
- 收口审计与资产边界 M12 校验：`AppErrorPayload.code` 收敛为同源 `ErrorCode`，`utils/appError.ts` 负责运行时守卫与参数归一化（替换 `App.tsx`、`EntitlementModal.tsx`、`useTextBookmarksExport.ts` 与 `useEpubChapterLoader.ts` 中的宽松类型断言）；前端生产代码中除 `coreContractClient.ts`、`contractClient.ts` 及有意保留插件动态 JSON 出口的 `docClient.{docInvoke,providerInvoke}` 外无其余直接 `invoke`/`listen` 绕过；`ipcMigrationClosure.test.ts` 通过 `contract.read_asset_uri` / `contract.read_epub_asset_path` 覆盖 Markdown（HTML 清洗、`?req=` 预取消、`?up=N`、`%25` 字面百分号与缺失/越类错误）、图片、PDF 裁边/旋转/优先级参数、Office DOCX 媒体及 EPUB `?ov=body`/`?ov=css`。
- 该测试桥不启动 WebView，不验证 Tauri 的命令注册与宏参数提取；桌面发布前仍需实机 WebView 与多端人工验收。

### 收口与真机 WebView（M12）的人工验收

1. 实机启动桌面端触发文件不存在、畸形 URI、损坏文档及权益凭证错误，确认界面错误横幅与弹窗提示稳定可读且不会暴露未翻译错误码。
2. 在实机 WebView 中打开含上级相对图与 `%` 字符文件名的 Markdown、多页带裁边/旋转的 PDF、含嵌套图片的 DOCX 与含图片/样式的 EPUB，核对 `omniview-asset://` / `omniview-epub://` 自定义协议在 `tauri::generate_handler!` 与系统 WebView2 下加载、打印与取消响应正常。

### 截图二进制与贴图（M11）的人工验收

1. 触发全屏/跨多屏截图捕获首帧，确认窗口探测边框叠加位置精准、像素无错位且放大镜色彩正确。
2. 执行标注、马赛克、复制位图到剪贴板并粘贴到外部画图工具，确认长宽、颜色及透明边界完整。
3. 另存 PNG（含在系统保存弹窗点取消）与“钉在桌面”（跨负坐标屏置顶贴图），确认右键本地化菜单、“恢复 100%”及滚动截图预览小窗显示清晰。

### 截图控制、热键与滚动状态（M10）的人工验收

1. 使用默认热键（`Alt+Shift+S`）或自定义热键、禁用（`off`）与冲突键测试系统截图拉起、覆盖层关闭及重启后热键偏好恢复。
2. 在多显示器不同 DPI 场景（含负坐标副屏）使用键盘微调光标、打开/关闭截图覆盖层。
3. 启动滚动截图，切换暂停/继续/提示遮罩/`save` Dialog 取消后保留/复制与取消，确认 `ScrollProgress` 状态与进度展示流畅无闪烁。

### 文件入口、窗口与托盘（M9）的人工验收

1. 通过命令行参数或右键“打开方式”拉起（含单实例打开与窗口拖拽文件进入），确认文件打开正确且关闭重开不重复打开旧启动参数。
2. 触发打开文件/多文件弹窗（含取消）、外链点击、在文件管理器中显示定位及标题栏最小化/最大化/还原，确认行为符合系统预期。
3. 开启托盘常驻时点关闭按钮，确认保存阅读状态后隐藏进托盘；切换界面语言确认原生托盘菜单与提示实时更新；从托盘点击“退出”确认优雅释放并结束进程。

### 插件状态与安装（M8）的人工验收

1. 正常安装内置 PDFium 时打开 PDF，确认插件状态已就绪并正常渲染首页。
2. 在缺少或移除内置 PDFium 插件目录触发未安装提示卡时，分别通过本地选择或安装按钮重试并校验错误提示与恢复渲染行为。

### 偏好、权益与赞助配置（M7）的人工验收

1. 切换界面主题、语言、布局适配与托盘常驻等设置后完全重启应用，确认各项设置从本地存储准确恢复。
2. 导入有效 Pro/Pro+AI 离线凭证、篡改测试串或清空凭证，确认等级切换、重启持久化、报错提示及隐私/赞助配置开关生效且赞助位在 Free 与同意状态变化时行为正确。

### EPUB 元数据、定位与搜索（M6）的人工验收

1. 打开含目录、非线性注释与嵌套资源的 EPUB，确认目录跳转、上一章／下一章跳过非线性项、脚注弹窗与图片经 `omniview-epub://` 正常显示。
2. 打开固定版式与 RTL／CJK 书，确认分页/双页布局与方向提示正确生效，刷新/切换后阅读位置与 CFI 恢复准确。
3. 执行普通检索、正则、整词与当前章限定检索，确认命中列表跳转高亮正确，输入非法正则时出现清晰提示且不崩溃。

### Office 基础只读（M5）的人工验收

1. 打开多工作表 XLSX/XLS/ODS，滚动行列与切换工作表，验证数值、公式结果、日期、空单元格与公式栏展示正常。
2. 打开含目录、表格与嵌入图片的 DOCX，验证目录跳转、外链安全策略及嵌入图片经资产通道正常加载。
3. 打开多页 PPTX 与旧版 `.doc`/`.ppt` 文件，验证幻灯片切换、比例与嵌入媒体渲染，以及旧版格式提示。

### 图片与 Provider 通道（M4）的人工验收

1. 打开含 EXIF 的 JPEG、透明 PNG、动画 GIF 与 SVG，确认尺寸／格式／EXIF／色彩空间显示正常且图像正常加载。
2. 在多图目录打开胶片带切换相邻图片，确认相邻图片列表完整（不混入非图片文件）且后台预取无异常报错。
3. 缩放与平移超大图，确认瓦片及预览图经资产通道加载清晰流畅。

### PDF 基础与只读信息（M1）的人工验收

1. 打开普通含目录／页码标签／批注／附件的 PDF，验证首页渲染、目录跳转、页面文本选择及批注、附件列表显示。
2. 打开加密 PDF，先输入错误密码确认报错，再输入正确密码解锁并正常浏览。
3. 滚动多页 PDF 验证后台预取与缩略图／页面位图资产通道正常加载。

### 保存摘录的人工验收

1. 打开含中文与可脱敏字段的日志，加书签或筛选后保存摘录；检查文件内容、脱敏及行数提示。
2. 保存 Markdown 摘录，检查默认文件名／扩展名、标题、书签备注及行号。
3. 在系统保存对话框点取消，确认没有成功提示或新文件。
4. 选择当前源文件作为目标，确认提示拒绝且源文件不变；选择无写入权限的位置触发失败后，换到可写目录重试。

### 通用文档管理的人工验收

1. 打开文本及另一种格式，调整位置／缩放／视图，快速切换并关闭标签再重开，确认各文件状态独立恢复。
2. 添加、修改及删除书签，重启应用，确认剩余书签与备注恢复、删除的书签不出现；清空后重开仍为空。
3. 回到首页从最近文件打开已读文件，确认名称、URI 指向及阅读状态正确。
4. 在两个标签连续搜索并取消其中一个，确认另一请求正常返回，关闭后界面无滞留状态。

## 依赖预算

批准使用 `ts-rs = 12.0.1`，关闭默认 features，仅开 `serde-compat`、`serde-json-impl`。新增传递依赖为 `ts-rs-macros`、`termcolor`，其余复用现有依赖。生成工具仅通过可选 feature 启用，发布构建不得开启 `ipc-contract`。CI 检查桌面默认依赖树不含 ts-rs。

桌面保存切片复用同一已批准依赖与 feature 裁剪，新增桌面包的可选依赖边，不新增包或版本。用途是从实际 Rust DTO 导出类型；标准库不能提供相同的 serde 类型反射，手写 TS 会恢复双份维护。生成器和沙箱代码均由 feature 隔离，预计无默认发布依赖／RSS 增量；实际保存适配器调整的二进制差异由发布构建与体积门禁验证。

通用文档切片复用 core/engine/wiring 现有开发 feature，依赖清单无变更；新增的请求 DTO 为轻量参数适配。生成器继续从默认发布构建隔离，保存阅读状态时增加的小型 JSON 元数据归一化不进入正文／位图通道。
