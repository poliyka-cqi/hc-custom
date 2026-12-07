import { View, div } from "gpui-kit";
import { appHome, checking, closeOverlay, exec, focused, hc, home, openOverlay, panes, props, run, terminals, theme } from "herdr";
import { findVim, isWindows, platform, pythonCommand } from "./platform.js";

async function resolveHc() {
  if (isWindows()) return "";
  const r = await exec("sh", [
    "-c",
    'command -v hc || for p in "$1/.local/bin/hc" "$1/.local/share/herdr-core/current/Contents/MacOS/herdr-core" /opt/homebrew/bin/hc /usr/local/bin/hc; do [ -x "$p" ] && { printf "%s\\n" "$p"; break; }; done',
    "hc",
    home(),
  ], { timeout: 3000 });
  return r.code === 0 ? r.stdout.trim().split(/\r?\n/)[0] : "";
}

function conversation(term) {
  const app = String(term.report?.app ?? term.program?.key ?? "").toLowerCase();
  const kind = {codex:"codex", "claude-code":"claude", claude:"claude", antigravity:"agy", agy:"agy"}[app];
  if (!kind) return null;
  const result = {kind, pids:[term.foreground?.pid ?? term.pid].filter(Number.isInteger)};
  const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
  for (const value of [term.report?.session_id, term.report?.session?.value, term.report?.session, term.labels?.session_id]) {
    if (typeof value === "string" && uuid.test(value)) return {...result, id:value};
  }
  const argv = term.foreground?.argv ?? term.argv ?? [];
  const flags = {codex:["resume"], claude:["--resume","-r","--session-id"], agy:["--conversation","--resume","-r"]}[kind];
  const resume = argv.findIndex(arg => flags.includes(arg));
  if (resume >= 0 && uuid.test(argv[resume + 1])) return {...result, id:argv[resume + 1]};
  // cmd.exe /c passes a .cmd invocation, including its arguments, as one string.
  if (/[\\/]cmd\.exe$/i.test(argv[0]) && argv[1]?.toLowerCase() === "/c") {
    const words = (argv[2] ?? "").split(/\s+/).map(word => word.replace(/^"|"$/g,""));
    const index = words.findIndex(word => flags.includes(word));
    if (index >= 0 && uuid.test(words[index+1])) return {...result, id:words[index+1]};
  }
  return result;
}

export default class TerminalVisual extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    if (checking()) return;
    this.handle.focus();
    cx.spawn(ctx => this.open(ctx));
  }

  async open(cx) {
    const target = focused();
    const source = target?.shown ?? target?.terminal;
    const term = terminals().find(t => t.address === source);
    if (!term) return closeOverlay(props().overlay);
    if (term.labels?.["herdr.copy-mode"] === "vim") {
      await hc(["keys", source, "esc"]);
      return closeOverlay(props().overlay);
    }
    let viewer, presented = false;
    try {
      run("terminal.select", {terminal:source, at:"cursor"});
      await cx.sleep(0);
      const current = focused();
      if (current?.tab !== target.tab || (current.shown ?? current.terminal) !== source) return;
      const at = current.selection?.end;
      run("terminal.clear_selection", {terminal:source});
      const scroll = panes().find(p => p.pane === target.pane && p.terminal === source)?.scroll;
      let session = conversation(term);
      if (session && !term.foreground?.pid) {
        const detail = await hc(["get",source,"--json"]);
        if (detail.code === 0) {
          const live = JSON.parse(detail.stdout);
          session = conversation({...live, report:live.status, program:term.program});
        }
      }
      const [vim, hcPath] = await Promise.all([
        findVim(null, { timeout: 3000, windowsError: "找不到 Vim。請安裝 Git for Windows，或把 vim 加入 PATH。" }),
        resolveHc(),
      ]);
      const options = {source, cols:term.cols, at, history:scroll ? Math.max(0,scroll.total-scroll.len) : 0,
        top:scroll?.offset ?? 0, session, platform:platform() ?? "", python:pythonCommand(), ...(hcPath ? {hc:hcPath} : {})};
      const literal = JSON.stringify(options).replace(/'/g, "''");
      const result = await hc(["run","--bg","--rm","--no-parent","--no-notify","--label","herdr.copy-mode=vim",
        "--",vim,"-Nu","NONE","-i","NONE","-n","-M","-X","--noplugin","--cmd",
        "let g:herdr_copy = json_decode('" + literal + "')","-S",appHome().replace(/\\/g,"/") + "/mods/terminal-visual/copy.vim"]);
      if (result.code !== 0) throw new Error(result.stderr || "無法啟動 Vim");
      viewer = JSON.parse(result.stdout).address;
      // A successful core launch can precede the desktop's terminal-list event.
      const deadline = Date.now() + 4000;
      while (!terminals().some(t => t.address === viewer)) {
        if (this.cancelled) return;
        if (Date.now() > deadline) throw new Error("Herdr 尚未接上 Vim");
        await cx.sleep(25);
      }
      const now = focused();
      if (this.cancelled || now?.tab !== target.tab || (now.shown ?? now.terminal) !== source) return;
      // For a replaced or floating terminal, keep its existing view underneath.
      // Both the temporary pane replacement and a terminal window revert on exit.
      presented = true;
      closeOverlay(props().overlay);
      if (target.pane && !target.shown) {
        run("terminal.show", {pane:target.pane, terminal:viewer});
      } else {
        openOverlay({kind:"window", width:0.9, height:0.85, layout:{type:"block",content:{terminal:viewer}}});
        run("pane.focus", {terminal:viewer});
      }
      viewer = null;
    } catch (error) {
      this.error = String(error);
      cx.notify();
    } finally {
      if (viewer) await hc(["kill",viewer]);
      if (!presented && !this.error && !this.cancelled) closeOverlay(props().overlay);
    }
  }

  async close() { this.cancelled = true; }

  render() {
    const t = theme();
    return div().id("terminal-visual").track_focus(this.handle).size_full().px(10).py(6)
      .bg(t.popover).text_color(t.foreground).text_size(12)
      .child(this.error || "正在開啟 Vim 選擇模式…");
  }
}
