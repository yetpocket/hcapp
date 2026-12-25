import { test, expect } from "bun:test";
import { readFile, mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const source = await readFile(new URL("../defaults/mods/files/main.js", import.meta.url), "utf8");
const directorySource = source.slice(source.indexOf("async function directory("), source.indexOf("\nexport default class"));
const loadDirectory = (exec: Function, platform: string, settings = {}) => new Function("exec", "window", "settings", `${directorySource}; return directory;`)(exec, () => ({ platform }), () => settings);
const directory = loadDirectory(
  async (command: string, args: string[]) => {
    // Hidden like the app's spawns: a visible console would give PowerShell UTF-8 and hide code page bugs.
    const p = Bun.spawn([command, ...args], { stdout: "pipe", stderr: "pipe", windowsHide: true });
    const [code, stdout, stderr] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return { code, stdout, stderr };
  },
  process.platform === "win32" ? "windows" : process.platform,
);

test("Files previews guest files under / without constructing a UNC path", async () => {
  const reads: string[] = [];
  const Files = new Function("View", "readTextFile", `${source.replace(/^import .*;$/gm, "").replace("export default class", "class")}; return Files;`)(
    class {}, async (path: string) => { reads.push(path); return null; },
  );
  const files = new Files();
  files.root = "/";
  files.current = () => true;
  let pending: Promise<void> | undefined;
  files.show("etc/hosts", { spawn: (f: (cx: { notify(): void }) => Promise<void>) => { pending = f({ notify() {} }); } });
  await pending;
  expect(reads).toEqual(["/etc/hosts"]);
});

test("Files retries a remote Windows directory with PowerShell on that machine", async () => {
  const calls: { command: string; args: string[]; on: string }[] = [];
  const list = loadDirectory(async (command: string, args: string[], options: { on: string }) => {
    calls.push({ command, args, on: options.on });
    if (command === "sh") throw new Error("herdr.exec: cannot start sh: program not found");
    return { code: 0, stdout: '{"name":"中文.txt","dir":false}', stderr: "" };
  }, "linux");
  const path = "C:/O’Brien's $folder";
  expect(await list(path, "winvm")).toEqual([{ name: "中文.txt", dir: false }]);
  expect(calls.map(c => [c.command, c.on])).toEqual([["sh", "winvm"], ["powershell", "winvm"]]);
  expect(calls[0].args.at(-1)).toBe(path);
  expect(calls[1].args.at(-1)).toContain("'C:/O’’Brien''s $folder'");
  expect(calls[1].args.at(-1)).toContain("[Console]::OutputEncoding");
});

test("Files does not mask remote command failures with PowerShell", async () => {
  for (const failure of [new Error("connection lost"), new Error("cannot start sh: permission denied"), { code: 1, stdout: "", stderr: "folder denied" }]) {
    const calls: string[] = [];
    const list = loadDirectory(async (command: string) => {
      calls.push(command);
      if (failure instanceof Error) throw failure;
      return failure;
    }, "linux");
    await expect(list("/folder", "linuxvm")).rejects.toThrow(failure instanceof Error ? failure.message : failure.stderr);
    expect(calls).toEqual(["sh"]);
  }
});

test("Files keeps remote POSIX directory listings on sh", async () => {
  const calls: string[] = [];
  const list = loadDirectory(async (command: string) => {
    calls.push(command);
    return { code: 0, stdout: "d\0folder\0f\0file.txt\0", stderr: "" };
  }, "windows");
  expect(await list("/folder", "linuxvm")).toEqual([{ name: "folder", dir: true }, { name: "file.txt", dir: false }]);
  expect(calls).toEqual(["sh"]);
});

test("Files lists literal folder names, not shell expressions", async () => {
  const root = await mkdtemp(join(process.platform === "linux" ? "/var/tmp" : tmpdir(), "herdr-files-"));
  try {
    for (const name of ["Test Folder (ACME)", "O'Brien $folder; (ACME)", "O’Brien ‘quoted’ ‚low‛"]) {
      const folder = join(root, name);
      await mkdir(join(folder, "child"), { recursive: true });
      await writeFile(join(folder, "hello.txt"), "hello");
      const entries = await directory(folder, null);
      expect(entries.sort((a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name))).toEqual([
        { name: "child", dir: true }, { name: "hello.txt", dir: false },
      ]);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Files preserves Unicode names when listing and expanding folders", async () => {
  const root = await mkdtemp(join(tmpdir(), "herdr-files-unicode-"));
  try {
    const folder = "中文目录 O'Brien (测试)", file = "项目说明.txt", child = "子文件.txt";
    await mkdir(join(root, folder));
    await writeFile(join(root, file), "hello");
    await writeFile(join(root, folder, child), "hello");
    const entries = await directory(root, null);
    expect(entries).toHaveLength(2);
    expect(entries).toContainEqual({ name: folder, dir: true });
    expect(entries).toContainEqual({ name: file, dir: false });
    expect(await directory(join(root, folder), null)).toEqual([{ name: child, dir: false }]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Files follows directory links one level at a time", async () => {
  const root = await mkdtemp(join(tmpdir(), "herdr-files-links-"));
  try {
    const target = join(root, "versions");
    await mkdir(target);
    for (let minor = 1; minor <= 9; minor++) {
      await mkdir(join(target, `0.${minor}.0`));
    }
    await writeFile(join(target, "0.9.0", "STORY.md"), "story preview");
    await mkdir(join(root, ".hidden"));
    await writeFile(join(root, "ordinary.txt"), "ordinary");
    await symlink("versions", join(root, ".kb"), "dir");
    if (process.platform === "win32") await symlink(target, join(root, "junction"), "junction");
    await symlink(join(root, "ordinary.txt"), join(root, "file-link"), "file");
    await symlink(join(root, "missing"), join(root, "dangling"), "dir");
    // A cycle must be listed without recursively walking it.
    await symlink(target, join(target, "loop"), "dir");

    const entries = await directory(root, null);
    expect(entries).toHaveLength(process.platform === "win32" ? 7 : 6);
    if (process.platform === "win32") expect(entries).toContainEqual({ name: "junction", dir: true });
    expect(entries).toContainEqual({ name: ".kb", dir: true });
    expect(entries).toContainEqual({ name: "versions", dir: true });
    expect(entries).toContainEqual({ name: ".hidden", dir: true });
    expect(entries).toContainEqual({ name: "ordinary.txt", dir: false });
    expect(entries).toContainEqual({ name: "file-link", dir: false });
    expect(entries).toContainEqual({ name: "dangling", dir: false });
    const versions = await directory(join(root, ".kb"), null);
    expect(versions).toHaveLength(10);
    for (let minor = 1; minor <= 9; minor++) {
      expect(versions).toContainEqual({ name: `0.${minor}.0`, dir: true });
    }
    expect(versions).toContainEqual({ name: "loop", dir: true });
    expect(await directory(join(root, ".kb", "0.9.0"), null)).toEqual([{ name: "STORY.md", dir: false }]);
    expect(await readFile(join(root, ".kb", "0.9.0", "STORY.md"), "utf8")).toBe("story preview");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Files uses guest shell only for WSL or remote folders on Windows", async () => {
  for (const [platform, wsl, on, command] of [
    ["windows", null, null, "powershell"],
    ["windows", "Ubuntu", null, "sh"],
    ["windows", null, "remote", "sh"],
    ["linux", null, null, "sh"],
    ["macos", null, null, "sh"],
  ]) {
    const calls: [string, string[], unknown][] = [];
    const list = loadDirectory(
      async (name: string, args: string[], options: unknown) => {
        calls.push([name, args, options]);
        return { code: 0, stdout: name === "sh" ? "f\0note.txt\0" : '[{"name":"note.txt","dir":false}]', stderr: "" };
      }, platform as string, { wsl },
    );
    const path = "/home/O'Brien [literal]/中文";
    expect(await list(path, on)).toEqual([{ name: "note.txt", dir: false }]);
    expect(calls[0][0]).toBe(command);
    if (command === "sh") {
      expect(calls[0][1].at(-1)).toBe(path);
      expect(calls[0][2]).toEqual({ on });
    }
  }
});

function createFilesHarness(options: {
  centerLayout?: boolean;
  spaces?: any[];
  panes?: any[];
  focused?: any;
  files?: Record<string, string | null>;
} = {}) {
  const sharedStore = new Map<string, any>();
  const commandsRun: { name: string; args: any }[] = [];
  const editors: any[] = [];
  const spawned: Promise<any>[] = [];
  let activeSpaces = options.spaces ?? [
    { id: "s1", active: true, folder: "/repo", machine: null, tabs: [{ id: "t1", active: true }] },
  ];
  let activePanes = options.panes ?? [
    { pane: "p1", tab: "t1", cwd: "/repo/sub", focused: true },
  ];
  let activeFocused = options.focused ?? { pane: "p1", cwd: "/repo/sub" };
  const fileContents: Record<string, string | null> = { ...(options.files ?? {}) };

  const layoutObj = options.centerLayout === false
    ? { root: { id: "standalone", type: "block" } }
    : { root: { id: "work-mode", type: "stack", active: "chat", children: [{ id: "chat" }, { id: "main" }, { id: "diff" }] } };

  const makeEl = (tag: string) => {
    const el: any = { tag, idVal: null, childrenList: [], handlers: {} };
    const proxy: any = new Proxy(el, {
      get(target, prop: string) {
        if (prop in target) return target[prop];
        if (prop === "id") return (v: string) => { target.idVal = v; return proxy; };
        if (prop === "child") return (c: any) => { target.childrenList.push(c); return proxy; };
        if (prop === "children") return (cs: any[]) => { target.childrenList.push(...cs); return proxy; };
        if (prop === "when") return (cond: any, fn: (p: any) => any) => (cond ? fn(proxy) : proxy);
        if (prop === "on_click" || prop === "on_key_down") return (fn: any) => { target.handlers[prop] = fn; return proxy; };
        return () => proxy;
      },
    });
    return proxy;
  };

  const EditorState = {
    new(opts: any) {
      const state = { ...opts, released: false, release() { this.released = true; } };
      editors.push(state);
      return state;
    },
  };
  const Editor = { new(state: any) { return makeEl(`Editor(${state.language})`); } };
  const cx: any = {
    notify() {},
    focus_handle() { return { focus() {} }; },
    timer: { every() {}, after() {} },
    sleep: async () => {},
    spawn(fn: (cx: any) => Promise<any>) {
      let done = false;
      const p = fn(cx).finally(() => { done = true; });
      spawned.push(p);
      return { is_done: () => done };
    },
  };

  const Files = new Function(
    "View", "div", "svg", "v_flex", "h_flex", "Editor", "EditorState",
    "spaces", "panes", "focused", "exec", "readTextFile", "watchFolder",
    "layout", "run", "theme", "settings", "window", "props", "shared", "setShared",
    `${source.replace(/^import .*;$/gm, "").replace("export default class", "class")}; return Files;`,
  )(
    class {},
    () => makeEl("div"),
    (p: string) => makeEl(`svg:${p}`),
    () => makeEl("v_flex"),
    () => makeEl("h_flex"),
    Editor,
    EditorState,
    () => activeSpaces,
    () => activePanes,
    () => activeFocused,
    async (cmd: string, args: string[]) => {
      if (cmd === "sh") return { code: 0, stdout: "f\0a.ts\0f\0b.ts\0", stderr: "" };
      if (cmd === "git" && args.includes("--show-toplevel")) return { code: 0, stdout: "/repo\n", stderr: "" };
      if (cmd === "git" && args.includes("status")) return { code: 0, stdout: " M sub/a.ts\0", stderr: "" };
      return { code: 1, stdout: "", stderr: "" };
    },
    async (path: string) => (path in fileContents ? fileContents[path] : null),
    async () => { throw new Error("no watch in test"); },
    () => layoutObj,
    (name: string, args: any) => { commandsRun.push({ name, args }); },
    () => ({
      foreground: "#ffffff", background: "#111111", surface: "#181818", raised: "#222222",
      border: "#333333", hover: "#2a2a2a", selected: "#303030", muted: "#aaaaaa", dim: "#777777",
      accent: "#3b82f6", blocked: "#f59e0b", ansi1: "#ef4444", ansi2: "#22c55e", ansi3: "#eab308",
      ansi4: "#3b82f6", ansi5: "#a855f7", ansi6: "#06b6d4",
    }),
    () => ({ font_family: "JetBrains Mono", font_size: 13 }),
    () => ({ active: true, platform: "macos" }),
    () => ({ bare: true }),
    (k: string) => sharedStore.get(k),
    (k: string, v: any) => { sharedStore.set(k, v); },
  );

  const flush = async () => {
    while (spawned.length) {
      const batch = spawned.splice(0, spawned.length);
      await Promise.all(batch);
    }
  };

  return {
    Files,
    cx,
    sharedStore,
    commandsRun,
    editors,
    fileContents,
    flush,
    setState(next: { spaces?: any[]; panes?: any[]; focused?: any }) {
      if (next.spaces) activeSpaces = next.spaces;
      if (next.panes) activePanes = next.panes;
      if (next.focused) activeFocused = next.focused;
    },
  };
}

test("Clicking a file in Files opens a center Files tab instead of replacing the right sidebar", async () => {
  const h = createFilesHarness({
    files: {
      "/repo/sub/a.ts": "export const a = 1;\n",
      "/repo/sub/b.ts": "export const b = 2;\n",
    },
  });
  const sidebar = new h.Files();
  sidebar.init({ bare: true }, h.cx);
  await h.flush();

  sidebar.openFile("a.ts", h.cx);

  // Right sidebar keeps the file tree (does not open inline preview).
  expect(sidebar.file).toBeNull();
  expect(h.sharedStore.get("files.preview")).toMatchObject({
    root: "/repo/sub",
    on: null,
    path: "a.ts",
    mark: "M",
    space: "s1",
  });
  expect(h.commandsRun).toContainEqual({ name: "layout.select", args: { stack: "work-mode", child: "main" } });
  expect(h.commandsRun).toContainEqual({
    name: "tab.new",
    args: { name: "Files", mod: "files", props: { role: "preview", tab: true } },
  });

  // Focusing the newly created Files mod pane keeps the sidebar at /repo/sub instead of jumping to space.folder (/repo).
  h.setState({
    spaces: [{ id: "s1", active: true, folder: "/repo", machine: null, tabs: [{ id: "t1" }, { id: "t-files", active: true }] }],
    panes: [
      { pane: "p1", tab: "t1", cwd: "/repo/sub", focused: false },
      { pane: "p-files", tab: "t-files", mod: "files", focused: true },
    ],
    focused: { pane: "p-files" },
  });
  sidebar.render(h.cx);
  expect(sidebar.root).toBe("/repo/sub");

  // Center preview view loads the selected file into a read-only editor.
  const center = new h.Files();
  center.init({ role: "preview", tab: true }, h.cx);
  await h.flush();
  expect(center._previewView.code).toMatchObject({
    language: "js",
    readonly: true,
    value: "export const a = 1;\n",
  });
  expect(center._previewView.lineCount).toBe(2);

  // Clicking a second file reuses the open Files tab instead of opening a duplicate tab.
  h.commandsRun.length = 0;
  sidebar.openFile("b.ts", h.cx);
  expect(h.commandsRun).toContainEqual({ name: "layout.select", args: { stack: "work-mode", child: "main" } });
  expect(h.commandsRun).toContainEqual({ name: "tab.select", args: { id: "t-files" } });
  expect(h.commandsRun.some(c => c.name === "tab.new")).toBe(false);

  center.render(h.cx);
  await h.flush();
  expect(h.editors[0].released).toBe(true);
  expect(center._previewView.code).toMatchObject({
    language: "js",
    readonly: true,
    value: "export const b = 2;\n",
  });

  // Closing the center tab closes the tab and releases the editor state.
  h.commandsRun.length = 0;
  center._previewView.close(h.cx);
  expect(h.editors[1].released).toBe(true);
  expect(h.commandsRun).toEqual([{ name: "tab.close", args: {} }]);
});

test("Files keeps inline preview in standalone layouts without work-mode", async () => {
  const h = createFilesHarness({
    centerLayout: false,
    files: { "/repo/sub/a.ts": "hello\n" },
  });
  const sidebar = new h.Files();
  sidebar.init({ bare: true }, h.cx);
  await h.flush();

  sidebar.openFile("a.ts", h.cx);
  await h.flush();

  expect(sidebar.file).toBe("a.ts");
  expect(sidebar.code).toMatchObject({ language: "js", readonly: true, value: "hello\n" });
  expect(h.commandsRun).toEqual([]);
});

