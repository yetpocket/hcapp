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
  return String(text ?? "").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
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
    return { defaultModel: "", defaultMode: "", defaultEffort: "", hasExplicitList: false, models: [] };
  }
  let defaultModel = "";
  let defaultMode = "";
  let defaultEffort = "";
  let hasExplicitList = false;
  const models = [];
  const seen = new Set();
  const push = (id, label, description = "") => {
    if (typeof id !== "string" || !id.trim() || seen.has(id.trim())) return;
    const cleanId = id.trim();
    seen.add(cleanId);
    models.push({
      id: cleanId,
      label: (typeof label === "string" && label.trim()) || cleanId,
      description: typeof description === "string" ? description.trim() : "",
      efforts: DEFAULT_EFFORTS,
      defaultEffort: "high",
    });
  };
  const pushList = (list) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (typeof item === "string") push(item, item);
      else if (item && typeof item === "object") {
        push(item.model ?? item.id ?? item.slug, item.label ?? item.name ?? item.display_name ?? item.model ?? item.id, item.description);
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
      for (const [envKey, desc] of ENV_MODEL_KEYS) {
        const val = data.env[envKey];
        if (typeof val === "string" && val.trim()) push(val, val, desc);
      }
    }
  }
  if (defaultModel && !seen.has(defaultModel)) {
    push(defaultModel, defaultModel);
  }
  return { defaultModel, defaultMode, defaultEffort, hasExplicitList, models };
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
      models.push({
        id,
        label: String(item.display_name ?? item.label ?? item.name ?? id).trim(),
        description: String(item.description ?? "").trim(),
        efforts: rawEfforts.length ? rawEfforts : DEFAULT_EFFORTS,
        defaultEffort: String(item.default_reasoning_level ?? "high").trim() || "high",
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
  // A Claude gateway may report only the last segment of a configured model ID.
  const aliases = !exact && matchBackendId && provider.id === "claude" && modelId && !modelId.includes("/")
    ? provider.models.filter(m => m.id.endsWith(`/${modelId}`))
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

export function createTurnState() {
  return {
    sessionId: null,
    model: null,
    text: "",
    work: [],
    error: null,
    usage: null,
    durationMs: null,
    costUsd: null,
    slashCommands: [],
    skills: [],
    _sawStreamText: false,
    _activeThinkingId: null,
    _toolById: new Map(),
  };
}

function summarizeToolInput(name, input) {
  if (!input || typeof input !== "object") return "";
  if (typeof input.command === "string") return input.command.slice(0, 120);
  if (typeof input.file_path === "string") return input.file_path;
  if (typeof input.path === "string") return input.path;
  if (typeof input.pattern === "string") return input.pattern;
  if (typeof input.query === "string") return input.query;
  if (typeof input.url === "string") return input.url;
  if (typeof input.description === "string") return input.description.slice(0, 100);
  const firstStr = Object.values(input).find(v => typeof v === "string" && v.trim());
  return typeof firstStr === "string" ? firstStr.slice(0, 100) : "";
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

function applyClaudeEvent(state, ev) {
  if (!ev || typeof ev !== "object") return false;
  if (typeof ev.session_id === "string" && ev.session_id) {
    state.sessionId = ev.session_id;
  }

  if (ev.type === "system") {
    if (typeof ev.model === "string" && ev.model) state.model = ev.model;
    if (Array.isArray(ev.slash_commands)) state.slashCommands = ev.slash_commands;
    if (Array.isArray(ev.skills)) state.skills = ev.skills;
    return true;
  }

  if (ev.type === "stream_event" && ev.event && typeof ev.event === "object") {
    const inner = ev.event;
    if (inner.type === "content_block_start" && inner.content_block) {
      const block = inner.content_block;
      if (block.type === "thinking") {
        // Defer creating the work entry until non-empty thinking text arrives,
        // since encrypted thinking blocks only stream signature_delta.
        state._activeThinkingId = `thinking-${inner.index ?? state.work.length}`;
        return false;
      }
      if (block.type === "tool_use") {
        const id = block.id || `tool-${inner.index ?? state.work.length}`;
        upsertWorkItem(state, id, {
          kind: "tool",
          title: block.name || "Tool",
          detail: summarizeToolInput(block.name, block.input),
          status: "running",
        });
        return true;
      }
    }
    if (inner.type === "content_block_delta" && inner.delta) {
      const d = inner.delta;
      if (d.type === "text_delta" && typeof d.text === "string") {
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
    if (typeof ev.message.model === "string" && ev.message.model && ev.message.model !== "<synthetic>") {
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
        const id = block.id || `tool-msg-${i}`;
        upsertWorkItem(state, id, {
          kind: "tool",
          title: block.name || "Tool",
          detail: summarizeToolInput(block.name, block.input),
          status: "running",
        });
      }
    }
    if (fullText.length) {
      const joined = fullText.join("");
      if (!state._sawStreamText) {
        state.text = state.text ? `${state.text}\n\n${joined}` : joined;
      } else if (joined.length > state.text.length) {
        state.text = joined;
      }
    }
    state._sawStreamText = false;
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
    if (typeof ev.duration_ms === "number") state.durationMs = ev.duration_ms;
    if (typeof ev.total_cost_usd === "number") state.costUsd = ev.total_cost_usd;
    if (ev.usage && typeof ev.usage === "object") state.usage = ev.usage;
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
      if (txt) state.text = txt;
      return true;
    }
    if (item.type === "reasoning") {
      upsertWorkItem(state, id, {
        kind: "thinking",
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
        title: "Shell",
        detail: String(item.command ?? "").slice(0, 160),
        output: truncateText(item.aggregated_output ?? "", 1600),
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
        title: "File change",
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
