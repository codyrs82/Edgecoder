// The app's one ChatCloud (chat-cloud.ts), wired to the portal, IndexedDB and the chat-store's
// saves and deletes. App starts it when someone is signed in and stops it on sign-out.
import { portalArchiveConversation, portalSyncIndex, portalSyncPull, portalSyncPush, portalSyncRemove } from "./api";
import { ChatCloud } from "./chat-cloud";
import { chatE2E, chatE2EAvailable } from "./chat-e2e-app";
import { startSessionE2ESync, stopSessionE2ESync } from "./session-e2e-sync-app";
import {
  deleteConversation, deleteSyncRecord, getSyncRecord, listConversations, loadConversation, putSyncRecord,
  setChatStoreListener, writeSyncedConversation,
} from "./chat-store";
import { chatsChanged } from "./projects";
import type { Conversation } from "./types";

const QUEUE_KEY = "edgecoder-chat-sync-queue";
/** A chat pulled from your account changed here: `detail` is the chat (the open view takes it). */
export const CHAT_PULLED_EVENT = "edgecoder:chat-pulled";
/** Read once at launch: turning the dev switch on or off takes a restart. */
const e2eWired = chatE2EAvailable();

export const chatCloud = new ChatCloud({
  api: {
    push: (id, body) => portalSyncPush(id, body),
    index: () => portalSyncIndex(),
    pull: (id, after) => portalSyncPull(id, after),
    remove: (id) => portalSyncRemove(id),
  },
  local: {
    load: loadConversation,
    list: listConversations,
    write: writeSyncedConversation,
    remove: (id) => deleteConversation(id, { fromSync: true }),
    getRecord: getSyncRecord,
    putRecord: putSyncRecord,
    removeRecord: deleteSyncRecord,
  },
  queue: {
    load: () => {
      try {
        const q = JSON.parse(localStorage.getItem(QUEUE_KEY) ?? "{}");
        return { push: Array.isArray(q.push) ? q.push : [], remove: Array.isArray(q.remove) ? q.remove : [] };
      } catch {
        return { push: [], remove: [] };
      }
    },
    save: (q) => {
      try { localStorage.setItem(QUEUE_KEY, JSON.stringify(q)); } catch { /* storage full or off */ }
    },
  },
  onPulled: (c) => {
    chatsChanged();
    if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent<Conversation>(CHAT_PULLED_EVENT, { detail: c }));
  },
  // End-to-end encryption (docs/chat-e2e.md): wired only where the build or dev switch shows it.
  ...(e2eWired ? { crypto: chatE2E } : {}),
});

let wired = false;
const onOnline = () => void chatCloud.flush();

/** Signed in as `userId`: sync this account's chats (pushes what waits, pulls what's newer). */
export function startChatCloud(userId: string): void {
  if (!wired) {
    wired = true;
    setChatStoreListener({
      saved: (c) => void chatCloud.noteSaved(c).catch(() => {}),
      deleted: (id) => void chatCloud.noteDeleted(id).catch(() => {}),
    });
    if (typeof window !== "undefined") window.addEventListener("online", onOnline);
  }
  if (chatCloud.signedInAs === userId || startingFor === userId) return;
  startingFor = userId;
  void (async () => {
    // This device's E2E keys for the account first: until they load, pushes wait (never plain by mistake).
    if (e2eWired) await chatE2E.load(userId).then(() => chatE2E.refresh()).catch(() => {});
    // This Mac's Code sessions, sealed (the provider here has no key): only with E2E wired.
    if (e2eWired && startingFor === userId) startSessionE2ESync(userId);
    if (startingFor === userId) await chatCloud.start(userId);
  })().catch(() => {}).finally(() => { if (startingFor === userId) startingFor = null; });
}
let startingFor: string | null = null;

/** Signed out: nothing syncs until the next sign-in. */
export function stopChatCloud(): void {
  startingFor = null;
  stopSessionE2ESync();
  chatCloud.stop();
  if (e2eWired) chatE2E.unload();
}

/** Bring a chat that is being opened up to date (null: nothing newer, or not syncing). */
export function refreshChat(id: string): Promise<Conversation | null> {
  return chatCloud.pullOne(id).catch(() => null);
}

/** At most one account-wide pull at a time, and not more often than this (the sidebar asks often). */
export const LIST_REFRESH_MIN_MS = 30_000;
let listPull: Promise<void> | null = null;
let listPulledAt = 0;

/**
 * The sidebar is showing: bring the account's chat list up to date (chats made on the web or the
 * phone, renames, archives, deletes elsewhere). Quiet when signed out or offline.
 */
export function refreshChatList(now = Date.now()): Promise<void> {
  if (!chatCloud.signedInAs) return Promise.resolve();
  if (listPull) return listPull;
  if (now - listPulledAt < LIST_REFRESH_MIN_MS) return Promise.resolve();
  listPulledAt = now;
  listPull = chatCloud.pullAll().catch(() => {}).finally(() => { listPull = null; });
  return listPull;
}

/**
 * Archive or restore a chat here and on your account (the web's Archive is the same flag). A chat
 * only here is archived here only.
 */
export async function archiveChat(id: string, archived: boolean): Promise<void> {
  const c = await loadConversation(id);
  if (!c) return;
  const next: Conversation = { ...c };
  if (archived) next.archived = true;
  else delete next.archived;
  await writeSyncedConversation(next);
  chatsChanged();
  // The open view takes the flag too, so its next save doesn't undo it.
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent<Conversation>(CHAT_PULLED_EVENT, { detail: next }));
  const portalId = c.portalConversationId ?? (await syncedPortalId(id));
  if (portalId && chatCloud.signedInAs) await portalArchiveConversation(portalId, archived).catch(() => {});
}

/**
 * The chat's id on your account when the portal has this chat under it (synced from here, or made
 * on the web and pulled): the portal's chat API can continue it there under the same id. Null otherwise.
 */
export async function syncedPortalId(id: string): Promise<string | null> {
  const rec = await getSyncRecord(id).catch(() => undefined);
  if (!rec || !chatCloud.signedInAs || rec.userId !== chatCloud.signedInAs) return null;
  return Object.keys(rec.pushed).length > 0 || rec.serverUpdatedAt !== undefined ? id : null;
}
