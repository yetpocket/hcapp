import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../defaults/mods/sheet-side/external-agents.js", import.meta.url), "utf8");

function loadModule() {
  const ran: [string, any][] = [];
  const sharedMap = new Map<string, any>();
  const stub = {
    div() {}, image() {}, svg() {}, h_flex() {}, v_flex() {},
    closeOverlay() {}, exec: async () => ({ code: 0, stdout: "[]", stderr: "" }),
    home: () => "/Users/test",
    run: (cmd: string, args: any) => ran.push([cmd, args]),
    shared: (k: string) => sharedMap.get(k),
    setShared: (k: string, v: any) => sharedMap.set(k, v),
    spaces: () => [],
  };
  const body = source
    .replace(/^import .*;\n/gm, "")
    .replace(/export const /g, "const ")
    .replace(/export function /g, "function ")
    .replace(/export async function /g, "async function ")
    .replace(/export class /g, "class ");
  const exports = new Function(
    ...Object.keys(stub),
    `${body}\nreturn { DISCOVER_SCRIPT, TAKEOVER_STOP_SCRIPT, parseDiscoveredAgents, filterExternalAgents, externalSessionKey, buildResumeArgv, openTakenOverInHc, discoverMachineExternalAgents, discoverAllExternalAgents, stopExternalAgent };`,
  )(...Object.values(stub));
  return { ...exports, ran };
}

test("parseDiscoveredAgents parses Claude & Codex rows and drops malformed entries", () => {
  const m = loadModule();
  const parsed = m.parseDiscoveredAgents(
    JSON.stringify([
      {
        provider: "claude",
        pid: 785364,
        procStart: "18621612",
        sessionId: "0313f54a-85b3-4aef-b41f-5a6943bc799c",
        cwd: "/data00/codes/hc-android",
        title: "hc-android Moshi 移植",
        status: "idle",
        startedAt: 1796621218730,
        transcriptPath: "/root/.claude/projects/-data00-codes-hc-android/0313f54a.jsonl",
        configDir: "/root/.claude",
        flags: ["--dangerously-skip-permissions"],
        hcTerminalId: "",
        hasHerdrPane: false,
      },
      { provider: "claude", pid: 0, sessionId: "bad", cwd: "/tmp" },
      { provider: "codex", pid: 2222, procStart: "100", sessionId: "abc-123", cwd: "/srv/api", status: "working" },
    ]),
    "devbox",
  );
  expect(parsed).toHaveLength(2);
  expect(parsed[0]).toMatchObject({
    provider: "claude",
    machine: "devbox",
    pid: 785364,
    title: "hc-android Moshi 移植",
    status: "idle",
    flags: ["--dangerously-skip-permissions"],
  });
  expect(parsed[1]).toMatchObject({
    provider: "codex",
    machine: "devbox",
    title: "api",
    status: "working",
  });
});

test("filterExternalAgents excludes hc-managed terminals but keeps standalone and nested herdr-v1 agents", () => {
  const m = loadModule();
  const discovered = m.parseDiscoveredAgents(
    JSON.stringify([
      // Managed by devbox/t64 (matching foreground.pid & HC_TERMINAL_ID)
      { provider: "claude", pid: 986054, sessionId: "s-t64", cwd: "/data00/codes/persona", title: "persona", hcTerminalId: "t64", hasHerdrPane: false },
      // Standalone mosh/SSH Claude (hc-android)
      { provider: "claude", pid: 785364, sessionId: "s-android", cwd: "/data00/codes/hc-android", title: "hc-android Moshi 移植", hcTerminalId: "", hasHerdrPane: false },
      // Nested herdr v1 pane that inherited HC_TERMINAL_ID=t65 from parent
      { provider: "claude", pid: 990019, sessionId: "s-herdr1", cwd: "/data00/codes/herdr-core", title: "开发tui版本的herdr-core", hcTerminalId: "t65", hasHerdrPane: true },
      // Already resumed inside a live hc terminal
      { provider: "claude", pid: 5555, sessionId: "s-resumed", cwd: "/data00/codes/safe", title: "resumed", hcTerminalId: "", hasHerdrPane: false },
    ]),
    "devbox",
  );

  const terminals = [
    { address: "devbox/t64", state: "live", pid: 448057, foreground: { pid: 986054, argv: ["claude"] }, status: "working" },
    { address: "devbox/t65", state: "live", pid: 988267, foreground: { pid: 988511, argv: ["claude", "--resume", "s-resumed"] }, status: "working" },
  ];
  const filtered = m.filterExternalAgents(discovered, terminals, [{ address: "devbox/t64" }, { address: "devbox/t65" }]);
  expect(filtered.map((a: any) => a.pid)).toEqual([785364, 990019]);
});

test("buildResumeArgv preserves flags for Claude and Codex", () => {
  const m = loadModule();
  expect(
    m.buildResumeArgv({
      provider: "claude",
      sessionId: "0313f54a-85b3-4aef-b41f-5a6943bc799c",
      flags: ["--dangerously-skip-permissions", "--model", "claude-opus-4-6"],
    }),
  ).toEqual(["claude", "--dangerously-skip-permissions", "--model", "claude-opus-4-6", "--resume", "0313f54a-85b3-4aef-b41f-5a6943bc799c"]);

  expect(
    m.buildResumeArgv({
      provider: "codex",
      sessionId: "thread-99",
      flags: ["--full-auto"],
    }),
  ).toEqual(["codex", "--full-auto", "resume", "thread-99"]);
});

test("openTakenOverInHc reuses matching space on same machine and opens new space otherwise", () => {
  const m = loadModule();
  const spaces = [
    { id: "devbox/sp1", machine: "devbox", folder: "/data00/codes/hc-android/" },
    { id: "sp-local", machine: null, folder: "/data00/codes/hc-android" },
  ];
  const agent = {
    provider: "claude",
    machine: "devbox",
    sessionId: "0313f54a",
    cwd: "/data00/codes/hc-android",
    title: "hc-android Moshi 移植",
    flags: ["--dangerously-skip-permissions"],
  };
  const r1 = m.openTakenOverInHc(agent, spaces, (cmd: string, args: any) => m.ran.push([cmd, args]));
  expect(r1.kind).toBe("tab.new");
  expect(m.ran[0]).toEqual([
    "tab.new",
    {
      space: "devbox/sp1",
      folder: "/data00/codes/hc-android",
      name: "hc-android Moshi 移植",
      argv: ["claude", "--dangerously-skip-permissions", "--resume", "0313f54a"],
    },
  ]);

  const r2 = m.openTakenOverInHc({ ...agent, cwd: "/data00/codes/other" }, spaces, (cmd: string, args: any) => m.ran.push([cmd, args]));
  expect(r2.kind).toBe("space.new");
  expect(m.ran[1]).toEqual([
    "space.new",
    {
      machine: "devbox",
      folder: "/data00/codes/other",
      name: "other",
      tab: "hc-android Moshi 移植",
      argv: ["claude", "--dangerously-skip-permissions", "--resume", "0313f54a"],
    },
  ]);
});

test("TAKEOVER_STOP_SCRIPT refuses mismatched process identity without killing it", async () => {
  const m = loadModule();
  const dummy = Bun.spawn(["sleep", "30"]);
  try {
    const res = Bun.spawnSync([
      "python3",
      "-c",
      m.TAKEOVER_STOP_SCRIPT,
      "claude",
      String(dummy.pid),
      "wrong-start-mark",
      "0313f54a",
      "",
      "",
    ]);
    expect(res.exitCode).toBe(0);
    const parsed = JSON.parse(res.stdout.toString().trim());
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe("changed");
    // Process must still be alive because identity did not match.
    expect(() => process.kill(dummy.pid, 0)).not.toThrow();
  } finally {
    dummy.kill();
    await dummy.exited;
  }
});

test("externalSessionKey identifies a session across supervisor restarts (new PID)", () => {
  const m = loadModule();
  const before = m.parseDiscoveredAgents(
    JSON.stringify([{ provider: "claude", pid: 100, sessionId: "sid-1", cwd: "/work", title: "Task" }]),
    "devbox",
  )[0];
  const after = m.parseDiscoveredAgents(
    JSON.stringify([{ provider: "claude", pid: 200, sessionId: "sid-1", cwd: "/work", title: "Task" }]),
    "devbox",
  )[0];
  const other = m.parseDiscoveredAgents(
    JSON.stringify([{ provider: "claude", pid: 300, sessionId: "sid-2", cwd: "/work", title: "Task" }]),
    "devbox",
  )[0];
  expect(m.externalSessionKey(before)).toBe(m.externalSessionKey(after));
  expect(m.externalSessionKey(before)).not.toBe(m.externalSessionKey(other));
  expect(m.externalSessionKey(before)).toBe("devbox:claude:sid-1");
});

test("discoverMachineExternalAgents and stopExternalAgent pass millisecond timeouts to exec()", async () => {
  const m = loadModule();
  const seenOpts: any[] = [];
  const fakeExec = async (_cmd: string, _args: string[], opts: any) => {
    seenOpts.push(opts);
    return { code: 0, stdout: "[]", stderr: "" };
  };
  await m.discoverMachineExternalAgents("devbox", fakeExec);
  await m.stopExternalAgent({ provider: "claude", machine: "devbox", pid: 1234, procStart: "1", sessionId: "s1", transcriptPath: "", configDir: "" }, fakeExec);
  expect(seenOpts[0]).toEqual({ on: "devbox", timeout: 8000 });
  expect(seenOpts[1]).toEqual({ on: "devbox", timeout: 25000 });
});

test("external-preview transcript parser extracts Claude and Codex entries and hides internal notifications", async () => {
  const { createExternalTranscript, appendExternalTranscriptChunk } = await import("../defaults/mods/external-preview/transcript.js");

  const claude = createExternalTranscript("claude");
  const claudeLines = [
    JSON.stringify({ type: "user", uuid: "u1", message: { content: "<task-notification>internal</task-notification>" } }),
    JSON.stringify({ type: "user", uuid: "u2", message: { content: "<system-reminder>ctx</system-reminder>fix the build" } }),
    JSON.stringify({
      type: "assistant",
      uuid: "a1",
      message: {
        model: "claude-opus-4-6",
        content: [
          { type: "tool_use", id: "tool-1", name: "Bash", input: { command: "cargo test" } },
          { type: "text", text: "All tests pass." },
        ],
      },
    }),
    JSON.stringify({
      type: "user",
      uuid: "u3",
      message: { content: [{ type: "tool_result", tool_use_id: "tool-1", content: "ok" }] },
    }),
  ].join("\n") + "\n";

  // Split across two polls to verify pendingLine buffering.
  expect(appendExternalTranscriptChunk(claude, claudeLines.slice(0, 120))).toBe(false);
  expect(appendExternalTranscriptChunk(claude, claudeLines.slice(120))).toBe(true);
  expect(claude.model).toBe("claude-opus-4-6");
  expect(claude.entries.map((e: any) => [e.kind, e.text ?? e.name])).toEqual([
    ["user", "fix the build"],
    ["tool", "Bash"],
    ["assistant", "All tests pass."],
  ]);
  expect(claude.entries[1].status).toBe("done");
  expect(claude.entries[1].output).toBe("ok");

  const codex = createExternalTranscript("codex");
  const codexLines = [
    JSON.stringify({ type: "turn_context", payload: { model: "gpt-5.4" } }),
    JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>skip</environment_context>" }] } }),
    JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "check status" }] } }),
    JSON.stringify({ type: "response_item", payload: { type: "function_call", call_id: "c1", name: "shell", arguments: JSON.stringify({ command: "git status" }) } }),
    JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: "clean" } }),
    JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Working tree is clean." }] } }),
  ].join("\n") + "\n";
  expect(appendExternalTranscriptChunk(codex, codexLines)).toBe(true);
  expect(codex.model).toBe("gpt-5.4");
  expect(codex.entries.map((e: any) => [e.kind, e.text ?? e.name])).toEqual([
    ["user", "check status"],
    ["tool", "shell"],
    ["assistant", "Working tree is clean."],
  ]);
  expect(codex.entries[1].output).toBe("clean");

  // Consecutive tool calls collapse into one tool_group; XML-wrapped user messages stay intact.
  const { groupPreviewEntries, previewUserText } = await import("../defaults/mods/external-preview/transcript.js");
  const grouped = groupPreviewEntries([
    { id: "u1", kind: "user", text: '<user_message>\n你好\n</user_message>\n<sender name="测试" />', at: 1 },
    { id: "t1", kind: "tool", name: "Bash", detail: "ps", status: "done", at: 2 },
    { id: "t2", kind: "tool", name: "Bash", detail: "tmux ls", status: "running", at: 3 },
    { id: "a1", kind: "assistant", text: "BOTMUX_NOTHING_TO_SEND", at: 4 },
  ]);
  expect(grouped.map((g: any) => g.kind)).toEqual(["user", "tool_group", "assistant"]);
  expect(grouped[1]).toMatchObject({ kind: "tool_group", running: true, doneCount: 1, errorCount: 0 });
  expect(grouped[1].tools).toHaveLength(2);

  const longPrompt = "line\n".repeat(15);
  expect(previewUserText(longPrompt, false).truncated).toBe(true);
  expect(previewUserText(longPrompt, true)).toEqual({ text: longPrompt, truncated: false });
});

