import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startLateSseKeepalive } from "../../src/common/sse.js";

function fakeRaw() {
  const raw = {
    headersSent: false,
    writableEnded: false,
    status: 0,
    chunks: [] as string[],
    writeHead(status: number) {
      raw.headersSent = true;
      raw.status = status;
    },
    write(chunk: string) {
      raw.chunks.push(chunk);
    }
  };
  return raw;
}

describe("startLateSseKeepalive", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("leaves the status open at first, then sends the head and a comment well inside 100 s", () => {
    const raw = fakeRaw();
    const k = startLateSseKeepalive(raw);
    vi.advanceTimersByTime(19_999);
    expect(raw.headersSent).toBe(false);
    vi.advanceTimersByTime(1);
    expect(raw.status).toBe(200);
    expect(raw.chunks).toEqual([": keepalive\n\n"]);
    vi.advanceTimersByTime(75_000);
    expect(raw.chunks).toHaveLength(6); // one every 15 s: never 100 s of silence
    k.stop();
    vi.advanceTimersByTime(60_000);
    expect(raw.chunks).toHaveLength(6);
  });

  it("a quick answer stops it before anything is written", () => {
    const raw = fakeRaw();
    const k = startLateSseKeepalive(raw, { afterMs: 50, everyMs: 10 });
    k.stop();
    vi.advanceTimersByTime(1_000);
    expect(raw.headersSent).toBe(false);
    k.ensureHead();
    k.ensureHead();
    expect(raw.status).toBe(200);
    expect(raw.chunks).toEqual([]);
  });

  it("does not write to an ended response", () => {
    const raw = fakeRaw();
    startLateSseKeepalive(raw, { afterMs: 10, everyMs: 10 });
    raw.writableEnded = true;
    vi.advanceTimersByTime(100);
    expect(raw.chunks).toEqual([]);
  });
});
