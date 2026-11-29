import { describe, expect, it } from "vitest";
import { followStep, REPLY_START_ROOM, REPLY_TOP_MARGIN } from "../src/lib/follow-bottom";

// Read at your own pace: a streaming reply is followed only while its start (just under the
// reader's message) stays in view; past that the view stops and Jump to latest takes over.
const base = { scrollTop: 0, scrollHeight: 2000, clientHeight: 500 };

describe("followStep", () => {
  it("not following: stays put", () => {
    expect(followStep({ ...base, following: false, anchor: null })).toEqual({ top: null, following: false });
  });

  it("no reply anchored (opening a chat, after Jump to latest): goes to the bottom", () => {
    expect(followStep({ ...base, following: true, anchor: null })).toEqual({ top: 1500, following: true });
  });

  it("follows the live text while the reader's message and the reply's start still show", () => {
    // Message at 1200..1240; the bottom is 1650 - 500 = 1150, which still shows it.
    const step = followStep({ ...base, scrollTop: 1000, scrollHeight: 1650, following: true, anchor: { top: 1200, bottom: 1240 } });
    expect(step).toEqual({ top: 1150, following: true });
  });

  it("stops where the reply's start would leave the top, scrolling down only that far", () => {
    const anchor = { top: 1200, bottom: 1240 };
    const step = followStep({ ...base, scrollTop: 1000, scrollHeight: 2400, following: true, anchor });
    expect(step).toEqual({ top: 1200 - REPLY_TOP_MARGIN, following: false });
  });

  it("never scrolls back up when the reader is already past the limit", () => {
    const step = followStep({ ...base, scrollTop: 1800, scrollHeight: 2400, following: true, anchor: { top: 1200, bottom: 1240 } });
    expect(step).toEqual({ top: null, following: false });
  });

  it("a tall message of the reader's: the reply's start sits a little below the top", () => {
    const anchor = { top: 200, bottom: 1400 };
    const step = followStep({ ...base, scrollTop: 600, scrollHeight: 3000, following: true, anchor });
    expect(step).toEqual({ top: 1400 - REPLY_START_ROOM, following: false });
  });
});
