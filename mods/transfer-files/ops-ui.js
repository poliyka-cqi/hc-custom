// Popups the Files panel opens over itself: a right-click menu, a name prompt
// and a delete confirmation. They hand the panel a request through shared state.
import { div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { props, closeOverlay, openOverlay, theme, run, shared, setShared } from "herdr";
import { checkNewName, checkRename } from "./ops.js";

export const CLIP = "transfer-files.clip";
const REQUEST = "transfer-files.request";

// Hands a request ({op, key, ...}) to the shown Files panel.
export function post(request) {
  setShared(REQUEST, { ...request, nonce: Date.now() + Math.random() });
  run("transfer-files.request");
}

// A menu or dialog closed some other way (Herdr's own Esc on a popup) still hands
// the keyboard back to the panel, unless a real request is already on its way.
export function overlayClosed(target = null) {
  if (!shared(REQUEST)) post({ op: "focus", target });
}

// Every Files copy (the panel, each file window) hears the command; only the one a
// request is for takes it: `target` is a file window's overlay id, absent for the panel.
export function takeRequest(target = null) {
  const request = shared(REQUEST);
  if (!request || (request.target ?? null) !== target) return null;
  setShared(REQUEST, null);
  return request;
}

export function openName(title, value, request, select) {
  openOverlay({ mod: "transfer-files", kind: "dialog", width: 420, props: { ui: "name", title, value, request, select } });
}

export function openConfirm(title, detail, request, yes = "刪除") {
  openOverlay({ mod: "transfer-files", kind: "dialog", width: 420, props: { ui: "confirm", title, detail, request, yes } });
}

export function openMenu(items) {
  const height = 12 + items.reduce((h, item) => h + (item ? 30 : 9), 0);
  openOverlay({ mod: "transfer-files", kind: "popup", width: 230, height, props: { ui: "menu", items } });
}

// --- overlay copies ---

export function initOverlay(view, cx) {
  const p = props() ?? {};
  view.handle = cx.focus_handle();
  if (p.ui === "name") {
    view.input = InputState.new({ value: p.value ?? "" });
    const [start, end] = p.select ?? [0, (p.value ?? "").length];
    view.input.set_selected_range({ start, end });
    view.input.on("change", (_e, cx) => { view.nameError = null; cx.notify(); });
    view.input.on("submit", (_e, cx) => submitName(view, cx));
    view.input.focus();
    cx.timer.after(300, () => view.input.focus());
  } else {
    view.handle.focus();
  }
}

function submitName(view, cx) {
  const p = props(), value = view.input.value();
  const check = p.request.op === "rename" ? checkRename(value) : checkNewName(value);
  if (check.error) { view.nameError = check.error; cx.notify(); return; }
  closeOverlay(p.overlay);
  post({ ...p.request, name: value });
}

function button(t, id, label, primary, danger, action) {
  const bg = danger ? t.blocked : primary ? t.solid : t.raised;
  return h_flex().id(id).h(32).px(14).items_center().rounded(8).cursor_pointer()
    .border_1().border_color(primary || danger ? bg : t.input).bg(bg)
    .text_color(danger ? t.background : primary ? t.solid_foreground : t.foreground).text_size(12.5).font_medium()
    .hover(s => s.opacity(0.88)).on_click(action).child(label);
}

export function renderOverlay(view) {
  const t = theme(), p = props() ?? {};
  // Cancelling still tells the panel, so it takes the keyboard back.
  const close = () => { closeOverlay(p.overlay); post({ op: "focus", target: p.request?.target ?? null }); };
  if (p.ui === "menu") {
    const clip = shared(CLIP);
    return v_flex().id("files-menu").track_focus(view.handle).w_full().p(5).bg(t.popover).text_size(12.8)
      .on_key_down((e, cx) => { if (e.key === "escape") { close(); cx.stop_propagation(); } })
      .children(p.items.map((item, i) => {
        if (!item) return div().h(1).mx(6).my(4).bg(t.border);
        const disabled = item.needsClip && !clip;
        return h_flex().id(`files-menu-${i}`).h(30).px(9).gap(8).rounded(6).items_center()
          .text_color(disabled ? t.dim : item.danger ? t.blocked : t.foreground)
          .when(!disabled, el => el.cursor_pointer().hover(s => s.bg(t.hover)).on_click((_e, cx) => {
            if (item.copy != null) cx.write_to_clipboard(item.copy);
            close();
            if (item.name) openName(item.name.title, item.name.value, item.request, item.name.select);
            else if (item.confirm) openConfirm(item.confirm.title, item.confirm.detail, item.request);
            else post(item.request);
          }))
          .child(div().flex_1().child(item.label))
          .when(Boolean(item.key), el => el.child(div().text_size(11).text_color(t.dim).child(item.key)));
      }));
  }
  const body = v_flex().id("files-dialog").track_focus(view.handle).w_full().min_h(0).p(18).gap(10)
    .bg(t.popover).text_color(t.foreground)
    .child(h_flex().items_center()
      .child(div().flex_1().min_w(0).text_size(15).font_semibold().child(p.title ?? ""))
      .child(div().text_size(11).text_color(t.dim).child("Esc")));
  if (p.ui === "confirm") {
    return body
      .on_key_down((e, cx) => {
        if (e.key === "enter" || e.key === "y") { close(); post(p.request); }
        else if (e.key === "escape" || e.key === "n") close();
        else return;
        cx.stop_propagation();
      })
      .child(div().text_size(12.5).text_color(t.muted).whitespace_normal().line_height("18px").child(p.detail ?? ""))
      .child(h_flex().pt(10).gap(8).justify_end()
        .child(button(t, "files-no", "取消", false, false, close))
        .child(button(t, "files-yes", p.yes ?? "刪除", false, true, () => { close(); post(p.request); })));
  }
  return body
    .on_key_down((e, cx) => { if (e.key === "escape") { close(); cx.stop_propagation(); } })
    .child(Input.new(view.input).h(36).px(10).rounded(9).border_1().border_color(view.nameError ? t.blocked : t.accent)
      .bg(t.background).text_size(12.8).text_color(t.foreground))
    .child(div().text_size(11.5).text_color(view.nameError ? t.blocked : t.dim)
      .child(view.nameError ?? (p.request?.op === "create" ? "結尾加 / 建立資料夾，也可以輸入 a/b/c.txt 建立子資料夾" : "Enter 確認")))
    .child(h_flex().pt(8).gap(8).justify_end()
      .child(button(t, "files-cancel", "取消", false, false, close))
      .child(button(t, "files-ok", "確定", true, false, (_e, cx) => submitName(view, cx))));
}
