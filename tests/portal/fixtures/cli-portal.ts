import { createHash } from "node:crypto";
import Fastify from "fastify";
import { AppRelay } from "../../../src/portal/app-relay.js";
import { ChatCipher } from "../../../src/portal/chat-crypto.js";
import { registerAppRelayRoutes } from "../../../src/portal/routes/app-relay.js";
import { memoryKeyedRows } from "./account-security-memory.js";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** A portal store in memory: keyed rows, sessions, users. */
export function memoryPortal(now: () => number = Date.now) {
  const kv = memoryKeyedRows();
  const sessions = new Map<string, { sessionId: string; userId: string; expiresAtMs: number }>();
  const users = new Map<string, { userId: string; email: string }>();
  const store = {
    ...kv.store,
    async createSession(i: { sessionId: string; userId: string; tokenHash: string; expiresAtMs: number }) {
      sessions.set(i.tokenHash, { sessionId: i.sessionId, userId: i.userId, expiresAtMs: i.expiresAtMs });
    },
    async getSessionByTokenHash(h: string) {
      const s = sessions.get(h);
      return s && s.expiresAtMs > now() ? s : null;
    },
    async deleteSessionByTokenHash(h: string) {
      sessions.delete(h);
    },
    async getUserById(id: string) {
      return users.get(id) ?? null;
    },
  };
  /** The portal's general session check (server.ts getCurrentUser): the cookie or Bearer, hashed as is. */
  const getCurrentUser = async (req: { headers: Record<string, unknown> }) => {
    const cookie = typeof req.headers.cookie === "string" ? /edgecoder_portal_session=([^;]+)/.exec(req.headers.cookie)?.[1] : undefined;
    const auth = typeof req.headers.authorization === "string" && req.headers.authorization.startsWith("Bearer ") ? req.headers.authorization.slice(7) : undefined;
    const token = cookie ?? auth;
    const s = token ? await store.getSessionByTokenHash(sha256(token)) : null;
    return s ? (users.get(s.userId) ?? null) : null;
  };
  const addUser = async (userId: string, email: string, token: string) => {
    users.set(userId, { userId, email });
    await store.createSession({ sessionId: `s-${userId}`, userId, tokenHash: sha256(token), expiresAtMs: now() + 3_600_000 });
  };
  return { store, sessions, users, getCurrentUser, addUser, kv };
}

export async function portalApp(now: () => number = Date.now) {
  const p = memoryPortal(now);
  const relay = new AppRelay(p.kv.store, new ChatCipher(Buffer.alloc(32, 7), () => {}), now);
  const app = Fastify();
  registerAppRelayRoutes(app, { getCurrentUser: p.getCurrentUser, appRelay: () => relay, store: p.store });
  await app.ready();
  return { app, relay, ...p };
}

