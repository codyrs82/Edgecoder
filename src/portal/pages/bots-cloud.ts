// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * The bots page's cloud bot parts (pages/bots.ts; docs/cloud-bots.md): the fields a cloud bot has
 * in New bot and Edit, and the script that fills and reads them.
 */

/**
 * A cloud bot's own fields (New bot and Edit, prefixed so the two forms' ids differ): compute, web,
 * a UTC schedule, and GitHub (repository and triggers). The repository is picked from the ones the
 * account's GitHub connection can read (GET /portal/api/code/cloud/repos, newest push first), or
 * typed; bits use that connection, so there is no token field. A token stored on an older bit keeps
 * working (an update without `github.token` keeps it).
 */
export function CLOUD_FIELDS(p: string): string {
  return `
            <label>Compute<select name="cloudCompute" id="${p}CloudCompute"><option value="auto">Auto: my machines first, then the network</option></select><span class="hint">Your own machines are free; the network is billed in cSats.</span></label>
            <label class="check"><input type="checkbox" name="cloudWeb" checked />Search the web (billed per search and page)</label>
            <div><span class="u-fs-12">Schedule (UTC)</span>
              <div class="sched">
                <select name="cloudSchedKind" id="${p}CloudSched" aria-label="Schedule"><option value="">No schedule: messages and triggers only</option><option value="every">Every …</option><option value="daily">Daily at … (UTC)</option></select>
                <input name="cloudEvery" type="number" min="15" max="10080" step="5" value="60" aria-label="Every how many minutes" />
                <input name="cloudDaily" type="time" value="09:00" aria-label="Time of day, UTC" />
              </div>
            </div>
            <label>GitHub repository (optional)<input name="cloudRepo" list="${p}RepoList" maxlength="140" placeholder="Search your repositories, or type owner/repo" autocomplete="off" spellcheck="false" /><span class="hint" id="${p}CloudGhHint">Uses your GitHub connection. Read files, comment, and open pull requests from a new branch.</span></label>
            ${REPO_PICKER(p)}
            <fieldset class="u-m-0" id="${p}CloudTriggers" disabled><legend>GitHub triggers</legend>
              <span class="hint" id="${p}CloudTriggersHint">Add a repository to use triggers</span>
              <label class="trig"><input type="checkbox" name="cTrigPr" />PR opened by others</label>
              <label class="trig"><input type="checkbox" name="cTrigCi" />CI failed</label>
              <label class="trig"><input type="checkbox" name="cTrigIssue" />Issue labeled<input name="cTrigIssueLabel" class="trig-label" maxlength="50" placeholder="bot" aria-label="Issue label" /></label>
            </fieldset>`;
}

/** The repository list for a form's repository inputs, and the GitHub connection line (Connect GitHub when there's none). */
export function REPO_PICKER(p: string): string {
  return `<datalist id="${p}RepoList"></datalist><div class="hint" id="${p}GhState" hidden><span id="${p}GhStateText"></span> <button type="button" class="sm" data-gh-connect hidden>Connect GitHub</button></div>`;
}

/** Plain JS for the page (String.raw keeps its backslashes); uses the page's api, escapeHtml, setText, listState and state. */
export const CLOUD_BOTS_PAGE_JS = String.raw`
    /* The compute picker for cloud bots: Auto, then your machines' models (free) and the network's. */
    var computeOptionsCache = null;
    async function loadCloudCompute(selectId, selected) {
      var sel = document.getElementById(selectId);
      function fill(list) {
        var opts = [["auto", "Auto: my machines first, then the network"]];
        list.forEach(function(o) {
          if (!o.compute || (o.group !== "mine" && o.group !== "network")) return;
          if (o.group === "network" && o.compute.computeClass && o.compute.computeClass !== "any") return;
          var v = (o.group === "mine" ? "mine:" : "network:") + o.compute.model;
          if (!opts.some(function(x) { return x[0] === v; })) opts.push([v, o.label + (o.community ? " · Community" : "") + (o.detail ? " · " + o.detail : ""), o.community === true]);
        });
        if (selected && !opts.some(function(x) { return x[0] === selected; })) opts.push([selected, selected.replace(/^mine:/, "My machines · ").replace(/^network:/, "Network · ")]);
        sel.innerHTML = opts.map(function(o) { return '<option value="' + escapeHtml(o[0]) + '"' + (o[2] ? ' data-community="1"' : "") + (o[0] === selected ? " selected" : "") + ">" + escapeHtml(o[1]) + "</option>"; }).join("");
        sel.dataset.prev = sel.value;
      }
      // A community model (a host added it, EdgeCoder hasn't reviewed it) asks first while the account's setting is off.
      if (!sel.dataset.communityAsk) {
        sel.dataset.communityAsk = "1";
        sel.addEventListener("change", async function() {
          var opt = sel.options[sel.selectedIndex];
          if (opt && opt.dataset.community && !(await askCommunityModel(sel.value.replace(/^network:/, "")))) { sel.value = sel.dataset.prev || "auto"; return; }
          sel.dataset.prev = sel.value;
        });
      }
      fill(computeOptionsCache || []);
      if (computeOptionsCache) return;
      try { var r = await api("/portal/api/compute/options", { method: "GET", headers: {} }); computeOptionsCache = r.options || []; fill(computeOptionsCache); } catch {}
    }
    /* The repositories the account's GitHub connection can read (newest push first), once per page. */
    var repoListCache = null;
    async function loadRepoList(p) {
      var line = document.getElementById(p + "GhState"), text = document.getElementById(p + "GhStateText"), btn = line.querySelector("[data-gh-connect]");
      if (!repoListCache) {
        repoListCache = api("/portal/api/code/cloud/repos", { method: "GET", headers: {} }).then(function(r) { return { repos: r.repos || [] }; }, function(e) { return { repos: [], error: String((e && e.message) || e) }; });
      }
      var r = await repoListCache;
      document.getElementById(p + "RepoList").innerHTML = r.repos.map(function(x) { return '<option value="' + escapeHtml(x.fullName) + '">' + (x.private ? "Private" : "") + "</option>"; }).join("");
      var noGh = r.error === "no_token";
      line.hidden = !r.error;
      btn.hidden = !noGh;
      text.textContent = noGh ? "GitHub isn't connected: connect it to pick a repository and let bits use it." : r.error === "github_off" ? "GitHub isn't set up on this server." : r.error ? "Couldn't list your repositories; type owner/repo." : "";
      if (noGh) repoListCache = null;
    }
    document.addEventListener("click", async function(e) {
      var b = e.target && e.target.closest && e.target.closest("[data-gh-connect]");
      if (!b) return;
      b.disabled = true;
      try { var res = await api("/auth/oauth/github/connect", { method: "POST", body: JSON.stringify({}) }); location.href = res.authorizeUrl; }
      catch (err) { b.disabled = false; showToast("Couldn't start: " + String((err && err.message) || err), true); }
    });
    /* Cloud fields (prefix bn or bpe): what's enabled follows the repository and the server's GitHub setup. */
    function cloudFieldsChanged(f, p) {
      var kind = f.cloudSchedKind.value;
      f.cloudEvery.hidden = kind !== "every";
      f.cloudDaily.hidden = kind !== "daily";
      var gh = listState.cloudGithub || (state.bot && state.bot.cloud && state.bot.cloud.github ? state.bot.cloud.github.available : false);
      var hasRepo = !!f.cloudRepo.value.trim();
      f.cloudRepo.disabled = !gh;
      document.getElementById(p + "CloudTriggers").disabled = !hasRepo || !gh;
      document.getElementById(p + "CloudTriggersHint").hidden = hasRepo && gh;
      setText(p + "CloudTriggersHint", gh ? "Add a repository to use triggers" : "GitHub for cloud bits isn't set up on this server yet.");
    }
    /* GitHub: the repository and triggers. Never a token: bits use the account's GitHub connection, and
       leaving github.token out keeps a token an older bit already has. */
    function cloudSpec(f) {
      var bot = { compute: f.cloudCompute.value || "auto", web: !!f.cloudWeb.checked };
      var kind = f.cloudSchedKind.value;
      bot.schedule = kind === "every" ? { everyMinutes: Number(f.cloudEvery.value) } : kind === "daily" ? { dailyAtUtc: f.cloudDaily.value } : null;
      var repo = f.cloudRepo.value.trim();
      if (repo) {
        var tr = [];
        if (f.cTrigPr.checked) tr.push({ kind: "pr_opened" });
        if (f.cTrigCi.checked) tr.push({ kind: "ci_failed" });
        if (f.cTrigIssue.checked) tr.push({ kind: "issue_labeled", label: f.cTrigIssueLabel.value.trim() || "bot" });
        bot.github = { repo: repo.replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/i, "").replace(/\/+$/, ""), triggers: tr };
      } else bot.github = null;
      return bot;
    }
    function cloudCheck(f) {
      if (f.cloudSchedKind.value === "every" && !(Number(f.cloudEvery.value) >= 15)) return "A schedule runs at most every 15 minutes.";
      if (f.cloudSchedKind.value === "daily" && !/^\d\d:\d\d$/.test(f.cloudDaily.value)) return "Pick a time of day (UTC).";
      var repo = f.cloudRepo.value.trim();
      repo = repo.replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/i, "").replace(/\/+$/, "");
      if (repo && !/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/.test(repo)) return "The repository is owner/repo.";
      return "";
    }
    /* Edit: a cloud bot's settings into the form (a stored token is never sent back; it's kept). */
    function fillCloudEdit(b, f) {
        var c = b.cloud || {};
        loadCloudCompute("bpeCloudCompute", c.compute || "auto");
        f.cloudWeb.checked = c.web !== false;
        var s = c.schedule || null;
        f.cloudSchedKind.value = s && s.everyMinutes ? "every" : s && s.dailyAtUtc ? "daily" : "";
        if (s && s.everyMinutes) f.cloudEvery.value = s.everyMinutes;
        if (s && s.dailyAtUtc) f.cloudDaily.value = s.dailyAtUtc;
        var g = c.github || null, trig = (g && g.triggers) || [];
        f.cloudRepo.value = g ? g.repo : "";
        setText("bpeCloudGhHint", g && g.hasToken ? "This bit keeps the GitHub token it was given. Read files, comment, and open pull requests from a new branch." : "Uses your GitHub connection. Read files, comment, and open pull requests from a new branch.");
        loadRepoList("bpe");
        function has(k) { return trig.find(function(t) { return t.kind === k && t.enabled; }); }
        f.cTrigPr.checked = !!has("pr_opened"); f.cTrigCi.checked = !!has("ci_failed"); f.cTrigIssue.checked = !!has("issue_labeled");
        f.cTrigIssueLabel.value = has("issue_labeled") ? has("issue_labeled").label || "" : "";
        f.budgetCSatsPerRun.value = c.limits ? c.limits.budgetCSatsPerRun : "";
        f.maxRunsPerDay.value = b.maxRunsPerDay;
        f.budgetCSatsPerDay.value = b.budgetCSatsPerDay == null ? "" : b.budgetCSatsPerDay;
    }
`;
