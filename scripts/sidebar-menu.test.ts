import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

// Exercise the shipped sidebar context menu without a window or a core.
const source = (await readFile(new URL("../defaults/mods/sheet-side/menus.js", import.meta.url), "utf8"))
  .replace(/^import .*;\n/gm, "")
  .replace(/^export /gm, "");

const element: any = new Proxy({}, { get: () => (..._args: unknown[]) => element });

function harness({ closed = [], open = [{ id: "s1", folder: "/src/web" }] } = {}) {
  const calls: unknown[][] = [];
  const SidebarMenu = new Function(
    "View", "div", "svg", "h_flex", "v_flex", "ScrollHandle", "closeOverlay", "exec", "keys",
    "machines", "openOverlay", "panes", "props", "recentSpaces", "run", "setShared", "shared",
    "spaces", "window", "coreMachines", "DEFAULT_COLOR", "PALETTE", "markFill", "place",
    `${source}\nreturn SidebarMenu;`,
  )(
    class {}, element, element, element, element, { new: () => ({}) }, () => {},
    async () => ({ code: 1, stdout: "", stderr: "" }), () => [], () => [], () => {},
    () => [{ pane: "p1", tab: "t1", cwd: "/src/web" }], () => ({ overlay: "o1", menu: "space", space: "s1" }),
    () => closed, (...args: unknown[]) => calls.push(args), () => {}, () => ({}), () => open,
    () => ({ platform: "linux" }), async () => [], "ansi6", [["ansi6", "Cyan"]], () => "#000", () => "/src/web",
  );
  const menu = new SidebarMenu({ menu: "space", space: "s1" }, { focus_handle: () => ({ focus() {} }), spawn() {} });
  return { menu, calls };
}

test("a closed space is offered for reopening, newest first", () => {
  const { menu, calls } = harness({ closed: [{ name: "api", folder: "/src/api" }, { name: "web", folder: "/src/web" }] });
  const items = menu.reopenItems();
  expect(items.map((i: any) => i.label)).toEqual(["Reopen api"]);
  items[0].action();
  expect(calls).toEqual([["space.new", { folder: "/src/api", machine: "", name: "api" }]]);
});

test("nothing to reopen means no menu rows", () => {
  expect(harness({ closed: [] }).menu.reopenItems()).toEqual([]);
  // A local space already open at that folder isn't offered twice.
  expect(harness({ closed: [{ name: "web", folder: "/src/web" }] }).menu.reopenItems()).toEqual([]);
  // A remote space at the same path does not suppress reopening the local space.
  expect(harness({
    closed: [{ name: "web", folder: "/src/web" }],
    open: [{ id: "s1", folder: "/src/web", machine: "cloud" }],
  }).menu.reopenItems().map((i: any) => i.label)).toEqual(["Reopen web"]);
});
