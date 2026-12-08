// A file opened from the Files panel, in its own window over the work area: a
// read-only view that turns into an editor (i), saves with Ctrl+S, and refuses to
// overwrite a file someone else changed meanwhile unless saved again.
import { div } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, InputState, Input } from "gpui-base";
import { props, closeOverlay, readTextFile, theme, settings, shared, setShared, nextCommand, checking, hc, terminals, run } from "herdr";
import { fileOpResult, writeText, joinPath, leafOf } from "./ops.js";
import { findVim, isMac } from "./platform.js";
import { canOpenExternally, openExternal } from "./open-external.js";
import { takeRequest, openConfirm } from "./ops-ui.js";

const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", toml: "yaml", jsonc: "json", svelte: "html", vue: "html" };
const LIMIT = 400000;
// Which files have a window open: "<machine>:<path>" -> overlay id.
export const VIEWERS = "transfer-files.viewers";
// A window answers the panel's ping here, so a stale VIEWERS entry can be told apart.
export const PONG = "transfer-files.pong";

export function viewerKey(on, full) { return `${on ?? ""}:${full}`; }


// File windows: one size, and one remembered spot per file.
export const WINDOW = { width: 0.62, height: 0.84 };
export const windowKey = key => "file:" + key;

const saveKey = () => (isMac() ? "⌘S／Ctrl+S" : "Ctrl+S");

export class FileViewer {
  constructor(view, cx) {
    const p = props();
    this.view = view;
    this.id = p.overlay;
    this.path = p.path;
    this.on = p.on ?? null;
    this.full = joinPath(p.root, p.path);
    this.key = viewerKey(this.on, this.full);
    this.handle = cx.focus_handle();
    // In a window only text inputs receive ordinary keys (the root gets just Esc), and a
    // read-only editor swallows them. So the read-only view keeps a hidden input focused,
    // reads i／v from it, and runs them from a timer, which has a cx.
    this.keys = InputState.new({ value: "" });
    this.keys.on("change", () => {
      const typed = this.keys.value();
      if (!typed) return;
      this.keys.set_value("");
      const last = typed.slice(-1);
      if (last === "i") this.pending = "edit";
      else if (last === "v") this.pending = "vim";
    });
    this.handle.focus();
    if (checking()) return;
    cx.timer.every(100, ctx => {
      const action = this.pending;
      if (!action) return;
      this.pending = null;
      if (action === "edit") this.startEdit(ctx); else this.openVim(ctx);
    });
    // A window doesn't take the keyboard when it opens, and focusing before the
    // first frame doesn't hold: take it again once it is on screen.
    cx.timer.after(60, () => this.refocus());
    cx.timer.after(400, () => this.refocus());
    setShared(VIEWERS, { ...(shared(VIEWERS) ?? {}), [this.key]: this.id });
    this.load(cx);
    cx.spawn(async ctx => {
      for (;;) {
        const command = await nextCommand();
        // Ctrl+S reaches every Files copy; only the window being typed in saves.
        if (command === "save" && this.editing && this.editorFocused) this.save(ctx);
        // The editor swallows Esc and Ctrl+Enter, so Ctrl+Q (a mod key binding) finishes editing.
        else if (command === "done" && this.editing && this.editorFocused) { this.leave("stop", ctx); ctx.notify(); }
        else if (command === "request") {
          const request = takeRequest(this.id);
          if (!request) continue;
          if (request.op === "ping") { setShared(PONG, this.id); continue; }
          await ctx.sleep(30); // after Herdr hands the keyboard back from the dialog
          if (request.op === "discard") { this.dirty = false; request.then === "close" ? this.closeNow() : this.stopEdit(); }
          this.refocus();
          ctx.notify();
        }
      }
    });
  }

  unregister() {
    const open = { ...(shared(VIEWERS) ?? {}) };
    if (open[this.key] === this.id) { delete open[this.key]; setShared(VIEWERS, open); }
  }

  load(cx) {
    cx.spawn(async ctx => {
      try {
        const text = await readTextFile(this.full, { on: this.on });
        if (text === null) this.error = "這個檔案已經不存在";
        else if (text.includes("\0")) { this.error = "二進位檔，無法預覽"; this.binary = true; }
        else {
          this.truncated = text.length > LIMIT;
          this.code = this.makeEditor(this.truncated ? text.slice(0, LIMIT) + "\n… (檔案太大，只顯示開頭)" : text, true);
          this.keys.focus();
        }
      } catch {
        this.error = "無法預覽這個檔案（二進位、太大或無法讀取）";
        this.binary = true;
      } finally { ctx.notify(); }
    });
  }

  // EditorState can't leave readonly, so editing swaps in a writable one.
  makeEditor(text, readonly) {
    const t = theme(), ext = this.path.includes(".") ? this.path.split(".").pop() : "txt";
    const editor = EditorState.new({ language: LANG[ext] ?? ext, readonly, value: text,
      syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 } });
    editor.on("focus", () => { this.editorFocused = true; });
    editor.on("blur", () => { this.editorFocused = false; });
    if (!readonly) editor.on("change", (_e, cx) => {
      const dirty = editor.value() !== this.base;
      if (dirty !== this.dirty) { this.dirty = dirty; cx?.notify(); }
    });
    return editor;
  }

  // A binary file can still go to the system's default app.
  openExternally(cx) {
    if (this.opening) return;
    this.opening = true;
    cx.notify();
    cx.spawn(async ctx => {
      const report = text => { this.message = text; ctx.notify(); };
      try { await openExternal(this.full, this.on, report); }
      catch (error) { report("無法開啟：" + (error?.message ?? error)); }
      finally { this.opening = false; ctx.notify(); }
    });
  }

  // Edits what is on disk now, and keeps its stat so a write made meanwhile is caught on save.
  startEdit(cx) {
    if (!this.code || this.editing || this.truncated || this.loadingEdit) return;
    this.loadingEdit = true;
    cx.spawn(async ctx => {
      try {
        const text = await readTextFile(this.full, { on: this.on });
        if (text === null) throw new Error("檔案已不存在");
        const { stat } = await fileOpResult("stat", { path: this.full }, this.on);
        this.base = text.replace(/\r\n/g, "\n");
        this.crlf = text.includes("\r\n");
        this.stat = stat;
        this.force = false;
        this.code.release();
        this.code = this.makeEditor(this.base, false);
        this.editing = true; this.dirty = false;
        this.message = `編輯中 · ${saveKey()} 儲存 · Ctrl+Q 結束編輯`;
        this.code.focus();
      } catch (error) {
        this.message = "無法編輯：" + (error?.message ?? error);
      } finally { this.loadingEdit = false; ctx.notify(); }
    });
  }

  // Swaps this window for real Vim on the file, in a terminal on the file's machine.
  // The Vim window takes this one's key, so it opens in the same spot and replaces it;
  // it closes itself when Vim exits.
  openVim(cx) {
    if (this.startingVim) return;
    if (this.editing && this.dirty) { this.message = "先儲存或放棄修改，再用 Vim 開啟"; cx.notify(); return; }
    this.startingVim = true;
    cx.notify();
    cx.spawn(async ctx => {
      let address = null;
      try {
        const vim = await findVim(this.on);
        const folder = this.full.slice(0, Math.max(this.full.lastIndexOf("/"), this.full.lastIndexOf("\\")));
        const result = await hc(["run", "--bg", "--rm", "--no-parent", "--no-notify", ...(this.on ? ["--on", this.on] : []),
          "--cwd", folder || this.full, "--label", "herdr.files-vim=1", "--", vim, this.full]);
        if (result.code !== 0) throw new Error(result.stderr.trim() || "無法啟動 Vim");
        address = JSON.parse(result.stdout).address;
        // A launch can come back before Herdr lists the terminal.
        const deadline = Date.now() + 5000;
        while (!terminals().some(t => t.address === address)) {
          if (Date.now() > deadline) throw new Error("Herdr 還沒接上 Vim 的 terminal");
          await ctx.sleep(25);
        }
        if (this.editing) this.stopEdit();
        // Herdr's peek takes the keyboard on its own; a window never does, and
        // pane.focus can't reach a window's terminal. It closes when Vim exits.
        run("terminal.peek", { terminal: address });
        address = null;
        this.closeNow();
      } catch (error) {
        this.message = "無法用 Vim 開啟：" + (error?.message ?? error);
      } finally {
        if (address) await hc(["kill", address]);
        this.startingVim = false;
        ctx.notify();
      }
    });
  }

  // Back to the read-only view of the last opened or saved text.
  stopEdit() {
    this.code?.release();
    this.code = this.makeEditor(this.base, true);
    this.editing = false; this.dirty = false; this.message = "";
  }

  // The editor while editing, else the hidden key input (see the constructor).
  refocus() {
    if (this.editing && this.code) this.code.focus(); else this.keys.focus();
  }

  save(cx) {
    if (!this.editing || this.saving) return;
    const value = this.code.value();
    const text = this.crlf ? value.replace(/\n/g, "\r\n") : value;
    this.saving = true;
    cx.notify();
    cx.spawn(async ctx => {
      try {
        this.stat = await writeText(this.full, text, this.stat, this.force, this.on);
        this.base = value; this.force = false;
        this.dirty = this.code.value() !== value; // typed on while saving
        this.message = `已儲存 ${leafOf(this.path)}`;
      } catch (error) {
        const changed = String(error?.message ?? error) === "CHANGED";
        if (changed) this.force = true;
        this.message = changed
          ? `這個檔案在你編輯時被其他程式改過；再按一次 ${saveKey()} 會用你的版本覆蓋`
          : "儲存失敗：" + (error?.message ?? error);
      } finally {
        this.saving = false;
        // The Ctrl+S binding can leave the keyboard on the pane under the window.
        this.refocus();
        ctx.notify();
      }
    });
  }

  // Esc while editing ("stop"), or ✕ / Esc while viewing ("close"); unsaved changes are confirmed.
  leave(then, cx) {
    if (this.editing && this.dirty) {
      openConfirm("放棄未儲存的修改？", `${leafOf(this.path)} 的修改還沒儲存，放棄後無法復原。`,
        { op: "discard", then, target: this.id }, "放棄修改");
      return;
    }
    if (then === "close") this.closeNow();
    else { this.stopEdit(); this.refocus(); cx.notify(); }
  }

  closeNow() {
    this.unregister();
    closeOverlay(this.id);
  }

  close() {
    this.unregister();
    this.code?.release();
    this.keys?.release?.();
  }

  key(e, cx) {
    if (e.key === "escape") { cx.stop_propagation(); this.leave(this.editing ? "stop" : "close", cx); return; }
    if (this.editing || e.modifiers.control || e.modifiers.alt || e.modifiers.platform) return;
    if (e.key === "i") { cx.stop_propagation(); this.startEdit(cx); }
    else if (e.key === "v") { cx.stop_propagation(); this.openVim(cx); }
  }

  render() {
    const t = theme(), font = settings();
    const stop = (_e, cx) => cx.stop_propagation();
    const button = (id, label, tip, onClick, primary) => div().id(id).px(10).h(26).rounded(6).flex().items_center().flex_none()
      .text_size(12.5).cursor_pointer().tooltip(tip)
      .bg(primary ? t.solid : t.raised).text_color(primary ? t.solid_foreground : t.foreground)
      .hover(s => s.opacity(0.88)).on_mouse_down("left", stop).on_click((_e, cx) => onClick(cx)).child(label);
    const name = leafOf(this.path), folder = this.path.slice(0, Math.max(0, this.path.lastIndexOf("/")));
    return v_flex().id("file-window").relative().size_full().min_h(0).bg(t.background).text_color(t.foreground)
      .child(div().absolute().left(0).top(0).w(1).h(1).overflow_hidden().opacity(0).child(Input.new(this.keys).w(1).h(1)))
      .track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx))
      .on_mouse_down("left", () => this.refocus())
      // The header is the window's handle: presses there drag it.
      .child(h_flex().id("file-head").h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border).bg(t.chrome)
        .child(div().flex_none().font_semibold().text_size(13.5).child((this.dirty ? "● " : "") + name))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child((this.on ? this.on + ":" : "") + (folder || "/")))
        .when(Boolean(this.code) && !this.editing && !this.truncated, el => el.child(button("file-edit", "編輯", "編輯這個檔案（i）", cx => this.startEdit(cx), false)))
        .when(this.binary && canOpenExternally(this.path), el => el.child(button("file-open", this.opening ? "開啟中…" : "用預設程式開啟", "用系統預設程式開啟這個檔案", cx => this.openExternally(cx), false)))
        .when(!this.editing && !this.error, el => el.child(button("file-vim", this.startingVim ? "Vim 啟動中…" : "Vim", "用 Vim 編輯（v）", cx => this.openVim(cx), false)))
        .when(this.editing, el => el
          .child(button("file-save", this.saving ? "儲存中…" : "儲存", `儲存（${saveKey()}）`, cx => this.save(cx), this.dirty))
          .child(button("file-done", "完成", "結束編輯（Ctrl+Q）", cx => this.leave("stop", cx), false)))
        .child(div().id("file-close").size(26).flex_none().flex().items_center().justify_center().rounded(6).cursor_pointer()
          .text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)).tooltip(this.editing ? "關閉" : "關閉（Esc）")
          .on_mouse_down("left", stop).on_click((_e, cx) => this.leave("close", cx)).child("✕")))
      .when(Boolean(this.message), el => el.child(div().px(14).py(5).flex_none().text_size(11.5).text_color(t.muted).truncate().child(this.message)))
      // Presses in the text select it; they must not drag the window.
      .child(v_flex().id("file-body").flex_1().min_h(0).on_mouse_down("left", stop)
        .child(this.code
          ? Editor.new(this.code).font_family(font.font_family).text_size(font.font_size).flex_1().min_h(0)
          : div().p(14).text_color(t.dim).child(this.error ?? "載入中…")));
  }
}
