import { exec, window } from "herdr";

const WINDOWS_VIM_COMMAND = "$paths=@('C:/Program Files/Git/usr/bin/vim.exe','C:/Program Files (x86)/Git/usr/bin/vim.exe',(Join-Path $env:LOCALAPPDATA 'Programs/Git/usr/bin/vim.exe')); $paths | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1";

export const platform = () => window()?.platform;
export const isWindows = () => platform() === "windows";
export const isMac = () => platform() === "macos";
export const isWindowsPath = path => /^[A-Za-z]:[\\/]|^\\\\/.test(path ?? "");
export const pythonCommand = (on, path) => (path != null ? isWindowsPath(path) : !on && isWindows()) ? "python" : "python3";

export async function findVim(on, { timeout, windowsError, error } = {}) {
  if (!on && isWindows()) {
    const r = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_VIM_COMMAND], { timeout: timeout ?? 5000 });
    const path = r.code === 0 ? r.stdout.trim().split(/\r?\n/)[0] : "";
    if (path) return path;
    throw new Error(windowsError ?? "找不到 Vim：請安裝 Git for Windows");
  }
  const r = await exec("sh", ["-c", "command -v vim || command -v nvim"], { on, timeout: timeout ?? 8000 });
  const path = r.code === 0 ? r.stdout.trim().split(/\r?\n/)[0] : "";
  if (path) return path;
  throw new Error(error ?? `找不到 Vim：請在 ${on ?? "這台電腦"} 安裝 vim`);
}

// Opens a file with the OS default app. The path is passed as an argument, never through
// a shell, so any characters in the name are safe. Windows reports failure by exit code
// (3 missing, 4 no app registered) so no console-code-page text can reach the UI.
const WINDOWS_OPEN = "import os,sys\ntry: os.startfile(os.path.normpath(sys.argv[1]))\nexcept FileNotFoundError: sys.exit(3)\nexcept OSError as e: sys.exit(4 if getattr(e,'winerror',0)==1155 else 5)";
export async function openWithDefault(path) {
  const windows = isWindows();
  const r = windows ? await exec(pythonCommand(), ["-I", "-c", WINDOWS_OPEN, path], { timeout: 15000 })
    : await exec(isMac() ? "open" : "xdg-open", [path], { timeout: 15000 });
  if (r.code === 0) return;
  if (windows ? r.code === 3 : /does not exist|No such file/i.test(r.stderr)) throw new Error("找不到這個檔案");
  throw new Error(windows && r.code !== 4 ? "無法開啟這個檔案" : "沒有可開啟這個檔案的程式");
}
