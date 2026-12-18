import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PERMISSION_MODES,
  parseClaudeSettings,
  parseCodexToml,
  parseCodexCatalog,
  buildCatalog,
  findModelInfo,
  buildTurnInvocation,
  createTurnState,
  applyStreamLine,
  finalizeTurnState,
  stripAnsi,
  isImagePath,
  classifyProviderError,
} from "../defaults/mods/chat/providers.js";
import * as terminalPrompt from "../defaults/mods/chat/terminal-prompt.js";
import * as minimap from "../defaults/mods/chat/minimap.js";
import * as voice from "../defaults/mods/chat/voice.js";
import * as artifacts from "../defaults/mods/chat/artifacts.js";
import {
  detectTrigger,
  applyCompletion,
  filterItems,
  BUILTIN_COMMANDS,
  buildPromptHistoryStep,
  findTimelineMatches,
  proposedPlanTitle,
  collapsedPlanPreview,
  formatTokenCount,
  computeContextMeter,
} from "../defaults/mods/chat/commands.js";
import {
  createThread,
  threadScopeKey,
  loadStash,
  saveStash,
} from "../defaults/mods/chat/storage.js";
import {
  shellQuote,
  isFishShell,
  detectTerminalProvider,
  terminalLaunchPermissionMode,
  formatPromptForTerminal,
  buildInteractiveLaunchCommand,
  createTranscriptState,
  appendClaudeTranscriptLines,
  appendCodexTranscriptLines,
  prependTranscriptLines,
  formatByteSize,
  SESSION_POLL_SCRIPT,
  SESSION_PAGE_SCRIPT,
} from "../defaults/mods/chat/terminal-sync.js";

test("discovers Claude settings and Codex TOML + models.json catalog (including DeepSeek-Flash)", () => {
  const claudeRaw = JSON.stringify({
    model: "cjadk/gemini-4-neon",
    permissions: { defaultMode: "acceptEdits" },
    modelPicker: {
      options: [
        { model: "cjadk/gemini-4-neon", label: "Gemini 4 Neon", description: "Fast frontier" },
        { model: "traex/DeepSeek-V4-Pro", label: "DeepSeek V4 Pro" },
      ],
    },
  });
  const codexToml = [
    'model = "deepseek-flash"',
    'model_provider = "deepseek"',
    'model_reasoning_effort = "high"',
    'model_catalog_json = "~/.codex/models.json"',
    "[model_providers.deepseek]",
    'name = "deepseek"',
  ].join("\n");
  const codexCatalog = JSON.stringify({
    models: [
      {
        slug: "deepseek-flash",
        display_name: "DeepSeek-Flash",
        description: "Fast agentic coding model",
        default_reasoning_level: "high",
        supported_reasoning_levels: [
          { effort: "low" },
          { effort: "high" },
          { effort: "max" },
        ],
      },
    ],
  });

  const claude = parseClaudeSettings(claudeRaw);
  expect(claude.defaultModel).toBe("cjadk/gemini-4-neon");
  expect(claude.models.map((m: any) => m.id)).toEqual(["cjadk/gemini-4-neon", "traex/DeepSeek-V4-Pro"]);

  const toml = parseCodexToml(codexToml);
  expect(toml.defaultModel).toBe("deepseek-flash");
  expect(toml.defaultEffort).toBe("high");

  const codexModels = parseCodexCatalog(codexCatalog);
  expect(codexModels).toHaveLength(1);
  expect(codexModels[0].label).toBe("DeepSeek-Flash");
  expect(codexModels[0].efforts).toEqual(["low", "high", "max"]);

  const catalog = buildCatalog({
    claudeSettingsRaw: claudeRaw,
    codexConfigRaw: codexToml,
    codexCatalogRaw: codexCatalog,
    knownAgentsList: [
      { key: "claude", installed: true, icon: "icons/claude.svg", tint: false },
      { key: "codex", installed: true, icon: "icons/codex.svg", tint: true },
    ],
  });
  expect(catalog.providers.map((p: any) => p.id)).toEqual(["claude", "codex"]);
  expect(catalog.providers[1].defaultModel).toBe("deepseek-flash");
  expect(catalog.providers[1].defaultEffort).toBe("high");
});

test("live Claude model lookup uses a unique gateway alias without guessing across providers", () => {
  const option = { matchBackendId: true };
  const model = { model: "traex/GPT-6.2-Sol", label: "traex/GPT 6.2 Sol" };
  const catalog = (options: typeof model[]) => buildCatalog({
    claudeSettingsRaw: JSON.stringify({ modelPicker: { options } }),
  });
  expect(findModelInfo(catalog([model]), "claude", "GPT-6.2-Sol", option)?.model.label).toBe(model.label);
  expect(findModelInfo(catalog([model]), "claude", "GPT-6.2-Sol")?.model.label).toBe("GPT-6.2-Sol");
  expect(findModelInfo(catalog([model]), "codex", "GPT-6.2-Sol", option)?.model.label).toBe("GPT-6.2-Sol");
  const ambiguous = catalog([model, { model: "other/GPT-6.2-Sol", label: "Other" }]);
  expect(findModelInfo(ambiguous, "claude", "GPT-6.2-Sol", option)?.model.label).toBe("GPT-6.2-Sol");
  expect(findModelInfo(ambiguous, "claude", model.model, option)?.model.label).toBe(model.label);
});

test("builds Claude stream-json and Codex exec --json invocations for first and resumed turns", () => {
  const c1 = buildTurnInvocation({
    provider: "claude",
    model: "claude-sonnet-4-6",
    effort: "high",
    permissionMode: "acceptEdits",
    prompt: "Explain main.rs",
    attachments: ["/tmp/spec.md"],
  });
  expect(c1.command).toBe("claude");
  expect(c1.args).toContain("--output-format");
  expect(c1.args).toContain("stream-json");
  expect(c1.args).toContain("--include-partial-messages");
  expect(c1.args).toContain("--model");
  expect(c1.args).toContain("claude-sonnet-4-6");
  expect(c1.args).toContain("--effort");
  expect(c1.args).toContain("high");
  expect(c1.args).toContain("--permission-mode");
  expect(c1.args).toContain("acceptEdits");
  expect(c1.args).not.toContain("--resume");
  expect(c1.stdin).toContain("[Attached file: /tmp/spec.md]");
  expect(c1.stdin).toContain("Explain main.rs");

  const c2 = buildTurnInvocation({
    provider: "claude",
    sessionId: "sess-123",
    permissionMode: "bypassPermissions",
    prompt: "Now fix it",
  });
  expect(c2.args).toContain("--resume");
  expect(c2.args).toContain("sess-123");
  expect(c2.args).toContain("--dangerously-skip-permissions");

  const x1 = buildTurnInvocation({
    provider: "codex",
    model: "deepseek-flash",
    effort: "high",
    permissionMode: "acceptEdits",
    cwd: "/repo/app",
    prompt: "Check screenshot",
    attachments: ["/tmp/shot.png", "/tmp/notes.txt"],
  });
  expect(x1.command).toBe("codex");
  expect(x1.args.slice(0, 3)).toEqual(["exec", "--json", "--skip-git-repo-check"]);
  expect(x1.args).toContain("-C");
  expect(x1.args).toContain("/repo/app");
  expect(x1.args).toContain("-m");
  expect(x1.args).toContain("deepseek-flash");
  expect(x1.args).toContain('model_reasoning_effort="high"');
  expect(x1.args).toContain("--full-auto");
  expect(x1.args).toContain("-i");
  expect(x1.args).toContain("/tmp/shot.png");
  expect(x1.args.at(-1)).toBe("-");
  expect(x1.stdin).toContain("[Attached file: /tmp/notes.txt]");
  expect(x1.stdin).not.toContain("shot.png");

  const x2 = buildTurnInvocation({
    provider: "codex",
    sessionId: "thr-999",
    prompt: "Follow up",
  });
  expect(x2.args.slice(0, 4)).toEqual(["exec", "resume", "thr-999", "--json"]);
  expect(x2.args).not.toContain("-C");
});

test("parses Claude stream-json deltas, tool calls, tool results, and provider errors", () => {
  const s = createTurnState();
  applyStreamLine("claude", s, JSON.stringify({ type: "system", subtype: "init", session_id: "s-1", model: "claude-sonnet-4-6" }));
  applyStreamLine("claude", s, JSON.stringify({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "thinking" } } }));
  applyStreamLine("claude", s, JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Inspecting files..." } } }));
  applyStreamLine("claude", s, JSON.stringify({ type: "stream_event", event: { type: "content_block_stop", index: 0 } }));
  applyStreamLine("claude", s, JSON.stringify({ type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "tu-1", name: "Bash", input: { command: "git status" } }] } }));
  applyStreamLine("claude", s, JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu-1", content: "On branch master", is_error: false }] } }));
  applyStreamLine("claude", s, JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Hello " } } }));
  applyStreamLine("claude", s, JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "world!" } } }));
  applyStreamLine("claude", s, JSON.stringify({ type: "result", subtype: "success", is_error: false, duration_ms: 1234, session_id: "s-1" }));

  expect(s.sessionId).toBe("s-1");
  expect(s.text).toBe("Hello world!");
  expect(s.durationMs).toBe(1234);
  expect(s.error).toBeNull();
  expect(s.work).toHaveLength(2);
  expect(s.work[0].kind).toBe("thinking");
  expect(s.work[0].status).toBe("done");
  expect(s.work[1].title).toBe("Bash");
  expect(s.work[1].detail).toBe("git status");
  expect(s.work[1].output).toBe("On branch master");
  expect(s.work[1].status).toBe("done");
});

test("parses Codex --json events including tool calls and missing API key errors", () => {
  const s = createTurnState();
  applyStreamLine("codex", s, JSON.stringify({ type: "thread.started", thread_id: "t-42" }));
  applyStreamLine("codex", s, JSON.stringify({ type: "item.completed", item: { id: "r1", type: "reasoning", text: "Checking repo" } }));
  applyStreamLine("codex", s, JSON.stringify({ type: "item.completed", item: { id: "c1", type: "command_execution", command: "ls -la", exit_code: 0, aggregated_output: "README.md" } }));
  applyStreamLine("codex", s, JSON.stringify({ type: "item.completed", item: { id: "a1", type: "agent_message", text: "Done checking." } }));
  applyStreamLine("codex", s, JSON.stringify({ type: "turn.completed" }));

  expect(s.sessionId).toBe("t-42");
  expect(s.text).toBe("Done checking.");
  expect(s.work).toHaveLength(2);
  expect(s.work[1].title).toBe("Shell");
  expect(s.work[1].output).toBe("README.md");

  const errState = createTurnState();
  applyStreamLine("codex", errState, JSON.stringify({
    type: "turn.failed",
    error: { message: "Missing environment variable: `DEEPSEEK_API_KEY`." },
  }));
  finalizeTurnState(errState, 1, []);
  expect(errState.error).toBe("Missing environment variable: `DEEPSEEK_API_KEY`.");

  const stderrState = createTurnState();
  finalizeTurnState(stderrState, 1, ["ERROR: Missing environment variable: `DEEPSEEK_API_KEY`."]);
  expect(stderrState.error).toBe("Missing environment variable: `DEEPSEEK_API_KEY`.");
});

test("detects and applies @ files, $ skills, and / commands triggers cleanly", () => {
  const m1 = detectTrigger("please inspect @src/mod", 23);
  expect(m1).toEqual({ trigger: "@", query: "src/mod", start: 15, end: 23 });
  const r1 = applyCompletion("please inspect @src/mod", m1, "@src/mods.rs");
  expect(r1.text).toBe("please inspect @src/mods.rs ");

  const m2 = detectTrigger("use $rev", 8);
  expect(m2).toEqual({ trigger: "$", query: "rev", start: 4, end: 8 });

  const m3 = detectTrigger("/mod", 4);
  expect(m3).toEqual({ trigger: "/", query: "mod", start: 0, end: 4 });
  expect(detectTrigger("path/to/file", 12)).toBeNull();

  const hits = filterItems(BUILTIN_COMMANDS, "mod", 5);
  expect(hits.map((h: any) => h.id)).toContain("model");
  expect(hits.map((h: any) => h.id)).toContain("mode");
});

test("main layout defaults the right workspace stack to Chat with Terminal as sibling", async () => {
  const raw = await readFile(new URL("../defaults/layouts/main.json", import.meta.url), "utf8");
  const layout = JSON.parse(raw);
  const find = (node: any, id: string): any => {
    if (node?.id === id) return node;
    for (const c of node?.children ?? []) {
      const f = find(c, id);
      if (f) return f;
    }
    return null;
  };
  const stack = find(layout, "work-mode");
  expect(stack?.type).toBe("stack");
  expect(stack?.active).toBe("chat");
  expect(stack?.children?.map((c: any) => c.id)).toEqual(["chat", "main", "diff"]);
  expect(stack?.children?.[0]?.type).toBe("column");
  expect(stack?.children?.[0]?.children?.map((c: any) => c.id)).toEqual(["chat-view", "chat-terminal"]);
  expect(stack?.children?.[0]?.children?.[0]?.content).toEqual({ mod: "chat" });
  expect(stack?.children?.[0]?.children?.[1]?.hidden).toBe(true);
  expect(stack?.children?.[0]?.children?.[1]?.content?.tab).toBe("active");
  expect(stack?.children?.[1]?.content?.tab).toBe("active");
  expect(stack?.children?.[2]?.content).toEqual({ mod: "changes", props: { role: "diff" } });
});

test("ignores encrypted empty thinking blocks so replies stay clean", () => {
  const s = createTurnState();
  applyStreamLine("claude", s, JSON.stringify({ type: "system", subtype: "init", session_id: "s-enc", model: "cjadk/gemini-4-neon" }));
  applyStreamLine("claude", s, JSON.stringify({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } } }));
  applyStreamLine("claude", s, JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "enc_sig" } } }));
  applyStreamLine("claude", s, JSON.stringify({ type: "assistant", message: { id: "m1", content: [{ type: "thinking", thinking: "", signature: "enc_sig" }] } }));
  applyStreamLine("claude", s, JSON.stringify({ type: "stream_event", event: { type: "content_block_stop", index: 0 } }));
  applyStreamLine("claude", s, JSON.stringify({ type: "stream_event", event: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } } }));
  applyStreamLine("claude", s, JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "OK" } } }));
  applyStreamLine("claude", s, JSON.stringify({ type: "assistant", message: { id: "m1", content: [{ type: "text", text: "OK" }] } }));
  applyStreamLine("claude", s, JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "OK", duration_ms: 900, session_id: "s-enc" }));

  expect(s.sessionId).toBe("s-enc");
  expect(s.text).toBe("OK");
  expect(s.work).toHaveLength(0);
  expect(s.error).toBeNull();
});

test("chat mod spawns providers with shell: true so GUI launches inherit user shell PATH", async () => {
  const mainSrc = await readFile(new URL("../defaults/mods/chat/main.js", import.meta.url), "utf8");
  expect(mainSrc).toContain("shell: true");
});

test("end-to-end streaming turn through shell wrapper succeeds under minimal Finder PATH", async () => {
  const { mkdtemp, mkdir, writeFile, chmod, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");

  const tempHome = await mkdtemp(join(tmpdir(), "herdr-chat-e2e-"));
  try {
    const customBin = join(tempHome, "nvm-bin");
    await mkdir(customBin, { recursive: true });
    await writeFile(join(tempHome, ".bash_profile"), `export PATH="${customBin}:$PATH"\nexport TEST_CHAT_ENV=ready\n`);
    await writeFile(join(tempHome, ".bashrc"), `export PATH="${customBin}:$PATH"\nexport TEST_CHAT_ENV=ready\n`);

    const fakeClaude = join(customBin, "claude");
    await writeFile(
      fakeClaude,
      [
        "#!/bin/sh",
        'prompt=$(cat)',
        'printf \'{"type":"system","subtype":"init","session_id":"sess-e2e","model":"test-model"}\\n\'',
        'printf \'{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Env=%s Prompt=%s"}}}\\n\' "$TEST_CHAT_ENV" "$(printf %s "$prompt" | tr -d \'\\n\')"',
        'printf \'{"type":"result","subtype":"success","is_error":false,"duration_ms":42,"session_id":"sess-e2e"}\\n\'',
      ].join("\n"),
    );
    await chmod(fakeClaude, 0o755);

    const inv = buildTurnInvocation({
      provider: "claude",
      model: "test-model",
      effort: "high",
      permissionMode: "acceptEdits",
      prompt: "hello chat",
    });

    const proc = Bun.spawn(
      [
        "sh",
        "-c",
        'exec "$SHELL" -lic \'"$@"\' "$SHELL" "$@"',
        "sh",
        inv.command,
        ...inv.args,
      ],
      {
        env: {
          HOME: tempHome,
          SHELL: "/bin/bash",
          PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
        },
        stdin: new TextEncoder().encode(inv.stdin),
        stdout: "pipe",
        stderr: "pipe",
      },
    );

    const stdout = await new Response(proc.stdout).text();
    const stderr = await new Response(proc.stderr).text();
    const code = await proc.exited;

    const state = createTurnState();
    for (const line of stdout.split(/\r?\n/)) {
      applyStreamLine("claude", state, line);
    }
    finalizeTurnState(state, code, stderr.split(/\r?\n/));

    expect(code).toBe(0);
    expect(state.error).toBeNull();
    expect(state.sessionId).toBe("sess-e2e");
    expect(state.text).toBe("Env=ready Prompt=hello chat");
  } finally {
    await rm(tempHome, { recursive: true, force: true });
  }
});

test("chat threads are isolated per terminal even within the same space", async () => {
  const legacy = { id: "old", spaceId: "sp1", messages: [{ id: "m1", role: "assistant", error: "old error" }] };
  const t1Thread = createThread({ spaceId: "sp1", terminalId: "t1", cwd: "/repo" });
  const t2Thread = createThread({ spaceId: "sp1", terminalId: "t2", cwd: "/repo" });

  expect(threadScopeKey(legacy)).toBe("space:sp1");
  expect(threadScopeKey(t1Thread)).toBe("terminal:t1");
  expect(threadScopeKey(t2Thread)).toBe("terminal:t2");
  expect(threadScopeKey(t1Thread)).not.toBe(threadScopeKey(t2Thread));
  expect(threadScopeKey(t1Thread)).not.toBe(threadScopeKey(legacy));

  // Verify Chat.currentContext + activeThread + syncScope isolate terminals in the same space.
  const mainSrc = (await readFile(new URL("../defaults/mods/chat/main.js", import.meta.url), "utf8"))
    .replace(/^import[\s\S]*?from\s+"[^"]+";\n/gm, "")
    .replace(/^export default /gm, "");

  let currentFocused = { space: "sp1", tab: "tab1", pane: "p1", terminal: "t1", cwd: "/repo" };
  let activeTabId = "tab1";
  const storage = new Map<string, string>();
  const noopProxy = (): any => new Proxy(function () {} as any, {
    get: (_t, k) => k === "then" || k === "catch" ? undefined : () => noopProxy(),
    apply: () => noopProxy(),
  });
  let inputValue = "";
  const values = {
    View: class {},
    div: noopProxy, svg: noopProxy, image: noopProxy, h_flex: noopProxy, v_flex: noopProxy,
    InputState: { new: () => ({ on() {}, value: () => "" }) },
    Input: { new: noopProxy },
    TextareaState: {
      new: () => ({
        set_auto_grow() {}, set_soft_wrap() {}, set_submit_on_enter() {}, on() {},
        value: () => inputValue,
        set_value: (v: string) => { inputValue = v; },
        focus() {},
      }),
    },
    Textarea: { new: noopProxy },
    TextView: { markdown: noopProxy, html: noopProxy },
    ScrollHandle: { new: () => ({ scroll_to_item() {}, scroll_to_bottom() {}, set_offset() {} }) },
    Scrollbar: { vertical: noopProxy },
    spaces: () => [{
      id: "sp1", name: "hcapp", active: true, folder: "/repo", machine: null,
      tabs: [
        { id: "tab1", name: "1", active: activeTabId === "tab1" },
        { id: "tab2", name: "2", active: activeTabId === "tab2" },
      ],
    }],
    panes: () => [
      { pane: "p1", tab: "tab1", terminal: "t1", cwd: "/repo/a", branch: "main", focused: currentFocused.pane === "p1" },
      { pane: "p2", tab: "tab2", terminal: "t2", cwd: "/repo/b", branch: "feat", focused: currentFocused.pane === "p2" },
    ],
    terminals: () => [
      { address: "t1", state: "live", status: "idle", program: { key: "claude", name: "Claude", agent: true }, pid: 1001 },
      { address: "t2", state: "live", status: null, program: { key: "fish", name: "Fish", agent: false }, pid: 1002 },
    ],
    focused: () => currentFocused,
    home: () => "/Users/dev",
    checking: () => true,
    theme: () => new Proxy({}, { get: () => "#000000" }),
    settings: () => ({ zoom: 1 }),
    window: () => ({ visible: true }),
    run: () => {},
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
    hc: async () => ({ code: 0, stdout: "", stderr: "" }),
    readTextFile: async () => null,
    knownAgents: async () => [],
    pickFiles: async () => null,
    pasteClipboard: () => null,
    stageImage: () => null,
    streamStart: () => "s1",
    streamNext: async () => null,
    streamStop: () => {},
    nextCommand: async () => null,
    notify: () => {},
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    },
    DEFAULT_EFFORTS: ["low", "medium", "high", "max"],
    PERMISSION_MODES: [{ id: "acceptEdits", label: "Auto-edit", description: "" }],
    formatEffort: (e: string) => e,
    stripAnsi,
    isImagePath,
    classifyProviderError,
    parseCodexToml,
    buildCatalog, findModelInfo: () => null, buildTurnInvocation, createTurnState, applyStreamLine, finalizeTurnState,
    BUILTIN_COMMANDS, detectTrigger, applyCompletion, filterItems,
    buildPromptHistoryStep, findTimelineMatches, proposedPlanTitle, collapsedPlanPreview, formatTokenCount, computeContextMeter,
    makeId: (() => { let i = 0; return (p: string) => `${p}-${++i}`; })(),
    loadPrefs: () => null, savePrefs: () => {},
    loadThreads: () => [legacy], saveThreads: () => {},
    loadActiveMap: () => ({ sp1: "old" }), saveActiveMap: () => {},
    loadStash: () => ({}), saveStash: () => {},
    createThread, deriveThreadTitle: (s: string) => s, threadScopeKey,
    isFishShell, detectTerminalProvider, formatPromptForTerminal,
    buildInteractiveLaunchCommand, createTranscriptState,
    appendClaudeTranscriptLines, appendCodexTranscriptLines,
    prependTranscriptLines, formatByteSize, SESSION_POLL_SCRIPT, SESSION_PAGE_SCRIPT,
    ...terminalPrompt,
    ...minimap,
    ...voice,
    ...artifacts,
    appHome: () => "/Users/dev/.config/herdr-app",
    terminalRows: () => null, writeTextFile: async () => null, agents: () => [],
    shared: () => null, setShared: () => {},
  };

  const Chat = new Function(...Object.keys(values), `${mainSrc}\nreturn Chat;`)(...Object.values(values));
  const chat = new Chat();
  chat.init({}, { focus_handle: () => ({}), timer: { every() {}, after() {} } });

  // Terminal 1 gets its own fresh thread (does not inherit legacy space thread "old").
  const ctx1 = chat.currentContext();
  chat.syncScope(ctx1);
  const th1 = chat.activeThread(ctx1);
  expect(ctx1.scopeKey).toBe("terminal:t1");
  expect(th1.id).not.toBe("old");
  expect(th1.messages).toHaveLength(0);
  chat.draft = "draft for t1";

  // Switching to Terminal 2 in the same space gives an independent thread and draft.
  activeTabId = "tab2";
  currentFocused = { space: "sp1", tab: "tab2", pane: "p2", terminal: "t2", cwd: "/repo/b" };
  const ctx2 = chat.currentContext();
  chat.syncScope(ctx2);
  const th2 = chat.activeThread(ctx2);
  expect(ctx2.scopeKey).toBe("terminal:t2");
  expect(ctx2.cwd).toBe("/repo/b");
  expect(ctx2.branch).toBe("feat");
  expect(th2.id).not.toBe(th1.id);
  expect(th2.id).not.toBe("old");
  expect(chat.draft).toBe("");

  // Switching back to Terminal 1 restores Terminal 1's thread and draft.
  activeTabId = "tab1";
  currentFocused = { space: "sp1", tab: "tab1", pane: "p1", terminal: "t1", cwd: "/repo/a" };
  const ctx1Again = chat.currentContext();
  chat.syncScope(ctx1Again);
  expect(chat.activeThread(ctx1Again).id).toBe(th1.id);
  expect(chat.draft).toBe("draft for t1");
});

test.skipIf(process.platform === "win32")("terminal polling follows the live Claude session, not a stale file", async () => {
  const home = await mkdtemp(join(tmpdir(), "herdr-chat-poll-"));
  try {
    const bin = join(home, "bin");
    const config = join(home, ".claude");
    const project = join(config, "projects", "-repo");
    await mkdir(bin);
    await mkdir(join(config, "sessions"), { recursive: true });
    await mkdir(project, { recursive: true });
    await writeFile(join(bin, "ps"), '#!/bin/sh\n[ -z "$FAIL_PS" ] || exit 1\nprintf "%s\\n" "$TEST_PROCESSES"\n', { mode: 0o755 });
    const old = join(project, "old.jsonl");
    const fresh = join(project, "fresh.jsonl");
    await writeFile(old, "old messages\n");
    await writeFile(join(config, "sessions", "101.json"), JSON.stringify({ sessionId: "old", cwd: "/repo" }));
    await writeFile(join(config, "sessions", "102.json"), JSON.stringify({ sessionId: "fresh", cwd: "/repo" }));

    const poll = async (processes: string, hint = old, offset = "13", pid = "100", failPs = "") => {
      const proc = Bun.spawn(["sh", "-c", SESSION_POLL_SCRIPT, "chat-sync", pid, "/repo", hint, offset, "claude"], {
        env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: config, PATH: `${bin}:${process.env.PATH}`, TEST_PROCESSES: processes, FAIL_PS: failPs },
        stdout: "pipe", stderr: "inherit",
      });
      const out = await new Response(proc.stdout).text();
      expect(await proc.exited).toBe(0);
      return out;
    };
    expect(await poll("100 1\n101 100")).toBe("UNCHANGED\n");
    expect(await poll("100 1\n101 1")).toBe("NONE\n"); // Old session file and JSONL still exist.
    expect(await poll("100 1\n102 100")).toBe("WAITING\tclaude\tfresh\n");
    await writeFile(fresh, "new messages\n");
    expect(await poll("100 1\n102 100")).toBe(`FULL\tclaude\tfresh\t13\t${fresh}\nnew messages\n`);
    await writeFile(fresh, "new messages\nnext\n");
    expect(await poll("100 1\n102 100", fresh)).toBe(`DELTA\tclaude\tfresh\t18\t${fresh}\nnext\n`);
    expect(await poll("100 1\n101 100", fresh)).toBe(`FULL\tclaude\told\t13\t${old}\nold messages\n`);
    expect(await poll("100 1", old, "13", "")).toBe("UNAVAILABLE\n");
    expect(await poll("100 1", old, "13", "100", "1")).toBe("UNAVAILABLE\n");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("chat clears an exited Claude session and leaves a fresh session empty until its first turn", async () => {
  const source = (await readFile(new URL("../defaults/mods/chat/main.js", import.meta.url), "utf8"))
    .replace(/^import[\s\S]*?from\s+"[^"]+";\n/gm, "")
    .replace(/^export default /gm, "");
  let reply = "";
  const reads: string[][] = [];
  const binding = {
    View: class {}, checking: () => false,
    detectTerminalProvider, terminalLaunchPermissionMode, PERMISSION_MODES, SESSION_POLL_SCRIPT, stripAnsi,
    shared: () => null, setShared: () => {},
    createTranscriptState, appendClaudeTranscriptLines, appendCodexTranscriptLines,
    findModelInfo,
    deriveThreadTitle: (text: string) => text,
    exec: async () => ({ code: 0, stdout: reply }),
    hc: async (args: string[]) => { reads.push(args); return { code: 0, stdout: "old scrollback" }; },
  };
  const Chat = new Function(...Object.keys(binding), `${source}\nreturn Chat;`)(...Object.values(binding));
  const chat = new Chat();
  const ctx = { scopeKey: "terminal:t1", terminalId: "t1", cwd: "/repo", machine: null };
  const info = { pid: 100, report: { app: "claude" }, status: "idle" };
  const thread = createThread({ ...ctx, prefs: { provider: "codex", model: "next-launch-model" } });
  const saved = { role: "user", text: "stored history" };
  thread.messages.push(saved);
  chat.termSync = new Map();
  chat.catalog = buildCatalog();
  chat.currentContext = () => ctx;
  chat.getTerminalInfo = () => info;
  chat.findThread = () => thread;
  chat.activeThread = () => thread;
  chat.lastScopeKey = ctx.scopeKey;
  const tasks: Promise<void>[] = [];
  let redraws = 0;
  const cx = { spawn: (fn: (cx: any) => Promise<void>) => tasks.push(fn(cx)), notify() { redraws++; } };
  const poll = async (line: string) => {
    reply = line;
    chat.pollActiveTerminal(cx, true);
    await Promise.all(tasks.splice(0));
    return chat.displayedMessages(ctx, thread, info).map((msg: any) => msg.text);
  };
  const event = (text: string) => JSON.stringify({ type: "user", message: { role: "user", content: text } });
  expect(await poll(`FULL\tclaude\told\t10\t/old.jsonl\n${event("old turn")}\n`)).toEqual(["old turn"]);
  expect(await poll("UNAVAILABLE\n")).toEqual(["old turn"]);
  const sync = chat.ensureTermSync(ctx.terminalId);
  sync.pendingPrompt = { sessionId: "old", text: "old pending", at: Date.now() };
  expect(await poll("NONE\n")).toEqual([]);
  expect(sync.pendingPrompt).toBeNull();
  expect(sync.screenPreview).toBe("");
  expect(thread.title).toBe("New chat");
  expect(thread.sessionId).toBeNull();
  expect(reads).toEqual([]);
  expect(await poll("WAITING\tclaude\tfresh\n")).toEqual([]);
  expect(chat.composerModel(ctx, thread, info).label).toBe("Model not reported");
  expect(await poll("FULL\tclaude\tfresh\t0\t/fresh.jsonl\n")).toEqual([]);
  const modelCommand = event("<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args></command-args>");
  const freshDelta = (size: number, ...events: string[]) => `DELTA\tclaude\tfresh\t${size}\t/fresh.jsonl\n${events.join("\n")}\n`;
  expect(await poll(freshDelta(150, modelCommand))).toEqual([]);
  const previousRedraws = redraws;
  expect(await poll(freshDelta(300, event("<local-command-stdout>Set model to `traex/GPT 6.2 Sol` and saved as your default for new sessions</local-command-stdout>")))).toEqual([]);
  expect(redraws).toBe(previousRedraws + 1);
  expect(chat.composerModel(ctx, thread, info).label).toBe("traex/GPT 6.2 Sol");

  const assistant = JSON.stringify({ type: "assistant", message: { model: "GPT-6.2-Sol", content: "reply" } });
  expect(await poll(freshDelta(450, event("new turn"), assistant))).toEqual(["new turn", "reply"]);
  expect(chat.displayedMessages(ctx, thread, info)[1].model).toBe("GPT-6.2-Sol");
  expect(chat.composerModel(ctx, thread, info).label).toBe("traex/GPT 6.2 Sol");
  const confirmation = event("<local-command-stdout>Set model to `another/Selected Model`</local-command-stdout>");
  await poll(freshDelta(600, confirmation)); // Ignore an unpaired local output record.
  expect(chat.composerModel(ctx, thread, info).label).toBe("traex/GPT 6.2 Sol");
  expect(await poll(freshDelta(750, modelCommand, confirmation))).toEqual(["new turn", "reply"]);
  expect(chat.composerModel(ctx, thread, info).label).toBe("another/Selected Model");
  const permissionRedraws = redraws;
  const permission = JSON.stringify({ type: "permission-mode", permissionMode: "bypassPermissions" });
  expect(await poll(freshDelta(900, permission))).toEqual(["new turn", "reply"]);
  expect(redraws).toBe(permissionRedraws + 1);
  expect(chat.composerPermission(ctx, thread, info).label).toBe("Full access");
  expect(thread).toMatchObject({ provider: "codex", model: "next-launch-model", permissionMode: "acceptEdits" });
  expect(await poll(`FULL\tclaude\told\t10\t/old.jsonl\n${event("old turn")}\n`)).toEqual(["old turn"]);
  expect(chat.composerModel(ctx, thread, info).label).toBe("Model not reported");
  expect(await poll("NONE\n")).toEqual([]);
  expect(chat.composerModel(ctx, thread, { program: { key: "zsh" } }).label).toBe("next-launch-model");

  // Exit and restart can happen between two polls, without observing NONE.
  expect(await poll("WAITING\tclaude\tthird\n")).toEqual([]);
  expect(thread.sessionId).toBe("third");
  expect(thread.messages).toEqual([saved]);
});

test("switching agents reuses preloaded transcripts and distinguishes loading from a new chat", async () => {
  const source = (await readFile(new URL("../defaults/mods/chat/main.js", import.meta.url), "utf8"))
    .replace(/^import[\s\S]*?from\s+"[^"]+";\n/gm, "")
    .replace(/^export default /gm, "");
  const terminal = (address: string, pid: number) => ({ address, pid, cwd: "/repo", report: { app: "claude-code" } });
  const a = terminal("devbox/t1", 101);
  const b = terminal("devbox/t2", 102);
  const c = terminal("t3", 103);
  const d = terminal("t4", 104);
  const scope = (id: string) => ({ terminalId: id, scopeKey: `terminal:${id}`, machine: id.includes("/") ? "devbox" : null });
  const requests: { pid: string; on: string | null; resolve: (reply: { code: number; stdout: string }) => void }[] = [];
  const bindings = {
    View: class {}, checking: () => false,
    terminals: () => [a, b, c, d],
    agents: () => [d, c, b, a].map((t, i) => ({ address: t.address, seq: i })),
    detectTerminalProvider, SESSION_POLL_SCRIPT, appendClaudeTranscriptLines, createTranscriptState,
    threadScopeKey, createThread, deriveThreadTitle: (text: string) => text,
    saveThreads() {}, saveActiveMap() {},
    exec: (_cmd: string, args: string[], opts: { on: string | null }) => new Promise(resolve => requests.push({ pid: args[3], on: opts.on, resolve })),
  };
  const Chat = new Function(...Object.keys(bindings), `${source}\nreturn Chat;`)(...Object.values(bindings));
  const chat = new Chat();
  chat.termSync = new Map();
  chat.threads = [];
  chat.activeMap = {};
  chat.effectivePrefs = () => ({});
  chat.lastScopeKey = scope(a.address).scopeKey;
  const tasks: Promise<void>[] = [];
  let redraws = 0;
  const cx = { spawn: (fn: (cx: any) => Promise<void>) => tasks.push(fn(cx)), notify() { redraws++; } };
  const resolve = async (reply: string, code = 0) => {
    requests.shift()!.resolve({ code, stdout: reply });
    await tasks.shift();
  };
  const transcript = (id: string, text: string) => `FULL\tclaude\t${id}\t100\t/${id}.jsonl\n${JSON.stringify({ type: "user", message: { content: text } })}\n`;

  expect(chat.terminalLoadingState(scope(a.address), a)).toBe("loading");
  const threadA = chat.activeThread(scope(a.address));
  chat.pollTerminal(cx, scope(a.address), true);
  await resolve(transcript("session-a", "Agent A"));
  expect(chat.terminalLoadingState(scope(a.address), a)).toBeNull();

  chat.preloadAgentTranscript(cx, a.address);
  chat.preloadAgentTranscript(cx, a.address);
  expect(requests.map(({ pid, on }) => ({ pid, on }))).toEqual([{ pid: "102", on: "devbox" }]);
  const beforePreload = redraws;
  await resolve(transcript("session-b", "Agent B"));
  expect(redraws).toBe(beforePreload);
  expect(chat.threads).toEqual([threadA]); // Preloading doesn't create background threads.

  chat.lastScopeKey = scope(b.address).scopeKey;
  const threadB = chat.activeThread(scope(b.address));
  expect(threadB).toMatchObject({ title: "Agent B", sessionId: "session-b" });
  chat.pollTerminal(cx, scope(b.address), true);
  expect(chat.displayedMessages(scope(b.address), threadB, b).map((msg: any) => msg.text)).toEqual(["Agent B"]);
  expect(chat.terminalLoadingState(scope(b.address), b)).toBeNull();
  await resolve("UNCHANGED\n");

  chat.preloadAgentTranscript(cx, b.address);
  expect(requests.map(({ pid }) => pid)).toEqual(["103"]);
  await resolve("WAITING\tclaude\tnew-session\n");
  chat.preloadAgentTranscript(cx, b.address);
  expect(requests).toHaveLength(0); // The fourth agent is outside the recent preload window.
  expect(chat.terminalLoadingState(scope(c.address), c)).toBeNull();
  expect(chat.displayedMessages(scope(c.address), chat.activeThread(scope(c.address)), c)).toEqual([]);

  chat.lastScopeKey = scope(d.address).scopeKey;
  chat.pollTerminal(cx, scope(d.address), true);
  await resolve("", 1);
  expect(chat.terminalLoadingState(scope(d.address), d)).toBe("retrying");
  chat.pollTerminal(cx, scope(d.address), true);
  await resolve("WAITING\tclaude\tother-new-session\n");
  expect(chat.terminalLoadingState(scope(d.address), d)).toBeNull();
  expect(chat.displayedMessages(scope(a.address), threadA, a).map((msg: any) => msg.text)).toEqual(["Agent A"]);
});

test("Chat shows a new Claude agent's live permissions without saving its mode as a Chat preference", async () => {
  const source = (await readFile(new URL("../defaults/mods/chat/main.js", import.meta.url), "utf8"))
    .replace(/^import[\s\S]*?from\s+"[^"]+";\n/gm, "")
    .replace(/^export default /gm, "");
  const Chat = new Function("View", "PERMISSION_MODES", "detectTerminalProvider", "terminalLaunchPermissionMode", `${source}\nreturn Chat;`)(
    class {}, PERMISSION_MODES, detectTerminalProvider, terminalLaunchPermissionMode,
  );
  const chat = new Chat();
  const ctx = { terminalId: "t1" };
  const thread = { permissionMode: "acceptEdits" };
  const info = {
    report: { app: "claude-code" },
    foreground: { argv: ["claude.exe", "--model", "sonnet", "--dangerously-skip-permissions", "Check the diff"] },
  };
  chat.termSync = new Map();
  chat.findThread = () => thread;
  chat.activeThread = () => thread;
  const badge = (term = info) => chat.composerPermission(ctx, thread, term);
  expect(badge()).toMatchObject({ label: "Full access", danger: true, live: true });

  const sync = chat.ensureTermSync(ctx.terminalId);
  chat.bindTerminalSession(ctx, sync, "claude", "first");
  sync.transcript = createTranscriptState("claude");
  const event = (permissionMode: string) => JSON.stringify({ type: "permission-mode", permissionMode });
  expect(appendClaudeTranscriptLines(sync.transcript, event("plan"))).toBe(true);
  expect(appendClaudeTranscriptLines(sync.transcript, event("plan"))).toBe(false);
  expect(sync.transcript.messages).toHaveLength(0);
  expect(badge()).toMatchObject({ label: "Plan", danger: false, live: true });

  chat.bindTerminalSession(ctx, sync, "claude", "second");
  const fresh = { ...info, foreground: { argv: ["claude"] } };
  expect(badge(fresh)).toMatchObject({ label: "Permissions not reported", danger: false, live: true });
  chat.bindTerminalSession(ctx, sync, null, null);
  const shell = { report: { app: "" }, foreground: { argv: ["zsh"] }, argv: info.foreground.argv };
  expect(badge(shell)).toMatchObject({ label: "Auto-edit", danger: false, live: false });
  expect(thread.permissionMode).toBe("acceptEdits");
});

test("fresh agents expose permission flags even when the foreground is Herdr's launcher shell", () => {
  const fish = "/usr/bin/fish";
  const fishWrapper = "command $argv[2..]; exec $argv[1] -li";
  const wrapped = {
    foreground: { name: "fish", argv: [fish, "-lic", fishWrapper, fish, "claude", "--dangerously-skip-permissions"] },
  };
  expect(detectTerminalProvider(wrapped)).toBe("claude");
  expect(terminalLaunchPermissionMode(wrapped, "claude")).toBe("bypassPermissions");

  const bash = "/bin/bash";
  const posixWrapper = '"$@"; exec "$0" -i';
  const codex = { foreground: { argv: [bash, "-ic", posixWrapper, bash, "codex", "--full-auto"] } };
  expect(terminalLaunchPermissionMode(codex, "codex")).toBe("acceptEdits");

  // Original launch arguments can outlive the agent; arbitrary shell source
  // might also mention a flag without actually passing it to an agent.
  expect(terminalLaunchPermissionMode({ argv: wrapped.foreground.argv, foreground: { argv: [fish, "-li"] } }, "claude")).toBeNull();
  expect(terminalLaunchPermissionMode({ foreground: { argv: [fish, "-lic", "echo $argv", fish, "claude", "--dangerously-skip-permissions"] } }, "claude")).toBeNull();
  expect(terminalLaunchPermissionMode({ foreground: { argv: [fish, "-lic", fishWrapper, fish, "claude", "--", "--dangerously-skip-permissions"] } }, "claude")).toBeNull();
});

test("permission badges distinguish agent flags from prompts and sandboxed Codex turns", () => {
  const launchMode = (provider: string, ...argv: string[]) => terminalLaunchPermissionMode({ foreground: { argv } }, provider);
  expect(launchMode("claude", "/bin/claude", "--permission-mode=acceptEdits")).toBe("acceptEdits");
  expect(launchMode("claude", "claude", "--model", "--dangerously-skip-permissions")).toBeNull();
  expect(launchMode("claude", "claude", "--", "--dangerously-skip-permissions")).toBeNull();
  expect(launchMode("claude", "claude", "Echo --dangerously-skip-permissions")).toBeNull();
  expect(launchMode("codex", "codex", "--no-daemon", "-m", "model", "--dangerously-bypass-approvals-and-sandbox")).toBe("bypassPermissions");
  expect(launchMode("codex", "codex", "--full-auto")).toBe("acceptEdits");
  const state = createTranscriptState("codex");
  const turn = (approval_policy: string, sandbox: string) => JSON.stringify({
    type: "turn_context", payload: { approval_policy, sandbox_policy: { type: sandbox } },
  });
  expect(appendCodexTranscriptLines(state, turn("never", "danger-full-access"))).toBe(true);
  expect(state.permissionMode).toBe("bypassPermissions");
  expect(appendCodexTranscriptLines(state, turn("never", "read-only"))).toBe(true);
  expect(state.permissionMode).toBe("readOnly");
  expect(state.messages).toHaveLength(0);
});

test("terminal-sync builds interactive launch commands and parses Claude/Codex transcripts incrementally", () => {
  expect(shellQuote("it's a\\b", false)).toBe("'it'\\''s a\\b'");
  expect(shellQuote("it's a\\b", true)).toBe("'it\\'s a\\\\b'");

  const claudeCmd = buildInteractiveLaunchCommand({
    provider: "claude",
    model: "cjadk/gemini-4-neon",
    effort: "high",
    permissionMode: "acceptEdits",
    prompt: "fix the bug",
    isFish: true,
  });
  expect(claudeCmd).toContain("claude --model 'cjadk/gemini-4-neon' --effort 'high' --permission-mode 'acceptEdits' 'fix the bug'");

  const codexCmd = buildInteractiveLaunchCommand({
    provider: "codex",
    model: "deepseek-flash",
    effort: "high",
    permissionMode: "acceptEdits",
    prompt: "check diff",
    isFish: false,
  });
  expect(codexCmd).toContain("codex --no-daemon -m 'deepseek-flash' -c 'model_reasoning_effort=\"high\"' --full-auto 'check diff'");

  expect(detectTerminalProvider({ report: { app: "claude-code" }, status: "working" })).toBe("claude");
  expect(detectTerminalProvider({ program: { key: "codex" }, status: "idle" })).toBe("codex");
  expect(detectTerminalProvider({ program: { key: "fish" }, status: null })).toBeNull();

  // Incremental Claude JSONL transcript parsing
  const st = createTranscriptState("claude");
  const chunk1 = [
    JSON.stringify({ type: "user", uuid: "u1", timestamp: "2026-12-04T06:00:00Z", message: { role: "user", content: "hello from terminal" } }),
    JSON.stringify({ type: "user", uuid: "meta1", isMeta: true, message: { role: "user", content: "ignored meta" } }),
    JSON.stringify({
      type: "assistant", uuid: "a1", timestamp: "2026-12-04T06:00:01Z",
      message: { role: "assistant", model: "gemini-4-neon", content: [{ type: "tool_use", id: "call-1", name: "Bash", input: { command: "git status" } }] },
    }),
  ].join("\n");
  expect(appendClaudeTranscriptLines(st, chunk1)).toBe(true);
  expect(st.messages).toHaveLength(2);
  expect(st.messages[0]).toMatchObject({ role: "user", text: "hello from terminal" });
  expect(st.messages[1].work[0]).toMatchObject({ id: "call-1", title: "Bash", detail: "git status", status: "running" });

  // Internal background-task notifications are not user messages in the timeline.
  const internal = createTranscriptState("claude");
  const notice = "<task-notification>\n<task-id>t1</task-id>\n<status>completed</status>\n</task-notification>";
  expect(appendClaudeTranscriptLines(internal, JSON.stringify({ type: "user", uuid: "n1", message: { role: "user", content: notice } }))).toBe(false);
  expect(internal.messages).toHaveLength(0);
  expect(appendClaudeTranscriptLines(internal, JSON.stringify({ type: "user", uuid: "n2", message: { role: "user", content: `${notice}\nreal question` } }))).toBe(true);
  expect(internal.messages).toHaveLength(1);
  expect(internal.messages[0].text).toBe("real question");

  // Second incremental delta attaches tool_result and final text to the SAME assistant turn
  const chunk2 = [
    JSON.stringify({
      type: "user", uuid: "tr1", timestamp: "2026-12-04T06:00:02Z",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "call-1", content: "On branch master" }] },
    }),
    JSON.stringify({
      type: "assistant", uuid: "a2", timestamp: "2026-12-04T06:00:03Z",
      message: { role: "assistant", model: "gemini-4-neon", content: [{ type: "text", text: "You are on master." }] },
    }),
  ].join("\n");
  expect(appendClaudeTranscriptLines(st, chunk2)).toBe(true);
  expect(st.messages).toHaveLength(2);
  expect(st.messages[1].work[0]).toMatchObject({ status: "done", output: "On branch master" });
  expect(st.messages[1].text).toBe("You are on master.");

  // Codex JSONL transcript parsing filters AGENTS.md preamble
  const cxState = createTranscriptState("codex");
  const codexChunk = [
    JSON.stringify({ type: "turn_context", payload: { model: "deepseek-flash" } }),
    JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "# AGENTS.md instructions for /repo" }] } }),
    JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Explain build.rs" }] } }),
    JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "It generates default assets." }] } }),
  ].join("\n");
  expect(appendCodexTranscriptLines(cxState, codexChunk)).toBe(true);
  expect(cxState.messages).toHaveLength(2);
  expect(cxState.messages[0].text).toBe("Explain build.rs");
  expect(cxState.messages[1].text).toBe("It generates default assets.");
  expect(cxState.messages[1].model).toBe("deepseek-flash");
  expect(appendCodexTranscriptLines(cxState, JSON.stringify({ type: "turn_context", payload: { model: "next-model" } }))).toBe(true);
  expect(cxState.model).toBe("next-model");
  expect(cxState.messages[1].model).toBe("deepseek-flash");
});

test("chat supports image paste, staged previews, remote hc put upload, and transcript image extraction", async () => {
  // 1. formatPromptForTerminal & Claude transcript extraction round-trip image attachments cleanly.
  const formatted = formatPromptForTerminal("Check this UI", [
    { path: "/tmp/shot.png", preview: "data/attachments/img-1.png", name: "shot.png", isImage: true },
    { path: "/tmp/notes.md", preview: null, name: "notes.md", isImage: false },
  ]);
  expect(formatted).toBe("[Attached image: /tmp/shot.png]\n[Attached file: /tmp/notes.md]\n\nCheck this UI");

  const st = createTranscriptState("claude");
  const chunk = [
    JSON.stringify({ type: "user", uuid: "u-img", timestamp: "2026-12-04T07:00:00Z", message: { role: "user", content: formatted } }),
    JSON.stringify({
      type: "user", uuid: "u-term-img", timestamp: "2026-12-04T07:01:00Z",
      message: {
        role: "user",
        content: [
          { type: "text", text: "look at this" },
          { type: "text", text: "[Image: source: /tmp/pasted.png]" },
        ],
      },
    }),
  ].join("\n");
  expect(appendClaudeTranscriptLines(st, chunk)).toBe(true);
  expect(st.messages[0]).toMatchObject({
    role: "user",
    text: "Check this UI",
    attachments: ["/tmp/shot.png", "/tmp/notes.md"],
  });
  expect(st.messages[1]).toMatchObject({
    role: "user",
    text: "look at this",
    attachments: ["/tmp/pasted.png"],
  });

  // 2. Chat view handles paste_other clipboard image + staged drop + remote hc put upload.
  const mainSrc = (await readFile(new URL("../defaults/mods/chat/main.js", import.meta.url), "utf8"))
    .replace(/^import[\s\S]*?from\s+"[^"]+";\n/gm, "")
    .replace(/^export default /gm, "");

  const hcCalls: string[][] = [];
  const tasks: Promise<void>[] = [];
  const inputHandlers = new Map<string, (e: unknown, cx: unknown) => void>();
  let inputValue = "";
  const noopProxy = (): any => new Proxy(function () {} as any, {
    get: (_t, k) => k === "then" || k === "catch" ? undefined : () => noopProxy(),
    apply: () => noopProxy(),
  });
  const cx = {
    focus_handle: () => ({}),
    notify() {},
    spawn(fn: (cx: unknown) => Promise<void>) { tasks.push(fn(cx)); },
    timer: { every() {}, after() {} },
  };
  const values = {
    View: class {},
    div: noopProxy, svg: noopProxy, image: noopProxy, h_flex: noopProxy, v_flex: noopProxy,
    InputState: { new: () => ({ on() {}, value: () => "" }) },
    Input: { new: noopProxy },
    TextareaState: {
      new: () => ({
        set_auto_grow() {}, set_soft_wrap() {}, set_submit_on_enter() {},
        on: (ev: string, fn: (e: unknown, cx: unknown) => void) => inputHandlers.set(ev, fn),
        value: () => inputValue,
        set_value: (v: string) => { inputValue = v; },
        focus() {},
      }),
    },
    Textarea: { new: noopProxy },
    TextView: { markdown: noopProxy, html: noopProxy },
    ScrollHandle: { new: () => ({ scroll_to_item() {}, scroll_to_bottom() {}, set_offset() {} }) },
    Scrollbar: { vertical: noopProxy },
    spaces: () => [{ id: "sp1", name: "remote", active: true, folder: "/data00/repo", machine: "devbox", tabs: [{ id: "tab1", name: "1", active: true }] }],
    panes: () => [{ pane: "p1", tab: "tab1", terminal: "devbox/t7", cwd: "/data00/repo", focused: true }],
    terminals: () => [{ address: "devbox/t7", state: "live", status: "idle", program: { key: "claude", name: "Claude", agent: true }, pid: 2001 }],
    focused: () => ({ space: "sp1", tab: "tab1", pane: "p1", terminal: "devbox/t7", cwd: "/data00/repo" }),
    home: () => "/Users/dev",
    checking: () => false,
    theme: () => new Proxy({}, { get: () => "#000000" }),
    settings: () => ({ zoom: 1 }),
    window: () => ({ visible: true }),
    run: () => {},
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
    hc: async (args: string[]) => {
      hcCalls.push(args);
      if (args[0] === "put") return { code: 0, stdout: JSON.stringify({ path: "/tmp/remote-paste.png" }), stderr: "" };
      return { code: 0, stdout: "{}", stderr: "" };
    },
    readTextFile: async () => null,
    knownAgents: async () => [],
    pickFiles: async () => null,
    pasteClipboard: () => ({
      kind: "image",
      path: "/Users/dev/.config/herdr-app/data/attachments/paste-1.png",
      preview: "data/attachments/paste-1.png",
      name: "pasted-image.png",
    }),
    stageImage: (p: string) => p.endsWith(".png")
      ? { path: p, preview: "data/attachments/img-drop.png", name: p.split("/").pop() }
      : null,
    streamStart: () => "s1",
    streamNext: async () => null,
    streamStop: () => {},
    nextCommand: () => new Promise(() => {}),
    notify: () => {},
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    DEFAULT_EFFORTS: ["low", "medium", "high", "max"],
    PERMISSION_MODES: [{ id: "acceptEdits", label: "Auto-edit", description: "" }],
    formatEffort: (e: string) => e,
    stripAnsi,
    isImagePath,
    classifyProviderError,
    parseCodexToml,
    buildCatalog, findModelInfo: () => null, buildTurnInvocation, createTurnState, applyStreamLine, finalizeTurnState,
    BUILTIN_COMMANDS, detectTrigger, applyCompletion, filterItems,
    buildPromptHistoryStep, findTimelineMatches, proposedPlanTitle, collapsedPlanPreview, formatTokenCount, computeContextMeter,
    makeId: (() => { let i = 0; return (p: string) => `${p}-${++i}`; })(),
    loadPrefs: () => null, savePrefs: () => {},
    loadThreads: () => [], saveThreads: () => {},
    loadActiveMap: () => ({}), saveActiveMap: () => {},
    loadStash: () => ({}), saveStash: () => {},
    createThread, deriveThreadTitle: (s: string) => s, threadScopeKey,
    isFishShell, detectTerminalProvider, formatPromptForTerminal,
    buildInteractiveLaunchCommand, createTranscriptState,
    appendClaudeTranscriptLines, appendCodexTranscriptLines,
    prependTranscriptLines, formatByteSize, SESSION_POLL_SCRIPT, SESSION_PAGE_SCRIPT,
    ...terminalPrompt,
    ...minimap,
    ...voice,
    ...artifacts,
    appHome: () => "/Users/dev/.config/herdr-app",
    terminalRows: () => null, writeTextFile: async () => null, agents: () => [],
    shared: () => null, setShared: () => {},
  };

  const Chat = new Function(...Object.keys(values), `${mainSrc}\nreturn Chat;`)(...Object.values(values));
  const chat = new Chat();
  chat.init({}, cx);
  tasks.length = 0;

  // Trigger paste_other on textarea -> attaches clipboard image with preview.
  expect(inputHandlers.has("paste_other")).toBe(true);
  inputHandlers.get("paste_other")!({}, cx);
  expect(chat.attachments).toHaveLength(1);
  expect(chat.attachments[0]).toEqual({
    path: "/Users/dev/.config/herdr-app/data/attachments/paste-1.png",
    preview: "data/attachments/paste-1.png",
    name: "pasted-image.png",
    isImage: true,
  });

  // Dropping a local PNG stages its preview cleanly.
  chat.addAttachmentPaths(["/Users/dev/Desktop/ui.png"], cx);
  expect(chat.attachments).toHaveLength(2);
  expect(chat.attachments[1].preview).toBe("data/attachments/img-drop.png");

  // Sending on remote terminal uploads via `hc put --json` and maps remote path -> local preview.
  chat.draft = "align this";
  chat.sendCurrent(cx);
  while (tasks.length) await Promise.all(tasks.splice(0));

  const puts = hcCalls.filter(a => a[0] === "put");
  expect(puts).toHaveLength(2);
  expect(puts[0]).toEqual(["put", "--json", "devbox/t7", "/Users/dev/.config/herdr-app/data/attachments/paste-1.png"]);
  const sends = hcCalls.filter(a => a[0] === "send");
  expect(sends).toHaveLength(1);
  expect(sends[0][3]).toContain("[Attached image: /tmp/remote-paste.png]");
  expect(sends[0][3]).toContain("align this");
  expect(chat.previewCache.get("/tmp/remote-paste.png")).toBe("data/attachments/img-drop.png");
});

test("Claude model discovery merges modelPicker, env models, local settings, and preserves fallbacks", () => {
  // When only `model` is set (no modelPicker/availableModels), keep fallback Claude models alongside it.
  const minimal = buildCatalog({
    claudeSettingsRaw: JSON.stringify({
      model: "custom/model-a",
      env: { ANTHROPIC_DEFAULT_OPUS_MODEL: "custom/opus-env" },
    }),
  });
  const minIds = minimal.providers.find(p => p.id === "claude")!.models.map(m => m.id);
  expect(minIds).toContain("custom/model-a");
  expect(minIds).toContain("custom/opus-env");
  expect(minIds).toContain("claude-opus-4-6");
  expect(minIds).toContain("claude-sonnet-4-6");
  expect(minIds).toContain("claude-haiku-4-5");

  // When modelPicker.options has many models plus settings.local.json adds more, merge all cleanly.
  const rich = buildCatalog({
    claudeSettingsRaw: JSON.stringify({
      model: "cjadk/gemini-4-neon",
      effortLevel: "medium",
      modelPicker: {
        options: Array.from({ length: 40 }, (_, i) => ({
          model: `prov/model-${i}`,
          label: `Model ${i}`,
          description: `Desc ${i}`,
        })),
      },
    }),
    claudeExtraSettingsRaws: [
      JSON.stringify({ availableModels: ["local/extra-model"] }),
    ],
  });
  const claude = rich.providers.find(p => p.id === "claude")!;
  expect(claude.defaultModel).toBe("cjadk/gemini-4-neon");
  expect(claude.defaultEffort).toBe("medium");
  expect(claude.models.length).toBe(42);
  expect(claude.models.some(m => m.id === "local/extra-model")).toBe(true);
  expect(claude.models.some(m => m.id === "cjadk/gemini-4-neon")).toBe(true);
});



