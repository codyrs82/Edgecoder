// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import type { FastifyReply, FastifyRequest } from "fastify";
import { ZodError } from "zod";
import { isProduction } from "./env-guard.js";

/*
 * The error answer shared by the coordinator, the control plane and the portal (Low hardening).
 * - A ZodError from a route's `schema.parse(...)` is the caller's mistake: 400 invalid_request with
 *   field paths and rule codes, never the submitted value (was 500 with the validation detail).
 * - A 5xx in production answers { error: "internal_error", requestId } and logs the error with that
 *   id (was the raw message).
 * - Anything else (4xx Fastify raised: bad JSON, body too large; 5xx outside production) goes on to
 *   Fastify's default handler, unchanged.
 * Errors that are not Error instances are left to the caller (the portal sends rate-limit bodies).
 */

export function validationErrorBody(error: ZodError): { error: "invalid_request"; issues: Array<{ path: string; code: string }> } {
  return { error: "invalid_request", issues: error.issues.map((issue) => ({ path: issue.path.join("."), code: issue.code })) };
}

function statusOf(error: { statusCode?: unknown; status?: unknown }): number {
  const s = typeof error.statusCode === "number" ? error.statusCode : typeof error.status === "number" ? error.status : 500;
  return Number.isInteger(s) && s >= 400 && s <= 599 ? s : 500;
}

/** Sends the answer for `error`. */
export function sendSafeError(error: Error, req: FastifyRequest, reply: FastifyReply, opts: { production?: boolean } = {}): FastifyReply {
  // An error raised after the answer went out has nobody to answer: send nothing. A second send
  // (a handler that sent without `return reply`) is a warning; anything else (a stream that broke
  // mid-answer, an onSend hook that threw) is still a real failure and stays an error.
  if (reply.sent || reply.raw.headersSent) {
    const code = (error as { code?: unknown }).code;
    if (code === "ERR_HTTP_HEADERS_SENT" || code === "FST_ERR_REP_ALREADY_SENT") req.log.warn({ err: error, requestId: req.id }, "error_after_reply_sent");
    else req.log.error({ err: error, requestId: req.id }, "request_failed_after_reply_sent");
    return reply;
  }
  if (error instanceof ZodError) return reply.code(400).send(validationErrorBody(error));
  const status = statusOf(error as { statusCode?: unknown; status?: unknown });
  const production = opts.production ?? isProduction();
  if (status >= 500) {
    req.log.error({ err: error, requestId: req.id }, "request_failed");
    if (production) return reply.code(status).send({ error: "internal_error", requestId: req.id });
  }
  // Everything else as Fastify's default handler answers it (an Error sent from a root error
  // handler goes on to it): 4xx with their status and message, 5xx outside production.
  return reply.send(error);
}

/** Security headers every coordinator and control-plane answer carries (HTTPS only behind the edge). */
export const API_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "x-content-type-options": "nosniff"
};
