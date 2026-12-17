# 跨查看器体验一致性盘点、快捷键冲突治理与渐进收口规划

**L5 键位登记**：PDF 无修饰 `G` 已用于阅读辅助线，因此页面总览用无修饰 `O`，不占用全局 `Ctrl+O`。输入框、IME、演示模式不触发；总览内方向键、PageUp/Down、Home/End 选择，Enter/空格确认，Esc 只关总览，跳转后 `Alt+←` 返回。

> 盘点日期：2026-12-12；状态：**S0–S4 已全部实施并完成自动化验证（待最终人工 QA 走查）**。
>
> 本文基于桌面外壳与五大查看器（文本/代码/MD/CSV/JSON/Log、图片、PDF、EPUB、Office DOCX/XLSX/PPTX）的源码实况与架构审阅意见，聚焦**可立即修补的高危快捷键/右键冲突**与**贴合既有外壳的薄分发收口方案**。
>
> **边界与合规声明**：
> - 当前仍处于 **Phase 1（纯只读）**，本规划**零新增依赖**，**只改前端外壳与查看器组件，不修改 Rust 核心引擎与 SQLite Schema**。
> - 桌面截图窗口（Snapshot Studio：[SnapshotOverlayApp.tsx](../apps/desktop/src/components/snapshot/SnapshotOverlayApp.tsx) / [SnapshotStudio.tsx](../apps/desktop/src/components/snapshot/SnapshotStudio.tsx)）为独立顶层表面，已在捕获阶段占用 `Ctrl+1..8` 与 `Ctrl+S/C/T/Z`，**不纳入查看器按键注册表**。
> - 各切片实施前仍按 [AGENTS.md](../AGENTS.md) §8 提交 Gate 1 方案确认单，并遵守 7 语种 i18n 完整校验及 `layoutGuard.test.tsx` 布局溢出红线。
>
> 相关文档：[AGENTS.md](../AGENTS.md) · [phase1-design.md](phase1-design.md) · [reader-navigation-plan.md](reader-navigation-plan.md) · [epub-reader-roadmap.md](epub-reader-roadmap.md) · [snapshot-studio.md](snapshot-studio.md)

---

## 1. 已核实的现状问题与冲突

### 1.1 跨查看器核心交互差异矩阵

| 能力维度 | 外壳 / 全局 ([App.tsx](../apps/desktop/src/App.tsx)) | 文本 / MD / JSON / CSV / Log ([TextViewer.tsx](../apps/desktop/src/components/TextViewer.tsx)) | 图片 ([ImageViewer.tsx](../apps/desktop/src/components/ImageViewer.tsx)) | PDF ([PdfViewer.tsx](../apps/desktop/src/components/PdfViewer.tsx)) | EPUB ([EpubViewer.tsx](../apps/desktop/src/components/EpubViewer.tsx)) | Office: DOCX / XLSX / PPTX ([OfficeViewer.tsx](../apps/desktop/src/components/OfficeViewer.tsx)) |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **缩放 / 字号** | 无统一快捷键转发；`视图` 菜单消费 [viewportFitRegistry.ts](../apps/desktop/src/utils/viewportFitRegistry.ts) | `Ctrl++` / `Ctrl+-` 调字号（11–26px）；`Ctrl+滚轮` 仅 MD 阅读模式有效 | `+` / `-`（**不支持 `Ctrl++/-`**，被 `mod` 分支提前吃掉）、滚轮缩放 | `Ctrl++` / `Ctrl+-`、`Ctrl+滚轮`、胶囊下拉预设 | 流式仅 `Aa` 面板 + `Ctrl+滚轮`（**无 `Ctrl++/-`**）；固定版式有 `− / Fit / +` 按钮 | 仅 DOCX 有 `Ctrl++/-`（无按钮）；PPTX 有 `zoomFactor` 状态与重置图标但缺键盘绑定；XLSX 无缩放 |
| **重置 (`Ctrl+0`)** | 未接管 | 重置字号至 `14px` | `Ctrl+0` = **适应窗口**；`1` = 100%；调色菜单另有“重置视图” | `Ctrl+0` = **100% 实际大小** | `Ctrl+0` 重置流式字号（固定版式未接） | 仅 DOCX `Ctrl+0` 重置 `100%`；PPTX 仅图标重置；XLSX 无 |
| **`F5` 与刷新重载** | **`Ctrl+R` 全格式唯一刷新**；`F5` 仅放行 PDF、其余拦截刷页 | 走全局（源码行右键被局部菜单拦截，看不到刷新） | 走全局（[ImageContextMenu.tsx](../apps/desktop/src/components/image/ImageContextMenu.tsx) `stopPropagation`，丢失刷新） | `Ctrl+R` 刷新（`F5` 归演示模式） | 走全局 | `Ctrl+R` 刷新；**PPTX 按 `F5` 进入演示的同时触发外壳重载标签** |
| **右键文件动作** | `fileContextMenu` 有刷新/所在目录/默认软件/关标签，**缺复制路径** | MD 走 [contextMenuContributions.ts](../apps/desktop/src/utils/contextMenuContributions.ts)；源码用 [TextContextMenu.tsx](../apps/desktop/src/components/text/TextContextMenu.tsx)；JSON 用独立节点菜单 | `ImageContextMenu` 有复制路径/所在目录，**缺刷新、用默认软件打开、关闭标签** | 空白走外壳；选区用 [PdfSelectionContextMenu.tsx](../apps/desktop/src/components/pdf/PdfSelectionContextMenu.tsx) | 空白走外壳；选区用 [EpubSelectionMenu.tsx](../apps/desktop/src/components/epub/EpubSelectionMenu.tsx) | 空白回落全局菜单 |
| **查找 (`F3`)** | 顶栏命令面板图标共用 `IconSearch`（与文档查找撞车） | `Ctrl+F`，无 `F3` / `Shift+F3` | 不适用 | `Ctrl+F` + `F3` / `Shift+F3` | `Ctrl+F`，无 `F3` / `Shift+F3` | 三者均有 `Ctrl+F`，无 `F3` / `Shift+F3` |
| **打印 (`Ctrl+P`)** | 无 | 仅 MD 有 `Ctrl+P` + `⋯` 按钮 | `Ctrl+P` + 右键菜单 | `Ctrl+P` + `⋯` 按钮 | 顶栏已有打印按钮，**缺 `Ctrl+P`** | 仅 DOCX 顶栏有打印按钮，**缺 `Ctrl+P`** |
| **禅模式 (`F11`)** | 状态在 [appStore.ts](../apps/desktop/src/store/appStore.ts)，无全局 `F11` | 不支持 `F11` | 支持 `F11` | 支持 `F11` | 不支持 `F11` | 不支持 `F11` |
| **边缘目录与工具栏** | `ShellSlots` Portal 隔离 | MD 为 `.ov-md-tool` 纯图标 + `⋯`；其余为文字按钮 + `工具▾` | 图标胶囊 + 调色菜单 | 5 组紧凑控件 + `视图▾` + `⋯` | 含 `ov-md-toc-handle`；顶栏为文字按钮 + `Aa` | DOCX / PPTX 已有 `ov-md-toc-handle`；三个子视图均放了“用默认软件打开”按钮 |

> **源码核实补充**：边缘目录箭头（`.ov-md-toc-handle`）当前已在 [MarkdownViewerPane.tsx](../apps/desktop/src/components/text/MarkdownViewerPane.tsx)、[EpubViewer.tsx](../apps/desktop/src/components/EpubViewer.tsx)、[DocxReaderView.tsx](../apps/desktop/src/components/office/DocxReaderView.tsx)、[PptxStageView.tsx](../apps/desktop/src/components/office/PptxStageView.tsx) 与 [PdfViewer.tsx](../apps/desktop/src/components/PdfViewer.tsx) 落地（[reader-navigation-plan.md](reader-navigation-plan.md) 顶部状态行滞后于代码）。本规划不重复造目录箭头，只在 S3 沿用其规划节奏继续抽离共享工具栏展示组件。

### 1.2 已核实的 7 项具体缺陷

1. **`Ctrl+1` / `Ctrl+2` 双触发**：[PdfViewer.tsx](../apps/desktop/src/components/PdfViewer.tsx) 在 `window` 上监听 `Ctrl+1` / `Ctrl+2` 做适宽 / 适页，[App.tsx](../apps/desktop/src/App.tsx) 用同一组键切换第 1/2 标签页，两边都只调用 `preventDefault()` 而未互斥，多标签下同时触发。
2. **`F5` 打断 PPTX 演示**：[App.tsx](../apps/desktop/src/App.tsx) 仅放行 `curTab?.viewer_kind !== 'pdf'`，遗漏 [PptxStageView.tsx](../apps/desktop/src/components/office/PptxStageView.tsx) 的 `F5` 演示模式，按 `F5` 会触发外壳重载标签。
3. **图片 `Ctrl++` / `Ctrl+-` 失效与 `Ctrl+0` 分裂**：[ImageViewer.tsx](../apps/desktop/src/components/ImageViewer.tsx) 提前 `if (mod || e.altKey) return` 吃掉了 `Ctrl++/-`；`Ctrl+0` 在图片是适应窗口、在 PDF 是 100%、在文本是 14px。
4. **EPUB 缺失基础快捷键**：流式模式有 `Ctrl+0` 重置字号，缺少 `Ctrl++` / `Ctrl+-`；[EpubViewerMenu.tsx](../apps/desktop/src/components/epub/EpubViewerMenu.tsx) 已有打印按钮，但缺少 `Ctrl+P`。
5. **右键文件动作残缺**：外壳右键菜单缺少“复制路径”；`ImageContextMenu` 阻断冒泡后缺少外壳已有的“刷新”、“用默认软件打开”与“关闭标签”；文本/PDF 选区/JSON 局部右键同样缺少文件动作组。
6. **图标语义撞车**：外壳顶栏的命令面板按钮（`Ctrl+K`）与文档查找按钮（`Ctrl+F`）共用完全相同的 `IconSearch` 放大镜图标。
7. **`Escape` 尚未严格分层**：[App.tsx](../apps/desktop/src/App.tsx) 按 `Escape` 会一次性关闭命令面板、设置弹窗、顶栏菜单与右键菜单；PDF 虽有内部关闭顺序，但未阻断外壳侧状态同步清理。

---

## 2. 架构约束与设计取舍（贴合既有外壳）

当前外壳经过刻意的性能隔离设计：
- [ShellSlots.tsx](../apps/desktop/src/components/ShellSlots.tsx) 将文档工具栏与状态栏从查看器 Portal 出去，避免外壳 Toast/菜单重绘带动查看器重渲染；
- [ActiveViewerHost.tsx](../apps/desktop/src/viewers/ActiveViewerHost.tsx) 按 `doc_id` 记忆化；
- [CommandPalette.tsx](../apps/desktop/src/components/CommandPalette.tsx) 关闭时不构建条目列表；
- [viewportFitRegistry.ts](../apps/desktop/src/utils/viewportFitRegistry.ts) 仅按 `docId` 保存极小的适配回调句柄；
- `openTab` 按 URI 去重，一份文件对应一个 `doc_id` 与一个引擎会话。

**为什么不采用大而全的 `ViewerActionController` 订阅总线**：将缩放、翻页、查找、旋转、打印、分屏等 20 余项方法收进单一响应对象并让外壳/命令面板订阅，会在缩放标签每次变化时触发 `notify`，把已经避开的外壳重绘拉回来；工具栏原本就写在各查看器内部并通过 Portal 挂到外壳，没必要把 UI 状态抽回外壳。

**收口后的薄架构方案**：

1. **四层捕获阶段键盘分发管线（扩展 [shortcut.ts](../apps/desktop/src/utils/shortcut.ts)）**：
   外壳在 `window` **捕获阶段**建立单一按键分发入口，严格按以下四层顺序裁决，从结构上杜绝浮层穿透、输入法误吞与外壳保留键被未来代码劫持：
   1. **IME 守卫**：检测到输入法组合态（`e.isComposing || e.keyCode === 229`）一律直接放行，不拦截。
   2. **外壳阻断态优先**：当命令面板（`Ctrl+K`）、设置弹窗、模态框或右键上下文菜单打开时，跳过底层查看器 `tryHandleKey`，仅允许 `Escape` 退栈及浮层自身交互键位。
   3. **外壳保留键白名单**：`Ctrl+1..9`、`Ctrl+Tab`、`Ctrl+W`、`Ctrl+O`、`Ctrl+R`、`Ctrl+K`、`F11` 等全局不可覆盖键由外壳优先消费，不再交给查看器抢占。
   4. **编辑态守卫 + 查看器 `tryHandleKey`**：先通过事件原始目标判断编辑态（`<input>` / `<textarea>` / `<select>` / `contentEditable`）——处于编辑态时屏蔽无修饰单键（`+`、`-`、`R`、`[`、`]`、`1` 等），仅放行允许穿透的修饰/功能键（`Escape`、`F3`、`Ctrl+F`、`Ctrl+P` 等）；随后交由当前焦点查看器注册的 `tryHandleKey(e): boolean` 处理，返回 `true` 则外壳停手。
   - **子模式动态路由**：同一 `docId` 运行期会切换子模式（Markdown 阅读/源码、JSON 树/源码、EPUB 回流/固定版式、Office 的 DOCX/XLSX/PPTX），查看器须随当前活动子视图更新 `tryHandleKey` 实现（或内部路由到当前子视图），不能静态绑定在初次挂载态。
   - **一次性清空旧监听**：S1 **一次性清空五大查看器散挂在 `window` 上的 `keydown` 监听**，全部收敛至 `tryHandleKey`，不留“捕获总分发 + 遗留冒泡监听并存”的过渡灰态（这也是未来多栏分屏不双触发的前提）。
2. **EPUB 沙箱 `iframe` 按键桥接与原始目标识别**：
   - 经核实，[epubFrameDocument.ts](../apps/desktop/src/components/epub/epubFrameDocument.ts) 的 `bridgeEpubFrameEvents` **已实现**书内 `iframe` 的 `keydown` / `keyup` 向父文档的同步合成转发（保留 `isComposing`、`bubbles: true`，且当 `copy.defaultPrevented` 为 `true` 时同步取消原事件），父 `window` 捕获阶段可直接收到，**无需额外引入 `postMessage` 桥**。
   - **唯一盲区在于事件目标**：合成转发事件的 `e.target` 指向 `parentDoc` 而非 `iframe` 内的实际焦点元素；因此 `shortcut.ts` 的 `isEditableTarget` **必须通过 `originalTargetOf(e)` 取回原始目标**，并在消费按键时确保调用 `e.preventDefault()` 阻止 WebView 默认行为。
3. **严格单层 `Escape` 退栈（`registerDismissible`）与原生全屏边界**：
   - 在 `shortcut.ts` 配套极轻量关闭栈 `registerDismissible(priority, () => boolean)`（仅在浮层/弹出层挂载或展开时注册、关闭时反注册，**不触发任何 React 重渲染**），彻底解决通过 `ShellSlots` Portal 渲染的两侧弹出层状态分裂问题。
   - 按 1–5 严格优先级依次询问并命中首个返回 `true` 即停止：**① 模态对话框 → ② 右键上下文菜单 → ③ 顶栏与查看器弹出层（文件/视图/标签/更多/调色/EPUB `Aa`） → ④ 查看器内部查找/定位条 → ⑤ 演示/禅模式**。
   - **原生全屏竞态边界（源码核实）**：当前仅 [PdfPresentationOverlay.tsx](../apps/desktop/src/components/pdf/PdfPresentationOverlay.tsx) 调用了 Web Fullscreen API（`requestFullscreen` + `fullscreenchange`）；原生全屏下按 `Escape` 会由浏览器直接退出全屏并同步结束演示。而 [PptxStageView.tsx](../apps/desktop/src/components/office/PptxStageView.tsx) 演示与全局 `zenMode`（`F11`）均为纯 CSS 层，完全受五层 `Escape` 退栈控制。
4. **命令面板按需拉取**：
   - 保持 [CommandPalette.tsx](../apps/desktop/src/components/CommandPalette.tsx) 关闭时零构建；仅在打开瞬间询问当前查看器可执行动作，绝不为标签栏或按钮订阅高频缩放状态。
5. **共享展示组件而非大契约**：
   - 只抽离真正复用的 UI 片段：共享文件动作组组件（S2），以及按 [reader-navigation-plan.md](reader-navigation-plan.md) 推进到 PDF 时抽离的缩放胶囊与 `⋯` 菜单（S3）。

---

## 3. 明确不做与越界项清单（防范围蔓延）

以下设想经架构核对后**移出本规划**或**明确不做**，避免越出「只改前端、不动 Rust」边界或与既有路线撞车：

| 排除项 | 原因与约束 | 后续归属 |
| :--- | :--- | :--- |
| **跨文件双栏分屏与同文件双开（原 S5）** | `openTab` 按 URI 去重、全应用单 `activeDocId`、单 `menuSlot`、多查看器 `window` 监听；PDF+PDF 双倍光栅、EPUB 双倍沙箱 iframe，且与 PDF/EPUB 文档内分屏嵌套会变成四视口；跨格式无共同滚动坐标；同文件双开需二号会话或双套视图状态，越出前端边界。 | **移出本规划，另立独立 ADR**。首版约束：最多并排两个已打开的**不同文档**、不嵌套文档内分屏、不做同步滚动；同文件双开须先改引擎/存储会话模型。 |
| **窗口聚焦时比对 `mtime` / `size` 提示刷新** | 前端无跨格式通用 `stat` 命令（仅文本引擎内部为日志尾随看过 `mtime`），新增跨格式文件探测需扩展 Rust 平台命令。 | 不纳入本轮，维持 `Ctrl+R` 手动刷新。 |
| **五个查看器一口气强改五段固定顶栏** | 与 [reader-navigation-plan.md](reader-navigation-plan.md) 渐进抽离节奏相悖，且与 [epub-reader-roadmap.md](epub-reader-roadmap.md) 待确认的切片 G（搜索）、J（排版）冲突；强行限制“最多 2 个主模式”会压扁 EPUB `Aa` 与日志过滤/直方图。 | 按 S3 一次只接一个查看器（PDF 或图片）并抽离共享展示组件。 |
| **XLSX 缩放 (`Ctrl++/-`)** | 表格 Canvas 涉及单元格命中测试、冻结首行像素偏移与列宽重算，不是简单接线。 | 单独排期，不混入本轮快捷键收口。 |
| **右键菜单「六合一」删除局部菜单组件** | 直接删除 `TextContextMenu`、`ImageContextMenu`、`PdfSelectionContextMenu`、`EpubSelectionMenu` 与 JSON 节点菜单会牵连改写大量现有右键测试，与用户收益不成比例。 | S2 改为抽出一组共享文件动作，在各右键菜单内共同渲染，选区动作保留在原菜单顶部。 |
| **新增 `Ctrl+Alt+1/2/3` 适配和弦** | 适宽/适页/100% 已在缩放菜单与命令面板中；Windows 下 `Ctrl+Alt` 接近 `AltGr`，非美式键盘易误触。 | 不新增；S0 直接卸掉 PDF 的 `Ctrl+1/2` 即可。 |
| **`Ctrl+Shift+O` 绑定“用默认软件打开”** | 会占掉代码大纲（Outline）的行业常见快捷键。 | “用默认软件打开”留在文件菜单、右键与命令面板。 |
| **强行统一旋转键为 `Alt+[` / `Alt+]`** | `[` / `]` 依赖键盘布局；维持图片 `R`/`Shift+R`、PDF `[`/`]` 可避免提示与实际键位不符。 | 本轮不改旋转快捷键。 |
| **拉通裸 `Home` / `End` 行为** | 文本当前是 `Ctrl+Home`/`Ctrl+End` 到首尾，图片是首/末张，PDF 是首/末页；拉通裸键会破坏文本既有用例。 | 保持各格式现有语义。 |
| **合并图片缩放 HUD 到 `shellToast`** | 图片缩放 HUD 跟随光标附近即时反馈，角落 Toast 适合复制路径、刷新完成等结果通知。 | 两者定位不同，不强行合并。 |
| **快捷键速查表、`Ctrl+/`、命令面板全量灌入、通用属性弹窗** | 增加 i18n 与状态维护面，偏离本轮核心痛点。 | 暂不纳入 S0–S4。 |

---

## 4. 分切片迭代路线与验收标准（S0–S4）

每个切片遵循 [AGENTS.md](../AGENTS.md) §8 三段门禁（Gate 1 确认 → Gate 2 单切片施工 → Gate 3 代码组织报告 + QA 验收）。**S0 不依赖任何新架构，确认后可立即开工。**

| 切片 | 做什么 | 明确不做 | 涉及核心模块 | QA 核心验收点 |
| :--- | :--- | :--- | :--- | :--- |
| **S0** | 1. **统一 `Ctrl+R` 为全格式唯一刷新、`F5` 为沉浸全屏/演示**：仅 `curTab?.viewer_kind === 'pdf' \|\| (curTab?.viewer_kind === 'office' && curTab.metadata.mime_or_ext.toLowerCase() === 'pptx')` 按 `F5` 进演示模式（核实 [provider.rs](../crates/omniview-viewer-office/src/provider.rs) 与 [session.rs](../crates/omniview-viewer-office/src/session.rs)）；其余活跃文档按 `F5` 切换 `zenMode` 全屏阅读（`Esc` 或再按 `F5` 退出），Home 页按 `F5` 仅阻止 WebView2 刷页；<br>2. PDF 卸掉 `Ctrl+1` / `Ctrl+2`；<br>3. 命令面板图标替换（不再共用 `IconSearch`）；<br>4. 外壳 `fileContextMenu` 补“复制文件路径”；<br>5. `ImageContextMenu` 补齐“刷新”、“用默认软件打开”、“关闭标签”，并将这组文件动作写为轻量独立辅助块/数据列表供 S2 直接复用。 | 不引入新注册表、不改顶栏菜单栏结构 | `App.tsx`、`PdfViewer.tsx`、`Icons.tsx`、`ImageContextMenu.tsx`、`ImageViewer.tsx` | 1. 多标签下在 PDF 按 `Ctrl+1/2` 仅切换标签，不再改变缩放/适配；<br>2. PDF/PPTX 按 `F5` 进演示，DOCX/图片/文本等按 `F5` 切换 `zenMode` 全屏且不重载（`Esc`/`F5` 退出），所有格式按 `Ctrl+R` 刷新；<br>3. 命令面板按钮与查找按钮图标不同；<br>4. 外壳右键含“复制文件路径”；图片右键含刷新、默认软件、复制路径、所在目录、关闭标签。 |
| **S1** | 1. 扩展 `shortcut.ts`，落地**四层捕获阶段分发管线** + `tryHandleKey` + **`registerDismissible` 五层单层 `Escape` 退栈**；**一次性清空五大查看器散挂的 `window` `keydown` 监听**；`isEditableTarget` 识别 `originalTargetOf(e)`（覆盖 EPUB `iframe`）；<br>2. 外壳接管全局 `F11` 禅模式（全格式统一，与 PDF/PPTX 的 `F5` 演示模式互补）；<br>3. 为已有缩放/字号的视图补齐 `Ctrl++` / `Ctrl+-`：图片、EPUB 流式、DOCX、PPTX；<br>4. 统一 `Ctrl+0`：按下方《`defaultFitMode` 回退映射表》重置，100% 留在缩放菜单与命令面板。 | 不做快捷键速查表、不向命令面板灌入全量命令、不做 `Ctrl+Alt+1/2/3`、不做 XLSX 缩放；Snapshot 独立窗口排除在外 | `shortcut.ts`、`App.tsx`、五大查看器键盘处理逻辑、`shortcut.test.ts` | 1. 图片、EPUB 流式（含焦点在 `iframe` 内）、DOCX、PPTX 均可用 `Ctrl++/-` 缩放；<br>2. `Ctrl+0` 严格遵循映射表；`F11` 全格式进出禅模式；<br>3. IME 组合态与输入框内单键不误触；浮层/菜单/查找/禅模式多层叠加时按 `Esc` 每次仅关最顶层（PDF 全屏演示 `Esc` 由浏览器退出全屏并同步退出演示）；<br>4. `shortcut.test.ts` 显式覆盖 `=`/`+`/`NumpadAdd`/`NumpadSubtract`/`Numpad0`、macOS `metaKey`、`isComposing`、`originalTargetOf` 与必调 `preventDefault()`。 |
| **S2** | 抽出一组共享文件动作展示组件（显式 props/回调接入，禁止订阅 `appStore`），外壳右键菜单与各查看器右键菜单共同渲染；**区分空白/对象右键与文本选区/节点右键密度**（选区菜单保留高频选区动作在顶部，用明确分割线隔离，且慎重处理“关闭标签”防误触）。 | **不删除** `TextContextMenu`、`ImageContextMenu`、`PdfSelectionContextMenu`、`EpubSelectionMenu` 与 JSON 节点菜单，不改动原有选区动作位置 | S0 轻量文件动作升级为共享组件；接入 `App.tsx` 及各查看器右键菜单 | 1. 空白/对象右键均展示完整文件动作组；<br>2. 选区/节点菜单顶部选区动作完整保留，不因“关闭标签”平铺导致误点或视口裁剪异常；<br>3. 共享组件纯 props 驱动，不破坏 `ShellSlots` 渲染隔离；既有右键测试无回归。 |
| **S3** | 延续 [reader-navigation-plan.md](reader-navigation-plan.md)，本片**锁定 PDF 为唯一试点**（PDF 同时具备缩放胶囊、`⋯` 菜单、边缘目录箭头和最严苛的 5 组控件宽度压力），顺势抽离共享缩放胶囊与 `⋯` 更多菜单展示组件；左侧通用区维持现有图标密度，不新增重置、分屏、所在目录、默认软件、命令面板常驻图标。 | 不一次改完五个查看器；不把 EPUB `Aa` 与日志过滤/直方图压扁进两个主模式槽 | `PdfViewer.tsx`、`PdfViewerControls.tsx`、共享缩放胶囊与 `⋯` 组件、`locales/*/common.json` | 1. PDF 与 Markdown 共享一致的 `.ov-md-tool` 悬停/聚焦提示与 `⋯` 样式；<br>2. `layoutGuard.test.tsx` 覆盖超长标题、5 组控件与窄窗布局；<br>3. 7 语种词典 key 与 ICU 占位符校验通过。 |
| **S4** | 1. `F3` / `Shift+F3` 绑定到已有查找能力的视图（Text/MD/JSON/CSV/Log、EPUB、Office 与 PDF 对齐）：**有历史关键词时直接定位下一处/上一处并展开查找栏，无关键词时等同 `Ctrl+F` 聚焦查找框**；<br>2. `Ctrl+P` 绑定到已有打印能力的视图（补齐 EPUB、DOCX）：**复用既有顶栏打印回调并调用 `preventDefault()`**，禁止触发浏览器打印整个桌面外壳；<br>3. `Alt+Enter` 绑定到已有属性/EXIF 面板的视图（PDF、EPUB、图片）；<br>4. 规范状态栏分工：外壳固定展示「格式 \| 体积 \| 耗时」，查看器只填位置与比例（窄窗先隐 `耗时` 与次要徽章，保住 `格式`、`体积` 与位置/比例）。 | 不做通用属性弹窗、不做窗口聚焦文件变更探测、不合并图片 HUD 到 `shellToast` | `App.tsx`、各具备对应能力的查看器状态栏与按键分支 | 1. 查找栏关闭且有历史词时按 `F3` 直接展开并下跳；无词时聚焦查找框；<br>2. EPUB、DOCX 按 `Ctrl+P` 走正文打印管线且不打印外壳；<br>3. PDF、EPUB、图片按 `Alt+Enter` 打开属性/EXIF；<br>4. 所有格式状态栏左侧固定展示一致，窄窗降级无溢出。 |
| **S5** | **已移出本规划**（见第 3 节）。 | 不写进 S0–S4 验收 | 独立 ADR（待立项） | 独立 ADR 立项时定义：双不同已打开文档并排、无嵌套、无同步滚动。 |

#### 附：S1 `Ctrl+0` 跨查看器映射与 `defaultFitMode` 回退表

| 查看器 / 子视图 | `defaultFitMode = 'auto'` | `'fit_width'` | `'fit_page'` | `'actual_size'` |
| :--- | :--- | :--- | :--- | :--- |
| **PDF** | `100%` | 适合宽度 | 适合页面 | `100%` |
| **图片**（原生已支持适宽） | 适应窗口 | 适合宽度 | 适应窗口 | `100%` |
| **PPTX**（仅适应舞台） | `zoomFactor = 1`（适应舞台） | 回退 `zoomFactor = 1` | `zoomFactor = 1` | 回退 `zoomFactor = 1` |
| **EPUB 固定版式** | `'fit'`（适应舞台） | 回退 `'fit'` | `'fit'` | `100%`（`1.0`） |
| **DOCX** | `docxZoom = 1`（宽度保持 `defaultFitMode`） | `docxZoom = 1` | `docxZoom = 1` | `docxZoom = 1` |
| **文本 / MD / EPUB 流式** | 重置默认字号（`14px` / `DEFAULT_EPUB_FONT_SIZE`） | 重置默认字号 | 重置默认字号 | 重置默认字号 |

---

## 5. 收敛后的已对齐决策与推进节奏（Gate 1 确认）

1. **`Ctrl+0` 语义**：空间类视图按上表走设置里已有的 `defaultFitMode`（`100%` 实际大小留在缩放菜单与命令面板）；文本与 EPUB 回流重置默认字号。不新增 `Ctrl+Alt+1/2/3`。
2. **右键菜单策略**：抽取共享文件动作组件并接入外壳与各查看器右键菜单；保留各格式的选区/节点菜单，不做“六合一删组件”。（S2 开工前仅需快速拍板一处细节：文本/PDF/EPUB 选区右键中是否隐藏或次级收纳“关闭标签”。）
3. **分屏、旋转键与左侧密度**：本轮不动。跨文档双栏另开独立 ADR；旋转键保持图片 `R`/`Shift+R`、PDF `[`/`]`；左侧通用区保持当前图标密度（是否新增“所在目录/默认软件”图标留待 S3 后视空间再定）；不做窗口聚焦 `mtime` 检测。
4. **试点锁定**：S3 明确以 **PDF** 为唯一试点抽离共享缩放胶囊与 `⋯` 菜单。
5. **刷新与全屏键位（S0 已对齐落地）**：`Ctrl+R` 为全格式唯一刷新快捷键；`F5` 统一作为全格式沉浸展示/全屏键（PDF 与 PPTX 进入演示模式，其余活跃文档切换 `zenMode` 禅模式，Home 仅阻止刷页）；`F11` 在 S1 收口至全格式禅模式（与 PDF/PPTX 的 `F5` 演示互补）。

> **完成情况**：S0（`c7a3f02`）、S1（`a80ec68`）、S2（`32dcec9`）、S3（`1ae20db`）与 S4 均已按本规划完成落地与自动化验收；S5（跨文档双栏分屏）保持移出本规划、待另立独立 ADR。
