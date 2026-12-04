// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import { publicKeyBase64 } from "../security/portal-action.js";
import { signCodeStepUp, type CodeStepUpAction } from "../common/code-step-up-assertion.js";
import { signingKey } from "./portal-action-signer.js";

/*
 * The portal's half of Code step-up assertions (src/common/code-step-up-assertion.ts, A2): signed
 * with PORTAL_ACTION_SIGNING_KEY (a distinct domain string keeps them apart from portal actions and
 * signed requests). Without the key nothing is signed and Macs that check refuse Full-access
 * commands from the web and iPhone.
 */

/** The public keys a Mac checks assertions with (raw Ed25519, base64), sent in its sync answer. */
export function codeStepUpPublicKeys(env: NodeJS.ProcessEnv = process.env): string[] {
  const key = signingKey(env);
  return key ? [publicKeyBase64(key)] : [];
}

/** An assertion for one command to one session, after this session's step-up was checked; null without a key. */
export function signCodeStepUpFor(userId: string, sessionId: string, action: CodeStepUpAction, args: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env): string | null {
  const key = signingKey(env);
  return key ? signCodeStepUp(key, { accountId: `acct-${userId}`, sessionId, action, args }) : null;
}
