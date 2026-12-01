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
| `machine` | (its usual status) | The Mac is online and no cloud runner holds the lease. |
| `grace` | Waiting for MAW-MB-02 — continues in the cloud in 4 min | The Mac is away, less than the grace period, and the work can fail over. |
| `cloud` | Running in the cloud | A cloud runner holds the lease, or the grace period is over and the cloud is on duty. |
| `waiting` | Waiting for MAW-MB-02: this folder isn't on GitHub | The work can't fail over; the reason is the part after the colon. |

The last-heard time stays as secondary detail ("last heard 14 h ago"). The server derives the status
(`src/portal/cloud-failover/logic.ts`, `runnerStatus`) and sends it as `runner` on every bit and Code
machine; the web, iOS and desktop show `runner.text` instead of composing their own.

Reasons a bit can't fail over, in the order they are checked:

| Reason | Text after "Waiting for <Mac>:" |
| --- | --- |
| Failover is off on the server (`CLOUD_FAILOVER_ENABLED`) | open EdgeCoder on it to continue |
| The account turned it off | cloud failover is off |
| The bit is paused | paused |
| The bit has no folder yet | it needs a folder |
| The Mac shares its bits read-only (`controls: view`) | it shares bits read-only |
| No GitHub remote (neither its repository nor its folder's `origin` is on github.com) | this folder isn't on GitHub |
| GitHub isn't connected on the account | connect GitHub to continue in the cloud |
| `PORTAL_BOT_SECRETS_KEY` is unset on the server | cloud GitHub isn't set up on this server |
| Today's cloud budget for this bit is spent | today's cloud budget is spent |

Code sessions say "Waiting for <Mac>: open EdgeCoder on it to continue" while `CLOUD_WORKSPACES_ENABLED`
is off. With it on, each session gets its own `runner`, and its reasons are, in order:

| Reason | Text after "Waiting for <Mac>:" |
| --- | --- |
| Failover or workspaces off on the server | open EdgeCoder on it to continue |
| The account turned it off | cloud failover is off |
| The Mac shares its sessions read-only | it shares sessions read-only |
| The project folder has no GitHub `origin` | this folder isn't on GitHub |
| The session has no synced conversation (it doesn't mirror a desktop Code chat) | this session isn't synced to your account |
| The chat (or the account) uses end-to-end encryption | this chat is end-to-end encrypted |
| GitHub isn't connected on the account | connect GitHub to continue in the cloud |
| `PORTAL_BOT_SECRETS_KEY` is unset | cloud GitHub isn't set up on this server |
| The email isn't verified | verify your email to continue in the cloud |
| The balance is under `CLOUD_WORKSPACES_MIN_BALANCE_CSATS` | add cSats to continue in the cloud |
| Today's session or account budget is spent | today's cloud budget is spent |
| The account has 2 workspaces already | your other sessions are using the cloud |
| `CLOUD_WORKSPACES_MAX_TOTAL` reached | the cloud is full right now |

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
  and desktop Settings ("Continue bits in the cloud", `GET/PUT /portal/api/cloud-failover`).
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
  MAW-MB-02 is away") and the Mac's last reported messages, marked `seeded`, so the model has the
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
  from the phone and never opened on the Mac) wait for the Mac. End-to-end encrypted chats too.
- **A message while the Mac is away** goes into that conversation (`ranIn: "cloud"`, `via`) and
  waits in the account's failover row (`codeQueue`) for the message grace period (2 min). Then the
  sweep takes the session's lease (`code[<conversation id>]`, compare-and-set, new epoch), opens or
  resumes the session's workspace, writes the first line ("Continuing in the cloud while MAW-MB-02 is
  away, from origin/feature-x. MAW-MB-02 had 2 commits and uncommitted changes that aren't on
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
  repository (`owner/repo`) and an optional branch (`POST /portal/api/code/cloud/sessions`). The
  session is a synced conversation (`source: "editor"`) plus an entry under `cloudSessions` in the
  account's failover row (no schema change; up to 100 per account). It is listed under the
  `cloud-workspaces` "machine" in `GET /portal/api/code/machines` (first, with `cloudSessions: true`
  in the answer), and every command for it is answered by the portal. Its turns run at once, with no
  grace period; the first line is "Working in the cloud on owner/repo, from origin/main.". The
  sweep never hands it back. Because the conversation syncs, it also shows in the desktop app; the
  desktop asks for the lease before a turn there, gets the hand-back, and can Pull the
  `edgecoder/cloud/*` branch into a folder. The same rules apply: verified email, funded wallet,
  GitHub connected, no end-to-end encryption, 2 workspaces per account, the daily budgets and
  `CLOUD_WORKSPACES_MAX_TOTAL`. The workspace is made with the first turn, not with the session.
- **The web Code page** lists sessions, the cloud's first, and never says "Offline". A Mac's card
  shows its `runner.text` ("Waiting for MAW-MB-02 — continues in the cloud in 2 min", "Running in the
  cloud", "On MAW-MB-02"). Code from your phone being off is no longer a blocker: the page and the
  sidebar work with no Mac at all.
- **Approvals.** A file change in Manual mode records the pending call in the lease; the web or the
  iPhone answers it (`approve`); no answer in 10 minutes refuses it.

### Shape

One **Fly Machine per active workspace**, in a separate Fly app `edgecoder-workspaces`, not a shared
pool. A pool starts faster, but a warm machine reused across users is the easiest place to leak a
token or a file from one account to the next. Per-workspace machines start in a few seconds from a
suspended state, which is good enough for "Waiting for MAW-MB-02 — continues in the cloud in N min".

| | |
| --- | --- |
| Image | `Dockerfile.workspace`: Debian slim, git, Node 22, Python 3, build-essential, ripgrep, bubblewrap; the EdgeCoder **tool executor** only (no agent loop, no model keys). |
| Size | `shared-cpu-2x`, 2 GB RAM, 10 GB rootfs; no volume. |
| Idle | Suspended after 10 min without a tool call; destroyed after 24 h idle or when the Mac takes the lease back. The branch is the state. |
| Isolation | One account and one session per machine; a fresh machine per workspace; the app gets its own Fly network (`fly apps create --network workspaces`), so it can't reach the portal, coordinators, LND or Postgres over 6PN. |
| Egress | Deny by default (nftables in the image, enforced before the executor starts). Allowed: github.com, api.github.com, codeload.github.com, objects.githubusercontent.com; in Phase 2b, package registries (registry.npmjs.org, pypi.org, files.pythonhosted.org, crates.io, static.crates.io) through an allowlisting proxy. No other outbound. |
| Inbound | Only from the portal, over Fly's public proxy with a per-workspace bearer secret (random 32 bytes, kept in the portal and given to the machine at create). |
| Mesh | No MESH token, no agent identity, no coordinator registration. A workspace isn't a network node and can't take or host jobs. |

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
  Phase 2 also seals `portal_github_tokens.access_token` at rest (today it's plaintext).

### Repo state

- The workspace clones the session's GitHub remote at the branch the Mac last reported
  (`CodeSnapshot.projects[].branch`), or the default branch.
- **The Mac's unpushed work can't follow.** The Mac already reports each project's branch; Phase 2
  adds `ahead` (commits not on the remote) and `dirty` (uncommitted changes) to the Code snapshot. The
  first cloud message of the session says: "Continuing from origin/feature-x. Your Mac had 2 commits
  and uncommitted changes that aren't on GitHub, so they aren't here." The session page shows the
  same line above the composer.
- A project folder without a GitHub remote can't fail over: "Waiting for MAW-MB-02: this folder isn't
  on GitHub".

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

- Billed in cSats to the owner, like cloud bits: model calls as today, plus workspace time at a
  published rate per vCPU-minute (cost plus margin, from Fly's price for the size above).
  Built: `CLOUD_WORKSPACES_CSATS_PER_VCPU_MINUTE`, default **0.2**. Fly's shared-cpu-2x with 2 GB
  is about $11.39 a month, $0.00013 per vCPU-minute, 0.13 cSats at 1 cSat = 1 sat and $100k/BTC;
  0.2 adds about 50% for the rootfs, the proxy and the idle minutes before a suspend. A running
  workspace costs 0.4 cSats a minute (24 an hour); suspended time is free. Running time is metered
  by the sweep and counts with the turn's model spend towards the daily caps.
  **Not yet debited**: workspace time is recorded per workspace (`cost_csats`, `day_csats`) and
  enforced by the caps, but taking it from the wallet needs a coordinator ledger route for portal
  charges (an economy change for owner approval). Model calls are billed by the coordinators as today.
- Caps: per session (default 100 cSats a day), per account (default 500 cSats a day and 2 workspaces
  at once), and `CLOUD_WORKSPACES_MAX_TOTAL` across the service. At a cap the status says "Waiting
  for MAW-MB-02: today's cloud budget is spent".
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
| `.github/workflows/deploy-workspaces.yml` (new) | Build and push the image to `registry.fly.io/edgecoder-workspaces`. |
| `deploy/fly/fly.portal.toml` | `CLOUD_FAILOVER_ENABLED`, `CLOUD_WORKSPACES_APP`; secret `FLY_WORKSPACES_TOKEN` (a deploy token for that app only) through `fly secrets`. |
| `PortalStore.migrate()` (new table `portal_cloud_workspaces`) | id, user_id, session key, Fly machine id, state, lease, created, last-used and cost. Plus `USER_DELETE_PLAN`. |
| `PortalStore.migrate()` (data migration) | Seal `portal_github_tokens.access_token` with `PORTAL_BOT_SECRETS_KEY`. |

## Open questions

1. Should failover be on for every account once the flag is on (as built), or opt-in per account?
2. Grace period: 10 minutes, or shorter for a message (a person is waiting) than for a schedule?
3. Phase 1 runs with the account's GitHub sign-in token (`repo` scope). Is that acceptable, or should
   failover use a GitHub App installation token scoped to one repository?
4. Workspace price per vCPU-minute, and the default per-account daily cap. (Built with 0.2 cSats and
   500 cSats a day as env defaults; see Costs.)
5. Should a returning Mac pull `edgecoder/cloud/*` automatically when its checkout is clean?
   (Built: never automatic, as for bits.)
6. Debiting workspace time from the wallet needs a portal-charge route on the coordinators' ledger.
