// Read-only terminal preview & takeover view for external CLI agents
// (Claude Code / Codex running outside herdr-core).

import { View, div, image, svg } from "gpui-kit";
import { h_flex, v_flex, ScrollHandle, Scrollbar, TextView } from "gpui-base";
import {
  checking, exec, focused, home, openOverlay, run, settings, setShared, shared, spaces, theme,
} from "herdr";
import {
  POLL_EXTERNAL_SCRIPT,
  createExternalTranscript,
  appendExternalTranscriptChunk,
} from "./transcript.js";

const EXTERNAL_KEY = "external.preview";

function providerIcon(provider, size) {
  const path = provider === "codex" ? "icons/codex.svg" : "icons/claude.svg";
  return image(path).size(size).flex_none();
}

function formatExternalPath(cwd, machine) {
  if (!cwd) return "";
  const norm = String(cwd).replace(/\\/g, "/");
  const baseHome = machine
    ? shared("machines.homes")?.[machine]
    : (typeof home === "function" ? home() : "");
  const h = String(baseHome ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
  if (h && norm === h) return "~";
  if (h && norm.startsWith(h + "/")) return "~" + norm.slice(h.length);
  return norm;
}

function currentScopeKey() {
  const f = typeof focused === "function" ? focused() : null;
  if (f?.pane) return `pane:${f.pane}`;
  const sp = (typeof spaces === "function" ? spaces() : []).find(s => s.active);
  const tab = sp?.tabs?.find(t => t.active);
  if (tab?.id) return `tab:${tab.id}`;
  if (sp?.id) return `space:${sp.id}`;
  return "";
}

function externalModelLabel(ext, sync) {
  const live = sync?.transcript?.model;
  if (live) return live;
  const flags = Array.isArray(ext?.flags) ? ext.flags : [];
  for (let i = 0; i < flags.length; i++) {
    if ((flags[i] === "--model" || flags[i] === "-m") && flags[i + 1]) return flags[i + 1];
  }
  return ext?.provider === "codex" ? "Codex" : "Claude Code";
}

export default class ExternalPreview extends View {
  init(_props, cx) {
    this.scroll = ScrollHandle.new();
    this.syncByKey = new Map();
    this.lastKey = null;
    this.scopeAnchor = null;
    this.following = true;
    this.wantScrollBottom = false;
    this.lastEntryCount = 0;

    if (!checking() && cx?.timer?.every) {
      cx.timer.every(1000, cx => {
        const ext = this.activeAgent();
        if (ext) this.poll(cx, ext, false);
      });
    }
  }

  exitPreview() {
    this.lastKey = null;
    this.scopeAnchor = null;
    if (shared(EXTERNAL_KEY)) setShared(EXTERNAL_KEY, null);
    run("layout.select", { stack: "work-mode", child: "main" });
  }

  activeAgent() {
    const ext = shared(EXTERNAL_KEY);
    if (!ext || typeof ext !== "object" || !ext.key || !ext.sessionId) {
      this.lastKey = null;
      this.scopeAnchor = null;
      return null;
    }
    const scope = currentScopeKey();
    if (this.lastKey !== ext.key) {
      this.lastKey = ext.key;
      this.scopeAnchor = scope;
      this.following = true;
      this.wantScrollBottom = true;
      this.lastEntryCount = 0;
    } else if (scope && this.scopeAnchor && scope !== this.scopeAnchor) {
      // User switched to a different tab or space: leave external preview.
      this.exitPreview();
      return null;
    }
    return ext;
  }

  poll(cx, ext, force = false) {
    if (!ext?.key || !ext?.pid) return;
    let sync = this.syncByKey.get(ext.key);
    if (!sync) {
      sync = {
        provider: ext.provider || "claude",
        filePath: ext.transcriptPath || "",
        byteOffset: 0,
        transcript: null,
        inFlight: false,
        lastPollAt: 0,
        hasLoaded: false,
        loadFailed: false,
        consecutiveErrors: 0,
      };
      this.syncByKey.set(ext.key, sync);
    }
    if (sync.inFlight) return;
    const now = Date.now();
    const minInterval = ext.status === "working" ? 900 : 2000;
    if (!force && sync.hasLoaded && now - sync.lastPollAt < minInterval) return;

    sync.inFlight = true;
    sync.lastPollAt = now;
    const machine = ext.machine ?? null;
    const cwd = ext.cwd ?? "";
    const providerHint = ext.provider || "claude";
    const sidHint = ext.sessionId || "";
    const cfgHint = ext.configDir || "";

    cx.spawn(async cx => {
      let changed = false;
      let hasMore = false;
      try {
        const r = await exec(
          "sh",
          [
            "-c",
            POLL_EXTERNAL_SCRIPT,
            "external-preview",
            String(ext.pid),
            cwd,
            sync.filePath,
            String(sync.byteOffset),
            providerHint,
            sidHint,
            cfgHint,
          ],
          { on: machine, timeout: 15000 },
        );
        if (!r || r.code !== 0) {
          sync.consecutiveErrors = (sync.consecutiveErrors ?? 0) + 1;
          if (sync.consecutiveErrors >= 2 && sync.byteOffset > 0) {
            sync.filePath = ext.transcriptPath || "";
            sync.byteOffset = 0;
            sync.consecutiveErrors = 0;
          }
          sync.loadFailed = true;
          changed = true;
          return;
        }
        const out = r.stdout ?? "";
        const nl = out.indexOf("\n");
        const header = (nl >= 0 ? out.slice(0, nl) : out).trim();
        const body = nl >= 0 ? out.slice(nl + 1) : "";
        const [kind, provider, _sid, sizeStr, filePath, extraFlag] = header.split("\t");
        hasMore = kind === "DELTA" && extraFlag === "1";

        if (kind === "FULL" || kind === "DELTA") {
          const prov = provider || providerHint;
          sync.provider = prov;
          if (kind === "FULL" || !sync.transcript || sync.filePath !== filePath) {
            sync.transcript = createExternalTranscript(prov);
          }
          sync.filePath = filePath || sync.filePath;
          sync.byteOffset = Number(sizeStr) || 0;
          const parsed = appendExternalTranscriptChunk(sync.transcript, body);
          if (parsed || kind === "FULL") {
            changed = true;
            if (kind === "FULL" && this.lastKey === ext.key) {
              this.following = true;
              this.wantScrollBottom = true;
            }
          }
          sync.hasLoaded = true;
          sync.loadFailed = false;
          sync.consecutiveErrors = 0;
        } else if (kind === "UNCHANGED" || kind === "NONE") {
          if (!sync.hasLoaded) {
            sync.hasLoaded = true;
            changed = true;
          }
          sync.loadFailed = false;
          sync.consecutiveErrors = 0;
        } else {
          sync.loadFailed = true;
          changed = true;
        }
      } catch {
        sync.consecutiveErrors = (sync.consecutiveErrors ?? 0) + 1;
        if (sync.consecutiveErrors >= 2 && sync.byteOffset > 0) {
          sync.filePath = ext.transcriptPath || "";
          sync.byteOffset = 0;
          sync.consecutiveErrors = 0;
        }
        sync.loadFailed = true;
        changed = true;
      } finally {
        sync.inFlight = false;
        if (changed) cx.notify();
        if (hasMore && this.lastKey === ext.key) {
          this.poll(cx, ext, true);
        }
      }
    });
  }

  openTakeover(ext) {
    if (!ext || typeof openOverlay !== "function") return;
    openOverlay({
      mod: "sheet-side",
      kind: "dialog",
      width: 460,
      height: 290,
      props: { dialog: "takeover", agent: ext },
    });
  }

  syncScroll(entryCount) {
    const content = this.scroll.content_size?.() ?? { height: 0 };
    const viewport = this.scroll.viewport_size?.() ?? { height: 0 };
    const offsetY = this.scroll.offset?.()?.y ?? 0;
    const maxScroll = Math.max(0, (content.height || 0) - (viewport.height || 0));
    if (maxScroll > 0 && !this.wantScrollBottom) {
      const distFromBottom = maxScroll + offsetY;
      this.following = distFromBottom <= 36;
    }
    if (entryCount !== this.lastEntryCount) {
      this.lastEntryCount = entryCount;
      if (this.following) this.wantScrollBottom = true;
    }
    if (this.wantScrollBottom && maxScroll > 0) {
      this.scroll.set_offset({ x: 0, y: -maxScroll });
      this.wantScrollBottom = false;
    }
  }

  renderStatusPill(t, status) {
    if (status === "working") {
      return h_flex().h(20).px(7).gap(5).flex_none().items_center().rounded(5)
        .bg(t.working + "22").text_size(11).font_medium().text_color(t.working)
        .child(svg("mods/workspace-chrome/spinner.svg").size(10).text_color(t.working).spin(900))
        .child("Working");
    }
    if (status === "blocked") {
      return h_flex().h(20).px(7).gap(5).flex_none().items_center().rounded(5)
        .bg(t.blocked + "22").text_size(11).font_semibold().text_color(t.blocked)
        .child(div().size(6).rounded_full().bg(t.blocked))
        .child("Needs you");
    }
    return null;
  }

  renderEntry(t, entry, mono) {
    if (entry.kind === "user") {
      return v_flex().id(`ext-row-${entry.id}`).w_full().py(6).px(10).rounded(6).bg(t.surface).border_1().border_color(t.border)
        .child(h_flex().gap(8).items_start()
          .child(div().flex_none().font_family(mono).text_size(12.5).font_semibold().text_color(t.accent).child("❯"))
          .child(div().flex_1().min_w(0).font_family(mono).text_size(12.5).text_color(t.foreground)
            .child(TextView.markdown(`ext-md-${entry.id}`, entry.text).selectable())));
    }
    if (entry.kind === "tool") {
      const dotColor = entry.status === "error" ? t.blocked : entry.status === "running" ? t.working : t.dim;
      return v_flex().id(`ext-row-${entry.id}`).w_full().px(4).py(2).gap(2)
        .child(h_flex().gap(7).items_center().font_family(mono).text_size(12)
          .child(div().flex_none().text_color(dotColor).child("●"))
          .child(div().flex_none().font_medium().text_color(t.muted).child(entry.name))
          .when(Boolean(entry.detail), el => el.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(entry.detail))))
        .when(Boolean(entry.output), el => el.child(
          div().pl(16).pr(4).font_family(mono).text_size(11.5).text_color(entry.status === "error" ? t.blocked : t.dim)
            .whitespace_normal().child(entry.output),
        ));
    }
    if (entry.kind === "system" || entry.kind === "error") {
      return div().id(`ext-row-${entry.id}`).w_full().px(4).py(3)
        .font_family(mono).text_size(11.5)
        .text_color(entry.kind === "error" ? t.blocked : t.dim)
        .child(`─ ${entry.text}`);
    }
    // assistant
    return div().id(`ext-row-${entry.id}`).w_full().px(4).py(4)
      .font_family(mono).text_size(12.5).text_color(t.foreground)
      .child(TextView.markdown(`ext-md-${entry.id}`, entry.text).selectable());
  }

  render(cx) {
    const t = theme();
    const mono = (typeof settings === "function" ? settings()?.font : null) || "monospace";
    const ext = this.activeAgent();

    if (!ext) {
      return v_flex().id("external-preview-empty").size_full().bg(t.background).text_color(t.muted)
        .items_center().justify_center().gap(10)
        .child(div().text_size(13).child("当前没有正在预览的外部终端 Agent"))
        .child(h_flex().id("external-preview-back").h(28).px(12).items_center().rounded(7)
          .bg(t.raised).border_1().border_color(t.input).text_size(12.5).text_color(t.foreground)
          .cursor_pointer().hover(s => s.bg(t.selected))
          .on_click(() => this.exitPreview())
          .child("返回终端"));
    }

    if (!checking()) {
      this.poll(cx, ext, false);
    }

    const sync = this.syncByKey.get(ext.key) ?? null;
    const entries = sync?.transcript?.entries ?? [];
    const loading = !sync?.hasLoaded && entries.length === 0;
    const machineLabel = ext.machine ?? "This computer";
    const providerLabel = ext.provider === "codex" ? "Codex" : "Claude Code";
    const pathText = formatExternalPath(ext.cwd, ext.machine);
    const modelLabel = externalModelLabel(ext, sync);
    const statusPill = this.renderStatusPill(t, ext.status);

    this.syncScroll(entries.length);

    return v_flex().id("external-preview-root").size_full().bg(t.background).text_color(t.foreground)
      // Header bar
      .child(h_flex().id("external-preview-header").h(38).px(16).gap(8).flex_none().items_center()
        .border_b(1).border_color(t.border)
        .child(h_flex().flex_1().min_w(0).gap(6).items_center().text_size(12.5)
          .child(providerIcon(ext.provider, 14))
          .child(div().flex_none().font_medium().text_color(t.muted).child(machineLabel))
          .child(div().flex_none().text_color(t.dim).child("/"))
          .child(div().min_w(0).truncate().font_medium().text_color(t.foreground).child(ext.title || "外部终端会话"))
          .when(Boolean(pathText), el => el.child(
            div().flex_none().ml(4).px(6).h(19).flex().items_center().rounded(5)
              .bg(t.raised).text_size(11).text_color(t.dim).child(pathText),
          )))
        .child(h_flex().gap(6).flex_none().items_center()
          .child(div().px(6).h(20).flex().items_center().rounded(5).bg(t.raised).text_size(11).text_color(t.dim).child("只读"))
          .when(statusPill !== null, el => el.child(statusPill))
          .child(div().id("external-preview-refresh").size(26).flex_none().flex().items_center().justify_center().rounded(6)
            .cursor_pointer().text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
            .tooltip("刷新终端输出")
            .on_click((_e, cx) => this.poll(cx, ext, true))
            .child(svg("mods/external-preview/refresh.svg").size(13)))
          .child(div().id("external-preview-close").size(26).flex_none().flex().items_center().justify_center().rounded(6)
            .cursor_pointer().text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
            .tooltip("关闭只读预览并返回终端")
            .on_click(() => this.exitPreview())
            .child(svg("mods/workspace-chrome/x.svg").size(13)))))
      // Read-only terminal content viewport
      .child(div().relative().flex_1().min_h(0).w_full()
        .child(v_flex().id("external-preview-viewport").size_full().px(18).py(14).gap(6)
          .overflow_y_scroll().track_scroll(this.scroll)
          .when(loading, el => el.child(
            h_flex().flex_1().items_center().justify_center().gap(8).py(32).text_size(12.5).text_color(t.muted)
              .child(svg("mods/workspace-chrome/spinner.svg").size(13).text_color(t.muted).spin(900))
              .child(sync?.loadFailed ? "正在重试读取外部终端内容…" : "正在读取外部终端内容…"),
          ))
          .when(!loading && entries.length === 0, el => el.child(
            v_flex().flex_1().items_center().justify_center().py(32).gap(8)
              .child(providerIcon(ext.provider, 24))
              .child(div().text_size(13).text_color(t.muted).child("该外部终端会话暂无可展示的输出记录"))
              .child(div().text_size(12).text_color(t.dim).child("点击下方「接管到新终端」可在 Herdr 中打开实时终端并继续")),
          ))
          .when(entries.length > 0, el => el
            .child(div().pb(6).font_family(mono).text_size(11.5).text_color(t.dim)
              .child(`# ${providerLabel} · ${pathText || ext.cwd} · PID ${ext.pid}`))
            .children(entries.map(entry => this.renderEntry(t, entry, mono)))))
        .child(Scrollbar.vertical("external-preview-viewport").viewport_from_layout().absolute().top(0).bottom(0).right(2).w(8)))
      // Bottom takeover bar
      .child(h_flex().id("external-preview-takeover-bar").w_full().px(18).py(12).gap(12).flex_none()
        .items_center().justify_between().border_t(1).border_color(t.border).bg(t.surface)
        .child(v_flex().flex_1().min_w(0).gap(2)
          .child(h_flex().gap(6).items_center().text_size(12.5)
            .child(div().font_medium().text_color(t.foreground).child(`在外部终端中的 ${providerLabel}`))
            .child(div().text_color(t.dim).child(`· ${machineLabel} · PID ${ext.pid}`)))
          .child(h_flex().gap(6).items_center().text_size(11.5).text_color(t.dim)
            .child(div().truncate().child(pathText || ext.cwd || ""))
            .when(Boolean(modelLabel), el => el.child(div().flex_none().child(`· ${modelLabel}`)))))
        .child(h_flex().id("external-preview-takeover").h(32).px(14).gap(6).flex_none()
          .items_center().justify_center().rounded(8)
          .bg(t.accent).text_size(12.5).font_medium().text_color("#ffffff")
          .cursor_pointer().hover(s => s.opacity(0.9))
          .tooltip("安全停止原终端进程并在新的终端 Tab 中继续此会话")
          .on_click(() => this.openTakeover(ext))
          .child(svg("mods/external-preview/terminal.svg").size(13).text_color("#ffffff"))
          .child("接管到新终端")));
  }
}
