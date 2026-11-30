import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";

// Settings → End-to-end encryption (docs/chat-e2e.md): off by default; turning it on shows the
// recovery code once; a device waiting for approval shows its code and the recovery option.

const e2e = vi.hoisted(() => {
  const state = { on: false, phase: "off" as string, passkeys: undefined as undefined | Array<{ credentialId: string; keyIds: string[]; createdAtMs: number }> };
  return {
    state,
    chatE2E: {
      load: vi.fn(async () => {}),
      refresh: vi.fn(async () => ({ chatE2E: state.on, currentKeyId: state.on ? "k_current0001" : null, devices: [], passkeys: state.passkeys })),
      get phase() { return state.phase; },
      deviceId: "d_me00000000",
      mySafetyCode: vi.fn(async () => "ABCD-EFGH-JKMN-PQRS"),
      pendingDevices: vi.fn(async () => []),
      enable: vi.fn(async () => { state.on = true; state.phase = "ready"; return { recoveryCode: "1111-2222-3333-4444-5555-6666-7777-8888" }; }),
      disable: vi.fn(), approve: vi.fn(), recover: vi.fn(), rotate: vi.fn(),
    },
  };
});
vi.mock("../src/lib/chat-e2e-app", () => ({ chatE2E: e2e.chatE2E, chatE2EAvailable: () => true }));
vi.mock("../src/lib/chat-cloud-app", () => ({ chatCloud: { signedInAs: "user-1", flush: vi.fn(async () => {}) } }));

import ChatE2ESettings from "../src/components/ChatE2ESettings.svelte";

describe("Settings → End-to-end encryption", () => {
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
