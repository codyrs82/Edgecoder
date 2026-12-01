// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * One step of a cloud bit's run on this computer (the code relay's `run_step`, src/common/code-relay.ts).
 *
 * A cloud bit runs on EdgeCoder's servers; when it needs a computer (a file in the user's project,
 * a local command), the portal picks one of the account's connected desktops that has the project
 * (src/portal/run-routing.ts pickRunner) and sends the step here. It runs in that project only:
 *
 *   - the project is named by its opaque projectId and must be trusted and open to the phone and the
 *     web (workspace-trust.ts), like a session the phone starts;
 *   - the decision is this computer's: the project's mode here (permissions.ts defaultMode) under the
 *     remote rules (sessions.ts remoteToolDecision): no "always allow" rule and no Auto safe class
 *     runs a command; only read-only commands run; edits inside the project follow the mode; anything
 *     outside the project is refused;
 *   - what the mode would ask about is NOT run: there is no one at this desktop to approve it, so the
 *     bit is told to ask its owner (no silent bypass), and nothing an approval would cover is done;
 *   - paths are relative to the project and the tool executor refuses any that leave it; the folder
 *     and the home folder are scrubbed from the answer.
 */

import { statSync } from "node:fs";
import { z } from "zod";
import { CODE_STEP_TOOLS, codeStepArgsSchema } from "../../common/code-relay.js";
import type { ToolName } from "./tool-types.js";
import type { Decision } from "./permission-policy.js";
import { defaultMode, type PermissionMode, type ProjectPermissions } from "./permissions.js";
import { remoteToolDecision } from "./sessions.js";
import { ToolExecutor, type ToolResult } from "./tool-executor.js";
import { isProjectOpenToPhone, trustedRootForId } from "./workspace-trust.js";
import type { CodeRemoteOutcome } from "./code-remote.js";

/** A step's answer, as the cloud run reads it. */
export const MAX_STEP_RESULT_CHARS = 24_000;
/** A step's own wall-clock limit here (the portal waits a little longer). */
export const STEP_TIMEOUT_MS = 60_000;

export const runStepCommandSchema = z
  .object({ requestedBy: z.string().min(1).max(160), action: z.literal("run_step"), projectId: z.string().regex(/^[0-9a-f]{16}$/), tool: z.enum(CODE_STEP_TOOLS), args: codeStepArgsSchema, bit: z.string().trim().min(1).max(60) })
  .strict();
export type RunStepCommand = z.infer<typeof runStepCommandSchema>;

export interface RunStepDeps {
  machineSalt: () => string;
  /** Removes the project folder and the home folder from text that leaves (code-remote.ts scrubPaths). */
  scrub: (text: string, root: string) => string;
  /** The project's "always" answers here (only for its mode: the remote rules use no rule). */
  permissions?: { get(root: string): ProjectPermissions };
  /** The mode this computer runs the project in (default: permissions.ts defaultMode). */
  modeFor?: (root: string, perms?: ProjectPermissions) => PermissionMode;
  branch?: (root: string) => string | null;
  /** Tests: run the tool without a real executor. */
  execute?: (root: string, tool: ToolName, args: Record<string, unknown>, decision: Decision) => Promise<ToolResult>;
  timeoutMs?: number;
  log?: (msg: string) => void;
}

const MODE_NAMES: Record<string, string> = { ask: "Manual", "auto-edits": "Accept edits", plan: "Plan", auto: "Auto", full: "Full access" };

/** Runs one step (already checked to be this computer's account); never throws. */
export async function runRemoteStep(cmd: RunStepCommand, deps: RunStepDeps): Promise<CodeRemoteOutcome> {
  const scrubPaths = deps.scrub;
  const root = trustedRootForId(cmd.projectId, deps.machineSalt());
  let isDir = false;
  try {
    isDir = !!root && statSync(root).isDirectory();
  } catch {
    isDir = false;
  }
  if (!root || !isDir || !isProjectOpenToPhone(root)) return { status: "refused", error: "no_such_project", message: "That project isn't open to EdgeCoder on this desktop." };
  const perms = deps.permissions?.get(root);
  const mode = (deps.modeFor ?? defaultMode)(root, perms);
  const tool = cmd.tool as ToolName;
  const args = cmd.args as Record<string, unknown>;
  const decision = remoteToolDecision(mode, root, tool, args, () => deps.branch?.(root) ?? null, "a cloud bit");
  deps.log?.(`cloud bit step: ${cmd.tool} for ${cmd.bit} (${decision.action})`);
  if (decision.action === "refuse") return { status: "refused", error: "step_refused", message: scrubPaths(decision.reason, root).slice(0, 300) };
  if (decision.action === "ask") {
    return {
      status: "refused",
      error: "needs_approval",
      message: `This desktop runs the project in ${MODE_NAMES[mode] ?? mode}, which asks before this step (${scrubPaths(decision.reason, root).slice(0, 160)}), so it didn't run. Ask your owner to approve it in the desktop app.`,
    };
  }
  const run = deps.execute ?? ((r: string, t: ToolName, a: Record<string, unknown>, d: Decision) => new ToolExecutor(r).execute(t, a, { sandbox: d.sandbox === true }));
  let timer: NodeJS.Timeout | undefined;
  try {
    const out = await Promise.race([
      run(root, tool, args, decision),
      new Promise<ToolResult>((resolve) => {
        timer = setTimeout(() => resolve({ error: `The step took longer than ${Math.round((deps.timeoutMs ?? STEP_TIMEOUT_MS) / 1000)} s.` }), deps.timeoutMs ?? STEP_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
    if (out.error) return { status: "done", data: { error: scrubPaths(out.error, root).slice(0, 2_000) } };
    const text = scrubPaths(out.result ?? "", root);
    return { status: "done", data: { result: text.length > MAX_STEP_RESULT_CHARS ? `${text.slice(0, MAX_STEP_RESULT_CHARS)}\n[cut: ${text.length - MAX_STEP_RESULT_CHARS} more characters]` : text } };
  } catch (err) {
    return { status: "failed", error: "step_failed", message: scrubPaths(String((err as Error)?.message ?? err), root).slice(0, 300) };
  } finally {
    clearTimeout(timer);
  }
}
