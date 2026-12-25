// A lazy file browser for the focused pane's folder, with bounded read-only previews.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState } from "gpui-base";
import { spaces, panes, focused, exec, readTextFile, watchFolder, layout, run, theme, settings, window, props, shared, setShared } from "herdr";

// The panels share data in one VM, but their host tasks belong to separate copies.
const scans = globalThis[Symbol.for("herdr.repoStatus.v2")] ??= new Map();
const cwdRoots = globalThis[Symbol.for("herdr.cwdRoot.v1")] ??= new Map();

async function repoStatus(root, on, { after, visiting, urgent, allowInactive }, cx, current) {
  const repo = JSON.stringify([on, root]), now = Date.now();
  for (const [key, scan] of scans) {
    if (scan.pollAt <= now || (!scan.pollAt && scan.task.is_done())) scans.delete(key);
  }
  while (current()) {
    let scan = scans.get(repo);
    const pending = scan && !scan.pollAt && !scan.task.is_done();
    const reusable = scan?.status?.code === 0 && Date.now() < scan.pollAt
      && (scan.started >= after || (!urgent && Date.now() < scan.watchAt));
    if (!reusable && (!pending || (visiting && scan.started !== undefined && scan.started < after))) {
      if (!allowInactive && window()?.active === false) return null;
      const next = {};
      let wakeDone = null;
      next.done = new Promise(resolve => { wakeDone = resolve; });
      next.task = cx.spawn(async cx => {
        await cx.sleep(25); // Let both listeners for a watch batch join before starting Git.
        if (!allowInactive && window()?.active === false) { wakeDone?.(); return; }
        next.started = Date.now();
        try {
          next.status = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], { cwd: root, on });
        } catch (error) {
          next.error = error;
        } finally {
          const finished = Date.now(), duration = finished - next.started;
          const delay = duration < 500 ? 0 : Math.min(60000, 5 * duration);
          next.watchAt = finished + delay;
          next.pollAt = finished + Math.max(10000, delay);
          if (next.status?.code !== 0 && scans.get(repo) === next) scans.delete(repo);
          wakeDone?.();
        }
      });
      scans.set(repo, next);
      scan = next;
    }
    // Resume through our own host task, so another copy's close cannot cancel our follow-up work.
    while (current() && !scan.pollAt && !scan.task.is_done()) {
      await (scan.done ? Promise.race([scan.done, cx.sleep(50)]) : cx.sleep(50));
    }
    if (!current()) return null;
    if (!scan.pollAt) continue; // The scanning copy closed or reloaded.
    return scan;
  }
  return null;
}

const PREVIEW_TAB = "Files";

function findNode(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      const found = findNode(child, id);
      if (found) return found;
    }
  }
  return null;
}

function hasCenterPreview() {
  if (typeof layout !== "function" || typeof run !== "function") return false;
  const stack = findNode(layout()?.root ?? layout(), "work-mode");
  return Boolean(stack?.type === "stack" && Array.isArray(stack.children) && stack.children.some((c) => c?.id === "main"));
}

function previewTab() {
  if (typeof spaces !== "function" || typeof panes !== "function") return null;
  const space = spaces().find((s) => s.active);
  if (!space) return null;
  const tabs = new Set((space.tabs ?? []).map((t) => t.id));
  return panes().find((p) => p.mod === "files" && p.tab && tabs.has(p.tab))?.tab ?? null;
}

function location(prev = null) {
  const space = spaces().find(s => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  const keepPrevCwd = Boolean(
    pane?.mod && !pane?.cwd && !f?.cwd
    && prev?.cwd && prev.space === space?.id && prev.on === on,
  );
  return { cwd: pane?.cwd || f?.cwd || (keepPrevCwd ? prev.cwd : space?.folder), on, space: space?.id };
}
const key = (prev = null) => JSON.stringify(location(prev));
const under = (root, path) => `${root.endsWith("/") ? root : root + "/"}${path}`;
const alpha = (hex, aa) => (typeof hex === "string" && hex.startsWith("#") && hex.length === 7 ? hex + aa : hex);
const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", cjs: "js", toml: "yaml", jsonc: "json", svelte: "html", vue: "html" };
const PER_FOLDER = 500, TOTAL = 5000;

function fileExtension(path) {
  const name = String(path ?? "").split("/").pop() ?? "";
  return name.includes(".") ? name.split(".").pop().toLowerCase() : "txt";
}

class CenterFileView {
  init(p, cx) {
    this.inTab = p?.tab === true;
    this.spaceId = p?.space ?? (typeof spaces === "function" ? spaces().find((s) => s.active)?.id ?? null : null);
    this.handle = cx?.focus_handle?.() ?? null;
    this.target = null;
    this.code = null;
    this.fileError = null;
    this.lastValue = null;
    this.lineCount = 0;
    this.copiedPath = false;
    this.loading = false;
    this.previewSeq = 0;
    this._loadedSig = "";
    this._targetKey = "";
    this.syncFromShared(cx);
  }

  currentTarget() {
    if (typeof shared !== "function") return null;
    if (this.spaceId) {
      const bySpace = shared("files.previewBySpace");
      if (bySpace && typeof bySpace === "object" && Object.prototype.hasOwnProperty.call(bySpace, this.spaceId)) {
        return bySpace[this.spaceId];
      }
    }
    return shared("files.preview") ?? null;
  }

  close(cx) {
    this.code?.release();
    this.code = null;
    if (this.inTab) {
      run("tab.close", {});
    } else {
      run("layout.select", { stack: "work-mode", child: "main" });
    }
    cx?.notify?.();
  }

  syncFromShared(cx) {
    const target = this.currentTarget();
    const previewRev = typeof shared === "function" ? (shared("files.previewRev") ?? 0) : 0;
    const sig = target
      ? JSON.stringify([target.root ?? null, target.on ?? null, target.path ?? null, target.mark ?? null, target.rev ?? 0, previewRev])
      : "";
    if (sig === this._loadedSig) return;
    this._loadedSig = sig;
    const nextKey = target ? JSON.stringify([target.root ?? null, target.on ?? null, target.path ?? null]) : "";
    const sameFile = nextKey !== "" && nextKey === this._targetKey;
    this._targetKey = nextKey;
    this.target = target;
    if (!target || !target.root || !target.path) {
      this.previewSeq += 1;
      this.code?.release();
      this.code = null;
      this.fileError = null;
      this.lastValue = null;
      this.lineCount = 0;
      this.loading = false;
      return;
    }
    this.load(target, cx, sameFile);
  }

  load(target, cx, keepCurrent = false) {
    const seq = (this.previewSeq = (this.previewSeq ?? 0) + 1);
    if (!keepCurrent) {
      this.code?.release();
      this.code = null;
      this.fileError = null;
      this.lastValue = null;
      this.lineCount = 0;
    }
    if (!target?.root || !target?.path || !cx) return;
    this.loading = true;
    const { root, on = null, path } = target;
    cx.spawn(async (cx) => {
      try {
        const text = await readTextFile(under(root, path), { on });
        if (this.previewSeq !== seq) return;
        if (text === null) {
          this.code?.release(); this.code = null; this.lastValue = null; this.lineCount = 0;
          this.fileError = "This file is no longer available";
          return;
        }
        if (text.includes("\0")) {
          this.code?.release(); this.code = null; this.lastValue = null; this.lineCount = 0;
          this.fileError = "Binary file · no text preview";
          return;
        }
        const value = text.length > 400000 ? text.slice(0, 400000) + "\n… (file truncated)" : text;
        if (keepCurrent && this.lastValue === value && this.code) return;
        this.lastValue = value;
        this.lineCount = value ? value.split("\n").length : 0;
        this.code?.release();
        this.fileError = null;
        const t = theme(), ext = fileExtension(path);
        this.code = EditorState.new({
          language: LANG[ext] ?? ext,
          readonly: true,
          value,
          syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 },
        });
      } catch {
        if (this.previewSeq === seq) {
          this.code?.release(); this.code = null; this.lastValue = null; this.lineCount = 0;
          this.fileError = "Cannot preview this file (binary, too large, or unreadable)";
        }
      } finally {
        if (this.previewSeq === seq) {
          this.loading = false;
          cx.notify();
        }
      }
    });
  }

  render(cx) {
    this.syncFromShared(cx);
    const t = theme();
    const target = this.target;
    if (!target || !target.root || !target.path) {
      return v_flex()
        .id("center-file-empty")
        .size_full()
        .items_center()
        .justify_center()
        .gap(10)
        .bg(t.background)
        .text_color(t.muted)
        .child(div().text_size(13).child("Select a file in Files to preview"))
        .child(
          div()
            .id("center-file-back-empty")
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

    const font = this.code ? settings() : null;
    const parts = String(target.path).split("/");
    const fileName = parts.pop() || target.path;
    const dirName = parts.join("/");
    const mark = target.mark;
    const markColor = mark === "A" ? t.ansi2 : mark === "D" || mark === "U" ? t.ansi1 : t.blocked;

    return v_flex()
      .id("center-file")
      .size_full()
      .min_h(0)
      .overflow_hidden()
      .bg(t.background)
      .text_color(t.foreground)
      .when(Boolean(this.handle), (el) => el.track_focus(this.handle))
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          cx.stop_propagation();
          this.close(cx);
        }
      })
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
          .child(svg("mods/files/file.svg").size(14).flex_none().text_color(t.muted))
          .child(
            h_flex()
              .flex_1()
              .min_w(0)
              .gap(5)
              .items_center()
              .tooltip(under(target.root, target.path))
              .when(Boolean(dirName), (e) => e.child(div().min_w(0).truncate().text_size(12).text_color(t.dim).child(`${dirName}/`)))
              .child(div().min_w(0).truncate().text_size(12.5).font_semibold().text_color(t.foreground).child(fileName)),
          )
          .when(Boolean(mark), (e) =>
            e.child(
              div()
                .flex_none()
                .px(6)
                .py(2)
                .rounded(5)
                .bg(alpha(markColor, "22"))
                .text_size(11)
                .font_medium()
                .text_color(markColor)
                .child(mark),
            ),
          )
          .when(this.lineCount > 0, (e) =>
            e.child(
              div()
                .flex_none()
                .text_size(11)
                .text_color(t.dim)
                .child(this.lineCount === 1 ? "1 line" : `${this.lineCount} lines`),
            ),
          )
          .child(
            div()
              .id("files-copy-path")
              .h(24)
              .px(8)
              .flex_none()
              .flex()
              .items_center()
              .rounded(6)
              .bg(t.raised)
              .cursor_pointer()
              .text_size(11)
              .text_color(this.copiedPath ? t.accent : t.muted)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .tooltip("Copy relative path")
              .on_click((_e, cx) => {
                if (typeof cx?.write_to_clipboard !== "function") return;
                cx.write_to_clipboard(target.path);
                this.copiedPath = true;
                cx.notify();
                cx.timer.after(1400, (cx) => { this.copiedPath = false; cx.notify(); });
              })
              .child(this.copiedPath ? "Copied" : "Copy Path"),
          )
          .child(
            div()
              .id("files-reload")
              .size(24)
              .flex_none()
              .flex()
              .items_center()
              .justify_center()
              .rounded(6)
              .cursor_pointer()
              .text_color(t.muted)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .tooltip("Reload file preview")
              .on_click((_e, cx) => { this.lastValue = null; this.load(target, cx, false); cx.notify(); })
              .child(svg("mods/files/refresh.svg").size(12)),
          )
          .child(
            div()
              .id("center-file-close")
              .size(24)
              .flex_none()
              .flex()
              .items_center()
              .justify_center()
              .rounded(6)
              .cursor_pointer()
              .text_color(t.muted)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .tooltip("Close file preview")
              .on_click((_e, cx) => this.close(cx))
              .child(svg("mods/pane/close.svg").size(13)),
          ),
      )
      .child(
        this.code
          ? Editor.new(this.code).font_family(font.font_family).text_size(font.font_size).flex_1().min_h(0)
          : div().p(16).text_size(12.5).text_color(t.dim).child(this.fileError || "Loading file…"),
      );
  }
}

async function directory(path, on) {
  const windowsDirectory = async () => {
    // Windows PowerShell otherwise uses the console code page; exec decodes UTF-8.
    // Links keep directory attributes even when dangling; check their target.
    // Other reparse points (OneDrive's folders) have no LinkType and are folders.
    // PowerShell reads curly single quotes as quotes too, so they're doubled like '.
    const r = await exec("powershell", ["-NoProfile", "-Command", "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { param($p) @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -First 501 | ForEach-Object { @{ name=$_.Name; dir=($_.PSIsContainer -and (-not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $_.LinkType -or ($_.Target -and [IO.Directory]::Exists(([IO.Path]::Combine([IO.Path]::GetDirectoryName($_.FullName), $_.Target[0])))))) } }) | ConvertTo-Json -Compress } '" + path.replace(/['‘’‚‛]/g, "$&$&") + "'"], { on });
    if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
    const result = JSON.parse(r.stdout || "[]");
    return Array.isArray(result) ? result : [result];
  };
  if (!on && window()?.platform === "windows" && !settings()?.wsl) return windowsDirectory();
  const script = 'n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ]; then kind=d; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt 500 ] && break; done; test -d "$1"';
  let r;
  try { r = await exec("sh", ["-c", script, "files", path], { on }); }
  catch (e) {
    if (on && String(e).includes("cannot start sh: program not found")) return windowsDirectory();
    throw e;
  }
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const fields = r.stdout.split("\0"), out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) out.push({ name: fields[i + 1], dir: fields[i] === "d" });
  return out;
}

export default class Files extends View {
  init(p, cx) {
    const resolved = p ?? (typeof props === "function" ? props() : null);
    if (resolved?.role === "preview") {
      this._previewView = new CenterFileView();
      this._previewView.init(resolved, cx);
      return;
    }
    this.saved = new Map();
    this.entries = new Map(); this.folders = new Set(); this.pending = new Set(); this.marks = {};
    this.previewSeq = 0; this.copiedPath = false;
    this.refresh(cx);
    cx.timer.every(500, cx => this.refreshIfDue(cx));
  }

  refreshIfDue(cx) {
    const active = window()?.active !== false, context = this.context;
    const refocused = active && this.windowActive === false;
    this.windowActive = active;
    if (!context) return;
    if (refocused && (context.dirtyAt || !context.watch)) context.catchUp = true;
    if (!active || this.loading) return;
    const now = Date.now();
    if (context.catchUp || (context.dirtyAt && now >= context.watchAt) || now >= context.pollAt) this.refresh(cx);
  }

  watch(root, context, cx) {
    if (context.on || context.watch?.root === root) return;
    context.watch?.pending?.cancel();
    const watch = { root };
    context.watch = watch;
    cx.spawn(async cx => {
      try {
        while (this.context === context && context.watch === watch) {
          watch.pending = watchFolder(root);
          const paths = await watch.pending;
          if (paths.length && context.watch === watch && this.current(context)) {
            context.dirtyAt = Date.now() + 1;
            this.refreshIfDue(cx);
          }
        }
      } catch {
        if (context.watch === watch) context.watch = null;
      }
    });
  }

  current(context) {
    return this.context === context && key(context) === context.key;
  }

  async loadFolder(path, context) {
    const { on, cwd: root } = context;
    const entries = await directory(path ? under(root, path) : root, on);
    if (!this.current(context) || (path && !this.folders.has(path))) return;
    const used = [...this.entries.entries()].filter(([p]) => p !== path).reduce((n, [, e]) => n + e.length, 0);
    this.entries.set(path, entries.slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used))).sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name)));
    if (entries.length > PER_FOLDER || used + entries.length > TOTAL) this.limited = true;
  }

  refresh(cx) {
    const loc = location(this.context), { cwd, on, space } = loc, next = JSON.stringify(loc);
    const visiting = next !== this.context?.key;
    if (visiting) {
      if (this.context) {
        this.saved.set(this.context.key, { folders: this.folders, file: this.file });
        this.context.watch?.pending?.cancel();
      }
      const saved = this.saved.get(next);
      this.context = { key: next, cwd, on, space, dirtyAt: 0 }; this.root = cwd; this.on = on; this.entries = new Map(); this.folders = new Set(saved?.folders);
      this.pending = new Set(); this.marks = {}; this.show(null); this.error = null; this.limited = false;
      this.loading = false;
      if (saved?.file && !hasCenterPreview()) this.show(saved.file, cx);
    }
    const context = this.context;
    const now = Date.now();
    if (!cwd) {
      context.catchUp = false;
      context.dirtyAt = 0;
      context.pollAt = now + 10000;
      return;
    }
    if (this.loading) return;
    if (context.catchUp && !context.dirtyAt) context.dirtyAt = now + 1;
    const request = {
      after: visiting ? now + 1 : context.dirtyAt || (context.lastStatus ?? -1) + 1,
      visiting,
      urgent: visiting || context.catchUp,
      allowInactive: visiting,
    };
    context.catchUp = false;
    context.pollAt = context.watchAt = now + 10000;
    this.loading = true;
    this.limited = false;
    cx.spawn(async cx => {
      try {
        this.watch(cwd, context, cx);
        const dirtyAtListing = context.dirtyAt;
        for (const path of ["", ...this.folders]) {
          if (!this.current(context)) return;
          try {
            await this.loadFolder(path, context);
          } catch (err) {
            if (!this.current(context)) return;
            if (!path) throw err;
            // A deleted expanded subfolder must not block sibling folders or git marks.
            for (const folder of [...this.folders]) {
              if (folder === path || folder.startsWith(path + "/")) {
                this.folders.delete(folder);
                this.entries.delete(folder);
              }
            }
          }
        }
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => null);
        if (!this.current(context)) return;
        const marks = {};
        let covered = dirtyAtListing;
        if (top?.code === 0) {
          const root = String(top.stdout ?? "").replace(/\r?\n$/, "");
          if (root) {
            const normCwd = String(cwd ?? "").replace(/[\\/]+$/, "");
            cwdRoots.set(JSON.stringify([on ?? null, normCwd]), { root, at: Date.now() });
            if (cwdRoots.size > 64) {
              const oldest = cwdRoots.keys().next().value;
              if (oldest !== undefined) cwdRoots.delete(oldest);
            }
          }
          const scan = await repoStatus(root, on, request, cx, () => this.context === context);
          if (!scan || !this.current(context)) return;
          const { status, started, pollAt, watchAt } = scan;
          context.lastStatus = started;
          context.pollAt = pollAt;
          context.watchAt = watchAt;
          covered = Math.min(dirtyAtListing, started);
          if (request.urgent && request.after > started) context.catchUp = true;
          if (status?.code === 0) for (const entry of status.stdout.split("\0").filter(Boolean).slice(0, TOTAL)) {
            const xy = entry.slice(0, 2);
            marks[under(root, entry.slice(3))] = xy === "??" || xy.includes("A") ? "A" : xy.includes("U") ? "U" : xy.includes("D") ? "D" : "M";
          }
        } else {
          context.watchAt = Date.now();
        }
        if (!this.current(context)) return;
        if (context.dirtyAt <= covered) context.dirtyAt = 0;
        this.marks = marks; this.error = null;
        if (!visiting) {
          if (hasCenterPreview()) {
            const activePath = this.activePreviewPath();
            if (activePath) {
              const spaceId = context.space ?? null;
              const nextMark = marks[under(cwd, activePath)] ?? null;
              const bySpace = spaceId && typeof shared === "function" ? shared("files.previewBySpace") : null;
              const current = (bySpace && typeof bySpace === "object" && Object.prototype.hasOwnProperty.call(bySpace, spaceId))
                ? bySpace[spaceId]
                : (typeof shared === "function" ? shared("files.preview") : null);
              if (current && current.mark !== nextMark) {
                const updated = { ...current, mark: nextMark };
                try { setShared?.("files.preview", updated); } catch {}
                if (spaceId) {
                  try { setShared?.("files.previewBySpace", { ...(bySpace && typeof bySpace === "object" ? bySpace : {}), [spaceId]: updated }); } catch {}
                }
              }
              try { setShared?.("files.previewRev", Date.now()); } catch {}
            }
          } else if (this.file) {
            this.show(this.file, cx, true);
          }
        }
      } catch (e) { if (this.current(context)) this.error = String(e); }
      finally {
        if (this.context === context) this.loading = false;
        cx.notify();
      }
    });
  }

  activePreviewPath() {
    if (!hasCenterPreview() || !previewTab() || typeof shared !== "function") return null;
    const spaceId = this.context?.space ?? null;
    const bySpace = spaceId ? shared("files.previewBySpace") : null;
    const target = (bySpace && typeof bySpace === "object" && Object.prototype.hasOwnProperty.call(bySpace, spaceId))
      ? bySpace[spaceId]
      : shared("files.preview");
    if (!target || target.root !== this.root || (target.on ?? null) !== (this.on ?? null)) return null;
    return target.path ?? null;
  }

  publishCenterPreview(target) {
    const root = target.root ?? this.root;
    const on = target.on ?? this.on ?? null;
    const spaceId = this.context?.space ?? (typeof spaces === "function" ? spaces().find((s) => s.active)?.id ?? null : null);
    const payload = {
      root,
      on,
      path: target.path,
      mark: target.mark ?? null,
      space: spaceId,
      rev: Date.now(),
    };
    try {
      setShared?.("files.preview", payload);
      if (spaceId) {
        const prevMap = typeof shared === "function" ? shared("files.previewBySpace") : null;
        setShared?.("files.previewBySpace", { ...(prevMap && typeof prevMap === "object" ? prevMap : {}), [spaceId]: payload });
      }
    } catch {}
    // The preview is its own tab: ensure the main tab stack is shown (e.g. exit chat or external preview).
    if (typeof shared === "function" && shared("external.preview")) {
      try { setShared?.("external.preview", null); } catch {}
    }
    run("layout.select", { stack: "work-mode", child: "main" });
    try { setShared?.("work.mode", "main"); } catch {}
    const open = previewTab();
    if (open) {
      run("tab.select", { id: open });
      return;
    }
    run("tab.new", { name: PREVIEW_TAB, mod: "files", props: { role: "preview", tab: true } });
  }

  openFile(path, cx) {
    if (hasCenterPreview()) {
      this.publishCenterPreview({
        root: this.root,
        on: this.on,
        path,
        mark: this.marks?.[under(this.root, path)] ?? null,
      });
      cx?.notify?.();
      return;
    }
    this.show(path, cx);
  }

  toggle(path, cx) {
    if (this.folders.has(path)) {
      for (const folder of [...this.folders]) if (folder === path || folder.startsWith(path + "/")) {
        this.folders.delete(folder);
        this.entries.delete(folder);
      }
    } else {
      this.folders.add(path);
      if (!this.entries.has(path) && !this.pending.has(path)) {
        const context = this.context;
        this.pending.add(path);
        cx.spawn(async cx => {
          try { await this.loadFolder(path, context); }
          catch (e) { if (this.current(context)) this.error = String(e); }
          finally { if (this.context === context) this.pending.delete(path); cx.notify(); }
        });
      }
    }
    cx.notify();
  }

  show(path, cx, keepCurrent = false) {
    const seq = (this.previewSeq = (this.previewSeq ?? 0) + 1);
    if (!keepCurrent) {
      this.code?.release(); this.code = null; this.fileError = null;
    }
    this.file = path;
    if (!path || !cx) return;
    const context = this.context, root = this.root, on = this.on;
    cx.spawn(async cx => {
      try {
        const text = await readTextFile(under(root, path), { on });
        if (this.previewSeq !== seq || this.file !== path || !this.current(context)) return;
        if (text === null) { this.code?.release(); this.code = null; this.fileError = "This file is no longer available"; return; }
        if (text.includes("\0")) { this.code?.release(); this.code = null; this.fileError = "Binary file · no text preview"; return; }
        const value = text.length > 400000 ? text.slice(0, 400000) + "\n… (file truncated)" : text;
        if (keepCurrent && this.lastValue === value && this.code) return;
        this.lastValue = value;
        this.code?.release();
        this.fileError = null;
        const t = theme(), ext = fileExtension(path);
        this.code = EditorState.new({ language: LANG[ext] ?? ext, readonly: true,
          value,
          syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 } });
      } catch {
        if (this.previewSeq === seq && this.file === path && this.current(context)) {
          this.code?.release(); this.code = null;
          this.fileError = "Cannot preview this file (binary, too large, or unreadable)";
        }
      } finally { cx.notify(); }
    });
  }

  rows(prefix, depth, out, t, selectedPath = null) {
    if (out.length >= TOTAL || depth > 40) return out;
    for (const entry of this.entries.get(prefix) ?? []) {
      if (out.length >= TOTAL) break;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name, open = this.folders.has(path), mark = this.marks[under(this.root, path)];
      const selected = !entry.dir && selectedPath === path;
      out.push(h_flex().id(`file-${path}`).h(28).flex_none().pl(8 + depth * 18).pr(8).gap(7).items_center().rounded(7).cursor_pointer()
        .when(selected, el => el.bg(t.selected))
        .hover(s => s.bg(selected ? t.selected : t.hover))
        .on_click((_e, cx) => entry.dir ? this.toggle(path, cx) : this.openFile(path, cx))
        .child(entry.dir ? svg(`mods/files/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim) : div().w(12).flex_none())
        .child(svg(`mods/files/${entry.dir ? "folder" : "file"}.svg`).size(14).flex_none().text_color(selected ? t.foreground : t.muted))
        .child(div().flex_1().min_w(0).truncate().when(selected, el => el.font_medium()).child(entry.name))
        .when(Boolean(mark), el => el.child(div().text_size(11).text_color(mark === "A" ? t.ansi2 : mark === "D" || mark === "U" ? t.ansi1 : t.blocked).child(mark))));
      if (entry.dir && open) this.rows(path, depth + 1, out, t, selectedPath);
    }
    return out;
  }

  render(cx) {
    if (this._previewView) return this._previewView.render(cx);
    if (key(this.context) !== this.context?.key) this.refresh(cx);
    else this.refreshIfDue(cx);
    const t = theme();
    const font = this.code ? settings() : null;
    const bare = props()?.bare === true;
    const selectedPath = this.activePreviewPath();
    return v_flex().id("files").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .when(!bare, el => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .child(h_flex().h(bare ? 32 : 42).flex_none().px(14).gap(8).items_center()
        .when(bare, el => el.text_size(12.5))
        .when(!bare, el => el.border_b(1).border_color(t.border))
        .when(Boolean(this.file), el => el.child(div().id("files-back").w(20).cursor_pointer().text_color(t.muted).hover(s => s.text_color(t.foreground)).tooltip("Back to file tree").on_click((_e, cx) => { this.lastValue = null; this.show(null); cx.notify(); }).child("←")))
        .child((bare ? div().font_medium() : div().font_semibold()).child("Files"))
        .child(div().flex_1().min_w(0).truncate().text_right().text_size(bare ? 12.5 : 12).text_color(t.dim).tooltip(this.file ?? this.root ?? "").child(this.file ?? this.root?.split(/[\\/]/).pop() ?? ""))
        .when(Boolean(this.file), el => el
          .child(div().id("files-copy-path").h(20).px(5).flex_none().flex().items_center().rounded(4).cursor_pointer()
            .text_size(10.5).text_color(this.copiedPath ? t.accent : t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
            .tooltip("Copy relative path")
            .on_click((_e, cx) => {
              if (typeof cx?.write_to_clipboard !== "function") return;
              cx.write_to_clipboard(this.file);
              this.copiedPath = true;
              cx.notify();
              cx.timer.after(1400, cx => { this.copiedPath = false; cx.notify(); });
            })
            .child(this.copiedPath ? "Copied" : "Path"))
          .child(div().id("files-reload").size(20).flex_none().flex().items_center().justify_center().rounded(4).cursor_pointer()
            .text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
            .tooltip("Reload file preview")
            .on_click((_e, cx) => { this.lastValue = null; this.show(this.file, cx, false); cx.notify(); })
            .child(svg("mods/files/refresh.svg").size(11)))))
      .when(!this.file, el => el.child(v_flex().id("files-tree").flex_1().min_h(0).overflow_y_scrollbar().p(6).children(this.rows("", 0, [], t, selectedPath))
        .when(Boolean(this.error) || !this.entries.get("")?.length, el => el.child(div().p(8).text_size(12).text_color(t.dim).child(this.error || (this.loading ? "Loading files…" : this.root ? "No files" : "No folder"))))
        .when(this.limited, el => el.child(div().p(8).text_size(11).text_color(t.dim).child("File list limited to 500 entries per folder and 5,000 total")))))
      .when(Boolean(this.file), el => el.child(this.code
        ? Editor.new(this.code).font_family(font.font_family).text_size(font.font_size).flex_1().min_h(0)
        : div().p(12).text_color(t.dim).child(this.fileError || "Loading file…")));
  }
}
