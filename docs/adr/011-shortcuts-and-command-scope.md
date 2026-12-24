# 011. 快捷键与命令作用域

- **状态**：Accepted（2026-12-19，用户验收确认。本文只定义契约与边界，随 `KEY-02`、`WS-05`、`WS-02`、`PPT-03`、`OPEN-03` 落地执行）。
- **范围**：[KEY-01](../phase1-roadmap.md#shell)，核对基线 `f6db05c`。为 [KEY-02](../phase1-roadmap.md#shell)（自定义快捷键）、[WS-02](../phase1-roadmap.md#shell)（跨文档双栏）、[WS-03](../phase1-roadmap.md#shell)（多窗口）、[PPT-03](../phase1-roadmap.md#office)（演示黑/白屏与激光笔）和 [OPEN-03](../phase1-roadmap.md#shell)（Explorer 空格预览）提供统一前置规则。
- **关联决策**：[ADR-002](002-snapshot-studio-and-tray-residency.md)（系统热键归桌面壳）、[ADR-008](008-workspace-and-document-session-model.md)（视图与会话分离）、[ADR-010](010-long-term-architecture.md)（01、07、08、10、15、17、18）。

## 1. 现状核查与缺口

已存在的底座可直接复用：

- [`shortcut.ts`](../../apps/desktop/src/utils/shortcut.ts)：已实现 4 层捕获/冒泡分发器（IME → 单层 `Esc` 关闭栈 → 弹层拦截 → 壳保留键 → 编辑框保护 → LIFO 查看器处理器 → 壳兜底）、`DISMISS_PRIORITY`（`MODAL 100 > CONTEXT_MENU 80 > POPOVER 60 > BAR 40 > MODE 20`）、跨 iframe 事件来源追踪（`markForwardedEventOrigin` / `originalTargetOf`）、缩放快捷键归一化，以及 `matchesShortcut` 的字符→物理键回退。
- [`commandRegistry.ts`](../../apps/desktop/src/utils/commandRegistry.ts)：按需惰性采集命令，避免外壳随查看器状态高频重渲染。
- [`hotkey.rs`](../../apps/desktop/src-tauri/src/hotkey.rs)：桌面壳维护系统级全局热键（默认 `Alt+Shift+S`），已拒绝裸字母热键并暴露 `GlobalHotkeyStatus`。

需要收口的 5 个缺口：

1. **展示与触发未完全同源**：快捷键文案分散在 `App.tsx`、各查看器、`CommandPalette.tsx` 与 `ShortcutCheatsheetModal.tsx`（例如 [ShortcutCheatsheetModal.tsx](../../apps/desktop/src/components/ShortcutCheatsheetModal.tsx#L92) 曾需特判 `format !== 'docx'` 避免重复显示 `Ctrl+P`）。
2. **缺少窗格级作用域**：`commandRegistry` 按 `doc_id` 索引，`shortcut.ts` 的 `viewerHandlers` 为全局 LIFO 栈；在 `WS-02`（双栏）或 `WS-04`（同文件双开）下，后挂载的视图可能抢走焦点窗格的按键。
3. **编辑框 + 修饰键边界未统一**：`shortcut.ts:248` 放行带 `Ctrl/Meta/Alt` 或功能键的事件穿过 `isEditable`；各查看器需显式保护输入框常用组合键（词跳转、全选、撤销、换行/输入法）。
4. **AltGr 与非拉丁布局录制规则未定**：Windows 国际键盘布局的 `AltGr` 会报告为 `Ctrl+Alt`；未来 `KEY-02` 录制快捷键若不排除 `AltGraph`，会误吞 `@`、`€`、`[` 等字符输入。
5. **冲突优先级与保留键清单未正式化**：缺少系统热键、外壳保留键、文档通用键、查看器键与瞬态模式键之间的明确裁决规则。

## 2. 作用域层级与分发优先级

所有键盘事件（含经 `markForwardedEventOrigin` 从 EPUB 等隔离 iframe 转发的事件）按以下顺序裁决，**命中即消费，不再穿透**：

| 优先级 | 作用域 | 负责方 | 规则 |
| --- | --- | --- | --- |
| 0 | 系统全局热键（OS） | 桌面壳（`hotkey.rs`） | 不受窗口焦点影响；默认 `Alt+Shift+S`；禁止裸字母/数字。 |
| 1 | IME 组合态 | `shortcut.ts` 捕获层 | `e.isComposing \|\| e.keyCode === 229` 直接放行给输入法，不触发任何命令或 `Esc` 关闭。 |
| 2 | 单层退出（`Escape`） | `shortcut.ts` 关闭栈 | 按 `MODAL > CONTEXT_MENU > POPOVER > BAR > MODE`，同级后挂载先关闭；一次 `Esc` 只关闭最顶层。 |
| 3 | 模态 / 右键菜单隔离 | `shortcut.ts` 捕获层 | 存在 `priority >= CONTEXT_MENU` 或 `[role="dialog"][aria-modal="true"]` 时，阻止穿透至底层窗格与外壳快捷键；仅允许弹层内部控件响应。 |
| 4 | 外壳保留键 | 桌面壳（`reserved`） | `Ctrl+O`、`Ctrl+W`、`Ctrl+R`、`Ctrl+K`、`Ctrl+,`、`Ctrl+/`、`Ctrl+Tab`（MRU）、`Ctrl+PageUp/Down`（顺序）、`Ctrl+Shift+T`、`Ctrl+1..9`、`F10`、`F11` 等不可被查看器覆盖。 |
| 5 | 编辑框文本输入保护 | `shortcut.ts` + 查看器 | `INPUT`、`TEXTAREA`、`SELECT`、`isContentEditable` 获焦时，普通字符、`Space`、`Arrow`、`Home/End`、`Backspace/Delete` 及常用编辑组合（`Ctrl+A/C/V/X/Z/Y`、`Alt+Arrow`、`Ctrl+Arrow`）优先归输入控件。 |
| 6 | 当前焦点窗格（`view_id`） | 目标查看器 / 子模式 | 单栏下等价于当前活动视图；启用 `WS-02`/`WS-04` 后，**仅路由给当前聚焦窗格**，禁止未聚焦窗格截获。瞬态模式（如 `PPT-03` 演示态）在同窗格内高于默认查看键。 |
| 7 | 外壳兜底（`fallback`） | 桌面壳 | 仅在目标窗格未消费时处理（如全局 `?` 速查表）。 |

## 3. 命令注册与速查表同源模型

1. **稳定命令 ID**：每个可执行命令拥有唯一的 `scope.action` ID（如 `shell.open_file`、`doc.properties`、`text.goto_line`、`pdf.rotate_cw`、`pptx.blackout`），不依赖自然语言文案或 DOM 结构。
2. **单一元数据定义**：每条命令声明：
   - `id`、`scope`（`global` / `shell` / `document` / `viewer:<kind>` / `mode:<name>`）
   - `labelKey`（仅 i18n key，不存文案）
   - `defaultBinding`（可空，规范化字符串，如 `Alt+Enter`、`Ctrl+Shift+T`）
   - `allowInEditable`（默认 `false`）
   - `availability`（按当前能力惰性判定，例如是否存在 `openProperties` / `print`）
3. **单一来源消费**：
   - `CommandPalette`、菜单提示、`ViewerDocumentBar` tooltip、`ShortcutCheatsheetModal` 与实际分发器读取同一份命令定义与生效键位表；
   - 避免各组件手写键位字符串导致与真实行为漂移或重复显示。
4. **演进策略（不提前重构无关模块）**：
   - 单栏阶段继续复用现有 `registerViewerCommandProvider` 与 `ViewportFitController`；
   - 随 `KEY-02` 引入生效键位解析器；随 `WS-05`/`WS-02` 将注册键从 `doc_id` 迁为 `view_id`（仍保持 `doc_id` 不感知布局树）。

## 4. 键盘布局、IME 与冲突规则

1. **布局与物理键回退**：
   - 修饰键统一规范化为 `Ctrl`、`Alt`、`Shift`、`Win`（macOS 兼容 `Cmd`/`Meta` 映射为 `mod`）；
   - 沿用 `matchesShortcut`：字母/数字先按当前布局 `KeyboardEvent.key` 匹配；若因 `Shift`、输入法或非拉丁布局被替换，则回退到物理 `KeyboardEvent.code`（如 `KeyS`、`Digit5`）。
   - `AltGr` 防护：若 `e.getModifierState?.('AltGraph')` 为真，不得视为 `Ctrl+Alt` 快捷键触发或录制。
2. **冲突分类与裁决**：
   - **禁止绑定 / 不可重绑（Hard Reserved）**：系统全局热键已占用组合、`Esc`、纯修饰键、裸字母/数字作为全局或常规热键（裸字母仅限非编辑态的 `viewer:<kind>` 或 `mode:<name>`，如图片 `F/W/1`、演示 `B/W`）。
   - **同作用域冲突**：同一 `scope`（或同时活跃的 `shell` + `document` + `viewer:<kind>`）内不允许静默重复绑定；`KEY-02` 录制时必须提示冲突命令 ID 并要求显式确认替换或取消。
   - **跨格式独立**：不同查看器之间允许复用同一按键（例如图片 `G` 为胶片栏、PDF `G` 为阅读导引），因同一焦点窗格同时只挂载一种查看器。
   - **跨窗格隔离**：`WS-02`/`WS-04` 下两栏同时可见但同一时刻仅一个窗格拥有键盘焦点；状态栏与快捷键只作用于焦点窗格。

## 5. 对后续任务的约束

- **KEY-02（自定义快捷键）**：只持久化与默认值不同的覆盖项（`prefs` 本机键，不跨端同步 OS 保留热键）；支持恢复默认与冲突检测；不得覆盖 Hard Reserved 键。
- **PPT-03（黑屏/白屏/激光笔）**：`B` / `W` 仅在 `mode:presentation` 激活且非编辑态生效；`Esc` 按 `MODE` 层退回正常阅读并清除遮罩与激光指示。
- **OPEN-03（Explorer 空格预览）**：桌面壳须确认焦点在 Explorer 文件列表而非重命名输入框、搜索框或其他应用；属独立宿主热键策略，不得污染核心层 `shortcut.ts`。
- **无障碍与多语种**：所有快捷键提示经 `i18next` key 渲染；不硬编码语言判断；RTL 下 `Alt+Left`/`Alt+Right` 物理方向语义需在 `QA-05` 实机复核。

## 6. 资源管理器作用域登记（EXP-02，Gate 1 裁定）

- `mode:explorer`：目录视图的键盘作用域。注册键为 `(mode, viewId)`（`registerModeKeyHandler` / `registerViewCommandProvider`），仅活动目录视图消费；分发顺序为保留键 → 编辑框保护 → 活动 mode 处理器 → 查看器 LIFO → 外壳兜底。裸字符仅在非编辑态、非 IME 组合时到达 mode 处理器（键入查找本体归 EXP-07a）。
- `explorer.previous_location`：`shell` 作用域命令，无默认键位；行为归 EXP-05a，本项只登记。`explorer.open_folder`、`explorer.up` 随 EXP-02 落地（命令面板/文件菜单/首页入口与目录视图命令）。
- `Ctrl+R` 仍为外壳保留键，按活动视图分发（文档重载 / 目录刷新语义在 EXP-03 起细化）。

## 7. 验收依据（后续落地时核对）

1. IME 组合态下按 `Enter`、`Esc`、字母键不触发任何查看器/外壳命令。
2. 弹层/右键菜单打开时，按键不穿透到文档窗格；连续按 `Esc` 每次仅关闭最顶层。
3. 输入框（搜索、页码跳转、表格名称框、备注）获焦时，普通字母、`Space`、`Arrow`、`Ctrl+A/C/V/Z` 与 `Alt+Arrow` 正常作用于输入框。
4. `AltGr`（`AltGraph`）组合键不会误触发 `Ctrl+Alt+*` 快捷键。
5. `CommandPalette` 与 `ShortcutCheatsheetModal` 展示的键位、可选项与实际分发行为一致，无重复条目。
6. `WS-02` 启用前通过焦点窗格定向路由验证：未聚焦窗格不响应快捷键。
