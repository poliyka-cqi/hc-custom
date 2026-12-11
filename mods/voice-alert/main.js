// A switch for the voice that says "需要你處理一下" when an agent needs you: on, Herdr's
// "blocked" sound (settings.json sounds.blocked) is this mod's needs-you.mp3; off, the
// setting goes and Herdr's own sound is back. Opened from the command palette.
import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { appHome, checking, closeOverlay, playSound, props, readTextFile, theme, writeTextFile } from "herdr";

const VOICE = "mods/voice-alert/needs-you.mp3"; // relative to ~/.config/herdr-app
const SETTINGS = () => appHome() + "/settings.json";

export default class VoiceAlert extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.handle.focus();
    if (checking()) return;
    this.load(cx);
  }

  load(cx) {
    cx.spawn(async c => {
      try {
        this.text = await readTextFile(SETTINGS());
        const sounds = JSON.parse(this.text ?? "{}").sounds ?? {};
        this.on = sounds.blocked === VOICE;
        this.muted = sounds.enabled === false;
        this.other = sounds.blocked && sounds.blocked !== VOICE ? sounds.blocked : null;
        this.error = null;
      } catch (e) {
        this.error = "讀不到 settings.json：" + (e?.message ?? e);
      }
      c.notify();
    });
  }

  // Writes the switch into settings.json, only if nobody changed the file since it was read.
  toggle(cx) {
    if (this.text == null || this.busy) return;
    this.busy = true;
    const next = !this.on;
    cx.spawn(async c => {
      try {
        const settings = JSON.parse(this.text);
        settings.sounds = { ...(settings.sounds ?? {}) };
        if (next) settings.sounds.blocked = VOICE;
        else delete settings.sounds.blocked;
        const text = JSON.stringify(settings, null, 2) + "\n";
        await writeTextFile(SETTINGS(), text, this.text);
        this.text = text;
        this.on = next;
        this.other = null;
        this.error = null;
        if (next) playSound(VOICE);
      } catch (e) {
        this.error = "沒有存成功（settings.json 剛被改過？）請再按一次";
        this.load(c);
      } finally {
        this.busy = false;
        c.notify();
      }
    });
  }

  render(cx) {
    const t = theme();
    const p = props() ?? {};
    const button = (id, text, fn, strong) => div().id(id).px(12).py(6).rounded(6)
      .bg(strong ? t.accent : t.raised).text_color(strong ? t.accent_foreground ?? t.background : t.foreground)
      .hover(s => s.bg(strong ? t.accent : t.hover)).cursor_pointer().on_click(fn).child(text);
    const knob = div().size(16).rounded(8).bg(this.on ? t.accent_foreground ?? t.background : t.muted);
    const toggle = h_flex().id("switch").w(40).h(22).flex_none().rounded(11).px(3).items_center()
      .when(this.on, el => el.justify_end()).bg(this.on ? t.accent : t.raised).border(1).border_color(t.border)
      .cursor_pointer().on_click((_e, cx) => this.toggle(cx)).child(knob);
    return v_flex().id("voice-alert").track_focus(this.handle).size_full().p(18).gap(12)
      .bg(t.popover).text_color(t.foreground).text_size(13)
      .on_key_down((e, cx) => {
        if (e.key === "space" || e.key === " " || e.key === "enter") this.toggle(cx);
        else if (e.key === "escape") closeOverlay(p.overlay);
        else return;
        cx.stop_propagation();
      })
      .child(div().text_size(16).font_semibold().child("需要你：人聲提示"))
      .child(div().text_color(t.muted).child("agent 需要你時，用人聲說「需要你處理一下」提醒你。關掉就是 Herdr 原本的提示音。"))
      .child(h_flex().gap(10).items_center()
        .child(toggle)
        .child(div().flex_1().child(this.text == null && !this.error ? "讀取中…" : this.on ? "已開啟" : "已關閉")))
      .when(Boolean(this.muted), el => el.child(div().text_size(12).text_color(t.working ?? t.muted)
        .child("Herdr 的提示音整體是關的（Settings → Alerts），開了這裡也聽不到。")))
      .when(Boolean(this.other), el => el.child(div().text_size(12).text_color(t.muted)
        .child("目前「需要你」用的是另一個音檔，開啟會換成人聲。")))
      .when(Boolean(this.error), el => el.child(div().text_size(12).text_color(t.blocked ?? t.foreground).child(this.error)))
      .child(div().flex_1())
      .child(h_flex().justify_end().gap(8)
        .child(button("play", "試聽", () => playSound(VOICE)))
        .child(button("close", "關閉", () => closeOverlay(p.overlay), true)));
  }
}
