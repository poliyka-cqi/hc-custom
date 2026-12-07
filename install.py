#!/usr/bin/env python3
"""Installs hc-custom components into herdr-app (Python 3.9+, standard library only).

With no arguments in a terminal, opens a checklist to pick components. Required
components are added automatically, and only the key bindings of the chosen
components are merged into keys.json.

  python3 install.py                              # interactive checklist
  python3 install.py --list                       # show components
  python3 install.py --mods manager-view,tab-sort # just these (and what they need)
  python3 install.py --all --exclude fonts        # everything except fonts
  python3 install.py --mods tab-sort --dry-run    # show the plan, change nothing
"""
import argparse
import copy
import curses
import json
import shutil
import subprocess
import sys
import unicodedata
from collections import namedtuple
from datetime import datetime
from pathlib import Path

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT / "tools"))
import hc_common  # noqa: E402

HOME = hc_common.app_home()
BACKUP_DIR = HOME / "backups" / "hc-custom" / datetime.now().strftime("%Y%m%d-%H%M%S")
KEYS_PATH = HOME / "keys.json"
SETTINGS_PATH = HOME / "settings.json"

MANIFEST = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))
COMPONENTS = MANIFEST["components"]
BY_ID = {c["id"]: c for c in COMPONENTS}

Binding = namedtuple("Binding", "section key action current")


def is_installed(c):
    if c["kind"] == "mod":
        return (HOME / "mods" / c["id"] / "main.js").exists()
    if c["kind"] == "layout":
        return (HOME / "layouts" / f"{c['id']}.json").exists()
    if c["kind"] == "fonts":
        return any((HOME / "fonts").glob("FiraCode*"))
    return False


def assert_known(ids):
    unknown = [i for i in ids if i not in BY_ID]
    if unknown:
        sys.exit(f"Unknown component(s): {', '.join(unknown)}. Run python3 install.py --list to see them.")


def closure(ids, neighbors):
    """ids plus everything reachable through neighbors, in manifest order."""
    seen, queue = set(), list(ids)
    while queue:
        i = queue.pop(0)
        if i not in seen:
            seen.add(i)
            queue.extend(neighbors(i))
    return [c["id"] for c in COMPONENTS if c["id"] in seen]


def resolve(ids):
    """Everything ids need, transitively."""
    return closure(ids, lambda i: BY_ID[i].get("requires", []))


def dependents(id_):
    """Components that need id_, transitively (unchecking id_ unchecks them)."""
    needing = lambda i: [c["id"] for c in COMPONENTS if i in c.get("requires", [])]
    return [d for d in closure([id_], needing) if d != id_]


def show_list():
    print(f"\nhc-custom {MANIFEST['version']} components  (Herdr home: {HOME})\n")
    for c in COMPONENTS:
        print(f"  {c['id']:<20} {c['kind']:<7} {'installed' if is_installed(c) else '':<10} {c['title']}")
        print(f"  {'':<20} {c['description']}")
        if c.get("requires"):
            print(f"  {'':<20} requires: {', '.join(c['requires'])}")
    print()


def cells(ch):
    return 2 if unicodedata.east_asian_width(ch) in "WF" else 1


def fit(text, width):
    if sum(map(cells, text)) <= width:
        return text
    out, used = "", 0
    for ch in text:
        if used + cells(ch) > width - 1:
            break
        out, used = out + ch, used + cells(ch)
    return out + "…"


def select_interactive(initial):
    """Arrow-key checklist. Returns the chosen ids, or None when cancelled."""
    chosen = set(initial)
    n = len(COMPONENTS)
    state = {"cursor": 0, "top": 0, "note": ""}

    def toggle(id_):
        if id_ in chosen:
            gone = [d for d in dependents(id_) if d in chosen]
            chosen.difference_update([id_, *gone])
            return f"也取消了需要它的：{', '.join(gone)}" if gone else ""
        need = resolve([id_])
        added = [d for d in need if d != id_ and d not in chosen]
        chosen.update(need)
        return f"一併勾選它需要的：{', '.join(added)}" if added else ""

    def loop(scr):
        try:
            curses.curs_set(0)
        except curses.error:
            pass
        while True:
            rows, cols = scr.getmaxyx()
            visible = max(1, rows - 5)
            cursor = state["cursor"]
            state["top"] = top = min(max(state["top"], cursor - visible + 1), cursor)

            def put(y, text, attr=0):
                try:
                    scr.addstr(y, 0, fit(text, cols - 1), attr)
                except curses.error:
                    pass

            scr.erase()
            put(0, "選擇要安裝的元件", curses.A_BOLD)
            put(1, "  ↑↓ 或 j/k 移動 · Space 勾選 · a 全選 · n 全不選 · Enter 安裝 · q 取消", curses.A_DIM)
            for y, i in enumerate(range(top, min(n, top + visible)), start=3):
                c = COMPONENTS[i]
                box = "[x]" if c["id"] in chosen else "[ ]"
                tag = " (已安裝)" if is_installed(c) else ""
                attr = curses.A_BOLD if i == cursor else 0 if c["id"] in chosen else curses.A_DIM
                put(y, f"{'>' if i == cursor else ' '} {box} {c['title']}{tag} — {c['description']}", attr)
            put(rows - 1, state["note"], curses.A_DIM)
            state["note"] = ""

            key = scr.getch()
            if key in (curses.KEY_UP, ord("k")):
                state["cursor"] = (cursor - 1) % n
            elif key in (curses.KEY_DOWN, ord("j")):
                state["cursor"] = (cursor + 1) % n
            elif key in (10, 13, curses.KEY_ENTER):
                return [c["id"] for c in COMPONENTS if c["id"] in chosen]
            elif key in (27, ord("q")):
                return None
            elif key == ord("a"):
                chosen.update(c["id"] for c in COMPONENTS)
            elif key == ord("n"):
                chosen.clear()
            elif key == ord(" "):
                state["note"] = toggle(COMPONENTS[cursor]["id"])

    curses.set_escdelay(25)
    return curses.wrapper(loop)


def backup(path):
    if path.is_file():
        dest = BACKUP_DIR / path.relative_to(HOME)
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(path, dest)


def copy_file(src, dst, back_up=False):
    """Copies src over dst unless they already match, so a re-run changes nothing."""
    if dst.is_file() and dst.read_bytes() == src.read_bytes():
        return
    dst.parent.mkdir(parents=True, exist_ok=True)
    if back_up:
        backup(dst)
    shutil.copy2(src, dst)


def read_json(path):
    text = path.read_text(encoding="utf-8") if path.is_file() else ""
    return json.loads(text) if text.strip() else {}


def write_json(path, value):
    backup(path)
    path.write_text(json.dumps(value, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def key_bindings(c, keys):
    tables = [c.get("keys", {})]
    if sys.platform == "darwin":
        tables.append(c.get("keys_macos", {}))
    return [
        Binding(section, key, action, keys.get(section, {}).get(key))
        for table in tables
        for section, entries in table.items()
        for key, action in entries.items()
    ]


def install_mod(c, skip_icons):
    src = ROOT / "mods" / c["id"]
    if not src.is_dir():
        sys.exit(f"Package path was not found: {src}")
    for rel, path in hc_common.package_files(src).items():
        if not (skip_icons and rel.lower().startswith("material-icons")):
            copy_file(path, HOME / "mods" / c["id"] / rel)


def install_fonts(c):
    for font in sorted((ROOT / "fonts").iterdir()):
        if font.is_file():
            copy_file(font, HOME / "fonts" / font.name)
    settings = read_json(SETTINGS_PATH)
    merged = {**settings, **read_json(ROOT / c["settings"])}
    if merged != settings:
        write_json(SETTINGS_PATH, merged)


def check_mod(c):
    result = subprocess.run(["herdr-app", "check", str(HOME / "mods" / c["id"])], capture_output=True, text=True)
    if result.returncode:
        print((result.stdout + result.stderr).strip(), file=sys.stderr)
    return result.returncode == 0


def split_ids(values):
    return [i for v in values or [] for i in v.split(",") if i]


def parse_args():
    p = argparse.ArgumentParser(description="Installs hc-custom components into herdr-app.")
    p.add_argument("--mods", action="append", metavar="ID[,ID...]", help="install just these (and what they need)")
    p.add_argument("--exclude", action="append", metavar="ID[,ID...]", help="leave these out")
    p.add_argument("--all", action="store_true", help="install every component without the checklist")
    p.add_argument("--list", action="store_true", help="show components and whether they are installed")
    p.add_argument("--dry-run", action="store_true", help="show the plan, change nothing")
    p.add_argument("--overwrite-keys", action="store_true", help="replace key bindings you already set to something else")
    p.add_argument("--skip-icons", action="store_true", help="don't install the Files Material icons")
    return p.parse_args()


def main():
    args = parse_args()
    if args.list:
        return show_list()

    mods, exclude = split_ids(args.mods), split_ids(args.exclude)
    assert_known(mods + exclude)

    interactive = not mods and not args.all and sys.stdin.isatty()
    if interactive and not sys.stdout.isatty():
        sys.exit("勾選清單需要終端機輸出；要記錄 log 請加 --all 或 --mods。")
    if mods:
        requested = mods
    elif args.all or not interactive:
        requested = [c["id"] for c in COMPONENTS]
    else:
        initial = [c["id"] for c in COMPONENTS if c["id"] not in exclude]
        requested = select_interactive(resolve(initial))
        if requested is None:
            return print("已取消，沒有變更任何檔案。")

    requested = [i for i in requested if i not in exclude]
    selected = resolve(requested)
    blocked = [i for i in selected if i in exclude]
    if blocked:
        sys.exit(f"Excluded component(s) are required by the selection: {', '.join(blocked)}")
    if not selected:
        return print("沒有選擇任何元件。")
    chosen = [BY_ID[i] for i in selected]

    print("\n將安裝：")
    for c in chosen:
        print(f"  - {c['id']:<20} {c['title']}{'' if c['id'] in requested else '  (依賴自動加入)'}")

    keys = read_json(KEYS_PATH)
    bindings = [b for c in chosen for b in key_bindings(c, keys)]
    conflicts = [b for b in bindings if b.current is not None and b.current != b.action]
    replace = args.overwrite_keys
    if conflicts:
        print("\n這些按鍵你已經綁了別的動作：")
        for b in conflicts:
            print(f"  [{b.section}] {b.key}: {json.dumps(b.current, ensure_ascii=False)}  →  {json.dumps(b.action, ensure_ascii=False)}")
        if not replace and interactive and not args.dry_run:
            replace = input("要覆蓋它們嗎？[y/N] ").strip().lower() in ("y", "yes")
        if not replace:
            print("保留你原本的設定，略過這些按鍵（加 --overwrite-keys 可覆蓋）。")

    if args.dry_run:
        print(f"\nDry run：會合併 {len(bindings)} 個按鍵（{len(conflicts)} 個衝突，{'會覆蓋' if replace else '會略過'}），沒有變更任何檔案。")
        return

    if not HOME.is_dir():
        sys.exit(f"Herdr app home was not found: {HOME}")
    if not shutil.which("herdr-app"):
        sys.exit("herdr-app was not found on PATH.")

    for c in chosen:
        if c["kind"] == "mod":
            install_mod(c, args.skip_icons)
    for c in chosen:
        if c["kind"] == "layout":
            copy_file(ROOT / c["file"], HOME / "layouts" / f"{c['id']}.json", back_up=True)

    merged = copy.deepcopy(keys)
    for b in bindings:
        if b not in conflicts or replace:
            merged.setdefault(b.section, {})[b.key] = b.action
    if merged != keys:
        write_json(KEYS_PATH, merged)

    for c in chosen:
        if c["kind"] == "fonts":
            install_fonts(c)

    failed = [c["id"] for c in chosen if c["kind"] == "mod" and not check_mod(c)]
    if failed:
        sys.exit(f"Herdr mod checks failed: {', '.join(failed)}")

    print(f"\n已安裝到 {HOME}")
    if BACKUP_DIR.exists():
        print(f"備份：{BACKUP_DIR}")
    if "manager-workspace" in selected:
        print("切換版面：herdr-app do layout.switch --name manager-workspace")


if __name__ == "__main__":
    main()
