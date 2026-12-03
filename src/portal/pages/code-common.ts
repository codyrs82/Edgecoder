// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * The Code page's shared browser helpers (pages/code.ts): the relay calls and the words for its
 * answers. Plain JS included in the page script; it uses the shell's escapeHtml and showToast.
 *
 * Every call goes to the same portal routes the iPhone app's Code mode uses (routes/code.ts):
 *   GET  /portal/api/code/machines             the account's machines, projects and sessions
 *   POST /portal/api/code/:agentId/commands    { action, ...args } -> 202 { commandId }
 *   GET  /portal/api/code/commands/:commandId  polled until done, failed or expired
 * The portal takes the account from the session; the coordinator and the Mac check it again.
 */
export const CODE_COMMON_JS = String.raw`
    var CODE_WORDS = {
      not_authenticated: "Your session ended. Sign in again.",
      agent_not_connected: "Waiting for your Mac: open the EdgeCoder app on it to continue.",
      coordinator_unreachable: "Couldn't reach the network just now. Try again in a moment.",
      relay_off: "Code from your phone is off on this Mac. Turn it on in the EdgeCoder app: Settings, Code from your phone, On.",
      view_only: "This Mac shares its sessions as View only. To reply from here, set Code from your phone to On in the EdgeCoder app's Settings.",
      not_your_machine: "That Mac isn't one of yours.",
      not_this_account: "The account signed in on that Mac isn't this one.",
      rate_limited: "Too many requests at once. Try again in a few minutes.",
      agent_rate_limited: "Your Mac is taking a short break from remote requests. Try again in a few minutes.",
      no_such_session: "That session isn't on this Mac any more, or it's no longer shared.",
      no_such_project: "That project isn't trusted on this Mac.",
      auto_on_mac: "Auto mode is turned on from the Mac.",
      approve_on_mac: "This command is too long to check here. Approve it on the Mac.",
      no_pending_approval: "That approval was already answered or the turn ended.",
      checkpoint_gone: "That turn's checkpoint is gone (the app restarted).",
      unknown_command: "Your Mac didn't answer. Is the EdgeCoder app running?",
      expired: "Your Mac didn't answer. Is the EdgeCoder app running?",
      timed_out: "Your Mac didn't answer in time.",
      bad_request: "That request wasn't valid."
    };
    function codeErr(code, message) { var e = new Error(message || CODE_WORDS[code] || code || "Something went wrong"); e.code = code || ""; return e; }
    function codeErrorText(err) { var c = err && err.code; return (c && CODE_WORDS[c]) || String((err && err.message) || err); }

    /* fetch with the error code and message kept (the shell's api() keeps only the code). */
    async function codeFetch(path, body) {
      var res = await fetch(path, body === undefined ? { credentials: "include" } : { method: "POST", credentials: "include", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      var j = null;
      try { j = await res.json(); } catch (_e) { j = null; }
      if (!res.ok) throw codeErr((j && j.error) || String(res.status), j && j.message);
      return j || {};
    }
    function codeMachines() { return codeFetch("/portal/api/code/machines").then(function(r) { return r.machines || []; }); }
    /* Sessions started in the cloud are listed under this "machine" (they belong to no Mac). */
    var CLOUD_SESSIONS_AGENT = "cloud-workspaces";
    function isCloudSessions(m) { return !!m && m.agentId === CLOUD_SESSIONS_AGENT; }
    /* Where a session's reply ran, as one neutral note (src/portal/run-routing.ts ranNote; never a machine's name). */
    function codeRanNote(m, machine, session) {
      if (!m || m.role !== "assistant") return "";
      var cloud = isCloudSessions(machine) || (machine && machine.hosting === "cloud") || (session && session.cloud === true) || m.ranIn === "cloud";
      return cloud ? "Ran in the cloud" : "Ran on Desktop";
    }
    /* A new cloud session from a GitHub repository: { sessionId } (routes/code.ts). */
    function codeCloudCreate(args) { return codeFetch("/portal/api/code/cloud/sessions", args); }

    /* One command to a Mac through the relay; its result is polled (~0.4 s, then slower, up to 30 s). */
    async function codeCommand(agentId, action, args) {
      var body = Object.assign({ action: action }, args || {});
      var r = await codeFetch("/portal/api/code/" + encodeURIComponent(agentId) + "/commands", body);
      if (!r.commandId) throw codeErr("bad_request", "Unexpected answer from the portal.");
      var end = Date.now() + 30000, wait = 400;
      while (Date.now() < end) {
        await new Promise(function(res) { setTimeout(res, wait); });
        wait = Math.min(1200, wait + 200);
        var s;
        try { s = await codeFetch("/portal/api/code/commands/" + encodeURIComponent(r.commandId)); }
        catch (err) { if (err.code === "unknown_command") throw err; continue; }
        if (s.status === "pending") continue;
        if (s.status === "done") return s.result;
        if (s.status === "expired") throw codeErr("expired");
        throw codeErr(s.error, s.message);
      }
      throw codeErr("timed_out");
    }

    /*
     * A session from the account's copy, at once (routes/code.ts GET /portal/api/code/sessions/:id/account):
     * no beforeId: the session with its newest messages ({ session, tail, more, ... }); beforeId: the
     * page before that message ({ items, more }). Nothing here waits on a Mac.
     */
    function codeAccount(agentId, sessionId, beforeId) {
      var q = "agentId=" + encodeURIComponent(agentId) + (beforeId ? "&beforeId=" + encodeURIComponent(beforeId) : "");
      return codeFetch("/portal/api/code/sessions/" + encodeURIComponent(sessionId) + "/account?" + q);
    }

    function codeHref(agentId, sessionId) { return "/portal/code/" + encodeURIComponent(agentId) + "/" + encodeURIComponent(sessionId); }
    function codeAgo(ms) {
      if (!ms) return "a while ago";
      var s = Math.max(0, Math.round((Date.now() - ms) / 1000));
      if (s < 60) return "just now";
      if (s < 3600) return Math.round(s / 60) + " min ago";
      if (s < 86400) return Math.round(s / 3600) + " h ago";
      return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });
    }
    function codeStatusChip(status) {
      if (status === "waiting") return { text: "Waiting for you", tone: "warn" };
      if (status === "running") return { text: "Working", tone: "accent" };
      return { text: "Idle", tone: "muted" };
    }
    var CODE_MODES = [["ask", "Manual", "Asks before every edit and command."], ["auto-edits", "Accept edits", "Edits files without asking; still asks before commands."], ["plan", "Plan", "Writes a plan first; nothing changes until you approve it."]];
    /* Newer Macs (a session with remoteModes) also take these from the session's owner; Full access asks to confirm first. */
    var CODE_MORE_MODES = [["auto", "Auto", "Runs safe commands and edits on its own; risky ones still ask."], ["full", "Full access", "Runs every command without asking, except hard refusals."]];
    function codeModeLabel(mode) {
      var all = CODE_MODES.concat(CODE_MORE_MODES);
      for (var i = 0; i < all.length; i++) if (all[i][0] === mode) return all[i][1];
      return mode || "";
    }
    /* Why a session can't be read or driven from here, in plain words (null: it can). Never names a machine:
       where a session runs is behind the scenes (it runs in the cloud when no desktop app is attached). */
    function codeMachineNote(m, inSession) {
      if (!m) return "This session isn't on your account any more.";
      if (isCloudSessions(m)) return null;
      // Never "offline": the server's status line for it (docs/cloud-workspaces.md), with when it was last heard.
      if (!m.online) {
        if (m.runner && m.runner.state === "cloud") return null;
        var line = (m.runner && m.runner.text) || "Runs when its computer is back";
        return line + (m.updatedAtMs ? " (last heard " + codeAgo(m.updatedAtMs) + ")" : "") + (inSession ? "." : "; what's below is from its last report.");
      }
      if (m.controls === "off") return "Code from your phone is off in the EdgeCoder desktop app running " + (inSession ? "this session" : "some sessions") + ". In the app, open Settings, Code from your phone, and choose On.";
      if (m.controls === "view") return (inSession ? "This session is" : "Some sessions are") + " shared View only. To read and reply here, set Code from your phone to On in the EdgeCoder desktop app's Settings.";
      return null;
    }
`;
