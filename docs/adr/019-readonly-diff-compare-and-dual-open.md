# ADR-019 · 只读对比与同文件双开边界（WS-04 / IMG-03 / TXT-04）

- **状态**：Accepted（已批准并已实施；2026-12-20 用户批准 Gate 1，`WS-04` / `IMG-03` / `TXT-04` 已实现，自测通过待人工 QA，未验收）
- **日期**：2026-12-20
- **关联路线图**：`WS-04`、`IMG-03`、`TXT-04`（同批协同 `UI-01` 见 [phase1-roadmap.md#d1-batch2-design](../phase1-roadmap.md#d1-batch2-design)）
- **关联前置**：`WS-01`、`WS-02`、`WS-03`（[ADR-016](016-multi-window-and-tab-detach.md)）、`WS-05`、`WS-06`、`WS-08`、`IMG-01`、`FILE-04`
- **关联原则**：[ADR-010](010-long-term-architecture.md)（适用原则：`01` 查看优先、`02` 本地优先、`03` 无头核心、`04` 领域独立、`05` 读写分离、`06` 增强独立、`07` 统一工作区、`08` 身份分离、`09` 统一定位、`11` 源数据与索引分离、`12` 核心精简、`15` 按需加载、`16` 统一资源预算、`17` 隐私与授权、`18` 渐进演进）
- **依赖与迁移预算**：**零新增 Rust crate / 零新增 npm 包 / 零 SQLite 迁移**

## 背景

`WS-02` 已实现异文档双栏分屏，[ADR-016](016-multi-window-and-tab-detach.md) 已落地多窗口与标签拆出，`WS-08` / `FILE-04` 已确立身份确认与按需读取版本核对边界。D1 第 2 批将按 `WS-04 → IMG-03 → TXT-04 → UI-01` 顺序推进；本 ADR 在 Gate 1 阶段统一锁死前三大功能的技术方案、文件修改点、内存与取消预算、降级语义与验收矩阵。

## 设计与理论依据

1. **学术与算法依据（`digital-knowledge`）**：
   - `Beginning Java Data Structures and Algorithms · Longest Common Subsequence`（切片 `9781789537178_ch115_sec001_p01`，重排得分 `0.9180`）：朴素 LCS 枚举为 $O(2^m)$，标准 DP 需 $O(mn)$ 空间。因此 `TXT-04` 采用**共同前后缀裁剪 + `u32` 行哈希预压缩 + Myers $O(ND)$ / Hirschberg 线性空间分治**，将大文本差异计算收敛在可控编辑距离与线性内存预算内。
2. **既有代码核查依据**：
   - `OmniViewEngine::doc_open` 已为每次打开创建隔离的 `OpenDocSession`（独立编码、过滤词、PDF 解锁态、远端图片放行与 `CancelToken`）。
   - `ImageViewerProvider` 已通过强 `cache_stamp` 跨会话共享 `Arc<DecodedImagePool>` / `SharedPreviewCache` / `SharedTileCache`。
   - `text.csv_window` 已验证「控制面元数据 + `omniview-asset://` 原始字节流窗口」的双通道零拷贝模式，符合 `AGENTS.md` 禁止大文本走 JSON IPC 的红线。

## 决策

### 1. 同文件双开（`WS-04`）

#### 会话策略
- Phase 1 默认并采用**独立 `doc_id` 只读会话**：每个标签/窗格持有独立 `OpenDocSession` 与 `viewId`，零可变状态共享、零引用计数泄漏风险；关闭一端不影响另一端继续阅读，全关自然释放各自会话。
- 图片查看器**自动复用**既有 `Arc<DecodedImagePool>`（强 `cache_stamp` 语义，符合 `FILE-04`），无须在引擎层新增跨会话 ref-counting 复杂度。
- SQLite **零迁移**：沿用 `V004` 的 `(write_epoch, action_seq)` 单调仲裁默认进度；两视图各自维护本地 `viewState`（滚动/缩放/过滤/页码）。

#### 修改点与实现方式
| 文件 | 修改点 | 实现说明 |
| :--- | :--- | :--- |
| `apps/desktop/src/store/appStore.ts` | `openTab` | 新增可选参数 `allowDuplicate?: boolean`、`openInSecondary?: boolean`；`allowDuplicate` 时跳过同 URI 去重，分配全新 `viewId` 与 `doc_id`。 |
| `apps/desktop/src/store/appStore.ts` | `replaceTab`（L734） | 修复现行 `state.tabs.some((t, i) => i !== idx && t.uri === newDoc.uri)` 阻止同文件双开标签原地重载的问题：改为允许 `oldUri === newDoc.uri` 的同源重载。 |
| `apps/desktop/src/store/appStore.ts` | 固定状态与关闭栈 | 新增按实例区分的 `pinnedDocIds: number[]`（保留派生 `pinnedUris` 兼容既有 `workspace_session`）；关闭栈升级为 `closedTabs: ClosedTabEntry[]`（上限 20，含 `viewState`、`anchor`、`zoomScale`、`wasDuplicate`），满足 [ADR-008](008-workspace-and-document-session-model.md#scenarios) 场景 24。 |
| `apps/desktop/src/App.tsx`、`SplitPaneContainer.tsx` | 入口与标识 | 接入「在分屏中双开当前文档」/「复制标签」入口；同 URI 多实例在标签栏与分屏头显示 `#1` / `#2` 序号徽标。 |
| `OPEN-01` 边界守卫 | `memory://ephemeral/` | 临时内存资源禁用同源双开，避免重复占内存或误导用户预期。 |

- **ADR-008 场景归属**：覆盖场景 `05–08`、`15`、`20`、`24`、`25`、`28`（`28` 与 `WS-03` 联测 WebView 销毁）。

---

### 2. 多图并排选片（`IMG-03`）

#### 架构边界
- **纯前端协调**：复用 `WS-02` / `WS-04` 分屏舞台与现有 `ImageViewerProvider` 的 `DecodedImagePool`，**零 Rust / IPC 新增**、**零磁盘写入或删源**。

#### 修改点与实现方式
| 文件 | 修改点 | 实现说明 |
| :--- | :--- | :--- |
| `apps/desktop/src/store/imageCompareStore.ts`（新增） | 联动状态与内存标记 | 维护联动开关、缩放模式（相对适应窗口 / `1:1` 像素比例）、归一化视口中心 `(normX, normY) ∈ [0, 1]²`（携带 `originDocId` 防双向同步死循环），以及纯内存选片标记 `cullMarks: Record<string, 'pick' | 'reject'>`（按 URI 记录，退出/关闭不修改磁盘）。 |
| `apps/desktop/src/components/image/ImageCompareBar.tsx`（新增） | 选片工具栏与 EXIF 并列摘要 | 提供同步开关、缩放模式切换、`Pick / Reject` 快捷键/按钮标记、**锁定基准图并步进对比图**（复用 `onNavigateUri`）、复制已选文件名列表；并列展示核心 EXIF（分辨率、焦距、光圈、快门、ISO、色域）并**高亮差异字段**，同步显示原图像素坐标 `(X, Y)`。 |
| `apps/desktop/src/components/ImageViewer.tsx` | 双向联动接入 | 在并排对比态下向 `imageCompareStore` 发布/订阅归一化视口与光标原图坐标；非对比态零额外开销（原则 `01` / `15`）。 |

- **预算控制**：缩放/平移与多图并发解码均经过既有 `DecodedImagePool` 与 `heavy_decode_gate`，禁止绕过预算池全尺寸常驻。

---

### 3. 只读文本 Diff（`TXT-04`）

#### 双通道零拷贝协议（对齐 `text.csv_window`）
1. 控制面：`doc_invoke("text.diff_window", ...)` —— 触发/取消 diff、分页请求窗口元数据（状态、编辑距离、行数统计、截断/回退标志、行内 `inline_spans`）。
2. 数据面：`omniview-asset://localhost/text/{doc_id}/diff-window/{asset_id}` —— 以原始字节流返回当前视口窗口文本，严禁大文本走 JSON IPC。

#### 预算与算法契约
- **源文件获取**：左侧固定为当前 `TextViewerSession`；右侧经 `self.vfs` 按规范 `ResourceUri` 打开（支持已开标签、本地磁盘文件、剪贴板 `memory://ephemeral/` 临时文本）。
- **硬上限**：单侧 `<= 4 MiB` 且 `<= 50,000` 行；超限不崩溃、不截断原文件，返回 `status: "too_large"` 并按有界前缀回退比较（UI 渲染不可关闭的截断提示横幅）；含 NUL 字节判定为 `binary_rejected`。
- **窗口与内存**：单行展示上限 `4,096` 字符；每窗口 `200` 行；单会话最多驻留 **1 个** `CachedDiffIndex`，退出对比模式或关闭会话即刻释放。
- **核心算法**：共同前后缀裁剪 → `u32` 行哈希预压缩 → Myers $O(ND)$ / Hirschberg 线性空间分治；编辑距离上限 `D <= 8,192`（超限置 `partial_fallback: true` 返回局部结果与提示）；每 `256` 步轮询 `CancelToken`；对长度 `<= 2,048` 字符的配对变更行计算 Unicode 标量级 `inline_spans`。
- **编码与行号**：统一规范化编码与行尾（LF/CRLF/CR）后比对，但左右两侧始终回指各自**原文 0-based 物理行号**（`left_line_no` / `right_line_no`）。
- **只读底线**：**零合并、零编辑、零保存覆盖按钮**。

#### 修改点与实现方式
| 文件 | 修改点 | 实现说明 |
| :--- | :--- | :--- |
| `crates/omniview-viewer-text/src/diff.rs`（新增） | 无头 diff 引擎 | 实现编码/行尾归一化、前后缀裁剪、`u32` 行哈希、Myers/Hirschberg 分治、`CancelToken` 检查点、Unicode `inline_spans` 与有界前缀回退。 |
| `crates/omniview-viewer-text/src/session.rs` | 会话集成 | 复用 `self.vfs` 打开右侧源，管理单个 `CachedDiffIndex` 生命周期、外部变更代次失效及退出释放，接入 `text.diff_window` 动作与资产流读取。 |
| `crates/omniview-wiring/examples/ipc_contract.rs`（及生成契约） | IPC 契约导出 | 注册 `text.diff_window` 请求/响应类型与资产路由断言，运行 `ipc:check` 同步前端 TS 类型（零手写副本）。 |
| `apps/desktop/src/components/text/TextDiffView.tsx`（新增） | 只读双栏 / 统一视图 | 虚拟滚动渲染 200 行窗口、差异导航（上一处/下一处）、行内高亮、状态横幅（`too_large` / `partial_fallback` / `binary_rejected` / 可取消加载态），无任何写回入口。 |
| `apps/desktop/src/components/text/useTextDiff.ts`（新增） | 双通道控制器 | 管理请求代次、Abort/Cancel、双通道窗口拉取、滚动同步与关闭清理；严格遵守 `layoutInvariants.ts` 溢出红线。 |

## Phase 1 不做什么
- 不提供三路合并（3-way merge）、区块应用或文本写回；
- 不在选片模式中提供批量删除/移动源文件功能；
- 不为 `WS-04` 在引擎层引入跨会话引用计数重构或 SQLite 迁移；
- 不为 `TXT-04` / `IMG-03` 新增任何第三方 Cargo 或 npm 依赖。

## 验收矩阵
1. **`WS-04`**：两视图各自滚动、缩放、过滤、编码互不干扰；同文件双开标签原地重载不被 `replaceTab` 拒绝；关一留一不断读、全关释放；固定与 `closedTabs`（含 `viewState`/`anchor`/`zoomScale`/`wasDuplicate`）恢复正确；`memory://ephemeral/` 禁止双开。
2. **`IMG-03`**：归一化视口缩放/平移联动无死循环、EXIF 差异高亮与原图 `(X, Y)` 坐标准确、锁定基准图步进对比图可用、复制已选文件名可用、内存仍受 `DecodedImagePool` 约束、磁盘零修改。
3. **`TXT-04`**：中文 / CRLF / 异编码对比不乱码且 `left_line_no`/`right_line_no` 精确回指原文；超大文件（`>4 MiB` 或 `>50k` 行）与 `D > 8,192` 触发有界提示；二进制文件返回 `binary_rejected`；`CancelToken` 有效取消；退出对比即释放 `CachedDiffIndex`；界面零写回/合并按钮。
