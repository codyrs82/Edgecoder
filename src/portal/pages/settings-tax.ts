// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import type { FastifyInstance } from "fastify";
import { CSP_NONCE } from "../csp-nonce.js";
import { SETTINGS_HELPERS_SCRIPT, settingsPage } from "./settings-shell.js";
import { CERTIFICATIONS, US_ENTITY_LABELS, countries } from "../tax/validation.js";
import { escapeHtml } from "./escape.js";

/**
 * Settings > Tax info (/portal/settings/tax): the host's W-9 (US persons) or W-8BEN / W-8BEN-E
 * (everyone else), the form on file (last 4 of the TIN only), the annual earnings statement and,
 * for system admins, the 1099 export. The APIs are in src/portal/tax/routes.ts; the long
 * explanation is in docs/host-tax-info.md. The apps link here and never collect TINs.
 */
export function registerSettingsTaxPage(app: FastifyInstance): void {
  app.get("/portal/settings/tax", async (_req, reply) => {
    const countryOptions = countries()
      .map((c) => `<option value="${c.code}">${escapeHtml(c.name)}</option>`)
      .join("");
    const usEntityOptions = Object.entries(US_ENTITY_LABELS)
      .map(([k, v]) => `<option value="${k}">${escapeHtml(v)}</option>`)
      .join("");
    const certs = JSON.stringify(CERTIFICATIONS).replace(/</g, "\\u003c");
    const thisYear = new Date().getUTCFullYear();
    const yearOptions = [thisYear, thisYear - 1, thisYear - 2].map((y) => `<option value="${y}">${y}</option>`).join("");
    const content = `
    <style nonce="${CSP_NONCE}">
      .tax-form { display:flex; flex-direction:column; gap:10px; max-width:620px; }
      .tax-form label { font-size:12.5px; color:var(--text-secondary); display:block; margin-bottom:3px; }
      .tax-form input[type=text], .tax-form select { width:100%; }
      .tax-grid { display:grid; grid-template-columns:1fr 1fr; gap:10px; }
      .tax-cert { white-space:pre-wrap; font-size:12.5px; background:var(--bg-elevated); border:1px solid var(--card-border); border-radius:var(--radius-sm); padding:10px 12px; max-height:220px; overflow:auto; }
      .tax-err { color:var(--danger); font-size:12px; margin-top:2px; }
      .tax-radio { display:flex; gap:16px; flex-wrap:wrap; }
      .tax-radio label { display:flex; align-items:center; gap:6px; color:var(--text); font-size:13px; margin:0; }
      table.tax-table { width:100%; font-size:12.5px; }
      @media (max-width: 600px) { .tax-grid { grid-template-columns:1fr; } }
    </style>
    <h2 class="set-title">Tax info</h2>
    <p class="set-lead">Hosts who get paid add tax info once. <a href="https://github.com/codyrs82/Edgecoder/blob/main/docs/host-tax-info.md" target="_blank" rel="noopener">Why and how it's kept</a>.</p>
    <div id="taxBanner" class="callout warn hidden" role="status"></div>
    <div id="taxError" class="callout warn hidden"></div>

    <div class="card" id="taxOnFile">
      <h3 class="u-mt-0">On file</h3>
      <div id="taxOnFileText" class="muted">Loading…</div>
    </div>

    <div class="card">
      <h3 class="u-mt-0" id="taxFormTitle">Add your tax info</h3>
      <div class="tax-form" id="taxForm">
        <div>
          <label>Are you a US person (US citizen, resident, or US company)?</label>
          <div class="tax-radio">
            <label><input type="radio" name="taxUs" value="yes" /> Yes (W-9)</label>
            <label><input type="radio" name="taxUs" value="no" /> No</label>
          </div>
        </div>
        <div id="taxForeignKind" class="hidden">
          <label>You are</label>
          <div class="tax-radio">
            <label><input type="radio" name="taxForeignKind" value="w8ben" /> An individual (W-8BEN)</label>
            <label><input type="radio" name="taxForeignKind" value="w8ben_e" /> A company or other entity (W-8BEN-E)</label>
          </div>
        </div>
        <div id="taxFields" class="hidden tax-form">
          <div><label for="taxLegalName" id="taxLegalNameLabel">Legal name (as on your tax return)</label><input id="taxLegalName" type="text" maxlength="200" autocomplete="name" /><div class="tax-err" data-err="legalName"></div></div>
          <div id="taxBusinessWrap"><label for="taxBusinessName">Business name, if different (optional)</label><input id="taxBusinessName" type="text" maxlength="200" autocomplete="organization" /></div>
          <div id="taxUsEntityWrap" class="hidden"><label for="taxUsEntity">Federal tax classification</label><select id="taxUsEntity">${usEntityOptions}</select><div class="tax-err" data-err="entityType"></div></div>
          <div id="taxLlcWrap" class="hidden"><label for="taxLlcClass">LLC taxed as</label><select id="taxLlcClass"><option value="disregarded">Single-member (disregarded)</option><option value="c">C corporation</option><option value="s">S corporation</option><option value="p">Partnership</option></select><div class="tax-err" data-err="llcTaxClass"></div></div>
          <div id="taxOtherWrap" class="hidden"><label for="taxOtherDesc">Describe the classification</label><input id="taxOtherDesc" type="text" maxlength="100" /><div class="tax-err" data-err="otherEntityDescription"></div></div>
          <div id="taxForeignEntityWrap" class="hidden"><label for="taxForeignEntity">Entity type</label><select id="taxForeignEntity"><option value="corporation">Corporation</option><option value="partnership">Partnership</option><option value="disregarded">Disregarded entity</option><option value="trust">Trust</option><option value="other">Other</option></select><div class="tax-err" data-err="entityType"></div></div>
          <div id="taxFatcaWrap" class="hidden"><label for="taxFatca">FATCA status (optional, for example "Active NFFE")</label><input id="taxFatca" type="text" maxlength="100" /></div>
          <div id="taxCountryWrap" class="hidden"><label for="taxCountry">Country of tax residence</label><select id="taxCountry"><option value="">Choose…</option>${countryOptions}</select><div class="tax-err" data-err="taxCountry"></div></div>
          <div><label for="taxLine1">Address</label><input id="taxLine1" type="text" maxlength="200" autocomplete="address-line1" placeholder="Street and number" /><div class="tax-err" data-err="address.line1"></div></div>
          <div><input id="taxLine2" type="text" maxlength="200" autocomplete="address-line2" placeholder="Apartment, suite (optional)" aria-label="Address line 2" /></div>
          <div class="tax-grid">
            <div><label for="taxCity">City</label><input id="taxCity" type="text" maxlength="100" autocomplete="address-level2" /><div class="tax-err" data-err="address.city"></div></div>
            <div><label for="taxRegion" id="taxRegionLabel">State</label><input id="taxRegion" type="text" maxlength="100" autocomplete="address-level1" /><div class="tax-err" data-err="address.region"></div></div>
            <div><label for="taxPostal" id="taxPostalLabel">ZIP code</label><input id="taxPostal" type="text" maxlength="20" autocomplete="postal-code" /><div class="tax-err" data-err="address.postalCode"></div></div>
            <div id="taxAddrCountryWrap" class="hidden"><label for="taxAddrCountry">Country</label><select id="taxAddrCountry"><option value="">Choose…</option>${countryOptions}</select><div class="tax-err" data-err="address.country"></div></div>
          </div>
          <div id="taxUsTinWrap" class="hidden">
            <label for="taxTinKind" id="taxTinLabel">Taxpayer ID</label>
            <div class="tax-grid">
              <select id="taxTinKind"><option value="ssn">SSN</option><option value="itin">ITIN</option><option value="ein">EIN</option></select>
              <input id="taxTin" type="text" maxlength="11" inputmode="numeric" autocomplete="off" spellcheck="false" placeholder="123-45-6789" aria-label="Taxpayer ID" />
            </div>
            <div class="tax-err" data-err="tinKind"></div><div class="tax-err" data-err="tin"></div>
          </div>
          <div id="taxForeignTinWrap" class="hidden">
            <label for="taxForeignTin">Tax ID from your country</label>
            <input id="taxForeignTin" type="text" maxlength="40" autocomplete="off" spellcheck="false" />
            <label class="u-mt-6"><input type="checkbox" id="taxNoForeignTin" /> My country doesn't issue me one</label>
            <div class="tax-err" data-err="foreignTin"></div>
          </div>
          <div id="taxTreatyWrap" class="hidden">
            <label><input type="checkbox" id="taxTreatyOn" /> Claim tax treaty benefits (optional)</label>
            <div id="taxTreatyFields" class="hidden tax-grid u-mt-6">
              <div><label for="taxTreatyArticle">Treaty article</label><input id="taxTreatyArticle" type="text" maxlength="40" placeholder="e.g. Article 7" /></div>
              <div><label for="taxTreatyRate">Withholding rate claimed (%)</label><input id="taxTreatyRate" type="text" inputmode="decimal" maxlength="5" placeholder="0" /></div>
              <div><label for="taxTreatyIncome">Type of income</label><input id="taxTreatyIncome" type="text" maxlength="100" placeholder="Business profits" /></div>
              <div><label for="taxTreatyWhy">Conditions (optional)</label><input id="taxTreatyWhy" type="text" maxlength="500" /></div>
            </div>
            <div class="tax-err" data-err="treaty"></div>
          </div>
          <div>
            <label>Certification</label>
            <div class="tax-cert" id="taxCertText"></div>
          </div>
          <div><label><input type="checkbox" id="taxCertify" /> I certify the above under penalties of perjury.</label><div class="tax-err" data-err="signature.certify"></div></div>
          <div class="tax-grid">
            <div><label for="taxSignName">Type your full name to sign</label><input id="taxSignName" type="text" maxlength="200" autocomplete="name" /><div class="tax-err" data-err="signature.name"></div></div>
            <div id="taxCapacityWrap" class="hidden"><label for="taxCapacity">Your capacity</label><input id="taxCapacity" type="text" maxlength="100" placeholder="Director" /><div class="tax-err" data-err="signature.capacity"></div></div>
          </div>
          <div><button class="primary" id="taxSubmit">Sign and save</button> <span id="taxNote" class="muted"></span></div>
        </div>
      </div>
    </div>

    <div class="card">
      <h3 class="u-mt-0">Earnings statement</h3>
      <div class="row"><select id="taxYear" aria-label="Year">${yearOptions}</select><button id="taxStatementBtn">Show</button></div>
      <div id="taxStatement" class="u-mt-10"></div>
    </div>

    <div class="card hidden" id="tax1099Card">
      <h3 class="u-mt-0">1099 export (admin)</h3>
      <p class="muted">US payees paid in the year, with full tax IDs. Needs your second factor; every export is audited.</p>
      <div class="row"><select id="tax1099Year" aria-label="Tax year">${yearOptions}</select><button id="tax1099Btn">Export CSV</button></div>
      <div id="tax1099Note" class="muted u-mt-6"></div>
    </div>`;
    const script = `
    ${SETTINGS_HELPERS_SCRIPT}
    const CERTS = ${certs};
    const $ = (id) => document.getElementById(id);
    const show = (id, on) => $(id).classList.toggle("hidden", !on);
    let formType = null;
    function radio(name) { const r = document.querySelector("input[name=" + name + "]:checked"); return r ? r.value : null; }
    function layout() {
      const us = radio("taxUs");
      show("taxForeignKind", us === "no");
      formType = us === "yes" ? "w9" : us === "no" ? radio("taxForeignKind") : null;
      show("taxFields", !!formType);
      if (!formType) return;
      const w9 = formType === "w9", entity = formType === "w8ben_e";
      show("taxUsEntityWrap", w9);
      const ue = $("taxUsEntity").value;
      show("taxLlcWrap", w9 && ue === "llc");
      show("taxOtherWrap", w9 && ue === "other");
      show("taxForeignEntityWrap", entity);
      show("taxFatcaWrap", entity);
      show("taxCountryWrap", !w9);
      show("taxAddrCountryWrap", !w9);
      show("taxUsTinWrap", true);
      $("taxTinLabel").textContent = w9 ? "Taxpayer ID" : "US taxpayer ID, if you have one (optional)";
      show("taxForeignTinWrap", !w9);
      show("taxTreatyWrap", formType === "w8ben");
      show("taxTreatyFields", formType === "w8ben" && $("taxTreatyOn").checked);
      show("taxCapacityWrap", entity || (w9 && ue !== "individual"));
      $("taxLegalNameLabel").textContent = entity ? "Legal name of the entity" : w9 && ue !== "individual" ? "Legal name (as on your tax return)" : "Your full legal name";
      $("taxRegionLabel").textContent = w9 ? "State (2 letters)" : "Region (optional)";
      $("taxPostalLabel").textContent = w9 ? "ZIP code" : "Postal code";
      $("taxCertText").textContent = (CERTS[formType] || []).join("\\n");
    }
    for (const el of document.querySelectorAll("input[name=taxUs], input[name=taxForeignKind]")) el.addEventListener("change", layout);
    for (const id of ["taxUsEntity", "taxTreatyOn"]) $(id).addEventListener("change", layout);
    function clearErrors() { for (const e of document.querySelectorAll(".tax-err")) e.textContent = ""; }
    function showErrors(errors) {
      let shown = false;
      for (const [k, v] of Object.entries(errors || {})) {
        const e = document.querySelector('.tax-err[data-err="' + k + '"]') || document.querySelector('.tax-err[data-err="' + k.split(".")[0] + '"]');
        if (e) { e.textContent = v; shown = true; }
      }
      if (!shown) $("taxNote").textContent = Object.values(errors || {})[0] || "Check the form.";
    }
    function body() {
      const w9 = formType === "w9";
      const b = {
        usPerson: w9, formType,
        legalName: $("taxLegalName").value, businessName: $("taxBusinessName").value,
        entityType: w9 ? $("taxUsEntity").value : formType === "w8ben" ? "individual" : $("taxForeignEntity").value,
        address: { line1: $("taxLine1").value, line2: $("taxLine2").value, city: $("taxCity").value, region: $("taxRegion").value, postalCode: $("taxPostal").value, country: w9 ? "US" : $("taxAddrCountry").value },
        taxCountry: w9 ? "US" : $("taxCountry").value,
        tin: $("taxTin").value, tinKind: $("taxTinKind").value,
        signature: { name: $("taxSignName").value, capacity: $("taxCapacity").value, certify: $("taxCertify").checked }
      };
      if (w9 && b.entityType === "llc") b.llcTaxClass = $("taxLlcClass").value;
      if (w9 && b.entityType === "other") b.otherEntityDescription = $("taxOtherDesc").value;
      if (!w9) { b.foreignTin = $("taxForeignTin").value; b.foreignTinNotRequired = $("taxNoForeignTin").checked; }
      if (formType === "w8ben_e") b.fatcaStatus = $("taxFatca").value;
      if (formType === "w8ben" && $("taxTreatyOn").checked) b.treaty = { country: b.taxCountry, article: $("taxTreatyArticle").value, ratePct: Number($("taxTreatyRate").value || 0), incomeType: $("taxTreatyIncome").value, explanation: $("taxTreatyWhy").value };
      return b;
    }
    function renderStatus(s) {
      const p = s.profile;
      $("taxOnFileText").textContent = p
        ? p.form + " · " + (p.tinLast4 ? "tax ID ending " + p.tinLast4 + " · " : "") + "signed " + new Date(p.signedAtMs).toLocaleDateString() + (p.expiresAtMs ? " · valid until " + new Date(p.expiresAtMs).toLocaleDateString() : "") + (s.profileState === "expired" ? " · EXPIRED" : "")
        : "Nothing on file.";
      $("taxFormTitle").textContent = p ? "Update your tax info" : "Add your tax info";
      const banner = $("taxBanner");
      if (s.needed) {
        banner.textContent = s.state === "notice" && s.enforceFromMs
          ? "Add your tax info to keep getting paid. Payouts pause from " + new Date(s.enforceFromMs).toLocaleDateString() + " without it."
          : "Add your tax info to keep getting paid. Payouts are paused until you do; your earnings are kept.";
        banner.classList.remove("hidden");
      } else banner.classList.add("hidden");
      if (!s.configured) { $("taxError").textContent = "Tax info can't be saved on this server yet."; $("taxError").classList.remove("hidden"); }
    }
    async function loadStatus() {
      const r = await call("/portal/api/tax/status", { method: "GET", headers: {} });
      if (!r.ok) { $("taxOnFileText").textContent = "Could not load."; return; }
      renderStatus(r.json);
    }
    $("taxSubmit").addEventListener("click", async () => {
      if (!formType) return;
      clearErrors(); $("taxNote").textContent = "Saving…";
      const r = await call("/portal/api/tax/profile", { method: "PUT", body: JSON.stringify(body()) });
      if (r.ok) {
        $("taxNote").textContent = "Saved.";
        $("taxTin").value = ""; $("taxForeignTin").value = ""; $("taxCertify").checked = false;
        await loadStatus();
        return;
      }
      $("taxNote").textContent = "";
      if (r.json.errors) showErrors(r.json.errors);
      else $("taxNote").textContent = r.json.detail || r.json.error || "Could not save.";
    });
    $("taxStatementBtn").addEventListener("click", async () => {
      const out = $("taxStatement"); out.textContent = "Loading…";
      const r = await call("/portal/api/tax/statement?year=" + encodeURIComponent($("taxYear").value), { method: "GET", headers: {} });
      out.textContent = "";
      if (!r.ok) { out.textContent = r.json.detail || "Could not load your payouts."; return; }
      const s = r.json;
      out.appendChild(el("div", {}, s.year + ": " + fmtNum(s.totalSats, 0) + " sats paid, $" + fmtNum(s.totalUsd, 2) + " at the BTC price when each was paid" + (s.unpricedPayouts ? " (" + s.unpricedPayouts + " without a price on record)" : "") + "."));
      if (s.payee && s.payee.name) out.appendChild(el("div", { class: "muted" }, "Payee: " + s.payee.name + (s.payee.form ? " · " + s.payee.form : "") + (s.payee.tinLast4 ? " · tax ID ending " + s.payee.tinLast4 : "")));
      if (!s.payouts.length) return;
      const t = el("table", { class: "tax-table u-mt-6" });
      const h = el("tr"); for (const c of ["Paid", "Sats", "BTC/USD", "USD"]) h.appendChild(el("th", {}, c)); t.appendChild(h);
      for (const p of s.payouts) {
        const tr = el("tr");
        tr.appendChild(el("td", {}, new Date(p.settledAtMs).toLocaleDateString()));
        tr.appendChild(el("td", {}, fmtNum(p.sats, 0)));
        tr.appendChild(el("td", {}, p.btcUsd ? fmtNum(p.btcUsd, 0) : "–"));
        tr.appendChild(el("td", {}, p.usd === null ? "–" : "$" + fmtNum(p.usd, 2)));
        t.appendChild(tr);
      }
      out.appendChild(t);
    });
    $("tax1099Btn").addEventListener("click", async () => {
      const year = Number($("tax1099Year").value);
      const typed = window.prompt("This file holds full tax IDs. Type EXPORT " + year + " to continue.");
      if (typed === null) return;
      const note = $("tax1099Note"); note.textContent = "Exporting…";
      const res = await fetch("/portal/api/admin/tax/1099-export", { method: "POST", credentials: "include", headers: { "content-type": "application/json" }, body: JSON.stringify({ year, confirm: typed.trim() }) });
      if (!res.ok) { let j = {}; try { j = await res.json(); } catch {} note.textContent = "Not exported: " + (j.detail || j.error || res.status); return; }
      const blob = await res.blob();
      const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = "edgecoder-1099-" + year + ".csv"; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
      note.textContent = "Exported (audit " + (res.headers.get("x-audit-id") || "") + ").";
    });
    (async () => {
      const me = await requireAuth();
      revealSettingsAdminTab(me);
      const user = me.user || {};
      if (user.roles && user.roles.isSystemAdmin) $("tax1099Card").classList.remove("hidden");
      await loadStatus();
    })().catch((err) => { $("taxError").textContent = "Could not load: " + String(err.message || err); $("taxError").classList.remove("hidden"); });
    `;
    return reply.type("text/html").send(settingsPage("tax", "Tax info for payouts.", content, script));
  });
}
