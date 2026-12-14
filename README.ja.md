# OmniView

[English](README.md) · [简体中文](README.zh-CN.md) · [繁體中文](README.zh-TW.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Deutsch](README.de.md) · [Français](README.fr.md)

PDF、電子書籍、Office 文書、画像、大容量のログをひとつのウィンドウで閲覧できます。OmniView は **Windows 10/11 x64** 向けのオープンソースのローカルファイルビューアです。システムの Microsoft Edge WebView2 を利用し、PDFium を同梱しているため、インストーラーは約 **7.1 MB**。Office ソフトのインストールは不要です。

[![CI の状態](https://github.com/zgy520/omniview/actions/workflows/ci.yml/badge.svg)](https://github.com/zgy520/omniview/actions/workflows/ci.yml) [![最新リリース](https://img.shields.io/github/v/release/zgy520/omniview)](https://github.com/zgy520/omniview/releases/latest)

## ダウンロードと使い始め方

1. [最新リリース](https://github.com/zgy520/omniview/releases/latest)の **Assets** から、ファイル名が `x64-setup.exe` で終わる Windows 用インストーラーをダウンロードして実行します。
2. ファイルをウィンドウにドラッグするか、`Ctrl+O` でファイルを選択します（複数選択可）。関連付けた形式はエクスプローラーから直接開けます。

## スクリーンショット

| タブで PDF を閲覧 | デスクトップをキャプチャして注釈を追加（`Alt+Shift+S`） |
| :---: | :---: |
| ![タブで開いた PDF とアウトライン](docs/assets/preview-pdf.png) | ![モザイクをかけた画面キャプチャ](docs/assets/preview-snapshot.png) |

<details>
<summary>ホーム画面と最近開いたファイル</summary>

![ホーム画面の最近開いたファイル一覧](docs/assets/preview-home.png)

</details>

## 対応形式

| 種類 | ファイル | 主な機能 |
| :--- | :--- | :--- |
| PDF | `.pdf` | アウトライン、サムネイル、ブックマーク、注釈から移動。添付ファイルの書き出しや、結果を順次表示する全文検索に対応。参照先にポインターを合わせてプレビューしたり、ページの並列表示、余白の自動トリミング、用紙の色調変更、プレゼンテーション、印刷もできます。 |
| テキスト・コード・ログ | `.txt`, `.md`, `.log`, `.json`, `.xml`, `.csv`, `.tsv`, `.yaml`, `.toml`、各種ソースコード | 文字コードを自動判別し、分割読み込みと仮想スクロールで 100 MB を超えるログも閲覧できます。目次付き Markdown、JSON/XML のツリー表示、CSV の絞り込み、ログの時間分布、キーワードの色分け、スタックトレースの折りたたみ、抜粋のブックマークに対応。 |
| 画像 | `.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.bmp`, `.ico`, `.tiff`, `.tif`, `.avif`, `.svg` | パン、ズーム、回転、幅やウィンドウに合わせた表示、等倍表示。背景の切り替え、同じフォルダーの画像の先読み、EXIF 情報の表示もできます。 |
| 電子書籍 | `.epub` | スクロール、単ページ、見開き表示を選べます。日本語などの縦書き、目次からの移動、フォント・文字サイズ・行間の調整に対応。 |
| Office | `.docx`, `.xlsx`, `.xlsm`, `.xlsb`, `.xls`, `.ods`, `.pptx` | 高速プレビュー：DOCX の見出し移動や本文幅調整、表計算の仮想スクロール・先頭行固定・シート切替・セルコピー、PPTX スライド一覧に対応し、複雑な要素が簡略化される場合は通知します。 |

> **対応レベルについて：** PDF・電子書籍・画像・テキスト／ログは専用の読み取りビューアーを提供します。Office 文書（`.docx`、`.pptx`）および表計算（`.xlsx`、`.xlsm`、`.xlsb`、`.xls`、`.ods`）は Office や LibreOffice 不要の軽量プレビューです。旧バイナリ形式の `.doc` / `.ppt` は形式を認識したうえで、既定のアプリで開く案内カードを表示します（高精度レンダリング非対応）。

## ワークスペースとプライバシー

- **読書環境：** 複数の文書をタブで開き、ライト、ペーパー、目に優しい配色、ダークの 4 テーマを切り替えられます。ブックマークとセッションはローカルの SQLite に保存されます。
- **表示を合わせる：** 表示メニューまたは `Ctrl+K` から、PDF の幅・ページ全体、画像のウィンドウ合わせ、Markdown/DOCX の本文幅、コード・ログの折り返しを選択できます。既定の表示方法は設定で変更できます。
- **画面キャプチャ：** アプリ内で `Alt+Shift+S` を押すと画面を静止して範囲選択・注釈できます（グローバルホットキーとトレイ常駐は設定から任意で有効化でき、初期状態では直接終了・ホットキー未登録です）。境界の吸着・微調整、図形・矢印・ペン・蛍光ペン・モザイク・文字の書き込み、取り消し／やり直し、クリップボードコピーや PNG 保存に対応します。
- **オフライン利用：** 画面上部の 7 言語に対応しています。テレメトリーの収集や文書のアップロードは行いません。EPUB・Office・Markdown の HTML は `ammonia` でサニタイズし、厳格な CSP により外部画像はホスト単位で明示許可された場合のみローカルプロキシ経由で読み込みます。

## キーボードショートカット

| キー | 操作 |
| :--- | :--- |
| `Alt+Shift+S` | 画面キャプチャと注釈（設定でグローバル有効化や `Alt+A`・`Ctrl+Alt+A`・`F1` への変更が可能）。 |
| `Ctrl+O` | ローカルファイルを開く（複数選択可）。 |
| `Ctrl+K` | コマンドパレットでタブ、テーマ、言語、表示の合わせ方を切り替える。 |
| `Ctrl+F` | 文書内を検索・絞り込み。 |
| `Ctrl+W` / `Ctrl+Tab` / `Ctrl+1..9` | 現在のタブを閉じる／次のタブへ／番号を指定して移動。 |
| `Ctrl++` / `Ctrl+-` / `Ctrl+0` | 拡大／縮小／100% に戻す。 |
| `F11` / `F5` | 集中モード／PDF・PPTX プレゼンテーションモード。 |
| `Esc` | ダイアログ、検索バー、キャプチャ画面を閉じる。 |

## アーキテクチャ

Rust コアは UI に依存しません。デスクトップ側を薄いアダプターにすることで、Windows を優先しつつ、将来は macOS、Linux、モバイルでも同じコアを利用できる設計です。

| 場所 | 役割 |
| :--- | :--- |
| `apps/desktop/src`、`apps/desktop/src-tauri` | React 19、TypeScript、Tailwind CSS v4 の UI と、プロトコル・印刷・ホットキー・画面キャプチャを扱う Tauri v2 アダプター。 |
| `crates/omniview-{core,engine,vfs,storage}` | 共通インターフェース、エンジンの制御、URI のルーティング、SQLite WAL による永続化。 |
| `crates/omniview-viewer-*`、`crates/omniview-{plugin-host,entitlement}` | 形式ごとに独立したビューア、プラグインの検証、オフラインでの利用権管理。 |
| `locales/`、`scripts/`、`tests/` | 言語マニフェストと辞書、ビルド補助、テストデータの生成と各種チェック。 |

詳細は[アーキテクチャ仕様](docs/architecture.md)と[フェーズ 1 の設計](docs/phase1-design.md)（いずれも中国語）を参照してください。

## ソースからのビルド

Windows 10/11 x64 に安定版の Rust（Edition 2021 以降）、Node.js 20 以降、pnpm、Python 3 を用意します。Python は `pdfium.dll` の取得と検証、テストデータの生成に使い、製品には同梱しません。

```powershell
git clone https://github.com/zgy520/omniview.git
cd omniview
python scripts/fetch_pdfium.py
pnpm --dir apps/desktop install
pnpm --dir apps/desktop tauri dev
```

`pnpm --dir apps/desktop tauri build` を実行すると、インストーラーが `target/release/bundle/nsis/OmniView_<version>_x64-setup.exe` に生成されます。

### テストと検証

```powershell
python tests/generators/generate_all.py --out tests/.generated --profile smoke
cargo fmt --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
pnpm --dir apps/desktop typecheck
pnpm --dir apps/desktop test
python tests/scripts/check_architecture.py
```

## ロードマップ

- **フェーズ 0–1（提供中）：** 複数形式の読み取り専用ビューア、タブとテーマ、画面キャプチャと注釈、形式に応じた表示調整、7 言語の UI。
- **フェーズ 2（予定）：** テキストと Markdown の編集、PDF の注釈・署名・結合・分割、画像のトリミングと保存。

## コントリビューションとライセンス

OmniView はオープンコア方式を採用しています。オフラインで使えるビューアと既存のコア機能は今後も無料で、[MIT ライセンス](LICENSE)で公開されます。将来の有料機能によって無料のコア機能が制限されることはありません。

Issue、[ディスカッション](https://github.com/zgy520/omniview/discussions)、プルリクエストを歓迎します。表示言語を追加するには、`locales/<bcp47>/common.json` に辞書を用意し、`locales/manifest.json` に登録してください。提出前に上記のチェックを実行してください。フロントエンドのテストとアーキテクチャチェックで辞書のキーを検証できます。セキュリティに関する報告は [SECURITY.md](SECURITY.md) に従ってください。

同梱の `pdfium.dll` は [PDFium](https://pdfium.googlesource.com/pdfium/) および [pdfium-binaries](https://github.com/bblanchon/pdfium-binaries) に由来します（BSD-3-Clause / Apache-2.0）。
