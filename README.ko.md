# OmniView

[English](README.md) · [简体中文](README.zh-CN.md) · [繁體中文](README.zh-TW.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Deutsch](README.de.md) · [Français](README.fr.md)

PDF, 전자책, Office 문서, 이미지, 대용량 로그를 한 창에서 읽을 수 있습니다. OmniView는 **Windows 10/11 x64**용 오픈 소스 로컬 파일 뷰어입니다. 시스템의 Microsoft Edge WebView2를 사용하며 PDFium을 포함합니다. Office 프로그램을 따로 설치할 필요가 없습니다.

**개발 브랜치(v0.4.0 미포함)**: 파일을 관리하고 `Ctrl+E`로 지원되는 텍스트 파일을 편집하거나 문서 옆의 무한 캔버스에 메모할 수 있습니다. 기존 파일은 기본적으로 읽기 전용으로 열립니다.

[![CI 상태](https://github.com/zgy520/omniview/actions/workflows/ci.yml/badge.svg)](https://github.com/zgy520/omniview/actions/workflows/ci.yml) [![최신 릴리스](https://img.shields.io/github/v/release/zgy520/omniview)](https://github.com/zgy520/omniview/releases/latest)

## 설치하고 파일 열기

1. [최신 GitHub 릴리스](https://github.com/zgy520/omniview/releases/latest)의 **Assets**에서 이름이 `x64-setup.exe`로 끝나는 Windows 설치 파일을 내려받아 실행합니다.
2. 파일을 창으로 끌어다 놓거나 `Ctrl+O`를 눌러 파일을 하나 이상 선택합니다. OmniView에 연결된 파일 형식은 파일 탐색기에서도 바로 열 수 있습니다.

## 화면 미리 보기

| 탭에서 PDF 읽기 | 바탕 화면을 캡처하고 주석 달기 (`Alt+Shift+S`) |
| :---: | :---: |
| ![탭에 열린 PDF와 문서 개요](docs/assets/preview-pdf.png) | ![모자이크를 적용한 화면 캡처](docs/assets/preview-snapshot.png) |

<details>
<summary>홈 화면과 최근 파일</summary>

![홈 화면의 최근 파일 목록](docs/assets/preview-home.png)

</details>

## 지원 형식

| 종류 | 파일 | 주요 기능 |
| :--- | :--- | :--- |
| PDF | `.pdf` | 목차, 축소판, 책갈피, 주석 목록을 탐색하고 첨부 파일을 내보낼 수 있습니다. 전체 텍스트 검색 결과가 나오는 대로 표시합니다. 참조 위에 포인터를 올려 대상을 미리 보거나, 페이지를 나란히 비교하고 여백 자르기, 종이 색조 변경, 발표, 인쇄 기능을 사용할 수 있습니다. |
| 텍스트·코드·로그 | `.txt`, `.md`, `.log`, `.json`, `.xml`, `.csv`, `.tsv`, `.yaml`, `.toml` 및 소스 코드 | 인코딩을 자동 감지하며 분할 읽기와 가상 스크롤로 100 MB가 넘는 로그도 탐색합니다. 목차가 있는 Markdown, JSON/XML 트리, CSV 행 필터, 시간대별 로그 분포, 키워드 강조, 스택 추적 접기, 책갈피 발췌를 지원합니다. |
| 이미지 | `.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.bmp`, `.ico`, `.tiff`, `.tif`, `.avif`, `.svg` | 이동, 확대·축소, 회전, 너비나 창에 맞추기, 1:1 보기를 지원합니다. 배경을 바꾸고 같은 폴더의 이전·다음 사진을 미리 불러오며 EXIF 정보를 확인할 수 있습니다. |
| 전자책 | `.epub` | 스크롤, 한 쪽, 양면 보기와 한중일 세로쓰기를 지원합니다. 목차로 이동하거나 글꼴, 글자 크기, 줄 간격을 조정할 수 있습니다. |
| Office | `.docx`, `.xlsx`, `.xlsm`, `.xlsb`, `.xls`, `.ods`, `.pptx` | 빠른 읽기 전용 미리보기: DOCX 개요 이동 및 본문 너비 조정, 스프레드시트 가상 스크롤·첫 행 고정·시트 전환·셀 복사, PPTX 슬라이드 탐색을 지원하며 복잡한 요소가 단순화되면 안내합니다. |

> **지원 수준 안내:** PDF, 전자책, 이미지 및 텍스트/로그는 전용 읽기 뷰어를 제공합니다. 최신 Office(`.docx`, `.pptx`)와 스프레드시트(`.xlsx`, `.xlsm`, `.xlsb`, `.xls`, `.ods`)는 Microsoft Office나 LibreOffice 없이 경량 읽기 전용 미리보기를 제공합니다. 구형 바이너리 `.doc` / `.ppt` 파일은 형식을 인식한 뒤 기본 앱으로 열기 안내 카드를 표시합니다.

## 작업 공간과 개인정보 보호

- **읽기 환경:** 여러 문서를 탭으로 열고 밝게, 종이, 눈 보호, 어둡게 등 네 가지 테마를 선택할 수 있습니다. 책갈피와 세션은 로컬 SQLite에 저장되어 다음에 이어서 읽을 수 있습니다.
- **보기 맞춤:** 보기 메뉴나 `Ctrl+K`에서 PDF를 페이지나 너비에 맞추고, 이미지를 창에 맞추고, Markdown/DOCX의 본문 너비를 바꾸거나 코드와 로그에 자동 줄 바꿈을 적용합니다. 설정에서 기본값도 지정할 수 있습니다.
- **화면 캡처:** 창 안에서 `Alt+Shift+S`로 화면을 캡처하고 주석을 달 수 있으며, 설정에서 전역 단축키와 트레이 상주를 선택적으로 켤 수 있습니다(기본값은 즉시 종료 및 전역 단축키 비활성화). 영역 맞추기·미세 조정, 도형·화살표·펜·형광펜·모자이크·텍스트, 실행 취소/다시 실행, 클립보드 복사 및 PNG 저장을 지원합니다.
- **오프라인 사용:** 위에 표시된 일곱 가지 언어를 지원합니다. 원격 측정 데이터를 수집하거나 문서를 업로드하지 않습니다. EPUB, Office 및 Markdown HTML은 `ammonia`로 정제하며 엄격한 CSP로 호스트별 명시적 허용 전까지 외부 이미지 요청을 차단합니다.

## 키보드 단축키

| 키 | 동작 |
| :--- | :--- |
| `Alt+Shift+S` | 화면 캡처 및 주석(설정에서 전역 단축키 활성화 및 `Alt+A`, `Ctrl+Alt+A`, `F1` 등으로 변경 가능). |
| `Ctrl+O` | 로컬 파일 열기(여러 개 선택 가능). |
| `Ctrl+K` | 명령 팔레트에서 탭, 테마, 언어 또는 보기 맞춤 전환. |
| `Ctrl+F` | 문서 내 검색 또는 필터링. |
| `Ctrl+W` / `Ctrl+Tab` / `Ctrl+1..9` | 현재 탭 닫기 / 다음 탭으로 이동 / 해당 번호의 탭으로 이동. |
| `Ctrl++` / `Ctrl+-` / `Ctrl+0` | 확대 / 축소 / 100%로 복원. |
| `F11` / `F5` | 집중 모드 / PDF·PPTX 발표 모드. |
| `Esc` | 대화 상자, 검색창 또는 캡처 화면 닫기. |

## 아키텍처

Rust 코어는 UI에 의존하지 않습니다. Windows 통합은 얇은 데스크톱 어댑터가 담당하며, 향후 macOS, Linux, 모바일에서도 같은 코어를 사용할 수 있도록 설계했습니다.

| 위치 | 역할 |
| :--- | :--- |
| `apps/desktop/src`, `apps/desktop/src-tauri` | React 19, TypeScript, Tailwind CSS v4 기반 작업 공간과 프로토콜·인쇄·단축키·화면 캡처용 Tauri v2 어댑터. |
| `crates/omniview-{core,engine,vfs,storage}` | 공통 인터페이스, 엔진 조율, URI 라우팅 및 SQLite WAL 저장소. |
| `crates/omniview-viewer-*`, `crates/omniview-{plugin-host,entitlement}` | 형식별 독립 뷰어, 플러그인 검증 및 오프라인 이용 권한. |
| `locales/`, `scripts/`, `tests/` | 언어 목록과 사전, 빌드 도구, 테스트 샘플 생성기 및 프로젝트 검사. |

자세한 내용은 [아키텍처 명세](docs/architecture.md)를 참고하세요(중국어).

## 소스에서 빌드하기

Windows 10/11 x64에서 `rust-toolchain.toml`에 지정된 Rust 도구 모음, Node.js 22.13 이상, pnpm, Python 3가 필요합니다. Python은 `pdfium.dll` 다운로드 및 검증과 테스트 샘플 생성에만 사용하며 앱에 포함하지 않습니다.

```powershell
git clone https://github.com/zgy520/omniview.git
cd omniview
python scripts/fetch_pdfium.py
pnpm --dir apps/desktop install
pnpm --dir apps/desktop tauri dev
```

`pnpm --dir apps/desktop tauri build`를 실행하면 `target/release/bundle/nsis/OmniView_<version>_x64-setup.exe`에 설치 파일이 생성됩니다.

### 테스트 및 검사

```powershell
python tests/generators/generate_all.py --out tests/.generated --profile smoke
cargo fmt --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
pnpm --dir apps/desktop typecheck
pnpm --dir apps/desktop test
python tests/scripts/check_architecture.py
```

## 로드맵

현재 우선순위, 진행 상황과 검수 기준은 [2단계 로드맵](docs/phase2-roadmap.md#order)을 참조하세요(중국어).

## 기여 및 라이선스

OmniView는 오픈 코어 모델을 따릅니다. 오프라인 뷰어와 기존 핵심 기능은 계속 무료로 제공되며 [MIT 라이선스](LICENSE)로 공개됩니다. 향후 유료 기능이 추가되어도 무료 코어 기능은 제한되지 않습니다.

이슈, [토론](https://github.com/zgy520/omniview/discussions), 풀 리퀘스트를 환영합니다. UI 언어를 추가하려면 `locales/<bcp47>/common.json`에 사전을 만들고 `locales/manifest.json`에 등록하세요. 제출 전에 위 검사를 실행하세요. 프런트엔드 테스트와 아키텍처 검사에서 사전 키 누락을 확인합니다. 보안 문제는 [SECURITY.md](SECURITY.md)의 절차에 따라 신고해 주세요.

함께 배포하는 `pdfium.dll`의 출처는 [PDFium](https://pdfium.googlesource.com/pdfium/)과 [pdfium-binaries](https://github.com/bblanchon/pdfium-binaries)이며 BSD-3-Clause / Apache-2.0 라이선스를 따릅니다.
