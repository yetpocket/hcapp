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
import * as scroll from "../defaults/mods/chat/scroll.js";
import * as storage from "../defaults/mods/chat/storage.js";

const source = (await readFile(new URL("../defaults/mods/chat/main.js", import.meta.url), "utf8"))
  .replace(/^import[\s\S]*?from\s+"[^"]+";\n/gm, "")
  .replace(/^export default /gm, "");

function createChatHarness(overrides: Record<string, any> = {}) {
  const hcCalls: string[][] = [];
  const execCalls: Array<{ cmd: string; args: string[] }> = [];
  const runCalls: Array<{ name: string; args: any }> = [];
  const notices: any[] = [];
  const writtenFiles: Array<{ path: string; text: string }> = [];
  const tasks: Promise<void>[] = [];
  const store = new Map<string, string>();
  let context: any = { scopeKey: "terminal:t1", terminalId: "t1", spaceId: "sp1", spaceName: "hcapp", cwd: "/repo", machine: null };
  const threads = [storage.createThread({ terminalId: "t1", spaceId: "sp1", cwd: "/repo" })];
  const terminalInfo = new Map<string, any>([
    ["t1", { address: "t1", pid: 4242, state: "live", status: "idle", program: { key: "claude", agent: true } }],
  ]);
  let mockAgents: any[] = [];
  let mockScreen = "";
  let mockPollReply = "NONE\n";

  const bindings = {
    ...providers,
    ...terminalSync,
    ...terminalPrompt,
    ...minimap,
    ...voice,
    ...artifacts,
    ...commands,
    ...scroll,
    ...storage,
    View: class {},
    checking: () => false,
    home: () => "/home/test",
    appHome: () => "/home/test/.config/herdr-app",
    window: () => ({ platform: "macos", visible: true }),
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    },
    hc: async (args: string[]) => {
      hcCalls.push(args);
      if (args[0] === "read") return { code: 0, stdout: mockScreen, stderr: "" };
      if (args[0] === "get") return { code: 0, stdout: JSON.stringify({ pid: 4242 }), stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
    exec: async (cmd: string, args: string[]) => {
      execCalls.push({ cmd, args });
      if (cmd === "sh" && args[2] === "chat-sync") {
        return { code: 0, stdout: mockPollReply, stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
    run: (name: string, args: any) => { runCalls.push({ name, args }); },
    notify: (n: any) => { notices.push(n); },
    pickFiles: async () => null,
    stageImage: () => null,
    streamStop: () => {},
    terminalRows: () => null,
    readTextFile: async () => null,
    writeTextFile: async (path: string, text: string) => {
      writtenFiles.push({ path, text });
      return null;
    },
    agents: () => mockAgents,
    shared: () => null,
    setShared: () => {},
    ...overrides,
  };

  const Chat = new Function(...Object.keys(bindings), `${source}\nreturn Chat;`)(...Object.values(bindings));
  const chat = new Chat();
  let inputVal = "";
  Object.assign(chat, {
    threads,
    activeMap: { [storage.threadScopeKey(threads[0])]: threads[0].id },
    prefs: { provider: "claude", model: "claude-sonnet-4-6", effort: "high", permissionMode: "acceptEdits" },
    catalog: providers.buildCatalog(),
    activeStreams: new Map(),
    termSync: new Map(),
    expandedWork: new Set(),
    expandedSteps: new Set(),
    expandedPlans: new Set(),
    draft: "",
    attachments: [],
    citations: [],
    queuedByScope: new Map(),
    stashByScope: new Map(),
    editingQueueId: null,
    promptHistoryNav: { index: -1, savedDraft: "" },
    workingSinceByScope: new Map(),
    draftsByScope: new Map(),
    previewCache: new Map(),
    filesCache: new Map(),
    skillsCache: new Map(),
    commandsCache: new Map(),
    gitRefsCache: new Map(),
    gitStatusCache: new Map(),
    lastScopeKey: context.scopeKey,
    findOpen: false,
    findQuery: "",
    findActiveIdx: 0,
    promptCollapsed: false,
    promptSending: false,
    promptQuestionIndex: 0,
    promptAnswers: {},
    promptLastId: null,
    secretValue: "",
    timeline: { following: true, lastOffset: null, expectBottom: false },
    scrollByScope: new Map(),
    activeScrollKey: context.scopeKey,
    pendingScrollOffset: null,
    restoringOffset: null,
    timelineScroll: {
      scroll_to_item() {},
      scroll_to_bottom() {},
      set_offset() {},
      offset: () => ({ x: 0, y: 0 }),
      content_size: () => ({ width: 0, height: 0 }),
      viewport_size: () => ({ width: 0, height: 0 }),
    },
    input: {
      value: () => inputVal,
      set_value: (v: string) => { inputVal = v; },
      selected_range: () => ({ start: inputVal.length, end: inputVal.length }),
      set_selected_range() {},
      focus() {},
    },
    findInput: { value: () => chat.findQuery, set_value() {}, focus() {} },
    renameInput: { value: () => renameVal, set_value: (v: string) => { renameVal = v; }, focus() {} },
    savePlanInput: { value: () => chat.savePlanPath, set_value() {}, focus() {} },
    secretInput: { value: () => chat.secretValue, set_value: (v: string) => { chat.secretValue = v; }, focus() {} },
    pickerInput: { value: () => "", set_value() {}, focus() {} },
    historyInput: { value: () => "", set_value() {}, focus() {} },
  });
  let renameVal = "";
  chat.currentContext = () => context;
  chat.getTerminalInfo = (id: string) => terminalInfo.get(id);
  chat.persist = () => {};
  const cx: any = {
    notify() {},
    stop_propagation() {},
    write_to_clipboard() {},
    spawn(fn: (cx: any) => Promise<void>) { tasks.push(fn(cx)); },
  };

  return {
    chat,
    cx,
    hcCalls,
    execCalls,
    runCalls,
    notices,
    writtenFiles,
    terminalInfo,
    threads,
    setContext(next: any) { context = next; chat.syncScope(context); },
    setScreen(s: string) { mockScreen = s; },
    setPollReply(r: string) { mockPollReply = r; },
    setAgents(list: any[]) { mockAgents = list; },
    setRenameValue(v: string) { renameVal = v; },
    async drain() { while (tasks.length) await Promise.all(tasks.splice(0)); },
  };
}

test("terminal Bash approval is detected via poll, unblocks composer, and supports click Approve or composer decline-with-feedback", async () => {
  const h = createChatHarness();
  h.terminalInfo.get("t1").status = "blocked";
  h.setScreen([
    "Bash command",
    "  git push --force",
    "Do you want to proceed?",
    "❯ 1. Yes",
    "  2. Yes, and don't ask again",
    "  3. No",
    "Esc to cancel",
  ].join("\n"));

  h.chat.pollActiveTerminal(h.cx, true);
  await h.drain();

  const ctx = h.chat.currentContext();
  const prompt = h.chat.activeTerminalPrompt(ctx, h.terminalInfo.get("t1"));
  expect(prompt?.kind).toBe("approval");
  expect(prompt?.requestKind).toBe("command");
  expect(h.chat.isTerminalBusy("t1", h.terminalInfo.get("t1"))).toBe(false);

  // Clicking option 0 (Approve) dispatches `hc keys t1 enter`
  h.hcCalls.length = 0;
  h.chat.respondToTerminalPrompt(h.cx, prompt, { type: "option", optionIndex: 0 });
  await h.drain();
  expect(h.hcCalls[0]).toEqual(["keys", "t1", "enter"]);

  // Typing feedback in composer while approval is active declines & redirects instead of queueing
  h.chat.pollActiveTerminal(h.cx, true);
  await h.drain();
  h.hcCalls.length = 0;
  h.chat.draft = "Do not force push, use --force-with-lease";
  h.chat.sendCurrent(h.cx);
  await h.drain();
  expect(h.chat.draft).toBe("");
  expect(h.hcCalls.slice(0, 2)).toEqual([
    ["keys", "t1", "down", "down", "enter"],
    ["send", "--force", "t1", "Do not force push, use --force-with-lease"],
  ]);
});

test("multi-question AskUserQuestion from Claude transcript supports step navigation, 1-9 shortcuts, and custom composer answer", async () => {
  const h = createChatHarness();
  const askLine = JSON.stringify({
    uuid: "ask-u1",
    type: "assistant",
    timestamp: "2026-12-07T00:00:00Z",
    message: {
      role: "assistant",
      model: "claude-opus-4-6",
      content: [{
        type: "tool_use",
        id: "tu-ask",
        name: "AskUserQuestion",
        input: {
          questions: [
            {
              header: "Format",
              question: "Output format?",
              multiSelect: false,
              options: [
                { label: "JSON", description: "Machine readable" },
                { label: "YAML", description: "Human readable" },
              ],
            },
            {
              header: "Checks",
              question: "Enable checks?",
              multiSelect: true,
              options: [
                { label: "Lint", description: "" },
                { label: "Typecheck", description: "" },
              ],
            },
          ],
        },
      }],
    },
  }) + "\n";
  h.setPollReply(`FULL\tclaude\tsid-1\t${askLine.length}\t/tmp/sid-1.jsonl\n${askLine}`);
  h.terminalInfo.get("t1").status = "blocked";

  h.chat.pollActiveTerminal(h.cx, true);
  await h.drain();

  const ctx = h.chat.currentContext();
  const prompt = h.chat.activeTerminalPrompt(ctx, h.terminalInfo.get("t1"));
  expect(prompt?.kind).toBe("question");
  expect(prompt?.questions).toHaveLength(2);

  // Press digit "2" while composer is unfocused -> picks YAML on Q1 and auto-advances to Q2
  h.chat.inputFocused = false;
  h.chat.onKeyDown({ key: "2", modifiers: {} }, h.cx);
  expect(h.chat.promptQuestionIndex).toBe(1);
  expect(h.chat.promptAnswers.Format).toEqual({ selectedIndices: [1], customText: "" });

  // Toggle both checkboxes on Q2 and submit
  h.hcCalls.length = 0;
  h.chat.toggleQuestionOption(prompt, 1, 0, h.cx);
  h.chat.toggleQuestionOption(prompt, 1, 1, h.cx);
  h.chat.submitQuestionAnswers(prompt, h.cx);
  await h.drain();

  expect(h.hcCalls.slice(0, 3)).toEqual([
    ["keys", "t1", "2"],
    ["keys", "t1", "space", "down", "space", "enter"],
    ["keys", "t1", "enter"],
  ]);
});

test("masked password prompt sends secret directly to terminal and clears secret without storing in thread history", async () => {
  const h = createChatHarness();
  h.terminalInfo.get("t1").status = "blocked";
  h.setScreen("Enter passphrase for key '/Users/dev/.ssh/id_ed25519':");

  h.chat.pollActiveTerminal(h.cx, true);
  await h.drain();
  const prompt = h.chat.activeTerminalPrompt(h.chat.currentContext(), h.terminalInfo.get("t1"));
  expect(prompt?.kind).toBe("input");
  expect(prompt?.secret).toBe(true);

  h.hcCalls.length = 0;
  h.chat.secretValue = "top-secret-passphrase";
  h.chat.submitSecretPrompt(h.cx);
  await h.drain();

  expect(h.hcCalls[0]).toEqual(["send", "--force", "t1", "top-secret-passphrase"]);
  expect(h.chat.secretValue).toBe("");
  expect(h.threads[0].messages).toHaveLength(0);
});

test("raw blocked terminal fallback allows quick key reply and direct composer reply", async () => {
  const h = createChatHarness();
  h.terminalInfo.get("t1").status = "blocked";
  h.setScreen("Interactive deploy script\nChoose region [us-east/eu-west]:");

  h.chat.pollActiveTerminal(h.cx, true);
  await h.drain();
  const prompt = h.chat.activeTerminalPrompt(h.chat.currentContext(), h.terminalInfo.get("t1"));
  expect(prompt?.kind).toBe("raw-blocked");
  expect(prompt?.screenExcerpt).toContain("Choose region");

  h.hcCalls.length = 0;
  h.chat.draft = "eu-west";
  h.chat.sendCurrent(h.cx);
  await h.drain();
  expect(h.hcCalls[0]).toEqual(["send", "--force", "t1", "eu-west"]);
});

test("send immediately while Claude is working steers the running turn with Ctrl+Enter", async () => {
  const h = createChatHarness();
  h.terminalInfo.get("t1").status = "working";
  h.hcCalls.length = 0;
  h.chat.draft = "steer the running turn";
  h.chat.sendCurrent(h.cx, null, { immediate: true });
  await h.drain();
  expect(h.hcCalls.filter(c => c[0] === "send" || c[0] === "keys")).toEqual([
    ["send", "--force", "t1", "steer the running turn"],
    ["keys", "t1", "ctrl+enter"],
  ]);

  // An idle agent already submits on Enter; no send-now key is needed.
  h.terminalInfo.get("t1").status = "idle";
  h.chat.ensureTermSync("t1").pendingPrompt = null;
  h.hcCalls.length = 0;
  h.chat.draft = "plain send";
  h.chat.sendCurrent(h.cx, null, { immediate: true });
  await h.drain();
  expect(h.hcCalls.filter(c => c[0] === "send" || c[0] === "keys")).toEqual([["send", "--force", "t1", "plain send"]]);

  // Other providers keep their own queueing semantics.
  const codex = createChatHarness();
  codex.terminalInfo.get("t1").status = "working";
  codex.terminalInfo.get("t1").program = { key: "codex", agent: true };
  codex.chat.draft = "steer codex";
  codex.chat.sendCurrent(codex.cx, null, { immediate: true });
  await codex.drain();
  expect(codex.hcCalls.filter(c => c[0] === "send" || c[0] === "keys")).toEqual([["send", "--force", "t1", "steer codex"]]);
});

test.skipIf(process.platform === "win32")("real fake hc subprocess round-trips terminal read, keys approval, and send", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hcapp-chat-prompt-hc-"));
  try {
    const logPath = join(dir, "hc.jsonl");
    const fakeHc = join(dir, "hc");
    await writeFile(
      fakeHc,
      [
        "#!/usr/bin/env python3",
        "import json, os, sys",
        "args = sys.argv[1:]",
        'with open(os.environ["TEST_HC_LOG"], "a") as f: f.write(json.dumps(args) + "\\n")',
        'if args and args[0] == "read":',
        '  print("Bash command\\n  npm test\\nDo you want to proceed?\\n❯ 1. Yes\\n  2. No\\nEsc to cancel")',
        'elif args and args[0] == "get":',
        '  print(json.dumps({"pid": 9999}))',
      ].join("\n"),
      { mode: 0o755 },
    );

    const runFakeHc = async (args: string[]) => {
      const p = Bun.spawn([fakeHc, ...args], {
        env: { PATH: "/usr/bin:/bin", TEST_HC_LOG: logPath },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(p.stdout).text(),
        new Response(p.stderr).text(),
        p.exited,
      ]);
      return { code, stdout, stderr };
    };

    const h = createChatHarness({ hc: runFakeHc });
    h.terminalInfo.get("t1").status = "blocked";
    h.chat.pollActiveTerminal(h.cx, true);
    await h.drain();

    const prompt = h.chat.activeTerminalPrompt(h.chat.currentContext(), h.terminalInfo.get("t1"));
    expect(prompt?.kind).toBe("approval");
    expect(prompt?.detail).toContain("npm test");

    h.chat.respondToTerminalPrompt(h.cx, prompt, { type: "option", optionIndex: 0 });
    await h.drain();

    const recorded = (await readFile(logPath, "utf8"))
      .trim()
      .split("\n")
      .map(l => JSON.parse(l));
    expect(recorded.some(args => args[0] === "read" && args[1] === "t1")).toBe(true);
    expect(recorded.some(args => args[0] === "keys" && args[1] === "t1" && args[2] === "enter")).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("composer power-ups: prompt history recall, stash, queued edit, citations, terminal snapshot, rename, find, fork, plan save, live /model", async () => {
  const h = createChatHarness();
  const thread = h.threads[0];
  thread.messages = [
    { id: "m1", role: "user", text: "first question", at: 1 },
    {
      id: "m2",
      role: "assistant",
      text: "Here is the answer about authentication.",
      work: [{ id: "w1", kind: "tool", title: "Grep", detail: "jwt_secret", output: "src/auth.ts:12", status: "done" }],
      proposedPlan: { title: "Auth Upgrade", markdown: "# Auth Upgrade\n\nRotate signing keys." },
      at: 2,
    },
    { id: "m3", role: "user", text: "second question", at: 3 },
  ];

  // 1. Prompt history recall via ArrowUp / ArrowDown preserves unsent draft
  h.chat.inputFocused = true;
  h.chat.draft = "";
  h.chat.onKeyDown({ key: "up", modifiers: {} }, h.cx);
  expect(h.chat.draft).toBe("second question");
  h.chat.onKeyDown({ key: "up", modifiers: {} }, h.cx);
  expect(h.chat.draft).toBe("first question");
  h.chat.onKeyDown({ key: "down", modifiers: {} }, h.cx);
  expect(h.chat.draft).toBe("second question");
  h.chat.onKeyDown({ key: "down", modifiers: {} }, h.cx);
  expect(h.chat.draft).toBe("");

  // 2. Prompt stash save & pop
  h.chat.draft = "stashed refactor idea";
  h.chat.stashCurrentDraft(h.cx);
  expect(h.chat.draft).toBe("");
  const stashed = h.chat.scopeStash("terminal:t1");
  expect(stashed).toHaveLength(1);
  h.chat.popStashedDraft("terminal:t1", stashed[0].id, h.cx, true);
  expect(h.chat.draft).toBe("stashed refactor idea");
  expect(h.chat.scopeStash("terminal:t1")).toHaveLength(0);

  // 3. Queued message edit in place
  h.terminalInfo.get("t1").status = "working";
  h.chat.draft = "queued v1";
  h.chat.sendCurrent(h.cx);
  const qItem = h.chat.scopeQueue("terminal:t1")[0];
  expect(qItem.text).toBe("queued v1");
  h.chat.editQueued("terminal:t1", qItem.id, h.cx);
  expect(h.chat.editingQueueId).toBe(qItem.id);
  h.chat.draft = "queued v2 updated";
  h.chat.sendCurrent(h.cx);
  expect(h.chat.editingQueueId).toBeNull();
  expect(h.chat.scopeQueue("terminal:t1")[0].text).toBe("queued v2 updated");
  h.chat.removeQueued("terminal:t1", qItem.id, h.cx);
  h.terminalInfo.get("t1").status = "idle";

  // 4. Citations + Terminal snapshot attach & send
  h.setScreen("PASS 42 tests");
  h.chat.attachTerminalSnapshot(h.cx);
  await h.drain();
  h.chat.addCitation("Quote", "Here is the answer", "quote", h.cx);
  expect(h.chat.citations).toHaveLength(2);
  h.hcCalls.length = 0;
  h.chat.draft = "Please double-check this";
  h.chat.sendCurrent(h.cx);
  await h.drain();
  expect(h.chat.citations).toHaveLength(0);
  const sentPayload = h.hcCalls.find(a => a[0] === "send")?.[3] ?? "";
  expect(sentPayload).toContain("PASS 42 tests");
  expect(sentPayload).toContain("> Here is the answer");
  expect(sentPayload).toContain("Please double-check this");

  // 5. Find in thread auto-expands work log and proposed plan
  h.chat.openFindBar(h.cx);
  h.chat.findQuery = "jwt_secret";
  h.chat.focusActiveFindMatch(h.cx);
  expect(h.chat.expandedWork.has("m2")).toBe(true);
  h.chat.findQuery = "Rotate signing keys";
  h.chat.focusActiveFindMatch(h.cx);
  expect(h.chat.expandedPlans.has("m2")).toBe(true);
  h.chat.closeFindBar(h.cx);
  expect(h.chat.findOpen).toBe(false);

  // 6. Save proposed plan to workspace
  h.chat.savingPlanFor = "m2";
  h.chat.savePlanPath = "docs/auth-plan.md";
  h.chat.commitSavePlan(h.cx);
  await h.drain();
  expect(h.writtenFiles).toEqual([{ path: "/repo/docs/auth-plan.md", text: "# Auth Upgrade\n\nRotate signing keys.\n" }]);

  // 7. Inline thread rename
  h.chat.startThreadRename(thread, h.cx);
  h.setRenameValue("Auth Refactor");
  h.chat.commitThreadRename(h.cx);
  expect(thread.title).toBe("Auth Refactor");

  // 8. Live session /model, /plan, /compact commands
  h.hcCalls.length = 0;
  h.chat.applyLiveSessionModel("claude", "claude-opus-4-6", h.cx);
  h.chat.runBuiltinCommand("plan", h.cx);
  h.chat.runBuiltinCommand("compact", h.cx);
  await h.drain();
  const sentTexts = h.hcCalls.filter(a => a[0] === "send").map(a => a[3]);
  expect(sentTexts).toContain("/model claude-opus-4-6");
  expect(sentTexts).toContain("/plan");
  expect(sentTexts).toContain("/compact");

  // 9. Fork from message creates independent thread with fork divider
  h.chat.forkFromMessage(1, h.cx);
  const forked = h.chat.activeThread(h.chat.currentContext());
  expect(forked.id).not.toBe(thread.id);
  expect(forked.title).toContain("(fork)");
  expect(forked.messages.at(-1)).toMatchObject({ role: "system", kind: "fork" });

  // 10. Other blocked agents alert excludes current terminal
  h.setAgents([
    { address: "t1", status: "blocked", tab_name: "current" },
    { address: "t2", status: "blocked", tab_name: "backend", space_name: "api" },
    { address: "t3", status: "working", tab_name: "worker" },
  ]);
  expect(h.chat.otherBlockedAgents(h.chat.currentContext()).map((a: any) => a.address)).toEqual(["t2"]);
});

test("timeline minimap jumps to selected turns, supports Alt+Up/Alt+Down navigation, and Escape dismisses hover preview", () => {
  const scrolledTo: number[] = [];
  let scrolledBottom = 0;
  const h = createChatHarness();
  h.chat.timelineScroll = {
    scroll_to_item: (idx: number) => scrolledTo.push(idx),
    scroll_to_bottom: () => { scrolledBottom += 1; },
    set_offset() {},
    offset: () => ({ x: 0, y: 1400 }),
    content_size: () => ({ width: 780, height: 2000 }),
    viewport_size: () => ({ width: 780, height: 600 }),
  };
  h.chat.minimapHoverIndex = null;
  h.chat.minimapPinnedIndex = null;
  h.chat.minimapPinnedOffset = null;
  h.threads[0].messages = [
    { id: "u1", role: "user", text: "Turn 1", at: 1 },
    { id: "a1", role: "assistant", text: "Reply 1", at: 2 },
    { id: "u2", role: "user", text: "Turn 2", at: 3 },
    { id: "a2", role: "assistant", text: "Reply 2", at: 4 },
    { id: "u3", role: "user", text: "Turn 3", at: 5 },
    { id: "a3", role: "assistant", text: "Reply 3", at: 6 },
  ];

  // Jump directly to turn 1 (rowIndex 2) while currently at the bottom: the
  // immediate render must not overwrite the pending item jump with scroll_to_bottom.
  const items = minimap.deriveMinimapItems(h.threads[0].messages);
  h.chat.jumpToMinimapItem(items[1], h.cx, 0);
  h.chat.syncTimelineScroll(h.threads[0].messages.length);
  expect(scrolledTo).toEqual([2]);
  expect(scrolledBottom).toBe(0);
  expect(h.chat.timeline.following).toBe(false);
  expect(h.chat.minimapPinnedIndex).toBe(1);

  // Alt+Up steps to turn 0 (rowIndex 0), Alt+Down steps back to turn 1 (rowIndex 2)
  h.chat.onKeyDown({ key: "up", modifiers: { alt: true } }, h.cx);
  expect(scrolledTo.at(-1)).toBe(0);
  expect(h.chat.minimapPinnedIndex).toBe(0);
  h.chat.onKeyDown({ key: "down", modifiers: { alt: true } }, h.cx);
  expect(scrolledTo.at(-1)).toBe(2);
  expect(h.chat.minimapPinnedIndex).toBe(1);

  // Escape clears minimap hover preview before triggering other dismiss actions
  h.chat.minimapHoverIndex = 1;
  h.chat.onKeyDown({ key: "escape", modifiers: {} }, h.cx);
  expect(h.chat.minimapHoverIndex).toBeNull();
});

test("switching tabs preserves each tab's scrolled offset and bottom-following state", () => {
  const h = createChatHarness();
  let curOffset = 4200;
  let curContent = 5000;
  const curViewport = 800;
  const calls: Array<string> = [];
  h.chat.timelineScroll = {
    scroll_to_item: (idx: number) => calls.push(`item:${idx}`),
    scroll_to_bottom: () => {
      calls.push("bottom");
      curOffset = Math.max(0, curContent - curViewport);
    },
    set_offset: (x: number, y: number) => {
      calls.push(`offset:${x},${y}`);
      curOffset = Math.min(y, Math.max(0, curContent - curViewport));
    },
    offset: () => ({ x: 0, y: curOffset }),
    content_size: () => ({ width: 780, height: curContent }),
    viewport_size: () => ({ width: 780, height: curViewport }),
  };
  h.chat.lastScopeKey = "terminal:t1";
  h.chat.activeScrollKey = "terminal:t1";
  h.chat.timeline = { following: true, lastOffset: null, expectBottom: true };

  // User wheels up to 1850 on tab 1 without triggering a Chat render, then switches to tab 2.
  curOffset = 1850;
  h.chat.syncScope({ scopeKey: "terminal:t2" });
  curContent = 1600;
  h.chat.syncTimelineScroll(4);
  expect(calls.at(-1)).toBe("bottom"); // First visit to tab 2 starts at bottom.
  expect(curOffset).toBe(800);

  // Switch back to tab 1: must restore exact saved offset 1850, not jump to bottom.
  h.chat.syncScope({ scopeKey: "terminal:t1" });
  curContent = 5000;
  h.chat.syncTimelineScroll(12);
  expect(calls.at(-1)).toBe("offset:0,1850");
  expect(h.chat.timeline.following).toBe(false);
  expect(curOffset).toBe(1850);

  // Switch back to tab 2: tab 2 was at bottom, so it stays at bottom.
  h.chat.syncScope({ scopeKey: "terminal:t2" });
  curContent = 2400; // Grew while away.
  h.chat.syncTimelineScroll(6);
  expect(calls.at(-1)).toBe("bottom");
  expect(h.chat.timeline.following).toBe(true);
  expect(curOffset).toBe(1600);

  // Return to tab 1, scroll all the way down to bottom, switch away and back -> stays at bottom.
  h.chat.syncScope({ scopeKey: "terminal:t1" });
  curContent = 5000;
  h.chat.syncTimelineScroll(12);
  expect(curOffset).toBe(1850);
  curOffset = 4200; // Wheeled down to bottom without an extra render.
  h.chat.syncScope({ scopeKey: "terminal:t2" });
  curContent = 2400;
  h.chat.syncTimelineScroll(6);
  h.chat.syncScope({ scopeKey: "terminal:t1" });
  curContent = 5400;
  h.chat.syncTimelineScroll(14);
  expect(calls.at(-1)).toBe("bottom");
  expect(h.chat.timeline.following).toBe(true);
  expect(curOffset).toBe(4600);
});

test("voice dictation streams levels/partial/final into composer and Read Aloud supports rate cycling and stop", async () => {
  const streams = new Map<string, Array<any>>();
  const stopped: string[] = [];
  let seq = 0;

  const h = createChatHarness({
    streamStart: (cmd: string, args: string[]) => {
      const id = `s-${++seq}:${cmd}:${args.join(" ")}`;
      if (cmd === "sh") {
        streams.set(id, [
          { kind: "stdout", line: JSON.stringify({ kind: "ready" }) },
          { kind: "stdout", line: JSON.stringify({ kind: "level", rms: 0.8 }) },
          { kind: "stdout", line: JSON.stringify({ kind: "partial", text: "refactor the" }) },
          { kind: "stdout", line: JSON.stringify({ kind: "final", text: "refactor the chat mod" }) },
          { kind: "exit", code: 0 },
        ]);
      } else {
        streams.set(id, [{ kind: "exit", code: 0 }]);
      }
      return id;
    },
    streamNext: async (id: string) => streams.get(id)?.shift() ?? null,
    streamStop: (id: string) => { stopped.push(id); },
  });
  h.chat.voiceLevels = [0.1, 0.2, 0.2, 0.2];
  h.chat.ttsRate = 1;

  // Voice dictation appends transcribed text to draft cleanly
  h.chat.draft = "Please";
  h.chat.startVoiceDictation(h.cx);
  await h.drain();
  expect(h.chat.draft).toBe("Please refactor the chat mod");
  expect(h.chat.voiceActive).toBe(false);
  expect(h.chat.voiceLevels.at(-1)).toBe(0.8);

  // Read Aloud starts `say`, cycles rate, and stops cleanly
  const started: string[] = [];
  const hTts = createChatHarness({
    streamStart: (cmd: string, args: string[]) => {
      const id = `tts-${++seq}`;
      started.push(`${cmd} ${args.join(" ")}`);
      return id;
    },
    streamNext: () => new Promise(() => {}),
    streamStop: (id: string) => { stopped.push(id); },
  });
  hTts.chat.ttsRate = 1;
  hTts.chat.startReadAloud("m1", "Hello from Herdr", hTts.cx);
  expect(started[0]).toBe("say -r 185 Hello from Herdr");
  expect(hTts.chat.ttsMsgId).toBe("m1");

  hTts.chat.cycleTtsRate(hTts.cx);
  expect(hTts.chat.ttsRate).toBe(1.25);
  expect(started[1]).toBe("say -r 231 Hello from Herdr");

  hTts.chat.stopReadAloud(hTts.cx);
  expect(hTts.chat.ttsStreamId).toBeNull();
  expect(stopped.length).toBeGreaterThanOrEqual(2);
});

test.skipIf(process.platform === "win32")("chunked DELTA streams >2MB transcript growth without exceeding exec output cap and recovers from repeated poll errors", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hcapp-chat-bigdelta-"));
  try {
    const configDir = join(dir, ".claude");
    const sessionsDir = join(configDir, "sessions");
    const projDir = join(configDir, "projects", "-repo");
    await Bun.write(join(sessionsDir, `${process.pid}.json`), JSON.stringify({ sessionId: "big-sid", cwd: "/repo" }));

    // Build a ~5.2MB JSONL file (larger than max_chunk=2MB so it requires 3 chunked DELTAs).
    const pad = "x".repeat(4000);
    const lines: string[] = [
      JSON.stringify({ uuid: "u0", type: "user", timestamp: "2026-12-07T00:00:00Z", message: { role: "user", content: "audit repo" } }),
    ];
    for (let i = 0; i < 1200; i++) {
      lines.push(JSON.stringify({
        uuid: `t-${i}`,
        type: "assistant",
        timestamp: "2026-12-07T00:01:00Z",
        message: { role: "assistant", model: "DeepSeek-V4.1-Flash", content: [{ type: "thinking", thinking: `${i}:${pad}` }] },
      }));
    }
    lines.push(JSON.stringify({
      uuid: "final-msg",
      type: "assistant",
      timestamp: "2026-12-07T01:00:00Z",
      message: { role: "assistant", model: "DeepSeek-V4.1-Flash", content: [{ type: "text", text: "最终分析结论：已完成全量核对。" }] },
    }));
    const jsonlPath = join(projDir, "big-sid.jsonl");
    await Bun.write(jsonlPath, lines.join("\n") + "\n");

    const runPoll = async (hint: string, offset: number) => {
      const p = Bun.spawn(
        ["sh", "-c", terminalSync.SESSION_POLL_SCRIPT, "chat-sync", String(process.pid), "/repo", hint, String(offset), "claude"],
        { env: { PATH: "/usr/bin:/bin", CLAUDE_CONFIG_DIR: configDir }, stdout: "pipe", stderr: "pipe" },
      );
      const [stdout, stderr, code] = await Promise.all([
        new Response(p.stdout).text(),
        new Response(p.stderr).text(),
        p.exited,
      ]);
      return { code, stdout, stderr };
    };

    // Start from offset = 100 (simulating a huge >5MB growth while away)
    const chunks: number[] = [];
    const h = createChatHarness({
      exec: async (cmd: string, args: string[]) => {
        if (cmd === "sh" && args[2] === "chat-sync") {
          const res = await runPoll(args[5], Number(args[6]));
          chunks.push(res.stdout.length);
          return res;
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    h.terminalInfo.get("t1").pid = process.pid;
    const sync = h.chat.ensureTermSync("t1");
    sync.filePath = jsonlPath;
    sync.byteOffset = 100;
    sync.provider = "claude";
    sync.sessionId = "big-sid";
    sync.transcript = terminalSync.createTranscriptState("claude");

    h.chat.pollActiveTerminal(h.cx, true);
    await h.drain();

    // Must have streamed in multiple bounded chunks (each <= 2.1MB) and reached the final message!
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    for (const len of chunks) expect(len).toBeLessThan(2_100_000);
    expect(sync.loadFailed).toBe(false);
    const msgs = h.chat.displayedMessages(h.chat.currentContext(), h.threads[0], h.terminalInfo.get("t1"));
    expect(msgs.some((m: any) => m.role === "assistant" && m.text.includes("最终分析结论：已完成全量核对。"))).toBe(true);

    // Also verify repeated delta failure resets cursor to 0 so the next poll recovers cleanly
    let failCount = 0;
    const hRecover = createChatHarness({
      exec: async (cmd: string, args: string[]) => {
        if (cmd === "sh" && args[2] === "chat-sync") {
          failCount++;
          if (failCount <= 2) return { code: 1, stdout: "", stderr: "output exceeded limit" };
          return runPoll(args[5], Number(args[6]));
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    hRecover.terminalInfo.get("t1").pid = process.pid;
    const s2 = hRecover.chat.ensureTermSync("t1");
    s2.filePath = jsonlPath;
    s2.byteOffset = 12345;
    hRecover.chat.pollActiveTerminal(hRecover.cx, true);
    await hRecover.drain();
    expect(s2.byteOffset).toBe(12345);
    hRecover.chat.pollActiveTerminal(hRecover.cx, true);
    await hRecover.drain();
    // After 2nd consecutive failure, byteOffset resets to 0 for FULL tail recovery
    expect(s2.byteOffset).toBe(0);
    expect(s2.filePath).toBe("");
    hRecover.chat.pollActiveTerminal(hRecover.cx, true);
    await hRecover.drain();
    expect(s2.loadFailed).toBe(false);
    expect(s2.transcript.messages.some((m: any) => m.text?.includes("最终分析结论：已完成全量核对。"))).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
