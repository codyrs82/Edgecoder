// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Browser helpers for bots on the web (the sidebar list and pages/bots.ts). The words mirror the
 * desktop app's (desktop/src/lib/bots.ts: statusChip, autoStatus, routineText, scheduleText,
 * computeText, triggerText, RUN_STATUS_TEXT), so a bot reads the same on the machine and on the web.
 * Every value from a bot goes through escapeHtml before it reaches innerHTML; the avatar colour is
 * set through the CSSOM (no style attributes: the portal's style-src has no 'unsafe-inline').
 */
import { BIT_AVATAR_IDS, BIT_FACE_COLORS } from "../../common/bit-avatars.js";

export const CLIENT_BOT_HELPERS_JS = String.raw`
    var BOT_SCHEDULE_PRESETS = [["", "No fixed schedule (check-ins)"], ["every 30 minutes", "Every 30 minutes"], ["hourly", "Every hour"], ["every 6 hours", "Every 6 hours"], ["daily at 09:00", "Daily at 09:00"], ["0 9 * * 1-5", "Weekdays at 09:00"]];
    var BOT_HEARTBEAT_OPTIONS = [["15", "Every 15 minutes"], ["30", "Every 30 minutes"], ["60", "Every hour"], ["240", "Every 4 hours"], ["", "Never (only messages and triggers)"]];
    var BOT_COMPUTE_OPTIONS = [["auto", "Auto"], ["local_first", "Local first"], ["local_only", "This computer only"], ["mine_only", "My machines only"], ["network_only", "Network only"], ["model", "Specific model"]];
    var BOT_CLASS_NAMES = { gpu: "GPU", apple: "Apple", cpu: "CPU", "gpu.dc": "Datacenter GPU", cloud: "Cloud" };
    var BOT_RUN_STATUS_TEXT = { running: "Running", needs_approval: "Needs approval", done: "Done", failed: "Failed", budget: "Budget spent", cancelled: "Stopped", interrupted: "Interrupted" };
    function botHref(agentId, botId) { return "/portal/bots?m=" + encodeURIComponent(agentId) + "&b=" + encodeURIComponent(botId); }
    function botTitle(b) { return b.role && b.role.trim() ? b.name + " · " + b.role.trim() : b.name; }
    function botInitial(name) { var m = /[A-Za-z0-9À-￿]/.exec(String(name || "")); return m ? m[0].toUpperCase() : "?"; }
    function botStatusChip(b) {
      switch (b.status) {
        case "running": return { text: "Running", tone: "accent" };
        case "needs_approval": return { text: "Needs approval", tone: "warn" };
        case "error": return { text: "Failed", tone: "err" };
        case "paused": return { text: "Paused", tone: "muted" };
        case "over_budget": return { text: "Budget spent", tone: "warn" };
        case "needs_folder": return { text: "Needs folder", tone: "warn" };
        case "waiting_network": return { text: "Waiting for the network", tone: "muted" };
        default: return { text: "Idle", tone: "muted" };
      }
    }
    /* A bit's runner line (docs/cloud-workspaces.md), never a machine's name and never "offline": null while
       a desktop app runs it or the cloud does (cloud is the default, so it isn't labeled); else the server's
       neutral line ("Continues in the cloud in 3 min", "Runs when its computer is back: …"). */
    function botRunnerText(b) {
      if (!b || b.runtime === "cloud") return null;
      var r = b.runner;
      if (r) return r.state === "machine" || r.state === "cloud" ? null : r.text;
      if (b.machine && b.machine.online) return null;
      return "Messages run when its desktop app is back";
    }
    function botLastHeard(b) {
      var ms = (b.runner && b.runner.lastHeardMs) || (b.machine && b.machine.reportedAtMs);
      return ms ? "last heard " + botRelative(ms) : "";
    }
    function botRelative(ms, now) {
      now = now || Date.now();
      var diff = ms - now, min = Math.round(Math.abs(diff) / 60000);
      if (min < 1) return diff >= 0 ? "in less than a minute" : "just now";
      var t = min < 60 ? min + " min" : min < 1440 ? Math.round(min / 60) + " h" : Math.round(min / 1440) + " d";
      return diff >= 0 ? "in " + t : t + " ago";
    }
    function botScheduleText(s) {
      s = String(s || "").trim();
      if (!s) return "No schedule";
      for (var i = 0; i < BOT_SCHEDULE_PRESETS.length; i++) if (BOT_SCHEDULE_PRESETS[i][0] === s) return BOT_SCHEDULE_PRESETS[i][1];
      var l = s.toLowerCase();
      if (l.indexOf("every ") === 0 || l.indexOf("daily") === 0) return s.charAt(0).toUpperCase() + s.slice(1);
      return "Cron: " + s;
    }
    function botChecksIn(b) {
      var m = b.heartbeatMinutes === undefined ? 30 : b.heartbeatMinutes;
      return !!m && !String(b.schedule || "").trim() && !!(String(b.role || "").trim() || String(b.instructions || "").trim());
    }
    function botRoutineText(b) {
      if (String(b.schedule || "").trim()) return botScheduleText(b.schedule);
      if (!botChecksIn(b)) return "Works when you message it";
      var m = b.heartbeatMinutes == null ? 30 : b.heartbeatMinutes;
      for (var i = 0; i < BOT_HEARTBEAT_OPTIONS.length; i++) if (BOT_HEARTBEAT_OPTIONS[i][0] === String(m)) return "Checks in " + BOT_HEARTBEAT_OPTIONS[i][1].toLowerCase();
      return "Checks in " + (m % 60 === 0 ? "every " + m / 60 + " hours" : "every " + m + " minutes");
    }
    function botAutoStatus(b, now) {
      now = now || Date.now();
      if (b.status === "running") return { text: b.activity && !/^(Auto|Compute): /.test(b.activity) ? "Working: " + b.activity : "Working…", tone: "accent" };
      if (b.status === "needs_approval") return { text: "Waiting for your approval", tone: "warn" };
      if (b.status === "needs_folder") return { text: "Needs folder · set it up in the EdgeCoder desktop app", tone: "warn" };
      if (!b.enabled) return { text: "Paused", tone: "muted" };
      if (b.status === "waiting_network") return { text: "Waiting for the network · retrying automatically", tone: "muted" };
      if (b.held === "cloud") return { text: "Finishing a run in the cloud", tone: "accent" };
      if (b.status === "over_budget" || b.held === "budget") return { text: "Budget spent · resumes tomorrow", tone: "warn" };
      if (b.held === "run_cap") return { text: "Daily limit of " + (b.maxRunsPerDay || 48) + " runs reached · resumes tomorrow", tone: "warn" };
      var failed = b.status === "error" ? "Last run failed · " : "", tone = b.status === "error" ? "err" : "muted", n = b.nextRun;
      if (n) {
        if (n.atMs <= now + 30000) return { text: n.kind === "start" ? "Starting…" : failed + "Continuing…", tone: b.status === "error" ? "err" : "accent" };
        var when = botRelative(n.atMs, now).replace(/^in /, "");
        var t = n.kind === "follow_up" ? "Continuing in " + when : n.kind === "start" ? "Starting in " + when : n.kind === "schedule" ? "Next run in " + when : "Next check in " + when;
        return { text: failed + t, tone: tone };
      }
      return { text: failed + "Waiting for a message", tone: tone };
    }
    function botComputeText(c) {
      c = c || { policy: "auto" };
      if (c.policy === "model") return c.model || "Specific model";
      if (c.policy === "network_only") return "Network " + (c.computeClass && BOT_CLASS_NAMES[c.computeClass] ? BOT_CLASS_NAMES[c.computeClass] + " " : "") + "only" + (c.model ? " · " + c.model.replace(/^network\//, "") : "");
      for (var i = 0; i < BOT_COMPUTE_OPTIONS.length; i++) if (BOT_COMPUTE_OPTIONS[i][0] === c.policy) return BOT_COMPUTE_OPTIONS[i][1];
      return "Auto";
    }
    function botTriggerText(t) {
      if (t.kind === "pr_opened") return "PR opened by others";
      if (t.kind === "pr") return "PR opened or updated" + (t.onlyOthers !== false ? " by others" : "") + (t.label ? " with label " + t.label : "");
      if (t.kind === "ci_failed") return "CI failed " + (t.scope === "default" ? "on the default branch" : t.scope === "prs" ? "on a PR" : "on the default branch or a PR");
      return "Issue labeled " + (String(t.label || "").trim() || "…");
    }
    function botCSats(n) {
      n = Number(n) || 0;
      if (n === 0) return "0";
      if (n < 0.01) return "<0.01";
      return n < 10 ? n.toFixed(2).replace(/\.?0+$/, "") : Math.round(n).toLocaleString("en-US");
    }
    /**
     * Where a reply or run ran (RemoteServed, src/common/bot-relay.ts): "qwen3-coder:30b · Datacenter GPU ·
     * Frankfurt · 3.4 cSats", like the web chat's footer. "" without one (older Macs send none).
     */
    function botServedText(s, withCost) {
      if (!s || typeof s !== "object") return "";
      var models = Array.isArray(s.models) && s.models.length > 1 ? s.models.join(", ") : s.model;
      var bits = [models, s.machine, s.place].filter(function(x) { return typeof x === "string" && x; });
      if (s.machines > 1) bits.push(s.machines + " machines");
      if (withCost) {
        if (s.calls > 1) bits.push(s.calls + " calls");
        if (s.usd > 0) bits.push(s.usd < 0.01 ? "<$0.01" : "$" + Number(s.usd).toFixed(2));
        if (!(s.usd > 0) || s.cSats > 0) bits.push(s.cSats > 0 ? botCSats(s.cSats) + " cSats" : "free");
      }
      return bits.length > (withCost ? 1 : 0) ? bits.join(" · ") : "";
    }
    /** The small line under a bot's reply (its text escaped; iconHtml is the page's own icon markup). */
    function botServedHtml(m, iconHtml) {
      var t = m && m.role === "assistant" ? botServedText(m.served, true) : "";
      return t ? '<div class="msg-served" title="Where this reply ran">' + (iconHtml || "") + escapeHtml(t) + "</div>" : "";
    }
    /**
     * Where a bit's reply ran, as one neutral note (src/portal/run-routing.ts ranNote; never a machine's
     * name): a cloud bit's replies and a desktop bit's cloud failover replies ("cloud-" ids) ran in the
     * cloud, the rest on its desktop.
     */
    function botRanNote(m, cloudBit) {
      if (!m || m.role !== "assistant") return "";
      return cloudBit || m.ranIn === "cloud" || String(m.id || "").indexOf("cloud-") === 0 ? "Ran in the cloud" : "Ran on Desktop";
    }
    function botRanHtml(m, cloudBit) {
      var t = botRanNote(m, cloudBit);
      return t ? '<div class="msg-served msg-ran">' + escapeHtml(t) + "</div>" : "";
    }
    /** A run's "Ran on": the actual model and machine when the Mac sent them, else its route ("Network · best fit"). */
    function botRanOn(r) { return botServedText(r && r.served, false) || (r && r.where) || ""; }
    /** The avatar: initial, shape, status dot. The colour is painted by paintBotAvatars (CSSOM). */
    var BIT_AVATAR_IDS = ${JSON.stringify(BIT_AVATAR_IDS)};
    function botAvatarHtml(b, online, size) {
      var chip = botStatusChip(b);
      var dot = '<span class="bot-dot ' + (online ? "tone-" + chip.tone : "offline") + '"></span></span>';
      // A Bits avatar: its picture (/assets/bits/<id>.svg, src/common/bit-avatars.ts).
      if (BIT_AVATAR_IDS.indexOf(b.avatarShape) >= 0) {
        return '<span class="bot-ava bit-ava' + (size ? " " + size : "") + '" aria-hidden="true"><img src="/assets/bits/' + b.avatarShape + '.svg" alt="" width="40" height="40" />' + dot;
      }
      var color = /^#[0-9a-fA-F]{6}$/.test(b.color || "") ? b.color : "";
      // A classic character (robot, orb, hex, block) in the bit's colour, drawn as the desktop draws it (BotAvatar.svelte).
      if (color && /^(robot|orb|hex|block)$/.test(b.avatarShape || "")) {
        return '<span class="bot-ava bit-ava' + (size ? " " + size : "") + '" aria-hidden="true">' + botClassicSvg(b.avatarShape, color, /^(paused|over_budget|out_of_csats)$/.test(b.status || "") || b.enabled === false) + dot;
      }
      var shape = /^(robot|orb|hex|block)$/.test(b.avatarShape || "") ? " shape-" + b.avatarShape : "";
      return '<span class="bot-ava' + shape + (size ? " " + size : "") + '" data-bot-color="' + escapeHtml(color) + '" aria-hidden="true">' + escapeHtml(botInitial(b.name)) + dot;
    }
    /** desktop/src/lib/bot-avatar.ts inkFor: dark on light colours, white on dark ones. */
    var BIT_FACE = ${JSON.stringify(BIT_FACE_COLORS)};
    function botInk(hex) {
      var n = parseInt(hex.slice(1), 16), r = (n >> 16) & 255, g = (n >> 8) & 255, bl = n & 255;
      return 0.299 * r + 0.587 * g + 0.114 * bl > 170 ? BIT_FACE.darkInk : BIT_FACE.lightInk;
    }
    /** The desktop's classic body and an idle (or asleep) face, 48x48 (BotAvatar.svelte); color is a checked #rrggbb. */
    function botClassicSvg(shape, color, asleep) {
      var c = color, ink = botInk(color), W = BIT_FACE.eye, D = BIT_FACE.pupil, body;
      if (shape === "robot") body = '<line x1="24" y1="12" x2="24" y2="6" stroke="' + c + '" stroke-width="2.4" stroke-linecap="round"/><circle cx="24" cy="5" r="3" fill="' + c + '"/><rect x="7" y="12" width="34" height="30" rx="10" fill="' + c + '"/><rect x="4" y="22" width="4" height="9" rx="2" fill="' + c + '" opacity="0.75"/><rect x="40" y="22" width="4" height="9" rx="2" fill="' + c + '" opacity="0.75"/>';
      else if (shape === "orb") body = '<circle cx="11" cy="13" r="4.5" fill="' + c + '" opacity="0.8"/><circle cx="37" cy="13" r="4.5" fill="' + c + '" opacity="0.8"/><circle cx="24" cy="26" r="18" fill="' + c + '"/><circle cx="17" cy="15" r="2.4" fill="' + W + '" opacity="0.35"/>';
      else if (shape === "hex") body = '<polygon points="24,6 40,15 40,35 24,44 8,35 8,15" fill="' + c + '" stroke="' + c + '" stroke-width="5" stroke-linejoin="round"/><circle cx="24" cy="10.5" r="2" fill="' + W + '" opacity="0.4"/>';
      else body = '<rect x="6" y="8" width="36" height="35" rx="14" fill="' + c + '"/><rect x="17" y="10.5" width="14" height="3" rx="1.5" fill="' + W + '" opacity="0.3"/>';
      var face = asleep
        ? '<path d="M15.5 25.5 q3 2.6 6 0" stroke="' + W + '" stroke-width="2" fill="none" stroke-linecap="round"/><path d="M26.5 25.5 q3 2.6 6 0" stroke="' + W + '" stroke-width="2" fill="none" stroke-linecap="round"/><path d="M21 37 h6" stroke="' + ink + '" stroke-width="2" stroke-linecap="round"/>'
        : '<ellipse cx="18.5" cy="25.5" rx="3.2" ry="3.4" fill="' + W + '"/><ellipse cx="29.5" cy="25.5" rx="3.2" ry="3.4" fill="' + W + '"/><circle cx="19" cy="26" r="1.5" fill="' + D + '"/><circle cx="30" cy="26" r="1.5" fill="' + D + '"/><path d="M19.5 35.5 q4.5 3.6 9 0" stroke="' + ink + '" stroke-width="2" fill="none" stroke-linecap="round"/>';
      return '<svg viewBox="0 0 48 48" width="40" height="40" aria-hidden="true" data-shape="' + shape + '">' + body + '<rect x="12" y="19" width="24" height="13" rx="6.5" fill="' + D + '" opacity="0.22"/>' + face + "</svg>";
    }
    function paintBotAvatars(root) {
      (root || document).querySelectorAll("[data-bot-color]").forEach(function(el) {
        var c = el.getAttribute("data-bot-color");
        if (c && /^#[0-9a-fA-F]{6}$/.test(c)) el.style.setProperty("--bot-color", c);
      });
    }
    /** A row's time: when it was last active (its row time, last message, last run, last update). */
    function botRowAt(b) {
      var r = b.lastRun;
      return b.atMs || (b.last && b.last.atMs) || (r && (r.endedAtMs || r.startedAtMs)) || b.updatedAtMs || 0;
    }
    /**
     * The account's bits as one list, one row per bit id, newest first. A bit is an account item: the same
     * bit relayed or reported by two machines is one row (relayed beats reported; then the one whose desktop
     * app is connected; then the most recent). Reported-only bits open in the Bits page read-only (?b=<id>).
     */
    function botAccountRows(bots, reported) {
      var byId = {}, order = [];
      function rank(r) { return (r.reported ? 0 : 2) + (!r.reported && (r.bot.runtime === "cloud" || (r.bot.machine && r.bot.machine.online)) ? 1 : 0); }
      function put(r) {
        var have = byId[r.bot.id];
        if (!have) { byId[r.bot.id] = r; order.push(r.bot.id); return; }
        if (rank(r) > rank(have) || (rank(r) === rank(have) && r.at > have.at)) byId[r.bot.id] = r;
      }
      (bots || []).forEach(function(b) {
        var agent = b.runtime === "cloud" ? "cloud" : b.machine && b.machine.agentId;
        if (agent) put({ bot: b, reported: false, agentId: agent, href: botHref(agent, b.id), at: botRowAt(b) });
      });
      (reported || []).forEach(function(b) { put({ bot: b, reported: true, agentId: null, href: "/portal/bots?b=" + encodeURIComponent(b.id), at: botRowAt(b) }); });
      return order.map(function(id) { return byId[id]; }).sort(function(a, b) { return b.at - a.at; });
    }
    /** A bit only its desktop app reports (no relay lists it): its row, read-only, in the page. */
    function botReportedHtml(b) {
      return '<div class="inbox bot-cards" role="list"><div class="inbox-row bot-card" role="listitem">' + botAvatarHtml(b, false, "xl") +
        '<span class="ir-text"><span class="ir-top"><span class="ir-name">' + escapeHtml(b.name) + (b.role ? '<span class="ir-role"> · ' + escapeHtml(b.role) + "</span>" : "") + "</span></span>" +
        '<span class="ir-preview">' + escapeHtml(b.statusLine || botStatusChip(b).text) + '</span><span class="ir-where">Messages reach it when its desktop app is connected.</span></span></div></div>' +
        '<p class="muted u-fs-12"><a href="/portal/bots">All bits</a></p>';
    }
`;
