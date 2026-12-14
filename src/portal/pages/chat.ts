// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import type { FastifyInstance } from "fastify";
import { portalAuthedPageHtml } from "./layout.js";
import { icon } from "./design-system.js";
import { CSP_NONCE } from "../csp-nonce.js";
import { escapeHtml } from "./escape.js";
import { NOTICES } from "../../common/legal-notices.js";
import { SERVED_BROWSER_LIB } from "./served.js";
import { QUOTE_SELECTION_BROWSER_LIB, QUOTE_SELECTION_CSS, quoteSelectionScript } from "./quote-selection.js";
import { CHAT_FAILURES_BROWSER_LIB } from "../../common/chat-failures.js"; import { verifyForWelcomeBrowserLib } from "./chat-verify.js";
import { capacityFallbackBrowserLib } from "../../common/capacity-fallback.js";
import { WEB_TOGGLE_CSS, WEB_TOGGLE_SCRIPT } from "./web-toggle.js";
import { IMAGE_ATTACH_CSS, IMAGE_ATTACH_JS } from "./image-attach.js";
import { COMMUNITY_ASK_CSS, COMMUNITY_ASK_JS } from "./community-ask.js";
import { CONV_MENU_JS } from "./conv-menu.js";
import { BG_TASKS_CSS, BG_TASKS_JS, bgTasksHtml } from "./background-tasks.js";

/** No bytes at all for this long (the server sends a heartbeat every 15 s): the request is dead. */
export const CHAT_IDLE_TIMEOUT_MS = 45_000;
/** No answer text after this long: stop "Thinking..." and offer Retry. */
export const CHAT_FIRST_REPLY_TIMEOUT_MS = 180_000;

// #16: moved verbatim from src/portal/server.ts (split from home-chat.ts to leave room for #27).
export function registerChatPage(app: FastifyInstance): void {
app.get("/portal/chat", async (_req, reply) => {
  const content = `
    <style nonce="${CSP_NONCE}">
      .shell { max-width:none !important; margin:0 !important; padding:0 !important; }
      .content-stack { padding:0 !important; margin:0 !important; }
      .chat-layout { display:flex; }
      .chat-main { flex:1; display:flex; flex-direction:column; min-width:0; }
      .chat-scroll { flex:1; overflow-y:auto; }
      .chat-msg .msg-body { color:var(--text); }
      /* ── Code blocks in chat ── */
      .chat-msg pre { position:relative; }
      .chat-msg code {
        font-family:"IBM Plex Mono",ui-monospace,SFMono-Regular,monospace;
        font-size:13px; line-height:1.5;
      }
      .chat-msg pre code { background:none; padding:0; }
      .chat-msg code:not(pre code) {
        background:var(--bg-elevated); padding:2px 6px;
        border-radius:4px; font-size:12px;
      }
      .code-copy-btn {
        position:absolute; top:6px; right:6px;
        background:color-mix(in srgb, var(--text) 8%, transparent); border:1px solid color-mix(in srgb, var(--text) 10%, transparent);
        color:var(--muted); border-radius:4px; padding:3px 8px;
        font-size:10px; cursor:pointer; transition:all var(--transition-fast);
        font-family:inherit;
      }
      .code-copy-btn:hover { background:color-mix(in srgb, var(--text) 15%, transparent); color:var(--text); }
      /* ── Typing indicator ── */
      .typing-indicator { display:flex; gap:4px; align-items:center; padding:8px 0; }
      .typing-indicator .dot {
        width:7px; height:7px; border-radius:50%; background:var(--muted);
        animation:typingBounce 1.4s ease-in-out infinite;
      }
      .typing-indicator .dot:nth-child(2) { animation-delay:0.2s; }
      .typing-indicator .dot:nth-child(3) { animation-delay:0.4s; }
      @keyframes typingBounce {
        0%,60%,100% { transform:translateY(0); opacity:0.4; }
        30% { transform:translateY(-6px); opacity:1; }
      }
      .chat-input-area { flex:none; }
      /* ── Compute picker (where the chat runs), like the model picker in Claude or Cursor ── */
      .model-picker-wrap { position:relative; min-width:0; }
      .model-trigger { max-width:100%; }
      .model-trigger #modelLabel { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .model-trigger .chev { transition:transform 0.15s; flex:none; }
      .model-trigger.open .chev { transform:rotate(180deg); }
      .model-dropdown {
        position:absolute; bottom:calc(100% + 8px); left:-6px; width:min(380px, 86vw);
        background:var(--bg-surface); border:1px solid var(--border-strong);
        border-radius:var(--radius-md); box-shadow:var(--shadow-up);
        z-index:100; padding:6px; display:flex; flex-direction:column;
      }
      .model-dropdown input { min-height:30px; padding:6px 10px; font-size:12.5px; margin-bottom:4px; }
      .model-options { max-height:340px; overflow-y:auto; }
      .model-dropdown .section-label {
        padding:8px 10px 4px; font-size:11px; color:var(--muted); font-weight:600;
        text-transform:uppercase; letter-spacing:0.06em;
      }
      .model-option {
        display:flex; align-items:center; gap:8px; width:100%; min-height:0;
        padding:7px 10px; border:none; background:none; justify-content:flex-start;
        color:var(--text); cursor:pointer; border-radius:var(--radius-sm);
        text-align:left; font-size:13px; font-weight:400; white-space:normal;
      }
      .model-option:hover, .model-option.kb { background:var(--bg-elevated); }
      .model-option .opt-text { display:flex; flex-direction:column; gap:1px; min-width:0; flex:1; }
      .model-option .opt-name { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .model-option .opt-meta { font-size:11.5px; color:var(--muted); }
      .model-option .opt-check { flex:none; width:14px; color:var(--brand); visibility:hidden; }
      .model-option[aria-selected="true"] .opt-check { visibility:visible; }
      .model-empty { padding:12px 10px; font-size:12px; color:var(--muted); text-align:center; }
      .msg-meta { font-variant-numeric:tabular-nums; }
      .reply-footer { margin-top:6px; }
      .reply-usage { overflow-wrap:anywhere; }
      .msg-error { color:var(--danger); }
      .msg-failure { margin-top:4px; font-size:13.5px; }
      .msg-failure .msg-failure-line { color:var(--danger); font-weight:600; }
      .msg-failure .msg-failure-detail { margin-top:2px; font-size:12px; color:var(--muted); }
      .msg-failure .msg-failure-actions { margin-top:8px; display:flex; gap:8px; flex-wrap:wrap; }
      .msg-failure .msg-failure-actions a, .msg-failure .msg-failure-actions button {
        font:inherit; font-size:12.5px; padding:5px 12px; border-radius:var(--radius-sm); cursor:pointer;
        border:1px solid var(--card-border); background:var(--bg-surface); color:var(--text); text-decoration:none;
      }
      .msg-cut-short { margin-top:6px; font-size:12px; color:var(--muted); display:flex; align-items:center; gap:6px; }
      .msg-cut-short button { background:none; border:none; padding:0; color:var(--muted); text-decoration:underline; cursor:pointer; font:inherit; }
      .msg-failure .msg-failure-actions .primary { background:var(--brand); border-color:var(--brand); color:var(--on-accent); font-weight:600; }
      .spinner { width:14px; height:14px; border:2px solid var(--muted); border-top-color:var(--brand); border-radius:50%; animation:spin 0.8s linear infinite; display:inline-block; }
      @keyframes spin { to { transform:rotate(360deg); } }
      /* Empty thread and the streaming status line */
      .chat-empty { padding:18vh 0 40px; text-align:center; }
      .chat-empty-icon { display:inline-flex; width:52px; height:52px; border-radius:50%; background:var(--bg-surface); border:1px solid color-mix(in srgb, var(--text) 10%, transparent); align-items:center; justify-content:center; color:var(--brand-2); margin-bottom:14px; }
      .chat-empty .chat-empty-title { margin:0 0 6px; font-size:22px; color:var(--text); }
${WEB_TOGGLE_CSS}${QUOTE_SELECTION_CSS}${IMAGE_ATTACH_CSS}${BG_TASKS_CSS}${COMMUNITY_ASK_CSS}      .stream-indicator { width:100%; max-width:780px; margin:0 auto; display:flex; align-items:center; gap:8px; padding:4px 24px; color:var(--brand-2); font-size:13px; }
    </style>
    <div class="chat-layout floating-view">
      <!-- Conversations (New chat, Search, recent chats) live in the shell's sidebar. -->
      <div class="chat-main">
        <div class="chat-scroll floating-scroll" id="chatScroll">
          <div class="chat-thread thread" id="chatMessages">
            <div class="chat-empty">
              <div class="chat-empty-icon">${icon("chat", 20)}</div>
              <h2 class="chat-empty-title">What can I help with?</h2>
            </div>
          </div>
        </div>
        <div id="streamingIndicator" class="hidden stream-indicator">
          <div class="typing-indicator"><div class="dot"></div><div class="dot"></div><div class="dot"></div></div>
          <span id="streamStatus">Thinking...</span>
          <span id="streamTokens" class="u-ml-auto"></span>
        </div>
        <div class="chat-input-area composer">
          <div class="chat-input-wrap composer-inner">
            ${bgTasksHtml("chat")}
            <div class="img-tray" id="chatImgs" aria-label="Images"></div><div class="img-note" id="chatImgNote" role="status"></div>
            <div class="chat-input-row composer-pill" id="chatInputRow">
              <button type="button" class="img-attach pill-plus" id="chatAttach" aria-label="Attach images" title="Attach images (or paste or drop them)">${icon("plus", 18)}</button><input type="file" id="chatFile" accept="image/png,image/jpeg,image/webp" multiple hidden>
              <textarea id="chatInput" rows="1" placeholder="Message EdgeCoder…" aria-label="Message"></textarea>
              <button type="button" class="chat-send-btn pill-send" id="sendBtn" aria-label="Send" title="Send (Enter)">${icon("arrowUp", 18)}</button>
            </div>
            <div class="chat-input-tools composer-chips">
                <div class="model-picker-wrap" id="modelPickerWrap">
                  <button type="button" class="model-trigger quiet-chip" id="modelTrigger" aria-haspopup="listbox" aria-expanded="false" aria-controls="modelDropdown" title="Where this chat runs">
                    ${icon("cpu", 14)}<span id="modelLabel">Auto</span>
                    <svg class="chev" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>
                  </button>
                  <div class="model-dropdown hidden" id="modelDropdown">
                    <input id="computeSearch" type="search" placeholder="Search models" aria-label="Search compute" autocomplete="off" />
                    <div class="model-options" id="modelOptions" role="listbox" aria-label="Compute"></div>
                  </div>
                </div>
                <div class="web-wrap" id="webWrap">
                  <button type="button" class="web-toggle hidden" id="webToggle" aria-haspopup="menu" aria-expanded="false" aria-controls="webMenu" title="Web: Auto">
                    ${icon("globe", 14)}<span id="webLabel">Web: Auto</span><span class="web-note" id="webNote"></span>
                  </button>
                  <div class="web-menu hidden" id="webMenu" role="menu" aria-label="Web search">
                    <button type="button" role="menuitemradio" aria-checked="true" data-web-mode="auto"><span class="wm-title">Auto</span><span class="wm-desc">Searches when a question needs fresh information.</span></button>
                    <button type="button" role="menuitemradio" aria-checked="false" data-web-mode="off"><span class="wm-title">Off for this chat</span><span class="wm-desc">Answers from the model alone.</span></button>
                  </div>
                </div>
            </div>
            <div class="composer-hint" id="aiNotice">${escapeHtml(NOTICES.aiOutput)}</div>
          </div>
        </div>
      </div>
    </div>
  `;
  const script = `
    var activeConvId = null;
    var conversations = [];
    // Sidebar shows archived chats instead of the main list while this is on.
    var showArchived = false;
    var abortController = null;
    var isStreaming = false;
    ${BG_TASKS_JS}
    // A web call can't stop alone: its stop stops the reply (what arrived so far stays).
    var chatTasks = bgTasks({ prefix: "chat", onStop: function() { if (abortController) abortController.abort(); return Promise.resolve(); } });
    var selectedModel = null;      // default path only: a model on the coordinator (no compute)
    var selectedCompute = null;    // { target, model, computeClass?, reservationId?, label } or null for the default path
    var modelPickerOpen = false;
    var portalModels = { local: [], swarm: [] };
    var computeOptions = [];
    var COMPUTE_KEY = "edgecoder.chat.compute.";
    var WEB_KEY = "edgecoder.chat.web.";
    var webMode = "auto";         // this chat's web: "auto" (the default) or "off" (kept per chat in this browser)
    var webState = null;          // /portal/api/web/status for the chat's compute
    var CHAT_IDLE_TIMEOUT_MS = ${CHAT_IDLE_TIMEOUT_MS};
    var CHAT_FIRST_REPLY_TIMEOUT_MS = ${CHAT_FIRST_REPLY_TIMEOUT_MS};
    // Reading pace: a streaming reply doesn't drag the view past where you are (pages/sleek.ts).
    var chatFollow = streamScroller(document.getElementById("chatScroll"), document.querySelector(".chat-input-wrap"));

    // failureKind, FAILURE_LINE, BUY_CSATS_URL: the desktop app's wording (src/common/chat-failures.ts).
    ${CHAT_FAILURES_BROWSER_LIB} ${verifyForWelcomeBrowserLib() /* out of cSats while unverified: verify + Resend (chat-verify.ts) */}
    // No capacity for the chosen network model: "Try with <the default cloud model>" for that reply (src/common/capacity-fallback.ts).
    ${capacityFallbackBrowserLib()}

    /** Plain words for the server's error codes and the browser's network errors. */
    function chatErrorText(message) {
      var m = String(message || "");
      if (m === "all_coordinators_failed") return "EdgeCoder's model didn't answer. Try again in a moment.";
      if (m === "no_coordinators_available") return "Couldn't reach the EdgeCoder network. Try again in a moment.";
      if (m === "stream_interrupted") return "The reply was cut off.";
      if (m === "portal_database_not_configured") return "Chat is unavailable right now.";
      // Safari "Load failed", Chrome "Failed to fetch", Firefox "NetworkError ...": the connection dropped.
      if (/^(Load failed|Failed to fetch|NetworkError|network error|The network connection was lost)/i.test(m)) return "The connection to EdgeCoder dropped before the reply arrived.";
      return m || "Something went wrong.";
    }

    /** The out-of-cSats detail in our words (the coordinator's sentence is not shown): what the chat sets aside. */
    function csatsDetail(message) {
      var m = /up to ([0-9][0-9.,]*) cSats/i.exec(String(message || ""));
      return m ? "This chat sets aside up to " + m[1] + " cSats; unused cSats come back." : "";
    }

    /** "Signed in as you@example.com · 0 cSats", from the account menu the app shell fills in. */
    function signedInLine() {
      var emailEl = document.getElementById("accountMenuEmail");
      var email = emailEl ? String(emailEl.textContent || "").trim() : "";
      if (!email) return "";
      var balEl = document.getElementById("topTickerCredits");
      var bal = balEl ? String(balEl.textContent || "").trim() : "";
      return "Signed in as " + email + (/cSats$/.test(bal) ? " \u00B7 " + bal : "");
    }

    /**
     * A reply whose text stops mid-sentence (no closing punctuation, or an unclosed code block).
     * Only then does an answer that ended without the server's terminator get a note.
     */
    function looksTruncated(text) {
      var t = String(text || "").replace(/\\s+$/, "");
      if (!t) return false;
      var fences = t.split("\u0060\u0060\u0060").length - 1;
      if (fences % 2 === 1) return true;
      return !/[.!?:;)\\]}"'\u0060*_>|\u2026\u3002\uFF01\uFF1F]$/.test(t);
    }

    /** The subtle grey note under a reply that may be incomplete: "Reply may be cut short · Retry". */
    function showCutShort(bubble, retryText) {
      if (bubble.querySelector(".msg-cut-short")) return;
      var note = document.createElement("div");
      note.className = "msg-cut-short";
      var label = document.createElement("span");
      label.textContent = "Reply may be cut short";
      note.appendChild(label);
      if (retryText) {
        var dot = document.createElement("span");
        dot.textContent = "\u00B7";
        note.appendChild(dot);
        var retry = document.createElement("button");
        retry.type = "button";
        retry.textContent = "Retry";
        retry.addEventListener("click", function() {
          if (isStreaming) return;
          bubble.remove();
          sendMessage(retryText);
        });
        note.appendChild(retry);
      }
      bubble.appendChild(note);
    }

    /** One compact failure under a reply: the shared line, the detail, and Buy cSats or Retry. */
    function showChatFailure(bubble, message, opts) {
      opts = opts || {};
      var kind = opts.code === "out_of_csats" || opts.httpStatus === 402 ? "csats" : failureKind(message); var verifyEmail = kind === "csats" && VERIFY_FOR_WELCOME ? unverifiedEmail() : "";
      var box = document.createElement("div");
      box.className = "msg-failure";
      var line = document.createElement("div");
      line.className = "msg-failure-line";
      var detailText = verifyEmail ? "" : kind === "csats" ? csatsDetail(message) : chatErrorText(message);
      line.textContent = verifyEmail ? VERIFY_FOR_WELCOME : kind === "other" ? detailText : FAILURE_LINE[kind];
      box.appendChild(line);
      if (kind !== "other" && detailText) {
        var detail = document.createElement("div");
        detail.className = "msg-failure-detail";
        detail.textContent = detailText;
        box.appendChild(detail);
      }
      // Which account is short: cSats belong to one account, and the same person may have several.
      if (kind === "csats" || kind === "budget") {
        var who = signedInLine();
        if (who) {
          var acct = document.createElement("div");
          acct.className = "msg-failure-detail";
          acct.textContent = who;
          box.appendChild(acct);
        }
      }
      var actions = document.createElement("div");
      actions.className = "msg-failure-actions";
      if (verifyEmail) actions.appendChild(verifyResendButton(verifyEmail)); else if (kind === "csats" || kind === "budget") {
        var buy = document.createElement("a");
        buy.className = "primary";
        buy.href = BUY_CSATS_URL;
        buy.textContent = "Buy cSats";
        actions.appendChild(buy);
      }
      var fbFrom = opts.compute || selectedCompute;
      if (opts.retryText && CAPACITY_FALLBACK_MODEL && (opts.code === "no_capacity" || isNoCapacity(message) || isHostGlitch(message)) && fbFrom && fbFrom.target === "network" && fbFrom.model && fbFrom.model !== CAPACITY_FALLBACK_MODEL) {
        var tryFb = document.createElement("button");
        tryFb.type = "button";
        tryFb.className = "primary";
        tryFb.textContent = "Try with " + CAPACITY_FALLBACK_MODEL;
        tryFb.addEventListener("click", function() {
          if (isStreaming) return;
          bubble.remove();
          sendMessage(opts.retryText, { target: "network", model: CAPACITY_FALLBACK_MODEL, computeClass: "any", label: CAPACITY_FALLBACK_MODEL });
        });
        actions.appendChild(tryFb);
      }
      if (opts.retryText) {
        var retry = document.createElement("button");
        retry.type = "button";
        retry.textContent = "Retry";
        retry.addEventListener("click", function() {
          if (isStreaming) return;
          bubble.remove();
          sendMessage(opts.retryText);
        });
        actions.appendChild(retry);
      }
      if (actions.childNodes.length) box.appendChild(actions);
      bubble.appendChild(box);
    }

    // escapeHtml comes from the app shell (pages/escape.ts).
    function renderMarkdown(text) {
      // escapeHtml first: every tag below is ours. It turns each backtick into &#96;.
      var html = escapeHtml(text);
      var kept = [];
      function keep(h) { kept.push(h); return "\\u0001" + (kept.length - 1) + "\\u0001"; }
      // Code blocks (triple backtick, optional language line) with a copy button; kept out of the rest.
      html = html.replace(/&#96;&#96;&#96;([A-Za-z0-9_+.#-]*)[ \\t]*\\n?([\\s\\S]*?)&#96;&#96;&#96;/g, function(m, lang, code) {
        var id = "codeblock-" + Math.random().toString(36).substring(2, 8);
        return keep("<pre id=\\"" + id + "\\"><button class=\\"code-copy-btn\\" data-copy-block=\\"" + id + "\\">Copy</button><code" + (lang ? " data-lang=\\"" + lang + "\\"" : "") + ">" + code.replace(/\\n$/, "") + "</code></pre>");
      });
      // Inline code
      html = html.replace(/&#96;([^\\n]+?)&#96;/g, function(m, code) { return keep("<code>" + code + "</code>"); });
      // Links ([text](http(s)://...) only: sources under web answers), bold and italic, one line at a time.
      function inline(line) {
        return line
          .replace(/\\[([^\\]\\n]+)\\]\\((https?:\\/\\/[^\\s)]+)\\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
          .replace(/\\*\\*(.+?)\\*\\*/g, "<strong>$1</strong>")
          .replace(/\\*(.+?)\\*/g, "<em>$1</em>");
      }
      // Lists: consecutive "- " / "* " lines, or "1. " lines, become one list; other lines join with <br>.
      var lines = html.split("\\n"), parts = [], list = null;
      for (var li = 0; li < lines.length; li++) {
        var bullet = /^\\s*[-*+] +(.*)$/.exec(lines[li]), num = /^\\s*(\\d{1,9})[.)] +(.*)$/.exec(lines[li]);
        var kind = bullet ? "ul" : num ? "ol" : null;
        if (kind !== list && list) parts.push({ html: "</" + list + ">", block: true });
        if (kind && kind !== list) parts.push({ html: kind === "ol" && num[1] !== "1" ? "<ol start=\\"" + Number(num[1]) + "\\">" : "<" + kind + ">", block: true });
        list = kind;
        parts.push(kind ? { html: "<li>" + inline(bullet ? bullet[1] : num[2]) + "</li>", block: true } : { html: inline(lines[li]), block: false });
      }
      if (list) parts.push({ html: "</" + list + ">", block: true });
      // A blank line next to a list is the list's own spacing, not an extra break.
      parts = parts.filter(function(p, k) { return p.block || p.html !== "" || !((parts[k - 1] && parts[k - 1].block) || (parts[k + 1] && parts[k + 1].block)); });
      html = parts.map(function(p, k) { return (k > 0 && !p.block && !parts[k - 1].block ? "<br>" : "") + p.html; }).join("");
      return html.replace(/\\u0001(\\d+)\\u0001/g, function(m, n) { return kept[Number(n)]; });
    }

    // Copy buttons inside rendered messages (no inline handlers: the CSP blocks them).
    document.addEventListener("click", function(e) {
      var btn = e.target && e.target.closest ? e.target.closest("[data-copy-block]") : null;
      if (btn) copyCodeBlock(btn.getAttribute("data-copy-block"));
      var replyBtn = e.target && e.target.closest ? e.target.closest("[data-copy-reply]") : null;
      if (replyBtn) copyReply(replyBtn);
    });
    // The reply footer, as the desktop app shows it (src/common/served.ts servedLine): model, where it
    // ran (machine class and hardware, your machine, the network or EdgeCoder's model), tokens read and
    // written with their times, and the cost ("free" on your own machines), plus Copy.
    function replyFooterLine(usage, computeText) {
      if (!usage) return "";
      var line = servedLine(usage.calls);
      if (line) return line;
      var cSats = Number(usage.cSats) || 0;
      return [usage.where || computeText || "", cSats > 0 ? formatCSats(cSats) : ""].filter(Boolean).join(" \u00B7 ");
    }
    function appendReplyFooter(bubble, text, usage, computeText) {
      bubble._replyText = text;
      var footer = document.createElement("div");
      footer.className = "msg-meta reply-footer msg-actions";
      footer.setAttribute("data-testid", "reply-footer");
      var copy = document.createElement("button");
      copy.type = "button";
      copy.className = "reply-copy icon-btn";
      copy.setAttribute("data-copy-reply", "");
      copy.title = "Copy reply";
      copy.setAttribute("aria-label", "Copy reply");
      copy.innerHTML = SLEEK_ICONS.copy;
      footer.appendChild(copy);
      var line = replyFooterLine(usage, computeText);
      if (line) {
        var span = document.createElement("span");
        span.className = "reply-usage";
        span.textContent = line;
        span.title = usage && usage.calls && usage.calls.length ? "Where this reply ran:\\n" + servedBreakdown(usage.calls) : "What this reply cost";
        footer.appendChild(span);
      }
      bubble.appendChild(footer);
    }
    function copyReply(btn) {
      var bubble = btn.closest(".chat-msg");
      if (!bubble) return;
      var body = bubble.querySelector(".msg-body");
      var text = typeof bubble._replyText === "string" ? bubble._replyText : (body ? body.innerText : "");
      if (!navigator.clipboard) return;
      navigator.clipboard.writeText(text).then(function() {
        btn.innerHTML = SLEEK_ICONS.check;
        btn.setAttribute("aria-label", "Copied");
        setTimeout(function() { btn.innerHTML = SLEEK_ICONS.copy; btn.setAttribute("aria-label", "Copy reply"); }, 1500);
      }, function() {});
    }
    function copyCodeBlock(id) {
      var el = document.getElementById(id);
      if (!el) return;
      var code = el.querySelector("code");
      if (!code) return;
      navigator.clipboard.writeText(code.textContent).then(function() {
        var btn = el.querySelector(".code-copy-btn");
        if (btn) { btn.textContent = "Copied!"; setTimeout(function() { btn.textContent = "Copy"; }, 2000); }
      });
    }

    function formatMsgTime(ts) {
      if (!ts) return "";
      var d = new Date(ts);
      var h = d.getHours(); var m = d.getMinutes();
      var ampm = h >= 12 ? "PM" : "AM";
      h = h % 12 || 12;
      return h + ":" + (m < 10 ? "0" : "") + m + " " + ampm;
    }

    function renderConversations() {
      var list = document.getElementById("convList");
      var search = document.getElementById("convSearch").value.toLowerCase();
      var filtered = conversations.filter(function(c) {
        return !search || (c.title || "").toLowerCase().indexOf(search) !== -1;
      });
      // The shell's sidebar holds the list, grouped by date like the desktop app.
      var empty = search ? "No matching chats" : showArchived ? "No archived chats" : "No chats yet";
      var toggle = '<button type="button" class="conv-archive-toggle" id="convArchiveToggle">' + (showArchived ? "&larr; Back to chats" : "Archived chats") + "</button>";
      var rows = sidebarConversationsHtml(filtered, activeConvId, { emptyText: empty });
      list.innerHTML = showArchived ? toggle + rows : rows + toggle;
    }

    function renderMessages(messages) {
      var container = document.getElementById("chatMessages");
      var scrollParent = container.parentElement;
      if (!messages || messages.length === 0) {
        container.innerHTML = '<div class="chat-empty"><div class="chat-empty-icon">${icon("chat", 20)}</div><h2 class="chat-empty-title">What can I help with?</h2></div>';
        return;
      }
      var html = "";
      for (var i = 0; i < messages.length; i++) {
        var m = messages[i];
        var role = m.role === "user" ? "user" : "assistant";
        var label = m.role === "user" ? "You" : "EdgeCoder";
        var timeStr = m.createdAt || m.timestamp ? formatMsgTime(m.createdAt || m.timestamp) : "";
        // A web reply's sources are kept after its text ("**Sources**" list): shown only on request.
        var shown = m.role === "user" ? m.content || "" : splitStoredSources(m.content || "").text;
        html += "<div class=\\"chat-msg sleek-msg " + role + "\\"><div class=\\"msg-header\\"><div class=\\"msg-role\\">" + label + "</div>" + (timeStr ? "<div class=\\"msg-time\\">" + timeStr + "</div>" : "") + "</div><div class=\\"msg-body\\" data-quotable>" + renderMarkdown(shown) + "</div></div>";
      }
      container.innerHTML = html;
      // Each saved reply: Copy, and its footer (saved usage; older replies show cost only).
      var bubbles = container.querySelectorAll(".chat-msg");
      for (var bi = 0; bi < bubbles.length && bi < messages.length; bi++) {
        if (messages[bi].role === "user") continue;
        var saved = messages[bi];
        var split = splitStoredSources(saved.content || "");
        appendReplyFooter(bubbles[bi], split.text, saved.usageMeta && Array.isArray(saved.usageMeta.calls) ? saved.usageMeta : Number(saved.creditsSpent) > 0 ? { cSats: Number(saved.creditsSpent), calls: [] } : null);
        if (split.sources.length) {
          var asked = "";
          for (var ui = bi - 1; ui >= 0; ui--) if (messages[ui].role === "user") { asked = messages[ui].content || ""; break; }
          var srcBox = webSourcesBox(split.sources, "", asksForSources(asked));
          if (srcBox) bubbles[bi].appendChild(srcBox);
        }
      }
      chatFollow.toBottom();
    }

    async function loadConversations() {
      try {
        var res = await api("/portal/api/conversations" + (showArchived ? "?archived=1" : ""));
        // Code chats synced from a Mac belong to its Code view, as in the desktop's Chat list.
        conversations = (res.conversations || res || []).filter(function(c) { return c.source !== "editor"; });
        renderConversations();
      } catch (err) {
        showToast("Could not load conversations: " + String(err.message || err), true);
      }
    }

    async function loadMessages(convId) {
      try {
        var res = await api("/portal/api/conversations/" + convId + "/messages");
        var msgs = res.messages || res || [];
        renderMessages(msgs);
      } catch (err) {
        showToast("Could not load messages: " + String(err.message || err), true);
      }
    }

    async function selectConversation(convId) {
      activeConvId = convId;
      renderConversations();
      var conv = conversations.find(function(c) { return c.conversationId === convId; });
      setPageTitle((conv && conv.title) || "New chat", "");
      restoreCompute(convId);
      restoreWeb(convId);
      refreshWebStatus();
      await loadMessages(convId);
    }

    async function createNewChat() {
      try {
        var res = await api("/portal/api/conversations", { method: "POST", body: JSON.stringify({ title: "New chat" }) });
        await loadConversations();
        var newId = res.conversationId || (res.conversation && res.conversation.conversationId);
        if (newId) {
          await selectConversation(newId);
        }
      } catch (err) {
        showToast("Could not create conversation: " + String(err.message || err), true);
      }
    }

    async function deleteConversation(convId) {
      if (!confirm("Delete this conversation? This cannot be undone.")) return;
      try {
        await api("/portal/api/conversations/" + convId, { method: "DELETE" });
        await dropFromList(convId);
      } catch (err) {
        showToast("Could not delete conversation: " + String(err.message || err), true);
      }
    }

    async function sendMessage(retryText, computeOverride) {
      // retryText: the page's Retry (the same message again, its bubble is already shown).
      // computeOverride: this reply only on that compute ("Try with <fallback>"); the chat keeps its own.
      var isRetry = typeof retryText === "string";
      var input = document.getElementById("chatInput");
      var text = isRetry ? retryText : input.value.trim();
      // No chat model on the network reads images: they are shown, never sent, and the composer says so.
      var sentImgs = isRetry ? [] : chatImgs.items();
      if (!text && sentImgs.length && !isStreaming) { showToast(CHAT_NO_IMAGES + " Add a message to send.", true); return; }
      if (!text || isStreaming) return;
      if (!isRetry) {
        input.value = "";
        input.style.height = "auto";
      }

      // If no active conversation, create one first
      if (!activeConvId) {
        try {
          var res = await api("/portal/api/conversations", { method: "POST", body: JSON.stringify({ title: "New chat" }) });
          var newId = res.conversationId || (res.conversation && res.conversation.conversationId);
          if (newId) {
            activeConvId = newId;
            saveCompute();
            saveWeb();
            await loadConversations();
            renderConversations();
          }
        } catch (err) {
          showToast("Could not create conversation: " + String(err.message || err), true);
          return;
        }
      }

      // Append user message immediately
      var chatMessages = document.getElementById("chatMessages");
      var scrollParent = chatMessages.parentElement;
      var emptyMsg = chatMessages.querySelector(".muted");
      if (emptyMsg) emptyMsg.remove();
      if (!isRetry) {
        var userBubble = document.createElement("div");
        userBubble.className = "chat-msg sleek-msg user";
        var nowTime = formatMsgTime(Date.now());
        userBubble.innerHTML = "<div class=\\"msg-header\\"><div class=\\"msg-role\\">You</div><div class=\\"msg-time\\">" + nowTime + "</div></div><div class=\\"msg-body\\" data-quotable>" + renderMarkdown(text) + "</div>";
        chatMessages.appendChild(userBubble);
        if (sentImgs.length) { imageAttachShow(userBubble, sentImgs, "Not sent: " + CHAT_NO_IMAGES.toLowerCase()); chatImgs.clear(); }
      }
      chatFollow.toBottom();

      // Start streaming
      isStreaming = true;
      var indicator = document.getElementById("streamingIndicator");
      indicator.classList.remove("hidden");
      document.getElementById("streamStatus").textContent = "Thinking...";
      document.getElementById("streamTokens").textContent = "";
      var startTime = Date.now();
      var tokenCount = 0;

      // Create assistant message block
      var assistantBubble = document.createElement("div");
      assistantBubble.className = "chat-msg sleek-msg assistant";
      assistantBubble.innerHTML = "<div class=\\"msg-header\\"><div class=\\"msg-role\\">EdgeCoder</div><div class=\\"msg-time\\">" + formatMsgTime(Date.now()) + "</div></div><div class=\\"msg-body\\" data-quotable></div>";
      chatMessages.appendChild(assistantBubble);
      var assistantBody = assistantBubble.querySelector(".msg-body");
      // Bring the start of the reply into view once; follow it only while its first line stays on screen.
      chatFollow.start(assistantBubble);

      var fullContent = "";
      var doneUsage = null;
      var doneCompute = "";
      var doneWeb = null;          // web tool: numbered sources and "2 searches · 1 page · 1.2 cSats"
      var webOff = null;           // the web wasn't offered for this reply (no cSats): noted once per chat
      var ac = new AbortController();
      abortController = ac;
      chatTasks.set([]);
      // Never an endless "Thinking...": no bytes for CHAT_IDLE_TIMEOUT_MS (heartbeats count), or no
      // answer text after CHAT_FIRST_REPLY_TIMEOUT_MS, stops the request and offers Retry.
      var timedOut = null;
      var idleTimer = null;
      var thinkingStatus = "Thinking...";
      function armIdle() {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(function() { timedOut = "idle"; ac.abort(); }, CHAT_IDLE_TIMEOUT_MS);
      }
      var firstReplyTimer = setTimeout(function() { if (!fullContent) { timedOut = "slow"; ac.abort(); } }, CHAT_FIRST_REPLY_TIMEOUT_MS);
      var elapsedTimer = setInterval(function() {
        if (fullContent) return;
        var s = Math.round((Date.now() - startTime) / 1000);
        document.getElementById("streamStatus").textContent = s >= 10 ? thinkingStatus + " " + s + "s" : thinkingStatus;
      }, 1000);
      var failed = false;
      var gotDone = false;
      var computeUsed = computeOverride || selectedCompute;
      // The red failure is only for no answer at all. Once answer text has arrived, the stream
      // ending (a dropped connection, a timeout, an error event after the text) finishes the reply,
      // with a grey "Reply may be cut short" only when the text stops mid-sentence.
      function fail(message, opts) {
        failed = true;
        if (fullContent) {
          if (looksTruncated(fullContent)) showCutShort(assistantBubble, text);
          return;
        }
        opts = opts || {};
        opts.retryText = text;
        opts.compute = computeUsed;
        showChatFailure(assistantBubble, message, opts);
      }
      armIdle();

      try {
        var chatBody = { conversationId: activeConvId, message: text };
        if (isRetry) chatBody.resend = true;
        computeUsed = computeOverride || selectedCompute;
        if (computeUsed) chatBody.compute = { target: computeUsed.target, model: computeUsed.model, computeClass: computeUsed.computeClass, reservationId: computeUsed.reservationId };
        else if (selectedModel) chatBody.model = selectedModel;
        // Auto (nothing picked): your own machines first (free), then the network's best fit.
        else chatBody.compute = { target: "auto" };
        // Web: Auto offers the web tools and the model decides; not when they can't be used (no cSats, a model without tools).
        var webAsked = webMode === "auto";
        if (webWanted()) chatBody.web = true;
        var response = await fetch("/portal/api/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(chatBody),
          signal: ac.signal,
          credentials: "same-origin"
        });
        armIdle();

        if (!response.ok) {
          var errBody = await response.text();
          var errMsg = errBody;
          var errCode;
          try { var ej = JSON.parse(errBody); errMsg = ej.error || errBody; errCode = ej.code; } catch (e) {}
          fail(errMsg || ("Chat request failed: " + response.status), { code: errCode, httpStatus: response.status });
        } else {
          var reader = response.body.getReader();
          var decoder = new TextDecoder();
          var buffer = "";

          while (true) {
            var result = await reader.read();
            if (result.done) break;
            armIdle();
            buffer += decoder.decode(result.value, { stream: true });

            var lines = buffer.split("\\n");
            buffer = lines.pop() || "";

            for (var li = 0; li < lines.length; li++) {
              var line = lines[li].trim();
              if (!line.startsWith("data: ")) continue; // ": keepalive" heartbeats and blank lines
              var payload = line.substring(6);
              if (payload === "[DONE]") continue;
              try {
                var parsed = JSON.parse(payload);
                if (parsed.status) {
                  // "Searching the web…", "Reading example.com…" may come between parts of an answer too.
                  thinkingStatus = parsed.status;
                  document.getElementById("streamStatus").textContent = thinkingStatus;
                }
                if (parsed.warning) {
                  var warnBanner = document.createElement("div");
                  warnBanner.style.cssText = "padding:8px 16px;font-size:12px;color:var(--yellow);background:color-mix(in srgb, var(--yellow) 8%, transparent);border:1px solid color-mix(in srgb, var(--yellow) 20%, transparent);border-radius:6px;margin-bottom:8px;";
                  warnBanner.textContent = parsed.warning;
                  assistantBubble.insertBefore(warnBanner, assistantBody);
                }
                if (parsed.webOff) { webOff = parsed.webOff; refreshWebStatus(); }
                // The reply's background tasks (its web calls), whole each time: the link above the composer.
                if (Array.isArray(parsed.tasks)) chatTasks.set(parsed.tasks, parsed.now);
                if (parsed.error) fail(parsed.error, { code: parsed.code, httpStatus: parsed.httpStatus });
                if (parsed.done) {
                  gotDone = true;
                  doneUsage = parsed.usage || (typeof parsed.cSatsSpent === "number" ? { cSats: parsed.cSatsSpent, calls: [] } : null);
                  doneCompute = parsed.compute || "";
                  doneWeb = parsed.web || null;
                  if (typeof parsed.cSatsSpent === "number" && parsed.cSatsSpent > 0) loadTopTicker();
                  if (parsed.web) refreshWebStatus();
                }
                // A model call broke off after some text and is tried again: that text goes (src/common/stream-retract.ts).
                if (typeof parsed.retract === "number" && parsed.retract > 0) {
                  fullContent = fullContent.slice(0, Math.max(0, fullContent.length - parsed.retract));
                  assistantBody.innerHTML = fullContent ? renderMarkdown(fullContent) : "";
                }
                if (parsed.content) {
                  fullContent += parsed.content;
                  tokenCount++;
                  assistantBody.innerHTML = renderMarkdown(fullContent);
                  chatFollow.tick();
                  var elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
                  document.getElementById("streamStatus").textContent = "Streaming...";
                  document.getElementById("streamTokens").textContent = tokenCount + " chunks, " + elapsed + "s";
                }
              } catch (parseErr) {
                // skip unparseable lines
              }
            }
          }
          if (!failed && !fullContent && !gotDone) fail("No reply came back.");
          else if (!failed && !fullContent) fail("The model returned an empty reply.");
          // Text, then the stream closed without the terminator: finished (noted only if it stops mid-sentence).
          else if (!failed && !gotDone && looksTruncated(fullContent)) showCutShort(assistantBubble, text);
          if (!failed && fullContent) appendReplyFooter(assistantBubble, fullContent, doneUsage, doneCompute);
          if (!failed && fullContent && doneWeb) renderWebSources(assistantBubble, doneWeb, asksForSources(text));
          if (!failed && fullContent && webAsked && (webOff ? webOff.reason === "needs_csats" : webState && webState.reason === "needs_csats")) noteWebOffOnce(assistantBubble, webOff && webOff.message);
        }
      } catch (err) {
        if (timedOut === "idle") fail("No response from EdgeCoder for " + Math.round(CHAT_IDLE_TIMEOUT_MS / 1000) + " seconds.");
        else if (timedOut === "slow") fail("No answer after " + Math.round(CHAT_FIRST_REPLY_TIMEOUT_MS / 60000) + " minutes. The machines may be busy or starting up.");
        else if (!err || err.name !== "AbortError") fail(String((err && err.message) || err));
      }
      clearTimeout(idleTimer);
      clearTimeout(firstReplyTimer);
      clearInterval(elapsedTimer);

      // Done streaming
      isStreaming = false;
      chatFollow.tick();
      chatFollow.end();
      abortController = null;
      chatTasks.set([]);
      indicator.classList.add("hidden");

      // Auto-rename if title is still "New chat"
      var conv = conversations.find(function(c) { return c.conversationId === activeConvId; });
      var currentTitle = (conv && conv.title) || "New chat";
      if (currentTitle === "New chat" && text.length > 0) {
        var newTitle = text.length > 40 ? text.substring(0, 40) + "..." : text;
        try {
          await api("/portal/api/conversations/" + activeConvId, {
            method: "PATCH",
            body: JSON.stringify({ title: newTitle })
          });
          setPageTitle(newTitle, "");
          await loadConversations();
        } catch (renameErr) {
          // non-critical, ignore
        }
      }
    }

    // ── Compute picker: where the chat runs (network model + class, a reservation, your machines, or the default) ──
    function formatCSats(n) {
      var v = Number(n);
      return v.toLocaleString(undefined, { maximumFractionDigits: v >= 100 ? 0 : v >= 1 ? 2 : 4 }) + " cSats";
    }

    // Web toggle and sources (pages/web-toggle.ts).
    ${WEB_TOGGLE_SCRIPT}
    function displayModelName(name) {
      if (!name) return "Auto";
      var parts = name.split(":");
      var tag = (parts[1] || "").split("-")[0];
      return tag ? parts[0] + ":" + tag : parts[0];
    }
    function currentLabel() {
      if (selectedCompute) return selectedCompute.label || selectedCompute.model;
      return selectedModel ? "EdgeCoder · " + displayModelName(selectedModel) : "Auto";
    }
    function updateModelLabel() {
      document.getElementById("modelLabel").textContent = currentLabel();
    }
    function computeKey(c) {
      return c ? [c.target, c.model, c.computeClass || "", c.reservationId || ""].join("|") : (selectedModel ? "default|" + selectedModel : "auto");
    }
    function saveCompute() {
      var v = selectedCompute ? JSON.stringify(selectedCompute) : (selectedModel ? JSON.stringify({ defaultModel: selectedModel }) : "");
      try {
        if (activeConvId) { if (v) localStorage.setItem(COMPUTE_KEY + activeConvId, v); else localStorage.removeItem(COMPUTE_KEY + activeConvId); }
        if (v) localStorage.setItem(COMPUTE_KEY + "last", v); else localStorage.removeItem(COMPUTE_KEY + "last");
      } catch (e) {}
    }
    function restoreCompute(convId) {
      var raw = null;
      try { raw = localStorage.getItem(COMPUTE_KEY + convId) || localStorage.getItem(COMPUTE_KEY + "last"); } catch (e) {}
      selectedCompute = null; selectedModel = null;
      if (raw) {
        try {
          var v = JSON.parse(raw);
          if (v && v.defaultModel) selectedModel = String(v.defaultModel);
          else if (v && v.target && v.model) selectedCompute = v;
        } catch (e) {}
      }
      updateModelLabel();
    }
    function optionHtml(key, name, meta, selected, community) {
      return '<button type="button" role="option" tabindex="-1" class="model-option" data-key="' + escapeHtml(key) + '" aria-selected="' + (selected ? "true" : "false") + '">' +
        '<svg class="opt-check" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M20 6L9 17l-5-5"/></svg>' +
        '<span class="opt-text"><span class="opt-name">' + escapeHtml(name) + (community ? '<span class="community-tag" title="Added by a host; not reviewed by EdgeCoder">Community</span>' : '') + '</span>' + (meta ? '<span class="opt-meta">' + escapeHtml(meta) + '</span>' : '') + '</span></button>';
    }
    var optionByKey = {};
    function renderModelDropdown() {
      var q = (document.getElementById("computeSearch").value || "").trim().toLowerCase();
      var match = function(t) { return !q || String(t).toLowerCase().indexOf(q) !== -1; };
      var cur = computeKey(selectedCompute);
      var groups = { reserved: [], network: [], mine: [] };
      optionByKey = {};
      for (var i = 0; i < computeOptions.length; i++) {
        var o = computeOptions[i];
        var key = computeKey(o.compute);
        optionByKey[key] = { compute: Object.assign({}, o.compute, { label: o.label }), community: o.community === true };
        if (match(o.label + " " + o.detail + (o.community ? " community" : "")) && groups[o.group]) groups[o.group].push(optionHtml(key, o.label, o.detail, key === cur, o.community === true));
      }
      var dflt = [];
      if (match("auto default edgecoder best fit")) dflt.push(optionHtml("auto", "Auto", "Network best fit (the coordinator picks model and machine); free default chat when it can't", cur === "auto"));
      optionByKey["auto"] = { compute: null, model: null };
      for (var j = 0; j < (portalModels.local || []).length; j++) {
        var m = portalModels.local[j];
        var k = "default|" + m.name;
        optionByKey[k] = { compute: null, model: m.name };
        var meta = [m.parameterSize, m.quantization, "Free"].filter(Boolean).join(" · ");
        if (match("edgecoder " + m.name)) dflt.push(optionHtml(k, "EdgeCoder · " + displayModelName(m.name), meta, cur === k));
      }
      var html = "";
      if (groups.reserved.length) html += '<div class="section-label">Reserved</div>' + groups.reserved.join("");
      if (groups.network.length) html += '<div class="section-label">Network · billed in cSats</div>' + groups.network.join("");
      if (groups.mine.length) html += '<div class="section-label">My machines · free</div>' + groups.mine.join("");
      if (dflt.length) html += '<div class="section-label">Default</div>' + dflt.join("");
      if (!html) html = '<div class="model-empty">' + (q ? "Nothing matches." : "No compute discovered.") + '</div>';
      document.getElementById("modelOptions").innerHTML = html;
    }
    async function refreshModels() {
      var results = await Promise.all([
        api("/portal/api/compute/options").catch(function() { return { options: [] }; }),
        api("/portal/api/models").catch(function() { return { local: [], swarm: [] }; }),
        communityAllowed(true)
      ]);
      computeOptions = results[0].options || [];
      portalModels = results[1] || { local: [], swarm: [] };
      if (modelPickerOpen) renderModelDropdown();
    }
    function optionButtons() { return Array.prototype.slice.call(document.querySelectorAll("#modelOptions .model-option")); }
    function openModelPicker() {
      modelPickerOpen = true;
      document.getElementById("modelDropdown").classList.remove("hidden");
      var trigger = document.getElementById("modelTrigger");
      trigger.classList.add("open"); trigger.setAttribute("aria-expanded", "true");
      var search = document.getElementById("computeSearch");
      search.value = "";
      renderModelDropdown();
      search.focus();
      refreshModels();
    }
    function closeModelPicker(restoreFocus) {
      if (!modelPickerOpen) return;
      modelPickerOpen = false;
      document.getElementById("modelDropdown").classList.add("hidden");
      var trigger = document.getElementById("modelTrigger");
      trigger.classList.remove("open"); trigger.setAttribute("aria-expanded", "false");
      if (restoreFocus) trigger.focus();
    }
    async function chooseOption(key) {
      var o = optionByKey[key];
      if (!o) return;
      // A community model (a host added it, EdgeCoder hasn't reviewed it) asks first while the account's setting is off.
      if (o.community && !(await askCommunityModel(o.compute && o.compute.model || ""))) return;
      selectedCompute = o.compute || null;
      selectedModel = o.compute ? null : (o.model || null);
      updateModelLabel();
      saveCompute();
      refreshWebStatus();
      closeModelPicker(false);
      document.getElementById("chatInput").focus();
    }
    document.getElementById("modelTrigger").addEventListener("click", function(e) {
      e.stopPropagation();
      if (modelPickerOpen) closeModelPicker(true); else openModelPicker();
    });
    document.getElementById("computeSearch").addEventListener("input", renderModelDropdown);
    document.getElementById("modelDropdown").addEventListener("keydown", function(e) {
      var list = optionButtons();
      var i = list.indexOf(document.activeElement);
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeModelPicker(true); }
      else if (e.key === "ArrowDown") { e.preventDefault(); if (list.length) list[Math.min(i + 1, list.length - 1)].focus(); }
      else if (e.key === "ArrowUp") { e.preventDefault(); if (i <= 0) document.getElementById("computeSearch").focus(); else list[i - 1].focus(); }
      else if (e.key === "Enter" && document.activeElement && document.activeElement.id === "computeSearch") { e.preventDefault(); if (list.length) chooseOption(list[0].dataset.key); }
      else if (e.key === "Tab") { closeModelPicker(false); }
    });
    document.getElementById("modelOptions").addEventListener("click", function(e) {
      var opt = e.target.closest(".model-option");
      if (opt) chooseOption(opt.dataset.key);
    });
    document.addEventListener("click", function(e) {
      if (modelPickerOpen && !document.getElementById("modelPickerWrap").contains(e.target)) closeModelPicker(false);
    });

    // Event listeners
    document.getElementById("newChatBtn").addEventListener("click", createNewChat);
    ${IMAGE_ATTACH_JS}
    ${COMMUNITY_ASK_JS}
    var CHAT_NO_IMAGES = "This model can't read images.";
    var chatImgs = imageAttach({ input: document.getElementById("chatInput"), drop: document.getElementById("chatInputRow"), tray: document.getElementById("chatImgs"), button: document.getElementById("chatAttach"), file: document.getElementById("chatFile"),
      onChange: function(list) { document.getElementById("chatImgNote").textContent = list.length ? CHAT_NO_IMAGES + " They stay here and aren't sent." : ""; } });
    document.getElementById("sendBtn").addEventListener("click", sendMessage);

    document.getElementById("chatInput").addEventListener("keydown", function(e) {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        sendMessage();
      }
    });

    document.getElementById("chatInput").addEventListener("input", function() {
      this.style.height = "auto";
      this.style.height = Math.min(this.scrollHeight, 200) + "px";
    });

    ${CONV_MENU_JS}

    document.getElementById("convSearch").addEventListener("input", function() {
      renderConversations();
    });

    // "Add to chat": quote selected message text in the composer (pages/quote-selection.ts).
    ${QUOTE_SELECTION_BROWSER_LIB}

    // Reply footer formatter, shared with the desktop app (src/common/served.ts).
    ${SERVED_BROWSER_LIB}
    ${quoteSelectionScript("chatScroll", "chatInput")}

    // Init
    (async function() {
      await requireAuth();
      restoreCompute("last");
      webMode = webDefaultMode();
      refreshModels();
      refreshWebStatus();
      // Links from the sidebar on other pages: ?c=<id> opens that chat, ?new=1 starts one, ?archived=1 lists archived chats.
      var params = new URLSearchParams(location.search);
      showArchived = params.has("archived");
      await loadConversations();
      var wanted = params.get("c");
      if (params.has("c") || params.has("new") || params.has("archived")) history.replaceState(null, "", location.pathname);
      if (params.has("new")) {
        await createNewChat();
      } else if (wanted && conversations.some(function(c) { return c.conversationId === wanted; })) {
        await selectConversation(wanted);
      } else if (conversations.length > 0) {
        await selectConversation(conversations[0].conversationId);
      } else {
        renderMessages([]);
      }
    })().catch(function(err) {
      showToast("Could not initialize chat: " + String(err.message || err), true);
    });
  `;
  return reply.type("text/html").send(portalAuthedPageHtml({
    title: "EdgeCoder Portal | Chat",
    activeTab: "chat",
    heading: "Chat",
    subtitle: "",
    chrome: "floating",
    content,
    script
  }));
});
}
