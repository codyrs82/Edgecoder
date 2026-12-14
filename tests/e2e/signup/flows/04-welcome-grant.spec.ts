import { PASSWORD, currentUser, emailsTo, grantsFor, loadContext, uniqueEmail, verificationLink, expect, test } from "../helpers.js";

// #829: welcome cSats once, when the address is proven (WELCOME_GRANT_CSATS on in this stack).
test.describe("Welcome cSats", () => {
  test("granted once when the email is verified, never again", async ({ page, request }) => {
    const { welcomeGrantCsats } = loadContext();
    const email = uniqueEmail("welcome");
    // Sign up in this browser (the response sets the session cookie, as the form does).
    const signup = await page.request.post("/auth/signup", { data: { email, password: PASSWORD, acceptTerms: true } });
    expect(signup.ok()).toBeTruthy();
    const { userId } = (await signup.json()) as { userId: string };
    const accountId = `acct-${userId}`;

    // Nothing for an unproven address.
    const link = await verificationLink(email);
    expect(await grantsFor(accountId)).toEqual([]);

    // Same browser, still signed in: the link verifies without asking for the password.
    await page.goto(link);
    await page.waitForURL(/\/portal\/(dashboard|welcome)/);
    expect((await currentUser(page.request))?.emailVerified).toBe(true);

    await expect.poll(async () => (await grantsFor(accountId)).length).toBe(1);
    const [grant] = await grantsFor(accountId);
    expect(grant).toMatchObject({ credits: welcomeGrantCsats, key: "welcome", expiresInDays: 30, status: "granted", authorized: true });

    // Opening the link again, signing in again and asking for another link grant nothing more.
    await page.goto(link);
    await expect(page.getByText("This verification link has expired or was already used.")).toBeVisible();
    const login = await page.request.post("/auth/login", { data: { email, password: PASSWORD } });
    expect(login.ok()).toBeTruthy();
    // The resend answer is the same either way (no account probing), so a second, unverified
    // address asks right after: once its new email has arrived, the request for the verified
    // address has been handled too, and must have sent nothing.
    const sentinel = uniqueEmail("welcome-sentinel");
    expect((await request.post("/auth/signup", { data: { email: sentinel, password: PASSWORD, acceptTerms: true } })).ok()).toBeTruthy();
    await verificationLink(sentinel);
    const sentinelBefore = (await emailsTo(sentinel)).length;
    const mailsBefore = (await emailsTo(email)).length;
    const resend = await page.request.post("/auth/resend-verification", { data: { email } });
    expect(resend.ok()).toBeTruthy();
    expect((await request.post("/auth/resend-verification", { data: { email: sentinel } })).ok()).toBeTruthy();
    await expect.poll(async () => (await emailsTo(sentinel)).length, { message: "the second address's resend" }).toBe(sentinelBefore + 1);
    expect((await emailsTo(email)).length).toBe(mailsBefore);
    expect(await grantsFor(accountId)).toHaveLength(1);
  });
});
