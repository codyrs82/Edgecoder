// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import type { FastifyInstance } from "fastify";
import { portalAuthedPageHtml } from "./layout.js";
import { once } from "./once.js";
import { icon } from "./design-system.js";
import { CSP_NONCE } from "../csp-nonce.js";

// #16: moved verbatim from src/portal/server.ts.
/* ───────────────── Reviews page — Cloud Review Diff UI ───────────────── */
export function registerReviewsPage(app: FastifyInstance): void {
const page = once((): string => {
  const content = `
    <style nonce="${CSP_NONCE}">
      .reviews-layout { display:flex; gap:12px; min-height:calc(100vh - 120px); min-height:calc(100dvh - 120px); }
      .reviews-list { width:320px; min-width:280px; flex-shrink:0; }
      .reviews-detail { flex:1; min-width:0; }
      .review-item {
        padding:12px 14px; border-radius:var(--radius-sm); cursor:pointer; margin:4px 0;
        border:1px solid var(--card-border); background:var(--card);
        transition:all var(--transition-fast);
      }
      .review-item:hover { border-color:var(--border-strong); }
      .review-item.active { border-color:var(--brand-border); background:var(--brand-soft); }
      .review-item .ri-task { font-size:13px; font-weight:600; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
      .review-item .ri-meta { font-size:11px; color:var(--muted); margin-top:4px; display:flex; align-items:center; gap:6px; }
      /* ── Diff view (GitHub-style) ── */
      .diff-container {
        display:grid; grid-template-columns:1fr 1fr; gap:0;
        border:1px solid var(--card-border); border-radius:var(--radius-md); overflow:hidden;
        font-family:var(--font-mono); font-size:12px; line-height:1.7;
        background:var(--bg-input);
      }
      .diff-pane { overflow-x:auto; }
      .diff-pane-header {
        padding:10px 14px; font-size:11px; font-weight:700;
        letter-spacing:0.04em; color:var(--muted);
        border-bottom:1px solid color-mix(in srgb, var(--text) 6%, transparent);
        background:color-mix(in srgb, var(--text) 3%, transparent);
        display:flex; align-items:center; gap:8px;
      }
      .diff-pane-header .diff-file-icon { opacity:0.5; }
      .diff-pane-left .diff-pane-header { border-right:1px solid color-mix(in srgb, var(--text) 6%, transparent); }
      .diff-line {
        display:flex; padding:0; min-height:22px; white-space:pre;
        border-bottom:1px solid color-mix(in srgb, var(--text) 2%, transparent);
      }
      .diff-line-num {
        width:48px; min-width:48px; text-align:right; padding:0 10px 0 8px;
        color:var(--muted); user-select:none; flex-shrink:0;
        font-size:11px; border-right:1px solid color-mix(in srgb, var(--text) 4%, transparent);
        background:color-mix(in srgb, var(--text) 1%, transparent);
      }
      .diff-line-content { flex:1; min-width:0; padding:0 12px; }
      .diff-line.removed {
        background:color-mix(in srgb, var(--danger) 12%, transparent);
        border-left:3px solid var(--danger);
      }
      .diff-line.removed .diff-line-num { background:color-mix(in srgb, var(--danger) 15%, transparent); color:var(--text-secondary); }
      .diff-line.added {
        background:color-mix(in srgb, var(--ok) 12%, transparent);
        border-left:3px solid var(--ok);
      }
      .diff-line.added .diff-line-num { background:color-mix(in srgb, var(--ok) 15%, transparent); color:var(--text-secondary); }
      .diff-line.unchanged {
        border-left:3px solid transparent;
      }
      .diff-pane-left { border-right:1px solid color-mix(in srgb, var(--text) 6%, transparent); }
      /* ── Syntax highlighting hints ── */
      /* #27: line numbers and syntax colors keep 4.5:1 on the added/removed tints in both themes. */
      .syntax-keyword { color:var(--danger-ink); }
      .syntax-string { color:var(--info); }
      .syntax-comment { color:var(--muted); font-style:italic; }
      .diff-line.removed .syntax-comment, .diff-line.added .syntax-comment { color:var(--text-secondary); }
      .syntax-number { color:var(--info); }
      .syntax-function { color:var(--brand-2); }
      .syntax-builtin { color:var(--yellow); }
      .diff-stats {
        display:flex; gap:12px; padding:8px 14px; font-size:11px;
        color:var(--muted); border-top:1px solid color-mix(in srgb, var(--text) 6%, transparent);
        background:color-mix(in srgb, var(--text) 2%, transparent);
      }
      .diff-stats .added-count { color:var(--ok); }
      .diff-stats .removed-count { color:var(--danger); }
      /* ── Decision buttons ── */
      .review-actions { display:flex; gap:10px; margin-top:16px; flex-wrap:wrap; }
      .review-actions button { padding:9px 20px; font-size:13px; font-weight:600; border-radius:var(--radius-sm); }
      .btn-accept { background:var(--ok); border:1px solid var(--ok); color:var(--on-accent); }
      .btn-accept:hover { filter:brightness(1.08); color:var(--on-accent); }
      .btn-reject { background:transparent; border:1px solid color-mix(in srgb, var(--danger) 60%, transparent); color:var(--danger-ink); }
      .btn-reject:hover { background:color-mix(in srgb, var(--danger) 12%, transparent); color:var(--danger-ink); }
      .btn-edit { background:var(--brand); border:1px solid var(--brand); color:var(--on-accent); }
      .btn-edit:hover { background:var(--brand-2); border-color:var(--brand-2); color:var(--on-accent); }
      .edit-area {
        width:100%; min-height:300px; margin-top:10px;
        font-family:var(--font-mono); font-size:12px; line-height:1.7;
        padding:12px; border:1px solid var(--brand-border);
        border-radius:var(--radius-sm); background:var(--bg-input); color:var(--text);
        resize:vertical;
      }
      .notes-section {
        margin-top:12px; padding:12px 16px;
        border:1px solid var(--card-border); border-radius:var(--radius-sm);
        background:var(--bg-soft); font-size:13px; color:var(--text-secondary);
        line-height:1.6;
      }
      .notes-section strong { color:var(--text); }
      .empty-state {
        text-align:center; padding:60px 20px; color:var(--muted);
      }
      .empty-state .empty-icon { width:52px; height:52px; margin:0 auto 12px; border-radius:var(--radius-md); border:1px solid var(--card-border); background:var(--bg-surface); display:flex; align-items:center; justify-content:center; color:var(--muted); }
      .empty-state h3 { color:var(--text-secondary); margin:0 0 8px; font-size:16px; }
      .empty-state p { margin:0; font-size:13px; line-height:1.6; max-width:360px; display:inline-block; }
      .success-banner {
        padding:16px 20px; border-radius:var(--radius-md); text-align:center;
        background:color-mix(in srgb, var(--ok) 12%, transparent); border:1px solid color-mix(in srgb, var(--ok) 40%, transparent);
        color:var(--ok); font-weight:600; font-size:14px; margin-bottom:12px;
        animation:fadeSlideIn 0.3s ease;
      }
      @media (max-width:800px) {
        .reviews-layout { flex-direction:column; }
        .reviews-list { width:100%; }
        .diff-container { grid-template-columns:1fr; }
      }
      .reviews-head { display:flex; justify-content:space-between; align-items:center; margin-bottom:8px; }
      /* By id: the script replaces this badge's class list when the count loads. */
      #reviewCountBadge { font-size:10px; }
      .empty-state.compact { padding:32px 12px; }
      p.task-text { color:var(--text-secondary); margin:0; font-size:14px; line-height:1.6; }
      .card.diff-card { padding:0; overflow:hidden; }
      label.edit-label { font-size:12px; color:var(--muted); text-transform:uppercase; }
    </style>
    <div class="reviews-layout">
      <div class="reviews-list">
        <div class="card">
          <div class="reviews-head">
            <h3 class="u-m-0">Pending Reviews</h3>
            <span class="status-badge" id="reviewCountBadge">--</span>
          </div>
          <div id="reviewsList"><div class="loading-state"><span class="loading-spinner sm"></span> Loading reviews...</div></div>
        </div>
      </div>
      <div class="reviews-detail">
        <div id="reviewDetail">
          <div class="card empty-state">
            <div class="empty-icon">${icon("edit", 28)}</div>
            <h3>No review selected</h3>
            <p>Select a review from the list to view the code diff and make a decision.</p>
          </div>
        </div>
      </div>
    </div>
  `;

  const script = `
    var reviews = [];
    var activeTaskId = null;
    var editMode = false;

    async function loadReviews() {
      try {
        var res = await api("/portal/api/reviews");
        reviews = res.reviews || [];
        renderReviewList();
      } catch (err) {
        document.getElementById("reviewsList").innerHTML =
          '<div class="muted">Could not load reviews: ' + escapeHtml(String(err.message || err)) + '</div>';
      }
    }

    function renderReviewList() {
      var container = document.getElementById("reviewsList");
      var badge = document.getElementById("reviewCountBadge");
      if (badge) {
        badge.textContent = String(reviews.length);
        badge.className = reviews.length > 0 ? "status-badge warn" : "status-badge ok";
      }
      if (reviews.length === 0) {
        container.innerHTML = '<div class="empty-state compact"><div class="empty-icon">${icon("check", 28)}</div><h3>No reviews pending</h3><p>All caught up! When agents escalate tasks for human review, they will appear here.</p></div>';
        return;
      }
      var html = "";
      for (var i = 0; i < reviews.length; i++) {
        var r = reviews[i];
        var active = r.taskId === activeTaskId ? " active" : "";
        var statusTone = r.status === "completed" ? "ok" : r.status === "failed" ? "danger" : "warn";
        html += '<div class="review-item' + active + '" data-task-id="' + escapeHtml(r.taskId) + '">';
        html += '<div class="ri-task">' + escapeHtml(r.task || r.taskId) + '</div>';
        html += '<div class="ri-meta">' + statusBadge(r.status, statusTone) + ' <span class="u-muted">&middot;</span> ' + escapeHtml(r.language || "unknown") + '</div>';
        html += '</div>';
      }
      container.innerHTML = html;
    }

    // Element text only. Everything else on this page uses the shell's escapeHtml (pages/escape.ts).
    function escapeCodeText(str) {
      return String(str === null || str === undefined ? "" : str).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    }

    // One pass over the raw line: each token is escaped and wrapped once, and the text between
    // tokens is escaped as it is copied. (Chained replaces re-scanned their own output: the keyword
    // rule matched the "class" of an earlier span, and the broken markup showed up as text.)
    // Order = precedence at one position: comment, string, number, keyword, built-in, call.
    var SYNTAX_CLASSES = ["comment", "string", "number", "keyword", "builtin", "function"];
    var SYNTAX_RE = new RegExp([
      /(\\/\\/.*$|#.*$)/,
      /("(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*')/,
      /\\b(\\d+\\.?\\d*)\\b/,
      /\\b(function|return|const|let|var|if|else|for|while|class|import|from|export|default|async|await|try|catch|throw|new|this|def|self|yield|with|as|in|not|and|or|True|False|None|true|false|null|undefined|typeof|instanceof)\\b/,
      /\\b(console|print|len|range|map|filter|reduce|parseInt|parseFloat|Math|JSON|Object|Array|String|Number|Promise|setTimeout|require)\\b/,
      /\\b([a-zA-Z_]\\w*)(?=\\s*\\()/
    ].map(function (r) { return r.source; }).join("|"), "gm");

    function syntaxHighlight(text) {
      var src = String(text === null || text === undefined ? "" : text);
      var out = "", last = 0, m;
      SYNTAX_RE.lastIndex = 0;
      while ((m = SYNTAX_RE.exec(src)) !== null) {
        var cls = "";
        for (var g = 1; g <= SYNTAX_CLASSES.length; g++) if (m[g] !== undefined) { cls = SYNTAX_CLASSES[g - 1]; break; }
        out += escapeCodeText(src.slice(last, m.index)) + '<span class="syntax-' + cls + '">' + escapeCodeText(m[0]) + '</span>';
        last = m.index + m[0].length;
      }
      return out + escapeCodeText(src.slice(last));
    }

    function computeDiff(oldCode, newCode) {
      var oldLines = (oldCode || "").split("\\n");
      var newLines = (newCode || "").split("\\n");
      var maxLen = Math.max(oldLines.length, newLines.length);
      var leftHtml = "";
      var rightHtml = "";
      var addedCount = 0;
      var removedCount = 0;
      var leftLineNum = 0;
      var rightLineNum = 0;

      for (var i = 0; i < maxLen; i++) {
        var oldLine = i < oldLines.length ? oldLines[i] : null;
        var newLine = i < newLines.length ? newLines[i] : null;

        if (oldLine !== null && newLine !== null && oldLine === newLine) {
          leftLineNum++; rightLineNum++;
          leftHtml += '<div class="diff-line unchanged"><span class="diff-line-num">' + leftLineNum + '</span><span class="diff-line-content">' + syntaxHighlight(oldLine) + '</span></div>';
          rightHtml += '<div class="diff-line unchanged"><span class="diff-line-num">' + rightLineNum + '</span><span class="diff-line-content">' + syntaxHighlight(newLine) + '</span></div>';
        } else {
          if (oldLine !== null) {
            leftLineNum++; removedCount++;
            leftHtml += '<div class="diff-line removed"><span class="diff-line-num">' + leftLineNum + '</span><span class="diff-line-content">' + syntaxHighlight(oldLine) + '</span></div>';
          } else {
            leftHtml += '<div class="diff-line unchanged"><span class="diff-line-num"></span><span class="diff-line-content"></span></div>';
          }
          if (newLine !== null) {
            rightLineNum++; addedCount++;
            rightHtml += '<div class="diff-line added"><span class="diff-line-num">' + rightLineNum + '</span><span class="diff-line-content">' + syntaxHighlight(newLine) + '</span></div>';
          } else {
            rightHtml += '<div class="diff-line unchanged"><span class="diff-line-num"></span><span class="diff-line-content"></span></div>';
          }
        }
      }
      return { leftHtml: leftHtml, rightHtml: rightHtml, addedCount: addedCount, removedCount: removedCount };
    }

    async function selectReview(taskId) {
      activeTaskId = taskId;
      editMode = false;
      renderReviewList();

      var detail = document.getElementById("reviewDetail");
      detail.innerHTML = '<div class="card"><div class="muted">Loading review details...</div></div>';

      try {
        var res = await api("/portal/api/reviews/" + encodeURIComponent(taskId));
        renderReviewDetail(res);
      } catch (err) {
        detail.innerHTML = '<div class="card"><div class="muted">Failed to load review: ' + escapeHtml(String(err.message || err)) + '</div></div>';
      }
    }

    var currentReview = null;

    function renderReviewDetail(data) {
      currentReview = data;
      var detail = document.getElementById("reviewDetail");
      var diff = computeDiff(data.failedCode, data.improvedCode);

      var html = '';
      html += '<div class="card">';
      html += '<h2 class="u-mt-0">Task</h2>';
      html += '<p class="task-text">' + escapeHtml(data.task || "No task description") + '</p>';
      if (data.language) {
        html += '<div class="u-mt-8">' + statusBadge(data.language, "neutral") + '</div>';
      }
      html += '</div>';

      html += '<div class="card diff-card">';
      html += '<div class="diff-container">';
      html += '<div class="diff-pane diff-pane-left">';
      html += '<div class="diff-pane-header"><span class="diff-file-icon">${icon("file", 13)}</span> Original (failed)</div>';
      html += diff.leftHtml;
      html += '</div>';
      html += '<div class="diff-pane diff-pane-right">';
      html += '<div class="diff-pane-header"><span class="diff-file-icon">${icon("file", 13)}</span> Improved</div>';
      html += diff.rightHtml;
      html += '</div>';
      html += '</div>';
      html += '<div class="diff-stats"><span class="added-count">+' + diff.addedCount + ' added</span><span class="removed-count">-' + diff.removedCount + ' removed</span></div>';
      html += '</div>';

      if (data.explanation) {
        html += '<div class="notes-section"><strong>Cloud model notes:</strong><br>' + escapeHtml(data.explanation) + '</div>';
      }
      if (data.resolvedByModel) {
        html += '<div class="notes-section"><strong>Resolved by:</strong> ' + escapeHtml(data.resolvedByModel) + '</div>';
      }

      html += '<div id="editArea"></div>';

      html += '<div class="review-actions" id="reviewActions">';
      html += '<button class="btn-accept" data-review-action="accept">${icon("check", 14)} Accept changes</button>';
      html += '<button class="btn-reject" data-review-action="reject">${icon("x", 14)} Reject</button>';
      html += '<button class="btn-edit" data-review-action="edit">${icon("edit", 14)} Edit &amp; accept</button>';
      html += '</div>';

      detail.innerHTML = html;
    }

    function toggleEdit() {
      editMode = !editMode;
      var editArea = document.getElementById("editArea");
      if (editMode && currentReview) {
        editArea.innerHTML = '<label class="edit-label">Edit improved code before accepting</label>'
          + '<textarea class="edit-area" id="editTextarea">' + escapeHtml(currentReview.improvedCode || "") + '</textarea>';
        document.getElementById("editTextarea").focus();
      } else {
        editArea.innerHTML = "";
      }
    }

    async function submitDecision(decision) {
      if (!activeTaskId) return;
      var body = { decision: decision };
      if (decision === "edit" || (editMode && decision === "accept")) {
        var ta = document.getElementById("editTextarea");
        if (ta) {
          body.decision = "edit";
          body.editedCode = ta.value;
        }
      }

      try {
        await api("/portal/api/reviews/" + encodeURIComponent(activeTaskId) + "/decision", {
          method: "POST",
          body: JSON.stringify(body)
        });
        var detail = document.getElementById("reviewDetail");
        var decisionLabel = body.decision === "accept" ? "accepted" : body.decision === "reject" ? "rejected" : "edited and accepted";
        detail.innerHTML = '<div class="success-banner">Review ' + escapeHtml(decisionLabel) + ' successfully.</div>'
          + '<div class="card empty-state"><h3>Decision submitted</h3><p>Select another review from the list or wait for new escalations.</p></div>';
        activeTaskId = null;
        loadReviews();
      } catch (err) {
        showToast("Failed to submit decision: " + String(err.message || err), true);
      }
    }

    // Delegated handlers (the CSP blocks inline onclick attributes).
    document.getElementById("reviewsList").addEventListener("click", function(e) {
      var item = e.target && e.target.closest ? e.target.closest("[data-task-id]") : null;
      if (item) selectReview(item.getAttribute("data-task-id"));
    });
    document.getElementById("reviewDetail").addEventListener("click", function(e) {
      var btn = e.target && e.target.closest ? e.target.closest("[data-review-action]") : null;
      if (!btn) return;
      var action = btn.getAttribute("data-review-action");
      if (action === "edit") toggleEdit();
      else submitDecision(action);
    });

    requireAuth().then(function() {
      loadReviews();
    });
  `;

  return portalAuthedPageHtml({
    title: "EdgeCoder Portal | Reviews",
    activeTab: "reviews",
    heading: "Code Reviews",
    subtitle: "Review escalated code from the cloud model.",
    content,
    script
  });
});
app.get("/portal/reviews", async (_req, reply) => reply.type("text/html").send(page()));
}
