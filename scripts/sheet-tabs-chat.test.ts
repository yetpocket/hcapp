import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

const source = (await readFile(new URL("../defaults/mods/sheet-tabs/main.js", import.meta.url), "utf8"))
  .replace(/^import .*;\n/gm, "").replace(/^export default /gm, "").replace(/^export /gm, "");

type ElState = { id: string; nodes: unknown[]; calls: Record<string, unknown[]>; clicks: ((e: unknown, cx: unknown) => void)[]; mouseDown: [string, (e: unknown, cx: unknown) => void][]; mouseUp: [string, (e: unknown, cx: unknown) => void][] };
const STATES = new WeakMap<object, ElState>();
function element(): any {
  const state: ElState = { id: "", nodes: [], calls: {}, clicks: [], mouseDown: [], mouseUp: [] };
  let proxy: any;
  proxy = new Proxy(function () {} as any, {
    get: (_target, key: string) => key === "then" || key === "catch" ? undefined : (...args: unknown[]) => {
      if (key === "id") state.id = args[0] as string;
      if (key === "when" && args[0]) (args[1] as (el: unknown) => void)(proxy);
      if (key === "child") state.nodes.push(args[0]);
      if (key === "children") state.nodes.push(...(args[0] as unknown[]));
      if (key === "on_click") state.clicks.push(args[0] as (e: unknown, cx: unknown) => void);
      if (key === "on_mouse_down") state.mouseDown.push([args[0] as string, args[1] as (e: unknown, cx: unknown) => void]);
      if (key === "on_mouse_up") state.mouseUp.push([args[0] as string, args[1] as (e: unknown, cx: unknown) => void]);
      (state.calls[key] ??= []).push(args[0]);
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
function textOf(node: unknown): string {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(textOf).join(" ");
  const state = STATES.get(node as object);
  if (!state) return "";
  return state.nodes.map(textOf).join(" ");
}

function harness(options: { activeMode?: string; spaces?: any[]; terminalAgents?: any[]; chatAgents?: any[]; panes?: any[] } = {}) {
  const spaces = options.spaces ?? [{
    id: "s1", name: "hcapp", folder: "/repo", machine: null, active: true,
    tabs: [
      { id: "t1", name: "terminal", named: true, settled: false, active: false },
      { id: "t2", name: "Fix auth", named: true, settled: false, active: true },
    ],
  }];
  const layout = {
    id: "root",
    children: [
      { id: "sidebar", type: "block", size: { px: 268 }, hidden: false },
      { id: "work-mode", type: "stack", active: options.activeMode ?? "main" },
    ],
  };
  const sharedStore = new Map<string, unknown>();
  if (options.chatAgents) sharedStore.set("chat.agents", options.chatAgents);
  const calls: unknown[][] = [];
  const overlays: unknown[] = [];
  const storage = new Map<string, string>();
  const tagged = (name: string) => (...args: unknown[]) => { const el = element(); STATES.get(el)!.calls[`ctor:${name}`] = args; return el; };
  const values: Record<string, any> = {
    View: class {},
    div: tagged("div"), svg: tagged("svg"), image: tagged("image"), h_flex: tagged("h_flex"), v_flex: tagged("v_flex"),
    Button: { new: () => element() },
    Scrollbar: { horizontal: () => element(), vertical: () => element(), new: () => element() },
    ScrollHandle: { new: () => ({ scroll_to_item() {} }) },
    spaces: () => spaces,
    panes: () => options.panes ?? [],
    agents: () => options.terminalAgents ?? [],
    terminals: () => [],
    focused: () => ({ pane: "p1", terminal: "term1" }),
    checking: () => false,
    run: (...args: unknown[]) => {
      const [name, raw] = args as [string, any];
      if (name === "layout.select" && raw?.stack === "work-mode" && typeof raw?.child === "string") {
        layout.children[1].active = raw.child;
      } else if (typeof name === "string" && name.startsWith("chat.") && layout.children[1].active !== "chat") {
        throw new Error(`unknown command "${name}": chat mod is hidden (work-mode=${layout.children[1].active})`);
      }
      calls.push(args);
    },
    openOverlay: (o: unknown) => overlays.push(o),
    theme: () => new Proxy({}, { get: () => "#808080" }),
    window: () => ({ platform: "macos", titlebar: "none", buttons: true, maximized: false, fullscreen: false }),
    shared: (k: string) => sharedStore.has(k) ? sharedStore.get(k) : null,
    setShared: (k: string, v: unknown) => { sharedStore.set(k, v); },
    layout: () => layout,
    settings: () => ({ zoom: 1 }),
    nextCommand: () => new Promise(() => {}),
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, v); },
    },
    SIDEBAR: { id: "sidebar" },
    DEFAULT_SIDEBAR_WIDTH: 268,
    expanded: () => true,
    findNode: (node: any, id: string): any => {
      if (!node || typeof node !== "object") return null;
      if (node.id === id) return node;
      for (const child of node.children ?? []) {
        const hit = values.findNode(child, id);
        if (hit) return hit;
      }
      return null;
    },
    railWidth: () => 44,
    sidebarMode: () => "full",
    sidebarWidthKey: () => "sidebar.width",
    resizeSidebar() {}, rememberWidth() {}, toggleSidebar() {}, hideSidebar() {}, showSidebar() {},
  };
  const Tabs = new Function(...Object.keys(values), `${source}\nreturn Tabs;`)(...Object.values(values));
  const view = new Tabs();
  const tasks: Promise<unknown>[] = [];
  const cx: any = {
    notify() {}, stop_propagation() {},
    spawn(fn: (cx: unknown) => unknown) { const r = fn(cx); if (r && typeof (r as any).then === "function") tasks.push(r as any); },
    timer: { after() {} },
  };
  view.init({}, cx);
  return { view, cx, calls, overlays, sharedStore, spaces, layout, storage };
}

const chatAgent = (overrides: Record<string, unknown> = {}) => ({
  address: "chat:thread1",
  chat: true,
  threadId: "thread1",
  scopeKey: "tab:t2",
  tab: "t2",
  space: "s1",
  space_name: "hcapp",
  tab_name: "Fix auth",
  title: "Fix auth",
  cwd: "/repo",
  provider: "claude",
  app: "claude-code",
  program: { key: "claude", name: "Claude Code", icon: "icons/claude.svg", tint: false },
  status: "working",
  seq: 2,
  pinned: false,
  focused: false,
  pane: null,
  terminal: null,
  ...overrides,
});

function click(view: any, cx: any, root: any, id: string) {
  const el = findById(root, id);
  expect(el, id).not.toBeNull();
  const state = STATES.get(el)!;
  const down = state.mouseDown.find(([b]) => b === "left");
  down?.[1]({ click_count: 1 }, cx);
  const up = state.mouseUp.find(([b]) => b === "left");
  up?.[1]({}, cx);
}

test("clicking a chat tab switches to Chat and clicking a terminal tab switches back", () => {
  const h = harness({ chatAgents: [chatAgent()] });
  let tree = h.view.render(h.cx);
  click(h.view, h.cx, tree, "tab-t2");
  expect(h.calls).toContainEqual(["tab.select", { id: "t2" }]);
  expect(h.calls).toContainEqual(["layout.select", { stack: "work-mode", child: "chat" }]);
  expect(h.calls).toContainEqual(["chat.focus"]);
  expect(h.sharedStore.get("work.mode")).toBe("chat");

  h.calls.length = 0;
  h.layout.children[1].active = "chat";
  tree = h.view.render(h.cx);
  click(h.view, h.cx, tree, "tab-t1");
  expect(h.calls).toContainEqual(["tab.select", { id: "t1" }]);
  expect(h.calls).toContainEqual(["layout.select", { stack: "work-mode", child: "main" }]);
  expect(h.sharedStore.get("work.mode")).toBe("main");
});

test("the tab bar's Chat/Terminal toggle switches a chat tab between its chat and terminal views", () => {
  const h = harness({ chatAgents: [chatAgent()] });
  let tree = h.view.render(h.cx);
  const toggle = findById(tree, "work-mode-toggle");
  expect(toggle).not.toBeNull();
  const terminalSeg = findById(tree, "mode-main");
  expect(terminalSeg).not.toBeNull();
  STATES.get(terminalSeg)!.clicks[0]({}, h.cx);
  expect(h.calls).toContainEqual(["layout.select", { stack: "work-mode", child: "main" }]);
  expect(h.sharedStore.get("work.mode")).toBe("main");

  h.calls.length = 0;
  h.layout.children[1].active = "main";
  tree = h.view.render(h.cx);
  const chatSeg = findById(tree, "mode-chat");
  STATES.get(chatSeg)!.clicks[0]({}, h.cx);
  expect(h.calls).toContainEqual(["layout.select", { stack: "work-mode", child: "chat" }]);
  expect(h.calls).toContainEqual(["chat.focus"]);
  expect(h.sharedStore.get("work.mode")).toBe("chat");
});

test("chat tab shows the provider icon, tab title and live thread status", () => {
  for (const status of ["working", "blocked", "done", "idle"]) {
    const h = harness({ chatAgents: [chatAgent({ status })] });
    const tree = h.view.render(h.cx);
    const tab = findById(tree, "tab-t2");
    expect(tab).not.toBeNull();
    expect(textOf(tab)).toContain("Fix auth");
    // Provider icon is drawn from the chat agent when the tab has no panes.
    let iconNode: any = null;
    walk(tab, el => { if (!iconNode && STATES.get(el)!.calls?.["ctor:image"]?.[0] === "icons/claude.svg") iconNode = el; });
    expect(iconNode, `provider icon for ${status}`).toBeDefined();
    let spinner: any = null;
    walk(tab, el => { if (!spinner && STATES.get(el)!.calls?.["ctor:svg"]?.[0] === "mods/workspace-chrome/spinner.svg") spinner = el; });
    expect(Boolean(spinner)).toBe(status === "working");
  }
});

test("Needs you jump moves between blocked chat and terminal agents and switches work modes", () => {
  const terminal = {
    address: "term1", pane: "p1", space: "s1", space_name: "hcapp", tab: "t1", tab_name: "terminal",
    status: "blocked", since: Date.now(), app: "claude-code",
    program: { key: "claude", name: "Claude Code", icon: "icons/claude.svg", tint: false, agent: true },
    title: "terminal", pane_name: null, seq: 1, pinned: false, focused: false, labels: {},
  };
  const chatAgents = [chatAgent({ status: "blocked" })];
  const h = harness({
    activeMode: "main",
    chatAgents,
    terminalAgents: [terminal],
  });
  h.view.jumpNextNeedsYou();
  expect(h.calls).toContainEqual(["layout.select", { stack: "work-mode", child: "chat" }]);
  expect(h.calls).toContainEqual(["chat.focusAgent"]);
  expect(h.sharedStore.get("chat.focusAgent")).toMatchObject({ threadId: "thread1", tabId: "t2" });
  expect(h.sharedStore.get("work.mode")).toBe("chat");

  h.calls.length = 0;
  chatAgents[0].focused = true;
  h.sharedStore.set("work.mode", "chat");
  h.view.jumpNextNeedsYou();
  expect(h.calls).toContainEqual(["layout.select", { stack: "work-mode", child: "main" }]);
  expect(h.calls).toContainEqual(["pane.focus", { pane: "p1" }]);
  expect(h.sharedStore.get("work.mode")).toBe("main");
});

test("keyboard tab switching automatically aligns work-mode with chat vs terminal tabs", () => {
  const h = harness({ activeMode: "chat", chatAgents: [chatAgent()] });
  h.view.render(h.cx);
  h.calls.length = 0;

  // Switch active tab from chat tab t2 to terminal tab t1 (e.g. via Cmd+1 / tab.prev).
  h.spaces[0].tabs[0].active = true;
  h.spaces[0].tabs[1].active = false;
  h.view.render(h.cx);
  expect(h.calls).toContainEqual(["layout.select", { stack: "work-mode", child: "main" }]);
  expect(h.sharedStore.get("work.mode")).toBe("main");

  // Switch back to chat tab t2.
  h.calls.length = 0;
  h.layout.children[1].active = "main";
  h.spaces[0].tabs[0].active = false;
  h.spaces[0].tabs[1].active = true;
  h.view.render(h.cx);
  expect(h.calls).toContainEqual(["layout.select", { stack: "work-mode", child: "chat" }]);
  expect(h.sharedStore.get("work.mode")).toBe("chat");
});

test("a chat tab with a live runner pane keeps the provider icon and thread title instead of python/herdr chat", () => {
  const h = harness({
    spaces: [{
      id: "s1", name: "hcapp", folder: "/repo", machine: null, active: true,
      tabs: [{ id: "t2", name: "2", named: false, settled: false, active: true }],
    }],
    panes: [{
      pane: "p2", tab: "t2", terminal: "t3f", title: "herdr chat hcapp",
      program: { key: "python", name: "Python", icon: "icons/python.svg", tint: true, agent: false },
    }],
    chatAgents: [chatAgent({ title: "Fix auth", terminal: "t3f" })],
  });
  const tree = h.view.render(h.cx);
  const tab = findById(tree, "tab-t2");
  expect(textOf(tab)).toContain("Fix auth");
  expect(textOf(tab)).not.toContain("herdr chat");
  let claudeIcon: any = null;
  walk(tab, el => { if (!claudeIcon && STATES.get(el)!.calls?.["ctor:image"]?.[0] === "icons/claude.svg") claudeIcon = el; });
  expect(claudeIcon).toBeDefined();
});

test("sheet-tabs.focus_chat_agent selects chat in work-mode before dispatching chat.focus", () => {
  const h = harness({ activeMode: "main", chatAgents: [chatAgent()] });
  h.view.handleCommand("focus_chat_agent", h.cx);
  expect(h.calls).toEqual([
    ["layout.select", { stack: "work-mode", child: "chat" }],
    ["chat.focus"],
  ]);
  expect(h.sharedStore.get("work.mode")).toBe("chat");
});

test("sheet-tabs remembers per-tab Chat/Terminal preference and binds chat.preferNextTab on new tabs", () => {
  const h = harness({ activeMode: "main" });
  h.view.render(h.cx);
  h.calls.length = 0;

  // Launching a new Chat tab sets chat.preferNextTab; when t3 becomes active, sheet-tabs remembers t3 as chat.
  h.sharedStore.set("chat.preferNextTab", { spaceId: "s1", machine: null, at: Date.now() });
  h.spaces[0].tabs.push({ id: "t3", name: "Claude Code", named: false, settled: false, active: true });
  h.spaces[0].tabs[1].active = false;
  h.view.render(h.cx);
  expect((h.sharedStore.get("work.tabModes") as Record<string, string>)["t3"]).toBe("chat");
  expect(h.sharedStore.get("chat.preferNextTab")).toBeNull();
  expect(h.calls).toContainEqual(["layout.select", { stack: "work-mode", child: "chat" }]);

  // Switching to terminal tab t1 returns to main; switching back to t3 returns to chat.
  h.calls.length = 0;
  h.layout.children[1].active = "chat";
  h.spaces[0].tabs[0].active = true;
  h.spaces[0].tabs[2].active = false;
  h.view.render(h.cx);
  expect(h.calls).toContainEqual(["layout.select", { stack: "work-mode", child: "main" }]);

  h.calls.length = 0;
  h.layout.children[1].active = "main";
  h.spaces[0].tabs[0].active = false;
  h.spaces[0].tabs[2].active = true;
  h.view.render(h.cx);
  expect(h.calls).toContainEqual(["layout.select", { stack: "work-mode", child: "chat" }]);
});
