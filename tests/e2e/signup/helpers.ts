import { test as base, expect, type APIRequestContext, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CONTEXT_FILE = resolve(__dirname, "test-context.json");

export interface SignupContext {
  portalUrl: string;
  fakeUrl: string;
  welcomeGrantCsats: number;
}

export function loadContext(): SignupContext {
  return JSON.parse(readFileSync(CONTEXT_FILE, "utf-8"));
}

/**
 * The specs' `test`: baseURL is the portal of this run's stack, read from test-context.json
 * (global setup picks a random port). Read here rather than in playwright.config.ts, so it doesn't
 * depend on the config being reloaded after global setup.
 */
export const test = base.extend({
  baseURL: async ({}, use) => {
    await use(loadContext().portalUrl);
  },
});
export { expect };

export const PASSWORD = "Signup-e2e-Pass1!";

/** A fresh address per test (the stack's database lives for one run). */
export function uniqueEmail(tag: string): string {
  return `signup-${tag}-${randomBytes(4).toString("hex")}@example.test`;
}

export interface StubEmail {
  id: string;
  to: string;
  subject: string;
  html: string;
}

export interface StubGrant {
  accountId: string;
  credits: number;
  expiresInDays: number;
  key: string;
  status: "granted" | "duplicate";
  authorized: boolean;
}

/** Messages the stubbed mail sender received for `to`. */
export async function emailsTo(to: string): Promise<StubEmail[]> {
  const res = await fetch(`${loadContext().fakeUrl}/__e2e/emails`);
  const { emails } = (await res.json()) as { emails: StubEmail[] };
  return emails.filter((e) => e.to.toLowerCase() === to.toLowerCase());
}

/** Plan-grant requests the fake control plane received for `accountId`. */
export async function grantsFor(accountId: string): Promise<StubGrant[]> {
  const res = await fetch(`${loadContext().fakeUrl}/__e2e/grants`);
  const { grants } = (await res.json()) as { grants: StubGrant[] };
  return grants.filter((g) => g.accountId === accountId);
}

/** Makes the fake Microsoft consent screen answer `error` on its next visit (instead of Cancel). */
export async function setNextConsentError(error: string): Promise<void> {
  const res = await fetch(`${loadContext().fakeUrl}/__e2e/consent-error`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ error }) });
  if (!res.ok) throw new Error(`consent-error stub: HTTP ${res.status}`);
}

/** Waits for the verification email to `to` and returns the link in it. */
export async function verificationLink(to: string): Promise<string> {
  let link = "";
  await expect
    .poll(async () => {
      const mail = (await emailsTo(to)).filter((e) => e.subject === "Verify your EdgeCoder account").pop();
      link = mail?.html.match(/href="([^"]+\/auth\/verify-email\?token=[^"]+)"/)?.[1] ?? "";
      return link;
    }, { message: `verification email to ${to}` })
    .not.toBe("");
  return link;
}

/** The signed-in user of this browser context (cookie session), or null. */
export async function currentUser(request: APIRequestContext): Promise<{ userId: string; email: string; emailVerified: boolean } | null> {
  const res = await request.get("/me");
  if (!res.ok()) return null;
  return ((await res.json()) as { user: { userId: string; email: string; emailVerified: boolean } }).user;
}

/** Opens Create account (the homepage's "Create a free account" goes to /portal#signup). */
export async function openSignup(page: Page): Promise<void> {
  await page.goto("/portal#signup");
  await expect(page.locator("#paneSignup")).toBeVisible();
}

export async function fillSignup(page: Page, email: string, password: string, acceptTerms = true): Promise<void> {
  await page.locator("#signupEmail").fill(email);
  await page.locator("#signupPassword").fill(password);
  if (acceptTerms) await page.locator("#signupAcceptTerms").check();
}
