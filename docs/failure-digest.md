# Failure digests and small fixes

When a command the coding agent runs fails (a test, a build, a typecheck, a crash), the agent gets
the exact place it failed first, fixes it with the smallest edit, and EdgeCoder re-runs the command
once to check. This applies to the Mac's Code engine (`edgecoder code`, the desktop's Code view and
Code chat) and to Code sessions in a cloud workspace.

## The digest

`src/common/failure-digest.ts` parses a failed command's output (stdout and stderr) into:

- the tool: `tsc`, `eslint`, `vitest`, `jest`, `pytest`, `go`, `cargo`, `gcc` (gcc/clang),
  `python` (tracebacks), `node` (stack traces) or `generic` (`file:line(:col): message` with an
  error word, or with a column);
- the faulting `file:line(:col)` and the message, plus up to four more places;
- the source lines around the faulting line (three on each side), read from the checkout.

Library and runtime frames (`node_modules`, `node:internal`, `site-packages`, the Rust and Go
standard libraries) are never the primary place; project files come first. Absolute paths under the
project become relative. Search commands (`grep`, `rg`, `git grep`, `cat`, …) never produce a digest,
and neither does a command that passed, timed out, or failed because the sandbox blocked it.

The model sees:

```
[Failure digest] `npx tsc --noEmit` failed (exit 2) · tsc
src/math.ts:5:14: TS2322: Type 'string' is not assignable to type 'number'.
  2 |   return a + b;
  3 | }
  4 |
> 5 | export const x: number = 'a';
    |              ^
Fix this with the smallest edit: edit_file on src/math.ts with an exact old_string/new_string that covers only the faulty line(s); read more of the file first only if the lines above aren't enough. EdgeCoder re-runs the same command after your edit.

Raw output (cut to its head and tail):
{"stdout": "…", "stderr": "…", "exit_code": 2}
```

The raw output stays available to the model, cut to 4,000 characters per stream (head and tail).
The app keeps the full output.

Source lines are read only from inside the project: never through a symlink that leaves it, never
`.git/` or tooling files, never credentials files (`.env`, keys, `.npmrc`, …). In the cloud they
are read through the workspace's `/v1/read`, which has the same limits.

## The automatic re-run

After a command fails with a digest, the next reply that edits a file successfully makes the agent
loop (`src/apps/ide/agent-loop.ts`, `autoFix`) re-run the same command with the same arguments
(its timeout included). The result is added to the reply's last tool result:
`[EdgeCoder re-ran \`npm test\` after your edit (automatic re-run 1/3)]: …`.

- **Never escalates.** The re-run goes through the same permission check as the model's own call
  (`makeToolRunner(...).unattended`): it runs only when the permission mode would run the command
  without asking. A command that would ask (Manual, Accept edits, a command outside the allowlist),
  one the mode refuses, one held by the web-page guard, or one the Auto sandbox blocks is not
  re-run, and not tried again that turn. Nobody is ever asked about an automatic re-run.
- **Plan mode never re-runs** (nothing is edited there either).
- **Capped**: at most 3 automatic re-runs of one command per turn. Past that the model is told to
  stop patching line by line and look at the failure more broadly.
- A result of the same command without a digest (it passes, or fails somewhere the parser can't
  place) ends the cycle.
- The nudge only promises the re-run when the failing command ran without asking.

In the cloud, commands run without asking only in Auto (Full access runs as Auto), so only Auto
sessions re-run.

Switches: `EDGECODER_FIX_RERUN=0` on the Mac and `CLOUD_WORKSPACES_FIX_RERUN=off` on the portal
turn the re-run off. Digests are shown either way.

## The fix model (optional, off by default)

With `EDGECODER_FIX_SMALL_MODEL=1` and a session (or Code chat) on **Auto** model selection, the
step right after a digest first goes to the session's worker model (default `auto`, which sizes the
job: a short prompt with one tool lands on a small model). It sees only a short fix prompt and the
digest, and is offered only `edit_file`. Its edit joins the conversation as the agent's own call
(same permission check and checkpoint), and the automatic re-run follows. If it makes no edit, or
two of its fixes fail (the re-run fails again), the session's model takes over for the rest of the
turn. Native tool calling only; text-mode models skip it. Pricing is unchanged: the call is billed
as any worker call. Not available in cloud workspaces.

How to evaluate it: run the same set of small broken-build or failing-test tasks (a type error, an
off-by-one, a wrong import) in Auto with and without the flag, and compare per turn: the cSats spent
(the turn's usage), the number of model calls until the re-run passes, and how often the session
model had to take over (the status line "A smaller model is making the fix…" followed by a failing
re-run). Turn it on by default only if cost drops without more failed fixes.
