// Structured chat session bridge for Herdr.
//
// The mod cannot keep a child process's stdin open through `streamStart`, so
// each chat session runs a tiny Python bridge that owns the provider process:
// Claude Code's stream-json control protocol or Codex's `app-server` JSON-RPC.
// The bridge writes normalized JSON lines to stdout (read by the mod with
// `streamNext`) and reads commands from a FIFO the mod writes to with `exec`.
// No terminal screen or transcript file is parsed.

export const BRIDGE_SCRIPT = String.raw`
import atexit
import base64
import glob
import json
import mimetypes
import os
import queue
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid

IMAGE_EXT = (".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".tiff", ".tif", ".ico", ".heic", ".avif")

def is_image_path(path):
    return str(path or "").lower().endswith(IMAGE_EXT)

def emit(obj):
    try:
        sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    except Exception:
        pass

def login_shell_path():
    shell = os.environ.get("SHELL") or "/bin/sh"
    name = os.path.basename(shell)
    if name == "fish":
        cmd = "printf 'herdr-path[%s]herdr-path' (string join : $PATH)"
    else:
        cmd = "printf 'herdr-path[%s]herdr-path' \"$PATH\""
    for flag in ("-lic", "-lc"):
        try:
            proc = subprocess.Popen(
                [shell, flag, cmd],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                text=True,
            )
            try:
                out, _ = proc.communicate(timeout=4)
            except subprocess.TimeoutExpired:
                proc.kill()
                continue
        except Exception:
            continue
        marker = "herdr-path["
        end = "]herdr-path"
        if marker in out and end in out:
            path = out.split(marker, 1)[1].rsplit(end, 1)[0]
            if path and path != "$PATH":
                return path
    return None

# Remote cores and GUI launches can start with a minimal PATH. Provider CLIs
# installed under nvm or the login shell's profile are still reachable there.
def ensure_cli_on_path(command):
    if shutil.which(command):
        return
    extra = []
    login = login_shell_path()
    if login:
        extra.extend(login.split(os.pathsep))
    for pattern in ("~/.local/share/nvm/*/bin", "~/.nvm/versions/node/*/bin", "~/.local/bin", "/opt/homebrew/bin", "/usr/local/bin"):
        try:
            matches = sorted(glob.glob(os.path.expanduser(pattern)), reverse=True)
        except Exception:
            matches = []
        extra.extend(p for p in matches if os.path.isdir(p))
    current = os.environ.get("PATH", "")
    seen = set()
    merged = []
    for p in extra + current.split(os.pathsep):
        if p and p not in seen:
            seen.add(p)
            merged.append(p)
    if merged:
        os.environ["PATH"] = os.pathsep.join(merged)

def start_failure(command, exc):
    text = "Failed to start %s: %s" % (command, exc)
    if isinstance(exc, FileNotFoundError) and command in str(exc):
        text += " (%s is not on this machine's PATH; check the login shell's PATH or install it)" % command
    return text

def read_fifo_loop(fd, out_queue, stop_event):
    buf = b""
    while not stop_event.is_set():
        try:
            chunk = os.read(fd, 65536)
        except BlockingIOError:
            time.sleep(0.02)
            continue
        except OSError:
            break
        if not chunk:
            time.sleep(0.02)
            continue
        buf += chunk
        while b"\n" in buf:
            line, buf = buf.split(b"\n", 1)
            line = line.strip()
            if not line:
                continue
            try:
                out_queue.put(json.loads(line.decode("utf-8", "replace")))
            except Exception:
                pass

def summarize_tool_input(tool, inp):
    if isinstance(inp, dict):
        for key in ("command", "file_path", "path", "notebook_path", "pattern", "query", "url", "description", "prompt"):
            val = inp.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()[:2000]
        try:
            return json.dumps(inp, ensure_ascii=False)[:1200]
        except Exception:
            pass
    return str(inp)[:1200]

def claude_request_kind(tool):
    name = str(tool or "").lower()
    if name in ("bash", "shell", "command_execution"):
        return "command"
    if name in ("edit", "write", "multiedit", "notebookedit", "apply_patch"):
        return "file-change"
    if name in ("read", "view_file"):
        return "file-read"
    return "tool"

def normalize_claude_questions(raw):
    out = []
    for idx, q in enumerate(raw or []):
        if not isinstance(q, dict):
            continue
        question = str(q.get("question") or "").strip()
        if not question:
            continue
        options = []
        for opt in q.get("options") or []:
            if isinstance(opt, dict):
                label = str(opt.get("label") or "").strip()
                if label:
                    options.append({
                        "label": label,
                        "description": str(opt.get("description") or "").strip(),
                    })
        out.append({
            "id": question,
            "header": str(q.get("header") or ("Question %d" % (idx + 1))).strip(),
            "question": question,
            "options": options,
            "multiSelect": bool(q.get("multiSelect")),
        })
    return out

def build_claude_content(text, attachments):
    blocks = []
    notes = []
    for att in attachments or []:
        if isinstance(att, dict):
            path = str(att.get("path") or "").strip()
            is_img = bool(att.get("isImage")) or is_image_path(path)
        else:
            path = str(att or "").strip()
            is_img = is_image_path(path)
        if not path:
            continue
        if is_img and os.path.isfile(path):
            try:
                with open(path, "rb") as fh:
                    data = base64.b64encode(fh.read()).decode("ascii")
                mt = mimetypes.guess_type(path)[0] or "image/png"
                blocks.append({"type": "image", "source": {"type": "base64", "media_type": mt, "data": data}})
                continue
            except Exception:
                pass
        notes.append(path)
    txt = str(text or "")
    if notes:
        prefix = "\n".join("[Attached file: %s]" % p for p in notes)
        txt = (prefix + "\n\n" + txt) if txt else prefix
    if txt or not blocks:
        blocks.insert(0, {"type": "text", "text": txt})
    return blocks

def claude_message_output(msg):
    typ = msg.get("type")
    if typ == "stream_event":
        inner = msg.get("event") or {}
        return inner.get("type") in ("content_block_start", "content_block_delta", "content_block_stop")
    if typ == "assistant":
        content = ((msg.get("message") or {}).get("content") or [])
        return bool(content)
    if typ == "user":
        content = ((msg.get("message") or {}).get("content") or [])
        return any(isinstance(b, dict) and b.get("type") == "tool_result" for b in content)
    if typ == "result":
        return bool(str(msg.get("result") or "").strip())
    return False

class ClaudeBridge:
    def __init__(self, cwd, model, effort, permission_mode, resume_id, cmd_queue, stop_event):
        self.cwd = cwd or os.getcwd()
        self.model = model or ""
        self.effort = effort or ""
        self.permission_mode = permission_mode or "default"
        self.resume_id = resume_id or ""
        self.cmd_queue = cmd_queue
        self.stop_event = stop_event
        self.proc = None
        self.write_lock = threading.Lock()
        self.pending = {}
        self.pending_lock = threading.Lock()
        self.session_id = self.resume_id
        self.emitted_session_id = self.resume_id
        self.stderr_tail = []
        self.turn_output = False
        self.interrupted = False
        self.turn_id = ""
        self.turn_active = False
        self.suppress_turn = False

    def send(self, obj):
        with self.write_lock:
            if self.proc is None or self.proc.stdin is None:
                return
            try:
                self.proc.stdin.write(json.dumps(obj, ensure_ascii=False) + "\n")
                self.proc.stdin.flush()
            except Exception:
                pass

    def control_response(self, request_id, response=None, error=None):
        if error is not None:
            payload = {"subtype": "error", "request_id": request_id, "error": str(error)}
        else:
            payload = {"subtype": "success", "request_id": request_id, "response": response or {}}
        self.send({"type": "control_response", "response": payload})

    def control_request(self, request):
        request_id = "herdr-" + uuid.uuid4().hex
        self.send({"type": "control_request", "request_id": request_id, "request": request})
        return request_id

    def args(self):
        args = [
            "claude", "-p",
            "--input-format", "stream-json",
            "--output-format", "stream-json",
            "--verbose",
            "--include-partial-messages",
            "--permission-prompts", "host",
        ]
        if self.model:
            args += ["--model", self.model]
        if self.effort:
            args += ["--effort", self.effort]
        if self.resume_id:
            args += ["--resume", self.resume_id]
        if self.permission_mode == "bypassPermissions":
            args += ["--dangerously-skip-permissions"]
        elif self.permission_mode:
            args += ["--permission-mode", self.permission_mode]
        return args

    def stderr_loop(self):
        try:
            for line in self.proc.stderr:
                line = line.rstrip("\n")
                if not line:
                    continue
                self.stderr_tail.append(line)
                if len(self.stderr_tail) > 40:
                    self.stderr_tail.pop(0)
        except Exception:
            pass

    def handle_control_request(self, msg):
        self.turn_output = True
        request_id = msg.get("request_id")
        req = msg.get("request") or {}
        subtype = req.get("subtype")
        if subtype != "can_use_tool":
            self.control_response(request_id, error="Unsupported control request: %s" % subtype)
            return
        tool = str(req.get("tool_name") or "")
        inp = req.get("input") or {}
        if not isinstance(inp, dict):
            inp = {}
        suggestions = req.get("permission_suggestions") or req.get("suggestions") or []
        prompt_id = "p-" + str(request_id)
        if tool == "AskUserQuestion":
            raw_questions = inp.get("questions")
            questions = normalize_claude_questions(raw_questions)
            with self.pending_lock:
                self.pending[prompt_id] = {
                    "kind": "question",
                    "request_id": request_id,
                    "raw_questions": raw_questions,
                    "input": inp,
                }
            emit({
                "t": "prompt",
                "id": prompt_id,
                "turnId": self.turn_id,
                "prompt": {
                    "kind": "question",
                    "requestId": request_id,
                    "questions": questions,
                },
            })
            return
        if tool == "ExitPlanMode":
            plan = inp.get("plan")
            if not isinstance(plan, str):
                plan = ""
            with self.pending_lock:
                self.pending[prompt_id] = {"kind": "plan", "request_id": request_id, "input": inp}
            emit({
                "t": "prompt",
                "id": prompt_id,
                "turnId": self.turn_id,
                "prompt": {
                    "kind": "plan",
                    "requestId": request_id,
                    "plan": plan.strip(),
                    "detail": plan.strip(),
                },
            })
            return
        detail = summarize_tool_input(tool, inp)
        with self.pending_lock:
            self.pending[prompt_id] = {
                "kind": "approval",
                "request_id": request_id,
                "input": inp,
                "tool": tool,
                "suggestions": suggestions,
            }
        emit({
            "t": "prompt",
            "id": prompt_id,
            "turnId": self.turn_id,
            "prompt": {
                "kind": "approval",
                "requestId": request_id,
                "requestKind": claude_request_kind(tool),
                "toolName": tool,
                "detail": detail,
                "input": inp,
                "suggestions": suggestions,
            },
        })

    def stdout_loop(self):
        try:
            for raw in self.proc.stdout:
                line = raw.strip()
                if not line:
                    continue
                if not line.startswith("{"):
                    continue
                try:
                    msg = json.loads(line)
                except Exception:
                    continue
                typ = msg.get("type")
                sid = msg.get("session_id")
                if isinstance(sid, str) and sid and sid != self.emitted_session_id:
                    self.session_id = sid
                    self.emitted_session_id = sid
                    emit({"t": "session", "sessionId": sid})
                if typ == "control_request":
                    if not self.suppress_turn:
                        self.handle_control_request(msg)
                    continue
                if typ == "control_response":
                    continue
                if self.suppress_turn:
                    # A steered turn's partial output and its interrupted result
                    # belong to the previous message in the thread; drop them
                    # until the interruption boundary so the new turn starts clean.
                    if typ == "result":
                        self.suppress_turn = False
                        self.interrupted = False
                        self.turn_output = False
                    continue
                if claude_message_output(msg):
                    self.turn_output = True
                agent_event = {"t": "agent", "provider": "claude", "msg": msg}
                if self.turn_id:
                    agent_event["turnId"] = self.turn_id
                emit(agent_event)
                if typ == "result":
                    failed = bool(msg.get("is_error")) or msg.get("subtype") in ("error_during_execution", "error_max_turns")
                    status = "failed" if failed else "completed"
                    error = None
                    if self.interrupted:
                        status = "interrupted"
                        failed = False
                    elif failed:
                        errors = msg.get("errors")
                        if isinstance(errors, list) and errors:
                            error = "\n".join(str(x) for x in errors)
                        elif isinstance(msg.get("result"), str) and msg.get("result").strip():
                            error = msg.get("result").strip()
                        else:
                            error = "Provider returned error (%s)" % (msg.get("subtype") or "error")
                    elif not self.turn_output:
                        # A success result with nothing said: never leave the turn
                        # blank. Name what the provider reported, and any stderr.
                        status = "failed"
                        detail = "Provider returned no reply (subtype=%s, turns=%s)" % (
                            msg.get("subtype") or "success",
                            msg.get("num_turns") if msg.get("num_turns") is not None else "?",
                        )
                        tail = "\n".join(self.stderr_tail[-3:]).strip()
                        error = detail + ("\n" + tail if tail else " (no provider output on stderr)")
                    self.turn_output = False
                    self.interrupted = False
                    self.turn_active = False
                    turn_event = {"t": "turn", "status": status, "error": error}
                    if self.turn_id:
                        turn_event["turnId"] = self.turn_id
                    emit(turn_event)
        except Exception as exc:
            emit({"t": "error", "message": str(exc)})

    def send_user(self, cmd):
        blocks = build_claude_content(cmd.get("text"), cmd.get("attachments"))
        message = {
            "type": "user",
            "message": {"role": "user", "content": blocks},
            "parent_tool_use_id": None,
        }
        if self.session_id:
            message["session_id"] = self.session_id
        self.send(message)

    def handle_command(self, cmd):
        name = cmd.get("cmd")
        if name == "user":
            self.turn_id = str(cmd.get("turnId") or self.turn_id or "")
            self.turn_active = True
            self.turn_output = False
            self.send_user(cmd)
            return True
        if name == "steer":
            self.turn_id = str(cmd.get("turnId") or "")
            if self.turn_active:
                # Claude Code queues input sent mid-turn; interrupt first so the
                # new message steers the running turn immediately. Its partial
                # output and interrupted result are suppressed above.
                self.interrupted = True
                self.suppress_turn = True
                self.control_request({"subtype": "interrupt"})
            self.turn_active = True
            self.turn_output = False
            self.send_user(cmd)
            return True
        if name == "interrupt":
            self.interrupted = True
            self.control_request({"subtype": "interrupt"})
            return True
        if name == "set_model":
            model = str(cmd.get("model") or "")
            if model and model != self.model:
                self.model = model
                self.control_request({"subtype": "set_model", "model": model})
            return True
        if name == "set_permission_mode":
            mode = str(cmd.get("mode") or "")
            if mode and mode != self.permission_mode:
                self.permission_mode = mode
                self.control_request({"subtype": "set_permission_mode", "mode": mode})
            return True
        if name == "compact":
            message = {
                "type": "user",
                "message": {"role": "user", "content": [{"type": "text", "text": "/compact"}]},
                "parent_tool_use_id": None,
            }
            if self.session_id:
                message["session_id"] = self.session_id
            self.send(message)
            return True
        if name == "respond":
            prompt_id = cmd.get("id")
            with self.pending_lock:
                entry = self.pending.pop(prompt_id, None)
            if not entry:
                return True
            resp = cmd.get("response") or {}
            emit({"t": "resolved", "id": prompt_id})
            if entry["kind"] == "question":
                answers = resp.get("answers") if isinstance(resp.get("answers"), dict) else {}
                cleaned = {}
                for key, val in answers.items():
                    if isinstance(val, list):
                        cleaned[str(key)] = ", ".join(str(x) for x in val)
                    else:
                        cleaned[str(key)] = str(val if val is not None else "")
                self.control_response(entry["request_id"], {
                    "behavior": "allow",
                    "updatedInput": {
                        "questions": entry.get("raw_questions") or [],
                        "answers": cleaned,
                    },
                })
                return True
            decision = str(resp.get("decision") or "decline")
            feedback = str(resp.get("feedback") or "").strip()
            if entry["kind"] == "plan":
                if decision in ("accept", "acceptForSession"):
                    self.control_response(entry["request_id"], {
                        "behavior": "allow",
                        "updatedInput": entry.get("input") or {},
                    })
                else:
                    self.control_response(entry["request_id"], {
                        "behavior": "deny",
                        "message": feedback or "The user declined the plan. Wait for their feedback or a new instruction.",
                    })
                return True
            if decision in ("accept", "acceptForSession"):
                result = {
                    "behavior": "allow",
                    "updatedInput": entry.get("input") or {},
                }
                if decision == "acceptForSession":
                    updates = []
                    for suggestion in entry.get("suggestions") or []:
                        if isinstance(suggestion, dict):
                            copied = dict(suggestion)
                            copied["destination"] = "session"
                            updates.append(copied)
                    if not updates:
                        updates.append({
                            "type": "addRules",
                            "rules": [{"toolName": entry.get("tool") or ""}],
                            "behavior": "allow",
                            "destination": "session",
                        })
                    result["updatedPermissions"] = updates
                self.control_response(entry["request_id"], result)
            elif decision == "cancel":
                self.control_response(entry["request_id"], {
                    "behavior": "deny",
                    "message": "User cancelled tool execution.",
                    "interrupt": True,
                })
            else:
                self.control_response(entry["request_id"], {
                    "behavior": "deny",
                    "message": ("The user declined this tool call and said:\n" + feedback) if feedback else "User declined tool execution.",
                })
            return True
        if name == "stop":
            return False
        return True

    def run(self):
        args = self.args()
        try:
            self.proc = subprocess.Popen(
                args,
                cwd=self.cwd,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                bufsize=1,
            )
        except Exception as exc:
            emit({"t": "fatal", "message": start_failure("claude", exc)})
            return 1
        threading.Thread(target=self.stdout_loop, daemon=True).start()
        threading.Thread(target=self.stderr_loop, daemon=True).start()
        while True:
            try:
                cmd = self.cmd_queue.get(timeout=0.05)
            except queue.Empty:
                if self.proc.poll() is not None:
                    break
                continue
            if not self.handle_command(cmd):
                try:
                    self.proc.terminate()
                except Exception:
                    pass
                break
        try:
            code = self.proc.wait(timeout=3)
        except Exception:
            try:
                self.proc.kill()
            except Exception:
                pass
            code = self.proc.poll() if self.proc else 1
        tail = "\n".join(self.stderr_tail[-8:]).strip()
        emit({"t": "exit", "code": code if isinstance(code, int) else 1, "stderr": tail})
        return code if isinstance(code, int) else 1

def codex_permissions(mode):
    if mode == "bypassPermissions":
        return {
            "approvalPolicy": "never",
            "approvalsReviewer": "user",
            "sandboxPolicy": {"type": "dangerFullAccess"},
        }
    if mode == "acceptEdits":
        return {
            "approvalPolicy": "on-request",
            "approvalsReviewer": "user",
            "sandboxPolicy": {"type": "workspaceWrite"},
        }
    if mode == "plan":
        return {
            "approvalPolicy": "on-request",
            "approvalsReviewer": "user",
            "sandboxPolicy": {"type": "readOnly"},
        }
    return {
        "approvalPolicy": "untrusted",
        "approvalsReviewer": "user",
        "sandboxPolicy": {"type": "readOnly"},
    }

def codex_effort(effort):
    e = str(effort or "").strip().lower()
    if not e:
        return None
    if e == "max":
        return "xhigh"
    if e == "xhigh":
        return "xhigh"
    return e

class CodexBridge:
    def __init__(self, cwd, model, effort, permission_mode, resume_id, cmd_queue, stop_event):
        self.cwd = cwd or os.getcwd()
        self.model = model or ""
        self.effort = effort or ""
        self.permission_mode = permission_mode or "default"
        self.resume_id = resume_id or ""
        self.cmd_queue = cmd_queue
        self.stop_event = stop_event
        self.proc = None
        self.write_lock = threading.Lock()
        self.request_lock = threading.Lock()
        self.next_id = 1
        self.pending = {}
        self.pending_lock = threading.Lock()
        self.prompt_lock = threading.Lock()
        self.pending_prompts = {}
        self.thread_id = ""
        self.current_turn_id = ""
        self.client_turn_id = ""
        self.stderr_tail = []

    def send(self, obj):
        with self.write_lock:
            if self.proc is None or self.proc.stdin is None:
                return
            try:
                self.proc.stdin.write(json.dumps(obj, ensure_ascii=False) + "\n")
                self.proc.stdin.flush()
            except Exception:
                pass

    def notify(self, method, params=None):
        msg = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            msg["params"] = params
        self.send(msg)

    def request(self, method, params=None, timeout=600):
        with self.request_lock:
            rid = self.next_id
            self.next_id += 1
        entry = {"event": threading.Event()}
        with self.pending_lock:
            self.pending[rid] = entry
        msg = {"jsonrpc": "2.0", "id": rid, "method": method}
        if params is not None:
            msg["params"] = params
        self.send(msg)
        if not entry["event"].wait(timeout):
            with self.pending_lock:
                self.pending.pop(rid, None)
            raise RuntimeError("%s timed out" % method)
        with self.pending_lock:
            self.pending.pop(rid, None)
        if "error" in entry:
            err = entry["error"]
            if isinstance(err, dict):
                raise RuntimeError(str(err.get("message") or err))
            raise RuntimeError(str(err))
        return entry.get("result")

    def stderr_loop(self):
        try:
            for line in self.proc.stderr:
                line = line.rstrip("\n")
                if not line:
                    continue
                self.stderr_tail.append(line)
                if len(self.stderr_tail) > 40:
                    self.stderr_tail.pop(0)
        except Exception:
            pass

    def respond_prompt(self, prompt_id, result=None, error=None):
        with self.prompt_lock:
            entry = self.pending_prompts.pop(prompt_id, None)
        if not entry:
            return
        entry["result"] = result
        entry["error"] = error
        entry["event"].set()

    def handle_server_request(self, msg):
        rpc_id = msg.get("id")
        method = str(msg.get("method") or "")
        params = msg.get("params") or {}
        prompt_id = "p-" + str(rpc_id)
        if method == "item/commandExecution/requestApproval":
            prompt = {
                "kind": "approval",
                "requestId": str(rpc_id),
                "requestKind": "command",
                "title": "Command approval",
                "detail": str(params.get("command") or params.get("reason") or "").strip(),
                "reason": str(params.get("reason") or "").strip(),
                "command": str(params.get("command") or ""),
            }
        elif method == "item/fileChange/requestApproval":
            prompt = {
                "kind": "approval",
                "requestId": str(rpc_id),
                "requestKind": "file-change",
                "title": "File change approval",
                "detail": str(params.get("reason") or "").strip(),
                "reason": str(params.get("reason") or "").strip(),
            }
        elif method == "item/permissions/requestApproval":
            prompt = {
                "kind": "approval",
                "requestId": str(rpc_id),
                "requestKind": "permissions",
                "title": "Permissions approval",
                "detail": str(params.get("reason") or json.dumps(params.get("permissions") or {}, ensure_ascii=False)).strip(),
                "reason": str(params.get("reason") or "").strip(),
            }
        elif method == "item/tool/requestUserInput":
            questions = []
            for q in params.get("questions") or []:
                if not isinstance(q, dict):
                    continue
                options = []
                for opt in q.get("options") or []:
                    if isinstance(opt, dict):
                        label = str(opt.get("label") or "").strip()
                        if label:
                            options.append({
                                "label": label,
                                "description": str(opt.get("description") or "").strip(),
                            })
                questions.append({
                    "id": str(q.get("id") or ("q-%d" % len(questions))),
                    "header": str(q.get("header") or "Question").strip(),
                    "question": str(q.get("question") or "Choose an answer.").strip(),
                    "options": options,
                    "multiSelect": False,
                })
            prompt = {
                "kind": "question",
                "requestId": str(rpc_id),
                "questions": questions,
            }
        elif method == "mcpServer/elicitation/request":
            self.send({"jsonrpc": "2.0", "id": rpc_id, "result": {"action": "cancel"}})
            return
        else:
            self.send({"jsonrpc": "2.0", "id": rpc_id, "error": {"code": -32601, "message": "Unsupported request: %s" % method}})
            return
        entry = {"event": threading.Event(), "method": method, "params": params, "rpc_id": rpc_id}
        with self.prompt_lock:
            self.pending_prompts[prompt_id] = entry
        emit({"t": "prompt", "id": prompt_id, "turnId": self.client_turn_id, "prompt": prompt})
        entry["event"].wait()
        if entry.get("error") is not None:
            self.send({"jsonrpc": "2.0", "id": rpc_id, "error": {"code": -32000, "message": str(entry["error"])}})
            return
        result = entry.get("result") or {}
        method = entry["method"]
        params = entry["params"]
        if method in ("item/commandExecution/requestApproval", "item/fileChange/requestApproval"):
            decision = str(result.get("decision") or "decline")
            self.send({"jsonrpc": "2.0", "id": rpc_id, "result": {"decision": decision}})
            return
        if method == "item/permissions/requestApproval":
            decision = str(result.get("decision") or "decline")
            if decision in ("accept", "acceptForSession"):
                self.send({
                    "jsonrpc": "2.0",
                    "id": rpc_id,
                    "result": {
                        "permissions": params.get("permissions") or {},
                        "scope": "session" if decision == "acceptForSession" else "turn",
                    },
                })
            else:
                self.send({"jsonrpc": "2.0", "id": rpc_id, "result": {"permissions": {}, "scope": "turn"}})
            return
        if method == "item/tool/requestUserInput":
            answers = result.get("answers") if isinstance(result.get("answers"), dict) else {}
            out = {}
            for key, val in answers.items():
                if isinstance(val, list):
                    vals = [str(x) for x in val]
                elif isinstance(val, str):
                    vals = [val]
                else:
                    vals = [str(val if val is not None else "")]
                out[str(key)] = {"answers": vals}
            self.send({"jsonrpc": "2.0", "id": rpc_id, "result": {"answers": out}})
            return
        self.send({"jsonrpc": "2.0", "id": rpc_id, "result": {}})

    def handle_notification(self, method, params):
        params = params or {}
        if method == "turn/started":
            turn = params.get("turn") if isinstance(params.get("turn"), dict) else {}
            if turn.get("id"):
                self.current_turn_id = str(turn.get("id"))
            emit({"t": "notify", "provider": "codex", "method": method, "params": params, "turnId": self.client_turn_id})
            emit({"t": "turn", "status": "started", "turnId": self.client_turn_id})
            return
        if method == "turn/completed":
            turn = params.get("turn") if isinstance(params.get("turn"), dict) else {}
            status = str(turn.get("status") or "completed")
            err = None
            if isinstance(turn.get("error"), dict):
                err = str(turn["error"].get("message") or turn["error"])
            elif turn.get("error"):
                err = str(turn.get("error"))
            turn_id = self.client_turn_id
            emit({"t": "notify", "provider": "codex", "method": method, "params": params, "turnId": turn_id})
            if status == "completed":
                emit({"t": "turn", "status": "completed", "turnId": turn_id})
            elif status == "interrupted":
                emit({"t": "turn", "status": "interrupted", "turnId": turn_id})
            else:
                emit({"t": "turn", "status": "failed", "error": err or "Turn failed", "turnId": turn_id})
            self.current_turn_id = ""
            self.client_turn_id = ""
            return
        if method == "thread/started":
            thread = params.get("thread") if isinstance(params.get("thread"), dict) else {}
            if thread.get("id"):
                self.thread_id = str(thread.get("id"))
                emit({"t": "session", "sessionId": self.thread_id})
        elif method == "error":
            err = params.get("error") if isinstance(params.get("error"), dict) else params
            message = str(err.get("message") or err) if isinstance(err, dict) else str(err)
            emit({"t": "error", "message": message, "turnId": self.client_turn_id})
        emit({"t": "notify", "provider": "codex", "method": method, "params": params, "turnId": self.client_turn_id})

    def stdout_loop(self):
        try:
            for raw in self.proc.stdout:
                line = raw.strip()
                if not line or not line.startswith("{"):
                    continue
                try:
                    msg = json.loads(line)
                except Exception:
                    continue
                if "method" in msg and "id" in msg:
                    threading.Thread(target=self.handle_server_request, args=(msg,), daemon=True).start()
                    continue
                if "method" in msg:
                    self.handle_notification(str(msg.get("method") or ""), msg.get("params"))
                    continue
                if "id" in msg:
                    rid = msg.get("id")
                    with self.pending_lock:
                        entry = self.pending.get(rid)
                    if entry:
                        if "error" in msg:
                            entry["error"] = msg.get("error")
                        else:
                            entry["result"] = msg.get("result")
                        entry["event"].set()
        except Exception as exc:
            emit({"t": "error", "message": str(exc)})
        finally:
            with self.pending_lock:
                for entry in self.pending.values():
                    if not entry["event"].is_set():
                        entry["error"] = {"message": "Codex app-server exited"}
                        entry["event"].set()

    def build_thread_params(self):
        params = {"cwd": self.cwd}
        if self.model:
            params["model"] = self.model
        return params

    def start_thread(self):
        if self.resume_id:
            try:
                result = self.request("thread/resume", {"threadId": self.resume_id, **self.build_thread_params()})
                thread = result.get("thread") if isinstance(result, dict) else {}
                if isinstance(thread, dict) and thread.get("id"):
                    self.thread_id = str(thread["id"])
                    emit({"t": "session", "sessionId": self.thread_id})
                    return
            except Exception:
                pass
        result = self.request("thread/start", self.build_thread_params())
        thread = result.get("thread") if isinstance(result, dict) else {}
        self.thread_id = str((thread or {}).get("id") or "")
        if self.thread_id:
            emit({"t": "session", "sessionId": self.thread_id})

    def input_items(self, cmd):
        text = str(cmd.get("text") or "")
        inputs = []
        notes = []
        for att in cmd.get("attachments") or []:
            if isinstance(att, dict):
                path = str(att.get("path") or "").strip()
                is_img = bool(att.get("isImage")) or is_image_path(path)
            else:
                path = str(att or "").strip()
                is_img = is_image_path(path)
            if not path:
                continue
            if is_img:
                inputs.append({"type": "localImage", "path": path})
            else:
                notes.append(path)
        if notes:
            prefix = "\n".join("[Attached file: %s]" % p for p in notes)
            text = (prefix + "\n\n" + text) if text else prefix
        inputs.insert(0, {"type": "text", "text": text})
        return inputs

    def start_turn(self, cmd, inputs=None):
        if inputs is None:
            inputs = self.input_items(cmd)
        model = str(cmd.get("model") or self.model or "")
        effort = codex_effort(cmd.get("effort") or self.effort)
        mode = str(cmd.get("permissionMode") or self.permission_mode or "default")
        params = {
            "threadId": self.thread_id,
            "input": inputs,
            "cwd": self.cwd,
            **codex_permissions(mode),
        }
        if model:
            params["model"] = model
        if effort:
            params["effort"] = effort
        if model:
            settings = {"model": model}
            if effort:
                settings["reasoning_effort"] = effort
            params["collaborationMode"] = {
                "mode": "plan" if mode == "plan" else "default",
                "settings": settings,
            }
        try:
            result = self.request("turn/start", params)
            turn = result.get("turn") if isinstance(result, dict) else {}
            if isinstance(turn, dict) and turn.get("id"):
                self.current_turn_id = str(turn["id"])
        except Exception as exc:
            turn_id = self.client_turn_id
            emit({"t": "error", "message": str(exc), "turnId": turn_id})
            emit({"t": "turn", "status": "failed", "error": str(exc), "turnId": turn_id})

    def handle_command(self, cmd):
        name = cmd.get("cmd")
        if name == "user":
            if not self.thread_id:
                emit({"t": "error", "message": "Codex thread is not ready yet.", "turnId": str(cmd.get("turnId") or "")})
                return True
            self.client_turn_id = str(cmd.get("turnId") or self.client_turn_id or "")
            self.start_turn(cmd)
            return True
        if name == "steer":
            turn_id = str(cmd.get("turnId") or self.client_turn_id or "")
            if not self.thread_id:
                emit({"t": "error", "message": "Codex thread is not ready yet.", "turnId": turn_id})
                return True
            inputs = self.input_items(cmd)
            if self.current_turn_id:
                previous = self.client_turn_id
                self.client_turn_id = turn_id
                try:
                    self.request("turn/steer", {
                        "threadId": self.thread_id,
                        "expectedTurnId": self.current_turn_id,
                        "input": inputs,
                    })
                    return True
                except Exception as exc:
                    self.client_turn_id = previous
                    emit({"t": "turn", "status": "failed", "error": str(exc), "turnId": turn_id})
                    return True
            self.client_turn_id = turn_id
            self.start_turn(cmd, inputs)
            return True
        if name == "interrupt":
            if self.thread_id and self.current_turn_id:
                try:
                    self.request("turn/interrupt", {"threadId": self.thread_id, "turnId": self.current_turn_id})
                except Exception as exc:
                    emit({"t": "error", "message": str(exc)})
            else:
                emit({"t": "error", "message": "No active turn to interrupt."})
            return True
        if name == "compact":
            if self.thread_id:
                try:
                    self.request("thread/compact/start", {"threadId": self.thread_id})
                except Exception as exc:
                    emit({"t": "error", "message": str(exc)})
            return True
        if name == "respond":
            prompt_id = cmd.get("id")
            resp = cmd.get("response") or {}
            decision = str(resp.get("decision") or "decline")
            self.respond_prompt(prompt_id, result={
                "decision": decision,
                "answers": resp.get("answers") if isinstance(resp.get("answers"), dict) else {},
            })
            emit({"t": "resolved", "id": prompt_id})
            return True
        if name == "set_model":
            self.model = str(cmd.get("model") or "")
            return True
        if name == "set_permission_mode":
            self.permission_mode = str(cmd.get("mode") or self.permission_mode)
            return True
        if name == "stop":
            return False
        return True

    def run(self):
        try:
            self.proc = subprocess.Popen(
                ["codex", "app-server"],
                cwd=self.cwd,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                bufsize=1,
            )
        except Exception as exc:
            emit({"t": "fatal", "message": start_failure("codex", exc)})
            return 1
        threading.Thread(target=self.stdout_loop, daemon=True).start()
        threading.Thread(target=self.stderr_loop, daemon=True).start()
        try:
            self.request("initialize", {
                "clientInfo": {"name": "herdr-app", "title": "Herdr", "version": "0.1.0"},
                "capabilities": {"experimentalApi": True},
            }, timeout=60)
            self.notify("initialized")
            self.start_thread()
        except Exception as exc:
            emit({"t": "fatal", "message": str(exc)})
        while True:
            try:
                cmd = self.cmd_queue.get(timeout=0.05)
            except queue.Empty:
                if self.proc.poll() is not None:
                    break
                continue
            if not self.handle_command(cmd):
                try:
                    self.proc.terminate()
                except Exception:
                    pass
                break
        try:
            code = self.proc.wait(timeout=3)
        except Exception:
            try:
                self.proc.kill()
            except Exception:
                pass
            code = self.proc.poll() if self.proc else 1
        tail = "\n".join(self.stderr_tail[-8:]).strip()
        emit({"t": "exit", "code": code if isinstance(code, int) else 1, "stderr": tail})
        return code if isinstance(code, int) else 1

def main():
    provider = sys.argv[1] if len(sys.argv) > 1 else "claude"
    cwd = sys.argv[2] if len(sys.argv) > 2 else os.getcwd()
    model = sys.argv[3] if len(sys.argv) > 3 else ""
    effort = sys.argv[4] if len(sys.argv) > 4 else ""
    permission_mode = sys.argv[5] if len(sys.argv) > 5 else "default"
    resume_id = sys.argv[6] if len(sys.argv) > 6 else ""
    ensure_cli_on_path("codex" if provider == "codex" else "claude")
    workdir = tempfile.mkdtemp(prefix="herdr-chat-")
    fifo_path = os.path.join(workdir, "in.fifo")
    os.mkfifo(fifo_path, 0o600)
    fifo_fd = os.open(fifo_path, os.O_RDWR | os.O_NONBLOCK)
    cmd_queue = queue.Queue()
    stop_event = threading.Event()
    def cleanup():
        stop_event.set()
        try:
            os.close(fifo_fd)
        except Exception:
            pass
        shutil.rmtree(workdir, ignore_errors=True)
    atexit.register(cleanup)
    emit({"t": "ready", "fifo": fifo_path})
    threading.Thread(target=read_fifo_loop, args=(fifo_fd, cmd_queue, stop_event), daemon=True).start()
    if provider == "codex":
        bridge = CodexBridge(cwd, model, effort, permission_mode, resume_id, cmd_queue, stop_event)
    else:
        bridge = ClaudeBridge(cwd, model, effort, permission_mode, resume_id, cmd_queue, stop_event)
    try:
        code = bridge.run()
    finally:
        cleanup()
    sys.exit(code or 0)

if __name__ == "__main__":
    main()
`;

// Writes one JSON line to a bridge's command FIFO. Kept as a tiny Python
// snippet because `writeTextFile` replaces files atomically (it would replace
// the FIFO itself) and hex avoids every shell-quoting difference. Opening
// non-blocking lets a cleaned-up FIFO fail fast as exit code 2, so the chat mod
// can treat it as the session having ended instead of showing a traceback.
export const FIFO_WRITE_SCRIPT = [
  "import errno,os,sys",
  "GONE=(errno.ENOENT,errno.ENXIO,errno.ENOTDIR,errno.EPIPE,errno.EIO)",
  "def gone():",
  "    sys.stderr.write('Chat session ended')",
  "    sys.exit(2)",
  "try:",
  "    fd=os.open(sys.argv[1],os.O_WRONLY|os.O_NONBLOCK)",
  "except OSError as e:",
  "    if e.errno in GONE: gone()",
  "    raise",
  "try:",
  "    os.set_blocking(fd,True)",
  "    data=memoryview(bytes.fromhex(sys.argv[2]))",
  "    while data:",
  "        data=data[os.write(fd,data):]",
  "except OSError as e:",
  "    if e.errno in GONE: gone()",
  "    raise",
  "finally:",
  "    os.close(fd)",
].join("\n");

export function bridgeArgs({ provider, cwd, model, effort, permissionMode, resumeId }) {
  return [
    provider === "codex" ? "codex" : "claude",
    String(cwd || ""),
    String(model || ""),
    String(effort || ""),
    String(permissionMode || "default"),
    String(resumeId || ""),
  ];
}

export function bridgeArgv(options) {
  return ["python3", "-u", "-c", BRIDGE_SCRIPT, ...bridgeArgs(options)];
}

// A remote chat session runs in a detached tmux session: herdr-core ends
// `hc exec` and everything it started after 600 s, which cut long turns.
// `hc exec` also buffers a remote program's output until it exits, so a
// streaming `tail -f` never delivers anything. Instead, wait on the log file
// with a short remote poll that prints only complete new lines and exits as
// soon as there is output (or after its wait timeout), then run it again.
export const REMOTE_APPEND_SCRIPT = ["import sys", "with open(sys.argv[1], 'ab') as f:", "    f.write(bytes.fromhex(sys.argv[2]))"].join("\n");
export const REMOTE_RUNNER_SCRIPT = [
  "#!/bin/sh",
  'LOG="$1"; shift',
  '"$@" >> "$LOG" 2>&1',
  "code=$?",
  "printf '{\"t\":\"runner_exit\",\"code\":%s}\\n' \"$code\" >> \"$LOG\"",
  "",
].join("\n");
export const REMOTE_WAIT_SCRIPT = [
  "import sys, time",
  "path, offset, timeout = sys.argv[1], int(sys.argv[2]), float(sys.argv[3])",
  "deadline = time.time() + timeout",
  "while True:",
  "    try:",
  "        with open(path, 'rb') as f:",
  "            f.seek(offset)",
  "            data = f.read()",
  "    except OSError:",
  "        data = b''",
  "    end = data.rfind(b'\\n')",
  "    if end >= 0:",
  "        sys.stdout.buffer.write(data[:end + 1])",
  "        break",
  "    if time.time() >= deadline:",
  "        break",
  "    time.sleep(0.1)",
].join("\n");
// hex is two bytes per character: keep each remote write well under argv limits.
export const REMOTE_WRITE_CHARS = 24000;

export function shellQuote(text) {
  return "'" + String(text ?? "").replace(/'/g, "'\\''") + "'";
}

export function remotePaths(id) {
  const dir = `/tmp/herdr-chat-${id}`;
  return {
    id: String(id),
    dir,
    log: `${dir}/out.log`,
    script: `${dir}/bridge.py`,
    runner: `${dir}/run.sh`,
    tmux: `herdr-chat-${id}`,
  };
}

export function remoteLaunchCommand(paths, args) {
  // tmux runs the remaining command as a shell command line.
  return [paths.runner, paths.log, ...args].map(shellQuote).join(" ");
}

export function utf8ByteLength(text) {
  const s = String(text ?? "");
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 0x80) {
      n += 1;
    } else if (code < 0x800) {
      n += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < s.length) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        n += 4;
        i++;
      } else {
        n += 3;
      }
    } else {
      n += 3;
    }
  }
  return n;
}

// QuickJS has no browser text/base64 globals, so encode UTF-8 to hex by hand.
export function encodeUtf8Hex(text) {
  const line = String(text ?? "");
  const bytes = [];
  for (let i = 0; i < line.length; i++) {
    let code = line.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < line.length) {
      const next = line.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i++;
      }
    }
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    hex += (b < 16 ? "0" : "") + b.toString(16);
  }
  return hex;
}

export function encodeFifoCommand(command) {
  return encodeUtf8Hex(`${JSON.stringify(command)}\n`);
}
