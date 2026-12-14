// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * The Code page's list (/portal/code): the account's sessions in one list, newest first, and New
 * session. Sessions are account items: where one runs (a desktop app, or the cloud) is behind the
 * scenes and never named here. Plain browser JS included in pages/code.ts; every value from a Mac
 * reaches innerHTML only through escapeHtml.
 */
export const CODE_LIST_JS = String.raw`
    var listState = { machines: [], timer: null, newChoices: [] };

    function sessionRowHtml(r) {
      var s = r.s, chip = codeStatusChip(s.status);
      var sub = [r.project, codeAgo(s.updatedAtMs), s.mode ? codeModeLabel(s.mode) : "", s.pendingApprovals ? (s.pendingApprovals === 1 ? "1 approval waiting" : s.pendingApprovals + " approvals waiting") : "", s.startedFrom === "phone" ? "Started from your phone or the web" : ""].filter(Boolean).join(" · ");
      return '<a class="cs-row" href="' + codeHref(r.m.agentId, s.sessionId) + '"><span class="cs-row-text"><span class="cs-row-title">' + escapeHtml(s.title || "Untitled session") + '</span><span class="cs-row-sub">' + escapeHtml(sub) + '</span></span><span class="chip tone-' + chip.tone + '">' + escapeHtml(chip.text) + "</span></a>";
    }

    /* Every session once (whichever machine, or the cloud, reports it), newest first. */
    function codeSessionRows(machines) {
      var seen = {}, rows = [];
      machines.forEach(function(m) {
        (m.sessions || []).forEach(function(s) {
          if (!s || seen[s.sessionId]) return;
          seen[s.sessionId] = true;
          var p = (m.projects || []).find(function(x) { return x.projectId === s.projectId; });
          rows.push({ m: m, s: s, project: (p && p.name) || s.projectName || "" });
        });
      });
      return rows.sort(function(a, b) { return (b.s.updatedAtMs || 0) - (a.s.updatedAtMs || 0); });
    }

    /*
     * Where a new session can start: the cloud (a GitHub repository, or none), or a project an attached
     * desktop app trusts. Nobody picks a computer (src/portal/run-routing.ts): a project on several
     * connected desktops runs on the most recently active one that has it.
     */
    function codeNewChoices(machines) {
      var out = [], seen = {};
      machines.forEach(function(m) {
        if (isCloudSessions(m)) { out.unshift({ value: "cloud", agentId: m.agentId, label: "The cloud: a GitHub repository, or none" }); return; }
        if (!m.online || m.controls !== "on") return;
        (m.projects || []).forEach(function(p) {
          var key = (p.name + "\u0000" + (p.parent || "")).toLowerCase();
          var c = { value: "p|" + key, agentId: m.agentId, projectId: p.projectId, at: m.updatedAtMs || 0, label: p.name + (p.parent ? " (" + p.parent + ")" : "") };
          if (seen[key]) { if (c.at > seen[key].at) { seen[key].agentId = c.agentId; seen[key].projectId = c.projectId; seen[key].at = c.at; } return; }
          seen[key] = c;
          out.push(c);
        });
      });
      return out;
    }

    function codeListHtml(machines) {
      var rows = codeSessionRows(machines);
      var notes = [];
      machines.forEach(function(m) { var n = (m.sessions || []).length ? codeMachineNote(m) : null; if (n && notes.indexOf(n) === -1) notes.push(n); });
      var head = notes.map(function(n) { return '<div class="callout info cm-note" role="status">' + escapeHtml(n) + "</div>"; }).join("");
      if (!rows.length) return head + '<div class="code-empty"><div class="empty-icon">' + CODE_ICONS.code + '</div><h3>No sessions yet</h3><p>Start one with New session, or chat in the Code view of the EdgeCoder app.</p></div>';
      return head + '<div class="cs-rows">' + rows.map(sessionRowHtml).join("") + "</div>";
    }

    async function showList() {
      document.getElementById("codeList").hidden = false;
      var box = document.getElementById("codeMachines");
      try {
        var machines = await codeMachines();
        listState.machines = machines;
        listState.newChoices = codeNewChoices(machines);
        document.getElementById("codeNewBtn").hidden = !listState.newChoices.length;
        box.innerHTML = codeListHtml(machines);
      } catch (err) {
        if (err.code === "not_authenticated") { location.href = "/portal"; return; }
        box.innerHTML = '<div class="callout danger" role="alert">Couldn\'t load your sessions. ' + escapeHtml(codeErrorText(err)) + "</div>";
      }
      clearTimeout(listState.timer);
      listState.timer = setTimeout(function() { if (!document.hidden) showList(); else listState.timer = setTimeout(showList, 15000); }, 15000);
    }

    function newChoice() {
      var v = document.getElementById("cnProject").value;
      return listState.newChoices.find(function(c) { return c.value === v; }) || null;
    }
    function syncNewForm() {
      var c = newChoice(), cloud = !!c && c.value === "cloud";
      document.getElementById("cnRepoRow").hidden = !cloud;
      document.getElementById("cnRepo").required = false;
      document.getElementById("cnBranchRow").hidden = !cloud;
      document.getElementById("cnWhere").textContent = cloud ? "Runs in the cloud. With a repository, its changes go to an edgecoder/cloud/… branch you can pull." : "Runs on a connected desktop app that has this project. Everything it changes stays there.";
    }
    /* New session: a GitHub repository or a trusted project, and a mode (Auto and Full access are switched on in the session). */
    function openNew() {
      if (!listState.newChoices.length) return;
      var f = document.getElementById("cnForm");
      f.reset();
      document.getElementById("cnProject").innerHTML = listState.newChoices.map(function(c) { return '<option value="' + escapeHtml(c.value) + '">' + escapeHtml(c.label) + "</option>"; }).join("");
      document.getElementById("cnMode").innerHTML = CODE_MODES.map(function(o) { return '<option value="' + escapeHtml(o[0]) + '">' + escapeHtml(o[1] + ": " + o[2]) + "</option>"; }).join("");
      syncNewForm();
      document.getElementById("cnError").hidden = true;
      document.getElementById("cnDialog").showModal();
    }
    async function createSession(e) {
      e.preventDefault();
      var f = document.getElementById("cnForm"), btn = document.getElementById("cnSave");
      var choice = newChoice();
      if (!choice) return;
      var cloudNew = choice.value === "cloud";
      var args = cloudNew ? { mode: f.mode.value } : { projectId: choice.projectId, mode: f.mode.value };
      if (cloudNew && f.repo.value.trim()) args.repo = f.repo.value.trim();
      if (cloudNew && args.repo && f.branch.value.trim()) args.branch = f.branch.value.trim();
      var title = f.title.value.trim();
      if (title) args.title = title.slice(0, 120);
      btn.disabled = true;
      btn.textContent = "Starting…";
      try {
        var r = cloudNew ? await codeCloudCreate(args) : await codeCommand(choice.agentId, "create", args);
        if (!r || !r.sessionId) throw codeErr("bad_request", "The session didn't say it started.");
        if (r.titleKept === false) {
          // End-to-end encrypted: the portal keeps no title in the clear (docs/chat-e2e.md).
          var note = document.getElementById("cnError");
          note.textContent = "Started. Name encrypted sessions in the app.";
          note.hidden = false;
          await new Promise(function(res) { setTimeout(res, 1500); });
        }
        location.href = codeHref(choice.agentId, r.sessionId);
      } catch (err) {
        var el = document.getElementById("cnError");
        el.textContent = codeErrorText(err);
        el.hidden = false;
      } finally {
        btn.disabled = false;
        btn.textContent = "Start session";
      }
    }

    function initList() {
      document.getElementById("codeNewBtn").addEventListener("click", openNew);
      document.getElementById("cnProject").addEventListener("change", syncNewForm);
      document.getElementById("codeRefresh").addEventListener("click", showList);
      document.getElementById("cnCancel").addEventListener("click", function() { document.getElementById("cnDialog").close(); });
      document.getElementById("cnForm").addEventListener("submit", createSession);
      showList();
    }
`;
