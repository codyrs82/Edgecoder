// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import { verifyForWelcomeLine } from "../welcome-grant-config.js";

/**
 * Web chat (pages/chat.ts): out of cSats before the address is verified. Verifying gives welcome
 * cSats (welcome-grant.ts), so the failure offers that, with Resend, instead of Buy cSats.
 * VERIFY_FOR_WELCOME is "" when welcome cSats are off. The shell (layout.ts) sets
 * window.edgecoderUnverifiedEmail for an unverified account.
 */
export function verifyForWelcomeBrowserLib(): string {
  return `var VERIFY_FOR_WELCOME = ${JSON.stringify(verifyForWelcomeLine())};
    function unverifiedEmail() {
      return typeof window !== "undefined" && window.edgecoderUnverifiedEmail ? String(window.edgecoderUnverifiedEmail) : "";
    }
    function verifyEmailFor(kind) {
      return kind === "csats" && VERIFY_FOR_WELCOME ? unverifiedEmail() : "";
    }
    /** Resend for an unverified address (verifyEmailFor), else Buy cSats. */
    function buyOrVerifyAction(verifyEmail) {
      if (verifyEmail) return verifyResendButton(verifyEmail);
      var buy = document.createElement("a");
      buy.className = "primary";
      buy.href = BUY_CSATS_URL;
      buy.textContent = "Buy cSats";
      return buy;
    }
    function verifyResendButton(email) {
      var resend = document.createElement("button");
      resend.type = "button";
      resend.className = "primary";
      resend.textContent = "Resend";
      resend.addEventListener("click", async function() {
        resend.disabled = true;
        try {
          await api("/auth/resend-verification", { method: "POST", body: JSON.stringify({ email: email }) });
          resend.textContent = "Sent";
        } catch (err) {
          resend.disabled = false;
          showToast("Could not resend: " + String((err && err.message) || err), true);
        }
      });
      return resend;
    }`;
}
