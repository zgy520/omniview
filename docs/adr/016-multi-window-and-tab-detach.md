# ADR-016 · 多窗口与标签拆出（WS-03）

- **状态**：已验收（2026-12-19，用户确认）
- **日期**：2026-12-19
- **关联路线图**：`WS-03`
- **关联前置**：`WS-01`、`WS-02`、`WS-06`
- **关联原则**：[ADR-010](010-long-term-architecture.md)、[ADR-008](008-workspace-and-document-session-model.md)、[ADR-012](012-visible-session-budget-and-view-identity.md)

## 背景

`WS-02` 已在主窗口内落地双栏分屏与 `visible_doc_ids` 会话需求同步，`WS-05` 已为每个视图分配独立 `view_id`。进一步支持多窗口与标签拆出（`WS-03`）时，必须明确窗口归属、单实例投递、定向事件、失联回收与全局退出语义，避免多窗口相互覆盖进度或泄露底层会话。

## 决策

### 1. 桌面壳唯一归属协调器

- 仅桌面壳（`apps/desktop/src-tauri`）维护 `WindowRegistry`，无头核心 `omniview-engine` 继续保持零窗口概念，只接收聚合后的 `SessionDemand`（`focused_doc_id` + 跨窗口并集 `visible_doc_ids`）。
- 每个窗口持有唯一 `window_id: String`（主窗口为 `"main"`，拆出窗口为 `"win-{seq}"`）。
- 每个标签（`tab_id` / `view_id`）在任意时刻**有且仅有一个归属窗口**。

### 2. 标签拆出与跨窗交接（两阶段原子转移）

1. 源窗口请求 `window_detach_tab(tab_id, screen_x, screen_y)` → 桌面壳创建目标窗口并签发 `handoff_token`（含 `epoch` 与 `request_id`）；
2. 目标窗口完成挂载并确认 `window_accept_handoff(handoff_token)` 后，源窗口才移除原标签；
3. 若目标窗口在超时内未确认或崩溃退出，交接自动回滚至源窗口，底层 `doc_id` 会话不关闭、不重建。

### 3. 定向事件与旧窗迟到写入防护

- 进度/视图状态保存请求必须携带 `(window_id, view_id, seq)`；
- 桌面壳/前端协调器丢弃来自非当前归属窗口或过期 `epoch` 的迟到写入；
- 外部文件打开（单实例 `tauri-plugin-single-instance`）仅投递给当前最后活跃窗口 **一次**。

### 4. 关闭、失联回收与最后一窗退出

- 关闭普通副窗口仅释放仅归属于该窗口且无其他视图引用的 `doc_id` 会话，不退出进程、不释放全局共享缓存或托盘常驻；
- 若副窗口崩溃失联，桌面壳在窗口销毁回调中回收其 `visible_doc_ids` 贡献并刷新引擎 `SessionDemand`；
- 仅关闭**最后一个**窗口时才按 `close_to_tray` 决定隐藏到托盘或彻底退出。

## Phase 1 不做什么

- 不实现跨设备窗口布局同步；
- 不在本 ADR 内提前启用同文件双开会话复用（另见 `WS-04`）。

## 验收边界

1. 标签拆出到副屏、移动、拖回合并均不重复创建会话且进度连续；
2. 副窗口强制关闭/失联后，主窗口与其他会话不受影响；
3. 模拟旧窗口迟到写入被拒绝，单实例新文件只投递一次；
4. 关闭最后一窗严格遵循 `close_to_tray`。
