import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

// The shipped sidebar's space rows and the busy tabs nested under them, without
// a window or a core.
const source = (await readFile(new URL("../defaults/mods/sheet-side/spaces.js", import.meta.url), "utf8"))
  .replace(/^import .*;\n/gm, "")
  .replace(/^export /gm, "");

// One element per expression, like the real builder: a call or a style method
// returns this element; `.when` runs its body against it, and `.child`/
// `.children` keep what was added so a tree can be walked.
const STATES = new WeakMap<object, { id: string; ml: number; nodes: unknown[]; clicks: (() => void)[]; presses: [string, () => void][]; mouseUps: ((e: unknown, cx: unknown) => void)[] }>();
function element(): any {
  const state = { id: "", ml: 0, nodes: [] as unknown[], clicks: [] as (() => void)[], presses: [] as [string, () => void][], mouseUps: [] as ((e: unknown, cx: unknown) => void)[] };
  let proxy: any;
  proxy = new Proxy(function () {} as any, {
    get: (_target, key: string) => key === "then" || key === "catch" ? undefined : (...args: unknown[]) => {
      if (key === "id") state.id = args[0] as string;
      if (key === "ml") state.ml = args[0] as number;
      if (key === "when" && args[0]) (args[1] as (el: unknown) => void)(proxy);
      if (key === "child") state.nodes.push(args[0]);
      if (key === "children") state.nodes.push(...(args[0] as unknown[]));
      if (key === "on_click") state.clicks.push(args[0] as () => void);
      if (key === "on_mouse_up") state.clicks.push(() => (args[1] as (e: unknown, cx: unknown) => void)({}, { notify() {} }));
      if (key === "on_mouse_down") state.presses.push([args[0] as string, args[1] as () => void]);
      if (key === "on_mouse_up") state.mouseUps.push(args[1] as (e: unknown, cx: unknown) => void);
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

function harness({ spaces = [], panes = [], agents = [], machines = [{ name: null, layout: "ready" }] as any[], options = {} as Record<string, unknown>, homeDir = "/Users/dev", settingsValue = {} as Record<string, unknown>, initialShared = {} as Record<string, unknown> } = {}) {
  const calls: unknown[][] = [];
  const overlays: unknown[] = [];
  const storage = new Map<string, string>();
  const sharedStore = new Map<string, unknown>(Object.entries(initialShared));
  const values = {
    View: class {}, div: element, svg: element, image: element, v_flex: element, h_flex: element,
    spaces: () => spaces, machines: () => machines, panes: () => panes,
    agents: () => agents, home: () => homeDir, run: (...args: unknown[]) => calls.push(args),
    openOverlay: (opts: unknown) => overlays.push(opts), exec: async () => ({ code: 1, stdout: "", stderr: "" }), hc: async () => ({ code: 1, stdout: "", stderr: "" }),
    settings: () => settingsValue,
    shared: (k: string) => sharedStore.has(k) ? sharedStore.get(k) : null,
    setShared: (k: string, v: unknown) => { sharedStore.set(k, v); }, watchFolder: () => Promise.resolve([]),
    window: () => ({ visible: true, platform: "linux" }), checking: () => false, layoutOptions: () => options,
    localStorage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v) },
    ScrollHandle: { new: () => ({}) },
  };
  const SpaceList = new Function(...Object.keys(values), `${source}\nreturn SpaceList;`)(...Object.values(values));
  const list = new SpaceList({ timer: { every() {}, after() {} }, spawn() {}, notify() {} }, true);
  list.refreshMachines = () => {};
  return { list, calls, overlays, storage, sharedStore };
}

const space = (id: string, tabs: unknown[]) => ({ id, name: id, folder: "/" + id, machine: null, active: false, status: null, tabs });

test("busy tabs include only working agents in tab order, excluding non-agent commands", () => {
  const { list } = harness();
  const s = space("s1", [
    { id: "t1", name: "build", named: true, settled: false },
    { id: "t2", name: "2", named: false, settled: false },
    { id: "t3", name: "tests", named: true, settled: false },
    { id: "t4", name: "put away", named: true, settled: true },
  ]);
  const panes = [
    { pane: "p1", tab: "t1", status: "working", running: null, program: { name: "Claude" } },
    { pane: "p2", tab: "t2", status: null, running: "cargo test --lib", program: { name: "cargo" } },
    { pane: "p3", tab: "t3", status: null, running: null, program: { name: "zsh" } },
    { pane: "p4", tab: "t4", status: "working", running: null, program: { name: "Claude" } },
  ];
  const agents = [
    { address: "a1", pane: "p1", space: "s1", tab: "t1", status: "working", program: { name: "Claude" } },
    { address: "a4", pane: "p4", space: "s1", tab: "t4", status: "working", program: { name: "Claude" } },
  ];
  const rows = list.busyTabs(s, panes, agents);
  // Only unsettled working-agent tabs are shown; non-agent commands stay in the top tab bar.
  expect(rows.map((r: any) => [r.id, r.name, r.agent])).toEqual([
    ["t1", "build", true],
  ]);
});

test("a busy agent's tab row aligns with the tab bar label (live title, else program name)", () => {
  const { list } = harness();
  const s = space("s1", [{ id: "t1", name: "2", named: false, settled: false }]);
  const rows = list.busyTabs(s, [{ pane: "p1", tab: "t1", status: "working", running: null, title: "Fix OAuth retry", program: { key: "claude", name: "Claude" } }],
    [{ address: "a1", pane: "p1", space: "s1", tab: "t1", status: "working", title: "Fix OAuth retry", program: { key: "claude", name: "Claude" } }]);
  expect(rows.map((r: any) => r.name)).toEqual(["Fix OAuth retry"]);
});

test("clicking a space with busy tabs folds them, and the chevron folds too", () => {
  const s = space("s1", [{ id: "t1", name: "build", named: true, settled: false }]);
  const { list, storage, calls } = harness({ spaces: [s], panes: [{ pane: "p1", tab: "t1", status: "working", running: null }], agents: [{ address: "a1", space: "s1", tab: "t1", status: "working" }] });
  list.folded = new Set();
  list.shown = new Set(["s1"]);
  list.ordered = () => [{ w: s, i: 0, g: null, tree: false }];
  list.shown = new Set(["s1"]);
  let spaceRow: any;
  walk(list.grouped({}, false, [s], [{ name: null, layout: "ready" }], { s1: "ansi6" }), (el) => { if (STATES.get(el)!.id === "space-s1") spaceRow = el; });
  expect(spaceRow).toBeDefined();
  // The press picks the space up; the release on the same row opens it and folds
  // its tabs (a drag elsewhere would move it instead).
  const state = STATES.get(spaceRow)!;
  state.presses.find(([button]) => button === "left")![1]();
  const up = state.mouseUps[0];
  up({}, { notify() {} });
  expect(calls).toContainEqual(["space.select", { id: "s1" }]);
  expect(list.tabsFolded("s1")).toBe(true);
  expect(JSON.parse(storage.get("spaces.folded") ?? "{}")).toEqual({ s1: true });
  // Folded, the tab row is gone; the chevron shows the count.
  let tabRow: any;
  walk(list.grouped({}, false, [s], [{ name: null, layout: "ready" }], { s1: "ansi6" }), (el) => { if (STATES.get(el)!.id === "space-tab-t1") tabRow = el; });
  expect(tabRow).toBeUndefined();
  list.toggleTabs("s1");
  expect(list.tabsFolded("s1")).toBe(false);
  tabRow = undefined;
  walk(list.grouped({}, false, [s], [{ name: null, layout: "ready" }], { s1: "ansi6" }), (el) => { if (STATES.get(el)!.id === "space-tab-t1") tabRow = el; });
  expect(tabRow).toBeDefined();
});

test("the layout option folds busy tabs until the person chooses for one space", () => {
  const s = space("s1", [{ id: "t1", name: "build", named: true, settled: false }]);
  const folded = harness({ spaces: [s], panes: [], agents: [{ address: "a1", space: "s1", tab: "t1", status: "working" }], options: { working_tabs: "folded" } });
  const shown = harness({ spaces: [s], panes: [], agents: [{ address: "a1", space: "s1", tab: "t1", status: "working" }] });
  for (const h of [folded, shown]) {
    h.list.folded = new Set();
    h.list.ordered = () => [{ w: s, i: 0, g: null, tree: false }];
  }
  const hasTab = (h: any) => {
    let found = false;
    walk(h.list.grouped({}, false, [s], [{ name: null, layout: "ready" }], { s1: "ansi6" }), (el) => { if (STATES.get(el)!.id === "space-tab-t1") found = true; });
    return found;
  };
  expect(hasTab(folded)).toBe(false);
  expect(hasTab(shown)).toBe(true);
  // One space's own choice wins over the option.
  folded.list.toggleTabs("s1");
  expect(hasTab(folded)).toBe(true);
});

test("space rows and nested busy tabs show their formatted paths", () => {
  const s = { id: "s1", name: "herdr-app", folder: "/Users/dev/codes/herdr-app", machine: null, active: true, status: null, tabs: [{ id: "t1", name: "build", named: true, settled: false }] };
  const { list } = harness({
    spaces: [s],
    panes: [{ pane: "p1", tab: "t1", cwd: "/Users/dev/codes/herdr-app/crates/core", status: "working", running: null }],
    agents: [{ address: "a1", pane: "p1", space: "s1", tab: "t1", status: "working", program: { name: "Claude" } }],
    homeDir: "/Users/dev",
  });
  list.folded = new Set();
  list.ordered = () => [{ w: s, i: 0, g: null, tree: false }];
  const tree = list.grouped({}, false, [s], [{ name: null, layout: "ready" }], { s1: "ansi6" });
  const textOf = (id: string) => {
    let found: any;
    walk(tree, (el) => { if (STATES.get(el)!.id === id) found = el; });
    return found ? STATES.get(found)!.nodes : null;
  };
  expect(textOf("space-path-s1")).toEqual(["~/codes/herdr-app/crates/core"]);
  expect(textOf("space-tab-path-t1")).toEqual(["~/codes/herdr-app/crates/core"]);
});

test("machine headers open the new-space path picker dialog for that machine", () => {
  const local = { id: "s1", name: "local-app", folder: "/Users/dev/app", machine: null, active: true, status: null, tabs: [] };
  const remote = { id: "devbox/s2", name: "api", folder: "/home/tiger/api", machine: "devbox", active: false, status: null, tabs: [] };
  const { list, overlays } = harness({
    spaces: [local, remote],
    machines: [{ name: null, layout: "ready" }, { name: "devbox", layout: "ready" }],
  });
  list.machines = [{ name: "devbox", state: "connected" }];
  list.remoteHomes = { devbox: "/home/tiger" };
  list.folded = new Set();
  list.ordered = () => [
    { w: local, i: 0, g: null, tree: false },
    { w: remote, i: 1, g: null, tree: false },
  ];
  const tree = list.grouped({}, false, [local, remote], [{ name: null, layout: "ready" }, { name: "devbox", layout: "ready" }], { s1: "ansi6", "devbox/s2": "ansi4" });
  let devboxAdd: any;
  let remotePath: any;
  walk(tree, (el) => {
    const id = STATES.get(el)!.id;
    if (id === "machine-add-devbox") devboxAdd = el;
    if (id === "space-path-devbox/s2") remotePath = el;
  });
  expect(devboxAdd).toBeDefined();
  expect(STATES.get(remotePath)!.nodes).toEqual(["~/api"]);
  STATES.get(devboxAdd)!.clicks[0]({}, { stop_propagation() {} });
  expect(overlays).toContainEqual({
    mod: "sheet-side",
    kind: "dialog",
    width: 520,
    height: 480,
    props: { dialog: "new-space", machine: "devbox" },
  });
});

test("working agent tab under a worktree space indents further than under a top-level space", () => {
  const main = { id: "s1", name: "hcapp", folder: "/Users/dev/codes/hcapp", machine: null, active: true, status: null, tabs: [{ id: "t1", name: "main-agent", named: true, settled: false }] };
  const wt = { id: "s2", name: "feat-update", folder: "/Users/dev/.herdr/worktrees/hcapp/feat-update", machine: null, active: false, status: null, tabs: [{ id: "t2", name: "wt-agent", named: true, settled: false }] };
  const { list } = harness({
    spaces: [main, wt],
    panes: [
      { pane: "p1", tab: "t1", cwd: main.folder, status: "working", running: null },
      { pane: "p2", tab: "t2", cwd: wt.folder, status: "working", running: null },
    ],
    agents: [
      { address: "a1", pane: "p1", space: "s1", tab: "t1", status: "working", program: { name: "Claude" } },
      { address: "a2", pane: "p2", space: "s2", tab: "t2", status: "working", program: { name: "Claude" } },
    ],
    machines: [{ name: null, layout: "ready" }, { name: "devbox", layout: "ready" }],
  });
  list.machines = [{ name: "devbox", state: "connected" }];
  list.folded = new Set();
  list.ordered = () => [
    { w: main, i: 0, g: null, tree: false },
    { w: wt, i: 1, g: null, tree: true },
  ];
  const tree = list.grouped({}, false, [main, wt], [{ name: null, layout: "ready" }, { name: "devbox", layout: "ready" }], { s1: "ansi6", s2: "ansi4" });
  const mlOf = (id: string) => {
    let ml = -1;
    walk(tree, (el) => { if (STATES.get(el)!.id === id) ml = STATES.get(el)!.ml; });
    return ml;
  };
  expect(mlOf("space-tab-t1")).toBe(18);
  expect(mlOf("space-tab-t2")).toBe(40);
});



const chatAgent = (overrides: Record<string, unknown> = {}) => ({
  address: "chat:thread1",
  chat: true,
  threadId: "thread1",
  scopeKey: "tab:t2",
  tab: "t2",
  space: "s1",
  space_name: "s1",
  tab_name: "chat title",
  title: "chat title",
  cwd: "/s1",
  machine: null,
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

test("working chat tabs nest under their space and clicking opens Chat on the thread", () => {
  const s = space("s1", [{ id: "t2", name: "2", named: false, settled: false }]);
  const h = harness({ spaces: [s], initialShared: { "chat.agents": [chatAgent()] } });
  h.list.folded = new Set();
  h.list.ordered = () => [{ w: s, i: 0, g: null, tree: false }];
  const tree = h.list.grouped({}, false, [s], [{ name: null, layout: "ready" }], { s1: "ansi6" });
  let tabRow: any;
  walk(tree, (el) => { if (STATES.get(el)!.id === "space-tab-t2") tabRow = el; });
  expect(tabRow).toBeDefined();
  STATES.get(tabRow)!.clicks[0]({}, { notify() {} });
  expect(h.calls).toContainEqual(["tab.select", { id: "t2" }]);
  expect(h.calls).toContainEqual(["layout.select", { stack: "work-mode", child: "chat" }]);
  expect(h.calls).toContainEqual(["chat.focusAgent"]);
  expect(h.sharedStore.get("work.mode")).toBe("chat");
  expect(h.sharedStore.get("chat.focusAgent")).toMatchObject({ threadId: "thread1", tabId: "t2", spaceId: "s1" });
});

test("chat busy tab names follow the tab label rule and idle chat tabs stay out", () => {
  const s = space("s1", [
    { id: "t2", name: "My custom tab", named: true, settled: false },
    { id: "t3", name: "3", named: false, settled: false },
  ]);
  const rows = harness().list.busyTabs(s, [], [], [
    chatAgent({ tab: "t2", title: "Thread title", tab_name: "Thread title", status: "working" }),
    chatAgent({ tab: "t3", title: "Idle thread", tab_name: "Idle thread", status: "idle" }),
  ]);
  expect(rows.map((r: any) => [r.id, r.name, Boolean(r.chat)])).toEqual([["t2", "My custom tab", true]]);
});

test("clicking a terminal busy tab while Chat is open switches back to the terminal view", () => {
  const s = space("s1", [{ id: "t1", name: "terminal", named: true, settled: false }]);
  const h = harness({
    spaces: [s],
    agents: [{ address: "a1", pane: "p1", space: "s1", tab: "t1", status: "working", program: { name: "Claude" } }],
  });
  h.sharedStore.set("work.mode", "chat");
  h.list.folded = new Set();
  h.list.ordered = () => [{ w: s, i: 0, g: null, tree: false }];
  const tree = h.list.grouped({}, false, [s], [{ name: null, layout: "ready" }], { s1: "ansi6" });
  let tabRow: any;
  walk(tree, (el) => { if (STATES.get(el)!.id === "space-tab-t1") tabRow = el; });
  STATES.get(tabRow)!.clicks[0]({}, { notify() {} });
  expect(h.calls).toContainEqual(["layout.select", { stack: "work-mode", child: "main" }]);
  expect(h.calls).toContainEqual(["tab.select", { id: "t1" }]);
  expect(h.sharedStore.get("work.mode")).toBe("main");
});
