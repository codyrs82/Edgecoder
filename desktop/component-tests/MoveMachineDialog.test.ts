import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/svelte";

import MoveMachineDialog from "../src/components/MoveMachineDialog.svelte";

describe("MoveMachineDialog", () => {
  it("asks once, naming only the signed-in account (the portal no longer says whose it was), and says credited earnings stay", () => {
    render(MoveMachineDialog, { accountEmail: "new@x.io", onMove: () => {}, onLater: () => {} });
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toMatch(/to new@x\.io\?/);
    expect(dialog.textContent).toMatch(/hosts for another account now\. Earnings already credited stay with that account/);
    expect(dialog.textContent).not.toMatch(/old@x\.io/);
  });

  it("Move it now and Not now call back; busy disables both", async () => {
    const onMove = vi.fn();
    const onLater = vi.fn();
    const r = render(MoveMachineDialog, { accountEmail: "new@x.io", onMove, onLater });
    await fireEvent.click(screen.getByRole("button", { name: "Move it now" }));
    await fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    expect(onMove).toHaveBeenCalledOnce();
    expect(onLater).toHaveBeenCalledOnce();
    r.unmount();
    render(MoveMachineDialog, { accountEmail: "new@x.io", busy: true, onMove, onLater });
    expect((screen.getByRole("button", { name: "Move it now" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Not now" }) as HTMLButtonElement).disabled).toBe(true);
  });
});
