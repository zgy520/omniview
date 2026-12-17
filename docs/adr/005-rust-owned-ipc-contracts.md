# 005. Rust 同源 IPC 类型与边界回归

> 本文记录当时的设计取舍。当前覆盖范围见 [IPC 契约](../ipc-contracts.md)，实施和验收进度统一见 [Phase 1 总表](../phase1-roadmap.md#baseline)。

- **状态**：Accepted（用户确认方案与 ts-rs 开发期依赖，2026-12-11）
- **范围**：`doc_open` 与 `text.read_viewport` 样板；继续保留 ADR-001 的双轨分发。
- **依据**：已核对 ts-rs 12.0.1 官方文档的 serde 属性、JSON 类型和整数配置支持；本次无可用的 digital-knowledge 接口。

## 决策

1. Rust 的实际请求／响应 DTO 为类型来源，留在原属 core、engine、viewer-text。新增默认关闭的 `ipc-contract` feature，仅在开发与 CI 导出时启用 `ts-rs`；默认发布不编译生成器。关闭其默认 features，只开 `serde-compat`、`serde-json-impl`，不引入前端运行时校验依赖。
2. 生成入口放在组装根的开发用 example 中，输出到 `apps/desktop/src/generated/`，按通用／文本／动作映射组织。`--check` 在内存生成后比对，不修改工作树；`--write` 显式更新产物。产物入库，前端日常构建无需 Rust 生成器。
3. `ReadViewportArgs`、动作名与强类型读取方法由文本查看器维护，生产分发与生成器共用。前端样板调用按 action 推断 payload 和 response；尚未迁移的动作保留既有客户端。
4. 保留现有 JSON IPC：Tauri 外层参数用 camelCase，文本 payload 用 snake_case；响应中的 `Option` 按实际 serde 输出保留 nullable，不能为了兼容旧测试随意改成可选。JSON 扩展字段保持可表达任意 JSON 值。
   - 前端阅读模型仅使用对象形态的 `view_state`，在 `docClient.docOpen` 明确判定对象、排除数组和标量后传给查看器；该 UI 类型由生成 DTO 的 `Omit` 派生，不改写 wire DTO 或 Rust 序列化。
5. 大整数在现行 JSON 协议仍映射为 TypeScript `number`，不生成与 JSON.parse 不相容的 `bigint`；精确往返的适用范围为 JavaScript 安全整数区间。测试验证安全边界并记录越界精度限制，这一切片不改变现有整数编码协议。
6. 契约测试调用真实 TS 客户端，仅替换 Tauri 的运输入口；通过开发用 Rust 子进程解析请求并执行真实 engine/viewer 代码，读取真实 serde 响应。它覆盖客户端组包至 Rust 分发，不代替真实 WebView/Tauri 宿主验收。

### 后续桌面壳切片（已确认）

`text_save_excerpt_file` 的请求和响应留在 `src-tauri`；桌面包通过相同的默认关闭 `ipc-contract` feature 提供独立导出入口及保存沙箱，产物归属 `generated/desktop/`。统一 pnpm 命令顺序调用两端生成器，分别执行只读漂移检查；核心与 wiring 不依赖桌面壳。请求保留扁平 camelCase 与现有 JSON 转发语义，生产参数适配器与测试桥共用 DTO 和保存流程，原生文件选择器在回归中以固定沙箱目标替代。详细范围及宿主验证边界见 [ipc-contracts.md](../ipc-contracts.md)。

## 验收

- 修改 Rust DTO 后未更新生成文件，CI 失败；重新生成后前端旧字段引用编译失败。
- action、参数名、类型、nullable/default、锚点枚举、结构化错误及 Unicode 字节偏移均有回归覆盖。
- 样板 action 的错误 payload／错误返回类型不能通过 TypeScript 检查。
- 默认桌面依赖树不含 ts-rs；安装包与既有查看器测试不回退。

## 替代方案与预算

共享 Schema 会增加第二种定义语言；手写两份类型加样例测试不能保证完整一致；自研 Rust 解析器需要长期维护 serde 兼容。Specta 能导出更广的类型与函数信息，本切片仅需 DTO，选择 ts-rs。

新增生成期依赖 `ts-rs = 12.0.1` 及其宏依赖，预计默认 Release 安装包和空载 RSS 无生成器增量，增加开发期编译与缓存。交付核对依赖树及实际构建。回滚可先恢复前端旧类型与客户端，再移除生成门禁和可选 feature，不涉及数据库迁移。
