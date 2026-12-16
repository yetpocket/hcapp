// Center-area VS Code-style Diff Editor (`props: { role: "diff" }`).
// Displays side-by-side (split) and inline (unified) diffs for files clicked in the
// Source Control sidebar, with Prev/Next hunk navigation and file/hunk staging & reverting.

import { div } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, v_virtual_list, VirtualListScrollHandle } from "gpui-base";
import { run, theme, settings, shared, setShared } from "herdr";
import { displayColumns, buildHunkPatch, buildSideBySideRows, patchTouchesPath } from "./scm.js";
import { literalArgs, invalidateScan, gitRead, gitWrite, gitApplyPatch, loadDiffDocument } from "./git.js";
import { icon, iconBtn } from "./render-sections.js";
import { renderPopover, renderConfirmModal } from "./render-popovers.js";

const rowHeight = (size) => Math.ceil(size * 1.8) + 2;
const charWidth = (size) => size * 0.64;

const targetSig = (t) => (t ? JSON.stringify([t.root ?? null, t.on ?? null, t.kind, t.path ?? null, t.hash ?? null, t.ref ?? null, t.parent ?? null, Boolean(t.fresh)]) : "");

export class CenterDiffView {
  init(p, cx) {
    // A tab opened by clicking a file (tab.new {mod, props: {tab: true}}) closes
    // itself; the copy in a layout's `diff` block returns to the workspace mode.
    this.inTab = p?.tab === true;
    this.handle = cx.focus_handle();
    this.scroll = VirtualListScrollHandle?.new?.() ?? null;
    this.diffTarget = null;
    this.diffDoc = null;
    this.rows = [];
    this.splitRows = [];
    this.hunkRowIndices = [];
    this.currentHunk = 0;
    this.longest = 0;
    this.gutterChars = 3;
    this.layoutMode = (typeof shared === "function" && shared("changes.diffLayout") === "inline") ? "inline" : "split";
    this.multi = null;
    this.loading = false;
    this.busy = false;
    this.note = null;
    this.statusNote = null;
    this.popover = null;
    this.confirmState = null;
    this._loadedSig = "";
    this._loadSeq = 0;
    this._docTarget = "";
    this._docVersion = 0;
    this.syncFromShared(cx);
  }

  close(cx) {
    this.popover = null;
    this.confirmState = null;
    if (this.inTab) {
      run("tab.close", {});
    } else {
      const back = (typeof shared === "function" && shared("work.mode") === "main") ? "main" : "chat";
      run("layout.select", { stack: "work-mode", child: back });
      if (back === "chat") run("chat.focus");
    }
    cx?.notify?.();
  }

  setLayoutMode(mode, cx) {
    this.layoutMode = mode === "inline" ? "inline" : "split";
    try { setShared?.("changes.diffLayout", this.layoutMode); } catch {}
    this.recomputeHunkIndices();
    cx.notify();
  }

  recomputeHunkIndices() {
    const list = this.layoutMode === "split" ? this.splitRows : this.rows;
    this.hunkRowIndices = [];
    for (let i = 0; i < list.length; i++) {
      if (list[i]?.kind === "@") this.hunkRowIndices.push(i);
    }
    if (this.currentHunk >= this.hunkRowIndices.length) this.currentHunk = this.hunkRowIndices.length ? 0 : -1;
  }

  jumpHunk(delta, cx) {
    if (!this.hunkRowIndices.length) return;
    // Start before the first hunk so the first Next lands on hunk 1, not 2.
    let next;
    if (this.currentHunk < 0) next = delta > 0 ? 0 : this.hunkRowIndices.length - 1;
    else next = (this.currentHunk + delta + this.hunkRowIndices.length) % this.hunkRowIndices.length;
    this.currentHunk = next;
    this.scroll?.scroll_to_item?.(this.hunkRowIndices[next]);
    cx.notify();
  }

  // Steps through a multi-file diff ("View Changes", a commit's files).
  stepFile(delta, cx) {
    const multi = this.multi;
    if (!multi?.entries?.length) return;
    const index = (multi.index + delta + multi.entries.length) % multi.entries.length;
    const entry = multi.entries[index];
    const base = this.diffTarget ?? {};
    try {
      setShared?.("changes.diff", {
        ...entry,
        root: base.root,
        on: base.on,
        hasBoth: Boolean(entry.hasBoth ?? base.hasBoth),
        hasHead: base.hasHead,
        multi: { ...multi, index },
        rev: Date.now(),
      });
    } catch {}
    cx.notify();
  }

  syncFromShared(cx) {
    const target = typeof shared === "function" ? shared("changes.diff") : null;
    const rev = typeof shared === "function" ? (shared("changes.rev") ?? 0) : 0;
    const diffRev = typeof shared === "function" ? (shared("changes.diffRev") ?? 0) : 0;
    const sig = target ? JSON.stringify([target.root, target.on, target.kind, target.path, target.hash, target.ref, target.fresh, target.hasBoth, target.hasHead, target.rev, rev, diffRev]) : "";
    if (sig === this._loadedSig) return;
    this._loadedSig = sig;
    this.diffTarget = target;
    this.multi = target?.multi ?? null;
    this.note = null;
    this.popover = null;
    this.confirmState = null;
    // A new target may not reuse the old document even for a frame: its hunk
    // patches belong to another file and must never be actionable.
    this.diffDoc = null;
    this._docSig = "";
    this._docTarget = "";
    this.rows = [];
    this.splitRows = [];
    this.hunkRowIndices = [];
    this.currentHunk = -1;

    if (!target || !target.root) {
      this.loading = false;
      return;
    }

    const seq = ++this._loadSeq;
    const loadSig = targetSig(target);
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        const doc = await loadDiffDocument(target.root, target.on, target);
        if (this._loadSeq !== seq) return;
        this.diffDoc = doc;
        this._docTarget = loadSig;
        this._docVersion += 1;
        this._docSig = `${loadSig}#${this._docVersion}`;
        this.rows = doc.rows ?? [];
        this.splitRows = buildSideBySideRows(this.rows);
        this.longest = Math.max(0, ...this.rows.map((r) => displayColumns(r.text)));
        const maxNum = Math.max(0, ...this.rows.map((r) => Math.max(r.oldNum ?? 0, r.newNum ?? 0, r.number ?? 0)));
        this.gutterChars = Math.max(3, String(maxNum).length);
        this.currentHunk = -1;
        this.recomputeHunkIndices();
      } catch (e) {
        if (this._loadSeq !== seq) return;
        this.note = `Cannot load diff: ${e.message ?? e}`;
        this.diffDoc = null;
        this._docSig = "";
        this._docTarget = "";
        this.rows = [];
        this.splitRows = [];
        this.hunkRowIndices = [];
      } finally {
        if (this._loadSeq === seq) {
          this.loading = false;
          cx.notify();
        }
      }
    });
  }

  closePopover(cx) {
    this.popover = null;
    cx.notify();
  }

  openHunkMenu(hunkIndex, mode, cx) {
    this.popover = { kind: "hunk", hunkIndex, mode };
    cx.notify();
  }

  askConfirm({ title, detail, confirmLabel = "Confirm", danger = true, targetLabel = "", choices = null, onConfirm = null }, cx) {
    this.popover = null;
    this.confirmState = { title, detail, confirmLabel, danger, targetLabel, choices, onConfirm };
    this.handle?.focus?.();
    cx.notify();
  }

  acceptConfirm(cx) {
    const c = this.confirmState;
    this.confirmState = null;
    cx.notify();
    if (!c) return;
    if (Array.isArray(c.choices) && c.choices.length) c.choices[0].onSelect?.(cx);
    else c.onConfirm?.(cx);
  }

  notifySidebar(root, on) {
    invalidateScan(root, on);
    try { setShared?.("changes.rev", Date.now()); } catch {}
  }

  runDiffAction(label, fn, cx, { after = null } = {}) {
    const target = this.diffTarget;
    if (!target?.root) return;
    if (this.busy) { this.note = "Another diff action is still running"; cx.notify(); return; }
    const { root, on } = target;
    const sig = targetSig(target);
    this.busy = true;
    this.note = null;
    this.popover = null;
    cx.notify();

    cx.spawn(async (cx) => {
      let failed = false;
      try {
        await fn(root, on, target);
        if (after) {
          const next = await after(root, on, target);
          if (next === null) {
            if (targetSig(this.diffTarget) === sig) {
              try { setShared?.("changes.diff", null); } catch {}
            }
          } else if (next && targetSig(this.diffTarget) === sig) {
            try { setShared?.("changes.diff", { ...target, ...next, rev: Date.now() }); } catch {}
          }
        } else if (targetSig(this.diffTarget) === sig) {
          try { setShared?.("changes.diff", { ...target, rev: Date.now() }); } catch {}
        }
        this.notifySidebar(root, on);
      } catch (e) {
        failed = true;
        this.note = `${label} failed: ${e.message ?? e}`;
      } finally {
        this.busy = false;
        if (failed) {
          // Keep the mutation error visible; syncFromShared would clear it.
          cx.notify();
        } else {
          this._loadedSig = "";
          this.syncFromShared(cx);
          cx.notify();
        }
      }
    });
  }

  stageFile(cx) {
    const t = this.diffTarget;
    if (!t?.path) return;
    this.runDiffAction("Stage", (root, on) => gitWrite(root, on, literalArgs(["add", "-A", "--", t.path])), cx, {
      after: () => ({ kind: "staged", fresh: false }),
    });
  }

  unstageFile(cx) {
    const t = this.diffTarget;
    if (!t?.path) return;
    const hasHead = t.hasHead !== false;
    this.runDiffAction(
      "Unstage",
      (root, on) => gitWrite(root, on, literalArgs(hasHead ? ["reset", "HEAD", "--", t.path] : ["rm", "--cached", "-f", "--", t.path])),
      cx,
      {
        // An added file becomes untracked after unstaging; anything else is a
        // normal working-tree change. Re-read the status instead of guessing.
        after: async (root, on) => {
          const st = await gitRead(root, on, literalArgs(["status", "--porcelain=v1", "-z", "--", t.path])).catch(() => null);
          const fresh = Boolean(st?.code === 0 && st.stdout.startsWith("??"));
          return { kind: "changes", fresh, hasBoth: false };
        },
      },
    );
  }

  confirmDiscardFile(cx) {
    const t = this.diffTarget;
    if (!t?.path) return;
    const sig = targetSig(t);
    this.askConfirm({
      title: "Discard Changes",
      detail: `Repository: ${(t.root ?? "").replace(/[\\/]+$/, "").split(/[\\/]/).pop() || t.root}\nDiscard changes to "${t.path}"?${t.fresh ? " This untracked file will be permanently deleted." : ""} This cannot be undone.`,
      confirmLabel: "Discard",
      danger: true,
      targetLabel: `${(t.root ?? "").replace(/[\\/]+$/, "").split(/[\\/]/).pop() || t.root} · ${t.path}`,
      onConfirm: (cx) => {
        if (targetSig(this.diffTarget) !== sig) {
          this.note = "The selected file changed; review it again before discarding";
          cx.notify();
          return;
        }
        this.runDiffAction("Discard", (root, on) =>
          gitWrite(root, on, literalArgs(t.fresh ? ["clean", "-fd", "--", t.path] : ["checkout", "--", t.path])),
          cx, { after: () => null });
      },
    }, cx);
  }

  // A hunk action must belong to the document and target currently on screen.
  hunkPatch(hunkIndex, expectedKind) {
    const target = this.diffTarget;
    if (!target || target.kind !== expectedKind || this.loading) return null;
    if (this._docTarget !== targetSig(target) || (this.diffDoc?.omitted ?? 0) > 0) return null;
    const doc = this.diffDoc;
    const patch = buildHunkPatch(doc?.headerLines, doc?.hunks?.[hunkIndex]);
    if (!patch) return null;
    if (!patchTouchesPath(doc.headerLines, target.path)) return null;
    return { patch, sig: this._docSig, target: { ...target } };
  }

  stageHunk(hunkIndex, cx) {
    const hunk = this.hunkPatch(hunkIndex, "changes");
    if (!hunk) return;
    this.runDiffAction("Stage Hunk", (root, on) => gitApplyPatch(root, on, ["apply", "--cached", "-p1", "-"], hunk.patch), cx);
  }

  unstageHunk(hunkIndex, cx) {
    const hunk = this.hunkPatch(hunkIndex, "staged");
    if (!hunk) return;
    this.runDiffAction("Unstage Hunk", (root, on) => gitApplyPatch(root, on, ["apply", "--cached", "-p1", "-R", "-"], hunk.patch), cx);
  }

  confirmRevertHunk(hunkIndex, cx) {
    const hunk = this.hunkPatch(hunkIndex, "changes");
    if (!hunk) return;
    this.askConfirm({
      title: "Revert Hunk",
      detail: `Repository: ${(hunk.target.root ?? "").replace(/[\\/]+$/, "").split(/[\\/]/).pop()}\nRevert hunk #${hunkIndex + 1} in "${hunk.target.path}"? This cannot be undone.`,
      confirmLabel: "Revert Hunk",
      danger: true,
      targetLabel: `${(hunk.target.root ?? "").replace(/[\\/]+$/, "").split(/[\\/]/).pop()} · ${hunk.target.path}`,
      onConfirm: (cx) => {
        if (this._docTarget !== targetSig(this.diffTarget) || this._docSig !== hunk.sig) {
          this.note = "The diff changed; review it again before reverting";
          cx.notify();
          return;
        }
        this.runDiffAction("Revert Hunk", (root, on) => gitApplyPatch(root, on, ["apply", "-p1", "-R", "-"], hunk.patch), cx);
      },
    }, cx);
  }

  switchSide(cx) {
    const t = this.diffTarget;
    if (!t) return;
    const nextKind = t.kind === "staged" ? "changes" : "staged";
    try { setShared?.("changes.diff", { ...t, kind: nextKind, rev: Date.now() }); } catch {}
    this.syncFromShared(cx);
    cx.notify();
  }

  render(cx) {
    this.syncFromShared(cx);
    const t = theme();
    const size = settings().font_size;
    const rowH = rowHeight(size);
    const target = this.diffTarget;

    if (!target) {
      return v_flex()
        .id("center-diff-empty")
        .size_full()
        .items_center()
        .justify_center()
        .gap(10)
        .bg(t.background)
        .text_color(t.muted)
        .child(div().text_size(13).child("Select a file in Changes to inspect its diff"))
        .child(
          div()
            .id("center-diff-back-empty")
            .px(12)
            .py(6)
            .rounded(7)
            .bg(t.raised)
            .text_size(12)
            .text_color(t.foreground)
            .cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => this.close(cx))
            .child("Back to Workspace"),
        );
    }

    const badge = (() => {
      if (target.kind === "staged") return { label: "Staged", bg: t.ansi2 + "22", fg: t.ansi2, leftTitle: "HEAD", rightTitle: "Staged (Index)" };
      if (target.kind === "merge") return { label: "Conflict", bg: t.ansi1 + "22", fg: t.ansi1, leftTitle: "Base / Ours", rightTitle: "Working Tree" };
      if (target.kind === "commit") return { label: target.shortHash || "Commit", bg: t.ansi4 + "22", fg: t.ansi4, leftTitle: target.parent ? "Parent" : "(empty)", rightTitle: `Commit ${target.shortHash || ""}` };
      if (target.kind === "compare-working") return { label: `vs ${target.shortHash || "Commit"}`, bg: t.ansi4 + "22", fg: t.ansi4, leftTitle: `Commit ${target.shortHash || ""}`, rightTitle: "Working Tree" };
      if (target.kind === "compare-working-file") return { label: `vs ${String(target.hash).slice(0, 7)}`, bg: t.ansi4 + "22", fg: t.ansi4, leftTitle: `Commit ${String(target.hash).slice(0, 7)}`, rightTitle: "Working Tree" };
      if (target.kind === "compare-ref-file") return { label: `${target.base}..${target.head}`, bg: t.ansi5 + "22", fg: t.ansi5, leftTitle: String(target.base), rightTitle: String(target.head) };
      return { label: target.fresh ? "Untracked" : "Working Tree", bg: t.blocked + "22", fg: t.blocked, leftTitle: target.fresh ? "(New File)" : "Index", rightTitle: "Working Tree" };
    })();

    const hasHunks = (this.diffDoc?.hunks?.length ?? 0) > 0;
    const docCurrent = this._docTarget === targetSig(target) && !this.loading && !this.busy
      && (this.diffDoc?.omitted ?? 0) === 0;
    const canHunkStage = docCurrent && target.kind === "changes" && !target.fresh && hasHunks && this.diffDoc?.headerLines?.length > 0;
    const canHunkUnstage = docCurrent && target.kind === "staged" && hasHunks && this.diffDoc?.headerLines?.length > 0;
    const parts = (target.label || target.path || "").split("/");
    const fileName = parts.pop() || "";
    const dirName = parts.join("/");
    const addCount = this.rows.filter((r) => r.kind === "+").length;
    const delCount = this.rows.filter((r) => r.kind === "-").length;
    const gutterW = Math.ceil(this.gutterChars * charWidth(size)) + 4;
    const isSplit = this.layoutMode === "split";
    const activeRows = isSplit ? this.splitRows : this.rows;

    const renderHunkBar = (row) =>
      h_flex()
        .w_full()
        .px(12)
        .h(rowH)
        .flex_none()
        .gap(8)
        .items_center()
        .bg(t.raised)
        .when(canHunkStage || canHunkUnstage, (e) => e.cursor_pointer())
        .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(row.text))
        .when(canHunkStage, (e) =>
          e
            .child(div().flex_none().px(7).py(1).rounded(4).bg(t.background).border_1().border_color(t.border).text_size(10.5).text_color(t.ansi2).child("+ Stage Hunk"))
            .child(div().flex_none().text_size(10).text_color(t.dim).child("Right-click: Revert")),
        )
        .when(canHunkUnstage, (e) =>
          e.child(div().flex_none().px(7).py(1).rounded(4).bg(t.background).border_1().border_color(t.border).text_size(10.5).text_color(t.blocked).child("− Unstage Hunk")),
        );

    const renderSplitCell = (cell, side) => {
      if (!cell) {
        return h_flex().flex_1().min_w(0).h_full().bg(t.surface);
      }
      const isDel = cell.kind === "-";
      const isAdd = cell.kind === "+";
      return h_flex()
        .flex_1()
        .min_w(0)
        .h_full()
        .px(8)
        .gap(8)
        .items_center()
        .when(isDel, (e) => e.bg(t.ansi1 + "1a"))
        .when(isAdd, (e) => e.bg(t.ansi2 + "1a"))
        .when(side === "right", (e) => e.border_l(1).border_color(t.border))
        .child(div().w(gutterW).flex_none().text_right().text_color(t.dim).child(cell.num === undefined ? "" : String(cell.num)))
        .child(div().w(10).flex_none().text_center().text_color(isAdd ? t.ansi2 : isDel ? t.ansi1 : t.dim).child(isAdd ? "+" : isDel ? "−" : " "))
        .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(cell.text));
    };

    const renderSplitRow = (row) => {
      if (row.kind === "@") return renderHunkBar(row);
      if (row.kind === "meta") {
        return h_flex().w_full().h(rowH).flex_none().px(14).items_center().text_color(t.dim).child(row.text);
      }
      return h_flex()
        .w_full()
        .h(rowH)
        .flex_none()
        .child(renderSplitCell(row.left, "left"))
        .child(renderSplitCell(row.right, "right"));
    };

    const renderInlineRow = (row) => {
      if (row.kind === "@") return renderHunkBar(row);
      const sign = row.kind === "+" ? "+" : row.kind === "-" ? "−" : " ";
      const signColor = row.kind === "+" ? t.ansi2 : row.kind === "-" ? t.ansi1 : t.dim;
      return h_flex()
        .w_full()
        .h(rowH)
        .flex_none()
        .px(10)
        .gap(8)
        .items_center()
        .when(row.kind === "+", (e) => e.bg(t.ansi2 + "1a"))
        .when(row.kind === "-", (e) => e.bg(t.ansi1 + "1a"))
        .child(div().w(gutterW).flex_none().text_right().text_color(t.dim).child(row.oldNum === undefined ? "" : String(row.oldNum)))
        .child(div().w(gutterW).flex_none().text_right().text_color(t.dim).child(row.newNum === undefined ? "" : String(row.newNum)))
        .child(div().w(10).flex_none().text_center().text_color(signColor).child(sign))
        .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(row.text));
    };

    const layoutSeg = (mode, label) => {
      const on = this.layoutMode === mode;
      return h_flex()
        .id(`center-diff-mode-${mode}`)
        .h(22)
        .px(8)
        .items_center()
        .rounded(5)
        .text_size(11)
        .cursor_pointer()
        .when(on, (e) => e.bg(t.background).font_medium().text_color(t.foreground))
        .when(!on, (e) => e.text_color(t.muted).hover((s) => s.text_color(t.foreground)))
        .on_click((_e, cx) => this.setLayoutMode(mode, cx))
        .child(label);
    };

    const popover = renderPopover(this, t);
    const confirmModal = renderConfirmModal(this, t);

    const listEl = v_virtual_list(
      "center-diff-list",
      activeRows.length,
      rowH,
      (i) => (activeRows[i]?.kind === "@" ? `hunk:${this._docVersion}:${activeRows[i].hunkIndex}` : String(i)),
      (range) => activeRows.slice(range.start, range.end).map((row) => (isSplit ? renderSplitRow(row) : renderInlineRow(row))),
    )
      .size_full()
      .when(Boolean(this.scroll), (e) => e.track_scroll(this.scroll))
      .on_item_click((rowKey, cx) => {
        if (!rowKey.startsWith("hunk:")) return;
        const [, version, index] = rowKey.split(":");
        if (Number(version) !== this._docVersion) return;
        const idx = Number(index);
        if (canHunkStage) this.stageHunk(idx, cx);
        else if (canHunkUnstage) this.unstageHunk(idx, cx);
      })
      .on_item_secondary_click((rowKey, _ev, cx) => {
        if (!rowKey.startsWith("hunk:")) return;
        const [, version, index] = rowKey.split(":");
        if (Number(version) !== this._docVersion) return;
        const idx = Number(index);
        if (canHunkStage) this.openHunkMenu(idx, "changes", cx);
        else if (canHunkUnstage) this.openHunkMenu(idx, "staged", cx);
      });

    return v_flex()
      .id("center-diff")
      .size_full()
      .min_h(0)
      .relative()
      .overflow_hidden()
      .bg(t.background)
      .text_color(t.foreground)
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          cx.stop_propagation();
          if (this.confirmState) { this.confirmState = null; cx.notify(); return; }
          if (this.popover) { this.popover = null; cx.notify(); return; }
          this.close(cx);
        } else if (e.keystroke === "alt-left" || e.keystroke === "alt-right") {
          cx.stop_propagation();
          this.stepFile(e.keystroke === "alt-left" ? -1 : 1, cx);
        } else if (e.key === "f7") {
          cx.stop_propagation();
          this.jumpHunk(e.modifiers?.shift ? -1 : 1, cx);
        } else if (e.key === "enter" && this.confirmState) {
          cx.stop_propagation();
          this.acceptConfirm(cx);
        }
      })
      // Top VS Code Diff Editor Toolbar
      .child(
        h_flex()
          .h(40)
          .flex_none()
          .px(12)
          .gap(8)
          .items_center()
          .bg(t.surface)
          .border_b(1)
          .border_color(t.border)
          .child(div().flex_none().px(6).py(2).rounded(5).bg(badge.bg).text_size(11).font_medium().text_color(badge.fg).child(badge.label))
          .child(
            h_flex()
              .flex_1()
              .min_w(0)
              .gap(5)
              .items_center()
              .when(Boolean(dirName), (e) => e.child(div().min_w(0).truncate().text_size(12).text_color(t.dim).child(`${dirName}/`)))
              .child(div().min_w(0).truncate().text_size(12.5).font_semibold().text_color(t.foreground).child(fileName)),
          )
          .when(addCount > 0, (e) => e.child(div().flex_none().text_size(11).text_color(t.ansi2).child(`+${addCount}`)))
          .when(delCount > 0, (e) => e.child(div().flex_none().text_size(11).text_color(t.ansi1).child(`−${delCount}`)))
          .when((this.multi?.entries?.length ?? 0) > 1, (e) =>
            e.child(
              h_flex()
                .gap(2)
                .items_center()
                .px(4)
                .child(iconBtn("center-diff-prev-file", "arrow-up", t.muted, t, (_ev, cx) => this.stepFile(-1, cx), { size: 12, box: 22, label: "Previous File" }))
                .child(div().text_size(10.5).text_color(t.dim).child(`${this.multi.index + 1}/${this.multi.entries.length}`))
                .child(iconBtn("center-diff-next-file", "arrow-down", t.muted, t, (_ev, cx) => this.stepFile(1, cx), { size: 12, box: 22, label: "Next File" })),
            ),
          )
          .when(this.hunkRowIndices.length > 0, (e) =>
            e.child(
              h_flex()
                .gap(2)
                .items_center()
                .px(4)
                .child(iconBtn("center-diff-prev-hunk", "arrow-up", t.muted, t, (_ev, cx) => this.jumpHunk(-1, cx), { size: 12, box: 22 }))
                .child(div().text_size(10.5).text_color(t.dim).child(`${this.currentHunk + 1}/${this.hunkRowIndices.length}`))
                .child(iconBtn("center-diff-next-hunk", "arrow-down", t.muted, t, (_ev, cx) => this.jumpHunk(1, cx), { size: 12, box: 22 })),
            ),
          )
          .child(
            h_flex()
              .p(2)
              .gap(2)
              .rounded(6)
              .bg(t.raised)
              .border_1()
              .border_color(t.border)
              .child(layoutSeg("split", "Split"))
              .child(layoutSeg("inline", "Inline")),
          )
          .when(Boolean(target.hasBoth), (e) =>
            e.child(
              div()
                .id("center-diff-switch-side")
                .h(24)
                .px(8)
                .flex()
                .items_center()
                .rounded(6)
                .bg(t.raised)
                .text_size(11)
                .text_color(t.muted)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .on_click((_ev, cx) => this.switchSide(cx))
                .child(target.kind === "staged" ? "Working Tree" : "Staged"),
            ),
          )
          .when(target.kind === "changes", (e) =>
            e
              .child(iconBtn("center-diff-discard", "undo", t.muted, t, (_ev, cx) => this.confirmDiscardFile(cx), { size: 13, box: 24 }))
              .child(iconBtn("center-diff-stage", "plus", t.ansi2, t, (_ev, cx) => this.stageFile(cx), { size: 13, box: 24 })),
          )
          .when(target.kind === "staged", (e) =>
            e.child(iconBtn("center-diff-unstage", "minus", t.blocked, t, (_ev, cx) => this.unstageFile(cx), { size: 13, box: 24 })),
          )
          .child(iconBtn("center-diff-close", "x", t.muted, t, (_ev, cx) => this.close(cx), { size: 14, box: 24 })),
      )
      // Side-by-Side column titles
      .when(isSplit, (e) =>
        e.child(
          h_flex()
            .h(24)
            .flex_none()
            .bg(t.surface)
            .border_b(1)
            .border_color(t.border)
            .text_size(10.5)
            .text_color(t.dim)
            .child(div().flex_1().min_w(0).px(12).truncate().child(badge.leftTitle))
            .child(div().flex_1().min_w(0).px(12).border_l(1).border_color(t.border).truncate().child(badge.rightTitle)),
        ),
      )
      .when(Boolean(this.note), (e) =>
        e.child(
          h_flex()
            .flex_none()
            .px(12)
            .py(6)
            .gap(8)
            .items_center()
            .bg(t.ansi1 + "1a")
            .border_b(1)
            .border_color(t.ansi1 + "40")
            .child(div().flex_1().text_size(11.5).text_color(t.ansi1).child(this.note))
            .child(iconBtn("center-diff-note-close", "x", t.ansi1, t, (_ev, cx) => { this.note = null; cx.notify(); }, { size: 11, box: 18 })),
        ),
      )
      .when((this.diffDoc?.omitted ?? 0) > 0, (e) =>
        e.child(
          div()
            .flex_none()
            .px(12)
            .py(4)
            .bg(t.raised)
            .border_b(1)
            .border_color(t.border)
            .text_size(10.5)
            .text_color(t.dim)
            .child(`Showing the first 1,500 diff lines; ${this.diffDoc.omitted} more are hidden.`),
        ),
      )
      // Diff body
      .child(
        div()
          .flex_1()
          .min_h(0)
          .relative()
          .font_family(settings().font_family ?? "JetBrains Mono")
          .text_size(size)
          .when(isSplit, (e) =>
            e.child(
              div()
                .id("center-diff-x-split")
                .size_full()
                .overflow_x_scrollbar()
                .child(
                  div()
                    .w_full()
                    .min_w(Math.max(480, this.longest * charWidth(size) * 2 + gutterW * 2 + 80))
                    .h_full()
                    .child(listEl),
                ),
            ),
          )
          .when(!isSplit, (e) =>
            e.child(
              div()
                .id("center-diff-x")
                .size_full()
                .overflow_x_scrollbar()
                .child(
                  div()
                    .w_full()
                    .min_w(Math.max(400, this.longest * charWidth(size) + gutterW * 2 + 40))
                    .h_full()
                    .child(listEl),
                ),
            ),
          )
          .child(Scrollbar.vertical("center-diff-list").viewport_from_layout().absolute().inset_0())
          .when(this.loading && activeRows.length === 0, (e) =>
            e.child(div().absolute().top(12).px(16).text_size(12).text_color(t.dim).child("Loading diff…")),
          ),
      )
      .when(Boolean(popover), (e) => e.child(popover))
      .when(Boolean(confirmModal), (e) => e.child(confirmModal));
  }
}
