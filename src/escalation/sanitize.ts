// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import type { EscalationRequest } from "./types.js";

const REDACT_PATTERNS = [
  /AKIA[0-9A-Z]{16}/g,
  /(?<=password\s*=\s*).+/gi,
  /(?<=api[_-]?key\s*=\s*).+/gi
];

function scrub(text: string): string {
  return REDACT_PATTERNS.reduce((current, pattern) => current.replace(pattern, "[REDACTED]"), text);
}

/** An escalation with likely credentials (AWS keys, password= / api_key= values) redacted. */
export function sanitizeEscalation(req: EscalationRequest): EscalationRequest {
  return {
    ...req,
    task: scrub(req.task),
    failedCode: scrub(req.failedCode),
    errorHistory: req.errorHistory.map(scrub)
  };
}
