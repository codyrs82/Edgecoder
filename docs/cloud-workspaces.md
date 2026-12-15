# Cloud workspaces: bits and Code sessions keep going when the Mac is away

Status: Phase 1 (bits, no shell) is built behind `CLOUD_FAILOVER_ENABLED` (off by default).
Phase 2a (Code sessions in a cloud workspace, file tools and git) is built behind
`CLOUD_WORKSPACES_ENABLED` (off by default); Phase 2b (the sandboxed shell and package installs)
behind `CLOUD_WORKSPACES_SHELL` on top of it (off by default).

## The rule

A desktop bit or Code session runs on its Mac while the Mac is online. When the Mac has been away
for a grace period and there is work to do, the work continues in the cloud on EdgeCoder's servers,
on the same GitHub repository. Nothing says "offline". The status is always one of:

| State | Text | When |
| --- | --- | --- |
| `machine` | Desktop connected | The Mac is online and no cloud runner holds the lease. |
| `grace` | Continues in the cloud in 4 min | The Mac is away, less than the grace period, and the work can fail over. |
| `cloud` | Running in the cloud | A cloud runner holds the lease, or the grace period is over and the cloud is on duty. |
| `waiting` | Runs when its computer is back: this folder isn't on GitHub | A bit can't fail over; the reason is the part after the colon. A Code session never shows this: only a billing or abuse limit stops it, said as one line with the fix ("Add cSats to continue in the cloud."). |

The last-heard time stays as secondary detail ("last heard 14 h ago"). The server derives the status
(`src/portal/cloud-failover/logic.ts`, `runnerStatus`) and sends it as `runner` on every bit and Code
machine; the web, iOS and desktop show `runner.text` instead of composing their own.

Reasons a bit can't fail over, in the order they are checked:

A bit or session that can't continue in the cloud never just waits: its status is "Runs when its computer
is back: <reason>", it still opens from the web and the iPhone, and (Code sessions) messages sent meanwhile
are kept and sent to its Mac when it reconnects.

| Reason | Text after "Runs when its computer is back:" |
| --- | --- |
| Failover is off on the server (`CLOUD_FAILOVER_ENABLED`) | the cloud isn't on for this server |
| The account turned it off | cloud failover is off |
| The bit is paused | paused |
| The bit has no folder yet | it needs a folder |
| The Mac shares its bits read-only (`controls: view`) | it shares bits read-only |
| No GitHub remote (neither its repository nor its folder's `origin` is on github.com) | this folder isn't on GitHub |
| GitHub isn't connected on the account | connect GitHub to continue in the cloud |
| `PORTAL_BOT_SECRETS_KEY` is unset on the server | cloud GitHub isn't set up on this server |
| Today's cloud budget for this bit is spent | today's cloud budget is spent |

**Code sessions run in the cloud whenever their Mac is away** (owner, 2026-12-15). From the iPhone,
the web or another desktop, every turn of a session whose Mac is away runs in a cloud workspace after
at most the message grace period, and the reply streams back. Nothing about the session stops it:

- No GitHub connection, no GitHub remote, or a private repository that can't be cloned: the
  workspace clones the repository when it can (with the account's GitHub connection, or without one
  for a public repository) and otherwise runs **without the repository**, in an empty project, with
  the conversation so far. The reply's first line says so: "The repo isn't in the cloud yet, so this
  ran without its files. [Connect GitHub](…/portal/settings#profile) to work on it here." (or "this
  folder isn't on GitHub" when the Mac's folder has no GitHub remote). Once GitHub is connected, the
  next turn makes the workspace anew with the clone (unless it holds commits of its own).
- End-to-end encrypted: the sending device always seals the message with a one-time turn key
  (docs/chat-e2e.md, "Cloud turns"); the web sends a web turn. `CODE_E2E_ANYWHERE` is on unless set
  to `off`.
- Never synced: the first message starts the account's copy (sealed for an encrypted account).
- The account's failover switch (`state.enabled`) and the Mac's "Code from your phone" setting are
  about the Mac and bits; they don't stop a Code session's cloud turn.

Only these stop a cloud turn, each said as one line with its fix (the snapshot's `runner.text`, and
for encrypted sessions `session.e2eCloudBlock` / `session.e2eAway`); the message is kept and never spins:

| Reason | Line |
| --- | --- |
| Failover or workspaces off on the server | The cloud isn't on for this server. |
| The session's conversation belongs to another account | This session belongs to another account. |
| The email isn't verified | Verify your email to continue in the cloud. |
| A workspace charge found the wallet empty | Your cSats balance is spent; add cSats to continue. |
| The balance is under `CLOUD_WORKSPACES_MIN_BALANCE_CSATS` | Add cSats to continue in the cloud. |
| Today's session or account budget is spent | Today's cloud budget is spent; it resets at 00:00 UTC. |
| The account's other workspaces all have a turn running (idle ones are destroyed to make room, least recently used first) | Your other sessions are running in the cloud; send it again when one finishes. |
| `CLOUD_WORKSPACES_MAX_TOTAL` reached | The cloud is full right now; try again in a few minutes. |

Every Code session's transcript lives in the account, whatever started it (owner, 2026-12-02:
"These should be in the cloud and not on the machine alone"):

- A desktop Code chat's copy is the chat itself (the app syncs it, chat-cloud.ts). Every other session
  the account sees from its phone (started from the web, the iPhone, or a published terminal session)
  is sent by its Mac: the app relay (`src/apps/ide/app-relay-client.ts`) runs
  `session-account-sync.ts` after each ~2 s sync, which reads the session's transcript
  (`GET /v1/ide/code/remote/transcript`, paths scrubbed as for the phone) and upserts it into the
  conversation keyed by the session id (`PUT /portal/api/conversations/:id/sync`, source `editor`,
  meta `codeSession` with the model, mode, project name and branch). Message ids are the
  transcript's, so a resend adds nothing; the first run after an update backfills every session;
  what was sent is remembered in `<sessions dir>/account-sync.state`.
- These copies are marked `code_session` and stay out of the chat lists (the index and
  `GET /portal/api/conversations`); cloud sessions' new conversations too.
- End-to-end encrypted accounts: the provider has no key, so the portal refuses its plaintext copy
  (409 `e2e_required`) and the desktop app, which holds the key, sends the same copy sealed instead
  (`desktop/src/lib/session-e2e-sync.ts`; docs/chat-e2e.md, "Code sessions").

Opening a session never waits for its Mac. Clients read the account's copy first
(`GET /portal/api/code/sessions/:sessionId/account?agentId=`: the snapshot with its newest 50
messages and `more`; with `beforeId`, the page before that message), then, when the Mac is online,
its live snapshot (running turn, approvals) in the background, a few seconds at most. "Load earlier
messages" pages from the account's copy. A relayed `snapshot`/`messages` read that a connected Mac
hasn't answered in 3 s is answered from the account's copy too.

Settings (title, model, mode) changed while the Mac is away are written to the account's copy at
once (the snapshot shows them, with `settingsPending`) and kept in the failover row
(`codeSettings`); the sweep sends them to the Mac as one `settings` command when it's back (it runs
with failover off too). Cloud turns use the new mode meanwhile. For an end-to-end encrypted session
the title is accepted only sealed (`e2eTitle`) and is applied by the Mac's app; the model and mode
work as above (docs/chat-e2e.md, "Code sessions").

A plain message a limit stops is added to the conversation with the limit's line and "Your message
is kept." and kept in the account's failover row (`codeQueue[...].forMac`): the sweep runs it in the
cloud once the limit is lifted, or sends it to the Mac as one message if the Mac reconnects first.
An end-to-end encrypted session's message is sealed on the device that sends it, always with a
one-time turn key and the history opened there (snapshot `session.e2eCloud`, set for every away
session), and the cloud runs that turn with everything it stores sealed (docs/chat-e2e.md, "Cloud
turns"). The sealed copy is also kept for the Mac (`codeE2E`) in case it's back first; a turn the
cloud runs clears it, so it never runs twice. While a limit stops it, the turn waits with its key
in memory on that portal machine (10 minutes) and runs on the sweep once the limit is lifted; past
that the device sends it again. A plaintext message for such a session is refused with 409 `e2e`
(only a device with the key, or the web as a web turn, can send one). Any
other command for an away Mac is refused at once ("That computer is away; this can run once it's
back online.") instead of trying every coordinator.

## Failover trigger

- **Away.** The Mac's last bot or Code report is older than `BOTS_STALE_MS` (5 min) or its
  coordinator connection is gone. The grace period starts at the last report:
  `CLOUD_FAILOVER_GRACE_MINUTES` (default 10) for scheduled work, `CLOUD_FAILOVER_MESSAGE_GRACE_MINUTES`
  (default 2, never longer than the other) once someone sent the bit a message from the web or the
  phone. The status countdown uses whichever applies.
- **Work.** Failover happens only when there is something to do: the bit's next run (schedule,
  check-in, start or follow-up from its last report) is due and the grace period is over, or someone
  sent it a message and the message grace period is over. A message sent earlier is kept and runs
  when it ends. A Mac that's simply asleep with nothing due costs nothing.
- **Switch.** Everyone gets failover once the server flag is on; the account can turn it off in web
  and desktop Settings ("Continue in the cloud", `GET/PUT /portal/api/cloud-failover`).
- **Sweep.** Every portal instance runs the sweep every 30 s for accounts with a failover row
  (`cloudfailover:<userId>` in `portal_onboarding`, a keyed JSON row; no schema change). The row is
  created the first time the account's bits are listed with the flag on; the account can turn
  failover off (`PUT /portal/api/cloud-failover {enabled: false}`).

## The lease: one runner at a time

Each bit has at most one lease, in the account's failover row, written with compare-and-set on the
row's version (so two portal instances can't both take it):

```
{ holder: "cloud", epoch, sinceMs, untilMs, shadowBotId, machineName, nextDueMs, handback? }
```

- **Cloud takes it** only while the Mac is away, past the grace period, with work due. The epoch is
  the account's counter plus one. The lease lasts `untilMs` (3 min) and the sweep renews it while
  the Mac stays away.
- **The cloud never starts a run without the lease**, and the cloud bit runtime already allows one
  running run per bit (partial unique index).
- **The Mac comes back.** The sweep sees it online and hands back:
  1. Macs that support it (snapshot feature `cloud_handback`) get `cloud_handback {state: "hold",
     epoch, untilMs}` while a cloud run is still going: the Mac holds that bit's schedule, check-ins,
     follow-ups and GitHub triggers (messages typed on the Mac still run: the user is there).
  2. When no cloud run is going, the Mac gets `cloud_handback {state: "release", epoch, messages}`:
     it appends "Continued in the cloud while <Mac> was away" and the cloud's messages to the bit's
     conversation, clears the hold and catches up on held triggers. An epoch it already imported is
     ignored, so a resend can't duplicate messages. Then the lease is deleted.
     Macs with the snapshot feature `cloud_branch` also get `branches`: the `edgecoder/cloud/*`
     branches the cloud's runs pushed (with their PR), from the run messages' `pullRequests`. The
     desktop then asks on that bit, with a one-line notice, "Continued in the cloud: pull its
     branch?". **Pull** (`POST /v1/ide/bots/:id/cloud-branch/pull`, desktop only) fetches the branch
     and checks it out in the bit's folder only when `git status` is clean; otherwise it lists what's
     uncommitted and offers **Open on GitHub**. **Not now** forgets the ask. Nothing pulls on its
     own. A coordinator that refuses the `branches` key (older build) gets the release without it.
  3. Older Macs: the cloud run is cancelled at once and the lease deleted. The cloud's messages stay
     visible on the web; the Mac's app needs an update to import them.
- **The portal goes away.** A lease that isn't renewed expires after 3 minutes; a Mac hold expires on
  its own (`untilMs`, at most 15 min), so nothing waits forever.
- **Residual gap.** Between the Mac reconnecting and the next sweep (up to 30 s) the Mac doesn't yet
  know a cloud run is going, so an overdue scheduled run could start on the Mac while the cloud run
  ends. Cloud writes are limited to comments and a PR on a new `edgecoder/cloud/…` branch, so the
  overlap can't touch the Mac's checkout. Phase 2 closes it: the Mac asks for the lease (through the
  coordinator) before an autonomous run after being away.

## Phase 1: bits in the cloud (built)

A desktop bit that fails over runs as a **shadow cloud bit**: a row in the existing cloud bit tables
(`portal_cloud_bots`, `…_messages`, `…_runs`) with `config.failover = {agentId, botId, machineName}`.
It reuses everything cloud bits have: the worker, the run lease, budgets, cSat billing, the GitHub
REST tools on one repository and the web tools. Shadows are hidden from the cloud bit list and don't
count towards the 20-bit limit.

- **Settings** come from the Mac's last report: name, role, instructions, color, repository,
  `budgetCSatsPerDay` (capped at the cloud default 100) and `maxRunsPerDay` (capped at 48). Compute
  is `auto` (the Mac's own models aren't there, so it's the network, billed to the owner).
- **Repository**: the bit's repository, or its folder's GitHub `origin` (the Mac now reports it as
  `remote` in each bit summary).
- **Token**: the account's GitHub connection (Sign in with GitHub, `repo` scope), sealed under the
  shadow's id with `PORTAL_BOT_SECRETS_KEY` each time the cloud takes the lease. Tools are pinned to
  the bit's one repository whatever the token can reach.
- **Conversation**: when the cloud takes the lease it adds an event ("Continuing in the cloud while
  its desktop app is away") and the Mac's last reported messages, marked `seeded`, so the model has the
  context. Seeded messages are never sent back to the Mac.
- **Results**: replies go to the shadow's conversation; the bit's page on the web and iPhone shows
  the Mac's last messages followed by the cloud's. PRs go on `edgecoder/cloud/<branch>`.
- **What it can't do**: no shell, no files, no unpushed local changes. The system prompt says so,
  and the event that starts each failover says the Mac's changes that aren't on GitHub aren't
  visible.
- **Limits**: 20 messages a minute per account (each portal machine), the shadow's cSat budgets,
  and the cloud bit worker's per-account concurrency.

## Phase 2: cloud workspaces for Code sessions

Phase 2a is built behind `CLOUD_WORKSPACES_ENABLED` (off by default; it also needs
`CLOUD_FAILOVER_ENABLED=on`, `FLY_WORKSPACES_TOKEN` and `PORTAL_BOT_SECRETS_KEY`). Where it lives:

| Part | Code |
| --- | --- |
| Rules: reasons, caps, cost, modes, the session's lines | `src/portal/cloud-workspaces/logic.ts` |
| Fly Machines API (create, wait, suspend, start, destroy) | `src/portal/cloud-workspaces/fly.ts` |
| Workspace manager (one machine per session, bearer secret, idle suspend/destroy, metering) | `src/portal/cloud-workspaces/manager.ts`, table `portal_cloud_workspaces` (`store.ts`) |
| Agent loop for a cloud turn (tools over HTTP, commit and push after the turn) | `src/portal/cloud-workspaces/agent.ts` |
| Code failover (lease under `code` in the account's failover row, messages, reads, approvals, hand-back) | `src/portal/cloud-workspaces/code-failover.ts`, wired in `src/portal/routes/code.ts` |
| Tool executor, push helper, egress proxy (in the image) | `src/workspace/` |
| Image, nftables, entrypoint | `deploy/docker/Dockerfile.workspace`, `docker/workspace/` |
| Mac: `ahead`/`dirty`/`remote` per project, `chatId` per session, Pull for Code chats | `src/apps/ide/cloud-branch.ts`, `code-remote.ts`, `provider-server.ts` |
| Desktop: lease ask before a turn after being away, the hand-back with Pull | `desktop/src/lib/code-cloud.ts`, `CodeCloudAsk.svelte`, `EditorChatPanel.svelte` |

How it runs, in short:

- **Which conversation.** A session continues in the cloud through its synced conversation: the
  desktop Code chat it mirrors (`chatId` in the session summary). Sessions without one (started
  from the phone and never opened on the Mac) wait for the Mac. An end-to-end encrypted session
  runs a cloud turn only when the app that sends the message hands it a turn key (docs/chat-e2e.md,
  "Cloud turns").
- **A message while the Mac is away** goes into that conversation (`ranIn: "cloud"`, `via`) and
  waits in the account's failover row (`codeQueue`) for the message grace period (2 min). Then the
  sweep takes the session's lease (`code[<conversation id>]`, compare-and-set, new epoch), opens or
  resumes the session's workspace, writes the first line ("Continuing in the cloud while its desktop app
  is away, from origin/feature-x. Its computer had 2 commits and uncommitted changes that aren't on
  GitHub, so they aren't here.") and runs the turn in the portal. Each tool call is one HTTP call to
  the workspace. After a turn that changed files the cloud commits and pushes to
  `edgecoder/cloud/<session id, 12 chars>`.
- **While the cloud holds it** the web and the iPhone read the session from the conversation
  (`snapshot` and `messages` commands are answered by the portal, ids `cloud-…`), answer its
  approvals (Manual mode) and Stop it. Other commands (mode, undo, plan) answer "change it on the
  Mac when it's back".
- **Hand-back.** When the Mac is online again (the sweep, every 30 s) or the desktop asks for the
  lease, a running turn is stopped at its next step; then "Continued in the cloud: N turns, M
  commits on edgecoder/cloud/<id>" goes into the conversation with `cloudHandback`, the workspace
  is destroyed and the lease deleted. The desktop shows that line above the composer with **Pull**
  (`POST /v1/ide/code/cloud-branch/pull`, the bits' pull flow, clean checkouts only) and **Not now**.
- **The Mac asks first.** Before a Code turn after being away (the app just started, slept, or was
  offline), the desktop calls `POST /portal/api/code/cloud/lease` with the chat's id, directly with
  its signed-in session (the channel chat sync already uses; decided over a new coordinator action).
  A 409 `cloud_running` makes it wait for the cloud's turn to stop (up to ~30 s); a portal it can't
  reach never blocks the Mac. This closes the gap Phase 1 leaves.
- **Sessions that start in the cloud (no Mac).** A Code session doesn't have to belong to a Mac
  (owner, 2026-11-30). On the web Code page, **New session** on the **Cloud** card takes a GitHub
  repository (`owner/repo`) and an optional branch (`POST /portal/api/code/cloud/sessions`); the Mac
  app (**New session → In the cloud**) and the iPhone app start one the same way, with repository and
  branch pickers from the account's GitHub connection (`GET /portal/api/code/cloud/repos`, `…/branches`).
  With no repository the session starts on an empty git repository (listed under "No repo yet"; no
  GitHub needed to run), its commits stay in the workspace ("Committed in the cloud. Choose a repo to
  push it."), and **Choose a repo to push** (`POST /portal/api/code/cloud/sessions/:id/repo`, the
  account's GitHub account must be able to push there) attaches one; pushes still go only to
  `edgecoder/cloud/*`. The
  session is a synced conversation (`source: "editor"`) plus an entry under `cloudSessions` in the
  account's failover row (no schema change; up to 100 per account). It is listed under the
  `cloud-workspaces` "machine" in `GET /portal/api/code/machines` (first, with `cloudSessions: true`
  in the answer), and every command for it is answered by the portal. Its turns run at once, with no
  grace period; the first line is "Working in the cloud on owner/repo, from origin/main.". The
  sweep never hands it back. Because the conversation syncs, it also shows in the desktop app; the
  desktop asks for the lease before a turn there, gets the hand-back, and can Pull the
  `edgecoder/cloud/*` branch into a folder. The same rules apply: verified email, funded wallet,
  GitHub connected (for a session with a repository), no end-to-end encryption, 2 workspaces per
  account (or the plan's), the daily budgets and
  `CLOUD_WORKSPACES_MAX_TOTAL`. The workspace is made with the first turn, not with the session.
- **The web Code page** lists sessions, the cloud's first, and never says "Offline". A Mac's card
  shows its `runner.text` ("Continues in the cloud in 2 min", "Running in the cloud",
  "Desktop connected"). Code from your phone being off is no longer a blocker: the page and the
  sidebar work with no Mac at all.
- **Approvals.** A file change in Manual mode records the pending call in the lease; the web or the
  iPhone answers it (`approve`); no answer in 10 minutes refuses it.

### Shape

One **Fly Machine per active workspace**, in a separate Fly app `edgecoder-workspaces`, not a shared
pool. A pool starts faster, but a warm machine reused across users is the easiest place to leak a
token or a file from one account to the next. Per-workspace machines start in a few seconds from a
suspended state, which is good enough for "Continues in the cloud in N min".

| | |
| --- | --- |
| Image | `Dockerfile.workspace`: Debian slim, git, Node 22 (npm, yarn, corepack), Python 3 (pip, venv), gcc/g++/make, ripgrep, bubblewrap; the EdgeCoder **tool executor** only (no agent loop, no model keys). Pinned by digest; see [The image](#the-image). |
| Size | `shared-cpu-2x`, 2 GB RAM, 10 GB rootfs; no volume. |
| Idle | Suspended after 10 min without a tool call; destroyed after 24 h idle or when the Mac takes the lease back. The branch is the state. |
| Isolation | One account and one session per machine; a fresh machine per workspace; the app gets its own Fly network (`fly apps create --network workspaces`), so it can't reach the portal, coordinators, LND or Postgres over 6PN. |
| Egress | Deny by default (nftables in the image, enforced before the executor starts). Allowed: github.com, api.github.com, codeload.github.com, objects.githubusercontent.com; in Phase 2b, package registries (registry.npmjs.org, pypi.org, files.pythonhosted.org, crates.io, static.crates.io) through an allowlisting proxy. No other outbound. |
| Inbound | Only from the portal, over Fly's public proxy with a per-workspace bearer secret (random 32 bytes, kept in the portal and given to the machine at create). |
| Mesh | No MESH token, no agent identity, no coordinator registration. A workspace isn't a network node and can't take or host jobs. |

### The image

A new workspace machine boots only after its Fly host has pulled the image, so the image is kept
small and the portal is pinned to one build.

- **Contents.** A multi-stage build: the executor is compiled in a build stage and only its files
  ship (they import Node builtins only, so no `node_modules`). The runtime keeps what sessions use:
  git, Node 22 with npm, yarn and corepack (node-gyp's headers too: it can't download them through
  the egress allowlist), Python 3 with pip and venv, and gcc, g++, make and libc6-dev for native npm
  and pip builds (`build-essential` minus `dpkg-dev`, which only builds `.deb`s). apt leaves no docs,
  man pages, locales, lists or caches; gcc's `lto-dump` and the sanitizer runtimes are removed
  (`-flto` still works; `-fsanitize` doesn't). 638 MB before this, 581 MB after (amd64, uncompressed;
  222 MB to 201 MB compressed, which is what a host pulls).
- **Base.** `node:22-bookworm-slim`, pinned by digest; Dependabot's docker entry refreshes it. The
  other images are on Node 26; this one stays on 22 because node:26's image is larger and no longer
  ships yarn or corepack, which package installs use.
- **Builds.** `.github/workflows/deploy-workspaces.yml` builds on every change to main that touches
  the image or `src/workspace/`, and pushes two tags: `git-<sha>` (never moves) and `latest`. It
  reuses the previous push's layers (`--cache-from`), so while the base and the package list don't
  change, a host that pulled an earlier build fetches only the small executor layers. The run's
  summary prints the digest and the command to pin it.
- **Pinning.** `CLOUD_WORKSPACES_IMAGE` names the image new machines are made from. Set it to the
  digest (or the `git-<sha>` tag) from the workflow's summary:
  `fly secrets set CLOUD_WORKSPACES_IMAGE=registry.fly.io/edgecoder-workspaces@sha256:… -a edgecoder-portal`.
  Running workspaces keep their image; new ones use the new one. Left at the default (`:latest`), the
  portal logs `cloud_workspaces_image_unpinned` at startup, and every push changes new workspaces at
  once. A malformed value stops the portal at startup.
- **Machine options.** `restart: no` and `auto_destroy: false`: a workspace is never restarted on
  its own (a crashed one is made anew), and it survives a suspend (Fly would destroy an
  `auto_destroy` machine when it stops). There is no warm pool: a machine is never reused across
  accounts, and a spare suspended machine per region wouldn't help, because Fly caches images per
  host and a new machine can land on any host in the region.

### Where things run

- The **agent loop runs in the portal**, as for cloud bits: model calls, billing, budgets and the
  lease stay on EdgeCoder's side. The workspace only executes tools (read/list/search files, edit,
  run a shell command, git status/diff/commit) over a small authenticated HTTP API.
- **Shell commands** run as an unprivileged user inside bubblewrap with the same profile as the
  Mac's Auto sandbox (`src/apps/ide/sandbox.ts`, Linux): only the checkout and a temp folder are
  writable; no network unless the command is an allowed package install (Phase 2b).
- **Secrets**: the user's GitHub connection is sealed in the portal (`secrets.ts`). The executor gets
  a short-lived copy only for `git clone` and `git push`, which a root-owned helper runs; the
  sandboxed shell user can't read it, and the helper pushes only to `refs/heads/edgecoder/cloud/*`.
  Every other git call (status, diff, add, commit) runs as the shell user, ignores submodules, and
  a commit refuses nested git repositories; before the root push the repository's config is
  checked against an allowlist. File writes and edits never follow a symlink.
  Phase 2 also seals `portal_github_tokens.access_token` at rest (today it's plaintext).

### Repo state

- The workspace clones the session's GitHub remote at the branch the Mac last reported
  (`CodeSnapshot.projects[].branch`), or the default branch.
- **The Mac's unpushed work can't follow.** The Mac already reports each project's branch; Phase 2
  adds `ahead` (commits not on the remote) and `dirty` (uncommitted changes) to the Code snapshot. The
  first cloud message of the session says: "Continuing from origin/feature-x. Your Mac had 2 commits
  and uncommitted changes that aren't on GitHub, so they aren't here." The session page shows the
  same line above the composer.
- A project folder without a GitHub remote, or a repository that can't be cloned, still runs: the
  workspace is an empty project and the reply's first line says the repo isn't in the cloud yet.

### Results and handing back

- The cloud commits to `edgecoder/cloud/<session-id>` and pushes after each turn that changed files.
- The conversation already syncs to the portal (#689) with handoff notes (#696); cloud turns are
  appended to the same synced conversation, marked `ranIn: "cloud"`.
- When the Mac takes the lease back it shows "Continued in the cloud: 3 turns, 2 commits on
  edgecoder/cloud/abc123" with **Pull** (fetch, then merge or check out the branch; never automatic,
  because the Mac may have its own local changes).
- The lease protocol is the bits' one, with the Mac asking for it before running a turn after being
  away, so there's no gap.

### Permission modes

| Mac mode | In the cloud | Why |
| --- | --- | --- |
| Manual, Accept edits, Plan | Same | Approvals go to the web and the phone, as they do today. |
| Auto | Auto | Every command is sandboxed anyway. |
| Full access | **Auto** | Full access is the owner's choice about their own Mac. In the cloud the blast radius is EdgeCoder's machines and the owner's GitHub token, and nobody may be watching. Auto keeps hard refusals and the sandbox, and in a workspace that is all a command can reach, so Full access would add nothing useful but would add risk. The session says "Full access runs as Auto in the cloud". |

### Costs

With plans on (`PLANS_ENABLED`, docs/plans-design.md), each account's plan sets its workspaces at
once, its daily cloud cap and its included workspace hours a month (not charged; time beyond them is
billed as below).

- Billed in cSats to the owner, like cloud bits: model calls as today (the coordinators bill them),
  plus workspace time at a published rate per vCPU-minute, taken from the wallet.
  `CLOUD_WORKSPACES_CSATS_PER_VCPU_MINUTE`, default **0.4** (owner-approved 2026-11-30; 1 cSat = 1 sat):

  | | per running hour |
  | --- | --- |
  | Fly, shared-cpu-2x with 2 GB | about $0.0156, 26 cSats at $59k/BTC, 39 at $40k |
  | Price: 2 vCPUs × 0.4 × 60 | 48 cSats (0.8 a minute) |

  That is about 80% over Fly's price at $59k/BTC (covering the rootfs, the proxy and the idle
  minutes before a suspend), still above cost at $40k (48 vs 39), breaking even near $32.5k/BTC.
  Suspended time is free.
- How it is charged: the sweep meters running time into the workspace row (`running_ms`; with the
  turn's model spend in `cost_csats` and `day_csats` for the daily caps). Every 5 running minutes,
  and whatever is left when the workspace is suspended or destroyed, the portal charges that time
  with `POST /ledger/v1/portal-charge` on a seed (docs/API.md, "Ledger"): reason `cloud_workspace`,
  ref = the workspace id, so it shows as "Cloud workspace time" in the wallet's activity. Each charge
  covers one window of running time and its idempotency key is `cloud_workspace:<workspace id>:<from>-<to>`
  (ms of running time). The portal writes the window as pending in a keyed row
  (`cloudwsbill:<user id>` in `portal_onboarding`; compare-and-set, so only one portal machine
  claims it) before sending it, and folds the answer in after: a lost answer, a restart or a second
  portal machine sends the same key again, and the ledger takes it once. Per workspace the row keeps
  the running time charged through, the cSats charged and the cSats metered but not taken.
- An empty wallet: the ledger charges what is left, down to 0 (the time was already used, as a
  job's overflow is taken up to what the buyer holds), and never more. The rest is recorded as short
  and not charged later. The portal then suspends the workspace, the running turn stops with "Your
  cSats balance is spent. Add cSats to continue in the cloud.", and the session says "Your cSats
  balance is spent; add cSats to continue." until the balance is back above
  `CLOUD_WORKSPACES_MIN_BALANCE_CSATS`.
- Caps: per session (default 100 cSats a day), per account (default 500 cSats a day and 2 workspaces
  at once), and `CLOUD_WORKSPACES_MAX_TOTAL` across the service. At a cap the status says "Today's
  cloud budget is spent; it resets at 00:00 UTC." An account at its workspace cap gets room from its
  own idle workspaces (no turn running), least recently used first.
- Phase 1 bits are capped by the shadow's own limits (100 cSats a day, 25 a run, 48 runs a day).

### Abuse and security

- Workspaces only for verified accounts with a funded wallet, at most 2 per account. The owner
  dropped "no API to start one directly" (2026-11-30): a session can be started in the cloud from
  the web (below); a workspace is still made only when a session has a turn to run.
- Egress allowlist; no inbound except the portal; no metadata or 6PN access; machines destroyed
  after use.
- Prompt injection from repository text can steer edits only into the `edgecoder/cloud/*` branch;
  `.github/` changes are refused, as for cloud bits, so a pushed branch can't change CI with
  repository secrets.
- Logs carry workspace and session ids, not file contents or tokens.
- The workspace executor as a trust boundary (portal ↔ workspace bearer secret), the GitHub token
  in the push helper and the egress proxy are in `docs/security/agent-threat-model.md`
  ("Cloud workspaces").

## Rollout

1. **Phase 1 (this PR)**: status wording everywhere, the lease, bits failover with GitHub API tools,
   Mac handback. `CLOUD_FAILOVER_ENABLED=on` on the portal turns it on; owner test accounts first.
   The coordinator must be deployed before the Mac apps that send `cloud_handback` results (it
   validates the action).
2. **Phase 2a** (built, #725): workspace infra, Code sessions in the cloud with file tools and git
   (no shell). Deploy order: coordinators before Mac apps that send `remote`/`ahead`/`dirty` (an
   older coordinator refuses them; the agent then falls back to the older project shape).
3. **Phase 2b** (built, behind `CLOUD_WORKSPACES_SHELL`): sandboxed shell and package installs.
   - `run_shell` runs `setpriv` (the `ws` user, no new privileges, no capabilities), then bubblewrap
     with the Mac's Auto profile (`bwrapArgs` in `src/apps/ide/sandbox.ts`, the same file copied into
     the image): `/` read-only, the checkout and a fresh temp folder writable, `.git`, tooling files
     and `.github` read-only, new PID and IPC namespaces, no network (`src/workspace/shell.ts`).
   - A plain package install (`npm ci|install|i|add`, `pnpm`, `yarn`, `pip install`,
     `python -m pip install`, `uv`, `cargo fetch|build|check|test|add`, with no shell operators;
     `src/workspace/packages.ts`) shares the network and may write `node_modules`. Its package
     managers go through the egress proxy, which then also allows registry.npmjs.org, pypi.org,
     files.pythonhosted.org, crates.io, static.crates.io and index.crates.io. nftables still drops
     anything else the `ws` user sends (no DNS, no port 443 of its own). The portal decides it, and
     the executor checks it again.
   - Shell commands ask in Manual and Accept edits (as on the Mac) and run in Auto (and Full access,
     which is Auto here); Plan has no shell. A turn whose commands changed files is committed and
     pushed like any other.
   - A failed command shows the model a failure digest first (file:line, message, source lines read
     through `/v1/read`), and in Auto the command re-runs once after the fix, at most 3 times per
     turn (`CLOUD_WORKSPACES_FIX_RERUN`, on by default; [failure-digest.md](failure-digest.md)).
   - Workspace time charged to the wallet (built; see Costs). Deploy order: the coordinators (seeds)
     first, then the portal. An older seed answers `/ledger/v1/portal-charge` with 404 and an
     unsigned call with 401; the portal keeps the charge pending and sends it again with the same
     key, so nothing is lost while the seeds catch up. Workspaces alive at the portal deploy are
     charged their running time from their start.
4. **Phase 3**: bits use workspaces too (shell in the cloud), so a bit does the same work in both
   places.

## Changes that need owner approval

Phase 1 changes no protected path: it stores leases in keyed rows of `portal_onboarding` and shadows
in the existing cloud bit tables. Turning it on is an environment change (`CLOUD_FAILOVER_ENABLED=on`
in `deploy/fly/fly.portal.toml` `[env]` or `fly secrets set`).

Phase 2 needs (all approved by the owner on 2026-11-30 and made in #725; `CLOUD_FAILOVER_ENABLED`
is in `fly.portal.toml` as `off`, and `FLY_WORKSPACES_TOKEN` is set by the owner):

| Path | Change |
| --- | --- |
| `deploy/fly/fly.workspaces.toml` (new) | The `edgecoder-workspaces` app: no `[http_service]` autoscaling, machines created by the portal through the Machines API. |
| `deploy/docker/Dockerfile.workspace` (+ `.dockerignore`) (new) | The image above. |
| `.github/workflows/deploy-workspaces.yml` (new) | Build and push the image to `registry.fly.io/edgecoder-workspaces` (tags `git-<sha>` and `latest`). Needs the secret `FLY_WORKSPACES_TOKEN` in the `agent-release` environment: `fly tokens create deploy -a edgecoder-workspaces -x 8760h \| gh secret set FLY_WORKSPACES_TOKEN --env agent-release -R codyrs82/Edgecoder`. Without it the job stops with a notice. |
| `deploy/fly/fly.portal.toml` | `CLOUD_FAILOVER_ENABLED`, `CLOUD_WORKSPACES_APP`; secret `FLY_WORKSPACES_TOKEN` (a deploy token for that app only) through `fly secrets`. |
| `PortalStore.migrate()` (new table `portal_cloud_workspaces`) | id, user_id, session key, Fly machine id, state, lease, created, last-used and cost. Plus `USER_DELETE_PLAN`. |
| `PortalStore.migrate()` (data migration) | Seal `portal_github_tokens.access_token` with `PORTAL_BOT_SECRETS_KEY`. |

## Open questions

1. Should failover be on for every account once the flag is on (as built), or opt-in per account?
2. Grace period: 10 minutes, or shorter for a message (a person is waiting) than for a schedule?
3. Phase 1 runs with the account's GitHub sign-in token (`repo` scope). Is that acceptable, or should
   failover use a GitHub App installation token scoped to one repository?
4. Workspace price per vCPU-minute, and the default per-account daily cap. (Decided: 0.4 cSats,
   owner-approved 2026-11-30, and 500 cSats a day as env defaults; see Costs.)
5. Should a returning Mac pull `edgecoder/cloud/*` automatically when its checkout is clean?
   (Built: never automatic, as for bits.)
6. Debiting workspace time from the wallet needs a portal-charge route on the coordinators' ledger.
   (Built: `POST /ledger/v1/portal-charge`; see Costs. Deploy the coordinators before the portal.)
