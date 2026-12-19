# 012. 可见会话预算与单栏视图身份迁移（PERF-01 + WS-05）

- **状态**：Accepted（2026-12-19，用户验收；合并规划 `PERF-01` 与 `WS-05`，为 `WS-02` 跨文档双栏分屏提供前置契约）。
- **前置决策**：[ADR-008](008-workspace-and-document-session-model.md)（场景 13、14、16、17、19、29）、[ADR-010](010-long-term-architecture.md)、[ADR-011](011-shortcuts-and-command-scope.md)。
- **影响范围**：`omniview-engine`、`apps/desktop`（零新增依赖、零 SQLite 迁移；新 IPC 契约待确认后按 [ADR-005](005-rust-owned-ipc-contracts.md) 生成）。

## 1. 背景与现状缺口

1. **单焦点会话假设（`PERF-01`）**：[`Engine::doc_set_active`](../../crates/omniview-engine/src/engine/mod.rs#L1194) 与 `trim_memory_level` 目前仅识别单个 `active_doc_id` 与固定 `WARM_SESSION_BUDGET` MRU 窗口。在 `WS-02` 双栏分屏下，另一可见栏会被误判为后台冷会话而遭 `MemoryPressure::Moderate` 回收或 `Prefetch` 取消。
2. **`doc_id` 直接充当视图身份（`WS-05`）**：[`viewportFitRegistry.ts`](../../apps/desktop/src/utils/viewportFitRegistry.ts)、[`commandRegistry.ts`](../../apps/desktop/src/utils/commandRegistry.ts) 与壳层状态以易变的 `doc_id` 作为唯一键；重载或休眠唤醒更换 `doc_id` 时需靠多处手工搬迁状态，无法自然支持双栏或多窗。

## 2. PERF-01：可见会话需求模型

- **核心原则**：外壳汇总所有窗口/窗格的可见需求，按 `doc_id` 取最高需求提交给引擎；**引擎不接收布局树、分屏比例或窗口坐标**。
- **数据结构（草案）**：
  - `SessionDemand = { focused_doc_id: Option<u64>, visible_doc_ids: Vec<u64> }`（去重、有界，仅含存活会话 ID）。
  - 现有 `doc_set_active(doc_id)` 保留为单栏兼容快路径（等价于 `visible_doc_ids = doc_id.into_iter().collect()`）。
  - 双栏启用前新增 `doc_set_visible_sessions`（按 ADR-005 同源生成）——单栏阶段先在引擎内部提炼 `apply_session_demand(focused, visible)` 与单测验证，不提前对外暴露新命令。
- **优先级与内存回收规则**：
  - `MemoryPressure::BackgroundDoc` 与 `Moderate`：排除全部 `visible_doc_ids`（而非仅 `active_doc_id`），仅回收不可见冷会话。
  - `MemoryPressure::Critical`：仍允许对全部会话做尽力而为裁剪。
  - `Prefetch` 取消：仅对**从 `visible_doc_ids` 移出**的文档取消排队 `Prefetch`；保留一次性 `Background` 哈希与稀疏行索引。
  - `WorkPriority` 分级保持 `FirstPaint > Viewport > Prefetch > Background`，老化上限不超过 `Viewport`，禁止抢占 `FirstPaint`。

## 3. WS-05：单栏视图身份迁移（`view_id`）

- **稳定身份模型**：
  - 引入不透明字符串/递增 ID `view_id`（单栏默认固定主组 `group-1` / 每标签稳定 `view_id`）。
  - `doc_id` 与 `content_generation` 仅表示当前绑定的后端会话与内容代次；**重载、唤醒只更新绑定 `(doc_id, generation)`，不销毁重建 `view_id`**。
- **迁移范围（不预建第二组或第二 WebView）**：
  - `appStore` 标签项增加 `viewId: string` 与 `bindingGeneration: number`；`pinnedViewIds` 或按 `uri`/`viewId` 去重保持普通 URI 单开语义。
  - `viewportFitRegistry`、`commandRegistry`、`viewerFlush` 支持按 `view_id` 注册与查找（保留 `docId` 兼容包装避免一次性大改 5 个查看器）。
  - 迟到写入保护：保存阅读状态、书签刷新、外部变更状态交付前同时校验 `(view_id, binding_generation)`。
  - 隐私开关与历史清空竞争沿用 `WS-07` 的 `recent_epoch` / `restore_epoch`；工作区快照仅保存稳定 `view_id` 与 `uri`。

## 4. 验收矩阵

| 编号 | 场景 | 验收条件 |
| --- | --- | --- |
| P1 | 双可见文档切焦与 `Moderate` 压力 | 另一可见文档不被回收、不丢 `Prefetch`；不可见冷文档正常回收 |
| P2 | 后台任务老化 | 高压 `Background`/`Prefetch` 队列下 `FirstPaint` 零抢占 |
| V1 | 单栏重载与唤醒（ADR-008 场景 13/16/19） | `view_id` 不变，仅 `(doc_id, binding_generation)` 递增；旧代迟到写入被丢弃 |
| V2 | 本版快照恢复（场景 14/17/29） | 去重、顺序、固定项、活动项回退、托盘保护和渲染次数不退化 |

## 5. 实施分批

1. **B1-A（实施）**：引擎内部落地 `SessionDemand` + 单元测试（不改 IPC，零回归） + 桌面端引入 `view_id` / `binding_generation` 与单栏换绑测试。
2. **B1-B（`WS-02`）**：待 B1-A 通过后按 ADR-005 暴露 `doc_set_visible_sessions` 并落地跨文档双栏分屏 UI。
