// Session helpers for the standalone chat mod: FIFO commands to the bridge,
// structured approval/question/plan/trust prompts, and workspace trust records.

import { exec, readTextFile, writeTextFile } from "herdr";
import { FIFO_WRITE_SCRIPT, encodeFifoCommand } from "./bridge.js";
import { computeDiffSummary } from "./providers.js";

export function buildPromptFromBridge(event) {
  const raw = event?.prompt ?? {};
  const id = event?.id || raw.id || `p-${Date.now()}`;
  if (raw.kind === "question") {
    return {
      id,
      kind: "question",
      requestId: raw.requestId ?? null,
      questions: Array.isArray(raw.questions) ? raw.questions : [],
      allowCancel: true,
      title: "Question from agent",
    };
  }
  if (raw.kind === "plan") {
    return {
      id,
      kind: "plan-approval",
      requestId: raw.requestId ?? null,
      title: "Plan approval",
      detail: String(raw.plan || raw.detail || "").trim(),
      allowCancel: true,
      options: [
        { key: "1", label: "Approve plan", description: "Approve this plan and continue", isApprove: true, decision: "accept" },
        { key: "2", label: "Keep planning", description: "Decline and keep planning", isDecline: true, decision: "decline" },
      ],
    };
  }
  const requestKind = raw.requestKind || "tool";
  const detail = String(raw.detail || "").trim();
  let diff = null;
  if (raw.toolName && raw.input && typeof raw.input === "object") {
    const lower = String(raw.toolName).toLowerCase();
    if (lower === "edit" && (typeof raw.input.old_string === "string" || typeof raw.input.new_string === "string")) {
      diff = computeDiffSummary(raw.input.old_string ?? "", raw.input.new_string ?? "");
    } else if (lower === "write" && typeof raw.input.content === "string") {
      diff = computeDiffSummary("", raw.input.content);
    }
  }
  const options = [
    { key: "1", label: "Allow once", description: "Approve this request", isApprove: true, decision: "accept" },
    { key: "2", label: "Allow for session", description: "Approve this and similar requests for this session", isApprove: true, decision: "acceptForSession" },
    { key: "3", label: "Deny", description: "Decline this request", isDecline: true, decision: "decline" },
  ];
  return {
    id,
    kind: "approval",
    requestId: raw.requestId ?? null,
    requestKind,
    toolName: raw.toolName || "",
    title: raw.title || (
      requestKind === "command" ? "Command approval"
        : requestKind === "file-change" ? "File change approval"
          : requestKind === "file-read" ? "File read approval"
            : requestKind === "permissions" ? "Permissions approval"
              : "Approval required"
    ),
    detail,
    reason: raw.reason || "",
    diff,
    input: raw.input ?? null,
    suggestions: Array.isArray(raw.suggestions) ? raw.suggestions : [],
    allowCancel: true,
    options,
  };
}

export function buildTrustPrompt({ id, provider, path, cwd }) {
  const providerName = provider === "codex" ? "Codex" : "Claude Code";
  return {
    id,
    kind: "trust",
    title: "Trust this folder?",
    detail: `${cwd || path}\n\n${providerName} loads project hooks, plugins and settings from trusted folders. Chat never shows the terminal trust dialog, so confirm it here.`,
    allowCancel: false,
    options: [
      { key: "1", label: "Trust this folder", description: `Allow ${providerName} project settings, hooks and plugins`, isApprove: true, decision: "trust" },
      { key: "2", label: "Cancel", description: "Do not start this chat in an untrusted folder", isDecline: true, decision: "cancel" },
    ],
  };
}

export async function writeFifoCommand(fifoPath, command, { machine = null } = {}) {
  if (!fifoPath) throw new Error("Chat session is not ready yet");
  const encoded = encodeFifoCommand(command);
  const r = await exec("python3", ["-c", FIFO_WRITE_SCRIPT, fifoPath, encoded], {
    on: machine || undefined,
    timeout: 8000,
  });
  if (r && r.code !== 0) {
    const err = new Error((r.stderr || r.stdout || "Failed to send command to chat session").trim());
    // FIFO_WRITE_SCRIPT exits 2 when the bridge cleaned up its FIFO.
    if (r.code === 2) err.sessionEnded = true;
    throw err;
  }
  return r;
}

export function normalizeTrustPath(raw) {
  let p = String(raw ?? "").trim();
  if (!p) return "";
  p = p.replace(/\\/g, "/");
  if (p.length > 1) p = p.replace(/\/+$/, "");
  return p;
}

export async function resolveTrustPath(cwd, machine = null) {
  const clean = normalizeTrustPath(cwd);
  if (!clean) return "";
  try {
    const r = await exec("git", ["rev-parse", "--show-toplevel"], {
      cwd: clean,
      on: machine || undefined,
      timeout: 4000,
    });
    if (r && r.code === 0) {
      const root = normalizeTrustPath(r.stdout);
      if (root) return root;
    }
  } catch {}
  return clean;
}

function claudeConfigPath(homeDir) {
  const h = normalizeTrustPath(homeDir);
  return h ? `${h}/.claude.json` : "";
}

function codexConfigPath(homeDir) {
  const h = normalizeTrustPath(homeDir);
  return h ? `${h}/.codex/config.toml` : "";
}

function codexTrustedInToml(raw, path) {
  if (!raw) return false;
  const escaped = path.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const header = `[projects."${escaped}"]`;
  const lines = String(raw).split(/\r?\n/);
  let inSection = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      inSection = trimmed === header;
      continue;
    }
    if (inSection && /^trust_level\s*=\s*"trusted"\s*(?:#.*)?$/.test(trimmed)) return true;
  }
  return false;
}

export async function isFolderTrusted({ provider, cwd, machine = null, homeDir }) {
  const path = await resolveTrustPath(cwd, machine);
  if (!path) return { trusted: true, path: "", reason: "no cwd" };
  const on = machine || undefined;
  if (provider === "codex") {
    const configPath = codexConfigPath(homeDir);
    if (!configPath) return { trusted: true, path };
    let raw = null;
    try { raw = await readTextFile(configPath, { on }); } catch {}
    return { trusted: codexTrustedInToml(raw, path), path };
  }
  const configPath = claudeConfigPath(homeDir);
  if (!configPath) return { trusted: true, path };
  let raw = null;
  try { raw = await readTextFile(configPath, { on }); } catch {}
  if (!raw) return { trusted: false, path };
  try {
    const data = JSON.parse(raw);
    const projects = data && typeof data === "object" ? data.projects : null;
    const entry = projects && typeof projects === "object" ? projects[path] : null;
    return { trusted: Boolean(entry && entry.hasTrustDialogAccepted === true), path };
  } catch {
    return { trusted: false, path };
  }
}

// Trust records go into provider config files. `writeTextFile` only writes
// files on this machine, so a remote thread edits them on the remote machine
// with one python step (read, parse, write atomically): the snapshot cannot go
// stale between two remote calls.
const REMOTE_CONFIG_WRITE = [
  "target = os.path.realpath(path)",
  "parent = os.path.dirname(target) or '.'",
  "os.makedirs(parent, exist_ok=True)",
  "fd, tmp = tempfile.mkstemp(prefix='.herdr-trust-', dir=parent)",
  "try:",
  "    with os.fdopen(fd, 'w', encoding='utf-8') as f:",
  "        f.write(text)",
  "    try:",
  "        os.chmod(tmp, os.stat(target).st_mode & 0o7777)",
  "    except FileNotFoundError:",
  "        os.chmod(tmp, 0o600)",
  "    os.replace(tmp, target)",
  "except Exception:",
  "    try:",
  "        os.unlink(tmp)",
  "    except OSError:",
  "        pass",
  "    raise",
  "print('updated')",
];

export const CLAUDE_TRUST_REMOTE_SCRIPT = [
  "import json, os, sys, tempfile",
  "path, cwd = sys.argv[1], sys.argv[2]",
  "try:",
  "    raw = open(path, encoding='utf-8').read()",
  "except FileNotFoundError:",
  "    raw = ''",
  "data = {}",
  "if raw.strip():",
  "    try:",
  "        data = json.loads(raw)",
  "    except Exception:",
  "        data = {}",
  "if not isinstance(data, dict):",
  "    data = {}",
  "projects = data.get('projects')",
  "if not isinstance(projects, dict):",
  "    projects = {}",
  "    data['projects'] = projects",
  "entry = projects.get(cwd)",
  "if not isinstance(entry, dict):",
  "    entry = {}",
  "if entry.get('hasTrustDialogAccepted') is True:",
  "    print('trusted')",
  "    sys.exit(0)",
  "entry = dict(entry)",
  "entry['hasTrustDialogAccepted'] = True",
  "projects[cwd] = entry",
  "text = json.dumps(data, indent=2, ensure_ascii=False) + '\\n'",
  ...REMOTE_CONFIG_WRITE,
].join("\n");

export const CODEX_TRUST_REMOTE_SCRIPT = [
  "import os, re, sys, tempfile",
  "path, cwd = sys.argv[1], sys.argv[2]",
  "escaped = cwd.replace('\\\\', '\\\\\\\\').replace('\"', '\\\\\"')",
  "header = '[projects.\"%s\"]' % escaped",
  "try:",
  "    raw = open(path, encoding='utf-8').read()",
  "except FileNotFoundError:",
  "    raw = ''",
  "in_section = False",
  "trusted = False",
  "for line in raw.splitlines():",
  "    trimmed = line.strip()",
  "    if trimmed.startswith('[') and trimmed.endswith(']'):",
  "        in_section = trimmed == header",
  "        continue",
  "    if in_section and re.match(r'^trust_level\\s*=\\s*\"trusted\"\\s*(?:#.*)?$', trimmed):",
  "        trusted = True",
  "        break",
  "if trusted:",
  "    print('trusted')",
  "    sys.exit(0)",
  "addition = '\\n[projects.\"%s\"]\\ntrust_level = \"trusted\"\\n' % escaped",
  "prefix = '\\n' if raw and not raw.endswith('\\n') else ''",
  "text = raw + prefix + addition",
  ...REMOTE_CONFIG_WRITE,
].join("\n");

async function recordRemoteTrusted({ provider, path, machine, homeDir }) {
  const configPath = provider === "codex" ? codexConfigPath(homeDir) : claudeConfigPath(homeDir);
  if (!configPath) return { ok: false, error: "Home folder unknown" };
  const script = provider === "codex" ? CODEX_TRUST_REMOTE_SCRIPT : CLAUDE_TRUST_REMOTE_SCRIPT;
  let lastError = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await exec("python3", ["-c", script, configPath, path], { on: machine, timeout: 15000 });
      if (r && r.code === 0) return { ok: true, path };
      lastError = String(r?.stderr || r?.stdout || "").trim().split(/\r?\n/).slice(-3).join("\n");
    } catch (err) {
      lastError = String(err?.message ?? err ?? "").trim();
    }
  }
  return { ok: false, error: lastError || "Could not update provider config" };
}

export async function recordFolderTrusted({ provider, cwd, machine = null, homeDir }) {
  const path = await resolveTrustPath(cwd, machine);
  if (!path) return { ok: true, path };
  if (machine) return recordRemoteTrusted({ provider, path, machine, homeDir });
  const on = machine || undefined;
  if (provider === "codex") {
    const configPath = codexConfigPath(homeDir);
    if (!configPath) return { ok: false, error: "Home folder unknown" };
    for (let attempt = 0; attempt < 2; attempt++) {
      let raw = null;
      try { raw = await readTextFile(configPath, { on }); } catch {}
      if (codexTrustedInToml(raw, path)) return { ok: true, path };
      const escaped = path.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      const addition = `\n[projects."${escaped}"]\ntrust_level = "trusted"\n`;
      const next = `${raw ?? ""}${raw && !raw.endsWith("\n") ? "\n" : ""}${addition}`;
      try {
        await writeTextFile(configPath, next, raw ?? null);
        return { ok: true, path };
      } catch (err) {
        if (attempt === 1) return { ok: false, error: String(err?.message ?? err) };
      }
    }
    return { ok: false, error: "Could not update Codex config" };
  }
  const configPath = claudeConfigPath(homeDir);
  if (!configPath) return { ok: false, error: "Home folder unknown" };
  for (let attempt = 0; attempt < 2; attempt++) {
    let raw = null;
    try { raw = await readTextFile(configPath, { on }); } catch {}
    let data = {};
    if (raw) {
      try { data = JSON.parse(raw); } catch { data = {}; }
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) data = {};
    if (!data.projects || typeof data.projects !== "object" || Array.isArray(data.projects)) data.projects = {};
    const entry = data.projects[path] && typeof data.projects[path] === "object" ? data.projects[path] : {};
    if (entry.hasTrustDialogAccepted === true) return { ok: true, path };
    data.projects[path] = { ...entry, hasTrustDialogAccepted: true };
    const next = JSON.stringify(data, null, 2) + "\n";
    try {
      await writeTextFile(configPath, next, raw ?? null);
      return { ok: true, path };
    } catch (err) {
      if (attempt === 1) return { ok: false, error: String(err?.message ?? err) };
    }
  }
  return { ok: false, error: "Could not update Claude config" };
}

export function promptDecision(prompt, optionIndex) {
  const opt = Array.isArray(prompt?.options) ? prompt.options[optionIndex] : null;
  return opt?.decision || (opt?.isDecline ? "decline" : opt?.isApprove ? "accept" : "decline");
}

export function questionAnswerText(answer) {
  if (!answer) return "";
  const parts = [];
  if (Array.isArray(answer.selectedIndices)) {
    for (const idx of answer.selectedIndices) {
      const label = answer.labels?.[idx];
      if (label) parts.push(label);
    }
  }
  const custom = String(answer.customText ?? "").trim();
  if (custom) parts.push(custom);
  return parts.join(", ");
}

export function answersForPrompt(prompt, answerMap) {
  const questions = Array.isArray(prompt?.questions) ? prompt.questions : [];
  const out = {};
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i];
    const qId = q.id || `q-${i}`;
    const ans = answerMap?.[qId];
    const text = questionAnswerText(ans);
    if (text) out[qId] = text;
  }
  return out;
}
