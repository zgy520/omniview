# OmniView

[English](README.md) · [简体中文](README.zh-CN.md) · [繁體中文](README.zh-TW.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Deutsch](README.de.md) · [Français](README.fr.md)

PDFs, E-Books, Office-Dokumente, Bilder und große Protokolldateien in einem Fenster lesen: OmniView ist ein quelloffener Dateibetrachter für **Windows 10/11 x64**, der lokal arbeitet. Das Installationsprogramm ist etwa **7,1 MB** groß. Es nutzt Microsoft Edge WebView2 vom System und bringt PDFium mit. Ein Office-Paket ist nicht erforderlich.

[![CI-Status](https://github.com/zgy520/omniview/actions/workflows/ci.yml/badge.svg)](https://github.com/zgy520/omniview/actions/workflows/ci.yml) [![Aktuelle Version](https://img.shields.io/github/v/release/zgy520/omniview)](https://github.com/zgy520/omniview/releases/latest)

## Installation und erste Schritte

1. Öffnen Sie die [aktuelle Veröffentlichung auf GitHub](https://github.com/zgy520/omniview/releases/latest). Laden Sie unter **Assets** die Windows-Datei mit der Endung `x64-setup.exe` herunter und führen Sie sie aus.
2. Ziehen Sie eine Datei ins Fenster oder wählen Sie mit `Ctrl+O` eine oder mehrere Dateien aus. Verknüpfte Dateitypen lassen sich auch direkt aus dem Explorer öffnen.

## Bildschirmfotos

| PDF in einem Tab lesen | Bildschirmfoto mit Markierungen (`Alt+Shift+S`) |
| :---: | :---: |
| ![PDF mit Gliederung in der Tab-Ansicht](docs/assets/preview-pdf.png) | ![Bildschirmausschnitt mit verpixeltem Bereich](docs/assets/preview-snapshot.png) |

<details>
<summary>Startseite und zuletzt geöffnete Dateien</summary>

![Liste der zuletzt geöffneten Dateien auf der Startseite](docs/assets/preview-home.png)

</details>

## Unterstützte Formate

| Typ | Dateien | Funktionen |
| :--- | :--- | :--- |
| PDF | `.pdf` | Über Gliederung, Miniaturen, Lesezeichen und Anmerkungen navigieren, Anhänge exportieren und Treffer schon während der Volltextsuche lesen. Querverweise beim Überfahren mit der Maus einsehen, Seiten nebeneinander vergleichen, Ränder beschneiden, den Papierton ändern, präsentieren und drucken. |
| Text, Code und Protokolle | `.txt`, `.md`, `.log`, `.json`, `.xml`, `.csv`, `.tsv`, `.yaml`, `.toml` und Quellcode | Automatische Zeichensatzerkennung, blockweises Lesen und virtuelles Scrollen auch bei Protokollen über 100 MB. Markdown mit Inhaltsverzeichnis, Baumansichten für JSON/XML und Filter für CSV. In Protokollen lassen sich die zeitliche Verteilung ansehen, Suchwörter farbig hervorheben, Stacktraces einklappen und Auszüge als Lesezeichen speichern. |
| Bilder | `.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.bmp`, `.ico`, `.tiff`, `.tif`, `.avif`, `.svg` | Verschieben, zoomen, drehen, an Breite oder Fenster anpassen und in Originalgröße ansehen. Hintergrund wechseln, benachbarte Bilder im Ordner vorladen und EXIF-Daten einsehen. |
| E-Books | `.epub` | Fortlaufend, seitenweise oder auf Doppelseiten lesen, auch mit vertikalem ostasiatischem Textsatz. Über das Inhaltsverzeichnis springen und Schriftart, Schriftgröße sowie Zeilenabstand einstellen. |
| Office | `.docx`, `.xlsx`, `.xlsm`, `.xlsb`, `.xls`, `.ods`, `.pptx` | Schnelle Lesevorschau: DOCX mit Gliederung und einstellbarer Textbreite; Tabellen mit virtuellem Scrollen, fixierter Kopfzeile, Blattwechsel und Zellkopie; PPTX-Folien per Gliederung mit Hinweis bei vereinfachten komplexen Elementen. |

> **Unterstützungsstufen:** PDF, E-Books, Bilder und Text/Protokolle nutzen dedizierte Leseansichten. Moderne Office-Formate (`.docx`, `.pptx`) und Tabellen (`.xlsx`, `.xlsm`, `.xlsb`, `.xls`, `.ods`) bieten eine schlanke Lesevorschau ohne Microsoft Office oder LibreOffice. Ältere Binärformate (`.doc`, `.ppt`) werden erkannt und zeigen eine Hinweiskarte zum Öffnen in der Standard-App statt einer vollständigen Vorschau.

## Arbeitsbereich und Datenschutz

- **Lesen:** Dokumente in Tabs öffnen und zwischen vier Farbschemata wählen: hell, Papier, augenschonend und dunkel. Lesezeichen und Sitzungen werden lokal in SQLite gespeichert und lassen sich wiederherstellen.
- **Ansicht anpassen:** Im Ansichtsmenü oder über `Ctrl+K` PDFs auf Seitenbreite oder Seitengröße bringen, Bilder ans Fenster anpassen, die Textbreite in Markdown/DOCX ändern oder lange Code- und Protokollzeilen umbrechen. Die Voreinstellung lässt sich in den Einstellungen ändern.
- **Bildschirmfoto & Markierungen:** Im Fenster mit `Alt+Shift+S` aufnehmen (systemweiter Hotkey und Infobereich-Minimierung sind in den Einstellungen optional aktivierbar; standardmäßig beendet das Schließen direkt). Auswahlrahmen einrasten oder feinjustieren, Formen, Pfeile, Pinselstriche, Hervorhebungen, Verpixelungen oder Text hinzufügen, rückgängig/wiederholen und in die Zwischenablage oder als PNG speichern.
- **Offline arbeiten:** Die Oberfläche ist in den sieben oben aufgeführten Sprachen verfügbar. OmniView erfasst keine Telemetriedaten und lädt keine Dokumente hoch. HTML aus EPUB-, Office- und Markdown-Dateien wird mit `ammonia` bereinigt und unter einer strikten Content Security Policy ohne direkte externe Bildzugriffe angezeigt.

## Tastenkürzel

Auf einer deutschen Tastatur steht `Ctrl` für die Strg-Taste und `Shift` für die Umschalttaste.

| Tasten | Aktion |
| :--- | :--- |
| `Alt+Shift+S` | Bildschirmfoto aufnehmen und markieren (systemweiter Hotkey sowie Alternativen wie `Alt+A`, `Ctrl+Alt+A`, `F1` in den Einstellungen wählbar). |
| `Ctrl+O` | Lokale Dateien öffnen (Mehrfachauswahl möglich). |
| `Ctrl+K` | Befehlspalette öffnen, etwa für Tab-, Design- und Sprachwechsel oder zum Anpassen der Ansicht. |
| `Ctrl+F` | Im Dokument suchen oder filtern. |
| `Ctrl+W` / `Ctrl+Tab` / `Ctrl+1..9` | Aktuellen Tab schließen / zum nächsten Tab wechseln / Tab nach Nummer auswählen. |
| `Ctrl++` / `Ctrl+-` / `Ctrl+0` | Vergrößern / verkleinern / auf 100 % zurücksetzen. |
| `F11` / `F5` | Fokusmodus / PDF- & PPTX-Präsentation. |
| `Esc` | Dialog, Suchleiste oder Aufnahmeansicht schließen. |

## Architektur

Der Rust-Kern ist unabhängig von der Benutzeroberfläche. Ein schlanker Desktop-Adapter bindet zunächst Windows an; derselbe Kern ist auch für spätere Oberflächen für macOS, Linux und Mobilgeräte ausgelegt.

| Ort | Aufgabe |
| :--- | :--- |
| `apps/desktop/src`, `apps/desktop/src-tauri` | Oberfläche mit React 19, TypeScript und Tailwind CSS v4; Tauri-v2-Adapter für Protokolle, Druck, globale Tastenkürzel und Bildschirmfotos. |
| `crates/omniview-{core,engine,vfs,storage}` | Gemeinsame Schnittstellen, Ablaufsteuerung, URI-Routing und Speicherung in SQLite im WAL-Modus. |
| `crates/omniview-viewer-*`, `crates/omniview-{plugin-host,entitlement}` | Unabhängige Formatleser, Plugin-Prüfung und Offline-Berechtigungen. |
| `locales/`, `scripts/`, `tests/` | Sprachverzeichnis und Wörterbücher, Build-Hilfen, Testdatengeneratoren und Projektprüfungen. |

Weitere Einzelheiten stehen in der [Architekturspezifikation](docs/architecture.md) und im [Entwurf für Phase 1](docs/phase1-design.md) (beide auf Chinesisch).

## Aus dem Quellcode bauen

Unter Windows 10/11 x64 werden stabiles Rust (Edition 2021 oder neuer), Node.js ab Version 20, pnpm und Python 3 benötigt. Python lädt `pdfium.dll` herunter, prüft die Datei und erzeugt Testdaten. Es wird nicht mit der Anwendung ausgeliefert.

```powershell
git clone https://github.com/zgy520/omniview.git
cd omniview
python scripts/fetch_pdfium.py
pnpm --dir apps/desktop install
pnpm --dir apps/desktop tauri dev
```

`pnpm --dir apps/desktop tauri build` erzeugt das Installationsprogramm unter `target/release/bundle/nsis/OmniView_<version>_x64-setup.exe`.

### Prüfungen ausführen

```powershell
python tests/generators/generate_all.py --out tests/.generated --profile smoke
cargo fmt --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
pnpm --dir apps/desktop typecheck
pnpm --dir apps/desktop test
python tests/scripts/check_architecture.py
```

## Entwicklungsplan

- **Phasen 0–1 (verfügbar):** Mehrformat-Betrachter mit Lesezugriff, Tabs, Farbschemata, Bildschirmfotos mit Markierungen, formatgerechte Ansichten und sieben Oberflächensprachen.
- **Phase 2 (geplant):** Text und Markdown bearbeiten, PDFs kommentieren, signieren, zusammenführen und teilen sowie Bilder zuschneiden und Änderungen speichern.

## Mitwirken und Lizenz

OmniView folgt dem Open-Core-Modell. Der Offline-Betrachter und seine bestehenden Kernfunktionen bleiben kostenlos und unter der [MIT-Lizenz](LICENSE) quelloffen. Künftige kostenpflichtige Funktionen schränken den freien Kern nicht ein.

Fehlerberichte, Beiträge in den [Diskussionen](https://github.com/zgy520/omniview/discussions) und Pull Requests sind willkommen. Für eine neue Oberflächensprache legen Sie `locales/<bcp47>/common.json` an und tragen die Sprache in `locales/manifest.json` ein. Führen Sie vor dem Einreichen die obigen Prüfungen aus; Frontend-Tests und Architekturprüfung kontrollieren die Wörterbuchschlüssel. Für Sicherheitsmeldungen gilt [SECURITY.md](SECURITY.md).

Die mitgelieferte `pdfium.dll` stammt von [PDFium](https://pdfium.googlesource.com/pdfium/) und [pdfium-binaries](https://github.com/bblanchon/pdfium-binaries) (BSD-3-Clause / Apache-2.0).
