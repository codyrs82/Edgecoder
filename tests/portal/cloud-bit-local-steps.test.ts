import { describe, expect, it } from "vitest";
import { CloudBotRunner, type CloudInference } from "../../src/portal/cloud-bots/runner.js";
import { BotSecrets } from "../../src/portal/cloud-bots/secrets.js";
import { LocalSteps, NO_DEVICE, computerToolSchemas, type LocalStepIo, type StepDevice } from "../../src/portal/cloud-bots/local-steps.js";
import { CloudBotService } from "../../src/portal/routes/cloud-bots.js";
import type { ChatPiece } from "../../src/inference-api/types.js";
import { MemoryCloudBotStore } from "../helpers/cloud-bot-memory-store.js";

/*
 * A cloud bit's step that needs a computer: it goes over the code relay (run_step) to the connected
 * desktop pickRunner picks (one with the project, the most recent first), and its answer comes back
 * into the cloud run. No such desktop: a short error the bit can act on, and the run goes on. What the
 * desktop's mode asks about comes back refused (it isn't run there).
 */
let clock = Date.UTC(2026, 11, 1, 12, 0, 0);
const now = () => clock;
const desk = (agentId: string, over: Partial<StepDevice> = {}): StepDevice => ({ agentId, online: true, controls: "on", updatedAtMs: clock - 60_000, projects: [{ projectId: "aaaaaaaaaaaaaaaa", name: "site", remote: "acme/site" }], ...over });

function fakeIo(devices: StepDevice[], answer: (args: any) => { status: "done" | "failed" | "pending"; result?: any; error?: string; message?: string }) {
  const sent: Array<{ agentId: string; args: any }> = [];
  const io: LocalStepIo = {
    devices: async () => devices,
    send: async (_u, agentId, args) => (sent.push({ agentId, args }), { status: 202, body: { commandId: `cmd-${sent.length}-xxxx` } }),
    state: async () => answer(sent.at(-1)!.args),
  };
  return { io, sent };
}
const signal = () => new AbortController().signal;

describe("LocalSteps", () => {
  it("sends the step to the connected desktop with the project, most recent first, and returns its result", async () => {
    const steps = new LocalSteps({ pollMs: 1 });
    const { io, sent } = fakeIo(
      [desk("mac-old", { updatedAtMs: clock - 3_600_000 }), desk("mac-new"), desk("mac-view", { controls: "view", updatedAtMs: clock }), desk("mac-other", { updatedAtMs: clock, projects: [{ projectId: "bbbbbbbbbbbbbbbb", name: "other" }] })],
      () => ({ status: "done", result: { result: "1\tone" } }),
    );
    steps.attach(io);
    const a = await steps.run({ userId: "u1", bit: { name: "Ada", repo: "acme/site" }, name: "computer_read_file", args: { path: "a.txt" }, signal: signal() });
    expect(a).toEqual({ result: "1\tone", where: "desktop" });
    expect(sent).toEqual([{ agentId: "mac-new", args: { projectId: "aaaaaaaaaaaaaaaa", tool: "read_file", args: { path: "a.txt" }, bit: "Ada" } }]);
  });

  it("no qualifying desktop (none, offline, view only, or without the project): a short error, nothing sent", async () => {
    for (const devices of [[], [desk("mac-a", { online: false })], [desk("mac-a", { controls: "view" })], [desk("mac-a", { projects: [] })]]) {
      const steps = new LocalSteps({ pollMs: 1 });
      const { io, sent } = fakeIo(devices, () => ({ status: "done", result: { result: "x" } }));
      steps.attach(io);
      expect(await steps.run({ userId: "u1", bit: { name: "Ada", repo: "acme/site" }, name: "computer_read_file", args: { path: "a.txt" }, signal: signal() })).toEqual({ error: NO_DEVICE });
      expect(sent).toEqual([]);
    }
    // Not attached (no code relay on this server) answers the same.
    expect(await new LocalSteps().run({ userId: "u1", bit: { name: "Ada", repo: "acme/site" }, name: "computer_read_file", args: {}, signal: signal() })).toEqual({ error: NO_DEVICE });
  });

  it("names the project by folder name; asks for one when the bit has no repository", async () => {
    const steps = new LocalSteps({ pollMs: 1 });
    const { io, sent } = fakeIo([desk("mac-a")], () => ({ status: "done", result: { result: "ok" } }));
    steps.attach(io);
    expect((await steps.run({ userId: "u1", bit: { name: "Ada", repo: null }, name: "computer_git_status", args: {}, signal: signal() })).error).toMatch(/Name the project/);
    expect(await steps.run({ userId: "u1", bit: { name: "Ada", repo: null }, name: "computer_git_status", args: { project: "Site" }, signal: signal() })).toEqual({ result: "ok", where: "desktop" });
    expect(sent[0].args.args).toEqual({});
  });

  it("the desktop's mode asks: the step comes back refused with its message (not run there)", async () => {
    const steps = new LocalSteps({ pollMs: 1 });
    const { io } = fakeIo([desk("mac-a")], () => ({ status: "failed", error: "needs_approval", message: "This desktop runs the project in Manual, which asks before this step (edit), so it didn't run. Ask your owner to approve it in the desktop app." }));
    steps.attach(io);
    const a = await steps.run({ userId: "u1", bit: { name: "Ada", repo: "acme/site" }, name: "computer_write_file", args: { path: "b.txt", content: "two" }, signal: signal() });
    expect(a.error).toMatch(/Manual, which asks/);
    expect(a.result).toBeUndefined();
  });

  it("waits at most its limit for an answer", async () => {
    let t = 0;
    const steps = new LocalSteps({ pollMs: 1, waitMs: 5, now: () => (t += 2) });
    const { io } = fakeIo([desk("mac-a")], () => ({ status: "pending" }));
    steps.attach(io);
    expect((await steps.run({ userId: "u1", bit: { name: "Ada", repo: "acme/site" }, name: "computer_read_file", args: { path: "a.txt" }, signal: signal() })).error).toMatch(/didn't answer within/);
  });

  it("offers computer_* tools with a project argument", () => {
    const names = computerToolSchemas("acme/site").map((s) => s.function.name);
    expect(names).toContain("computer_read_file");
    expect(names).toContain("computer_run_shell");
    expect(computerToolSchemas(null)[0].function.parameters.required).toContain("project");
  });
});

type Turn = Array<ChatPiece>;
function fakeInference(turns: Turn[], seen: string[] = []): CloudInference {
  return {
    async open() {
      return {
        where: "Fake model",
        backend: async function* (req) {
          seen.push(String(req.messages.at(-1)?.content ?? ""));
          for (const p of turns.shift() ?? [{ delta: "Done." }, { done: true, cSatsSpent: 0 }]) yield p;
        },
      };
    },
  };
}

async function runOnce(io: LocalStepIo | null, turns: Turn[]) {
  const store = new MemoryCloudBotStore();
  const secrets = new BotSecrets(Buffer.alloc(32, 3));
  const local = new LocalSteps({ pollMs: 1 });
  if (io) local.attach(io);
  const seen: string[] = [];
  const runner = new CloudBotRunner({ store, secrets, inference: fakeInference(turns, seen), now, limits: { concurrency: 2, maxPerAccount: 2 }, local, accountGithubToken: async () => null });
  const svc = new CloudBotService({ store, secrets, runner, now, rate: { createsPerHour: 100, messagesPerMinute: 100 } });
  const created = await svc.create("u1", "req-steps-0001", { name: "Ada", web: false, github: { repo: "acme/site" } } as any);
  await svc.command("u1", created.body.botId as string, "message", { content: "What's in a.txt on my computer?" });
  await runner.tick();
  await runner.idle();
  return { store, seen };
}

describe("a cloud bit's run with a step on a connected desktop", () => {
  const readStep: Turn[] = [
    [{ toolCalls: [{ function: { name: "computer_read_file", arguments: { path: "a.txt" } } }] as any }, { done: true }],
    [{ delta: "It says one." }, { done: true, cSatsSpent: 0.2 }],
  ];

  it("delegates the step, returns its result to the cloud run, and notes where the reply ran", async () => {
    const { io, sent } = fakeIo([desk("mac-a")], () => ({ status: "done", result: { result: "1\tone" } }));
    const { store, seen } = await runOnce(io, readStep.map((t) => [...t]));
    expect(sent).toHaveLength(1);
    expect(seen.at(-1)).toContain("1\tone");
    const reply = store.messages.at(-1)!;
    expect(reply).toMatchObject({ role: "assistant", content: "It says one." });
    expect(reply.meta).toMatchObject({ ranIn: "cloud", desktopSteps: 1, status: "done" });
    expect(store.runs[0]).toMatchObject({ status: "done", cSats: 0.2 });
  });

  it("no desktop: the step fails gracefully and the run still finishes", async () => {
    const { store, seen } = await runOnce(fakeIo([], () => ({ status: "done" })).io, readStep.map((t) => [...t]));
    expect(seen.at(-1)).toContain("No connected desktop app or terminal");
    expect(store.messages.at(-1)).toMatchObject({ role: "assistant", content: "It says one." });
    expect(store.messages.at(-1)!.meta).not.toHaveProperty("desktopSteps");
    expect(store.runs[0].status).toBe("done");
  });
});
