import { expect, test } from "bun:test";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SESSION_POLL_SCRIPT,
  createTranscriptState,
  appendClaudeTranscriptLines,
} from "../defaults/mods/chat/terminal-sync.js";
import {
  parseTerminalScreenPrompt,
  buildTerminalPromptResponseActions,
} from "../defaults/mods/chat/terminal-prompt.js";
import {
  formatTokenCount,
  computeContextMeter,
} from "../defaults/mods/chat/commands.js";

async function runSessionPoll(configDir: string, hint: string, offset: number) {
  const p = Bun.spawn(
    ["sh", "-c", SESSION_POLL_SCRIPT, "chat-sync", String(process.pid), "/repo", hint, String(offset), "claude"],
    { env: { PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin", CLAUDE_CONFIG_DIR: configDir }, stdout: "pipe", stderr: "pipe" },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  return { code, stdout, stderr };
}

test.skipIf(process.platform === "win32")("chunked DELTA preserves multi-byte Chinese UTF-8 across the 2MB boundary with zero corruption", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hcapp-utf8-chunk-"));
  try {
    const configDir = join(dir, ".claude");
    const sessionsDir = join(configDir, "sessions");
    const projDir = join(configDir, "projects", "-repo");
    await Bun.write(join(sessionsDir, `${process.pid}.json`), JSON.stringify({ sessionId: "utf8-sid", cwd: "/repo" }));

    // Fill records with 3-byte Chinese characters so byte 2,000,000 falls squarely inside multi-byte text.
    const cjkBlock = "安全组件改造代码审查验证结论".repeat(80); // ~3360 bytes of UTF-8 per record
    const lines: string[] = [
      JSON.stringify({ uuid: "u0", type: "user", timestamp: "2026-12-08T00:00:00Z", message: { role: "user", content: "开始审查" } }),
    ];
    for (let i = 0; i < 750; i++) {
      lines.push(JSON.stringify({
        uuid: `c-${i}`,
        type: "assistant",
        timestamp: "2026-12-08T00:01:00Z",
        message: { role: "assistant", model: "DeepSeek-V4.1-Flash", content: [{ type: "thinking", thinking: `步骤${i}:${cjkBlock}` }] },
      }));
    }
    const finalMarker = "最终边界结论：跨两兆分片汉字零损坏。";
    lines.push(JSON.stringify({
      uuid: "c-final",
      type: "assistant",
      timestamp: "2026-12-08T00:02:00Z",
      message: { role: "assistant", model: "DeepSeek-V4.1-Flash", content: [{ type: "text", text: finalMarker }] },
    }));
    const jsonlPath = join(projDir, "utf8-sid.jsonl");
    await Bun.write(jsonlPath, lines.join("\n") + "\n");

    // Stream from offset=50 in chunks until moreFlag is absent
    let offset = 50;
    const state = createTranscriptState("claude");
    let polls = 0;
    let sawReplacementChar = false;
    while (polls < 10) {
      polls++;
      const res = await runSessionPoll(configDir, jsonlPath, offset);
      expect(res.code, res.stderr).toBe(0);
      const nl = res.stdout.indexOf("\n");
      const header = res.stdout.slice(0, nl).trim();
      const body = res.stdout.slice(nl + 1);
      if (body.includes("�")) sawReplacementChar = true;
      const [kind, , , nextOffStr, , moreFlag] = header.split("\t");
      expect(kind).toBe("DELTA");
      expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(2_000_000);
      appendClaudeTranscriptLines(state, body);
      offset = Number(nextOffStr);
      if (moreFlag !== "1") break;
    }

    expect(polls).toBeGreaterThanOrEqual(2);
    expect(sawReplacementChar).toBe(false);
    expect(state.messages.some((m: any) => m.text?.includes(finalMarker))).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")("single oversized >2.5MB JSONL record is skipped cleanly without stalling later messages", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hcapp-giant-line-"));
  try {
    const configDir = join(dir, ".claude");
    const sessionsDir = join(configDir, "sessions");
    const projDir = join(configDir, "projects", "-repo");
    await Bun.write(join(sessionsDir, `${process.pid}.json`), JSON.stringify({ sessionId: "giant-sid", cwd: "/repo" }));

    const first = JSON.stringify({ uuid: "u1", type: "user", timestamp: "2026-12-08T00:00:00Z", message: { role: "user", content: "hi" } });
    // Single 2.6MB tool_result line (larger than max_chunk=2MB)
    const giant = JSON.stringify({
      uuid: "u2",
      type: "user",
      timestamp: "2026-12-08T00:00:01Z",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "A".repeat(2_600_000) }] },
    });
    const after = JSON.stringify({
      uuid: "a-after",
      type: "assistant",
      timestamp: "2026-12-08T00:00:02Z",
      message: { role: "assistant", model: "DeepSeek-V4.1-Flash", content: [{ type: "text", text: "Recovered after giant record." }] },
    });
    const jsonlPath = join(projDir, "giant-sid.jsonl");
    await Bun.write(jsonlPath, `${first}\n${giant}\n${after}\n`);

    let offset = Buffer.byteLength(`${first}\n`, "utf8");
    const state = createTranscriptState("claude");
    for (let i = 0; i < 5; i++) {
      const res = await runSessionPoll(configDir, jsonlPath, offset);
      expect(res.code, res.stderr).toBe(0);
      const nl = res.stdout.indexOf("\n");
      const header = res.stdout.slice(0, nl).trim();
      const body = res.stdout.slice(nl + 1);
      const [, , , nextOffStr, , moreFlag] = header.split("\t");
      if (body) appendClaudeTranscriptLines(state, body);
      expect(Number(nextOffStr)).toBeGreaterThan(offset);
      offset = Number(nextOffStr);
      if (moreFlag !== "1") break;
    }

    expect(state.messages.some((m: any) => m.text === "Recovered after giant record.")).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("formatters and context meter uphold invariants across extreme boundary inputs", async () => {
  // Pull formatDuration / formatClock directly from defaults/mods/chat/main.js
  const mainSrc = await readFile(new URL("../defaults/mods/chat/main.js", import.meta.url), "utf8");
  const durFn = mainSrc.match(/function formatDuration\(ms\) \{[\s\S]*?\n\}/)?.[0];
  const clkFn = mainSrc.match(/function formatClock\(ms\) \{[\s\S]*?\n\}/)?.[0];
  expect(durFn).toBeTruthy();
  expect(clkFn).toBeTruthy();
  const formatDuration = new Function(`${durFn}\nreturn formatDuration;`)();
  const formatClock = new Function(`${clkFn}\nreturn formatClock;`)();

  const samples = [0, -1, NaN, Infinity, 50, 999, 1000, 59_949, 59_950, 59_999, 60_000, 539_600, 3_599_600, 7_894_000];
  for (const ms of samples) {
    const out = formatDuration(ms);
    expect(out).not.toContain("60s");
    expect(out).not.toContain("60.0s");
    expect(out).not.toContain("NaN");
    expect(out).not.toContain("undefined");
  }
  expect(formatDuration(59_950)).toBe("1m 0s");
  expect(formatDuration(539_600)).toBe("9m 0s");
  expect(formatDuration(7_894_000)).toBe("2h 11m");

  for (const bad of [NaN, undefined, null, "bad"]) {
    const c = formatClock(bad);
    expect(c).not.toContain("NaN");
    expect(c).toMatch(/^\d{1,2}:\d{2} (?:AM|PM)$/);
  }

  // Token count & context meter invariants
  expect(formatTokenCount(999_600)).toBe("1M");
  expect(formatTokenCount(1_000_000)).toBe("1M");
  expect(formatTokenCount(NaN)).toBe("0");
  for (const used of [100, 50_000, 193_225, 385_000, 936_000, 1_500_000]) {
    const meter = computeContextMeter({ totalContextTokens: used }, "unknown-model");
    expect(meter).not.toBeNull();
    expect(meter!.percent).toBeGreaterThanOrEqual(0);
    expect(meter!.percent).toBeLessThanOrEqual(100);
    expect(meter!.max).toBeGreaterThanOrEqual(used);
    expect(meter!.label).not.toContain("NaN");
  }
});

test("golden corpus of real Claude v2.1, Codex, and CLI prompts all parse into structured actionable prompts", () => {
  const corpus: Array<{ name: string; screen: string; expectedKind: string; firstActionKey: string }> = [
    {
      name: "Claude v2.1 Quick safety check",
      screen: "Accessing workspace:\n\n/data00/codes/tun2socks-app\n\nQuick safety check: Is this a project you created or one you trust?\n\n❯ 1. Yes, I trust this folder\n  2. No, exit\n\nEnter to confirm · Esc to cancel\nSecurity guide",
      expectedKind: "trust",
      firstActionKey: "enter",
    },
    {
      name: "Claude Bash approval",
      screen: "Bash command\n  git status\nDo you want to proceed?\n❯ 1. Yes\n  2. Yes, and don't ask again\n  3. No\nEsc to cancel · Tab to amend",
      expectedKind: "approval",
      firstActionKey: "enter",
    },
    {
      name: "Claude ExitPlanMode",
      screen: "Ready to code?\n❯ 1. Yes, clear context and bypass permissions\n  2. Yes, manually approve edits\n  3. Type here to tell Claude what to change",
      expectedKind: "plan-approval",
      firstActionKey: "enter",
    },
    {
      name: "Codex command approval",
      screen: "Would you like to run the following command?\n$ cargo test\n› 1. Yes, proceed (y)\n  2. Yes, and don't ask again (p)\n  3. No, and tell Codex what to do differently (esc)",
      expectedKind: "approval",
      firstActionKey: "y",
    },
    {
      name: "SSH host key confirm",
      screen: "The authenticity of host 'devbox' can't be established.\nAre you sure you want to continue connecting (yes/no/[fingerprint])?",
      expectedKind: "confirm",
      firstActionKey: "yes",
    },
    {
      name: "Sudo password",
      screen: "[sudo] password for user:",
      expectedKind: "input",
      firstActionKey: "",
    },
  ];

  for (const item of corpus) {
    const prompt = parseTerminalScreenPrompt(item.screen, { isBlocked: true, provider: "claude" });
    expect(prompt, `failed to parse golden prompt: ${item.name}`).not.toBeNull();
    expect(prompt!.kind, item.name).toBe(item.expectedKind);
    if (item.firstActionKey) {
      const actions = buildTerminalPromptResponseActions(prompt, { type: "option", optionIndex: 0 });
      expect(actions.length, item.name).toBeGreaterThan(0);
      const token = actions[0].type === "keys" ? actions[0].keys[0] : actions[0].text;
      expect(token, item.name).toBe(item.firstActionKey);
    }
  }
});
