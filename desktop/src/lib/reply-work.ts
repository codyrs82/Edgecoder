// A coding reply laid out like other coding agents: the work (the model's notes between tool calls,
// and the calls) folds into one line ("Worked for 2m 10s · read 9 files, searched 5 times") that
// opens to every step; the final answer stays full size; and what the user has to see (edits,
// failures, approval cards, plans, diffs, cost checks) stays out on its own.

import { collect, type ToolItem, type ToolStep } from "./tool-groups";
import { stepLabel, summarizeSteps } from "./tool-steps";
import type { ToolEvent } from "./types";

export type WorkEntry = { kind: "note"; key: string; text: string } | { kind: "step"; key: string; step: ToolStep };

export interface ReplyWork {
  /** Folded into the work line, in order. */
  entries: WorkEntry[];
  /** Shown on their own, below the work line. */
  shown: ToolItem[];
  /** The final answer: the text after the last tool call. */
  answer: string;
  /** "Read 9 files, searched 5 times" over all the reply's calls ("" with none). */
  counts: string;
  /** The newest step or note, one line (the running reply's live line). */
  latest: string;
}

/** Edits stay visible (their diff opens from the row), like failures and questions. */
const EDIT_TOOLS = new Set(["edit_file", "write_file"]);

function keepOut(s: ToolStep): boolean {
  return s.asking || s.status === "failed" || s.status === "rejected" || EDIT_TOOLS.has(s.call.tool ?? "");
}

/** A running reply's last line that reads like a note before a step ("Let me read a.ts:"). */
function looksLikeNote(text: string): boolean {
  const t = text.trim();
  return t.length > 0 && t.length <= 200 && !t.includes("\n") && /(:|…|\.\.\.)$/.test(t);
}

function oneLine(text: string, max = 120): string {
  const line = text.trim().split("\n").filter((l) => l.trim()).at(-1)?.trim() ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * Split a reply into its work and its answer. Each tool call's `text_at` says how much text came
 * before it; a reply saved without it (older app) keeps all its text as the answer.
 */
export function replyWork(content: string, events: ToolEvent[] | undefined, streaming = false): ReplyWork {
  const entries: WorkEntry[] = [];
  const shown: ToolItem[] = [];
  const steps: ToolStep[] = [];
  let at = 0;
  const note = (end: number, key: string) => {
    const text = content.slice(at, end).trim();
    if (text) entries.push({ kind: "note", key, text });
    at = end;
  };
  for (const s of collect(events ?? [])) {
    const call = "call" in s ? s.call : s.event;
    if (call.type === "tool_call" && typeof call.text_at === "number" && call.text_at >= at && call.text_at <= content.length) note(call.text_at, `note-${s.key}`);
    if (!("call" in s)) {
      shown.push({ kind: "event", key: s.key, event: s.event });
      continue;
    }
    steps.push(s);
    if (keepOut(s)) shown.push({ kind: "step", key: s.key, step: s });
    else entries.push({ kind: "step", key: s.key, step: s });
  }
  let answer = content.slice(at);
  if (streaming && (events?.length ?? 0) > 0 && looksLikeNote(answer)) {
    note(content.length, "note-live");
    answer = "";
  }
  const last = entries.at(-1);
  const latest = !last
    ? ""
    : last.kind === "note"
      ? oneLine(last.text)
      : (() => {
          const { verb, target } = stepLabel(last.step.call.tool ?? "unknown", last.step.call.args ?? {}, last.step.status !== "executing");
          return oneLine(target ? `${verb} ${target}` : verb);
        })();
  return { entries, shown, answer, counts: steps.length ? summarizeSteps(steps.map((s) => s.call)) : "", latest };
}

/** "45s", "2m 10s", "1h 5m". */
export function durationText(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? `${m}m ${s % 60}s` : `${m}m`;
  return m % 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${Math.floor(m / 60)}h`;
}

const lower = (t: string) => t.charAt(0).toLowerCase() + t.slice(1);

/** The work line: "Working… · read 6 files" while running, "Worked for 2m 10s · read 9 files" after. */
export function workLine(w: Pick<ReplyWork, "counts">, streaming: boolean, workedMs?: number): string {
  if (streaming) return w.counts ? `Working… · ${lower(w.counts)}` : "Working…";
  const took = workedMs && workedMs >= 1000 && workedMs < 86_400_000 ? `Worked for ${durationText(workedMs)}` : "";
  if (took) return w.counts ? `${took} · ${lower(w.counts)}` : took;
  return w.counts || "Worked";
}

/**
 * How long a turn took: from the user's message (or the reply before it, when the message waited
 * in the queue for that reply) to this reply. Undefined without times.
 */
export function turnMs<T extends { role: string; at?: number; timestamp?: number }>(list: T[], i: number): number | undefined {
  const when = (m: T | undefined) => m?.at ?? m?.timestamp ?? 0;
  const end = when(list[i]);
  if (!end) return undefined;
  let start = 0;
  for (let j = i - 1; j >= 0; j--) {
    start = Math.max(start, when(list[j]));
    // The message before the user's too: a reply that ended after it was sent (it waited in the queue).
    if (list[j].role === "user") {
      start = Math.max(start, when(list[j - 1]));
      break;
    }
  }
  return start && end > start ? end - start : undefined;
}
