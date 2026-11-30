// The app's one ChatCloud (chat-cloud.ts), wired to the portal, IndexedDB and the chat-store's
// saves and deletes. App starts it when someone is signed in and stops it on sign-out.
import { portalSyncIndex, portalSyncPull, portalSyncPush, portalSyncRemove } from "./api";
import { ChatCloud } from "./chat-cloud";
import { chatE2E, chatE2EAvailable } from "./chat-e2e-app";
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
    if (startingFor === userId) await chatCloud.start(userId);
  })().catch(() => {}).finally(() => { if (startingFor === userId) startingFor = null; });
}
let startingFor: string | null = null;

/** Signed out: nothing syncs until the next sign-in. */
export function stopChatCloud(): void {
  startingFor = null;
  chatCloud.stop();
  if (e2eWired) chatE2E.unload();
}

/** Bring a chat that is being opened up to date (null: nothing newer, or not syncing). */
export function refreshChat(id: string): Promise<Conversation | null> {
  return chatCloud.pullOne(id).catch(() => null);
}
