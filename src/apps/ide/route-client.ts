// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Shared pieces of the IDE provider's session routes (session-routes.ts, tentacle-routes.ts,
 * task-routes.ts): the client every write names, and the 400 message for a body that fails its schema.
 */

import { z } from "zod";
import type { ClientRef } from "./sessions.js";

/** The fields every session write names: who sent it (`clientId`, `kind`, optional `label`). */
export const clientFields = {
  clientId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
  // "remote" only makes a client stricter (sessions.ts remoteDecision; "always" ignored on approve).
  kind: z.enum(["terminal", "desktop", "api", "remote"]).default("api"),
  label: z.string().max(80).optional(),
};
export const clientSchema = z.object(clientFields);

export function refOf(b: { clientId: string; kind: ClientRef["kind"]; label?: string }): ClientRef {
  return { clientId: b.clientId, kind: b.kind, ...(b.label ? { label: b.label } : {}) };
}

/** A schema failure as one line: `path: message; path: message`. */
export function zodPathMessage(err: z.ZodError): string {
  return err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
}
