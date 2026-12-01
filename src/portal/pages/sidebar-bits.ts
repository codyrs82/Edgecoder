// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * The sidebar's Bits section (pages/layout.ts), row for row like the desktop app's
 * (desktop/src/components/ConversationSidebar.svelte, sleek/InboxRow.svelte): a large round avatar,
 * "Name · role", the time on the right, and one line under it, with a "Cloud" pill for cloud bits.
 * A bit on a Mac says "On <Mac> · " first (on the web every Mac is somewhere else).
 *
 * Bits come from GET /portal/api/bots: cloud bits, the bits a Mac's hosting agent relays, and the
 * bits a desktop app reports itself (`desktopBits`, src/portal/desktop-bits.ts; read-only here).
 * The + opens the Bits page's New bit form. Runs after CLIENT_BOT_HELPERS_JS (bot-helpers.ts).
 */

export const SIDEBAR_BITS_CSS = `
        .bits-head { display: flex; align-items: center; gap: 4px; padding-right: 4px; }
        .bits-head .nav-group-link { flex: 1; }
        .bits-add {
          flex: none; display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; min-height: 0; padding: 0;
          border-radius: 50%; border: 1px solid var(--card-border); background: var(--bg-surface); color: var(--text-secondary);
        }
        .bits-add:hover, .bits-add:focus-visible { color: var(--text); background: var(--bg-elevated); }
        .bits-add[hidden] { display: none; }
        .bot-nav-list { display: flex; flex-direction: column; }
        .bot-nav-item {
          display: flex; align-items: center; gap: 12px; min-height: 56px; padding: 8px 10px; margin: 1px 0; border-radius: 14px;
          color: var(--text); font-size: 13px; min-width: 0;
        }
        .bot-nav-item:hover, .bot-nav-item.active { background: var(--bg-elevated); color: var(--text); }
        .bot-nav-text { display: flex; flex-direction: column; gap: 2px; flex: 1; min-width: 0; line-height: 1.25; }
        .bot-nav-top { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
        .bot-nav-name, .bot-nav-sub { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .bot-nav-name { flex: 1; min-width: 0; font-weight: 500; }
        .bot-nav-role { color: var(--text-secondary); font-weight: 400; }
        .bot-nav-time { flex: none; font-size: 11px; color: var(--text-secondary); font-variant-numeric: tabular-nums; }
        .bot-nav-sub { font-size: 12px; color: var(--text-secondary); }
        .bot-nav-sub.warn { color: var(--yellow); }
        .cloud-chip { display: inline-block; font-size: 10px; font-weight: 600; line-height: 1.4; padding: 0 5px; margin-right: 4px; border-radius: 999px; border: 1px solid var(--border-strong); color: inherit; }
        .bot-nav-item .bot-ava { width: 40px; height: 40px; font-size: 17px; }
        .bot-nav-item .bot-ava .bot-dot { width: 11px; height: 11px; }
`;

export const SIDEBAR_BITS_JS = String.raw`
        /** "12:12 AM", "Yesterday", "Monday", "Nov 3": the desktop's inboxTime (desktop/src/lib/format.ts). */
        function botListTime(ms) {
          if (!ms) return "";
          var d = new Date(ms), start = new Date(); start.setHours(0, 0, 0, 0);
          if (ms >= start.getTime()) return d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
          if (ms >= start.getTime() - 86400000) return "Yesterday";
          if (ms >= start.getTime() - 6 * 86400000) return d.toLocaleDateString(undefined, { weekday: "long" });
          return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
        }
        /** The one line under a bit's name, in the desktop's words (desktop/src/lib/bots.ts botStatusLine). */
        function botSidebarLine(b) {
          if (b.statusLine !== undefined) return b.statusLine || botStatusChip(b).text;
          if (b.runtime === "cloud") return b.status === "running" ? (b.activity || "Working…") : b.enabled ? "Idle" : "Paused";
          var away = botRunnerText(b);
          if (away) return away;
          if (b.status === "running") return b.activity && !/^(Auto|Compute): /.test(b.activity) ? "Working: " + b.activity : "Working…";
          if (b.status === "needs_approval") return "Needs approval";
          if (b.status === "paused") return b.lastRun && b.lastRun.summary && b.lastRun.status !== "failed" ? "Paused · " + b.lastRun.summary : "Paused";
          if (b.status === "error") return "Last run failed";
          return (b.lastRun && b.lastRun.summary) || botAutoStatus(b).text;
        }
        function botSidebarTime(b) {
          if (b.atMs) return b.atMs;
          var r = b.lastRun;
          return (r && (r.endedAtMs || r.startedAtMs)) || (b.last && b.last.atMs) || 0;
        }
        /** One row: avatar, "Name · role", time, and the line (with the Cloud pill, or "On <Mac> · "). */
        function botNavRowHtml(b, href, active) {
          var cloud = b.runtime === "cloud";
          var mac = cloud ? "" : (b.machine && b.machine.machineName) || b.machineName || "";
          var line = botSidebarLine(b);
          var sub = (mac ? "On " + mac + " · " : "") + line;
          var warn = /^(needs_approval|over_budget|out_of_csats|needs_folder)$/.test(b.status || "");
          var at = botSidebarTime(b);
          var live = cloud || (b.machine ? b.machine.online || (b.runner && b.runner.state === "cloud") : false);
          var tip = botTitle(b) + ": " + (cloud ? "runs in the cloud · " : "") + sub;
          var tag = href ? "a" : "div";
          return "<" + tag + ' class="bot-nav-item' + (active ? " active" : "") + '"' + (href ? ' href="' + href + '"' : "") + (active ? ' aria-current="page"' : "") + ' title="' + escapeHtml(tip) + '">' +
            botAvatarHtml(b, live) +
            '<span class="bot-nav-text"><span class="bot-nav-top"><span class="bot-nav-name">' + escapeHtml(b.name) + (b.role ? '<span class="bot-nav-role"> · ' + escapeHtml(b.role) + "</span>" : "") + "</span>" +
            (at ? '<span class="bot-nav-time" title="' + escapeHtml(new Date(at).toLocaleString()) + '">' + escapeHtml(botListTime(at)) + "</span>" : "") + "</span>" +
            '<span class="bot-nav-sub' + (warn ? " warn" : "") + '">' + (cloud ? '<span class="cloud-chip">Cloud</span>' : "") + escapeHtml(sub) + "</span></span></" + tag + ">";
        }
        async function loadBotsNav() {
          var list = document.getElementById("botNavList");
          if (!list) return;
          try {
            var res = await api("/portal/api/bots", { method: "GET", headers: {} });
            var bots = (res && res.bots) || [];
            var reported = (res && res.desktopBits) || [];
            window.edgecoderBots = res;
            var add = document.getElementById("bitsAddBtn");
            if (add) add.hidden = !res.canCreate;
            var here = new URLSearchParams(location.search);
            var rows = bots.map(function(b) {
              var agent = b.runtime === "cloud" ? "cloud" : b.machine.agentId;
              var active = location.pathname === "/portal/bots" && here.get("m") === agent && here.get("b") === b.id;
              return { at: botSidebarTime(b), html: botNavRowHtml(b, botHref(agent, b.id), active) };
            }).concat(reported.map(function(b) {
              // Reported by its desktop app only: opened on that Mac; the Bits page lists it.
              return { at: botSidebarTime(b), html: botNavRowHtml(b, "/portal/bots", false) };
            }));
            rows.sort(function(a, b) { return b.at - a.at; });
            list.innerHTML = rows.length ? rows.map(function(r) { return r.html; }).join("") : '<div class="conv-empty">Bits on your desktop show here</div>';
            paintBotAvatars(list);
          } catch { /* signed out, or no machines yet */ }
        }
`;
