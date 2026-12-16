// Popovers, context menus, prompts, and safety confirmation modals for Source Control.

import { div } from "gpui-kit";
import { v_flex, h_flex, Input } from "gpui-base";
import { icon } from "./render-sections.js";

// The visible popover's actionable rows, in render order, for keyboard use.
let menuRegistry = null;

function menuRow(id, label, t, onClick, { iconName = null, hint = "", danger = false, disabled = false, active = false } = {}) {
  const index = menuRegistry ? menuRegistry.items.length : -1;
  const selected = Boolean(menuRegistry) && menuRegistry.selected === index;
  menuRegistry?.items.push({ id, label, onClick, disabled });
  return h_flex()
    .id(id)
    .h(26)
    .flex_none()
    .px(8)
    .gap(7)
    .items_center()
    .rounded(5)
    .role("menu_item")
    .accessibility_label(label)
    .when(disabled, (e) => e.disabled(true))
    .when(active, (e) => e.aria_selected(true))
    .when(!disabled, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)))
    .when(active, (e) => e.bg(t.selected))
    .when(selected, (e) => e.bg(t.hover).border_1().border_color(t.accent))
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_click((e, cx) => {
      cx.stop_propagation();
      if (!disabled) onClick(e, cx);
    })
    .when(Boolean(iconName), (e) => e.child(icon(iconName, 12, danger ? t.ansi1 : disabled ? t.dim : t.muted)))
    .child(
      div()
        .flex_1()
        .min_w(0)
        .truncate()
        .text_size(12)
        .text_color(disabled ? t.dim : danger ? t.ansi1 : t.foreground)
        .child(label),
    )
    .when(Boolean(hint), (e) => e.child(div().flex_none().text_size(10).text_color(t.dim).child(hint)));
}

function menuSection(label, t) {
  return div().px(8).pt(6).pb(2).text_size(10).font_semibold().text_color(t.dim).child(label);
}

function menuDivider(t) {
  return div().my(3).h(1).w_full().bg(t.border);
}

function popoverShell(id, t, content, { top = 36, right = 8, left = null, width = 230, maxH = 360 } = {}, onClose) {
  return div()
    .id(`${id}-backdrop`)
    .absolute()
    .inset_0()
    .on_mouse_down("left", (_e, cx) => {
      cx.stop_propagation();
      onClose(cx);
    })
    .on_mouse_down("right", (_e, cx) => {
      cx.stop_propagation();
      onClose(cx);
    })
    .child(
      v_flex()
        .id(id)
        .absolute()
        .top(top)
        .when(right !== null, (e) => e.right(right))
        .when(left !== null, (e) => e.left(left))
        .w(width)
        .max_h(maxH)
        .overflow_y_scroll()
        .rounded(8)
        .bg(t.popover)
        .border_1()
        .border_color(t.border)
        .shadow_md()
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_scroll_wheel((_e, cx) => cx.stop_propagation())
        .child(content),
    );
}

function renderBranchPopover(view, t) {
  const query = view.branchQuery.trim();
  const q = query.toLowerCase();
  const local = (view.branches?.local ?? []).filter((b) => !q || b.name.toLowerCase().includes(q));
  const remote = (view.branches?.remote ?? []).filter((b) => !q || b.name.toLowerCase().includes(q));
  const exactLocal = (view.branches?.local ?? []).some((b) => b.name === query);
  const canCreate = Boolean(query) && !exactLocal && !/\s/.test(query);

  const list = v_flex()
    .id("scm-branch-list")
    .flex_1()
    .min_h(0)
    .max_h(230)

    .overflow_y_scroll()
    .p(4)
    .gap(1)
    .on_scroll_wheel((_e, cx) => cx.stop_propagation())
    .when(canCreate, (e) =>
      e.child(
        menuRow("scm-branch-create", `Create branch "${query}"`, t, (_ev, cx) => view.createBranch(query, null, cx), {
          iconName: "plus",
        }),
      ),
    )
    .when(view.branchesLoading, (e) =>
      e.child(div().px(8).py(8).text_size(11).text_color(t.dim).child("Loading branches…")),
    )
    .when(!view.branchesLoading && local.length > 0, (e) =>
      e
        .child(menuSection("LOCAL BRANCHES", t))
        .children(
          local.map((b) =>
            h_flex()
              .id(`scm-br-local-${b.name}`)
              .h(26)
              .flex_none()
              .px(8)
              .gap(6)
              .items_center()
              .rounded(5)
              .cursor_pointer()
              .when(b.current, (el) => el.bg(t.selected))
              .hover((s) => s.bg(b.current ? t.selected : t.hover))
              .on_click((_ev, cx) => {
                if (!b.current) view.checkoutBranch(b.name, false, cx);
                else view.closePopover(cx);
              })
              .child(icon(b.current ? "check" : "git-branch", 12, b.current ? t.accent : t.dim))
              .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.foreground).child(b.name))
              .when(Boolean(b.track), (el) =>
                el.child(div().flex_none().text_size(10).text_color(t.dim).child(b.track.replace(/^\[|\]$/g, ""))),
              )
              .when(!b.current, (el) =>
                el.child(
                  div()
                    .id(`scm-br-del-${b.name}`)
                    .px(4)
                    .py(1)
                    .rounded(4)
                    .text_size(10)
                    .text_color(t.dim)
                    .cursor_pointer()
                    .hover((s) => s.bg(t.raised).text_color(t.ansi1))
                    .on_click((ev, cx) => {
                      ev && cx.stop_propagation();
                      view.confirmDeleteBranch(b.name, cx);
                    })
                    .child("×"),
                ),
              ),
          ),
        ),
    )
    .when(!view.branchesLoading && remote.length > 0, (e) =>
      e
        .child(menuSection("REMOTE BRANCHES", t))
        .children(
          remote.slice(0, 40).map((b) =>
            menuRow(`scm-br-rem-${b.name}`, b.name, t, (_ev, cx) => view.checkoutBranch(b.name, true, cx), {
              iconName: "git-branch",
              hint: b.hash,
            }),
          ),
        ),
    )
    .when(!view.branchesLoading && local.length === 0 && remote.length === 0 && !canCreate, (e) =>
      e.child(div().px(8).py(8).text_size(11).text_color(t.dim).child("No matching branches")),
    );

  const footerBtn = (id, label, iconName, onClick) =>
    h_flex()
      .id(id)
      .flex_1()
      .h(24)
      .gap(4)
      .items_center()
      .justify_center()
      .rounded(5)
      .bg(t.raised)
      .text_size(11)
      .text_color(t.foreground)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click((_ev, cx) => onClick(cx))
      .child(icon(iconName, 11, t.muted))
      .child(label);

  const body = v_flex()
    .w_full()
    .overflow_hidden()
    .child(
      div()
        .p(6)
        .border_b(1)
        .border_color(t.border)
        .child(
          div()
            .id("scm-branch-search")
            .h(28)
            .px(8)
            .flex()
            .items_center()
            .rounded(6)
            .bg(t.background)
            .border_1()
            .border_color(t.border)
            .cursor_text()
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .child(Input.new(view.branchInput).h_full().text_size(12).text_color(t.foreground)),
        ),
    )
    .child(list)
    .child(
      h_flex()
        .p(6)
        .gap(4)
        .border_t(1)
        .border_color(t.border)
        .child(footerBtn("scm-br-fetch", "Fetch", "refresh", (cx) => view.fetch(cx)))
        .child(footerBtn("scm-br-pull", "Pull", "arrow-down", (cx) => view.pull(cx)))
        .child(
          view.branch?.upstream
            ? footerBtn("scm-br-push", "Push", "arrow-up", (cx) => view.push(cx))
            : footerBtn("scm-br-publish", "Publish", "upload", (cx) => view.publishBranch(cx)),
        ),
    );

  return popoverShell("scm-branch-popover", t, body, { top: 36, left: 8, right: null, width: 268, maxH: 340 }, (cx) => view.closePopover(cx));
}

function renderCommitMenuPopover(view, t) {
  const src = view.popover.source ?? view.sourceFor(view.root);
  const active = view.isActiveSource ? view.isActiveSource(src) : !view.popover.source;
  const groups = src.groups ?? view.groups;
  const message = active ? view.message : view.extraComposer?.(src)?.message ?? "";
  const busy = active ? view.busy : Boolean(view.sourceBusy?.(src));
  const hasMsg = Boolean(message.trim());
  const hasStaged = groups.staged.length > 0;
  const hasChanges = groups.changes.length > 0;
  const canCommit = !busy && (!active || !view.opState) && groups.merge.length === 0;
  const anyChange = hasStaged || hasChanges;
  const run = (opts) => (_e, cx) => view.commit(cx, { ...opts, source: src });
  const body = v_flex()
    .p(4)
    .gap(1)
    .child(menuRow("cm-commit", "Commit", t, (_e, cx) => { view.setCommitAction("commit", cx); view.commit(cx, { mode: "smart", source: src }); }, { iconName: "check", active: view.commitAction === "commit", disabled: !canCommit || !hasMsg || !anyChange }))
    .child(menuRow("cm-commit-push", "Commit & Push", t, (_e, cx) => { view.setCommitAction("commit-push", cx); view.commit(cx, { mode: "smart", post: "push", source: src }); }, { iconName: "arrow-up", active: view.commitAction === "commit-push", disabled: !canCommit || !hasMsg || !anyChange }))
    .child(menuRow("cm-commit-sync", "Commit & Sync", t, (_e, cx) => { view.setCommitAction("commit-sync", cx); view.commit(cx, { mode: "smart", post: "sync", source: src }); }, { iconName: "refresh", active: view.commitAction === "commit-sync", disabled: !canCommit || !hasMsg || !anyChange }))
    .child(menuDivider(t))
    .child(menuRow("cm-commit-staged", "Commit Staged", t, run({ mode: "staged" }), { disabled: !canCommit || !hasMsg || !hasStaged, hint: hasStaged ? `${groups.staged.length}` : "" }))
    .child(menuRow("cm-commit-all", "Commit All", t, run({ mode: "all" }), { disabled: !canCommit || !hasMsg || !anyChange }))
    .child(menuRow("cm-commit-signoff", "Commit (Signed Off)", t, run({ mode: "smart", signoff: true }), { disabled: !canCommit || !hasMsg || !anyChange }))
    .child(menuRow("cm-amend", view.amend ? "Exit Amend Mode" : "Commit (Amend)", t, (_e, cx) => view.toggleAmend(cx), { disabled: !active || !view.hasHead || Boolean(view.opState) || groups.merge.length > 0, active: view.amend }))
    .child(menuRow("cm-noverify", view.allowNoVerify ? "Commit (No Verify)" : "Commit (No Verify) — disabled in settings", t, run({ mode: "smart", noVerify: true }), {
      disabled: !view.allowNoVerify || !canCommit || !hasMsg || !anyChange,
    }))
    .child(menuDivider(t))
    .child(menuRow("cm-undo", "Undo Last Commit", t, (_e, cx) => view.undoLastCommit(cx), { iconName: "undo", disabled: !active || !view.hasHead || busy }));

  return popoverShell("scm-commit-menu", t, body, { top: 124, right: 10, width: 230, maxH: 340 }, (cx) => view.closePopover(cx));
}

function renderMoreMenuPopover(view, t) {
  const hasStaged = view.groups.staged.length > 0;
  const hasChanges = view.groups.changes.length > 0;
  const hasUntracked = view.groups.changes.some((f) => f.fresh);
  const body = v_flex()
    .id("scm-more-list")
    .max_h(380)

    .overflow_y_scroll()
    .p(4)
    .gap(1)
    .on_scroll_wheel((_e, cx) => cx.stop_propagation())
    .child(menuSection("PULL, PUSH & SYNC", t))
    .child(menuRow("mm-sync", "Sync (Pull & Push)", t, (_e, cx) => view.sync(cx), { iconName: "refresh", disabled: !view.hasHead }))
    .child(menuRow("mm-pull", "Pull", t, (_e, cx) => view.pull(cx), { iconName: "arrow-down", disabled: !view.hasHead }))
    .child(menuRow("mm-pull-rebase", "Pull (Rebase)", t, (_e, cx) => view.pull(cx, { rebase: true }), { iconName: "arrow-down", disabled: !view.hasHead }))
    .child(menuRow("mm-push", "Push", t, (_e, cx) => view.push(cx), { iconName: "arrow-up", disabled: !view.hasHead }))
    .child(menuRow("mm-push-force", "Push (Force with Lease)", t, (_e, cx) => view.confirmForcePush(cx), { iconName: "arrow-up", disabled: !view.hasHead, danger: true }))
    .child(menuRow("mm-fetch", "Fetch", t, (_e, cx) => view.fetch(cx), { iconName: "refresh" }))
    .child(menuRow("mm-fetch-prune", "Fetch (Prune)", t, (_e, cx) => view.fetch(cx, { prune: true }), { iconName: "refresh" }))
    .child(menuDivider(t))
    .child(menuSection("CHANGES", t))
    .child(menuRow("mm-stage-all", "Stage All Changes", t, (_e, cx) => view.stageAll(cx), { iconName: "plus", disabled: !hasChanges }))
    .child(menuRow("mm-unstage-all", "Unstage All Changes", t, (_e, cx) => view.unstageAll(cx), { iconName: "minus", disabled: !hasStaged }))
    .child(menuRow("mm-discard-all", "Discard All Changes…", t, (_e, cx) => view.confirmDiscardAll(cx), { iconName: "undo", danger: true, disabled: !hasChanges }))
    .child(menuRow("mm-discard-untracked", "Discard Untracked Files…", t, (_e, cx) => view.confirmDiscardUntracked(cx), { iconName: "x", danger: true, disabled: !hasUntracked }))
    .child(menuDivider(t))
    .child(menuSection("COMMIT & BRANCH", t))
    .child(menuRow("mm-amend", view.amend ? "Exit Amend Mode" : "Amend Last Commit", t, (_e, cx) => view.toggleAmend(cx), { disabled: !view.hasHead || Boolean(view.opState) || view.groups.merge.length > 0 }))
    .child(menuRow("mm-undo-commit", "Undo Last Commit", t, (_e, cx) => view.undoLastCommit(cx), { iconName: "undo", disabled: !view.hasHead }))
    .child(menuRow("mm-branch", "Checkout / Create Branch…", t, (_e, cx) => view.openBranchPopover(cx), { iconName: "git-branch" }))
    .child(menuRow("mm-clone", "Clone Repository…", t, (_e, cx) => { view.closePopover(cx); view.openClonePrompt(cx); }, { iconName: "folder" }))
    .child(menuDivider(t))
    .child(menuSection("VIEW & SORT", t))
    .child(menuRow("mm-sort-name", "Sort Changes by Name", t, (_e, cx) => view.setFileSort("name", cx), { active: view.fileSort === "name" }))
    .child(menuRow("mm-sort-path", "Sort Changes by Path", t, (_e, cx) => view.setFileSort("path", cx), { active: view.fileSort === "path" }))
    .child(menuRow("mm-sort-status", "Sort Changes by Status", t, (_e, cx) => view.setFileSort("status", cx), { active: view.fileSort === "status" }))
    .child(menuRow("mm-inline-actions", view.alwaysShowActions ? "Show Inline Actions on Hover" : "Always Show Inline Actions", t, (_e, cx) => view.toggleAlwaysShowActions(cx), { active: view.alwaysShowActions }))
    .child(menuRow("mm-smart-commit", view.smartCommit ? "Ask Before Staging All" : "Smart Commit (Stage All)", t, (_e, cx) => view.toggleSmartCommit(cx), { active: view.smartCommit }))
    .child(menuRow("mm-noverify", view.allowNoVerify ? "Disallow Commit (No Verify)" : "Allow Commit (No Verify)…", t, (_e, cx) => view.toggleAllowNoVerify(cx), { active: view.allowNoVerify }))
    .child(menuDivider(t))
    .child(menuSection("COMMITS", t))
    .child(menuRow("mm-avatars", view.showAvatars ? "Hide Avatars" : "Show Avatars", t, (_e, cx) => view.toggleAvatars(cx)))
    .child(menuRow("mm-merges", view.hideMergeCommits ? "Show Merge Commits" : "Hide Merge Commits", t, (_e, cx) => view.toggleMergeCommits(cx)))
    .child(menuRow("mm-file-layout", `View Commit Files as ${view.commitFileLayout[0].toUpperCase()}${view.commitFileLayout.slice(1)}`, t, (_e, cx) => view.cycleCommitFileLayout(cx), { iconName: view.commitFileLayout === "tree" ? "list-tree" : "list" }))
    .when(Boolean(view.opState), (e) =>
      e
        .child(menuDivider(t))
        .child(menuRow("mm-op-continue", `Continue ${view.opState}`, t, (_ev, cx) => view.continueOp(cx), { iconName: "check" }))
        .child(menuRow("mm-op-abort", `Abort ${view.opState}…`, t, (_ev, cx) => view.confirmAbortOp(cx), { iconName: "x", danger: true })),
    );

  return popoverShell("scm-more-menu", t, body, { top: 36, right: 8, width: 224, maxH: 390 }, (cx) => view.closePopover(cx));
}

function renderFileContextMenu(view, t) {
  const { group, item, source } = view.popover;
  const items = view.popover.items?.length ? view.popover.items : [item];
  const paths = items.map((entry) => entry.path);
  const root = source?.root ?? view.root;
  const fullPath = `${root.replace(/\/$/, "")}/${item.path}`;
  const many = paths.length > 1;
  const body = v_flex()
    .p(4)
    .gap(1)
    .child(div().px(8).py(3).text_size(10.5).text_color(t.dim).truncate().child(many ? `${paths.length} files selected` : item.path))
    .child(menuDivider(t))
    .when(!many, (e) => e.child(menuRow("fm-diff", "Open Changes", t, (_e, cx) => { view.closePopover(cx); view.openFileDiff(group, item.path, cx, source); }, { iconName: "file" })))
    .when(!many, (e) => e.child(menuRow("fm-open", "Open File", t, (_e, cx) => { view.closePopover(cx); view.openInSystem(item.path, cx, { source }); }, { iconName: "file" })))
    .when(group === "merge", (e) =>
      e
        .child(menuRow("fm-accept-current", "Accept Current Change", t, (_ev, cx) => { view.closePopover(cx); view.acceptConflict("current", item.path, cx, source); }))
        .child(menuRow("fm-accept-incoming", "Accept Incoming Change", t, (_ev, cx) => { view.closePopover(cx); view.acceptConflict("incoming", item.path, cx, source); }))
        .child(menuRow("fm-accept-both", "Mark Resolved (Both Sides Present)", t, (_ev, cx) => { view.closePopover(cx); view.acceptConflict("both", item.path, cx, source); }))
        .child(menuDivider(t)),
    )
    .when(group === "changes" || group === "merge", (e) =>
      e.child(menuRow("fm-stage", many ? `Stage ${paths.length} Changes` : group === "merge" ? "Stage (Mark Resolved)" : "Stage Changes", t, (_ev, cx) => { view.closePopover(cx); view.stagePaths(paths, cx, source); }, { iconName: "plus" })),
    )
    .when(group === "staged", (e) =>
      e.child(menuRow("fm-unstage", many ? `Unstage ${paths.length} Changes` : "Unstage Changes", t, (_ev, cx) => { view.closePopover(cx); view.unstagePaths(paths, cx, source); }, { iconName: "minus" })),
    )
    .when(group === "changes", (e) =>
      e
        .child(menuRow("fm-discard", many ? `Discard ${paths.length} Changes…` : "Discard Changes…", t, (_ev, cx) => { view.closePopover(cx); view.confirmDiscardItems(items, cx, null, source); }, { iconName: "undo", danger: true }))
        .when(!many, (el) => el.child(menuRow("fm-ignore", "Add to .gitignore", t, (_ev, cx) => { view.closePopover(cx); view.ignorePath(item.path, cx, source); }))),
    )
    .child(menuDivider(t))
    .when(!many, (e) => e.child(menuRow("fm-history", "File History…", t, (_e, cx) => { view.closePopover(cx); view.openFileHistory(item.path, cx, source); }, { iconName: "git-commit" })))
    .child(menuRow("fm-copy-rel", many ? "Copy Relative Paths" : "Copy Relative Path", t, (_e, cx) => { cx.write_to_clipboard(paths.join("\n")); view.flash(many ? "Copied relative paths" : "Copied relative path", cx); view.closePopover(cx); }))
    .child(menuRow("fm-copy-full", many ? "Copy Full Paths" : "Copy Full Path", t, (_e, cx) => { cx.write_to_clipboard(paths.map((path) => `${root.replace(/\/$/, "")}/${path}`).join("\n")); view.flash(many ? "Copied full paths" : "Copied full path", cx); view.closePopover(cx); }))
    .child(menuRow("fm-reveal", view.revealLabel(), t, (_e, cx) => { view.closePopover(cx); view.openInSystem(item.path, cx, { reveal: true, source }); }));

  return popoverShell("scm-file-menu", t, body, { top: 88, right: 12, width: 230, maxH: 340 }, (cx) => view.closePopover(cx));
}

function renderGroupContextMenu(view, t) {
  const { group, items, source } = view.popover;
  const paths = items.map((entry) => entry.path);
  const label = group === "merge" ? "Merge Changes" : group === "staged" ? "Staged Changes" : "Changes";
  const body = v_flex()
    .p(4)
    .gap(1)
    .child(div().px(8).py(3).text_size(10.5).text_color(t.dim).child(`${label} · ${paths.length} file${paths.length === 1 ? "" : "s"}`))
    .child(menuDivider(t))
    .child(menuRow("gm-view", "Open Changes", t, (_e, cx) => { view.closePopover(cx); view.viewGroupDiff(group, cx, source); }, { iconName: "file" }))
    .when(group !== "staged", (e) =>
      e.child(menuRow("gm-stage", group === "merge" ? "Stage All (Mark Resolved)" : "Stage All Changes", t, (_e, cx) => { view.closePopover(cx); view.stagePaths(paths, cx, source); }, { iconName: "plus" })),
    )
    .when(group === "staged", (e) =>
      e.child(menuRow("gm-unstage", "Unstage All Changes", t, (_e, cx) => { view.closePopover(cx); view.unstagePaths(paths, cx, source); }, { iconName: "minus" })),
    )
    .when(group === "changes", (e) =>
      e.child(menuRow("gm-discard", "Discard All Changes…", t, (_e, cx) => { view.closePopover(cx); view.confirmDiscardItems(items, cx, "this group", source); }, { iconName: "undo", danger: true })),
    )
    .child(menuDivider(t))
    .child(menuRow("gm-copy", "Copy Relative Paths", t, (_e, cx) => { cx.write_to_clipboard(paths.join("\n")); view.flash("Copied relative paths", cx); view.closePopover(cx); }));

  return popoverShell("scm-group-menu", t, body, { top: 88, right: 12, width: 230, maxH: 300 }, (cx) => view.closePopover(cx));
}

function renderCommitContextMenu(view, t) {
  const { commit } = view.popover;
  const source = view.popover.source ?? view.sourceFor(view.root);
  const isHead = commit.refs?.some((r) => r.kind === "head");
  const isMerge = (commit.parents?.length ?? 0) > 1;
  const body = v_flex()
    .id("scm-commit-item-scroll")
    .max_h(340)

    .overflow_y_scroll()
    .p(4)
    .gap(1)
    .on_scroll_wheel((_e, cx) => cx.stop_propagation())
    .child(div().px(8).py(3).text_size(10.5).text_color(t.dim).truncate().child(`${commit.shortHash} · ${commit.subject}`))
    .child(menuDivider(t))
    .child(menuRow("cx-compare-wt", "Compare with Working Tree", t, (_e, cx) => { view.closePopover(cx); view.openCompareWithWorking(commit, cx); }, { iconName: "file" }))
    .child(menuRow("cx-copy-sha", "Copy Commit SHA", t, (_e, cx) => { cx.write_to_clipboard(commit.hash); view.flash(`Copied ${commit.shortHash}`, cx); view.closePopover(cx); }))
    .child(menuRow("cx-copy-msg", "Copy Commit Message", t, (_e, cx) => view.copyCommitMessage(commit, cx)))
    .when(Boolean(view.remoteCommitUrl(commit)), (e) =>
      e
        .child(menuRow("cx-open-remote", "Open Commit on Remote", t, (_e, cx) => { view.closePopover(cx); view.openUrl(view.remoteCommitUrl(commit), cx); }, { iconName: "upload" }))
        .child(menuRow("cx-copy-url", "Copy Remote Commit URL", t, (_e, cx) => { cx.write_to_clipboard(view.remoteCommitUrl(commit)); view.flash("Copied commit URL", cx); view.closePopover(cx); })),
    )
    .child(menuDivider(t))
    .when(Boolean(commit.outgoing), (e) =>
      e.child(menuRow("cx-push-to", "Push to Commit", t, (_ev, cx) => { view.closePopover(cx); view.pushToCommit(commit.hash, cx, source); }, { iconName: "arrow-up" })),
    )
    .when(Boolean(isHead), (e) =>
      e.child(menuRow("cx-undo-head", "Undo Commit", t, (_ev, cx) => { view.closePopover(cx); view.undoLastCommit(cx); }, { iconName: "undo" })),
    )
    .child(menuRow("cx-branch", "Create Branch Here…", t, (_e, cx) => view.openBranchFromCommitPrompt(commit, cx), { iconName: "git-branch" }))
    .child(menuRow("cx-tag", "Create Tag Here…", t, (_e, cx) => view.openCreateTagPrompt(source.root, commit.hash, cx), { iconName: "plus" }))
    .child(menuRow("cx-checkout", "Switch to Commit (Detached)…", t, (_e, cx) => { view.closePopover(cx); view.confirmCheckoutCommit(commit, cx, source); }))
    .when(!isMerge, (e) =>
      e
        .child(menuRow("cx-cherry", "Cherry-Pick Commit", t, (_e, cx) => { view.closePopover(cx); view.cherryPick(commit.hash, cx, { source }); }))
        .child(menuRow("cx-revert", "Revert Commit", t, (_e, cx) => { view.closePopover(cx); view.revertCommit(commit.hash, cx, { source }); }, { iconName: "undo" })),
    )
    .when(isMerge, (e) =>
      e
        .child(menuRow("cx-cherry-p1", "Cherry-Pick Commit (Parent 1)", t, (_ev, cx) => { view.closePopover(cx); view.cherryPick(commit.hash, cx, { mainline: 1, source }); }))
        .child(menuRow("cx-cherry-p2", "Cherry-Pick Commit (Parent 2)", t, (_ev, cx) => { view.closePopover(cx); view.cherryPick(commit.hash, cx, { mainline: 2, source }); }))
        .child(menuRow("cx-revert-p1", "Revert Commit (Parent 1)", t, (_ev, cx) => { view.closePopover(cx); view.revertCommit(commit.hash, cx, { mainline: 1, source }); }, { iconName: "undo" })),
    )
    .child(menuRow("cx-rebase-onto", "Rebase Current Branch onto Commit…", t, (_e, cx) => { view.closePopover(cx); view.confirmRebaseOnto(commit.shortHash, commit.hash, cx, source); }))
    .child(menuDivider(t))
    .child(menuRow("cx-reset-soft", "Reset Soft to Commit…", t, (_e, cx) => { view.closePopover(cx); view.confirmReset(commit, "soft", cx, source); }, { danger: true }))
    .child(menuRow("cx-reset-mixed", "Reset Mixed to Commit…", t, (_e, cx) => { view.closePopover(cx); view.confirmReset(commit, "mixed", cx, source); }, { danger: true }))
    .child(menuRow("cx-reset-hard", "Reset Hard to Commit…", t, (_e, cx) => { view.closePopover(cx); view.confirmReset(commit, "hard", cx, source); }, { danger: true }));

  return popoverShell("scm-commit-item-menu", t, body, { top: 100, right: 12, width: 240, maxH: 380 }, (cx) => view.closePopover(cx));
}

function renderRepoContextMenu(view, t) {
  const { repo } = view.popover;
  const starred = view.starredRepos?.has(repo.root);
  const body = v_flex()
    .p(4)
    .gap(1)
    .child(div().px(8).py(3).text_size(10.5).text_color(t.dim).truncate().child(repo.name))
    .child(menuDivider(t))
    .child(menuRow("rm-star", starred ? "Unstar Repository" : "Star Repository", t, (_e, cx) => { view.toggleStarRepo(repo.root, cx); view.closePopover(cx); }))
    .child(menuRow("rm-sync", "Sync Repository", t, (_e, cx) => { view.closePopover(cx); view.syncRepository(repo.root, cx); }, { iconName: "refresh" }))
    .child(menuRow("rm-fetch", "Fetch", t, (_e, cx) => { view.closePopover(cx); view.fetchRemote(repo.root, null, cx); }, { iconName: "refresh" }))
    .child(menuRow("rm-add-remote", "Add Remote…", t, (_e, cx) => { view.closePopover(cx); view.openAddRemotePrompt(repo.root, cx); }, { iconName: "plus" }))
    .child(menuRow("rm-select", "Show in Changes & Commits", t, (_e, cx) => { view.closePopover(cx); view.showRepository(repo.root, cx); }, { iconName: "check" }))
    .child(menuDivider(t))
    .child(menuRow("rm-copy", "Copy Repository Path", t, (_e, cx) => { cx.write_to_clipboard(repo.root); view.flash("Copied repository path", cx); view.closePopover(cx); }));

  return popoverShell("scm-repo-menu", t, body, { top: 110, right: 12, width: 210, maxH: 260 }, (cx) => view.closePopover(cx));
}

function renderBranchItemContextMenu(view, t) {
  const { repoRoot, branch, isRemote } = view.popover;
  const body = v_flex()
    .p(4)
    .gap(1)
    .child(div().px(8).py(3).text_size(10.5).text_color(t.dim).truncate().child(branch.name))
    .child(menuDivider(t))
    .when(!branch.current, (e) =>
      e
        .child(menuRow("bm-switch", "Switch to Branch", t, (_ev, cx) => { view.closePopover(cx); view.checkoutBranchInRepo(repoRoot, branch.name, isRemote, cx); }, { iconName: "git-branch" }))
        .child(menuRow("bm-merge", "Merge into Current Branch", t, (_ev, cx) => { view.closePopover(cx); view.mergeBranch(repoRoot, branch.name, cx); }))
        .child(menuRow("bm-rebase", "Rebase Current onto Branch…", t, (_ev, cx) => { view.closePopover(cx); view.confirmRebaseOnto(branch.name, branch.name, cx, { root: repoRoot, on: view.on }); })),
    )
    .when(!isRemote, (e) =>
      e.child(menuRow("bm-rename", "Rename Branch…", t, (_ev, cx) => view.openRenameBranchPrompt(repoRoot, branch.name, cx))),
    )
    .child(menuRow("bm-copy", "Copy Branch Name", t, (_e, cx) => { cx.write_to_clipboard(branch.name); view.flash("Copied branch name", cx); view.closePopover(cx); }))
    .when(!isRemote && !branch.current, (e) =>
      e
        .child(menuDivider(t))
        .child(menuRow("bm-delete", "Delete Branch…", t, (_ev, cx) => { view.closePopover(cx); view.confirmDeleteBranch(branch.name, cx, { root: repoRoot, on: view.on }); }, { danger: true })),
    );

  return popoverShell("scm-branch-item-menu", t, body, { top: 110, right: 12, width: 224, maxH: 280 }, (cx) => view.closePopover(cx));
}

function renderTagItemContextMenu(view, t) {
  const { repoRoot, tag } = view.popover;
  const body = v_flex()
    .p(4)
    .gap(1)
    .child(div().px(8).py(3).text_size(10.5).text_color(t.dim).truncate().child(`${tag.name} (${tag.hash})`))
    .child(menuDivider(t))
    .child(menuRow("tm-checkout", "Switch to Tag (Detached)…", t, (_e, cx) => { view.closePopover(cx); view.confirmCheckoutCommit({ hash: tag.name, shortHash: tag.name, subject: tag.subject || tag.name }, cx, { root: repoRoot, on: view.on }); }))
    .child(menuRow("tm-copy", "Copy Tag Name", t, (_e, cx) => { cx.write_to_clipboard(tag.name); view.flash("Copied tag name", cx); view.closePopover(cx); }))
    .child(menuDivider(t))
    .child(menuRow("tm-delete", "Delete Tag…", t, (_e, cx) => { view.closePopover(cx); view.confirmDeleteTag(repoRoot, tag.name, cx); }, { danger: true }));

  return popoverShell("scm-tag-item-menu", t, body, { top: 110, right: 12, width: 215, maxH: 220 }, (cx) => view.closePopover(cx));
}

function renderCommitFileContextMenu(view, t) {
  const { commit, file, source } = view.popover;
  const fullPath = `${(source?.root ?? view.root).replace(/\/$/, "")}/${file.path}`;
  const body = v_flex()
    .p(4)
    .gap(1)
    .child(div().px(8).py(3).text_size(10.5).text_color(t.dim).truncate().child(`${commit.shortHash} · ${file.path}`))
    .child(menuDivider(t))
    .child(menuRow("cf-diff", "Open Changes", t, (_e, cx) => { view.closePopover(cx); view.openCommitFileDiff(commit, file.path, cx, source); }, { iconName: "file" }))
    .child(menuRow("cf-open", "Open Working File", t, (_e, cx) => { view.closePopover(cx); view.openInSystem(file.path, cx, { source }); }, { iconName: "file" }))
    .child(menuRow("cf-history", "File History…", t, (_e, cx) => { view.closePopover(cx); view.openFileHistory(file.path, cx, source, commit); }, { iconName: "git-commit" }))
    .child(menuDivider(t))
    .child(menuRow("cf-copy", "Copy Relative Path", t, (_e, cx) => { cx.write_to_clipboard(file.path); view.flash("Copied relative path", cx); view.closePopover(cx); }))
    .child(menuRow("cf-copy-full", "Copy Full Path", t, (_e, cx) => { cx.write_to_clipboard(fullPath); view.flash("Copied full path", cx); view.closePopover(cx); }))
    .when(!file.path.split("/").pop()?.includes("\n"), (e) =>
      e.child(menuRow("cf-reveal", view.revealLabel(), t, (_e, cx) => { view.closePopover(cx); view.openInSystem(file.path, cx, { reveal: true, source }); })),
    )
    .when(Boolean(view.remoteCommitUrl(commit)), (e) =>
      e.child(menuRow("cf-remote", "Open Commit on Remote", t, (_e, cx) => { view.closePopover(cx); view.openUrl(view.remoteCommitUrl(commit), cx); }, { iconName: "upload" })),
    );

  return popoverShell("scm-commit-file-menu", t, body, { top: 110, right: 12, width: 230, maxH: 300 }, (cx) => view.closePopover(cx));
}

function renderFileHistoryPopover(view, t) {
  const pop = view.popover;
  const entries = pop.entries;
  const body = v_flex()
    .p(4)
    .gap(1)
    .child(div().px(8).py(3).text_size(10.5).text_color(t.dim).truncate().child(`History · ${pop.path}`))
    .child(menuDivider(t))
    .when(!entries, (e) => e.child(div().px(8).py(8).text_size(11).text_color(t.dim).child("Loading file history…")))
    .when(Boolean(pop.error), (e) => e.child(div().px(8).py(8).text_size(11).text_color(t.ansi1).child(pop.error)))
    .when(Array.isArray(entries) && entries.length === 0 && !pop.error, (e) =>
      e.child(div().px(8).py(8).text_size(11).text_color(t.dim).child("No history for this file")),
    )
    .children(
      (entries ?? []).map((commit) =>
        h_flex()
          .id(`scm-fhist-${commit.hash}`)
          .min_h(28)
          .flex_none()
          .px(8)
          .py(3)
          .gap(6)
          .items_center()
          .rounded(5)
          .role("menu_item")
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => {
            view.closePopover(cx);
            view.openCommitFileDiff(commit, pop.path, cx, pop.source);
          })
          .child(div().flex_none().text_size(10.5).text_color(t.accent).child(commit.shortHash))
          .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.foreground).child(commit.subject || "(no message)"))
          .child(div().flex_none().text_size(10).text_color(t.dim).child(commit.formattedDate || commit.relDate || "")),
      ),
    )
    .when(pop.hasMore, (e) => e.child(div().px(8).py(4).text_size(10.5).text_color(t.dim).child("Showing the latest revisions")));

  return popoverShell("scm-file-history-menu", t, body, { top: 88, right: 12, width: 320, maxH: 360 }, (cx) => view.closePopover(cx));
}

function renderCompareRefPopover(view, t) {
  const pop = view.popover;
  const local = (pop.branches?.local ?? []).filter((b) => !b.current);
  const remote = pop.branches?.remote ?? [];
  const row = (b, isRemote) =>
    menuRow(`scm-compare-${isRemote ? "r-" : ""}${b.name}`, b.name, t, (_e, cx) => {
      view.closePopover(cx);
      if (pop.mode === "working") view.openCompareWithWorking({ hash: b.name, shortHash: b.name }, cx);
      else view.openCompareWithRef(b.name, b.name, cx);
    }, { iconName: "git-branch", hint: b.hash || "" });

  const body = v_flex()
    .p(4)
    .gap(1)
    .child(menuSection("COMPARE CURRENT WITH", t))
    .when(pop.loading, (e) => e.child(div().px(8).py(8).text_size(11).text_color(t.dim).child("Loading branches…")))
    .when(!pop.loading && local.length > 0, (e) => e.child(menuSection("LOCAL", t)).children(local.slice(0, 30).map((b) => row(b, false))))
    .when(!pop.loading && remote.length > 0, (e) => e.child(menuSection("REMOTE", t)).children(remote.slice(0, 30).map((b) => row(b, true))))
    .when(!pop.loading && local.length === 0 && remote.length === 0, (e) =>
      e.child(div().px(8).py(8).text_size(11).text_color(t.dim).child("No other branches")),
    );

  return popoverShell("scm-compare-ref-menu", t, body, { top: 88, right: 12, width: 260, maxH: 340 }, (cx) => view.closePopover(cx));
}

function renderStashItemContextMenu(view, t) {
  const { repoRoot, stash, source } = view.popover;
  const body = v_flex()
    .p(4)
    .gap(1)
    .child(div().px(8).py(3).text_size(10.5).text_color(t.dim).truncate().child(`${stash.ref} · ${stash.subject || ""}`))
    .child(menuDivider(t))
    .child(menuRow("sm-apply", "Apply Stash", t, (_e, cx) => { view.closePopover(cx); view.stashApply(stash.ref, cx, source); }, { iconName: "check" }))
    .child(menuRow("sm-pop", "Pop Stash", t, (_e, cx) => { view.closePopover(cx); view.stashPop(stash.ref, cx, source); }, { iconName: "arrow-up" }))
    .child(menuRow("sm-copy", "Copy Stash Name", t, (_e, cx) => { cx.write_to_clipboard(stash.ref); view.flash("Copied stash name", cx); view.closePopover(cx); }))
    .child(menuDivider(t))
    .child(menuRow("sm-drop", "Drop Stash…", t, (_e, cx) => { view.closePopover(cx); view.confirmStashDrop(stash.ref, cx, source); }, { danger: true }));

  return popoverShell("scm-stash-item-menu", t, body, { top: 110, right: 12, width: 220, maxH: 240 }, (cx) => view.closePopover(cx));
}

function renderInputPromptModal(view, t) {
  const kind = view.popover.kind;
  const isTag = kind === "create-tag";
  const isRename = kind === "rename-branch";
  const isClone = kind === "clone-repo";
  const isRemote = kind === "add-remote";
  const title = isClone
    ? "Clone Repository"
    : isRemote
      ? `Add Remote to ${String(view.popover.repoRoot ?? "").replace(/[\\/]+$/, "").split(/[\\/]/).pop()}`
      : isTag
        ? `Create Tag at ${view.popover.ref.slice(0, 7)}`
        : isRename
          ? `Rename Branch "${view.popover.oldName}"`
          : `Create Branch at ${view.popover.commit.shortHash}`;
  const value = (isClone || isRemote ? view.urlQuery : view.promptQuery).trim();
  const input = isClone || isRemote ? view.urlInput : view.promptInput;
  const btn = (id, label, primary, onClick) =>
    h_flex()
      .id(id)
      .h(28)
      .px(10)
      .items_center()
      .rounded(6)
      .bg(primary ? t.solid : t.raised)
      .text_size(11.5)
      .text_color(primary ? t.solid_foreground : t.foreground)
      .cursor_pointer()
      .hover((s) => s.opacity(0.88))
      .on_click((_e, cx) => onClick(cx))
      .child(label);

  return div()
    .id("scm-prompt-backdrop")
    .absolute()
    .inset_0()
    .bg("#00000066")
    .flex()
    .items_center()
    .justify_center()
    .p(16)
    .on_mouse_down("left", (_e, cx) => {
      cx.stop_propagation();
      view.closePopover(cx);
    })
    .child(
      v_flex()
        .id("scm-prompt-card")
        .w_full()
        .max_w(320)
        .p(14)
        .gap(10)
        .rounded(10)
        .bg(t.popover)
        .border_1()
        .border_color(t.border)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(div().text_size(13).font_semibold().text_color(t.foreground).child(title))
        .child(
          div()
            .id("scm-prompt-input-wrap")
            .h(30)
            .px(8)
            .flex()
            .items_center()
            .rounded(6)
            .bg(t.background)
            .border_1()
            .border_color(t.accent)
            .cursor_text()
            .child(Input.new(input).h_full().text_size(12).text_color(t.foreground)),
        )
        .child(
          h_flex()
            .gap(6)
            .justify_end()
            .child(btn("scm-br-cancel", "Cancel", false, (cx) => view.closePopover(cx)))
            .child(btn("scm-br-go", isClone ? "Clone" : isRemote ? "Add Remote" : isRename ? "Rename" : "Create", true, (cx) => {
              if (!value) return;
              if (isClone) view.cloneRepository(value, cx);
              else if (isRemote) view.addRemote(view.popover.repoRoot, value, cx);
              else {
                if (/\s/.test(value)) return;
                if (isTag) view.createTag(view.popover.repoRoot, value, view.popover.ref, cx);
                else if (isRename) view.renameBranch(view.popover.repoRoot, view.popover.oldName, value, cx);
                else view.createBranch(value, view.popover.commit.hash, cx);
              }
            })),
        ),
    );
}

function renderHunkContextMenu(view, t) {
  const { hunkIndex, mode } = view.popover;
  const body = v_flex()
    .p(4)
    .gap(1)
    .child(div().px(8).py(3).text_size(10.5).text_color(t.dim).child(`Hunk #${hunkIndex + 1}`))
    .child(menuDivider(t))
    .when(mode === "changes", (e) =>
      e
        .child(menuRow("hk-stage", "Stage Hunk", t, (_ev, cx) => { view.closePopover(cx); view.stageHunk(hunkIndex, cx); }, { iconName: "plus" }))
        .child(menuRow("hk-revert", "Revert Hunk…", t, (_ev, cx) => { view.closePopover(cx); view.confirmRevertHunk(hunkIndex, cx); }, { iconName: "undo", danger: true })),
    )
    .when(mode === "staged", (e) =>
      e.child(menuRow("hk-unstage", "Unstage Hunk", t, (_ev, cx) => { view.closePopover(cx); view.unstageHunk(hunkIndex, cx); }, { iconName: "minus" })),
    );

  return popoverShell("scm-hunk-menu", t, body, { top: 240, right: 14, width: 185, maxH: 180 }, (cx) => view.closePopover(cx));
}

export function renderPopover(view, t) {
  if (!view.popover) {
    view.menuItems = [];
    return null;
  }
  menuRegistry = { items: [], selected: Number.isInteger(view.popover.menuIndex) ? view.popover.menuIndex : -1 };
  let result = null;
  try {
    result = renderPopoverBody(view, t);
  } finally {
    view.menuItems = menuRegistry.items;
    menuRegistry = null;
  }
  return result;
}

function renderPopoverBody(view, t) {
  if (view.popover.kind === "branch") return renderBranchPopover(view, t);
  if (view.popover.kind === "commit") return renderCommitMenuPopover(view, t);
  if (view.popover.kind === "more") return renderMoreMenuPopover(view, t);
  if (view.popover.kind === "file") return renderFileContextMenu(view, t);
  if (view.popover.kind === "group") return renderGroupContextMenu(view, t);
  if (view.popover.kind === "commit-file") return renderCommitFileContextMenu(view, t);
  if (view.popover.kind === "file-history") return renderFileHistoryPopover(view, t);
  if (view.popover.kind === "compare-ref") return renderCompareRefPopover(view, t);
  if (view.popover.kind === "commit-item") return renderCommitContextMenu(view, t);
  if (view.popover.kind === "repo-item") return renderRepoContextMenu(view, t);
  if (view.popover.kind === "branch-item") return renderBranchItemContextMenu(view, t);
  if (view.popover.kind === "tag-item") return renderTagItemContextMenu(view, t);
  if (view.popover.kind === "stash-item") return renderStashItemContextMenu(view, t);
  if (view.popover.kind === "hunk") return renderHunkContextMenu(view, t);
  if (["branch-from-commit", "create-tag", "rename-branch", "clone-repo", "add-remote"].includes(view.popover.kind)) return renderInputPromptModal(view, t);
  return null;
}

export function renderConfirmModal(view, t) {
  const c = view.confirmState;
  if (!c) return null;
  return div()
    .id("scm-confirm-backdrop")
    .absolute()
    .inset_0()
    .bg("#00000070")
    .flex()
    .items_center()
    .justify_center()
    .p(16)
    .on_mouse_down("left", (_e, cx) => {
      cx.stop_propagation();
      view.confirmState = null;
      cx.notify();
    })
    .child(
      v_flex()
        .id("scm-confirm-card")
        .w_full()
        .max_w(340)
        .p(14)
        .gap(10)
        .rounded(10)
        .bg(t.popover)
        .border_1()
        .border_color(t.border)
        .role("dialog")
        .accessibility_label(c.title)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(div().text_size(13).font_semibold().text_color(t.foreground).child(c.title))
        .when(Boolean(c.targetLabel), (e) =>
          e.child(div().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(c.targetLabel)),
        )
        .child(div().text_size(12).text_color(t.muted).whitespace_normal().child(c.detail))
        .child(
          h_flex()
            .gap(6)
            .justify_end()
            .children(
              (c.choices ?? []).map((choice, index) =>
                h_flex()
                  .id(`scm-confirm-choice-${index}`)
                  .h(28)
                  .px(12)
                  .items_center()
                  .rounded(6)
                  .bg(index === 0 ? (c.danger ? t.ansi1 : t.solid) : t.raised)
                  .text_size(12)
                  .text_color(index === 0 ? (c.danger ? "#ffffff" : t.solid_foreground) : t.foreground)
                  .cursor_pointer()
                  .hover((s) => s.opacity(0.88))
                  .on_click((_e, cx) => view.chooseConfirm(index, cx))
                  .child(choice.label),
              ),
            )
            .when(!Array.isArray(c.choices) || c.choices.length === 0, (e) =>
              e
                .child(
                  h_flex()
                    .id("scm-confirm-cancel")
                    .h(28)
                    .px(12)
                    .items_center()
                    .rounded(6)
                    .bg(t.raised)
                    .text_size(12)
                    .text_color(t.foreground)
                    .cursor_pointer()
                    .hover((s) => s.bg(t.hover))
                    .on_click((_e, cx) => {
                      view.confirmState = null;
                      cx.notify();
                    })
                    .child("Cancel"),
                )
                .child(
                  h_flex()
                    .id("scm-confirm-ok")
                    .h(28)
                    .px(12)
                    .items_center()
                    .rounded(6)
                    .bg(c.danger ? t.ansi1 : t.solid)
                    .text_size(12)
                    .text_color(c.danger ? "#ffffff" : t.solid_foreground)
                    .cursor_pointer()
                    .hover((s) => s.opacity(0.88))
                    .on_click((_e, cx) => view.acceptConfirm(cx))
                    .child(c.confirmLabel || "Confirm"),
                ),
            )
            .when(Array.isArray(c.choices) && c.choices.length > 0, (e) =>
              e.child(
                h_flex()
                  .id("scm-confirm-choice-cancel")
                  .h(28)
                  .px(10)
                  .items_center()
                  .rounded(6)
                  .bg(t.raised)
                  .text_size(12)
                  .text_color(t.muted)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_click((_e, cx) => {
                    view.confirmState = null;
                    cx.notify();
                  })
                  .child("Cancel"),
              ),
            ),
        ),
    );
}
