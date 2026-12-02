import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { describeImageNotes, imageNote, saveAttachments, withAttachments, withDescribedAttachments, type AttachmentInput } from "../../src/apps/ide/attachments.js";
import {
  DESCRIBE_MAX_CSATS,
  DescriptionCache,
  NO_IMAGE_SENTINEL,
  describeImages,
  networkDescriber,
  type ImageDescriber,
} from "../../src/apps/ide/describe-images.js";
import { streamNetworkCompletion, type NetworkDeps } from "../../src/apps/ide/network-inference.js";
import { networkBackend } from "../../src/inference-api/backends.js";
import type { ChatRequest } from "../../src/inference-api/types.js";

/*
 * Describe-then-code: images for a model that can't see them are described by the cloud vision
 * model first; a frontier model that sees images gets the image itself; a failure never stops the
 * message; a description is cached by the image's hash; the cost is reported and bounded by the budget.
 */

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]).toString("base64");
const PNG2 = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 9)]).toString("base64");
const image = (name = "shot.png", data = PNG): AttachmentInput => ({ kind: "image", name, mediaType: "image/png", size: 72, data });

/** A describer that answers from a function and records each call. */
function fakeDescriber(answer: (name: string, maxCSats: number) => { text: string; cSats: number } | Error = () => ({ text: "A terminal showing `TypeError: x is undefined`.", cSats: 1.5 })) {
  const calls: Array<{ name: string; maxCSats: number }> = [];
  const d: ImageDescriber = {
    model: "glm-5.3-flash",
    async describe(img, opts) {
      calls.push({ name: img.name, maxCSats: opts.maxCSats });
      const r = answer(img.name, opts.maxCSats);
      if (r instanceof Error) throw r;
      return r;
    },
  };
  return { d, calls };
}

describe("describeImages", () => {
  it("describes each image once: the same image again comes from the cache, at no cost", async () => {
    const { d, calls } = fakeDescriber();
    const cache = new DescriptionCache();
    const spent: number[] = [];
    const first = await describeImages([{ name: "a.png", mediaType: "image/png", data: PNG }], { describer: d, cache, onSpend: (c) => spent.push(c) });
    const again = await describeImages([{ name: "renamed.png", mediaType: "image/png", data: PNG }], { describer: d, cache, onSpend: (c) => spent.push(c) });
    expect(first[0]).toMatchObject({ ok: true, text: expect.stringContaining("TypeError"), model: "glm-5.3-flash", cSats: 1.5, cached: false });
    expect(again[0]).toMatchObject({ ok: true, name: "renamed.png", cSats: 0, cached: true });
    expect(calls).toHaveLength(1);
    expect(spent).toEqual([1.5]);
  });

  it("a failure gives a reason, never throws; the next image is still described", async () => {
    const { d } = fakeDescriber((name) => (name === "bad.png" ? new Error("Not enough cSats for this request") : { text: "ok", cSats: 1 }));
    const out = await describeImages([{ name: "bad.png", mediaType: "image/png", data: PNG }, { name: "good.png", mediaType: "image/png", data: PNG2 }], { describer: d, cache: new DescriptionCache() });
    expect(out[0]).toEqual({ ok: false, name: "bad.png", reason: "not enough cSats" });
    expect(out[1]).toMatchObject({ ok: true, name: "good.png" });
  });

  it("no network: not described, with the reason", async () => {
    const out = await describeImages([{ name: "a.png", mediaType: "image/png", data: PNG }], { describer: null });
    expect(out[0]).toMatchObject({ ok: false, reason: expect.stringMatching(/no network/) });
  });

  it("the budget: each image's ceiling is what's left (at most DESCRIBE_MAX_CSATS); a spent budget describes nothing", async () => {
    const { d, calls } = fakeDescriber();
    await describeImages([{ name: "a.png", mediaType: "image/png", data: PNG }], { describer: d, cache: new DescriptionCache(), budgetLeft: () => 3 });
    await describeImages([{ name: "b.png", mediaType: "image/png", data: PNG2 }], { describer: d, cache: new DescriptionCache(), budgetLeft: () => null });
    expect(calls.map((c) => c.maxCSats)).toEqual([3, DESCRIBE_MAX_CSATS]);
    const spent = await describeImages([{ name: "c.png", mediaType: "image/png", data: PNG }], { describer: d, cache: new DescriptionCache(), budgetLeft: () => 0 });
    expect(spent[0]).toMatchObject({ ok: false, reason: "the budget is spent" });
    expect(calls).toHaveLength(2);
  });
});

describe("the chat (withDescribedAttachments)", () => {
  const msgs = [{ role: "user", content: "Why does this fail?" }];

  it("a model that can't see images gets the description instead of the note, and no media", async () => {
    const { d, calls } = fakeDescriber();
    const status: string[] = [];
    const out = await withDescribedAttachments(msgs, [image()], "network/deepseek-v4.1-flash", { describer: d, cache: new DescriptionCache(), onStatus: (m) => status.push(m) });
    expect(calls).toHaveLength(1);
    expect(out[0].media).toBeUndefined();
    expect(out[0].content).toContain("[Image shot.png, described by glm-5.3-flash because this model can't see images:]");
    expect(out[0].content).toContain("TypeError: x is undefined");
    expect(out[0].content).not.toContain("This model can't see it");
    expect(status).toEqual(["Reading image shot.png…"]);
  });

  it("a local model too (Ollama)", async () => {
    const { d, calls } = fakeDescriber();
    const out = await withDescribedAttachments(msgs, [image()], "qwen3.5:9b", { describer: d, cache: new DescriptionCache() });
    expect(calls).toHaveLength(1);
    expect(out[0].content).toContain("described by glm-5.3-flash");
  });

  it("a frontier model that sees images gets the image itself, as before, and nothing is described", async () => {
    const { d, calls } = fakeDescriber();
    const out = await withDescribedAttachments(msgs, [image()], "frontier/anthropic/claude-sonnet-4-5", { describer: d, cache: new DescriptionCache() });
    expect(calls).toHaveLength(0);
    expect(out).toEqual(withAttachments(msgs, [image()], "frontier/anthropic/claude-sonnet-4-5"));
    expect(out[0].media).toEqual([{ kind: "image", mediaType: "image/png", data: PNG }]);
  });

  it("when describing fails, the message still goes with today's note and the reason", async () => {
    const { d } = fakeDescriber(() => new Error("No machine on the network has glm-5.3-flash right now."));
    const out = await withDescribedAttachments(msgs, [image()], "network/glm-5.3", { describer: d, cache: new DescriptionCache() });
    expect(out[0].content).toContain("Why does this fail?");
    expect(out[0].content).toContain("[Attached image shot.png. This model can't see it, and it couldn't be described (the vision model isn't available right now)");
  });

  it("no images: nothing is described", async () => {
    const { d, calls } = fakeDescriber();
    const text: AttachmentInput = { kind: "text", name: "a.txt", mediaType: "text/plain", size: 2, text: "hi" };
    await withDescribedAttachments(msgs, [text], "network/glm-5.3", { describer: d });
    expect(calls).toHaveLength(0);
  });
});

describe("saved images (sessions and bits)", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "describe-saved-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("the note of a saved image becomes its description; anything outside the attachments folder is never read", async () => {
    const [saved] = saveAttachments(root, [image("my shot.png")]);
    const { d, calls } = fakeDescriber();
    const text = `Fix it\n\n[Attached: my shot.png]\n${imageNote(saved.name, saved.path)}\n\n${imageNote("x.png", "../secret.png")}`;
    const out = await describeImageNotes(root, text, { describer: d, cache: new DescriptionCache() });
    expect(calls).toEqual([{ name: "my shot.png", maxCSats: DESCRIBE_MAX_CSATS }]);
    expect(out).toContain(`[Image my shot.png (saved at ${saved.path}), described by glm-5.3-flash`);
    expect(out).toContain("[Attached image x.png (saved at ../secret.png). This model can't see it, and it couldn't be described (it isn't a saved image)");
  });
});

describe("the describer on the network", () => {
  /** A transport that answers a submit and one stream read, keeping what was submitted. */
  function transport(reply: string, creditsSpent = 0.8) {
    const submitted: Array<Record<string, any>> = [];
    const deps: NetworkDeps = {
      forwarder: "http://unused",
      token: () => "t",
      agentId: "agent-1",
      transport: async (_m, path, body) => {
        if (path === "/inference/submit") {
          submitted.push(body as Record<string, any>);
          return { status: 200, json: { subtaskId: "st-1" } };
        }
        if (path === "/inference/stream") return { status: 200, json: { chunks: [reply], next: 1, done: true, creditsSpent } };
        return { status: 200, json: {} };
      },
    };
    return { deps, submitted };
  }

  it("sends the image to the vision model by name with its ceiling, and returns the reply and its cost", async () => {
    const { deps, submitted } = transport("A login form; the button reads `Sign in`.");
    const d = networkDescriber("glm-5.3-flash", (maxCSats) => networkBackend(deps, { model: "glm-5.3-flash", computeClass: "any", sendMedia: true, routing: { maxCSats } }));
    const r = await d.describe({ name: "a.png", mediaType: "image/png", data: PNG }, { maxCSats: 4 });
    expect(r).toEqual({ text: "A login form; the button reads `Sign in`.", cSats: 0.8 });
    expect(submitted[0].model).toBe("glm-5.3-flash");
    expect(submitted[0].routing).toEqual({ maxCSats: 4 });
    const user = submitted[0].messages.find((m: { role: string }) => m.role === "user");
    expect(user.media).toEqual([{ kind: "image", mediaType: "image/png", data: PNG }]);
    expect(submitted[0].messages[0].media).toBeUndefined();
  });

  it("the vision model saying it got no image (an older coordinator dropped it) is a failure, not a description", async () => {
    const { deps } = transport(NO_IMAGE_SENTINEL);
    const d = networkDescriber("glm-5.3-flash", () => networkBackend(deps, { model: "glm-5.3-flash", sendMedia: true }));
    await expect(d.describe({ name: "a.png", mediaType: "image/png", data: PNG }, { maxCSats: 4 })).rejects.toThrow(/didn't reach the vision model/);
  });

  it("times out (and the caller falls back)", async () => {
    const deps: NetworkDeps = { forwarder: "http://unused", token: () => "t", agentId: "a", transport: (_m, path, _b, signal) => (path === "/inference/submit" ? Promise.resolve({ status: 200, json: { subtaskId: "s" } }) : new Promise((_, rej) => signal?.addEventListener("abort", () => rej(new Error("aborted"))))) };
    const d = networkDescriber("glm-5.3-flash", () => networkBackend(deps, { model: "glm-5.3-flash", sendMedia: true }), 30);
    await expect(d.describe({ name: "a.png", mediaType: "image/png", data: PNG }, { maxCSats: 4 })).rejects.toThrow(/took over/);
  });

  it("any other network call never sends media, even when a message carries some", async () => {
    const { deps, submitted } = transport("ok");
    const req: ChatRequest = { messages: [{ role: "user", content: "hi", media: [{ kind: "image", mediaType: "image/png", data: PNG }] }] };
    for await (const _ of networkBackend(deps, { model: "glm-5.3" })(req)) void _;
    for await (const _ of streamNetworkCompletion(deps, { model: "glm-5.3-flash", computeClass: "any", messages: req.messages })) void _;
    expect(submitted).toHaveLength(2);
    for (const s of submitted) expect(s.messages[0].media).toBeUndefined();
  });
});
