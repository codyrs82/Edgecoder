# Background tasks

Above the message box of a chat or a Code session, a small **N running tasks** link shows what is
running beside the reply. It is hidden when nothing runs. Tap it for the **Background tasks** sheet:

- **Running / Finished** filter.
- One card per task: an icon for its kind, a short description, the kind (Shell, Agent, Web,
  Queued, Cloud), how long it has run, and what it has cost so far when that is known.
- **View transcript** on a helper agent: its steps and model calls.
- A stop button. Stopping asks first, except for a queued message.

The desktop app shows it in the Chat view, Code view chats, live sessions and cloud sessions. The
web shows it on the chat page and a Code session page; the iPhone app in chats and Code sessions.

## What counts as a task

| Kind | What it is | Stop does |
| --- | --- | --- |
| Shell | A `run_shell` command while it runs (after its approval, if it asked). | Stops that command only. The turn goes on with what the command printed and a note that you stopped it. |
| Agent | A helper agent ([tentacles](tentacles.md)), from queued to finished. | Cancels the helper (its work so far is dropped). |
| Web | A `web_search` or `read_page` call. | Stops the reply (a web call can't stop on its own). |
| Queued | A message sent while a turn runs. | Removes it from the queue. |
| Cloud | A Code session's turn running in a cloud workspace. | Stops the turn, like Stop. |

Bit runs started from a chat are reserved as a kind (`bit`); no chat starts one yet.

Stopping a task is the same right as stopping the turn: anyone attached to the session (the
terminal, the app, your phone or the web for your own sessions). Finished tasks stay listed (the
newest 30) until the session's transcript is cleared.

## API

The list is built on the server from the events each stream already carries
(`src/common/background-tasks.ts`). Each change is one `tasks` event with the whole list and the
server's clock (`now`), so a client can show elapsed times without clock skew.

```
{ type: "tasks", now, tasks: [{ id, kind, title, startedAt, endedAt?, state, cSats?, stop?, transcript?, turnId? }] }
```

`state` is `running`, `finished`, `failed` or `cancelled`. `stop` is `"task"` (stops this task),
`"turn"` (stops the reply it belongs to) or absent (can't be stopped).

On the IDE provider (IDE token, loopback), for a session or a desktop chat by its id:

```
GET  /v1/ide/sessions/:id/tasks                 {tasks, now}
GET  /v1/ide/sessions/:id/tasks/:taskId         {task, log, now}     a helper's transcript lines
POST /v1/ide/sessions/:id/tasks/:taskId/stop    {clientId, kind?, label?} -> {stopped, task}
```

A session's `tasks` events arrive on `GET /v1/ide/sessions/:id/events`, and its snapshot carries
`tasks`. A desktop chat's arrive on its own `POST /v1/ide/chat` stream.

From the phone and the web (Code from your phone): the session snapshot carries `tasks` (paths
taken out; a helper's newest 12 transcript lines as `log`) and `now`, and the `stop_task` command
(`{sessionId, taskId}`) stops one. A Mac that supports it says `tasks: true` in the session
summary; for an older Mac the portal answers `update_mac`. The web chat (`POST /portal/api/chat`)
streams `{tasks, now}` chunks for the reply's web calls.
