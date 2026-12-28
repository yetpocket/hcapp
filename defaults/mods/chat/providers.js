// Provider/model discovery and shared transcript helpers for Claude Code and Codex.

export const DEFAULT_EFFORTS = ["low", "medium", "high", "max"];

export const PERMISSION_MODES = [
  { id: "default", label: "Ask", description: "Ask before edits and shell commands" },
  { id: "acceptEdits", label: "Auto-edit", description: "Auto-accept file edits (Codex: --full-auto)" },
  { id: "plan", label: "Plan", description: "Analyze and plan without direct edits" },
  { id: "bypassPermissions", label: "Full access", description: "Bypass approval prompts and sandbox restrictions" },
];

const FALLBACK_CLAUDE_MODELS = [
  { id: "claude-opus-4-6", label: "Claude Opus 4.6", description: "Deep reasoning and coding" },
  { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", description: "Balanced speed and capability" },
  { id: "claude-haiku-4-5", label: "Claude Haiku 4.5", description: "Fast lightweight tasks" },
];

const FALLBACK_CODEX_MODELS = [
  { id: "gpt-5.3-codex", label: "GPT-5.3 Codex", description: "Agentic coding model" },
  { id: "gpt-5.4", label: "GPT-5.4", description: "General frontier reasoning" },
];

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|tiff?)$/i;

export function isImagePath(path) {
  return typeof path === "string" && IMAGE_EXT.test(path.trim());
}

export function formatEffort(effort) {
  const e = String(effort ?? "").trim().toLowerCase();
  if (!e) return "";
  if (e === "xhigh") return "XHigh";
  return e.charAt(0).toUpperCase() + e.slice(1);
}

export function stripAnsi(text) {
  return String(text ?? "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "");
}

export function classifyProviderError(raw) {
  const s = stripAnsi(raw).toLowerCase();
  if (!s) return "generic";
  if (
    /usage[_ -]?limit|rate[_ -]?limit|too many requests|429|quota exceeded|out of (?:extra )?usage|hit your .*limit|credit balance is too low/.test(s)
  ) {
    return "usage_limit";
  }
  if (/missing environment variable|api[_ -]?key.*(?:missing|not set|required)|env.*not set/.test(s)) {
    return "missing_env";
  }
  if (/401|unauthorized|authentication failed|invalid api key|oauth.*expired|token expired|not logged in|please log in/.test(s)) {
    return "auth";
  }
  if (/econnrefused|enotfound|etimedout|network error|connection refused|timed out|502|503|504/.test(s)) {
    return "network";
  }
  return "generic";
}

export function parseModelContextTag(model) {
  const m = String(model ?? "").toLowerCase();
  const tag = m.match(/\[(\d+(?:\.\d+)?)\s*([km])\]/);
  if (!tag) return null;
  const num = Number.parseFloat(tag[1]);
  if (!Number.isFinite(num) || num <= 0) return null;
  return Math.round(num * (tag[2] === "m" ? 1_000_000 : 1_000));
}

export function estimateContextLimit(model) {
  const m = String(model ?? "").toLowerCase();
  if (!m) return 200_000;
  const tagged = parseModelContextTag(m);
  if (tagged) return tagged;
  if (/\b1m\b|gemini-(?:1\.5|[234])|deepseek-v4|gpt-6|seed-code/.test(m)) return 1_000_000;
  if (/gpt-5|codex|o3|o4/.test(m)) return 272_000;
  if (/claude/.test(m)) return 200_000;
  if (/deepseek/.test(m)) return 128_000;
  return 200_000;
}

export function categorizeToolName(name) {
  const n = String(name ?? "").toLowerCase();
  if (!n) return "tool";
  if (n === "bash" || n === "shell" || n === "command_execution" || n === "exec_command" || n === "shell_command") {
    return "command";
  }
  if (
    n === "edit" || n === "multiedit" || n === "write" || n === "notebookedit" ||
    n === "file_change" || n === "apply_patch" || n === "str_replace_editor"
  ) {
    return "file-change";
  }
  if (n === "read" || n === "file_read" || n === "view_file") {
    return "file-read";
  }
  if (n === "grep" || n === "glob" || n === "websearch" || n === "webfetch" || n === "web_search" || n === "file_search") {
    return "search";
  }
  if (n === "todowrite" || n === "taskcreate" || n === "taskupdate" || n === "update_plan" || n === "exitplanmode") {
    return "plan";
  }
  if (n === "askuserquestion") {
    return "question";
  }
  return "tool";
}

export function computeDiffSummary(oldStr, newStr, maxLines = 18) {
  const oldLines = oldStr === null || oldStr === undefined || oldStr === "" ? [] : String(oldStr).split(/\r?\n/);
  const newLines = newStr === null || newStr === undefined || newStr === "" ? [] : String(newStr).split(/\r?\n/);
  if (!oldLines.length && !newLines.length) return null;

  // Trim shared prefix/suffix for concise diff hunks.
  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) {
    start++;
  }
  let endOld = oldLines.length - 1;
  let endNew = newLines.length - 1;
  while (endOld >= start && endNew >= start && oldLines[endOld] === newLines[endNew]) {
    endOld--;
    endNew--;
  }
  const removedLines = oldLines.slice(start, endOld + 1);
  const addedLines = newLines.slice(start, endNew + 1);
  const removed = removedLines.length;
  const added = addedLines.length;
  if (!added && !removed) return null;

  const previewLines = [];
  const half = Math.max(4, Math.floor(maxLines / 2));
  for (const line of removedLines.slice(0, half)) {
    previewLines.push(`- ${line}`);
  }
  if (removedLines.length > half) {
    previewLines.push(`… (-${removedLines.length - half} more lines)`);
  }
  for (const line of addedLines.slice(0, maxLines - previewLines.length)) {
    previewLines.push(`+ ${line}`);
  }
  if (addedLines.length > Math.max(0, maxLines - Math.min(removedLines.length, half))) {
    const shownAdded = Math.max(0, maxLines - previewLines.length);
    const remaining = addedLines.length - Math.min(addedLines.length, maxLines - Math.min(removedLines.length, half));
    if (remaining > 0 && shownAdded === 0) {
      previewLines.push(`… (+${remaining} more lines)`);
    }
  }
  return { added, removed, preview: previewLines.slice(0, maxLines + 2).join("\n") };
}

export function extractProposedPlan(text) {
  const s = String(text ?? "");
  const match = s.match(/<proposed_plan>([\s\S]*?)<\/proposed_plan>/i);
  if (!match) return null;
  const markdown = match[1].trim();
  if (!markdown) return null;
  const stripped = s.replace(match[0], "").trim();
  return { markdown, stripped };
}

const ENV_MODEL_KEYS = [
  ["ANTHROPIC_MODEL", "Default model"],
  ["ANTHROPIC_DEFAULT_OPUS_MODEL", "Opus default"],
  ["ANTHROPIC_DEFAULT_SONNET_MODEL", "Sonnet default"],
  ["ANTHROPIC_DEFAULT_HAIKU_MODEL", "Haiku default"],
  ["ANTHROPIC_DEFAULT_FABLE_MODEL", "Fable default"],
  ["CLAUDE_CODE_SUBAGENT_MODEL", "Subagent default"],
];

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
      const id = item.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const taggedCtx = parseModelContextTag(id);
      models.push({
        id,
        label: id,
        description: "",
        efforts: DEFAULT_EFFORTS,
        defaultEffort: "high",
        ...(taggedCtx ? { contextWindow: taggedCtx } : {}),
      });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const id = String(item.id ?? item.model ?? item.slug ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = String(item.display_name ?? item.label ?? item.name ?? id).trim() || id;
    const rawDesc = String(item.description ?? "").trim();
    const ownedBy = String(item.owned_by ?? "").trim();
    const description = rawDesc || (ownedBy ? `${ownedBy} · ${id}` : "");
    const taggedCtx = parseModelContextTag(id);
    const explicitCw = Number(item.contextWindow ?? item.context_window ?? item.max_context_tokens ?? 0) || null;
    const contextWindow = taggedCtx || explicitCw;
    models.push({
      id,
      label,
      description,
      efforts: DEFAULT_EFFORTS,
      defaultEffort: "high",
      ...(contextWindow ? { contextWindow } : {}),
    });
  }
  return models;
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
  execFn = null,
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
      if (r?.code === 0 && typeof r.stdout === "string" && r.stdout.trim()) {
        return r.stdout;
      }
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

  let authToken = String(gateway.authToken || "").replace(/[\r\n]/g, "").trim();
  let apiKey = String(gateway.apiKey || "").replace(/[\r\n]/g, "").trim();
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
  if (authToken && !hasHeader("authorization")) {
    headers.Authorization = `Bearer ${authToken}`;
  }
  if (apiKey && !hasHeader("x-api-key")) {
    headers["x-api-key"] = apiKey;
  }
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

export function parseClaudeSettings(raw, extraRaws = []) {
  const raws = (Array.isArray(raw) ? raw : [raw, ...(Array.isArray(extraRaws) ? extraRaws : [])])
    .filter(r => typeof r === "string" && r.trim());
  const emptyGateway = { baseUrl: "", apiKeyHelper: "", authToken: "", apiKey: "", customHeaders: {} };
  if (!raws.length) {
    return { defaultModel: "", defaultMode: "", defaultEffort: "", maxContextTokens: null, hasExplicitList: false, models: [], gateway: emptyGateway };
  }
  let defaultModel = "";
  let defaultMode = "";
  let defaultEffort = "";
  let maxContextTokens = null;
  let hasExplicitList = false;
  let baseUrl = "";
  let apiKeyHelper = "";
  let authToken = "";
  let apiKey = "";
  const customHeaders = {};
  const models = [];
  const seen = new Set();
  const push = (id, label, description = "", contextWindow = null) => {
    if (typeof id !== "string" || !id.trim() || seen.has(id.trim())) return;
    const cleanId = id.trim();
    seen.add(cleanId);
    const taggedCtx = parseModelContextTag(cleanId);
    models.push({
      id: cleanId,
      label: (typeof label === "string" && label.trim()) || cleanId,
      description: typeof description === "string" ? description.trim() : "",
      efforts: DEFAULT_EFFORTS,
      defaultEffort: "high",
      ...(contextWindow || taggedCtx ? { contextWindow: contextWindow || taggedCtx } : {}),
    });
  };
  const pushList = (list) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (typeof item === "string") push(item, item);
      else if (item && typeof item === "object") {
        const cw = Number(item.contextWindow ?? item.context_window ?? item.maxContextTokens ?? 0) || null;
        push(item.model ?? item.id ?? item.slug, item.label ?? item.name ?? item.display_name ?? item.model ?? item.id, item.description, cw);
      }
    }
  };
  for (const text of raws) {
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      continue;
    }
    if (!data || typeof data !== "object") continue;
    if (typeof data.model === "string" && data.model.trim()) defaultModel = data.model.trim();
    if (typeof data.apiKeyHelper === "string" && data.apiKeyHelper.trim()) apiKeyHelper = data.apiKeyHelper.trim();
    if (typeof data.permissions?.defaultMode === "string" && data.permissions.defaultMode.trim()) {
      defaultMode = data.permissions.defaultMode.trim();
    }
    if (typeof data.effortLevel === "string" && data.effortLevel.trim()) {
      defaultEffort = data.effortLevel.trim().toLowerCase();
    }
    const pickerOpts = data.modelPicker?.options;
    if (Array.isArray(pickerOpts) && pickerOpts.length) {
      hasExplicitList = true;
      pushList(pickerOpts);
    }
    if (Array.isArray(data.availableModels) && data.availableModels.length) {
      hasExplicitList = true;
      pushList(data.availableModels);
    }
    if (Array.isArray(data.models) && data.models.length) {
      hasExplicitList = true;
      pushList(data.models);
    }
    if (data.modelOverrides && typeof data.modelOverrides === "object") {
      for (const [alias, target] of Object.entries(data.modelOverrides)) {
        if (typeof target === "string" && target.trim()) push(target, target, `Override for ${alias}`);
      }
    }
    if (data.env && typeof data.env === "object") {
      if (typeof data.env.ANTHROPIC_BASE_URL === "string" && data.env.ANTHROPIC_BASE_URL.trim()) {
        baseUrl = data.env.ANTHROPIC_BASE_URL.trim().replace(/\/+$/, "");
      }
      if (typeof data.env.ANTHROPIC_AUTH_TOKEN === "string" && data.env.ANTHROPIC_AUTH_TOKEN.trim()) {
        authToken = data.env.ANTHROPIC_AUTH_TOKEN.trim();
      }
      if (typeof data.env.ANTHROPIC_API_KEY === "string" && data.env.ANTHROPIC_API_KEY.trim()) {
        apiKey = data.env.ANTHROPIC_API_KEY.trim();
      }
      if (typeof data.env.ANTHROPIC_CUSTOM_HEADERS === "string" && data.env.ANTHROPIC_CUSTOM_HEADERS.trim()) {
        Object.assign(customHeaders, parseCustomHeaders(data.env.ANTHROPIC_CUSTOM_HEADERS));
      }
      const envMax = Number(data.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS || data.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW || 0);
      if (Number.isFinite(envMax) && envMax > 0) maxContextTokens = Math.round(envMax);
      for (const [envKey, desc] of ENV_MODEL_KEYS) {
        const val = data.env[envKey];
        if (typeof val === "string" && val.trim()) push(val, val, desc);
      }
    }
  }
  if (defaultModel && !seen.has(defaultModel)) {
    push(defaultModel, defaultModel);
  }
  return {
    defaultModel,
    defaultMode,
    defaultEffort,
    maxContextTokens,
    hasExplicitList,
    models,
    gateway: { baseUrl, apiKeyHelper, authToken, apiKey, customHeaders },
  };
}

export function parseCodexToml(raw) {
  const result = {
    defaultModel: "",
    defaultProvider: "",
    defaultEffort: "",
    catalogPath: "",
  };
  if (!raw || typeof raw !== "string") return result;
  let inSection = false;
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    if (line.startsWith("[")) {
      inSection = true;
      continue;
    }
    if (inSection) continue;
    const m = line.match(/^([A-Za-z0-9_-]+)\s*=\s*"([^"]*)"/);
    if (!m) continue;
    const [, key, val] = m;
    if (key === "model") result.defaultModel = val.trim();
    else if (key === "model_provider") result.defaultProvider = val.trim();
    else if (key === "model_reasoning_effort") result.defaultEffort = val.trim();
    else if (key === "model_catalog_json") result.catalogPath = val.trim();
  }
  return result;
}

export function parseCodexCatalog(raw) {
  if (!raw || typeof raw !== "string") return [];
  try {
    const data = JSON.parse(raw);
    const list = Array.isArray(data) ? data : Array.isArray(data?.models) ? data.models : [];
    const models = [];
    const seen = new Set();
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const id = String(item.slug ?? item.id ?? item.model ?? "").trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const rawEfforts = Array.isArray(item.supported_reasoning_levels)
        ? item.supported_reasoning_levels
            .map(e => (typeof e === "string" ? e : e?.effort))
            .filter(e => typeof e === "string" && e.trim())
        : DEFAULT_EFFORTS;
      const cw = Number(item.context_window ?? item.max_context_tokens ?? item.context_length ?? 0) || null;
      models.push({
        id,
        label: String(item.display_name ?? item.label ?? item.name ?? id).trim(),
        description: String(item.description ?? "").trim(),
        efforts: rawEfforts.length ? rawEfforts : DEFAULT_EFFORTS,
        defaultEffort: String(item.default_reasoning_level ?? "high").trim() || "high",
        ...(cw ? { contextWindow: cw } : {}),
      });
    }
    return models;
  } catch {
    return [];
  }
}

export function buildCatalog({
  claudeSettingsRaw = null,
  claudeExtraSettingsRaws = [],
  claudeGatewayModelsRaw = null,
  codexConfigRaw = null,
  codexCatalogRaw = null,
  knownAgentsList = [],
} = {}) {
  const byKey = new Map((knownAgentsList ?? []).map(a => [a.key, a]));
  const claudeAgent = byKey.get("claude");
  const codexAgent = byKey.get("codex");

  const claudeCfg = parseClaudeSettings(claudeSettingsRaw, claudeExtraSettingsRaws);
  const gatewayModels = parseGatewayModels(claudeGatewayModelsRaw);
  let claudeModels;
  if (gatewayModels.length) {
    const cfgById = new Map(claudeCfg.models.map(m => [m.id, m]));
    claudeModels = gatewayModels.map(gm => {
      const cfg = cfgById.get(gm.id);
      if (!cfg) return gm;
      const label = gm.label !== gm.id ? gm.label : (cfg.label || gm.label);
      const genericDesc = gm.description && gm.description.endsWith(` · ${gm.id}`);
      const description = (!genericDesc && gm.description) ? gm.description : (cfg.description || gm.description);
      const contextWindow = gm.contextWindow || cfg.contextWindow || null;
      return {
        ...gm,
        label,
        description,
        efforts: cfg.efforts?.length ? cfg.efforts : gm.efforts,
        defaultEffort: cfg.defaultEffort || gm.defaultEffort,
        ...(contextWindow ? { contextWindow } : {}),
      };
    });
  } else {
    claudeModels = [...claudeCfg.models];
    if (!claudeCfg.hasExplicitList) {
      for (const m of FALLBACK_CLAUDE_MODELS) {
        if (!claudeModels.some(existing => existing.id === m.id)) {
          claudeModels.push({ ...m, efforts: DEFAULT_EFFORTS, defaultEffort: "high" });
        }
      }
    }
    if (!claudeModels.length) {
      for (const m of FALLBACK_CLAUDE_MODELS) {
        claudeModels.push({ ...m, efforts: DEFAULT_EFFORTS, defaultEffort: "high" });
      }
    }
  }

  const codexToml = parseCodexToml(codexConfigRaw);
  const codexParsed = parseCodexCatalog(codexCatalogRaw);
  const codexModels = codexParsed.length
    ? [...codexParsed]
    : FALLBACK_CODEX_MODELS.map(m => ({ ...m, efforts: DEFAULT_EFFORTS, defaultEffort: "high" }));
  if (codexToml.defaultModel && !codexModels.some(m => m.id === codexToml.defaultModel)) {
    codexModels.unshift({
      id: codexToml.defaultModel,
      label: codexToml.defaultModel,
      description: codexToml.defaultProvider ? `Provider: ${codexToml.defaultProvider}` : "",
      efforts: DEFAULT_EFFORTS,
      defaultEffort: codexToml.defaultEffort || "high",
    });
  }

  const providers = [
    {
      id: "claude",
      name: "Claude Code",
      icon: claudeAgent?.icon ?? "icons/claude.svg",
      tint: Boolean(claudeAgent?.tint),
      installed: claudeAgent ? Boolean(claudeAgent.installed) : true,
      defaultModel: claudeCfg.defaultModel || claudeModels[0]?.id || "claude-sonnet-4-6",
      defaultEffort: claudeCfg.defaultEffort || "high",
      defaultMode: claudeCfg.defaultMode || "acceptEdits",
      ...(claudeCfg.maxContextTokens ? { maxContextTokens: claudeCfg.maxContextTokens } : {}),
      models: claudeModels,
    },
    {
      id: "codex",
      name: "Codex",
      icon: codexAgent?.icon ?? "icons/codex.svg",
      tint: Boolean(codexAgent?.tint ?? true),
      installed: codexAgent ? Boolean(codexAgent.installed) : true,
      defaultModel: codexToml.defaultModel || codexModels[0]?.id || "gpt-5.3-codex",
      defaultEffort: codexToml.defaultEffort || codexModels[0]?.defaultEffort || "high",
      defaultMode: "acceptEdits",
      models: codexModels,
    },
  ];

  // Prefer an installed provider; default to Claude if available, else Codex.
  const preferred = providers.find(p => p.installed) ?? providers[0];
  return {
    providers,
    defaultSelection: {
      provider: preferred.id,
      model: preferred.defaultModel,
      effort: preferred.defaultEffort,
      permissionMode: preferred.defaultMode,
    },
  };
}

export function findModelInfo(catalog, providerId, modelId, { matchBackendId = false } = {}) {
  const provider = (catalog?.providers ?? []).find(p => p.id === providerId) ?? catalog?.providers?.[0];
  if (!provider) return null;
  const exact = provider.models.find(m => m.id === modelId);
  // A Claude gateway may report only the last segment (and without a `[1m]` suffix) of a configured model ID.
  const stripTag = s => String(s ?? "").replace(/\[[^\]]+\]$/, "");
  const aliases = !exact && matchBackendId && provider.id === "claude" && modelId && !modelId.includes("/")
    ? provider.models.filter(m => {
        const base = stripTag(m.id);
        return base === modelId || base.endsWith(`/${modelId}`);
      })
    : [];
  const model = exact ?? (aliases.length === 1 ? aliases[0] : null) ?? {
    id: modelId || provider.defaultModel,
    label: modelId || provider.defaultModel,
    description: "",
    efforts: DEFAULT_EFFORTS,
    defaultEffort: provider.defaultEffort || "high",
  };
  return { provider, model };
}

function retryNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function parseRetryAt(ts) {
  if (typeof ts === "number" && Number.isFinite(ts)) return ts;
  if (typeof ts === "string" && ts) {
    const parsed = Date.parse(ts);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

// Extracts retry progress from Claude Code system/api_error and
// system/api_retry events so the UI can show attempts instead of
// an indefinite "Thinking…" while requests are failing and backing off.
export function claudeRetryInfo(obj) {
  if (!obj || typeof obj !== "object") return null;
  const attempt = retryNumber(obj.retryAttempt ?? obj.attempt);
  const maxRetries = retryNumber(obj.maxRetries ?? obj.max_retries);
  const delayMs = retryNumber(obj.retryInMs ?? obj.retry_delay_ms);
  const status = retryNumber(obj.error?.status ?? obj.error_status ?? obj.status);
  const rawMessage =
    obj.error?.formatted ??
    obj.error?.message ??
    (typeof obj.error === "string" ? obj.error : "") ??
    obj.message ??
    "";
  const cleaned = rawMessage ? cleanProviderError(rawMessage) : "";
  if (!attempt && !maxRetries && !delayMs && !status && !cleaned) return null;
  return {
    attempt,
    maxRetries,
    delayMs,
    status,
    message: cleaned || (status ? `HTTP ${status}` : "Request failed"),
    at: parseRetryAt(obj.timestamp),
  };
}

export function formatRetryStatus(retry, compact = false) {
  if (!retry || typeof retry !== "object") return "";
  const attempt = retryNumber(retry.attempt);
  const maxRetries = retryNumber(retry.maxRetries);
  const label = attempt > 0
    ? (maxRetries > 0 ? `Retrying ${attempt}/${maxRetries}` : `Retrying ${attempt}`)
    : "Retrying";
  if (compact) return label;
  const parts = [label];
  const delayMs = retryNumber(retry.delayMs);
  if (delayMs > 0) parts.push(`next attempt in ${Math.max(1, Math.round(delayMs / 1000))}s`);
  const status = retryNumber(retry.status);
  if (status > 0) parts.push(`HTTP ${status}`);
  let text = parts.join(" · ");
  const message = String(retry.message ?? "").trim();
  if (message && message !== `HTTP ${status}`) text += ` — ${message}`;
  return text;
}

export function cleanProviderError(raw) {
  const s = stripAnsi(raw).trim();
  if (!s) return "Provider error";
  // Strip common Rust/CLI prefixes like "ERROR: " or "Error: "
  return s.replace(/^(?:ERROR|Error):\s*/i, "").trim();
}
