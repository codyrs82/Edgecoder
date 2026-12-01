// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import type { ToolRunnerDeps } from "./agent-loop.js";
import type { ToolName } from "./tool-types.js";
import { RAW_AFTER_DIGEST, renderDigest, smallFixNudge, truncateMiddle, type FailureDigest } from "../../common/failure-digest.js";

/**
 * Shows a tool call's result (a command's output, or the result or error) and gives the text for
 * the model; `denied`: what the sandbox blocked when a sandboxed command failed (sandbox.ts).
 *
 * A failed command with a failure digest (docs/failure-digest.md): the model reads the digest and
 * the small-fix nudge first, then the raw output cut to its head and tail; the app gets the digest
 * on the shell_output event and keeps the full output. `opts.autoRerun`: the loop re-runs the
 * command after the fix (it ran without asking), so the nudge says so.
 */
export function reportToolResult(
  d: Pick<ToolRunnerDeps, "sendEvent" | "shellHint" | "failureDigest">,
  callId: string,
  tool: ToolName,
  args: Record<string, unknown>,
  result: { result?: string; error?: string },
  opts: { autoRerun?: boolean } = {},
): { text: string; denied: string | null } {
  let hint: string | null = null;
  let denied: string | null = null;
  let digest: FailureDigest | null = null;
  if (tool === "run_shell" && result.result) {
    try {
      const shell = JSON.parse(result.result) as { stdout: string; stderr: string; exit_code: number; sandboxed?: boolean; sandbox_denied?: string; timed_out?: boolean; note?: string };
      denied = typeof shell.sandbox_denied === "string" ? shell.sandbox_denied : null;
      // A command stopped at its timeout says so in what the app shows, too.
      const stderr = (shell.timed_out || (shell as { stopped?: boolean }).stopped) && shell.note ? [shell.stderr, shell.note].filter(Boolean).join("\n") : shell.stderr;
      // Not when the sandbox blocked it: that failure is about the sandbox, not the code.
      if (d.failureDigest && !denied && shell.exit_code !== 0) {
        try {
          digest = d.failureDigest(String(args.command ?? ""), `${shell.stdout ?? ""}\n${shell.stderr ?? ""}`, shell.exit_code, shell.timed_out === true);
        } catch {
          digest = null;
        }
      }
      d.sendEvent({
        type: "shell_output",
        id: callId,
        stdout: shell.stdout,
        stderr,
        exit_code: shell.exit_code,
        ...(shell.sandboxed ? { sandboxed: true as const } : {}),
        ...(denied ? { sandbox_denied: denied } : {}),
        ...(digest ? { digest: renderDigest(digest) } : {}),
      });
      if (d.shellHint) {
        try {
          hint = d.shellHint(String(args.command ?? ""), `${shell.stdout ?? ""}\n${shell.stderr ?? ""}`);
        } catch {
          hint = null;
        }
      }
      if (digest) {
        const raw = JSON.stringify({ ...shell, stdout: truncateMiddle(shell.stdout ?? "", RAW_AFTER_DIGEST), stderr: truncateMiddle(shell.stderr ?? "", RAW_AFTER_DIGEST) });
        const nudge = smallFixNudge(digest, { editTool: "edit_file", oldKey: "old_string", newKey: "new_string", rerun: opts.autoRerun === true });
        const text = `${renderDigest(digest)}\n${nudge}\n\nRaw output (cut to its head and tail):\n${raw}`;
        return { text: hint ? `${text}\n\n${hint}` : text, denied };
      }
    } catch {
      d.sendEvent({ type: "tool_result", id: callId, result: result.result, error: result.error });
    }
  } else {
    d.sendEvent({ type: "tool_result", id: callId, result: result.result, error: result.error });
  }
  if (result.error) return { text: `[Error]: ${result.error}`, denied };
  const text = result.result ?? "(no output)";
  return { text: hint ? `${text}\n\n${hint}` : text, denied };
}
