# CLAUDE.md

## Start of every session: find the work in flight
Several agents (EdgeCoder sessions on the Mac and phone, Claude Code sessions, helpers) work on this repo at once, often from different checkouts and machines. The local tree only shows your own branch. Before planning or answering "what's next":
- `gh pr list --state open` and `git log origin/main --oneline -20`: open work and what just landed.
- `gh run list --limit 10`: releases and deploys running now.
- Read the PR bodies that touch what you're about to change. Never conclude "no other open work" from `git status` or the absence of PLAN.md.
- Summarize what's in flight in a few lines before acting, and build on it rather than redoing it.
While working: push a branch and open a **draft PR as soon as work starts**, and keep its body current (what's done, what's next, what's blocked), so the next session can pick it up. A long wait (CI, deploys) is a background job or a check you repeat later, not a loop in one shell call (shell calls time out).

## Testing on the owner's machines: keep out of his app
Sessions, chats and bits you create while testing show up in the owner's EdgeCoder app as if they were his. When you run `edgecoder code`, the IDE server or agents locally:
- set `EDGECODER_SESSIONS_DIR` (and a temporary `HOME`-relative config if the command supports it) to a folder in your scratchpad, and use a test project folder there;
- never create sessions, chats or bits through the owner's running app (its IDE server on port 4304 or its token in `~/.edgecoder/ide-token`) unless he asked for that run;
- clean up what you created before you finish.

## Agent harness (Claude Code hooks)
Ported from mustang-ops. Hooks live in `.claude/hooks/` (Python 3 stdlib only) and are wired in `.claude/settings.json`; per-repo values are in `.claude/harness.json`.
- **PreToolUse** (`guard_paths.py`): edits to protected paths (`.claude/settings.json`, `.claude/harness.json`, `.claude/hooks/**`, `.github/workflows/**`, `**/migrations/**`, `package-lock.json`, `**/package-lock.json`, `**/Cargo.lock`, …) and generated paths are refused. Changing them needs the owner's explicit approval.
- **PostToolUse** (`format_file.py`): runs `(no formatter)` then `: {file}; npx --no-install tsc --noEmit -p tsconfig.json` on each edited file matching ['src/**/*.ts']; a lint failure is fed back to fix.
- **Stop** (`stop_tests.py`): runs `npm test` when the tree is dirty and blocks finishing while it fails. CI is still the full gate.
- For multi-session work, copy `.claude/templates/PLAN.md` to the repo root and fill it in.
