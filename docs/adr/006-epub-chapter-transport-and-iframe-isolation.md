# 006. EPUB 章节的协议传输与 iframe 隔离

> 本文保留决策时的背景。章节隔离与 EPUB IPC 同源迁移均已落地，当前接口见 [IPC 契约](../ipc-contracts.md)，剩余优化与实机验证见 [Phase 1 总表](../phase1-roadmap.md#epub)。

- **状态**：Accepted（用户批准总体方向与 C2a，2026-12-11；C2b 确认单获批，2026-12-11，按下文"决策 2–6"实施）
- **范围**：`omniview-viewer-epub` 的章节传输、桌面壳 `omniview-epub` 协议处理、桌面 EPUB 阅读器的正文容器（主栏、固定版式对页、分屏、脚注弹窗、灯箱）。
- **依据**：
  - 本机 Edge 158（Chromium，与 WebView2 同源）用 DevTools 协议发送真实输入的实测结果，见下文"实测"。
  - EPUB 3.3 阅读系统对内容隔离与脚本的要求；Readium、Thorium、epub.js、foliate-js 都把每章放在独立 iframe 里。
  - 本次无法接入 `digital-knowledge` 知识底座，可用后应补检索。

## 背景

章节 HTML 目前直接插入应用页面，和工具栏、侧栏、弹窗共用一个文档、一套 CSS 和一套 id。由此产生的问题：

| # | 问题 | 证据 |
|---|---|---|
| a | 书里的 class 名命中应用自带的 Tailwind 工具类 | 构建产物里有 `.contents{display:contents}`、`.hidden`、`.grid`、`.table`、`.border` 等；清洗器保留书的 `class`。目录页的 `<div class="contents">` 会被设成 `display: contents` |
| b | 书的内容能越出阅读区 | `<a class="fixed inset-0 z-50 opacity-0" href="https://…">` 能通过清洗，铺满整个窗口，点任意位置都会打开外链（代码链路已核实，未在真机复现） |
| c | 主栏、分屏、对页、脚注弹窗之间串样式 | 它们共用作用域 `.ov-epub-publisher`，各自注入的 `<style>` 互相生效 |
| d | SVG 的 `url(#id)` / `<use>` 引用串到另一章 | 两章同时显示、id 重复时，引用会指向先出现的那个 |
| e | 书里的 `@font-face` / `@keyframes` 作用于整个应用 | 两者都是文档级的 |
| f | 没有第二道防线 | 应用 CSP 为 Markdown 远程图片放开了 `img-src https:`；清洗器一旦有漏洞，书就能发出远程请求 |

另外，决策前章节 HTML 通过 JSON IPC（`epub.read_chapter`）传输，违反 AGENTS.md No-Go #4，也与当时约定的协议加载不符。

## 实测（Edge 158，headless，真实输入）

| 假设 | 结果 |
|---|---|
| 父页面能读写 `sandbox="allow-same-origin"`（不含 `allow-scripts`）的 `about:blank` iframe，并用 `document.open/write/close` 写入文档 | 成立 |
| iframe 内的 `<script>` 与 `onerror` 不会执行 | 成立（控制台：sandboxed, 'allow-scripts' not set） |
| 父页面注册在 iframe 文档上的 click / mousedown 监听器能收到真实点击；`preventDefault` 后链接不跳转 | 成立 |
| iframe 文档内的 `<meta http-equiv="Content-Security-Policy">` 与继承的应用 CSP 叠加生效：`https:` 图片被拦，`data:` 图片可加载 | 成立 |
| keydown 不会到达父窗口；指针位于 iframe 上方时，wheel 只派发给 iframe 文档 | 成立，因此必须转发 |
| iframe 按内容撑开、自身不能滚动时，原生滚动传给父滚动容器 | 成立 |
| iframe 内 `@property`、`:has()`、多栏 `scrollWidth`、父页面的 `ResizeObserver`、iframe 选区 | 全部正常 |
| `contentWindow.print()` | 不加 `allow-modals` 会被忽略，加上后正常 |

## 决策

1. **传输（C2a）**
   - `epub.read_chapter` 只返回元数据：`spine_index`、`title`、`href`、`is_fixed_layout`、`linear`、`fixed_viewport`、`root`、`prev_index`、`next_index`。
   - 正文和出版社 CSS 改为二进制协议资源：
     - `omniview-epub://<doc_id>/<spine_href>?ov=body` → `text/html; charset=utf-8`，内容是清洗后的正文 HTML。
     - `omniview-epub://<doc_id>/<spine_href>?ov=css` → `text/css; charset=utf-8`，内容是作用域化后的出版社 CSS。
   - 路径必须是本书某个 spine 条目的 href，查询参数只认这两个值，其余返回 404。这两种响应都带 `Cache-Control: no-store`：重启后 `doc_id` 会复用，避免读到上一本书的缓存。
   - Rust 侧的章节缓存不变：正文和 CSS 仍然一起生成、一起缓存，两次请求只算一次。
   - 前端客户端 `epubReadChapter` 并行发起"元数据 IPC + 两次 fetch"，组装成原来的 `EpubChapterContent` 形状，所以查看器内部接口不变。
2. **隔离（C2b）**
   - 每个正在显示的章节文档（主栏、固定版式的每一页、分屏、脚注弹窗、灯箱里的 SVG 图）各占一个 `<iframe sandbox="allow-same-origin allow-modals">`，不给 `allow-scripts`、`allow-popups`、`allow-top-navigation`、`allow-forms`。组件为 `EpubFrame`，文档骨架与事件桥在 `epubFrameDocument.ts`。
   - 父页面用 `document.open/write/close` 写入骨架：标准模式、根元素 `dir="ltr"`（分页依赖正的滚动偏移）与 `data-ov-frame`（框架角色），然后依次是：
     1. 书专用 CSP（`default-src 'none'`；`img-src`、`media-src`、`font-src` 只允许本书的协议源和 `data:`；`style-src 'unsafe-inline'` 加本书协议源）。Windows 上协议源是 `http://omniview-epub.localhost/<doc_id>/`，按路径限定到本书；其他平台是 `omniview-epub:`；
     2. 主题变量 `styles/theme.css`（应用 `index.css` 也通过 `@import` 使用它，两边同一份）；
     3. 阅读器样式 `styles/epubReader.css`：原 `index.css` 中 EPUB 相关的规则，加上框架文档、舞台、章末导航、代码块按钮与打印规则。两者以 Vite `?raw` 文本写入，不经 Tailwind 处理。
   - 书文档的基础样式是浏览器默认样式加阅读器样式，**不套用 Tailwind preflight**，框架内也没有任何 Tailwind 工具类。
   - 出版社 CSS 与正文由 React `createPortal` 渲染进框架的 `<head>` 与 `<body>`：React 继续拥有这部分 DOM，click、contextmenu、mouseover、wheel、scroll、load 等事件经 portal 沿组件树送到阅读器原有的处理函数。卸载时先撤 portal，再移除 iframe。
   - 父页面通过同源访问直接操作框架的 DOM，用于测量、搜索高亮、装饰、选区。iframe 内不运行任何脚本。跨文档的代码不用 `instanceof HTMLElement`，节点、Range、TreeWalker 由节点所属文档创建，计算样式与选区取该文档的 window。
   - `data-theme` 同步到每个框架的根元素。
3. **事件桥**
   - keydown / keyup 以父文档为目标重新派发（经父 window 的捕获与冒泡，顺序与应用内按键相同），并把 `defaultPrevented` 回传给原事件，这样应用快捷键和阅读器按键在焦点位于正文时照常工作。不派发到 iframe 元素上：那样 React 会把同一次按键再送一遍给 portal 已经送达的处理函数。处理函数用 `originalTargetOf(event)` 取得框架内的原始目标（例如判断焦点是否在输入框里）。
   - mousedown 以 iframe 元素为目标重新派发（坐标换算到父视口），供各处"点击外部关闭"逻辑使用。
   - click、contextmenu、mouseover、mouseout、wheel 经 React portal 直接到达阅读器的处理函数；需要父视口坐标的地方（右键菜单、翻页点击区、脚注弹窗锚点、应用右键菜单）用 `utils/frameGeometry.ts` 沿 `frameElement` 链换算。
   - 框架文档上的捕获监听对所有链接 `preventDefault`，外链（`http(s):`、`mailto:`）交给系统浏览器（沿用 `openExternalUrl` 的白名单）；书内链接仍由阅读器的点击处理函数解释。应用 `interceptAnchor` 收不到框架内的点击，由此替代。
4. **尺寸与坐标**
   - 主栏与分屏的框架**铺满阅读区**：原来的舞台元素（滚动容器）、分页轨道与正文 article 原样渲染进框架的 `<body>`，滚动发生在框架内部，分页和滚动沿用现有逻辑。（早先设想的"iframe 按内容撑开、外层滚动"未采用：撑开需要持续回传内容尺寸，且多栏分页的宽度由舞台决定，放进框架后反而不必改动分页逻辑。）
   - 主栏框架按书（`doc_id`）保持挂载：换章、换版式都在同一个框架里进行。
   - 固定版式每页一个框架，放在应用文档里的舞台中，用 `transform` 缩放页面内容；坐标换算考虑缩放比例。
   - 框架文档就绪后，阅读器以 `frameEpoch` 让依赖章节 DOM 的副作用（测量、版面、装饰、搜索高亮）重新执行。
5. **打印**：打印正文所在框架的 window（`allow-modals`），打印规则写在 `epubReader.css` 的 `@media print` 里；应用 `index.css` 只保留 Markdown 的打印规则。
6. **灯箱**：书里的 SVG 放进一个 `data-ov-frame="media"` 的小框架显示，不回注父文档。（早先设想的 `data:image/svg+xml` 图片未采用：那样 SVG 里引用的书内图片无法加载。框架沿用本书 CSP，因此能加载本书资源，也不能运行脚本。）位图仍用应用文档里的 `<img>`。

## 后果

- **解决**：a–f 和 No-Go #4。
  - 书里 `fixed` 定位的元素最多铺满阅读区，盖不到应用界面。
- **成本**：
  - 前端要实现事件桥和坐标换算。
  - 视图测试改为在框架文档内查询（测试辅助 `__tests__/support/frames.ts` 的 `frameScreen` 同时查询应用文档与所有同源框架，保持"唯一匹配"语义），几何 mock 同时作用到各框架 window 的原型上，断言内容不变。布局守卫（`layoutInvariants.ts`）把每个同源框架的文档当作独立的布局根一并审计。
  - Vitest 放行 `styles/*.css?raw`，测试里的框架带真实的主题与阅读器样式。
  - jsdom 不做排版，这个限制和现在一样。
- **风险**：
  - 滚动传递、焦点和打印的行为依赖 Chromium。macOS 与 Linux（WebKit）需要单独验证。
  - iframe 里的 `fixed` 链接仍能覆盖阅读区，只是范围收窄了。
- **顺带修复**：版式或书写方向切换会重建正文 article（与 C2b 之前相同）。此前切换后对比度修正、媒体提示与代码块工具栏会丢失，代码块在切换行号或语言后按钮失效；现在这些装饰随版式、书写方向重新应用，按钮每次重新绑定。
- **不变**：清洗器仍是第一道防线；不新增依赖；Rust Trait 与 `omniview-core` 不变；`epub.*` 尚未纳入 ADR-005 的生成类型，沿用现有客户端。

## 替代方案

| 方案 | 结论 |
|---|---|
| Shadow DOM | 解决不了 f；Chromium 不认 shadow 里的 `@font-face`；所有事件目标要改从事件路径取。否决 |
| 文档内加固（清洗器给 class、id、字体名加前缀） | 解决不了 f；`#`、`url(#)`、`aria-*`、`for` 等改写点多，容易漏，也会干扰标准 CFI。否决 |
| 协议 URL 直接作为 iframe 的 `src` | Windows 上应用源是 `http://tauri.localhost`，协议源是 `http://omniview-epub.localhost`，两者跨源，父页面无法访问 DOM，只能在 iframe 内运行脚本。否决 |
| 由 Rust 拼完整文档、一次请求返回 | 可行。但 CSP 源的写法（各平台的协议 URL 形式）、阅读器样式、主题都属于前端，放进 Rust 会把壳层的细节带进核心。未采用 |

## 实施与回滚

- **C2a（传输）**：Rust 协议路由、`epub.read_chapter` 精简、前端客户端组装。查看器和视图测试不变。
- **C2b（隔离）**：iframe 容器、阅读器样式拆分、事件桥、坐标换算、打印、分屏、脚注弹窗、灯箱，以及测试查询范围的调整。
- 两步各自独立提交，可以单独回退。不涉及数据库迁移。

## 验收

- **C2a**：
  - IPC 响应里不再有正文和 CSS。
  - 两个协议路由正确，越权路径和未知查询返回 404。
  - 查看器全部测试不改即通过。
- **C2b**：
  - 恶意样本：`fixed` / `inset-0` 盖不到工具栏；`class="contents hidden grid"` 不改变排版；远程图片被 CSP 拦下。
  - 主栏和分屏两章的样式互不影响。
  - 按键、滚轮、点击翻页、选区菜单、脚注、搜索、书签、打印在四种版式下与 C2b 之前一致。
  - 现有断言全部保留。
