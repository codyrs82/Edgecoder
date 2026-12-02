// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Describe-then-code (docs/attachments.md "Images for models that can't see them"): before a
 * message with images reaches a model that can't see images (network hosts, cloud models, local
 * Ollama, bits, Code sessions), a cloud vision model (catalog.ts DEFAULT_VISION_MODEL, served by
 * the EdgeCoder cloud host, which alone holds the provider key) reads each image and writes a
 * faithful description, and the coding model gets that in place of "you can't see it".
 *
 * - One network call per image, to the vision model by name, with the image as a media part
 *   (media.ts; `sendMedia`). Billed as any network call, in cSats, to the same wallet, under a
 *   per-image ceiling (`maxCSats`, at most DESCRIBE_MAX_CSATS) the caller lowers to what its budget has left.
 * - Never fails the message: no network, no cSats, a budget spent, a host down or a timeout
 *   (DESCRIBE_TIMEOUT_MS) give back today's note with a short reason.
 * - Descriptions are cached by the image's sha256 (DescriptionCache), so a history re-send or the
 *   same screenshot twice is not billed again.
 * - A frontier model that sees images is never described for: it gets the image itself (attachments.ts).
 */

import { createHash } from "node:crypto";
import type { ChatBackend } from "../../inference-api/types.js";

/** Longest wait for one image's description. */
export const DESCRIBE_TIMEOUT_MS = 60_000;
/** The description's output cap (tokens). */
export const DESCRIBE_MAX_TOKENS = 1_500;
/** The most one image's description may cost (cSats); a budget left below it lowers it. */
export const DESCRIBE_MAX_CSATS = 10;
/** Below this many cSats left, an image isn't described (the budget is spent). */
export const DESCRIBE_MIN_CSATS = 0.05;
/** The vision model answers this when no image reached it (an older coordinator dropped it). */
export const NO_IMAGE_SENTINEL = "NO_IMAGE_RECEIVED";
/** The largest image described (the web's and iPhone's limit, code-relay.ts CODE_IMAGE_MAX_BYTES; within media.ts NETWORK_MEDIA_MAX_CHARS). */
export const DESCRIBE_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
/** A description longer than this is cut (characters). */
export const DESCRIPTION_MAX_CHARS = 12_000;

export const DESCRIBE_SYSTEM_PROMPT = [
  "You describe an image for a coding assistant that cannot see it. Your description is all it will know about the image, so be complete and faithful.",
  "- Transcribe ALL visible text verbatim, exactly as written: error messages, stack traces, code, terminal output, log lines, file paths, URLs, UI labels, button text, menu items, numbers. Put code, terminal output and errors in fenced blocks.",
  "- Say what kind of image it is (screenshot of an editor, terminal, browser page, app UI, diagram, photo, design mockup) and which app or site if it is evident.",
  "- Describe the layout: regions, panels, what is where, and what is highlighted, selected, underlined in red, greyed out, or marked with an arrow or circle.",
  "- For a UI: the visual state (colors, alignment problems, overlapping or cut-off elements, empty areas) as a developer fixing it would need to know.",
  "- For a diagram or chart: every box, label, arrow and value.",
  "Do not guess what is not visible, do not give advice, and do not solve the problem. Write plain text and fenced blocks only.",
  `If there is no image in the message, reply exactly ${NO_IMAGE_SENTINEL}.`,
].join("\n");

export interface ImageToDescribe {
  name: string;
  mediaType: string;
  /** base64, without a data: prefix. */
  data: string;
}

export type DescribeOutcome =
  | { ok: true; name: string; text: string; model: string; cSats: number; cached: boolean }
  | { ok: false; name: string; reason: string };

export interface ImageDescriber {
  /** The vision model's network id (shown in the "described by" line). */
  model: string;
  /** Describe one image; `maxCSats` is the most it may cost. Throws on failure. */
  describe(image: ImageToDescribe, opts: { maxCSats: number; signal?: AbortSignal }): Promise<{ text: string; cSats: number }>;
}

/** Descriptions by image sha256 (and model), least recently used dropped past `max`. */
export class DescriptionCache {
  private readonly map = new Map<string, string>();
  constructor(private readonly max = 200) {}
  get(key: string): string | undefined {
    const v = this.map.get(key);
    if (v !== undefined) {
      this.map.delete(key);
      this.map.set(key, v);
    }
    return v;
  }
  set(key: string, text: string): void {
    this.map.delete(key);
    this.map.set(key, text);
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value as string);
  }
  get size(): number {
    return this.map.size;
  }
}

/** The process's cache: the provider serves one account, so a description is never billed twice. */
export const sharedDescriptionCache = new DescriptionCache();

export function imageKey(model: string, data: string): string {
  return `${model}\u0000${createHash("sha256").update(Buffer.from(data, "base64")).digest("hex")}`;
}

/**
 * A describer that calls `model` on the network (a networkBackend made by `backendFor` with the
 * per-call ceiling, `sendMedia` on). The description is the reply's text; its cost the reply's cSats.
 */
export function networkDescriber(model: string, backendFor: (maxCSats: number) => ChatBackend, timeoutMs = DESCRIBE_TIMEOUT_MS): ImageDescriber {
  return {
    model,
    async describe(image, opts) {
      const ac = new AbortController();
      const onAbort = () => ac.abort();
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        ac.abort();
      }, timeoutMs);
      timer.unref?.();
      let text = "";
      let cSats = 0;
      try {
        const backend = backendFor(opts.maxCSats);
        for await (const p of backend(
          {
            messages: [
              { role: "system", content: DESCRIBE_SYSTEM_PROMPT },
              { role: "user", content: `Describe the attached image (${image.name}).`, media: [{ kind: "image", mediaType: image.mediaType, data: image.data }] },
            ],
            maxTokens: DESCRIBE_MAX_TOKENS,
            temperature: 0,
          },
          ac.signal,
        )) {
          if ("delta" in p) text += p.delta;
          else if ("done" in p) cSats = Number.isFinite(p.cSatsSpent) ? (p.cSatsSpent as number) : 0;
          if (ac.signal.aborted) break;
        }
      } catch (err) {
        if (timedOut) throw new Error(`it took over ${Math.round(timeoutMs / 1000)} s`);
        throw err;
      } finally {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
      }
      if (timedOut) throw new Error(`it took over ${Math.round(timeoutMs / 1000)} s`);
      if (opts.signal?.aborted) throw new Error("stopped");
      const t = text.trim();
      if (!t || t.includes(NO_IMAGE_SENTINEL)) throw Object.assign(new Error("the image didn't reach the vision model"), { cSats });
      return { text: t.length > DESCRIPTION_MAX_CHARS ? `${t.slice(0, DESCRIPTION_MAX_CHARS)}\n[Description cut.]` : t, cSats };
    },
  };
}

export interface DescribeOptions {
  describer: ImageDescriber | null | undefined;
  cache?: DescriptionCache;
  /** cSats the caller may still spend (a bit's budget left); null/undefined: no budget of its own. */
  budgetLeft?: () => number | null | undefined;
  signal?: AbortSignal;
  /** "Reading image…" for the UI (once per image that is described, not for a cached one). */
  onStatus?: (message: string) => void;
  /** What each description cost (for the session's / bit's / chat's own usage). */
  onSpend?: (cSats: number, model: string) => void;
}

/** A short reason from an error ("Not enough cSats …" kept, the rest cut to one line). */
function reasonOf(err: unknown): string {
  const msg = String((err as Error)?.message ?? err).split("\n")[0].trim();
  if (/insufficient_credits|Not enough cSats/i.test(msg)) return "not enough cSats";
  if (/No machine on the network has|no_agent_has_model|no_capacity|isn't connected/i.test(msg)) return "the vision model isn't available right now";
  return msg.slice(0, 160) || "it failed";
}

/**
 * Describe each image (in order, one at a time). Never throws: an image that can't be described
 * comes back with the reason. Cached descriptions cost nothing.
 */
export async function describeImages(images: ImageToDescribe[], opts: DescribeOptions): Promise<DescribeOutcome[]> {
  const out: DescribeOutcome[] = [];
  const cache = opts.cache ?? sharedDescriptionCache;
  for (const image of images) {
    const d = opts.describer;
    if (!d) {
      out.push({ ok: false, name: image.name, reason: "no network connection for the vision model" });
      continue;
    }
    const key = imageKey(d.model, image.data);
    const hit = cache.get(key);
    if (hit !== undefined) {
      out.push({ ok: true, name: image.name, text: hit, model: d.model, cSats: 0, cached: true });
      continue;
    }
    if (opts.signal?.aborted) {
      out.push({ ok: false, name: image.name, reason: "stopped" });
      continue;
    }
    const left = opts.budgetLeft?.();
    if (left != null && left < DESCRIBE_MIN_CSATS) {
      out.push({ ok: false, name: image.name, reason: "the budget is spent" });
      continue;
    }
    const maxCSats = left != null ? Math.min(DESCRIBE_MAX_CSATS, left) : DESCRIBE_MAX_CSATS;
    opts.onStatus?.(`Reading image ${image.name}…`);
    try {
      const r = await d.describe(image, { maxCSats, ...(opts.signal ? { signal: opts.signal } : {}) });
      if (r.cSats > 0) opts.onSpend?.(r.cSats, d.model);
      cache.set(key, r.text);
      out.push({ ok: true, name: image.name, text: r.text, model: d.model, cSats: r.cSats, cached: false });
    } catch (err) {
      const spent = Number((err as { cSats?: unknown })?.cSats);
      if (Number.isFinite(spent) && spent > 0) opts.onSpend?.(spent, d.model);
      out.push({ ok: false, name: image.name, reason: reasonOf(err) });
    }
  }
  return out;
}

/** The text the coding model gets for an image: its description, or the "can't see it" note with the reason. */
export function describedImageText(o: DescribeOutcome, where?: string): string {
  const at = where ? ` (saved at ${where})` : "";
  if (o.ok) return `[Image ${o.name}${at}, described by ${o.model} because this model can't see images:]\n${o.text}\n[End of the description of ${o.name}.]`;
  return `[Attached image ${o.name}${at}. This model can't see it, and it couldn't be described (${o.reason}); say so if the request depends on its contents.]`;
}
