// Where a reply ran, as one neutral note (the portal's run-routing.ts ranNote): "Ran on Desktop" or
// "Ran in the cloud", never a machine's name. Shown under each reply in Code sessions and bits.

export type RanWhere = "desktop" | "cloud";

export function ranNote(where: RanWhere): string {
  return where === "cloud" ? "Ran in the cloud" : "Ran on Desktop";
}

/** A Code session's reply: the cloud when the whole session runs there or its turn says so (`ranIn: "cloud"`). */
export function codeReplyWhere(msg: object | null | undefined, cloudSession = false): RanWhere {
  const m = msg as { syncExtra?: Record<string, unknown> | null; ranIn?: unknown } | null | undefined;
  return cloudSession || m?.ranIn === "cloud" || m?.syncExtra?.ranIn === "cloud" ? "cloud" : "desktop";
}

/** A bit's reply: a cloud bit (agentId "cloud"), or a desktop bit's turn the cloud ran while it was away (id "cloud-…"). */
export function bitReplyWhere(msg: object | null | undefined, agentId?: string | null): RanWhere {
  const m = msg as { id?: unknown; ranIn?: unknown } | null | undefined;
  if (agentId === "cloud") return "cloud";
  return m?.ranIn === "cloud" || (typeof m?.id === "string" && m.id.startsWith("cloud-")) ? "cloud" : "desktop";
}
