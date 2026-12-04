// Add a machine: the hosts in ~/.ssh/config to pick from (or type one),
// then choose SSH (`hc machine add`) or Mosh (`machine.mosh`) in the selector
// below to connect. Already-added machines also let you switch between SSH
// and Mosh. When a machine needs something first (herdr-core installed there,
// a password, a new host key), the picker explains what to run in a terminal.
// Opened as a dialog (`mod.open machine-add`); the sidebars' Add machine and
// the welcome open it.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextView } from "gpui-base";
import { hc, exec, home, appHome, readTextFile, writeTextFile, settings, theme, props, closeOverlay, run } from "herdr";

const I = (name) => `mods/workspace-chrome/${name}.svg`;
const shellArg = (target) => /^[a-z0-9_@%+=:,./-]+$/i.test(target) ? target : "'" + target.replace(/'/g, "'\\''") + "'";
const CONNECTIONS = [
  { value: "ssh", label: "SSH", detail: "herdr-core over SSH" },
  { value: "mosh", label: "Mosh", detail: "UDP terminal, survives sleep" },
];

function defaultMachineName(target) {
  const body = target.trim().replace(/^(?:ssh|mosh):\/\//, "").replace(/\/+$/, "");
  const hostPart = body.includes("@") ? body.slice(body.lastIndexOf("@") + 1) : body;
  if (hostPart.startsWith("[")) {
    const end = hostPart.indexOf("]");
    return end > 1 ? hostPart.slice(1, end) : hostPart;
  }
  if ((hostPart.match(/:/g) ?? []).length > 1) return hostPart;
  return hostPart.split(":")[0] || hostPart;
}

async function saveMachineSetting(edit) {
  if (typeof appHome !== "function" || typeof writeTextFile !== "function") return null;
  const file = `${appHome()}/settings.json`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const raw = await readTextFile(file).catch(() => null);
    let data = {};
    if (raw) {
      try {
        data = JSON.parse(raw);
      } catch {
        return "settings.json has errors: fix it first";
      }
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        return "settings.json has errors: fix it first";
      }
    }
    const next = JSON.parse(JSON.stringify(data));
    edit(next);
    if (next.machines && Object.keys(next.machines).length === 0) delete next.machines;
    try {
      await writeTextFile(file, JSON.stringify(next, null, 2) + "\n", raw);
      return null;
    } catch {}
  }
  return "Couldn't save settings.json";
}

// An Include's files, as ssh finds them: ~ is home, a relative path is
// under ~/.ssh, and a pattern matches files (through sh; none where there's no sh).
async function includeFiles(value) {
  const paths = (value.match(/"[^"]*"|\S+/g) ?? [])
    .map((p) => p.replace(/^"|"$/g, ""))
    .map((p) => (p.startsWith("~/") ? `${home()}/${p.slice(2)}` : p.startsWith("/") || /^[a-z]:[\\/]/i.test(p) ? p : `${home()}/.ssh/${p}`));
  const files = [];
  for (const p of paths) {
    if (!/[*?[]/.test(p)) {
      files.push(p);
      continue;
    }
    // From a Windows program, Git's sh gets the pattern already expanded, one
    // argument per file, unless a space made it quoted: then sh expands it, and
    // takes a backslash as an escape. So read every argument, never split one
    // at its spaces, and give sh slashes.
    const glob = /^[a-z]:/i.test(p) ? p.replace(/\\/g, "/") : p;
    const r = await exec("sh", ["-c", 'IFS=; for p in "$@"; do for f in $p; do [ -f "$f" ] && printf "%s\\n" "$f"; done; done', "sh", glob]).catch(() => null);
    files.push(...(r?.stdout ?? "").split("\n").filter(Boolean));
  }
  return files;
}

// Host entries people can pick: named ones, not patterns, from the file
// and the files it includes (ssh stops 16 deep).
async function parseConfig(text, hosts = [], depth = 0) {
  let cur = null;
  for (const raw of (text ?? "").split("\n")) {
    const m = raw.trim().match(/^([^\s#=]+)\s*=?\s*(.*)$/);
    if (!m) continue;
    const [key, value] = [m[1].toLowerCase(), m[2].trim()];
    if (key === "host" || key === "match") {
      const names = key === "host" ? value.split(/\s+/).filter((h) => h && !/[*?!]/.test(h) && !hosts.some((x) => x.alias === h || x.aliases.includes(h))) : [];
      cur = names.length ? { alias: names[0], aliases: names.slice(1), hostname: null, user: null } : null;
      if (cur) hosts.push(cur);
    } else if (key === "include" && depth < 16) {
      for (const f of await includeFiles(value)) await parseConfig(await readTextFile(f).catch(() => null), hosts, depth + 1);
    } else if (cur && key === "hostname") cur.hostname = value;
    else if (cur && key === "user") cur.user = value;
  }
  return hosts;
}

export default class MachineAdd extends View {
  init(_props, cx) {
    this.hosts = null;
    this.added = [];
    this.state = {}; // target -> "adding" | error text
    this.pending = new Set();
    this.refreshing = false;
    this.selected = null; // selected host alias from the list
    this.connection = "ssh"; // "ssh" | "mosh" for the selected/typed target
    this.typed = "";
    this.input = InputState.new({ placeholder: "user@host" });
    this.input.on("change", (_e, cx) => {
      this.typed = this.input.value();
      if (this.typed.trim()) this.selected = null;
      cx.notify();
    });
    this.input.on("submit", (_e, cx) => this.connect(this.activeTarget(), cx));
    this.inputFocused = true;
    this.input.on("focus", (_e, cx) => { this.inputFocused = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.inputFocused = false; cx.notify(); });
    this.input.focus();
    cx.timer.after(600, () => this.input.focus());
    this.macs = {}; // target -> { name, core } for an added Mac
    this.opened = {};
    this.handle = cx.focus_handle();
    cx.spawn(async (cx) => {
      this.hosts = await parseConfig(await readTextFile(`${home()}/.ssh/config`).catch(() => null));
      await this.refresh();
      cx.notify();
    });
    cx.timer.every(3000, (cx) => {
      if ((!this.pending.size && !this.added.length) || this.refreshing) return;
      this.refreshing = true;
      cx.spawn(async (cx) => {
        try {
          await this.refresh();
          cx.notify();
        } finally {
          this.refreshing = false;
        }
      });
    });
  }

  savedMachines() {
    const map = typeof settings === "function" ? settings()?.machines : null;
    return map && typeof map === "object" ? map : {};
  }

  allAdded() {
    const saved = this.savedMachines();
    const list = this.added.map((m) => ({
      ...m,
      hc: true,
      connection: saved[m.name]?.connection === "mosh" ? "mosh" : "ssh",
    }));
    const seen = new Set(list.map((m) => m.name));
    for (const [name, cfg] of Object.entries(saved)) {
      if (seen.has(name) || cfg?.connection !== "mosh") continue;
      list.push({ name, target: cfg.target || name, host: name, hc: false, connection: "mosh" });
    }
    return list;
  }

  activeTarget() {
    return this.typed.trim() || this.selected || "";
  }

  selectHost(target, cx) {
    this.selected = target;
    if (this.typed) {
      this.typed = "";
      this.input.set_value("");
    }
    this.handle.focus();
    cx.notify();
  }

  async refresh() {
    const r = await hc(["machine", "ls", "--json"]).catch(() => null);
    try {
      this.added = r?.code === 0 ? (JSON.parse(r.stdout).machines ?? []).filter((m) => !m.temporary) : [];
    } catch {
      this.added = [];
    }
    for (const target of this.pending) {
      if (!this.added.some((m) => m.target === target || m.name === target || m.host === target)) continue;
      this.pending.delete(target);
      delete this.state[target];
      if (this.typed.trim() === target) {
        this.input.set_value("");
        this.typed = "";
      }
      if (this.selected === target) this.selected = null;
      await this.checkMac(target);
    }
  }

  isAdded(target) {
    return this.allAdded().some((m) => m.target === target || m.name === target || m.host === target);
  }

  connect(target, cx, mode = this.connection) {
    target = (target ?? "").trim();
    if (!target) return;
    if (mode === "mosh") {
      this.connectMosh(target, cx);
      return;
    }
    this.add(target, cx);
  }

  connectMosh(target, cx) {
    target = target.trim();
    if (!target || this.state[target] === "adding") return;
    const name = defaultMachineName(target);
    this.state[target] = "adding";
    cx.notify();
    cx.spawn(async (cx) => {
      const err = await saveMachineSetting((p) => {
        p.machines = { ...(p.machines ?? {}), [name]: { connection: "mosh", target } };
      });
      if (err) {
        this.state[target] = err;
        cx.notify();
        return;
      }
      delete this.state[target];
      this.selected = null;
      this.typed = "";
      this.input.set_value("");
      this.close();
      run("machine.mosh", { target, name });
    });
  }

  setMachineConnection(machine, mode, cx) {
    const current = machine.connection === "mosh" ? "mosh" : "ssh";
    if (current === mode) {
      cx.notify();
      return;
    }
    const target = machine.target || machine.name;
    if (mode === "mosh") {
      this.state[target] = "adding";
      cx.notify();
      cx.spawn(async (cx) => {
        const err = await saveMachineSetting((p) => {
          p.machines = { ...(p.machines ?? {}), [machine.name]: { connection: "mosh", target } };
        });
        if (err) this.state[target] = err;
        else delete this.state[target];
        cx.notify();
      });
      return;
    }
    // Switching Mosh -> SSH
    if (machine.hc) {
      this.state[target] = "adding";
      cx.notify();
      cx.spawn(async (cx) => {
        const err = await saveMachineSetting((p) => {
          if (p.machines) delete p.machines[machine.name];
        });
        if (err) this.state[target] = err;
        else delete this.state[target];
        cx.notify();
      });
      return;
    }
    // Mosh-only machine switching to SSH: register it in herdr-core, then clear mosh override.
    this.add(target, cx, machine.name);
  }

  add(target, cx, nameOverride = null) {
    target = target.trim();
    if (!target || this.state[target] === "adding") return;
    this.pending.delete(target);
    this.state[target] = "adding";
    cx.notify();
    cx.spawn(async (cx) => {
      const args = ["machine", "add", target];
      if (nameOverride && nameOverride !== target) args.push("--name", nameOverride);
      args.push("--json");
      const r = await hc(args).catch((e) => ({ code: 1, stderr: String(e), stdout: "" }));
      let why = null;
      try {
        why = r.code === 0 ? null : (JSON.parse(r.stdout || r.stderr).error ?? { message: (r.stderr || r.stdout).trim() });
      } catch {
        why = { message: (r.stderr || r.stdout || "it didn't answer").trim() };
      }
      if (!why) {
        delete this.state[target];
        this.input.set_value("");
        this.typed = "";
        if (this.selected === target) this.selected = null;
        await this.refresh();
        const addedName = nameOverride || this.added.find((m) => m.target === target || m.name === target)?.name || defaultMachineName(target);
        if (this.savedMachines()[addedName]) {
          await saveMachineSetting((p) => {
            if (p.machines) delete p.machines[addedName];
          });
        }
        await this.checkMac(target);
      } else if (["hc_missing", "incompatible", "login_needed", "auth_failed", "host_key"].includes(why.kind) || /password|passphrase|host key|permission denied|login/i.test(why.message ?? "")) {
        const quoted = shellArg(target);
        const nameFlag = nameOverride && nameOverride !== target ? ` --name ${shellArg(nameOverride)}` : "";
        this.pending.add(target);
        this.state[target] = `Couldn't add ${target} here: it needs you to answer something (a password, a new host key, or installing herdr-core there). Run \`hc machine add ${quoted}${nameFlag}\` in a terminal. \`hc machine --help\` shows the options.`;
      } else this.state[target] = why.message || "it didn't work";
      await this.refresh();
      cx.notify();
    });
  }

  // macOS asks on its own screen before anything reads Desktop, Documents
  // or Downloads, and the asking program waits: say so once, with the way
  // to allow it for good.
  async checkMac(target) {
    const m = this.added.find((x) => x.target === target || x.name === target);
    if (!m) return;
    const r = await exec("sh", ["-c", 'uname; command -v herdr-core || echo "$HOME/.local/bin/herdr-core"'], { on: m.name }).catch(() => null);
    const [os, core] = (r?.stdout ?? "").trim().split("\n");
    if (os === "Darwin") this.macs[target] = { name: m.name, core: core ?? "~/.local/bin/herdr-core" };
  }

  logoutCard(t, m) {
    const command = `sudo loginctl enable-linger -- ${shellArg(m.logout_linger_user ?? "<user>")}`;
    return v_flex().id(`ma-logout-${m.name}`).mx(10).mb(8).p(12).gap(8).rounded(10)
      .bg(t.blocked + "14").border_1().border_color(t.blocked + "40")
      .child(div().text_size(12.8).font_semibold().text_color(t.foreground).child(`Agents on ${m.name} stop when you disconnect`))
      .child(div().text_size(12.5).line_height("18px").text_color(t.muted)
        .child("The server ends your programs when your last login closes, for example when your laptop sleeps."))
      .child(div().text_size(12.5).text_color(t.muted).child(`Run this on ${m.name} once:`))
      .child(h_flex().gap(8).items_center()
        .child(div().flex_1().min_w(0).text_size(12).text_color(t.foreground).child(command))
        .child(div().id(`ma-logout-copy-${m.name}`).px(10).py(4).rounded(6).bg(t.raised).text_color(t.foreground)
          .text_size(12).cursor_pointer().hover(s => s.bg(t.hover))
          .on_click((_e, cx) => { cx.write_to_clipboard(command); this.copiedCommand = command; cx.notify(); })
          .child(this.copiedCommand === command ? "Copied" : "Copy")));
  }

  macCard(t, target) {
    const mac = this.macs[target];
    return v_flex()
      .mx(10)
      .mb(8)
      .p(12)
      .gap(8)
      .rounded(10)
      .bg(t.blocked + "14")
      .border_1()
      .border_color(t.blocked + "40")
      .child(div().text_size(12.8).font_semibold().text_color(t.foreground).child(`${mac.name} is a Mac: allow its folders once`))
      .child(
        div()
          .text_size(12.5)
          .line_height("18px")
          .text_color(t.muted)
          .child("macOS asks on the Mac's own screen before an agent reads Desktop, Documents or Downloads, and waits until someone answers. Give herdr-core Full Disk Access there and it never asks again: in the list, press + and pick this file:"),
      )
      .child(div().px(8).py(4).rounded(6).bg(t.background).border_1().border_color(t.border).text_size(12).text_color(t.foreground).child(mac.core))
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .child(
            div()
              .id(`ma-mac-${target}`)
              .h(28)
              .px(12)
              .flex()
              .items_center()
              .rounded(7)
              .bg(t.solid)
              .text_color(t.solid_foreground)
              .text_size(12)
              .font_medium()
              .cursor_pointer()
              .hover((s) => s.opacity(0.88))
              .on_click((_e, cx) => {
                exec("open", ["x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"], { on: mac.name }).catch(() => null);
                this.opened[target] = true;
                cx.notify();
              })
              .child(`Open the setting on ${mac.name}`),
          )
          .when(Boolean(this.opened[target]), (el) => el.child(div().text_size(12).text_color(t.dim).child("It's open on the Mac's screen."))),
      );
  }

  close() {
    closeOverlay(props().overlay);
  }

  key(e, cx) {
    if (e.key === "escape") {
      this.close();
      cx.stop_propagation();
    } else if (e.key === "enter" && !this.inputFocused && this.activeTarget()) {
      this.connect(this.activeTarget(), cx);
      cx.stop_propagation();
    }
  }

  message(t, target) {
    const text = String(this.state[target]).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const command = `hc machine add ${shellArg(target)}`;
    return v_flex().gap(5)
      .child(div().text_size(12).text_color(t.blocked).child(TextView.html(`ma-message-${target}`, `<span>${text}</span>`).selectable(true)))
      .when(this.pending.has(target), (el) => el.child(h_flex().child(div()
        .id(`ma-copy-${target}`).px(10).py(4).rounded(6).bg(t.raised).text_color(t.foreground)
        .text_size(12).cursor_pointer().hover(s => s.bg(t.hover))
        .on_click((_e, cx) => { cx.write_to_clipboard(command); this.copiedCommand = command; cx.notify(); })
        .child(this.copiedCommand === command ? "Copied" : "Copy"))));
  }

  connectionPills(t, key, value, onSelect, compact = false) {
    return h_flex()
      .id(`ma-conn-${key}`)
      .gap(compact ? 6 : 8)
      .flex_wrap()
      .children(
        CONNECTIONS.map((c) => {
          const active = c.value === value;
          return h_flex()
            .id(`ma-conn-opt-${key}-${c.value}`)
            .h(compact ? 26 : 32)
            .px(compact ? 10 : 12)
            .gap(compact ? 5 : 7)
            .items_center()
            .rounded(compact ? 7 : 8)
            .tooltip(c.detail)
            .when(active, (el) => el.bg(t.solid).text_color(t.solid_foreground).font_semibold())
            .when(!active, (el) =>
              el.bg(t.surface).border_1().border_color(t.border).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)),
            )
            .cursor_pointer()
            .on_click((_e, cx) => {
              cx.stop_propagation();
              onSelect(c.value, cx);
            })
            .text_size(compact ? 11.5 : 12.5)
            .child(div().size(compact ? 6 : 7).rounded_full().bg(t.ansi2))
            .child(c.label);
        }),
      );
  }

  row(t, target, label, sub, addedMachine = null) {
    const st = this.state[target];
    const done = Boolean(addedMachine);
    const selected = !done && this.selected === target;
    const right = done
      ? st === "adding"
        ? h_flex().gap(6).items_center().text_size(12).text_color(t.muted).child(svg(I("spinner")).size(12).text_color(t.working).spin(900)).child("Saving")
        : h_flex()
            .gap(6)
            .items_center()
            .child(this.connectionPills(t, `row-${addedMachine.name}`, addedMachine.connection, (mode, cx) => this.setMachineConnection(addedMachine, mode, cx), true))
      : st === "adding"
        ? h_flex().gap(6).items_center().text_size(12).text_color(t.muted).child(svg(I("spinner")).size(12).text_color(t.working).spin(900)).child("Connecting")
        : selected
          ? h_flex().gap(5).items_center().text_size(12).text_color(t.accent).child(svg(I("check")).size(13)).child("Selected")
          : div();
    return v_flex()
      .flex_none()
      .child(
        h_flex()
          .id(`ma-row-${target}`)
          .h(40)
          .px(10)
          .gap(10)
          .items_center()
          .rounded(8)
          .when(selected, (el) => el.bg(t.selected))
          .when(!selected, (el) => el.hover((s) => s.bg(t.hover)))
          .when(!done, (el) => el.cursor_pointer().on_click((_e, cx) => this.selectHost(target, cx)))
          .child(svg(I("server")).size(15).text_color(selected ? t.accent : t.muted))
          .child(div().flex_none().text_size(13).text_color(t.foreground).child(label))
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.dim).child(sub ?? ""))
          .child(right),
      )
      .when(typeof st === "string" && st !== "adding", (el) => el.child(div().px(35).pb(6).child(this.message(t, target))))
      .when(Boolean(this.macs[target]), (el) => el.child(this.macCard(t, target)))
      .when(addedMachine?.keeps_running_after_logout === false, (el) => el.child(this.logoutCard(t, addedMachine)));
  }

  render() {
    const t = theme();
    const hosts = this.hosts ?? [];
    const added = this.allAdded();
    const unaddedHosts = hosts.filter((h) => !this.isAdded(h.alias));
    const activeTarget = this.activeTarget();
    const activeBusy = Boolean(activeTarget && this.state[activeTarget] === "adding");
    const actionLabel = activeBusy ? "Connecting…" : this.connection === "mosh" ? "Connect" : "Add";
    return v_flex()
      .id("machine-add")
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.key(e, cx))
      .w_full()
      .min_h(0)
      .p(18)
      .bg(t.popover)
      .text_color(t.foreground)
      .child(h_flex().items_center().child(div().flex_1().text_size(15).font_semibold().child("Add a machine")).child(div().id("ma-esc").px(6).py(2).rounded(5).text_size(11).text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(() => this.close()).child("Esc")))
      .child(
        div()
          .pt(6)
          .text_size(12.8)
          .line_height("19px")
          .text_color(t.muted)
          .child("A VPS, a Mac mini, a box at home: select a host below and connect via SSH (herdr-core) or Mosh (UDP)."),
      )
      .child(div().pt(16).pb(6).text_size(11.5).font_medium().text_color(t.dim).child(hosts.length ? "From your ssh config" : "Your ssh config lists no hosts"))
      .child(
        v_flex()
          .id("ma-hosts")
          .max_h(280)
          .min_h(0)
          .flex_shrink(1)
          .overflow_y_scroll()
          .children(
            this.hosts === null
              ? [div().px(10).py(8).text_size(12.5).text_color(t.dim).child("Reading ~/.ssh/config…")]
              : unaddedHosts.map((h) => this.row(t, h.alias, h.alias, [h.user, h.hostname].filter(Boolean).join("@") || (h.aliases.length ? `also ${h.aliases.join(", ")}` : ""))),
          ),
      )
      .when(added.length > 0, (el) =>
        el
          .child(div().pt(12).pb(6).text_size(11.5).font_medium().text_color(t.dim).child("Added machines"))
          .child(
            v_flex()
              .id("ma-added")
              .max_h(200)
              .min_h(0)
              .overflow_y_scroll()
              .children(added.map((m) => this.row(t, m.target, m.name, m.target, m))),
          ),
      )
      .child(div().pt(14).pb(6).text_size(11.5).font_medium().text_color(t.dim).child("Or type how ssh reaches it"))
      .child(
        Input.new(this.input)
          .w_full()
          .h(34)
          .px(10)
          .gap(6)
          .items_center()
          .rounded(8)
          .border_1()
          .border_color(this.inputFocused ? t.accent : t.input)
          .bg(t.background)
          .text_size(13)
          .text_color(t.foreground),
      )
      .when(Boolean(activeTarget), (el) =>
        el.child(
          v_flex()
            .id("ma-connect-bar")
            .pt(14)
            .gap(10)
            .child(
              v_flex()
                .gap(7)
                .child(
                  h_flex()
                    .gap(6)
                    .items_center()
                    .child(div().text_size(12).text_color(t.muted).child("连接方式"))
                    .child(div().text_size(11.5).text_color(t.dim).child("·"))
                    .child(div().flex_1().min_w(0).truncate().text_size(12).font_medium().text_color(t.foreground).child(activeTarget)),
                )
                .child(
                  this.connectionPills(t, "new", this.connection, (mode, cx) => {
                    this.connection = mode;
                    cx.notify();
                  }),
                ),
            )
            .child(
              h_flex()
                .justify_end()
                .child(
                  div()
                    .id("ma-add-typed")
                    .h(32)
                    .px(16)
                    .flex()
                    .items_center()
                    .rounded(8)
                    .bg(t.solid)
                    .text_color(t.solid_foreground)
                    .text_size(12.5)
                    .font_semibold()
                    .when(activeBusy, (btn) => btn.opacity(0.6))
                    .cursor_pointer()
                    .hover((s) => s.opacity(0.9))
                    .on_click((_e, cx) => this.connect(activeTarget, cx))
                    .child(actionLabel),
                ),
            ),
        ),
      )
      .when(Boolean(this.typed.trim() && this.state[this.typed.trim()]), (el) => el.child(div().pt(6).child(this.message(t, this.typed.trim()))));
  }
}
