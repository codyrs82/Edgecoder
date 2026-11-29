import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { sleekClientJs } from "../../src/portal/pages/sleek.js";

/*
 * Reading pace while a reply streams (pages/sleek.ts): the view shows the start of a reply, follows
 * the new text only while that start stays on screen, and stops for good once the reader scrolls up;
 * "jump to latest" follows to the end.
 */
function ctx(): vm.Context {
  const c = vm.createContext({ escapeHtml: (s: unknown) => String(s) });
  vm.runInContext(sleekClientJs({ tool: "", chevron: "", copy: "", check: "", down: "" }), c);
  return c;
}
const follow = (c: vm.Context, m: object) => vm.runInContext(`streamFollow(${JSON.stringify(m)})`, c);
const after = (c: vm.Context, m: object) => vm.runInContext(`streamFollowAfterScroll(${JSON.stringify(m)})`, c);

describe("streamFollow: following a streaming reply", () => {
  const base = { clientHeight: 600, pad: 68 };
  it("follows to the bottom while the reply's first line still fits on screen", () => {
    // Reply starts at 1000; the bottom (1500 - 600 = 900) keeps it in view.
    expect(follow(ctx(), { ...base, mode: "start", scrollTop: 800, scrollHeight: 1500, replyTop: 1000 })).toEqual({ mode: "start", scrollTop: 900 });
  });
  it("stops with the reply's start just under the title pill once following would push it off", () => {
    expect(follow(ctx(), { ...base, mode: "start", scrollTop: 900, scrollHeight: 2400, replyTop: 1000 })).toEqual({ mode: "off", scrollTop: 932 });
  });
  it("never moves the view when following is off (the reader scrolled up)", () => {
    expect(follow(ctx(), { ...base, mode: "off", scrollTop: 300, scrollHeight: 5000, replyTop: 1000 })).toEqual({ mode: "off", scrollTop: 300 });
  });
  it("jump to latest pins to the bottom however long the reply grows", () => {
    expect(follow(ctx(), { ...base, mode: "pinned", scrollTop: 100, scrollHeight: 5000, replyTop: 1000 })).toEqual({ mode: "pinned", scrollTop: 4400 });
  });
  it("a short thread (no scrolling) stays at the top", () => {
    expect(follow(ctx(), { ...base, mode: "start", scrollTop: 0, scrollHeight: 400, replyTop: 200 })).toEqual({ mode: "start", scrollTop: 0 });
  });
});

describe("streamFollowAfterScroll: what the reader's own scrolling means", () => {
  const base = { clientHeight: 600, scrollHeight: 2000 };
  it("scrolling up away from the bottom stops following", () => {
    expect(after(ctx(), { ...base, mode: "start", scrollTop: 1000, replyTop: 1300 })).toBe("off");
    expect(after(ctx(), { ...base, mode: "pinned", scrollTop: 1000, replyTop: 1300 })).toBe("off");
  });
  it("back at the bottom: follows again only if the reply's start is in view", () => {
    expect(after(ctx(), { ...base, mode: "off", scrollTop: 1400, replyTop: 1500 })).toBe("start");
    expect(after(ctx(), { ...base, mode: "off", scrollTop: 1400, replyTop: 900 })).toBe("off");
    expect(after(ctx(), { ...base, mode: "off", scrollTop: 1400, replyTop: null })).toBe("off");
  });
  it("pinned stays pinned at the bottom", () => {
    expect(after(ctx(), { ...base, mode: "pinned", scrollTop: 1400, replyTop: 100 })).toBe("pinned");
  });
});
