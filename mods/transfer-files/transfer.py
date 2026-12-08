"""Stream files between this computer and the SSH machine selected in Herdr."""
from contextlib import contextmanager
import errno
import json
import os
from pathlib import Path, PurePosixPath
import re
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile


def downloads():
    folder = Path.home() / "Downloads"
    if sys.platform == "win32":
        import winreg
        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER,
                                r"Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders") as key:
                value = winreg.QueryValueEx(key, "{374DE290-123F-4565-9164-39C4925E467B}")[0]
            folder = Path(os.path.expandvars(value))
        except OSError:
            pass
    folder.mkdir(parents=True, exist_ok=True)
    return folder


def local_name(name):
    if os.name != "nt":
        name = re.sub(r'[/\x00]', "_", name)
        return "download" if name in ("", ".", "..") else name
    name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", name).rstrip(" .") or "download"
    is_reserved = getattr(os.path, "isreserved", None)
    return "_" + name if is_reserved and is_reserved(name) else name


def size_of(stream):
    info = os.fstat(stream.fileno())
    if not stat.S_ISREG(info.st_mode):
        raise ValueError("Please select a regular file.")
    return info.st_size


@contextmanager
def stage(source, size, destination):
    with tempfile.NamedTemporaryFile(dir=destination, prefix=".herdr-copy-", delete=False) as out:
        temp = Path(out.name)
    try:
        with temp.open("wb") as out:
            shutil.copyfileobj(source, out, length=1024 * 1024)
            if out.tell() != size:
                raise OSError("Incomplete transfer or the file size changed during the copy.")
        yield temp
    finally:
        temp.unlink(missing_ok=True)


def publish(temp, name):
    # No replacing existing files, including when two transfers finish together.
    path = temp.parent / name
    for index in range(10000):
        target = path if index == 0 else path.with_name(f"{path.stem} ({index}){path.suffix}")
        try:
            if os.name == "nt":
                temp.rename(target)
            else:
                try:
                    os.link(temp, target)
                except OSError as exc:
                    if exc.errno not in (errno.EOPNOTSUPP, errno.ENOSYS, errno.EPERM):
                        raise
                    with target.open("xb") as out:
                        try:
                            with temp.open("rb") as stream:
                                shutil.copyfileobj(stream, out, 1024 * 1024)
                                out.flush()
                        except BaseException:
                            target.unlink(missing_ok=True)
                            raise
            return str(target)
        except FileExistsError:
            continue
    raise OSError("Too many copies with the same name.")


def send_file(path, output):
    with Path(path).open("rb") as source:
        output.write(size_of(source).to_bytes(8, "big"))
        shutil.copyfileobj(source, output, 1024 * 1024)


def ssh_command(target, *args):
    if not target or target.startswith("-") or any(c in target for c in "\r\n\0"):
        raise ValueError("Invalid SSH destination.")
    command = shlex.join(["python3", "-I", "-c", Path(__file__).read_text(encoding="utf8"), *args])
    return ["ssh", "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=12", "--", target, command]


def transfer(action, target, source, destination):
    local = Path(source)
    if not target:
        folder = downloads() if action == "download" and not destination else Path(destination)
        with local.open("rb") as f, stage(f, size_of(f), folder) as temp:
            return publish(temp, local.name)
    if action == "upload":
        with local.open("rb") as f:
            command = ssh_command(target, "receive", destination, local.name, str(size_of(f)))
            result = subprocess.run(command, stdin=f, stdout=subprocess.PIPE)
        if result.returncode:
            raise OSError(f"SSH upload failed (exit {result.returncode}).")
        return json.loads(result.stdout)["path"]
    if action == "fetch":
        # A per-file cache folder: drop older copies (a locked one just stays), then download.
        folder = Path(destination)
        folder.mkdir(parents=True, exist_ok=True)
        for old in folder.iterdir():
            try:
                old.unlink()
            except OSError:
                pass
    elif action != "download":
        raise ValueError("Unknown action.")
    else:
        folder = Path(destination) if destination else downloads()
    with subprocess.Popen(ssh_command(target, "send", source), stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE) as proc:
        try:
            header = proc.stdout.read(8)
            if len(header) != 8:
                raise OSError("Remote file could not be opened.")
            with stage(proc.stdout, int.from_bytes(header, "big"), folder) as temp:
                if proc.wait() != 0:
                    raise OSError("SSH transfer interrupted.")
                return publish(temp, local_name(PurePosixPath(source).name))
        finally:
            proc.stdout.close()
            if proc.poll() is None:
                proc.terminate()


if __name__ == "__main__":
    try:
        mode, *args = sys.argv[1:]
        if mode == "send":
            send_file(args[0], sys.stdout.buffer)
        else:
            if mode == "receive":
                directory, name, size = args
                if not name or Path(name).name != name or name in (".", ".."):
                    raise ValueError("Invalid file name.")
                with stage(sys.stdin.buffer, int(size), directory) as temp:
                    saved = publish(temp, name)
            else:
                saved = transfer(mode, *args)
            print(json.dumps({"path": saved}))
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
