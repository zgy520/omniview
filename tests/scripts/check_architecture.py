"""Architecture fitness & i18n guardrails checker for OmniView."""

from __future__ import annotations

import ast
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
FORBIDDEN_CRATE_DEPS = ("tauri", "tokio", "windows", "objc2", "jni")
ICU_VAR_RE = re.compile(r"\{([a-zA-Z0-9_]+)(?:\s*,|\s*\})")
DOUBLE_BRACE_VAR_RE = re.compile(r"\{\{[a-zA-Z0-9_]+\}\}")


def flatten_dict(obj: dict, prefix: str = "") -> dict[str, str]:
    out: dict[str, str] = {}
    for k, v in obj.items():
        key = f"{prefix}.{k}" if prefix else k
        if isinstance(v, dict):
            out.update(flatten_dict(v, key))
        else:
            out[key] = str(v)
    return out


def extract_vars(template: str) -> set[str]:
    # ICU MessageFormat quoting: '' is a literal apostrophe and '{...}' is a
    # quoted literal, so a placeholder inside single quotes is NOT substituted
    # at render time. Strip quoted segments before extracting variables so a
    # translation like "'{action}'" is caught as a vars mismatch instead of
    # shipping the raw placeholder. A lone apostrophe before ordinary text
    # (French "l'utilisateur") is literal and starts no quote.
    out: list[str] = []
    i = 0
    while i < len(template):
        ch = template[i]
        if ch == "'":
            if template[i + 1 : i + 2] == "'":
                out.append("'")
                i += 2
                continue
            if template[i + 1 : i + 2] in ("{", "}", "#", "|"):
                end = template.find("'", i + 1)
                i = len(template) if end == -1 else end + 1
                continue
        out.append(ch)
        i += 1
    return set(ICU_VAR_RE.findall("".join(out)))


def check_pdfium_pin_values(fetch_source: str, descriptor_source: str) -> list[str]:
    """Compare build-time and runtime pins without executing the download script."""
    values: dict[str, str] = {}
    for node in ast.parse(fetch_source).body:
        if isinstance(node, ast.Assign):
            targets, value = node.targets, node.value
        elif isinstance(node, ast.AnnAssign):
            targets, value = [node.target], node.value
        else:
            continue
        if isinstance(value, ast.Constant) and isinstance(value.value, str):
            for target in targets:
                if isinstance(target, ast.Name):
                    values[target.id] = value.value

    errors = []
    for python_name, rust_name in (
        ("PDFIUM_VERSION", "PDFIUM_RELEASE"),
        ("EXPECTED_DLL_SHA256", "PDFIUM_WINDOWS_X64_SHA256"),
    ):
        match = re.search(rf'\bconst\s+{rust_name}\s*:\s*&str\s*=\s*"([^"]+)"\s*;', descriptor_source)
        expected = values.get(python_name)
        if expected is None or match is None or match.group(1) != expected:
            errors.append(f"PDFium build/runtime pin mismatch: {python_name} / {rust_name}")
    if not re.fullmatch(r"[0-9a-fA-F]{64}", values.get("EXPECTED_DLL_SHA256", "")):
        errors.append("PDFium entry SHA-256 pin must contain 64 hexadecimal digits")
    if not re.fullmatch(r"chromium/[0-9]+", values.get("PDFIUM_VERSION", "")):
        errors.append("PDFium release must be a fixed chromium build")
    if "/releases/latest/" in fetch_source or "/releases/latest/" in descriptor_source:
        errors.append("PDFium downloads must not follow releases/latest")
    return errors


def check_pdfium_pins() -> list[str]:
    return check_pdfium_pin_values(
        (ROOT / "scripts/fetch_pdfium.py").read_text(encoding="utf-8"),
        (ROOT / "crates/omniview-plugin-host/src/descriptor.rs").read_text(encoding="utf-8"),
    )


# Extensions the engine opens as first-class documents and that the installer
# must therefore register as file associations (QA-06). RAW extensions are
# parsed from the engine source so the two lists cannot drift apart.
REQUIRED_ASSOCIATION_EXTS = frozenset(
    {
        "pdf",
        "epub",
        "docx",
        "xlsx",
        "xlsm",
        "xlsb",
        "xls",
        "ods",
        "pptx",
        "png",
        "jpg",
        "jpeg",
        "webp",
        "gif",
        "bmp",
        "ico",
        "tif",
        "tiff",
        "svg",
        "avif",
        "psd",
        "psb",
        "txt",
        "log",
        "md",
        "markdown",
        "json",
        "jsonl",
        "ndjson",
        "csv",
        "tsv",
        "xml",
        "yaml",
        "yml",
        "toml",
        "ini",
    }
)


def check_file_association_values(conf: dict, raw_source: str) -> list[str]:
    errors = []
    associations = conf.get("bundle", {}).get("fileAssociations", [])
    declared: set[str] = set()
    for entry in associations:
        for ext in entry.get("ext", []):
            if ext in declared:
                errors.append(f"Duplicate file association extension: {ext}")
            declared.add(ext)
    raw_match = re.search(
        r"pub const SUPPORTED_RAW_EXTENSIONS: &\[&str\] = &\[(.*?)\];", raw_source, re.DOTALL
    )
    raw_exts = set(re.findall(r'"([a-z0-9]+)"', raw_match.group(1))) if raw_match else set()
    if not raw_exts:
        errors.append("SUPPORTED_RAW_EXTENSIONS not found in raw_preview.rs")
    for ext in sorted((REQUIRED_ASSOCIATION_EXTS | raw_exts) - declared):
        errors.append(f"Engine-supported extension missing from file associations: {ext}")
    return errors


def check_file_associations() -> list[str]:
    return check_file_association_values(
        json.loads(
            (ROOT / "apps/desktop/src-tauri/tauri.conf.json").read_text(encoding="utf-8")
        ),
        (ROOT / "crates/omniview-viewer-image/src/raw_preview.rs").read_text(encoding="utf-8"),
    )


MIGRATION_FILE_RE = re.compile(r"V(\d{3})__([a-z0-9_]+)\.sql")
MIGRATION_INCLUDE_RE = re.compile(
    r'\bconst\s+([A-Z0-9_]+)\s*:\s*&str\s*=\s*include_str!\(\s*"\.\./migrations/([^"]+)"\s*\)\s*;'
)
MIGRATION_LIST_RE = re.compile(
    r"\bconst\s+MIGRATIONS\s*:\s*&\[\s*\(\s*i64\s*,\s*&str\s*\)\s*\]\s*=\s*&\[(.*?)\]\s*;", re.DOTALL
)
MIGRATION_ENTRY_RE = re.compile(r"\(\s*(\d+)\s*,\s*([A-Z0-9_]+)\s*\)")
LATEST_VERSION_RE = re.compile(r"\bconst\s+LATEST_SCHEMA_VERSION\s*:\s*i64\s*=\s*(\d+)\s*;")


def check_migration_registry_values(file_names: list[str], db_source: str) -> list[str]:
    """Migration files, the `MIGRATIONS` table and `LATEST_SCHEMA_VERSION` in db.rs must agree.

    The runner applies only versions above the database's `MAX(version)`, so an unregistered
    file never runs, a wrong number skips or repeats a migration, and a stale latest version makes
    the next start refuse a database this build just upgraded.
    """
    errors: list[str] = []
    file_versions: dict[str, int] = {}
    for name in sorted(file_names):
        match = MIGRATION_FILE_RE.fullmatch(name)
        if match is None:
            errors.append(f"Migration file name must be VNNN__snake_case.sql: {name}")
            continue
        file_versions[name] = int(match.group(1))

    versions = sorted(file_versions.values())
    if len(set(versions)) != len(versions):
        errors.append(f"Migration version numbers must be unique: {versions}")
    if versions and versions != list(range(1, len(versions) + 1)):
        errors.append(f"Migration versions must run 1..N without gaps: {versions}")

    includes: dict[str, str] = {}
    included_files: list[str] = []
    for const_name, file_name in MIGRATION_INCLUDE_RE.findall(db_source):
        includes[const_name] = file_name
        included_files.append(file_name)
    for file_name in sorted(set(included_files)):
        if included_files.count(file_name) > 1:
            errors.append(f"Migration file included more than once in db.rs: {file_name}")
        if file_name not in file_names:
            errors.append(f"db.rs includes a missing migration file: {file_name}")

    list_match = MIGRATION_LIST_RE.search(db_source)
    if list_match is None:
        errors.append("db.rs must declare `const MIGRATIONS: &[(i64, &str)]`")
        return errors
    entries = [(int(v), c) for v, c in MIGRATION_ENTRY_RE.findall(list_match.group(1))]
    registered_versions = [version for version, _ in entries]
    if registered_versions != sorted(set(registered_versions)):
        errors.append(f"MIGRATIONS must be strictly ascending: {registered_versions}")

    registered_files: set[str] = set()
    for version, const_name in entries:
        file_name = includes.get(const_name)
        if file_name is None:
            errors.append(f"MIGRATIONS entry {version} uses {const_name}, which is not an include_str! constant")
            continue
        registered_files.add(file_name)
        expected = file_versions.get(file_name)
        if expected is not None and expected != version:
            errors.append(f"MIGRATIONS registers {file_name} as version {version}, file name says {expected}")
    for name in sorted(file_versions):
        if name not in registered_files:
            errors.append(f"Migration file is not registered in db.rs MIGRATIONS: {name}")

    latest_match = LATEST_VERSION_RE.search(db_source)
    if latest_match is None:
        errors.append("db.rs must declare `const LATEST_SCHEMA_VERSION: i64`")
    elif versions and int(latest_match.group(1)) != versions[-1]:
        errors.append(
            f"LATEST_SCHEMA_VERSION is {latest_match.group(1)} but the newest migration is V{versions[-1]:03}"
        )
    return errors


def check_migration_registry() -> list[str]:
    storage = ROOT / "crates" / "omniview-storage"
    return check_migration_registry_values(
        [p.name for p in (storage / "migrations").iterdir() if p.is_file()],
        (storage / "src" / "db.rs").read_text(encoding="utf-8"),
    )


def check_crates() -> list[str]:
    errors: list[str] = []
    crates_dir = ROOT / "crates"
    for cargo in crates_dir.glob("*/Cargo.toml"):
        crate_name = cargo.parent.name
        text = cargo.read_text(encoding="utf-8")
        for dep in FORBIDDEN_CRATE_DEPS:
            if re.search(rf"(?m)^\s*{re.escape(dep)}\s*=", text):
                errors.append(f"{crate_name}/Cargo.toml has forbidden UI/OS dependency: {dep}")
        if crate_name == "omniview-engine":
            for match in re.finditer(
                r"(?m)^\s*(omniview-(?:viewer|ext|editor)-[a-z0-9_-]+|omniview-notes)\s*=",
                text,
            ):
                errors.append(
                    f"omniview-engine/Cargo.toml must remain a pure microkernel and not depend on {match.group(1)}"
                )
        if crate_name.startswith("omniview-viewer-"):
            if re.search(r"(?m)^\s*omniview-vfs\s*=", text):
                errors.append(f"{crate_name}/Cargo.toml must not depend directly on omniview-vfs")
            for match in re.finditer(
                r"(?m)^\s*(omniview-(?:ext|editor)-[a-z0-9_-]+|omniview-notes)\s*=",
                text,
            ):
                errors.append(
                    f"{crate_name}/Cargo.toml must not depend on sibling/optional crate: {match.group(1)}"
                )
            for match in re.finditer(r"(?m)^\s*(omniview-viewer-[a-z0-9_-]+)\s*=", text):
                other = match.group(1)
                if other != crate_name:
                    errors.append(
                        f"{crate_name}/Cargo.toml must not depend on sibling viewer crate: {other}"
                    )
        if crate_name.startswith("omniview-editor-") or crate_name == "omniview-notes":
            if re.search(r"(?m)^\s*omniview-vfs\s*=", text):
                errors.append(f"{crate_name}/Cargo.toml must not depend directly on omniview-vfs")
            for match in re.finditer(
                r"(?m)^\s*(omniview-(?:viewer|editor)-[a-z0-9_-]+|omniview-notes)\s*=",
                text,
            ):
                other = match.group(1)
                if other != crate_name:
                    errors.append(
                        f"{crate_name}/Cargo.toml must not depend on sibling domain crate: {other}"
                    )

    # Guard omniview-core purity: no format-specific EngineEvent variants
    core_event = ROOT / "crates" / "omniview-core" / "src" / "event.rs"
    if core_event.exists():
        ev_text = core_event.read_text(encoding="utf-8")
        for forbidden_variant in ("TextIndexCompleted", "PdfSearchProgress", "ImagePrefetch", "EpubLoaded", "OfficeLoaded"):
            if re.search(rf"\b{forbidden_variant}\b", ev_text):
                errors.append(
                    f"omniview-core/src/event.rs must not contain format-specific variant {forbidden_variant}; use EngineEvent::ViewerEvent"
                )

    # Guard omniview-engine purity: no direct rusqlite dependency or hardcoded plugin IDs
    engine_cargo = ROOT / "crates" / "omniview-engine" / "Cargo.toml"
    if engine_cargo.exists():
        eng_cargo_text = engine_cargo.read_text(encoding="utf-8")
        if re.search(r"(?m)^\s*rusqlite\s*=", eng_cargo_text):
            errors.append(
                "omniview-engine/Cargo.toml must not depend directly on rusqlite; use omniview-core::StoragePort"
            )
    engine_plugin_rs = ROOT / "crates" / "omniview-engine" / "src" / "engine" / "plugin.rs"
    if engine_plugin_rs.exists():
        ep_text = engine_plugin_rs.read_text(encoding="utf-8")
        if re.search(r"\bPDFIUM_PLUGIN_ID\b", ep_text):
            errors.append(
                "omniview-engine/src/engine/plugin.rs must not hardcode PDFIUM_PLUGIN_ID; delegate generically via PluginHostPort"
            )

    # Guard desktop shell: no direct viewer crate or mobile FFI bridge dependency in src-tauri
    tauri_cargo = ROOT / "apps" / "desktop" / "src-tauri" / "Cargo.toml"
    if tauri_cargo.exists():
        tauri_text = tauri_cargo.read_text(encoding="utf-8")
        for match in re.finditer(
            r"(?m)^\s*(omniview-(?:viewer|editor)-[a-z0-9_-]+|omniview-notes)\s*=",
            tauri_text,
        ):
            errors.append(
                f"apps/desktop/src-tauri/Cargo.toml must not depend directly on {match.group(1)}; wire via omniview-wiring"
            )
        if re.search(r"(?m)^\s*omniview-ffi\s*=", tauri_text):
            errors.append(
                "apps/desktop/src-tauri/Cargo.toml must not depend on omniview-ffi; desktop uses omniview-engine directly"
            )

    # Data fitness function: SQL migrations must be append-only and non-destructive
    migrations_dir = ROOT / "crates" / "omniview-storage" / "migrations"
    if migrations_dir.exists():
        for sql_file in sorted(migrations_dir.glob("*.sql")):
            sql_text = sql_file.read_text(encoding="utf-8")
            if re.search(r"(?i)\bDROP\s+(?:TABLE|INDEX|TRIGGER|VIEW)\b", sql_text):
                errors.append(
                    f"Destructive DROP statement forbidden in migration: {sql_file.relative_to(ROOT)}"
                )
    return errors


def check_locales() -> list[str]:
    errors: list[str] = []
    manifest_path = ROOT / "locales" / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    default_code = manifest["default_locale"]

    dicts: dict[str, dict[str, str]] = {}
    for entry in manifest["locales"]:
        code = entry["code"]
        dict_path = ROOT / "locales" / code / "common.json"
        if not dict_path.exists():
            errors.append(f"Missing locale dictionary: {dict_path}")
            continue
        dicts[code] = flatten_dict(json.loads(dict_path.read_text(encoding="utf-8")))

    if default_code not in dicts:
        errors.append(f"Default locale {default_code} missing")
        return errors

    baseline = dicts[default_code]
    for code, mapping in dicts.items():
        missing = sorted(set(baseline.keys()) - set(mapping.keys()))
        extra = sorted(set(mapping.keys()) - set(baseline.keys()))
        if missing:
            errors.append(f"Locale {code} missing keys: {missing}")
        if extra:
            errors.append(f"Locale {code} has extra keys: {extra}")
        for key, base_val in baseline.items():
            if key in mapping:
                if DOUBLE_BRACE_VAR_RE.search(mapping[key]):
                    errors.append(
                        f"Locale {code} key '{key}' uses invalid double-brace placeholder '{{{{...}}}}'; use single-brace ICU syntax"
                    )
                base_vars = extract_vars(base_val)
                cur_vars = extract_vars(mapping[key])
                if base_vars != cur_vars:
                    errors.append(
                        f"Locale {code} key '{key}' ICU vars mismatch: expected {base_vars}, got {cur_vars}"
                    )
    return errors


# `t('ns.key')`, `i18n.t("ns.key")`, `cur.t(\n  'ns.key', {...})`; not `it(`, `split(`, `import(`.
I18N_CALL_RE = re.compile(r"""(?<![A-Za-z0-9_$])t\(\s*(['"])([A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+)\1""")
# Data tables that carry a key for a later `t(...)`: `labelKey: 'ns.key'`, `titleKey: "ns.key"`.
I18N_KEY_PROP_RE = re.compile(
    r"""\b[A-Za-z]*(?:[Ll]abel|[Tt]itle)Key\s*:\s*(['"])([A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+)\1"""
)


def check_i18n_key_usage_values(sources: dict[str, str], known_keys: set[str]) -> list[str]:
    """Every literal dictionary key referenced by the frontend must exist in the dictionaries.

    i18next renders an unknown key as the key itself, so a mistyped key ships as raw `ns.key`
    text in the UI. Type checking cannot see it, and `check_locales` only compares the
    dictionaries with each other. Keys built at run time are out of reach and are ignored.
    """
    errors: list[str] = []
    for rel_path in sorted(sources):
        content = sources[rel_path]
        seen: set[tuple[int, str]] = set()
        for pattern in (I18N_CALL_RE, I18N_KEY_PROP_RE):
            for match in pattern.finditer(content):
                key = match.group(2)
                if key in known_keys:
                    continue
                line_no = content.count("\n", 0, match.start(2)) + 1
                if (line_no, key) not in seen:
                    seen.add((line_no, key))
                    errors.append(f"i18n key missing from the dictionaries: {key} ({rel_path}:{line_no})")
    return errors


def check_i18n_key_usage() -> list[str]:
    manifest = json.loads((ROOT / "locales" / "manifest.json").read_text(encoding="utf-8"))
    # `check_locales` keeps every locale's key set identical to the default locale's.
    dict_path = ROOT / "locales" / manifest["default_locale"] / "common.json"
    known_keys = set(flatten_dict(json.loads(dict_path.read_text(encoding="utf-8"))))
    src_dir = ROOT / "apps" / "desktop" / "src"
    sources: dict[str, str] = {}
    for file in src_dir.rglob("*"):
        if file.suffix not in {".ts", ".tsx"} or "__tests__" in file.parts or "generated" in file.parts:
            continue
        sources[file.relative_to(ROOT).as_posix()] = file.read_text(encoding="utf-8")
    return check_i18n_key_usage_values(sources, known_keys)


IMPORT_RE = re.compile(r"""(?:from\s+|import\s*\(\s*)['"](\.[^'"]+)['"]""")
STATIC_IMPORT_RE = re.compile(r"""^\s*import\s+(?:[^'"]+\s+from\s+)?['"]([^'"]+)['"]""", re.M)
EAGER_ENTRY_FILES = frozenset({
    "App.tsx", "main.tsx", "components/explorer/ExplorerView.tsx",
    "components/TextViewer.tsx", "components/PdfViewer.tsx", "components/EpubViewer.tsx",
    "components/ImageViewer.tsx", "components/OfficeViewer.tsx",
})
LAZY_ONLY_PREFIXES = (
    "@codemirror/",
    "@lezer/",
    "./components/editor/",
    "../components/editor/",
    "./components/canvas/",
    "./components/notes/",
)

VIEWER_SLICES = ("text", "pdf", "image", "epub", "office")


def classify_frontend_viewer(rel_posix: str) -> str | None:
    if rel_posix == "components/TextViewer.tsx" or rel_posix.startswith("components/text/"):
        return "text"
    if rel_posix == "components/PdfViewer.tsx" or rel_posix.startswith("components/pdf/"):
        return "pdf"
    if rel_posix == "components/ImageViewer.tsx" or rel_posix.startswith("components/image/"):
        return "image"
    if rel_posix == "components/EpubViewer.tsx" or rel_posix.startswith("components/epub/"):
        return "epub"
    if rel_posix == "components/OfficeViewer.tsx" or rel_posix.startswith("components/office/"):
        return "office"
    return None


def resolve_relative_ts_import(src_file: Path, specifier: str, src_root: Path) -> str | None:
    base = (src_file.parent / specifier).resolve()
    candidates = [
        base,
        base.with_suffix(".tsx"),
        base.with_suffix(".ts"),
        base / "index.tsx",
        base / "index.ts",
    ]
    for cand in candidates:
        if cand.is_file():
            try:
                return cand.relative_to(src_root).as_posix()
            except ValueError:
                return None
    return None


def check_static_boundaries(graph: dict[str, set[str]]) -> list[str]:
    """Follow runtime imports and re-exports, allowing dynamic imports and type-only edges."""
    errors = []
    pending = list(EAGER_ENTRY_FILES)
    visited = set()
    while pending:
        src = pending.pop()
        if src in visited:
            continue
        visited.add(src)
        for dest in graph.get(src, ()):
            if dest.startswith(("@codemirror/", "@lezer/", "components/editor/", "components/canvas/", "components/notes/")):
                errors.append(f"Read-only path statically loads a Phase 2 module: {src} -> {dest}")
            elif dest in graph:
                pending.append(dest)
    for src, imports in graph.items():
        if src.startswith(("components/editor/", "components/canvas/")):
            for dest in imports:
                if dest.startswith("components/explorer/") or (
                    src.startswith("components/canvas/") and dest == "services/editorClient.ts"
                ):
                    errors.append(f"Cross-domain UI import: {src} -> {dest}")
    return errors


RUNTIME_IMPORT_RE = re.compile(
    r"""^\s*(?:import\s+(?!type\b)(?:[^;'"()]+?\s+from\s+)?|"""
    r"""export\s+(?:\*|\{[^}]*\})\s+from\s+)['"]([^'"]+)['"]""", re.M
)


def check_frontend_antipatterns() -> list[str]:
    errors: list[str] = []
    graph: dict[str, set[str]] = {}
    src_dir = (ROOT / "apps" / "desktop" / "src").resolve()
    for file in src_dir.rglob("*"):
        if file.suffix not in {".ts", ".tsx"} or "__tests__" in file.parts:
            continue
        content = file.read_text(encoding="utf-8")
        rel_from_root = file.relative_to(ROOT)
        rel_posix = file.relative_to(src_dir).as_posix()
        if "last_known_path" in content:
            errors.append(f"Forbidden raw path field in {rel_from_root}")
        if re.search(r"""(?:locale|lang|language)\s*===\s*['"](?:zh-CN|zh-TW|en|ja|ko|de|fr)['"]""", content):
            errors.append(f"Forbidden hardcoded locale branch in {rel_from_root}")

        graph[rel_posix] = {
            (resolve_relative_ts_import(file, spec, src_dir) or spec) if spec.startswith(".") else spec
            for spec in RUNTIME_IMPORT_RE.findall(content)
        }
        src_slice = classify_frontend_viewer(rel_posix)
        if src_slice is not None:
            for match in IMPORT_RE.finditer(content):
                resolved = resolve_relative_ts_import(file, match.group(1), src_dir)
                if resolved is None:
                    continue
                tgt_slice = classify_frontend_viewer(resolved)
                if tgt_slice is not None and tgt_slice != src_slice:
                    errors.append(
                        f"Cross-viewer import forbidden: {rel_posix} ({src_slice}) -> {resolved} ({tgt_slice})"
                    )
                if resolved.startswith("types/"):
                    type_mod = Path(resolved).stem
                    if type_mod in VIEWER_SLICES and type_mod != src_slice:
                        errors.append(
                            f"Cross-viewer type import forbidden: {rel_posix} ({src_slice}) -> {resolved}"
                        )
                if resolved.startswith("services/") and resolved.endswith("Client.ts"):
                    client_mod = Path(resolved).stem.removesuffix("Client")
                    if client_mod in VIEWER_SLICES and client_mod != src_slice:
                        errors.append(
                            f"Cross-viewer client import forbidden: {rel_posix} ({src_slice}) -> {resolved}"
                        )

        if rel_posix == "types/core.ts":
            for match in IMPORT_RE.finditer(content):
                resolved = resolve_relative_ts_import(file, match.group(1), src_dir)
                if resolved and resolved.startswith("types/") and Path(resolved).stem in VIEWER_SLICES:
                    errors.append(
                        f"Core frontend types must stay format-agnostic: {rel_posix} imports {resolved}"
                    )

        if rel_posix.startswith("utils/"):
            for match in IMPORT_RE.finditer(content):
                resolved = resolve_relative_ts_import(file, match.group(1), src_dir)
                if resolved and resolved.startswith("types/") and Path(resolved).stem in VIEWER_SLICES:
                    errors.append(
                        f"Global shared utils must stay format-agnostic: {rel_posix} imports {resolved}"
                    )
                if resolved and resolved.startswith("services/") and resolved.endswith("Client.ts"):
                    client_mod = Path(resolved).stem.removesuffix("Client")
                    if client_mod in VIEWER_SLICES:
                        errors.append(
                            f"Global shared utils must not import viewer client: {rel_posix} imports {resolved}"
                        )

        if rel_posix == "store/appStore.ts":
            for match in IMPORT_RE.finditer(content):
                resolved = resolve_relative_ts_import(file, match.group(1), src_dir)
                if resolved and resolved.startswith("types/") and Path(resolved).stem in VIEWER_SLICES:
                    errors.append(
                        f"Global store must stay format-agnostic: {rel_posix} imports {resolved}"
                    )
        if rel_posix in EAGER_ENTRY_FILES:
            for match in STATIC_IMPORT_RE.finditer(content):
                spec = match.group(1)
                if spec.startswith(LAZY_ONLY_PREFIXES):
                    errors.append(
                        f"Eager entry {rel_posix} must lazy-load heavy Phase 2 module instead of statically importing {spec}"
                    )
    errors.extend(check_static_boundaries(graph))
    return errors


def check_core_command_registration() -> list[str]:
    """Ensure every command in generated CORE_COMMANDS is registered in Tauri."""
    core_ts = (ROOT / "apps/desktop/src/generated/core.ts").read_text(encoding="utf-8")
    lib_rs = (ROOT / "apps/desktop/src-tauri/src/lib.rs").read_text(encoding="utf-8")
    core_block = re.search(r"export const CORE_COMMANDS = \{([^}]*)\}\s*as const;", core_ts, re.S)
    handler_block = re.search(r"tauri::generate_handler!\[([^\]]*)\]", lib_rs, re.S)
    if core_block is None or handler_block is None:
        return ["Failed to locate CORE_COMMANDS or tauri::generate_handler! block"]
    core_cmds = set(re.findall(r':\s*"([^"]+)"', core_block.group(1)))
    registered = set(re.findall(r"::([a-z0-9_]+)\b", handler_block.group(1)))
    missing = sorted(core_cmds - registered)
    return [
        f"CORE_COMMANDS entry not registered in apps/desktop/src-tauri/src/lib.rs: {cmd}"
        for cmd in missing
    ]


def main() -> int:
    failures = []
    failures.extend(check_crates())
    failures.extend(check_locales())
    failures.extend(check_i18n_key_usage())
    failures.extend(check_frontend_antipatterns())
    failures.extend(check_pdfium_pins())
    failures.extend(check_file_associations())
    failures.extend(check_migration_registry())
    failures.extend(check_core_command_registration())
    if failures:
        for f in failures:
            print(f"[FAIL] {f}", file=sys.stderr)
        return 1
    print("Architecture & i18n checks passed: 0 violations.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
