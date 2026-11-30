import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotManager, type BotRunner } from "../../src/apps/ide/bots.js";
import { botsSnapshot, githubRemoteFromConfig, registerRemoteBotRoutes, runRemoteBotCommand } from "../../src/apps/ide/bot-remote.js";
import { MAX_SNAPSHOT_BYTES, SNAPSHOT_MESSAGE_CHARS, SNAPSHOT_TAIL_MESSAGES } from "../../src/common/bot-relay.js";

/*
 * Bots on the web, the provider's side: what the Mac publishes (capped, no full paths), and the
 * owner's commands from the web going through the same BotManager calls and validation as the
 * desktop app, with the bot's own approvals still in charge.
 */
const dir = () => mkdtempSync(join(tmpdir(), "bot-remote-"));
const managers: BotManager[] = [];
afterEach(async () => {
  for (const m of managers.splice(0)) await m.shutdown();
});

function manager(runner: BotRunner = async (ctx) => ctx.sendEvent({ type: "text", content: "On it." })) {
  const m = new BotManager({ runner, file: join(dir(), "bots.json"), approvals: new Map() });
  managers.push(m);
  return m;
}

describe("snapshot", () => {
  it("publishes summaries with a capped conversation tail and only the folder's name", async () => {
    const m = manager(async (ctx) => ctx.sendEvent({ type: "text", content: "x".repeat(50_000) }));
    const root = join(dir(), "Harry the Engineer");
    mkdirSync(root);
    const bot = m.create({ name: "Harry", role: "Lead Developer", projectRoot: root, enabled: false });
    for (let i = 0; i < 3; i++) {
      m.message(bot.id, `hello ${i}`);
      await m.idle(bot.id);
    }
    const s = botsSnapshot(m, "MAW-MB-02", "on");
    expect(s).toMatchObject({ v: 1, machineName: "MAW-MB-02", controls: "on" });
    const b = s.bots[0];
    expect(b).toMatchObject({ id: bot.id, name: "Harry", role: "Lead Developer", folderName: "Harry the Engineer", status: "paused" });
    expect(JSON.stringify(s)).not.toContain(root);
    expect(b.messageCount).toBe(6);
    expect(b.tail.length).toBeLessThanOrEqual(SNAPSHOT_TAIL_MESSAGES);
    for (const msg of b.tail) expect(msg.content.length).toBeLessThanOrEqual(SNAPSHOT_MESSAGE_CHARS);
    expect(Buffer.byteLength(JSON.stringify(s))).toBeLessThan(MAX_SNAPSHOT_BYTES);
  });
});

describe("commands from the web", () => {
  it("message, pause, resume, check now, history and memory", async () => {
    const m = manager();
    const bot = m.create({ name: "Harry", projectRoot: dir(), enabled: false });
    expect(runRemoteBotCommand(m, bot.id, { action: "message", args: { content: "Ship it" } }, "on")).toMatchObject({ status: "done", data: { started: true } });
    await m.idle(bot.id);
    expect(m.messages(bot.id).map((x) => x.content)).toContain("Ship it");
    expect(runRemoteBotCommand(m, bot.id, { action: "resume", args: {} }, "on").status).toBe("done");
    expect(m.get(bot.id).enabled).toBe(true);
    expect(runRemoteBotCommand(m, bot.id, { action: "pause", args: {} }, "on").status).toBe("done");
    expect(m.get(bot.id).enabled).toBe(false);
    expect(runRemoteBotCommand(m, bot.id, { action: "check_now", args: {} }, "on").status).toBe("done");
    await m.idle(bot.id);
    const hist = runRemoteBotCommand(m, bot.id, { action: "history", args: {} }, "on");
    expect((hist.data as { items: unknown[] }).items.length).toBe(2);
    expect(runRemoteBotCommand(m, bot.id, { action: "memory", args: {} }, "on")).toMatchObject({ status: "done", data: { memory: "" } });
    expect(runRemoteBotCommand(m, "bot_nope", { action: "pause", args: {} }, "on")).toMatchObject({ status: "refused", error: "no_such_bot" });
  });

  it("older messages come in pages", async () => {
    // Every message in the same millisecond, as on a fast CI machine: the cursor must still page by message.
    const now = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    try {
      const m = manager();
      const bot = m.create({ name: "P", projectRoot: dir(), enabled: false });
      for (let i = 0; i < 5; i++) {
        m.message(bot.id, `m${i}`);
        await m.idle(bot.id);
      }
      const all = m.messages(bot.id);
      const page = runRemoteBotCommand(m, bot.id, { action: "messages", args: { beforeMs: all[all.length - 2].atMs, beforeId: all[all.length - 2].id, limit: 3 } }, "on").data as { items: Array<{ id: string }>; more: boolean };
      expect(page.items.map((x) => x.id)).toEqual(all.slice(-5, -2).map((x) => x.id));
      expect(page.more).toBe(all.length > 5);
      // Walking back page by page sees every message exactly once.
      const seen: string[] = [];
      let cursor: { beforeMs?: number; beforeId?: string; limit: number } = { limit: 2 };
      for (;;) {
        const p = runRemoteBotCommand(m, bot.id, { action: "messages", args: cursor }, "on").data as { items: Array<{ id: string; atMs: number }>; more: boolean };
        seen.unshift(...p.items.map((x) => x.id));
        if (!p.more) break;
        cursor = { beforeMs: p.items[0].atMs, beforeId: p.items[0].id, limit: 2 };
      }
      expect(seen).toEqual(all.map((x) => x.id));
    } finally {
      now.mockRestore();
    }
  });

  it("settings: the desktop form's validation, and never the folder, repository, tools or auto-approval", async () => {
    const m = manager();
    const bot = m.create({ name: "S", projectRoot: dir(), enabled: false });
    expect(runRemoteBotCommand(m, bot.id, { action: "update_settings", args: { name: "Sam", schedule: "every 2 hours", budgetCSatsPerDay: 50 } }, "on").status).toBe("done");
    expect(m.get(bot.id)).toMatchObject({ name: "Sam", schedule: "every 2 hours", budgetCSatsPerDay: 50 });
    // BotManager's own checks (a schedule more often than every 5 minutes) still apply.
    expect(runRemoteBotCommand(m, bot.id, { action: "update_settings", args: { schedule: "every 1 minute" } }, "on").status).toBe("refused");
    expect(runRemoteBotCommand(m, bot.id, { action: "update_settings", args: { compute: { policy: "nonsense" } } }, "on")).toMatchObject({ status: "refused", error: "invalid_settings" });
    const sneaky = runRemoteBotCommand(m, bot.id, { action: "update_settings", args: { projectRoot: "/", allowedTools: ["run_shell"] } as never }, "on");
    expect(sneaky).toMatchObject({ status: "refused", error: "change_on_mac" });
    expect(m.get(bot.id).projectRoot).not.toBe("/");
  });

  it("view-only refuses changes but still answers reads", async () => {
    const m = manager();
    const bot = m.create({ name: "V", projectRoot: dir(), enabled: false });
    expect(runRemoteBotCommand(m, bot.id, { action: "pause", args: {} }, "view")).toMatchObject({ status: "refused", error: "view_only" });
    expect(runRemoteBotCommand(m, bot.id, { action: "memory", args: {} }, "view").status).toBe("done");
  });

  it("approvals: only a call the bot is waiting on, and the bot's run continues with the answer", async () => {
    const answers: boolean[] = [];
    const m = manager(async (ctx) => {
      answers.push(await ctx.waitForApproval("tc_9", "run_shell", { command: "npm test" }));
    });
    const bot = m.create({ name: "A", projectRoot: dir(), enabled: false });
    m.runNow(bot.id);
    await new Promise((r) => setTimeout(r, 5));
    const snap = botsSnapshot(m, "mac", "on").bots[0];
    expect(snap.status).toBe("needs_approval");
    expect(snap.pending).toEqual([{ callId: "tc_9", tool: "run_shell", detail: "npm test" }]);
    expect(runRemoteBotCommand(m, bot.id, { action: "approve", args: { callId: "tc_other", approved: true } }, "on")).toMatchObject({ status: "refused", error: "no_pending_approval" });
    // Read-only machines show "Approve on your Mac": the answer is refused here.
    expect(runRemoteBotCommand(m, bot.id, { action: "approve", args: { callId: "tc_9", approved: true } }, "view").error).toBe("view_only");
    expect(runRemoteBotCommand(m, bot.id, { action: "approve", args: { callId: "tc_9", approved: false } }, "on").status).toBe("done");
    await m.idle(bot.id);
    expect(answers).toEqual([false]);
  });

  it("the route refuses a command unless the account signed in on the Mac asked", async () => {
    const m = manager();
    const bot = m.create({ name: "R", projectRoot: dir(), enabled: false });
    const app = Fastify();
    registerRemoteBotRoutes(app, m, { account: async () => "acct-owner" });
    const post = (body: unknown) => app.inject({ method: "POST", url: "/v1/ide/bots/remote/command", payload: body as object });
    expect((await post({ requestedBy: "acct-other", botId: bot.id, action: "pause" })).statusCode).toBe(403);
    expect((await post({ requestedBy: "acct-owner", botId: bot.id, action: "format_disk" })).statusCode).toBe(400);
    const ok = await post({ requestedBy: "acct-owner", botId: bot.id, action: "resume", args: {} });
    expect(ok.json()).toMatchObject({ status: "done" });
    const snap = await app.inject({ method: "GET", url: "/v1/ide/bots/remote/snapshot?machine=MAW-MB-02&controls=on" });
    expect(snap.json().bots[0]).toMatchObject({ name: "R", enabled: true });
    await app.close();
  });
});

describe("cloud failover hand-back (docs/cloud-workspaces.md)", () => {
  it("hold keeps the bit's own runs waiting; release adds the cloud's messages once and lets it go on", async () => {
    let now = 1_800_000_000_000;
    let runs = 0;
    const m = new BotManager({
      runner: async (ctx) => {
        runs++;
        ctx.sendEvent({ type: "text", content: "Ran." });
      },
      file: join(dir(), "bots.json"),
      approvals: new Map(),
      now: () => now,
    });
    managers.push(m);
    const bot = m.create({ name: "Harry", projectRoot: dir(), enabled: true, schedule: "every 5 minutes" });
    m.tick(now); // sets the next run
    const hold = runRemoteBotCommand(m, bot.id, { action: "cloud_handback", args: { state: "hold", epoch: 3, untilMs: now + 10 * 60_000, messages: [] } }, "on");
    expect(hold).toMatchObject({ status: "done", data: { held: true } });
    expect(m.get(bot.id).held).toBe("cloud");
    now += 6 * 60_000;
    expect(m.tick(now)).toEqual([]); // the cloud is finishing this slot
    expect(runs).toBe(0);
    // A hold can't be longer than 15 minutes, whatever it says.
    runRemoteBotCommand(m, bot.id, { action: "cloud_handback", args: { state: "hold", epoch: 3, untilMs: now + 24 * 3_600_000, messages: [] } }, "on");
    now += 16 * 60_000;
    expect(m.get(bot.id).held).toBeUndefined();

    runRemoteBotCommand(m, bot.id, { action: "cloud_handback", args: { state: "hold", epoch: 3, untilMs: now + 60_000, messages: [] } }, "on");
    const messages = [
      { id: "cm-1", role: "user" as const, content: "Is CI green?", atMs: now - 5_000 },
      { id: "cm-2", role: "assistant" as const, content: "CI is green.", atMs: now - 1_000 },
    ];
    const release = runRemoteBotCommand(m, bot.id, { action: "cloud_handback", args: { state: "release", epoch: 3, messages } }, "on");
    expect(release).toMatchObject({ status: "done", data: { imported: 2 } });
    expect(m.get(bot.id).held).toBeUndefined();
    const conv = m.messages(bot.id);
    expect(conv.map((x) => x.content)).toEqual(["Continued in the cloud while this Mac was away", "Is CI green?", "CI is green."]);
    expect(conv[2].id).toBe("cloud-cm-2");
    // A resend of the same failover adds nothing.
    expect(runRemoteBotCommand(m, bot.id, { action: "cloud_handback", args: { state: "release", epoch: 3, messages } }, "on")).toMatchObject({ data: { imported: 0 } });
    expect(m.messages(bot.id)).toHaveLength(3);
    // Read-only Macs don't take it (the portal only fails over bits on Macs with control on).
    expect(runRemoteBotCommand(m, bot.id, { action: "cloud_handback", args: { state: "hold", epoch: 4, messages: [] } }, "view").error).toBe("view_only");
  });

  it("the snapshot names a folder's GitHub origin as owner/repo, never the URL", async () => {
    const m = manager();
    const root = dir();
    mkdirSync(join(root, ".git"));
    writeFileSync(join(root, ".git", "config"), '[core]\n\tbare = false\n[remote "origin"]\n\turl = https://x-access-token:ghs_secret@github.com/acme/app.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n');
    m.create({ name: "R", projectRoot: root, enabled: false });
    const s = botsSnapshot(m, "mac", "on");
    expect(s.features).toContain("cloud_handback");
    expect(s.bots[0].remote).toBe("acme/app");
    expect(JSON.stringify(s)).not.toContain("ghs_secret");
    expect(githubRemoteFromConfig('[remote "origin"]\n\turl = git@gitlab.com:acme/app.git\n')).toBeNull();
    expect(githubRemoteFromConfig('[remote "upstream"]\n\turl = git@github.com:acme/app.git\n')).toBeNull();
    expect(githubRemoteFromConfig('[remote "origin"]\n\turl = git@github.com:acme/app.git\n')).toBe("acme/app");
  });
});
