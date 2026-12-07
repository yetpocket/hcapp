import { div, image, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { agents, terminals, panes, focused, spaces, machines, home, hc, run, shared, setShared, setAgentOrder, window, layoutOptions, openOverlay } from "herdr";
import { EXTERNAL_AGENT_KEY, discoverAllExternalAgents, externalAgentIcon, externalAgentsRefreshToken, filterExternalAgents, stopExternalAgent } from "./external-agents.js";

function formatAgentPath(cwd, machine) {
  if (!cwd) return "";
  const norm = cwd.replace(/\\/g, "/");
  const baseHome = machine
    ? shared("machines.homes")?.[machine]
    : (typeof home === "function" ? home() : "");
  const h = (baseHome ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
  if (h && norm === h) return "~";
  if (h && norm.startsWith(h + "/")) return "~" + norm.slice(h.length);
  return norm;
}

const rank = { blocked: 4, done: 3, working: 2, idle: 1 };
const urgency = status => rank[status] ?? 0;
const sections = { blocked: "Needs you", done: "Done", working: "Working", idle: "Idle" };
export const groupedBySpace = () => shared("agents.sort") === "grouped";

// Keep the same title rules as the shipped Agents list.
const clean = s => (s ?? "").replace(/^(?:\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "").trim();

function labelsFor(list, allPanes, allSpaces) {
  const leads = new Map();
  const paneById = new Map();
  const cwdByTab = new Map();
  for (const pane of allPanes) {
    if (pane.pane) paneById.set(pane.pane, pane);
    if (pane.cwd && !cwdByTab.has(pane.tab)) cwdByTab.set(pane.tab, pane.cwd);
    if (!pane.terminal) continue;
    const lead = leads.get(pane.tab);
    if (!lead || (!lead.program?.agent && (pane.program?.agent || (!lead.focused && pane.focused)))) leads.set(pane.tab, pane);
  }
  const spaceById = new Map(allSpaces.map(s => [s.id, s]));
  const tabs = new Map(allSpaces.flatMap(s => s.tabs ?? []).map(tab => [tab.id, tab]));
  const counts = new Map();
  for (const a of list) counts.set(a.tab, (counts.get(a.tab) ?? 0) + 1);
  const labels = new Map();
  for (const a of list) {
    const tab = tabs.get(a.tab);
    const many = counts.get(a.tab) > 1;
    const lead = many ? a : leads.get(a.tab);
    const program = lead?.program?.name ?? a.program?.name;
    const goal = a.labels?.["hctui.goal"] || lead?.labels?.["hctui.goal"];
    const live = clean(lead?.title ?? a.title);
    const rawTitle = lead?.title ?? a.title ?? "";
    const isPath = /^[~/]|^[A-Za-z]:\\/.test(rawTitle.replace(/^[^\p{L}\p{N}~/]+/u, ""));
    const telling = live && live !== (lead?.terminal ?? a.address) && live !== program && !isPath && !live.includes("@") && live.toLowerCase() !== (lead?.program?.key ?? a.program?.key);
    // Follow the tab bar's exact naming rule: an explicit tab name always wins,
    // else the agent's task note (hctui.goal), else its live title, else program/tab/space name.
    let name;
    if (tab?.named && tab.name) name = tab.name;
    else if (goal) name = goal;
    else if (telling) name = live;
    else if (tab?.name && !/^\d+$/.test(tab.name)) name = tab.name;
    else name = program || tab?.name || a.space_name || a.address;
    const cwd = paneById.get(a.pane)?.cwd || cwdByTab.get(a.tab) || spaceById.get(a.space)?.folder || "";
    labels.set(a.address, { label: name, detail: tab?.name ?? null, cwd });
  }
  return labels;
}

function age(ms) {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

// Chat reports a sent turn before the agent reports `working` (shared
// `chat.working`, keyed by terminal address). The row spins from the send.
function chatWorking(address) {
  const hints = shared("chat.working");
  return Boolean(hints && typeof hints === "object" && hints[address]);
}

function appIcon(program, size, t) {
  if (!program?.icon) return null;
  return program.tint
    ? svg(program.icon).size(size).flex_none().text_color(t.foreground)
    : image(program.icon).size(size).flex_none();
}

function mark(t, status, compact = false) {
  if (status === "blocked") return h_flex().h(18).px(compact ? 4 : 6).flex_none().items_center().justify_center().rounded(5)
    .bg(t.blocked + "26").text_color(t.blocked).text_size(10.5).font_semibold().child(compact ? "!" : "Needs you");
  const slot = h_flex().w(14).flex_none().items_center().justify_center();
  if (status === "working") return slot.child(svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.working).spin(900));
  const dot = div().size(7).rounded_full();
  if (status === "idle") return slot.child(dot.border(1.5).border_color(t.idle ?? t.dim));
  return status === "done" ? slot.child(dot.bg(t.done)) : slot;
}

// Agent address -> helpers folded (true) or shown (false), as the person last chose. Read fresh
// each time: several copies of this mod share the store, and none may write over another's click.
function helperChoices() {
  try {
    const value = JSON.parse(localStorage.getItem("helpers.folded") ?? "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}
const saveHelperChoices = choices => localStorage.setItem("helpers.folded", JSON.stringify(choices));

const EXTERNAL_KEY = typeof EXTERNAL_AGENT_KEY === "string" ? EXTERNAL_AGENT_KEY : "chat.externalAgent";
const refreshTokenOf = () => (typeof externalAgentsRefreshToken === "function" ? externalAgentsRefreshToken() : 0);
const clearExternalSelection = () => { if (typeof setShared === "function" && shared(EXTERNAL_KEY)) setShared(EXTERNAL_KEY, null); };
const filterExternal = (list, all, raw) => (typeof filterExternalAgents === "function" ? filterExternalAgents(list, all, raw) : []);
const discoverExternal = opts => (typeof discoverAllExternalAgents === "function" ? discoverAllExternalAgents(opts) : Promise.resolve([]));
const stopExternalProc = agent => (typeof stopExternalAgent === "function" ? stopExternalAgent(agent) : Promise.resolve({ ok: false }));
const extIcon = (provider, size) => (typeof externalAgentIcon === "function" ? externalAgentIcon(provider, size) : null);

export class AgentList {
  constructor(cx, persist) {
    this.persist = persist;
    this.idleOpen = localStorage.getItem("idle.open") === "true";
    this.folded = new Set();
    this.pendingPins = new Map();
    this.writingPins = new Set();
    this.restoringPins = new Set();
    this.seenStatuses = new Map();
    this.heldDone = new Set();
    this.externalAgents = [];
    this.externalSig = "";
    this.externalOpen = localStorage.getItem("external.open") !== "false";
    this.externalScanning = false;
    this.stoppingExternal = new Set();
    this.externalMachinesKey = "";
    this.lastRefreshToken = refreshTokenOf();
    try { this.changed = JSON.parse(localStorage.getItem("agents.changed") ?? "{}"); }
    catch { this.changed = {}; }
    if (!this.changed || typeof this.changed !== "object" || Array.isArray(this.changed)) this.changed = {};

    if (persist) {
      cx.timer.every(30000, cx => { if (window()?.visible && agents().length) cx.notify(); });
      if (typeof discoverAllExternalAgents === "function") {
        this.scanExternal(cx);
        cx.timer.every(8000, cx => { if (window()?.visible) this.scanExternal(cx); });
      }
    }
  }

  connectedMachineNames() {
    return [
      ...new Set([
        ...(typeof machines === "function" ? machines() : []).filter(m => m?.name && m.layout === "ready").map(m => m.name),
        ...spaces().map(s => s?.machine).filter(Boolean),
      ]),
    ].sort();
  }

  scanExternal(cx) {
    if (!this.persist || this.externalScanning) return;
    this.externalScanning = true;
    const machineNames = this.connectedMachineNames();
    this.externalMachinesKey = machineNames.join(",");
    cx.spawn(async cx => {
      try {
        const found = await discoverExternal({
          machineNames,
          allTerminals: terminals(),
          allAgents: agents(),
        });
        const sig = JSON.stringify(found.map(a => [a.key, a.title, a.status, a.cwd]));
        if (sig !== this.externalSig) {
          this.externalSig = sig;
          this.externalAgents = found;
          cx.notify();
        }
      } finally {
        this.externalScanning = false;
      }
    });
  }

  externalCount() {
    return filterExternal(this.externalAgents, terminals(), agents()).length;
  }

  previewExternal(agent) {
    if (typeof setShared === "function") setShared(EXTERNAL_KEY, agent);
    run("layout.select", { stack: "work-mode", child: "chat" });
  }

  stopExternal(agent, cx) {
    if (!agent?.key || this.stoppingExternal.has(agent.key)) return;
    this.stoppingExternal.add(agent.key);
    cx.notify();
    cx.spawn(async cx => {
      try {
        const res = await stopExternalProc(agent);
        if (res?.ok) {
          if (shared(EXTERNAL_KEY)?.key === agent.key && typeof setShared === "function") {
            setShared(EXTERNAL_KEY, null);
          }
          this.externalAgents = this.externalAgents.filter(item => item.key !== agent.key);
          this.externalSig = JSON.stringify(this.externalAgents.map(a => [a.key, a.title, a.status, a.cwd]));
          cx.notify();
        }
      } finally {
        this.stoppingExternal.delete(agent.key);
        this.scanExternal(cx);
        cx.notify();
      }
    });
  }

  externalRow(t, a, selected = false) {
    const machineLabel = a.machine ?? "This computer";
    const pathText = formatAgentPath(a.cwd, a.machine);
    const stopping = this.stoppingExternal.has(a.key);
    const word = { blocked: "等待确认", working: "运行中", idle: "空闲" }[a.status] ?? a.status;
    const tip = [
      `终端 Agent · ${word} · ${machineLabel}`,
      `PID ${a.pid} · Session ${a.sessionId.slice(0, 8)}`,
      a.cwd || pathText,
      "点击查看会话内容并可接管到 Herdr",
    ].filter(Boolean).join("\n");
    return v_flex().id(`external-agent-${a.key}`).h(pathText ? 42 : 30).px(8).gap(1).rounded(7).flex_none().justify_center()
      .when(selected, el => el.bg(t.selected))
      .hover(s => s.bg(t.hover)).cursor_pointer()
      .tooltip(tip)
      .on_click(() => this.previewExternal(a))
      .child(h_flex().gap(7).items_center()
        .when(Boolean(extIcon(a.provider, 15)), el => el.child(extIcon(a.provider, 15)))
        .child(div().id(`external-name-${a.key}`).flex_1().min_w(0).truncate()
          .when(selected, el => el.font_medium())
          .text_color(t.foreground).child(a.title))
        .child(div().flex_none().text_size(10.5).text_color(t.dim).child(machineLabel))
        .child(mark(t, a.status, true))
        .child(div().id(`external-stop-${a.key}`)
          .flex_none().p(2).rounded(4).text_color(t.dim)
          .when(!stopping, el => el.cursor_pointer().hover(s => s.text_color(t.foreground))
            .tooltip("停止该终端 Agent")
            .on_click((_e, cx) => { cx.stop_propagation(); this.stopExternal(a, cx); })
            .child(svg("mods/workspace-chrome/x.svg").size(11)))
          .when(stopping, el => el.child(svg("mods/workspace-chrome/spinner.svg").size(11).text_color(t.working).spin(900)))))
      .when(Boolean(pathText), el => el.child(
        div().id(`external-path-${a.key}`).pl(22).min_w(0).truncate().text_size(11).text_color(t.dim).child(pathText),
      ));
  }

  restorePins(all) {
    const stored = localStorage.getItem("agents.pendingPins");
    if (!stored) return;
    let pins;
    try { pins = JSON.parse(stored); } catch { return; }
    if (!Array.isArray(pins) || !pins.length) return;

    const live = new Map(all.filter(terminal => terminal.state === "live").map(terminal => [terminal.address, terminal]));
    // The core's label is the confirmation, even if the write was sent earlier.
    const pending = pins.filter(address => {
      if (typeof address !== "string" || !address) return false;
      const terminal = live.get(address);
      if (!terminal || terminal.labels?.["herdr.pinned"]) {
        this.restoringPins.delete(address);
        return !terminal;
      }
      if (!this.restoringPins.has(address)) {
        this.restoringPins.add(address);
        run("terminal.pin", { terminal: address, pinned: true });
      }
      return true;
    });
    if (pending.length !== pins.length) localStorage.setItem("agents.pendingPins", JSON.stringify(pending));
  }

  togglePin(agent, cx) {
    const request = this.pendingPins.get(agent.address);
    this.writePin(agent.address, !(request?.visible ? request.pinned : agent.pinned), cx);
  }

  writePin(address, pinned, cx) {
    const request = { pinned, accepted: false, visible: true };
    this.pendingPins.set(address, request);
    this.hovered = null;
    cx.notify();
    // The feedback can expire while an older request still holds up this one.
    cx.timer.after(4000, cx => {
      if (this.pendingPins.get(address) !== request) return;
      request.visible = false;
      if (request.accepted) this.pendingPins.delete(address);
      cx.notify();
    });

    // Use the same core label as terminal.pin, with a result we can check.
    // Serialize clicks on one row so a slow pin cannot overwrite a newer unpin.
    if (this.writingPins.has(address)) return;
    this.writingPins.add(address);
    cx.spawn(async cx => {
      try {
        for (let next = this.pendingPins.get(address); next; next = this.pendingPins.get(address)) {
          let accepted = false;
          try {
            const result = await hc(["label", address, `herdr.pinned=${next.pinned ? "1" : ""}`]);
            accepted = result.code === 0;
          } catch {}
          if (this.pendingPins.get(address) !== next) continue;
          if (accepted && next.visible) next.accepted = true;
          else this.pendingPins.delete(address);
          cx.notify();
          break;
        }
      } finally {
        this.writingPins.delete(address);
      }
    });
  }

  track(list, now) {
    let dirty = false;
    for (const a of list) {
      const status = a.status === "done" ? "idle" : a.status;
      const previous = this.changed[a.address];
      if ((previous?.s ?? previous?.status) === status) continue;
      // A fresh window has no history: the core's own clock says when it changed.
      this.changed[a.address] = { s: status, at: a.since ?? now };
      dirty = true;
    }
    if (!dirty) return;
    const addresses = new Set(list.map(a => a.address));
    for (const [address, entry] of Object.entries(this.changed)) {
      if (!addresses.has(address) && now - entry.at > 30 * 86400000) {
        delete this.changed[address];
      }
    }
    // A fold outlives its agent only as long as the agent's age record does.
    if (this.persist) {
      const choices = helperChoices();
      const stale = Object.keys(choices).filter(a => !addresses.has(a) && !(a in this.changed));
      if (stale.length) { for (const a of stale) delete choices[a]; saveHelperChoices(choices); }
    }
    if (this.persist) localStorage.setItem("agents.changed", JSON.stringify(this.changed));
  }

  // Opens the task-note dialog for an agent (its `hctui.goal` and `hctui.summary`).
  note(address) {
    openOverlay({ mod: "agent-note", kind: "dialog", width: 440, props: { terminal: address } });
  }

  // Permanently closes a Done or Idle agent's pane (ending its terminal, and its tab or space if sole).
  remove(agent, cx) {
    if (this.hovered === agent.address) this.hovered = null;
    if (agent.pane) run("pane.close", { pane: agent.pane });
    else run("terminal.kill", { terminal: agent.address });
    cx.notify();
  }

  row(t, a, { label, cwd }, members, now, byPriority, folded, forced, removableSection = null, status = a.status) {
    const toggle = (_e, cx) => {
      cx.stop_propagation();
      saveHelperChoices({ ...helperChoices(), [a.address]: !folded });
      cx.notify();
    };
    const duration = age(now - this.changed[a.address].at);
    const machine = a.address.includes("/") ? a.address.split("/")[0] : null;
    const machineLabel = machine ?? "This computer";
    const pic = appIcon(a.program, 15, t);
    const title = label || a.space_name || a.program?.name || a.address;
    const pathText = formatAgentPath(cwd, machine);
    const helperStatus = members.reduce((top, kid) => urgency(kid.status) > urgency(top) ? kid.status : top, null);
    // The hover label is the compact preview: what the agent is, how long it has
    // been there, its note, and where it lives.
    const word = { blocked: "Needs you", done: "Done", working: "Working", idle: "Idle" }[status] ?? status;
    const tip = [
      [word, duration, machineLabel].filter(Boolean).join(" · "),
      a.labels?.["hctui.goal"] && `Goal: ${a.labels["hctui.goal"]}`,
      a.labels?.["hctui.summary"] && `Summary: ${a.labels["hctui.summary"]}`,
      [a.space_name, title].filter(Boolean).join(" · "),
      cwd || pathText,
    ].filter(Boolean).join("\n");
    const focusedRow = a.focused && !shared(EXTERNAL_KEY);
    return v_flex().id(`agent-${a.address}`).h(pathText ? 42 : 30).px(8).gap(1).rounded(7).flex_none().justify_center()
      .when(focusedRow, el => el.bg(t.selected))
      .hover(s => s.bg(t.hover)).cursor_pointer()
      .tooltip(tip)
      .on_hover((over, cx) => {
        if (over) this.hovered = a.address;
        else if (this.hovered === a.address) this.hovered = null;
        cx.notify();
      })
      .on_click(() => { clearExternalSelection(); run("pane.focus", { pane: a.pane }); })
      // Right-click: the row's menu (its note, its pin).
      .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "menu", kind: "popup", width: 200, props: { tab: "agent", target: { terminal: a.address } } }); })
      .child(h_flex().gap(7).items_center()
        .when(Boolean(pic), el => el.child(div().id(`agent-icon-${a.address}`).flex_none().child(pic)
          .when(members.length > 0 && !forced, icon => icon.on_click(toggle))))
        .child(div().id(`agent-name-${a.address}`).flex_1().min_w(0).truncate()
          .when(a.focused, el => el.font_medium())
          .text_color(t.foreground).child(title))
        .child(div().id(`agent-machine-${a.address}`).flex_none().text_size(10.5).text_color(t.dim).child(machineLabel))
        .when(members.length > 0, el => el.child(h_flex().id(`helper-fold-${a.address}`).gap(2).flex_none().items_center()
          .text_size(11.5).text_color(folded ? t[helperStatus] ?? t.dim : t.dim)
          .when(!forced, btn => btn.h(18).px(3).rounded(4).cursor_pointer()
            .hover(s => s.bg(t.hover).text_color(t.foreground))
            .on_click(toggle).tooltip(folded ? "Show helpers" : "Hide helpers"))
          .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(11))
          .when(folded, btn => btn.child(String(members.length)))))
        .when(this.hovered === a.address, el => el.child(
          div().id(`note-${a.address}`).p(2).rounded(4).flex_none().text_color(t.dim).cursor_pointer()
            .hover(s => s.bg(t.hover).text_color(t.foreground))
            .tooltip("Set a task note")
            .on_click((_e, cx) => { cx.stop_propagation(); this.note(a.address); })
            .child(svg("mods/workspace-chrome/square-pen.svg").size(13))))
        .when(this.hovered === a.address, el => el.child(
          div().id(`pin-${a.address}`).p(2).rounded(4).flex_none().text_color(t.dim).cursor_pointer()
            .hover(s => s.bg(t.hover).text_color(t.foreground))
            .tooltip(a.pinned ? "Unpin" : "Pin to the top")
            .on_click((_e, cx) => {
              cx.stop_propagation();
              this.togglePin(a, cx);
            })
            .child(svg(`mods/workspace-chrome/${a.pinned ? "pin-off" : "pin"}.svg`).size(13))))
        .when(this.hovered !== a.address, el => el.child(div().flex_none().text_size(11.5).text_color(t.dim).child(duration)))
        .child(mark(t, status, byPriority && !a.pinned))
        .when(Boolean(removableSection), el => el.child(div().id(`agent-${removableSection}-x-${a.address}`)
          .flex_none().p(2).rounded(4).text_color(t.dim).cursor_pointer().hover(s => s.text_color(t.foreground))
          .tooltip("Delete agent").on_click((_e, cx) => { cx.stop_propagation(); this.remove(a, cx); })
          .child(svg("mods/workspace-chrome/x.svg").size(11)))))
      .when(Boolean(pathText), el => el.child(
        div().id(`agent-path-${a.address}`).pl(pic ? 22 : 0).min_w(0).truncate()
          .text_size(11).text_color(t.dim).child(pathText),
      ));
  }

  subRow(t, parent, { terminal: k, status, lines }, shown, listed, byPriority) {
    const pic = appIcon(k.program, 14, t);
    return h_flex().id(`helper-${parent}-${k.address}`).h(26).pl(28).pr(8).rounded(7).flex_none().items_center()
      .when(k.address === shown, el => el.bg(t.selected)).hover(s => s.bg(t.hover)).cursor_pointer()
      .on_click(() => { clearExternalSelection(); run(listed.has(k.address) ? "pane.focus" : "terminal.peek", { terminal: k.address }); })
      .children(lines.map(line => div().self_start().mt(-4).w(9).h(17).mr(4).flex_none()
        .when(Boolean(line), el => el.border_l(1.5).border_color(t.input))
        .when(line === "└" || line === "├", el => el.border_b(1.5).rounded_bl(6))))
      .when(Boolean(pic), el => el.child(div().mr(8).child(pic)))
      .child(div().flex_1().min_w(0).truncate().text_color(k.address === shown ? t.foreground : t.muted).child(k.name || k.template || k.program?.name || k.address))
      .child(mark(t, status, byPriority));
  }

  rows(t, rail, cx = null) {
    const refreshToken = refreshTokenOf();
    const machinesKey = this.connectedMachineNames().join(",");
    if (cx && (refreshToken !== this.lastRefreshToken || (machinesKey && machinesKey !== this.externalMachinesKey))) {
      this.lastRefreshToken = refreshToken;
      this.scanExternal(cx);
    }
    const all = terminals();
    if (this.persist) this.restorePins(all);
    const rawList = agents().map(agent => {
      const request = this.pendingPins.get(agent.address);
      if (!request?.visible) return agent;
      if (request.accepted && agent.pinned === request.pinned) {
        this.pendingPins.delete(agent.address);
        return agent;
      }
      return { ...agent, pinned: request.pinned };
    });
    const liveAddresses = new Set(rawList.map(a => a.address));
    for (const addr of this.heldDone) {
      if (!liveAddresses.has(addr)) this.heldDone.delete(addr);
    }
    for (const addr of this.seenStatuses.keys()) {
      if (!liveAddresses.has(addr)) this.seenStatuses.delete(addr);
    }
    // Keep a Done agent in the Done section while it remains focused; release it to Idle once focus moves elsewhere.
    const list = rawList.map(agent => {
      const prev = this.seenStatuses.get(agent.address);
      this.seenStatuses.set(agent.address, agent.status);
      if (agent.status === "idle" && agent.focused) {
        if (prev === "done") this.heldDone.add(agent.address);
      } else {
        this.heldDone.delete(agent.address);
      }
      return this.heldDone.has(agent.address) ? { ...agent, status: "done" } : agent;
    });
    const listed = new Map(list.map(a => [a.address, a.status]));
    const families = new Map();
    for (const k of all) {
      if (!k.parent || k.state !== "live") continue;
      if (!families.has(k.parent)) families.set(k.parent, []);
      families.get(k.parent).push(k);
    }
    const tree = (parent, lead = []) => {
      const members = families.get(parent) ?? [];
      return members.flatMap((k, i) => {
        const last = i === members.length - 1;
        const status = listed.get(k.address) ?? (k.status === "error" ? "blocked" : k.status === "done" ? "idle" : k.status);
        return [{ terminal: k, status, lines: [...lead, last ? "└" : "├"] }, ...tree(k.address, [...lead, last ? "" : "│"])];
      });
    };
    const helpers = new Map(list.map(a => [a.address, tree(a.address)]));
    const nested = new Set([...helpers.values()].flatMap(ks => ks.map(k => k.terminal.address)));
    const status = a => {
      if (a.status !== "working" && chatWorking(a.address)) return "working";
      return [a.status, ...helpers.get(a.address).map(k => k.status === "done" ? "idle" : k.status)]
        .reduce((top, next) => urgency(next) > urgency(top) ? next : top, null);
    };
    // The row's own mark follows the same hint (a helper's work is not this row's).
    const shownStatus = a => (a.status !== "working" && chatWorking(a.address) ? "working" : a.status);
    const now = Date.now();
    this.track(list, now);
    const at = a => Math.max(this.changed[a.address]?.at ?? 0, a.since ?? 0);
    const top = list.filter(a => rail || a.pinned || !nested.has(a.address)).map(a => {
      const state = status(a);
      return { agent: a, state, section: state };
    });
    const byPriority = !groupedBySpace();
    if (byPriority) top.sort((a, b) => urgency(b.section) - urgency(a.section)
      || at(b.agent) - at(a.agent)
      || b.agent.seq - a.agent.seq);
    const pinned = top.filter(item => item.agent.pinned);
    const rest = top.filter(item => !item.agent.pinned);

    const selectedExtKey = shared(EXTERNAL_KEY)?.key ?? null;
    const external = filterExternal(this.externalAgents, all, rawList);

    const ordered = [...pinned, ...rest];
    setAgentOrder(ordered.map(({ agent }) => agent.address));
    // A fixed cell centered in the rail: the rail is wider where window buttons sit above it.
    if (rail) return [
      ...ordered.map(({ agent: a }, i) => h_flex().flex_none().justify_center().child(h_flex().id(`agent-${a.address}`).w(36).h(26).px(1).gap(3)
        .rounded(6).flex_none().items_center().when(a.focused && !selectedExtKey, el => el.bg(t.selected)).hover(s => s.bg(t.hover))
        .tooltip(`${a.space_name} · ${a.tab_name}`).on_click(() => { clearExternalSelection(); run("pane.focus", { pane: a.pane }); })
        .child(h_flex().flex_1().min_w(0).justify_end().child(appIcon(a.program, 15, t) ?? div().text_color(a.focused ? t.foreground : t.muted).child(String(i + 1))))
        .child(mark(t, shownStatus(a), true)))),
      ...external.map(a => h_flex().flex_none().justify_center().child(h_flex().id(`external-agent-${a.key}`).w(36).h(26).px(1).gap(3)
        .rounded(6).flex_none().items_center().when(selectedExtKey === a.key, el => el.bg(t.selected)).hover(s => s.bg(t.hover)).cursor_pointer()
        .tooltip(`${a.title} · ${a.machine ?? "This computer"} · 点击查看`)
        .on_click(() => this.previewExternal(a))
        .child(h_flex().flex_1().min_w(0).justify_end().child(extIcon(a.provider, 15)))
        .child(mark(t, a.status, true)))),
    ];

    const titles = labelsFor(ordered.map(({ agent }) => agent), panes(), spaces());
    const shown = focused()?.agent;
    const groups = pinned.length ? [{ id: "pinned", label: "Pinned", members: pinned }] : [];
    const groupById = new Map();
    for (const item of rest) {
      const { agent, section } = item;
      const id = byPriority ? `status-${section}` : `space-${agent.space}`;
      const label = byPriority ? sections[section] : agent.space_name;
      const existing = groupById.get(id);
      if (existing) existing.members.push(item);
      else {
        const group = { id, label, members: [item], state: byPriority ? section : null };
        groupById.set(id, group);
        groups.push(group);
      }
    }
    const managedRows = groups.flatMap(({ id, label, members, state }) => {
      const isIdle = state === "idle";
      const open = isIdle ? this.idleOpen : !this.folded.has(id);
      const top = members.reduce((top, { agent }) => urgency(agent.status) > urgency(top) ? agent.status : top, null);
      const header = h_flex().id(`agent-section-${id}`).mt(4).h(26).px(8).gap(7).flex_none().items_center().text_size(11.5)
        .text_color(isIdle ? t.foreground : t[state] ?? t.dim)
        .child(div().when(isIdle, el => el.font_semibold()).when(!isIdle, el => el.font_medium()).truncate().child(label))
        .when(byPriority || !open, el => el.child(div().text_color(t.dim).child(String(members.length))))
        .rounded(7).hover(s => s.bg(t.hover)).cursor_pointer()
        .on_click((_e, cx) => {
          if (isIdle) {
            this.idleOpen = !open;
            if (this.persist) localStorage.setItem("idle.open", String(this.idleOpen));
          } else if (open) this.folded.add(id);
          else this.folded.delete(id);
          cx.notify();
        })
        .child(div().flex_1())
        .when(!open && !byPriority && top && top !== "idle", el => el.child(mark(t, top, true)))
        .when(!open || isIdle, el => el.child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(13).text_color(t.dim)));
      const choices = helperChoices();
      return [header, ...(open ? members.flatMap(({ agent: a }) => {
        const kids = helpers.get(a.address);
        const forced = kids.some(k => k.status === "blocked");
        // Until the person chooses, the layout's option decides; a helper that needs you always shows.
        const folded = (choices[a.address] ?? layoutOptions().helpers === "folded") && !forced;
        const removableSection = state === "idle" || state === "done" ? state : null;
        const row = this.row(t, a, titles.get(a.address), kids, now, byPriority, folded, forced, removableSection, shownStatus(a));
        return [row,
          ...(folded ? [] : kids.map(k => this.subRow(t, a.address, k, shown, listed, byPriority)))];
      }) : [])];
    });
    if (!external.length) return managedRows;
    const extHeader = h_flex().id("agent-section-external").mt(6).h(26).px(8).gap(7).flex_none().items_center().text_size(11.5)
      .text_color(t.foreground)
      .child(div().font_semibold().truncate().child("终端 Agent"))
      .child(div().text_color(t.dim).child(String(external.length)))
      .rounded(7).hover(s => s.bg(t.hover)).cursor_pointer()
      .on_click((_e, cx) => {
        this.externalOpen = !this.externalOpen;
        if (this.persist) localStorage.setItem("external.open", String(this.externalOpen));
        cx.notify();
      })
      .child(div().flex_1())
      .child(svg(`mods/workspace-chrome/chevron-${this.externalOpen ? "down" : "right"}.svg`).size(13).text_color(t.dim));
    return [...managedRows, extHeader, ...(this.externalOpen ? external.map(a => this.externalRow(t, a, selectedExtKey === a.key)) : [])];
  }
}
