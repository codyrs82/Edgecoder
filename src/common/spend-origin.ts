// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * What spent the cSats (docs/wallet-activity.md): a short descriptor the buyer's side sends with each
 * billed request (a model call, a code job, a web search, cloud workspace time), stored with that
 * request's usage record on the buyer's own account, so the Wallet's Activity can say "BTIG proposal
 * chat" instead of "Model call".
 *
 * - Only the account that made the request ever sees it: it lives on that account's usage records
 *   (usage_records, record_json) and in its own /account/summary. It is never put on a subtask, a
 *   peer offer, an earnings row or anything a host or another account reads.
 * - The title is the user's own data (a chat's or session's title, a Bit's or API key's name),
 *   80 characters at most. An end-to-end encrypted chat (docs/chat-e2e.md) sends `encrypted: true`
 *   and no title; a title sent with it anyway is dropped here, and the apps show "Encrypted chat".
 * - It is not the prompt cache key (src/common/prompt-cache-key.ts): that key is an opaque HMAC for
 *   routing and says nothing; this says what the spend was for, to its owner only.
 */

import { z } from "zod";

export const SPEND_ORIGIN_KINDS = ["chat", "code", "cloud-code", "bit", "api", "helper"] as const;
export type SpendOriginKind = (typeof SPEND_ORIGIN_KINDS)[number];

export const SPEND_TITLE_MAX = 80;
const ID_RE = /^[A-Za-z0-9_.:@-]{1,100}$/;

export interface SpendOrigin {
  /** chat (desktop, iOS or web), code (a Code session on a machine), cloud-code, bit, api (an API key), helper (a tentacle). */
  kind: SpendOriginKind;
  /** The chat's, session's, Bit's or key's id, so an app can open it. */
  id?: string;
  /** Its title or name when the request was made (≤ 80 characters; never for an encrypted chat). */
  title?: string;
  /** code: the machine it ran on ("Cody's Mac Studio"). */
  machine?: string;
  /** helper: which helper ("Helper 2", its task's short name) is `title`; its session is the parent. */
  parentId?: string;
  parentTitle?: string;
  /** The chat is end-to-end encrypted: no title is stored. */
  encrypted?: boolean;
}

/** One line of the user's own text: control characters out, whitespace collapsed, at most `max` characters. */
export function cleanSpendText(v: unknown, max = SPEND_TITLE_MAX): string | undefined {
  if (typeof v !== "string") return undefined;
  // eslint-disable-next-line no-control-regex
  const s = v.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim();
  if (!s) return undefined;
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

const cleanId = (v: unknown): string | undefined => (typeof v === "string" && ID_RE.test(v) ? v : undefined);

/** A descriptor as a caller sent it, kept only in its known shape (null when there is nothing usable). */
export function cleanSpendOrigin(v: unknown): SpendOrigin | undefined {
  if (!v || typeof v !== "object") return undefined;
  const o = v as Record<string, unknown>;
  if (typeof o.kind !== "string" || !(SPEND_ORIGIN_KINDS as readonly string[]).includes(o.kind)) return undefined;
  const encrypted = o.encrypted === true;
  const out: SpendOrigin = { kind: o.kind as SpendOriginKind };
  const id = cleanId(o.id);
  if (id) out.id = id;
  const title = encrypted ? undefined : cleanSpendText(o.title);
  if (title) out.title = title;
  const machine = cleanSpendText(o.machine, 40);
  if (machine) out.machine = machine;
  const parentId = cleanId(o.parentId);
  if (parentId) out.parentId = parentId;
  const parentTitle = encrypted ? undefined : cleanSpendText(o.parentTitle);
  if (parentTitle) out.parentTitle = parentTitle;
  if (encrypted) out.encrypted = true;
  return out;
}

/** What a request body may carry as `origin` (anything else in it is dropped by cleanSpendOrigin). */
export const spendOriginSchema = z
  .object({
    kind: z.enum(SPEND_ORIGIN_KINDS),
    id: z.string().max(200).optional(),
    title: z.string().max(400).optional(),
    machine: z.string().max(200).optional(),
    parentId: z.string().max(200).optional(),
    parentTitle: z.string().max(400).optional(),
    encrypted: z.boolean().optional(),
  })
  .passthrough()
  .transform((v) => cleanSpendOrigin(v));

/** A helper (tentacle) of a session: the helper's own name and its session as the parent. */
export function helperOrigin(parent: SpendOrigin | undefined, helper: { id?: string; title?: string }): SpendOrigin {
  return cleanSpendOrigin({
    kind: "helper",
    id: helper.id,
    title: helper.title,
    parentId: parent?.id,
    parentTitle: parent?.title,
    ...(parent?.machine ? { machine: parent.machine } : {}),
    ...(parent?.encrypted ? { encrypted: true } : {}),
  })!;
}

/** "BTIG proposal" / "Encrypted chat" / "Chat": what the Activity row's first line names. */
export function spendOriginTitle(o: SpendOrigin | undefined): string | undefined {
  if (!o) return undefined;
  if (o.kind === "helper") return o.title ? o.title : "Helper";
  if (o.encrypted) return "Encrypted chat";
  return o.title ?? KIND_LABEL[o.kind];
}

const KIND_LABEL: Record<SpendOriginKind, string> = { chat: "Chat", code: "Code", "cloud-code": "Code in the cloud", bit: "Bit", api: "API key", helper: "Helper" };

/** "Chat", "Code on Cody's Mac", "Code in the cloud", "Bit", "API key", "Helper of BTIG proposal". */
export function spendOriginKindLabel(o: SpendOrigin | undefined): string | undefined {
  if (!o) return undefined;
  if (o.kind === "code") return o.machine ? `Code on ${o.machine}` : "Code";
  if (o.kind === "helper") return `Helper of ${o.encrypted ? "Encrypted chat" : o.parentTitle ?? "a session"}`;
  return KIND_LABEL[o.kind];
}
