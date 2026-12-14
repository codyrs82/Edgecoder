// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/** Welcome cSats settings (welcome-grant.ts), kept apart so pages can read them without the store. */
export interface WelcomeGrantConfig {
  credits: number;
  expiresInDays: number;
  dailyCap: number;
}

export function welcomeGrantConfig(env: Record<string, string | undefined> = process.env): WelcomeGrantConfig {
  const num = (v: string | undefined, d: number) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : d;
  };
  return {
    credits: Math.min(num(env.WELCOME_GRANT_CSATS, 0), 10_000),
    expiresInDays: Math.min(Math.max(num(env.WELCOME_GRANT_EXPIRES_DAYS, 30), 1), 400),
    dailyCap: num(env.WELCOME_GRANT_DAILY_CAP, 25),
  };
}

/** "Verify your email to get 500 free cSats", or "" when welcome cSats are off. */
export function verifyForWelcomeLine(env: Record<string, string | undefined> = process.env): string {
  const n = welcomeGrantConfig(env).credits;
  return n > 0 ? `Verify your email to get ${n.toLocaleString("en-US")} free cSats` : "";
}
