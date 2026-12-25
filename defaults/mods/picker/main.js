// Go to a tab. Drops from the Terminals layout's space chip (popup, at: "top")
// or opens as the unified task switcher. Spaces with something that needs you
// come first, quiet spaces (no agent running) fold into "earlier". Type to filter,
// click filter chips (All / Needs you / Working / Done / Here), ↑/↓ and Enter to
// go, ctrl+d to close a tab, Esc to leave.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { agents, panes, spaces, terminals, run, hc, theme, settings, props, closeOverlay, openOverlay, shared, setShared, layout } from "herdr";

function isChatViewShown() {
  try {
    const find = (n) => !n || typeof n !== "object" ? null : (n.id === "work-mode" ? n : (n.children ?? []).reduce((a, c) => a || find(c), null));
    const node = typeof layout === "function" ? find(layout()) : null;
    if (node) return node.active === "chat";
  } catch {}
  return typeof shared !== "function" || shared("work.mode") !== "main";
}

const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };
const cleanTitle = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();

function visibleTabName(tab, lead) {
  const prog = lead?.program?.name;
  const modTitle = !prog && lead ? (lead.title || lead.mod || null) : null;
  const base = tab.named ? tab.name : (prog ?? modTitle ?? tab.name ?? "Terminal");
  if (!lead?.program?.agent) return base;
  const live = cleanTitle(lead.title);
  const isPath = /^[~/]|^[A-Za-z]:\\/.test((lead.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== lead.terminal && live !== prog && !isPath && !live.includes("@") && live.toLowerCase() !== lead.program.key;
  return (tab.name === prog || !tab.named) && telling ? live : base;
}

// Space colors, kept by space id in shared "space.colors": a theme
// color name ("ansi6") or a picked #rrggbb. A space seen without one gets
// the theme color fewest spaces use, once; every mod does the same in the
// same order, so they agree, and adding or renaming spaces moves nothing.
const PROJECT_COLORS = ["ansi6", "ansi3", "ansi4", "ansi5", "ansi2", "ansi1"];
function spaceColors() {
  const ids = new Set(spaces().map((p) => p.id));
  const kept = Object.fromEntries(Object.entries(shared("space.colors") ?? {}).filter(([id]) => ids.has(id)));
  let changed = Object.keys(kept).length !== Object.keys(shared("space.colors") ?? {}).length;
  for (const p of spaces()) {
    if (kept[p.id] || p.name === "~") continue;
    const uses = (c) => Object.values(kept).filter((v) => v === c).length;
    kept[p.id] = PROJECT_COLORS.reduce((best, c) => (uses(c) < uses(best) ? c : best));
    changed = true;
  }
  if (changed) setShared("space.colors", kept);
  return kept;
}
function spaceColor(t, p) {
  if (p.name === "~") return t.dim;
  const c = spaceColors()[p.id] ?? PROJECT_COLORS[0];
  return c.startsWith("#") ? c : (MARK[c] ?? t[c]);
}

// Keep the whole leading emoji in the avatar (same rule in spaces and picker).
// Newer pictographs such as 🖥 may be drawn as emoji without VS16. A trailing
// selector, modifier or joiner can signal that we matched only part of a glyph.
const EMOJI = /^(?:[#*0-9]️?⃣|\p{Regional_Indicator}{2}|(?:\p{Emoji_Presentation}|(?=[\u{1F000}-\u{1FFFF}])\p{Extended_Pictographic}|\p{Extended_Pictographic}(?=️)|\p{Emoji_Modifier_Base}(?=\p{Emoji_Modifier}))️?[\p{Emoji_Modifier}\u{E0020}-\u{E007F}]*(?:‍\p{Extended_Pictographic}️?\p{Emoji_Modifier}?)*)(?![\p{Grapheme_Extend}\p{Emoji_Modifier}‍])/u;
function spaceAvatar(name) {
  return EMOJI.exec(name)?.[0] ?? ([...name][0]?.toUpperCase() ?? "?");
}

const FILTERS = [
  { id: "all", label: "All" },
  { id: "blocked", label: "Needs you" },
  { id: "working", label: "Working" },
  { id: "done", label: "Done" },
  { id: "here", label: "This space" },
];

export default class Picker extends View {
  init(_props, cx) {
    this.filter = "";
    this.scope = "all";
    this.input = InputState.new({ placeholder: "Find task, space, path, machine or agent…" });
    this.input.on("change", (_e, cx) => {
      this.filter = this.input.value();
      this.at = this.filter ? Math.max(0, this.rows().filter(r => r.kind !== "head").findIndex(r => r.kind === "ctx")) : 0;
      cx.notify();
    });
    this.input.on("submit", (_e, cx) => this.go(this.rows().filter(r => r.kind !== "head")[this.at], cx));
    this.input.focus();
    cx.timer.after(600, () => this.input.focus());
    this.at = null;
    this.scroll = 0;
    this.showEarlier = false;
    this.machines = [];
    this.handle = cx.focus_handle();
    cx.spawn(async (cx) => {
      try {
        const r = await hc(["machine", "ls", "--json"]);
        if (r.code === 0) this.machines = (JSON.parse(r.stdout).machines ?? []).filter((m) => m.state === "connected" && !m.temporary).map((m) => m.name);
      } catch {}
      cx.notify();
    });
  }

  close() {
    closeOverlay(props().overlay);
  }

  setScope(scope, cx) {
    this.scope = scope;
    this.at = 0;
    this.scroll = 0;
    this.input.focus();
    cx.notify();
  }

  chatByTab() {
    const list = shared("chat.agents");
    const map = new Map();
    if (!Array.isArray(list)) return map;
    for (const a of list) {
      if (!a || !a.chat || !a.tab) continue;
      const prev = map.get(a.tab);
      if (!prev || a.focused || (a.seq ?? 0) > (prev.seq ?? 0)) map.set(a.tab, a);
    }
    return map;
  }

  rows() {
    const f = this.filter.trim().toLowerCase();
    const scope = this.scope ?? "all";
    const all = agents();
    const chatByTab = this.chatByTab();
    const allPanes = typeof panes === "function" ? panes() : [];
    const live = terminals().filter((x) => x.state === "live");
    const rank = { blocked: 4, done: 3, working: 2 };
    const teamOf = (addrs) => {
      let n = 0;
      const walk = (a) => live.filter((x) => x.parent === a).forEach((k) => (n++, walk(k.address)));
      addrs.forEach(walk);
      return n;
    };
    const groups = spaces().map((w) => {
      const ctxs = (w.tabs ?? [])
        .map((ctx) => {
          const mine = all.filter((a) => a.tab === ctx.id);
          const chatAgent = chatByTab.get(ctx.id) ?? null;
          const programList = chatAgent ? [chatAgent] : mine;
          const lead = allPanes.find((p) => p.tab === ctx.id && p.program?.agent) ?? allPanes.find((p) => p.tab === ctx.id) ?? mine[0];
          const displayName = chatAgent && !lead
            ? (ctx.named && ctx.name ? ctx.name : chatAgent.title || ctx.name || "Chat")
            : visibleTabName(ctx, lead);
          const cwd = lead?.cwd || chatAgent?.cwd || w.folder || "";
          const status = chatAgent ? chatAgent.status : ctx.status;
          return { w, ctx, status, chatAgent, programList, mine, lead, displayName, cwd, team: teamOf(mine.map((a) => a.address)) };
        })
        .filter((c) => {
          if (scope === "here" && !c.w.active) return false;
          if (scope === "blocked" && c.status !== "blocked") return false;
          if (scope === "working" && c.status !== "working") return false;
          if (scope === "done" && c.status !== "done") return false;
          if (!f) return true;
          const haystack = [
            w.name,
            w.machine || "local",
            w.folder || "",
            c.ctx.name,
            c.displayName,
            c.cwd,
            ...c.mine.map((a) => a.program?.name ?? ""),
            ...c.mine.map((a) => a.title ?? ""),
            ...(c.chatAgent ? [c.chatAgent.program?.name ?? "", c.chatAgent.title ?? "", c.chatAgent.tab_name ?? ""] : []),
          ].join(" ").toLowerCase();
          return haystack.includes(f);
        });
      const status = ctxs.reduce((best, c) => (rank[c.status] ?? 0) > (rank[best] ?? 0) ? c.status : best, w.status ?? null);
      return { w, status, ctxs };
    });
    const scoped = scope !== "all";
    const busy = groups.filter((p) => (scoped || p.status) && p.ctxs.length);
    const quiet = scoped ? [] : groups.filter((p) => !p.status && p.ctxs.length);
    busy.sort((a, b) => (b.status === "blocked") - (a.status === "blocked"));
    const out = [];
    const add = (p) => {
      out.push({ kind: "head", w: p.w });
      for (const c of p.ctxs) out.push({ kind: "ctx", ...c });
    };
    busy.forEach(add);
    if (quiet.length) {
      out.push({ kind: "earlier", count: quiet.length });
      if (this.showEarlier || f) quiet.forEach(add);
    }
    out.push({ kind: "new" });
    out.push({ kind: "space", machine: null });
    for (const m of this.machines) out.push({ kind: "space", machine: m });
    return out;
  }

  go(r, cx) {
    if (!r) return;
    if (r.kind === "earlier") {
      this.at = this.rows().filter(r => r.kind !== "head").findIndex(r => r.kind === "earlier");
      this.showEarlier = !this.showEarlier;
      this.input.focus();
      cx.notify();
      return;
    }
    this.close();
    if (r.kind === "ctx") {
      if (r.chatAgent) {
        const a = r.chatAgent;
        if (shared("external.preview")) setShared("external.preview", null);
        if (a.space && spaces().some((s) => s.id === a.space)) run("space.select", { id: a.space });
        setShared("chat.focusAgent", {
          threadId: a.threadId,
          scopeKey: a.scopeKey,
          tabId: a.tab,
          spaceId: a.space,
          at: Date.now(),
        });
        run("tab.select", { id: r.ctx.id });
        run("layout.select", { stack: "work-mode", child: "chat" });
        setShared("work.mode", "chat");
        run("chat.focusAgent");
      } else {
        const preferChat = shared("work.tabModes")?.[r.ctx.id] === "chat";
        run("tab.select", { id: r.ctx.id });
        if (preferChat) {
          run("layout.select", { stack: "work-mode", child: "chat" });
          setShared("work.mode", "chat");
          run("chat.focus");
        } else if (shared("work.mode") === "chat") {
          run("layout.select", { stack: "work-mode", child: "main" });
          setShared("work.mode", "main");
        }
      }
    } else if (r.kind === "new") run("tab.new");
    else if (r.kind === "space") run("space.new", { machine: r.machine ?? "" });
  }

  glyph(t, st) {
    if (st === "working") return svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900);
    return div().w(12).flex_none().text_color(t[st] ?? t.dim).child(st === "idle" ? "○" : st ? "●" : "·");
  }

  render() {
    const t = theme();
    const rows = this.rows();
    const pickable = rows.filter((r) => r.kind !== "head");
    // Opens on where you are.
    if (this.at === null) this.at = Math.max(0, pickable.findIndex((r) => r.kind === "ctx" && r.w.active && r.ctx.active));
    this.at = Math.max(0, Math.min(this.at, pickable.length - 1));
    const sel = pickable[this.at];
    // One continuous strip: each row (and the group title before it) at a fixed
    // y. Scrolling moves the strip only as far as it takes to keep the selected
    // row in view, so the arrows can't run the selection off the list.
    const H = { head: 29, earlier: 35, new: 36, ctx: 32, space: 32 };
    const tops = [];
    let y = 0;
    rows.forEach((r) => { tops.push(y); y += H[r.kind] ?? 32; });
    const total = y;
    const height = Math.min(320, this.listHeight ?? 320);
    const fixed = total > height;
    const maxScroll = Math.max(0, total - height);
    this.scroll = Math.max(0, Math.min(this.scroll, maxScroll));
    const si = rows.indexOf(sel);
    if (si >= 0) {
      if (tops[si] < this.scroll) this.scroll = tops[si];
      if (tops[si] + (H[sel.kind] ?? 32) > this.scroll + height) this.scroll = tops[si] + (H[sel.kind] ?? 32) - height;
    }
    const place = (el, i) =>
      fixed
        ? el.absolute().left(0).right(0).top(tops[i] - this.scroll).bottom(height - (tops[i] + (H[rows[i].kind] ?? 32) - this.scroll))
        : el;
    const visible = (i) => !fixed || (tops[i] + (H[rows[i].kind] ?? 32) > this.scroll && tops[i] < this.scroll + height);

    const row = (r) => {
      if (r.kind === "head") {
        return h_flex()
          .px(10)
          .pt(10)
          .pb(3)
          .gap(8)
          .items_center()
          .text_size(11)
          .font_semibold()
          .text_color(t.dim)
          .child(h_flex().size(18).rounded(5).bg(spaceColor(t, r.w)).items_center().justify_center().text_size(10.5).font_bold().text_color("#ffffff").child(spaceAvatar(r.w.name)))
          .child(r.w.name)
          .when(Boolean(r.w.machine), el => el.child(div().text_size(10).text_color(t.dim).child(`· ${r.w.machine}`)));
      }
      if (r.kind === "earlier") {
        return h_flex()
          .id("pk-earlier")
          .mt(6)
          .px(10)
          .py(6)
          .border_t(1)
          .border_color(t.border)
          .text_size(12)
          .text_color(t.dim)
          .cursor_pointer()
          .when(r === sel, (el) => el.bg(t.hover).text_color(t.foreground))
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => this.go(r, cx))
          .child(`earlier: ${r.count} quiet space${r.count > 1 ? "s" : ""} ${this.showEarlier ? "▴" : "▾"}`);
      }
      const on = r === sel;
      if (r.kind === "new" || r.kind === "space") {
        const label = r.kind === "new" ? "new tab" : r.machine ? `new space on ${r.machine}` : "new space";
        return h_flex()
          .id(r.kind === "new" ? "pk-new" : `pk-space-${r.machine ?? "here"}`)
          .mx(4)
          .when(r.kind === "new", (el) => el.mt(4))
          .px(10)
          .h(32)
          .items_center()
          .rounded(7)
          .gap(8)
          .text_color(t.muted)
          .cursor_pointer()
          .when(on, (el) => el.bg(t.hover))
          .hover((s) => s.bg(t.hover))
          .on_click(() => this.go(r))
          .child(div().w(12).child("+"))
          .child(label);
      }
      const who = r.chatAgent
        ? (r.chatAgent.program?.name ?? r.chatAgent.title ?? "chat")
        : r.mine.map((a) => a.program?.name ?? "agent").join(" · ");
      const here = r.w.active && r.ctx.active;
      return h_flex()
        .id(`pk-${r.ctx.id}`)
        .mx(4)
        .px(10)
        .h(32)
        .rounded(7)
        .gap(10)
        .items_center()
        .cursor_pointer()
        .when(on, (el) => el.bg(t.hover))
        .hover((s) => s.bg(t.hover))
        .when(Boolean(r.cwd), el => el.tooltip(`${r.w.name} › ${r.displayName}\n${r.cwd}`))
        .on_click(() => this.go(r))
        .child(this.glyph(t, r.status))
        .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).when(here, (d) => d.font_semibold()).child(r.displayName))
        .when(Boolean(r.ctx.settled), (el) => el.child(div().px(4).rounded(4).bg(t.raised).text_size(10).text_color(t.dim).child("settled")))
        .when(r.status === "blocked", (el) => el.child(div().text_size(11).font_medium().text_color(t.blocked).child("needs you")))
        .when(r.status === "done", (el) => el.child(div().text_size(11).text_color(t.done).child("done · unseen")))
        .child(div().text_size(11).text_color(t.dim).child(who + (r.team ? `  +${r.team}` : "")));
    };

    const allTabs = spaces().flatMap(w => w.tabs ?? []);
    const chatByTab = this.chatByTab();
    const statuses = allTabs.map(c => chatByTab.get(c.id)?.status ?? c.status);
    const counts = {
      blocked: statuses.filter(s => s === "blocked").length,
      working: statuses.filter(s => s === "working").length,
      done: statuses.filter(s => s === "done").length,
    };

    return v_flex()
      .id("picker")
      .track_focus(this.handle)
      .w_full()
      .min_h(0)
      .p(18)
      .gap(10)
      .bg(t.popover)
      .text_size(13)
      .on_key_down((e, cx) => {
        const k = e.key;
        if (k === "escape") return this.close();
        if (k === "down") this.at = (this.at + 1) % pickable.length;
        else if (k === "up") this.at = (this.at + pickable.length - 1) % pickable.length;
        else if (k === "d" && e.modifiers.control) {
          if (sel?.kind === "ctx") {
            this.close();
            if (sel.chatAgent) {
              setShared("chat.closeAgent", {
                threadId: sel.chatAgent.threadId,
                scopeKey: sel.chatAgent.scopeKey,
                tabId: sel.chatAgent.tab,
                at: Date.now(),
              });
              if (isChatViewShown()) run("chat.closeAgent");
            } else run("tab.close", { id: sel.ctx.id });
          }
        } else return;
        cx.stop_propagation();
        cx.notify();
      })
      .child(h_flex().items_center().child(div().flex_1().text_size(15).font_semibold().text_color(t.foreground).child("Switch task…")).child(div().id("picker-esc").px(6).py(2).rounded(5).text_size(11).text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(() => this.close()).child("Esc")))
      .child(
        h_flex().h(36).flex_none().px(10).gap(8).items_center().rounded(9).border_1().border_color(t.accent).bg(t.background)
          .child(svg("mods/workspace-chrome/search.svg").size(15).text_color(t.dim))
          .child(Input.new(this.input).flex_1().h_full().text_size(12.8).text_color(t.foreground)),
      )
      .child(
        h_flex().id("pk-filters").flex_none().gap(5).items_center().children(
          FILTERS.map(chip => {
            const active = (this.scope ?? "all") === chip.id;
            const n = counts[chip.id];
            return h_flex().id(`pk-filter-${chip.id}`).h(24).px(8).gap(4).items_center().rounded(6).cursor_pointer()
              .text_size(11.5)
              .when(active, el => el.bg(t.selected).text_color(t.foreground).font_medium())
              .when(!active, el => el.bg(t.raised).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)))
              .on_click((_e, cx) => this.setScope(chip.id, cx))
              .child(chip.label)
              .when(typeof n === "number" && n > 0, el => el.child(div().text_size(10.5).text_color(chip.id === "blocked" ? t.blocked : t.dim).child(String(n))));
          }),
        ),
      )
      .child(
        v_flex()
          .id("pk-list")
          .on_size_change((size, cx) => {
            this.listHeight = size.height / (settings()?.zoom || 1);
            cx.notify();
          })
          .h(Math.min(320, total))
          .min_h(0)
          .mb(6)
          .when(fixed, (el) =>
            el.overflow_hidden().on_scroll_wheel((e, cx) => {
              this.scroll = Math.max(0, Math.min(this.scroll - e.delta.y, maxScroll));
              // The selection follows the wheel, so the next frame doesn't scroll back to it.
              while (this.at < pickable.length - 1 && tops[rows.indexOf(pickable[this.at])] < this.scroll) this.at++;
              while (this.at > 0 && tops[rows.indexOf(pickable[this.at])] + (H[pickable[this.at].kind] ?? 32) > this.scroll + height) this.at--;
              cx.notify();
            }))
          .children(rows.map((r, i) => (visible(i) ? place(row(r), i) : null)).filter(Boolean)),
      );
  }
}
