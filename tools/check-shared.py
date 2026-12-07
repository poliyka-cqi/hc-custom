#!/usr/bin/env python3
"""Verify that shared helper copies inside mods/ stay identical to their source."""
import argparse
from pathlib import Path
import shutil
import sys

ROOT = Path(__file__).resolve().parent.parent

SOURCE_COPIES = {
    "shared/platform.js": [
        "mods/inspector/platform.js",
        "mods/manager-view/platform.js",
        "mods/terminal-visual/platform.js",
        "mods/transfer-files/platform.js",
    ],
}

PEER_GROUPS = {
    "list-ends.js": [
        "mods/manager-view/list-ends.js",
        "mods/navigable-changes/list-ends.js",
        "mods/navigable-spaces/list-ends.js",
        "mods/transfer-files/list-ends.js",
    ],
    "panel-search.js": [
        "mods/manager-view/panel-search.js",
        "mods/transfer-files/panel-search.js",
    ],
}


def read_normalized(path):
    return path.read_bytes().replace(b"\r\n", b"\n")


def sync_sources():
    for src_rel, dst_rels in SOURCE_COPIES.items():
        src = ROOT / src_rel
        if not src.is_file():
            print(f"MISSING source: {src_rel}", file=sys.stderr)
            return 1
        for dst_rel in dst_rels:
            dst = ROOT / dst_rel
            shutil.copyfile(src, dst)
            print(f"synced {src_rel} -> {dst_rel}")
    return 0


def check_all():
    errors = []
    checked = 0

    for src_rel, expected_rels in SOURCE_COPIES.items():
        src = ROOT / src_rel
        if not src.is_file():
            errors.append(f"missing source: {src_rel}")
            continue
        expected_bytes = read_normalized(src)
        filename = src.name
        discovered = sorted(
            str(p.relative_to(ROOT).as_posix())
            for p in (ROOT / "mods").glob(f"*/{filename}")
        )
        targets = sorted(set(expected_rels) | set(discovered))
        for dst_rel in targets:
            dst = ROOT / dst_rel
            if not dst.is_file():
                errors.append(f"missing copy: {dst_rel} (source: {src_rel})")
                continue
            checked += 1
            if read_normalized(dst) != expected_bytes:
                errors.append(f"mismatch: {dst_rel} differs from {src_rel}")

    for filename, expected_rels in PEER_GROUPS.items():
        discovered = sorted(
            str(p.relative_to(ROOT).as_posix())
            for p in (ROOT / "mods").glob(f"*/{filename}")
        )
        targets = sorted(set(expected_rels) | set(discovered))
        ref_rel = None
        ref_bytes = None
        for dst_rel in targets:
            dst = ROOT / dst_rel
            if not dst.is_file():
                errors.append(f"missing peer copy: {dst_rel}")
                continue
            data = read_normalized(dst)
            checked += 1
            if ref_bytes is None:
                ref_rel, ref_bytes = dst_rel, data
            elif data != ref_bytes:
                errors.append(f"mismatch: {dst_rel} differs from {ref_rel}")

    if errors:
        for err in errors:
            print(f"ERROR: {err}", file=sys.stderr)
        return 1

    print(f"OK: verified {checked} shared file copies across mods/")
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--sync",
        action="store_true",
        help="Copy canonical shared/ files to their mod targets before checking.",
    )
    args = parser.parse_args()
    if args.sync:
        rc = sync_sources()
        if rc != 0:
            return rc
    return check_all()


if __name__ == "__main__":
    sys.exit(main())
