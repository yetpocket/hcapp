import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

// Exercise the shipped view and its event handlers without a window or a core.
// Size callbacks use physical pixels, while element dimensions use zoomed units.
class Element {
  nodes: Element[] = [];
  calls: Record<string, any[]> = {};
  constructor() {
    const proxy: Element = new Proxy(this, {
      get: (target, key: string) => key in target ? (target as any)[key] : (...args: any[]) => {
        if (key === "child") target.nodes.push(args[0]);
        else if (key === "children") target.nodes.push(...args[0]);
        else if (key === "when") { if (args[0]) args[1](proxy); }
        else target.calls[key] = args;
        return proxy;
      },
    });
    return proxy;
  }
}
const source = await readFile(new URL("../defaults/mods/picker/main.js", import.meta.url), "utf8");
const element = () => new Element();
const commands: unknown[][] = [];
let testSpaces: any[] = [];
let closed = 0;
let testWorkMode = "chat";
const sharedData = new Map<string, unknown>();
const values: Record<string, any> = {
  View: class {}, div: element, svg: element, v_flex: element, h_flex: element,
  Input: { new: element }, InputState: { new: () => ({ handlers: {} as Record<string, any>, on(name: string, handler: any) { this.handlers[name] = handler; }, focus() {} }) },
  agents: () => [], spaces: () => testSpaces, terminals: () => [], theme: () => ({ hover: "hover" }),
  settings: () => ({ zoom: 1.2 }), props: () => ({}),
  shared: (k: string) => sharedData.has(k) ? sharedData.get(k) : null,
  setShared: (k: string, v: unknown) => { sharedData.set(k, v); },
  layout: () => ({ id: "root", children: [{ id: "work-mode", active: testWorkMode }] }),
  closeOverlay() { closed++; }, openOverlay() {},
  run(...args: unknown[]) {
    const [name, raw] = args as [string, any];
    if (name === "layout.select" && raw?.stack === "work-mode" && typeof raw?.child === "string") {
      testWorkMode = raw.child;
    } else if (typeof name === "string" && name.startsWith("chat.") && testWorkMode !== "chat") {
      throw new Error(`unknown command "${name}": chat mod is hidden (work-mode=${testWorkMode})`);
    }
    commands.push(args);
  },
  hc() {},
};
const Picker = new Function(...Object.keys(values), source.replace(/^import .*;\n/gm, "").replace("export default class Picker", "return class Picker"))(...Object.values(values));
const cx = { notify() {}, stop_propagation() {}, timer: { after() {} }, focus_handle() {}, spawn() {} };
function picker(machines = 12) {
  testSpaces = [];
  sharedData.clear();
  closed = 0;
  testWorkMode = "chat";
  const view = new Picker();
  view.init({}, cx);
  view.machines = Array.from({ length: machines }, (_, i) => `machine-${i}`);
  return view;
}
function find(root: Element, id: string): Element {
  if (root?.calls?.id?.[0] === id) return root;
  for (const child of root?.nodes ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return undefined as any;
}
function measure(view: any, height: number) {
  const list = find(view.render(), "pk-list");
  expect(list).toBeDefined();
  list.calls.on_size_change[0]({ width: 500, height: height * 1.2 }, cx);
}

test("picker reveals keyboard selection in its measured, constrained list", () => {
  for (const [machines, height] of [[12, 144], [0, 48]]) {
    const view = picker(machines);
    measure(view, height);
    let tree = view.render();
    tree.calls.on_key_down[0]({ key: "up" }, cx);
    tree = view.render();
    const selected = find(tree, machines ? `pk-space-machine-${machines - 1}` : "pk-space-here");
    expect(selected.calls.top[0]).toBe(height - 32);
    expect(selected.calls.bottom[0]).toBe(0);
    const list = find(tree, "pk-list");
    expect(list.calls.h[0]).toBeLessThanOrEqual(320);
    list.calls.on_scroll_wheel[0]({ delta: { y: -1000 } }, cx);
    expect(find(view.render(), selected.calls.id[0])).toBeDefined();
    tree.calls.on_key_down[0]({ key: "down" }, cx);
    const first = find(view.render(), "pk-new");
    expect(first.calls.top[0]).toBeGreaterThanOrEqual(0);
    expect(first.calls.bottom[0]).toBeGreaterThanOrEqual(0);
  }
});

test("picker space choices explicitly target this computer or the selected machine", () => {
  const view = picker();
  commands.length = 0;
  view.go({ kind: "space", machine: null });
  view.go({ kind: "space", machine: "cloud" });
  expect(commands).toEqual([
    ["space.new", { machine: "" }],
    ["space.new", { machine: "cloud" }],
  ]);
});

test("picker arrows reach earlier and Enter unfolds without closing or losing selection", () => {
  const view = picker(0);
  testSpaces = [
    { id: "busy", name: "busy", status: "working", tabs: [{ id: "busy-tab", name: "busy tab", active: true }], active: true },
    { id: "quiet", name: "quiet", tabs: [{ id: "quiet-tab", name: "quiet tab" }] },
  ];
  commands.length = 0;
  let tree = view.render();
  expect(view.at).toBe(0);
  tree.calls.on_key_down[0]({ key: "down" }, cx);
  tree = view.render();
  expect(find(tree, "pk-earlier").calls.bg).toEqual(["hover"]);
  view.input.handlers.submit({}, cx);
  tree = view.render();
  expect(view.showEarlier).toBe(true);
  expect(closed).toBe(0);
  expect(commands).toEqual([]);
  expect(find(tree, "pk-earlier").calls.bg).toEqual(["hover"]);
  tree.calls.on_key_down[0]({ key: "down" }, cx);
  tree = view.render();
  expect(find(tree, "pk-quiet-tab").calls.bg).toEqual(["hover"]);
  tree.calls.on_key_down[0]({ key: "up" }, cx);
  view.render();
  view.input.handlers.submit({}, cx);
  tree = view.render();
  expect(view.showEarlier).toBe(false);
  expect(find(tree, "pk-earlier").calls.bg).toEqual(["hover"]);
  tree.calls.on_key_down[0]({ key: "down" }, cx);
  view.render();
  view.input.handlers.submit({}, cx);
  expect(commands).toEqual([["tab.new"]]);
  expect(closed).toBe(1);
});

test("picker clicking earlier keeps selection on the toggle when rows shift", () => {
  const view = picker(0);
  testSpaces = [{ id: "quiet", name: "quiet", tabs: [{ id: "quiet-tab", name: "quiet tab" }] }];
  view.render();
  view.at = 2;
  find(view.render(), "pk-earlier").calls.on_click[0]({}, cx);
  let tree = view.render();
  expect(view.showEarlier).toBe(true);
  expect(find(tree, "pk-earlier").calls.bg).toEqual(["hover"]);
  expect(closed).toBe(0);
  tree.calls.on_key_down[0]({ key: "down" }, cx);
  tree = view.render();
  expect(find(tree, "pk-quiet-tab").calls.bg).toEqual(["hover"]);
});

test("picker search selects the first matching tab before earlier", () => {
  for (const busyMatches of [false, true]) {
    const view = picker(0);
    testSpaces = [
      { id: "busy", name: "busy", status: "working", tabs: [{ id: "busy-tab", name: busyMatches ? "match busy" : "busy tab" }] },
      { id: "quiet", name: "quiet", tabs: [{ id: "quiet-tab", name: "match quiet" }] },
    ];
    commands.length = 0;
    view.render();
    view.input.value = () => "match";
    view.input.handlers.change({}, cx);
    const tree = view.render();
    const id = busyMatches ? "busy-tab" : "quiet-tab";
    expect(find(tree, `pk-${id}`).calls.bg).toEqual(["hover"]);
    view.input.handlers.submit({}, cx);
    expect(commands).toEqual([["tab.select", { id }]]);
    expect(closed).toBe(1);
  }
});

test("picker search still lets arrows select and unfold earlier", () => {
  const view = picker(0);
  testSpaces = [{ id: "quiet", name: "quiet", tabs: [{ id: "quiet-tab", name: "quiet tab" }] }];
  commands.length = 0;
  view.input.value = () => "quiet tab";
  view.input.handlers.change({}, cx);
  let tree = view.render();
  expect(find(tree, "pk-quiet-tab").calls.bg).toEqual(["hover"]);
  tree.calls.on_key_down[0]({ key: "up" }, cx);
  tree = view.render();
  expect(find(tree, "pk-earlier").calls.bg).toEqual(["hover"]);
  view.input.handlers.submit({}, cx);
  tree = view.render();
  expect(view.showEarlier).toBe(true);
  expect(find(tree, "pk-earlier").calls.bg).toEqual(["hover"]);
  expect(closed).toBe(0);
  expect(commands).toEqual([]);
  tree.calls.on_key_down[0]({ key: "down" }, cx);
  view.render();
  view.input.handlers.submit({}, cx);
  expect(commands).toEqual([["tab.select", { id: "quiet-tab" }]]);
  expect(closed).toBe(1);
});

test("picker preserves small pixel touchpad deltas", () => {
  const view = picker();
  const list = find(view.render(), "pk-list");
  for (const delta of [-1, -3.9, -4]) {
    view.scroll = 0;
    list.calls.on_scroll_wheel[0]({ delta: { y: delta } }, cx);
    expect(view.scroll).toBe(-delta);
  }
});

test("picker heads use the complete emoji in the colored avatar and keep the space label", () => {
  const view = picker(0);
  testSpaces = [
    { id: "gear", name: "⚙️ ops", status: "working", tabs: [{ id: "gear-tab", name: "notes" }] },
    { id: "peace", name: "✌🏻 peace", status: "working", tabs: [{ id: "peace-tab", name: "notes" }] },
    { id: "plain", name: "plain", status: "working", tabs: [{ id: "plain-tab", name: "build" }] },
  ];
  const tree = view.render();
  const head = (text: string, root: Element = tree): Element | undefined => {
    if (root?.nodes?.includes(text as any)) return root;
    for (const child of root?.nodes ?? []) {
      const found = head(text, child);
      if (found) return found;
    }
  };
  const gear = head("⚙️ ops")!;
  expect(gear).toBeDefined();
  expect(gear.nodes[0].nodes).toEqual(["⚙️"]);
  expect(gear.nodes[0].calls.bg).toBeDefined();
  const peace = head("✌🏻 peace")!;
  expect(peace.nodes[0].nodes).toEqual(["✌🏻"]);
  expect(peace.nodes[0].calls.bg).toBeDefined();
  const plain = head("plain")!;
  expect(plain.nodes[0].nodes).toEqual(["P"]);
  expect(plain.nodes[0].calls.bg).toBeDefined();
});

test("picker filter chips narrow tasks by status and active space", () => {
  const view = picker(0);
  testSpaces = [
    { id: "s1", name: "api", active: true, status: "blocked", folder: "/src/api", tabs: [
      { id: "t1", name: "auth bug", status: "blocked", active: true },
      { id: "t2", name: "tests", status: "working" },
    ] },
    { id: "s2", name: "web", active: false, status: "done", folder: "/src/web", tabs: [
      { id: "t3", name: "ui polish", status: "done" },
    ] },
  ];
  view.setScope("blocked", cx);
  expect(view.rows().filter((r: any) => r.kind === "ctx").map((r: any) => r.ctx.id)).toEqual(["t1"]);
  view.setScope("done", cx);
  expect(view.rows().filter((r: any) => r.kind === "ctx").map((r: any) => r.ctx.id)).toEqual(["t3"]);
  view.setScope("here", cx);
  expect(view.rows().filter((r: any) => r.kind === "ctx").map((r: any) => r.ctx.id)).toEqual(["t1", "t2"]);
});


const chatAgent = (overrides: Record<string, unknown> = {}) => ({
  address: "chat:thread1",
  chat: true,
  threadId: "thread1",
  scopeKey: "tab:chat-tab",
  tab: "chat-tab",
  space: "s1",
  space_name: "api",
  tab_name: "Fix auth",
  title: "Fix auth",
  cwd: "/src/api",
  provider: "claude",
  app: "claude-code",
  program: { key: "claude", name: "Claude Code", icon: "icons/claude.svg", tint: false },
  status: "blocked",
  seq: 5,
  pinned: false,
  focused: true,
  pane: null,
  terminal: null,
  ...overrides,
});

test("picker lists chat tabs with their thread status, filters, and focuses the thread", () => {
  const view = picker(0);
  testSpaces = [
    { id: "s1", name: "api", active: true, status: null, folder: "/src/api", tabs: [
      { id: "chat-tab", name: "Fix auth", active: true },
      { id: "term-tab", name: "tests", status: "working" },
    ] },
  ];
  sharedData.set("chat.agents", [chatAgent()]);
  commands.length = 0;

  const rows = view.rows().filter((r: any) => r.kind === "ctx");
  expect(rows.map((r: any) => [r.ctx.id, r.displayName, r.status, Boolean(r.chatAgent)])).toEqual([
    ["chat-tab", "Fix auth", "blocked", true],
    ["term-tab", "tests", "working", false],
  ]);
  // The chat-only space is busy, so it renders above "earlier" with a Needs you marker.
  const tree = view.render();
  expect(find(tree, "pk-chat-tab")).toBeDefined();
  expect(textOf(find(tree, "pk-chat-tab"))).toContain("needs you");
  expect(textOf(find(tree, "pk-chat-tab"))).toContain("Claude Code");

  view.setScope("blocked", cx);
  expect(view.rows().filter((r: any) => r.kind === "ctx").map((r: any) => r.ctx.id)).toEqual(["chat-tab"]);
  view.setScope("here", cx);
  sharedData.set("work.mode", "terminal");
  view.input.value = () => "auth";
  view.input.handlers.change({}, cx);
  view.render();
  view.input.handlers.submit({}, cx);
  expect(closed).toBe(1);
  expect(commands).toContainEqual(["tab.select", { id: "chat-tab" }]);
  expect(commands).toContainEqual(["layout.select", { stack: "work-mode", child: "chat" }]);
  expect(commands).toContainEqual(["chat.focusAgent"]);
  expect(sharedData.get("work.mode")).toBe("chat");
  expect(sharedData.get("chat.focusAgent")).toMatchObject({ threadId: "thread1", tabId: "chat-tab" });
});

test("an idle chat-only space folds into earlier like a quiet terminal space", () => {
  const view = picker(0);
  testSpaces = [{ id: "s1", name: "api", active: true, status: null, folder: "/src/api", tabs: [
    { id: "chat-tab", name: "Idle chat", active: true },
  ] }];
  sharedData.set("chat.agents", [chatAgent({ status: "idle", focused: false })]);
  expect(view.rows().filter((r: any) => r.kind === "ctx")).toEqual([]);
  expect(view.rows().some((r: any) => r.kind === "earlier")).toBe(true);
  view.setScope("here", cx);
  expect(view.rows().filter((r: any) => r.kind === "ctx").map((r: any) => r.ctx.id)).toEqual(["chat-tab"]);
});

test("picker switches back to Terminal when choosing a terminal task while Chat is open", () => {
  const view = picker(0);
  testSpaces = [{ id: "s1", name: "api", active: true, status: "working", folder: "/src/api", tabs: [
    { id: "chat-tab", name: "Fix auth", active: true },
    { id: "term-tab", name: "tests", status: "working" },
  ] }];
  sharedData.set("chat.agents", [chatAgent({ status: "idle", focused: false })]);
  sharedData.set("work.mode", "chat");
  commands.length = 0;
  view.go({ kind: "ctx", ctx: { id: "term-tab" }, w: testSpaces[0], chatAgent: null });
  expect(commands).toContainEqual(["tab.select", { id: "term-tab" }]);
  expect(commands).toContainEqual(["layout.select", { stack: "work-mode", child: "main" }]);
  expect(sharedData.get("work.mode")).toBe("main");
});

test("picker ctrl+d closes a chat thread instead of only closing its tab", () => {
  const view = picker(0);
  testSpaces = [{ id: "s1", name: "api", active: true, folder: "/src/api", tabs: [
    { id: "chat-tab", name: "Fix auth", active: true },
  ] }];
  sharedData.set("chat.agents", [chatAgent()]);
  commands.length = 0;
  let tree = view.render();
  tree.calls.on_key_down[0]({ key: "d", modifiers: { control: true } }, cx);
  expect(closed).toBe(1);
  expect(commands).toContainEqual(["chat.closeAgent"]);
  expect(commands).not.toContainEqual(["tab.close", { id: "chat-tab" }]);
  expect(sharedData.get("chat.closeAgent")).toMatchObject({ threadId: "thread1" });

  // While Terminal view is active, ctrl+d writes shared("chat.closeAgent") without calling `run("chat.closeAgent")`.
  testWorkMode = "main";
  commands.length = 0;
  sharedData.delete("chat.closeAgent");
  tree = view.render();
  tree.calls.on_key_down[0]({ key: "d", modifiers: { control: true } }, cx);
  expect(commands).not.toContainEqual(["chat.closeAgent"]);
  expect(sharedData.get("chat.closeAgent")).toMatchObject({ threadId: "thread1" });
});

function textOf(node: any): string {
  if (typeof node === "string") return node;
  return (node?.nodes ?? []).map(textOf).join(" ");
}
