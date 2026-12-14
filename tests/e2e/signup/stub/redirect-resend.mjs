// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Preloaded into the portal under test (NODE_OPTIONS=--import) by the signup e2e setup: the mail
 * sender stub. The portal posts mail to https://api.resend.com with undici (src/portal/email.ts,
 * src/common/resend.ts); this global dispatcher sends those requests to the fake services
 * container (E2E_RESEND_URL + /resend/...) instead, so no real email leaves the test and the
 * specs can read the verification link. Every other request goes out unchanged.
 */
import { createRequire } from "node:module";

const target = process.env.E2E_RESEND_URL;
if (!target) throw new Error("redirect-resend: E2E_RESEND_URL is not set");
const fake = new URL(target);

// The portal's own undici (the global dispatcher is shared through a process-wide symbol anyway).
const require = createRequire(`${process.cwd()}/package.json`);
const { Agent, setGlobalDispatcher } = require("undici");

class RedirectResend extends Agent {
  dispatch(opts, handler) {
    const origin = String(opts.origin ?? "");
    if (origin.startsWith("https://api.resend.com")) {
      return super.dispatch({ ...opts, origin: fake.origin, path: `/resend${opts.path}` }, handler);
    }
    return super.dispatch(opts, handler);
  }
}

setGlobalDispatcher(new RedirectResend());
console.log(`[e2e] Resend calls go to ${fake.origin}/resend`);
