"""What install.py and dev-sync.py both need to know about a Herdr home."""
import os
from pathlib import Path

NOT_OURS = {"jsconfig.json", ".DS_Store"}


def app_home():
    return Path(os.environ.get("HERDR_APP_HOME") or Path.home() / ".config" / "herdr-app")


def is_generated(path):
    """Herdr rewrites these in every mod folder; they are not part of the package."""
    return path.name in NOT_OURS or path.name.endswith(".d.ts")


def copy_order(rel):
    """Sort key for copying: Herdr docks a mod folder it sees without mod.json into the
    layout as a panel, so mod.json goes in first."""
    return rel.rsplit("/", 1)[-1] != "mod.json", rel


def package_files(root):
    """{path relative to root, as posix: absolute path} of the package files under root, in copy order."""
    rels = {p.relative_to(root).as_posix(): p for p in root.rglob("*") if p.is_file() and not is_generated(p)}
    return {rel: rels[rel] for rel in sorted(rels, key=copy_order)}
