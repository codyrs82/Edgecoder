// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * A cloud bit's step that needs a computer (owner, 2026-12-01): the bit runs in the cloud, and a step
 * that needs the user's files or local tools runs on one of the account's connected desktop apps or
 * terminals, picked by the one routing rule (run-routing.ts pickRunner: the device must have the
 * project; then the one with the folder, most recently active first). It travels over the existing
 * code relay as `run_step` (src/common/code-relay.ts) and the desktop runs it under its own mode for
 * that project (src/apps/ide/code-remote-step.ts): what its mode would ask is not run.
 *
 * The bit names the project (`project`: its folder name, or owner/repo), or its GitHub repository
 * picks it. No connected desktop with that project: the step fails with a short message the bit can
 * act on, and nothing else changes. Each step waits at most STEP_WAIT_MS (and stops with the run).
 * Steps cost no cSats; the run's budget and limits are unchanged.
 */

import type { ToolSchema } from "../../apps/ide/agent-loop.js";
import { TOOL_DEFINITIONS } from "../../apps/ide/tool-types.js";
import { CODE_STEP_TOOLS, codeStepArgsSchema, type CodeStepTool } from "../../common/code-relay.js";
import { pickRunner } from "../run-routing.js";

/** The model's names for the steps: computer_read_file, computer_run_shell, … */
export const COMPUTER_PREFIX = "computer_";
export const isComputerTool = (name: string): boolean => name.startsWith(COMPUTER_PREFIX) && (CODE_STEP_TOOLS as readonly string[]).includes(name.slice(COMPUTER_PREFIX.length));
/** Steps that change something (refused after a web page was read in the same run, like GitHub writes). */
export const COMPUTER_WRITE_TOOLS: ReadonlySet<string> = new Set(["computer_write_file", "computer_edit_file", "computer_run_shell"]);

/** How long a run waits for one step (the desktop stops its own at 60 s). */
export const STEP_WAIT_MS = 90_000;
const POLL_MS = 1_000;

export const NO_DEVICE = "No connected desktop app or terminal has that project open to EdgeCoder, so this step can't run now. Go on without it, or ask your owner to open the project in the desktop app.";
export const NO_PROJECT = "Name the project for this step (project: its folder name, or owner/repo).";

/** One of the account's desktops as the code relay shows it (routes/code.ts codeMachineView). */
export interface StepDevice {
  agentId: string;
  online: boolean;
  controls: "off" | "view" | "on";
  updatedAtMs: number;
  projects: Array<{ projectId: string; name?: string; remote?: string }>;
}

export interface LocalStepIo {
  devices(userId: string): Promise<StepDevice[]>;
  /** Sends a run_step command; 2xx with a commandId, or an error status. */
  send(userId: string, agentId: string, args: { projectId: string; tool: CodeStepTool; args: Record<string, unknown>; bit: string }): Promise<{ status: number; body: any }>;
  /** A command's state, as GET /portal/api/code/commands/:id answers it (null: unknown yet). */
  state(userId: string, commandId: string): Promise<{ status: "pending" | "done" | "failed" | "expired"; result?: any; error?: string; message?: string } | null>;
}

export interface StepRequest {
  userId: string;
  bit: { name: string; repo: string | null };
  /** computer_<tool> */
  name: string;
  args: Record<string, unknown>;
  signal: AbortSignal;
}

export interface StepAnswer {
  result?: string;
  error?: string;
  /** Where it ran: a connected desktop (never its name). */
  where?: "desktop";
}

/** The computer_* tools for the model, from the desktop's own tool definitions, each with `project`. */
export function computerToolSchemas(repo: string | null): ToolSchema[] {
  return CODE_STEP_TOOLS.map((tool) => {
    const def = TOOL_DEFINITIONS.find((d) => d.name === tool);
    const properties: Record<string, { type: string; description: string }> = {
      project: { type: "string", description: repo ? `The project on the desktop: its folder name or owner/repo (default: ${repo}).` : "The project on the desktop: its folder name, or owner/repo." },
    };
    const required: string[] = repo ? [] : ["project"];
    for (const [k, v] of Object.entries(def?.parameters ?? {})) {
      properties[k] = { type: v.type, description: v.description.replace(/Absolute or workspace-relative/i, "Project-relative") };
      if (v.required) required.push(k);
    }
    return {
      type: "function" as const,
      function: {
        name: `${COMPUTER_PREFIX}${tool}`,
        description: `On the user's connected desktop, in one of their projects: ${def?.description ?? tool} Runs only if the desktop's permission mode for that project allows it without asking.`,
        parameters: { type: "object", properties, required },
      },
    };
  });
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
  });

export class LocalSteps {
  private io: LocalStepIo | null = null;

  constructor(private readonly opts: { waitMs?: number; pollMs?: number; now?: () => number } = {}) {}

  /** The code routes attach the relay (routes/code.ts). */
  attach(io: LocalStepIo): void {
    this.io = io;
  }

  get available(): boolean {
    return !!this.io;
  }

  private now() {
    return this.opts.now?.() ?? Date.now();
  }

  /** Runs one computer_* step on the connected desktop that pickRunner chooses; never throws. */
  async run(req: StepRequest): Promise<StepAnswer> {
    if (!this.io) return { error: NO_DEVICE };
    const tool = req.name.slice(COMPUTER_PREFIX.length) as CodeStepTool;
    if (!isComputerTool(req.name)) return { error: `${req.name} isn't a step a desktop can run.` };
    const { project, ...rest } = req.args;
    const want = (typeof project === "string" && project.trim() ? project.trim() : req.bit.repo ?? "").toLowerCase();
    if (!want) return { error: NO_PROJECT };
    const parsed = codeStepArgsSchema.safeParse(rest);
    if (!parsed.success) return { error: `Bad arguments for ${req.name}: ${parsed.error.issues[0]?.message ?? "invalid"}.` };
    let devices: StepDevice[];
    try {
      devices = await this.io.devices(req.userId);
    } catch {
      return { error: NO_DEVICE };
    }
    const projectOn = (d: StepDevice) => d.projects.find((p) => p.name?.toLowerCase() === want || p.remote?.toLowerCase() === want);
    const decision = pickRunner({
      devices: devices.map((d) => ({ agentId: d.agentId, connected: d.online && d.controls === "on", lastActiveMs: d.updatedAtMs || null, hasFolder: !!projectOn(d) })),
      needsLocal: true,
      folderRequired: true,
      cloudAvailable: true,
    });
    if (decision.where !== "desktop") return { error: NO_DEVICE };
    const target = devices.find((d) => d.agentId === decision.agentId)!;
    const projectId = projectOn(target)!.projectId;
    const sent = await this.io.send(req.userId, target.agentId, { projectId, tool, args: parsed.data, bit: req.bit.name.slice(0, 60) || "Bit" }).catch(() => ({ status: 502, body: {} }));
    const commandId = sent.status >= 200 && sent.status < 300 && typeof sent.body?.commandId === "string" ? (sent.body.commandId as string) : null;
    if (!commandId) {
      if (sent.status === 400) return { error: "The desktop app is too old to run steps for cloud bits. Ask your owner to update it." };
      return { error: NO_DEVICE };
    }
    const until = this.now() + (this.opts.waitMs ?? STEP_WAIT_MS);
    while (!req.signal.aborted && this.now() < until) {
      await sleep(this.opts.pollMs ?? POLL_MS, req.signal);
      if (req.signal.aborted) break;
      const st = await this.io.state(req.userId, commandId).catch(() => null);
      if (!st || st.status === "pending") continue;
      if (st.status === "expired") return { error: "The desktop didn't answer in time; the step may not have run." };
      if (st.status === "failed") {
        if (st.error === "needs_approval" || st.error === "step_refused") return { error: st.message || "The desktop's permission mode didn't allow this step.", where: "desktop" };
        if (st.error === "invalid_request" || st.error === "malformed") return { error: "The desktop app is too old to run steps for cloud bits. Ask your owner to update it." };
        return { error: st.message || "The step failed on the desktop." };
      }
      const r = st.result ?? {};
      if (typeof r.error === "string") return { error: r.error, where: "desktop" };
      return { result: typeof r.result === "string" ? r.result : "(no output)", where: "desktop" };
    }
    return { error: req.signal.aborted ? "Stopped." : `The desktop didn't answer within ${Math.round((this.opts.waitMs ?? STEP_WAIT_MS) / 1000)} s; the step may still finish there.` };
  }
}
