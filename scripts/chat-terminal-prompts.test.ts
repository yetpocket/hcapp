import { expect, test } from "bun:test";
import {
  rowsToPlainText,
  parseTerminalScreenPrompt,
  extractTerminalScreenError,
  buildBlockedFallbackPrompt,
  mergeTerminalPrompt,
  buildTerminalPromptResponseActions,
  lastMeaningfulTerminalLine,
  terminalComposerDraft,
  buildComposerDraftClearKeys,
  isStoppedPromptDraft,
} from "../defaults/mods/chat/terminal-prompt.js";
import {
  createTranscriptState,
  appendClaudeTranscriptLines,
  appendCodexTranscriptLines,
  SESSION_POLL_SCRIPT,
  SESSION_PAGE_SCRIPT,
} from "../defaults/mods/chat/terminal-sync.js";
import {
  classifyProviderError,
  computeDiffSummary,
  extractProposedPlan,
  categorizeToolName,
  estimateContextLimit,
  parseClaudeSettings,
  buildCatalog,
  findModelInfo,
} from "../defaults/mods/chat/providers.js";
import {
  TTS_RATES,
  nextTtsRate,
  cleanTextForSpeech,
  buildTtsInvocation,
  buildDictationInvocation,
  parseDictationEvent,
  appendTranscriptToDraft,
  formatVoiceElapsed,
} from "../defaults/mods/chat/voice.js";
import {
  parseMermaidDiagram,
  parseMarkdownTables,
  tableToCsv,
  tableToSvg,
  extractMarkdownArtifacts,
} from "../defaults/mods/chat/artifacts.js";
import {
  TIMELINE_MINIMAP_MIN_ITEMS,
  markdownToPlainSnippet,
  deriveMinimapItems,
  buildMinimapMarks,
  minimapBarWidth,
  estimateCurrentMinimapIndex,
  minimapPreviewOffsetPx,
} from "../defaults/mods/chat/minimap.js";
import {
  detectTrigger,
  applyCompletion,
  buildPromptHistoryStep,
  findTimelineMatches,
  proposedPlanTitle,
  collapsedPlanPreview,
  formatTokenCount,
  computeContextMeter,
} from "../defaults/mods/chat/commands.js";

test("parses Claude Code Bash approval prompt and builds exact keystroke responses", () => {
  const screen = [
    "────────────────────────────────────────",
    "Bash command",
    "  rm -rf /tmp/demo-cache",
    "  Remove temporary build cache",
    "",
    "Do you want to proceed?",
    "❯ 1. Yes",
    "  2. Yes, and don't ask again for rm commands in /repo",
    "  3. No",
    "Esc to cancel · Tab to amend",
  ].join("\n");

  const prompt = parseTerminalScreenPrompt(screen, { isBlocked: true, provider: "claude" });
  expect(prompt).not.toBeNull();
  expect(prompt!.kind).toBe("approval");
  expect(prompt!.requestKind).toBe("command");
  expect(prompt!.question).toBe("Do you want to proceed?");
  expect(prompt!.detail).toContain("rm -rf /tmp/demo-cache");
  expect(prompt!.selectedIndex).toBe(0);
  expect(prompt!.hasCursor).toBe(true);
  expect(prompt!.allowCancel).toBe(true);
  expect(prompt!.allowAmend).toBe(true);
  expect(prompt!.options.map((o: any) => o.label)).toEqual([
    "Yes",
    "Yes, and don't ask again for rm commands in /repo",
    "No",
  ]);
  expect(prompt!.options[0].isApprove).toBe(true);
  expect(prompt!.options[1].isAlwaysAllow).toBe(true);
  expect(prompt!.options[2].isDecline).toBe(true);

  expect(buildTerminalPromptResponseActions(prompt, { type: "option", optionIndex: 0 }))
    .toEqual([{ type: "keys", keys: ["enter"] }]);
  expect(buildTerminalPromptResponseActions(prompt, { type: "option", optionIndex: 1 }))
    .toEqual([{ type: "keys", keys: ["down", "enter"] }]);
  expect(buildTerminalPromptResponseActions(prompt, { type: "option", optionIndex: 2 }))
    .toEqual([{ type: "keys", keys: ["down", "down", "enter"] }]);
  expect(buildTerminalPromptResponseActions(prompt, { type: "cancel" }))
    .toEqual([{ type: "keys", keys: ["esc"] }]);
  expect(buildTerminalPromptResponseActions(prompt, { type: "feedback", text: "Use trash instead" }))
    .toEqual([
      { type: "keys", keys: ["down", "down", "enter"] },
      { type: "send", text: "Use trash instead" },
    ]);
});

test("parses numbered terminal choices across separators with wrapped descriptions", () => {
  const screen = [
    "────────────────────────────────────────",
    "□ 发布权限",
    "",
    "│ 仓库 AGENTS.md 规定只有 Can 能创建 v* 标签发布；当前版本是 0.1.21。你希望只提交代码，还是授权发布？",
    "",
    "❯ 1. 只提交代码（Recommended）",
    "     提交并推送 origin/master，不创建版本标签；正式发布仍由 Can 执行。",
    "  2. 授权发布 v0.1.22",
    `     ${"明确覆盖此次发布限制，更新版本、发布说明并完成预发布检查。".repeat(8)}`,
    "  3. Type something.",
    "────────────────────────────────────────",
    "",
    "  4. Chat about this",
    "",
    "Enter to select · ↑/↓ to navigate · Esc to cancel",
  ].join("\n");
  const prompt = parseTerminalScreenPrompt(screen, { isBlocked: true, provider: "claude" });
  expect(prompt?.kind).toBe("choice");
  expect(prompt?.options.map(o => o.label)).toEqual([
    "只提交代码（Recommended）", "授权发布 v0.1.22", "Type something.", "Chat about this",
  ]);
  expect(prompt?.options[0].description).toContain("origin/master");
  expect(prompt?.options[1].description).toContain("预发布检查");
  expect(prompt?.selectedIndex).toBe(0);
  expect(prompt?.allowCancel).toBe(true);
  expect(buildTerminalPromptResponseActions(prompt, { type: "option", optionIndex: 1 }))
    .toEqual([{ type: "keys", keys: ["down", "enter"] }]);
  expect(buildTerminalPromptResponseActions(prompt, { type: "option", optionIndex: 3 }))
    .toEqual([{ type: "keys", keys: ["down", "down", "down", "enter"] }]);
  expect(buildTerminalPromptResponseActions(prompt, { type: "feedback", text: "暂不发布" }))
    .toEqual([{ type: "keys", keys: ["down", "down", "enter"] }, { type: "send", text: "暂不发布" }]);
  const moved = parseTerminalScreenPrompt(screen.replace("❯ 1.", "  1.").replace("  2.", "❯ 2."), { isBlocked: true, provider: "claude" });
  expect(moved?.selectedIndex).toBe(1);
  expect(buildTerminalPromptResponseActions(moved, { type: "option", optionIndex: 0 }))
    .toEqual([{ type: "keys", keys: ["up", "enter"] }]);
});

test("does not join unrelated numbered lists across terminal separators", () => {
  for (const screen of [
    "1. Earlier result\n2. Earlier result\n──────────────────\n3. Later result\n4. Later result",
    "1. Earlier result\n2. Earlier result\n──────────────────\n❯ 4. Chat about this\nEnter to select · Esc to cancel",
    "1. Earlier result\n2. Earlier result\n──────────────────\nOrdinary output\n❯ 3. Choice\n4. Choice\nEnter to select · Esc to cancel",
  ]) {
    expect(parseTerminalScreenPrompt(screen, { isBlocked: true, provider: "claude" })).toBeNull();
  }
});

test("parses Codex CLI approval dialog with explicit shortcut keys (y)/(p)/(esc)", () => {
  const screen = [
    "Would you like to run the following command?",
    "$ cargo test --locked",
    "› 1. Yes, proceed (y)",
    "  2. Yes, and don't ask again for commands that start with `cargo test` (p)",
    "  3. No, and tell Codex what to do differently (esc)",
  ].join("\n");

  const prompt = parseTerminalScreenPrompt(screen, { isBlocked: true, provider: "codex" });
  expect(prompt).not.toBeNull();
  expect(prompt!.kind).toBe("approval");
  expect(prompt!.requestKind).toBe("command");
  expect(prompt!.options[0].key).toBe("y");
  expect(prompt!.options[1].key).toBe("p");
  expect(prompt!.options[2].key).toBe("esc");
  expect(prompt!.options[2].isCustomInput).toBe(true);

  expect(buildTerminalPromptResponseActions(prompt, { type: "option", optionIndex: 0 }))
    .toEqual([{ type: "keys", keys: ["y"] }]);
  expect(buildTerminalPromptResponseActions(prompt, { type: "option", optionIndex: 1 }))
    .toEqual([{ type: "keys", keys: ["p"] }]);
  expect(buildTerminalPromptResponseActions(prompt, { type: "feedback", text: "Run only unit tests" }))
    .toEqual([
      { type: "keys", keys: ["down", "down", "enter"] },
      { type: "send", text: "Run only unit tests" },
    ]);
});

test("parses Claude Code folder trust and ExitPlanMode prompts", () => {
  const trustScreen = [
    "Do you trust the files in this folder?",
    "/Users/dev/new-project",
    "❯ 1. Yes, proceed",
    "  2. No, exit",
    "Enter to confirm · Esc to cancel",
  ].join("\n");
  const trust = parseTerminalScreenPrompt(trustScreen, { isBlocked: false, provider: "claude" });
  expect(trust?.kind).toBe("trust");
  expect(trust?.options).toHaveLength(2);

  // Claude Code v2.1 Quick safety check with trailing link/footer lines below the options
  const quickSafety = [
    "# claude",
    "────────────────────────────────────────────",
    "Accessing workspace:",
    "",
    "/data00/codes/tun2socks-app",
    "",
    "Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open",
    "source project, or work from your team).",
    "",
    "Claude Code'll be able to read, edit, and execute files here.",
    "",
    "❯ 1. Yes, I trust this folder",
    "  2. No, exit",
    "",
    "Enter to confirm · Esc to cancel",
    "Security guide: https://docs.anthropic.com/security",
  ].join("\n");
  const qs = parseTerminalScreenPrompt(quickSafety, { isBlocked: true, provider: "claude" });
  expect(qs?.kind).toBe("trust");
  expect(qs?.options.map((o: any) => o.label)).toEqual(["Yes, I trust this folder", "No, exit"]);
  expect(buildTerminalPromptResponseActions(qs, { type: "option", optionIndex: 0 }))
    .toEqual([{ type: "keys", keys: ["enter"] }]);

  // Unnumbered cursor trust prompt where `> No, exit` is selected first and sibling is indented below
  const unnumberedTrust = [
    "Accessing workspace:",
    "/data00/codes/rocketmq",
    "Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open",
    "source project, or work from your team). If",
    "not, take a moment to review what's in this folder first.",
    "Claude Code'll be able to read, edit, and execute files here.",
    "Security guide",
    "> No, exit",
    "  Yes, I trust this folder",
    "Enter to confirm · Esc to cancel",
  ].join("\n");
  const ut = parseTerminalScreenPrompt(unnumberedTrust, { isBlocked: true, provider: "claude" });
  expect(ut?.kind).toBe("trust");
  expect(ut?.selectedIndex).toBe(0);
  expect(ut?.options.map((o: any) => o.label)).toEqual(["No, exit", "Yes, I trust this folder"]);
  expect(ut?.options[0].isDecline).toBe(true);
  expect(ut?.options[1].isApprove).toBe(true);
  expect(buildTerminalPromptResponseActions(ut, { type: "option", optionIndex: 1 }))
    .toEqual([{ type: "keys", keys: ["down", "enter"] }]);
  expect(buildTerminalPromptResponseActions(ut, { type: "option", optionIndex: 0 }))
    .toEqual([{ type: "keys", keys: ["enter"] }]);

  // Echoed /model command + `└` output must NOT be misparsed as an unnumbered cursor option menu
  const modelErrorScreen = [
    "> /model astergate/deepseek-flash",
    "  └ Kept model as gemini-4-neon",
    "",
    "> Once fixed, resend your message",
    "",
    ":: There's an issue with the selected model (gemini-4-neon). It may not exist or you may not have access to it.",
  ].join("\n");
  expect(parseTerminalScreenPrompt(modelErrorScreen, { isBlocked: true, provider: "claude" })).toBeNull();

  // lastMeaningfulTerminalLine skips bare shell prompts and borders
  expect(lastMeaningfulTerminalLine([
    "Claude Code didn't start because this folder isn't trusted.",
    "Run claude again and choose Yes, or run it in another folder.",
    "root@n37-127-089 /data00/codes/rocketmq (develop)",
    "#",
  ].join("\n"))).toBe("Run claude again and choose Yes, or run it in another folder.");

  const planScreen = [
    "Ready to code?",
    "❯ 1. Yes, clear context and bypass permissions (shift+tab)",
    "  2. Yes, bypass permissions",
    "  3. Yes, manually approve edits",
    "  4. Type here to tell Claude what to change",
  ].join("\n");
  const planPrompt = parseTerminalScreenPrompt(planScreen, { isBlocked: true, provider: "claude" });
  expect(planPrompt?.kind).toBe("plan-approval");
  expect(planPrompt?.requestKind).toBe("plan");
  expect(planPrompt?.options[3].isCustomInput).toBe(true);
});

test("parses generic CLI yes/no, press-enter, and password prompts", () => {
  const yn = parseTerminalScreenPrompt("Overwrite /tmp/out.txt? [y/N]", { isBlocked: false });
  expect(yn?.kind).toBe("confirm");
  expect(yn?.defaultYes).toBe(false);
  expect(buildTerminalPromptResponseActions(yn, { type: "confirm", accept: true }))
    .toEqual([{ type: "send", text: "y" }]);
  expect(buildTerminalPromptResponseActions(yn, { type: "option", optionIndex: 1 }))
    .toEqual([{ type: "send", text: "n" }]);

  const sshYn = parseTerminalScreenPrompt("Are you sure you want to continue connecting (yes/no/[fingerprint])?", { isBlocked: false });
  expect(sshYn?.kind).toBe("confirm");
  expect(buildTerminalPromptResponseActions(sshYn, { type: "confirm", accept: true }))
    .toEqual([{ type: "send", text: "yes" }]);

  const enter = parseTerminalScreenPrompt("Done checking.\nPress Enter to continue...", { isBlocked: false });
  expect(enter?.kind).toBe("press-enter");
  expect(buildTerminalPromptResponseActions(enter, { type: "option", optionIndex: 0 }))
    .toEqual([{ type: "keys", keys: ["enter"] }]);

  const pass = parseTerminalScreenPrompt("sudo: Password:", { isBlocked: false });
  expect(pass?.kind).toBe("input");
  expect(pass?.secret).toBe(true);
});

test("does not false-positive on ordinary numbered markdown lists when not blocked", () => {
  const normalOutput = [
    "Here is the summary of changes:",
    "1. Updated parser logic",
    "2. Added new unit tests",
    "3. Verified build passes",
  ].join("\n");
  expect(parseTerminalScreenPrompt(normalOutput, { isBlocked: false, provider: "claude" })).toBeNull();
});

test("merges transcript AskUserQuestion, ExitPlanMode, and pending Edit diff with live screen", () => {
  const state = createTranscriptState("claude");
  const ev = (uuid: string, type: string, content: any, extra: any = {}) =>
    JSON.stringify({ uuid, type, timestamp: "2026-12-07T00:00:00Z", ...extra, message: { role: type, model: "claude-opus-4-6", content } }) + "\n";

  // 1. AskUserQuestion (multi-question, single + multi-select)
  appendClaudeTranscriptLines(state, ev("a1", "assistant", [{
    type: "tool_use",
    id: "ask-1",
    name: "AskUserQuestion",
    input: {
      questions: [
        {
          header: "Library",
          question: "Which test runner should we use?",
          multiSelect: false,
          options: [
            { label: "Bun test", description: "Fast native runner" },
            { label: "Vitest", description: "Vite-compatible" },
          ],
        },
        {
          header: "Features",
          question: "Which checks to enable?",
          multiSelect: true,
          options: [
            { label: "Unit tests", description: "Fast isolated checks" },
            { label: "Integration", description: "Process boundary" },
            { label: "Render", description: "GPUI element tree" },
          ],
        },
      ],
    },
  }]));

  expect(state.pendingQuestion?.toolUseId).toBe("ask-1");
  expect(state.pendingQuestion?.questions).toHaveLength(2);
  const mergedQ = mergeTerminalPrompt(null, state, { status: "blocked" }, "");
  expect(mergedQ?.kind).toBe("question");
  expect(mergedQ?.questions).toHaveLength(2);

  const actions = buildTerminalPromptResponseActions(mergedQ, {
    type: "question-answers",
    answers: {
      Library: { selectedIndices: [1], customText: "" },
      Features: { selectedIndices: [0, 2], customText: "" },
    },
  });
  expect(actions).toEqual([
    { type: "keys", keys: ["2"] },
    { type: "keys", keys: ["space", "down", "down", "space", "enter"] },
    { type: "keys", keys: ["enter"] },
  ]);

  // Custom free-text answer on Q1
  const customActions = buildTerminalPromptResponseActions(mergedQ, {
    type: "question-answers",
    answers: {
      Library: { selectedIndices: [], customText: "Use node:test" },
      Features: { selectedIndices: [0], customText: "" },
    },
  });
  expect(customActions[0]).toEqual({ type: "keys", keys: ["down", "down", "enter"] });
  expect(customActions[1]).toEqual({ type: "send", text: "Use node:test" });

  // Tool result clears pendingQuestion
  appendClaudeTranscriptLines(state, ev("u1", "user", [{ type: "tool_result", tool_use_id: "ask-1", content: "answered" }]));
  expect(state.pendingQuestion).toBeNull();

  // 2. ExitPlanMode populates pendingPlan + proposedPlan on assistant turn
  const planMd = "# Migration Plan\n\n1. Refactor parser\n2. Add tests";
  appendClaudeTranscriptLines(state, ev("a2", "assistant", [{
    type: "tool_use",
    id: "plan-1",
    name: "ExitPlanMode",
    input: { plan: planMd },
  }]));
  expect(state.pendingPlan).toEqual({ toolUseId: "plan-1", title: "Migration Plan", markdown: planMd });
  expect(state.messages.at(-1).proposedPlan).toEqual({ title: "Migration Plan", markdown: planMd });

  const mergedPlan = mergeTerminalPrompt(null, state, { status: "blocked" }, "");
  expect(mergedPlan?.kind).toBe("plan-approval");
  expect(mergedPlan?.planMarkdown).toBe(planMd);

  // 3. Edit tool enriches approval with diff
  appendClaudeTranscriptLines(state, ev("u2", "user", [{ type: "tool_result", tool_use_id: "plan-1", content: "ok" }]));
  expect(state.pendingPlan).toBeNull();
  appendClaudeTranscriptLines(state, ev("a3", "assistant", [{
    type: "tool_use",
    id: "edit-1",
    name: "Edit",
    input: { file_path: "src/app.ts", old_string: "const a = 1;\nconst b = 2;", new_string: "const a = 1;\nconst b = 3;\nconst c = 4;" },
  }]));
  const editScreen = parseTerminalScreenPrompt("Edit file src/app.ts\nDo you want to proceed?\n❯ 1. Yes\n  2. No", { isBlocked: true });
  const mergedEdit = mergeTerminalPrompt(editScreen, state, { status: "blocked" }, "");
  expect(mergedEdit?.source).toBe("merged");
  expect(mergedEdit?.filePath).toBe("src/app.ts");
  expect(mergedEdit?.diff?.added).toBe(2);
  expect(mergedEdit?.diff?.removed).toBe(1);
});

test("blocked terminal without known prompt format falls back to raw-blocked interactive card", () => {
  const raw = "\x1b[33mCustom TUI wizard\x1b[0m\nSelect deployment target:\n[dev] [staging] [prod]";
  const merged = mergeTerminalPrompt(null, null, { status: "blocked" }, raw);
  expect(merged?.kind).toBe("raw-blocked");
  expect(merged?.screenExcerpt).toContain("Custom TUI wizard");
  expect(buildBlockedFallbackPrompt(raw).screenExcerpt).toContain("[staging]");
});

test("extracts terminal screen errors and classifies usage limits / missing env / auth", () => {
  const screen = "\x1b[31m✗ Missing environment variable: `DEEPSEEK_API_KEY`.\x1b[0m\n";
  const err = extractTerminalScreenError(screen);
  expect(err).toBe("Missing environment variable: `DEEPSEEK_API_KEY`.");
  expect(classifyProviderError(err)).toBe("missing_env");
  expect(classifyProviderError("429 Too Many Requests: usage limit reached")).toBe("usage_limit");
  expect(classifyProviderError("401 Unauthorized: OAuth token expired")).toBe("auth");
  expect(classifyProviderError("ECONNREFUSED 127.0.0.1")).toBe("network");
});

test("rowsToPlainText joins wrapped VT rows and preserves unwrapped line breaks", () => {
  const text = rowsToPlainText({
    total: 3,
    rows: [
      { cells: [{ text: "h", wide: false }, { text: "e", wide: false }, { text: "l", wide: false }], wrapped: true },
      { cells: [{ text: "l", wide: false }, { text: "o", wide: false }], wrapped: false },
      { cells: [{ text: "❯", wide: false }, { text: "", wide: false }, { text: "1", wide: false }], wrapped: false },
    ],
  });
  expect(text).toBe("hello\n❯ 1");
});

test("transcript extracts context usage, todos, compaction dividers, turn duration, and Codex patch diffs", () => {
  const claude = createTranscriptState("claude");
  appendClaudeTranscriptLines(claude, [
    JSON.stringify({
      uuid: "c1", type: "assistant", timestamp: "2026-12-07T00:00:00Z",
      message: {
        role: "assistant", model: "claude-opus-4-6",
        usage: { input_tokens: 12000, cache_read_input_tokens: 150000, cache_creation_input_tokens: 8000, output_tokens: 500 },
        content: [
          { type: "tool_use", id: "td1", name: "TodoWrite", input: { todos: [{ id: "1", content: "Build parser", status: "completed" }, { id: "2", content: "Write tests", status: "in_progress" }] } },
          { type: "text", text: "Done step 1.\n<proposed_plan>\n# Next\n- Step 2\n</proposed_plan>" },
        ],
      },
    }),
    JSON.stringify({ uuid: "c2", type: "system", subtype: "turn_duration", durationMs: 4200, timestamp: "2026-12-07T00:00:04Z" }),
    JSON.stringify({ uuid: "c3", type: "system", subtype: "compact_boundary", compactMetadata: { preTokens: 170000, trigger: "auto" }, timestamp: "2026-12-07T00:00:05Z" }),
  ].join("\n") + "\n");

  expect(claude.usage?.totalContextTokens).toBe(170000);
  const meter = computeContextMeter(claude.usage, "claude-opus-4-6");
  expect(meter?.percent).toBe(85);
  expect(meter?.level).toBe("warning");
  expect(formatTokenCount(170000)).toBe("170K");
  expect(claude.todos).toHaveLength(2);
  expect(claude.messages[0].durationMs).toBe(4200);
  expect(claude.messages[0].proposedPlan?.title).toBe("Next");
  expect(claude.messages[0].text).toBe("Done step 1.");
  expect(claude.messages[1]).toMatchObject({ role: "system", kind: "compaction", title: "Context compacted" });

  // Codex token_count + apply_patch diff + update_plan
  const codex = createTranscriptState("codex");
  appendCodexTranscriptLines(codex, [
    JSON.stringify({ type: "turn_context", payload: { model: "gpt-5.3-codex" } }),
    JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { model_context_window: 272000, last_token_usage: { input_tokens: 250000, output_tokens: 400 } } } }),
    JSON.stringify({ type: "response_item", payload: { type: "custom_tool_call", call_id: "p1", name: "apply_patch", input: "*** Update File: src/lib.rs\n-old\n+new1\n+new2\n" } }),
    JSON.stringify({ type: "response_item", payload: { type: "function_call", call_id: "pl1", name: "update_plan", arguments: JSON.stringify({ plan: [{ step: "Ship it", status: "in_progress" }] }) } }),
  ].join("\n") + "\n");

  const codexMeter = computeContextMeter(codex.usage, "gpt-5.3-codex");
  expect(codexMeter?.percent).toBe(92);
  expect(codexMeter?.level).toBe("error");
  expect(codex.todos).toEqual([{ id: "plan-0", content: "Ship it", status: "in_progress" }]);
  expect(codex.messages[0].work[0]).toMatchObject({ toolCategory: "file-change", filePath: "src/lib.rs", diff: { added: 2, removed: 1 } });
});

test("composer helpers: # trigger, prompt history recall, timeline search, proposed plan preview, diff summary", () => {
  // # trigger
  const trig = detectTrigger("check #ab12", 11);
  expect(trig).toEqual({ trigger: "#", query: "ab12", start: 6, end: 11 });
  expect(applyCompletion("check #ab12", trig!, "#ab12cd").text).toBe("check #ab12cd ");

  // Prompt history recall
  const hist = ["first prompt", "second prompt"];
  const s1 = buildPromptHistoryStep(hist, { index: -1, savedDraft: "" }, "up", "unsent draft");
  expect(s1).toEqual({ text: "second prompt", navState: { index: 1, savedDraft: "unsent draft" } });
  const s2 = buildPromptHistoryStep(hist, s1!.navState, "up", "second prompt");
  expect(s2).toEqual({ text: "first prompt", navState: { index: 0, savedDraft: "unsent draft" } });
  expect(buildPromptHistoryStep(hist, s2!.navState, "up", "first prompt")).toBeNull();
  const s3 = buildPromptHistoryStep(hist, s2!.navState, "down", "first prompt");
  expect(s3?.text).toBe("second prompt");
  const s4 = buildPromptHistoryStep(hist, s3!.navState, "down", "second prompt");
  expect(s4).toEqual({ text: "unsent draft", navState: { index: -1, savedDraft: "" } });

  // Find in thread
  const msgs = [
    { id: "m1", role: "user", text: "Fix login bug" },
    { id: "m2", role: "assistant", text: "Investigated", work: [{ title: "Grep", detail: "auth_token", output: "matched" }] },
    { id: "m3", role: "assistant", text: "See plan", proposedPlan: { title: "Auth Plan", markdown: "Rotate refresh token" } },
  ];
  expect(findTimelineMatches(msgs, "auth_token")).toEqual([{ messageIndex: 1, messageId: "m2", inWorkLog: true, inPlan: false }]);
  expect(findTimelineMatches(msgs, "refresh token")).toEqual([{ messageIndex: 2, messageId: "m3", inWorkLog: false, inPlan: true }]);

  // Plan preview & diff helpers
  const longPlan = "# Architecture\n" + Array.from({ length: 25 }, (_, i) => `- Item ${i + 1}`).join("\n");
  expect(proposedPlanTitle(longPlan)).toBe("Architecture");
  const preview = collapsedPlanPreview(longPlan, 5);
  expect(preview.canCollapse).toBe(true);
  expect(preview.preview.split("\n")).toHaveLength(6);
  expect(categorizeToolName("Bash")).toBe("command");
  expect(estimateContextLimit("claude-opus-4-6[1m]")).toBe(1_000_000);
  expect(computeDiffSummary("a\nb\nc", "a\nx\ny\nc")).toMatchObject({ added: 2, removed: 1 });
  expect(extractProposedPlan("hi <proposed_plan># P\nbody</proposed_plan>")).toEqual({ markdown: "# P\nbody", stripped: "hi" });
});

test("timeline minimap derives turn pairs, groups long threads, computes fisheye widths, and estimates current turn", () => {
  expect(TIMELINE_MINIMAP_MIN_ITEMS).toBe(2);
  expect(markdownToPlainSnippet("### **Hello** `[world]` [docs](https://example.com)\n```ts\nconst x = 1;\n```")).toBe(
    "Hello [world] docs const x = 1;"
  );

  const messages = [
    { id: "u1", role: "user", text: "谢谢" },
    { id: "a1", role: "assistant", text: "不客气！有其他需要随时说。" },
    { id: "u2", role: "user", text: "我去/data00/codes/t3code没看到" },
    { id: "s1", role: "system", kind: "compaction", title: "Context compacted" },
    { id: "a2", role: "assistant", text: "我来检查目录。" },
    { id: "u3", role: "user", text: "", attachments: [{ path: "/tmp/img.png" }] },
    { id: "a3", role: "assistant", text: "", error: "Provider error: timeout" },
  ];
  const items = deriveMinimapItems(messages);
  expect(items).toEqual([
    { id: "u1", turnIndex: 0, rowIndex: 0, userText: "谢谢", assistantText: "不客气！有其他需要随时说。" },
    { id: "u2", turnIndex: 1, rowIndex: 2, userText: "我去/data00/codes/t3code没看到", assistantText: "我来检查目录。" },
    { id: "u3", turnIndex: 2, rowIndex: 5, userText: "[1 attachment(s)]", assistantText: "Provider error: timeout" },
  ]);

  // Fisheye hover curve (exact t3code widths: 24, 16, 10, 8)
  expect(minimapBarWidth(3, 3)).toBe(24);
  expect(minimapBarWidth(2, 3)).toBe(16);
  expect(minimapBarWidth(4, 3)).toBe(16);
  expect(minimapBarWidth(1, 3)).toBe(10);
  expect(minimapBarWidth(0, 3)).toBe(8);
  expect(minimapBarWidth(1, null, true)).toBe(12);
  expect(minimapBarWidth(1, null, false)).toBe(8);

  // Grouping 60 turns onto maxMarks = 28
  const many = Array.from({ length: 60 }, (_, i) => ({
    id: `u-${i}`, turnIndex: i, rowIndex: i * 2, userText: `Turn ${i}`, assistantText: `Reply ${i}`,
  }));
  const marks = buildMinimapMarks(many, 28);
  expect(marks).toHaveLength(28);
  expect(marks[0].items[0].turnIndex).toBe(0);
  expect(marks.at(-1)!.primaryItem.turnIndex).toBe(59);

  // Current turn estimation: following vs pinned vs scrolled
  expect(estimateCurrentMinimapIndex(items, messages.length, { following: true })).toBe(2);
  expect(estimateCurrentMinimapIndex(items, messages.length, { following: false, pinnedIndex: 1 })).toBe(1);
  expect(estimateCurrentMinimapIndex(items, messages.length, { following: false, offsetY: 0, contentHeight: 1000, viewportHeight: 400 })).toBe(0);
  expect(estimateCurrentMinimapIndex(items, messages.length, { following: false, offsetY: 300, contentHeight: 1000, viewportHeight: 400 })).toBe(1);
  expect(estimateCurrentMinimapIndex(items, messages.length, { following: false, offsetY: 600, contentHeight: 1000, viewportHeight: 400 })).toBe(2);
  expect(estimateCurrentMinimapIndex(items, messages.length, { following: false, offsetY: 1000, contentHeight: 1000, viewportHeight: 400 })).toBe(2);
  expect(estimateCurrentMinimapIndex(items, messages.length, { following: false, offsetY: -10, contentHeight: 1000, viewportHeight: 400 })).toBe(0);

  // Vertical preview offset clamping
  expect(minimapPreviewOffsetPx(0, 5)).toBe(-16);
  expect(minimapPreviewOffsetPx(2, 5)).toBe(0);
  expect(minimapPreviewOffsetPx(4, 5)).toBe(16);
  expect(minimapPreviewOffsetPx(50, 51)).toBe(160);
});

test("voice dictation and Read Aloud (TTS) helpers build cross-platform commands and parse stream events", () => {
  expect(TTS_RATES).toEqual([1, 1.25, 1.5, 2]);
  expect(nextTtsRate(1)).toBe(1.25);
  expect(nextTtsRate(2)).toBe(1);

  expect(cleanTextForSpeech("### **Summary**\nSee [docs](https://a.test)\n```js\nfoo()\n```")).toBe(
    "Summary See docs code block."
  );

  const macTts = buildTtsInvocation("Hello **world**", "macos", 1.5);
  expect(macTts).toMatchObject({ command: "say", args: ["-r", "278", "Hello world"] });
  const linTts = buildTtsInvocation("Hello", "linux", 1);
  expect(linTts?.command).toBe("sh");
  expect(linTts?.stdin).toBe("Hello");
  const winTts = buildTtsInvocation("Hello", "windows", 1.5);
  expect(winTts?.command).toBe("powershell.exe");

  const macDict = buildDictationInvocation("/tmp/app", "macos");
  expect(macDict.command).toBe("sh");
  expect(macDict.stdin).toContain("SFSpeechRecognizer");

  expect(parseDictationEvent('{"kind":"ready"}')).toEqual({ kind: "ready" });
  expect(parseDictationEvent('{"kind":"level","rms":0.65}')).toEqual({ kind: "level", rms: 0.65 });
  expect(parseDictationEvent('{"kind":"partial","text":"hello world"}')).toEqual({ kind: "partial", text: "hello world" });
  expect(parseDictationEvent('{"kind":"final","text":"done."}')).toEqual({ kind: "final", text: "done." });
  expect(parseDictationEvent('{"kind":"error","message":"denied"}')).toEqual({ kind: "error", message: "denied" });
  expect(parseDictationEvent("not json")).toBeNull();

  expect(appendTranscriptToDraft("", "hello")).toBe("hello");
  expect(appendTranscriptToDraft("check", "this file")).toBe("check this file");
  expect(appendTranscriptToDraft("check ", "this")).toBe("check this");
  expect(formatVoiceElapsed(65_000)).toBe("1:05");
});

test("markdown artifact extractors parse Mermaid flowcharts/sequences, GFM tables (CSV/SVG), and HTML blocks", () => {
  const md = [
    "Here is the architecture:",
    "```mermaid",
    "flowchart LR",
    "  A[Client] -->|RPC| B{Router}",
    "  B -->|ok| C((Worker))",
    "```",
    "",
    "| Service | Latency | Status |",
    "| --- | ---: | :---: |",
    "| API | 12ms | OK |",
    "| \"Worker, 1\" | 45ms | Busy |",
    "",
    "```html",
    "<div class=\"card\"><h2>Demo Widget</h2><p>Interactive preview</p></div>",
    "```",
  ].join("\n");

  const extracted = extractMarkdownArtifacts(md);
  expect(extracted.mermaid).toHaveLength(1);
  expect(extracted.mermaid[0].diagramType).toBe("Flowchart");
  expect(extracted.mermaid[0].nodes.map((n: any) => n.label)).toEqual(["Client", "Router", "Worker"]);
  expect(extracted.mermaid[0].edges).toHaveLength(2);
  expect(extracted.mermaid[0].edges[0]).toMatchObject({ fromLabel: "Client", toLabel: "Router", label: "RPC" });

  const seq = parseMermaidDiagram("sequenceDiagram\n  participant U as User\n  U->>API: POST /chat\n  API-->>U: 200 OK");
  expect(seq.diagramType).toBe("Sequence");
  expect(seq.edges).toHaveLength(2);
  expect(seq.edges[0]).toMatchObject({ fromLabel: "User", toLabel: "API", label: "POST /chat" });

  expect(extracted.tables).toHaveLength(1);
  expect(parseMarkdownTables(md)[0].alignments).toEqual(["left", "right", "center"]);
  expect(tableToCsv(extracted.tables[0])).toBe('Service,Latency,Status\nAPI,12ms,OK\n"""Worker, 1""",45ms,Busy');
  const svg = tableToSvg(extracted.tables[0]);
  expect(svg).toContain("<svg ");
  expect(svg).toContain("Service");
  expect(svg).toContain("12ms");

  expect(extracted.html).toHaveLength(1);
  expect(extracted.html[0].title).toBe("Demo Widget");
});

test("context meter handles context-1m api-request betas, inclusive gateway input_tokens, and CLAUDE_CODE_MAX_CONTEXT_TOKENS", () => {
  // 1. DeepSeek-V4.1-Flash with context-1m beta and inclusive input_tokens (no double-counting!)
  const ds = createTranscriptState("claude");
  appendClaudeTranscriptLines(ds, [
    JSON.stringify({ type: "api-request", params: { model: "traex/DeepSeek-V4.1-Flash", betas: ["claude-code-20250219", "context-1m-2025-08-07"] } }),
    JSON.stringify({ uuid: "d1", type: "assistant", message: { role: "assistant", model: "DeepSeek-V4.1-Flash", usage: { input_tokens: 20597, cache_read_input_tokens: 10240, cache_creation_input_tokens: 0, output_tokens: 624 }, content: [{ type: "text", text: "step 1" }] } }),
    JSON.stringify({ uuid: "d2", type: "assistant", message: { role: "assistant", model: "DeepSeek-V4.1-Flash", usage: { input_tokens: 24863, cache_read_input_tokens: 20480, cache_creation_input_tokens: 0, output_tokens: 631 }, content: [{ type: "text", text: "step 2" }] } }),
    JSON.stringify({ uuid: "d3", type: "assistant", message: { role: "assistant", model: "DeepSeek-V4.1-Flash", usage: { input_tokens: 193225, cache_read_input_tokens: 191872, cache_creation_input_tokens: 0, output_tokens: 19513 }, content: [{ type: "text", text: "step 3" }] } }),
  ].join("\n") + "\n");

  expect(ds.contextWindow).toBe(1_000_000);
  expect(ds.usage?.totalContextTokens).toBe(193225);
  const dsMeter = computeContextMeter(ds.usage, "DeepSeek-V4.1-Flash");
  expect(dsMeter?.label).toBe("193K / 1M");
  expect(dsMeter?.percent).toBe(19);
  expect(dsMeter?.level).toBe("normal");

  // 2. Exclusive input_tokens (Gemini / Anthropic native) + CLAUDE_CODE_MAX_CONTEXT_TOKENS from settings.json
  const settingsRaw = JSON.stringify({
    model: "cjadk/gemini-4-neon",
    env: {
      ANTHROPIC_DEFAULT_OPUS_MODEL: "traex/DeepSeek-V4.1-Flash[1m]",
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: "936000",
    },
  });
  const parsedCfg = parseClaudeSettings(settingsRaw);
  expect(parsedCfg.maxContextTokens).toBe(936_000);
  const catalog = buildCatalog({ claudeSettingsRaw: settingsRaw });
  const matched = findModelInfo(catalog, "claude", "DeepSeek-V4.1-Flash", { matchBackendId: true });
  expect(matched?.model?.contextWindow).toBe(1_000_000);

  const gem = createTranscriptState("claude");
  appendClaudeTranscriptLines(gem, [
    JSON.stringify({ uuid: "g1", type: "assistant", message: { role: "assistant", model: "gemini-4-neon", usage: { input_tokens: 16046, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1005 }, content: [{ type: "text", text: "hi" }] } }),
    JSON.stringify({ uuid: "g2", type: "assistant", message: { role: "assistant", model: "gemini-4-neon", usage: { input_tokens: 2813, cache_read_input_tokens: 500176, cache_creation_input_tokens: 0, output_tokens: 2400 }, content: [{ type: "text", text: "done" }] } }),
  ].join("\n") + "\n");
  expect(gem.usage?.totalContextTokens).toBe(502989);
  const gemMeter = computeContextMeter(gem.usage, "cjadk/gemini-4-neon", {
    configuredMaxContext: catalog.providers[0].maxContextTokens,
  });
  expect(gemMeter?.label).toBe("503K / 936K");
  expect(gemMeter?.percent).toBe(54);

  // 3. Safety floor: unknown model with >200K used never clamps to 128K/200K 100%
  const unknownMeter = computeContextMeter({ totalContextTokens: 385_000 }, "custom-unknown-model");
  expect(unknownMeter?.max).toBe(1_000_000);
  expect(unknownMeter?.label).toBe("385K / 1M");
  expect(unknownMeter?.percent).toBe(39);
});

test("does not treat queued chat messages or recap text as an approval menu", () => {
  const screen = [
    "use the new build. (turn off recaps in /config)",
    "",
    "* Brewed for 47s · done 9:06 PM",
    "",
    "* recap: Goal: bring VS Code Source Control/Repositories and GitLens Commits/Changes into hcapp's changes mod; Sol accepted the limited local-Git scope and the app is installed.",
    "",
    "1 [Attached image: /Users/bytedance/.config/herdr-app/data/attachments/paste-1797427538008798000.png]",
    "2 按照这个UI一比一还原，现在没有分割，每个区域看的很不直观，而且提交的BOX切换repo时会忽上忽下",
  ].join("\n");
  expect(parseTerminalScreenPrompt(screen, { isBlocked: true, provider: "claude" })).toBeNull();
});

test("stale transcript pending prompts require a live blocked screen", () => {
  const state = {
    provider: "claude",
    pendingPlan: { toolUseId: "plan-1", title: "Proposed plan", markdown: "# plan" },
    pendingQuestion: { toolUseId: "q-1", questions: [{ question: "Which?", options: [{ label: "A" }] }] },
  };
  expect(mergeTerminalPrompt(null, state, { status: "idle" }, "")).toBeNull();
});

test("does not false-positive on normal Claude Code working or idle TUI screens", () => {
  // Exact regression: active Claude Code turn with echoed `❯ <user prompt>`, indented
  // `Thought for 6s...`, hook notices, tool call, composer box, and `▸▸ ... (shift+tab to cycle) · esc to interrupt`.
  const workingClaudeScreen = [
    "  ▐▛███▜▌   Claude Code v2.1.337",
    " ▝▜█████▛▘  cjadk/gemini 4 neon · API Usage Billing",
    "   ▘▘ ▝▝    ~/codes/hcapp",
    "",
    "❯ 右侧的Files点击文件后和Changes一样，在中间展开，而不是在file的右侧边栏打开",
    "",
    "  Thought for 6s, listed 1 directory",
    "",
    ':: persona: its classic.PreToolUse hook was skipped. "cc-plugin-sec-default" runs first and sent the event on past it.',
    "",
    ':: persona: its classic.PostToolUse hook was skipped. "cc-plugin-sec-default" runs first and sent the event on past it.',
    "",
    "• Reading defaults/layouts/win98.json",
    "  └ defaults/layouts/win98.json",
    "",
    "+ Actualizing... (running PostToolUse hook · 1m 30s · ↓ 4.2k tokens)",
    "  └ Tip: Use /btw to ask a side question without interrupting Claude",
    "",
    "────────────────────────────────────────────",
    "❯ ",
    "────────────────────────────────────────────",
    "▸▸ bypass permissions on (shift+tab to cycle) · esc to interrupt · ← 1 agent",
  ].join("\n");
  expect(parseTerminalScreenPrompt(workingClaudeScreen, { isBlocked: false, provider: "claude" })).toBeNull();
  expect(parseTerminalScreenPrompt(workingClaudeScreen, { isBlocked: true, provider: "claude" })).toBeNull();

  // Idle Claude Code composer with a question + numbered list in the conversation above it
  const idleWithListScreen = [
    "Would you like me to proceed?",
    "1. Yes, update the layout",
    "2. No, keep the sidebar",
    "",
    "────────────────────────────────────────────",
    "❯ ",
    "────────────────────────────────────────────",
    "▸▸ bypass permissions on (shift+tab to cycle)",
  ].join("\n");
  expect(parseTerminalScreenPrompt(idleWithListScreen, { isBlocked: false, provider: "claude" })).toBeNull();

  // Idle Claude Code composer with multi-line draft text inside dividers
  const idleWithDraftScreen = [
    "❯ Previous user prompt",
    "  Thought for 4s",
    "────────────────────────────────────────────",
    "❯ first line of draft",
    "  second line of draft",
    "────────────────────────────────────────────",
    "▸▸ bypass permissions on (shift+tab to cycle)",
  ].join("\n");
  expect(parseTerminalScreenPrompt(idleWithDraftScreen, { isBlocked: false, provider: "claude" })).toBeNull();

  // Partial capture right after sending a prompt (no composer rendered yet)
  const midTurnPartialScreen = [
    "  ▐▛███▜▌   Claude Code v2.1.337",
    "   ▘▘ ▝▝    ~/codes/hcapp",
    "",
    "❯ 右侧的Files点击文件后和Changes一样，在中间展开，而不是在file的右侧边栏打开",
    "",
    "  Thought for 6s, listed 1 directory",
  ].join("\n");
  expect(parseTerminalScreenPrompt(midTurnPartialScreen, { isBlocked: false, provider: "claude" })).toBeNull();

  // Even without a blank line, an echoed user message + indented non-menu line without a question/footer is not a menu
  const noBlankLineEcho = [
    "~/codes/hcapp",
    "❯ Inspect the files panel",
    "  Checking layout files now",
  ].join("\n");
  expect(parseTerminalScreenPrompt(noBlankLineEcho, { isBlocked: false, provider: "claude" })).toBeNull();
});

test("parses Claude Code away_summary recap into system recap message and hides /config hint", () => {
  const claude = createTranscriptState("claude");
  appendClaudeTranscriptLines(claude, [
    JSON.stringify({
      uuid: "u1",
      type: "user",
      timestamp: "2026-12-25T08:40:00Z",
      message: { role: "user", content: "Fix the false-positive prompt" },
    }),
    JSON.stringify({
      uuid: "a1",
      type: "assistant",
      timestamp: "2026-12-25T08:41:00Z",
      message: { role: "assistant", model: "claude-opus-4-6", content: [{ type: "text", text: "Fixed and installed." }] },
    }),
    JSON.stringify({
      uuid: "r1",
      type: "system",
      subtype: "away_summary",
      timestamp: "2026-12-25T08:44:39Z",
      content: "已修复 Chat 模式误显示 Choose an option 卡片的问题，测试已全部通过并重新安装了 /Applications/Herdr.app。 (turn off recaps in /config)",
    }),
  ].join("\n") + "\n");

  expect(claude.messages).toHaveLength(3);
  expect(claude.messages[2]).toMatchObject({
    id: "r1",
    role: "system",
    kind: "recap",
    title: "Recap",
    text: "已修复 Chat 模式误显示 Choose an option 卡片的问题，测试已全部通过并重新安装了 /Applications/Herdr.app。",
  });
  expect(claude.messages[2].text).not.toContain("/config");
  expect(findTimelineMatches(claude.messages, "Choose an option")).toEqual([
    { messageIndex: 2, messageId: "r1", inWorkLog: false, inPlan: false },
  ]);
  expect(deriveMinimapItems(claude.messages)).toHaveLength(1);
  expect(SESSION_POLL_SCRIPT).toContain('"away_summary"');
  expect(SESSION_PAGE_SCRIPT).toContain('"away_summary"');
});

test("detects and clears a prompt restored into Claude's TUI composer after stop", () => {
  const claudeBox = (composer: string[]) => [
    "⏺ The answer is in the previous turn.",
    "",
    "∷ Interrupted · What should Claude do instead?",
    "",
    "────────────────────────────────────────────────────────",
    ...composer,
    "────────────────────────────────────────────────────────",
    "  ⏵⏵ bypass permissions on (shift+tab to cycle)",
  ].join("\n");

  // Restored single-line draft (the interrupted prompt) is detected.
  const single = claudeBox(["❯ - addr: \"10.13.140.5:8000\""]);
  expect(terminalComposerDraft(single)).toBe('- addr: "10.13.140.5:8000"');
  expect(buildComposerDraftClearKeys(single)).toEqual(["esc", "esc"]);

  // Restored multi-line draft keeps all lines.
  const multi = claudeBox([
    "❯ - addr: \"10.13.140.5:8000\"",
    "  enable: false",
    "  enable改成false后，存量连接会关闭吗",
  ]);
  expect(terminalComposerDraft(multi)).toBe('- addr: "10.13.140.5:8000"\nenable: false\nenable改成false后，存量连接会关闭吗');
  expect(buildComposerDraftClearKeys(multi)).toEqual(["esc", "esc"]);

  // Collapsed paste stand-in for a long restored prompt.
  const pasted = claudeBox(["❯ [Pasted text #2 +28 lines]"]);
  expect(terminalComposerDraft(pasted)).toBe("[Pasted text #2 +28 lines]");
  expect(buildComposerDraftClearKeys(pasted)).toEqual(["esc", "esc"]);

  // Empty composer: never send esc esc (it opens Claude's rewind menu).
  const empty = claudeBox(["❯ "]);
  expect(terminalComposerDraft(empty)).toBe("");
  expect(buildComposerDraftClearKeys(empty)).toBeNull();

  // Transcript echo above the composer is ignored.
  expect(terminalComposerDraft(claudeBox(["❯ ", ""]).replace("⏺ The answer is in the previous turn.", "❯ earlier prompt"))).toBe("");

  // Codex placeholder and queued-message hint are not drafts.
  const codex = [
    "› Ask Codex to do anything",
    "",
    "  DeepSeek-Flash high · /tmp/proj",
    "  ← for agents · ? for shortcuts",
  ].join("\n");
  expect(terminalComposerDraft(codex)).toBe("");
  expect(terminalComposerDraft(claudeBox(["❯ Press up to edit queued messages"]))).toBe("");

  // Only the stopped prompt (or its pasted stand-in) is cleared, not text the
  // person typed directly in the terminal TUI.
  const stopped = '- addr: "10.13.140.5:8000"\nenable: false\nenable改成false后，存量连接会关闭吗';
  expect(isStoppedPromptDraft('- addr: "10.13.140.5:8000"\nenable: false\nenable改成false后，存量连接会关闭吗', [stopped])).toBe(true);
  expect(isStoppedPromptDraft("[Pasted text #2 +28 lines]", [stopped])).toBe(true);
  expect(isStoppedPromptDraft("好的", [stopped])).toBe(false);
  expect(isStoppedPromptDraft(stopped, [])).toBe(false);
  // Attachment lines stripped from the transcript copy still match the composer.
  expect(isStoppedPromptDraft("[Attached file: /tmp/a.txt]\nfix the bug", ["fix the bug"])).toBe(true);
});
