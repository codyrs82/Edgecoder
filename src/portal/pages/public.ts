// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import type { FastifyInstance } from "fastify";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { BASE_CSS, TOKENS_CSS, brandMark, icon } from "./design-system.js";
import { htmlOpenTag, themeHeadTags, themeToggleButton } from "../assets.js";
import { HERO_CLASSES, formatSats, formatUsd, referencePricing, type PublicPricing } from "../public-pricing.js";
import { DOCS_SITE_URL, GITHUB_REPO_URL } from "./urls.js";
import { escapeHtml } from "./escape.js";
import { CSP_NONCE } from "../csp-nonce.js";
import { homeSeoHeadTags, siteOrigin } from "./seo.js";
import { IOS_APP_STORE_URL } from "../../common/app-store.js";
import { legalLinksHtml } from "./legal-footer.js";
import { PUBLIC_DOCUMENTS } from "../legal/documents.js";
import { renderMarkdown } from "../legal/markdown.js";
import type { ProofOfReservesReport } from "../../economy/proof-of-reserves.js";
import { portalNetworkName, unavailableReservesReport } from "../reserves.js";
import { shortLinkTarget } from "../short-links.js";
import { once } from "./once.js";

/** Sats-per-hour cell with the USD conversion underneath (reference mode: USD only). */
function priceCell(c: { satsPerHour?: number; usdPerHour: number }): string {
  if (c.satsPerHour === undefined) {
    return `<span class="sats muted">${escapeHtml(formatUsd(c.usdPerHour))}/h</span><span class="usd">sats rate on the live portal</span>`;
  }
  return `<span class="sats">${escapeHtml(formatSats(c.satsPerHour))} <small>sats/h</small></span><span class="usd">≈ ${escapeHtml(formatUsd(c.usdPerHour))}/h</span>`;
}

function pricingMeta(p: PublicPricing): string {
  if (p.mode !== "live" || !p.btcUsd) return `<span class="status-badge warn">reference prices</span>`;
  const asOf = p.asOfMs ? new Date(p.asOfMs).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "";
  return `<span class="status-badge info" title="BTC/USD median of four sources${asOf ? ", rate epoch " + asOf : ""}">BTC ${escapeHtml(formatUsd(p.btcUsd))}</span>`;
}

/** Homepage title and meta description (the wording is pending a positioning decision). */
export const HOME_TITLE = "EdgeCoder | AI Coding on Your Machines, Paid in Bitcoin";
export const HOME_DESCRIPTION =
  "An AI coding assistant that runs on your machines first and uses a network of approved hosts when you need more. Pay in sats over Lightning, or host and earn them.";

/** The public homepage; `origin` sets the canonical and social URLs (default PORTAL_PUBLIC_URL). */
export function marketingHomeHtml(pricing: PublicPricing = referencePricing(), origin: string = siteOrigin()): string {
  const byId = new Map(pricing.classes.map((c) => [c.id, c]));
  const heroRows = HERO_CLASSES.map((id) => byId.get(id))
    .filter((c): c is NonNullable<typeof c> => Boolean(c))
    .map((c) => `<div class="ticker-row"><span class="pair">${escapeHtml(c.label)} / BTC<span class="cls">${escapeHtml(c.hardware)}</span></span><span class="px">${priceCell(c)}</span><span class="px mono-id">${escapeHtml(c.id)}</span></div>`)
    .join("");
  // One row per class (its credit-hour), then its weight table: a tier's hour = credit-hour × weight.
  const tableRows = pricing.classes
    .map(
      (c) =>
        `<tr><td class="mono"><b>${escapeHtml(c.id)}</b></td><td><b>${escapeHtml(c.label)}</b> · ${escapeHtml(c.hardware)}</td><td class="num">1 credit/s</td><td class="num">${priceCell(c)}</td></tr>` +
        c.tiers
          .map((t) => `<tr><td class="mono muted">${escapeHtml(t.id)}</td><td>${escapeHtml(t.label)}</td><td class="num">${escapeHtml(t.creditsPerSecond)}×</td><td class="num">${priceCell(t)}</td></tr>`)
          .join("")
    )
    .join("");
  const liveNote = pricing.mode === "live"
    ? "Sats per hour are today's rate epoch: the class's USD reference divided by the BTC/USD median of four exchanges, plus the network markup. Agents' asks and requesters' bids trade around it on the Market page."
    : "Reference USD prices per class. The live sats rate is recalibrated daily from four BTC/USD sources and shown on the portal.";
  return `<!doctype html>
  ${htmlOpenTag()}
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>${escapeHtml(HOME_TITLE)}</title>
      <meta
        name="description"
        content="${escapeHtml(HOME_DESCRIPTION)}"
      />
      ${homeSeoHeadTags({ title: HOME_TITLE, description: HOME_DESCRIPTION, origin })}
      ${themeHeadTags()}
      <style nonce="${CSP_NONCE}">
        ${TOKENS_CSS}
        ${BASE_CSS}
        .shell { width: min(1120px, calc(100% - 40px)); margin: 0 auto; }
        .nav { position: sticky; top: 0; z-index: 30; background: var(--bg); border-bottom: 1px solid var(--card-border); }
        .nav-inner { height: 60px; display: flex; align-items: center; justify-content: space-between; gap: 16px; }
        .brand { display: inline-flex; align-items: center; gap: 10px; font-weight: 700; letter-spacing: -0.01em; font-size: 15px; }
        .nav-links { display: flex; align-items: center; gap: 4px; }
        .nav-links a { padding: 7px 10px; border-radius: var(--radius-sm); color: var(--text-secondary); font-size: 13px; font-weight: 500; }
        .nav-links a:hover { color: var(--text); background: var(--bg-elevated); }
        .nav-actions { display: flex; gap: 8px; align-items: center; }
        .footer { border-top: 1px solid var(--card-border); margin-top: 56px; padding: 28px 0 40px; }
        .footer-inner { display: flex; justify-content: space-between; gap: 16px; flex-wrap: wrap; align-items: flex-start; }
        .footer-note { color: var(--muted); font-size: 13px; max-width: 520px; margin-top: 6px; }
        .footer-legal { font-size: 12px; color: var(--muted); margin-top: 10px; display: flex; gap: 12px; flex-wrap: wrap; }
        .footer-legal a { color: var(--muted); } .footer-legal a:hover { color: var(--text); }
        .ok { color: var(--ok); font-weight: 600; }
        @media (max-width: 760px) { .nav-links { display: none; } }
        /* Phones: icon-only theme toggle so Sign in and Get started fit without sideways scrolling. */
        @media (max-width: 480px) { .nav-actions { gap: 6px; } .nav-actions [data-theme-label] { display: none; } }

        .hero { padding: 72px 0 40px; display: grid; grid-template-columns: minmax(0, 7fr) minmax(0, 5fr); gap: 40px; align-items: center; }
        .hero h1 { font-size: clamp(34px, 5vw, 54px); line-height: 1.08; letter-spacing: -0.025em; margin: 14px 0 16px; }
        .hero .lead { font-size: 17px; color: var(--text-secondary); max-width: 560px; margin-bottom: 24px; line-height: 1.6; }
        .hero-cta { display: flex; gap: 10px; flex-wrap: wrap; }
        .hero-cta .btn { min-height: 40px; padding: 0 16px; font-size: 14px; }
        .ticker { border: 1px solid var(--card-border); border-radius: var(--radius-lg); background: var(--bg-soft); padding: 18px; }
        .ticker-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; }
        .ticker-head .eyebrow { color: var(--text-secondary); }
        .ticker-row { display: grid; grid-template-columns: 1fr auto auto; gap: 10px; align-items: center; padding: 9px 0; border-top: 1px solid var(--card-border); font-size: 13px; }
        .ticker-row:first-of-type { border-top: none; }
        .ticker-row .pair { font-weight: 600; }
        .ticker-row .cls { color: var(--muted); font-size: 11px; display: block; }
        .ticker-row .px { font-family: var(--font-mono); font-variant-numeric: tabular-nums; text-align: right; }
        .ticker-row .mono-id { color: var(--muted); font-size: 11px; }
        .sats { display: block; font-family: var(--font-mono); font-variant-numeric: tabular-nums; font-weight: 600; color: var(--text); white-space: nowrap; }
        .sats small { font-size: 10px; font-weight: 500; color: var(--brand-2); }
        .sats.muted { color: var(--text-secondary); font-weight: 500; }
        .usd { display: block; color: var(--muted); font-size: 11px; font-family: var(--font-mono); white-space: nowrap; }
        .ticker-foot { font-size: 11px; color: var(--muted); margin-top: 10px; }
        .section { padding: 48px 0 0; }
        .section-head { max-width: 640px; margin-bottom: 24px; }
        .section-head h2 { font-size: 26px; letter-spacing: -0.02em; margin: 8px 0 8px; }
        .section-head p { color: var(--text-secondary); font-size: 15px; line-height: 1.6; }
        .features { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
        .feature { border: 1px solid var(--card-border); border-radius: var(--radius-md); background: var(--card); padding: 18px; }
        .feature .ic { width: 34px; height: 34px; border-radius: var(--radius-sm); border: 1px solid var(--card-border); background: var(--bg-surface); display: inline-flex; align-items: center; justify-content: center; color: var(--brand-2); margin-bottom: 12px; }
        .feature h3 { font-size: 15px; margin-bottom: 6px; }
        .feature p { color: var(--muted); font-size: 13px; line-height: 1.55; margin: 0; }
        .steps { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; counter-reset: step; }
        .step { border: 1px solid var(--card-border); border-radius: var(--radius-md); background: var(--card); padding: 18px; position: relative; }
        .step::before { counter-increment: step; content: counter(step, decimal-leading-zero); font-family: var(--font-mono); font-size: 12px; color: var(--brand); display: block; margin-bottom: 10px; }
        .step h3 { font-size: 14px; margin-bottom: 6px; }
        .step p { color: var(--muted); font-size: 13px; line-height: 1.55; margin: 0; }
        .split { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 24px; align-items: start; }
        .formula { font-family: var(--font-mono); font-size: 12.5px; line-height: 1.7; border: 1px solid var(--card-border); border-radius: var(--radius-md); background: var(--bg-input); padding: 16px 18px; color: var(--text-secondary); overflow-x: auto; }
        .formula b { color: var(--text); font-weight: 600; }
        .classes { border: 1px solid var(--card-border); border-radius: var(--radius-md); overflow: hidden; }
        .classes { overflow-x: auto; }
        .classes table { font-size: 13px; }
        .classes th:first-child, .classes td:first-child { padding-left: 14px; }
        .host-tiers { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
        .tier { border: 1px solid var(--card-border); border-radius: var(--radius-md); background: var(--card); padding: 18px; }
        .tier .w { font-family: var(--font-mono); font-size: 22px; font-weight: 600; margin: 8px 0 2px; }
        .tier .wl { font-size: 11px; color: var(--muted); letter-spacing: 0.06em; text-transform: uppercase; }
        .tier ul { margin: 12px 0 0; padding-left: 18px; color: var(--text-secondary); font-size: 13px; line-height: 1.6; }
        .cta { margin-top: 56px; border: 1px solid var(--card-border); border-radius: var(--radius-lg); background: var(--bg-soft); padding: 32px; display: flex; justify-content: space-between; align-items: center; gap: 20px; flex-wrap: wrap; }
        .cta h2 { font-size: 22px; letter-spacing: -0.02em; margin-bottom: 6px; }
        .cta p { color: var(--text-secondary); margin: 0; }
        @media (max-width: 960px) { .hero { grid-template-columns: 1fr; padding-top: 40px; } .features, .steps, .host-tiers { grid-template-columns: 1fr 1fr; } .split { grid-template-columns: 1fr; } }
        @media (max-width: 640px) { .features, .steps, .host-tiers { grid-template-columns: 1fr; } }
      </style>
    </head>
    <body>

        <nav class="nav">
          <div class="shell nav-inner">
            <a class="brand" href="/">${brandMark(28)}<span>EdgeCoder</span></a>
            <div class="nav-links">
              <a href="/#how">How it works</a>
              <a href="/#market">Market</a>
              <a href="/host">Host with us</a>
              <a href="${DOCS_SITE_URL}" target="_blank" rel="noreferrer">Docs</a>
              <a href="${GITHUB_REPO_URL}" target="_blank" rel="noreferrer">GitHub</a>
            </div>
            <div class="nav-actions">
              ${themeToggleButton()}
              <a class="btn" href="/portal">Sign in</a>
              <a class="btn primary" href="/portal#signup">Get started</a>
            </div>
          </div>
        </nav>

      <main class="shell">
        <section class="hero">
          <div>
            <div class="eyebrow u-brand-2">AI chat and coding agent</div>
            <h1>Chat and code with AI.<br />Free on your own computer.</h1>
            <p class="lead">
              EdgeCoder runs open AI models on your own Mac or PC at no cost. Need more power? Use models on the
              EdgeCoder network and pay per use in sats. Your code stays on your machines unless you choose otherwise.
            </p>
            <div class="hero-cta">
              <a class="btn primary" href="/portal#signup">Create a free account</a>
              <a class="btn" href="/download" title="Apple silicon">Download for Mac</a>
              <a class="btn" href="${IOS_APP_STORE_URL}" rel="noopener">Get the iPhone app</a>
              <a class="btn ghost" href="#how">How it works ${icon("arrowRight", 14)}</a>
            </div>
          </div>
          <aside class="ticker" aria-label="Reference compute prices">
            <div class="ticker-head"><span class="eyebrow">Compute / BTC</span>${pricingMeta(pricing)}</div>
            ${heroRows}
            <div class="ticker-foot">${liveNote}</div>
          </aside>
        </section>

        <section class="section" id="how">
          <div class="section-head">
            <div class="eyebrow">How it works</div>
            <h2>Measured work, market price, Lightning settlement.</h2>
            <p>No tokens to speculate on. Compute is paid in cSats, and 1 cSat = 1 sat. Model calls are priced per token by model size, never below a power floor for the hardware class; code jobs and reservations are priced per server-measured second on a known hardware class. The sats value of every earning is locked the moment it is earned.</p>
          </div>
          <div class="steps">
            <div class="step"><h3>Buy or host</h3><p>Buy cSats with Lightning, 1 sat for 1 cSat with no purchase fee (Bitcoin on-chain is behind a flag and not yet open). Hosting capacity for others is by request during early access.</p></div>
            <div class="step"><h3>Match on the book</h3><p>Agents post an ask per hardware class, tasks carry a bid, both in msat per credit (one second on the class's base tier). A task is claimed only when the ask clears the bid, and it trades at the ask, kept within a band around the class reference.</p></div>
            <div class="step"><h3>Verify and pay</h3><p>The coordinator measures run time and token counts itself and samples results for redundant verification. The host gets 95% of what the requester pays; 5% is the network fee.</p></div>
            <div class="step"><h3>Withdraw in sats</h3><p>Hosts' earned sats are paid to their Lightning wallet on request or automatically to a Lightning address.</p></div>
          </div>
        </section>

        <section class="section" id="market">
          <div class="section-head">
            <div class="eyebrow">Pricing</div>
            <h2>Four capability classes, one pair each, priced in sats.</h2>
            <p>Model calls are priced per token by model size, converted at the live BTC price, with a power floor per class so a host never runs at a loss. Code jobs and reservations are priced per second: each class has one flat price per credit (one second on its base tier), converted from public market rates for compute and Bitcoin, recalibrated daily with outlier rejection and a daily move cap, then traded on the order book. Faster hardware in a class earns more credits per second: a 24 GB GPU-hour is 3.5 GPU credit-hours.</p>
          </div>
          <div class="split">
            <div class="formula">
              <div><b>btcUsd</b> = median(Coinbase, Kraken, Bitstamp, mempool.space)</div>
              <div><b>satsPerCreditHour</b> = usdPerHour(class) / btcUsd × 1e8 × (1 + markup)</div>
              <div><b>satsPerCredit</b> = satsPerCreditHour / 3600 <span class="u-muted">(flat within a class)</span></div>
              <div><b>credits</b> = seconds × weight(tier) <span class="u-muted">(base tier 1)</span></div>
              <div><b>job cost</b> = seconds × weight(tier) × price per credit <span class="u-muted">(code jobs at the traded price; reservations at the class reference)</span></div>
              <div class="u-mt-8"><b>trade</b> = agent ask ≤ task bid → priced at the ask (within 0.25×–4× the class reference), locked on the ledger</div>
              <div class="u-mt-8"><b>model call</b> = max(tokens × USD per million by model size, power floor(class) × seconds) <span class="u-muted">(≤2B $0.01 in / $0.03 out … &gt;80B $0.60 / $1.50 per million tokens)</span></div>
              <div class="u-mt-8"><b>host</b> = 95% of the cost · <b>network fee</b> = 5% · 1 cSat = 1 sat</div>
            </div>
            <div class="classes">
              <table>
                <thead><tr><th>Class / tier</th><th>Hardware</th><th class="num">Weight</th><th class="num">Hour</th></tr></thead>
                <tbody>
                  ${tableRows}
                </tbody>
              </table>
            </div>
          </div>
        </section>

        <section class="section" id="hosting">
          <div class="section-head">
            <div class="eyebrow">Infrastructure hosts · by invitation</div>
            <h2>Hosting is by request during early access.</h2>
            <p>We are adding hosts one at a time while the network is in early access. Approved hosts earn 95% of what the work they run is paid, in sats over Lightning; the other 5% is the network fee. <a href="/host">Request to host</a>.</p>
          </div>
          <div class="host-tiers">
            <div class="tier"><div class="wl">Weight</div><div class="w">1.0×</div><h3>Coordinator</h3><ul><li>Schedules tasks, runs the order book</li><li>Keeps the hash-chained ledger</li><li>Serves local inference for chat</li></ul></div>
            <div class="tier"><div class="wl">Weight</div><div class="w">+1.0×</div><h3>Bitcoin node</h3><ul><li>Bitcoin Core or Knots</li><li>Anchoring and fee estimation for the mesh</li><li>Block data for wallets and peers</li></ul></div>
            <div class="tier"><div class="wl">Weight</div><div class="w">+1.0×</div><h3>Lightning node</h3><ul><li>LND or Core Lightning</li><li>Settles purchases and payouts</li><li>Earns routing fees on top</li></ul></div>
          </div>
        </section>

        <section class="section">
          <div class="section-head">
            <div class="eyebrow">Built for teams</div>
            <h2>Private by policy, auditable by design.</h2>
          </div>
          <div class="features">
            <div class="feature"><div class="ic">${icon("shield", 16)}</div><h3>Private policy boundaries</h3><p>Decide what stays on your machines, what may cross into public capacity, and which nodes are eligible to take it.</p></div>
            <div class="feature"><div class="ic">${icon("key", 16)}</div><h3>Signed everything</h3><p>Agents and coordinators hold Ed25519 keys. Requests, results, and ledger records are signed; task payloads are encrypted between coordinator and agent.</p></div>
            <div class="feature"><div class="ic">${icon("layers", 16)}</div><h3>Hash-chained ledger</h3><p>A hash-chained ledger of claims, results and earnings, verified by the coordinator's ledger check (/ledger/verify). Bitcoin anchoring is planned for mainnet.</p></div>
            <div class="feature"><div class="ic">${icon("cpu", 16)}</div><h3>Sandboxed execution</h3><p>Remote code runs in Docker with no network, read-only filesystem and resource limits. No sandbox, no swarm work.</p></div>
            <div class="feature"><div class="ic">${icon("globe", 16)}</div><h3>One mesh, many devices</h3><p>macOS, Linux, Windows, iOS, Docker and VS Code agents; coordinators federate and gossip tasks across regions. Offline Macs and iPhones can also reach nearby devices over <a href="/bluetooth">Bluetooth</a> (early).</p></div>
            <div class="feature"><div class="ic">${icon("user", 16)}</div><h3>Operational access control</h3><p>Passkeys, SSO, node enrollment tokens, operator approval of every host and admin tooling for managed deployments.</p></div>
          </div>
        </section>

        <section class="cta">
          <div><h2>Start with an account, or ask to host.</h2><p>Create an account to buy compute and manage your wallet. Want to run a node for the network? Hosting is by invitation during early access: tell us what you would run.</p></div>
          <div class="row"><a class="btn primary" href="/portal#signup">Create account</a><a class="btn" href="/host#request">Request to host</a></div>
        </section>
      </main>

        <footer class="footer">
          <div class="shell footer-inner">
            <div>
              <div class="brand">${brandMark(24)}<span>EdgeCoder</span> <span class="status-badge ok u-ml-8">online</span></div>
              <div class="footer-note">A compute network settled in Bitcoin: agents sell measured seconds of CPU and GPU time, requesters buy them with sats, and every claim, result and earning is on a hash-chained ledger (Bitcoin anchoring planned for mainnet).</div>
              <div class="footer-legal">${footerLegalLinks()}</div>
            </div>
            <a class="btn primary" href="/portal">Open the portal</a>
          </div>
        </footer>

    </body>
  </html>`;
}

/** Footer links on every public page (the legal documents and the Bluetooth explainer). */
export function footerLegalLinks(): string {
  return `<span>&copy; 2026 EdgeCoder</span>${legalLinksHtml()}<a href="/reserves">Proof of reserves</a><a href="/bluetooth">Bluetooth mesh</a><a href="${GITHUB_REPO_URL}" target="_blank" rel="noreferrer">Source (BUSL-1.1)</a>`;
}

/** Nav, footer and document styling shared by the public document pages (legal documents, Bluetooth). */
function publicDocumentPage(opts: { title: string; description: string; lead?: string; body: string }): string {
  return `<!doctype html>
  ${htmlOpenTag()}
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>${escapeHtml(opts.title)} | EdgeCoder</title>
      <meta name="description" content="${escapeHtml(opts.description)}" />
      ${themeHeadTags()}
      <style nonce="${CSP_NONCE}">
        ${TOKENS_CSS}
        ${BASE_CSS}
        .shell { width: min(1120px, calc(100% - 40px)); margin: 0 auto; }
        .nav { position: sticky; top: 0; z-index: 30; background: var(--bg); border-bottom: 1px solid var(--card-border); }
        .nav-inner { height: 60px; display: flex; align-items: center; justify-content: space-between; gap: 16px; }
        .brand { display: inline-flex; align-items: center; gap: 10px; font-weight: 700; letter-spacing: -0.01em; font-size: 15px; }
        .nav-links { display: flex; align-items: center; gap: 4px; }
        .nav-links a { padding: 7px 10px; border-radius: var(--radius-sm); color: var(--text-secondary); font-size: 13px; font-weight: 500; }
        .nav-links a:hover { color: var(--text); background: var(--bg-elevated); }
        .nav-actions { display: flex; gap: 8px; align-items: center; }
        .footer { border-top: 1px solid var(--card-border); margin-top: 56px; padding: 28px 0 40px; }
        .footer-inner { display: flex; justify-content: space-between; gap: 16px; flex-wrap: wrap; align-items: flex-start; }
        .footer-note { color: var(--muted); font-size: 13px; max-width: 520px; margin-top: 6px; }
        .footer-legal { font-size: 12px; color: var(--muted); margin-top: 10px; display: flex; gap: 12px; flex-wrap: wrap; }
        .footer-legal a { color: var(--muted); } .footer-legal a:hover { color: var(--text); }
        @media (max-width: 760px) { .nav-links { display: none; } }
        /* Phones: icon-only theme toggle so Sign in and Get started fit without sideways scrolling. */
        @media (max-width: 480px) { .nav-actions { gap: 6px; } .nav-actions [data-theme-label] { display: none; } }
        .content { max-width: 760px; margin: 40px auto 0; border: 1px solid var(--card-border); border-radius: var(--radius-lg); padding: 32px; background: var(--card); overflow-wrap: anywhere; }
        @media (max-width: 640px) { .content { padding: 20px 16px; } }
        .content h1 { margin: 0 0 12px; font-size: 26px; letter-spacing: -0.02em; }
        .content h2 { margin: 28px 0 8px; font-size: 18px; color: var(--text); }
        .content h3 { margin: 20px 0 6px; font-size: 15px; color: var(--text); }
        .content p { margin: 0 0 12px; color: var(--text-secondary); line-height: 1.65; }
        .content ul, .content ol { margin: 0 0 12px; padding-left: 20px; color: var(--text-secondary); line-height: 1.65; }
        .content li { margin-bottom: 4px; }
        .content a { color: var(--brand-2); text-decoration: underline; }
        .content code { font-family: var(--font-mono); font-size: 12.5px; background: var(--bg-input); padding: 1px 4px; border-radius: 4px; }
        .content blockquote { margin: 0 0 18px; padding: 12px 16px; border: 1px solid var(--card-border); border-left: 3px solid var(--warn); border-radius: var(--radius-sm); background: var(--bg-soft); }
        .content blockquote p:last-child { margin-bottom: 0; }
        .content mark.placeholder { background: var(--brand-soft); color: var(--text); border-radius: 3px; padding: 0 3px; }
        .doc-nav { max-width: 760px; margin: 24px auto 0; display: flex; gap: 6px 14px; flex-wrap: wrap; font-size: 13px; }
        .doc-nav a { color: var(--text-secondary); } .doc-nav a[aria-current="page"] { color: var(--text); font-weight: 600; }
      </style>
    </head>
    <body>
      <nav class="nav">
        <div class="shell nav-inner">
          <a class="brand" href="/">${brandMark(28)}<span>EdgeCoder</span></a>
          <div class="nav-links">
            <a href="/#how">How it works</a>
            <a href="/#market">Market</a>
            <a href="/host">Host with us</a>
            <a href="${DOCS_SITE_URL}" target="_blank" rel="noreferrer">Docs</a>
            <a href="${GITHUB_REPO_URL}" target="_blank" rel="noreferrer">GitHub</a>
          </div>
          <div class="nav-actions">
            ${themeToggleButton()}
            <a class="btn" href="/portal">Sign in</a>
            <a class="btn primary" href="/portal#signup">Get started</a>
          </div>
        </div>
      </nav>
      <main class="shell">
        ${opts.lead ?? ""}
        <article class="content">
          ${opts.body}
        </article>
      </main>
      <footer class="footer">
        <div class="shell footer-inner">
          <div>
            <div class="brand">${brandMark(24)}<span>EdgeCoder</span></div>
            <div class="footer-note">A compute network settled in Bitcoin: agents sell measured seconds of CPU and GPU time, requesters buy them with sats, and every claim, result and earning is on a hash-chained ledger (Bitcoin anchoring planned for mainnet).</div>
            <div class="footer-legal">${footerLegalLinks()}</div>
          </div>
          <a class="btn primary" href="/portal">Open the portal</a>
        </div>
      </footer>
    </body>
  </html>`;
}

/** The legal pages: path, page title and description. The text is docs/legal/<key>.md. */
export const LEGAL_PAGES = {
  terms: { path: "/terms", title: "Terms of Service", description: "EdgeCoder Terms of Service." },
  privacy: { path: "/privacy", title: "Privacy Policy", description: "EdgeCoder Privacy Policy: what we collect, how hosts see your prompts, retention and your rights." },
  "acceptable-use": { path: "/acceptable-use", title: "Acceptable Use Policy", description: "EdgeCoder Acceptable Use Policy." },
  "host-agreement": { path: "/host-agreement", title: "Host Agreement", description: "EdgeCoder Host Agreement for people who run the agent." }
} as const;
export type LegalPageKey = keyof typeof LEGAL_PAGES;

/**
 * A legal page: links between the four documents, then the Markdown (its first lines give the version and dates).
 * Static, so each page's Markdown is rendered on its first request only.
 */
const legalPages = Object.fromEntries(
  (Object.keys(LEGAL_PAGES) as LegalPageKey[]).map((key) => [key, once(() => renderLegalPage(key))])
) as Record<LegalPageKey, () => string>;
export function legalPageHtml(key: LegalPageKey): string {
  return legalPages[key]();
}
function renderLegalPage(key: LegalPageKey): string {
  const page = LEGAL_PAGES[key];
  const lead = `<nav class="doc-nav" aria-label="Legal documents">${(Object.keys(LEGAL_PAGES) as LegalPageKey[]).map((k) => `<a href="${LEGAL_PAGES[k].path}"${k === key ? ' aria-current="page"' : ""}>${escapeHtml(LEGAL_PAGES[k].title)}</a>`).join("")}</nav>`;
  return publicDocumentPage({ title: page.title, description: page.description, lead, body: renderMarkdown(PUBLIC_DOCUMENTS[key]) });
}

export const privacyPolicyHtml = (): string => legalPageHtml("privacy");
export const termsOfServiceHtml = (): string => legalPageHtml("terms");
export const acceptableUseHtml = (): string => legalPageHtml("acceptable-use");
export const hostAgreementHtml = (): string => legalPageHtml("host-agreement");

/** /bluetooth: what Bluetooth mesh is for, how it works, what it shares, and what is built (docs/bluetooth-mesh.md). Rendered once. */
export const bluetoothPageHtml: () => string = once(() =>
  publicDocumentPage({
    title: "Bluetooth mesh",
    description: "How EdgeCoder devices use Bluetooth to get AI work done through nearby peers when offline: what is shared, security, battery, payment and current status.",
    body: renderMarkdown(PUBLIC_DOCUMENTS.bluetooth)
  })
);

const satsText = (n: number): string => `${n.toLocaleString("en-US")} sats`;
const UNAVAILABLE_TEXT: Record<string, string> = {
  node_unreachable: "the Lightning node did not answer",
  node_balances_unsupported: "the Lightning node can't report balances",
  node_balances_malformed: "the Lightning node's answer could not be read",
  ledger_unreachable: "the ledger could not be read",
  ledger_totals_unsupported: "this coordinator has no database to total",
  ledger_malformed: "the ledger totals could not be read",
  coordinator_unreachable: "no coordinator answered",
  coordinator_report_invalid: "the coordinator's report did not check out"
};
const unavailableRow = (label: string, reason: string): string =>
  `<tr><th scope="row">${escapeHtml(label)}</th><td><span class="status-badge warn">unavailable</span> ${escapeHtml(UNAVAILABLE_TEXT[reason] ?? "not available right now")}</td></tr>`;
const row = (label: string, value: string, note = ""): string =>
  `<tr><th scope="row">${escapeHtml(label)}</th><td>${escapeHtml(value)}${note ? ` <span class="muted">${escapeHtml(note)}</span>` : ""}</td></tr>`;

/** /reserves: aggregate liabilities next to the node's balances, and what that does and doesn't prove. */
export function reservesPageHtml(r: ProofOfReservesReport): string {
  const l = r.liabilities;
  const res = r.reserves;
  const liabilityRows = l.available
    ? row("Account balances", satsText(l.accountBalancesSats), "customers' prepaid cSats and hosts' unpaid earnings") +
      row("Network fee pool", satsText(l.feePoolSats), "not yet distributed") +
      row("Held for running jobs", satsText(l.heldForJobsSats)) +
      `<tr><th scope="row">Total owed</th><td><strong>${escapeHtml(satsText(l.totalSats))}</strong></td></tr>`
    : unavailableRow("Total owed", l.reason);
  const reserveRows = res.available
    ? row("Lightning channels", satsText(res.channelLocalSats), "spendable local balance") +
      row("On-chain wallet", satsText(res.onchainConfirmedSats), "confirmed") +
      `<tr><th scope="row">Total held</th><td><strong>${escapeHtml(satsText(res.totalSats))}</strong></td></tr>` +
      (res.pendingSats > 0 ? row("Pending, not counted", satsText(res.pendingSats), "unconfirmed, opening channels or payments in flight") : "")
    : unavailableRow("Total held", res.reason);
  const ratio =
    r.ratio !== null
      ? `<span class="status-badge ${r.ratio >= 1 ? "ok" : "danger"}">${escapeHtml((r.ratio * 100).toFixed(2))}%</span> of what is owed is held`
      : l.available && res.available && l.totalSats === 0
        ? "Nothing is owed right now."
        : `<span class="status-badge warn">unavailable</span> both sides are needed for a ratio`;
  const anchor = r.anchor
    ? `<p>Latest Bitcoin anchor of the ledger: checkpoint <code>${escapeHtml(r.anchor.checkpointHash.slice(0, 16))}…</code> in transaction <a href="https://mempool.space/${r.network === "mainnet" ? "" : escapeHtml(r.network) + "/"}tx/${escapeHtml(r.anchor.txid)}" rel="noreferrer" target="_blank"><code>${escapeHtml(r.anchor.txid)}</code></a> (${escapeHtml(String(r.anchor.confirmations))} confirmations).</p>`
    : `<p>Bitcoin anchoring of the ledger is ${r.anchoring === "enabled" ? "on, but no checkpoint has been anchored yet" : "not on yet"}. Once it is, the latest anchor transaction is shown here.</p>`;
  const body = `
    <h1>Proof of reserves</h1>
    <p><span class="status-badge info">${escapeHtml(r.network)}</span> As of ${escapeHtml(r.asOf.replace("T", " ").slice(0, 19))} UTC. Refreshed at most every ${escapeHtml(String(r.cacheSeconds))} seconds. Totals only: nothing about any single account is shown.</p>
    <h2>What EdgeCoder owes</h2>
    <table><tbody>${liabilityRows}</tbody></table>
    <h2>What EdgeCoder holds</h2>
    <table><tbody>${reserveRows}</tbody></table>
    <h2>Ratio</h2>
    <p>${ratio}</p>
    ${anchor}
    <h2>What this shows</h2>
    <ul>
      <li>The totals EdgeCoder's ledger says it owes: every account's cSat balance (1 cSat = 1 sat), the network fee pool and cSats set aside for jobs still running.</li>
      <li>What EdgeCoder's Lightning node says it holds: spendable channel balance and confirmed on-chain balance, read from the node when this page was built.</li>
      <li>Whether the second covers the first, at that moment.</li>
    </ul>
    <h2>What it does not prove</h2>
    <ul>
      <li>It is not a cryptographic proof. Both numbers are self-reported: the node could misreport its balance and the ledger could leave an account out. Nobody outside EdgeCoder can check either one from this page alone.</li>
      <li>It doesn't show that your own balance is in the total. A later step publishes a liabilities Merkle sum tree, so each account can check its balance is included without seeing anyone else's.</li>
      <li>It doesn't show the sats can't move after the snapshot, or that they belong only to EdgeCoder's customers.</li>
      <li>Once the ledger is anchored to Bitcoin, anyone with the anchor transactions can check that the ledger's history was not rewritten afterwards.</li>
    </ul>
    <p>Machine-readable: <a href="/reserves.json"><code>/reserves.json</code></a>. How EdgeCoder plans to reduce the trust this needs (shared custody, payments that don't sit with EdgeCoder) is in <a href="${GITHUB_REPO_URL}/blob/main/docs/decentralization.md" target="_blank" rel="noreferrer">docs/decentralization.md</a>.</p>`;
  return publicDocumentPage({
    title: "Proof of reserves",
    description: "What EdgeCoder owes its customers and hosts, next to what its Lightning node holds, with what that does and doesn't prove.",
    body
  });
}

export interface PublicPagesDeps {
  /** Current public pricing (src/portal/public-pricing.ts); omitted = reference prices. */
  getPricing?: () => Promise<PublicPricing>;
  /** Proof of reserves (src/portal/reserves.ts); omitted = reported unavailable. */
  getReserves?: () => Promise<ProofOfReservesReport>;
}

/** The desktop app's .dmg on the newest GitHub release (also linked from pages/account.ts). */
export const MAC_DMG_LATEST_URL = "https://github.com/codyrs82/Edgecoder/releases/latest/download/EdgeCoder_aarch64.dmg";

export function registerPublicPages(app: FastifyInstance, deps: PublicPagesDeps = {}): void {
app.get("/", async (_req, reply) => {
  const pricing = deps.getPricing ? await deps.getPricing().catch(() => referencePricing()) : referencePricing();
  return reply.type("text/html").send(marketingHomeHtml(pricing));
});
// The legal documents (docs/legal/*.md) and the Bluetooth explainer (docs/bluetooth-mesh.md).
for (const key of Object.keys(LEGAL_PAGES) as LegalPageKey[]) {
  app.get(LEGAL_PAGES[key].path, async (_req, reply) => reply.type("text/html").send(legalPageHtml(key)));
}
app.get("/bluetooth", async (_req, reply) => reply.type("text/html").send(bluetoothPageHtml()));
// "Download for Mac" on the homepage: the newest release's .dmg (the same file as Settings > Account).
app.get("/download", async (_req, reply) => reply.header("cache-control", "public, max-age=300").redirect(MAC_DMG_LATEST_URL, 302));
// Short links for X posts (src/portal/short-links.ts): /x/<campaign> → a public page with UTM tags.
app.get<{ Params: { campaign: string } }>("/x/:campaign", async (req, reply) => {
  const to = shortLinkTarget(req.params.campaign);
  if (!to) return reply.code(404).type("text/plain").send("Not found");
  return reply.header("cache-control", "no-store").redirect(to, 302);
});
// Proof of reserves: aggregate totals from the coordinator's public /economy/reserves (cached).
const reserves = async (): Promise<ProofOfReservesReport> =>
  deps.getReserves ? deps.getReserves().catch(() => unavailableReservesReport("coordinator_unreachable", portalNetworkName(), Date.now())) : unavailableReservesReport("coordinator_unreachable", portalNetworkName(), Date.now());
app.get("/reserves", async (_req, reply) => reply.type("text/html").header("cache-control", "public, max-age=60").send(reservesPageHtml(await reserves())));
app.get("/reserves.json", async (_req, reply) => reply.header("cache-control", "public, max-age=60").header("access-control-allow-origin", "*").send(await reserves()));
// One-line installers (docs/install.md): served from the image's deploy/ copy, else from GitHub.
// The copy is read once (no file read on each request); a missing copy is looked for again next time.
for (const name of ["install.sh", "install.ps1"] as const) {
  let script: string | null = null;
  app.get(`/${name}`, async (_req, reply) => {
    script ??= readInstaller(name);
    if (script !== null) return reply.type("text/plain; charset=utf-8").header("cache-control", "public, max-age=300").send(script);
    return reply.redirect(`${GITHUB_REPO_URL.replace("github.com", "raw.githubusercontent.com")}/main/deploy/${name}`, 302);
  });
}
}

/** An installer from the image's deploy/ folder (or the repo's, one level up), null when neither has it. */
function readInstaller(name: string): string | null {
  for (const dir of [resolve(process.cwd(), "deploy"), resolve(process.cwd(), "..", "deploy")]) {
    try {
      return readFileSync(resolve(dir, name), "utf8");
    } catch {
      // try the next location
    }
  }
  return null;
}
