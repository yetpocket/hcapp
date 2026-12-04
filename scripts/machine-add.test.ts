import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const source = await readFile(new URL("../defaults/mods/machine-add/main.js", import.meta.url), "utf8");

function setup(result: any, savedSettings: Record<string, any> = {}) {
  const calls: string[][] = [];
  const overlays: unknown[] = [];
  const ran: [string, any][] = [];
  const machines: any[] = [];
  const probes: unknown[] = [];
  const timers: ((cx: any) => void)[] = [];
  let settingsRaw: string | null = Object.keys(savedSettings).length ? JSON.stringify(savedSettings) : null;
  let closed = false;
  let task: Promise<void>;
  const values = {
    View: class {}, div() {}, svg() {}, TextView: {}, v_flex() {}, h_flex() {},
    InputState: { new: () => ({ on() {}, focus() {}, set_value() {} }) }, Input: {}, Popup: {},
    home: () => "/home/test", appHome: () => "/home/test/.config/herdr-app",
    readTextFile: async (path: string) => (path.endsWith("/settings.json") ? settingsRaw : null),
    writeTextFile: async (path: string, text: string) => { if (path.endsWith("/settings.json")) settingsRaw = text; },
    settings: () => (settingsRaw ? JSON.parse(settingsRaw) : {}),
    theme() {}, props: () => ({}), closeOverlay: () => { closed = true; },
    run: (cmd: string, args: any) => { ran.push([cmd, args]); },
    openOverlay: (...args: unknown[]) => overlays.push(args),
    exec: async (_cmd: string, _args: string[], options: any) => {
      probes.push(options.on);
      return { stdout: "Darwin\n/remote/herdr-core\n" };
    },
    hc: async (args: string[]) => {
      calls.push(args);
      if (args[1] === "add") {
        if (result.code === 0) {
          const nameIdx = args.indexOf("--name");
          const name = nameIdx >= 0 ? args[nameIdx + 1] : args[2];
          machines.push({ target: args[2], name });
        }
        return result;
      }
      return { code: 0, stdout: JSON.stringify({ machines }) };
    },
  };
  const MachineAdd = new Function(...Object.keys(values), source.replace(/^import .*;\n/gm, "").replace("export default class MachineAdd", "return class MachineAdd"))(...Object.values(values));
  const view = new MachineAdd();
  const cx = {
    notify() {}, focus_handle: () => ({ focus() {} }), spawn(fn: any) { task = fn(cx); },
    timer: { after() {}, every(_ms: number, fn: any) { timers.push(fn); } },
  };
  view.init({}, cx);
  return {
    view, calls, overlays, ran, machines, probes, cx,
    isClosed: () => closed,
    readSettings: () => (settingsRaw ? JSON.parse(settingsRaw) : {}),
    async wait() { await task; },
    async add(target = "my-host") {
      await task;
      view.typed = target;
      view.add(` ${target} `, cx);
      await task;
    },
    async poll() { timers.forEach((fn) => fn(cx)); await task; },
  };
}

for (const kind of ["hc_missing", "incompatible", "login_needed", "auth_failed", "host_key"]) {
  test(`${kind} gives terminal instructions without starting a terminal`, async () => {
    const s = setup({ code: 1, stdout: JSON.stringify({ error: { kind, message: "needs attention" } }) });
    await s.add();
    expect(s.view.state["my-host"]).toContain("Couldn't add my-host here");
    expect(s.view.state["my-host"]).toContain("`hc machine add my-host`");
    expect(s.view.state["my-host"]).toContain("`hc machine --help`");
    expect(s.view.isAdded("my-host")).toBe(false);
    expect(s.calls.every((args) => args[0] === "machine")).toBe(true);
    expect(s.overlays).toEqual([]);
  });
}

for (const message of ["Enter password", "Enter passphrase", "new host key", "Permission denied", "needs a login"]) {
  test(`${message} also gives instructions`, async () => {
    const s = setup({ code: 1, stderr: JSON.stringify({ error: { kind: "other", message } }) });
    await s.add();
    expect(s.view.state["my-host"]).toContain("`hc machine add my-host`");
  });
}

for (const [target, quoted] of [
  ["ssh://user@[::1]:2222", "'ssh://user@[::1]:2222'"],
  ["host';echo $HOME", "'host'\\'';echo $HOME'"],
]) {
  test(`instructions quote ${target} as one shell argument`, async () => {
    const s = setup({ code: 1, stdout: JSON.stringify({ error: { kind: "host_key" } }) });
    await s.add(target);
    expect(s.view.state[target]).toContain(`\`hc machine add ${quoted}\``);
    expect(s.calls.find((args) => args[1] === "add")?.[2]).toBe(target);
    const shell = Bun.spawnSync(["sh", "-c", `printf '%s' ${quoted}`]);
    expect(shell.exitCode).toBe(0);
    expect(shell.stdout.toString()).toBe(target);
  });
}

test("pending guidance clears when another terminal adds the host and checks Mac permissions", async () => {
  const s = setup({ code: 1, stdout: JSON.stringify({ error: { kind: "host_key" } }) });
  await s.add();
  await s.poll();
  expect(s.view.pending.has("my-host")).toBe(true);
  expect(s.view.state["my-host"]).toContain("hc machine add my-host");
  expect(s.probes).toEqual([]);
  s.machines.push({ target: "my-host", name: "remote" });
  await s.poll();
  expect(s.view.isAdded("my-host")).toBe(true);
  expect(s.view.state["my-host"]).toBeUndefined();
  expect(s.view.pending.size).toBe(0);
  expect(s.view.typed).toBe("");
  expect(s.view.macs["my-host"]).toEqual({ name: "remote", core: "/remote/herdr-core" });
  expect(s.probes).toEqual(["remote"]);
  const count = s.calls.length;
  await s.poll();
  expect(s.calls.length).toBeGreaterThan(count);
});

test("other failures keep their message and do not poll", async () => {
  const s = setup({ code: 1, stdout: JSON.stringify({ error: { kind: "offline", message: "connection refused" } }) });
  await s.add();
  expect(s.view.state["my-host"]).toBe("connection refused");
  const count = s.calls.length;
  await s.poll();
  expect(s.calls.length).toBe(count);
});

test("success refreshes the list and clears the typed target without opening anything", async () => {
  const s = setup({ code: 0, stdout: "{}" });
  await s.add();
  expect(s.view.isAdded("my-host")).toBe(true);
  expect(s.view.state["my-host"]).toBeUndefined();
  expect(s.view.typed).toBe("");
  expect(s.probes).toEqual(["my-host"]);
  expect(s.calls.every((args) => args[0] === "machine")).toBe(true);
  expect(s.overlays).toEqual([]);
});

// The ssh config reading with real files and a real sh, started the way Herdr
// starts programs, so a Windows home (C:\Users\...) behaves as it does there.
async function hostsUnder(prefix: string) {
  const home = await mkdtemp(join(tmpdir(), prefix));
  try {
    await mkdir(join(home, ".ssh", "config.d"), { recursive: true });
    const config = "Include config.d/*\nHost direct\n";
    await writeFile(join(home, ".ssh", "config"), config);
    await writeFile(join(home, ".ssh", "config.d", "a-work"), "Host work\n  HostName 10.0.0.1\n");
    await writeFile(join(home, ".ssh", "config.d", "b-lab"), "Host lab\n");
    const values = {
      View: class {}, div() {}, svg() {}, TextView: {}, v_flex() {}, h_flex() {}, InputState: {}, Input: {}, Popup: {},
      hc() {}, theme() {}, props: () => ({}), closeOverlay() {}, openOverlay() {}, run() {},
      appHome: () => `${home}/.config/herdr-app`, writeTextFile: async () => {}, settings: () => ({}),
      home: () => home,
      readTextFile: (file: string) => readFile(file, "utf8"),
      exec: async (program: string, args: string[]) => {
        const p = Bun.spawnSync([program, ...args]);
        return { code: p.exitCode, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
      },
    };
    const body = source.replace(/^import .*;\r?\n/gm, "").replace("export default class MachineAdd", "class MachineAdd");
    const parseConfig = new Function(...Object.keys(values), `${body}; return parseConfig;`)(...Object.values(values));
    return (await parseConfig(config)).map((h: any) => [h.alias, h.hostname]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

test("every file a wildcard Include matches is listed", async () => {
  expect(await hostsUnder("herdr-ssh-")).toEqual([["work", "10.0.0.1"], ["lab", null], ["direct", null]]);
});

test("a wildcard Include is listed under a home with a space", async () => {
  expect(await hostsUnder("herdr ssh ")).toEqual([["work", "10.0.0.1"], ["lab", null], ["direct", null]]);
});

test("selecting a host and connecting with mosh saves settings and opens mosh", async () => {
  const s = setup({ code: 0, stdout: "{}" });
  await s.wait();
  s.view.selectHost("devbox", s.cx);
  expect(s.view.selected).toBe("devbox");
  expect(s.view.activeTarget()).toBe("devbox");
  s.view.connection = "mosh";
  s.view.connect(s.view.activeTarget(), s.cx);
  await s.wait();
  expect(s.readSettings()).toEqual({ machines: { devbox: { connection: "mosh", target: "devbox" } } });
  expect(s.ran).toEqual([["machine.mosh", { target: "devbox", name: "devbox" }]]);
  expect(s.isClosed()).toBe(true);
});

test("existing hc machine switches between ssh and mosh in settings.json", async () => {
  const s = setup({ code: 0, stdout: "{}" });
  s.machines.push({ name: "devbox", target: "me@devbox" });
  await s.wait();
  const [entry] = s.view.allAdded();
  expect(entry.connection).toBe("ssh");
  s.view.setMachineConnection(entry, "mosh", s.cx);
  await s.wait();
  expect(s.readSettings()).toEqual({ machines: { devbox: { connection: "mosh", target: "me@devbox" } } });
  const [updated] = s.view.allAdded();
  expect(updated.connection).toBe("mosh");
  s.view.setMachineConnection(updated, "ssh", s.cx);
  await s.wait();
  expect(s.readSettings()).toEqual({});
  expect(s.view.allAdded()[0].connection).toBe("ssh");
});

test("mosh-only machine switching to ssh adds it to hc and clears mosh override", async () => {
  const s = setup({ code: 0, stdout: "{}" }, { machines: { vps: { connection: "mosh", target: "me@vps:2222" } } });
  await s.wait();
  const [entry] = s.view.allAdded();
  expect(entry).toMatchObject({ name: "vps", target: "me@vps:2222", hc: false, connection: "mosh" });
  s.view.setMachineConnection(entry, "ssh", s.cx);
  await s.wait();
  expect(s.calls.some((args) => args[0] === "machine" && args[1] === "add" && args[2] === "me@vps:2222" && args.includes("--name") && args.includes("vps"))).toBe(true);
  expect(s.readSettings()).toEqual({});
  expect(s.view.allAdded()[0]).toMatchObject({ name: "vps", hc: true, connection: "ssh" });
});
