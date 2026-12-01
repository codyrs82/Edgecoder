// How a reply's tool events are laid out in the chat, like Claude Code's transcript: each call is
// one compact row (its output folded away), finished calls in a row fold further into one summary
// line ("Ran 3 commands ›"), and anything the user has to see stays out on its own: an approval
// card, a failed call, a running call, a plan, a diff, a cost check.

import { COST_CHECK_TOOL } from "./cost-check";
import { summarizeSteps, toolStepStatus, type StepStatus } from "./tool-steps";
import type { ToolEvent } from "./types";

/** A command's output (the shell_output event that answered a run_shell call). */
export interface ShellOutput {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  sandboxed?: boolean;
  sandboxDenied?: string;
  /** The failure digest (src/common/failure-digest.ts): where it failed and why, with the source lines. */
  digest?: string;
}

/** One tool call with what came back for it. */
export interface ToolStep {
  /** Stable key (the call's id). */
  key: string;
  call: ToolEvent;
  shell?: ShellOutput;
  status: StepStatus;
  /** Waiting for the user's Allow / Deny. */
  asking: boolean;
}

export type ToolItem =
  | { kind: "step"; key: string; step: ToolStep }
  | { kind: "group"; key: string; steps: ToolStep[]; summary: string; icon: GroupIcon }
  /** Shown as it is: a plan, a diff, a cost check. */
  | { kind: "event"; key: string; event: ToolEvent };

export type GroupIcon = "commands" | "web" | "files" | "steps";

function shellOf(e: ToolEvent): ShellOutput {
  return {
    stdout: e.stdout,
    stderr: e.stderr,
    exitCode: e.exit_code,
    ...(e.sandboxed === true ? { sandboxed: true } : {}),
    ...(e.sandbox_denied ? { sandboxDenied: e.sandbox_denied } : {}),
    ...(e.digest ? { digest: e.digest } : {}),
  };
}

/**
 * A step's state. A command that came back is done; a non-zero exit or a sandbox block counts as
 * failed, so it stays out of a group where it could be missed.
 */
export function stepStatus(call: ToolEvent, shell?: ShellOutput): StepStatus {
  const base = toolStepStatus(call);
  if (!shell || base === "failed" || base === "rejected") return base;
  return (shell.exitCode !== undefined && shell.exitCode !== 0) || shell.sandboxDenied ? "failed" : "completed";
}

/** Each tool call paired with its command output, in order; other events stay as they are. */
export function collect(events: ToolEvent[]): Array<ToolStep | { event: ToolEvent; key: string }> {
  const out: Array<ToolStep | { event: ToolEvent; key: string }> = [];
  const byId = new Map<string, number>();
  events.forEach((e, i) => {
    if (e.type === "tool_call" && e.tool !== COST_CHECK_TOOL) {
      const key = e.id || `call-${i}`;
      if (e.id) byId.set(e.id, out.length);
      out.push({ key, call: e, status: stepStatus(e), asking: false });
    } else if (e.type === "shell_output") {
      const at = e.id ? byId.get(e.id) : undefined;
      const step = at !== undefined ? (out[at] as ToolStep) : undefined;
      if (step && !step.shell) {
        step.shell = shellOf(e);
        step.status = stepStatus(step.call, step.shell);
      } else {
        // Output with no call before it: its own command row.
        const call: ToolEvent = { type: "tool_call", id: e.id, tool: "run_shell", args: e.command ? { command: e.command } : {} };
        const shell = shellOf(e);
        out.push({ key: `shell-${e.id ?? i}`, call, shell, status: stepStatus(call, shell), asking: false });
      }
    } else if (e.type === "tool_call" || e.type === "plan" || e.type === "diff") {
      out.push({ event: e, key: `${e.type}-${e.id ?? i}` });
    }
  });
  for (const s of out) if ("call" in s) s.asking = s.status === "pending" && s.call.requires_approval === true;
  return out;
}

/** A finished call that worked: the only kind that folds into a group. */
function quiet(s: ToolStep): boolean {
  return s.status === "completed" && !s.asking;
}

/** The group line's icon: all commands, all web, all file work, or a mix. */
export function groupIcon(steps: ToolStep[]): GroupIcon {
  const tools = steps.map((s) => s.call.tool ?? "");
  if (tools.every((t) => t === "run_shell")) return "commands";
  if (tools.every((t) => /^web_/.test(t))) return "web";
  if (tools.every((t) => /(read|write|edit)_file|list_directory|search_files|search_codebase/.test(t))) return "files";
  return "steps";
}

/**
 * The rows a reply's tool events show as. Two or more finished calls in a row become one group
 * (opened by clicking its summary); a running call, a failed or denied one, and an approval card
 * each get their own row; plans, diffs and cost checks break a group and show as they are.
 */
export function toolItems(events: ToolEvent[] | undefined): ToolItem[] {
  const items: ToolItem[] = [];
  let run: ToolStep[] = [];
  const flush = () => {
    if (run.length >= 2) {
      items.push({ kind: "group", key: `group-${run[0].key}`, steps: run, summary: summarizeSteps(run.map((s) => s.call)), icon: groupIcon(run) });
    } else if (run.length === 1) {
      items.push({ kind: "step", key: run[0].key, step: run[0] });
    }
    run = [];
  };
  for (const s of collect(events ?? [])) {
    if (!("call" in s)) {
      flush();
      items.push({ kind: "event", key: s.key, event: s.event });
    } else if (quiet(s)) {
      run.push(s);
    } else {
      flush();
      items.push({ kind: "step", key: s.key, step: s });
    }
  }
  flush();
  return items;
}
