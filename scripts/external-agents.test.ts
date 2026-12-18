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
