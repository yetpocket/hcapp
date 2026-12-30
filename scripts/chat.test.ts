import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import {
  parseTerminalScreenPrompt,
  buildTerminalPromptResponseActions,
  terminalComposerDraft,
  buildComposerDraftClearKeys,
  isStoppedPromptDraft,
} from "../defaults/mods/chat/terminal-prompt.js";

const providersSrc = (await readFile(new URL("../defaults/mods/chat/providers.js", import.meta.url), "utf8"))
  .replace(/^export /gm, "");
const providers = new Function(
  `${providersSrc}\nreturn { isImagePath, categorizeToolName, computeDiffSummary, extractProposedPlan, estimateContextLimit, cleanProviderError, claudeRetryInfo, formatRetryStatus, parseClaudeSettings, buildGatewayModelsUrl, hasClaudeGatewayConfig, parseGatewayModels, fetchClaudeGatewayModels, buildCatalog };`,
)() as any;

const commandsSrc = (await readFile(new URL("../defaults/mods/chat/commands.js", import.meta.url), "utf8"))
  .replace(/^import .*;\n/gm, "")
  .replace(/^export /gm, "");
const commands = new Function("estimateContextLimit", `${commandsSrc}\nreturn { computeContextMeter, formatTokenCount };`)(providers.estimateContextLimit) as any;

const syncSrc = (await readFile(new URL("../defaults/mods/chat/terminal-sync.js", import.meta.url), "utf8"))
  .replace(/^import[\s\S]*?from\s+["'][^"']+["'];?\s*$/gm, "")
  .replace(/^export /gm, "");
const sync = new Function(
  "isImagePath", "categorizeToolName", "computeDiffSummary", "extractProposedPlan", "estimateContextLimit", "cleanProviderError", "claudeRetryInfo",
  `${syncSrc}\nreturn { createTranscriptState, appendClaudeTranscriptLines, appendCodexTranscriptLines, buildInteractiveLaunchCommand, reconcilePendingPrompts, reconcilePendingPromptsDetailed, hasAssistantReplyAfter, observePendingPromptsStatus, pruneSettledPendingPrompts };`,
)(
  providers.isImagePath,
  providers.categorizeToolName,
  providers.computeDiffSummary,
  providers.extractProposedPlan,
  providers.estimateContextLimit,
  providers.cleanProviderError,
  providers.claudeRetryInfo,
) as any;

test("chat mod files avoid browser-only globals missing from QuickJS", async () => {
  for (const file of ["terminal-sync.js", "terminal-prompt.js", "main.js", "providers.js", "storage.js", "commands.js", "minimap.js", "scroll.js", "voice.js", "artifacts.js"]) {
    const src = await readFile(new URL(`../defaults/mods/chat/${file}`, import.meta.url), "utf8");
    expect(src, file).not.toMatch(/\bTextEncoder\b|\bTextDecoder\b|\bbtoa\b|\batob\b|\bstructuredClone\b/);
  }
});

test("Chat keeps only native hc execution while retaining voice streams", async () => {
  const main = await readFile(new URL("../defaults/mods/chat/main.js", import.meta.url), "utf8");
  expect(main).not.toContain("activeStreams");
  for (const oldEntry of ["buildTurnInvocation", "createTurnState", "applyStreamLine", "applyCodexAppServerNotification", "finalizeTurnState"]) {
    expect(providersSrc).not.toContain(oldEntry);
  }
  expect(main).toContain('hc(["send", "--force", "--", terminalId, toSend])');
  expect(main).toContain('run("space.new", {');
  expect(main).toContain("this.voiceStreamId");
  expect(main).toContain("this.ttsStreamId");
  expect(main).toContain("streamStart(inv.command");
});

test("Chat removes draft stash UI, command and shortcut without clearing old local data", async () => {
  const mainSource = await readFile(new URL("../defaults/mods/chat/main.js", import.meta.url), "utf8");
  const storageSource = await readFile(new URL("../defaults/mods/chat/storage.js", import.meta.url), "utf8");
  expect(mainSource).not.toMatch(/stash|bookmark/i);
  expect(storageSource).not.toMatch(/stash/i);
  const builtin = new Function("estimateContextLimit", commandsSrc + "\nreturn BUILTIN_COMMANDS;")(providers.estimateContextLimit);
  expect(builtin.some((command: any) => command.id === "stash")).toBe(false);
  for (const command of ["new", "clear", "model", "effort", "mode", "find", "terminal", "help"]) {
    expect(builtin.some((item: any) => item.id === command)).toBe(true);
  }
  for (const control of ["chat-attach-btn", "chat-term-ctx-btn", "chat-mode-pill", "chat-model-pill", "chat-send-btn"]) {
    expect(mainSource).toContain(`id("${control}")`);
  }

  const main = mainSource.replace(/^import[\s\S]*?from\s+["'][^"']+["'];?\s*$/gm, "")
    .replace("export default class Chat", "class Chat");
  const Chat = new Function("View", main + "\nreturn Chat;")(class {});
  const chat = new Chat();
  chat.currentMenuItems = () => [];
  chat.draft = "unsent draft";
  chat.attachments = [{ path: "/tmp/attachment.pdf" }];
  chat.citations = [{ text: "quoted text" }];
  chat.trigger = null;
  const cx = {
    notify: () => { throw new Error("removed shortcut must not redraw"); },
    stop_propagation: () => { throw new Error("removed shortcut must not consume input"); },
  };
  for (const modifiers of [{ platform: true, shift: true }, { control: true, shift: true }]) {
    chat.onKeyDown({ key: "s", modifiers }, cx);
    expect(chat.draft).toBe("unsent draft");
    expect(chat.attachments).toEqual([{ path: "/tmp/attachment.pdf" }]);
    expect(chat.citations).toEqual([{ text: "quoted text" }]);
  }

  const oldStash = JSON.stringify({ "terminal:t1": [{ id: "saved", text: "keep this data" }] });
  const saved = new Map([["chat.stash.v1", oldStash]]);
  const localStorage = {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
  };
  const storage = new Function("localStorage", storageSource.replace(/^export /gm, "")
    + "\nreturn { loadThreads, saveThreads, loadPrefs, savePrefs, loadActiveMap, saveActiveMap };")(localStorage);
  expect(storage.loadThreads()).toEqual([]);
  expect(storage.loadPrefs()).toBeNull();
  expect(storage.loadActiveMap()).toEqual({});
  storage.saveThreads([]);
  storage.savePrefs({ provider: "claude", model: "cjadk/gemini-4-helium" });
  storage.saveActiveMap({});
  expect(saved.get("chat.stash.v1")).toBe(oldStash);
});

test("Chat renders separated terminal choices and sends selection to the linked hc terminal", async () => {
  const main = (await readFile(new URL("../defaults/mods/chat/main.js", import.meta.url), "utf8"))
    .replace(/^import[\s\S]*?from\s+["'][^"']+["'];?\s*$/gm, "")
    .replace("export default class Chat", "class Chat");
  const states = new WeakMap<object, any>();
  const element = (): any => {
    const state = { id: "", children: [] as any[], clicks: [] as Function[] };
    let proxy: any;
    proxy = new Proxy({}, { get: (_, key) => (...args: any[]) => {
      if (key === "id") state.id = args[0];
      if (key === "child") state.children.push(args[0]);
      if (key === "children") state.children.push(...args[0]);
      if (key === "when" && args[0]) args[1](proxy);
      if (key === "on_click") state.clicks.push(args[0]);
      return proxy;
    } });
    states.set(proxy, state);
    return proxy;
  };
  const Chat = new Function("View", "div", "svg", "h_flex", "v_flex", "TextView", "buildTerminalPromptResponseActions", "hc",
    main + "\nreturn Chat;");
  const sent: any[] = [];
  const Type = Chat(class {}, element, element, element, element, { html: element }, buildTerminalPromptResponseActions,
    async (argv: any) => { sent.push(argv); return { code: 0, stdout: "", stderr: "" }; });
  const chat = new Type();
  const prompt = parseTerminalScreenPrompt([
    "发布权限", "只提交代码还是发布？", "❯ 1. 只提交代码", "  2. 发布", "  3. Type something.",
    "──────────────────", "  4. Chat about this", "Enter to select · ↑/↓ to navigate · Esc to cancel",
  ].join("\n"), { isBlocked: true, provider: "claude" });
  const tasks: Promise<void>[] = [];
  const cx = { notify() {}, spawn: (fn: Function) => tasks.push(fn(cx)), stop_propagation() {} };
  chat.currentContext = () => ({ terminalId: "devbox/t1" });
  chat.ensureTermSync = () => ({});
  chat.pollActiveTerminal = () => {};
  chat.chatTerminalNode = () => null;
  chat.isChatTerminalOpen = () => false;
  chat.promptCollapsed = false;
  chat.input = { focus() {} };
  const theme = new Proxy({}, { get: () => "#ffffff" });
  const find = (node: any, id: string): any => {
    if (!node || typeof node !== "object") return null;
    const s = states.get(node);
    if (!s) return null;
    if (s.id === id) return s;
    for (const child of s.children) { const found = find(child, id); if (found) return found; }
    return null;
  };
  const tree = chat.renderTerminalPromptDock(theme, chat.currentContext(), prompt);
  expect(find(tree, "chat-prompt-body")).not.toBeNull();
  for (let i = 0; i < 4; i++) expect(find(tree, `prompt-opt-${i}`)).not.toBeNull();
  find(tree, "prompt-opt-1").clicks[0]({}, cx);
  await Promise.all(tasks.splice(0));
  expect(sent).toEqual([["keys", "devbox/t1", "down", "enter"]]);
  find(tree, "prompt-opt-3").clicks[0]({}, cx);
  await Promise.all(tasks.splice(0));
  expect(sent[1]).toEqual(["keys", "devbox/t1", "down", "down", "down", "enter"]);
  find(tree, "prompt-opt-2").clicks[0]({}, cx);
  expect(sent).toHaveLength(2); // Custom answer focuses the composer; text is sent separately.
  chat.activeThread = () => ({ messages: [] });
  chat.activeTerminalPrompt = () => prompt;
  chat.getTerminalInfo = () => ({ status: "blocked" });
  chat.clearComposer = () => {};
  chat.draft = "仅提交";
  chat.citations = [];
  chat.attachments = [];
  chat.sendCurrent(cx);
  await Promise.all(tasks.splice(0));
  expect(sent.slice(2)).toEqual([
    ["keys", "devbox/t1", "down", "down", "enter"],
    ["send", "--force", "--", "devbox/t1", "仅提交"],
  ]);
});

test("jump to latest does not queue the old reader offset on the next scroll", async () => {
  const main = await readFile(new URL("../defaults/mods/chat/main.js", import.meta.url), "utf8");
  const body = main.match(/  syncTimelineScroll\(messagesLength\) \{([\s\S]*?)\n  \}/)?.[1];
  const scrollSrc = (await readFile(new URL("../defaults/mods/chat/scroll.js", import.meta.url), "utf8"))
    .replace(/^export /gm, "");
  const syncScroll = new Function("messagesLength", scrollSrc + body);
  let offset = 500;
  const calls: any[] = [];
  const chat = {
    timeline: { following: true, lastOffset: null as number | null, expectBottom: false },
    shouldScrollBottom: true,
    pendingScrollOffset: null,
    pendingItemJump: false,
    restoringOffset: null,
    timelineScroll: {
      content_size: () => ({ height: 2000 }),
      viewport_size: () => ({ height: 400 }),
      offset: () => ({ y: offset }),
      scroll_to_bottom: () => calls.push(["bottom"]),
      set_offset: (x: number, y: number) => calls.push(["offset", x, y]),
    },
  };
  syncScroll.call(chat, 10);
  expect(calls).toEqual([["bottom"]]);
  // Native layout consumes the bottom request, then a wheel moves up 80 px.
  offset = 1520;
  calls.length = 0;
  syncScroll.call(chat, 10);
  expect(chat.timeline.following).toBe(false);
  expect(chat.timeline.lastOffset).toBe(1520);
  // A script redraw must not enqueue set_offset from its stale measurement:
  // native wheel events can continue moving before the next layout consumes it.
  expect(calls).toEqual([]);
  offset = 1440;
  syncScroll.call(chat, 10);
  expect(chat.timeline.lastOffset).toBe(1440);
  expect(calls).toEqual([]);

  // Explicit tab/history restoration must still request its saved position.
  const restored = { ...chat, pendingScrollOffset: 700, restoringOffset: null as number | null };
  const result = syncScroll.call(restored, 10);
  expect(result.restored).toBe(true);
  expect(restored.restoringOffset).toBe(700);
  expect(calls).toEqual([["offset", 0, 700]]);
});

test("timeline drag notifies only after the scrollbar changes the reader's position", async () => {
  const main = await readFile(new URL("../defaults/mods/chat/main.js", import.meta.url), "utf8");
  const body = main.match(/  notifyTimelineDrag\(e, cx\) \{([\s\S]*?)\n  \}/)?.[1];
  expect(body).toBeDefined();
  const notifyDrag = new Function("e", "cx", body!);
  let offset = 100;
  let notifications = 0;
  const chat = {
    timeline: { following: false, lastOffset: 100 },
    timelineScroll: {
      offset: () => ({ y: offset }),
      content_size: () => ({ height: 1000 }),
      viewport_size: () => ({ height: 400 }),
    },
  };
  const cx = { notify: () => notifications++ };
  notifyDrag.call(chat, {}, cx);
  notifyDrag.call(chat, { pressed_button: "left" }, cx);
  expect(notifications).toBe(0);
  offset = 200;
  notifyDrag.call(chat, {}, cx);
  expect(notifications).toBe(0);
  notifyDrag.call(chat, { pressed_button: "left" }, cx);
  expect(notifications).toBe(1);
  chat.timeline = { following: true, lastOffset: null as any };
  notifyDrag.call(chat, { pressed_button: "left" }, cx);
  expect(notifications).toBe(2);
  offset = 600;
  notifyDrag.call(chat, { pressed_button: "left" }, cx);
  expect(notifications).toBe(2);
});

test("Claude native transcript ignores subagent sidechains, preserves CLAUDE_CODE_MAX_CONTEXT_TOKENS, and tracks API retries", () => {
  const state = sync.createTranscriptState("claude");
  const lines = [
    JSON.stringify({ type: "user", uuid: "u1", message: { role: "user", content: "Check context" } }),
    JSON.stringify({
      type: "assistant", uuid: "a1", parent_tool_use_id: null,
      message: {
        id: "m1", model: "deepseek-v4-1-flash-1214-261214",
        content: [{ type: "text", text: "Working on it" }],
        usage: { input_tokens: 106, cache_read_input_tokens: 467894, cache_creation_input_tokens: 0, output_tokens: 50 },
      },
    }),
    // Subagent / sidechain message with tiny context must NOT overwrite main usage or text.
    JSON.stringify({
      type: "assistant", uuid: "a-sub", isSidechain: true, parent_tool_use_id: "toolu_sub",
      message: {
        id: "m-sub", model: "claude-haiku-4-5",
        content: [{ type: "text", text: "Subagent text" }],
        usage: { input_tokens: 1000, cache_read_input_tokens: 500, cache_creation_input_tokens: 0, output_tokens: 10 },
      },
    }),
    // Synthetic error message with 0 tokens must NOT wipe valid usage.
    JSON.stringify({
      type: "assistant", uuid: "a-syn",
      message: { id: "m-syn", model: "<synthetic>", content: [], usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 } },
    }),
    // API retry notice sets retry state.
    JSON.stringify({
      type: "system", subtype: "api_error", uuid: "sys-retry",
      retryAttempt: 2, maxRetries: 10, retryInMs: 5000, error: { status: 429, message: "rate limited" },
    }),
  ].join("\n") + "\n";

  sync.appendClaudeTranscriptLines(state, lines);
  expect(state.messages).toHaveLength(2);
  expect(state.messages[1].text).toBe("Working on it");
  expect(state.usage.totalContextTokens).toBe(468000);
  // maxContextTokens is NOT falsely filled with estimateContextLimit, so configuredMaxContext (936K) applies.
  expect(state.usage.maxContextTokens).toBeUndefined();
  const meter = commands.computeContextMeter(state.usage, "cjadk/deepseek-v4.1-flash-1214", { configuredMaxContext: 936000 });
  expect(meter).toMatchObject({ used: 468000, max: 936000, percent: 50, label: "468K / 936K" });
  expect(state.retry).toMatchObject({ attempt: 2, maxRetries: 10, status: 429 });

  // Next real assistant reply clears retry state.
  sync.appendClaudeTranscriptLines(state, JSON.stringify({
    type: "assistant", uuid: "a2",
    message: { id: "m2", model: "deepseek-v4-1-flash-1214-261214", content: [{ type: "text", text: "Recovered" }] },
  }) + "\n");
  expect(state.retry).toBeNull();
});

test("computeContextMeter prioritizes provider-reported contextWindow over global env maxContextTokens", () => {
  const meter = commands.computeContextMeter(
    { input_tokens: 50000, cache_read_input_tokens: 50000, maxContextTokens: 200000 },
    "claude-sonnet-4-6",
    { configuredMaxContext: 936000 },
  );
  expect(meter).toMatchObject({ used: 100000, max: 200000, percent: 50, label: "100K / 200K" });
});

test("Codex native transcript records model_context_window when present", () => {
  const state = sync.createTranscriptState("codex");
  sync.appendCodexTranscriptLines(state, JSON.stringify({
    type: "event_msg",
    payload: {
      type: "token_count",
      info: {
        last_token_usage: { input_tokens: 40000, cached_input_tokens: 10000, output_tokens: 200, total_tokens: 50000 },
        model_context_window: 272000,
      },
    },
  }) + "\n");
  expect(state.usage).toMatchObject({ totalContextTokens: 50000, explicitMaxContextTokens: 272000, maxContextTokens: 272000 });
  const meter = commands.computeContextMeter(state.usage, "gpt-5.3-codex", { configuredMaxContext: 936000 });
  expect(meter).toMatchObject({ used: 50000, max: 272000, percent: 18 });
});

test("optimistic pending prompt stays visible immediately when sent while terminal status is done", () => {
  const t0 = 1_700_000_000_000;
  const pending = [{
    id: "u-1",
    text: "你好",
    formattedText: "你好",
    at: t0,
    sentAt: null as number | null,
    sentStatus: "done",
    sentTurn: 2,
    sawCoreWorking: false,
    sawNonWorkingAfterSend: false,
    baseMsgCount: 2,
    baseLastMsgId: "ta-2",
  }];
  const doneTerm = { status: "done", turn: 2 };

  // Frame 0 in render() right after pressing Enter: must NOT clear because status is still "done" from previous turn.
  expect(sync.observePendingPromptsStatus(pending, doneTerm)).toBe(false);
  expect(sync.pruneSettledPendingPrompts(pending, doneTerm, t0, { allowSettled: false })).toHaveLength(1);

  // Immediately after `hc send` completes (before CLI transitions status to working or writes JSONL): must stay visible.
  pending[0].sentAt = t0 + 80;
  expect(sync.pruneSettledPendingPrompts(pending, doneTerm, t0 + 100, { allowSettled: true })).toHaveLength(1);

  // Once core reports working, sawCoreWorking flips true and prompt remains visible until transcript matches.
  expect(sync.observePendingPromptsStatus(pending, { status: "working", turn: 2 })).toBe(true);
  expect(pending[0].sawCoreWorking).toBe(true);
  expect(sync.pruneSettledPendingPrompts(pending, { status: "working", turn: 2 }, t0 + 400, { allowSettled: true })).toHaveLength(1);

  // If the command produced no JSONL user message and core transitions working -> done, pollTerminal prunes it cleanly.
  expect(sync.pruneSettledPendingPrompts(pending, { status: "done", turn: 3 }, t0 + 1500, { allowSettled: true })).toHaveLength(0);
});

test("reconcilePendingPrompts handles repeated short messages, attachments, and rapid consecutive sends", () => {
  const t0 = 1_700_000_000_000;
  const existing = [
    { id: "tu-1", role: "user", text: "ok", at: t0 - 3000 },
    { id: "ta-2", role: "assistant", text: "done", at: t0 - 1000 },
  ];

  // Sending "ok" again 3 seconds later must NOT falsely match turn 1's "ok".
  const p1 = {
    id: "p-1",
    text: "ok",
    formattedText: "ok",
    at: t0,
    baseMsgCount: existing.length,
    baseLastMsgId: "ta-2",
  };
  const p2 = {
    id: "p-2",
    text: "check this",
    formattedText: "[Attached image: /tmp/a.png]\n\ncheck this",
    at: t0 + 50,
    baseMsgCount: existing.length,
    baseLastMsgId: "ta-2",
  };
  expect(sync.reconcilePendingPrompts([p1, p2], existing).map((p: any) => p.id)).toEqual(["p-1", "p-2"]);

  // Once the new "ok" lands in the transcript, only p1 is reconciled while p2 stays visible.
  const afterFirst = [...existing, { id: "tu-3", role: "user", text: "ok", at: t0 + 200 }];
  expect(sync.reconcilePendingPrompts([p1, p2], afterFirst).map((p: any) => p.id)).toEqual(["p-2"]);

  // Once the attachment message lands with formattedText, p2 reconciles cleanly too.
  const afterSecond = [...afterFirst, { id: "tu-4", role: "user", text: "[Attached image: /tmp/a.png]\n\ncheck this", at: t0 + 400 }];
  expect(sync.reconcilePendingPrompts([p1, p2], afterSecond)).toEqual([]);
});

test("pasted_content wrappers in the transcript are unwrapped so the prompt reconciles once", () => {
  const t0 = 1_700_000_000_000;
  const text = "1. merge feat/gm_opt然后push\n2. 修复TestPickerNext\n3. 只在ip场景使用";
  const state = sync.createTranscriptState("claude");
  const line = JSON.stringify({
    type: "user",
    uuid: "tu-pasted",
    timestamp: new Date(t0).toISOString(),
    message: {
      role: "user",
      content: `\n\n<pasted_content id="4be3">\n${text}\n</pasted_content id="4be3">\n`,
    },
  });
  expect(sync.appendClaudeTranscriptLines(state, `${line}\n`)).toBe(true);
  expect(state.messages).toHaveLength(1);
  expect(state.messages[0].text).toBe(text);

  const pending = {
    id: "u-1",
    text,
    formattedText: text,
    at: t0,
    baseMsgCount: 0,
    baseLastMsgId: null,
  };
  expect(sync.reconcilePendingPrompts([pending], state.messages)).toEqual([]);
});

test("optimistic pending prompt sent while working survives brief gap before steered turn starts", () => {
  const t0 = 1_700_000_000_000;
  const pending = [{
    id: "u-steer",
    text: "顺便改一下测试",
    formattedText: "顺便改一下测试",
    at: t0,
    sentAt: t0 + 50,
    sentStatus: "working",
    sentTurn: 4,
    sawCoreWorking: false,
    sawNonWorkingAfterSend: false,
    baseMsgCount: 8,
    baseLastMsgId: "ta-8",
  }];

  // Previous turn briefly finishes 200ms after send: must NOT immediately drop steered message.
  sync.observePendingPromptsStatus(pending, { status: "done", turn: 5 });
  expect(sync.pruneSettledPendingPrompts(pending, { status: "done", turn: 5 }, t0 + 250, { allowSettled: true })).toHaveLength(1);

  // If still not working 2.5s after send and transcript never got it (e.g. TUI command), prune it.
  expect(sync.pruneSettledPendingPrompts(pending, { status: "done", turn: 5 }, t0 + 2500, { allowSettled: true })).toHaveLength(0);
});

test("reconcilePendingPromptsDetailed and hasAssistantReplyAfter detect user-only JSONL flush before assistant starts", () => {
  const t0 = 1_700_000_000_000;
  const p = {
    id: "p-1",
    text: "帮我看一下",
    formattedText: "帮我看一下",
    at: t0,
    baseMsgCount: 2,
    baseLastMsgId: "ta-2",
  };
  const userOnlyTranscript = [
    { id: "tu-1", role: "user", text: "hi", at: t0 - 5000 },
    { id: "ta-2", role: "assistant", text: "hello", at: t0 - 4000 },
    { id: "tu-3", role: "user", text: "帮我看一下", at: t0 + 200 },
    { id: "sys-4", role: "system", text: "retrying", at: t0 + 250 },
  ];

  const { remaining, matched } = sync.reconcilePendingPromptsDetailed([p], userOnlyTranscript);
  expect(remaining).toEqual([]);
  expect(matched).toHaveLength(1);
  expect(matched[0].message.id).toBe("tu-3");
  expect(sync.hasAssistantReplyAfter(userOnlyTranscript, "tu-3")).toBe(false);

  const withReply = [
    ...userOnlyTranscript,
    { id: "ta-5", role: "assistant", text: "", work: [{ id: "t1", kind: "thinking", status: "running" }], at: t0 + 1200 },
  ];
  expect(sync.hasAssistantReplyAfter(withReply, "tu-3")).toBe(true);
});

test("fresh New Agent launch prompt honors extended launchTimeoutMs while CLI boots", () => {
  const t0 = 1_700_000_000_000;
  const launchPending = [{
    id: "u-launch",
    text: "分析性能瓶颈",
    formattedText: "分析性能瓶颈",
    at: t0,
    sentAt: t0,
    sentStatus: "idle",
    sentTurn: null,
    sawCoreWorking: false,
    sawNonWorkingAfterSend: false,
    launchTimeoutMs: 60000,
    baseMsgCount: 0,
    baseLastMsgId: null,
  }];
  // After 25s of cold-start boot (beyond normal 20s timeout), still kept until 60s.
  expect(sync.pruneSettledPendingPrompts(launchPending, { status: "idle" }, t0 + 25000, { allowSettled: true })).toHaveLength(1);
  // After 61s without working, safely pruned.
  expect(sync.pruneSettledPendingPrompts(launchPending, { status: "idle" }, t0 + 61000, { allowSettled: true })).toHaveLength(0);
});

test("multi-line Bash tool commands collapse to a single-line summary detail without newlines", () => {
  const state = sync.createTranscriptState("claude");
  const cmd = "python3 - <<'EOF'\nimport json,os,glob,time\np=os.path.expanduser('~/.botmux/data/sessions.json')\nd=json.load(open(p))\nEOF";
  sync.appendClaudeTranscriptLines(state, JSON.stringify({
    type: "assistant",
    uuid: "a-bash",
    message: {
      id: "m-bash",
      model: "claude-sonnet-4-6",
      content: [{ type: "tool_use", id: "tool-1", name: "Bash", input: { command: cmd } }],
    },
  }) + "\n");
  const work = state.messages[0]?.work?.[0];
  expect(work).toBeDefined();
  expect(work.title).toBe("Bash");
  expect(work.detail).not.toContain("\n");
  expect(work.detail).toContain("python3 - <<'EOF' import json,os,glob,time");
  expect(work.command).toBe(cmd);
});

test("parseClaudeSettings extracts gateway config and buildCatalog prefers live /v1/models", () => {
  const settingsRaw = JSON.stringify({
    model: "cjadk/deepseek-v4.1-flash-1214",
    apiKeyHelper: 'cat "$HOME/.config/claude/astergate.key"',
    env: {
      ANTHROPIC_BASE_URL: "http://10.37.127.89:8080/",
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: "936000",
      ANTHROPIC_CUSTOM_HEADERS: "X-Custom: ok\nHost: evil.example\nContent-Length: 99",
    },
    modelPicker: {
      replaceBuiltInOptions: true,
      options: [
        { model: "cjadk/gemini-4-neon", label: "Neon Custom", description: "AsterGate · cjadk/gemini-4-neon" },
        { model: "cjadk/stale-removed-model", label: "Stale Model", description: "Removed" },
      ],
    },
  });
  const parsed = providers.parseClaudeSettings(settingsRaw);
  expect(parsed.gateway).toEqual({
    baseUrl: "http://10.37.127.89:8080",
    apiKeyHelper: 'cat "$HOME/.config/claude/astergate.key"',
    authToken: "",
    apiKey: "",
    customHeaders: { "X-Custom": "ok" },
  });
  expect(providers.buildGatewayModelsUrl("http://10.37.127.89:8080/")).toBe("http://10.37.127.89:8080/v1/models?limit=1000");
  expect(providers.buildGatewayModelsUrl("https://proxy.example.com/v1/")).toBe("https://proxy.example.com/v1/models?limit=1000");
  expect(providers.buildGatewayModelsUrl("file:///etc/passwd")).toBe("");

  const gatewayRaw = JSON.stringify({
    data: [
      { id: "cjadk/gemini-4-helium", display_name: "cjadk/gemini-4-helium", owned_by: "astergate", max_input_tokens: 200000 },
      { id: "cjadk/gemini-4-neon", display_name: "cjadk/gemini-4-neon", owned_by: "astergate", max_input_tokens: 200000 },
      { id: "traex/GPT-6.2-Astra[1m]", display_name: "traex/GPT-6.2-Astra[1m]", owned_by: "astergate", max_input_tokens: 200000 },
    ],
  });
  const catalog = providers.buildCatalog({
    claudeSettingsRaw: settingsRaw,
    claudeGatewayModelsRaw: gatewayRaw,
  });
  const claude = catalog.providers.find((p: any) => p.id === "claude");
  expect(claude.models.map((m: any) => m.id)).toEqual([
    "cjadk/gemini-4-helium",
    "cjadk/gemini-4-neon",
    "traex/GPT-6.2-Astra[1m]",
  ]);
  // Enriched label/description from settings.json preserved for matching ID; generic 200K max_input_tokens does NOT clobber 936K provider maxContextTokens.
  expect(claude.models[1].label).toBe("Neon Custom");
  expect(claude.models[1].description).toBe("AsterGate · cjadk/gemini-4-neon");
  expect(claude.models[1].contextWindow).toBeUndefined();
  expect(claude.models[2].contextWindow).toBe(1_000_000);
  expect(claude.maxContextTokens).toBe(936000);

  // When gateway fetch fails / returns null, cleanly falls back to settings.json list.
  const fallbackCatalog = providers.buildCatalog({
    claudeSettingsRaw: settingsRaw,
    claudeGatewayModelsRaw: null,
  });
  expect(fallbackCatalog.providers.find((p: any) => p.id === "claude").models.map((m: any) => m.id)).toContain("cjadk/stale-removed-model");
});

test("fetchClaudeGatewayModels queries local fetch with apiKeyHelper and remote machines via single sh exec", async () => {
  // No gateway config -> no exec or fetch calls.
  let called = false;
  expect(await providers.fetchClaudeGatewayModels(
    { baseUrl: "", apiKeyHelper: "", authToken: "", apiKey: "", customHeaders: {} },
    { execFn: async () => { called = true; return { code: 0, stdout: "", stderr: "" }; }, fetchFn: async () => { called = true; return null; } },
  )).toBeNull();
  expect(called).toBe(false);

  // Local custom gateway with apiKeyHelper.
  const fetchCalls: any[] = [];
  const localBody = JSON.stringify({ data: [{ id: "cjadk/gemini-4-helium" }] });
  const localRaw = await providers.fetchClaudeGatewayModels(
    { baseUrl: "http://10.37.127.89:8080", apiKeyHelper: "cat key", authToken: "", apiKey: "", customHeaders: { "X-Env": "dev" } },
    {
      execFn: async (cmd: string, args: string[]) => {
        expect(cmd).toBe("sh");
        expect(args).toEqual(["-c", "cat key"]);
        return { code: 0, stdout: "secret-key-123\n", stderr: "" };
      },
      fetchFn: async (url: string, opts: any) => {
        fetchCalls.push({ url, opts });
        return { ok: true, text: async () => localBody };
      },
    },
  );
  expect(localRaw).toBe(localBody);
  expect(fetchCalls).toHaveLength(1);
  expect(fetchCalls[0].url).toBe("http://10.37.127.89:8080/v1/models?limit=1000");
  expect(fetchCalls[0].opts.headers["x-api-key"]).toBe("secret-key-123");
  expect(fetchCalls[0].opts.headers.Authorization).toBe("Bearer secret-key-123");
  expect(fetchCalls[0].opts.headers["anthropic-version"]).toBe("2023-06-01");
  expect(fetchCalls[0].opts.headers["X-Env"]).toBe("dev");

  // Remote machine runs via sh -lc on the remote host.
  const execCalls: any[] = [];
  const remoteRaw = await providers.fetchClaudeGatewayModels(
    { baseUrl: "", apiKeyHelper: "echo remote-key", authToken: "", apiKey: "", customHeaders: {} },
    {
      machine: "devbox",
      execFn: async (cmd: string, args: string[], opts: any) => {
        execCalls.push({ cmd, args, opts });
        return { code: 0, stdout: localBody, stderr: "" };
      },
    },
  );
  expect(remoteRaw).toBe(localBody);
  expect(execCalls).toHaveLength(1);
  expect(execCalls[0].cmd).toBe("sh");
  expect(execCalls[0].args[0]).toBe("-lc");
  expect(execCalls[0].args[2]).toBe("herdr-gw");
  expect(execCalls[0].args[4]).toBe("echo remote-key");
  expect(execCalls[0].opts).toEqual({ on: "devbox", timeout: 6000 });
});

test("stopping then editing and sending clears Claude's restored draft instead of resending it", async () => {
  const main = (await readFile(new URL("../defaults/mods/chat/main.js", import.meta.url), "utf8"))
    .replace(/^import[\s\S]*?from\s+["'][^"']+["'];?\s*$/gm, "")
    .replace("export default class Chat", "class Chat");
  const hcCalls: any[] = [];
  let screen = "";
  const Chat = new Function(
    "View", "div", "svg", "h_flex", "v_flex", "TextView",
    "parseTerminalScreenPrompt", "extractTerminalScreenError", "mergeTerminalPrompt",
    "buildTerminalPromptResponseActions", "terminalComposerDraft", "buildComposerDraftClearKeys",
    "isStoppedPromptDraft", "detectTerminalProvider", "formatPromptForTerminal", "buildInteractiveLaunchCommand",
    "isFishShell", "makeId", "deriveThreadTitle", "threadScopeKey", "normalizeAttachment", "hc",
    main + "\nreturn Chat;",
  )(
    class {}, () => ({}), () => ({}), () => ({}), () => ({}), { html: () => ({}) },
    () => null, () => null, () => null, buildTerminalPromptResponseActions,
    terminalComposerDraft, buildComposerDraftClearKeys, isStoppedPromptDraft,
    () => "claude", (t: string) => t, () => "", () => false,
    () => "u-1", (t: string) => t, (t: any) => `terminal:${t.terminalId}`, (a: any) => a,
    async (argv: any) => {
      hcCalls.push(argv);
      if (argv[0] === "interrupt") {
        // Claude restores the interrupted prompt asynchronously after Esc.
        screen = [
          "∷ Interrupted · What should Claude do instead?",
          "────────────────────────────────────────",
          '❯ - addr: "10.13.140.5:8000"',
          "  enable: false",
          "  enable改成false后，存量连接会关闭吗",
          "────────────────────────────────────────",
          "  ⏵⏵ bypass permissions on (shift+tab to cycle)",
        ].join("\n");
      }
      if (argv[0] === "keys") screen = "";
      return { code: 0, stdout: "", stderr: "" };
    },
  );
  const chat = new Chat();
  chat.termSync = new Map();
  chat.threads = [{ id: "th-1", scopeKey: "terminal:t1", terminalId: "t1", messages: [], title: "New chat" }];
  chat.activeMap = { "terminal:t1": "th-1" };
  chat.draft = "";
  chat.attachments = [];
  chat.citations = [];
  chat.prefs = { provider: "claude", model: "", effort: "high", permissionMode: "acceptEdits" };
  chat.ensureTermSync = (id: string) => {
    let sync = chat.termSync.get(id);
    if (!sync) {
      sync = {
        provider: "claude", pendingPrompts: [], awaitingReply: null, inFlightSends: 0,
        transcript: { messages: [{ id: "m1", role: "user", text: 'old prompt' }] },
      };
      chat.termSync.set(id, sync);
    }
    return sync;
  };
  chat.currentContext = () => ({ terminalId: "t1", scopeKey: "terminal:t1", spaceId: "s1", cwd: "/tmp" });
  chat.getTerminalInfo = () => ({ status: "working" });
  chat.isTerminalBusy = () => true;
  chat.readLiveTerminalRows = () => screen;
  chat.pollActiveTerminal = () => {};
  chat.setWorkingHint = () => {};
  chat.persist = () => {};
  chat.clearComposer = () => { chat.draft = ""; };
  chat.effectivePrefs = () => chat.prefs;
  chat.formatCitationsPrefix = () => "";
  const tasks: Promise<any>[] = [];
  const cx = {
    notify() {},
    sleep: () => Promise.resolve(),
    spawn: (fn: Function) => tasks.push(fn(cx)),
  };
  const sync = chat.ensureTermSync("t1");
  const stopped = '- addr: "10.13.140.5:8000"\nenable: false\nenable改成false后，存量连接会关闭吗';
  sync.pendingPrompts.push({ id: "u-old", text: stopped, formattedText: stopped });
  chat.stopThread("th-1", cx);
  await Promise.all(tasks.splice(0));
  expect(hcCalls[0]).toEqual(["interrupt", "t1"]);
  expect(hcCalls[1]).toEqual(["keys", "t1", "esc", "esc"]);
  expect(screen).toBe("");

  // Sending the edited message afterwards does not clear again or resend the old draft.
  chat.draft = "好的";
  chat.sendCurrent(cx);
  await Promise.all(tasks.splice(0));
  expect(hcCalls[2]).toEqual(["send", "--force", "--", "t1", "好的"]);
});
