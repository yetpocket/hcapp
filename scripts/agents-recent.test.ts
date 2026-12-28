import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

// The shipped agents panel's priority sections (without Recently), without a window or a core.
const source = (await readFile(new URL("../defaults/mods/sheet-side/agents.js", import.meta.url), "utf8"))
  .replace(/^import .*;\n/gm, "").replace(/^export /gm, "");

class Element {
  id = "";
  nodes: unknown[] = [];
  constructor() {
    const state = { id: "", textColor: "", fontWeight: "", nodes: [] as unknown[] };
    let proxy: Element;
    proxy = new Proxy(function () {} as any, {
      get: (_target, key: string) => key === "then" || key === "catch" ? undefined : (...args: unknown[]) => {
        if (key === "id") state.id = args[0] as string;
        if (key === "text_color") state.textColor = args[0] as string;
        if (key === "font_semibold" || key === "font_medium" || key === "font_normal") state.fontWeight = key;
        if (key === "when" && args[0]) (args[1] as (el: Element) => void)(proxy);
        if (key === "child") state.nodes.push(args[0]);
        if (key === "children") state.nodes.push(...(args[0] as unknown[]));
        if (key === "tooltip") TIPS.set(proxy, args[0] as string);
        if (key === "on_click") CLICKS.set(proxy, args[0] as (e: unknown, cx: unknown) => void);
        return proxy;
      },
      apply: () => proxy,
    });
    STATES.set(proxy, state);
    return proxy;
  }
}
const STATES = new WeakMap<object, { id: string; textColor: string; fontWeight: string; nodes: unknown[] }>();
const TIPS = new WeakMap<object, string>();
const CLICKS = new WeakMap<object, (e: unknown, cx: unknown) => void>();
const element = () => new Element();

function harness({ list = [] as any[], terminals: customTerminals = null as any[] | null, changed = {} as Record<string, { s: string; at: number }>, dismissed = {}, tabs = [{ id: "tab1", name: "Project", named: true }] as any[], paneCwds = {} as Record<string, string>, homeDir = "/Users/dev", sharedState = {} as Record<string, unknown> } = {}) {
  const storage = new Map<string, string>();
  const runs: Array<{ name: string; args: unknown }> = [];
  if (Object.keys(changed).length) storage.set("agents.changed", JSON.stringify(changed));
  if (Object.keys(dismissed).length) storage.set("recent.dismissed", JSON.stringify(dismissed));
  const values = {
    View: class {}, div: element, image: element, svg: element, h_flex: element, v_flex: element,
    agents: () => list, terminals: () => customTerminals ?? list.map((a) => ({ address: a.address, state: "live", labels: {} })),
    panes: () => list.map((a) => ({ pane: a.pane, tab: a.tab, terminal: a.address, program: a.program, title: a.title, cwd: paneCwds[a.pane] ?? "/Users/dev/codes/project" })),
    focused: () => null, spaces: () => [{ id: "s1", folder: "/Users/dev/codes/project", tabs }],
    home: () => homeDir,
    hc: async () => ({ code: 0 }), run: (name: string, args: unknown) => { runs.push({ name, args }); },
    shared: (k: string) => k in sharedState ? sharedState[k] : (k === "agents.sort" ? "priority" : null),
    setShared: (k: string, v: unknown) => { sharedState[k] = v; },
    setAgentOrder: () => {},
    filterExternalAgents: (list: any[]) => list,
    externalSessionKey: (a: any) => `${a.machine ?? ""}:${a.provider ?? "claude"}:${a.sessionId ?? ""}`,
    stopExternalAgent: async () => ({ ok: true }),
    window: () => ({ visible: true }), layoutOptions: () => ({}), layout: () => ({ id: "sidebar", size: { px: 268 } }),
    localStorage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v), removeItem: (k: string) => storage.delete(k) },
    theme: () => new Proxy({}, { get: () => "#000000" }),
  };
  const AgentList = new Function(...Object.keys(values), `${source}\nreturn AgentList;`)(...Object.values(values));
  const agents = new AgentList({ timer: { every() {} } }, true);
  agents.idleOpen = true;
  return { agents, storage, runs };
}

function idsOf(node: unknown, ids: string[] = []): string[] {
  if (Array.isArray(node)) { for (const child of node) idsOf(child, ids); return ids; }
  const state = STATES.get(node as object);
  if (!state) return ids;
  if (state.id) ids.push(state.id);
  for (const child of state.nodes) idsOf(child, ids);
  return ids;
}

function walk(node: unknown, visit: (el: object) => void): void {
  if (Array.isArray(node)) { for (const child of node) walk(child, visit); return; }
  const state = STATES.get(node as object);
  if (!state) return;
  visit(node as object);
  for (const child of state.nodes) walk(child, visit);
}

const agent = (address: string, status = "idle") => ({
  address, pane: `p-${address}`, tab: "tab1", space: "s1", space_name: "Project",
  program: { name: "Claude", key: "claude", agent: true }, title: address, status, seq: 1,
});

test("idle agents go directly under Idle with no Recently section", () => {
  const now = Date.now();
  const { agents } = harness({
    list: [agent("t1"), agent("t2")],
    changed: { t1: { s: "idle", at: now - 30 * 60 * 1000 }, t2: { s: "idle", at: now - 3 * 60 * 60 * 1000 } },
  });
  const ids = idsOf(agents.rows({}, false));
  expect(ids).not.toContain("agent-section-status-recent");
  expect(ids).toContain("agent-section-status-idle");
  expect(ids).toContain("agent-idle-x-t1");
  expect(ids).toContain("agent-idle-x-t2");
  expect(ids).not.toContain("agent-recent-x-t1");
});

test("recently finished agents on a fresh window also appear under Idle", () => {
  const now = Date.now();
  const { agents } = harness({ list: [{ ...agent("t1"), since: now - 10 * 60 * 1000 }, { ...agent("t2"), since: now - 5 * 60 * 60 * 1000 }] });
  agents.idleOpen = true;
  const ids = idsOf(agents.rows({}, false));
  expect(ids).not.toContain("agent-section-status-recent");
  expect(ids).toContain("agent-section-status-idle");
  expect(ids).toContain("agent-idle-x-t1");
  expect(ids).toContain("agent-idle-x-t2");
});

test("an agent row's hover label previews status, age, tab title, and path without task note fields", () => {
  const now = Date.now();
  const { agents } = harness({
    list: [{
      ...agent("t1", "blocked"),
      labels: { "hctui.goal": "Ignored goal", "hctui.summary": "Ignored summary" },
    }],
    changed: { t1: { s: "blocked", at: now - 3 * 60 * 1000 } },
  });
  const tips: string[] = [];
  walk(agents.rows({}, false), (el) => {
    const tip = TIPS.get(el);
    if (tip) tips.push(tip);
  });
  const tip = tips.find((t) => t.includes("Needs you · 3m"));
  expect(tip).toBeDefined();
  expect(tip).not.toContain("Goal:");
  expect(tip).not.toContain("Summary:");
  expect(tip).toContain("Project");
});

test("priority sections render in exact order Needs you, Done, Working, Idle", () => {
  const now = Date.now();
  const { agents } = harness({
    list: [
      { ...agent("t-idle", "idle"), since: now - 5 * 60 * 60 * 1000 },
      { ...agent("t-recent-1", "idle"), since: now - 5 * 60 * 1000 },
      { ...agent("t-working", "working"), since: now - 2 * 60 * 1000 },
      { ...agent("t-done", "done"), since: now - 1 * 60 * 1000 },
      { ...agent("t-blocked", "blocked"), since: now - 3 * 60 * 1000 },
      { ...agent("t-recent-2", "idle"), since: now - 20 * 60 * 1000 },
    ],
    changed: {
      "t-idle": { s: "idle", at: now - 3 * 60 * 60 * 1000 },
      "t-recent-1": { s: "idle", at: now - 5 * 60 * 1000 },
      "t-recent-2": { s: "idle", at: now - 6 * 60 * 60 * 1000 },
      "t-working": { s: "working", at: now - 2 * 60 * 1000 },
      "t-done": { s: "done", at: now - 1 * 60 * 1000 },
      "t-blocked": { s: "blocked", at: now - 3 * 60 * 1000 },
    },
  });
  const sectionIds = idsOf(agents.rows({}, false)).filter((id) => id.startsWith("agent-section-"));
  expect(sectionIds).toEqual([
    "agent-section-status-blocked",
    "agent-section-status-done",
    "agent-section-status-working",
    "agent-section-status-idle",
  ]);
});

test("agent row aligns identically with tab bar label, shows machine on the same line, and shows path below", () => {
  const now = Date.now();
  const tabs = [
    { id: "tab1", name: "Fix OAuth login", named: true },
    { id: "tab2", name: "2", named: false },
  ];
  const { agents } = harness({
    list: [
      { ...agent("t1", "working"), tab: "tab1" },
      { ...agent("devbox/t2", "working"), tab: "tab2", title: "Review gateway", labels: { "hctui.goal": "Stale goal" } },
    ],
    tabs,
    paneCwds: {
      "p-t1": "/Users/dev/codes/herdr-app",
      "p-devbox/t2": "/data00/codes/gateway",
    },
    changed: {
      t1: { s: "working", at: now - 60 * 1000 },
      "devbox/t2": { s: "working", at: now - 30 * 1000 },
    },
  });
  const textOf = (tree: unknown, id: string) => {
    let found: unknown[] | null = null;
    walk(tree, (el) => { if (STATES.get(el)!.id === id) found = STATES.get(el)!.nodes; });
    return found;
  };
  let tree = agents.rows({}, false);
  expect(textOf(tree, "agent-name-t1")).toEqual(["Fix OAuth login"]);
  expect(textOf(tree, "agent-machine-t1")).toEqual(["This computer"]);
  expect(textOf(tree, "agent-path-t1")).toEqual(["~/codes/herdr-app"]);
  expect(textOf(tree, "agent-name-devbox/t2")).toEqual(["Review gateway"]);
  expect(textOf(tree, "agent-machine-devbox/t2")).toEqual(["devbox"]);
  expect(textOf(tree, "agent-path-devbox/t2")).toEqual(["/data00/codes/gateway"]);
  expect(idsOf(tree)).not.toContain("note-t1");
  agents.hovered = "t1";
  expect(idsOf(agents.rows({}, false))).not.toContain("pin-t1");

  // Renaming the tab updates the agent row's name immediately.
  tabs[0].name = "Renamed tab";
  tree = agents.rows({}, false);
  expect(textOf(tree, "agent-name-t1")).toEqual(["Renamed tab"]);
});

test("Needs you, Working, Done, and Idle rows show an x button that permanently stops and deletes the agent", () => {
  const now = Date.now();
  const { agents, runs } = harness({
    list: [
      agent("t-blocked", "blocked"),
      agent("t-recent", "idle"),
      agent("t-idle", "idle"),
      agent("t-done", "done"),
      { ...agent("t-pinned", "idle"), pinned: true },
      agent("t-working", "working"),
    ],
    terminals: [
      { address: "t-blocked", state: "live", status: "blocked", labels: {} },
      { address: "t-blocked-kid", parent: "t-blocked", state: "live", status: "blocked", name: "sub", labels: {} },
      { address: "t-recent", state: "live", status: "idle", labels: {} },
      { address: "t-idle", state: "live", status: "idle", labels: {} },
      { address: "t-done", state: "live", status: "done", labels: {} },
      { address: "t-pinned", state: "live", status: "idle", labels: { "herdr.pinned": "1" } },
      { address: "t-working", state: "live", status: "working", labels: {} },
    ],
    changed: {
      "t-blocked": { s: "blocked", at: now - 60 * 1000 },
      "t-recent": { s: "idle", at: now - 30 * 60 * 1000 },
      "t-idle": { s: "idle", at: now - 3 * 60 * 60 * 1000 },
      "t-done": { s: "idle", at: now - 2 * 60 * 1000 },
      "t-pinned": { s: "idle", at: now - 3 * 60 * 60 * 1000 },
      "t-working": { s: "working", at: now - 5 * 60 * 1000 },
    },
  });
  const tree = agents.rows({}, false);
  const ids = idsOf(tree);
  expect(ids).toContain("agent-blocked-x-t-blocked");
  expect(ids).toContain("helper-blocked-x-t-blocked-t-blocked-kid");
  expect(ids).toContain("agent-idle-x-t-idle");
  expect(ids).toContain("agent-idle-x-t-recent");
  expect(ids).toContain("agent-done-x-t-done");
  expect(ids).toContain("agent-working-x-t-working");
  expect(ids).not.toContain("agent-blocked-x-t-pinned");
  expect(ids).not.toContain("agent-idle-x-t-pinned");
  expect(ids).not.toContain("agent-done-x-t-pinned");
  expect(ids).not.toContain("agent-working-x-t-pinned");

  let blockedBtn: object | null = null;
  walk(tree, (el) => { if (STATES.get(el)!.id === "agent-blocked-x-t-blocked") blockedBtn = el; });
  expect(blockedBtn).not.toBeNull();
  expect(TIPS.get(blockedBtn!)).toBe("Stop and delete agent");

  agents.hovered = "t-blocked";
  let stopped = false;
  let notified = false;
  CLICKS.get(blockedBtn!)!({}, { stop_propagation: () => { stopped = true; }, notify: () => { notified = true; } });
  expect(stopped).toBe(true);
  expect(notified).toBe(true);
  expect(agents.hovered).toBeNull();

  let helperBtn: object | null = null;
  walk(tree, (el) => { if (STATES.get(el)!.id === "helper-blocked-x-t-blocked-t-blocked-kid") helperBtn = el; });
  expect(helperBtn).not.toBeNull();
  expect(TIPS.get(helperBtn!)).toBe("Stop and delete agent");
  stopped = false;
  notified = false;
  CLICKS.get(helperBtn!)!({}, { stop_propagation: () => { stopped = true; }, notify: () => { notified = true; } });
  expect(stopped).toBe(true);
  expect(notified).toBe(true);

  let btn: object | null = null;
  walk(tree, (el) => { if (STATES.get(el)!.id === "agent-idle-x-t-idle") btn = el; });
  expect(btn).not.toBeNull();
  expect(TIPS.get(btn!)).toBe("Delete agent");

  agents.hovered = "t-idle";
  stopped = false;
  notified = false;
  CLICKS.get(btn!)!({}, { stop_propagation: () => { stopped = true; }, notify: () => { notified = true; } });
  expect(stopped).toBe(true);
  expect(notified).toBe(true);
  expect(agents.hovered).toBeNull();

  let doneBtn: object | null = null;
  walk(tree, (el) => { if (STATES.get(el)!.id === "agent-done-x-t-done") doneBtn = el; });
  expect(doneBtn).not.toBeNull();
  expect(TIPS.get(doneBtn!)).toBe("Delete agent");

  agents.hovered = "t-done";
  stopped = false;
  notified = false;
  CLICKS.get(doneBtn!)!({}, { stop_propagation: () => { stopped = true; }, notify: () => { notified = true; } });
  expect(stopped).toBe(true);
  expect(notified).toBe(true);
  expect(agents.hovered).toBeNull();

  let workingBtn: object | null = null;
  walk(tree, (el) => { if (STATES.get(el)!.id === "agent-working-x-t-working") workingBtn = el; });
  expect(workingBtn).not.toBeNull();
  expect(TIPS.get(workingBtn!)).toBe("Delete agent");

  agents.hovered = "t-working";
  stopped = false;
  notified = false;
  CLICKS.get(workingBtn!)!({}, { stop_propagation: () => { stopped = true; }, notify: () => { notified = true; } });
  expect(stopped).toBe(true);
  expect(notified).toBe(true);
  expect(agents.hovered).toBeNull();
  expect(runs).toEqual([
    { name: "pane.close", args: { pane: "p-t-blocked" } },
    { name: "terminal.kill", args: { terminal: "t-blocked-kid" } },
    { name: "pane.close", args: { pane: "p-t-idle" } },
    { name: "pane.close", args: { pane: "p-t-done" } },
    { name: "pane.close", args: { pane: "p-t-working" } },
  ]);
});

test("stopping an external terminal agent stops it directly without persisting hidden state", async () => {
  const { agents, storage } = harness();
  const ext = {
    key: "devbox:claude:sid-1:100", provider: "claude", machine: "devbox", pid: 100,
    sessionId: "sid-1", cwd: "/data00/codes", title: "Task", status: "idle",
  };
  agents.externalAgents = [ext];
  let tree = agents.rows({}, false);
  expect(idsOf(tree)).toContain("external-agent-devbox:claude:sid-1:100");
  let btn: object | null = null;
  walk(tree, (el) => { if (STATES.get(el)!.id === "external-stop-devbox:claude:sid-1:100") btn = el; });
  expect(btn).not.toBeNull();

  const tasks: Array<(cx: unknown) => Promise<void>> = [];
  const cx = { stop_propagation() {}, notify() {}, spawn(fn: (cx: unknown) => Promise<void>) { tasks.push(fn); } };
  CLICKS.get(btn!)!({}, cx);

  while (tasks.length) await tasks.shift()!(cx);
  expect(idsOf(agents.rows({}, false))).not.toContain("external-agent-devbox:claude:sid-1:100");
  expect(agents.externalCount()).toBe(0);
  expect(storage.has("agents.dismissedExternal")).toBe(false);
});

test("Idle remove falls back to terminal.kill when an agent has no pane", () => {
  const { agents, runs } = harness();
  let notified = false;
  agents.remove({ address: "t-orphan", pane: null }, { notify: () => { notified = true; } });
  expect(notified).toBe(true);
  expect(runs).toEqual([{ name: "terminal.kill", args: { terminal: "t-orphan" } }]);
});

test("Idle is docked at the bottom by default while active sections stay in main", () => {
  const now = Date.now();
  const list = [
    agent("t-working", "working"),
    agent("t-idle-1", "idle"),
    agent("t-idle-2", "idle"),
  ];
  const changed = {
    "t-working": { s: "working", at: now - 10_000 },
    "t-idle-1": { s: "idle", at: now - 60_000 },
    "t-idle-2": { s: "idle", at: now - 120_000 },
  };

  const { agents } = harness({ list, changed });
  const split = agents.splitRows({}, false);
  expect(split.order).toEqual(["active", "idle", "external"]);
  expect(idsOf(split.main)).toContain("agent-section-status-working");
  expect(idsOf(split.main)).not.toContain("agent-section-status-idle");
  expect(split.dockedIdle).not.toBeNull();
  expect(split.dockedIdle.count).toBe(2);
  expect(idsOf(split.dockedIdle.header)).toContain("agent-section-status-idle");
  expect(idsOf(split.dockedIdle.rows)).toContain("agent-t-idle-1");
  expect(idsOf(split.dockedIdle.rows)).toContain("agent-t-idle-2");
});

test("focusing a Done agent keeps it in Done until focus moves elsewhere", () => {
  const now = Date.now();
  const list = [
    { ...agent("t-done", "done"), focused: false, since: now - 60 * 1000 },
    { ...agent("t-other", "working"), focused: true, since: now - 30 * 1000 },
  ];
  const { agents } = harness({
    list,
    changed: {
      "t-done": { s: "idle", at: now - 60 * 1000 },
      "t-other": { s: "working", at: now - 30 * 1000 },
    },
  });

  // Initially t-done is in Done.
  let ids = idsOf(agents.rows({}, false));
  expect(ids).toContain("agent-section-status-done");
  expect(ids).not.toContain("agent-section-status-idle");
  expect(ids.indexOf("agent-t-done")).toBeGreaterThan(ids.indexOf("agent-section-status-done"));

  // User clicks t-done: core marks it seen -> status becomes idle while focused becomes true.
  list[0].status = "idle";
  list[0].focused = true;
  list[1].focused = false;
  ids = idsOf(agents.rows({}, false));
  expect(ids).toContain("agent-section-status-done");
  expect(ids).not.toContain("agent-section-status-idle");
  expect(ids).not.toContain("agent-idle-x-t-done");

  // Subsequent re-renders while still focused keep t-done in Done.
  ids = idsOf(agents.rows({}, false));
  expect(ids).toContain("agent-section-status-done");
  expect(ids).not.toContain("agent-section-status-idle");

  // Switching focus elsewhere releases t-done into Idle.
  list[0].focused = false;
  list[1].focused = true;
  ids = idsOf(agents.rows({}, false));
  expect(ids).not.toContain("agent-section-status-done");
  expect(ids).toContain("agent-section-status-idle");
  expect(ids).toContain("agent-idle-x-t-done");

  // Focusing an already-Idle agent keeps it in Idle.
  list[0].focused = true;
  list[1].focused = false;
  ids = idsOf(agents.rows({}, false));
  expect(ids).not.toContain("agent-section-status-done");
  expect(ids).toContain("agent-section-status-idle");
});

test("a Done agent held in Done moves to Working when active again, then Idle if finished while focused", () => {
  const now = Date.now();
  const list = [
    { ...agent("t-done", "done"), focused: false, since: now - 60 * 1000 },
  ];
  const { agents } = harness({
    list,
    changed: { "t-done": { s: "idle", at: now - 60 * 1000 } },
  });

  agents.rows({}, false);

  // Focused after Done -> stays in Done.
  list[0].status = "idle";
  list[0].focused = true;
  let ids = idsOf(agents.rows({}, false));
  expect(ids).toContain("agent-section-status-done");

  // User prompts the agent -> moves to Working.
  list[0].status = "working";
  ids = idsOf(agents.rows({}, false));
  expect(ids).not.toContain("agent-section-status-done");
  expect(ids).toContain("agent-section-status-working");

  // Finishes while still watched (working -> idle directly) -> goes to Idle.
  list[0].status = "idle";
  ids = idsOf(agents.rows({}, false));
  expect(ids).not.toContain("agent-section-status-done");
  expect(ids).toContain("agent-section-status-idle");
});

test("Idle section header text is highlighted by default", () => {
  const now = Date.now();
  const { agents } = harness({
    list: [agent("t-idle", "idle")],
    changed: { "t-idle": { s: "idle", at: now - 10 * 60 * 1000 } },
  });
  const theme = { foreground: "#fg", muted: "#muted", dim: "#dim", hover: "#hover", selected: "#selected" };
  const tree = agents.rows(theme, false);
  let header: object | null = null;
  walk(tree, (el) => { if (STATES.get(el)!.id === "agent-section-status-idle") header = el; });
  expect(header).not.toBeNull();
  const headerState = STATES.get(header!)!;
  expect(headerState.textColor).toBe("#fg");
  const labelNode = headerState.nodes.find((n) => n != null && STATES.get(n as object)?.nodes.includes("Idle"));
  expect(labelNode).toBeDefined();
  expect(STATES.get(labelNode as object)!.fontWeight).toBe("font_semibold");
});

test("Idle agent row text stays bright with foreground color matching Done rows", () => {
  const now = Date.now();
  const { agents } = harness({
    list: [
      { ...agent("t-done", "done"), focused: false },
      { ...agent("t-idle", "idle"), focused: false },
    ],
    changed: {
      "t-done": { s: "idle", at: now - 2 * 60 * 1000 },
      "t-idle": { s: "idle", at: now - 10 * 60 * 1000 },
    },
  });
  const theme = { foreground: "#fg", muted: "#muted", dim: "#dim", hover: "#hover", selected: "#selected", done: "#done", idle: "#idle" };
  const tree = agents.rows(theme, false);
  const colorOf = (id: string) => {
    let color = "";
    walk(tree, (el) => { if (STATES.get(el)!.id === id) color = STATES.get(el)!.textColor; });
    return color;
  };
  expect(colorOf("agent-name-t-done")).toBe("#fg");
  expect(colorOf("agent-name-t-idle")).toBe("#fg");
});

test("long agent paths truncate the middle instead of the trailing folder name", () => {
  const { agents } = harness({
    list: [
      { ...agent("devbox/t1", "working"), tab: "tb1" },
      { ...agent("devbox/t2", "working"), tab: "tb2" },
    ],
    tabs: [
      { id: "tb1", name: "RMQ", named: true },
      { id: "tb2", name: "Sign", named: true },
    ],
    paneCwds: {
      "p-devbox/t1": "/data00/codes/safe/persona/home/workspace/task-todo_c157225ce44614a2",
      "p-devbox/t2": "/data00/codes/safe/persona/home/workspace/task-todo_203e69e5caa4ab94-openapi_sign_handler",
    },
  });
  const textOf = (tree: unknown, id: string) => {
    let found = "";
    walk(tree, (el) => { if (STATES.get(el)!.id === id) found = String(STATES.get(el)!.nodes[0] ?? ""); });
    return found;
  };
  // At 360px sidebar width, head + … + full trailing workspace name stay intact.
  const wide = agents.rows({}, false, null, 360);
  const p1Wide = textOf(wide, "agent-path-devbox/t1");
  expect(p1Wide).toContain("…");
  expect(p1Wide.startsWith("/data00/")).toBe(true);
  expect(p1Wide.endsWith("/task-todo_c157225ce44614a2")).toBe(true);
  expect(p1Wide.endsWith("…")).toBe(false);

  // At default 268px width, even a very long final segment truncates its middle and preserves its ending.
  const narrow = agents.rows({}, false, null, 268);
  const p1Narrow = textOf(narrow, "agent-path-devbox/t1");
  expect(p1Narrow).toBe("/…/task-todo_c157225ce44614a2");
  const p2Narrow = textOf(narrow, "agent-path-devbox/t2");
  expect(p2Narrow).toContain("…");
  expect(p2Narrow.endsWith("openapi_sign_handler".slice(-10))).toBe(true);
  expect(p2Narrow.endsWith("…")).toBe(false);
});

test("Active, Idle, and external terminal agent sections default to bottom docking and obey custom agents.sectionOrder", () => {
  const now = Date.now();
  const list = [
    agent("t-working", "working"),
    agent("t-idle", "idle"),
  ];
  const changed = {
    "t-working": { s: "working", at: now - 10_000 },
    "t-idle": { s: "idle", at: now - 60_000 },
  };
  const ext = {
    key: "devbox:claude:s1:100",
    provider: "claude",
    machine: "devbox",
    pid: 100,
    sessionId: "s1",
    cwd: "/data00/codes/app",
    title: "External task",
    status: "idle",
  };

  // Default order: Active -> Idle -> 终端 Agent, each in its own section.
  const plain = harness({ list, changed });
  plain.agents.externalAgents = [ext];
  const def = plain.agents.splitRows({}, false);
  expect(def.order).toEqual(["active", "idle", "external"]);
  expect(idsOf(def.main)).toContain("agent-section-status-working");
  expect(idsOf(def.main)).not.toContain("agent-section-external");
  expect(def.dockedIdle).not.toBeNull();
  expect(def.dockedExternal).not.toBeNull();
  expect(idsOf(def.dockedExternal.header)).toContain("agent-section-external");
  expect(idsOf(def.dockedExternal.rows)).toContain("external-agent-devbox:claude:s1:100");
  const defFlat = idsOf(plain.agents.rows({}, false));
  expect(defFlat.indexOf("agent-section-status-working")).toBeLessThan(defFlat.indexOf("agent-section-status-idle"));
  expect(defFlat.indexOf("agent-section-status-idle")).toBeLessThan(defFlat.indexOf("agent-section-external"));

  // Custom order via shared("agents.sectionOrder"): 终端 Agent -> Active -> Idle.
  const custom = harness({ list, changed, sharedState: { "agents.sectionOrder": ["external", "active", "idle"] } });
  custom.agents.externalAgents = [ext];
  const reordered = custom.agents.splitRows({}, false);
  expect(reordered.order).toEqual(["external", "active", "idle"]);
  const customFlat = idsOf(custom.agents.rows({}, false));
  expect(customFlat.indexOf("agent-section-external")).toBeLessThan(customFlat.indexOf("agent-section-status-working"));
  expect(customFlat.indexOf("agent-section-status-working")).toBeLessThan(customFlat.indexOf("agent-section-status-idle"));
});

test("newly created empty agent starts in Done first instead of Idle, then moves to Idle when focus leaves", () => {
  const now = Date.now();
  const list = [
    { ...agent("t-existing", "idle"), focused: true, since: now - 10 * 60 * 1000 },
  ];
  const { agents } = harness({
    list,
    changed: { "t-existing": { s: "idle", at: now - 10 * 60 * 1000 } },
  });

  // Startup snapshot: pre-existing focused idle agent stays in Idle, NOT Done.
  let ids = idsOf(agents.rows({}, false));
  expect(ids).toContain("agent-section-status-idle");
  expect(ids).not.toContain("agent-section-status-done");

  // User creates a brand-new Agent with no prompt -> appears focused & idle -> lands in Done first!
  list[0].focused = false;
  list.push({ ...agent("t-new", "idle"), focused: true, since: now });
  ids = idsOf(agents.rows({}, false));
  expect(ids).toContain("agent-section-status-done");
  expect(ids).toContain("agent-done-x-t-new");
  expect(ids).not.toContain("agent-idle-x-t-new");

  // Switching focus away from t-new releases it to Idle.
  list[0].focused = true;
  list[1].focused = false;
  ids = idsOf(agents.rows({}, false));
  expect(ids).not.toContain("agent-section-status-done");
  expect(ids).toContain("agent-idle-x-t-new");
});

test("very first empty agent launched via New Agent starts in Done even after brief boot working state", () => {
  const now = Date.now();
  const sharedState: Record<string, unknown> = {
    "agents.freshLaunch": { known: [], empty: true, at: now },
  };
  const list: any[] = [];
  const { agents } = harness({ list, sharedState });

  // Empty app initially.
  expect(idsOf(agents.rows({}, false))).toEqual([]);

  // New empty agent briefly reports working while CLI boots, then becomes idle while focused.
  list.push({ ...agent("t-first", "working"), focused: true, since: now });
  let ids = idsOf(agents.rows({}, false));
  expect(ids).toContain("agent-section-status-working");
  expect(sharedState["agents.freshLaunch"]).toBeNull();

  list[0].status = "idle";
  ids = idsOf(agents.rows({}, false));
  expect(ids).toContain("agent-section-status-done");
  expect(ids).toContain("agent-done-x-t-first");
  expect(ids).not.toContain("agent-section-status-idle");
});





