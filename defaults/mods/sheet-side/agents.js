import { div, image, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { agents, terminals, panes, focused, spaces, machines, home, hc, run, shared, setShared, setAgentOrder, window, layoutOptions, openOverlay } from "herdr";
import { EXTERNAL_AGENT_KEY, discoverAllExternalAgents, externalAgentIcon, externalAgentsRefreshToken, externalSessionKey, filterExternalAgents, stopExternalAgent } from "./external-agents.js";

function charWidth(ch) {
  const code = ch.codePointAt(0) ?? 0;
  return (code >= 0x1100 && (
    code <= 0x115f || code === 0x2329 || code === 0x232a
    || (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f)
    || (code >= 0xac00 && code <= 0xd7a3)
    || (code >= 0xf900 && code <= 0xfaff)
    || (code >= 0xfe10 && code <= 0xfe19)
    || (code >= 0xfe30 && code <= 0xfe6f)
    || (code >= 0xff00 && code <= 0xff60)
    || (code >= 0xffe0 && code <= 0xffe6)
    || (code >= 0x20000 && code <= 0x3fffd)
  )) ? 2 : 1;
}

function displayWidth(str) {
  let w = 0;
  for (const ch of str) w += charWidth(ch);
  return w;
}

function middleEllipsisText(str, maxChars) {
  if (displayWidth(str) <= maxChars) return str;
  if (maxChars <= 3) return "…";
  const chars = [...str];
  const leftBudget = Math.max(1, Math.floor((maxChars - 1) * 0.42));
  const rightBudget = Math.max(1, maxChars - 1 - leftBudget);
  let left = "";
  let lw = 0;
  for (const ch of chars) {
    const cw = charWidth(ch);
    if (lw + cw > leftBudget) break;
    left += ch;
    lw += cw;
  }
  let right = "";
  let rw = 0;
  for (let i = chars.length - 1; i >= 0; i--) {
    const ch = chars[i];
    const cw = charWidth(ch);
    if (rw + cw > rightBudget) break;
    right = ch + right;
    rw += cw;
  }
  return `${left}…${right}`;
}

function truncatePathMiddle(path, maxChars) {
  if (!path || !maxChars || displayWidth(path) <= maxChars) return path;
  let prefix = "";
  let rest = path;
  if (rest.startsWith("~/")) {
    prefix = "~/";
    rest = rest.slice(2);
  } else if (rest.startsWith("/")) {
    prefix = "/";
    rest = rest.slice(1);
  } else if (/^[A-Za-z]:\//.test(rest)) {
    prefix = rest.slice(0, 3);
    rest = rest.slice(3);
  }
  const parts = rest.split("/").filter(Boolean);
  if (parts.length >= 2) {
    const join = (h, t) => `${prefix}${h.join("/")}${h.length ? "/" : ""}…/${t.join("/")}`;
    const last = [parts[parts.length - 1]];
    if (displayWidth(join([parts[0]], last)) <= maxChars) {
      let hi = 1;
      let ti = parts.length - 1;
      let best = join(parts.slice(0, hi), parts.slice(ti));
      while (hi < ti) {
        let grew = false;
        if (ti - 1 > hi) {
          const nextTail = join(parts.slice(0, hi), parts.slice(ti - 1));
          if (displayWidth(nextTail) <= maxChars) {
            ti -= 1;
            best = nextTail;
            grew = true;
          }
        }
        if (hi + 1 < ti) {
          const nextHead = join(parts.slice(0, hi + 1), parts.slice(ti));
          if (displayWidth(nextHead) <= maxChars) {
            hi += 1;
            best = nextHead;
            grew = true;
          }
        }
        if (!grew) break;
      }
      return best;
    }
    const tailOnly = join([], last);
    if (displayWidth(tailOnly) <= maxChars) return tailOnly;
    const lead = `${prefix}…/`;
    const remain = maxChars - displayWidth(lead);
    if (remain >= 6) return `${lead}${middleEllipsisText(parts[parts.length - 1], remain)}`;
  }
  return middleEllipsisText(path, maxChars);
}

function formatAgentPath(cwd, machine, maxChars = 0) {
  if (!cwd) return "";
  const norm = cwd.replace(/\\/g, "/");
  const baseHome = machine
    ? shared("machines.homes")?.[machine]
    : (typeof home === "function" ? home() : "");
  const h = (baseHome ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
  let formatted = norm;
  if (h && norm === h) formatted = "~";
  else if (h && norm.startsWith(h + "/")) formatted = "~" + norm.slice(h.length);
  return maxChars > 0 ? truncatePathMiddle(formatted, maxChars) : formatted;
}

function pathCharBudget(sidebarWidth) {
  if (typeof sidebarWidth !== "number" || !Number.isFinite(sidebarWidth) || sidebarWidth <= 0) return 32;
  return Math.max(16, Math.floor((sidebarWidth - 54) / 6.6));
}

const rank = { blocked: 4, done: 3, working: 2, idle: 1 };
const urgency = status => rank[status] ?? 0;
const sections = { blocked: "Needs you", done: "Done", working: "Working", idle: "Idle" };
export const groupedBySpace = () => shared("agents.sort") === "grouped";
export const idleDocked = () => {
  const v = shared("agents.dockIdle");
  if (typeof v === "boolean") return v;
  return layoutOptions()?.dock_idle === true;
};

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
    const rawTitle = lead?.title ?? a.title ?? "";
    const live = clean(rawTitle);
    const isPath = /^[~/]|^[A-Za-z]:\\/.test(rawTitle.replace(/^[^\p{L}\p{N}~/]+/u, ""));
    const telling = Boolean(
      live &&
      live !== (lead?.terminal ?? a.address) &&
      live !== program &&
      !isPath &&
      !live.includes("@") &&
      live.toLowerCase() !== (lead?.program?.key ?? a.program?.key ?? "").toLowerCase(),
    );
    // Align sidebar agent labels 1:1 with the tab bar's `label(tab, lead)` rule:
    // an explicit user-given tab name (other than the program name) stays;
    // otherwise follow the agent's live telling title, else program / tab / space name.
    const base = tab?.named && tab.name
      ? tab.name
      : (program || (tab?.name && !/^\d+$/.test(tab.name) ? tab.name : null) || a.space_name || a.address);
    const name = (!tab?.named || tab.name === program) && telling ? live : base;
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
// `chat.working`, keyed by terminal address -> epoch ms). Bounded by a short
// TTL so a missed clear or app restart can never trap an idle agent in Working.
const CHAT_WORKING_TTL_MS = 20000;
function chatWorking(address, status) {
  if (status === "done" || status === "blocked") return false;
  const hints = shared("chat.working");
  const ts = hints && typeof hints === "object" ? hints[address] : null;
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return false;
  if (ts >= 1e12 && Date.now() - ts >= CHAT_WORKING_TTL_MS) return false;
  return true;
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
const externalSessionOf = agent => (typeof externalSessionKey === "function" ? externalSessionKey(agent) : (agent?.sessionId ? `${agent?.machine ?? ""}:${agent?.provider ?? "claude"}:${agent.sessionId}` : agent?.key ?? ""));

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
    this.dismissedExternal = new Set();
    this.externalMachinesKey = "";
    this.lastRefreshToken = refreshTokenOf();
    this.lastNeedsYouSig = "";
    this.needsYouCache = [];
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
    return filterExternal(this.externalAgents, terminals(), agents()).filter(a => !this.isExternalDismissed(a)).length;
  }

  isExternalDismissed(agent) {
    const id = externalSessionOf(agent);
    return Boolean(id && this.dismissedExternal.has(id));
  }

  needsYouItems() {
    return this.needsYouCache ?? [];
  }

  focusNeedsYou(item) {
    if (!item) return;
    if (item.kind === "external" && item.agent) {
      this.previewExternal(item.agent);
      return;
    }
    clearExternalSelection();
    if (item.kind === "helper") {
      run("terminal.peek", { terminal: item.terminal });
    } else if (item.pane) {
      run("pane.focus", { pane: item.pane });
    } else if (item.terminal) {
      run("agent.focus", { terminal: item.terminal });
    }
  }

  jumpNextNeedsYou() {
    const items = this.needsYouItems();
    if (!items.length) return false;
    const f = focused();
    const extKey = shared(EXTERNAL_KEY)?.key ?? null;
    const curIdx = extKey
      ? items.findIndex(item => item.kind === "external" && item.id === `ext:${extKey}`)
      : items.findIndex(item => (item.pane && item.pane === f?.pane) || (item.terminal && item.terminal === f?.terminal));
    const next = items[(curIdx + 1) % items.length];
    this.focusNeedsYou(next);
    return true;
  }

  previewExternal(agent) {
    if (typeof setShared === "function") setShared(EXTERNAL_KEY, agent);
    run("layout.select", { stack: "work-mode", child: "chat" });
  }

  stopExternal(agent, cx) {
    if (!agent?.key || this.stoppingExternal.has(agent.key)) return;
    const session = externalSessionOf(agent);
    this.stoppingExternal.add(agent.key);
    // Hide the row right away and remember the session, not just the PID: an
    // external supervisor may restart the same CLI with a new PID, which would
    // otherwise put the agent straight back in the list.
    if (session) this.dismissedExternal.add(session);
    if (shared(EXTERNAL_KEY)?.key === agent.key && typeof setShared === "function") {
      setShared(EXTERNAL_KEY, null);
    }
    this.externalAgents = this.externalAgents.filter(item => externalSessionOf(item) !== session);
    this.externalSig = JSON.stringify(this.externalAgents.map(a => [a.key, a.title, a.status, a.cwd]));
    cx.notify();
    cx.spawn(async cx => {
      let res = null;
      try {
        res = await stopExternalProc(agent);
      } catch {
        res = { ok: false };
      }
      if (!res?.ok && session) {
        // Nothing was stopped: let the agent show again instead of hiding it.
        this.dismissedExternal.delete(session);
        if (!this.externalAgents.some(a => a.key === agent.key)) {
          this.externalAgents = [...this.externalAgents, agent];
          this.externalSig = JSON.stringify(this.externalAgents.map(a => [a.key, a.title, a.status, a.cwd]));
        }
      }
      this.stoppingExternal.delete(agent.key);
      this.scanExternal(cx);
      cx.notify();
    });
  }

  externalRow(t, a, selected = false, maxPathChars = 32) {
    const machineLabel = a.machine ?? "This computer";
    const fullPath = formatAgentPath(a.cwd, a.machine);
    const pathText = formatAgentPath(a.cwd, a.machine, maxPathChars);
    const stopping = this.stoppingExternal.has(a.key);
    const word = { blocked: "等待确认", working: "运行中", idle: "空闲" }[a.status] ?? a.status;
    const tip = [
      `终端 Agent · ${word} · ${machineLabel}`,
      `PID ${a.pid} · Session ${a.sessionId.slice(0, 8)}`,
      a.cwd || fullPath,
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
            .tooltip("停止该终端 Agent（不再显示此会话）")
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

  // Permanently closes a Working, Done, or Idle agent's pane (ending its terminal, and its tab or space if sole).
  remove(agent, cx) {
    if (this.hovered === agent.address) this.hovered = null;
    const hints = shared("chat.working");
    if (hints && typeof hints === "object" && agent.address in hints && typeof setShared === "function") {
      const next = { ...hints };
      delete next[agent.address];
      setShared("chat.working", next);
    }
    if (agent.pane) run("pane.close", { pane: agent.pane });
    else run("terminal.kill", { terminal: agent.address });
    cx.notify();
  }

  row(t, a, { label, cwd }, members, now, byPriority, folded, forced, removableSection = null, status = a.status, maxPathChars = 32) {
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
    const fullPath = formatAgentPath(cwd, machine);
    const pathText = formatAgentPath(cwd, machine, maxPathChars);
    const helperStatus = members.reduce((top, kid) => urgency(kid.status) > urgency(top) ? kid.status : top, null);
    // The hover label is the compact preview: what the agent is, how long it has
    // been there, and where it lives.
    const word = { blocked: "Needs you", done: "Done", working: "Working", idle: "Idle" }[status] ?? status;
    const tip = [
      [word, duration, machineLabel].filter(Boolean).join(" · "),
      [a.space_name, title].filter(Boolean).join(" · "),
      cwd || fullPath,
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
      // Right-click: the row's menu (pin).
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
        .child(div().flex_none().text_size(11.5).text_color(t.dim).child(duration))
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

  rows(t, rail, cx = null, sidebarWidth = 268) {
    const { main, dockedIdle } = this.splitRows(t, rail, cx, sidebarWidth);
    if (!dockedIdle) return main;
    return [...main, dockedIdle.header, ...(dockedIdle.open ? dockedIdle.rows : [])];
  }

  splitRows(t, rail, cx = null, sidebarWidth = 268) {
    const maxPathChars = pathCharBudget(sidebarWidth);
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
      const own = a.status !== "working" && chatWorking(a.address, a.status) ? "working" : a.status;
      return [own, ...helpers.get(a.address).map(k => k.status === "done" ? "idle" : k.status)]
        .reduce((top, next) => urgency(next) > urgency(top) ? next : top, null);
    };
    // The row's own mark follows the same hint (a helper's work is not this row's).
    const shownStatus = a => (a.status !== "working" && chatWorking(a.address, a.status) ? "working" : a.status);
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
    const external = filterExternal(this.externalAgents, all, rawList).filter(a => !this.isExternalDismissed(a));

    const ordered = [...pinned, ...rest];
    setAgentOrder(ordered.map(({ agent }) => agent.address));

    // Unified "Needs you" queue across managed agents, unpaned helpers, and external agents.
    const needsYou = [];
    const seenNeeds = new Set();
    for (const { agent } of ordered) {
      if (agent.status === "blocked" && !seenNeeds.has(agent.address)) {
        seenNeeds.add(agent.address);
        needsYou.push({ kind: "agent", id: agent.address, terminal: agent.address, pane: agent.pane, label: agent.tab_name || agent.space_name || agent.address });
      }
      for (const kid of helpers.get(agent.address) ?? []) {
        if (kid.status === "blocked" && !seenNeeds.has(kid.terminal.address)) {
          seenNeeds.add(kid.terminal.address);
          const isManaged = listed.has(kid.terminal.address);
          needsYou.push({
            kind: isManaged ? "agent" : "helper",
            id: kid.terminal.address,
            terminal: kid.terminal.address,
            pane: isManaged ? rawList.find(x => x.address === kid.terminal.address)?.pane ?? null : null,
            label: kid.terminal.name || kid.terminal.program?.name || kid.terminal.address,
          });
        }
      }
    }
    const externalNeeds = [];
    for (const ext of external) {
      if (ext.status === "blocked") {
        const entry = { kind: "external", id: `ext:${ext.key}`, label: ext.title || "外部终端会话", agent: ext };
        needsYou.push(entry);
        externalNeeds.push(entry);
      }
    }
    this.needsYouCache = needsYou;
    const extNeedsSig = JSON.stringify(externalNeeds.map(item => item.id));
    if (this.persist && typeof setShared === "function" && extNeedsSig !== this.lastNeedsYouSig) {
      this.lastNeedsYouSig = extNeedsSig;
      setShared("attention.externalNeedsYou", externalNeeds);
    }
    // A fixed cell centered in the rail: the rail is wider where window buttons sit above it.
    if (rail) return {
      dockedIdle: null,
      main: [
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
      ],
    };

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
    const dockIdle = byPriority && idleDocked();
    let dockedIdle = null;
    const managedRows = [];
    const choices = helperChoices();
    for (const { id, label, members, state } of groups) {
      const isIdle = state === "idle";
      const open = isIdle ? this.idleOpen : !this.folded.has(id);
      const top = members.reduce((top, item) => urgency(item.state) > urgency(top) ? item.state : top, null);
      const header = h_flex().id(`agent-section-${id}`).mt(dockIdle && isIdle ? 0 : 4).h(26).px(8).gap(7).flex_none().items_center().text_size(11.5)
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
      const sectionRows = open ? members.flatMap(({ agent: a }) => {
        const kids = helpers.get(a.address);
        const forced = kids.some(k => k.status === "blocked");
        // Until the person chooses, the layout's option decides; a helper that needs you always shows.
        const folded = (choices[a.address] ?? layoutOptions().helpers === "folded") && !forced;
        const removableSection = state === "idle" || state === "done" || state === "working" ? state : null;
        const row = this.row(t, a, titles.get(a.address), kids, now, byPriority, folded, forced, removableSection, shownStatus(a), maxPathChars);
        return [row,
          ...(folded ? [] : kids.map(k => this.subRow(t, a.address, k, shown, listed, byPriority)))];
      }) : [];
      if (dockIdle && isIdle) {
        dockedIdle = { header, rows: sectionRows, open, count: members.length };
      } else {
        managedRows.push(header, ...sectionRows);
      }
    }
    if (!external.length) return { main: managedRows, dockedIdle };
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
    return {
      main: [...managedRows, extHeader, ...(this.externalOpen ? external.map(a => this.externalRow(t, a, selectedExtKey === a.key, maxPathChars)) : [])],
      dockedIdle,
    };
  }
}
