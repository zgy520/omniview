# OmniView

[English](README.md) · [简体中文](README.zh-CN.md) · [繁體中文](README.zh-TW.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Deutsch](README.de.md) · [Français](README.fr.md)

Read PDFs, ebooks, Office documents, images and large logs in one window. OmniView is an open-source, local file viewer for **Windows 10/11 x64**. It uses the system's Microsoft Edge WebView2 and includes PDFium. No Office suite is required.

**Development branch:** Manage files, press `Ctrl+E` to edit supported text files, or take notes beside a document on an infinite canvas. Existing files open read-only by default. These features are not in v0.4.0.

[![CI status](https://github.com/zgy520/omniview/actions/workflows/ci.yml/badge.svg)](https://github.com/zgy520/omniview/actions/workflows/ci.yml) [![Latest release](https://img.shields.io/github/v/release/zgy520/omniview)](https://github.com/zgy520/omniview/releases/latest)

## Download and open a file

1. Go to the [latest GitHub release](https://github.com/zgy520/omniview/releases/latest). Under **Assets**, download the Windows installer ending in `x64-setup.exe` and run it.
2. Drag a file into the window, or press `Ctrl+O` to open one or more files. You can also open associated files directly from File Explorer.

## Screenshots

| Reading a PDF in a tab | Annotating a desktop capture (`Alt+Shift+S`) |
| :---: | :---: |
| ![PDF and outline in the tabbed workspace](docs/assets/preview-pdf.png) | ![Desktop capture with mosaic annotation](docs/assets/preview-snapshot.png) |

<details>
<summary>Home screen and recent files</summary>

![Recent files on the home screen](docs/assets/preview-home.png)

</details>

## Supported formats

| Type | Files | What you can do |
| :--- | :--- | :--- |
| PDF | `.pdf` | Navigate outlines, thumbnails, bookmarks and annotations; export attachments and search while results stream in. Hover over a reference to preview its target, compare pages side by side, trim margins, change paper tint, present or print. |
| Text, code and logs | `.txt`, `.md`, `.log`, `.json`, `.xml`, `.csv`, `.tsv`, `.yaml`, `.toml`, source files | Browse 100 MB+ logs with chunked reads and virtual scrolling. Encoding is detected automatically. Read rendered Markdown with an outline, explore JSON/XML trees, filter CSV rows, or inspect a log timeline with keyword highlights, collapsible stack traces and bookmarked excerpts. |
| Images | `.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.bmp`, `.ico`, `.tiff`, `.tif`, `.avif`, `.svg` | Pan, zoom, rotate, fit to width or window, and inspect at 1:1. Change the background, browse neighboring images with prefetching, and view EXIF metadata. |
| Ebooks | `.epub` | Read in scrolling, single-page or facing-page mode, including vertical CJK text. Jump through the contents and adjust the font, size and line spacing. |
| Office | `.docx`, `.xlsx`, `.xlsm`, `.xlsb`, `.xls`, `.ods`, `.pptx` | Fast read-only preview: read DOCX with an outline and adjustable text width; browse spreadsheets with virtual scrolling, a frozen header, sheet switching and cell copying; navigate PPTX slides by outline and notice when complex layouts are simplified. |

> **Support levels:** PDF, ebooks, images and text/logs use dedicated read-only viewers. Modern Office formats (`.docx`, `.pptx`) and spreadsheets (`.xlsx`, `.xlsm`, `.xlsb`, `.xls`, `.ods`) provide lightweight read-only preview without Microsoft Office or LibreOffice. Legacy binary `.doc` and `.ppt` files are recognized and display a fallback card to open in your default app rather than a full-fidelity preview.

## Workspace and privacy

- **Reading:** Open documents in tabs, choose from four themes (light, paper, eye comfort and dark), and restore your session and bookmarks from local SQLite storage.
- **Fit the view:** Use the View menu or `Ctrl+K` to fit a PDF to page or width, fit an image to its window, change the reading width in Markdown/DOCX, or wrap lines in code and logs. Set a default in Settings.
- **Capture any app:** Press `Alt+Shift+S` inside OmniView anytime—or opt into the system-wide global hotkey and tray residency in Settings—to freeze the screen and select a region. Snap or fine-tune its edges, add shapes, arrows, brush strokes, highlights, mosaic or text, then copy to the clipboard or save a PNG. Undo and redo are available.
- **Offline use:** The interface comes in all seven languages listed above. There is no telemetry and documents are never uploaded. EPUB, Office and Markdown HTML are sanitized with `ammonia` under a strict Content Security Policy that blocks direct remote images until explicitly approved per host.

## Keyboard shortcuts

| Keys | Action |
| :--- | :--- |
| `Alt+Shift+S` | Capture and annotate the screen (system-wide hotkey and alternative shortcuts like `Alt+A`, `Ctrl+Alt+A`, `F1` can be enabled in Settings). |
| `Ctrl+O` | Open local files (multiple selection supported). |
| `Ctrl+K` | Open the command palette to switch tabs, themes or languages, or fit the view. |
| `Ctrl+F` | Search or filter the document. |
| `Ctrl+W` / `Ctrl+Tab` / `Ctrl+1..9` | Close the current tab / switch to the next tab / jump to a numbered tab. |
| `Ctrl++` / `Ctrl+-` / `Ctrl+0` | Zoom in / zoom out / return to 100%. |
| `F11` / `F5` | Focus mode / PDF & PPTX presentation mode. |
| `Esc` | Dismiss a dialog, search bar or capture overlay. |

## Architecture

The headless Rust core has no UI dependencies. The thin desktop shell targets Windows first; the same core is designed for future macOS, Linux and mobile shells.

| Location | Responsibility |
| :--- | :--- |
| `apps/desktop/src`, `apps/desktop/src-tauri` | React 19, TypeScript and Tailwind CSS v4 workspace; Tauri v2 adapter for protocols, printing, hotkeys and screen capture. |
| `crates/omniview-{core,engine,vfs,storage}` | Shared contracts, engine orchestration, URI routing and SQLite WAL persistence. |
| `crates/omniview-editor-text`, `crates/omniview-notes` | Text editing and draft recovery; notebooks, attachments and exports. |
| `crates/omniview-viewer-*`, `crates/omniview-{plugin-host,entitlement}` | Independent format readers, plugin verification and offline entitlements. |
| `locales/`, `scripts/`, `tests/` | Language manifest and dictionaries, build helpers, sample generators and project checks. |

See the [architecture contract](docs/architecture.md) (in Chinese).

## Build from source

On Windows 10/11 x64, use the Rust toolchain pinned in `rust-toolchain.toml`, Node.js 22.13+, pnpm and Python 3. Python fetches and verifies `pdfium.dll` and generates test samples; it is not shipped with the application.

```powershell
git clone https://github.com/zgy520/omniview.git
cd omniview
python scripts/fetch_pdfium.py
pnpm --dir apps/desktop install
pnpm --dir apps/desktop tauri dev
```

Build the installer with `pnpm --dir apps/desktop tauri build`. The output is `target/release/bundle/nsis/OmniView_<version>_x64-setup.exe`.

### Run the checks

```powershell
python tests/generators/generate_all.py --out tests/.generated --profile smoke
cargo fmt --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
pnpm --dir apps/desktop typecheck
pnpm --dir apps/desktop test
python tests/scripts/check_architecture.py
```

## Roadmap

See the [Phase 2 roadmap](docs/phase2-roadmap.md#order) for current priorities, progress and acceptance criteria, and [Phase 1](docs/phase1-roadmap.md#order) for the read-only baseline (both in Chinese).

## Contributing and licensing

OmniView follows an open-core model. The offline viewer and its existing core features remain free and open source under the [MIT License](LICENSE). Future paid features will not restrict the free core.

Issues, [discussions](https://github.com/zgy520/omniview/discussions) and pull requests are welcome. To add an interface language, provide `locales/<bcp47>/common.json` and register it in `locales/manifest.json`. Run the checks above before submitting; the frontend tests and architecture check verify dictionary keys. For security reports, follow [SECURITY.md](SECURITY.md).

The bundled `pdfium.dll` comes from [PDFium](https://pdfium.googlesource.com/pdfium/) and [pdfium-binaries](https://github.com/bblanchon/pdfium-binaries) (BSD-3-Clause / Apache-2.0).
