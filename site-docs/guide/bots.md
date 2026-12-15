---
title: Bits, Cloud Bits and Web Search
description: Long-lived coding bits on your machines or on EdgeCoder's servers, their schedules, GitHub triggers and limits, and the web search tool.
---

# Bits, Cloud Bits and Web Search

A **bit** is a named, long-lived agent with a job: it answers your messages, works on a schedule, and
can react to GitHub events. There are two kinds, and both appear in one list on the web
([edgecoder.io/portal/bots](https://edgecoder.io/portal/bots)), in the desktop app and in the iOS
app's **Bits** tab.

You never pick a computer for a bit. A bit is an item on your account: it runs in the cloud, and uses
a connected desktop app or terminal when it needs one (for example a bit that works in a project
folder). If more than one is connected, EdgeCoder picks: the one you're using, else the one with the
folder, else the one used most recently. Where something ran shows at most as a short note, such as
"Ran in the cloud"; machine names appear only in Settings.

| | Desktop bit | Cloud bit |
| --- | --- | --- |
| Runs on | One of your machines, in a project folder there | EdgeCoder's servers, no machine or folder needed |
| Tools | Read the project; optionally edit files, run commands, commit and push | Web search and page reading; GitHub through its API on one repository |
| Created from | The desktop app (its project folder is on that computer) | **New bit** on the web or in the iOS app |

## Desktop bits

A desktop bit owns a job in one project folder on one of your machines. Each run is one agent turn in
that folder on Auto compute.

| Setting | Details |
| --- | --- |
| Name, Role | The role is shown next to the name. |
| Avatar | One of twelve Bits characters (Coin, Zap, Stacker, Blocky, Digger, Ping, Orange, Hodl, Moonie, Keys, Hashy, Mempool), or a classic shape in a colour you pick. A new bit starts with a random Bits character; bits made before Bits keep their look until you pick another. Its face follows what it is doing. |
| Instructions | Its job, added to the agent's instructions on every run. |
| Memory | Notes the bit saves for itself (up to 8 KB). You can edit or clear them. |
| Project folder | It reads and edits files only there. The form suggests `~/EdgeCoder/<name>`. A missing folder inside your home folder is created when you save; a folder anywhere else must already exist. |
| Schedule | `every N minutes/hours/days`, `hourly`, `daily`, `daily at HH:MM`, or a cron expression such as `0 9 * * 1-5`. At most every 5 minutes; local time. |
| Daily budget | cSats a day (default 100). Runs on this computer are free. |
| Tools | Reading is always on. Optional: Edit files, Run commands, Commit and push. |
| Lead with Claude (your key) | Off by default. Shown only when your account has a frontier key on this machine. Per-run cap (default $2) and daily cap (default $5) in USD. |

**Approvals.** Shell commands, commits and pushes always ask first: the run pauses with **Needs
approval** until you approve or reject. **Allow for this run** approves it and lets later calls of
the same kind (named on the card, such as `npm test` commands) run without asking until that run
ends; it never covers pushes, pull requests, secrets, files outside the project or refused commands.
An unanswered approval is rejected after 24 hours. Turn off
**Apply edits without asking** to make file edits ask too.

**Running.** A bit with a job starts working when you create or resume it, then checks in on its
project every 30 minutes, waiting longer (up to 8 hours) while nothing in the project changes. It
never runs twice at once, starts at most **Runs a day** (48 by default) runs on its own, and stops
when its daily budget is spent. **Pause** stops everything it does on its own (messages still get
answers), **Stop** ends the current run, and **Check now** nudges it.

**When the network is out of reach.** A bit heals itself after a network outage; you don't have to
press **Resume**. While this computer can't reach EdgeCoder (the agent is reconnecting, a
coordinator is restarting, or no machine has room), its status reads **Waiting for the network ·
retrying automatically**, and it tries again by itself after 15 seconds, then 1 minute, then every
5 minutes (its **Runs a day** limit still applies). An outage never counts toward the **Stuck**
pause, and there is no error banner while it waits. Running out of cSats or budget still stops it.
A bit set to **Network only** keeps working meanwhile:

1. it runs the call on this computer's own models when this computer has one (the reply says it
   "ran on this computer while the network was unavailable");
2. when this computer can't run it either, it sends the call over Bluetooth to a nearby device you
   allowed in **Settings → General → Use my nearby devices over Bluetooth when offline** (Mac only;
   encrypted to that device's key, text only with no tool calls, free). The reply shows
   `Over Bluetooth:` and the device's name. See [Bluetooth mesh](https://edgecoder.io/bluetooth).

Each later call tries the network first again, so the bit goes back to the network by itself.

**Your frontier key.** Bits use your key only when only you can start them, and only after you
approve each use. With **Lead with Claude (your key)** on, a bit with no GitHub triggers asks in
its chat before a run uses your key: "Use Claude for this run? Up to $2.00." Choose **Approve this
run**, **Approve for today** (every run until midnight) or **Decline**. With no answer in 30
minutes, the run goes on with the bit's own compute. When a run reaches its cap, the bit asks
again. Claude leads the run, and the bit's compute does the rest. A run started by a GitHub trigger
never uses the key. Adding a GitHub trigger turns the switch off. The switch is set only in the
app; on the web you can see whether it is on and answer the bit's question. The bit's view shows
today's spend on your key next to its cSats. See [Frontier models on your own key](https://github.com/codyrs82/Edgecoder/blob/main/docs/frontier-keys.md#bits-and-your-key).

**Where each reply ran.** Under each reply, on the desktop and on the web, a line shows the model,
the kind of machine (for example a network GPU or this computer), the number of calls and the
cSats. **Runs** and **Last run** name the model and machine class that ran, instead of
`Network · best fit`, once the machine reports them. A run that fails shows `Couldn't run` with the
error's own words (up to 200 characters); hover it for the full text.

Desktop bits' settings and history stay on the machine (`~/.edgecoder/bots.json` and
`~/.edgecoder/bots/<id>/`).

**When your Mac is away.** A desktop bit's status never says "offline". While its machine is
online it shows "Desktop connected". When the machine stops reporting, the status reads one of:

| Status | Meaning |
| --- | --- |
| Continues in the cloud in 6 min | The grace period: 10 minutes from the machine's last report for scheduled work, 2 minutes once you've sent the bit a message from the web or the iPhone. |
| Running in the cloud | The bit carries on on EdgeCoder's servers: it answers messages and does its scheduled runs. |
| Runs when its computer is back: *reason* | It can't continue in the cloud, for example "this folder isn't on GitHub" or "connect GitHub to continue in the cloud". |

In the cloud, a bit works like a cloud bit: GitHub through its API on the folder's GitHub repository
(signed in with your GitHub account), web search, no shell and no files. It can't see changes on
the Mac that aren't pushed. Pull requests it opens use `edgecoder/cloud/…` branches. Its runs are
billed in cSats like a cloud bit's (at most 100 cSats a day). When the machine is back, the cloud
stops, and the app adds what the bit said in the cloud to its conversation under "Continued in the
cloud while this Mac was away". If the cloud pushed a branch, the bit asks "Continued in the cloud:
pull its branch?": **Pull** fetches the branch and checks it out in the bit's folder when the folder
has no uncommitted changes (otherwise it lists them and offers **Open on GitHub**); **Not now** leaves
the branch on GitHub. It never pulls on its own. To keep bits waiting for your Mac instead, turn off
**Continue in the cloud** in Settings (web or desktop). On a server where cloud failover is off,
the status reads "Runs when its computer is back: the cloud isn't on for this server". Code sessions
always continue in a cloud workspace while their Mac is away: see [Code in the Cloud](/guide/cloud-code). Details:
[docs/cloud-workspaces.md](https://github.com/codyrs82/Edgecoder/blob/main/docs/cloud-workspaces.md).

## Cloud bits

A cloud bit runs on EdgeCoder's servers. Create one with **New bit** on the web or in the iOS app;
there's no computer to choose. (On a server without cloud bits, a new bit goes to your most recently
active connected desktop app, where you pick its folder.)

- **Compute:** **Auto** (default) uses your own online machines first, with a model that can call
  tools (free), and otherwise the network's best fit, billed to your account. You can also pick a
  model on your machines or on the network.
- **Web:** web search and page reading, on by default.
- **Schedule:** none, every N minutes (15 minutes to 7 days), or daily at a UTC time. It also runs
  when you message it.
- **GitHub (optional):** one repository, picked from a list of the repositories your GitHub
  connection can see (the form offers **Connect GitHub** when there's none; there's no token to paste).
  Triggers: a pull request opened, a CI run failed, or an issue labelled (`bot` by default). The
  repository is checked every few minutes.
- **Limits:** cSats per day (default 100) and per run (25), runs a day (48), and model turns per run
  (12, at most 30). A run that hits a limit stops and says why.

**What a cloud bit can do on GitHub:** read files, pull requests and issues, comment, and open a pull
request from a new `edgecoder/…` branch (at most 10 files and 200 KB). It never pushes to the default
branch, merges, deletes or force-pushes, and it refuses to touch `.github/`, `.git` and
`.gitmodules`. After it has read a web page in a run, its GitHub writes are refused for the rest of
that run. It has no shell and no file system of its own.

**When a step needs your computer** (a file in your project, a local command), a cloud bit runs that
step on one of your connected desktop apps or terminals that has the project open to EdgeCoder. The
desktop's own permission mode for that project decides: only read-only commands run, edits follow
the mode, and a step the mode would ask about doesn't run (the bit tells you). With no such desktop
connected, the bit carries on without that step. Each reply shows "Ran in the cloud" or "Ran on
Desktop".

**GitHub access** comes from your account's GitHub connection, stored encrypted (AES-256-GCM) and
never returned to the apps. A bit made earlier with its own token keeps using that token. Text in
issues and pull requests in that repository can still steer what the bit writes, so review its pull
requests before merging.

Commands from the web or the app: **message**, **pause**, **resume**, **Check now**, **stop**, edit
settings, and delete (which removes the bit, its conversation and its runs). Cloud bits never wait
for approval and don't keep notes yet.

## Web search

Chats (desktop app and web chat) and bits can search the web (`web_search`) and read a page
(`read_page`), and answers cite their sources.

- **Chats:** **Web: Auto** under the message box lets the model decide when a question needs fresh
  information. Choose **Off for this chat** to turn it off. Desktop: **Settings → General → Search the
  web automatically** sets the default.
- **Bits:** a **Search the web** permission in the bit's settings, on for new bits.
- **Models:** only models that can call tools use the web.
- **Cost:** 0.5 cSats a search and 0.2 cSats a page by default, from your balance. With no cSats the
  web tools aren't offered. Per reply, at most 3 searches and 4 page reads.
- **Free on your own machine:** a chat whose model runs on your own machine searches for free, within
  a daily allowance (100 searches and 200 page reads per account). Linux hosts set up by the
  installer can run their own search (SearXNG), which chats and bits made on that machine use with
  no daily cap.
- **Where searches run:** on the computer you're chatting from, or on EdgeCoder's servers. Never on
  a machine that only serves the chat's model, whether a host on the network or another of your own
  machines. The web chat and the iPhone app search through EdgeCoder's servers.
- **Safety:** page reads go only to public addresses on ports 80 and 443, at most 2 MB and 10
  seconds. Page content is marked as untrusted data, and after a page has been read, commands and
  other actions ask first for the rest of that reply or run, even ones the mode would run (Full
  access excepted). Edits inside the project that the mode applies anyway still apply (undoable);
  protected paths, secrets and files outside the project ask or are refused as usual. The card says
  why it asked and offers **Allow for the rest of this run**, which lets the rest of that run's
  guarded calls go ahead (never ones the mode itself asks about, nor running a script or build file
  the run itself changed; nothing is kept). The phone and the
  web answer one call at a time.

In **Manual** permission mode, every web call asks first.
