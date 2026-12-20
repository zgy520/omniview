# OmniView Markdown 阅读器：渲染、安全与性能约定

文本查看器（`omniview-viewer-text`）把 Markdown 渲染为 HTML，由桌面阅读器显示。本文记录渲染输出、安全清洗、数学公式与阅读器性能的约定。资产路由以 [architecture.md](architecture.md) §3.1 为准；安全决策见 [ADR-003](adr/003-markdown-raw-html-and-remote-images.md) 与 [ADR-004](adr/004-markdown-parent-directory-images.md)。分段阅读与导航优化统一见 [Phase 1 总表](phase1-roadmap.md#markdown)。

## 排版结果

- `text/<doc_id>/md-html` 返回已清洗的 `text/html; charset=utf-8` 原始字节（已移除 JSON 动作 `text.render_markdown`）。
- 会话按内容版本缓存渲染结果（改编码、Tail 追加/替换即失效）；带 `?req=<id>` 时渲染可被 `request_cancel` 中止，被取消的结果不入缓存。
- 块级元素携带 0 起始的源码行号 `data-source-line`（脚注区除外），供阅读位置记忆与源码/排版双向同步；该位置以 `TabViewState.mdReaderAnchor` 存入 `view_state_json`，无需数据库迁移。

## 安全契约

- 原始 HTML 只经 `ammonia` 白名单保留（`details`/`summary`、`kbd`、`sup`/`sub`、带 `align` 的段落与图片、表格等）；脚本、事件属性、`style`（表格对齐除外）、嵌入与表单、非 `http`/`https`/`mailto` 链接一律清除；作者写的 `id` 与 `<a name>` 加前缀 `ov-md-user-`，作者 `class` 只保留渲染器自身的 `ov-md-*` / `language-*`。
- 只清洗"原始 HTML 区域"：从含首个原始标签的顶层块起，到原始标签重新配平的顶层块止（`<details>` 等跨块结构保持完整），区域外是渲染器自身输出、安全且原样保留；区域边界用私用区字符标记，标记数量或顺序与预期不符、或原始 HTML 位于脚注内时，退回整篇清洗。普通文档输出不变。
- 远程图片永不输出 `src`，URL 存于 `data-md-remote-src`，由阅读器在用户本次打开该文档时手动同意后才加载（仅 `https:`，选择不持久化）。
- 本地图片可引用上级目录（[ADR-004](adr/004-markdown-parent-directory-images.md)）：仅 `file:` 文档，最远到盘符根或网络共享根，越界即拒绝而非截断；渲染器把 `..` 规范化到路径开头，阅读器以 `omniview-asset://localhost/md-img/<doc_id>/<path>?up=N` 传递层数（URL 路径会消掉 `..`），`ResourceUri::resolve_relative_in_ancestor` 解析；路径中的 `:`（NTFS 数据流）与编码穿越一律拒绝。
- 裸网址、`www.` 与邮箱按 GFM 规则自动成链（另在中文/全角标点处截断），代码与已有链接内不转换。

## 数学公式

- `$…$`、`$$…$$`、`` $`…`$ `` 与 ```` ```math ```` 由 Rust 侧 `math-core` 转为 MathML Core，浏览器原生排版（系统数学字体，Windows 为 Cambria Math），前端零脚本；每个公式的 MathML 单独过同一白名单。
- 公式外层带 `data-md-tex`（原始 LaTeX，供"复制 LaTeX"）；无法转换或超过 4 KB 的公式保留源码并标 `data-md-math-error`，由阅读器显示本地化提示。
- 含中文且无 `\` 命令的行内 `$…$` 视为普通文字（如价格）。
- 公式在全文扫描完后统一转换：文档用到编号环境、`\tag`、`\label`、`\eqref`/`\ref` 或宏定义（`\newcommand`/`\renewcommand`/`\def`/`\let`）时整篇转换——编号按 AMS 规则全文连续（`$$` 与带星号环境不编号），引用可指向前后任意公式（`<a href="#ov-md-math-<label>">`，点击跳到该公式行并可后退），宏对后续公式生效；否则逐个转换，输出不变。
- 送入转换器前：`\ref` 按 `\eqref` 处理（显示带括号），非 ASCII 标签换成稳定的 ASCII 替身，重复的同名 `\newcommand` 改为 `\renewcommand`（后者覆盖），普通行间公式含 `\tag`/`\label` 时包进 `equation`；`data-md-tex` 始终保留作者原文。
- 整篇模式下失败而单独转换成功的公式用单独结果。
- 带编号的公式外层加 `ov-md-math-numbered`（整行显示，编号靠右），只含定义的公式加 `ov-md-math-defs`（不占空间）。

## 阅读器性能约定

- 渲染在释放存储读锁后进行（改动内容的渲染结果凭版本号不入缓存）。
- 阅读器对标签块与标题建立一次性有序索引（随 HTML 变化及 `<details>` 展开/收起重建），阅读位置记录/恢复与当前目录项都用二分查找，每次只测量 O(log n) 个元素；滚动处理每帧最多一次，先读完布局再写进度条（进度条用 `transform` 缩放，不触发排版）。
- 目录列表按条目集合记忆化为同一元素，当前项只在新旧两个条目上切换 `aria-current`，条目带 `content-visibility: auto`；恢复位置时的重排在一帧内合并，链接目标在一次恢复中只查找一次。
- 代码块语法高亮按需进行（进入视口附近时，打印前补齐），使用共享 CSS 类；代码块复制按钮由文章上的一个委托监听器处理，复制时才读取代码。
- 页内搜索输入停顿 120 ms 后执行：浏览器原生遍历文本节点（不逐元素回调），命中后再排除公式与界面子树，命中用 CSS Custom Highlight API（`::highlight(ov-md-hit)` / `ov-md-hit-active`）标出，不改 DOM；不支持该 API 的 WebView 退回 `<mark>`；含命中的代码块等搜索清除后再做语法高亮。
- 阅读视图中的查找不启动引擎全文件搜索，只在结果抽屉打开或切回源码视图时按当前查询补跑。
- 自动刷新拿到与当前完全相同的 HTML 时不做任何处理。
- **长文档模式**：排版 HTML 不少于 256 K 字符（约 100 KB Markdown）时，文章加 `ov-md-long`，部分顶层块使用 `content-visibility: auto`（屏幕外跳过排版与绘制，首次显示前按块类型估计高度、之后记住真实高度）。
  - 只有能承受其隐含包含（containment：裁剪绘制、阻止外边距穿透折叠）的块参与：不含块级公式的段落、标题、无序列表、代码块、表格、```` ```math ```` 块与分隔线；有序列表（编号可能超出缩进）、引用、提示框、`<details>`、脚注与原始 HTML 不参与。
  - 含行内公式的参与块可横向滚动（公式不能换行，避免被裁剪）；无序列表首末项的外边距置零以保持与普通模式相同的间距（3.8 MB 基准文档完整排版高度一致）。
  - 长文档中的页内跳转（目录、链接、`\eqref`、搜索命中、Alt+←/→）立即到位并在后续最多 6 帧内修正，直到不再移动（屏幕外块取得真实高度会挪动目标）；恢复阅读位置期间浏览器滚动锚定造成的移动不视为用户操作，只有用户输入才结束固定；打印时全部块可见。
- 以阅读视图打开时，排版 HTML 与源码首屏并行请求，状态栏打开耗时为"打开到含代码块标题的页面绘制完成"（处理完成后的第二帧）。
- 真实 Chromium 下的耗时用 `tests/bench/md_reader_bench.py`（无头 Edge，开发工具，不进 CI）测量。

## 分段懒渲染与跨段导航（MD-02 / MD-03）

超过预览上限（2,000 行 / 6 MiB）的大 Markdown 可从截断横幅进入分段浏览：后端单遍索引
（源上限 16 MiB 或 25 万行、最多 2,048 块、单块源上限 1 MiB，触限截断并提示，超大顶层
单元跳过但其后内容仍可达），前端只挂载视口 ± overscan 的块，渲染 HTML 进 8 MiB LRU
（窗口块钉住不淘汰）。块边界不拆围栏、表格、列表、公式与原始 HTML 容器；脚注按全篇
编号且只注入本段引用到的定义，宏按定义顺序生效，公式编号与跨段 `\eqref`（以 `<mtext><a href="#ov-md-math-…">`
保持可点击）与整篇一致，`data-source-line` 与标题 slug 保持全篇坐标。外部变更或编码切换后
按内容修订重新索引，`render_epoch` 不符的迟到块永不挂载。

MD-03 补齐跨段闭环：

- **全篇目录与页内跳转**：分段模式目录直接取 `text.md_index` 的全篇 `headings`，非标题锚点
  （公式标签、脚注引用/定义、作者 HTML `id`/`<a name>`）来自 `anchors`（上限 8,192）。
  点击目录或 `#fragment` 若目标位于未挂载段，先滚动挂载目标块再精确对齐并闪烁高亮；
  跳转前记录 `MarkdownReaderAnchor`，支持 `Alt+←` / `Alt+→` 与鼠标侧键跨段返回。
- **跨段查找**：`text.md_search` 在后端按可见文本语义扫描全部块（跳过非文本公式与
  `math` 代码块，按全局编号扫描块引用脚注定义，上限 2,000 条，`CancelToken` 可取消）；
  前端仅对当前已挂载块渲染高亮，按 `F3` / `Shift+F3` 跳至未挂载命中时自动挂载并激活
  对应 `block_hit_index`。
- **重排与重启恢复**：调整字号或页宽时重置旧实测高度并按 `(line, ratio)` 保持位置；
  `TabViewState.mdChunkedMode` 持久化分段模式，恢复目标行超过预览上限或片段不在预览 DOM
  时自动进入分段模式并落回原段。
- **有界完整打印**：分段模式或截断大文档打印时从第 0 块顺序组装至临时隐藏打印容器
  （上限 512 块 / 8 MiB HTML，支持 `Esc` 取消），印后立即卸载释放；若触及索引或打印上限，
  在纸面顶部显式输出截断行数提示，不静默遗漏后半段。
