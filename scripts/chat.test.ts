import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

const providersSrc = (await readFile(new URL("../defaults/mods/chat/providers.js", import.meta.url), "utf8"))
  .replace(/^export /gm, "");
const providers = new Function(
  `${providersSrc}\nreturn { isImagePath, categorizeToolName, computeDiffSummary, extractProposedPlan, estimateContextLimit, cleanProviderError, claudeRetryInfo, formatRetryStatus, createTurnState, applyStreamLine, applyCodexAppServerNotification, usageContextTokens, extractClaudeModelContextWindow };`,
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
  `${syncSrc}\nreturn { createTranscriptState, appendClaudeTranscriptLines, appendCodexTranscriptLines, buildInteractiveLaunchCommand };`,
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
