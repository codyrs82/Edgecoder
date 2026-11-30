// A reply that failed because the chat's (or session's) chosen model can't run here: no key for a
// frontier model on this computer, or no machine on the network serves that model right now. The
// reply shows "<model> isn't available: <why>" with one-tap fixes (Use Auto, Add key) instead of
// failing every message the same way.

import { writable } from "svelte/store";
import { frontierName, isFrontierChoice, parseChoice, shortModel } from "./compute-choice";

export interface ModelUnavailable {
  /** The model as the card names it ("qwen3-coder:30b", "Claude Opus 5.5", "Your anthropic model"). */
  model: string;
  /** Why, in a few words ("no anthropic key for your account on this computer"). */
  why: string;
  /** A frontier (own-key) model: Add key is offered too. */
  frontier: boolean;
}

const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);
const trimEnd = (s: string) => s.trim().replace(/[.\s]+$/, "");

/**
 * The failure, when it is the chosen model being unavailable. `model` is the chat's choice (a
 * compute-choice id or a session's model id) for naming a frontier model the error doesn't name.
 */
export function modelUnavailable(error: string | undefined, model?: string): ModelUnavailable | null {
  const e = (error ?? "").trim();
  if (!e) return null;
  const key = /^No (?:usable )?([a-z0-9-]+) key for your account on this computer/i.exec(e);
  if (key) {
    const named = model && isFrontierChoice(model) ? frontierName(model) : `Your ${key[1]} model`;
    return { model: named, why: `no ${key[1]} key for your account on this computer`, frontier: true };
  }
  const net = /^No machine on the network has (.+?) right now/i.exec(e);
  if (net) return { model: net[1], why: "no machine on the network has it right now", frontier: false };
  const chosen = /^The chosen model \((.+?)\) isn't available right now/i.exec(e);
  if (chosen && chosen[1] !== "none") return { model: chosen[1], why: "it isn't available right now", frontier: false };
  const mine = /^None of your own machines has (.+?) \(or none is online\)/i.exec(e);
  if (mine) return { model: mine[1], why: "none of your own machines has it online", frontier: false };
  return null;
}

/** "qwen3-coder:30b isn't available: no machine on the network has it right now". */
export function unavailableLine(u: ModelUnavailable): string {
  return `${u.model} isn't available: ${lower(trimEnd(u.why))}`;
}

/** A short label for a chosen model id ("network/qwen3-coder:30b@gpu" -> "qwen3-coder:30b"). */
export function modelLabel(id: string | undefined): string | undefined {
  if (!id || id === "auto") return undefined;
  if (isFrontierChoice(id)) return frontierName(id);
  const c = parseChoice(id);
  return c.model ? shortModel(c.model) : undefined;
}

/** Asks the app to open Settings at a section (App listens): Add key opens the frontier keys. */
export const openSettingsRequest = writable<{ section: string; n: number } | null>(null);
let seq = 0;
export function requestSettings(section: string): void {
  openSettingsRequest.set({ section, n: ++seq });
}
/** Settings' section with the frontier keys (Settings → General → Frontier models). */
export const FRONTIER_KEYS_SECTION = "general";
