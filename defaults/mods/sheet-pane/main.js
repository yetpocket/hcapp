import { View, div, svg, image } from "gpui-kit";
import { Button, h_flex } from "gpui-base";
import { panes, props, run, theme, home } from "herdr";

const cleanTitle = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();

function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

function folder(cwd) {
  if (!cwd) return "";
  const h = home();
  return cwd === h ? "~" : cwd.startsWith(h + "/") ? "~" + cwd.slice(h.length) : cwd;
}

function paneLabel(p) {
  if (p.name) return { primary: p.name, sub: null };
  const prog = p.program?.name ?? null;
  const raw = p.title && p.title !== p.terminal && !/^t\d+$/.test(p.title) ? p.title : null;
  const live = cleanTitle(raw);
  const isPath = raw ? /^[~/]|^[A-Za-z]:\\/.test(raw.replace(/^[^\p{L}\p{N}~/]+/u, "")) : false;
  const telling = Boolean(
    live &&
    live !== p.terminal &&
    live !== prog &&
    !isPath &&
    !live.includes("@") &&
    live.toLowerCase() !== (p.program?.key ?? "").toLowerCase(),
  );
  if (p.program?.agent && telling) {
    return { primary: live, sub: prog };
  }
  if (p.program?.shell) return { primary: prog || "Shell", sub: null };
  return { primary: prog || raw || p.mod || "Terminal", sub: null };
}

function programInk(theme, background) {
  const rgb = [1, 3, 5].map(i => parseInt(background.slice(i, i + 2), 16));
  const linear = channel => {
    const srgb = channel / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  };
  const light = 0.2126 * linear(rgb[0]) + 0.7152 * linear(rgb[1]) + 0.0722 * linear(rgb[2]);
  const black = (light + 0.05) / 0.05;
  const white = 1.05 / (light + 0.05);
  const ink = black >= white ? 0 : 255;
  const mix = weight => "#" + rgb.map(channel =>
    Math.round(channel + (ink - channel) * weight).toString(16).padStart(2, "0")
  ).join("");
  const foreground = mix(1);
  return {
    ...theme, foreground, muted: foreground, dim: mix(0.78), hover: mix(0.12),
    accent: foreground, working: foreground, blocked: foreground, done: foreground,
  };
}

export default class Pane extends View {
  init() { this.hovered = false; }

  button(t, id, icon, label, command, args, subtle = false) {
    return Button.new(id)
      .p(3)
      .rounded(4)
      .text_color(t.dim)
      .when(subtle, el => el.opacity(0.45))
      .hover((s) => s.bg(t.hover).text_color(t.foreground).opacity(1))
      .focus((s) => s.bg(t.selected).text_color(t.foreground).opacity(1))
      .accessibility_label(label)
      .tooltip(label)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        run(command, args);
      })
      .child(svg(`mods/pane/${icon}.svg`).size(14));
  }

  render() {
    const pane = props()?.pane;
    const all = panes();
    const p = all.find(p => p.pane === pane);
    if (!p) return div();
    const base = theme();
    const background = p.program_background;
    const t = background ? programInk(base, background) : base;
    const { primary: name, sub } = paneLabel(p);
    const pic = icon(p.program, 14, p.focused ? t.foreground : t.dim);
    const st = p.status;
    const pathText = folder(p.cwd);
    const locationText = p.branch ? `${pathText} · ${p.branch}` : pathText;
    const locationTip = p.branch ? `${p.cwd || pathText}\nBranch: ${p.branch}` : (p.cwd || pathText);
    const showControls = this.hovered || p.focused;
    const subtle = !this.hovered;
    return h_flex()
      .id(`pane-head-${pane}`)
      .size_full()
      .px(14)
      .gap(8)
      .items_center()
      .when(!background, el => el.bg(t.background))
      .text_size(12.5)
      .on_hover((hovered, cx) => { this.hovered = hovered; cx.notify(); })
      .on_click(() => run("pane.focus", { pane }))
      .when(Boolean(pic), (el) => el.child(div().flex_none().opacity(p.focused || background ? 1 : 0.6).child(pic)))
      .child(div().flex_none().truncate().max_w(260).font_medium().text_color(p.focused ? t.foreground : t.muted).tooltip(sub ? `${name} (${sub})` : name).child(name))
      .when(Boolean(sub), el => el.child(div().flex_none().px(5).py(1).rounded(4).bg(t.raised).text_size(10.5).text_color(t.dim).child(sub)))
      .when(p.zoomed, el => el.child(h_flex().id(`ph-zoomed-${pane}`).flex_none().h(20).px(7).gap(5).items_center().rounded(6)
        .bg(t.accent + "24").text_size(11).font_medium().text_color(t.accent).cursor_pointer()
        .hover(s => s.bg(t.accent + "38")).tooltip("Show all panes")
        .on_click((_e, cx) => { cx.stop_propagation(); run("pane.zoom", { pane }); })
        .child(svg("mods/pane/unzoom.svg").size(12))
        .child(`Zoomed · ${all.filter(o => o.tab === p.tab).length} panes`)))
      .child(div().flex_1().min_w(0).truncate().text_color(t.dim).when(Boolean(locationTip), el => el.tooltip(locationTip)).child(locationText))
      .when(st === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
      .when(st === "blocked", el => el.child(div().flex_none().px(6).h(18).flex().items_center().rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).child("Needs you")))
      .when(st === "done", el => el.child(div().size(7).flex_none().rounded(4).bg(t.done)))
      .when(showControls, el => el
        .child(this.button(t, `ph-r-${pane}`, "split-right", "Split pane right", "pane.split", { direction: "right", pane }, subtle))
        .child(this.button(t, `ph-d-${pane}`, "split-down", "Split pane down", "pane.split", { direction: "down", pane }, subtle))
        .child(this.button(t, `ph-z-${pane}`, p.zoomed ? "unzoom" : "zoom", p.zoomed ? "Unzoom pane" : "Zoom pane", "pane.zoom", { pane }, subtle))
        .child(this.button(t, `ph-x-${pane}`, "close", "Close pane", "pane.close", { pane }, subtle)));
  }
}
