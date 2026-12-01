// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * The web's "N running tasks" link above the message box and its "Background tasks" sheet
 * (src/common/background-tasks.ts), for the chat page and a Code session page. The page hands it
 * the whole list each time (a `tasks` chunk of the chat stream; a Code session snapshot) and says
 * how to stop a task. Task text reaches innerHTML only through escapeHtml.
 *
 *   bgTasksHtml("cs")   the link and the <dialog>, placed just above the composer
 *   BG_TASKS_CSS        styles (in the page's nonce'd <style>)
 *   BG_TASKS_JS         bgTasks({prefix, onStop(task) -> Promise}) -> {set(tasks, serverNow)}
 */

export function bgTasksHtml(prefix: string): string {
  const p = prefix.replace(/[^a-z0-9]/gi, "");
  return `<button type="button" class="bgt-link" id="${p}TasksLink" aria-haspopup="dialog" hidden></button>
    <dialog class="bgt-sheet" id="${p}TasksDialog" aria-labelledby="${p}TasksTitle">
      <div class="bgt-head"><button type="button" class="bgt-x" id="${p}TasksClose" aria-label="Close">×</button><h3 id="${p}TasksTitle">Background tasks</h3></div>
      <label class="visually-hidden" for="${p}TasksFilter">Show</label>
      <select id="${p}TasksFilter" class="bgt-filter"><option value="running">Running</option><option value="finished">Finished</option></select>
      <ul class="bgt-cards" id="${p}TasksList"></ul>
    </dialog>`;
}

export const BG_TASKS_CSS = `
      .bgt-link { display:block; margin:0 0 6px 4px; padding:0; background:none; border:0; color:var(--accent); font-size:12px; cursor:pointer; }
      .bgt-link:hover { text-decoration:underline; }
      dialog.bgt-sheet { width:min(440px, calc(100vw - 32px)); max-height:min(70vh, 560px); border:1px solid var(--border-strong); border-radius:var(--radius-md); background:var(--bg-surface); color:var(--text); padding:12px 14px 14px; }
      dialog.bgt-sheet::backdrop { background:var(--scrim); }
      .bgt-head { display:flex; align-items:center; gap:8px; margin-bottom:8px; }
      .bgt-head h3 { margin:0; font-size:15px; }
      .bgt-x { width:28px; height:28px; padding:0; border:0; background:none; color:var(--text-secondary); font-size:20px; line-height:1; cursor:pointer; border-radius:8px; }
      .bgt-filter { margin-bottom:10px; font-size:12px; }
      .bgt-cards { list-style:none; margin:0; padding:0; display:flex; flex-direction:column; gap:8px; }
      .bgt-card { display:flex; gap:10px; align-items:flex-start; padding:10px 12px; border:1px solid color-mix(in srgb, var(--text) 9%, transparent); border-radius:14px; background:var(--bg-soft); }
      .bgt-icon { flex:none; width:22px; font-family:var(--font-mono, monospace); font-size:12px; color:var(--text-secondary); text-align:center; margin-top:1px; }
      .bgt-main { flex:1; min-width:0; }
      .bgt-title { margin:0; font-size:13px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .bgt-meta { margin:2px 0 0; font-size:12px; color:var(--muted); }
      .bgt-card.failed .bgt-meta { color:var(--danger); }
      .bgt-log { margin:6px 0 0; padding:0; list-style:none; font-family:var(--font-mono, monospace); font-size:11.5px; color:var(--text-secondary); overflow-wrap:anywhere; }
      .bgt-stop { flex:none; width:28px; height:28px; padding:0; border:0; background:none; color:var(--text-secondary); cursor:pointer; border-radius:8px; font-size:13px; }
      .bgt-stop:hover, .bgt-x:hover { background:color-mix(in srgb, var(--text) 8%, transparent); }
      .bgt-stop:disabled { opacity:.5; cursor:default; }
      .bgt-empty { color:var(--muted); font-size:13px; margin:4px 0; }
      .bgt-tlink { margin-top:4px; padding:0; min-height:0; background:none; border:0; color:var(--accent); font-size:12px; cursor:pointer; }
`;

export const BG_TASKS_JS = String.raw`
    var BGT_ICON = { shell: ">_", agent: "◇", web: "⌖", queued: "…", cloud: "☁", bit: "◆" };
    var BGT_KIND = { shell: "Shell", agent: "Agent", web: "Web", queued: "Queued", cloud: "Cloud", bit: "Bit" };
    function bgtElapsed(ms) {
      var s = Math.max(0, Math.floor(ms / 1000));
      if (s < 60) return s + "s";
      var m = Math.floor(s / 60);
      if (m < 60) return m + "m " + String(s % 60).padStart(2, "0") + "s";
      return Math.floor(m / 60) + "h " + String(m % 60).padStart(2, "0") + "m";
    }
    function bgtConfirm(t) {
      if (t.kind === "queued") return null;
      if (t.stop === "turn") return "Stop the reply?";
      if (t.kind === "shell") return "Stop this command?";
      if (t.kind === "agent") return "Stop this helper? Its work so far is dropped.";
      return "Stop this task?";
    }
    /* opts: { prefix, onStop(task) -> Promise (absent: no stop buttons), loadLog(task) -> Promise<lines> (absent: no transcript) } */
    function bgTasks(opts) {
      var p = opts.prefix;
      var link = document.getElementById(p + "TasksLink"), dlg = document.getElementById(p + "TasksDialog");
      var list = document.getElementById(p + "TasksList"), filter = document.getElementById(p + "TasksFilter");
      var st = { tasks: [], skew: 0, timer: null, logs: {}, stopping: {} };
      function running() { return st.tasks.filter(function(t) { return t.state === "running"; }); }
      function metaOf(t) {
        var end = typeof t.endedAt === "number" ? t.endedAt : Date.now() - st.skew;
        var bits = [BGT_KIND[t.kind] || t.kind, bgtElapsed(end - t.startedAt)];
        if (typeof t.cSats === "number" && t.cSats > 0) bits.push((t.cSats < 10 ? t.cSats.toFixed(1) : Math.round(t.cSats)) + " cSats");
        if (t.state !== "running") bits.push(t.state === "finished" ? "Done" : t.state === "failed" ? "Failed" : "Stopped");
        return bits.join(" · ");
      }
      function draw() {
        var n = running().length;
        link.hidden = n === 0;
        link.textContent = n + " running task" + (n === 1 ? "" : "s");
        if (!dlg.open) return;
        var shown = filter.value === "finished"
          ? st.tasks.filter(function(t) { return t.state !== "running"; }).sort(function(a, b) { return (b.endedAt || b.startedAt) - (a.endedAt || a.startedAt); })
          : running().sort(function(a, b) { return a.startedAt - b.startedAt; });
        if (!shown.length) { list.innerHTML = '<li class="bgt-empty">' + (filter.value === "finished" ? "Nothing finished yet." : "Nothing running.") + "</li>"; return; }
        list.innerHTML = shown.map(function(t) {
          var log = st.logs[t.id];
          return '<li class="bgt-card ' + escapeHtml(t.state) + '"><span class="bgt-icon" aria-hidden="true">' + escapeHtml(BGT_ICON[t.kind] || "•") + '</span><div class="bgt-main"><p class="bgt-title" title="' + escapeHtml(t.title) + '">' + escapeHtml(t.title) + '</p><p class="bgt-meta">' + escapeHtml(metaOf(t)) + "</p>" +
            (t.transcript && opts.loadLog ? '<button type="button" class="bgt-tlink" data-bgt-log="' + escapeHtml(t.id) + '">' + (log ? "Hide transcript" : "View transcript") + "</button>" : "") +
            (log ? '<ol class="bgt-log">' + log.map(function(l) { return "<li>" + escapeHtml(l.text) + "</li>"; }).join("") + "</ol>" : "") +
            "</div>" + (opts.onStop && t.state === "running" && t.stop ? '<button type="button" class="bgt-stop" data-bgt-stop="' + escapeHtml(t.id) + '" aria-label="' + escapeHtml("Stop " + t.title) + '" title="Stop"' + (st.stopping[t.id] ? " disabled" : "") + ">■</button>" : "") + "</li>";
        }).join("");
      }
      link.addEventListener("click", function() {
        filter.value = running().length ? "running" : "finished";
        dlg.showModal();
        draw();
        clearInterval(st.timer);
        st.timer = setInterval(draw, 1000);
      });
      dlg.addEventListener("close", function() { clearInterval(st.timer); st.timer = null; });
      document.getElementById(p + "TasksClose").addEventListener("click", function() { dlg.close(); });
      filter.addEventListener("change", draw);
      list.addEventListener("click", async function(e) {
        var b = e.target.closest && e.target.closest("[data-bgt-stop],[data-bgt-log]");
        if (!b) return;
        var id = b.getAttribute("data-bgt-stop") || b.getAttribute("data-bgt-log");
        var t = st.tasks.find(function(x) { return x.id === id; });
        if (!t) return;
        if (b.hasAttribute("data-bgt-log")) {
          if (st.logs[id]) { delete st.logs[id]; draw(); return; }
          try { st.logs[id] = await opts.loadLog(t); } catch (_e) { st.logs[id] = [{ text: "Couldn't load it." }]; }
          draw();
          return;
        }
        var ask = bgtConfirm(t);
        if (ask && !confirm(ask)) return;
        st.stopping[id] = true;
        draw();
        try { await opts.onStop(t); } finally { delete st.stopping[id]; draw(); }
      });
      return {
        set: function(tasks, serverNow) {
          st.tasks = Array.isArray(tasks) ? tasks.filter(function(t) { return t && typeof t.id === "string" && typeof t.title === "string" && typeof t.startedAt === "number" && BGT_KIND[t.kind]; }) : [];
          st.skew = typeof serverNow === "number" ? Date.now() - serverNow : 0;
          draw();
        },
      };
    }
`;
