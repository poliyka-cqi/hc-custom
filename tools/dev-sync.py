#!/usr/bin/env python3
"""Mirrors this repo's mods into herdr-app while you edit them (Python 3.9+, standard library only).

herdr-app hot-reloads only files that really live in its own folder: it never
sees edits behind a symlink. So edit the mods in this repo and keep this
running: each save is copied to <herdr home>/mods/<mod> and Herdr reloads it.

It syncs one way, repo -> Herdr. On start it stops if Herdr's copy holds
changes the repo doesn't have (edited there directly), so nothing is lost;
move them into the repo first, or pass --force to take the repo's version.

  python3 tools/dev-sync.py           # sync, then keep watching (Ctrl+C stops)
  python3 tools/dev-sync.py --once    # sync once and exit
"""
import argparse
import hashlib
import shutil
import sys
import time
from datetime import datetime
from pathlib import Path

sys.dont_write_bytecode = True
import hc_common  # noqa: E402

REPO_MODS = Path(__file__).resolve().parent.parent / "mods"
APP_MODS = hc_common.app_home() / "mods"
POLL_SECONDS = 0.5
SETTLE_SECONDS = 0.2


def mod_files(root, mods):
    return {f"{m}/{rel}": p for m in mods for rel, p in hc_common.package_files(root / m).items()}


def digest(path):
    return hashlib.sha256(path.read_bytes()).digest()


def same_content(a, b):
    sa, sb = a.stat(), b.stat()
    if sa.st_size != sb.st_size:
        return False
    return sa.st_mtime_ns == sb.st_mtime_ns or digest(a) == digest(b)


def same_text(a, b):
    """Same bytes once CR is dropped: a CRLF/LF difference is not an edit."""
    return a.read_bytes().replace(b"\r", b"") == b.read_bytes().replace(b"\r", b"")


def log(mark, rel):
    print(f"[{datetime.now():%H:%M:%S}] {mark} {rel}")


def sync(check_drift=False):
    # A new mod waits until its mod.json exists (see hc_common.copy_order).
    mods = sorted(p.name for p in REPO_MODS.iterdir()
                  if p.is_dir() and ((APP_MODS / p.name).exists() or (p / "mod.json").exists()))
    src, dst = mod_files(REPO_MODS, mods), mod_files(APP_MODS, mods)
    copy = sorted((r for r in src if r not in dst or not same_content(src[r], dst[r])),
                  key=hc_common.copy_order)
    delete = sorted(r for r in dst if r not in src)

    if check_drift:
        # Herdr-only files, or Herdr's copy edited after the repo's.
        drift = delete + [r for r in copy if r in dst
                          and dst[r].stat().st_mtime_ns > src[r].stat().st_mtime_ns
                          and not same_text(src[r], dst[r])]
        if drift:
            print("Herdr 那份有 repo 沒有的修改，沒有同步任何檔案：", file=sys.stderr)
            for rel in sorted(set(drift)):
                print(f"  {rel}", file=sys.stderr)
            print("把這些改動搬進 repo 後再執行；或加 --force 以 repo 為準覆蓋。", file=sys.stderr)
            sys.exit(1)

    for rel in copy:
        target = APP_MODS / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src[rel], target)
        log("↻", rel)
    for rel in delete:
        dst[rel].unlink()
        log("✕", rel)
    return len(copy) + len(delete)


def snapshot():
    state = {}
    for rel, path in mod_files(REPO_MODS, [p.name for p in REPO_MODS.iterdir() if p.is_dir()]).items():
        try:
            st = path.stat()
        except FileNotFoundError:
            continue
        state[rel] = (st.st_mtime_ns, st.st_size)
    return state


def watch():
    print("監看中，存檔就會同步到 Herdr。Ctrl+C 結束。")
    seen = snapshot()
    while True:
        time.sleep(POLL_SECONDS)
        try:
            if snapshot() != seen:
                time.sleep(SETTLE_SECONDS)
                seen = snapshot()
                sync()
        except OSError as e:  # e.g. an editor's temp file vanished mid-copy; keep watching
            print(f"同步失敗，下次變更時再試：{e}", file=sys.stderr)


def main():
    p = argparse.ArgumentParser(description="Mirrors this repo's mods into herdr-app while you edit them.")
    p.add_argument("--once", action="store_true", help="sync once and exit")
    p.add_argument("--force", action="store_true", help="take the repo's version over changes made in Herdr's copy")
    args = p.parse_args()

    if not APP_MODS.is_dir():
        sys.exit(f"Herdr mods folder was not found: {APP_MODS}")
    if APP_MODS.is_symlink():
        sys.exit(f"{APP_MODS} is a link; Herdr won't hot-reload through it. Make it a real folder first.")

    changed = sync(check_drift=not args.force)
    print(f"已同步 {REPO_MODS} → {APP_MODS}（{changed} 個檔案有變更）")
    if not args.once:
        try:
            watch()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
