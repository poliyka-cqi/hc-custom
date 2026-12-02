import { View, div, svg, image } from "gpui-kit";
import { h_flex, ScrollHandle } from "gpui-base";
import { spaces, panes, terminals, run, openOverlay, theme, window, shared, layout, settings, focused, checking, nextCommand } from "herdr";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// Same as the agents mod: drops a status glyph, keeps a leading bracket or quote.
const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();

// A tab Herdr named (unnamed, or after its program) follows its agent's live
// title, as the agents list does; a name the person gave stays.
function label(tab, lead) {
  const prog = lead?.program?.name;
  const base = tab.named ? tab.name : prog ?? "Terminal";
  if (!lead?.program?.agent) return base;
  const live = clean(lead.title);
  // clean() would strip a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((lead.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== lead.terminal && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== lead.program.key;
  return (tab.name === prog || !tab.named) && telling ? live : base;
}

const GAP = 3;
const SLIDE = { duration: 160, easing: "ease-out" };
const SETTLE_MS = 120;

export default class Tabs extends View {
  init(_props, cx) {
    // A tab press: {id, from, startX, x, moved, phase: "drag" | "settle" | "moved", target, until}.
    this.drag = null;
    this.widths = new Map();
    this.scroll = ScrollHandle.new();
    try { this.panels = JSON.parse(localStorage.getItem("panels") ?? "{}"); } catch { this.panels = {}; }
    if (!this.panels || typeof this.panels !== "object" || Array.isArray(this.panels)) this.panels = {};
    this.swipe = { acc: 0, steps: 0, at: 0, last: 0 };
    if (!checking()) cx.spawn(async ctx => {
      for (;;) {
        const command = await nextCommand();
        if (command !== "go-left" && command !== "go-right") continue;
        const before = focused();
        if (!before?.pane) continue;
        const root = layout();
        const visiblePanes = panes().filter(p => p.tab === before.tab);
        const alone = visiblePanes.length === 1 || visiblePanes.some(p => p.zoomed);
        if (command === "go-left") {
          if (find(root, "sidebar")?.hidden) run("layout.show", {id:"sidebar"});
          run(alone ? "manager-view.focus" : "navigable-spaces.step-left");
          continue;
        }
        const filesVisible = !find(root, "panel")?.hidden && find(root, "panel-body")?.active === "files";
        if (filesVisible || !alone) {
          run("pane.go", {direction:"right"});
          if (filesVisible) continue;
          // Only a split with a hidden Files panel needs an edge check.
          await ctx.sleep(0);
          const after = focused();
          if (after?.tab !== before.tab || after.pane !== before.pane) continue;
        }
        run("layout.select", {stack:"panel-body",child:"files"});
        run("layout.show", {id:"panel"});
        run("transfer-files.focus");
      }
    });
  }

  // One tab per wheel notch. A touchpad or smooth-scrolling mouse sends many
  // small events per gesture: a short swipe or one smoothed notch (about
  // 25 px) switches one tab, a longer swipe keeps going a tab per 60 px, at
  // most one every 100 ms so each shows.
  wheel(e) {
    if (e.delta_lines) {
      if (e.delta_lines.y) run(e.delta_lines.y > 0 ? "tab.prev" : "tab.next");
      return;
    }
    const s = this.swipe, now = Date.now();
    // Phases often arrive only as moves (a macOS touchpad included): a pause
    // or a turn starts a new gesture.
    if (e.touch_phase === "started" || now - s.at > 250 || e.delta.y * s.acc < 0) Object.assign(s, { acc: 0, steps: 0 });
    s.at = now;
    s.acc += e.delta.y;
    const need = s.steps ? 60 : 20;
    if (Math.abs(s.acc) < need || now - s.last < 100) return;
    s.acc -= Math.sign(s.acc) * need;
    s.steps++;
    s.last = now;
    run(e.delta.y > 0 ? "tab.prev" : "tab.next");
  }

  // Drag geometry in window px (pointer and size events both use them).
  // Where the dragged tab would land among the others, and how far each tab
  // should slide from its laid-out place to show it.
  dragLayout(shown) {
    const d = this.drag, zoom = settings().zoom ?? 1, gap = GAP * zoom;
    const w = shown.map(tab => this.widths.get(tab.id) ?? 0);
    const left = [];
    w.reduce((x, width, i) => { left[i] = x; return x + width + gap; }, 0);
    const from = d.from, dx = d.x - d.startX;
    const center = left[from] + w[from] / 2 + dx;
    let target = 0;
    shown.forEach((_tab, j) => { if (j !== from && left[j] + w[j] / 2 < center) target++; });
    const step = w[from] + gap;
    const shift = shown.map((_tab, j) => {
      if (j === from) return 0;
      if (from < target && j > from && j <= target) return -step;
      if (target < from && j >= target && j < from) return step;
      return 0;
    });
    // Where the dragged tab sits once the others have made room.
    const slot = target > from
      ? w.slice(from + 1, target + 1).reduce((s, x) => s + x + gap, 0)
      : -w.slice(target, from).reduce((s, x) => s + x + gap, 0);
    return { target, shift, dx, slot, zoom };
  }

  release(cx) {
    const d = this.drag;
    if (!d || d.phase !== "drag") return;
    const space = spaces().find(p => p.active);
    const shown = space?.tabs ?? [];
    if (!d.moved || shown[d.from]?.id !== d.id) {
      this.drag = null;
      if (!d.moved) run("tab.select", { id: d.id });
      cx.notify();
      return;
    }
    const { target } = this.dragLayout(shown);
    if (target === d.from) {
      // Back where it started: glide home, nothing to move.
      d.phase = "settle"; d.target = target;
      cx.notify();
      cx.timer.after(SETTLE_MS + 20, ctx => { if (this.drag === d) { this.drag = null; ctx.notify(); } });
      return;
    }
    // Glide into the gap first, then reorder; keep the offsets until Herdr
    // reports the new order so nothing jumps back for a frame.
    d.phase = "settle"; d.target = target;
    cx.notify();
    cx.timer.after(SETTLE_MS, ctx => {
      if (this.drag !== d) return;
      run("tab.move", { id: d.id, index: target + 1 });
      d.phase = "moved"; d.until = Date.now() + 800;
      ctx.notify();
      ctx.timer.after(820, c2 => { if (this.drag === d) { this.drag = null; c2.notify(); } });
    });
  }

  // The side panel is remembered per space: switching shows that space's choice
  // (closed if it never had one), and opening or closing it records it.
  syncPanel(space, panel, body, enabled) {
    if (!space || !panel) return;
    const now = panel.hidden ? null : body?.active ?? null;
    if (space.id !== this.space) {
      const first = this.space === undefined;
      this.space = space.id; this.pending = null;
      if (!(first && !(space.id in this.panels))) {
        const stored = this.panels[space.id] ?? null, want = enabled.includes(stored) ? stored : null;
        if (want !== now) {
          this.pending = { want, until: Date.now() + 1000 };
          if (want) { run("layout.select", { stack: "panel-body", child: want }); run("layout.show", { id: "panel" }); }
          else run("layout.hide", { id: "panel" });
          return;
        }
      }
    }
    // Until the restore lands (or something else won), the old state isn't a choice.
    if (this.pending) {
      if (this.pending.want !== now && Date.now() < this.pending.until) return;
      this.pending = null;
    }
    if (this.panels[space.id] === now) return;
    this.panels[space.id] = now;
    localStorage.setItem("panels", JSON.stringify(this.panels));
  }

  render() {
    const t = theme();
    const space = spaces().find(p => p.active);
    const shown = space?.tabs ?? [];
    const active = shown.findIndex(tab => tab.active);
    const selected = shown[active]?.id;
    if (selected !== this.selected || active !== this.selectedIndex) {
      this.selected = selected;
      this.selectedIndex = active;
      if (active >= 0) this.scroll.scroll_to_item(active);
    }
    const stop = (_e, cx) => cx.stop_propagation();
    const button = (id, label, action) => div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(6).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", stop).on_click(action).child(label);
    const info = panes();
    const inventory = new Map(terminals().map(term => [term.address, term]));
    // Herdr has applied the move: drop the offsets in the same frame the order changes.
    if (this.drag?.phase === "moved" && (shown[this.drag.target]?.id === this.drag.id || Date.now() > this.drag.until)) this.drag = null;
    if (this.drag && shown[this.drag.from]?.id !== this.drag.id && this.drag.phase !== "moved") this.drag = null;
    const drag = this.drag?.moved ? this.drag : null;
    const geo = drag && drag.phase !== "moved" ? this.dragLayout(shown) : null;
    const item = (c, i) => {
      const candidates = info.filter(p => p.tab === c.id && p.terminal);
      const lead = candidates.find(p => p.focused && p.program?.agent) ?? candidates.find(p => p.program?.agent)
        ?? candidates.find(p => p.focused) ?? candidates[0];
      const program = lead?.program;
      const term = inventory.get(lead?.terminal);
      const name = term?.labels?.["herdr.display-name"] || term?.labels?.["herdr.agent-name"] || lead?.name || term?.name || lead?.terminal || c.name;
      const lifted = Boolean(drag) && drag.id === c.id;
      // Dragged tab: follows the pointer, then glides into its gap on release.
      // Others: slide aside to open the gap (animated natively).
      const offset = !geo ? 0 : lifted ? (drag.phase === "settle" ? geo.slot : geo.dx) / geo.zoom : geo.shift[i] / geo.zoom;
      return h_flex().id(`tab-${c.id}`).relative().h(29).px(10).gap(7).rounded(7).items_center().flex_none().text_size(12.8)
        // Widths feed the drag geometry; a rename or status dot on this or an earlier tab can push the active one out.
        .on_size_change((size, cx) => {
          this.widths.set(c.id, size.width);
          if (i <= active) { this.scroll.scroll_to_item(active); cx.notify(); }
        })
        .border(1).border_color(lifted ? t.accent : c.active ? t.border : t.chrome)
        .bg(lifted ? t.raised : c.active ? t.raised : t.chrome).text_color(c.active || lifted ? t.foreground : t.muted)
        .left(offset)
        .when(Boolean(geo) && (!lifted || drag.phase === "settle"), el => el.transition("left", lifted ? { duration: SETTLE_MS, easing: "ease-out" } : SLIDE))
        .when(lifted, el => el.shadow_md().opacity(0.94).cursor_grabbing())
        .when(!drag, el => el.hover(s => s.bg(t.hover)).tooltip(label(c, lead)))
        .on_mouse_down("left", (e, cx) => {
          cx.stop_propagation();
          if (e.click_count === 2) {
            this.drag = null;
            if (term) openOverlay({mod:"tab-sort",kind:"dialog",width:440,props:{action:"rename",address:term.address}});
            else run("tab.rename", {id:c.id});
            return;
          }
          if (this.drag && this.drag.phase !== "drag") return;
          this.drag = { id: c.id, from: i, startX: e.position.x, x: e.position.x, moved: false, phase: "drag" };
        })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "menu", kind: "popup", width: 200, props: { tab: "tab", target: { id: c.id, space: space.id } } }); })
        .when(Boolean(program?.icon), el => el.child(program.tint ? svg(program.icon).size(14).text_color(t.muted) : image(program.icon).size(14)))
        .child(div().max_w(170).truncate().child(c.zoomed ? `${name} Z` : name))
        .when(c.status === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
        .when(c.status === "blocked" || c.status === "done", el => el.child(div().size(6).rounded(3).bg(t[c.status])))
        .when(c.active, el => el.child(div().id(`close-${c.id}`).text_color(t.dim).on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); run("tab.close", { id: c.id }); }).child(svg("mods/pane/close.svg").size(12))));
    };
    const root = layout(), sidebar = find(root, "sidebar"), w = window();
    // Old saved rails and a dragged-narrow sidebar can be smaller than the window buttons.
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(10, (root.traffic_lights[0] + 64) / settings().zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0))
      : 10;
    const panel = find(root, "panel"), body = find(root, "panel-body");
    const enabled = shared("workspace.panels") ?? ["files", "changes"];
    this.syncPanel(space, panel, body, enabled);
    const panelButton = (id, label, icon) => {
      const on = panel && !panel.hidden && body?.active === id;
      return h_flex().id(`panel-${id}`).h(26).px(8).gap(5).flex_none().items_center().rounded(6)
        .text_size(12).bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover)).on_mouse_down("left", stop)
        .on_click(() => {
          if (on) run("layout.hide", { id: "panel" });
          else { run("layout.select", { stack: "panel-body", child: id }); run("layout.show", { id: "panel" }); }
        }).child(svg(icon).size(14)).child(label);
    };
    return h_flex().id("tab-bar").size_full().min_w(0).px(10).pl(lightsPadding).gap(GAP).items_center().bg(t.chrome).border_b(1).border_color(t.border)
      // Follow a tab drag across the whole window, even over terminals.
      .on_window_mouse_move((e, cx) => {
        const d = this.drag;
        if (!d || d.phase !== "drag") return;
        // Released outside the window: no release event comes, cancel on the next move.
        if (e.pressed_button !== "left") { this.drag = null; cx.notify(); return; }
        d.x = e.position.x;
        if (!d.moved && Math.abs(d.x - d.startX) < 5 * (settings().zoom ?? 1)) return;
        d.moved = true;
        cx.notify();
      })
      .on_window_mouse_up("left", (_e, cx) => this.release(cx))
      .on_scroll_wheel(e => this.wheel(e))
      .child(h_flex().id("tab-scroll").flex_1().min_w(0).h_full().items_center().gap(3).overflow_x_scrollbar().track_scroll(this.scroll)
        .on_size_change((_size, cx) => { if (active >= 0) { this.scroll.scroll_to_item(active); cx.notify(); } })
        .children(shown.map(item)))
      .child(button("tab-new", "+", () => openOverlay({ mod: "new-menu", kind: "popup", width: 250, height: 512 })))
      .when(enabled.includes("files"), el => el.child(panelButton("files", "Files", "mods/files/file.svg")))
      .when(enabled.includes("changes"), el => el.child(panelButton("changes", "Changes", "mods/changes/changes.svg")))
      .when(w?.buttons, el => el.child(button("minimize", w.platform === "windows" ? svg("mods/herdr-name-tabs/win-min.svg").size(16) : "−", () => run("window.minimize")))
        .child(button("maximize", w.platform === "windows" ? svg(`mods/herdr-name-tabs/${w.maximized ? "win-restore" : "win-max"}.svg`).size(16) : "□", () => run("window.maximize")))
        .child(button("close-window", w.platform === "windows" ? svg("mods/herdr-name-tabs/win-close.svg").size(16) : svg("mods/pane/close.svg").size(13), () => run("window.close"))));
  }
}
