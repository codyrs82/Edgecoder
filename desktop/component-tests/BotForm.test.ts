import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/svelte";

const api = vi.hoisted(() => ({
  createBot: vi.fn(),
  updateBot: vi.fn(),
  getBot: vi.fn(),
  botErrorText: (e: unknown) => (e as Error).message,
  getOllamaTags: vi.fn().mockResolvedValue({ models: [] }),
  computeOverview: vi.fn().mockResolvedValue(null),
  listReservations: vi.fn().mockResolvedValue({ reservations: [] }),
  getFrontierStatus: vi.fn().mockResolvedValue({ models: [] }),
  listCloudRepos: vi.fn().mockResolvedValue([]),
  gitState: vi.fn().mockResolvedValue({ notARepo: true }),
}));
vi.mock("../src/lib/api", () => api);

import BotForm from "../src/components/BotForm.svelte";
import type { Bot } from "../src/lib/bots";
import { BIT_AVATAR_IDS } from "../src/lib/bit-avatars";

const harry = (over: Partial<Bot> = {}): Bot => ({
  id: "bot_h",
  name: "Harry",
  role: "Engineer",
  instructions: "",
  projectRoot: "/Users/me/Agents/Harry",
  enabled: true,
  schedule: "",
  budgetCSatsPerDay: 100,
  allowedTools: [],
  autoApproveEdits: true,
  compute: { policy: "auto" },
  color: "#0090ff",
  createdAtMs: 0,
  updatedAtMs: 0,
  status: "idle",
  spentTodayCSats: 0,
  pending: [],
  queuedMessages: 0,
  ...over,
} as Bot);

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function open(bot: Bot) {
  api.getBot.mockResolvedValue({ bot, memory: "" });
  const onSaved = vi.fn();
  render(BotForm, { bot, onClose: vi.fn(), onSaved });
  return onSaved;
}

describe("BotForm: Network only cards", () => {
  it("shows Network only and the per-class cards with their descriptions", () => {
    open(harry());
    for (const t of ["Network only", "Network GPU only", "Network Apple only", "Network CPU only", "Network Datacenter GPU only", "Local first", "My machines only"]) {
      expect(screen.getByRole("radio", { name: new RegExp(`^${t}`) })).toBeTruthy();
    }
    expect(screen.getByText(/Any GPU on the network, consumer or datacenter, within the daily budget/)).toBeTruthy();
  });

  it("saves Network GPU only as network_only with the class, best fit by default", async () => {
    const onSaved = open(harry());
    api.updateBot.mockImplementation(async (_id: string, patch: Partial<Bot>) => harry(patch));
    await fireEvent.click(screen.getByRole("radio", { name: /^Network GPU only/ }));
    expect(screen.getByText(/Only while the network is unreachable does it use this machine/)).toBeTruthy();
    expect(screen.getByText(/Best fit: the network picks the model/)).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(api.updateBot.mock.calls[0][1].compute).toEqual({ policy: "network_only", computeClass: "gpu" });
  });

  it("opens a saved Network Apple only bot on its card, keeping its model", async () => {
    const onSaved = open(harry({ compute: { policy: "network_only", computeClass: "apple", model: "network/qwen3-coder:30b" } }));
    api.updateBot.mockImplementation(async (_id: string, patch: Partial<Bot>) => harry(patch));
    expect((screen.getByRole("radio", { name: /^Network Apple only/ }) as HTMLInputElement).checked).toBe(true);
    await fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(api.updateBot.mock.calls[0][1].compute).toEqual({ policy: "network_only", computeClass: "apple", model: "network/qwen3-coder:30b" });
  });

  it("shows the server's message when a save is refused", async () => {
    open(harry());
    api.updateBot.mockRejectedValue(new Error("compute.model: Required"));
    await fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect((await screen.findByRole("alert")).textContent).toBe("compute.model: Required");
  });
});

/** The network on the day of the report: one A100 (gpu.dc), two Macs, nine CPU machines, no consumer GPU. */
const network = (over: Record<string, number> = {}) => {
  const n = { cpu: 9, apple: 2, gpu: 0, "gpu.dc": 1, ...over };
  return {
    connected: true,
    classes: Object.fromEntries(Object.entries(n).map(([c, agents]) => [c, { label: c, cSatsPerSecondBaseTier: 1, agents }])),
    models: [
      ...(n["gpu.dc"] || n.apple ? [{ model: "qwen3-coder:30b", agents: n["gpu.dc"] + n.apple, agentsByClass: { "gpu.dc": n["gpu.dc"], apple: n.apple }, classes: [...(n["gpu.dc"] ? ["gpu.dc"] : []), ...(n.apple ? ["apple"] : [])] }] : []),
      ...(n.cpu ? [{ model: "qwen2.5-coder:7b", agents: n.cpu, agentsByClass: { cpu: n.cpu }, classes: ["cpu"] }] : []),
    ],
  };
};
const card = (name: string) => screen.getByRole("radio", { name: new RegExp(`^${name}`) }) as HTMLInputElement;
const cardLabel = (name: string) => card(name).closest("label") as HTMLElement;

describe("BotForm: what the network has now", () => {
  it("each network card says how many machines are online and what they serve", async () => {
    api.computeOverview.mockResolvedValue(network());
    open(harry());
    await waitFor(() => expect(cardLabel("Network CPU only").textContent).toMatch(/9 online · qwen2\.5-coder:7b/));
    expect(cardLabel("Network Apple only").textContent).toMatch(/2 online · qwen3-coder:30b/);
    // GPU is any GPU: the A100 counts.
    expect(cardLabel("Network GPU only").textContent).toMatch(/1 online · qwen3-coder:30b/);
    expect(cardLabel("Network Datacenter GPU only").textContent).toMatch(/1 online/);
    expect(cardLabel("Network only").textContent).toMatch(/12 online/);
    expect(card("Network GPU only").disabled).toBe(false);
    // The other cards have no availability line.
    expect(cardLabel("Local first").textContent).not.toMatch(/online/);
  });

  it("a class with no machines can't be picked, and says why", async () => {
    api.computeOverview.mockResolvedValue(network({ "gpu.dc": 0 }));
    open(harry());
    await waitFor(() => expect(card("Network GPU only").disabled).toBe(true));
    const gpu = cardLabel("Network GPU only");
    expect(gpu.getAttribute("aria-disabled")).toBe("true");
    expect(gpu.getAttribute("title")).toBe("No GPU machines on the network right now");
    expect(gpu.textContent).toMatch(/None online/);
    expect(card("Network Datacenter GPU only").disabled).toBe(true);
    expect(card("Network CPU only").disabled).toBe(false);
  });

  it("a class whose only machines are yours is disabled (Network only never runs on them)", async () => {
    const own = (agentId: string) => ({ agentId, online: true, lastSeenMs: 0, computeClass: "cpu", tier: null, activeModel: null, models: ["qwen2.5-coder:7b"], reservedUntilMs: null });
    // The coordinator counts two CPU machines with qwen2.5-coder:7b, and both are this account's.
    api.computeOverview.mockResolvedValue({ ...network({ cpu: 2 }), account: { accountId: "a", cSats: 50, earnedSats: 0, recent: [], machines: [own("m1"), own("m2")] } });
    open(harry());
    await waitFor(() => expect(card("Network CPU only").disabled).toBe(true));
    expect(cardLabel("Network CPU only").textContent).toMatch(/None online/);
    expect(cardLabel("Network CPU only").getAttribute("title")).toBe("No CPU machines on the network right now");
    // Other people's machines in other classes still count.
    expect(card("Network Apple only").disabled).toBe(false);
    expect(cardLabel("Network only").textContent).toMatch(/3 online/);
  });

  it("a saved choice whose class is empty now stays selected, with a warning, and saves unchanged", async () => {
    api.computeOverview.mockResolvedValue(network({ "gpu.dc": 0 }));
    const onSaved = open(harry({ compute: { policy: "network_only", computeClass: "gpu.dc" } }));
    api.updateBot.mockImplementation(async (_id: string, patch: Partial<Bot>) => harry(patch));
    const warn = await screen.findByTestId("compute-unavailable-warning");
    expect(warn.textContent).toBe("No Datacenter GPU machines online: runs will fail until one is back. Choose another option.");
    expect(card("Network Datacenter GPU only").checked).toBe(true);
    expect(card("Network Datacenter GPU only").disabled).toBe(false);
    await fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(api.updateBot.mock.calls[0][1].compute).toEqual({ policy: "network_only", computeClass: "gpu.dc" });
  });

  it("with a model chosen, availability is machines of that class serving that model", async () => {
    api.computeOverview.mockResolvedValue(network());
    open(harry({ compute: { policy: "network_only", computeClass: "apple", model: "network/qwen3-coder:30b" } }));
    await waitFor(() => expect(cardLabel("Network Apple only").textContent).toMatch(/2 online · qwen3-coder:30b/));
    // No CPU machine has qwen3-coder:30b.
    expect(card("Network CPU only").disabled).toBe(true);
    expect(cardLabel("Network CPU only").getAttribute("title")).toBe("No CPU machines with qwen3-coder:30b on the network right now");
  });

  it("offline or not signed in: nothing is disabled, and each says Availability unknown", async () => {
    api.computeOverview.mockResolvedValue({ connected: false, reason: "not_enrolled" });
    open(harry());
    await waitFor(() => expect(cardLabel("Network GPU only").textContent).toMatch(/Availability unknown/));
    for (const n of ["Network only", "Network GPU only", "Network Apple only", "Network CPU only", "Network Datacenter GPU only"]) expect(card(n).disabled).toBe(false);
    expect(screen.queryByTestId("compute-unavailable-warning")).toBeNull();
    api.computeOverview.mockRejectedValue(new Error("offline"));
    cleanup();
    open(harry());
    await waitFor(() => expect(cardLabel("Network CPU only").textContent).toMatch(/Availability unknown/));
    expect(card("Network CPU only").disabled).toBe(false);
  });
});

describe("BotForm: the project folder", () => {
  it("says the project folder isn't set when there's no repository, and where it is when there is", async () => {
    open(harry({ projectRoot: "/Users/me/Dropbox/Agents/Harry the Engineer" }));
    const line = screen.getByTestId("bot-project-folder");
    expect(line.textContent).toMatch(/^Project folder: not set\./);
    await fireEvent.input(screen.getByLabelText("Repository"), { target: { value: "codyrs82/Edgecoder" } });
    await fireEvent.click(await screen.findByRole("button", { name: "Use codyrs82/Edgecoder" }));
    expect(line.textContent).toBe("Project folder: cloned when you save");
    cleanup();
    open(harry({ repository: "codyrs82/Edgecoder", repoPath: "/Users/me/Projects/Edgecoder" }));
    expect(screen.getByTestId("bot-project-folder").textContent).toBe("Project folder: /Users/me/Projects/Edgecoder");
  });
});

describe("BotForm: Search the web (docs/web-tool.md)", () => {
  it("is on for a new bot", () => {
    render(BotForm, { bot: null, onClose: vi.fn(), onSaved: vi.fn() });
    expect(screen.getByRole("switch", { name: "Search the web" }).getAttribute("aria-checked")).toBe("true");
  });

  it("an existing bot keeps what it was given", () => {
    open(harry({ allowedTools: ["read_file"] as Bot["allowedTools"] }));
    expect(screen.getByRole("switch", { name: "Search the web" }).getAttribute("aria-checked")).toBe("false");
  });
});

describe("BotForm: lead with your frontier key", () => {
  const LEAD = "frontier/anthropic/claude-opus-5-5";

  it("is hidden when your account has no key here", async () => {
    api.getFrontierStatus.mockResolvedValue({ models: [] });
    open(harry());
    await Promise.resolve();
    expect(screen.queryByTestId("bot-frontier")).toBeNull();
  });

  it("turns on with the default caps and sends the lead with the change", async () => {
    api.getFrontierStatus.mockResolvedValue({ models: [LEAD] });
    const onSaved = open(harry());
    api.updateBot.mockImplementation(async (_id: string, patch: Partial<Bot>) => harry(patch));
    const sw = await screen.findByRole("switch", { name: "Lead with your frontier key" });
    expect(screen.getByText(/Lead with Claude Opus 5.5 \(your key\)/)).toBeTruthy();
    await fireEvent.click(sw);
    expect((screen.getByLabelText("Frontier cap per run (USD)") as HTMLInputElement).value).toBe("2");
    expect((screen.getByLabelText("Frontier cap per day (USD)") as HTMLInputElement).value).toBe("5");
    await fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(api.updateBot.mock.calls[0][1]).toMatchObject({ frontierLead: LEAD, frontierRunCapUsd: 2, frontierDailyCapUsd: 5 });
  });

  it("can't be turned on while the bot has GitHub triggers, and says why", async () => {
    api.getFrontierStatus.mockResolvedValue({ models: [LEAD] });
    open(harry({ repository: "o/r", triggers: [{ id: "trg_1", kind: "pr", enabled: false }] }));
    const sw = await screen.findByRole("switch", { name: "Lead with your frontier key" });
    expect((sw as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/Off while it has GitHub triggers/)).toBeTruthy();
  });

  it("turning it off sends null", async () => {
    api.getFrontierStatus.mockResolvedValue({ models: [LEAD] });
    const onSaved = open(harry({ frontierLead: LEAD, ownerAccount: "acct-me" }));
    api.updateBot.mockImplementation(async (_id: string, patch: Partial<Bot>) => harry(patch));
    await fireEvent.click(await screen.findByRole("switch", { name: "Lead with your frontier key" }));
    await fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(api.updateBot.mock.calls[0][1].frontierLead).toBeNull();
  });
});

describe("BotForm: Bits avatars", () => {
  it("a new bit starts on a Bits character, drawn as SVG with its face", () => {
    render(BotForm, { bot: null, onClose: vi.fn(), onSaved: vi.fn() });
    expect(screen.getByRole("heading", { name: "New bit" })).toBeTruthy();
    const picked = screen.getByRole("radiogroup", { name: "Bits avatar" }).querySelector('[aria-checked="true"]');
    expect(picked).toBeTruthy();
    expect(BIT_AVATAR_IDS).toContain(picked!.getAttribute("data-shape"));
    // The preview: the body markup is real SVG (not HTML elements inside an <svg>).
    const preview = document.querySelector(`svg.bot-avatar[data-shape="${picked!.getAttribute("data-shape")}"]`)!;
    const body = preview.querySelector(".body > *")!;
    expect(body.namespaceURI).toBe("http://www.w3.org/2000/svg");
    // Bits characters have their own colours: no colour swatches for them.
    expect(screen.queryByRole("radiogroup", { name: "Color" })).toBeNull();
  });

  it("an existing bit with no avatar keeps its classic shape until another is picked, then saves it", async () => {
    const onSaved = open(harry());
    api.updateBot.mockImplementation(async (_id: string, patch: Partial<Bot>) => harry(patch));
    expect(screen.getByRole("radiogroup", { name: "Classic shape" }).querySelector('[aria-checked="true"]')).toBeTruthy();
    expect(screen.getByRole("radiogroup", { name: "Color" })).toBeTruthy();
    await fireEvent.click(screen.getByRole("radio", { name: "Zap" }));
    await fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(api.updateBot.mock.calls[0][1].avatarShape).toBe("bolt");
  });
});

describe("BotForm: the GitHub repository picker", () => {
  it("lists the repositories the GitHub connection can read, searchable, and saves the one picked", async () => {
    api.listCloudRepos.mockResolvedValue([
      { fullName: "me/new", defaultBranch: "main", private: true, pushedAtMs: 2 },
      { fullName: "me/old", defaultBranch: "main", private: false, pushedAtMs: 1 },
    ]);
    const onSaved = open(harry());
    api.updateBot.mockImplementation(async (_id: string, patch: Partial<Bot>) => harry(patch));
    const list = await screen.findByRole("list", { name: "Your repositories" });
    expect([...list.querySelectorAll("button")].map((b) => b.textContent?.replace("Private", "").trim())).toEqual(["me/new", "me/old"]);
    // No token field anywhere, nothing a password manager would fill.
    expect(document.querySelector('input[type="password"]')).toBeNull();
    expect(screen.queryByLabelText(/token/i)).toBeNull();
    // Triggers wait for a repository.
    expect((screen.getByRole("button", { name: /\+ .*PR/ }) as HTMLButtonElement).disabled).toBe(true);
    await fireEvent.input(screen.getByLabelText("Repository"), { target: { value: "old" } });
    await fireEvent.click(screen.getByRole("button", { name: "me/old" }));
    expect(screen.getByTestId("repo-chosen").textContent).toBe("me/old");
    expect((screen.getByRole("button", { name: /\+ .*PR/ }) as HTMLButtonElement).disabled).toBe(false);
    await fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(api.updateBot.mock.calls[0][1].repository).toBe("me/old");
  });

  it("without a GitHub connection says so, offers Connect GitHub, and still takes a typed repository", async () => {
    api.listCloudRepos.mockRejectedValue(Object.assign(new Error("Connect GitHub"), { status: 409, code: "no_token" }));
    const onConnectGitHub = vi.fn();
    api.getBot.mockResolvedValue({ bot: harry(), memory: "" });
    render(BotForm, { bot: harry(), onClose: vi.fn(), onSaved: vi.fn(), onConnectGitHub });
    await fireEvent.click(await screen.findByRole("button", { name: "Connect GitHub" }));
    expect(onConnectGitHub).toHaveBeenCalled();
    expect(screen.getByText(/GitHub isn't connected/)).toBeTruthy();
    await fireEvent.input(screen.getByLabelText("Repository"), { target: { value: "https://github.com/acme/site.git" } });
    await fireEvent.click(screen.getByRole("button", { name: "Use acme/site" }));
    expect(screen.getByTestId("repo-chosen").textContent).toBe("acme/site");
  });

  it("a new bit from the open project starts on its GitHub origin", async () => {
    api.gitState.mockResolvedValue({ branch: "main", remotes: ["origin"], remoteUrl: "git@github.com:codyrs82/Edgecoder.git" });
    render(BotForm, { bot: null, defaultProject: "/Users/me/Projects/Edgecoder", onClose: vi.fn(), onSaved: vi.fn() });
    expect((await screen.findByTestId("repo-chosen")).textContent).toBe("codyrs82/Edgecoder");
  });
});
