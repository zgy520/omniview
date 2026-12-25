"""Phase 1 Release Size & Bundle Fitness Check Script for OmniView.

Two modes:

- Default: combined LZMA payload (EXE + bundled PDFium) and any NSIS
  installer must stay under 15 MB.
- Incremental A/B (`--baseline PATH --candidate PATH`): compares two build
  artifacts (installer, EXE, or any file) built with a module off vs on and
  judges the delta against a cumulative cap (default 300 KB, the explorer
  stage A+B budget). Both raw and LZMA sizes are reported: NSIS/LZMA
  installer delta is the user-facing number, raw EXE delta shows the code
  cost before compression. Build both sides with identical flags/profile;
  only the module toggle may differ.
"""

from __future__ import annotations

import argparse
import lzma
import sys
from pathlib import Path

WARN_LIMIT_BYTES = 12 * 1024 * 1024
LIMIT_BYTES = 15 * 1024 * 1024
DEFAULT_INCREMENT_CAP_BYTES = 300 * 1024


def main() -> int:
    parser = argparse.ArgumentParser(description="Verify OmniView Phase 1 release size budgets")
    parser.add_argument(
        "--root",
        type=Path,
        default=Path(__file__).resolve().parent.parent.parent,
        help="Repository root",
    )
    parser.add_argument(
        "--target-dir",
        type=Path,
        default=None,
        help="Cargo target directory holding the Release build (default: <root>/target)",
    )
    parser.add_argument("--baseline", type=Path, default=None,
                        help="A/B mode: artifact built with the module off")
    parser.add_argument("--candidate", type=Path, default=None,
                        help="A/B mode: artifact built with the module on")
    parser.add_argument("--increment-cap-kb", type=int, default=300,
                        help="A/B cumulative increment cap in KB (default 300)")
    args = parser.parse_args()
    if (args.baseline is None) != (args.candidate is None):
        parser.error("--baseline and --candidate must be given together")
    if args.baseline is not None:
        return check_increment(args.baseline, args.candidate,
                               args.increment_cap_kb * 1024)
    root = args.root
    release = (args.target_dir or root / "target") / "release"

    exe = release / "omniview-desktop.exe"
    # Tauri copies bundled resources into `resources/` next to the EXE; fall back
    # to the source resources directory when inspecting a raw `cargo build --release`.
    dll_candidates = [
        release / "resources" / "pdfium.dll",
        release / "pdfium.dll",
        root / "apps" / "desktop" / "src-tauri" / "resources" / "pdfium.dll",
    ]
    dll = next((p for p in dll_candidates if p.is_file()), dll_candidates[0])
    if not exe.is_file():
        print(f"ERROR: missing Release EXE: {exe}", file=sys.stderr)
        return 1
    if not dll.is_file():
        print(f"ERROR: missing bundled PDFium DLL: {dll}", file=sys.stderr)
        return 1

    exe_bytes = exe.stat().st_size
    dll_bytes = dll.stat().st_size
    lzma_exe = len(lzma.compress(exe.read_bytes()))
    lzma_dll = len(lzma.compress(dll.read_bytes()))
    lzma_total = lzma_exe + lzma_dll

    print(
        f"Release EXE: {exe_bytes} B ({exe_bytes / 1048576:.2f} MB), "
        f"LZMA={lzma_exe / 1048576:.2f} MB"
    )
    print(
        f"Bundled PDFium: {dll_bytes} B ({dll_bytes / 1048576:.2f} MB), "
        f"LZMA={lzma_dll / 1048576:.2f} MB"
    )
    print(f"Combined LZMA Payload: {lzma_total} B ({lzma_total / 1048576:.2f} MB)")

    if lzma_total >= LIMIT_BYTES:
        print("FITNESS FAIL: Combined LZMA payload exceeds 15 MB", file=sys.stderr)
        return 1
    if lzma_total >= WARN_LIMIT_BYTES:
        print(
            f"FITNESS WARN: Combined LZMA payload ({lzma_total / 1048576:.2f} MB) exceeds 12 MB warning threshold",
            file=sys.stderr,
        )

    nsis_dir = release / "bundle" / "nsis"
    if nsis_dir.is_dir():
        installers = sorted(nsis_dir.glob("*-setup.exe"))
        for inst in installers:
            sz = inst.stat().st_size
            print(f"NSIS Installer: {inst.name} = {sz} B ({sz / 1048576:.2f} MB)")
            if sz >= LIMIT_BYTES:
                print(f"FITNESS FAIL: {inst.name} exceeds 15 MB", file=sys.stderr)
                return 1
            if sz >= WARN_LIMIT_BYTES:
                print(
                    f"FITNESS WARN: {inst.name} ({sz / 1048576:.2f} MB) exceeds 12 MB warning threshold",
                    file=sys.stderr,
                )

    print("Size fitness gate PASSED (< 15 MB).")
    return 0


def check_increment(baseline: Path, candidate: Path, cap_bytes: int) -> int:
    for path in (baseline, candidate):
        if not path.is_file():
            print(f"ERROR: missing artifact: {path}", file=sys.stderr)
            return 1
    base_raw = baseline.stat().st_size
    cand_raw = candidate.stat().st_size
    base_lzma = len(lzma.compress(baseline.read_bytes()))
    cand_lzma = len(lzma.compress(candidate.read_bytes()))
    print(f"Baseline:  {baseline} raw={base_raw} B LZMA={base_lzma} B")
    print(f"Candidate: {candidate} raw={cand_raw} B LZMA={cand_lzma} B")
    print(f"Increment: raw={cand_raw - base_raw:+d} B LZMA={cand_lzma - base_lzma:+d} B "
          f"(cap {cap_bytes} B)")
    # The cap judges the worse of the two views so neither raw code growth
    # nor installer growth can hide behind compression.
    worst = max(cand_raw - base_raw, cand_lzma - base_lzma)
    if worst > cap_bytes:
        print(f"FITNESS FAIL: increment {worst} B exceeds cap {cap_bytes} B",
              file=sys.stderr)
        return 1
    print("Increment fitness gate PASSED.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
