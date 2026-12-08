// File operations for the Files panel: run on the space's machine with Python,
// so a local Windows folder and a remote Unix one behave the same.
import { appHome, exec, hc } from "herdr";
import { isWindowsPath, pythonCommand } from "./platform.js";

const SCRIPT = String.raw`
import json, os, shutil, sys

# Windows consoles default to a legacy code page; Herdr reads UTF-8.
sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

def fail(message):
    print(message, file=sys.stderr)
    sys.exit(1)

def leaf(path):
    return os.path.basename(os.path.normpath(path))

def same(a, b):
    return os.path.normcase(os.path.abspath(a)) == os.path.normcase(os.path.abspath(b))

def inside(child, parent):
    c, p = os.path.normcase(os.path.realpath(child)), os.path.normcase(os.path.realpath(parent))
    return c == p or c.startswith(p.rstrip(os.sep) + os.sep)

def copy_name(folder, name):
    base, ext = (name, "") if os.path.isdir(os.path.join(folder, name)) else os.path.splitext(name)
    candidate, n = name, 1
    while os.path.lexists(os.path.join(folder, candidate)):
        candidate = base + (" copy" if n == 1 else " copy %d" % n) + ext
        n += 1
    return os.path.join(folder, candidate)

def is_dir(path):
    return os.path.isdir(path) and not os.path.islink(path)

def stat_of(path):
    st = os.stat(path)
    # mtime as a string: nanoseconds overflow a JavaScript number.
    return {"mtime": str(st.st_mtime_ns), "size": st.st_size}

op, args = sys.argv[1], json.loads(sys.argv[2])
out = []
result = {}
try:
    if op == "create":
        path = args["path"]
        if os.path.lexists(path):
            fail("已經有同名的項目：" + leaf(path))
        if args.get("dir"):
            os.makedirs(path)
        else:
            os.makedirs(os.path.dirname(path), exist_ok=True)
            open(path, "x").close()
        out.append(path)
    elif op == "rename":
        src, dst = args["src"], args["dst"]
        if os.path.lexists(dst) and not same(src, dst):
            fail("已經有同名的項目：" + leaf(dst))
        os.rename(src, dst)
        out.append(dst)
    elif op in ("copy", "move"):
        folder = args["dst"]
        if not os.path.isdir(folder):
            fail("目的地不是資料夾：" + folder)
        for src in args["srcs"]:
            if not os.path.lexists(src):
                fail("找不到：" + src)
            if is_dir(src) and inside(folder, src):
                fail("不能把資料夾放進它自己裡面：" + leaf(src))
            if op == "move":
                if same(os.path.dirname(os.path.normpath(src)), folder):
                    out.append(src)
                    continue
                target = os.path.join(folder, leaf(src))
                if os.path.lexists(target):
                    fail("目的地已經有同名的項目：" + leaf(src))
                shutil.move(src, target)
            else:
                target = copy_name(folder, leaf(src))
                if is_dir(src):
                    shutil.copytree(src, target, symlinks=True)
                else:
                    shutil.copy2(src, target, follow_symlinks=False)
            out.append(target)
    elif op == "delete":
        for path in args["paths"]:
            if is_dir(path):
                shutil.rmtree(path)
            elif os.path.lexists(path):
                os.remove(path)
            out.append(path)
    elif op == "stat":
        result["stat"] = stat_of(args["path"])
    elif op == "write":
        # The text arrives in chunks (argv is small on Windows) into a temp file
        # beside the target; the last chunk checks nobody changed the file since
        # it was opened, then swaps the temp file in.
        path, temp = args["path"], args["temp"]
        with open(temp, "w" if args.get("first") else "a", encoding="utf-8", newline="") as f:
            f.write(args["text"])
        if args.get("last"):
            expected = args.get("expected")
            current = stat_of(path) if os.path.exists(path) else None
            if expected and not args.get("force") and current != expected:
                os.remove(temp)
                fail("CHANGED")
            if current:
                shutil.copymode(path, temp)
            os.replace(temp, path)
            result["stat"] = stat_of(path)
        out.append(path)
    elif op == "abort-write":
        if os.path.exists(args["temp"]):
            os.remove(args["temp"])
    else:
        fail("unknown operation " + op)
except OSError as error:
    fail(error.strerror and "%s：%s" % (error.strerror, error.filename or "") or str(error))
result["paths"] = out
print(json.dumps(result))
`;

// Runs one operation; resolves with the resulting absolute paths.
export async function fileOp(op, args, on) {
  return (await fileOpResult(op, args, on)).paths;
}

// The helper's whole reply: {paths, stat?}.
export async function fileOpResult(op, args, on) {
  const python = pythonCommand(on);
  // ASCII-only JSON, so non-Latin file names survive any argv code page.
  const json = JSON.stringify(args).replace(/[\u0080-￿]/g, c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
  const result = await exec(python, ["-I", "-c", SCRIPT, op, json], { on, timeout: 600000 });
  if (result.code !== 0) throw new Error(result.stderr.trim() || "檔案操作失敗");
  return JSON.parse(result.stdout);
}

// A name typed for a new item: may hold "/" for subfolders, a trailing "/" makes a folder.
export function checkNewName(name) {
  const parts = name.replace(/\\/g, "/").split("/");
  const dir = parts[parts.length - 1] === "";
  const clean = parts.filter(Boolean);
  if (!clean.length) return { error: "請輸入名稱" };
  if (clean.some(p => p === "." || p === "..")) return { error: "名稱不能是 . 或 .." };
  return { relative: clean.join("/"), dir };
}

export function checkRename(name) {
  const n = name.trim();
  if (!n) return { error: "請輸入名稱" };
  if (n === "." || n === "..") return { error: "名稱不能是 . 或 .." };
  if (/[\\/]/.test(n)) return { error: "名稱不能包含 / 或 \\" };
  return { name: n };
}

// Writes text to a file on the space's machine, in pieces that fit any argv
// (Windows caps a whole command line at 32k characters). `expected` is the
// stat taken when editing began; a different one now fails with "CHANGED"
// unless `force`. Resolves with the file's new stat.
export async function writeText(path, text, expected, force, on) {
  const limit = on ? 60000 : 16000; // escaped characters per call
  const temp = `${path}.herdr-edit-${Date.now().toString(36)}`;
  const escapedLength = c => c.charCodeAt(0) > 127 ? 6 : 2;
  const pieces = [];
  let start = 0, size = 0;
  for (let i = 0; i < text.length; i++) {
    size += escapedLength(text[i]);
    if (size >= limit) { pieces.push(text.slice(start, i + 1)); start = i + 1; size = 0; }
  }
  pieces.push(text.slice(start));
  try {
    let reply = null;
    for (let i = 0; i < pieces.length; i++) {
      reply = await fileOpResult("write", { path, temp, text: pieces[i], first: i === 0, last: i === pieces.length - 1, expected, force }, on);
    }
    return reply.stat;
  } catch (error) {
    await fileOpResult("abort-write", { temp }, on).catch(() => null);
    throw error;
  }
}

// A path inside a folder on the space's machine: backslashes under a Windows root.
export function joinPath(root, relative) {
  if (!relative) return root;
  const windows = isWindowsPath(root);
  const sep = windows ? "\\" : "/";
  return root.replace(windows ? /[\\/]+$/ : /\/+$/, "") + sep + relative.split("/").join(sep);
}

export async function sshTarget(machine) {
  if (!machine) return "";
  const reply = await hc(["machine","ls","--json"]);
  if (reply.code !== 0) throw new Error(reply.stderr || "無法取得機器清單");
  const item = JSON.parse(reply.stdout).machines.find(m => m.name === machine);
  if (!item?.target || item.via) throw new Error("檔案傳輸需要這台機器的 SSH 連線設定");
  return item.target;
}

export const leafOf = path => path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);

// Runs transfer.py (upload, download or fetch) on this computer; resolves with the saved path.
export async function runTransfer(mode, target, source, destination) {
  const result = await exec(pythonCommand(), ["-I", appHome() + "/mods/transfer-files/transfer.py", mode, target, source, destination], { timeout: 600000 });
  if (result.code !== 0) throw new Error(result.stderr.trim() || "檔案傳輸失敗");
  return JSON.parse(result.stdout).path;
}
