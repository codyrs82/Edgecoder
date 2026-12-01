// Settings › Account › Sync check (read-only): the account's bits, chats and Code sessions as the
// portal lists them (the web's lists: GET /portal/api/bots, /portal/api/conversations/index,
// /portal/api/code/machines) against what this app lists, by id. The same check is on the iPhone
// (ios Settings/SyncCheck.swift).

import { accountBits, type AccountBitsResponse } from "./account-bits";
import { accountSessions, otherMachines } from "./account-code";
import { cloudSessionsFrom } from "./cloud-sessions";

export interface Item {
  id: string;
  name: string;
}
export interface Lists {
  bits: Item[];
  chats: Item[];
  sessions: Item[];
}
export type Kind = keyof Lists;
export interface KindDiff {
  kind: Kind;
  /** On the account (the web lists it), not listed here. */
  onlyOnAccount: Item[];
  /** Listed here, not on the account. */
  onlyHere: Item[];
  count: number;
}
export interface SyncCheckResult {
  inSync: boolean;
  diffs: KindDiff[];
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

function unique(items: Item[]): Item[] {
  const seen = new Map<string, Item>();
  for (const i of items) if (i.id && !seen.has(i.id)) seen.set(i.id, i);
  return [...seen.values()];
}

export interface MachinesAnswer {
  machines?: Array<{ agentId?: unknown; projects?: unknown; sessions?: Array<{ sessionId?: unknown; title?: unknown }> }>;
}
export interface ChatIndex {
  conversations?: Array<{ conversationId?: unknown; title?: unknown; source?: unknown }>;
}

/** The account's lists as the portal (and so the web) gives them. Chats: the Chat side's (not Code view chats). */
export function portalLists(bots: AccountBitsResponse | null, chats: ChatIndex | null, code: MachinesAnswer | null): Lists {
  return {
    bits: unique([...(bots?.bots ?? []), ...(bots?.desktopBits ?? [])].map((b) => ({ id: str(b.id), name: str((b as { name?: unknown }).name) }))),
    chats: unique((chats?.conversations ?? []).filter((c) => c.source !== "editor").map((c) => ({ id: str(c.conversationId), name: str(c.title) }))),
    sessions: unique((code?.machines ?? []).flatMap((m) => (m.sessions ?? []).map((s) => ({ id: str(s.sessionId), name: str(s.title) })))),
  };
}

/**
 * What this app lists, by its own list logic: its bits plus the account's others (the sidebar's
 * Bits), its chats with messages that are this account's (ConversationSidebar), and its own shown
 * sessions plus the account's other machines' and cloud sessions (the Code sidebar).
 */
export function appLists(input: {
  localBits: Array<{ id: string; name: string }>;
  account: AccountBitsResponse | null;
  deviceId: string;
  chats: Array<{ id: string; title: string; messages: unknown[]; source?: string }>;
  otherAccountChats: ReadonlySet<string>;
  localSessions: Array<{ id: string; title: string }>;
  allLocalSessionIds: ReadonlySet<string>;
  code: MachinesAnswer | null;
  thisAgentId: string | null;
}): Lists {
  const { cloud, remote } = input.account ? accountBits(input.account, new Set(input.localBits.map((b) => b.id)), input.deviceId) : { cloud: [], remote: [] };
  const code = input.code as Parameters<typeof otherMachines>[0];
  const others = accountSessions(otherMachines(code, input.thisAgentId, { deviceId: input.deviceId, localSessionIds: input.allLocalSessionIds }));
  return {
    bits: unique([...input.localBits, ...cloud.map((b) => ({ id: b.id, name: b.name })), ...remote.map((b) => ({ id: b.id, name: b.name }))]),
    chats: unique(input.chats.filter((c) => (c.source ?? "chat") === "chat" && c.messages.length > 0 && !input.otherAccountChats.has(c.id)).map((c) => ({ id: c.id, name: c.title }))),
    sessions: unique([
      ...input.localSessions.map((s) => ({ id: s.id, name: s.title })),
      ...others.map((r) => ({ id: r.session.sessionId, name: r.session.title })),
      ...cloudSessionsFrom(code as Parameters<typeof cloudSessionsFrom>[0]).map((s) => ({ id: s.sessionId, name: s.title })),
    ]),
  };
}

export function compareLists(account: Lists, here: Lists): SyncCheckResult {
  const diffs = (["bits", "chats", "sessions"] as Kind[]).map((kind): KindDiff => {
    const a = unique(account[kind]);
    const h = unique(here[kind]);
    const aIds = new Set(a.map((i) => i.id));
    const hIds = new Set(h.map((i) => i.id));
    return { kind, onlyOnAccount: a.filter((i) => !hIds.has(i.id)), onlyHere: h.filter((i) => !aIds.has(i.id)), count: a.length };
  });
  return { inSync: diffs.every((d) => d.onlyOnAccount.length === 0 && d.onlyHere.length === 0), diffs };
}

const NOUN: Record<Kind, [string, string]> = { bits: ["bit", "bits"], chats: ["chat", "chats"], sessions: ["session", "sessions"] };
const n = (count: number, kind: Kind) => `${count} ${NOUN[kind][count === 1 ? 0 : 1]}`;
const names = (items: Item[]) => {
  const shown = items.slice(0, 5).map((i) => i.name || i.id.slice(0, 8));
  return `${shown.join(", ")}${items.length > 5 ? `, and ${items.length - 5} more` : ""}`;
};

/** "In sync: 4 bits, 12 chats, 3 sessions", or one line per difference. */
export function syncCheckLines(r: SyncCheckResult): string[] {
  if (r.inSync) return [`In sync: ${r.diffs.map((d) => n(d.count, d.kind)).join(", ")}`];
  const out: string[] = [];
  for (const d of r.diffs) {
    if (d.onlyOnAccount.length) out.push(`${n(d.onlyOnAccount.length, d.kind)} on your account ${d.onlyOnAccount.length === 1 ? "isn't" : "aren't"} shown here: ${names(d.onlyOnAccount)}`);
    if (d.onlyHere.length) out.push(`${n(d.onlyHere.length, d.kind)} here ${d.onlyHere.length === 1 ? "isn't" : "aren't"} on your account: ${names(d.onlyHere)}`);
  }
  return out;
}
