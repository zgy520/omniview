# OmniView：无头用户路径回归

在仓库根目录运行 `node tests/e2e/run.mjs`。需要 Node 22.13+、项目已有的前端开发依赖、Rust 工具链、Python 3、Chrome/Edge 及随包 PDFium（Windows）。没有浏览器时可用 `OV_E2E_BROWSER` 指向已安装的 Chromium 系浏览器。缺少前置条件时先在本机准备好，不自动安装、改动系统或退回有窗口模式。

```powershell
# 点名复测；每条路径使用新浏览器配置和新引擎沙箱
node tests/e2e/run.mjs favorites-roundtrip directory-split markdown-deep pdf-page-search
# WS-03：双页面正常交接、模拟创建失败、载荷缺失、接收拒绝
node tests/e2e/run.mjs detach-success detach-build-failure detach-missing-payload detach-accept-rejected
# 同一轮内重复三组；重复不抹去失败
$env:OV_E2E_REPEAT='3'
node tests/e2e/run.mjs directory-preferences preview-formats
# 大目录专项：默认 450，另可选 10000 或 100000；建样本和清理均会产生磁盘 I/O
$env:OV_E2E_REPEAT='1'
$env:OV_E2E_ROWS='100000'
node tests/e2e/run.mjs directory-windowing
# gzip 专项会实际占用约 256 MiB 解压预算，默认不跑。也可在完整运行时显式启用
$env:OV_E2E_ROWS='10000'
$env:OV_E2E_HEAVY='1'
node tests/e2e/run.mjs
```

## Windows 记事本和画布真机回归

另开 PowerShell，在仓库根目录运行。使用已安装的 WebView2、Python 3 和 Node 22.13+，先退出同一 QA 构建。构建会更新 `target/review-p237` 下的独立程序，无需安装。

```powershell
$env:CARGO_TARGET_DIR = Join-Path (Get-Location) 'target/review-p237'
$config = (Resolve-Path -LiteralPath tests/e2e/notes-desktop.json).Path
pnpm.cmd --dir apps/desktop tauri build --config $config
if ($LASTEXITCODE -eq 0) { node tests/e2e/notes-desktop.mjs }
```

脚本只接受 `com.omniview.p237.qa` 专用程序，首次在本机同名应用目录建立测试标记，后续只复用本工作树创建的测试资料。请勿在该版本中打开个人资料。测试用 WebView2 的本机临时端口驱动页面，核对带 BOM 和 CRLF 的文件字节、撤销分支、跨页搜索定位及正常退出后重启回读。组合输入和粘贴由页面事件模拟，系统输入法候选窗和剪贴板另行人工验收。

每次运行在 `tests/.generated/review-p237/native-*` 留存独立 WebView2 配置、样本、截图和 `report.json`。检查三个 `results` 都为 `passed: true` 且进程返回零。交互耗时从启动进程至页面交互标记，含调试开销。内存单位为 MiB，WebView2 工作集求和可能重复计算共享页。

`node tests/e2e/stability-desktop.mjs [用例名 ...]` 复验 [P2-52](../../docs/manual-qa.md#phase2-stability-1)：双窗口退出、强制结束后恢复、文件被独占、覆盖许可、粘贴大图和归档导入。用 `OV_NOTES_QA_TARGET` 选择 `target/review-p*` 下的构建。两个脚本都会弹出真实窗口并可能取得键盘焦点，运行时不要同时输入。须等构建结束再运行，否则测到的是上一版程序。构建前清空前端输出目录，旧分块会被一起打包。

`node tests/e2e/editor-desktop.mjs [用例名 ...]` 执行轻量编辑 [P2-73～76](../../docs/manual-qa.md#editor-native-results) 的人工项，同样用 `OV_NOTES_QA_TARGET` 选择构建，会关闭该 QA 资料中的全部标签。加 `--headless` 在无头浏览器中运行，不需要桌面构建。系统另存框会打开用户上次使用的目录，脚本只取消，不确认。

## 无头用例和证据

- 启动器在内存中用项目 Vite 配置构建生产前端。逐条运行，使用私有 CDP 管道、静音无头浏览器、`ipc_contract` 开发桥、隔离 SQLite 和合成文档。浏览器按实际坐标点击和键盘输入，测试从应用页面开始；禁止直接改 React 状态、调用引擎命令制造成功结果、伪造图片加载或只断言中间接口返回。`File → Quit` 走保存流程，然后重建引擎并以同一沙箱数据库启动新页面。
- `detach-*` 另需能编译并运行 `ipc_desktop_contract`。使用桌面契约桥调用实际 `WindowRegistry`，两个无头浏览器页面共享文档引擎和数据库。`handoff` 仅记录阶段名。验证正常拆出时原会话不重开、两页独立搜索、先后收藏不同文件、副页关闭后主页继续操作、重启后恢复正确；异常注入验证源标签仍能搜索。该模式不覆盖原生窗口构造、Tauri 事件实际路由、跨窗同时写入或 Windows 回焦。模拟故障项不计作人工清单整项通过。
- 浏览器请求由本进程内的测试适配器处理，不监听 HTTP 调试端口。文件选择返回沙箱 URI，剪贴板、打印和版本查询在宿主边界使用本地替身。二进制资源由真实引擎生成，经沙箱临时文件一次性读取后交给浏览器解码。不会向当前桌面发键、使用系统剪贴板或弹出真实打印框。无头结果不验证 Tauri 壳、PDF 独立 worker、Windows 原生窗口及系统集成。
- 全量报告在 `tests/.generated/e2e/report.json`，点名复测写 `selection.json`。每条路径结束即更新。确认 `plannedJourneys === summary.journeys === summary.passed`，并核对进程退出码；启动阻塞或用例失败返回非零。检查点用 `任务编号:章节内序号` 关联 `docs/manual-qa.md`，组合标题用 `+`，同编号多段延续序号。调整清单顺序时同步核对引用。`steps` 是实际操作和断言；`withSomeEvidence` 仅表示关联路径通过，混合项仍需复核未断言的条件。`remaining` 是没有通过证据的清单项的初筛分组，不能直接当人工工作量。人工勾选与最终验收仍由用户负责。
- `navigationToInteractive` 从页面导航起算，不含应用进程创建。`preview.*` 从模拟点击至观察到指定正文/图像，`directory.*.firstWindow` 从打开目录按钮点击至首窗有序样本行可见。计时含调度、测试桥及轮询开销；`elapsedMs` 还可能包含生成样本的时间。样本量为 1 时只作单次记录。正式 Release 速度、RSS 及真实系统端到端行为需另测。
