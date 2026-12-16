import { describe, expect, it } from "vitest";
import { capacityFallbackFor, capacityFallbackNote, defaultFallbackModel, desktopChatCapacityFallback, interactiveCapacityFallback, isHostGlitch, isNoCapacityError } from "../../src/common/capacity-fallback.js";
import { BUILTIN_CLOUD_MODELS } from "../../src/cloud-host/catalog.js";
import { noCapacityError } from "../../src/apps/ide/network-inference.js";

const FB = [...BUILTIN_CLOUD_MODELS].sort((a, b) => a.rank - b.rank)[0].id;

describe("capacity fallback: which failures", () => {
  it("the default fallback is the catalog's rank-1 cloud model", () => {
    expect(defaultFallbackModel()).toBe(FB);
  });

  it("no_capacity (raw or worded) and no machine has the model are capacity failures", () => {
    expect(isNoCapacityError(new Error("Network request failed: no_capacity"))).toBe(true);
    expect(isNoCapacityError("Error contacting model: Network request failed: no_capacity")).toBe(true);
    expect(isNoCapacityError(noCapacityError({ reason: "busy" }, "eriktonon/qwen3-coder-uncensored:latest"))).toBe(true);
    expect(isNoCapacityError(new Error("No machine on the network has qwen3-coder:30b right now."))).toBe(true);
  });

  it("money, price and class refusals are not", () => {
    expect(isNoCapacityError(noCapacityError({ reason: "price", neededCSats: 3 }, "m"))).toBe(false);
    expect(isNoCapacityError(noCapacityError({ reason: "none_in_class", computeClass: "gpu" }, "m"))).toBe(false);
    expect(isNoCapacityError(new Error("Not enough cSats for this request"))).toBe(false);
    expect(isNoCapacityError(new Error("boom"))).toBe(false);
  });

  it("a host's tool-call parse failure is a glitch (retried once), an ordinary failure is not", () => {
    expect(isHostGlitch(new Error("The machine running qwen3-coder:30b reported: XML syntax error on line 3: unexpected EOF"))).toBe(true);
    expect(isHostGlitch(new Error("The machine running m reported: error parsing tool call: raw='{'"))).toBe(true);
    expect(isHostGlitch(new Error("The machine running m reported: model ran out of memory"))).toBe(false);
  });
});

describe("capacity fallback: which models", () => {
  it("a named network model falls back to the default cloud model", () => {
    expect(capacityFallbackFor("network/eriktonon/qwen3-coder-uncensored:latest")).toBe(FB);
    expect(capacityFallbackFor("network/qwen3-coder:30b@gpu")).toBe(FB);
    expect(capacityFallbackFor("qwen3-coder:30b", { network: true })).toBe(FB);
  });

  it("never Auto, frontier, own machines, reservations, this computer, or the fallback itself", () => {
    expect(capacityFallbackFor("auto")).toBeUndefined();
    expect(capacityFallbackFor("frontier/anthropic/claude-opus-5-5")).toBeUndefined();
    expect(capacityFallbackFor("frontier/anthropic/claude-opus-5-5", { network: true })).toBeUndefined();
    expect(capacityFallbackFor("mine/qwen3-coder:30b")).toBeUndefined();
    expect(capacityFallbackFor("reserved/r1/qwen3-coder:30b")).toBeUndefined();
    expect(capacityFallbackFor("qwen3.5:9b")).toBeUndefined();
    expect(capacityFallbackFor(`network/${FB}`)).toBeUndefined();
    expect(capacityFallbackFor(`network/${FB}:latest`)).toBeUndefined();
  });

  it("says the substitution in one line", () => {
    expect(capacityFallbackNote("qwen3-coder:30b", FB)).toBe(`qwen3-coder:30b was busy; used ${FB}`);
  });
});

describe("interactiveCapacityFallback", () => {
  it("a named network model gets the fallback, built on first use and once, and stays for the turn", async () => {
    const made: string[] = [];
    const fb = interactiveCapacityFallback("network/qwen3-coder:30b@gpu", "qwen3-coder:30b", (m) => {
      made.push(m);
      return async (x: number) => x + 1;
    });
    expect(fb).toMatchObject({ from: "qwen3-coder:30b", model: FB, stayForTurn: true });
    expect(made).toEqual([]);
    expect(await fb!.chat(1)).toBe(2);
    expect(await fb!.chat(2)).toBe(3);
    expect(made).toEqual([FB]);
  });

  it("none for Auto, frontier, your machines, a reservation, this computer or the fallback itself", () => {
    for (const id of ["auto", "frontier/anthropic/claude-opus-5-5", "mine/qwen3-coder:30b", "reserved/r1/qwen3-coder:30b", "qwen3-coder:30b", `network/${FB}`]) {
      expect(interactiveCapacityFallback(id, "x", () => () => 0)).toBeUndefined();
    }
  });
});

describe("desktopChatCapacityFallback (desktop chat and its Web toggle)", () => {
  it("a named network model (any class) gets the fallback for the turn", async () => {
    const made: string[] = [];
    const r = desktopChatCapacityFallback({ target: "network", computeClass: "gpu" }, "qwen3-coder:30b", (m) => (made.push(m), async () => "ok"));
    expect(r.capacityFallback).toMatchObject({ from: "qwen3-coder:30b", model: FB, stayForTurn: true });
    expect(await r.capacityFallback!.chat()).toBe("ok");
    expect(made).toEqual([FB]);
  });

  it("nothing for Auto, this computer, your machines, a reservation, a frontier key, no compute, or the fallback itself", () => {
    const make = () => () => 0;
    expect(desktopChatCapacityFallback({ target: "auto" }, "auto", make)).toEqual({});
    expect(desktopChatCapacityFallback({ target: "local" }, "qwen3.5:9b", make)).toEqual({});
    expect(desktopChatCapacityFallback({ target: "mine" }, "qwen3-coder:30b", make)).toEqual({});
    expect(desktopChatCapacityFallback({ target: "reserved" }, "qwen3-coder:30b", make)).toEqual({});
    expect(desktopChatCapacityFallback({ target: "network" }, "frontier/anthropic/claude-opus-5-5", make)).toEqual({});
    expect(desktopChatCapacityFallback(undefined, "qwen3-coder:30b", make)).toEqual({});
    expect(desktopChatCapacityFallback({ target: "network" }, FB, make)).toEqual({});
  });
});
