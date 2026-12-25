import { View, div, svg, image } from "gpui-kit";
import { Button, h_flex, Scrollbar, ScrollHandle } from "gpui-base";
import { spaces, panes, agents, terminals, focused, checking, run, openOverlay, theme, window, shared, setShared, layout, settings, nextCommand } from "herdr";
import { SIDEBAR, DEFAULT_SIDEBAR_WIDTH, expanded, findNode, railWidth, sidebarMode, sidebarWidthKey, resizeSidebar, rememberWidth, toggleSidebar, hideSidebar, showSidebar } from "./sidebar.js";


// Same as the agents mod: drops a status glyph, keeps a leading bracket or quote.
const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();
const TAB_HEIGHT = 35;

// A tab Herdr named (unnamed, or after its program) follows its agent's live
// title, as the sidebar does; a name the person gave stays.
function label(tab, lead) {
  const prog = lead?.program?.name;
  const modTitle = !prog && lead ? (lead.title || lead.mod || null) : null;
  const base = tab.named ? tab.name : (prog ?? modTitle ?? "Terminal");
  if (!lead?.program?.agent) return base;
  const live = clean(lead.title);
  // clean() would strip a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((lead.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== lead.terminal && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== lead.program.key;
  return (tab.name === prog || !tab.named) && telling ? live : base;
}

// Black or white text, whichever reads better on a program's background.
function inkOn(hex) {
  const lin = v => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  const [r, g, b] = [1, 3, 5].map(i => lin(parseInt(hex.slice(i, i + 2), 16)));
  const light = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return (light + 0.05) / 0.05 >= 1.05 / (light + 0.05) ? "#000000" : "#ffffff";
}

function mix(background, foreground, weight) {
  return "#" + [1, 3, 5].map(i => {
    const base = parseInt(background.slice(i, i + 2), 16);
    const ink = parseInt(foreground.slice(i, i + 2), 16);
    return Math.round(base + (ink - base) * weight).toString(16).padStart(2, "0");
  }).join("");
}

function shownPanel(panel, body) {
  return panel && !panel.hidden ? body?.active ?? null : null;
}

function savedPanels() {
  try {
    const panels = JSON.parse(localStorage.getItem("panels") ?? "{}");
    if (panels && typeof panels === "object" && !Array.isArray(panels)) return panels;
  } catch {}
  return {};
}

function liveNeedsYou() {
  const out = [];
  const seen = new Set();
  for (const a of agents()) {
    if (a.status === "blocked" && !seen.has(a.address)) {
      seen.add(a.address);
      out.push({ kind: "agent", id: a.address, terminal: a.address, pane: a.pane, label: a.tab_name || a.space_name || a.address });
    }
  }
  for (const k of terminals()) {
    if (k.state === "live" && k.parent && (k.status === "blocked" || k.status === "error") && !seen.has(k.address)) {
      seen.add(k.address);
      out.push({ kind: "helper", id: k.address, terminal: k.address, label: k.name || k.program?.name || k.address });
    }
  }
  const chat = shared("chat.agents");
  if (Array.isArray(chat)) {
    for (const a of chat) {
      if (a && a.chat && a.status === "blocked" && a.address && !seen.has(a.address)) {
        seen.add(a.address);
        out.push({ kind: "chat", id: a.address, agent: a, label: a.title || a.space_name || "Chat" });
      }
    }
  }
  const external = shared("attention.externalNeedsYou");
  if (Array.isArray(external)) {
    for (const item of external) {
      if (item?.id && !seen.has(item.id)) {
        seen.add(item.id);
        out.push(item);
      }
    }
  }
  return out;
}

function focusChatAgent(a) {
  if (!a?.threadId) return;
  if (shared("external.preview")) setShared("external.preview", null);
  setShared("chat.focusAgent", {
    threadId: a.threadId,
    scopeKey: a.scopeKey,
    tabId: a.tab,
    spaceId: a.space,
    at: Date.now(),
  });
  if (a.space && spaces().some(s => s.id === a.space)) run("space.select", { id: a.space });
  if (a.tab) run("tab.select", { id: a.tab });
  run("layout.select", { stack: "work-mode", child: "chat" });
  setShared("work.mode", "chat");
  run("chat.focusAgent");
}

function savedTabModes() {
  try {
    const raw = JSON.parse(localStorage.getItem("work.tabModes") ?? "{}");
    if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
  } catch {}
  return {};
}

function writeTabModes(modes) {
  if (checking()) return;
  try { localStorage.setItem("work.tabModes", JSON.stringify(modes)); } catch {}
  try { setShared("work.tabModes", modes); } catch {}
}

export default class Tabs extends View {
  init(_props, cx) {
    this.pressed = null;
    this.scroll = ScrollHandle.new();
    this.swipe = { acc: 0, steps: 0, at: 0, last: 0 };
    this.extSavedPanel = undefined;
    if (!checking()) {
      const initial = savedTabModes();
      if (Object.keys(initial).length) setShared("work.tabModes", initial);
    }
    if (!checking() && cx && typeof nextCommand === "function") {
      cx.spawn(async cx => {
        for (;;) {
          const cmd = await nextCommand();
          if (!cmd) break;
          this.handleCommand(cmd, cx);
        }
      });
    }
  }

  tabModes() {
    const fromShared = shared("work.tabModes");
    if (fromShared && typeof fromShared === "object" && !Array.isArray(fromShared)) return fromShared;
    return savedTabModes();
  }

  setTabMode(tabId, mode) {
    if (!tabId) return;
    const next = { ...this.tabModes(), [tabId]: mode === "chat" ? "chat" : "main" };
    writeTabModes(next);
  }

  handleCommand(cmd, cx) {
    const space = spaces().find(p => p.active);
    const activeTabId = space?.tabs?.find(t => t.active)?.id ?? null;
    const root = layout();
    const panel = findNode(root, "panel");
    const body = findNode(root, "panel-body");
    const curPanel = shownPanel(panel, body);
    const ext = shared("external.preview");
    const hasExt = Boolean(ext && typeof ext === "object" && ext.key && ext.sessionId);
    if (cmd === "next_needs_you") {
      this.jumpNextNeedsYou();
    } else if (cmd === "mode_chat") {
      if (hasExt) setShared("external.preview", null);
      if (activeTabId) this.setTabMode(activeTabId, "chat");
      run("layout.select", { stack: "work-mode", child: "chat" });
      setShared("work.mode", "chat");
      run("chat.focus");
    } else if (cmd === "focus_chat_agent") {
      if (hasExt) setShared("external.preview", null);
      run("layout.select", { stack: "work-mode", child: "chat" });
      setShared("work.mode", "chat");
      run("chat.focus");
    } else if (cmd === "mode_terminal") {
      if (hasExt) setShared("external.preview", null);
      if (activeTabId) this.setTabMode(activeTabId, "main");
      run("layout.select", { stack: "work-mode", child: "main" });
      setShared("work.mode", "main");
    } else if (cmd === "toggle_changes") {
      if (hasExt) return;
      this.choosePanel(space, curPanel === "changes" ? null : "changes", cx);
    } else if (cmd === "toggle_files") {
      if (hasExt) return;
      this.choosePanel(space, curPanel === "files" ? null : "files", cx);
    }
    cx.notify();
  }

  jumpNextNeedsYou() {
    const items = liveNeedsYou();
    if (!items.length) return;
    const f = focused();
    const extKey = shared("external.preview")?.key ?? null;
    const chatList = shared("chat.agents");
    const activeChat = Array.isArray(chatList) ? chatList.find(a => a && a.chat && a.focused) : null;
    const curIdx = extKey
      ? items.findIndex(item => item.kind === "external" && item.id === `ext:${extKey}`)
      : activeChat
        ? items.findIndex(item => item.kind === "chat" && item.id === activeChat.address)
        : items.findIndex(item => (item.pane && item.pane === f?.pane) || (item.terminal && item.terminal === f?.terminal));
    const next = items[(curIdx + 1) % items.length];
    if (!next) return;
    if (next.kind === "chat" && next.agent) {
      focusChatAgent(next.agent);
      return;
    }
    if (next.kind === "external" && next.agent) {
      setShared("external.preview", next.agent);
      run("layout.select", { stack: "work-mode", child: "external-preview" });
      return;
    }
    if (shared("external.preview")) {
      setShared("external.preview", null);
    }
    if (next.kind === "helper") {
      run("layout.select", { stack: "work-mode", child: "main" });
      setShared("work.mode", "main");
      run("terminal.peek", { terminal: next.terminal });
    } else {
      const targetTab = (agents() ?? []).find(a => (next.pane && a.pane === next.pane) || (next.terminal && a.address === next.terminal))?.tab ?? null;
      const mode = targetTab && this.tabModes()[targetTab] === "chat" ? "chat" : "main";
      run("layout.select", { stack: "work-mode", child: mode });
      setShared("work.mode", mode);
      if (next.pane) run("pane.focus", { pane: next.pane });
      else if (next.terminal) run("agent.focus", { terminal: next.terminal });
      if (mode === "chat") run("chat.focus");
    }
  }

  savePanel(space, value) {
    const panels = savedPanels();
    if (checking() || panels[space] === value) return;
    localStorage.setItem("panels", JSON.stringify({ ...panels, [space]: value }));
  }

  showPanel(value, cx) {
    const pending = { want: value };
    this.pending = pending;
    // The commands and a reset can both land before the next paint.
    cx.timer.after(1000, cx => {
      if (this.pending !== pending) return;
      this.pending = null;
      cx.notify();
    });
    if (value) {
      run("layout.select", { stack: "panel-body", child: value });
      run("layout.show", { id: "panel" });
    } else {
      run("layout.hide", { id: "panel" });
    }
  }

  choosePanel(space, value, cx) {
    if (space) this.savePanel(space.id, value);
    this.showPanel(value, cx);
  }

  syncSidebar(sidebar) {
    const previous = this.sidebarMode;
    const mode = this.sidebarMode = sidebarMode();
    if (!sidebar) return;

    const width = sidebar.size?.px ?? DEFAULT_SIDEBAR_WIDTH;
    // Only on a switch from rail, or while hidden: a visible sidebar being dragged narrow is the user's.
    if (mode === "hide" && !expanded(width) && (previous === "rail" || sidebar.hidden)) {
      if (previous === "rail" && !sidebar.hidden) hideSidebar();
      const remembered = shared(sidebarWidthKey());
      resizeSidebar(expanded(remembered) ? remembered : DEFAULT_SIDEBAR_WIDTH);
    } else if (mode === "rail" && previous === "hide" && sidebar.hidden) {
      if (expanded(width)) setShared(sidebarWidthKey(), width);
      resizeSidebar(railWidth());
      showSidebar();
    }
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

  // The first space follows the saved layout clicks. Only a space switch
  // restores a panel from the tab row's own store.
  syncPanel(space, panel, body, enabled, cx, hasExt = false) {
    if (!space || !panel) return;
    const now = shownPanel(panel, body);
    // Guard against committing to the wrong background repo while previewing an external session.
    if (hasExt) {
      if (this.extSavedPanel === undefined) this.extSavedPanel = now;
      if (now !== null && this.pending?.want !== null) this.showPanel(null, cx);
      return;
    }
    if (this.extSavedPanel !== undefined) {
      const restore = this.extSavedPanel;
      this.extSavedPanel = undefined;
      if (restore && restore !== now) {
        this.showPanel(restore, cx);
        return;
      }
    }

    const stored = savedPanels()[space.id];
    if (space.id !== this.space) {
      const switching = this.space !== undefined;
      this.space = space.id;
      this.pending = null;
      const want = enabled.includes(stored) ? stored : null;
      if (switching && want !== now) {
        this.showPanel(want, cx);
        return;
      }
    }
    if (this.pending && this.pending.want !== now) return;
    this.pending = null;
    // Keep choices for panels available in a different composition.
    if (now !== null || typeof stored !== "string" || enabled.includes(stored)) {
      this.savePanel(space.id, now);
    }
  }

  render(cx) {
    const t = theme();
    const space = spaces().find(p => p.active);
    const shown = space?.tabs ?? [];
    const active = shown.findIndex(tab => tab.active);
    const selected = shown[active]?.id;
    const allPanes = panes();
    const root = layout(), sidebar = findNode(root, SIDEBAR.id), w = window();
    rememberWidth(root, sidebar);
    this.syncSidebar(sidebar);
    // With the sidebar gone the sheet would touch the window's edge: give it the same margin as on the right.
    const leftMargin = findNode(root, "sheet-left-margin");
    if (leftMargin && Boolean(leftMargin.hidden) === Boolean(sidebar?.hidden))
      run(sidebar?.hidden ? "layout.show" : "layout.hide", { id: "sheet-left-margin" });
    // Old saved rails and a dragged-narrow sidebar can be smaller than the window buttons.
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(0, (root.traffic_lights[0] + 64) / settings().zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0))
      : 0;
    const prevSelected = this.selected;
    if (selected !== this.selected || active !== this.selectedIndex) {
      this.selected = selected;
      this.selectedIndex = active;
      if (active >= 0) this.scroll.scroll_to_item(active);
    }
    const ext = shared("external.preview");
    const hasExt = Boolean(ext && typeof ext === "object" && ext.key && ext.sessionId);
    const chatAgents = shared("chat.agents");
    const chatByTab = new Map();
    if (Array.isArray(chatAgents)) {
      for (const a of chatAgents) if (a && a.chat && a.tab) chatByTab.set(a.tab, a);
    }
    const clearExt = () => {
      if (hasExt) {
        setShared("external.preview", null);
        run("layout.select", { stack: "work-mode", child: "main" });
      }
    };
    const workModeNode = findNode(root, "work-mode");
    const hasWorkMode = Boolean(workModeNode) && !hasExt;
    const workMode = hasExt ? "external-preview" : (workModeNode?.active ?? "main");
    let modes = this.tabModes();
    if (!hasExt && hasWorkMode && selected && selected !== prevSelected) {
      const prefer = shared("chat.preferNextTab");
      if (
        prefer && typeof prefer === "object"
        && (!prefer.at || Date.now() - prefer.at < 15000)
        && (!prefer.spaceId || prefer.spaceId === space?.id)
      ) {
        setShared("chat.preferNextTab", null);
        this.setTabMode(selected, "chat");
        modes = this.tabModes();
      }
      if (prevSelected !== undefined) {
        const wantMode = modes[selected] === "chat" || chatByTab.has(selected) ? "chat" : "main";
        if (wantMode === "chat" && workMode !== "chat") {
          run("layout.select", { stack: "work-mode", child: "chat" });
          setShared("work.mode", "chat");
          run("chat.focus");
        } else if (wantMode === "main" && workMode === "chat") {
          run("layout.select", { stack: "work-mode", child: "main" });
          setShared("work.mode", "main");
        }
      }
    }
    const inChat = hasWorkMode && workMode === "chat";
    const enabled = shared("workspace.panels") ?? ["files", "changes"];
    const needsYou = liveNeedsYou();
    const needsCount = needsYou.length;
    const windows = w?.platform === "windows";
    const rowWidth = (this.rowWidth ?? Infinity) / settings().zoom;
    const captions = w?.buttons ? 3 * (windows ? 28 : 22) + 2 * 8 + 16 : 0;
    const restore = sidebar?.hidden ? 28 : 0;
    const compact = rowWidth - Math.max(11, lightsPadding) - 12 - captions - restore - 28 < 90;
    const left = Math.max(compact ? 4 : 11, lightsPadding);
    const right = compact ? 4 : 12;
    const captionWidth = w?.buttons && compact ? 3 * 20 + 2 * 4 : captions;
    const tabRoom = rowWidth - left - right - restore - captionWidth - 28;
    // Keep room for the active tab and window controls before giving any of it to extra controls.
    const panelWidths = (enabled.includes("files") ? 64 : 0) + (enabled.includes("changes") ? 86 : 0);
    const iconWidths = enabled.filter(panel => panel === "files" || panel === "changes").length * 32;
    const modeFullWidth = hasWorkMode ? 154 : 0;
    const modeIconWidth = hasWorkMode ? 62 : 0;
    const panelLabels = tabRoom >= 110 + panelWidths + modeFullWidth;
    const modeLabels = hasWorkMode && (panelLabels || tabRoom >= 110 + modeFullWidth + iconWidths);
    const panelIcons = panelLabels || tabRoom >= 110 + iconWidths;
    const modeIcons = hasWorkMode && (modeLabels || tabRoom >= 90 + modeIconWidth);
    const modeUsed = modeLabels ? modeFullWidth : modeIcons ? modeIconWidth : 0;
    const panelsUsed = panelLabels ? panelWidths : panelIcons ? iconWidths : 0;
    const spareRoom = tabRoom - modeUsed - panelsUsed;
    const showNeedsPill = needsCount > 0 && spareRoom >= (compact ? 110 : 196);
    const needsUsed = showNeedsPill ? (compact ? 40 : 98) : 0;
    const tabWidth = tabRoom - modeUsed - panelsUsed - needsUsed;
    const narrowTab = tabWidth < 145;

    const stop = (_e, cx) => cx.stop_propagation();
    const button = (id, icon, label, action, round = false, size = round ? 22 : 28) => div().id(id).size(size).flex_none().flex().items_center().justify_center()
      .rounded(round ? size / 2 : 6).when(round, el => el.bg(t.raised)).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
      .accessibility_label(label).tooltip(label).on_mouse_down("left", stop).on_click(action).child(icon);
    // A full-screen program that paints its own background (black, say) fills the sheet under the
    // active tab: the tab takes that color too, so it still reads as part of the sheet.
    const onSheet = allPanes.filter(p => p.tab === selected);
    const sheetColor = (inChat || hasExt || workMode === "external-preview" || workMode === "diff")
      ? null
      : (onSheet.find(p => p.zoomed) ?? (onSheet.length === 1 ? onSheet[0] : null))?.program_background ?? null;
    const sheetInk = sheetColor && inkOn(sheetColor);
    const closeInk = sheetColor && mix(sheetColor, sheetInk, 0.78);
    const foot = side => svg(`mods/sheet-tabs/foot-${side}.svg`).size(9).absolute().bottom(0).text_color(sheetColor ?? t.background);
    const item = (c, i) => {
      const lead = allPanes.find(p => p.tab === c.id && p.program?.agent) ?? allPanes.find(p => p.tab === c.id);
      const chatAgent = chatByTab.get(c.id);
      const leadProgram = lead?.program && !lead.program.shell && lead.program.key !== "python" ? lead.program : null;
      const program = leadProgram ?? chatAgent?.program ?? lead?.program;
      const name = chatAgent
        ? (c.named && c.name ? c.name : chatAgent.title || label(c, lead))
        : label(c, lead);
      const isActive = c.active && !hasExt;
      const programSheet = isActive && sheetColor;
      const ink = isActive ? sheetInk ?? t.foreground : t.muted;
      const squeeze = isActive && narrowTab;
      const tip = c.settled ? `${name} · Settled (skipped by Next/Prev Tab)` : name;
      const tabStatus = chatAgent ? chatAgent.status : c.status;
      const tab = h_flex().id(`tab-${c.id}`).h(TAB_HEIGHT).px(squeeze ? 4 : 13).gap(squeeze ? 4 : 7).rounded_t(9).items_center().flex_none().text_size(12.5)
        .when(c.settled && !isActive, el => el.opacity(0.62))
        .when(isActive, el => el.bg(sheetColor ?? t.background).font_medium()
          .when(Number.isFinite(tabWidth), tab => tab.max_w(Math.max(0, tabWidth - (compact ? 0 : 18))).tooltip(tip)))
        .when(!isActive && c.settled, el => el.tooltip(tip))
        .when(!programSheet, el => el.hover(s => s.bg(t.hover)))
        .text_color(ink)
        .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); this.pressed = c.id; if (e.click_count === 2) run("tab.rename", { id: c.id }); })
        .on_mouse_up("left", () => {
          const from = this.pressed; this.pressed = null;
          clearExt();
          if (from && from !== c.id && shown.some(tab => tab.id === from)) run("tab.move", { id: from, index: i + 1 });
          else {
            run("tab.select", { id: c.id });
            const wantChat = Boolean(chatAgent || modes[c.id] === "chat");
            if (wantChat) {
              run("layout.select", { stack: "work-mode", child: "chat" });
              setShared("work.mode", "chat");
              run("chat.focus");
            } else if (workMode === "chat") {
              run("layout.select", { stack: "work-mode", child: "main" });
              setShared("work.mode", "main");
            }
          }
        })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "menu", kind: "popup", width: 200, props: { tab: "tab", target: { id: c.id, space: space.id } } }); })
        .when(Boolean(program?.icon), el => el.child(div().flex_none().opacity(isActive ? 1 : 0.6)
          .child(program.tint ? svg(program.icon).size(14).text_color(ink) : image(program.icon).size(14))))
        .child(div().min_w(0).max_w(170).truncate().child(name))
        .when(!squeeze && Boolean(c.zoomed), el => el.child(svg("mods/pane/unzoom.svg").size(12).flex_none().text_color(t.accent)))
        .when(!squeeze && tabStatus === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
        .when(!squeeze && (tabStatus === "blocked" || tabStatus === "done"), el => el.child(div().size(6).rounded(3).bg(t[tabStatus])))
        .when(isActive && !squeeze, el => el.child(div().id(`close-${c.id}`).flex_none().text_color(closeInk ?? t.dim).hover(s => s.text_color(ink))
          .accessibility_label("Close tab").tooltip("Close tab")
          .on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); run("tab.close", { id: c.id }); }).child(svg("mods/pane/close.svg").size(12))));
      return h_flex().id(`tab-slot-${c.id}`).relative().h(TAB_HEIGHT).items_start().flex_none()
        .when(isActive && !compact, el => el.px(9))
        // A rename or status dot on this or an earlier tab can push the active one out.
        .when(i <= active, el => el.on_size_change((_size, cx) => { if (!hasExt) { this.scroll.scroll_to_item(active); cx.notify(); } }))
        .child(tab)
        .when(isActive && !compact, el => el.child(foot("left").left(0)))
        .when(isActive && !compact, el => el.child(foot("right").right(0)));
    };
    const externalTab = () => {
      const iconPath = ext.provider === "codex" ? "icons/codex.svg" : "icons/claude.svg";
      const extTitle = ext.title || "外部终端会话";
      const tab = h_flex().id("tab-external-preview").h(TAB_HEIGHT).px(13).gap(7).rounded_t(9).items_center().flex_none().text_size(12.5)
        .bg(t.background).font_medium().text_color(t.foreground)
        .tooltip(`${extTitle} · 外部终端（只读预览，尚未接管到 Herdr）`)
        .child(image(iconPath).size(14).flex_none())
        .child(div().min_w(0).max_w(170).truncate().child(extTitle))
        .when(ext.status === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
        .when(ext.status === "blocked", el => el.child(div().size(6).rounded(3).bg(t.blocked)))
        .child(div().id("close-external-preview").flex_none().text_color(t.dim).hover(s => s.text_color(t.foreground))
          .accessibility_label("关闭预览").tooltip("关闭外部会话预览")
          .on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); clearExt(); })
          .child(svg("mods/pane/close.svg").size(12)));
      return h_flex().id("tab-slot-external-preview").relative().h(TAB_HEIGHT).items_start().flex_none()
        .when(!compact, el => el.px(9))
        .child(tab)
        .when(!compact, el => el.child(foot("left").left(0)))
        .when(!compact, el => el.child(foot("right").right(0)));
    };
    const panel = findNode(root, "panel"), body = findNode(root, "panel-body");
    this.syncPanel(space, panel, body, enabled, cx, hasExt);
    const panelButton = (id, label, icon) => {
      const on = !hasExt && panel && !panel.hidden && body?.active === id;
      const tip = hasExt
        ? "外部终端预览期间已停用后台仓库面板，关闭预览后恢复"
        : (!panelLabels ? label : null);
      return h_flex().id(`panel-${id}`).h(28).px(panelLabels ? 9 : 7).gap(6).flex_none().items_center().rounded(7)
        .accessibility_label(label).when(Boolean(tip), el => el.tooltip(tip))
        .text_size(12.5)
        .when(hasExt, el => el.opacity(0.45).text_color(t.dim))
        .when(!hasExt && on, el => el.bg(t.selected).text_color(t.foreground))
        .when(!hasExt && !on, el => el.text_color(t.muted).hover(s => s.bg(t.hover)).cursor_pointer())
        .on_mouse_down("left", stop)
        .on_click((_e, cx) => {
          if (hasExt) return;
          this.choosePanel(space, on ? null : id, cx);
        })
        .child(svg(icon).size(14)).when(panelLabels, el => el.child(label));
    };
    const modeToggle = () => {
      const seg = (child, label, icon) => {
        const on = workMode === child;
        return h_flex().id(`mode-${child}`).h(24).px(modeLabels ? 9 : 7).gap(5).flex_none().items_center().rounded(6)
          .cursor_pointer().accessibility_label(label).when(!modeLabels, el => el.tooltip(label))
          .text_size(12).when(on, el => el.bg(t.background).font_medium().text_color(t.foreground))
          .when(!on, el => el.text_color(t.muted).hover(s => s.text_color(t.foreground)))
          .on_mouse_down("left", stop)
          .on_click(() => {
            if (hasExt) setShared("external.preview", null);
            if (selected) this.setTabMode(selected, child);
            run("layout.select", { stack: "work-mode", child });
            setShared("work.mode", child);
            if (!on && child === "chat") run("chat.focus");
          })
          .child(svg(icon).size(13))
          .when(modeLabels, el => el.child(label));
      };
      return h_flex().id("work-mode-toggle").h(28).p(2).gap(2).mr(6).flex_none().items_center().rounded(8)
        .bg(t.raised).border(1).border_color(t.border)
        .child(seg("chat", "Chat", "mods/chat/chat.svg"))
        .child(seg("main", "Terminal", "mods/chat/terminal.svg"));
    };
    const needsPill = needsCount > 0
      ? h_flex().id("tabbar-needs-you").h(26).px(compact ? 7 : 9).mr(6).gap(5).flex_none().items_center().rounded(7)
          .bg(t.blocked + "22").border_1().border_color(t.blocked + "55")
          .text_size(11.5).font_semibold().text_color(t.blocked).cursor_pointer()
          .hover(s => s.bg(t.blocked + "36"))
          .tooltip(`Jump to next task needing you (${needsCount})`)
          .accessibility_label(`Jump to next task needing you, ${needsCount} waiting`)
          .on_mouse_down("left", stop)
          .on_click(() => this.jumpNextNeedsYou())
          .child(div().size(6).rounded_full().bg(t.blocked))
          .child(compact ? String(needsCount) : `Needs you ${needsCount}`)
      : null;
    const windowIcon = name => svg(`mods/tabs/win-${name}.svg`).size(windows && !compact ? 16 : 14);
    const captionSize = compact ? 20 : windows ? 28 : 22;
    return h_flex().id("sheet-tab-row").relative().size_full().min_w(0).pl(left).pr(right)
      .on_size_change(({ width }, cx) => {
        if (width === this.rowWidth) return;
        this.rowWidth = width;
        cx.notify();
      })
      .on_window_mouse_move(e => { if (e.pressed_button !== "left") this.pressed = null; })
      .on_mouse_up("left", () => { this.pressed = null; })
      .on_scroll_wheel(e => this.wheel(e))
      .when(Boolean(sidebar?.hidden), el => el.child(h_flex().h(TAB_HEIGHT).self_end().flex_none().items_center()
        .child(Button.new("restore-sidebar").size(28).flex_none().flex().items_center().justify_center().rounded(6)
          .text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)).focus(s => s.bg(t.selected))
          .accessibility_label("Show sidebar").tooltip("Show sidebar").on_mouse_down("left", stop)
          .on_click(toggleSidebar).child(svg("mods/workspace-chrome/sidebar.svg").size(15)))))
      .child(div().relative().flex_initial().min_w(0).h_full()
        .child(h_flex().id("tab-scroll").h_full().items_end().overflow_x_scroll().track_scroll(this.scroll)
          .on_size_change((_size, cx) => { if (!hasExt && active >= 0) { this.scroll.scroll_to_item(active); cx.notify(); } })
          .children(hasExt ? [...shown.map(item), externalTab()] : shown.map(item)))
        .when(shown.length > 0, el => el.child(Scrollbar.horizontal("tab-scroll").viewport_from_layout().absolute().top(6).left(0).right(0).h(9))))
      .child(div().h(TAB_HEIGHT).self_end().flex_none().flex().items_center()
        .child(button("tab-new", svg("mods/workspace-chrome/plus.svg").size(15), "New tab", () => openOverlay({ mod: "new-menu", kind: "popup", width: 250, height: 512 }))))
      .child(div().flex_1())
      .child(h_flex().h(TAB_HEIGHT).self_end().flex_none().items_center()
        .when(showNeedsPill && Boolean(needsPill), el => el.child(needsPill))
        .when(modeIcons, el => el.child(modeToggle()))
        .when(panelIcons && enabled.includes("files"), el => el.child(panelButton("files", "Files", "mods/files/file.svg")))
        .when(panelIcons && enabled.includes("changes"), el => el.child(panelButton("changes", "Changes", "mods/changes/changes.svg")))
        .when(w?.buttons, el => el.child(h_flex().ml(compact ? 0 : 16).gap(compact ? 4 : 8).flex_none()
          .child(button("minimize", windowIcon("min"), "Minimize", () => run("window.minimize"), !windows, captionSize))
          .child(button("maximize", windowIcon(w.maximized ? "restore" : "max"), w.maximized ? "Restore" : "Maximize", () => run("window.maximize"), !windows, captionSize))
          .child(button("close-window", windowIcon("close"), "Close window", () => run("window.close"), !windows, captionSize)))));
  }
}
