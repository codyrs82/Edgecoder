// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * A session's or a desktop chat's background tasks over HTTP (src/common/background-tasks.ts), under
 * the session routes' rules: the IDE token, loopback. Stopping a task is the same right as stopping
 * the turn (any attached client). Live updates are `tasks` events on the session's event stream
 * (GET …/events) and on a chat's own stream (POST /v1/ide/chat).
 *
 *   GET  /v1/ide/sessions/:id/tasks                    {tasks, now}
 *   GET  /v1/ide/sessions/:id/tasks/:taskId            {task, log, now}     a helper's transcript lines
 *   POST /v1/ide/sessions/:id/tasks/:taskId/stop       {clientId, kind?, label?} -> {stopped, task}
 *
 * `:id` may also be a desktop chat's id (a Code view chat; the Chat view's turn id): it has no
 * session in the hub, only the IDE token, like the chat itself.
 */

import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import type { BackgroundTask, TaskBoard } from "../../common/background-tasks.js";
import { SessionError, type ClientRef, type SessionHub } from "./sessions.js";

const client = {
  clientId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
  kind: z.enum(["terminal", "desktop", "api", "remote"]).default("api"),
  label: z.string().max(80).optional(),
};
const params = z.object({ id: z.string().uuid() });
const taskParams = z.object({ id: z.string().uuid(), taskId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/) });

export interface TaskRouteDeps {
  /** A desktop chat's board (null: not a chat, or a hub session). */
  chat: (id: string) => TaskBoard | null;
  /** Stop a chat's task (its command, helper, or the turn); false when nothing stopped. */
  stopChatTask: (id: string, task: BackgroundTask) => boolean;
}

async function handle(reply: FastifyReply, fn: () => unknown): Promise<unknown> {
  try {
    return reply.send(await fn());
  } catch (err) {
    if (err instanceof SessionError) return reply.status(err.code === "not_found" ? 404 : err.code === "invalid" ? 400 : 409).send({ error: err.code, message: err.message });
    if (err instanceof z.ZodError) return reply.status(400).send({ error: "invalid", message: err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") });
    throw err;
  }
}

export function registerTaskRoutes(app: FastifyInstance, hub: SessionHub, deps: TaskRouteDeps): void {
  app.get("/v1/ide/sessions/:id/tasks", (req, reply) =>
    handle(reply, () => {
      const { id } = params.parse(req.params);
      const chat = deps.chat(id);
      return { tasks: chat ? chat.list() : hub.tasks(id), now: Date.now() };
    }));

  app.get("/v1/ide/sessions/:id/tasks/:taskId", (req, reply) =>
    handle(reply, () => {
      const { id, taskId } = taskParams.parse(req.params);
      const chat = deps.chat(id);
      if (!chat) return { ...hub.task(id, taskId), now: Date.now() };
      const task = chat.get(taskId);
      if (!task) throw new SessionError("not_found", "No such task.");
      return { task, log: chat.log(taskId), now: Date.now() };
    }));

  app.post("/v1/ide/sessions/:id/tasks/:taskId/stop", (req, reply) =>
    handle(reply, () => {
      const { id, taskId } = taskParams.parse(req.params);
      const b = z.object(client).parse(req.body ?? {});
      const ref: ClientRef = { clientId: b.clientId, kind: b.kind, ...(b.label ? { label: b.label } : {}) };
      const chat = deps.chat(id);
      if (!chat) return hub.stopTask(id, taskId, ref);
      const task = chat.get(taskId);
      if (!task) throw new SessionError("not_found", "No such task.");
      if (task.state !== "running" || !task.stop) return { stopped: false, task };
      const stopped = deps.stopChatTask(id, task);
      return { stopped, task: chat.get(taskId) ?? task };
    }));
}
