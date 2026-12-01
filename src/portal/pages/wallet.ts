// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Settings > Wallet (/portal/settings/plan): balance and Add funds (Lightning top-up with a live
 * invoice, or Fund with Bitcoin on-chain to a deposit address when the coordinator has
 * ONCHAIN_ENABLED), where your sats go (buying is free unless the coordinator sets a purchase fee; EdgeCoder
 * keeps the 5 % network fee of every compute payment), Earnings & withdrawals
 * (earned, held, available, paid; payout methods; payout history with the asset), and Activity.
 * Design: docs/design/wallet-and-market.md. All numbers come from the coordinator through
 * /portal/api/wallet/overview, /portal/api/wallet/topup and /wallet/payouts*; the page never
 * prices anything itself except the preview of the purchase fee before an invoice exists, which
 * uses the coordinator's own rate (purchaseFeeBps) and is replaced by the invoice's figures.
 *
 * Under the CSP: styles in one nonce'd block, no style attributes, no inline handlers.
 */
import { WALLET_ACTIVITY_LIB } from "./wallet-activity-script.js";
import * as BL from "../../common/buy-limits.js";
import * as O from "../../common/onboarding.js";
import { CSP_NONCE } from "../csp-nonce.js";
import { icon } from "./design-system.js";
import { SETTINGS_HELPERS_SCRIPT } from "./settings-shell.js";
import { WALLET_DIRECT_CONTENT, WALLET_DIRECT_SCRIPT } from "./wallet-direct.js";

/** Styles shared by the Wallet page and the Compute page's price board. */
export const WALLET_CSS = `
  <style nonce="${CSP_NONCE}">
    .wl { --wl-gap: 16px; }
    .wl-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.15fr); gap: var(--wl-gap); align-items: stretch; margin-bottom: var(--wl-gap); }
    @media (max-width: 1000px) { .wl-grid { grid-template-columns: 1fr; } }
    .wl-card { border: 1px solid var(--card-border); border-radius: 14px; background: var(--card); padding: 22px; min-width: 0; }
    .wl-balance { display: flex; flex-direction: column; gap: 6px;
      background: radial-gradient(120% 90% at 0% 0%, var(--brand-soft), transparent 60%), var(--card); }
    .wl-eyebrow { font-size: 12px; font-weight: 600; color: var(--muted); display: flex; align-items: center; gap: 6px; }
    .wl-amount { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; font-variant-numeric: tabular-nums; }
    .wl-amount .big { font-size: 44px; font-weight: 650; letter-spacing: -0.03em; line-height: 1.05; }
    .wl-amount .unit { font-size: 16px; font-weight: 600; color: var(--text-secondary); }
    .wl-sub { color: var(--text-secondary); font-size: 13px; }
    .wl-mini { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; margin: 14px 0 16px; }
    .wl-mini > div { border: 1px solid var(--card-border); border-radius: 10px; padding: 10px 12px; background: var(--bg-surface); }
    .wl-mini .k { font-size: 12px; color: var(--muted); }
    .wl-mini .v { font-size: 17px; font-weight: 600; font-variant-numeric: tabular-nums; margin-top: 2px; }
    .wl-actions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: auto; }
    .wl-actions button, .wl-actions .btn { min-height: 38px; padding: 9px 16px; font-size: 13.5px; }
    .wl-card h3 { font-size: 16px; display: flex; align-items: center; gap: 8px; margin-bottom: 4px; }
    .wl-pill { white-space: nowrap; font-size: 11px; font-weight: 600; padding: 2px 8px; border-radius: 999px; background: var(--bg-elevated); color: var(--text-secondary); border: 1px solid var(--card-border); }
    .wl-pill.ok { color: var(--ok); border-color: color-mix(in srgb, var(--ok) 40%, transparent); background: color-mix(in srgb, var(--ok) 10%, transparent); }
    .wl-pill.soon { color: var(--muted); }
    .wl-presets { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; margin: 14px 0 10px; }
    @media (max-width: 520px) { .wl-presets { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
    .wl-presets button { min-height: 44px; flex-direction: column; gap: 2px; font-variant-numeric: tabular-nums; }
    .wl-presets button small { font-size: 11px; color: var(--muted); font-weight: 500; }
    .wl-presets button[aria-checked="true"] { border-color: var(--brand); background: var(--brand-soft); color: var(--text); box-shadow: 0 0 0 1px var(--brand) inset; }
    .wl-custom { display: none; margin-bottom: 10px; }
    .wl-custom.show { display: block; }
    .wl-custom label { margin-top: 0; }
    .wl-break { margin: 6px 0 14px; border-top: 1px solid var(--card-border); }
    .wl-break div { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; padding: 9px 0; border-bottom: 1px solid var(--card-border); font-size: 13.5px; }
    .wl-break dt { color: var(--text-secondary); margin: 0; }
    .wl-break dd { margin: 0; text-align: right; font-variant-numeric: tabular-nums; font-weight: 500; }
    .wl-break dd small { display: block; color: var(--muted); font-size: 11.5px; font-weight: 400; }
    .wl-break .get dt, .wl-break .get dd { color: var(--text); font-weight: 650; font-size: 15px; }
    .wl-break .fee dd { color: var(--text-secondary); }
    .wl-primary { width: 100%; min-height: 44px; font-size: 14.5px; }
    .wl-step[hidden] { display: none; }
    .wl-fund-methods { display: flex; gap: 8px; flex-wrap: wrap; margin: 6px 0 10px; }
    .wl-fund { display: inline-flex; align-items: center; gap: 6px; height: var(--control-md, 28px); padding: 0 10px; border-radius: 999px; border: 1px solid var(--card-border); font-size: 12.5px; font-weight: 600; color: var(--text-secondary); }
    .wl-fund.active { border-color: var(--brand); color: var(--text); background: var(--bg-elevated); }
    .wl-fund.soon { border-style: dashed; }
    button.wl-fund { cursor: pointer; background: transparent; }
    button.wl-fund:disabled { cursor: default; }
    .wl-addr { font-family: var(--font-mono); font-size: 13px; word-break: break-all; padding: 10px 12px; border-radius: 10px; border: 1px solid var(--card-border); background: var(--bg-elevated); }
    .wl-conf { font-variant-numeric: tabular-nums; }
    .wl-fund small { font-weight: 500; }
    .wl-invoice { display: grid; grid-template-columns: 176px minmax(0, 1fr); gap: 16px; align-items: start; margin-top: 12px; }
    @media (max-width: 560px) { .wl-invoice { grid-template-columns: 1fr; } }
    .wl-bolt { width: 176px; height: 176px; border-radius: 14px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px;
      border: 1px dashed var(--brand-border); background: var(--brand-soft); color: var(--brand-2); text-align: center; font-size: 11.5px; padding: 10px; }
    .wl-bolt svg { width: 34px; height: 34px; }
    .wl-qr { display: block; width: 176px; height: 176px; border-radius: 12px; border: 1px solid var(--card-border); }
    .wl-qr[hidden], .wl-bolt[hidden] { display: none; }
    @media (max-width: 560px) { .wl-qr { width: min(240px, 100%); height: auto; aspect-ratio: 1; margin: 0 auto; } }
    .wl-inv-text { font-family: var(--font-mono); font-size: 12px; line-height: 1.5; word-break: break-all; padding: 10px 12px; border-radius: 10px;
      background: var(--bg-input); border: 1px solid var(--card-border); max-height: 92px; overflow: auto; color: var(--text-secondary); }
    .wl-inv-actions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 10px; }
    .wl-wait { display: flex; align-items: center; gap: 10px; margin-top: 14px; padding: 10px 12px; border-radius: 10px; background: var(--bg-surface); border: 1px solid var(--card-border); font-size: 13.5px; }
    .wl-wait .grow { flex: 1; }
    .wl-pulse { width: 10px; height: 10px; border-radius: 50%; background: var(--brand); box-shadow: 0 0 0 0 var(--brand-border); animation: wl-pulse 1.6s ease-out infinite; flex: none; }
    @keyframes wl-pulse { 0% { box-shadow: 0 0 0 0 var(--brand-border); } 70% { box-shadow: 0 0 0 10px transparent; } 100% { box-shadow: 0 0 0 0 transparent; } }
    .wl-count { font-variant-numeric: tabular-nums; color: var(--muted); font-size: 12.5px; }
    .wl-done { text-align: center; padding: 10px 0 4px; }
    .wl-check { width: 56px; height: 56px; border-radius: 50%; margin: 6px auto 12px; display: flex; align-items: center; justify-content: center;
      background: color-mix(in srgb, var(--ok) 14%, transparent); color: var(--ok); animation: wl-pop 360ms cubic-bezier(.2,.9,.3,1.3) both; }
    .wl-check svg { width: 28px; height: 28px; }
    .wl-check.warn { background: color-mix(in srgb, var(--yellow) 14%, transparent); color: var(--yellow); }
    @keyframes wl-pop { from { transform: scale(0.6); opacity: 0; } to { transform: scale(1); opacity: 1; } }
    .wl-done .big { font-size: 28px; font-weight: 650; letter-spacing: -0.02em; font-variant-numeric: tabular-nums; }
    .wl-done .wl-break { text-align: left; margin-top: 14px; }
    .wl-err { margin-top: 10px; color: var(--danger-ink); font-size: 13px; }
    .wl-testnote { margin-top: 10px; font-size: 12.5px; color: var(--yellow); display: flex; gap: 6px; align-items: flex-start; }
    .wl-testnote svg { flex: none; margin-top: 2px; }
    /* Usage and plan budget */
    .wl-usage-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
    .wl-seg { display: inline-flex; border: 1px solid var(--card-border); border-radius: 999px; overflow: hidden; }
    .wl-seg button { border: 0; background: transparent; padding: 4px 10px; font-size: 12.5px; color: var(--text-secondary); cursor: pointer; }
    .wl-seg button[aria-checked="true"] { background: var(--bg-elevated); color: var(--text); font-weight: 600; }
    .wl-usage-bar { display: flex; height: 10px; border-radius: 999px; overflow: hidden; background: var(--bg-elevated); margin: 10px 0 8px; }
    .wl-usage-bar span { display: block; min-width: 2px; }
    .wl-usage-list { list-style: none; margin: 0; padding: 0; font-size: 13px; }
    .wl-usage-list li { display: flex; align-items: center; gap: 8px; padding: 5px 0; border-bottom: 1px solid var(--card-border); }
    .wl-usage-list li:last-child { border-bottom: 0; }
    .wl-usage-list i { width: 9px; height: 9px; border-radius: 3px; flex: none; }
    .wl-usage-list .n { margin-left: auto; font-variant-numeric: tabular-nums; color: var(--text-secondary); }
    .wl-c0 { background: var(--brand); } .wl-c1 { background: var(--ok); } .wl-c2 { background: var(--yellow); } .wl-c3 { background: var(--danger-ink); } .wl-c4 { background: var(--muted); } .wl-c5 { background: var(--text-secondary); } .wl-c6 { background: var(--card-border); } .wl-c7 { background: var(--bg-surface); }
    /* Activity rows: one short line, details on expand */
    tr.wl-act { cursor: pointer; }
    tr.wl-act:focus-visible { outline: 2px solid var(--brand); outline-offset: -2px; }
    .wl-act .sec { display: block; font-size: 12px; color: var(--muted); margin-top: 1px; }
    tr.wl-act-detail td { background: var(--bg-surface); font-size: 12.5px; }
    .wl-act-detail dl { display: grid; grid-template-columns: max-content 1fr; gap: 2px 12px; margin: 0; }
    .wl-act-detail dt { color: var(--muted); }
    .wl-act-detail dd { margin: 0; overflow-wrap: anywhere; }
    .wl-group-toggle { display: inline-flex; align-items: center; gap: 6px; font-size: 12.5px; color: var(--text-secondary); font-weight: 400; }
    /* Earnings */
    .wl-kpis { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; margin: 12px 0 14px; }
    @media (max-width: 860px) { .wl-kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
    .wl-kpis > div { border: 1px solid var(--card-border); border-radius: 12px; padding: 12px 14px; background: var(--card); }
    .wl-kpis .k { font-size: 12px; color: var(--muted); display: flex; align-items: center; gap: 6px; }
    .wl-kpis .v { font-size: 20px; font-weight: 650; font-variant-numeric: tabular-nums; margin-top: 2px; }
    .wl-kpis .d { font-size: 12px; color: var(--muted); margin-top: 2px; }
    .wl-kpis .avail { border-color: color-mix(in srgb, var(--ok) 35%, transparent); }
    .wl-kpis .avail .v { color: var(--ok); }
    .wl-kpis .held .v { color: var(--yellow); }
    .wl-methods { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; margin: 8px 0 14px; }
    @media (max-width: 860px) { .wl-methods { grid-template-columns: 1fr; } }
    .wl-method { border: 1px solid var(--card-border); border-radius: 12px; padding: 12px 14px; background: var(--card); display: flex; flex-direction: column; gap: 4px; }
    .wl-method.active { border-color: var(--brand); box-shadow: 0 0 0 1px var(--brand) inset; }
    .wl-method.soon { opacity: 0.62; }
    .wl-method .t { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-weight: 600; font-size: 14px; }
    .wl-method .d { font-size: 12.5px; color: var(--muted); line-height: 1.45; }
    .wl-banner { display: flex; gap: 10px; align-items: flex-start; padding: 10px 12px; border-radius: 10px; margin: 10px 0; font-size: 13px;
      border: 1px solid color-mix(in srgb, var(--yellow) 45%, transparent); background: color-mix(in srgb, var(--yellow) 8%, transparent); }
    .wl-banner.danger { border-color: color-mix(in srgb, var(--danger) 45%, transparent); background: color-mix(in srgb, var(--danger) 8%, transparent); }
    .wl-banner svg { flex: none; margin-top: 2px; }
    .wl-two { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: var(--wl-gap); }
    @media (max-width: 1000px) { .wl-two { grid-template-columns: 1fr; } }
    .wl-card textarea { font-family: var(--font-mono); font-size: 12px; }
    .wl-table-wrap { overflow-x: auto; }
    .wl-asset { display: inline-flex; align-items: center; gap: 6px; font-weight: 600; }
    .wl-asset small { color: var(--muted); font-weight: 500; }
    td.pos { color: var(--ok); }
    .wl-section-title { font-size: 17px; font-weight: 650; letter-spacing: -0.01em; margin: 28px 0 2px; }
    .wl-skel { display: inline-block; min-width: 4ch; border-radius: 6px; background: var(--bg-elevated); color: transparent; animation: wl-shimmer 1.4s ease-in-out infinite; }
    @keyframes wl-shimmer { 50% { opacity: 0.55; } }
    /* Price board (Compute page) */
    .pb-classes { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; margin: 10px 0 14px; }
    @media (max-width: 980px) { .pb-classes { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
    .pb-class { border: 1px solid var(--card-border); border-radius: 12px; padding: 14px; background: var(--card); }
    .pb-class .t { font-weight: 600; font-size: 14px; display: flex; justify-content: space-between; gap: 8px; }
    .pb-class .t small { color: var(--muted); font-weight: 500; font-size: 12px; }
    .pb-class .v { font-size: 22px; font-weight: 650; letter-spacing: -0.02em; font-variant-numeric: tabular-nums; margin-top: 6px; }
    .pb-class .v small { font-size: 12px; color: var(--muted); font-weight: 500; letter-spacing: 0; }
    .pb-class .d { font-size: 12.5px; color: var(--text-secondary); font-variant-numeric: tabular-nums; }
    @media (prefers-reduced-motion: reduce) {
      .wl-pulse, .wl-check, .wl-skel { animation: none; }
    }
  </style>`;

const presets = [5_000, 20_000, 100_000];

export const WALLET_CONTENT = `
  ${WALLET_CSS}
  <section class="set-section wl" id="sec-plan" data-section="plan">
    <div class="wl-head">
      <h2 class="set-title">Wallet</h2>
      <span class="net-badge" id="netBadge" title="Which Bitcoin network this coordinator settles on"><span class="dot"></span><span id="netBadgeText">Checking network…</span></span>
    </div>
    <p class="set-lead">cSats pay for on-demand compute on the network. 1 cSat = 1 sat. Buy cSats with Lightning, see what the network keeps, and withdraw what your machines earn. Purchased cSats are prepaid credit for EdgeCoder compute only: they can't be cashed out.</p>

    <div class="wl-grid">
      <div class="wl-card wl-balance" aria-labelledby="balanceLabel">
        <div class="wl-eyebrow" id="balanceLabel">${icon("wallet", 14)}On-demand balance (cSats)</div>
        <div class="wl-amount"><span class="big" id="balanceValue"><span class="wl-skel">00,000</span></span><span class="unit">cSats</span></div>
        <div class="wl-sub" id="balanceUsd">&nbsp;</div>
        <div class="wl-faint" id="balancePlanNote"></div>
        <div class="wl-mini">
          <div><div class="k">Earned by your machines</div><div class="v" id="balanceEarned">–</div><div class="wl-faint" id="balanceEarnedNote"></div></div>
          <div><div class="k">Available to withdraw</div><div class="v" id="balancePayable">–</div></div>
        </div>
        <div class="wl-faint" id="balanceNote">Spend it on model calls, code jobs and reserved machines. Models on your own machines are free.</div>
        <div class="wl-actions u-mt-12">
          <button class="primary" id="addFundsBtn">${icon("zap", 14)}Buy cSats</button>
          <a class="btn" href="#earnings" id="withdrawJump">Withdraw</a>
        </div>
      </div>

      <div class="wl-card" id="add-funds">
        <h3 id="fundTitle">Buy cSats</h3>
        <div class="wl-fund-methods" id="fundMethods" role="group" aria-label="How to fund">
          <button type="button" class="wl-fund active" id="fundLnBtn" aria-pressed="true">${icon("zap", 14)}<span>Fund with Lightning</span></button>
          <button type="button" class="wl-fund soon" id="fundBtcBtn" aria-pressed="false" disabled title="Coming soon">${icon("bitcoin", 14)}<span>Fund with Bitcoin</span><small id="fundBtcSoon">Coming soon</small></button>
        </div>
        <div class="wl-step" id="stepAmount">
          <div class="wl-faint">Pay from any Lightning wallet. Your cSats arrive the moment the payment lands.</div>
          <div class="wl-faint u-mt-6" id="noWalletHelp"><strong>No Lightning wallet?</strong> Any Lightning wallet works: for example Cash App, Strike, Wallet of Satoshi, Phoenix, or an exchange that can send over Lightning. <a href="${O.INSTALL_LINKS.fundGuide}" target="_blank" rel="noreferrer">How to buy cSats</a></div>
          <div class="wl-presets" role="radiogroup" aria-label="Amount in sats">
            ${presets.map((p, i) => `<button type="button" role="radio" aria-checked="${i === 1 ? "true" : "false"}" data-amount="${p}">${p.toLocaleString("en-US")}<small>sats</small></button>`).join("")}
            <button type="button" role="radio" aria-checked="false" data-amount="custom">Custom<small id="customRange">100 to 1M</small></button>
          </div>
          <div class="wl-custom" id="customWrap">
            <label for="topupAmount">Amount in sats</label>
            <input id="topupAmount" type="number" inputmode="numeric" min="100" max="1000000" step="1" value="20000" aria-describedby="overLimit" />
          </div>
          <div class="wl-err hidden" id="overLimit"></div>
          <dl class="wl-break" id="breakdown">
            <div><dt>You pay</dt><dd><span id="bdPay">20,000 sats</span><small id="bdPayUsd"></small></dd></div>
            <div class="fee hidden" id="bdFeeRow"><dt id="bdFeeLabel">Purchase fee</dt><dd id="bdFee"></dd></div>
            <div class="get"><dt>You get</dt><dd id="bdGet">20,000 cSats</dd></div>
          </dl>
          <div class="wl-faint u-mb-10" id="bdFreeNote">No purchase fee: 1 sat buys 1 cSat.</div>
          <div class="wl-faint u-mb-10 hidden" id="bdCalls" aria-live="polite"></div>
          <button class="primary wl-primary" id="topupBtn">Fund with Lightning</button>
          <div class="wl-err hidden" id="topupError" role="alert"></div>
          <div class="wl-testnote hidden" id="topupTestNote">${icon("alert", 14)}<span id="topupTestNoteText"></span></div>
        </div>

        <div class="wl-step" id="stepOnchain" hidden>
          <div class="wl-faint" id="onchainSummary">Send bitcoin from any wallet to your deposit address. Your cSats arrive once the payment is confirmed on the blockchain.</div>
          <div class="wl-invoice">
            <div>
              <img class="wl-qr" id="onchainQr" alt="Bitcoin deposit address QR code. Scan it with your wallet." hidden />
              <div class="wl-bolt" id="onchainQrFallback" aria-hidden="true">${icon("bitcoin", 34)}<span>Copy the address into your wallet</span></div>
            </div>
            <div>
              <div class="wl-addr" id="onchainAddress" tabindex="0" aria-label="Your Bitcoin deposit address">Getting your address…</div>
              <div class="wl-inv-actions">
                <button class="primary" id="copyAddressBtn">${icon("copy", 14)}<span id="copyAddressLabel">Copy address</span></button>
                <a class="btn" id="openBitcoinLink" href="#">${icon("external", 14)}Open in wallet</a>
              </div>
              <div class="wl-faint u-mt-6" id="onchainRules"></div>
            </div>
          </div>
          <div class="wl-err hidden" id="onchainError" role="alert"></div>
          <div class="wl-testnote hidden" id="onchainTestNote">${icon("alert", 14)}<span id="onchainTestNoteText"></span></div>
          <div class="wl-sub">Deposits</div>
          <div class="wl-table-wrap">
            <table>
              <thead><tr><th>Seen</th><th class="num">Amount (sats)</th><th class="num">Confirmations</th><th>Status</th></tr></thead>
              <tbody id="onchainDepositsBody"><tr><td colspan="4" class="muted">No deposits yet.</td></tr></tbody>
            </table>
          </div>
        </div>

        <div class="wl-step" id="stepInvoice" hidden>
          <h3>Scan to pay <span class="wl-pill" id="invoiceNet">Lightning</span></h3>
          <div class="wl-faint" id="invoiceSummary"></div>
          <div class="wl-invoice">
            <div>
              <img class="wl-qr" id="invoiceQr" alt="Lightning payment QR code. Scan it with your wallet." hidden />
              <div class="wl-bolt" id="invoiceQrFallback" aria-hidden="true">${icon("zap", 34)}<span>Open in your Lightning wallet, or copy the payment code</span></div>
            </div>
            <div>
              <div class="wl-inv-text" id="invoiceText" tabindex="0" aria-label="Lightning payment code"></div>
              <div class="wl-inv-actions">
                <button class="primary" id="copyInvoiceBtn">${icon("copy", 14)}<span id="copyInvoiceLabel">Copy payment code</span></button>
                <a class="btn" id="openWalletLink" href="#">${icon("external", 14)}Open in wallet</a>
              </div>
            </div>
          </div>
          <div class="wl-wait" role="status">
            <span class="wl-pulse" aria-hidden="true"></span>
            <span class="grow" id="invoiceStatus">Waiting for payment…</span>
            <span class="wl-count" id="invoiceCountdown"></span>
          </div>
          <div class="wl-faint u-mt-6">Your balance updates by itself a few seconds after you pay. The code works for <span id="invoiceTtl">15 minutes</span>; if it runs out, nothing is charged: just make a new one.</div>
          <div class="u-mt-10"><button class="ghost sm" id="invoiceBackBtn">Choose another amount</button></div>
        </div>

        <div class="wl-step" id="stepPaid" hidden>
          <div class="wl-done">
            <div class="wl-check">${icon("check", 28)}</div>
            <div class="wl-eyebrow u-center">Payment received</div>
            <div class="big" id="paidAmount"></div>
            <dl class="wl-break" id="paidBreakdown">
              <div><dt>You paid</dt><dd id="paidPay"></dd></div>
              <div class="fee hidden" id="paidFeeRow"><dt id="paidFeeLabel">Purchase fee</dt><dd id="paidFee"></dd></div>
              <div class="get"><dt>Added to your balance</dt><dd id="paidGet"></dd></div>
              <div><dt>New balance</dt><dd id="paidBalance">–</dd></div>
            </dl>
            <button class="primary wl-primary" id="paidDoneBtn">Done</button>
          </div>
        </div>

        <div class="wl-step" id="stepExpired" hidden>
          <div class="wl-done">
            <div class="wl-check warn">${icon("clock", 28)}</div>
            <div class="big">This payment code expired</div>
            <p class="wl-faint u-mt-6">Nothing was charged. Get a new code to try again.</p>
            <div class="wl-actions u-mt-12">
              <button class="primary wl-primary" id="retryInvoiceBtn">New payment code</button>
              <button class="ghost wl-primary" id="expiredBackBtn">Change amount</button>
            </div>
          </div>
        </div>
      </div>
    </div>

    <div class="wl-two">
      <div class="wl-card" id="usageCard">
        <div class="wl-usage-head"><h3>Usage</h3>
          <div class="wl-seg" role="radiogroup" aria-label="Period">
            <button type="button" role="radio" aria-checked="true" data-period="current" id="usagePeriodCurrent">This month</button>
            <button type="button" role="radio" aria-checked="false" data-period="7">7 days</button>
            <button type="button" role="radio" aria-checked="false" data-period="30">30 days</button>
          </div>
        </div>
        <div class="wl-sub" id="usageTotal">&nbsp;</div>
        <div class="wl-usage-bar" id="usageBar" role="img" aria-label="Spend by compute"></div>
        <ul class="wl-usage-list" id="usageList"><li class="muted">Loading…</li></ul>
      </div>
      <div class="wl-card hidden" id="planBudgetCard">
        <h3>Plan budget</h3>
        <div class="wl-amount"><span class="big" id="planLeft">–</span><span class="unit">cSats left this month</span></div>
        <div class="wl-faint" id="planLeftNote">&nbsp;</div>
        <ul class="wl-usage-list" id="planCoverList"></ul>
      </div>
    </div>

${WALLET_DIRECT_CONTENT}
    <h2 class="wl-section-title" id="earnings">Earnings &amp; withdrawals</h2>
    <p class="set-lead">What your machines earned: 95 % of what their work was paid (EdgeCoder keeps 5 %). Purchased cSats can be spent but not withdrawn.</p>
    <div class="wl-banner danger hidden" id="payoutPausedBanner" role="alert">${icon("alert", 16)}<span>Withdrawals are paused on this coordinator while it is checked. Your earnings are safe and keep counting; buying cSats still works.</span></div>
    <div class="wl-kpis">
      <div><div class="k">Earned</div><div class="v" id="payoutEarned">–</div><div class="d" id="payoutEarnedNote">All time</div></div>
      <div class="held"><div class="k">${icon("clock", 12)}Held</div><div class="v" id="payoutHeld">–</div><div class="d" id="payoutHeldNote">Earnings wait before they can leave</div></div>
      <div class="avail"><div class="k">Available</div><div class="v" id="payoutPayable">–</div><div class="d">Ready to withdraw</div></div>
      <div><div class="k">Paid out</div><div class="v" id="payoutPaid">–</div><div class="d" id="payoutPendingNote">&nbsp;</div></div>
    </div>

    <div class="wl-sub">Payout method</div>
    <div class="wl-methods" role="list">
      <div class="wl-method active" role="listitem"><div class="t"><span class="wl-asset">${icon("zap", 15)} Lightning</span> <span class="wl-pill ok">Active</span></div><div class="d">BTC. Withdraw now from any Lightning wallet, or get paid automatically to a Lightning address.</div></div>
      <div class="wl-method soon" role="listitem" id="methodOnchain"><div class="t"><span class="wl-asset">${icon("bitcoin", 15)} Bitcoin on-chain</span> <span class="wl-pill soon" id="methodOnchainPill">Coming soon</span></div><div class="d" id="methodOnchainText">BTC. Batched payouts above a minimum, to your own address. Not available yet.</div></div>
      <div class="wl-method soon" role="listitem"><div class="t"><span class="wl-asset">${icon("layers", 15)} Zcash on-chain</span> <span class="wl-pill soon">Coming soon</span></div><div class="d">ZEC. Batched payouts. Not available yet.</div></div>
    </div>

    <div class="wl-two">
      <div class="wl-card">
        <h3>Withdraw now</h3>
        <div class="wl-faint">In your Lightning wallet, choose Receive for the exact amount, paste its payment code here, and confirm with the code we email you.</div>
        <label for="withdrawInvoice">Your wallet's payment code (starts with lnbc)</label>
        <textarea id="withdrawInvoice" rows="3" placeholder="lnbc…" spellcheck="false" autocomplete="off"></textarea>
        <div class="row u-mt-8"><button class="primary" id="withdrawBtn">Email me a code</button></div>
        <div id="withdrawCodeWrap" class="hidden u-mt-8">
          <label for="withdrawCode">Email code</label>
          <div class="row">
            <input id="withdrawCode" type="text" inputmode="numeric" autocomplete="one-time-code" placeholder="6-digit code" class="u-flex-1" />
            <button class="primary" id="withdrawConfirmBtn">Confirm withdrawal</button>
          </div>
          <div class="wl-faint u-mt-6" id="withdrawCodeInfo"></div>
        </div>
        <div class="wl-faint u-mt-10" id="payoutPolicyNote"></div>
      </div>

      <div class="wl-card" id="payoutDestinationCard">
        <h3>Where should we pay you?</h3>
        <div class="wl-faint" id="payoutDestLead">Automatic payouts go to a Lightning address from a wallet you control (it looks like name@wallet-domain.com). EdgeCoder never creates or stores your wallet keys.</div>
        <div id="payoutDestRetired" class="hidden payout-warning">
          The address EdgeCoder generated for this account earlier has been retired because no one holds its keys.
          Nothing was ever paid to it. Your earnings are kept until you set a destination below.
        </div>
        <div id="payoutCallbackChanged" class="hidden payout-warning" role="alert">
          <p class="u-m-0 u-mb-6"><strong id="payoutCallbackText"></strong></p>
          <p class="muted u-m-0 u-mb-6">Payouts to this address are paused and your earnings are kept. Confirm only if your wallet provider moved its servers; otherwise change your address to a wallet you trust.</p>
          <div class="row"><button class="primary" id="payoutCallbackSendBtn">Email me a code</button></div>
          <div id="payoutCallbackCodeWrap" class="hidden u-mt-8">
            <label for="payoutCallbackCode">Email code</label>
            <div class="row">
              <input id="payoutCallbackCode" type="text" inputmode="numeric" autocomplete="one-time-code" placeholder="6-digit code" class="u-flex-1" />
              <button class="primary" id="payoutCallbackConfirmBtn">Confirm payment server</button>
            </div>
          </div>
          <div id="payoutCallbackMsg" class="muted hidden u-mt-6"></div>
        </div>
        <dl class="wl-break u-mt-10">
          <div><dt>Current</dt><dd id="payoutDestCurrent">Loading…</dd></div>
          <div><dt>Network</dt><dd id="payoutDestNetwork">–</dd></div>
        </dl>
        <label for="payoutDestInput" id="payoutDestLabel">Lightning address</label>
        <div class="row">
          <input id="payoutDestInput" type="text" autocomplete="off" spellcheck="false" placeholder="you@wallet.example" class="u-flex-1" />
          <button class="primary" id="payoutDestSaveBtn">Save</button>
        </div>
        <div id="payoutDestCodeWrap" class="hidden u-mt-8">
          <label for="payoutDestCode">Code from the email (or click the link in it)</label>
          <div class="row">
            <input id="payoutDestCode" type="text" inputmode="numeric" autocomplete="one-time-code" placeholder="6-digit code" class="u-flex-1" />
            <button class="primary" id="payoutDestConfirmBtn">Confirm change</button>
          </div>
        </div>
        <div id="payoutDestPending" class="hidden payout-warning u-mt-8" role="status"><p class="u-m-0 u-mb-6" id="payoutDestPendingText"></p><div class="row"><button id="payoutDestCancelBtn" type="button">Cancel this change</button></div></div>
        <div id="payoutDestOnchainNote" class="wl-faint hidden u-mt-8"></div>
        <div id="payoutDestError" role="alert" class="hidden u-mt-8 u-danger"></div>
        <div id="payoutDestInfo" class="muted hidden u-mt-8"></div>
      </div>
    </div>

    <div class="wl-card u-mt-12">
      <h3>Payout history</h3>
      <div class="wl-table-wrap">
        <table>
          <thead><tr><th>Time</th><th>Asset</th><th>Kind</th><th class="num">Amount (sats)</th><th class="num">Fee</th><th>Status</th></tr></thead>
          <tbody id="payoutsBody"><tr><td colspan="6" class="muted">Loading…</td></tr></tbody>
        </table>
      </div>
    </div>

    <h2 class="wl-section-title">Activity</h2>
    <p class="set-lead">Every change to your balance, newest first.</p>
    <div class="wl-two">
      <div class="wl-card">
        <div class="wl-usage-head"><h3>Balance changes</h3><label class="wl-group-toggle"><input type="checkbox" id="activityGroup"> Group by chat</label></div>
        <div class="wl-table-wrap">
          <table>
            <thead><tr><th>Time</th><th>What</th><th class="num">cSats</th></tr></thead>
            <tbody id="creditHistoryBody"><tr><td colspan="3" class="muted">Loading…</td></tr></tbody>
          </table>
        </div>
      </div>
      <div class="wl-card">
        <h3>Top-ups</h3>
        <div class="wl-table-wrap">
          <table>
            <thead><tr><th>Created</th><th class="num">Paid</th><th class="num">cSats</th><th>Status</th></tr></thead>
            <tbody id="paymentIntentsBody"><tr><td colspan="4" class="muted">Loading…</td></tr></tbody>
          </table>
        </div>
      </div>
    </div>
    <div class="wl-card u-mt-12 hidden" id="sendRequestsCard">
      <h3>Earlier send requests</h3>
      <div class="wl-faint">Requests from the old manual send flow. New withdrawals use Lightning above.</div>
      <div class="wl-table-wrap">
        <table>
          <thead><tr><th>Created</th><th>Destination</th><th class="num">Sats</th><th>Status</th></tr></thead>
          <tbody id="sendRequestsBody"></tbody>
        </table>
      </div>
    </div>
  </section>
`;

/** Formatting and network helpers shared by the Wallet page and the Compute page's price board. */
export const WALLET_HELPERS_SCRIPT = `
    const fmtSats = (n) => Number(n || 0).toLocaleString("en-US", { maximumFractionDigits: 0 });
    /** msat as sats with up to 3 decimals, so earnings below 1 sat are not shown as 0. */
    const fmtMsat = (m) => (Number(m || 0) / 1000).toLocaleString("en-US", { maximumFractionDigits: 3 });
    function fmtUsd(sats, btcUsd) {
      if (!btcUsd || !isFinite(sats)) return "";
      const usd = sats / 1e8 * btcUsd;
      if (usd === 0) return "≈ $0.00";
      return "≈ $" + usd.toLocaleString("en-US", { minimumFractionDigits: usd < 1 ? 3 : 2, maximumFractionDigits: usd < 1 ? 4 : 2 });
    }
    const pct = (bps) => (bps / 100).toLocaleString("en-US", { maximumFractionDigits: 2 }) + " %";
    /** The network badge: mainnet is real money, everything else is test sats with no value. */
    function networkInfo(n) {
      if (n === "bitcoin" || n === "mainnet") return { label: "Bitcoin mainnet · real sats", tone: "main", test: false, short: "mainnet" };
      if (n === "regtest") return { label: "Regtest · test sats, no value", tone: "test", test: true, short: "regtest" };
      if (n === "signet" || n === "testnet") return { label: (n === "signet" ? "Signet" : "Testnet") + " · test sats, no value", tone: "test", test: true, short: n };
      return { label: "Unknown network", tone: "", test: true, short: String(n || "unknown") };
    }
    function renderNetBadge(n) {
      const info = networkInfo(n);
      const b = document.getElementById("netBadge");
      if (!b) return info;
      b.classList.remove("main", "test");
      if (info.tone) b.classList.add(info.tone);
      document.getElementById("netBadgeText").textContent = info.label;
      b.hidden = !info.test;
      return info;
    }
`;

/** The shared price helpers (src/common/onboarding.ts) as browser JS: "about N calls" for an amount. */
export const WALLET_PRICE_LIB = [
  "var __name = function (f) { return f; };",
  `var MODEL_CLASSES = ${JSON.stringify(O.MODEL_CLASSES)};`,
  `var FALLBACK_TOKEN_PRICES = ${JSON.stringify(O.FALLBACK_TOKEN_PRICES)};`,
  `var TYPICAL_CALL = ${JSON.stringify(O.TYPICAL_CALL)};`,
  `var FUND_EXAMPLE_CLASS = ${JSON.stringify(O.FUND_EXAMPLE_CLASS)};`,
  ...[O.paramsFromModel, O.usdPerMToCSats, O.classPrice, O.cSatsPerCall, O.callsForCSats, O.isTestNetwork, O.testNetworkNote].map((f) => f.toString()),
  // Purchase limits and error text (src/common/buy-limits.ts), shared with the desktop app.
  ...[BL.buyLimit, BL.clampBuyAmount, BL.buyAmountFits, BL.buyRangeLabel, BL.buyLimitText, BL.buyErrorText].map((f) => f.toString())
].join("\n");

export const WALLET_SCRIPT = SETTINGS_HELPERS_SCRIPT + WALLET_HELPERS_SCRIPT + WALLET_PRICE_LIB + WALLET_ACTIVITY_LIB + `
    const $ = (id) => document.getElementById(id);
    const state = { overview: null, destView: null, amount: 20000, intent: null, poll: null, tick: null, expiresAt: 0, net: null, feeBps: null, items: null, groupActivity: false, plan: null, usagePeriod: null };
    function fmtTime(ms) { return ms ? new Date(ms).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "–"; }
    const KINDS = { withdraw: "Withdrawal", auto: "Automatic", fee_pool: "Host share", onchain: "On-chain batch" };
    const REASONS = {
      credit_purchase: "Bought cSats", inference_reserve: "Model call (set aside)", inference: "Model call", task_submit: "Code job (set aside)",
      task_submit_refund: "Unused set-aside returned", compute_reservation: "Reserved a machine", cloud_workspace: "Cloud workspace time", reservation_refund: "Reservation time returned",
      compute_contribution: "Earned running jobs", reservation_earning: "Earned from a reservation", payout: "Withdrawal",
      payout_refund: "Withdrawal returned", payout_fee_excess: "Withdrawal routing fee", fee_pool_distribution: "Infrastructure host share", faucet: "Test sats grant",
      routing_fee: "Routing fee"
    };
    function reasonText(r) { if (/^credit_purchase:onchain:/.test(String(r || ""))) return "Bitcoin deposit"; const base = String(r || "").replace(/:.*/, ""); return REASONS[base] || base.replace(/_/g, " ") || "–"; }
    /** A ledger row in words; a routing fee names the coordinator that routed the call. */
    function activityText(t) { const base = reasonText(t.reason); return /^routing_fee:/.test(String(t.reason || "")) && t.coordinator ? base + " (coordinator " + t.coordinator + ")" : base; }
    /** "incl. 1.2 sats routing fees" when some of the earnings are routing fees. */
    function routingNote(sats) { return sats > 0 ? "incl. " + fmtNum(sats, 3) + " sats routing fees" : ""; }

    /* ── Add funds ── */
    // The coordinator's purchase fee; 0 (free) is the default when it does not say.
    function feeBps() { return state.feeBps === null ? 0 : state.feeBps; }
    function preview(amount) { const fee = Math.floor(amount * feeBps() / 10000); return { fee, get: amount - fee }; }
    function btc() { return state.overview && state.overview.btcUsd; }
    function renderBreakdown() {
      const a = state.amount;
      const lim = currentLimit();
      const valid = buyAmountFits(a, lim);
      const range = buyRangeLabel(lim);
      const over = buyLimitText(a, lim);
      $("overLimit").textContent = over;
      $("overLimit").classList.toggle("hidden", !over);
      $("customRange").textContent = range;
      $("topupAmount").setAttribute("min", String(lim.minSats));
      $("topupAmount").setAttribute("max", String(Math.max(lim.minSats, lim.maxSats)));
      for (const b of document.querySelectorAll(".wl-presets button")) {
        const v = b.getAttribute("data-amount");
        if (v === "custom") continue;
        const off = Number(v) > lim.maxSats;
        b.disabled = off;
        if (off) b.setAttribute("title", buyLimitText(Number(v), lim)); else b.removeAttribute("title");
      }
      const p = preview(valid ? a : 0);
      const approx = state.feeBps === null ? "≈ " : "";
      $("bdPay").textContent = valid ? fmtSats(a) + " sats" : fmtSats(lim.minSats) + " to " + fmtSats(Math.max(lim.minSats, lim.maxSats)) + " sats";
      $("bdPayUsd").textContent = valid ? fmtUsd(a, btc()) : "";
      const charged = feeBps() > 0;
      $("bdFeeRow").classList.toggle("hidden", !charged);
      $("bdFreeNote").classList.toggle("hidden", charged);
      $("bdFeeLabel").textContent = "Purchase fee (" + pct(feeBps()) + ")";
      $("bdFee").textContent = valid ? "− " + approx + fmtSats(p.fee) + " sats" : "–";
      $("bdGet").textContent = valid ? (charged ? approx : "") + fmtSats(p.get) + " cSats" : "–";
      // What the amount buys on a 30B coder, from live network prices (hidden without prices).
      const o = state.overview || {};
      const calls = valid ? callsForCSats(p.get, FUND_EXAMPLE_CLASS, { models: o.models || [], btcUsd: o.btcUsd || null }) : null;
      $("bdCalls").classList.toggle("hidden", calls === null);
      $("bdCalls").textContent = calls === null ? "" : "About " + fmtSats(calls) + " calls on a 30B coder model.";
      $("topupBtn").disabled = !valid;
      $("topupBtn").textContent = valid ? "Buy " + fmtSats(a) + " cSats with Lightning" : "Enter " + fmtSats(lim.minSats) + " to " + fmtSats(lim.maxSats) + " sats";
    }
    /** The range one purchase can be (100 to 1M). */
    function currentLimit() {
      const o = state.overview || {};
      const t = o.topup || {};
      return buyLimit({ globalMin: t.minSats || 100, globalMax: t.maxSats || 1000000 });
    }
    function pickAmount(btn) {
      for (const b of document.querySelectorAll(".wl-presets button")) b.setAttribute("aria-checked", b === btn ? "true" : "false");
      const v = btn.getAttribute("data-amount");
      const custom = v === "custom";
      $("customWrap").classList.toggle("show", custom);
      if (custom) { $("topupAmount").focus(); state.amount = Math.round(Number($("topupAmount").value)); }
      else state.amount = Number(v);
      renderBreakdown();
    }
    for (const b of document.querySelectorAll(".wl-presets button")) {
      b.addEventListener("click", () => pickAmount(b));
      b.addEventListener("keydown", (e) => {
        const all = [...document.querySelectorAll(".wl-presets button")];
        const i = all.indexOf(b);
        const d = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
        let j = (i + d + all.length) % all.length;
        while (d && all[j].disabled) j = (j + d + all.length) % all.length;
        const next = d ? all[j] : null;
        if (next) { e.preventDefault(); next.focus(); pickAmount(next); }
      });
    }
    $("topupAmount").addEventListener("input", () => { const n = Number($("topupAmount").value); state.amount = Number.isFinite(n) ? n : 0; renderBreakdown(); });
    function showStep(id) {
      for (const s of ["stepAmount", "stepOnchain", "stepInvoice", "stepPaid", "stepExpired"]) $(s).hidden = s !== id;
      // The method switch belongs to choosing how to pay, not to a payment in progress.
      $("fundMethods").hidden = !(id === "stepAmount" || id === "stepOnchain");
      $("fundTitle").textContent = id === "stepOnchain" ? "Fund with Bitcoin" : "Buy cSats";
      const btc = id === "stepOnchain";
      $("fundLnBtn").classList.toggle("active", !btc); $("fundLnBtn").setAttribute("aria-pressed", btc ? "false" : "true");
      $("fundBtcBtn").classList.toggle("active", btc); $("fundBtcBtn").setAttribute("aria-pressed", btc ? "true" : "false");
      if (!btc) stopOnchainPolling();
    }
    function stopPolling() { clearInterval(state.poll); clearInterval(state.tick); state.poll = null; state.tick = null; }
    function topupError(text) { const e = $("topupError"); e.textContent = text || ""; e.classList.toggle("hidden", !text); }
    async function createInvoice() {
      topupError("");
      const btn = $("topupBtn");
      btn.disabled = true; btn.textContent = "Preparing payment…";
      const r = await call("/portal/api/wallet/topup", { method: "POST", body: JSON.stringify({ amountSats: state.amount }) }).catch(() => ({ ok: false, json: {} }));
      renderBreakdown();
      // Plain text for every refusal (src/common/buy-limits.ts).
      if (!r.ok || !r.json.invoice) { topupError(buyErrorText(r.json.error || (r.status === 401 ? "not_authenticated" : ""))); return; }
      state.intent = r.json;
      state.expiresAt = Date.now() + Number(r.json.expiresInSeconds || 0) * 1000;
      const ttlMin = Math.round(Number(r.json.expiresInSeconds || 0) / 60);
      $("invoiceTtl").textContent = ttlMin >= 1 ? ttlMin + (ttlMin === 1 ? " minute" : " minutes") : "a few minutes";
      const net = networkInfo(r.json.network);
      $("invoiceNet").textContent = net.test ? net.short + " · test sats" : "Lightning";
      $("invoiceNet").className = "wl-pill" + (net.test ? "" : " ok");
      $("invoiceSummary").textContent = "Pay " + fmtSats(r.json.amountSats) + " sats" + (fmtUsd(r.json.amountSats, btc()) ? " (" + fmtUsd(r.json.amountSats, btc()) + ")" : "") + ". You get " + fmtNum(r.json.cSats, 3) + " cSats" + (r.json.feeSats > 0 ? " after the " + fmtSats(r.json.feeSats) + " sat purchase fee." : "; there is no purchase fee.");
      $("invoiceText").textContent = r.json.invoice;
      // The server's QR (an SVG built from the BOLT11 only) goes in as an image: no markup enters the page.
      const qr = typeof r.json.qrSvg === "string" && r.json.qrSvg.startsWith("<svg") ? r.json.qrSvg : "";
      $("invoiceQr").hidden = !qr;
      $("invoiceQrFallback").hidden = !!qr;
      if (qr) $("invoiceQr").setAttribute("src", "data:image/svg+xml;base64," + btoa(qr)); else $("invoiceQr").removeAttribute("src");
      $("openWalletLink").setAttribute("href", "lightning:" + r.json.invoice);
      $("invoiceStatus").textContent = "Waiting for payment…";
      $("copyInvoiceLabel").textContent = "Copy payment code";
      showStep("stepInvoice");
      stopPolling();
      state.poll = setInterval(checkInvoice, 3000);
      state.tick = setInterval(renderCountdown, 1000);
      renderCountdown();
    }
    function renderCountdown() {
      if (!state.expiresAt) { $("invoiceCountdown").textContent = ""; return; }
      const s = Math.max(0, Math.round((state.expiresAt - Date.now()) / 1000));
      $("invoiceCountdown").textContent = s > 0 ? "Expires in " + Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0") : "Expiring…";
      if (s === 0) checkInvoice(true);
    }
    async function checkInvoice(final) {
      if (!state.intent) return;
      const r = await call("/portal/api/wallet/topup/" + encodeURIComponent(state.intent.intentId)).catch(() => null);
      if (!r || !r.ok) return;
      if (r.json.status === "settled") return paid(r.json);
      if (r.json.status === "expired" || (final === true && Date.now() > state.expiresAt + 15000)) { stopPolling(); showStep("stepExpired"); }
    }
    async function paid(status) {
      stopPolling();
      const i = state.intent;
      $("paidAmount").textContent = "+" + fmtNum(status.cSats ?? i.cSats, 3) + " cSats";
      $("paidPay").textContent = fmtSats(i.amountSats) + " sats";
      $("paidFeeRow").classList.toggle("hidden", !(i.feeSats > 0));
      $("paidFeeLabel").textContent = "Purchase fee (" + pct(i.amountSats ? Math.round(i.feeSats / i.amountSats * 10000) : feeBps()) + ")";
      $("paidFee").textContent = "− " + fmtSats(i.feeSats) + " sats";
      $("paidGet").textContent = fmtNum(status.cSats ?? i.cSats, 3) + " cSats";
      showStep("stepPaid");
      await loadOverview();
      if (state.overview && state.overview.cSats !== null) $("paidBalance").textContent = fmtNum(state.overview.cSats) + " cSats";
      if (typeof loadTopTicker === "function") loadTopTicker();
      loadIntents();
    }
    $("topupBtn").addEventListener("click", () => createInvoice().catch((e) => topupError(String(e.message || e))));
    $("addFundsBtn").addEventListener("click", () => { $("add-funds").scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "center" }); const c = document.querySelector('.wl-presets button[aria-checked="true"]'); if (c) c.focus(); });
    $("copyInvoiceBtn").addEventListener("click", async () => {
      if (!state.intent) return;
      try { await navigator.clipboard.writeText(state.intent.invoice); $("copyInvoiceLabel").textContent = "Copied"; }
      catch { const sel = window.getSelection(); const range = document.createRange(); range.selectNodeContents($("invoiceText")); sel.removeAllRanges(); sel.addRange(range); $("copyInvoiceLabel").textContent = "Press Ctrl/Cmd+C"; }
      setTimeout(() => { $("copyInvoiceLabel").textContent = "Copy payment code"; }, 1800);
    });
    const backToAmount = () => { stopPolling(); state.intent = null; showStep("stepAmount"); renderBreakdown(); };
    $("invoiceBackBtn").addEventListener("click", backToAmount);
    $("expiredBackBtn").addEventListener("click", backToAmount);
    $("paidDoneBtn").addEventListener("click", backToAmount);
    $("retryInvoiceBtn").addEventListener("click", () => { showStep("stepAmount"); createInvoice().catch((e) => topupError(String(e.message || e))); });

    /* ── Fund with Bitcoin (on-chain): a deposit address, credited after N confirmations ── */
    const DEPOSIT_STATUS = { pending: ["Confirming", "warn"], credited: ["Added", "ok"], below_minimum: ["Below minimum", "danger"], held: ["Held for review", "warn"], dropped: ["Dropped", "danger"], reversed: ["Reversed", "danger"] };
    let onchainPoll = null;
    function stopOnchainPolling() { clearInterval(onchainPoll); onchainPoll = null; }
    function onchainPolicy() { const p = state.overview && state.overview.payouts && state.overview.payouts.policy; return (p && p.onchain) || null; }
    function onchainError(text) { const e = $("onchainError"); e.textContent = text || ""; e.classList.toggle("hidden", !text); }
    function renderOnchain(d) {
      if (d.address) {
        $("onchainAddress").textContent = d.address;
        $("openBitcoinLink").setAttribute("href", "bitcoin:" + d.address);
        const qr = typeof d.qrSvg === "string" && d.qrSvg.startsWith("<svg") ? d.qrSvg : "";
        $("onchainQr").hidden = !qr; $("onchainQrFallback").hidden = !!qr;
        if (qr) $("onchainQr").setAttribute("src", "data:image/svg+xml;base64," + btoa(qr)); else $("onchainQr").removeAttribute("src");
      }
      const conf = Number(d.confirmationsRequired || 1);
      $("onchainRules").textContent = "Credited after " + conf + " confirmation" + (conf === 1 ? "" : "s") + ". Minimum " + fmtSats(d.minSats || 0) + " sats; smaller amounts are not credited." + (d.maxSats ? " Deposits above " + fmtSats(d.maxSats) + " sats wait for a manual review." : "") + " You get a new address after each deposit; old ones still work.";
      const net = networkInfo(d.network);
      $("onchainTestNote").classList.toggle("hidden", !net.test);
      $("onchainTestNoteText").textContent = net.test ? "This coordinator runs on " + net.short + ". Send " + net.short + " coins only; these sats have no value." : "";
      const rows = (d.deposits || []).map((x) => {
        const st = DEPOSIT_STATUS[x.status] || [x.status, "warn"];
        const confText = x.status === "pending" ? Math.min(x.confirmations, x.requiredConfirmations) + " of " + x.requiredConfirmations : String(x.confirmations);
        return "<tr><td>" + escapeHtml(fmtTime(x.seenAtMs)) + "</td><td class='num'>" + escapeHtml(fmtSats(x.amountSats)) + "</td><td class='num wl-conf'>" + escapeHtml(confText) + "</td><td>" + statusBadge(st[0], st[1]) + "</td></tr>";
      });
      $("onchainDepositsBody").innerHTML = rows.length ? rows.join("") : "<tr><td colspan='4' class='muted'>No deposits yet. They show up here as soon as the network sees them.</td></tr>";
    }
    const ONCHAIN_ERRORS = { onchain_disabled: "Funding with Bitcoin is not enabled on this coordinator.", onchain_address_unavailable: "The Bitcoin node could not give an address right now. Try again in a minute.", coordinator_unreachable: "No coordinator is reachable right now. Try again in a minute.", not_authenticated: "Your session ended. Sign in again." };
    async function refreshDeposits() {
      const r = await call("/portal/api/wallet/onchain").catch(() => null);
      if (r && r.ok && r.json.enabled) renderOnchain(r.json);
    }
    async function openOnchain() {
      onchainError("");
      stopPolling();
      showStep("stepOnchain");
      const r = await call("/portal/api/wallet/onchain/address", { method: "POST", body: "{}" }).catch(() => ({ ok: false, json: {} }));
      if (!r.ok) { onchainError(ONCHAIN_ERRORS[r.json.error] || "Could not get a deposit address (" + (r.json.error || r.status || "network error") + ")."); return; }
      renderOnchain(r.json);
      stopOnchainPolling();
      onchainPoll = setInterval(() => { if (!document.hidden) refreshDeposits().catch(() => undefined); }, 15000);
    }
    $("fundBtcBtn").addEventListener("click", () => openOnchain().catch((e) => onchainError(String(e.message || e))));
    $("fundLnBtn").addEventListener("click", () => { showStep("stepAmount"); renderBreakdown(); });
    $("copyAddressBtn").addEventListener("click", async () => {
      const a = $("onchainAddress").textContent || "";
      if (!/^(bc|tb|bcrt)1/i.test(a)) return;
      try { await navigator.clipboard.writeText(a); $("copyAddressLabel").textContent = "Copied"; }
      catch { const sel = window.getSelection(); const range = document.createRange(); range.selectNodeContents($("onchainAddress")); sel.removeAllRanges(); sel.addRange(range); $("copyAddressLabel").textContent = "Press Ctrl/Cmd+C"; }
      setTimeout(() => { $("copyAddressLabel").textContent = "Copy address"; }, 1800);
    });
    function renderOnchainMethods(pol) {
      const oc = pol && pol.onchain;
      const on = !!(oc && oc.enabled);
      // Fund with Bitcoin: active only when the coordinator has it on.
      $("fundBtcBtn").disabled = !on;
      $("fundBtcBtn").classList.toggle("soon", !on);
      $("fundBtcBtn").title = on ? "Send bitcoin to a deposit address" : "Coming soon";
      $("fundBtcSoon").classList.toggle("hidden", on);
      // Payout method: Bitcoin on-chain.
      $("methodOnchain").classList.toggle("soon", !on);
      $("methodOnchainPill").textContent = on ? "Available" : "Coming soon";
      $("methodOnchainPill").className = "wl-pill" + (on ? " ok" : " soon");
      $("methodOnchainText").textContent = on ? onchainPayoutText(oc) : "BTC. Batched payouts above a minimum, to your own address. Not available yet.";
    }
    function everyText(ms) { const h = ms / 3600000; return h >= 1 ? "every " + (Number.isInteger(h) ? h : h.toFixed(1)) + " h" : "every " + Math.round(ms / 60000) + " min"; }
    function onchainPayoutText(oc) {
      const fee = oc.payoutFeePayer === "edgecoder" ? "EdgeCoder pays the network fee." : "The network fee comes out of your payout (at most " + fmtSats(oc.payoutMaxFeeSats || 0) + " sats; the unused part is returned).";
      return "BTC to your own bc1 address. Paid in a batch " + everyText(oc.payoutIntervalMs || 0) + " once at least " + fmtSats(oc.payoutMinSats || 0) + " sats are available. " + fee;
    }

    /* ── Overview: balance, network, fees, earnings ── */
    function renderOverview(o) {
      state.overview = o;
      state.feeBps = o.fees && o.fees.purchaseFeeBps !== null && o.fees.purchaseFeeBps !== undefined ? o.fees.purchaseFeeBps : null;
      const net = renderNetBadge(o.network);
      $("topupTestNote").classList.toggle("hidden", !net.test);
      $("topupTestNoteText").textContent = net.test ? "This coordinator runs on " + net.short + ". Pay with a " + net.short + " wallet; these sats have no value." + (o.network === "signet" ? " " + testNetworkNote(o.network) : "") : "";
      // A selected amount over the limit comes down to it (the custom field holds it).
      const lim = currentLimit();
      if (state.amount > lim.maxSats && lim.maxSats >= lim.minSats) {
        const custom = document.querySelector('.wl-presets button[data-amount="custom"]');
        $("topupAmount").value = String(lim.maxSats);
        for (const b of document.querySelectorAll(".wl-presets button")) b.setAttribute("aria-checked", b === custom ? "true" : "false");
        $("customWrap").classList.add("show");
        state.amount = lim.maxSats;
      }
      renderBreakdown();
      if (o.connected && o.cSats !== null) {
        $("balanceValue").textContent = fmtNum(o.cSats);
        $("balanceUsd").textContent = (fmtUsd(o.cSats, o.btcUsd) || "") + (o.btcUsd ? " · BTC $" + fmtSats(o.btcUsd) + (o.rateStale ? " (rate is stale)" : "") : "");
      } else {
        $("balanceValue").textContent = "–";
        $("balanceUsd").textContent = "Not connected to the network right now. Your balance is safe; try again in a minute.";
      }
      // The payout balance carries msat; earnedSats is whole sats only, so it is the fallback.
      const earnedMsat = o.payouts && o.payouts.balance ? o.payouts.balance.earnedMsat : null;
      $("balanceEarned").textContent = earnedMsat !== null && earnedMsat !== undefined ? fmtMsat(earnedMsat) + " sats" : o.earnedSats !== null ? fmtSats(o.earnedSats) + " sats" : "–";
      // Routing fees (an operator's share of the calls its coordinator routed) count as earnings and pay out the same way.
      $("balanceEarnedNote").textContent = routingNote(Number(o.routingFeeSats) || 0);
      $("payoutEarnedNote").textContent = routingNote(Number(o.routingFeeSats) || 0) || "All time";
      // Plan vs bought cSats (plans; null from older coordinators).
      $("balancePlanNote").textContent = typeof o.planCSats === "number" && typeof o.boughtCSats === "number" && o.planCSats > 0 ? fmtNum(o.planCSats) + " plan · " + fmtNum(o.boughtCSats) + " bought" : "";
      renderPlanBudget(o);
      renderPayouts(o.payouts);
      state.items = Array.isArray(o.items) ? o.items : null;
      if (state.items) renderActivity(); else renderLedger(o.recent || []);
      renderBreakdown();
    }
    function renderPayouts(p) {
      const b = (p && p.balance) || {};
      const pol = (p && p.policy) || {};
      $("payoutEarned").textContent = p ? fmtMsat(b.earnedMsat) + " sats" : "–";
      $("payoutHeld").textContent = p ? fmtMsat(b.heldMsat) + " sats" : "–";
      $("payoutHeldNote").textContent = b.heldMsat > 0 && b.maturesAtMs ? "Next becomes available " + fmtTime(b.maturesAtMs) : (pol.network === "bitcoin" ? "Earnings wait 24 h before they can leave" : "No hold on this network");
      $("payoutPayable").textContent = p ? fmtMsat(b.payableMsat) + " sats" : "–";
      $("balancePayable").textContent = p ? fmtMsat(b.payableMsat) + " sats" : "–";
      $("payoutPaid").textContent = p ? fmtMsat(b.paidMsat) + " sats" : "–";
      $("payoutPendingNote").textContent = b.pendingMsat > 0 ? fmtMsat(b.pendingMsat) + " sats on the way" : "\\u00a0";
      const paused = pol.paused === true;
      $("payoutPausedBanner").classList.toggle("hidden", !paused);
      $("withdrawBtn").disabled = paused || pol.lightningEnabled === false;
      const lim = pol.limits || {};
      const parts = [];
      if (!p) parts.push("Payout details are unavailable right now.");
      else if (pol.lightningEnabled === false) parts.push("Lightning payouts are not enabled on this coordinator yet.");
      else {
        parts.push("Minimum " + fmtSats(pol.minPayoutSats || 0) + " sats.");
        parts.push("Routing fee up to " + pct(pol.maxFeeBps || 0) + " (at least " + fmtSats(pol.minFeeFloorSats || 0) + " sats) is set aside and the unused part returned.");
        if (lim.maxSingleSats) parts.push("Up to " + fmtSats(lim.maxSingleSats) + " sats per payout" + (lim.maxAccountDailySats ? " and " + fmtSats(lim.maxAccountDailySats) + " per 24 h" : "") + ".");
        if (pol.autoMinPayoutSats) parts.push("Automatic payouts start at " + fmtSats(pol.autoMinPayoutSats) + " sats.");
        if (pol.network) parts.push("Network: " + networkInfo(pol.network).short + ".");
      }
      $("payoutPolicyNote").textContent = parts.join(" ");
      renderOnchainMethods(p ? pol : null);
      if (state.destView) renderPayoutDest(state.destView);
      const asset = (x) => x.kind === "onchain" ? "BTC <small>On-chain" + (x.txid ? " · " + escapeHtml(String(x.txid).slice(0, 10)) + "…" : "") + "</small>" : "BTC <small>Lightning</small>";
      const rows = ((p && p.payouts) || []).map((x) => "<tr><td>" + escapeHtml(fmtTime(x.createdAtMs)) + "</td><td><span class='wl-asset'>" + asset(x) + "</span></td><td>" + escapeHtml(KINDS[x.kind] || x.kind) +
        "</td><td class='num'>" + fmtMsat(x.amountMsat) + "</td><td class='num'>" + fmtMsat(x.feeMsat) + "</td><td>" + statusBadge(x.status, x.status === "paid" ? "ok" : x.status === "failed" ? "danger" : "warn") +
        (x.error ? " <span class='muted'>" + escapeHtml(x.error) + "</span>" : "") + "</td></tr>");
      $("payoutsBody").innerHTML = rows.length ? rows.join("") : "<tr><td colspan='6' class='muted'>No payouts yet. Earnings you withdraw show up here.</td></tr>";
    }
    function renderLedger(recent, legacy) {
      const rows = recent.length
        ? recent.map((t) => { const earn = t.type === "earn"; return "<tr><td>" + escapeHtml(fmtTime(t.atMs)) + "</td><td>" + escapeHtml(activityText(t)) + "</td><td class='num" + (earn ? " pos" : "") + "'>" + (earn ? "+" : "−") + escapeHtml(fmtNum(Math.abs(Number(t.cSats) || 0), 3)) + "</td></tr>"; })
        : (legacy || []).map((t) => "<tr><td>" + escapeHtml(fmtTime(t.timestampMs)) + "</td><td>" + escapeHtml(reasonText(t.reason) + " · " + t.type) + "</td><td class='num'>" + escapeHtml(t.credits) + "</td></tr>");
      $("creditHistoryBody").innerHTML = rows.length ? rows.join("") : "<tr><td colspan='3' class='muted'>Nothing yet. Buy cSats or connect a machine to get started.</td></tr>";
    }
    /* ── Activity: one row per thing, details on expand (docs/wallet-activity.md) ── */
    function activityRows(items) {
      return items.map((it, i) => {
        const earn = it.type === "earn";
        const sec = itemSecondary(it);
        const det = itemDetail(it).map((p) => "<dt>" + escapeHtml(p[0]) + "</dt><dd>" + escapeHtml(p[1]) + "</dd>").join("");
        return "<tr class='wl-act' tabindex='0' aria-expanded='false' data-act='" + i + "'><td>" + escapeHtml(fmtTime(it.atMs)) + "</td><td>" + escapeHtml(itemTitle(it)) + (sec ? "<span class='sec'>" + escapeHtml(sec) + "</span>" : "") +
          "</td><td class='num" + (earn ? " pos" : "") + "'>" + escapeHtml(itemAmount(it)) + "</td></tr>" +
          "<tr class='wl-act-detail' hidden data-det='" + i + "'><td></td><td colspan='2'>" + (det ? "<dl>" + det + "</dl>" : "<span class='muted'>No more detail.</span>") + "</td></tr>";
      }).join("");
    }
    function renderActivity() {
      const items = (state.items || []).slice();
      if (!items.length) { $("creditHistoryBody").innerHTML = "<tr><td colspan='3' class='muted'>Nothing yet. Buy cSats or connect a machine to get started.</td></tr>"; return; }
      if (state.groupActivity) {
        $("creditHistoryBody").innerHTML = groupItems(items).map((g) => "<tr><td>" + escapeHtml(fmtTime(g.atMs)) + "</td><td>" + escapeHtml(groupLine(g)) + "</td><td class='num'>" + (g.spent ? "−" + escapeHtml(fmtNum(g.spent, 3)) : "+" + escapeHtml(fmtNum(g.earned, 3))) + "</td></tr>").join("");
        return;
      }
      $("creditHistoryBody").innerHTML = activityRows(items);
    }
    function toggleActivityRow(tr) {
      const det = document.querySelector("tr[data-det='" + tr.getAttribute("data-act") + "']");
      if (!det) return;
      det.hidden = !det.hidden;
      tr.setAttribute("aria-expanded", det.hidden ? "false" : "true");
    }
    /* ── Usage by class and plan budget ── */
    const USAGE_COLORS = 8;
    async function loadSpend(period) {
      state.usagePeriod = period;
      let q;
      if (period === "7" || period === "30") q = "days=" + period;
      else {
        const p = usagePeriodStart(state.plan, Date.now());
        $("usagePeriodCurrent").textContent = p.label;
        q = "sinceMs=" + p.sinceMs;
      }
      const r = await call("/portal/api/wallet/spend?" + q).catch(() => null);
      if (state.usagePeriod !== period) return;
      if (!r || !r.ok || !Array.isArray(r.json.categories)) { $("usageTotal").textContent = ""; $("usageBar").innerHTML = ""; $("usageList").innerHTML = "<li class='muted'>Usage is unavailable right now.</li>"; return; }
      const cats = r.json.categories;
      $("usageTotal").textContent = fmtNum(r.json.totalCSats || 0, 3) + " cSats spent" + (r.json.requests ? " · " + fmtNum(r.json.requests, 0) + " requests" : "");
      if (!cats.length) { $("usageBar").innerHTML = ""; $("usageList").innerHTML = "<li class='muted'>Nothing spent in this period.</li>"; return; }
      $("usageBar").innerHTML = cats.map((c, i) => "<span class='wl-c" + (i % USAGE_COLORS) + "' data-w='" + Number(c.pct || 0) + "'></span>").join("");
      // Widths through CSSOM (allowed under the CSP; no style attribute in markup).
      for (const el of $("usageBar").querySelectorAll("span")) el.style.flexGrow = String(Math.max(0.5, Number(el.getAttribute("data-w")) || 0));
      $("usageBar").setAttribute("aria-label", cats.map((c) => categoryLabel(c.key) + " " + c.pct + " %").join(", "));
      $("usageList").innerHTML = cats.map((c, i) => "<li><i class='wl-c" + (i % USAGE_COLORS) + "'></i>" + escapeHtml(categoryLabel(c.key)) + "<span class='n'>" + escapeHtml(fmtNum(c.pct, 1)) + " % · " + escapeHtml(fmtNum(c.cSats, 3)) + " cSats</span></li>").join("");
    }
    function renderPlanBudget(o) {
      const plan = typeof o.planCSats === "number" ? o.planCSats : null;
      $("planBudgetCard").classList.toggle("hidden", !(plan > 0));
      if (!(plan > 0)) return;
      $("planLeft").textContent = fmtNum(plan, 0);
      const exp = o.nextPlanExpiry;
      $("planLeftNote").textContent = exp && exp.atMs ? fmtNum(exp.credits, 0) + " lapse " + fmtTime(exp.atMs) : "At today's prices, that covers about:";
      const cover = planCoverage(plan, o.classes || {}, Number(o.workspaceCSatsPerHour) || 0);
      $("planCoverList").innerHTML = cover.length ? cover.map((c) => "<li>" + escapeHtml(c.label) + "<span class='n'>≈ " + escapeHtml(fmtHours(c.hours)) + "</span></li>").join("") : "<li class='muted'>Prices are unavailable right now.</li>";
    }
    async function loadPlan() {
      const r = await call("/portal/api/plans").catch(() => null);
      state.plan = r && r.ok ? r.json : null;
    }

    async function loadOverview() {
      const r = await call("/portal/api/wallet/overview").catch(() => null);
      if (!r || !r.ok) {
        renderNetBadge(null);
        $("balanceValue").textContent = "–";
        $("balanceUsd").textContent = "The wallet could not load (" + ((r && (r.json.error || r.status)) || "network error") + ").";
        $("payoutsBody").innerHTML = "<tr><td colspan='6' class='muted'>Unavailable.</td></tr>";
        return;
      }
      renderOverview(r.json);
    }
    async function loadIntents() {
      const summary = await api("/dashboard/summary", { method: "GET", headers: {} }).catch(() => null);
      const ws = (summary && summary.walletSnapshot) || {};
      const intents = [...(ws.paymentIntents || [])].sort((a, b) => Number(b.createdAtMs || 0) - Number(a.createdAtMs || 0)).slice(0, 12);
      const rows = intents.map((p) => {
        const tone = p.status === "settled" ? "ok" : p.status === "expired" ? "danger" : "warn";
        const label = p.status === "settled" ? "Paid" : p.status === "expired" ? "Expired" : p.status === "created" ? "Waiting" : p.status;
        return "<tr><td>" + escapeHtml(fmtTime(p.createdAtMs)) + "</td><td class='num'>" + escapeHtml(fmtSats(p.amountSats)) + "</td><td class='num'>" + escapeHtml(fmtNum(p.quotedCredits || 0, 3)) + "</td><td>" + statusBadge(label, tone) + "</td></tr>";
      });
      $("paymentIntentsBody").innerHTML = rows.length ? rows.join("") : "<tr><td colspan='4' class='muted'>No top-ups yet.</td></tr>";
      if (!state.overview || (!(state.overview.recent || []).length && !(state.overview.items || []).length)) renderLedger([], ws.creditHistory || []);
    }
    async function loadSendRequests() {
      const payload = await api("/wallet/send/requests", { method: "GET", headers: {} }).catch(() => ({ requests: [] }));
      const reqs = payload.requests || [];
      $("sendRequestsCard").classList.toggle("hidden", reqs.length === 0);
      $("sendRequestsBody").innerHTML = reqs.map((req) => {
        const tone = req.status === "sent" ? "ok" : req.status === "rejected" ? "danger" : "warn";
        return "<tr><td>" + escapeHtml(fmtTime(req.createdAtMs)) + "</td><td class='mono'>" + escapeHtml(req.destination) + "</td><td class='num'>" + escapeHtml(req.amountSats) + "</td><td>" + statusBadge(req.status, tone) + "</td></tr>";
      }).join("");
    }

    /* ── Withdraw (Lightning): POST { bolt11 } -> 202 { challengeId }, then POST { bolt11, challengeId, emailCode } ── */
    let withdrawChallenge = null;
    function resetWithdrawCode() { withdrawChallenge = null; $("withdrawCodeWrap").classList.add("hidden"); $("withdrawCode").value = ""; }
    async function submitWithdraw(withCode) {
      const bolt11 = $("withdrawInvoice").value.trim();
      if (!bolt11) { showToast("Paste your wallet's payment code first.", true); return; }
      const body = { bolt11 };
      if (withCode) {
        const emailCode = $("withdrawCode").value.trim();
        if (!emailCode || !withdrawChallenge || withdrawChallenge.bolt11 !== bolt11) { showToast("Enter the code from the email, or request a new one.", true); return; }
        body.challengeId = withdrawChallenge.id; body.emailCode = emailCode;
      }
      try {
        const res = await fetch("/wallet/payouts/withdraw", { method: "POST", credentials: "include", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
        let r = {}; try { r = await res.json(); } catch {}
        if (res.status === 202 && r.verificationRequired) {
          withdrawChallenge = { id: r.challengeId, bolt11 };
          $("withdrawCode").value = "";
          $("withdrawCodeInfo").textContent = (r.detail || "We emailed you a code.") + " Amount: " + fmtMsat(r.amountMsat) + " sats.";
          $("withdrawCodeWrap").classList.remove("hidden");
          $("withdrawCode").focus();
          return;
        }
        if (withCode) resetWithdrawCode();
        if (res.ok && r.ok) { showToast("Paid " + fmtMsat(r.payout.amountMsat) + " sats to your wallet."); $("withdrawInvoice").value = ""; }
        else showToast("Withdrawal " + (r.code || r.error || "failed") + (r.detail ? ": " + r.detail : ""), true);
      } catch (err) { showToast("Withdrawal failed: " + String(err.message || err), true); }
      loadOverview();
    }
    $("withdrawBtn").addEventListener("click", () => { resetWithdrawCode(); submitWithdraw(false); });
    $("withdrawConfirmBtn").addEventListener("click", () => submitWithdraw(true));

    /* ── Where we pay you (payout destination) ── */
    let payoutDestChallenge = null;
    function payoutDestMessage(kind, text) {
      const err = $("payoutDestError"), info = $("payoutDestInfo");
      err.classList.add("hidden"); info.classList.add("hidden");
      if (!text) return;
      const target = kind === "error" ? err : info;
      target.textContent = text; target.classList.remove("hidden");
    }
    async function payoutDestRequest(method, body) {
      const res = await fetch("/wallet/payout-destination", { method, credentials: "include", headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
      let payload = {}; try { payload = await res.json(); } catch {}
      return { status: res.status, payload };
    }
    function originHost(o) { try { return new URL(o).host; } catch { return String(o); } }
    function renderPayoutDest(v) {
      state.destView = v;
      const current = v.destination ? v.destination.destination : null;
      const onchainOk = v.onchainSupported === true;
      $("payoutDestLabel").textContent = onchainOk ? "Lightning address or Bitcoin address" : "Lightning address";
      $("payoutDestInput").placeholder = onchainOk ? "you@wallet.example or bc1…" : "you@wallet.example";
      $("payoutDestLead").textContent = onchainOk
        ? "Automatic payouts go to a Lightning address (name@wallet-domain.com) or a Bitcoin address (bc1…) from a wallet you control. EdgeCoder never creates or stores your wallet keys."
        : "Automatic payouts go to a Lightning address from a wallet you control (it looks like name@wallet-domain.com). EdgeCoder never creates or stores your wallet keys.";
      const oc = onchainPolicy();
      const isChain = v.destination && v.destination.kind === "onchain";
      $("payoutDestOnchainNote").classList.toggle("hidden", !(isChain && oc));
      if (isChain && oc) $("payoutDestOnchainNote").textContent = onchainPayoutText(oc);
      $("payoutDestCurrent").textContent = current || "Not set. Automatic payouts wait until you add one.";
      $("payoutDestNetwork").textContent = networkInfo(v.network).short;
      $("payoutDestRetired").classList.toggle("hidden", !(v.legacyAddressRetired && !current));
      if (current && !$("payoutDestInput").value) $("payoutDestInput").value = current;
      const p = v.pendingDestination;
      $("payoutDestPending").classList.toggle("hidden", !p);
      if (p) $("payoutDestPendingText").textContent = p.confirmed
        ? "New address " + p.destination + " is confirmed. Payouts go there from " + new Date(p.activatesAtMs).toLocaleString() + "; until then " + (current ? "they keep going to " + current : "automatic payouts wait") + ", and withdrawals are paused."
        : "Waiting for you to confirm " + p.destination + " from the link we emailed (it expires " + new Date(p.confirmExpiresAtMs).toLocaleTimeString() + ").";
      if (v.locked) payoutDestMessage("error", "This account is locked: payouts are paused. Contact support to unlock it.");
      const cc = v.callbackChange;
      $("payoutCallbackChanged").classList.toggle("hidden", !cc);
      if (cc) $("payoutCallbackText").textContent = "Your wallet's payment server changed from " + originHost(cc.previousOrigin) + " to " + originHost(cc.newOrigin) + ". Confirm to keep receiving payouts.";
    }
    let payoutCallbackChallenge = null;
    function payoutCallbackMsg(text, isError) { const m = $("payoutCallbackMsg"); m.textContent = text || ""; m.classList.toggle("hidden", !text); m.classList.toggle("u-danger", !!isError); }
    async function confirmPayoutCallback(withCode) {
      const body = {};
      if (withCode) {
        const emailCode = $("payoutCallbackCode").value.trim();
        if (!emailCode || !payoutCallbackChallenge) { payoutCallbackMsg("Enter the code from the email.", true); return; }
        body.challengeId = payoutCallbackChallenge; body.emailCode = emailCode;
      }
      const res = await fetch("/wallet/payout-destination/callback/confirm", { method: "POST", credentials: "include", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      let r = {}; try { r = await res.json(); } catch {}
      if (res.status === 202 && r.verificationRequired) { payoutCallbackChallenge = r.challengeId; $("payoutCallbackCodeWrap").classList.remove("hidden"); payoutCallbackMsg(r.detail || "We emailed you a code."); return; }
      payoutCallbackChallenge = null; $("payoutCallbackCodeWrap").classList.add("hidden"); $("payoutCallbackCode").value = "";
      if (res.ok && r.ok) { payoutCallbackMsg(""); showToast("Confirmed. Payouts will resume."); loadPayoutDestination().catch(() => undefined); return; }
      payoutCallbackMsg(res.status === 429 ? "Too many attempts. Wait a minute and try again." : (r.detail || ("Could not confirm: " + (r.error || res.status))), true);
    }
    $("payoutCallbackSendBtn").addEventListener("click", () => confirmPayoutCallback(false).catch((e) => payoutCallbackMsg(String(e.message || e), true)));
    $("payoutCallbackConfirmBtn").addEventListener("click", () => confirmPayoutCallback(true).catch((e) => payoutCallbackMsg(String(e.message || e), true)));
    async function loadPayoutDestination() {
      const r = await payoutDestRequest("GET");
      if (r.status !== 200) { $("payoutDestCurrent").textContent = "Unavailable"; payoutDestMessage("error", "Could not load your payout destination (" + (r.payload.error || r.status) + ")."); return; }
      renderPayoutDest(r.payload);
    }
    async function savePayoutDest(withCode) {
      const destination = $("payoutDestInput").value.trim();
      if (!destination) { payoutDestMessage("error", "Enter a Lightning address or a Bitcoin address from your wallet."); return; }
      const body = { destination };
      if (withCode) {
        const emailCode = $("payoutDestCode").value.trim();
        if (!emailCode || !payoutDestChallenge) { payoutDestMessage("error", "Enter the code from the email."); return; }
        body.challengeId = payoutDestChallenge; body.emailCode = emailCode;
      }
      payoutDestMessage(null);
      const r = await payoutDestRequest("PUT", body);
      if (r.status === 200) {
        payoutDestChallenge = null; $("payoutDestCodeWrap").classList.add("hidden"); $("payoutDestCode").value = "";
        renderPayoutDest(r.payload);
        const pend = r.payload.pendingDestination;
        if (pend && pend.confirmed) payoutDestMessage("info", "Confirmed. Payouts go to " + pend.destination + " from " + new Date(pend.activatesAtMs).toLocaleString() + ".");
        else payoutDestMessage("info", r.payload.destination ? "Payouts go to " + r.payload.destination.destination + "." : "Saved.");
        return;
      }
      if (r.status === 202 && r.payload.verificationRequired) { payoutDestChallenge = r.payload.challengeId; $("payoutDestCodeWrap").classList.remove("hidden"); payoutDestMessage("info", r.payload.detail || "We emailed you a code. Enter it to confirm the change."); return; }
      if (r.status === 429) { payoutDestMessage("error", "Too many attempts. Wait a minute and try again."); return; }
      if (withCode) { payoutDestChallenge = null; $("payoutDestCodeWrap").classList.add("hidden"); }
      payoutDestMessage("error", r.payload.detail || ("Could not save: " + (r.payload.error || r.status)));
    }
    $("payoutDestSaveBtn").addEventListener("click", () => savePayoutDest(false).catch((e) => payoutDestMessage("error", String(e.message || e))));
    $("payoutDestCancelBtn").addEventListener("click", async () => { // a requested or cooling-off change
      const res = await fetch("/wallet/payout-destination/cancel", { method: "POST", credentials: "include", headers: { "content-type": "application/json" }, body: "{}" }); let r = {}; try { r = await res.json(); } catch {}
      if (res.ok) { renderPayoutDest(r); payoutDestMessage("info", "Cancelled. Payouts keep going where they went before."); } else payoutDestMessage("error", "Could not cancel: " + (r.error || res.status));
    });
    $("payoutDestConfirmBtn").addEventListener("click", () => savePayoutDest(true).catch((e) => payoutDestMessage("error", String(e.message || e))));

${WALLET_DIRECT_SCRIPT}
    renderBreakdown();
    if (/[?&]topup=1/.test(location.search)) setTimeout(() => $("addFundsBtn").click(), 50);
    requireAuth().then((me) => {
      revealSettingsAdminTab(me);
      loadOverview().then(loadIntents).catch(() => undefined);
      loadPayoutDestination().catch(() => undefined);
      loadSendRequests().catch(() => undefined);
      loadDirect().catch(() => undefined);
      loadPlan().catch(() => undefined).then(() => loadSpend("current")).catch(() => undefined);
    }).catch(() => undefined);
    // Activity: a row opens its detail (click, Enter or Space); "Group by chat" sums by what spent it.
    $("creditHistoryBody").addEventListener("click", (e) => { const tr = e.target && e.target.closest ? e.target.closest("tr.wl-act") : null; if (tr) toggleActivityRow(tr); });
    $("creditHistoryBody").addEventListener("keydown", (e) => { const tr = e.target && e.target.closest ? e.target.closest("tr.wl-act") : null; if (tr && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); toggleActivityRow(tr); } });
    try { state.groupActivity = localStorage.getItem("edgecoder-wallet-group") === "1"; } catch { state.groupActivity = false; }
    $("activityGroup").checked = !!state.groupActivity;
    $("activityGroup").addEventListener("change", () => { state.groupActivity = $("activityGroup").checked; try { localStorage.setItem("edgecoder-wallet-group", state.groupActivity ? "1" : "0"); } catch { /* per-viewer only */ } if (state.items) renderActivity(); });
    for (const b of document.querySelectorAll("#usageCard .wl-seg button")) b.addEventListener("click", () => {
      for (const o of document.querySelectorAll("#usageCard .wl-seg button")) o.setAttribute("aria-checked", o === b ? "true" : "false");
      loadSpend(b.getAttribute("data-period")).catch(() => undefined);
    });
    // Keep the balance and earnings fresh while the page is open (not while an invoice is polling).
    setInterval(() => { if (!state.poll && !document.hidden) loadOverview().catch(() => undefined); }, 60000);
`;
