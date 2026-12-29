// Bidirectional sync helpers between Herdr's Chat view and a live terminal
// running Claude Code, Codex, or a plain shell via herdr-core (`hc`).

import {
  isImagePath,
  categorizeToolName,
  computeDiffSummary,
  extractProposedPlan,
  cleanProviderError,
  claudeRetryInfo,
} from "./providers.js";

export function shellQuote(str, isFish = false) {
  const s = String(str ?? "");
  if (isFish) {
    return `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
  }
  return `'${s.replace(/'/g, "'\\''")}'`;
}

export function isFishShell(termInfo) {
  if (!termInfo) return false;
  if (termInfo.program?.key === "fish") return true;
  const argv0 = String(termInfo.argv?.[0] ?? "");
  const fgName = String(termInfo.foreground?.name ?? "");
  return /(?:^|\/)fish$/.test(argv0) || fgName === "fish";
}

export function detectTerminalProvider(termInfo) {
  if (!termInfo) return null;
  const app = String(termInfo.report?.app ?? "").toLowerCase();
  const progKey = String(termInfo.program?.key ?? "").toLowerCase();
  const progName = String(termInfo.program?.name ?? "").toLowerCase();
  const fgName = String(termInfo.foreground?.name ?? "").toLowerCase();
  const fgProgram = executableName(foregroundAgentArgv(termInfo)[0]);
  const fgArgv = Array.isArray(termInfo.foreground?.argv)
    ? termInfo.foreground.argv.join(" ").toLowerCase()
    : "";
  const argv = Array.isArray(termInfo.argv) ? termInfo.argv.join(" ").toLowerCase() : "";

  if (
    app.includes("claude") ||
    progKey === "claude" ||
    progName.includes("claude") ||
    fgProgram === "claude" ||
    /(?:^|\/|\s)claude(?:\s|$)/.test(fgName) ||
    /(?:^|\/|\s)claude(?:\s|$)/.test(fgArgv)
  ) {
    return "claude";
  }
  if (
    app.includes("codex") ||
    progKey === "codex" ||
    progName.includes("codex") ||
    fgProgram === "codex" ||
    /(?:^|\/|\s)codex(?:\s|$)/.test(fgName) ||
    /(?:^|\/|\s)codex(?:\s|$)/.test(fgArgv)
  ) {
    return "codex";
  }
  if (termInfo.status && termInfo.program?.agent) {
    return "agent";
  }
  if (termInfo.status && /(?:^|\/|\s)claude(?:\s|$)/.test(argv)) return "claude";
  if (termInfo.status && /(?:^|\/|\s)codex(?:\s|$)/.test(argv)) return "codex";
  return null;
}

function claudePermissionMode(value) {
  return ["default", "acceptEdits", "plan", "bypassPermissions", "auto", "dontAsk"].includes(value) ? value : null;
}

function executableName(path) {
  return String(path ?? "").split(/[\\/]/).pop().toLowerCase().replace(/\.exe$/, "");
}

function foregroundAgentArgv(termInfo) {
  const argv = termInfo?.foreground?.argv;
  if (!Array.isArray(argv)) return [];
  // Foreground detection can report the launcher shell instead of its child.
  // Match only Herdr's login/interactive wrappers (window.rs / remote_shell.rs),
  // where the agent and flags are separate argv entries, not shell source.
  const [shell, flags, script, shellArg0] = argv;
  if (shell !== shellArg0) return argv;
  const shellName = executableName(shell);
  const stay = flags === "-lic" ? "-li" : flags === "-ic" ? "-i" : null;
  if (!stay) return argv;
  const isWrapper = shellName === "fish"
    ? script === `command $argv[2..]; exec $argv[1] ${stay}`
    : ["sh", "bash", "zsh", "dash", "ksh"].includes(shellName) && script === `"$@"; exec "$0" ${stay}`;
  return isWrapper ? argv.slice(4) : argv;
}

// Don't use the terminal's original launch argv; it can still name the old
// agent after the wrapper has exec'd a plain interactive shell.
export function terminalLaunchPermissionMode(termInfo, provider) {
  const argv = foregroundAgentArgv(termInfo);
  if (!["claude", "codex"].includes(provider) || executableName(argv[0]) !== provider) return null;

  let mode = null;
  for (let i = 1; i < argv.length; i++) {
    // Stop at the prompt, --, or an option we can't safely consume. In particular,
    // a prompt whose text looks like a switch must not be mistaken for one after --.
    const [flag, value] = argv[i].split(/=(.*)/s, 2);
    if (provider === "claude") {
      if (flag === "--dangerously-skip-permissions" && value === undefined) return "bypassPermissions";
      if (flag === "--permission-mode") mode = value ?? argv[++i] ?? null;
      else if (["--model", "--effort", "--resume", "--session-id"].includes(flag)) {
        if (value === undefined) i++;
      } else break;
    } else if (provider === "codex") {
      if (flag === "--dangerously-bypass-approvals-and-sandbox" && value === undefined) return "bypassPermissions";
      if (flag === "--full-auto" && value === undefined) mode = "acceptEdits";
      else if (flag === "-s" || flag === "--sandbox") {
        mode = (value ?? argv[++i]) === "read-only" ? "readOnly" : null;
      } else if (["-m", "--model", "-c", "--config", "-i", "--image"].includes(flag)) {
        if (value === undefined) i++;
      } else if (flag !== "--no-daemon") break;
    }
  }
  return provider === "claude" ? claudePermissionMode(mode) : mode;
}

function attachmentPath(item) {
  if (typeof item === "string") return item.trim();
  if (item && typeof item === "object" && typeof item.path === "string") return item.path.trim();
  return "";
}

export function formatPromptForTerminal(prompt, attachments = []) {
  const files = Array.isArray(attachments)
    ? attachments.map(attachmentPath).filter(Boolean)
    : [];
  const trimmed = String(prompt ?? "").trim();
  if (!files.length) return trimmed;
  const prefix = files.map(f => `[Attached ${isImagePath(f) ? "image" : "file"}: ${f}]`).join("\n");
  return trimmed ? `${prefix}\n\n${trimmed}` : prefix;
}

export function buildInteractiveLaunchCommand({
  provider = "claude",
  model = "",
  effort = "",
  permissionMode = "acceptEdits",
  prompt = "",
  attachments = [],
  isFish = false,
}) {
  const q = s => shellQuote(s, isFish);
  const files = Array.isArray(attachments)
    ? attachments.map(attachmentPath).filter(Boolean)
    : [];
  const trimmed = String(prompt ?? "").trim();

  if (provider === "codex") {
    const images = files.filter(isImagePath);
    const otherFiles = files.filter(f => !isImagePath(f));
    const parts = ["codex", "--no-daemon"];
    if (model) parts.push("-m", q(model));
    if (effort) parts.push("-c", q(`model_reasoning_effort="${effort}"`));
    if (permissionMode === "bypassPermissions") {
      parts.push("--dangerously-bypass-approvals-and-sandbox");
    } else if (permissionMode === "acceptEdits") {
      parts.push("--full-auto");
    } else if (permissionMode === "plan") {
      parts.push("-s", "read-only");
    }
    for (const img of images) {
      parts.push("-i", q(img));
    }
    const text = formatPromptForTerminal(trimmed, otherFiles);
    if (text) parts.push(q(text));
    return parts.join(" ");
  }

  // Claude Code interactive CLI
  const parts = ["claude"];
  if (model) parts.push("--model", q(model));
  if (effort) parts.push("--effort", q(effort));
  if (permissionMode === "bypassPermissions") {
    parts.push("--dangerously-skip-permissions");
  } else if (permissionMode && permissionMode !== "default") {
    parts.push("--permission-mode", q(permissionMode));
  }
  const text = formatPromptForTerminal(trimmed, files);
  if (text) parts.push(q(text));
  return parts.join(" ");
}

function truncateText(text, max = 1200) {
  const s = String(text ?? "");
  return s.length > max ? `${s.slice(0, max)}\n…` : s;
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

function extractTextContent(content) {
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

function cleanUserText(raw) {
  let s = String(raw ?? "");
  // Strip Claude Code internal wrapper tags that are not user-typed text.
  s = s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "");
  s = s.replace(/<task-notification>[\s\S]*?<\/task-notification>/g, "");
  s = s.replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/g, "");
  s = s.replace(/<local-command-stdout>[\s\S]*?<\/local-command-stdout>/g, "");
  s = s.replace(/<local-command-stderr>[\s\S]*?<\/local-command-stderr>/g, "");
  s = s.replace(/<command-name>[\s\S]*?<\/command-name>/g, "");
  s = s.replace(/<command-message>[\s\S]*?<\/command-message>/g, "");
  // Some Claude Code setups wrap typed/pasted prompts in a pasted_content tag
  // in the transcript that the terminal never shows. Unwrap it so Chat matches
  // the terminal and optimistic prompts reconcile with the transcript entry.
  s = s.replace(/<pasted_content\b[^>]*>/g, "");
  s = s.replace(/<\/pasted_content\b[^>]*>/g, "");
  s = s.replace(/<command-args>[\s\S]*?<\/command-args>/g, "");
  return s.trim();
}

function cleanRecapText(raw) {
  let s = String(raw ?? "").trim();
  // Hide the trailing CLI config hint in Chat UI.
  s = s.replace(/\s*\(turn off recaps in \/config\)\s*$/i, "");
  return s.trim();
}

function extractUserAttachments(raw) {
  const attachments = [];
  const kept = [];
  for (const line of String(raw ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    const attached = trimmed.match(/^\[Attached (?:image|file):\s*(.+?)\]$/);
    if (attached && attached[1].trim()) {
      attachments.push(attached[1].trim());
      continue;
    }
    const source = trimmed.match(/^\[Image:\s*source:\s*(.+?)\]$/);
    if (source && source[1].trim()) {
      attachments.push(source[1].trim());
      continue;
    }
    kept.push(line);
  }
  return { text: kept.join("\n").trim(), attachments };
}

function parseTimestamp(ts) {
  if (typeof ts === "number" && Number.isFinite(ts)) return ts;
  if (typeof ts === "string" && ts) {
    const parsed = Date.parse(ts);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

export function createTranscriptState(provider = "claude") {
  return {
    provider,
    model: null,
    requestModel: null,
    modelSelection: null, // Claude Code's /model display name, not the backend model ID
    contextWindow: null, // Explicit context window from api-request betas (e.g. context-1m) or Codex token_count
    permissionMode: null,
    messages: [],
    pendingQuestion: null,
    pendingPlan: null,
    pendingTool: null,
    todos: [],
    usage: null,
    retry: null,
    lastError: null,
    _claudeModelCommand: false,
    _inclusiveInputTokens: false,
    _prevUsage: null,
    _assistant: null,
    _toolById: new Map(),
    _pendingTools: new Map(),
    _seenUuids: new Set(),
    _seq: 0,
  };
}

function refreshPendingTool(state) {
  let latest = null;
  for (const item of state._pendingTools.values()) latest = item;
  state.pendingTool = latest;
}

function extractPlanTitle(markdown) {
  for (const line of String(markdown ?? "").split(/\r?\n/)) {
    const m = line.trim().match(/^#{1,3}\s+(.+)$/);
    if (m && m[1].trim()) return m[1].trim().slice(0, 80);
  }
  return "Proposed plan";
}

function extractToolDetails(name, input) {
  const toolCategory = categorizeToolName(name);
  const extra = { toolCategory };
  if (!input || typeof input !== "object") return extra;
  if (typeof input.command === "string") extra.command = input.command;
  const fp = input.file_path ?? input.path ?? input.notebook_path;
  if (typeof fp === "string" && fp.trim()) extra.filePath = fp.trim();
  const lower = String(name ?? "").toLowerCase();
  if (lower === "edit" && (typeof input.old_string === "string" || typeof input.new_string === "string")) {
    const diff = computeDiffSummary(input.old_string ?? "", input.new_string ?? "");
    if (diff) extra.diff = diff;
  } else if (lower === "write" && typeof input.content === "string") {
    const diff = computeDiffSummary("", input.content);
    if (diff) extra.diff = diff;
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
    if (added || removed) extra.diff = { added, removed, preview: chunks.join("\n---\n") };
  }
  return extra;
}

function parsePatchDiff(patchText) {
  const s = String(patchText ?? "");
  if (!s) return null;
  let added = 0;
  let removed = 0;
  let filePath = "";
  const previewLines = [];
  for (const line of s.split(/\r?\n/)) {
    if (!filePath) {
      const m = line.match(/^\*\*\* (?:Update|Add|Delete) File:\s*(.+)$/);
      if (m) filePath = m[1].trim();
    }
    if (line.startsWith("+") && !line.startsWith("+++")) {
      added++;
      if (previewLines.length < 18) previewLines.push(line);
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      removed++;
      if (previewLines.length < 18) previewLines.push(line);
    }
  }
  if (!added && !removed) return filePath ? { filePath, diff: null } : null;
  return { filePath, diff: { added, removed, preview: previewLines.join("\n") } };
}

function normalizeAskQuestions(rawQuestions) {
  if (!Array.isArray(rawQuestions)) return [];
  return rawQuestions
    .filter(q => q && typeof q === "object" && typeof q.question === "string" && q.question.trim())
    .map((q, qi) => ({
      id: String(q.id || q.header || `q-${qi}`),
      header: String(q.header || "").trim(),
      question: q.question.trim(),
      multiSelect: Boolean(q.multiSelect),
      options: Array.isArray(q.options)
        ? q.options
            .filter(o => o && typeof o === "object" && typeof o.label === "string" && o.label.trim())
            .map(o => ({
              label: o.label.trim(),
              description: typeof o.description === "string" ? o.description.trim() : "",
              preview: typeof o.preview === "string" ? o.preview : "",
            }))
        : [],
    }));
}

function updateTodosFromTool(state, name, input) {
  if (!input || typeof input !== "object") return false;
  const lower = String(name ?? "").toLowerCase();
  if (lower === "todowrite" && Array.isArray(input.todos)) {
    state.todos = input.todos
      .filter(t => t && typeof t === "object" && (t.content || t.title || t.step))
      .map((t, i) => ({
        id: String(t.id ?? `todo-${i}`),
        content: String(t.content ?? t.title ?? t.step ?? "").trim(),
        status: String(t.status ?? "pending").toLowerCase(),
      }));
    return true;
  }
  if (lower === "update_plan" && Array.isArray(input.plan)) {
    state.todos = input.plan
      .filter(t => t && typeof t === "object" && t.step)
      .map((t, i) => ({
        id: `plan-${i}`,
        content: String(t.step).trim(),
        status: String(t.status ?? "pending").toLowerCase(),
      }));
    return true;
  }
  if (lower === "taskcreate" && typeof input.subject === "string" && input.subject.trim()) {
    state.todos = [
      ...state.todos,
      { id: `task-${++state._seq}`, content: input.subject.trim(), status: "pending" },
    ];
    return true;
  }
  if (lower === "taskupdate" && input.taskId && input.status) {
    const idx = state.todos.findIndex(t => t.id === String(input.taskId));
    if (idx >= 0) {
      state.todos = state.todos.map((t, i) => i === idx ? { ...t, status: String(input.status).toLowerCase() } : t);
      return true;
    }
  }
  return false;
}

export function appendClaudeTranscriptLines(state, chunk) {
  if (!chunk || typeof chunk !== "string") return false;
  let changed = false;

  for (const rawLine of chunk.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || !trimmed.startsWith("{")) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== "object") continue;
    if (obj.isMeta || obj.isSidechain || obj.parent_tool_use_id) continue;
    if (typeof obj.uuid === "string" && obj.uuid) {
      if (state._seenUuids.has(obj.uuid)) continue;
      state._seenUuids.add(obj.uuid);
    }

    const type = obj.type;
    const at = parseTimestamp(obj.timestamp);
    if (type === "permission-mode" || (type === "user" && obj.permissionMode !== undefined)) {
      const mode = claudePermissionMode(obj.permissionMode) || "custom";
      if (state.permissionMode !== mode) {
        state.permissionMode = mode;
        changed = true;
      }
    }
    if (type === "system") {
      if (obj.subtype === "compact_boundary") {
        const pre = obj.compactMetadata?.preTokens;
        const trigger = obj.compactMetadata?.trigger;
        const detail = pre ? `${Math.round(pre / 1000)}K tokens${trigger ? ` · ${trigger}` : ""}` : (trigger || "");
        state.messages.push({
          id: obj.uuid || `sys-${++state._seq}`,
          role: "system",
          kind: "compaction",
          title: "Context compacted",
          detail,
          at,
        });
        state._assistant = null;
        changed = true;
      } else if (obj.subtype === "away_summary") {
        const raw = typeof obj.content === "string"
          ? obj.content
          : Array.isArray(obj.content)
            ? obj.content.map(b => (typeof b === "string" ? b : b?.text ?? "")).join("\n")
            : "";
        const text = cleanRecapText(raw);
        if (text) {
          state.messages.push({
            id: obj.uuid || `sys-${++state._seq}`,
            role: "system",
            kind: "recap",
            title: "Recap",
            text,
            at,
          });
          state._assistant = null;
          changed = true;
        }
      } else if (obj.subtype === "turn_duration" && typeof obj.durationMs === "number" && state._assistant) {
        state._assistant.durationMs = obj.durationMs;
        changed = true;
      } else if (obj.subtype === "api_error" || obj.subtype === "api_retry") {
        const retry = claudeRetryInfo(obj);
        if (retry && (retry.attempt > 0 || retry.delayMs > 0)) {
          state.retry = retry;
          if (state._assistant) state._assistant.retry = retry;
          changed = true;
        } else if (obj.error?.message || obj.message) {
          const errMsg = cleanProviderError(obj.error?.message ?? obj.message);
          state.retry = null;
          state.lastError = errMsg;
          if (state._assistant) {
            state._assistant.retry = null;
            state._assistant.error = errMsg;
          }
          changed = true;
        }
      }
      continue;
    }
    if (type === "api-request" && obj.params && typeof obj.params === "object") {
      if (typeof obj.params.model === "string" && obj.params.model && state.requestModel !== obj.params.model) {
        state.requestModel = obj.params.model;
        changed = true;
      }
      if (Array.isArray(obj.params.betas) && obj.params.betas.some(b => typeof b === "string" && /context-1m/i.test(b))) {
        if (state.contextWindow !== 1_000_000) {
          state.contextWindow = 1_000_000;
          if (state.usage) {
            state.usage = { ...state.usage, explicitMaxContextTokens: 1_000_000, maxContextTokens: 1_000_000 };
          }
          changed = true;
        }
      }
      continue;
    }
    if (type !== "user" && type !== "assistant") continue;
    const msg = obj.message;
    if (!msg || typeof msg !== "object") continue;
    const content = msg.content;

    if (type === "user") {
      // Claude records /model and its local stdout in separate user entries.
      // Read the confirmation before hiding these entries from the timeline.
      const modelCommand = typeof content === "string" && content.trimStart().startsWith("<command-name>/model</command-name>");
      if (state._claudeModelCommand && typeof content === "string") {
        const match = content.trim().match(/^<local-command-stdout>Set model to `([^`\r\n]+)`(?: and saved as your default for new sessions)?<\/local-command-stdout>$/);
        if (match && state.modelSelection !== match[1]) {
          state.modelSelection = match[1];
          changed = true;
        }
      }
      state._claudeModelCommand = modelCommand;
      if (typeof content === "string") {
        const cleaned = cleanUserText(content);
        if (!cleaned) continue;
        const { text, attachments } = extractUserAttachments(cleaned);
        if (!text && !attachments.length) continue;
        state.messages.push({
          id: obj.uuid || `tu-${++state._seq}`,
          role: "user",
          text,
          attachments,
          at,
        });
        state._assistant = null;
        state.pendingQuestion = null;
        state.pendingPlan = null;
        state._pendingTools.clear();
        state.pendingTool = null;
        state.lastError = null;
        changed = true;
        continue;
      }
      if (Array.isArray(content)) {
        const userTextParts = [];
        const userAttachments = [];
        for (const block of content) {
          if (!block || typeof block !== "object") continue;
          if (block.type === "tool_result" && block.tool_use_id) {
            const item = state._toolById.get(block.tool_use_id);
            if (item) {
              item.status = block.is_error ? "error" : "done";
              item.output = truncateText(extractTextContent(block.content));
              changed = true;
            }
            if (state._pendingTools.delete(block.tool_use_id)) {
              refreshPendingTool(state);
              changed = true;
            }
            if (state.pendingQuestion?.toolUseId === block.tool_use_id) {
              state.pendingQuestion = null;
              changed = true;
            }
            if (state.pendingPlan?.toolUseId === block.tool_use_id) {
              state.pendingPlan = null;
              changed = true;
            }
          } else if (block.type === "text" && typeof block.text === "string") {
            const cleaned = cleanUserText(block.text);
            if (!cleaned) continue;
            const { text, attachments } = extractUserAttachments(cleaned);
            for (const a of attachments) {
              if (!userAttachments.includes(a)) userAttachments.push(a);
            }
            if (text) userTextParts.push(text);
          }
        }
        const combined = userTextParts.join("\n").trim();
        if (combined || userAttachments.length) {
          state.messages.push({
            id: obj.uuid || `tu-${++state._seq}`,
            role: "user",
            text: combined,
            attachments: userAttachments,
            at,
          });
          state._assistant = null;
          state.pendingQuestion = null;
          state.pendingPlan = null;
          state._pendingTools.clear();
          state.pendingTool = null;
          state.lastError = null;
          changed = true;
        }
      }
      continue;
    }

    // type === "assistant"
    state._claudeModelCommand = false;
    if (state.retry) {
      state.retry = null;
      if (state._assistant) state._assistant.retry = null;
      changed = true;
    }
    const synthetic = msg.model === "<synthetic>";
    const model = typeof msg.model === "string" && msg.model && !synthetic
      ? msg.model
      : null;
    if (model && state.model !== model) {
      state.model = model;
      changed = true;
    }
    if (!synthetic && msg.usage && typeof msg.usage === "object") {
      const sample = Array.isArray(msg.usage.iterations) && msg.usage.iterations.length
        ? ([...msg.usage.iterations].reverse().find(it => it && it.type === "message") ?? msg.usage)
        : msg.usage;
      const inputTokens = Number(sample.input_tokens ?? 0);
      const cacheRead = Number(sample.cache_read_input_tokens ?? 0);
      const cacheWrite = Number(sample.cache_creation_input_tokens ?? 0);
      const outputTokens = Number(sample.output_tokens ?? 0);
      if (inputTokens > 0 || cacheRead > 0 || cacheWrite > 0) {
        const prev = state._prevUsage;
        const distinctTurn = !prev || prev.input !== inputTokens || prev.cacheRead !== cacheRead || prev.cacheWrite !== cacheWrite;
        if (distinctTurn) {
          if (inputTokens < cacheRead) {
            // Native Anthropic API: input_tokens is uncached-only (typically << cache_read).
            state._inclusiveInputTokens = false;
          } else if (
            prev &&
            prev.input > 0 &&
            prev.cacheRead > 0 &&
            cacheRead > 0 &&
            inputTokens >= cacheRead &&
            Math.abs(cacheRead - prev.input) < Math.abs(cacheRead - (prev.input + prev.cacheRead))
          ) {
            // OpenAI/DeepSeek-style gateway: input_tokens already includes cache_read_input_tokens.
            state._inclusiveInputTokens = true;
          }
          state._prevUsage = { input: inputTokens, cacheRead, cacheWrite };
        }
        const totalContextTokens = state._inclusiveInputTokens
          ? Math.max(inputTokens, cacheRead + cacheWrite)
          : (inputTokens + cacheRead + cacheWrite);
        const explicitMax = state.contextWindow || null;
        state.usage = {
          inputTokens,
          cacheReadTokens: cacheRead,
          cacheWriteTokens: cacheWrite,
          outputTokens,
          totalContextTokens,
          ...(explicitMax ? { explicitMaxContextTokens: explicitMax, maxContextTokens: explicitMax } : {}),
        };
        changed = true;
      }
    }

    const blocks = Array.isArray(content)
      ? content
      : typeof content === "string" && content.trim()
        ? [{ type: "text", text: content }]
        : [];
    if (!blocks.length) continue;

    let addedContent = false;
    const ensureAssistant = () => {
      if (!state._assistant) {
        state._assistant = {
          id: obj.uuid || `ta-${++state._seq}`,
          role: "assistant",
          text: "",
          work: [],
          error: null,
          proposedPlan: null,
          streaming: false,
          provider: "claude",
          model: model || state.model || "",
          at,
          durationMs: 0,
        };
        state.messages.push(state._assistant);
      } else {
        if (model) state._assistant.model = model;
        state._assistant.at = at;
      }
      return state._assistant;
    };

    if (obj.isApiErrorMessage) {
      const errText = blocks
        .filter(b => b?.type === "text" && typeof b.text === "string")
        .map(b => b.text)
        .join("\n")
        .trim();
      if (errText) {
        const turn = ensureAssistant();
        turn.error = cleanProviderError(errText);
        state.lastError = turn.error;
        changed = true;
        continue;
      }
    }

    for (const block of blocks) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "thinking") {
        const thinking = String(block.thinking ?? "").trim();
        if (!thinking) continue;
        const turn = ensureAssistant();
        turn.work.push({
          id: `think-${++state._seq}`,
          kind: "thinking",
          toolCategory: "thinking",
          title: "Thinking",
          detail: truncateText(thinking, 900),
          output: "",
          status: "done",
        });
        addedContent = true;
      } else if (block.type === "tool_use") {
        const turn = ensureAssistant();
        const id = block.id || `tool-${++state._seq}`;
        const details = extractToolDetails(block.name, block.input);
        let item = state._toolById.get(id);
        if (!item) {
          item = {
            id,
            kind: "tool",
            title: block.name || "Tool",
            detail: summarizeToolInput(block.name, block.input),
            output: "",
            status: "running",
            ...details,
          };
          state._toolById.set(id, item);
          state._pendingTools.set(id, item);
          refreshPendingTool(state);
          turn.work.push(item);
        } else {
          item.detail = summarizeToolInput(block.name, block.input) || item.detail;
          Object.assign(item, details);
        }
        if (block.name === "AskUserQuestion") {
          const questions = normalizeAskQuestions(block.input?.questions);
          if (questions.length > 0) {
            state.pendingQuestion = { toolUseId: id, questions };
          }
        } else if (block.name === "ExitPlanMode") {
          const planMd = typeof block.input?.plan === "string" ? block.input.plan.trim() : "";
          const planTitle = extractPlanTitle(planMd);
          state.pendingPlan = { toolUseId: id, title: planTitle, markdown: planMd };
          if (planMd) {
            turn.proposedPlan = { title: planTitle, markdown: planMd };
          }
        }
        updateTodosFromTool(state, block.name, block.input);
        addedContent = true;
      } else if (block.type === "text") {
        const rawText = String(block.text ?? "").trim();
        if (!rawText) continue;
        const turn = ensureAssistant();
        const plan = extractProposedPlan(rawText);
        const text = plan ? plan.stripped : rawText;
        if (plan) {
          turn.proposedPlan = { title: extractPlanTitle(plan.markdown), markdown: plan.markdown };
          addedContent = true;
        }
        if (text) {
          if (!turn.text) {
            turn.text = text;
          } else if (!turn.text.endsWith(text)) {
            turn.text = `${turn.text}\n\n${text}`;
          }
          addedContent = true;
        }
      }
    }
    if (addedContent) changed = true;
  }

  return changed;
}

function isCodexSystemPreamble(text) {
  const t = text.trim();
  return (
    t.startsWith("# AGENTS.md instructions") ||
    t.startsWith("<environment_context>") ||
    t.startsWith("<permissions instructions>") ||
    t.startsWith("<INSTRUCTIONS>")
  );
}

export function appendCodexTranscriptLines(state, chunk) {
  if (!chunk || typeof chunk !== "string") return false;
  let changed = false;

  for (const rawLine of chunk.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || !trimmed.startsWith("{")) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== "object") continue;
    const at = parseTimestamp(obj.timestamp);
    const p = obj.payload;

    if (obj.type === "turn_context" && p) {
      if (typeof p.model === "string" && p.model && state.model !== p.model) {
        state.model = p.model;
        changed = true;
      }
      const sandbox = p.sandbox_policy?.type;
      const approval = p.approval_policy;
      if (sandbox && approval) {
        const mode = sandbox === "danger-full-access" && approval === "never" ? "bypassPermissions"
          : sandbox === "workspace-write" && approval === "on-request" ? "acceptEdits"
          : sandbox === "read-only" ? "readOnly"
          : "custom";
        if (state.permissionMode !== mode) {
          state.permissionMode = mode;
          changed = true;
        }
      }
      continue;
    }

    if (obj.type === "event_msg" && p && typeof p === "object") {
      if (p.type === "token_count" && p.info && typeof p.info === "object") {
        const lastUsage = p.info.last_token_usage ?? p.info.total_token_usage;
        const explicitMax = Number(p.info.model_context_window ?? 0) || null;
        if (lastUsage && typeof lastUsage === "object") {
          const inputTokens = Number(lastUsage.input_tokens ?? 0);
          const cached = Number(lastUsage.cached_input_tokens ?? 0);
          const outputTokens = Number(lastUsage.output_tokens ?? 0);
          const total = Number(lastUsage.total_tokens ?? (inputTokens + cached));
          state.usage = {
            inputTokens,
            cacheReadTokens: cached,
            cacheWriteTokens: 0,
            outputTokens,
            totalContextTokens: total || inputTokens,
            ...(explicitMax ? { explicitMaxContextTokens: explicitMax, maxContextTokens: explicitMax } : {}),
          };
          changed = true;
        }
      } else if (p.type === "context_compacted") {
        state.messages.push({
          id: `csys-${++state._seq}`,
          role: "system",
          kind: "compaction",
          title: "Context compacted",
          detail: "",
          at,
        });
        state._assistant = null;
        changed = true;
      } else if (p.type === "error" && p.message) {
        const errText = cleanProviderError(p.message);
        state.lastError = errText;
        if (state._assistant) state._assistant.error = errText;
        changed = true;
      }
      continue;
    }

    if (obj.type !== "response_item" || !p || typeof p !== "object") continue;

    if (p.type === "message" && p.role === "user") {
      const parts = Array.isArray(p.content) ? p.content : [];
      const text = parts
        .filter(c => c && (c.type === "input_text" || c.type === "text") && typeof c.text === "string")
        .map(c => c.text)
        .join("\n")
        .trim();
      if (!text || isCodexSystemPreamble(text)) continue;
      state.messages.push({
        id: p.id || `cu-${state._idPrefix ?? ""}${++state._seq}`,
        role: "user",
        text,
        attachments: [],
        at,
      });
      state._assistant = null;
      state._pendingTools.clear();
      state.pendingTool = null;
      state.lastError = null;
      changed = true;
      continue;
    }

    const ensureAssistant = () => {
      if (!state._assistant) {
        state._assistant = {
          id: p.id || `ca-${state._idPrefix ?? ""}${++state._seq}`,
          role: "assistant",
          text: "",
          work: [],
          error: null,
          proposedPlan: null,
          streaming: false,
          provider: "codex",
          model: state.model || "codex",
          at,
          durationMs: 0,
        };
        state.messages.push(state._assistant);
      } else {
        if (state.model) state._assistant.model = state.model;
        state._assistant.at = at;
      }
      return state._assistant;
    };

    if (p.type === "message" && p.role === "assistant") {
      const parts = Array.isArray(p.content) ? p.content : [];
      const rawText = parts
        .filter(c => c && (c.type === "output_text" || c.type === "text") && typeof c.text === "string")
        .map(c => c.text)
        .join("\n")
        .trim();
      if (!rawText) continue;
      const turn = ensureAssistant();
      const plan = extractProposedPlan(rawText);
      const text = plan ? plan.stripped : rawText;
      if (plan) {
        turn.proposedPlan = { title: extractPlanTitle(plan.markdown), markdown: plan.markdown };
      }
      if (text) {
        if (!turn.text) turn.text = text;
        else if (!turn.text.endsWith(text)) turn.text = `${turn.text}\n\n${text}`;
      }
      changed = true;
    } else if (p.type === "function_call" || p.type === "custom_tool_call") {
      const turn = ensureAssistant();
      const id = p.call_id || p.id || `ctool-${++state._seq}`;
      let detail = "";
      let parsedArgs = null;
      try {
        parsedArgs = typeof p.arguments === "string" ? JSON.parse(p.arguments) : (p.arguments ?? p.input);
        detail = summarizeToolInput(p.name, parsedArgs);
      } catch {
        detail = singleLineSummary(p.arguments ?? p.input ?? "", 120);
      }
      const details = extractToolDetails(p.name, parsedArgs);
      if (String(p.name ?? "").toLowerCase() === "apply_patch") {
        const patchInfo = parsePatchDiff(typeof p.input === "string" ? p.input : parsedArgs?.input ?? parsedArgs?.patch ?? "");
        if (patchInfo) {
          if (patchInfo.filePath) details.filePath = patchInfo.filePath;
          if (patchInfo.diff) details.diff = patchInfo.diff;
          if (!detail && patchInfo.filePath) detail = patchInfo.filePath;
        }
      }
      const item = {
        id,
        kind: "tool",
        title: p.name || "Tool",
        detail,
        output: "",
        status: "running",
        ...details,
      };
      state._toolById.set(id, item);
      state._pendingTools.set(id, item);
      refreshPendingTool(state);
      updateTodosFromTool(state, p.name, parsedArgs);
      turn.work.push(item);
      changed = true;
    } else if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
      const item = p.call_id ? state._toolById.get(p.call_id) : null;
      if (item) {
        item.status = "done";
        item.output = truncateText(typeof p.output === "string" ? p.output : JSON.stringify(p.output ?? ""));
        changed = true;
      }
      if (p.call_id && state._pendingTools.delete(p.call_id)) {
        refreshPendingTool(state);
        changed = true;
      }
    } else if (p.type === "reasoning") {
      const summary = Array.isArray(p.summary)
        ? p.summary.map(s => s?.text ?? "").filter(Boolean).join("\n").trim()
        : "";
      if (summary) {
        const turn = ensureAssistant();
        turn.work.push({
          id: `creason-${++state._seq}`,
          kind: "thinking",
          toolCategory: "thinking",
          title: "Reasoning",
          detail: truncateText(summary, 900),
          output: "",
          status: "done",
        });
        changed = true;
      }
    }
  }

  return changed;
}

export function formatByteSize(bytes) {
  const n = Number(bytes ?? 0);
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)} MB`;
  if (n >= 1_000) return `${Math.round(n / 1_000)} KB`;
  return `${Math.round(n)} B`;
}

/**
 * Parses an earlier history page (`chunk`) and prepends it ahead of `state.messages`,
 * deduplicating by UUID/ID and seamlessly merging an assistant turn split across the
 * page boundary so lazy scroll-up pagination never fragments a single long turn.
 */
export function prependTranscriptLines(state, chunk) {
  if (!state || !chunk || typeof chunk !== "string") return false;
  const page = createTranscriptState(state.provider);
  state._pageSeq = (state._pageSeq ?? 0) + 1;
  page._idPrefix = `p${state._pageSeq}-`;
  const changed = state.provider === "codex"
    ? appendCodexTranscriptLines(page, chunk)
    : appendClaudeTranscriptLines(page, chunk);
  if (!changed && !page.messages.length) return false;

  for (const uuid of page._seenUuids) state._seenUuids.add(uuid);
  for (const [tid, item] of page._toolById.entries()) {
    if (!state._toolById.has(tid)) state._toolById.set(tid, item);
  }
  if (!state.model && page.model) state.model = page.model;
  if (!state.requestModel && page.requestModel) state.requestModel = page.requestModel;
  if (!state.contextWindow && page.contextWindow) state.contextWindow = page.contextWindow;
  if (!state.permissionMode && page.permissionMode) state.permissionMode = page.permissionMode;

  if (!page.messages.length) return changed;

  const existingIds = new Set(state.messages.map(m => m.id));
  const fresh = page.messages.filter(m => !existingIds.has(m.id));
  if (!fresh.length) return false;

  const lastOld = fresh[fresh.length - 1];
  const firstCur = state.messages[0];
  if (lastOld && firstCur && lastOld.role === "assistant" && firstCur.role === "assistant") {
    const existingWorkIds = new Set((firstCur.work ?? []).map(w => w.id));
    const earlierWork = (lastOld.work ?? []).filter(w => !existingWorkIds.has(w.id));
    firstCur.work = [...earlierWork, ...(firstCur.work ?? [])];
    if (lastOld.text && !firstCur.text) {
      firstCur.text = lastOld.text;
    } else if (lastOld.text && firstCur.text && !firstCur.text.startsWith(lastOld.text)) {
      firstCur.text = `${lastOld.text}\n\n${firstCur.text}`;
    }
    if (!firstCur.proposedPlan && lastOld.proposedPlan) firstCur.proposedPlan = lastOld.proposedPlan;
    if (!firstCur.durationMs && lastOld.durationMs) firstCur.durationMs = lastOld.durationMs;
    fresh.pop();
  }

  state.messages = [...fresh, ...state.messages];
  return true;
}

// Shared Python helper embedded in both SESSION_POLL_SCRIPT and SESSION_PAGE_SCRIPT
// to slice large (>1.5MB) transcripts by complete conversation TURNS (User input +
// AI response), keeping 100% of user text & assistant responses while trimming giant
// thinking signatures / tool_result blobs so 1 turn never takes 10+ MB to load.
const TURN_SLICE_PYTHON = `
import json, os, re, sys

STRIP_TAGS_RE = re.compile(r"<(?:system-reminder|local-command-caveat|local-command-stdout|local-command-stderr|command-name|command-message|command-args)>[\\s\\S]*?</(?:system-reminder|local-command-caveat|local-command-stdout|local-command-stderr|command-name|command-message|command-args)>")

def is_real_claude_user(o):
    if o.get("type") != "user" or o.get("isMeta"):
        return False
    m = o.get("message")
    if not isinstance(m, dict):
        return False
    c = m.get("content")
    if isinstance(c, str):
        return bool(STRIP_TAGS_RE.sub("", c).strip())
    if isinstance(c, list):
        for b in c:
            if isinstance(b, dict) and b.get("type") == "text" and isinstance(b.get("text"), str):
                if STRIP_TAGS_RE.sub("", b["text"]).strip():
                    return True
    return False

def is_real_codex_user(o):
    if o.get("type") != "response_item":
        return False
    p = o.get("payload")
    if not isinstance(p, dict) or p.get("type") != "message" or p.get("role") != "user":
        return False
    parts = p.get("content") or []
    txt = "\\n".join(c.get("text", "") for c in parts if isinstance(c, dict) and c.get("type") in ("input_text", "text") and isinstance(c.get("text"), str)).strip()
    if not txt:
        return False
    for pre in ("# AGENTS.md instructions", "<environment_context>", "<permissions instructions>", "<INSTRUCTIONS>"):
        if txt.startswith(pre):
            return False
    return True

def trim_tool_input(name, inp):
    if not isinstance(inp, dict):
        return inp
    if name in ("AskUserQuestion", "ExitPlanMode", "TodoWrite", "TaskCreate", "TaskUpdate", "update_plan"):
        return inp
    out = {}
    for k, v in inp.items():
        if isinstance(v, str):
            limit = 2048 if k in ("old_string", "new_string", "content", "command", "patch", "input") else 320
            out[k] = v[:limit]
        elif k == "edits" and isinstance(v, list):
            out[k] = [
                {ek: (ev[:1024] if isinstance(ev, str) else ev) for ek, ev in ed.items()}
                for ed in v[:4] if isinstance(ed, dict)
            ]
        elif isinstance(v, (int, float, bool)) or v is None:
            out[k] = v
    return out

def project_claude(o):
    if not isinstance(o, dict) or o.get("isMeta"):
        return None, False
    t = o.get("type")
    if t == "api-request":
        p = o.get("params") or {}
        if isinstance(p, dict):
            return {"type": "api-request", "params": {"model": p.get("model"), "betas": p.get("betas")}}, False
        return None, False
    if t == "permission-mode":
        return {"type": "permission-mode", "permissionMode": o.get("permissionMode")}, False
    if t == "system":
        if o.get("subtype") in ("compact_boundary", "turn_duration", "api_error", "away_summary"):
            return o, False
        return None, False
    if t not in ("user", "assistant"):
        return None, False
    m = o.get("message")
    if not isinstance(m, dict):
        return None, False
    new_turn = is_real_claude_user(o)
    c = m.get("content")
    if isinstance(c, list):
        nc = []
        for b in c:
            if not isinstance(b, dict):
                continue
            bt = b.get("type")
            if bt == "thinking":
                th = str(b.get("thinking") or "").strip()
                if th:
                    nc.append({"type": "thinking", "thinking": th[:400]})
            elif bt == "tool_result":
                bc = b.get("content")
                if isinstance(bc, list):
                    bc = "\\n".join(x.get("text", "") if isinstance(x, dict) else str(x) for x in bc)
                nc.append({
                    "type": "tool_result",
                    "tool_use_id": b.get("tool_use_id"),
                    "is_error": b.get("is_error"),
                    "content": str(bc or "")[:500],
                })
            elif bt == "tool_use":
                nc.append({
                    "type": "tool_use",
                    "id": b.get("id"),
                    "name": b.get("name"),
                    "input": trim_tool_input(b.get("name"), b.get("input")),
                })
            elif bt == "text":
                # Always keep 100% of user input text and assistant response text untruncated.
                nc.append({"type": "text", "text": b.get("text", "")})
        nm = {k: v for k, v in m.items() if k in ("role", "model", "usage", "id")}
        nm["content"] = nc
    else:
        nm = {k: v for k, v in m.items() if k in ("role", "model", "usage", "id", "content")}
    out = {k: v for k, v in o.items() if k in ("type", "uuid", "timestamp", "permissionMode", "isApiErrorMessage")}
    out["message"] = nm
    return out, new_turn

def project_codex(o):
    if not isinstance(o, dict):
        return None, False
    t = o.get("type")
    if t == "turn_context":
        return o, False
    if t == "event_msg":
        p = o.get("payload") or {}
        if isinstance(p, dict) and p.get("type") in ("token_count", "context_compacted", "error"):
            return o, False
        return None, False
    if t != "response_item":
        return None, False
    p = o.get("payload")
    if not isinstance(p, dict):
        return None, False
    new_turn = is_real_codex_user(o)
    pt = p.get("type")
    if pt in ("function_call_output", "custom_tool_call_output"):
        out_val = p.get("output")
        if isinstance(out_val, str) and len(out_val) > 500:
            p = dict(p, output=out_val[:500])
            o = dict(o, payload=p)
    elif pt in ("function_call", "custom_tool_call"):
        inp_val = p.get("input")
        if isinstance(inp_val, str) and len(inp_val) > 2048:
            p = dict(p, input=inp_val[:2048])
            o = dict(o, payload=p)
    return o, new_turn

def load_turns(path, provider):
    proj = project_codex if provider == "codex" else project_claude
    preamble = []
    turns = []
    current = []
    latest_meta = {}
    with open(path, "rb") as f:
        for raw in f:
            if not raw.strip().startswith(b"{"):
                continue
            try:
                o = json.loads(raw)
            except Exception:
                continue
            item, is_user_turn = proj(o)
            if item is None:
                continue
            it = item.get("type")
            if it in ("api-request", "permission-mode", "turn_context"):
                latest_meta[it] = item
            if is_user_turn:
                if current:
                    turns.append(current)
                current = [item]
            else:
                if current:
                    current.append(item)
                else:
                    preamble.append(item)
    if current:
        turns.append(current)
    elif preamble:
        turns.append(preamble)
        preamble = []
    if preamble and turns:
        turns[0] = preamble + turns[0]
    return turns, list(latest_meta.values())

def encode_turns(turns_slice, meta_items, max_bytes=4500000):
    out = []
    used = 0
    for m in meta_items:
        enc = (json.dumps(m, ensure_ascii=False, separators=(",", ":")) + "\\n").encode("utf-8")
        out.append(enc)
        used += len(enc)
    for turn in turns_slice:
        for item in turn:
            enc = (json.dumps(item, ensure_ascii=False, separators=(",", ":")) + "\\n").encode("utf-8")
            if used + len(enc) > max_bytes:
                # Never drop real user or assistant text replies even in extreme turns
                is_dialogue = (
                    (item.get("type") in ("user", "assistant") and isinstance(item.get("message"), dict) and (
                        isinstance(item["message"].get("content"), str) or
                        any(isinstance(b, dict) and b.get("type") == "text" for b in (item["message"].get("content") or []))
                    )) or
                    (item.get("type") == "response_item" and isinstance(item.get("payload"), dict) and item["payload"].get("type") == "message")
                )
                if not is_dialogue:
                    continue
            out.append(enc)
            used += len(enc)
    return out
`;

// POSIX shell script run via `exec("sh", ["-c", SESSION_PAGE_SCRIPT, "chat-page", filePath, provider, beforeTurn, pageTurns], { on: machine })`.
// Loads the previous `pageTurns` complete conversation turns (User input + AI response) before `beforeTurn`.
export const SESSION_PAGE_SCRIPT = `
file="$1"
provider="$2"
before_turn="\${3:-0}"
page_turns="\${4:-15}"

if [ -z "$file" ] || [ ! -f "$file" ] || [ "$before_turn" -le 0 ]; then
  printf 'EMPTY\\t0\\t0\\n'
  exit 0
fi

if command -v python3 >/dev/null 2>&1; then
  python3 - "$file" "$provider" "$before_turn" "$page_turns" <<'PY'
${TURN_SLICE_PYTHON}
file, provider, before_s, page_s = sys.argv[1:5]
before_turn = int(before_s) if before_s.isdigit() else 0
page_turns = max(1, min(50, int(page_s) if page_s.isdigit() else 15))
turns, meta = load_turns(file, provider)
end_idx = min(len(turns), before_turn)
start_idx = max(0, end_idx - page_turns)
if end_idx <= start_idx:
    sys.stdout.write("EMPTY\\t0\\t0\\n")
    sys.exit(0)
encoded = encode_turns(turns[start_idx:end_idx], [])
sys.stdout.write(f"PAGE\\t{start_idx}\\t{end_idx}\\n")
sys.stdout.flush()
for chunk in encoded:
    sys.stdout.buffer.write(chunk)
PY
  exit 0
fi

printf 'EMPTY\\t0\\t0\\n'
`;

const normPromptText = s => String(s ?? "").replace(/\r\n/g, "\n").trim();

function candidateStartIndex(messages, pending) {
  if (!Array.isArray(messages) || !messages.length) return 0;
  if (pending?.baseLastMsgId) {
    const idx = messages.findIndex(m => m && m.id === pending.baseLastMsgId);
    if (idx >= 0) return idx + 1;
  }
  if (typeof pending?.baseMsgCount === "number" && pending.baseMsgCount >= 0 && pending.baseMsgCount <= messages.length) {
    return pending.baseMsgCount;
  }
  return -1;
}

// Matches optimistic prompts against the synced transcript.
// Each transcript user message can satisfy at most one pending prompt, and only
// messages recorded after the prompt's baseline (`baseLastMsgId` / `baseMsgCount`)
// are eligible — so repeating a short message ("ok") never falsely matches an older turn.
export function reconcilePendingPromptsDetailed(pendingPrompts, transcriptMessages) {
  if (!Array.isArray(pendingPrompts) || !pendingPrompts.length) {
    return { remaining: [], matched: [] };
  }
  const messages = Array.isArray(transcriptMessages) ? transcriptMessages : [];
  if (!messages.length) {
    return { remaining: pendingPrompts.slice(), matched: [] };
  }

  const consumed = new Set();
  const remaining = [];
  const matched = [];
  for (const p of pendingPrompts) {
    if (!p) continue;
    const pText = normPromptText(p.text);
    const pFormatted = normPromptText(p.formattedText);
    const startIdx = candidateStartIndex(messages, p);
    let matchedIdx = -1;
    for (let i = startIdx >= 0 ? startIdx : 0; i < messages.length; i++) {
      if (consumed.has(i)) continue;
      const m = messages[i];
      if (!m || m.role !== "user") continue;
      if (startIdx < 0 && (m.at ?? 0) < (p.at ?? 0) - 10000) continue;
      const mText = normPromptText(m.text);
      if ((pText.length > 0 && mText === pText) || (pFormatted.length > 0 && mText === pFormatted)) {
        matchedIdx = i;
        break;
      }
    }
    if (matchedIdx >= 0) {
      consumed.add(matchedIdx);
      matched.push({ pending: p, message: messages[matchedIdx], index: matchedIdx });
    } else {
      remaining.push(p);
    }
  }
  return { remaining, matched };
}

export function reconcilePendingPrompts(pendingPrompts, transcriptMessages) {
  return reconcilePendingPromptsDetailed(pendingPrompts, transcriptMessages).remaining;
}

export function hasAssistantReplyAfter(transcriptMessages, userMsgId) {
  if (!userMsgId || !Array.isArray(transcriptMessages) || !transcriptMessages.length) return false;
  const idx = transcriptMessages.findIndex(m => m && m.id === userMsgId);
  if (idx < 0) return false;
  for (let i = idx + 1; i < transcriptMessages.length; i++) {
    if (transcriptMessages[i]?.role === "assistant") return true;
  }
  return false;
}

// Tracks status transitions for optimistic prompts after they were submitted.
// Returns true when herdr-core is actively reporting `working` for the new turn
// (so the temporary `chat.working` hint can be cleared).
export function observePendingPromptsStatus(pendingPrompts, termInfo) {
  if (!Array.isArray(pendingPrompts) || !pendingPrompts.length) return false;
  const st = termInfo?.status ?? null;
  let coreWorking = false;
  for (const p of pendingPrompts) {
    if (!p) continue;
    if (st === "working") {
      coreWorking = true;
      if (p.sentStatus !== "working" || (p.sentAt !== null && p.sawNonWorkingAfterSend)) {
        p.sawCoreWorking = true;
      }
    } else if (p.sentAt !== null) {
      p.sawNonWorkingAfterSend = true;
    }
  }
  return coreWorking;
}

// Drops optimistic prompts that can no longer be expected to appear in JSONL
// (e.g. TUI-only slash commands like `/compact` that finish a turn without writing
// a normal user record) or timed out. Never clears a prompt merely because the
// terminal still carries its pre-send status (such as `"done"` from the previous turn).
export function pruneSettledPendingPrompts(pendingPrompts, termInfo, now = Date.now(), { allowSettled = false } = {}) {
  if (!Array.isArray(pendingPrompts) || !pendingPrompts.length) return [];
  const st = termInfo?.status ?? null;
  const curTurn = typeof termInfo?.turn === "number" ? termInfo.turn : null;
  return pendingPrompts.filter(p => {
    if (!p) return false;
    const timeoutMs = typeof p.launchTimeoutMs === "number" ? p.launchTimeoutMs : 20000;
    if (now - (p.at ?? 0) > timeoutMs && st !== "working") return false;
    if (!allowSettled || p.sentAt === null || p.sentAt === undefined) return true;
    if (p.sentStatus === "working") {
      const settledAfterSteer = st !== "working" && (p.sawCoreWorking || now - p.sentAt >= 2000);
      return !settledAfterSteer;
    }
    const turnAdvanced = p.sentTurn !== null && curTurn !== null && curTurn > p.sentTurn;
    const newlyDone = st === "done" && p.sentStatus !== "done";
    const newlyBlocked = st === "blocked" && p.sentStatus !== "blocked";
    const finishedWorking = Boolean(p.sawCoreWorking && st !== "working");
    return !(turnAdvanced || newlyDone || newlyBlocked || finishedWorking);
  });
}


// POSIX shell script run via `exec("sh", ["-c", SESSION_POLL_SCRIPT, "sh", pid, cwd, hintPath, byteOffset, providerHint], { on: machine })`.
// Resolves the live Claude Code or Codex transcript file for a terminal PID and returns only new bytes.
export const SESSION_POLL_SCRIPT = `
pid="$1"
cwd="$2"
hint="$3"
offset="\${4:-0}"
prov_hint="$5"

file=""
provider=""
session_id=""

# A missing PID or failed process listing is not evidence that the agent exited.
if [ -z "$pid" ] || ! processes=$(ps -eo pid=,ppid= 2>/dev/null); then
  printf 'UNAVAILABLE\\n'
  exit 0
fi
pids=$(printf '%s\\n' "$processes" | awk -v root="$pid" '
  { live[$1] = 1; children[$2] = children[$2] " " $1 }
  END {
    if (!(root in live)) exit
    q[1] = root; h = 1; t = 1
    while (h <= t) {
      cur = q[h++]
      print cur
      n = split(children[cur], arr, " ")
      for (i = 1; i <= n; i++) if (arr[i] != "") q[++t] = arr[i]
    }
  }
')

# 1. Walk the terminal's live process tree, not the files left by past sessions.
claude_dir="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
if [ -d "$claude_dir/sessions" ]; then
  for p in $pids; do
    sf="$claude_dir/sessions/$p.json"
    if [ -f "$sf" ]; then
      sid=$(sed -n 's/.*"sessionId"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' "$sf" | head -n 1)
      scwd=$(sed -n 's/.*"cwd"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' "$sf" | head -n 1)
      if [ -n "$sid" ]; then
        session_id="$sid"
        provider="claude"
        if [ -n "$scwd" ]; then
          enc=$(printf '%s' "$scwd" | sed 's/[^a-zA-Z0-9-]/-/g')
          cand="$claude_dir/projects/$enc/$sid.jsonl"
          if [ -f "$cand" ]; then file="$cand"; fi
        fi
        if [ -z "$file" ]; then
          for cand in "$claude_dir/projects"/*/"$sid.jsonl"; do
            if [ -f "$cand" ]; then file="$cand"; break; fi
          done
        fi
        # A fresh Claude session may not create its transcript until the first turn.
        if [ -z "$file" ]; then
          printf 'WAITING\\t%s\\t%s\\n' "$provider" "$session_id"
          exit 0
        fi
        break
      fi
    fi
  done
fi

# 2. For Codex terminals, check open rollout JSONL files via lsof or /proc.
if [ -z "$file" ] && [ "$prov_hint" = "codex" ]; then
  for p in $pids; do
    if [ -d "/proc/$p/fd" ]; then
      cand=$(readlink "/proc/$p/fd"/* 2>/dev/null | grep '/\\.codex/sessions/.*\\.jsonl$' | tail -n 1)
    elif command -v lsof >/dev/null 2>&1; then
      cand=$(lsof -p "$p" -Fn 2>/dev/null | sed -n 's/^n//p' | grep '/\\.codex/sessions/.*\\.jsonl$' | tail -n 1)
    else
      cand=""
    fi
    if [ -n "$cand" ] && [ -f "$cand" ]; then
      file="$cand"
      provider="codex"
      session_id=$(basename "$cand" .jsonl)
      break
    fi
  done
fi

# A file hint is only a read cursor; it does not prove the session is still running.
if [ -z "$file" ] || [ ! -f "$file" ]; then
  printf 'NONE\\n'
  exit 0
fi

if command -v python3 >/dev/null 2>&1; then
  python3 - "$file" "$provider" "$session_id" "$hint" "$offset" <<'PY'
${TURN_SLICE_PYTHON}
file, provider, sid, hint, offset_s = sys.argv[1:6]
offset = int(offset_s) if offset_s.isdigit() else 0
max_chunk = 2000000
max_catchup = 20000000
full_raw_limit = 1500000
initial_turns = 15
size = os.path.getsize(file)
if file == hint and size == offset:
    sys.stdout.write("UNCHANGED\\n")
    sys.exit(0)
if file == hint and 0 < offset < size and (size - offset) <= max_catchup:
    with open(file, "rb") as f:
        f.seek(offset)
        buf = f.read(max_chunk)
        if offset + len(buf) >= size:
            sys.stdout.write(f"DELTA\\t{provider}\\t{sid}\\t{size}\\t{file}\\n")
            sys.stdout.flush()
            sys.stdout.buffer.write(buf)
            sys.exit(0)
        nl = buf.rfind(b"\\n")
        if nl >= 0:
            chunk = buf[:nl + 1]
            next_off = offset + len(chunk)
            more = "\\t1" if next_off < size else ""
            sys.stdout.write(f"DELTA\\t{provider}\\t{sid}\\t{next_off}\\t{file}{more}\\n")
            sys.stdout.flush()
            sys.stdout.buffer.write(chunk)
            sys.exit(0)
        # Single record exceeds max_chunk: advance past its terminating newline so polling never stalls.
        while True:
            skip = f.read(65536)
            if not skip:
                next_off = size
                break
            snl = skip.find(b"\\n")
            if snl >= 0:
                next_off = f.tell() - len(skip) + snl + 1
                break
        more = "\\t1" if next_off < size else ""
        sys.stdout.write(f"DELTA\\t{provider}\\t{sid}\\t{next_off}\\t{file}{more}\\n")
        sys.exit(0)

# Small transcript (<= 1.5MB): return raw bytes directly.
if size <= full_raw_limit:
    with open(file, "rb") as f:
        data = f.read()
    sys.stdout.write(f"FULL\\t{provider}\\t{sid}\\t{size}\\t{file}\\n")
    sys.stdout.flush()
    sys.stdout.buffer.write(data)
    sys.exit(0)

# Large transcript (> 1.5MB): load the latest 15 COMPLETE conversation turns (each turn
# always pairs the user's full prompt with the AI's full final response), returning
# earlier turn count in the 6th column for lazy scroll-up pagination by turns.
turns, meta = load_turns(file, provider)
start_turn = max(0, len(turns) - initial_turns)
encoded = encode_turns(turns[start_turn:], meta)
extra = f"\\t{start_turn}" if start_turn > 0 else ""
sys.stdout.write(f"FULL\\t{provider}\\t{sid}\\t{size}\\t{file}{extra}\\n")
sys.stdout.flush()
for chunk in encoded:
    sys.stdout.buffer.write(chunk)
PY
  exit 0
fi

size=$(wc -c < "$file" | tr -d '[:space:]')
if [ "$file" = "$hint" ] && [ "$size" = "$offset" ]; then
  printf 'UNCHANGED\\n'
  exit 0
fi

max_chunk=2000000
max_catchup=20000000
full_tail=1500000

if [ "$file" = "$hint" ] && [ "$offset" -gt 0 ] && [ "$size" -gt "$offset" ]; then
  delta=$((size - offset))
  if [ "$delta" -le "$max_chunk" ]; then
    printf 'DELTA\\t%s\\t%s\\t%s\\t%s\\n' "$provider" "$session_id" "$size" "$file"
    tail -c +$((offset + 1)) "$file"
    exit 0
  elif [ "$delta" -le "$max_catchup" ]; then
    next_offset=$((offset + max_chunk))
    printf 'DELTA\\t%s\\t%s\\t%s\\t%s\\t1\\n' "$provider" "$session_id" "$next_offset" "$file"
    tail -c +$((offset + 1)) "$file" | head -c "$max_chunk"
    exit 0
  fi
fi

if [ "$size" -gt "$full_tail" ]; then
  start_off=$((size - full_tail))
  printf 'FULL\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$provider" "$session_id" "$size" "$file" "$start_off"
  tail -c "$full_tail" "$file" | sed '1d'
else
  printf 'FULL\\t%s\\t%s\\t%s\\t%s\\n' "$provider" "$session_id" "$size" "$file"
  cat "$file"
fi
`;
