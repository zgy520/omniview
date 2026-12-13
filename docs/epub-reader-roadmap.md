# EPUB 阅读器：后续优化路线

> 盘点日期：2026-12-13；已提交基线：`16bad49`（I1–K 已落地）+ 本次 Phase 1 加固切片（CJK 书籍衬线回退规则）。各主要切片状态已更新如下；未来新增扩展（如 Phase 2+ 或朗读引擎）仍须按 AGENTS.md §8 先确认范围、关键方案与依赖预算。
>
> 相关文档：[ADR-006](adr/006-epub-chapter-transport-and-iframe-isolation.md)（章节传输与 iframe 隔离）、[ipc-migration-roadmap.md](ipc-migration-roadmap.md) M6（`epub.*` 生成类型）、[reader-navigation-plan.md](reader-navigation-plan.md)、[phase1-design.md](phase1-design.md)。

## 1. 已完成基线

| 切片 | 提交 | 内容 |
| --- | --- | --- |
| A | `8c0e1b3` | 崩溃、隐私与版式检测修复 |
| B | `4e2b34a` | 出版社样式三层 CSS layer、`<ov-html>／<ov-body>` 根属性包装、字号归一化、脚注弹窗 |
| C1 | `d36cb82` | `EpubViewer` 拆分为阅读器 hooks 与舞台／菜单组件 |
| C2a | `3cb0e12` | 章节正文与 CSS 改走 `omniview-epub://<doc>/<spine_href>?ov=body\|css`，IPC 只返回元数据 |
| C2b | `3cb0e12` / `3c98cc3` | 每个显示中的章节文档放进独立沙箱 iframe（书专用 CSP、事件桥、坐标换算、框架打印） |
| I1 | `6f10380` | 缓存会话隔离、单飞去重与资源健壮性 |
| D | `ed37aaa` | 标准 EPUB CFI 锚点 v2、精确字符级恢复与书签迁移 |
| F | `4e5f65d` | 汉字直排、RTL、漫画固定版式对页方向与跨卷跳转 |
| E | `b60c4d2` | 进度持久化、章节导航历史与快捷键增强 |
| G | `2aa83a2` | 书内全文搜索与字符区间精确高亮 |
| H1 | `5ea5f1d` | 键盘无障碍与读屏语义收口（含 CJK 字体回退增强） |
| I2 / J / K | `16bad49` | 大书性能优化、排版/阅读默认值偏好、DRM 识别与兼容清洗收口 |

## 2. 阶段边界

当前为 Phase 1（纯只读）。以下能力只记录，**不在本路线内实施**，需用户批准进入相应阶段：

- 高亮、批注、笔记及其导出（Phase 2／3，"统一锚点笔记"属 Phase 3）；
- 阅读进度、书签的跨设备同步（Phase 3）；
- 跨书全文检索（SQLite FTS5，Phase 3）；
- AI 问答、摘要（Phase 4）；
- DRM 解密（不做，只做识别与提示，见切片 K）。

切片 D 的锚点 v2 要为上述能力提供稳定锚点，但不编写写回或同步代码。

## 3. 优先级与建议顺序

优先级：**P0** 正确性或数据风险；**P1** 与主流阅读器的主要体验差距；**P2** 增强。

| 顺序 | 切片 | 目标 | 优先级 | 依赖／执行条件 | 状态 |
| --- | --- | --- | --- | --- | --- |
| 1 | I1 | 缓存正确性、并发加载、测试静默通过、样本补齐 | P0 | 无；改动小、风险低，建议先做 | 已完成 (`6f10380`) |
| 2 | D | 锚点模型 v2 与标准 CFI、精确恢复 | P0 | 涉及锚点契约，需先更新 architecture.md 或新 ADR | 已完成 (`ed37aaa`) |
| 3 | E | 进度、导航与交互 | P1 | D 完成（精确定位、历史记录依赖锚点） | 已完成 (`b60c4d2`) |
| 4 | F | CJK、RTL、漫画与固定版式 | P0／P1 | I1 补齐漫画、`vertical-lr`、RTL 样本 | 已完成 (`4e5f65d`) |
| 5 | G | 书内搜索 | P1 | D 完成（命中定位用新锚点）；Unicode 归一化如需新依赖须审批 | 已完成 (`2aa83a2`) |
| 6 | J | 排版与阅读设置 | P2 | 全局默认值复用 `prefs_get`／`prefs_set` | 已完成 (`16bad49`) |
| 7 | H | 无障碍与朗读 | P1／P2 | H1 无障碍已落地；朗读仍为未来独立功能 | H1 已完成 (`5ea5f1d`) |
| 8 | K | 内容兼容、元数据与安全收口 | P2 | 放宽清洗规则须逐项安全评审 | 已完成 (`16bad49`) |
| 9 | I2 | 性能深化与基准 | P1 | 先建立基准数据，再按数据决定 | 已完成 (`16bad49`) |

每次只推进一个已确认切片。IPC M6（`epub.*` 4 个动作的生成类型）建议排在 D 之后：D 可能改变 `epub.resolve_cfi` 与锚点 DTO。

## 4. 各切片现状与拟做

### I1 — 缓存正确性、并发加载与测试收口（P0）

**现状**

- **重启后可能显示上一本书的图片**：书内资源响应为 `Cache-Control: private, max-age=300`（`apps/desktop/src-tauri/src/protocols.rs` 的 `epub_cache_control`），而文档 ID 每次启动从 1 开始（`omniview-engine` 的 `next_doc_id`）。资源 URL 不含会话随机数或内容指纹，5 分钟内同一路径（如 `omniview-epub.localhost/1/OEBPS/images/cover.jpg`）可能命中上一本书的缓存。章节正文与 CSS 已是 `no-store`，资源未处理。
- **首次加载同一章节最多处理三遍**：前端并行请求元数据、正文、CSS（`services/epubClient.ts`），`read_chapter` 处理期间不持缓存锁（`omniview-viewer-epub/src/session.rs`），三个请求都会各自解码、清洗。
- **超过 4 MB 的章节从不缓存**：缓存上限 6 章／8 MB，单章超过一半即不入缓存（`ChapterLruCache`），每次请求都重新处理，与 ADR-006"正文和 CSS 一起生成、一起缓存"不符。
- `read_chapter` 不看 spine 项的 media type，图片或 SVG 作为 spine 项时会按 XHTML 解码。
- **集成测试缺样本时静默通过**：`crates/omniview-wiring/tests/engine_integration.rs` 多处 `if !dir.exists() { return; }`（EPUB、PDF、文本、图片都有）。CI 会先生成样本，因此只影响本地运行，但会把"没跑"误报成"通过"。
- **样本缺口**：`tests/generators/epub_gen.py` 没有固定版式、漫画对页、`vertical-lr`、EPUB 2／仅 NCX、Adobe 字体混淆、DRM、媒体叠加（SMIL）、非 UTF-8 章节、超大章节和大书；`profile`／`seed` 参数被忽略，bench 下也没有大书。`media_av_sample` 没有任何测试打开。

**拟做**

- 资源 URL 加会话随机数（与 PDF 页面 URL 的 `ASSET_SESSION_NONCE` 一致）或内容指纹，必要时改为 `no-store`／ETag。
- `read_chapter` 增加同章节的单飞（in-flight 去重），大章节改为单独的缓存策略。
- 按 media type 处理非 XHTML 的 spine 项。
- 缺样本时测试失败并提示运行生成器，或在测试内自生成最小样本；不再静默返回。
- 补齐上述样本，`bench` 档生成大书与超大章节。

**验收**：重启后打开另一本同路径资源的书不串图；并发三请求只处理一次（计数断言）；缺样本时测试明确失败；新样本被至少一个测试打开。

### D — 锚点模型 v2 与标准 CFI（P0）

**现状**

- **CFI 不是标准 EPUB CFI**：格式为 `epubcfi(/6/{2(i+1)}!/4/{block}[:{off}])`，`/4/` 之后是阅读器自己的 `data-ov-block` 计数，不是元素步进，也没有文本断言（`omniview-viewer-epub/src/cfi.rs`；前端 `epubPagination.ts` 的 `formatEpubCfi` 另写一份）。其他阅读器的 CFI 只能定位到章节。
- **块编号脆弱**：块由清洗后的文本扫描标注（`sanitize.rs` 的 `annotate_blocks_for_cfi`、`annotate_leaf_div_blocks`），清洗规则任何变化都会静默改号，没有版本号，也没有漂移检测。
- **书中自带的 `data-ov-block` 会被保留**：该属性在清洗白名单内（`sanitize.rs` 通用属性），且先清洗后标注；书里 `<span data-ov-block="5">` 之类的值会留下，可能误导定位与搜索。
- **静默回退**：`resolve_cfi` 只解析字符串；无法解析或章节越界时返回第 0 章第 0 块，没有错误（`session.rs`）。书签预览只在章节或文件缺失时标记 `stale`。
- **字符偏移口径不一**：前端采集用 `Range.toString()`（UTF-16，包含 `<rt>`），前端定位跳过 `rt`／`rp`；Rust 按 Unicode 字符计、排除 `rt` 并折叠空白（`search.rs`）。
- **恢复只到块首**：加载章节时 `pageIndex` 归零（`useEpubChapterLoader.ts`），保存的 `pageIndex` 与滚动比例基本未用；保存的位置不含字符偏移（`useEpubPersistence.ts`）；书签跳转忽略解析出的 `char_offset`（`useEpubBookmarks.ts`）。长段落中间的位置会丢失。
- **重排后部分设置不重新锚定**：布局快照只比较字号、行高、页边距、字体、样式模式、对齐、断字、行宽、书写方向和舞台尺寸（`useEpubLayout.ts`）；段距、字重、脚注显示、孤字收紧、代码行号变化后沿用旧页或旧滚动位置，正文会漂移。
- **测试只比字符串**：跨重启恢复的集成测试只比较、解析 CFI 字符串，不验证落到哪一段。

**拟做**

- 定义锚点 v2：标准 EPUB CFI（元素步进、id 断言、文本节点内字符偏移，可选前后文断言）。在 Rust 侧由清洗前的原始 XHTML 计算与解析，或在清洗时保留原始路径映射；块号只作为缓存提示。
- 锚点带版本；读取旧 `/4/{block}` 格式时迁移，旧数据不丢。
- `resolve_cfi` 对无效或越界返回明确结果（错误码或 `stale` 标记），界面给出提示，不静默回到开头。
- 剥离书中自带的 `data-ov-block`，或改用书无法写入的属性名。
- 统一字符偏移口径（UTF-16 或 Unicode 标量二选一），明确 ruby 规则；前后端共用一组测试向量。
- 保存与恢复精确到字符：保存字符偏移，恢复时落到包含该字符的页或行；书签跳转使用字符偏移；所有影响排版的设置都触发重新锚定。

**依赖／门禁**：涉及 `AnchorCoordinate` 与 architecture.md 锚点契约，先更新 architecture.md 或拟定 ADR；优先不改 SQLite Schema（`view_state`、锚点为 JSON）。与 IPC M6 协调 `epub.resolve_cfi` DTO。

**验收**：标准 CFI 测试向量（id 断言、文本偏移、ruby、多字节字符、范围 CFI）；旧格式迁移；清洗规则变化后锚点不漂移；跨重启回到同一字符所在页；伪造 `data-ov-block` 不影响定位；切换段距、字重等设置后仍停在原段落。

### E — 进度、导航与交互（P1）

**现状**

- 页码只按章节计（"第 2 / 21 页"），没有全书页码或位置号；出版社印刷页码（page-list）只能在侧栏输入跳转，不显示当前印刷页。
- 没有剩余时间估计；进度取整到百分比，且计入非线性章节。
- 翻页没有动画，滚动偏移直接设置。
- 没有触摸、指针手势：事件桥只转发 `mousedown`（`epubFrameDocument.ts`），没有滑动翻页。
- 没有 Home／End、章首章尾快捷键；没有沉浸模式（PDF 已有演示模式）；点击页面中部无动作。
- 不支持跨章节连续滚动。
- 搜索跳转调用 `loadChapter`，不经 `navigateWithHistory`，"后退"回不到跳转前（`useEpubSearch.ts`）；历史只在内存保存 40 条，重开文档即丢失。

**拟做**

- 全书位置：按字符估算全书页码，或映射出版社 page-list，显示"印刷页 p. 42"。
- 剩余时间（本地按阅读速度估计，不上传）；可选排除非线性章节。
- 翻页动画，尊重 `prefers-reduced-motion`。
- 指针／触摸：滑动翻页、点击区、长按选择；事件桥补转发 pointer 事件（为平板壳预留）。
- Home／End 与章首章尾；沉浸模式（隐藏工具栏，点击中部呼出），与应用 Zen 模式协调。
- 搜索、脚注、交叉引用跳转统一进入历史；历史随 `view_state` 保存。
- 跨章节连续滚动工作量大，单独评估，不默认纳入。

**验收**：全书页码在字号变化后重新估算且当前位置不变；后退能回到搜索前；触摸滑动翻页（模拟 pointer 事件）；减少动态效果时无动画。

### F — CJK、RTL、漫画与固定版式（P0／P1）

**现状**

- `vertical-lr` 前端退回横排（`epubWritingMode.ts`），尽管 Rust 已能识别该提示（`writing_mode.rs`）。
- RTL 横排书的正文从右到左，但页序仍是从左到右（`EpubChapterStage.tsx` 中注明"for now"）；方向键和点击区没有镜像。
- **固定版式对页**：配对规则写死（封面单页，之后奇数页配下一页，当前页总在左侧，见 `useEpubChapterLoader.ts`、`EpubChapterStage.tsx`），忽略 `page-progression-direction` 与 spine `properties` 的 `page-spread-left／right／center`（`types/epub.ts` 中 `properties` 未被读取）。
- **推断缺陷（待样本验证）**：翻页方向为 RTL、语言非 RTL 的固定版式书（典型为日文漫画）会被判定为竖排；`stepPageOrChapter` 先进入竖排滚动分支，对页翻页可能失效（`useEpubNavigation.ts`）。
- Rust 未解析 `rendition:orientation`、`rendition:flow`、`rendition:viewport`、单项 spread 覆盖、单项 `layout-reflowable` 覆盖；固定版式页面尺寸没有 SVG `viewBox` 或图片尺寸兜底；书写方向提示忽略 `@media` 内的规则。
- **CJK 排版**：没有标点挤压（`text-spacing-trim`）、`text-autospace`、`hanging-punctuation`、纵中横（`text-combine-upright`，清洗器也不放行 `-webkit-text-combine`）、着重号（`text-emphasis`）、注音显隐与大小设置；孤字收紧跳过含 ruby、`br`、`img` 的段落。
- 书籍正文没有 CJK 字体回退链，也没有用户字体选择；`locales/manifest.json` 的字体栈只作用于界面。

**拟做**

- 支持 `vertical-lr`。
- RTL 翻页方向：页序、方向键、点击区按书的翻页方向镜像。
- 固定版式对页遵循翻页方向与 `page-spread-*`；修正漫画判定与翻页分支。
- 解析上述 rendition 属性，补页面尺寸兜底。
- CJK 排版开关（标点挤压、纵中横、注音显隐等）；清洗器按需放行 `text-combine-upright`、`text-emphasis`、`text-orientation` 等安全属性并加测试。
- 书籍正文的 CJK 字体回退链：数据驱动，不硬编码语言分支。

**验收**：`vertical-lr` 样本；RTL 阿拉伯语分页书的页序与按键；日文漫画对页（RTL、带 `page-spread-*`）翻页与配对；纵中横、注音开关在 Edge 真机截图核对。

### G — 书内搜索（P1）

**现状（Rust，`omniview-viewer-epub/src/search.rs`）**

- 搜索文本缓存是无上限的 HashMap，会保存整本书的文本。
- 单线程；没有进度事件或流式结果；截断时没有总数。取消只在 `request_id > 0` 时生效。
- 匹配不能跨块；正则的 `^`／`$` 锚定到块。
- **CJK**：源文件中的换行变成空格，跨行的词搜不到；全字匹配在相邻字符也是汉字时会拒绝 CJK 命中。
- 没有 Unicode 归一化、全角／半角、平假名／片假名、变音符号折叠；`to_lowercase` 不是完整的大小写折叠。
- 隐藏文本、脚注、SVG `<title>`／`<desc>` 会被搜索；`img alt` 不会。
- 每个命中都从块首数字符，长块多命中时为平方复杂度。

**现状（前端）**

- 搜索选项、搜索历史不保存。
- 结果摘要不突出匹配词（`match_text` 未使用）；结果列表最多 5000 行且未虚拟化。
- 高亮通过插入 `<mark>` 改动正文 DOM，每次切换命中都全部移除再插入；每章最多 500 个标记，超过后当前命中退回第一个标记。Markdown 阅读器已改用 CSS Custom Highlight API。
- 前端 JS 正则与全字判断可能与 Rust 结果不一致。

**拟做**

- Rust：搜索文本改为有上限的 LRU；进度事件与流式结果；返回总数；CJK 跨行拼接；预先计算字符偏移；`img alt` 纳入搜索（可选）。
- 归一化与折叠：全角 ASCII、假名折叠可自研；完整 Unicode 归一化如需 `unicode-normalization` 等新依赖，须按 AGENTS.md §2 提交 5 项说明审批。
- 前端：在 iframe 内用该文档的 `CSS.highlights` 高亮，不改 DOM；结果列表虚拟化；摘要突出匹配词；保存搜索选项与历史（`prefs_get`／`prefs_set`）。
- 跨书全文索引属 Phase 3，不在此列。

**验收**：大书搜索内存有上限；取消、截断与总数；跨行 CJK 词命中；超过 500 个命中时当前命中仍正确高亮；前后端命中数一致。

### H — 无障碍与朗读（P1／P2）

**现状**

- 搜索栏的大小写、全字、正则开关只有悬停提示，没有按下状态；上一个／下一个、"+"按钮没有可访问名称；状态文字不播报（`EpubSearchBar.tsx`）。
- 排版弹出层的开关没有 `aria-expanded`，弹出层不是 dialog；分段按钮大多没有按下状态（`EpubViewerMenu.tsx`、`EpubTypographyPopover.tsx`）。
- 侧栏页签没有 tab 语义（`EpubTocSidebar.tsx`）。
- 选区菜单标为 `role=menu`，但焦点不进入、不支持方向键，只能用右键打开（`EpubSelectionMenu.tsx`）。
- 模态对话框不捕获焦点；交叉引用预览只能鼠标悬停触发。
- 没有处理 `prefers-reduced-motion`、Windows 高对比度（forced colors）、`prefers-contrast`；对比度修正只在深色和棕褐主题运行。
- 清洗器去掉书中全部 `aria-*`、`ssml:*` 属性；不读取无障碍元数据（`conformsTo` 等）；不支持媒体叠加（SMIL）。
- 没有朗读（TTS）。

**拟做**

- 补齐上述 ARIA 语义、键盘打开选区菜单（Shift+F10／菜单键）与方向键导航、对话框焦点陷阱、交叉引用预览的键盘触发。
- 减少动态效果、强制颜色模式适配。
- 清洗器放行安全的 `aria-*`（如 `aria-label`、`aria-describedby`、`aria-hidden`）并加测试；属性面板显示无障碍元数据。
- 朗读：用浏览器原生 `speechSynthesis`（无新依赖），按句高亮并自动翻页。**隐私约束**：WebView2 可能提供在线语音，会把正文发往云端，违反"不上传未授权本地文档内容"；默认只用本地语音（`localService`），在线语音需用户显式同意。
- 媒体叠加（SMIL）列为 P2 候选。

**依赖／门禁**：朗读为新功能，须单独提交方案确认单。

**验收**：屏幕阅读器（讲述人）可读出工具栏按钮名称与状态；纯键盘完成搜索、选区菜单、脚注；高对比度模式可读；朗读只调用本地语音（测试断言）。

### J — 排版与阅读设置（P2）

**现状**：已有字号、三档行高、三档页边距、五种字体、出版社／简洁样式、对齐、断字、孤字收紧、行宽、段距、字重、代码行号、脚注显示、书写方向与步进、固定版式缩放与对页、四种主题。

**缺少**

- 自定义或导入字体；
- 字间距、词间距、段首缩进；
- 行高、页边距的连续调节，上下边距分开设置；
- 亮度、色温、自定义主题颜色；
- 栏数控制、页眉页脚选项、"全部重置"；
- **全局默认值**：所有设置都按书保存，新书从写死的初始值开始（`useEpubViewState.ts`），没有"设为默认"；
- 行宽只在单页与横排滚动中生效；
- 分屏忽略断字、行宽、页边距与孤字收紧（`EpubSplitPane.tsx`）；
- 脚注弹窗固定 13 px，不随阅读字号变化；
- 固定版式的缩放与对页设置不保存。

**拟做**：按上述缺口逐项补齐；全局默认值复用 `prefs_get`／`prefs_set`，不改 Schema；导入字体涉及文件读取与 CSP（`font-src`），单独评估。

**验收**：新书继承全局默认值，单书覆盖不影响其他书；分屏与主栏排版一致；设置变化后位置不变（依赖 D）。

### K — 内容兼容、元数据与安全收口（P2）

**现状**

- **清洗器去掉的内容**（`sanitize.rs`）：`picture`／`srcset`、`canvas`、SVG 的 `foreignObject`／滤镜／内部 `<style>`／动画、内层元素的 `xml:lang`、`ssml:*`（`iframe` 与表单应继续去掉）。
- **CSS**（`css.rs`）：丢弃 `@page`、`@namespace`、`@counter-style` 等 at 规则；`@media` 内的 `@import` 不展开；保留 `@keyframes` 但不放行 `animation*`，动画永远不运行；不放行 `top`／`left`／`inset`、`overflow-y`、`clip-path`、`filter`、`aspect-ratio`、多数 `grid-*`、`column-count` 等属性；白色背景与黑色文字在所有元素上都被去掉，而不仅是根元素；危险值检查为子串黑名单。
- **元数据与目录**（`opf.rs`）：landmarks 丢失 `epub:type`，无法定位"正文开始"；指向 spine 外的目录项被丢弃；不支持 NCX `navList`、nav `loi`／`lot`、`playOrder`、副标题与创作者角色、贡献者、丛书（`belongs-to-collection`）、通过 `<guide>` 的封面兜底。
- **DRM**：LCP、Adobe ADEPT、FairPlay 等加密只返回通用 `UnsupportedFormat`，参数为空（`font.rs`），界面无法提示"此书受 DRM 保护"。识别依赖 `.epub` 扩展名，不检查 `mimetype` 条目（`provider.rs`）。
- **ADR-006 遗留**：iframe 内 `position: fixed` 的链接仍能盖住阅读区，只是范围收窄。

**拟做**

- 书已进入沙箱 iframe 并有书专用 CSP（第二道防线），可逐项评估放宽上述 CSS 属性与元素（如固定版式的定位、`aspect-ratio`、`grid`），每项单独安全评审与测试；清洗器仍是第一道防线。
- 白色背景／黑色文字只在根元素去掉，其余交给对比度修正。
- 保留 landmarks 类型；补充元数据与目录类型。
- 新增 DRM 专用错误码与七语提示（不解密）；按 `mimetype` 条目识别。
- 评估在流式版面中限制 `position: fixed`／`sticky` 的覆盖范围。

**验收**：恶意样本（`hostile_css`、`malicious_xss`）仍全部拦截；放宽的属性有样本与截图核对；DRM 样本显示专用提示。

### I2 — 性能深化与基准（P1）

**现状**

- **Rust**
  - 缓存命中时整份复制 HTML 与 CSS 字符串；
  - 整个压缩包由一把互斥锁保护，读取大媒体会阻塞章节读取；
  - HTTP Range 请求会重新读取并复制整个条目（最大 512 MB）（`protocols.rs`）；
  - 混淆字体每次请求都重新解码；
  - 协议请求的 `request_id` 恒为 0，无法取消；
  - 超大章节约经历十次整文档处理与复制。
- **前端**
  - 滚动事件未节流，每次都重算可见块并更新 `scrollRatio`，导致整个阅读器重渲染（`useEpubScrollSync.ts`）；
  - `content-visibility: auto` 只用于滚动模式下 35 万字符以上的章节，分页模式不用；
  - 孤字收紧每段最多 4 次强制重排，设置变化后整章重跑并再触发一次分页；
  - 对比度修正同步执行，只检查前 3000 个节点，其余静默跳过；
  - 切换版式或书写方向会重建正文 DOM 并重跑全部装饰；
  - 跨章节脚注每次打开都用 `DOMParser` 解析整章；固定版式对页的伙伴页 HTML 每次渲染都重写；
  - 每次滚动停顿 600 ms 就发一次保存 IPC。
- **基准**：没有 EPUB 打开、首章、翻页延迟与内存的基准；jsdom 不做排版，真实分页、竖排、`content-visibility`、对比度计算都没有被测试覆盖。

**拟做**

- 先用 `tests/bench/` 建立基准（首章渲染、翻页、搜索、内存），再按数据决定优化项。
- Rust：`Arc<str>` 共享缓存内容、压缩包读取拆锁、Range 按需读取、解码后字体缓存、协议请求可取消。
- 前端：滚动按帧节流并拆分状态、分页模式评估 `content-visibility`、对比度修正与孤字收紧分帧或空闲执行、版式切换复用同一正文节点、跨章节脚注缓存解析结果。
- 真机冒烟：用 Edge headless + DevTools 协议跑真实阅读器（只用 Node 内置 `fetch`／`WebSocket`，不新增依赖），覆盖分页、竖排、点击区、滚轮、脚注、右键菜单；是否进入 CI 另行确认。

**验收**：基准数据纳入报告并设回归阈值；大章节滚动无掉帧（Edge 性能面板）；安装包体积不增加。

## 5. 横向事项

- **C2b 验收遗留**：在真实应用完成 Gate 3 人工清单；macOS／Linux（WebKit）验证滚动传递、焦点与打印；Windows 应用级 CSP 与框架内书籍资源加载的实测。
- **IPC M6**：`epub.get_book_info`、`epub.read_chapter`、`epub.resolve_cfi`、`epub.search` 的生成类型，建议在 D 之后实施（见 ipc-migration-roadmap.md）。
- **前端测试缺口**：布局守卫未覆盖搜索栏与结果、排版弹出层、分屏、选区菜单、页眉；没有点击区翻页、触摸、恢复精度、500 个标记上限、大章节的测试。
- **文档维护**：`reader-navigation-plan.md` 状态行仍写"其他格式仍为规划"，但 EPUB 的边缘目录已实现；ADR-006 注明 `digital-knowledge` 知识底座未检索，可用后补检索依据。
