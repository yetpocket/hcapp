// External terminal agent discovery & safe takeover (modeled on Persona's
// claudebg.go / claude_takeover.go / claude_takeover_writer.go).
//
// Discovers live interactive Claude Code (and Codex CLI) processes running in
// terminals outside herdr-core (e.g. mosh, SSH, tmux, iTerm, Ghostty, herdr v1)
// on this computer and connected remote machines, shows them in the Agents
// sidebar, and safely stops the original CLI process (verified by PID +
// kernel start mark) before resuming the exact session inside herdr-core.

import { div, image, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { closeOverlay, exec, home, run, setShared, shared, spaces } from "herdr";

const REFRESH_KEY = "externalAgents.refresh";
export const EXTERNAL_AGENT_KEY = "external.preview";

export const DISCOVER_SCRIPT = String.raw`
import json, os, re, shlex, subprocess, sys
from datetime import datetime

def is_claude_argv(argv):
    if not argv:
        return False
    b = os.path.basename(argv[0]).lower()
    if b in ("claude", "claude.exe"):
        return True
    if b in ("node", "nodejs", "bun") and len(argv) > 1:
        return "claude" in os.path.basename(argv[1]).lower()
    return False

def is_codex_argv(argv):
    if not argv:
        return False
    b = os.path.basename(argv[0]).lower()
    if b in ("codex", "codex.exe"):
        rest = argv[1:]
    elif b in ("node", "nodejs", "bun") and len(argv) > 1 and os.path.basename(argv[1]).lower() in ("codex", "codex.js", "codex.mjs", "codex.cjs"):
        rest = argv[2:]
    else:
        return False
    for a in rest:
        if a == "--":
            break
        if a.startswith("-"):
            continue
        if a in ("app-server", "exec", "mcp-server", "mcp", "sandbox", "debug", "cloud", "login", "logout", "completion", "features"):
            return False
        break
    return True

def is_print_mode(argv):
    for a in argv[1:]:
        if a == "--":
            break
        if a in ("-p", "--print"):
            return True
    return False

def extract_claude_flags(argv):
    flags = []
    seen_val = set()
    i = 1
    while i < len(argv):
        a = argv[i]
        if a == "--":
            break
        if a == "--dangerously-skip-permissions":
            if a not in flags:
                flags.append(a)
        elif a in ("--model", "--permission-mode", "--effort") and i + 1 < len(argv) and not argv[i + 1].startswith("-"):
            if a not in seen_val:
                seen_val.add(a)
                flags.extend([a, argv[i + 1]])
            i += 1
        elif a.startswith(("--model=", "--permission-mode=", "--effort=")):
            k, v = a.split("=", 1)
            if v and k not in seen_val:
                seen_val.add(k)
                flags.extend([k, v])
        i += 1
    return flags

def extract_codex_flags(argv):
    flags = []
    i = 1
    while i < len(argv):
        a = argv[i]
        if a == "--":
            break
        if a in ("--full-auto", "--dangerously-bypass-approvals-and-sandbox"):
            if a not in flags:
                flags.append(a)
        elif a in ("-m", "--model", "-s", "--sandbox", "-a", "--ask-for-approval") and i + 1 < len(argv):
            flags.extend([a, argv[i + 1]])
            i += 1
        elif a.startswith(("--model=", "--sandbox=", "--ask-for-approval=")):
            k, v = a.split("=", 1)
            if v:
                flags.extend([k, v])
        i += 1
    return flags

def encode_project(path):
    return re.sub(r"[^A-Za-z0-9]", "-", path)

def find_claude_transcript(config_dir, cwd, sid):
    seen = set()
    for d in (cwd, os.path.realpath(cwd)):
        if d in seen:
            continue
        seen.add(d)
        p = os.path.join(config_dir, "projects", encode_project(d), sid + ".jsonl")
        if os.path.isfile(p):
            return p
    return ""

def read_claude_title(path):
    if not path or not os.path.isfile(path):
        return "", ""
    try:
        size = os.path.getsize(path)
        with open(path, "rb") as f:
            if size > 131072:
                f.seek(size - 131072)
                f.readline()
            data = f.read().decode("utf-8", "ignore")
        title = ""
        last_prompt = ""
        for line in data.splitlines():
            if not line or ('"custom-title"' not in line and '"ai-title"' not in line and '"agent-name"' not in line and '"last-prompt"' not in line):
                continue
            try:
                obj = json.loads(line)
            except Exception:
                continue
            t = obj.get("type")
            if t == "custom-title" and obj.get("customTitle"):
                title = str(obj["customTitle"]).strip()
            elif t == "ai-title" and obj.get("aiTitle"):
                title = str(obj["aiTitle"]).strip()
            elif t == "agent-name" and obj.get("agentName"):
                title = str(obj["agentName"]).strip()
            elif t == "last-prompt" and obj.get("lastPrompt"):
                raw = str(obj["lastPrompt"]).strip()
                if raw and not raw.startswith("<"):
                    first_line = raw.splitlines()[0].strip()
                    if first_line:
                        last_prompt = first_line[:60]
        return title, last_prompt
    except Exception:
        return "", ""

def parse_lstart_ms(s):
    try:
        dt = datetime.strptime(" ".join(s.split()), "%a %b %d %H:%M:%S %Y")
        return int(dt.timestamp() * 1000)
    except Exception:
        return 0

def read_darwin_ps(pids):
    if not pids:
        return {}, {}
    pid_arg = ",".join(str(p) for p in pids)
    info = {}
    env_map = {}
    try:
        res = subprocess.run(["ps", "-p", pid_arg, "-o", "pid=,lstart=,command="], capture_output=True, text=True, timeout=5)
        for line in res.stdout.splitlines():
            line = line.strip()
            if not line:
                continue
            parts = line.split(None, 6)
            if len(parts) < 7:
                continue
            try:
                pid = int(parts[0])
            except ValueError:
                continue
            lstart = " ".join(parts[1:6])
            cmd = parts[6]
            try:
                argv = shlex.split(cmd)
            except Exception:
                argv = cmd.split()
            info[pid] = (lstart, argv)
    except Exception:
        pass
    try:
        res = subprocess.run(["ps", "eww", "-p", pid_arg, "-o", "pid=,command="], capture_output=True, text=True, timeout=5)
        for line in res.stdout.splitlines():
            line = line.strip()
            if not line:
                continue
            parts = line.split(None, 1)
            if len(parts) < 2:
                continue
            try:
                pid = int(parts[0])
            except ValueError:
                continue
            blob = parts[1]
            env = {}
            for key in ("HC_TERMINAL_ID", "HERDR_PANE_ID", "PERSONA_ASSISTANT", "JARVIS_ASSISTANT"):
                m = re.search(r"(?:^|\s)" + key + r"=(\S+)", blob)
                if m:
                    env[key] = m.group(1)
            env_map[pid] = env
    except Exception:
        pass
    return info, env_map

def read_linux_proc(pid):
    try:
        stat = open(f"/proc/{pid}/stat", "r", encoding="utf-8", errors="ignore").read()
        proc_start = stat.rsplit(")", 1)[1].split()[19]
        raw_cmd = open(f"/proc/{pid}/cmdline", "rb").read().decode("utf-8", "ignore")
        argv = [x for x in raw_cmd.split("\0") if x]
        env = {}
        try:
            raw_env = open(f"/proc/{pid}/environ", "rb").read().decode("utf-8", "ignore")
            for item in raw_env.split("\0"):
                if "=" in item:
                    k, v = item.split("=", 1)
                    if k in ("HC_TERMINAL_ID", "HERDR_PANE_ID", "PERSONA_ASSISTANT", "JARVIS_ASSISTANT", "CLAUDE_CONFIG_DIR", "CODEX_HOME"):
                        env[k] = v
        except Exception:
            pass
        return proc_start, argv, env
    except Exception:
        return "", [], {}

def discover_claude():
    config_dir = os.environ.get("CLAUDE_CONFIG_DIR") or os.path.join(os.path.expanduser("~"), ".claude")
    sess_dir = os.path.join(config_dir, "sessions")
    if not os.path.isdir(sess_dir):
        return []
    candidates = []
    for name in sorted(os.listdir(sess_dir)):
        if not name.endswith(".json"):
            continue
        try:
            pid = int(name[:-5])
        except ValueError:
            continue
        if pid <= 1:
            continue
        try:
            os.kill(pid, 0)
        except OSError:
            continue
        fpath = os.path.join(sess_dir, name)
        try:
            if os.path.getsize(fpath) > 131072:
                continue
            with open(fpath, "r", encoding="utf-8") as f:
                c = json.load(f)
        except Exception:
            continue
        if not isinstance(c, dict):
            continue
        sid = str(c.get("sessionId") or "").strip()
        cwd = str(c.get("cwd") or "").strip()
        if not sid or not re.match(r"^[A-Za-z0-9._-]+$", sid):
            continue
        if not cwd or not os.path.isdir(cwd):
            continue
        if c.get("spare") or c.get("parkedJobId"):
            continue
        if str(c.get("kind") or "") not in ("", "interactive"):
            continue
        if str(c.get("entrypoint") or "") != "cli":
            continue
        candidates.append((pid, c))

    if not candidates:
        return []

    is_linux = sys.platform.startswith("linux")
    darwin_info, darwin_env = ({}, {}) if is_linux else read_darwin_ps([p for p, _ in candidates])

    out = []
    status_map = {"busy": "working", "waiting": "blocked", "idle": "idle", "shell": "idle"}
    for pid, c in candidates:
        sid = str(c.get("sessionId")).strip()
        cwd = str(c.get("cwd")).strip()
        started_at = int(c.get("startedAt") or 0)
        if is_linux:
            proc_start, argv, env = read_linux_proc(pid)
            if not proc_start or not is_claude_argv(argv) or is_print_mode(argv):
                continue
            if c.get("procStart") and str(c["procStart"]) != proc_start:
                continue
        else:
            pair = darwin_info.get(pid)
            if not pair:
                continue
            proc_start, argv = pair
            env = darwin_env.get(pid, {})
            if not proc_start or not is_claude_argv(argv) or is_print_mode(argv):
                continue
            lstart_ms = parse_lstart_ms(proc_start)
            if started_at > 0 and lstart_ms > 0 and lstart_ms > started_at + 10000:
                continue
        if env.get("PERSONA_ASSISTANT") == "1" or env.get("JARVIS_ASSISTANT") == "1":
            continue
        tp = find_claude_transcript(config_dir, cwd, sid)
        t_title, last_prompt = read_claude_title(tp)
        reg_name = str(c.get("name") or "").strip()
        explicit_name = reg_name if str(c.get("nameSource") or "") != "derived" else ""
        title = t_title or explicit_name or last_prompt or reg_name or os.path.basename(cwd.rstrip("/")) or cwd
        raw_status = str(c.get("status") or "").lower()
        out.append({
            "provider": "claude",
            "pid": pid,
            "procStart": proc_start,
            "sessionId": sid,
            "cwd": cwd,
            "title": title,
            "status": status_map.get(raw_status, "idle"),
            "startedAt": started_at,
            "transcriptPath": tp,
            "configDir": config_dir,
            "flags": extract_claude_flags(argv),
            "hcTerminalId": env.get("HC_TERMINAL_ID", ""),
            "hasHerdrPane": bool(env.get("HERDR_PANE_ID")),
        })
    return out

def discover_codex():
    if not sys.platform.startswith("linux"):
        return []
    codex_home = os.environ.get("CODEX_HOME") or os.path.join(os.path.expanduser("~"), ".codex")
    sessions_prefix = os.path.realpath(os.path.join(codex_home, "sessions"))
    if not os.path.isdir(sessions_prefix):
        return []
    out = []
    uuid_re = re.compile(r"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$", re.I)
    for entry in os.listdir("/proc"):
        if not entry.isdigit():
            continue
        pid = int(entry)
        if pid <= 1:
            continue
        proc_start, argv, env = read_linux_proc(pid)
        if not proc_start or not is_codex_argv(argv):
            continue
        if env.get("PERSONA_ASSISTANT") == "1" or env.get("JARVIS_ASSISTANT") == "1":
            continue
        try:
            cwd = os.readlink(f"/proc/{pid}/cwd")
        except Exception:
            continue
        if not cwd or not os.path.isdir(cwd):
            continue
        tp = ""
        sid = ""
        fd_dir = f"/proc/{pid}/fd"
        try:
            for fd in os.listdir(fd_dir):
                try:
                    target = os.readlink(os.path.join(fd_dir, fd))
                except Exception:
                    continue
                if target.startswith(sessions_prefix) and target.endswith(".jsonl"):
                    m = uuid_re.search(target)
                    if m:
                        tp = target
                        sid = m.group(1)
                        break
        except Exception:
            continue
        if not sid:
            continue
        title = os.path.basename(cwd.rstrip("/")) or cwd
        out.append({
            "provider": "codex",
            "pid": pid,
            "procStart": proc_start,
            "sessionId": sid,
            "cwd": cwd,
            "title": title,
            "status": "idle",
            "startedAt": 0,
            "transcriptPath": tp,
            "configDir": codex_home,
            "flags": extract_codex_flags(argv),
            "hcTerminalId": env.get("HC_TERMINAL_ID", ""),
            "hasHerdrPane": bool(env.get("HERDR_PANE_ID")),
        })
    return out

result = discover_claude() + discover_codex()
print(json.dumps(result, ensure_ascii=False))
`;

// Safely stops an external terminal agent after re-verifying PID, kernel start
// mark, session registry and command identity, then waits for exit & transcript
// flush before returning `{ ok: true }`.
export const TAKEOVER_STOP_SCRIPT = String.raw`
import json, os, shlex, signal, subprocess, sys, time

provider = sys.argv[1]
pid = int(sys.argv[2])
expected_start = sys.argv[3]
session_id = sys.argv[4]
transcript_path = sys.argv[5]
config_dir = sys.argv[6]

def fail(code, message):
    print(json.dumps({"ok": False, "code": code, "message": message}, ensure_ascii=False))
    sys.exit(0)

def alive(p):
    try:
        os.kill(p, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True

def current_proc(p):
    if sys.platform.startswith("linux"):
        try:
            stat = open(f"/proc/{p}/stat", "r", encoding="utf-8", errors="ignore").read()
            start = stat.rsplit(")", 1)[1].split()[19]
            raw = open(f"/proc/{p}/cmdline", "rb").read().decode("utf-8", "ignore")
            argv = [x for x in raw.split("\0") if x]
            return start, argv
        except Exception:
            return "", []
    try:
        res = subprocess.run(["ps", "-p", str(p), "-o", "lstart=,command="], capture_output=True, text=True, timeout=5)
        line = res.stdout.strip()
        if not line:
            return "", []
        parts = line.split(None, 5)
        if len(parts) < 6:
            return "", []
        start = " ".join(parts[0:5])
        try:
            argv = shlex.split(parts[5])
        except Exception:
            argv = parts[5].split()
        return start, argv
    except Exception:
        return "", []

def matches_provider(argv):
    if not argv:
        return False
    b = os.path.basename(argv[0]).lower()
    if provider == "claude":
        if b in ("claude", "claude.exe"):
            return True
        return b in ("node", "nodejs", "bun") and len(argv) > 1 and "claude" in os.path.basename(argv[1]).lower()
    if provider == "codex":
        if b in ("codex", "codex.exe"):
            return True
        return b in ("node", "nodejs", "bun") and len(argv) > 1 and os.path.basename(argv[1]).lower() in ("codex", "codex.js", "codex.mjs", "codex.cjs")
    return False

def settle_transcript(path):
    if not path or not os.path.isfile(path):
        return
    deadline = time.monotonic() + 3.0
    last = None
    stable_since = None
    while time.monotonic() < deadline:
        try:
            st = os.stat(path)
            sig = (st.st_size, st.st_mtime_ns)
        except OSError:
            return
        if sig == last:
            if stable_since is None:
                stable_since = time.monotonic()
            elif time.monotonic() - stable_since >= 0.3:
                return
        else:
            last = sig
            stable_since = time.monotonic()
        time.sleep(0.1)

if pid <= 1:
    fail("invalid", "无效的进程 PID。")

if not alive(pid):
    settle_transcript(transcript_path)
    print(json.dumps({"ok": True, "alreadyExited": True}))
    sys.exit(0)

cur_start, cur_argv = current_proc(pid)
if not cur_start or cur_start != expected_start or not matches_provider(cur_argv):
    fail("changed", "原进程已变化，未停止任何进程，请刷新后重试。")

if provider == "claude" and config_dir:
    reg = os.path.join(config_dir, "sessions", f"{pid}.json")
    if os.path.isfile(reg):
        try:
            with open(reg, "r", encoding="utf-8") as f:
                rec = json.load(f)
            if str(rec.get("sessionId") or "") != session_id:
                fail("changed", "原 Claude 会话已发生变化，未停止进程。")
        except Exception:
            fail("changed", "无法校验原 Claude 会话状态，已取消接管。")

try:
    os.kill(pid, signal.SIGTERM)
except ProcessLookupError:
    pass
except PermissionError:
    fail("permission", "没有权限停止原终端进程。")

deadline = time.monotonic() + 15.0
while time.monotonic() < deadline:
    if not alive(pid):
        break
    s, _ = current_proc(pid)
    if s and s != expected_start:
        break
    time.sleep(0.1)
else:
    fail("timeout", "原进程在 15 秒内未退出，为避免损坏会话已取消接管。")

settle_transcript(transcript_path)
print(json.dumps({"ok": True}))
`;

export function parseDiscoveredAgents(stdout, machine = null) {
  if (!stdout || typeof stdout !== "string") return [];
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  let rows;
  try {
    rows = JSON.parse(trimmed);
  } catch {
    const start = trimmed.lastIndexOf("[");
    if (start < 0) return [];
    try { rows = JSON.parse(trimmed.slice(start)); } catch { return []; }
  }
  if (!Array.isArray(rows)) return [];
  const out = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const pid = Number(row.pid);
    const sessionId = typeof row.sessionId === "string" ? row.sessionId.trim() : "";
    const cwd = typeof row.cwd === "string" ? row.cwd.trim() : "";
    const provider = row.provider === "codex" ? "codex" : "claude";
    if (!Number.isInteger(pid) || pid <= 1 || !sessionId || !cwd) continue;
    out.push({
      key: `${machine ?? "local"}:${provider}:${sessionId}:${pid}`,
      provider,
      machine: machine ?? null,
      pid,
      procStart: String(row.procStart ?? ""),
      sessionId,
      cwd,
      title: String(row.title ?? "").trim() || folderBasename(cwd) || sessionId.slice(0, 8),
      status: ["working", "blocked", "idle"].includes(row.status) ? row.status : "idle",
      startedAt: Number(row.startedAt) || 0,
      transcriptPath: String(row.transcriptPath ?? ""),
      configDir: String(row.configDir ?? ""),
      flags: Array.isArray(row.flags) ? row.flags.map(String) : [],
      hcTerminalId: String(row.hcTerminalId ?? ""),
      hasHerdrPane: Boolean(row.hasHerdrPane),
    });
  }
  return out;
}

// Identity of the session behind a discovered agent, independent of its PID:
// a supervisor (tmux/botmux and the like) may restart the same CLI with a new
// PID after it is stopped, and that should still count as the same agent.
export function externalSessionKey(agent) {
  const machine = agent?.machine ?? "";
  const provider = agent?.provider ?? "claude";
  if (agent?.sessionId) return `${machine}:${provider}:${agent.sessionId}`;
  return agent?.key ? `${machine}:${provider}:${agent.key}` : "";
}

export function folderBasename(cwd) {
  const clean = String(cwd ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
  if (!clean) return "";
  const idx = clean.lastIndexOf("/");
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

function resumedSessionId(argv) {
  if (!Array.isArray(argv)) return null;
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i] ?? "");
    if ((a === "--resume" || a === "resume") && i + 1 < argv.length) {
      const next = String(argv[i + 1] ?? "").trim();
      if (next && !next.startsWith("-")) return next;
    }
    if (a.startsWith("--resume=")) {
      const val = a.slice("--resume=".length).trim();
      if (val) return val;
    }
  }
  return null;
}

function machineOfAddress(address) {
  return typeof address === "string" && address.includes("/") ? address.split("/")[0] : null;
}

function localTerminalId(address) {
  return typeof address === "string" && address.includes("/") ? address.split("/").slice(1).join("/") : String(address ?? "");
}

// Excludes processes already managed by a live herdr-core terminal on the same
// machine (while keeping agents running inside nested herdr v1 panes or mosh/SSH/tmux).
export function filterExternalAgents(discovered, allTerminals = [], allAgents = []) {
  const liveByMachine = new Map();
  const add = (machine, pid, termId, resumedId) => {
    const k = machine ?? "";
    let set = liveByMachine.get(k);
    if (!set) {
      set = { pids: new Set(), termIds: new Set(), sessionIds: new Set() };
      liveByMachine.set(k, set);
    }
    if (Number.isInteger(pid) && pid > 1) set.pids.add(pid);
    if (termId) set.termIds.add(termId);
    if (resumedId) set.sessionIds.add(resumedId);
  };

  for (const t of allTerminals ?? []) {
    if (t?.state !== "live") continue;
    const m = machineOfAddress(t.address);
    const id = localTerminalId(t.address);
    const fgPid = Number(t.foreground?.pid);
    const rootPid = Number(t.pid);
    const resumed = resumedSessionId(t.foreground?.argv) ?? resumedSessionId(t.argv);
    add(m, fgPid, t.status ? id : "", resumed);
    add(m, rootPid, "", null);
  }
  for (const a of allAgents ?? []) {
    if (!a?.address) continue;
    add(machineOfAddress(a.address), 0, localTerminalId(a.address), null);
  }

  const seenSession = new Set();
  return (discovered ?? []).filter(agent => {
    const k = agent.machine ?? "";
    const managed = liveByMachine.get(k);
    if (managed) {
      if (managed.pids.has(agent.pid)) return false;
      if (managed.sessionIds.has(agent.sessionId)) return false;
      if (agent.hcTerminalId && !agent.hasHerdrPane && managed.termIds.has(agent.hcTerminalId)) return false;
    }
    const dedup = `${k}:${agent.provider}:${agent.sessionId}`;
    if (seenSession.has(dedup)) return false;
    seenSession.add(dedup);
    return true;
  });
}

export function buildResumeArgv(agent) {
  const flags = Array.isArray(agent?.flags) ? agent.flags.filter(Boolean) : [];
  if (agent?.provider === "codex") {
    return ["codex", ...flags, "resume", agent.sessionId];
  }
  return ["claude", ...flags, "--resume", agent.sessionId];
}

function normalizeDir(path) {
  return String(path ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
}

export function openTakenOverInHc(agent, allSpaces = [], runCmd = run) {
  const argv = buildResumeArgv(agent);
  const targetMachine = agent.machine ?? null;
  const targetDir = normalizeDir(agent.cwd);
  const matchingSpace = (allSpaces ?? []).find(
    s => (s.machine ?? null) === targetMachine && normalizeDir(s.folder) === targetDir,
  );
  if (matchingSpace) {
    runCmd("tab.new", {
      space: matchingSpace.id,
      folder: agent.cwd,
      name: agent.title,
      argv,
    });
    return { kind: "tab.new", space: matchingSpace.id, argv };
  }
  runCmd("space.new", {
    machine: targetMachine ?? "",
    folder: agent.cwd,
    name: folderBasename(agent.cwd) || agent.title,
    tab: agent.title,
    argv,
  });
  return { kind: "space.new", machine: targetMachine ?? "", argv };
}

export async function discoverMachineExternalAgents(machine, execFn = exec) {
  try {
    const opts = machine ? { on: machine, timeout: 8000 } : { timeout: 8000 };
    const r = await execFn("python3", ["-c", DISCOVER_SCRIPT, "external-agents-discover"], opts);
    if (!r || r.code !== 0) return [];
    return parseDiscoveredAgents(r.stdout, machine);
  } catch {
    return [];
  }
}

export async function discoverAllExternalAgents({ machineNames = [], allTerminals = [], allAgents = [], execFn = exec }) {
  const targets = [null, ...new Set((machineNames ?? []).filter(Boolean))];
  const batches = await Promise.all(targets.map(m => discoverMachineExternalAgents(m, execFn)));
  const combined = batches.flat();
  const filtered = filterExternalAgents(combined, allTerminals, allAgents);
  filtered.sort((a, b) => {
    const rank = { blocked: 3, working: 2, idle: 1 };
    return (rank[b.status] ?? 0) - (rank[a.status] ?? 0)
      || (b.startedAt - a.startedAt)
      || a.title.localeCompare(b.title);
  });
  return filtered;
}

export async function stopExternalAgent(agent, execFn = exec) {
  const opts = agent.machine ? { on: agent.machine, timeout: 25000 } : { timeout: 25000 };
  const args = [
    "-c",
    TAKEOVER_STOP_SCRIPT,
    agent.provider,
    String(agent.pid),
    agent.procStart || "",
    agent.sessionId,
    agent.transcriptPath || "",
    agent.configDir || "",
  ];
  let r;
  try {
    r = await execFn("python3", args, opts);
  } catch (e) {
    return { ok: false, code: "exec_error", message: `无法连接${agent.machine ? ` ${agent.machine}` : "本机"}停止原进程：${String(e)}` };
  }
  if (!r) return { ok: false, code: "exec_error", message: "停止原进程失败：无响应。" };
  const raw = (r.stdout ?? "").trim();
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") return parsed;
  } catch {}
  return {
    ok: false,
    code: "exec_error",
    message: (r.stderr || r.stdout || `停止原进程失败 (exit ${r.code})`).trim(),
  };
}

export function externalAgentIcon(provider, size) {
  const path = provider === "codex" ? "icons/codex.svg" : "icons/claude.svg";
  return image(path).size(size).flex_none();
}

export function signalExternalAgentsRefresh() {
  setShared(REFRESH_KEY, (Number(shared(REFRESH_KEY)) || 0) + 1);
}

export function externalAgentsRefreshToken() {
  return Number(shared(REFRESH_KEY)) || 0;
}

function formatDialogPath(cwd, machine) {
  if (!cwd) return "";
  const norm = cwd.replace(/\\/g, "/");
  const baseHome = machine
    ? shared("machines.homes")?.[machine]
    : (typeof home === "function" ? home() : "");
  const h = (baseHome ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
  if (h && norm === h) return "~";
  if (h && norm.startsWith(h + "/")) return "~" + norm.slice(h.length);
  return norm;
}

export class TakeoverDialog {
  constructor(options, cx) {
    this.overlay = options.overlay;
    this.agent = options.agent ?? null;
    this.busy = false;
    this.error = null;
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  close() {
    closeOverlay(this.overlay);
  }

  confirm(cx) {
    if (this.busy || !this.agent) return;
    this.busy = true;
    this.error = null;
    cx.notify();
    const agent = this.agent;
    cx.spawn(async cx => {
      const res = await stopExternalAgent(agent);
      if (!res.ok) {
        this.busy = false;
        this.error = res.message || "接管失败，请重试。";
        signalExternalAgentsRefresh();
        cx.notify();
        return;
      }
      openTakenOverInHc(agent, spaces(), run);
      setShared(EXTERNAL_AGENT_KEY, null);
      run("layout.select", { stack: "work-mode", child: "main" });
      signalExternalAgentsRefresh();
      this.close();
    });
  }

  render(t) {
    const a = this.agent;
    if (!a) {
      return v_flex().size_full().p(18).bg(t.popover).text_color(t.muted).child("未找到待接管的终端 Agent。");
    }
    const machineLabel = a.machine ?? "This computer";
    const providerLabel = a.provider === "codex" ? "Codex" : "Claude Code";
    const isWorking = a.status === "working" || a.status === "blocked";
    const statusLabel = a.status === "working" ? "运行中" : a.status === "blocked" ? "等待确认" : "空闲";
    const pathText = formatDialogPath(a.cwd, a.machine);
    const body = isWorking
      ? "该 Agent 当前仍在执行中。确认接管后会先向原进程发送 SIGTERM 安全停止（仅停止该 Agent，不关闭原终端 shell），待会话落盘后在 Herdr 中自动 --resume 重新打开。"
      : "确认接管后会安全停止原终端中的 Agent 进程（不关闭原 shell），并在 Herdr 的同目录与同参数下自动 --resume 重新打开，纳入 Agents 列表与对话管理。";

    return v_flex()
      .id("takeover-dialog")
      .size_full()
      .track_focus(this.handle)
      .bg(t.popover)
      .p(18)
      .gap(12)
      .text_size(13)
      .text_color(t.foreground)
      .on_key_down((e, cx) => {
        if (e.key === "escape" && !this.busy) this.close();
        else if (e.key === "enter" && !this.busy) this.confirm(cx);
      })
      .child(
        h_flex().items_center().justify_between().gap(8)
          .child(h_flex().items_center().gap(8)
            .child(externalAgentIcon(a.provider, 18))
            .child(div().text_size(14.5).font_semibold().child(`接管 ${providerLabel} 会话`)))
          .child(div().id("takeover-close").p(4).rounded(6).text_color(t.dim).cursor_pointer()
            .hover(s => s.bg(t.hover).text_color(t.foreground))
            .on_click(() => { if (!this.busy) this.close(); })
            .child(svg("mods/workspace-chrome/x.svg").size(14))),
      )
      .child(
        v_flex().p(10).gap(4).rounded(8).bg(t.raised).border_1().border_color(t.border)
          .child(h_flex().items_center().gap(8)
            .child(div().flex_1().min_w(0).truncate().font_medium().child(a.title))
            .child(div().flex_none().px(6).py(1).rounded(4).bg(t.chrome).text_size(11).text_color(t.muted).child(machineLabel))
            .child(div().flex_none().px(6).py(1).rounded(4)
              .bg((isWorking ? t.working : t.dim) + "24")
              .text_size(11).text_color(isWorking ? t.working : t.muted).child(statusLabel)))
          .child(div().text_size(11.5).text_color(t.dim).truncate().child(pathText))
          .child(div().text_size(11).text_color(t.dim).child(`PID ${a.pid} · Session ${a.sessionId.slice(0, 8)}`)),
      )
      .child(div().text_size(12.5).line_height("18px").text_color(t.muted).child(body))
      .when(Boolean(this.error), el => el.child(
        div().id("takeover-error").p(8).rounded(6).bg(t.blocked + "1f").text_size(12).text_color(t.blocked).child(this.error),
      ))
      .child(div().flex_1())
      .child(
        h_flex().justify_end().gap(8)
          .child(h_flex().id("takeover-cancel").h(30).px(12).items_center().rounded(7)
            .border_1().border_color(t.input).bg(t.chrome).text_size(12.5).text_color(t.muted)
            .when(!this.busy, el => el.cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground)).on_click(() => this.close()))
            .child("取消"))
          .child(h_flex().id("takeover-confirm").h(30).px(14).gap(6).items_center().rounded(7)
            .bg(t.accent).text_size(12.5).font_medium().text_color("#ffffff")
            .when(!this.busy, el => el.cursor_pointer().hover(s => s.opacity(0.9)).on_click((_e, cx) => this.confirm(cx)))
            .when(this.busy, el => el.opacity(0.75).child(svg("mods/workspace-chrome/spinner.svg").size(12).text_color("#ffffff").spin(900)))
            .child(this.busy ? "接管中…" : "确认接管")),
      );
  }
}
