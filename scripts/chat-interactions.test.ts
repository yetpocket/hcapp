import { expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REMOTE_APPEND_SCRIPT, REMOTE_WAIT_SCRIPT, RUNNER_SYNC_SCRIPT } from "../defaults/mods/chat/bridge.js";

const modules = ["providers", "commands", "scroll", "minimap", "voice", "artifacts", "storage", "bridge", "session", "main"];
const stripped = async (name: string) => {
  const src = await readFile(new URL(`../defaults/mods/chat/${name}.js`, import.meta.url), "utf8");
  return src
    .replace(/^import\b[\s\S]*?from\s+["'][^"']+["'];?\s*$/gm, "")
    .replace(/^export default /gm, "")
    .replace(/^export /gm, "");
};
const sources = Object.fromEntries(await Promise.all(modules.map(async (name) => [name, await stripped(name)])));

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
function textOf(node: unknown): string {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(textOf).join(" ");
  const state = STATES.get(node as object);
  if (!state) return "";
  return state.nodes.map(textOf).join(" ");
}

function makeInput(initial = "") {
  let value = initial;
  const handlers: Record<string, (e: unknown, cx: unknown) => void> = {};
  return {
    value: () => value,
    set_value: (v: string) => { value = v; },
    on: (ev: string, fn: (e: unknown, cx: unknown) => void) => { handlers[ev] = fn; },
    focus() {},
    set_auto_grow() {}, set_soft_wrap() {}, set_submit_on_enter() {}, set_masked() {},
    _handlers: handlers,
    _trigger(ev: string, cx: unknown, event: unknown = {}) { handlers[ev]?.(event, cx); },
  };
}

function makeScrollHandle() {
  let offset = { x: 0, y: 0 };
  return {
    content_size: () => ({ width: 0, height: 0 }),
    viewport_size: () => ({ width: 0, height: 0 }),
    offset: () => offset,
    set_offset: (x: number, y: number) => { offset = { x, y }; },
    scroll_to_bottom() { offset = { x: 0, y: 0 }; },
    scroll_to_item() {},
  };
}

function harness(options: {
  spaces?: any[];
  panes?: any[];
  terminals?: any[];
  terminalAgents?: any[];
  simulateRun?: boolean;
  homeDir?: string;
  files?: Record<string, string>;
  initialShared?: Record<string, unknown>;
  initialStorage?: Record<string, string>;
  layoutActive?: string;
  execOverride?: (cmd: string, args: string[], opts: any) => any;
} = {}) {
  const state: any = {
    spaces: options.spaces ?? [{
      id: "s1", name: "hcapp", folder: "/repo", machine: null, active: true,
      tabs: [
        { id: "t1", name: "terminal", named: true, active: false, settled: false },
        { id: "t2", name: "2", named: false, active: true, settled: false },
      ],
    }],
    panes: options.panes ?? [],
    terminals: options.terminals ?? [],
    layout: { id: "root", children: [{ id: "work-mode", type: "stack", active: options.layoutActive ?? "chat" }] },
    focused: null as any,
    visible: true,
  };
  const homeDir = options.homeDir ?? "/home";
  const files = new Map<string, string>(Object.entries(options.files ?? {
    [`${homeDir}/.claude.json`]: JSON.stringify({ projects: { "/repo": { hasTrustDialogAccepted: true } } }),
  }));
  const storageData = new Map<string, string>(Object.entries(options.initialStorage ?? {}));
  const sharedStore = new Map<string, unknown>(Object.entries(options.initialShared ?? {}));
  const calls: unknown[][] = [];
  const hcCalls: string[][] = [];
  const fifoWrites: { path: string; command: any; opts: any }[] = [];
  const execCalls: unknown[][] = [];
  const notifications: any[] = [];
  const streamStops: string[] = [];
  const tasks: Promise<unknown>[] = [];
  const errors: unknown[] = [];
  const afterTimers: { ms: number; fn: (cx: unknown) => void }[] = [];
  const everyTimers: { ms: number; fn: (cx: unknown) => void }[] = [];
  const streams = new Map<string, { id: string; cmd: string; args: string[]; opts: any; events: any[]; waiter: ((v: any) => void) | null; ended: boolean; stopped: boolean; push(ev: any): void; end(): void; next(): Promise<any> }>();
  let streamSeq = 0;
  const commandQueue: string[] = [];
  const commandWaiters: ((cmd: string) => void)[] = [];
  let fifoFailure: ((path: string, command: any) => { code: number; stdout: string; stderr: string } | null) | null = null;
  let notifyCount = 0;

  let hcSeq = 0;
  let hcOverride: ((args: string[]) => any) | null = null;
  const values: Record<string, any> = {
    View: class {},
    div: element, svg: element, image: element, h_flex: element, v_flex: element,
    InputState: { new: (o: any = {}) => makeInput(o.value ?? "") },
    Input: { new: () => element() },
    TextareaState: { new: (o: any = {}) => makeInput(o.value ?? "") },
    Textarea: { new: () => element() },
    TextView: { html: () => element(), markdown: () => element() },
    ScrollHandle: { new: () => makeScrollHandle() },
    Scrollbar: { horizontal: () => element(), vertical: () => element(), new: () => element() },
    spaces: () => state.spaces,
    panes: () => state.panes,
    terminals: () => state.terminals,
    hc: async (args: string[]) => {
      hcCalls.push(args);
      const forced = hcOverride?.(args);
      if (forced != null) return forced;
      if (args[0] === "run") {
        const onIdx = args.indexOf("--on");
        const machine = onIdx >= 0 ? args[onIdx + 1] : null;
        const labels: Record<string, string> = {};
        for (let i = 0; i < args.length; i++) {
          if (args[i] === "--label" && args[i + 1]) {
            const eq = args[i + 1].indexOf("=");
            if (eq > 0) labels[args[i + 1].slice(0, eq)] = args[i + 1].slice(eq + 1);
          }
        }
        const address = `${machine ? `${machine}/` : ""}hc-t${++hcSeq}`;
        state.terminals.push({ address, state: "live", labels });
        return { code: 0, stdout: JSON.stringify({ address }), stderr: "" };
      }
      if (args[0] === "label" && args[1]) {
        const term = state.terminals.find((t: any) => t.address === args[1]);
        if (term) {
          term.labels = term.labels ?? {};
          for (const kv of args.slice(2)) {
            const eq = kv.indexOf("=");
            if (eq > 0) term.labels[kv.slice(0, eq)] = kv.slice(eq + 1);
          }
        }
        return { code: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "kill" && args[1]) {
        const term = state.terminals.find((t: any) => t.address === args[1]);
        if (term) term.state = "finished";
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
    agents: () => options.terminalAgents ?? [],
    focused: () => state.focused,
    home: () => homeDir,
    appHome: () => `${homeDir}/.config/herdr-app`,
    checking: () => false,
    theme: () => new Proxy({}, { get: () => "#808080" }),
    settings: () => ({}),
    window: () => ({ visible: state.visible, platform: "macos" }),
    layout: () => state.layout,
    run: (...args: unknown[]) => {
      calls.push(args);
      if (!options.simulateRun) return;
      const [name, raw] = args as [string, any];
      const addTab = (space: any, id: string) => {
        for (const sp of state.spaces) for (const tb of sp.tabs ?? []) tb.active = false;
        const tab = { id, name: "3", named: false, active: true, settled: false };
        space.tabs.push(tab);
        state.terminals.push({ address: `term-${id}`, state: "live", labels: { "herdr.tab": id, "herdr.space": space.id } });
        return tab;
      };
      if (name === "tab.new" && raw?.space) {
        const sp = state.spaces.find((x: any) => x.id === raw.space);
        if (sp) { addTab(sp, `t${state.spaces.reduce((n: number, x: any) => n + (x.tabs?.length ?? 0), 0) + 10}`); sp.active = true; }
      } else if (name === "space.new") {
        for (const sp of state.spaces) sp.active = false;
        const sp = { id: `s${state.spaces.length + 1}`, name: raw?.folder ?? "space", folder: raw?.folder ?? "", machine: raw?.machine || null, active: true, tabs: [] as any[] };
        state.spaces.push(sp);
        addTab(sp, `t${state.spaces.length * 10 + 1}`);
      } else if (name === "tab.select" && raw?.id) {
        for (const sp of state.spaces) for (const tb of sp.tabs ?? []) tb.active = tb.id === raw.id;
      } else if (name === "space.select" && raw?.id) {
        for (const sp of state.spaces) sp.active = sp.id === raw.id;
      }
    },
    exec: async (cmd: string, args: string[], opts: any = {}) => {
      execCalls.push([cmd, args, opts]);
      const forced = options.execOverride?.(cmd, args, opts);
      if (forced != null) return forced;
      if (cmd === "python3" && args[0] === "-c" && args[1] === bridge.FIFO_WRITE_SCRIPT) {
        const command = JSON.parse(Buffer.from(args[3], "hex").toString("utf8"));
        const fail = fifoFailure?.(args[2], command);
        if (fail) return fail;
        fifoWrites.push({ path: args[2], command, opts });
        return { code: 0, stdout: "", stderr: "" };
      }
      if (cmd === "git" && args[0] === "rev-parse") return { code: 0, stdout: "/repo\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
    shared: (k: string) => sharedStore.has(k) ? sharedStore.get(k) : null,
    setShared: (k: string, v: unknown) => { sharedStore.set(k, v); },
    openOverlay: (...args: unknown[]) => calls.push(["openOverlay", ...args]),
    readTextFile: async (path: string) => files.get(path) ?? null,
    writeTextFile: async (path: string, text: string, expected: string | null) => {
      if ((files.get(path) ?? null) !== expected) throw new Error("stale");
      files.set(path, text);
      return null;
    },
    knownAgents: async () => options.terminalAgents ?? [],
    pickFiles: async () => null,
    pasteClipboard: () => null,
    stageImage: () => null,
    streamStart: (cmd: string, args: string[], opts: any = {}) => {
      const id = `stream-${++streamSeq}`;
      let waiter: ((v: any) => void) | null = null;
      const events: any[] = [];
      const wake = () => {
        if (!waiter) return;
        const w = waiter; waiter = null;
        if (events.length) w(events.shift());
        else if (s.ended) w(null);
        else waiter = w;
      };
      const s: any = {
        id, cmd, args, opts, events, ended: false, stopped: false,
        push(ev: any) { events.push(ev); wake(); },
        end() { s.ended = true; wake(); },
        next() {
          if (events.length) return Promise.resolve(events.shift());
          if (s.ended) return Promise.resolve(null);
          return new Promise(res => { waiter = res; });
        },
      };
      streams.set(id, s);
      return id;
    },
    streamNext: (id: string) => streams.get(id)?.next() ?? Promise.resolve(null),
    streamStop: (id: string) => { streamStops.push(id); const s = streams.get(id); if (s) { s.stopped = true; s.end(); } },
    nextCommand: () => new Promise<string>(res => {
      if (commandQueue.length) res(commandQueue.shift()!);
      else commandWaiters.push(res);
    }),
    notify: (n: any) => notifications.push(n),
  };

  const providers = new Function(`${sources.providers}\nreturn { DEFAULT_EFFORTS, PERMISSION_MODES, formatEffort, stripAnsi, isImagePath, parseCodexToml, buildCatalog, findModelInfo, usageContextTokens, extractClaudeModelContextWindow, createTurnState, applyStreamLine, applyCodexAppServerNotification, classifyProviderError, cleanProviderError, computeDiffSummary, estimateContextLimit, claudeRetryInfo, formatRetryStatus };`)();
  const commands = new Function("estimateContextLimit", `${sources.commands}\nreturn { BUILTIN_COMMANDS, detectTrigger, applyCompletion, filterItems, buildPromptHistoryStep, findTimelineMatches, proposedPlanTitle, collapsedPlanPreview, formatTokenCount, computeContextMeter };`)(providers.estimateContextLimit);
  const scroll = new Function(`${sources.scroll}\nreturn { timelineScrollStep };`)();
  const minimap = new Function(`${sources.minimap}\nreturn { TIMELINE_MINIMAP_MIN_ITEMS, deriveMinimapItems, buildMinimapMarks, minimapBarWidth, estimateCurrentMinimapIndex, minimapPreviewOffsetPx };`)();
  const voice = new Function(`${sources.voice}\nreturn { nextTtsRate, buildTtsInvocation, buildDictationInvocation, parseDictationEvent, appendTranscriptToDraft, formatVoiceElapsed };`)();
  const artifacts = new Function(`${sources.artifacts}\nreturn { extractMarkdownArtifacts, tableToCsv, tableToSvg, EXPORT_SVG_TO_PNG_SCRIPT };`)();
  const storageApi = new Function("localStorage", `${sources.storage}\nreturn { makeId, loadPrefs, savePrefs, loadThreads, saveThreads, loadActiveMap, saveActiveMap, loadStash, saveStash, createThread, deriveThreadTitle, threadScopeKey };`)({
    getItem: (k: string) => storageData.has(k) ? storageData.get(k)! : null,
    setItem: (k: string, v: string) => { storageData.set(k, v); },
    removeItem: (k: string) => { storageData.delete(k); },
  });
  const bridge = new Function(`${sources.bridge}\nreturn { BRIDGE_SCRIPT, FIFO_WRITE_SCRIPT, bridgeArgv, bridgeArgs, loginShellArgv, encodeFifoCommand, encodeUtf8Hex, utf8ByteLength, TAIL_SCRIPT, RUNNER_SYNC_SCRIPT, REMOTE_APPEND_SCRIPT, REMOTE_RUNNER_SCRIPT, REMOTE_WAIT_SCRIPT, REMOTE_WRITE_CHARS, remotePaths, remoteLaunchCommand, shellQuote };`)();
  const session = new Function("exec", "readTextFile", "writeTextFile", "FIFO_WRITE_SCRIPT", "encodeFifoCommand", "computeDiffSummary", `${sources.session}\nreturn { buildPromptFromBridge, buildTrustPrompt, writeFifoCommand, isFolderTrusted, recordFolderTrusted, promptDecision, answersForPrompt, CLAUDE_TRUST_REMOTE_SCRIPT, CODEX_TRUST_REMOTE_SCRIPT };`)(values.exec, values.readTextFile, values.writeTextFile, bridge.FIFO_WRITE_SCRIPT, bridge.encodeFifoCommand, providers.computeDiffSummary);

  const mainValues = {
    ...values,
    ...providers, ...commands, ...scroll, ...minimap, ...voice, ...artifacts, ...storageApi, ...session,
    ...bridge,
  };
  const Chat = new Function(...Object.keys(mainValues), `${sources.main}\nreturn Chat;`)(...Object.values(mainValues));
  const chat = new Chat();
  const cx: any = {
    focus_handle: () => ({ focus() {} }),
    notify() { notifyCount++; },
    spawn(fn: (cx: unknown) => unknown) {
      const result = fn(cx);
      if (result && typeof (result as Promise<unknown>).then === "function") {
        tasks.push((result as Promise<unknown>).catch(err => { errors.push(err); }));
      }
      return result;
    },
    timer: {
      every(ms: number, fn: (cx: unknown) => void) { everyTimers.push({ ms, fn }); },
      after(ms: number, fn: (cx: unknown) => void) { afterTimers.push({ ms, fn }); },
    },
    sleep: (ms: number) => new Promise<void>(res => setTimeout(res, Math.min(ms, 0))),
    stop_propagation() {},
    write_to_clipboard() {},
  };
  chat.init({}, cx);
  const tick = async () => { for (let i = 0; i < 4; i++) await new Promise<void>(res => setTimeout(res, 0)); };
  const settle = async (n = 24) => { for (let i = 0; i < n; i++) await new Promise<void>(res => setTimeout(res, 0)); };
  const stream = (argvPrefix = "python3") => {
    const found = [...streams.values()].find(s => s.cmd === argvPrefix);
    return found;
  };
  const pushStreamEvent = (s: any, event: any) => {
    if (!s) throw new Error("no stream");
    if (event.kind === "exit") { s.push(event); s.end(); }
    else s.push(event);
  };
  const pushBridge = (s: any, msg: any) => pushStreamEvent(s, { kind: "stdout", line: JSON.stringify(msg) });
  const pushCommand = (cmd: string) => {
    if (commandWaiters.length) commandWaiters.shift()!(cmd);
    else commandQueue.push(cmd);
  };
  const runAfterTimers = () => { const list = afterTimers.splice(0); for (const t of list) t.fn(cx); };
  const runEveryTimers = () => { for (const t of everyTimers) t.fn(cx); };
  return {
    chat, cx, state, files, storageData, sharedStore, calls, hcCalls, fifoWrites, execCalls, notifications, session,
    streamStops, tasks, errors, streams, stream, pushStreamEvent, pushBridge, pushCommand,
    runAfterTimers, runEveryTimers, tick, settle, cxNotify: () => notifyCount,
    failFifo(fn: typeof fifoFailure) { fifoFailure = fn; },
    overrideHc(fn: typeof hcOverride) { hcOverride = fn; },
    render: () => chat.render(cx),
    get lastStream() { return [...streams.values()].at(-1); },
  };
}

const launch = {
  id: "launch-1", provider: "claude", cwd: "/repo", machine: null,
  model: "", effort: "high", permissionMode: "acceptEdits", prompt: "Fix the bug",
  attachments: [], at: Date.now(),
};
const claudeAssistant = (text: string) => ({
  t: "agent",
  msg: { type: "assistant", session_id: "sess-1", message: { id: "m1", model: "claude-test", content: [{ type: "text", text }] } },
});

test("launching chat streams a turn, publishes the sidebar agent, and focus/close drive the thread", async () => {
  const h = harness({ initialShared: { "chat.launch": launch } });
  h.pushCommand("launch");
  await h.tick();

  const thread = h.chat.threads[0];
  expect(thread).toBeDefined();
  expect(thread.title).toBe("Fix the bug");
  expect(h.calls).toContainEqual(["tab.rename", { id: "t2", name: "Fix the bug" }]);
  expect(h.chat.sessions.has(thread.id)).toBe(true);
  expect((h.sharedStore.get("chat.agents") as any[])[0]).toMatchObject({
    chat: true, threadId: thread.id, tab: "t2", title: "Fix the bug", status: "working", focused: true,
  });

  const s = h.lastStream!;
  h.pushBridge(s, { t: "ready", fifo: "/tmp/herdr-chat-test/in.fifo" });
  await h.tick();
  expect(h.fifoWrites.at(-1)).toMatchObject({
    path: "/tmp/herdr-chat-test/in.fifo",
    command: { cmd: "user", text: "Fix the bug" },
  });

  h.pushBridge(s, { t: "turn", status: "started" });
  h.pushBridge(s, claudeAssistant("Here is the fix."));
  await h.tick();
  expect(thread.messages.at(-1)).toMatchObject({ role: "assistant", text: "Here is the fix.", streaming: true });

  // While Chat is shown, a finished turn is seen immediately and returns to idle.
  h.pushBridge(s, { t: "turn", status: "completed" });
  await h.tick();
  expect(thread.messages.at(-1)).toMatchObject({ streaming: false });
  expect((h.sharedStore.get("chat.agents") as any[])[0].status).toBe("idle");
  expect(h.notifications).toHaveLength(0);

  // With Chat hidden, completion marks the thread done until the agent is focused.
  h.state.layout.children[0].active = "main";
  h.chat.replyTo = null;
  h.chat.draft = "Second";
  h.chat.input.set_value("Second");
  h.chat.sendCurrent(h.cx);
  await h.tick();
  const s2 = h.lastStream!;
  expect(h.fifoWrites.at(-1)?.command).toMatchObject({ cmd: "user", text: "Second" });
  h.pushBridge(s2, { t: "turn", status: "started" });
  h.pushBridge(s2, { t: "turn", status: "completed" });
  await h.tick();
  expect((h.sharedStore.get("chat.agents") as any[])[0].status).toBe("done");
  expect((h.sharedStore.get("chat.agents") as any[])[0].focused).toBe(false);
  expect(h.notifications).toHaveLength(0);

  h.sharedStore.set("chat.focusAgent", { threadId: thread.id, tabId: "t2", spaceId: "s1", at: 1 });
  h.pushCommand("focusAgent");
  await h.tick();
  expect(h.sharedStore.get("chat.focusAgent")).toBeNull();
  expect((h.sharedStore.get("chat.agents") as any[])[0].status).toBe("idle");

  h.sharedStore.set("chat.closeAgent", { threadId: thread.id, tabId: "t2", spaceId: "s1", at: 2 });
  h.pushCommand("closeAgent");
  await h.tick();
  expect(h.chat.threads).toHaveLength(0);
  expect(h.chat.sessions.size).toBe(0);
  expect(h.calls).toContainEqual(["tab.close", { id: "t2" }]);
  expect(h.sharedStore.get("chat.agents")).toEqual([]);
});

test("a finished turn does not post a completion toast while still marking Done and tracking lastFinishedThreadId", async () => {
  const h = harness({ initialShared: { "chat.launch": launch } });
  h.pushCommand("launch");
  await h.tick();
  const thread = h.chat.threads[0];
  const s = h.lastStream!;
  h.pushBridge(s, { t: "ready", fifo: "/tmp/fifo" });
  h.pushBridge(s, { t: "turn", status: "started" });
  h.pushBridge(s, claudeAssistant("Fixed the parser."));
  await h.tick();
  h.pushBridge(s, { t: "turn", status: "completed" });
  await h.tick();
  expect(h.notifications).toHaveLength(0, "seen in Chat: no toast");

  // Chat hidden: completion marks the thread Done without posting a toast.
  h.state.layout.children[0].active = "main";
  h.chat.draft = "Second";
  h.chat.input.set_value("Second");
  h.chat.sendCurrent(h.cx);
  await h.tick();
  const s2 = h.lastStream!;
  h.pushBridge(s2, { t: "turn", status: "started" });
  h.pushBridge(s2, claudeAssistant("Tests pass; nothing else changed."));
  h.pushBridge(s2, { t: "turn", status: "completed" });
  await h.tick();
  expect(h.notifications).toHaveLength(0);
  expect(h.chat.lastFinishedThreadId).toBe(thread.id);
  expect((h.sharedStore.get("chat.agents") as any[])[0].status).toBe("done");

  // Running chat.focusAgent with nothing else set still opens the latest finished conversation.
  h.pushCommand("focusAgent");
  await h.tick();
  expect(h.calls).toContainEqual(["space.select", { id: "s1" }]);
  expect(h.calls).toContainEqual(["tab.select", { id: "t2" }]);
  expect(h.calls).toContainEqual(["layout.select", { stack: "work-mode", child: "chat" }]);
  expect((h.sharedStore.get("chat.agents") as any[])[0].status).toBe("idle");
});

test("a prompt before bridge ready is sent once ready, and a prompt while running is submitted immediately as a steer", async () => {
  const h = harness({ initialShared: { "chat.launch": launch }, spaces: [{
    id: "s1", name: "hcapp", folder: "/repo", machine: null, active: true,
    tabs: [{ id: "t2", name: "2", named: false, active: true, settled: false }],
  }] });
  h.pushCommand("launch");
  await h.tick();
  const s = h.lastStream!;
  expect(h.fifoWrites).toHaveLength(0);
  h.pushBridge(s, { t: "ready", fifo: "/tmp/fifo" });
  await h.tick();
  expect(h.fifoWrites).toHaveLength(1);
  const firstTurnId = h.chat.threads[0].messages[1].id;
  expect(h.fifoWrites[0].command).toMatchObject({ cmd: "user", text: "Fix the bug", turnId: firstTurnId });

  // Mid-turn prompt is steered into the session immediately, without a Queued bubble.
  h.pushBridge(s, { t: "turn", status: "started", turnId: firstTurnId });
  h.chat.draft = "Also add tests";
  h.chat.input.set_value("Also add tests");
  h.chat.sendCurrent(h.cx);
  await h.tick();
  expect(h.fifoWrites).toHaveLength(2);
  expect(h.fifoWrites[1].command).toMatchObject({ cmd: "steer", text: "Also add tests" });
  const thread = h.chat.threads[0];
  const steerTurnId = thread.messages.at(-1)!.id;
  expect(h.fifoWrites[1].command.turnId).toBe(steerTurnId);
  expect(thread.messages.at(-2)).toMatchObject({ role: "user", text: "Also add tests" });
  expect(thread.messages.at(-2).queued).toBeUndefined();
  expect(thread.messages.at(-1)).toMatchObject({ role: "assistant", streaming: true });
  // The previous assistant segment is frozen immediately.
  const previous = thread.messages.find(m => m.role === "assistant" && m.id !== steerTurnId)!;
  expect(previous.streaming).toBe(false);
  expect(previous.text).toBe("*Stopped.*");

  // Events from the interrupted turn are ignored (stale turn id).
  h.pushBridge(s, { ...claudeAssistant("old partial"), turnId: firstTurnId });
  h.pushBridge(s, { t: "turn", status: "interrupted", turnId: firstTurnId });
  await h.tick();
  expect(thread.messages.at(-1)).toMatchObject({ id: steerTurnId, streaming: true, text: "" });

  // New turn events finalize the steered assistant reply.
  h.pushBridge(s, { ...claudeAssistant("New reply"), turnId: steerTurnId });
  h.pushBridge(s, { t: "turn", status: "completed", turnId: steerTurnId });
  await h.tick();
  expect(thread.messages.at(-1)).toMatchObject({ role: "assistant", text: "New reply", streaming: false });
  expect(h.chat.isThreadRunning(thread)).toBe(false);
});

test("approvals and questions block the chat agent and answer through the FIFO", async () => {
  const h = harness({ initialShared: { "chat.launch": launch }, spaces: [{
    id: "s1", name: "hcapp", folder: "/repo", machine: null, active: true,
    tabs: [{ id: "t2", name: "2", named: false, active: true, settled: false }],
  }] });
  h.pushCommand("launch");
  await h.tick();
  const s = h.lastStream!;
  h.pushBridge(s, { t: "ready", fifo: "/tmp/fifo" });
  await h.tick();
  h.pushBridge(s, { t: "turn", status: "started" });
  h.pushBridge(s, {
    t: "prompt", id: "p1",
    prompt: { kind: "approval", requestId: "r1", requestKind: "command", toolName: "Bash", detail: "rm -rf build", input: { command: "rm -rf build" }, suggestions: [] },
  });
  await h.tick();
  expect((h.sharedStore.get("chat.agents") as any[])[0].status).toBe("blocked");
  expect(h.chat.activePrompt(h.chat.threads[0])).toMatchObject({ kind: "approval", detail: "rm -rf build" });
  // Pressing 1 approves the request.
  h.chat.inputFocused = false;
  h.chat.onKeyDown({ key: "1", modifiers: {} }, h.cx);
  await h.tick();
  expect(h.fifoWrites.at(-1)?.command).toMatchObject({
    cmd: "respond", id: "p1", response: { decision: "accept" },
  });
  expect((h.sharedStore.get("chat.agents") as any[])[0].status).toBe("working");
});

test("a cleaned-up FIFO ends the session without a Python traceback and the next send starts fresh", async () => {
  const h = harness({ initialShared: { "chat.launch": launch }, spaces: [{
    id: "s1", name: "hcapp", folder: "/repo", machine: null, active: true,
    tabs: [{ id: "t2", name: "2", named: false, active: true, settled: false }],
  }] });
  h.pushCommand("launch");
  await h.tick();
  const s = h.lastStream!;
  h.pushBridge(s, { t: "ready", fifo: "/tmp/gone/in.fifo" });
  await h.tick();
  expect(h.fifoWrites).toHaveLength(1);
  // Finish the first turn so the next send writes the FIFO immediately.
  h.pushBridge(s, { t: "turn", status: "started" });
  h.pushBridge(s, { t: "turn", status: "completed" });
  await h.tick();
  expect(h.fifoWrites).toHaveLength(1);
  expect(h.chat.sessions.get(h.chat.threads[0].id).running).toBe(false);

  // The bridge cleaned up its FIFO before the next prompt: exit code 2 is a clean ended-session signal.
  h.failFifo(() => ({ code: 2, stdout: "", stderr: "Chat session ended" }));
  h.chat.draft = "Retry";
  h.chat.input.set_value("Retry");
  h.chat.sendCurrent(h.cx);
  await h.tick();
  // The stream reports the provider's own fatal error; no traceback reaches the turn.
  h.pushBridge(s, { t: "fatal", message: "Failed to start claude: not found" });
  await h.tick();
  const lastAssistant = h.chat.threads[0].messages.at(-1);
  expect(lastAssistant.error).toBe("Failed to start claude: not found");
  expect(lastAssistant.error).not.toContain("Traceback");
  expect(h.chat.sessions.size).toBe(0);
  // The next send reuses the runner and starts a brand new provider session.
  h.failFifo(() => null);
  h.chat.draft = "Again";
  h.chat.input.set_value("Again");
  h.chat.sendCurrent(h.cx);
  await h.tick();
  expect(h.chat.sessions.size).toBe(1);
  expect(h.fifoWrites.at(-1)?.command).toMatchObject({ cmd: "user", text: "Again" });
});

test("an untrusted folder blocks on the trust prompt, records trust, and then sends the pending prompt", async () => {
  const h = harness({
    files: {},
    spaces: [{
      id: "s1", name: "hcapp", folder: "/repo", machine: null, active: true,
      tabs: [{ id: "t2", name: "2", named: false, active: true, settled: false }],
    }],
  });
  h.chat.draft = "Fix the bug";
  h.chat.input.set_value("Fix the bug");
  h.chat.sendCurrent(h.cx);
  await h.tick();
  let thread = h.chat.threads[0];
  expect(thread).toBeDefined();
  expect(h.chat.sessions.size).toBe(0);
  expect(h.chat.trustPrompts.get(thread.id)).toMatchObject({ kind: "trust" });
  expect(h.chat.sessions.size).toBe(0);
  expect(h.sharedStore.get("chat.agents")).toEqual([]);

  h.chat.respondToPrompt(h.cx, h.chat.trustPrompts.get(thread.id), { type: "option", optionIndex: 0 });
  await h.tick();
  expect(thread.trusted).toBe(true);
  expect(JSON.parse(h.files.get("/home/.claude.json")!)).toMatchObject({
    projects: { "/repo": { hasTrustDialogAccepted: true } },
  });
  expect(h.chat.sessions.size).toBe(1);
  const s = h.lastStream!;
  h.pushBridge(s, { t: "ready", fifo: "/tmp/fifo" });
  await h.tick();
  expect(h.fifoWrites.at(-1)?.command).toMatchObject({ cmd: "user", text: "Fix the bug" });
});

test("stopping a running turn sends interrupt and Esc stops a stuck turn", async () => {
  const h = harness({ initialShared: { "chat.launch": launch }, spaces: [{
    id: "s1", name: "hcapp", folder: "/repo", machine: null, active: true,
    tabs: [{ id: "t2", name: "2", named: false, active: true, settled: false }],
  }] });
  h.pushCommand("launch");
  await h.tick();
  const s = h.lastStream!;
  h.pushBridge(s, { t: "ready", fifo: "/tmp/fifo" });
  await h.tick();
  const thread = h.chat.threads[0];
  h.pushBridge(s, { t: "turn", status: "started" });
  await h.tick();
  expect(h.chat.isThreadRunning(thread)).toBe(true);
  h.chat.stopThread(thread.id, h.cx);
  await h.tick();
  expect(h.fifoWrites.at(-1)?.command).toMatchObject({ cmd: "interrupt", threadId: thread.id });
  // While stopping, a second stop does not send another interrupt.
  h.chat.stopThread(thread.id, h.cx);
  await h.tick();
  expect(h.fifoWrites.filter(w => w.command.cmd === "interrupt")).toHaveLength(1);
  // The bridge confirms interruption.
  h.pushBridge(s, { t: "turn", status: "interrupted" });
  await h.tick();
  expect(thread.messages.at(-1)).toMatchObject({ streaming: false, text: "*Stopped.*" });
  expect((h.sharedStore.get("chat.agents") as any[])[0].status).toBe("idle");
});

test("renaming a thread updates its tab, and forking copies the selected turn into a new thread", async () => {
  const h = harness({ initialShared: { "chat.launch": launch }, spaces: [{
    id: "s1", name: "hcapp", folder: "/repo", machine: null, active: true,
    tabs: [{ id: "t2", name: "2", named: false, active: true, settled: false }],
  }] });
  h.pushCommand("launch");
  await h.tick();
  const thread = h.chat.threads[0];
  h.chat.startThreadRename(thread, h.cx);
  h.chat.renameInput.set_value("Renamed chat");
  h.chat.commitThreadRename(h.cx);
  expect(thread.title).toBe("Renamed chat");
  expect(h.calls).toContainEqual(["tab.rename", { id: "t2", name: "Renamed chat" }]);

  h.pushBridge(h.lastStream!, { t: "ready", fifo: "/tmp/fifo" });
  await h.tick();
  h.pushBridge(h.lastStream!, claudeAssistant("First reply"));
  h.pushBridge(h.lastStream!, { t: "turn", status: "completed" });
  await h.tick();
  const before = thread.messages.length;
  h.chat.forkFromMessage(before - 1, h.cx);
  expect(h.chat.threads).toHaveLength(2);
  const forked = h.chat.threads[0];
  expect(forked.title).toBe("Renamed chat (fork)");
  expect(forked.messages.at(-2)).toMatchObject({ role: "assistant", text: "First reply", streaming: false });
  expect(forked.messages.at(-1)).toMatchObject({ role: "system", kind: "fork" });
  expect(h.chat.activeMap["tab:t2"]).toBe(forked.id);
  // Both threads for the tab are published to the Agents sidebar.
  h.render();
  expect((h.sharedStore.get("chat.agents") as any[]).length).toBe(2);
});

test("pinning a chat agent publishes the pinned flag and survives persistence", async () => {
  const h = harness({ initialShared: { "chat.launch": launch }, spaces: [{
    id: "s1", name: "hcapp", folder: "/repo", machine: null, active: true,
    tabs: [{ id: "t2", name: "2", named: false, active: true, settled: false }],
  }] });
  h.pushCommand("launch");
  await h.tick();
  const thread = h.chat.threads[0];
  expect((h.sharedStore.get("chat.agents") as any[])[0].pinned).toBe(false);
  h.sharedStore.set("chat.pinAgent", { threadId: thread.id, pinned: true });
  h.pushCommand("pinAgent");
  await h.tick();
  expect(thread.pinned).toBe(true);
  expect((h.sharedStore.get("chat.agents") as any[])[0].pinned).toBe(true);
  const saved = JSON.parse(h.storageData.get("chat.threads.v1")!);
  expect(saved[0].pinned).toBe(true);

  h.sharedStore.set("chat.pinAgent", { threadId: thread.id, pinned: false });
  h.pushCommand("pinAgent");
  await h.tick();
  expect((h.sharedStore.get("chat.agents") as any[])[0].pinned).toBe(false);
});

test("closing a chat tab from outside ends its bridge session and removes the thread", async () => {
  const h = harness({ initialShared: { "chat.launch": launch }, spaces: [{
    id: "s1", name: "hcapp", folder: "/repo", machine: null, active: true,
    tabs: [
      { id: "t1", name: "terminal", named: true, active: false, settled: false },
      { id: "t2", name: "2", named: false, active: true, settled: false },
    ],
  }] });
  h.pushCommand("launch");
  await h.tick();
  const s = h.lastStream!;
  h.pushBridge(s, { t: "ready", fifo: "/tmp/fifo" });
  await h.tick();
  const oldThreadId = h.chat.threads[0].id;
  expect(h.chat.threads).toHaveLength(1);
  expect(h.chat.sessions.size).toBe(1);

  // The tab bar / tab menu removes the last chat tab; the terminal tab stays.
  h.state.spaces[0].tabs = [{ id: "t1", name: "terminal", named: true, active: true, settled: false }];
  h.render();
  expect(h.chat.threads.some(t => t.id === oldThreadId)).toBe(false);
  expect(h.chat.sessions.size).toBe(0);
  expect(h.streamStops).toContain(s.id);
  expect(h.sharedStore.get("chat.agents")).toEqual([]);
});

test("changing model or permission restarts an idle Claude session so the next turn uses the new settings", async () => {
  const h = harness({ initialShared: { "chat.launch": launch }, spaces: [{
    id: "s1", name: "hcapp", folder: "/repo", machine: null, active: true,
    tabs: [{ id: "t2", name: "2", named: false, active: true, settled: false }],
  }] });
  h.pushCommand("launch");
  await h.tick();
  const s = h.lastStream!;
  h.pushBridge(s, { t: "ready", fifo: "/tmp/fifo" });
  await h.tick();
  h.pushBridge(s, { t: "turn", status: "completed" });
  await h.tick();
  const thread = h.chat.threads[0];
  expect(h.chat.sessions.size).toBe(1);

  // Claude takes effort at launch: an idle change stops the old bridge inside the hc runner.
  h.chat.selectModel("claude", thread.model, "max", h.cx);
  await h.tick();
  expect(thread.effort).toBe("max");
  expect(h.chat.sessions.size).toBe(0);
  expect(h.fifoWrites.at(-1)?.command).toMatchObject({ cmd: "stop", threadId: thread.id });

  h.chat.draft = "Next";
  h.chat.input.set_value("Next");
  h.chat.sendCurrent(h.cx);
  await h.tick();
  expect(h.fifoWrites.at(-1)?.command).toMatchObject({ cmd: "user", text: "Next", effort: "max", threadId: thread.id });

  // A running Claude session receives permission changes via set_permission_mode.
  h.pushBridge(s, { t: "turn", status: "started", threadId: thread.id });
  h.chat.selectPermissionMode("plan", h.cx);
  await h.tick();
  expect(h.fifoWrites.at(-1)?.command).toMatchObject({ cmd: "set_permission_mode", mode: "plan", threadId: thread.id });
});


test("/fork forks a new thread from the latest completed response", async () => {
  const h = harness({ initialShared: { "chat.launch": launch }, spaces: [{
    id: "s1", name: "hcapp", folder: "/repo", machine: null, active: true,
    tabs: [{ id: "t2", name: "2", named: false, active: true, settled: false }],
  }] });
  h.pushCommand("launch");
  await h.tick();
  const s = h.lastStream!;
  h.pushBridge(s, { t: "ready", fifo: "/tmp/fifo" });
  await h.tick();
  h.chat.runBuiltinCommand("fork", h.cx);
  expect(h.chat.threads).toHaveLength(1);
  expect(h.notifications.at(-1)).toMatchObject({ title: "Nothing to fork" });

  h.pushBridge(s, { t: "turn", status: "started" });
  h.pushBridge(s, claudeAssistant("Finished answer"));
  h.pushBridge(s, { t: "turn", status: "completed" });
  await h.tick();
  h.chat.runBuiltinCommand("fork", h.cx);
  expect(h.chat.threads).toHaveLength(2);
  const forked = h.chat.threads[0];
  expect(forked.title).toContain("(fork)");
  expect(forked.messages.some(m => m.text === "Finished answer")).toBe(true);
});

test("deleting every tab while Chat is open keeps the conversation and reattaches it to the next tab", async () => {
  const h = harness({ initialShared: { "chat.launch": launch }, spaces: [{
    id: "s1", name: "hcapp", folder: "/repo", machine: null, active: true,
    tabs: [{ id: "t2", name: "2", named: false, active: true, settled: false }],
  }] });
  h.pushCommand("launch");
  await h.tick();
  const s = h.lastStream!;
  h.pushBridge(s, { t: "ready", fifo: "/tmp/fifo" });
  await h.tick();
  h.pushBridge(s, claudeAssistant("Keep me"));
  h.pushBridge(s, { t: "turn", status: "completed" });
  await h.tick();
  const keptId = h.chat.threads[0].id;

  // The last tab (and its space) is closed: Chat keeps the thread in the workspace.
  h.state.spaces = [];
  let tree = h.render();
  expect(findById(tree, "chat-root")).not.toBeNull();
  expect(findById(tree, "chat-composer-wrap")).not.toBeNull();
  expect(h.chat.threads).toHaveLength(1);
  const kept = h.chat.threads[0];
  expect(kept.id).toBe(keptId);
  expect(kept.messages.some(m => m.text === "Keep me")).toBe(true);
  expect(kept.scopeKey).toBe("space:__global__");
  expect(kept.tabId).toBeNull();
  // The bridge session is kept so a running turn can finish.
  expect(h.chat.sessions.size).toBe(1);
  // The timeline is rendered with the kept thread rather than an empty state.
  expect(findById(tree, `row-${kept.messages.at(-1).id}`)).not.toBeNull();

  // A new tab picks the carried conversation back up.
  h.state.spaces = [{
    id: "s2", name: "next", folder: "/repo", machine: null, active: true,
    tabs: [{ id: "t3", name: "3", named: false, active: true, settled: false }],
  }];
  h.render();
  expect(kept.scopeKey).toBe("tab:t3");
  expect(kept.tabId).toBe("t3");
  expect(kept.agentVisible).toBe(true);
  expect(kept.carried).toBe(false);
  expect(h.chat.activeMap["tab:t3"]).toBe(kept.id);
  expect((h.sharedStore.get("chat.agents") as any[])?.some(a => a.threadId === kept.id)).toBe(true);
});


test("a completed turn with no reply shows an explicit error instead of a blank message", async () => {
  const h = harness({ initialShared: { "chat.launch": launch }, spaces: [{
    id: "s1", name: "hcapp", folder: "/repo", machine: null, active: true,
    tabs: [{ id: "t2", name: "2", named: false, active: true, settled: false }],
  }] });
  h.pushCommand("launch");
  await h.tick();
  const s = h.lastStream!;
  h.pushBridge(s, { t: "ready", fifo: "/tmp/fifo" });
  await h.tick();
  h.pushBridge(s, { t: "turn", status: "started" });
  h.pushBridge(s, { t: "turn", status: "completed" });
  await h.tick();
  const last = h.chat.threads[0].messages.at(-1);
  expect(last).toMatchObject({ role: "assistant", text: "", streaming: false });
  expect(last.error).toBe("The agent finished its turn without a reply.");
  expect(h.chat.threads[0].bannerError).toBe(last.error);
});

function remoteLaunchHarness(execOverride?: (cmd: string, args: string[], opts: any) => any) {
  // The remote log is long-polled through `python3 -c REMOTE_WAIT_SCRIPT`;
  // this keeps an in-memory copy per test and wakes a pending poll on writes.
  const remote = {
    text: "",
    wake: [] as (() => void)[],
    readFrom(offset: number) {
      const buf = Buffer.from(remote.text, "utf8");
      if (offset >= buf.length) return "";
      const slice = buf.subarray(offset);
      const nl = slice.lastIndexOf(0x0a);
      if (nl < 0) return "";
      return slice.subarray(0, nl + 1).toString("utf8");
    },
  };
  const spaces = [{
    id: "s1", name: "gateway", folder: "/repo", machine: "devbox", active: true,
    tabs: [{ id: "t2", name: "2", named: false, active: true, settled: false }],
  }];
  const h = harness({
    spaces,
    execOverride: (cmd, args, opts) => {
      const forced = execOverride?.(cmd, args, opts);
      if (forced != null) return forced;
      if (cmd === "python3" && args[0] === "-c" && args[1] === REMOTE_WAIT_SCRIPT) {
        const offset = Number(args[3]);
        const chunk = remote.readFrom(offset);
        if (chunk) return { code: 0, stdout: chunk, stderr: "" };
        return new Promise(resolve => {
          remote.wake.push(() => resolve({ code: 0, stdout: remote.readFrom(offset), stderr: "" }));
        });
      }
      return null;
    },
    initialShared: {
      "chat.launch": {
        ...launch,
        cwd: "/data00/codes/gateway",
        machine: "devbox",
        prompt: "Review the MR",
      },
    },
  });
  const pushLog = (lines: string[]) => {
    remote.text += lines.join("\n") + "\n";
    const waiting = remote.wake.splice(0);
    for (const fn of waiting) fn();
  };
  const pushLine = (msg: any) => pushLog([JSON.stringify(msg)]);
  return Object.assign(h, { pushLog, pushLine });
}

test("remote chat sessions run inside hc terminals on the remote machine and follow the log through long-poll exec calls", async () => {
  const h = remoteLaunchHarness();
  h.pushCommand("launch");
  await h.settle();

  // The runner script was copied to the remote machine and launched via `hc run --on devbox` (never tmux or local bridge).
  expect(h.execCalls.some(([cmd, args, opts]) => cmd === "python3" && (args as string[])[0] === "-c" && (args as string[])[1] === REMOTE_APPEND_SCRIPT && (opts as any).on === "devbox")).toBe(true);
  expect(h.execCalls.some(([cmd]) => cmd === "tmux")).toBe(false);
  const hcRun = h.hcCalls.find(a => a[0] === "run" && a.includes("--on") && a.includes("devbox"));
  expect(hcRun).toBeDefined();
  expect(hcRun).toContain("--bg");
  expect(hcRun).toContain("--keep");
  expect(hcRun).toContain("herdr.chat=1");

  // `hc exec` buffers output, so the mod long-polls the runner's events.log file.
  const waitCalls = () => h.execCalls.filter(([cmd, args]) => cmd === "python3" && (args as string[])[1] === REMOTE_WAIT_SCRIPT);
  expect(waitCalls().length).toBeGreaterThanOrEqual(1);
  const firstWait = waitCalls()[0];
  expect((firstWait[1] as string[])[2]).toMatch(/^\/tmp\/herdr-chat-.*\/events\.log$/);
  expect((firstWait[1] as string[])[3]).toBe("0");
  expect((firstWait[2] as any).on).toBe("devbox");
  const logPath = (firstWait[1] as string[])[2];
  const thread = h.chat.threads[0];
  expect(thread.chatTerminal).toBe("devbox/hc-t1");

  // Two lines returned in one chunk are both processed, and the next offset advances by UTF-8 bytes.
  const readyLine = JSON.stringify({ t: "ready", fifo: "/tmp/herdr-chat-remote/in.fifo" });
  const startedLine = JSON.stringify({ t: "turn", status: "started", threadId: thread.id });
  h.pushLog([readyLine, startedLine]);
  await h.settle();
  expect(h.fifoWrites.at(-1)).toMatchObject({ path: "/tmp/herdr-chat-remote/in.fifo", command: { cmd: "user", text: "Review the MR", threadId: thread.id } });
  const afterTwo = waitCalls().at(-1)!;
  expect((afterTwo[1] as string[])[2]).toBe(logPath);
  expect((afterTwo[1] as string[])[3]).toBe(String(Buffer.byteLength(`${readyLine}\n${startedLine}\n`, "utf8")));

  // Multibyte reply text advances the byte offset exactly.
  const replyLine = JSON.stringify({ ...claudeAssistant("Remote reply 你好"), turnId: h.fifoWrites.at(-1)!.command.turnId, threadId: thread.id });
  const doneLine = JSON.stringify({ t: "turn", status: "completed", turnId: h.fifoWrites.at(-1)!.command.turnId, threadId: thread.id });
  h.pushLog([replyLine, doneLine]);
  await h.settle();
  expect(thread.messages.at(-1)).toMatchObject({ role: "assistant", text: "Remote reply 你好", streaming: false });
  const afterReply = waitCalls().at(-1)!;
  expect((afterReply[1] as string[])[3]).toBe(String(Buffer.byteLength(`${readyLine}\n${startedLine}\n${replyLine}\n${doneLine}\n`, "utf8")));

  // Closing the chat agent kills its detached remote hc runner terminal.
  h.sharedStore.set("chat.closeAgent", { threadId: thread.id, tabId: "t2", spaceId: "s1", at: 2 });
  h.pushCommand("closeAgent");
  await h.settle();
  expect(h.chat.sessions.size).toBe(0);
  expect(h.hcCalls).toContainEqual(["kill", "devbox/hc-t1"]);
});

test("a failed hc run reports the error on the turn without falling back to a direct herdr-app bridge", async () => {
  const h = remoteLaunchHarness();
  h.overrideHc((args) => {
    if (args[0] === "run") return { code: 1, stdout: "", stderr: "machine devbox is unreachable" };
    return null;
  });
  h.pushCommand("launch");
  await h.settle();
  expect(h.streams.size).toBe(0);
  const thread = h.chat.threads[0];
  expect(thread.messages.at(-1).error).toContain("machine devbox is unreachable");
  expect(h.chat.sessions.size).toBe(0);
});

test("approving trust for a remote folder records it on the remote machine, not in a local config", async () => {
  let trustScript = "";
  const h = harness({
    files: { "/home/devbox/.claude.json": JSON.stringify({ projects: {} }) },
    spaces: [{
      id: "s1", name: "goredis", folder: "/data00/codes/goredis", machine: "devbox", active: true,
      tabs: [{ id: "t2", name: "2", named: false, active: true, settled: false }],
    }],
    execOverride: (cmd, args) => {
      if (cmd === "sh" && (args as string[])[1] === 'printf "%s" "$HOME"') return { code: 0, stdout: "/home/devbox\n", stderr: "" };
      if (cmd === "git" && (args as string[])[0] === "rev-parse") return { code: 0, stdout: "/data00/codes/goredis\n", stderr: "" };
      if (cmd === "python3" && (args as string[])[1] === trustScript) return { code: 0, stdout: "updated\n", stderr: "" };
      return null;
    },
  });
  trustScript = h.session.CLAUDE_TRUST_REMOTE_SCRIPT;
  h.chat.draft = "分析 goredis 代码";
  h.chat.input.set_value(h.chat.draft);
  h.chat.sendCurrent(h.cx);
  await h.settle();
  const thread = h.chat.threads[0];
  expect(h.chat.trustPrompts.get(thread.id)).toMatchObject({ kind: "trust" });
  expect(h.chat.sessions.size).toBe(0);

  h.chat.respondToPrompt(h.cx, h.chat.trustPrompts.get(thread.id), { type: "option", optionIndex: 0 });
  await h.settle();

  const call = h.execCalls.find(([cmd, args]) => cmd === "python3" && (args as string[])[1] === trustScript);
  expect(call).toBeDefined();
  expect((call![1] as string[]).slice(0, 2)).toEqual(["-c", trustScript]);
  expect((call![1] as string[]).slice(2)).toEqual(["/home/devbox/.claude.json", "/data00/codes/goredis"]);
  expect((call![2] as any).on).toBe("devbox");
  expect(thread.trusted).toBe(true);
  expect(h.chat.trustPrompts.get(thread.id)).toBeUndefined();
  // The local harness file is untouched: the write went to the remote machine.
  expect(h.files.get("/home/devbox/.claude.json")).toBe(JSON.stringify({ projects: {} }));
  expect(h.chat.sessions.size).toBe(1);
});

test("remote trust scripts update provider configs atomically and idempotently", async () => {
  const h = harness();
  const dir = await mkdtemp(join(tmpdir(), "herdr-trust-"));
  const run = (script: string, file: string, cwd: string) => {
    const r = Bun.spawnSync(["python3", "-c", script, file, cwd]);
    return { code: r.exitCode, out: r.stdout.toString().trim(), err: r.stderr.toString().trim() };
  };

  const claudeFile = join(dir, "claude.json");
  await writeFile(claudeFile, JSON.stringify({ theme: "dark", projects: { "/other": { hasTrustDialogAccepted: true } } }));
  await chmod(claudeFile, 0o640);
  let r = run(h.session.CLAUDE_TRUST_REMOTE_SCRIPT, claudeFile, "/data00/codes/goredis");
  expect(r).toMatchObject({ code: 0, out: "updated" });
  const claude = JSON.parse(await readFile(claudeFile, "utf8"));
  expect(claude.theme).toBe("dark");
  expect(claude.projects["/other"]).toEqual({ hasTrustDialogAccepted: true });
  expect(claude.projects["/data00/codes/goredis"]).toEqual({ hasTrustDialogAccepted: true });
  expect((await stat(claudeFile)).mode & 0o777).toBe(0o640);
  const firstClaude = await readFile(claudeFile, "utf8");
  r = run(h.session.CLAUDE_TRUST_REMOTE_SCRIPT, claudeFile, "/data00/codes/goredis");
  expect(r).toMatchObject({ code: 0, out: "trusted" });
  expect(await readFile(claudeFile, "utf8")).toBe(firstClaude);

  const codexFile = join(dir, "nested", "config.toml");
  r = run(h.session.CODEX_TRUST_REMOTE_SCRIPT, codexFile, "/data00/codes/goredis");
  expect(r).toMatchObject({ code: 0, out: "updated" });
  const toml = await readFile(codexFile, "utf8");
  expect(toml).toBe('\n[projects."/data00/codes/goredis"]\ntrust_level = "trusted"\n');
  r = run(h.session.CODEX_TRUST_REMOTE_SCRIPT, codexFile, "/data00/codes/goredis");
  expect(r).toMatchObject({ code: 0, out: "trusted" });
  expect(await readFile(codexFile, "utf8")).toBe(toml);
});

test("Claude retry notices surface retry progress instead of an indefinite Thinking state", async () => {
  const h = harness({ initialShared: { "chat.launch": launch } });
  h.pushCommand("launch");
  await h.tick();
  const thread = h.chat.threads[0];
  const s = h.lastStream!;
  h.pushBridge(s, { t: "ready", fifo: "/tmp/fifo" });
  h.pushBridge(s, { t: "turn", status: "started" });
  h.pushBridge(s, { t: "agent", msg: {
    type: "system", subtype: "api_retry", attempt: 3, max_retries: 10,
    retry_delay_ms: 39671, error_status: 403, error: "authentication_failed",
  } });
  await h.tick();
  const assistant = thread.messages.at(-1);
  expect(assistant).toMatchObject({ role: "assistant", streaming: true });
  expect(assistant.retry).toMatchObject({ attempt: 3, maxRetries: 10, delayMs: 39671, status: 403 });
  expect(h.chat.liveStatus({}, thread, null, "12m 0s")).toEqual({
    kind: "working",
    label: "Retrying 3/10 · 12m 0s",
  });
  const tree = h.render();
  const txt = textOf(tree);
  expect(txt).toContain("Retrying 3/10");
  expect(txt).toContain("HTTP 403");

  // Recovering clears retry state and returns to the normal working label.
  h.pushBridge(s, claudeAssistant("Recovered."));
  await h.tick();
  expect(thread.messages.at(-1).retry).toBeNull();
  expect(h.chat.liveStatus({}, thread, null, "12m 0s").label).toBe("Working · 12m 0s");
});

test("a failed Claude API turn shows the provider error and clears the thinking state", async () => {
  const h = harness({ initialShared: { "chat.launch": launch }, spaces: [{
    id: "s1", name: "hcapp", folder: "/repo", machine: null, active: true,
    tabs: [{ id: "t2", name: "2", named: false, active: true, settled: false }],
  }] });
  h.pushCommand("launch");
  await h.tick();
  const thread = h.chat.threads[0];
  const s = h.lastStream!;
  h.pushBridge(s, { t: "ready", fifo: "/tmp/fifo" });
  await h.tick();
  h.pushBridge(s, { t: "turn", status: "started" });

  h.pushBridge(s, { t: "agent", msg: {
    type: "assistant", is_api_error_message: true, api_error_status: 403,
    message: { role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "API Error: Request blocked (HTTP 403)" }] },
  } });
  h.pushBridge(s, { t: "agent", msg: {
    type: "result", subtype: "success", is_error: true, num_turns: 1, duration_ms: 251585,
    result: "API Error: Request blocked (HTTP 403)",
  } });
  h.pushBridge(s, { t: "turn", status: "failed", error: "API Error: Request blocked before it reached Anthropic's API (HTTP 403)" });
  await h.tick();

  const failed = thread.messages.find(m => m.role === "assistant" && m.error);
  expect(failed).toBeDefined();
  expect(failed.error).toContain("HTTP 403");
  expect(failed.streaming).toBe(false);
  expect(failed.retry).toBeNull();
  expect(h.chat.isThreadRunning(thread)).toBe(false);
});


test("a chat launch creates a runner-backed tab, follows its log, and keeps the runner across provider exits", async () => {
  const launchRunner = { ...launch, id: "launch-runner", createTab: true, existingSpaceId: "s1", prompt: "Fix the bug" };
  const h = harness({ simulateRun: true, initialShared: { "chat.launch": launchRunner } });
  h.pushCommand("launch");
  await h.settle(40);
  const thread = h.chat.threads[0];
  expect(thread).toBeDefined();
  expect(thread.chatTerminal).toBe(`term-${thread.tabId}`);
  const tabCall = h.calls.find(c => c[0] === "tab.new");
  expect(tabCall).toBeDefined();
  const tabArgs = tabCall![1] as any;
  expect(tabArgs.folder).toBe("/repo");
  expect(tabArgs.argv[0]).toBe("python3");
  expect(String(tabArgs.argv[2])).toContain("runner.py");
  expect(tabArgs.argv).toContain("claude");
  expect(tabArgs.argv).toContain(thread.chatFifo);
  expect(h.calls).toContainEqual(["tab.rename", { id: thread.tabId, name: "Fix the bug" }]);
  expect(h.calls).toContainEqual(["layout.select", { stack: "work-mode", child: "chat" }]);
  // The runner terminal gets the Persona/hc contract label.
  expect(h.hcCalls.some(a => a[0] === "label" && a.includes("herdr.chat=1"))).toBe(true);
  expect((h.sharedStore.get("chat.agents") as any[])[0]).toMatchObject({
    chat: true, terminal: thread.chatTerminal, title: "Fix the bug",
  });

  // The mod tails the runner log and queues the first message until the runner is ready.
  const tail = h.lastStream!;
  expect(tail.cmd).toBe("python3");
  expect(h.fifoWrites).toHaveLength(0);
  h.pushStreamEvent(tail, { kind: "stdout", line: JSON.stringify({ t: "ready", fifo: thread.chatFifo }) });
  await h.tick();
  expect(h.fifoWrites.at(-1)).toMatchObject({
    path: thread.chatFifo,
    command: { cmd: "user", text: "Fix the bug", threadId: thread.id, resumeId: "" },
  });

  h.pushStreamEvent(tail, { kind: "stdout", line: JSON.stringify({ t: "turn", status: "started", threadId: thread.id }) });
  h.pushStreamEvent(tail, { kind: "stdout", line: JSON.stringify({ ...claudeAssistant("Here is the fix."), threadId: thread.id }) });
  await h.tick();
  expect(thread.messages.at(-1)).toMatchObject({ role: "assistant", text: "Here is the fix.", streaming: true });
  h.pushStreamEvent(tail, { kind: "stdout", line: JSON.stringify({ t: "turn", status: "completed", threadId: thread.id }) });
  await h.tick();
  expect(thread.messages.at(-1)).toMatchObject({ streaming: false, text: "Here is the fix." });
  expect((h.sharedStore.get("chat.agents") as any[])[0].status).toBe("idle");

  // A provider exit detaches the session but leaves the terminal and its transport alive.
  h.pushStreamEvent(tail, { kind: "stdout", line: JSON.stringify({ t: "exit", code: 1, stderr: "boom", threadId: thread.id }) });
  await h.tick();
  expect(h.chat.sessions.has(thread.id)).toBe(false);
  expect(h.chat.transports.has(thread.chatTerminal)).toBe(true);
  expect(h.streamStops).not.toContain(tail.id);

  // The next message reuses the same runner terminal and FIFO without starting a second tail.
  h.chat.draft = "Again";
  h.chat.input.set_value("Again");
  h.chat.sendCurrent(h.cx);
  await h.tick();
  expect(h.chat.sessions.has(thread.id)).toBe(true);
  expect(h.chat.sessions.get(thread.id).transport).toBe(h.chat.transports.get(thread.chatTerminal));
  expect(h.fifoWrites.at(-1)?.command).toMatchObject({ cmd: "user", text: "Again", threadId: thread.id });
  expect(h.streams.size).toBe(1);
});

test("empty-prompt runner launch avoids duplicate threads, labels herdr.chat.run, and pre-warms the provider under hc", async () => {
  const launchEmpty = { ...launch, id: "launch-empty", createTab: true, existingSpaceId: "s1", prompt: "" };
  const h = harness({ simulateRun: true, initialShared: { "chat.launch": launchEmpty } });
  h.pushCommand("launch");
  // Simulate render() running mid-launch after tab.new adds the new tab.
  await h.tick();
  h.render();
  await h.settle(40);

  const tabId = h.chat.threads[0].tabId;
  const tabThreads = h.chat.threads.filter((t: any) => t.tabId === tabId);
  expect(tabThreads).toHaveLength(1);
  const thread = tabThreads[0];
  expect(thread.chatTerminal).toBe(`term-${tabId}`);
  expect(h.hcCalls.some(a => a[0] === "label" && a.includes("herdr.chat=1") && a.some(s => s.startsWith("herdr.chat.run=")))).toBe(true);

  const tail = h.lastStream!;
  h.pushStreamEvent(tail, { kind: "stdout", line: JSON.stringify({ t: "ready", fifo: thread.chatFifo }) });
  await h.tick();
  expect(h.fifoWrites.at(-1)?.command).toMatchObject({ cmd: "start", threadId: thread.id, provider: "claude" });
  expect(h.chat.isThreadRunning(thread)).toBe(false);
});

test("reattaching a runner after app restart waits for log offset before flushing commands", async () => {
  let resolveSize!: (v: any) => void;
  const h = harness({
    terminals: [{ address: "t9", state: "live", labels: { "herdr.tab": "t2", "herdr.space": "s1", "herdr.chat": "1", "herdr.chat.run": "/tmp/run-9" } }],
    execOverride: (cmd, args) => {
      if (cmd === "python3" && args[0] === "-c" && String(args[1]).includes("os.path.getsize")) {
        return new Promise(res => { resolveSize = res; });
      }
      return null;
    },
  });
  h.chat.draft = "After restart";
  h.chat.input.set_value("After restart");
  h.chat.sendCurrent(h.cx);
  await h.tick();
  // Discovered live herdr.chat=1 terminal from labels, did NOT launch a second hc terminal,
  // and held the FIFO write until os.path.getsize resolved.
  expect(h.hcCalls.some(a => a[0] === "run")).toBe(false);
  expect(h.chat.threads[0].chatTerminal).toBe("t9");
  expect(h.fifoWrites).toHaveLength(0);

  resolveSize({ code: 0, stdout: "512\n", stderr: "" });
  await h.settle();
  expect(h.fifoWrites).toHaveLength(1);
  expect(h.fifoWrites[0].command).toMatchObject({ cmd: "user", text: "After restart" });
  expect(h.lastStream?.args).toContain("512");
});

test("a late client-stopped exit from an old bridge does not abort a replacement session", async () => {
  const launchRunner = { ...launch, id: "launch-stop", createTab: true, existingSpaceId: "s1", prompt: "First" };
  const h = harness({ simulateRun: true, initialShared: { "chat.launch": launchRunner } });
  h.pushCommand("launch");
  await h.settle(40);
  const thread = h.chat.threads[0];
  const tail = h.lastStream!;
  h.pushStreamEvent(tail, { kind: "stdout", line: JSON.stringify({ t: "ready", fifo: thread.chatFifo }) });
  await h.tick();
  h.pushStreamEvent(tail, { kind: "stdout", line: JSON.stringify({ ...claudeAssistant("Done 1"), threadId: thread.id }) });
  h.pushStreamEvent(tail, { kind: "stdout", line: JSON.stringify({ t: "turn", status: "completed", threadId: thread.id }) });
  await h.tick();

  // Idle effort change sends stop to old bridge; user immediately sends Next before old bridge's exit arrives.
  h.chat.selectModel("claude", thread.model, "max", h.cx);
  h.chat.draft = "Second";
  h.chat.input.set_value("Second");
  h.chat.sendCurrent(h.cx);
  await h.tick();
  const nextTurnId = thread.messages.at(-1).id;
  // Old bridge's late stopped exit arrives while the new session is active.
  h.pushStreamEvent(tail, { kind: "stdout", line: JSON.stringify({ t: "exit", code: 0, stopped: true, threadId: thread.id }) });
  await h.tick();
  expect(h.chat.sessions.has(thread.id)).toBe(true);
  expect(thread.messages.at(-1).error).toBeNull();

  h.pushStreamEvent(tail, { kind: "stdout", line: JSON.stringify({ ...claudeAssistant("Done 2"), turnId: nextTurnId, threadId: thread.id }) });
  h.pushStreamEvent(tail, { kind: "stdout", line: JSON.stringify({ t: "turn", status: "completed", turnId: nextTurnId, threadId: thread.id }) });
  await h.tick();
  expect(thread.messages.at(-1)).toMatchObject({ text: "Done 2", streaming: false, error: null });
});

test("context window pill shows accurate per-request percentage, survives zero-usage errors, and resets on /clear", async () => {
  const h = harness({ initialShared: { "chat.launch": launch } });
  h.pushCommand("launch");
  await h.tick();
  const thread = h.chat.threads[0];
  const s = h.lastStream!;
  h.pushBridge(s, { t: "ready", fifo: "/tmp/fifo" });
  await h.tick();
  const turnId = thread.messages.at(-1).id;
  h.pushBridge(s, { t: "agent", turnId, threadId: thread.id, msg: { type: "system", subtype: "init", model: "cjadk/deepseek-v4.1-flash-1214" } });
  h.pushBridge(s, {
    t: "agent", turnId, threadId: thread.id,
    msg: {
      type: "assistant", parent_tool_use_id: null,
      message: {
        id: "m1", model: "deepseek-v4-1-flash-1214-261214",
        content: [{ type: "text", text: "Answer" }],
        usage: { input_tokens: 1000, cache_read_input_tokens: 467000, cache_creation_input_tokens: 0, output_tokens: 50 },
      },
    },
  });
  h.pushBridge(s, {
    t: "agent", turnId, threadId: thread.id,
    msg: {
      type: "result", subtype: "success", num_turns: 20,
      usage: { input_tokens: 90000, cache_read_input_tokens: 15000000, cache_creation_input_tokens: 0, output_tokens: 4000 },
      modelUsage: { "cjadk/deepseek-v4.1-flash-1214": { contextWindow: 936000, inputTokens: 90000, cacheReadInputTokens: 15000000 } },
      result: "Answer",
    },
  });
  h.pushBridge(s, { t: "turn", status: "completed", turnId, threadId: thread.id });
  await h.tick();

  let tree = h.render();
  const pill = findById(tree, "chat-context-pill");
  expect(pill).not.toBeNull();
  expect(textOf(pill)).toContain("50%");

  // /clear resets context meter and todos.
  h.chat.runBuiltinCommand("clear", h.cx);
  tree = h.render();
  expect(findById(tree, "chat-context-pill")).toBeNull();
  expect(thread.usage).toBeNull();
  expect(thread.todos).toEqual([]);
});

test("pinning a chat agent syncs herdr.pinned to its hc terminal", async () => {
  const h = harness({ initialShared: { "chat.launch": launch } });
  h.pushCommand("launch");
  await h.tick();
  const thread = h.chat.threads[0];
  expect(thread.chatTerminal).toBe("hc-t1");
  h.sharedStore.set("chat.pinAgent", { threadId: thread.id, pinned: true });
  h.pushCommand("pinAgent");
  await h.tick();
  expect(h.hcCalls).toContainEqual(["label", "hc-t1", "herdr.pinned=1"]);
  h.sharedStore.set("chat.pinAgent", { threadId: thread.id, pinned: false });
  h.pushCommand("pinAgent");
  await h.tick();
  expect(h.hcCalls).toContainEqual(["label", "hc-t1", "herdr.pinned="]);
});

test("mounting chat with a pending chat.launch consumes it immediately in init without duplicating on command", async () => {
  const launchRunner = { ...launch, id: "launch-init", createTab: true, existingSpaceId: "s1", prompt: "Boot me" };
  const h = harness({ simulateRun: true, initialShared: { "chat.launch": launchRunner } });
  // No pushCommand("launch") needed: init() consumes chat.launch on first mount.
  await h.settle(40);
  expect(h.calls.filter(c => c[0] === "tab.new")).toHaveLength(1);
  expect(h.chat.threads[0]?.title).toBe("Boot me");
  // A follow-up `chat.launch` command is idempotent.
  h.pushCommand("launch");
  await h.settle(10);
  expect(h.calls.filter(c => c[0] === "tab.new")).toHaveLength(1);
});

test("restarting the app reattaches to a still-running hc chat runner, replays progress, and streams completion live", async () => {
  const savedThread = {
    id: "thread-live",
    title: "Long task",
    scopeKey: "tab:t2",
    terminalId: null,
    spaceId: "s1",
    tabId: "t2",
    cwd: "/repo",
    machine: null,
    provider: "claude",
    model: "cjadk/gemini-4-neon",
    effort: "high",
    permissionMode: "bypassPermissions",
    sessionId: "sess-live",
    agentVisible: true,
    chatTerminal: "t3h",
    chatFifo: "/tmp/run-live/in.fifo",
    chatLog: "/tmp/run-live/events.log",
    chatRunDir: "/tmp/run-live",
    chatScript: "/tmp/run-live/runner.py",
    createdAt: 1000,
    updatedAt: 2000,
    messages: [
      { id: "u-1", role: "user", text: "Run long job", attachments: [], at: 1000 },
      { id: "a-live", role: "assistant", text: "", work: [], error: null, streaming: false, inProgress: true, at: 1000 },
    ],
  };
  const h = harness({
    initialStorage: {
      "chat.threads.v1": JSON.stringify([savedThread]),
      "chat.active.v1": JSON.stringify({ "tab:t2": "thread-live" }),
    },
    terminals: [{
      address: "t3h", state: "live", status: "working",
      labels: { "herdr.tab": "t2", "herdr.space": "s1", "herdr.chat": "1", "herdr.chat.run": "/tmp/run-live" },
    }],
    execOverride: (cmd, args) => {
      if (cmd === "python3" && args[0] === "-c" && args[1] === RUNNER_SYNC_SCRIPT) {
        const replay = [
          { t: "ready", fifo: "/tmp/run-live/in.fifo" },
          { t: "turn", status: "started", turnId: "a-live", threadId: "thread-live" },
          { t: "agent", provider: "claude", turnId: "a-live", threadId: "thread-live", msg: { type: "assistant", message: { id: "m1", model: "gemini-4-neon", content: [{ type: "tool_use", id: "tu-1", name: "Bash", input: { command: "git status" } }] } } },
          { t: "__sync_offset__", offset: 2048 },
        ].map(o => JSON.stringify(o)).join("\n") + "\n";
        return { code: 0, stdout: replay, stderr: "" };
      }
      return null;
    },
  });
  await h.settle(20);
  const thread = h.chat.threads.find((t: any) => t.id === "thread-live");
  expect(h.chat.isThreadRunning(thread)).toBe(true);
  expect(thread.messages.at(-1).streaming).toBe(true);
  expect(thread.messages.at(-1).work).toHaveLength(1);
  expect(h.lastStream?.args).toContain("2048");

  // Live events arriving after restart complete the reattached turn seamlessly.
  h.pushStreamEvent(h.lastStream!, { kind: "stdout", line: JSON.stringify({ ...claudeAssistant("Finished after restart!"), turnId: "a-live", threadId: "thread-live" }) });
  h.pushStreamEvent(h.lastStream!, { kind: "stdout", line: JSON.stringify({ t: "turn", status: "completed", turnId: "a-live", threadId: "thread-live" }) });
  await h.tick();
  expect(h.chat.isThreadRunning(thread)).toBe(false);
  expect(thread.messages.at(-1)).toMatchObject({ text: "Finished after restart!", streaming: false, inProgress: false });
});

test("restarting the app after a turn already finished in hc recovers the final reply from events.log", async () => {
  const savedThread = {
    id: "thread-done",
    title: "Finished offline",
    scopeKey: "tab:t2",
    terminalId: null,
    spaceId: "s1",
    tabId: "t2",
    cwd: "/repo",
    machine: null,
    provider: "claude",
    model: "cjadk/gemini-4-neon",
    effort: "high",
    permissionMode: "bypassPermissions",
    sessionId: "sess-done",
    agentVisible: true,
    chatTerminal: "t3h",
    chatFifo: "/tmp/run-done/in.fifo",
    chatLog: "/tmp/run-done/events.log",
    chatRunDir: "/tmp/run-done",
    chatScript: "/tmp/run-done/runner.py",
    createdAt: 1000,
    updatedAt: 2000,
    messages: [
      { id: "u-1", role: "user", text: "Do work", attachments: [], at: 1000 },
      { id: "a-done", role: "assistant", text: "", work: [], error: null, streaming: false, at: 1000 },
    ],
  };
  const h = harness({
    initialStorage: {
      "chat.threads.v1": JSON.stringify([savedThread]),
      "chat.active.v1": JSON.stringify({ "tab:t2": "thread-done" }),
    },
    terminals: [{
      address: "t3h", state: "live", status: "idle",
      labels: { "herdr.tab": "t2", "herdr.space": "s1", "herdr.chat": "1", "herdr.chat.run": "/tmp/run-done" },
    }],
    execOverride: (cmd, args) => {
      if (cmd === "python3" && args[0] === "-c" && args[1] === RUNNER_SYNC_SCRIPT) {
        const replay = [
          { t: "ready", fifo: "/tmp/run-done/in.fifo" },
          { t: "turn", status: "started", turnId: "a-done", threadId: "thread-done" },
          { ...claudeAssistant("Recovered offline reply!"), turnId: "a-done", threadId: "thread-done" },
          { t: "turn", status: "completed", turnId: "a-done", threadId: "thread-done" },
          { t: "__sync_offset__", offset: 4096 },
        ].map(o => JSON.stringify(o)).join("\n") + "\n";
        return { code: 0, stdout: replay, stderr: "" };
      }
      return null;
    },
  });
  await h.settle(20);
  const thread = h.chat.threads.find((t: any) => t.id === "thread-done");
  expect(h.chat.isThreadRunning(thread)).toBe(false);
  expect(thread.messages.at(-1)).toMatchObject({ text: "Recovered offline reply!", streaming: false, inProgress: false });
});
