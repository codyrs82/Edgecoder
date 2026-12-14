import { test, expect } from "@playwright/test";
import { PASSWORD, currentUser, fillSignup, openSignup, uniqueEmail, verificationLink } from "../helpers.js";

// The emailed link (stubbed mail sender): opening it changes nothing by itself; it verifies only
// for whoever is signed in to the account in that browser, or who types its password.
test.describe("Email verification link", () => {
  test("opened on another device: asks for the password, then verifies; the link works once", async ({ page, browser }) => {
    const email = uniqueEmail("verify");
    await openSignup(page);
    await fillSignup(page, email, PASSWORD);
    await page.locator("#signupBtn").tap();
    await page.waitForURL(/\/portal\/(welcome|dashboard)/);

    const link = await verificationLink(email);
    expect(link.startsWith(new URL(page.url()).origin)).toBe(true);

    // A browser with no session (the phone's mail app, say).
    const other = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const phone = await other.newPage();
    await phone.goto(link);
    // The token leaves the address bar at once.
    await expect(phone).toHaveURL(/\/auth\/verify-email$/);
    await expect(phone.locator("#passwordForm")).toBeVisible();

    await phone.locator("#verifyPassword").fill("not-the-password");
    await phone.getByRole("button", { name: "Verify and sign in" }).tap();
    await expect(phone.getByText("That password is not right.")).toBeVisible();

    await phone.locator("#verifyPassword").fill(PASSWORD);
    await phone.getByRole("button", { name: "Verify and sign in" }).tap();
    await phone.waitForURL(/\/portal\/(dashboard|welcome)/);
    const me = await currentUser(phone.request);
    expect(me?.email).toBe(email);
    expect(me?.emailVerified).toBe(true);
    await other.close();

    // Verifying revoked the session the sign-up started with.
    expect(await currentUser(page.request)).toBeNull();

    // The link is single use.
    await page.goto(link);
    await expect(page.getByText("This verification link has expired or was already used.")).toBeVisible();
  });
});
