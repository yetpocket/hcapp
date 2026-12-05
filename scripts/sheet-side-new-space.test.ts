import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const spacesSrc = (await readFile(new URL("../defaults/mods/sheet-side/spaces.js", import.meta.url), "utf8"))
  .replace(/^import .*;\n/gm, "")
  .replace(/^export /gm, "");
const newSpaceSrc = (await readFile(new URL("../defaults/mods/sheet-side/new-space.js", import.meta.url), "utf8"))
  .replace(/^import .*;\n/gm, "")
  .replace(/^export /gm, "");

const STATES = new WeakMap<object, { id: string; nodes: unknown[]; clicks: ((e: unknown, cx: unknown) => void)[] }>();
function element(): any {
  const state = { id: "", nodes: [] as unknown[], clicks: [] as ((e: unknown, cx: unknown) => void)[] };
  let proxy: any;
  proxy = new Proxy(function () {} as any, {
    get: (_target, key: string) => key === "then" || key === "catch" ? undefined : (...args: unknown[]) => {
      if (key === "id") state.id = args[0] as string;
      if (key === "when" && args[0]) (args[1] as (el: unknown) => void)(proxy);
      if (key === "child") state.nodes.push(args[0]);
      if (key === "children") state.nodes.push(...(args[0] as unknown[]));
      if (key === "on_click") state.clicks.push(args[0] as (e: unknown, cx: unknown) => void);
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

function harness({
  options = {} as Record<string, unknown>,
  spaces = [] as any[],
  panes = [] as any[],
  machines = [{ name: null, layout: "ready" }] as any[],
  focused = null as any,
  homeDir = "/Users/dev",
  execImpl = async (_cmd: string, _args: string[], _opts?: any) => ({ code: 0, stdout: "", stderr: "" }),
  pickFolderImpl = async () => null as string | null,
} = {}) {
  const calls: unknown[][] = [];
  const closed: unknown[] = [];
  const tasks: Promise<void>[] = [];
  const inputHandlers = new Map<string, (e: unknown, cx: unknown) => void>();
  let inputValue = "";
  const InputState = {
    new: (opts?: { value?: string }) => {
      inputValue = opts?.value ?? "";
      return {
        value: () => inputValue,
        set_value: (v: string) => { inputValue = v; },
        on: (ev: string, fn: (e: unknown, cx: unknown) => void) => inputHandlers.set(ev, fn),
        focus() {},
      };
    },
  };
  const cx = {
    focus_handle: () => ({ focus() {} }),
    notify() {},
    spawn(fn: (cx: unknown) => Promise<void>) { tasks.push(fn(cx)); },
    timer: { every() {}, after(_ms: number, fn: (cx: unknown) => void) { fn(cx); } },
  };
  const values = {
    div: element, svg: element, image: element, h_flex: element, v_flex: element,
    InputState, Input: { new: () => element() }, ScrollHandle: { new: () => ({ scroll_to_item() {} }) },
    checking: () => false, closeOverlay: (id: unknown) => closed.push(id),
    exec: execImpl, hc: async () => ({ code: 0, stdout: JSON.stringify({ machines: [] }), stderr: "" }),
    focused: () => focused, home: () => homeDir, machines: () => machines, panes: () => panes,
    pickFolder: pickFolderImpl, props: () => ({ overlay: "ov1", dialog: "new-space", ...options }),
    run: (...args: unknown[]) => calls.push(args), settings: () => ({}), spaces: () => spaces,
    window: () => ({ platform: "macos" }), shared: () => ({}), setShared() {}, watchFolder: () => Promise.resolve([]),
    agents: () => [], layoutOptions: () => ({}), openOverlay() {},
    localStorage: { getItem: () => null, setItem() {} },
  };
  const mod = new Function(
    ...Object.keys(values),
    `${spacesSrc}\n${newSpaceSrc}\nreturn { NewSpaceDialog, expandHome, parentDir, joinPath, filterDirs, parseDirOutput, listDirectories };`,
  )(...Object.values(values));
  const dialog = new mod.NewSpaceDialog(options, cx);
  return {
    ...mod,
    dialog,
    cx,
    calls,
    closed,
    inputValue: () => inputValue,
    setInput: (v: string) => { inputValue = v; inputHandlers.get("change")?.({}, cx); },
    settled: async () => { while (tasks.length) await Promise.all(tasks.splice(0)); },
  };
}

test("path helpers expand home, resolve parent, filter and sort subdirectories", () => {
  const h = harness();
  expect(h.expandHome("~", "/Users/dev")).toBe("/Users/dev");
  expect(h.expandHome("~/codes/app", "/Users/dev")).toBe("/Users/dev/codes/app");
  expect(h.parentDir("/Users/dev/codes")).toBe("/Users/dev");
  expect(h.parentDir("/Users")).toBe("/");
  expect(h.parentDir("/")).toBeNull();
  expect(h.joinPath("/", "srv")).toBe("/srv");
  expect(h.joinPath("/Users/dev", "codes")).toBe("/Users/dev/codes");
  // Dotfiles stay hidden unless the filter begins with a dot.
  expect(h.filterDirs([".config", "zeta", "alpha", "app"], "")).toEqual(["alpha", "app", "zeta"]);
  expect(h.filterDirs([".config", ".cargo", "alpha"], ".c")).toEqual([".cargo", ".config"]);
  // Prefix matches sort ahead of substring matches.
  expect(h.filterDirs(["my-herdr", "herdr-app", "herdr"], "herdr")).toEqual(["herdr", "herdr-app", "my-herdr"]);
  expect(h.parseDirOutput("/home/tiger\0parent\0/home/tiger/codes\0herdr-app\0other\0", "~/codes/her")).toEqual({
    homeDir: "/home/tiger",
    kind: "parent",
    dir: "/home/tiger/codes",
    names: ["herdr-app", "other"],
    filter: "her",
  });
});

test("clicking a subfolder navigates into it and submit launches space.new with expanded folder", async () => {
  const h = harness({
    options: { machine: null },
    spaces: [{ id: "s1", name: "codes", folder: "/Users/dev/codes", machine: null, active: true, tabs: [] }],
    execImpl: async (_cmd, args) => {
      const target = args[3];
      if (target === "~/codes") {
        return { code: 0, stdout: "/Users/dev\0exact\0/Users/dev/codes\0herdr-app\0notes\0", stderr: "" };
      }
      return { code: 0, stdout: "/Users/dev\0exact\0/Users/dev/codes/herdr-app\0src\0", stderr: "" };
    },
  });
  await h.settled();
  expect(h.dialog.text).toBe("~/codes");
  expect(h.dialog.entries).toEqual(["herdr-app", "notes"]);

  h.dialog.navigateTo("/Users/dev/codes/herdr-app", h.cx);
  await h.settled();
  expect(h.dialog.text).toBe("~/codes/herdr-app");
  expect(h.dialog.entries).toEqual(["src"]);

  h.dialog.submit(h.cx);
  expect(h.closed).toEqual(["ov1"]);
  expect(h.calls).toEqual([["space.new", { machine: "", folder: "/Users/dev/codes/herdr-app" }]]);
});

test("remote devbox resolves remote HOME and hides the local Browse button", async () => {
  const h = harness({
    options: { machine: "devbox" },
    machines: [{ name: null, layout: "ready" }, { name: "devbox", layout: "ready" }],
    execImpl: async (_cmd, _args, opts) => {
      expect(opts?.on).toBe("devbox");
      return { code: 0, stdout: "/home/tiger\0exact\0/home/tiger\0work\0ml\0", stderr: "" };
    },
  });
  await h.settled();
  expect(h.dialog.machine).toBe("devbox");
  expect(h.dialog.entries).toEqual(["ml", "work"]);

  const tree = h.dialog.render({});
  let hasBrowse = false;
  walk(tree, (el) => { if (STATES.get(el)!.id === "ns-browse") hasBrowse = true; });
  expect(hasBrowse).toBe(false);

  h.dialog.navigateTo("/home/tiger/work", h.cx);
  await h.settled();
  expect(h.dialog.text).toBe("~/work");
  h.dialog.submit(h.cx);
  expect(h.calls).toEqual([["space.new", { machine: "devbox", folder: "/home/tiger/work" }]]);
});

test("local Browse button uses pickFolder and updates the input", async () => {
  const h = harness({
    options: { machine: null },
    pickFolderImpl: async () => "/Users/dev/Desktop/demo",
    execImpl: async () => ({ code: 0, stdout: "/Users/dev\0exact\0/Users/dev/Desktop/demo\0", stderr: "" }),
  });
  await h.settled();
  const tree = h.dialog.render({});
  let browseBtn: any;
  walk(tree, (el) => { if (STATES.get(el)!.id === "ns-browse") browseBtn = el; });
  expect(browseBtn).toBeDefined();
  STATES.get(browseBtn)!.clicks[0]({}, h.cx);
  await h.settled();
  expect(h.dialog.text).toBe("~/Desktop/demo");
  expect(h.inputValue()).toBe("~/Desktop/demo");
});

test("a failed remote HOME resolve errors instead of creating a space with a literal ~ path", async () => {
  const h = harness({
    options: { machine: "devbox" },
    machines: [{ name: null, layout: "ready" }, { name: "devbox", layout: "ready" }],
    execImpl: async () => ({ code: 1, stdout: "", stderr: "no route to host" }),
  });
  await h.settled();
  h.dialog.text = "~/codes";
  h.dialog.submit(h.cx);
  await h.settled();
  expect(h.calls).toEqual([]);
  expect(h.closed).toEqual([]);
  expect(h.dialog.error).toBe("no route to host");
});

if (process.platform !== "win32") {
  test("listDirectories runs cleanly on real POSIX sh for exact, trailing-slash and prefix paths", async () => {
    const fakeHome = realpathSync(mkdtempSync(join(tmpdir(), "herdr-dirs-")));
    mkdirSync(join(fakeHome, "codes", "alpha"), { recursive: true });
    mkdirSync(join(fakeHome, "codes", "beta"), { recursive: true });
    mkdirSync(join(fakeHome, "codes", ".hidden"), { recursive: true });
    try {
      const h = harness({
        homeDir: fakeHome,
        execImpl: async (cmd, args) => {
          const r = Bun.spawnSync([cmd, ...args], { env: { ...process.env, HOME: fakeHome } });
          return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
        },
      });
      await h.settled();

      const trailing = await h.listDirectories("~/codes/", null, fakeHome);
      expect(trailing.kind).toBe("exact");
      expect(trailing.dir).toBe(join(fakeHome, "codes"));
      expect(h.filterDirs(trailing.names, trailing.filter)).toEqual(["alpha", "beta"]);

      const prefix = await h.listDirectories("~/codes/al", null, fakeHome);
      expect(prefix.kind).toBe("parent");
      expect(prefix.dir).toBe(join(fakeHome, "codes"));
      expect(h.filterDirs(prefix.names, prefix.filter)).toEqual(["alpha"]);
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });
}
