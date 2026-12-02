// A shared session (one published from `edgecoder code`) as the Code view shows it: the transcript
// with each reply's tool calls, the reply streaming now, the messages queued for the next turn and
// who is connected. Sessions are co-edited: every attached client may send, approve and change
// settings; notes say what the other client did ("Approved in the terminal").
// Built from the provider's snapshot, then kept up to date by its events (GET /v1/ide/sessions/:id/events).
import { applyAgentEvent, markApproval, type AgentTurn } from "./agent-events";
import type { IdeStreamEvent, SessionClientRef, SessionEntry, SessionEvent, SessionSnapshotView } from "./api";
import type { ToolEvent } from "./types";

export interface LiveMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  /** Which client sent a user message ("terminal", "desktop"). */
  by?: string;
  toolEvents?: ToolEvent[];
  turnId?: string;
  changedFiles?: string[];
  usage?: { cSats: number; where?: string; calls?: import("./served").CallUsage[]; usd?: number };
  /** A plan written in Plan mode. */
  plan?: boolean;
  /** When it was sent or ended (ms). */
  at?: number;
}

export interface QueuedView {
  id: string;
  text: string;
  /** "the terminal", "the EdgeCoder app". */
  from: string;
}

export interface LiveView {
  id: string;
  title: string;
  projectRoot: string;
  model: string;
  /** Where the session's model runs ("network", "local", "auto", …) while `model` is the bare name; unset once `model` is a full id (a settings change). */
  computeTarget?: string;
  /** ask | auto-edits | auto | plan. */
  mode: string;
  /** The lead's full id when it runs on your own frontier key ("frontier/anthropic/claude-opus-5-5"). */
  frontierModel?: string;
  /** Estimated USD this session spent on your own frontier key. */
  frontierUsd?: number;
  seq: number;
  /** Always null now (co-editing); kept for older providers' snapshots. */
  controller: SessionClientRef | null;
  clients: SessionClientRef[];
  messages: LiveMessage[];
  /** The reply streaming now (null when idle). */
  streaming: AgentTurn | null;
  /** Messages waiting for the next turn, in order. */
  queue: QueuedView[];
  /** The last few things another client did, newest last. */
  notes: string[];
  /** Older messages were summarized to save tokens: the note shows after the last one it covers. */
  summary?: { throughId: string; savedTokens: number } | null;
  /** What "Allow for this session" allowed so far ("npm test commands"), in the order granted. */
  allowances: string[];
  /** The provider can't replay what was missed: fetch the snapshot again. */
  needsResync: boolean;
  deleted: boolean;
}

/**
 * "Live" in the sidebar: a turn is running now. A session isn't live because a client (this app,
 * a terminal left open) is attached, nor when its folder is missing; an idle one shows its age.
 */
export function sessionIsLive(x: { running?: boolean }, folderMissing = false): boolean {
  return !folderMissing && x.running === true;
}

const FROM: Record<string, string> ={ terminal: "the terminal", desktop: "the EdgeCoder app", api: "a script", remote: "your phone" };
/** The short name of a client shown in the session header ("Phone" for the iPhone app). */
export function clientLabel(c: { kind: string; label?: string }): string {
  return c.kind === "remote" ? "Phone" : c.label ?? c.kind;
}
/** "the terminal" for a session event's client (kind and label). */
export function fromWhom(by: unknown, label?: unknown): string {
  if (by === "desktop") return "the EdgeCoder app";
  if (by === "terminal") return "the terminal";
  // The phone (code-remote.ts phoneClient), whatever label its app sends.
  if (by === "remote") return "your phone";
  return typeof label === "string" && label ? label : FROM[String(by)] ?? "another client";
}

function queuedOf(q: { id: string; text: string; by?: string; label?: string }): QueuedView {
  return { id: q.id, text: q.text, from: fromWhom(q.by, q.label) };
}

const note = (v: LiveView, text: string): string[] => [...v.notes, text].slice(-4);

/** Fold a turn's agent events; calls that asked and got a result were approved (approvals are session events, not kept per turn). */
export function foldTurn(events: IdeStreamEvent[]): AgentTurn {
  let turn: AgentTurn = { text: "", toolEvents: [] };
  for (const e of events) turn = applyAgentEvent(turn, e).turn;
  return turn;
}

function settle(events: ToolEvent[]): ToolEvent[] {
  return events.map((e) =>
    e.type === "tool_call" && e.approval_status === "pending" && (e.result !== undefined || e.error !== undefined)
      ? { ...e, approval_status: /rejected/i.test(e.error ?? "") ? "rejected" : "approved" }
      : e,
  );
}

function messageOf(t: SessionEntry): LiveMessage | null {
  if (t.role === "user") return { id: t.id, role: "user", content: t.content, by: t.by, ...(t.at ? { at: t.at } : {}) };
  if (t.role !== "assistant") return null;
  const turn = foldTurn(t.events ?? []);
  return {
    id: t.id,
    role: "assistant",
    content: t.content,
    toolEvents: settle(turn.toolEvents),
    ...(t.turnId && t.changedFiles?.length && !t.undone ? { turnId: t.turnId, changedFiles: t.changedFiles } : {}),
    ...(t.usage ? { usage: t.usage } : {}),
    ...(t.plan ? { plan: true } : {}),
    ...(t.at ? { at: t.at } : {}),
  };
}

/** The newest compaction note in a transcript (where its inline note goes). */
function summaryOf(transcript: SessionEntry[]): LiveView["summary"] {
  for (let i = transcript.length - 1; i >= 0; i--) {
    const c = transcript[i].compaction;
    if (c?.throughId) return { throughId: c.throughId, savedTokens: Number(c.savedTokens) || 0 };
  }
  return null;
}

/** The plan waiting for approval: the last message is a plan, the session is still in Plan mode and idle. */
export function pendingPlan(v: LiveView): LiveMessage | null {
  const last = v.messages.at(-1);
  return v.mode === "plan" && !v.streaming && last?.role === "assistant" && last.plan ? last : null;
}

export function viewFromSnapshot(s: SessionSnapshotView): LiveView {
  let streaming: AgentTurn | null = null;
  if (s.running) {
    streaming = foldTurn(s.running.events);
    const pending = new Map(s.pending.map((p) => [p.id, p]));
    streaming = {
      ...streaming,
      toolEvents: streaming.toolEvents.map((e) => {
        if (e.type !== "tool_call" || e.approval_status !== "pending") return e;
        const p = pending.get(e.id ?? "");
        if (!p) return { ...e, approval_status: "approved" };
        // The pending item says what "Allow for this session" covers (an older event may lack it).
        return p.allowSession && !e.allow_session && !e.web_guard ? { ...e, allow_session: p.allowSession } : e;
      }),
    };
  }
  return {
    id: s.session.id,
    title: s.session.title,
    projectRoot: s.session.projectRoot,
    model: s.session.model,
    computeTarget: s.session.compute.target,
    mode: s.session.mode ?? (s.session.autoApprove === "edits" ? "auto-edits" : "ask"),
    ...(s.session.compute.target === "frontier" ? { frontierModel: `frontier/${s.session.compute.provider ?? ""}/${s.session.model}` } : {}),
    frontierUsd: s.session.frontierUsd ?? 0,
    seq: s.seq,
    controller: null,
    clients: s.clients,
    messages: s.session.transcript.map(messageOf).filter((m): m is LiveMessage => m !== null),
    streaming,
    queue: (s.queue ?? []).map(queuedOf),
    summary: summaryOf(s.session.transcript),
    notes: [],
    allowances: Array.isArray(s.allowances) ? s.allowances.filter((a): a is string => typeof a === "string") : [],
    needsResync: false,
    deleted: false,
  };
}

export function applySessionEvent(v: LiveView, e: SessionEvent): LiveView {
  const next = { ...v, seq: typeof e.seq === "number" ? Math.max(v.seq, e.seq) : v.seq };
  switch (e.type) {
    case "message": {
      const m = messageOf(e.entry as SessionEntry);
      const queue = v.queue.filter((q) => q.id !== (e.entry as SessionEntry).id);
      return m ? { ...next, queue, messages: [...v.messages, m], title: v.messages.length === 0 && v.title === "New session" ? m.content.slice(0, 60) : v.title } : { ...next, queue };
    }
    case "queued": {
      const q = e.entry as { id: string; text: string; by?: string; label?: string };
      return v.queue.some((x) => x.id === q.id) ? next : { ...next, queue: [...v.queue, queuedOf(q)] };
    }
    case "unqueued":
      return { ...next, queue: Array.isArray(e.queue) ? (e.queue as Array<{ id: string; text: string; by?: string; label?: string }>).map(queuedOf) : v.queue.filter((q) => q.id !== e.id) };
    case "stopping":
      return e.by === "desktop" ? next : { ...next, notes: note(v, `Stopped in ${fromWhom(e.by, e.label)}.`) };
    case "agent": {
      const ev = e.event as IdeStreamEvent;
      const base = ev.type === "turn" || !v.streaming ? { text: "", toolEvents: [] } : v.streaming;
      return { ...next, streaming: applyAgentEvent(base, ev).turn };
    }
    case "approval": {
      // Answered elsewhere: say where (the card here closes either way; the first answer won).
      const elsewhere = e.by === "terminal" || e.by === "api";
      const notes = elsewhere ? note(v, `${e.approved ? "Approved" : "Rejected"} in ${fromWhom(e.by, e.label)}.`) : v.notes;
      return v.streaming ? { ...next, notes, streaming: { ...v.streaming, toolEvents: markApproval(v.streaming.toolEvents, String(e.id), Boolean(e.approved)) } } : { ...next, notes };
    }
    case "allowances":
      return Array.isArray(e.allowances) ? { ...next, allowances: (e.allowances as unknown[]).filter((a): a is string => typeof a === "string") } : next;
    case "turn_end": {
      const m = messageOf(e.entry as SessionEntry);
      const usd = (e.entry as SessionEntry | undefined)?.usage?.usd ?? 0;
      return { ...next, streaming: null, messages: m ? [...v.messages, m] : v.messages, ...(usd ? { frontierUsd: Number(((v.frontierUsd ?? 0) + usd).toFixed(6)) } : {}) };
    }
    case "control":
      return next;
    case "presence":
      return { ...next, clients: (e.clients as SessionClientRef[]) ?? [] };
    case "settings": {
      const changed = Array.isArray(e.changed) ? (e.changed as string[]) : [];
      const what = [changed.includes("model") && typeof e.model === "string" ? `model to ${e.model}` : "", (changed.includes("mode") || changed.includes("autoApprove")) && typeof e.mode === "string" ? `mode to ${e.mode}` : ""].filter(Boolean).join(" and ");
      const notes = e.by && e.by !== "desktop" && what ? note(v, `${fromWhom(e.by, e.label).replace(/^the t/, "The t").replace(/^the E/, "The E").replace(/^your p/, "Your p")} changed the ${what}.`) : v.notes;
      return { ...next, notes, ...(typeof e.model === "string" ? { model: e.model, computeTarget: undefined, frontierModel: e.model.startsWith("frontier/") ? e.model : undefined } : {}), ...(typeof e.title === "string" ? { title: e.title } : {}), ...(typeof e.mode === "string" ? { mode: e.mode } : {}) };
    }
    case "undo": {
      const turnId = String(e.turnId);
      return { ...next, messages: v.messages.map((m) => (m.turnId === turnId ? { ...m, turnId: undefined, changedFiles: undefined } : m)) };
    }
    case "note": {
      const c = (e.entry as SessionEntry | undefined)?.compaction;
      return c?.throughId ? { ...next, summary: { throughId: c.throughId, savedTokens: Number(c.savedTokens) || 0 } } : next;
    }
    case "cleared":
      return { ...next, messages: [], summary: null, title: "New session" };
    case "resync":
      return { ...next, needsResync: true };
    case "deleted":
      return { ...next, deleted: true, streaming: null };
    default:
      return next;
  }
}

/** "Terminal and EdgeCoder app connected": who else is on the session, for the header. */
export function presenceText(v: LiveView, me: SessionClientRef): string {
  const others = v.clients.filter((c) => c.clientId !== me.clientId);
  const terminal = others.some((c) => c.kind === "terminal");
  if (terminal) return "Terminal and EdgeCoder app connected";
  if (others.length) return `${others.map(clientLabel).join(", ")} and this app connected`;
  return "Only this app is connected";
}

/** The session's model as a full id ("network/qwen3-coder:30b", "auto", a local tag), for the failure card's fallback. */
export function sessionModelId(v: Pick<LiveView, "model" | "computeTarget" | "frontierModel">): string {
  if (v.frontierModel) return v.frontierModel;
  // Already a full id (a settings change sends one); a bare name may itself have a "/" ("eriktonon/qwen3-coder").
  if (v.model === "auto" || /^(network|mine|reserved|frontier)\//.test(v.model) || !v.computeTarget) return v.model;
  if (v.computeTarget === "network") return `network/${v.model}`;
  if (v.computeTarget === "mine") return `mine/${v.model}`;
  if (v.computeTarget === "auto") return "auto";
  return v.model;
}
