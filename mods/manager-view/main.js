// Agents in grouped or priority views; parents take their most urgent sub-agent's place.

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { initPicker, lastClaudeTurn, machineOf, panelAgents, renderPicker, roleOf, selectedRoles, startRoles, hiddenSets, isHidden, HIDDEN } from "./roles.js";
import { describeAgent } from "./agent-details.js";
import { PanelSearch } from "./panel-search.js";
import { listEnds } from "./list-ends.js";
import { isMac } from "./platform.js";
import { agents, terminals, panes, focused, spaces, run, theme, shared, setShared, setAgentOrder, openOverlay, closeOverlay, props, layout, settings, hc, checking, nextCommand } from "herdr";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

// To the rail (on macOS wide enough for the traffic lights), or back to the width it had.
function toggleSidebar() {
  const width = find(layout(), "sidebar")?.size?.px;
  if (!narrow()) setShared("sidebar.width", width);
  // Mods edited before the rail went by width still read the flag.
  setShared("sidebar.collapsed", !narrow());
  run("layout.resize", { id: "sidebar", px: narrow() ? (shared("sidebar.width") ?? 268) : isMac() ? 76 : 44 });
}

// Drops what an agent puts before its title: a status glyph or spinner and the separator
// after it ("✦  Working", "⠋ - Thinking"), and Codex's blinking "[ ! ] " / "[ . ] " mark.
// Stops at an opening bracket or quote, so a title that starts with one ("[web] login") keeps it,
// and at an emoji ("🔴 login", "❤️ deploy"), except for known status marks.
const clean = (s) => (s ?? "").replace(/^(?:\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "").trim();

function leadPanes(all) {
  const leads = new Map();
  for (const p of all) {
    if (!p.terminal) continue;
    const current = leads.get(p.tab);
    // First agent, else first focused terminal, else first terminal in the tab.
    if (!current || (!current.program?.agent && (p.program?.agent || (!current.focused && p.focused)))) leads.set(p.tab, p);
  }
  return leads;
}

function title(tab, l) {
  const prog = l?.program?.name;
  const live = clean(l?.title);
  // clean() would strip a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((l?.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== (l?.terminal ?? l?.address) && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== l?.program?.key;
  return (tab.name === prog || !tab.named) && telling ? live : tab.name;
}
const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
const STATUS = {blocked: "Pending", working: "Working", idle: "Idle", done: "Done", error: "Error"};
const DARK_STATUS = {blocked:"#FFBF69", working:"#86BFFF", done:"#7FD8A4", idle:"#C1ADEB", error:"#FF9797"};
const LIGHT_STATUS = {blocked:"#815000", working:"#14599A", done:"#17663C", idle:"#674891", error:"#A42F3C"};
function statusColor(theme, state) {
  const hex = (theme.chrome ?? "").replace("#", "");
  const channel = i => parseInt(hex.slice(i, i + 2), 16);
  const light = channel(0) * .299 + channel(2) * .587 + channel(4) * .114 > 150;
  return (light ? LIGHT_STATUS : DARK_STATUS)[state] ?? theme.muted;
}
// Pinned gets its own colour, gold: apart from every status colour (Working blue,
// Pending amber, Done green, Idle violet).
function pinColor(theme) {
  const hex = (theme.chrome ?? "").replace("#", "");
  const channel = i => parseInt(hex.slice(i, i + 2), 16);
  const light = channel(0) * .299 + channel(2) * .587 + channel(4) * .114 > 150;
  return light ? "#946200" : "#F2C14E";
}
// The tint and left bar a pinned row (strong) or its sub-agent row (soft) wears.
function pinMark(el, theme, strong) {
  const gold = pinColor(theme);
  return el.relative().bg(gold + (strong ? "17" : "0B"))
    .child(div().absolute().left(0).top(strong ? 7 : 6).w(strong ? 3 : 2).h(strong ? 16 : 14).rounded(2).bg(strong ? gold : gold + "90"));
}

// A sub-agent without a pane isn't in agents(): its raw word, error counting as
// blocked. It's never done: it reports to its parent, and the parent's done is the news.
// A kept sub-agent (one with a pane) is in agents() too: it keeps its own status, done included.
const kidStatus = (k, listed) => {
  if (listed.has(k.address)) return listed.get(k.address);
  const s = k.status;
  return s === "error" ? "blocked" : s === "done" ? "idle" : s;
};
const SORTS = [
  { id: "priority", label: "Priority", icon: "clock" },
  { id: "grouped", label: "Grouped by space", icon: "layers" },
];
const sortOf = () => SORTS.find((s) => s.id === shared("agents.sort")) ?? SORTS[0];
const SECTION = { 4: "Pending", 3: "Done", 2: "Working", 1: "Idle" };
const SECTION_STATUS = { 4: "blocked", 3: "done", 2: "working", 1: "idle" };

// The terminal address (`t7`, `mac/t3`) a row shows, unless the name already is it.
const shownId = (address, name) => address && address !== name ? address : null;

const idLabel = (theme, id, search) => div().text_size(10).text_color(theme.dim).child(search.label(id, theme));

function idTag(theme, address, name, search) {
  const id = shownId(address, name);
  return id ? idLabel(theme, id, search).flex_none() : null;
}

// Search text for a row: name and id, split by a newline the one-line query can't contain.
const searchText = (name, address) => {
  const id = shownId(address, name);
  return id ? name + "\n" + id : name;
};

function duration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

// The agent's icon from the app's program table: a one-color glyph or a picture.
function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

export default class Agents extends View {
  init(_props, cx) {
    if (props()?.sortMenu) return;
    if (!props()?.sidebar) return initPicker(this, cx);
    this.panelFocus = cx.focus_handle();
    this.navScroll = ScrollHandle.new();
    this.navRows = [];
    this.search = new PanelSearch(this);
    if (!checking()) cx.spawn(async ctx => {
      for (;;) {
        const command = await nextCommand();
        if (command === "navigate") {
          this.returnPane = focused()?.pane;
          openOverlay({mod:"pane-direction",kind:"dialog",width:280,props:{side:"left",source:"manager-view"}});
        } else if (command === "go-to-spaces") {
          // With the Spaces block hidden, the list lives in brand-bar's popup: open that.
          if (find(layout(), "spaces")?.hidden) {
            const z = settings().zoom ?? 1;
            openOverlay({ mod: "navigable-spaces", kind: "popup", at: { x: 8 * z, y: 48 * z }, width: 360, height: 480, props: { popup: true } });
          } else run("navigable-spaces.focus");
        } else if (command === "return") {
          const current = focused();
          const tabPanes = panes().filter(p => p.tab === current?.tab);
          const target = tabPanes.find(p => p.pane === this.returnPane)
            ?? tabPanes.find(p => p.focused) ?? tabPanes[0];
          if (target) run("pane.focus", {pane:target.pane});
          ctx.notify();
        } else if (command === "focus") {
          this.lastG = 0;
          this.panelFocus.focus();
          const shown = focused()?.agent;
          const initial = this.navRows.find(r => r.id === this.cursor)
            ?? this.navRows.find(r => r.address === shown) ?? this.navRows[0];
          if (initial) this.selectRow(initial);
          ctx.notify();
        }
      }
    });
    startRoles(this, cx, false);
    this.folded = new Set();
    this.detailCache = new Map();
    this.loadingDetails = new Set();
    this.detailRows = [];
    cx.timer.every(750, ctx => {
      if (this.loadingDetails.size) return;
      const next = this.detailRows.find(address => !this.detailCache.has(address));
      if (next) this.loadDetails(next, ctx);
    });
    cx.timer.every(5000, ctx => { if (this.hovered) this.loadDetails(this.hovered, ctx); });
    // Each agent's last state and when it changed (ms), kept across restarts.
    try { this.changed = JSON.parse(localStorage.getItem("changed") ?? "{}"); } catch { this.changed = {}; }
    if (!this.changed || typeof this.changed !== "object" || Array.isArray(this.changed)) this.changed = {};
    try { this.pendingPins = JSON.parse(localStorage.getItem("pins") ?? "[]"); } catch { this.pendingPins = []; }
    if (!Array.isArray(this.pendingPins)) this.pendingPins = [];
    if (!this.pendingPins.length) localStorage.removeItem("pins");
    this.migratingPins = new Set();
    cx.timer.every(30000, (cx) => cx.notify());
  }

  // Stamps agents whose state changed. Done and idle count as one: looking at a
  // finished agent turns done into idle, and looking isn't the agent doing anything.
  track(list, now) {
    let dirty = false;
    for (const a of list) {
      const s = a.status === "done" ? "idle" : a.status;
      if (this.changed[a.address]?.s === s) continue;
      this.changed[a.address] = { s, at: now };
      dirty = true;
    }
    if (!dirty) return;
    // Gone and old: the list alone is empty right after a start.
    const listed = new Set(list.map((a) => a.address));
    for (const [k, c] of Object.entries(this.changed)) if (!listed.has(k) && now - c.at > 30 * 86400000) delete this.changed[k];
    localStorage.setItem("changed", JSON.stringify(this.changed));
  }

  // Keep offline pins until their terminal returns, and keep each pending until
  // core echoes the label so a failed write doesn't erase the old pin.
  migratePins(all) {
    const listed = new Map(all.filter((t) => t.state === "live").map((t) => [t.address, t]));
    const pending = this.pendingPins.filter((address) => {
      const terminal = listed.get(address);
      if (!terminal) return true;
      if (terminal.labels?.["herdr.pinned"]) return false;
      if (!this.migratingPins.has(address)) {
        this.migratingPins.add(address);
        run("terminal.pin", { terminal: address, pinned: true });
      }
      return true;
    });
    if (pending.length === this.pendingPins.length) return;
    this.pendingPins = pending;
    if (pending.length) localStorage.setItem("pins", JSON.stringify(pending));
    else localStorage.removeItem("pins");
  }

  since(a) {
    return this.changed[a.address]?.at ?? 0;
  }

  rank(a) {
    return RANK[a.status] ?? 0;
  }

  sortMenu(t) {
    const on = sortOf().id;
    return v_flex()
      .w_full()
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .child(div().px(8).pt(4).pb(6).text_size(11).text_color(t.dim).child("Sort agents"))
      .children(SORTS.map((s) => h_flex()
        .id(`sort-${s.id}`)
        .h(31)
        .px(8)
        .gap(9)
        .rounded(7)
        .items_center()
        .text_color(t.foreground)
        .hover((el) => el.bg(t.hover))
        .on_click(() => {
          setShared("agents.sort", s.id);
          closeOverlay(props().overlay);
        })
        .child(svg(`mods/workspace-chrome/${s.icon}.svg`).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().child(s.label))
        .when(s.id === on, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(14).flex_none().text_color(t.foreground)))));
  }

  openTerminal(address) {
    const allPanes = panes();
    const existing = allPanes.find(p => p.terminal === address);
    if (existing) return run("pane.focus", {pane:existing.pane});
    const machine = machineOf(address) || null;
    const homes = spaces().filter(s => (s.machine ?? null) === machine);
    const parent = terminals().find(t => t.address === address)?.parent;
    const parentTab = parent && allPanes.find(p => p.terminal === parent)?.tab;
    const space = homes.find(s => s.active) ?? homes.find(s => s.tabs.some(tab => tab.id === parentTab)) ?? homes[0];
    if (!space) return run("terminal.show", {terminal:address});
    if (!space.active) run("space.select", {id:space.id});
    run("terminal.keep", {terminal:address, place:"tab"});
  }

  // Live sub-agents of `addr`, depth first, each with the tree lines in front of it.
  tree(all, addr, lead = []) {
    const kids = all.filter((k) => k.parent === addr && k.state === "live");
    return kids.flatMap((k, i) => {
      const last = i === kids.length - 1;
      return [
        { t: k, lines: [...lead, last ? "└" : "├"] },
        ...this.tree(all, k.address, [...lead, last ? "" : "│"]),
      ];
    });
  }

  loadDetails(address, cx) {
    if (this.loadingDetails.has(address)) return;
    this.loadingDetails.add(address);
    cx.spawn(async ctx => {
      try {
        const [info, screen] = await Promise.all([hc(["get",address,"--json"]), hc(["read",address,"--json"])]);
        const term = info.code === 0 ? JSON.parse(info.stdout) : {};
        const visible = screen.code === 0 ? JSON.parse(screen.stdout).text : "";
        this.detailCache.set(address, describeAgent(term, visible ?? "", await lastClaudeTurn(term)));
      } catch {
        this.detailCache.set(address, null);
      } finally {
        this.loadingDetails.delete(address);
        // The open card reads fresh details from shared state; no reopen, no flicker.
        const info = this.detailCache.get(address);
        const prev = shared("agent-hover-card.info");
        if (this.hovered === address && info && JSON.stringify(prev?.info) !== JSON.stringify(info)) {
          setShared("agent-hover-card.info", {address, info});
        }
        ctx.notify();
      }
    });
  }

  // The card sits just right of the hovered row so it never covers the list.
  showHoverCard(address, cx) {
    const term = terminals().find(item => item.address === address);
    const ctx = this.hoverContext?.get(address);
    if (!term || !ctx?.bounds || this.hovered !== address) return;
    if (this.cardOpenFor(address)) return;
    if (this.hoverCard) closeOverlay(this.hoverCard);
    const info = this.detailCache.get(address) ?? describeAgent(term);
    const b = ctx.bounds;
    if (shared("agent-hover-card.info")?.address !== address) setShared("agent-hover-card.info", {address, info});
    this.hoverCardAddress = address;
    this.hoverCard = openOverlay({
      mod: "agent-hover-card",
      kind: "popup",
      frame: "none",
      width: 340,
      at: { x: Math.round(b.x + b.width + 8), y: Math.max(8, Math.round(b.y - 6)) },
      props: {
        address,
        name: this.displayName(term),
        previousName: ctx.previousName,
        title: ctx.title,
        program: term.program?.name,
        state: ctx.state ?? term.status,
        info,
      },
    });
    if (cx) cx.notify();
  }

  // The card clears "agent-hover-card.open" when it closes itself (pointer left, Esc, click away).
  cardOpenFor(address) {
    return Boolean(this.hoverCard) && this.hoverCardAddress === address && shared("agent-hover-card.open") === this.hoverCard;
  }

  hideHoverCard(address, cx) {
    const card = this.hoverCard;
    if (!card || this.hoverCardAddress !== address) return;
    cx.timer.after(180, () => {
      if (shared("agent-hover-card.inside") === address || this.hovered === address) return;
      closeOverlay(card);
      if (this.hoverCard === card) {
        this.hoverCard = null;
        this.hoverCardAddress = null;
      }
    });
  }

  hoverDetails(el, term, state, previousName) {
    const address = term.address;
    this.hoverContext ??= new Map();
    const ctx = this.hoverContext.get(address) ?? {};
    Object.assign(ctx, {state, previousName, title: clean(term.report?.title || term.title)});
    this.hoverContext.set(address, ctx);
    return el.on_mouse_move((e, cx) => {
      if (e.bounds) ctx.bounds = e.bounds;
      if (this.hovered === address && !this.cardOpenFor(address)) this.showHoverCard(address, cx);
    }).on_mouse_down("right", (_e, cx) => cx.stop_propagation()).on_mouse_up("right", (_e, cx) => {
      cx.stop_propagation();
      if (this.hoverCard) closeOverlay(this.hoverCard);
      this.hoverCard = null;
      this.hoverCardAddress = null;
      openOverlay({mod:"tab-sort", kind:"popup", width:235, props:{action:"menu", address}});
    }).on_hover((on, cx) => {
      if (on) {
        this.hovered = address;
        this.showHoverCard(address, cx);
        this.loadDetails(address, cx);
      } else if (this.hovered === address) this.hovered = null;
      if (!on) this.hideHoverCard(address, cx);
      cx.notify();
    });
  }

  subRow(t, s, shown, pinned = false) {
    const k = s.t;
    const st = kidStatus(k, this.listed);
    const pic = icon(k.program, 14, t.foreground);
    const on = k.address === shown;
    const name = this.displayName(k);
    const tag = idTag(t, k.address, name, this.search);
    return this.hoverDetails(h_flex().id(`sub-${k.address}`), k, st, k.name || k.template || k.program?.name)
      .pl(39)
      .pr(8)
      .rounded(8)
      .h(26)
      .flex_none()
      .gap(0)
      .items_center()
      .text_size(12.5)
      .when(pinned, (el) => pinMark(el, t, false))
      .when(on, (el) => el.bg(t.raised))
      .hover((s) => s.bg(t.hover))
      .on_click(() => this.openTerminal(k.address))
      .children(s.lines.map(l => div().self_start().mt(-4).w(9).h(17).mr(4).flex_none()
        .when(Boolean(l), el => el.border_l(1.5).border_color(t.input))
        .when(l === "└" || l === "├", el => el.border_b(1.5).rounded_bl(6))))
      .when(Boolean(pic), el => el.child(div().mr(8).child(pic)))
      .child(div().flex_1().truncate().text_color(statusColor(t, st)).child(this.search.label(name, t)))
      .when(Boolean(tag), el => el.child(tag.mx(6)))
      .child(this.status(t, { status: st }));
  }

  displayName(term) {
    return term.labels?.["herdr.display-name"] || term.labels?.["herdr.agent-name"] || this.paneNames.get(term.address) || term.name || term.address;
  }

  selectRow(row) {
    this.cursor = row.id;
    this.navScroll.scroll_to_item(this.navRows.indexOf(row));
  }

  navRow(el, t, row) {
    this.navRows.push(row);
    if (!this.cursor) this.cursor = row.id;
    return el.when(row.id === this.cursor && (this.panelFocus.is_focused() || this.search.editing),
      item => item.bg(t.selected).border_1().border_color(t.accent));
  }

  navigate(e, cx) {
    if (!this.search.editing && this.panelFocus.is_focused() && listEnds(this, e, cx, last => {
      const agents = this.navRows.filter(row => row.address);
      const rows = agents.length ? agents : this.navRows;
      const row = rows[last ? rows.length - 1 : 0];
      if (row) this.selectRow(row);
    })) return;
    if (this.search.key(e, cx)) return;
    if (e.modifiers.control || e.modifiers.alt || e.modifiers.platform || e.modifiers.shift) return;
    const rows = this.navRows, i = Math.max(0, rows.findIndex(r => r.id === this.cursor));
    const row = rows[i], key = e.key;
    if (!row || !["j","k","h","l","enter"].includes(key)) return;
    cx.stop_propagation();
    if (key === "j" || key === "k") {
      this.selectRow(rows[Math.min(rows.length-1, Math.max(0, i + (key === "j" ? 1 : -1)))]);
    } else if (key === "h") {
      if (row.branch && !this.folded.has(row.id)) this.folded.add(row.id);
      else {
        const parent = rows.find(r => r.id === row.parent);
        if (parent) this.selectRow(parent);
      }
    } else if (row.branch && this.folded.has(row.id)) {
      this.folded.delete(row.id);
    } else if (row.address) {
      this.openTerminal(row.address);
    } else if (rows[i+1]?.parent === row.id) {
      this.selectRow(rows[i+1]);
    }
    cx.notify();
  }

  status(t, a, compact = false) {
    const color = statusColor(t, a.status);
    // Plain programs (a service, a shell) report no status: show nothing rather than "Unknown".
    if (!compact && !STATUS[a.status]) return div().flex_none();
    if (!compact) return div().flex_none().relative().overflow_hidden().px(6).h(18).rounded(5).bg(color + "20")
      .text_size(10.5).font_semibold().text_color(color).flex().items_center().child(STATUS[a.status] ?? "Unknown")
      // Working: a breathing border and a soft sweep, both native loops (no timers, stop when hidden).
      .when(a.status === "working", el => el
        .child(div().absolute().inset_0().rounded(5).border_1().border_color(color)
          .loop("opacity", { from: 0.25, to: 1, period: 1400 }))
        .child(div().absolute().top(0).h(18).w(14).bg(color + "33")
          .loop("left", { from: -14, to: 56, period: 2200 })));
    if (a.status === "working") return svg("mods/workspace-chrome/spinner.svg").size(12).mx(1).flex_none().text_color(color).spin(900);
    if (a.status === "blocked") return div().size(14).flex_none().rounded(4).bg(color + "26").text_size(10.5).font_bold().text_color(color).flex().items_center().justify_center().child("!");
    // Idle: a ring; done: a dot.
    if (a.status === "idle") return div().size(7).mx(3).flex_none().rounded(4).border(1.5).border_color(color);
    return div().size(7).mx(3).flex_none().rounded(4).bg(a.status === "done" ? color : t.dim + "00");
  }

  render(cx) {
    const t = theme();
    if (props()?.sortMenu) return this.sortMenu(t);
    if (!props()?.sidebar) return renderPicker(this);
    const collapsed = narrow();
    const sort = sortOf();
    const attached = agents();
    this.listed = new Map(attached.map((a) => [a.address, a.status]));
    const inventory = terminals();
    let list = panelAgents(inventory, attached);
    // Hidden with the Spaces list's eyes: pinned ones too, and their sub-agents with them.
    const hiddenBy = hiddenSets();
    const hiddenCount = list.filter(a => isHidden(a, hiddenBy)).length;
    list = list.filter(a => !isHidden(a, hiddenBy));
    const terminalByAddress = new Map(inventory.map(term => [term.address,term]));
    for (const address of this.detailCache.keys()) if (!terminalByAddress.has(address)) this.detailCache.delete(address);
    this.migratePins(inventory);
    const roles = selectedRoles();
    const all = roles.length ? inventory.filter(a => roles.includes(roleOf(a, this.records))) : inventory;
    if (roles.length) {
      const visible = new Set(all.map(a => a.address));
      list = list.filter(a => visible.has(a.address));
    }
    const shown = focused()?.agent;
    const now = Date.now();
    this.track(list, now);
    // A kept sub-agent (one with a pane) is in agents() too: where a tree shows
    // it, it gets no row of its own, unless it's pinned.
    const nested = new Set(collapsed ? [] : list.flatMap((a) => this.tree(all, a.address).map((s) => s.t.address)));
    list = list.filter((a) => a.pinned || !nested.has(a.address));
    const tabCounts = new Map();
    for (const a of list) tabCounts.set(a.tab, (tabCounts.get(a.tab) ?? 0) + 1);
    const byPriority = sort.id === "priority";
    // A helper's done is its own row's news: it doesn't pull a working parent out of Working.
    const kidRank = (k) => { const s = kidStatus(k, this.listed); return RANK[s === "done" ? "idle" : s] ?? 0; };
    const urgency = new Map(list.map((a) => [a.address, Math.max(this.rank(a), ...this.tree(all, a.address).map((s) => kidRank(s.t)))]));
    const rankOf = (a) => urgency.get(a.address);
    if (byPriority) list = [...list].sort((x, y) => rankOf(y) - rankOf(x) || this.since(y) - this.since(x) || y.seq - x.seq);
    const pinned = list.filter((a) => a.pinned);
    const rest = list.filter((a) => !a.pinned);
    list = [...pinned, ...rest];
    setAgentOrder(list.map((a) => a.address));

    this.navRows = [];
    const withKids = (a, i, group) => {
      const subs = collapsed ? [] : this.tree(all, a.address);
      const r = this.navRow(row(a, i, subs), t, {id:a.address, address:a.address, parent:group, branch:subs.length > 0,
        text:searchText(this.displayName(terminalByAddress.get(a.address) ?? a), a.address)});
      if (this.folded.has(a.address)) return [r];
      return [r, ...subs.map(s => this.navRow(this.subRow(t, s, shown, Boolean(a.pinned)), t,
        {id:"sub-"+a.address+"-"+s.t.address,address:s.t.address,parent:a.address,text:searchText(this.displayName(s.t), s.t.address)}))];
    };

    // The fold chevron; folded, the count too, colored by the most urgent one.
    const fold = (a, subs) => {
      const sts = subs.map((s) => kidStatus(s.t, this.listed));
      const top = sts.reduce((m, s) => ((RANK[s] ?? 0) > (RANK[m] ?? 0) ? s : m), null);
      const open = !this.folded.has(a.address);
      return div()
        .id(`fold-${a.address}`)
        .h(18)
        .px(3)
        .gap(3)
        .flex()
        .items_center()
        .rounded(4)
        .text_size(11)
        .text_color(open ? t.dim : (t[top] ?? t.dim))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => {
          cx.stop_propagation();
          open ? this.folded.add(a.address) : this.folded.delete(a.address);
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none())
        .when(!open, (el) => el.child(String(subs.length)));
    };

    // A row reads "space \u00b7 detail": the detail is a tab someone named or the
    // agent's own title, never an automatic tab number unless two rows would
    // otherwise read the same.
    // Read the pane snapshot once: every host read copies the whole list into JS.
    const allPanes = panes();
    this.paneNames = new Map(allPanes.map(p => [p.terminal,p.name]));
    const leads = leadPanes(allPanes);
    const tabs = new Map(spaces().flatMap(s => s.tabs).map(tab => [tab.id, tab]));
    const labels = new Map(list.map(a => {
      const tab = tabs.get(a.tab);
      const many = tabCounts.get(a.tab) > 1;
      return [a.address, tab ? title(many ? { ...tab, named: false } : tab, many ? a : leads.get(a.tab)) : (a.title || a.program?.name || "")];
    }));
    const label = (a) => labels.get(a.address);
    const detail = new Map(list.map(a => [a.address, /^\d+$/.test(label(a)) ? null : label(a)]));
    const seen = {};
    for (const a of list) { const k = `${a.space_name}\u0000${detail.get(a.address) ?? ""}`; seen[k] = (seen[k] ?? 0) + 1; }
    for (const a of list) {
      if (detail.get(a.address) == null && seen[`${a.space_name}\u0000`] > 1) detail.set(a.address, label(a));
    }

    const row = (a, i, subs = []) => {
      const pic = icon(a.program, 16, t.foreground);
      const more = detail.get(a.address);
      const term = terminalByAddress.get(a.address) ?? a;
      const name = this.displayName(term);
      const previousName = a.space_name ? [a.space_name, more].filter(Boolean).join(" · ") : label(a);
      const open = () => this.openTerminal(a.address);
      if (collapsed) {
        const id = shownId(a.address, name);
        const idMatch = id && this.search.pattern?.test(id);
        return this.hoverDetails(h_flex().id(`ag-${a.address}`), term, a.status, previousName)
          .h(26)
          .mx(6)
          .px(2)
          .rounded(6)
          .flex_none()
          .items_center()
          .gap(4)
          .when(a.focused, (el) => el.bg(t.selected))
          .hover((s) => s.bg(t.hover))
          .on_click(open)
          .child(idMatch
            ? idLabel(t, id, this.search).flex_1().min_w(0).truncate()
            : div().flex_1().min_w(0).truncate().text_color(statusColor(t,a.status)).child(this.search.label(name, t)))
          .child(h_flex().w(14).flex_none().items_center().justify_center().child(this.status(t, a, true)));
      }
      const when = this.since(a);
      const tag = idTag(t, a.address, name, this.search);
      const isPinned = a.pinned;
      const pin = div()
        .id(`pin-${a.address}`)
        .flex_none()
        .p(2)
        .rounded(4)
        .text_color(t.dim)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip(isPinned ? "Unpin" : "Pin to the top")
        .on_click((_e, cx) => {
          cx.stop_propagation();
          run("terminal.pin", { terminal: a.address, pinned: !isPinned });
          // The row moves away from under the pointer, and no hover-out comes.
          this.hovered = null;
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/${isPinned ? "pin-off" : "pin"}.svg`).size(13));
      return this.hoverDetails(h_flex().id(`ag-${a.address}`), term, a.status, previousName)
        .px(8)
        .h(30)
        .flex_none()
        .rounded(8)
        .items_center()
        .gap(9)
        .when(isPinned, (el) => pinMark(el, t, true))
        .when(a.focused, (el) => el.bg(t.selected))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click(open)
        .when(Boolean(pic), el => el.child(div().id(`agent-fold-${a.address}`)
          .when(subs.length > 0, el => el.on_click((_e, cx) => {
            cx.stop_propagation();
            this.folded.has(a.address) ? this.folded.delete(a.address) : this.folded.add(a.address);
            cx.notify();
          })).child(pic)))
        .child(div().flex_1().min_w(0).truncate().text_color(statusColor(t,a.status)).child(this.search.label(name, t)))
        .when(Boolean(tag), el => el.child(tag))
        .when(subs.length > 0, el => el.child(fold(a, subs)))
        .when(this.hovered === a.address, el => el.child(pin))
        .when(this.hovered !== a.address && Boolean(when), el => el.child(div().flex_none().text_size(11).text_color(t.dim).child(duration(now - when))))
        .child(this.status(t, a));
    };

    // Groups in list order: spaces (grouped) or priority sections. Agents of a
    // space are next to each other in agents(), so neighbours make a group.
    const groups = pinned.length ? [{ id: "pinned", label: "Pinned", status: null, members: pinned }] : [];
    for (const a of rest) {
      const r = rankOf(a) || RANK.idle;
      const id = byPriority ? `sec-${r}` : `sp-${a.space}`;
      if (groups.at(-1)?.id === id) groups.at(-1).members.push(a);
      else groups.push({ id, label: byPriority ? SECTION[r] : a.space_name || "未加入工作區", status: byPriority ? SECTION_STATUS[r] : null, members: [a] });
    }

    // A group's header; it folds the group. Folded, it says how many and the most urgent state.
    const header = (g) => {
      const open = !this.folded.has(g.id);
      const top = g.members.reduce((m, a) => ((RANK[a.status] ?? 0) > (RANK[m] ?? 0) ? a.status : m), null);
      return h_flex()
        .id(g.id)
        .px(8)
        .pt(8)
        .h(30)
        .flex_none()
        .gap(6)
        .items_center()
        .text_size(11)
        .font_medium()
        .cursor_pointer()
        .hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => {
          open ? this.folded.add(g.id) : this.folded.delete(g.id);
          cx.notify();
        })
        .when(g.id === "pinned", (el) => el.child(svg("mods/workspace-chrome/pin.svg").size(12).flex_none().text_color(pinColor(t))))
        .child(div().truncate().when(g.id === "pinned", el => el.font_semibold())
          .text_color(g.id === "pinned" ? pinColor(t) : g.status ? statusColor(t,g.status) : t.dim).child(this.search.label(g.label, t)))
        .when(byPriority || !open || g.id === "pinned", (el) => el.child(div().text_color(g.id === "pinned" ? pinColor(t) + "AA" : t.dim).child(String(g.members.length))))
        .child(div().flex_1().when(g.id === "pinned" && open, el => el.h(1).mx(4).bg(pinColor(t) + "40")))
        .when(!open, (el) => el
          .when(!byPriority && top && top !== "idle", (el) => el.child(this.status(t, { status: top }, true)))
          .child(svg("mods/workspace-chrome/chevron-right.svg").size(11).flex_none().text_color(t.dim)));
    };
    const rows = collapsed
      ? list.flatMap((a,i) => withKids(a,i,null))
      : groups.flatMap(g => [this.navRow(header(g), t, {id:g.id,branch:true,text:g.label}),
        ...(this.folded.has(g.id) ? [] : g.members.flatMap((a,i) => withKids(a,i,g.id)))]);
    if (!this.navRows.some(r => r.id === this.cursor)) this.cursor = this.navRows[0]?.id;
    this.detailRows = list.flatMap(a => [a.address, ...(collapsed || this.folded.has(a.address)
      ? [] : this.tree(all, a.address).map(s => s.t.address))]);

    return v_flex()
      .id("agent-panel").track_focus(this.panelFocus).focus(s => s.border_1().border_color(t.accent))
      .on_key_down((e,cx) => this.navigate(e,cx))
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .text_size(13)
      .when(!collapsed, (el) =>
        el.child(
          h_flex()
            .px(16)
            .h(41)
            .pt(14)
            .pb(5)
            .flex_none()
            .items_center()
            .justify_between()
            .child(div().id("manager-view-filter").text_size(11.5).font_medium().text_color(t.dim)
              .cursor_pointer().hover(s => s.text_color(t.foreground)).tooltip("Manager View · 篩選角色")
              .on_click(() => run("mod.open", {name:"manager-view"}))
              .child(roles.length ? "Agents · " + roles.map(r => r === "(unassigned)" ? "未設定" : r).join(", ") : "Agents ▾"))
            .child(
              div()
                .id("ag-sort")
                .text_size(11)
                .text_color(t.dim)
                .hover((s) => s.text_color(t.foreground))
                .on_click(() => openOverlay({ mod: "manager-view", kind: "popup", width: 200, height: 140, props: { sortMenu: true } }))
                .tooltip(`Sort agents: ${sort.label}`)
                .child(svg(`mods/workspace-chrome/${sort.icon}.svg`).size(14)),
            ),
        ),
      )
      .when(Boolean(this.search.editing || this.search.message), el => el.child(this.search.bar(t)))
      .when(list.length === 0 && !collapsed, (el) =>
        el.child(div().px(12).text_size(12).text_color(t.dim).child(roles.length ? "沒有符合所選角色的 agent。" : hiddenCount ? "其他 agent 都已隱藏。" : "目前沒有 agent 回報狀態。")),
      )
      .child(v_flex().id("ag-list").flex_1().min_h(0).px(collapsed ? 0 : 8).overflow_y_scrollbar().track_scroll(this.navScroll).mode("always").children(rows))
      // Hidden agents are easy to forget: say so, and offer them back.
      .when(hiddenCount > 0 && !collapsed, el => el.child(h_flex().id("ag-hidden").h(28).flex_none().mx(8).mb(4).px(8).gap(7).items_center().rounded(7)
        .text_size(11.5).text_color(t.dim).cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground))
        .tooltip("在 Spaces 清單用眼睛開關個別機器或 space")
        .on_click((_e, cx) => { setShared(HIDDEN, null); cx.notify(); })
        .child(svg("mods/navigable-spaces/eye-off.svg").size(13).flex_none())
        .child(div().flex_1().child(`已隱藏 ${hiddenCount} 個 agent`))
        .child(div().flex_none().text_color(t.muted).child("全部顯示"))))
      .when(hiddenCount > 0 && collapsed, el => el.child(h_flex().id("ag-hidden-rail").h(24).flex_none().justify_center().items_center()
        .text_color(t.dim).tooltip(`已隱藏 ${hiddenCount} 個 agent`).child(svg("mods/navigable-spaces/eye-off.svg").size(12))))
      .when(collapsed, (el) =>
        el.child(
          h_flex()
            .h(28)
            .items_center()
            .justify_center()
            .child(
              div()
                .id("collapse")
                .text_size(13)
                .text_color(t.dim)
                .hover((s) => s.text_color(t.foreground))
                .on_click(toggleSidebar)
                .child("»"),
            ),
        ),
      );
  }
}
