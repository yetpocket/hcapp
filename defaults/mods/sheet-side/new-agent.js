// New Agent dialog adapted from Persona's New Agent sheet: prompt composer with
// attachments and model/engine pill, recent setup cards, computer switcher, and
// collapsible advanced options (folder breadcrumbs/browser/recent folders,
// permission modes, effort, and optional git worktree).

import { div, image, svg } from "gpui-kit";
import { h_flex, v_flex, InputState, Input, TextareaState, Textarea, Scrollbar, ScrollHandle } from "gpui-base";
import { appHome, checking, closeOverlay, exec, focused, home, knownAgents, machines, panes, pickFiles, pickFolder, props, readTextFile, recentSpaces, run, shared, setShared, spaces, window } from "herdr";
import { coreMachines, formatPath, place } from "./spaces.js";
import { expandHome, filterDirs, joinPath, listDirectories, parentDir } from "./new-space.js";

const KNOWN_KEY = "new-menu.agents";
const RECENTS_KEY = "new-agent.recents";
const DRAFT_KEY = "new-agent.draft";
const LAST_MODE_KEY = "new-agent.mode";
const LAST_MODEL_KEY = "new-agent.model";
const LAST_EFFORT_KEY = "new-agent.effort";
const MAX_RECENTS = 20;
const MAX_RECENT_CARDS = 5;
const RECENT_CARD_WIDTH = 172;
const AGENT_DEBOUNCE_MS = 120;

export const CLAUDE_MODES = [
  { id: "", title: "跟随默认", detail: "按启动器或 Claude 配置自己的审批设置运行。" },
  { id: "default", title: "默认 (Ask)", detail: "修改文件或执行命令前询问确认。" },
  { id: "acceptEdits", title: "接受编辑", detail: "自动接受文件修改，命令仍需确认。" },
  { id: "plan", title: "仅规划", detail: "先分析和给出计划，不直接改动代码。" },
  { id: "bypassPermissions", title: "完全访问", detail: "跳过所有权限确认，Agent 可直接执行命令与修改文件。", bypass: true },
];

export const CODEX_MODES = [
  { id: "", title: "跟随默认", detail: "按 Codex 自己的审批配置运行。" },
  { id: "acceptEdits", title: "自动执行", detail: "以 --full-auto 模式在沙箱内自动执行。" },
  { id: "bypassPermissions", title: "完全访问", detail: "跳过所有审批与沙箱限制，直接执行命令。", bypass: true },
];

export const EFFORT_LEVELS = [
  { id: "", title: "默认" },
  { id: "low", title: "Low" },
  { id: "medium", title: "Medium" },
  { id: "high", title: "High" },
  { id: "max", title: "Max" },
];

const FALLBACK_CLAUDE_MODELS = [
  { model: "claude-opus-4-6", label: "Opus 4.6", description: "最强推理与编码能力" },
  { model: "claude-sonnet-4-6", label: "Sonnet 4.6", description: "速度与能力均衡" },
  { model: "claude-haiku-4-5", label: "Haiku 4.5", description: "快速轻量任务" },
];

const SETUP_FIELDS = ["machine", "cwd", "agent", "model", "mode", "effort"];

export function sameSetup(a, b) {
  return SETUP_FIELDS.every(k => (a?.[k] ?? "") === (b?.[k] ?? ""));
}

export function recordSetup(before, setup) {
  const clean = {
    machine: setup.machine ?? "",
    cwd: setup.cwd ?? "",
    agent: setup.agent ?? "claude",
    agentName: setup.agentName ?? "",
    model: setup.model ?? "",
    modelLabel: setup.modelLabel ?? "",
    mode: setup.mode ?? "",
    effort: setup.effort ?? "",
    at: setup.at ?? new Date().toISOString(),
  };
  return [clean, ...(before ?? []).filter(e => !sameSetup(e, clean))].slice(0, MAX_RECENTS);
}

export function removeSetup(before, setup) {
  return (before ?? []).filter(e => !sameSetup(e, setup));
}

const FORBIDDEN_FETCH_HEADERS = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
]);

function parseCustomHeaders(raw) {
  const out = {};
  if (typeof raw !== "string" || !raw.trim()) return out;
  for (const line of raw.split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const name = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    if (!name || !val || FORBIDDEN_FETCH_HEADERS.has(name.toLowerCase())) continue;
    out[name] = val;
  }
  return out;
}

export function buildGatewayModelsUrl(baseUrl) {
  const clean = String(baseUrl ?? "").trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(clean)) return "";
  return clean.endsWith("/v1")
    ? `${clean}/models?limit=1000`
    : `${clean}/v1/models?limit=1000`;
}

export function hasClaudeGatewayConfig(gateway) {
  if (!gateway || typeof gateway !== "object") return false;
  return Boolean(gateway.baseUrl || gateway.apiKeyHelper || gateway.authToken || gateway.apiKey);
}

export function parseGatewayModels(raw) {
  if (!raw) return [];
  let data = raw;
  if (typeof raw === "string") {
    if (!raw.trim()) return [];
    try {
      data = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  const list = Array.isArray(data)
    ? data
    : Array.isArray(data?.data)
      ? data.data
      : Array.isArray(data?.models)
        ? data.models
        : [];
  const models = [];
  const seen = new Set();
  for (const item of list) {
    if (typeof item === "string") {
      const model = item.trim();
      if (!model || seen.has(model)) continue;
      seen.add(model);
      models.push({ model, label: model, description: "" });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const model = String(item.id ?? item.model ?? item.slug ?? "").trim();
    if (!model || seen.has(model)) continue;
    seen.add(model);
    const label = String(item.display_name ?? item.label ?? item.name ?? model).trim() || model;
    const rawDesc = String(item.description ?? "").trim();
    const ownedBy = String(item.owned_by ?? "").trim();
    const description = rawDesc || (ownedBy ? `${ownedBy} · ${model}` : "");
    models.push({ model, label, description });
  }
  return models;
}

export function mergeClaudeGatewayModels(info, gatewayRaw) {
  const base = info && typeof info === "object" ? info : { defaultModel: "", defaultMode: "", models: [] };
  const gw = parseGatewayModels(gatewayRaw);
  if (!gw.length) return base;
  const byModel = new Map((base.models ?? []).map(m => [m.model, m]));
  const merged = gw.map(gm => {
    const cfg = byModel.get(gm.model);
    if (!cfg) return gm;
    const label = gm.label !== gm.model ? gm.label : (cfg.label || gm.label);
    const genericDesc = gm.description && gm.description.endsWith(` · ${gm.model}`);
    const description = (!genericDesc && gm.description) ? gm.description : (cfg.description || gm.description);
    return { model: gm.model, label, description };
  });
  return { ...base, models: merged };
}

const REMOTE_GATEWAY_MODELS_SCRIPT = `
base="$1"
[ -n "$base" ] || base="\${ANTHROPIC_BASE_URL:-}"
[ -n "$base" ] || exit 0
base="\${base%/}"
case "$base" in
  http://*|https://*) ;;
  *) exit 0 ;;
esac
case "$base" in
  */v1) url="\${base}/models?limit=1000" ;;
  *) url="\${base}/v1/models?limit=1000" ;;
esac
token="$3"
[ -n "$token" ] || token="\${ANTHROPIC_AUTH_TOKEN:-}"
apikey="$4"
[ -n "$apikey" ] || apikey="\${ANTHROPIC_API_KEY:-}"
helper_key=""
if [ -z "$token" ] && [ -z "$apikey" ] && [ -n "$2" ]; then
  helper_key="$(sh -c "$2" 2>/dev/null | tr -d '\\r\\n')"
fi
esc() { printf '%s' "$1" | tr -d '\\r\\n' | sed 's/\\\\/\\\\\\\\/g; s/"/\\\\"/g'; }
{
  printf 'url = "%s"\\n' "$(esc "$url")"
  printf 'header = "anthropic-version: 2023-06-01"\\n'
  printf 'header = "Accept: application/json"\\n'
  if [ -n "$token" ]; then
    printf 'header = "Authorization: Bearer %s"\\n' "$(esc "$token")"
  fi
  if [ -n "$apikey" ]; then
    printf 'header = "x-api-key: %s"\\n' "$(esc "$apikey")"
  fi
  if [ -n "$helper_key" ]; then
    printf 'header = "x-api-key: %s"\\n' "$(esc "$helper_key")"
    case "$url" in
      https://api.anthropic.com/*) ;;
      *) printf 'header = "Authorization: Bearer %s"\\n' "$(esc "$helper_key")" ;;
    esac
  fi
  if [ -n "$5" ]; then
    printf '%s\\n' "$5" | while IFS= read -r hline; do
      [ -n "$hline" ] || continue
      printf 'header = "%s"\\n' "$(esc "$hline")"
    done
  fi
} | curl -fsS --max-time 4 -K - 2>/dev/null
`;

export async function fetchClaudeGatewayModels(gateway, {
  machine = null,
  execFn = exec,
  fetchFn = typeof fetch === "function" ? fetch : null,
  platform = "",
  withTimeout = null,
} = {}) {
  if (!hasClaudeGatewayConfig(gateway)) return null;
  const customHeaders = gateway.customHeaders && typeof gateway.customHeaders === "object"
    ? gateway.customHeaders
    : {};
  const customLines = Object.entries(customHeaders)
    .map(([k, v]) => `${String(k).replace(/[\r\n]/g, "")}: ${String(v).replace(/[\r\n]/g, "")}`)
    .join("\n");

  if (machine) {
    if (typeof execFn !== "function") return null;
    try {
      const r = await execFn("sh", [
        "-lc",
        REMOTE_GATEWAY_MODELS_SCRIPT,
        "herdr-gw",
        gateway.baseUrl || "",
        gateway.apiKeyHelper || "",
        gateway.authToken || "",
        gateway.apiKey || "",
        customLines,
      ], { on: machine, timeout: 6000 });
      if (r?.code === 0 && typeof r.stdout === "string" && r.stdout.trim()) return r.stdout;
    } catch {}
    return null;
  }

  let baseUrl = gateway.baseUrl || "";
  if (!baseUrl && platform !== "windows" && typeof execFn === "function") {
    try {
      const envRes = await execFn("sh", ["-lc", 'printf "%s" "${ANTHROPIC_BASE_URL:-}"'], { timeout: 2500 });
      if (envRes?.code === 0 && typeof envRes.stdout === "string" && envRes.stdout.trim()) {
        baseUrl = envRes.stdout.trim();
      }
    } catch {}
  }
  const url = buildGatewayModelsUrl(baseUrl);
  if (!url || typeof fetchFn !== "function") return null;

  const authToken = String(gateway.authToken || "").replace(/[\r\n]/g, "").trim();
  const apiKey = String(gateway.apiKey || "").replace(/[\r\n]/g, "").trim();
  let helperKey = "";
  if (!authToken && !apiKey && gateway.apiKeyHelper && typeof execFn === "function") {
    try {
      const keyRes = await execFn("sh", ["-c", gateway.apiKeyHelper], { timeout: 4000 });
      if (keyRes?.code === 0 && typeof keyRes.stdout === "string") {
        helperKey = keyRes.stdout.replace(/[\r\n]/g, "").trim();
      }
    } catch {}
  }

  const headers = {
    "anthropic-version": "2023-06-01",
    Accept: "application/json",
  };
  for (const [k, v] of Object.entries(customHeaders)) {
    if (!FORBIDDEN_FETCH_HEADERS.has(k.toLowerCase())) {
      headers[k] = String(v).replace(/[\r\n]/g, "").trim();
    }
  }
  const hasHeader = (name) => Object.keys(headers).some(k => k.toLowerCase() === name);
  if (authToken && !hasHeader("authorization")) headers.Authorization = `Bearer ${authToken}`;
  if (apiKey && !hasHeader("x-api-key")) headers["x-api-key"] = apiKey;
  if (helperKey) {
    if (!hasHeader("x-api-key")) headers["x-api-key"] = helperKey;
    if (!hasHeader("authorization") && !/^https:\/\/api\.anthropic\.com\b/i.test(url)) {
      headers.Authorization = `Bearer ${helperKey}`;
    }
  }

  try {
    const req = fetchFn(url, { method: "GET", headers });
    const resp = typeof withTimeout === "function" ? await withTimeout(req, 4000) : await req;
    if (!resp?.ok) return null;
    const text = typeof resp.text === "function" ? await resp.text() : "";
    return typeof text === "string" && text.trim() ? text : null;
  } catch {
    return null;
  }
}

export function parseClaudeSettings(raw) {
  const emptyGateway = { baseUrl: "", apiKeyHelper: "", authToken: "", apiKey: "", customHeaders: {} };
  if (!raw) return { defaultModel: "", defaultMode: "", models: [], gateway: emptyGateway };
  try {
    const data = JSON.parse(raw);
    const defaultModel = typeof data?.model === "string" ? data.model : "";
    const defaultMode = typeof data?.permissions?.defaultMode === "string" ? data.permissions.defaultMode : "";
    const gateway = {
      baseUrl: typeof data?.env?.ANTHROPIC_BASE_URL === "string" ? data.env.ANTHROPIC_BASE_URL.trim().replace(/\/+$/, "") : "",
      apiKeyHelper: typeof data?.apiKeyHelper === "string" ? data.apiKeyHelper.trim() : "",
      authToken: typeof data?.env?.ANTHROPIC_AUTH_TOKEN === "string" ? data.env.ANTHROPIC_AUTH_TOKEN.trim() : "",
      apiKey: typeof data?.env?.ANTHROPIC_API_KEY === "string" ? data.env.ANTHROPIC_API_KEY.trim() : "",
      customHeaders: typeof data?.env?.ANTHROPIC_CUSTOM_HEADERS === "string" ? parseCustomHeaders(data.env.ANTHROPIC_CUSTOM_HEADERS) : {},
    };
    const models = [];
    const seen = new Set();
    const push = (model, label, description = "") => {
      if (typeof model !== "string" || !model.trim() || seen.has(model)) return;
      seen.add(model);
      models.push({ model, label: (typeof label === "string" && label.trim()) || model, description: typeof description === "string" ? description : "" });
    };
    const pickerOpts = data?.modelPicker?.options;
    if (Array.isArray(pickerOpts)) {
      for (const opt of pickerOpts) {
        if (typeof opt === "string") push(opt, opt);
        else if (opt && typeof opt === "object") push(opt.model ?? opt.id, opt.label ?? opt.name ?? opt.model, opt.description);
      }
    }
    if (Array.isArray(data?.availableModels)) {
      for (const m of data.availableModels) {
        if (typeof m === "string") push(m, m);
        else if (m && typeof m === "object") push(m.model ?? m.id, m.label ?? m.name ?? m.model, m.description);
      }
    }
    if (defaultModel && !seen.has(defaultModel)) push(defaultModel, defaultModel);
    return { defaultModel, defaultMode, models, gateway };
  } catch {
    return { defaultModel: "", defaultMode: "", models: [], gateway: emptyGateway };
  }
}

export function isClaudeAgent(agent) {
  const key = (agent?.key ?? "").toLowerCase();
  const cmd = (agent?.run?.[0] ?? "").toLowerCase();
  return key === "claude" || key.startsWith("claude-") || cmd === "claude";
}

export function isCodexAgent(agent) {
  const key = (agent?.key ?? "").toLowerCase();
  const cmd = (agent?.run?.[0] ?? "").toLowerCase();
  return key === "codex" || key.startsWith("codex-") || cmd === "codex";
}

export function modesForAgent(agent) {
  if (isClaudeAgent(agent)) return CLAUDE_MODES;
  if (isCodexAgent(agent)) return CODEX_MODES;
  return [];
}

export function normalizeMode(mode, agent) {
  if (typeof mode !== "string") return "";
  return modesForAgent(agent).some(m => m.id === mode) ? mode : "";
}

function isKnownMode(mode) {
  return typeof mode === "string"
    && (CLAUDE_MODES.some(m => m.id === mode) || CODEX_MODES.some(m => m.id === mode));
}

export function buildAgentArgv(agent, { model = "", mode = "", effort = "" } = {}) {
  const base = Array.isArray(agent?.run) && agent.run.length ? [...agent.run] : ["claude"];
  const m = (model ?? "").trim();
  const perm = (mode ?? "").trim();
  const eff = (effort ?? "").trim();
  if (isClaudeAgent(agent)) {
    if (m) base.push("--model", m);
    if (perm === "bypassPermissions") base.push("--dangerously-skip-permissions");
    else if (perm) base.push("--permission-mode", perm);
    if (eff) base.push("--effort", eff);
  } else if (isCodexAgent(agent)) {
    if (m) base.push("-m", m);
    if (perm === "bypassPermissions") base.push("--dangerously-bypass-approvals-and-sandbox");
    else if (perm === "acceptEdits") base.push("--full-auto");
  }
  return base;
}

export function buildTaskText(prompt, attachments) {
  const text = (prompt ?? "").trim();
  const files = (attachments ?? []).filter(Boolean);
  if (!files.length) return text;
  const list = files.join("\n");
  return text ? `${text}\n\n${list}` : list;
}

export function folderBaseName(path) {
  if (!path) return "";
  const clean = path.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!clean) return "/";
  const parts = clean.split("/");
  return parts[parts.length - 1] || "/";
}

export function breadcrumbs(dir) {
  if (!dir) return [];
  const norm = dir.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!norm || norm === "/") return [{ label: "/", path: "/" }];
  const parts = norm.split("/").filter(Boolean);
  const out = [];
  if (norm.startsWith("/")) out.push({ label: "/", path: "/" });
  let acc = norm.startsWith("/") ? "" : "";
  for (let i = 0; i < parts.length; i++) {
    acc = i === 0 && !norm.startsWith("/") ? parts[i] : `${acc}/${parts[i]}`;
    out.push({ label: parts[i], path: acc });
  }
  return out;
}

function normalizePath(path) {
  return (path ?? "").replace(/\\/g, "/").replace(/\/+$/, "") || "/";
}

function slugBranch(text) {
  const clean = (text ?? "").trim().normalize("NFC")
    .replace(/[^\p{L}\p{M}\p{N}._/-]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return clean || `agent-${Math.floor(Date.now() / 1000) % 100000}`;
}

function modeLabel(mode, agent) {
  if (!mode) return "";
  const list = isCodexAgent(agent) ? CODEX_MODES : CLAUDE_MODES;
  return list.find(m => m.id === mode)?.title ?? mode;
}

function agentPic(agent, size, t) {
  if (!agent?.icon) return svg("icons/agent.svg").size(size).flex_none().text_color(t.muted);
  return agent.tint
    ? svg(agent.icon).size(size).flex_none().text_color(t.foreground)
    : image(agent.icon).size(size).flex_none();
}

export class NewAgentDialog {
  constructor(options, cx) {
    const activeSpace = spaces().find(s => s.active);
    this.machine = options?.machine !== undefined ? (options.machine || null) : (activeSpace?.machine ?? null);
    this.homes = { "": typeof home === "function" ? (home() ?? "") : "" };
    this.machines = [];
    this.agentsByMachine = {};
    this.claudeByMachine = {};
    this.recents = this.loadRecents();
    this.pickedRecent = "";

    this.prompt = this.loadDraft();
    this.attachments = [];
    this.agentKey = "";
    this.model = "";
    this.mode = this.loadLastMode();
    this.effort = "";
    this._modelTouched = false;
    this._effortTouched = false;
    this.modelOpen = false;
    this.modelFilter = "";

    this.advancedOpen = true;
    this.dirTab = "browse"; // "browse" | "recent"
    this.folderText = this.defaultFolder(this.machine);
    this.entries = [];
    this.currentDir = "";
    this.loadingDirs = false;
    this.dirError = null;
    this.dirReq = 0;
    this.debounceToken = 0;

    this.inWorktree = false;
    this.worktreeBranch = "";
    this.launching = false;
    this.error = null;
    this.promptFocused = true;
    this.folderFocused = false;
    this.dragging = false;

    this.handle = cx.focus_handle();
    this.bodyScroll = ScrollHandle.new();
    this.dirScroll = ScrollHandle.new();
    this.modelScroll = ScrollHandle.new();
    this.recentsScroll = ScrollHandle.new();

    const mac = window()?.platform === "macos";
    this.promptInput = TextareaState.new({
      value: this.prompt,
      placeholder: `你想让它做什么…（${mac ? "⌘ ↵" : "Ctrl+↵"} 启动）`,
      rows: 3,
    });
    this.promptInput.on("change", (_e, cx) => {
      this.prompt = this.promptInput.value();
      this.saveDraft(this.prompt);
      this.error = null;
      cx.notify();
    });
    this.promptInput.on("focus", (_e, cx) => { this.promptFocused = true; cx.notify(); });
    this.promptInput.on("blur", (_e, cx) => { this.promptFocused = false; cx.notify(); });

    this.folderInput = InputState.new({ value: this.folderText, placeholder: "~/codes/project" });
    this.folderInput.on("change", (_e, cx) => {
      const next = this.folderInput.value();
      if (next === this.folderText) return;
      this.folderText = next;
      this.pickedRecent = "";
      this.error = null;
      this.scheduleLoadDirs(cx);
      cx.notify();
    });
    this.folderInput.on("focus", (_e, cx) => { this.folderFocused = true; cx.notify(); });
    this.folderInput.on("blur", (_e, cx) => { this.folderFocused = false; cx.notify(); });

    this.modelFilterInput = InputState.new({ value: "", placeholder: "搜索模型或输入自定义模型 ID…" });
    this.modelFilterInput.on("change", (_e, cx) => {
      this.modelFilter = this.modelFilterInput.value();
      cx.notify();
    });

    this.branchInput = InputState.new({ value: "", placeholder: "分支名（留空自动生成）" });
    this.branchInput.on("change", (_e, cx) => {
      this.worktreeBranch = this.branchInput.value();
      cx.notify();
    });

    const cached = shared(KNOWN_KEY)?.[this.machine ?? ""];
    if (Array.isArray(cached) && cached.length) {
      this.agentsByMachine[this.machine ?? ""] = cached;
      this.ensureSelectedAgent();
    } else {
      this.restoreAgentPrefs();
    }

    this.promptInput.focus();
    if (checking()) return;
    cx.timer.after(180, () => this.promptInput.focus());
    this.loadMachines(cx);
    this.loadMachineContext(this.machine, cx);
    this.loadDirs(cx);
  }

  loadRecents() {
    if (checking()) return [];
    try {
      const raw = localStorage.getItem(RECENTS_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.slice(0, MAX_RECENTS) : [];
    } catch { return []; }
  }

  saveRecents(list) {
    this.recents = list;
    if (checking()) return;
    try { localStorage.setItem(RECENTS_KEY, JSON.stringify(list)); } catch {}
  }

  loadDraft() {
    if (checking()) return "";
    try { return localStorage.getItem(DRAFT_KEY) ?? ""; } catch { return ""; }
  }

  saveDraft(text) {
    if (checking()) return;
    try {
      if (text) localStorage.setItem(DRAFT_KEY, text);
      else localStorage.removeItem(DRAFT_KEY);
    } catch {}
  }

  loadLastMode() {
    if (checking()) return "";
    const saved = shared(LAST_MODE_KEY);
    if (typeof saved === "string") return isKnownMode(saved) ? saved : "";
    const recentMode = this.recents[0]?.mode;
    if (typeof recentMode === "string") return isKnownMode(recentMode) ? recentMode : "";
    return "";
  }

  saveLastMode(mode) {
    if (checking()) return;
    setShared(LAST_MODE_KEY, isKnownMode(mode) ? mode : "");
  }

  prefKey(machine, agentKey) {
    return JSON.stringify([machine ?? "", agentKey || "claude"]);
  }

  readPrefMap(storageKey) {
    if (checking()) return {};
    try {
      const raw = localStorage.getItem(storageKey);
      const parsed = raw ? JSON.parse(raw) : null;
      return parsed && !Array.isArray(parsed) && typeof parsed === "object" ? parsed : {};
    } catch { return {}; }
  }

  writePrefMap(storageKey, key, value) {
    if (checking()) return;
    try {
      const map = this.readPrefMap(storageKey);
      map[key] = value;
      localStorage.setItem(storageKey, JSON.stringify(map));
    } catch {}
  }

  loadLastModel(machine = this.machine, agentKey = this.selectedAgent().key) {
    if (checking()) return "";
    const key = this.prefKey(machine, agentKey);
    const map = this.readPrefMap(LAST_MODEL_KEY);
    if (Object.prototype.hasOwnProperty.call(map, key)) {
      return typeof map[key] === "string" ? map[key].trim() : "";
    }
    const recent = this.recents.find(r => (r.machine ?? "") === (machine ?? "") && (r.agent || "claude") === (agentKey || "claude"));
    return typeof recent?.model === "string" ? recent.model.trim() : "";
  }

  saveLastModel(model, machine = this.machine, agentKey = this.selectedAgent().key) {
    const clean = typeof model === "string" ? model.trim() : "";
    this.writePrefMap(LAST_MODEL_KEY, this.prefKey(machine, agentKey), clean);
  }

  loadLastEffort(machine = this.machine, agentKey = this.selectedAgent().key) {
    if (checking()) return "";
    const valid = (v) => typeof v === "string" && EFFORT_LEVELS.some(l => l.id === v) ? v : "";
    const key = this.prefKey(machine, agentKey);
    const map = this.readPrefMap(LAST_EFFORT_KEY);
    if (Object.prototype.hasOwnProperty.call(map, key)) {
      return valid(map[key]);
    }
    const recent = this.recents.find(r => (r.machine ?? "") === (machine ?? "") && (r.agent || "claude") === (agentKey || "claude"));
    return valid(recent?.effort);
  }

  saveLastEffort(effort, machine = this.machine, agentKey = this.selectedAgent().key) {
    const clean = typeof effort === "string" && EFFORT_LEVELS.some(l => l.id === effort) ? effort : "";
    this.writePrefMap(LAST_EFFORT_KEY, this.prefKey(machine, agentKey), clean);
  }

  restoreAgentPrefs(agent = this.selectedAgent()) {
    const supportsModel = isClaudeAgent(agent) || isCodexAgent(agent);
    const supportsEffort = isClaudeAgent(agent);
    if (!this._modelTouched) {
      this.model = supportsModel ? this.loadLastModel(this.machine, agent.key) : "";
    }
    if (!this._effortTouched) {
      this.effort = supportsEffort ? this.loadLastEffort(this.machine, agent.key) : "";
    }
  }

  defaultFolder(machine) {
    const on = machine || null;
    const f = focused();
    const ps = panes();
    const sp = spaces();
    let cwd = "";
    if (f?.pane) {
      const pane = ps.find(p => p.pane === f.pane);
      const paneSpace = pane ? sp.find(s => (s.tabs ?? []).some(t => t.id === pane.tab)) : null;
      if (paneSpace && (paneSpace.machine ?? null) === on && pane.cwd) cwd = pane.cwd;
    }
    if (!cwd) {
      const match = sp.find(s => (s.machine ?? null) === on && s.active) ?? sp.find(s => (s.machine ?? null) === on);
      if (match) cwd = place(match, ps) || "";
    }
    if (!cwd) {
      const recent = this.recents.find(r => (r.machine || null) === on);
      if (recent?.cwd) cwd = recent.cwd;
    }
    if (!cwd) return "~";
    return formatPath(cwd, on, this.homes[on ?? ""]);
  }

  availableMachines() {
    const map = new Map([[null, { name: null, online: true }]]);
    for (const s of spaces()) if (s.machine && !map.has(s.machine)) map.set(s.machine, { name: s.machine, online: true });
    for (const m of machines()) {
      if (!m.name) continue;
      map.set(m.name, { name: m.name, online: m.layout === "ready" || m.layout === "loading" });
    }
    for (const m of this.machines) {
      map.set(m.name, { name: m.name, online: m.state === "connected" });
    }
    if (this.machine && !map.has(this.machine)) map.set(this.machine, { name: this.machine, online: true });
    const remotes = [...map.values()].filter(m => m.name !== null).sort((a, b) => a.name.localeCompare(b.name));
    return [map.get(null), ...remotes];
  }

  machineAgents() {
    return this.agentsByMachine[this.machine ?? ""] ?? [];
  }

  selectedAgent() {
    const list = this.machineAgents();
    return list.find(a => a.key === this.agentKey)
      ?? list.find(a => a.installed && isClaudeAgent(a))
      ?? list.find(a => a.installed)
      ?? list[0]
      ?? { key: "claude", name: "Claude Code", icon: "icons/claude.svg", tint: false, run: ["claude"], installed: true };
  }

  ensureSelectedAgent() {
    const list = this.machineAgents();
    if (!list.length) return;
    if (!this.agentKey || !list.some(a => a.key === this.agentKey)) {
      const pick = list.find(a => a.installed && isClaudeAgent(a)) ?? list.find(a => a.installed) ?? list[0];
      if (pick) this.agentKey = pick.key;
    }
    const agent = this.selectedAgent();
    this.mode = normalizeMode(this.mode, agent);
    this.restoreAgentPrefs(agent);
  }

  claudeInfo() {
    return this.claudeByMachine[this.machine ?? ""] ?? { defaultModel: "", defaultMode: "", models: [] };
  }

  modelOptions() {
    const info = this.claudeInfo();
    return info.models.length ? info.models : FALLBACK_CLAUDE_MODELS;
  }

  modelDisplayLabel(modelId) {
    const id = modelId || this.claudeInfo().defaultModel;
    if (!id) return "";
    const match = this.modelOptions().find(o => o.model === id);
    return match?.label || id;
  }

  loadMachines(cx) {
    cx.spawn(async cx => {
      try {
        const known = await coreMachines();
        if (known) {
          this.machines = known;
          cx.notify();
        }
      } catch {}
    });
  }

  loadMachineContext(machine, cx) {
    const on = machine || null;
    const key = on ?? "";
    const cached = shared(KNOWN_KEY)?.[key];
    if (Array.isArray(cached) && cached.length && !this.agentsByMachine[key]) {
      this.agentsByMachine[key] = cached;
      if (this.machine === on) this.ensureSelectedAgent();
    }
    cx.spawn(async cx => {
      try {
        const list = await knownAgents({ on });
        this.agentsByMachine[key] = list;
        setShared(KNOWN_KEY, { ...(shared(KNOWN_KEY) ?? {}), [key]: list });
        if (this.machine === on) this.ensureSelectedAgent();
        cx.notify();
      } catch {}
    });
    cx.spawn(async cx => {
      try {
        let homeDir = this.homes[key];
        if (!homeDir && on) {
          const r = await exec("sh", ["-c", 'printf "%s" "$HOME"'], { on });
          if (r.code === 0 && r.stdout.trim()) {
            homeDir = r.stdout.trim();
            this.homes[key] = homeDir;
          }
        }
        if (!homeDir) return;
        const raw = await readTextFile(joinPath(homeDir, ".claude/settings.json"), { on });
        const info = parseClaudeSettings(raw);
        this.claudeByMachine[key] = info;
        cx.notify();
        if (!checking() && hasClaudeGatewayConfig(info.gateway)) {
          const withTimeout = (promise, ms) => new Promise((resolve, reject) => {
            let settled = false;
            let sync = true;
            cx.timer.after(ms, () => {
              if (sync || settled) return;
              settled = true;
              reject(new Error("gateway request timed out"));
            });
            sync = false;
            Promise.resolve(promise).then(
              val => { if (!settled) { settled = true; resolve(val); } },
              err => { if (!settled) { settled = true; reject(err); } },
            );
          });
          const liveRaw = await fetchClaudeGatewayModels(info.gateway, {
            machine: on,
            execFn: exec,
            platform: window()?.platform ?? "",
            withTimeout,
          });
          if (liveRaw) {
            this.claudeByMachine[key] = mergeClaudeGatewayModels(info, liveRaw);
            cx.notify();
          }
        }
      } catch {}
    });
  }

  scheduleLoadDirs(cx) {
    const token = ++this.debounceToken;
    cx.timer.after(AGENT_DEBOUNCE_MS, cx => {
      if (token !== this.debounceToken) return;
      this.loadDirs(cx);
    });
  }

  loadDirs(cx) {
    const id = ++this.dirReq;
    const on = this.machine;
    const raw = (this.folderText ?? "").trim() || "~";
    this.loadingDirs = true;
    this.dirError = null;
    cx.notify();
    cx.spawn(async cx => {
      try {
        const res = await listDirectories(raw, on, this.homes[on ?? ""]);
        if (id !== this.dirReq) return;
        if (res.homeDir) this.homes[on ?? ""] = res.homeDir;
        this.currentDir = res.dir;
        this.entries = filterDirs(res.names, res.filter);
        this.loadingDirs = false;
        this.dirError = null;
      } catch (e) {
        if (id !== this.dirReq) return;
        this.entries = [];
        this.loadingDirs = false;
        this.dirError = String(e?.message ?? e);
      }
      cx.notify();
    });
  }

  recentFolders() {
    const on = this.machine || null;
    const homeDir = this.homes[on ?? ""];
    const seen = new Set();
    const out = [];
    const add = (raw) => {
      if (!raw) return;
      const abs = expandHome(raw, homeDir);
      const norm = normalizePath(abs);
      if (seen.has(norm)) return;
      seen.add(norm);
      out.push({ path: abs, name: folderBaseName(abs), display: formatPath(abs, on, homeDir) });
    };
    const ps = panes();
    // Recently used setups first: the newest project stays on top even when
    // many spaces are open and the list has to cut off.
    for (const r of this.recents) {
      if ((r.machine || null) === on) add(r.cwd);
    }
    for (const s of spaces()) {
      if ((s.machine ?? null) !== on) continue;
      add(place(s, ps) || s.folder);
    }
    if (!on) {
      for (const rs of recentSpaces()) add(rs.folder);
    }
    return out.slice(0, 12);
  }

  recentCards() {
    const list = this.availableMachines();
    const byName = new Map(list.map(m => [m.name ?? "", m]));
    const cards = [];
    for (const setup of this.recents) {
      if (cards.length >= MAX_RECENT_CARDS) break;
      const m = byName.get(setup.machine ?? "");
      if (m) cards.push({ setup, online: m.online });
    }
    return cards;
  }

  applyRecent(setup, cx) {
    const nextMachine = setup.machine || null;
    const machineChanged = nextMachine !== this.machine;
    this.machine = nextMachine;
    this.agentKey = setup.agent || "";
    this.model = setup.model || "";
    this.mode = setup.mode || "";
    this.effort = setup.effort || "";
    this._modelTouched = true;
    this._effortTouched = true;
    this.pickedRecent = JSON.stringify(SETUP_FIELDS.map(k => setup[k] ?? ""));
    this.error = null;
    const display = formatPath(setup.cwd, nextMachine, this.homes[nextMachine ?? ""]);
    this.folderText = display;
    this.folderInput.set_value(display);
    if (machineChanged) this.loadMachineContext(nextMachine, cx);
    else this.ensureSelectedAgent();
    this.loadDirs(cx);
    cx.notify();
  }

  switchMachine(machine, cx) {
    const next = machine || null;
    if (next === this.machine) return;
    this.machine = next;
    this.pickedRecent = "";
    this.entries = [];
    this.currentDir = "";
    this.dirError = null;
    this.error = null;
    this._modelTouched = false;
    this._effortTouched = false;
    this.restoreAgentPrefs();
    this.folderText = this.defaultFolder(next);
    this.folderInput.set_value(this.folderText);
    this.loadMachineContext(next, cx);
    this.loadDirs(cx);
    cx.notify();
  }

  navigateTo(absPath, cx) {
    const display = formatPath(absPath, this.machine, this.homes[this.machine ?? ""]);
    this.folderText = display;
    this.folderInput.set_value(display);
    this.pickedRecent = "";
    this.dirTab = "browse";
    this.loadDirs(cx);
    cx.notify();
  }

  browseLocal(cx) {
    if (this.machine) return;
    cx.spawn(async cx => {
      try {
        const picked = await pickFolder({ prompt: "选择目录" });
        if (picked) this.navigateTo(picked, cx);
      } catch (e) {
        this.error = String(e?.message ?? e);
        cx.notify();
      }
    });
  }

  addAttachments(paths) {
    for (const p of paths ?? []) {
      if (typeof p === "string" && p && !this.attachments.includes(p)) {
        this.attachments.push(p);
      }
    }
  }

  pickAttachmentFiles(cx) {
    if (this.machine) return;
    cx.spawn(async cx => {
      try {
        const picked = await pickFiles({ prompt: "添加文件或图片", multiple: true });
        if (picked?.length) {
          this.addAttachments(picked);
          cx.notify();
        }
      } catch (e) {
        this.error = String(e?.message ?? e);
        cx.notify();
      }
    });
  }

  async createWorktree(folder, on, homeDir) {
    const top = await exec("git", ["rev-parse", "--path-format=absolute", "--show-toplevel"], { cwd: folder, on });
    const common = await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: folder, on });
    if (top.code !== 0 || common.code !== 0) {
      throw new Error("当前目录不是 Git 仓库，无法创建 worktree。");
    }
    const commonPath = common.stdout.trim();
    const repoName = commonPath.endsWith("/.git")
      ? folderBaseName(commonPath.slice(0, -5))
      : folderBaseName(commonPath).replace(/\.git$/, "");
    let baseDir = "~/.herdr/worktrees";
    try {
      const rawSettings = await readTextFile(`${appHome()}/settings.json`);
      const configured = rawSettings ? JSON.parse(rawSettings)?.worktrees?.directory : null;
      if (typeof configured === "string" && configured.trim()) baseDir = configured.trim();
    } catch {}
    const rootDir = expandHome(baseDir, homeDir);
    const branch = slugBranch(this.worktreeBranch || this.prompt || folderBaseName(folder));
    const checkout = joinPath(joinPath(rootDir, repoName), branch.replace(/\//g, "-"));
    const add = await exec("git", ["worktree", "add", "-b", branch, checkout], { cwd: folder, on });
    if (add.code !== 0) {
      throw new Error((add.stderr || add.stdout || "创建 worktree 失败").trim());
    }
    return checkout;
  }

  start(cx) {
    if (this.launching) return;
    const rawFolder = (this.folderText ?? "").trim();
    if (!rawFolder) {
      this.error = "请先选择一个目录";
      cx.notify();
      return;
    }
    const on = this.machine;
    const agent = this.selectedAgent();
    const argv = buildAgentArgv(agent, { model: this.model, mode: this.mode, effort: this.effort });
    const task = buildTaskText(this.prompt, this.attachments);
    const launchedModel = this.model;
    const launchedMode = this.mode;
    const launchedEffort = this.effort;

    this.launching = true;
    this.error = null;
    cx.notify();

    cx.spawn(async cx => {
      try {
        let homeDir = this.homes[on ?? ""];
        if (!homeDir && on && (rawFolder === "~" || rawFolder.startsWith("~/"))) {
          const r = await exec("sh", ["-c", 'printf "%s" "$HOME"'], { on });
          const resolvedHome = r.code === 0 ? r.stdout.trim() : "";
          if (!resolvedHome) {
            this.launching = false;
            this.error = (r.stderr || r.stdout || "").trim() || "Folder not found";
            cx.notify();
            return;
          }
          homeDir = resolvedHome;
          this.homes[on] = homeDir;
        }
        let targetFolder = expandHome(rawFolder, homeDir);
        if (targetFolder === "~") targetFolder = homeDir || "";
        const recordedFolder = targetFolder || rawFolder;

        let launchedWorktree = false;
        if (this.inWorktree && targetFolder) {
          targetFolder = await this.createWorktree(targetFolder, on, homeDir);
          launchedWorktree = true;
        }

        const setup = {
          machine: on ?? "",
          cwd: recordedFolder,
          agent: agent.key,
          agentName: agent.name,
          model: launchedModel,
          modelLabel: launchedModel ? this.modelDisplayLabel(launchedModel) : "",
          mode: launchedMode,
          effort: launchedEffort,
        };
        this.saveRecents(recordSetup(this.recents, setup));
        if (modesForAgent(agent).length) this.saveLastMode(launchedMode);
        if (isClaudeAgent(agent) || isCodexAgent(agent)) this.saveLastModel(launchedModel, on, agent.key);
        if (isClaudeAgent(agent)) this.saveLastEffort(launchedEffort, on, agent.key);
        this.saveDraft("");

        const ps = panes();
        const existingSpace = !launchedWorktree && targetFolder
          ? spaces().find(s => (s.machine ?? null) === on && normalizePath(place(s, ps) || s.folder) === normalizePath(targetFolder))
          : null;

        const overlay = props()?.overlay;
        if (overlay) closeOverlay(overlay);

        // Claude Code and Codex open in Chat view by default (users can toggle to Terminal
        // in the top-right tab bar anytime); other agents open directly in Terminal view.
        const launchedAt = Date.now();
        const knownTerminals = ps.map(p => p.terminal).filter(Boolean);
        setShared("agents.freshLaunch", {
          known: knownTerminals,
          empty: !task,
          at: launchedAt,
        });
        const wantChat = isClaudeAgent(agent) || isCodexAgent(agent);
        if (wantChat) {
          setShared("chat.preferNextTab", {
            spaceId: existingSpace?.id ?? null,
            machine: on ?? null,
            at: launchedAt,
          });
          if (task) {
            setShared("chat.pendingLaunch", {
              text: (this.prompt ?? "").trim(),
              formattedText: task,
              attachments: (this.attachments ?? []).filter(Boolean),
              provider: isCodexAgent(agent) ? "codex" : "claude",
              model: launchedModel || "",
              spaceId: existingSpace?.id ?? null,
              machine: on ?? null,
              cwd: targetFolder || "",
              knownTerminals,
              at: launchedAt,
            });
          }
        }

        if (existingSpace) {
          run("tab.new", {
            space: existingSpace.id,
            folder: targetFolder,
            argv,
            ...(task ? { task } : {}),
          });
        } else {
          run("space.new", {
            machine: on ?? "",
            ...(targetFolder ? { folder: targetFolder } : {}),
            argv,
            ...(task ? { task } : {}),
          });
        }

        if (wantChat) {
          run("layout.select", { stack: "work-mode", child: "chat" });
          setShared("work.mode", "chat");
          run("chat.focus");
        } else if (shared("work.mode") === "chat") {
          run("layout.select", { stack: "work-mode", child: "main" });
          setShared("work.mode", "main");
        }
      } catch (e) {
        this.launching = false;
        this.error = String(e?.message ?? e);
        cx.notify();
      }
    });
  }

  key(e, cx) {
    if (e.key === "escape") {
      if (this.modelOpen) {
        this.modelOpen = false;
        cx.notify();
      } else {
        closeOverlay(props()?.overlay);
      }
      cx.stop_propagation();
      return;
    }
    if (e.key === "enter" && (e.modifiers?.platform || e.modifiers?.control)) {
      this.start(cx);
      cx.stop_propagation();
    }
  }

  renderModelPanel(t, agent) {
    const agentsList = this.machineAgents();
    const installed = agentsList.filter(a => a.installed);
    const showAgents = installed.length ? installed : [agent];
    const isClaude = isClaudeAgent(agent);
    const isCodex = isCodexAgent(agent);
    const info = this.claudeInfo();
    const query = (this.modelFilter ?? "").trim().toLowerCase();
    const options = this.modelOptions().filter(o => !query || o.model.toLowerCase().includes(query) || o.label.toLowerCase().includes(query));
    const exactTyped = query && !options.some(o => o.model.toLowerCase() === query);

    return v_flex().mt(8).p(10).gap(10).rounded(10).border_1().border_color(t.input).bg(t.surface)
      .child(v_flex().gap(6)
        .child(div().text_size(11).text_color(t.dim).child("Agent 引擎"))
        .child(h_flex().gap(6).flex_wrap().children(showAgents.slice(0, 12).map(a => {
          const active = a.key === agent.key;
          return h_flex().id(`na-agent-${a.key}`).h(28).px(9).gap(6).items_center().rounded(7)
            .border_1().border_color(active ? t.accent : t.border)
            .bg(active ? t.selected : t.background)
            .text_size(12).when(active, el => el.font_medium()).text_color(active ? t.foreground : t.muted)
            .hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
            .on_click((_e, cx) => {
              this.agentKey = a.key;
              this._modelTouched = false;
              this._effortTouched = false;
              if (!isClaudeAgent(a) && !isCodexAgent(a)) {
                this.model = "";
                this.mode = "";
                this.effort = "";
              } else {
                this.mode = normalizeMode(this.mode, a);
                this.restoreAgentPrefs(a);
              }
              this.pickedRecent = "";
              cx.notify();
            })
            .child(agentPic(a, 13, t))
            .child(a.name);
        }))))
      .when(isClaude || isCodex, el => el.child(v_flex().gap(6)
        .child(div().text_size(11).text_color(t.dim).child("模型"))
        .child(Input.new(this.modelFilterInput).h(32).px(9).rounded(7).border_1().border_color(t.input)
          .bg(t.background).text_size(12).text_color(t.foreground))
        .child(v_flex().id("na-model-scroll-boundary").flex_none()
          // Let the native scroller handle the wheel before stopping it at this wrapper.
          .on_scroll_wheel((_e, cx) => {
            if (this.modelScroll.content_size().height > this.modelScroll.viewport_size().height) cx.stop_propagation();
          })
          .child(v_flex().id("na-model-list").h(isClaude ? 132 : 64).p(3).rounded(7).border_1().border_color(t.border).bg(t.background)
            .overflow_y_scrollbar().mode("hover").track_scroll(this.modelScroll)
            .child(h_flex().id("na-model-default").h(28).px(8).gap(6).flex_none().items_center().rounded(6)
              .when(!this.model, r => r.bg(t.selected)).hover(s => s.bg(t.hover)).cursor_pointer()
              .on_click((_e, cx) => { this.model = ""; this._modelTouched = true; this.saveLastModel(""); this.modelOpen = false; cx.notify(); })
              .child(div().flex_1().truncate().text_size(12).text_color(t.foreground).child("跟随模型配置"))
              .when(Boolean(info.defaultModel) && isClaude, r => r.child(div().flex_none().max_w(180).truncate().text_size(11).text_color(t.dim).child(this.modelDisplayLabel(info.defaultModel))))
              .when(!this.model, r => r.child(svg("mods/workspace-chrome/check.svg").size(12).flex_none().text_color(t.accent))))
            .when(Boolean(exactTyped), listEl => listEl.child(
              h_flex().id("na-model-typed").h(28).px(8).gap(6).flex_none().items_center().rounded(6)
                .hover(s => s.bg(t.hover)).cursor_pointer()
                .on_click((_e, cx) => { this.model = this.modelFilter.trim(); this._modelTouched = true; this.saveLastModel(this.model); this.modelOpen = false; cx.notify(); })
                .child(div().flex_1().truncate().text_size(12).text_color(t.accent).child(`使用手输模型：${this.modelFilter.trim()}`)),
            ))
            .when(isClaude, listEl => listEl.children(options.map((opt, idx) => {
              const active = this.model === opt.model;
              return h_flex().id(`na-model-opt-${idx}`).h(28).px(8).gap(6).flex_none().items_center().rounded(6)
                .when(active, r => r.bg(t.selected)).hover(s => s.bg(t.hover)).cursor_pointer()
                .on_click((_e, cx) => { this.model = opt.model; this._modelTouched = true; this.saveLastModel(opt.model); this.modelOpen = false; cx.notify(); })
                .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.foreground).child(opt.label))
                .when(opt.label !== opt.model, r => r.child(div().flex_none().max_w(160).truncate().text_size(10.5).text_color(t.dim).child(opt.model)))
                .when(active, r => r.child(svg("mods/workspace-chrome/check.svg").size(12).flex_none().text_color(t.accent)));
            })))))))
      .when(isClaude, el => el.child(v_flex().gap(6)
        .child(div().text_size(11).text_color(t.dim).child("思考深度"))
        .child(h_flex().gap(6).flex_wrap().children(EFFORT_LEVELS.map(lvl => {
          const active = this.effort === lvl.id;
          return h_flex().id(`na-effort-${lvl.id || "default"}`).h(26).px(9).items_center().rounded(6)
            .border_1().border_color(active ? t.accent : t.border)
            .bg(active ? t.selected : t.background)
            .text_size(11.5).text_color(active ? t.foreground : t.muted)
            .hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
            .on_click((_e, cx) => { this.effort = lvl.id; this._effortTouched = true; this.saveLastEffort(lvl.id); cx.notify(); })
            .child(lvl.title);
        })))));
  }

  render(t) {
    const agent = this.selectedAgent();
    const isClaude = isClaudeAgent(agent);
    const isCodex = isCodexAgent(agent);
    const info = this.claudeInfo();
    const allMachines = this.availableMachines();
    const cards = this.recentCards();
    const homeDir = this.homes[this.machine ?? ""];
    const pillLabel = this.model
      ? this.modelDisplayLabel(this.model)
      : (isClaude && info.defaultModel ? this.modelDisplayLabel(info.defaultModel) : agent.name);
    const modeText = modeLabel(this.mode, agent);
    const channelSummary = [
      agent.name,
      this.model ? this.modelDisplayLabel(this.model) : (isClaude && info.defaultModel ? `${this.modelDisplayLabel(info.defaultModel)}（默认）` : "跟随默认配置"),
      this.effort ? `Effort: ${this.effort}` : "",
    ].filter(Boolean).join(" · ");
    const advancedSummary = [
      this.folderText || "~",
      modeText,
      this.inWorktree ? "Worktree" : "",
    ].filter(Boolean).join(" · ");
    const crumbs = breadcrumbs(this.currentDir);
    const up = parentDir(this.currentDir);
    const recentDirs = this.dirTab === "recent" ? this.recentFolders() : [];
    const modes = modesForAgent(agent);

    const footerButton = (id, text, primary, disabled, action) => h_flex().id(id).h(34).px(16).items_center().justify_center().rounded(9)
      .border_1().border_color(primary ? t.solid : t.border)
      .bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : t.foreground)
      .text_size(13).font_medium()
      .when(disabled, el => el.opacity(0.45))
      .when(!disabled, el => el.cursor_pointer().hover(s => s.opacity(0.88)).on_click(action))
      .child(text);

    return v_flex().id("new-agent-dialog").track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx))
      .size_full().min_h(0).bg(t.popover).text_color(t.foreground)
      // Header
      .child(h_flex().flex_none().px(18).pt(16).pb(10).items_center().justify_between()
        .child(div().text_size(15).font_semibold().child("新建 Agent"))
        .child(h_flex().id("na-close").size(26).items_center().justify_center().rounded(6)
          .text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
          .on_click(() => closeOverlay(props()?.overlay))
          .child(svg("mods/workspace-chrome/x.svg").size(14))))
      // Scrollable body
      .child(v_flex().id("na-body").flex_1().min_h(0).px(18).pb(12).gap(14)
        .overflow_y_scrollbar().mode("hover").track_scroll(this.bodyScroll)
        // 1. Prompt composer
        .child(v_flex().flex_none().gap(6)
          .child(div().text_size(12).text_color(t.muted).child("你想让它做什么？（可选）"))
          .child(v_flex().id("na-composer").rounded(10).border_1()
            .border_color(this.dragging || this.promptFocused ? t.accent : t.input)
            .bg(t.background)
            // Keep wheel scrolling inside the prompt composer from bubbling into `#na-body`
            // even after the textarea reaches its top or bottom boundary.
            .on_scroll_wheel((_e, cx) => { cx.stop_propagation(); })
            .on_drop((e, cx) => {
              this.dragging = false;
              if (e?.paths?.length) this.addAttachments(e.paths);
              cx.notify();
            })
            .when(this.attachments.length > 0, el => el.child(
              h_flex().px(10).pt(8).gap(6).flex_wrap().children(this.attachments.map((filePath, idx) =>
                h_flex().id(`na-att-${idx}`).h(24).px(8).gap(5).items_center().rounded(6)
                  .bg(t.raised).border_1().border_color(t.border).text_size(11).text_color(t.foreground)
                  .child(svg("mods/workspace-chrome/file-text.svg").size(11).flex_none().text_color(t.dim))
                  .child(div().max_w(180).truncate().child(folderBaseName(filePath)))
                  .child(div().id(`na-att-rm-${idx}`).text_color(t.dim).hover(s => s.text_color(t.foreground)).cursor_pointer()
                    .on_click((_e, cx) => { this.attachments = this.attachments.filter((_, i) => i !== idx); cx.notify(); })
                    .child("×")),
              )),
            ))
            .child(Textarea.new(this.promptInput).h(86).px(12).py(9).text_size(13).text_color(t.foreground))
            .child(h_flex().px(10).pb(8).pt(2).gap(6).items_center()
              .when(!this.machine, el => el.child(
                h_flex().id("na-attach").size(26).flex_none().items_center().justify_center().rounded(6)
                  .text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
                  .tooltip("添加图片或文件")
                  .on_click((_e, cx) => this.pickAttachmentFiles(cx))
                  .child(svg("mods/workspace-chrome/plus.svg").size(14)),
              ))
              .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim)
                .child(this.machine ? "启动后自动作为首条消息发送" : "粘贴或拖入图片和文件 · 启动后发送"))
              .child(h_flex().id("na-model-pill").h(28).px(9).gap(6).flex_none().items_center().rounded(7)
                .bg(this.modelOpen ? t.selected : t.raised).border_1().border_color(this.modelOpen ? t.accent : t.border)
                .text_size(12).font_medium().text_color(t.foreground)
                .hover(s => s.bg(t.hover)).cursor_pointer()
                .on_click((_e, cx) => { this.modelOpen = !this.modelOpen; cx.notify(); })
                .child(agentPic(agent, 14, t))
                .child(div().max_w(185).truncate().child(pillLabel))
                .child(svg(`mods/workspace-chrome/chevron-${this.modelOpen ? "down" : "right"}.svg`).size(11).flex_none().text_color(t.dim)))))
          // Engine & channel summary row
          .child(h_flex().id("na-engine-row").pt(2).gap(6).items_center().cursor_pointer()
            .on_click((_e, cx) => { this.modelOpen = !this.modelOpen; cx.notify(); })
            .child(div().flex_none().text_size(12).font_medium().text_color(t.accent).child("引擎与渠道"))
            .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.dim).child(channelSummary)))
          .when(this.modelOpen, el => el.child(this.renderModelPanel(t, agent))))
        // 2. Recent setups
        .when(cards.length > 0, el => el.child(v_flex().flex_none().gap(7)
          .child(h_flex().items_center().justify_between()
            .child(div().text_size(12).text_color(t.muted).child("最近"))
            .child(div().id("na-recents-clear").px(6).py(2).rounded(5).text_size(11).text_color(t.dim)
              .hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
              .on_click((_e, cx) => { this.saveRecents([]); this.pickedRecent = ""; cx.notify(); })
              .child("清除")))
          // Cards keep one width and scroll sideways, so five fit without
          // squeezing the text; a wide dialog still shows the extra room.
          .child(div().relative().flex_none().min_w(0).pb(7)
            .child(h_flex().id("na-recents-scroll").gap(8).items_stretch().overflow_x_scroll().track_scroll(this.recentsScroll)
              .on_scroll_wheel((_e, cx) => {
                if (this.recentsScroll.content_size().width > this.recentsScroll.viewport_size().width) cx.stop_propagation();
              })
              .children(cards.map(({ setup, online }, idx) => {
                const key = JSON.stringify(SETUP_FIELDS.map(k => setup[k] ?? ""));
                const picked = this.pickedRecent === key;
                const bypass = setup.mode === "bypassPermissions";
                const machineLabel = setup.machine || "This computer";
                const secondLine = [
                  setup.agentName || setup.agent || "Claude Code",
                  setup.modelLabel || setup.model || "跟随模型配置",
                ].filter(Boolean).join(" · ");
                return v_flex().id(`na-recent-${idx}`).flex_none().w(RECENT_CARD_WIDTH).min_w(RECENT_CARD_WIDTH).p(9).gap(3).rounded(9)
                  .border_1().border_color(picked ? t.accent : t.border)
                  .bg(picked ? t.selected : t.surface)
                  .when(!online, c => c.opacity(0.45))
                  .when(online, c => c.hover(s => s.bg(t.hover)).cursor_pointer()
                    .on_click((_e, cx) => this.applyRecent(setup, cx)))
                  .on_mouse_down("right", (_e, cx) => {
                    cx.stop_propagation();
                    this.saveRecents(removeSetup(this.recents, setup));
                    if (picked) this.pickedRecent = "";
                    cx.notify();
                  })
                  .tooltip(`${setup.cwd}\n右键移除此最近配置`)
                  .child(h_flex().gap(4).items_center().min_w(0)
                    .child(div().flex_initial().min_w(0).truncate().text_size(12).font_semibold().text_color(t.foreground).child(folderBaseName(setup.cwd) || "~"))
                    .child(div().flex_none().text_size(11).text_color(t.dim).child("·"))
                    .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(machineLabel)))
                  .child(div().min_w(0).truncate().text_size(11).text_color(t.muted).child(secondLine))
                  .when(bypass || Boolean(setup.mode) || Boolean(setup.effort), c => c.child(
                    div().min_w(0).truncate().text_size(11)
                      .text_color(bypass ? t.blocked : t.dim)
                      .child([bypass ? "⚠ 完全访问" : (setup.mode ? modeLabel(setup.mode, { key: setup.agent }) : ""), setup.effort].filter(Boolean).join(" · ")),
                  ));
              })))
            .child(Scrollbar.horizontal("na-recents-scroll").absolute().left(0).right(0).bottom(0).h(6)))))
        // 3. Computer switcher
        .child(v_flex().flex_none().gap(7)
          .child(div().text_size(12).text_color(t.muted).child("电脑"))
          .child(h_flex().gap(8).flex_wrap().children(allMachines.map(m => {
            const active = m.name === this.machine;
            return h_flex().id(`na-machine-${m.name ?? "local"}`).h(32).px(12).gap(7).flex_none().items_center().rounded(8)
              .when(active, el => el.bg(t.solid).text_color(t.solid_foreground).font_semibold())
              .when(!active, el => el.bg(t.surface).border_1().border_color(t.border).text_color(t.muted)
                .when(m.online, b => b.hover(s => s.bg(t.hover).text_color(t.foreground))))
              .when(!m.online, el => el.opacity(0.45))
              .when(m.online, el => el.cursor_pointer().on_click((_e, cx) => this.switchMachine(m.name, cx)))
              .text_size(12.5)
              .child(div().size(7).rounded_full().flex_none().bg(m.online ? t.ansi2 : t.dim))
              .child(m.name ?? "This computer");
          }))))
        // 4. Collapsible Advanced Options (Folder + Permission Mode + Worktree)
        .child(v_flex().flex_none().rounded(10).border_1().border_color(t.border).bg(t.surface)
          .child(h_flex().id("na-advanced-toggle").px(12).py(10).gap(8).items_center().justify_between()
            .hover(s => s.bg(t.hover)).cursor_pointer()
            .on_click((_e, cx) => { this.advancedOpen = !this.advancedOpen; cx.notify(); })
            .child(v_flex().flex_1().min_w(0).gap(2)
              .child(div().text_size(12.5).font_medium().text_color(t.foreground).child("高级选项"))
              .child(div().min_w(0).truncate().text_size(11).text_color(t.dim).child(advancedSummary)))
            .child(h_flex().flex_none().gap(5).items_center().text_size(11.5).text_color(t.dim)
              .child(this.mode || this.inWorktree ? "已配置" : (this.advancedOpen ? "收起" : "展开"))
              .child(svg(`mods/workspace-chrome/chevron-${this.advancedOpen ? "down" : "right"}.svg`).size(12))))
          .when(this.advancedOpen, el => el.child(v_flex().px(12).pb(12).pt(8).gap(12).border_t(1).border_color(t.border)
            // Folder input + browser/recent
            .child(v_flex().gap(7)
              .child(h_flex().items_center().justify_between()
                .child(div().text_size(11.5).text_color(t.muted).child("目录"))
                .child(h_flex().gap(6).items_center()
                  .child(div().id("na-folder-home").px(6).py(2).rounded(5).text_size(11).text_color(t.dim)
                    .hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
                    .on_click((_e, cx) => this.navigateTo(homeDir || "~", cx))
                    .child("~ 主目录"))
                  .when(!this.machine, b => b.child(
                    h_flex().id("na-folder-pick").px(7).py(2).gap(4).items_center().rounded(5)
                      .bg(t.raised).border_1().border_color(t.border).text_size(11).text_color(t.foreground)
                      .hover(s => s.bg(t.hover)).cursor_pointer()
                      .on_click((_e, cx) => this.browseLocal(cx))
                      .child(svg("mods/workspace-chrome/folder.svg").size(11))
                      .child("系统选择…"),
                  ))))
              .child(h_flex().h(36).px(10).gap(6).items_center().rounded(8).border_1()
                .border_color(this.folderFocused ? t.accent : t.input).bg(t.background)
                .child(Input.new(this.folderInput).flex_1().min_w(0).text_size(12.5).text_color(t.foreground))
                .when(Boolean(this.folderText), clearEl => clearEl.child(
                  h_flex().id("na-folder-clear").size(20).flex_none().items_center().justify_center().rounded(4)
                    .text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
                    .on_click((_e, cx) => {
                      this.folderText = "";
                      this.folderInput.set_value("");
                      this.loadDirs(cx);
                      cx.notify();
                    })
                    .child(svg("mods/workspace-chrome/x.svg").size(12)),
                )))
              // Breadcrumbs + Browse/Recent tabs + folder list
              .child(v_flex().rounded(8).border_1().border_color(t.border).bg(t.background)
                .child(h_flex().flex_none().h(32).px(8).gap(4).items_center().border_b(1).border_color(t.border)
                  .when(Boolean(up) && this.dirTab === "browse", b => b.child(
                    h_flex().id("na-dir-up").size(22).flex_none().items_center().justify_center().rounded(5)
                      .text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
                      .tooltip("上一级目录")
                      .on_click((_e, cx) => this.navigateTo(up, cx))
                      .child(svg("mods/workspace-chrome/chevron-left.svg").size(12)),
                  ))
                  .child(h_flex().flex_1().min_w(0).gap(2).items_center().overflow_x_scroll()
                    .when(this.dirTab === "browse", b => b.children(crumbs.flatMap((c, i) => {
                      const last = i === crumbs.length - 1;
                      const seg = div().id(`na-crumb-${i}`).px(4).py(2).rounded(4).flex_none()
                        .text_size(11.5).when(last, x => x.font_medium().text_color(t.foreground))
                        .when(!last, x => x.text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground)))
                        .cursor_pointer()
                        .on_click((_e, cx) => this.navigateTo(c.path, cx))
                        .child(c.label);
                      return i > 0 && crumbs[i - 1].label !== "/" ? [div().flex_none().text_size(11).text_color(t.dim).child("/"), seg] : [seg];
                    })))
                    .when(this.dirTab === "recent", b => b.child(div().px(4).text_size(11.5).text_color(t.dim).child("最近用过的目录"))))
                  .when(this.loadingDirs && this.dirTab === "browse", b => b.child(
                    svg("mods/workspace-chrome/spinner.svg").size(11).flex_none().text_color(t.working).spin(900),
                  ))
                  .child(h_flex().flex_none().p(2).gap(2).rounded(6).bg(t.surface).border_1().border_color(t.border)
                    .child(div().id("na-tab-browse").px(7).py(2).rounded(4).text_size(11)
                      .when(this.dirTab === "browse", x => x.bg(t.raised).text_color(t.foreground).font_medium())
                      .when(this.dirTab !== "browse", x => x.text_color(t.dim).hover(s => s.text_color(t.foreground)))
                      .cursor_pointer().on_click((_e, cx) => { this.dirTab = "browse"; cx.notify(); }).child("浏览"))
                    .child(div().id("na-tab-recent").px(7).py(2).rounded(4).text_size(11)
                      .when(this.dirTab === "recent", x => x.bg(t.raised).text_color(t.foreground).font_medium())
                      .when(this.dirTab !== "recent", x => x.text_color(t.dim).hover(s => s.text_color(t.foreground)))
                      .cursor_pointer().on_click((_e, cx) => { this.dirTab = "recent"; cx.notify(); }).child("最近用过"))))
                .child(v_flex().id("na-dir-scroll-boundary").flex_none().overflow_hidden()
                  .on_scroll_wheel((_e, cx) => {
                    if (this.dirScroll.content_size().height > this.dirScroll.viewport_size().height) cx.stop_propagation();
                  })
                  .child(v_flex().id("na-dir-list").h(140).p(4).overflow_y_scrollbar().mode("hover").track_scroll(this.dirScroll)
                  .when(this.dirTab === "browse" && Boolean(this.dirError), b => b.child(
                    div().px(8).py(8).text_size(12).text_color(t.blocked).child(this.dirError),
                  ))
                  .when(this.dirTab === "browse" && !this.dirError && !this.loadingDirs && this.entries.length === 0, b => b.child(
                    div().px(8).py(8).text_size(12).text_color(t.dim).child("没有子目录"),
                  ))
                  .when(this.dirTab === "browse" && !this.dirError, b => b.children(this.entries.map((name, i) => {
                    const full = joinPath(this.currentDir, name);
                    return h_flex().id(`na-dir-${i}`).h(28).px(8).gap(8).flex_none().items_center().rounded(6)
                      .text_size(12.5).text_color(t.foreground).hover(s => s.bg(t.hover)).cursor_pointer()
                      .on_click((_e, cx) => this.navigateTo(full, cx))
                      .child(svg("mods/workspace-chrome/folder.svg").size(13).flex_none().text_color(t.dim))
                      .child(div().flex_1().min_w(0).truncate().child(name))
                      .child(svg("mods/workspace-chrome/chevron-right.svg").size(11).flex_none().text_color(t.dim));
                  })))
                  .when(this.dirTab === "recent" && recentDirs.length === 0, b => b.child(
                    div().px(8).py(8).text_size(12).text_color(t.dim).child("暂无最近目录"),
                  ))
                  .when(this.dirTab === "recent", b => b.children(recentDirs.map((d, i) =>
                    h_flex().id(`na-recent-dir-${i}`).h(30).px(8).gap(8).flex_none().items_center().rounded(6)
                      .hover(s => s.bg(t.hover)).cursor_pointer()
                      .on_click((_e, cx) => this.navigateTo(d.path, cx))
                      .child(svg("mods/workspace-chrome/clock.svg").size(12).flex_none().text_color(t.dim))
                      .child(div().flex_none().text_size(12).font_medium().text_color(t.foreground).child(d.name))
                      .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(d.display)),
                  )))))))
            // Permission mode
            .when(modes.length > 0, mEl => mEl.child(v_flex().gap(6)
              .child(div().text_size(11.5).text_color(t.muted).child("权限模式"))
              .child(h_flex().gap(6).flex_wrap().children(modes.map(m => {
                const active = this.mode === m.id;
                return h_flex().id(`na-mode-${m.id || "default"}`).h(28).px(10).gap(4).items_center().rounded(7)
                  .border_1().border_color(active ? (m.bypass ? t.blocked : t.accent) : t.border)
                  .bg(active ? t.selected : t.background)
                  .text_size(12).when(active, x => x.font_medium())
                  .text_color(m.bypass && active ? t.blocked : active ? t.foreground : t.muted)
                  .hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
                  .on_click((_e, cx) => { this.mode = m.id; this.saveLastMode(m.id); this.pickedRecent = ""; cx.notify(); })
                  .child(m.bypass ? `⚠ ${m.title}` : m.title);
              })))
              .child(div().text_size(11).text_color(this.mode === "bypassPermissions" ? t.blocked : t.dim)
                .child(modes.find(m => m.id === this.mode)?.detail ?? "")))))
            // Git worktree option
            .child(v_flex().gap(6)
              .child(h_flex().id("na-worktree-toggle").h(28).px(8).gap(8).items_center().rounded(7)
                .bg(this.inWorktree ? t.selected : t.background).border_1().border_color(this.inWorktree ? t.accent : t.border)
                .hover(s => s.bg(t.hover)).cursor_pointer()
                .on_click((_e, cx) => { this.inWorktree = !this.inWorktree; cx.notify(); })
                .child(svg("mods/workspace-chrome/branch.svg").size(13).flex_none().text_color(this.inWorktree ? t.accent : t.dim))
                .child(div().flex_1().text_size(12).text_color(t.foreground).child("在新 Git Worktree 里启动"))
                .child(div().text_size(11).text_color(this.inWorktree ? t.accent : t.dim).child(this.inWorktree ? "已开启" : "关闭")))
              .when(this.inWorktree, wEl => wEl.child(
                Input.new(this.branchInput).h(32).px(9).rounded(7).border_1().border_color(t.input)
                  .bg(t.background).text_size(12).text_color(t.foreground),
              ))))))
      // Footer
      .child(h_flex().flex_none().px(18).py(12).gap(10).items_center().justify_between().border_t(1).border_color(t.border)
        .child(div().flex_1().min_w(0).truncate().text_size(11.5)
          .text_color(this.error ? t.blocked : t.dim)
          .child(this.error || `${this.folderText || "选择目录"} · ${this.machine ?? "This computer"}`))
        .child(h_flex().flex_none().gap(8).items_center()
          .child(footerButton("na-cancel", "取消", false, false, () => closeOverlay(props()?.overlay)))
          .child(footerButton("na-start", this.launching ? "启动中…" : "启动", true, this.launching || !(this.folderText ?? "").trim(), (_e, cx) => this.start(cx)))));
  }
}
