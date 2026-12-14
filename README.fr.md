# OmniView

[English](README.md) · [简体中文](README.zh-CN.md) · [繁體中文](README.zh-TW.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Deutsch](README.de.md) · [Français](README.fr.md)

Lisez des PDF, des livres numériques, des documents Office, des images et de volumineux journaux dans une seule fenêtre. OmniView est une visionneuse libre qui ouvre les fichiers localement sous **Windows 10/11 x64**. Son programme d’installation pèse environ **7,1 Mo** : il utilise Microsoft Edge WebView2, déjà présent sur le système, et inclut PDFium. Aucune suite bureautique n’est nécessaire.

[![État de l’intégration continue](https://github.com/zgy520/omniview/actions/workflows/ci.yml/badge.svg)](https://github.com/zgy520/omniview/actions/workflows/ci.yml) [![Dernière version](https://img.shields.io/github/v/release/zgy520/omniview)](https://github.com/zgy520/omniview/releases/latest)

## Installer OmniView et ouvrir un fichier

1. Rendez-vous sur la page de la [dernière version](https://github.com/zgy520/omniview/releases/latest). Sous **Assets**, téléchargez le programme d’installation Windows dont le nom se termine par `x64-setup.exe`, puis exécutez-le.
2. Faites glisser un fichier dans la fenêtre ou appuyez sur `Ctrl+O` pour en ouvrir un ou plusieurs. Les fichiers associés à OmniView s’ouvrent aussi directement depuis l’Explorateur de fichiers.

## Captures d’écran

| Lecture d’un PDF dans un onglet | Annotation d’une capture du bureau (`Alt+Shift+S`) |
| :---: | :---: |
| ![Document PDF et son plan dans un onglet](docs/assets/preview-pdf.png) | ![Capture du bureau avec une zone pixellisée](docs/assets/preview-snapshot.png) |

<details>
<summary>Accueil et fichiers récents</summary>

![Liste des fichiers récents sur l’écran d’accueil](docs/assets/preview-home.png)

</details>

## Formats pris en charge

| Type | Fichiers | Fonctions de lecture |
| :--- | :--- | :--- |
| PDF | `.pdf` | Parcourez le plan, les vignettes, les signets et les annotations. Exportez les pièces jointes ou lancez une recherche intégrale dont les résultats s’affichent au fil de la lecture. Survolez un renvoi pour en voir la cible, comparez deux pages côte à côte, rognez les marges, changez la teinte du papier, présentez ou imprimez le document. |
| Texte, code et journaux | `.txt`, `.md`, `.log`, `.json`, `.xml`, `.csv`, `.tsv`, `.yaml`, `.toml` et fichiers sources | L’encodage est détecté automatiquement. La lecture par blocs et le défilement virtuel permettent de parcourir des journaux de plus de 100 Mo. Markdown avec sommaire, arborescences JSON/XML, filtres CSV, histogramme temporel des journaux, surlignage des mots-clés, repli des traces de pile et extraits marqués d’un signet. |
| Images | `.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.bmp`, `.ico`, `.tiff`, `.tif`, `.avif`, `.svg` | Déplacez, zoomez, faites pivoter ou affichez l’image à sa taille réelle. Ajustez-la à la largeur ou à la fenêtre, changez le fond, parcourez les images voisines préchargées et consultez les métadonnées EXIF. |
| Livres numériques | `.epub` | Lecture en continu, page simple ou double page, y compris en écriture verticale chinoise, japonaise ou coréenne. Navigation par le sommaire et réglage de la police, de sa taille et de l’interligne. |
| Bureautique | `.docx`, `.xlsx`, `.xlsm`, `.xlsb`, `.xls`, `.ods`, `.pptx` | Aperçu rapide en lecture seule : DOCX avec plan et largeur réglable ; feuilles de calcul à défilement virtuel, première ligne figée, onglets et copie de cellules ; diapositives PPTX par plan, avec avertissement lorsque des éléments complexes sont simplifiés. |

> **Niveaux de prise en charge :** les PDF, livres numériques, images et fichiers texte/journaux disposent de visionneuses dédiées en lecture seule. Les formats Office modernes (`.docx`, `.pptx`) et tableurs (`.xlsx`, `.xlsm`, `.xlsb`, `.xls`, `.ods`) offrent un aperçu léger sans Microsoft Office ni LibreOffice. Les anciens formats binaires `.doc` et `.ppt` sont reconnus et affichent une carte permettant de les ouvrir dans l’application par défaut plutôt qu’un rendu complet.

## Espace de travail et confidentialité

- **Lecture :** ouvrez plusieurs documents dans des onglets et choisissez parmi quatre thèmes (clair, papier, confort visuel et sombre). Les signets et les sessions sont conservés localement dans SQLite pour reprendre la lecture.
- **Ajustement de la vue :** depuis le menu d’affichage ou avec `Ctrl+K`, affichez un PDF en pleine largeur ou en page entière, ajustez une image à la fenêtre, réglez la largeur de lecture en Markdown/DOCX ou activez le retour à la ligne dans le code et les journaux. Le mode par défaut se règle dans les paramètres.
- **Capture et annotation :** appuyez sur `Alt+Shift+S` dans la fenêtre pour figer l’écran (le raccourci global et la réduction dans la zone de notification sont optionnels dans les paramètres ; par défaut, la fermeture quitte directement). Ajustez ou magnétisez la sélection, ajoutez formes, flèches, traits, surlignage, mosaïque ou texte, annulez/rétablissez et copiez dans le presse-papiers ou enregistrez en PNG.
- **Utilisation hors ligne :** l’interface propose les sept langues indiquées en haut de page. OmniView ne collecte aucune télémétrie et ne transmet pas vos documents. Le HTML des fichiers EPUB, Office et Markdown est nettoyé par `ammonia` et affiché avec une politique de sécurité du contenu stricte qui bloque les images distantes tant que l’hôte n’est pas autorisé.

## Raccourcis clavier

Ici, `Shift` désigne la touche Maj et `Esc` la touche Échap.

| Touches | Action |
| :--- | :--- |
| `Alt+Shift+S` | Capturer et annoter l’écran (raccourci global et variantes `Alt+A`, `Ctrl+Alt+A`, `F1` activables dans les paramètres). |
| `Ctrl+O` | Ouvrir des fichiers locaux (sélection multiple possible). |
| `Ctrl+K` | Ouvrir la palette de commandes pour changer d’onglet, de thème ou de langue, ou ajuster la vue. |
| `Ctrl+F` | Rechercher ou filtrer dans le document. |
| `Ctrl+W` / `Ctrl+Tab` / `Ctrl+1..9` | Fermer l’onglet actif / passer au suivant / atteindre un onglet par son numéro. |
| `Ctrl++` / `Ctrl+-` / `Ctrl+0` | Agrandir / réduire / revenir à 100 %. |
| `F11` / `F5` | Mode concentration / présentation PDF & PPTX. |
| `Esc` | Fermer une boîte de dialogue, la barre de recherche ou la capture en cours. |

## Architecture

Le cœur en Rust ne dépend d’aucune interface graphique. Un adaptateur léger assure l’intégration à Windows ; ce même cœur est conçu pour accueillir à terme des interfaces macOS, Linux et mobiles.

| Emplacement | Rôle |
| :--- | :--- |
| `apps/desktop/src`, `apps/desktop/src-tauri` | Interface en React 19, TypeScript et Tailwind CSS v4 ; adaptateur Tauri v2 pour les protocoles, l’impression, les raccourcis globaux et la capture d’écran. |
| `crates/omniview-{core,engine,vfs,storage}` | Interfaces communes, coordination des moteurs, routage des URI et stockage SQLite en mode WAL. |
| `crates/omniview-viewer-*`, `crates/omniview-{plugin-host,entitlement}` | Lecteurs indépendants par format, vérification des extensions et gestion des droits hors ligne. |
| `locales/`, `scripts/`, `tests/` | Catalogue des langues et dictionnaires, outils de compilation, génération d’échantillons et contrôles du projet. |

Consultez le [contrat d’architecture](docs/architecture.md) et la [conception de la phase 1](docs/phase1-design.md) (en chinois).

## Compiler à partir des sources

Sous Windows 10/11 x64, installez Rust stable (édition 2021 ou ultérieure), Node.js 20 ou ultérieur, pnpm et Python 3. Python sert à télécharger et vérifier `pdfium.dll` et à générer les échantillons de test. Il n’est pas livré avec l’application.

```powershell
git clone https://github.com/zgy520/omniview.git
cd omniview
python scripts/fetch_pdfium.py
pnpm --dir apps/desktop install
pnpm --dir apps/desktop tauri dev
```

Lancez `pnpm --dir apps/desktop tauri build` pour générer le programme d’installation : `target/release/bundle/nsis/OmniView_<version>_x64-setup.exe`.

### Exécuter les vérifications

```powershell
python tests/generators/generate_all.py --out tests/.generated --profile smoke
cargo fmt --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
pnpm --dir apps/desktop typecheck
pnpm --dir apps/desktop test
python tests/scripts/check_architecture.py
```

## Feuille de route

- **Phases 0 et 1 (disponibles) :** visionneuse multiformat en lecture seule, onglets et thèmes, capture d’écran et annotation, ajustement de la vue selon le format et interface en sept langues.
- **Phase 2 (prévue) :** édition de texte et de Markdown, annotation, signature, fusion et découpage de PDF, recadrage d’images et enregistrement des modifications.

## Contributions et licences

OmniView suit un modèle à cœur ouvert (« open core »). La visionneuse hors ligne et ses fonctions de base actuelles resteront gratuites et libres sous [licence MIT](LICENSE). Les futures fonctions payantes ne limiteront pas le cœur gratuit.

Les signalements de problèmes, les [discussions](https://github.com/zgy520/omniview/discussions) et les demandes d’intégration sont les bienvenus. Pour ajouter une langue à l’interface, créez `locales/<bcp47>/common.json` et inscrivez-la dans `locales/manifest.json`. Avant toute contribution, lancez les vérifications ci-dessus ; les tests de l’interface et le contrôle d’architecture vérifient les clés des dictionnaires. Pour signaler un problème de sécurité, suivez [SECURITY.md](SECURITY.md).

La bibliothèque `pdfium.dll` fournie provient de [PDFium](https://pdfium.googlesource.com/pdfium/) et de [pdfium-binaries](https://github.com/bblanchon/pdfium-binaries) (BSD-3-Clause / Apache-2.0).
