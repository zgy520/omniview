#!/usr/bin/env python3
"""Directory-tree sample generator for the resource explorer (EXP-01).

Deterministically creates a directory tree with a parameterized number of
items, depth, links (including a link cycle), long names and hidden/system-
style attributes (dotfiles on POSIX; attribute bits are Windows-only and
reported as skipped elsewhere). Can produce 100k-item samples.

Usage:
    python3 tests/generators/directory_tree_gen.py --out DIR --items 100000
    python3 tests/generators/directory_tree_gen.py --out DIR --items 1000 \
        --depth 4 --links 20 --long-names 10 --hidden 50

The output directory is created fresh; an existing non-empty directory is
refused unless --force is given (its contents are then removed).
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import sys


def build(out: str, items: int, depth: int, links: int, long_names: int,
          hidden: int, force: bool, flat: bool = False) -> dict:
    if os.path.isdir(out) and os.listdir(out):
        if not force:
            raise SystemExit(f"refusing to reuse non-empty directory: {out}")
        shutil.rmtree(out)
    os.makedirs(out, exist_ok=True)

    created = 0
    # Nested spine so depth is real, then fan files across leaf dirs.
    leaves = []
    spine = out
    for level in range(0 if flat else max(1, depth)):
        spine = os.path.join(spine, f"level-{level:02d}")
        os.makedirs(spine, exist_ok=True)
        created += 1
        leaves.append(spine)
    if flat:
        # Every item directly in `out` (single-directory snapshot samples).
        leaves = [out]
        fan = 0
    else:
        fan = max(1, min(64, items // 500 or 1))
    for i in range(fan):
        leaf = os.path.join(out, f"bucket-{i:03d}")
        os.makedirs(leaf, exist_ok=True)
        created += 1
        leaves.append(leaf)

    extensions = [".txt", ".pdf", ".png", ".md", ".xlsx", ".epub", ".log", ""]
    index = 0
    while created < items:
        leaf = leaves[index % len(leaves)]
        ext = extensions[index % len(extensions)]
        name = f"item-{index:06d}{ext}"
        path = os.path.join(leaf, name)
        with open(path, "wb") as fh:
            fh.write(b"x" * (index % 97))
        created += 1
        index += 1

    for i in range(long_names):
        name = ("long-" + "segment-" * 24 + f"{i:03d}.txt")[:240]
        with open(os.path.join(out, name), "wb") as fh:
            fh.write(b"long")
        created += 1
    for i in range(hidden):
        with open(os.path.join(out, f".hidden-{i:03d}"), "wb") as fh:
            fh.write(b"hidden")
        created += 1

    link_created = 0
    link_skipped = 0
    for i in range(links):
        target = leaves[i % len(leaves)]
        link = os.path.join(out, f"link-{i:03d}")
        try:
            os.symlink(target, link, target_is_directory=True)
            link_created += 1
        except (OSError, NotImplementedError):
            link_skipped += 1
    # One deliberate cycle: cycle-a -> cycle-b -> cycle-a (via parent).
    if links > 0:
        try:
            os.symlink(out, os.path.join(out, "cycle-to-root"),
                       target_is_directory=True)
            link_created += 1
        except (OSError, NotImplementedError):
            link_skipped += 1

    return {
        "out": out,
        "items_created": created,
        "depth": depth,
        "links_created": link_created,
        "links_skipped": link_skipped,
        "long_names": long_names,
        "hidden": hidden,
        "attributes": "dotfile-hidden (POSIX); Windows attribute bits not set by generator",
    }


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", required=True)
    parser.add_argument("--items", type=int, default=1000)
    parser.add_argument("--depth", type=int, default=3)
    parser.add_argument("--links", type=int, default=8)
    parser.add_argument("--long-names", type=int, default=4)
    parser.add_argument("--hidden", type=int, default=8)
    parser.add_argument("--force", action="store_true")
    parser.add_argument("--flat", action="store_true", help="all items in the top directory")
    args = parser.parse_args(argv)
    if args.items < 0 or args.depth < 0:
        parser.error("--items/--depth must be >= 0")
    summary = build(args.out, args.items, args.depth, args.links,
                    args.long_names, args.hidden, args.force, flat=args.flat)
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
