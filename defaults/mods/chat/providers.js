// Provider discovery, invocation builders, and streaming JSONL parsers
// for Claude Code and Codex CLIs, modeled on t3code's chat orchestration.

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

export function parseClaudeSettings(raw, extraRaws = []) {
  const raws = (Array.isArray(raw) ? raw : [raw, ...(Array.isArray(extraRaws) ? extraRaws : [])])
    .filter(r => typeof r === "string" && r.trim());
  if (!raws.length) {
    return { defaultModel: "", defaultMode: "", defaultEffort: "", maxContextTokens: null, hasExplicitList: false, models: [] };
  }
  let defaultModel = "";
  let defaultMode = "";
  let defaultEffort = "";
  let maxContextTokens = null;
  let hasExplicitList = false;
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
  return { defaultModel, defaultMode, defaultEffort, maxContextTokens, hasExplicitList, models };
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
  codexConfigRaw = null,
  codexCatalogRaw = null,
  knownAgentsList = [],
} = {}) {
  const byKey = new Map((knownAgentsList ?? []).map(a => [a.key, a]));
  const claudeAgent = byKey.get("claude");
  const codexAgent = byKey.get("codex");

  const claudeCfg = parseClaudeSettings(claudeSettingsRaw, claudeExtraSettingsRaws);
  const claudeModels = [...claudeCfg.models];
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

export function buildTurnInvocation({
  provider = "claude",
  model = "",
  effort = "",
  permissionMode = "acceptEdits",
  sessionId = null,
  cwd = "",
  prompt = "",
  attachments = [],
}) {
  const files = Array.isArray(attachments)
    ? attachments
        .map(item => (typeof item === "string" ? item.trim() : typeof item?.path === "string" ? item.path.trim() : ""))
        .filter(Boolean)
    : [];
  const trimmedPrompt = String(prompt ?? "").trim();

  if (provider === "codex") {
    const images = files.filter(isImagePath);
    const otherFiles = files.filter(f => !isImagePath(f));
    const args = ["exec"];
    if (sessionId) {
      args.push("resume", sessionId);
    }
    args.push("--json", "--skip-git-repo-check");
    if (!sessionId && cwd) {
      args.push("-C", cwd);
    }
    if (model) {
      args.push("-m", model);
    }
    if (effort) {
      args.push("-c", `model_reasoning_effort="${effort}"`);
    }
    if (permissionMode === "bypassPermissions") {
      args.push("--dangerously-bypass-approvals-and-sandbox");
    } else if (permissionMode === "acceptEdits") {
      args.push("--full-auto");
    } else if (permissionMode === "plan") {
      args.push("-s", "read-only");
    }
    for (const img of images) {
      args.push("-i", img);
    }
    args.push("-");
    const prefix = otherFiles.length
      ? `${otherFiles.map(f => `[Attached file: ${f}]`).join("\n")}\n\n`
      : "";
    return {
      command: "codex",
      args,
      stdin: `${prefix}${trimmedPrompt}\n`,
    };
  }

  // Claude Code stream-json invocation
  const args = [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
  ];
  if (model) args.push("--model", model);
  if (effort) args.push("--effort", effort);
  if (permissionMode === "bypassPermissions") {
    args.push("--dangerously-skip-permissions");
  } else if (permissionMode) {
    args.push("--permission-mode", permissionMode);
  }
  if (sessionId) {
    args.push("--resume", sessionId);
  }
  const prefix = files.length
    ? `${files.map(f => `[Attached ${isImagePath(f) ? "image" : "file"}: ${f}]`).join("\n")}\n\n`
    : "";
  return {
    command: "claude",
    args,
    stdin: `${prefix}${trimmedPrompt}\n`,
  };
}

export function usageContextTokens(usage) {
  if (!usage || typeof usage !== "object") return 0;
  const explicit = Number(usage.totalContextTokens);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  return (
    (Number(usage.inputTokens ?? usage.input_tokens ?? 0) || 0) +
    (Number(usage.cacheReadTokens ?? usage.cache_read_input_tokens ?? 0) || 0) +
    (Number(usage.cacheWriteTokens ?? usage.cache_creation_input_tokens ?? 0) || 0)
  );
}

export function extractClaudeModelContextWindow(modelUsage, preferredModels = []) {
  if (!modelUsage || typeof modelUsage !== "object") return null;
  const entries = Object.entries(modelUsage).filter(([, info]) => info && typeof info === "object");
  if (!entries.length) return null;
  const cwOf = (info) => {
    const n = Number(info?.contextWindow ?? info?.context_window ?? 0);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
  };
  for (const name of preferredModels) {
    if (!name) continue;
    const hit = modelUsage[name];
    const cw = cwOf(hit);
    if (cw) return cw;
    const lower = String(name).toLowerCase();
    for (const [key, info] of entries) {
      const k = key.toLowerCase();
      const canonical = String(info.canonicalModel ?? "").toLowerCase();
      if (k === lower || canonical === lower || k.endsWith(`/${lower}`) || canonical.endsWith(`/${lower}`)) {
        const matched = cwOf(info);
        if (matched) return matched;
      }
    }
  }
  let best = null;
  let bestTokens = -1;
  for (const [, info] of entries) {
    const cw = cwOf(info);
    if (!cw) continue;
    const tokens =
      (Number(info.inputTokens ?? 0) || 0) +
      (Number(info.cacheReadInputTokens ?? 0) || 0) +
      (Number(info.cacheCreationInputTokens ?? 0) || 0);
    if (tokens > bestTokens) {
      bestTokens = tokens;
      best = cw;
    }
  }
  return best;
}

export function createTurnState() {
  return {
    sessionId: null,
    model: null,
    configuredModel: null,
    text: "",
    work: [],
    error: null,
    retry: null,
    usage: null,
    maxContextTokens: null,
    durationMs: null,
    costUsd: null,
    slashCommands: [],
    skills: [],
    proposedPlan: null,
    todos: [],
    _sawStreamText: false,
    _sawMessageUsage: false,
    _needTextSep: false,
    _activeThinkingId: null,
    _toolById: new Map(),
    _codexTextById: new Map(),
    _codexTextOrder: [],
    _codexLastTextId: null,
    _codexReasoningById: new Map(),
  };
}

function buildToolMeta(name, input) {
  const toolCategory = categorizeToolName(name);
  const meta = { toolCategory };
  if (!input || typeof input !== "object") return meta;
  if (typeof input.command === "string") meta.command = input.command;
  const fp = input.file_path ?? input.path ?? input.notebook_path;
  if (typeof fp === "string" && fp.trim()) meta.filePath = fp.trim();
  const lower = String(name ?? "").toLowerCase();
  if (lower === "edit" && (typeof input.old_string === "string" || typeof input.new_string === "string")) {
    const diff = computeDiffSummary(input.old_string ?? "", input.new_string ?? "");
    if (diff) meta.diff = diff;
  } else if (lower === "write" && typeof input.content === "string") {
    const diff = computeDiffSummary("", input.content);
    if (diff) meta.diff = diff;
  } else if (lower === "multiedit" && Array.isArray(input.edits)) {
    let added = 0;
    let removed = 0;
    const chunks = [];
    for (const ed of input.edits.slice(0, 4)) {
      const d = computeDiffSummary(ed?.old_string ?? "", ed?.new_string ?? "", 8);
      if (d) {
        added += d.added;
        removed += d.removed;
        chunks.push(d.preview);
      }
    }
    if (added || removed) meta.diff = { added, removed, preview: chunks.join("\n---\n") };
  }
  return meta;
}

function extractTodosFromToolInput(name, input) {
  if (!input || typeof input !== "object") return null;
  const lower = String(name ?? "").toLowerCase();
  if (lower === "todowrite" && Array.isArray(input.todos)) {
    return input.todos
      .filter(t => t && typeof t === "object" && (t.content || t.title || t.step))
      .map((t, i) => ({
        id: String(t.id ?? `todo-${i}`),
        content: String(t.content ?? t.title ?? t.step ?? "").trim(),
        status: String(t.status ?? "pending").toLowerCase(),
      }));
  }
  if (lower === "update_plan" && Array.isArray(input.plan)) {
    return input.plan
      .filter(t => t && typeof t === "object" && t.step)
      .map((t, i) => ({
        id: `plan-${i}`,
        content: String(t.step).trim(),
        status: String(t.status ?? "pending").toLowerCase(),
      }));
  }
  return null;
}

function singleLineSummary(text, max = 120) {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function summarizeToolInput(name, input) {
  if (!input || typeof input !== "object") return "";
  if (typeof input.command === "string") return singleLineSummary(input.command, 120);
  if (typeof input.file_path === "string") return singleLineSummary(input.file_path, 140);
  if (typeof input.path === "string") return singleLineSummary(input.path, 140);
  if (typeof input.pattern === "string") return singleLineSummary(input.pattern, 120);
  if (typeof input.query === "string") return singleLineSummary(input.query, 120);
  if (typeof input.url === "string") return singleLineSummary(input.url, 140);
  if (typeof input.description === "string") return singleLineSummary(input.description, 100);
  const firstStr = Object.values(input).find(v => typeof v === "string" && v.trim());
  return typeof firstStr === "string" ? singleLineSummary(firstStr, 100) : "";
}

function truncateText(text, max = 1600) {
  const s = String(text ?? "");
  return s.length > max ? `${s.slice(0, max)}\n…` : s;
}

function upsertWorkItem(state, id, patch) {
  let item = state._toolById.get(id);
  if (!item) {
    item = {
      id,
      kind: patch.kind ?? "tool",
      title: patch.title ?? "Working",
      detail: patch.detail ?? "",
      output: patch.output ?? "",
      status: patch.status ?? "running",
    };
    state._toolById.set(id, item);
    state.work.push(item);
  } else {
    Object.assign(item, patch);
  }
  return item;
}

function extractToolResultText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map(part => {
        if (typeof part === "string") return part;
        if (part && typeof part.text === "string") return part.text;
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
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

// Extracts retry progress from Claude Code system/api_error (transcript) and
// system/api_retry (stream-json) events so the UI can show attempts instead of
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

function recordClaudeRequestUsage(state, rawUsage) {
  if (!rawUsage || typeof rawUsage !== "object") return false;
  if (usageContextTokens(rawUsage) <= 0) return false;
  const maxCtx = state.maxContextTokens ?? state.usage?.maxContextTokens ?? null;
  const explicitMax = state.usage?.explicitMaxContextTokens ?? maxCtx;
  state.usage = {
    ...rawUsage,
    ...(maxCtx ? { maxContextTokens: maxCtx } : {}),
    ...(explicitMax ? { explicitMaxContextTokens: explicitMax } : {}),
  };
  state._sawMessageUsage = true;
  return true;
}

function applyClaudeEvent(state, ev) {
  if (!ev || typeof ev !== "object") return false;
  if (typeof ev.session_id === "string" && ev.session_id) {
    state.sessionId = ev.session_id;
  }
  const isSubagent = Boolean(ev.parent_tool_use_id);

  if (ev.type === "system") {
    if (ev.subtype === "api_error" || ev.subtype === "api_retry") {
      const retry = claudeRetryInfo(ev);
      if (retry) {
        // Retry notices carry an attempt/delay; a bare api_error is terminal.
        if (retry.attempt > 0 || retry.delayMs > 0) {
          state.retry = retry;
        } else {
          state.retry = null;
          state.error = cleanProviderError(retry.message);
        }
        return true;
      }
    }
    if (typeof ev.model === "string" && ev.model) {
      state.model = ev.model;
      if (ev.subtype === "init" || !state.configuredModel) state.configuredModel = ev.model;
    }
    if (Array.isArray(ev.slash_commands)) state.slashCommands = ev.slash_commands;
    if (Array.isArray(ev.skills)) state.skills = ev.skills;
    return true;
  }

  if (ev.type === "stream_event" && ev.event && typeof ev.event === "object") {
    if (isSubagent) return false;
    const inner = ev.event;
    if (inner.type === "message_start" && inner.message && typeof inner.message === "object") {
      if (inner.message.model !== "<synthetic>" && inner.message.usage) {
        return recordClaudeRequestUsage(state, inner.message.usage);
      }
      return false;
    }
    if (inner.type === "message_delta" && inner.usage && typeof inner.usage === "object") {
      if (usageContextTokens(inner.usage) > 0) {
        return recordClaudeRequestUsage(state, { ...(state.usage ?? {}), ...inner.usage });
      }
      if (state.usage && typeof inner.usage.output_tokens === "number") {
        state.usage = { ...state.usage, output_tokens: inner.usage.output_tokens };
        return true;
      }
      return false;
    }
    if (inner.type === "content_block_start" && inner.content_block) {
      const block = inner.content_block;
      if (block.type === "thinking") {
        // Defer creating the work entry until non-empty thinking text arrives,
        // since encrypted thinking blocks only stream signature_delta.
        state._activeThinkingId = `thinking-${inner.index ?? state.work.length}`;
        return false;
      }
      if (block.type === "tool_use") {
        if (state.text) state._needTextSep = true;
        const id = block.id || `tool-${inner.index ?? state.work.length}`;
        upsertWorkItem(state, id, {
          kind: "tool",
          title: block.name || "Tool",
          detail: summarizeToolInput(block.name, block.input),
          status: "running",
          ...buildToolMeta(block.name, block.input),
        });
        return true;
      }
    }
    if (inner.type === "content_block_delta" && inner.delta) {
      const d = inner.delta;
      if (d.type === "text_delta" && typeof d.text === "string") {
        if (state._needTextSep && state.text) {
          state.text += state.text.endsWith("\n\n") ? "" : state.text.endsWith("\n") ? "\n" : "\n\n";
          state._needTextSep = false;
        }
        state._sawStreamText = true;
        state.text += d.text;
        return true;
      }
      if (d.type === "thinking_delta" && typeof d.thinking === "string" && d.thinking) {
        const id = state._activeThinkingId || `thinking-${inner.index ?? 0}`;
        state._activeThinkingId = id;
        const item = upsertWorkItem(state, id, { kind: "thinking", title: "Thinking", status: "running" });
        item.detail = truncateText((item.detail || "") + d.thinking, 2400);
        return true;
      }
    }
    if (inner.type === "content_block_stop" && state._activeThinkingId) {
      const item = state._toolById.get(state._activeThinkingId);
      if (item && item.kind === "thinking") item.status = "done";
      state._activeThinkingId = null;
      return true;
    }
    return false;
  }

  if (ev.type === "assistant" && ev.message && typeof ev.message === "object") {
    if (isSubagent) return false;
    if (ev.isApiErrorMessage || ev.is_api_error_message) {
      const errContent = Array.isArray(ev.message.content) ? ev.message.content : [];
      const errText = errContent
        .filter(b => b?.type === "text" && typeof b.text === "string")
        .map(b => b.text)
        .join("\n")
        .trim();
      if (errText) {
        state.error = cleanProviderError(errText);
        state.retry = null;
        return true;
      }
    }
    const synthetic = ev.message.model === "<synthetic>";
    if (typeof ev.message.model === "string" && ev.message.model && !synthetic) {
      state.model = ev.message.model;
    }
    const content = Array.isArray(ev.message.content) ? ev.message.content : [];
    const fullText = [];
    for (let i = 0; i < content.length; i++) {
      const block = content[i];
      if (!block || typeof block !== "object") continue;
      if (block.type === "text" && typeof block.text === "string") {
        fullText.push(block.text);
      } else if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) {
        const id = `thinking-msg-${ev.message.id ?? i}`;
        if (!state.work.some(w => w.kind === "thinking" && w.detail && block.thinking.startsWith(w.detail.slice(0, 40)))) {
          upsertWorkItem(state, id, {
            kind: "thinking",
            title: "Thinking",
            detail: truncateText(block.thinking, 2400),
            status: "done",
          });
        }
      } else if (block.type === "tool_use") {
        if (state.text) state._needTextSep = true;
        const id = block.id || `tool-msg-${i}`;
        upsertWorkItem(state, id, {
          kind: "tool",
          title: block.name || "Tool",
          detail: summarizeToolInput(block.name, block.input),
          status: "running",
          ...buildToolMeta(block.name, block.input),
        });
        const todos = extractTodosFromToolInput(block.name, block.input);
        if (todos) state.todos = todos;
        if (block.name === "ExitPlanMode" && typeof block.input?.plan === "string" && block.input.plan.trim()) {
          state.proposedPlan = { markdown: block.input.plan.trim() };
        }
      }
    }
    if (!synthetic && ev.message.usage && typeof ev.message.usage === "object") {
      recordClaudeRequestUsage(state, ev.message.usage);
    }
    if (fullText.length) {
      const joined = fullText.join("");
      const plan = extractProposedPlan(joined);
      const displayJoined = plan ? plan.stripped : joined;
      if (plan) state.proposedPlan = { markdown: plan.markdown };
      if (!state._sawStreamText) {
        state.text = state.text ? `${state.text}\n\n${displayJoined}` : displayJoined;
      } else if (displayJoined.length > state.text.length || plan) {
        state.text = displayJoined;
      }
      if (state.text) state._needTextSep = true;
    }
    state._sawStreamText = false;
    state.retry = null;
    return true;
  }

  if (ev.type === "user" && ev.message && Array.isArray(ev.message.content)) {
    let changed = false;
    for (const block of ev.message.content) {
      if (block?.type !== "tool_result") continue;
      const id = block.tool_use_id;
      const item = id ? state._toolById.get(id) : null;
      if (item) {
        item.status = block.is_error ? "error" : "done";
        item.output = truncateText(extractToolResultText(block.content), 1600);
        changed = true;
      }
    }
    return changed;
  }

  if (ev.type === "result") {
    state.retry = null;
    if (typeof ev.duration_ms === "number") state.durationMs = ev.duration_ms;
    if (typeof ev.total_cost_usd === "number") state.costUsd = ev.total_cost_usd;
    // `result.usage` is cumulative across all tool-use API calls in the turn,
    // so never overwrite per-request context usage captured from `assistant` /
    // `message_start`. Still extract the authoritative `contextWindow` from
    // `result.modelUsage`.
    const reportedCw = extractClaudeModelContextWindow(ev.modelUsage, [state.configuredModel, state.model]);
    if (reportedCw) state.maxContextTokens = reportedCw;
    if (!state._sawMessageUsage && (ev.num_turns == null || ev.num_turns <= 1) && ev.usage && typeof ev.usage === "object") {
      recordClaudeRequestUsage(state, ev.usage);
    }
    if (reportedCw && state.usage) {
      state.usage = { ...state.usage, maxContextTokens: reportedCw, explicitMaxContextTokens: reportedCw };
    }
    for (const w of state.work) {
      if (w.status === "running") w.status = "done";
    }
    if (ev.is_error || ev.subtype === "error_during_execution" || ev.subtype === "error_max_turns") {
      const errText = Array.isArray(ev.errors) && ev.errors.length
        ? ev.errors.join("\n")
        : typeof ev.result === "string" && ev.result.trim()
          ? ev.result.trim()
          : `Provider returned error (${ev.subtype ?? "error"})`;
      state.error = cleanProviderError(errText);
    } else if (!state.text && typeof ev.result === "string" && ev.result.trim()) {
      state.text = ev.result;
    }
    return true;
  }

  if (ev.type === "error") {
    state.retry = null;
    state.error = cleanProviderError(ev.error?.message ?? ev.message ?? JSON.stringify(ev));
    return true;
  }

  return false;
}

function applyCodexEvent(state, ev) {
  if (!ev || typeof ev !== "object") return false;
  if (ev.type === "thread.started" && typeof ev.thread_id === "string") {
    state.sessionId = ev.thread_id;
    return true;
  }
  if (ev.type === "turn.completed") {
    if (ev.usage && typeof ev.usage === "object") state.usage = ev.usage;
    for (const w of state.work) {
      if (w.status === "running") w.status = "done";
    }
    return true;
  }
  if (ev.type === "turn.failed") {
    state.error = cleanProviderError(ev.error?.message ?? ev.message ?? "Turn failed");
    return true;
  }
  if (ev.type === "error") {
    state.error = cleanProviderError(ev.message ?? ev.error?.message ?? "Provider error");
    return true;
  }

  if ((ev.type === "item.started" || ev.type === "item.updated" || ev.type === "item.completed") && ev.item) {
    const item = ev.item;
    const id = item.id || `codex-item-${state.work.length}`;
    const done = ev.type === "item.completed";

    if (item.type === "agent_message") {
      const txt = typeof item.text === "string" ? item.text : "";
      if (txt) {
        const plan = extractProposedPlan(txt);
        if (plan) {
          state.proposedPlan = { markdown: plan.markdown };
          state.text = plan.stripped;
        } else {
          state.text = txt;
        }
      }
      return true;
    }
    if (item.type === "reasoning") {
      upsertWorkItem(state, id, {
        kind: "thinking",
        toolCategory: "thinking",
        title: "Reasoning",
        detail: truncateText(item.text ?? "", 2400),
        status: done ? "done" : "running",
      });
      return true;
    }
    if (item.type === "command_execution") {
      const failed = done && typeof item.exit_code === "number" && item.exit_code !== 0;
      upsertWorkItem(state, id, {
        kind: "tool",
        toolCategory: "command",
        title: "Shell",
        command: String(item.command ?? ""),
        detail: singleLineSummary(item.command ?? "", 160),
        output: truncateText(item.aggregated_output ?? "", 1600),
        exitCode: typeof item.exit_code === "number" ? item.exit_code : null,
        status: done ? (failed ? "error" : "done") : "running",
      });
      return true;
    }
    if (item.type === "file_change") {
      const paths = Array.isArray(item.changes)
        ? item.changes.map(c => `${c.kind ?? "edit"} ${c.path ?? ""}`.trim()).join(", ")
        : "";
      upsertWorkItem(state, id, {
        kind: "tool",
        toolCategory: "file-change",
        title: "File change",
        filePath: Array.isArray(item.changes) && item.changes[0]?.path ? String(item.changes[0].path) : "",
        detail: paths.slice(0, 160),
        status: done ? (item.status === "failed" ? "error" : "done") : "running",
      });
      return true;
    }
    if (item.type === "mcp_tool_call" || item.type === "web_search") {
      upsertWorkItem(state, id, {
        kind: "tool",
        title: item.tool ?? item.server ?? (item.type === "web_search" ? "Web search" : "Tool"),
        detail: String(item.query ?? summarizeToolInput(item.tool, item.arguments) ?? "").slice(0, 160),
        status: done ? (item.status === "failed" ? "error" : "done") : "running",
      });
      return true;
    }
    if (item.type === "error") {
      state.error = cleanProviderError(item.message ?? "Provider error");
      return true;
    }
  }
  return false;
}

function codexItemStatus(status, done) {
  const s = String(status ?? "").toLowerCase();
  if (s === "failed" || s === "declined" || s === "error") return "error";
  if (s === "completed" || s === "done" || s === "success") return "done";
  if (s === "inprogress" || s === "running" || s === "pending") return "running";
  return done ? "done" : "running";
}

function refreshCodexText(state) {
  const parts = [];
  for (const id of state._codexTextOrder) {
    const text = state._codexTextById.get(id);
    if (text && text.trim()) parts.push(text);
  }
  state.text = parts.join("\n\n");
  const plan = extractProposedPlan(state.text);
  if (plan) {
    state.proposedPlan = { markdown: plan.markdown };
    state.text = plan.stripped;
  }
}

function updateCodexReasoning(state, itemId, text) {
  const id = `reasoning-${itemId || "0"}`;
  const prev = state._codexReasoningById.get(itemId) || "";
  const next = truncateText(prev + (text || ""), 2400);
  state._codexReasoningById.set(itemId, next);
  upsertWorkItem(state, id, {
    kind: "thinking",
    toolCategory: "thinking",
    title: "Reasoning",
    detail: next,
    status: "running",
  });
}

// Codex `app-server` notifications (JSON-RPC) -> the same TurnState shape as
// the old `codex exec --json` parser, so the chat UI renders them unchanged.
export function applyCodexAppServerNotification(state, method, params) {
  const p = params && typeof params === "object" ? params : {};
  if (method === "thread/started") {
    const thread = p.thread && typeof p.thread === "object" ? p.thread : null;
    if (thread?.id) state.sessionId = String(thread.id);
    return true;
  }
  if (method === "item/agentMessage/delta") {
    const id = String(p.itemId || "agent");
    if (!state._codexTextById.has(id)) state._codexTextOrder.push(id);
    state._codexTextById.set(id, (state._codexTextById.get(id) || "") + String(p.delta || ""));
    state._codexLastTextId = id;
    refreshCodexText(state);
    return true;
  }
  if (method === "item/reasoning/summaryTextDelta" || method === "item/reasoning/textDelta") {
    const delta = String(p.delta || "");
    if (delta) updateCodexReasoning(state, String(p.itemId || "reasoning"), delta);
    return true;
  }
  if (method === "item/plan/delta") {
    const id = "plan";
    if (!state._codexTextById.has(id)) state._codexTextOrder.push(id);
    state._codexTextById.set(id, (state._codexTextById.get(id) || "") + String(p.delta || ""));
    state._codexLastTextId = id;
    state.proposedPlan = { markdown: state._codexTextById.get(id) || "" };
    return true;
  }
  if (method === "turn/plan/updated") {
    const plan = Array.isArray(p.plan) ? p.plan : [];
    state.todos = plan
      .filter(step => step && typeof step === "object" && step.step)
      .map((step, idx) => ({
        id: `step-${idx + 1}`,
        content: String(step.step).trim(),
        status: String(step.status ?? "pending").toLowerCase() === "inprogress"
          ? "in_progress"
          : String(step.status ?? "pending").toLowerCase() === "completed"
            ? "completed"
            : "pending",
      }));
    return true;
  }
  if (method === "thread/tokenUsage/updated") {
    const usage = p.tokenUsage && typeof p.tokenUsage === "object" ? p.tokenUsage : null;
    const last = usage?.last && typeof usage.last === "object" ? usage.last : null;
    if (last) {
      const contextTokens = Number(last.inputTokens ?? 0) + Number(last.cachedInputTokens ?? 0) + Number(last.cacheWriteInputTokens ?? 0);
      state.usage = {
        totalContextTokens: contextTokens || Number(last.totalTokens ?? 0),
        inputTokens: Number(last.inputTokens ?? 0),
        cacheReadTokens: Number(last.cachedInputTokens ?? 0),
        cacheWriteTokens: Number(last.cacheWriteInputTokens ?? 0),
        outputTokens: Number(last.outputTokens ?? 0),
        ...(usage.modelContextWindow ? { maxContextTokens: Number(usage.modelContextWindow) } : {}),
      };
      return true;
    }
    return false;
  }
  if (method === "error") {
    const err = p.error && typeof p.error === "object" ? p.error : p;
    const message = err && typeof err === "object" ? (err.message ?? JSON.stringify(err)) : String(err);
    state.error = cleanProviderError(message);
    return true;
  }
  if (method === "item/started" || method === "item/completed") {
    const item = p.item && typeof p.item === "object" ? p.item : null;
    if (!item) return false;
    const done = method === "item/completed";
    const id = String(item.id || `codex-item-${state.work.length}`);
    if (item.type === "agentMessage") {
      const text = typeof item.text === "string" ? item.text : "";
      if (text) {
        if (!state._codexTextById.has(id)) state._codexTextOrder.push(id);
        state._codexTextById.set(id, text);
        state._codexLastTextId = id;
        refreshCodexText(state);
        return true;
      }
      return false;
    }
    if (item.type === "plan") {
      const text = typeof item.text === "string" ? item.text : "";
      if (text) {
        state.proposedPlan = { markdown: text };
        return true;
      }
      return false;
    }
    if (item.type === "reasoning") {
      const summary = Array.isArray(item.summary) ? item.summary.filter(Boolean).join("\n") : "";
      const content = Array.isArray(item.content) ? item.content.filter(Boolean).join("\n") : "";
      const text = [summary, content].filter(Boolean).join("\n\n");
      if (text) {
        state._codexReasoningById.set(id, truncateText(text, 2400));
        upsertWorkItem(state, `reasoning-${id}`, {
          kind: "thinking",
          toolCategory: "thinking",
          title: "Reasoning",
          detail: truncateText(text, 2400),
          status: done ? "done" : "running",
        });
        return true;
      }
      return false;
    }
    if (item.type === "commandExecution") {
      const status = codexItemStatus(item.status, done);
      const exitCode = typeof item.exitCode === "number" ? item.exitCode : null;
      const failed = exitCode !== null && exitCode !== 0;
      upsertWorkItem(state, id, {
        kind: "tool",
        toolCategory: "command",
        title: "Shell",
        command: String(item.command ?? ""),
        detail: singleLineSummary(item.command ?? "", 160),
        output: truncateText(item.aggregatedOutput ?? "", 1600),
        exitCode,
        status: status === "done" && failed ? "error" : status,
      });
      return true;
    }
    if (item.type === "fileChange") {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const paths = changes.map(c => {
        const kind = c?.kind && typeof c.kind === "object" ? (c.kind.type ?? "") : (c?.kind ?? "edit");
        return `${kind} ${c?.path ?? ""}`.trim();
      }).join(", ");
      upsertWorkItem(state, id, {
        kind: "tool",
        toolCategory: "file-change",
        title: "File change",
        filePath: changes[0]?.path ? String(changes[0].path) : "",
        detail: paths.slice(0, 200),
        status: codexItemStatus(item.status, done),
      });
      return true;
    }
    if (item.type === "mcpToolCall" || item.type === "dynamicToolCall" || item.type === "webSearch") {
      const title = item.type === "webSearch"
        ? "Web search"
        : (item.server ? `${item.server}.${item.tool}` : (item.tool || "Tool"));
      let detail = "";
      if (item.type === "webSearch") detail = String(item.query ?? "");
      else if (item.arguments !== undefined) {
        try { detail = summarizeToolInput(item.tool, item.arguments); } catch { detail = ""; }
      }
      const output = item.result !== undefined
        ? truncateText(typeof item.result === "string" ? item.result : JSON.stringify(item.result), 1200)
        : (item.error?.message ? truncateText(String(item.error.message), 1200) : "");
      upsertWorkItem(state, id, {
        kind: "tool",
        toolCategory: categorizeToolName(item.tool || ""),
        title,
        detail: detail.slice(0, 200),
        output,
        status: item.type === "dynamicToolCall"
          ? (item.success === false ? "error" : codexItemStatus(item.status, done))
          : codexItemStatus(item.status, done),
      });
      return true;
    }
    if (item.type === "contextCompaction") {
      upsertWorkItem(state, id, {
        kind: "tool",
        title: "Compacting context",
        detail: "",
        status: done ? "done" : "running",
      });
      return true;
    }
    return false;
  }
  return false;
}

export function cleanProviderError(raw) {
  const s = stripAnsi(raw).trim();
  if (!s) return "Provider error";
  // Strip common Rust/CLI prefixes like "ERROR: " or "Error: "
  return s.replace(/^(?:ERROR|Error):\s*/i, "").trim();
}

export function applyStreamLine(provider, state, rawLine) {
  const line = String(rawLine ?? "").trim();
  if (!line) return false;
  if (line.startsWith("{")) {
    try {
      const parsed = JSON.parse(line);
      return provider === "codex"
        ? applyCodexEvent(state, parsed)
        : applyClaudeEvent(state, parsed);
    } catch {
      // Non-JSON line on stdout (rare CLI warning or error)
    }
  }
  return false;
}

export function finalizeTurnState(state, exitCode, stderrLines = []) {
  for (const w of state.work) {
    if (w.status === "running") w.status = exitCode === 0 ? "done" : "error";
  }
  if (exitCode !== 0 && !state.error) {
    const cleaned = (stderrLines ?? [])
      .map(l => stripAnsi(l).trim())
      .filter(l => l && !/^Reading prompt from stdin/i.test(l) && !/^OpenAI Codex/i.test(l));
    const best = cleaned.find(l => /missing|error|failed|denied|unauthorized|not found|invalid/i.test(l))
      ?? cleaned[cleaned.length - 1]
      ?? `Process exited with code ${exitCode}`;
    state.error = cleanProviderError(best);
  }
  return state;
}
