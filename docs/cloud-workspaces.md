# Cloud workspaces: bits and Code sessions keep going when the Mac is away

Status: design for owner review. Phase 1 (bits, no shell) is built behind `CLOUD_FAILOVER_ENABLED`
(off by default). Phase 2 (Code sessions with a sandboxed shell) is design only: it needs the
infrastructure changes listed at the end.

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

Code sessions say "Waiting for <Mac>: open EdgeCoder on it to continue" until Phase 2.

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

## Phase 2: cloud workspaces for Code sessions (design)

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
- Caps: per session (default 100 cSats a day), per account (default 500 cSats a day and 2 workspaces
  at once), and `CLOUD_WORKSPACES_MAX_TOTAL` across the service. At a cap the status says "Waiting
  for MAW-MB-02: today's cloud budget is spent".
- Phase 1 bits are capped by the shadow's own limits (100 cSats a day, 25 a run, 48 runs a day).

### Abuse and security

- Workspaces only for verified accounts with a funded wallet, created only through failover (no
  API to start one directly), at most 2 per account.
- Egress allowlist; no inbound except the portal; no metadata or 6PN access; machines destroyed
  after use.
- Prompt injection from repository text can steer edits only into the `edgecoder/cloud/*` branch;
  `.github/` changes are refused, as for cloud bits, so a pushed branch can't change CI with
  repository secrets.
- Logs carry workspace and session ids, not file contents or tokens.
- To add to `docs/security/agent-threat-model.md` when Phase 2 starts: the workspace executor as a
  new trust boundary (portal ↔ workspace bearer secret), the GitHub token in the push helper, and the
  egress proxy.

## Rollout

1. **Phase 1 (this PR)**: status wording everywhere, the lease, bits failover with GitHub API tools,
   Mac handback. `CLOUD_FAILOVER_ENABLED=on` on the portal turns it on; owner test accounts first.
   The coordinator must be deployed before the Mac apps that send `cloud_handback` results (it
   validates the action).
2. **Phase 2a**: workspace infra, Code sessions in the cloud with file tools and git (no shell).
3. **Phase 2b**: sandboxed shell and package installs.
4. **Phase 3**: bits use workspaces too (shell in the cloud), so a bit does the same work in both
   places.

## Changes that need owner approval

Phase 1 changes no protected path: it stores leases in keyed rows of `portal_onboarding` and shadows
in the existing cloud bit tables. Turning it on is an environment change (`CLOUD_FAILOVER_ENABLED=on`
in `deploy/fly/fly.portal.toml` `[env]` or `fly secrets set`).

Phase 2 needs:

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
4. Workspace price per vCPU-minute, and the default per-account daily cap.
5. Should a returning Mac pull `edgecoder/cloud/*` automatically when its checkout is clean?
