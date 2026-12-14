import { test, expect } from "@playwright/test";
import { currentUser, openSignup } from "../helpers.js";

// #828: Cancel on Microsoft's consent screen brings the person back to /portal with a message,
// not a bare JSON 400. The fake consent screen (stub/fake-services.mjs) answers error=access_denied.
test.describe("Cancelled single sign-on", () => {
  test("Microsoft, cancelled on the consent screen: back on /portal with a message", async ({ page }) => {
    await openSignup(page);
    await page.locator("#signupAcceptTerms").check();
    const microsoft = page.locator('#paneSignup .sso a[href^="/auth/oauth/microsoft/start"]');
    // Ticking the box passes the Terms version on to the provider round trip.
    await expect(microsoft).toHaveAttribute("href", /\?terms=/);

    const callback = page.waitForRequest((r) => r.url().includes("/auth/oauth/microsoft/callback"));
    await microsoft.tap();
    // The provider sent the browser back with an error and no code.
    const back = new URL((await callback).url());
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("code")).toBeNull();

    await page.waitForURL((u) => u.pathname === "/portal");
    await expect(page.locator("#toast")).toHaveText("Microsoft sign-in was cancelled. Try again, or use your email and a password instead.");
    // The message shows once: the query is cleared from the address bar.
    expect(new URL(page.url()).search).toBe("");
    await expect(page.locator("#loginEmail")).toBeVisible();
    expect(await currentUser(page.request)).toBeNull();
  });

  test("a provider error other than cancel says sign-in didn't finish", async ({ page }) => {
    await page.goto("/auth/oauth/microsoft/callback?error=server_error&error_description=temporarily_unavailable&state=unknown-state");
    await page.waitForURL((u) => u.pathname === "/portal");
    await expect(page.locator("#toast")).toHaveText("Microsoft sign-in didn’t finish. Try again, or use your email and a password instead.");
    expect(await currentUser(page.request)).toBeNull();
  });
});
