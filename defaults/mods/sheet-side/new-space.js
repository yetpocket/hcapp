// New space dialog: choose a machine and a folder path (typing, browsing folders on
// this computer or a remote machine, or opening the system folder picker locally).

import { div, svg } from "gpui-kit";
import { h_flex, v_flex, InputState, Input, ScrollHandle } from "gpui-base";
import { checking, closeOverlay, exec, focused, home, machines, panes, pickFolder, props, run, settings, spaces, window } from "herdr";
import { coreMachines, formatPath, place } from "./spaces.js";

const DIR_LIMIT = 300;
const DEBOUNCE_MS = 100;

export function expandHome(raw, homeDir) {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";
  if (trimmed === "~") return homeDir || "~";
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    if (!homeDir) return trimmed;
    const sep = homeDir.includes("\\") && !homeDir.includes("/") ? "\\" : "/";
    return homeDir.replace(/[\\/]+$/, "") + sep + trimmed.slice(2);
  }
  return trimmed;
}

export function parentDir(dir) {
  if (!dir) return null;
  const norm = dir.replace(/\\/g, "/");
  if (norm === "/" || /^[A-Za-z]:\/?$/.test(norm)) return null;
  const stripped = norm.replace(/\/+$/, "");
  const slash = stripped.lastIndexOf("/");
  if (slash < 0) return null;
  if (slash === 0) return "/";
  const parent = stripped.slice(0, slash);
  return /^[A-Za-z]:$/.test(parent) ? parent + "/" : parent;
}

export function joinPath(dir, name) {
  if (!dir || dir === "/") return `/${name}`;
  return `${dir.replace(/\/+$/, "")}/${name}`;
}

export function filterDirs(names, query) {
  const q = (query ?? "").trim().toLowerCase();
  const showHidden = q.startsWith(".");
  const matching = names.filter(name => {
    if (!name || name === "." || name === "..") return false;
    if (!showHidden && name.startsWith(".")) return false;
    return !q || name.toLowerCase().includes(q);
  });
  return matching.sort((a, b) => {
    if (q) {
      const aPre = a.toLowerCase().startsWith(q) ? 0 : 1;
      const bPre = b.toLowerCase().startsWith(q) ? 0 : 1;
      if (aPre !== bPre) return aPre - bPre;
    }
    return a.localeCompare(b, undefined, { sensitivity: "base" });
  });
}

export function parseDirOutput(stdout, rawInput) {
  const parts = (stdout ?? "").split("\0");
  if (parts.length && parts[parts.length - 1] === "") parts.pop();
  const [homeDir = "", kind = "exact", dir = "", ...names] = parts;
  let filter = "";
  if (kind === "parent") {
    const clean = (rawInput ?? "").trim().replace(/\\/g, "/").replace(/\/+$/, "");
    const slash = clean.lastIndexOf("/");
    filter = slash >= 0 ? clean.slice(slash + 1) : clean;
  }
  return { homeDir, kind, dir, names, filter };
}

async function listUnixDirs(raw, on) {
  // Expand leading ~ on the target machine, check if the path is a directory,
  // otherwise list its parent directory so partial typing filters live.
  const script = [
    'p="$1"',
    'case "$p" in',
    '  ""|"~") p="$HOME" ;;',
    '  "~/"*) p="$HOME/${p#\\~/}" ;;',
    'esac',
    'while [ "${#p}" -gt 1 ] && [ "${p%/}" != "$p" ]; do p="${p%/}"; done',
    'if [ -d "$p" ]; then',
    '  kind=exact; dir="$p"',
    'else',
    '  case "$p" in',
    '    */*) dir="${p%/*}"; [ -z "$dir" ] && dir="/" ;;',
    '    *) exit 1 ;;',
    '  esac',
    '  [ -d "$dir" ] || exit 1',
    '  kind=parent',
    'fi',
    'printf "%s\\0%s\\0%s\\0" "$HOME" "$kind" "$dir"',
    'base="${dir%/}"',
    'n=0',
    'for e in "$base"/* "$base"/.[!.]* "$base"/..?*; do',
    '  [ -d "$e" ] || continue',
    '  name=${e##*/}',
    '  [ "$name" = .git ] && continue',
    '  printf "%s\\0" "$name"',
    '  n=$((n+1))',
    `  [ "$n" -ge ${DIR_LIMIT} ] && break`,
    'done',
    'exit 0',
  ].join("\n");
  const r = await exec("sh", ["-c", script, "dirs", raw], { on });
  if (r.code !== 0) throw new Error((r.stderr || "").trim() || "Folder not found");
  return parseDirOutput(r.stdout, raw);
}

async function listWindowsDirs(raw, on, knownHome) {
  const expanded = expandHome(raw, knownHome || "");
  const quoted = expanded.replace(/['‘’‚‛]/g, "$&$&");
  const ps = [
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false);",
    `& { param($p) $h = $HOME; if (-not $p) { $p = $h };`,
    "if (Test-Path -LiteralPath $p -PathType Container) { $kind = 'exact'; $dir = (Resolve-Path -LiteralPath $p).Path }",
    "else { $dir = Split-Path -Parent $p; if (-not $dir -or -not (Test-Path -LiteralPath $dir -PathType Container)) { exit 1 }; $kind = 'parent' }",
    `$names = @(Get-ChildItem -LiteralPath $dir -Directory -Force -ErrorAction SilentlyContinue | Where-Object Name -ne '.git' | Select-Object -First ${DIR_LIMIT} | ForEach-Object { $_.Name });`,
    "@{ home=$h; kind=$kind; dir=$dir; names=$names } | ConvertTo-Json -Compress }",
    `'${quoted}'`,
  ].join(" ");
  const r = await exec("powershell", ["-NoProfile", "-Command", ps], { on });
  if (r.code !== 0) throw new Error((r.stderr || "").trim() || "Folder not found");
  const data = JSON.parse(r.stdout || "{}");
  let filter = "";
  if (data.kind === "parent") {
    const clean = expanded.replace(/\\/g, "/").replace(/\/+$/, "");
    const slash = clean.lastIndexOf("/");
    filter = slash >= 0 ? clean.slice(slash + 1) : clean;
  }
  const names = Array.isArray(data.names) ? data.names : data.names ? [data.names] : [];
  return { homeDir: data.home ?? "", kind: data.kind ?? "exact", dir: (data.dir ?? "").replace(/\\/g, "/"), names, filter };
}

export async function listDirectories(raw, on, knownHome) {
  if (!on && window()?.platform === "windows" && !settings()?.wsl) {
    return listWindowsDirs(raw, on, knownHome);
  }
  try {
    return await listUnixDirs(raw, on);
  } catch (e) {
    if (on && String(e).includes("cannot start sh: program not found")) {
      return listWindowsDirs(raw, on, knownHome);
    }
    throw e;
  }
}

export class NewSpaceDialog {
  constructor(options, cx) {
    const activeMachine = spaces().find(s => s.active)?.machine ?? null;
    this.machine = options?.machine !== undefined ? (options.machine || null) : activeMachine;
    this.homes = { "": typeof home === "function" ? (home() ?? "") : "" };
    this.machines = [];
    this.text = this.defaultPath(this.machine);
    this.entries = [];
    this.currentDir = "";
    this.exact = true;
    this.filter = "";
    this.selected = -1;
    this.hovered = null;
    this.loading = false;
    this.creating = false;
    this.error = null;
    this.req = 0;
    this.debounceToken = 0;
    this.inputFocused = true;
    this.scroll = ScrollHandle.new();
    this.handle = cx.focus_handle();

    this.input = InputState.new({ value: this.text, placeholder: "Folder path (e.g. ~/projects)" });
    this.input.on("change", (_e, cx) => {
      const next = this.input.value();
      if (next === this.text) return;
      this.text = next;
      this.selected = -1;
      this.scheduleLoad(cx);
      cx.notify();
    });
    this.input.on("submit", (_e, cx) => this.submit(cx));
    this.input.on("focus", (_e, cx) => { this.inputFocused = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.inputFocused = false; cx.notify(); });
    this.input.focus();

    if (checking()) return;
    cx.timer.after(200, () => this.input.focus());
    cx.spawn(async cx => {
      try {
        const known = await coreMachines();
        if (known) {
          this.machines = known.filter(m => m.state === "connected").map(m => m.name).sort();
          cx.notify();
        }
      } catch {}
    });
    this.loadDirs(cx);
  }

  defaultPath(machine) {
    const on = machine || null;
    const f = focused();
    const ps = panes();
    const sp = spaces();
    let cwd = "";
    if (f?.pane) {
      const pane = ps.find(p => p.pane === f.pane);
      const paneSpace = pane ? sp.find(s => (s.tabs ?? []).some(t => t.id === pane.tab)) : null;
      if (paneSpace && (paneSpace.machine ?? null) === on && pane.cwd) cwd = pane.cwd;
    }
    if (!cwd) {
      const match = sp.find(s => (s.machine ?? null) === on && s.active) ?? sp.find(s => (s.machine ?? null) === on);
      if (match) cwd = place(match, ps) || "";
    }
    if (!cwd) return "~";
    return formatPath(cwd, on, this.homes[on ?? ""]);
  }

  availableMachines() {
    const set = new Set();
    for (const s of spaces()) if (s.machine) set.add(s.machine);
    for (const m of machines()) if (m.name && m.layout === "ready") set.add(m.name);
    for (const name of this.machines) set.add(name);
    if (this.machine) set.add(this.machine);
    return [null, ...[...set].sort()];
  }

  scheduleLoad(cx) {
    const token = ++this.debounceToken;
    cx.timer.after(DEBOUNCE_MS, cx => {
      if (token !== this.debounceToken) return;
      this.loadDirs(cx);
    });
  }

  loadDirs(cx) {
    const id = ++this.req;
    const on = this.machine;
    const raw = (this.text ?? "").trim() || "~";
    this.loading = true;
    this.error = null;
    cx.notify();
    cx.spawn(async cx => {
      try {
        const res = await listDirectories(raw, on, this.homes[on ?? ""]);
        if (id !== this.req) return;
        if (res.homeDir) this.homes[on ?? ""] = res.homeDir;
        this.currentDir = res.dir;
        this.exact = res.kind === "exact";
        this.filter = res.filter;
        this.entries = filterDirs(res.names, res.filter);
        this.loading = false;
        this.error = null;
        if (this.selected >= this.visibleRows().length) this.selected = -1;
      } catch (e) {
        if (id !== this.req) return;
        this.entries = [];
        this.loading = false;
        this.error = String(e?.message ?? e);
      }
      cx.notify();
    });
  }

  visibleRows() {
    const rows = [];
    const up = parentDir(this.currentDir);
    if (up) rows.push({ kind: "up", name: "..", path: up });
    for (const name of this.entries) {
      rows.push({ kind: "dir", name, path: joinPath(this.currentDir, name) });
    }
    return rows;
  }

  switchMachine(machine, cx) {
    const next = machine || null;
    if (next === this.machine) return;
    this.machine = next;
    this.entries = [];
    this.currentDir = "";
    this.selected = -1;
    this.error = null;
    this.text = this.defaultPath(next);
    this.input.set_value(this.text);
    this.loadDirs(cx);
    cx.notify();
  }

  navigateTo(absPath, cx) {
    const homeDir = this.homes[this.machine ?? ""];
    const display = formatPath(absPath, this.machine, homeDir);
    this.text = display;
    this.input.set_value(display);
    this.selected = -1;
    this.loadDirs(cx);
    this.input.focus();
    cx.notify();
  }

  browseLocal(cx) {
    if (this.machine) return;
    cx.spawn(async cx => {
      try {
        const picked = await pickFolder({ prompt: "Choose folder" });
        if (picked) this.navigateTo(picked, cx);
      } catch (e) {
        this.error = String(e?.message ?? e);
        cx.notify();
      }
    });
  }

  submit(cx, overridePath = null) {
    if (this.creating) return;
    const raw = (overridePath ?? this.text ?? "").trim();
    const on = this.machine;
    const finish = (folder) => {
      const overlay = props()?.overlay;
      if (overlay) closeOverlay(overlay);
      const args = { machine: on ?? "" };
      if (folder) args.folder = folder;
      run("space.new", args);
    };

    if (!raw) {
      finish("");
      return;
    }

    const knownHome = this.homes[on ?? ""];
    if ((raw === "~" || raw.startsWith("~/") || raw.startsWith("~\\")) && !knownHome && on) {
      this.creating = true;
      cx.notify();
      cx.spawn(async cx => {
        try {
          const r = await exec("sh", ["-c", 'printf "%s" "$HOME"'], { on });
          const resolvedHome = r.code === 0 ? r.stdout.trim() : "";
          if (!resolvedHome) {
            this.creating = false;
            this.error = (r.stderr || r.stdout || "").trim() || "Folder not found";
            cx.notify();
            return;
          }
          this.homes[on] = resolvedHome;
          const folder = expandHome(raw, resolvedHome);
          this.creating = false;
          finish(folder === "~" ? "" : folder);
        } catch (e) {
          this.creating = false;
          this.error = String(e?.message ?? e);
          cx.notify();
        }
      });
      return;
    }

    const folder = expandHome(raw, knownHome);
    finish(folder === "~" ? "" : folder);
  }

  key(e, cx) {
    const rows = this.visibleRows();
    if (e.key === "escape") {
      closeOverlay(props().overlay);
      cx.stop_propagation();
      return;
    }
    if (e.key === "down" && rows.length) {
      this.selected = this.selected < rows.length - 1 ? this.selected + 1 : 0;
      this.scroll.scroll_to_item(this.selected);
      cx.stop_propagation();
      cx.notify();
      return;
    }
    if (e.key === "up" && rows.length) {
      this.selected = this.selected > 0 ? this.selected - 1 : rows.length - 1;
      this.scroll.scroll_to_item(this.selected);
      cx.stop_propagation();
      cx.notify();
      return;
    }
    if (e.key === "tab") {
      const target = this.selected >= 0 ? rows[this.selected] : rows.find(r => r.kind === "dir");
      if (target) this.navigateTo(target.path, cx);
      cx.stop_propagation();
      return;
    }
    if (e.key === "enter") {
      if ((e.modifiers?.control || e.modifiers?.platform) || this.selected < 0) {
        this.submit(cx);
      } else if (rows[this.selected]) {
        this.navigateTo(rows[this.selected].path, cx);
      }
      cx.stop_propagation();
    }
  }

  render(t) {
    const allMachines = this.availableMachines();
    const rows = this.visibleRows();
    const homeDir = this.homes[this.machine ?? ""];
    const shownDir = this.currentDir ? formatPath(this.currentDir, this.machine, homeDir) : "";
    const button = (id, text, primary, action) => h_flex().id(id).h(32).px(14).items_center().rounded(8)
      .border_1().border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : t.foreground).text_size(12.5).font_medium().cursor_pointer()
      .hover(s => s.opacity(0.88)).on_click(action).child(text);

    return v_flex().id("new-space-dialog").track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx))
      .size_full().min_h(0).p(18).bg(t.popover).text_color(t.foreground)
      .child(h_flex().flex_none().items_center()
        .child(div().flex_1().text_size(15).font_semibold().child("New space"))
        .child(div().text_size(11).text_color(t.dim).child("Esc")))
      .when(allMachines.length > 1, el => el.child(
        h_flex().flex_none().pt(12).gap(6).items_center().overflow_x_scroll()
          .children(allMachines.map(m => {
            const active = m === this.machine;
            return h_flex().id(`ns-machine-${m ?? "local"}`).h(28).px(9).gap(6).flex_none().items_center().rounded(7)
              .border_1().border_color(active ? t.accent : t.border)
              .bg(active ? t.selected : t.raised)
              .text_size(12).when(active, b => b.font_medium()).text_color(active ? t.foreground : t.muted)
              .hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
              .on_click((_e, cx) => this.switchMachine(m, cx))
              .child(svg(`mods/workspace-chrome/${m ? "server" : "monitor"}.svg`).size(13).flex_none()
                .text_color(active ? (m ? t.accent : t.foreground) : t.dim))
              .child(m ?? "This computer");
          })),
      ))
      .child(h_flex().flex_none().pt(14).pb(6).items_center().justify_between()
        .child(div().text_size(11.5).text_color(t.dim).child("Folder"))
        .child(div().id("ns-home").px(6).py(2).rounded(5).text_size(11).text_color(t.muted)
          .hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
          .tooltip("Go to home folder")
          .on_click((_e, cx) => this.navigateTo(homeDir || "~", cx))
          .child("~ Home")))
      .child(h_flex().flex_none().gap(8).items_center()
        .child(Input.new(this.input).flex_1().h(36).px(10).rounded(9).border_1()
          .border_color(this.inputFocused ? t.accent : t.input).bg(t.background).text_size(12.8).text_color(t.foreground))
        .when(!this.machine, el => el.child(
          h_flex().id("ns-browse").h(36).px(11).gap(6).flex_none().items_center().rounded(9)
            .border_1().border_color(t.input).bg(t.raised).text_size(12.5).font_medium().text_color(t.foreground)
            .hover(s => s.bg(t.hover)).cursor_pointer()
            .tooltip("Choose folder with system picker")
            .on_click((_e, cx) => this.browseLocal(cx))
            .child(svg("mods/workspace-chrome/folder.svg").size(14).flex_none())
            .child("Browse…"),
        )))
      .child(v_flex().flex_1().min_h(0).mt(10).rounded(9).border_1().border_color(t.border).bg(t.background)
        .child(h_flex().flex_none().h(28).px(10).gap(6).items_center().border_b(1).border_color(t.border)
          .text_size(11).text_color(t.dim)
          .child(div().flex_1().min_w(0).truncate().child(shownDir || (this.loading ? "Loading folders…" : "Folders")))
          .when(this.loading, el => el.child(svg("mods/workspace-chrome/spinner.svg").size(11).flex_none().text_color(t.working).spin(900)))
          .when(!this.loading && !this.error, el => el.child(div().flex_none().child(`${this.entries.length} ${this.entries.length === 1 ? "folder" : "folders"}`))))
        .child(v_flex().id("ns-list").flex_1().min_h(0).p(4).overflow_y_scrollbar().mode("hover").track_scroll(this.scroll)
          .when(Boolean(this.error), el => el.child(
            div().px(8).py(8).text_size(12).text_color(t.blocked).child(this.error),
          ))
          .when(!this.error && !this.loading && rows.length === 0, el => el.child(
            div().px(8).py(8).text_size(12).text_color(t.dim).child("No subfolders"),
          ))
          .children(rows.map((row, i) => {
            const isSelected = i === this.selected;
            const isHovered = this.hovered === row.path;
            return h_flex().id(`ns-dir-${i}`).h(28).px(8).gap(8).flex_none().items_center().rounded(6)
              .text_size(12.5).text_color(row.kind === "up" ? t.muted : t.foreground)
              .when(isSelected, el => el.bg(t.selected))
              .when(!isSelected, el => el.hover(s => s.bg(t.hover)))
              .cursor_pointer()
              .on_hover((over, cx) => {
                if (over) this.hovered = row.path;
                else if (this.hovered === row.path) this.hovered = null;
                cx.notify();
              })
              .on_click((_e, cx) => this.navigateTo(row.path, cx))
              .child(svg(`mods/workspace-chrome/${row.kind === "up" ? "chevron-left" : "folder"}.svg`).size(13).flex_none().text_color(t.dim))
              .child(div().flex_1().min_w(0).truncate().child(row.name))
              .when(row.kind === "up", el => el.child(div().flex_none().text_size(11).text_color(t.dim).child("Parent")))
              .when(row.kind === "dir" && (isHovered || isSelected), el => el.child(
                div().id(`ns-open-${i}`).flex_none().px(7).py(2).rounded(5)
                  .bg(t.raised).border_1().border_color(t.input).text_size(11).text_color(t.foreground)
                  .hover(s => s.bg(t.selected)).cursor_pointer()
                  .on_click((_e, cx) => { cx.stop_propagation(); this.submit(cx, row.path); })
                  .child("Open"),
              ));
          }))))
      .child(h_flex().flex_none().pt(14).gap(8).items_center().justify_between()
        .child(h_flex().gap(6).items_center().text_size(11.5).text_color(t.dim)
          .child(svg(`mods/workspace-chrome/${this.machine ? "server" : "monitor"}.svg`).size(12).flex_none())
          .child(this.machine ?? "This computer"))
        .child(h_flex().gap(8).items_center()
          .child(button("ns-cancel", "Cancel", false, () => closeOverlay(props().overlay)))
          .child(button("ns-create", this.creating ? "Creating…" : "Create space", true, (_e, cx) => this.submit(cx)))));
  }
}
