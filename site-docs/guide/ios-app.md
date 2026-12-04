---
title: iOS App
description: Use EdgeCoder on iPhone and iPad - chat, code sessions on your computers, bits, your machines and the network.
---

# iOS App

EdgeCoder for iPhone and iPad is a coding assistant in your pocket. You can chat with a model, drive a
coding session that runs on one of your computers or in the cloud, message your bits, and check your
machines and the network.

## Install and sign in

1. Install **EdgeCoder** from the [App Store](https://apps.apple.com/app/id6759273340).
2. Open it and sign in with your EdgeCoder account (the same one you use on edgecoder.io and in the
   desktop app). If you don't have one yet, create it at [edgecoder.io](https://edgecoder.io).
3. That's it. After you sign in, the app enrolls this device with your account by itself. There is no
   coordinator address or token to paste.

The app has five tabs: **Chat**, **Bits**, **Wallet**, **Machines** and **Network**.

## Chat and Code

The first tab has a **Chat | Code** switch at the top. The app remembers the last one you used.

### Chat

A conversation with a model. Tap the model name to open the model picker, which has these sections:

| Section | What it is |
| --- | --- |
| **Auto** | Your machines first, then the network. The recommended choice. |
| **On This Device** | Small models that run on the iPhone or iPad itself. Free. A model shows **Not downloaded** until you download it. |
| **Nearby Devices** | Models on devices found nearby over Bluetooth. Free. The section only appears when such a device is found. |
| **My machines** | Models on your own computers and servers signed in to your account. Free. |
| **EdgeCoder Network** | Models on other people's machines, with the size, the cost in cSats and how many machines serve each one. A model with no machines online shows **No agents**. |

Work on your own device and your own machines costs nothing. Network models are paid from your cSats
balance.

#### Attach files and send files from other apps

The **+** menu attaches files, photos or a new photo to a message (up to 5 files). The model gets
their text: a text or code file as it is, the text of a PDF, and the text found in an image. It gets
only the name of a Word, Excel, PowerPoint or zip file. One message, with its files, can hold up to
32,000 characters.

To send a file from another app, tap **Share** there and pick **EdgeCoder**. Choose one of your recent
chats or **New chat**, add a note if you like, and tap **Send**. The next time you open EdgeCoder, that
chat opens with the files and your note in the message box; check them and tap send. The share sheet
needs you signed in to the app: if it says so, open EdgeCoder, sign in, and share again. The files'
text is read on your phone and waits on your account for up to 7 days until the app opens it.

### Code

Code mode drives a coding session that runs **in the cloud**, or on a connected desktop app or
terminal when it needs one, never on the phone. You don't pick a computer. The phone sends messages
and approvals; the cloud or the computer does the reading, editing and running.

**New session** runs in the cloud by default: pick a GitHub repository and branch (or none, for an
empty project) and send your first message. It runs on EdgeCoder's servers and is paid
from your cSats. A session from your computer also continues in the cloud when you message it while
the computer is away. See [Code in the Cloud](/guide/cloud-code).

1. On the computer, open the EdgeCoder desktop app, turn on **Code from your phone** in Settings, and
   open the project you want to work in, in the **Code** view (a project you have chatted in there,
   or a folder you trusted, shows on the phone; this doesn't trust the folder's own tooling).
2. On the phone, switch to **Code**. **Your computers** lists each computer with its projects and
   sessions, including the chats from the desktop app's Code view.
3. Open a session, or tap **New session**, pick the project and the mode, and send a message. A
   session in a project runs on a connected desktop that has the project (the most recently used
   one, if several do).

While a session runs you can send messages (they queue while a reply is running), **Stop** the reply,
approve or deny tool calls, approve a plan, and **Undo last turn**. Sessions started on the phone
are marked **Started from your phone**.

A chat from the desktop app's Code view continues where it left off: what you send from the phone
runs on the computer, and the desktop app shows those messages and replies in the same chat. While
the desktop app is replying, the phone shows the reply live and can stop it or answer its approvals
(a command or edit outside the project is approved on the computer).

The session's mode is always shown at the top. From the session's menu you can switch it between
**Manual**, **Accept edits**, **Plan**, **Auto** and **Full access** (your own sessions only, on a
computer with a current desktop app). **Full access** asks you to confirm first: it runs every
command without asking, except hard refusals (sudo, wiping a disk or the project, piping a download
into a shell, writing secrets). Each change is noted in the session with who made it, when, and from
the phone or the web. See [permission modes](https://github.com/codyrs82/Edgecoder/blob/main/docs/permission-modes.md).

**Auto and Full access are off from the phone and the web until you allow them on the computer:**
desktop app, **Settings → General → Auto and Full access from the web and iPhone**. Switching to Auto
or Full access, allowing a command, and messaging a session in Full access also ask you to confirm
it's you (passkey or authenticator code); the computer checks that confirmation itself. A passkey or
authenticator added in the last 24 hours doesn't count yet.

A reply on a paid model that passes its spending limit pauses with a cost check (see
[Long and paid replies](/guide/ide-integration#long-and-paid-replies)). From the phone you can answer
**Keep going** or **Stop**; switching to a cheaper model is done in the desktop app.

In **Manual**, **Accept edits** and **Plan**, commands that aren't read-only ask first and paths
outside the project are refused. An approval offers **Allow** (this call), **Allow for this session**
(this call, and later calls of the same kind, named on the card, until the session ends: for example
`npm test` commands, inline `python3` scripts, edits inside the project, git commits on a work
branch) and **Deny**. Allow for this session never covers pushes, pull requests, secrets, files
outside the project or refused commands, and it isn't kept after the session. The phone never adds an
"always allow" rule for the project; that is done in the desktop app. Very long commands must be
approved on the computer. A bit's approval offers **Allow for this run** the same way.

See [Terminal: `edgecoder code`](/guide/terminal) for how sessions work on the computer.

### Code on edgecoder.io

The same sessions are on the website. Sign in at [edgecoder.io](https://edgecoder.io/portal) with
the account that is signed in on the computer, and pick **Code** in the **Chat / Code** switch at
the top of the sidebar. The sidebar then lists your sessions by project. No list names a machine.

- **Code** lists all your sessions in one list, newest first, wherever they run. **New session**
  starts one from a GitHub repository (see [Code in the Cloud](/guide/cloud-code)) or a project a
  connected desktop app trusts. A note at the top says when a session is waiting for its desktop
  app (for example **Continues in the cloud in 2 min**; never "Offline") or when **Code from your
  phone** is **View only** or **Off** there.
- Open a session to read the conversation: messages, each reply's tool steps (collapsed; a command
  the Mac ran in its Auto-mode sandbox is tagged **sandboxed**), the files a
  turn changed (open one to see its diff), and the session's model and cSats so far. It updates by
  itself while a turn runs. A session has its own link (`/portal/code/<computer>/<session>`) you can
  bookmark.
- Send a message (it queues while a reply runs), **Allow**, **Allow for this session** or **Deny** a
  tool call, approve a plan, **Stop** the reply, **Undo last turn**, remove a queued message, or
  switch the mode between **Manual**, **Accept edits**, **Plan**, **Auto** and **Full access** (after
  a confirm). The header always shows the mode and what the session allows without asking.
- Paste, drop or attach images (PNG, JPEG or WebP; up to 4 per message, 5 MB each, 10 MB in all;
  bigger ones are scaled down first). The computer saves them in the project's
  `.edgecoder/attachments` folder and names them in the message. The button is off until the
  computer runs a desktop app version that accepts images.
- Answer a cost check with **Keep going** or **Stop**.

The website goes through the same relay as the phone and follows the same rules: only the account
signed in on the computer can see or drive its sessions, **Allow** covers that one call, **Allow for
this session** covers that kind of call until the session ends (an "always allow" rule for the
project is set on the computer only), mode changes are noted in the session and audited, and very
long commands must be approved on the computer. Nothing from a session runs in the browser; code and output are shown as text.

If **Code from your phone** is **Off** or **View only** on a computer, the page says so: open the
EdgeCoder desktop app on it, go to **Settings**, and set **Code from your phone** to **On**. The same
setting covers that computer's bits. If the
computer is away, its sessions can [continue in the cloud](/guide/cloud-code#when-your-mac-is-away).

### Running tasks

Above the message box of a chat or a Code session (on the phone, on the web and in the desktop app),
**N running tasks** shows what runs beside the reply: shell commands, helper agents, web searches,
queued messages and cloud turns. Tap it to see each one, how long it has run and what it has cost,
and to stop one.

## Bits

The **Bits** tab lists your bits: cloud bits, which run on EdgeCoder's servers with no machine of
yours, and desktop bits, which run on one of your machines. You can:

- read a bit's conversation and send it a message;
- pause or resume it, and answer its approvals when its machine allows control from the web;
- tap **New bit** to create one, with a schedule (**None**, **Every few hours** or **Daily**) and an
  optional GitHub repository. There's no computer to pick: it runs in the cloud and uses a
  connected desktop app when it needs one.

Tap a bit to open its chat; its settings are behind its name. A cloud bit's GitHub repository is
picked from your account's GitHub connection (no token to enter). See
[Bits, cloud bits and web search](/guide/bots).

## Machines

The **Machines** tab lists the machines signed in to your account: each one's name, **Online** or
when it was last seen (**Last seen 5 min ago**), the model it serves and how many bits run on it.
Pull down to refresh.

No machines yet? Add one with the [desktop app](/guide/install-desktop) on a Mac or Windows PC, or
on a [Linux or GPU server](/guide/cloud-gpu-server).

## Wallet

The **Wallet** tab shows your cSats balance (1 cSat = 1 sat), what you've spent it on, and current
prices for model calls and machines. cSats pay for network models, code jobs and reserved machines;
your own device and your own machines are free.

It also shows where your cSats went (one row per chat, session, bit or cloud workspace, with the
model and where it ran) and your usage by kind of machine. With a [plan](/guide/plans), a **Plan**
card shows the plan, its renewal date and the allowance left.

The App Store app doesn't sell cSats or plans. To add cSats, buy them on the website: see
[Buy cSats](/guide/buy-csats). They show up in the app as soon as the payment lands.

## Network

The **Network** tab shows the EdgeCoder network as a live map: every coordinator and the machines
connected to it. Your own machines are named and highlighted; other people's machines are unlabeled
dots. While a reply is running it shows which coordinator and machine are handling your request. A
coordinator that hasn't answered for 30 minutes is left off the map until it answers again.

## Settings

- **Delete account…**: see [Your Account](/guide/account#delete-your-account).
- **About → Open-source licenses**: the open-source packages in the app and their licenses.

## Privacy

Chats with network models are processed on the machine that runs the model, and the coordinator that
routes them sees them too. Don't put passwords, keys or other secrets in a prompt. See
[Trust and Security](/security/trust-and-security) and the
[Privacy Policy](https://edgecoder.io/privacy).
