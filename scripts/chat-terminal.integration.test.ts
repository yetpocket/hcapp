import { expect, test } from "bun:test";
import { mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildInteractiveLaunchCommand, createTranscriptState, appendClaudeTranscriptLines, appendCodexTranscriptLines } from "../defaults/mods/chat/terminal-sync.js";

// Real shell/process boundary with fake agents: no provider credentials, network,
// user's transcript files, or core service are used.
for (const provider of ["claude", "codex"]) test.skipIf(process.platform === "win32")(`${provider} interactive launch preserves literal prompt and attachment paths through a shell`, async () => {
  const dir = await mkdtemp(join(tmpdir(), "hcapp-chat-launch-"));
  try {
    const argsFile = join(dir, "argv.json");
    const marker = join(dir, "must-not-exist");
    const fake = join(dir, provider);
    await writeFile(fake, '#!/usr/bin/env python3\nimport json, os, sys\nwith open(os.environ["TEST_AGENT_ARGV"], "w") as f:\n json.dump(sys.argv[1:], f)\n', { mode: 0o755 });
    const prompt = `literal 'quotes' 中文\n$(touch ${marker}); \"double\"`;
    const file = join(dir, "image 'quote'.png");
    const command = buildInteractiveLaunchCommand({ provider, model: "custom/model", effort: "high", permissionMode: "plan", prompt, attachments: [file] });
    const p = Bun.spawn(["sh", "-c", command], { env: { HOME: dir, PATH: `${dir}:/usr/bin:/bin`, TEST_AGENT_ARGV: argsFile }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const stderr = await new Response(p.stderr).text();
    expect(await p.exited, stderr).toBe(0);
    const args: string[] = JSON.parse(await readFile(argsFile, "utf8"));
    expect(args).toContain("custom/model");
    expect(args.at(-1)).toContain(prompt);
    expect(args.join("\n")).toContain(file);
    expect(await Bun.file(marker).exists()).toBe(false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Claude transcript tool use and completion remain one assistant turn after incremental reads", () => {
  const state = createTranscriptState("claude");
  const event = (uuid: string, type: string, content: any) => JSON.stringify({ uuid, type, timestamp: "2026-12-05T00:00:00Z", message: { role: type, model: "custom/model", content } }) + "\n";
  const user = event("u1", "user", "check the project");
  const tool = event("a1", "assistant", [{ type: "tool_use", id: "call1", name: "Bash", input: { command: "git status" } }]);
  const result = event("u2", "user", [{ type: "tool_result", tool_use_id: "call1", content: "clean", is_error: false }]);
  const answer = event("a2", "assistant", [{ type: "text", text: "Working tree is clean." }]);
  for (const chunk of [user, tool, result, answer]) appendClaudeTranscriptLines(state, chunk);
  expect(state.messages).toHaveLength(2);
  expect(state.messages[1]).toMatchObject({ role: "assistant", text: "Working tree is clean.", work: [{ id: "call1", status: "done", output: "clean" }] });
  appendClaudeTranscriptLines(state, tool + answer); // Replayed UUIDs must not duplicate the turn.
  expect(state.messages).toHaveLength(2);
  expect(state.messages[1].work).toHaveLength(1);
});

test("Codex rollout produces current model, user message and completed tool output", () => {
  const state = createTranscriptState("codex");
  const events = [
    { type: "turn_context", payload: { model: "model-one" } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Run tests" }] } },
    { type: "response_item", payload: { type: "function_call", call_id: "call1", name: "exec_command", arguments: '{"command":"test"}' } },
    { type: "response_item", payload: { type: "function_call_output", call_id: "call1", output: "all passed" } },
    { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Tests passed." }] } },
  ];
  for (const event of events) appendCodexTranscriptLines(state, JSON.stringify(event) + "\n");
  expect(state.messages).toHaveLength(2);
  expect(state.messages[1]).toMatchObject({ role: "assistant", model: "model-one", text: "Tests passed.", work: [{ id: "call1", status: "done", output: "all passed" }] });
  appendCodexTranscriptLines(state, JSON.stringify({ type: "turn_context", payload: { model: "model-two" } }) + "\n");
  expect(state.model).toBe("model-two");
  expect(state.messages[1].model).toBe("model-one");
});
