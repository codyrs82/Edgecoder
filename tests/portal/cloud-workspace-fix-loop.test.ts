import { describe, expect, it } from "vitest";
import type { ChatBackend, ChatPiece } from "../../src/inference-api/types.js";
import { cloudFailureDigest, runCloudTurn } from "../../src/portal/cloud-workspaces/agent.js";
import { FAILURE_DIGEST_HEADER } from "../../src/common/failure-digest.js";

const SRC = ["export function add(a, b) {", "  return a - b;", "}"];
const FAIL = { exitCode: 1, stdout: "", stderr: "/workspace/repo/src/math.ts(2,3): error TS2322: Type 'string' is not assignable to type 'number'.", timedOut: false };
const PASS = { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };

function workspace(shell: Array<typeof FAIL>) {
  const sent: Array<Record<string, unknown>> = [];
  return {
    sent,
    call: async (route: string, body: Record<string, unknown>) => {
      sent.push({ route, ...body });
      if (route === "/v1/shell") return (shell.shift() ?? PASS) as never;
      if (route === "/v1/read") {
        const offset = Number(body.offset ?? 0);
        const limit = Number(body.limit ?? 2000);
        return { content: SRC.slice(offset, offset + limit).join("\n"), totalLines: SRC.length } as never;
      }
      if (route === "/v1/edit") return { path: body.path, replaced: 1 } as never;
      return {} as never;
    },
  };
}

function backend(turns: ChatPiece[][]): ChatBackend {
  return async function* () {
    for (const p of turns.shift() ?? [{ delta: "Done." }, { done: true }]) yield p as ChatPiece;
  } as ChatBackend;
}

const call = (name: string, args: Record<string, unknown>) => [{ toolCalls: [{ function: { name, arguments: args } }] } as ChatPiece, { done: true } as ChatPiece];

describe("cloud failure digest", () => {
  it("reads the lines around the fault through the workspace", async () => {
    const ws = workspace([]);
    const d = await cloudFailureDigest(ws, "npx tsc", FAIL);
    expect(d?.locations[0]).toMatchObject({ file: "src/math.ts", line: 2, col: 3 });
    expect(d?.context).toEqual({ start: 1, lines: SRC });
    expect(ws.sent).toEqual([{ route: "/v1/read", path: "src/math.ts", offset: 0, limit: 7 }]);
  });

  it("never reads a credentials file", async () => {
    const ws = workspace([]);
    const d = await cloudFailureDigest(ws, "node x.js", { exitCode: 1, stdout: "", stderr: "config/.env.local:1: error: bad line", timedOut: false });
    expect(d?.locations[0].file).toBe("config/.env.local");
    expect(ws.sent).toEqual([]);
  });
});

describe("a cloud turn: digest, fix, automatic re-run", () => {
  async function turn(mode: "auto" | "auto-edits", fixRerun = true) {
    const ws = workspace([FAIL, PASS]);
    const asked: string[] = [];
    const prompts: string[] = [];
    const turns = [call("run_shell", { command: "npx tsc --noEmit" }), call("edit_file", { path: "src/math.ts", oldText: "a - b", newText: "a + b" }), [{ delta: "Fixed." }, { done: true }] as ChatPiece[]];
    const b = backend(turns);
    const out = await runCloudTurn({
      history: [{ role: "user", content: "fix the build" }],
      mode,
      fullAccess: false,
      machineName: "M",
      repo: "acme/site",
      branch: "edgecoder/cloud/x",
      workspace: ws,
      backend: async function* (req, signal) {
        prompts.push(JSON.stringify(req.messages));
        yield* b(req, signal);
      },
      approve: async (c) => (asked.push(c.detail), true),
      check: async () => undefined,
      signal: new AbortController().signal,
      shell: true,
      fixRerun,
    });
    return { ws, asked, prompts, out };
  }

  it("in Auto: the model sees the digest first and the command re-runs after the edit", async () => {
    const { ws, prompts, out } = await turn("auto");
    expect(ws.sent.filter((s) => s.route === "/v1/shell")).toHaveLength(2);
    expect(prompts[1]).toContain(JSON.stringify(FAILURE_DIGEST_HEADER).slice(1, -1));
    expect(prompts[1]).toContain("edit_file on src/math.ts with an exact oldText/newText");
    expect(prompts[2]).toContain("automatic re-run 1/3");
    expect(out.text).toBe("Fixed.");
  });

  it("in Accept edits (commands ask): no automatic re-run", async () => {
    const { ws, asked } = await turn("auto-edits");
    expect(ws.sent.filter((s) => s.route === "/v1/shell")).toHaveLength(1);
    expect(asked).toEqual(["npx tsc --noEmit"]);
  });

  it("CLOUD_WORKSPACES_FIX_RERUN=off: no automatic re-run", async () => {
    const { ws } = await turn("auto", false);
    expect(ws.sent.filter((s) => s.route === "/v1/shell")).toHaveLength(1);
  });
});
