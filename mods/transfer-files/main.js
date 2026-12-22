// A lazy file browser for the focused pane's folder, with bounded read-only previews.
import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { PanelSearch } from "./panel-search.js";
import { listEnds } from "./list-ends.js";
import { materialIcon } from "./material-theme.js";
import { fileOp, checkNewName, checkRename, joinPath } from "./ops.js";
import { isWindows, isWindowsPath, pythonCommand, findVim } from "./platform.js";
import { runFinder } from "./finder.js";
import { FileViewer, VIEWERS, PONG, viewerKey, WINDOW, windowKey } from "./viewer.js";
import { CLIP, post, takeRequest, overlayClosed, openName, openConfirm, openMenu, initOverlay, renderOverlay } from "./ops-ui.js";
import { appHome, checking, spaces, panes, focused, exec, hc, pickFiles, pickFolder, watchFolder, theme, settings, window, nextCommand, openOverlay, run, props, shared, setShared } from "herdr";

// The panels share data in one VM, but their host tasks belong to separate copies.
const scans = globalThis[Symbol.for("herdr.repoStatus.v2")] ??= new Map();

async function repoStatus(root, on, { after, visiting, urgent, allowInactive }, cx, current) {
  const repo = JSON.stringify([on, root]), now = Date.now();
  for (const [key, scan] of scans) {
    if (scan.pollAt <= now || (!scan.pollAt && scan.task.is_done())) scans.delete(key);
  }
  while (current()) {
    let scan = scans.get(repo);
    const pending = scan && !scan.pollAt && !scan.task.is_done();
    const reusable = scan?.status?.code === 0 && Date.now() < scan.pollAt
      && (scan.started >= after || (!urgent && Date.now() < scan.watchAt));
    if (!reusable && (!pending || (visiting && scan.started !== undefined && scan.started < after))) {
      if (!allowInactive && window()?.active === false) return null;
      const next = {};
      next.task = cx.spawn(async cx => {
        await cx.sleep(25); // Let both listeners for a watch batch join before starting Git.
        if (!allowInactive && window()?.active === false) return;
        next.started = Date.now();
        try {
          next.status = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], { cwd: root, on });
        } catch (error) {
          next.error = error;
        } finally {
          const finished = Date.now(), duration = finished - next.started;
          const delay = duration < 500 ? 0 : Math.min(60000, 5 * duration);
          next.watchAt = finished + delay;
          next.pollAt = finished + Math.max(10000, delay);
          if (next.status?.code !== 0 && scans.get(repo) === next) scans.delete(repo);
        }
      });
      scans.set(repo, next);
      scan = next;
    }
    // Resume through our own host task, so another copy's close cannot cancel our follow-up work.
    while (current() && !scan.pollAt && !scan.task.is_done()) await cx.sleep(50);
    if (!current()) return null;
    if (!scan.pollAt) continue; // The scanning copy closed or reloaded.
    return scan;
  }
  return null;
}

function location() {
  const space = spaces().find(s => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on, space: space?.id };
}
const key = () => JSON.stringify(location());
const PER_FOLDER = 500, TOTAL = 5000;
const parentOf = path => path.slice(0, Math.max(0,path.lastIndexOf("/")));
const leafOf = path => path.slice(path.lastIndexOf("/") + 1);
const DROP_BLUE = "#429DFF";
const deleteDetail = dir => dir ? "這個資料夾和裡面所有檔案會被永久刪除，無法復原。" : "這個檔案會被永久刪除，無法復原。";

const fullPath = (context, relative) => joinPath(context.cwd, relative);

function action(id, label, hint, fn, t) {
  return div().id(id).px(7).py(2).rounded(5).flex_none().cursor_pointer().text_color(t.muted)
    .hover(el => el.bg(t.raised).text_color(t.foreground)).tooltip(hint)
    .on_mouse_down("left", (_e,cx) => cx.stop_propagation())
    .on_click((_e,cx) => { cx.stop_propagation(); fn(cx); }).child(label);
}

async function sshTarget(machine) {
  if (!machine) return "";
  const reply = await hc(["machine","ls","--json"]);
  if (reply.code !== 0) throw new Error(reply.stderr || "無法取得機器清單");
  const item = JSON.parse(reply.stdout).machines.find(m => m.name === machine);
  if (!item?.target || item.via) throw new Error("檔案傳輸需要這台機器的 SSH 連線設定");
  return item.target;
}

async function directory(path, on) {
  const windowsDirectory = async () => {
    // Windows PowerShell otherwise uses the console code page; exec decodes UTF-8.
    // Links keep directory attributes even when dangling; check their target.
    // Other reparse points (OneDrive's folders) have no LinkType and are folders.
    // PowerShell reads curly single quotes as quotes too, so they're doubled like '.
    const r = await exec("powershell", ["-NoProfile", "-Command", "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { param($p) @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -First 501 | ForEach-Object { @{ name=$_.Name; dir=($_.PSIsContainer -and (-not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $_.LinkType -or ($_.Target -and [IO.Directory]::Exists(([IO.Path]::Combine([IO.Path]::GetDirectoryName($_.FullName), $_.Target[0])))))) } }) | ConvertTo-Json -Compress } '" + path.replace(/['‘’‚‛]/g, "$&$&") + "'"], { on });
    if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
    const result = JSON.parse(r.stdout || "[]");
    return Array.isArray(result) ? result : [result];
  };
  if (!on && isWindows()) return windowsDirectory();
  const script = 'n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ]; then kind=d; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt 500 ] && break; done; test -d "$1"';
  let r;
  try { r = await exec("sh", ["-c", script, "files", path], { on }); }
  catch (e) {
    if (on && String(e).includes("cannot start sh: program not found")) return windowsDirectory();
    throw e;
  }
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const fields = r.stdout.split("\0"), out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) out.push({ name: fields[i + 1], dir: fields[i] === "d" });
  return out;
}

export default class Files extends View {
  init(_props, cx) {
    if (props()?.ui === "file") { this.viewer = new FileViewer(this, cx); return; }
    if (props()?.ui) return initOverlay(this, cx);
    this.saved = new Map();
    this.treeScroll = ScrollHandle.new();
    this.panelFocus = cx.focus_handle();
    this.navRows = [];
    this.search = new PanelSearch(this);
    this.dragTarget = null;
    this.entries = new Map(); this.folders = new Set(); this.pending = new Set(); this.marks = {};
    if (checking()) return;
    cx.spawn(async ctx => {
      for (;;) {
        const command = await nextCommand();
        if (command === "navigate") {
          this.returnPane = focused()?.pane;
          openOverlay({mod:"pane-direction",kind:"dialog",width:280,props:{side:"right",source:"transfer-files"}});
        } else if (command === "return") {
          // Handle the return after the overlay's focus notification in this queue.
          const current = focused();
          const tabPanes = panes().filter(p => p.tab === current?.tab);
          const target = tabPanes.find(p => p.pane === this.returnPane)
            ?? tabPanes.find(p => p.focused) ?? tabPanes[0];
          if (target) run("pane.focus", {pane:target.pane});
          ctx.notify();
        } else if (command === "focus") {
          this.lastG = 0;
          this.panelFocus.focus();
          const index = this.navRows.findIndex(row => row.path === this.cursor);
          if (index >= 0) this.treeScroll.scroll_to_item(index);
          ctx.notify();
        } else if (command === "find" || command === "grep") {
          this.find(command === "find" ? "files" : "grep", ctx);
        } else if (command === "request") {
          const request = takeRequest();
          if (!request) continue;
          // Closing a dialog hands the keyboard to the pane; take it back once that has happened.
          await ctx.sleep(30);
          this.panelFocus.focus();
          if (request.op !== "focus") this.apply(request, ctx);
          ctx.notify();
        }
      }
    });
    this.refresh(cx);
    cx.timer.every(500, cx => this.refreshIfDue(cx));
  }

  refreshIfDue(cx) {
    const active = window()?.active !== false, context = this.context;
    const refocused = active && this.windowActive === false;
    this.windowActive = active;
    if (!context) return;
    if (refocused && (context.dirtyAt || !context.watch)) context.catchUp = true;
    if (!active || this.loading) return;
    const now = Date.now();
    if (context.catchUp || (context.dirtyAt && now >= context.watchAt) || now >= context.pollAt) this.refresh(cx);
  }

  watch(root, context, cx) {
    if (context.on || context.watch?.root === root) return;
    context.watch?.pending?.cancel();
    const watch = { root };
    context.watch = watch;
    cx.spawn(async cx => {
      try {
        while (this.context === context && context.watch === watch) {
          watch.pending = watchFolder(root);
          const paths = await watch.pending;
          if (paths.length && context.watch === watch && this.current(context)) {
            context.dirtyAt = Date.now() + 1;
            this.refreshIfDue(cx);
          }
        }
      } catch {
        if (context.watch === watch) context.watch = null;
      }
    });
  }

  current(context) {
    return this.context === context && key() === context.key;
  }

  async loadFolder(path, context) {
    const revision = (context.reads.get(path) ?? 0) + 1;
    context.reads.set(path, revision);
    const { on, cwd: root } = context;
    const folder = path ? `${root}/${path}` : root;
    const entries = await directory(folder, on);
    // The enumerator stops at 501. Check uploaded names outside that window
    // on disk so a refresh retains new files and still reflects deletions.
    const preferred = [...context.recent.keys()].reverse().filter(p => parentOf(p) === path).map(leafOf);
    if (entries.length > PER_FOLDER && preferred.length) {
      const listed = new Set(entries.map(e => e.name));
      const missing = preferred.filter(name => !listed.has(name));
      if (missing.length) {
        const probe = 'import json,os,sys; root=sys.argv[1]; print(json.dumps([n for n in sys.argv[2:] if os.path.isfile(os.path.join(root,n))]))';
        const result = await exec(pythonCommand(on, folder), ["-I","-c",probe,folder,...missing], {on});
        if (result.code === 0) for (const name of JSON.parse(result.stdout)) entries.push({name,dir:false});
      }
    }
    if (!this.current(context) || context.reads.get(path) !== revision || (path && !this.folders.has(path))) return;
    const used = [...this.entries.entries()].filter(([p]) => p !== path).reduce((n, [, e]) => n + e.length, 0);
    const limit = Math.max(0, Math.min(PER_FOLDER, TOTAL - used));
    if (entries.length > limit && preferred.length) {
      const rank = new Map(preferred.map((n,i) => [n,i]));
      entries.sort((a,b) => (rank.get(a.name) ?? preferred.length) - (rank.get(b.name) ?? preferred.length));
    }
    this.entries.set(path, entries.slice(0,limit).sort((a,b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name)));
    if (entries.length > PER_FOLDER || used + entries.length > TOTAL) this.limited = true;
  }

  refresh(cx) {
    const { cwd, on } = location(), next = key();
    const visiting = next !== this.context?.key;
    if (visiting) {
      if (this.context) {
        this.saved.set(this.context.key, { folders: this.folders });
        this.context.watch?.pending?.cancel();
      }
      const saved = this.saved.get(next);
      this.context = { key: next, cwd, on, dirtyAt: 0, reads: new Map(), recent: new Map() }; this.root = cwd; this.on = on; this.entries = new Map(); this.folders = new Set(saved?.folders);
      this.dragTarget = null;
      this.cursor = null; this.selected = new Set(); this.anchor = null;
      this.pending = new Set(); this.marks = {}; this.error = null; this.limited = false;
      this.loading = false;
    }
    const context = this.context;
    const now = Date.now();
    if (!cwd) {
      context.catchUp = false;
      context.dirtyAt = 0;
      context.pollAt = now + 10000;
      return;
    }
    if (this.loading) return;
    if (context.catchUp && !context.dirtyAt) context.dirtyAt = now + 1;
    const request = {
      after: visiting ? now + 1 : context.dirtyAt || (context.lastStatus ?? -1) + 1,
      visiting,
      urgent: visiting || context.catchUp,
      allowInactive: visiting,
    };
    context.catchUp = false;
    context.pollAt = context.watchAt = now + 10000;
    this.loading = true;
    this.limited = false;
    cx.spawn(async cx => {
      try {
        this.watch(cwd, context, cx);
        const dirtyAtListing = context.dirtyAt;
        for (const path of ["", ...this.folders]) {
          if (!this.current(context)) return;
          await this.loadFolder(path, context);
        }
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => null);
        if (!this.current(context)) return;
        const marks = {};
        let covered = dirtyAtListing;
        if (top?.code === 0) {
          const root = top.stdout.trim();
          const scan = await repoStatus(root, on, request, cx, () => this.context === context);
          if (!scan || !this.current(context)) return;
          const { status, started, pollAt, watchAt } = scan;
          context.lastStatus = started;
          context.pollAt = pollAt;
          context.watchAt = watchAt;
          covered = Math.min(dirtyAtListing, started);
          if (request.urgent && request.after > started) context.catchUp = true;
          if (status?.code === 0) for (const entry of status.stdout.split("\0").filter(Boolean).slice(0, TOTAL)) {
            const xy = entry.slice(0, 2);
            marks[`${root}/${entry.slice(3)}`] = xy === "??" || xy.includes("A") ? "A" : xy.includes("U") ? "U" : xy.includes("D") ? "D" : "M";
          }
        } else {
          context.watchAt = Date.now();
        }
        if (!this.current(context)) return;
        if (context.dirtyAt <= covered) context.dirtyAt = 0;
        this.marks = marks; this.error = null;
      } catch (e) { if (this.current(context)) this.error = String(e); }
      finally {
        if (this.context === context) this.loading = false;
        cx.notify();
      }
    });
  }

  // Folds every open folder; a selection inside one moves to its top-level folder.
  collapseAll(cx) {
    for (const folder of this.folders) this.entries.delete(folder);
    this.folders = new Set();
    const top = this.cursor?.split("/")[0];
    if (top && top !== this.cursor) this.selectOnly(top);
    else if (this.cursor) this.selectOnly(this.cursor);
    this.treeScroll.scroll_to_item(0);
    cx.notify();
  }

  toggle(path, cx) {
    if (this.folders.has(path)) {
      for (const folder of [...this.folders]) if (folder === path || folder.startsWith(path + "/")) {
        this.folders.delete(folder);
        this.entries.delete(folder);
      }
    } else {
      this.folders.add(path);
      if (!this.entries.has(path) && !this.pending.has(path)) {
        const context = this.context;
        this.pending.add(path);
        cx.spawn(async cx => {
          try { await this.loadFolder(path, context); }
          catch (e) { if (this.current(context)) this.error = String(e); }
          finally { if (this.context === context) this.pending.delete(path); cx.notify(); }
        });
      }
    }
    cx.notify();
  }

  // fzf: pick a file by name ("files") or by its text ("grep"), then open it in its
  // window, in Vim (at the matching line), or reveal it in the tree.
  find(mode, cx) {
    const context = this.context;
    if (this.viewer || props()?.ui || this.finding || !context?.cwd) return;
    this.finding = true;
    cx.spawn(async ctx => {
      try {
        const pick = await runFinder(mode, context.cwd, context.on ?? null, ms => ctx.sleep(ms));
        if (!pick || !this.current(context)) return;
        if (pick.key === "ctrl-r") await this.reveal(pick.path, context);
        else if (pick.key === "ctrl-v") await this.openVimAt(pick.path, pick.line, context);
        else this.openFile(pick.path, ctx);
      } catch (error) {
        if (this.current(context)) context.transferStatus = "fzf：" + (error?.message ?? error);
      } finally { this.finding = false; ctx.notify(); }
    });
  }

  // Expands the folders above `path` and selects it.
  async reveal(path, context) {
    for (let p = parentOf(path); p; p = parentOf(p)) this.folders.add(p);
    await this.reloadTree(context);
    if (!this.current(context)) return;
    this.selectOnly(path);
    context.reveal = path;
    this.panelFocus.focus();
  }

  // Vim on the file's machine, at `line` when there is one, in Herdr's peek.
  async openVimAt(path, line, context) {
    const vim = await findVim(context.on ?? null);
    const full = fullPath(context, path);
    const r = await hc(["run", "--bg", "--rm", "--no-parent", "--no-notify", ...(context.on ? ["--on", context.on] : []),
      "--cwd", context.cwd, "--label", "herdr.files-vim=1", "--", vim, ...(line ? ["+" + line] : []), full]);
    if (r.code !== 0) throw new Error(r.stderr.trim() || "無法啟動 Vim");
    const address = JSON.parse(r.stdout).address;
    run("terminal.peek", { terminal: address });
  }

  // Opens a file in its own window over the work area (viewer.js); one window per file.
  openFile(path, cx) {
    const context = this.context, full = fullPath(context, path);
    const key = viewerKey(context.on ?? null, full);
    cx.spawn(async ctx => {
      // A window closed by a reload or a restart leaves its entry behind: only an
      // entry whose window answers a ping counts as open.
      const id = (shared(VIEWERS) ?? {})[key];
      if (id) {
        setShared(PONG, null);
        post({ op: "ping", target: id });
        await ctx.sleep(400);
        if (shared(PONG) === id) { context.transferStatus = `${leafOf(path)} 已經在視窗中開著`; ctx.notify(); return; }
        const open = { ...(shared(VIEWERS) ?? {}) };
        delete open[key];
        setShared(VIEWERS, open);
      }
      openOverlay({ mod: "transfer-files", kind: "window", key: windowKey(key), ...WINDOW,
        props: { ui: "file", root: context.cwd, on: context.on ?? null, path } });
    });
  }

  close() {
    this.viewer?.close();
    if (props()?.ui && props().ui !== "file") overlayClosed(props().request?.target ?? null);
  }

  transfer(mode, relative, paths, cx) {
    const context = this.context;
    if (!context?.cwd) return;
    const destination = fullPath(context, relative);
    cx.spawn(async ctx => {
      let done = 0;
      const failures = [];
      try {
        const files = mode === "download" ? [destination] :
          paths ?? await pickFiles({prompt:"選取要上傳到 " + destination + " 的檔案", multiple:true});
        if (!files?.length) return;
        const folder = mode === "download" ? await pickFolder({prompt:"下載到這個資料夾"}) : destination;
        if (!folder) return;
        const target = await sshTarget(context.on);
        let saved, lastUploaded;
        for (const file of files) {
          const name = file.split(/[\\/]/).pop();
          context.transferStatus = (mode === "download" ? "下載" : "上傳") + "中 · " + name;
          ctx.notify();
          try {
            const result = await exec(pythonCommand(), ["-I", appHome()+"/mods/transfer-files/transfer.py", mode,
              target, file, folder], {timeout:600000});
            if (result.code !== 0) throw new Error(result.stderr.trim() || "檔案傳輸失敗");
            saved = JSON.parse(result.stdout).path;
            done++;
            if (mode === "upload" && this.context?.key === context.key) {
              const active = this.context;
              const leaf = isWindowsPath(saved) ? saved.split(/[\\/]/).pop() : leafOf(saved);
              const path = relative ? relative + "/" + leaf : leaf;
              for (let p = relative; p; p = parentOf(p)) this.folders.add(p);
              active.reads.set(relative, (active.reads.get(relative) ?? 0) + 1);
              active.recent.delete(path);
              active.recent.set(path, Date.now() + 4500);
              if (active.recent.size > 40) active.recent.delete(active.recent.keys().next().value);
              lastUploaded = active.reveal = path;
              // Publish the confirmed name immediately, even if Explorer still has focus.
              const entries = this.entries.get(relative) ?? [];
              if (!entries.some(entry => entry.name === leaf)) {
                this.entries.set(relative, [{name:leaf,dir:false}, ...entries]);
              }
              ctx.notify();
            }
          } catch (error) { failures.push(name + " · " + String(error)); }
        }
        if (failures.length) context.transferStatus = "成功 " + done + "，失敗 " + failures.length + " · " + failures.join("\n");
        else context.transferStatus = done === 1 ? "已儲存至 " + saved : "已上傳 " + done + " 個檔案至 " + destination;
        if (mode === "upload" && done && this.context?.key === context.key) {
          const active = this.context;
          active.transferStatus = context.transferStatus;
          await this.loadFolder(relative, active);
          if (this.current(active)) {
            active.reveal = lastUploaded;
            active.dirtyAt = Date.now();
            active.catchUp = true;
            ctx.timer.after(4600, tick => tick.notify());
          }
        }
      } catch (error) { context.transferStatus = String(error); }
      finally { ctx.notify(); }
    });
  }

  drop(files, relative, cx) {
    cx.stop_propagation();
    this.setDrag(null, cx);
    if (files?.length) this.transfer("upload", relative, files, cx);
  }

  setDrag(target, cx) {
    if (target === this.dragTarget) return;
    this.dragTarget = target;
    cx.notify();
  }

  panelMove(e, cx, parent) {
    const {x,y} = e.local_position, {width,height} = e.bounds;
    const outside = x < 0 || y < 0 || x >= width || y >= height;
    // A row pressed and dragged a few px becomes a move; leaving the panel drops the target.
    if (this.press) {
      if (e.pressed_button !== "left") this.endMove(cx);
      else {
        if (!this.moving && Math.hypot(e.position.x - this.press.x, e.position.y - this.press.y) > 6) {
          const grabbed = this.press.path;
          if (!(this.selected?.size > 1 && this.selected.has(grabbed))) this.selectOnly(grabbed);
          this.moving = grabbed;
          this.movingPaths = this.selection();
          cx.notify();
        }
        if (this.moving && outside) this.setMoveTarget(null, cx);
      }
    }
    if (e.pressed_button !== "left" || outside) {
      if (e.pressed_button !== "left") this.internalDrag = false;
      this.rowPoint = null;
      this.setDrag(null,cx);
    } else if (!this.internalDrag) {
      if (this.rowPoint?.x !== e.position.x || this.rowPoint?.y !== e.position.y) this.setDrag(parent,cx);
    }
  }

  // --- file operations ---

  // Where new items and pastes go for a row: the folder itself, else its parent.
  folderFor(path, dir) { return path == null ? "" : dir ? path : parentOf(path); }

  relative(abs) {
    const norm = s => s.replace(/\\/g, "/").replace(/\/+$/, "");
    const root = norm(this.context.cwd), p = norm(abs), head = p.slice(0, root.length + 1);
    const same = isWindowsPath(root) ? head.toLowerCase() === (root + "/").toLowerCase() : head === root + "/";
    return same ? p.slice(root.length + 1) : null;
  }

  // Keep expanded folders (and their listings) in step with a rename, move or delete.
  moveFolders(from, to) {
    for (const folder of [...this.folders]) if (folder === from || folder.startsWith(from + "/")) {
      this.folders.delete(folder);
      this.entries.delete(folder);
      if (to != null) this.folders.add(to + folder.slice(from.length));
    }
  }

  async reloadTree(context) {
    for (const path of ["", ...this.folders]) {
      if (!this.current(context)) return;
      try { await this.loadFolder(path, context); } catch { this.folders.delete(path); this.entries.delete(path); }
    }
  }

  // --- selection: this.selected (paths), this.anchor for Shift ranges, this.cursor as before.

  // The selected paths in list order, or just the cursor's; a path inside another
  // selected folder is dropped, so nothing is handled twice.
  selection() {
    const order = this.navRows.map(r => r.path);
    const picked = this.selected?.size > 1 && this.selected.has(this.cursor)
      ? order.filter(path => this.selected.has(path)) : (this.cursor ? [this.cursor] : []);
    return picked.filter(path => !picked.some(other => other !== path && path.startsWith(other + "/")));
  }

  selectOnly(path) {
    this.selected = new Set(path ? [path] : []);
    this.anchor = this.cursor = path;
  }

  // Every row from the anchor to `path`, in list order (either direction).
  selectRange(path) {
    const order = this.navRows.map(r => r.path);
    const a = order.indexOf(this.anchor ?? path), b = order.indexOf(path);
    if (a < 0 || b < 0) return this.selectOnly(path);
    this.selected = new Set(order.slice(Math.min(a, b), Math.max(a, b) + 1));
    this.cursor = path;
  }

  toggleSelect(path) {
    const next = new Set(this.selected?.size > 1 || this.selected?.has(this.cursor) ? this.selected : [this.cursor].filter(Boolean));
    next.has(path) ? next.delete(path) : next.add(path);
    if (!next.size) next.add(path);
    this.selected = next;
    this.anchor = this.cursor = path;
  }

  // A click on a row: select, Shift extends, Ctrl toggles, a double click opens.
  clickRow(e, path, dir, cx) {
    this.panelFocus.focus();
    if (e.click_count >= 2) {
      this.selectOnly(path);
      dir ? this.toggle(path, cx) : this.openFile(path, cx);
    } else if (e.modifiers.shift) this.selectRange(path);
    else if (e.modifiers.control || e.modifiers.platform) this.toggleSelect(path);
    else this.selectOnly(path);
    cx.notify();
  }

  yank(mode, paths, cx) {
    const context = this.context;
    setShared(CLIP, { mode, on: context.on ?? null, paths: paths.map(p => fullPath(context, p)) });
    const what = paths.length === 1 ? leafOf(paths[0]) : paths.length + " 個項目";
    context.transferStatus = `${mode === "move" ? "已剪下" : "已複製"} ${what} · 到目標資料夾按 p 貼上`;
    cx.notify();
  }

  askCreate(folder, dir) {
    const where = folder || this.root?.split(/[\\/]/).filter(Boolean).pop() || "";
    openName(dir ? `在 ${where} 新增資料夾` : `在 ${where} 新增檔案`, "", { op: "create", key: this.context.key, base: folder, dir });
  }

  askRename(path) {
    const name = leafOf(path), dot = name.lastIndexOf(".");
    openName(`重新命名 ${name}`, name, { op: "rename", key: this.context.key, path }, [0, dot > 0 ? dot : name.length]);
  }

  askDelete(paths) {
    const rows = this.navRows, one = paths.length === 1;
    const anyDir = paths.some(path => rows.find(r => r.path === path)?.dir);
    const names = paths.slice(0, 6).map(leafOf).join("、") + (paths.length > 6 ? ` 等 ${paths.length} 項` : "");
    openConfirm(one ? `刪除 ${leafOf(paths[0])}？` : `刪除 ${paths.length} 個項目？`,
      one ? deleteDetail(anyDir) : `${names}。${anyDir ? "包含資料夾，裡面的檔案也會一起" : "會"}永久刪除，無法復原。`,
      { op: "delete", key: this.context.key, paths });
  }

  menuFor(row) {
    const key = this.context.key, folder = this.folderFor(row?.path, row?.dir);
    const create = [
      { label: "新增檔案", key: "a", name: { title: "新增檔案", value: "" }, request: { op: "create", key, base: folder } },
      { label: "新增資料夾", name: { title: "新增資料夾", value: "" }, request: { op: "create", key, base: folder, dir: true } },
    ];
    const paste = { label: "貼上", key: "p", needsClip: true, request: { op: "paste", key, dest: folder } };
    if (!row) return [...create, null, paste];
    const many = this.selection();
    // Full paths on the panel's machine, one per line, onto the clipboard.
    const copyPath = paths => {
      const full = paths.map(p => fullPath(this.context, p));
      return { label: paths.length > 1 ? `複製 ${paths.length} 個路徑` : "複製路徑", copy: full.join("\n"),
        request: { op: "note", key, text: paths.length > 1 ? `已複製 ${paths.length} 個路徑` : `已複製路徑 · ${full[0]}` } };
    };
    if (many.length > 1) return [...create, null,
      { label: `複製 ${many.length} 個`, key: "yy", request: { op: "yank", key, mode: "copy", paths: many } },
      { label: `剪下 ${many.length} 個`, key: "x", request: { op: "yank", key, mode: "move", paths: many } },
      paste, null, copyPath(many), null,
      { label: `刪除 ${many.length} 個`, key: "dd", danger: true, request: { op: "ask-delete", key, paths: many } }];
    const name = leafOf(row.path), dot = name.lastIndexOf(".");
    return [...create, null,
      { label: "重新命名", key: "r", name: { title: `重新命名 ${name}`, value: name, select: [0, dot > 0 ? dot : name.length] }, request: { op: "rename", key, path: row.path } },
      { label: "複製", key: "yy", request: { op: "yank", key, mode: "copy", paths: [row.path] } },
      { label: "剪下", key: "x", request: { op: "yank", key, mode: "move", paths: [row.path] } },
      paste, null, copyPath([row.path]), null,
      { label: "刪除", key: "dd", danger: true, confirm: { title: `刪除 ${name}？`, detail: deleteDetail(row.dir) }, request: { op: "delete", key, paths: [row.path] } }];
  }

  // Runs a request from a key, the menu, a dialog or a drag, then reloads and selects the result.
  apply(r, cx) {
    const context = this.context;
    if (!context || r.key !== context.key) return;
    if (r.op === "yank") return this.yank(r.mode, r.paths, cx);
    if (r.op === "ask-delete") return this.askDelete(r.paths);
    if (r.op === "note") { context.transferStatus = r.text; cx.notify(); return; }
    // Where the cursor goes after a delete: the next row that survives, else the one before.
    const gone = p => r.paths?.some(d => p === d || p.startsWith(d + "/"));
    const rows = this.navRows, at = rows.findIndex(row => gone(row.path));
    const neighbour = r.op === "delete" ? (rows.slice(at + 1).find(row => !gone(row.path)) ?? rows.slice(0, at).reverse().find(row => !gone(row.path)))?.path : null;
    cx.spawn(async ctx => {
      let reveal = null, status = "";
      try {
        if (r.op === "create") {
          const c = checkNewName(r.name);
          if (c.error) throw new Error(c.error);
          const rel = r.base ? `${r.base}/${c.relative}` : c.relative, dir = c.dir || Boolean(r.dir);
          await fileOp("create", { path: fullPath(context, rel), dir }, context.on);
          reveal = rel; status = `已新增 ${c.relative}${dir ? "/" : ""}`;
        } else if (r.op === "rename") {
          const c = checkRename(r.name);
          if (c.error) throw new Error(c.error);
          const parent = parentOf(r.path), rel = parent ? `${parent}/${c.name}` : c.name;
          if (rel === r.path) return;
          await fileOp("rename", { src: fullPath(context, r.path), dst: fullPath(context, rel) }, context.on);
          this.moveFolders(r.path, rel);
          reveal = rel; status = `已改名為 ${c.name}`;
        } else if (r.op === "delete") {
          await fileOp("delete", { paths: r.paths.map(p => fullPath(context, p)) }, context.on);
          for (const p of r.paths) this.moveFolders(p, null);
          reveal = neighbour; status = `已刪除 ${r.paths.map(leafOf).join("、")}`;
        } else if (r.op === "paste" || r.op === "move") {
          const clip = r.op === "paste" ? shared(CLIP) : { mode: "move", on: context.on ?? null, paths: r.paths.map(p => fullPath(context, p)) };
          if (!clip) return;
          if ((clip.on ?? null) !== (context.on ?? null)) throw new Error("剪貼簿裡的檔案在另一台機器上；跨機器請用上傳／下載");
          const moving = clip.mode === "move";
          const out = await fileOp(moving ? "move" : "copy", { srcs: clip.paths, dst: fullPath(context, r.dest) }, context.on);
          if (moving) {
            clip.paths.forEach((src, i) => { const from = this.relative(src), to = this.relative(out[i]); if (from != null) this.moveFolders(from, to); });
            if (r.op === "paste") setShared(CLIP, null);
          }
          reveal = this.relative(out[0]);
          status = `已${moving ? "移動" : "貼上"} ${out.length === 1 ? leafOf(out[0].replace(/\\/g, "/")) : out.length + " 個項目"} 到 ${r.dest || this.root?.split(/[\\/]/).filter(Boolean).pop() || "/"}`;
        }
        if (reveal) for (let p = parentOf(reveal); p; p = parentOf(p)) this.folders.add(p);
        if (r.dest) this.folders.add(r.dest);
        await this.reloadTree(context);
        if (!this.current(context)) return;
        if (reveal) { this.selectOnly(reveal); context.reveal = reveal; }
        context.transferStatus = status;
        context.catchUp = true;
      } catch (e) {
        if (this.current(context)) context.transferStatus = String(e?.message ?? e);
      } finally { ctx.notify(); }
    });
  }

  // Vim-style file keys on the tree: yy copy, x cut, p paste, dd／Delete delete, a new, r／F2 rename.
  fileKey(key, row, cx) {
    const now = Date.now(), prev = this.pendingKey && now - this.pendingKey.at < 800 ? this.pendingKey.key : null;
    this.pendingKey = null;
    if (!["y", "d", "x", "p", "a", "r", "delete", "f2"].includes(key)) return false;
    cx.stop_propagation();
    if ((key === "y" || key === "d") && prev !== key) { this.pendingKey = { key, at: now }; return true; }
    // p pastes; a second p right after it (pp) is the same paste, not another.
    if (key === "p" && prev === "p") return true;
    const k = this.context?.key, folder = this.folderFor(row?.path, row?.dir);
    if (key === "a") this.askCreate(folder, false);
    else if (key === "p") { this.pendingKey = { key, at: now }; if (shared(CLIP)) this.apply({ op: "paste", key: k, dest: folder }, cx); }
    else if (!row) return true;
    else if (key === "y") this.yank("copy", this.selection(), cx);
    else if (key === "x") this.yank("move", this.selection(), cx);
    else if (key === "d" || key === "delete") this.askDelete(this.selection());
    else this.askRename(row.path);
    return true;
  }

  // A folder the dragged row may move into: not its own folder, not itself or inside it.
  setMoveTarget(target, cx) {
    const srcs = this.movingPaths ?? [];
    const valid = target != null && srcs.length > 0 && srcs.some(src => target !== parentOf(src))
      && !srcs.some(src => target === src || target.startsWith(src + "/"));
    const next = valid ? target : null;
    if (next !== this.moveTarget) { this.moveTarget = next; cx.notify(); }
  }

  endMove(cx) {
    const { moving, moveTarget, movingPaths } = this;
    this.press = this.moving = this.moveTarget = this.movingPaths = null;
    // Items already in the target folder stay where they are.
    const paths = (movingPaths ?? []).filter(path => parentOf(path) !== moveTarget);
    if (moving && moveTarget != null && paths.length) this.apply({ op: "move", key: this.context.key, paths, dest: moveTarget }, cx);
    if (moving) cx.notify();
  }

  selectRow(row) {
    this.cursor = row.path;
    this.treeScroll.scroll_to_item(this.navRows.indexOf(row));
  }

  navigate(e, cx) {
    if (!this.search.editing && this.panelFocus.is_focused() && listEnds(this, e, cx, last => {
      const row = this.navRows[last ? this.navRows.length - 1 : 0];
      if (row) this.selectRow(row);
    })) return;
    if (this.search.key(e, cx)) return;
    if (e.modifiers.shift && !e.modifiers.control && !e.modifiers.alt && (e.key === "j" || e.key === "k" || e.key === "down" || e.key === "up")) {
      const rows = this.navRows, i = Math.max(0, rows.findIndex(row => row.path === this.cursor));
      const next = rows[Math.min(rows.length - 1, Math.max(0, i + (e.key === "j" || e.key === "down" ? 1 : -1)))];
      if (next) { this.anchor ??= this.cursor; this.selectRange(next.path); this.treeScroll.scroll_to_item(rows.indexOf(next)); }
      cx.stop_propagation(); cx.notify(); return;
    }
    if (e.key === "escape" && this.selected?.size > 1) { this.selectOnly(this.cursor); cx.stop_propagation(); cx.notify(); return; }
    if (e.modifiers.control || e.modifiers.alt || e.modifiers.platform || e.modifiers.shift) return;
    const key = e.key;
    const rows = this.navRows, i = Math.max(0, rows.findIndex(row => row.path === this.cursor));
    const row = rows[i];
    if (this.fileKey(key, row, cx)) { cx.notify(); return; }
    if (!row || !["j","k","h","l","enter"].includes(key)) return;
    cx.stop_propagation();
    let next = i;
    if (key === "j" || key === "k") {
      next = Math.min(rows.length-1, Math.max(0,i + (key === "j" ? 1 : -1)));
    } else if (key === "h") {
      if (row.dir && this.folders.has(row.path)) this.toggle(row.path,cx);
      else {
        const parent = rows.findIndex(r => r.path === parentOf(row.path));
        if (parent >= 0) next = parent;
      }
    } else if (!row.dir) {
      this.openFile(row.path, cx);
    } else if (!this.folders.has(row.path)) {
      this.toggle(row.path,cx);
    } else if (rows[i+1] && parentOf(rows[i+1].path) === row.path) {
      next = i+1;
    }
    this.selectRow(rows[next]);
    this.selectOnly(rows[next].path);
    cx.notify();
  }

  rows(prefix, depth, out, t, light) {
    if (out.length >= TOTAL || depth > 40) return out;
    const parent = prefix ? leafOf(prefix) : this.root?.split(/[\\/]/).filter(Boolean).pop() ?? "";
    for (const entry of this.entries.get(prefix) ?? []) {
      if (out.length >= TOTAL) break;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name, open = this.folders.has(path), mark = this.marks[`${this.root}/${path}`];
      const destination = entry.dir ? path : prefix;
      const dragHere = entry.dir && (this.dragTarget === path || (this.moving && this.moveTarget === path));
      const recent = this.context.recent.get(path) > Date.now();
      this.navRows.push({path,id:path,text:path,dir:entry.dir});
      this.cursor ??= path;
      if (this.context.reveal === path) { this.treeScroll.scroll_to_item(out.length); this.context.reveal = null; }
      const picked = this.selected?.size > 1 && this.selected.has(path);
      const carried = Boolean(this.moving) && (this.movingPaths ?? []).includes(path);
      out.push(h_flex().id(`file-${path}`).h(22).flex_none().pl(8 + depth * 8).pr(8).gap(4).items_center().rounded(3).cursor_pointer()
        .bg(dragHere ? DROP_BLUE + "58" : recent ? DROP_BLUE + "2C" : t.background)
        .hover(s => s.bg(dragHere ? DROP_BLUE + "58" : t.hover))
        // Several selected: all of them are tinted, focused or not; the cursor keeps its frame.
        .when(!dragHere && picked, el => el.bg(t.selected))
        .when(!dragHere && this.cursor === path && (this.panelFocus.is_focused() || this.search.editing),
          el => el.bg(t.selected).border_1().border_color(t.accent))
        .when(dragHere, el => el.border_1().border_color(DROP_BLUE).text_color(t.foreground))
        .when(carried, el => el.opacity(0.45))
        .on_mouse_move((e,cx) => {
          if (this.moving) this.setMoveTarget(destination, cx);
          else if (e.pressed_button === "left" && !this.internalDrag) { this.rowPoint = e.position; this.setDrag(destination,cx); }
        })
        .on_mouse_down("left", e => { this.press = { path, x: e.position.x, y: e.position.y }; })
        // on_click also fires for the right button: mark the press so the click is ignored.
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.rightPress = Date.now(); })
        .on_mouse_up("right", (_e, cx) => {
          cx.stop_propagation();
          // Right-clicking outside the selection selects that row alone.
          if (!(this.selected?.size > 1 && this.selected.has(path))) this.selectOnly(path);
          else this.cursor = path;
          openMenu(this.menuFor({ path, dir: entry.dir }));
          cx.notify();
        })
        .on_drop((e,cx) => this.drop(e.paths, entry.dir ? path : prefix, cx))
        .on_click((e, cx) => {
          if (Date.now() - (this.rightPress ?? 0) < 1000) return;
          this.clickRow(e, path, entry.dir, cx);
        })
        // The chevron folds and unfolds with one click.
        .child(entry.dir
          ? div().id(`fold-${path}`).flex_none().on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click((_e, cx) => { cx.stop_propagation(); this.toggle(path, cx); })
            .child(svg(`mods/transfer-files/chevron-${open ? "down" : "right"}.svg`).size(12).text_color(t.dim))
          : div().w(12).flex_none())
        .child(image(materialIcon(parent, entry.name, entry.dir, open, light)).size(16).flex_none())
        .child(div().id("path-"+path).flex_1().min_w(0).truncate()
          .drag_paths(picked ? this.dragSelection : [fullPath(this.context,path)], {on:this.on ?? null}).child(this.search.label(entry.name, t, path)))
        .child(entry.dir
          ? action("upload-"+path,"↑","上傳到 "+entry.name,cx=>this.transfer("upload",path,null,cx),t)
          : action("download-"+path,"↓",isWindows() ? "選擇 Windows 資料夾並下載" : "選擇本機資料夾並下載",cx=>this.transfer("download",path,null,cx),t))
        .when(Boolean(mark), el => el.child(div().text_size(11).text_color(mark === "A" ? t.ansi2 : mark === "D" || mark === "U" ? t.ansi1 : t.blocked).child(mark))));
      if (entry.dir && open) this.rows(path, depth + 1, out, t, light);
    }
    return out;
  }

  render(cx) {
    if (this.viewer) return this.viewer.render();
    if (props()?.ui) return renderOverlay(this);
    if (!checking()) {
      if (key() !== this.context?.key) this.refresh(cx);
      else this.refreshIfDue(cx);
    }
    const t = theme();
    const font = settings();
    const parent = "";
    const dragging = this.dragTarget !== null;
    const moving = Boolean(this.moving);
    // What a drag from any selected row carries. Worked out before the rows are drawn:
    // selection() orders by navRows, which the drawing rebuilds row by row, so asked from
    // a row it would only know the rows above it.
    this.dragSelection = this.context ? this.selection().map(item => fullPath(this.context, item)) : [];
    this.navRows = [];
    const rows = this.rows("", 0, [], t, !font.dark);
    if (!this.navRows.some(r => r.path === this.cursor)) this.cursor = this.navRows[0]?.path;
    return v_flex().id("files").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(dragging ? DROP_BLUE : t.border).text_color(t.foreground).text_size(13)
      .when(dragging, el => el.border_dashed())
      .track_focus(this.panelFocus).focus(s => s.border_color(t.accent))
      .on_key_down((e,cx) => this.navigate(e,cx))
      .on_mouse_down("left", () => { this.internalDrag = true; })
      .on_window_mouse_move((e,cx) => this.panelMove(e,cx,parent))
      .on_window_mouse_up("left", (_e,cx) => { this.internalDrag = false; this.setDrag(null,cx); this.endMove(cx); })
      .on_drop((e,cx) => this.drop(e.paths,parent,cx))
      .child(h_flex().id("files-head").h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .when(dragging, el => el.bg(DROP_BLUE + "38").border_color(DROP_BLUE))
        .child(div().font_semibold().child(dragging ? "↑ 放開以上傳" : moving ? "↪ 移動 " + ((this.movingPaths?.length ?? 1) > 1 ? this.movingPaths.length + " 個項目" : leafOf(this.moving)) : "Files"))
        .child(div().flex_1().min_w(0).truncate().text_right().text_size(12).text_color(dragging || moving ? t.foreground : t.dim)
          .child(dragging ? this.dragTarget || this.root
            : moving ? (this.moveTarget == null ? "拖到資料夾上" : "到 " + (this.moveTarget || this.root?.split(/[\\/]/).filter(Boolean).pop() || "/"))
            : this.selected?.size > 1 ? `已選 ${this.selection().length} 項 · yy 複製 · x 剪下 · dd 刪除 · Esc 取消`
            : this.root?.split(/[\\/]/).pop() ?? ""))
        .when(!dragging && !moving && Boolean(this.root), el => el.child(action("files-fzf",
          svg("mods/transfer-files/search.svg").size(14), "找檔案 Ctrl+P · 搜內文 Ctrl+F（fzf）", cx => this.find("files", cx), t)))
        .when(!dragging && !moving && Boolean(this.root), el => el.child(action("files-collapse",
          svg("mods/transfer-files/collapse-all.svg").size(14), "全部摺疊", cx => this.collapseAll(cx), t)))
        .when(!dragging && !moving && Boolean(this.root), el => el.child(action("files-new","＋","新增檔案（a）",() => this.askCreate("", false),t)))
        .when(!dragging && !moving && Boolean(this.root),el=>el.child(action("files-upload","上傳",isWindows() ? "選取 Windows 檔案" : "選取本機檔案",cx=>this.transfer("upload",parent,null,cx),t))))
      .when(Boolean(this.search.editing || this.search.message), el => el.child(this.search.bar(t)))
      .when(Boolean(this.context?.transferStatus),el=>el.child(div().id("transfer-status").px(10).py(5).text_size(11).text_color(t.muted)
        .tooltip(this.context.transferStatus).truncate().child(this.context.transferStatus)))
      .child(v_flex().id("files-tree").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.treeScroll).p(6)
        .on_mouse_down("right", (_e, cx) => cx.stop_propagation())
        .on_mouse_up("right", (_e, cx) => { if (this.root) { cx.stop_propagation(); openMenu(this.menuFor(null)); } })
        .when(dragging, tree => tree.bg(DROP_BLUE + "14")).children(rows)
        .when(Boolean(this.error) || !this.entries.get("")?.length, el => el.child(div().p(8).text_size(12).text_color(t.dim).child(this.error || (this.loading ? "Loading files…" : this.root ? "No files" : "No folder"))))
        .when(this.limited, el => el.child(div().p(8).text_size(11).text_color(t.dim).child("File list limited to 500 entries per folder and 5,000 total"))));
  }
}
