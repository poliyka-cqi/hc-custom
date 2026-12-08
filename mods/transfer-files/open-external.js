// Files the panel hands to the system's default app (PDF, video, ...) instead of the text window.
import { appHome } from "herdr";
import { openWithDefault } from "./platform.js";
import { sshTarget, runTransfer, leafOf } from "./ops.js";

const words = list => new Set(list.split(" "));
// Opened by a click in the panel.
const EXTERNAL = words("pdf mp4 mov mkv avi webm m4v wmv mp3 wav flac m4a aac ogg png jpg jpeg gif bmp webp tiff tif ico heic doc docx xls xlsx ppt pptx odt ods odp zip 7z rar tar gz");
// Also safe to hand over from the file window, when it can't preview them.
const SAFE = words("txt csv tsv log md json xml html htm svg rtf");

// Only these types are ever handed over: anything else could run code.
const extOf = path => { const name = leafOf(path), dot = name.lastIndexOf("."); return dot > 0 ? name.slice(dot + 1).toLowerCase() : ""; };
export const isExternal = path => EXTERNAL.has(extOf(path));
export const canOpenExternally = path => isExternal(path) || SAFE.has(extOf(path));

// FNV-1a: a stable folder name per remote path, so each file has its own cache folder.
const hashOf = text => { let h = 0x811c9dc5; for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193); return (h >>> 0).toString(16).padStart(8, "0"); };
export const cacheFolder = (on, full) => `${appHome()}/cache/transfer-files/${on.replace(/[^\w.-]/g, "_")}/${hashOf(full)}`;

// Opens a file in the default app; a remote one is first fetched fresh into its cache folder.
// `report(text)` shows progress in the caller's status line.
export async function openExternal(full, on, report) {
  const name = leafOf(full);
  if (!canOpenExternally(full)) throw new Error("不會直接執行這種檔案");
  let path = full;
  if (on) {
    report(`下載中 · ${name}`);
    path = await runTransfer("fetch", await sshTarget(on), full, cacheFolder(on, full));
  }
  report(`用預設程式開啟 · ${name}`);
  await openWithDefault(path);
  report(`已用預設程式開啟 · ${name}`);
}
