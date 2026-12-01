import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/svelte";
import OssLicenses from "../src/components/OssLicenses.svelte";

afterEach(() => cleanup());

describe("Open-source licenses", () => {
  it("lists the generated packages, filters them and shows a license text", async () => {
    const onClose = vi.fn();
    render(OssLicenses, { props: { onClose } });
    expect(screen.getByRole("heading", { name: "Open-source licenses" })).toBeTruthy();
    // Real data (src/lib/oss-licenses.json): svelte and tauri are always in the desktop app.
    const svelte = await screen.findByText("svelte", { selector: ".oss-name" });
    expect(screen.getByText("tauri", { selector: ".oss-name" })).toBeTruthy();
    const details = svelte.closest("details")!;
    expect(details.querySelector("pre")?.textContent).toMatch(/Permission is hereby granted/);

    await fireEvent.input(screen.getByLabelText("Filter packages"), { target: { value: "xterm" } });
    const names = [...document.querySelectorAll(".oss-name")].map((e) => e.textContent);
    expect(names.length).toBeGreaterThan(0);
    expect(names.every((n) => n?.includes("xterm"))).toBe(true);

    await fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalled();
  });
});
