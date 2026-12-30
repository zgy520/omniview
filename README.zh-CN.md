# OmniView

[English](README.md) · [简体中文](README.zh-CN.md) · [繁體中文](README.zh-TW.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Deutsch](README.de.md) · [Français](README.fr.md)

<p align="center">
  <strong>在一个窗口中阅读 PDF、电子书、Office 文档、图片和大日志。</strong><br/>
  OmniView 是基于 Rust 和 Tauri v2 的开源本地文件查看器，面向 Windows 10/11 x64。
</p>

<p align="center">
  <a href="https://github.com/zgy520/omniview/actions/workflows/ci.yml">
    <img src="https://github.com/zgy520/omniview/actions/workflows/ci.yml/badge.svg" alt="CI Status" />
  </a>
  <a href="https://github.com/zgy520/omniview/releases/latest">
    <img src="https://img.shields.io/github/v/release/zgy520/omniview?style=flat-square&label=Release" alt="Latest Release" />
  </a>
  <a href="https://github.com/zgy520/omniview/releases/latest">
    <img src="https://img.shields.io/badge/Windows%20Installer-~7.1%20MB-2563eb?style=flat-square" alt="Installer Size" />
  </a>
  <img src="https://img.shields.io/badge/Core-Rust%202021-orange?style=flat-square" alt="Rust" />
  <img src="https://img.shields.io/badge/Desktop-Tauri%20v2%20%2B%20React%2019-06b6d4?style=flat-square" alt="Tauri v2" />
  <img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="MIT License" />
</p>

---

## 安装并打开文件

1. 前往 [GitHub 最新发行版](https://github.com/zgy520/omniview/releases/latest)，在 **Assets** 下下载并运行文件名以 `x64-setup.exe` 结尾的安装包。适用于 Windows 10/11 x64，使用系统的 Microsoft Edge WebView2。
2. 将文件拖入窗口，或按 `Ctrl+O` 选择一个或多个文件。已关联的文件类型也可以从资源管理器直接打开。

## 界面预览

| PDF 阅读与多标签工作区 | 全局截图与马赛克标注（`Alt+Shift+S`） |
| :---: | :---: |
| ![在多标签工作区阅读 PDF](docs/assets/preview-pdf.png) | ![为桌面截图添加标注](docs/assets/preview-snapshot.png) |

<details>
<summary>首页与最近打开的文件</summary>

![首页的最近文件列表](docs/assets/preview-home.png)

</details>

---

## 核心亮点

- **开发分支（未包含在 v0.4.0）**：管理文件，按 `Ctrl+E` 编辑支持的文本，或在文档旁打开无限画布做笔记。已有文件默认只读。
- **轻量安装**：复用 Windows 系统 WebView2，随包内置 `pdfium.dll`。
- **多格式只读查看**：开箱即用支持 **PDF、EPUB、Office (DOCX / XLSX / PPTX)、图片、Markdown、代码与 100 MB+ 大文本/日志**，无需安装 LibreOffice 或重型运行时。
- **屏幕截图与标注（`Alt+Shift+S`）**：软件内随时按 `Alt+Shift+S` 截图（可在设置中按需开启系统级全局热键与托盘驻留，首次启动默认不注册全局热键、关闭直接退出），支持框选微调、智能贴边、矩形/箭头/画笔/荧光笔/马赛克/文字标注、撤销重做、复制到剪贴板与保存 PNG。
- **按格式调整视图**：在顶部视图菜单或 `Ctrl+K` 命令面板中选择 PDF 适宽/适页、图片适宽/适窗、Markdown/DOCX 版心宽度或代码/日志自动折行，也可在设置中指定默认模式。
- **阅读工作区**：文件夹式多标签栏、4 套主题（亮色 / 纸张 / 护眼 / 暗色）、跨引用悬浮预览、分屏对照、专注演示模式、本地 SQLite 持久化书签与会话恢复。
- **七种界面语言**：内置本页顶部列出的七种语言，新增语种只需增配 `locales/` 词典与 `locales/manifest.json`。
- **隐私保护**：本地优先、零遥测、不上传用户文档；EPUB/Office/Markdown HTML 经 `ammonia` 清洗并配严格 CSP（默认拦截远程外链图片，仅经逐主机明确授权后走本地无 Cookie/Referer 代理加载）。

---

## 支持格式

| 类别 | 文件格式 | 阅读功能 |
| :--- | :--- | :--- |
| **PDF** | `.pdf` | 内置 PDFium 零配置阅读；目录树、缩略图、书签、注释列表、附件导出、流式全文搜索、跨引用图片/章节悬浮预览（支持滚轮平移与整页切换）、分屏对照、演讲模式、原生打印、自动裁白边与护眼纸张色调 |
| **Text / Code / Logs** | `.txt`, `.md`, `.log`, `.json`, `.xml`, `.csv`, `.tsv`, `.yaml`, `.toml`, 常见代码文件 | 分块随机读与虚拟滚动（流畅打开 100 MB+ 日志）；`chardetng` + `encoding_rs` 自动编码探测；Markdown 渲染与 TOC；JSON/XML 树视图；CSV 表格过滤；日志时间直方图、多色关键词高亮、堆栈折叠与书签摘录 |
| **Image** | `.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.bmp`, `.ico`, `.tiff`, `.tif`, `.avif`, `.svg` | 丝滑平移缩放与惯性拖动、适应宽度/适应窗口/1:1 原尺寸、旋转、背景切换（透明网格/亮/暗）、同目录图片预取切换、EXIF 信息展示 |
| **E-Book** | `.epub` | `zip` + `roxmltree` + `ammonia` 安全渲染；滚动/单页/双页排版、CJK 竖排支持、目录跳转与字体/字号/行距调节 |
| **Office** | `.docx`, `.xlsx`, `.xlsm`, `.xlsb`, `.xls`, `.ods`, `.pptx` | 极速只读预览：DOCX 语义排版 + 大纲 + 版心宽切换；XLSX/ODS 虚拟表格（冻首行、多 Sheet 切换、单元格复制）；PPTX 幻灯片大纲浏览；复杂元素简化时明确提示 |

> **支持层级说明**：PDF、电子书、图片与文本/日志提供完整专用只读查看器；现代 Office（`.docx` / `.pptx`）与电子表格（`.xlsx` / `.xlsm` / `.xlsb` / `.xls` / `.ods`）提供无需 Office/LibreOffice 的轻量只读预览；旧版二进制 `.doc` / `.ppt` 仅做格式识别并展示降级引导卡片（可一键用默认软件打开），不提供高保真渲染。

---

## 常用快捷键

| 快捷键 | 操作 |
| :--- | :--- |
| `Alt+Shift+S` | **屏幕截图与标注**（可在设置中按需启用系统级全局热键并切换 `Alt+A` / `Ctrl+Alt+A` / `F1` 等） |
| `Ctrl+O` | 打开本地文件（支持多选） |
| `Ctrl+K` | 打开命令面板（切标签、切主题/语言、系统级适应视图等） |
| `Ctrl+F` | 文档内搜索 / 过滤 |
| `Ctrl+W` / `Ctrl+Tab` / `Ctrl+1..9` | 关闭当前标签 / 切换标签 |
| `Ctrl++` / `Ctrl+-` / `Ctrl+0` | 放大 / 缩小 / 恢复 100% 实际大小 |
| `F11` / `F5` | 专注无干扰模式 / PDF 与 PPTX 演示模式 |
| `Esc` | 退出弹窗、搜索栏或截图遮罩 |

---

## 架构概览

OmniView 遵循 **「无头 Rust 核心 + 极薄平台外壳」** 架构，所有核心引擎与格式查看器零 UI/框架依赖，面向未来跨平台（macOS / Linux / 移动端）平滑演进：

```text
OmniView/
├── apps/
│   └── desktop/                     # Tauri v2 + React 19 + TypeScript + Tailwind CSS v4
│       ├── src/                     # 多标签壳、各格式前端视图、i18n 与状态管理
│       └── src-tauri/               # 极薄桌面适配层（自定义协议、Win32 打印/全局热键/截屏）
├── crates/
│   ├── omniview-core/               # 核心 Trait、ResourceUri、AnchorCoordinate、AppError
│   ├── omniview-engine/             # 无头业务编排门面
│   ├── omniview-editor-text/        # 文本编辑、保存与草稿恢复
│   ├── omniview-notes/              # 自由记事、受管附件与导出
│   ├── omniview-vfs/                # 统一 URI 路由与 VFS 适配边界
│   ├── omniview-storage/            # SQLite (WAL) 持久化、迁移器与同步演进底座
│   ├── omniview-plugin-host/        # 插件清单校验与 SHA-256 验签框架
│   ├── omniview-entitlement/        # Ed25519 离线权益凭证状态机
│   └── omniview-viewer-{text,image,pdf,epub,office}/  # 相互独立的格式垂直切片
├── locales/                         # 数据驱动 7 语种词典包与 manifest.json
├── scripts/                         # 构建辅助脚本（含校验版 PDFium 下载脚本）
├── tests/                           # Python 测试样本生成器与架构/性能门禁脚本
└── docs/                            # 架构契约、操作指南与阶段总表
```

权威接口见 [架构契约](docs/architecture.md)，各格式的现有功能与快捷键见 [操作指南](docs/core-operations.md)。

---

## 从源码构建

### 环境要求

- **OS**：Windows 10/11 (x64)
- **Rust**：按 `rust-toolchain.toml` 固定工具链
- **Node.js**：22.13+ 与 **pnpm**
- **Python 3**：用于下载校验 `pdfium.dll` 及生成测试样本（不打包进发布产物）

### 本地开发

```powershell
# 1. 克隆仓库
git clone https://github.com/zgy520/omniview.git
cd omniview

# 2. 获取校验版 Windows x64 pdfium.dll（内置进桌面资源目录）
python scripts/fetch_pdfium.py

# 3. 安装前端依赖
pnpm --dir apps/desktop install

# 4. 启动桌面开发模式
pnpm --dir apps/desktop tauri dev
```

### 构建安装包

```powershell
pnpm --dir apps/desktop tauri build
```

构建完成后安装包输出至：`target/release/bundle/nsis/OmniView_<version>_x64-setup.exe`。

### 测试与检查

```powershell
# 生成轻量测试样本
python tests/generators/generate_all.py --out tests/.generated --profile smoke

# Rust 格式、静态检查与全量测试
cargo fmt --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace

# 前端类型检查、单元测试与架构/i18n 门禁检查
pnpm --dir apps/desktop typecheck
pnpm --dir apps/desktop test
python tests/scripts/check_architecture.py
```

---

## 演进路线

当前优先级、任务状态和验收标准见 [Phase 2 总表](docs/phase2-roadmap.md#order)，只读阶段历史见 [Phase 1 总表](docs/phase1-roadmap.md#order)。

---

## 开源定位与贡献

OmniView 采用透明的 **Open-Core（开源核心）** 演进模式：

- **OmniView Core / Free 免费版永久开源（MIT）**：本仓库包含全部多格式阅读引擎（PDF / EPUB / Office / 图片 / 大文本与日志）、多标签工作区、护眼主题、系统级全局截图标注、系统级视图适应与 7 语种国际化，无遥测、离线完整可用。
- **未来增值服务**：后续会增加付费功能，但基础使用永久免费，绝不收回或锁死开源核心功能。

欢迎提交 Issue、参与 [Discussions](https://github.com/zgy520/omniview/discussions) 或贡献 Pull Request！

- **新增语言支持**：只需在 `locales/<bcp47>/common.json` 添加词典并在 `locales/manifest.json` 注册，运行 `pnpm --dir apps/desktop test` 与 `python tests/scripts/check_architecture.py` 校验 Key 完整性即可，无需修改任何业务代码。
- **安全反馈**：请参阅 [`SECURITY.md`](SECURITY.md)。
- **提交代码前**：请确保上述 Rust 与前端测试、Clippy 和架构检查全部通过。

---

## 开源协议

- 本项目源码采用 **[MIT License](LICENSE)** 开源。
- 随 Windows 安装包分发的 `pdfium.dll` 来自 [PDFium](https://pdfium.googlesource.com/pdfium/) / [pdfium-binaries](https://github.com/bblanchon/pdfium-binaries)，遵循 BSD-3-Clause / Apache-2.0 协议。
