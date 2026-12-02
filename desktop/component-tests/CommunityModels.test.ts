import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/svelte";
import { get } from "svelte/store";

const api = vi.hoisted(() => ({
  getOllamaTags: vi.fn(),
  computeOverview: vi.fn(),
  listReservations: vi.fn(),
  getFrontierStatus: vi.fn(),
  getCommunityModelsSetting: vi.fn(),
  putCommunityModelsSetting: vi.fn(),
}));
vi.mock("../src/lib/api", () => api);

import ComputePicker from "../src/components/ComputePicker.svelte";
import CommunityModelsSettings from "../src/components/CommunityModelsSettings.svelte";
import { allowCommunityModels, isCommunityRow } from "../src/lib/community-models";

const COMMUNITY = "eriktonon/qwen3-coder-uncensored:latest";

async function openPicker() {
  const onSelect = vi.fn();
  render(ComputePicker, { selected: undefined, onSelect });
  await fireEvent.click(screen.getByRole("button", { name: /Auto/ }));
  await screen.findByRole("combobox", { name: "Search models" });
  return { onSelect };
}

describe("community models in the desktop picker", () => {
  beforeEach(() => {
    allowCommunityModels.set(false);
    api.getOllamaTags.mockResolvedValue({ models: [] });
    api.listReservations.mockResolvedValue({ reservations: [] });
    api.getFrontierStatus.mockResolvedValue({ models: [] });
    api.computeOverview.mockResolvedValue({
      connected: true,
      models: [
        { model: "qwen3-coder:30b", agents: 2, classes: ["gpu"], curated: true },
        { model: COMMUNITY, agents: 1, classes: ["gpu"], curated: false },
      ],
    });
    api.getCommunityModelsSetting.mockResolvedValue({ allowCommunityModels: false, updatedAtMs: null });
    api.putCommunityModelsSetting.mockResolvedValue({ allowCommunityModels: true, updatedAtMs: 1 });
  });

  it("lists community models with a Community tag; curated ones without", async () => {
    await openPicker();
    await screen.findByRole("option", { name: `${COMMUNITY}, Any` });
    expect(screen.getAllByText("Community")).toHaveLength(1);
    expect(screen.getByRole("option", { name: "qwen3-coder:30b, Any" })).toBeTruthy();
  });

  it("a curated model is picked at once", async () => {
    const { onSelect } = await openPicker();
    await fireEvent.click(await screen.findByRole("option", { name: "qwen3-coder:30b, Any" }));
    expect(onSelect).toHaveBeenCalledWith("network/qwen3-coder:30b");
    expect(api.putCommunityModelsSetting).not.toHaveBeenCalled();
  });

  it("with the setting off, a community model asks first; Cancel keeps the current choice", async () => {
    const { onSelect } = await openPicker();
    await fireEvent.click(await screen.findByRole("option", { name: `${COMMUNITY}, Any` }));
    const ask = await screen.findByRole("alertdialog");
    expect(ask.textContent).toMatch(/added by a host and isn't reviewed by EdgeCoder/);
    await fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onSelect).not.toHaveBeenCalled();
    expect(api.putCommunityModelsSetting).not.toHaveBeenCalled();
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("Allow community models turns the setting on, then selects the model", async () => {
    const { onSelect } = await openPicker();
    await fireEvent.click(await screen.findByRole("option", { name: `${COMMUNITY}, Any` }));
    await fireEvent.click(await screen.findByRole("button", { name: "Allow community models" }));
    await waitFor(() => expect(onSelect).toHaveBeenCalledWith(`network/${COMMUNITY}`));
    expect(api.putCommunityModelsSetting).toHaveBeenCalledWith(true);
    expect(get(allowCommunityModels)).toBe(true);
  });

  it("with the setting on, no prompt", async () => {
    api.getCommunityModelsSetting.mockResolvedValue({ allowCommunityModels: true, updatedAtMs: 1 });
    const { onSelect } = await openPicker();
    await waitFor(() => expect(get(allowCommunityModels)).toBe(true));
    await fireEvent.click(await screen.findByRole("option", { name: `${COMMUNITY}, Any` }));
    expect(onSelect).toHaveBeenCalledWith(`network/${COMMUNITY}`);
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("an older coordinator without the flag: judged by the name", () => {
    expect(isCommunityRow({ model: COMMUNITY })).toBe(true);
    expect(isCommunityRow({ model: "qwen3-coder:30b" })).toBe(false);
    expect(isCommunityRow({ model: "something-new", cloudRank: 3 })).toBe(false);
    expect(isCommunityRow({ model: "qwen3-coder:30b", curated: false })).toBe(true);
  });
});

describe("Settings: Allow community models", () => {
  beforeEach(() => {
    allowCommunityModels.set(false);
    api.getCommunityModelsSetting.mockResolvedValue({ allowCommunityModels: false, updatedAtMs: null });
    api.putCommunityModelsSetting.mockImplementation(async (on: boolean) => ({ allowCommunityModels: on, updatedAtMs: 2 }));
  });

  it("off by default; the switch saves to the account", async () => {
    render(CommunityModelsSettings);
    const sw = await screen.findByRole("switch", { name: "Allow community models" });
    await waitFor(() => expect(api.getCommunityModelsSetting).toHaveBeenCalled());
    expect(sw.getAttribute("aria-checked")).toBe("false");
    await fireEvent.click(sw);
    await waitFor(() => expect(sw.getAttribute("aria-checked")).toBe("true"));
    expect(api.putCommunityModelsSetting).toHaveBeenCalledWith(true);
  });
});
