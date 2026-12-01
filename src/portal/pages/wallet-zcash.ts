// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Wallet page: Fund with Zcash (ZCASH_PAYMENTS_ENABLED; docs/plans-design.md "Built: step 4"). The
 * button shows only when GET /portal/api/zcash says Zcash is on. A USD amount gets a shielded
 * address and ZEC amount for 30 minutes (POST /portal/api/zcash/topup); the page then polls the
 * invoice (GET /portal/api/zcash/invoices/:id) until it is credited. The script runs inside the
 * wallet page's script (its $, call, fmtNum, loadOverview and showStep).
 */
import { icon } from "./design-system.js";

export const WALLET_ZCASH_STEP = `        <div class="wl-step" id="stepZcash" hidden>
          <div class="wl-faint">Pay from a Zcash wallet (shielded). cSats arrive after 10 confirmations, about 15 minutes.</div>
          <div class="wl-custom u-mt-6" id="zecAmountWrap">
            <label for="zecUsd">Amount in USD</label>
            <input id="zecUsd" type="number" inputmode="decimal" min="1" max="1000" step="1" value="20" />
            <button class="primary wl-primary u-mt-6" id="zecCreateBtn">Get a Zcash address</button>
          </div>
          <div class="wl-invoice" id="zecInvoice" hidden>
            <div>
              <img class="wl-qr" id="zecQr" alt="Zcash payment QR code. Scan it with your wallet." hidden />
            </div>
            <div>
              <div class="wl-faint" id="zecSummary"></div>
              <div class="wl-addr u-mt-6" id="zecAddress" tabindex="0" aria-label="Zcash address for this payment"></div>
              <div class="wl-inv-actions">
                <button class="primary" id="zecCopyBtn">${icon("copy", 14)}<span id="zecCopyLabel">Copy address</span></button>
                <a class="btn" id="zecOpenLink" href="#">${icon("external", 14)}Open in wallet</a>
              </div>
              <div class="wl-faint u-mt-6" id="zecStatus" role="status" aria-live="polite"></div>
            </div>
          </div>
          <div class="wl-err hidden" id="zecError" role="alert"></div>
        </div>`;

export const WALLET_ZCASH_SCRIPT = String.raw`    /* ── Fund with Zcash (ZCASH_PAYMENTS_ENABLED): a shielded address per payment, credited after its confirmations ── */
    let zecPoll = null;
    let zecInvoice = null;
    function stopZecPolling() { clearInterval(zecPoll); zecPoll = null; }
    function zecError(text) { const e = $("zecError"); e.textContent = text || ""; e.classList.toggle("hidden", !text); }
    const ZEC_STATUS = {
      waiting: () => "Waiting for your payment…",
      partial: (d) => "Received " + d.receivedZec + " of " + d.zec + " ZEC.",
      confirming: (d) => "Payment seen. Confirmations: " + (d.confirmations ?? 0) + " of " + d.required + ".",
      settled: (d) => "Paid. +" + fmtNum(d.boughtCSats, 3) + " cSats.",
      late: (d) => "Paid after the quote expired: +" + fmtNum(d.boughtCSats, 3) + " cSats.",
      expired: () => "This quote expired. Get a new address to pay.",
    };
    function renderZec(d) {
      zecInvoice = d;
      $("zecInvoice").hidden = false;
      $("zecAmountWrap").hidden = true;
      $("zecSummary").textContent = "Send exactly " + d.zec + " ZEC ($" + d.usd + ") before " + new Date(d.expiresAtMs).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }) + ".";
      $("zecAddress").textContent = d.address;
      $("zecOpenLink").setAttribute("href", d.uri);
      $("zecStatus").textContent = (ZEC_STATUS[d.status] || ZEC_STATUS.waiting)(d);
      if (d.status === "settled" || d.status === "late" || d.status === "expired") { stopZecPolling(); if (d.status !== "expired") loadOverview().catch(() => undefined); }
    }
    async function createZec() {
      zecError("");
      const usd = Number($("zecUsd").value);
      const r = await call("/portal/api/zcash/topup", { method: "POST", body: JSON.stringify({ usd }) }).catch(() => ({ ok: false, json: {} }));
      if (!r.ok || !r.json.zcash) { zecError(r.json.message || "Couldn't get a Zcash address (" + (r.json.error || r.status || "network error") + ")."); return; }
      const qr = typeof r.json.qrSvg === "string" && r.json.qrSvg.startsWith("<svg") ? r.json.qrSvg : "";
      $("zecQr").hidden = !qr;
      if (qr) $("zecQr").setAttribute("src", "data:image/svg+xml;base64," + btoa(qr)); else $("zecQr").removeAttribute("src");
      renderZec(r.json.zcash);
      stopZecPolling();
      zecPoll = setInterval(async () => {
        if (!zecInvoice || document.hidden) return;
        const s = await call("/portal/api/zcash/invoices/" + encodeURIComponent(zecInvoice.invoiceId)).catch(() => null);
        if (s && s.ok && s.json.zcash) renderZec(s.json.zcash);
      }, 15000);
    }
    $("fundZecBtn").addEventListener("click", () => { showStep("stepZcash"); if (!zecInvoice) { $("zecAmountWrap").hidden = false; $("zecInvoice").hidden = true; } });
    $("zecCreateBtn").addEventListener("click", () => createZec().catch((e) => zecError(String(e.message || e))));
    $("zecCopyBtn").addEventListener("click", async () => {
      if (!zecInvoice) return;
      try { await navigator.clipboard.writeText(zecInvoice.address); $("zecCopyLabel").textContent = "Copied"; } catch { $("zecCopyLabel").textContent = "Press Ctrl/Cmd+C"; }
      setTimeout(() => { $("zecCopyLabel").textContent = "Copy address"; }, 1800);
    });
    call("/portal/api/zcash").then((r) => { if (r && r.ok && r.json.enabled) $("fundZecBtn").hidden = false; }).catch(() => undefined);`;
