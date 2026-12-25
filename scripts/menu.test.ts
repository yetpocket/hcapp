import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

// Exercise the shipped context menu without a window or a core.
const source = (await readFile(new URL("../defaults/mods/menu/main.js", import.meta.url), "utf8"))
  .replace(/^import .*;\n/gm, "")
  .replace("export default class Menu", "class Menu")
  .replace(/^export /gm, "");

// A tiny element tree: every method returns the element, `.when` runs its body,
// and children (elements or strings) are kept so a row's text can be read back.
class Element {
  nodes: unknown[] = [];
  calls: Record<string, unknown[]> = {};
  constructor() {
    let proxy: Element;
    proxy = new Proxy(this, {
      get: (target, key: string) => key in target ? (target as any)[key] : (...args: unknown[]) => {
        if (key === "when" && args[0]) (args[1] as (el: unknown) => void)(proxy);
        if (key === "child") target.nodes.push(args[0]);
        if (key === "children") target.nodes.push(...(args[0] as unknown[]));
        else target.calls[key] = args;
        return proxy;
      },
    });
    return proxy;
  }
}
const element = () => new Element();

function textOf(node: unknown): string {
  if (typeof node === "string") return node;
  const nodes = (node as Element)?.nodes ?? [];
  return nodes.map(textOf).join("\u0000");
}

function harness({ bindings = [] as { keys: string; action: string }[], tab = "pane", target = { pane: "p1", terminal: "t1", id: "s1", space: "s1" }, pinned = false, chatAgents = [] as any[], workMode = "chat" } = {}) {
  const calls: unknown[][] = [];
  const overlays: unknown[] = [];
  const sharedStore = new Map<string, unknown>([["chat.agents", chatAgents], ["work.mode", workMode]]);
  let activeWorkMode = workMode;
  const values = {
    View: class {}, div: element, svg: element, v_flex: element, h_flex: element,
    run: (...args: unknown[]) => {
      const [name, raw] = args as [string, any];
      if (name === "layout.select" && raw?.stack === "work-mode" && typeof raw?.child === "string") {
        activeWorkMode = raw.child;
      } else if (typeof name === "string" && name.startsWith("chat.") && activeWorkMode !== "chat") {
        throw new Error(`unknown command "${name}": chat mod is hidden (work-mode=${activeWorkMode})`);
      }
      calls.push(args);
    },
    props: () => ({ tab, target, overlay: "o1" }),
    closeOverlay() {}, openOverlay: (...args: unknown[]) => overlays.push(args),
    theme: () => ({ selected: "selected", hover: "hover", popover: "popover", foreground: "fg", muted: "muted", dim: "dim", border: "border" }),
    keys: () => bindings.map((b) => ({ section: "global", ...b })), window: () => ({ platform: "linux" }),
    terminals: () => [{ address: "t1", labels: pinned ? { "herdr.pinned": "1" } : {} }], spaces: () => [], panes: () => [{ pane: "p1" }],
    exec: async () => ({ code: 128, stdout: "", stderr: "" }), place: () => null,
    shared: (k: string) => sharedStore.has(k) ? sharedStore.get(k) : null,
    setShared: (k: string, v: unknown) => { sharedStore.set(k, v); },
    layout: () => ({ id: "root", children: [{ id: "work-mode", active: activeWorkMode }] }),
  };
  const Menu = new Function(...Object.keys(values), `${source}\nreturn Menu;`)(...Object.values(values));
  const menu = new Menu();
  menu.init({}, { focus_handle: () => ({ focus() {} }), spawn() {} });
  return { menu, calls, overlays, sharedStore };
}

test("a command's key is shown beside its menu row", () => {
  const { menu, calls } = harness({ bindings: [{ keys: "ctrl-shift-x", action: "pane.close" }, { keys: "f2", action: "pane.rename" }] });
  const text = textOf(menu.render());
  expect(text).toContain("Ctrl ⇧ X");
  expect(text).toContain("F2");
  // The menu still runs what a row names.
  menu.choose(1, { notify() {} });
  expect(calls).toEqual([["pane.split", { direction: "right", pane: "p1" }]]);
});

test("a command with no binding leaves the hint empty", () => {
  const { menu } = harness();
  const text = textOf(menu.render());
  expect(text).toContain("Rename");
  expect(text).not.toContain("Ctrl");
});

test("an agent's row menu flips its shared pin without offering task notes", () => {
  const { menu, calls, overlays } = harness({ tab: "agent", target: { terminal: "t1" }, pinned: true });
  const text = textOf(menu.render());
  expect(text).not.toContain("Set task note");
  expect(text).toContain("Unpin");
  menu.choose(0, { notify() {} });
  expect(calls).toEqual([["terminal.pin", { terminal: "t1", pinned: false }]]);
  expect(overlays).toEqual([]);
});

test("a terminal's menu runs pane commands without a task note entry", () => {
  const { menu, overlays, calls } = harness();
  expect(textOf(menu.render())).not.toContain("Set task note");
  for (let i = 0; i < 8; i++) menu.choose(i, { notify() {} });
  expect(overlays).toEqual([]);
  expect(calls.map(([name]) => name)).toEqual(["pane.rename", "pane.split", "pane.split", "pane.zoom", "terminal.right_click", "pane.close"]);
});


test("a chat agent's menu toggles its pin through the chat mod", () => {
  const agent = { chat: true, threadId: "thread1", address: "chat:thread1", title: "Fix auth", pinned: false };
  const { menu, calls, overlays, sharedStore } = harness({
    tab: "agent",
    target: { chat: true, threadId: "thread1", address: "chat:thread1" },
    chatAgents: [agent],
  });
  expect(textOf(menu.render())).toContain("Pin to the top");
  menu.choose(0, { notify() {} });
  expect(calls).toEqual([["chat.pinAgent"]]);
  expect(sharedStore.get("chat.pinAgent")).toEqual({ threadId: "thread1", pinned: true });
  expect(overlays).toEqual([]);

  const pinned = harness({
    tab: "agent",
    target: { chat: true, threadId: "thread1", address: "chat:thread1" },
    chatAgents: [{ ...agent, pinned: true }],
  });
  expect(textOf(pinned.menu.render())).toContain("Unpin");
  pinned.menu.choose(0, { notify() {} });
  expect(pinned.sharedStore.get("chat.pinAgent")).toEqual({ threadId: "thread1", pinned: false });

  // While Terminal view is active, pinning writes shared("chat.pinAgent") without issuing `run("chat.pinAgent")`.
  const hidden = harness({
    tab: "agent",
    target: { chat: true, threadId: "thread1", address: "chat:thread1" },
    chatAgents: [agent],
    workMode: "main",
  });
  hidden.menu.choose(0, { notify() {} });
  expect(hidden.calls).toEqual([]);
  expect(hidden.sharedStore.get("chat.pinAgent")).toEqual({ threadId: "thread1", pinned: true });
});
