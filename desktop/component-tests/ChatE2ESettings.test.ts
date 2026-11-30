import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";

// Settings → End-to-end encryption (docs/chat-e2e.md): off by default; turning it on shows the
// recovery code once; a device waiting for approval shows its code and the recovery option.

const e2e = vi.hoisted(() => {
  const state = {
    on: false, phase: "off" as string,
    passkeys: undefined as undefined | Array<{ credentialId: string; keyIds: string[]; createdAtMs: number }>,
    devices: [] as Array<{ deviceId: string; label: string; status: string }>,
  };
  return {
    state,
    chatE2E: {
      load: vi.fn(async () => {}),
      refresh: vi.fn(async () => ({ chatE2E: state.on, currentKeyId: state.on ? "k_current0001" : null, devices: state.devices, passkeys: state.passkeys })),
      get phase() { return state.phase; },
      deviceId: "d_me00000000",
      mySafetyCode: vi.fn(async () => "ABCD-EFGH-JKMN-PQRS"),
      pendingDevices: vi.fn(async () => []),
      enable: vi.fn(async () => { state.on = true; state.phase = "ready"; return { recoveryCode: "1111-2222-3333-4444-5555-6666-7777-8888" }; }),
      disable: vi.fn(), approve: vi.fn(), recover: vi.fn(),
      rotate: vi.fn(async () => ({ recoveryCode: "9999-2222-3333-4444-5555-6666-7777-8888" })),
      removePasskey: vi.fn(async () => {}),
    },
  };
});
vi.mock("../src/lib/chat-e2e-app", () => ({ chatE2E: e2e.chatE2E, chatE2EAvailable: () => true }));
vi.mock("../src/lib/chat-cloud-app", () => ({ chatCloud: { signedInAs: "user-1", flush: vi.fn(async () => {}) } }));

import ChatE2ESettings from "../src/components/ChatE2ESettings.svelte";

const LOST = { deviceId: "d_lost0000001", label: "EdgeCoder iPhone", status: "active" };
const ME = { deviceId: "d_me00000000", label: "EdgeCoder desktop (Mac)", status: "active" };
const PK1 = { credentialId: "AbCdEf" + "Q".repeat(21), keyIds: ["k_current0001"], createdAtMs: Date.UTC(2026, 10, 2, 12) };
const PK2 = { credentialId: "XyZ123" + "R".repeat(21), keyIds: ["k_current0001"], createdAtMs: Date.UTC(2026, 10, 20, 12) };

describe("Settings → End-to-end encryption", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    e2e.state.devices = [];
    e2e.state.passkeys = undefined;
  });

  it("removing a lost device offers its recovery passkeys, none checked; only the picked ones are removed", async () => {
    e2e.state.on = true;
    e2e.state.phase = "ready";
    e2e.state.devices = [ME, LOST];
    e2e.state.passkeys = [PK1, PK2];
    vi.stubGlobal("confirm", vi.fn(() => true));
    render(ChatE2ESettings);
    await fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
    const prompt = await screen.findByTestId("e2e-remove-passkeys");
    expect(prompt.textContent).toContain("Also remove recovery passkeys?");
    expect(prompt.textContent).toContain("Pick any EdgeCoder iPhone could use.");
    const boxes = within(prompt).getAllByRole("checkbox") as HTMLInputElement[];
    expect(boxes.map((b) => b.checked)).toEqual([false, false]);
    expect(within(prompt).getByText(/Passkey AbCdEf · added/)).toBeTruthy();
    expect(within(prompt).getByText(/Passkey XyZ123 · added/)).toBeTruthy();
    expect(prompt.textContent).toContain(new Date(PK1.createdAtMs).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }));
    expect(e2e.chatE2E.rotate).not.toHaveBeenCalled();

    await fireEvent.click(boxes[1]);
    await fireEvent.click(within(prompt).getByRole("button", { name: "Remove device" }));
    await waitFor(() => expect(e2e.chatE2E.rotate).toHaveBeenCalledWith({ revoke: LOST.deviceId }));
    expect(e2e.chatE2E.removePasskey).toHaveBeenCalledTimes(1);
    expect(e2e.chatE2E.removePasskey).toHaveBeenCalledWith(PK2.credentialId);
    expect((await screen.findByTestId("e2e-recovery-code")).textContent).toBe("9999-2222-3333-4444-5555-6666-7777-8888");
    expect(screen.queryByTestId("e2e-remove-passkeys")).toBeNull();
  });

  it("left unchecked, no passkey is removed; Cancel removes nothing at all", async () => {
    e2e.state.on = true;
    e2e.state.phase = "ready";
    e2e.state.devices = [ME, LOST];
    e2e.state.passkeys = [PK1];
    vi.stubGlobal("confirm", vi.fn(() => true));
    render(ChatE2ESettings);
    await fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
    await fireEvent.click(within(await screen.findByTestId("e2e-remove-passkeys")).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByTestId("e2e-remove-passkeys")).toBeNull();
    expect(e2e.chatE2E.rotate).not.toHaveBeenCalled();

    await fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    await fireEvent.click(within(await screen.findByTestId("e2e-remove-passkeys")).getByRole("button", { name: "Remove device" }));
    await waitFor(() => expect(e2e.chatE2E.rotate).toHaveBeenCalledWith({ revoke: LOST.deviceId }));
    expect(e2e.chatE2E.removePasskey).not.toHaveBeenCalled();
  });

  it("without recovery passkeys, removing a device asks nothing more", async () => {
    e2e.state.on = true;
    e2e.state.phase = "ready";
    e2e.state.devices = [ME, LOST];
    e2e.state.passkeys = [];
    vi.stubGlobal("confirm", vi.fn(() => true));
    render(ChatE2ESettings);
    await fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
    await waitFor(() => expect(e2e.chatE2E.rotate).toHaveBeenCalledWith({ revoke: LOST.deviceId }));
    expect(screen.queryByTestId("e2e-remove-passkeys")).toBeNull();
  });

  it("off by default; turning it on shows the recovery code once", async () => {
    e2e.state.on = false;
    e2e.state.phase = "off";
    render(ChatE2ESettings);
    const sw = await screen.findByRole("switch", { name: "Encrypt synced chats end to end" });
    expect(sw.getAttribute("aria-checked")).toBe("false");
    await fireEvent.click(sw);
    expect((await screen.findByTestId("e2e-recovery-code")).textContent).toBe("1111-2222-3333-4444-5555-6666-7777-8888");
    await waitFor(() => expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("true"));
    await fireEvent.click(screen.getByRole("button", { name: "I saved it" }));
    expect(screen.queryByTestId("e2e-recovery-code")).toBeNull();
  });

  it("a device waiting for approval shows its code and the recovery option, not the switch", async () => {
    e2e.state.on = true;
    e2e.state.phase = "needs-approval";
    render(ChatE2ESettings);
    expect((await screen.findByTestId("e2e-my-code")).textContent).toBe("ABCD-EFGH-JKMN-PQRS");
    expect(screen.queryByRole("switch")).toBeNull();
    expect((screen.getByRole("button", { name: "Use recovery code" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("recovery passkeys are shown, not made, here: they're added on the iPhone", async () => {
    e2e.state.on = true;
    e2e.state.phase = "ready";
    e2e.state.passkeys = undefined; // a portal without the field
    const first = render(ChatE2ESettings);
    expect((await screen.findByTestId("e2e-passkeys")).textContent).toContain("Add one in the EdgeCoder iPhone app (iOS 18 or later)");
    first.unmount();
    e2e.state.passkeys = [{ credentialId: "Q".repeat(27), keyIds: ["k_old000000001"], createdAtMs: 1 }];
    render(ChatE2ESettings);
    await waitFor(() => expect(screen.getByTestId("e2e-passkeys").textContent).toContain("1 set up on iPhone. Open the iPhone app to cover your newest key."));
    expect(screen.queryByRole("button", { name: /passkey/i })).toBeNull();
  });
});
