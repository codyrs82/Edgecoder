import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { APP_ANSWER_MS, canOpenHere, cliApproveLink, cliLoginPendingPath, loadCliAuth, openCommand, runLogin } from "../../src/terminal/login.js";
import { portalApp } from "../portal/fixtures/cli-portal.js";

/*
 * `edgecoder login` with the desktop app (src/terminal/login.ts, desktop/src-tauri/src/cli_approve.rs):
 * the terminal leaves its code in a 0600 pending file and opens edgecoder://cli-approve?code=...;
 * the app acks it and approves with its own session. No app (the link doesn't open) or no ack in
 * time: the browser page (/portal/cli) opens instead. Everything is in memory and a temp folder;
 * `open` is a fake, so no real app or browser starts.
 */
const PORTAL_URL = "https://portal.test";
const tmp = mkdtempSync(join(tmpdir(), "ec-cli-login-app-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
let n = 0;

async function setup() {
  const p = await portalApp();
  await p.addUser("u1", "st1@example.test", "browser-u1");
  const dir = join(tmp, `case-${++n}`);
  const env = { EDGECODER_CLI_AUTH_FILE: join(dir, "cli-auth.json"), EDGECODER_CLI_LOGIN_PENDING_FILE: join(dir, "cli-login-pending.json"), EDGECODER_PORTAL_URL: PORTAL_URL } as NodeJS.ProcessEnv;
  const f = (async (url: string, init?: RequestInit) => {
    const r = await p.app.inject({ method: (init?.method ?? "GET") as "POST", url: url.replace(PORTAL_URL, ""), headers: (init?.headers ?? {}) as Record<string, string>, ...(init?.body ? { payload: String(init.body) } : {}) });
    return new Response(r.body, { status: r.statusCode, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  let t = 1_000_000;
  const lines: string[] = [];
  const opened: string[] = [];
  const pending = env.EDGECODER_CLI_LOGIN_PENDING_FILE!;
  /** What the desktop app does on the link: check the pending file, ack, approve as its signed-in user. */
  const app = {
    async answer(deny = false) {
      const file = JSON.parse(readFileSync(pending, "utf8")) as { userCode: string; portalUrl: string; expiresAtMs: number };
      writeFileSync(`${pending}.ack`, file.userCode);
      return p.app.inject({ method: "POST", url: "/portal/api/cli/approve", headers: { authorization: "Bearer browser-u1" }, payload: deny ? { userCode: file.userCode, deny: true } : { userCode: file.userCode } });
    },
  };
  return { p, env, f, lines, opened, pending, app, now: () => t, advance: (ms: number) => (t += ms) };
}

describe("edgecoder login with the desktop app", () => {
  it("opens the app with a code it can check, and signs in once the app approves (no browser)", async () => {
    const s = await setup();
    let pendingSeen: { userCode: string; portalUrl: string; expiresAtMs: number } | null = null;
    let polls = 0;
    const code = await runLogin([], {
      env: s.env,
      platform: "darwin",
      fetch: s.f,
      out: (l) => s.lines.push(l),
      now: s.now,
      open: async (url) => {
        s.opened.push(url);
        return true;
      },
      sleep: async (ms) => {
        s.advance(ms);
        if (++polls === 1) {
          pendingSeen = JSON.parse(readFileSync(s.pending, "utf8"));
          if (process.platform !== "win32") expect(statSync(s.pending).mode & 0o777).toBe(0o600);
          expect((await s.app.answer()).statusCode).toBe(200);
        }
      },
    });
    expect(code).toBe(0);
    expect(pendingSeen).toMatchObject({ portalUrl: PORTAL_URL });
    expect(s.opened).toEqual([cliApproveLink(pendingSeen!.userCode)]);
    expect(s.opened[0]).toMatch(/^edgecoder:\/\/cli-approve\?code=[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    const said = s.lines.join("\n");
    expect(said).toContain("EdgeCoder app");
    // The browser page is still offered in words, never opened.
    expect(said).toContain(`${PORTAL_URL}/portal/cli`);
    expect(loadCliAuth(s.env.EDGECODER_CLI_AUTH_FILE)).toMatchObject({ accountId: "acct-u1", email: "st1@example.test" });
    // Nothing left behind for the app to act on.
    expect(existsSync(s.pending)).toBe(false);
    expect(existsSync(`${s.pending}.ack`)).toBe(false);
  });

  it("a denial in the app ends the login", async () => {
    const s = await setup();
    const code = await runLogin([], { env: s.env, platform: "darwin", fetch: s.f, out: (l) => s.lines.push(l), now: s.now, open: async () => true, sleep: async (ms) => { s.advance(ms); if (existsSync(s.pending) && !existsSync(`${s.pending}.ack`)) await s.app.answer(true); } });
    expect(code).toBe(1);
    expect(s.lines.join("\n")).toContain("denied");
    expect(loadCliAuth(s.env.EDGECODER_CLI_AUTH_FILE)).toBeNull();
  });

  it("falls back to the browser page at once when the app isn't installed", async () => {
    const s = await setup();
    let polls = 0;
    const code = await runLogin([], {
      env: s.env,
      platform: "darwin",
      fetch: s.f,
      out: (l) => s.lines.push(l),
      now: s.now,
      // No handler for edgecoder:// (the app isn't installed); the browser opens.
      open: async (url) => {
        s.opened.push(url);
        return !url.startsWith("edgecoder:");
      },
      sleep: async (ms) => {
        s.advance(ms);
        if (++polls === 1) {
          expect(existsSync(s.pending)).toBe(false);
          const userCode = /\n\s+([A-Z0-9]{4}-[A-Z0-9]{4})\n/.exec(s.lines.join("\n"))![1];
          await s.p.app.inject({ method: "POST", url: "/portal/api/cli/approve", headers: { cookie: "edgecoder_portal_session=browser-u1" }, payload: { userCode } });
        }
      },
    });
    expect(code).toBe(0);
    expect(s.opened[0]).toMatch(/^edgecoder:\/\/cli-approve/);
    expect(s.opened[1]).toBe(`${PORTAL_URL}/portal/cli`);
    expect(s.lines.join("\n")).toContain(`Opened ${PORTAL_URL}/portal/cli`);
  });

  it("falls back to the browser page when the app doesn't answer in time, and stops offering the code to it", async () => {
    const s = await setup();
    let approved = false;
    const code = await runLogin([], {
      env: s.env,
      platform: "darwin",
      fetch: s.f,
      out: (l) => s.lines.push(l),
      now: s.now,
      open: async (url) => {
        s.opened.push(url);
        return true;
      },
      sleep: async (ms) => {
        s.advance(ms);
        // Once the browser page is open, the user approves there.
        if (!approved && s.opened.includes(`${PORTAL_URL}/portal/cli`)) {
          approved = true;
          const userCode = /\n\s+([A-Z0-9]{4}-[A-Z0-9]{4})\n/.exec(s.lines.join("\n"))![1];
          await s.p.app.inject({ method: "POST", url: "/portal/api/cli/approve", headers: { cookie: "edgecoder_portal_session=browser-u1" }, payload: { userCode } });
        }
      },
    });
    expect(code).toBe(0);
    expect(s.opened).toHaveLength(2);
    expect(s.opened[1]).toBe(`${PORTAL_URL}/portal/cli`);
    expect(s.lines.join("\n")).toContain("didn't answer");
    expect(existsSync(s.pending)).toBe(false);
    expect(APP_ANSWER_MS).toBeGreaterThanOrEqual(10_000);
  });

  it("--browser skips the app; --no-open and SSH open nothing", async () => {
    for (const [argv, extraEnv, expectOpened] of [
      [["--browser"], {}, [`${PORTAL_URL}/portal/cli`]],
      [["--no-open"], {}, []],
      [[], { SSH_CONNECTION: "10.0.0.1 1 10.0.0.2 22" }, []],
    ] as const) {
      const s = await setup();
      let polls = 0;
      const code = await runLogin([...argv], {
        env: { ...s.env, ...extraEnv },
        platform: "darwin",
        fetch: s.f,
        out: (l) => s.lines.push(l),
        now: s.now,
        open: async (url) => {
          s.opened.push(url);
          return true;
        },
        sleep: async (ms) => {
          s.advance(ms);
          if (++polls === 1) {
            const userCode = /\n\s+([A-Z0-9]{4}-[A-Z0-9]{4})\n/.exec(s.lines.join("\n"))![1];
            await s.p.app.inject({ method: "POST", url: "/portal/api/cli/approve", headers: { cookie: "edgecoder_portal_session=browser-u1" }, payload: { userCode } });
          }
        },
      });
      expect(code).toBe(0);
      expect(s.opened).toEqual(expectOpened);
      expect(existsSync(s.pending)).toBe(false);
    }
  });
});

describe("login helpers", () => {
  it("puts the pending file in ~/.edgecoder, the override, or next to an overridden auth file", () => {
    expect(cliLoginPendingPath({} as NodeJS.ProcessEnv)).toMatch(/[\\/]\.edgecoder[\\/]cli-login-pending\.json$/);
    expect(cliLoginPendingPath({ EDGECODER_CLI_LOGIN_PENDING_FILE: "/x/p.json" } as NodeJS.ProcessEnv)).toBe("/x/p.json");
    expect(cliLoginPendingPath({ EDGECODER_CLI_AUTH_FILE: join("/y", "a.json") } as NodeJS.ProcessEnv)).toBe(join("/y", "cli-login-pending.json"));
  });

  it("opens with each platform's handler and knows when nobody would see it", () => {
    expect(openCommand("edgecoder://x", "darwin")).toEqual(["open", ["edgecoder://x"]]);
    expect(openCommand("edgecoder://x", "win32")).toEqual(["rundll32", ["url.dll,FileProtocolHandler", "edgecoder://x"]]);
    expect(openCommand("edgecoder://x", "linux")).toEqual(["xdg-open", ["edgecoder://x"]]);
    expect(canOpenHere({} as NodeJS.ProcessEnv, "darwin")).toBe(true);
    expect(canOpenHere({ SSH_TTY: "/dev/ttys001" } as NodeJS.ProcessEnv, "darwin")).toBe(false);
    expect(canOpenHere({} as NodeJS.ProcessEnv, "linux")).toBe(false);
    expect(canOpenHere({ WAYLAND_DISPLAY: "wayland-0" } as NodeJS.ProcessEnv, "linux")).toBe(true);
  });
});
