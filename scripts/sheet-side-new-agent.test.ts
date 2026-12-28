import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

const spacesSrc = (await readFile(new URL("../defaults/mods/sheet-side/spaces.js", import.meta.url), "utf8"))
  .replace(/^import .*;\n/gm, "")
  .replace(/^export /gm, "");
const newSpaceSrc = (await readFile(new URL("../defaults/mods/sheet-side/new-space.js", import.meta.url), "utf8"))
  .replace(/^import .*;\n/gm, "")
  .replace(/^export /gm, "");
const newAgentSrc = (await readFile(new URL("../defaults/mods/sheet-side/new-agent.js", import.meta.url), "utf8"))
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

function findById(node: unknown, id: string): { id: string; nodes: unknown[]; clicks: ((e: unknown, cx: unknown) => void)[] } | null {
  if (!node || typeof node !== "object" && typeof node !== "function") return null;
  const st = STATES.get(node as object);
  if (!st) return null;
  if (st.id === id) return st;
  for (const child of st.nodes) {
    const found = findById(child, id);
    if (found) return found;
  }
  return null;
}

function harness({
  options = {} as Record<string, unknown>,
  spaces = [] as any[],
  panes = [] as any[],
  machines = [{ name: null, layout: "ready" }] as any[],
  agents = [{ key: "claude", name: "Claude Code", icon: "icons/claude.svg", tint: false, run: ["claude"], installed: true }, { key: "codex", name: "Codex", icon: "icons/codex.svg", tint: false, run: ["codex", "--no-daemon"], installed: true }],
  claudeSettings = null as string | null,
  homeDir = "/Users/dev",
  initialShared = {} as Record<string, unknown>,
  initialStorage = {} as Record<string, string>,
  execImpl = async (_cmd: string, _args: string[], _opts?: any) => ({ code: 0, stdout: `${homeDir}\0exact\0${homeDir}\0codes\0`, stderr: "" }),
  fetchImpl = undefined as ((url: string, opts?: any) => Promise<any>) | undefined,
} = {}) {
  const calls: unknown[][] = [];
  const closed: unknown[] = [];
  const tasks: Promise<void>[] = [];
  const storage = new Map<string, string>(Object.entries(initialStorage));
  const sharedStore = new Map<string, unknown>(Object.entries(initialShared));
  const makeState = (initial = "") => {
    let value = initial;
    const handlers = new Map<string, (e: unknown, cx: unknown) => void>();
    return {
      value: () => value,
      set_value: (v: string) => { value = v; },
      on: (ev: string, fn: (e: unknown, cx: unknown) => void) => handlers.set(ev, fn),
      focus() {},
      _trigger(ev: string, cx: unknown) { handlers.get(ev)?.({}, cx); },
    };
  };
  const cx = {
    focus_handle: () => ({ focus() {} }),
    notify() {},
    spawn(fn: (cx: unknown) => Promise<void>) { tasks.push(fn(cx)); },
    timer: { every() {}, after(_ms: number, fn: (cx: unknown) => void) { fn(cx); } },
  };
  let activeWorkMode = "main"; // Matches defaults/layouts/main.json startup state.
  const values = {
    div: element, svg: element, image: element, h_flex: element, v_flex: element,
    Scrollbar: { horizontal: () => element(), vertical: () => element(), new: () => element() },
    InputState: { new: (opts?: { value?: string }) => makeState(opts?.value ?? "") },
    Input: { new: () => element() },
    TextareaState: { new: (opts?: { value?: string }) => makeState(opts?.value ?? "") },
    Textarea: { new: () => element() },
    ScrollHandle: { new: () => ({ scroll_to_item() {}, content_size: () => ({ width: 0, height: 0 }), viewport_size: () => ({ width: 0, height: 0 }) }) },
    appHome: () => "/Users/dev/.config/herdr-app",
    checking: () => false,
    closeOverlay: (id: unknown) => closed.push(id),
    exec: execImpl,
    hc: async () => ({ code: 0, stdout: JSON.stringify({ machines: [] }), stderr: "" }),
    focused: () => null,
    home: () => homeDir,
    knownAgents: async () => agents,
    machines: () => machines,
    panes: () => panes,
    pickFiles: async () => null,
    pickFolder: async () => null,
    props: () => ({ overlay: "ov-agent", dialog: "new-agent", ...options }),
    readTextFile: async (path: string) => path.endsWith("settings.json") && path.includes(".claude") ? claudeSettings : null,
    recentSpaces: () => [],
    run: (...args: unknown[]) => {
      const [name, raw] = args as [string, any];
      if (name === "layout.select" && raw?.stack === "work-mode" && typeof raw?.child === "string") {
        activeWorkMode = raw.child;
      } else if (typeof name === "string" && name.startsWith("chat.") && activeWorkMode !== "chat") {
        throw new Error(`unknown command "${name}": chat mod is hidden (work-mode=${activeWorkMode})`);
      }
      calls.push(args);
    },
    settings: () => ({}),
    shared: (k: string) => sharedStore.has(k) ? sharedStore.get(k) : null,
    setShared: (k: string, v: unknown) => { sharedStore.set(k, v); },
    spaces: () => spaces,
    watchFolder: () => Promise.resolve([]),
    window: () => ({ platform: "macos" }),
    agents: () => [],
    layoutOptions: () => ({}),
    openOverlay() {},
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    },
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  };
  const mod = new Function(
    ...Object.keys(values),
    `${spacesSrc}\n${newSpaceSrc}\n${newAgentSrc}\nreturn { NewAgentDialog, buildAgentArgv, buildTaskText, breadcrumbs, parseClaudeSettings, recordSetup, removeSetup };`,
  )(...Object.values(values));
  const dialog = new mod.NewAgentDialog(options, cx);
  return {
    ...mod,
    dialog,
    reopen: (nextOptions = options) => new mod.NewAgentDialog(nextOptions, cx),
    cx,
    calls,
    closed,
    storage,
    sharedStore,
    settled: async () => { while (tasks.length) await Promise.all(tasks.splice(0)); },
  };
}

test("buildAgentArgv adds model, permission mode and effort flags per agent", () => {
  const h = harness();
  const claude = { key: "claude", run: ["claude"] };
  const codex = { key: "codex", run: ["codex", "--no-daemon"] };
  expect(h.buildAgentArgv(claude, { model: "cjadk/gemini-4-neon", mode: "bypassPermissions", effort: "high" }))
    .toEqual(["claude", "--model", "cjadk/gemini-4-neon", "--dangerously-skip-permissions", "--effort", "high"]);
  expect(h.buildAgentArgv(claude, { mode: "plan" }))
    .toEqual(["claude", "--permission-mode", "plan"]);
  expect(h.buildAgentArgv(codex, { model: "gpt-5", mode: "acceptEdits" }))
    .toEqual(["codex", "--no-daemon", "-m", "gpt-5", "--full-auto"]);
  expect(h.buildAgentArgv(codex, { mode: "bypassPermissions" }))
    .toEqual(["codex", "--no-daemon", "--dangerously-bypass-approvals-and-sandbox"]);
});

test("parseClaudeSettings reads default model and modelPicker options", () => {
  const h = harness();
  const parsed = h.parseClaudeSettings(JSON.stringify({
    model: "cjadk/gemini-4-neon",
    permissions: { defaultMode: "bypassPermissions" },
    modelPicker: { options: [{ model: "cjadk/gemini-4-neon", label: "cjadk/gemini 4 neon", description: "fast" }] },
  }));
  expect(parsed.defaultModel).toBe("cjadk/gemini-4-neon");
  expect(parsed.defaultMode).toBe("bypassPermissions");
  expect(parsed.models).toEqual([{ model: "cjadk/gemini-4-neon", label: "cjadk/gemini 4 neon", description: "fast" }]);
});

test("breadcrumbs splits unix paths cleanly and recordSetup deduplicates recents", () => {
  const h = harness();
  expect(h.breadcrumbs("/data00/codes/hctui")).toEqual([
    { label: "/", path: "/" },
    { label: "data00", path: "/data00" },
    { label: "codes", path: "/data00/codes" },
    { label: "hctui", path: "/data00/codes/hctui" },
  ]);
  const a = { machine: "devbox", cwd: "/data00/codes/hctui", agent: "claude", model: "m1", mode: "bypassPermissions", effort: "" };
  const b = { machine: "", cwd: "/Users/dev/codes/app", agent: "codex", model: "", mode: "", effort: "" };
  let list = h.recordSetup([], a);
  list = h.recordSetup(list, b);
  list = h.recordSetup(list, a);
  expect(list.map((x: any) => x.cwd)).toEqual(["/data00/codes/hctui", "/Users/dev/codes/app"]);
  expect(h.removeSetup(list, a).map((x: any) => x.cwd)).toEqual(["/Users/dev/codes/app"]);
});

test("starting in an existing space opens tab.new and records the recent setup", async () => {
  const h = harness({
    spaces: [{ id: "s1", name: "herdr-app", folder: "/Users/dev/codes/herdr-app", machine: null, active: true, tabs: [] }],
    claudeSettings: JSON.stringify({ model: "cjadk/gemini-4-neon", modelPicker: { options: [{ model: "cjadk/gemini-4-neon", label: "cjadk/gemini 4 neon" }] } }),
  });
  await h.settled();
  h.dialog.prompt = "Fix sidebar spacing";
  h.dialog.model = "cjadk/gemini-4-neon";
  h.dialog.mode = "bypassPermissions";
  h.dialog.start(h.cx);
  await h.settled();

  expect(h.closed).toEqual(["ov-agent"]);
  expect(h.calls).toEqual([
    [
      "tab.new",
      {
        space: "s1",
        folder: "/Users/dev/codes/herdr-app",
        argv: ["claude", "--model", "cjadk/gemini-4-neon", "--dangerously-skip-permissions"],
        task: "Fix sidebar spacing",
      },
    ],
    ["layout.select", { stack: "work-mode", child: "chat" }],
    ["chat.focus"],
  ]);
  const saved = JSON.parse(h.storage.get("new-agent.recents") ?? "[]");
  expect(saved.length).toBe(1);
  expect(saved[0].cwd).toBe("/Users/dev/codes/herdr-app");
  expect(saved[0].mode).toBe("bypassPermissions");
});

test("starting on remote devbox in a new folder calls space.new and resolves remote HOME", async () => {
  const h = harness({
    options: { machine: "devbox" },
    machines: [{ name: null, layout: "ready" }, { name: "devbox", layout: "ready" }],
    execImpl: async (_cmd, _args, opts) => {
      expect(opts?.on).toBe("devbox");
      return { code: 0, stdout: "/home/tiger\0exact\0/home/tiger\0codes\0", stderr: "" };
    },
  });
  await h.settled();
  h.dialog.navigateTo("/data00/codes/hctui", h.cx);
  await h.settled();
  h.dialog.prompt = "Review PR";
  h.dialog.start(h.cx);
  await h.settled();

  expect(h.calls).toEqual([
    [
      "space.new",
      {
        machine: "devbox",
        folder: "/data00/codes/hctui",
        argv: ["claude"],
        task: "Review PR",
      },
    ],
    ["layout.select", { stack: "work-mode", child: "chat" }],
    ["chat.focus"],
  ]);
});

test("reopening NewAgentDialog restores the last selected permission mode", async () => {
  const theme = new Proxy({}, { get: () => "#ffffff" });
  const h = harness();
  await h.settled();
  expect(h.dialog.mode).toBe("");

  // Click the bypassPermissions pill in the rendered tree
  const tree = h.dialog.render(theme);
  const bypassBtn = findById(tree, "na-mode-bypassPermissions");
  expect(bypassBtn).not.toBeNull();
  bypassBtn!.clicks[0]({}, h.cx);
  expect(h.dialog.mode).toBe("bypassPermissions");
  expect(h.sharedStore.get("new-agent.mode")).toBe("bypassPermissions");

  // Reopen the dialog (simulating a fresh overlay instance) -> mode is restored
  const second = h.reopen();
  await h.settled();
  expect(second.mode).toBe("bypassPermissions");

  // Explicitly choosing "跟随默认" ("") saves empty string and overrides prior selection
  const secondTree = second.render(theme);
  const defaultBtn = findById(secondTree, "na-mode-default");
  expect(defaultBtn).not.toBeNull();
  defaultBtn!.clicks[0]({}, h.cx);
  expect(second.mode).toBe("");
  expect(h.sharedStore.get("new-agent.mode")).toBe("");

  const third = h.reopen();
  await h.settled();
  expect(third.mode).toBe("");
});

test("starting an agent saves its permission mode and falls back safely for incompatible agents", async () => {
  const h = harness({
    spaces: [{ id: "s1", name: "app", folder: "/Users/dev/codes/app", machine: null, active: true, tabs: [] }],
  });
  await h.settled();
  h.dialog.mode = "plan";
  h.dialog.start(h.cx);
  await h.settled();
  expect(h.sharedStore.get("new-agent.mode")).toBe("plan");

  // Reopen on a machine that only has Codex (which does not support "plan")
  const codexOnly = harness({
    agents: [{ key: "codex", name: "Codex", icon: "icons/codex.svg", tint: false, run: ["codex", "--no-daemon"], installed: true }],
    initialShared: { "new-agent.mode": "plan" },
  });
  await codexOnly.settled();
  expect(codexOnly.dialog.mode).toBe("");
  // Saved Claude preference is not overwritten just by opening on a Codex-only machine
  expect(codexOnly.sharedStore.get("new-agent.mode")).toBe("plan");

  // Starting an agent without permission modes preserves the saved permission mode
  const customOnly = harness({
    agents: [{ key: "aider", name: "Aider", icon: "icons/agent.svg", tint: true, run: ["aider"], installed: true }],
    initialShared: { "new-agent.mode": "bypassPermissions" },
  });
  await customOnly.settled();
  expect(customOnly.dialog.mode).toBe("");
  customOnly.dialog.start(customOnly.cx);
  await customOnly.settled();
  expect(customOnly.sharedStore.get("new-agent.mode")).toBe("bypassPermissions");
});

test("recentFolders puts recently used projects before open spaces and cuts at twelve", async () => {
  const spaces = Array.from({ length: 13 }, (_, i) => ({
    id: `s${i}`, name: `p${i}`, folder: `/data00/codes/p${i}`, machine: "devbox", active: i === 0, tabs: [],
  }));
  const h = harness({
    options: { machine: "devbox" },
    machines: [{ name: null, layout: "ready" }, { name: "devbox", layout: "ready" }],
    spaces,
    initialStorage: {
      "new-agent.recents": JSON.stringify([
        { machine: "devbox", cwd: "/data00/codes/latest", agent: "claude" },
        { machine: "devbox", cwd: "/data00/codes/older", agent: "claude" },
      ]),
    },
  });
  await h.settled();
  const dirs = h.dialog.recentFolders();
  expect(dirs.slice(0, 2).map((d: any) => d.path)).toEqual(["/data00/codes/latest", "/data00/codes/older"]);
  expect(dirs.length).toBe(12);
});

test("a failed worktree launch keeps the dialog open and preserves the draft and recents", async () => {
  const h = harness({
    spaces: [{ id: "s1", name: "app", folder: "/Users/dev/codes/app", machine: null, active: true, tabs: [] }],
    execImpl: async (cmd) => {
      if (cmd === "git") return { code: 1, stdout: "", stderr: "not a git repo" };
      return { code: 0, stdout: "/Users/dev\0exact\0/Users/dev/codes\0app\0", stderr: "" };
    },
  });
  await h.settled();
  h.dialog.folderText = "/Users/dev/codes/app";
  h.dialog.inWorktree = true;
  h.dialog.prompt = "Fix login";
  h.dialog.start(h.cx);
  await h.settled();

  expect(h.calls).toEqual([]);
  expect(h.closed).toEqual([]);
  expect(h.dialog.error).toContain("不是 Git");
  expect(h.dialog.prompt).toBe("Fix login");
  expect(h.storage.get("new-agent.recents") ?? null).toBeNull();
});

test("reopening NewAgentDialog restores the last selected model and effort instead of falling back to settings default", async () => {
  const theme = new Proxy({}, { get: () => "#ffffff" });
  const h = harness({
    claudeSettings: JSON.stringify({
      model: "astergate/deepseek",
      modelPicker: {
        options: [
          { model: "astergate/deepseek", label: "DeepSeek" },
          { model: "cjadk/gemini-4-neon", label: "Gemini 4 Neon" },
        ],
      },
    }),
  });
  await h.settled();
  expect(h.dialog.model).toBe("");
  expect(h.dialog.effort).toBe("");

  // Open the model panel and choose Gemini 4 Neon + High effort
  h.dialog.modelOpen = true;
  const tree = h.dialog.render(theme);
  const opt1 = findById(tree, "na-model-opt-1");
  const effortHigh = findById(tree, "na-effort-high");
  expect(opt1).not.toBeNull();
  expect(effortHigh).not.toBeNull();
  opt1!.clicks[0]({}, h.cx);
  effortHigh!.clicks[0]({}, h.cx);
  expect(h.dialog.model).toBe("cjadk/gemini-4-neon");
  expect(h.dialog.effort).toBe("high");

  // Reopen -> restores Gemini 4 Neon + High instead of astergate/deepseek
  const second = h.reopen();
  await h.settled();
  expect(second.model).toBe("cjadk/gemini-4-neon");
  expect(second.effort).toBe("high");

  // Explicitly picking "跟随模型配置" and "默认" effort overrides saved preferences
  second.modelOpen = true;
  const secondTree = second.render(theme);
  findById(secondTree, "na-model-default")!.clicks[0]({}, h.cx);
  findById(secondTree, "na-effort-default")!.clicks[0]({}, h.cx);
  const third = h.reopen();
  await h.settled();
  expect(third.model).toBe("");
  expect(third.effort).toBe("");
});

test("model and effort memory is scoped per machine and agent, with fallback to recents", async () => {
  const theme = new Proxy({}, { get: () => "#ffffff" });
  const h = harness({
    machines: [{ name: null, layout: "ready" }, { name: "devbox", layout: "ready" }],
    initialStorage: {
      "new-agent.recents": JSON.stringify([
        { machine: "devbox", cwd: "/data00/codes/app", agent: "claude", model: "cjadk/gemini-4-neon", mode: "", effort: "medium" },
        { machine: "", cwd: "/Users/dev/codes/app", agent: "claude", model: "claude-opus-4-6", mode: "", effort: "high" },
      ]),
    },
  });
  await h.settled();
  // Local machine restores from local recent history
  expect(h.dialog.model).toBe("claude-opus-4-6");
  expect(h.dialog.effort).toBe("high");

  // Switching to remote devbox restores devbox's recent model & effort
  h.dialog.switchMachine("devbox", h.cx);
  await h.settled();
  expect(h.dialog.model).toBe("cjadk/gemini-4-neon");
  expect(h.dialog.effort).toBe("medium");

  // Switching agent to Codex uses Codex's own model slot without clobbering Claude's
  h.dialog.modelOpen = true;
  let tree = h.dialog.render(theme);
  findById(tree, "na-agent-codex")!.clicks[0]({}, h.cx);
  expect(h.dialog.model).toBe("");
  expect(h.dialog.effort).toBe("");

  h.dialog.modelFilter = "gpt-5";
  tree = h.dialog.render(theme);
  findById(tree, "na-model-typed")!.clicks[0]({}, h.cx);
  expect(h.dialog.model).toBe("gpt-5");

  // Switching back to Claude restores Claude's model & effort on devbox
  h.dialog.modelOpen = true;
  tree = h.dialog.render(theme);
  findById(tree, "na-agent-claude")!.clicks[0]({}, h.cx);
  expect(h.dialog.model).toBe("cjadk/gemini-4-neon");
  expect(h.dialog.effort).toBe("medium");
});


test("starting with a ~ folder on a remote whose HOME resolve fails errors instead of launching a literal ~ path", async () => {
  let printfCalls = 0;
  const h = harness({
    options: { machine: "devbox" },
    machines: [{ name: null, layout: "ready" }, { name: "devbox", layout: "ready" }],
    execImpl: async (_cmd, args) => {
      if (args[2] === "dirs") return { code: 0, stdout: "/home/tiger\0exact\0/home/tiger\0codes\0", stderr: "" };
      printfCalls++;
      if (printfCalls === 1) return { code: 0, stdout: "/home/tiger", stderr: "" };
      return { code: 1, stdout: "", stderr: "no route to host" };
    },
  });
  await h.settled();
  // Force start() to resolve the remote HOME again, and make that resolve fail.
  delete h.dialog.homes["devbox"];
  h.dialog.folderText = "~/codes";
  h.dialog.start(h.cx);
  await h.settled();

  expect(h.calls).toEqual([]);
  expect(h.closed).toEqual([]);
  expect(h.dialog.error).toContain("no route to host");
});

test("changing mode while a remote launch is pending records the mode that was launched", async () => {
  let printfCalls = 0;
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  const h = harness({
    options: { machine: "devbox" },
    machines: [{ name: null, layout: "ready" }, { name: "devbox", layout: "ready" }],
    execImpl: async (_cmd, args, _opts) => {
      if (args[2] === "dirs") return { code: 0, stdout: "/home/tiger\0exact\0/home/tiger\0codes\0", stderr: "" };
      printfCalls++;
      if (printfCalls === 1) return { code: 0, stdout: "/home/tiger", stderr: "" };
      await gate;
      return { code: 0, stdout: "/home/tiger", stderr: "" };
    },
  });
  await h.settled();
  // Force start() to resolve the remote HOME again, then switch mode mid-flight.
  delete h.dialog.homes["devbox"];
  h.dialog.folderText = "~/codes";
  h.dialog.mode = "plan";
  h.dialog.start(h.cx);
  h.dialog.mode = "bypassPermissions";
  release();
  await h.settled();

  expect(h.calls).toEqual([
    [
      "space.new",
      { machine: "devbox", folder: "/home/tiger/codes", argv: ["claude", "--permission-mode", "plan"] },
    ],
    ["layout.select", { stack: "work-mode", child: "chat" }],
    ["chat.focus"],
  ]);
  const saved = JSON.parse(h.storage.get("new-agent.recents") ?? "[]");
  expect(saved[0].mode).toBe("plan");
});


test("new agent opens Claude/Codex in Chat view by default without a dialog Chat/Terminal toggle", async () => {
  const theme = new Proxy({}, { get: () => "#ffffff" });
  const h = harness({
    spaces: [{ id: "s1", name: "herdr-app", folder: "/Users/dev/codes/herdr-app", machine: null, active: true, tabs: [] }],
  });
  await h.settled();
  const tree = h.dialog.render(theme);
  expect(findById(tree, "na-ui-mode")).toBeNull();
  expect(findById(tree, "na-ui-chat")).toBeNull();
  expect(findById(tree, "na-ui-terminal")).toBeNull();

  h.dialog.prompt = "Fix spacing";
  h.dialog.attachments = ["/tmp/a.png"];
  h.dialog.start(h.cx);
  await h.settled();
  expect(h.closed).toEqual(["ov-agent"]);
  expect(h.calls).toEqual([
    ["tab.new", { space: "s1", folder: "/Users/dev/codes/herdr-app", argv: ["claude"], task: "Fix spacing\n\n/tmp/a.png" }],
    ["layout.select", { stack: "work-mode", child: "chat" }],
    ["chat.focus"],
  ]);
  expect(h.sharedStore.get("work.mode")).toBe("chat");
  expect(h.sharedStore.get("chat.preferNextTab")).toMatchObject({
    spaceId: "s1",
    machine: null,
  });
  expect(h.sharedStore.get("chat.pendingLaunch")).toMatchObject({
    text: "Fix spacing",
    formattedText: "Fix spacing\n\n/tmp/a.png",
    attachments: ["/tmp/a.png"],
    provider: "claude",
    spaceId: "s1",
    machine: null,
    knownTerminals: [],
  });
});

test("non-Claude/Codex agents launch directly into Terminal view", async () => {
  const h = harness({
    spaces: [{ id: "s1", name: "herdr-app", folder: "/Users/dev/codes/herdr-app", machine: null, active: true, tabs: [] }],
    agents: [
      { key: "claude", name: "Claude Code", icon: "icons/claude.svg", tint: false, run: ["claude"], installed: true },
      { key: "pi", name: "Pi", icon: "icons/pi.svg", tint: true, run: ["pi"], installed: true },
    ],
    initialShared: { "work.mode": "chat" },
  });
  await h.settled();
  h.dialog.agentKey = "pi";
  h.dialog.prompt = "Hello";
  h.dialog.start(h.cx);
  await h.settled();
  expect(h.calls).toEqual([
    ["tab.new", { space: "s1", folder: "/Users/dev/codes/herdr-app", argv: ["pi"], task: "Hello" }],
    ["layout.select", { stack: "work-mode", child: "main" }],
  ]);
  expect(h.sharedStore.get("work.mode")).toBe("main");
  expect(h.sharedStore.get("chat.preferNextTab")).toBeUndefined();
  expect(h.sharedStore.get("chat.pendingLaunch")).toBeUndefined();
});

test("new agent dynamically fetches GET /v1/models when Claude settings configure a gateway", async () => {
  const fetched: { url: string; headers: Record<string, string> }[] = [];
  const h = harness({
    claudeSettings: JSON.stringify({
      model: "cjadk/gemini-4-neon",
      apiKeyHelper: "cat astergate.key",
      env: { ANTHROPIC_BASE_URL: "http://10.37.127.89:8080" },
      modelPicker: {
        options: [
          { model: "cjadk/gemini-4-neon", label: "Gemini 4 Neon", description: "AsterGate · cjadk/gemini-4-neon" },
          { model: "cjadk/old-model", label: "Old Model" },
        ],
      },
    }),
    execImpl: async (cmd, args) => {
      if (cmd === "sh" && args[0] === "-c" && args[1] === "cat astergate.key") {
        return { code: 0, stdout: "gw-key-xyz\n", stderr: "" };
      }
      return { code: 0, stdout: "/Users/dev\0exact\0/Users/dev\0codes\0", stderr: "" };
    },
    fetchImpl: async (url, opts) => {
      fetched.push({ url, headers: opts?.headers ?? {} });
      return {
        ok: true,
        text: async () => JSON.stringify({
          data: [
            { id: "cjadk/gemini-4-helium", display_name: "cjadk/gemini-4-helium", owned_by: "astergate" },
            { id: "cjadk/gemini-4-neon", display_name: "cjadk/gemini-4-neon", owned_by: "astergate" },
          ],
        }),
      };
    },
  });
  await h.settled();

  expect(fetched).toHaveLength(1);
  expect(fetched[0].url).toBe("http://10.37.127.89:8080/v1/models?limit=1000");
  expect(fetched[0].headers["x-api-key"]).toBe("gw-key-xyz");
  expect(h.dialog.modelOptions().map((o: any) => o.model)).toEqual([
    "cjadk/gemini-4-helium",
    "cjadk/gemini-4-neon",
  ]);
  expect(h.dialog.modelOptions()[1].label).toBe("Gemini 4 Neon");
});
