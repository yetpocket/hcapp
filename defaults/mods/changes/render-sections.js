// Rendering helpers for the VS Code-style Source Control sidebar sections:
// Resource groups (Merge / Staged / Changes) in List & Compact Tree views,
// Commit Graph (Incoming / Outgoing / Recent commits + expandable commit files),
// and the interactive Diff Viewer with hunk-level staging/reverting.

import { div, svg, PathBuilder } from "gpui-kit";
import { v_flex, h_flex, Input, Scrollbar, v_virtual_list } from "gpui-base";
import { settings } from "herdr";
import { layoutGraph, graphSegments } from "./graph.js";
import { buildTree, flattenTree, groupCommitsByDate, sortChanges } from "./scm.js";

export function icon(name, size, color) {
  return svg(`mods/changes/icons/${name}.svg`).size(size).flex_none().text_color(color);
}

const ICON_LABELS = {
  plus: "Stage",
  minus: "Unstage",
  undo: "Discard",
  refresh: "Refresh",
  x: "Close",
  file: "Open Changes",
  ellipsis: "More Actions",
  search: "Search",
  "chevron-down": "Collapse",
  "chevron-right": "Expand",
  "arrow-up": "Up",
  "arrow-down": "Down",
  "list-tree": "Tree View",
  list: "List View",
  archive: "Stash",
  "git-branch": "Branch",
  "git-commit": "Commit",
};

export function iconBtn(id, iconName, color, t, onClick, { size = 13, box = 20, bg = null, label = null } = {}) {
  const accessible = label ?? ICON_LABELS[iconName] ?? iconName;
  return h_flex()
    .id(id)
    .size(box)
    .flex_none()
    .items_center()
    .justify_center()
    .rounded(5)
    .when(Boolean(bg), (e) => e.bg(bg))
    .tooltip(accessible)
    .accessibility_label(accessible)
    .cursor_pointer()
    .hover((s) => s.bg(t.hover))
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_click((e, cx) => {
      cx.stop_propagation();
      onClick(e, cx);
    })
    .child(icon(iconName, size, color));
}

export function statusColor(status, t) {
  if (status === "A" || status === "U") return t.ansi2;
  if (status === "D" || status === "C" || status === "!") return t.ansi1;
  if (status === "R") return t.ansi4;
  return t.blocked;
}

export function groupLabel(group) {
  if (group === "merge") return "Merge Changes";
  if (group === "staged") return "Staged Changes";
  return "Changes";
}

function renderGroupHeader(view, group, count, t, source) {
  const prefix = source.active ? "" : `${source.root}:`;
  const groupKey = source.active ? group : `${source.root}:${group}`;
  const open = view.sections[groupKey] !== false;
  return h_flex()
    .id(`scm-group-${prefix}${group}`)
    .h(26)
    .flex_none()
    .ml(14)
    .pl(8)
    .pr(6)
    .gap(5)
    .items_center()
    .rounded_r(4)
    .border_l(1)
    .border_color(t.border)
    .cursor_pointer()
    .hover((s) => s.bg(t.hover))
    .on_click((_e, cx) => {
      view.sections[groupKey] = !open;
      cx.notify();
    })
    .on_mouse_down("right", (e, cx) => {
      cx.stop_propagation();
      view.openGroupMenu?.(group, source.groups?.[group] ?? [], e, cx, source);
    })
    .child(icon(open ? "chevron-down" : "chevron-right", 12, t.dim))
    .child(div().text_size(12).font_medium().text_color(group === "merge" ? t.ansi1 : t.foreground).child(groupLabel(group)))
    .child(div().flex_1())
    .when(group === "merge" && count > 0, (e) =>
      e
        .child(iconBtn(`scm-view-merge-${prefix}`, "file", t.muted, t, (_ev, cx) => view.viewGroupDiff("merge", cx, source), { label: "View Merge Changes" }))
        .child(iconBtn(`scm-stage-all-merge-${prefix}`, "plus", t.muted, t, (_ev, cx) => view.stageAllMerge(cx, source), { label: "Stage All Merge Changes" })),
    )
    .when(group === "staged" && count > 0, (e) =>
      e
        .child(iconBtn(`scm-view-staged-${prefix}`, "file", t.muted, t, (_ev, cx) => view.viewGroupDiff("staged", cx, source), { label: "View Staged Changes" }))
        .child(iconBtn(`scm-unstage-all-${prefix}`, "minus", t.muted, t, (_ev, cx) => view.unstageAll(cx, source), { label: "Unstage All Changes" })),
    )
    .when(group === "changes" && count > 0, (e) =>
      e
        .child(iconBtn(`scm-view-changes-${prefix}`, "file", t.muted, t, (_ev, cx) => view.viewGroupDiff("changes", cx, source), { label: "View Changes" }))
        .child(iconBtn(`scm-discard-all-${prefix}`, "undo", t.muted, t, (_ev, cx) => view.confirmDiscardAll(cx, source), { label: "Discard All Changes" }))
        .child(iconBtn(`scm-stage-all-${prefix}`, "plus", t.muted, t, (_ev, cx) => view.stageAll(cx, source), { label: "Stage All Changes" })),
    )
    .child(
      div()
        .px(6)
        .py(0.5)
        .rounded(9)
        .bg(t.raised)
        .text_size(10.5)
        .text_color(t.muted)
        .child(String(count)),
    );
}
function renderFileRow(view, item, group, depth, t, isTree, source) {
  const parts = item.path.split("/");
  const name = parts.pop();
  const dir = parts.join("/");
  const prefix = source.active ? "" : `${source.root}:`;
  const targetRoot = view.diffTarget?.root ?? view.root;
  const rowKey = source.active ? `${group}:${item.path}` : `${source.root}:${group}:${item.path}`;
  const navKey = `file:${source.root}:${group}:${item.path}`;
  const selected = (view.diffTarget?.kind === group && view.diffTarget?.path === item.path && targetRoot === source.root)
    || (typeof view.fileKey === "function" && view.selectedFiles?.has(view.fileKey(item, group, source)));
  const id = `scm-file-${prefix}${group}-${item.path}`;
  const color = statusColor(item.status, t);
  const showActions = view.alwaysShowActions || view.hoveredRow === rowKey;
  const targets = typeof view.selectionFor === "function" ? view.selectionFor(group, item, source) : [item];
  const targetPaths = targets.map((entry) => entry.path);

  return h_flex()
    .id(id)
    .h(26)
    .flex_none()
    .ml(14)
    // List view has no file icon, so indent names to line up with tree rows and the group label.
    .pl(isTree ? 8 + depth * 14 : 8 + 17)
    .pr(6)
    .gap(5)
    .items_center()
    .rounded_r(4)
    .border_l(1)
    .border_color(t.border)
    .cursor_pointer()
    .role("tree_item")
    .accessibility_label(`${item.path} ${item.status}`)
    .aria_selected(selected)
    .when(selected, (e) => e.bg(t.selected))
    .when(view.focusRowKey === navKey, (e) => e.border_1().border_color(t.accent))
    .hover((s) => s.bg(selected ? t.selected : t.hover))
    .on_click((e, cx) => {
      if (typeof view.clickFile === "function") view.clickFile(group, item, source, e, cx);
      else view.openFileDiff(group, item.path, cx, source);
    })
    .on_mouse_down("right", (e, cx) => {
      cx.stop_propagation();
      view.openFileMenu(group, item, e, cx, source);
    })
    .on_hover((hovered, cx) => view.setHoveredRow(rowKey, hovered, cx))
    .when(isTree, (e) => e.child(icon("file", 12, t.dim)))
    .child(
      h_flex()
        .flex_1()
        .min_w(0)
        .gap(5)
        .items_center()
        .child(div().min_w(0).truncate().text_size(12).text_color(item.status === "D" ? t.muted : t.foreground).child(name))
        .when(!isTree && Boolean(dir), (e) =>
          e.child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(dir)),
        )
        .when(Boolean(item.origPath), (e) =>
          e.child(div().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(`← ${item.origPath}`)),
        ),
    )
    .when(item.add > 0, (e) => e.child(div().flex_none().text_size(10).text_color(t.ansi2).child(`+${item.add}`)))
    .when(item.del > 0, (e) => e.child(div().flex_none().text_size(10).text_color(t.ansi1).child(`−${item.del}`)))
    .when(showActions && group === "staged", (e) =>
      e.child(iconBtn(`scm-unstage-${prefix}${item.path}`, "minus", t.muted, t, (_ev, cx) => view.unstagePaths(targetPaths, cx, source), { size: 11, box: 18, label: targetPaths.length > 1 ? `Unstage ${targetPaths.length} Changes` : "Unstage Changes" })),
    )
    .when(showActions && group === "changes", (e) =>
      e
        .child(iconBtn(`scm-discard-${prefix}${item.path}`, "undo", t.muted, t, (_ev, cx) => view.confirmDiscardItems(targets, cx, null, source), { size: 11, box: 18, label: targetPaths.length > 1 ? `Discard ${targetPaths.length} Changes` : "Discard Changes" }))
        .child(iconBtn(`scm-stage-${prefix}${item.path}`, "plus", t.muted, t, (_ev, cx) => view.stagePaths(targetPaths, cx, source), { size: 11, box: 18, label: targetPaths.length > 1 ? `Stage ${targetPaths.length} Changes` : "Stage Changes" })),
    )
    .when(showActions && group === "merge", (e) =>
      e.child(iconBtn(`scm-resolve-${prefix}${item.path}`, "plus", t.muted, t, (_ev, cx) => view.stagePaths(targetPaths, cx, source), { size: 11, box: 18, label: "Stage (Mark Resolved)" })),
    )
    .child(div().w(12).flex_none().text_right().text_size(11).font_semibold().text_color(color).child(item.status));
}

function renderDirRow(view, row, group, t, source) {
  const prefix = source.active ? "" : `${source.root}:`;
  const rowKey = source.active ? `${group}:${row.key}` : `${source.root}:${group}:${row.key}`;
  const navKey = `dir:${source.root}:${group}:${row.key}`;
  const showActions = view.alwaysShowActions || view.hoveredRow === rowKey;
  return h_flex()
    .id(`scm-dir-${prefix}${row.key}`)
    .h(25)
    .flex_none()
    .ml(14)
    .pl(6 + row.depth * 14)
    .pr(6)
    .gap(5)
    .items_center()
    .rounded_r(4)
    .border_l(1)
    .border_color(t.border)
    .cursor_pointer()
    .when(view.focusRowKey === navKey, (e) => e.border_1().border_color(t.accent))
    .hover((s) => s.bg(t.hover))
    .on_click((_e, cx) => {
      if (view.collapsedDirs.has(row.key)) view.collapsedDirs.delete(row.key);
      else view.collapsedDirs.add(row.key);
      cx.notify();
    })
    .on_hover((hovered, cx) => view.setHoveredRow(rowKey, hovered, cx))
    .child(icon(row.collapsed ? "chevron-right" : "chevron-down", 11, t.dim))
    .child(icon("folder", 12, t.muted))
    .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(row.name))
    .child(div().flex_none().text_size(10).text_color(t.dim).child(String(row.fileCount)))
    .when(showActions && group === "staged", (e) =>
      e.child(iconBtn(`scm-unstage-dir-${prefix}${row.key}`, "minus", t.muted, t, (_ev, cx) => view.unstagePaths(row.allItems.map((i) => i.path), cx, source), { size: 11, box: 18 })),
    )
    .when(showActions && group === "changes", (e) =>
      e
        .child(iconBtn(`scm-discard-dir-${prefix}${row.key}`, "undo", t.muted, t, (_ev, cx) => view.confirmDiscardItems(row.allItems, cx, `folder "${row.path}"`, source), { size: 11, box: 18 }))
        .child(iconBtn(`scm-stage-dir-${prefix}${row.key}`, "plus", t.muted, t, (_ev, cx) => view.stagePaths(row.allItems.map((i) => i.path), cx, source), { size: 11, box: 18 })),
    )
    .when(showActions && group === "merge", (e) =>
      e.child(iconBtn(`scm-resolve-dir-${prefix}${row.key}`, "plus", t.muted, t, (_ev, cx) => view.stagePaths(row.allItems.map((i) => i.path), cx, source), { size: 11, box: 18 })),
    );
}

function renderVisibleRepoHeader(view, source, count, t) {
  const key = `repo:${source.root}`;
  const open = view.sections[key] !== false;
  const name = source.root.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || source.root;
  const branch = source.branch || "";
  const ahead = source.active ? (view.branch?.ahead ?? source.ahead ?? 0) : (source.ahead ?? 0);
  const behind = source.active ? (view.branch?.behind ?? source.behind ?? 0) : (source.behind ?? 0);
  const dirty = Number(count) || 0;
  const repoForMenu = (view.repos ?? []).find((r) => r.root === source.root)
    ?? { root: source.root, name, branch, dirty };
  const toggle = (cx) => {
    view.sections[key] = !open;
    cx.notify();
  };
  return h_flex()
    .id(`scm-visible-repo-${source.root}`)
    .h(28)
    .flex_none()
    .px(8)
    .gap(5)
    .items_center()
    .rounded(4)
    .when(source.active, (e) => e.bg(t.selected))
    .hover((s) => s.bg(source.active ? t.selected : t.hover))
    .tooltip(source.root)
    .on_click((e, cx) => {
      if (e?.modifiers?.alt || e?.modifiers?.platform || e?.modifiers?.control) { toggle(cx); return; }
      if (!source.active && typeof view.showRepository === "function") view.showRepository(source.root, cx);
    })
    .on_mouse_down("right", (e, cx) => {
      cx.stop_propagation();
      view.openRepoMenu?.(repoForMenu, e, cx);
    })
    .child(iconBtn(`scm-repo-collapse-${source.root}`, open ? "chevron-down" : "chevron-right", t.dim, t, (_ev, cx) => toggle(cx), { size: 11, box: 16, label: open ? "Collapse Repository" : "Expand Repository" }))
    .child(icon("folder", 12, source.active ? t.accent : t.muted))
    .child(div().flex_1().min_w(0).truncate().text_size(12.5).when(source.active, (e) => e.font_medium()).text_color(t.foreground).child(name))
    .when(Boolean(branch), (e) =>
      e.child(
        h_flex()
          .id(`scm-branch-${source.root}`)
          .h(22)
          .px(6)
          .gap(4)
          .items_center()
          .rounded(4)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .tooltip(`Current branch: ${branch}`)
          .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
          .on_click((ev, cx) => {
            ev?.stop_propagation?.();
            if (!source.active && typeof view.showRepository === "function") view.showRepository(source.root, cx);
            if (source.active) view.openBranchPopover(cx);
          })
          .child(icon("git-branch", 11, t.muted))
          .child(div().max_w(110).min_w(0).truncate().text_size(11).text_color(t.muted).child(`${branch}${dirty > 0 ? "*" : ""}`)),
      ),
    )
    .when(behind > 0 || ahead > 0, (e) =>
      e.child(
        div()
          .flex_none()
          .text_size(10.5)
          .text_color(t.muted)
          .child(`${behind > 0 ? `↓${behind}` : ""}${ahead > 0 ? `↑${ahead}` : ""}`),
      ),
    )
    .child(iconBtn(`scm-repo-refresh-${source.root}`, "refresh", t.muted, t, (_ev, cx) => {
      if (typeof view.refreshRepository === "function") view.refreshRepository(source.root, cx);
    }, { size: 12, box: 20, label: "Refresh Repository" }))
    .when(source.active, (e) =>
      e.child(iconBtn(`scm-repo-commit-${source.root}`, "check", t.muted, t, (_ev, cx) => {
        const action = view.primaryActionForSource?.(source);
        if (action) view.runPrimaryActionFor(action, source, cx);
      }, { size: 12, box: 20, label: "Commit" })),
    )
    .child(iconBtn(`scm-repo-more-${source.root}`, "ellipsis", t.muted, t, (_ev, cx) => view.openRepoMenu?.(repoForMenu, _ev, cx), { size: 12, box: 20, label: "Repository Actions" }))
    .child(
      div()
        .min_w(22)
        .px(6)
        .py(0.5)
        .rounded(10)
        .bg(t.raised)
        .text_center()
        .text_size(10.5)
        .text_color(t.muted)
        .child(String(dirty)),
    );
}

export function renderResourceGroups(view, t) {
  const filter = view.filterQuery.trim().toLowerCase();
  const match = (item) => !filter || item.path.toLowerCase().includes(filter);
  const isTree = view.viewMode === "tree";
  const sources = typeof view.visibleSources === "function" ? view.visibleSources() : [view.sourceFor(view.root)];
  const rows = [];

  if (view.root) {
    // VS Code's Changes view: a title, then one block per visible repository
    // (repo row, message box + commit button, resource groups). Keeping the
    // same block for one or many repositories stops the composer jumping when
    // the active repository changes.
    const changesOpen = view.sections.changesView !== false;
    rows.push(
      h_flex()
        .id("scm-section-changes")
        .h(28)
        .flex_none()
        .px(8)
        .gap(5)
        .items_center()
        .when(changesOpen, (e) => e.border_b(1).border_color(t.border))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => {
          view.sections.changesView = !changesOpen;
          cx.notify();
        })
        .child(icon(changesOpen ? "chevron-down" : "chevron-right", 12, t.dim))
        .child(div().flex_1().text_size(12).font_semibold().text_color(t.foreground).child("Changes"))
        .child(iconBtn("scm-changes-view-more", "ellipsis", t.muted, t, (e, cx) => {
          cx.stop_propagation();
          view.showMenu?.({ kind: "more" }, cx);
        }, { size: 12, box: 20, label: "Changes Actions" })),
    );
    view.pushNavRow?.({ type: "group", key: "group:changes-view", groupKey: "changesView" }, rows.length - 1);
    if (!changesOpen) return rows;
  }

  for (const source of sources) {
    const groups = source.groups ?? { merge: [], staged: [], changes: [] };
    const merge = sortChanges((groups.merge ?? []).filter(match), view.fileSort);
    const staged = sortChanges((groups.staged ?? []).filter(match), view.fileSort);
    const changes = sortChanges((groups.changes ?? []).filter(match), view.fileSort);
    const total = merge.length + staged.length + changes.length;
    const uniqueTotal = new Set([...merge, ...staged, ...changes].map((file) => file.path)).size;

    rows.push(renderVisibleRepoHeader(view, source, uniqueTotal, t));
    view.pushNavRow?.({ type: "repo", key: `repo:${source.root}`, root: source.root, source }, rows.length - 1);
    if (view.sections[`repo:${source.root}`] === false) continue;
    // One retained composer per source, always in the same place in its block.
    if (typeof view.renderComposer === "function") {
      const composer = view.renderComposer(t, source);
      if (composer) rows.push(composer);
    }

    const pushGroup = (group, items) => {
      const groupKey = source.active ? group : `${source.root}:${group}`;
      rows.push(renderGroupHeader(view, group, items.length, t, source));
      view.pushNavRow?.({ type: "group", key: `group:${groupKey}`, groupKey, group, source }, rows.length - 1);
      if (view.sections[groupKey] === false) return;
      if (isTree) {
        const flat = flattenTree(buildTree(items), view.collapsedDirs, source.active ? group : `${source.root}:${group}`);
        for (const r of flat) {
          if (r.kind === "dir") {
            rows.push(renderDirRow(view, r, group, t, source));
            view.pushNavRow?.({ type: "dir", key: `dir:${source.root}:${group}:${r.key}`, dirKey: r.key, group, source }, rows.length - 1);
          } else {
            rows.push(renderFileRow(view, r.item, group, r.depth, t, true, source));
            view.pushNavRow?.({ type: "file", key: `file:${source.root}:${group}:${r.path}`, path: r.path, item: r.item, group, source }, rows.length - 1);
          }
        }
      } else {
        for (const item of items) {
          rows.push(renderFileRow(view, item, group, 0, t, false, source));
          view.pushNavRow?.({ type: "file", key: `file:${source.root}:${group}:${item.path}`, path: item.path, item, group, source }, rows.length - 1);
        }
      }
    };

    if (merge.length > 0) pushGroup("merge", merge);
    if (staged.length > 0) pushGroup("staged", staged);
    if (changes.length > 0) pushGroup("changes", changes);

    if (total === 0) {
      const message = source.error ? `Could not read ${source.root}: ${source.error}`
        : (source.loading || view.loading) ? "Loading changes…"
        : filter ? `No files matching "${view.filterQuery}"`
        : "No uncommitted changes";
      rows.push(
        h_flex()
          .ml(14)
          .pl(10)
          .pr(8)
          .py(6)
          .border_l(1)
          .border_color(t.border)
          .text_size(11.5)
          .text_color(source.error ? t.ansi1 : t.dim)
          .child(message),
      );
    }
  }

  if (sources.length === 0 || (view.error || !view.root)) {
    rows.push(
      div()
        .px(10)
        .py(8)
        .text_size(12)
        .text_color(t.dim)
        .child(view.error || (view.loading ? "Loading changes…" : "No folder")),
    );
    if (!view.root && typeof view.initializeRepository === "function") {
      const btn = (id, label, onClick) =>
        h_flex()
          .id(id)
          .mx(10)
          .mb(4)
          .h(26)
          .px(10)
          .items_center()
          .justify_center()
          .rounded(6)
          .bg(t.raised)
          .text_size(11.5)
          .text_color(t.foreground)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => onClick(cx))
          .child(label);
      rows.push(btn("scm-init-repo", "Initialize Repository", (cx) => view.initializeRepository(cx)));
      rows.push(btn("scm-open-repo", "Open Repository…", (cx) => view.openRepository(cx)));
      rows.push(btn("scm-clone-repo", "Clone Repository…", (cx) => view.openClonePrompt(cx)));
    }
  }

  return rows;
}

function refBadgeColor(kind, t) {
  if (kind === "head") return { bg: t.accent + "28", fg: t.accent };
  if (kind === "remote") return { bg: t.ansi5 + "24", fg: t.ansi5 };
  if (kind === "tag") return { bg: t.ansi3 + "24", fg: t.ansi3 };
  return { bg: t.raised, fg: t.muted };
}

function renderRepoSubgroup(view, repoRoot, key, label, count, t, extraBtn = null) {
  const openKey = `${repoRoot}:${key}`;
  const open = view.expandedRepoSubs.has(openKey);
  return h_flex()
    .id(`scm-rsub-${repoRoot}-${key}`)
    .h(23)
    .flex_none()
    .pl(22)
    .pr(6)
    .gap(5)
    .items_center()
    .rounded(5)
    .cursor_pointer()
    .hover((s) => s.bg(t.hover))
    .on_click((_e, cx) => {
      if (open) view.expandedRepoSubs.delete(openKey);
      else view.expandedRepoSubs.add(openKey);
      cx.notify();
    })
    .child(icon(open ? "chevron-down" : "chevron-right", 10.5, t.dim))
    .child(div().text_size(11).font_medium().text_color(t.muted).child(label))
    .child(div().px(4).py(0.5).rounded(7).bg(t.raised).text_size(9.5).text_color(t.dim).child(String(count)))
    .child(div().flex_1())
    .when(Boolean(extraBtn), (e) => e.child(extraBtn));
}

export function renderRepositoriesSection(view, t) {
  const rawRepos = view.repos ?? [];
  if (rawRepos.length === 0) return null;
  const starred = view.starredRepos ?? new Set();
  const repos = [...rawRepos].sort((a, b) => Number(starred.has(b.root)) - Number(starred.has(a.root)));
  const open = view.sections.repositories !== false;
  const rows = [];

  rows.push(
    h_flex()
      .id("scm-section-repositories")
      .h(28)
      .flex_none()
      .px(8)
      .gap(5)
      .items_center()
      .when(open, (e) => e.border_b(1).border_color(t.border))
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => {
        view.sections.repositories = !open;
        cx.notify();
      })
      .child(icon(open ? "chevron-down" : "chevron-right", 12, t.dim))
      .child(div().flex_1().text_size(12).font_semibold().text_color(t.foreground).child("Repositories"))
      .child(iconBtn("scm-repos-more", "ellipsis", t.muted, t, (_ev, cx) => {
        cx.stop_propagation();
        view.showMenu?.({ kind: "more" }, cx);
      }, { size: 12, box: 20, label: "Repository Actions" })),
  );

  if (open) {
    for (const repo of repos) {
      const selected = typeof view.isActiveSource === "function"
        ? view.isActiveSource({ root: repo.root, on: view.on })
        : repo.root === view.root;
      const visible = typeof view.isRepoVisible === "function"
        ? view.isRepoVisible(repo.root)
        : view.visibleRepos?.has(repo.root) ?? selected;
      const expanded = view.expandedRepos.has(repo.root);
      const isStarred = starred.has(repo.root);
      const dirty = selected ? view.files.length : (repo.dirty ?? 0);
      const branchLabel = (selected ? (view.branch?.name || repo.branch) : repo.branch) || "HEAD";
      const ahead = selected ? (view.branch?.ahead ?? repo.ahead ?? 0) : (repo.ahead ?? 0);
      const behind = selected ? (view.branch?.behind ?? repo.behind ?? 0) : (repo.behind ?? 0);
      const hasSync = ahead > 0 || behind > 0;

      rows.push(
        h_flex()
          .id(`scm-repo-${repo.root}`)
          .h(28)
          .flex_none()
          .px(8)
          .gap(5)
          .items_center()
          .rounded(4)
          .cursor_pointer()
          .when(visible, (e) => e.bg(t.selected))
          .hover((s) => s.bg(visible ? t.selected : t.hover))
          .tooltip(`${repo.root} · Click to show only this repo, Alt+click to multi-select`)
          .on_click((e, cx) => {
            if (typeof view.clickRepo === "function") view.clickRepo(repo.root, e, cx);
            else view.toggleRepoVisible(repo.root, cx);
          })
          .on_mouse_down("right", (e, cx) => {
            cx.stop_propagation();
            view.openRepoMenu(repo, e, cx);
          })
          .child(
            iconBtn(
              `scm-repo-exp-${repo.root}`,
              expanded ? "chevron-down" : "chevron-right",
              t.dim,
              t,
              (_ev, cx) => view.toggleRepoExpand(repo.root, cx),
              { size: 11, box: 16 },
            ),
          )
          .child(icon("folder", 12, selected ? t.accent : visible ? t.foreground : t.dim))
          .when(isStarred, (e) => e.child(div().flex_none().text_size(10).text_color(t.blocked).child("★")))
          .child(div().flex_1().min_w(0).truncate().text_size(12.5).when(selected, (e) => e.font_medium()).text_color(visible ? t.foreground : t.muted).child(repo.name))
          .child(
            h_flex()
              .flex_none()
              .gap(3)
              .items_center()
              .max_w(105)
              .child(icon("git-branch", 11, t.dim))
              .child(div().min_w(0).truncate().text_size(11).text_color(t.muted).child(`${branchLabel}${dirty > 0 ? "*" : ""}`)),
          )
          .when(hasSync, (e) =>
            e.child(
              div()
                .flex_none()
                .text_size(10)
                .text_color(t.muted)
                .child(`${behind > 0 ? `${behind}↓` : ""}${behind > 0 && ahead > 0 ? " " : ""}${ahead > 0 ? `${ahead}↑` : ""}`),
            ),
          )
          .child(
            iconBtn(
              `scm-repo-sync-${repo.root}`,
              "refresh",
              t.muted,
              t,
              (_ev, cx) => view.syncRepository(repo.root, cx),
              { size: 12, box: 20, label: "Sync Repository" },
            ),
          )
          .child(
            iconBtn(
              `scm-repo-more-${repo.root}`,
              "ellipsis",
              t.muted,
              t,
              (ev, cx) => {
                cx.stop_propagation();
                view.openRepoMenu(repo, ev, cx);
              },
              { size: 12, box: 20, label: "Repository Actions" },
            ),
          )
          .child(
            div()
              .flex_none()
              .min_w(22)
              .px(6)
              .py(0.5)
              .rounded(10)
              .bg(dirty > 0 ? t.accent + "22" : t.raised)
              .text_center()
              .text_size(10.5)
              .text_color(dirty > 0 ? t.accent : t.muted)
              .child(String(dirty)),
          ),
      );
      view.pushNavRow?.({ type: "repo", key: `repo:${repo.root}`, root: repo.root }, rows.length - 1);

      // GitLens expandable Repository sub-tree: Branches, Remotes, Tags, Worktrees, Contributors
      if (expanded) {
        const details = view.repoDetails.get(repo.root);
        if (!details || (details.on ?? null) !== (view.on ?? null)) {
          rows.push(div().pl(28).py(3).text_size(11).text_color(t.dim).child("Loading repository…"));
          continue;
        }

        // 1. Branches
        const allBranches = [...(details.branches?.local ?? []), ...(details.branches?.remote ?? [])];
        rows.push(
          renderRepoSubgroup(
            view,
            repo.root,
            "branches",
            "Branches",
            allBranches.length,
            t,
            iconBtn(`scm-rsub-br-new-${repo.root}`, "plus", t.muted, t, (_ev, cx) => {
              view.selectRepository(repo.root, cx);
              view.openBranchPopover(cx);
            }, { size: 10.5, box: 16 }),
          ),
        );
        if (view.expandedRepoSubs.has(`${repo.root}:branches`)) {
          for (const b of details.branches?.local ?? []) {
            rows.push(
              h_flex()
                .id(`scm-rbr-${repo.root}-${b.name}`)
                .h(22)
                .flex_none()
                .pl(34)
                .pr(6)
                .gap(5)
                .items_center()
                .rounded(5)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover))
                .on_click((_ev, cx) => {
                  if (!b.current) view.checkoutBranchInRepo(repo.root, b.name, false, cx);
                })
                .on_mouse_down("right", (ev, cx) => {
                  cx.stop_propagation();
                  view.openBranchItemMenu(repo.root, b, false, ev, cx);
                })
                .child(icon(b.current ? "check" : "git-branch", 11, b.current ? t.accent : t.dim))
                .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(b.current ? t.foreground : t.muted).child(b.name))
                .when(Boolean(b.track), (el) => el.child(div().flex_none().text_size(9.5).text_color(t.dim).child(b.track.replace(/^\[|\]$/g, "")))),
            );
          }
          for (const rb of (details.branches?.remote ?? []).slice(0, 20)) {
            rows.push(
              h_flex()
                .id(`scm-rbr-rem-${repo.root}-${rb.name}`)
                .h(22)
                .flex_none()
                .pl(34)
                .pr(6)
                .gap(5)
                .items_center()
                .rounded(5)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover))
                .on_click((_ev, cx) => view.checkoutBranchInRepo(repo.root, rb.name, true, cx))
                .child(icon("git-branch", 10.5, t.ansi5))
                .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(rb.name)),
            );
          }
        }

        // 2. Remotes
        rows.push(renderRepoSubgroup(view, repo.root, "remotes", "Remotes", details.remotes.length, t));
        if (view.expandedRepoSubs.has(`${repo.root}:remotes`)) {
          if (details.remotes.length === 0) {
            rows.push(div().pl(36).py(2).text_size(10.5).text_color(t.dim).child("No remotes configured"));
          } else {
            for (const rem of details.remotes) {
              rows.push(
                h_flex()
                  .id(`scm-rrem-${repo.root}-${rem.name}`)
                  .h(22)
                  .flex_none()
                  .pl(34)
                  .pr(6)
                  .gap(5)
                  .items_center()
                  .rounded(5)
                  .hover((s) => s.bg(t.hover))
                  .child(div().flex_none().text_size(11).font_medium().text_color(t.foreground).child(rem.name))
                  .child(div().flex_1().min_w(0).truncate().text_size(10).text_color(t.dim).child(rem.fetchUrl || rem.pushUrl))
                  .child(iconBtn(`scm-rrem-fetch-${repo.root}-${rem.name}`, "refresh", t.muted, t, (_ev, cx) => view.fetchRemote(repo.root, rem.name, cx), { size: 10.5, box: 16 })),
              );
            }
          }
        }

        // 3. Tags
        rows.push(
          renderRepoSubgroup(
            view,
            repo.root,
            "tags",
            "Tags",
            details.tags.length,
            t,
            iconBtn(`scm-rsub-tag-new-${repo.root}`, "plus", t.muted, t, (_ev, cx) => view.openCreateTagPrompt(repo.root, "HEAD", cx), { size: 10.5, box: 16 }),
          ),
        );
        if (view.expandedRepoSubs.has(`${repo.root}:tags`)) {
          if (details.tags.length === 0) {
            rows.push(div().pl(36).py(2).text_size(10.5).text_color(t.dim).child("No tags"));
          } else {
            for (const tag of details.tags.slice(0, 30)) {
              rows.push(
                h_flex()
                  .id(`scm-rtag-${repo.root}-${tag.name}`)
                  .h(22)
                  .flex_none()
                  .pl(34)
                  .pr(6)
                  .gap(5)
                  .items_center()
                  .rounded(5)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover))
                  .on_mouse_down("right", (ev, cx) => {
                    cx.stop_propagation();
                    view.openTagItemMenu(repo.root, tag, ev, cx);
                  })
                  .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.foreground).child(tag.name))
                  .child(div().flex_none().text_size(10).text_color(t.dim).child(tag.hash)),
              );
            }
          }
        }

        // 4. Worktrees
        rows.push(renderRepoSubgroup(view, repo.root, "worktrees", "Worktrees", details.worktrees.length, t));
        if (view.expandedRepoSubs.has(`${repo.root}:worktrees`)) {
          for (const wt of details.worktrees) {
            rows.push(
              h_flex()
                .id(`scm-rwt-${repo.root}-${wt.path}`)
                .h(22)
                .flex_none()
                .pl(34)
                .pr(6)
                .gap(5)
                .items_center()
                .rounded(5)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover))
                .on_click((_ev, cx) => view.showRepository(wt.path, cx))
                .child(icon("folder", 10.5, wt.path === view.root ? t.accent : t.dim))
                .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.foreground).child(wt.name))
                .child(div().flex_none().text_size(10).text_color(t.dim).child(wt.branch || wt.head)),
            );
          }
        }

        // 5. Contributors
        rows.push(renderRepoSubgroup(view, repo.root, "contributors", "Contributors", details.contributors.length, t));
        if (view.expandedRepoSubs.has(`${repo.root}:contributors`)) {
          for (const ct of details.contributors.slice(0, 25)) {
            const activeAuthor = view.commitAuthorFilter === ct.email;
            rows.push(
              h_flex()
                .id(`scm-rcon-${repo.root}-${ct.email}`)
                .h(22)
                .flex_none()
                .pl(34)
                .pr(6)
                .gap(5)
                .items_center()
                .rounded(5)
                .cursor_pointer()
                .when(activeAuthor, (e) => e.bg(t.selected))
                .hover((s) => s.bg(activeAuthor ? t.selected : t.hover))
                .on_click((_ev, cx) => view.filterCommitsByAuthor(ct.email, ct.name, cx, repo.root))
                .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.foreground).child(ct.name))
                .child(div().flex_none().text_size(10).text_color(t.dim).child(`${ct.count}`)),
            );
          }
        }

        // 6. Stashes (optional in GitLens, part of VS Code's stash menu)
        const stashes = details.stashes ?? [];
        rows.push(
          renderRepoSubgroup(
            view,
            repo.root,
            "stashes",
            "Stashes",
            stashes.length,
            t,
            iconBtn(`scm-rsub-stash-new-${repo.root}`, "plus", t.muted, t, (_ev, cx) => view.stashSave(repo.root, cx), { size: 10.5, box: 16, label: "Stash All Changes" }),
          ),
        );
        if (view.expandedRepoSubs.has(`${repo.root}:stashes`)) {
          if (stashes.length === 0) {
            rows.push(div().pl(36).py(2).text_size(10.5).text_color(t.dim).child("No stashes"));
          } else {
            for (const st of stashes.slice(0, 30)) {
              rows.push(
                h_flex()
                  .id(`scm-rstash-${repo.root}-${st.ref}`)
                  .h(22)
                  .flex_none()
                  .pl(34)
                  .pr(6)
                  .gap(5)
                  .items_center()
                  .rounded(5)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover))
                  .on_click((_ev, cx) => view.stashApply(st.ref, cx, { root: repo.root, on: view.on }))
                  .on_mouse_down("right", (ev, cx) => {
                    cx.stop_propagation();
                    view.openStashMenu(repo.root, st, ev, cx);
                  })
                  .child(icon("archive", 10.5, t.dim))
                  .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.foreground).child(st.subject || st.ref))
                  .child(div().flex_none().text_size(9.5).text_color(t.dim).child(st.ref)),
              );
            }
          }
        }
      }
    }
  }

  if (open) rows.push(div().h(1).w_full().flex_none().bg(t.border));
  return rows;
}

export function renderGraphSection(view, t) {
  if (!view.root || !view.hasHead) return null;
  const open = view.sections.graph;
  const repoSubOpen = true;
  // Deduplicate by hash: `Incoming` and an all-branches history can contain
  // the same commit, and a duplicate would share one element id and one lane.
  const seen = new Set();
  const commits = [];
  for (const commit of view.commits ?? []) {
    if (view.hideMergeCommits && commit.isMerge) continue;
    if (seen.has(commit.hash)) continue;
    seen.add(commit.hash);
    commits.push(commit);
  }
  const repoName = view.root.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "repo";
  const branchName = view.branch?.name || "HEAD";
  const grouped = groupCommitsByDate(commits);
  const rows = [];

  // Incoming and this branch's history are separate chains: lay out each on
  // its own so a lane from one never runs into the other. `git log` prints
  // each newest first, which is what layoutGraph expects. Parents outside the
  // current page (or hidden merge commits) are projected away so no lane waits
  // forever for a row that will never be drawn.
  const incoming = commits.filter((c) => c.incoming);
  const history = commits.filter((c) => !c.incoming);
  const layouts = [...layoutGraph(incoming), ...layoutGraph(history)];
  const graphByHash = new Map([...incoming, ...history].map((c, i) => [c.hash, layouts[i]]));
  const maxLanes = Math.max(1, ...layouts.map((g) => Math.max(g.width, g.afterWidth)));
  const gap = maxLanes > 8 ? 6 : 9;
  const pad = 5;
  const graphWidth = pad + (maxLanes - 1) * gap + 7;
  const palette = (g) => [t.ansi4, t.ansi2, t.ansi3, t.ansi5, t.ansi6, t.ansi1, t.accent, t.blocked][g % 8];

  const drawGraph = (row, height) => {
    const parts = [];
    const byColor = new Map();
    for (const segment of graphSegments(row, { gap, pad, rowHeight: height })) {
      if (!byColor.has(segment.color)) byColor.set(segment.color, []);
      byColor.get(segment.color).push(...segment.points);
    }
    for (const [color, points] of byColor) {
      let builder = PathBuilder.stroke(2);
      for (let i = 0; i < points.length; i += 4) builder = builder.move_to(points[i], points[i + 1]).line_to(points[i + 2], points[i + 3]);
      const path = builder.build();
      if (path) parts.push(window.paint_path(path, palette(color)).absolute().top(0).left(0).w(graphWidth).h(height));
    }
    if (row.lane >= 0) {
      parts.push(
        div()
          .absolute()
          .left(pad + row.lane * gap - 3)
          .top(height / 2 - 3)
          .size(6)
          .rounded(3)
          .bg(palette(row.color)),
      );
    }
    return div().w(graphWidth).h(height).flex_none().relative().children(parts);
  };

  const commitFileRow = (c, cf, depth = 0, through = []) => {
    const parts = cf.path.split("/");
    const name = parts.pop();
    const dir = parts.join("/");
    const sel = view.diffTarget?.kind === "commit" && view.diffTarget?.hash === c.hash && view.diffTarget?.path === cf.path;
    const source = typeof view.sourceFor === "function" ? view.sourceFor(view.root) : { root: view.root };
    return h_flex()
      .id(`scm-cfile-${c.hash}-${cf.path}`)
      .h(23)
      .flex_none()
      .pl(0)
      .pr(8)
      .gap(5)
      .items_center()
      .rounded(5)
      .cursor_pointer()
      .when(sel, (e) => e.bg(t.selected))
      .hover((s) => s.bg(sel ? t.selected : t.hover))
      .on_click((_e, cx) => view.openCommitFileDiff(c, cf.path, cx, source))
      .on_mouse_down("right", (e, cx) => {
        cx.stop_propagation();
        if (typeof view.openCommitFileMenu === "function") view.openCommitFileMenu(c, cf, e, cx, source);
      })
      .child(div().w(33 + depth * 14).flex_none())
      .child(drawGraph({ lane: -1, color: 0, through, edges: [] }, 23))
      .child(icon("file", 11, t.dim))
      .child(div().min_w(0).truncate().text_size(11.5).text_color(t.foreground).child(name))
      .when(Boolean(dir), (e) => e.child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(dir)))
      .when((cf.add ?? 0) > 0, (e) => e.child(div().flex_none().text_size(10).text_color(t.ansi2).child(`+${cf.add}`)))
      .when((cf.del ?? 0) > 0, (e) => e.child(div().flex_none().text_size(10).text_color(t.ansi1).child(`−${cf.del}`)))
      .child(div().w(12).flex_none().text_right().text_size(10.5).font_semibold().text_color(statusColor(cf.status, t)).child(cf.status));
  };

  // GitLens leads each row with the author's avatar; without network images an
  // initial in the author's lane color stands in for it.
  const avatar = (c) => {
    const name = c.isYou ? "You" : (c.author || "?");
    const initial = name.trim().charAt(0).toUpperCase() || "?";
    let sum = 0;
    for (const ch of name) sum += ch.charCodeAt(0);
    const color = palette(sum % 8);
    return div()
      .size(14)
      .flex_none()
      .rounded(7)
      .flex()
      .items_center()
      .justify_center()
      .bg(color + "33")
      .text_size(9)
      .font_semibold()
      .text_color(color)
      .tooltip(name)
      .child(initial);
  };

  rows.push(
    h_flex()
      .id("scm-section-graph")
      .h(30)
      .flex_none()
      .px(8)
      .gap(5)
      .items_center()
      .when(open, (e) => e.border_b(1).border_color(t.border))
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => {
        view.sections.graph = !open;
        if (view.sections.graph && commits.length === 0) view.refreshMeta(cx);
        cx.notify();
      })
      .child(icon(open ? "chevron-down" : "chevron-right", 12, t.dim))
      .child(div().text_size(12).font_semibold().text_color(t.foreground).child("Commits"))
      .child(div().min_w(0).truncate().text_size(11).text_color(t.muted).child(`${branchName}${commits.length > 0 ? ` · ${commits.length}${view.commitsHasMore ? "+" : ""}` : ""}`))
      .child(div().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(view.lastFetchedLabel?.() || ""))
      .child(div().flex_1())
      .child(iconBtn("scm-graph-push", "arrow-up", t.muted, t, (_ev, cx) => view.push(cx), { size: 12, box: 20, label: "Push" }))
      .child(iconBtn("scm-graph-pull", "arrow-down", t.muted, t, (_ev, cx) => view.pull(cx), { size: 12, box: 20, label: "Pull" }))
      .child(iconBtn("scm-graph-fetch", "refresh", t.muted, t, (_ev, cx) => view.fetch(cx), { size: 12, box: 20, label: "Fetch" }))
      .child(iconBtn("scm-graph-undo", "undo", t.muted, t, (_ev, cx) => view.undoLastCommit(cx), { size: 12, box: 20, label: "Undo Last Commit" }))
      .child(iconBtn(
        "scm-commits-search-toggle",
        "search",
        view.commitSearchOpen ? t.accent : t.muted,
        t,
        (_ev, cx) => view.toggleCommitSearch(cx),
        { size: 12, box: 20, bg: view.commitSearchOpen ? t.selected : null, label: "Search Commits" },
      ))
      .child(
        div()
          .id("scm-commits-my")
          .px(5)
          .py(1)
          .rounded(4)
          .bg(view.myCommitsOnly ? t.accent + "22" : t.raised)
          .text_size(9.5)
          .text_color(view.myCommitsOnly ? t.accent : t.muted)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((e, cx) => {
            cx.stop_propagation();
            view.toggleMyCommitsOnly(cx);
          })
          .child("My"),
      )
      .child(
        div()
          .id("scm-commits-scope")
          .px(5)
          .py(1)
          .rounded(4)
          .bg(view.commitsAllBranches ? t.accent + "22" : t.raised)
          .text_size(9.5)
          .text_color(view.commitsAllBranches ? t.accent : t.muted)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((e, cx) => {
            cx.stop_propagation();
            view.toggleCommitsAllBranches(cx);
          })
          .child(view.commitsAllBranches ? "All" : "Branch"),
      )
      .child(iconBtn("scm-graph-more", "ellipsis", t.muted, t, (_ev, cx) => view.showMenu?.({ kind: "more" }, cx), { size: 12, box: 20, label: "Commits Actions" })),
  );

  if (open) {
    if (view.commitSearchOpen) {
      rows.push(
        h_flex()
          .id("scm-commit-search-row")
          .px(6)
          .py(3)
          .gap(5)
          .items_center()
          .child(
            h_flex()
              .flex_1()
              .h(24)
              .px(7)
              .gap(5)
              .items_center()
              .rounded(5)
              .bg(t.surface)
              .border_1()
              .border_color(t.border)
              .cursor_text()
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .child(icon("search", 10.5, t.dim))
              .child(Input.new(view.commitSearchInput).h_full().text_size(11.5).text_color(t.foreground)),
          )
          .when(Boolean(view.commitSearchQuery), (e) =>
            e.child(iconBtn("scm-commit-search-clear", "x", t.muted, t, (_ev, cx) => view.clearCommitSearch(cx), { size: 10, box: 18 })),
          ),
      );
    }

    // Repo + branch sub-header (GitLens style: `⌄ root  master`)

    if (repoSubOpen) {
      // GitLens branch comparison: the working tree against the checked-out branch.
      rows.push(
        h_flex()
          .id("scm-compare-working")
          .h(22)
          .flex_none()
          .pl(18)
          .pr(8)
          .gap(5)
          .items_center()
          .rounded(5)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => view.openCompareRefPicker?.(cx, "working"))
          .child(icon("git-branch", 11, t.muted))
          .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.foreground).child("Compare Working Tree with <branch, tag, or ref>")),
      );
      rows.push(
        h_flex()
          .id("scm-compare-ref")
          .h(22)
          .flex_none()
          .pl(18)
          .pr(8)
          .gap(5)
          .items_center()
          .rounded(5)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => view.openCompareRefPicker(cx, "branch"))
          .child(icon("git-branch", 11, t.muted))
          .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.foreground).child(`Compare ${branchName} with Branch…`)),
      );

      // Author filter pill (when filtering by a Contributor or My Commits Only)
      if (view.commitAuthorFilter && !view.myCommitsOnly) {
        rows.push(
          h_flex()
            .id("scm-commits-author-chip")
            .mx(10)
            .my(2)
            .px(7)
            .py(3)
            .gap(6)
            .items_center()
            .rounded(5)
            .bg(t.accent + "1a")
            .child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.accent).child(`Author: ${view.commitAuthorLabel || view.commitAuthorFilter}`))
            .child(iconBtn("scm-commits-author-clear", "x", t.accent, t, (_ev, cx) => view.clearAuthorFilter(cx), { size: 10, box: 16 })),
        );
      }

      // GitLens Branch Tracking Status rows (Behind / Ahead of upstream)
      if (view.branch?.upstream && !view.commitsAllBranches) {
        const behind = view.branch.behind ?? 0;
        const ahead = view.branch.ahead ?? 0;
        if (behind === 0 && ahead === 0) {
          rows.push(
            h_flex()
              .id("scm-tracking-uptodate")
              .h(22)
              .flex_none()
              .pl(18)
              .pr(8)
              .gap(5)
              .items_center()
              .text_size(11.5)
              .text_color(t.muted)
              .child(icon("cloud", 11, t.muted))
              .child(div().flex_1().min_w(0).truncate().child(`Up to date with ${view.branch.upstream}`))
              .when(Boolean(view.lastFetchedLabel), (e) => e.child(div().flex_none().text_size(10.5).text_color(t.dim).child(view.lastFetchedLabel()))),
          );
        }
        if (behind > 0) {
          rows.push(
            h_flex()
              .id("scm-tracking-behind")
              .h(22)
              .flex_none()
              .pl(18)
              .pr(8)
              .gap(5)
              .items_center()
              .rounded(5)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .on_click((_ev, cx) => view.pull(cx))
              .child(icon("arrow-down", 10.5, t.ansi5))
              .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.foreground).child(`${behind} commit${behind === 1 ? "" : "s"} behind ${view.branch.upstream} · Pull`)),
          );
        }
        if (ahead > 0) {
          rows.push(
            h_flex()
              .id("scm-tracking-ahead")
              .h(22)
              .flex_none()
              .pl(18)
              .pr(8)
              .gap(5)
              .items_center()
              .rounded(5)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .on_click((_ev, cx) => view.push(cx))
              .child(icon("arrow-up", 10.5, t.ansi4))
              .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.foreground).child(`${ahead} commit${ahead === 1 ? "" : "s"} ahead of ${view.branch.upstream} · Push`)),
          );
        }
      }

      if (view.commitSearchError) {
        rows.push(div().px(18).py(6).text_size(11).text_color(t.ansi1).child(`Search failed: ${view.commitSearchError}`));
      } else if (commits.length === 0) {
        rows.push(
          div()
            .px(18)
            .py(6)
            .text_size(11)
            .text_color(t.dim)
            .child(view.commitSearchQuery ? `No commits matching "${view.commitSearchQuery}"` : view.identityMissing ? "Set git user.email to filter My Commits" : view.metaError ? `Could not load commits: ${view.metaError}` : "No commits yet"),
        );
      } else {
        let lastGraph = null;
        for (let idx = 0; idx < grouped.length; idx++) {
          const entry = grouped[idx];
          if (entry.kind === "divider") {
            // Date dividers keep the lanes flowing to the next commit and use
            // the same x-origin as a commit row (chevron column included).
            const through = lastGraph?.after ?? [];
            rows.push(
              h_flex()
                .id(`scm-commit-divider-${entry.label}-${idx}`)
                .h(22)
                .flex_none()
                .pl(12)
                .gap(5)
                .items_center()
                .child(div().w(16).flex_none())
                .child(drawGraph({ lane: -1, color: 0, through, edges: [] }, 22))
                .child(div().text_size(10.5).text_color(t.dim).child(entry.label)),
            );
            continue;
          }

          const c = entry.commit;
          const graph = graphByHash.get(c.hash) ?? { lane: 0, color: 0, through: [], edges: [] };
          lastGraph = graph;
          const expanded = view.expandedCommit === c.hash;
          const commitFiles = typeof view.commitFilesFor === "function" ? view.commitFilesFor(c.hash) : view.commitFiles.get(c.hash);
          const body = typeof view.commitBody === "function" ? view.commitBody(c.hash) : null;
          const who = c.isYou ? "You" : c.author;
          const metaLine = [who, c.formattedDate || c.relDate].filter(Boolean).join(" · ");
          const through = graph.after ?? [];

          rows.push(
            h_flex()
              .id(`scm-commit-${c.hash}`)
              .h(26)
              .flex_none()
              .pl(12)
              .pr(6)
              .gap(5)
              .items_center()
              .rounded(6)
              .cursor_pointer()
              .role("tree_item")
              .accessibility_label(`${c.shortHash} ${c.subject}`)
              .when(view.focusRowKey === `commit:${c.hash}`, (e) => e.border_1().border_color(t.accent))
              .when(expanded, (e) => e.bg(t.raised))
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => view.openCommitDiff(c, cx))
              .on_mouse_down("right", (e, cx) => {
                cx.stop_propagation();
                view.openCommitMenu(c, e, cx);
              })
              .child(iconBtn(`scm-commit-expand-${c.hash}`, expanded ? "chevron-down" : "chevron-right", t.dim, t, (_e, cx) => view.toggleCommit(c.hash, cx), { size: 10.5, box: 16, label: expanded ? "Hide Commit Files" : "Show Commit Files" }))
              .child(drawGraph(graph, 26))
              .when(view.showAvatars !== false, (e) => e.child(avatar(c)))
              .when(c.incoming, (e) => e.child(div().flex_none().text_size(9.5).px(3.5).rounded(4).bg(t.ansi5 + "22").text_color(t.ansi5).child("↓")))
              .when(c.outgoing, (e) => e.child(div().flex_none().text_size(9.5).px(3.5).rounded(4).bg(t.ansi4 + "22").text_color(t.ansi4).child("↑")))
              .children(
                c.refs.slice(0, 2).map((ref) => {
                  const badge = refBadgeColor(ref.kind, t);
                  return div()
                    .flex_none()
                    .max_w(84)
                    .truncate()
                    .px(4)
                    .py(0.5)
                    .rounded(4)
                    .bg(badge.bg)
                    .text_size(9.5)
                    .text_color(badge.fg)
                    .tooltip(ref.label)
                    .child(ref.label);
                }),
              )
              .when(c.refs.length > 2, (e) =>
                e.child(
                  div()
                    .flex_none()
                    .px(4)
                    .py(0.5)
                    .rounded(4)
                    .bg(t.raised)
                    .text_size(9.5)
                    .text_color(t.muted)
                    .tooltip(c.refs.slice(2).map((r) => r.label).join("\n"))
                    .child(`+${c.refs.length - 2}`),
                ),
              )
              .child(
                h_flex()
                  .flex_1()
                  .min_w(0)
                  .gap(5)
                  .items_center()
                  .child(div().min_w(0).truncate().text_size(11.5).text_color(t.foreground).child(c.subject || "(no message)"))
                  .when(Boolean(metaLine), (e) =>
                    e.child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(metaLine)),
                  ),
              )
              .child(div().flex_none().text_size(10).text_color(t.dim).child(c.shortHash)),
          );
          view.pushNavRow?.({ type: "commit", key: `commit:${c.hash}`, commit: c }, rows.length - 1);

          if (expanded) {
            rows.push(
              h_flex()
                .id(`scm-commit-meta-${c.hash}`)
                .pl(0)
                .pr(8)
                .py(3)
                .gap(5)
                .items_center()
                .text_size(10.5)
                .text_color(t.dim)
                .child(div().w(33).flex_none())
                .child(drawGraph({ lane: -1, color: 0, through, edges: [] }, 22))
                .child(
                  h_flex()
                    .flex_1()
                    .min_w(0)
                    .gap(8)
                    .items_center()
                    .child(div().flex_1().min_w(0).truncate().child(`${who}${c.authorEmail ? ` <${c.authorEmail}>` : ""} · ${c.formattedDate || c.relDate}`))
                    .child(
                      div()
                        .id(`scm-commit-more-${c.hash}`)
                        .px(5)
                        .py(1)
                        .rounded(4)
                        .bg(t.raised)
                        .text_color(t.muted)
                        .cursor_pointer()
                        .hover((s) => s.bg(t.hover).text_color(t.foreground))
                        .on_click((e, cx) => {
                          cx.stop_propagation();
                          view.openCommitMenu(c, e, cx);
                        })
                        .child("Actions ▾"),
                    ),
                ),
            );
            if (typeof body === "string" && body && body.split("\n").slice(1).join("\n").trim()) {
              const bodyLines = body.split("\n").slice(1);
              while (bodyLines.length && !bodyLines[0].trim()) bodyLines.shift();
              while (bodyLines.length && !bodyLines[bodyLines.length - 1].trim()) bodyLines.pop();
              rows.push(
                h_flex()
                  .id(`scm-commit-body-${c.hash}`)
                  .pl(0)
                  .pr(8)
                  .py(2)
                  .gap(5)
                  .items_start()
                  .child(div().w(33).flex_none())
                  .child(drawGraph({ lane: -1, color: 0, through, edges: [] }, Math.max(18, bodyLines.length * 16 + 4)))
                  .child(
                    v_flex()
                      .flex_1()
                      .min_w(0)
                      .gap(0)
                      .children(bodyLines.map((line, at) =>
                        div()
                          .id(`scm-commit-body-${c.hash}-${at}`)
                          .min_w(0)
                          .whitespace_normal()
                          .text_size(10.5)
                          .text_color(t.muted)
                          .child(line || " "),
                      )),
                  ),
              );
            }
            if (!commitFiles) {
              rows.push(
                h_flex().pl(0).py(3).gap(5).items_center()
                  .child(div().w(33).flex_none())
                  .child(drawGraph({ lane: -1, color: 0, through, edges: [] }, 20))
                  .child(div().text_size(11).text_color(t.dim).child("Loading files…")),
              );
            } else if (commitFiles.length === 0) {
              rows.push(
                h_flex().pl(0).py(3).gap(5).items_center()
                  .child(div().w(33).flex_none())
                  .child(drawGraph({ lane: -1, color: 0, through, edges: [] }, 20))
                  .child(div().text_size(11).text_color(t.dim).child("No files changed")),
              );
            } else {
              const add = commitFiles.reduce((n, f) => n + (f.add ?? 0), 0);
              const del = commitFiles.reduce((n, f) => n + (f.del ?? 0), 0);
              const refs = (c.refs ?? []).map((r) => r.label).join(", ");
              rows.push(
                h_flex()
                  .id(`scm-commit-stats-${c.hash}`)
                  .pl(0)
                  .pr(8)
                  .py(2)
                  .gap(5)
                  .items_center()
                  .text_size(10.5)
                  .text_color(t.dim)
                  .child(div().w(33).flex_none())
                  .child(drawGraph({ lane: -1, color: 0, through, edges: [] }, 20))
                  .when((c.parents?.length ?? 0) > 0, (e) =>
                    e.child(div().flex_none().child(`Parents: ${c.parents.map((p) => p.slice(0, 7)).join(" ")}`)),
                  )
                  .when(Boolean(refs), (e) => e.child(div().flex_1().min_w(0).truncate().child(refs)))
                  .child(div().flex_none().child(`${commitFiles.length} file${commitFiles.length === 1 ? "" : "s"} · +${add} −${del}`)),
              );

              if (view.commitFileTree(c.hash, commitFiles)) {
                for (const r of flattenTree(buildTree(commitFiles), view.collapsedDirs, `commit:${c.hash}`)) {
                  if (r.kind === "dir") {
                    rows.push(
                      h_flex()
                        .id(`scm-cdir-${c.hash}-${r.key}`)
                        .h(22)
                        .flex_none()
                        .pl(0)
                        .pr(8)
                        .gap(5)
                        .items_center()
                        .rounded(5)
                        .cursor_pointer()
                        .hover((s) => s.bg(t.hover))
                        .on_click((_e, cx) => {
                          if (view.collapsedDirs.has(r.key)) view.collapsedDirs.delete(r.key);
                          else view.collapsedDirs.add(r.key);
                          cx.notify();
                        })
                        .child(div().w(33 + r.depth * 14).flex_none())
                        .child(drawGraph({ lane: -1, color: 0, through, edges: [] }, 22))
                        .child(icon(r.collapsed ? "chevron-right" : "chevron-down", 10.5, t.dim))
                        .child(icon("folder", 11, t.muted))
                        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.muted).child(r.name))
                        .child(div().flex_none().text_size(10).text_color(t.dim).child(String(r.fileCount))),
                    );
                  } else {
                    rows.push(commitFileRow(c, r.item, r.depth, through));
                  }
                }
              } else {
                for (const cf of commitFiles) rows.push(commitFileRow(c, cf, 0, through));
              }
            }
          }
        }

        if (view.commitsHasMore) {
          rows.push(
            h_flex()
              .id("scm-commits-load-more")
              .h(26)
              .flex_none()
              .pl(22)
              .pr(8)
              .items_center()
              .rounded(6)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => view.loadMoreCommits(cx))
              .child(
                div()
                  .text_size(11.5)
                  .text_color(t.accent)
                  .child(view.commitsLoadingMore ? "Loading more commits…" : "Load more"),
              ),
          );
        }
      }
    }
  }

  return rows;
}

export function renderDiffPane(view, t, size, rowHeight, charWidth) {
  const target = view.diffTarget;
  const hasHunks = (view.diffDoc?.hunks?.length ?? 0) > 0 && (view.diffDoc?.omitted ?? 0) === 0;
  const canHunkStage = target?.kind === "changes" && !target?.fresh && hasHunks && view.diffDoc?.headerLines?.length > 0;
  const canHunkUnstage = target?.kind === "staged" && hasHunks && view.diffDoc?.headerLines?.length > 0;

  const badge = (() => {
    if (!target) return null;
    if (target.kind === "staged") return { label: "Staged", bg: t.ansi2 + "22", fg: t.ansi2 };
    if (target.kind === "merge") return { label: "Conflict", bg: t.ansi1 + "22", fg: t.ansi1 };
    if (target.kind === "commit") return { label: target.shortHash || "Commit", bg: t.ansi4 + "22", fg: t.ansi4 };
    return { label: target.fresh ? "Untracked" : "Working Tree", bg: t.blocked + "22", fg: t.blocked };
  })();

  const hasBothVersions =
    target && (target.kind === "staged" || target.kind === "changes")
    && view.groups.staged.some((f) => f.path === target.path)
    && view.groups.changes.some((f) => f.path === target.path);

  const gutterWidth = Math.ceil(view.gutterChars * charWidth(size)) + 2;
  const fullGutter = gutterWidth * 2 + 18;
  const rowH = rowHeight(size) + 2;

  const renderDiffRow = (row) => {
    if (row.kind === "@") {
      return h_flex()
        .w_full()
        .px(10)
        .h(rowH)
        .flex_none()
        .gap(6)
        .items_center()
        .bg(t.raised)
        .when(canHunkStage || canHunkUnstage, (e) => e.cursor_pointer())
        .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(row.text))
        .when(canHunkStage, (e) =>
          e
            .child(
              div()
                .flex_none()
                .px(6)
                .py(1)
                .rounded(4)
                .bg(t.background)
                .border_1()
                .border_color(t.border)
                .text_size(10)
                .text_color(t.ansi2)
                .child("+ Stage Hunk"),
            )
            .child(
              div()
                .flex_none()
                .text_size(9.5)
                .text_color(t.dim)
                .child("RMB: Revert"),
            ),
        )
        .when(canHunkUnstage, (e) =>
          e.child(
            div()
              .flex_none()
              .px(6)
              .py(1)
              .rounded(4)
              .bg(t.background)
              .border_1()
              .border_color(t.border)
              .text_size(10)
              .text_color(t.blocked)
              .child("− Unstage Hunk"),
          ),
        );
    }

    const sign = row.kind === "+" ? "+" : row.kind === "-" ? "−" : " ";
    const signColor = row.kind === "+" ? t.ansi2 : row.kind === "-" ? t.ansi1 : t.dim;
    return h_flex()
      .w_full()
      .h(rowH)
      .flex_none()
      .gap(6)
      .px(6)
      .when(row.kind === "+", (e) => e.bg(t.ansi2 + "18"))
      .when(row.kind === "-", (e) => e.bg(t.ansi1 + "18"))
      .child(div().w(gutterWidth).flex_none().text_right().text_color(t.dim).child(row.oldNum === undefined ? "" : String(row.oldNum)))
      .child(div().w(gutterWidth).flex_none().text_right().text_color(t.dim).child(row.newNum === undefined ? "" : String(row.newNum)))
      .child(div().w(10).flex_none().text_center().text_color(signColor).child(sign))
      .child(div().flex_1().min_w(0).truncate().child(row.text));
  };

  return v_flex()
    .flex_1()
    .min_h(0)
    .overflow_hidden()
    .when(Boolean(target), (e) =>
      e.child(
        h_flex()
          .h(28)
          .flex_none()
          .px(8)
          .gap(6)
          .items_center()
          .bg(t.surface)
          .border_b(1)
          .border_color(t.border)
          .when(Boolean(badge), (el) =>
            el.child(div().flex_none().px(5).py(1).rounded(4).bg(badge.bg).text_size(10).text_color(badge.fg).child(badge.label)),
          )
          .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.foreground).child(target.label || target.path || ""))
          .when(hasBothVersions, (el) =>
            el.child(
              div()
                .id("diff-switch-side")
                .px(5)
                .py(1)
                .rounded(4)
                .bg(t.raised)
                .text_size(10)
                .text_color(t.muted)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .on_click((_ev, cx) => view.openFileDiff(target.kind === "staged" ? "changes" : "staged", target.path, cx))
                .child(target.kind === "staged" ? "Working" : "Staged"),
            ),
          )
          .when(target.kind === "changes", (el) =>
            el
              .child(iconBtn("diff-file-discard", "undo", t.muted, t, (_ev, cx) => {
                const item = view.groups.changes.find((f) => f.path === target.path);
                if (item) view.confirmDiscardItems([item], cx);
              }, { size: 12, box: 20 }))
              .child(iconBtn("diff-file-stage", "plus", t.ansi2, t, (_ev, cx) => view.stagePaths([target.path], cx), { size: 12, box: 20 })),
          )
          .when(target.kind === "staged", (el) =>
            el.child(iconBtn("diff-file-unstage", "minus", t.blocked, t, (_ev, cx) => view.unstagePaths([target.path], cx), { size: 12, box: 20 })),
          )
          .child(
            iconBtn(
              "diff-toggle-expand",
              view.diffExpanded ? "minimize" : "maximize",
              t.muted,
              t,
              (_ev, cx) => {
                view.diffExpanded = !view.diffExpanded;
                cx.notify();
              },
              { size: 12, box: 20 },
            ),
          )
          .child(
            iconBtn("diff-close", "x", t.muted, t, (_ev, cx) => view.closeDiff(cx), { size: 12, box: 20 }),
          ),
      ),
    )
    .child(
      div()
        .flex_1()
        .min_h(0)
        .relative()
        .font_family(settings().font_family ?? "JetBrains Mono")
        .text_size(size)
        .child(
          div()
            .id("changes-diff-x")
            .size_full()
            .overflow_x_scrollbar()
            .child(
              div()
                .w_full()
                .min_w(Math.max(300, view.longest * charWidth(size) + fullGutter + 30))
                .h_full()
                .child(
                  v_virtual_list(
                    "changes-diff",
                    view.rows.length,
                    rowH,
                    (i) => (view.rows[i]?.kind === "@" ? `hunk:${view.diffDocVersion ?? 0}:${view.rows[i].hunkIndex}` : String(i)),
                    (range) => view.rows.slice(range.start, range.end).map((row) => renderDiffRow(row)),
                  )
                    .size_full()
                    .on_item_click((rowKey, cx) => {
                      if (!rowKey.startsWith("hunk:")) return;
                      const [, version, index] = rowKey.split(":");
                      if (Number(version) !== (view.diffDocVersion ?? 0)) return;
                      const idx = Number(index);
                      if (canHunkStage) view.stageHunk(idx, cx);
                      else if (canHunkUnstage) view.unstageHunk(idx, cx);
                    })
                    .on_item_secondary_click((rowKey, _ev, cx) => {
                      if (!rowKey.startsWith("hunk:")) return;
                      const [, version, index] = rowKey.split(":");
                      if (Number(version) !== (view.diffDocVersion ?? 0)) return;
                      const idx = Number(index);
                      if (canHunkStage) view.openHunkMenu(idx, "changes", cx);
                      else if (canHunkUnstage) view.openHunkMenu(idx, "staged", cx);
                    }),
                ),
            ),
        )
        .child(Scrollbar.vertical("changes-diff").viewport_from_layout().absolute().inset_0())
        .when(!target && view.files.length > 0, (e) =>
          e.child(div().absolute().top(8).px(12).text_size(11).text_color(t.dim).child("Select a file to view its diff")),
        ),
    );
}
