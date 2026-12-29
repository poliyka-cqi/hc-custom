"""The last thing an agent said, read from its transcript on the machine it runs on.

Request (argv[1], JSON): {"app": "claude" | "codex", "sid": str | null, "pids": [int]}.
Prints {"text": str} or {} when the transcript can't be found.
"""
import json
import os
from pathlib import Path
import re
import sys

base = Path.home()
SID = re.compile(r"[\w-]{1,150}")


def read_json(path):
    try:
        return json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return None


def parent_map():
    """pid -> parent pid for every process, or {} if it can't be read."""
    if os.name == "nt":
        import ctypes
        from ctypes import wintypes

        class Entry(ctypes.Structure):
            _fields_ = [("dwSize", wintypes.DWORD), ("cntUsage", wintypes.DWORD), ("th32ProcessID", wintypes.DWORD),
                        ("th32DefaultHeapID", ctypes.c_size_t), ("th32ModuleID", wintypes.DWORD), ("cntThreads", wintypes.DWORD),
                        ("th32ParentProcessID", wintypes.DWORD), ("pcPriClassBase", ctypes.c_long), ("dwFlags", wintypes.DWORD),
                        ("szExeFile", ctypes.c_char * 260)]
        k32 = ctypes.windll.kernel32
        k32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
        snap = k32.CreateToolhelp32Snapshot(2, 0)  # TH32CS_SNAPPROCESS
        if snap in (None, wintypes.HANDLE(-1).value):
            return {}
        parents, entry = {}, Entry()
        entry.dwSize = ctypes.sizeof(Entry)
        try:
            ok = k32.Process32First(snap, ctypes.byref(entry))
            while ok:
                parents[entry.th32ProcessID] = entry.th32ParentProcessID
                ok = k32.Process32Next(snap, ctypes.byref(entry))
        finally:
            k32.CloseHandle(snap)
        return parents
    import subprocess
    try:
        out = subprocess.run(["ps", "-A", "-o", "pid=,ppid="], capture_output=True, text=True, timeout=3).stdout
    except (OSError, subprocess.SubprocessError):
        return {}
    parents = {}
    for line in out.splitlines():
        parts = line.split()
        if len(parts) == 2 and parts[0].isdigit() and parts[1].isdigit():
            parents[int(parts[0])] = int(parts[1])
    return parents


def descends(pid, ancestors, parents):
    for _ in range(32):
        if pid in ancestors:
            return True
        pid = parents.get(pid)
        if not pid:
            return False
    return False


def claude_session(directory, pids, sid):
    for pid in pids:
        record = read_json(directory / "sessions" / f"{pid}.json")
        if isinstance(record, dict) and record.get("pid") == pid and record.get("sessionId"):
            return record["sessionId"]
    if sid:
        return sid
    # The terminal's process is a wrapper (cmd.exe, a launcher script); Claude's record
    # is named after claude itself, somewhere below it.
    if pids:
        parents = parent_map()
        for path in (directory / "sessions").glob("*.json"):
            record = read_json(path)
            if isinstance(record, dict) and isinstance(record.get("pid"), int) and record.get("sessionId") \
                    and descends(record["pid"], set(pids), parents):
                return record["sessionId"]
    return None


def backwards(path, needle):
    """JSON rows of a JSONL file that contain `needle`, newest first (last 4 MB only)."""
    with path.open("rb") as stream:
        end = stream.seek(0, 2)
        tail = b""
        floor = max(0, end - 4 * 1024 * 1024)
        while end > floor:
            start = max(floor, end - 65536)
            stream.seek(start)
            lines = (stream.read(end - start) + tail).split(b"\n")
            tail = lines.pop(0) if start else b""
            for line in reversed(lines):
                if needle in line:
                    try:
                        row = json.loads(line)
                    except (ValueError, UnicodeError):
                        continue
                    if isinstance(row, dict):
                        yield row
            end = start


def claude_text(pids, sid):
    directory = Path(os.environ.get("CLAUDE_CONFIG_DIR") or base / ".claude")
    sid = claude_session(directory, pids, sid)
    if not isinstance(sid, str) or not SID.fullmatch(sid):
        return None
    for path in (directory / "projects").glob("*/" + sid + ".jsonl"):
        for row in backwards(path, b'"assistant"'):
            if row.get("type") != "assistant" or row.get("isSidechain"):
                continue
            content = (row.get("message") or {}).get("content")
            if isinstance(content, str):
                content = [{"type": "text", "text": content}]
            if not isinstance(content, list):
                continue
            text = "\n".join(c.get("text", "") for c in content
                             if isinstance(c, dict) and c.get("type") == "text" and c.get("text", "").strip())
            if text:
                return text
            # The newest entry is a tool call (thinking-only entries are skipped): when an
            # agent needs you, that call is what it is waiting on, so say what it asks or does
            # rather than fall back to an older reply.
            for call in content:
                if isinstance(call, dict) and call.get("type") == "tool_use":
                    return describe_call(call.get("name") or "", call.get("input") or {})
    return None


def describe_call(name, args):
    if not isinstance(args, dict):
        args = {}
    if name == "AskUserQuestion":
        questions = [q.get("question", "") for q in args.get("questions") or [] if isinstance(q, dict)]
        if any(questions):
            return "問你：" + " ／ ".join(q for q in questions if q)
    if name == "ExitPlanMode":
        return "請你看計畫：" + str(args.get("plan") or "")
    target = args.get("command") or args.get("file_path") or args.get("path") or args.get("url") \
        or args.get("pattern") or args.get("description") or args.get("prompt") or ""
    return ("要執行 %s：%s" % (name, target)).rstrip("：") if name else str(target)


def codex_text(sid):
    if not isinstance(sid, str) or not SID.fullmatch(sid):
        return None
    root = Path(os.environ.get("CODEX_HOME") or base / ".codex") / "sessions"
    # Newest days first: sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl
    for day in sorted(root.glob("*/*/*"), reverse=True):
        for path in day.glob("rollout-*" + sid + ".jsonl"):
            for row in backwards(path, b"agent_message"):
                payload = row.get("payload") or {}
                if payload.get("type") == "agent_message" and str(payload.get("message", "")).strip():
                    return payload["message"]
            for row in backwards(path, b'"assistant"'):
                payload = row.get("payload") or {}
                if payload.get("role") == "assistant":
                    text = "\n".join(c.get("text", "") for c in payload.get("content") or [] if isinstance(c, dict))
                    if text.strip():
                        return text
            return None
    return None


for stream in (sys.stdout,):
    try:
        stream.reconfigure(encoding="utf-8")
    except Exception:
        pass
request = json.loads(sys.argv[1])
pids = [p for p in request.get("pids") or [] if isinstance(p, int) and p > 0]
text = claude_text(pids, request.get("sid")) if request.get("app") == "claude" else codex_text(request.get("sid"))
print(json.dumps({"text": text[-2000:]} if text else {}))
