import { View, div, image } from "gpui-kit";
import { h_flex, v_flex, ScrollHandle } from "gpui-base";
import { agents, checking, keys, layout, layoutOptions, openOverlay, props, run, setShared, shared, spaces, theme, updates, window } from "herdr";
import { AgentList, groupedBySpace } from "./agents.js";
import { TakeoverDialog } from "./external-agents.js";
import { SidebarMenu, formatShortcut, icon } from "./menus.js";
import { NewAgentDialog } from "./new-agent.js";
import { NewSpaceDialog } from "./new-space.js";
import { SpaceList } from "./spaces.js";
import { SIDEBAR, DEFAULT_SIDEBAR_WIDTH, expanded, findNode, fitSplit, sectionCollapsed, sidebarMode, syncSectionCollapse, rememberWidth, toggleSection, toggleSidebar } from "./sidebar.js";

export default class SheetSide extends View {
  init(_props, cx) {
    const options = props();
    if (options?.menu) { this.menu = new SidebarMenu(options, cx); return; }
    if (options?.dialog === "new-space") { this.dialog = new NewSpaceDialog(options, cx); return; }
    if (options?.dialog === "new-agent") { this.dialog = new NewAgentDialog(options, cx); return; }
    if (options?.dialog === "takeover") { this.dialog = new TakeoverDialog(options, cx); return; }
    this.part = options?.part ?? "spaces";
    const persist = !checking();
    if (this.part === "spaces") {
      this.spaces = new SpaceList(cx, persist);
      this.scroll = ScrollHandle.new();
    } else if (this.part === "agents") {
      this.agents = new AgentList(cx, persist);
    }
  }

  button(t, id, glyph, label, action) {
    return h_flex().id(id).size(26).flex_none().items_center().justify_center().rounded(7)
      .text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer().tooltip(label)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(action).child(icon(glyph, 15));
  }

  search(t, mac, width, showHint = true) {
    const hint = showHint ? formatShortcut(keys().find(k => k.section === "global" && k.action === "app.palette")?.keys, mac) : "";
    return h_flex().id("sheet-search").h(28).flex_1().min_w(0).items_center().px(9).gap(8).rounded(7)
      .bg(t.hover).text_color(t.dim).hover(s => s.bg(t.selected).text_color(t.foreground)).cursor_pointer()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(() => run("app.palette"))
      .child(image("frame/welcome/herdr.png").size(16).rounded(4).flex_none())
      .child(div().flex_1().min_w(0).truncate().text_size(12.5).child("Search or run"))
      .when(Boolean(hint) && width >= 210, el => el.child(div().flex_none().text_size(11).child(hint)));
  }

  newAgentButton(t, compact = false) {
    return h_flex().id("sheet-new-agent").h(28).px(compact ? 7 : 9).gap(4).flex_none()
      .items_center().justify_center().rounded(7)
      .border_1().border_color(t.input).bg(t.raised)
      .text_size(12).font_medium().text_color(t.foreground)
      .hover(s => s.bg(t.selected)).cursor_pointer()
      .tooltip("新建 Agent")
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click(() => openOverlay({ mod: "sheet-side", kind: "dialog", key: "new-agent", resizable: true, width: 540, height: 620, props: { dialog: "new-agent" } }))
      .child(icon("plus", 13))
      .when(!compact, el => el.child("新增 Agent"));
  }

  top(t, narrow, mac, width) {
    const label = narrow ? "Expand sidebar" : sidebarMode() === "hide" ? "Hide sidebar" : "Fold sidebar";
    const toggle = this.button(t, "sheet-sidebar-toggle", "sidebar", label,
      toggleSidebar);
    const hasLights = mac && !window()?.fullscreen;
    if (narrow) {
      // The bottom expand button stays clear of the native title bar at any zoom.
      const rail = h_flex().size_full().justify_center();
      return hasLights && window()?.titlebar === "none" ? rail : rail.pt(11).items_center().child(toggle);
    }

    // The window buttons take this row's left side, so the search field sits under them.
    // pt(11): the row's middle meets the tab labels' (46 - 35/2), one line across the top.
    if (hasLights) return h_flex().size_full().pt(11).pr(8).items_center().justify_end().child(toggle);
    return h_flex().size_full().pt(11).pl(10).pr(8).gap(5).items_center()
      .child(this.search(t, mac, width, false))
      .child(this.newAgentButton(t, width < 240))
      .child(toggle);
  }

  searchRow(t, mac, width) {
    return h_flex().flex_none().px(8).gap(6).items_center()
      .child(this.search(t, mac, width, false))
      .child(this.newAgentButton(t, width < 215));
  }

  // "Agents 12": the window has no status row to count them. Grouped by space
  // (or when collapsed), no "Needs you" group says how many need you, so the heading does.
  agentsTitle(t, collapsed = false) {
    const chatList = this.agents?.chatAgents ? this.agents.chatAgents() : (Array.isArray(shared("chat.agents")) ? shared("chat.agents").filter(a => a && a.chat && a.terminal) : []);
    const chatTerminals = new Set(chatList.map(a => a.terminal).filter(Boolean));
    const list = agents().filter(a => !chatTerminals.has(a.address));
    const total = list.length + (this.agents ? this.agents.externalCount() + this.agents.chatCount() : 0);
    const needsList = this.agents ? this.agents.needsYouItems() : list.filter(a => a.status === "blocked");
    const needs = (collapsed || groupedBySpace()) ? needsList.length : 0;
    return h_flex().gap(6).items_center().child("Agents")
      .when(total > 0, el => el.child(div().text_color(t.dim).opacity(0.8).child(String(total))))
      .when(needs > 0, el => el.child(
        div().id("sheet-agents-needs-you").px(5).py(1).rounded(5).bg(t.blocked + "22")
          .text_size(10.5).font_semibold().text_color(t.blocked).cursor_pointer()
          .hover(s => s.bg(t.blocked + "36"))
          .tooltip("Jump to next task needing you")
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => { cx.stop_propagation(); this.agents?.jumpNextNeedsYou(); })
          .child(`${needs} ${needs === 1 ? "needs" : "need"} you`),
      ));
  }

  spacesTitle(t, count, collapsed) {
    return h_flex().gap(6).items_center().child("Spaces")
      .when(collapsed && count > 0, el => el.child(div().text_color(t.dim).opacity(0.8).child(String(count))));
  }

  sectionToggle(t, id, label, title, collapsed, onToggle) {
    return h_flex().id(id).flex_1().min_w(0).h_full().gap(5).items_center().rounded(6)
      .text_color(t.foreground).cursor_pointer()
      .tooltip(collapsed ? `Expand ${label}` : `Collapse ${label}`)
      .on_click(onToggle)
      .child(icon(`chevron-${collapsed ? "right" : "down"}`, 11).text_color(t.muted))
      .child(title);
  }

  heading(t, title) {
    return h_flex().h(30).flex_none().px(8).items_center().justify_between()
      .text_size(12).font_semibold().text_color(t.foreground).child(title);
  }

  footer(t, narrow) {
    const machine = spaces().find(s => s.active)?.machine ?? null;
    const label = machine ?? "This computer";
    const openMachines = () => openOverlay({ mod: "sheet-side", kind: "popup", width: 220, height: 320,
      props: { menu: "machines" } });
    const settings = this.button(t, "sheet-settings", "settings", "Settings", () => run("app.settings"))
      .relative().when(Boolean(updates().app.ready), el => el.child(div().absolute().top(3).right(3).size(5).rounded_full().bg(t.accent)));
    if (narrow) return h_flex().size_full().items_center().justify_center()
      .child(this.button(t, "sheet-machines", machine ? "server" : "monitor", label, openMachines).w(22))
      .child(settings.w(22));

    // A hairline like the one over Agents: a long list ends here instead of running into the footer.
    return h_flex().size_full().px(8).items_center().justify_between().border_t(1).border_color(t.border)
      .child(h_flex().id("sheet-machines").h(28).min_w(0).px(8).gap(9).items_center().rounded(7)
        .text_size(12.5).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer().on_click(openMachines)
        .child(icon(machine ? "server" : "monitor", 15))
        .child(div().min_w(0).truncate().child(label)).child(icon("chevron-down", 13)))
      .child(settings);
  }

  revealSpace() {
    if (this.spaces.activeAt >= 0) this.scroll.scroll_to_item(this.spaces.activeAt);
  }

  cancelSpaceDrag(cx) {
    if (this.spaces.pressed === null) return;
    this.spaces.pressed = this.spaces.over = null;
    cx.notify();
  }

  spaceList(t, narrow, mac, width) {
    const searchRow = mac && !narrow && !window()?.fullscreen;
    const collapsedPx = searchRow ? 62 : 34;
    const folded = !narrow && sectionCollapsed("spaces");
    if (!checking()) syncSectionCollapse("spaces", narrow, collapsedPx);
    const allSpaces = spaces();
    const spaceRows = folded ? [] : this.spaces.rows(t, narrow, allSpaces);
    // Fit content: the rows it shows, plus the heading (and the search row on macOS).
    if (!narrow && !folded) fitSplit("spaces", spaceRows.filter(Boolean).length + 1 + (searchRow ? 1 : 0));
    const active = allSpaces.find(s => s.active)?.id;
    if (!folded && (active !== this.revealed || this.spaces.activeAt !== this.revealedAt || this.narrow !== narrow)) {
      this.revealed = active;
      this.revealedAt = this.spaces.activeAt;
      this.narrow = narrow;
      this.revealSpace();
    }
    return v_flex().size_full().min_h(0).text_size(13)
      .on_window_mouse_move((e, cx) => {
        if (e.pressed_button !== "left") this.cancelSpaceDrag(cx);
      })
      .when(searchRow, el => el.child(this.searchRow(t, mac, width)))
      .child(this.heading(t, narrow ? "" : this.sectionToggle(
        t, "sheet-spaces-toggle", "Spaces", this.spacesTitle(t, allSpaces.length, folded), folded,
        () => toggleSection("spaces", collapsedPx),
      )).mt(1).mx(narrow ? 0 : 8)
        .when(narrow, el => el.justify_center().px(0))
        .child(this.button(t, "sheet-new-space", "plus", "New space",
          () => openOverlay({ mod: "sheet-side", kind: "dialog", width: 520, height: 480, props: { dialog: "new-space" } }))))
      .when(!folded, el => el.child(v_flex().id("sheet-spaces").flex_1().min_h(0).px(narrow ? 0 : 8)
        .overflow_y_scrollbar().mode("hover").track_scroll(this.scroll)
        .on_size_change((_size, cx) => {
          if (this.spaces.activeAt < 0) return;
          this.revealSpace();
          cx.notify();
        })
        .on_mouse_up("left", (_e, cx) => this.cancelSpaceDrag(cx))
        .children(spaceRows)));
  }

  agentList(t, narrow, mac, width, cx) {
    const opts = layoutOptions();
    const agentsOnly = opts.hide_spaces === true;
    const collapsedPx = 34;
    const folded = !agentsOnly && !narrow && sectionCollapsed("agents");
    // The option overrides the Agents size without touching its usual saved fold or split.
    if (!agentsOnly && !checking()) syncSectionCollapse("agents", narrow, collapsedPx);
    const grouped = groupedBySpace();
    const sort = this.button(t, "sheet-agent-sort", grouped ? "layers" : "clock",
      `Sort agents: ${grouped ? "Grouped by space" : "Priority"}`,
      () => openOverlay({ mod: "agents", kind: "popup", width: 210, height: 140, props: { sortMenu: true } }));
    const { order, main: rows, dockedIdle, dockedExternal } = folded
      ? { order: ["active", "idle", "external"], main: [], dockedIdle: null, dockedExternal: null }
      : this.agents.splitRows(t, narrow, cx, width);
    const hasAny = agents().length > 0 || this.agents.externalCount() > 0 || this.agents.chatCount() > 0;
    const dockedRowCount = (dockedIdle ? 1 + (dockedIdle.open ? dockedIdle.rows.length : 0) : 0)
      + (dockedExternal ? 1 + (dockedExternal.open ? dockedExternal.rows.length : 0) : 0);
    // Fit content: the rows it shows, plus the heading (or the empty note).
    if (!agentsOnly && !narrow && !folded) fitSplit("agents", rows.length + dockedRowCount + (!hasAny ? 3 : 1));
    const hasDocks = dockedIdle !== null || dockedExternal !== null;
    const activeMinH = !hasDocks || rows.length === 0 ? 0 : Math.min(240, rows.length * 44 + 8);
    const orderedSections = !folded && !narrow
      ? order.flatMap(key => {
          if (key === "active") {
            return [{
              key,
              build: (withBorder) => v_flex().id("sheet-agents").flex_1().min_h(activeMinH).px(8)
                .when(withBorder, el => el.border_t(1).border_color(t.border).pt(4))
                .overflow_y_scrollbar().mode("hover").children(rows),
            }];
          }
          if (key === "idle" && dockedIdle !== null) {
            return [{
              key,
              build: (withBorder) => v_flex().id("sheet-agents-idle-dock").flex_shrink_1().min_h(0)
                .when(withBorder, el => el.border_t(1).border_color(t.border))
                .px(8).pt(4).pb(4)
                .child(dockedIdle.header)
                .when(dockedIdle.open && dockedIdle.rows.length > 0, listEl => listEl.child(
                  v_flex().id("sheet-agents-idle-list").flex_shrink_1().min_h(0).overflow_hidden()
                    .on_scroll_wheel((_e, cx) => { cx.stop_propagation(); })
                    .overflow_y_scrollbar().mode("hover")
                    .children(dockedIdle.rows),
                )),
            }];
          }
          if (key === "external" && dockedExternal !== null) {
            return [{
              key,
              build: (withBorder) => v_flex().id("sheet-agents-external-dock").flex_shrink_1().min_h(0)
                .when(withBorder, el => el.border_t(1).border_color(t.border))
                .px(8).pt(4).pb(4)
                .child(dockedExternal.header)
                .when(dockedExternal.open && dockedExternal.rows.length > 0, extListEl => extListEl.child(
                  v_flex().id("sheet-agents-external-list").flex_shrink_1().min_h(0).overflow_hidden()
                    .on_scroll_wheel((_e, cx) => { cx.stop_propagation(); })
                    .overflow_y_scrollbar().mode("hover")
                    .children(dockedExternal.rows),
                )),
            }];
          }
          return [];
        })
      : [];
    return v_flex().size_full().min_h(0).text_size(13)
      // On macOS these controls normally live at the top of Spaces, below the traffic lights.
      .when(agentsOnly && mac && !narrow && !window()?.fullscreen, el => el.child(this.searchRow(t, mac, width)))
      .when(!narrow, el => {
        const title = this.agentsTitle(t, folded);
        return el.child(this.heading(t, agentsOnly ? title : this.sectionToggle(
          t, "sheet-agents-toggle", "Agents", title, folded,
          () => toggleSection("agents", collapsedPx),
        )).mx(8).mt(folded ? 2 : 6).child(sort));
      })
      .when(!narrow && !folded && !hasAny, el => el.child(div().px(16).text_size(12).line_height("18px").text_color(t.dim)
        .tooltip("Older versions and agents inside tmux may not report it.")
        .child("Agents show up here once they report their status.")))
      .when(!folded && narrow, el => el.child(v_flex().id("sheet-agents").flex_1().min_h(0).px(0)
        .overflow_y_scrollbar().mode("hover").children(rows)))
      .when(!folded && !narrow, el => el.children(orderedSections.map((s, i) => s.build(i > 0))))
      .when(narrow, el => el.child(h_flex().h(28).flex_none().items_center().justify_center()
        .child(div().id("sheet-agents-expand").text_color(t.dim).hover(s => s.text_color(t.foreground)).tooltip("Expand sidebar")
          .on_click(toggleSidebar).child("»"))));
  }

  render(cx) {
    const t = theme();
    if (this.menu) return this.menu.render(t);
    if (this.dialog) return this.dialog.render(t);
    const root = layout();
    const node = findNode(root, SIDEBAR.id);
    const width = node?.size?.px ?? DEFAULT_SIDEBAR_WIDTH;
    const narrow = !expanded(width);
    if (this.part === "top") rememberWidth(root, node);
    switch (this.part) {
      case "top": return this.top(t, narrow, window()?.platform === "macos", width);
      case "foot": return this.footer(t, narrow);
      case "agents": return this.agents ? this.agentList(t, narrow, window()?.platform === "macos", width, cx) : div().size_full();
      default: return this.spaces ? this.spaceList(t, narrow, window()?.platform === "macos", width) : div().size_full();
    }
  }
}
