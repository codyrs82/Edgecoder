// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import { COMMUNITY_MODEL_PROMPT } from "../../common/model-curation.js";

/**
 * The web pickers' community model prompt (site-docs/guide/community-models.md). Plain JS for a
 * page that has `api(path, options)` (layout.ts):
 *   communityAllowed()        -> Promise<boolean>: the account's "Allow community models" (read once a picker opens).
 *   askCommunityModel(model)  -> Promise<boolean>: true when allowed already, or when the person
 *                                chose "Allow community models" (the setting is turned on first);
 *                                false on Cancel or a failed save.
 * The coordinator refuses a community model for an account with the setting off, whatever the page does.
 */
export const COMMUNITY_ASK_JS = String.raw`
    var communityAllowedNow = null;
    async function communityAllowed(force) {
      if (communityAllowedNow !== null && !force) return communityAllowedNow;
      try { var r = await api("/me/community-models", { method: "GET", headers: {} }); communityAllowedNow = !!(r && r.allowCommunityModels === true); }
      catch (e) { if (communityAllowedNow === null) communityAllowedNow = false; }
      return communityAllowedNow;
    }
    function askCommunityModel(model) {
      return communityAllowed(false).then(function(on) {
        if (on) return true;
        return new Promise(function(resolve) {
          var dlg = document.createElement("dialog");
          dlg.className = "community-ask";
          dlg.setAttribute("aria-labelledby", "communityAskText");
          dlg.innerHTML = '<p id="communityAskText"></p><p class="community-ask-err" role="alert" hidden></p>' +
            '<div class="community-ask-actions"><button type="button" data-community-cancel>Cancel</button><button type="button" class="primary" data-community-allow>Allow community models</button></div>';
          dlg.querySelector("#communityAskText").textContent = model + ": " + ${JSON.stringify(COMMUNITY_MODEL_PROMPT)};
          var done = false;
          function finish(v) { if (done) return; done = true; try { dlg.close(); } catch (e) {} dlg.remove(); resolve(v); }
          dlg.addEventListener("cancel", function(e) { e.preventDefault(); finish(false); });
          dlg.querySelector("[data-community-cancel]").addEventListener("click", function() { finish(false); });
          dlg.querySelector("[data-community-allow]").addEventListener("click", async function(e) {
            var b = e.currentTarget; b.disabled = true;
            try {
              var r = await api("/me/community-models", { method: "PUT", body: JSON.stringify({ allowCommunityModels: true }) });
              communityAllowedNow = !!(r && r.allowCommunityModels === true);
              finish(communityAllowedNow);
            } catch (err) {
              b.disabled = false;
              var errEl = dlg.querySelector(".community-ask-err");
              errEl.hidden = false; errEl.textContent = "Couldn't change the setting. Try again.";
            }
          });
          document.body.appendChild(dlg);
          if (typeof dlg.showModal === "function") dlg.showModal(); else dlg.setAttribute("open", "");
          dlg.querySelector("[data-community-allow]").focus();
        });
      });
    }
`;

/** Styles for the prompt and the small "Community" tag. */
export const COMMUNITY_ASK_CSS = `
      .community-tag { display:inline-block; margin-left:6px; padding:0 6px; border:1px solid var(--border-strong); border-radius:999px; font-size:10.5px; line-height:16px; color:var(--muted); vertical-align:1px; }
      dialog.community-ask { max-width:min(380px, 90vw); padding:16px; border:1px solid var(--border-strong); border-radius:var(--radius-md); background:var(--bg-surface); color:var(--text); }
      dialog.community-ask p { margin:0 0 12px; font-size:13.5px; line-height:1.45; }
      dialog.community-ask .community-ask-err { color:var(--danger); font-size:12px; }
      dialog.community-ask .community-ask-actions { display:flex; justify-content:flex-end; gap:8px; }
`;
