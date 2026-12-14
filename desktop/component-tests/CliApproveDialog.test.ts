import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import CliApproveDialog from "../src/components/CliApproveDialog.svelte";

describe("CliApproveDialog", () => {
  it("shows the terminal's code and approves", async () => {
    const answer = vi.fn(async () => "ok" as const);
    const onDone = vi.fn();
    render(CliApproveDialog, { userCode: "ABCD-EFGH", answer, onDone });
    expect(screen.getByRole("dialog", { name: "Sign in a terminal?" })).toBeTruthy();
    expect(screen.getByTestId("cli-approve-code").textContent).toBe("ABCD-EFGH");
    await fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith("ok", false));
    expect(answer).toHaveBeenCalledWith(false);
  });

  it("denies", async () => {
    const onDone = vi.fn();
    render(CliApproveDialog, { userCode: "ABCD-EFGH", answer: async () => "ok", onDone });
    await fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith("ok", true));
  });

  it("stays open to retry after a network failure", async () => {
    const onDone = vi.fn();
    const answer = vi.fn().mockResolvedValueOnce("error").mockResolvedValueOnce("ok");
    render(CliApproveDialog, { userCode: "ABCD-EFGH", answer, onDone });
    await fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/Try again/));
    expect(onDone).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith("ok", false));
  });
});
