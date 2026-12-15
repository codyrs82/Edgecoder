// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * One coding session on the Code page (/portal/code/:agentId/:sessionId): the conversation (messages,
 * tool steps, file changes), the running turn, queued messages, approval cards and plan approval,
 * with a composer, Stop, Undo and the permission mode. The same actions as the iPhone app's Code
 * mode, through the same relay; the Mac applies the same rules to both (in Manual and Accept edits
 * every command that isn't read-only asks; Allow covers one call and never adds an "always allow"
 * rule). On a Mac whose session says `remoteModes`, the owner may also switch to Auto or Full access
 * (Full access after a confirm dialog) and answer "Allow for this session" (this call and later
 * calls of the same kind, until the session ends). The current mode is always shown in the header.
 * Plain browser JS included in pages/code.ts; Mac text reaches innerHTML only
 * through escapeHtml or renderMarkdown (escaped first). Updates are polled: every 2.5 s while a
 * turn runs or waits, every 6 s otherwise, and slowly while the tab is hidden.
 */
export const CODE_SESSION_JS = String.raw`
    var cs = { tasks: null, follow: null, followRun: null, agentId: "", sessionId: "", machine: null, summary: null, snap: null, older: [], acct: [], more: null, sig: "", busy: false, timer: null, kick: 0, open: {}, changes: {}, error: "", first: true, mSig: "", imgs: null, sent: [], shown: {}, opened: {}, openSig: "" };

    /*
     * Web turns (docs/chat-e2e.md "Web turns"): an end-to-end encrypted session no Mac is running.
     * This page holds no chat key. It makes a one-time turn key (32 random bytes, id w_...), sends it
     * with the message, and keeps it in this tab (sessionStorage) to read that turn back; the portal
     * seals the turn under it and wraps it to the account's devices. Other sealed messages stay
     * placeholders here.
     */
    var WEB_TURN_LABEL = "edgecoder-chat-e2e/v1";
    function webB64u(bytes) {
      var str = "";
      for (var i = 0; i < bytes.length; i++) str += String.fromCharCode(bytes[i]);
      return btoa(str).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    }
    function webFromB64u(str) {
      var bin = atob(str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4));
      var out = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    function webTurnStoreKey() { return "edgecoder-web-turns:" + cs.sessionId; }
    function webTurnKeys() {
      try { return JSON.parse(sessionStorage.getItem(webTurnStoreKey()) || "{}") || {}; } catch (e) { return {}; }
    }
    function webTurnNew() {
      var raw = new Uint8Array(32), id = new Uint8Array(12);
      crypto.getRandomValues(raw);
      crypto.getRandomValues(id);
      var turn = { kid: "w_" + webB64u(id), raw: webB64u(raw) };
      var keys = webTurnKeys();
      keys[turn.kid] = turn.raw;
      var kids = Object.keys(keys);
      if (kids.length > 50) delete keys[kids[0]];
      try { sessionStorage.setItem(webTurnStoreKey(), JSON.stringify(keys)); } catch (e) { /* this tab only reads what it can */ }
      return turn;
    }
    function webCanSeal() { return !!(window.crypto && crypto.subtle && crypto.getRandomValues); }
    /* The session is sealed and no Mac runs it now: a message goes as a web turn (when the portal says it can). */
    function sealedAway() { return !!(cs.snap && cs.snap.session && cs.snap.session.e2e && cs.machine && (isCloudSessions(cs.machine) || !cs.machine.online)); }
    async function webTurnOpen(conv, m, raw) {
      var enc = new TextEncoder(), env = m.e2e;
      var base = await crypto.subtle.importKey("raw", webFromB64u(raw), "HKDF", false, ["deriveKey"]);
      var key = await crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: enc.encode(WEB_TURN_LABEL + ":message-key:" + env.kid) }, base, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
      var aad = WEB_TURN_LABEL + ":message:" + conv + ":" + m.id + ":" + env.t + ":" + (m.e2eRole || m.role) + ":" + env.kid;
      var plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: webFromB64u(env.n), additionalData: enc.encode(aad), tagLength: 128 }, key, webFromB64u(env.c));
      var body = JSON.parse(new TextDecoder().decode(plain));
      if (!body || typeof body.content !== "string") throw new Error("bad_envelope");
      var x = body.extra && typeof body.extra === "object" ? body.extra : {};
      var out = { content: body.content };
      if (Array.isArray(x.steps)) out.steps = x.steps;
      if (typeof x.turnId === "string") out.turnId = x.turnId;
      if (out.content && (m.e2eRole || m.role) === "user") out.by = "remote";
      return out;
    }
    /* Opens the sealed messages of turns this tab sent. True: something new opened. */
    async function openWebTurns() {
      var conv = cs.snap && cs.snap.conversationId, keys = webTurnKeys(), list = cs.older.concat(cs.acct, cs.snap ? cs.snap.tail : []), changed = false;
      if (!conv || !webCanSeal()) return false;
      for (var i = 0; i < list.length; i++) {
        var m = list[i];
        if (!m || !m.e2e || m.id in cs.opened || !keys[m.e2e.kid]) continue;
        /* false: it didn't open (not tried again each poll). */
        try { cs.opened[m.id] = await webTurnOpen(conv, m, keys[m.e2e.kid]); changed = true; } catch (e) { cs.opened[m.id] = false; }
      }
      return changed;
    }
    function openWebTurnsSoon() { openWebTurns().then(function(changed) { if (changed) { cs.sig = ""; paint(); } }).catch(function() {}); }
    /* What the cloud reads for a web turn: the turns this tab can read (user and assistant), newest last, ending with the new message. */
    function webTurnHistory(text) {
      var out = [], total = 0;
      allMessages().forEach(function(m) {
        if ((m.role === "user" || m.role === "assistant") && m.content && (!m.e2e || cs.opened[m.id]) && m.content.indexOf("[End-to-end encrypted") !== 0) out.push({ role: m.role, content: m.content.slice(0, 32000) });
      });
      out.push({ role: "user", content: text });
      out = out.slice(-40);
      out.forEach(function(h) { total += h.content.length; });
      while (out.length > 1 && total > 400000) total -= out.shift().content.length;
      while (out.length > 1 && out[0].role !== "user") out.shift();
      return out;
    }

    /* The Mac takes it, or the cloud does while it's away (the session's runner says it can take a message). */
    /* (While its Mac is away the cloud runs it whatever the Mac's phone setting is: that setting is about the Mac.) */
    function canDrive() { return !!(cs.machine && (cs.machine.online ? cs.machine.controls === "on" : (cs.machine.controls === "on" || cs.machine.controls === "view") && cs.summary && cs.summary.runner && cs.summary.runner.canMessage)); }
    /* A small neutral word when a desktop app is attached; nothing while it runs in the cloud. Never a machine's name. */
    function whereText() {
      if (isCloudSessions(cs.machine)) return "";
      if (cs.machine.online) return "Desktop connected";
      var r = (cs.summary && cs.summary.runner) || cs.machine.runner;
      if (r && r.state === "cloud") return "";
      return (r && r.text) || "Continues in the cloud";
    }
    function sessionStatus() {
      if (cs.snap) return cs.snap.pending.length ? "waiting" : (cs.snap.running || cs.snap.session.running) ? "running" : "idle";
      return cs.summary ? cs.summary.status : "idle";
    }
    function isActive() { return sessionStatus() !== "idle"; }
    /*
     * The thread: pages loaded back, the account's copy (read first, at once), and the Mac's newest
     * (its live snapshot), one of each message by id, oldest first.
     */
    function allMessages() {
      var byId = {}, order = [];
      cs.older.concat(cs.acct, cs.snap ? cs.snap.tail : []).forEach(function(m) {
        if (!m) return;
        // A web turn this tab sent: shown opened (openWebTurns).
        if (m.e2e && cs.opened[m.id]) m = Object.assign({}, m, cs.opened[m.id], { e2e: null });
        if (byId[m.id] === undefined) order.push(m.id);
        byId[m.id] = m;
      });
      return order.map(function(id) { return byId[id]; }).sort(function(a, b) { return (a.at || 0) - (b.at || 0); });
    }
    function lastTurnId() {
      var list = allMessages(), i;
      for (i = list.length - 1; i >= 0; i--) if (list[i].turnId && !list[i].undone && list[i].role === "assistant") return list[i].turnId;
      for (i = list.length - 1; i >= 0; i--) if (list[i].turnId && !list[i].undone) return list[i].turnId;
      return null;
    }
    function awaitingPlan() {
      if (!cs.snap || sessionStatus() !== "idle" || cs.snap.session.mode !== "plan") return false;
      var t = cs.snap.tail;
      for (var i = t.length - 1; i >= 0; i--) if (t[i].role === "assistant") return t[i].plan === true;
      return false;
    }
    function timeText(ms) { return ms ? new Date(ms).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : ""; }

    var STEP_STATUS = { ok: "done", error: "failed", denied: "denied", pending: "waiting for you", running: "running" };
    function stepListHtml(steps) {
      return '<ul class="steps">' + steps.map(function(s) {
        return '<li class="st-' + escapeHtml(s.status) + '"><span class="s-tool">' + escapeHtml(s.tool) + '</span><span class="s-detail" title="' + escapeHtml(s.detail) + '">' + escapeHtml(s.detail) + '</span>' + (s.sandboxed === true ? '<span class="chip" title="Ran in the sandbox on the Mac: project-only writes, no network">sandboxed</span>' : "") + '<span class="s-status">' + escapeHtml(STEP_STATUS[s.status] || s.status) + "</span></li>";
      }).join("") + "</ul>";
    }
    /* Edits, failures and refusals stay in view; the rest of the work folds into one line. */
    function keptOut(s) { return s.status === "error" || s.status === "denied" || s.tool === "edit_file" || s.tool === "write_file"; }
    /* The model's notes before its last tool call (answerAt, newer Macs) and the final answer. */
    function splitReply(text, answerAt, steps, running) {
      text = text || "";
      var at = typeof answerAt === "number" && answerAt >= 0 && answerAt <= text.length ? answerAt : 0;
      var notes = text.slice(0, at).trim(), answer = text.slice(at);
      // Running: a last line like "Let me read a.ts:" is a note before the next step, not the answer.
      var t = answer.trim();
      if (running && steps && steps.length && t && t.length <= 200 && t.indexOf("\n") < 0 && /(:|…|\.\.\.)$/.test(t)) return { notes: (notes ? notes + "\n\n" : "") + t, answer: "", live: t };
      return { notes: notes, answer: answer, live: "" };
    }
    function durationText(ms) {
      var s = Math.max(1, Math.round(ms / 1000)), m = Math.floor(s / 60);
      if (s < 60) return s + "s";
      if (m < 60) return s % 60 ? m + "m " + (s % 60) + "s" : m + "m";
      return m % 60 ? Math.floor(m / 60) + "h " + (m % 60) + "m" : Math.floor(m / 60) + "h";
    }
    /* From the user's message (or the reply before it, when the message waited in the queue) to this reply. */
    function turnMs(list, i) {
      var end = list[i] && list[i].at, start = 0;
      if (!end) return 0;
      for (var j = i - 1; j >= 0; j--) {
        start = Math.max(start, list[j].at || 0);
        if (list[j].role === "user") { if (j > 0) start = Math.max(start, list[j - 1].at || 0); break; }
      }
      return start && end > start && end - start < 86400000 ? end - start : 0;
    }
    function lowerFirst(t) { return t ? t.charAt(0).toLowerCase() + t.slice(1) : t; }
    /*
     * A reply's work, like other coding agents show it: one line ("Worked for 2m 10s · used read file ×4")
     * that opens to the notes and every step; while running, the newest step on a quiet line under it.
     * Edits and failures stay in view below it.
     */
    function workHtml(steps, notes, key, running, tookMs, liveNote) {
      steps = steps || [];
      if (!steps.length && !notes) return "";
      var counts = steps.length ? toolLineLabel(steps) : "";
      var label = running ? "Working…" + (counts ? " · " + lowerFirst(counts) : "") : tookMs >= 1000 ? "Worked for " + durationText(tookMs) + (counts ? " · " + lowerFirst(counts) : "") : counts || "Worked";
      var folded = steps.filter(function(s) { return !keptOut(s); }), kept = steps.filter(keptOut);
      var open = !!cs.open[key], html = "";
      if (folded.length || notes) {
        html += '<details class="tool-line steps-d work" data-key="' + escapeHtml(key) + '"' + (open ? " open" : "") + "><summary>" + SLEEK_ICONS.tool + "<span>" + escapeHtml(label) + "</span>" + SLEEK_ICONS.chevron + "</summary>" +
          (notes ? '<div class="work-notes">' + renderMarkdown(notes) + "</div>" : "") + (folded.length ? stepListHtml(folded) : "") + "</details>";
        if (running && !open) {
          var last = steps[steps.length - 1];
          var latest = liveNote || (last ? last.tool.replace(/_/g, " ") + " " + last.detail : "");
          if (latest) html += '<div class="work-latest" role="status" aria-live="polite">' + escapeHtml(latest.length > 120 ? latest.slice(0, 119) + "…" : latest) + "</div>";
        }
      }
      if (kept.length) html += stepListHtml(kept);
      return html;
    }
    function changesHtml(m) {
      if (!m.turnId || !m.changedFiles || !m.changedFiles.length) return m.undone ? '<div class="cmsg-foot">Undone</div>' : "";
      var n = m.changedFiles.length, key = "chg-" + m.turnId;
      var label = (n === 1 ? "1 file changed" : n + " files changed") + (m.undone ? " (undone)" : "");
      var open = !!cs.open[key];
      var body = cs.changes[m.turnId] ? cs.changes[m.turnId] : '<div class="muted u-fs-12">' + escapeHtml(m.changedFiles.join(", ")) + "</div>";
      return '<details class="chg-d" data-key="' + escapeHtml(key) + '" data-turn="' + escapeHtml(m.turnId) + '"' + (open ? " open" : "") + "><summary>" + CODE_ICONS.file + "<span>" + escapeHtml(label) + '</span></summary><div class="chg-body">' + body + "</div></details>";
    }
    /* Images sent from this page (kept here only; the Mac saves its own copy): matched to their message by its text. */
    function sentImages(m) {
      if (cs.shown[m.id]) return cs.shown[m.id];
      if (!m.content || m.content.indexOf("[Attached: ") < 0) return null;
      for (var i = 0; i < cs.sent.length; i++) {
        if (m.content.indexOf(cs.sent[i].text + "\n\n[Attached: ") === 0) { cs.shown[m.id] = cs.sent[i].images; cs.sent.splice(i, 1); return cs.shown[m.id]; }
      }
      return null;
    }
    function messageHtml(m, i, list) {
      if (m.role === "note") return '<div class="cmsg sleek-msg note">' + escapeHtml(m.content) + "</div>";
      var parts = m.role === "assistant" ? splitReply(m.content, m.answerAt, m.steps, false) : { notes: "", answer: m.content || "" };
      var who = m.role === "user" ? (m.by === "remote" ? "You (phone or web)" : m.by === "terminal" ? "You (terminal)" : "You") : "EdgeCoder";
      return '<article class="cmsg sleek-msg ' + (m.role === "user" ? "user" : "assistant") + '"><div class="cmsg-head msg-head"><span class="who">' + escapeHtml(who) + "</span>" + (m.plan ? '<span class="chip tone-accent">Plan</span>' : "") + "<time>" + escapeHtml(timeText(m.at)) + "</time></div>" +
        (m.role === "assistant" ? workHtml(m.steps, parts.notes, "steps-" + m.id, false, list ? turnMs(list, i) : 0, "") : "") + (parts.answer.trim() ? '<div class="msg-body">' + renderMarkdown(parts.answer) + "</div>" : "") + (m.role === "user" && sentImages(m) ? '<div data-sent-imgs="' + escapeHtml(m.id) + '"></div>' : "") + (m.role === "assistant" ? changesHtml(m) : "") + ranHtml(m) + "</article>";
    }
    function ranHtml(m) {
      var t = codeRanNote(m, cs.machine, cs.snap && cs.snap.session);
      return t ? '<div class="cmsg-foot cmsg-ran">' + escapeHtml(t) + "</div>" : "";
    }
    function newerMac() { return !!(cs.snap && cs.snap.session.remoteModes === true); }
    function approvalHtml(p) {
      if (p.tool === "cost_check") return costCheckHtml(p);
      var q = p.tool === "run_shell" ? "Run this command?" : "Allow " + p.tool + "?";
      var choices;
      var forSession = p.approvable && p.allowSession && newerMac();
      var note = !p.approvable ? p.message || "Approve it on the Mac." : forSession ? "Allow covers this call only. Allow for this session also runs " + p.allowSession + " without asking until the session ends." : "Allows this call only. Always-allow rules are set on the Mac.";
      if (!canDrive()) choices = '<span class="on-mac">Answer in the desktop app' + (cs.machine && cs.machine.online ? "" : " when it's back") + "</span>";
      else choices = (p.approvable ? '<button type="button" class="primary sm" data-approve="' + escapeHtml(p.callId) + '">Allow</button>' : "") +
        (forSession ? '<button type="button" class="sm" data-allow-session="' + escapeHtml(p.callId) + '" title="' + escapeHtml("Also runs " + p.allowSession + " without asking until this session ends") + '">Allow for this session</button>' : "") +
        '<button type="button" class="sm danger" data-deny="' + escapeHtml(p.callId) + '">Deny</button>' +
        '<span class="on-mac">' + escapeHtml(note) + "</span>";
      return '<div class="ask-card" role="group" aria-label="' + escapeHtml(q) + '"><div class="ask-q">' + escapeHtml(q) + '</div><div class="ask-tool"><span class="s-tool">' + escapeHtml(p.tool) + "</span> " + escapeHtml(p.detail) + "</div>" +
        (p.command ? "<code>" + escapeHtml(p.command) + "</code>" : "") + '<div class="ask-choices">' + choices + "</div></div>";
    }
    // A chat's per-reply cost check: Keep going (approve) or Stop (deny); Switch is on the Mac.
    function costCheckHtml(p) {
      var choices = !canDrive() ? '<span class="on-mac">Answer in the desktop app</span>'
        : '<button type="button" class="primary sm" data-approve="' + escapeHtml(p.callId) + '">Keep going</button><button type="button" class="sm danger" data-deny="' + escapeHtml(p.callId) + '">Stop</button><span class="on-mac">Switching to a cheaper model is on the Mac.</span>';
      return '<div class="ask-card" role="group" aria-label="Keep going?"><div class="ask-q">Keep going?</div><div class="ask-tool">' + escapeHtml(p.detail) + '</div><div class="ask-choices">' + choices + "</div></div>";
    }
    /*
     * The last reply failed because its network model had no capacity (or its machine broke off
     * twice): "Try with <fallback>" sends that message again on the default cloud model, for that
     * turn only (the session keeps its model; src/common/capacity-fallback.ts). A Mac whose app
     * predates it (no turnModel in the summary) gets a line saying to update it.
     */
    function fallbackOffer() {
      if (!cs.snap || isActive() || !canDrive() || typeof capacityFallbackFor !== "function") return null;
      var list = allMessages(), last = list[list.length - 1];
      if (!last || last.role !== "assistant" || last.undone) return null;
      var err = capacityFailureOf(last.content);
      // The Mac names its fallback (newer Macs); the page's own catalog otherwise.
      var to = err ? capacityFallbackFor(cs.snap.session.model, cs.snap.session.fallbackModel) : "";
      // A failure on the fallback itself (an earlier "Try with") isn't offered again.
      if (!to || err.indexOf(to) >= 0) return null;
      for (var i = list.length - 2; i >= 0; i--) if (list[i].role === "user") return { model: to, text: list[i].content || "", newer: cs.snap.session.turnModel === true };
      return null;
    }
    function fallbackHtml() {
      var o = fallbackOffer();
      if (!o) return "";
      if (!o.newer) return '<div class="ask-card" role="note"><span class="on-mac">Update the EdgeCoder app on this Mac to try ' + escapeHtml(o.model) + " from here.</span></div>";
      return '<div class="ask-card" role="group" aria-label="' + escapeHtml("Try with " + o.model) + '"><div class="ask-choices"><button type="button" class="primary sm" data-try-fallback>' + escapeHtml("Try with " + o.model) + '</button><span class="on-mac">This message only; the session keeps its model.</span></div></div>';
    }
    function planHtml() {
      return '<div class="ask-card plan" role="group" aria-label="Approve this plan"><div class="ask-q">Approve this plan?</div><div class="muted u-fs-12">It starts making changes in the mode you pick.</div><div class="ask-choices">' +
        '<button type="button" class="sm" data-plan="ask">Approve, ask first</button><button type="button" class="primary sm" data-plan="auto-edits">Approve, accept edits</button></div></div>';
    }

    function renderHead() {
      var s = cs.snap ? cs.snap.session : null;
      var title = (s && s.title) || (cs.summary && cs.summary.title) || "Session";
      document.getElementById("csTitle").textContent = title;
      setPageTitle(title, [s ? s.projectName : cs.summary && cs.summary.projectName].filter(Boolean).join(" · "));
      document.title = "EdgeCoder | " + title;
      var chip = codeStatusChip(sessionStatus());
      var c = document.getElementById("csChip");
      c.textContent = chip.text;
      c.className = "chip tone-" + chip.tone;
      var project = s ? s.projectName : cs.machine && cs.summary ? ((cs.machine.projects.find(function(p) { return p.projectId === cs.summary.projectId; }) || {}).name || "") : "";
      // The mode is always shown here, whether or not this page can change it.
      var curMode = s ? s.mode : cs.summary && cs.summary.mode;
      var bits = [cs.machine ? whereText() : "", project + (s && s.branch ? " · " + s.branch : ""), s ? s.model : "", curMode ? "Mode: " + codeModeLabel(curMode) : "", s && s.cSats ? Number(s.cSats).toLocaleString() + " cSats so far" : ""].filter(Boolean);
      document.getElementById("csMeta").textContent = bits.join(" · ");
      var allowed = document.getElementById("csAllowed");
      var labels = s && s.allowances ? s.allowances : [];
      allowed.textContent = labels.length ? "Allowed this session without asking: " + labels.join(", ") : "";
      allowed.hidden = !labels.length;
      var drive = canDrive() && !!cs.snap;
      renderCheckout(s || cs.summary, drive && !isActive());
      var mode = document.getElementById("csMode");
      mode.hidden = !drive;
      if (drive) {
        var cur = s.mode;
        var opts = newerMac() ? CODE_MODES.concat(CODE_MORE_MODES) : CODE_MODES;
        mode.innerHTML = opts.map(function(o) { return '<option value="' + escapeHtml(o[0]) + '"' + (o[0] === cur ? " selected" : "") + ' title="' + escapeHtml(o[2]) + '">' + escapeHtml(o[1]) + "</option>"; }).join("") +
          (!newerMac() && cur === "auto" ? '<option value="auto" selected disabled>Auto</option>' : "") + (!newerMac() && cur === "full" ? '<option value="full" selected disabled>Full access</option>' : "");
        mode.disabled = cs.busy;
      }
      var active = isActive();
      document.getElementById("csStop").hidden = !(drive && active);
      document.getElementById("csUndo").hidden = !(drive && !active && lastTurnId());
    }
    /* "421 commits behind origin/main · Update", and "Restore session changes" when the Mac's folder lost them. */
    function renderCheckout(s, drive) {
      var co = s && s.checkout, lost = s && s.lostFiles ? s.lostFiles : 0;
      var text = [co ? co.behind.toLocaleString() + (co.behind === 1 ? " commit" : " commits") + " behind " + co.base : "", lost ? lost + (lost === 1 ? " file" : " files") + " of this session's changes are missing" : ""].filter(Boolean).join(" · ");
      var row = document.getElementById("csCheckout");
      row.hidden = !text;
      document.getElementById("csCheckoutText").textContent = text + (co && co.blocker && !lost ? " (" + co.blocker + ")" : "");
      var newer = !!(s && s.checkoutActions === true);
      var up = document.getElementById("csCheckoutUpdate");
      up.hidden = !(co && drive && newer);
      up.disabled = cs.busy || !!(co && co.blocker);
      up.title = co && co.blocker ? "Can't update: " + co.blocker : "Fast-forward the Mac's checkout to " + (co ? co.base : "its remote branch");
      var rs = document.getElementById("csRestore");
      rs.hidden = !(lost && drive && newer);
      rs.disabled = cs.busy;
    }
    function renderNote() {
      var note = codeMachineNote(cs.machine, true) || cs.error;
      if (cs.machine && !cs.summary && !cs.snap && !note) note = "This session isn't shared any more. Sessions show here when they were started from your phone or the web, or shared in the EdgeCoder app.";
      var el = document.getElementById("csNote");
      el.textContent = note || "";
      el.hidden = !note;
    }
    function renderComposer() {
      var input = document.getElementById("csInput"), send = document.getElementById("csSend");
      var drive = canDrive() && !!cs.snap;
      input.disabled = !drive;
      send.disabled = !drive || cs.busy;
      input.placeholder = !drive ? "Answer in the desktop app" : isActive() ? "Queue a message…" : "Message…";
      // Images need a Mac whose app takes them (it says so in the session summary).
      var imgs = drive && cs.snap.session.images === true;
      document.getElementById("csAttach").hidden = !drive;
      if (cs.imgs) cs.imgs.setEnabled(imgs && !cs.busy, drive && !imgs ? "Update the EdgeCoder app on this Mac to send it images." : "");
      document.getElementById("csWorking").textContent = cs.busy ? "Sending…" : sessionStatus() === "running" ? "Working…" : sessionStatus() === "waiting" ? "Waiting for your approval" : "";
    }
    /*
     * Where the thread goes after a redraw, like a chat: opening it shows the latest output; older
     * messages loaded above keep the reader's place ("keep"); new output is followed while the reader
     * was at the bottom (before the redraw), and also when a turn they just sent starts; a reader who
     * scrolled up is left where they are ("stay"). (The reply-start anchor used before stopped
     * following a long turn's output for a reader who sat at the bottom.)
     */
    function codeScrollAction(m) {
      if (m.first) return "bottom";
      if (m.keepOffset) return "keep";
      if (m.atBottom || (m.newRun && m.kick > 0)) return "bottom";
      return "stay";
    }
    function renderThread() {
      var box = document.getElementById("csMessages"), live = document.getElementById("csLive"), scroll = document.getElementById("csScroll");
      var atBottom = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 120;
      var before = scroll.scrollHeight;
      if (!cs.snap) {
        box.innerHTML = cs.summary || cs.machine ? '<div class="code-wait muted">' + escapeHtml(canDrive() && !cs.error ? "Loading…" : "No messages yet.") + "</div>" : "";
        live.innerHTML = "";
        document.getElementById("csOlder").hidden = true;
        return;
      }
      var list = allMessages();
      box.innerHTML = list.length ? list.map(messageHtml).join("") : '<div class="code-wait muted">No messages yet. Send the first one below.</div>';
      box.querySelectorAll("[data-sent-imgs]").forEach(function(el) { imageAttachShow(el, cs.shown[el.getAttribute("data-sent-imgs")]); });
      var snap = cs.snap, html = "";
      if (snap.running) {
        var run = splitReply(snap.running.text, snap.running.answerAt, snap.running.steps, true);
        html += '<article class="cmsg sleek-msg assistant running"><div class="cmsg-head msg-head"><span class="who">EdgeCoder</span></div>' + (snap.pending.length || !(snap.running.steps || []).length ? '<div class="working"><span class="loading-spinner sm"></span>' + escapeHtml(snap.pending.length ? "Waiting for your approval" : "Working…") + "</div>" : "") +
          workHtml(snap.running.steps, run.notes, "steps-run-" + snap.running.turnId, true, 0, run.live) + (run.answer.trim() ? '<div class="msg-body">' + renderMarkdown(run.answer) + "</div>" : "") + "</article>";
      }
      snap.queue.forEach(function(q) {
        html += '<div class="queued"><div class="q-text"><span class="q-label">Queued</span>' + escapeHtml(q.text) + "</div>" + (canDrive() ? '<button type="button" class="sm ghost" data-unqueue="' + escapeHtml(q.id) + '" aria-label="Remove queued message">' + CODE_ICONS.x + "</button>" : "") + "</div>";
      });
      snap.pending.forEach(function(p) { html += approvalHtml(p); });
      if (awaitingPlan() && canDrive()) html += planHtml();
      html += fallbackHtml();
      live.innerHTML = html;
      // Earlier messages come from the account's copy (never from the Mac).
      document.getElementById("csOlder").hidden = !cs.more;
      if (!cs.follow) cs.follow = streamScroller(scroll, document.querySelector("#codeSession .composer-inner"));
      var runId = snap.running ? String(snap.running.turnId || "run") : null;
      var act = codeScrollAction({ first: cs.first, keepOffset: cs.keepOffset, atBottom: atBottom, newRun: !!runId && runId !== cs.followRun, kick: cs.kick });
      cs.followRun = runId;
      if (act === "bottom") cs.follow.toBottom();
      else if (act === "keep") scroll.scrollTop = scroll.scrollHeight - before + scroll.scrollTop;
      else cs.follow.sync();
      cs.keepOffset = false;
      cs.first = false;
    }
    /* Above the composer: the files this session changed ("Changes · 3 files"), newest turn first on click. */
    function renderSummary() {
      var files = {}, n = 0, latest = null;
      allMessages().forEach(function(m) { if (m.turnId && !m.undone && m.changedFiles && m.changedFiles.length) { latest = m.turnId; m.changedFiles.forEach(function(f) { if (!files[f]) { files[f] = 1; n++; } }); } });
      document.getElementById("csSummary").innerHTML = n ? '<button type="button" class="summary-chip" data-show-changes="' + escapeHtml(latest) + '">' + CODE_ICONS.file + "<span>Changes</span><span class=\"n\">\u00B7 " + escapeHtml(n === 1 ? "1 file" : n + " files") + "</span></button>" : "";
    }
    /* The "N running tasks" link above the composer (pages/background-tasks.ts): the snapshot's tasks. */
    function renderTasks() { if (cs.tasks) cs.tasks.set(cs.snap && canDrive() ? cs.snap.tasks || [] : [], cs.snap && cs.snap.now); }
    function render() { renderHead(); renderNote(); renderThread(); renderSummary(); renderComposer(); renderTasks(); }

    /* What changed decides what's redrawn (polls that bring nothing new leave the page alone, selection included). */
    function paint() {
      var sig = JSON.stringify([cs.snap && Object.assign({}, cs.snap, { now: 0 }), cs.older.length, cs.more, cs.busy, cs.error, cs.machine && [cs.machine.online, cs.machine.controls, cs.machine.name], cs.summary]);
      if (sig === cs.sig) return;
      cs.sig = sig;
      render();
    }

    async function refreshMachine() {
      var machines = await codeMachines();
      cs.machine = machines.find(function(m) { return m.agentId === cs.agentId; }) || null;
      cs.summary = cs.machine ? cs.machine.sessions.find(function(s) { return s.sessionId === cs.sessionId; }) || null : null;
      var mSig = cs.summary ? [cs.summary.updatedAtMs, cs.summary.status, cs.summary.pendingApprovals].join("|") : "";
      var changed = mSig !== cs.mSig;
      cs.mSig = mSig;
      return changed;
    }
    /* The account's copy: shown at once, whether or not the Mac is online (it adds live state after). */
    async function refreshAccount() {
      try {
        var a = await codeAccount(cs.agentId, cs.sessionId);
        cs.acct = a.tail || [];
        if (cs.more === null || !cs.older.length) cs.more = !!a.more;
        // Until the Mac answers (or while it's away), the account's copy is the session.
        if (!cs.snap || !(cs.machine && cs.machine.online)) cs.snap = Object.assign({}, a, { tail: [] });
        cs.error = "";
        openWebTurnsSoon();
      } catch (err) {
        if (!cs.snap) cs.error = codeErrorText(err);
      }
    }
    async function refreshSnapshot() {
      try {
        cs.snap = await codeCommand(cs.agentId, "snapshot", { sessionId: cs.sessionId });
        cs.error = "";
        openWebTurnsSoon();
      } catch (err) {
        cs.error = codeErrorText(err);
        if (err.code === "no_such_session") cs.snap = null;
      }
    }
    async function tick() {
      clearTimeout(cs.timer);
      if (!document.hidden) {
        try {
          var changed = await refreshMachine();
          // The account's copy first (at once), then the Mac's live state when it's online.
          if (!cs.snap || changed || cs.kick > 0 || !(cs.machine && cs.machine.online)) { await refreshAccount(); paint(); }
          if (cs.machine && cs.machine.online && canDrive() && (cs.kick > 0 || isActive() || changed || !cs.snap || cs.snap.session.accountCopy)) await refreshSnapshot();
          else if (!canDrive()) cs.error = "";
        } catch (err) {
          if (err.code === "not_authenticated") { location.href = "/portal"; return; }
          cs.error = codeErrorText(err);
        }
        if (cs.kick > 0) cs.kick--;
        paint();
      }
      cs.timer = setTimeout(tick, document.hidden ? 15000 : isActive() || cs.kick > 0 ? 2500 : 6000);
    }

    /* One write: then a fresh snapshot, and a few fast polls so the turn shows up. */
    async function act(done, action, args) {
      if (cs.busy) return false;
      cs.busy = true;
      paint();
      var ok = false;
      try {
        await codeCommand(cs.agentId, action, Object.assign({ sessionId: cs.sessionId }, args || {}));
        if (done) showToast(done);
        ok = true;
        cs.kick = 4;
        await refreshSnapshot();
      } catch (err) {
        showToast(codeErrorText(err), true);
      } finally {
        cs.busy = false;
        paint();
      }
      clearTimeout(cs.timer);
      cs.timer = setTimeout(tick, 1500);
      return ok;
    }
    async function sendMessage() {
      var input = document.getElementById("csInput");
      var text = input.value.trim();
      var images = cs.imgs && cs.snap && cs.snap.session.images === true ? cs.imgs.items() : [];
      if ((!text && !images.length) || cs.busy || !canDrive()) return;
      if (!text) text = images.length === 1 ? "See the attached image." : "See the attached images.";
      text = text.slice(0, 32000);
      var args = { text: text };
      if (images.length) args.attachments = cs.imgs.payload();
      // An encrypted session no Mac runs: a web turn, when the portal says the web can send one.
      if (sealedAway() && cs.snap.session.e2eWeb === true) {
        if (images.length) { showToast("Images can't go to an encrypted session from the web.", true); return; }
        if (!webCanSeal()) { showToast("This browser can't send to an encrypted session.", true); return; }
        var history = webTurnHistory(text), turn = webTurnNew();
        args.webTurn = { turnKid: turn.kid, turnKey: turn.raw, history: history };
      }
      if (await act(isActive() ? "Queued" : "", "message", args)) {
        if (images.length) { cs.sent.push({ text: text, images: images }); cs.imgs.clear(); }
        input.value = "";
        grow();
        cs.first = true;
        paint();
      }
    }
    async function loadOlder() {
      var list = allMessages();
      if (!list.length || cs.busy) return;
      var btn = document.getElementById("csOlder");
      btn.disabled = true;
      try {
        var page = await codeAccount(cs.agentId, cs.sessionId, list[0].id);
        cs.older = (page.items || []).concat(cs.older);
        openWebTurnsSoon();
        cs.more = !!page.more;
        cs.keepOffset = true;
        paint();
      } catch (err) {
        showToast(codeErrorText(err), true);
      } finally {
        btn.disabled = false;
      }
    }
    async function loadChanges(turnId, details) {
      if (cs.changes[turnId]) return;
      var body = details.querySelector(".chg-body");
      body.innerHTML = '<div class="muted u-fs-12"><span class="loading-spinner sm"></span> Loading…</div>';
      try {
        cs.changes[turnId] = codeChangesHtml(await codeCommand(cs.agentId, "changes", { sessionId: cs.sessionId, turnId: turnId }));
      } catch (err) {
        body.innerHTML = '<div class="callout danger u-fs-12">' + escapeHtml(codeErrorText(err)) + "</div>";
        return;
      }
      body.innerHTML = cs.changes[turnId];
    }
    function grow() {
      var el = document.getElementById("csInput");
      el.style.height = "auto";
      el.style.height = Math.min(el.scrollHeight, window.innerHeight * 0.4) + "px";
    }

    function initSession(agentId, sessionId) {
      cs.agentId = agentId;
      cs.sessionId = sessionId;
      document.getElementById("codeSession").hidden = false;
      var thread = document.getElementById("csScroll");
      document.getElementById("csSummary").addEventListener("click", function(e) {
        var b = e.target.closest && e.target.closest("[data-show-changes]");
        var d = b && thread.querySelector('details.chg-d[data-turn="' + CSS.escape(b.getAttribute("data-show-changes")) + '"]');
        if (!d) return;
        d.open = true;
        d.scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
      });
      // <details> toggles don't bubble: listen in the capture phase and remember each one's state across redraws.
      thread.addEventListener("toggle", function(e) {
        var d = e.target;
        if (!d || !d.getAttribute || !d.getAttribute("data-key")) return;
        cs.open[d.getAttribute("data-key")] = d.open;
        if (d.open && d.getAttribute("data-turn")) loadChanges(d.getAttribute("data-turn"), d);
      }, true);
      thread.addEventListener("click", function(e) {
        var t = e.target.closest && e.target.closest("[data-approve],[data-allow-session],[data-deny],[data-plan],[data-unqueue],[data-try-fallback]");
        if (!t || cs.busy) return;
        if (t.hasAttribute("data-try-fallback")) {
          // The Mac sends its own full copy of the message (again); the text here is only a stand-in.
          var o = fallbackOffer();
          if (o && o.newer) act("", "message", { text: (o.text || "Try again").slice(0, 32000), model: "network/" + o.model, again: true }).then(function(ok) { if (ok) { cs.first = true; paint(); } });
        } else if (t.hasAttribute("data-approve")) act("Allowed", "approve", { callId: t.getAttribute("data-approve"), approved: true });
        else if (t.hasAttribute("data-allow-session")) act("Allowed for this session", "approve", { callId: t.getAttribute("data-allow-session"), approved: true, scope: "session" });
        else if (t.hasAttribute("data-deny")) act("Denied", "approve", { callId: t.getAttribute("data-deny"), approved: false });
        else if (t.hasAttribute("data-plan")) act("Plan approved", "plan", { mode: t.getAttribute("data-plan") === "auto-edits" ? "auto-edits" : "ask" });
        else act("Removed from the queue", "unqueue", { queuedId: t.getAttribute("data-unqueue") });
      });
      document.getElementById("csOlder").addEventListener("click", loadOlder);
      document.getElementById("csSend").addEventListener("click", sendMessage);
      document.getElementById("csStop").addEventListener("click", function() { act("Stopping", "cancel"); });
      document.getElementById("csCheckoutUpdate").addEventListener("click", function() { act("Updated", "update_checkout"); });
      document.getElementById("csRestore").addEventListener("click", function() { act("Restored", "restore_changes"); });
      document.getElementById("csUndo").addEventListener("click", function() {
        var turn = lastTurnId();
        if (!turn || !confirm("Undo the last turn? Files it changed go back to how they were before it.")) return;
        act("Undone", "undo", { turnId: turn });
      });
      document.getElementById("csRefresh").addEventListener("click", function() { cs.kick = 1; tick(); });
      var fullDialog = document.getElementById("csFullDialog");
      document.getElementById("csMode").addEventListener("change", function(e) {
        var v = e.target.value;
        if (v === "ask" || v === "auto-edits" || v === "plan" || (v === "auto" && newerMac())) act("Mode: " + codeModeLabel(v), "settings", { mode: v });
        // Full access: only after the confirm dialog (the Mac refuses it without confirmFull).
        else if (v === "full" && newerMac()) { fullDialog.returnValue = ""; fullDialog.showModal(); }
      });
      fullDialog.addEventListener("close", function() {
        if (fullDialog.returnValue === "full") act("Mode: Full access", "settings", { mode: "full", confirmFull: true });
        else { cs.sig = ""; paint(); }
      });
      // A task's stop goes to the Mac (or the cloud) like Stop; a helper's transcript lines come with the snapshot.
      cs.tasks = bgTasks({
        prefix: "cs",
        onStop: function(t) { return act("Stopping", "stop_task", { taskId: t.id }); },
        loadLog: function(t) { return Promise.resolve(t.log || []); },
      });
      var input = document.getElementById("csInput");
      cs.imgs = imageAttach({ input: input, drop: document.querySelector("#codeSession .composer"), tray: document.getElementById("csImgs"), button: document.getElementById("csAttach"), file: document.getElementById("csFile") });
      cs.imgs.setEnabled(false, "");
      input.addEventListener("input", grow);
      input.addEventListener("keydown", function(e) { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendMessage(); } });
      document.addEventListener("visibilitychange", function() { if (!document.hidden) tick(); });
      render();
      tick();
    }
`;
