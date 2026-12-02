import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, within } from "@testing-library/svelte";

// Wallet: the Activity list (one row per thing, details on expand), Usage by class and the plan
// budget (docs/wallet-activity.md); no "Where your sats go" and no mainnet pill.
const api = vi.hoisted(() => ({
  computeOverview: vi.fn(),
  computeBuy: vi.fn(),
  computeIntent: vi.fn(),
  portalWebUrl: vi.fn((p: string) => p),
  getWalletOverview: vi.fn(),
  getWalletSpend: vi.fn(),
  getPlanState: vi.fn(async () => null),
  getTaxStatus: vi.fn(async () => null),
  withdrawToInvoice: vi.fn(),
  getPayoutDestination: vi.fn(async () => ({ accountId: "acct-u", network: "bitcoin", destination: null, needsDestination: true, legacyAddressRetired: false, supportedKinds: [], onchainSupported: false })),
  savePayoutDestination: vi.fn(),
  getWalletSendRequests: vi.fn(async () => []),
  getOnchainAddress: vi.fn(),
  getPaymentPaths: vi.fn(async () => ({ prepaid: true, directReservations: false, nwc: false })),
  getOnchainDeposits: vi.fn(),
}));
vi.mock("../src/lib/api", () => api);
vi.mock("@tauri-apps/plugin-shell", () => ({ open: vi.fn() }));

import PlanUsage from "../src/pages/PlanUsage.svelte";

const items = [
  {
    id: "task:t1", kind: "model_call", type: "spend", cSats: 9.421, reason: "inference_reserve", atMs: Date.now() - 60_000, rows: 2, taskId: "t1",
    setAsideCSats: 36.449, returnedCSats: 27.028, origin: { kind: "chat", id: "c1", title: "BTIG proposal" }, model: "qwen3.5:27b", computeClass: "gpu",
    where: { label: "lin-•••3f2a", own: false, city: "Chicago" }, promptTokens: 1200, outputTokens: 340, basis: "tokens",
  },
  { id: "tx:w1", kind: "web_search", type: "spend", cSats: 0.5, reason: "tool:web_search", atMs: Date.now() - 70_000, rows: 1, origin: { kind: "chat", id: "c1", encrypted: true } },
];

function overview(extra: Record<string, unknown> = {}) {
  return {
    connected: true, network: "bitcoin", networkSource: "coordinator", cSats: 3294.84, earnedSats: 0, btcUsd: 59_418, rateStale: false,
    fees: { purchaseFeeBps: 0, networkFeeBps: 500 }, topup: { minSats: 100, maxSats: 1_000_000 },
    payouts: { balance: null, policy: { network: "bitcoin", minPayoutSats: 1000, maxFeeBps: 100, lightningEnabled: true, paused: false }, payouts: [] },
    items, ...extra,
  };
}

beforeEach(() => {
  api.computeOverview.mockResolvedValue({ connected: false, classes: { cpu: { label: "CPU", cSatsPerSecondBaseTier: 0.011 }, gpu: { label: "GPU", cSatsPerSecondBaseTier: 0.1 } } });
  api.getWalletSpend.mockResolvedValue({ sinceMs: 0, untilMs: 1, totalCSats: 10, categories: [{ key: "gpu", cSats: 9.5, pct: 95, count: 1 }, { key: "web", cSats: 0.5, pct: 5, count: 1 }] });
});
afterEach(() => cleanup());

describe("Wallet: Activity, Usage, plan budget", () => {
  it("one row per call with what spent it, details on expand; encrypted chats stay unnamed", async () => {
    api.getWalletOverview.mockResolvedValue(overview());
    render(PlanUsage);
    const list = await screen.findByTestId("wallet-activity");
    const rows = within(list).getAllByRole("button");
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain("Model call");
    expect(rows[0]!.textContent).toContain("BTIG proposal · qwen3.5:27b · GPU");
    expect(rows[0]!.textContent).toContain("−9.421");
    expect(rows[1]!.textContent).toContain("Web search");
    expect(rows[1]!.textContent).toContain("Encrypted chat");
    await fireEvent.click(rows[0]!);
    expect(rows[0]!.getAttribute("aria-expanded")).toBe("true");
    expect(list.textContent).toContain("36.449 cSats");
    expect(list.textContent).toContain("1,200 in · 340 out");
    expect(screen.queryByText("Where your sats go")).toBeNull();
    expect(screen.queryByText(/Bitcoin mainnet/)).toBeNull();
  });

  it("a Bit run's model calls are one row; its expand shows the totals, the calls and each call's detail", async () => {
    const bitCall = (i: number) => ({
      id: `task:b${i}`, kind: "model_call", type: "spend", cSats: 3.236, reason: "inference_reserve", atMs: Date.now() - 120_000 + i * 4_000, rows: 2, taskId: `b${i}`,
      setAsideCSats: 5, returnedCSats: 1.764, origin: { kind: "bit", id: "bit-h", title: "Harry" }, model: "deepseek-v4.1-flash", computeClass: "cloud",
      where: { label: "cld-•••1a", own: false, hardware: "Cloud (hosted API) (cloud)" }, promptTokens: 1000, outputTokens: 100,
      routing: "routed to deepseek-v4.1-flash on cloud because agentic · complexity high (0.55) (cloud overflow: no machine ≥ 14B has a free slot)", routingWhy: "Picked for agent work; no machine free",
    });
    const run = Array.from({ length: 12 }, (_, i) => bitCall(11 - i));
    api.getWalletOverview.mockResolvedValue(overview({ items: run }));
    render(PlanUsage);
    const list = await screen.findByTestId("wallet-activity");
    const rows = within(list).getAllByRole("button");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.textContent).toContain("Harry");
    expect(rows[0]!.textContent).toContain("12 model calls · deepseek-v4.1-flash · Bit");
    expect(rows[0]!.textContent).toContain("−38.832");
    await fireEvent.click(rows[0]!);
    expect(list.textContent).toContain("12,000 in · 1,200 out");
    expect(list.textContent).toContain("Net");
    expect(list.querySelectorAll("details.wl-call")).toHaveLength(12);
    expect(list.textContent).toContain("Cloud (hosted API)");
    expect(list.textContent).not.toContain("Cloud (hosted API) (cloud)");
    expect(list.textContent).toContain("Picked for agent work; no machine free");
    expect(list.querySelector("details.wl-why summary")?.textContent).toBe("Why");
  });

  it("usage by class as percentages, and the plan budget only with plan cSats", async () => {
    api.getWalletOverview.mockResolvedValue(overview());
    render(PlanUsage);
    const usage = await screen.findByTestId("wallet-usage");
    await within(usage).findByText("GPU");
    expect(usage.textContent).toContain("95%");
    expect(usage.textContent).toContain("Web tools");
    expect(screen.queryByTestId("wallet-plan-budget")).toBeNull();
    cleanup();
    api.getWalletOverview.mockResolvedValue(overview({ planCSats: 3600, boughtCSats: 100, workspaceCSatsPerHour: 48 }));
    render(PlanUsage);
    const plan = await screen.findByTestId("wallet-plan-budget");
    expect(plan.textContent).toContain("Left this month: 3,600 cSats");
    expect(plan.textContent).toContain("CPU");
    expect(plan.textContent).toContain("Cloud workspace");
    expect(screen.getByTestId("wallet-buckets").textContent).toContain("Plan 3,600");
  });
});
