// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * The shared look of the conversation screens (Chat, Code sessions, Bits), the same design language
 * as the iPhone and desktop apps:
 *
 *   - a floating title pill (blurred, translucent) over the scrolling content instead of a header bar,
 *     with round raised buttons for the menu and the theme (layout.ts, `chrome: "floating"`)
 *   - one composer pill: a round "+" (attach) on the left, the text box, a round accent send button
 *     (dimmed while the box is empty), and quiet text chips under it (model, web, mode, Stop...)
 *   - messages: yours in a rounded bubble on the right, replies as plain text with a muted action row
 *   - tool activity collapsed into one muted line ("Ran 2 commands ›") that opens on click
 *   - an inbox list for Bits: a large round avatar, name · role, a one-line preview and the time
 *
 * Everything is classes in the shell's nonce'd <style> (no style attributes: the CSP forbids them),
 * light and dark from the theme tokens, 44 px touch targets on phones and no motion when reduced
 * motion is asked for. Pages keep their ids and features; they only use these classes.
 */
export const SLEEK_CSS = `
        /* ── Floating chrome: title pill and round buttons over the content ── */
        .main.floating > .topbar {
          display: grid; grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr); align-items: center;
          margin-bottom: calc(-1 * var(--topbar-h)); border-bottom: none; pointer-events: none;
          background: linear-gradient(to bottom, var(--bg) 0%, color-mix(in srgb, var(--bg) 82%, transparent) 55%, transparent 100%);
        }
        .main.floating > .topbar > * { pointer-events: auto; }
        .main.floating .topbar-actions { justify-self: end; }
        .main.floating .topbar-lead { justify-self: start; }
        .title-pill {
          justify-self: center; min-width: 0; max-width: min(520px, calc(100vw - 140px)); padding: 6px 18px; border-radius: 999px; text-align: center;
          background: color-mix(in srgb, var(--bg-surface) 70%, transparent); border: 1px solid color-mix(in srgb, var(--text) 10%, transparent);
          box-shadow: var(--shadow-2); -webkit-backdrop-filter: blur(18px) saturate(1.5); backdrop-filter: blur(18px) saturate(1.5);
        }
        @supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))) { .title-pill { background: var(--bg-surface); } }
        .title-pill h1 { font-size: 14px; font-weight: 600; line-height: 1.3; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .title-pill .sub { font-size: 11.5px; line-height: 1.3; color: var(--muted); margin: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .title-pill .sub:empty { display: none; }
        .round-btn, .main.floating .topbar .hamburger-btn, .main.floating .topbar .theme-toggle {
          width: 40px; height: 40px; min-height: 0; padding: 0; border-radius: 50%; flex: none;
          display: inline-flex; align-items: center; justify-content: center; color: var(--text);
          background: var(--bg-surface); border: 1px solid color-mix(in srgb, var(--text) 10%, transparent); box-shadow: var(--shadow-1);
        }
        .main.floating .topbar .hamburger-btn { display: none; }
        .round-btn:hover, .main.floating .topbar .hamburger-btn:hover, .main.floating .topbar .theme-toggle:hover { background: var(--bg-elevated); color: var(--text); }
        .round-btn svg, .main.floating .topbar .hamburger-btn svg, .main.floating .topbar .theme-toggle svg { width: 18px; height: 18px; }
        .round-btn.sm { width: 32px; height: 32px; }
        .round-btn.sm svg { width: 15px; height: 15px; }
        .main.floating .topbar .theme-toggle [data-theme-label] { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
        /* A full-height conversation view under floating chrome: the scroll area starts under the pill. */
        .floating-view { height: 100vh; height: 100dvh; min-height: 0; }
        .floating-scroll { padding-top: var(--topbar-h); scroll-padding-top: var(--topbar-h); }
        .visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }

        /* ── Composer pill ── */
        .composer { padding: 6px 20px 14px; background: linear-gradient(to top, var(--bg) 70%, transparent); }
        .composer-inner { max-width: 820px; margin: 0 auto; display: flex; flex-direction: column; gap: 8px; }
        .composer-pill {
          display: flex; align-items: flex-end; gap: 6px; min-height: 52px; padding: 6px;
          border-radius: 28px; background: var(--bg-surface); border: 1px solid color-mix(in srgb, var(--text) 10%, transparent);
          box-shadow: var(--shadow-2), var(--shadow-1);
          transition: border-color var(--transition-fast), box-shadow var(--transition-fast);
        }
        .composer-pill:focus-within { border-color: var(--brand-border); box-shadow: var(--shadow-2), 0 0 0 3px var(--brand-soft); }
        .composer-pill textarea {
          flex: 1; min-width: 0; resize: none; border: none; background: transparent; color: var(--text); box-shadow: none; outline: none;
          font: inherit; font-size: 15px; line-height: 1.5; padding: 9px 6px; min-height: 40px; max-height: 40vh;
        }
        .composer-pill textarea:focus { box-shadow: none; border: none; }
        .composer-pill:not(:has(.pill-plus:not([hidden]))) textarea { padding-left: 14px; }
        .pill-plus, .pill-send, .composer-pill .pill-plus, .composer-pill .pill-send {
          width: 40px; height: 40px; min-height: 0; padding: 0; border-radius: 50%; flex: none;
          display: inline-flex; align-items: center; justify-content: center;
        }
        .pill-plus, .composer-pill .pill-plus { background: color-mix(in srgb, var(--text) 7%, transparent); border: none; color: var(--text-secondary); }
        .pill-plus:hover, .composer-pill .pill-plus:hover { background: color-mix(in srgb, var(--text) 12%, transparent); color: var(--text); border: none; }
        .pill-plus svg, .pill-send svg { width: 18px; height: 18px; }
        .composer-pill .pill-send, .composer-pill .pill-send:hover { background: var(--brand); border: none; color: var(--on-accent); }
        .composer-pill .pill-send:hover:not(:disabled) { background: var(--brand-2); }
        .pill-send:disabled { opacity: 0.4; }
        .composer-pill:has(textarea:placeholder-shown) .pill-send { opacity: 0.45; }
        .composer-pill .img-tray { padding: 4px 4px 0; }
        .composer-chips { display: flex; align-items: center; gap: 4px 6px; flex-wrap: wrap; min-width: 0; padding: 0 6px; font-size: 12.5px; color: var(--muted); }
        .composer-chips .chips-end { margin-left: auto; display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; }
        .quiet-chip, .composer-chips select.quiet-chip {
          display: inline-flex; align-items: center; gap: 6px; width: auto; min-height: 30px; padding: 4px 10px; border-radius: 999px;
          background-color: transparent; border: 1px solid transparent; color: var(--text-secondary); font-size: 12.5px; font-weight: 500;
        }
        .composer-chips select.quiet-chip { padding-right: 26px; background-position: right 8px center; }
        .quiet-chip:hover, .quiet-chip.open { background-color: color-mix(in srgb, var(--text) 7%, transparent); color: var(--text); border-color: transparent; }
        .quiet-chip.danger { color: var(--danger-ink); }
        .quiet-chip svg { width: 14px; height: 14px; }
        .composer-hint { font-size: 11px; color: var(--muted); text-align: center; padding: 0 6px; overflow-wrap: anywhere; }
        .composer-hint:empty { display: none; }
        .pill-btn { border-radius: 999px; }
        .accent-status { color: var(--brand-2); font-size: 13px; font-weight: 500; }
        .accent-status:empty { display: none; }
        /* Summary chips above the composer ("Changes · 3 files"). */
        .summary-chips { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; padding: 0 2px; }
        .summary-chips:empty { display: none; }
        .summary-chip {
          display: inline-flex; align-items: center; gap: 8px; min-height: 36px; padding: 6px 14px; border-radius: 14px;
          background: var(--bg-soft); border: 1px solid color-mix(in srgb, var(--text) 8%, transparent); color: var(--text-secondary); font-size: 13px; font-weight: 500;
        }
        .summary-chip:hover { background: var(--bg-elevated); color: var(--text); border-color: color-mix(in srgb, var(--text) 14%, transparent); }
        .summary-chip .n { color: var(--muted); }
        .summary-chip .add { color: var(--ok); font-family: var(--font-mono); } .summary-chip .del { color: var(--danger-ink); font-family: var(--font-mono); }

        /* ── Messages: your bubble on the right, replies as plain text ── */
        .thread { max-width: 780px; margin: 0 auto; padding: 16px 24px 28px; }
        .sleek-msg { padding: 10px 0; line-height: 1.7; font-size: 15.5px; min-width: 0; border: none; }
        .sleek-msg + .sleek-msg { border-top: none; }
        .sleek-msg .msg-head, .sleek-msg .msg-header { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
        .sleek-msg.user { display: flex; flex-direction: column; align-items: flex-end; }
        .sleek-msg.user > .msg-body {
          max-width: min(85%, 620px); padding: 10px 16px; border-radius: 22px 22px 6px 22px;
          background: color-mix(in srgb, var(--text) 8%, var(--bg)); color: var(--text);
        }
        .sleek-msg.user > .msg-body p:last-child { margin-bottom: 0; }
        .sleek-msg.user .msg-imgs { justify-content: flex-end; }
        .sleek-msg .msg-body { overflow-wrap: anywhere; }
        .sleek-msg .msg-body p { margin: 0 0 10px; }
        .sleek-msg .msg-body p:last-child { margin-bottom: 0; }
        .sleek-msg .msg-body pre { background: var(--bg-soft); padding: 12px 14px; border-radius: 14px; overflow-x: auto; border: 1px solid color-mix(in srgb, var(--text) 7%, transparent); margin: 10px 0; }
        .sleek-msg .msg-body code { font-family: var(--font-mono); font-size: 13px; line-height: 1.55; }
        .sleek-msg .msg-body :not(pre) > code { background: color-mix(in srgb, var(--text) 8%, transparent); padding: 1px 6px; border-radius: 6px; font-size: 0.88em; }
        .jump-latest { position: absolute; left: 50%; top: -54px; transform: translateX(-50%); z-index: 5; }
        .jump-latest[hidden] { display: none; }
        .composer-inner { position: relative; }
        .sleek-msg .msg-body ul, .sleek-msg .msg-body ol { margin: 6px 0 10px; padding-left: 24px; }
        .sleek-msg .msg-body li { margin: 4px 0; padding-left: 2px; }
        .sleek-msg .msg-body li::marker { color: var(--muted); }
        .sleek-msg.note, .sleek-msg.event { font-size: 12.5px; color: var(--muted); text-align: center; padding: 6px 0; }
        /* The muted action row under a reply (copy, retry) and its cost line. */
        .msg-actions { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; margin: 6px 0 0 -8px; font-size: 12px; color: var(--muted); }
        .icon-btn {
          width: 32px; height: 32px; min-height: 0; padding: 0; border-radius: 10px; flex: none;
          display: inline-flex; align-items: center; justify-content: center; background: transparent; border: none; color: var(--muted);
        }
        .icon-btn:hover { background: color-mix(in srgb, var(--text) 7%, transparent); color: var(--text); border: none; }
        .icon-btn svg { width: 16px; height: 16px; }
        /* Tool activity: one muted line that opens on click. */
        details.tool-line { margin: 4px 0 8px; }
        details.tool-line > summary {
          list-style: none; display: inline-flex; align-items: center; gap: 8px; min-height: 32px; padding: 2px 8px 2px 2px; border-radius: 10px;
          color: var(--muted); font-size: 14px; cursor: pointer; user-select: none;
        }
        details.tool-line > summary::-webkit-details-marker { display: none; }
        details.tool-line > summary:hover { color: var(--text-secondary); }
        details.tool-line > summary .chev { transition: transform var(--transition-fast); }
        details.tool-line[open] > summary .chev { transform: rotate(90deg); }
        details.tool-line > summary svg { width: 16px; height: 16px; flex: none; }
        details.tool-line .steps { margin: 4px 0 4px 26px; }

        /* ── Shared by Code and Bits: status chips, tool steps, approval cards ── */
        .chip { font-size: 11px; font-weight: 600; padding: 2px 9px; border-radius: 999px; border: 1px solid var(--card-border); color: var(--text-secondary); white-space: nowrap; flex: none; }
        .chip:empty { display: none; }
        .chip.tone-accent { color: var(--brand-2); border-color: var(--brand-border); background: var(--brand-soft); }
        .chip.tone-warn { color: var(--yellow); border-color: color-mix(in srgb, var(--yellow) 40%, transparent); background: color-mix(in srgb, var(--yellow) 10%, transparent); }
        .chip.tone-err { color: var(--danger-ink); border-color: color-mix(in srgb, var(--danger) 40%, transparent); background: color-mix(in srgb, var(--danger) 10%, transparent); }
        .older-row { text-align: center; padding: 6px 0 10px; }
        .older-row button[hidden] { display: none; }
        .steps { list-style: none; margin: 6px 0 0; padding: 0; display: flex; flex-direction: column; gap: 3px; }
        .steps li { font-size: 12.5px; color: var(--text-secondary); display: flex; gap: 6px; min-width: 0; }
        .s-tool { font-family: var(--font-mono); color: var(--muted); flex: none; font-size: 12px; }
        .steps .s-detail { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; flex: 1; }
        .steps .s-status, .steps .s-mark { flex: none; color: var(--muted); }
        .steps .st-error, .steps .st-denied, .steps .st-error .s-status, .steps .st-denied .s-status { color: var(--danger-ink); }
        .steps .st-pending .s-status { color: var(--yellow); }
        .ask-card { margin: 12px 0; padding: 14px 16px; border: 1px solid color-mix(in srgb, var(--yellow) 40%, transparent); border-radius: 18px; background: color-mix(in srgb, var(--yellow) 6%, var(--bg-surface)); min-width: 0; }
        .ask-card.plan { border-color: var(--brand-border); background: var(--brand-soft); }
        .ask-card .ask-q { font-weight: 600; font-size: 14px; margin-bottom: 6px; }
        .ask-card .ask-tool { font-size: 12.5px; color: var(--text-secondary); overflow-wrap: anywhere; margin-bottom: 6px; }
        .ask-card code { display: block; font-family: var(--font-mono); font-size: 12px; white-space: pre-wrap; overflow-wrap: anywhere; background: var(--bg-input); padding: 8px 10px; border-radius: 10px; max-height: 40vh; overflow: auto; }
        .ask-card .ask-choices { display: flex; gap: 8px; margin-top: 10px; flex-wrap: wrap; align-items: center; }
        .ask-card .ask-choices button { border-radius: 999px; }
        .ask-card .on-mac { font-size: 12px; color: var(--muted); }

        /* ── Inbox list (Bits) ── */
        .inbox { max-width: 760px; margin: 0 auto; display: flex; flex-direction: column; }
        .inbox-row {
          display: flex; align-items: center; gap: 14px; padding: 12px 14px; margin: 0 -14px; border-radius: 18px; color: var(--text); min-width: 0; text-decoration: none;
        }
        a.inbox-row:hover, a.inbox-row:focus-visible { background: color-mix(in srgb, var(--text) 5%, transparent); color: var(--text); }
        .inbox-row .ir-text { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
        .inbox-row .ir-top { display: flex; align-items: baseline; gap: 10px; min-width: 0; }
        .inbox-row .ir-name { flex: 1; min-width: 0; font-size: 16px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .inbox-row .ir-name .ir-role { font-weight: 500; color: var(--text-secondary); }
        .inbox-row .ir-time { flex: none; font-size: 12.5px; color: var(--muted); font-variant-numeric: tabular-nums; }
        .inbox-row .ir-preview { font-size: 14px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .inbox-row .ir-where { font-size: 12px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .inbox-row .ir-actions { display: flex; gap: 6px; margin-top: 4px; }
        .inbox-row.pending .ir-name { color: var(--text-secondary); }
        .bot-ava.xl { width: 52px; height: 52px; font-size: 21px; }
        .bot-ava.xl .bot-dot { width: 13px; height: 13px; border-width: 2px; border-color: var(--bg); }

        /* ── Segmented control (tabs) ── */
        .segmented { display: inline-flex; gap: 2px; padding: 3px; border-radius: 999px; background: color-mix(in srgb, var(--text) 6%, transparent); }
        .segmented [role="tab"] {
          min-height: 30px; padding: 4px 14px; border-radius: 999px; border: none; background: transparent; color: var(--text-secondary); font-size: 13px;
        }
        .segmented [role="tab"]:hover { color: var(--text); background: transparent; }
        .segmented [role="tab"][aria-selected="true"] { background: var(--bg-surface); color: var(--text); box-shadow: var(--shadow-1); }

        @media (max-width: 900px) {
          .main.floating .topbar .hamburger-btn { display: inline-flex; }
          .main.floating > .topbar { padding: 0 12px; }
        }
        @media (max-width: 700px) {
          .composer { padding: 6px 12px 12px; }
          .composer-pill { min-height: 56px; }
          .composer-pill textarea { font-size: 16px; }
          .thread { padding: 12px 16px 24px; }
          .composer-pill .pill-plus, .composer-pill .pill-send, .round-btn, .main.floating .topbar .hamburger-btn, .main.floating .topbar .theme-toggle { width: 44px; height: 44px; }
          .icon-btn, .composer-chips .quiet-chip, .composer-chips select.quiet-chip, .composer-chips .web-toggle { min-height: 44px; }
          .icon-btn { width: 44px; height: 44px; }
          details.tool-line > summary { min-height: 44px; }
          .title-pill { max-width: calc(100vw - 132px); padding: 5px 14px; }
        }
        @media (prefers-reduced-motion: reduce) {
          .composer-pill, details.tool-line > summary .chev, .round-btn { transition: none; }
        }
`;

/**
 * Browser JS for the shell (plain functions, no DOM work): the one-line tool label and the icons the
 * pages build replies with. Shared by the Code session and the Bits page.
 */
export function sleekClientJs(icons: { tool: string; chevron: string; copy: string; check: string; down: string }): string {
  return `
        var SLEEK_ICONS = ${JSON.stringify(icons)};
        /* "Ran 2 commands", "Used web search", "Ran 1 command, used 2 tools": the collapsed tool line. */
        function toolLineLabel(steps) {
          var cmds = 0, other = 0, names = {};
          (steps || []).forEach(function(s) { if (s && s.tool === "run_shell") cmds++; else { other++; names[String((s && s.tool) || "tool").replace(/_/g, " ")] = 1; } });
          var parts = [];
          if (cmds) parts.push("Ran " + cmds + (cmds === 1 ? " command" : " commands"));
          var keys = Object.keys(names);
          if (other) parts.push((parts.length ? "used " : "Used ") + (keys.length === 1 ? keys[0] + (other > 1 ? " \\u00D7" + other : "") : other + " tools"));
          return parts.join(", ") || "Used tools";
        }

        /*
         * Reading while a reply streams in. The view scrolls once so the start of the reply is in view,
         * then follows the new text only while the reply's first line would stay on screen; past that it
         * holds still so you can read at your own pace. Scrolling up (wheel, touch, keys, scrollbar)
         * stops following for that reply. The round "jump to latest" button scrolls down and follows to
         * the end ("pinned"). Modes: "start" (follow while the reply's top stays visible), "pinned"
         * (follow to the bottom), "off". Both decisions are pure functions (tests/portal/sleek-scroll.test.ts).
         *
         * m: { mode, scrollTop, clientHeight, scrollHeight, replyTop (the reply's top in scroll
         * coordinates), pad (space kept above it, under the title pill) } -> { mode, scrollTop }
         */
        function streamFollow(m) {
          var bottom = Math.max(0, m.scrollHeight - m.clientHeight);
          if (m.mode === "pinned") return { mode: "pinned", scrollTop: bottom };
          if (m.mode !== "start") return { mode: "off", scrollTop: m.scrollTop };
          var limit = Math.max(0, m.replyTop - m.pad);
          if (bottom <= limit) return { mode: "start", scrollTop: bottom };
          return { mode: "off", scrollTop: Math.max(Math.min(m.scrollTop, bottom), limit) };
        }
        /* After the reader scrolls: follow again only at the bottom, and ("start") only while the reply's top is in view. */
        function streamFollowAfterScroll(m) {
          var atBottom = m.scrollHeight - m.clientHeight - m.scrollTop <= 8;
          if (!atBottom) return "off";
          if (m.mode === "pinned") return "pinned";
          if (m.replyTop == null) return "off";
          return m.replyTop >= m.scrollTop && m.replyTop <= m.scrollTop + m.clientHeight ? "start" : "off";
        }
        /* The controller for one scroll pane; host gets the jump button (it needs position:relative). */
        function streamScroller(scroll, host) {
          var st = { mode: "off", reply: null, set: -1 };
          var btn = document.createElement("button");
          btn.type = "button";
          btn.className = "jump-latest round-btn";
          btn.setAttribute("aria-label", "Jump to latest");
          btn.title = "Jump to latest";
          btn.innerHTML = SLEEK_ICONS.down;
          btn.hidden = true;
          if (host) host.appendChild(btn);
          function pad() { var v = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--topbar-h")); return (isFinite(v) ? v : 56) + 12; }
          function replyEl() { return typeof st.reply === "function" ? st.reply() : st.reply; }
          function replyTop() {
            var el = replyEl();
            return el && el.isConnected ? el.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop : null;
          }
          function metrics() { return { mode: st.mode, scrollTop: scroll.scrollTop, clientHeight: scroll.clientHeight, scrollHeight: scroll.scrollHeight, replyTop: replyTop(), pad: pad() }; }
          function setTop(top) { if (Math.abs(scroll.scrollTop - top) > 1) { scroll.scrollTop = top; st.set = scroll.scrollTop; } }
          function sync() { btn.hidden = scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop <= 80; }
          function follow() {
            var m = metrics();
            if (m.replyTop == null && st.mode === "start") { st.mode = "off"; sync(); return; }
            var r = streamFollow(m);
            st.mode = r.mode;
            setTop(r.scrollTop);
            sync();
          }
          function stop() { st.mode = "off"; }
          scroll.addEventListener("wheel", function(e) { if (e.deltaY < 0) stop(); }, { passive: true });
          scroll.addEventListener("touchmove", stop, { passive: true });
          scroll.addEventListener("keydown", function(e) { if (/^(ArrowUp|PageUp|Home)$/.test(e.key) || (e.key === " " && e.shiftKey)) stop(); });
          scroll.addEventListener("scroll", function() {
            if (Math.abs(scroll.scrollTop - st.set) <= 1) { sync(); return; }
            st.set = -1;
            st.mode = streamFollowAfterScroll(metrics());
            sync();
          }, { passive: true });
          btn.addEventListener("click", function() {
            st.mode = "pinned";
            setTop(Math.max(0, scroll.scrollHeight - scroll.clientHeight));
            sync();
            // The button hides at the bottom: keep keyboard focus in the conversation.
            if (document.activeElement === btn) { if (!scroll.hasAttribute("tabindex")) scroll.setAttribute("tabindex", "-1"); scroll.focus({ preventScroll: true }); }
          });
          return {
            /* A reply starts: el is its element (or a function that finds it after a redraw). */
            start: function(el) { st.reply = el; st.mode = "start"; follow(); },
            /* New text arrived (or the pane was redrawn). */
            tick: function() { if (st.mode !== "off") follow(); else sync(); },
            /* The reply ended. */
            end: function() { st.reply = null; if (st.mode === "start") st.mode = "off"; sync(); },
            toBottom: function() { setTop(Math.max(0, scroll.scrollHeight - scroll.clientHeight)); sync(); },
            sync: sync,
            state: st
          };
        }
        /* The floating title pill: the conversation, session or bit, and an optional subtitle line. */
        function setPageTitle(title, subtitle) {
          var t = document.getElementById("pageTitle"), sub = document.getElementById("pageSubtitle");
          if (t) t.textContent = title || "";
          if (sub) sub.textContent = subtitle || "";
        }
        /* <details class="tool-line">: the label line with its icon and chevron; the body is the caller's (escaped) list. */
        function toolLineHtml(steps, bodyHtml, key, open) {
          if (!steps || !steps.length) return "";
          return '<details class="tool-line steps-d"' + (key ? ' data-key="' + escapeHtml(key) + '"' : "") + (open ? " open" : "") + "><summary>" + SLEEK_ICONS.tool + "<span>" + escapeHtml(toolLineLabel(steps)) + "</span>" + SLEEK_ICONS.chevron + "</summary>" + bodyHtml + "</details>";
        }
`;
}
