import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/svelte";

const api = vi.hoisted(() => ({
  logout: vi.fn(),
  getMe: vi.fn(),
  updateProfile: vi.fn(),
  getAccountDeletion: vi.fn(),
  sendAccountDeletionCode: vi.fn(),
  requestAccountDeletion: vi.fn(),
  cancelAccountDeletion: vi.fn(),
  portalWebUrl: (p = "") => `https://edgecoder.io${p}`,
}));
vi.mock("../src/lib/api", () => api);
const shell = vi.hoisted(() => ({ open: vi.fn(async () => undefined) }));
vi.mock("@tauri-apps/plugin-shell", () => shell);

import Account from "../src/pages/Account.svelte";

/* Account > Delete account: password or emailed code in the app, a passkey on the web; then a 7-day grace with Cancel. */
const user = { userId: "u1", email: "u1@example.com", displayName: null, emailVerified: true };
const status = (over = {}) => ({ scheduled: null, allowed: true, methods: { password: true, passkey: true, emailCode: true }, ...over });

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("Account: delete account", () => {
  it("needs the checkbox and a password, then shows the date with Cancel", async () => {
    api.getMe.mockResolvedValue(user);
    api.getAccountDeletion.mockResolvedValue(status());
    api.requestAccountDeletion.mockResolvedValue({ ok: true, scheduled: { executeAfterMs: Date.UTC(2026, 11, 7), requestedAtMs: 0, started: false } });
    render(Account, { props: { user, onLogout: () => undefined } });
    await fireEvent.click(await screen.findByRole("button", { name: "Delete account…" }));
    expect(screen.getByText(/Unspent cSats are lost/)).toBeTruthy();
    const go = screen.getByRole("button", { name: "Delete my account" }) as HTMLButtonElement;
    await fireEvent.input(screen.getByLabelText("Password"), { target: { value: "pw" } });
    expect(go.disabled).toBe(true);
    await fireEvent.click(screen.getByRole("checkbox"));
    expect(go.disabled).toBe(false);
    await fireEvent.click(go);
    expect(api.requestAccountDeletion).toHaveBeenCalledWith({ method: "password", password: "pw" });
    expect(await screen.findByText("Deletion scheduled")).toBeTruthy();
    api.cancelAccountDeletion.mockResolvedValue({ ok: true, cancelled: true });
    await fireEvent.click(screen.getByRole("button", { name: "Cancel deletion" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Delete account…" })).toBeTruthy());
  });

  it("emails a code, and sends passkey users to the web", async () => {
    api.getMe.mockResolvedValue(user);
    api.getAccountDeletion.mockResolvedValue(status({ methods: { password: false, passkey: true, emailCode: true } }));
    api.sendAccountDeletionCode.mockResolvedValue({ ok: true });
    render(Account, { props: { user, onLogout: () => undefined } });
    await fireEvent.click(await screen.findByRole("button", { name: "Delete account…" }));
    expect(screen.queryByLabelText("Password")).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "Use a passkey on the web" }));
    expect(shell.open).toHaveBeenCalledWith("https://edgecoder.io/portal/settings?delete=1#profile");
    await fireEvent.click(screen.getByRole("button", { name: "Email me a code" }));
    expect(await screen.findByLabelText("Code from the email")).toBeTruthy();
  });

  it("admins can't start it", async () => {
    api.getMe.mockResolvedValue(user);
    api.getAccountDeletion.mockResolvedValue(status({ allowed: false }));
    render(Account, { props: { user, onLogout: () => undefined } });
    expect(((await screen.findByRole("button", { name: "Delete account…" })) as HTMLButtonElement).disabled).toBe(true);
  });
});
