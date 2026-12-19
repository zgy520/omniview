# ADR-017 · Explorer 空格预览边界（OPEN-03）

- **状态**：已验收（2026-12-19，用户确认）
- **日期**：2026-12-19
- **关联路线图**：`OPEN-03`
- **关联前置**：`OPEN-01`（[ADR-013](013-ephemeral-memory-resources-and-quick-preview.md)）、`BOOT-02`
- **关联原则**：[ADR-010](010-long-term-architecture.md)（零后台侵入、不抢焦点/输入、可随时禁用、本地隐私优先）

## 背景

`OPEN-01` 已提供临时只读 `memory://` 资源与隔离机制，`BOOT-02` 已验证原生 Win32 窗口可在 **< 50 ms** 内显示且零 WebView2 进程驻留。Windows 用户希望在 Explorer 中按空格快速预览选中文件（QuickLook 风格），但必须严控常驻成本，且绝不能干扰文件重命名、文本框输入或其他软件。

## 决策

### 1. 默认关闭 + 显式开启

- 默认关闭；仅当用户在设置中显式开启「Explorer 空格预览」且运行于桌面端时注册轻量键盘监听。
- 关闭后立即卸载钩子与辅助窗口，零残留常驻线程。

### 2. 严格触发守卫（绝不干扰输入与重命名）

仅当**全部**条件满足时才响应 `Space`（无 Ctrl/Alt/Win 修饰键、非长按重复）：
1. 前台窗口类名为 Explorer 文件视图（`CabinetWClass` / `ExploreWClass` / `Progman` / `WorkerW`）；
2. 当前焦点控件**不是** `Edit` / `ComboBox` / 搜索框 / 地址栏 / 重命名输入框；
3. 通过 Shell Automation（COM）读到恰好 1 个选中本地文件路径，且扩展名属于 OmniView 支持的只读格式。

### 3. 轻量预览窗口与转正语义

- 复用 `BOOT-02` 原生极简壳承载预览，首次唤起不阻塞 Explorer；预览期不写入最近文件、不恢复/覆盖会话历史；
- 换选文件时自动取消上一份加载（`CancelToken`）并切至新文件；
- `Esc` / 再次按 `Space` 关闭预览并**精准恢复焦点到 Explorer 原选中项**；
- `Enter` 或点击「在 OmniView 中打开」将当前文件转入正式标签（此时才按常规隐私设置记入最近文件）。

### 4. 安全与平台隔离

- 仅桌面壳（Windows 模块）处理 Explorer 选中探测与钩子，无头 `omniview-engine` / `crates/*` 严禁依赖 `windows` 或 Shell COM；
- 文件路径仅在 VFS 边界转为规范化 `ResourceUri`。

## 验收边界

1. 在 Explorer 重命名文件、地址栏/搜索框输入空格时绝不误触发；
2. 连续切换选中文件无旧内容串页；
3. 唤起、关闭、转正式标签均正确恢复焦点；
4. 记录常驻 RSS 与首次唤起延迟基线。
