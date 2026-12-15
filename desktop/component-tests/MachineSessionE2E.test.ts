import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/svelte";
import { decryptMessage, encryptField, encryptMessage, generateChatKey, decryptField, type ChatKey } from "../src/lib/chat-e2e-crypto";
import type { SyncMessage } from "../src/lib/chat-sync";

// Another Mac's end-to-end encrypted session (session-e2e-sync.ts, docs/chat-e2e.md): its account copy
// opens here with this device's chat key, its Mac away is said in one line, and a message typed
// meanwhile goes sealed (never plaintext) to wait for that Mac.
const api = vi.hoisted(() => ({ machineSessionAccount: vi.fn(), machineCommandResult: vi.fn(), codeStepUpWithCode: vi.fn() }));
vi.mock("../src/lib/api", () => api);
const e2e = vi.hoisted(() => ({ key: null as ChatKey | null }));
vi.mock("../src/lib/chat-e2e-app", () => {
  const keys = (kid: string) => (e2e.key && kid === e2e.key.kid ? e2e.key : undefined);
  return {
    chatE2EAvailable: () => true,
    chatE2E: {
      pushMode: async () => (e2e.key ? { kid: e2e.key.kid } : "locked"),
      sealMessage: async (cid: string, m: SyncMessage) => ({ ...m, content: "", extra: undefined, e2e: await encryptMessage(e2e.key!, cid, { ...m, extra: m.extra ?? null }) }),
      openMessage: async (cid: string, m: SyncMessage) => {
        const r = await decryptMessage(keys, cid, m, m.e2e!);
        return { ...m, content: r.content, ...(r.extra ? { extra: r.extra } : {}) };
      },
      openField: (cid: string, f: "title" | "meta", env: never) => decryptField(keys, cid, f, env),
    },
  };
});

import MachineSessionPanel from "../src/components/MachineSessionPanel.svelte";

const SID = "3f2a9c10-1111-4111-8111-111111111111";
const machine = { agentId: "mac-1", name: "Studio", online: false, controls: "on" as const, lastSeenMs: 1, sessions: [] };
const session = { agentId: "mac-1", sessionId: SID, title: "Session", projectName: "site", status: "idle" as const, updatedAtMs: 1, pendingApprovals: 0 };

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("another Mac's end-to-end encrypted session", () => {
  it("opens its sealed copy, says in one line that turns wait for its computer, and sends a message sealed", async () => {
    e2e.key = await generateChatKey();
    const reply = { messageId: "a-aaaaaaaa-2", role: "assistant" as const, content: "Added the pixel", createdAtMs: 2_000, updatedAtMs: 2_000, extra: { ranIn: "mac", turnId: "t1" } };
    api.machineSessionAccount.mockResolvedValue({
      conversationId: SID,
      session: { id: SID, title: "Session", mode: "ask", running: false, pending: 0, queued: 0, e2e: true, e2eTitle: await encryptField(e2e.key, SID, "title", "Real title") },
      tail: [{ id: reply.messageId, role: "assistant", content: "[End-to-end encrypted: open this chat in the EdgeCoder app on one of your devices]", at: 2_000, e2e: await encryptMessage(e2e.key, SID, reply), e2eRole: "assistant" }],
      pending: [],
      running: null,
    });
    api.machineCommandResult.mockResolvedValue({ queued: true });
    render(MachineSessionPanel, { machine, session });
    expect(await screen.findByText("Added the pixel")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Real title" })).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("End-to-end encrypted: new turns run when its computer is back.");

    const box = screen.getByPlaceholderText("Message the session…");
    await fireEvent.input(box, { target: { value: "deploy it" } });
    await fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(api.machineCommandResult).toHaveBeenCalledWith("mac-1", "message", expect.objectContaining({ sessionId: SID })));
    const args = api.machineCommandResult.mock.calls.find((c) => c[1] === "message")![2];
    expect(args.text).toBeUndefined();
    expect(JSON.stringify(args)).not.toContain("deploy");
    const opened = await decryptMessage((k) => (k === e2e.key!.kid ? e2e.key! : undefined), SID, { messageId: args.e2e.messageId, role: "user" }, args.e2e.envelope);
    expect(opened.content).toBe("deploy it");
  });

  it("says the portal's reason and fix when the cloud can't run it, not the generic line", async () => {
    e2e.key = await generateChatKey();
    api.machineSessionAccount.mockResolvedValue({
      conversationId: SID,
      session: { id: SID, title: "Session", mode: "ask", running: false, pending: 0, queued: 1, e2e: true, e2eCloudBlock: "no_token", e2eAway: "Runs when its computer is back: connect GitHub to continue in the cloud" },
      tail: [],
      pending: [],
      running: null,
      synced: false,
    });
    render(MachineSessionPanel, { machine, session });
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Runs when its computer is back: connect GitHub to continue in the cloud"));
  });
});
