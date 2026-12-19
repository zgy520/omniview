# ADR-014 · 分块文档定位模型与分段懒渲染（MD-01 / DOC-01 / MD-02）

- **状态**：已验收
- **日期**：2026-12-19
- **关联路线图**：`MD-01`、`MD-02`、`DOC-01`
- **关联原则**：[ADR-010](010-long-term-architecture.md)（查看体验优先、有界资源与取消、解析器独立、核心零 UI 依赖）

## 背景

1. 当前 Markdown 阅读器（`crates/omniview-viewer-text/src/markdown.rs`）通过 `render_markdown_cancellable` 一次性渲染整篇文档并经 `ammonia` 清洗后回传 HTML；`source_map.rs` 已提供 `LineIndex`（字节偏移 → 0-based 行号）与 `data-source-line` 块标记，但缺乏跨块切分、全篇索引与前端窗口挂载/释放机制。
2. 当前 DOCX 查看器（`crates/omniview-viewer-office/src/docx/mod.rs`）在 `DocxDoc::read_html()` 中一次渲染整篇 HTML（`MAX_CACHED_HTML_BYTES = 16 MiB`），大文档首屏耗时与峰值内存随全文线性增长。
3. 两者在 **块定位、全篇目录/引用索引、有界窗口挂载、取消与防串页** 上存在同一套交互语义，但格式解析必须保持严格独立（`omniview-viewer-text` 与 `omniview-viewer-office` 严禁互相依赖）。

## 决策

### 1. 共享概念模型（契约对齐，零跨格式代码依赖）

两种格式各自在自己的 viewer crate 内产出同构的逻辑分块契约（字段语义一致，类型各自归属各自 IPC 动作）：

| 字段 | 含义 | 用途 |
| --- | --- | --- |
| `block_id` | 文档内单调递增块序号（`u32`，0-based） | 稳定 DOM key、窗口挂载/回收、滚动锚定 |
| `source_range` | Markdown 为 `{ byte_start, byte_end, line_start, line_end }`；DOCX 为 `{ part_id, elem_index }` | 源码 ↔ 阅读视图同步、搜索命中定位、选区统计 |
| `estimated_height_px` | 仅作前端占位估算，不作为真值 | 减少滚动条跳动，避免首屏全量测量 |
| `render_epoch` | 随文件重载/外部变更递增的代数 | 拒绝旧版本迟到分块，与 [ADR-009](009-resource-status-and-content-version.md) 对齐 |

### 2. Markdown 单遍索引 + 一致性分段（MD-01 / MD-02）

- **全篇索引阶段（有界 + 可取消）**：在 `omniview-viewer-text` 内对源文本做一次线性扫描/事件流，生成：
  1. 块边界表 `Vec<MdBlockDescriptor>`（按顶层 CommonMark 块分组，默认目标每块 ~16–64 KB 源码，**严禁在围栏代码块、表格、引用块、紧缩列表或 `$$` 数学块内部切断**）；
  2. 全篇标题树与稳定 slug（与 `slug.rs` 复用同一去重算法，确保文末标题与目录即时可跳）；
  3. 引用链接定义表、脚注定义/引用映射及 LaTeX `\newcommand` / 公式编号索引（跨块仍与整篇渲染完全一致）；
  4. 硬上限保护：超出块数或单块字节上限时返回显式 `truncated: true` 说明与源码视图引导，禁止把整篇 HTML 塞入单次 IPC。
- **按需渲染阶段**：`md_render_chunk(block_start, block_count, render_epoch, cancel)` 仅渲染可见窗口 ± overscan 的块，复用同一套 `sanitize.rs`（`ammonia` 白名单）与 `math.rs`（MathML）。
- **前端窗口挂载与释放**：
  - 首屏仅请求并挂载首屏块，未进入视口的块使用轻量占位容器维持总高度；
  - 离开 `overscan` 窗口的块卸载 DOM（释放图片解码、代码块与 MathML 节点），仅保留极小 LRU 渲染 HTML 缓存（例如 ≤ 8 MiB）；
  - 切换源码/阅读视图时以当前视口顶部的 `(line_start, intra_block_ratio)` 双向锚定，避免跳位。

### 3. DOCX 单次解析 + 分块挂载（DOC-01）

- 解析仍完全留在 `omniview-viewer-office/src/docx/`，遵循与 `MD-01` 相同的 `block_id` / `render_epoch` / `CancelToken` 语义。
- 打开时单次读取 `word/document.xml` 流并记录顶层段落/表格/分节的轻量块偏移索引与完整标题大纲（**不缓存整篇渲染 HTML**，替代当前 16 MiB 单块整篇缓存）；
- 首屏仅挂载前 N 个块（保证首屏 `< 100 ms`），其余块随滚动按需解析与渲染，查找、目录跳转、打印与进度恢复均基于全篇块索引而非已挂载 DOM；
- 表格与跨页合并单元格按整表或稳定行组切分，不撕裂单元格边界。

### 4. 取消、资源预算与安全底线

- 所有索引与分块渲染动作必须接受 `CancelToken` 与 `request_id`，切换标签/快速滚动/重载/关闭文档时立即取消并丢弃迟到响应。
- 严禁通过 JSON Base64 传输内嵌图片（继续走 `omniview-asset://`）。
- 清洗白名单（`ammonia`）与 CSP 不因分段而放宽。

## 不做什么（Phase 1 边界）

- 不引入编辑写回、协同光标或跨格式统一 AST crate。
- 不新增任何第三方 Rust 或前端依赖。
- 不变更 SQLite 表结构（阅读进度继续存既有 `AnchorCoordinate` / `view_state` JSON）。

## 验证计划

1. **MD-01 一致性测试**：将含跨段围栏代码块、嵌套列表、宽表格、脚注、公式宏与引用链接的样本与整篇 `render_markdown_safe` 对比，断言输出语义与 slug/脚注编号一致。
2. **MD-02 / DOC-01 窗口测试**：大文档首屏仅挂载少量块，滚至文末可完整渲染并释放首屏 DOM，源码 ↔ 阅读切换不跳位，超限显示明确说明。
3. **取消与防串页**：快速跳章与重载时无旧 `render_epoch` 回写。
