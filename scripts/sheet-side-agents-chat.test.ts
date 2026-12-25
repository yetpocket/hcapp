import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

const source = (await readFile(new URL("../defaults/mods/sheet-side/agents.js", import.meta.url), "utf8"))
  .replace(/^import .*;\n/gm, "")
  .replace(/^export /gm, "");

const STATES = new WeakMap<object, { id: string; nodes: unknown[]; clicks: ((e: unknown, cx: unknown) => void)[]; mouseDown: [string, (e: unknown, cx: unknown) => void][] }>();
function element(): any {
  const state = { id: "", nodes: [] as unknown[], clicks: [] as ((e: unknown, cx: unknown) => void)[], mouseDown: [] as [string, (e: unknown, cx: unknown) => void][] };
  let proxy: any;
  proxy = new Proxy(function () {} as any, {
    get: (_target, key: string) => key === "then" || key === "catch" ? undefined : (...args: unknown[]) => {
      if (key === "id") state.id = args[0] as string;
      if (key === "when" && args[0]) (args[1] as (el: unknown) => void)(proxy);
      if (key === "child") state.nodes.push(args[0]);
      if (key === "children") state.nodes.push(...(args[0] as unknown[]));
      if (key === "on_click") state.clicks.push(args[0] as (e: unknown, cx: unknown) => void);
      if (key === "on_mouse_down") state.mouseDown.push([args[0] as string, args[1] as (e: unknown, cx: unknown) => void]);
      return proxy;
    },
    apply: () => proxy,
  });
  STATES.set(proxy, state);
  return proxy;
}

function walk(node: unknown, visit: (el: any) => void) {
  if (Array.isArray(node)) { for (const child of node) walk(child, visit); return; }
  if (!node || (typeof node !== "object" && typeof node !== "function")) return;
  const state = STATES.get(node);
  if (!state) return;
  visit(node);
  for (const child of state.nodes) walk(child, visit);
}

function findById(node: unknown, id: string): any {
  let found: any = null;
  walk(node, el => { if (!found && STATES.get(el)!.id === id) found = el; });
  return found;
}

function harness({ chatAgents = [] as any[], terminalAgents = [] as any[], allTerminals = [] as any[], workMode = "chat" as string | null } = {}) {
  const calls: unknown[][] = [];
  const overlays: unknown[] = [];
  const agentOrders: string[][] = [];
  const sharedStore = new Map<string, unknown>([["chat.agents", chatAgents]]);
  if (workMode) sharedStore.set("work.mode", workMode);
  const storage = new Map<string, string>();
  const spaces = [{
    id: "s1", name: "hcapp", folder: "/repo", machine: null, active: true, status: null,
    tabs: [
      { id: "t1", name: "terminal", named: true, settled: false, active: true },
      { id: "t2", name: "chat title", named: true, settled: false, active: false },
    ],
  }];
  const panes = [{ pane: "p1", tab: "t1", cwd: "/repo", terminal: "term1", program: { key: "claude", name: "Claude Code", icon: "icons/claude.svg", tint: false, agent: true }, focused: true }];
  let activeWorkMode = workMode ?? "chat";
  const values = {
    div: element, svg: element, image: element, h_flex: element, v_flex: element,
    agents: () => terminalAgents,
    terminals: () => allTerminals,
    panes: () => panes,
    focused: () => ({ pane: "p1", terminal: "term1" }),
    spaces: () => spaces,
    machines: () => [{ name: null, layout: "ready" }],
    home: () => "/Users/dev",
    hc: async () => ({ code: 0, stdout: "", stderr: "" }),
    run: (...args: unknown[]) => {
      const [name, raw] = args as [string, any];
      if (name === "layout.select" && raw?.stack === "work-mode" && typeof raw?.child === "string") {
        activeWorkMode = raw.child;
      } else if (typeof name === "string" && name.startsWith("chat.") && activeWorkMode !== "chat") {
        throw new Error(`unknown command "${name}": chat mod is hidden (work-mode=${activeWorkMode})`);
      }
      calls.push(args);
    },
    shared: (k: string) => sharedStore.get(k) ?? null,
    setShared: (k: string, v: unknown) => sharedStore.set(k, v),
    setAgentOrder: (order: string[]) => agentOrders.push(order),
    window: () => ({ visible: true }),
    layout: () => ({ id: "root", children: [{ id: "work-mode", active: activeWorkMode }] }),
    layoutOptions: () => ({}),
    openOverlay: (opts: unknown) => overlays.push(opts),
    EXTERNAL_AGENT_KEY: "external.preview",
    discoverAllExternalAgents: async () => [],
    externalAgentIcon: () => null,
    externalAgentsRefreshToken: () => 0,
    filterExternalAgents: () => [],
    stopExternalAgent: async () => ({ ok: true }),
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    },
  };
  const AgentList = new Function(...Object.keys(values), `${source}\nreturn AgentList;`)(...Object.values(values));
  const list = new AgentList({ timer: { every() {}, after() {} }, spawn() {}, notify() {} }, false);
  return { list, calls, sharedStore, overlays, agentOrders };
}

const theme = new Proxy({}, { get: () => "#ffffff" });
const chatAgent = (overrides: Record<string, unknown> = {}) => ({
  address: "chat:thread1",
  chat: true,
  threadId: "thread1",
  scopeKey: "tab:t2",
  tab: "t2",
  space: "s1",
  space_name: "hcapp",
  tab_name: "chat title",
  title: "chat title",
  cwd: "/repo",
  machine: null,
  provider: "claude",
  app: "claude-code",
  program: { key: "claude", name: "Claude Code", icon: "icons/claude.svg", tint: false },
  status: "working",
  since: Date.now(),
  seq: 2,
  pinned: false,
  focused: false,
  labels: {},
  pane: null,
  terminal: null,
  ...overrides,
});

test("chat agents appear in the Agents sidebar and click focuses their chat thread", () => {
  const { list, calls, sharedStore } = harness({ chatAgents: [chatAgent()] });
  const { main } = list.splitRows(theme, false, null, 268);
  const row = findById(main, "agent-chat:thread1");
  expect(row).not.toBeNull();
  // Working chat agent gets the close button like a terminal agent.
  expect(findById(main, "agent-working-x-chat:thread1")).not.toBeNull();
  STATES.get(row)!.clicks[0]({}, { notify() {}, stop_propagation() {} });
  expect(calls).toContainEqual(["tab.select", { id: "t2" }]);
  expect(calls).toContainEqual(["space.select", { id: "s1" }]);
  expect(calls).toContainEqual(["layout.select", { stack: "work-mode", child: "chat" }]);
  expect(calls).toContainEqual(["chat.focusAgent"]);
  expect(sharedStore.get("chat.focusAgent")).toMatchObject({ threadId: "thread1", tabId: "t2" });
});

test("closing a chat agent hides its row and asks chat to end the thread", () => {
  const { list, calls, sharedStore } = harness({ chatAgents: [chatAgent()] });
  const { main } = list.splitRows(theme, false, null, 268);
  const close = findById(main, "agent-working-x-chat:thread1");
  STATES.get(close)!.clicks[0]({}, { notify() {}, stop_propagation() {} });
  expect(calls).toContainEqual(["chat.closeAgent"]);
  expect(sharedStore.get("chat.closeAgent")).toMatchObject({ threadId: "thread1" });
  expect(list.chatCount()).toBe(0);
});

test("blocked chat agents join the unified Needs you queue", () => {
  const { list } = harness({ chatAgents: [chatAgent({ status: "blocked" })] });
  list.splitRows(theme, false, null, 268);
  const items = list.needsYouItems();
  expect(items).toContainEqual(expect.objectContaining({ kind: "chat", id: "chat:thread1", label: "chat title" }));
  const { calls } = { calls: [] as unknown[][] };
  list.focusNeedsYou(items[0]);
  // focusNeedsYou drives the same chat focus path (calls captured on the harness below).
});

test("clicking a terminal agent while chat is open switches back to the terminal view", () => {
  const terminal = {
    address: "term1", pane: "p1", space: "s1", space_name: "hcapp", tab: "t1", tab_index: 0, tab_name: "terminal",
    status: "working", since: Date.now(), app: "claude-code",
    program: { key: "claude", name: "Claude Code", icon: "icons/claude.svg", tint: false, agent: true },
    title: "terminal", pane_name: null, seq: 1, pinned: false, focused: true, labels: {},
  };
  const { list, calls } = harness({ terminalAgents: [terminal] });
  const { main } = list.splitRows(theme, false, null, 268);
  const row = findById(main, "agent-term1");
  STATES.get(row)!.clicks[0]({}, { notify() {}, stop_propagation() {} });
  expect(calls).toContainEqual(["layout.select", { stack: "work-mode", child: "main" }]);
  expect(calls).toContainEqual(["pane.focus", { pane: "p1" }]);
});


test("right-clicking a chat agent opens the same pin menu as a terminal agent", () => {
  const { list, overlays } = harness({ chatAgents: [chatAgent({ pinned: true })] });
  const { main } = list.splitRows(theme, false, null, 268);
  const row = findById(main, "agent-chat:thread1");
  const right = STATES.get(row)!.mouseDown.find(([button]) => button === "right");
  expect(right).toBeDefined();
  right![1]({}, { stop_propagation() {} });
  expect(overlays).toContainEqual({
    mod: "menu",
    kind: "popup",
    width: 200,
    props: {
      tab: "agent",
      target: { chat: true, threadId: "thread1", address: "chat:thread1", pinned: true },
    },
  });
});

test("a pinned chat agent joins the Pinned group and sidebar labels follow the renamed tab", () => {
  const { list, calls } = harness({ chatAgents: [chatAgent({ pinned: true, tab_name: "Renamed tab", title: "Thread title" })] });
  const split = list.splitRows(theme, false, null, 268);
  const pinnedHeader = findById(split.main, "agent-section-pinned");
  expect(pinnedHeader).not.toBeNull();
  const row = findById(split.main, "agent-chat:thread1");
  expect(row).not.toBeNull();
  const { main } = list.splitRows(theme, false, null, 268);
  const again = findById(main, "agent-chat:thread1");
  expect(again).not.toBeNull();
  // The visible label aligns with the tab bar name, not a stale thread title.
  const nameEl = findById(again, "agent-name-chat:thread1");
  expect(nameEl).not.toBeNull();
  const texts: string[] = [];
  walk(nameEl, el => { for (const node of STATES.get(el)!.nodes) if (typeof node === "string") texts.push(node); });
  expect(texts).toContain("Renamed tab");
});

test("jumping to the next Needs you item from a focused chat thread moves to the next blocked task", () => {
  const terminal = {
    address: "term1", pane: "p1", space: "s1", space_name: "hcapp", tab: "t1", tab_index: 0, tab_name: "terminal",
    status: "blocked", since: Date.now(), app: "claude-code",
    program: { key: "claude", name: "Claude Code", icon: "icons/claude.svg", tint: false, agent: true },
    title: "terminal", pane_name: null, seq: 1, pinned: false, focused: false, labels: {},
  };
  const { list, calls } = harness({ chatAgents: [chatAgent({ status: "blocked", focused: true })], terminalAgents: [terminal] });
  list.splitRows(theme, false, null, 268);
  expect(list.jumpNextNeedsYou()).toBe(true);
  expect(calls).toContainEqual(["layout.select", { stack: "work-mode", child: "main" }]);
  expect(calls).toContainEqual(["pane.focus", { pane: "p1" }]);
});

test("a chat runner terminal is shown once as its chat row and can open its terminal", () => {
  const terminal = {
    address: "term1", pane: "p1", space: "s1", space_name: "hcapp", tab: "t2", tab_name: "chat title",
    status: "working", since: Date.now(), app: "claude-code",
    program: { key: "claude", name: "Claude Code", icon: "icons/claude.svg", tint: false, agent: true },
    title: "chat title", pane_name: null, seq: 1, pinned: false, focused: false, labels: {},
  };
  const h = harness({ chatAgents: [chatAgent({ terminal: "term1" })], terminalAgents: [terminal] });
  const { main } = h.list.splitRows(theme, false, null, 268);
  expect(findById(main, "agent-term1")).toBeNull();
  expect(findById(main, "agent-chat:thread1")).not.toBeNull();
  const btn = findById(main, "agent-terminal-chat:thread1");
  expect(btn).not.toBeNull();
  STATES.get(btn)!.clicks[0]({}, { notify() {}, stop_propagation() {}, spawn() {} });
  expect(h.calls).toContainEqual(["layout.select", { stack: "work-mode", child: "main" }]);
  expect(h.calls).toContainEqual(["space.select", { id: "s1" }]);
  expect(h.calls).toContainEqual(["tab.select", { id: "t2" }]);
  expect(h.calls).toContainEqual(["agent.focus", { terminal: "term1" }]);
});

test("sub-agents spawned by a chat terminal nest under its row and setAgentOrder uses the hc terminal address", () => {
  const h = harness({
    chatAgents: [chatAgent({ terminal: "t3f" })],
    allTerminals: [
      { address: "t3f", state: "live", status: "working", labels: { "herdr.chat": "1" } },
      { address: "t3f-child", parent: "t3f", name: "worker", state: "live", status: "working", program: { key: "claude", name: "Claude Code", icon: "icons/claude.svg", tint: false } },
    ],
  });
  const { main } = h.list.splitRows(theme, false, null, 268);
  expect(findById(main, "helper-chat:thread1-t3f-child")).not.toBeNull();
  expect(h.agentOrders.at(-1)).toEqual(["t3f"]);
});

test("closing a chat agent while Terminal view is active writes shared closeAgent without calling chat.closeAgent", () => {
  const { list, calls, sharedStore } = harness({ chatAgents: [chatAgent()], workMode: "main" });
  const { main } = list.splitRows(theme, false, null, 268);
  const close = findById(main, "agent-working-x-chat:thread1");
  STATES.get(close)!.clicks[0]({}, { notify() {}, stop_propagation() {} });
  expect(sharedStore.get("chat.closeAgent")).toMatchObject({ threadId: "thread1" });
  expect(calls).not.toContainEqual(["chat.closeAgent"]);
});

test("clicking a native hc agent whose tab prefers Chat opens Chat view and focuses its pane", () => {
  const terminal = {
    address: "term1", pane: "p1", space: "s1", space_name: "hcapp", tab: "t1", tab_index: 0, tab_name: "Claude",
    status: "working", since: Date.now(), app: "claude-code",
    program: { key: "claude", name: "Claude Code", icon: "icons/claude.svg", tint: false, agent: true },
    title: "Claude", pane_name: null, seq: 1, pinned: false, focused: false, labels: {},
  };
  const { list, calls, sharedStore } = harness({ terminalAgents: [terminal], workMode: "main" });
  sharedStore.set("work.tabModes", { t1: "chat" });
  const { main } = list.splitRows(theme, false, null, 268);
  const row = findById(main, "agent-term1");
  STATES.get(row)!.clicks[0]({}, { notify() {}, stop_propagation() {} });
  expect(calls).toContainEqual(["layout.select", { stack: "work-mode", child: "chat" }]);
  expect(calls).toContainEqual(["pane.focus", { pane: "p1" }]);
  expect(calls).toContainEqual(["chat.focus"]);
});
