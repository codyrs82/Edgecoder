import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import axe from "axe-core";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const wizardSource = readFileSync(join(import.meta.dirname, "../src/components/OnboardingWizard.svelte"), "utf8");

const api = vi.hoisted(() => ({
  getOnboarding: vi.fn(),
  saveOnboarding: vi.fn(),
  computeOverview: vi.fn(),
  getCliStatus: vi.fn(),
  getModelPullProgress: vi.fn(),
  getOllamaTags: vi.fn(),
  getOnchainDeposits: vi.fn(),
  getSystemMetrics: vi.fn(),
  getWalletOverview: vi.fn(),
  getPaymentPaths: vi.fn(async () => ({ prepaid: true, directReservations: false, nwc: false })),
  installCliTool: vi.fn(),
  pullModel: vi.fn(),
  portalWebUrl: (p = "") => `https://edgecoder.io${p}`,
}));
vi.mock("../src/lib/api", () => api);
const shell = vi.hoisted(() => ({ open: vi.fn(async () => undefined) }));
vi.mock("@tauri-apps/plugin-shell", () => shell);

import OnboardingWizard from "../src/components/OnboardingWizard.svelte";
import GettingStarted from "../src/pages/GettingStarted.svelte";
import { emptyOnboardingState, type OnboardingSignals, type OnboardingState } from "../src/lib/onboarding";

const SIGNALS: OnboardingSignals = {
  machines: 1, machinesOnline: 1, balanceCSats: 0, apiKeys: 0, github: false, firstTask: false,
  hostApproved: false, hostRequested: false, newAccount: true, localModels: null, cliInstalled: null,
};
const saved = (over: Partial<OnboardingState> = {}): OnboardingState => ({ ...emptyOnboardingState(1), firstSeenAtMs: 1, ...over });
let current: OnboardingState | null = null;

function props(over: Record<string, unknown> = {}) {
  return { onClose: vi.fn(), onOpenSettings: vi.fn(), onRun: vi.fn(), ...over };
}
const heading = () => screen.getByRole("heading", { level: 2 });

describe("Getting started (desktop wizard)", () => {
  beforeEach(() => {
    current = null;
    api.getOnboarding.mockImplementation(async () => ({ state: current, signals: SIGNALS, show: true }));
    api.saveOnboarding.mockImplementation(async (patch: Record<string, unknown>) => {
      const base = current ?? saved({ firstSeenAtMs: 2 });
      current = { ...base, ...patch } as OnboardingState;
      return { state: current, signals: SIGNALS, show: true };
    });
    api.getOllamaTags.mockResolvedValue({ models: [{ name: "qwen3.5:9b" }, { name: "nomic-embed-text" }] });
    api.getCliStatus.mockResolvedValue({ installed: false });
    api.getSystemMetrics.mockResolvedValue({ memory_total_mb: 16384 });
    api.computeOverview.mockResolvedValue({ connected: true, selfAgentId: "a1", account: { machines: [{ agentId: "a1", computeClass: "apple" }] }, models: [{ model: "qwen3-coder:30b", cSatsPerMTokens: { input: 322.7, output: 939.8 } }] });
    api.getWalletOverview.mockResolvedValue({ btcUsd: 176600 });
    api.getOnchainDeposits.mockResolvedValue({ enabled: false });
  });

  it("first sign-in: opens on Welcome, focuses the step heading, and has a route, a video anchor and a hidden video slot", async () => {
    render(OnboardingWizard, props());
    await waitFor(() => expect(heading().textContent).toBe("Welcome to EdgeCoder"));
    await waitFor(() => expect(document.activeElement).toBe(heading()));
    expect(screen.getByText("Step 1 of 10")).toBeTruthy();
    const panel = document.querySelector("[data-video-anchor='welcome-welcome']")!;
    expect(panel).toBeTruthy();
    expect((panel.querySelector("[data-video-slot='welcome']") as HTMLElement).hidden).toBe(true);
    await waitFor(() => expect(location.hash).toBe("#/welcome/welcome"));
    expect(screen.getByRole("status").textContent).toContain("Step 1 of 10: Welcome to EdgeCoder");
    // Opening marks it seen (and un-dismisses it).
    await waitFor(() => expect(api.saveOnboarding).toHaveBeenCalledWith({ current: "welcome", dismissed: false }));
  });

  it("How EdgeCoder works links to its explainer on the web guide instead of embedding it", async () => {
    current = saved({ goal: "both", current: "how", done: ["welcome"] });
    render(OnboardingWizard, props());
    await waitFor(() => expect(heading().textContent).toBe("How EdgeCoder works"));
    const slot = document.querySelector("[data-video-slot='how']") as HTMLElement;
    expect(slot.hidden).toBe(false);
    expect(slot.querySelector("video")).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "Watch the explainer" }));
    expect(shell.open).toHaveBeenCalledWith("https://edgecoder.io/portal/welcome/how");
  });

  it("resumes at the saved step", async () => {
    current = saved({ goal: "both", current: "fund", done: ["welcome", "how"] });
    render(OnboardingWizard, props());
    await waitFor(() => expect(heading().textContent).toBe("Fund your account"));
    expect(screen.getByText("Step 6 of 10")).toBeTruthy();
    // The estimator from live prices; Bitcoin is coming soon.
    await waitFor(() => expect(screen.getByTestId("wz-estimate").textContent).toMatch(/About \d[\d,]* cSats a day/));
    expect(screen.getByText("Coming soon")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Fund with Bitcoin" }) as HTMLButtonElement).disabled).toBe(true);
    expect(document.body.textContent?.toLowerCase()).not.toContain("invoice");
  });

  it("the goal tailors the steps; Next saves progress and moves on", async () => {
    render(OnboardingWizard, props());
    await waitFor(() => expect(heading().textContent).toBe("Welcome to EdgeCoder"));
    await fireEvent.click(screen.getByLabelText(/Buy network compute/));
    expect(api.saveOnboarding).toHaveBeenCalledWith({ goal: "buy" });
    expect(screen.getByText("Step 1 of 9")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Add your other machines/ })).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "Next" }));
    await waitFor(() => expect(heading().textContent).toBe("How EdgeCoder works"));
    expect(api.saveOnboarding).toHaveBeenCalledWith({ done: ["welcome"], skipped: [] });
    expect(location.hash).toBe("#/welcome/how");
  });

  it("detects this computer's models and the account's machine; suggests a model by memory and downloads it with progress", async () => {
    current = saved({ current: "this-machine" });
    api.pullModel.mockResolvedValue({});
    api.getModelPullProgress.mockResolvedValueOnce({ model: "qwen3.5:9b", status: "pulling", progressPct: 40 }).mockResolvedValue({ model: "qwen3.5:9b", status: "success", progressPct: 100 });
    render(OnboardingWizard, props());
    await waitFor(() => expect(heading().textContent).toBe("Set up this computer"));
    await waitFor(() => expect(document.querySelector("[data-item='local-model']")!.textContent).toContain("Done"));
    expect(document.querySelector("[data-item='machine-linked']")!.textContent).toContain("Done");
    await waitFor(() => expect(screen.getByText("Suggested for this computer: Qwen3.5 9B (6.6 GB)")).toBeTruthy());
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await fireEvent.click(screen.getByRole("button", { name: "Download qwen3.5:9b" }));
      expect(api.pullModel).toHaveBeenCalledWith("qwen3.5:9b");
      await vi.advanceTimersByTimeAsync(2500);
      await waitFor(() => expect(screen.getByText("qwen3.5:9b is ready.")).toBeTruthy());
    } finally {
      vi.useRealTimers();
    }
  });

  it("Skip records the step as skipped and moves on", async () => {
    current = saved({ current: "fund", goal: "own" });
    render(OnboardingWizard, props());
    await waitFor(() => expect(heading().textContent).toBe("Fund your account"));
    expect(screen.getByText("You chose your own machines: they're free, so you can skip this.")).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "Skip: I'll use my own machines" }));
    expect(api.saveOnboarding).toHaveBeenCalledWith({ skipped: ["fund"] });
    await waitFor(() => expect(heading().textContent).toBe("Connect your tools"));
  });

  it("Close guide dismisses it on the account", async () => {
    const p = props();
    render(OnboardingWizard, p);
    await waitFor(() => expect(heading().textContent).toBe("Welcome to EdgeCoder"));
    await fireEvent.click(screen.getByRole("button", { name: "Close guide" }));
    await waitFor(() => expect(p.onClose).toHaveBeenCalled());
    expect(api.saveOnboarding).toHaveBeenCalledWith({ dismissed: true });
  });

  it("deep links: a Settings section, an app action, and a web page", async () => {
    current = saved({ current: "fund" });
    const p = props();
    render(OnboardingWizard, p);
    await waitFor(() => expect(heading().textContent).toBe("Fund your account"));
    await fireEvent.click(screen.getByRole("button", { name: "Buy cSats for on-demand compute" }));
    expect(p.onClose).toHaveBeenCalled();
    expect(p.onOpenSettings).toHaveBeenCalledWith("plan");

    const q = props();
    current = saved({ current: "try" });
    render(OnboardingWizard, q);
    await waitFor(() => expect(screen.getAllByRole("heading", { level: 2 }).some((h) => h.textContent === "Try it")).toBe(true));
    await fireEvent.click(screen.getByRole("button", { name: "Ask in Chat" }));
    expect(q.onRun).toHaveBeenCalledWith("try-chat");
  });

  it("opens the web for steps that live there (host request)", async () => {
    current = saved({ current: "host" });
    render(OnboardingWizard, props());
    await waitFor(() => expect(heading().textContent).toBe("Host for the network"));
    await fireEvent.click(screen.getByRole("button", { name: "Request to host" }));
    expect(shell.open).toHaveBeenCalledWith("https://edgecoder.io/host");
  });

  it("Add your other machines: a server in four numbered steps, the commands, and the full guide on the docs site; passes axe", async () => {
    current = saved({ current: "machines", goal: "both" });
    render(OnboardingWizard, props());
    await waitFor(() => expect(heading().textContent).toBe("Add your other machines"));
    const steps = document.querySelectorAll("ol.wz-howto > li");
    expect(steps).toHaveLength(4);
    expect(steps[0].textContent).toContain("Settings → Connect your tools → API keys");
    expect(steps[1].textContent).toMatch(/Terminal.*PowerShell/);
    expect(screen.getByLabelText("SSH command").textContent).toBe("ssh ubuntu@your-server-ip");
    expect(screen.getByLabelText("Installer command").textContent).toBe("curl -fsSLo install.sh https://edgecoder.io/install.sh && sudo EDGECODER_API_KEY=YOUR_INSTALL_KEY bash install.sh --pull-models");
    expect(screen.getByLabelText("vLLM command").textContent).toBe("sudo edgecoder-install apply --vllm-profile auto");
    await fireEvent.click(screen.getByRole("button", { name: "Create an install key" }));
    expect(shell.open).toHaveBeenCalledWith("https://edgecoder.io/portal/settings#tools");
    await fireEvent.click(screen.getByRole("button", { name: "Run EdgeCoder on a cloud GPU or Linux server" }));
    expect(shell.open).toHaveBeenCalledWith("https://codyrs82.github.io/Edgecoder/guide/cloud-gpu-server");
    const results = await axe.run(document.body, { rules: { "color-contrast": { enabled: false }, region: { enabled: false } } });
    expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(", ")}`)).toEqual([]);
  });

  it("finishing marks it complete", async () => {
    current = saved({ current: "done" });
    const p = props();
    render(OnboardingWizard, p);
    await waitFor(() => expect(heading().textContent).toBe("You're set"));
    await fireEvent.click(screen.getByRole("button", { name: "Finish" }));
    await waitFor(() => expect(p.onClose).toHaveBeenCalled());
    expect(api.saveOnboarding).toHaveBeenCalledWith(expect.objectContaining({ completed: true }));
  });

  it("opens on the step a route names", async () => {
    current = saved({ current: "fund" });
    render(OnboardingWizard, props({ initialStep: "tools" }));
    await waitFor(() => expect(heading().textContent).toBe("Connect your tools"));
    expect(screen.getByText(/localhost:4304\/v1/)).toBeTruthy();
  });

  it("is keyboard reachable and passes axe", async () => {
    current = saved({ current: "models", goal: "both" });
    const { container } = render(OnboardingWizard, props());
    await waitFor(() => expect(heading().textContent).toBe("Choose models and where they run"));
    expect(screen.getByRole("radio", { name: /Auto.*Recommended/ })).toBeTruthy();
    expect((screen.getByRole("radio", { name: /^Auto/ }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByRole("navigation", { name: "Getting started steps" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Choose models and where they run/ }).getAttribute("aria-current")).toBe("step");
    const results = await axe.run(document.body, { rules: { "color-contrast": { enabled: false }, region: { enabled: false } } });
    expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(", ")}`)).toEqual([]);
    expect(container).toBeTruthy();
  });

  describe("layout", () => {
    const stepButton = (name: RegExp) => screen.getByRole("button", { name });

    it("reserves the macOS title bar: a drag strip above the side title and above the step column", async () => {
      render(OnboardingWizard, props());
      await waitFor(() => expect(heading().textContent).toBe("Welcome to EdgeCoder"));
      const strips = document.querySelectorAll(".wz-titlebar[data-tauri-drag-region]");
      expect(strips).toHaveLength(2);
      // The side strip comes before the "Getting started" title, out of the accessibility tree.
      const side = screen.getByTestId("wz-titlebar");
      expect(side.nextElementSibling?.textContent).toBe("Getting started");
      expect(side.getAttribute("aria-hidden")).toBe("true");
      // The step's heading, checklist and Back / Next row share one centred column.
      const col = screen.getByTestId("wz-col");
      expect(col.contains(heading())).toBe(true);
      expect(col.contains(screen.getByRole("button", { name: "Next" }))).toBe(true);
      expect(col.contains(screen.getByRole("status"))).toBe(true);
    });

    it("hides the checklist when its only item repeats the step's own choice", async () => {
      render(OnboardingWizard, props());
      await waitFor(() => expect(heading().textContent).toBe("Welcome to EdgeCoder"));
      expect(screen.queryByRole("list", { name: "Checklist" })).toBeNull();
      expect(document.querySelector("[data-item='goal']")).toBeNull();
      expect(screen.queryByText("Choose what you want to do")).toBeNull();
    });

    it("hides the routing row on Models but keeps real checklists elsewhere", async () => {
      current = saved({ current: "models", goal: "both" });
      render(OnboardingWizard, props());
      await waitFor(() => expect(heading().textContent).toBe("Choose models and where they run"));
      expect(document.querySelector("[data-item='routing']")).toBeNull();
      expect(screen.queryByRole("list", { name: "Checklist" })).toBeNull();
    });

    it("fund: what 1,000 cSats buys, the four steps, reservations from cSats, and no direct-wallet button at launch", async () => {
      current = saved({ current: "fund", goal: "both" });
      render(OnboardingWizard, props());
      await waitFor(() => expect(heading().textContent).toBe("Fund your account"));
      await waitFor(() => expect(screen.getByTestId("wz-buys").textContent).toMatch(/^1,000 cSats ≈ 3\d\d calls on a 30B coder model/));
      const steps = screen.getByTestId("wz-fund-steps");
      expect(steps.querySelectorAll("li")).toHaveLength(4);
      expect(steps.textContent).toContain("No bitcoin yet?");
      expect(document.body.textContent).toContain("Reserving a machine comes out of the same balance.");
      expect(screen.getByRole("button", { name: "Reserve a machine" })).toBeTruthy();
      await waitFor(() => expect(api.getPaymentPaths).toHaveBeenCalled());
      expect(screen.queryByRole("button", { name: /pay hosts directly/ })).toBeNull();
      expect(document.body.textContent).not.toMatch(/pay the host directly/);
      // Network not reported (or mainnet): no test-network note.
      expect(screen.queryByTestId("wz-test-network")).toBeNull();
    });

    it("fund: the direct-wallet button returns when the coordinator turns direct reservations on; signet shows the faucet note", async () => {
      api.getPaymentPaths.mockResolvedValueOnce({ prepaid: true, directReservations: true, nwc: false });
      api.getWalletOverview.mockResolvedValueOnce({ btcUsd: 176600, network: "signet" });
      current = saved({ current: "fund", goal: "both" });
      const p = props();
      render(OnboardingWizard, p);
      await waitFor(() => expect(screen.getByRole("button", { name: "Connect a wallet to pay hosts directly for reservations" })).toBeTruthy());
      expect(screen.getByTestId("wz-test-network").textContent).toContain("Test network: use free test sats from faucet.mutinynet.com");
      await fireEvent.click(screen.getByRole("button", { name: "Reserve a machine" }));
      expect(p.onOpenSettings).toHaveBeenCalledWith("compute");
    });

    it("keeps checklists that read real state", async () => {
      current = saved({ current: "fund", goal: "both" });
      render(OnboardingWizard, props());
      await waitFor(() => expect(heading().textContent).toBe("Fund your account"));
      expect(screen.getByRole("list", { name: "Checklist" })).toBeTruthy();
      expect(document.querySelector("[data-item='funded']")).toBeTruthy();
    });

    it("step list: filled check for steps moved past, a quieter check for steps already complete but not reached", async () => {
      // Welcome and How moved past; Set up this computer is complete from state (a machine and a model).
      current = saved({ goal: "both", current: "machines", done: ["welcome", "how"] });
      render(OnboardingWizard, props());
      await waitFor(() => expect(heading().textContent).toBe("Add your other machines"));
      await waitFor(() => expect(stepButton(/^Set up this computer/).textContent).toContain("done"));
      const welcome = stepButton(/^Welcome to EdgeCoder/);
      expect(welcome.classList.contains("done")).toBe(true);
      expect(welcome.classList.contains("ready")).toBe(false);
      const thisMachine = stepButton(/^Set up this computer/);
      expect(thisMachine.classList.contains("ready")).toBe(true);
      expect(thisMachine.classList.contains("done")).toBe(false);
      // The current step is marked (and isn't complete: one machine of two).
      const cur = stepButton(/^Add your other machines/);
      expect(cur.getAttribute("aria-current")).toBe("step");
      expect(cur.classList.contains("done") || cur.classList.contains("ready")).toBe(false);
      // A step not reached and not complete is plain.
      const fund = stepButton(/^Fund your account/);
      expect(fund.className).not.toMatch(/\b(done|ready)\b/);
      // Both complete looks say "done" to a screen reader.
      expect(thisMachine.textContent).toContain(", done");
    });

    it("the current step reads as done once its choice is made", async () => {
      render(OnboardingWizard, props());
      await waitFor(() => expect(heading().textContent).toBe("Welcome to EdgeCoder"));
      await fireEvent.click(screen.getByLabelText(/Both/));
      await waitFor(() => expect(stepButton(/^Welcome to EdgeCoder/).classList.contains("done")).toBe(true));
    });

    it("step labels sit beside a top-aligned badge (two-line labels keep the number on the first line)", async () => {
      render(OnboardingWizard, props());
      await waitFor(() => expect(heading().textContent).toBe("Welcome to EdgeCoder"));
      const btn = stepButton(/^Choose models and where they run/);
      const [badge, label] = Array.from(btn.children) as HTMLElement[];
      expect(badge.classList.contains("wz-num")).toBe(true);
      expect(label.classList.contains("wz-step-label")).toBe(true);
      expect(label.textContent).toBe("Choose models and where they run");
      // Component CSS isn't loaded in jsdom (an old jsdom only passed a computed-style check through its own
      // button default), so check the stylesheet itself: the base .wz-step rule top-aligns the badge.
      expect(wizardSource).toMatch(/^\s*\.wz-step \{[^}]*align-items: flex-start;/m);
    });
  });

  it("Settings → Getting started shows progress and reopens the guide", async () => {
    current = saved({ goal: "both", done: ["welcome", "how"], dismissed: true });
    const onOpenGuide = vi.fn();
    render(GettingStarted, { onOpenGuide });
    await waitFor(() => expect(screen.getByText(/of 10 steps done/)).toBeTruthy());
    expect(screen.getByText("Closed. Open it to carry on where you left off.")).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "Open the guide" }));
    expect(onOpenGuide).toHaveBeenCalled();
  });
});
