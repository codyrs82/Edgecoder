// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * The web wallet's Activity, Usage and Plan budget helpers (docs/wallet-activity.md), as page
 * script. Pure functions over the wallet overview's `items` and /portal/api/wallet/spend; the page
 * (wallet.ts) renders them. Runs inside WALLET_SCRIPT (uses fmtNum and escapeHtml there).
 */
export const WALLET_ACTIVITY_LIB = `
    const ITEM_TITLES = { model_call: "Model call", code_job: "Code job", web_search: "Web search", page_read: "Page read", cloud_workspace: "Cloud workspace time" };
    const ORIGIN_KIND = { chat: "Chat", code: "Code", "cloud-code": "Code in the cloud", bit: "Bit", api: "API key", helper: "Helper" };
    const WL_CATEGORY_LABELS = { cpu: "CPU", apple: "Apple silicon", gpu: "GPU", "gpu.dc": "Datacenter GPU", cloud: "Cloud hosted", workspace: "Cloud workspace time", web: "Web tools", other: "Other" };
    const BASIS_TEXT = { tokens: "by tokens", power_floor: "power floor (time on the machine)", per_second: "per second" };
    /** What spent it, as the row's first words: the chat's title, "Encrypted chat", or its kind (never a machine's name). */
    function originTitle(o) {
      if (!o) return "";
      if (o.encrypted) return o.kind === "helper" ? "Helper of Encrypted chat" : "Encrypted chat";
      if (o.kind === "helper") return (o.title || "Helper") + " · Helper of " + (o.parentTitle || "a session");
      return o.title || ORIGIN_KIND[o.kind] || "";
    }
    function itemTitle(it) { return ITEM_TITLES[it.kind] || activityText(it); }
    function categoryLabel(c) { return WL_CATEGORY_LABELS[c] || (c ? String(c) : ""); }
    /** The one short line under the title: what spent it · model · class. */
    function itemSecondary(it) {
      const parts = [];
      const o = originTitle(it.origin);
      if (o) parts.push(o);
      if (it.model) parts.push(it.model);
      if (it.where && it.where.own) parts.push("your machine");
      else if (it.computeClass) parts.push(categoryLabel(it.computeClass));
      if (it.kind === "cloud_workspace" && it.minutes) parts.push(fmtNum(it.minutes, 1) + " min");
      if (it.failed) parts.push("failed");
      return parts.join(" · ");
    }
    /** "−9.42", "+27", or "in progress (set aside 36.4)". */
    function itemAmount(it) {
      if (it.status === "in_progress") return "in progress (set aside " + fmtNum(it.setAsideCSats || it.cSats, 3) + ")";
      return (it.type === "earn" ? "+" : "−") + fmtNum(Math.abs(Number(it.cSats) || 0), 3);
    }
    /** "Cloud (hosted API)", "Datacenter GPU (gpu.dc40)": the hardware once, without its class repeated. */
    function computeText(it) {
      const hw = it.where && it.where.hardware ? String(it.where.hardware).replace(/ \\(([^()]*)\\)$/, (m, t) => (t === it.computeClass ? "" : m)) : "";
      return hw || categoryLabel(it.computeClass);
    }
    function originKindText(o) { return o ? ORIGIN_KIND[o.kind] || "" : ""; }
    /** The expanded detail: [label, value] pairs (only what is known); the same rows on desktop and iPhone. */
    function itemDetail(it) {
      const d = [];
      const o = it.origin;
      if (o) { d.push(["Used by", originTitle(o)]); const k = originKindText(o); if (k && k !== originTitle(o)) d.push(["Kind", k]); }
      if (it.model) d.push(["Model", it.model]);
      if (it.computeClass || (it.where && it.where.hardware)) d.push(["Compute", computeText(it)]);
      if (it.where) d.push(["Ran on", it.where.own ? "Your machine" : it.where.label + (it.where.city || it.where.region ? " · " + (it.where.city || it.where.region) : "")]);
      if (it.promptTokens !== undefined || it.outputTokens !== undefined) d.push(["Tokens", fmtNum(it.promptTokens || 0, 0) + " in · " + fmtNum(it.outputTokens || 0, 0) + " out" + (it.cachedPromptTokens ? " · " + fmtNum(it.cachedPromptTokens, 0) + " cached" : "")]);
      if (it.durationMs) d.push(["Time", it.durationMs < 60000 ? fmtNum(it.durationMs / 1000, 1) + " s" : fmtNum(it.durationMs / 60000, 1) + " min"]);
      if (it.basis) d.push(["Priced", BASIS_TEXT[it.basis] || it.basis]);
      if (it.routing) d.push(["Auto", it.routingWhy || "Picked automatically"]);
      if (it.setAsideCSats !== undefined) d.push(["Set aside", fmtNum(it.setAsideCSats, 3) + " cSats"]);
      if (it.extraCSats) d.push(["Taken past the set-aside", fmtNum(it.extraCSats, 3) + " cSats"]);
      if (it.returnedCSats !== undefined) d.push(["Returned", fmtNum(it.returnedCSats, 3) + " cSats"]);
      if (it.minutes) d.push(["Minutes", fmtNum(it.minutes, 1)]);
      if (it.coordinator) d.push(["Coordinator", it.coordinator]);
      if (it.failed) d.push(["Result", "Failed"]);
      return d;
    }
    /* A run: one chat turn, Code turn or Bit run's model calls folded into one row (docs/wallet-activity.md). */
    const RUN_GAP_MS = 120000;
    function runKey(it) {
      if (it.kind !== "model_call" || it.type !== "spend" || it.status === "in_progress" || !it.origin) return null;
      return it.origin.kind + ":" + (it.origin.id || it.origin.title || "");
    }
    /** Items (newest first) as rows: a model call joins its origin's run when it began within 2 minutes of the run's earliest call. */
    function foldRuns(items) {
      const open = new Map();
      const rows = [];
      for (const it of items) {
        const k = runKey(it);
        const r = k ? open.get(k) : null;
        if (r && r.atMs - it.atMs <= RUN_GAP_MS) { r.items.push(it); r.atMs = it.atMs; continue; }
        if (k) { const nr = { key: k, origin: it.origin, items: [it], atMs: it.atMs }; open.set(k, nr); rows.push({ run: nr }); }
        else rows.push({ item: it });
      }
      return rows.map((x) => (x.run ? (x.run.items.length > 1 ? { run: x.run, atMs: x.run.atMs } : { item: x.run.items[0], atMs: x.run.atMs }) : { item: x.item, atMs: x.item.atMs })).sort((a, b) => b.atMs - a.atMs);
    }
    function runCSats(r) { return r.items.reduce((n, it) => n + (Number(it.cSats) || 0), 0); }
    function runTitle(r) { return originTitle(r.origin) || "Model calls"; }
    /** "12 model calls · deepseek-v4 · Bit". */
    function runSecondary(r) {
      const models = [...new Set(r.items.map((it) => it.model).filter(Boolean))];
      const parts = [r.items.length + " model calls"];
      if (models.length === 1) parts.push(models[0]); else if (models.length > 1) parts.push(models.length + " models");
      const k = originKindText(r.origin);
      if (k && k !== runTitle(r)) parts.push(k);
      return parts.join(" · ");
    }
    function runAmount(r) { return "−" + fmtNum(runCSats(r), 3); }
    /** The run's totals, shown above its calls. */
    function runDetail(r) {
      const sum = (f) => r.items.reduce((n, it) => n + (Number(it[f]) || 0), 0);
      const has = (f) => r.items.some((it) => it[f] !== undefined);
      const d = [["Calls", String(r.items.length)]];
      if (has("promptTokens") || has("outputTokens")) d.push(["Tokens", fmtNum(sum("promptTokens"), 0) + " in · " + fmtNum(sum("outputTokens"), 0) + " out"]);
      if (has("setAsideCSats")) d.push(["Set aside", fmtNum(sum("setAsideCSats"), 3) + " cSats"]);
      if (has("returnedCSats")) d.push(["Returned", fmtNum(sum("returnedCSats"), 3) + " cSats"]);
      d.push(["Net", fmtNum(runCSats(r), 3) + " cSats"]);
      return d;
    }
    /** Items grouped by what spent them (newest group first): "BTIG proposal · 12 calls · 48.3 cSats". */
    function groupItems(items) {
      const groups = new Map();
      for (const it of items) {
        const o = it.origin;
        const key = o ? (o.kind === "helper" && o.parentId ? "code:" + o.parentId : o.kind + ":" + (o.id || originTitle(o))) : "other:" + itemTitle(it);
        let g = groups.get(key);
        if (!g) { g = { key, label: o ? (o.kind === "helper" ? (o.encrypted ? "Encrypted chat" : o.parentTitle || "Helpers") : originTitle(o)) : itemTitle(it), count: 0, spent: 0, earned: 0, atMs: it.atMs, items: [] }; groups.set(key, g); }
        g.count++;
        g.items.push(it);
        if (it.type === "earn") g.earned += Number(it.cSats) || 0; else g.spent += Number(it.cSats) || 0;
        g.atMs = Math.max(g.atMs, it.atMs);
      }
      return [...groups.values()].sort((a, b) => b.atMs - a.atMs);
    }
    function groupLine(g) {
      const calls = g.count + (g.count === 1 ? " item" : " items");
      return g.label + " · " + calls + " · " + fmtNum(g.spent || g.earned, 3) + " cSats";
    }
    /** What the plan cSats left cover at current prices: hours per class, and cloud workspace hours. */
    function planCoverage(planCSats, classes, workspaceCSatsPerHour) {
      const out = [];
      if (!(planCSats > 0)) return out;
      for (const c of ["cpu", "gpu", "apple", "gpu.dc"]) {
        const p = classes && classes[c] ? Number(classes[c].cSatsPerSecondBaseTier) : 0;
        if (p > 0) out.push({ key: c, label: categoryLabel(c), hours: planCSats / p / 3600 });
      }
      if (workspaceCSatsPerHour > 0) out.push({ key: "workspace", label: "Cloud workspace", hours: planCSats / workspaceCSatsPerHour });
      return out;
    }
    function fmtHours(h) { return h >= 100 ? fmtNum(Math.round(h), 0) + " h" : h >= 1 ? fmtNum(h, 1) + " h" : fmtNum(h * 60, 0) + " min"; }
    /** The Usage card's period: the plan's current period when known, else this calendar month. */
    function usagePeriodStart(plan, nowMs) {
      const c = plan && plan.current;
      if (c && c.tier && c.tier !== "free" && c.termEndMs) {
        const end = new Date(c.termEndMs);
        const start = new Date(end.getTime());
        start.setMonth(start.getMonth() - 1);
        if (start.getTime() <= nowMs) return { sinceMs: start.getTime(), label: "This plan period" };
      }
      const n = new Date(nowMs);
      return { sinceMs: new Date(n.getFullYear(), n.getMonth(), 1).getTime(), label: "This month" };
    }
`;

/** The page's Activity, Usage and Plan budget rendering (runs inside WALLET_SCRIPT: $, state, call, fmtTime). */
export const WALLET_ACTIVITY_RENDER = `
    /* ── Activity: one row per thing, details on expand (docs/wallet-activity.md) ── */
    function detailList(pairs) { return pairs.map((p) => "<dt>" + escapeHtml(p[0]) + "</dt><dd>" + escapeHtml(p[1]) + "</dd>").join(""); }
    function itemDetailHtml(it) {
      const det = detailList(itemDetail(it));
      return (det ? "<dl>" + det + "</dl>" : "<span class='muted'>No more detail.</span>") + (it.routing ? "<details class='wl-why'><summary>Why</summary>" + escapeHtml(it.routing) + "</details>" : "");
    }
    function activityRow(i, time, title, sec, amount, pos, detail) {
      return "<tr class='wl-act' tabindex='0' aria-expanded='false' data-act='" + i + "'><td>" + escapeHtml(fmtTime(time)) + "</td><td>" + escapeHtml(title) + (sec ? "<span class='sec'>" + escapeHtml(sec) + "</span>" : "") +
        "</td><td class='num" + (pos ? " pos" : "") + "'>" + escapeHtml(amount) + "</td></tr>" +
        "<tr class='wl-act-detail' hidden data-det='" + i + "'><td></td><td colspan='2'>" + detail + "</td></tr>";
    }
    /** One row per thing; a run's many model calls are one row whose detail lists the calls. */
    function activityRows(items) {
      return foldRuns(items).map((x, i) => {
        if (x.item) return activityRow(i, x.item.atMs, itemTitle(x.item), itemSecondary(x.item), itemAmount(x.item), x.item.type === "earn", itemDetailHtml(x.item));
        const r = x.run;
        const calls = r.items.map((it) => "<details class='wl-call'><summary>" + escapeHtml(fmtTime(it.atMs) + " · " + (it.model || "Model call") + " · " + itemAmount(it)) + "</summary>" + itemDetailHtml(it) + "</details>").join("");
        return activityRow(i, r.atMs, runTitle(r), runSecondary(r), runAmount(r), false, "<dl>" + detailList(runDetail(r)) + "</dl><div class='wl-calls'>" + calls + "</div>");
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

`;

/** Styles for the Usage, Plan budget and Activity rows (inside the Wallet page's style block). */
export const WALLET_ACTIVITY_CSS = `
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
    .wl-why, .wl-call { margin-top: 4px; }
    .wl-why summary, .wl-call summary { cursor: pointer; color: var(--text-secondary); }
    .wl-calls { margin-top: 6px; border-top: 1px solid var(--card-border); padding-top: 4px; }
    .wl-call dl { margin: 4px 0 6px 14px; }
    .wl-group-toggle { display: inline-flex; align-items: center; gap: 6px; font-size: 12.5px; color: var(--text-secondary); font-weight: 400; }
`;
