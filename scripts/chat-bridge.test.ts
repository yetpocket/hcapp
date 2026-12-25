import { expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { globSync } from "node:fs";
import { homedir } from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRIDGE_SCRIPT, REMOTE_WAIT_SCRIPT, RUNNER_SYNC_SCRIPT, encodeFifoCommand, FIFO_WRITE_SCRIPT, loginShellArgv, utf8ByteLength } from "../defaults/mods/chat/bridge.js";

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
  expect(utf8ByteLength(cmd.text)).toBe(Buffer.byteLength(cmd.text, "utf8"));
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


test("Claude bridge steers a running turn by interrupting and sending the new message immediately", async () => {
  const bin = await fakeBin("claude", `#!/usr/bin/env python3
import sys, json, threading, time
lock = threading.Lock()
def out(o):
    with lock:
        sys.stdout.write(json.dumps(o)+"\\n"); sys.stdout.flush()
def render(name, stop):
    for i in range(3):
        time.sleep(0.15)
        if stop.is_set():
            return
        out({"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"%s-%d " % (name, i)}}})
    if stop.is_set():
        return
    out({"type":"assistant","session_id":"sess-steer","message":{"id":"m-"+name,"model":"claude-test","content":[{"type":"text","text":name+" done"}]}})
    out({"type":"result","subtype":"success","session_id":"sess-steer","result":name+" done","num_turns":1,"duration_ms":10})
interrupted = threading.Event()
active = None
first = True
for line in sys.stdin:
    line = line.strip()
    if not line: continue
    try: msg = json.loads(line)
    except Exception: continue
    typ = msg.get("type")
    if typ == "control_request" and (msg.get("request") or {}).get("subtype") == "interrupt":
        interrupted.set()
        if active is not None:
            active.join()
            active = None
        out({"type":"control_response","response":{"subtype":"success","request_id":msg.get("request_id"),"response":{}}})
        out({"type":"result","subtype":"error_during_execution","is_error":True,"session_id":"sess-steer","result":""})
        continue
    if typ == "user":
        if first:
            first = False
            active = threading.Thread(target=render, args=("first", interrupted), daemon=True)
            active.start()
        else:
            out({"type":"system","subtype":"init","session_id":"sess-steer"})
            render("second", threading.Event())
`);
  let steered = false;
  const events = await runBridge("claude", bin, (ev, fifo) => {
    if (ev.t === "ready") send(fifo, { cmd: "user", turnId: "t1", text: "first", attachments: [] });
    if (!steered && ev.t === "agent" && ev.turnId === "t1" && ev.msg?.type === "stream_event") {
      steered = true;
      send(fifo, { cmd: "steer", turnId: "t2", text: "second", attachments: [] });
    }
    if (ev.t === "turn" && ev.status === "completed" && ev.turnId === "t2") send(fifo, { cmd: "stop" });
  });
  expect(steered).toBe(true);
  const completed = events.filter(e => e.t === "turn" && e.status === "completed");
  expect(completed).toHaveLength(1);
  expect(completed[0].turnId).toBe("t2");
  expect(events.some(e => e.t === "turn" && e.status === "interrupted")).toBe(false);
  expect(events.some(e => e.t === "agent" && e.turnId === "t2" && e.msg?.type === "assistant")).toBe(true);
  expect(events.some(e => e.t === "agent" && e.turnId === "t2" && e.msg?.type === "assistant" && e.msg.message.content[0].text === "second done")).toBe(true);
});

test("Codex bridge steers the active turn with turn/steer and tags events with the new turn id", async () => {
  const bin = await fakeBin("codex", `#!/usr/bin/env python3
import sys, json, threading
lock = threading.Lock()
def out(o):
    with lock:
        sys.stdout.write(json.dumps(o)+"\\n"); sys.stdout.flush()
def respond(id, result): out({"jsonrpc":"2.0","id":id,"result":result})
for line in sys.stdin:
    line = line.strip()
    if not line: continue
    try: msg = json.loads(line)
    except Exception: continue
    if "id" in msg and "method" in msg:
        m, id = msg["method"], msg["id"]
        params = msg.get("params") or {}
        if m == "initialize": respond(id, {"userAgent":"codex/0.172.0"})
        elif m == "thread/start": respond(id, {"thread":{"id":"thr-1"}})
        elif m == "turn/start":
            respond(id, {"turn":{"id":"turn-1"}})
            out({"jsonrpc":"2.0","method":"turn/started","params":{"threadId":"thr-1","turn":{"id":"turn-1","status":"inProgress","items":[]}}})
            out({"jsonrpc":"2.0","method":"item/agentMessage/delta","params":{"threadId":"thr-1","turnId":"turn-1","itemId":"m1","delta":"first"}})
        elif m == "turn/steer":
            if params.get("expectedTurnId") != "turn-1":
                out({"jsonrpc":"2.0","id":id,"error":{"code":-32000,"message":"wrong turn"}})
                continue
            respond(id, {"turnId":"turn-1"})
            out({"jsonrpc":"2.0","method":"item/agentMessage/delta","params":{"threadId":"thr-1","turnId":"turn-1","itemId":"m2","delta":"steered"}})
            out({"jsonrpc":"2.0","method":"turn/completed","params":{"threadId":"thr-1","turn":{"id":"turn-1","status":"completed","items":[]}}})
`);
  let steered = false;
  let sawSteerMethod = false;
  const events = await runBridge("codex", bin, (ev, fifo) => {
    if (ev.t === "ready") send(fifo, { cmd: "user", turnId: "c1", text: "first", attachments: [], model: "gpt-test", effort: "high", permissionMode: "acceptEdits" });
    if (!steered && ev.t === "notify" && ev.method === "item/agentMessage/delta") {
      steered = true;
      send(fifo, { cmd: "steer", turnId: "c2", text: "second", attachments: [] });
    }
    if (ev.t === "turn" && ev.status === "completed") send(fifo, { cmd: "stop" });
  });
  expect(steered).toBe(true);
  const steeredEvent = events.find(e => e.t === "notify" && e.params?.itemId === "m2");
  expect(steeredEvent?.turnId).toBe("c2");
  expect(events.some(e => e.t === "notify" && e.method === "item/agentMessage/delta" && e.turnId === "c2" && e.params?.delta === "steered")).toBe(true);
  const completed = events.find(e => e.t === "turn" && e.status === "completed");
  expect(completed?.turnId).toBe("c2");
  expect(events.some(e => e.t === "turn" && e.status === "failed")).toBe(false);
});

test("REMOTE_WAIT_SCRIPT returns only complete new lines and waits for output", async () => {
  const dir = await mkdtemp(join(tmpdir(), "herdr-wait-test-"));
  const file = join(dir, "out.log");
  await writeFile(file, "");
  const started = Date.now();
  const proc = Bun.spawn(["python3", "-c", REMOTE_WAIT_SCRIPT, file, "0", "2"], { stdout: "pipe", stderr: "pipe" });
  await new Promise(res => setTimeout(res, 120));
  await writeFile(file, "one\ntwo\npartial 你好\n");
  const code = await proc.exited;
  const out = await new Response(proc.stdout).text();
  expect(code).toBe(0);
  expect(Date.now() - started).toBeGreaterThanOrEqual(100);
  expect(out).toBe("one\ntwo\npartial 你好\n");
  const offset = Buffer.byteLength(out, "utf8");
  const after = Bun.spawnSync(["python3", "-c", REMOTE_WAIT_SCRIPT, file, String(offset), "0.05"]);
  expect(after.exitCode).toBe(0);
  expect(after.stdout.toString()).toBe("");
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
  const turn = events.find(e => e.t === "turn" && e.status === "failed");
  expect(turn).toBeDefined();
  expect(turn.status).toBe("failed");
  expect(turn.error).toContain("Provider returned no reply");
  expect(turn.error).toContain("subtype=success");
  expect(turn.error).toContain("api key helper failed");
});


test("terminal runner writes structured events to its log and a readable trace with OSC 7501 status", async () => {
  const argsFile = join(await mkdtemp(join(tmpdir(), "herdr-chat-args-")), "args.txt");
  const bin = await fakeBin("claude", `#!/usr/bin/env python3
import sys, json, os
args = sys.argv[1:]
open(os.environ["FAKE_ARGS"], "a").write(" ".join(args) + "\\n")
out = lambda o: (sys.stdout.write(json.dumps(o) + "\\n"), sys.stdout.flush())
out({"type":"system","subtype":"init","session_id":"sess-term","model":"claude-test"})
n = 0
for line in sys.stdin:
    line = line.strip()
    if not line: continue
    try: msg = json.loads(line)
    except Exception: continue
    if msg.get("type") != "user": continue
    n += 1
    out({"type":"assistant","session_id":"sess-term","message":{"id":"m%d" % n,"model":"claude-test","content":[{"type":"text","text":"Reply %d" % n}]}})
    out({"type":"result","subtype":"success","session_id":"sess-term","result":"Reply %d" % n,"duration_ms":5})
    sys.exit(0)
`);
  const dir = await mkdtemp(join(tmpdir(), "herdr-chat-run-"));
  const fifo = join(dir, "in.fifo");
  const log = join(dir, "events.log");
  const proc = Bun.spawn(["python3", "-u", "-c", BRIDGE_SCRIPT, "claude", bin, "", "", "acceptEdits", "", fifo, log], {
    stdout: "pipe", stderr: "pipe", env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, FAKE_ARGS: argsFile },
  });
  let stdout = "";
  (async () => {
    const reader = proc.stdout.getReader();
    const dec = new TextDecoder();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      stdout += dec.decode(value, { stream: true });
    }
  })();
  const waitFor = async (fn: () => Promise<boolean>, ms = 8000) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (await fn()) return;
      await new Promise(r => setTimeout(r, 40));
    }
    throw new Error("timed out; stdout=" + stdout);
  };
  const logText = async () => readFile(log, "utf8").catch(() => "");
  await waitFor(async () => (await logText()).includes('"t": "ready"') || (await logText()).includes('"t":"ready"'));
  expect(stdout).toContain("\x1b]7501;state=idle:app=claude-code");

  send(fifo, { cmd: "user", threadId: "thread-a", text: "hello", attachments: [] });
  await waitFor(async () => (await logText()).includes('"status": "completed"') || (await logText()).includes('"status":"completed"'));
  const events = (await logText()).trim().split("\n").map(l => JSON.parse(l));
  expect(events.find(e => e.t === "session" && e.threadId === "thread-a")?.sessionId).toBe("sess-term");
  expect(events.some(e => e.t === "turn" && e.status === "completed" && e.threadId === "thread-a")).toBe(true);
  expect(stdout).toContain("state=working");
  expect(stdout).toContain("you: hello");
  expect(stdout).toContain("claude: Reply 1");
  expect(stdout).toContain("turn completed");

  // After the provider exits, the runner stays alive for the next message and resumes the session.
  await waitFor(async () => (await logText()).includes('"t": "exit"') || (await logText()).includes('"t":"exit"'));
  send(fifo, { cmd: "user", threadId: "thread-a", text: "again", attachments: [] });
  await waitFor(async () => (await logText()).split("completed").length >= 3);
  const starts = (await readFile(argsFile, "utf8")).trim().split("\n");
  expect(starts.length).toBeGreaterThanOrEqual(2);
  expect(starts[1]).toContain("--resume sess-term");
  proc.kill();
}, 15000);

test("Claude bridge survives multiple rapid steers without getting stuck suppressing the final reply", async () => {
  const bin = await fakeBin("claude", `#!/usr/bin/env python3
import sys, json, threading, time
lock = threading.Lock()
def out(o):
    with lock:
        sys.stdout.write(json.dumps(o)+"\\n"); sys.stdout.flush()
state = {"stop": threading.Event(), "worker": None}
def respond_text(text, stop):
    for i in range(4):
        time.sleep(0.06)
        if stop.is_set():
            out({"type":"result","subtype":"error_during_execution","is_error":True,"session_id":"sess-multi","result":""})
            return
        out({"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":text[:1]}}})
    out({"type":"assistant","session_id":"sess-multi","message":{"id":"m-"+text,"model":"claude-test","content":[{"type":"text","text":"Reply:"+text}]}})
    out({"type":"result","subtype":"success","session_id":"sess-multi","result":"Reply:"+text,"num_turns":1,"duration_ms":10})
for line in sys.stdin:
    line = line.strip()
    if not line: continue
    try: msg = json.loads(line)
    except Exception: continue
    typ = msg.get("type")
    if typ == "control_request" and (msg.get("request") or {}).get("subtype") == "interrupt":
        state["stop"].set()
        if state["worker"] is not None:
            state["worker"].join(timeout=2)
            state["worker"] = None
        out({"type":"control_response","response":{"subtype":"success","request_id":msg.get("request_id"),"response":{}}})
        continue
    if typ == "user":
        text = msg["message"]["content"][0]["text"]
        ev = threading.Event()
        state["stop"] = ev
        t = threading.Thread(target=respond_text, args=(text, ev), daemon=True)
        state["worker"] = t
        t.start()
`);
  let step = 0;
  const events = await runBridge("claude", bin, (ev, fifo) => {
    if (ev.t === "ready" && step === 0) {
      step = 1;
      send(fifo, { cmd: "user", turnId: "t1", text: "first", attachments: [] });
    } else if (ev.t === "agent" && ev.turnId === "t1" && step === 1) {
      step = 2;
      send(fifo, { cmd: "steer", turnId: "t2", text: "second", attachments: [] });
      send(fifo, { cmd: "steer", turnId: "t3", text: "third", attachments: [] });
      send(fifo, { cmd: "steer", turnId: "t4", text: "final", attachments: [] });
    } else if (ev.t === "turn" && ev.status === "completed" && ev.turnId === "t4") {
      send(fifo, { cmd: "stop" });
    }
  });
  const completed = events.filter(e => e.t === "turn" && e.status === "completed");
  expect(completed.some(e => e.turnId === "t4")).toBe(true);
  expect(events.some(e => e.t === "agent" && e.turnId === "t4" && e.msg?.type === "assistant" && e.msg.message.content[0].text === "Reply:final")).toBe(true);
}, 15000);

test("Claude bridge cancels pending prompts on interrupt/steer and omits --permission-mode when empty", async () => {
  const argsFile = join(await mkdtemp(join(tmpdir(), "herdr-chat-perm-")), "args.txt");
  const bin = await fakeBin("claude", `#!/usr/bin/env python3
import sys, json, os
open(os.environ["FAKE_ARGS"], "w").write(" ".join(sys.argv[1:]))
def out(o):
    sys.stdout.write(json.dumps(o)+"\\n"); sys.stdout.flush()
for line in sys.stdin:
    line = line.strip()
    if not line: continue
    try: msg = json.loads(line)
    except Exception: continue
    typ = msg.get("type")
    if typ == "user":
        text = msg["message"]["content"][0]["text"]
        if text == "ask":
            out({"type":"control_request","request_id":"req-99","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"ls"}}})
        else:
            out({"type":"assistant","session_id":"sess-p","message":{"id":"m2","model":"claude-test","content":[{"type":"text","text":"After steer"}]}})
            out({"type":"result","subtype":"success","session_id":"sess-p","result":"After steer","num_turns":1,"duration_ms":5})
    elif typ == "control_response":
        resp = (msg.get("response") or {}).get("response") or {}
        if resp.get("behavior") == "deny" and resp.get("interrupt"):
            out({"type":"result","subtype":"error_during_execution","is_error":True,"session_id":"sess-p","result":""})
`);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, FAKE_ARGS: argsFile };
  const proc = Bun.spawn(["python3", "-u", "-c", BRIDGE_SCRIPT, "claude", bin, "", "", "", ""], {
    stdin: "pipe", stdout: "pipe", stderr: "pipe", env,
  });
  const events: any[] = [];
  let fifo = "";
  let steered = false;
  const reader = proc.stdout.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const ev = JSON.parse(line);
      events.push(ev);
      if (ev.t === "ready") {
        fifo = ev.fifo;
        send(fifo, { cmd: "user", turnId: "t1", text: "ask", attachments: [] });
      } else if (ev.t === "prompt" && !steered) {
        steered = true;
        send(fifo, { cmd: "steer", turnId: "t2", text: "continue", attachments: [] });
      } else if (ev.t === "turn" && ev.status === "completed" && ev.turnId === "t2") {
        send(fifo, { cmd: "stop" });
      } else if (ev.t === "exit") {
        proc.kill();
        break;
      }
    }
    if (events.some(e => e.t === "exit")) break;
  }
  proc.kill();
  expect(events.some(e => e.t === "resolved" && e.id === "p-req-99")).toBe(true);
  expect(events.some(e => e.t === "turn" && e.status === "completed" && e.turnId === "t2")).toBe(true);
  const cliArgs = await readFile(argsFile, "utf8");
  expect(cliArgs).not.toContain("--permission-mode");
  expect(cliArgs).not.toContain("--dangerously-skip-permissions");
}, 15000);

test("runner supports eager start, preserves set_permission_mode across restarts, and tags client-stopped exits", async () => {
  const argsFile = join(await mkdtemp(join(tmpdir(), "herdr-chat-runner-")), "args.txt");
  const bin = await fakeBin("claude", `#!/usr/bin/env python3
import sys, json, os
open(os.environ["FAKE_ARGS"], "a").write(" ".join(sys.argv[1:]) + "\\n")
out = lambda o: (sys.stdout.write(json.dumps(o) + "\\n"), sys.stdout.flush())
out({"type":"system","subtype":"init","session_id":"sess-eager","model":"claude-test"})
for line in sys.stdin:
    line = line.strip()
    if not line: continue
    try: msg = json.loads(line)
    except Exception: continue
    if msg.get("type") == "user":
        out({"type":"assistant","session_id":"sess-eager","message":{"id":"m1","model":"claude-test","content":[{"type":"text","text":"OK"}]}})
        out({"type":"result","subtype":"success","session_id":"sess-eager","result":"OK","duration_ms":5})
`);
  const dir = await mkdtemp(join(tmpdir(), "herdr-chat-eager-"));
  const fifo = join(dir, "in.fifo");
  const log = join(dir, "events.log");
  const proc = Bun.spawn(["python3", "-u", "-c", BRIDGE_SCRIPT, "claude", bin, "", "", "acceptEdits", "", fifo, log], {
    stdout: "pipe", stderr: "pipe", env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, FAKE_ARGS: argsFile },
  });
  const logText = async () => readFile(log, "utf8").catch(() => "");
  const waitFor = async (fn: () => Promise<boolean>, ms = 8000) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (await fn()) return;
      await new Promise(r => setTimeout(r, 40));
    }
    throw new Error("timed out; log=" + await logText());
  };
  await waitFor(async () => (await logText()).includes('"ready"'));
  send(fifo, { cmd: "start", threadId: "th-1" });
  await waitFor(async () => (await logText()).includes('"sess-eager"'));
  send(fifo, { cmd: "set_permission_mode", threadId: "th-1", mode: "plan" });
  send(fifo, { cmd: "stop", threadId: "th-1" });
  await waitFor(async () => (await logText()).includes('"stopped": true') || (await logText()).includes('"stopped":true'));
  send(fifo, { cmd: "user", threadId: "th-1", turnId: "t1", text: "go", attachments: [] });
  await waitFor(async () => (await logText()).includes('"completed"'));
  const starts = (await readFile(argsFile, "utf8")).trim().split("\n");
  expect(starts.length).toBeGreaterThanOrEqual(2);
  expect(starts[1]).toContain("--permission-mode plan");
  expect(starts[1]).toContain("--resume sess-eager");
  proc.kill();
}, 15000);

test("loginShellArgv preserves empty string arguments and spaces across shells", () => {
  const argv = loginShellArgv(["python3", "-c", "import json,sys; print(json.dumps(sys.argv[1:]))", "claude", "/tmp/my dir", "", "max", "", "/tmp/in.fifo"]);
  const r = Bun.spawnSync(argv, { env: { ...process.env, SHELL: "/bin/sh" } });
  expect(r.exitCode).toBe(0);
  const lastLine = r.stdout.toString().trim().split(/\r?\n/).pop()!;
  expect(JSON.parse(lastLine)).toEqual(["claude", "/tmp/my dir", "", "max", "", "/tmp/in.fifo"]);
});

test("RUNNER_SYNC_SCRIPT replays a turn compactly and reports exact EOF byte offset", async () => {
  const dir = await mkdtemp(join(tmpdir(), "herdr-sync-test-"));
  const log = join(dir, "events.log");
  const lines = [
    JSON.stringify({ t: "ready", fifo: "/tmp/in.fifo", threadId: "default" }),
    JSON.stringify({ t: "session", sessionId: "sess-1", threadId: "th-1" }),
    JSON.stringify({ t: "turn", status: "started", turnId: "a-old", threadId: "th-1" }),
    JSON.stringify({ t: "turn", status: "completed", turnId: "a-old", threadId: "th-1" }),
    JSON.stringify({ t: "turn", status: "started", turnId: "a-live", threadId: "th-1" }),
    JSON.stringify({ t: "agent", provider: "claude", turnId: "a-live", threadId: "th-1", msg: { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "stale delta" } } } }),
    JSON.stringify({ t: "agent", provider: "claude", turnId: "a-live", threadId: "th-1", msg: { type: "assistant", message: { id: "m1", model: "claude-test", content: [{ type: "tool_use", id: "tu1", name: "Bash", input: { command: "ls" } }] } } }),
    JSON.stringify({ t: "agent", provider: "claude", turnId: "a-live", threadId: "th-1", msg: { type: "user", tool_use_result: "x".repeat(50000), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu1", content: "y".repeat(5000) }] } } }),
    JSON.stringify({ t: "agent", provider: "claude", turnId: "a-live", threadId: "th-1", msg: { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "live tail" } } } }),
  ];
  const raw = lines.join("\n") + "\n";
  await writeFile(log, raw);
  const r = Bun.spawnSync(["python3", "-c", RUNNER_SYNC_SCRIPT, log, "th-1", "a-live"]);
  expect(r.exitCode).toBe(0);
  const out = r.stdout.toString().trim().split("\n").map(l => JSON.parse(l));
  expect(out[0]).toEqual({ t: "ready", fifo: "/tmp/in.fifo" });
  expect(out[1]).toEqual({ t: "session", sessionId: "sess-1", threadId: "th-1" });
  expect(out.at(-1)).toEqual({ t: "__sync_offset__", offset: Buffer.byteLength(raw, "utf8") });
  // Stale stream_event before last assistant was compacted out; live tail after last assistant was kept.
  expect(out.some(e => e.msg?.event?.delta?.text === "stale delta")).toBe(false);
  expect(out.some(e => e.msg?.event?.delta?.text === "live tail")).toBe(true);
  // Huge tool_use_result was stripped and tool_result content was truncated.
  const userEv = out.find(e => e.msg?.type === "user");
  expect(userEv.msg.tool_use_result).toBeUndefined();
  expect(userEv.msg.message.content[0].content.length).toBeLessThan(2100);
});
