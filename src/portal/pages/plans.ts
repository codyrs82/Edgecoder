// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Settings > Plans (/portal/settings/plans; docs/plans-design.md): compare tiers, buy a month or a
 * year with Lightning (or Zcash, when ZCASH_PAYMENTS_ENABLED), the current plan, allowance left, renewal date, auto-renew, cancel. Short
 * copy only (owner rule): one line per section at most; the details are in the docs. Everything
 * comes from /portal/api/plans*; the page prices nothing itself.
 *
 * Checkout consent (Terms section 4A, docs/legal/ai-notices.md "Plan checkout"): a paid plan's button
 * stays disabled until the box is ticked, and the buy request carries `consentImmediateSupply`
 * (routes.ts refuses an invoice without it). The line is NOTICES.planCheckout once the 2026-11-30
 * legal notices are on main; it is spelled out here until then.
 *
 * Under the CSP: styles in one nonce'd block, no style attributes, no inline handlers.
 */
import type { FastifyInstance } from "fastify";
import { CSP_NONCE } from "../csp-nonce.js";
import { settingsPage, SETTINGS_HELPERS_SCRIPT } from "./settings-shell.js";
import { once } from "./once.js";
import { WALLET_HELPERS_SCRIPT } from "./wallet.js";

const CSS = `
  <style nonce="${CSP_NONCE}">
    .pl-notice { border: 1px solid var(--brand); background: var(--brand-soft); border-radius: 12px; padding: 10px 14px; margin-bottom: 14px; font-size: 13.5px; }
    .pl-card { border: 1px solid var(--card-border); border-radius: 14px; background: var(--card); padding: 20px; margin-bottom: 16px; }
    .pl-row { display: flex; gap: 18px; flex-wrap: wrap; align-items: baseline; }
    .pl-k { font-size: 12px; color: var(--muted); }
    .pl-v { font-size: 17px; font-weight: 600; font-variant-numeric: tabular-nums; }
    .pl-cycle { display: inline-flex; gap: 6px; margin-bottom: 12px; }
    .pl-cycle button[aria-pressed="true"] { border-color: var(--brand); background: var(--brand-soft); }
    .pl-tiers { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; }
    @media (max-width: 1000px) { .pl-tiers { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
    @media (max-width: 560px) { .pl-tiers { grid-template-columns: 1fr; } }
    .pl-tier { border: 1px solid var(--card-border); border-radius: 12px; padding: 16px; display: flex; flex-direction: column; gap: 8px; background: var(--bg-surface); }
    .pl-tier.cur { border-color: var(--brand); box-shadow: 0 0 0 1px var(--brand) inset; }
    .pl-tier h3 { font-size: 16px; margin: 0; }
    .pl-price { font-size: 22px; font-weight: 650; font-variant-numeric: tabular-nums; }
    .pl-price small { font-size: 12px; color: var(--muted); font-weight: 500; }
    .pl-tier ul { list-style: none; margin: 0; padding: 0; font-size: 13px; color: var(--text-secondary); display: grid; gap: 4px; }
    .pl-tier button { margin-top: auto; }
    .pl-invoice { text-align: center; }
    .pl-invoice img { width: 220px; height: 220px; border-radius: 12px; border: 1px solid var(--card-border); }
    .pl-invoice code { display: block; word-break: break-all; font-size: 11px; margin: 10px 0; max-height: 80px; overflow: auto; }
    .pl-actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-top: 12px; }
    .pl-consent { display: flex; gap: 8px; align-items: flex-start; font-size: 13px; margin: 0 0 12px; cursor: pointer; }
    .pl-consent input { width: auto; min-height: 0; margin: 2px 0 0; flex: none; }
    .pl-consent a { color: var(--brand-2); text-decoration: underline; }
  </style>`;

/** The checkout checkbox (NOTICES.planCheckout in the 2026-11-30 legal notices): (1) start now, (2) the 14-day right lost once it starts. */
export const PLAN_CHECKOUT_CONSENT = "Start my plan now. I understand that once it starts I lose my right to cancel within 14 days.";

const CONTENT = `${CSS}
<div id="plNotice" class="pl-notice" role="status" hidden></div>
<div id="plOff" class="pl-card" hidden>Plans aren't available yet.</div>
<section id="plMain" hidden>
  <div class="pl-card" aria-labelledby="plCurTitle">
    <h3 id="plCurTitle">Your plan</h3>
    <div class="pl-row">
      <div><div class="pl-k">Plan</div><div class="pl-v" id="plTier">–</div></div>
      <div><div class="pl-k">Allowance left</div><div class="pl-v" id="plAllowance">–</div></div>
      <div><div class="pl-k">Renews or ends</div><div class="pl-v" id="plEnd">–</div></div>
      <div><div class="pl-k">Next expiry</div><div class="pl-v" id="plExpiry">–</div></div>
    </div>
    <div class="pl-actions">
      <label class="check" for="plAutoRenew"><input id="plAutoRenew" type="checkbox" role="switch" aria-describedby="plAutoRenewDesc" /> Auto-renew</label>
      <span class="set-desc" id="plAutoRenewDesc">Pays the next term from your bought cSats.</span>
      <button type="button" id="plCancel" class="btn" hidden>Cancel renewal</button>
      <span class="set-desc" id="plChange" role="status"></span>
    </div>
  </div>
  <div class="pl-card">
    <div class="pl-cycle" role="group" aria-label="Billing">
      <button type="button" class="btn" id="plMonthly" aria-pressed="true">Monthly</button>
      <button type="button" class="btn" id="plAnnual" aria-pressed="false">Annual</button>
    </div>
    <div class="pl-cycle" role="group" aria-label="Pay with" id="plRail" hidden>
      <button type="button" class="btn" id="plRailLn" aria-pressed="true">Lightning</button>
      <button type="button" class="btn" id="plRailZec" aria-pressed="false">Zcash</button>
    </div>
    <label class="pl-consent" for="plConsent"><input id="plConsent" type="checkbox" /><span>${PLAN_CHECKOUT_CONSENT} <a href="/terms#4a-plans" target="_blank" rel="noopener">Terms</a></span></label>
    <div class="pl-tiers" id="plTiers"></div>
  </div>
  <div class="pl-card pl-invoice" id="plInvoice" hidden>
    <h3 id="plInvoiceTitle">Pay with Lightning</h3>
    <img id="plQr" alt="Lightning invoice QR code" hidden />
    <code id="plInvoiceText"></code>
    <div class="pl-actions">
      <button type="button" class="btn" id="plCopy">Copy invoice</button>
      <a class="btn primary" id="plOpenWallet" href="#">Open wallet</a>
      <span class="set-desc" id="plInvoiceStatus" role="status" aria-live="polite"></span>
    </div>
  </div>
</section>`;

const SCRIPT = SETTINGS_HELPERS_SCRIPT + WALLET_HELPERS_SCRIPT + `
    const $ = (id) => document.getElementById(id);
    const st = { view: null, cycle: "monthly", poll: null, intent: null, rail: "lightning", zec: null };
    const day = (ms) => ms ? new Date(ms).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : "–";
    const usd = (n) => "$" + Number(n).toLocaleString("en-US", { maximumFractionDigits: 2 });
    const PRIORITY = { standard: "Standard queue", priority: "Priority queue", top: "Top of the queue" };
    function render() {
      const v = st.view;
      if (!v) return;
      $("plOff").hidden = v.enabled;
      $("plMain").hidden = !v.enabled;
      if (!v.enabled) return;
      $("plNotice").hidden = !v.notice;
      $("plNotice").textContent = v.notice || "";
      const c = v.current;
      $("plTier").textContent = c.label + (c.cycle ? " · " + c.cycle : "") + (c.inGrace ? " (grace)" : "");
      const a = v.allowance;
      $("plAllowance").textContent = a && a.planCSats !== null ? fmtSats(a.planCSats) + " cSats" : "–";
      $("plEnd").textContent = c.next ? day(c.next.endMs) : c.termEndMs ? day(c.termEndMs) : "–";
      $("plExpiry").textContent = a && a.nextPlanExpiry ? fmtSats(a.nextPlanExpiry.credits) + " on " + day(a.nextPlanExpiry.atMs) : "–";
      $("plAutoRenew").checked = !!c.autoRenew;
      $("plCancel").hidden = !(c.autoRenew || c.pendingChange);
      $("plChange").textContent = c.pendingChange ? "At renewal: " + c.pendingChange.tier + " · " + c.pendingChange.cycle : "";
      $("plMonthly").setAttribute("aria-pressed", String(st.cycle === "monthly"));
      $("plAnnual").setAttribute("aria-pressed", String(st.cycle === "annual"));
      $("plRailLn").setAttribute("aria-pressed", String(st.rail === "lightning"));
      $("plRailZec").setAttribute("aria-pressed", String(st.rail === "zcash"));
      const box = $("plTiers");
      box.replaceChildren();
      for (const t of v.tiers) {
        const card = el("div", { class: "pl-tier" + (t.id === c.tier ? " cur" : "") });
        card.appendChild(el("h3", {}, t.label));
        const q = st.cycle === "annual" ? t.annual : t.monthly;
        const price = el("div", { class: "pl-price" }, t.priceUsdMonthly ? usd(q.usd) : "Pay as you go");
        if (t.priceUsdMonthly) price.appendChild(el("small", {}, st.cycle === "annual" ? " / year" : " / month"));
        card.appendChild(price);
        if (q.sats) card.appendChild(el("div", { class: "pl-k" }, "≈ " + fmtSats(q.sats) + " sats today"));
        const ul = el("ul");
        const li = (s) => ul.appendChild(el("li", {}, s));
        if (t.allowanceCSats) li(fmtSats(t.allowanceCSats) + " cSats a month");
        li(t.workspaceHoursPerMonth ? t.workspaceHoursPerMonth + " cloud workspace hours a month" : "Cloud workspaces billed per minute");
        li(t.cloudSessionsAtOnce + " cloud session" + (t.cloudSessionsAtOnce === 1 ? "" : "s") + " at once");
        li(fmtSats(t.dailyCloudCapCSats) + " cSats a day in the cloud");
        li(t.bits + " Bits");
        li(PRIORITY[t.priority] || t.priority);
        card.appendChild(ul);
        const same = t.id === c.tier && (!c.cycle || c.cycle === st.cycle);
        const b = el("button", { type: "button", class: "btn" + (t.id !== "free" && !same ? " primary" : "") }, same ? (t.id === "free" ? "Current" : "Renew") : t.id === "free" ? "Switch to Free" : "Choose " + t.label);
        if (same && t.id === "free") b.disabled = true;
        // A paid plan needs the checkout box (Free, a scheduled change, needs nothing to be paid).
        if (t.id !== "free") { b.classList.add("pl-needs-consent"); b.disabled = !$("plConsent").checked; }
        b.addEventListener("click", () => buy(t.id));
        card.appendChild(b);
        box.appendChild(card);
      }
    }
    async function load() {
      const r = await call("/portal/api/plans");
      if (r.ok) { st.view = r.json; render(); }
    }
    async function buy(tier) {
      const r = await call("/portal/api/plans/buy", { method: "POST", body: JSON.stringify({ tier, cycle: st.cycle, consentImmediateSupply: $("plConsent").checked, rail: st.rail }) });
      if (!r.ok) { $("plChange").textContent = r.json.message || "Couldn't start the purchase."; return; }
      if (r.json.scheduled) { $("plChange").textContent = "Scheduled for your renewal."; return load(); }
      if (r.json.zcash) return showZcash(r.json.zcash, r.json.qrSvg);
      showInvoice(r.json);
    }
    const ZEC_STATUS = {
      waiting: () => "Waiting for payment…",
      partial: (d) => "Received " + d.receivedZec + " of " + d.zec + " ZEC.",
      confirming: (d) => "Payment seen. Confirmations: " + (d.confirmations ?? 0) + " of " + d.required + ".",
      settled: () => "Paid. Your plan is on.",
      underpaid: (d) => "Paid too little for the plan: +" + fmtSats(d.boughtCSats) + " cSats to your balance instead.",
      late: (d) => "Paid after the quote expired: +" + fmtSats(d.boughtCSats) + " cSats to your balance instead.",
      expired: () => "This quote expired. Choose the plan again for a new one.",
    };
    function showZcash(d, qrSvg) {
      st.intent = null; st.zec = d;
      $("plInvoice").hidden = false;
      $("plInvoiceTitle").textContent = "Send " + d.zec + " ZEC (" + usd(d.usd) + ") within 30 minutes";
      $("plInvoiceText").textContent = d.address;
      $("plCopy").textContent = "Copy address";
      const qr = typeof qrSvg === "string" && qrSvg.startsWith("<svg") ? qrSvg : "";
      $("plQr").hidden = !qr;
      if (qr) { $("plQr").setAttribute("src", "data:image/svg+xml;base64," + btoa(qr)); $("plQr").setAttribute("alt", "Zcash payment QR code"); }
      $("plOpenWallet").setAttribute("href", d.uri);
      renderZecStatus(d);
      if (st.poll) clearInterval(st.poll);
      st.poll = setInterval(checkZcash, 15000);
      $("plInvoice").scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
    function renderZecStatus(d) {
      $("plInvoiceStatus").textContent = (ZEC_STATUS[d.status] || ZEC_STATUS.waiting)(d);
      if (["settled", "underpaid", "late", "expired"].includes(d.status) && !(d.status === "settled" && d.plan && !d.plan.applied)) { clearInterval(st.poll); st.poll = null; if (d.status !== "expired") load(); }
    }
    async function checkZcash() {
      if (!st.zec || document.hidden) return;
      const r = await call("/portal/api/zcash/invoices/" + encodeURIComponent(st.zec.invoiceId));
      if (r.ok && r.json.zcash) { st.zec = r.json.zcash; renderZecStatus(r.json.zcash); }
    }
    function showInvoice(d) {
      st.intent = d.intentId; st.zec = null;
      $("plCopy").textContent = "Copy invoice";
      $("plQr").setAttribute("alt", "Lightning invoice QR code");
      $("plInvoice").hidden = false;
      $("plInvoiceTitle").textContent = "Pay " + fmtSats(d.amountSats) + " sats (" + usd(d.usd) + ")";
      $("plInvoiceText").textContent = d.invoice;
      const qr = typeof d.qrSvg === "string" && d.qrSvg.startsWith("<svg") ? d.qrSvg : "";
      $("plQr").hidden = !qr;
      if (qr) $("plQr").setAttribute("src", "data:image/svg+xml;base64," + btoa(qr));
      $("plOpenWallet").setAttribute("href", "lightning:" + d.invoice);
      $("plInvoiceStatus").textContent = "Waiting for payment…";
      if (st.poll) clearInterval(st.poll);
      st.poll = setInterval(check, 3000);
      $("plInvoice").scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
    async function check() {
      if (!st.intent) return;
      const r = await call("/portal/api/plans/purchase/" + encodeURIComponent(st.intent));
      if (!r.ok) return;
      if (r.json.status === "settled") {
        clearInterval(st.poll); st.poll = null; st.intent = null;
        $("plInvoiceStatus").textContent = "Paid. Your plan is on.";
        setTimeout(() => { $("plInvoice").hidden = true; }, 4000);
        load();
      } else if (r.json.status === "expired") {
        clearInterval(st.poll); st.poll = null;
        $("plInvoiceStatus").textContent = "This invoice expired. Choose the plan again for a new one.";
      }
    }
    async function settings(body) {
      const r = await call("/portal/api/plans/settings", { method: "POST", body: JSON.stringify(body) });
      if (r.ok) { st.view = r.json; render(); }
    }
    $("plConsent").addEventListener("change", () => { for (const b of document.querySelectorAll(".pl-needs-consent")) b.disabled = !$("plConsent").checked; });
    $("plMonthly").addEventListener("click", () => { st.cycle = "monthly"; render(); });
    $("plAnnual").addEventListener("click", () => { st.cycle = "annual"; render(); });
    $("plRailLn").addEventListener("click", () => { st.rail = "lightning"; render(); });
    $("plRailZec").addEventListener("click", () => { st.rail = "zcash"; render(); });
    call("/portal/api/zcash").then((r) => { if (r && r.ok && r.json.enabled) $("plRail").hidden = false; }).catch(() => undefined);
    $("plAutoRenew").addEventListener("change", (e) => settings({ autoRenew: e.target.checked }));
    $("plCancel").addEventListener("click", () => settings({ cancel: true }));
    $("plCopy").addEventListener("click", async () => { try { await navigator.clipboard.writeText($("plInvoiceText").textContent); $("plCopy").textContent = "Copied"; } catch {} });
    load();
`;

export function registerPlansPage(app: FastifyInstance): void {
  const page = once(() => settingsPage("plans", "Monthly or yearly cSats with perks.", CONTENT, SCRIPT, { wide: true }));
  app.get("/portal/settings/plans", async (_req, reply) => reply.type("text/html").send(page()));
}
