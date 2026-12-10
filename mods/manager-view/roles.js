import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { agents, appHome, checking, closeOverlay, exec, hc, machines, props, readTextFile, setShared, shared, terminals, theme } from "herdr";
import { pythonCommand } from "./platform.js";

const selectionKey = "manager-view.selected";
const unassigned = "(unassigned)";
export const selectedRoles = () => shared(selectionKey) ?? [];
const caption = role => role === unassigned ? "未設定角色" : role;

function session(t) {
  const kind = String(t.report?.app ?? t.program?.key ?? "").toLowerCase();
  const app = kind.includes("claude") ? "claude" : kind.includes("codex") ? "codex" : /agy|antigravity/.test(kind) ? "agy" : null;
  if (!app) return null;
  const argv = [...(t.foreground?.argv ?? []), ...(t.argv ?? [])];
  const i = argv.findIndex(v => ["resume", "--resume", "--session-id", "--conversation-id"].includes(v));
  // Windows wrappers pass the whole command as one string ("cmd /c claude.cmd … --resume <id>").
  const inline = argv.join(" ").match(/(?:^|\s)(?:resume|--resume|--session-id|--conversation-id)[\s=]+([\w-]{8,150})(?=\s|$)/);
  const id = t.report?.session_id ?? t.report?.session?.value ?? t.report?.session ?? t.labels?.session_id ?? (i >= 0 ? argv[i + 1] : inline?.[1] ?? null);
  const sid = typeof id === "string" && /^[\w-]{1,150}$/.test(id) ? id : null;
  if (!sid && app !== "claude") return null;
  return {address:t.address, app, sid, pids:[t.foreground?.pid, t.pid].filter(Number.isInteger)};
}

export const machineOf = address => address.includes("/") ? address.slice(0, address.indexOf("/")) : "";

// Agents the person hid with the eyes in the Spaces list: every agent of a hidden
// machine ("" is this computer), and every agent of a hidden space. Kept in shared
// state, so the Spaces list (which sets it) and this panel agree.
export const HIDDEN = "agents.hidden";
export function hiddenSets() {
  const h = shared(HIDDEN) ?? {};
  return { machines: new Set(h.machines ?? []), spaces: new Set(h.spaces ?? []) };
}
export function isHidden(a, sets = hiddenSets()) {
  return sets.machines.has(machineOf(a.address)) || sets.spaces.has(a.space);
}

// agents() covers desktop panes. Core sessions started by hc may have none.
export function panelAgents(inventory, attached = agents()) {
  const listed = new Set(attached.map(a => a.address));
  const temporary = new Set(machines().filter(m => m.temporary).map(m => m.name));
  const result = [...attached];
  for (const term of inventory) {
    if (term.state !== "live" || listed.has(term.address) || !(term.program?.agent || term.report?.app)) continue;
    const machine = machineOf(term.address);
    if (temporary.has(machine)) continue;
    result.push({
      address: term.address, program: term.program,
      title: term.name || term.template || term.title || term.program?.name || term.address,
      status: term.status === "error" ? "blocked" : term.status,
      pinned: Boolean(term.labels?.["herdr.pinned"]), seq: 0,
      space: "core/" + machine, space_name: "", pane: null,
    });
  }
  return result;
}

let helperSource;
async function runHelper(machine, request) {
  helperSource ??= await readTextFile(appHome() + "/mods/manager-view/role_records.py");
  if (!helperSource) return null;
  const cmd = pythonCommand(machine);
  const result = await exec(cmd, ["-I", "-c", helperSource, JSON.stringify(request)], {on:machine || null, timeout:5000});
  return result.code === 0 ? JSON.parse(result.stdout) : null;
}

export async function lastClaudeTurn(term) {
  if (!String(term.status?.app ?? "").includes("claude")) return {};
  const item = session({...term, report:term.status});
  if (!item) return {};
  try { return await runHelper(machineOf(term.address), item) ?? {}; } catch { return {}; }
}

export function roleOf(t, records) {
  const direct = t?.labels?.role || t?.labels?.["herdr.role"] || t?.report?.role;
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  return (t && records?.[machineOf(t.address)]?.roles?.[t.address]) || unassigned;
}

export function startRoles(view, cx, picker) {
  view.records = {};
  if (checking()) return;
  let busy = false;
  const refresh = context => {
    if (busy) return;
    busy = true;
    context.spawn(async ctx => {
      try {
        const groups = new Map();
        if (picker) for (const m of machines()) {
          if (m.layout === "ready" && !m.temporary) groups.set(m.name ?? "", []);
        }
        for (const t of terminals()) {
          const pair = session(t);
          if (!pair || t.state !== "live") continue;
          const m = machineOf(t.address);
          if (!groups.has(m)) groups.set(m, []);
          groups.get(m).push(pair);
        }
        await Promise.all([...groups].map(async ([machine, pairs]) => {
          try {
            // Some desktop snapshots omit foreground process data. Ask the owning core.
            await Promise.all(pairs.map(async item => {
              if (item.app !== "claude" || item.pids.length > 1) return;
              const reply = await hc(["get", item.address, "--json"]);
              if (reply.code !== 0) return;
              const term = JSON.parse(reply.stdout);
              item.pids = [term.foreground?.pid, term.pid].filter(Number.isInteger);
            }));
            const result = await runHelper(machine, pairs);
            if (result) view.records[machine] = result;
          } catch { /* Role labels remain available when a machine is offline. */ }
        }));
        ctx.notify();
      } finally { busy = false; }
    });
  };
  refresh(cx);
  cx.timer.every(3000, refresh);
}

export function initPicker(view, cx) {
  view.checked = new Set(selectedRoles());
  view.cursor = 0;
  view.handle = cx.focus_handle();
  view.handle.focus();
  startRoles(view, cx, true);
}

export function renderPicker(view) {
  const inventory = terminals();
  const sets = hiddenSets();
  const t = theme(), items = panelAgents(inventory), byAddress = new Map(inventory.map(a => [a.address, a]));
  // Per role: [shown, shown and working, hidden by the Spaces list's eyes].
  const counts = new Map();
  let hiddenTotal = 0;
  for (const a of items) {
    const role = roleOf(byAddress.get(a.address), view.records);
    const n = counts.get(role) ?? [0, 0, 0];
    if (isHidden(a, sets)) { n[2]++; hiddenTotal++; }
    else { n[0]++; if (a.status === "working") n[1]++; }
    counts.set(role, n);
  }
  const known = Object.values(view.records).flatMap(r => r.known);
  const others = [...new Set([...known, ...counts.keys(), ...view.checked])].filter(r => r !== "manager" && r !== unassigned).sort();
  const rows = ["manager", ...others, unassigned];
  view.cursor = Math.min(view.cursor, rows.length - 1);
  const flip = r => view.checked.has(r) ? view.checked.delete(r) : view.checked.add(r);
  const finish = roles => { setShared(selectionKey, roles); closeOverlay(props().overlay); };
  const button = (id, text, fn) => div().id(id).px(10).py(6).rounded(5).bg(t.raised).hover(s => s.bg(t.hover)).on_click(fn).child(text);
  return v_flex().id("roles").track_focus(view.handle).w_full().max_h(520).p(16).gap(8).bg(t.popover).text_color(t.foreground).text_size(13)
    .on_key_down((e,cx) => {
      const k = e.key;
      if (k === "up" || k === "k") view.cursor = Math.max(0, view.cursor - 1);
      else if (k === "down" || k === "j") view.cursor = Math.min(rows.length - 1, view.cursor + 1);
      else if (k === "space" || k === " ") flip(rows[view.cursor]);
      else if (k === "enter") finish(view.checked.size ? [...view.checked] : [rows[view.cursor]]);
      else if (k === "a") finish([]);
      else if (k === "escape" || k === "q") closeOverlay(props().overlay);
      else if (/^[1-9]$/.test(k) && rows[Number(k)-1]) finish([rows[Number(k)-1]]);
      else return;
      cx.stop_propagation(); cx.notify();
    })
    .child(div().text_size(16).font_semibold().child("Manager View"))
    .child(div().text_color(t.muted).child("選擇側欄要顯示的角色"))
    .when(hiddenTotal > 0, el => el.child(div().text_size(12).text_color(t.dim).child(`已隱藏 ${hiddenTotal} 個 agent，在 Spaces 清單用眼睛開關`)))
    .child(v_flex().id("role-list").h(Math.min(320, rows.length * 32)).overflow_y_scrollbar().children(rows.map((r,i) => {
      const n = counts.get(r) ?? [0,0,0];
      return h_flex().id("role-"+r).h(32).flex_none().px(8).items_center().gap(8).rounded(5)
        .bg(i === view.cursor ? t.selected : t.popover).hover(s => s.bg(t.hover))
        .on_click((_e,cx) => { view.cursor=i; flip(r); cx.notify(); })
        .child(view.checked.has(r) ? "☑" : "☐").child(div().flex_1().child(caption(r)))
        .child(div().text_color(t.muted).child(n[0]+" 位 · "+n[1]+" 工作中" + (n[2] ? " · 隱藏 "+n[2] : "")));
    })))
    .child(h_flex().justify_between().child(button("all","顯示全部",() => finish([])))
      .child(button("apply","套用",() => finish([...view.checked]))));
}
