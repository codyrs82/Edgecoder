import { test, expect } from "@playwright/test";
import { PASSWORD, currentUser, emailsTo, fillSignup, openSignup, uniqueEmail } from "../helpers.js";

// #827: on a phone, /portal#signup shows the form first; single sign-on leads, then email.
test.describe("Sign-up on a phone (390x844)", () => {
  test("the form comes first, single sign-on above email, no display-name field", async ({ page }) => {
    await openSignup(page);
    await expect(page.locator("#tabSignup")).toHaveAttribute("aria-selected", "true");

    // The pitch column is dropped; the logo sits in the card.
    await expect(page.locator(".auth-brand h1")).toBeHidden();
    await expect(page.locator(".auth-brand .props")).toBeHidden();
    await expect(page.locator(".auth-card .mobile-brand")).toBeVisible();

    // The form is above the fold, before what is left of the brand column.
    const viewport = page.viewportSize()!;
    const main = (await page.locator(".auth-main").boundingBox())!;
    const brand = (await page.locator(".auth-brand").boundingBox())!;
    expect(main.y).toBeLessThan(brand.y);
    for (const sel of ["#signupEmail", "#signupPassword"]) {
      const box = (await page.locator(sel).boundingBox())!;
      expect(box.y + box.height, `${sel} above the fold`).toBeLessThanOrEqual(viewport.height);
    }

    // Single sign-on first, then "or with email".
    const microsoft = page.locator('#paneSignup .sso a[href^="/auth/oauth/microsoft/start"]');
    await expect(microsoft).toBeVisible();
    await expect(page.locator("#paneSignup .or")).toHaveText("or with email");
    const ssoBox = (await microsoft.boundingBox())!;
    const emailBox = (await page.locator("#signupEmail").boundingBox())!;
    expect(ssoBox.y).toBeLessThan(emailBox.y);

    await expect(page.locator("#signupDisplayName")).toHaveCount(0);

    // No sideways scrolling at phone width.
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
  });

  test("the homepage's Create a free account opens the form", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("link", { name: "Create a free account" }).first().click();
    await expect(page).toHaveURL(/\/portal#signup$/);
    await expect(page.locator("#signupEmail")).toBeVisible();
  });

  test("email sign-up signs in at once and sends the verification link", async ({ page }) => {
    const email = uniqueEmail("phone");
    await openSignup(page);
    await fillSignup(page, email, PASSWORD);
    await page.locator("#signupBtn").tap();

    // A new account goes to Getting started (or the dashboard), already signed in.
    await page.waitForURL(/\/portal\/(welcome|dashboard)/);
    const me = await currentUser(page.request);
    expect(me?.email).toBe(email);
    expect(me?.emailVerified).toBe(false);

    await expect.poll(async () => (await emailsTo(email)).map((e) => e.subject)).toContain("Verify your EdgeCoder account");
  });
});
