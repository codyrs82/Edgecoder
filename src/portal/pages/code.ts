// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import type { FastifyInstance, FastifyReply } from "fastify";
import { portalAuthedPageHtml } from "./layout.js";
import { icon } from "./design-system.js";
import { DOCS_SITE_URL } from "./urls.js";
import { CSP_NONCE } from "../csp-nonce.js";
import { CLIENT_SAFE_MARKDOWN_JS } from "./safe-markdown.js";
import { CODE_COMMON_JS } from "./code-common.js";
import { CODE_LIST_JS } from "./code-list.js";
import { CODE_SESSION_JS } from "./code-session.js";
import { capacityFallbackBrowserLib } from "../../common/capacity-fallback.js";
import { BG_TASKS_CSS, BG_TASKS_JS, bgTasksHtml } from "./background-tasks.js";
import { CODE_DIFF_JS } from "./code-diff.js";
import { IMAGE_ATTACH_CSS, IMAGE_ATTACH_JS } from "./image-attach.js";

/**
 * Code: the coding sessions running in the EdgeCoder desktop app on your own Macs, on the web. The
 * web twin of the iPhone app's Code mode, through the same relay ("Code from your phone",
 * src/common/code-relay.ts; the portal routes are routes/code.ts):
 *
 *   /portal/code                         the account's sessions in one list (newest first), and
 *                                        New session (never grouped by, or naming, a machine)
 *   /portal/code/:agentId/:sessionId     one session: the conversation, tool steps, file changes,
 *                                        approvals and plan approval, a composer, Stop, Undo, mode
 *
 * The sessions run on the Mac; nothing here runs code. The page shell has no user data; its script
 * calls /portal/api/code/* (the owner's session; the coordinator checks the machine's verified owner
 * and the Mac checks its own signed-in account). A Mac that is offline, or has Code from your phone
 * off or on View only, is shown read-only with how to turn it on.
 */
export function registerCodePage(app: FastifyInstance): void {
  const handler = async (_req: unknown, reply: FastifyReply) => {
    const icons = {
      send: icon("arrowUp", 18),
      refresh: icon("refresh", 14),
      stop: icon("x", 14),
      back: icon("chevronLeft", 14),
      plus: icon("plus", 14),
      code: icon("code", 28),
      folder: icon("file", 13),
      file: icon("file", 13),
      x: icon("x", 14),
      image: icon("plus", 18),
    };
    const content = `
    <style nonce="${CSP_NONCE}">
      .shell { max-width:none !important; padding:0 !important; }
      .content-stack { padding:0 !important; }
      .code-wrap { max-width:860px; margin:0 auto; padding:calc(var(--topbar-h) + 8px) 24px 40px; }
      .code-toolbar { display:flex; gap:12px; align-items:center; justify-content:space-between; margin-bottom:14px; }
      .code-toolbar p { flex:1; margin:0; font-size:13px; color:var(--muted); line-height:1.5; }
      .code-empty { text-align:center; padding:56px 16px; color:var(--muted); }
      .code-empty .empty-icon { width:52px; height:52px; margin:0 auto 12px; border-radius:var(--radius-md); border:1px solid var(--card-border); display:flex; align-items:center; justify-content:center; }
      .code-empty h3 { color:var(--text-secondary); margin:0 0 8px; font-size:16px; }
      .code-empty p { max-width:440px; margin:0 auto 8px; font-size:13px; line-height:1.6; }
      .cm { border:1px solid color-mix(in srgb, var(--text) 7%, transparent); border-radius:22px; background:var(--bg-soft); padding:16px 18px; margin-bottom:16px; min-width:0; }
      .cm-head { display:flex; gap:10px; align-items:flex-start; justify-content:space-between; }
      .cm-who { min-width:0; }
      .cm-name { margin:0; font-size:15px; overflow-wrap:anywhere; }
      .cm-sub { font-size:12px; color:var(--muted); display:flex; align-items:center; gap:6px; margin-top:2px; }
      .dot { width:8px; height:8px; border-radius:50%; flex:none; background:var(--muted); }
      .dot.on { background:var(--ok); }
      .cm-note { margin:10px 0 0; font-size:12.5px; }
      .cp { margin-top:12px; }
      .cp-head { display:flex; align-items:baseline; gap:8px; flex-wrap:wrap; font-size:12px; color:var(--muted); margin-bottom:4px; }
      .cp-name { display:inline-flex; align-items:center; gap:5px; font-weight:600; color:var(--text-secondary); font-size:13px; }
      .cp-empty { font-size:12px; color:var(--muted); padding:4px 0; }
      .cs-rows { display:flex; flex-direction:column; }
      .cs-row { display:flex; gap:10px; align-items:center; justify-content:space-between; padding:10px 12px; margin:0 -12px; min-height:44px; border-radius:14px; color:var(--text); text-decoration:none; min-width:0; }
      .cs-row:hover, .cs-row:focus-visible { background:color-mix(in srgb, var(--text) 6%, transparent); color:var(--text); }
      .cs-row-text { display:flex; flex-direction:column; min-width:0; gap:2px; }
      .cs-row-title { font-size:14px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
      .cs-row-sub { font-size:12px; color:var(--muted); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
      dialog.code-new { width:min(520px, calc(100vw - 32px)); border:1px solid var(--border-strong); border-radius:var(--radius-md); background:var(--bg-surface); color:var(--text); padding:0; }
      dialog.code-new::backdrop { background:var(--scrim); }${BG_TASKS_CSS}
      .code-new form { padding:18px 20px; display:flex; flex-direction:column; gap:12px; }
      .code-new label { display:flex; flex-direction:column; gap:4px; font-size:12px; color:var(--text-secondary); }
      .code-new .foot { display:flex; justify-content:flex-end; gap:8px; }

      /* ── One session (shared message, composer and tool-line styles: pages/sleek.ts) ── */
      .cs-view { display:flex; flex-direction:column; }
      #codeList [hidden], #codeSession [hidden] { display:none !important; }
      .cs-scroll { flex:1; overflow-y:auto; min-height:0; }
      .cs-head { display:flex; flex-direction:column; align-items:flex-start; gap:6px; padding:12px 0 10px; }
      .cs-head .back { margin-left:-10px; color:var(--muted); }
      .cs-head .cs-status { display:flex; align-items:center; gap:8px; flex-wrap:wrap; min-width:0; }
      .cs-head .meta { font-size:12.5px; color:var(--muted); overflow-wrap:anywhere; }
      .cs-note { margin:0 0 10px; }
      .code-wait { text-align:center; padding:40px 0; font-size:13px; }
      .cmsg-foot { font-size:12px; color:var(--muted); margin-top:4px; }
      .cmsg.running .working { display:inline-flex; align-items:center; gap:6px; color:var(--brand-2); font-size:13px; margin-bottom:4px; }
      .work-latest { margin:-6px 0 8px 28px; font-size:12.5px; color:var(--muted); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
      .work-notes { margin:4px 0 6px 26px; font-size:13px; color:var(--text-secondary); }
      .work-notes p { margin:0 0 6px; }
      details.chg-d { margin:6px 0; }
      .chg-d > summary { list-style:none; display:inline-flex; align-items:center; gap:8px; min-height:32px; padding:4px 12px; border-radius:12px; background:var(--bg-soft); border:1px solid color-mix(in srgb, var(--text) 8%, transparent); color:var(--text-secondary); font-size:13px; font-weight:500; cursor:pointer; }
      .chg-d > summary::-webkit-details-marker { display:none; }
      .chg-d > summary:hover { color:var(--text); }
      .chg-body { margin-top:6px; }
      .cd-file { border:1px solid var(--card-border); border-radius:12px; margin:6px 0; background:var(--bg-surface); min-width:0; overflow:hidden; }
      .cd-file > summary { display:flex; gap:8px; justify-content:space-between; padding:6px 10px; cursor:pointer; font-size:12px; }
      .cd-path { font-family:var(--font-mono); overflow-wrap:anywhere; min-width:0; }
      .cd-what { flex:none; color:var(--muted); }
      pre.diff { margin:0; padding:6px 0; overflow-x:auto; font-family:var(--font-mono); font-size:12px; line-height:1.5; border-top:1px solid var(--card-border); max-height:60vh; }
      pre.diff .dl { display:block; padding:0 10px; white-space:pre; min-width:max-content; }
      pre.diff .add { color:var(--ok); background:color-mix(in srgb, var(--ok) 10%, transparent); }
      pre.diff .del { color:var(--danger-ink); background:color-mix(in srgb, var(--danger) 12%, transparent); }
      pre.diff .fold { color:var(--muted); }
      .queued { display:flex; gap:8px; align-items:flex-start; padding:10px 14px; margin:8px 0 8px auto; max-width:min(85%, 620px); border-radius:18px; background:var(--bg-soft); border:1px dashed color-mix(in srgb, var(--text) 14%, transparent); }
      .queued .q-text { flex:1; min-width:0; font-size:14px; overflow-wrap:anywhere; white-space:pre-wrap; }
      .queued .q-label { display:block; font-size:11px; font-weight:600; color:var(--muted); }
      .cs-imgs:has(.img-tray:empty) { display:none; }
${IMAGE_ATTACH_CSS}      @media (max-width:700px) {
        .code-wrap { padding:calc(var(--topbar-h) + 4px) 16px 32px; }
      }
    </style>
    <section id="codeList" aria-labelledby="codeListHeading" hidden>
      <div class="code-wrap">
        <h2 id="codeListHeading" class="visually-hidden">Your sessions</h2>
        <div class="code-toolbar">
          <p>Your sessions. <a href="${DOCS_SITE_URL}/guide/ios-app#code-on-edgecoder-io" target="_blank" rel="noreferrer">How it works</a></p>
          <button type="button" class="sm primary" id="codeNewBtn" hidden>${icons.plus}<span>New session</span></button>
          <button type="button" class="round-btn sm" id="codeRefresh" aria-label="Refresh" title="Refresh">${icons.refresh}</button>
        </div>
        <div id="codeMachines"><div class="loading-state"><span class="loading-spinner sm"></span> Loading your sessions…</div></div>
      </div>
      <dialog class="code-new" id="cnDialog" aria-labelledby="cnTitle">
        <form id="cnForm" method="dialog">
          <h3 id="cnTitle" class="u-m-0">New session</h3>
          <p class="muted u-fs-12 u-m-0" id="cnWhere"></p>
          <label id="cnProjectRow">Start from<select name="projectId" id="cnProject" required></select></label>
          <label id="cnRepoRow" hidden>GitHub repository (optional)<input name="repo" id="cnRepo" placeholder="owner/repo" maxlength="200" autocomplete="off" spellcheck="false" /></label>
          <label id="cnBranchRow" hidden>Branch (optional)<input name="branch" id="cnBranch" placeholder="the default branch" maxlength="255" autocomplete="off" spellcheck="false" /></label>
          <label>Title (optional)<input name="title" maxlength="120" autocomplete="off" /></label>
          <label>Mode<select name="mode" id="cnMode"></select></label>
          <p class="muted u-fs-12 u-m-0">Commands that aren't read-only ask first.</p>
          <div id="cnError" class="callout danger u-m-0" role="alert" hidden></div>
          <div class="foot"><button type="button" id="cnCancel">Cancel</button><button type="submit" class="primary" id="cnSave">Start session</button></div>
        </form>
      </dialog>
    </section>
    <dialog class="code-new" id="csFullDialog" aria-labelledby="csFullTitle" aria-describedby="csFullText">
      <form method="dialog">
        <h3 id="csFullTitle" class="u-m-0">Turn on Full access?</h3>
        <p id="csFullText" class="u-fs-12 u-m-0">Full access runs every command without asking, except hard refusals (sudo, wiping a disk or the project, piping a download into a shell, writing secrets). It applies to this session only, and the session notes who turned it on, when, and from where.</p>
        <div class="foot"><button type="submit" value="cancel" id="csFullCancel">Cancel</button><button type="submit" value="full" class="danger" id="csFullOk">Turn on Full access</button></div>
      </form>
    </dialog>
    <section id="codeSession" hidden>
      <div class="cs-view floating-view">
        <div class="cs-scroll floating-scroll" id="csScroll">
          <div class="cs-thread thread">
            <header class="cs-head">
              <a class="back quiet-chip" href="/portal/code">${icons.back}<span>All sessions</span></a>
              <h2 id="csTitle" class="visually-hidden">Session</h2>
              <div class="cs-status"><span class="chip" id="csChip"></span><span class="meta" id="csMeta"></span></div>
              <div class="meta" id="csAllowed" hidden></div>
              <div class="meta cs-checkout" id="csCheckout" hidden><span id="csCheckoutText"></span> <button type="button" class="sm ghost" id="csCheckoutUpdate" hidden>Update</button><button type="button" class="sm ghost" id="csRestore" hidden>Restore session changes</button></div>
            </header>
            <div class="callout warn cs-note" id="csNote" role="status" hidden></div>
            <div class="older-row"><button type="button" class="sm ghost" id="csOlder" hidden>Load earlier messages</button></div>
            <div id="csMessages" aria-live="polite" aria-relevant="additions"></div>
            <div id="csLive"></div>
          </div>
        </div>
        <div class="composer">
          <div class="composer-inner">
            ${bgTasksHtml("cs")}
            <div class="summary-chips"><span class="accent-status" id="csWorking" role="status"></span><span id="csSummary"></span></div>
            <div class="cs-imgs"><div class="img-tray" id="csImgs" aria-label="Images to send"></div></div>
            <div class="composer-pill" id="csPill">
              <button type="button" class="img-attach pill-plus" id="csAttach" aria-label="Attach images" title="Attach images (or paste or drop them)" hidden>${icons.image}</button>
              <input type="file" id="csFile" accept="image/png,image/jpeg,image/webp" multiple hidden>
              <label for="csInput" class="visually-hidden">Message your Mac</label>
              <textarea id="csInput" rows="1" placeholder="Message your Mac…" autocomplete="off" disabled></textarea>
              <button type="button" class="primary send pill-send" id="csSend" aria-label="Send" title="Send (Enter)" disabled>${icons.send}</button>
            </div>
            <div class="composer-chips controls">
              <label for="csMode" class="visually-hidden">Permission mode</label>
              <select id="csMode" class="quiet-chip" hidden></select>
              <button type="button" class="quiet-chip danger" id="csStop" hidden>${icons.stop}<span>Stop</span></button>
              <button type="button" class="quiet-chip" id="csUndo" hidden><span>Undo last turn</span></button>
              <span class="chips-end"><button type="button" class="icon-btn" id="csRefresh" aria-label="Refresh" title="Refresh">${icons.refresh}</button></span>
            </div>
          </div>
        </div>
      </div>
    </section>
    `;
    const script = `
    ${CLIENT_SAFE_MARKDOWN_JS}
    var CODE_ICONS = ${JSON.stringify(icons)};
    ${CODE_COMMON_JS}
    ${CODE_DIFF_JS}
    ${IMAGE_ATTACH_JS}
    ${CODE_LIST_JS}
    ${BG_TASKS_JS}
    ${capacityFallbackBrowserLib()}
    ${CODE_SESSION_JS}
    (async function() {
      try { await requireAuth(); } catch (_e) { return; }
      var m = /^\\/portal\\/code\\/([^/]+)\\/([^/]+)\\/?$/.exec(location.pathname);
      if (m) initSession(decodeURIComponent(m[1]), decodeURIComponent(m[2]));
      else initList();
    })();
    `;
    return reply.type("text/html").send(
      portalAuthedPageHtml({
        title: "EdgeCoder | Code",
        activeTab: "code",
        heading: "Code",
        subtitle: "",
        chrome: "floating",
        content,
        script,
      }),
    );
  };
  app.get("/portal/code", handler);
  app.get("/portal/code/:agentId/:sessionId", handler);
}
