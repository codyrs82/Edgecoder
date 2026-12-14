import { test, expect } from "@playwright/test";
import { PASSWORD, currentUser, fillSignup, openSignup, uniqueEmail } from "../helpers.js";

const CHECK_INPUT = "Check the email address, and use a password of at least 8 characters.";

test.describe("Sign-up validation errors", () => {
  test("Create account stays off until the Terms box is ticked", async ({ page }) => {
    await openSignup(page);
    await fillSignup(page, uniqueEmail("terms"), PASSWORD, false);
    await expect(page.locator("#signupBtn")).toBeDisabled();
    await page.locator("#signupAcceptTerms").check();
    await expect(page.locator("#signupBtn")).toBeEnabled();
    await page.locator("#signupAcceptTerms").uncheck();
    await expect(page.locator("#signupBtn")).toBeDisabled();
  });

  test("the server refuses a sign-up without the Terms accepted", async ({ request }) => {
    const res = await request.post("/auth/signup", { data: { email: uniqueEmail("noterms"), password: PASSWORD } });
    expect(res.status()).toBe(400);
    expect((await res.json()).error).toBe("terms_not_accepted");
  });

  test("a malformed email address says what to fix", async ({ page }) => {
    await openSignup(page);
    await fillSignup(page, "not-an-email", PASSWORD);
    await page.locator("#signupBtn").tap();
    await expect(page.locator("#signupError")).toBeVisible();
    await expect(page.locator("#signupErrorText")).toHaveText(CHECK_INPUT);
    await expect(page.locator("#signupExistsActions")).toBeHidden();
    await expect(page).toHaveURL(/\/portal#signup$/);
    expect(await currentUser(page.request)).toBeNull();
  });

  test("a short password says what to fix", async ({ page }) => {
    await openSignup(page);
    await fillSignup(page, uniqueEmail("short"), "short");
    await page.locator("#signupBtn").tap();
    await expect(page.locator("#signupErrorText")).toHaveText(CHECK_INPUT);
    // The button comes back for another try.
    await expect(page.locator("#signupBtn")).toBeEnabled();
    await expect(page.locator("#signupBtn")).toHaveText("Create account");
    expect(await currentUser(page.request)).toBeNull();
  });

  test("an address that already has an account offers Sign in", async ({ page, playwright, baseURL }) => {
    const email = uniqueEmail("taken");
    const api = await playwright.request.newContext({ baseURL });
    const created = await api.post("/auth/signup", { data: { email, password: PASSWORD, acceptTerms: true } });
    expect(created.ok()).toBeTruthy();
    await api.dispose();

    await openSignup(page);
    await fillSignup(page, email, "Another-pass-123");
    await page.locator("#signupBtn").tap();
    await expect(page.locator("#signupErrorText")).toHaveText("An account with this email already exists.");
    await expect(page.locator("#signupExistsActions")).toBeVisible();

    // Sign in carries the address over to the sign-in tab.
    await page.locator("#signupGoSignin").tap();
    await expect(page.locator("#tabSignin")).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("#loginEmail")).toHaveValue(email);
  });
});
