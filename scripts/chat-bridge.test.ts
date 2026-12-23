import { expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { globSync } from "node:fs";
import { homedir } from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRIDGE_SCRIPT, encodeFifoCommand, FIFO_WRITE_SCRIPT } from "../defaults/mods/chat/bridge.js";

const FIFO_WRITER = FIFO_WRITE_SCRIPT;

function send(fifo: string, cmd: unknown) {
  const data = encodeFifoCommand(cmd);
  const r = Bun.spawnSync(["python3", "-c", FIFO_WRITER, fifo, data]);
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
}

async function runBridge(provider: string, binDir: string, onEvent: (ev: any, fifo: string) => void) {
  const env = { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` };
  const proc = Bun.spawn(["python3", "-u", "-c", BRIDGE_SCRIPT, provider, binDir, "", "", "acceptEdits", ""], {
    stdin: "pipe", stdout: "pipe", stderr: "pipe", env,
  });
  const events: any[] = [];
  let fifo = "";
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const ev = JSON.parse(line);
      events.push(ev);
      if (ev.t === "ready") fifo = ev.fifo;
      onEvent(ev, fifo);
      if (ev.t === "exit") {
        proc.kill();
        return events;
      }
    }
  }
  proc.kill();
  return events;
}

async function fakeBin(name: string, source: string) {
  const dir = await mkdtemp(join(tmpdir(), "herdr-chat-test-"));
  const path = join(dir, name);
  await writeFile(path, source);
  await chmod(path, 0o755);
  return dir;
}

test("Claude bridge streams structured messages and answers approval requests", async () => {
  const bin = await fakeBin("claude", `#!/usr/bin/env python3
import sys, json
def out(o):
    sys.stdout.write(json.dumps(o)+"\\n"); sys.stdout.flush()
out({"type":"system","subtype":"init","session_id":"sess-1","model":"claude-test"})
turn = 0
for line in sys.stdin:
    line = line.strip()
    if not line: continue
    try: msg = json.loads(line)
    except Exception: continue
    if msg.get("type") == "control_response":
        out({"type":"result","subtype":"success","session_id":"sess-1","result":"approved","duration_ms":5})
        continue
    if msg.get("type") == "user":
        turn += 1
        if turn == 1:
            out({"type":"assistant","session_id":"sess-1","message":{"id":"m1","model":"claude-test","content":[{"type":"text","text":"Hello"}]}})
            out({"type":"result","subtype":"success","session_id":"sess-1","result":"Hello","duration_ms":5})
        elif turn == 2:
            out({"type":"control_request","request_id":"req-2","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"echo hi"}}})
`);
  let sentSecond = false;
  let answered = false;
  const events = await runBridge("claude", bin, (ev, fifo) => {
    if (ev.t === "ready") send(fifo, { cmd: "user", text: "hi", attachments: [] });
    if (ev.t === "turn" && ev.status === "completed" && !sentSecond) {
      sentSecond = true;
      send(fifo, { cmd: "user", text: "run", attachments: [] });
    }
    if (ev.t === "prompt" && ev.prompt.kind === "approval" && !answered) {
      answered = true;
      send(fifo, { cmd: "respond", id: ev.id, response: { decision: "accept" } });
    }
    if (ev.t === "turn" && ev.status === "completed" && sentSecond && answered) send(fifo, { cmd: "stop" });
  });
  expect(events.some(e => e.t === "session" && e.sessionId === "sess-1")).toBe(true);
  expect(events.some(e => e.t === "agent" && e.msg.type === "assistant")).toBe(true);
  expect(events.some(e => e.t === "prompt" && e.prompt.kind === "approval" && e.prompt.requestKind === "command")).toBe(true);
  expect(events.filter(e => e.t === "turn" && e.status === "completed").length).toBe(2);
});

test("Codex bridge speaks app-server JSON-RPC and relays approvals", async () => {
  const bin = await fakeBin("codex", `#!/usr/bin/env python3
import sys, json, threading
lock = threading.Lock()
def out(o):
    with lock:
        sys.stdout.write(json.dumps(o)+"\\n"); sys.stdout.flush()
def respond(id, result): out({"jsonrpc":"2.0","id":id,"result":result})
turn = 0
for line in sys.stdin:
    line = line.strip()
    if not line: continue
    try: msg = json.loads(line)
    except Exception: continue
    if "id" in msg and "method" in msg:
        m, id = msg["method"], msg["id"]
        if m == "initialize": respond(id, {"userAgent":"codex/0.172.0"})
        elif m == "thread/start": respond(id, {"thread":{"id":"thr-1"}})
        elif m == "turn/start":
            turn += 1
            tid = "turn-%d" % turn
            respond(id, {"turn":{"id":tid}})
            out({"jsonrpc":"2.0","method":"turn/started","params":{"threadId":"thr-1","turn":{"id":tid,"status":"inProgress","items":[]}}})
            out({"jsonrpc":"2.0","method":"item/agentMessage/delta","params":{"threadId":"thr-1","turnId":tid,"itemId":"m1","delta":"Hi there"}})
            if turn == 1:
                out({"jsonrpc":"2.0","method":"turn/completed","params":{"threadId":"thr-1","turn":{"id":tid,"status":"completed","items":[]}}})
            else:
                out({"jsonrpc":"2.0","id":900,"method":"item/commandExecution/requestApproval","params":{"threadId":"thr-1","turnId":tid,"itemId":"c1","startedAtMs":1,"command":"echo hi"}})
        elif m == "turn/interrupt": respond(id, {})
    elif "id" in msg and "result" in msg:
        if msg["id"] == 900:
            out({"jsonrpc":"2.0","method":"turn/completed","params":{"threadId":"thr-1","turn":{"id":"turn-2","status":"completed","items":[]}}})
`);
  let second = false;
  let answered = false;
  const events = await runBridge("codex", bin, (ev, fifo) => {
    if (ev.t === "ready") send(fifo, { cmd: "user", text: "hi", attachments: [], model: "gpt-test", effort: "high", permissionMode: "acceptEdits" });
    if (ev.t === "turn" && ev.status === "completed" && !second) {
      second = true;
      send(fifo, { cmd: "user", text: "run", attachments: [], model: "gpt-test", effort: "high", permissionMode: "acceptEdits" });
    }
    if (ev.t === "prompt" && ev.prompt.kind === "approval" && !answered) {
      answered = true;
      send(fifo, { cmd: "respond", id: ev.id, response: { decision: "accept" } });
    }
    if (ev.t === "turn" && ev.status === "completed" && second && answered) send(fifo, { cmd: "stop" });
  });
  expect(events.some(e => e.t === "session" && e.sessionId === "thr-1")).toBe(true);
  expect(events.some(e => e.t === "notify" && e.method === "item/agentMessage/delta")).toBe(true);
  expect(events.some(e => e.t === "prompt" && e.prompt.kind === "approval" && e.prompt.requestKind === "command")).toBe(true);
  expect(events.filter(e => e.t === "turn" && e.status === "completed").length).toBe(2);
});

test("encodeFifoCommand writes UTF-8 JSON lines without browser globals", () => {
  const cmd = { cmd: "user", text: "你好 😀 \"quote\"\nline", attachments: [] };
  const hex = encodeFifoCommand(cmd);
  const decoded = JSON.parse(Buffer.from(hex, "hex").toString("utf8"));
  expect(decoded).toEqual(cmd);
  expect(hex).toMatch(/^[0-9a-f]+$/);
});

test("FIFO writer reports a cleaned-up fifo as an ended session without a traceback", async () => {
  const dir = await mkdtemp(join(tmpdir(), "herdr-chat-test-"));
  const missing = join(dir, "in.fifo");
  const r = Bun.spawnSync(["python3", "-c", FIFO_WRITER, missing, encodeFifoCommand({ cmd: "interrupt" })]);
  expect(r.exitCode).toBe(2);
  expect(r.stderr.toString()).toBe("Chat session ended");
  expect(r.stderr.toString()).not.toContain("Traceback");
});

test("FIFO writer reports a fifo with no reader as an ended session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "herdr-chat-test-"));
  const fifo = join(dir, "in.fifo");
  const mk = Bun.spawnSync(["mkfifo", fifo]);
  expect(mk.exitCode).toBe(0);
  const r = Bun.spawnSync(["python3", "-c", FIFO_WRITER, fifo, encodeFifoCommand({ cmd: "interrupt" })]);
  expect(r.exitCode).toBe(2);
  expect(r.stderr.toString()).toBe("Chat session ended");
});


test("the bridge adds nvm and login-shell folders when started with a minimal PATH", async () => {
  const file = await readFile(new URL("../defaults/mods/chat/bridge.js", import.meta.url), "utf8");
  const script = file.split("export const BRIDGE_SCRIPT = String.raw`")[1].split("\n`;")[0];
  const start = script.indexOf("def login_shell_path");
  const end = script.indexOf("def read_fifo_loop");
  const helpers = "import os, shutil, subprocess, glob\n" + script.slice(start, end);
  const code = `${helpers}
os.environ["PATH"] = "/usr/bin:/bin"
extra = glob.glob(os.path.expanduser("~/.local/share/nvm/*/bin")) + glob.glob(os.path.expanduser("~/.nvm/versions/node/*/bin"))
ensure_cli_on_path("claude")
print("has_nvm:", str(any(p in os.environ["PATH"] for p in extra)).lower())
`;
  const shell = process.platform === "darwin" ? "/bin/zsh" : "/bin/bash";
  const hasNvm = globSync(`${homedir()}/.local/share/nvm/*/bin`).length > 0;
  const r = Bun.spawnSync(["/usr/bin/python3", "-c", code], {
    env: { PATH: "/usr/bin:/bin", HOME: homedir(), SHELL: shell },
  });
  expect(r.exitCode).toBe(0);
  const stdout = r.stdout.toString();
  // The login shell's PATH is merged in, and node's bin folders are searched as a fallback.
  expect(stdout).toContain(`has_nvm: ${hasNvm}`);
  expect(stdout).not.toContain("Traceback");
});


test("a Claude success result with no reply is reported as an error with stderr context", async () => {
  const bin = await fakeBin("claude", `#!/usr/bin/env python3
import sys, json
sys.stderr.write("api key helper failed\\n")
sys.stderr.flush()
for line in sys.stdin:
    if not line.strip(): continue
    try: msg = json.loads(line)
    except Exception: continue
    if msg.get("type") == "user":
        sys.stdout.write(json.dumps({"type":"result","subtype":"success","session_id":"sess-empty","result":"","num_turns":1,"duration_ms":12})+"\\n")
        sys.stdout.flush()
`);
  const events = await runBridge("claude", bin, (ev, fifo) => {
    if (ev.t === "ready") send(fifo, { cmd: "user", text: "hi", attachments: [] });
    if (ev.t === "turn" && ev.status === "failed") send(fifo, { cmd: "stop" });
  });
  const turn = events.find(e => e.t === "turn");
  expect(turn.status).toBe("failed");
  expect(turn.error).toContain("Provider returned no reply");
  expect(turn.error).toContain("subtype=success");
  expect(turn.error).toContain("api key helper failed");
});
