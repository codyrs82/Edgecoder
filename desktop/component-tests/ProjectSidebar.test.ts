import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, fireEvent, cleanup, within, waitFor } from "@testing-library/svelte";
import type { Conversation } from "../src/lib/types";

const store = vi.hoisted(() => ({ chats: [] as Conversation[] }));
vi.mock("../src/lib/chat-store", () => ({
  listConversationsBySource: vi.fn(async () => store.chats),
  deleteConversation: vi.fn(async () => undefined),
  renameConversation: vi.fn(async () => undefined),
  saveConversation: vi.fn(async () => undefined),
}));
const fsState = vi.hoisted(() => ({ missing: new Set<string>() }));
vi.mock("../src/lib/api", () => ({
  computeOverview: vi.fn(async () => ({})),
  portalWebUrl: (p = "") => p,
  ideProjectsExist: vi.fn(async (roots: string[]) => Object.fromEntries(roots.map((r) => [r, !fsState.missing.has(r)]))),
  ideRerootSessions: vi.fn(async () => []),
  sessionRename: vi.fn(async () => ({})),
  sessionDelete: vi.fn(async () => ({ ok: true })),
}));
import { sessionDelete, sessionRename } from "../src/lib/api";
import { missingProjects } from "../src/lib/missing-projects";

import ProjectSidebar from "../src/components/ProjectSidebar.svelte";

const NOW = Date.now();
const chat = (id: string, title: string, minsAgo: number, projectRoot?: string): Conversation =>
  ({ id, title, messages: [], createdAt: NOW, updatedAt: NOW - minsAgo * 60_000, source: "editor", ...(projectRoot ? { projectRoot } : {}) });

const props = (over = {}) => ({
  currentProject: "/Users/me/EdgeCoder/website",
  activeChatId: "c1",
  onOpenProject: vi.fn(), onSelectChat: vi.fn(), onNewChat: vi.fn(), onNewProject: vi.fn(), onOpenFolder: vi.fn(), onClone: vi.fn(),
  ...over,
});

beforeEach(() => {
  fsState.missing = new Set();
  missingProjects.set(new Set());
  localStorage.clear();
  localStorage.setItem("edgecoder-recent-projects", JSON.stringify([{ root: "/Users/me/EdgeCoder/api", openedAt: NOW - 86_400_000 }]));
  store.chats = [
    chat("c1", "Add a contact form", 1, "/Users/me/EdgeCoder/website"),
    chat("c2", "Fix the header", 180, "/Users/me/EdgeCoder/website"),
    chat("c3", "Rate limiting", 2000, "/Users/me/EdgeCoder/api"),
    chat("c4", "Lets build a website.", 5),
  ];
});
afterEach(() => cleanup());

describe("ProjectSidebar", () => {
  it("lists projects with their chats nested, the open one expanded", async () => {
    render(ProjectSidebar, props());
    const projects = await screen.findByRole("list", { name: "Projects" });
    const website = await within(projects).findByRole("list", { name: "Chats in website" });
    expect(within(website).getAllByRole("button", { name: /^(Add a contact form|Fix the header)/ }).map((b) => b.textContent?.trim().split(/\s+/)[0])).toEqual(["Add", "Fix"]);
    expect(within(website).getByRole("button", { name: /^Add a contact form/ }).getAttribute("aria-current")).toBe("true");
    // The other project is collapsed until expanded.
    expect(screen.queryByRole("list", { name: "Chats in api" })).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "Expand api" }));
    expect(await screen.findByRole("list", { name: "Chats in api" })).toBeTruthy();
    // A chat from before chats had projects.
    expect(within(screen.getByRole("list", { name: "Chats without a project" })).getByText("Lets build a website.")).toBeTruthy();
  });

  it("opens projects and chats, and starts a chat in a project", async () => {
    const p = props();
    render(ProjectSidebar, p);
    await fireEvent.click(await screen.findByRole("button", { name: "api" }));
    expect(p.onOpenProject).toHaveBeenCalledWith("/Users/me/EdgeCoder/api");
    await fireEvent.click(await screen.findByRole("button", { name: /^Fix the header/ }));
    expect(p.onSelectChat).toHaveBeenCalledWith(expect.objectContaining({ id: "c2", projectRoot: "/Users/me/EdgeCoder/website" }));
    await fireEvent.click(screen.getByRole("button", { name: "New chat in api" }));
    expect(p.onNewChat).toHaveBeenCalledWith("/Users/me/EdgeCoder/api");
  });

  it("has New session and Search on top, as on the web and the iPhone; New session's menu has the ways to start", async () => {
    const onNewCloudSession = vi.fn();
    const p = props({ currentProject: "/Users/me/EdgeCoder/api", activeChatId: null, onNewCloudSession });
    render(ProjectSidebar, p);
    const nav = screen.getByRole("navigation", { name: "Code" });
    expect([...nav.querySelectorAll(":scope button")].map((b) => b.textContent?.trim())).toEqual(["New session", "Search"]);
    // No separate rows for the other ways to start, no "Projects" or "Sessions" header.
    for (const name of ["New chat", "New project", "Clone from GitHub", "Open folder"]) expect(screen.queryByRole("button", { name })).toBeNull();
    expect(document.querySelector(".group-label")?.textContent ?? "").not.toMatch(/Projects|Sessions/);
    const pick = async (item: RegExp) => {
      await fireEvent.click(screen.getByRole("button", { name: "New session" }));
      const m = await screen.findByRole("menu", { name: "New session" });
      await fireEvent.click(within(m).getByRole("menuitem", { name: item }));
      expect(screen.queryByRole("menu", { name: "New session" })).toBeNull();
    };
    await pick(/^New session/);
    expect(p.onNewChat).toHaveBeenCalledWith(null);
    await pick(/From a GitHub repository/);
    expect(onNewCloudSession).toHaveBeenCalled();
    await pick(/New project/);
    expect(p.onNewProject).toHaveBeenCalled();
    await pick(/Clone from GitHub/);
    expect(p.onClone).toHaveBeenCalled();
    await pick(/Open folder/);
    expect(p.onOpenFolder).toHaveBeenCalled();
  });

  it("has no note about this Mac or another account", async () => {
    render(ProjectSidebar, props());
    await screen.findByRole("list", { name: "Chats in website" });
    expect(document.querySelector('[data-testid="code-link-note"]')).toBeNull();
    expect(document.body.textContent).not.toMatch(/Link to this account|other account/);
  });

  it("Search keeps the rows whose title or project matches", async () => {
    render(ProjectSidebar, props());
    await screen.findByRole("list", { name: "Chats in website" });
    await fireEvent.click(screen.getByRole("button", { name: "Search" }));
    const box = screen.getByRole("textbox", { name: "Search sessions" });
    await fireEvent.input(box, { target: { value: "rate" } });
    // A chat in a collapsed project shows; the other projects' and loose chats go.
    expect(await screen.findByRole("button", { name: /^Rate limiting/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Fix the header/ })).toBeNull();
    expect(screen.queryByText("Lets build a website.")).toBeNull();
    expect(screen.queryByRole("button", { name: "website" })).toBeNull();
    // A project's name keeps all its rows.
    await fireEvent.input(box, { target: { value: "WEBSITE" } });
    expect(await screen.findByRole("button", { name: /^Fix the header/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Rate limiting/ })).toBeNull();
    await fireEvent.input(box, { target: { value: "zzz" } });
    expect(await screen.findByText(/Nothing matches "zzz"/)).toBeTruthy();
    // Escape closes the search and shows everything again.
    await fireEvent.keyDown(box, { key: "Escape" });
    expect(await screen.findByRole("button", { name: /^Fix the header/ })).toBeTruthy();
    expect(screen.getByText("Lets build a website.")).toBeTruthy();
  });

  it("says what to do when there are no projects", async () => {
    localStorage.clear();
    store.chats = [];
    render(ProjectSidebar, props({ currentProject: null, activeChatId: null }));
    expect(await screen.findByText(/No projects yet/)).toBeTruthy();
  });
  it("lists terminal sessions live under their project (even one the app never opened)", async () => {
    const live = (id: string, title: string, projectRoot: string, isLive: boolean) => ({
      id, title, projectRoot, branch: "main", model: "network/qwen3-coder:30b", origin: "terminal" as const, published: true, updatedAt: NOW - 60_000,
      messages: 2, running: isLive, live: isLive, controller: null, clients: [], pending: 0,
    });
    const onSelectSession = vi.fn();
    render(ProjectSidebar, props({
      liveSessions: [live("s1", "Fix the build", "/Users/me/EdgeCoder/website", true), live("s2", "Terminal only", "/Users/me/EdgeCoder/Edgecoder", false)],
      activeSessionId: "s1",
      onSelectSession,
    }));
    const website = await screen.findByRole("list", { name: "Live sessions in website" });
    const row = within(website).getByRole("button", { name: /^Fix the build/ });
    expect(row.getAttribute("aria-current")).toBe("true");
    expect(within(row).getByLabelText("live")).toBeTruthy();
    // Its folder shows as a project, with the session listed (not live: no badge).
    const other = await screen.findByRole("list", { name: "Live sessions in Edgecoder" });
    expect(within(other).queryByLabelText("live")).toBeNull();
    await fireEvent.click(within(other).getByRole("button", { name: /^Terminal only/ }));
    expect(onSelectSession).toHaveBeenCalledWith(expect.objectContaining({ id: "s2", projectRoot: "/Users/me/EdgeCoder/Edgecoder" }));
  });

  it("says Live only while a turn runs: an attached but idle session shows its age", async () => {
    const sess = { id: "s3", title: "Idle but open", projectRoot: "/Users/me/EdgeCoder/website", branch: "main", model: "auto", origin: "terminal" as const, published: true, updatedAt: NOW - 3 * 3_600_000,
      messages: 4, running: false, live: true, controller: null, clients: [{ clientId: "desk", kind: "desktop" as const }], pending: 0 };
    render(ProjectSidebar, props({ liveSessions: [sess] }));
    const list = await screen.findByRole("list", { name: "Live sessions in website" });
    const row = within(list).getByRole("button", { name: /^Idle but open/ });
    expect(within(row).queryByLabelText("live")).toBeNull();
    expect(within(row).getByText("3h")).toBeTruthy();
  });
});

describe("ProjectSidebar: session row menu", () => {
  const sess = (id: string, title: string) => ({ id, title, projectRoot: "/Users/me/EdgeCoder/website", branch: "main", model: "auto", origin: "terminal" as const, published: true, updatedAt: NOW - 60_000,
    messages: 1, running: false, live: false, controller: null, clients: [], pending: 0 });

  it("renames a session", async () => {
    render(ProjectSidebar, props({ liveSessions: [sess("s4", "add on eline")] }));
    await fireEvent.click(await screen.findByRole("button", { name: "More options for add on eline" }));
    await fireEvent.click(screen.getByRole("menuitem", { name: /Rename/ }));
    const input = screen.getByRole("textbox", { name: "Rename session" }) as HTMLInputElement;
    await fireEvent.input(input, { target: { value: "Add one-line comment" } });
    await fireEvent.blur(input);
    await waitFor(() => expect(sessionRename).toHaveBeenCalledWith("s4", "Add one-line comment"));
    expect(await screen.findByRole("button", { name: /^Add one-line comment/ })).toBeTruthy();
  });

  it("deletes a session after a confirm, and tells the app", async () => {
    const onSessionDeleted = vi.fn();
    render(ProjectSidebar, props({ liveSessions: [sess("s5", "Old session")], onSessionDeleted }));
    await fireEvent.click(await screen.findByRole("button", { name: "More options for Old session" }));
    await fireEvent.click(screen.getByRole("menuitem", { name: /Delete/ }));
    expect(sessionDelete).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole("menuitem", { name: /Confirm delete/ }));
    await waitFor(() => expect(sessionDelete).toHaveBeenCalledWith("s5"));
    expect(onSessionDeleted).toHaveBeenCalledWith("s5");
    await waitFor(() => expect(screen.queryByRole("button", { name: /^Old session/ })).toBeNull());
  });
});

describe("ProjectSidebar: a missing project folder", () => {
  const GONE = "/private/tmp/scratchpad/tentrepo";
  beforeEach(() => {
    fsState.missing = new Set([GONE]);
    store.chats.push(chat("c9", "Tentacle test", 30, GONE));
  });

  it("shows it greyed as Folder missing, never opens it, and offers Locate…, Clone and Remove", async () => {
    localStorage.setItem("edgecoder-project-remotes", JSON.stringify({ [GONE]: "https://github.com/me/tentrepo.git" }));
    const onLocateProject = vi.fn();
    const onRemoveProject = vi.fn();
    const onCloneProject = vi.fn();
    const p = props({ onLocateProject, onRemoveProject, onCloneProject });
    render(ProjectSidebar, p);
    // Checked before anything opens it: the row turns into the missing one.
    await screen.findByText("Folder missing");
    const row = screen.getByRole("button", { name: /^tentrepo/ });
    // Clicking it (twice) opens its menu, not the folder: no failed open, no toast.
    await fireEvent.click(row);
    expect(p.onOpenProject).not.toHaveBeenCalled();
    const menuEl = await screen.findByRole("menu", { name: "Options for tentrepo" });
    await fireEvent.click(within(menuEl).getByRole("menuitem", { name: /Locate/ }));
    expect(onLocateProject).toHaveBeenCalledWith(GONE);
    await fireEvent.click(row);
    await fireEvent.click(within(screen.getByRole("menu", { name: "Options for tentrepo" })).getByRole("menuitem", { name: /Clone from GitHub/ }));
    expect(onCloneProject).toHaveBeenCalledWith(GONE, "https://github.com/me/tentrepo.git");
    await fireEvent.click(row);
    await fireEvent.click(within(screen.getByRole("menu", { name: "Options for tentrepo" })).getByRole("menuitem", { name: /Remove from list/ }));
    expect(onRemoveProject).toHaveBeenCalledWith(GONE);
    expect(p.onOpenProject).not.toHaveBeenCalled();
    // A folder that exists opens as before.
    await fireEvent.click(screen.getByRole("button", { name: "api" }));
    expect(p.onOpenProject).toHaveBeenCalledWith("/Users/me/EdgeCoder/api");
  });

  it("offers no Clone without a known remote, and a running session in it isn't Live", async () => {
    const sess = { id: "s4", title: "Old run", projectRoot: GONE, branch: null, model: "auto", origin: "terminal" as const, published: true, updatedAt: NOW - 120_000,
      messages: 8, running: true, live: true, controller: null, clients: [], pending: 0 };
    render(ProjectSidebar, props({ liveSessions: [sess] }));
    // Checked before anything opens it: the row turns into the missing one.
    await screen.findByText("Folder missing");
    const row = screen.getByRole("button", { name: /^tentrepo/ });
    const list = screen.getByRole("list", { name: "Live sessions in tentrepo" });
    expect(within(list).queryByLabelText("live")).toBeNull();
    await fireEvent.click(row);
    const menuEl = await screen.findByRole("menu", { name: "Options for tentrepo" });
    expect(within(menuEl).queryByRole("menuitem", { name: /Clone/ })).toBeNull();
  });

  it("Remove from list keeps its chats, under Without a project", async () => {
    const { removeProjectFromList } = await import("../src/lib/missing-projects");
    render(ProjectSidebar, props());
    await screen.findByText("Folder missing");
    await removeProjectFromList(GONE);
    await waitFor(() => expect(screen.queryByText("Folder missing")).toBeNull());
    expect(within(screen.getByRole("list", { name: "Chats without a project" })).getByText("Tentacle test")).toBeTruthy();
  });
});

describe("ProjectSidebar: the account's sessions", () => {
  it("lists each session under its project, with no machine names or Cloud; opens one", async () => {
    const onSelectRemoteSession = vi.fn();
    const onSelectCloudSession = vi.fn();
    const cloudSessions = [
      { sessionId: "s1", title: "Fix CI", status: "running" as const, updatedAtMs: 2, pendingApprovals: 0, repo: "acme/Website", branch: null },
      { sessionId: "s2", title: "Docs", status: "idle" as const, updatedAtMs: 1, pendingApprovals: 0, repo: "acme/site", branch: null, runner: { state: "cloud", text: "In the cloud" } },
      { sessionId: "s3", title: "Scratch", status: "idle" as const, updatedAtMs: 0, pendingApprovals: 0, repo: null, branch: null },
    ];
    const studio = {
      agentId: "mac-2", name: "MAW-MB-02", online: false, controls: "on" as const, lastSeenMs: 1,
      sessions: [
        { agentId: "mac-2", sessionId: "r1", title: "Refactor sync", projectName: "Edgecoder", status: "idle" as const, updatedAtMs: 3, pendingApprovals: 0, runner: "Continues in the cloud in 2 min" },
        { agentId: "mac-2", sessionId: "r2", title: "Rate limits", projectName: "API", status: "idle" as const, updatedAtMs: 4, pendingApprovals: 0 },
      ],
    };
    render(ProjectSidebar, props({ cloudSessions, activeCloudSessionId: "s2", onSelectCloudSession, otherMachines: [studio], onSelectRemoteSession }));
    // Under this Mac's project of the same name (case-insensitive): the repo's name, or the project's.
    const website = await screen.findByRole("list", { name: "Sessions in website" });
    expect(within(website).getByText("Fix CI")).toBeTruthy();
    expect(within(website).getByText("Working…")).toBeTruthy();
    expect(within(screen.getByRole("list", { name: "Sessions in api" })).getByText("Rate limits")).toBeTruthy();
    // No project here by that name: a group of its own, headed by the project or repo name.
    const edgecoder = screen.getByRole("list", { name: "Sessions in Edgecoder" });
    expect(within(edgecoder).getByText("Refactor sync")).toBeTruthy();
    expect(within(edgecoder).getByText("Continues in the cloud in 2 min")).toBeTruthy();
    expect(within(screen.getByRole("list", { name: "Sessions in site" })).getByText("Idle")).toBeTruthy();
    // No project at all: under Without a project.
    expect(within(screen.getByRole("list", { name: "Chats without a project" })).getByText("Scratch")).toBeTruthy();
    expect(screen.queryByRole("list", { name: "Sessions" })).toBeNull();
    expect(document.body.textContent).not.toMatch(/MAW-MB-02|\bOn \w|offline/i);
    expect(document.body.textContent).not.toMatch(/\bCloud\b/);
    await fireEvent.click(within(website).getByText("Fix CI"));
    expect(onSelectCloudSession).toHaveBeenCalledWith(cloudSessions[0]);
    await fireEvent.click(within(edgecoder).getByText("Refactor sync"));
    expect(onSelectRemoteSession).toHaveBeenCalledWith(studio, studio.sessions[0]);
    // A group of its own collapses and expands.
    await fireEvent.click(screen.getByRole("button", { name: "Collapse Edgecoder" }));
    expect(screen.queryByRole("list", { name: "Sessions in Edgecoder" })).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "Expand Edgecoder" }));
    expect(screen.getByRole("list", { name: "Sessions in Edgecoder" })).toBeTruthy();
  });
});
