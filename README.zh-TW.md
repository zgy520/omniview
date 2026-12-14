# OmniView

[English](README.md) · [简体中文](README.zh-CN.md) · [繁體中文](README.zh-TW.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Deutsch](README.de.md) · [Français](README.fr.md)

在同一個視窗閱讀 PDF、電子書、Office 文件、圖片與大型記錄檔。OmniView 是 **Windows 10/11 x64** 的開源本機檔案檢視器。安裝程式約 **7.1 MB**，使用系統的 Microsoft Edge WebView2，內建 PDFium，不必另裝 Office 軟體。

[![持續整合狀態](https://github.com/zgy520/omniview/actions/workflows/ci.yml/badge.svg)](https://github.com/zgy520/omniview/actions/workflows/ci.yml) [![最新版本](https://img.shields.io/github/v/release/zgy520/omniview)](https://github.com/zgy520/omniview/releases/latest)

## 下載與開啟檔案

1. 前往 [GitHub 最新版本](https://github.com/zgy520/omniview/releases/latest)，在 **Assets** 下下載檔名以 `x64-setup.exe` 結尾的 Windows 安裝程式並執行。
2. 將檔案拖入視窗，或按 `Ctrl+O` 一次開啟一或多個檔案。已設定檔案關聯的格式也能從檔案總管直接開啟。

## 畫面預覽

| 在分頁中閱讀 PDF | 擷取桌面並加上標註（`Alt+Shift+S`） |
| :---: | :---: |
| ![分頁中的 PDF 與文件大綱](docs/assets/preview-pdf.png) | ![加上馬賽克的桌面擷取畫面](docs/assets/preview-snapshot.png) |

<details>
<summary>首頁與最近開啟的檔案</summary>

![首頁的最近檔案清單](docs/assets/preview-home.png)

</details>

## 支援格式

| 類型 | 副檔名 | 閱讀功能 |
| :--- | :--- | :--- |
| PDF | `.pdf` | 瀏覽大綱、縮圖、書籤與註解，匯出附件；全文搜尋時陸續顯示結果。將游標停在交叉參照上即可預覽目標頁，亦可分割畫面比對、自動裁切白邊、調整紙張色調、簡報或列印。 |
| 文字、程式碼與記錄檔 | `.txt`, `.md`, `.log`, `.json`, `.xml`, `.csv`, `.tsv`, `.yaml`, `.toml` 及常見原始碼 | 自動偵測編碼，以分塊讀取與虛擬捲動瀏覽 100 MB 以上的記錄檔。支援 Markdown 排版與目錄、JSON/XML 樹狀檢視、CSV 篩選，以及記錄時間分布、關鍵字標色、堆疊追蹤摺疊與書籤摘錄。 |
| 圖片 | `.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.bmp`, `.ico`, `.tiff`, `.tif`, `.avif`, `.svg` | 平移、縮放、旋轉、符合寬度或視窗、以 1:1 檢視。可切換背景、預先載入同資料夾的相鄰圖片，以及查看 EXIF 資訊。 |
| 電子書 | `.epub` | 支援捲動、單頁、雙頁與中日韓直排。可依目錄跳轉，並調整字型、字級與行距。 |
| Office | `.docx`, `.xlsx`, `.xlsm`, `.xlsb`, `.xls`, `.ods`, `.pptx` | 極速唯讀預覽：DOCX 可依大綱瀏覽並調整內文寬度；試算表支援虛擬捲動、凍結首列、切換工作表與複製儲存格；PPTX 可依大綱瀏覽投影片，並在簡化複雜元素時提示。 |

> **支援層級說明：** PDF、電子書、圖片與文字/記錄檔提供完整專用唯讀檢視器；現代 Office（`.docx`、`.pptx`）與試算表（`.xlsx`、`.xlsm`、`.xlsb`、`.xls`、`.ods`）提供無需 Office 或 LibreOffice 的輕量唯讀預覽；舊版二進位 `.doc` / `.ppt` 僅做格式識別並顯示降級引導卡片（可用預設應用程式開啟），不提供高保真彩現。

## 工作區與隱私

- **閱讀環境：** 以分頁開啟多份文件，切換亮色、紙張、護眼或暗色主題。書籤與工作階段儲存在本機 SQLite，下次開啟可繼續閱讀。
- **調整檢視：** 從檢視選單或 `Ctrl+K` 選擇 PDF 符合頁面或寬度、圖片符合視窗、Markdown/DOCX 內文寬度，或讓程式碼與記錄檔自動換行。也能在設定中指定預設模式。
- **螢幕擷取：** 在視窗內按 `Alt+Shift+S` 即可凍結螢幕並標註；也可在設定中按需啟用全域快捷鍵與系統匣常駐（預設直接結束且不註冊全域熱鍵）。選好範圍、吸附或微調邊緣後，加上圖形、箭頭、筆跡、螢光筆、馬賽克或文字，再複製到剪貼簿或存成 PNG；支援復原與重做。
- **離線使用：** 介面提供上列七種語言。程式不收集遙測資料，也不上傳文件。EPUB、Office 與 Markdown 的 HTML 會經 `ammonia` 清理，並由嚴格內容安全政策預設封鎖遠端圖片，僅在使用者依主機明確允許後透過本機代理載入。

## 快速鍵

| 按鍵 | 操作 |
| :--- | :--- |
| `Alt+Shift+S` | 擷取螢幕並標註；可在設定中按需開啟全域快捷鍵並改用 `Alt+A`、`Ctrl+Alt+A` 或 `F1` 等組合。 |
| `Ctrl+O` | 開啟本機檔案（可多選）。 |
| `Ctrl+K` | 開啟命令面板，切換分頁、主題、語言或檢視模式。 |
| `Ctrl+F` | 搜尋或篩選文件內容。 |
| `Ctrl+W` / `Ctrl+Tab` / `Ctrl+1..9` | 關閉目前分頁／切到下一個分頁／跳至指定分頁。 |
| `Ctrl++` / `Ctrl+-` / `Ctrl+0` | 放大／縮小／還原至 100%。 |
| `F11` / `F5` | 專注模式／PDF 與 PPTX 簡報模式。 |
| `Esc` | 關閉對話方塊、搜尋列或螢幕擷取介面。 |

## 架構

Rust 核心不依賴圖形介面，透過輕量的桌面層整合 Windows，未來也能沿用在 macOS、Linux 與行動裝置上。

| 位置 | 職責 |
| :--- | :--- |
| `apps/desktop/src`、`apps/desktop/src-tauri` | React 19、TypeScript 與 Tailwind CSS v4 工作區；Tauri v2 負責通訊協定、列印、全域快速鍵與螢幕擷取。 |
| `crates/omniview-{core,engine,vfs,storage}` | 共用介面、引擎協調、URI 路由與 SQLite WAL 儲存。 |
| `crates/omniview-viewer-*`、`crates/omniview-{plugin-host,entitlement}` | 各格式獨立的檢視器、外掛驗證與離線授權。 |
| `locales/`、`scripts/`、`tests/` | 語言清單與字典、建置工具、測試樣本產生器與專案檢查。 |

詳見[架構契約](docs/architecture.md)與[第一階段設計](docs/phase1-design.md)（簡體中文）。

## 從原始碼建置

在 Windows 10/11 x64 上準備 Rust 穩定版（Edition 2021+）、Node.js 20+、pnpm 與 Python 3。Python 僅用來下載並驗證 `pdfium.dll`、產生測試樣本，不會隨程式發行。

```powershell
git clone https://github.com/zgy520/omniview.git
cd omniview
python scripts/fetch_pdfium.py
pnpm --dir apps/desktop install
pnpm --dir apps/desktop tauri dev
```

執行 `pnpm --dir apps/desktop tauri build` 即可產生安裝程式：`target/release/bundle/nsis/OmniView_<version>_x64-setup.exe`。

### 執行檢查

```powershell
python tests/generators/generate_all.py --out tests/.generated --profile smoke
cargo fmt --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
pnpm --dir apps/desktop typecheck
pnpm --dir apps/desktop test
python tests/scripts/check_architecture.py
```

## 開發路線

- **第 0–1 階段（已提供）：** 多格式唯讀檢視、分頁與主題、全域螢幕擷取與標註、依格式調整檢視，以及七種介面語言。
- **第 2 階段（規劃中）：** 編輯文字與 Markdown、為 PDF 加註或簽名、合併或分割 PDF，以及裁切圖片並儲存變更。

## 參與貢獻與授權

OmniView 採開源核心模式。可離線使用的檢視器及其既有核心功能將持續免費，並依 [MIT 授權條款](LICENSE)開放原始碼。未來的付費功能不會限制免費核心。

歡迎回報問題、參與[討論](https://github.com/zgy520/omniview/discussions)或提交提取請求。新增介面語言時，請加入 `locales/<bcp47>/common.json` 並在 `locales/manifest.json` 登錄。提交前請執行上述檢查；前端測試與架構檢查會驗證字典鍵值是否齊全。安全問題請依 [SECURITY.md](SECURITY.md) 的方式通報。

隨附的 `pdfium.dll` 來自 [PDFium](https://pdfium.googlesource.com/pdfium/) 與 [pdfium-binaries](https://github.com/bblanchon/pdfium-binaries)，採 BSD-3-Clause / Apache-2.0 授權。
