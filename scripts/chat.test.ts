import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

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
  expect(main).toContain('hc(["send", "--force", terminalId, toSend])');
  expect(main).toContain('run("space.new", {');
  expect(main).toContain("this.voiceStreamId");
  expect(main).toContain("this.ttsStreamId");
  expect(main).toContain("streamStart(inv.command");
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
