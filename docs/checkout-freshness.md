# Checkout freshness and session checkpoints

Two things keep a Code chat or session from reasoning over old code or losing its work:

- **Freshness**: before every new message the agent knows whether the checkout is current, and
  fast-forwards it when that's safe (`src/apps/ide/checkout-freshness.ts`).
- **Session checkpoints**: after each turn that changed files, the working tree is recorded on a
  hidden ref the session can restore from (`src/apps/ide/session-checkpoints.ts`).

Both run in the IDE provider for desktop Code chats (`POST /v1/ide/chat`) and hub sessions (the
terminal, the phone and the web: `sessions.ts` `TurnEnv.checkout`).

## Freshness

Before the model's first call of each turn:

1. `git fetch --no-tags <remote>` for the branch's remote (or `origin`), 15 s timeout, no prompts
   (`GIT_TERMINAL_PROMPT=0`). A failed fetch is fine: the counts use the last
   fetched remote refs and the note says so. One check per folder answers for a minute.
2. The base is the branch's upstream; without one (or on a detached HEAD) it is the remote's
   default branch (`refs/remotes/origin/HEAD`, else `main` or `master`).
3. `git rev-list --left-right --count HEAD...<base>` gives ahead/behind; uncommitted changes to
   tracked files make the checkout dirty (untracked files don't).

Behind, and all of these hold: on a branch, nothing ahead, not dirty, the branch has an upstream
or is the default branch, no other turn is working in the folder, and **Keep the checkout
current** is on (default): `git merge --ff-only <base>`. The reply gets one line ("Updated to
origin/main (421 new commits)"; a session also records it as a note) and the model is told the
files are current.

Otherwise nothing is touched. The model's context says how far behind the checkout is and why it
wasn't updated, and asks it to start its reply by saying so and what it will do (pull once it's
safe, or work from the remote branch in a separate worktree, or ask). Up to date, the note is the
same words every turn ("Checkout: feature-x is up to date with origin/feature-x."), with no "fetched
just now" or count of local commits, so the system prompt doesn't change between turns
([prompt-cache-affinity.md](prompt-cache-affinity.md)). The IDE prompt's rules 12-14
back this up: check the checkout first, work on a branch and commit progress, never `git stash`.

The project line shows "N commits behind origin/main · Update" on the Mac (`CheckoutLine.svelte`),
the web and the iPhone (the session summary's `checkout`, from the last check; refreshed in the
background at most every 5 minutes). Update is the same safe fast-forward, refused with the reason.

| Route | |
| --- | --- |
| `GET /v1/ide/checkout[?refresh=1]` | the open project's freshness and `blocker` |
| `POST /v1/ide/checkout/update` | fast-forward now (409 `not_updated` with the reason) |
| `GET/POST /v1/ide/checkout/settings` | `{autoUpdate}` (`project: true` sets it for the open project only) |
| remote `update_checkout` `{sessionId}` | the same from the phone or web (`checkoutActions: true` Macs) |

The setting lives in `checkout.json` beside `permissions.json` (`~/.edgecoder/`).

## Session checkpoints

After a turn that wrote files or ran a command:

1. Copy the real index to a temp file (for its stat cache) and, with `GIT_INDEX_FILE` pointing at
   the copy, `git add -A` and `git write-tree`. `.gitignore` is respected. The user's index,
   working tree, branch and stash list are never touched.
2. If the tree equals HEAD's or the session's latest checkpoint, nothing is recorded.
3. Otherwise `git commit-tree` (parent HEAD, author "EdgeCoder") and `git update-ref`
   `refs/edgecoder/sessions/<session>/<turn>` and `…/latest`. The last 50 turn refs are kept.
4. A bundle of `…/latest` with only what the remote-tracking refs don't have is written to
   `~/.edgecoder/session-checkpoints/<session>.bundle` (skipped without remotes or past 50 MB), so
   the work survives the folder being deleted and cloned again.

The session key is the desktop chat's id (a session mirroring a desktop chat uses the chat's id,
so both see the same checkpoints) or the session id. Nothing is pushed.

**Restore session changes** shows when files of the latest checkpoint are neither in the working
tree nor in HEAD as the checkpoint has them. Restoring applies the checkpoint's diff for just
those files with `git apply` (working tree only), all or nothing; if they changed since, nothing
changes and the message names the ref (`git diff HEAD refs/edgecoder/sessions/<session>/latest`).
After a re-clone the ref is fetched back from the bundle first.

| Route | |
| --- | --- |
| `GET /v1/ide/session-checkpoint?session=<id>` | latest checkpoint, its files and the `missing` ones |
| `POST /v1/ide/session-checkpoint/restore {session}` | put the missing files back |
| remote `restore_changes` `{sessionId}` | the same from the phone or web |
