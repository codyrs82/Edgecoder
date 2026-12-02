// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Community models on the coordinator (site-docs/guide/community-models.md). A community model is one a host
 * added that EdgeCoder hasn't reviewed (src/common/model-curation.ts; every model in this
 * coordinator's cloud catalog is curated too).
 *
 * - /inference/models marks each row `curated: true | false`, so every app tags the same rows.
 * - /inference/submit and /submit refuse a named community model (403 community_model_not_allowed)
 *   for an account that hasn't turned on "Allow community models" (read from the portal). Your own
 *   machines (target "mine") are exempt: they run what you installed.
 * - Auto (best fit) never picks a community model, for anyone: an account that wants one names it.
 * COMMUNITY_MODELS_ENFORCE=false (coordinator-config.ts) lifts the last two.
 */

import { request } from "undici";
import { isCuratedModel, COMMUNITY_MODEL_NOT_ALLOWED, COMMUNITY_MODEL_PROMPT } from "../../common/model-curation.js";
import { cloudModelSpec } from "../../cloud-host/catalog.js";
import { CommunityOptInCache } from "../community-optin.js";
import type { AgentView } from "./best-fit.js";
import { app } from "./app.js";
import { CC, PORTAL_OUTBOUND_TOKEN, PORTAL_SERVICE_URL, identity, portalOutboundSigning } from "./context.js";
import { portalOutboundHeaders } from "./portal-credentials.js";

/** Curated on this coordinator: an official family under its official name, or a cloud catalog model. */
export function isCuratedNetworkModel(model: string | null | undefined): boolean {
  return !!cloudModelSpec(model) || isCuratedModel(model);
}

/** Read one account's setting from the portal (service token). No portal configured: not allowed. */
async function fetchOptIn(accountId: string): Promise<boolean> {
  if (!PORTAL_SERVICE_URL) return false;
  const url = `${PORTAL_SERVICE_URL.replace(/\/+$/, "")}/internal/community-models/${encodeURIComponent(accountId)}`;
  const { "content-type": _ct, ...headers } = portalOutboundHeaders(identity.peerId, "", PORTAL_OUTBOUND_TOKEN, portalOutboundSigning("GET", url));
  const res = await request(url, { method: "GET", headers, headersTimeout: 5_000, bodyTimeout: 5_000 });
  const json = (await res.body.json().catch(() => null)) as { allowCommunityModels?: unknown } | null;
  if (res.statusCode !== 200) {
    app.log.warn({ accountId, status: res.statusCode }, "community_optin_lookup_failed");
    return false;
  }
  return json?.allowCommunityModels === true;
}

export const communityOptIns = new CommunityOptInCache((accountId) =>
  fetchOptIn(accountId).catch((err) => {
    app.log.warn({ err: String(err), accountId }, "community_optin_lookup_failed");
    return false;
  })
);

export type CommunityGate = { ok: true } | { ok: false; status: 403; body: { error: string; model: string; message: string } };

/**
 * May `accountId` run `model` with this placement? A curated model always may; a community model
 * needs the account's opt-in, except on the account's own machines (target "mine").
 */
export async function communityModelGate(accountId: string, model: string, placement: { target?: "network" | "mine" } = {}): Promise<CommunityGate> {
  if (!CC.COMMUNITY_MODELS_ENFORCE) return { ok: true };
  if (isCuratedNetworkModel(model)) return { ok: true };
  if (placement.target === "mine") return { ok: true };
  if (await communityOptIns.allows(accountId)) return { ok: true };
  return {
    ok: false,
    status: 403,
    body: {
      error: COMMUNITY_MODEL_NOT_ALLOWED,
      model,
      message: `${COMMUNITY_MODEL_PROMPT} Turn on "Allow community models" in Settings to use it.`,
    },
  };
}

/** Agents as Auto (best fit) may use them: community models taken out (an agent left with none is dropped). */
export function withoutCommunityModels(agents: AgentView[]): AgentView[] {
  if (!CC.COMMUNITY_MODELS_ENFORCE) return agents;
  const out: AgentView[] = [];
  for (const a of agents) {
    const models = a.models.filter(isCuratedNetworkModel);
    if (!models.length) continue;
    out.push(models.length === a.models.length ? a : { ...a, models, activeModel: a.activeModel && !isCuratedNetworkModel(a.activeModel) ? null : a.activeModel });
  }
  return out;
}
