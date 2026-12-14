---
title: Code in the Cloud
description: Run Code sessions on EdgeCoder's servers - start one from the web, Mac or iPhone with no computer on, or let a session continue in the cloud while your Mac is away.
---

# Code in the Cloud

A Code session doesn't need your Mac. It can run in a **cloud workspace**: a private machine on
EdgeCoder's servers, one per session, with your GitHub repository checked out. You follow it and
answer its approvals from the web, the Mac app or the iPhone app.

You never pick a computer for a session. It runs in the cloud, and uses a connected desktop app or
terminal when it needs one: a session in a project folder runs on a desktop that has that folder.
If more than one can, EdgeCoder picks the one you're using, else the one used most recently.

There are two ways a session ends up in the cloud:

- **You start it there.** This is the default for a new session. No computer needs to be on.
- **It continues there** when you message a Mac session from the web or your phone and the Mac
  is away.

## Start a session in the cloud

- **Web:** open **Code** at [edgecoder.io](https://edgecoder.io/portal), press **New session** and
  start from **The cloud**.
- **Mac app:** **New session**. To work in a folder on this computer instead, press **Open a folder
  instead**.
- **iPhone/iPad:** **New session** with **Project: None**. Picking a project runs the session on a
  connected desktop app that has it.

Pick a GitHub repository and, if you like, a branch, then send your first message. You can also
start with **no repository**: the session works in a new, empty project, and **Choose a repo to
push** sends its work to a repository later.

Cloud sessions are listed first on the web Code page and in the apps. They never show as
"Offline".

## When your Mac is away

A session from your Mac runs on the Mac while it's online. If you send it a message from the web or
the phone while the Mac is away, it shows **Waiting for (your Mac) — continues in the cloud in 2 min**,
then **Running in the cloud**. It starts from the branch your Mac last reported. Commits and changes
that are only on the Mac aren't in the cloud; the first message in the cloud says so.

When the Mac is back, the cloud stops and the session says what it did: "Continued in the cloud:
N turns, M commits on edgecoder/cloud/…". The Mac app offers **Pull** to bring that branch into
your folder (only when the folder has no uncommitted changes) or **Not now**. It never pulls on its
own.

To keep sessions and bits waiting for your Mac instead, turn off **Continue in the cloud** in
Settings (web or Mac app).

## What you need

- A verified email address.
- At least **100 cSats** in your [wallet](/guide/buy-csats).
- **GitHub connected** to your account, for a session with a repository: **Connect GitHub** on the
  web, or **Settings → Integrations** in the Mac app.
- For an end-to-end encrypted session: send from the EdgeCoder app (iPhone, iPad or another Mac,
  desktop 1.5.10 or iOS 1.0.16 (72) and later). The app lets the cloud read the session for that
  one turn, and the replies are stored encrypted. The web can't send to an encrypted session, and an
  end-to-end encrypted account can't start a session in the cloud yet.
- A Mac session also needs a project folder with a GitHub remote.

If something is missing, the session says what, for example "Waiting for (your Mac): connect GitHub
to continue in the cloud".

## What the cloud can do

- **Your repository is safe:** changes are committed and pushed only to an `edgecoder/cloud/…`
  branch. It never pushes to your default branch and never changes `.github/`. You decide what to
  merge.
- **Permission modes** work as on the Mac: approvals show on the web and the phone. **Full access**
  runs as **Auto** in the cloud.
- **Commands** run in a sandbox with no network. Package installs (npm, pnpm, yarn, pip, uv, cargo)
  can reach their registries only. Where the cloud shell isn't turned on yet, the cloud can read and
  edit files and use git, but not run commands.

## What it costs

- **Model calls** are paid as usual from your cSats.
- **Workspace time:** 0.4 cSats per vCPU-minute while the machine runs. A workspace has 2 vCPUs, so
  that's **0.8 cSats a minute, 48 an hour**. It's taken from your wallet every 5 running minutes.
  Your [plan's](/guide/plans) included workspace hours are used first.
- **Idle time is free:** a workspace is paused after 10 minutes without activity and deleted after
  24 hours idle, or when the session goes back to your Mac.
- **Limits:** by default a session spends at most 100 cSats a day in the cloud, an account 500 cSats
  a day, with 2 cloud sessions at once (a plan sets its own). At a limit the session says "today's
  cloud budget is spent". If your balance runs out, the workspace pauses until you add cSats.

The Wallet's **Activity** lists workspace time as **Cloud workspace time**, with the session's name.
