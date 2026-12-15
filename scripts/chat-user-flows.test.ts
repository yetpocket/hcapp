import { expect, test } from "bun:test";
import { readFile, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as providers from "../defaults/mods/chat/providers.js";
import * as terminalSync from "../defaults/mods/chat/terminal-sync.js";
import * as terminalPrompt from "../defaults/mods/chat/terminal-prompt.js";
import * as minimap from "../defaults/mods/chat/minimap.js";
import * as voice from "../defaults/mods/chat/voice.js";
import * as artifacts from "../defaults/mods/chat/artifacts.js";
import * as commands from "../defaults/mods/chat/commands.js";
import * as storage from "../defaults/mods/chat/storage.js";

// Run the shipped Chat controller, not a copy of its decisions. Native layout,
// OS dialogs and real agents are deliberately outside this headless harness.
const source = (await readFile(new URL("../defaults/mods/chat/main.js", import.meta.url), "utf8"))
  .replace(/^import[\s\S]*?from\s+"[^"]+";\n/gm, "")
  .replace(/^export default /gm, "");

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

function harness(overrides: Record<string, any> = {}) {
  let context: any = { scopeKey: "terminal:t1", terminalId: "t1", spaceId: "sp1", cwd: "/repo", machine: null };
  const threads = ["t1", "t2"].map(terminalId => storage.createThread({ terminalId, spaceId: "sp1", cwd: "/repo" }));
  const calls: string[][] = [];
  const tasks: Promise<void>[] = [];
  const terminalInfo = new Map(threads.map(t => [t.terminalId, { address: t.terminalId, state: "live", status: "idle", program: { key: "claude", agent: true } }]));
  const bindings = {
    ...providers, ...terminalSync, ...terminalPrompt, ...minimap, ...voice, ...artifacts, ...commands, ...storage,
    View: class {}, checking: () => false, home: () => "/home/test", appHome: () => "/home/test/.config/herdr-app",
    exec: async () => ({ code: 0, stdout: "NONE\n", stderr: "" }),
    hc: async (args: string[]) => { calls.push(args); return { code: 0, stdout: "", stderr: "" }; },
    run: () => {}, pickFiles: async () => null, notify: () => {},
    stageImage: () => null, streamStop: () => {},
    terminalRows: () => null, writeTextFile: async () => null, readTextFile: async () => null,
    agents: () => [],
    shared: () => null, setShared: () => {},
    ...overrides,
  };
  const Chat = new Function(...Object.keys(bindings), `${source}\nreturn Chat;`)(...Object.values(bindings));
  const chat = new Chat();
  Object.assign(chat, {
    threads, activeMap: Object.fromEntries(threads.map(t => [storage.threadScopeKey(t), t.id])),
    prefs: {}, catalog: providers.buildCatalog(), activeStreams: new Map(), termSync: new Map(),
    draft: "", attachments: [], draftsByScope: new Map(), previewCache: new Map(),
    lastScopeKey: context.scopeKey, input: { set_value() {}, focus() {} },
  });
  chat.currentContext = () => context;
  chat.getTerminalInfo = (id: string) => terminalInfo.get(id);
  chat.persist = () => {};
  const pollActiveTerminal = chat.pollActiveTerminal.bind(chat);
  chat.pollActiveTerminal = () => {};
  const cx: any = { notify() {}, spawn(fn: (cx: any) => Promise<void>) { tasks.push(fn(cx)); } };
  return {
    chat, cx, calls, terminalInfo, threads,
    useRealPolling() { chat.pollActiveTerminal = pollActiveTerminal; },
    setContext(next: any) { context = next; chat.syncScope(context); },
    async drain() { while (tasks.length) await Promise.all(tasks.splice(0)); },
    switchTo(id: string) {
      context = { ...context, scopeKey: `terminal:${id}`, terminalId: id };
      chat.syncScope(context);
    },
  };
}

test("deleting an inactive Chat history item does not interrupt the current working terminal", async () => {
  const h = harness();
  const old = storage.createThread({ terminalId: "t1", spaceId: "sp1", cwd: "/repo" });
  h.chat.threads.push(old);
  h.terminalInfo.get("t1")!.status = "working";
  h.chat.deleteThread(old.id, h.cx);
  await h.drain();
  expect(h.calls).toEqual([]);
  expect(h.chat.threads.some((t: any) => t.id === old.id)).toBe(false);
  expect(h.chat.activeMap["terminal:t1"]).toBe(h.threads[0].id);
});

test("Stop still works when saved active history points to a pruned thread", async () => {
  const h = harness();
  h.chat.activeMap["terminal:t1"] = "no-longer-saved";
  h.terminalInfo.get("t1")!.status = "working";
  const thread = h.chat.activeThread(h.chat.currentContext());
  h.chat.stopThread(thread.id, h.cx);
  await h.drain();
  expect(h.calls).toEqual([["interrupt", "t1"]]);
});

test("a Stop callback retains the owning terminal after focus moves to another tab", async () => {
  const h = harness();
  h.terminalInfo.get("t1")!.status = "working";
  h.terminalInfo.get("t2")!.status = "working";
  h.switchTo("t2");
  h.chat.stopThread(h.threads[0].id, h.cx);
  await h.drain();
  expect(h.calls).toEqual([["interrupt", "t1"]]);
});

test("Enter while the terminal is working queues the turn and auto-sends once idle", async () => {
  const h = harness();
  h.terminalInfo.get("t1")!.status = "working";
  h.chat.draft = "next task";
  h.chat.attachments = [{ path: "/tmp/notes.txt", isImage: false }];
  h.chat.sendCurrent(h.cx);
  await h.drain();
  expect(h.calls).toEqual([]);
  expect(h.chat.draft).toBe("");
  expect(h.chat.attachments).toHaveLength(0);
  expect(h.chat.scopeQueue("terminal:t1")).toHaveLength(1);
  expect(h.chat.scopeQueue("terminal:t1")[0].text).toBe("next task");
  expect(h.chat.scopeQueue("terminal:t1")[0].attachments).toHaveLength(1);

  // Once the terminal becomes idle, flushQueued sends the queued turn automatically.
  h.terminalInfo.get("t1")!.status = "idle";
  expect(h.chat.flushQueued(h.cx)).toBe(true);
  await h.drain();
  expect(h.chat.scopeQueue("terminal:t1")).toHaveLength(0);
  expect(h.calls).toHaveLength(1);
  expect(h.calls[0][0]).toBe("send");
  expect(h.calls[0][2]).toBe("t1");
  expect(h.calls[0][3]).toContain("next task");
  expect(h.calls[0][3]).toContain("[Attached file: /tmp/notes.txt]");
});

test("immediate send while working injects directly into the running terminal without dropping queue", async () => {
  const h = harness();
  h.terminalInfo.get("t1")!.status = "working";
  h.chat.draft = "steer now";
  h.chat.sendCurrent(h.cx, null, { immediate: true });
  await h.drain();
  expect(h.chat.draft).toBe("");
  expect(h.calls).toEqual([
    ["send", "--force", "t1", "steer now"],
    // Enter only queues while Claude works; Ctrl+Enter is its send-now key.
    ["keys", "t1", "ctrl+enter"],
  ]);
});

test("two rapid submits keep the first in-flight prompt and queue the second", async () => {
  const sent = deferred<any>();
  const calls: string[][] = [];
  const h = harness({ hc: async (args: string[]) => { calls.push(args); return sent.promise; } });
  h.chat.draft = "first task";
  h.chat.sendCurrent(h.cx);
  const pending = h.chat.termSync.get("t1").pendingPrompt;
  h.chat.draft = "second task";
  h.chat.sendCurrent(h.cx);
  expect(calls).toHaveLength(1);
  expect(h.chat.termSync.get("t1").pendingPrompt).toBe(pending);
  expect(h.chat.draft).toBe("");
  expect(h.chat.scopeQueue("terminal:t1").map((q: any) => q.text)).toEqual(["second task"]);
  sent.resolve({ code: 0, stdout: "", stderr: "" });
  await h.drain();
});

test("a failed remote attachment upload never submits a prompt to either terminal", async () => {
  const calls: string[][] = [];
  const h = harness({ hc: async (args: string[]) => {
    calls.push(args);
    return { code: 1, stdout: "", stderr: JSON.stringify({ error: { message: "machine unavailable" } }) };
  } });
  const thread = storage.createThread({ terminalId: "box/t7", spaceId: "sp1", cwd: "/repo" });
  h.chat.threads.push(thread);
  h.chat.activeMap["terminal:box/t7"] = thread.id;
  h.terminalInfo.set("box/t7", { address: "box/t7", state: "live", status: "idle", program: { key: "claude", agent: true } });
  h.setContext({ scopeKey: "terminal:box/t7", terminalId: "box/t7", spaceId: "sp1", cwd: "/repo", machine: "box" });
  h.chat.draft = "review attached notes";
  h.chat.attachments = [{ path: "/tmp/notes.txt", name: "notes.txt", isImage: false }];
  h.chat.sendCurrent(h.cx);
  await h.drain();
  expect(calls).toEqual([["put", "--json", "box/t7", "/tmp/notes.txt"]]);
  expect(thread.bannerError).toBe("machine unavailable");
  expect(h.chat.termSync.get("box/t7").pendingPrompt).toBeNull();
});

test("cancelling an upload before it completes prevents a later terminal send", async () => {
  const uploaded = deferred<any>();
  const calls: string[][] = [];
  const h = harness({ hc: async (args: string[]) => {
    calls.push(args);
    return args[0] === "put" ? uploaded.promise : { code: 0, stdout: "", stderr: "" };
  } });
  const thread = storage.createThread({ terminalId: "box/t7", spaceId: "sp1", cwd: "/repo" });
  h.chat.threads.push(thread);
  h.chat.activeMap["terminal:box/t7"] = thread.id;
  h.terminalInfo.set("box/t7", { address: "box/t7", state: "live", status: "idle", program: { key: "claude", agent: true } });
  h.setContext({ scopeKey: "terminal:box/t7", terminalId: "box/t7", spaceId: "sp1", cwd: "/repo", machine: "box" });
  h.chat.draft = "review notes";
  h.chat.attachments = [{ path: "/tmp/notes.txt", name: "notes.txt", isImage: false }];
  h.chat.sendCurrent(h.cx);
  h.chat.stopThread(thread.id, h.cx);
  uploaded.resolve({ code: 0, stdout: JSON.stringify({ path: "/remote/notes.txt" }), stderr: "" });
  await h.drain();
  expect(calls.map(args => args[0])).toEqual(["put", "interrupt"]);
  expect(h.chat.termSync.get("box/t7").pendingPrompt).toBeNull();
});

test("a transcript record split across polls is not lost when its final bytes arrive", async () => {
  const line = JSON.stringify({ type: "user", uuid: "split", timestamp: "2026-12-05T00:00:00Z", message: { role: "user", content: "split 中文 message" } }) + "\n";
  const cut = Math.floor(line.length / 2);
  let reply = `FULL\tclaude\tsession-one\t${cut}\t/tmp/session-one.jsonl\n${line.slice(0, cut)}`;
  const h = harness({ exec: async () => ({ code: 0, stdout: reply, stderr: "" }) });
  h.useRealPolling();
  h.terminalInfo.get("t1").pid = 100;
  h.chat.pollActiveTerminal(h.cx, true);
  await h.drain();
  const ctx = h.chat.currentContext();
  expect(h.chat.displayedMessages(ctx, h.threads[0], h.terminalInfo.get("t1"))).toEqual([]);
  reply = `DELTA\tclaude\tsession-one\t${line.length}\t/tmp/session-one.jsonl\n${line.slice(cut)}`;
  h.chat.pollActiveTerminal(h.cx, true);
  await h.drain();
  expect(h.chat.displayedMessages(ctx, h.threads[0], h.terminalInfo.get("t1")).map((m: any) => m.text)).toEqual(["split 中文 message"]);
});

test("stopping a fallback stream preserves partial output when its reader finishes", async () => {
  const event = deferred<any>();
  const stopped: string[] = [];
  let reads = 0;
  const h = harness({
    streamStart: () => "stream-one",
    streamNext: () => ++reads === 1
      ? Promise.resolve({ kind: "stdout", line: JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "partial answer" }] } }) })
      : event.promise,
    streamStop: (id: string) => stopped.push(id),
  });
  h.setContext({ scopeKey: "space:sp1", terminalId: null, spaceId: "sp1", cwd: "/repo", machine: null });
  h.chat.draft = "fallback task";
  h.chat.sendCurrent(h.cx);
  await Promise.resolve();
  await Promise.resolve();
  const thread = h.chat.activeThread(h.chat.currentContext());
  expect(thread.messages.at(-1).text).toBe("partial answer");
  h.chat.stopThread(thread.id, h.cx);
  expect(stopped).toEqual(["stream-one"]);
  event.resolve(null);
  await h.drain();
  expect(thread.messages.at(-1)).toMatchObject({ text: "partial answer", streaming: false });
});

test("stopping an empty fallback stream keeps the stopped marker after reader cancellation", async () => {
  const event = deferred<any>();
  const h = harness({ streamStart: () => "empty-stream", streamNext: () => event.promise });
  h.setContext({ scopeKey: "space:sp1", terminalId: null, spaceId: "sp1", cwd: "/repo", machine: null });
  h.chat.draft = "fallback task";
  h.chat.sendCurrent(h.cx);
  const thread = h.chat.activeThread(h.chat.currentContext());
  h.chat.stopThread(thread.id, h.cx);
  event.resolve(null);
  await h.drain();
  expect(thread.messages.at(-1)).toMatchObject({ text: "*Stopped.*", streaming: false, error: null });
});

test("a file picker opened in one Chat does not add files to another Chat", async () => {
  const picked = deferred<string[]>();
  const h = harness({ pickFiles: () => picked.promise });
  h.chat.attachFiles(h.cx);
  h.switchTo("t2");
  h.chat.draft = "terminal two";
  picked.resolve(["/tmp/terminal-one.txt"]);
  await h.drain();
  expect(h.chat.attachments).toEqual([]);
  expect(h.chat.draft).toBe("terminal two");
});

test.skipIf(process.platform === "win32")("Chat submit and Stop reach only the owning terminal through a fake hc process", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hcapp-chat-actions-"));
  try {
    const cli = join(dir, "fake-hc");
    const log = join(dir, "calls.jsonl");
    await writeFile(cli, '#!/usr/bin/env python3\nimport json, os, sys\nwith open(os.environ["TEST_HC_LOG"], "a") as f:\n f.write(json.dumps(sys.argv[1:]) + "\\n")\n', { mode: 0o755 });
    const h = harness({
      hc: async (args: string[]) => {
        const p = Bun.spawn([cli, ...args], { env: { ...process.env, TEST_HC_LOG: log }, stdout: "pipe", stderr: "pipe" });
        return { code: await p.exited, stdout: await new Response(p.stdout).text(), stderr: await new Response(p.stderr).text() };
      },
    });
    h.chat.draft = "literal 'quotes'; $(do-not-run) 中文";
    h.chat.sendCurrent(h.cx);
    await h.drain();
    h.terminalInfo.get("t1")!.status = "working";
    h.terminalInfo.get("t2")!.status = "working";
    h.switchTo("t2");
    h.chat.stopThread(h.threads[0].id, h.cx);
    await h.drain();
    const actual = (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    expect(actual).toEqual([
      ["send", "--force", "t1", "literal 'quotes'; $(do-not-run) 中文"],
      ["interrupt", "t1"],
    ]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Chat keeps its place at the end through growth, and a reader's place after scrolling up", async () => {
  const { timelineScrollStep } = await import("../defaults/mods/chat/scroll.js");
  const at = (offset: number, contentHeight = 2000, viewportHeight = 600) =>
    ({ force: false, measurable: true, offset, contentHeight, viewportHeight });
  const hidden = { force: false, measurable: false, offset: 0, contentHeight: 0, viewportHeight: 0 };
  const steps = (cases: any[]) => cases.reduce((state, c) => timelineScrollStep(state, c), { following: true, lastOffset: null });

  // Reading at the end, with nothing new: no scroll needed.
  expect(steps([at(1400)])).toMatchObject({ follow: false, following: true });
  // An agent answers while Terminal is shown: the offset stays, the content grows,
  // and Chat comes back at the newest message instead of mid-history.
  expect(steps([at(1400), hidden, at(1400, 2600)])).toMatchObject({ follow: true, following: true });
  // Scrolling up to read pauses following; growth doesn't pull the view back.
  expect(steps([at(1400), at(900)])).toMatchObject({ follow: false, following: false });
  expect(steps([at(1400), at(900), hidden, at(900, 2600)])).toMatchObject({ follow: false, lastOffset: 900 });
  // Back at the end resumes following.
  expect(steps([at(1400), at(900), at(2000, 2600)])).toMatchObject({ follow: false, following: true });
  // Sending a message always shows it.
  expect(timelineScrollStep({ following: false, lastOffset: 900 },
    { force: true, measurable: true, offset: 900, contentHeight: 2600, viewportHeight: 600 })).toMatchObject({ follow: true });
  // Switching from a shorter/empty tab that was already at its own bottom still
  // requests a bottom scroll for the upcoming switched-to tab's layout.
  expect(timelineScrollStep({ following: true, lastOffset: null, expectBottom: false },
    { force: true, measurable: true, offset: 700, contentHeight: 1500, viewportHeight: 800 }))
    .toMatchObject({ follow: true, following: true, expectBottom: true });
  // Scrolling up immediately after a synchronous scroll_to_bottom() landed pauses
  // following even when lastOffset is null.
  expect(timelineScrollStep({ following: true, lastOffset: null, expectBottom: true },
    { force: false, measurable: true, offset: 3000, contentHeight: 5000, viewportHeight: 800 }))
    .toMatchObject({ follow: false, following: false, lastOffset: 3000, expectBottom: false });
  // Staying at the bottom after a synchronous scroll_to_bottom() keeps following.
  expect(timelineScrollStep({ following: true, lastOffset: null, expectBottom: true },
    { force: false, measurable: true, offset: 4200, contentHeight: 5000, viewportHeight: 800 }))
    .toMatchObject({ follow: false, following: true, lastOffset: 4200, expectBottom: false });
});
