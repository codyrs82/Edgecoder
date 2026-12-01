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
    /** What spent it, as the row's first words: the chat's title, "Encrypted chat", or its kind. */
    function originTitle(o) {
      if (!o) return "";
      if (o.encrypted) return o.kind === "helper" ? "Helper of Encrypted chat" : "Encrypted chat";
      if (o.kind === "helper") return (o.title || "Helper") + " · Helper of " + (o.parentTitle || "a session");
      if (o.kind === "code") return (o.title ? o.title + " · " : "") + "Code" + (o.machine ? " on " + o.machine : "");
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
    /** The expanded detail: [label, value] pairs (only what is known). */
    function itemDetail(it) {
      const d = [];
      const o = it.origin;
      if (o) d.push(["Used by", originTitle(o) + (o.kind && o.kind !== "helper" && o.title ? " (" + (ORIGIN_KIND[o.kind] || o.kind) + ")" : "")]);
      if (it.setAsideCSats !== undefined) d.push(["Set aside", fmtNum(it.setAsideCSats, 3) + " cSats"]);
      if (it.extraCSats) d.push(["Taken past it", fmtNum(it.extraCSats, 3) + " cSats"]);
      if (it.returnedCSats !== undefined) d.push(["Returned", fmtNum(it.returnedCSats, 3) + " cSats"]);
      if (it.model) d.push(["Model", it.model]);
      if (it.computeClass) d.push(["Compute", categoryLabel(it.computeClass)]);
      if (it.where) d.push(["Ran on", it.where.label + (it.where.hardware && !it.where.own ? " · " + it.where.hardware : "") + (it.where.city || it.where.region ? " · " + (it.where.city || it.where.region) : "")]);
      if (it.promptTokens !== undefined || it.outputTokens !== undefined) d.push(["Tokens", fmtNum(it.promptTokens || 0, 0) + " in · " + fmtNum(it.outputTokens || 0, 0) + " out" + (it.cachedPromptTokens ? " · " + fmtNum(it.cachedPromptTokens, 0) + " cached" : "")]);
      if (it.durationMs) d.push(["Time", fmtNum(it.durationMs / 1000, 1) + " s"]);
      if (it.basis) d.push(["Priced", BASIS_TEXT[it.basis] || it.basis]);
      if (it.routing) d.push(["Auto", it.routing]);
      if (it.minutes) d.push(["Running time", fmtNum(it.minutes, 1) + " min"]);
      if (it.coordinator) d.push(["Coordinator", it.coordinator]);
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
