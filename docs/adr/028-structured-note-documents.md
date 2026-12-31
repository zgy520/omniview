# ADR-028 · 笔记文字块的结构化文档与编辑内核

- **状态**：Accepted（2026-12-31 用户批准，对应 P2-65）。替代 [ADR-025](025-infinite-canvas-notes-and-workspace-integration.md) §2.4 中文字块“所见即所得 Markdown 编辑”的存储方式。
- **依据**：[ADR-010](010-long-term-architecture.md) 原则 01、04、07、10、14、15、16，[ADR-025](025-infinite-canvas-notes-and-workspace-integration.md)。

## 1. 现状

文字块把内容和格式写在同一段 Markdown 里。键入的 `a==b && c==d`、`2*3*4`、`*.ts` 在退出编辑后会被读成高亮或斜体，符号随之消失，再次保存后无法找回。颜色、对齐和下划线在 Markdown 中没有写法，靠嵌入标签实现。编辑器约 3,900 行，直接操作浏览器的可编辑区，每增加一种格式都要重做光标、粘贴和撤销。

## 2. 决策

### 2.1 文字与格式分开存储

`payload_json` 中的 `text` 由 `doc` 取代，其余字段不变：

```json
{"doc":{"type":"doc","content":[
  {"type":"paragraph","content":[
    {"type":"text","text":"if a==b "},
    {"type":"text","text":"重点","marks":[{"type":"bold"}]}]}]},
 "bg":"default"}
```

| 种类 | 名称与属性 |
| --- | --- |
| 行 | `paragraph`、`heading`（`level` 1 到 3）、`quote`、`todo`（`checked`），均可带 `align` |
| 块 | `codeBlock`（`language`）、`bulletList`、`orderedList`（`start`）、`divider`、`image`（`attachmentId`、`alt`、`align`） |
| 列表项 | `listItem`：一个 `paragraph`，其后可接下级列表 |
| 行内 | `text`、`hardBreak` |
| 文字格式 | `bold`、`italic`、`underline`、`strike`、`highlight`、`code`、`color`（`value`）、`link`（`href`，仅 http 与 https） |

- 等于默认值的属性不写入。空笔记的 `content` 为空数组。
- 格式的定义在前端 `noteDoc.ts`，不依赖编辑内核。引擎侧只需读取文字、链接和图片引用，由 `omniview-core::note_doc` 提供。
- 不改数据库表、IPC 命令和 `.ovnote` 结构。

### 2.2 新增格式与未知格式

新增一种格式时，在 `noteDoc.ts`、`noteSchema.ts` 和阅读视图各登记一次，并在 `tests/fixtures/note-doc.json` 加样例。

当前版本不认识的行、格式或属性，会让整块变为只读：能读的文字照常显示，原数据不改写。图片引用按字段名从整个文档收集，因此未知格式引用的图片也不会被清理。

### 2.3 编辑内核采用 ProseMirror

新增 `prosemirror-model`、`-state`、`-view`、`-transform`、`-commands`、`-keymap`、`-history`、`-schema-list`，均为 MIT 许可。画布收到首次按键或鼠标按下时才加载，仅浏览不加载。

| 方案 | 压缩后 | 结论 |
| --- | --- | --- |
| ProseMirror 8 个包 | 70 KB | 采用。文档模型严格，中文输入与选区处理成熟 |
| Tiptap | 134 KB | 封装 ProseMirror，所增部分用不上 |
| Lexical | 141 KB | 体积约为两倍 |
| 保留自研，只换存储 | 0 | 每种新格式仍要重做光标、粘贴和撤销 |

底色、字体、字号等整块样式在编辑时也属于文档，因此文字与样式共用一条撤销链。

### 2.4 Markdown 只用于交换

- **导出**：单块另存与整本导出写标准 Markdown，会被误读的符号加反斜杠。前端与引擎各有一份实现，由同一份样例约束。
- **粘贴**：含成对的 `**`、完整代码块、网页链接或待办时转为格式，按一次撤销恢复原文。其余按原文保留。
- **键入**：行首的 `# `、`- `、`1. ` 等即时转换。行内符号一律保留。

### 2.5 旧文字块

按用户决定不做转换。只有 `text` 的旧块按纯文本显示，会露出当时的符号和标签，首次编辑后存为新格式。旧文本中的图片引用仍计入附件引用，图片文件不会被清理。

### 2.6 单块上限

新格式更占空间，约 100 KB 的带格式文字存为约 375 KB。单块上限由 512 KiB 提高到 2 MiB，前端与引擎一致。

## 3. 影响与回滚

- 旧版本程序读不到新文字块的内容，会显示为空。回退前需用新版本导出，或恢复升级前备份。
- 编辑内核与笔记格式相互独立。更换内核只涉及 `RichTextEditor.tsx`、`noteSchema.ts` 和 `noteCommands.ts`。
