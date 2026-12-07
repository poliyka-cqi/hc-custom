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
