// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import { request } from "undici";
import { moduleLogger } from "../common/logger.js";

const logger = moduleLogger("dns-manager");

// Coordinator DNS names (coord-*): the portal names them and deletes a record when its node is
// unenrolled. It no longer creates or updates records (heartbeat sync was unhooked in #630).

// ── Config ──────────────────────────────────────────────────────
const GODADDY_API_KEY = process.env.GODADDY_API_KEY ?? "";
const GODADDY_API_SECRET = process.env.GODADDY_API_SECRET ?? "";
const DNS_BASE_DOMAIN = process.env.DNS_BASE_DOMAIN ?? "edgecoder.io";
const DNS_COORDINATOR_PREFIX = process.env.DNS_COORDINATOR_PREFIX ?? "coord";
const GODADDY_API_BASE = process.env.GODADDY_API_BASE ?? "https://api.godaddy.com";

// ── DNS hostname helpers ────────────────────────────────────────

export function sanitizeNodeIdForDns(nodeId: string): string {
  const sanitized = nodeId
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63)
    .replace(/-+$/, "");
  return sanitized || "node";
}

/**
 * Other node IDs whose DNS label is the same as `nodeId`'s ("My_Coord" and "my-coord" both map to
 * my-coord). Such a node must not get, update or delete that record.
 */
export function dnsLabelConflicts(nodeId: string, nodeIds: Iterable<string>): string[] {
  const label = sanitizeNodeIdForDns(nodeId);
  const out: string[] = [];
  for (const other of nodeIds) {
    if (other !== nodeId && sanitizeNodeIdForDns(other) === label) out.push(other);
  }
  return out;
}

export function getCoordinatorHostname(nodeId: string): string {
  const label = sanitizeNodeIdForDns(nodeId);
  return `${label}.${DNS_COORDINATOR_PREFIX}.${DNS_BASE_DOMAIN}`;
}

// ── GoDaddy API ─────────────────────────────────────────────────

function godaddyHeaders(): Record<string, string> {
  return {
    Authorization: `sso-key ${GODADDY_API_KEY}:${GODADDY_API_SECRET}`,
    "Content-Type": "application/json",
  };
}

function dnsRecordName(nodeId: string): string {
  const label = sanitizeNodeIdForDns(nodeId);
  return `${label}.${DNS_COORDINATOR_PREFIX}`;
}

export function isDnsConfigured(): boolean {
  return Boolean(GODADDY_API_KEY && GODADDY_API_SECRET);
}

export async function deleteDnsRecord(
  nodeId: string
): Promise<{ ok: boolean; error?: string }> {
  if (!isDnsConfigured()) {
    return { ok: false, error: "godaddy_credentials_not_configured" };
  }

  const recordName = dnsRecordName(nodeId);

  // Delete both A and AAAA records (we may not know which type exists)
  const errors: string[] = [];
  for (const recordType of ["A", "AAAA"]) {
    const url = `${GODADDY_API_BASE}/v1/domains/${DNS_BASE_DOMAIN}/records/${recordType}/${recordName}`;
    try {
      const res = await request(url, {
        method: "DELETE",
        headers: godaddyHeaders(),
        headersTimeout: 10_000,
        bodyTimeout: 10_000,
      });
      // 404 is fine — record may not exist for that type
      if (res.statusCode >= 200 && res.statusCode < 300) continue;
      if (res.statusCode === 404 || res.statusCode === 422) continue;
      const body = await res.body.text();
      errors.push(`${recordType}: ${res.statusCode} ${body}`);
    } catch (err) {
      errors.push(`${recordType}: ${String(err)}`);
    }
  }

  if (errors.length > 0) {
    logger.error({ errors }, "DNS delete errors");
    return { ok: false, error: errors.join("; ") };
  }
  return { ok: true };
}
