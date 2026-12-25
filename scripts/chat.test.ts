import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

const providersSrc = (await readFile(new URL("../defaults/mods/chat/providers.js", import.meta.url), "utf8"))
  .replace(/^export /gm, "");
const providers = new Function(`${providersSrc}\nreturn { createTurnState, applyStreamLine, applyCodexAppServerNotification, computeDiffSummary, estimateContextLimit, usageContextTokens, extractClaudeModelContextWindow };`)() as any;

const commandsSrc = (await readFile(new URL("../defaults/mods/chat/commands.js", import.meta.url), "utf8"))
  .replace(/^import .*;\n/gm, "")
  .replace(/^export /gm, "");
const commands = new Function("estimateContextLimit", `${commandsSrc}\nreturn { computeContextMeter, formatTokenCount };`)(providers.estimateContextLimit) as any;

const sessionSrc = (await readFile(new URL("../defaults/mods/chat/session.js", import.meta.url), "utf8"))
  .replace(/^import .*;\n/gm, "")
  .replace(/^export /gm, "");

function loadSession(fs = new Map<string, string>()) {
  const calls: any[] = [];
  const exec = async (cmd: string, args: string[]) => {
    calls.push([cmd, args]);
    if (cmd === "git" && args[0] === "rev-parse") return { code: 0, stdout: "/repo\n", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const readTextFile = async (path: string) => fs.get(path) ?? null;
  const writeTextFile = async (path: string, text: string, expected: string | null) => {
    if ((fs.get(path) ?? null) !== expected) throw new Error("stale");
    fs.set(path, text);
    return null;
  };
  const api = new Function(
    "exec", "readTextFile", "writeTextFile", "FIFO_WRITE_SCRIPT", "encodeFifoCommand", "computeDiffSummary",
    `${sessionSrc}\nreturn { buildPromptFromBridge, buildTrustPrompt, isFolderTrusted, recordFolderTrusted, promptDecision, normalizeTrustPath, questionAnswerText, answersForPrompt };`,
  )(exec, readTextFile, writeTextFile, "", (x: unknown) => JSON.stringify(x), providers.computeDiffSummary);
  return { ...api, calls, fs };
}

test("buildPromptFromBridge maps approvals, questions, and plans to prompt cards", () => {
  const s = loadSession();
  const approval = s.buildPromptFromBridge({
    id: "p-1",
    prompt: { kind: "approval", requestId: "1", requestKind: "command", toolName: "Bash", detail: "echo hi", input: { command: "echo hi" }, suggestions: [] },
  });
  expect(approval.kind).toBe("approval");
  expect(approval.requestKind).toBe("command");
  expect(approval.options.map((o: any) => o.decision)).toEqual(["accept", "acceptForSession", "decline"]);
  expect(s.promptDecision(approval, 1)).toBe("acceptForSession");

  const question = s.buildPromptFromBridge({
    id: "p-2",
    prompt: { kind: "question", questions: [{ id: "q", header: "H", question: "Which?", options: [{ label: "A", description: "" }], multiSelect: false }] },
  });
  expect(question.kind).toBe("question");
  expect(question.questions).toHaveLength(1);

  const plan = s.buildPromptFromBridge({ id: "p-3", prompt: { kind: "plan", plan: "# Plan\n- step" } });
  expect(plan.kind).toBe("plan-approval");
  expect(plan.detail).toContain("# Plan");
  expect(plan.options.map((o: any) => o.decision)).toEqual(["accept", "decline"]);
});

test("buildTrustPrompt asks in chat with trust and cancel choices", () => {
  const s = loadSession();
  const prompt = s.buildTrustPrompt({ id: "t1", provider: "claude", path: "/repo", cwd: "/repo" });
  expect(prompt.kind).toBe("trust");
  expect(prompt.options.map((o: any) => o.decision)).toEqual(["trust", "cancel"]);
  expect(prompt.detail).toContain("/repo");
});

test("Claude trust is read and recorded in ~/.claude.json", async () => {
  const fs = new Map<string, string>([["/home/.claude.json", JSON.stringify({ projects: { "/other": { hasTrustDialogAccepted: true } } })]]);
  const s = loadSession(fs);
  const before = await s.isFolderTrusted({ provider: "claude", cwd: "/repo", homeDir: "/home" });
  expect(before).toMatchObject({ trusted: false, path: "/repo" });
  const rec = await s.recordFolderTrusted({ provider: "claude", cwd: "/repo", homeDir: "/home" });
  expect(rec.ok).toBe(true);
  const after = await s.isFolderTrusted({ provider: "claude", cwd: "/repo", homeDir: "/home" });
  expect(after.trusted).toBe(true);
  const data = JSON.parse(fs.get("/home/.claude.json")!);
  expect(data.projects["/repo"].hasTrustDialogAccepted).toBe(true);
  expect(data.projects["/other"].hasTrustDialogAccepted).toBe(true);
});

test("Codex trust is read and recorded in config.toml", async () => {
  const fs = new Map<string, string>([["/home/.codex/config.toml", 'model = "gpt-5"\n']]);
  const s = loadSession(fs);
  expect((await s.isFolderTrusted({ provider: "codex", cwd: "/repo", homeDir: "/home" })).trusted).toBe(false);
  const rec = await s.recordFolderTrusted({ provider: "codex", cwd: "/repo", homeDir: "/home" });
  expect(rec.ok).toBe(true);
  expect(fs.get("/home/.codex/config.toml")).toContain('[projects."/repo"]\ntrust_level = "trusted"');
  expect((await s.isFolderTrusted({ provider: "codex", cwd: "/repo", homeDir: "/home" })).trusted).toBe(true);
});

test("Codex app-server notifications build the same turn state as exec --json", () => {
  const state = providers.createTurnState();
  providers.applyCodexAppServerNotification(state, "item/agentMessage/delta", { itemId: "m1", delta: "Hello " });
  providers.applyCodexAppServerNotification(state, "item/agentMessage/delta", { itemId: "m1", delta: "world" });
  expect(state.text).toBe("Hello world");
  providers.applyCodexAppServerNotification(state, "item/started", {
    item: { id: "c1", type: "commandExecution", command: "echo hi", status: "inProgress" },
  });
  providers.applyCodexAppServerNotification(state, "item/completed", {
    item: { id: "c1", type: "commandExecution", command: "echo hi", status: "completed", exitCode: 0, aggregatedOutput: "hi\n" },
  });
  const tool = state.work.find((w: any) => w.id === "c1");
  expect(tool).toMatchObject({ toolCategory: "command", status: "done", output: "hi\n" });
  providers.applyCodexAppServerNotification(state, "turn/plan/updated", {
    plan: [{ step: "Read", status: "completed" }, { step: "Write", status: "inProgress" }],
  });
  expect(state.todos).toEqual([
    { id: "step-1", content: "Read", status: "completed" },
    { id: "step-2", content: "Write", status: "in_progress" },
  ]);
  providers.applyCodexAppServerNotification(state, "thread/tokenUsage/updated", {
    tokenUsage: { last: { inputTokens: 10, cachedInputTokens: 5, outputTokens: 3, totalTokens: 18 }, modelContextWindow: 200000 },
  });
  expect(state.usage).toMatchObject({ totalContextTokens: 15, maxContextTokens: 200000 });
  providers.applyCodexAppServerNotification(state, "item/completed", {
    item: { id: "p1", type: "plan", text: "# Plan\nDo it" },
  });
  expect(state.proposedPlan.markdown).toContain("# Plan");
});

test("chat mod files avoid browser-only globals missing from QuickJS", async () => {
  for (const file of ["bridge.js", "session.js", "main.js", "providers.js", "storage.js", "commands.js", "minimap.js", "scroll.js", "voice.js", "artifacts.js"]) {
    const src = await readFile(new URL(`../defaults/mods/chat/${file}`, import.meta.url), "utf8");
    expect(src, file).not.toMatch(/\bTextEncoder\b|\bTextDecoder\b|\bbtoa\b|\batob\b|\bstructuredClone\b/);
  }
});

test("Claude context window uses per-request usage + modelUsage.contextWindow instead of cumulative result.usage", () => {
  const state = providers.createTurnState();
  providers.applyStreamLine("claude", state, JSON.stringify({
    type: "system", subtype: "init", session_id: "s1", model: "cjadk/deepseek-v4.1-flash-1214",
  }));
  // Streaming message_start gives immediate context occupancy.
  providers.applyStreamLine("claude", state, JSON.stringify({
    type: "stream_event",
    parent_tool_use_id: null,
    event: {
      type: "message_start",
      message: {
        id: "m1", model: "deepseek-v4-1-flash-1214-261214",
        usage: { input_tokens: 106, cache_read_input_tokens: 425216, cache_creation_input_tokens: 0, output_tokens: 1 },
      },
    },
  }));
  expect(providers.usageContextTokens(state.usage)).toBe(425322);

  // Subagent messages must NOT corrupt main context usage, model, or assistant text.
  providers.applyStreamLine("claude", state, JSON.stringify({
    type: "assistant",
    parent_tool_use_id: "toolu_subagent_1",
    message: {
      id: "m_sub", model: "claude-haiku-4-5",
      content: [{ type: "text", text: "Subagent internal text" }],
      usage: { input_tokens: 4000, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0, output_tokens: 50 },
    },
  }));
  expect(providers.usageContextTokens(state.usage)).toBe(425322);
  expect(state.text).toBe("");

  // Synthetic error / zero usage must NOT wipe valid context usage.
  providers.applyStreamLine("claude", state, JSON.stringify({
    type: "assistant",
    parent_tool_use_id: null,
    message: {
      id: "m_syn", model: "<synthetic>",
      content: [],
      usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 },
    },
  }));
  expect(providers.usageContextTokens(state.usage)).toBe(425322);

  // Multi-step result.usage is cumulative (36.8M); state.usage MUST keep the 425K per-request occupancy
  // while taking modelUsage's authoritative contextWindow (936K).
  providers.applyStreamLine("claude", state, JSON.stringify({
    type: "result",
    subtype: "success",
    num_turns: 45,
    usage: { input_tokens: 143285, cache_read_input_tokens: 36860288, cache_creation_input_tokens: 0, output_tokens: 125918 },
    modelUsage: {
      "cjadk/deepseek-v4.1-flash-1214": {
        inputTokens: 143285, cacheReadInputTokens: 36860288, contextWindow: 936000,
      },
    },
    result: "All done.",
  }));
  expect(providers.usageContextTokens(state.usage)).toBe(425322);
  expect(state.usage.maxContextTokens).toBe(936000);
  expect(state.usage.explicitMaxContextTokens).toBe(936000);

  const meter = commands.computeContextMeter(state.usage, "cjadk/deepseek-v4.1-flash-1214", { configuredMaxContext: 200000 });
  expect(meter).toMatchObject({ used: 425322, max: 936000, percent: 45, label: "425K / 936K" });
});

test("computeContextMeter prioritizes provider-reported contextWindow over global env maxContextTokens", () => {
  // E.g. model is actually 200K while ~/.claude/settings.json sets CLAUDE_CODE_MAX_CONTEXT_TOKENS=936000.
  const meter = commands.computeContextMeter(
    { input_tokens: 50000, cache_read_input_tokens: 50000, maxContextTokens: 200000 },
    "claude-sonnet-4-6",
    { configuredMaxContext: 936000 },
  );
  expect(meter).toMatchObject({ used: 100000, max: 200000, percent: 50, label: "100K / 200K" });
});

test("Claude streaming separates text before and after a tool call with a paragraph break", () => {
  const state = providers.createTurnState();
  providers.applyStreamLine("claude", state, JSON.stringify({
    type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Let me check." } },
  }));
  providers.applyStreamLine("claude", state, JSON.stringify({
    type: "stream_event", event: { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t1", name: "Read", input: { file_path: "a.js" } } },
  }));
  providers.applyStreamLine("claude", state, JSON.stringify({
    type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Found it!" } },
  }));
  expect(state.text).toBe("Let me check.\n\nFound it!");
});
