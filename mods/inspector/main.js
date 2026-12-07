// Inspect mode: mark several parts of the window (click a block, or drag a box),
// each numbered 1, 2, 3…, write one instruction that refers to the numbers, and
// save. The result is a prompt on the clipboard for whichever agent session you
// paste it into, plus a marked screenshot and a JSON record in <herdr home>/inspect/.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { props, openOverlay, closeOverlay, layout, shared, setShared, settings, theme, focused, spaces, panes, appHome, home, exec, readTextFile, checking } from "herdr";
import * as fs from "fs/promises";
import { nodeRects, blockAt, describe } from "./geometry.js";
import { isMac, isWindows } from "./platform.js";

const RED = "#FF4D4F";
const MIN_DRAG = 6;
const SESSION = "inspector.session";

// Each mark gets its own colour, so boxes that share an edge stay apart, and its
// number sits inside its own top-left corner (never outside, where it could land in a
// neighbour or off screen), moved right only if another tag already sits there.
const COLORS = ["#FF4D4F", "#FA8C16", "#1677FF", "#52C41A", "#9254DE", "#EB2F96", "#13C2C2"];
// Past the fixed set, step the hue by the golden angle so every mark still differs.
function hsl(h, s, l) {
  const k = n => (n + h / 30) % 12, a = s * Math.min(l, 1 - l);
  const f = n => Math.round(255 * (l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1))));
  return "#" + [f(0), f(8), f(4)].map(v => v.toString(16).padStart(2, "0")).join("").toUpperCase();
}
const colorOf = i => i < COLORS.length ? COLORS[i] : hsl((i * 137.508) % 360, 0.75, 0.52);
const TAG_W = 26, TAG_H = 20;
function tagSpots(rects) {
  const placed = [];
  return rects.map(r => {
    let x = r.x + 3;
    const y = r.y + 3;
    while (placed.some(p => x < p.x + TAG_W + 2 && p.x < x + TAG_W + 2 && y < p.y + TAG_H && p.y < y + TAG_H)) x += TAG_W + 4;
    placed.push({ x, y });
    return { x, y };
  });
}

// Draws every numbered box and tag on the screenshot, then cuts a close-up of
// each mark from the marked image, so the close-up shows what was picked (Windows).
const ANNOTATE = String.raw`
param($png, $dir, $id, $boxes)
Add-Type -AssemblyName System.Drawing
$img = [Drawing.Image]::FromFile($png)
$bmp = [Drawing.Bitmap]::new($img); $img.Dispose()
$g = [Drawing.Graphics]::FromImage($bmp)
$g.TextRenderingHint = [Drawing.Text.TextRenderingHint]::AntiAliasGridFit
$marks = $boxes | ConvertFrom-Json
foreach ($b in $marks) {
  $pen = [Drawing.Pen]::new([Drawing.ColorTranslator]::FromHtml($b.c), 3)
  $g.DrawRectangle($pen, $b.x, $b.y, [Math]::Max(1, $b.w), [Math]::Max(1, $b.h)); $pen.Dispose()
}
$font = [Drawing.Font]::new("Segoe UI", [float]$marks[0].fs, [Drawing.FontStyle]::Bold, [Drawing.GraphicsUnit]::Pixel)
$center = [Drawing.StringFormat]::new(); $center.Alignment = 'Center'; $center.LineAlignment = 'Center'
foreach ($b in $marks) {
  $tag = [Drawing.RectangleF]::new($b.tx, $b.ty, $b.tw, $b.th)
  $brush = [Drawing.SolidBrush]::new([Drawing.ColorTranslator]::FromHtml($b.c))
  $g.FillRectangle($brush, $tag); $brush.Dispose()
  $g.DrawString([string]$b.n, $font, [Drawing.Brushes]::White, $tag, $center)
}
$g.Dispose()
$bmp.Save($png, [Drawing.Imaging.ImageFormat]::Png)
foreach ($b in $marks) {
  $m = 120
  $x0 = [Math]::Max(0, [Math]::Min($b.x, $b.tx) - $m); $y0 = [Math]::Max(0, [Math]::Min($b.y, $b.ty) - $m)
  $x1 = [Math]::Min($bmp.Width, $b.x + $b.w + $m); $y1 = [Math]::Min($bmp.Height, $b.y + $b.h + $m)
  $bmp.Clone([Drawing.Rectangle]::new($x0, $y0, $x1 - $x0, $y1 - $y0), $bmp.PixelFormat).Save("$dir/$id-$($b.n).png", [Drawing.Imaging.ImageFormat]::Png)
}
$bmp.Dispose()
`;

const stamp = d => d.getFullYear() + String(d.getMonth() + 1).padStart(2, "0") + String(d.getDate()).padStart(2, "0")
  + "-" + [d.getHours(), d.getMinutes(), d.getSeconds()].map(n => String(n).padStart(2, "0")).join("");
const rounded = r => ({ x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) });

export default class Inspector extends View {
  init(_props, cx) {
    const p = props() ?? {};
    // Opened by the key or palette as a small popup: hand over to a frameless full-window one.
    // A dialog takes the size given (a popup sizes to its content, height 0 here) and, unlike a
    // window, is not dragged by presses. Sizes up to 1 are shares of the window, but 1 means 1 px.
    if (!p.phase) {
      if (p.overlay && !checking()) {
        const session = Date.now() + "-" + Math.random().toString(36).slice(2);
        setShared(SESSION, session);
        openOverlay({ mod: "inspector", kind: "dialog", modal: true, frame: "none", width: 0.9999, height: 0.9999, props: { phase: "pick", session } });
        closeOverlay(p.overlay);
      }
      return;
    }
    this.items = [];
    this.handle = cx.focus_handle();
    this.instruction = InputState.new({ value: "" });
    // With a Chinese IME the first Enter only commits the composition; the next one submits.
    this.instruction.on("submit", (_e, cx) => this.save(cx));
    this.handle.focus();
    this.loadState(cx);
  }

  // Only the newest inspector stays open; an older or reloaded leftover closes itself.
  current() { return Boolean(props()?.session) && props().session === shared(SESSION); }

  loadState(cx) {
    const name = shared("layout");
    if (!name) return;
    cx.spawn(async ctx => {
      try { this.state = JSON.parse(await readTextFile(`${appHome()}/layouts/.state/${name}.json`) ?? "null"); } catch { this.state = null; }
      ctx.notify();
    });
  }

  rects() {
    return this.size ? nodeRects(layout(), this.state, this.size.width, this.size.height, settings().zoom ?? 1) : [];
  }

  move(e, cx) {
    const { x, y } = e.position;
    if (this.drag) {
      const d = this.drag;
      this.box = { x: Math.min(d.x, x), y: Math.min(d.y, y), width: Math.abs(x - d.x), height: Math.abs(y - d.y) };
    } else {
      this.hovered = blockAt(this.rects(), x, y);
    }
    cx.notify();
  }

  // A click marks the block under it; a drag marks the box.
  release(e, cx) {
    if (!this.drag) return;
    const { x, y } = e.position, d = this.drag;
    this.drag = null;
    const rects = this.rects();
    let rect, clicked = null;
    if (Math.abs(x - d.x) < MIN_DRAG && Math.abs(y - d.y) < MIN_DRAG) {
      const block = blockAt(rects, x, y);
      this.box = null;
      if (!block) { this.instruction.focus(); cx.notify(); return; }
      rect = { ...block.rect }; clicked = { x, y };
    } else {
      rect = this.box;
      this.box = null;
    }
    const block = blockAt(rects, rect.x + rect.width / 2, rect.y + rect.height / 2);
    this.items.push({ rect, clicked, block });
    this.instruction.focus();
    cx.notify();
  }

  remove(index, cx) {
    this.items.splice(index, 1);
    cx.notify();
  }

  // Where a mod's code lives: this suite's repo, else Herdr's own (read-only) copy.
  async source(mod) {
    if (!mod) return null;
    // fs only reaches Herdr's own folder; readTextFile reads anywhere and gives null when absent.
    const inRepo = await readTextFile(`${home()}/hc-custom/mods/${mod}/mod.json`).catch(() => null);
    if (inRepo !== null) return `~/hc-custom/mods/${mod}`;
    return `~/.config/herdr-app/mods/${mod}（Herdr 內建，要改請先 mod.clone）`;
  }

  save(cx) {
    if (this.saving || !this.items.length) return;
    this.saving = true;
    cx.notify();
    cx.spawn(async ctx => {
      try {
        await ctx.sleep(300); // let a frame without the overlay reach the screen
        const dir = `${appHome()}/inspect`, id = stamp(new Date());
        await fs.mkdir(dir, { recursive: true });
        const png = `${dir}/${id}.png`;
        const shot = await exec("herdr-app", ["shot", png], { timeout: 20000 });
        if (shot.code !== 0) throw new Error(shot.stderr || "herdr-app shot failed");
        const scale = await this.imageScale(png);
        let closeUps = false;
        if (isWindows() || isMac()) {
          const spots = tagSpots(this.items.map(item => item.rect));
          const px = v => Math.round(v * scale);
          const boxes = JSON.stringify(this.items.map((item, i) => ({
            n: i + 1, x: px(item.rect.x), y: px(item.rect.y), w: px(item.rect.width), h: px(item.rect.height),
            tx: px(spots[i].x), ty: px(spots[i].y), tw: px(TAG_W), th: px(TAG_H), fs: px(14), c: colorOf(i) })));
          const r = isWindows()
            ? await exec("powershell", ["-NoProfile", "-Command", `& { ${ANNOTATE} } '${png}' '${dir}' '${id}' '${boxes}'`], { timeout: 30000 })
            : await exec("/usr/bin/osascript", ["-l", "JavaScript", `${appHome()}/mods/inspector/annotate.js`, png, dir, id, boxes], { timeout: 30000 });
          closeUps = r.code === 0;
        }
        const instruction = this.instruction.value().trim();
        const items = await Promise.all(this.items.map(async (item, i) => ({
          n: i + 1,
          block: item.block && { id: item.block.id, shows: describe(item.block), mod: item.block.content?.mod ?? null, props: item.block.content?.props ?? null, path: item.block.path },
          source: await this.source(item.block?.content?.mod),
          picked: item.clicked ? "點選整個區塊" : "框選範圍",
          rect: rounded(item.rect),
          closeUp: closeUps ? `${dir}/${id}-${i + 1}.png` : null,
        })));
        const space = spaces().find(s => s.active), tab = space?.tabs.find(t => t.active);
        const short = path => path.replace(home(), "~").replace(/\\/g, "/");
        const prompt = [
          "我在 Herdr 桌面版（herdr-app）上標記了這些地方，編號對應截圖上各色框左上角的數字：",
          ...items.map(it => `${it.n}. ${it.block ? it.block.shows : "（不在任何區塊）"}，${it.picked}（x=${it.rect.x} y=${it.rect.y} ${it.rect.width}×${it.rect.height}）`
            + (it.source ? `\n   原始碼：${it.source}` : "") + (it.closeUp ? `\n   局部圖：${short(it.closeUp)}` : "")),
          "",
          `要做的事：${instruction || "（沒有寫，請看截圖後問我要改什麼）"}`,
          "",
          `整張截圖：${short(png)}`,
          `完整資料（版面、space、pane、焦點）：${short(`${dir}/${id}.json`)}`,
          "請先看截圖確認位置；區塊名稱是依版面設定推算的，以截圖為準。",
        ].join("\n");
        const record = {
          id, time: new Date().toISOString(), instruction, items, prompt,
          screenshot: png, layout: shared("layout"), window: this.size, zoom: settings().zoom ?? 1, imageScale: scale,
          space: space && { id: space.id, name: space.name, machine: space.machine ?? null },
          tab: tab && { id: tab.id, name: tab.name },
          panes: panes().filter(p => p.tab === tab?.id).map(p => ({ pane: p.pane, name: p.name, terminal: p.terminal, program: p.program?.name, cwd: p.cwd, focused: p.focused })),
          focused: focused(),
        };
        const json = JSON.stringify(record, null, 2);
        await fs.writeFile(`${dir}/${id}.json`, json);
        await fs.writeFile(`${dir}/latest.json`, json);
        await fs.writeFile(`${dir}/latest.txt`, prompt);
        await this.copy(`${dir}/latest.txt`);
      } catch (error) {
        console.log("inspector: " + error);
      } finally {
        setShared(SESSION, null);
        closeOverlay(props().overlay);
      }
    });
  }

  async imageScale(png) {
    if (!this.size?.width) return 1;
    if (isWindows()) {
      const r = await exec("powershell", ["-NoProfile", "-Command", `Add-Type -AssemblyName System.Drawing; $i=[Drawing.Image]::FromFile('${png}'); $i.Width; $i.Dispose()`]);
      const width = Number(r.stdout.trim());
      return width > 0 ? width / this.size.width : 1;
    }
    if (isMac()) {
      const r = await exec("/usr/bin/sips", ["-g", "pixelWidth", png], { timeout: 10000 });
      const match = r.code === 0 && r.stdout.match(/pixelWidth:\s*(\d+)/);
      const width = match ? Number(match[1]) : 0;
      return width > 0 ? width / this.size.width : 1;
    }
    return 1;
  }

  async copy(file) {
    if (isWindows()) await exec("powershell", ["-NoProfile", "-Command", `Get-Content -Raw -Encoding UTF8 -LiteralPath '${file}' | Set-Clipboard`]);
    else if (isMac()) await exec("sh", ["-c", 'LC_ALL=en_US.UTF-8 /usr/bin/pbcopy < "$1"', "copy", file]);
    else await exec("sh", ["-c", '(wl-copy || xclip -selection clipboard) < "$1"', "copy", file]).catch(() => null);
  }

  // A box, with an optional caption above it (inside it when it touches the top).
  frame(r, color, fill, caption) {
    const z = settings().zoom ?? 1;
    return div().absolute().left(r.x / z).top(r.y / z).w(Math.max(1, r.width / z)).h(Math.max(1, r.height / z))
      .border_2().border_color(color).bg(fill)
      .when(Boolean(caption), el => el.child(div().absolute().left(r.y < TAG_H + 4 ? 2 : -2).top(r.y < TAG_H + 4 ? 2 : -TAG_H - 2)
        .px(7).h(TAG_H).rounded(4).bg(color).text_size(12).font_semibold().text_color("#FFFFFF").flex().items_center().child(caption)));
  }

  // The numbered tags, placed by tagSpots like on the saved screenshot.
  tags() {
    const z = settings().zoom ?? 1;
    return tagSpots(this.items.map(item => item.rect)).map((spot, i) =>
      div().absolute().left(spot.x / z).top(spot.y / z).w(TAG_W).h(TAG_H).rounded(4).bg(colorOf(i))
        .text_size(13).font_semibold().text_color("#FFFFFF").flex().items_center().justify_center().child(String(i + 1)));
  }

  panel(t) {
    const stop = (_e, cx) => cx.stop_propagation();
    const button = (id, label, primary, onClick) => div().id(id).px(12).h(30).rounded(7).flex().items_center().text_size(12.5).cursor_pointer()
      .bg(primary ? t.solid : t.raised).text_color(primary ? t.solid_foreground : t.foreground).border_1().border_color(primary ? t.solid : t.input)
      .hover(s => s.opacity(0.88)).on_mouse_down("left", stop).on_click(onClick).child(label);
    return v_flex().id("inspect-panel").w(560).gap(8).p(14).rounded(12).bg(t.popover).border_1().border_color(t.input).shadow_lg().cursor_default()
      .on_mouse_down("left", stop).on_mouse_up("left", stop)
      .child(h_flex().gap(8).items_center()
        .child(div().text_color(RED).font_semibold().text_size(13).child("檢查模式"))
        .child(div().flex_1().text_size(11.5).text_color(t.dim).child("點一下選區塊、拖曳框選，可以選多個 · Esc 離開不存")))
      .when(this.items.length > 0, el => el.child(v_flex().gap(3).children(this.items.map((item, i) =>
        h_flex().id(`inspect-item-${i}`).gap(8).items_center().text_size(12)
          .child(div().w(20).h(18).rounded(4).bg(colorOf(i)).text_color("#FFFFFF").font_semibold().flex().items_center().justify_center().child(String(i + 1)))
          .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(item.block ? describe(item.block) : "框選範圍"))
          .child(div().id(`inspect-remove-${i}`).px(6).text_color(t.dim).cursor_pointer().hover(s => s.text_color(t.foreground))
            .on_mouse_down("left", stop).on_click((_e, cx) => this.remove(i, cx)).child("×"))))))
      .child(Input.new(this.instruction).h(36).px(10).rounded(8).border_1().border_color(t.accent).bg(t.background).text_size(13).text_color(t.foreground))
      .child(div().w_full().min_w(0).whitespace_normal().line_height("16px").text_size(11.5).text_color(t.dim).child(this.items.length
        ? "用編號寫要做的事，例如「1 放到 2 上面」· Enter 完成（中文輸入法先按一次確認文字）"
        : "先在畫面上選至少一個地方"))
      .when(this.items.length > 0, el => el.child(h_flex().w_full().gap(8).justify_end()
        .child(button("inspect-clear", "清除", false, (_e, cx) => { this.items = []; cx.notify(); }))
        .child(button("inspect-save", "完成並複製 prompt", true, (_e, cx) => this.save(cx)))));
  }

  render() {
    const p = props() ?? {};
    if (!p.phase) return div();
    // A leftover from an earlier open (or from before a reload) closes itself.
    if (!this.current() && !checking()) { closeOverlay(p.overlay); return div(); }
    const t = theme();
    const root = div().id("inspect").size_full().relative()
      .on_size_change((size, cx) => { this.size = size; cx.notify(); });
    if (this.saving) return root;
    const z = settings().zoom ?? 1;
    return root.track_focus(this.handle).cursor_crosshair().bg("#00000014")
      .on_key_down((e, cx) => {
        if (e.key !== "escape") return;
        cx.stop_propagation();
        setShared(SESSION, null);
        closeOverlay(p.overlay);
      })
      .on_mouse_move((e, cx) => this.move(e, cx))
      // A press the mod doesn't stop drags the whole window overlay away.
      .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); const { x, y } = e.position; this.drag = { x, y }; this.box = { x, y, width: 0, height: 0 }; cx.notify(); })
      .on_mouse_up("left", (e, cx) => this.release(e, cx))
      .children(this.items.map((item, i) => this.frame(item.rect, colorOf(i), colorOf(i) + "1C", null)))
      .children(this.tags())
      .when(Boolean(this.hovered) && !this.drag, el => el.child(this.frame(this.hovered.rect, t.accent, t.accent + "14", describe(this.hovered))))
      .when(Boolean(this.drag && this.box), el => el.child(this.frame(this.box, RED, RED + "22", null)))
      .child(h_flex().absolute().left(0).bottom(44 / z).w_full().justify_center().child(this.panel(t)));
  }
}
