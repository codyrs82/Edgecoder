// The app's one SessionE2ESync (session-e2e-sync.ts): this Mac's Code sessions sealed into the account
// when its chats are end-to-end encrypted, wired to the local provider, the portal and IndexedDB.
// Started with chat sync (chat-cloud-app.ts) only where E2E is wired and the local provider runs here.
import { openDB, type IDBPDatabase } from "idb";
import { ideCodeCommand, ideCodeSessions, ideCodeTranscript, isRemoteMode, portalE2EInbox, portalE2EInboxDone, portalSyncPush } from "./api";
import { chatE2E } from "./chat-e2e-app";
import { inDesktopShell } from "./service-status";
import { SessionE2ESync, type SessionSyncState } from "./session-e2e-sync";

/** How often this Mac's sessions are checked (the provider's own copy runs every ~2 s). */
export const SESSION_E2E_SYNC_MS = 5_000;

// What was sent (message hashes per session), per account: IndexedDB, not localStorage (it grows with the transcripts).
const DB_NAME = "edgecoder-session-e2e-sync";
const STORE = "state";
let db: Promise<IDBPDatabase> | null = null;
const getDb = () => (db ??= openDB(DB_NAME, 1, { upgrade(d) { d.createObjectStore(STORE); } }));

export const sessionE2ESync = new SessionE2ESync({
  crypto: chatE2E,
  local: { sessions: ideCodeSessions, transcript: ideCodeTranscript, command: ideCodeCommand },
  portal: { push: (id, body) => portalSyncPush(id, body), inbox: portalE2EInbox, done: portalE2EInboxDone },
  state: {
    load: async (accountId) => (await getDb()).get(STORE, accountId) as Promise<SessionSyncState | undefined>,
    save: async (accountId, s) => { await (await getDb()).put(STORE, s, accountId); },
  },
  log: (msg) => console.warn(msg),
});

let timer: ReturnType<typeof setInterval> | null = null;

/** Signed in as `userId`: keep this Mac's sessions sealed in the account (a no-op while E2E is off or locked). */
export function startSessionE2ESync(userId: string): void {
  stopSessionE2ESync();
  if (!inDesktopShell() || isRemoteMode()) return;
  const accountId = `acct-${userId}`;
  timer = setInterval(() => void sessionE2ESync.run(accountId), SESSION_E2E_SYNC_MS);
  void sessionE2ESync.run(accountId);
}

export function stopSessionE2ESync(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
