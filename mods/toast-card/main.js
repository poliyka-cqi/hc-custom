// Notifications as cards: a color per status, the agent's latest reply (three lines
// at most), and a border counting down 5 s. Hovering a card holds it; leaving starts the
// 5 s again. An agent that needs you stays until closed with its ✕ (or a click). Chosen by the layout's root "toast": "toast-card".
//
// Herdr's own toast is 70 px tall and closes on Herdr's clock, so this mod only uses it
// to hear about a notification: that toast adds the card to a shared list and closes at
// once. The cards are drawn by one copy of this mod opened as a frameless window in the
// bottom-right corner (props.stack), sized to the cards it holds; whenever their number
// changes the window is opened again at its new size, and that copy picks the cards up
// from the shared list. Motion is worked out from the clock on every frame: the cards'
// times live in the list, so a reopened window carries on where the last one was.
import { Background, PathBuilder, View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { agents, appHome, checking, closeOverlay, exec, hc, openOverlay, props, readTextFile, run, setShared, shared, terminals, theme } from "herdr";
import { pythonCommand } from "./platform.js";

const SHOW = 5000;
const CARDS = "toast-card.cards";   // [{ id, title, body, level, action, tone, born, countFrom, hovered, leaveAt, preview }]
const STACK = "toast-card.stack";   // { overlay, beat }: the window drawing them, and when it last ticked
const WIDTH = 380, HEIGHT = 104, GAP = 8, RIGHT = 14, BOTTOM = 36, MAX = 5; // BOTTOM clears the status bar
// Room around the cards for their shadows (and above-left for a close button riding a
// top-left corner): the window clips anything past its edge.
const PAD = 18;
const LINES = 3, TEXT = 12.5;
const ENTER = 280, LEAVE = 200, SLIDE = 36;
// About 60 frames a second while something moves: the countdown runs ~960 px of border
// in 5 s, so 30 would step 6 px at a time. The timer counts from the end of each tick and
// Windows rounds it to its ~15.6 ms clock: asking for 16 ms gives ~35 fps, 8 ms gives 60.
const FRAME = 8, BEAT = 400;
const LATE = 2500; // the second read of an agent's latest words
const RADIUS = 12, RING = 3; // the card's corners, and the countdown's stroke around them
const easeOut = x => 1 - Math.pow(1 - x, 3);

// Each status its own color and word. The agent states use the Agents sidebar's colors
// (manager-view's DARK_STATUS / LIGHT_STATUS: Pending amber, Working blue, Done green,
// Idle violet, Error red); "warning" and "info" never appear there, so they take a cyan
// and a neutral slate apart from all five.
const DARK = { blocked: "#FFBF69", working: "#86BFFF", done: "#7FD8A4", idle: "#C1ADEB", error: "#FF9797", warning: "#7DD3DC", info: "#AEB7C4" };
const LIGHT = { blocked: "#815000", working: "#14599A", done: "#17663C", idle: "#674891", error: "#A42F3C", warning: "#0E6B74", info: "#4B5563" };
const TONES = {
  done: { color: "done", glyph: "✓", word: "完成" },
  blocked: { color: "blocked", glyph: "!", word: "需要你" },
  working: { color: "working", glyph: "•", word: "進行中" },
  idle: { color: "idle", glyph: "–", word: "閒置" },
  success: { color: "done", glyph: "✓", word: "成功" },
  error: { color: "error", glyph: "✕", word: "錯誤" },
  warning: { color: "warning", glyph: "!", word: "注意" },
  info: { color: "info", glyph: "i", word: "通知" },
};
// The same light-or-dark test the sidebar makes, on the theme's chrome.
function toneColor(t, tone) {
  const hex = (t.chrome ?? "").replace("#", "");
  const channel = i => parseInt(hex.slice(i, i + 2), 16);
  const light = channel(0) * .299 + channel(2) * .587 + channel(4) * .114 > 150;
  return (light ? LIGHT : DARK)[tone.color] ?? t.muted;
}
const machineOf = address => address.includes("/") ? address.slice(0, address.indexOf("/")) : "";
const cards = () => shared(CARDS) ?? [];
const viewport = () => { try { return globalThis.window.viewport_size(); } catch { return null; } };

// "#rgb" / "#rrggbb" / "#rrggbbaa" with a new alpha; null for anything else.
function tint(color, alpha) {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})([0-9a-f]{2})?$/i.exec(color ?? "");
  if (!m) return null;
  const rgb = m[1].length === 3 ? m[1].replace(/./g, c => c + c) : m[1];
  return "#" + rgb + alpha;
}

// `base` with `share` (0..1) of `over` mixed in, as one opaque color: a tinted card
// background with no square layer poking past its rounded corners. Null if unparseable.
function mix(base, over, share) {
  const rgb = c => { const m = /^#([0-9a-f]{6})/i.exec(tint(c, "") ?? ""); return m ? [0, 2, 4].map(i => parseInt(m[1].slice(i, i + 2), 16)) : null; };
  const a = rgb(base), b = rgb(over);
  if (!a || !b) return null;
  return "#" + a.map((v, i) => Math.round(v + (b[i] - v) * share).toString(16).padStart(2, "0")).join("");
}

// The card's outline, clockwise from the top-right corner: straight edges and
// true arcs, the stroke's centre RING/2 inside the edge so its outer side follows the
// card's RADIUS corners exactly.
function outline(width, height) {
  const inset = RING / 2, r = RADIUS - inset;
  const x0 = inset, y0 = inset, x1 = width - inset, y1 = height - inset;
  const segments = [];
  // Start halfway round the top-right corner, at its apex.
  let at = [x1 - r + r * Math.cos(-Math.PI / 4), y0 + r + r * Math.sin(-Math.PI / 4)];
  const line = to => { segments.push({ from: at, to, length: Math.hypot(to[0] - at[0], to[1] - at[1]) }); at = to; };
  // A turn of `sweep` radians about (cx, cy) starting at angle `from` (y points down,
  // so increasing angles run clockwise).
  const arc = (cx, cy, from, sweep = Math.PI / 2) => {
    const to = [cx + r * Math.cos(from + sweep), cy + r * Math.sin(from + sweep)];
    segments.push({ from: at, to, center: [cx, cy], start: from, sweep, length: r * sweep });
    at = to;
  };
  arc(x1 - r, y0 + r, -Math.PI / 4, Math.PI / 4);
  line([x1, y1 - r]); arc(x1 - r, y1 - r, 0);
  line([x0 + r, y1]); arc(x0 + r, y1 - r, Math.PI / 2);
  line([x0, y0 + r]); arc(x0 + r, y0 + r, Math.PI);
  line([x1 - r, y0]); arc(x1 - r, y0 + r, -Math.PI / 2, Math.PI / 4);
  return { segments, r, total: segments.reduce((sum, s) => sum + s.length, 0) };
}
const OUTLINE = outline(WIDTH, HEIGHT);

// The last `share` (0..1) of the outline: what is left of the countdown, its start
// eaten away clockwise like a clock hand. Null when nothing is left.
function ring(share) {
  if (share <= 0.002) return null;
  const { segments, r, total } = OUTLINE;
  let skip = total * (1 - share), i = 0;
  while (i < segments.length - 1 && skip >= segments[i].length) skip -= segments[i++].length;
  const s = segments[i], k = Math.min(1, skip / (s.length || 1));
  const start = s.center
    ? [s.center[0] + r * Math.cos(s.start + k * s.sweep), s.center[1] + r * Math.sin(s.start + k * s.sweep)]
    : [s.from[0] + (s.to[0] - s.from[0]) * k, s.from[1] + (s.to[1] - s.from[1]) * k];
  const path = PathBuilder.stroke(RING).move_to(start[0], start[1]);
  for (; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.center) path.arc_to(r, r, 0, false, true, seg.to[0], seg.to[1]);
    else path.line_to(seg.to[0], seg.to[1]);
  }
  return path.build();
}
// A rounded rectangle as a filled path.
function roundRect(x, y, w, h, r) {
  return PathBuilder.fill().move_to(x + r, y).line_to(x + w - r, y).arc_to(r, r, 0, false, true, x + w, y + r)
    .line_to(x + w, y + h - r).arc_to(r, r, 0, false, true, x + w - r, y + h)
    .line_to(x + r, y + h).arc_to(r, r, 0, false, true, x, y + h - r)
    .line_to(x, y + r).arc_to(r, r, 0, false, true, x + r, y).close().build();
}

// A soft blue glow round a card, drawn in a box PAD larger on every side: rings of faint
// light blue (the sidebar's Working blue), each a little wider and barely shifted down,
// and a tighter ring hugging the edge. gpui's own shadows are black and too faint on a
// dark theme to read.
const GLOW = "#86BFFF";
const SHADOW = (() => {
  const layers = [];
  for (let i = 0; i < 6; i++) {
    const spread = 2 + i * 2.6;
    layers.push({ path: roundRect(PAD - spread, PAD - spread + 3, WIDTH + spread * 2, HEIGHT + spread * 2 - 2, RADIUS + spread), alpha: "05" });
  }
  layers.push({ path: roundRect(PAD - 1, PAD + 1, WIDTH + 2, HEIGHT + 2, RADIUS + 1), alpha: "10" });
  return layers;
})();
// The card's face inside its 1 px border, for a top-to-bottom shading, and a highlight
// along the straight part of its top edge, as light catching a raised edge (not round
// the corners, where it would show once the countdown has passed them).
const FACE = roundRect(1, 1, WIDTH - 2, HEIGHT - 2, RADIUS - 1);
const HIGHLIGHT = PathBuilder.stroke(1).move_to(RADIUS, 1.5).line_to(WIDTH - RADIUS, 1.5).build();

// Markdown and line breaks flattened into one run of text.
function flatten(text) {
  return String(text ?? "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`#>]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

// The text split into at most `count` lines where each runs out of room. The last line
// truncates natively (…), so only the breaks before it are estimated (CJK about 1 em,
// Latin about 0.6 em in the monospaced UI font).
function wrapLines(text, width, size, count) {
  const lines = [];
  let chars = Array.from(text);
  while (chars.length && lines.length < count - 1) {
    let used = 0, i = 0;
    for (; i < chars.length; i++) {
      const w = chars[i].codePointAt(0) > 0x2e7f ? size : size * 0.62;
      if (used + w > width) break;
      used += w;
    }
    if (i >= chars.length) break;
    const space = chars.lastIndexOf(" ", i);
    if (space > 0 && space > i - 14) i = space;
    lines.push(chars.slice(0, i).join("").trimEnd());
    chars = Array.from(chars.slice(i).join("").trimStart());
  }
  if (chars.length) lines.push(chars.join(""));
  return lines;
}

let helperSource;
async function lastMessage(address) {
  const term = terminals().find(t => t.address === address);
  if (!term) return null;
  const kind = String(term.status?.app ?? term.report?.app ?? term.program?.key ?? "").toLowerCase();
  const app = kind.includes("claude") ? "claude" : kind.includes("codex") ? "codex" : null;
  if (!app) return null;
  const argv = [...(term.foreground?.argv ?? []), ...(term.argv ?? [])];
  const inline = argv.join(" ").match(/(?:^|\s)(?:resume|--resume|--session-id|--conversation-id)[\s=]+([\w-]{8,150})(?=\s|$)/);
  const sid = term.labels?.session_id ?? inline?.[1] ?? null;
  let pids = [term.foreground?.pid, term.pid].filter(Number.isInteger);
  if (app === "claude" && pids.length < 2) {
    const reply = await hc(["get", address, "--json"]);
    if (reply.code === 0) {
      const full = JSON.parse(reply.stdout);
      pids = [full.foreground?.pid, full.pid].filter(Number.isInteger);
    }
  }
  helperSource ??= await readTextFile(appHome() + "/mods/toast-card/last_message.py");
  if (!helperSource) return null;
  const machine = machineOf(address);
  const result = await exec(pythonCommand(machine || null), ["-I", "-c", helperSource, JSON.stringify({ app, sid, pids })],
    { on: machine || null, timeout: 5000 });
  return result.code === 0 ? JSON.parse(result.stdout).text ?? null : null;
}

// Opens the stack window anew for `list` (closing the one showing), or closes it when empty.
function placeStack(list) {
  setShared(CARDS, list);
  const old = shared(STACK)?.overlay;
  if (!list.length) {
    setShared(STACK, null);
    if (old) closeOverlay(old);
    return;
  }
  const view = viewport() ?? { width: 1280, height: 800 };
  const height = PAD * 2 + list.length * HEIGHT + (list.length - 1) * GAP;
  const overlay = openOverlay({
    mod: "toast-card", props: { stack: true }, kind: "window", frame: "none",
    width: WIDTH + PAD * 2, height,
    at: { x: Math.max(0, view.width - WIDTH - RIGHT - PAD), y: Math.max(0, view.height - height - BOTTOM + PAD) },
  });
  setShared(STACK, { overlay, beat: Date.now() });
  if (old) closeOverlay(old);
}

// The tone for a notification: Herdr's own say "<agent> finished" / "<agent> needs you";
// else the agent's state; else the level.
function toneOf(p) {
  const terminal = p.action?.name === "agent.focus" ? p.action.args?.terminal : null;
  const status = terminal && agents().find(a => a.address === terminal)?.status;
  const said = /\bfinished\b/i.test(p.title ?? "") ? "done" : /\bneeds you\b/i.test(p.title ?? "") ? "blocked" : null;
  return TONES[said ?? status] ? (said ?? status) : TONES[p.level] ? p.level : "info";
}

export default class ToastCard extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.p = p;
    if (checking()) return;
    if (!p.stack) {
      // Herdr's toast: hand the notification to the stack and go.
      const now = Date.now();
      const alive = now - (shared(STACK)?.beat ?? 0) < 1000;
      const list = alive ? cards() : [];
      const held = list.some(c => c.hovered && !c.leaveAt);
      // Gaps left under a held card stay until the pointer leaves, so nothing moves under it.
      const kept = list.filter(c => !c.leaveAt || (held && c.removed));
      const card = {
        id: now.toString(36) + Math.random().toString(36).slice(2, 6),
        title: p.title ?? "", body: p.body ?? "", level: p.level, action: p.action ?? null,
        tone: toneOf(p), born: now, countFrom: now,
      };
      // An agent that needs you stays until it is closed (✕ or a click).
      card.sticky = card.tone === "blocked";
      // The same notice again (Herdr repeats some, e.g. "Layout changed elsewhere") renews the
      // card already showing it, counted, instead of stacking a copy.
      const same = kept.find(c => !c.removed && c.title === card.title && c.body === card.body
        && c.level === card.level && JSON.stringify(c.action) === JSON.stringify(card.action));
      if (same) {
        setShared(CARDS, list.map(c => c.id === same.id ? { ...c, countFrom: now, repeat: (c.repeat ?? 1) + 1, heardAt: now } : c));
        closeOverlay(p.overlay);
        return;
      }
      setShared("toast-card.reposts", null); // left by an earlier version
      // Past MAX the oldest card goes, but not one still waiting for you.
      const next = [...kept, card];
      while (next.length > MAX) next.splice(Math.max(0, next.findIndex(c => !c.sticky)), 1);
      placeStack(next);
      closeOverlay(p.overlay);
      return;
    }
    this.fetching = new Set();
    this.ticker = cx.timer.every(FRAME, c => this.tick(c));
  }

  update(id, change) {
    setShared(CARDS, cards().map(c => c.id === id ? { ...c, ...change } : c));
  }

  tick(cx) {
    const now = Date.now();
    const stack = shared(STACK);
    if (stack?.overlay !== this.p.overlay) { this.ticker?.cancel(); return; } // replaced
    // The heartbeat other copies read to know this window is alive; not every frame.
    if (now - (stack.beat ?? 0) >= BEAT) setShared(STACK, { ...stack, beat: now });
    let list = cards(), moving = false, changed = false;
    list = list.map(c => {
      if (!c.leaveAt && !c.hovered && !c.sticky && now - c.countFrom >= SHOW) { changed = true; return { ...c, leaveAt: now }; }
      return c;
    });
    // A card that has slid out leaves the stack, and the window shrinks to the rest; while
    // the pointer holds a card it leaves a gap instead, so the held card stays under it.
    const held = list.some(c => c.hovered && !c.leaveAt);
    const done = c => c.leaveAt && now - c.leaveAt >= LEAVE;
    if (!held && list.some(done)) { placeStack(list.filter(c => !done(c))); return; }
    if (held && list.some(c => done(c) && !c.removed)) { list = list.map(c => done(c) ? { ...c, removed: true } : c); changed = true; }
    if (changed) setShared(CARDS, list);
    for (const c of list) {
      if (c.removed) continue;
      if (c.leaveAt || (!c.hovered && !c.sticky) || now - c.born < ENTER) moving = true;
      const terminal = c.action?.name === "agent.focus" ? c.action.args?.terminal : null;
      // The agent's latest words, read when the notice comes (again, for a repeat) and once
      // more a moment later: the transcript can still be catching up when it arrives.
      const heard = c.heardAt ?? c.born;
      if (terminal && (c.preview == null || now - heard < LATE + 1000)) {
        for (const [key, after] of [[`${c.id}@${heard}`, 0], [`${c.id}@${heard}+`, LATE]]) {
          if (this.fetching.has(key) || now - heard < after) continue;
          this.fetching.add(key);
          cx.spawn(async () => {
            let text = "";
            try { text = flatten(await lastMessage(terminal)); } catch { /* The body stays. */ }
            const card = cards().find(x => x.id === c.id);
            if (text) this.update(c.id, { preview: text });
            else if (card && card.preview == null) this.update(c.id, { preview: "" });
          });
        }
      }
    }
    if (moving || changed) cx.notify();
  }

  card(c, t, now) {
    if (c.removed) return div().id("gap-" + c.id).w(WIDTH).h(HEIGHT).flex_none();
    const tone = TONES[c.tone] ?? TONES.info;
    const color = toneColor(t, tone);
    // Slides in from the right while fading in; slides back out while fading out.
    const enter = easeOut(Math.min(1, (now - c.born) / ENTER));
    const leave = c.leaveAt ? Math.min(1, (now - c.leaveAt) / LEAVE) : 0;
    const offset = SLIDE * (1 - enter) + SLIDE * leave * leave;
    const opacity = Math.max(0, Math.min(enter, 1 - leave));
    // The countdown: full while held (or for a card that stays), else what is left of
    // SHOW since the pointer left.
    const left = c.hovered || c.sticky ? 1 : Math.max(0, 1 - (now - c.countFrom) / SHOW);
    const paused = c.hovered && !c.sticky;
    const text = c.preview || flatten(c.body);
    const lines = text ? wrapLines(text, (WIDTH - 30) * 0.97, TEXT, LINES) : [];
    const face = mix(t.popover, color, c.hovered ? 0.16 : 0.1) ?? t.popover;
    const path = c.leaveAt ? null : ring(left);
    const card = div()
      .id("card-" + c.id)
      .size_full()
      .relative()
      .rounded(12)
      .overflow_hidden()
      .border(1)
      .border_color(t.border)
      .bg(face)
      // Lit from above: the face a shade lighter at the top, darker at the bottom, and a
      // fine highlight along the top edge.
      .child(globalThis.window.paint_path(FACE, Background.linear_gradient(180,
        mix(face, t.foreground, 0.07) ?? face, mix(face, "#000000", 0.12) ?? face)).absolute().top(-1).left(-1).w(WIDTH).h(HEIGHT))
      .child(globalThis.window.paint_path(HIGHLIGHT, tint(t.foreground, "2a") ?? t.border).absolute().top(-1).left(-1).w(WIDTH).h(HEIGHT))
      .cursor_pointer()
      // A press the mod doesn't stop would drag the window.
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_hover((hovered, cx) => {
        const now = cards().find(x => x.id === c.id);
        if (!now || now.leaveAt) return;
        this.update(c.id, hovered ? { hovered: true } : { hovered: false, countFrom: Date.now() });
        cx.notify();
      })
      .on_click(() => {
        if (c.action?.name) run(c.action.name, c.action.args ?? {});
        this.update(c.id, { leaveAt: Date.now(), hovered: false });
      })
      .child(v_flex().size_full().pl(14).pr(14).pt(12).pb(10).gap(5)
        .child(h_flex().gap(8).items_center().h(20).flex_none()
          .child(h_flex().size(18).flex_none().rounded(9).bg(color).text_size(11).font_semibold()
            .text_color(t.popover).items_center().justify_center().child(tone.glyph))
          .child(div().flex_1().min_w(0).truncate().text_size(14).font_semibold().text_color(t.foreground).child(c.title))
          .when((c.repeat ?? 1) > 1, el => el.child(div().flex_none().text_size(11).font_semibold().text_color(t.muted).child("×" + c.repeat)))
          .child(div().flex_none().px(7).py(1).rounded(8).bg(tint(color, "2e") ?? t.raised)
            .text_size(11).text_color(paused ? t.foreground : color).child(paused ? "暫停" : tone.word)))
        .child(v_flex().gap(1)
          .children(lines.map((line, i) => div().id("line-" + i).w_full().truncate().text_size(TEXT).line_height(1.3)
            .text_color(tint(t.foreground, "d0") ?? t.foreground).child(line)))))
      // The countdown runs around the card's border, over the plain 1 px one (an absolute
      // child sits inside that border, hence -1).
      // A card that stays has nothing to count down: its border breathes instead.
      .when(Boolean(path), el => el.child(globalThis.window.paint_path(path, color).absolute().top(-1).left(-1).w(WIDTH).h(HEIGHT)
        .when(Boolean(c.sticky) && !c.leaveAt, ring => ring.loop("opacity", { from: 0.35, to: 1, period: 1600 }))));
    // The card, and for one that stays a round close button riding its top-left corner
    // (outside the card, which clips what it holds).
    return div().id("slot-" + c.id).relative().w(WIDTH).h(HEIGHT).flex_none()
      .left(offset)
      .opacity(opacity)
      .children(SHADOW.map(s => globalThis.window.paint_path(s.path, GLOW + s.alpha).absolute().top(-PAD).left(-PAD).w(WIDTH + PAD * 2).h(HEIGHT + PAD * 2)))
      .child(card)
      .when(Boolean(c.sticky), el => el.child(h_flex().id("close-" + c.id).absolute().top(-8).left(-8).size(22).rounded(11)
        .bg(t.raised).border(1).border_color(t.border)
        .items_center().justify_center().text_size(11).text_color(t.muted).cursor_pointer()
        .hover(s => s.bg(mix(t.raised, t.foreground, 0.12) ?? t.hover).text_color(t.foreground))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { cx.stop_propagation(); this.update(c.id, { leaveAt: Date.now(), hovered: false }); cx.notify(); })
        .child("✕")));
  }

  render() {
    if (!this.p?.stack) return div();
    const t = theme(), now = Date.now();
    // Newest on top: the window grows upward, so cards already shown stay where they are.
    return v_flex().id("toast-stack").size_full().p(PAD).gap(GAP).justify_end()
      .children(cards().slice().reverse().map(c => this.card(c, t, now)));
  }
}
